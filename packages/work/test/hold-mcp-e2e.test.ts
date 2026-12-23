/**
 * REAL-child e2e for `owenloop work hold --mcp` (plan test 4): spawns the actual
 * `bin/owenloop.mjs` over real stdio against a `node:http` mock hub and drills
 * the born-bound work-holder on the wire — heartbeats from birth, get_order,
 * the closing submit whose response frame must NOT race process exit (reviewer
 * error 1), post-terminal fast-fails with no hub traffic (reviewer error 2),
 * the SIGTERM-pre-submit final breath, and the --mcp/--ignore-stdin usage
 * error.
 *
 * `pretest` builds `dist/`, so the bin shim resolves for the children.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { createHash } from 'node:crypto';
import { PrincipalKeyManager } from '../../../src/crypto/keys.ts';
import { finalizeDefs, loadDefFile } from '../../../src/defs.ts';
import { defInstructionDigest } from '../../../src/order-resolver.ts';
import { packBundle } from '../../../src/bundle/index.ts';
import { installSignedBundleFixture, writeBundleSource } from '../../../test/helpers/store-fixture.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { callTool, handshake, spawnMcp, startMockHub, until, type HubReq, type McpChild } from './helpers/mcp-stdio-client.ts';
import { installHolderDefinition, makeHolderStoreWritable } from './helpers/holder-definition.ts';

const TOKEN = 'tok-e2e';

let configDir: string;
beforeEach(async () => {
  // Isolate settings: a temp HOME means the child sees NO settings
  // file — origin comes only from --origin, token only from OWENLOOP_TOKEN.
  configDir = mkdtempSync(join(tmpdir(), 'owenloop-hold-e2e-'));
  ORDER_PACKET.defDigest = await installHolderDefinition(configDir);
});
afterEach(() => {
  makeHolderStoreWritable(configDir);
  rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function childEnv(): Record<string, string | undefined> {
  return { OWENLOOP_TOKEN: TOKEN, HOME: configDir, OWENLOOP_CONFIG_DIR: undefined, OWENLOOP_SESSION: '',
    OWENLOOP_INSTRUCTION_CWD: join(configDir, 'untrusted-ambient-location') };
}

function of(reqs: HubReq[], verb: string): HubReq[] {
  return reqs.filter((r) => r.verb === verb);
}

const ORDER_PACKET = {
  run: 'run1',
  workflow: 'wf1',
  step: 'builder',
  key: '',
  defDigest: '',
  inputs: [],
  outputs: ['pr'],
  prompt: 'do the thing',
  consumes: {},
  owes: [],
};

/** Canned hub: healthy lease, green closing submit. */
function hubScript(verb: string): unknown {
  switch (verb) {
    case 'get_order':
      return { text: 'here', workflow: 'wf1', run: 'run1', order: ORDER_PACKET, lease: { claimed: true } };
    case 'heartbeat':
      return { text: 'hb' };
    case 'release':
      return { text: 'released', released: true };
    case 'submit':
      return { text: 'ok', outcome: 'green', closed: true };
    default:
      return { text: '' };
  }
}

function spawnHold(origin: string, extra: string[] = [], cwd?: string): McpChild {
  return spawnMcp(
    ['hold', '--order', 'wf1/run1', '--origin', origin, '--heartbeat-interval', '25', '--mcp', ...extra],
    childEnv(),
    cwd,
  );
}

test('hold --mcp full lifecycle on the wire: heartbeats from birth, closing submit answers, then fast-fails until stdin EOF (reviewer errors 1+2)', async () => {
  const { origin, reqs, server } = await startMockHub(hubScript);
  const mcp = spawnHold(origin);
  try {
    const init = await handshake(mcp);
    assert.equal(init.result.serverInfo.name, 'owenloop-hold');

    const list = await mcp.request('tools/list');
    const names = (list.result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    assert.deepEqual(names, ['ask', 'get_order', 'put_file_artifact', 'reject', 'submit']);

    // Heartbeats from BIRTH: the lease loop runs under the mount with zero
    // tool calls issued — first contact plus renewals appear on the wire.
    await until(() => of(reqs, 'heartbeat').length >= 2, 'heartbeats from birth');
    assert.ok(of(reqs, 'get_order').length >= 1, 'the loop made first contact');
    assert.equal(reqs[0]!.auth, `Bearer ${TOKEN}`, 'the token rode as a Bearer header');

    // The tool live-fetches the packet for the BOUND run — no ids from the model.
    const got = await callTool(mcp, 'get_order');
    assert.equal(got.isError, false);
    assert.equal(got.body.workflow, 'wf1');
    assert.equal(got.body.order.step, 'builder');
    assert.equal(got.body.order.prompt, undefined, 'hub prompt text is not locally verified');
    assert.match(mcp.stderr(), /defPolicy=warn allows agent execution/, 'unsigned local definition retains the default warning policy');

    // THE error-1 regression: the closing submit terminates the lease loop, but
    // its own response frame must still arrive intact — the process may not
    // exit until the transport (stdin) ends.
    const sub = await callTool(mcp, 'submit', { path: 'pr', value: { url: 'x' }, done: true });
    assert.equal(sub.isError, false, `closing submit answered normally, got: ${JSON.stringify(sub.body)}`);
    assert.equal(sub.body.outcome, 'green');
    assert.equal(sub.body.closed, true);

    // THE error-2 regression, on the wire: once the hold is terminal, both
    // tools fast-fail with isError and make NO hub call. The loop settles a
    // beat after the submit, so poll to the guard first.
    await until(
      () => of(reqs, 'submit').length === 1,
      'exactly one submit on the wire',
    );
    let guard = await callTool(mcp, 'get_order');
    while (!guard.isError) guard = await callTool(mcp, 'get_order');
    assert.match(guard.body.error, /no longer held/);

    const before = reqs.length;
    const g = await callTool(mcp, 'get_order');
    assert.equal(g.isError, true);
    assert.match(g.body.error, /no longer held/);
    const s = await callTool(mcp, 'submit', { path: 'pr', value: 2 });
    assert.equal(s.isError, true);
    assert.match(s.body.error, /no longer held/);
    assert.equal(reqs.length, before, 'terminal fast-fails made no hub calls');
    assert.equal(of(reqs, 'release').length, 0, 'a closed run is not released — the claim is already gone');

    // Transport EOF is the exit condition; the completed hold exits 0.
    mcp.endStdin();
    assert.equal(await mcp.exited, 0, `exit 0, stderr:\n${mcp.stderr()}`);
  } finally {
    mcp.child.kill('SIGKILL');
    server.close();
  }
});

test('standalone hold --mcp refuses a model order when its local definition is absent', async () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'owenloop-hold-empty-home-'));
  const { origin, server } = await startMockHub(hubScript);
  const mcp = spawnMcp(
    ['hold', '--order', 'wf1/run1', '--origin', origin, '--mcp'],
    { OWENLOOP_TOKEN: TOKEN, HOME: emptyHome, OWENLOOP_CONFIG_DIR: undefined },
    emptyHome,
  );
  try {
    await handshake(mcp);
    const shown = await callTool(mcp, 'get_order');
    assert.equal(shown.isError, true);
    assert.match(shown.body.error, /model order refusal: local definition unavailable/);
    assert.doesNotMatch(JSON.stringify(shown.body), /"path":"pr"/);
    mcp.endStdin();
    await mcp.exited;
  } finally {
    mcp.child.kill('SIGKILL');
    server.close();
    rmSync(emptyHome, { recursive: true, force: true });
  }
});

test('hold --mcp restricted selector registers exactly get_order and submit on tools/list', async () => {
  const { origin, server } = await startMockHub(hubScript);
  const mcp = spawnHold(origin, ['--mcp-tools=get_order,submit']);
  try {
    await handshake(mcp);
    const list = await mcp.request('tools/list');
    const names = (list.result.tools as Array<{ name: string }>).map((tool) => tool.name).sort();
    assert.deepEqual(names, ['get_order', 'submit']);

    mcp.endStdin();
    assert.equal(await mcp.exited, 0, `exit 0, stderr:\n${mcp.stderr()}`);
  } finally {
    mcp.child.kill('SIGKILL');
    server.close();
  }
});

test('hold --mcp submits a large parsed valueFile from its cwd without echoing payload bytes through MCP', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'owenloop-hold-mcp-run-'));
  const payload = 'p'.repeat(1024 * 1024);
  writeFileSync(join(workdir, 'artifact.json'), JSON.stringify({ kind: 'large-artifact', payload }), 'utf8');
  const { origin, reqs, server } = await startMockHub(hubScript);
  const mcp = spawnHold(origin, [], workdir);
  try {
    await handshake(mcp);
    const sub = await callTool(mcp, 'submit', { path: 'pr', valueFile: 'artifact.json', done: true });
    assert.equal(sub.isError, false, 'file submit answered normally: ' + JSON.stringify(sub.body));
    assert.equal(sub.body.outcome, 'green');
    assert.equal(JSON.stringify(sub.frame).includes(payload), false, 'the MCP response does not duplicate the file payload');

    await until(() => of(reqs, 'submit').length === 1, 'file-form submit on the wire');
    const body = of(reqs, 'submit')[0]!.body;
    assert.deepEqual(body?.['value'], { kind: 'large-artifact', payload });
    assert.equal('valueFile' in (body ?? {}), false, 'the hub receives the unchanged submit request shape');

    mcp.endStdin();
    assert.equal(await mcp.exited, 0, 'exit 0, stderr:\n' + mcp.stderr());
  } finally {
    mcp.child.kill('SIGKILL');
    server.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test('hold --mcp refuses an existing valueFile outside its cwd without submitting', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'owenloop-hold-mcp-run-'));
  const outside = join(tmpdir(), 'owenloop-hold-mcp-outside-' + Date.now() + '.json');
  writeFileSync(outside, JSON.stringify({ private: true }), 'utf8');
  const { origin, reqs, server } = await startMockHub(hubScript);
  const mcp = spawnHold(origin, [], workdir);
  try {
    await handshake(mcp);
    const sub = await callTool(mcp, 'submit', { path: 'pr', valueFile: outside, done: true });
    assert.equal(sub.isError, true);
    assert.match(sub.body.error, /submit-value-file-outside-workdir/);
    assert.equal(of(reqs, 'submit').length, 0);

    mcp.endStdin();
    assert.equal(await mcp.exited, 0, 'exit 0, stderr:\n' + mcp.stderr());
  } finally {
    mcp.child.kill('SIGKILL');
    server.close();
    rmSync(workdir, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});

test('hold --mcp on SIGTERM before any submit: releases on the wire, never submits, exits 0 at stdin EOF', async () => {
  const { origin, reqs, server } = await startMockHub(hubScript);
  const mcp = spawnHold(origin);
  try {
    await handshake(mcp);
    await until(() => of(reqs, 'heartbeat').length >= 1, 'first heartbeat');

    mcp.child.kill('SIGTERM');
    // The final breath: a targeted release rides the wire so the order
    // re-offers immediately instead of stranding until lease expiry.
    await until(() => of(reqs, 'release').length >= 1, 'release after SIGTERM');
    assert.deepEqual(of(reqs, 'release')[0]!.body, { workflow: 'wf1', run: 'run1', reason: 'signal' });
    assert.equal(of(reqs, 'submit').length, 0, 'nothing was submitted');

    // The signal stops the LOOP, not the transport: the server keeps serving
    // fast-fails until the parent closes the pipe.
    const g = await callTool(mcp, 'get_order');
    assert.equal(g.isError, true);
    assert.match(g.body.error, /no longer held/);

    mcp.endStdin();
    assert.equal(await mcp.exited, 0, `released outcome exits 0, stderr:\n${mcp.stderr()}`);
  } finally {
    mcp.child.kill('SIGKILL');
    server.close();
  }
});

test('hold --mcp --ignore-stdin is a usage error (exit 2) — stdin IS the transport', async () => {
  const mcp = spawnMcp(['hold', '--order', 'wf1/run1', '--mcp', '--ignore-stdin'], childEnv());
  try {
    assert.equal(await mcp.exited, 2);
    assert.match(mcp.stderr(), /mutually exclusive/);
  } finally {
    mcp.child.kill('SIGKILL');
  }
});

// Local signed test publication and loopback TLS only. This verifies the normal
// production role wiring; it is not hosted Delivery acceptance evidence.
for (const mode of ['absent', 'supplied', 'workdir', 'child', 'feedback', 'routing', 'overlap', 'cancelled', 'signing-cancelled', 'signing-eof', 'signing-sibling', 'signing-healthy', 'submit-private-initial-cancelled', 'submit-private-initial-eof', 'submit-private-final-cancelled', 'submit-private-final-eof', 'submit-private-final-sibling', 'submit-ack-cancelled', 'witness-get-eof', 'witness-get-cancelled', 'witness-submit-eof', 'witness-submit-cancelled', 'witness-reject-eof', 'witness-ask-eof', 'witness-file-eof', 'witness-get-body-eof', 'witness-get-deadline', 'witness-get-sibling', 'lease-stalled-first-contact', 'lease-stalled-heartbeat', 'file-redirect-307', 'file-redirect-308', 'file-redirect-healthy', 'file-redirect-outside', 'file-ack-empty', 'file-ack-key', 'file-ack-hash', 'file-ack-size', 'file-ack-content-type', 'file-ack-filename', 'file-race-leaf', 'file-race-ancestor'] as const) {
test(`normal hold --mcp independently verifies ${mode} input witnesses over HTTPS`, async () => {
  const supplied = mode === 'supplied';
  const workdirInput = mode === 'workdir';
  const feedback = mode === 'feedback';
  const routing = mode === 'routing';
  const emptyInputs = feedback || routing;
  const canonicalWorkflow = mode === 'child' ? 'wf_child' : 'wf1';
  const sourceDir = writeBundleSource({ name: 'optional-holder', workflow: `name: optional-holder
inputs:
${emptyInputs ? '  []' : workdirInput ? `  - name: config
    seedOwed: true` : `
  - name: proposal
    seedOwed: true
  - name: optional
    seedOwed: ${supplied}`}
steps:
  - name: planner
    consumes: ${emptyInputs ? '[]' : workdirInput ? '[]\n    workdirFrom: config.path' : '[proposal, optional]'}
    produces: [plan]
    terminal: true
    body: "Produce plan."
` });
  let server: ReturnType<typeof createServer> | undefined;
  let mcp: McpChild | undefined;
  let uploadTarget: ReturnType<typeof createServer> | undefined;
  const fileCase = mode.startsWith('file-redirect-') || mode.startsWith('file-ack-') || mode.startsWith('file-race-');
  const uploadBytes = Buffer.from('own isolated TEST upload\n');
  const uploadHash = createHash('sha256').update(uploadBytes).digest('hex');
  const pointer = { __file: `orgs/TEST/artifacts/wf1/files/${uploadHash}`, hash: uploadHash,
    size: uploadBytes.byteLength, contentType: 'text/plain', filename: 'own-artifact.txt' };
  const outsideFile = `${configDir}-outside.txt`;
  const outsideDir = `${configDir}-outside-dir`;
  const outsideBytes = Buffer.from('own OUTSIDE TEST marker\n');
  let outsideUploads = 0;
  let uploadRequests = 0;
  let targetRequests = 0;
  let targetBytes = 0;
  let targetFilename: string | string[] | undefined;
  try {
    const installed = await installSignedBundleFixture({ sourceDir,
      root: join(configDir, '.owenloop', 'workflows'), home: configDir });
    const loaded = loadDefFile(join(installed.result.objectPath, 'workflow.yaml'));
    const definition = finalizeDefs(new Map([[loaded.name, loaded]])).get(loaded.name)!;
    const key = join(configDir, 'tls.key');
    const cert = join(configDir, 'tls.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert],
    { stdio: 'ignore' });
    const consumes: Record<string, unknown> = workdirInput || emptyInputs ? {}
      : { proposal: 'a local test proposal', ...(supplied ? { optional: 'supplied required input' } : {}) };
    const packet = { workflow: canonicalWorkflow, run: 'run1', step: 'planner', key: '',
      defDigest: defInstructionDigest(definition), inputs: workdirInput || emptyInputs ? [] : ['proposal', 'optional'], outputs: ['plan'],
      consumes,
      consumedFingerprint: workdirInput || emptyInputs ? {} : { proposal: 1, optional: 1 },
      ...(workdirInput ? { workdir: configDir } : {}),
      // Synthetic unsupported sidecar; no native routing authority is claimed.
      ...(routing ? { routing: {} } : {}),
      owes: [{
        path: 'plan',
        version: 1,
        reasons: feedback ? [{ at: 100, action: 'reject', kind: 'judgment', by: 'reviewer', text: 'add edge-case coverage' }] : [],
        judgmentRejects: feedback ? 1 : 0,
        schemaRejects: 0,
      }] };
    const seen: string[] = [];
    let witnessAvailable = true;
    let witnessWorkflow = canonicalWorkflow;
    let workdirVersion = 1;
    let privateReads = 0;
    let privateTransportClosed = false;
    let privateReadEntered!: () => void;
    let releasePrivateRead!: () => void;
    const privatePaused = new Promise<void>(resolve => { privateReadEntered = resolve; });
    const privateResume = new Promise<void>(resolve => { releasePrivateRead = resolve; });
    let witnessTransportClosed = false;
    let witnessReads = 0;
    let pauseNextWitness = false;
    let firstWitnessEntered!: () => void;
    let releaseFirstWitness!: () => void;
    const firstWitnessPaused = new Promise<void>(resolve => { firstWitnessEntered = resolve; });
    const firstWitnessResume = new Promise<void>(resolve => { releaseFirstWitness = resolve; });
    if (fileCase) {
      uploadTarget = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
	targetRequests++;
	targetFilename = req.headers['x-file-name'];
	for await (const chunk of req) targetBytes += (chunk as Buffer).byteLength;
	res.writeHead(200, { 'content-type': 'application/json' });
	res.end(JSON.stringify({ text: 'stored own TEST fixture', ...pointer }));
      });
      await new Promise<void>(resolve => uploadTarget!.listen(0, 'localhost', resolve));
    }
    server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      seen.push(req.url!);
      assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (fileCase && req.url === '/api/file-artifacts?workflow=wf1') {
	uploadRequests++;
	const received = Buffer.concat(chunks);
	if (mode.startsWith('file-race-')) {
	  if (received.equals(outsideBytes)) outsideUploads++;
	  else assert.deepEqual(received, uploadBytes);
	  const hash = createHash('sha256').update(received).digest('hex');
	  res.writeHead(200, { 'content-type': 'application/json' });
	  res.end(JSON.stringify({ ...pointer, __file: `orgs/TEST/artifacts/wf1/files/${hash}`, hash, size: received.byteLength }));return;
	}
	assert.deepEqual(received, uploadBytes);
	assert.equal(req.headers['content-type'], 'text/plain');
	assert.equal(req.headers['x-file-name'], 'own-artifact.txt');
	if (mode === 'file-redirect-307' || mode === 'file-redirect-308') {
	  const address = uploadTarget!.address();assert.ok(address && typeof address !== 'string');
	  res.writeHead(mode.endsWith('307') ? 307 : 308, { location: `https://localhost:${address.port}/substitute` });
	  res.end();return;
	}
	const ack: Record<string, unknown> = { text: 'stored own TEST fixture', ...pointer };
	if (mode === 'file-ack-empty') for (const field of Object.keys(ack)) delete ack[field];
	if (mode === 'file-ack-key') ack.__file = true;
	if (mode === 'file-ack-hash') ack.hash = '0'.repeat(64);
	if (mode === 'file-ack-size') ack.size = uploadBytes.byteLength + 1;
	if (mode === 'file-ack-content-type') ack.contentType = 'application/octet-stream';
	if (mode === 'file-ack-filename') ack.filename = 'another-file.txt';
	res.writeHead(200, { 'content-type': 'application/json' });res.end(JSON.stringify(ack));return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.workflow, 'wf1');
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      if (req.url === '/api/reference_order/v2') {
	assert.deepEqual(body, { workflow: 'wf1', run: 'run1' });
	if (routing) {
	  res.end(JSON.stringify({ protocol: 'trusted-reference-read-v2', state: 'routing-unsupported', workflow: 'wf1', run: 'run1' }));
	  return;
	}
	const availableAtRead = witnessAvailable;
	if (mode.startsWith('witness-') && ++witnessReads === 1) {
	  res.once('close', () => { if (!res.writableEnded) witnessTransportClosed = true; });
	  if (mode === 'witness-get-body-eof') res.flushHeaders();
	  firstWitnessEntered();await firstWitnessResume;
	}
	if (((mode === 'overlap' || mode === 'cancelled') && ++witnessReads === 1) || pauseNextWitness) {
	  pauseNextWitness = false;
	  firstWitnessEntered();
	  await firstWitnessResume;
	}
	res.end(JSON.stringify(availableAtRead ? {
	  protocol: 'trusted-reference-read-v2', state: 'available', workflow: witnessWorkflow, run: 'run1',
	  order: { ...packet, workflow: witnessWorkflow }, inputs: workdirInput || emptyInputs ? [] : [
	    { path: 'proposal', version: 1, present: true, value: packet.consumes.proposal },
	    { path: 'optional', version: 1, present: supplied,
	      ...(supplied ? { value: packet.consumes.optional } : {}) },
	  ], ...(workdirInput ? { workdirInput: { stem: 'config', version: workdirVersion, value: { path: configDir } } } : {}),
	  lease: { claimed: true },
	} : { protocol: 'trusted-reference-read-v2', state: 'unavailable', workflow: 'wf1', run: 'run1' }));
      } else if (req.url === '/api/heartbeat' && mode === 'lease-stalled-heartbeat') {
	res.once('close', () => { if (!res.writableEnded) privateTransportClosed = true; });
	privateReadEntered();await privateResume;
	res.end(JSON.stringify({ text: '' }));
      } else if (req.url === '/api/get_order') {
	privateReads++;
	if ((mode === 'lease-stalled-first-contact' && privateReads === 1)
	  || (mode.startsWith('submit-private-initial-') && privateReads === 2)
	  || (mode.startsWith('submit-private-final-') && privateReads === 3)) {
	  res.once('close', () => { if (!res.writableEnded) privateTransportClosed = true; });
	  privateReadEntered();
	  await privateResume;
	}
	res.end(JSON.stringify({ text: '', workflow: canonicalWorkflow, run: 'run1', order: packet, lease: { claimed: true } }));
      } else if (req.url === '/api/submit') {
	assert.equal(typeof body.proof, 'string');
	if (mode === 'submit-ack-cancelled') {
	  res.once('close', () => { if (!res.writableEnded) privateTransportClosed = true; });
	  privateReadEntered();await privateResume;
	}
	res.end(JSON.stringify({ text: '', outcome: 'green', closed: true }));
      } else if (req.url === '/api/release') res.end(JSON.stringify({ text: '', released: true }));
      else res.end(JSON.stringify({ text: '' }));
    });
    await new Promise<void>(resolve => server!.listen(0, 'localhost', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `https://localhost:${address.port}`;
    const delayedSigning = mode === 'signing-cancelled' || mode === 'signing-eof' || mode === 'signing-sibling';
    const submitting = delayedSigning || mode.startsWith('submit-private-') || mode === 'submit-ack-cancelled' || mode.startsWith('witness-submit-') || mode === 'signing-healthy';
    const signingStarted = join(configDir, 'signing-started');
    const signingFinished = join(configDir, 'signing-finished');
    let signingEnv: Record<string, string> = {};
    if (submitting) {
      // Local TEST identity only; no hosted grant or authority is fabricated.
      await new PrincipalKeyManager({ env: { HOME: configDir, OWENLOOP_NO_KEYCHAIN: '1' } })
	.ensure({ origin, kind: 'machine', id: 'local-test-machine' });
    }
    if (delayedSigning) {
      const realSsh = execFileSync('which', ['ssh-keygen'], { encoding: 'utf8' }).trim();
      const shimDir = join(configDir, 'signing-bin');
      mkdirSync(shimDir);
      const shim = join(shimDir, 'ssh-keygen');
      // Delay only the real sign invocation, below its existing10sec timeout.
      // Key generation, public derivation, verification and the signature itself
      // still use the installed stock binary and the normal local TEST key.
      writeFileSync(shim, `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { renameSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const sign = args[0] === '-Y' && args[1] === 'sign';
function run() {
  const result = spawnSync(${JSON.stringify(realSsh)}, args, { stdio: 'inherit' });
  if (sign) writeFileSync(${JSON.stringify(signingFinished)}, 'finished');
  process.exit(result.status ?? 1);
}
if (sign) {
  const started = ${JSON.stringify(signingStarted)};
  const pending = started + '.' + process.pid;
  writeFileSync(pending, JSON.stringify({ pid: process.pid, keyPath: args[args.indexOf('-f') + 1] }));
  renameSync(pending, started);
  setTimeout(run, 4000);
} else run();
`);
      chmodSync(shim, 0o700);
      signingEnv = { PATH: `${shimDir}:${process.env.PATH ?? ''}` };
    }
    mcp = spawnMcp(['hold', '--order', 'wf1/run1', '--origin', origin,
      '--heartbeat-interval', '25', '--mcp',
      ...(submitting ? ['--mcp-tools=get_order,submit'] : [])],
    { ...childEnv(), ...installed.env, ...signingEnv, ...(submitting ? { OWENLOOP_NO_KEYCHAIN: '1' } : {}), NODE_EXTRA_CA_CERTS: cert }, (mode.startsWith('witness-') || fileCase) ? configDir : undefined);
    await handshake(mcp);
    if (fileCase) {
      const initial = await callTool(mcp, 'get_order');assert.equal(initial.isError, false, JSON.stringify(initial.body));
      assert.ok(seen.includes('/api/reference_order/v2'));
      if (mode.startsWith('file-race-')) {
	const ancestor = mode === 'file-race-ancestor';
	mkdirSync(outsideDir);writeFileSync(join(outsideDir, 'payload.txt'), outsideBytes);
	writeFileSync(outsideFile, outsideBytes);
	const slot = join(configDir, ancestor ? 'race-dir' : 'own-artifact.txt');
	const parked = `${slot}.parked`;
	const link = `${slot}.link`;
	if (ancestor) { mkdirSync(slot);writeFileSync(join(slot, 'payload.txt'), uploadBytes); }
	else writeFileSync(slot, uploadBytes);
	symlinkSync(ancestor ? outsideDir : outsideFile, link);
	const file = ancestor ? 'race-dir/payload.txt' : 'own-artifact.txt';
	assert.equal((await callTool(mcp, 'put_file_artifact', { file, contentType: 'text/plain', filename: 'own-artifact.txt' })).isError, false);
	let running = true;let linked = false;let swaps = 0;
	const yieldTurn = () => new Promise<void>(resolve => setImmediate(resolve));
	const churn = (async () => {
	  try {
	    while (running) {
	      renameSync(slot, parked);renameSync(link, slot);linked = true;
	      await yieldTurn();
	      renameSync(slot, link);renameSync(parked, slot);linked = false;swaps++;
	      await yieldTurn();
	    }
	  } finally { if (linked) { renameSync(slot, link);renameSync(parked, slot); } }
	})();
	let attempts = 0;let refusals = 0;const started = performance.now();
	try {
	  while (attempts < 2000 && performance.now() - started < 10000 && outsideUploads === 0) {
	    const result = await callTool(mcp, 'put_file_artifact', { file, contentType: 'text/plain', filename: 'own-artifact.txt' });
	    attempts++;if (result.isError) refusals++;
	  }
	} finally { running = false;await churn;rmSync(link, { force: true }); }
	console.log(JSON.stringify({ fileRace: { mode, attempts, refusals, swaps, outsideUploads, uploadRequests } }));
	assert.equal(outsideUploads, 0, 'outside TEST bytes must never reach configured upload origin');
	assert.equal((await callTool(mcp, 'put_file_artifact', { file, contentType: 'text/plain', filename: 'own-artifact.txt' })).isError, false, 'stable owned file recovers after swaps stop');
	assert.equal((await callTool(mcp, 'get_order')).isError, false);
	mcp.endStdin();assert.equal(await mcp.exited, 0);return;
      }
      writeFileSync(join(configDir, 'own-artifact.txt'), uploadBytes);
      if (mode === 'file-redirect-outside') writeFileSync(outsideFile, 'own outside-boundary TEST file');
      const result = await callTool(mcp, 'put_file_artifact', {
	file: mode === 'file-redirect-outside' ? outsideFile : 'own-artifact.txt',
	contentType: 'text/plain', filename: 'own-artifact.txt',
      });
      if (mode === 'file-redirect-healthy') {
	assert.equal(result.isError, false, JSON.stringify(result.body));
	assert.deepEqual(result.body.pointer, pointer, 'preserve real Service string-key pointer metadata');
      } else {
	assert.equal(result.isError, true, 'malformed or redirected upload must not report success: ' + JSON.stringify(result.body));
	assert.equal(result.body.pointer, undefined, 'no phantom artifact pointer');
      }
      assert.equal(uploadRequests, mode === 'file-redirect-outside' ? 0 : 1, 'no automatic retry');
      assert.equal(targetRequests, 0);assert.equal(targetBytes, 0);assert.equal(targetFilename, undefined);
      assert.equal((await callTool(mcp, 'get_order')).isError, false, 'healthy read sibling remains usable');
      assert.equal(seen.some(path => ['/api/submit', '/api/submit/conditional-v1', '/api/ask', '/api/reject'].includes(path)), false);
      mcp.endStdin();assert.equal(await mcp.exited, 0, mcp.stderr());
      assert.equal(seen.filter(path => path === '/api/release').length, 1, 'upload does not close the held lease');
      return;
    }
    if (mode.startsWith('witness-')) {
      writeFileSync(join(configDir, 'output.txt'), 'local test artifact');
      const name = mode.startsWith('witness-submit-') ? 'submit'
	: mode.startsWith('witness-reject-') ? 'reject' : mode.startsWith('witness-ask-') ? 'ask'
	: mode.startsWith('witness-file-') ? 'put_file_artifact' : 'get_order';
      const args = name === 'submit' ? { path: 'plan', value: { n: 1 } }
	: name === 'reject' ? { path: 'proposal', text: 'local test reason' }
	: name === 'ask' ? { path: 'plan', question: 'local test question' }
	: name === 'put_file_artifact' ? { file: 'output.txt' } : {};
      if (mode === 'witness-get-deadline') {
	const pending = callTool(mcp, name, args);
	await firstWitnessPaused;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
	  const result = await Promise.race([pending, new Promise<'pending'>(resolve => {
	    timer = setTimeout(() => resolve('pending'), 20_000);
	  })]);
	  assert.notEqual(result, 'pending', 'existing5sec witness deadline stays active');
	  if (result !== 'pending') {
	    assert.equal(result.isError, true);
	    assert.match(JSON.stringify(result.body), /reference-v2-unavailable|claim-observation-expired|reference-read-unavailable/);
	  }
	  await until(() => witnessTransportClosed, 'deadline closes independent HTTPS', 20_000);
	} finally { clearTimeout(timer);releaseFirstWitness();await pending; }
	assert.equal((await callTool(mcp, 'get_order')).isError, false);
	mcp.endStdin();assert.equal(await mcp.exited, 0);
	return;
      }
      const id = mcp.fireRequest('tools/call', { name, arguments: args });
      await firstWitnessPaused;
      if (mode.endsWith('cancelled') || mode.endsWith('sibling')) mcp.notify('notifications/cancelled', { requestId: id });
      if (mode.endsWith('sibling')) {
	await mcp.request('ping');
	await until(() => witnessTransportClosed, 'cancel only this independent witness read', 20_000);
	assert.equal((await callTool(mcp, 'get_order')).isError, false, 'healthy concurrent witness read survives cancellation');
	releaseFirstWitness();
	assert.equal((await callTool(mcp, 'get_order')).isError, false, 'late cancelled response cannot poison fresh admission');
      }
      mcp.endStdin();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
	const outcome = await Promise.race([mcp.exited, new Promise<'pending'>(resolve => {
	  timer = setTimeout(() => resolve('pending'), 4_000);
	})]);
	assert.equal(outcome, 0, 'EOF must cancel the independent witness before its existing5sec deadline');
	await until(() => witnessTransportClosed, 'independent HTTPS request closes on cancellation', 20_000);
	const replies = mcp.frames.filter(frame => frame.id === id);
	assert.equal(replies.length, mode.endsWith('cancelled') || mode.endsWith('sibling') ? 0 : 1);
	if (mode.endsWith('eof')) assert.match(JSON.stringify(replies[0]), /call-cancelled/);
	assert.equal(seen.some(path => ['/api/submit', '/api/submit/conditional-v1', '/api/reject', '/api/ask', '/api/file-artifacts'].includes(path)), false);
      } finally { clearTimeout(timer);releaseFirstWitness();await mcp.exited; }
      return;
    }
    if (mode === 'submit-ack-cancelled') {
      const id = mcp.fireRequest('tools/call', { name: 'submit', arguments: { path: 'plan', value: { n: 1 } } });
      await privatePaused;
      mcp.notify('notifications/cancelled', { requestId: id });
      await mcp.request('ping');
      assert.equal(privateTransportClosed, false, 'client cancel cannot abort an already-sent write ACK');
      releasePrivateRead();mcp.endStdin();
      assert.equal(await mcp.exited, 0);
      assert.equal(mcp.frames.some(frame => frame.id === id), false);
      assert.equal(seen.filter(path => path === '/api/submit').length, 1);
      assert.equal(seen.includes('/api/release'), false, 'closing ACK is consumed without releasing the closed claim');
      return;
    }
    if (mode.startsWith('submit-private-')) {
      const id = mcp.fireRequest('tools/call', { name: 'submit', arguments: { path: 'plan', value: { n: 1 } } });
      await privatePaused;
      if (mode.endsWith('cancelled') || mode.endsWith('sibling')) mcp.notify('notifications/cancelled', { requestId: id });
      if (mode.endsWith('sibling')) {
	await mcp.request('ping');
	await until(() => privateTransportClosed, 'per-call cancel closes only its own private read', 20_000);
	assert.equal((await callTool(mcp, 'get_order')).isError, false);
	releasePrivateRead();
	assert.equal((await callTool(mcp, 'get_order')).isError, false, 'late private completion cannot poison a sibling observation');
      }
      mcp.endStdin();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
	const outcome = await Promise.race([mcp.exited, new Promise<'pending'>(resolve => {
	  timer = setTimeout(() => resolve('pending'), 20_000);
	})]);
	assert.equal(outcome, 0, 'EOF exits while the ordinary submit private read is stalled');
	await until(() => privateTransportClosed, 'cancel/EOF aborts the private HTTPS read', 20_000);
	const replies = mcp.frames.filter(frame => frame.id === id);
	assert.equal(replies.length, mode.endsWith('cancelled') || mode.endsWith('sibling') ? 0 : 1);
	if (mode.endsWith('eof')) assert.match(JSON.stringify(replies[0]), /call-cancelled/);
	assert.equal(seen.some(path => ['/api/submit', '/api/submit/conditional-v1'].includes(path)), false);
      } finally {
	clearTimeout(timer);releasePrivateRead();await mcp.exited;
      }
      return;
    }
    if (delayedSigning) {
      const id = mcp.fireRequest('tools/call', { name: 'submit', arguments: { path: 'plan', value: { n: 1 } } });
      await until(() => existsSync(signingStarted), 'normal CLI reached real machine-key signing');
      const signingProcess = JSON.parse(readFileSync(signingStarted, 'utf8')) as { pid: number; keyPath: string };
      if (mode === 'signing-cancelled' || mode === 'signing-sibling') mcp.notify('notifications/cancelled', { requestId: id });
      if (mode === 'signing-sibling') {
	await mcp.request('ping');
	await until(() => !existsSync(signingProcess.keyPath), 'cancelled request cleans its own key while transport stays open', 20_000);
	assert.equal((await callTool(mcp, 'get_order')).isError, false, 'per-call cancellation preserves a healthy sibling');
      }
      mcp.endStdin();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
	const exited = await Promise.race([mcp.exited, new Promise<'pending'>(resolve => {
	  timer = setTimeout(() => resolve('pending'), 3_500);
	})]);
	assert.equal(exited, 0, 'cancel/EOF must exit without awaiting the finite signing operation');
	assert.equal(existsSync(signingFinished), false, 'shutdown precedes the real delayed signer completion');
	assert.equal(existsSync(signingProcess.keyPath), false, 'normal key materialization cleanup finishes before CLI exit');
	const replies = mcp.frames.filter(frame => frame.id === id);
	assert.equal(replies.length, mode.endsWith('cancelled') || mode === 'signing-sibling' ? 0 : 1);
	if (mode.endsWith('signing-eof')) assert.match(JSON.stringify(replies[0]), /call-cancelled/);
	assert.equal(seen.includes('/api/submit/conditional-v1'), false);
	assert.equal(seen.includes('/api/submit'), false);
      } finally {
	clearTimeout(timer);
	await until(() => {
	  try { process.kill(signingProcess.pid, 0); return false; } catch { return true; }
	}, 'own finite SSH fixture stopped', 20_000);
      }
      return;
    }
    if (submitting) {
      const pending = callTool(mcp, 'submit', { path: 'plan', value: { n: 1 } });
      const accepted = await pending;
      assert.equal(accepted.isError, false, JSON.stringify(accepted.body));
      assert.equal(seen.filter(path => path === '/api/submit').length, 1);
      assert.equal(seen.some(path => ['/api/submit/conditional-v1', '/api/ask', '/api/reject', '/api/reference_order/v1'].includes(path)), false);
      mcp.endStdin();
      assert.equal(await mcp.exited, 0);
      return;
    }
    if (mode === 'lease-stalled-first-contact' || mode === 'lease-stalled-heartbeat') {
      await privatePaused;
      mcp.endStdin();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
	const outcome = await Promise.race([mcp.exited, new Promise<'pending'>(resolve => {
	  timer = setTimeout(() => resolve('pending'), 20_000);
	})]);
	assert.equal(outcome, 0, 'EOF exits while lease contact is stalled');
	await until(() => privateTransportClosed, 'EOF aborts lease HTTPS request', 20_000);
      } finally { clearTimeout(timer);releasePrivateRead();await mcp.exited; }
      assert.equal(seen.filter(path => path === '/api/get_order').length, 1);
      assert.equal(seen.filter(path => path === '/api/heartbeat').length, mode === 'lease-stalled-heartbeat' ? 1 : 0);
      assert.equal(seen.filter(path => path === '/api/release').length, mode === 'lease-stalled-heartbeat' ? 1 : 0);
      assert.equal(seen.some(path => ['/api/submit', '/api/ask', '/api/reject'].includes(path)), false);
      return;
    }
    if (mode === 'cancelled') {
      const requestId = mcp.fireRequest('tools/call', { name: 'ask',
	arguments: { path: 'plan', question: 'local cancellation boundary test' } });
      await firstWitnessPaused;
      mcp.notify('notifications/cancelled', { requestId });
      await mcp.request('ping'); // The notification has been processed before the witness resumes.
      releaseFirstWitness();
      mcp.endStdin();
      assert.equal(await mcp.exited, 0);
      assert.equal(mcp.frames.some(frame => frame.id === requestId), false, 'cancelled response stays suppressed');
      assert.equal(seen.includes('/api/ask'), false, 'cancelled request must not send a later consequence');
      assert.equal(seen.includes('/api/submit'), false);
      return;
    }
    if (mode === 'overlap') {
      const older = callTool(mcp, 'get_order');
      await firstWitnessPaused;
      witnessAvailable = false;
      const newer = await callTool(mcp, 'get_order');
      assert.equal(newer.isError, true);
      assert.match(newer.body.error, /service-unavailable/);
      releaseFirstWitness();
      const late = await older;
      assert.equal(late.isError, true, 'delayed old HTTPS response cannot undo newer refusal');
      assert.match(late.body.error, /superseded.*refusal/);
      assert.equal(seen.some(path => ['/api/submit', '/api/ask', '/api/reject'].includes(path)), false);
      mcp.endStdin();
      assert.equal(await mcp.exited, 0);
      return;
    }
    const viewed = await callTool(mcp, 'get_order');
    if (routing) {
      assert.equal(viewed.isError, true, 'normal zero-input holder must refuse unsupported routing');
      assert.match(viewed.body.error, /service-routing-unsupported/);
      for (const [name, args] of [['submit', { path: 'plan', value: {} }], ['ask', { path: 'plan', question: 'why' }], ['reject', { path: 'plan', text: 'retry' }]] as const) {
	assert.equal((await callTool(mcp, name, args)).isError, true);
      }
      assert.ok(seen.includes('/api/reference_order/v2'));
      assert.equal(seen.some(path => ['/api/submit', '/api/ask', '/api/reject'].includes(path)), false);
      mcp.endStdin();
      assert.equal(await mcp.exited, 0);
      return;
    }
    if (feedback) {
      assert.equal(viewed.isError, false, mcp.stderr());
      assert.equal(viewed.body.order.owes[0].judgmentRejects, 1);
      assert.deepEqual(viewed.body.order.owes[0].reasons, packet.owes[0]!.reasons);
      assert.ok(seen.includes('/api/reference_order/v2'));
      mcp.endStdin();
      assert.equal(await mcp.exited, 0);
      return;
    }
    assert.equal(viewed.isError, false, mcp.stderr());
    assert.equal(viewed.body.order.workflow, canonicalWorkflow);
    assert.deepEqual(viewed.body.order.consumes, packet.consumes);
    if (workdirInput) assert.deepEqual(viewed.body.order.inputWitnesses, []);
    else assert.equal(viewed.body.order.inputWitnesses.find((w: { path: string }) => w.path === 'optional').present, supplied);
    assert.ok(seen.includes('/api/reference_order/v2'), 'normal mode must use the independent service witness');
    if (mode === 'child') {
      witnessWorkflow = 'wf_changed';
      const moved = await callTool(mcp, 'get_order');
      assert.equal(moved.isError, true);
      const refusedWrite = await callTool(mcp, 'ask', { path: 'plan', question: 'changed child control' });
      assert.equal(refusedWrite.isError, true);
      assert.equal(seen.includes('/api/ask'), false);
      witnessWorkflow = canonicalWorkflow;
    }
    witnessAvailable = false;
    const rejected = workdirInput
      ? await callTool(mcp, 'ask', { path: 'plan', question: 'local boundary test' })
      : await callTool(mcp, 'reject', { path: 'proposal', text: 'local boundary test' });
    assert.equal(rejected.isError, true);
    assert.match(rejected.body.error, /service-unavailable/);
    assert.equal(seen.includes('/api/reject'), false);
    assert.equal(seen.includes('/api/ask'), false);
    mcp.endStdin();
    assert.equal(await mcp.exited, 0);
  } finally {
    if (mcp?.child.exitCode === null) { mcp.endStdin(); await mcp.exited; }
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    if (uploadTarget) await new Promise<void>((resolve, reject) => uploadTarget!.close(error => error ? reject(error) : resolve()));
    rmSync(outsideFile, { force: true });
    rmSync(outsideDir, { recursive: true, force: true });
    rmSync(sourceDir, { recursive: true, force: true });
  }
});
}

test('hold --mcp honors default warn defPolicy/artifactPolicy for unsigned multi-step workflows and recovers bundles from Hub', async () => {
  const sourceDir = writeBundleSource({
    name: 'zero-config-multistep',
    workflow: `name: zero-config-multistep
steps:
  - name: step1
    produces: [draft]
    body: "Draft."
  - name: step2
    consumes: [draft]
    produces: [final]
    terminal: true
    body: "Finalize."
`,
  });
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const packed = packBundle(sourceDir);
    const key = join(configDir, 'tls-zc.key');
    const cert = join(configDir, 'tls-zc.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert],
    { stdio: 'ignore' });
    const packet = {
      workflow: 'wf1',
      run: 'run1',
      step: 'step2',
      key: '',
      defDigest: packed.digest,
      inputs: ['draft'],
      outputs: ['final'],
      consumes: { draft: { text: 'unsigned step1 output' } },
      consumedFingerprint: { draft: 1 },
      owes: [{ path: 'final', version: 1, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    };
    const seen: string[] = [];
    server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      seen.push(req.url!);
      if (req.url === `/api/bundles/${packed.digest}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(packed.bytes);
        return;
      }
      if (req.url === `/api/publications/${packed.digest}`) {
        res.writeHead(200, { 'x-owenloop-publication-state': 'unsigned' });
        res.end(JSON.stringify({ state: 'unsigned' }));
        return;
      }
      if (req.url === `/api/origins/${packed.digest}`) {
        res.writeHead(404);
        res.end();
        return;
      }
      for await (const _chunk of req) { /* drain */ }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      if (req.url === '/api/reference_order/v2') {
        res.end(JSON.stringify({
          protocol: 'trusted-reference-read-v2',
          state: 'available',
          workflow: 'wf1',
          run: 'run1',
          order: packet,
          inputs: [{ path: 'draft', version: 1, present: true, value: packet.consumes.draft }],
          lease: { claimed: true },
        }));
      } else if (req.url === '/api/get_order') {
        res.end(JSON.stringify({ text: '', workflow: 'wf1', run: 'run1', order: packet, lease: { claimed: true } }));
      } else if (req.url === '/api/release') {
        res.end(JSON.stringify({ text: '', released: true }));
      } else {
        res.end(JSON.stringify({ text: '' }));
      }
    });
    await new Promise<void>(resolve => server!.listen(0, 'localhost', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `https://localhost:${address.port}`;

    // 1. Default policies (warn/warn) + bundle NOT cached locally -> recovers bundle from Hub & admits!
    const mcpWarn = spawnMcp(
      ['hold', '--order', 'wf1/run1', '--origin', origin, '--heartbeat-interval', '25', '--mcp'],
      { ...childEnv(), NODE_EXTRA_CA_CERTS: cert },
    );
    try {
      await handshake(mcpWarn);
      const res = await callTool(mcpWarn, 'get_order');
      assert.equal(res.isError, false, `default warn policies must admit unsigned multi-step order, stderr:\n${mcpWarn.stderr()}`);
      assert.deepEqual(res.body.order.consumes, packet.consumes);
      assert.ok(seen.includes(`/api/bundles/${packed.digest}`), 'standalone hold --mcp recovered bundle from Hub');
      assert.match(mcpWarn.stderr(), /defPolicy=warn allows agent execution/);
      const consumedWarnings = mcpWarn.stderr().split('\n').filter((line) => line.includes('consumed artifact warning'));
      assert.equal(consumedWarnings.length, 1, `expected exactly one consumed artifact warning, got:\n${mcpWarn.stderr()}`);
      mcpWarn.endStdin();
      assert.equal(await mcpWarn.exited, 0);
    } finally {
      if (mcpWarn.child.exitCode === null) mcpWarn.child.kill('SIGKILL');
    }

    // 2. defPolicy=enforce -> refuses unsigned local definition!
    const mcpDefEnforce = spawnMcp(
      ['hold', '--order', 'wf1/run1', '--origin', origin, '--heartbeat-interval', '25', '--mcp'],
      { ...childEnv(), OWENLOOP_DEF_POLICY: 'enforce', NODE_EXTRA_CA_CERTS: cert },
    );
    try {
      await handshake(mcpDefEnforce);
      const res = await callTool(mcpDefEnforce, 'get_order');
      assert.equal(res.isError, true);
      assert.match(res.body.error, /local-definition-unverified-def/);
      mcpDefEnforce.endStdin();
      assert.equal(await mcpDefEnforce.exited, 0);
    } finally {
      if (mcpDefEnforce.child.exitCode === null) mcpDefEnforce.child.kill('SIGKILL');
    }

    // 3. artifactPolicy=enforce -> refuses unsigned producer artifact!
    const mcpArtEnforce = spawnMcp(
      ['hold', '--order', 'wf1/run1', '--origin', origin, '--heartbeat-interval', '25', '--mcp'],
      { ...childEnv(), OWENLOOP_ARTIFACT_POLICY: 'enforce', NODE_EXTRA_CA_CERTS: cert },
    );
    try {
      await handshake(mcpArtEnforce);
      const res = await callTool(mcpArtEnforce, 'get_order');
      assert.equal(res.isError, true);
      assert.match(res.body.error, /producer-proof-refused/);
      mcpArtEnforce.endStdin();
      assert.equal(await mcpArtEnforce.exited, 0);
    } finally {
      if (mcpArtEnforce.child.exitCode === null) mcpArtEnforce.child.kill('SIGKILL');
    }
  } finally {
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    rmSync(sourceDir, { recursive: true, force: true });
  }
});
