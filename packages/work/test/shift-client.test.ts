import { createServer, type Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import {
  noDaemonMessage,
  parseCrewEditArgs,
  parseNextArgs,
  parseStateDirArgs,
  parseTargetArgs,
  requestShift,
  ShiftClientError,
  shiftSocketPath,
} from '../src/shift/client.ts';
import { matchShiftSelector, type DiscoveredShift } from '../src/shift/registry.ts';
import { parseStartArgs, shiftDaemonClientPlatformError } from '../src/roles/shift.ts';

const BIN = fileURLToPath(new URL('../../../bin/owenloop.mjs', import.meta.url));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function listenSocket(handler: (socket: import('node:net').Socket) => void): Promise<{ server: Server; path: string }> {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-client-'));
  roots.push(root);
  const path = shiftSocketPath(root);
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { server, path };
}

test('parseNextArgs defaults to 90 seconds and converts finite non-negative seconds', () => {
  assert.deepEqual(parseNextArgs([]), { waitMs: 90_000 });
  assert.deepEqual(parseNextArgs(['--wait', '1.25', '--state-dir', '/state']), { waitMs: 1_250, stateDir: '/state' });
  assert.deepEqual(parseNextArgs(['--wait=0']), { waitMs: 0 });
  assert.match(parseNextArgs(['--wait', '-1']).error!, /finite non-negative/);
  assert.match(parseNextArgs(['--wait', 'Infinity']).error!, /finite non-negative/);
  assert.match(parseNextArgs(['--wait']).error!, /missing value/);
  assert.match(parseNextArgs(['--bogus']).error!, /unknown option/);
});

test('state-dir and start parser preserve explicit crews, queue hold, exec reserve, and reject no crews', () => {
  assert.deepEqual(parseStateDirArgs(['--state-dir=/tmp/state']), { stateDir: '/tmp/state' });
  assert.deepEqual(parseStartArgs(['alpha', 'alpha', ' beta ']).serveCrews, ['alpha', 'beta']);
  assert.equal(parseStartArgs(['alpha', '--exec-reserve', '0']).execReserve, 0);
  assert.equal(parseStartArgs(['alpha', '--exec-reserve=2']).execReserve, 2);
  assert.match(parseStartArgs(['alpha', '--exec-reserve', '-1']).error!, /non-negative integer/);
  assert.equal(parseStartArgs(['alpha', '--local-queue-hold', '0']).localQueueHoldMs, 0);
  assert.equal(parseStartArgs(['alpha', '--local-queue-hold=25']).localQueueHoldMs, 25);
  assert.match(parseStartArgs(['alpha', '--local-queue-hold', '-1']).error!, /non-negative integer/);
  assert.deepEqual(parseStartArgs(['--all']).serveCrews, []);
  assert.match(parseStartArgs([]).error!, /at least one crew.*--all/);
  assert.match(parseStartArgs(['--all', 'alpha']).error!, /cannot be combined/);
});

test('command-only polling is opt-in and preserves public crew selection', () => {
  assert.equal(parseStartArgs(['alpha']).serveCommands, undefined);
  assert.equal(parseStartArgs(['alpha', '--serve-commands']).serveCommands, true);
  assert.deepEqual(parseStartArgs(['--serve-commands', 'alpha']).serveCrews, ['alpha']);
  assert.deepEqual(parseStartArgs(['--all', '--serve-commands']).serveCrews, []);
  assert.match(parseStartArgs(['--serve-commands']).error!, /at least one crew/);
  assert.match(parseStartArgs(['alpha', '--serve-commands=false']).error!, /takes no value/);
});

test('every public Shift daemon client command refuses Windows named-pipe assumptions', () => {
  for (const command of ['list', 'status', 'add', 'remove', 'next', 'end'] as const) {
    assert.match(
      shiftDaemonClientPlatformError(command, 'win32') ?? '',
      new RegExp(`owenloop shift ${command}: .*not supported on Windows.*named-pipe transport`, 'u'),
    );
    assert.equal(shiftDaemonClientPlatformError(command, 'darwin'), undefined);
    assert.equal(shiftDaemonClientPlatformError(command, 'linux'), undefined);
  }
});

test('parseTargetArgs, parseCrewEditArgs, and parseNextArgs validate --shift and conflict with --state-dir', () => {
  assert.deepEqual(parseTargetArgs([]), {});
  assert.deepEqual(parseTargetArgs(['--shift', 'qa']), { shift: 'qa' });
  assert.deepEqual(parseTargetArgs(['qa'], { allowPositionalShift: true }), { shift: 'qa' });
  assert.match(parseTargetArgs(['qa'], { allowPositionalShift: false }).error!, /unknown option/);
  assert.match(parseTargetArgs(['qa', '--shift', 'qa'], { allowPositionalShift: true }).error!, /not both/);
  assert.match(parseTargetArgs(['--shift', 'qa', '--state-dir', '/tmp/s']).error!, /cannot be combined/);

  assert.deepEqual(parseCrewEditArgs(['qa', 'qa', ' logistics '], 'add'), { crews: ['qa', 'logistics'] });
  assert.deepEqual(parseCrewEditArgs(['qa', '--shift', 'main'], 'remove'), { crews: ['qa'], shift: 'main' });
  assert.match(parseCrewEditArgs([], 'add').error!, /at least one crew to add/);
  assert.match(parseCrewEditArgs([], 'remove').error!, /at least one crew to remove/);
  assert.match(parseCrewEditArgs(['qa', '--shift', 'main', '--state-dir', '/tmp/s'], 'add').error!, /cannot be combined/);

  assert.deepEqual(parseNextArgs(['--wait', '5', '--shift', 'logistics']), { waitMs: 5_000, shift: 'logistics' });
  assert.deepEqual(parseNextArgs(['--workflow', 'wf_abc', '--wait', '0']), { waitMs: 0, workflow: 'wf_abc' });
  assert.deepEqual(parseNextArgs(['--workflow=wf_xyz']), { waitMs: 90_000, workflow: 'wf_xyz' });
  assert.match(parseNextArgs(['--workflow']).error!, /missing value for --workflow/);
  assert.match(parseNextArgs(['--workflow', 'wf_1', '--workflow', 'wf_2']).error!, /only be supplied once/);
  assert.match(parseNextArgs(['--shift', 'logistics', '--state-dir', '/tmp/s']).error!, /cannot be combined/);
  assert.match(parseNextArgs(['--shift', 'a', '--shift', 'b']).error!, /only be supplied once/);
  assert.match(parseNextArgs(['--state-dir', '--bogus']).error!, /missing value for --state-dir/);
  assert.match(parseStateDirArgs(['--state-dir', '--bogus']).error!, /missing value for --state-dir/);
  assert.match(parseTargetArgs(['--state-dir', '--bogus']).error!, /missing value for --state-dir/);
  assert.match(parseCrewEditArgs(['qa', '--state-dir', '--bogus'], 'add').error!, /missing value for --state-dir/);
});

test('matchShiftSelector requires at least 4 hex chars for id prefixes and supports hyphenated UUID prefixes', () => {
  const mk = (name: string, shiftId: string): DiscoveredShift => ({
    stateDir: `/tmp/${name}`,
    socketPath: `/tmp/${name}/shift.sock`,
    status: {
      name,
      shift_id: shiftId,
      serve_crews: ['logistics'],
      cap: 3,
      free: 3,
      running: 0,
      agent_ceiling: 2,
      attended_at: null,
      started_at: 1,
      last_poll_at: 1,
      cycles_completed: 1,
    },
  });
  const shifts = [
    mk('logistics', 'shf_9a3f1234-5678-4abc-9def-0123456789ab'),
    mk('box/repo#cafe01', 'shf_cafe0123-4567-489a-bcde-f01234567890'),
  ];

  // Short typos / bare prefix fragments must NEVER match an unrelated shift.
  for (const unsafe of ['s', 'sh', 'shf', 'shf_', 'shf_9', 'shf_9a', 'shf_9a3', '9a3', '#9a3', '']) {
    assert.deepEqual(matchShiftSelector(shifts, unsafe), [], `selector '${unsafe}' must not match`);
  }

  // Exact matches and >=4-hex prefixes (including hyphenated UUIDs and #suffix) match cleanly.
  assert.deepEqual(matchShiftSelector(shifts, 'logistics').map((s) => s.status.name), ['logistics']);
  assert.deepEqual(matchShiftSelector(shifts, 'shf_9a3f').map((s) => s.status.name), ['logistics']);
  assert.deepEqual(matchShiftSelector(shifts, '9a3f1234-56').map((s) => s.status.name), ['logistics']);
  assert.deepEqual(matchShiftSelector(shifts, '9a3f').map((s) => s.status.name), ['logistics']);
  assert.deepEqual(matchShiftSelector(shifts, '#cafe01').map((s) => s.status.name), ['box/repo#cafe01']);
});

test('requestShift honors timeoutMs against a silent socket', async () => {
  const silent = await listenSocket((socket) => {
    socket.resume();
  });
  try {
    await assert.rejects(
      () => requestShift(silent.path, { op: 'status' }, { timeoutMs: 50 }),
      (error: unknown) => {
        assert.ok(error instanceof ShiftClientError);
        assert.equal(error.code, 'ETIMEDOUT');
        return true;
      },
    );
  } finally {
    await new Promise<void>((resolve) => silent.server.close(() => resolve()));
  }
});

test('requestShift sends one JSON line and parses a fragmented live response', async () => {
  const { server, path } = await listenSocket((socket) => {
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      raw += chunk;
      if (!raw.includes('\n')) return;
      assert.deepEqual(JSON.parse(raw), { op: 'status' });
      socket.write('{"name":"box",');
      setTimeout(() => socket.end('"serve_crews":[],"cap":2,"free":2,"running":0,"attended_at":null,"started_at":1}\n'), 1);
    });
  });
  try {
    assert.deepEqual(await requestShift(path, { op: 'status' }), {
      name: 'box', serve_crews: [], cap: 2, free: 2, running: 0, attended_at: null, started_at: 1,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('requestShift reports exact absent-daemon guidance and exposes absent=true', async () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-client-'));
  roots.push(root);
  const path = shiftSocketPath(root);
  await assert.rejects(
    () => requestShift(path, { op: 'status' }),
    (error: unknown) => {
      assert.ok(error instanceof ShiftClientError);
      assert.equal(error.absent, true);
      assert.equal(error.message, noDaemonMessage(path));
      return true;
    },
  );
});

test('requestShift rejects malformed daemon JSON and oversized requests', async () => {
  const malformed = await listenSocket((socket) => socket.end('not-json\n', () => socket.destroy()));
  try {
    await assert.rejects(() => requestShift(malformed.path, { op: 'status' }), /malformed JSON/);
  } finally {
    await new Promise<void>((resolve) => malformed.server.close(() => resolve()));
  }

  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-client-large-'));
  roots.push(root);
  const path = shiftSocketPath(root);
  const server = createServer((socket) => socket.end('{"ok":true}\n', () => socket.destroy()));
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    const huge = { op: 'clock_in' as const, name: 'n'.repeat(70_000), serve_crews: [] };
    await assert.rejects(() => requestShift(path, huge), /request is too large/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('root shift status returns JSON no-daemon status with exit 0', () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-cli-'));
  roots.push(root);
  const result = spawnSync(process.execPath, [BIN, 'shift', 'status', '--state-dir', root], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', HOME: root, NODE_NO_WARNINGS: '1' },
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'no daemon', socket: shiftSocketPath(root) });
  assert.equal(result.stderr, '');
});

test('root shift next and end preserve exact absent-daemon guidance', () => {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-shift-cli-'));
  roots.push(root);
  const env = { PATH: process.env['PATH'] ?? '', HOME: root, NODE_NO_WARNINGS: '1' };
  for (const args of [
    ['shift', 'next', '--wait', '0', '--state-dir', root],
    ['shift', 'end', '--state-dir', root],
  ]) {
    const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `${noDaemonMessage(shiftSocketPath(root))}\n`);
  }
});
