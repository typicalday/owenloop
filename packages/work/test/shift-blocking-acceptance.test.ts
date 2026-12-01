/**
 * Terminal-shaped acceptance coverage for the public shift daemon.
 *
 * The daemon runs as one real foreground child. Separate real CLI children act
 * as the two blocking terminals and the third terminal that ends the shift.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { writeBundle } from '../src/bundle/cache.ts';
import type { CachedBundle } from '../src/bundle/types.ts';
import { defInstructionDigest } from '../../../src/order-resolver.ts';
import { finalizeDefs, loadDefFile } from '../../../src/defs.ts';
import { installSignedBundleFixture, writeBundleSource } from '../../../test/helpers/store-fixture.ts';
import { readChildRecords } from '../src/shift/state.ts';
import { OVERLAP_ERROR } from '../src/shift/protocol.ts';
import { spawnShift, type ShiftChild } from './helpers/shift-client.ts';
import { startMockHub, until, type HubReq } from './helpers/mcp-stdio-client.ts';
import { strippedOwenloopEnv } from './helpers/ambient-env.ts';

const BIN = fileURLToPath(new URL('../../../bin/owenloop.mjs', import.meta.url));
const TOKEN = 'tok-shift-blocking-acceptance';

interface CommandResult {
  child: ChildProcess;
  result: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

let root: string;
let home: string;
let localDefDigest = '';
let cacheDir: string;
let stateDir: string;
let shift: ShiftChild | undefined;
let commands: CommandResult[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'owenloop-shift-blocking-'));
  home = join(root, 'home');
  cacheDir = join(root, 'cache');
  stateDir = join(root, 'state');
  shift = undefined;
  commands = [];

  const workflow = `name: demo
inputs:
  - name: seed
    seedOwed: true
steps:
  - name: cmd
    consumes: [seed]
    produces: [result]
    terminal: true
    executor: command
    command: 'sleep 5'
    body: ""
`;
  const sourceDir = writeBundleSource({ name: 'demo', workflow });
  const installed = await installSignedBundleFixture({
    sourceDir,
    root: join(home, '.owenloop', 'workflows'),
    home,
    configHome: home,
  });
  const loaded = loadDefFile(join(installed.result.objectPath, 'workflow.yaml'));
  const definition = finalizeDefs(new Map([[loaded.name, loaded]])).get(loaded.name);
  assert.ok(definition !== undefined);
  localDefDigest = defInstructionDigest(definition);
});

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function stopDetachedExecutions(): Promise<void> {
  const records = readChildRecords(stateDir);
  for (const record of records) {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch {
      // The detached child may have exited between the state read and signal.
    }
  }
  if (records.length === 0) return;
  await until(
    () => records.every((record) => !processIsAlive(record.pid)),
    `detached executions to exit (${records.map((record) => record.pid).join(', ')})`,
    10_000,
  );
}

function makeWritableTree(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) makeWritableTree(join(path, child));
    chmodSync(path, 0o755);
  } else {
    chmodSync(path, 0o644);
  }
}

afterEach(async () => {
  const daemon = shift;
  daemon?.child.kill('SIGKILL');
  for (const command of commands) {
    if (command.child.exitCode === null) command.child.kill('SIGKILL');
  }
  await Promise.allSettled([
    ...(daemon === undefined ? [] : [daemon.exited]),
    ...commands.map((command) => command.result),
  ]);
  await stopDetachedExecutions();
  if (lstatSync(root, { throwIfNoEntry: false })) makeWritableTree(root);
  rmSync(root, { recursive: true, force: true });
});

function env(): Record<string, string | undefined> {
  return {
    // `runCli` spreads process.env into the child, so every ambient OWENLOOP_*
    // variable reaches the CLI under test unless this object overrides it. Deny
    // the namespace first, then set back what the fixture wants — the miss that
    // bit was OWENLOOP_CONFIG_DIR. The fixture supplies a fully isolated HOME
    // so no ambient configuration can affect its shift.
    ...strippedOwenloopEnv(),
    HOME: home,
    OWENLOOP_TOKEN: TOKEN,
    NODE_NO_WARNINGS: '1',
  };
}

function runCli(args: string[], extraEnv: Record<string, string | undefined> = env(), cwd?: string): CommandResult {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
  const command = { child, result };
  commands.push(command);
  return command;
}

function jsonResult<T>(result: { stdout: string }): T {
  return JSON.parse(result.stdout) as T;
}

function requests(reqs: HubReq[], verb: string): HubReq[] {
  return reqs.filter((request) => request.verb === verb);
}

function orderPacket() {
  return {
    run: 'run_blocking',
    workflow: 'wf_blocking',
    step: 'cmd',
    key: 'cmd',
    inputs: [],
    outputs: ['result'],
    worker: 'command',
    defDigest: localDefDigest,
    consumes: {},
    owes: [{ path: 'result', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
  };
}

test('a Shift started with --workflow polls only that hosted root and reports its scope', async () => {
  const workflow = 'wf_0123456789abcdef01234567';
  const { origin, reqs, server } = await startMockHub((verb, body) => {
    if (verb === 'wake') return { text: '', cursor: 1, changed: true };
    if (verb === 'whats_next') return { text: '', workflow, orders: [] };
    return { text: '', ok: true, name: String(body?.['name'] ?? 'shift'), lastSeen: Date.now() };
  });

  try {
    const invalidOptions: Array<{ args: string[]; error: RegExp }> = [
      { args: ['--workflow', 'not-a-workflow'], error: /--workflow expects a hosted workflow ID/ },
      { args: ['--name', `--workflow=${workflow}`], error: /missing value for --name/ },
      { args: ['--workflow', workflow, `--workflow=${workflow}`], error: /--workflow may only be supplied once/ },
    ];
    for (const { args, error } of invalidOptions) {
      const bad = await runCli(['shift', 'start', 'crew-root', ...args, '--origin', origin]).result;
      assert.equal(bad.code, 2);
      assert.match(bad.stderr, error);
    }
    assert.deepEqual(reqs, []);

    shift = spawnShift(['crew-root', `--workflow=${workflow}`, '--origin', origin, '--poll-interval', '25',
      '--cache-dir', cacheDir, '--state-dir', stateDir], env());
    await shift.ready;
    await until(() => requests(reqs, 'whats_next').length >= 1, 'the scoped Shift to poll');
    const state = await runCli(['shift', 'status', '--state-dir', stateDir]).result;
    assert.equal(state.code, 0, state.stderr);
    assert.equal(jsonResult<{ workflow: string }>(state).workflow, workflow);
    assert.ok(requests(reqs, 'whats_next').every(request => request.body?.['workflow'] === workflow));

    const ended = await runCli(['shift', 'end', '--state-dir', stateDir]).result;
    assert.equal(ended.code, 0, ended.stderr);
    assert.equal(await shift.exited, 0);
  } finally {
    server.close();
  }
});

test('an idle command-only shift parks next, dispatches a granted command, and ends from another terminal', async () => {
  let dispatchEnabled = false;
  let dispatchAt: number | undefined;
  let orderVisible = true;
  const order = orderPacket();
  const bundle: CachedBundle = {
    def: { name: 'demo', hash: 'hash-blocking', steps: [{ name: 'cmd', executor: 'command' }] },
    fetchedAt: 0,
    origin: 'acceptance-test',
  };
  writeBundle(cacheDir, bundle, []);

  const { origin, reqs, server } = await startMockHub((verb, body) => {
    if (verb === 'presence_ping') return { text: '', ok: true, name: String(body?.['name'] ?? 'shift'), lastSeen: Date.now() };
    if (verb === 'wake') return { text: '', cursor: dispatchEnabled ? 2 : 1, changed: dispatchEnabled };
    if (verb === 'command_lane/v1/whats_next') {
      if (body?.['workflow'] === undefined) {
        return {
          text: '',
	  command_lane: 'grant-v1',
          instances: [{ workflow: 'wf_blocking', def: 'demo', done: false, eligible: 1, blocked: 0, owedSeededInputs: [] }],
        };
      }
      if (dispatchEnabled && orderVisible) {
        orderVisible = false;
        dispatchAt = Date.now();
	return { text: '', command_lane: 'grant-v1', workflow: 'wf_blocking', def: 'demo', orders: [{
          workflow: 'wf_blocking',
	  worker: 'command',
	  defDigest: localDefDigest,
          run: 'run_blocking',
          step: 'cmd',
          prompt: '',
          consumes: {},
          expected_outputs: [],
          feedback: [],
          advisory: {},
          submit_hint: '',
        }] };
      }
      return { text: '', command_lane: 'grant-v1', workflow: 'wf_blocking', def: 'demo', orders: [] };
    }
    if (verb === 'get_order') return { text: '', workflow: 'wf_blocking', run: 'run_blocking', order, lease: { claimed: true } };
    if (verb === 'heartbeat') return { text: '' };
    if (verb === 'submit') return { text: '', outcome: 'green', closed: true };
    if (verb === 'release') return { text: '', released: true };
    return { text: '' };
  });

  try {
    const noDaemon = runCli(['shift', 'status', '--state-dir', stateDir]);
    const noDaemonResult = await noDaemon.result;
    assert.equal(noDaemonResult.code, 0);
    assert.deepEqual(jsonResult(noDaemonResult), { status: 'no daemon', socket: join(stateDir, 'shift.sock') });

    shift = spawnShift(
      ['crew-blocking', '--serve-commands', '--origin', origin, '--cap', '1', '--poll-interval', '25', '--cache-dir', cacheDir, '--state-dir', stateDir],
      env(),
    );
    await shift.ready;

    const unattended = runCli(['shift', 'status', '--state-dir', stateDir]);
    const unattendedResult = await unattended.result;
    assert.equal(unattendedResult.code, 0);
    const unattendedStatus = jsonResult<{ attended_at: number | null; serve_crews: string[] }>(unattendedResult);
    assert.equal(unattendedStatus.attended_at, null);
    assert.deepEqual(unattendedStatus.serve_crews, ['crew-blocking']);

    const firstNext = runCli(['shift', 'next', '--wait', '90', '--state-dir', stateDir]);
    await until(
      () => requests(reqs, 'presence_ping').some((request) => request.body?.['attended_at'] !== undefined),
      'the first blocking next to record attendance',
    );

    const stillBlocked = await Promise.race([
      firstNext.result.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 100)),
    ]);
    assert.equal(stillBlocked, true, 'idle shift next --wait 90 must remain blocked');

    const attended = runCli(['shift', 'status', '--state-dir', stateDir]);
    const attendedResult = await attended.result;
    assert.equal(attendedResult.code, 0);
    const attendedStatus = jsonResult<{ attended_at: number | null }>(attendedResult);
    assert.equal(typeof attendedStatus.attended_at, 'number');

    dispatchEnabled = true;
    const firstResult = await firstNext.result;
    assert.equal(firstResult.code, 0, firstResult.stderr);
    assert.notEqual(dispatchAt, undefined, 'the fake hub must observe a dispatched order');
    const dispatchLatency = Date.now() - dispatchAt!;
    assert.ok(dispatchLatency < 2_000, `dispatch-to-return latency was ${dispatchLatency}ms`);
    const firstResponse = jsonResult<{ events: Array<{ type: string }> }>(firstResult);
    assert.ok(firstResponse.events.some((event) => event.type === 'dispatched'), JSON.stringify(firstResponse));

    const lanePolls = requests(reqs, 'command_lane/v1/whats_next');
    assert.ok(lanePolls.some(request => request.body?.['workflow'] === undefined));
    assert.ok(lanePolls.some(request => request.body?.['workflow'] === 'wf_blocking'));
    assert.ok(lanePolls.every(request => request.body?.['serve_commands'] === true));
    assert.equal(requests(reqs, 'whats_next').length, 0);

    const secondNext = runCli(['shift', 'next', '--wait', '90', '--state-dir', stateDir]);
    // The exact overlap result proves secondNext owns the daemon's single
    // parked slot. A wait-0 probe cannot steal that slot; before secondNext
    // parks, though, the probe drains its capacity response, so require its
    // event queue to be empty and preserve the socket-event routing contract.
    let secondNextParked = false;
    const secondNextDeadline = Date.now() + 10_000;
    while (!secondNextParked && Date.now() < secondNextDeadline) {
      const probe = runCli(['shift', 'next', '--wait', '0', '--state-dir', stateDir]);
      const probeResult = await probe.result;
      secondNextParked = probeResult.stderr === `${OVERLAP_ERROR}\n` && probeResult.code === 1 && probeResult.stdout === '';
      if (secondNextParked) break;

      assert.equal(probeResult.code, 0, probeResult.stderr);
      const probeResponse = jsonResult<{ events: Array<{ type: string }> }>(probeResult);
      assert.deepEqual(probeResponse.events, [], JSON.stringify(probeResponse));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(secondNextParked, true, 'the second terminal next must claim the single parked slot before shutdown');

    const presenceBeforeEnd = requests(reqs, 'presence_ping').length;
    const ending = runCli(['shift', 'end', '--state-dir', stateDir]);
    const endedResult = await ending.result;
    assert.equal(endedResult.code, 0, endedResult.stderr);
    assert.deepEqual(jsonResult(endedResult), { ok: true, ended: true });

    const secondResult = await secondNext.result;
    assert.equal(secondResult.code, 0, secondResult.stderr);
    // The envelope's `ts`, `shift`, and `shiftId` are produced by a REAL shift
    // process here, so their values cannot be predicted — only their presence
    // and shape. The `ended` event is checked field by field for that reason.
    const secondResponse = jsonResult<{
      events: Array<{ type: string; ts?: string; shift?: string; shiftId?: string }>;
    }>(secondResult);
    assert.equal(secondResponse.events.length, 1, JSON.stringify(secondResponse.events));
    const ended = secondResponse.events[0]!;
    // Strip the three unpredictable envelope fields and assert the EXACT shape
    // of what remains. This keeps the "an `ended` event carries no other
    // payload" property that a field-by-field check would silently drop if a
    // future change added a key.
    const { ts, shift: shiftName, shiftId, ...rest } = ended;
    assert.deepEqual(rest, { type: 'ended' });
    assert.equal(typeof shiftName, 'string');
    assert.notEqual(shiftName, '', 'a real shift always names itself');
    assert.match(shiftId ?? '', /^shf_/u);
    assert.equal(new Date(ts ?? '').toISOString(), ts);

    const exited = await shift.exited;
    assert.equal(exited, 0, shift.stderr());

    const afterEnd = runCli(['shift', 'status', '--state-dir', stateDir]);
    const afterEndResult = await afterEnd.result;
    assert.equal(afterEndResult.code, 0);
    assert.deepEqual(jsonResult(afterEndResult), { status: 'no daemon', socket: join(stateDir, 'shift.sock') });

    await until(
      () => requests(reqs, 'presence_ping').length > presenceBeforeEnd,
      'the post-attendance final presence ping',
    );
    const postEndPings = requests(reqs, 'presence_ping').slice(presenceBeforeEnd);
    const finalPing = postEndPings[postEndPings.length - 1];
    assert.ok(finalPing, 'the final presence ping must occur after attendance');
    assert.equal(Object.hasOwn(finalPing.body ?? {}, 'attended_at'), false);
  } finally {
    shift?.child.kill('SIGKILL');
    server.close();
  }
});

test('terminal-only daemon dispatches before any shift next and keeps presence unattended', async () => {
  let orderVisible = true;
  const order = orderPacket();
  const bundle: CachedBundle = {
    def: { name: 'demo', hash: 'hash-terminal-only', steps: [{ name: 'cmd', executor: 'command' }] },
    fetchedAt: 0,
    origin: 'acceptance-test',
  };
  writeBundle(cacheDir, bundle, []);

  const { origin, reqs, server } = await startMockHub((verb, body) => {
    if (verb === 'presence_ping') return { text: '', ok: true, name: String(body?.['name'] ?? 'shift'), lastSeen: Date.now() };
    if (verb === 'wake') return { text: '', cursor: 2, changed: true };
    if (verb === 'whats_next') {
      if (body?.['workflow'] === undefined) {
        return {
          text: '',
          instances: [{ workflow: 'wf_blocking', def: 'demo', done: false, eligible: 1, blocked: 0, owedSeededInputs: [] }],
        };
      }
      if (orderVisible) {
        orderVisible = false;
        return { text: '', workflow: 'wf_blocking', def: 'demo', orders: [{
          workflow: 'wf_blocking',
          run: 'run_blocking',
          step: 'cmd',
          prompt: '',
          consumes: {},
          expected_outputs: [],
          feedback: [],
          advisory: {},
          submit_hint: '',
        }] };
      }
      return { text: '', workflow: 'wf_blocking', def: 'demo', orders: [] };
    }
    if (verb === 'get_order') return { text: '', workflow: 'wf_blocking', run: 'run_blocking', order, lease: { claimed: true } };
    if (verb === 'heartbeat') return { text: '' };
    if (verb === 'submit') return { text: '', outcome: 'green', closed: true };
    if (verb === 'release') return { text: '', released: true };
    return { text: '' };
  });

  try {
    const daemon = spawnShift(
      ['crew-terminal-only', '--origin', origin, '--cap', '1', '--poll-interval', '25', '--cache-dir', cacheDir, '--state-dir', stateDir],
      env(),
    );
    shift = daemon;
    await daemon.ready;

    await until(
      () => requests(reqs, 'get_order').some((request) => request.body?.['workflow'] === 'wf_blocking'),
      'the unattended daemon to claim the visible order',
    );
    assert.equal(daemon.child.exitCode, null, 'the foreground daemon must remain alive before attendance');
    const preAttendancePings = requests(reqs, 'presence_ping');
    assert.ok(preAttendancePings.length > 0, 'the daemon must ping presence before attendance');
    assert.ok(
      preAttendancePings.every((request) => !Object.hasOwn(request.body ?? {}, 'attended_at')),
      JSON.stringify(preAttendancePings),
    );

    const next = runCli(['shift', 'next', '--wait', '0', '--state-dir', stateDir]);
    const nextResult = await next.result;
    assert.equal(nextResult.code, 0, nextResult.stderr);
    const response = jsonResult<{ events: Array<{ type: string; workflow?: string; run?: string }> }>(nextResult);
    assert.ok(
      response.events.some((event) => event.type === 'dispatched' && event.workflow === 'wf_blocking' && event.run === 'run_blocking'),
      JSON.stringify(response),
    );

    const ending = runCli(['shift', 'end', '--state-dir', stateDir]);
    const endedResult = await ending.result;
    assert.equal(endedResult.code, 0, endedResult.stderr);
    assert.deepEqual(jsonResult(endedResult), { ok: true, ended: true });
    assert.equal(await daemon.exited, 0, daemon.stderr());
  } finally {
    shift?.child.kill('SIGKILL');
    server.close();
  }
});

test('attending shift survives cancellation and dispatches while no client is parked', async () => {
  let dispatchEnabled = false;
  let orderVisible = true;
  const order = orderPacket();
  const bundle: CachedBundle = {
    def: { name: 'demo', hash: 'hash-attending-cancel', steps: [{ name: 'cmd', executor: 'command' }] },
    fetchedAt: 0,
    origin: 'acceptance-test',
  };
  writeBundle(cacheDir, bundle, []);

  const { origin, reqs, server } = await startMockHub((verb, body) => {
    if (verb === 'presence_ping') return { text: '', ok: true, name: String(body?.['name'] ?? 'shift'), lastSeen: Date.now() };
    if (verb === 'wake') return { text: '', cursor: dispatchEnabled ? 2 : 1, changed: dispatchEnabled };
    if (verb === 'whats_next') {
      if (body?.['workflow'] === undefined) {
        return {
          text: '',
          instances: [{ workflow: 'wf_blocking', def: 'demo', done: false, eligible: 1, blocked: 0, owedSeededInputs: [] }],
        };
      }
      if (dispatchEnabled && orderVisible) {
        orderVisible = false;
        return { text: '', workflow: 'wf_blocking', def: 'demo', orders: [{
          workflow: 'wf_blocking',
          run: 'run_blocking',
          step: 'cmd',
          prompt: '',
          consumes: {},
          expected_outputs: [],
          feedback: [],
          advisory: {},
          submit_hint: '',
        }] };
      }
      return { text: '', workflow: 'wf_blocking', def: 'demo', orders: [] };
    }
    if (verb === 'get_order') return { text: '', workflow: 'wf_blocking', run: 'run_blocking', order, lease: { claimed: true } };
    if (verb === 'heartbeat') return { text: '' };
    if (verb === 'submit') return { text: '', outcome: 'green', closed: true };
    if (verb === 'release') return { text: '', released: true };
    return { text: '' };
  });

  try {
    const daemon = spawnShift(
      ['crew-attending-cancel', '--origin', origin, '--cap', '1', '--poll-interval', '25', '--cache-dir', cacheDir, '--state-dir', stateDir],
      env(),
    );
    shift = daemon;
    await daemon.ready;

    const attendee = runCli(['shift', 'next', '--wait', '90', '--state-dir', stateDir]);
    await until(
      () => requests(reqs, 'presence_ping').some((request) => request.body?.['attended_at'] !== undefined),
      'the attending next to record attendance',
    );
    assert.equal(daemon.child.exitCode, null, 'the daemon must be alive while the attendee is parked');

    if (attendee.child.exitCode === null) attendee.child.kill('SIGTERM');
    await attendee.result;
    assert.ok(
      attendee.child.exitCode !== null || attendee.child.signalCode !== null,
      'the cancelled attendee must exit before dispatch is enabled',
    );

    let probeResponse: { events?: Array<{ type: string }>; error?: string } | undefined;
    const probeDeadline = Date.now() + 2_000;
    while (probeResponse === undefined && Date.now() < probeDeadline) {
      const probe = runCli(['shift', 'next', '--wait', '0', '--state-dir', stateDir]);
      const probeResult = await probe.result;
      assert.equal(probeResult.code, 0, probeResult.stderr);
      const parsed = jsonResult<{ events?: Array<{ type: string }>; error?: string }>(probeResult);
      if (parsed.error !== OVERLAP_ERROR) probeResponse = parsed;
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(probeResponse, 'the cancelled attendee must release the single parked slot');
    assert.equal(probeResponse.error, undefined, JSON.stringify(probeResponse));
    assert.deepEqual(probeResponse.events, []);

    dispatchEnabled = true;
    await until(
      () => requests(reqs, 'get_order').some((request) => request.body?.['workflow'] === 'wf_blocking'),
      'the daemon to dispatch after attendee cancellation',
    );
    assert.equal(daemon.child.exitCode, null, 'the daemon must remain alive after the attendee exits');

    const replacement = runCli(['shift', 'next', '--wait', '0', '--state-dir', stateDir]);
    const replacementResult = await replacement.result;
    assert.equal(replacementResult.code, 0, replacementResult.stderr);
    const replacementResponse = jsonResult<{ events: Array<{ type: string; workflow?: string; run?: string }> }>(replacementResult);
    assert.ok(
      replacementResponse.events.some((event) => event.type === 'dispatched' && event.workflow === 'wf_blocking' && event.run === 'run_blocking'),
      JSON.stringify(replacementResponse),
    );

    const ending = runCli(['shift', 'end', '--state-dir', stateDir]);
    const endedResult = await ending.result;
    assert.equal(endedResult.code, 0, endedResult.stderr);
    assert.deepEqual(jsonResult(endedResult), { ok: true, ended: true });
    assert.equal(await daemon.exited, 0, daemon.stderr());
  } finally {
    shift?.child.kill('SIGKILL');
    server.close();
  }
});

test('separate Shift commands can start, reach and close a long state path through a directory alias', async () => {
  const physical = join(root, 'p'.repeat(120));
  const alias = join(root, 'a'.repeat(120));
  mkdirSync(physical);
  symlinkSync(physical, alias, 'dir');
  const state = join(alias, 'new', 'state');
  const socket = join(state, 'shift.sock');
  const { origin, server } = await startMockHub(() => ({ text: '', instances: [], orders: [] }));
  const startArgs = ['shift', 'start', 'long-state', '--origin', origin, '--cache-dir', cacheDir, '--state-dir', state];
  try {
    const daemon = runCli(startArgs, env(), physical);
    await until(() => existsSync(socket) || daemon.child.exitCode !== null, 'long-path daemon to start', 10_000);
    if (daemon.child.exitCode !== null) assert.fail((await daemon.result).stderr);
    const status = await runCli(['shift', 'status', '--state-dir', '.'], env(), state).result;
    assert.equal(status.code, 0, status.stderr);
    assert.deepEqual(jsonResult<{ serve_crews: string[] }>(status).serve_crews, ['long-state']);
    assert.equal(lstatSync(socket).mode & 0o777, 0o600);
    const second = await runCli(startArgs, env(), state).result;
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stderr, /another daemon is active/);
    writeFileSync(join(state, 'keep.txt'), 'existing state');
    const end = await runCli(['shift', 'end', '--state-dir', state], env(), physical).result;
    assert.equal(end.code, 0, end.stderr);
    assert.equal((await daemon.result).code, 0);
    assert.equal(existsSync(socket), false);
    assert.equal(existsSync(socket + '.lock'), false);
    assert.equal(readFileSync(join(state, 'keep.txt'), 'utf8'), 'existing state');

    // A distant client cannot address this path. Both public start modes fail before creating state.
    const unreachable = join(physical, 'é'.repeat(60), 'uncreated');
    for (const options of [[], ['--once']]) {
      const refused = await runCli(['shift', 'start', 'test', '--origin', origin, '--state-dir', unreachable, ...options], env(), root).result;
      assert.equal(refused.code, 1, refused.stderr);
      assert.match(refused.stderr, /exceeds the (104|108)-byte limit/);
      assert.ok(refused.stderr.includes(String(Buffer.byteLength(join(unreachable, 'shift.sock.lock'))) + ' bytes'));
      assert.match(refused.stderr, /--state-dir \./);
      assert.equal(existsSync(unreachable), false);
    }
    const refused = await runCli(['shift', 'status', '--state-dir', unreachable], env(), root).result;
    assert.equal(refused.code, 1, refused.stderr);
    assert.match(refused.stderr, /exceeds the (104|108)-byte limit/);
  } finally {
    rmSync(alias);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
