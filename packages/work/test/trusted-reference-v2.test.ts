import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Engine } from '../../../src/engine.ts';
import { openStore } from '../../../src/store.ts';
import { parseConsume, parseProduce } from '../../../src/paths.ts';
import type { StepDef } from '../../../src/types.ts';
import { def, input, step as testStep } from '../../../test/helpers.ts';
import { bindTrustedReferenceV2 } from '../src/hosted/trusted-input-binding.ts';
import { createTrustedInputV2Admission } from '../src/hosted/trusted-input-admission.ts';
import { createTrustedReferenceV2Reader, parseTrustedReferenceV2, TrustedReferenceTransportError } from '../src/hosted/trusted-reference-v2.ts';
import type { TrustedReferenceV2 } from '../src/hosted/trusted-reference-v2.ts';

const expected = { workflow: 'wf_example', run: 'run_example' };
const available = (): TrustedReferenceV2 => ({ protocol: 'trusted-reference-read-v2', state: 'available', ...expected,
  order: { ...expected, step: 'planner', key: '', defDigest: 'a'.repeat(64), inputs: ['optional'], outputs: ['plan'],
    consumes: {}, consumedFingerprint: { optional: 1 },
    owes: [{ path: 'plan', version: 1, judgmentRejects: 0, schemaRejects: 0, reasons: [] }] },
  inputs: [{ path: 'optional', version: 1, present: false }], lease: { claimed: true } }) as unknown as TrustedReferenceV2;

test('writable v2 judge binds a verdict to the exact witnessed producer artifact', async () => {
  const step = { name: 'make.result.judges.review', judges: 'result', produces: [],
    consumes: [parseConsume('result')] } as unknown as StepDef;
  const wire = available();
  Object.assign(wire.order, { step: step.name, judge: 'result', inputs: ['result'], outputs: ['result'],
    owes: [{ path: 'result', version: 3, judgmentRejects: 0, schemaRejects: 0, reasons: [] }], consumes: { result: 'sample' },
    consumedFingerprint: { result: 2 }, consumesProof: JSON.stringify({ result: 'producer-envelope' }) });
  wire.inputs = [{ path: 'result', version: 2, present: true, value: 'sample' }];
  const gate = (source = wire, pinned = step, inputAlias = false, validProof = true) =>
    bindTrustedReferenceV2({ response: source, expected: { ...expected, step: step.name, key: '', defDigest: wire.order.defDigest },
      step: pinned, declaredInputs: inputAlias ? [{ name: 'result', producer: 'human', seedOwed: true }] : [],
      callsProducers: {}, consumedVerifier: async (order, options) => {
	assert.equal(options.hardRule, true);
	assert.deepEqual(order.inputs, ['result']);
	assert.equal(order.consumedFingerprint?.result, 2);
	assert.deepEqual(JSON.parse(order.consumesProof!), { result: 'producer-envelope' });
	return validProof ? { ok: true, order, warnings: [] } : { ok: false, reason: 'unverifiable' };
      } });
  assert.equal((await gate()).ok, true);
  for (const patch of [{ judge: undefined }, { judge: 'other' }, { outputs: [] }, { outputs: ['other'] },
    { outputs: ['result', 'other'] }, { owes: [] }, { owes: [{ path: 'other', version: 3 }] },
    { consumes: {} }]) {
    assert.equal((await gate({ ...wire, order: { ...wire.order, ...patch } } as TrustedReferenceV2)).ok, false);
  }
  assert.equal((await gate(wire, { ...step, produces: [parseProduce('result')] })).ok, false);
  assert.equal((await gate(wire, { ...step, judges: undefined, produces: [parseProduce('result')] })).ok, false);
  assert.equal((await gate(wire, step, true)).ok, false);
  assert.deepEqual(await gate(wire, step, false, false), { ok: false, reason: 'producer-proof-refused' });
});

test('v2 parser preserves a Service-canonical child while refusals stay bound to the requested root', () => {
  const child = available();
  child.workflow = 'wf_child';
  child.order.workflow = child.workflow;
  assert.deepEqual(parseTrustedReferenceV2(child, expected), child);
  assert.throws(() => parseTrustedReferenceV2({ ...child,
    order: { ...child.order, workflow: expected.workflow } }, expected));
  assert.throws(() => parseTrustedReferenceV2({ ...child, run: 'wrong-run' }, expected));
  assert.throws(() => parseTrustedReferenceV2({ protocol: child.protocol, state: 'unavailable',
    workflow: child.workflow, run: expected.run }, expected));
});

test('v2 admission binds the child to the independent Service read and refuses canonical movement', async () => {
  const direct = available();
  direct.workflow = 'wf_child';
  direct.order.workflow = direct.workflow;
  const local = { name: 'planner', consumes: [parseConsume('optional')],
    produces: [parseProduce('plan')] } as StepDef;
  const admission = createTrustedInputV2Admission({ reader: { read: async () => direct }, expected,
    instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step: local }),
      resolveHostedStep: async () => ({ ok: true, step: local, inputNames: ['optional'],
	declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {} }) },
    consumedVerifier: async (order, options) => {
      assert.equal(options.hardRule, true);
      assert.equal(order.workflow, 'wf_child');
      return { ok: true, order, warnings: [] };
    } });
  const privateOrder = { ...direct.order, owes: [{ path: 'plan', version: 1,
    reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  const accepted = await admission.observe(privateOrder);
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.order.workflow, 'wf_child');
  assert.deepEqual(await admission.observe({ ...privateOrder, workflow: 'wf_forged' }),
    { ok: false, reason: 'private-order-v2-mismatch' });
  direct.workflow = 'wf_changed';
  direct.order.workflow = direct.workflow;
  assert.deepEqual(await admission.observe({ ...privateOrder, workflow: direct.workflow }),
    { ok: false, reason: 'canonical-workflow-changed' });
});

test('strict v2 parser preserves absent witness and rework feedback while refusing malformed authority', () => {
  assert.deepEqual(parseTrustedReferenceV2(available(), expected), available());
  const withFeedback = structuredClone(available());
  withFeedback.order.owes[0] = {
    path: 'plan',
    version: 2,
    judgmentRejects: 1,
    schemaRejects: 0,
    reasons: [{
      at: 1_700_000_000_000.5,
      action: 'reject',
      kind: 'judgment',
      by: 'r'.repeat(512),
      text: 'Add error handling for empty inputs',
      fromVersion: 1,
      requested: 'd'.repeat(4096),
    }],
  };
  assert.deepEqual(parseTrustedReferenceV2(withFeedback, expected), withFeedback);
  const bad = (change: (wire: ReturnType<typeof available>) => void) => {
    const wire = structuredClone(available());
    change(wire);
    assert.throws(() => parseTrustedReferenceV2(wire, expected));
  };
  bad(wire => { wire.inputs[0]!.present = true; });
  bad(wire => { wire.order.consumedFingerprint!.optional = 2; });
  bad(wire => { (wire.lease as { claimed: boolean }).claimed = false; });
  bad(wire => { wire.order.defDigest = 'wrong'; });
  bad(wire => { wire.order.inputs.push('unknown'); });
  bad(wire => { (wire.order as unknown as Record<string, unknown>).crews = 'builders'; });
  bad(wire => { (wire.order as unknown as Record<string, unknown>).escalated = false; });
  bad(wire => { (wire.order.owes[0] as unknown as Record<string, unknown>).previousValue = 'leaked'; });
  bad(wire => { (wire.order.owes[0] as unknown as Record<string, unknown>).proof = 'leaked'; });
  bad(wire => { wire.order.owes[0]!.judgmentRejects = -1; });
  bad(wire => { wire.order.owes[0]!.schemaRejects = -1; });
  bad(wire => { wire.order.owes[0]!.reasons = [{ at: 1, action: 'bogus', kind: 'judgment', by: 'r', text: 'x' }]; });
  bad(wire => { wire.order.owes[0]!.reasons = [{ at: 1, action: 'reject', kind: 'bogus', by: 'r', text: 'x' }]; });
  bad(wire => { wire.order.owes[0]!.reasons = [{ at: -1, action: 'reject', kind: 'judgment', by: 'r', text: 'x' }]; });
  bad(wire => { wire.order.owes[0]!.reasons = [{ at: 1, action: 'reject', kind: 'judgment', by: 'r'.repeat(513), text: 'x' }]; });
  bad(wire => { wire.order.owes[0]!.reasons = [{ at: 1, action: 'reject', kind: 'judgment', by: 'r', text: 'x', requested: 'd'.repeat(4097) }]; });
  bad(wire => { (wire as unknown as Record<string, unknown>).feedback = 'omitted-v1'; });
  assert.throws(() => parseTrustedReferenceV2({ ...available(), protocol: 'trusted-reference-read-v1' }, expected));
  assert.throws(() => parseTrustedReferenceV2({ ...available(), extra: true }, expected));
  assert.throws(() => parseTrustedReferenceV2({ protocol: 'trusted-reference-read-v2', state: 'unsupported-feedback', ...expected }, expected));
  for (const state of ['unavailable', 'stale', 'denied', 'routing-unsupported'] as const) {
    assert.deepEqual(parseTrustedReferenceV2({ protocol: 'trusted-reference-read-v2', state, ...expected }, expected),
      { protocol: 'trusted-reference-read-v2', state, ...expected });
  }
});

test('worker-owned HTTPS POST binds bearer/body, refuses redirect, old Service, and non-no-store response', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trusted-v2-https-'));
  try {
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert],
    { stdio: 'ignore' });
    let status = 200;
    let cache = 'no-store';
    let wire: unknown = available();
    let calls = 0;
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      calls++;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      assert.equal(req.url, '/api/reference_order/v2');
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer worker-secret');
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), expected);
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': cache,
	...(status === 429 ? { 'retry-after': '3' } : {}),
	...(status === 302 ? { location: 'https://elsewhere.example/steal' } : {}) });
      res.end(JSON.stringify(wire));
    });
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const reader = createTrustedReferenceV2Reader({ origin: `https://localhost:${address.port}`,
	expected, getToken: async () => 'worker-secret', trustedCa: readFileSync(cert) });
      assert.deepEqual(await reader.read(), available());
      status = 302;
      await assert.rejects(reader.read(), (error: unknown) => error instanceof TrustedReferenceTransportError
	&& error.detail === 'HTTP 302' && !error.retryable);
      assert.equal(calls, 2, 'redirect target must never receive the bearer');
      for (const candidate of [401, 403, 404, 408, 429, 502, 503, 504]) {
	status = candidate;
	await assert.rejects(reader.read(), (error: unknown) => error instanceof TrustedReferenceTransportError
	  && error.detail === `HTTP ${candidate}` && error.retryable === (candidate >= 408)
	  && error.retryAfterMs === (candidate === 429 ? 3000 : undefined));
      }
      status = 200;
      wire = { ...available(), protocol: 'trusted-reference-read-v1' };
      await assert.rejects(reader.read());
      wire = available();
      cache = 'max-age=60';
      await assert.rejects(reader.read());
      cache = 'no-store';
      const child = available();
      child.workflow = 'wf_child';
      child.order.workflow = child.workflow;
      wire = child;
      const childReader = createTrustedReferenceV2Reader({ origin: `https://localhost:${address.port}`,
	expected, getToken: async () => 'worker-secret', trustedCa: readFileSync(cert) });
      assert.deepEqual(await childReader.read(), child);
      wire = { ...child, order: { ...child.order, workflow: expected.workflow } };
      await assert.rejects(childReader.read(), /order malformed/);
      wire = { ...child, workflow: 'wf_changed', order: { ...child.order, workflow: 'wf_changed' } };
      await assert.rejects(childReader.read(), /canonical workflow changed/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('v2 reader construction refuses plaintext, credential-bearing origins, and unbound ids', () => {
  for (const origin of ['http://hub.example', 'https://token@hub.example', 'https://hub.example/path']) {
    assert.throws(() => createTrustedReferenceV2Reader({ origin, expected, getToken: async () => 'secret' }));
  }
  assert.throws(() => createTrustedReferenceV2Reader({ origin: 'https://hub.example',
    expected: { workflow: 'wf', run: '' }, getToken: async () => 'secret' }));
});

test('local v2 gate admits optional absence/present human input while keeping producer proof scope exact', async () => {
  const step = { name: 'planner', consumes: [parseConsume('optional'), parseConsume('produced')],
    produces: [parseProduce('plan')], on: ['inputsGreen'] } as StepDef;
  const raw = available();
  raw.order.inputs.push('produced');
  raw.order.consumedFingerprint!.produced = 2;
  raw.order.consumes = { produced: { answer: 42 } };
  raw.order.consumesProof = JSON.stringify({ produced: 'signed-envelope' });
  raw.inputs.push({ path: 'produced', version: 2, present: true, value: { answer: 42 } });
  let verified = 0;
  const gate = (response: TrustedReferenceV2) => bindTrustedReferenceV2({ response,
    expected: { ...expected, defDigest: 'a'.repeat(64), step: 'planner', key: '' }, step,
    declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {},
    consumedVerifier: async order => {
      verified++;
      assert.deepEqual(order.consumes, { produced: { answer: 42 } });
      assert.deepEqual(order.consumedFingerprint, { produced: 2 });
      assert.deepEqual(JSON.parse(order.consumesProof!), { produced: 'signed-envelope' });
      return { ok: true, order, warnings: [] };
    },
  });
  assert.equal((await gate(parseTrustedReferenceV2(raw, expected) as TrustedReferenceV2)).ok, true);
  const present = structuredClone(raw);
  present.inputs[0] = { path: 'optional', version: 1, present: true, value: { choice: 'human' } };
  present.order.consumes.optional = { choice: 'human' };
  assert.equal((await gate(parseTrustedReferenceV2(present, expected) as TrustedReferenceV2)).ok, true);
  assert.equal(verified, 2);
  const advisory = structuredClone(present);
  advisory.order.consumesProof = JSON.stringify({ produced: 'signed-envelope', optional: 'human-advisory' });
  assert.deepEqual(await gate(parseTrustedReferenceV2(advisory, expected) as TrustedReferenceV2),
    { ok: false, reason: 'producer-proof-map-mismatch' });
  assert.equal(verified, 2);
  const changed = structuredClone(present);
  changed.inputs[0]!.value = { choice: 'forged' };
  assert.deepEqual(await gate(parseTrustedReferenceV2(changed, expected) as TrustedReferenceV2),
    { ok: false, reason: 'witness-value-mismatch' });
  const extraAbsent = structuredClone(raw);
  extraAbsent.order.inputs.push('unconsumed-optional');
  extraAbsent.order.consumedFingerprint!['unconsumed-optional'] = 1;
  extraAbsent.inputs.push({ path: 'unconsumed-optional', version: 1, present: false });
  const extraGate = await bindTrustedReferenceV2({ response: parseTrustedReferenceV2(extraAbsent, expected) as TrustedReferenceV2,
    expected: { ...expected, defDigest: 'a'.repeat(64), step: 'planner', key: '' }, step,
    declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false },
      { name: 'unconsumed-optional', producer: 'human', seedOwed: false }], callsProducers: {},
    consumedVerifier: async order => ({ ok: true, order, warnings: [] }) });
  assert.deepEqual(extraGate, { ok: false, reason: 'order-structure-mismatch' });
});

test('local v2 gate retains map/cause structure and unconsumed dotted cwd source', async () => {
  const base = available();
  const step = { name: 'planner', consumes: [parseConsume('optional')], produces: [parseProduce('plan')],
    workdirFrom: 'settings.env.cwd', on: ['inputsGreen'] } as StepDef;
  const declaredInputs = [{ name: 'optional', producer: 'human', seedOwed: false },
    { name: 'settings', producer: 'human', seedOwed: false }];
  base.order.workdir = '/tmp/allowed';
  base.workdirInput = { stem: 'settings', version: 3, value: { env: { cwd: '/tmp/allowed' } } };
  const gate = (raw: unknown) => bindTrustedReferenceV2({ response: parseTrustedReferenceV2(raw, expected) as TrustedReferenceV2,
    expected: { ...expected, defDigest: 'a'.repeat(64), step: 'planner', key: '' }, step, declaredInputs,
    consumedVerifier: async order => ({ ok: true, order, warnings: [] }), callsProducers: {} });
  assert.equal((await gate(base)).ok, true);
  const moved = structuredClone(base);
  moved.workdirInput = { stem: 'settings', version: 4, value: { env: { cwd: '/tmp/elsewhere' } } };
  assert.deepEqual(await gate(moved), { ok: false, reason: 'workdir-value-mismatch' });
  const absent = structuredClone(base);
  absent.workdirInput = undefined;
  assert.deepEqual(await gate(absent), { ok: false, reason: 'workdir-witness-mismatch' });
  const wrongCause = structuredClone(base);
  wrongCause.order.cause = 'idle';
  assert.deepEqual(await gate(wrongCause), { ok: false, reason: 'order-structure-mismatch' });
  const mapStep = { ...step, consumes: [parseConsume('rows[$i]')], workdirFrom: undefined } as StepDef;
  const mapOrder = structuredClone(base);
  mapOrder.order.inputs = ['rows[2]'];
  mapOrder.order.consumedFingerprint = { 'rows[2]': 2 };
  mapOrder.order.consumes = { 'rows[2]': { value: 1 } };
  mapOrder.inputs = [{ path: 'rows[2]', version: 2, present: true, value: { value: 1 } }];
  mapOrder.order.workdir = undefined;
  mapOrder.workdirInput = undefined;
  assert.equal((await bindTrustedReferenceV2({ response: parseTrustedReferenceV2(mapOrder, expected) as TrustedReferenceV2,
    expected: { ...expected, defDigest: 'a'.repeat(64), step: 'planner', key: '' }, step: mapStep,
    declaredInputs: [], consumedVerifier: async order => ({ ok: true, order, warnings: [] }), callsProducers: {} })).ok, false);
});

test('v2 admission refuses forged private modifier and roster fields absent from direct Service witness', async () => {
  const direct = available();
  const step = { name: 'planner', consumes: [parseConsume('optional')], produces: [parseProduce('plan')] } as StepDef;
  const admission = createTrustedInputV2Admission({ reader: { read: async () => direct }, expected,
    instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step }),
      resolveHostedStep: async () => ({ ok: true, step, inputNames: ['optional'],
	declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {} }) },
    consumedVerifier: async order => ({ ok: true, order, warnings: [] }) });
  const privateOrder: typeof direct.order = { ...direct.order,
    owes: [{ path: 'plan', version: 1, reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  assert.equal((await admission.observe(privateOrder)).ok, true);
  assert.deepEqual(await admission.observe({ ...privateOrder, modifier: 'deep' }),
    { ok: false, reason: 'private-order-v2-mismatch' });
  assert.deepEqual(await admission.observe({ ...privateOrder, capabilities: ['build'], crews: ['other'] }),
    { ok: false, reason: 'private-order-v2-mismatch' });
  assert.equal((await admission.observe({ ...privateOrder, consumesProof: '{"optional":"human-advisory"}' })).ok, true);
  assert.deepEqual(await admission.observe({ ...privateOrder, consumesProof: '{"producer":"forged"}' }),
    { ok: false, reason: 'private-order-producer-proof-mismatch' });
  assert.deepEqual(await admission.observe({ ...privateOrder, workdir: '/forged' }),
    { ok: false, reason: 'private-order-v2-mismatch' });
});

test('v2 admission keeps the ordinary backward-clock refusal and rejects nonfinite elapsed time', async () => {
  const direct = available();
  const step = { name: 'planner', consumes: [parseConsume('optional')],
    produces: [parseProduce('plan')] } as StepDef;
  const base = { reader: { read: async () => direct }, expected,
    instructions: { resolveCommand: async () => ({ ok: false as const,
      kind: 'unknown-step' as const, reason: 'unused' }),
    resolveStep: async () => ({ ok: true as const, step }),
    resolveHostedStep: async () => ({ ok: true as const, step,
      inputNames: ['optional'], declaredInputs: [
	{ name: 'optional', producer: 'human' as const, seedOwed: false }], callsProducers: {} }) },
    consumedVerifier: async (order: typeof direct.order) => ({ ok: true as const, order, warnings: [] }) };
  const privateOrder = { ...direct.order, owes: [{ path: 'plan', version: 1,
    reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  let wallCalls = 0;
  assert.deepEqual(await createTrustedInputV2Admission({ ...base,
    now: () => wallCalls++ === 0 ? 1_000 : 999,
    elapsedNow: () => 10 }).observe(privateOrder), { ok: false, reason: 'observation-expired' });
  let monotonicCalls = 0;
  assert.deepEqual(await createTrustedInputV2Admission({ ...base,
    now: () => 1_000,
    elapsedNow: () => monotonicCalls++ === 0 ? 10 : Number.NaN }).observe(privateOrder),
  { ok: false, reason: 'observation-expired' });
});

test('authoritative v2 offer admits a locally allowed modifier and exact Service roster', async () => {
  const direct = available();
  direct.order.capabilities = ['build:deep'];
  direct.order.crews = ['builders'];
  direct.order.modifier = 'deep';
  const local = { name: 'planner', consumes: [parseConsume('optional')], produces: [parseProduce('plan')],
    capabilities: ['build'], escalation: { after: 2, modifier: 'deep' } } as StepDef;
  const admission = createTrustedInputV2Admission({ reader: { read: async () => direct }, expected,
    instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step: local }),
      resolveHostedStep: async () => ({ ok: true, step: local, inputNames: ['optional'],
	declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {},
	allowedModifiers: ['deep'] }) },
    consumedVerifier: async order => ({ ok: true, order, warnings: [] }) });
  const privateOrder: typeof direct.order = { ...direct.order,
    owes: [{ path: 'plan', version: 1, reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  assert.equal((await admission.observe(privateOrder)).ok, true);
  assert.deepEqual(await admission.observe({ ...privateOrder, crews: ['other'] }),
    { ok: false, reason: 'private-order-v2-mismatch' });
  direct.order.escalated = true;
  privateOrder.escalated = true;
  assert.equal((await admission.observe(privateOrder)).ok, true);
  direct.order.modifier = 'unknown';
  privateOrder.modifier = 'unknown';
  assert.deepEqual(await admission.observe(privateOrder),
    { ok: false, reason: 'local-offer-structure-mismatch' });
});

test('a real capability claim remains unsupported until Service v2 witnesses the offer', async () => {
  const definition = def('capability-v2', [input('proposal')],
    [testStep({ name: 'planner', consumes: ['proposal'], produces: ['plan'], capabilities: ['build'] })]);
  const store = openStore(':memory:');
  try {
    const engine = new Engine(store, () => definition);
    const workflow = engine.createInstance(definition.name);
    const privateOrder = engine.tick(workflow, { now: 0, capabilities: ['build'] }).orders[0]!;
    assert.deepEqual(privateOrder.capabilities, ['build']);
    const { capabilities: _unwitnessed, ...projected } = privateOrder;
    const admission = createTrustedInputV2Admission({
      reader: { read: async () => ({ protocol: 'trusted-reference-read-v2', state: 'available',
	workflow, run: privateOrder.run, order: projected, inputs: [], lease: { claimed: true } }) as TrustedReferenceV2 },
      expected: { workflow, run: privateOrder.run },
      instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
	resolveStep: async () => ({ ok: true, step: definition.steps[0]! }),
	resolveHostedStep: async () => ({ ok: true, step: definition.steps[0]!, inputNames: ['proposal'],
	  declaredInputs: definition.inputs, callsProducers: {} }) },
      consumedVerifier: async order => ({ ok: true, order, warnings: [] }),
    });
    assert.deepEqual(await admission.observe(privateOrder),
      { ok: false, reason: 'private-order-v2-mismatch' });
  } finally { store.close(); }
});

// Exercise the existing reader over real TLS. Advancing/frozen wall time must
// never extend its credential-plus-request budget or admit an expired reply.
for (const phase of ['before-post', 'after-post', 'frozen-wall'] as const) {
  test(`v2 reader deadline fences ${phase} clock movement over HTTPS`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trusted-v2-clock-'));
    let server: ReturnType<typeof createServer> | undefined;
    try {
      const key = join(dir, 'key.pem');
      const cert = join(dir, 'cert.pem');
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
	'-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert],
      { stdio: 'ignore' });
      let calls = 0;
      server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
	calls++;
	assert.equal(req.headers.authorization, 'Bearer worker-secret');
	for await (const _chunk of req) { /* consume the fixed POST */ }
	res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
	res.end(JSON.stringify(available()));
      });
      await new Promise<void>(resolve => server!.listen(0, 'localhost', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      let wallReads = 0;
      let elapsedReads = 0;
      const options = { origin: `https://localhost:${address.port}`, expected,
	getToken: async () => 'worker-secret', trustedCa: readFileSync(cert),
	now: () => {
	  const n = wallReads++;
	  return phase === 'before-post' && n > 0 || phase === 'after-post' && n > 1 ? 999 : 1_000;
	},
	elapsedNow: () => phase === 'frozen-wall' && elapsedReads++ > 0 ? 5_000 : 0,
      };
      await assert.rejects(createTrustedReferenceV2Reader(options).read(), /deadline|clock|transport/);
      assert.equal(calls, phase === 'after-post' ? 1 : 0,
	'no bearer POST after the credential budget or clock fence fails');
    } finally {
      if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('v2 admission refuses its wall deadline after local verification even with unchanged elapsed time', async () => {
  const direct = available();
  const local = { name: 'planner', consumes: [parseConsume('optional')],
    produces: [parseProduce('plan')] } as StepDef;
  const privateOrder = { ...direct.order, owes: [{ path: 'plan', version: 1,
    reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  for (const delta of [4_999, 5_000, 5_001]) {
    let wall = 1_000;
    const admission = createTrustedInputV2Admission({ expected,
      reader: { read: async () => direct }, now: () => wall, elapsedNow: () => 10,
      instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
	resolveStep: async () => ({ ok: true, step: local }),
	resolveHostedStep: async () => ({ ok: true, step: local,
	  declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {} }) },
      consumedVerifier: async (order, options) => {
	assert.equal(options.hardRule, true);
	wall += delta;
	return { ok: true, order, warnings: [] };
      } });
    const result = await admission.observe(privateOrder);
    if (delta < 5_000) {
      assert.equal(result.ok, true);
      if (result.ok) assert.ok(result.expiresAt > wall);
    } else assert.deepEqual(result, { ok: false, reason: 'observation-expired' });
  }
});

test('a late native judge witness is refused and can only retry with fresh held authority', async () => {
  const direct = available();
  const step = { name: 'planner.plan.judges.source-binding', judges: 'plan', produces: [],
    consumes: [parseConsume('plan')] } as unknown as StepDef;
  Object.assign(direct.order, { step: step.name, judge: 'plan', inputs: ['plan'],
    consumes: { plan: 'review target' }, consumedFingerprint: { plan: 1 },
    owes: [{ path: 'plan', version: 1, reasons: [], judgmentRejects: 0, schemaRejects: 0 }],
    consumesProof: JSON.stringify({ plan: 'producer-envelope' }) });
  direct.inputs = [{ path: 'plan', version: 1, present: true, value: 'review target' }];
  let wall = 1_000;
  let elapsed = 0;
  let checks = 0;
  let leaseClosed = false;
  const admission = createTrustedInputV2Admission({ expected,
    now: () => wall, elapsedNow: () => elapsed,
    reader: { async read() {
	return leaseClosed ? { protocol: direct.protocol, state: 'unavailable', ...expected } : direct;
    } },
    instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step }),
      resolveHostedStep: async () => ({ ok: true, step, declaredInputs: [], callsProducers: {} }) },
    async consumedVerifier(order) {
      ++checks;
      if (checks === 1 || checks === 2) wall += 5_001;
      if (checks === 2) elapsed += 5_001;
      return { ok: true, order, warnings: [] };
    },
  });
  assert.deepEqual(await admission.observe(direct.order), { ok: false, reason: 'observation-expired' });
  assert.deepEqual(await admission.observe(direct.order), {
    ok: false, reason: 'observation-expired', retryableObservation: true,
  });
  assert.equal((await admission.observe(direct.order)).ok, true);
  leaseClosed = true;
  assert.deepEqual(await admission.observe(direct.order), { ok: false, reason: 'service-unavailable' });
  assert.equal(checks, 3);
});

test('slow native rework takes a fresh witness for the same child, rechecks its proof, and preserves real reasons', async (t) => {
  const cases = {
    unchanged: undefined,
    inputMoved: 'claim-input-observation-changed',
    childMoved: 'claim-input-observation-changed',
    owedMoved: 'claim-input-observation-changed',
    reasonMoved: 'claim-input-observation-changed',
    leaseClosed: 'service-unavailable',
    freshReadExpired: 'observation-expired',
    proofRevoked: 'producer-proof-refused',
    onlyWallExpired: 'observation-expired',
  };
  for (const [scenario, refusal] of Object.entries(cases)) {
    await t.test(scenario, async () => {
      const reworkReason = { at: 100, action: 'reject', kind: 'judgment', by: 'reviewer', text: 'fix missing test' };
      const direct = available();
      direct.workflow = direct.order.workflow = 'wf_child';
      direct.order.owes = [{ path: 'plan', version: 1, judgmentRejects: 1, schemaRejects: 0, reasons: [reworkReason] }];
      const step = { name: 'planner', consumes: [parseConsume('optional')],
	produces: [parseProduce('plan')] } as StepDef;
      const privateOrder = { ...direct.order, owes: [{ path: 'plan', version: 1,
	reasons: [reworkReason], judgmentRejects: 1, schemaRejects: 0 }] };
      let wall = 1_000;
      let elapsed = 0;
      let reads = 0;
      let proofs = 0;
      const advance = (ms: number) => { wall += ms; elapsed += ms; };
      const admission = createTrustedInputV2Admission({ expected,
	now: () => wall, elapsedNow: () => elapsed,
	reader: { async read() {
	  if (++reads === 1) return direct;
	  advance(scenario === 'freshReadExpired' ? 5_000 : 100);
	  if (scenario === 'leaseClosed') return { protocol: direct.protocol, state: 'unavailable', ...expected };
	  const next = structuredClone(direct);
	  if (scenario === 'inputMoved') next.inputs[0]!.version = next.order.consumedFingerprint!.optional = 2;
	  if (scenario === 'owedMoved') next.order.owes[0]!.version = 2;
	  if (scenario === 'reasonMoved') next.order.owes[0]!.reasons[0]!.text = 'mutated feedback';
	  if (scenario === 'childMoved') next.workflow = next.order.workflow = 'wf_other';
	  return next;
	} },
	instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
	  resolveStep: async () => ({ ok: true, step }),
	  async resolveHostedStep(order) {
	    assert.equal(reads, 1, 'the Service establishes the canonical claim before local resolution');
	    assert.equal(order.workflow, 'wf_child');
	    if (scenario === 'onlyWallExpired') wall += 5_100;
	    else advance(5_100);
	    return { ok: true, step, declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {} };
	  },
	},
	async consumedVerifier(order, options) {
	  assert.equal(options.hardRule, true);
	  assert.equal(order.workflow, 'wf_child');
	  assert.deepEqual(order.owes[0]!.reasons, [], 'reasons are stripped only for consumedVerifier');
	  if (++proofs === 2 && scenario === 'proofRevoked') return { ok: false, reason: 'revoked' };
	  return { ok: true, order, warnings: [] };
	},
      });
      const result = await admission.observe(privateOrder);
      if (refusal !== undefined) assert.deepEqual(result, { ok: false, reason: refusal });
      else {
	assert(result.ok);
	assert.equal(proofs, 2);
	assert.equal(result.observedAt, 6_100);
	assert.equal(result.expiresAt, 11_100);
	assert.equal(result.order.owes[0]!.judgmentRejects, 1);
	assert.deepEqual(result.order.owes[0]!.reasons, [reworkReason]);
      }
      assert.equal(reads, scenario === 'onlyWallExpired' ? 1 : 2);
    });
  }
});

test('v2 admission refuses privateOrder/v2 feedback mismatch and binds real feedback in packetDigest', async () => {
  const direct = available();
  const reasonA = { at: 100, action: 'reject', kind: 'judgment', by: 'reviewer', text: 'reason A' };
  const reasonB = { at: 200, action: 'reject', kind: 'judgment', by: 'reviewer', text: 'reason B' };
  direct.order.owes = [{ path: 'plan', version: 2, judgmentRejects: 1, schemaRejects: 0, reasons: [reasonA] }];
  const step = { name: 'planner', consumes: [parseConsume('optional')], produces: [parseProduce('plan')] } as StepDef;
  const makeAdmission = (wire: TrustedReferenceV2, hardRule?: boolean) => createTrustedInputV2Admission({
    expected,
    hardRule,
    reader: { read: async () => wire },
    instructions: {
      resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step }),
      resolveHostedStep: async () => ({ ok: true, step, declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {} }),
    },
    consumedVerifier: async (order, options) => {
      if (hardRule === false) assert.equal(options.hardRule, false);
      return { ok: true, order, warnings: [] };
    },
  });
  const matching = await makeAdmission(direct, false).observe({ ...direct.order });
  assert.equal(matching.ok, true);
  if (matching.ok) {
    assert.deepEqual(matching.order.owes[0]!.reasons, [reasonA]);
  }
  const mismatched = await makeAdmission(direct).observe({
    ...direct.order,
    owes: [{ path: 'plan', version: 2, judgmentRejects: 1, schemaRejects: 0, reasons: [reasonB] }],
  });
  assert.deepEqual(mismatched, { ok: false, reason: 'private-order-v2-mismatch' });

  const directB = structuredClone(direct);
  directB.order.owes[0]!.reasons = [reasonB];
  const matchingB = await makeAdmission(directB).observe({ ...directB.order });
  assert.equal(matchingB.ok, true);
  if (matching.ok && matchingB.ok) {
    assert.notEqual(matching.packetDigest, matchingB.packetDigest, 'packetDigest commits to rework feedback');
  }
});

test('bindTrustedReferenceV2 returns intact owes and always forces hardRule:true on command steps', async () => {
  const reworkReason = { at: 42, action: 'reject', kind: 'judgment', by: 'reviewer', text: 'fix it' };
  const wire = available();
  wire.order.owes = [{ path: 'plan', version: 2, judgmentRejects: 1, schemaRejects: 0, reasons: [reworkReason] }];
  const agentStep = { name: 'planner', consumes: [parseConsume('optional')], produces: [parseProduce('plan')] } as StepDef;
  const cmdStep = { ...agentStep, executor: 'command', command: 'echo ok' } as StepDef;

  const seenHardRules: boolean[] = [];
  const boundAgent = await bindTrustedReferenceV2({
    response: wire,
    expected: { ...expected, defDigest: wire.order.defDigest, step: 'planner', key: '' },
    step: agentStep,
    declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }],
    callsProducers: {},
    hardRule: false,
    consumedVerifier: async (order, opts) => {
      seenHardRules.push(opts.hardRule);
      assert.deepEqual(order.owes[0]!.reasons, []);
      return { ok: true, order, warnings: [] };
    },
  });
  assert.equal(boundAgent.ok, true);
  if (boundAgent.ok) {
    assert.equal(boundAgent.order.owes[0]!.judgmentRejects, 1);
    assert.deepEqual(boundAgent.order.owes[0]!.reasons, [reworkReason]);
  }

  const boundCmd = await bindTrustedReferenceV2({
    response: wire,
    expected: { ...expected, defDigest: wire.order.defDigest, step: 'planner', key: '' },
    step: cmdStep,
    declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }],
    callsProducers: {},
    hardRule: false,
    consumedVerifier: async (order, opts) => {
      seenHardRules.push(opts.hardRule);
      return { ok: true, order, warnings: [] };
    },
  });
  assert.equal(boundCmd.ok, true);
  assert.deepEqual(seenHardRules, [false, true]);
});


test('pre-cancelled v2 reader does not resolve a credential or start HTTPS', async () => {
  let credentials = 0;
  const reader = createTrustedReferenceV2Reader({ origin: 'https://localhost', expected,
    getToken: async () => { credentials++;return 'local-test-token'; } });
  const cancellation = new AbortController();
  cancellation.abort();
  await assert.rejects(reader.read(cancellation.signal), /abort/i);
  assert.equal(credentials, 0);
});

for (const phase of ['local', 'producer'] as const) {
  test(`cancelled v2 ${phase} verification cannot return or pin a later admission`, async () => {
    const direct = available();
    const cancellation = new AbortController();
    let cancel = true;
    const local = { name: 'planner', consumes: [parseConsume('optional')],
      produces: [parseProduce('plan')] } as StepDef;
    const admission = createTrustedInputV2Admission({ reader: { read: async () => direct }, expected,
      instructions: { resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
	resolveStep: async () => ({ ok: true, step: local }),
	resolveHostedStep: async () => {
	  if (cancel && phase === 'local') cancellation.abort();
	  return { ok: true, step: local, inputNames: ['optional'],
	    declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }], callsProducers: {} };
	} },
      consumedVerifier: async (order, options) => {
	assert.equal(options.hardRule, true);
	if (cancel && phase === 'producer') cancellation.abort();
	return { ok: true, order, warnings: [] };
      } });
    const privateOrder = { ...direct.order, owes: [{ path: 'plan', version: 1,
      reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
    await assert.rejects(admission.observe(privateOrder, cancellation.signal), /abort/i);
    cancel = false;
    assert.equal((await admission.observe(privateOrder)).ok, true);
  });
}

test('v2 admission keeps packetDigest stable across same-claim engine schema rejections while still verifying private/v2 parity and pinning immutable fields', async () => {
  const base = available();
  const step = { name: 'planner', consumes: [parseConsume('optional')], produces: [parseProduce('plan')] } as StepDef;
  const makeAdmission = (wire: TrustedReferenceV2) => createTrustedInputV2Admission({
    expected,
    hardRule: false,
    reader: { read: async () => wire },
    instructions: {
      resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step }),
      resolveHostedStep: async () => ({
        ok: true,
        step,
        declaredInputs: [{ name: 'optional', producer: 'human', seedOwed: false }],
        callsProducers: {},
      }),
    },
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  });

  const before = await makeAdmission(base).observe({ ...base.order });
  assert.equal(before.ok, true);

  // Same claim after an engine validation schema rejection: schemaRejects++ and schema-reject reason appended.
  const afterSchemaReject = structuredClone(base);
  const schemaReason = {
    at: 500,
    action: 'schema-reject' as const,
    kind: 'validation' as const,
    by: 'engine',
    text: 'missing required property "summary"',
  };
  afterSchemaReject.order.owes = [
    { path: 'plan', version: 1, judgmentRejects: 0, schemaRejects: 1, reasons: [schemaReason] },
  ];

  // privateOrder still MUST agree with Service v2 on schemaRejects / reasons!
  const spoofedPrivate = await makeAdmission(afterSchemaReject).observe({ ...base.order });
  assert.deepEqual(spoofedPrivate, { ok: false, reason: 'private-order-v2-mismatch' });

  // When privateOrder and Service v2 agree, packetDigest stays identical to before.
  const matchedAfter = await makeAdmission(afterSchemaReject).observe({ ...afterSchemaReject.order });
  assert.equal(matchedAfter.ok, true);
  if (before.ok && matchedAfter.ok) {
    assert.equal(matchedAfter.packetDigest, before.packetDigest);
    assert.equal(matchedAfter.witnessDigest, before.witnessDigest);
  }

  // Mutating ANY immutable field (input value, owed version, judgmentRejects, non-engine reason) MUST change packetDigest.
  const mutatedInput = structuredClone(afterSchemaReject);
  mutatedInput.order.consumes = { optional: 'tampered' };
  mutatedInput.inputs = [{ path: 'optional', version: 1, present: true, value: 'tampered' }];
  const resMutatedInput = await makeAdmission(mutatedInput).observe({ ...mutatedInput.order });
  assert.equal(resMutatedInput.ok, true);

  const mutatedJudgment = structuredClone(afterSchemaReject);
  mutatedJudgment.order.owes[0]!.judgmentRejects = 1;
  const resMutatedJudgment = await makeAdmission(mutatedJudgment).observe({ ...mutatedJudgment.order });
  assert.equal(resMutatedJudgment.ok, true);

  const mutatedForgedReason = structuredClone(afterSchemaReject);
  mutatedForgedReason.order.owes[0]!.reasons = [
    ...mutatedForgedReason.order.owes[0]!.reasons,
    { at: 501, action: 'schema-reject', kind: 'validation', by: 'untrusted-actor', text: 'forged' },
  ];
  const resMutatedForged = await makeAdmission(mutatedForgedReason).observe({ ...mutatedForgedReason.order });
  assert.equal(resMutatedForged.ok, true);

  const mutatedRequestedSchemaReason = structuredClone(afterSchemaReject);
  mutatedRequestedSchemaReason.order.owes[0]!.reasons = [
    ...mutatedRequestedSchemaReason.order.owes[0]!.reasons,
    { at: 502, action: 'schema-reject', kind: 'validation', by: 'engine', text: 'escalate', requested: 'deep' },
  ];
  const resMutatedRequested = await makeAdmission(mutatedRequestedSchemaReason).observe({
    ...mutatedRequestedSchemaReason.order,
  });
  assert.equal(resMutatedRequested.ok, true);

  if (before.ok && resMutatedInput.ok && resMutatedJudgment.ok && resMutatedForged.ok && resMutatedRequested.ok) {
    assert.notEqual(resMutatedInput.packetDigest, before.packetDigest);
    assert.notEqual(resMutatedJudgment.packetDigest, before.packetDigest);
    assert.notEqual(resMutatedForged.packetDigest, before.packetDigest);
    assert.notEqual(resMutatedRequested.packetDigest, before.packetDigest);
  }
});
