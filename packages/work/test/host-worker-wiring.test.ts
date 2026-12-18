import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  HOST_POLICY_SNAPSHOT_ENV,
  clearHostPolicySnapshotCache,
  writeHostPolicySnapshot,
} from '../src/host/snapshot.ts';
import type { HubClient } from '../src/hub/client.ts';
import type { GetOrderResponse, OrderPacket } from '../src/hub/types.ts';
import { run as runAgent } from '../src/roles/agent-run.ts';
import { run as runExec } from '../src/roles/exec.ts';
import { run as runHold } from '../src/roles/hold.ts';
import type { SignalHost } from '../src/roles/signals.ts';
import { createFakeAdapter } from '../src/harness/fake.ts';
import { register } from '../src/harness/registry.ts';
import type { InstructionResolver } from '../src/exec/instructions.ts';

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

function makeStubHub(order: OrderPacket): { hub: HubClient; releases: Array<{ reason?: string }> } {
  const releases: Array<{ reason?: string }> = [];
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
    submit: async () => ({ text: 'ok', closed: true }),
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
  return { hub, releases };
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
