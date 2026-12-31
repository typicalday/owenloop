import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import type { HubClient } from '../src/hub/client.ts';
import type { ShiftLoop } from '../src/shift/loop.ts';
import { acquireLockSocket, createShiftDaemon, probeSocket, type ShiftDaemon } from '../src/shift/server.ts';
import {
  MAX_EVENT_QUEUE,
  MAX_RESPONSE_LINE_BYTES,
  OVERLAP_ERROR,
  RESPONSE_TRUNCATION_MARKER,
  stampShiftEvent,
  type GateEvent,
  type ShiftEvent,
  type ShiftEventBody,
} from '../src/shift/protocol.ts';
import { requestShift } from '../src/shift/client.ts';
import { rawShiftRequest } from './helpers/shift-client.ts';

interface FakeState {
  name: string;
  serveCrews: string[];
  cap: number;
  attended?: number;
  stopped: boolean;
  childAlive: boolean;
  resolveRun?: (code: number) => void;
}

interface Fixture {
  root: string;
  socketPath: string;
  daemon: ShiftDaemon;
  run: Promise<number>;
  state: FakeState;
  pings: Array<Record<string, unknown>>;
  errors: string[];
  /** Everything the daemon handed straight to the log sink, bypassing the FIFO. */
  synthesized: ShiftEvent[];
}

let roots: string[] = [];
let fixtures: Fixture[] = [];
beforeEach(() => { roots = []; fixtures = []; });
afterEach(async () => {
  await Promise.allSettled(fixtures.map(async (fixture) => {
    fixture.daemon.stop('signal');
    await fixture.run;
  }));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeHub(pings: Array<Record<string, unknown>>, onPresence?: (request: Record<string, unknown>) => Promise<void> | void): HubClient {
  return {
    presencePing: async (request: Record<string, unknown>) => {
      pings.push({ ...request });
      await onPresence?.(request);
      return { text: '', ok: true, name: String(request.name), lastSeen: 1 };
    },
  } as unknown as HubClient;
}

function fixture(options: {
  socketPath?: string;
  serveCrews?: string[];
  onPresence?: (request: Record<string, unknown>) => Promise<void> | void;
  settleScopeChange?: () => Promise<void>;
  getInFlight?: ShiftLoop['getInFlight'];
  /** Throw from the log sink, to drive the overflow report's own failure path. */
  synthesizedThrows?: boolean;
} = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-server-'));
  roots.push(root);
  const state: FakeState = {
    name: 'box', serveCrews: [...(options.serveCrews ?? ['alpha'])], cap: 3, stopped: false, childAlive: true,
  };
  const pings: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  const synthesized: ShiftEvent[] = [];
  const loop = {
    run: () => new Promise<number>((resolve) => { state.resolveRun = resolve; }),
    stop: () => {
      state.stopped = true;
      state.resolveRun?.(0);
    },
    iterate: async () => 0,
    freeCapacity: () => state.cap,
    getCap: () => state.cap,
    agentCeiling: () => 4,
    setCap: (cap: number) => { state.cap = cap; },
    getShift: () => ({ name: state.name, serveCrews: [...state.serveCrews] }),
    getServeCapabilities: () => ['build'],
    setShift: (next: { name?: string; serveCrews?: string[] }) => {
      if (next.name !== undefined) state.name = next.name;
      if (next.serveCrews !== undefined) state.serveCrews = [...next.serveCrews];
      return { name: state.name, serveCrews: [...state.serveCrews] };
    },
    ...(options.settleScopeChange !== undefined ? { settleScopeChange: options.settleScopeChange } : {}),
    ...(options.getInFlight !== undefined ? { getInFlight: options.getInFlight } : {}),
    noteAttended: (at: number) => { state.attended = at; },
    getAttendedAt: () => state.attended,
    getCyclesCompleted: () => 7,
    getLastPollAt: () => 4321,
    noteRunEnded: () => {},
  } as unknown as ShiftLoop;
  const socketPath = options.socketPath ?? join(root, 'shift.sock');
  const daemon = createShiftDaemon({
    socketPath,
    stateDir: root,
    loop,
    hub: fakeHub(pings, options.onPresence),
    now: () => 1234,
    startedAt: 99,
    shiftId: 'shf_test',
    origin: 'https://hub.example',
    err: (line) => errors.push(line),
    onSynthesized: (event) => {
      if (options.synthesizedThrows === true) throw new Error('sink exploded');
      synthesized.push(event);
    },
  });
  const run = daemon.run();
  const value = { root, socketPath, daemon, run, state, pings, errors, synthesized };
  fixtures.push(value);
  return value;
}

/**
 * Stamp an event body with the `{ts, shift, shiftId}` envelope every `ShiftEvent`
 * now carries.
 *
 * In production the loop's `emit()` stamps; here the loop is a fake, so the test
 * stamps with the SAME identity the fixture gives the daemon (`now: () => 1234`,
 * shift name `box`, id `shf_test`). Using the fixture's own values is what makes
 * a stamped expectation comparable to what the daemon returns.
 */
function ev(body: ShiftEventBody): ShiftEvent {
  return stampShiftEvent(body, { name: 'box', id: 'shf_test' }, 1234);
}

async function waitForPath(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(existsSync(path), true, `socket did not appear: ${path}`);
}

async function waitForSocketMode(path: string, mode: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (existsSync(path) && (lstatSync(path).mode & 0o777) !== mode && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(lstatSync(path).mode & 0o777, mode, `socket mode was not ${mode.toString(8)}: ${path}`);
}

async function waitForLoop(f: Fixture): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (f.state.resolveRun === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.notEqual(f.state.resolveRun, undefined, 'loop did not start');
}

async function stop(f: Fixture, reason: 'signal' | 'loop' = 'signal'): Promise<void> {
  await waitForLoop(f);
  f.daemon.stop(reason);
  await f.run;
}

async function rawResponse(path: string, writes: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      for (const write of writes) socket.write(write);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as unknown);
      } catch (error) {
        reject(error);
      }
      socket.destroy();
    });
    socket.on('error', reject);
  });
}

test('fragmented JSON, malformed requests, and oversized requests receive structured errors', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  await waitForSocketMode(f.socketPath, 0o600);
  assert.deepEqual(await rawResponse(f.socketPath, ['{"op":"sta', 'tus"}\n']), {
    name: 'box', shift_id: 'shf_test', pid: process.pid, origin: 'https://hub.example', serve_crews: ['alpha'], cap: 3, free: 3, running: 0, agent_ceiling: 4, attended_at: null, started_at: 99,
    last_poll_at: 4321, cycles_completed: 7,
  });
  assert.deepEqual(await rawResponse(f.socketPath, ['not-json\n']), { error: 'malformed JSON request' });
  assert.deepEqual(await rawResponse(f.socketPath, ['{"op":"wat"}\n']), { error: "unknown operation 'wat'" });
  assert.deepEqual(await rawResponse(f.socketPath, ['x'.repeat(64 * 1024 + 1)]), {
    error: 'request line exceeds 65536 bytes',
  });
  await stop(f);
});

test('status, atomic clock-in validation, attendance, typed gate event drain, and wait timeout', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  const before = await requestShift(f.socketPath, { op: 'status' });
  assert.equal('attended_at' in before && before.attended_at, null);

  const invalid = await requestShift(f.socketPath, { op: 'clock_in', name: '', serve_crews: ['beta'] });
  assert.deepEqual(invalid, { error: 'clock_in name must be a non-empty string of at most 200 characters' });
  assert.equal(f.state.name, 'box');
  assert.deepEqual(f.state.serveCrews, ['alpha']);
  assert.equal(f.state.cap, 3);
  assert.equal(f.state.stopped, false);
  assert.equal(f.state.childAlive, true);

  const clocked = await requestShift(f.socketPath, { op: 'clock_in', name: 'shift-b', serve_crews: ['beta'] });
  assert.equal('name' in clocked && clocked.name, 'shift-b');
  assert.deepEqual(f.state.serveCrews, ['beta']);

  const failed = ev({ type: 'failed', workflow: 'wf1', run: 'r1', step: 's', kind: 'exec', message: 'boom' });
  const gate = ev({
    type: 'gate',
    workflow: 'wf_gate',
    run: 'run_gate',
    name: 'approval',
    question: 'Should the gate continue?',
  } satisfies GateEvent);
  f.daemon.onEvent(failed);
  f.daemon.onEvent(gate);
  const attended = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.deepEqual('events' in attended && attended.events, [failed, gate]);
  assert.equal(f.state.attended, 1234);

  // THE DEEPEQUAL ABOVE CANNOT SEE THE ENVELOPE. `ev()` stamps its expectation
  // with the very `stampShiftEvent` the daemon stamps with, so deleting `ts`,
  // `shift` or `shiftId` from `protocol.ts` changes BOTH sides of that
  // comparison at once and it stays green — it pins the BODY, not the wire
  // contract. These three fields are what a consumer correlates and orders
  // records by, so spell them out as literals this file owns. 1234 is the
  // fixture clock, which `new Date(1234).toISOString()` renders as 1.234s past
  // the epoch.
  const drained = 'events' in attended ? attended.events : [];
  assert.deepEqual(
    drained.map((event) => ({ ts: event.ts, shift: event.shift, shiftId: event.shiftId })),
    [
      { ts: '1970-01-01T00:00:01.234Z', shift: 'box', shiftId: 'shf_test' },
      { ts: '1970-01-01T00:00:01.234Z', shift: 'box', shiftId: 'shf_test' },
    ],
    'every drained record carries the full envelope on the wire',
  );

  const started = Date.now();
  const timeout = await requestShift(f.socketPath, { op: 'next', wait_ms: 20 });
  assert.ok(Date.now() - started < 500, 'wait timeout is bounded');
  assert.deepEqual('events' in timeout && timeout.events, []);
  await stop(f);
});

test('only one next parks, overlap preserves exact error, and end wakes the parked client', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  const first = rawShiftRequest(f.socketPath, { op: 'next', wait_ms: 10_000 });
  while (f.state.attended === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
  const overlap = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.deepEqual(overlap, { error: OVERLAP_ERROR });

  const ending = requestShift(f.socketPath, { op: 'end' });
  const firstResponse = await first.response;
  assert.equal('events' in firstResponse, true);
  if ('events' in firstResponse) {
    assert.deepEqual(firstResponse.events, [ev({ type: 'ended' })]);
    // Same tautology as above, and it matters more here: `ended` is the record
    // the daemon itself mints to release a parked client, so its envelope is
    // stamped on a path no loop `emit()` covers.
    assert.deepEqual(
      firstResponse.events.map((event) => ({ ts: event.ts, shift: event.shift, shiftId: event.shiftId })),
      [{ ts: '1970-01-01T00:00:01.234Z', shift: 'box', shiftId: 'shf_test' }],
      'the daemon-minted ended record carries the full envelope on the wire',
    );
  }
  assert.deepEqual(await ending, { ok: true, ended: true });
  assert.equal(await f.run, 0);
  assert.equal(f.state.stopped, true);
});

test('event FIFO is bounded at 1000 entries and drops oldest entries with a warning', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  for (let i = 0; i < 1_005; i++) {
    f.daemon.onEvent(ev({ type: 'failed', workflow: 'wf', run: `r${i}`, step: 's', kind: 'exec', message: 'x' }));
  }
  const response = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.equal('events' in response, true);
  if ('events' in response) {
    assert.equal(response.events.length, 1_000);
    assert.equal((response.events[0] as { run?: string }).run, 'r5');
  }
  assert.equal(f.errors.length, 5);
  await stop(f);
});

test('queue overflow reports to the log sink at each power of ten, never through the FIFO', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);

  // 1,000 events fill the FIFO without evicting anything; each of the next 100
  // evicts exactly one. So `dropped` climbs 1..100 and crosses three powers of
  // ten: 1, 10, 100.
  const total = MAX_EVENT_QUEUE + 100;
  for (let i = 0; i < total; i++) {
    f.daemon.onEvent(ev({ type: 'failed', workflow: 'wf', run: `r${i}`, step: 's', kind: 'exec', message: 'x' }));
  }

  // Every eviction still writes the free-text warning — that line is unchanged
  // and unthrottled; only the structured record is rate-limited.
  assert.equal(f.errors.length, 100);
  assert.deepEqual([...new Set(f.errors)], ['shift event queue overflow — dropping oldest event']);

  // Three records, at cumulative totals 1, 10 and 100 — not one per eviction,
  // and not just the first.
  assert.deepEqual(f.synthesized, [
    ev({ type: 'event-queue-overflow', dropped: 1 }),
    ev({ type: 'event-queue-overflow', dropped: 10 }),
    ev({ type: 'event-queue-overflow', dropped: 100 }),
  ]);
  // Spelled out, because deepEqual against `ev()` passes even if BOTH sides
  // lose the envelope: each record carries `{ts, shift, shiftId}`.
  for (const record of f.synthesized) {
    assert.equal(record.ts, new Date(1234).toISOString());
    assert.equal(record.shift, 'box');
    assert.equal(record.shiftId, 'shf_test');
  }

  // The overflow record went to the sink ONLY. Had it been routed through
  // enqueue(), it would sit in the FIFO and be drained here — and it would have
  // evicted a real event to make room, under exactly the load that overflowed.
  const response = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.equal('events' in response, true);
  if ('events' in response) {
    assert.equal(response.events.length, MAX_EVENT_QUEUE);
    assert.equal(response.events.some((event) => event.type === 'event-queue-overflow'), false);
    // Drop-oldest, so the survivors are the LAST 1,000 of the 1,100 pushed.
    assert.equal((response.events[0] as { run?: string }).run, 'r100');
    assert.equal((response.events.at(-1) as { run?: string }).run, `r${total - 1}`);
  }
  await stop(f);
});

test('a throwing log sink cannot kill the overflow path or the daemon', async () => {
  const f = fixture({ synthesizedThrows: true });
  await waitForPath(f.socketPath);

  for (let i = 0; i < MAX_EVENT_QUEUE + 10; i++) {
    f.daemon.onEvent(ev({ type: 'failed', workflow: 'wf', run: `r${i}`, step: 's', kind: 'exec', message: 'x' }));
  }

  // The sink threw on both attempted records (dropped 1 and dropped 10). The
  // failure is reported as free text — turning it into an event would write it
  // to the sink that just failed.
  const sinkFailures = f.errors.filter((line) => line.startsWith('shift event sink failed'));
  assert.deepEqual(sinkFailures, [
    'shift event sink failed: sink exploded (continuing)',
    'shift event sink failed: sink exploded (continuing)',
  ]);
  // Every eviction was still warned about, and every event still reached the FIFO.
  assert.equal(f.errors.length - sinkFailures.length, 10);

  // Still serving: the throw propagated out of neither onEvent nor the socket.
  const response = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.equal('events' in response, true);
  if ('events' in response) assert.equal(response.events.length, MAX_EVENT_QUEUE);
  assert.deepEqual(await requestShift(f.socketPath, { op: 'status' }), {
    // `attended_at` is 1234, not null: the `next` above was served, which is
    // itself the proof the daemon survived the throwing sink.
    name: 'box', shift_id: 'shf_test', pid: process.pid, origin: 'https://hub.example', serve_crews: ['alpha'], cap: 3, free: 3, running: 0, agent_ceiling: 4, attended_at: 1234, started_at: 99,
    last_poll_at: 4321, cycles_completed: 7,
  });
  await stop(f);
});

test('a legal 1,000-event response with 200-character steps fits the client ceiling', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  const workflow = `wf_${'w'.repeat(32)}`;
  const run = `run_${'r'.repeat(32)}`;
  const step = 's'.repeat(200);
  for (let i = 0; i < 1_000; i++) {
    f.daemon.onEvent(ev({ type: 'dispatched', workflow, run: `${run}_${i}`, step, kind: 'agent-run', pid: 123456 }));
  }
  const response = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.equal('events' in response, true);
  if ('events' in response) {
    assert.equal(response.events.length, 1_000);
    assert.ok(Buffer.byteLength(`${JSON.stringify(response)}\n`, 'utf8') <= MAX_RESPONSE_LINE_BYTES);
  }
  await stop(f);
});

test('size-aware event drain retains events that exceed one response and preserves order', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  const message = 'é'.repeat(150_000);
  for (let i = 0; i < 3; i++) {
    f.daemon.onEvent(ev({ type: 'failed', workflow: 'wf', run: `r${i}`, step: 's', kind: 'exec', message }));
  }

  const first = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  const second = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  const third = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  const empty = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  for (const [response, run] of [[first, 'r0'], [second, 'r1'], [third, 'r2']] as const) {
    assert.equal('events' in response, true);
    if ('events' in response) {
      assert.equal(response.events.length, 1);
      assert.equal((response.events[0] as { run?: string }).run, run);
      assert.ok(Buffer.byteLength(`${JSON.stringify(response)}\n`, 'utf8') <= MAX_RESPONSE_LINE_BYTES);
    }
  }
  assert.deepEqual('events' in empty && empty.events, []);
  await stop(f);
});

test('an oversized single event is delivered once with an explicit truncation marker', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  f.daemon.onEvent(ev({
    type: 'failed', workflow: 'wf', run: 'r0', step: 's', kind: 'exec', message: '💥'.repeat(200_000),
  }));

  const response = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.equal('events' in response, true);
  if ('events' in response) {
    assert.equal(response.events.length, 1);
    const event = response.events[0] as { message?: string };
    assert.equal(typeof event.message, 'string');
    assert.equal(event.message?.endsWith(RESPONSE_TRUNCATION_MARKER), true);
    assert.ok(Buffer.byteLength(`${JSON.stringify(response)}\n`, 'utf8') <= MAX_RESPONSE_LINE_BYTES);
  }

  const empty = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.deepEqual('events' in empty && empty.events, []);
  await stop(f);
});

test('end lets the daemon process exit while a responded client stops reading', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-unread-'));
  roots.push(root);
  const socketPath = join(root, 'shift.sock');
  const serverModule = new URL('../src/shift/server.ts', import.meta.url).href;
  const childScript = join(root, 'daemon.mjs');
  writeFileSync(childScript, [
    `import { createShiftDaemon } from ${JSON.stringify(serverModule)};`,
    "const socketPath = process.argv[2];",
    "let resolveLoop;",
    "const loop = {",
    "  run: () => new Promise((resolve) => { resolveLoop = resolve; }),",
    "  stop: () => resolveLoop?.(0),",
    "  freeCapacity: () => 0,",
    "  getCap: () => 0,",
    "  getShift: () => ({ name: 'box', serveCrews: ['alpha'] }),",
    "  getServeCapabilities: () => [],",
    "  setShift: () => ({ name: 'box', serveCrews: ['alpha'] }),",
    "  noteAttended: () => {},",
    "  getAttendedAt: () => undefined,",
    "  getCyclesCompleted: () => 0,",
    "  getLastPollAt: () => undefined,",
    "};",
    "const hub = { presencePing: async () => ({ text: '', ok: true, name: 'box', lastSeen: 1 }) };",
    "const daemon = createShiftDaemon({ socketPath, stateDir: socketPath.slice(0, socketPath.lastIndexOf('/')), loop, hub, now: () => 1, startedAt: 1, err: console.error });",
    "const message = 'x'.repeat(16 * 1024);",
    "for (let i = 0; i < 1000; i++) daemon.onEvent({ type: 'failed', workflow: 'wf', run: `run_${i}`, step: 'step', kind: 'exec', message });",
    "daemon.run().then((code) => process.exit(code), (error) => { console.error(error); process.exit(1); });",
  ].join('\n'));
  const daemon = spawn(process.execPath, [childScript, socketPath], { stdio: ['ignore', 'ignore', 'inherit'] });
  const daemonExit = new Promise<number | null>((resolve, reject) => {
    daemon.once('error', reject);
    daemon.once('exit', (code) => resolve(code));
  });
  await waitForPath(socketPath);
  const unread = spawn('python3', ['-c', [
    'import select, socket, sys, time',
    'sock = socket.socket(socket.AF_UNIX)',
    'sock.connect(sys.argv[1])',
    'sock.sendall(b\'{"op":"next","wait_ms":0}\\n\')',
    'print("ready", flush=True)',
    'deadline = time.monotonic() + 2.0',
    'while time.monotonic() < deadline:',
    '    readable, _, _ = select.select([sock], [], [], 0.05)',
    '    if not readable: continue',
    '    try: data = sock.recv(1, socket.MSG_PEEK)',
    '    except OSError: sys.exit(0)',
    '    if not data: sys.exit(0)',
    'sys.exit(2)',
  ].join('\n'), socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = new Promise<void>((resolve, reject) => {
    unread.stdout!.once('data', (chunk: Buffer) => {
      if (chunk.toString().includes('ready')) resolve();
      else reject(new Error(`unread client output: ${chunk.toString()}`));
    });
    unread.once('error', reject);
  });
  const unreadExit = new Promise<number | null>((resolve) => unread.once('exit', (code) => resolve(code)));
  try {
    await waitForPath(socketPath);
    await ready;
    assert.deepEqual(await requestShift(socketPath, { op: 'end' }), { ok: true, ended: true });
    const exitCode = await Promise.race([
      daemonExit,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('daemon stayed alive with unread client')), 1_500)),
    ]);
    assert.equal(exitCode, 0);
  } finally {
    if (daemon.exitCode === null) daemon.kill('SIGKILL');
    if (unread.exitCode === null) unread.kill('SIGKILL');
    await Promise.allSettled([daemonExit, unreadExit]);
  }
});

test('shutdown destroys a connection accepted after the initial teardown pass', async () => {
  let enteredFinal: () => void = () => {};
  let releaseFinal: () => void = () => {};
  const finalStarted = new Promise<void>((resolve) => { enteredFinal = resolve; });
  const finalRelease = new Promise<void>((resolve) => { releaseFinal = resolve; });
  const f = fixture({
    onPresence: async (request) => {
      if (request.attended_at === undefined) {
        enteredFinal();
        await finalRelease;
      }
    },
  });
  await waitForPath(f.socketPath);
  const ending = requestShift(f.socketPath, { op: 'end' });
  await finalStarted;
  const late = createConnection(f.socketPath);
  await new Promise<void>((resolve, reject) => {
    late.once('connect', () => {
      late.write('{"op":"status"');
      resolve();
    });
    late.once('error', reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(late.destroyed, true);
  releaseFinal();
  assert.deepEqual(await ending, { ok: true, ended: true });
  await f.run;
  late.destroy();
});

test('end sends one attendance-clearing ping and leaves detached children alone', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);
  await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.equal(f.state.childAlive, true);
  assert.deepEqual(await requestShift(f.socketPath, { op: 'end' }), { ok: true, ended: true });
  assert.equal(f.pings.length, 1);
  assert.equal(f.pings[0]!.attended_at, undefined);
  assert.deepEqual(f.pings[0]!.serve_capabilities, ['build']);
  assert.equal(f.state.childAlive, true);
});

test('active daemon refusal leaves the socket untouched', async () => {
  const first = fixture();
  await waitForPath(first.socketPath);
  const second = fixture({ socketPath: first.socketPath });
  await assert.rejects(second.run, /another daemon is active/);
  assert.equal(existsSync(first.socketPath), true);
  await stop(first);
});

test('stale socket recovery removes only a refused socket and binds a new daemon', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-stale-'));
  roots.push(root);
  const path = join(root, 'shift.sock');
  execFileSync('python3', ['-c', [
    'import socket, sys',
    'sock = socket.socket(socket.AF_UNIX)',
    'sock.bind(sys.argv[1])',
    'sock.close()',
  ].join('; '), path]);
  assert.equal(lstatSync(path).isSocket(), true);
  const f = fixture({ socketPath: path });
  await waitForPath(path);
  assert.equal(lstatSync(path).isSocket(), true);
  await stop(f);
});

test('a crashed startup lock is recovered by probing its stale lock socket', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-stale-lock-'));
  roots.push(root);
  const path = join(root, 'shift.sock');
  execFileSync('python3', ['-c', [
    'import socket, sys',
    'sock = socket.socket(socket.AF_UNIX)',
    'sock.bind(sys.argv[1])',
    'sock.close()',
  ].join('; '), `${path}.lock`]);
  assert.equal(lstatSync(`${path}.lock`).isSocket(), true);
  const f = fixture({ socketPath: path });
  await waitForPath(path);
  assert.equal(existsSync(`${path}.lock`), false);
  await stop(f);
});

test('regular files, directories, and symlinks are never removed as stale sockets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-nonsocket-'));
  roots.push(root);
  for (const kind of ['file', 'directory', 'symlink'] as const) {
    const path = join(root, kind);
    if (kind === 'file') writeFileSync(path, 'keep');
    else if (kind === 'directory') mkdirSync(path);
    else {
      const target = join(root, 'target');
      writeFileSync(target, 'target');
      symlinkSync(target, path);
    }
    const f = fixture({ socketPath: path });
    await assert.rejects(f.run, /exists and is not a socket/);
    assert.equal(lstatSync(path).isSymbolicLink(), kind === 'symlink');
  }
});

test('inode-safe cleanup does not remove a successor socket', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-inode-'));
  roots.push(root);
  let enteredFinal: () => void = () => {};
  let releaseFinal: () => void = () => {};
  const finalStarted = new Promise<void>((resolve) => { enteredFinal = resolve; });
  const finalRelease = new Promise<void>((resolve) => { releaseFinal = resolve; });
  const f = fixture({
    socketPath: join(root, 'shift.sock'),
    onPresence: async (request) => {
      if (request.attended_at === undefined) {
        enteredFinal();
        await finalRelease;
      }
    },
  });
  await waitForPath(f.socketPath);
  const ending = requestShift(f.socketPath, { op: 'end' });
  await finalStarted;
  unlinkSync(f.socketPath);
  const successor = createServer(() => {});
  await new Promise<void>((resolve) => successor.listen(f.socketPath, resolve));
  releaseFinal();
  assert.deepEqual(await ending, { ok: true, ended: true });
  await f.run;
  await waitForPath(f.socketPath);
  assert.equal(existsSync(f.socketPath), true);
  await new Promise<void>((resolve) => successor.close(() => resolve()));
  try { unlinkSync(f.socketPath); } catch { /* close may already remove it */ }
});

test('signal shutdown cleans the socket without sending the explicit end clear ping', async () => {
  for (const reason of ['signal', 'loop'] as const) {
    const f = fixture();
    await waitForPath(f.socketPath);
    await stop(f, reason);
    assert.equal(existsSync(f.socketPath), false);
    assert.deepEqual(f.pings, []);
  }
});

test('add_crews and remove_crews are idempotent, refuse removing the last crew, and reject --all edits', async () => {
  const f = fixture({ serveCrews: ['logistics'] });
  await waitForPath(f.socketPath);

  const invalid = await rawResponse(f.socketPath, [`${JSON.stringify({ op: 'add_crews', crews: [] })}\n`]);
  assert.ok(typeof invalid === 'object' && invalid !== null && 'error' in invalid);

  const added = await requestShift(f.socketPath, { op: 'add_crews', crews: ['qa'] });
  assert.ok('serve_crews' in added);
  assert.deepEqual(added.serve_crews, ['logistics', 'qa']);

  const addedAgain = await requestShift(f.socketPath, { op: 'add_crews', crews: ['qa'] });
  assert.ok('serve_crews' in addedAgain);
  assert.deepEqual(addedAgain.serve_crews, ['logistics', 'qa']);

  const removeAllAtOnce = await requestShift(f.socketPath, { op: 'remove_crews', crews: ['logistics', 'qa'] });
  assert.ok('error' in removeAllAtOnce);
  assert.match(removeAllAtOnce.error, /no crews|never widen to --all/);
  assert.deepEqual(f.state.serveCrews, ['logistics', 'qa']);

  const removed = await requestShift(f.socketPath, { op: 'remove_crews', crews: ['qa'] });
  assert.ok('serve_crews' in removed);
  assert.deepEqual(removed.serve_crews, ['logistics']);

  const removedAgain = await requestShift(f.socketPath, { op: 'remove_crews', crews: ['qa'] });
  assert.ok('serve_crews' in removedAgain);
  assert.deepEqual(removedAgain.serve_crews, ['logistics']);

  const removeLast = await requestShift(f.socketPath, { op: 'remove_crews', crews: ['logistics'] });
  assert.ok('error' in removeLast);
  assert.match(removeLast.error, /no crews|never widen to --all/);
  assert.deepEqual(f.state.serveCrews, ['logistics']);

  await stop(f);

  const allShift = fixture({ serveCrews: [] });
  await waitForPath(allShift.socketPath);
  const removeFromAll = await requestShift(allShift.socketPath, { op: 'remove_crews', crews: ['qa'] });
  assert.ok('error' in removeFromAll);
  assert.match(removeFromAll.error, /--all/);
  assert.deepEqual(allShift.state.serveCrews, []);

  const addToAll = await requestShift(allShift.socketPath, { op: 'add_crews', crews: ['qa'] });
  assert.ok('error' in addToAll);
  assert.match(addToAll.error, /--all/);
  assert.deepEqual(allShift.state.serveCrews, []);
  await stop(allShift);
});

test('concurrent add_crews requests serialize atomically without overwriting each other', async () => {
  let enteredFirst!: () => void;
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
  const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let settleCalls = 0;

  const f = fixture({
    serveCrews: ['logistics'],
    settleScopeChange: async () => {
      settleCalls++;
      if (settleCalls === 1) {
        enteredFirst();
        await firstRelease;
      }
    },
    getInFlight: () => [
      { workflow: 'wf_1', run: 'run_1', step: 'qa-step', kind: 'exec', pid: 42, crews: ['qa'] },
      { workflow: 'wf_2', run: 'run_2', step: 'unattributed', kind: 'exec', pid: 43 },
    ],
  });
  await waitForPath(f.socketPath);

  const reqA = requestShift(f.socketPath, { op: 'add_crews', crews: ['qa'] });
  await firstEntered;
  const reqB = requestShift(f.socketPath, { op: 'add_crews', crews: ['docs'] });
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseFirst();

  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.ok('serve_crews' in resA && 'serve_crews' in resB);
  assert.deepEqual(f.state.serveCrews, ['logistics', 'qa', 'docs']);
  assert.deepEqual(resB.serve_crews, ['logistics', 'qa', 'docs']);
  assert.deepEqual(resB.in_flight, [
    { workflow: 'wf_1', run: 'run_1', step: 'qa-step', kind: 'exec', pid: 42, crews: ['qa'] },
    { workflow: 'wf_2', run: 'run_2', step: 'unattributed', kind: 'exec', pid: 43 },
  ]);
  await stop(f);
});

test('next with workflow filter only returns matching workflow events and leaves unrelated events queued', async () => {
  const f = fixture();
  await waitForPath(f.socketPath);

  f.daemon.onEvent(ev({ type: 'dispatched', workflow: 'wf_other', run: 'r1', step: 's1', kind: 'agent-run', pid: 10 }));
  f.daemon.onEvent(ev({ type: 'dispatched', workflow: 'wf_target', run: 'r2', step: 's2', kind: 'agent-run', pid: 11 }));
  f.daemon.onEvent(ev({ type: 'step-braked', workflow: 'wf_target', run: 'r3', step: 's3', failures: 6, circuitBreaker: true, waitMs: 1_800_000, nextAllowedAt: 2_000_000 }));

  const filtered = await requestShift(f.socketPath, { op: 'next', wait_ms: 0, workflow: 'wf_target' });
  assert.ok('events' in filtered);
  assert.deepEqual(filtered.events.map((e) => (e as { run?: string }).run), ['r2', 'r3']);

  const remaining = await requestShift(f.socketPath, { op: 'next', wait_ms: 0 });
  assert.ok('events' in remaining);
  assert.deepEqual(remaining.events.map((e) => (e as { run?: string }).run), ['r1']);
  await stop(f);
});

test('status, reconfigure, and final presence clear carry serve_scopes when configured', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ol-ss-'));
  roots.push(root);
  const socketPath = join(root, 'shift.sock');
  let scopes: string[] = ['repo-a', 'repo-b'];
  let crews: string[] = ['eng'];
  let rev = 1;
  let resolveRun: ((code: number) => void) | undefined;
  const finalPings: Array<{ serve_scopes?: string[] }> = [];
  const loop = {
    run: () => new Promise<number>((resolve) => { resolveRun = resolve; }),
    stop: () => { resolveRun?.(0); },
    iterate: async () => 0,
    freeCapacity: () => 3,
    getCap: () => 3,
    agentCeiling: () => 2,
    setCap: () => {},
    getShift: () => ({ name: 'scoped-shift', serveCrews: [...crews] }),
    getServeCapabilities: () => ['build'],
    getServeScopes: () => [...scopes],
    setShift: () => ({ name: 'scoped-shift', serveCrews: [...crews] }),
    noteAttended: () => {},
    getAttendedAt: () => undefined,
    getCyclesCompleted: () => 1,
    getLastPollAt: () => 1000,
    noteRunEnded: () => {},
    getAppliedRevision: () => rev,
    reconfigure: (next: { revision: number; crews: string[]; scopes?: string[] }) => {
      rev = next.revision;
      crews = [...next.crews];
      if (next.scopes !== undefined) scopes = [...next.scopes];
      return { name: 'scoped-shift', serveCrews: [...crews], appliedRevision: rev };
    },
  } as unknown as ShiftLoop;
  const pings: Array<Record<string, unknown>> = [];
  let onReady!: () => void;
  const ready = new Promise<void>((r) => { onReady = r; });
  const daemon = createShiftDaemon({
    socketPath,
    stateDir: root,
    loop,
    hostManaged: true,
    hub: fakeHub(pings, (req) => {
      finalPings.push({ ...(req['serve_scopes'] !== undefined ? { serve_scopes: req['serve_scopes'] as string[] } : {}) });
    }),
    now: () => 1234,
    startedAt: 99,
    shiftId: 'shf_scopes',
    origin: 'https://hub.example',
    err: () => {},
    onListening: () => onReady(),
  });
  const runPromise = daemon.run();
  await ready;

  const st1 = await requestShift(socketPath, { op: 'status' });
  assert.ok('serve_crews' in st1);
  assert.deepEqual(st1.serve_scopes, ['repo-a', 'repo-b']);

  for (const bad of [[''], ['-flag'], ['bad\nscope'], ['bad\x00scope'], ['x'.repeat(201)]]) {
    const badScopes = await requestShift(socketPath, { op: 'reconfigure', revision: 2, crews: ['eng'], scopes: bad });
    assert.ok('error' in badScopes);
    assert.match(badScopes.error, /reconfigure scopes/);
  }

  const st2 = await requestShift(socketPath, { op: 'reconfigure', revision: 2, crews: ['eng'], scopes: ['repo-z', 'repo-c', 'repo-z'] });
  assert.ok('serve_crews' in st2);
  assert.deepEqual(st2.serve_scopes, ['repo-c', 'repo-z']);

  const ended = await requestShift(socketPath, { op: 'end' });
  assert.deepEqual(ended, { ok: true, ended: true });
  await runPromise;
  assert.deepEqual(finalPings, [{ serve_scopes: ['repo-c', 'repo-z'] }]);
});

/** One scripted probe outcome: `connect`, or one or more `error` codes emitted in the same tick. */
type ProbeStep = 'connect' | string | string[];

class FakeProbeSocket extends EventEmitter {
  destroyed = false;
  destroy(): this {
    this.destroyed = true;
    return this;
  }
  setTimeout(): this {
    return this;
  }
}

function probeError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`connect ${code} fake.lock`), { code });
}

function scriptedConnect(script: ProbeStep[] | ((call: number) => ProbeStep)): {
  connect: (path: string) => Socket;
  calls: string[];
} {
  const calls: string[] = [];
  const connect = (path: string): Socket => {
    const step = typeof script === 'function' ? script(calls.length) : script[calls.length];
    calls.push(path);
    if (step === undefined) throw new Error(`unscripted probe connect #${calls.length}`);
    const socket = new FakeProbeSocket();
    setImmediate(() => {
      if (step === 'connect') socket.emit('connect');
      else for (const code of Array.isArray(step) ? step : [step]) socket.emit('error', probeError(code));
    });
    return socket as unknown as Socket;
  };
  return { connect, calls };
}

function staleLockSocket(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  mkdirSync(join(root, 's'));
  const lockPath = join(root, 's', '.name.lock');
  execFileSync('python3', ['-c', [
    'import socket, sys',
    'sock = socket.socket(socket.AF_UNIX)',
    'sock.bind(sys.argv[1])',
    'sock.close()',
  ].join('; '), lockPath]);
  assert.equal(lstatSync(lockPath).isSocket(), true);
  return lockPath;
}

test('probeSocket retries a transient ECONNRESET and reports a listener that then accepts as active', async () => {
  const { connect, calls } = scriptedConnect(['ECONNRESET', 'connect']);
  assert.equal(await probeSocket('/fake/.name.lock', { connect }), 'active');
  assert.equal(calls.length, 2);
});

test('probeSocket retries ECONNRESET and reports a lock whose owner then vanished (ECONNREFUSED) as stale', async () => {
  const { connect, calls } = scriptedConnect(['ECONNRESET', 'ECONNREFUSED']);
  assert.equal(await probeSocket('/fake/.name.lock', { connect }), 'stale');
  assert.equal(calls.length, 2);
});

test('probeSocket treats a persistent ECONNRESET as active after exactly three attempts and never rejects', async () => {
  const { connect, calls } = scriptedConnect(() => 'ECONNRESET');
  assert.equal(await probeSocket('/fake/.name.lock', { connect }), 'active');
  assert.equal(calls.length, 3);
});

test('probeSocket keeps EPIPE stale, survives a second error event, and still rejects unexpected errors', async () => {
  const epipe = scriptedConnect(['EPIPE']);
  assert.equal(await probeSocket('/fake/.name.lock', { connect: epipe.connect }), 'stale');
  assert.equal(epipe.calls.length, 1);

  const twice = scriptedConnect([['EPIPE', 'ECONNRESET']]);
  assert.equal(await probeSocket('/fake/.name.lock', { connect: twice.connect }), 'stale');
  assert.equal(twice.calls.length, 1);

  const denied = scriptedConnect(['EACCES']);
  await assert.rejects(probeSocket('/fake/.name.lock', { connect: denied.connect }), { code: 'EACCES' });
  assert.equal(denied.calls.length, 1);
});

test('acquireLockSocket reclaims a stale .name.lock socket when the first probe sees ECONNRESET', async () => {
  const lockPath = staleLockSocket('owenloop-shift-reset-lock-');
  const { connect, calls } = scriptedConnect(['ECONNRESET', 'ECONNREFUSED']);
  const lock = await acquireLockSocket(lockPath, lockPath, 2_000, (p) => probeSocket(p, { connect }));
  try {
    assert.equal(lock.path, lockPath);
    assert.equal(lstatSync(lockPath).isSocket(), true);
    assert.equal(calls.length, 2);
  } finally {
    await new Promise<void>((resolve) => lock.server.close(() => resolve()));
  }
});

test('acquireLockSocket keeps waiting while ECONNRESET persists and refuses with another daemon is starting at its deadline', async () => {
  const lockPath = staleLockSocket('owenloop-shift-reset-wait-');
  const { connect, calls } = scriptedConnect(() => 'ECONNRESET');
  await assert.rejects(
    acquireLockSocket(lockPath, lockPath, 50, (p) => probeSocket(p, { connect })),
    /another daemon is starting/,
  );
  assert.equal(existsSync(lockPath), true);
  assert.ok(calls.length >= 3);
});
