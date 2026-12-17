/**
 * End-to-end and race-barrier verification for multi-shift management and live
 * crew changes (`start`, `list`, `status`, `add`, `remove`, `next`, `end`).
 *
 * Covers:
 *  1. Loop-level in-flight poll barrier & local-queue flush on crew removal.
 *  2. Shipped-CLI Logistics/QA controllable-step proof against an isolated hub:
 *     - start logistics shift, add qa, start controllable QA step
 *     - remove qa while QA step is actively running
 *     - offer new QA-only, Logistics-only, and shared (QA + Logistics) work
 *     - verify original QA step finishes, new QA-only stays unclaimed, and
 *       Logistics + shared work proceed
 *     - verify truthful `in_flight` crew attribution (never fabricating crews)
 *     - verify last-crew removal is refused and never widens to --all
 *  3. Two independent shifts on one machine without `--state-dir`:
 *     - second terminal discovers both via `shift list`
 *     - ambiguous targeting shows choices and makes no change
 *     - ending one shift leaves the other working
 *     - passing a crew name to `shift end` refuses safely and hints `shift remove`
 *  4. Concurrent CLI edits from two terminals (`add qa` + `add docs`) without
 *     overwriting each other.
 *  5. `--all` shift refuses single-crew removal/addition, and existing
 *     `--state-dir` single-shift scripts continue working identically.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { defInstructionDigest } from '../../../src/order-resolver.ts';
import { finalizeDefs, loadDefFile } from '../../../src/defs.ts';
import { installSignedBundleFixture, writeBundleSource } from '../../../test/helpers/store-fixture.ts';
import type { HubClient } from '../src/hub/client.ts';
import type { ReleaseRequest, WhatsNextRequest, WorkOrder } from '../src/hub/types.ts';
import { createShiftLoop } from '../src/shift/loop.ts';
import type { ShiftEvent, ShiftStatus } from '../src/shift/protocol.ts';
import { readChildRecords, writeChildRecord } from '../src/shift/state.ts';
import { startMockHub, until, type HubReq } from './helpers/mcp-stdio-client.ts';
import { strippedOwenloopEnv } from './helpers/ambient-env.ts';

const BIN = fileURLToPath(new URL('../../../bin/owenloop.mjs', import.meta.url));
const TOKEN = 'tok-shift-crew-mgmt';

interface CommandResult {
  child: ChildProcess;
  result: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

interface HubOrderState {
  workflow: string;
  run: string;
  step: string;
  /** Crews eligible to claim this step on the test hub. */
  eligibleCrews: string[];
  /** What the hub projects in `order.crews` (undefined simulates unknown/unattributed). */
  projectedCrews?: string[];
  status: 'ready' | 'claimed' | 'submitted';
  claimedByCrews?: string[];
  submittedValue?: unknown;
  releases: Array<{ reason?: string }>;
}

let root: string;
let home: string;
let stateBase: string;
let cacheDir: string;
let commands: CommandResult[];

beforeEach(() => {
  // Keep paths short so macOS's 104-byte Unix socket address limit never trips
  // for managed `<baseStateDir>/s/<slot>/shift.sock.lock`, while honoring the
  // writable sandbox TMPDIR under `OWENLOOP_COMMAND_SANDBOX=1`.
  const tmpBase = process.env['OWENLOOP_COMMAND_SANDBOX'] === '1' ? tmpdir() : '/tmp';
  root = mkdtempSync(join(tmpBase, 'ol-scm-'));
  home = join(root, 'h');
  stateBase = join(root, 's');
  cacheDir = join(root, 'c');
  mkdirSync(home, { recursive: true });
  mkdirSync(stateBase, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  commands = [];
});

function makeWritableTree(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) makeWritableTree(join(path, entry));
    chmodSync(path, 0o755);
  } else {
    chmodSync(path, 0o644);
  }
}

function collectStateDirs(base: string): string[] {
  const execRoot = join(base, 'owenloop', 'exec');
  const dirs = [execRoot];
  const shiftsDir = join(execRoot, 's');
  if (existsSync(shiftsDir)) {
    for (const entry of readdirSync(shiftsDir)) dirs.push(join(shiftsDir, entry));
  }
  return dirs;
}

afterEach(async () => {
  for (const command of commands) {
    if (command.child.exitCode === null) command.child.kill('SIGKILL');
  }
  await Promise.allSettled(commands.map((command) => command.result));

  // Best-effort cleanup of any detached exec children left behind if a test failed early.
  for (const dir of collectStateDirs(stateBase)) {
    if (!existsSync(dir)) continue;
    for (const rec of readChildRecords(dir)) {
      try {
        process.kill(rec.pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  }
  if (lstatSync(root, { throwIfNoEntry: false })) makeWritableTree(root);
  rmSync(root, { recursive: true, force: true });
});

function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    ...strippedOwenloopEnv(),
    HOME: home,
    XDG_STATE_HOME: stateBase,
    OWENLOOP_TOKEN: TOKEN,
    NODE_NO_WARNINGS: '1',
    ...extra,
  };
}

function runCli(args: string[], extraEnv: Record<string, string | undefined> = {}, cwd?: string): CommandResult {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...process.env, ...baseEnv(extraEnv) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const handle = { child, result };
  commands.push(handle);
  return handle;
}

function parseJson<T>(res: { code: number | null; stdout: string; stderr: string }): T {
  try {
    return JSON.parse(res.stdout) as T;
  } catch (error) {
    assert.fail(
      `expected JSON stdout (exit=${String(res.code)}): ${error instanceof Error ? error.message : String(error)}\n` +
        `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }
}

async function untilAsync(
  predicate: () => Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label} (${timeoutMs}ms)`);
}

async function installWorkflow(workflowYaml: string): Promise<string> {
  const sourceDir = writeBundleSource({ name: 'logistics-qa', workflow: workflowYaml });
  const installed = await installSignedBundleFixture({
    sourceDir,
    root: join(home, '.owenloop', 'workflows'),
    home,
    configHome: home,
  });
  const loaded = loadDefFile(join(installed.result.objectPath, 'workflow.yaml'));
  const definition = finalizeDefs(new Map([[loaded.name, loaded]])).get(loaded.name);
  assert.ok(definition !== undefined);
  return defInstructionDigest(definition);
}

async function startCrewRoutedHub(defDigest: string) {
  let cursor = 1;
  const orders = new Map<string, HubOrderState>();
  const reqs: HubReq[] = [];
  const addOrder = (spec: Omit<HubOrderState, 'status' | 'releases'>): HubOrderState => {
    const state: HubOrderState = { ...spec, status: 'ready', releases: [] };
    orders.set(spec.run, state);
    cursor++;
    return state;
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const verb = url.pathname.replace(/^\/api\//, '');
      const body = raw === '' ? undefined : (JSON.parse(raw) as Record<string, unknown>);
      reqs.push({ verb, auth: req.headers.authorization, body, at: Date.now() });
      const send = (payload: unknown): void => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload));
      };

      if (verb === 'wake') {
        const rawCursor = url.searchParams.get('cursor');
        const requested = rawCursor === null ? 0 : Number(rawCursor);
        send({ text: '', cursor, changed: !Number.isFinite(requested) || requested < cursor });
        return;
      }
      if (verb === 'presence_ping') {
        send({ text: '', ok: true, name: String(body?.['name'] ?? 'shift'), lastSeen: Date.now() });
        return;
      }
      if (verb === 'rosters') {
        send({ text: '', global: {}, crews: [] });
        return;
      }
      if (verb === 'whats_next') {
        const workflow = body?.['workflow'] as string | undefined;
        if (workflow === undefined) {
          const byWf = new Map<string, number>();
          for (const o of orders.values()) {
            if (o.status === 'ready') byWf.set(o.workflow, (byWf.get(o.workflow) ?? 0) + 1);
          }
          send({
            text: '',
            instances: [...byWf.entries()].map(([wf, eligible]) => ({
              workflow: wf,
              def: 'logistics-qa',
              done: false,
              eligible,
              blocked: 0,
              owedSeededInputs: [],
            })),
          });
          return;
        }
        const serveCrews = (body?.['serve_crews'] as string[] | undefined) ?? [];
        const claimedNow: WorkOrder[] = [];
        for (const o of orders.values()) {
          if (o.workflow !== workflow || o.status !== 'ready') continue;
          const matches = serveCrews.length === 0 || o.eligibleCrews.some((crew) => serveCrews.includes(crew));
          if (!matches) continue;
          o.status = 'claimed';
          o.claimedByCrews = [...serveCrews];
          claimedNow.push({
            workflow: o.workflow,
            run: o.run,
            step: o.step,
            defDigest,
            worker: 'command',
            ...(o.projectedCrews !== undefined ? { crews: [...o.projectedCrews] } : {}),
            consumes: {},
            expected_outputs: [{ path: `${o.step}-out` }],
            feedback: [],
            advisory: {},
            submit_hint: '',
          });
        }
        send({ text: '', workflow, def: 'logistics-qa', orders: claimedNow });
        return;
      }
      if (verb === 'get_order') {
        const run = String(body?.['run'] ?? '');
        const o = orders.get(run);
        if (o === undefined) {
          send({ text: '', workflow: String(body?.['workflow'] ?? ''), run, order: null, lease: { claimed: false } });
          return;
        }
        send({
          text: '',
          workflow: o.workflow,
          run: o.run,
          order: {
            run: o.run,
            workflow: o.workflow,
            step: o.step,
            key: o.step,
            defDigest,
            inputs: [],
            outputs: [`${o.step}-out`],
            worker: 'command',
            ...(o.projectedCrews !== undefined ? { crews: [...o.projectedCrews] } : {}),
            consumes: {},
            owes: [{ path: `${o.step}-out`, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
          },
          lease: { claimed: o.status === 'claimed', outcome: o.status === 'submitted' ? 'green' : undefined },
        });
        return;
      }
      if (verb === 'heartbeat') {
        send({ text: 'ok' });
        return;
      }
      if (verb === 'submit') {
        const run = String(body?.['run'] ?? '');
        const o = orders.get(run);
        if (o !== undefined) {
          o.status = 'submitted';
          o.submittedValue = body?.['value'];
          cursor++;
        }
        send({ text: 'submitted', outcome: 'green', closed: true });
        return;
      }
      if (verb === 'release') {
        const run = String(body?.['run'] ?? '');
        const o = orders.get(run);
        if (o !== undefined && o.status === 'claimed') {
          o.status = 'ready';
          o.releases.push({ reason: body?.['reason'] as string | undefined });
          cursor++;
        }
        send({ text: 'released', released: true });
        return;
      }
      send({ text: '' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, reqs, server, orders, addOrder };
}

test('in-flight whats_next barrier releases stale orders and flushes queued claims when scope narrows', async () => {
  const loopStateDir = join(root, 'loop-state');
  mkdirSync(loopStateDir, { recursive: true });

  let whatsNextEntered!: () => void;
  let resolveWhatsNext!: (res: { text: string; workflow: string; def: string; orders: WorkOrder[] }) => void;
  const entered = new Promise<void>((resolve) => { whatsNextEntered = resolve; });
  const inFlightResponse = new Promise<{ text: string; workflow: string; def: string; orders: WorkOrder[] }>((resolve) => {
    resolveWhatsNext = resolve;
  });

  let releaseEntered!: () => void;
  let finishRelease!: () => void;
  const releaseStarted = new Promise<void>((resolve) => { releaseEntered = resolve; });
  const releaseGate = new Promise<void>((resolve) => { finishRelease = resolve; });

  const released: Array<{ workflow: string; run: string; reason?: string }> = [];
  const spawnedRuns: string[] = [];
  const events: ShiftEvent[] = [];
  let whatsNextCalls = 0;

  const hub: HubClient = {
    wake: async () => ({ text: '', cursor: 1, changed: true }),
    presencePing: async () => ({ text: '', ok: true, name: 'box', lastSeen: 1 }),
    whatsNext: async (req: WhatsNextRequest) => {
      if (req.workflow === undefined) {
        return {
          text: '',
          instances: [{ workflow: 'wf_1', def: 'd', done: false, eligible: 1, blocked: 0, owedSeededInputs: [] }],
        };
      }
      whatsNextCalls++;
      if (whatsNextCalls === 1) {
        whatsNextEntered();
        return inFlightResponse;
      }
      return { text: '', workflow: req.workflow, def: 'd', orders: [] };
    },
    release: async (req: ReleaseRequest) => {
      if ('run' in req) {
        released.push({ workflow: req.workflow, run: req.run, reason: req.reason });
        releaseEntered();
        await releaseGate;
      }
      return { text: '', released: true };
    },
  } as unknown as HubClient;

  const loop = createShiftLoop({
    hub,
    spawner: (req) => {
      spawnedRuns.push(req.run);
      return { pid: 99999 };
    },
    sleep: async () => {},
    now: () => 1_000,
    out: () => {},
    err: () => {},
    onEvent: (event) => events.push(event),
    cacheDir,
    stateDir: loopStateDir,
    cap: 3,
    serveCrews: ['logistics', 'qa'],
    name: 'box',
    pollIntervalMs: 5_000,
    presenceIntervalMs: 60_000,
    isAlive: () => false,
  });

  // Start sweep with ['logistics', 'qa'] — pauses mid-flight on targeted whats_next.
  const iterPromise = loop.iterate();
  await entered;

  // User removes QA while whats_next is still in flight.
  loop.setShift({ serveCrews: ['logistics'] });
  let settled = false;
  const barrierPromise = loop.settleScopeChange!().then(() => { settled = true; });

  // Barrier must stay pending while the stale whats_next is still in flight.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false, 'settleScopeChange must wait for the in-flight whats_next');

  // Now the stale whats_next returns a QA-only order.
  resolveWhatsNext({
    text: '',
    workflow: 'wf_1',
    def: 'd',
    orders: [{
      workflow: 'wf_1',
      run: 'run_qa_stale',
      step: 'qa-step',
      defDigest: 'sha256:abc',
      crews: ['qa'],
      consumes: {},
      expected_outputs: [],
      feedback: [],
      advisory: {},
      submit_hint: '',
    }],
  });

  // Barrier must also wait for the stale order release to complete.
  await releaseStarted;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false, 'settleScopeChange must wait for stale order release');
  finishRelease();

  await barrierPromise;
  await iterPromise;

  assert.equal(settled, true);
  assert.deepEqual(spawnedRuns, [], 'stale QA order from in-flight poll must never be spawned');
  assert.equal(released.length, 1);
  assert.equal(released[0]!.run, 'run_qa_stale');
  assert.match(released[0]!.reason ?? '', /scope-changed/);
  assert.ok(events.some((e) => e.type === 'order-dropped' && e.run === 'run_qa_stale' && e.reason === 'scope-changed'));
});

test('localQueueHoldMs queued claims are released when a crew is removed before dispatch', async () => {
  const loopStateDir = join(root, 'queue-state');
  mkdirSync(loopStateDir, { recursive: true });

  const released: Array<{ workflow: string; run: string; reason?: string }> = [];
  const spawned: string[] = [];
  let childAlive = true;
  let offered = false;

  const hub: HubClient = {
    wake: async () => ({ text: '', cursor: 1, changed: !offered }),
    presencePing: async () => ({ text: '', ok: true, name: 'box', lastSeen: 1 }),
    whatsNext: async (req: WhatsNextRequest) => {
      if (req.workflow === undefined) {
        return {
          text: '',
          instances: [{ workflow: 'wf_q', def: 'd', done: false, eligible: offered ? 0 : 2, blocked: 0, owedSeededInputs: [] }],
        };
      }
      if (offered) return { text: '', workflow: 'wf_q', def: 'd', orders: [] };
      offered = true;
      return {
        text: '',
        workflow: 'wf_q',
        def: 'd',
        orders: [
          {
            workflow: 'wf_q', run: 'run_1', step: 's1', defDigest: 'sha256:1', crews: ['logistics'],
            consumes: {}, expected_outputs: [], feedback: [], advisory: {}, submit_hint: '',
          },
          {
            workflow: 'wf_q', run: 'run_2_queued', step: 'qa-step', defDigest: 'sha256:2', crews: ['qa'],
            consumes: {}, expected_outputs: [], feedback: [], advisory: {}, submit_hint: '',
          },
        ],
      };
    },
    release: async (req: ReleaseRequest) => {
      if ('run' in req) released.push({ workflow: req.workflow, run: req.run, reason: req.reason });
      return { text: '', released: true };
    },
  } as unknown as HubClient;

  const loop = createShiftLoop({
    hub,
    spawner: (req) => {
      spawned.push(req.run);
      return { pid: 55555 };
    },
    sleep: async () => {},
    now: () => 1_000,
    out: () => {},
    err: () => {},
    cacheDir,
    stateDir: loopStateDir,
    cap: 1,
    execReserve: 0,
    maxConcurrentAgents: 1,
    localQueueHoldMs: 30_000,
    serveCrews: ['logistics', 'qa'],
    name: 'box',
    pollIntervalMs: 5_000,
    presenceIntervalMs: 60_000,
    isAlive: () => childAlive,
  });

  // First sweep dispatches run_1 (fills cap=1) and queues run_2_queued locally.
  await loop.iterate();
  assert.deepEqual(spawned, ['run_1']);
  assert.equal(released.length, 0);

  // Remove QA before run_1 finishes: run_2_queued is immediately released back to hub.
  loop.setShift({ serveCrews: ['logistics'] });
  await loop.settleScopeChange!();
  assert.equal(released.length, 1);
  assert.equal(released[0]!.run, 'run_2_queued');
  assert.match(released[0]!.reason ?? '', /scope-changed/);

  // Free capacity: run_2_queued must NOT be spawned.
  childAlive = false;
  await loop.iterate();
  assert.deepEqual(spawned, ['run_1']);
});

test('decisive Logistics/QA CLI proof: remove QA while step runs, finish original, ignore new QA-only, serve Logistics & shared', async () => {
  const startedMarker = join(root, 'qa1-started');
  const releaseGate = join(root, 'qa1-release');
  const qaScript = join(root, 'qa-controllable.mjs');
  writeFileSync(
    qaScript,
    `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(startedMarker)}, 'running');
while (!existsSync(${JSON.stringify(releaseGate)})) {
  await new Promise((r) => setTimeout(r, 20));
}
process.stdout.write(JSON.stringify({ ok: true, finished: 'qa-1' }) + '\\n');
`,
  );

  const logStartedMarker = join(root, 'log1-started');
  const logReleaseGate = join(root, 'log1-release');
  const logScript = join(root, 'log-controllable.mjs');
  writeFileSync(
    logScript,
    `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(logStartedMarker)}, 'running');
while (!existsSync(${JSON.stringify(logReleaseGate)})) {
  await new Promise((r) => setTimeout(r, 20));
}
process.stdout.write(JSON.stringify({ ok: true, step: 'logistics-work' }) + '\\n');
`,
  );

  const workflowYaml = `name: logistics-qa
inputs:
  - name: seed
    seedOwed: true
steps:
  - name: qa-work
    consumes: [seed]
    produces: [qa-work-out]
    executor: command
    command: '${process.execPath} ${qaScript}'
    body: ""
  - name: qa-new
    consumes: [seed]
    produces: [qa-new-out]
    executor: command
    command: '${process.execPath} -e "console.log(JSON.stringify({ok:true,step:\\"qa-new\\"}))"'
    body: ""
  - name: logistics-work
    consumes: [seed]
    produces: [logistics-work-out]
    executor: command
    command: '${process.execPath} ${logScript}'
    body: ""
  - name: shared-work
    consumes: [seed]
    produces: [shared-work-out]
    terminal: true
    executor: command
    command: '${process.execPath} -e "console.log(JSON.stringify({ok:true,step:\\"shared-work\\"}))"'
    body: ""
`;
  const defDigest = await installWorkflow(workflowYaml);
  const hub = await startCrewRoutedHub(defDigest);

  // Start one Logistics shift via the shipped CLI — NO --state-dir!
  const daemon = runCli([
    'shift', 'start', 'logistics',
    '--name', 'logistics',
    '--origin', hub.origin,
    '--cap', '3',
    '--poll-interval', '40',
    '--cache-dir', cacheDir,
  ]);

  try {
    // Wait until shift is discoverable via `owenloop shift status` (no --state-dir).
    await untilAsync(async () => {
      const res = await runCli(['shift', 'status']).result;
      if (res.code !== 0) return false;
      const body = parseJson<{ name?: string; status?: string }>(res);
      return body.name === 'logistics';
    }, 'logistics shift to become ready', 10_000);

    // Bring QA onto the existing shift; adding QA twice is safe/idempotent.
    const add1 = await runCli(['shift', 'add', 'qa']).result;
    assert.equal(add1.code, 0, add1.stderr);
    assert.deepEqual(parseJson<ShiftStatus>(add1).serve_crews, ['logistics', 'qa']);

    const add2 = await runCli(['shift', 'add', 'qa']).result;
    assert.equal(add2.code, 0, add2.stderr);
    assert.deepEqual(parseJson<ShiftStatus>(add2).serve_crews, ['logistics', 'qa']);

    // Offer a controllable QA-only step (`qa-1`, projected crews=['qa']).
    const qa1 = hub.addOrder({
      workflow: 'wf_qa1',
      run: 'run_qa_1',
      step: 'qa-work',
      eligibleCrews: ['qa'],
      projectedCrews: ['qa'],
    });

    // Wait until qa-1 is actually executing inside its detached worker.
    await until(() => existsSync(startedMarker), 'qa-1 controllable worker to start', 10_000);

    const statusDuringQa = await runCli(['shift', 'status']).result;
    assert.equal(statusDuringQa.code, 0, statusDuringQa.stderr);
    const parsedDuringQa = parseJson<ShiftStatus>(statusDuringQa);
    assert.equal(parsedDuringQa.running, 1);
    assert.deepEqual(parsedDuringQa.serve_crews, ['logistics', 'qa']);
    assert.equal(parsedDuringQa.in_flight?.length, 1);
    assert.equal(parsedDuringQa.in_flight?.[0]?.run, 'run_qa_1');
    assert.deepEqual(parsedDuringQa.in_flight?.[0]?.crews, ['qa']);

    // Remove QA WHILE qa-1 is actively running!
    const rem1 = await runCli(['shift', 'remove', 'qa']).result;
    assert.equal(rem1.code, 0, rem1.stderr);
    const parsedRem1 = parseJson<ShiftStatus>(rem1);
    assert.deepEqual(parsedRem1.serve_crews, ['logistics']);
    assert.equal(parsedRem1.running, 1, 'qa-1 must keep running after QA is removed');

    // Removing QA a second time is safe/idempotent.
    const rem2 = await runCli(['shift', 'remove', 'qa']).result;
    assert.equal(rem2.code, 0, rem2.stderr);
    assert.deepEqual(parseJson<ShiftStatus>(rem2).serve_crews, ['logistics']);

    // Hub receives updated presence_ping advertising only ['logistics'].
    await until(
      () => [...hub.reqs].reverse().find((r: HubReq) => r.verb === 'presence_ping')?.body?.['serve_crews']?.toString() === 'logistics',
      'updated presence ping with only logistics',
      5_000,
    );

    // While qa-1 is STILL running, offer:
    //  - qa-2 (QA-only) -> must stay UNCLAIMED
    //  - log-1 (Logistics-only, with omitted projectedCrews to prove no fabrication) -> must complete
    //  - shared-1 (qualifies through BOTH QA and Logistics) -> must complete through Logistics
    const qa2 = hub.addOrder({
      workflow: 'wf_qa2',
      run: 'run_qa_2',
      step: 'qa-new',
      eligibleCrews: ['qa'],
      projectedCrews: ['qa'],
    });
    const log1 = hub.addOrder({
      workflow: 'wf_log1',
      run: 'run_log_1',
      step: 'logistics-work',
      eligibleCrews: ['logistics'],
      // Omit projectedCrews to prove the runtime never invents a crew when unknown.
    });
    const shared1 = hub.addOrder({
      workflow: 'wf_shared1',
      run: 'run_shared_1',
      step: 'shared-work',
      eligibleCrews: ['qa', 'logistics'],
      projectedCrews: ['qa', 'logistics'],
    });

    // Wait until log-1 is running (and shared-1 completes) while qa-1 is still running,
    // then inspect live status to prove unattributed log-1 omits `in_flight[].crews`!
    await until(() => existsSync(logStartedMarker) && shared1.status === 'submitted', 'log-1 to start and shared-1 to complete', 10_000);
    const statusBothRunning = parseJson<ShiftStatus>(await runCli(['shift', 'status']).result);
    assert.equal(statusBothRunning.running, 2);
    const qaInFlight = statusBothRunning.in_flight?.find((item) => item.run === 'run_qa_1');
    const logInFlight = statusBothRunning.in_flight?.find((item) => item.run === 'run_log_1');
    assert.deepEqual(qaInFlight?.crews, ['qa']);
    assert.ok(logInFlight !== undefined, 'log-1 must appear in in_flight while running');
    assert.equal(logInFlight.crews, undefined, 'must never fabricate crews when hub omitted order.crews');

    writeFileSync(logReleaseGate, 'go');
    await until(
      () => log1.status === 'submitted' && shared1.status === 'submitted',
      'Logistics-only and shared steps to complete while QA-1 is still running',
      10_000,
    );

    // Let several more poll cycles pass to prove qa-2 is NEVER claimed.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(qa2.status, 'ready', 'new QA-only step must remain unclaimed after QA removal');
    assert.equal(qa1.status, 'claimed', 'original qa-1 must still be running before gate opens');
    const logReceipt = log1.submittedValue as { kind: string; exitCode: number; outputTail: string };
    assert.equal(logReceipt.kind, 'command-receipt');
    assert.equal(logReceipt.exitCode, 0);
    assert.deepEqual(JSON.parse(logReceipt.outputTail), { ok: true, step: 'logistics-work' });

    const sharedReceipt = shared1.submittedValue as { kind: string; exitCode: number; outputTail: string };
    assert.equal(sharedReceipt.kind, 'command-receipt');
    assert.equal(sharedReceipt.exitCode, 0);
    assert.deepEqual(JSON.parse(sharedReceipt.outputTail), { ok: true, step: 'shared-work' });

    // Every targeted whats_next issued for wf_qa2 carried only ['logistics'].
    const qa2Polls = hub.reqs.filter((r) => r.verb === 'whats_next' && r.body?.['workflow'] === 'wf_qa2');
    assert.ok(qa2Polls.length > 0, 'shift should have polled wf_qa2');
    for (const poll of qa2Polls) {
      assert.deepEqual(poll.body?.['serve_crews'], ['logistics']);
    }

    // Release the controllable QA-1 worker so it finishes normally!
    writeFileSync(releaseGate, 'go');
    await until(() => qa1.status === 'submitted', 'original qa-1 to submit and finish', 10_000);
    const qa1Receipt = qa1.submittedValue as { kind: string; exitCode: number; outputTail: string };
    assert.equal(qa1Receipt.kind, 'command-receipt');
    assert.equal(qa1Receipt.exitCode, 0);
    assert.deepEqual(JSON.parse(qa1Receipt.outputTail), { ok: true, finished: 'qa-1' });

    // Wait for shift to reap qa-1 (`running: 0`).
    await untilAsync(async () => {
      const res = await runCli(['shift', 'status']).result;
      return res.code === 0 && parseJson<ShiftStatus>(res).running === 0;
    }, 'shift to reap finished qa-1 child', 5_000);

    // Confirm qa-2 is STILL unclaimed even after capacity is 100% free!
    assert.equal(qa2.status, 'ready');

    // Removing the last remaining crew ('logistics') MUST be refused and never widen to --all!
    const removeLast = await runCli(['shift', 'remove', 'logistics']).result;
    assert.equal(removeLast.code, 1);
    assert.match(removeLast.stderr, /no crews|never widen to --all/);
    const afterRefusal = await runCli(['shift', 'status']).result;
    assert.deepEqual(parseJson<ShiftStatus>(afterRefusal).serve_crews, ['logistics']);

    // End cleanly.
    const ended = await runCli(['shift', 'end']).result;
    assert.equal(ended.code, 0, ended.stderr);
    assert.equal((await daemon.result).code, 0);

    // Managed shift logs stay in `<baseStateDir>/shift.log` + `<run>.log` (preserving
    // docs/shift-logs.md), and the empty managed subdirectory is cleaned up on exit.
    const execBase = join(stateBase, 'owenloop', 'exec');
    assert.equal(existsSync(join(execBase, 'shift.log')), true, 'shift.log must be written in base state dir');
    assert.equal(existsSync(join(execBase, 'run_qa_1.log')), true, 'worker log must be written in base state dir');
    const remainingSlots = existsSync(join(execBase, 's'))
      ? readdirSync(join(execBase, 's')).filter((name) => !name.startsWith('.'))
      : [];
    assert.deepEqual(remainingSlots, [], 'cleanly exited managed shift directory should be pruned');
  } finally {
    if (daemon.child.exitCode === null) daemon.child.kill('SIGKILL');
    hub.server.close();
  }
});

test('two independent shifts on one machine: list, ambiguous targeting, selective end, crew-name end guard', async () => {
  const workflowYaml = `name: logistics-qa
inputs:
  - name: seed
    seedOwed: true
steps:
  - name: logistics-work
    consumes: [seed]
    produces: [logistics-work-out]
    terminal: true
    executor: command
    command: '${process.execPath} -e "console.log(JSON.stringify({ok:true,from:\\"logistics\\"}))"'
    body: ""
`;
  const defDigest = await installWorkflow(workflowYaml);
  const hub = await startCrewRoutedHub(defDigest);

  // Start TWO independent shifts on the same machine (same XDG_STATE_HOME, NO --state-dir).
  const shift1 = runCli([
    'shift', 'start', 'logistics',
    '--name', 'logistics',
    '--origin', hub.origin,
    '--poll-interval', '40',
    '--cache-dir', cacheDir,
  ]);
  const shift2 = runCli([
    'shift', 'start', 'qa',
    '--name', 'qa',
    '--origin', hub.origin,
    '--poll-interval', '40',
    '--cache-dir', cacheDir,
  ]);

  try {
    // Wait until a second terminal (`owenloop shift list`) sees BOTH shifts.
    await untilAsync(async () => {
      const listed = await runCli(['shift', 'list']).result;
      if (listed.code !== 0) return false;
      const names = parseJson<{ shifts: ShiftStatus[] }>(listed).shifts.map((s) => s.name).sort();
      return names.length === 2 && names[0] === 'logistics' && names[1] === 'qa';
    }, 'both independent shifts to appear in shift list', 10_000);

    const listRes = await runCli(['shift', 'list']).result;
    const listedShifts = parseJson<{ shifts: Array<ShiftStatus & { scope_all: boolean }> }>(listRes).shifts;
    assert.equal(listedShifts.length, 2);
    const logShift = listedShifts.find((s) => s.name === 'logistics')!;
    const qaShift = listedShifts.find((s) => s.name === 'qa')!;
    assert.ok(logShift.shift_id && qaShift.shift_id && logShift.shift_id !== qaShift.shift_id);
    assert.equal(logShift.scope_all, false);
    assert.equal(qaShift.scope_all, false);

    // Duplicate explicit --name is refused while active.
    const dupName = await runCli([
      'shift', 'start', 'docs', '--name', 'logistics', '--origin', hub.origin, '--cache-dir', cacheDir,
    ]).result;
    assert.equal(dupName.code, 1);
    assert.match(dupName.stderr, /already running/);

    // Every ambiguous command without --shift MUST exit 1, show both choices, and make NO change.
    for (const args of [
      ['shift', 'status'],
      ['shift', 'add', 'docs'],
      ['shift', 'remove', 'qa'],
      ['shift', 'next', '--wait', '0'],
      ['shift', 'end'],
    ]) {
      const res = await runCli(args).result;
      assert.equal(res.code, 1, `expected ambiguous failure for ${args.join(' ')}`);
      assert.match(res.stderr, /multiple shifts are running/);
      assert.match(res.stderr, /logistics/);
      assert.match(res.stderr, /qa/);
    }

    // Confirm neither shift was mutated by any of the ambiguous commands.
    const stLog = parseJson<ShiftStatus>(await runCli(['shift', 'status', '--shift', 'logistics']).result);
    const stQa = parseJson<ShiftStatus>(await runCli(['shift', 'status', qaShift.shift_id!]).result);
    assert.deepEqual(stLog.serve_crews, ['logistics']);
    assert.deepEqual(stQa.serve_crews, ['qa']);

    // End ONLY the `qa` shift (by shift name), leaving `logistics` running and working!
    const endQa = await runCli(['shift', 'end', 'qa']).result;
    assert.equal(endQa.code, 0, endQa.stderr);
    assert.equal((await shift2.result).code, 0);

    // Now only `logistics` remains: bare `shift status` is unambiguous again!
    const soleStatus = await runCli(['shift', 'status']).result;
    assert.equal(soleStatus.code, 0, soleStatus.stderr);
    assert.equal(parseJson<ShiftStatus>(soleStatus).name, 'logistics');

    // Offer Logistics work and prove `logistics` shift still processes it!
    const order = hub.addOrder({
      workflow: 'wf_after_qa_end',
      run: 'run_after_qa_end',
      step: 'logistics-work',
      eligibleCrews: ['logistics'],
      projectedCrews: ['logistics'],
    });
    await until(() => order.status === 'submitted', 'logistics shift to keep working after qa shift ended', 10_000);

    // Add `qa` to the `logistics` shift, then test that `owenloop shift end qa`
    // does NOT end the `logistics` shift — refuses and suggests `owenloop shift remove qa`!
    const addQa = await runCli(['shift', 'add', 'qa']).result;
    assert.equal(addQa.code, 0, addQa.stderr);
    const badEnd = await runCli(['shift', 'end', 'qa']).result;
    assert.equal(badEnd.code, 1);
    assert.match(badEnd.stderr, /no active shift matching 'qa'/);
    assert.match(badEnd.stderr, /owenloop shift remove qa/);

    // Logistics shift is still alive and serving ['logistics', 'qa'].
    const stillAlive = await runCli(['shift', 'status']).result;
    assert.equal(stillAlive.code, 0);
    assert.deepEqual(parseJson<ShiftStatus>(stillAlive).serve_crews, ['logistics', 'qa']);

    // End the remaining shift cleanly.
    const endLog = await runCli(['shift', 'end']).result;
    assert.equal(endLog.code, 0, endLog.stderr);
    assert.equal((await shift1.result).code, 0);
  } finally {
    if (shift1.child.exitCode === null) shift1.child.kill('SIGKILL');
    if (shift2.child.exitCode === null) shift2.child.kill('SIGKILL');
    hub.server.close();
  }
});

test('concurrent CLI edits from two terminals do not silently overwrite each other', async () => {
  const { origin, server } = await startMockHub((verb) => {
    if (verb === 'wake') return { text: '', cursor: 1, changed: false };
    if (verb === 'presence_ping') return { text: '', ok: true, name: 'box', lastSeen: 1 };
    return { text: '' };
  });

  const daemon = runCli([
    'shift', 'start', 'logistics', '--name', 'concurrent-test', '--origin', origin, '--poll-interval', '100', '--cache-dir', cacheDir,
  ]);
  try {
    await untilAsync(async () => {
      const res = await runCli(['shift', 'status']).result;
      return res.code === 0 && parseJson<{ name?: string }>(res).name === 'concurrent-test';
    }, 'shift to start for concurrent edit test', 10_000);

    // Fire two CLI edits simultaneously from two separate child processes.
    const [resA, resB] = await Promise.all([
      runCli(['shift', 'add', 'qa']).result,
      runCli(['shift', 'add', 'docs']).result,
    ]);
    assert.equal(resA.code, 0, resA.stderr);
    assert.equal(resB.code, 0, resB.stderr);

    const finalStatus = parseJson<ShiftStatus>(await runCli(['shift', 'status']).result);
    assert.deepEqual([...finalStatus.serve_crews].sort(), ['docs', 'logistics', 'qa']);

    const ended = await runCli(['shift', 'end']).result;
    assert.equal(ended.code, 0, ended.stderr);
    assert.equal((await daemon.result).code, 0);
  } finally {
    if (daemon.child.exitCode === null) daemon.child.kill('SIGKILL');
    server.close();
  }
});

test('--all shift refuses single-crew remove/add, and explicit --state-dir single-shift scripts remain unchanged', async () => {
  const { origin, server } = await startMockHub((verb) => {
    if (verb === 'wake') return { text: '', cursor: 1, changed: false };
    if (verb === 'presence_ping') return { text: '', ok: true, name: 'box', lastSeen: 1 };
    return { text: '' };
  });

  const allDaemon = runCli([
    'shift', 'start', '--all', '--name', 'all-shift', '--origin', origin, '--poll-interval', '100', '--cache-dir', cacheDir,
  ]);
  const pinnedDir = join(root, 'pinned');
  const pinnedDaemon = runCli([
    'shift', 'start', 'logistics', 'qa', '--origin', origin, '--poll-interval', '100', '--cache-dir', cacheDir, '--state-dir', pinnedDir,
  ]);

  try {
    await untilAsync(async () => {
      const r1 = await runCli(['shift', 'status', '--shift', 'all-shift']).result;
      const r2 = await runCli(['shift', 'status', '--state-dir', pinnedDir]).result;
      return r1.code === 0 && r2.code === 0
        && parseJson<{ name?: string }>(r1).name === 'all-shift'
        && parseJson<{ serve_crews?: string[] }>(r2).serve_crews?.length === 2;
    }, 'both --all and --state-dir shifts to start', 10_000);

    // --all shift refuses remove and add without modifying scope.
    const remAll = await runCli(['shift', 'remove', 'qa', '--shift', 'all-shift']).result;
    assert.equal(remAll.code, 1);
    assert.match(remAll.stderr, /--all/);
    const addAll = await runCli(['shift', 'add', 'qa', '--shift', 'all-shift']).result;
    assert.equal(addAll.code, 1);
    assert.match(addAll.stderr, /--all/);
    const stAll = parseJson<ShiftStatus>(await runCli(['shift', 'status', '--shift', 'all-shift']).result);
    assert.deepEqual(stAll.serve_crews, []);

    // Explicit --state-dir preserves single-daemon-per-dir refusal and normal CLI flow.
    const dupPinned = await runCli([
      'shift', 'start', 'docs', '--origin', origin, '--cache-dir', cacheDir, '--state-dir', pinnedDir,
    ]).result;
    assert.equal(dupPinned.code, 1);
    assert.match(dupPinned.stderr, /another daemon is active/);

    const nextPinned = await runCli(['shift', 'next', '--wait', '0', '--state-dir', pinnedDir]).result;
    assert.equal(nextPinned.code, 0, nextPinned.stderr);
    const remPinned = await runCli(['shift', 'remove', 'qa', '--state-dir', pinnedDir]).result;
    assert.equal(remPinned.code, 0, remPinned.stderr);
    assert.deepEqual(parseJson<ShiftStatus>(remPinned).serve_crews, ['logistics']);

    const endAll = await runCli(['shift', 'end', 'all-shift']).result;
    const endPinned = await runCli(['shift', 'end', '--state-dir', pinnedDir]).result;
    assert.equal(endAll.code, 0, endAll.stderr);
    assert.equal(endPinned.code, 0, endPinned.stderr);
    assert.equal((await allDaemon.result).code, 0);
    assert.equal((await pinnedDaemon.result).code, 0);
  } finally {
    if (allDaemon.child.exitCode === null) allDaemon.child.kill('SIGKILL');
    if (pinnedDaemon.child.exitCode === null) pinnedDaemon.child.kill('SIGKILL');
    server.close();
  }
});

test('reapWorkDirs skips crew-narrowed sweeps and protects sibling shift live runs', async () => {
  const loopStateA = join(root, 'reap-a');
  const loopStateB = join(root, 'reap-b');
  mkdirSync(loopStateA, { recursive: true });
  mkdirSync(loopStateB, { recursive: true });
  writeChildRecord(loopStateB, {
    workflow: 'wf_1',
    run: 'run_sibling_live',
    pid: process.pid,
    spawnedAt: 1_000,
    kind: 'agent-run',
    step: 'qa-step',
  });

  const sweptCalls: Array<{ liveRunIds: ReadonlySet<string>; workflows: ReadonlySet<string> }> = [];
  const hub: HubClient = {
    wake: async () => ({ text: '', cursor: 1, changed: true }),
    presencePing: async () => ({ text: '', ok: true, name: 'box', lastSeen: 1 }),
    whatsNext: async (req: WhatsNextRequest) => {
      if (req.workflow === undefined) {
        return { text: '', instances: [{ workflow: 'wf_1', def: 'd', done: false, eligible: 1, blocked: 0, owedSeededInputs: [] }] };
      }
      return { text: '', workflow: 'wf_1', def: 'd', orders: [] };
    },
    release: async () => ({ text: '', released: true }),
  } as unknown as HubClient;

  // 1. Crew-narrowed shift must NOT invoke sweepWorkDirs at all.
  const narrowedLoop = createShiftLoop({
    hub,
    spawner: () => ({ pid: 12345 }),
    sleep: async () => {},
    now: () => 1_000,
    out: () => {},
    err: () => {},
    cacheDir,
    stateDir: loopStateA,
    cap: 3,
    serveCrews: ['logistics'],
    name: 'narrowed',
    pollIntervalMs: 5_000,
    presenceIntervalMs: 60_000,
    workRoot: join(root, 'work'),
    siblingStateDirs: () => [loopStateB],
    sweepWorkDirs: (o) => {
      sweptCalls.push({ liveRunIds: o.liveRunIds, workflows: o.workflows });
      return [];
    },
  });
  await narrowedLoop.iterate();
  assert.equal(sweptCalls.length, 0, 'crew-narrowed shift must never reap work dirs from a filtered sweep');

  // 2. --all shift includes sibling shift live agent-run records in liveRunIds.
  const allLoop = createShiftLoop({
    hub,
    spawner: () => ({ pid: 12345 }),
    sleep: async () => {},
    now: () => 1_000,
    out: () => {},
    err: () => {},
    cacheDir,
    stateDir: loopStateA,
    cap: 3,
    serveCrews: [],
    name: 'all-shift',
    pollIntervalMs: 5_000,
    presenceIntervalMs: 60_000,
    workRoot: join(root, 'work'),
    siblingStateDirs: () => [loopStateB],
    sweepWorkDirs: (o) => {
      sweptCalls.push({ liveRunIds: o.liveRunIds, workflows: o.workflows });
      return [];
    },
  });
  await allLoop.iterate();
  assert.equal(sweptCalls.length, 1);
  assert.equal(sweptCalls[0]!.liveRunIds.has('run_sibling_live'), true, 'sibling live agent-run must be protected');
});

test('concurrent shift start --name <same> serializes cleanly, SIGKILL stale sockets are ignored, and OWENLOOP_STATE_DIR stays pinned', async () => {
  const { origin, server } = await startMockHub((verb) => {
    if (verb === 'wake') return { text: '', cursor: 1, changed: false };
    if (verb === 'presence_ping') return { text: '', ok: true, name: 'box', lastSeen: 1 };
    return { text: '' };
  });

  // 1. Concurrent explicit --name starts: exactly one succeeds and the other is refused.
  const startA = runCli(['shift', 'start', 'logistics', '--name', 'race-dup', '--origin', origin, '--poll-interval', '100', '--cache-dir', cacheDir]);
  const startB = runCli(['shift', 'start', 'qa', '--name', 'race-dup', '--origin', origin, '--poll-interval', '100', '--cache-dir', cacheDir]);

  try {
    // Wait until one fails with exit 1 while the other is live in `shift list`.
    const loser = await Promise.race([
      startA.result.then((res) => ({ which: 'A', res })),
      startB.result.then((res) => ({ which: 'B', res })),
    ]);
    assert.equal(loser.res.code, 1, `expected duplicate name refusal, got stderr: ${loser.res.stderr}`);
    assert.match(loser.res.stderr, /already running/);
    assert.equal(loser.res.stdout, '', 'refused duplicate shift must not print a false parked line');

    await untilAsync(async () => {
      const listed = await runCli(['shift', 'list']).result;
      return listed.code === 0 && parseJson<{ shifts: ShiftStatus[] }>(listed).shifts.length === 1;
    }, 'sole winning race-dup shift to be live', 10_000);

    // Check short-prefix refusal via CLI (`shift end s` must NOT end race-dup!).
    const badPrefix = await runCli(['shift', 'end', 's']).result;
    assert.equal(badPrefix.code, 1);
    assert.match(badPrefix.stderr, /no active shift matching 's'/);

    // Check single-crew shift end hint (must suggest `shift end --shift race-dup`, not circular `shift remove`).
    const winnerStatus = parseJson<ShiftStatus>(await runCli(['shift', 'status']).result);
    const soleCrew = winnerStatus.serve_crews[0]!;
    const crewAsEnd = await runCli(['shift', 'end', soleCrew]).result;
    assert.equal(crewAsEnd.code, 1);
    assert.match(crewAsEnd.stderr, /owenloop shift end --shift race-dup/);
    assert.doesNotMatch(crewAsEnd.stderr, /owenloop shift remove/);

    // SIGKILL the winning daemon to leave a stale socket, then verify `shift list` ignores it.
    const winner = loser.which === 'A' ? startB : startA;
    winner.child.kill('SIGKILL');
    await winner.result;

    const afterKill = await runCli(['shift', 'list']).result;
    assert.equal(afterKill.code, 0, afterKill.stderr);
    assert.deepEqual(parseJson<{ shifts: ShiftStatus[] }>(afterKill).shifts, []);

    // 2. OWENLOOP_STATE_DIR remains pinned to a single exact socket (`<dir>/shift.sock`).
    const envPinned = join(root, 'env-pinned');
    const pinnedShift = runCli(
      ['shift', 'start', 'logistics', '--origin', origin, '--poll-interval', '100', '--cache-dir', cacheDir],
      { OWENLOOP_STATE_DIR: envPinned },
    );
    try {
      await until(() => existsSync(join(envPinned, 'shift.sock')), 'OWENLOOP_STATE_DIR pinned shift.sock to appear', 10_000);
      const viaFlag = await runCli(['shift', 'status', '--state-dir', envPinned]).result;
      assert.equal(viaFlag.code, 0, viaFlag.stderr);
      assert.deepEqual(parseJson<ShiftStatus>(viaFlag).serve_crews, ['logistics']);

      const dupPinned = await runCli(
        ['shift', 'start', 'qa', '--origin', origin, '--cache-dir', cacheDir],
        { OWENLOOP_STATE_DIR: envPinned },
      ).result;
      assert.equal(dupPinned.code, 1);
      assert.match(dupPinned.stderr, /another daemon is active/);

      const endEnv = await runCli(['shift', 'end'], { OWENLOOP_STATE_DIR: envPinned }).result;
      assert.equal(endEnv.code, 0, endEnv.stderr);
      assert.equal((await pinnedShift.result).code, 0);
    } finally {
      if (pinnedShift.child.exitCode === null) pinnedShift.child.kill('SIGKILL');
    }
  } finally {
    if (startA.child.exitCode === null) startA.child.kill('SIGKILL');
    if (startB.child.exitCode === null) startB.child.kill('SIGKILL');
    server.close();
  }
});

test('remove_crews during async resolveOrderStep releases both current order and prior candidates', async () => {
  const loopStateDir = join(root, 'resolve-race-state');
  mkdirSync(loopStateDir, { recursive: true });

  let enteredResolve!: () => void;
  let finishResolve!: () => void;
  const resolveStarted = new Promise<void>((r) => { enteredResolve = r; });
  const resolveGate = new Promise<void>((r) => { finishResolve = r; });

  const released: string[] = [];
  const spawned: string[] = [];

  const hub: HubClient = {
    wake: async () => ({ text: '', cursor: 1, changed: true }),
    presencePing: async () => ({ text: '', ok: true, name: 'box', lastSeen: 1 }),
    whatsNext: async (req: WhatsNextRequest) => {
      if (req.workflow === undefined) {
        return { text: '', instances: [{ workflow: 'wf_r', def: 'd', done: false, eligible: 2, blocked: 0, owedSeededInputs: [] }] };
      }
      return {
        text: '',
        workflow: 'wf_r',
        def: 'd',
        orders: [
          {
            workflow: 'wf_r', run: 'run_agent_first', step: 's1', defDigest: 'sha256:1', crews: ['qa'],
            consumes: {}, expected_outputs: [], feedback: [], advisory: {}, submit_hint: '',
          },
          {
            workflow: 'wf_r', run: 'run_cmd_second', step: 's2', defDigest: 'sha256:2', worker: 'command', crews: ['qa'],
            consumes: {}, expected_outputs: [], feedback: [], advisory: {}, submit_hint: '',
          },
        ],
      };
    },
    release: async (req: ReleaseRequest) => {
      if ('run' in req) released.push(req.run);
      return { text: '', released: true };
    },
  } as unknown as HubClient;

  const loop = createShiftLoop({
    hub,
    spawner: (req) => {
      spawned.push(req.run);
      return { pid: 88888 };
    },
    resolveOrderStep: async () => {
      enteredResolve();
      await resolveGate;
      return { name: 's2', executor: 'command' };
    },
    sleep: async () => {},
    now: () => 1_000,
    out: () => {},
    err: () => {},
    cacheDir,
    stateDir: loopStateDir,
    cap: 3,
    serveCrews: ['logistics', 'qa'],
    name: 'box',
    pollIntervalMs: 5_000,
    presenceIntervalMs: 60_000,
    isAlive: () => false,
  });

  const iter = loop.iterate();
  await resolveStarted;
  loop.setShift({ serveCrews: ['logistics'] });
  const settling = loop.settleScopeChange!();
  finishResolve();
  await settling;
  await iter;

  assert.deepEqual(spawned, [], 'neither candidate should spawn after scope narrowed during resolveOrderStep');
  assert.deepEqual([...released].sort(), ['run_agent_first', 'run_cmd_second']);
});
