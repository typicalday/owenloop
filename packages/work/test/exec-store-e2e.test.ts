import assert from 'node:assert/strict';
import { accessSync, chmodSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { finalizeDefs, loadDefFile, resolveCallsTarget } from '../../../src/defs.ts';
import { Engine } from '../../../src/engine.ts';
import { defInstructionDigest } from '../../../src/order-resolver.ts';
import { openStore } from '../../../src/store.ts';
import { createBundleIngestor, loadCasDefs } from '../../../src/store/index.ts';
import type { WorkflowDef } from '../../../src/types.ts';
import { installBundleFixture, tempDir, writeBundleSource } from '../../../test/helpers/store-fixture.ts';
import { createStoreInstructionResolver } from '../src/exec/instructions.ts';
import type { InstructionResolver } from '../src/exec/instructions.ts';
import { createExecLoop } from '../src/exec/loop.ts';
import { createDefaultRunner } from '../src/exec/runner.ts';
import { createHubClient } from '../src/hub/client.ts';
import type { CommandReceipt } from '../src/exec/receipt.ts';
import type { GetOrderResponse } from '../src/hub/types.ts';

const CWD = tempDir('owenloop-exec-store-e2e-cwd-');
const EXEC = { kind: 'exec' as const, id: 'store-e2e:worker' };
const LOCAL_COMMAND = 'printf "store-run\\n"';
const STORE_WORKFLOW = `name: exec-store-fixture
inputs:
  - name: seed
    seedOwed: true
steps:
  - name: builder
    consumes: [seed]
    produces: [out]
    terminal: true
    executor: command
    command: '${LOCAL_COMMAND}'
    body: ""
`;
const LOCKED_CHILD_COMMAND = 'printf "locked-child-run\\n"';
const LOCKED_CHILD_WORKFLOW = `name: child
inputs:
  - name: data
    seedOwed: true
steps:
  - name: child-runner
    consumes: [data]
    produces: [delivered]
    terminal: true
    executor: command
    command: '${LOCKED_CHILD_COMMAND}'
    body: ""
outputs: [delivered]
`;
const LOCKED_PARENT_COMMAND = 'printf "locked-parent-run\\n"';
const LOCKED_PARENT_WORKFLOW = `name: locked-parent
inputs:
  - name: seed
    seedOwed: true
steps:
  - name: ordinary
    consumes: [seed]
    produces: [ordinary-out]
    executor: command
    command: '${LOCKED_PARENT_COMMAND}'
    body: ""
  - name: invoke-child
    calls: child/child@1.0.0
    inputs:
      data: seed
    produces: [delivered]
  - name: finish
    consumes: [ordinary-out, delivered]
    produces: [out]
    terminal: true
    body: ""
outputs: [out]
`;
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface HubReq {
  verb: string;
  body: Record<string, unknown> | undefined;
}

async function startHub(order: GetOrderResponse): Promise<{ origin: string; reqs: HubReq[]; server: Server }> {
  const reqs: HubReq[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      const verb = (req.url ?? '').replace(/^\/api\//, '');
      reqs.push({ verb, body: raw === '' ? undefined : JSON.parse(raw) as Record<string, unknown> });
      res.setHeader('content-type', 'application/json');
      if (verb === 'get_order') res.end(JSON.stringify(order));
      else if (verb === 'submit') res.end(JSON.stringify({ text: '', outcome: 'green' }));
      else if (verb === 'ask') res.end(JSON.stringify({ text: '', ok: true, closed: true }));
      else res.end(JSON.stringify({ text: '' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, reqs, server };
}

function order(
  defDigest: string,
  remoteCommand: string,
  step = 'builder',
  identity: { workflow: string; run: string } = { workflow: 'wf1', run: 'run1' },
): GetOrderResponse {
  const packet = {
    run: identity.run,
    workflow: identity.workflow,
    step,
    key: 'k',
    inputs: [],
    outputs: [],
    worker: 'command',
    defDigest,
    consumes: {},
    owes: [{ path: 'artifacts/build', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
  };
  // Deliberately add an untrusted additive field at runtime. The production
  // resolver must ignore it because the local digest is the only instruction
  // authority.
  (packet as unknown as Record<string, unknown>)['command'] = remoteCommand;
  return { text: '', workflow: identity.workflow, run: identity.run, order: packet, lease: { claimed: true } };
}

function makeLoop(
  origin: string,
  resolver: InstructionResolver,
  env?: Record<string, string | undefined>,
  identity: { workflow: string; run: string } = { workflow: 'wf1', run: 'run1' },
): ReturnType<typeof createExecLoop> {
  return createExecLoop({
    hub: createHubClient({ origin, getToken: async () => 'store-e2e-token' }),
    runner: createDefaultRunner(),
    workflow: identity.workflow,
    run: identity.run,
    holder: EXEC,
    instructions: resolver,
    cwd: CWD,
    sleep: realSleep,
    now: () => Date.now(),
    out: () => {},
    err: () => {},
    heartbeatIntervalMs: 25,
    ...(env !== undefined ? { env } : {}),
  });
}

function pathExists(path: string): boolean {
  try {
    accessSync(path);
    return true;
  } catch {
    return false;
  }
}

test('exec store e2e: empty store refuses, installed bytes run, and tampering refuses without a child', async () => {
  const projectRoot = join(CWD, 'workflows');
  const sourceDir = writeBundleSource({ name: 'exec-store-fixture', workflow: STORE_WORKFLOW });
  const installed = await installBundleFixture({ sourceDir, root: projectRoot });
  const loaded = loadDefFile(join(installed.result.objectPath, 'workflow.yaml'));
  const def = finalizeDefs(new Map([[loaded.name, loaded]])).get(loaded.name);
  assert.ok(def !== undefined);
  const requested = installed.result.digest;
  const globalRoot = tempDir('owenloop-exec-store-global-');
  const resolver = createStoreInstructionResolver({
    projectRoot,
    globalRoot,
    verifier: createBundleIngestor(),
    definitionVerifier: () => ({ kind: 'verified', publisherKeyId: '', principal: '' }),
  });
  const marker = join(CWD, 'remote-command-ran');
  const remoteCommand = `touch ${marker}`;
  const first = await startHub(order(requested, remoteCommand));
  try {
    assert.equal(await makeLoop(first.origin, resolver).run(), 'submitted');
    const submit = first.reqs.find((request) => request.verb === 'submit');
    assert.ok(submit !== undefined);
    const receipt = submit.body?.['value'] as CommandReceipt;
    assert.equal(receipt.command, LOCAL_COMMAND);
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.outputHash, `sha256:${createHash('sha256').update('store-run\n').digest('hex')}`);
    assert.equal(first.reqs.filter((request) => request.verb === 'release').length, 0);
    assert.equal(pathExists(marker), false, 'the remote packet command was never spawned');
  } finally {
    first.server.close();
  }

  // A fresh resolver re-verifies the installed object. The old projection digest
  // remains on the packet, so changing workflow.yaml must refuse before spawn.
  chmodSync(installed.result.objectPath, 0o755);
  chmodSync(join(installed.result.objectPath, 'workflow.yaml'), 0o644);
  writeFileSync(join(installed.result.objectPath, 'workflow.yaml'), `${STORE_WORKFLOW}# tampered\n`);
  const tamperedResolver = createStoreInstructionResolver({
    projectRoot,
    globalRoot,
    verifier: createBundleIngestor(),
    definitionVerifier: () => ({ kind: 'verified', publisherKeyId: '', principal: '' }),
  });
  const second = await startHub(order(requested, remoteCommand));
  try {
    assert.equal(await makeLoop(second.origin, tamperedResolver).run(), 'unresolved-instructions');
    assert.equal(second.reqs.filter((request) => request.verb === 'submit').length, 0);
    assert.equal(second.reqs.filter((request) => request.verb === 'release').length, 1);
  } finally {
    second.server.close();
  }

  const emptyResolver = createStoreInstructionResolver({
    projectRoot: tempDir('owenloop-exec-empty-project-'),
    globalRoot: tempDir('owenloop-exec-empty-global-'),
    verifier: createBundleIngestor(),
  });
  const empty = await startHub(order('a'.repeat(64), remoteCommand));
  try {
    assert.equal(await makeLoop(empty.origin, emptyResolver).run(), 'unresolved-instructions');
    assert.equal(empty.reqs.filter((request) => request.verb === 'submit').length, 0);
    assert.equal(empty.reqs.filter((request) => request.verb === 'release').length, 1);
  } finally {
    empty.server.close();
  }
});

test('exec store e2e: a worker executes an unrelated locked parent step, then the engine dispatches and a worker executes the pinned child', async () => {
  const projectRoot = join(tempDir('owenloop-locked-worker-project-'), 'workflows');
  const child = await installBundleFixture({
    root: projectRoot,
    sourceDir: writeBundleSource({ name: 'child', workflow: LOCKED_CHILD_WORKFLOW }),
  });
  const parent = await installBundleFixture({
    root: projectRoot,
    sourceDir: writeBundleSource({
      name: 'locked-parent',
      workflow: LOCKED_PARENT_WORKFLOW,
      lock: { 'child/child@1.0.0': child.result.digest },
    }),
  });
  const resolver = createStoreInstructionResolver({
    projectRoot,
    globalRoot: tempDir('owenloop-locked-worker-global-'),
    verifier: createBundleIngestor(),
    definitionVerifier: () => ({ kind: 'verified', publisherKeyId: '', principal: '' }),
  });
  const parentIdentity = { workflow: 'wf-locked-parent', run: 'run-locked-parent' };
  const remoteParentMarker = join(CWD, 'locked-remote-parent-ran');
  const parentHub = await startHub(order(
    parent.result.digest,
    `touch ${remoteParentMarker}`,
    'ordinary',
    parentIdentity,
  ));
  try {
    assert.equal(await makeLoop(parentHub.origin, resolver, undefined, parentIdentity).run(), 'submitted');
    const submitted = parentHub.reqs.find((request) => request.verb === 'submit');
    assert.ok(submitted !== undefined);
    assert.equal((submitted.body?.['value'] as CommandReceipt).command, LOCKED_PARENT_COMMAND);
    assert.equal(pathExists(remoteParentMarker), false, 'the parent packet command is not trusted');
  } finally {
    parentHub.server.close();
  }

  const defs = new Map<string, WorkflowDef>();
  for (const registration of loadCasDefs({
    projectRoot,
    globalRoot: projectRoot,
    warn: () => {},
  })) {
    defs.set(registration.key, registration.def);
  }
  const state = openStore(join(tempDir('owenloop-locked-worker-engine-'), 'state.db'));
  let childWorkflow: string | undefined;
  try {
    const engine = new Engine(state, (name, from) => {
      const def = from === undefined ? defs.get(name) : resolveCallsTarget(defs, name, from);
      if (def === undefined) throw new Error(`unknown workflow definition '${name}'`);
      return def;
    });
    const parentWorkflow = engine.createInstance('locked-parent/locked-parent@1.0.0', {
      provide: { seed: { ready: true } },
    });
    engine.tick(parentWorkflow, { deep: false });
    const dispatched = state.findChildByParent(parentWorkflow, 'delivered');
    assert.ok(dispatched, 'the Engine provisioned the locked child');
    childWorkflow = dispatched.id;
    assert.equal(
      state.getWorkflow(dispatched.id)?.defSnapshot?.bundleDigest,
      child.result.digest,
      'dispatch uses the parent manifest lock digest',
    );
  } finally {
    state.close();
  }
  assert.ok(childWorkflow !== undefined);

  const childIdentity = { workflow: childWorkflow, run: 'run-locked-child' };
  const remoteChildMarker = join(CWD, 'locked-remote-child-ran');
  const childHub = await startHub(order(
    child.result.digest,
    `touch ${remoteChildMarker}`,
    'child-runner',
    childIdentity,
  ));
  try {
    assert.equal(await makeLoop(childHub.origin, resolver, undefined, childIdentity).run(), 'submitted');
    const submitted = childHub.reqs.find((request) => request.verb === 'submit');
    assert.ok(submitted !== undefined);
    assert.equal((submitted.body?.['value'] as CommandReceipt).command, LOCKED_CHILD_COMMAND);
    assert.equal(pathExists(remoteChildMarker), false, 'the child packet command is not trusted');
  } finally {
    childHub.server.close();
  }
});

test('exec store e2e: installed bundle scripts run and loose definitions get the absence error', async () => {
  const command = 'node "$OWENLOOP_BUNDLE_DIR/scripts/provision.mjs"';
  const workflow = `name: exec-bundle-assets-fixture
inputs:
  - name: seed
    seedOwed: true
steps:
  - name: builder
    consumes: [seed]
    produces: [out]
    terminal: true
    executor: command
    command: '${command}'
    body: ""
`;
  const sourceDir = writeBundleSource({
    name: 'exec-bundle-assets-fixture',
    workflow,
    files: {
      'scripts/provision.mjs': "process.stdout.write('bundle-script\\n');\n",
    },
  });
  const projectRoot = join(tempDir('owenloop-exec-bundle-project-'), 'workflows');
  const installed = await installBundleFixture({ sourceDir, root: projectRoot });
  const loaded = loadDefFile(join(installed.result.objectPath, 'workflow.yaml'));
  const def = finalizeDefs(new Map([[loaded.name, loaded]])).get(loaded.name);
  assert.ok(def !== undefined);
  const requested = defInstructionDigest(def);
  const resolver = createStoreInstructionResolver({
    projectRoot,
    globalRoot: tempDir('owenloop-exec-bundle-global-'),
    verifier: createBundleIngestor(),
    definitionVerifier: () => ({ kind: 'verified', publisherKeyId: '', principal: '' }),
  });

  const savedPath = process.env['PATH'];
  process.env['PATH'] = dirname(process.execPath);
  try {
    const bundled = await startHub(order(requested, 'printf "remote command must not run\\n"'));
    try {
      assert.equal(await makeLoop(bundled.origin, resolver).run(), 'submitted');
      const submit = bundled.reqs.find((request) => request.verb === 'submit');
      assert.ok(submit !== undefined);
      const receipt = submit.body?.['value'] as CommandReceipt;
      assert.equal(receipt.command, command);
      assert.equal(receipt.exitCode, 0, receipt.outputTail);
      assert.match(receipt.outputTail, /bundle-script/);
    } finally {
      bundled.server.close();
    }

    // ExecLoopOptions.env is a narrow config/credential map, not a child env.
    // A real spawn must still resolve node from the actual parent PATH.
    const narrowEnvRun = await startHub(order(requested, 'printf "remote command must not run\\n"'));
    try {
      const narrowEnv = { HOME: tempDir('owenloop-exec-narrow-config-') };
      assert.equal(await makeLoop(narrowEnvRun.origin, resolver, narrowEnv).run(), 'submitted');
      const submit = narrowEnvRun.reqs.find((request) => request.verb === 'submit');
      assert.ok(submit !== undefined);
      const receipt = submit.body?.['value'] as CommandReceipt;
      assert.equal(receipt.exitCode, 0, receipt.outputTail);
      assert.match(receipt.outputTail, /bundle-script/);
    } finally {
      narrowEnvRun.server.close();
    }

    const looseCommand = 'if [ -z "${OWENLOOP_BUNDLE_DIR:-}" ]; then printf "this workflow must run from an installed bundle\\n" >&2; exit 64; fi; node "$OWENLOOP_BUNDLE_DIR/scripts/provision.mjs"';
    const looseResolver: InstructionResolver = {
      resolveCommand: async () => ({ ok: true, command: looseCommand }),
      resolveStep: async () => ({ ok: false, kind: 'unknown-step', reason: 'not used' }),
    };
    const savedBundleDir = process.env['OWENLOOP_BUNDLE_DIR'];
    process.env['OWENLOOP_BUNDLE_DIR'] = '/ambient/leaked/bundle';
    const loose = await startHub(order('loose-def', 'ignored remote command'));
    try {
      assert.equal(await makeLoop(loose.origin, looseResolver).run(), 'command-failed');
      assert.equal(loose.reqs.filter((request) => request.verb === 'submit').length, 0);
      const ask = loose.reqs.find((request) => request.verb === 'ask');
      assert.ok(ask !== undefined);
      assert.match(ask.body?.['question'] as string, /exit code: 64/);
      assert.match(ask.body?.['question'] as string, /this workflow must run from an installed bundle/);
      const receipt = JSON.parse(ask.body?.['context'] as string) as CommandReceipt;
      assert.equal(receipt.exitCode, 64, receipt.outputTail);
      assert.match(receipt.outputTail, /this workflow must run from an installed bundle/);
    } finally {
      loose.server.close();
      if (savedBundleDir === undefined) delete process.env['OWENLOOP_BUNDLE_DIR'];
      else process.env['OWENLOOP_BUNDLE_DIR'] = savedBundleDir;
    }
  } finally {
    if (savedPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = savedPath;
  }
});

test('exec store e2e: loose commands receive the held child identity instead of ambient values', async () => {
  const command = 'printf "id=%s/%s\\n" "$OWENLOOP_WORKFLOW" "$OWENLOOP_RUN"';
  const resolver: InstructionResolver = {
    resolveCommand: async () => ({ ok: true, command }),
    resolveStep: async () => ({ ok: false, kind: 'unknown-step', reason: 'not used' }),
  };
  const requested = { workflow: 'wf-parent-address', run: 'run-loop-authority' };
  const child = { ...requested, workflow: 'wf-held-child' };
  const savedWorkflow = process.env['OWENLOOP_WORKFLOW'];
  const savedRun = process.env['OWENLOOP_RUN'];
  process.env['OWENLOOP_WORKFLOW'] = 'wf-ambient-leak';
  process.env['OWENLOOP_RUN'] = 'run-ambient-leak';
  try {
    const execution = await startHub(order('loose-def', 'ignored remote command', 'builder', child));
    try {
      assert.equal(await makeLoop(execution.origin, resolver, undefined, requested).run(), 'submitted');
      const submit = execution.reqs.find((request) => request.verb === 'submit');
      assert.ok(submit !== undefined);
      const receipt = submit.body?.['value'] as CommandReceipt;
      assert.equal(receipt.command, command);
      assert.equal(receipt.exitCode, 0, receipt.outputTail);
      assert.equal(receipt.outputTail, 'id=wf-held-child/run-loop-authority\n');
      assert.equal(receipt.workflow, child.workflow);
      assert.equal(submit.body?.['workflow'], requested.workflow);
    } finally {
      execution.server.close();
    }
  } finally {
    if (savedWorkflow === undefined) delete process.env['OWENLOOP_WORKFLOW'];
    else process.env['OWENLOOP_WORKFLOW'] = savedWorkflow;
    if (savedRun === undefined) delete process.env['OWENLOOP_RUN'];
    else process.env['OWENLOOP_RUN'] = savedRun;
  }
});
