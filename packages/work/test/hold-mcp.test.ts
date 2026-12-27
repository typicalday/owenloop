import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { dsseVerifySubmission, valueDigestHex } from '../../../src/crypto/index.ts';
import { publicKeyDescriptor } from '../../../src/crypto/keys.ts';
import { resetSshKeygenProbe } from '../../../src/crypto/ssh.ts';
import type { SshProcessAdapter } from '../../../src/crypto/ssh.ts';
import { createHoldMcp } from '../src/hold/mcp.ts';
import { createTrustedInputV2Admission } from '../src/hosted/trusted-input-admission.ts';
import { parseTrustedReferenceV2 } from '../src/hosted/trusted-reference-v2.ts';
import { validModelOrderFields } from '../src/order-definition-binding.ts';
import { buildDef } from '../../../src/defs.ts';
import type { SubmissionKeyManager } from '../src/submit-proof.ts';
import type { HubClient } from '../src/hub/client.ts';
import {
  HubError,
  type CollectionReserveRequest,
  type CollectionReserveResponse,
  type CollectionSubmitRequest,
  type CollectionSubmitResponse,
  type GetOrderResponse,
} from '../src/hub/types.ts';
import type { ToolCallContext, ToolRegistration } from '../src/mcp/server.ts';

// ---- fakes ------------------------------------------------------------------

interface Call {
  verb: string;
  arg?: unknown;
}

interface HubCfg {
  getOrder?: GetOrderResponse | Error | Array<GetOrderResponse | Error>;
  submit?: { outcome?: string; closed?: boolean } | Error | Array<{ outcome?: string; closed?: boolean } | Error>;
  reserveCollection?:
    | Partial<CollectionReserveResponse>
    | Error
    | ((req: CollectionReserveRequest, attempt: number) => CollectionReserveResponse | Promise<CollectionReserveResponse>);
  submitCollection?:
    | Partial<CollectionSubmitResponse>
    | Error
    | ((req: CollectionSubmitRequest, attempt: number) => CollectionSubmitResponse | Promise<CollectionSubmitResponse>);
  reject?: { ok?: boolean; closed?: boolean } | Error;
  ask?: { ok?: boolean; closed?: boolean } | Error;
  putFileArtifact?: Error;
}

const PUB_TEXT = readFileSync(new URL('../../../test/fixtures/crypto/fixture-key.pub', import.meta.url), 'utf8');
const PUBLIC_KEY = publicKeyDescriptor(PUB_TEXT);
const SIGNING_REF = { origin: 'https://hub.example.test', kind: 'machine' as const, id: 'local' };
const ARMOR = '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n';

function signingKeys(path = '/fake/private-key'): SubmissionKeyManager {
  return {
    resolveRef: () => SIGNING_REF,
    inspect: async () => ({ exists: true, source: 'generated', backend: 'file', publicKey: PUBLIC_KEY }),
    withSigningKey: async (_ref, callback) => callback(path),
  };
}

function fakeSshProcess(): SshProcessAdapter {
  return {
    probe: () => ({ status: 255, stderr: Buffer.from('No principal matched\\n') }),
    async run(_cmd, args) {
      const stdout = args[0] === '-y' && args[1] === '-f' ? PUB_TEXT : ARMOR;
      return { status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), timedOut: false, truncated: false };
    },
  };
}

afterEach(() => {
  resetSshKeygenProbe();
});

function mockHub(cfg: HubCfg): { hub: HubClient; calls: Call[] } {
  const calls: Call[] = [];
  let getOrderIdx = 0;
  let submitIdx = 0;
  let reserveIdx = 0;
  let submitCollectionIdx = 0;
  const hub = {
    async getOrder(req: unknown) {
      calls.push({ verb: 'get_order', arg: req });
      const configured = cfg.getOrder ?? defaultOrderResponse();
      const r = Array.isArray(configured)
	? configured[Math.min(getOrderIdx++, configured.length - 1)]!
	: configured;
      if (r instanceof Error) throw r;
      return r;
    },
    async submit(req: unknown) {
      calls.push({ verb: 'submit', arg: req });
      const configured = cfg.submit ?? { outcome: 'accepted' };
      const s = Array.isArray(configured)
	? configured[Math.min(submitIdx++, configured.length - 1)]!
	: configured;
      if (s instanceof Error) throw s;
      return { text: 'ok', outcome: s.outcome, closed: s.closed };
    },
    ...(cfg.reserveCollection !== undefined
      ? {
          async reserveCollection(req: CollectionReserveRequest) {
            calls.push({ verb: 'reserve_collection', arg: req });
            const attempt = reserveIdx++;
            const configured = cfg.reserveCollection!;
            if (typeof configured === 'function') return configured(req, attempt);
            if (configured instanceof Error) throw configured;
            const index = configured.index ?? attempt;
            const stem = req.path.replace(/\.sealed$/, '');
            return {
              text: configured.text ?? 'reserved',
              ok: true as const,
              index,
              memberPath: configured.memberPath ?? `${stem}[${index}]`,
              sealPath: configured.sealPath ?? req.path,
              sealVersion: configured.sealVersion ?? 1,
              replayed: configured.replayed ?? false,
            };
          },
        }
      : {}),
    ...(cfg.submitCollection !== undefined
      ? {
          async submitCollection(req: CollectionSubmitRequest) {
            calls.push({ verb: 'submit_collection', arg: req });
            const attempt = submitCollectionIdx++;
            const configured = cfg.submitCollection!;
            if (typeof configured === 'function') return configured(req, attempt);
            if (configured instanceof Error) throw configured;
            return {
              text: configured.text ?? 'ok',
              outcome: configured.outcome ?? 'green',
              closed: configured.closed ?? (req.done !== false),
              conditionApplied: configured.conditionApplied ?? ('collection-reserve-v1' as const),
              ...(configured.emittedPath !== undefined ? { emittedPath: configured.emittedPath } : {}),
              ...(configured.sealedPath !== undefined ? { sealedPath: configured.sealedPath } : {}),
              ...(configured.replayed !== undefined ? { replayed: configured.replayed } : {}),
            };
          },
        }
      : {}),
    async reject(req: unknown) {
      calls.push({ verb: 'reject', arg: req });
      const s = cfg.reject ?? { ok: true };
      if (s instanceof Error) throw s;
      return { text: 'ok', ok: s.ok ?? true, closed: s.closed };
    },
    async ask(req: unknown) {
      calls.push({ verb: 'ask', arg: req });
      const s = cfg.ask ?? { ok: true };
      if (s instanceof Error) throw s;
      return { text: 'ok', ok: s.ok ?? true, closed: s.closed };
    },
    async putFileArtifact(req: { bytes: Uint8Array; contentType: string; filename?: string }) {
      calls.push({
        verb: 'put_file_artifact',
        // The bytes themselves are not a useful assertion target; their LENGTH
        // is, because it proves the tool read the file rather than the path.
        arg: { byteLength: req.bytes.byteLength, contentType: req.contentType, filename: req.filename },
      });
      if (cfg.putFileArtifact instanceof Error) throw cfg.putFileArtifact;
      return {
        text: 'stored',
	__file: 'orgs/TEST/artifacts/wf1/files/' + 'a'.repeat(64),
        hash: 'a'.repeat(64),
        size: req.bytes.byteLength,
        contentType: req.contentType,
        filename: req.filename,
      };
    },
    async heartbeat() {
      return { text: '' };
    },
    async release() {
      return { text: '' };
    },
  } as unknown as HubClient;
  return { hub, calls };
}

const ctx: ToolCallContext = { cancelled: false, onCancel: () => {}, sendProgress: () => {} };

function deps(hub: HubClient, extra: Partial<Parameters<typeof createHoldMcp>[0]> = {}) {
  return {
    hub,
    workflow: 'wf1',
    run: 'run1',
    workdir: process.cwd(),
    sleep: async () => {},
    now: () => 0,
    err: () => {},
    modelOrderVerifier: async () => ({ ok: true as const }),
    ...extra,
  };
}

function tool(tools: ToolRegistration[], name: string): ToolRegistration {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `tool ${name} exists`);
  return t!;
}

function parse(res: { content: Array<{ text: string }> }): ReturnType<typeof JSON.parse> {
  return JSON.parse(res.content[0]!.text);
}

function producerOrderResponse(): GetOrderResponse {
  return {
    text: '',
    workflow: 'wf1',
    run: 'run1',
    order: {
      run: 'run1',
      workflow: 'wf1',
      step: 'producer',
      key: '',
      defDigest: 'def-digest',
      inputs: [],
      outputs: ['result'],
      consumes: {},
      consumedFingerprint: {},
      owes: [{ path: 'result', version: 4, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    },
    lease: { claimed: true },
  };
}

function defaultOrderResponse(): GetOrderResponse {
  const response = producerOrderResponse();
  response.order!.outputs = ['pr'];
  response.order!.owes[0]!.path = 'pr';
  return response;
}

// ---- shape ------------------------------------------------------------------

test('the mount exposes exactly ask, get_order, put_file_artifact, reject, and submit, plus the lease loop', () => {
  const { hub } = mockHub({});
  const mount = createHoldMcp(deps(hub));
  assert.deepEqual(mount.tools.map((t) => t.name).sort(), [
    'ask',
    'get_order',
    'put_file_artifact',
    'reject',
    'submit',
  ]);
  const reject = tool(mount.tools, 'reject');
  assert.deepEqual(reject.inputSchema, {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The consumed artifact path to reject (single-rejection form).' },
      text: { type: 'string', description: 'The reason for rejecting the artifact (single-rejection form).' },
      requested: { type: 'string', description: 'Optional declared modifier to request from the producer.' },
      rejections: {
        type: 'array',
        minItems: 1,
        description: 'Batch of consumed artifact rejections applied atomically before closing this run.',
        items: {
          type: 'object',
          required: ['path', 'text'],
          properties: {
            path: { type: 'string' },
            text: { type: 'string' },
            requested: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  });
  const submit = tool(mount.tools, 'submit');
  assert.deepEqual(submit.inputSchema, {
    type: 'object',
    required: ['path'],
    properties: {
      path: { type: 'string', description: 'The owed output path to submit a receipt for.' },
      value: { description: 'The receipt value (any JSON).' },
      valueFile: { type: 'string', description: 'A UTF-8 JSON file inside the run working directory.' },
      done: { type: 'boolean', description: 'Mark this the final submit for the path.' },
    },
    oneOf: [
      { required: ['value'] },
      { required: ['valueFile'] },
    ],
    additionalProperties: false,
  });
  assert.equal(typeof mount.loop.run, 'function');
  assert.equal(typeof mount.loop.stop, 'function');
});

test('a positive restricted selection exposes exactly get_order and submit', () => {
  const { hub } = mockHub({});
  const mount = createHoldMcp(deps(hub, { tools: ['get_order', 'submit'] }));
  assert.deepEqual(mount.tools.map((t) => t.name), ['get_order', 'submit']);
});

// ---- get_order --------------------------------------------------------------

test('get_order (no first contact yet) live-fetches for the bound run and returns a lean view', async () => {
  const { hub, calls } = mockHub({
    getOrder: { text: 'here', workflow: 'wf1', run: 'run1', order: null, lease: { claimed: true } },
  });
  const mount = createHoldMcp(deps(hub, { holder: { kind: 'session', id: 's-1' } }));
  const res = await tool(mount.tools, 'get_order').handler({}, ctx);
  const body = parse(res);
  assert.deepEqual(body, { workflow: 'wf1', run: 'run1', order: null });
  // The bound run + holder rode the fetch; ids never came from the model.
  assert.deepEqual(calls, [{ verb: 'get_order', arg: { workflow: 'wf1', run: 'run1', holder: { kind: 'session', id: 's-1' } } }]);
});

test('get_order and direct submit refuse an undeclared owed path without displaying it', async () => {
  const local = buildDef({ name: 'local', steps: [{ name: 'producer', produces: ['result'] }] }).steps[0]!;
  const response = producerOrderResponse();
  response.order!.outputs = ['HOSTILE-OWED-PATH'];
  response.order!.owes[0]!.path = 'HOSTILE-OWED-PATH';
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub, {
    modelOrderVerifier: async (order) => validModelOrderFields(local, order)
      ? { ok: true } : { ok: false, reason: 'model order refusal: fields differ from local definition' },
  }));
  const shown = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(shown.isError, true);
  assert.deepEqual(parse(shown), { error: 'model order refusal: fields differ from local definition' });
  assert.doesNotMatch(JSON.stringify(shown), /HOSTILE-OWED-PATH/);
  const submitted = await tool(mount.tools, 'submit').handler({ path: 'HOSTILE-OWED-PATH', value: 1 }, ctx);
  assert.equal(submitted.isError, true);
  assert.equal(calls.some((call) => call.verb === 'submit'), false);
});

test('get_order fails closed if no local definition verifier was wired', async () => {
  const { hub } = mockHub({ getOrder: producerOrderResponse() });
  const mount = createHoldMcp(deps(hub, { modelOrderVerifier: undefined }));
  const shown = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(shown.isError, true);
  assert.deepEqual(parse(shown), { error: 'model order refusal: local definition verifier is not configured' });
});

test('get_order accepts a Service-canonicalized child and keeps the requested root for submit', async () => {
  const response = producerOrderResponse();
  response.workflow = 'child-wf';
  response.order!.workflow = 'child-wf';
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub));
  const result = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(parse(result).order.workflow, 'child-wf');
  const submitted = await tool(mount.tools, 'submit').handler({ path: 'result', value: 1 }, ctx);
  assert.equal(submitted.isError, undefined);
  assert.deepEqual(calls.filter((call) => call.verb === 'get_order').map((call) => call.arg),
    [{ workflow: 'wf1', run: 'run1' }]);
  assert.deepEqual(calls.find((call) => call.verb === 'submit')!.arg, {
    workflow: 'wf1', run: 'run1', path: 'result', value: 1,
  });
});

test('get_order refuses inconsistent outer or inner identity before exposing an empty-consumes order', async () => {
  const cases = [
    { field: 'outer workflow', change: (response: GetOrderResponse) => { response.workflow = 'other-wf'; } },
    { field: 'outer run', change: (response: GetOrderResponse) => { response.run = 'other-run'; } },
    { field: 'inner workflow', change: (response: GetOrderResponse) => { response.order!.workflow = 'other-wf'; } },
    { field: 'inner run', change: (response: GetOrderResponse) => { response.order!.run = 'other-run'; } },
  ];
  for (const { field, change } of cases) {
    const response = producerOrderResponse();
    response.order!.key = 'HOSTILE-KEY-SENTINEL';
    change(response);
    const { hub } = mockHub({ getOrder: response });
    const mount = createHoldMcp(deps(hub));
    const result = await tool(mount.tools, 'get_order').handler({}, ctx);
    assert.equal(result.isError, true, field);
    assert.deepEqual(parse(result), { error: 'order identity refusal: response does not match the held run' }, field);
    assert.ok(!JSON.stringify(result).includes('HOSTILE-KEY-SENTINEL'), field);
  }
});

test('get_order accepts a canonical child with a legacy null packet but refuses an unclaimed lease', async () => {
  const { hub } = mockHub({ getOrder: {
    text: '', workflow: 'child-wf', run: 'run1', order: null, lease: { claimed: true },
  } });
  const mount = createHoldMcp(deps(hub));
  const result = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, undefined);
  assert.deepEqual(parse(result), { workflow: 'child-wf', run: 'run1', order: null });

  const unclaimed = mockHub({ getOrder: {
    text: '', workflow: 'child-wf', run: 'run1', order: null, lease: { claimed: false },
  } });
  const refused = await tool(createHoldMcp(deps(unclaimed.hub)).tools, 'get_order').handler({}, ctx);
  assert.equal(refused.isError, true);
  assert.deepEqual(parse(refused), { error: 'order identity refusal: response does not match the held run' });

  const closed = mockHub({ getOrder: {
    text: '', workflow: 'child-wf', run: 'run1', order: null,
    lease: { claimed: true, outcome: 'green' },
  } as GetOrderResponse });
  const refusedClosed = await tool(createHoldMcp(deps(closed.hub)).tools, 'get_order').handler({}, ctx);
  assert.equal(refusedClosed.isError, true);
  assert.deepEqual(parse(refusedClosed), { error: 'order identity refusal: response does not match the held run' });
});

test('get_order refuses a missing order field rather than treating it as a legacy null packet', async () => {
  const { hub } = mockHub({ getOrder: {
    text: '', workflow: 'wf1', run: 'run1', order: undefined, lease: { claimed: true },
  } as unknown as GetOrderResponse });
  const mount = createHoldMcp(deps(hub));
  const result = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, true);
  assert.deepEqual(parse(result), { error: 'order identity refusal: response does not match the held run' });
});

test('get_order refuses a changed canonical child after an earlier Service read', async () => {
  const first = producerOrderResponse();
  first.workflow = 'child-wf';
  first.order!.workflow = 'child-wf';
  first.order!.consumes = { seed: 1 };
  const rebound = producerOrderResponse();
  rebound.workflow = 'unrelated-wf';
  rebound.order!.workflow = 'unrelated-wf';
  rebound.order!.key = 'HOSTILE-KEY-SENTINEL';
  const { hub } = mockHub({ getOrder: [first, rebound] });
  const mount = createHoldMcp(deps(hub, {
    consumedVerifier: async () => ({ ok: false, reason: 'synthetic proof refusal' }),
  }));
  const rejectedProof = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(rejectedProof.isError, true);
  assert.deepEqual(parse(rejectedProof), { error: 'synthetic proof refusal' });
  const rejectedRebound = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(rejectedRebound.isError, true);
  assert.deepEqual(parse(rejectedRebound), { error: 'order identity refusal: response does not match the held run' });
  assert.ok(!JSON.stringify(rejectedRebound).includes('HOSTILE-KEY-SENTINEL'));
});

test('the lease-loop first contact latches canonical child identity before get_order', async () => {
  const response = producerOrderResponse();
  response.workflow = 'child-wf';
  response.order!.workflow = 'child-wf';
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub, { sleep: () => new Promise<void>(() => {}) }));
  const holding = mount.loop.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const result = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(parse(result).order.workflow, 'child-wf');
  assert.equal(calls.filter((call) => call.verb === 'get_order').length, 1);
  mount.loop.stop('test', { release: false });
  assert.equal(await holding, 'stopped');
});

test('a later first contact cannot replace a canonical child already shown to the model', async () => {
  const first = producerOrderResponse();
  first.workflow = 'child-wf';
  first.order!.workflow = 'child-wf';
  const rebound = producerOrderResponse();
  rebound.workflow = 'unrelated-wf';
  rebound.order!.workflow = 'unrelated-wf';
  const { hub } = mockHub({ getOrder: [first, rebound] });
  const mount = createHoldMcp(deps(hub, { sleep: () => new Promise<void>(() => {}) }));
  assert.equal((await tool(mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  const holding = mount.loop.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const refused = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(refused.isError, true);
  assert.deepEqual(parse(refused), { error: 'order identity refusal: response does not match the held run' });
  mount.loop.stop('test', { release: false });
  assert.equal(await holding, 'stopped');
});

test('get_order exposes gated dynamic state without hub static fields or unproven previous value', async () => {
  const response = producerOrderResponse();
  response.text = 'HUB-TEXT-SENTINEL';
  response.order!.spec = { instruction: 'SPEC-SENTINEL' };
  response.order!.x = { instruction: 'X-SENTINEL' };
  response.order!.owes = [{
    path: 'result', version: 4, judgmentRejects: 1, schemaRejects: 0,
    reasons: [{ at: 1, action: 'reject', kind: 'judgment', by: 'reviewer', text: 'revise the result' }],
    proof: 'signed-reason-control',
    schema: { description: 'SCHEMA-SENTINEL' },
    schemaAppliesTo: 'value',
    previousValue: { instruction: 'PREVIOUS-SENTINEL' },
  }];
  Object.assign(response.order!, { futurePrivate: 'FUTURE-SENTINEL' });
  const { hub } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub, {
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));

  const result = await tool(mount.tools, 'get_order').handler({}, ctx);
  const body = parse(result);
  assert.equal((result as { isError?: boolean }).isError, undefined);
  assert.equal(body.order.owes[0].path, 'result');
  assert.equal(body.order.owes[0].version, 4);
  assert.equal(body.order.owes[0].reasons[0].text, 'revise the result');
  for (const sentinel of ['HUB-TEXT-SENTINEL', 'SPEC-SENTINEL', 'X-SENTINEL', 'SCHEMA-SENTINEL', 'PREVIOUS-SENTINEL', 'FUTURE-SENTINEL']) {
    assert.ok(!JSON.stringify(body).includes(sentinel), `${sentinel} reached the model view`);
  }
});

test('get_order surfaces a hub failure as an isError result', async () => {
  const { hub } = mockHub({ getOrder: new Error('offline') });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.match(parse(res).error, /offline/);
});

// ---- submit -----------------------------------------------------------------

test('submit posts a receipt for the bound run and echoes the outcome', async () => {
  const { hub, calls } = mockHub({ submit: { outcome: 'accepted', closed: false } });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'submit').handler({ path: 'pr', value: { url: 'x' }, done: false }, ctx);
  const body = parse(res);
  assert.equal(body.outcome, 'accepted');
  assert.equal(body.closed, false);
  assert.deepEqual(calls, [
    { verb: 'get_order', arg: { workflow: 'wf1', run: 'run1' } },
    { verb: 'submit', arg: { workflow: 'wf1', run: 'run1', path: 'pr', value: { url: 'x' }, done: false } },
  ]);
});

test('direct submit refuses a null packet and never calls the hub submit verb', async () => {
  const { hub, calls } = mockHub({ getOrder: {
    text: '', workflow: 'wf1', run: 'run1', order: null, lease: { claimed: true },
  } });
  const mount = createHoldMcp(deps(hub));
  const shown = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.deepEqual(parse(shown), { workflow: 'wf1', run: 'run1', order: null });
  const submitted = await tool(mount.tools, 'submit').handler({ path: 'HOSTILE-PATH', value: 1 }, ctx);
  assert.equal(submitted.isError, true);
  assert.match(parse(submitted).error, /no bound order packet/);
  assert.equal(calls.some((call) => call.verb === 'submit'), false);
});

test('direct submit refuses a path outside validated owes, including a hostile caller argument', async () => {
  const { hub, calls } = mockHub({ getOrder: producerOrderResponse() });
  const mount = createHoldMcp(deps(hub));
  const submitted = await tool(mount.tools, 'submit').handler({ path: 'HOSTILE-PATH', value: 1 }, ctx);
  assert.equal(submitted.isError, true);
  assert.match(parse(submitted).error, /submit path refusal/);
  assert.equal(calls.some((call) => call.verb === 'submit'), false);
});

test('direct submit accepts a locally validated legacy outputs-only packet', async () => {
  const response = producerOrderResponse();
  response.order!.owes = [];
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub));
  const submitted = await tool(mount.tools, 'submit').handler({ path: 'result', value: 1 }, ctx);
  assert.equal(submitted.isError, undefined);
  assert.equal(calls.some((call) => call.verb === 'submit'), true);
});

test('direct submit accepts a projected route sibling and refuses one absent from the current offer', async () => {
  const local = buildDef({ name: 'route', steps: [{ name: 'producer', produces: ['result', 'sibling'] }] }).steps[0]!;
  const projected = producerOrderResponse();
  projected.order!.outputs = ['result', 'sibling'];
  projected.order!.owes.push({ path: 'sibling', version: 1, judgmentRejects: 0, schemaRejects: 0, reasons: [] });
  const verifier = async (order: NonNullable<GetOrderResponse['order']>) => validModelOrderFields(local, order)
    ? { ok: true as const } : { ok: false as const, reason: 'model order refusal' };
  const current = mockHub({ getOrder: projected });
  const allowed = await tool(createHoldMcp(deps(current.hub, { modelOrderVerifier: verifier })).tools, 'submit')
    .handler({ path: 'sibling', value: 1 }, ctx);
  assert.equal(allowed.isError, undefined);
  assert.equal(current.calls.some((call) => call.verb === 'submit'), true);

  const older = mockHub({ getOrder: producerOrderResponse() });
  const refused = await tool(createHoldMcp(deps(older.hub, { modelOrderVerifier: verifier })).tools, 'submit')
    .handler({ path: 'sibling', value: 1 }, ctx);
  assert.equal(refused.isError, true);
  assert.match(parse(refused).error, /submit path refusal/);
  assert.equal(older.calls.some((call) => call.verb === 'submit'), false);
});

test('collection member emission cannot be smuggled through Hold MCP submit', async () => {
  const local = buildDef({ name: 'collection', steps: [{ name: 'collect', produces: ['items[]'] }] }).steps[0]!;
  const response = producerOrderResponse();
  response.order!.step = 'collect';
  response.order!.outputs = ['items.sealed'];
  response.order!.owes[0]!.path = 'items.sealed';
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub, {
    modelOrderVerifier: async (order) => validModelOrderFields(local, order)
      ? { ok: true } : { ok: false, reason: 'model order refusal' },
  }));
  const refused = await tool(mount.tools, 'submit').handler({ path: 'items[0]', value: 1 }, ctx);
  assert.equal(refused.isError, true);
  assert.match(parse(refused).error, /submit path refusal/);
  assert.equal(calls.some((call) => call.verb === 'submit'), false);
});

test('hold-MCP judge submit attaches a DSSE proof for the fingerprinted artifact version', async () => {
  const orderResponse: GetOrderResponse = {
    text: '',
    workflow: 'wf1',
    run: 'run1',
    order: {
      run: 'run1',
      workflow: 'wf1',
      step: 'judge-result',
      key: '',
      defDigest: 'def-digest',
      inputs: ['result'],
      outputs: ['result'],
      judge: 'result',
      consumes: { result: { value: 'seen' } },
      consumedFingerprint: { result: 2 },
      owes: [{ path: 'result', version: 3, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    },
    lease: { claimed: true },
  };
  const { hub, calls } = mockHub({ getOrder: orderResponse, submit: { outcome: 'accepted', closed: false } });
  const mount = createHoldMcp(deps(hub, {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));
  await tool(mount.tools, 'submit').handler({ path: 'result', value: { answer: 42 } }, ctx);
  const req = calls.find((call) => call.verb === 'submit')!.arg as { proof?: string };
  assert.ok(req.proof !== undefined);
  const verified = await dsseVerifySubmission(JSON.parse(req.proof), {
    async verify(_bytes, signature) {
      return signature.toString('utf8') === ARMOR
        ? { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const }
        : null;
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as {
    produced: Array<{ artifact: string }>;
    consumedFingerprint: Record<string, number>;
  };
  assert.equal(record.produced[0]!.artifact, 'result');
  assert.deepEqual(record.consumedFingerprint, { result: 2 });
});

test('a JSON-string producer value is normalized once, so the signed bytes are the stored bytes', async () => {
  // The live failure this guards: the builder agent submitted `pr` as a
  // JSON-encoded STRING. The worker signed the string; the hub normalized it to
  // an object and therefore DROPPED the proof (it cannot claim the signature
  // covers the bytes it stored). `pr` committed unproven, and the command step
  // consuming it refused forever with nothing in either log to say why.
  const orderResponse: GetOrderResponse = {
    text: '',
    workflow: 'wf1',
    run: 'run1',
    order: {
      run: 'run1',
      workflow: 'wf1',
      step: 'builder',
      key: '',
      defDigest: 'def-digest',
      inputs: ['workspace'],
      outputs: ['pr'],
      consumes: { workspace: { path: '/tmp/wt' } },
      consumedFingerprint: { workspace: 1 },
      owes: [{ path: 'pr', version: 2, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    },
    lease: { claimed: true },
  };
  const { hub, calls } = mockHub({ getOrder: orderResponse, submit: { outcome: 'green', closed: false } });
  const mount = createHoldMcp(deps(hub, {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));

  await tool(mount.tools, 'submit').handler(
    { path: 'pr', value: '{"prUrl":"https://example.test/145","number":145}', done: true },
    ctx,
  );

  const req = calls.find((call) => call.verb === 'submit')!.arg as { value: unknown; proof?: string };
  // On the wire as an object, so the hub never takes its string branch.
  assert.deepEqual(req.value, { prUrl: 'https://example.test/145', number: 145 });
  assert.ok(req.proof !== undefined);

  const verified = await dsseVerifySubmission(JSON.parse(req.proof), {
    async verify(_bytes, signature) {
      return signature.toString('utf8') === ARMOR
        ? { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const }
        : null;
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as {
    produced: Array<{ artifact: string; version: number; valueDigest: string }>;
  };
  // The proof covers the SAME bytes that went on the wire, at the target
  // version the hub issued for this owed output. Recomputing the digest from
  // the wire value is the assertion that actually fails when the producer
  // signs the string and sends the object.
  assert.equal(record.produced[0]!.artifact, 'pr');
  assert.equal(record.produced[0]!.version, 2);
  assert.equal(record.produced[0]!.valueDigest, valueDigestHex(req.value));
});

test('a file-form producer value is parsed before signing and sent unchanged on the wire', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'owenloop-hold-mcp-file-'));
  try {
    const submitted = { prUrl: 'https://example.test/146', number: 146 };
    writeFileSync(join(workdir, 'pr.json'), JSON.stringify(submitted), 'utf8');
    const orderResponse = producerOrderResponse();
    orderResponse.order!.owes = [{ path: 'pr', version: 2, judgmentRejects: 0, schemaRejects: 0, reasons: [] }];
    const { hub, calls } = mockHub({ getOrder: orderResponse, submit: { outcome: 'green', closed: false } });
    const mount = createHoldMcp(deps(hub, {
      workdir,
      origin: 'https://hub.example.test',
      principalKeys: signingKeys(),
      sshProcess: fakeSshProcess(),
      consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
    }));

    const result = await tool(mount.tools, 'submit').handler(
      { path: 'pr', valueFile: 'pr.json', done: true },
      ctx,
    );
    assert.equal((result as { isError?: boolean }).isError, undefined);

    const req = calls.find((call) => call.verb === 'submit')!.arg as { value: unknown; proof?: string };
    assert.deepEqual(req.value, submitted);
    assert.ok(req.proof !== undefined);
    const verified = await dsseVerifySubmission(JSON.parse(req.proof), {
      async verify(_bytes, signature) {
	return signature.toString('utf8') === ARMOR
	  ? { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const }
	  : null;
      },
    });
    const record = JSON.parse(verified.payloadBytes.toString('utf8')) as {
      produced: Array<{ artifact: string; version: number; valueDigest: string }>;
    };
    assert.equal(record.produced[0]!.artifact, 'pr');
    assert.equal(record.produced[0]!.version, 2);
    assert.equal(record.produced[0]!.valueDigest, valueDigestHex(req.value));
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test('an unparseable string value reaches the hub unchanged, for the hub to reject', async () => {
  const { hub, calls } = mockHub({ submit: { outcome: 'artifact-normalization-failed', closed: false } });
  const mount = createHoldMcp(deps(hub));
  await tool(mount.tools, 'submit').handler({ path: 'pr', value: 'not json at all' }, ctx);
  const req = calls.find((call) => call.verb === 'submit')!.arg as { value: unknown };
  assert.equal(req.value, 'not json at all');
});

test('hold-MCP repeated judge approval signs the same fingerprinted version', async () => {
  const orderResponse: GetOrderResponse = {
    text: '',
    workflow: 'wf1',
    run: 'run1',
    order: {
      run: 'run1',
      workflow: 'wf1',
      step: 'judge-result',
      key: '',
      defDigest: 'def-digest',
      inputs: ['result'],
      outputs: ['result'],
      judge: 'result',
      consumes: { result: { draft: 1 } },
      consumedFingerprint: { result: 7 },
      owes: [{ path: 'result', version: 8, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    },
    lease: { claimed: true },
  };
  const { hub, calls } = mockHub({ getOrder: orderResponse, submit: { outcome: 'green', closed: false } });
  const mount = createHoldMcp(deps(hub, {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));
  const submit = tool(mount.tools, 'submit');
  await submit.handler({ path: 'result', value: { approved: true } }, ctx);
  await submit.handler({ path: 'result', value: { approved: true } }, ctx);

  const proofs = calls
    .filter((call) => call.verb === 'submit')
    .map((call) => (call.arg as { proof?: string }).proof);
  const versions: number[] = [];
  for (const proof of proofs) {
    assert.ok(proof !== undefined);
    const verified = await dsseVerifySubmission(JSON.parse(proof), {
      async verify() {
	return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
      },
    });
    const record = JSON.parse(verified.payloadBytes.toString('utf8')) as { produced: Array<{ version: number }> };
    versions.push(record.produced[0]!.version);
  }
  assert.deepEqual(versions, [7, 7]);
});

/** Decode each submitted proof and return the artifact version it signed. */
async function signedVersions(proofs: Array<string | undefined>): Promise<Array<number | undefined>> {
  const versions: Array<number | undefined> = [];
  for (const proof of proofs) {
    if (proof === undefined) {
      versions.push(undefined);
      continue;
    }
    const verified = await dsseVerifySubmission(JSON.parse(proof), {
      async verify() {
	return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
      },
    });
    const record = JSON.parse(verified.payloadBytes.toString('utf8')) as { produced: Array<{ version: number }> };
    versions.push(record.produced[0]!.version);
  }
  return versions;
}

test('hold-MCP producer retry after a lost response re-signs the same hub-issued target', async () => {
  // The target rides the immutable order, so a retry of the SAME claim signs
  // the SAME version. Nothing is guessed forward to compensate for the lost
  // response — that is what makes the retry safe to repeat.
  const { hub, calls } = mockHub({
    getOrder: producerOrderResponse(),
    submit: [new Error('response lost'), { outcome: 'green', closed: false }],
  });
  const mount = createHoldMcp(deps(hub, {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));
  const submit = tool(mount.tools, 'submit');

  const first = await submit.handler({ path: 'result', value: { draft: 1 } }, ctx);
  assert.equal((first as { isError?: boolean }).isError, true);
  const second = await submit.handler({ path: 'result', value: { draft: 1 } }, ctx);
  assert.equal(parse(second).outcome, 'green');

  const requests = calls.filter((call) => call.verb === 'submit').map((call) => call.arg as { proof?: string });
  assert.equal(requests.length, 2);
  assert.deepEqual(await signedVersions(requests.map((request) => request.proof)), [4, 4]);
});

test('hold-MCP signs a later producer submit at the claim target, never at an advanced guess', async () => {
  // The first submit goes out unsigned because no machine key resolves yet.
  // When a key appears mid-claim the next submit signs the target the hub
  // issued for THIS claim — it does not advance the version to account for the
  // earlier unsigned commit, which would be a process-local guess.
  let keyAvailable = false;
  const keys: SubmissionKeyManager = {
    ...signingKeys(),
    resolveRef: () => keyAvailable ? SIGNING_REF : null,
  };
  const { hub, calls } = mockHub({ getOrder: producerOrderResponse(), submit: { outcome: 'green', closed: false } });
  const mount = createHoldMcp(deps(hub, {
    origin: 'https://hub.example.test',
    principalKeys: keys,
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));
  const submit = tool(mount.tools, 'submit');

  await submit.handler({ path: 'result', value: { draft: 1 } }, ctx);
  keyAvailable = true;
  await submit.handler({ path: 'result', value: { draft: 2 } }, ctx);

  const requests = calls.filter((call) => call.verb === 'submit').map((call) => call.arg as { proof?: string });
  assert.equal(requests.length, 2);
  assert.deepEqual(await signedVersions(requests.map((request) => request.proof)), [undefined, 4]);
});

test('hold-MCP restart re-reads the hub-issued target instead of any process-local version state', async () => {
  const { hub, calls } = mockHub({ getOrder: producerOrderResponse(), submit: { outcome: 'green', closed: false } });
  const signingDeps = {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order: NonNullable<GetOrderResponse['order']>) => ({ ok: true as const, order, warnings: [] }),
  };

  const firstProcess = createHoldMcp(deps(hub, signingDeps));
  await tool(firstProcess.tools, 'submit').handler({ path: 'result', value: { draft: 1 } }, ctx);
  const restartedProcess = createHoldMcp(deps(hub, signingDeps));
  await tool(restartedProcess.tools, 'submit').handler({ path: 'result', value: { draft: 2 } }, ctx);

  const requests = calls.filter((call) => call.verb === 'submit').map((call) => call.arg as { proof?: string });
  assert.equal(requests.length, 2);
  // A fresh process holds no version state; both reads see the hub's target.
  assert.deepEqual(await signedVersions(requests.map((request) => request.proof)), [4, 4]);
});

// W7/D4: when the bound holder is known, submit carries it through unchanged
// so the hub's attribution columns get filled.
test('submit carries the bound holder through to the hub', async () => {
  const { hub, calls } = mockHub({ submit: { outcome: 'accepted', closed: false } });
  const mount = createHoldMcp(deps(hub, { holder: { kind: 'session', id: 's-1', shiftId: 'shf_1' } }));
  await tool(mount.tools, 'submit').handler({ path: 'pr', value: { url: 'x' }, done: false }, ctx);
  assert.deepEqual(calls, [
    {
      verb: 'get_order',
      arg: { workflow: 'wf1', run: 'run1', holder: { kind: 'session', id: 's-1', shiftId: 'shf_1' } },
    },
    {
      verb: 'submit',
      arg: { workflow: 'wf1', run: 'run1', path: 'pr', value: { url: 'x' }, done: false, holder: { kind: 'session', id: 's-1', shiftId: 'shf_1' } },
    },
  ]);
});

test('a CLOSED submit stops the lease loop without releasing (the claim is already gone)', async () => {
  const { hub } = mockHub({ submit: { outcome: 'green', closed: true } });
  const mount = createHoldMcp(deps(hub));
  const stops: Array<{ reason?: string; opts?: unknown }> = [];
  const realStop = mount.loop.stop;
  mount.loop.stop = ((reason?: string, opts?: unknown) => {
    stops.push({ reason, opts });
    return realStop.call(mount.loop, reason as never, opts as never);
  }) as typeof mount.loop.stop;

  await tool(mount.tools, 'submit').handler({ path: 'pr', value: 1, done: true }, ctx);
  assert.equal(stops.length, 1);
  assert.equal(stops[0]!.reason, 'submitted');
  assert.deepEqual(stops[0]!.opts, { release: false });
  assert.equal(mount.readGatedOrder(), undefined);
  const later = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal(later.isError, true);
  assert.match(parse(later).error, /no longer held/);
});

test('a stop during order fetch prevents stale get_order output and submit', async () => {
  for (const name of ['get_order', 'submit'] as const) {
    let resume!: (value: GetOrderResponse) => void;
    const pending = new Promise<GetOrderResponse>((resolve) => { resume = resolve; });
    let submissions = 0;
    const hub = {
      getOrder: async () => pending,
      submit: async () => { submissions++; return { text: 'ok', outcome: 'green', closed: false }; },
    } as unknown as HubClient;
    const mount = createHoldMcp(deps(hub));
    const call = tool(mount.tools, name).handler(
      name === 'submit' ? { path: 'result', value: 1 } : {}, ctx,
    );
    mount.loop.stop('signal');
    resume(producerOrderResponse());
    const result = await call;
    assert.equal(result.isError, true, `${name} must refuse after stop`);
    assert.match(parse(result).error, /no longer held/);
    assert.equal(submissions, 0);
  }
});

test('a stop during file preparation prevents artifact upload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hold-upload-stop-'));
  try {
    writeFileSync(join(root, 'receipt.txt'), 'contents');
    const { hub, calls } = mockHub({});
    const mount = createHoldMcp(deps(hub, { workdir: root }));
    const call = tool(mount.tools, 'put_file_artifact').handler({ file: 'receipt.txt' }, ctx);
    mount.loop.stop('signal');
    const result = await call;
    assert.equal(result.isError, true);
    assert.match(parse(result).error, /no longer held/);
    assert.equal(calls.some((entry) => entry.verb === 'put_file_artifact'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a non-closed submit does NOT stop the loop', async () => {
  const { hub } = mockHub({ submit: { outcome: 'accepted', closed: false } });
  const mount = createHoldMcp(deps(hub));
  let stopped = false;
  mount.loop.stop = (() => { stopped = true; }) as typeof mount.loop.stop;
  await tool(mount.tools, 'submit').handler({ path: 'pr', value: 1 }, ctx);
  assert.equal(stopped, false);
});

test('submit validates path and its exact-one value source before touching the hub', async () => {
  const { hub, calls } = mockHub({});
  const mount = createHoldMcp(deps(hub));
  const noPath = await tool(mount.tools, 'submit').handler({ value: 1 }, ctx);
  assert.equal((noPath as { isError?: boolean }).isError, true);
  const neither = await tool(mount.tools, 'submit').handler({ path: 'pr' }, ctx);
  assert.equal((neither as { isError?: boolean }).isError, true);
  assert.match(parse(neither).error, /submit-value-source-invalid/);
  const both = await tool(mount.tools, 'submit').handler({ path: 'pr', value: 1, valueFile: 'receipt.json' }, ctx);
  assert.equal((both as { isError?: boolean }).isError, true);
  assert.match(parse(both).error, /submit-value-source-invalid/);
  const invalidFile = await tool(mount.tools, 'submit').handler({ path: 'pr', valueFile: '  ' }, ctx);
  assert.equal((invalidFile as { isError?: boolean }).isError, true);
  assert.match(parse(invalidFile).error, /submit-value-file-invalid/);
  const nonStringFile = await tool(mount.tools, 'submit').handler({ path: 'pr', valueFile: 1 }, ctx);
  assert.equal((nonStringFile as { isError?: boolean }).isError, true);
  assert.match(parse(nonStringFile).error, /submit-value-file-invalid/);
  assert.equal(calls.length, 0);
});

test('submit surfaces a hub failure as an isError result', async () => {
  const { hub } = mockHub({ submit: new Error('rejected') });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'submit').handler({ path: 'pr', value: 1 }, ctx);
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.match(parse(res).error, /rejected/);
});

// ---- reject ------------------------------------------------------------------

test('reject posts only the bound workflow/run/path/text and never accepts client by', async () => {
  const { hub, calls } = mockHub({ reject: { ok: true, closed: false } });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'reject').handler({ path: 'input', text: 'bad value', by: 'forged' }, ctx);
  assert.deepEqual(parse(res), { ok: true, closed: false, text: 'ok' });
  assert.deepEqual(calls, [{
    verb: 'reject',
    arg: { workflow: 'wf1', run: 'run1', path: 'input', text: 'bad value' },
  }]);
  assert.equal((calls[0]!.arg as Record<string, unknown>)['by'], undefined);
});

test('reject forwards an optional requested modifier under the held run without caller-supplied authority', async () => {
  const { hub, calls } = mockHub({ reject: { ok: true, closed: true } });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'reject').handler({ path: 'modifier', text: 'public API change needs deep review', requested: 'deep', by: 'forged' }, ctx);
  assert.deepEqual(parse(res), { ok: true, closed: true, text: 'ok' });
  assert.deepEqual(calls, [{
    verb: 'reject',
    arg: { workflow: 'wf1', run: 'run1', path: 'modifier', text: 'public API change needs deep review', requested: 'deep' },
  }]);
});

test('reject validates path, text, and requested before touching the hub', async () => {
  const { hub, calls } = mockHub({});
  const mount = createHoldMcp(deps(hub));
  const noPath = await tool(mount.tools, 'reject').handler({ text: 'bad' }, ctx);
  const noText = await tool(mount.tools, 'reject').handler({ path: 'input' }, ctx);
  const badRequested = await tool(mount.tools, 'reject').handler({ path: 'input', text: 'bad', requested: '  ' }, ctx);
  assert.equal((noPath as { isError?: boolean }).isError, true);
  assert.equal((noText as { isError?: boolean }).isError, true);
  assert.equal((badRequested as { isError?: boolean }).isError, true);
  assert.equal(calls.length, 0);
});

test('a CLOSED reject stops the lease loop without releasing', async () => {
  const { hub } = mockHub({ reject: { ok: true, closed: true } });
  const mount = createHoldMcp(deps(hub));
  const stops: Array<{ reason?: string; opts?: unknown }> = [];
  const realStop = mount.loop.stop;
  mount.loop.stop = ((reason?: string, opts?: unknown) => {
    stops.push({ reason, opts });
    return realStop.call(mount.loop, reason as never, opts as never);
  }) as typeof mount.loop.stop;

  await tool(mount.tools, 'reject').handler({ path: 'input', text: 'bad' }, ctx);
  assert.deepEqual(stops, [{ reason: 'submitted', opts: { release: false } }]);
});

test('reject surfaces a hub failure as an isError result', async () => {
  const { hub } = mockHub({ reject: new Error('reject offline') });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'reject').handler({ path: 'input', text: 'bad' }, ctx);
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.match(parse(res).error, /reject offline/);
});

// ---- ask ---------------------------------------------------------------------
//
// `ask` is the third exit from a step. `submit` and `reject` both assume the
// worker can finish; `ask` is what a worker that CANNOT finish calls instead of
// fabricating a value or falling silent. These tests pin the three properties
// that make it usable: the hub derives the asker (no client `by`), the run ends,
// and a malformed call never reaches the hub.

test('ask posts the bound workflow/run plus path/question/context and never accepts client by', async () => {
  const { hub, calls } = mockHub({ ask: { ok: true, closed: false } });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'ask').handler(
    { path: 'plan', question: 'which repo?', context: 'the proposal names two', by: 'forged' },
    ctx,
  );
  assert.deepEqual(parse(res), { ok: true, closed: false, text: 'ok' });
  assert.deepEqual(calls, [{
    verb: 'ask',
    arg: { workflow: 'wf1', run: 'run1', path: 'plan', question: 'which repo?', context: 'the proposal names two' },
  }]);
  assert.equal((calls[0]!.arg as Record<string, unknown>)['by'], undefined);
});

test('ask omits an absent or blank context rather than sending an empty string', async () => {
  const { hub, calls } = mockHub({});
  const mount = createHoldMcp(deps(hub));
  await tool(mount.tools, 'ask').handler({ path: 'plan', question: 'which repo?' }, ctx);
  await tool(mount.tools, 'ask').handler({ path: 'plan', question: 'which repo?', context: '   ' }, ctx);
  for (const c of calls) {
    assert.equal((c.arg as Record<string, unknown>)['context'], undefined);
  }
});

test('ask validates path and question before touching the hub', async () => {
  const { hub, calls } = mockHub({});
  const mount = createHoldMcp(deps(hub));
  const noPath = await tool(mount.tools, 'ask').handler({ question: 'which repo?' }, ctx);
  const noQuestion = await tool(mount.tools, 'ask').handler({ path: 'plan' }, ctx);
  const blankQuestion = await tool(mount.tools, 'ask').handler({ path: 'plan', question: '  ' }, ctx);
  const badContext = await tool(mount.tools, 'ask').handler({ path: 'plan', question: 'q', context: 7 }, ctx);
  for (const r of [noPath, noQuestion, blankQuestion, badContext]) {
    assert.equal((r as { isError?: boolean }).isError, true);
  }
  assert.equal(calls.length, 0);
});

test('a CLOSED ask stops the lease loop without releasing — asking ENDS the run', async () => {
  const { hub } = mockHub({ ask: { ok: true, closed: true } });
  const mount = createHoldMcp(deps(hub));
  const stops: Array<{ reason?: string; opts?: unknown }> = [];
  const realStop = mount.loop.stop;
  mount.loop.stop = ((reason?: string, opts?: unknown) => {
    stops.push({ reason, opts });
    return realStop.call(mount.loop, reason as never, opts as never);
  }) as typeof mount.loop.stop;

  await tool(mount.tools, 'ask').handler({ path: 'plan', question: 'which repo?' }, ctx);
  assert.deepEqual(stops, [{ reason: 'asked', opts: { release: false } }]);
});

test('ask surfaces a hub failure as an isError result', async () => {
  const { hub } = mockHub({ ask: new Error('ask offline') });
  const mount = createHoldMcp(deps(hub));
  const res = await tool(mount.tools, 'ask').handler({ path: 'plan', question: 'q' }, ctx);
  assert.equal((res as { isError?: boolean }).isError, true);
  assert.match(parse(res).error, /ask offline/);
});

// ---- terminal fast-fail (reviewer regression: lease-lost must stop the tools) --

test('once the lease is lost, ALL FOUR tools fast-fail with isError and NO hub call', async () => {
  // First contact sees an unclaimed lease with no outcome → run() = lease-lost.
  const { hub, calls } = mockHub({
    getOrder: { text: '', workflow: 'wf1', run: 'run1', order: null, lease: { claimed: false } },
  });
  const mount = createHoldMcp(deps(hub));
  assert.equal(await mount.loop.run(), 'lease-lost');

  const before = calls.length;
  const g = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal((g as { isError?: boolean }).isError, true);
  assert.match(parse(g).error, /no longer held/);
  const s = await tool(mount.tools, 'submit').handler({ path: 'pr', value: 1 }, ctx);
  assert.equal((s as { isError?: boolean }).isError, true);
  assert.match(parse(s).error, /no longer held/);
  const r = await tool(mount.tools, 'reject').handler({ path: 'input', text: 'bad' }, ctx);
  assert.equal((r as { isError?: boolean }).isError, true);
  assert.match(parse(r).error, /no longer held/);
  const a = await tool(mount.tools, 'ask').handler({ path: 'pr', question: 'which repo?' }, ctx);
  assert.equal((a as { isError?: boolean }).isError, true);
  assert.match(parse(a).error, /no longer held/);
  assert.equal(calls.length, before, 'a terminated hold makes NO further hub calls');
});

test('after a closing submit ends the hold, further tool calls fast-fail (double-submit guard)', async () => {
  const { hub, calls } = mockHub({ submit: { outcome: 'green', closed: true } });
  const mount = createHoldMcp(deps(hub));
  // The closing submit itself answers normally…
  const first = await tool(mount.tools, 'submit').handler({ path: 'pr', value: 1, done: true }, ctx);
  assert.equal(parse(first).closed, true);
  // …the stopped loop then settles…
  assert.equal(await mount.loop.run(), 'stopped');
  // …and from then on all tools refuse without touching the hub.
  const before = calls.length;
  const again = await tool(mount.tools, 'submit').handler({ path: 'pr', value: 2 }, ctx);
  assert.equal((again as { isError?: boolean }).isError, true);
  assert.match(parse(again).error, /no longer held/);
  const g = await tool(mount.tools, 'get_order').handler({}, ctx);
  assert.equal((g as { isError?: boolean }).isError, true);
  const r = await tool(mount.tools, 'reject').handler({ path: 'input', text: 'bad' }, ctx);
  assert.equal((r as { isError?: boolean }).isError, true);
  assert.equal(calls.length, before);
});


// ---- put_file_artifact ------------------------------------------------------
//
// The file channel exists because an artifact VALUE lives in the org database
// and is size-capped, while a step's real output is sometimes a rendered video
// or a screenshot. These tests pin the two properties that make the channel
// safe to hand a model: it reads only from inside the run's own working
// directory, and what it hands back is exactly the envelope the step then
// submits — nothing the artifact schema would reject.

function fileFixture(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'hold-mcp-file-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('put_file_artifact uploads a contained file and returns the submittable envelope', async () => {
  const { dir, cleanup } = fileFixture();
  try {
    writeFileSync(join(dir, 'render.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]));
    const { hub, calls } = mockHub({});
    const mount = createHoldMcp(deps(hub, { workdir: dir }));
    const res = await tool(mount.tools, 'put_file_artifact').handler({ file: 'render.png' }, ctx);
    assert.notEqual((res as { isError?: boolean }).isError, true);
    const body = parse(res);
    assert.deepEqual(body.pointer, {
      __file: 'orgs/TEST/artifacts/wf1/files/' + 'a'.repeat(64),
      hash: 'a'.repeat(64),
      size: 5,
      contentType: 'image/png',
      filename: 'render.png',
    });
    // The content type came from the extension, and the size came from the
    // bytes actually read off disk.
    assert.deepEqual(calls.at(-1), {
      verb: 'put_file_artifact',
      arg: { byteLength: 5, contentType: 'image/png', filename: 'render.png' },
    });
  } finally {
    cleanup();
  }
});

test('put_file_artifact honours an explicit contentType and filename over the extension guess', async () => {
  const { dir, cleanup } = fileFixture();
  try {
    writeFileSync(join(dir, 'clip.bin'), Buffer.from('mp4-ish'));
    const { hub, calls } = mockHub({});
    const mount = createHoldMcp(deps(hub, { workdir: dir }));
    const res = await tool(mount.tools, 'put_file_artifact').handler(
      { file: 'clip.bin', contentType: 'video/mp4', filename: 'walkthrough.mp4' },
      ctx,
    );
    assert.equal(parse(res).pointer.contentType, 'video/mp4');
    assert.equal(parse(res).pointer.filename, 'walkthrough.mp4');
    assert.equal((calls.at(-1)!.arg as { contentType: string }).contentType, 'video/mp4');
  } finally {
    cleanup();
  }
});

test('put_file_artifact guesses application/octet-stream for an unknown extension', async () => {
  const { dir, cleanup } = fileFixture();
  try {
    writeFileSync(join(dir, 'thing.qqq'), Buffer.from('x'));
    const { hub } = mockHub({});
    const mount = createHoldMcp(deps(hub, { workdir: dir }));
    const res = await tool(mount.tools, 'put_file_artifact').handler({ file: 'thing.qqq' }, ctx);
    assert.equal(parse(res).pointer.contentType, 'application/octet-stream');
  } finally {
    cleanup();
  }
});

test('put_file_artifact refuses a path outside the run workdir, and never calls the hub', async () => {
  const { dir, cleanup } = fileFixture();
  try {
    const inner = join(dir, 'work');
    mkdirSync(inner);
    writeFileSync(join(dir, 'secret.pem'), Buffer.from('private'));
    const { hub, calls } = mockHub({});
    const mount = createHoldMcp(deps(hub, { workdir: inner }));
    const res = await tool(mount.tools, 'put_file_artifact').handler({ file: '../secret.pem' }, ctx);
    assert.equal((res as { isError?: boolean }).isError, true);
    assert.match(parse(res).error, /file-artifact-outside-workdir/);
    assert.equal(calls.filter((c) => c.verb === 'put_file_artifact').length, 0);
  } finally {
    cleanup();
  }
});

test('put_file_artifact refuses a symlink that points out of the run workdir', async () => {
  const { dir, cleanup } = fileFixture();
  try {
    const inner = join(dir, 'work');
    mkdirSync(inner);
    writeFileSync(join(dir, 'secret.pem'), Buffer.from('private'));
    // Lexically inside, canonically outside — the case a traversal check alone
    // would happily read.
    symlinkSync(join(dir, 'secret.pem'), join(inner, 'evidence.png'));
    const { hub, calls } = mockHub({});
    const mount = createHoldMcp(deps(hub, { workdir: inner }));
    const res = await tool(mount.tools, 'put_file_artifact').handler({ file: 'evidence.png' }, ctx);
    assert.equal((res as { isError?: boolean }).isError, true);
    assert.match(parse(res).error, /file-artifact-outside-workdir/);
    assert.equal(calls.filter((c) => c.verb === 'put_file_artifact').length, 0);
  } finally {
    cleanup();
  }
});

test('put_file_artifact names a missing file and an empty file distinctly', async () => {
  const { dir, cleanup } = fileFixture();
  try {
    writeFileSync(join(dir, 'empty.png'), Buffer.alloc(0));
    const { hub } = mockHub({});
    const mount = createHoldMcp(deps(hub, { workdir: dir }));
    const missing = await tool(mount.tools, 'put_file_artifact').handler({ file: 'gone.png' }, ctx);
    assert.match(parse(missing).error, /file-artifact-read-failed.*gone\.png/u);
    const empty = await tool(mount.tools, 'put_file_artifact').handler({ file: 'empty.png' }, ctx);
    assert.match(parse(empty).error, /file-artifact-empty/);
  } finally {
    cleanup();
  }
});

test('put_file_artifact validates its arguments before touching the filesystem', async () => {
  const { hub, calls } = mockHub({});
  const mount = createHoldMcp(deps(hub));
  for (const args of [{}, { file: '' }, { file: 'a.png', contentType: '' }, { file: 'a.png', filename: 42 }]) {
    const res = await tool(mount.tools, 'put_file_artifact').handler(args, ctx);
    assert.equal((res as { isError?: boolean }).isError, true, JSON.stringify(args));
    assert.match(parse(res).error, /file-artifact-invalid/);
  }
  assert.equal(calls.length, 0);
});

test('put_file_artifact refuses once the hold is terminal', async () => {
  const { dir, cleanup } = fileFixture();
  try {
    writeFileSync(join(dir, 'render.png'), Buffer.from('x'));
    const { hub, calls } = mockHub({ submit: { outcome: 'green', closed: true } });
    const mount = createHoldMcp(deps(hub, { workdir: dir }));
    await tool(mount.tools, 'submit').handler({ path: 'pr', value: 1, done: true }, ctx);
    assert.equal(await mount.loop.run(), 'stopped');
    const before = calls.length;
    const res = await tool(mount.tools, 'put_file_artifact').handler({ file: 'render.png' }, ctx);
    assert.equal((res as { isError?: boolean }).isError, true);
    assert.match(parse(res).error, /no longer held/);
    assert.equal(calls.length, before);
  } finally {
    cleanup();
  }
});

// Hermetic input-boundary tests, not deployed workflow acceptance evidence.
function optionalInputHolder(cfg: { required?: boolean; producer?: boolean; supplied?: boolean;
  workdir?: string; canonicalChild?: boolean; admissionNow?: () => number; proofHook?: () => Promise<void>;
  reviewerFeedback?: Parameters<typeof createHoldMcp>[0]['reviewerFeedback'];
  requireTrustedInputV2?: boolean } = {}) {
  const definition = buildDef({ name: 'optional-input-holder',
    inputs: [{ name: 'optional', seedOwed: cfg.required ?? false }],
    steps: [{ name: 'planner', consumes: ['optional'], produces: ['plan'] }] });
  const local = definition.steps[0]!;
  const response = defaultOrderResponse();
  if (cfg.canonicalChild) response.workflow = 'wf_child';
  response.order = { ...response.order!, step: 'planner', defDigest: 'a'.repeat(64),
    workflow: response.workflow,
    inputs: ['optional'], outputs: ['plan'], consumes: cfg.supplied ? { optional: 'supplied input' } : {},
    consumedFingerprint: { optional: 1 },
    owes: [{ path: 'plan', version: 1, reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  const wire = { protocol: 'trusted-reference-read-v2', state: 'available', workflow: response.workflow, run: 'run1',
    order: { ...response.order, owes: [{ path: 'plan', version: 1, judgmentRejects: 0, schemaRejects: 0, reasons: [] as Array<Record<string, unknown>> }] },
    inputs: [{ path: 'optional', version: 1, present: cfg.supplied ?? false,
      ...(cfg.supplied ? { value: 'supplied input' as unknown } : {}) }], lease: { claimed: true } };
  let reads = 0;
  let unavailable = false;
  let serviceRefused = false;
  const trustedInputV2 = createTrustedInputV2Admission({ expected: { workflow: 'wf1', run: 'run1' },
    ...(cfg.admissionNow ? { now: cfg.admissionNow, elapsedNow: () => 10 } : {}),
    reader: { async read() {
      reads++;
      if (unavailable) throw new Error('offline');
      if (serviceRefused) return parseTrustedReferenceV2({ protocol: wire.protocol, state: 'unavailable',
	workflow: 'wf1', run: wire.run }, { workflow: 'wf1', run: 'run1' });
      return parseTrustedReferenceV2(JSON.parse(JSON.stringify(wire)),
      { workflow: 'wf1', run: 'run1' });
    } }, instructions: {
      resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step: local }),
      resolveHostedStep: async () => ({ ok: true, step: local,
	declaredInputs: cfg.producer ? [] : definition.inputs, callsProducers: {}, allowedModifiers: [] }),
    }, consumedVerifier: async (order, options) => {
      assert.equal(options?.hardRule, true);
      assert.deepEqual(order.consumes, {});
      await cfg.proofHook?.();
      return { ok: true, order, warnings: [] };
    } });
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub, { trustedInputV2, workdir: cfg.workdir ?? process.cwd(),
    requireTrustedInputV2: cfg.requireTrustedInputV2,
    reviewerFeedback: cfg.reviewerFeedback,
    // Legacy exact membership refuses this order. The service witness must
    // be consulted; accepting via a softened legacy verifier would fail.
    modelOrderVerifier: async order => validModelOrderFields(local, order)
      ? { ok: true } : { ok: false, reason: 'legacy membership refused' },
    // A successful compatibility gate cannot replace the independent read.
    consumedVerifier: async order => ({ ok: true, order, warnings: [] }),
  }));
  return { mount, hub, response, wire, calls, reads: () => reads,
    offline: () => { unavailable = true; }, serviceRefused: () => { serviceRefused = true; },
    serviceRestored: () => { serviceRefused = false; } };
}

test('private per-result gates expire after a newer independent refusal or hold stop', async () => {
  const f = optionalInputHolder();
  const get = tool(f.mount.tools, 'get_order');
  const shown = await get.handler({}, ctx);
  assert.equal(shown.isError, undefined);
  assert.equal(f.mount.readGatedResult?.(shown), f.response);
  assert.equal(f.mount.readGatedResult?.({ ...shown }), undefined, 'serialized or copied tool content is not a private gate');
  f.serviceRefused();
  assert.equal((await get.handler({}, ctx)).isError, true);
  assert.equal(f.mount.readGatedResult?.(shown), undefined);
  f.serviceRestored();
  const fresh = await get.handler({}, ctx);
  assert.equal(fresh.isError, undefined);
  assert.equal(f.mount.readGatedResult?.(fresh), f.response);
  f.mount.loop.stop('released');
  assert.equal(f.mount.readGatedResult?.(fresh), undefined);
});

test('ordinary input holder verifies the canonical child but keeps every submit bound to the requested root', async () => {
  const f = optionalInputHolder({ canonicalChild: true });
  const shown = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(shown.isError, undefined);
  assert.equal(parse(shown).order.workflow, 'wf_child');
  const submitted = await tool(f.mount.tools, 'submit').handler({ path: 'plan', value: 'local control' }, ctx);
  assert.equal(submitted.isError, undefined);
  assert.deepEqual(f.calls.filter(call => call.verb === 'get_order').map(call => call.arg),
    Array.from({ length: 3 }, () => ({ workflow: 'wf1', run: 'run1' })));
  assert.deepEqual(f.calls.find(call => call.verb === 'submit')!.arg,
    { workflow: 'wf1', run: 'run1', path: 'plan', value: 'local control' });
});

test('fully supplied required inputs still require the independent v2 witness before read and submit', async () => {
  const f = optionalInputHolder({ required: true, supplied: true });
  const result = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(f.reads(), 1, 'all-present input must not select the legacy gate');
  assert.deepEqual(parse(result).order.inputWitnesses, [{ path: 'optional', version: 1, present: true }]);
  assert.equal((await tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx)).isError, undefined);
  assert.equal(f.reads(), 3, 'all-present input is checked before signing and before submit');
  assert.equal(f.calls.filter(call => call.verb === 'submit').length, 1);
});

test('fully supplied inputs cannot bypass an offline or independently refused first v2 read', async () => {
  for (const state of ['offline', 'refused'] as const) {
    const f = optionalInputHolder({ required: true, supplied: true });
    if (state === 'offline') f.offline();
    else f.serviceRefused();
    const result = await tool(f.mount.tools, 'get_order').handler({}, ctx);
    assert.equal(result.isError, true);
    assert.match(parse(result).error, /reference-v2-unavailable|service-unavailable/);
    assert.equal(f.mount.readGatedOrder(), undefined);
    assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
  }
});

test('fully supplied input witness movement or independent lease loss fences every consequence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'present-v2-upload-'));
  try {
    const file = join(dir, 'output.txt');
    writeFileSync(file, 'test');
    for (const state of ['value', 'version', 'lost', 'offline'] as const) {
      const f = optionalInputHolder({ required: true, supplied: true, workdir: dir });
      assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
      if (state === 'value') {
	f.wire.order.consumes = { optional: 'changed' };
	f.wire.inputs[0]!.value = 'changed';
      } else if (state === 'version') {
	f.wire.order.consumedFingerprint = { optional: 2 };
	f.wire.inputs[0]!.version = 2;
      } else if (state === 'lost') f.serviceRefused();
      else f.offline();
      for (const [name, args] of [
	['get_order', {}], ['submit', { path: 'plan', value: {} }],
	['reject', { path: 'optional', text: 'bad' }], ['ask', { path: 'plan', question: 'why' }],
	['put_file_artifact', { file }],
      ] as const) {
	assert.equal((await tool(f.mount.tools, name).handler(args, ctx)).isError, true, state + ': ' + name);
      }
      assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
      assert.equal(f.mount.readGatedOrder(), undefined);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function unconsumedInputWorkdirHolder(cfg: { noReader?: boolean } = {}) {
  const definition = buildDef({ name: 'unconsumed-input-cwd', inputs: [{ name: 'config', seedOwed: true }],
    steps: [{ name: 'planner', consumes: [], workdirFrom: 'config.path', produces: ['plan'] }] });
  const local = definition.steps[0]!;
  const response = defaultOrderResponse();
  response.order = { ...response.order!, step: 'planner', defDigest: 'a'.repeat(64),
    inputs: [], outputs: ['plan'], consumes: {}, consumedFingerprint: {}, workdir: '/owned/workdir',
    owes: [{ path: 'plan', version: 1, reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  const wire = { protocol: 'trusted-reference-read-v2', state: 'available', workflow: 'wf1', run: 'run1',
    order: { ...response.order, owes: [{ path: 'plan', version: 1, judgmentRejects: 0, schemaRejects: 0, reasons: [] }] }, inputs: [],
    workdirInput: { stem: 'config', version: 1, value: { path: '/owned/workdir' } }, lease: { claimed: true } };
  let reads = 0;
  let unavailable = false;
  const trustedInputV2 = createTrustedInputV2Admission({ expected: { workflow: 'wf1', run: 'run1' },
    reader: { async read() {
      reads++;
      if (unavailable) throw new Error('offline');
      return parseTrustedReferenceV2(wire, { workflow: 'wf1', run: 'run1' });
    } }, instructions: {
      resolveCommand: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
      resolveStep: async () => ({ ok: true, step: local }),
      resolveHostedStep: async () => ({ ok: true, step: local,
	declaredInputs: definition.inputs, callsProducers: {}, allowedModifiers: [] }),
    }, consumedVerifier: async order => ({ ok: true, order, warnings: [] }) });
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub, { ...(cfg.noReader ? {} : { trustedInputV2 }),
    modelOrderVerifier: async order => validModelOrderFields(local, order, ['config'])
      ? { ok: true, requiresInputWitness: true } : { ok: false, reason: 'local fields differ' },
  }));
  return { mount, hub, wire, response, reads: () => reads, calls, offline: () => { unavailable = true; } };
}

test('zero consumed inputs do not bypass a declared unconsumed workdir witness', async () => {
  const f = unconsumedInputWorkdirHolder();
  const result = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(f.reads(), 1);
  assert.equal(f.mount.readGatedOrder()?.order?.workdir, '/owned/workdir');
  assert.deepEqual(parse(result).order.consumes, {});
});

test('unconsumed workdir witness outage and value or version movement fence reads and writes', async () => {
  for (const change of ['first-offline', 'offline', 'value', 'version'] as const) {
    const f = unconsumedInputWorkdirHolder();
    if (change !== 'first-offline') {
      assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
    }
    if (change === 'offline' || change === 'first-offline') f.offline();
    else if (change === 'version') f.wire.workdirInput.version = 2;
    else f.wire.workdirInput.value.path = '/changed/workdir';
    for (const [name, args] of [['get_order', {}], ['submit', { path: 'plan', value: {} }],
      ['ask', { path: 'plan', question: 'why' }]] as const) {
      const result = await tool(f.mount.tools, name).handler(args, ctx);
      assert.equal(result.isError, true, change + ': ' + name);
    }
    assert.equal(f.mount.readGatedOrder(), undefined);
    assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
  }
});

test('unconsumed workdir witness requirement cannot fall back when its reader is missing', async () => {
  const f = unconsumedInputWorkdirHolder({ noReader: true });
  const result = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, true);
  assert.match(parse(result).error, /witness reader unavailable/);
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

test('unconsumed workdir version movement during submit preparation is refused by the final read', async () => {
  const f = unconsumedInputWorkdirHolder();
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  const originalRead = f.hub.getOrder;
  let reads = 0;
  f.hub.getOrder = async req => {
    if (++reads === 2) f.wire.workdirInput.version = 2;
    return originalRead(req);
  };
  const result = await tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
  assert.equal(result.isError, true);
  assert.match(parse(result).error, /claim input observation changed/);
  assert.equal(reads, 2);
  assert.equal(f.calls.some(call => call.verb === 'submit'), false);
});

test('ordinary held MCP admits witnessed optional absence and never synthesizes a value', async () => {
  const f = optionalInputHolder();
  const get = tool(f.mount.tools, 'get_order');
  const result = await get.handler({}, ctx);
  assert.equal(result.isError, undefined);
  const view = parse(result).order;
  assert.deepEqual(view.inputs, ['optional']);
  assert.deepEqual(view.consumes, {});
  assert.deepEqual(view.inputWitnesses, [{ path: 'optional', version: 1, present: false }]);
  assert.equal(f.reads(), 1);
  const submitted = await tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
  assert.equal(submitted.isError, undefined);
  assert.equal(f.reads(), 3, 'fresh witness before signing and immediately before submit');
  assert.equal(f.calls.filter(call => call.verb === 'submit').length, 1);
});

test('native rework projects verified reasons and counters in get_order while omitting previousValue', async () => {
  const f = optionalInputHolder({ supplied: true, requireTrustedInputV2: true });
  const reason = { text: 'Fix edge case on empty list', at: 1, action: 'reject', by: 'reviewer', kind: 'judgment' };
  const owed = f.response.order!.owes[0]!;
  owed.judgmentRejects = 1;
  owed.reasons = [reason];
  owed.previousValue = 'PRIVATE_PREVIOUS_OUTPUT';
  const get = tool(f.mount.tools, 'get_order');
  assert.equal((await get.handler({}, ctx)).isError, true, 'must refuse when v2 wire disagrees on reasons');
  f.wire.order.owes[0]!.judgmentRejects = 1;
  f.wire.order.owes[0]!.reasons = [reason];
  const result = await get.handler({}, ctx);
  assert.equal(result.isError, undefined);
  assert.deepEqual(parse(result).order.consumes, { optional: 'supplied input' });
  assert.deepEqual(parse(result).order.owes, [{
    path: 'plan',
    version: 1,
    judgmentRejects: 1,
    schemaRejects: 0,
    reasons: [reason],
  }]);
  assert.equal(parse(result).order.reworkFeedback, undefined);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PREVIOUS_OUTPUT/);
  const submit = tool(f.mount.tools, 'submit');
  assert.equal((await submit.handler({ path: 'plan', value: {} }, ctx)).isError, undefined);
  f.wire.order.owes[0]!.reasons = [{ ...reason, text: 'changed feedback' }];
  assert.equal((await submit.handler({ path: 'plan', value: {} }, ctx)).isError, true);
  assert.equal(f.calls.filter(call => call.verb === 'submit').length, 1);
});

test('replacement maker must receive current signed corrections before submitting when witness socket is configured', async () => {
  let reason: string | undefined = 'Include untracked files in the acceptance check';
  const f = optionalInputHolder({ supplied: true, requireTrustedInputV2: true, reviewerFeedback: {
    async read() { return reason ? [{ path: 'plan', rejectedVersion: 1, reviewer: 'audit', reason }] : []; },
    async reject() { throw new Error('unexpected rejection'); },
    async close() {},
  } });
  const historyEntry = { text: 'unsigned history', at: 1, action: 'reject', by: 'audit', kind: 'judgment' };
  const owed = f.response.order!.owes[0]!;
  owed.version = f.wire.order.owes[0]!.version = 2;
  owed.judgmentRejects = f.wire.order.owes[0]!.judgmentRejects = 1;
  owed.reasons = [historyEntry];
  f.wire.order.owes[0]!.reasons = [historyEntry];
  const get = () => tool(f.mount.tools, 'get_order').handler({}, ctx);
  const submit = () => tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
  assert.match(parse(await submit()).error, /Call get_order/);
  const first = await get();
  assert.equal(parse(first).order.reviewerCorrections[0].reason, reason);
  assert.equal(parse(first).order.reworkFeedback, undefined);
  reason = undefined;
  assert.match(parse(await submit()).error, /unavailable/);
  reason = 'Check staged, unstaged, and untracked files';
  assert.match(parse(await submit()).error, /Call get_order/);
  assert.equal(f.calls.some(call => call.verb === 'submit'), false);
  assert.equal(parse(await get()).order.reviewerCorrections[0].reason, reason);
  assert.equal((await submit()).isError, undefined);
  assert.equal(f.calls.filter(call => call.verb === 'submit').length, 1);
});

test('required and producer input absence refuse read and every mutation', async () => {
  for (const cfg of [{ required: true }, { producer: true }]) {
    const f = optionalInputHolder(cfg);
    for (const [name, args] of [
      ['get_order', {}], ['submit', { path: 'plan', value: {} }],
      ['reject', { path: 'optional', text: 'bad' }], ['ask', { path: 'plan', question: 'why' }],
    ] as const) {
      const result = await tool(f.mount.tools, name).handler(args, ctx);
      assert.equal(result.isError, true);
      assert.match(parse(result).error, /unwitnessed-absence/);
    }
    assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
  }
});

test('held MCP refuses a dropped supplied value and changed witness or claim version', async () => {
  for (const change of ['dropped', 'version', 'witness'] as const) {
    const f = optionalInputHolder();
    assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
    if (change === 'dropped') {
      f.wire.inputs[0] = { path: 'optional', version: 1, present: true, value: 'supplied' } as typeof f.wire.inputs[0];
      f.wire.order.consumes = { optional: 'supplied' };
    } else if (change === 'version') {
      f.response.order!.consumedFingerprint!.optional = 2;
      f.wire.order.consumedFingerprint = { optional: 2 };
      f.wire.inputs[0]!.version = 2;
    } else {
      // Service input witness movement cannot become a legacy fallback.
      f.response.order!.consumes = { optional: 'now-present' };
      f.wire.order.consumes = { optional: 'now-present' };
      f.wire.inputs[0] = { path: 'optional', version: 1, present: true, value: 'now-present' } as typeof f.wire.inputs[0];
    }
    const result = await tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
    assert.equal(result.isError, true);
    assert.equal(f.calls.some(call => call.verb === 'submit'), false);
    assert.equal(f.mount.readGatedOrder(), undefined);
  }
});

test('a lost claim or unavailable witness blocks reject, ask and upload after an accepted read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optional-v2-upload-'));
  try {
    const file = join(dir, 'output.txt');
    writeFileSync(file, 'test');
    for (const state of ['offline', 'lost'] as const) {
      const f = optionalInputHolder({ workdir: dir });
      assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
      if (state === 'offline') f.offline();
      else f.response.lease.claimed = false;
      for (const [name, args] of [
	['reject', { path: 'optional', text: 'bad' }],
	['ask', { path: 'plan', question: 'why' }],
	['put_file_artifact', { file }],
      ] as const) {
	const result = await tool(f.mount.tools, name).handler(args, ctx);
	assert.equal(result.isError, true);
	assert.match(parse(result).error, /reference unavailable|reference-v2-unavailable|identity refusal/);
      }
      assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a claim changing during submit preparation is refused by the final observation', async () => {
  const f = optionalInputHolder();
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  const originalRead = f.hub.getOrder;
  let submitReads = 0;
  f.hub.getOrder = async req => {
    if (++submitReads === 2) {
      f.response.order!.consumedFingerprint!.optional = 2;
      f.wire.order.consumedFingerprint = { optional: 2 };
      f.wire.inputs[0]!.version = 2;
    }
    return originalRead(req);
  };
  const result = await tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
  assert.equal(result.isError, true);
  assert.match(parse(result).error, /claim input observation changed/);
  assert.equal(submitReads, 2);
  assert.equal(f.calls.some(call => call.verb === 'submit'), false);
});

// A producer proof is not rejecting-actor or history authority. Normal holders
// must consult the existing Service refusal even when the step consumes nothing.
function zeroInputFeedbackHolder(reason = 'service-stale', requireTrustedInputV2 = false) {
  const response = defaultOrderResponse();
  response.order = { ...response.order!, inputs: [], consumes: {}, consumedFingerprint: {},
    owes: [{ path: 'pr', version: 1, reasons: [], judgmentRejects: 0, schemaRejects: 0 }] };
  let reads = 0;
  let offline = false;
  const { hub, calls } = mockHub({ getOrder: response });
  const mount = createHoldMcp(deps(hub, {
    requireTrustedInputV2,
    consumedVerifier: async order => ({ ok: true, order, warnings: [] }),
    trustedInputV2: { async observe() {
      reads++;
      return { ok: false, reason: offline ? 'reference-v2-unavailable' : reason };
    } },
  }));
  return { response, mount, hub, calls, reads: () => reads, offline: () => { offline = true; } };
}

test('native holder retries transient witness reads on the same order before calling submit once', async () => {
  const response = defaultOrderResponse();
  const { hub, calls } = mockHub({ getOrder: response });
  const delays: number[] = [];
  let reads = 0;
  const mount = createHoldMcp(deps(hub, {
    requireTrustedInputV2: true,
    retryTrustedInputReads: true,
    sleep: async (ms) => { delays.push(ms); },
    trustedInputV2: { async observe(order) {
	assert.equal(order, response.order);
	assert.equal(calls.some(call => call.verb === 'submit'), false);
	if (++reads === 1) return { ok: false, reason: 'reference timeout', retryableTransport: true };
	if (reads === 2) return { ok: false, reason: 'HTTP 503', retryableTransport: true, retryAfterMs: 2_000 };
	return { ok: true, order, step: {} as never, packetDigest: 'packet', witnessDigest: 'witness',
	  inputs: [], observedAt: 0, expiresAt: 5_000 };
    } },
  }));
  const result = await tool(mount.tools, 'submit').handler({ path: 'pr', value: {} }, ctx);
  assert.equal(result.isError, undefined);
  assert.deepEqual(delays, [500, 2_000]);
  assert.equal(reads, 4, 'one successful retry and a separate final witness before the write');
  assert.equal(calls.filter(call => call.verb === 'submit').length, 1);
});

test('cancelling a native holder request in witness backoff prevents another read or submit', async () => {
  const { hub, calls } = mockHub({ getOrder: defaultOrderResponse() });
  const pause = deferredWitness();
  let reads = 0;
  let cancelled = false;
  let cancel = () => {};
  const callContext: ToolCallContext = { get cancelled() { return cancelled; },
    onCancel(callback) { cancel = callback; }, sendProgress: () => {} };
  const mount = createHoldMcp(deps(hub, {
    requireTrustedInputV2: true,
    retryTrustedInputReads: true,
    sleep: () => pause.wait(),
    trustedInputV2: { async observe() {
	reads++;
	return { ok: false, reason: 'reference timeout', retryableTransport: true };
    } },
  }));
  const pending = tool(mount.tools, 'submit').handler({ path: 'pr', value: {} }, callContext);
  await pause.paused;
  cancelled = true;
  cancel();
  pause.release();
  const result = await pending;
  assert.match(parse(result).error, /call-cancelled/);
  assert.equal(reads, 1);
  assert.equal(calls.some(call => call.verb === 'submit'), false);
});

test('stopping the native holder interrupts its witness backoff immediately', async () => {
  const { hub, calls } = mockHub({ getOrder: defaultOrderResponse() });
  const pause = deferredWitness();
  let waitSignal: AbortSignal | undefined;
  let reads = 0;
  const mount = createHoldMcp(deps(hub, {
    requireTrustedInputV2: true,
    retryTrustedInputReads: true,
    sleep: async (_ms, signal) => {
      waitSignal = signal;
      await pause.wait();
      signal?.throwIfAborted();
    },
    trustedInputV2: { async observe() {
	reads++;
	return { ok: false, reason: 'reference timeout', retryableTransport: true };
    } },
  }));
  const pending = tool(mount.tools, 'submit').handler({ path: 'pr', value: {} }, ctx);
  await pause.paused;
  mount.loop.stop('fixture stopped', { release: false });
  assert.equal(waitSignal?.aborted, true);
  pause.release();
  assert.match(parse(await pending).error, /order no longer held/);
  assert.equal(reads, 1);
  assert.equal(calls.some(call => call.verb === 'submit'), false);
});

test('conflicting first contact aborts a native ask already waiting to retry its witness', async () => {
  const first = defaultOrderResponse();
  first.workflow = first.order!.workflow = 'child-wf';
  const rebound = defaultOrderResponse();
  rebound.workflow = rebound.order!.workflow = 'unrelated-wf';
  const { hub, calls } = mockHub({ getOrder: [first, rebound] });
  const pause = deferredWitness();
  let waitSignal: AbortSignal | undefined;
  let reads = 0;
  const mount = createHoldMcp(deps(hub, {
    requireTrustedInputV2: true,
    retryTrustedInputReads: true,
    sleep: async (_ms, signal) => {
	if (signal === undefined) return new Promise<void>(() => {});
	waitSignal = signal;
	await pause.wait();
	signal.throwIfAborted();
    },
    trustedInputV2: { async observe(order) {
	assert.equal(order, first.order);
	reads++;
	return { ok: false, reason: 'reference timeout', retryableTransport: true };
    } },
  }));
  const pending = tool(mount.tools, 'ask').handler({ path: 'pr', question: 'Confirm fixture input?' }, ctx);
  await pause.paused;
  const holding = mount.loop.run();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(waitSignal?.aborted, true);
  pause.release();
  assert.match(parse(await pending).error, /order identity refusal/);
  assert.equal(reads, 1);
  assert.equal(calls.some(call => call.verb === 'ask'), false);
  mount.loop.stop('test', { release: false });
  assert.equal(await holding, 'stopped');
});

test('hosted zero-input orders require the independent reader before display or submit', async () => {
  const f = zeroInputFeedbackHolder('service-stale', true);
  assert.equal(f.response.order!.owes[0]!.reasons.length, 0);
  for (const [name, args] of [['get_order', {}], ['submit', { path: 'pr', value: {} }]] as const) {
    const refused = await tool(f.mount.tools, name).handler(args, ctx);
    assert.equal(refused.isError, true);
    assert.match(parse(refused).error, /service-stale/);
  }
  assert.equal(f.reads(), 2);
  assert.equal(f.calls.some(call => call.verb === 'submit'), false);
});

test('hosted first contact with no order cannot perform any held mutation', async () => {
  const f = zeroInputFeedbackHolder('service-stale', true);
  f.response.order = null;
  for (const [name, args] of [
    ['submit', { path: 'pr', value: {} }],
    ['reject', { path: 'pr', text: 'why' }],
    ['ask', { path: 'pr', question: 'why' }],
    ['put_file_artifact', { file: 'package.json' }],
  ] as const) {
    const refused = await tool(f.mount.tools, name).handler(args, ctx);
    assert.equal(refused.isError, true);
    assert.match(parse(refused).error, /no live order/);
  }
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

test('normal zero-input feedback requires the v2 witness instead of entering the static compatibility path', async () => {
  for (const field of ['reasons', 'judgmentRejects', 'schemaRejects'] as const) {
    const f = zeroInputFeedbackHolder('service-stale');
    const owed = f.response.order!.owes[0]!;
    if (field === 'reasons') owed.reasons = [{ text: 'untrusted actor feedback', at: 1,
      action: 'reject', by: 'unverified-test-actor', kind: 'judgment' }];
    else owed[field] = 1;
    for (const [name, args] of [['get_order', {}], ['submit', { path: 'pr', value: {} }],
      ['ask', { path: 'pr', question: 'why' }], ['reject', { path: 'pr', text: 'retry' }]] as const) {
      const refused = await tool(f.mount.tools, name).handler(args, ctx);
      assert.equal(refused.isError, true, field + ': ' + name);
      assert.match(parse(refused).error, /service-stale/);
      assert.doesNotMatch(JSON.stringify(parse(refused)), /untrusted actor feedback/);
    }
    assert.equal(f.reads(), 4);
    assert.equal(f.mount.readGatedOrder(), undefined);
    assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
  }
});

test('zero-input feedback arriving before submit is refused when witness refuses and stays latched', async () => {
  const f = zeroInputFeedbackHolder('service-stale');
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  assert.equal(f.reads(), 0, 'an empty static packet retains compatibility');
  f.response.order!.owes[0]!.judgmentRejects = 1;
  const refused = await tool(f.mount.tools, 'submit').handler({ path: 'pr', value: {} }, ctx);
  assert.equal(refused.isError, true);
  assert.match(parse(refused).error, /service-stale/);
  f.response.order!.owes[0]!.judgmentRejects = 0;
  f.offline();
  const removed = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(removed.isError, true);
  assert.match(parse(removed).error, /reference-v2-unavailable/);
  assert.equal(f.mount.readGatedOrder(), undefined);
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

// Routing is an explicitly unsupported Service v2 branch. These local sidecars
// are synthetic boundary fixtures, not signed routing or native claim evidence.
test('zero-input routing presence refuses model access and every consequence', async () => {
  for (const routing of [{}, null]) {
    const f = zeroInputFeedbackHolder('service-routing-unsupported');
    Object.assign(f.response.order!, { routing });
    for (const [name, args] of [['get_order', {}], ['submit', { path: 'pr', value: {} }],
      ['ask', { path: 'pr', question: 'why' }], ['reject', { path: 'pr', text: 'retry' }]] as const) {
      const refused = await tool(f.mount.tools, name).handler(args, ctx);
      assert.equal(refused.isError, true, name);
      assert.match(parse(refused).error, /service-routing-unsupported/);
    }
    assert.equal(f.reads(), 4);
    assert.equal(f.mount.readGatedOrder(), undefined);
    assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
  }
});

test('zero-input routing appearing at final submit read fences the write and latches admission', async () => {
  const f = zeroInputFeedbackHolder('service-routing-unsupported');
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  assert.equal(f.reads(), 0, 'empty static compatibility stays available');
  const originalRead = f.hub.getOrder;
  let reads = 0;
  f.hub.getOrder = async req => {
    if (++reads === 2) Object.assign(f.response.order!, { routing: {} });
    return originalRead(req);
  };
  const refused = await tool(f.mount.tools, 'submit').handler({ path: 'pr', value: {} }, ctx);
  assert.equal(refused.isError, true);
  assert.match(parse(refused).error, /service-routing-unsupported/);
  assert.equal(reads, 2, 'routing moved after signing, before the write');
  Reflect.deleteProperty(f.response.order!, 'routing');
  f.offline();
  const removed = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(removed.isError, true);
  assert.match(parse(removed).error, /reference-v2-unavailable/);
  assert.equal(f.mount.readGatedOrder(), undefined);
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

// Injected local clocks exercise admission expiry, not native clock-fault proof.
test('ordinary holder refuses wall-expired admission before exposing an input order', async () => {
  let samples = 0;
  const f = optionalInputHolder({ admissionNow: () => ++samples === 1 ? 1_000 : 6_000 });
  const result = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(result.isError, true);
  assert.match(parse(result).error, /observation-expired/);
  assert.equal(f.mount.readGatedOrder(), undefined);
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

test('ordinary holder fences wall expiry during the final observation after signing', async () => {
  let samples = 0;
  const f = optionalInputHolder({ admissionNow: () => ++samples < 6 ? 1_000 : 6_000 });
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  const result = await tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
  assert.equal(result.isError, true);
  assert.match(parse(result).error, /observation-expired/);
  assert.equal(samples, 6, 'initial, pre-sign and final observations sampled');
  assert.equal(f.reads(), 3);
  assert.equal(f.mount.readGatedOrder(), undefined);
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

function deferredWitness() {
  let release!: () => void;
  let entered!: () => void;
  const resumed = new Promise<void>(resolve => { release = resolve; });
  const paused = new Promise<void>(resolve => { entered = resolve; });
  return { release, paused, async wait() { entered(); await resumed; } };
}

test('an overlapping witness refusal cannot be undone by an earlier pending model read', async () => {
  const pause = deferredWitness();
  let proofs = 0;
  const f = optionalInputHolder({ proofHook: async () => { if (++proofs === 1) await pause.wait(); } });
  const older = tool(f.mount.tools, 'get_order').handler({}, ctx);
  await pause.paused;
  f.serviceRefused();
  const newer = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(newer.isError, true);
  pause.release();
  const late = await older;
  assert.equal(late.isError, true);
  assert.match(parse(late).error, /superseded.*refusal/);
  assert.equal(f.mount.readGatedOrder(), undefined);
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

test('an overlapping witness refusal fences pending final submission without clearing a newer verified read', async () => {
  const pause = deferredWitness();
  let proofs = 0;
  const f = optionalInputHolder({ proofHook: async () => { if (++proofs === 3) await pause.wait(); } });
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  const older = tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
  await pause.paused;
  f.serviceRefused();
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, true);
  f.serviceRestored();
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  const newest = f.mount.readGatedOrder();
  pause.release();
  const late = await older;
  assert.equal(late.isError, true);
  assert.match(parse(late).error, /superseded.*refusal/);
  assert.equal(f.mount.readGatedOrder(), newest, 'stale completion must not erase later verified state');
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

test('overlapping healthy witness reads remain admissible', async () => {
  const pause = deferredWitness();
  let proofs = 0;
  const f = optionalInputHolder({ proofHook: async () => { if (++proofs === 1) await pause.wait(); } });
  const older = tool(f.mount.tools, 'get_order').handler({}, ctx);
  await pause.paused;
  const newer = await tool(f.mount.tools, 'get_order').handler({}, ctx);
  assert.equal(newer.isError, undefined);
  pause.release();
  assert.equal((await older).isError, undefined);
  assert.equal(f.reads(), 2);
  assert.ok(f.mount.readGatedOrder());
  assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
});

test('pre-cancelled normal holder calls stop before any read or consequence', async () => {
  const cancelledCtx: ToolCallContext = { cancelled: true, onCancel: () => {}, sendProgress: () => {} };
  for (const [name, args] of [['get_order', {}], ['submit', { path: 'plan', value: {} }],
    ['ask', { path: 'plan', question: 'why' }], ['reject', { path: 'optional', text: 'retry' }],
    ['put_file_artifact', { file: 'never-opened.txt' }]] as const) {
    const f = optionalInputHolder();
    const result = await tool(f.mount.tools, name).handler(args, cancelledCtx);
    assert.equal(result.isError, true, name);
    assert.match(parse(result).error, /call-cancelled/);
    assert.deepEqual(f.calls, []);
  }
});

for (const phase of ['initial', 'final'] as const) {
  test(`normal holder cancellation during ${phase} verification prevents submit`, async () => {
    const pause = deferredWitness();
    let cancelled = false;
    let proofs = 0;
    const callContext: ToolCallContext = { get cancelled() { return cancelled; },
      onCancel: () => {}, sendProgress: () => {} };
    const f = optionalInputHolder({ proofHook: async () => {
      if (++proofs === (phase === 'initial' ? 1 : 2)) await pause.wait();
    } });
    const pending = tool(f.mount.tools, 'submit').handler({ path: 'plan', value: {} }, callContext);
    await pause.paused;
    cancelled = true;
    pause.release();
    const result = await pending;
    assert.equal(result.isError, true);
    assert.match(parse(result).error, /call-cancelled/);
    assert.equal(f.calls.some(call => call.verb !== 'get_order'), false);
  });
}

test('cancelling an older pending model read preserves a newer verified request', async () => {
  const pause = deferredWitness();
  let proofs = 0;
  let cancelled = false;
  const callContext: ToolCallContext = { get cancelled() { return cancelled; },
    onCancel: () => {}, sendProgress: () => {} };
  const f = optionalInputHolder({ proofHook: async () => { if (++proofs === 1) await pause.wait(); } });
  const pending = tool(f.mount.tools, 'get_order').handler({}, callContext);
  await pause.paused;
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  const newest = f.mount.readGatedOrder();
  cancelled = true;
  pause.release();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(parse(result).error, /call-cancelled/);
  assert.equal(f.mount.readGatedOrder(), newest);
  assert.equal((await tool(f.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
});

test('batch reject forwards rejections array atomically and stops the lease loop on closed: true', async () => {
  const { hub, calls } = mockHub({
    reject: { ok: true, closed: true },
  });
  const mount = createHoldMcp(deps(hub));

  const rejectTool = tool(mount.tools, 'reject');
  const res = await rejectTool.handler({
    rejections: [
      { path: 'architectureA', text: 'fix verificationLever' },
      { path: 'executionPackage', text: 'fix read ledger', requested: 'deep' },
    ],
  }, ctx);
  assert.equal(res.isError, undefined);
  assert.equal(parse(res).closed, true);
  assert.deepEqual(calls.filter((c) => c.verb === 'reject').map((c) => c.arg), [{
    workflow: 'wf1',
    run: 'run1',
    rejections: [
      { path: 'architectureA', text: 'fix verificationLever' },
      { path: 'executionPackage', text: 'fix read ledger', requested: 'deep' },
    ],
  }]);

  // Validation errors for malformed single/batch combinations (fresh mount because the closed batch stopped the prior hold)
  const freshRejectTool = tool(createHoldMcp(deps(mockHub({}).hub)).tools, 'reject');
  const badBoth = await freshRejectTool.handler({
    path: 'architectureA',
    text: 'both',
    rejections: [{ path: 'executionPackage', text: 'also' }],
  }, ctx);
  assert.equal(badBoth.isError, true);
  assert.match(parse(badBoth).error, /either/);

  const badEmpty = await freshRejectTool.handler({ rejections: [] }, ctx);
  assert.equal(badEmpty.isError, true);
  assert.match(parse(badEmpty).error, /non-empty array/);
});

test('hold --mcp allows retrying submit after a same-claim schema rejection while failing closed on any actual input or identity mutation', async () => {
  // (a) Schema rejection on submit #1 keeps claim open, mutates owes[].schemaRejects & appends engine schema-reject reason;
  //     retrying submit #2 (and re-reading get_order) succeeds without false `claim input observation changed` refusal.
  const f = optionalInputHolder({ supplied: true, requireTrustedInputV2: true });
  let submitAttempt = 0;
  f.hub.submit = async (req) => {
    submitAttempt += 1;
    f.calls.push({ verb: 'submit', arg: req });
    if (submitAttempt === 1) {
      const schemaReason = {
        at: 1000,
        action: 'schema-reject' as const,
        kind: 'validation' as const,
        by: 'engine',
        text: 'expected object with required field "summary"',
      };
      f.response.order!.owes[0]!.schemaRejects = 1;
      f.response.order!.owes[0]!.reasons = [schemaReason];
      f.wire.order.owes[0]!.schemaRejects = 1;
      f.wire.order.owes[0]!.reasons = [schemaReason];
      return { text: 'schema rejected', outcome: 'schema-rejected', closed: false };
    }
    return { text: 'accepted', outcome: 'green', closed: true };
  };

  const get = tool(f.mount.tools, 'get_order');
  const submit = tool(f.mount.tools, 'submit');

  const firstGet = await get.handler({}, ctx);
  assert.equal(firstGet.isError, undefined);

  const firstSubmit = await submit.handler({ path: 'plan', value: { wrong: true } }, ctx);
  assert.equal(firstSubmit.isError, undefined);
  assert.equal(parse(firstSubmit).outcome, 'schema-rejected');
  assert.equal(parse(firstSubmit).closed, false);

  // Calling get_order after schema rejection sees updated schemaRejects & reason and stays admitted.
  const secondGet = await get.handler({}, ctx);
  assert.equal(secondGet.isError, undefined);
  assert.equal(parse(secondGet).order.owes[0].schemaRejects, 1);

  // Retrying submit with valid payload succeeds and closes the run!
  const retrySubmit = await submit.handler({ path: 'plan', value: { summary: 'fixed' } }, ctx);
  assert.equal(retrySubmit.isError, undefined);
  assert.equal(parse(retrySubmit).outcome, 'green');
  assert.equal(parse(retrySubmit).closed, true);
  assert.equal(submitAttempt, 2);

  // (b) ANY mutation to actual inputs, artifact values/versions, workdir, or order identity STILL fails closed.
  const mutations: Array<{ name: string; mutate: (holder: ReturnType<typeof optionalInputHolder>) => void }> = [
    {
      name: 'consumed input value changed',
      mutate: (h) => {
        h.response.order!.consumes = { optional: 'mutated input' };
        h.wire.order.consumes = { optional: 'mutated input' };
        h.wire.inputs[0]!.value = 'mutated input';
      },
    },
    {
      name: 'consumed input version changed',
      mutate: (h) => {
        h.response.order!.consumedFingerprint = { optional: 2 };
        h.wire.order.consumedFingerprint = { optional: 2 };
        h.wire.inputs[0]!.version = 2;
      },
    },
    {
      name: 'order defDigest changed',
      mutate: (h) => {
        const otherDigest = 'b'.repeat(64);
        h.response.order!.defDigest = otherDigest;
        h.wire.order.defDigest = otherDigest;
      },
    },
    {
      name: 'owed version changed',
      mutate: (h) => {
        h.response.order!.owes[0]!.version = 2;
        h.wire.order.owes[0]!.version = 2;
      },
    },
    {
      name: 'non-schema-reject reason injected',
      mutate: (h) => {
        const injected = { at: 2000, action: 'reject' as const, kind: 'judgment' as const, by: 'reviewer', text: 'injected' };
        h.response.order!.owes[0]!.reasons = [injected];
        h.wire.order.owes[0]!.reasons = [injected];
      },
    },
  ];

  for (const { name, mutate } of mutations) {
    const h = optionalInputHolder({ supplied: true, requireTrustedInputV2: true });
    assert.equal((await tool(h.mount.tools, 'get_order').handler({}, ctx)).isError, undefined, name);
    mutate(h);
    const refused = await tool(h.mount.tools, 'submit').handler({ path: 'plan', value: { summary: 'ok' } }, ctx);
    assert.equal(refused.isError, true, `${name}: must fail closed`);
    assert.match(parse(refused).error, /claim input observation changed/, name);
    assert.equal(h.calls.some((c) => c.verb === 'submit'), false, `${name}: must never submit`);
  }

  // Workdir mutation also still fails closed.
  const wdHolder = unconsumedInputWorkdirHolder();
  assert.equal((await tool(wdHolder.mount.tools, 'get_order').handler({}, ctx)).isError, undefined);
  wdHolder.wire.workdirInput.value = { path: '/tmp/other-workdir' };
  wdHolder.wire.order.workdir = '/tmp/other-workdir';
  wdHolder.response.order!.workdir = '/tmp/other-workdir';
  const wdRefused = await tool(wdHolder.mount.tools, 'submit').handler({ path: 'plan', value: {} }, ctx);
  assert.equal(wdRefused.isError, true);
  assert.match(parse(wdRefused).error, /claim input observation changed/);
  assert.equal(wdHolder.calls.some((c) => c.verb === 'submit'), false);
});

test('submit validates normalized values against locally verified StepDef schema before signing or calling hub.submit', async () => {
  const localStep = buildDef({
    name: 'local-step-schema',
    steps: [
      {
        name: 'producer',
        produces: [
          {
            name: 'result',
            schema: {
              type: 'object',
              required: ['plan'],
              properties: {
                plan: {
                  type: 'object',
                  required: ['steps'],
                  properties: {
                    steps: { type: 'array', minItems: 1, items: { type: 'string' } },
                  },
                },
              },
              additionalProperties: false,
            },
          },
        ],
      },
    ],
  }).steps[0]!;

  let sshRuns = 0;
  const countedSsh: SshProcessAdapter = {
    probe: () => ({ status: 255, stderr: Buffer.from('No principal matched\n') }),
    async run(cmd, args, opts) {
      sshRuns += 1;
      return fakeSshProcess().run(cmd, args, opts);
    },
  };

  const { hub, calls } = mockHub({
    getOrder: producerOrderResponse(),
    submit: { outcome: 'green', closed: true },
  });
  const mount = createHoldMcp(deps(hub, {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: countedSsh,
    modelOrderVerifier: async () => ({ ok: true, step: localStep }),
  }));

  const submit = tool(mount.tools, 'submit');
  const bad = await submit.handler({ path: 'result', value: { plan: { steps: [] } } }, ctx);
  assert.equal(bad.isError, true);
  const badBody = parse(bad);
  assert.equal(badBody.path, 'result');
  assert.match(badBody.error, /submit schema validation failed for "result"/);
  assert.ok(Array.isArray(badBody.issues));
  assert.ok(badBody.issues.some((i: { path: string }) => i.path === '#/plan/steps'));
  assert.equal(sshRuns, 0, 'invalid payload must never invoke ssh-keygen signing');
  assert.equal(calls.filter((c) => c.verb === 'submit').length, 0, 'invalid payload must never call hub.submit');

  const ok = await submit.handler({ path: 'result', value: { plan: { steps: ['a'] } } }, ctx);
  assert.equal(ok.isError, undefined);
  assert.equal(parse(ok).closed, true);
  assert.ok(sshRuns > 0, 'valid retry proceeds to submit-proof signing');
  assert.equal(calls.filter((c) => c.verb === 'submit').length, 1);
});

test('submit trusts locally verified StepDef with no schema over forged hub owes[].schema', async () => {
  const localStep = buildDef({
    name: 'local-schemaless',
    steps: [{ name: 'producer', produces: ['result'] }],
  }).steps[0]!;

  const response = producerOrderResponse();
  response.order!.owes[0]!.schema = {
    type: 'object',
    required: ['forged'],
    properties: { forged: { type: 'string' } },
  };
  response.order!.owes[0]!.schemaAppliesTo = 'value';

  const { hub, calls } = mockHub({
    getOrder: response,
    submit: { outcome: 'green', closed: true },
  });
  const mount = createHoldMcp(deps(hub, {
    modelOrderVerifier: async () => ({ ok: true, step: localStep }),
  }));

  const ok = await tool(mount.tools, 'submit').handler({ path: 'result', value: { anything: 123 } }, ctx);
  assert.equal(ok.isError, undefined);
  assert.equal(calls.filter((c) => c.verb === 'submit').length, 1);
});

test('submit falls back to order.expected_outputs schema when no local StepDef was supplied', async () => {
  const response = producerOrderResponse();
  (response.order as unknown as Record<string, unknown>)['expected_outputs'] = [
    {
      path: 'result',
      schema: {
        type: 'object',
        required: ['status'],
        properties: { status: { const: 'ok' } },
      },
    },
  ];

  const { hub, calls } = mockHub({
    getOrder: response,
    submit: { outcome: 'green', closed: true },
  });
  const mount = createHoldMcp(deps(hub));

  const submit = tool(mount.tools, 'submit');
  const bad = await submit.handler({ path: 'result', value: { status: 'bad' } }, ctx);
  assert.equal(bad.isError, true);
  assert.ok(parse(bad).issues.some((i: { path: string }) => i.path === '#/status'));
  assert.equal(calls.filter((c) => c.verb === 'submit').length, 0);

  const ok = await submit.handler({ path: 'result', value: { status: 'ok' } }, ctx);
  assert.equal(ok.isError, undefined);
  assert.equal(calls.filter((c) => c.verb === 'submit').length, 1);
});

test('submit skips local schema validation for judge orders and enforces member schema pre-reserve for collection seals', async () => {
  // Judge order: value is a verdict envelope, not the judged artifact's schema.
  const judgeResponse = producerOrderResponse();
  judgeResponse.order!.judge = 'result';
  judgeResponse.order!.owes[0]!.schema = {
    type: 'object',
    required: ['neverPresentOnVerdict'],
  };
  judgeResponse.order!.owes[0]!.schemaAppliesTo = 'value';
  const judgeHub = mockHub({ getOrder: judgeResponse, submit: { outcome: 'green', closed: true } });
  const judgeMount = createHoldMcp(deps(judgeHub.hub));
  const judgeRes = await tool(judgeMount.tools, 'submit').handler(
    { path: 'result', value: { verdict: 'approve', reason: 'looks good' } },
    ctx,
  );
  assert.equal(judgeRes.isError, undefined);
  assert.equal(judgeHub.calls.filter((c) => c.verb === 'submit').length, 1);

  // Collection seal: owed path is `items.sealed` and schema appliesTo is 'member'.
  const collectionStep = buildDef({
    name: 'collection-seal',
    steps: [
      {
        name: 'producer',
        produces: [
          {
            name: 'items[]',
            schema: {
              type: 'object',
              required: ['memberId'],
              properties: { memberId: { type: 'string' } },
            },
          },
        ],
      },
    ],
  }).steps[0]!;
  const sealResponse = producerOrderResponse();
  sealResponse.order!.outputs = ['items.sealed'];
  sealResponse.order!.owes[0]!.path = 'items.sealed';
  sealResponse.order!.owes[0]!.version = 2;
  const sealHub = mockHub({
    getOrder: sealResponse,
    reserveCollection: { index: 0, memberPath: 'items[0]', sealPath: 'items.sealed', sealVersion: 2, replayed: false },
    submitCollection: { outcome: 'green', closed: true, emittedPath: 'items[0]', sealedPath: 'items.sealed' },
  });
  const sealMount = createHoldMcp(deps(sealHub.hub, {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    modelOrderVerifier: async () => ({ ok: true, step: collectionStep }),
  }));
  const badRes = await tool(sealMount.tools, 'submit').handler(
    { path: 'items.sealed', value: { sealed: true } },
    ctx,
  );
  assert.equal(badRes.isError, true);
  assert.match(parse(badRes).error, /submit schema validation failed/);
  assert.equal(sealHub.calls.filter((c) => c.verb === 'reserve_collection').length, 0);
  assert.equal(sealHub.calls.filter((c) => c.verb === 'submit_collection').length, 0);
  assert.equal(sealHub.calls.filter((c) => c.verb === 'submit').length, 0);

  const okRes = await tool(sealMount.tools, 'submit').handler(
    { path: 'items.sealed', value: { memberId: 'm-1' } },
    ctx,
  );
  assert.equal(okRes.isError, undefined);
  assert.equal(sealHub.calls.filter((c) => c.verb === 'reserve_collection').length, 1);
  assert.equal(sealHub.calls.filter((c) => c.verb === 'submit_collection').length, 1);
  assert.equal(sealHub.calls.filter((c) => c.verb === 'submit').length, 0);
});

test('hold mcp collection submit: reserve-sign-submit streaming done:false, closing done:true, retry replay, and fail-closed refusals', async () => {
  const makeCollectionOrder = (version = 2): GetOrderResponse => ({
    text: '',
    workflow: 'wf-canonical',
    run: 'run1',
    order: {
      run: 'run1',
      workflow: 'wf-canonical',
      step: 'producer',
      key: '',
      defDigest: 'def-digest',
      inputs: ['seed'],
      outputs: ['items.sealed'],
      consumes: { seed: { ok: true } },
      consumedFingerprint: { seed: 1 },
      owes: [
        {
          path: 'items.sealed',
          version,
          judgmentRejects: 0,
          schemaRejects: 0,
          reasons: [],
          schemaAppliesTo: 'member',
          schema: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
          },
        },
      ],
    },
    lease: { claimed: true },
  });

  // 1. Streaming done:false (keeps lease alive, single-entry proof) then closing done:true (dual-entry proof)
  const slotsByKey = new Map<string, number>();
  let nextSlot = 0;
  let transientFailed = false;
  const submittedProofs: Array<{ idempotencyKey: string; proof: string; index: number; done?: boolean }> = [];
  const { hub, calls } = mockHub({
    getOrder: makeCollectionOrder(2),
    reserveCollection: (req) => {
      const existing = slotsByKey.get(req.idempotencyKey);
      const index = existing ?? nextSlot++;
      slotsByKey.set(req.idempotencyKey, index);
      return {
        text: 'reserved',
        ok: true,
        index,
        memberPath: `items[${index}]`,
        sealPath: 'items.sealed',
        sealVersion: 2,
        replayed: existing !== undefined,
      };
    },
    submitCollection: (req) => {
      submittedProofs.push({ idempotencyKey: req.idempotencyKey, proof: req.proof!, index: req.index, done: req.done });
      if (req.done === false && !transientFailed) {
        transientFailed = true;
        throw new HubError(503, 'upstream unavailable');
      }
      return {
        text: 'ok',
        outcome: 'green',
        closed: req.done !== false,
        conditionApplied: 'collection-reserve-v1',
        emittedPath: `items[${req.index}]`,
        ...(req.done !== false ? { sealedPath: 'items.sealed' } : {}),
        replayed: false,
      };
    },
  });
  const mount = createHoldMcp(deps(hub, {
    origin: 'https://hub.example.test',
    now: () => 4242,
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));
  const submit = tool(mount.tools, 'submit');

  // Pre-reserve schema refusal from owes[].schema when schemaAppliesTo === 'member'
  const schemaBad = await submit.handler({ path: 'items.sealed', value: { wrong: 1 }, done: false }, ctx);
  assert.equal(schemaBad.isError, true);
  assert.equal(calls.filter((c) => c.verb === 'reserve_collection').length, 0);

  // First attempt fails transiently on submitCollection; retry replays the identical key, slot index, and proof bytes
  const firstAttempt = await submit.handler({ path: 'items.sealed', value: { id: 'first' }, done: false }, ctx);
  assert.equal(firstAttempt.isError, true);
  const retryAttempt = await submit.handler({ path: 'items.sealed', value: { id: 'first' }, done: false }, ctx);
  assert.equal(retryAttempt.isError, undefined);
  assert.equal(parse(retryAttempt).closed, false);
  assert.equal(submittedProofs.length, 2);
  assert.equal(submittedProofs[0]!.idempotencyKey, submittedProofs[1]!.idempotencyKey);
  assert.equal(submittedProofs[0]!.index, 0);
  assert.equal(submittedProofs[1]!.index, 0);
  assert.equal(submittedProofs[0]!.proof, submittedProofs[1]!.proof);

  const streamVerified = await dsseVerifySubmission(JSON.parse(submittedProofs[1]!.proof), {
    async verify() {
      return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
    },
  });
  const streamRecord = JSON.parse(streamVerified.payloadBytes.toString('utf8')) as {
    workflow: string;
    produced: Array<{ artifact: string; version: number; valueDigest: string }>;
  };
  assert.equal(streamRecord.workflow, 'wf-canonical');
  assert.deepEqual(streamRecord.produced, [
    { artifact: 'items[0]', version: 1, valueDigest: valueDigestHex({ id: 'first' }) },
  ]);

  // Closing submit done:true emits slot 1 + seals items.sealed@2
  const closingRes = await submit.handler({ path: 'items.sealed', value: { id: 'second' }, done: true }, ctx);
  assert.equal(closingRes.isError, undefined);
  assert.equal(parse(closingRes).closed, true);
  const closingVerified = await dsseVerifySubmission(JSON.parse(submittedProofs[2]!.proof), {
    async verify() {
      return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
    },
  });
  const closingRecord = JSON.parse(closingVerified.payloadBytes.toString('utf8')) as {
    produced: Array<{ artifact: string; version: number; valueDigest: string }>;
  };
  assert.deepEqual(closingRecord.produced, [
    { artifact: 'items[1]', version: 1, valueDigest: valueDigestHex({ id: 'second' }) },
    { artifact: 'items.sealed', version: 2, valueDigest: valueDigestHex({}) },
  ]);
  assert.equal(calls.filter((c) => c.verb === 'submit').length, 0);

  // 2. HTTP 404 on reserve-v1 fails closed with zero legacy submit calls
  const oldHub = mockHub({
    getOrder: makeCollectionOrder(2),
    reserveCollection: new HubError(404, 'Not Found'),
    submitCollection: { outcome: 'green', closed: true },
  });
  const oldMount = createHoldMcp(deps(oldHub.hub, {
    origin: 'https://hub.example.test',
    principalKeys: signingKeys(),
    sshProcess: fakeSshProcess(),
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
  }));
  const res404 = await tool(oldMount.tools, 'submit').handler({ path: 'items.sealed', value: { id: 'x' } }, ctx);
  assert.equal(res404.isError, true);
  assert.match(parse(res404).error, /HTTP 404/);
  assert.equal(oldHub.calls.filter((c) => c.verb === 'submit').length, 0);

  // 3. Missing signing key fails closed (no unsigned collection submit)
  const noKeyHub = mockHub({
    getOrder: makeCollectionOrder(2),
    reserveCollection: { index: 0, memberPath: 'items[0]', sealPath: 'items.sealed', sealVersion: 2, replayed: false },
    submitCollection: { outcome: 'green', closed: true },
  });
  const noKeyMount = createHoldMcp(deps(noKeyHub.hub, {
    origin: 'https://hub.example.test',
    consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
    principalKeys: {
      resolveRef: () => null,
      inspect: async () => ({ exists: false, source: undefined, backend: 'file', publicKey: undefined }),
      withSigningKey: async () => { throw new Error('must not sign'); },
    },
  }));
  const noKeyRes = await tool(noKeyMount.tools, 'submit').handler({ path: 'items.sealed', value: { id: 'x' } }, ctx);
  assert.equal(noKeyRes.isError, true);
  assert.match(parse(noKeyRes).error, /no machine signing key/);
  assert.equal(noKeyHub.calls.filter((c) => c.verb === 'submit_collection').length, 0);
  assert.equal(noKeyHub.calls.filter((c) => c.verb === 'submit').length, 0);
});
