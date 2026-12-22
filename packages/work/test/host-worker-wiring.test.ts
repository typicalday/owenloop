import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { packBundle } from '../../../src/bundle/index.ts';
import { defaultRecoveryMarkerDir } from '../../../src/install.ts';
import {
  createBundleIngestor,
  createPreCommitVerifier,
  defDigest,
  globalStoreRoot,
  installWorkflowBundle,
  workflowStoreStatePaths,
} from '../../../src/store/index.ts';
import { writeBundleSource } from '../../../test/helpers/store-fixture.ts';
import {
  HOST_POLICY_SNAPSHOT_ENV,
  clearHostPolicySnapshotCache,
  readHostPolicySnapshot,
  writeHostPolicySnapshot,
} from '../src/host/snapshot.ts';
import { createConsumedVerifier } from '../src/consumed-verifier.ts';
import {
  createDefaultStoreInstructionResolver,
  type InstructionResolver,
} from '../src/exec/instructions.ts';
import type { HubClient } from '../src/hub/client.ts';
import type { GetOrderResponse, OrderPacket } from '../src/hub/types.ts';
import { run as runAgent } from '../src/roles/agent-run.ts';
import { run as runExec } from '../src/roles/exec.ts';
import { run as runHold } from '../src/roles/hold.ts';
import type { SignalHost } from '../src/roles/signals.ts';
import { createFakeAdapter } from '../src/harness/fake.ts';
import { register } from '../src/harness/registry.ts';

function fakeSignalHost(): SignalHost {
  return {
    on: () => {},
    exit: () => {},
  };
}

function makeOrder(workdir: string): OrderPacket {
  return {
    workflow: 'wf_host_wire',
    run: 'run_wire_1',
    step: 'builder',
    key: '',
    defDigest: 'a'.repeat(64),
    inputs: [],
    outputs: ['out'],
    consumes: {},
    owes: [{ path: 'out', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    workdir,
  };
}

function makeStubHub(order: OrderPacket): { hub: HubClient; releases: Array<{ reason?: string }>; submits: Array<{ path: string; value: unknown }> } {
  const releases: Array<{ reason?: string }> = [];
  const submits: Array<{ path: string; value: unknown }> = [];
  let calls = 0;
  const hub: HubClient = {
    whatsNext: async () => ({ text: 'ok', orders: [] }),
    getOrder: async (): Promise<GetOrderResponse> => {
      calls += 1;
      if (calls === 1) {
        return {
          text: 'ok',
          workflow: order.workflow,
          run: order.run,
          order,
          lease: { claimed: true },
        };
      }
      return {
        text: 'ok',
        workflow: order.workflow,
        run: order.run,
        order: null,
        lease: { claimed: false },
      };
    },
    heartbeat: async () => ({ text: 'ok', alive: true, leaseTtlMs: 30_000 }),
    release: async (req) => {
      if ('reason' in req && req.reason !== undefined) releases.push({ reason: req.reason });
      else releases.push({});
      return { text: 'ok', released: true };
    },
    submit: async (req) => {
      submits.push({ path: req.path, value: req.value });
      return { text: 'ok', outcome: 'green', closed: true };
    },
    reject: async () => ({ text: 'ok', ok: true }),
    ask: async () => ({ text: 'ok', ok: true }),
    requestApproval: async () => ({ text: 'ok', ok: true, status: 'denied' }),
    answerApproval: async () => ({ text: 'ok', ok: true }),
    listPendingApprovals: async () => ({ text: 'ok', approvals: [] }),
    reportResolution: async () => ({ text: 'ok', workflow: 'wf_host_wire', run: 'run_wire_1', step: 'builder', recorded: true, claimed: true }),
    whoami: async () => ({
      text: 'ok',
      orgId: 'o',
      orgName: 'org',
      actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] },
      tokenStatus: 'active',
      authMethod: 'token',
    }),
    wake: async () => ({ text: 'ok', changed: false, cursor: 0 }),
    presencePing: async () => ({ text: 'ok', ok: true, name: 'test', lastSeen: Date.now() }),
    putFileArtifact: async () => ({ text: 'ok', __file: 'f', hash: 'h', size: 1, contentType: 'text/plain' }),
  };
  return { hub, releases, submits };
}

test('host wiring: workers refuse out-of-root workdirs and the command lane under the snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-wiring-'));
  try {
    clearHostPolicySnapshotCache();
    const stateDir = join(dir, 'state');
    const allowedRoot = join(dir, 'work');
    const outsidePrefix = join(dir, 'workshop'); // prefix-confusion trap!
    const symlinkEscape = join(allowedRoot, 'escape-link');
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(outsidePrefix, { recursive: true });
    symlinkSync(outsidePrefix, symlinkEscape);

    const snapshotPath = writeHostPolicySnapshot(stateDir, {
      version: 1,
      shiftId: 'shift-wire-1',
      revision: 1,
      approvedSignerKeyIds: [],
      policy: {
        defPolicy: 'enforce',
        artifactPolicy: 'enforce',
        allowCommandLane: false,
        permissionModeCeiling: 'auto-safe',
        allowedWorkdirRoots: [allowedRoot],
        pinnedDigests: { ['a'.repeat(64)]: { steps: '*' } },
        defApprovalMode: 'pinned',
        allowHubAutoFetch: false,
      },
      rosterOverrides: {},
    });

    const managedEnv = {
      HOME: dir,
      OWENLOOP_TOKEN: 'test-token',
      [HOST_POLICY_SNAPSHOT_ENV]: snapshotPath,
    };

    // 1. exec.ts refuses command-lane execution under snapshot (allowCommandLane=false)
    let runnerCalled = false;
    const execErrs: string[] = [];
    const execCode = await runExec(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20'],
      {
      env: managedEnv,
      cwd: allowedRoot,
      hub: makeStubHub(makeOrder(allowedRoot)).hub,
      runner: {
        start: () => {
          runnerCalled = true;
          throw new Error('runner must never run when allowCommandLane=false');
        },
      },
      signalHost: fakeSignalHost(),
      out: () => {},
      err: (line) => execErrs.push(line),
    });
    assert.equal(execCode, 1);
    assert.equal(runnerCalled, false);
    assert.match(execErrs.join('\n'), /allowCommandLane=false/i);

    // 2. agent-run.ts refuses out-of-root prefix-confusion workdir (/workshop vs /work)
    const adapter = createFakeAdapter({ id: 'fake-wire-harness' });
    register(adapter);
    const instructions: InstructionResolver = {
      resolveCommand: async () => ({ ok: false, kind: 'missing-command', reason: 'not command' }),
      resolveStep: async () => ({
        ok: true,
        step: {
          name: 'builder',
          consumes: [],
          produces: [{ stem: 'out', schema: undefined, appliesTo: 'value' }],
          body: 'do work',
          x: { harness: { id: 'fake-wire-harness' } },
        } as unknown as import('../../../src/types.ts').StepDef,
        inputNames: [],
      }),
    };

    const outsideStub = makeStubHub(makeOrder(outsidePrefix));
    const agentErrs1: string[] = [];
    const agentCode1 = await runAgent(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20', '--submit-grace', '20'],
      {
      env: managedEnv,
      cwd: allowedRoot,
      hub: outsideStub.hub,
      instructions,
      signalHost: fakeSignalHost(),
      holderId: 'h:wire1',
      out: () => {},
      err: (l) => agentErrs1.push(l),
    });
    assert.equal(agentCode1, 1);
    assert.equal(adapter.calls.length, 0);
    assert.match(agentErrs1.join('\n'), /workdir|allowedWorkdirRoots/i);

    // 3. agent-run.ts refuses symlink escaping allowedWorkdirRoots
    const symlinkStub = makeStubHub(makeOrder(symlinkEscape));
    const agentErrs2: string[] = [];
    const agentCode2 = await runAgent(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20', '--submit-grace', '20'],
      {
      env: managedEnv,
      cwd: allowedRoot,
      hub: symlinkStub.hub,
      instructions,
      signalHost: fakeSignalHost(),
      holderId: 'h:wire2',
      out: () => {},
      err: (l) => agentErrs2.push(l),
    });
    assert.equal(agentCode2, 1);
    assert.equal(adapter.calls.length, 0);
    assert.match(agentErrs2.join('\n'), /outside every work root|allowedWorkdirRoots/i);

    // 4. hold.ts --mcp refuses out-of-root workdir under snapshot
    const holdErrs: string[] = [];
    const holdCode = await runHold(
      ['--order', 'wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--mcp'],
      {
        env: managedEnv,
        cwd: outsidePrefix,
        hub: makeStubHub(makeOrder(outsidePrefix)).hub,
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (l) => holdErrs.push(l),
      },
    );
    assert.equal(holdCode, 1);
    assert.match(holdErrs.join('\n'), /allowedWorkdirRoots/i);

    // 5. Malformed snapshot fails closed in all three workers instead of running unmanaged
    const badSnapshotPath = join(stateDir, 'h-policy', 'corrupt.json');
    writeFileSync(badSnapshotPath, '{corrupt', { mode: 0o600 });
    const badEnv = { HOME: dir, OWENLOOP_TOKEN: 'test-token', [HOST_POLICY_SNAPSHOT_ENV]: badSnapshotPath };

    const badAgentErrs: string[] = [];
    assert.equal(
      await runAgent(['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1'], {
        env: badEnv,
        cwd: allowedRoot,
        hub: makeStubHub(makeOrder(allowedRoot)).hub,
        instructions,
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (l) => badAgentErrs.push(l),
      }),
      1,
    );
    assert.match(badAgentErrs.join('\n'), /snapshot/i);

    const badExecErrs: string[] = [];
    assert.equal(
      await runExec(['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1'], {
        env: badEnv,
        cwd: allowedRoot,
        hub: makeStubHub(makeOrder(allowedRoot)).hub,
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (l) => badExecErrs.push(l),
      }),
      1,
    );
    assert.match(badExecErrs.join('\n'), /snapshot/i);

    const badHoldErrs: string[] = [];
    assert.equal(
      await runHold(['--order', 'wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1'], {
        env: badEnv,
        cwd: allowedRoot,
        hub: makeStubHub(makeOrder(allowedRoot)).hub,
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (l) => badHoldErrs.push(l),
      }),
      1,
    );
    assert.match(badHoldErrs.join('\n'), /snapshot/i);

    // 6. Without snapshot env var, legacy unmanaged behavior is preserved (exec is not blocked by allowCommandLane)
    const unmanagedErrs: string[] = [];
    const unmanagedStub = makeStubHub(makeOrder(outsidePrefix));
    const unmanagedCode = await runExec(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20'],
      {
      env: { HOME: dir, OWENLOOP_TOKEN: 'test-token' },
      cwd: outsidePrefix,
      hub: unmanagedStub.hub,
      instructions,
      signalHost: fakeSignalHost(),
      out: () => {},
      err: (l) => unmanagedErrs.push(l),
    });
    assert.equal(unmanagedCode, 1); // fails on missing-command from stub resolver, NOT allowCommandLane
    assert.doesNotMatch(unmanagedErrs.join('\n'), /allowCommandLane/i);

    // 7. Managed agent-run with omitted order.workdir refuses fail-closed when workRoot is outside allowedWorkdirRoots
    const outOfRootWorkRoot = join(dir, 'unallowed-workroot');
    const omittedWorkdirOrder: OrderPacket = { ...makeOrder(allowedRoot) };
    delete omittedWorkdirOrder.workdir;
    const autoErrs: string[] = [];
    const autoStub = makeStubHub(omittedWorkdirOrder);
    const autoCode = await runAgent(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20'],
      {
        env: { ...managedEnv, OWENLOOP_WORK_ROOT: outOfRootWorkRoot },
        hub: autoStub.hub,
        instructions,
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (l) => autoErrs.push(l),
      },
    );
    assert.equal(autoCode, 1);
    assert.match(autoErrs.join('\n'), /auto workdir root.*allowedWorkdirRoots/i);
    assert.equal(existsSync(join(outOfRootWorkRoot, 'wf_host_wire', 'run_wire_1')), false);
  } finally {
    clearHostPolicySnapshotCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

function cleanupHardenedDir(dir: string): void {
  const makeWritable = (p: string): void => {
    try {
      chmodSync(p, 0o700);
    } catch {
      // ignore
    }
    try {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        const child = join(p, entry.name);
        if (entry.isDirectory()) makeWritable(child);
        else {
          try {
            chmodSync(child, 0o600);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  };
  makeWritable(dir);
  rmSync(dir, { recursive: true, force: true });
}

test('host wiring: exec allows command lane when snapshot allowCommandLane=true while enforcing cwd, defPolicy, and artifactPolicy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-exec-allow-'));
  let bundleSrcDir: string | undefined;
  try {
    clearHostPolicySnapshotCache();
    const stateDir = join(dir, 'state');
    const allowedRoot = join(dir, 'work');
    const outsidePrefix = join(dir, 'workshop');
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(outsidePrefix, { recursive: true });

    const snapshotPath = writeHostPolicySnapshot(stateDir, {
      version: 1,
      shiftId: 'shift-exec-allow-1',
      revision: 1,
      approvedSignerKeyIds: [],
      policy: {
        defPolicy: 'enforce',
        artifactPolicy: 'enforce',
        allowCommandLane: true,
        permissionModeCeiling: 'auto-safe',
        allowedWorkdirRoots: [allowedRoot],
        pinnedDigests: { ['a'.repeat(64)]: { steps: '*' } },
        defApprovalMode: 'pinned',
        allowHubAutoFetch: false,
      },
      rosterOverrides: {},
    });

    const managedAllowCmdEnv = {
      HOME: dir,
      OWENLOOP_TOKEN: 'test-token',
      [HOST_POLICY_SNAPSHOT_ENV]: snapshotPath,
    };

    const cmdOrder: OrderPacket = {
      ...makeOrder(allowedRoot),
      worker: 'command',
    };
    const verifiedCmdInstructions: InstructionResolver = {
      resolveCommand: async () => ({ ok: true, command: 'echo ok' }),
      resolveStep: async () => ({ ok: false, kind: 'unknown-step', reason: 'not agent' }),
    };

    // 1. allowCommandLane: true with allowed cwd runs command and exits 0
    const startedCwds: string[] = [];
    const okErrs: string[] = [];
    const okStub = makeStubHub(cmdOrder);
    const okCode = await runExec(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20'],
      {
        env: managedAllowCmdEnv,
        cwd: allowedRoot,
        hub: okStub.hub,
        instructions: verifiedCmdInstructions,
        runner: {
          start: (_command, opts) => {
            startedCwds.push(opts.cwd);
            return {
              done: Promise.resolve({
                exitCode: 0,
                outputHash: `sha256:${'0'.repeat(64)}`,
                stdoutBytes: 3,
                stderrBytes: 0,
                outputTail: 'ok\n',
                startedAt: 1000,
                finishedAt: 1005,
                durationMs: 5,
              }),
              kill: async () => {},
            };
          },
        },
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (line) => okErrs.push(line),
      },
    );
    assert.equal(okCode, 0, okErrs.join('\n'));
    assert.deepEqual(startedCwds, [allowedRoot]);
    assert.equal(okStub.submits.length, 1);
    assert.equal(okStub.submits[0]!.path, 'out');

    // 2. allowCommandLane: true with out-of-root cwd still fails closed at roles/exec.ts:246
    let outsideRunnerCalled = false;
    const outsideErrs: string[] = [];
    const outsideCode = await runExec(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20'],
      {
        env: managedAllowCmdEnv,
        cwd: outsidePrefix,
        hub: makeStubHub(cmdOrder).hub,
        instructions: verifiedCmdInstructions,
        runner: {
          start: () => {
            outsideRunnerCalled = true;
            throw new Error('runner must never run with out-of-root cwd');
          },
        },
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (line) => outsideErrs.push(line),
      },
    );
    assert.equal(outsideCode, 1);
    assert.equal(outsideRunnerCalled, false);
    assert.match(outsideErrs.join('\n'), /outside host allowedWorkdirRoots/i);

    // 3. allowCommandLane: true still enforces defPolicy='enforce' and artifactPolicy='enforce'
    //    even when env sets OWENLOOP_DEF_POLICY='off' and OWENLOOP_ARTIFACT_POLICY='off'.
    //    Seed a real unsigned workflow bundle into HOME's global store so source.prime(digest)
    //    succeeds and verification reaches defPolicy / host-approval enforcement rather than unknown-digest.
    const storedWorkflow = [
      'name: host-exec-policy-wf',
      'inputs:',
      '  - name: seed',
      '    seedOwed: true',
      'steps:',
      '  - name: cmd-step',
      '    consumes: [seed]',
      '    produces: [cmdOut]',
      '    command: echo ok',
      '  - name: builder',
      '    consumes: [cmdOut]',
      '    produces: [out]',
      '    terminal: true',
      '    capabilities: [build]',
      '    body: Build it.',
      '',
    ].join('\n');
    bundleSrcDir = writeBundleSource({
      name: 'host-exec-policy-wf',
      workflow: storedWorkflow,
    });
    const packed = packBundle(bundleSrcDir);
    const globalRoot = globalStoreRoot(dir);
    const storePaths = workflowStoreStatePaths(globalRoot);
    await installWorkflowBundle({
      bytes: packed.bytes,
      source: { kind: 'url', url: `https://hub.example/api/bundles/${packed.digest}` },
      root: globalRoot,
      level: 'global',
      projectRoot: join(allowedRoot, 'workflows'),
      globalRoot,
      lockPath: storePaths.lockPath,
      journalPath: storePaths.journalPath,
      recoveryMarkerDir: defaultRecoveryMarkerDir(dir),
      ingestor: createBundleIngestor(),
      verifier: createPreCommitVerifier({ env: { HOME: dir }, policy: 'off' }),
      expectedDigest: defDigest(packed.digest),
      verificationEvidence: { publication: { state: 'unsigned' } },
    });

    const relaxedEnv = {
      ...managedAllowCmdEnv,
      OWENLOOP_DEF_POLICY: 'off',
      OWENLOOP_ARTIFACT_POLICY: 'off',
    };
    const unmanagedRelaxedEnv = {
      HOME: dir,
      OWENLOOP_TOKEN: 'test-token',
      OWENLOOP_DEF_POLICY: 'off',
      OWENLOOP_ARTIFACT_POLICY: 'off',
    };

    // 3a. runExec refuses the stored unsigned/unpinned command bundle (reaches trust check, not unknown-digest)
    let unpinnedRunnerCalled = false;
    const defErrs: string[] = [];
    const storedCmdOrder: OrderPacket = {
      workflow: 'wf_host_wire',
      run: 'run_wire_1',
      step: 'cmd-step',
      key: '',
      defDigest: packed.digest,
      worker: 'command',
      inputs: ['seed'],
      outputs: ['cmdOut'],
      consumes: { seed: { text: 'hello' } },
      owes: [{ path: 'cmdOut', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    };
    const defCode = await runExec(
      ['wf_host_wire/run_wire_1', '--origin', 'http://127.0.0.1:1', '--heartbeat-interval', '20'],
      {
        env: relaxedEnv,
        cwd: allowedRoot,
        hub: makeStubHub(storedCmdOrder).hub,
        runner: {
          start: () => {
            unpinnedRunnerCalled = true;
            throw new Error('runner must never run for unpinned/unsigned definition');
          },
        },
        signalHost: fakeSignalHost(),
        out: () => {},
        err: (line) => defErrs.push(line),
      },
    );
    assert.equal(defCode, 1);
    assert.equal(unpinnedRunnerCalled, false);
    const defErrText = defErrs.join('\n');
    assert.doesNotMatch(defErrText, /no verified local workflow bundle|unknown-digest/i);
    assert.match(defErrText, /unverified-def|not in host pinnedDigests|unsigned/i);

    // 3b. Discriminate snapshot defPolicy='enforce' override on resolveStep vs unmanaged OWENLOOP_DEF_POLICY='off'
    const hostPolicySnapshot = readHostPolicySnapshot(managedAllowCmdEnv);
    assert.ok(hostPolicySnapshot);
    assert.equal(hostPolicySnapshot.policy.allowCommandLane, true);
    const storedAgentOrder: OrderPacket = {
      workflow: 'wf_host_wire',
      run: 'run_wire_1',
      step: 'builder',
      key: '',
      defDigest: packed.digest,
      inputs: ['cmdOut'],
      outputs: ['out'],
      consumes: { cmdOut: { text: 'hello' } },
      owes: [{ path: 'out', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    };
    const managedResolver = createDefaultStoreInstructionResolver({
      cwd: allowedRoot,
      env: relaxedEnv,
      hostPolicySnapshot,
    });
    const managedStepResult = await managedResolver.resolveStep(storedAgentOrder);
    assert.equal(managedStepResult.ok, false);
    if (!managedStepResult.ok) {
      assert.equal(managedStepResult.kind, 'unverified-def');
      assert.match(managedStepResult.reason, /unsigned|not in host pinnedDigests/i);
    }

    const unmanagedResolver = createDefaultStoreInstructionResolver({
      cwd: allowedRoot,
      env: unmanagedRelaxedEnv,
    });
    const unmanagedStepResult = await unmanagedResolver.resolveStep(storedAgentOrder);
    assert.equal(unmanagedStepResult.ok, true);

    // 3c. Discriminate snapshot artifactPolicy='enforce' override with hardRule: false vs unmanaged negative control
    const managedVerifier = createConsumedVerifier({
      env: relaxedEnv,
      now: () => Date.now(),
      hostPolicySnapshot,
    });
    const unprovenOrder: OrderPacket = {
      ...cmdOrder,
      inputs: ['plan'],
      consumes: { plan: { summary: 'unproven' } },
    };
    const consumedResult = await managedVerifier(unprovenOrder, { hardRule: false });
    assert.equal(consumedResult.ok, false);
    if (!consumedResult.ok) {
      assert.match(consumedResult.reason, /consumed artifact refusal/i);
    }

    const unmanagedVerifier = createConsumedVerifier({
      env: unmanagedRelaxedEnv,
      now: () => Date.now(),
    });
    const unmanagedConsumedResult = await unmanagedVerifier(unprovenOrder, { hardRule: false });
    assert.equal(unmanagedConsumedResult.ok, true);
  } finally {
    clearHostPolicySnapshotCache();
    if (bundleSrcDir !== undefined) rmSync(bundleSrcDir, { recursive: true, force: true });
    cleanupHardenedDir(dir);
  }
});
