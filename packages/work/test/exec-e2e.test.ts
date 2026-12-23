import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createExecLoop } from '../src/exec/loop.ts';
import { createDefaultRunner } from '../src/exec/runner.ts';
import { createHubClient } from '../src/hub/client.ts';
import type { GetOrderResponse } from '../src/hub/types.ts';
import type { CommandReceipt } from '../src/exec/receipt.ts';
import type { InstructionResolver } from '../src/exec/instructions.ts';
import { createStoreInstructionResolver } from '../src/exec/instructions.ts';
import { defInstructionDigest } from '../../../src/order-resolver.ts';
import { finalizeDefs, loadDefFile } from '../../../src/defs.ts';
import { createBundleIngestor, createStoreInstructionSource } from '../../../src/store/index.ts';
import { installBundleFixture, installSignedBundleFixture, tempDir, writeBundleSource } from '../../../test/helpers/store-fixture.ts';
import { PrincipalKeyManager } from '../../../src/crypto/keys.ts';

// Plan test 12 — integration-style, end to end through the REAL pieces: the
// default runner (a real child), the real receipt builder, and the REAL hub
// client speaking HTTP to a throwaway `node:http` mock hub. Two drills:
//   1. get_order → ≥1 heartbeat (exec holder asserted on the wire) → the
//      command runs → submit lands the receipt → the run closes (no release).
//   2. the KILL drill: signal mid-run → the real child is taken down → NO
//      submit, a release observed on the wire.
// Commands are harmless fixtures in a temp cwd.

const CWD = mkdtempSync(join(tmpdir(), 'owenloop-exec-e2e-'));
const EXEC = { kind: 'exec' as const, id: 'host:9' };
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function commandOrder(command: string): GetOrderResponse {
  return {
    text: '',
    workflow: 'wf1',
    run: 'run1',
    order: {
      run: 'run1',
      workflow: 'wf1',
      step: 'builder',
      key: 'k',
      inputs: [],
      outputs: [],
      worker: 'command',
      defDigest: 'test-e2e-digest',
      consumes: {},
      owes: [{ path: 'artifacts/build', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    },
    lease: { claimed: true },
  };
}

function storeCommandOrder(defDigest: string, remoteCommand: string): GetOrderResponse {
  const response = commandOrder('ignored remote placeholder');
  response.order!.defDigest = defDigest;
  (response.order! as unknown as Record<string, unknown>)['command'] = remoteCommand;
  return response;
}

interface HubReq {
  verb: string;
  auth: string | undefined;
  body: Record<string, unknown> | undefined;
}

/** A throwaway HTTP hub: records every request, serves canned verb responses. */
async function startMockHub(order: GetOrderResponse): Promise<{ origin: string; reqs: HubReq[]; server: Server }> {
  const reqs: HubReq[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => {
      raw += c.toString('utf8');
    });
    req.on('end', () => {
      const verb = (req.url ?? '').replace(/^\/api\//, '');
      reqs.push({
        verb,
        auth: req.headers.authorization,
        body: raw === '' ? undefined : (JSON.parse(raw) as Record<string, unknown>),
      });
      res.setHeader('content-type', 'application/json');
      if (verb === 'get_order') res.end(JSON.stringify(order));
      else if (verb === 'submit') res.end(JSON.stringify({ text: '', outcome: 'green' }));
      else res.end(JSON.stringify({ text: '' })); // heartbeat / release
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, reqs, server };
}

function loopWithInstructions(origin: string, instructions: InstructionResolver): ReturnType<typeof createExecLoop> {
  return createExecLoop({
    hub: createHubClient({ origin, getToken: async () => 'tok-e2e' }),
    runner: createDefaultRunner(),
    workflow: 'wf1',
    run: 'run1',
    holder: EXEC,
    instructions,
    cwd: CWD,
    sleep: realSleep,
    now: () => Date.now(),
    out: () => {},
    err: () => {},
    heartbeatIntervalMs: 25, // fast beats so a sub-second command sees ≥1
  });
}

function loopAgainst(origin: string, command: string): ReturnType<typeof createExecLoop> {
  const instructions: InstructionResolver = {
    resolveCommand: async () => ({ ok: true, command }),
    resolveStep: async () => ({ ok: false, kind: 'unknown-step', reason: 'step resolution is not used by exec e2e tests' }),
  };
  return loopWithInstructions(origin, instructions);
}

async function until(cond: () => boolean, what: string, ms = 25_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await realSleep(10);
  }
}

const of = (reqs: HubReq[], verb: string): HubReq[] => reqs.filter((r) => r.verb === verb);

test('e2e: get_order → ≥1 heartbeat (holder on the wire) → run → submit → close', async () => {
  const { origin, reqs, server } = await startMockHub(commandOrder('sleep 0.3; echo hi'));
  try {
    const loop = loopAgainst(origin, 'sleep 0.3; echo hi');
    assert.equal(await loop.run(), 'submitted');

    // First contact carried the exec holder and the bearer token.
    const go = of(reqs, 'get_order')[0]!;
    assert.equal(go.auth, 'Bearer tok-e2e');
    assert.deepEqual(go.body!['holder'], EXEC);

    // ≥1 heartbeat landed while the command ran, each with the SAME exec holder.
    const beats = of(reqs, 'heartbeat');
    assert.ok(beats.length >= 1, `expected >=1 heartbeat, saw ${beats.length}`);
    for (const b of beats) assert.deepEqual(b.body!['holder'], EXEC);

    // Exactly one receipt to the owed path; the run closed via submit — no release.
    const subs = of(reqs, 'submit');
    assert.equal(subs.length, 1);
    assert.equal(subs[0]!.body!['path'], 'artifacts/build');
    const r = subs[0]!.body!['value'] as CommandReceipt;
    assert.equal(r.kind, 'command-receipt');
    assert.equal(r.exitCode, 0);
    assert.equal(r.outputHash, `sha256:${createHash('sha256').update('hi\n').digest('hex')}`);
    assert.equal(r.orchestrator, 'host:9');
    assert.equal(of(reqs, 'release').length, 0);
  } finally {
    server.close();
  }
});

test('e2e: a late 429 retry wake sends no expired receipt over HTTP', async () => {
  const command = 'printf retry-deadline-command';
  const { origin, reqs, server } = await startMockHub(commandOrder(command));
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      const verb = req.url!.replace(/^\/api\//, '');
      reqs.push({ verb, auth: req.headers.authorization, body: JSON.parse(raw) as Record<string, unknown> });
      res.setHeader('content-type', 'application/json');
      if (verb === 'get_order') res.end(JSON.stringify(commandOrder(command)));
      else if (verb === 'submit' && of(reqs, 'submit').length === 1) {
	res.writeHead(429, { 'retry-after': '1' });
	res.end(JSON.stringify({ text: 'limited' }));
      } else res.end(JSON.stringify({ text: '', outcome: 'green' }));
    });
  });
  let wall = 0;
  const loop = createExecLoop({
    hub: createHubClient({ origin, getToken: async () => 'tok-e2e' }),
    runner: createDefaultRunner(), workflow: 'wf1', run: 'run1', holder: EXEC,
    instructions: {
      resolveCommand: async () => ({ ok: true, command }),
      resolveStep: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
    },
    cwd: CWD, now: () => wall,
    sleep: async (ms) => {
      if (ms === 1_000) { wall = 30_001; await realSleep(1); }
      else await new Promise<void>(() => {}); // hold the unrelated heartbeat timer
    },
    out: () => {}, err: () => {}, heartbeatIntervalMs: 1_000_000,
  });
  try {
    assert.equal(await loop.run(), 'submit-failed');
    assert.equal(of(reqs, 'submit').length, 1);
    assert.equal(of(reqs, 'release').length, 1);
    const receipt = of(reqs, 'submit')[0]!.body!['value'] as CommandReceipt;
    assert.equal(receipt.outputHash, `sha256:${createHash('sha256').update('retry-deadline-command').digest('hex')}`);
  } finally {
    loop.stop('test-finished');
    server.closeAllConnections();
    server.close();
  }
});

test('e2e kill drill: signal mid-run → real child killed → release observed, NO submit', async () => {
  const { origin, reqs, server } = await startMockHub(commandOrder('sleep 30'));
  try {
    const loop = loopAgainst(origin, 'sleep 30');
    const p = loop.run();
    // The command is running once a heartbeat lands (first contact done, race on).
    await until(() => of(reqs, 'heartbeat').length >= 1, 'the first heartbeat');
    loop.stop('signal'); // the operator's SIGINT/SIGTERM path

    assert.equal(await p, 'killed');
    assert.equal(of(reqs, 'submit').length, 0); // killed work gets NO receipt
    const rels = of(reqs, 'release');
    assert.equal(rels.length, 1); // …and the order was handed back
    assert.equal(rels[0]!.body!['run'], 'run1');
  } finally {
    server.close();
  }
});

for (const ending of ['stop', 'lease loss', 'healthy'] as const) {
  test(`actual exec CLI ${ending} during receipt signing cleans its temporary key`, async () => {
    const home = tempDir('owenloop-exec-signing-cleanup-');
    const sourceDir = writeBundleSource({ name: 'signing-exec', workflow: `name: signing-exec
steps:
  - name: builder
    produces: [artifacts/build]
    terminal: true
    executor: command
    command: 'printf signing-cleanup-command'
` });
    const signed = await installSignedBundleFixture({ sourceDir, root: join(home, '.owenloop', 'workflows'), home });
    const key = join(home, 'tls.key');const cert = join(home, 'tls.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const marker = join(home, 'signing-started');const finished = join(home, 'signing-finished');
    const order = storeCommandOrder(signed.packed.digest, 'ignored remote command');
    order.order!.consumedFingerprint = {};
    order.order!.owes[0]!.version = 1;
    const seen: string[] = [];
    const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      seen.push(req.url!);assert.equal(req.headers.authorization, 'Bearer exec-signing-local-test');
      let raw = '';for await (const chunk of req) raw += String(chunk);
      if (req.url === '/api/heartbeat' && ending === 'lease loss' && existsSync(marker)) {
	res.writeHead(403);res.end(JSON.stringify({ error: 'fixture claim revoked' }));return;
      }
      if (req.url === '/api/get_order') res.end(JSON.stringify(order));
      else if (req.url === '/api/submit/conditional-v1') {
	const body = JSON.parse(raw);assert.equal(typeof body.proof, 'string');
	assert.equal(body.expectedVersion, 1);
	res.end(JSON.stringify({ text: '', outcome: 'green', closed: true, conditionApplied: 'expected-version-v1' }));
      } else res.end(JSON.stringify({ text: '' }));
    });
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve));
    const address = server.address();assert.ok(address && typeof address !== 'string');
    const origin = `https://localhost:${address.port}`;
    await new PrincipalKeyManager({ env: { HOME: home, OWENLOOP_NO_KEYCHAIN: '1' } })
      .ensure({ origin, kind: 'machine', id: 'local-test-exec' });
    const realSsh = execFileSync('which', ['ssh-keygen'], { encoding: 'utf8' }).trim();
    const shimDir = join(home, 'signing-bin');mkdirSync(shimDir);
    const shim = join(shimDir, 'ssh-keygen');
    writeFileSync(shim, `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { renameSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const sign = args[0] === '-Y' && args[1] === 'sign';
function run() {
  const result = spawnSync(${JSON.stringify(realSsh)}, args, { stdio: 'inherit' });
  if (sign) writeFileSync(${JSON.stringify(finished)}, 'finished');
  process.exit(result.status ?? 1);
}
if (sign) {
  const marker = ${JSON.stringify(marker)};
  writeFileSync(marker + '.tmp', JSON.stringify({ pid: process.pid, keyPath: args[args.indexOf('-f') + 1] }));
  renameSync(marker + '.tmp', marker);
  setTimeout(run, 4000);
} else run();
`);
    chmodSync(shim, 0o700);
    const child = spawn(process.execPath, [join(import.meta.dirname, '../../../bin/owenloop.mjs'), 'work', 'exec',
      'wf1/run1', '--origin', origin, '--heartbeat-interval', '25'], {
      cwd: home, env: { ...process.env, ...signed.env, HOME: home, OWENLOOP_NO_KEYCHAIN: '1',
	PATH: `${shimDir}:${process.env.PATH ?? ''}`, OWENLOOP_TOKEN: 'exec-signing-local-test',
	OWENLOOP_CONFIG_DIR: '', OWENLOOP_SESSION: '', NODE_EXTRA_CA_CERTS: cert },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.resume();let stderr = '';child.stderr!.on('data', chunk => { stderr += String(chunk); });
    const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
    let signingProcess: { pid: number; keyPath: string } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await until(() => existsSync(marker), `CLI reached normal signing: ${stderr}`, 25_000);
      signingProcess = JSON.parse(readFileSync(marker, 'utf8')) as { pid: number; keyPath: string };
      if (ending === 'stop') child.kill('SIGTERM');
      const outcome = await Promise.race([exited, new Promise<'pending'>(resolve => {
	timer = setTimeout(() => resolve('pending'), ending === 'healthy' ? 25_000 : 3_000);
      })]);
      assert.equal(outcome, ending === 'healthy' ? 0 : 1, stderr);
      assert.equal(existsSync(signingProcess.keyPath), false, 'own materialized private key must be removed before process exit');
      assert.equal(seen.filter(path => path === '/api/submit/conditional-v1').length, ending === 'healthy' ? 1 : 0);
      assert.equal(seen.includes('/api/submit'), false);
      assert.equal(seen.filter(path => path === '/api/release').length, ending === 'stop' ? 1 : 0);
      if (ending !== 'healthy') {
	assert.equal(existsSync(finished), false, 'cancelled signer must not finish normally');
	await until(() => {
	  try { process.kill(signingProcess!.pid, 0); return false; } catch { return true; }
	}, 'cancelled SSH child stops before its finite delay expires', 2_000);
      }
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGTERM');
      await exited;
      if (signingProcess) await until(() => {
	try { process.kill(signingProcess!.pid, 0); return false; } catch { return true; }
      }, 'own finite SSH fixture exited', 20_000);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}

test('actual exec CLI stop while signed bundle recovery is pending exits without a command launch', async () => {
  const home = tempDir('owenloop-exec-recovery-stop-');
  const marker = join(home, 'command-ran');
  const sourceDir = writeBundleSource({ name: 'stopped-exec', workflow: `name: stopped-exec
steps:
  - name: builder
    produces: [out]
    terminal: true
    executor: command
    command: 'echo unsafe-late-launch > "${marker}"'
` });
  const signed = await installSignedBundleFixture({ sourceDir, root: join(home, 'remote-publication'), home });
  assert.equal(signed.source.kind, 'file');
  const publication = readFileSync(`${signed.source.path}.dsse`);
  const key = join(home, 'tls.key');const cert = join(home, 'tls.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  let entered!: () => void;const pending = new Promise<void>(r => { entered = r; });
  let resume!: () => void;const blocked = new Promise<void>(r => { resume = r; });
  const seen: string[] = [];
  const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    seen.push(req.url!);assert.equal(req.headers.authorization, 'Bearer exec-stop-local-test');
    for await (const _chunk of req) { /* drain the ordinary request body */ }
    if (req.url === `/api/bundles/${signed.packed.digest}`) {
      entered();await blocked;res.writeHead(200, { 'content-type': 'application/octet-stream' });res.end(signed.packed.bytes);
    } else if (req.url === `/api/publications/${signed.packed.digest}`) {
      res.writeHead(200, { 'x-owenloop-publication-state': 'signed' });res.end(publication);
    } else if (req.url?.startsWith('/api/origins/')) { res.writeHead(404);res.end(); }
    else if (req.url === '/api/get_order') res.end(JSON.stringify(storeCommandOrder(signed.packed.digest, 'ignored remote command')));
    else res.end(JSON.stringify({ text: '' }));
  });
  await new Promise<void>(r => server.listen(0, 'localhost', r));
  const address = server.address();assert.ok(address && typeof address !== 'string');
  const child = spawn(process.execPath, [join(import.meta.dirname, '../../../bin/owenloop.mjs'), 'work', 'exec',
    'wf1/run1', '--origin', `https://localhost:${address.port}`, '--heartbeat-interval', '25'], {
    cwd: home,env: { ...process.env, ...signed.env, OWENLOOP_TOKEN: 'exec-stop-local-test',
      OWENLOOP_CONFIG_DIR: '', OWENLOOP_SESSION: '', OWENLOOP_DEF_POLICY: 'enforce', NODE_EXTRA_CA_CERTS: cert },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';child.stderr!.on('data', data => { stderr += String(data); });child.stdout!.resume();
  const exited = new Promise<number | null>(r => child.once('exit', r));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pending, exited.then(code => { throw new Error(`CLI exited before recovery: ${code}: ${stderr}`); })]);
    child.kill('SIGTERM');
    const outcome = await Promise.race([exited, new Promise<'pending'>(r => { timer = setTimeout(() => r('pending'), 20_000); })]);
    assert.equal(outcome, 1, `CLI must exit while resolver remains blocked: ${stderr}`);
    assert.equal(existsSync(marker), false);
    assert.equal(seen.filter(path => path === '/api/release').length, 1);
    assert.equal(seen.some(path => ['/api/submit', '/api/ask', '/api/reject'].includes(path)), false);
  } finally {
    clearTimeout(timer);resume();await exited;
    await new Promise<void>(r => server.close(() => r()));
  }
});

for (const ending of ['stop', 'lease loss', 'healthy'] as const) {
  test(`e2e: ${ending} during payload reject ACK preserves reject-first failure escalation boundary`, async () => {
    const reqs: HubReq[] = [];let revoked = false;let rejectAck!: () => void;
    const server = createServer((req, res) => {
      let raw = '';req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
      req.on('end', () => {
	const verb = (req.url ?? '').replace(/^\/api\//, '');
	reqs.push({ verb, auth: req.headers.authorization, body: JSON.parse(raw) as Record<string, unknown> });
	res.setHeader('content-type', 'application/json');
	if (verb === 'get_order') res.end(JSON.stringify(commandOrder('local fixture')));
	else if (verb === 'reject') rejectAck = () => res.end(JSON.stringify({ text: 'rejected non-consumed input', ok: true, closed: false }));
	else if (verb === 'heartbeat' && revoked) { res.statusCode = 403;res.end(JSON.stringify({ error: 'claim revoked' })); }
	else if (verb === 'ask') res.end(JSON.stringify({ text: '', ok: true, closed: true }));
	else res.end(JSON.stringify({ text: '' }));
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const loop = loopAgainst(`http://127.0.0.1:${port}`,
      `printf '%s' '{"reject":{"path":"input","text":"invalid upstream"}}' > "$OWENLOOP_PAYLOAD_FILE"; exit 1`);
    const running = loop.run();
    try {
      await until(() => rejectAck !== undefined, 'pending reject ACK');
      assert.equal(of(reqs, 'ask').length, 0);
      if (ending === 'stop') { loop.stop('signal');await until(() => of(reqs, 'release').length === 1, 'final release'); }
      else if (ending === 'lease loss') {
	revoked = true;const beats = of(reqs, 'heartbeat').length;
	await until(() => of(reqs, 'heartbeat').length > beats, 'revoked heartbeat');await realSleep(20);
      }
      rejectAck();
      const outcome = await running;
      assert.deepEqual({ outcome, rejects: of(reqs, 'reject').length, asks: of(reqs, 'ask').length, submits: of(reqs, 'submit').length },
	{ outcome: ending === 'stop' ? 'killed' : ending === 'lease loss' ? 'ownership-error' : 'command-failed',
	  rejects: 1, asks: ending === 'healthy' ? 1 : 0, submits: 0 });
      for (const r of reqs) assert.equal(r.auth, 'Bearer tok-e2e');
      if (ending === 'healthy') assert.ok(reqs.findIndex(r => r.verb === 'reject') < reqs.findIndex(r => r.verb === 'ask'));
    } finally { rejectAck?.();loop.stop('test cleanup');await running;server.closeAllConnections();server.close(); }
  });
}
