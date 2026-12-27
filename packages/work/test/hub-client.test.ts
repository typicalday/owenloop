import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHubClient } from '../src/hub/client.ts';
import { HubError } from '../src/hub/types.ts';

interface Captured {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Build a fake `fetch` that records the request and returns a canned response. */
function fakeFetch(
  captured: Captured[],
  response: { status?: number; body: unknown; headers?: Record<string, string> },
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    captured.push({
      method: init?.method ?? 'GET',
      url,
      headers,
      body: init?.body !== undefined ? JSON.parse(init.body as string) : undefined,
    });
    const status = response.status ?? 200;
    return new Response(JSON.stringify(response.body), {
      status,
      headers: { 'content-type': 'application/json', ...response.headers },
    });
  }) as typeof fetch;
}

function client(fetchImpl: typeof fetch, getToken = async () => 'tok-123') {
  return createHubClient({ origin: 'https://hub.example/', getToken, fetchImpl });
}

test('whatsNext POSTs to /api/whats_next with bearer header and JSON body', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok', orders: [] } }));
  const res = await c.whatsNext({ workflow: 'wf1', serve_crews: ['a'], serve_capabilities: ['build', 'build:deep'] });

  const req = captured[0]!;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://hub.example/api/whats_next');
  assert.equal(req.headers['authorization'], 'Bearer tok-123');
  assert.equal(req.headers['content-type'], 'application/json');
  assert.deepEqual(req.body, { workflow: 'wf1', serve_crews: ['a'], serve_capabilities: ['build', 'build:deep'] });
  assert.equal(res.text, 'ok');
  assert.deepEqual(res.orders, []);
});

test('whatsNext preserves modern defDigest routing with explicit or default worker projection', async () => {
  const captured: Captured[] = [];
  const explicitAgent = {
    workflow: 'wf1',
    run: 'run_explicit',
    step: 'builder',
    worker: 'agent',
    defDigest: 'sha256:explicit-agent',
    consumes: {},
    expected_outputs: [],
    feedback: [],
    advisory: {},
    submit_hint: '',
  };
  const defaultAgent = {
    ...explicitAgent,
    run: 'run_default',
    defDigest: 'sha256:default-agent',
  };
  delete (defaultAgent as { worker?: string }).worker;
  const c = client(fakeFetch(captured, {
    body: { text: 'ok', workflow: 'wf1', orders: [explicitAgent, defaultAgent] },
  }));

  const response = await c.whatsNext({ workflow: 'wf1', serve_capabilities: [] });

  assert.deepEqual(response.orders?.[0], explicitAgent);
  assert.equal(response.orders?.[1]?.defDigest, 'sha256:default-agent');
  assert.equal(Object.prototype.hasOwnProperty.call(response.orders?.[1], 'worker'), false);
  assert.deepEqual(response.orders?.[1], defaultAgent);
});

test('whatsNext sends the required empty serving-set advertisement', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok' } }));
  await c.whatsNext({ serve_capabilities: [] });
  assert.deepEqual(captured[0]!.body, { serve_capabilities: [] });
});

test('getOrder and heartbeat pass the holder tag through', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok' } }));
  await c.getOrder({ workflow: 'wf1', run: 'r1', holder: { kind: 'session', id: 's1' } });
  await c.heartbeat({ workflow: 'wf1', run: 'r1', holder: { kind: 'exec', id: 'e1' } });

  assert.equal(captured[0]!.url, 'https://hub.example/api/get_order');
  assert.deepEqual(captured[0]!.body, { workflow: 'wf1', run: 'r1', holder: { kind: 'session', id: 's1' } });
  assert.equal(captured[1]!.url, 'https://hub.example/api/heartbeat');
  assert.deepEqual(captured[1]!.body, { workflow: 'wf1', run: 'r1', holder: { kind: 'exec', id: 'e1' } });
});

test('release carries either XOR form unchanged', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok' } }));
  await c.release({ session: 's1' });
  await c.release({ workflow: 'wf1', run: 'r1' });
  await c.release({ workflow: 'wf1', run: 'r1', reason: 'no-template' });

  assert.deepEqual(captured[0]!.body, { session: 's1' });
  assert.deepEqual(captured[1]!.body, { workflow: 'wf1', run: 'r1' });
  assert.deepEqual(captured[2]!.body, { workflow: 'wf1', run: 'r1', reason: 'no-template' });
});

test('submit sends its full body including done', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok' } }));
  await c.submit({ workflow: 'wf1', run: 'r1', path: 'pr', value: { n: 1 }, done: true });
  assert.deepEqual(captured[0]!.body, { workflow: 'wf1', run: 'r1', path: 'pr', value: { n: 1 }, done: true });
});

test('conditional submit uses only the versioned route with the observed version', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, {
    body: { text: 'accepted', outcome: 'green', closed: true, conditionApplied: 'expected-version-v1' },
  }));
  const req = { workflow: 'wf1', run: 'r1', path: 'pr', value: { n: 1 }, done: true, expectedVersion: 3 };
  const result = await c.submitConditional!(req);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.url, 'https://hub.example/api/submit/conditional-v1');
  assert.deepEqual(captured[0]!.body, req);
  assert.equal(result.conditionApplied, 'expected-version-v1');
});

test('conditional submit does not fall back to legacy submit when the route is absent', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { status: 404, body: { error: 'not_found', message: 'route unavailable' } }));
  await assert.rejects(() => c.submitConditional!({
    workflow: 'wf1', run: 'r1', path: 'pr', value: { n: 1 }, expectedVersion: 3,
  }), (error: unknown) => error instanceof HubError && error.status === 404);
  assert.deepEqual(captured.map((request) => request.url), ['https://hub.example/api/submit/conditional-v1']);
});

test('reject POSTs /api/reject without a client-supplied by field', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'rejected', ok: true, closed: false } }));
  const res = await c.reject({ workflow: 'wf1', run: 'r1', path: 'input', text: 'bad value' });
  assert.equal(captured[0]!.method, 'POST');
  assert.equal(captured[0]!.url, 'https://hub.example/api/reject');
  assert.deepEqual(captured[0]!.body, { workflow: 'wf1', run: 'r1', path: 'input', text: 'bad value' });
  assert.equal((captured[0]!.body as Record<string, unknown>)['by'], undefined);
  assert.equal(res.ok, true);
  assert.equal(res.closed, false);
});

test('retryArtifact POSTs the human stall-clear body without run or by', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'retried', ok: true, closed: false } }));
  const res = await c.retryArtifact!({ workflow: 'wf1', path: 'pr', text: 'use the fixture' });
  assert.equal(captured[0]!.method, 'POST');
  assert.equal(captured[0]!.url, 'https://hub.example/api/retry_artifact');
  assert.deepEqual(captured[0]!.body, { workflow: 'wf1', path: 'pr', text: 'use the fixture' });
  assert.equal((captured[0]!.body as Record<string, unknown>)['run'], undefined);
  assert.equal((captured[0]!.body as Record<string, unknown>)['by'], undefined);
  assert.equal(res.ok, true);
  assert.equal(res.closed, false);
});

test('whoami GETs /api/whoami', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok', orgId: 'o1', orgName: 'Org', actor: { id: 'a', kind: 'agent', role: 'agent', scopes: [] }, tokenStatus: 'active', authMethod: 'token' } }));
  const res = await c.whoami();
  assert.equal(captured[0]!.method, 'GET');
  assert.equal(captured[0]!.url, 'https://hub.example/api/whoami');
  assert.equal(res.orgId, 'o1');
});

test('getRosters and listHarnessModels map to their GET endpoints', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok', global: {}, crews: [] } }));
  const rosters = await c.getRosters!();
  await c.listHarnessModels!();
  assert.equal(captured[0]!.method, 'GET');
  assert.equal(captured[0]!.url, 'https://hub.example/api/rosters');
  assert.equal(captured[1]!.method, 'GET');
  assert.equal(captured[1]!.url, 'https://hub.example/api/harness_models');
  assert.deepEqual(rosters.global, {});
});

test('wake GETs /api/wake with the cursor in the query string when set', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'cursor=7 changed=true', cursor: 7, changed: true } }));
  const res = await c.wake(3);

  assert.equal(captured[0]!.method, 'GET');
  assert.equal(captured[0]!.url, 'https://hub.example/api/wake?cursor=3');
  assert.equal(captured[0]!.headers['authorization'], 'Bearer tok-123');
  assert.equal(captured[0]!.body, undefined);
  assert.equal(res.cursor, 7);
  assert.equal(res.changed, true);
});

test('wake omits the query string entirely when cursor is undefined (bootstrap)', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'cursor=9 changed=true', cursor: 9, changed: true } }));
  await c.wake();
  assert.equal(captured[0]!.url, 'https://hub.example/api/wake');
});

test('presencePing POSTs /api/presence_ping with name and serve_crews', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'presence recorded for box', ok: true, name: 'box', lastSeen: 123 } }));
  const res = await c.presencePing({ name: 'box', serve_crews: ['a', 'b'], serve_capabilities: ['build'] });

  assert.equal(captured[0]!.method, 'POST');
  assert.equal(captured[0]!.url, 'https://hub.example/api/presence_ping');
  assert.deepEqual(captured[0]!.body, { name: 'box', serve_crews: ['a', 'b'], serve_capabilities: ['build'] });
  assert.equal(res.ok, true);
  assert.equal(res.name, 'box');
  assert.equal(res.lastSeen, 123);
});

test('wake surfaces a non-2xx as a HubError like every other verb', async () => {
  const c = client(fakeFetch([], { status: 403, body: { error: 'forbidden', message: 'no' } }));
  await assert.rejects(() => c.wake(1), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.status, 403);
    return true;
  });
});

test('non-2xx with {error,message} JSON becomes a HubError carrying status and code', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { status: 400, body: { error: 'bad_request', message: 'nope' } }));
  await assert.rejects(
    () => c.submit({ workflow: 'wf1', run: 'r1', path: 'pr', value: 1 }),
    (err: unknown) => {
      assert.ok(err instanceof HubError);
      assert.equal(err.status, 400);
      assert.equal(err.code, 'bad_request');
      assert.equal(err.message, 'nope');
      return true;
    },
  );
});

test('429 Retry-After metadata is normalized onto HubError', async () => {
  const c = client(fakeFetch([], {
    status: 429,
    body: { error: 'rate_limited', message: 'slow down' },
    headers: { 'retry-after': '17' },
  }));
  await assert.rejects(() => c.wake(1), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.status, 429);
    assert.equal(err.code, 'rate_limited');
    assert.equal(err.retryAfterMs, 17_000);
    return true;
  });
});

test('non-2xx non-JSON keeps the raw text as the message', async () => {
  const badFetch = (async () =>
    new Response('gateway boom', { status: 502 })) as typeof fetch;
  const c = client(badFetch);
  await assert.rejects(
    () => c.whoami(),
    (err: unknown) => {
      assert.ok(err instanceof HubError);
      assert.equal(err.status, 502);
      assert.equal(err.message, 'gateway boom');
      assert.equal(err.code, undefined);
      return true;
    },
  );
});

test('default fetch path works end to end against a real node:http server', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ text: 'live', echoAuth: req.headers['authorization'], echoBody: JSON.parse(body || '{}') }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const c = createHubClient({ origin: `http://127.0.0.1:${port}`, getToken: async () => 'live-tok' });
    const res = (await c.whatsNext({ workflow: 'wf1', serve_capabilities: [] })) as { text: string; echoAuth: string; echoBody: unknown };
    assert.equal(res.text, 'live');
    assert.equal(res.echoAuth, 'Bearer live-tok');
    assert.deepEqual(res.echoBody, { workflow: 'wf1', serve_capabilities: [] });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('presencePing forwards attended_at using the exact snake_case wire field', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'presence recorded', ok: true, name: 'box', lastSeen: 123 } }));
  await c.presencePing({ name: 'box', serve_crews: [], serve_capabilities: [], attended_at: 456789 });
  assert.deepEqual(captured[0]!.body, { name: 'box', serve_crews: [], serve_capabilities: [], attended_at: 456789 });
  assert.equal((captured[0]!.body as Record<string, unknown>)['attendedAt'], undefined);
});


test('command-only transport carries opt-in and refuses a legacy or mixed response', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: '', command_lane: 'grant-v1', orders: [], instances: [] } }));
  await c.whatsNext({ serve_capabilities: [], serve_commands: true });
  await c.wake(3, undefined, true);
  assert.equal(captured[0]!.url, 'https://hub.example/api/command_lane/v1/whats_next');
  assert.deepEqual(captured[0]!.body, { serve_capabilities: [], serve_commands: true });
  assert.equal(captured[1]!.url, 'https://hub.example/api/wake?cursor=3&serve_commands=true');
  for (const body of [{ text: '', orders: [] }, { text: '', command_lane: 'grant-v1', orders: [{ worker: 'agent' }] }]) {
    const old = client(fakeFetch([], { body }));
    await assert.rejects(old.whatsNext({ serve_capabilities: [], serve_commands: true }), /command-only grant lane/);
  }
});

test('complete groups are requested only by opted-in native workflow polls', async () => {
  const captured: Captured[] = [];
  const fetchImpl = fakeFetch(captured, { body: { text: '', command_lane: 'grant-v1', complete_groups: 'question-hold-v1', orders: [] } });
  const request = { workflow: 'wf1', serve_capabilities: [] };
  const options = { origin: 'https://hub.example', getToken: async () => 'test', fetchImpl };
  await createHubClient(options).whatsNext(request);
  const optedIn = createHubClient({ ...options, completeGroups: true });
  await optedIn.whatsNext(request);
  await createHubClient({ ...options, completeGroups: true, reviewerFeedback: true }).whatsNext(request);
  await optedIn.whatsNext({ serve_capabilities: [] });
  await optedIn.whatsNext({ ...request, serve_commands: true });
  assert.deepEqual(captured.map(entry => entry.body), [
    request,
    { ...request, complete_groups: 'question-hold-v1' },
    { ...request, complete_groups: 'question-hold-v1', reviewer_feedback: 'lease-v1' },
    { serve_capabilities: [] },
    { ...request, serve_commands: true },
  ]);
  assert.deepEqual(captured.map(entry => entry.url.split('/api/')[1]), [
    'whats_next', 'complete_groups/v1/whats_next', 'complete_groups/v1/whats_next',
    'whats_next', 'command_lane/v1/whats_next',
  ]);
});

test('a missing or unacknowledged complete-group lane never falls back to a legacy claim', async () => {
  for (const response of [
    { status: 404, body: { error: 'not_found' } },
    { body: { text: '', orders: [] } },
    { body: { text: '', orders: [], complete_groups: 'unknown-version' } },
  ]) {
    const captured: Captured[] = [];
    const optedIn = createHubClient({ origin: 'https://hub.example', getToken: async () => 'test',
      fetchImpl: fakeFetch(captured, response), completeGroups: true });
    await assert.rejects(optedIn.whatsNext({ workflow: 'wf1', serve_capabilities: [] }),
      response.status === 404 ? HubError : /did not acknowledge the complete-group claim lane/);
    assert.deepEqual(captured.map(entry => entry.url), ['https://hub.example/api/complete_groups/v1/whats_next']);
  }
});

for (const verb of ['get', 'conditional', 'bytes'] as const) {
  for (const status of [200, 307, 308]) {
    test(`Hub redirect origin binding: ${verb} HTTP ${status}`, async () => {
      const body = verb === 'get' ? { text: 'own', orgId: 'own' }
	: verb === 'conditional' ? { text: 'accepted', outcome: 'green', closed: true, conditionApplied: 'expected-version-v1' }
	  : { text: 'stored', __file: 'own-TEST-key', hash: createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex'), size: 3, contentType: 'application/octet-stream', filename: 'isolated-TEST-file' };
      let targetRequests = 0;
      let originRequests = 0;
      const target = createServer(async (req, res) => {
	targetRequests++;
	for await (const _chunk of req) { /* Drain isolated fixture bytes only. */ }
	res.setHeader('content-type', 'application/json');
	res.end(JSON.stringify(body));
      });
      await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
      const targetOrigin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
      const origin = createServer(async (req, res) => {
	originRequests++;
	for await (const _chunk of req) { /* Drain isolated fixture bytes only. */ }
	res.statusCode = status;
	if (status !== 200) res.setHeader('location', `${targetOrigin}/substituted`);
	res.setHeader('content-type', 'application/json');
	res.end(JSON.stringify(body));
      });
      await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
      try {
	const c = createHubClient({ origin: `http://127.0.0.1:${(origin.address() as AddressInfo).port}`, getToken: async () => 'isolated-TEST-token' });
	const call = () => verb === 'get' ? c.whoami()
	  : verb === 'conditional' ? c.submitConditional!({ workflow: 'wf-test', run: 'run-test', path: 'out', value: { private: 'isolated-TEST-value' }, expectedVersion: 3 })
	    : c.putFileArtifact({ workflow: 'wf-test', bytes: new Uint8Array([1, 2, 3]), contentType: 'application/octet-stream', filename: 'isolated-TEST-file' });
	let accepted = false;
	try { await call(); accepted = true; } catch (error) { assert.ok(error instanceof Error); }
	assert.equal(targetRequests, 0, 'another origin must receive no read or private write request');
	assert.equal(originRequests, 1, 'no automatic retry at configured origin');
	assert.equal(accepted, status === 200, 'only configured-origin response may be accepted');
      } finally {
	origin.closeAllConnections(); target.closeAllConnections();
	await Promise.all([new Promise<void>(resolve => origin.close(() => resolve())), new Promise<void>(resolve => target.close(() => resolve()))]);
      }
    });
  }
}

for (const status of [200, 307, 308]) {
  test(`Hub redirect origin binding: real child HTTPS conditional ${status}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-redirect-tls-'));
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const tls = { key: readFileSync(key), cert: readFileSync(cert) };
    const payload = { workflow: 'wf-test', run: 'run-test', path: 'out', value: { private: 'isolated-TEST-value' }, expectedVersion: 3 };
    const ack = { text: 'accepted', outcome: 'green', closed: true, conditionApplied: 'expected-version-v1' };
    let targetRequests = 0;
    let targetBodyMatched = false;
    let targetAuthorizationPresent = false;
    let originRequests = 0;
    const target = createHttpsServer(tls, async (req, res) => {
      targetRequests++;
      let body = '';
      for await (const chunk of req) body += chunk;
      targetBodyMatched = JSON.stringify(JSON.parse(body)) === JSON.stringify(payload);
      targetAuthorizationPresent = req.headers.authorization !== undefined;
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(ack));
    });
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
    const origin = createHttpsServer(tls, async (req, res) => {
      originRequests++;
      for await (const _chunk of req) { /* Drain only isolated TEST fixture data. */ }
      res.statusCode = status;
      if (status !== 200) res.setHeader('location', `https://localhost:${(target.address() as AddressInfo).port}/substituted`);
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(ack));
    });
    await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
    try {
      const source = `import { createHubClient } from ${JSON.stringify(new URL('../src/hub/client.ts', import.meta.url).href)};
	const c = createHubClient({ origin: ${JSON.stringify(`https://localhost:${(origin.address() as AddressInfo).port}`)}, getToken: async () => 'isolated-TEST-token' });
	try { const r = await c.submitConditional(${JSON.stringify(payload)}); console.log(JSON.stringify({ accepted: r.closed === true && r.conditionApplied === 'expected-version-v1' })); }
	catch { console.log(JSON.stringify({ accepted: false })); }`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', source], { env: { ...process.env, NODE_EXTRA_CA_CERTS: cert }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      const exit = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      assert.equal(exit, 0, stderr);
      const result = JSON.parse(stdout) as { accepted: boolean };
      t.diagnostic(JSON.stringify({ status, targetRequests, targetBodyMatched, targetAuthorizationPresent, accepted: result.accepted }));
      assert.equal(originRequests, 1);
      assert.equal(targetRequests, 0, 'redirect target must not receive conditional-submit payload');
      assert.equal(result.accepted, status === 200, 'a substituted ACK must not be consumed');
    } finally {
      origin.closeAllConnections(); target.closeAllConnections();
      await Promise.all([new Promise<void>(resolve => origin.close(() => resolve())), new Promise<void>(resolve => target.close(() => resolve()))]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const fault of ['empty', 'array', 'null', 'key', 'empty-key', 'hash', 'size', 'content-type', 'filename', 'missing-filename'] as const) {
  test(`file acknowledgement refuses ${fault} without retry`, async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const good = { __file: 'opaque-TEST-key', hash: createHash('sha256').update(bytes).digest('hex'), size: 3, contentType: 'application/octet-stream', filename: 'own.txt' };
    let body: unknown = good;
    switch (fault) {
      case 'empty': body = {}; break;
      case 'array': body = []; break;
      case 'null': body = null; break;
      case 'key': body = { ...good, __file: true }; break;
      case 'empty-key': body = { ...good, __file: '' }; break;
      case 'hash': body = { ...good, hash: '0'.repeat(64) }; break;
      case 'size': body = { ...good, size: 4 }; break;
      case 'content-type': body = { ...good, contentType: 'text/plain' }; break;
      case 'filename': body = { ...good, filename: 'other.txt' }; break;
      case 'missing-filename': { const { filename: _filename, ...without } = good; body = without; break; }
    }
    let sends = 0;
    const c = client((async () => { sends++; return new Response(JSON.stringify(body)); }) as typeof fetch);
    await assert.rejects(c.putFileArtifact({ workflow: 'wf1', bytes, contentType: good.contentType, filename: good.filename }), /file-artifact-ack-invalid/);
    assert.equal(sends, 1);
  });
}

test('file acknowledgement accepts absent filename and normalized request headers', async () => {
  const bytes = new Uint8Array([1]);
  const c = client((async () => new Response(JSON.stringify({ __file: 'opaque-TEST-key', hash: createHash('sha256').update(bytes).digest('hex'), size: 1, contentType: 'text/plain' }))) as typeof fetch);
  const result = await c.putFileArtifact({ workflow: 'wf1', bytes, contentType: ' text/plain ', filename: ' ' });
  assert.equal(result.__file, 'opaque-TEST-key');
  assert.equal(result.filename, undefined);
});

test('file acknowledgement accepts the filename normalization actually sent by Headers', async () => {
  const bytes = new Uint8Array([1]);
  const c = client((async () => new Response(JSON.stringify({ __file: 'opaque-TEST-key', hash: createHash('sha256').update(bytes).digest('hex'), size: 1, contentType: 'text/plain', filename: 'own.txt' }))) as typeof fetch);
  assert.equal((await c.putFileArtifact({ workflow: 'wf1', bytes, contentType: ' text/plain ', filename: ' own.txt ' })).filename, 'own.txt');
});

test('file acknowledgement uses sent bytes even if the caller changes its buffer while waiting', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2, 3]));
    bytes.fill(9);
    res.end(JSON.stringify({ __file: 'opaque-TEST-key', hash, size: 3, contentType: 'application/octet-stream' }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const c = createHubClient({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, getToken: async () => 'own-TEST-token' });
    assert.equal((await c.putFileArtifact({ workflow: 'wf1', bytes, contentType: 'application/octet-stream' })).hash, hash);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('hub client: api/host envelope desired_shifts and report_state wire shapes', async () => {
  const captured: Captured[] = [];
  const envelopeReq = {
    hostname: 'mac-studio',
    platform: 'darwin',
    cliVersion: '0.5.72',
    policy: {
      remoteControl: true,
      allowedCrews: ['crew-a'],
      installedHarnesses: ['harness-one'],
      allowCommandLane: false as const,
      defPolicy: 'enforce' as const,
      artifactPolicy: 'enforce' as const,
      permissionModeCeiling: 'auto-safe' as const,
      allowedWorkdirRootsConfigured: true,
      defApprovalMode: 'pinned' as const,
      approvedSignerKeyIds: [],
      pinnedDefDigests: ['a'.repeat(64)],
      allowHubAutoFetch: false,
    },
  };

  // POST /api/host/envelope
  const cEnv = client(fakeFetch(captured, { body: { ok: true, hostId: 'host_1', extra: 'ignored' } }));
  const envRes = await cEnv.postHostEnvelope!(envelopeReq);
  assert.equal(envRes.ok, true);
  assert.equal(envRes.hostId, 'host_1');
  assert.equal(captured[0]!.method, 'POST');
  assert.equal(captured[0]!.url, 'https://hub.example/api/host/envelope');
  assert.equal(captured[0]!.headers['authorization'], 'Bearer tok-123');
  assert.equal(captured[0]!.headers['content-type'], 'application/json');
  assert.deepEqual(captured[0]!.body, {
    ...envelopeReq,
    policy: {
      ...envelopeReq.policy,
      allowedCapabilities: [],
      allowedHarnesses: {},
      maxConcurrentAgents: 4,
      dispatchCap: 4,
    },
  });

  // POST /api/host/envelope with allowCommandLane: true
  const cmdTrueCaptured: Captured[] = [];
  const cmdTrueEnv = {
    ...envelopeReq,
    policy: {
      ...envelopeReq.policy,
      allowCommandLane: true,
    },
  };
  const cEnvCmdTrue = client(fakeFetch(cmdTrueCaptured, { body: { ok: true, hostId: 'host_1' } }));
  const cmdTrueRes = await cEnvCmdTrue.postHostEnvelope!(cmdTrueEnv);
  assert.equal(cmdTrueRes.ok, true);
  assert.equal((cmdTrueCaptured[0]!.body as { policy: { allowCommandLane: boolean } }).policy.allowCommandLane, true);

  // GET /api/host/desired_shifts
  const desiredPayload = {
    ok: true,
    agentId: 'agent_1',
    revision: 7,
    shifts: [
      {
        id: 'shift-1',
        name: 'primary',
        desiredState: 'running',
        crews: ['crew-a'],
        rosterOverrides: {},
        presetId: null,
        maxConcurrentAgents: 2,
        dispatchCap: 4,
        revision: 7,
        updatedBy: 'op-1',
        updatedAt: '2026-12-17T00:00:00Z',
      },
    ],
  };
  const cDesired = client(fakeFetch(captured, { body: desiredPayload }));
  const desiredRes = await cDesired.getDesiredShifts!();
  assert.equal(desiredRes.ok, true);
  assert.equal(desiredRes.agentId, 'agent_1');
  assert.equal(desiredRes.revision, 7);
  assert.equal(desiredRes.shifts.length, 1);
  assert.equal(captured[1]!.method, 'GET');
  assert.equal(captured[1]!.url, 'https://hub.example/api/host/desired_shifts');
  assert.equal(captured[1]!.headers['authorization'], 'Bearer tok-123');

  // POST /api/host/report_state
  const reportReq = {
    shifts: [
      {
        id: 'shift-1',
        observedState: 'policy_denied' as const,
        appliedRevision: 7,
        activeAgents: 0,
        inFlight: 0,
        violations: [{ dimension: 'crew', detail: "crew 'bad' denied" }],
        updatedAt: '2026-12-17T00:00:01Z',
      },
    ],
  };
  const cReport = client(fakeFetch(captured, { body: { ok: true, serverTime: 12345 } }));
  const reportRes = await cReport.reportHostState!(reportReq);
  assert.equal(reportRes.ok, true);
  assert.equal(captured[2]!.method, 'POST');
  assert.equal(captured[2]!.url, 'https://hub.example/api/host/report_state');
  assert.equal(captured[2]!.headers['authorization'], 'Bearer tok-123');
  assert.deepEqual(captured[2]!.body, {
    shifts: [
      {
        id: 'shift-1',
        observedState: 'policy_denied',
        appliedRevision: 7,
        shiftId: null,
        reason: "crew: crew 'bad' denied",
        blockedDefDigests: [],
        updatedAt: Date.parse('2026-12-17T00:00:01Z'),
      },
    ],
  });

  // Malformed response rejections (non-object, ok !== true, missing desired_shifts fields)
  const badEnvelope = client(fakeFetch(captured, { body: { ok: false } }));
  await assert.rejects(badEnvelope.postHostEnvelope!(envelopeReq), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.code, 'malformed_response');
    return true;
  });

  const badDesired = client(fakeFetch(captured, { body: { ok: true, agentId: 'agent_1', revision: 1 } }));
  await assert.rejects(badDesired.getDesiredShifts!(), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.code, 'malformed_response');
    return true;
  });

  const badReport = client(fakeFetch(captured, { body: [] }));
  await assert.rejects(badReport.reportHostState!(reportReq), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.code, 'malformed_response');
    return true;
  });

  // HTTP 429 surfaced with Retry-After ms
  const rateLimited = client(
    fakeFetch(captured, {
      status: 429,
      body: { error: 'rate_limited', message: 'slow down' },
      headers: { 'retry-after': '12' },
    }),
  );
  await assert.rejects(rateLimited.getDesiredShifts!(), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.status, 429);
    assert.equal(err.retryAfterMs, 12_000);
    return true;
  });
});

test('whatsNext forwards optional worker_kinds and serve_scopes and omits them when absent', async () => {
  const captured: Captured[] = [];
  const c = client(fakeFetch(captured, { body: { text: 'ok', orders: [] } }));

  await c.whatsNext({
    workflow: 'wf1',
    serve_crews: ['eng'],
    serve_scopes: ['repo-a', 'repo-b'],
    worker_kinds: ['command'],
    serve_capabilities: ['build'],
  });
  assert.deepEqual(captured[0]!.body, {
    workflow: 'wf1',
    serve_crews: ['eng'],
    serve_scopes: ['repo-a', 'repo-b'],
    worker_kinds: ['command'],
    serve_capabilities: ['build'],
  });

  await c.whatsNext({
    serve_capabilities: ['build'],
  });
  assert.deepEqual(captured[1]!.body, {
    serve_capabilities: ['build'],
  });
  assert.equal(Object.hasOwn(captured[1]!.body as object, 'worker_kinds'), false);
  assert.equal(Object.hasOwn(captured[1]!.body as object, 'serve_scopes'), false);
});

test('postHostEnvelope sends allowedScopes, retries once on older-Hub 400 managed_host_input_invalid, and does not retry unrelated 400s', async () => {
  const baseEnvelope = {
    hostname: 'mac-studio',
    platform: 'darwin',
    cliVersion: '0.5.80',
    policy: {
      remoteControl: true,
      allowedCrews: ['crew-a'],
      allowedScopes: ['repo-a', 'repo-b'],
      installedHarnesses: ['harness-one'],
      allowCommandLane: false as const,
      defPolicy: 'enforce' as const,
      artifactPolicy: 'enforce' as const,
      permissionModeCeiling: 'auto-safe' as const,
      allowedWorkdirRootsConfigured: true,
      defApprovalMode: 'pinned' as const,
      approvedSignerKeyIds: [],
      pinnedDefDigests: ['a'.repeat(64)],
      allowHubAutoFetch: false,
    },
  };

  // 1. Modern Hub accepts allowedScopes on first POST
  const modernCaptured: Captured[] = [];
  const modernClient = createHubClient({
    origin: 'https://hub.example',
    getToken: async () => 'tok-123',
    fetchImpl: fakeFetch(modernCaptured, { body: { ok: true } }),
  });
  await modernClient.postHostEnvelope!(baseEnvelope);
  assert.equal(modernCaptured.length, 1);
  assert.deepEqual((modernCaptured[0]!.body as { policy: { allowedScopes?: string[] } }).policy.allowedScopes, [
    'repo-a',
    'repo-b',
  ]);

  // 2. Older Hub returns HTTP 400 managed_host_input_invalid mentioning allowedScopes -> single retry + one-time warning + cached downgrade
  const retryBodies: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  let attempt = 0;
  const legacyClient = createHubClient({
    origin: 'https://hub.example',
    getToken: async () => 'tok-123',
    warn: (line) => warnings.push(line),
    fetchImpl: async (_url, init) => {
      attempt += 1;
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      retryBodies.push(parsed);
      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            error: 'managed_host_input_invalid',
            message: 'unknown field policy.allowedScopes',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const res1 = await legacyClient.postHostEnvelope!(baseEnvelope);
  assert.equal(res1.ok, true);
  assert.equal(retryBodies.length, 2);
  assert.deepEqual((retryBodies[0]!['policy'] as Record<string, unknown>)['allowedScopes'], ['repo-a', 'repo-b']);
  assert.equal(Object.hasOwn(retryBodies[1]!['policy'] as object, 'allowedScopes'), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /allowedScopes/);

  // Subsequent call uses cached downgrade (no extra 400 retry or duplicate warning)
  const res2 = await legacyClient.postHostEnvelope!(baseEnvelope);
  assert.equal(res2.ok, true);
  assert.equal(retryBodies.length, 3);
  assert.equal(Object.hasOwn(retryBodies[2]!['policy'] as object, 'allowedScopes'), false);
  assert.equal(warnings.length, 1);

  // 3. Unrelated HTTP 400 is NOT retried
  let unrelatedCalls = 0;
  const unrelatedClient = createHubClient({
    origin: 'https://hub.example',
    getToken: async () => 'tok-123',
    fetchImpl: async () => {
      unrelatedCalls += 1;
      return new Response(
        JSON.stringify({ error: 'managed_host_input_invalid', message: 'policy.allowedCrews must be non-empty' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await assert.rejects(unrelatedClient.postHostEnvelope!(baseEnvelope), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.status, 400);
    assert.equal(err.code, 'managed_host_input_invalid');
    return true;
  });
  assert.equal(unrelatedCalls, 1);
});

test('hub client: listHosts, upsertHostShift, and setHostShiftState wire shapes and URL encoding', async () => {
  const captured: Captured[] = [];
  const cList = client(fakeFetch(captured, { body: { ok: true, hosts: [{ agentId: 'agt/1' }] } }));
  const hostsRes = await cList.listHosts!();
  assert.equal(hostsRes.hosts.length, 1);
  assert.equal(captured[0]!.method, 'GET');
  assert.equal(captured[0]!.url, 'https://hub.example/api/hosts');

  const cUpsert = client(fakeFetch(captured, { body: { ok: true, shiftId: 's/2', revision: 2 } }));
  const upsertRes = await cUpsert.upsertHostShift!('agt/1', {
    shiftId: 's/2',
    expectedRevision: 1,
    name: 'primary',
    crews: ['delivery'],
    scopes: ['repo-a'],
    maxConcurrentAgents: 2,
    dispatchCap: 4,
    desiredState: 'running',
  });
  assert.equal(upsertRes.revision, 2);
  assert.equal(captured[1]!.method, 'POST');
  assert.equal(captured[1]!.url, 'https://hub.example/api/hosts/agt%2F1/shifts');
  assert.deepEqual(captured[1]!.body, {
    shiftId: 's/2',
    expectedRevision: 1,
    name: 'primary',
    crews: ['delivery'],
    scopes: ['repo-a'],
    maxConcurrentAgents: 2,
    dispatchCap: 4,
    desiredState: 'running',
  });

  const cState = client(fakeFetch(captured, { body: { ok: true, revision: 3 } }));
  const stateRes = await cState.setHostShiftState!('agt/1', 's/2', {
    desiredState: 'stopped',
    expectedRevision: 2,
  });
  assert.equal(stateRes.revision, 3);
  assert.equal(captured[2]!.method, 'POST');
  assert.equal(captured[2]!.url, 'https://hub.example/api/hosts/agt%2F1/shifts/s%2F2/state');
  assert.deepEqual(captured[2]!.body, { desiredState: 'stopped', expectedRevision: 2 });

  // Malformed /api/hosts response fails closed
  const badHosts = client(fakeFetch(captured, { body: { ok: true } }));
  await assert.rejects(badHosts.listHosts!(), (err: unknown) => {
    assert.ok(err instanceof HubError);
    assert.equal(err.code, 'malformed_response');
    return true;
  });
});

test('hub client: reserveCollection and submitCollection routes, payloads, responses, and HTTP 404 HubError', async () => {
  const captured: Captured[] = [];
  const reserveClient = client(fakeFetch(captured, {
    body: {
      ok: true,
      text: 'reserved items[0]',
      index: 0,
      memberPath: 'items[0]',
      sealPath: 'items.sealed',
      sealVersion: 2,
      replayed: false,
    },
  }));
  const reserved = await reserveClient.reserveCollection!({
    workflow: 'wf-1',
    run: 'run-1',
    path: 'items.sealed',
    idempotencyKey: 'col1:abc',
  });
  assert.equal(reserved.ok, true);
  assert.equal(reserved.index, 0);
  assert.equal(reserved.memberPath, 'items[0]');
  assert.equal(reserved.sealPath, 'items.sealed');
  assert.equal(reserved.sealVersion, 2);
  assert.equal(reserved.replayed, false);
  assert.equal(captured[0]!.method, 'POST');
  assert.equal(captured[0]!.url, 'https://hub.example/api/collection/reserve-v1');
  assert.deepEqual(captured[0]!.body, {
    workflow: 'wf-1',
    run: 'run-1',
    path: 'items.sealed',
    idempotencyKey: 'col1:abc',
  });

  const submitClient = client(fakeFetch(captured, {
    body: {
      text: 'submitted items[0] and sealed items.sealed',
      outcome: 'green',
      closed: true,
      conditionApplied: 'collection-reserve-v1',
      emittedPath: 'items[0]',
      sealedPath: 'items.sealed',
      replayed: false,
    },
  }));
  const submitted = await submitClient.submitCollection!({
    workflow: 'wf-1',
    run: 'run-1',
    path: 'items.sealed',
    value: { n: 1 },
    done: true,
    proof: '{"payloadType":"application/vnd.owenloop.submission.v1+json"}',
    expectedVersion: 2,
    index: 0,
    idempotencyKey: 'col1:abc',
  });
  assert.equal(submitted.conditionApplied, 'collection-reserve-v1');
  assert.equal(submitted.emittedPath, 'items[0]');
  assert.equal(submitted.sealedPath, 'items.sealed');
  assert.equal(submitted.closed, true);
  assert.equal(captured[1]!.method, 'POST');
  assert.equal(captured[1]!.url, 'https://hub.example/api/submit/collection-v1');
  assert.deepEqual(captured[1]!.body, {
    workflow: 'wf-1',
    run: 'run-1',
    path: 'items.sealed',
    value: { n: 1 },
    done: true,
    proof: '{"payloadType":"application/vnd.owenloop.submission.v1+json"}',
    expectedVersion: 2,
    index: 0,
    idempotencyKey: 'col1:abc',
  });

  const olderHub = client(fakeFetch(captured, { status: 404, body: { message: 'Not Found' } }));
  await assert.rejects(
    olderHub.reserveCollection!({
      workflow: 'wf-1',
      run: 'run-1',
      path: 'items.sealed',
      idempotencyKey: 'col1:abc',
    }),
    (err: unknown) => err instanceof HubError && err.status === 404,
  );
  await assert.rejects(
    olderHub.submitCollection!({
      workflow: 'wf-1',
      run: 'run-1',
      path: 'items.sealed',
      value: { n: 1 },
      expectedVersion: 2,
      index: 0,
      idempotencyKey: 'col1:abc',
    }),
    (err: unknown) => err instanceof HubError && err.status === 404,
  );
});
