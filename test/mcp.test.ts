/**
 * Acceptance for `owenloop mcp` — the stdio control-plane server (O2), driven
 * end to end through `mainAsync(['mcp', ...])` with an injected `stdinStream`
 * (a `PassThrough`) and an injected `fetch`. Hermetic: `mkdtempSync` cwd + a
 * fixture `$HOME`, a fake keychain (or the 0600 file backend via
 * `OWENLOOP_NO_KEYCHAIN=1`), and either a `routedFetch` or a real loopback
 * `realHttpServer` — no ambient network, no real keychain.
 *
 * The load-bearing assertions:
 *   - the handshake advertises the 30 baseline+create_agent+crew tools;
 *     `stage_enrollment` is gated (Decision 7);
 *   - a `tools/call` becomes ONE authenticated `/api/*` request and the REST
 *     reply maps to a tool result (2xx → body, non-2xx → isError);
 *   - a missing/expired credential yields a NON-interactive tool error that
 *     names `owenloop login --hub <origin>` — the browser is NEVER opened;
 *   - a 401 refreshes EXACTLY once and retries;
 *   - `create_agent` writes the minted `olp_` token straight to the store and
 *     NEVER lets any byte of the mint response body reach an outbound frame
 *     (the full-transcript no-`olp_` assertion);
 *   - origin resolution walks a 5-rung ladder (`--hub` flag → `OWENLOOP_HUB`
 *     env → `~/.owenloop/config.json` → a single inferred file-backend hub →
 *     `DEFAULT_HUB`) and falls through silently at every rung except a
 *     malformed `--hub`/`OWENLOOP_HUB`, which is the only origin error left
 *     (exit 1) — absent or ambiguous inference now resolves to `DEFAULT_HUB`
 *     instead of exiting 2;
 *   - the four crew tools are plain REST passthroughs (no response narrowing),
 *     `remove_crew_member`'s tolerant `removed:false` is never turned into a
 *     tool error, and `delete_crew` is NOT advertised (deliberately excluded).
 */

import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { dsseVerifySubmission } from '../src/crypto/index.ts';
import { publicKeyDescriptor } from '../src/crypto/keys.ts';
import type { PrincipalKeyManager } from '../src/crypto/keys.ts';
import { resetSshKeygenProbe } from '../src/crypto/ssh.ts';
import type { SshProcessAdapter } from '../src/crypto/ssh.ts';
import { mainAsync } from '../src/cli.ts';
import type { CliIO } from '../src/cli.ts';
import { storeCredential } from '../src/credentials.ts';
import { credentialFilePath, DEFAULT_HUB, macosKeychain, writeCredentialFile } from '../src/hub.ts';
import type { Credential } from '../src/hub.ts';
import { globalConfigPath, writeGlobalConfig } from '../src/global-config.ts';
import { resolveMcpOrigin, resolveRepoScope } from '../src/mcp/serve.ts';
import { kcHuman, kcKey, makeIo, OAUTH_METADATA, realHttpServer, routedFetch } from './hubkit.ts';
import type { HubIo, RouteHandler, RouteResult } from './hubkit.ts';

const ORIGIN = 'http://127.0.0.1:9';
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** A never-expiring human credential that needs no token endpoint to use. */
const PASTED_HUMAN: Credential = { kind: 'oauth-pasted', accessToken: 'mcpat_human' };
const PUB_TEXT = readFileSync(new URL('./fixtures/crypto/fixture-key.pub', import.meta.url), 'utf8');
const PUBLIC_KEY = publicKeyDescriptor(PUB_TEXT);
const SIGNING_REF = { origin: ORIGIN, kind: 'machine' as const, id: 'local' };
const ARMOR = '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n';

const SIGNING_KEYS: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'> = {
  resolveRef: () => SIGNING_REF,
  inspect: async () => ({ exists: true, source: 'generated', backend: 'file', publicKey: PUBLIC_KEY }),
  withSigningKey: async (_ref, callback) => callback('/fake/private-key'),
};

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

/** Seed a `human` credential into the keychain-backed store for `origin`. */
function seedHuman(t: HubIo, origin = ORIGIN, cred: Credential = PASTED_HUMAN): void {
  t.store.set(kcHuman(origin), JSON.stringify(cred));
}

interface Frame {
  jsonrpc: string;
  id?: number;
  result?: {
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
    tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    serverInfo?: { version: string };
  };
  error?: { code: number; message: string };
}

/**
 * Drive the `mcp` command to completion: attach a `PassThrough` as stdin, run
 * `mainAsync`, feed each line + newline, then EOF. The command resolves on EOF
 * (exit 0) or earlier (exit 1 on a malformed `--hub`/`OWENLOOP_HUB` — the only
 * origin error left; absent/ambiguous inference now falls through to
 * `DEFAULT_HUB` instead of exiting). Returns the exit code and every outbound
 * JSON-RPC frame (parsed from `io.out`).
 */
async function driveMcp(t: HubIo, argv: string[], lines: string[]): Promise<{ code: number; frames: Frame[] }> {
  const stdin = new PassThrough();
  (t.io as CliIO).stdinStream = stdin;
  const runP = mainAsync(argv, t.io);
  for (const line of lines) stdin.write(`${line}\n`);
  stdin.end();
  const code = await runP;
  const frames = t.out.map((s) => JSON.parse(s) as Frame);
  return { code, frames };
}

const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
const LIST = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
const call = (id: number, name: string, args: Record<string, unknown> = {}): string =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

const fakeGit = (url: string) => (cmd: string, args: string[]) =>
  cmd === 'git' && args[args.length - 1] === 'origin'
    ? { status: 0, stdout: `${url}\n`, stderr: '' }
    : { status: 1, stdout: '', stderr: 'not a git repository\n' };

/** The parsed JSON of a tool result's single text block. */
function resultJson(frame: Frame): unknown {
  return JSON.parse(frame.result!.content![0]!.text);
}

// ---- handshake + tool advertising -------------------------------------------

test('mcp: handshake advertises 47 tools (29 baseline + create_agent + 4 crew + 13 host tools); stage_enrollment is hidden when the probe 404s', async () => {
  // Probe hits POST /api/stage_enrollment → 404 (route unregistered) → hidden.
  const routes: Record<string, RouteHandler> = { 'POST /api/stage_enrollment': () => ({ status: 404, json: { error: 'not_found' } }) };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, LIST]);
  assert.equal(code, 0, t.err.join('\n'));
  const serverInfo = frames[0]!.result!.serverInfo!;
  assert.notEqual(serverInfo.version, '0.0.1');
  assert.equal(serverInfo.version, PACKAGE_VERSION);
  const tools = frames[1]!.result!.tools!;
  const names = tools.map((x) => x.name);
  assert.ok(names.includes('whats_next_commands_v1'));
  assert.equal(names.length, 47, names.join(','));
  assert.ok(names.includes('create_agent'));
  assert.ok(!names.includes('stage_enrollment'));
  // Sanity: the baseline names are all present.
  for (const n of ['grant_command_lane', 'revoke_command_lane', 'whats_next', 'pending_gates', 'submit', 'reject_artifact', 'retry_artifact', 'provide_input', 'start_run', 'create_workflow', 'get_workflow', 'list_workflows', 'search_workflows', 'delete_workflow', 'get_status', 'heartbeat', 'get_order', 'release', 'publish_event', 'list_subscriptions', 'presence_ping', 'list_shifts', 'get_rosters', 'list_harness_models', 'get_run_routing', 'list_routing_alerts', 'list_attention', 'wake']) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
  // The four crew tools are all present.
  for (const n of ['list_crews', 'create_crew', 'add_crew_member', 'remove_crew_member']) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
  // All 13 Managed Host / Managed Shift / Alias / Access / Shift Preset tools are registered,
  // carry closed root schemas, and state local host-policy.json ceiling enforcement.
  const hostTools = [
    'list_hosts',
    'get_host',
    'upsert_managed_shift',
    'set_managed_shift_state',
    'delete_managed_shift',
    'set_host_alias',
    'list_host_access',
    'grant_host_access',
    'revoke_host_access',
    'list_shift_presets',
    'create_shift_preset',
    'update_shift_preset',
    'delete_shift_preset',
  ];
  for (const n of hostTools) {
    const tool = tools.find((candidate) => candidate.name === n);
    assert.ok(tool, `missing ${n}`);
    assert.equal(tool.inputSchema?.['additionalProperties'], false, `${n} root schema must set additionalProperties: false`);
    assert.match(
      tool.description ?? '',
      /host-policy\.json.*read-only.*enforced by the Hub and local host daemon/u,
      `${n} description must note local host-policy.json read-only ceiling enforcement`,
    );
  }
  const listWorkflows = tools.find((tool) => tool.name === 'list_workflows');
  assert.equal(listWorkflows?.description, 'Discover published workflow definitions and decide which one fits a task.');
  // Regression guard for the human's deliberate exclusion decision (see buildCrewTools).
  assert.ok(!names.includes('delete_crew'), 'delete_crew must never be advertised on this server');
});

test('mcp: stage_enrollment gating — env override 1 shows it, 0 hides it, and an unset probe that 400s shows it', async () => {
  // OWENLOOP_MCP_ENROLLMENT=1 → shown, no probe fetch at all.
  {
    const { fetch, calls } = routedFetch({});
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '1' } });
    seedHuman(t);
    const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, LIST]);
    assert.equal(frames[1]!.result!.tools!.length, 48, '47 tools + stage_enrollment when enabled');
    assert.ok(frames[1]!.result!.tools!.some((x) => x.name === 'stage_enrollment'));
    assert.equal(calls.length, 0, 'no probe when the env override decides');
  }
  // OWENLOOP_MCP_ENROLLMENT=0 → hidden, no probe fetch.
  {
    const { fetch, calls } = routedFetch({});
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
    seedHuman(t);
    const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, LIST]);
    assert.ok(!frames[1]!.result!.tools!.some((x) => x.name === 'stage_enrollment'));
    assert.equal(calls.length, 0);
  }
  // Unset → probe; a registered route answers 400 to the empty body → shown.
  {
    const { fetch } = routedFetch({ 'POST /api/stage_enrollment': () => ({ status: 400, json: { error: 'name required' } }) });
    const t = makeIo({ fetch });
    seedHuman(t);
    const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, LIST]);
    assert.ok(frames[1]!.result!.tools!.some((x) => x.name === 'stage_enrollment'), 'a 400 (route present) enables the tool');
  }
});

test('mcp: start_run defaults scope to the session repo name', async () => {
  const { fetch, calls } = routedFetch({
    'POST /api/start_run': () => ({ status: 200, json: { ok: true } }),
  });
  const t = makeIo({
    fetch,
    env: { OWENLOOP_MCP_ENROLLMENT: '0' },
    runCommand: fakeGit('https://github.com/typicalday/owenloop.git'),
  });
  seedHuman(t);

  const { code } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'start_run', { workflow_name: 'd' })]);

  assert.equal(code, 0, t.err.join('\n'));
  assert.deepEqual(JSON.parse(calls[0]!.body!), { workflow_name: 'd', scope: 'owenloop' });
});

test('mcp: an explicit start_run scope beats the repo-name default', async () => {
  const { fetch, calls } = routedFetch({
    'POST /api/start_run': () => ({ status: 200, json: { ok: true } }),
  });
  const t = makeIo({
    fetch,
    env: { OWENLOOP_MCP_ENROLLMENT: '0' },
    runCommand: fakeGit('https://github.com/typicalday/owenloop.git'),
  });
  seedHuman(t);

  const { code } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'start_run', { workflow_name: 'd', scope: 'other' })]);

  assert.equal(code, 0, t.err.join('\n'));
  assert.deepEqual(JSON.parse(calls[0]!.body!), { workflow_name: 'd', scope: 'other' });
});

test('mcp: a missing or failing repo probe sends no start_run scope', async () => {
  for (const runCommand of [
    undefined,
    () => ({ status: 1, stdout: '', stderr: 'not a git repository\n' }),
  ]) {
    const { fetch, calls } = routedFetch({
      'POST /api/start_run': () => ({ status: 200, json: { ok: true } }),
    });
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' }, runCommand });
    seedHuman(t);

    const { code } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'start_run', { workflow_name: 'd' })]);

    assert.equal(code, 0, t.err.join('\n'));
    const body = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
    assert.ok(!('scope' in body));
  }
});

test('mcp: start_run priority rides through unchanged', async () => {
  const { fetch, calls } = routedFetch({
    'POST /api/start_run': () => ({ status: 200, json: { ok: true } }),
  });
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const { code } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'start_run', { workflow_name: 'd', priority: 'high' })]);

  assert.equal(code, 0, t.err.join('\n'));
  assert.equal((JSON.parse(calls[0]!.body!) as Record<string, unknown>).priority, 'high');
});

test('mcp: resolveRepoScope parses only valid origin repo names', () => {
  const cases = [
    { url: 'https://github.com/typicalday/owenloop.git', expected: 'owenloop' },
    { url: 'git@github.com:typicalday/owenloop.git', expected: 'owenloop' },
    { url: 'ssh://git@github.com/o/r.git', expected: 'r' },
    { url: 'https://github.com/o/r', expected: 'r' },
    { url: 'https://github.com/o/r/', expected: 'r' },
    { url: '', expected: undefined },
    { url: 'https://github.com/o/r with space', expected: undefined },
  ] as const;

  for (const fixture of cases) {
    const t = makeIo({ runCommand: fakeGit(fixture.url) });
    assert.equal(resolveRepoScope(t.io), fixture.expected, fixture.url);
  }
});

// ---- baseline passthrough ---------------------------------------------------

test('mcp: a baseline tool call becomes ONE authenticated POST and maps the 2xx body to a text result', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/whats_next': () => ({ status: 200, json: { orders: [{ path: 'wf/run/step' }] } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.deepEqual(resultJson(frames[1]!), { orders: [{ path: 'wf/run/step' }] });

  const whats = calls.filter((c) => c.pathname === '/api/whats_next');
  assert.equal(whats.length, 1, 'exactly one hub call for the tool');
  assert.equal(whats[0]!.authorization, 'Bearer mcpat_human', 'the human bearer rode the Authorization header');
  assert.deepEqual(JSON.parse(whats[0]!.body!), { workflow: 'wf' });
});

test('mcp: hub passthrough fields are advertised, optional, and forwarded unchanged', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/reject_artifact': () => ({ status: 200, json: { ok: true } }),
    'POST /api/create_workflow': () => ({ status: 200, json: { ok: true } }),
	'POST /mcp': ({ body }): RouteResult => {
	  const request = JSON.parse(body ?? '{}') as { id?: string; method?: string };
	  if (request.method === 'initialize') {
		return { status: 200, headers: { 'Mcp-Session-Id': 'ephemeral-preflight' }, json: { jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18' } } };
	  }
	  if (request.method === 'notifications/initialized') return { status: 202 };
	  if (request.method === 'tools/list') {
		return {
		  status: 200,
		  json: {
			jsonrpc: '2.0',
			id: request.id,
			result: {
			  tools: [
				{ name: 'create_workflow', inputSchema: { properties: { ephemeral: { type: 'boolean' } } } },
				{ name: 'list_workflows', inputSchema: { properties: { include_ephemeral: { type: 'boolean' } } } },
				{ name: 'delete_workflow', inputSchema: { properties: {} } },
			  ],
			},
		  },
		};
	  }
	  return { status: 400, json: { error: 'unexpected_mcp_method' } };
	},
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    LIST,
    call(3, 'reject_artifact', { workflow: 'wf', path: 'plan', reason: 'needs more depth', requested: 'deep' }),
    call(4, 'reject_artifact', { workflow: 'wf', path: 'plan', reason: 'needs more depth' }),
    call(5, 'create_workflow', { yaml: 'version: 1', bundle_digest: 'sha256:bundle', ephemeral: true }),
    call(6, 'create_workflow', { yaml: 'version: 1' }),
  ]);

  assert.equal(code, 0, t.err.join('\n'));
  const tools = (frames[1]!.result as {
    tools: Array<{
      name: string;
      inputSchema: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    }>;
  }).tools;
  const reject = tools.find((tool) => tool.name === 'reject_artifact')!;
  const create = tools.find((tool) => tool.name === 'create_workflow')!;
  assert.deepEqual(reject.inputSchema.properties.requested, { type: 'string' });
  assert.deepEqual(reject.inputSchema.required, ['workflow', 'path', 'reason']);
  assert.equal(reject.inputSchema.additionalProperties, false);
  assert.deepEqual(create.inputSchema.properties.bundle_digest, { type: 'string' });
  assert.deepEqual(create.inputSchema.properties.ephemeral, { type: 'boolean' });
  assert.deepEqual(create.inputSchema.required, ['yaml']);
  assert.equal(create.inputSchema.additionalProperties, false);

  for (const id of [3, 4, 5, 6]) {
    const frame = frames.find((candidate) => candidate.id === id)!;
    assert.equal(frame.error, undefined, `tool call ${id} must pass local schema validation`);
    assert.deepEqual(resultJson(frame), { ok: true });
  }

  const rejections = calls.filter((row) => row.pathname === '/api/reject_artifact');
  assert.equal(rejections.length, 2, 'one POST per reject_artifact call');
  assert.ok(rejections.every((row) => row.method === 'POST'));
  assert.deepEqual(JSON.parse(rejections[0]!.body!), { workflow: 'wf', path: 'plan', reason: 'needs more depth', requested: 'deep' });
  assert.deepEqual(JSON.parse(rejections[1]!.body!), { workflow: 'wf', path: 'plan', reason: 'needs more depth' });

  const creations = calls.filter((row) => row.pathname === '/api/create_workflow');
  assert.equal(creations.length, 2, 'one POST per create_workflow call');
  assert.ok(creations.every((row) => row.method === 'POST'));
  const createBodies = creations.map((row) => JSON.parse(row.body!) as Record<string, unknown>);
  assert.deepEqual(createBodies.find((body) => body['ephemeral'] === true), { yaml: 'version: 1', bundle_digest: 'sha256:bundle', ephemeral: true });
  assert.deepEqual(createBodies.find((body) => body['ephemeral'] === undefined), { yaml: 'version: 1' });
  const preflight = calls.filter((row) => row.pathname === '/mcp');
  assert.equal(preflight.length, 3, 'only ephemeral creation attests the remote MCP contract');
  assert.deepEqual(preflight.map((row) => (JSON.parse(row.body ?? '{}') as { method?: string }).method), ['initialize', 'notifications/initialized', 'tools/list']);
});

test('mcp: pending_gates preserves optional serve_crews and returns each hub response unchanged', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/pending_gates': ({ body }) => {
      const request = JSON.parse(body ?? '{}') as Record<string, unknown>;
      return { status: 200, json: 'serve_crews' in request ? { gates: ['crew-scoped'] } : { gates: ['all-visible'] } };
    },
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    LIST,
    call(3, 'pending_gates', {}),
    call(4, 'pending_gates', { serve_crews: ['alpha', 'beta'] }),
    call(5, 'pending_gates', { serve_crews: 'alpha' }),
    call(6, 'pending_gates', { serve_crews: ['alpha', 1] }),
    call(7, 'pending_gates', { unexpected: true }),
  ]);

  const frameFor = (id: number): Frame => frames.find((frame) => frame.id === id)!;
  const pending = frameFor(2).result!.tools!.find((tool) => tool.name === 'pending_gates') as unknown as {
    description: string;
    inputSchema: unknown;
  };
  assert.deepEqual(pending.inputSchema, {
    type: 'object',
    properties: { serve_crews: { type: 'array', items: { type: 'string' } } },
    additionalProperties: false,
  });
  assert.match(pending.description, /waiting on a person/u);
  assert.match(pending.description, /after starting or attending runs/u);
  assert.deepEqual(resultJson(frameFor(3)), { gates: ['all-visible'] });
  assert.deepEqual(resultJson(frameFor(4)), { gates: ['crew-scoped'] });
  for (const id of [5, 6, 7]) {
    assert.equal(frameFor(id).error!.code, -32602, 'invalid tool arguments must use the JSON-RPC INVALID_PARAMS envelope');
  }

  const gates = calls.filter((row) => row.pathname === '/api/pending_gates');
  assert.equal(gates.length, 2, 'invalid arguments must not reach the hub');
  assert.equal(gates[0]!.authorization, 'Bearer mcpat_human');
  assert.equal(gates[0]!.method, 'POST');
  assert.deepEqual(JSON.parse(gates[0]!.body!), {});
  assert.equal(gates[1]!.method, 'POST');
  assert.deepEqual(JSON.parse(gates[1]!.body!), { serve_crews: ['alpha', 'beta'] });
});

test('mcp: retry_artifact is an authenticated POST and leaves omitted text absent', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/retry_artifact': () => ({ status: 200, json: { ok: true } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'retry_artifact', { workflow: 'wf', path: 'pr', text: 'use the fixture' }),
    call(4, 'retry_artifact', { workflow: 'wf', path: 'pr' }),
  ]);
  assert.deepEqual(resultJson(frames[1]!), { ok: true });
  assert.deepEqual(resultJson(frames[2]!), { ok: true });

  const retries = calls.filter((row) => row.pathname === '/api/retry_artifact');
  assert.equal(retries.length, 2, 'one authenticated POST per retry_artifact call');
  assert.equal(retries[0]!.authorization, 'Bearer mcpat_human');
  assert.deepEqual(JSON.parse(retries[0]!.body!), { workflow: 'wf', path: 'pr', text: 'use the fixture' });
  assert.deepEqual(JSON.parse(retries[1]!.body!), { workflow: 'wf', path: 'pr' });
  assert.equal('text' in JSON.parse(retries[1]!.body!), false, 'omitted text must not be defaulted by the MCP client');
});

test('mcp: get_rosters and list_harness_models are authenticated GET passthroughs', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'GET /api/rosters': () => ({ status: 200, json: { global: {}, crews: [] } }),
    'GET /api/harness_models': () => ({ status: 200, json: { harnesses: [], models: [] } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);
  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'get_rosters'), call(4, 'list_harness_models')]);
  assert.deepEqual(resultJson(frames[1]!), { global: {}, crews: [] });
  assert.deepEqual(resultJson(frames[2]!), { harnesses: [], models: [] });
  assert.equal(calls.filter((row) => row.pathname === '/api/rosters')[0]!.method, 'GET');
  assert.equal(calls.filter((row) => row.pathname === '/api/harness_models')[0]!.method, 'GET');
});

test('mcp: judge submit signs the exact judged version from the claim fingerprint', async () => {
  let submitBody: Record<string, unknown> | undefined;
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/get_order': () => ({
      status: 200,
      json: {
        text: '',
        workflow: 'wf1',
        run: 'run1',
        order: {
          run: 'run1',
          workflow: 'wf1',
	  step: 'judge-result',
          key: 'k',
          defDigest: 'def-digest',
	  inputs: ['result'],
	  outputs: [],
	  judge: 'result',
	  consumes: { result: { value: 'seen' } },
	  consumedFingerprint: { result: 3 },
	  owes: [],
        },
        lease: { claimed: true },
      },
    }),
    'POST /api/submit': (req) => {
      submitBody = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      return { status: 200, json: { text: 'ok', outcome: 'green' } };
    },
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);
  const mcpIo = t.io as unknown as {
    principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
    sshProcess?: SshProcessAdapter;
  };
  mcpIo.principalKeys = SIGNING_KEYS;
  mcpIo.sshProcess = fakeSshProcess();

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'submit', {
    workflow: 'wf1',
    run: 'run1',
    path: 'result',
    value: { answer: 42 },
  })]);
  assert.deepEqual(resultJson(frames[1]!), { text: 'ok', outcome: 'green' });
  assert.ok(submitBody !== undefined);
  assert.deepEqual(submitBody.value, { answer: 42 });
  assert.equal(typeof submitBody.proof, 'string');

  const verified = await dsseVerifySubmission(JSON.parse(submitBody.proof as string), {
    async verify(_bytes, signature) {
      return signature.toString('utf8') === ARMOR
        ? { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const }
        : null;
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as {
    produced: Array<{ artifact: string; version: number }>;
    consumedFingerprint: Record<string, number>;
  };
  assert.equal(record.produced[0]!.artifact, 'result');
  assert.equal(record.produced[0]!.version, 3);
  assert.deepEqual(record.consumedFingerprint, { result: 3 });
});

test('mcp: each producer submit signs the owed target the hub issues for that claim', async () => {
  // Every submit re-reads the immutable order packet, so the signed version
  // tracks the hub's issued target rather than a process-local counter. The
  // fake hub advances the target between reads (as a real hub does once the
  // first commit lands), and the second proof must follow it.
  let orderCalls = 0;
  const submitted: Array<Record<string, unknown>> = [];
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/get_order': () => {
      orderCalls += 1;
      return {
        status: 200,
        json: {
          text: '',
          workflow: 'wf1',
	  run: 'run1',
          order: {
	    run: 'run1',
            workflow: 'wf1',
            step: 'producer',
            key: 'k',
            defDigest: 'def-digest',
	    inputs: [],
            outputs: ['result'],
	    consumes: {},
	    consumedFingerprint: {},
	    owes: [{ path: 'result', version: orderCalls, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
          },
          lease: { claimed: true },
        },
      };
    },
    'POST /api/submit': (req) => {
      submitted.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
      return { status: 200, json: { text: 'ok', outcome: 'green' } };
    },
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);
  const mcpIo = t.io as unknown as {
    principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
    sshProcess?: SshProcessAdapter;
  };
  mcpIo.principalKeys = SIGNING_KEYS;
  mcpIo.sshProcess = fakeSshProcess();

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'submit', { workflow: 'wf1', run: 'run1', path: 'result', value: { answer: 1 } }),
    call(4, 'submit', { workflow: 'wf1', run: 'run1', path: 'result', value: { answer: 2 } }),
  ]);
  assert.deepEqual(resultJson(frames[1]!), { text: 'ok', outcome: 'green' });
  assert.deepEqual(resultJson(frames[2]!), { text: 'ok', outcome: 'green' });
  assert.equal(orderCalls, 2, 'each submit re-reads the immutable order packet');
  assert.equal(submitted.length, 2);

  const signedVersions: number[] = [];
  for (const body of submitted) {
    assert.equal(typeof body.proof, 'string');
    const verified = await dsseVerifySubmission(JSON.parse(body.proof as string), {
      async verify(_bytes, signature) {
	return signature.toString('utf8') === ARMOR
	  ? { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const }
	  : null;
      },
    });
    const record = JSON.parse(verified.payloadBytes.toString('utf8')) as {
      produced: Array<{ artifact: string; version: number }>;
    };
    assert.equal(record.produced[0]!.artifact, 'result');
    signedVersions.push(record.produced[0]!.version);
  }
  assert.deepEqual(signedVersions, [1, 2]);
});

test('mcp: a producer submit stays unsigned when the hub issues no owed target version', async () => {
  const submitted: Array<Record<string, unknown>> = [];
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/get_order': () => ({
      status: 200,
      json: {
        text: '',
        workflow: 'wf1',
        run: 'run1',
        order: {
          run: 'run1',
          workflow: 'wf1',
          step: 'producer',
          key: 'k',
          defDigest: 'def-digest',
          inputs: [],
          outputs: ['result'],
          consumes: {},
          consumedFingerprint: {},
          owes: [{ path: 'result', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
        },
        lease: { claimed: true },
      },
    }),
    'POST /api/submit': (req) => {
      submitted.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
      return { status: 200, json: { text: 'ok', outcome: 'green' } };
    },
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);
  const mcpIo = t.io as unknown as {
    principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
    sshProcess?: SshProcessAdapter;
  };
  mcpIo.principalKeys = SIGNING_KEYS;
  mcpIo.sshProcess = fakeSshProcess();

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'submit', { workflow: 'wf1', run: 'run1', path: 'result', value: { answer: 1 } }),
  ]);
  assert.deepEqual(resultJson(frames[1]!), { text: 'ok', outcome: 'green' });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.proof, undefined);
});

test('mcp: a non-2xx REST reply maps to an isError result carrying the body message', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/submit': () => ({ status: 409, json: { error: 'schema_rejected', message: 'value failed schema' } }),
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'submit', { workflow: 'wf', run: 'r', path: 'p', value: {} })]);
  assert.equal(frames[1]!.result!.isError, true);
  assert.deepEqual(resultJson(frames[1]!), { error: 'schema_rejected', message: 'value failed schema' });
});

test('mcp: get_workflow encodes the name into the GET path', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'GET /api/workflows/a%2Fb': () => ({ status: 200, json: { name: 'a/b' } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'get_workflow', { name: 'a/b' })]);
  assert.deepEqual(resultJson(frames[1]!), { name: 'a/b' });
  // The slash in the name is percent-encoded into a single path segment (never a bare `/`).
  assert.ok(calls.some((c) => c.pathname === '/api/workflows/a%2Fb' && c.method === 'GET'));
  assert.ok(!calls.some((c) => c.pathname === '/api/workflows/a/b'), 'the name must not split into two path segments');
});

test('mcp: list_workflows is an authenticated GET passthrough and preserves explicit ephemeral-discovery flags', async () => {
  const body = {
    workflows: [{
      name: 'metadata-rich',
      title: 'Metadata-rich',
      inputs: ['request', 'notes'],
      inputSchemas: [
	{
	  name: 'request',
	  schema: {
	    type: 'object',
	    properties: { items: { type: 'array', items: { type: 'string' } } },
	  },
	},
	{ name: 'notes' },
      ],
      x: {
	discovery: { tags: ['planning'] },
	vendor: { nested: { enabled: true } },
      },
    }],
  };
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'GET /api/workflows': () => ({ status: 200, json: body }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'list_workflows'),
    call(4, 'list_workflows', { include_ephemeral: true }),
    call(5, 'list_workflows', { include_ephemeral: false }),
  ]);
  for (const id of [3, 4, 5]) {
    assert.deepEqual(resultJson(frames.find((frame) => frame.id === id)!), body, 'the client must return the full hub body without a local response schema');
  }

  const workflows = calls.filter((row) => row.pathname === '/api/workflows');
  assert.equal(workflows.length, 3, 'exactly one hub call per list_workflows invocation');
  assert.ok(workflows.every((row) => row.method === 'GET'));
  assert.ok(workflows.every((row) => row.authorization === 'Bearer mcpat_human'));
  assert.deepEqual(workflows.map((row) => new URL(row.url).search), ['', '?include_ephemeral=true', '?include_ephemeral=false']);
});

test('mcp: search_workflows advertises its constrained ranked-catalog schema and posts caller bodies unchanged', async () => {
  const body = {
    text: 'Workflow search results:\n  - plan-release: workflow name, when-to-use guidance',
    results: [{
      name: 'plan-release',
      title: null,
      description: null,
      whenToUse: ['Plan and ship a staged release.'],
      notFor: ['One-line documentation changes.'],
      score: 17.25,
      why: 'Matched the workflow name and when-to-use guidance.',
    }],
  };
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/search_workflows': () => ({ status: 200, json: body }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    LIST,
    call(3, 'search_workflows', { query: 'plan release' }),
    call(4, 'search_workflows', { query: 'plan release', limit: 3, include_ephemeral: false }),
    call(5, 'search_workflows'),
    call(6, 'search_workflows', { query: 7 }),
    call(7, 'search_workflows', { query: 'plan release', limit: 0 }),
    call(8, 'search_workflows', { query: 'plan release', limit: -1 }),
    call(9, 'search_workflows', { query: 'plan release', limit: 1.5 }),
    call(10, 'search_workflows', { query: 'plan release', include_ephemeral: 'false' }),
    call(11, 'search_workflows', { query: 'plan release', unexpected: true }),
  ]);

  const tools = (frames[1]!.result as {
    tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } }>;
  }).tools;
  const search = tools.find((tool) => tool.name === 'search_workflows')!;
  assert.deepEqual(search.inputSchema.properties, {
    query: { type: 'string' },
    limit: { type: 'integer', minimum: 1 },
    include_ephemeral: { type: 'boolean' },
  });
  assert.deepEqual(search.inputSchema.required, ['query']);
  assert.equal(search.inputSchema.additionalProperties, false);
  assert.match(search.description, /context-smaller ranked read/u);
  assert.match(search.description, /smaller catalogs \(roughly below 75 definitions\).*full listing can support better selection/u);

  for (const id of [3, 4]) {
    assert.deepEqual(resultJson(frames.find((frame) => frame.id === id)!), body, 'the client must return the flattened hub body unchanged');
  }
  for (const id of [5, 6, 7, 8, 9, 10, 11]) {
    assert.equal(frames.find((frame) => frame.id === id)!.error!.code, -32602, 'invalid search arguments must fail locally');
  }

  const searches = calls.filter((row) => row.pathname === '/api/search_workflows');
  assert.equal(searches.length, 2, 'exactly one hub call per valid search_workflows invocation');
  assert.ok(searches.every((row) => row.method === 'POST'));
  assert.ok(searches.every((row) => row.authorization === 'Bearer mcpat_human'));
  assert.deepEqual(searches.map((row) => JSON.parse(row.body!)), [
    { query: 'plan release' },
    { query: 'plan release', limit: 3, include_ephemeral: false },
  ]);
});

test('mcp: an old hub that ignores inclusive discovery cannot receive an ephemeral create', async () => {
  const durableCatalog = { workflows: [{ name: 'durable-only' }] };
  // This old hub accepts `include_ephemeral=true` but ignores it, and would
  // silently discard `ephemeral` from a create body if the proxy forwarded one.
  // The create route must remain untouched: remote MCP schema attestation is
  // the fail-closed boundary before that irreversible request.
  const routes: Record<string, RouteHandler> = {
    'GET /api/workflows': () => ({ status: 200, json: durableCatalog }),
	'POST /api/create_workflow': ({ body }) => {
	  const { yaml } = JSON.parse(body ?? '{}') as { yaml?: unknown };
	  return { status: 200, json: { ok: true, yaml } };
	},
	'POST /mcp': ({ body }) => {
	  const request = JSON.parse(body ?? '{}') as { id?: string; method?: string };
	  if (request.method === 'initialize') {
		return { status: 200, headers: { 'Mcp-Session-Id': 'old-hub' }, json: { jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18' } } };
	  }
	  if (request.method === 'notifications/initialized') return { status: 202 };
	  if (request.method === 'tools/list') {
		return {
		  status: 200,
		  json: {
			jsonrpc: '2.0',
			id: request.id,
			result: {
			  tools: [
				{ name: 'create_workflow', inputSchema: { properties: { yaml: { type: 'string' } } } },
				{ name: 'list_workflows', inputSchema: { properties: {} } },
			  ],
			},
		  },
		};
	  }
	  return { status: 400, json: { error: 'unexpected_mcp_method' } };
	},
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
	INIT,
	call(3, 'list_workflows', { include_ephemeral: true }),
	call(4, 'create_workflow', { yaml: 'version: 1', ephemeral: true }),
  ]);

  assert.deepEqual(resultJson(frames.find((frame) => frame.id === 3)!), durableCatalog, 'an old hub still returns a 200 durable catalog');
  assert.equal(new URL(calls.find((row) => row.pathname === '/api/workflows')!.url).search, '?include_ephemeral=true');
  const create = frames.find((frame) => frame.id === 4)!;
  assert.equal(create.result!.isError, true);
  assert.match(create.result!.content![0]!.text, /lacks create_workflow\.ephemeral, list_workflows\.include_ephemeral, delete_workflow/u);
  assert.equal(calls.filter((row) => row.pathname === '/api/create_workflow').length, 0, 'the old hub must never receive a create request');
  assert.deepEqual(
	calls.filter((row) => row.pathname === '/mcp').map((row) => (JSON.parse(row.body ?? '{}') as { method?: string }).method),
	['initialize', 'notifications/initialized', 'tools/list'],
	'the decision came from the remote hub schema, not the proxy tool surface or inclusive listing response',
  );
});

test('mcp: ephemeral preflight follows Streamable HTTP negotiation and reads an SSE tools/list reply', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/create_workflow': () => ({ status: 200, json: { created: 'ephemeral' } }),
	'POST /mcp': ({ body }): RouteResult => {
	  const request = JSON.parse(body ?? '{}') as { id?: string; method?: string };
	  if (request.method === 'initialize') {
		return {
		  status: 200,
		  headers: { 'Mcp-Session-Id': 'strict-session' },
		  json: { jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } },
		};
	  }
	  if (request.method === 'notifications/initialized') return { status: 202 };
	  if (request.method === 'tools/list') {
		const progress = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'listing' } });
		const response = JSON.stringify({
		  jsonrpc: '2.0',
		  id: request.id,
		  result: {
			tools: [
			  { name: 'create_workflow', inputSchema: { properties: { ephemeral: { type: 'boolean' } } } },
			  { name: 'list_workflows', inputSchema: { properties: { include_ephemeral: { type: 'boolean' } } } },
			  { name: 'delete_workflow', inputSchema: { properties: {} } },
			],
		  },
		});
		return { status: 200, headers: { 'Content-Type': 'text/event-stream' }, raw: `event: message\r\ndata: ${progress}\r\n\r\nevent: message\r\ndata: ${response}\r\n\r\n` };
	  }
	  return { status: 400, json: { error: 'unexpected_mcp_method' } };
	},
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_workflow', { yaml: 'version: 1', ephemeral: true })]);
  assert.deepEqual(resultJson(frames.find((frame) => frame.id === 3)!), { created: 'ephemeral' });

  const mcp = calls.filter((row) => row.pathname === '/mcp');
  assert.deepEqual(mcp.map((row) => (JSON.parse(row.body ?? '{}') as { method?: string }).method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.equal(mcp[0]!.headers['accept'], 'application/json, text/event-stream');
  assert.equal(mcp[0]!.headers['mcp-session-id'], undefined, 'initialize starts without a session id');
  assert.equal(mcp[0]!.headers['mcp-protocol-version'], undefined, 'the protocol version is negotiated by initialize');
  for (const request of mcp.slice(1)) {
	assert.equal(request.headers['mcp-session-id'], 'strict-session');
	assert.equal(request.headers['mcp-protocol-version'], '2025-06-18');
	assert.equal(request.headers['accept'], 'application/json, text/event-stream');
  }
});

test('mcp: ephemeral preflight preserves a remote JSON-RPC tools/list error and never creates', async () => {
  const routes: Record<string, RouteHandler> = {
	'POST /api/create_workflow': () => ({ status: 200, json: { impossible: true } }),
	'POST /mcp': ({ body }) => {
	  const request = JSON.parse(body ?? '{}') as { id?: string; method?: string };
	  if (request.method === 'initialize') {
		return { status: 200, headers: { 'Mcp-Session-Id': 'error-session' }, json: { jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18' } } };
	  }
	  if (request.method === 'notifications/initialized') return { status: 202 };
	  if (request.method === 'tools/list') {
		return { status: 400, json: { jsonrpc: '2.0', id: request.id, error: { code: -32001, message: 'catalog temporarily unavailable', data: { retryAfterMs: 500 } } } };
	  }
	  return { status: 400, json: { error: 'unexpected_mcp_method' } };
	},
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_workflow', { yaml: 'version: 1', ephemeral: true })]);
  const create = frames.find((frame) => frame.id === 3)!;
  assert.equal(create.result!.isError, true);
  assert.match(create.result!.content![0]!.text, /"code":-32001,"message":"catalog temporarily unavailable","data":\{"retryAfterMs":500\}/u);
  assert.equal(calls.filter((row) => row.pathname === '/api/create_workflow').length, 0);
});

test('mcp: delete_workflow advertises a constrained name and posts it unchanged', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/delete_workflow': () => ({ status: 200, json: { retired: true } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    LIST,
    call(3, 'delete_workflow', { name: 'eph-report-123-abc' }),
    call(4, 'delete_workflow', { name: '' }),
  ]);
  const tools = (frames[1]!.result as {
    tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } }>;
  }).tools;
  const remove = tools.find((tool) => tool.name === 'delete_workflow')!;
  assert.deepEqual(remove.inputSchema.properties.name, { type: 'string', minLength: 1 });
  assert.deepEqual(remove.inputSchema.required, ['name']);
  assert.equal(remove.inputSchema.additionalProperties, false);
  assert.deepEqual(resultJson(frames.find((frame) => frame.id === 3)!), { retired: true });
  assert.equal(frames.find((frame) => frame.id === 4)!.error!.code, -32602, 'an empty name must fail locally');

  const deletions = calls.filter((row) => row.pathname === '/api/delete_workflow');
  assert.equal(deletions.length, 1, 'schema-invalid names must never reach the hub');
  assert.equal(deletions[0]!.method, 'POST');
  assert.equal(deletions[0]!.authorization, 'Bearer mcpat_human');
  assert.deepEqual(JSON.parse(deletions[0]!.body!), { name: 'eph-report-123-abc' });
});

test('mcp: delete_workflow preserves an active-root refusal message', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/delete_workflow': () => ({
      status: 409,
      json: { error: 'workflow_delete_refused', message: "cannot be deleted while active root 'run_123' references it" },
    }),
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'delete_workflow', { name: 'eph-report-123-abc' })]);
  assert.equal(frames[1]!.result!.isError, true);
  assert.deepEqual(resultJson(frames[1]!), {
    error: 'workflow_delete_refused',
    message: "cannot be deleted while active root 'run_123' references it",
  });
});

test('mcp: serving-capability schema fields are optional and passthrough preserves them unchanged', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/presence_ping': () => ({ status: 200, json: { ok: true } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    LIST,
    call(3, 'presence_ping', { name: 'c1', serve_capabilities: ['build:deep'], shift_id: 'shf_x', started_at: 123 }),
    call(4, 'presence_ping', { name: 'c1' }),
  ]);

  // Schema guard: these fields are advertised as optional; the existing call shape
  // (required/additionalProperties) is byte-identical to before.
  const tools = (frames[1]!.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } }> }).tools;
  const ping = tools.find((x) => x.name === 'presence_ping')!;
  const whatsNext = tools.find((x) => x.name === 'whats_next')!;
  assert.ok('serve_capabilities' in whatsNext.inputSchema.properties, 'whats_next serving set advertised');
  assert.equal(whatsNext.inputSchema.additionalProperties, false);
  assert.ok('shift_id' in ping.inputSchema.properties, 'shift_id advertised');
  assert.ok('started_at' in ping.inputSchema.properties, 'started_at advertised');
  assert.ok('serve_capabilities' in ping.inputSchema.properties, 'presence serving set advertised');
  assert.deepEqual(ping.inputSchema.required, ['name']);
  assert.equal(ping.inputSchema.additionalProperties, false);

  const pings = calls.filter((c) => c.pathname === '/api/presence_ping');
  assert.equal(pings.length, 2);
  // Highest-risk detail: request fields are snake_case and must survive the verbatim passthrough.
  assert.deepEqual(JSON.parse(pings[0]!.body!), { name: 'c1', serve_capabilities: ['build:deep'], shift_id: 'shf_x', started_at: 123 });
  // Omitting the new fields still posts exactly the old shape — no keys added.
  assert.deepEqual(JSON.parse(pings[1]!.body!), { name: 'c1' });
});

// ---- crew tools --------------------------------------------------------------

test('mcp: list_crews is a plain GET passthrough — the full body (including the orphan crew row) survives with no filtering or narrowing', async () => {
  const body = {
    text: '2 crews',
    crews: [
      {
        id: 'crw_1',
        name: 'alex-personal',
        kind: 'personal',
        ownerMemberId: 'mem_alex',
        members: [{ principalKind: 'member', principalId: 'mem_alex', addedBy: 'mem_alex', addedAt: 1700000000000 }],
      },
      {
        // Deliberately included: the orphan crew is a normal row here, not filtered out.
        // `id` is a normal randomId() — NOT the reserved name — per
        // owenloop-service manage-crews.ts's `ensureOrphanCrew`; the reserved
        // NAME (`ORPHAN_CREW_NAME`) is what `orphan:` prefixes, at :104.
        id: 'crw_orphan',
        name: 'orphan:unrouted',
        kind: 'orphan',
        ownerMemberId: null,
        members: [
          { principalKind: 'member', principalId: 'mem_admin1', addedBy: 'mem_admin1', addedAt: 1700000000000 },
          { principalKind: 'member', principalId: 'mem_admin2', addedBy: 'mem_admin2', addedAt: 1700000000000 },
        ],
      },
    ],
  };
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'GET /api/crews': () => ({ status: 200, json: body }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'list_crews', {})]);
  assert.deepEqual(resultJson(frames[1]!), body, 'no filtering or narrowing — the full hub body, orphan row included');

  const crews = calls.filter((c) => c.pathname === '/api/crews');
  assert.equal(crews.length, 1, 'exactly one hub call');
  assert.equal(crews[0]!.method, 'GET');
  assert.equal(crews[0]!.authorization, 'Bearer mcpat_human', 'the human bearer rode the Authorization header');
});

test('mcp: create_crew forwards name/kind, includes ownerMemberId only when given, and maps the 2xx {text,crew} body through', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/create_crew': (req) => {
      const parsed = JSON.parse(req.body ?? '{}') as { name: string };
      return { status: 200, json: { text: `crew ${parsed.name} created`, crew: { id: `pl_${parsed.name}`, name: parsed.name, kind: 'personal' } } };
    },
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'create_crew', { name: 'alex-personal', kind: 'personal', ownerMemberId: 'mem_alex' }),
    call(4, 'create_crew', { name: 'team-shared', kind: 'shared' }),
  ]);
  assert.deepEqual(resultJson(frames[1]!), { text: 'crew alex-personal created', crew: { id: 'pl_alex-personal', name: 'alex-personal', kind: 'personal' } });
  assert.deepEqual(resultJson(frames[2]!), { text: 'crew team-shared created', crew: { id: 'pl_team-shared', name: 'team-shared', kind: 'personal' } });

  const posts = calls.filter((c) => c.pathname === '/api/create_crew');
  assert.equal(posts.length, 2);
  assert.deepEqual(JSON.parse(posts[0]!.body!), { name: 'alex-personal', kind: 'personal', ownerMemberId: 'mem_alex' });
  // Omitting ownerMemberId posts EXACTLY {name, kind} — no extra key, no null/undefined placeholder.
  assert.deepEqual(JSON.parse(posts[1]!.body!), { name: 'team-shared', kind: 'shared' });
});

test('mcp: add_crew_member forwards crewId/principalKind/principalId unchanged and maps the 2xx {text,member} body through', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/add_crew_member': () => ({
      status: 200,
      json: { text: 'member added', member: { crewId: 'crw_1', principalKind: 'agent', principalId: 'agt_1' } },
    }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'add_crew_member', { crewId: 'crw_1', principalKind: 'agent', principalId: 'agt_1' })]);
  assert.deepEqual(resultJson(frames[1]!), { text: 'member added', member: { crewId: 'crw_1', principalKind: 'agent', principalId: 'agt_1' } });

  const posts = calls.filter((c) => c.pathname === '/api/add_crew_member');
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0]!.body!), { crewId: 'crw_1', principalKind: 'agent', principalId: 'agt_1' });
});

test('mcp: remove_crew_member — a tolerant hub 200 {removed:false} (never-a-member) is a NORMAL result, never turned into a tool error', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/remove_crew_member': () => ({
      status: 200,
      json: { text: 'not a member', crewId: 'crw_1', principalId: 'mem_never', removed: false },
    }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'remove_crew_member', { crewId: 'crw_1', principalId: 'mem_never' })]);
  // The hub's tolerant semantics (200, removed:false) must NOT be reinterpreted as an error here.
  assert.equal(frames[1]!.result!.isError, undefined, 'a tolerant removed:false is a normal (non-error) result');
  assert.deepEqual(resultJson(frames[1]!), { text: 'not a member', crewId: 'crw_1', principalId: 'mem_never', removed: false });

  const posts = calls.filter((c) => c.pathname === '/api/remove_crew_member');
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0]!.body!), { crewId: 'crw_1', principalId: 'mem_never' });
});

test('mcp: a hub 400 orphan-crew refusal on a crew tool maps to isError (non-2xx still becomes an error, unlike the tolerant remove case)', async () => {
  // Real hub contract, not invented: `isCrewError` maps to `{error:'crew_invalid', message}`
  // (owenloop-service apps/hub-edge/src/index.ts:320-321), and the message text is
  // `assertNotOrphanCrew`'s own wording verbatim (manage-crews.ts:187-193), with
  // `addCrewMember`'s `what` clause (manage-crews.ts:307).
  const orphanMessage =
    "crew 'orphan:unrouted' is the org's internal orphan crew — its membership is the org admin roster and " +
    'cannot be edited directly. It holds work whose crew was deleted; re-route those runs by stamping them ' +
    'elsewhere or cancel them.';
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/add_crew_member': () => ({
      status: 400,
      json: { error: 'crew_invalid', message: orphanMessage },
    }),
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  // `crewId` is the crew's ID, not its NAME — `orphan:unrouted` is the reserved
  // NAME (`ORPHAN_CREW_NAME`), while the id the hub assigns via `ensureOrphanCrew`
  // is a normal `randomId()`. A plausible id is used here for the argument; it is
  // the tool's REQUEST shape, distinct from the hub's error message above, which
  // names the crew by its NAME (mirroring `crew.name` in `assertNotOrphanCrew`).
  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'add_crew_member', { crewId: 'crw_orphan', principalKind: 'member', principalId: 'mem_x' })]);
  assert.equal(frames[1]!.result!.isError, true);
  assert.deepEqual(resultJson(frames[1]!), { error: 'crew_invalid', message: orphanMessage });
});

// ---- non-interactive auth failure -------------------------------------------

test('mcp: with NO stored credential a tool call returns a non-interactive login instruction and NEVER opens a browser', async () => {
  // A fetch that throws if ever called — proves the auth-failure path is short-circuited before any network.
  const throwingFetch = (async () => {
    throw new Error('network must not be touched on an auth failure');
  }) as typeof globalThis.fetch;
  const t = makeIo({ fetch: throwingFetch });
  // No seedHuman → no credential in any slot.

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0);
  assert.equal(frames[1]!.result!.isError, true);
  assert.match(frames[1]!.result!.content![0]!.text, /owenloop login --hub http:\/\/127\.0\.0\.1:9/);
  assert.equal(t.openedUrls.length, 0, 'the browser was never opened (non-interactive)');
});

test('mcp: genuine macOS Keychain status-44 absence still returns the standard loginHint', async () => {
  const throwingFetch = (async () => {
    throw new Error('network must not be touched on an auth failure');
  }) as typeof globalThis.fetch;
  const t = makeIo({ fetch: throwingFetch });
  t.io.keychain = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
      });
    },
    { env: t.io.env, probeKeychainPath: () => {} },
  );

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0);
  assert.equal(frames[1]!.result!.isError, true);
  assert.equal(
    frames[1]!.result!.content![0]!.text,
    `not logged in to ${ORIGIN} — run \`owenloop login --hub ${ORIGIN}\` in a terminal, then retry`,
  );
  assert.equal(t.openedUrls.length, 0);
});

test('mcp: sandbox-blocked macOS Keychain (Case B: EPERM on ~/Library/Keychains) starts cleanly and surfaces actionable workarounds without loginHint', async () => {
  const throwingFetch = (async () => {
    throw new Error('network must not be touched when Keychain is sandbox-blocked');
  }) as typeof globalThis.fetch;
  const t = makeIo({ fetch: throwingFetch });
  t.io.keychain = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stdout: 'olp_never_leak_stdout',
        stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
      });
    },
    {
      env: t.io.env,
      probeKeychainPath: () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
    },
  );

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0);
  assert.ok(frames[0]!.result?.serverInfo, 'initialize completes cleanly even when Keychain is sandbox-blocked');
  assert.equal(frames[1]!.result!.isError, true);
  const text = frames[1]!.result!.content![0]!.text;
  assert.match(text, /macOS Keychain lookup blocked by host sandbox/);
  assert.ok(text.includes(`${ORIGIN}/mcp via OAuth`), `expected Remote/Cloud MCP workaround, got: ${text}`);
  assert.ok(text.includes(`owenloop login --no-keychain --hub ${ORIGIN}`), `expected --no-keychain login workaround, got: ${text}`);
  assert.ok(text.includes('`--no-keychain`'), `expected --no-keychain flag workaround, got: ${text}`);
  assert.ok(text.includes('OWENLOOP_NO_KEYCHAIN=1'), `expected NO_KEYCHAIN host env workaround, got: ${text}`);
  assert.doesNotMatch(text, /not logged in to/);
  assert.equal(text.includes('olp_never_leak_stdout'), false);
  assert.equal(t.openedUrls.length, 0);
});

test('mcp: sandbox-blocked macOS Keychain (Case A: SecKeychainSearchCreateFromAttributes stderr) surfaces actionable workarounds without loginHint', async () => {
  const throwingFetch = (async () => {
    throw new Error('network must not be touched when Keychain is sandbox-blocked');
  }) as typeof globalThis.fetch;
  const t = makeIo({ fetch: throwingFetch });
  t.io.keychain = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stdout: 'mcpat_never_leak_stdout',
        stderr: 'security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.\n',
      });
    },
    { env: t.io.env, probeKeychainPath: () => {} },
  );

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0);
  assert.ok(frames[0]!.result?.serverInfo, 'initialize completes cleanly even when SecurityServer IPC is blocked');
  assert.equal(frames[1]!.result!.isError, true);
  const text = frames[1]!.result!.content![0]!.text;
  assert.match(text, /macOS Keychain lookup blocked by host sandbox/);
  assert.ok(text.includes(`${ORIGIN}/mcp via OAuth`));
  assert.ok(text.includes(`owenloop login --no-keychain --hub ${ORIGIN}`));
  assert.ok(text.includes('`--no-keychain`'));
  assert.ok(text.includes('OWENLOOP_NO_KEYCHAIN=1'));
  assert.doesNotMatch(text, /not logged in to/);
  assert.equal(text.includes('mcpat_never_leak_stdout'), false);
  assert.equal(text.includes('SecKeychainSearchCreateFromAttributes'), false);
  assert.equal(t.openedUrls.length, 0);
});

test('mcp --no-keychain: reads 0600 file store over sandbox-blocked or populated Keychain without mutating caller io.env', async () => {
  for (const argv of [
    ['mcp', '--no-keychain', '--hub', ORIGIN],
    ['mcp', '--hub', ORIGIN, '--no-keychain'],
  ]) {
    const { fetch, calls } = routedFetch({
      'POST /api/whats_next': () => ({ status: 200, json: { status: 'idle', orders: [] } }),
    });
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
    writeCredentialFile(credentialFilePath(t.io.env), {
      version: 2,
      hubs: { [ORIGIN]: { human: { kind: 'oauth-pasted', accessToken: 'mcpat_file_human' } } },
    });
    t.io.keychain = macosKeychain(
      () => {
        throw Object.assign(new Error('not found'), {
          status: 44,
          stderr: 'security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.\n',
        });
      },
      { env: t.io.env, probeKeychainPath: () => {} },
    );

    const { code, frames } = await driveMcp(t, argv, [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
    assert.equal(code, 0, t.err.join('\n'));
    assert.equal(frames[1]!.result!.isError, undefined, `expected success for ${argv.join(' ')}: ${frames[1]!.result!.content?.[0]?.text}`);
    const req = calls.find((c) => c.pathname === '/api/whats_next')!;
    assert.equal(req.authorization, 'Bearer mcpat_file_human');
    assert.equal(t.io.env.OWENLOOP_NO_KEYCHAIN, undefined, 'caller io.env must remain unmutated');
  }

  // Also verify populated fake Keychain with a different token is ignored when --no-keychain is passed.
  const { fetch, calls } = routedFetch({
    'POST /api/whats_next': () => ({ status: 200, json: { status: 'idle', orders: [] } }),
  });
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0', OWENLOOP_NO_KEYCHAIN: '0' } });
  seedHuman(t, ORIGIN, { kind: 'oauth-pasted', accessToken: 'mcpat_keychain_ignored' });
  writeCredentialFile(credentialFilePath(t.io.env), {
    version: 2,
    hubs: { [ORIGIN]: { human: { kind: 'oauth-pasted', accessToken: 'mcpat_file_wins' } } },
  });

  const { code, frames } = await driveMcp(t, ['mcp', '--no-keychain', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(frames[1]!.result!.isError, undefined);
  assert.equal(calls.find((c) => c.pathname === '/api/whats_next')!.authorization, 'Bearer mcpat_file_wins');
  assert.equal(t.io.env.OWENLOOP_NO_KEYCHAIN, '0', 'caller io.env must remain unmutated');
});

test('mcp --no-keychain: infers single hub from the 0600 file store without --hub or config.json', async () => {
  const inferredOrigin = 'http://127.0.0.1:19';
  const { fetch, calls } = routedFetch({
    'POST /api/whats_next': () => ({ status: 200, json: { status: 'idle', orders: [] } }),
  });
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  writeCredentialFile(credentialFilePath(t.io.env), {
    version: 2,
    hubs: { [inferredOrigin]: { human: { kind: 'oauth-pasted', accessToken: 'mcpat_inferred_file' } } },
  });

  const { code, frames } = await driveMcp(t, ['mcp', '--no-keychain'], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(frames[1]!.result!.isError, undefined);
  const req = calls.find((c) => c.pathname === '/api/whats_next')!;
  assert.equal(req.url, `${inferredOrigin}/api/whats_next`);
  assert.equal(req.authorization, 'Bearer mcpat_inferred_file');
  assert.equal(t.io.env.OWENLOOP_NO_KEYCHAIN, undefined);
});

test('mcp --no-keychain: empty file store never falls back to a populated Keychain (REL-6)', async () => {
  const { fetch, calls } = routedFetch({
    'POST /api/whats_next': () => ({ status: 200, json: { status: 'idle', orders: [] } }),
  });
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t, ORIGIN, { kind: 'oauth-pasted', accessToken: 'mcpat_keychain_only' });

  const { code, frames } = await driveMcp(t, ['mcp', '--no-keychain', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(frames[1]!.result!.isError, true);
  assert.equal(
    frames[1]!.result!.content![0]!.text,
    `not logged in to ${ORIGIN} — run \`owenloop login --hub ${ORIGIN}\` in a terminal, then retry`,
  );
  assert.equal(calls.length, 0, 'keychain credential must never be consulted under --no-keychain');
});

test('mcp: rejects --no-keychain=<value> and stray positional arguments before starting server', async () => {
  const badArgvs = [
    ['mcp', '--no-keychain=false', '--hub', ORIGIN],
    ['mcp', '--no-keychain=true', '--hub', ORIGIN],
    ['mcp', '--no-keychain=1', '--hub', ORIGIN],
    ['mcp', '--no-keychain=foo', '--hub', ORIGIN],
    ['mcp', '--no-keychain=', '--hub', ORIGIN],
    ['mcp', '--no-keychain', 'extra', '--hub', ORIGIN],
  ];

  for (const argv of badArgvs) {
    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls += 1;
      throw new Error('fetch must not be called on rejected mcp args');
    }) as typeof globalThis.fetch;
    const t = makeIo({ fetch: countingFetch });
    const code = await mainAsync(argv, t.io);
    assert.equal(code, 1, `expected exit 1 for ${argv.join(' ')}`);
    assert.match(
      t.err.join('\n'),
      /--no-keychain is a boolean flag and does not take a value|unexpected argument 'extra'/,
      `unexpected stderr for ${argv.join(' ')}: ${t.err.join('\n')}`,
    );
    assert.equal(fetchCalls, 0);
    assert.equal(t.out.length, 0);
  }
});

test('mcp: non-sandbox KeychainAccessError (backend-failed) surfaces directly without appending loginHint', async () => {
  const throwingFetch = (async () => {
    throw new Error('network must not be touched on Keychain backend failure');
  }) as typeof globalThis.fetch;
  const t = makeIo({ fetch: throwingFetch });
  t.io.keychain = macosKeychain(() => {
    throw Object.assign(new Error('backend secret'), { status: 45 });
  });

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.equal(code, 0);
  assert.equal(frames[1]!.result!.isError, true);
  const text = frames[1]!.result!.content![0]!.text;
  assert.equal(text, 'macOS Keychain lookup failed: security exited with status 45');
  assert.doesNotMatch(text, /not logged in to/);
  assert.equal(t.openedUrls.length, 0);
});

// ---- refresh exactly once ---------------------------------------------------

test('mcp: a 401 on an oauth credential refreshes EXACTLY once and retries the call', async () => {
  const oauth: Credential = { kind: 'oauth', accessToken: 'mcpat_old', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, clientId: 'c' };
  let whatsAttempts = 0;
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'GET /.well-known/oauth-authorization-server': () => ({ status: 200, json: OAUTH_METADATA }),
    'POST /mcp/token': () => ({ status: 200, json: { access_token: 'mcpat_new', expires_in: 3600, refresh_token: 'rt2' } }),
    'POST /api/whats_next': () => (++whatsAttempts === 1 ? { status: 401, json: { error: 'expired' } } : { status: 200, json: { ok: true } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  t.store.set(kcHuman(ORIGIN), JSON.stringify(oauth));

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'whats_next', { workflow: 'wf' })]);
  assert.deepEqual(resultJson(frames[1]!), { ok: true });

  assert.equal(calls.filter((c) => c.pathname === '/mcp/token').length, 1, 'refreshed exactly once');
  assert.equal(whatsAttempts, 2, 'the call was retried after refresh');
  // The refreshed access token was persisted to the store.
  assert.equal((JSON.parse(t.store.get(kcHuman(ORIGIN))!) as Credential).accessToken, 'mcpat_new');
  // The retried call carried the NEW bearer.
  const whats = calls.filter((c) => c.pathname === '/api/whats_next');
  assert.equal(whats[1]!.authorization, 'Bearer mcpat_new');
});

// ---- create_agent secret discipline -----------------------------------------

test('mcp: create_agent stores the minted olp_ token and NEVER echoes any byte of the mint body (full-transcript no-olp_)', async () => {
  const SECRET = 'olp_SUPERSECRETVALUE123';
  const mintBody = {
    // The hub mint response leaks the plaintext in BOTH `text` and `token`.
    text: `Agent token minted (id agt_1). Store this secret now — it will not be shown again:\n${SECRET}`,
    id: 'agt_1',
    token: SECRET,
    agentId: 'agt_1',
    crews: ['alex-personal'],
    crewIds: ['crw_1'],
  };
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/mint_agent_token': () => ({ status: 200, json: mintBody }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_agent', { name: 'newbot', crews: ['alex-personal'] })]);
  assert.equal(code, 0, t.err.join('\n'));

  // The result is built from scratch — the token/text/id/agentId/crewIds are gone.
  assert.deepEqual(resultJson(frames[1]!), { name: 'newbot', crews: ['alex-personal'], stored: true });

  // FULL-TRANSCRIPT assertion: the secret appears in NO outbound frame and NO stderr line.
  for (const line of t.out) assert.ok(!line.includes('olp_'), `olp_ leaked to stdout frame: ${line}`);
  for (const line of t.err) assert.ok(!line.includes('olp_'), `olp_ leaked to stderr: ${line}`);

  // The token WAS written to the agent:<name> slot, verbatim.
  const stored = JSON.parse(t.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'newbot' }))!) as Credential;
  assert.deepEqual(stored, { kind: 'agent', accessToken: SECRET });

  // The mint request defaulted scopes:['work'] and forwarded name + crews.
  const mint = calls.find((c) => c.pathname === '/api/mint_agent_token');
  assert.deepEqual(JSON.parse(mint!.body!), { name: 'newbot', scopes: ['work'], crews: ['alex-personal'] });
});

test('mcp: create_agent honors a passed scopes array in the mint body', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/mint_agent_token': () => ({ status: 200, json: { token: 'olp_Shift_tok', crews: [] } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_agent', { name: 'condbot', scopes: ['work', 'run'] })]);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(frames[1]!.result!.isError, undefined);

  const mint = calls.find((c) => c.pathname === '/api/mint_agent_token');
  assert.deepEqual(JSON.parse(mint!.body!), { name: 'condbot', scopes: ['work', 'run'] });
  for (const line of t.out) assert.ok(!line.includes('olp_'), `olp_ leaked to stdout frame: ${line}`);
  assert.ok(t.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'condbot' })), 'agent:condbot stored');
});

test('mcp: create_agent with no scopes defaults the mint body to work-only', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/mint_agent_token': () => ({ status: 200, json: { token: 'olp_def_tok', crews: [] } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { code } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_agent', { name: 'defbot' })]);
  assert.equal(code, 0, t.err.join('\n'));

  const mint = calls.find((c) => c.pathname === '/api/mint_agent_token');
  assert.deepEqual(JSON.parse(mint!.body!), { name: 'defbot', scopes: ['work'] });
});

test('mcp: create_agent rejects empty scopes BEFORE any network call, storing nothing', async () => {
  const { fetch, calls } = routedFetch({});
  const t = makeIo({ fetch });
  // No human credential seeded (like the invalid-name test): scope validation
  // runs before any credential read, so no gating probe or mint call fires.

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_agent', { name: 'emptybot', scopes: [] })]);
  assert.equal(frames[1]!.result!.isError, true);
  assert.match(frames[1]!.result!.content![0]!.text, /invalid scopes/);
  assert.equal(calls.length, 0, 'no hub call was made for invalid scopes');
  assert.equal(t.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'emptybot' })), undefined, 'nothing stored');
});

test('mcp: create_agent rejects an invalid name BEFORE any network call', async () => {
  const { fetch, calls } = routedFetch({});
  const t = makeIo({ fetch });
  // No human credential seeded and no routes: if the handler reached the network it would throw.

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_agent', { name: 'bad name!' })]);
  assert.equal(frames[1]!.error!.code, -32602);
  assert.match(frames[1]!.error!.message, /invalid arguments for tool 'create_agent'/u);
  assert.equal(calls.length, 0, 'no hub call was made for an invalid name');
});

test('mcp: create_agent surfaces the hub error message (only) on a non-2xx mint, and stores nothing', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/mint_agent_token': () => ({ status: 409, json: { error: 'name_taken', message: "agent 'dup' already exists" } }),
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_agent', { name: 'dup' })]);
  assert.equal(frames[1]!.result!.isError, true);
  assert.match(frames[1]!.result!.content![0]!.text, /already exists/);
  assert.equal(t.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'dup' })), undefined, 'nothing stored on a failed mint');
});

test('mcp: two concurrent create_agent calls both mint and both store (serialized through the credential lock)', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/mint_agent_token': (req) => {
      const name = (JSON.parse(req.body ?? '{}') as { name: string }).name;
      return { status: 200, json: { token: `olp_${name}_tok`, crews: [] } };
    },
  };
  const { fetch } = routedFetch(routes);
  const t = makeIo({ fetch });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT, call(3, 'create_agent', { name: 'alpha' }), call(4, 'create_agent', { name: 'beta' })]);
  // Both replied (matched by id — order may interleave).
  const byId = new Map(frames.filter((f) => f.id !== undefined).map((f) => [f.id, f]));
  assert.deepEqual(resultJson(byId.get(3)!), { name: 'alpha', crews: [], stored: true });
  assert.deepEqual(resultJson(byId.get(4)!), { name: 'beta', crews: [], stored: true });
  // Both tokens landed in their own slots.
  assert.deepEqual(JSON.parse(t.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'alpha' }))!), { kind: 'agent', accessToken: 'olp_alpha_tok' });
  assert.deepEqual(JSON.parse(t.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'beta' }))!), { kind: 'agent', accessToken: 'olp_beta_tok' });
});

// ---- origin resolution ------------------------------------------------------

test('mcp: with no --hub, no OWENLOOP_HUB, no config file, and no stored hub (file backend) → resolves to DEFAULT_HUB, NOT exit 2', async () => {
  let fetchCalls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('unexpected network request in origin-fallback test');
  };
  const t = makeIo({ env: { OWENLOOP_NO_KEYCHAIN: '1' }, fetch });
  assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB, 'falls all the way through the ladder to the production default');

  const { code, frames } = await driveMcp(t, ['mcp'], [INIT]);
  assert.equal(fetchCalls, 0, 'origin fallback must not reach the network');
  assert.equal(code, 0, t.err.join('\n'));
  assert.notEqual(frames[0]?.result?.serverInfo, undefined, 'the handshake completes instead of exiting before it');
});

test('mcp: with two stored file-backend hubs and no config file and no --hub → resolves to DEFAULT_HUB, NOT exit 2 (the behavior change)', async () => {
  let fetchCalls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('unexpected network request in ambiguous-origin test');
  };
  const t = makeIo({ env: { OWENLOOP_NO_KEYCHAIN: '1' }, fetch });
  await storeCredential(t.io, 'http://127.0.0.1:9', { principal: 'human' }, PASTED_HUMAN);
  await storeCredential(t.io, 'http://127.0.0.1:10', { principal: 'human' }, PASTED_HUMAN);

  assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB, 'an ambiguous file-backend store now falls through instead of refusing');

  const { code } = await driveMcp(t, ['mcp'], [INIT]);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(fetchCalls, 0, 'ambiguous origin fallback must not reach the network');
});

test('mcp: exactly one stored file-backend hub is INFERRED with no --hub', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/whats_next': () => ({ status: 200, json: { ok: true } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch, env: { OWENLOOP_NO_KEYCHAIN: '1' } });
  await storeCredential(t.io, ORIGIN, { principal: 'human' }, PASTED_HUMAN);

  const { code, frames } = await driveMcp(t, ['mcp'], [INIT, call(3, 'whats_next', {})]);
  assert.equal(code, 0, t.err.join('\n'));
  assert.deepEqual(resultJson(frames[1]!), { ok: true });
  assert.ok(calls.some((c) => c.pathname === '/api/whats_next'));
});

test('mcp: a malformed --hub is a CliError → exit 1', async () => {
  const t = makeIo({});
  const { code } = await driveMcp(t, ['mcp', '--hub', 'not a url'], [INIT]);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /error:/);
});

// REGRESSION — this is the exact bug: a real macOS install (keychain backend,
// unenumerable) with a perfectly valid human credential already logged in,
// and no env var set. Before this change, `owenloop mcp` exited 2 here even
// though the operator had done everything right. Two angles on the same fact:
// (a) drives the real command end to end with `owenloop login`'s config file
// present, the honest post-fix shape; (b) calls `resolveMcpOrigin` directly
// with NO config file, proving the ladder's rung 5 alone — not a config file
// the user happens to have — is what stops the exit-2 regression from coming
// back if rung 3 ever breaks.
test('mcp: REGRESSION — keychain backend + a stored human credential + no --hub/env, with the config file login writes → starts instead of exiting 2', async () => {
  const routes: Record<string, RouteHandler> = {
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/whats_next': () => ({ status: 200, json: { ok: true } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch }); // default backend = fake keychain, unenumerable — the exact bug scenario
  seedHuman(t, ORIGIN);
  writeGlobalConfig(globalConfigPath(t.home), { version: 1, hub: ORIGIN });

  const { code, frames } = await driveMcp(t, ['mcp'], [INIT, call(3, 'whats_next', {})]);
  assert.equal(code, 0, t.err.join('\n'));
  assert.deepEqual(resultJson(frames[1]!), { ok: true });
  assert.ok(calls.some((c) => c.pathname === '/api/whats_next'));
});

test('mcp: REGRESSION — keychain backend + a stored human credential + no --hub/env/config file → resolveMcpOrigin still returns DEFAULT_HUB, never exit 2', () => {
  const t = makeIo({}); // default backend = fake keychain, unenumerable — no config file written at all
  seedHuman(t, ORIGIN); // a valid human credential IS present; it is simply unenumerable — that was the whole bug
  assert.doesNotThrow(() => resolveMcpOrigin(t.io, undefined));
  assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB);
});

test('mcp: resolveMcpOrigin — the --hub flag beats a config file naming a different hub', () => {
  const t = makeIo({});
  writeGlobalConfig(globalConfigPath(t.home), { version: 1, hub: 'http://127.0.0.1:20' });
  assert.equal(resolveMcpOrigin(t.io, 'http://127.0.0.1:9'), 'http://127.0.0.1:9');
});

test('mcp: resolveMcpOrigin — OWENLOOP_HUB beats a config file (the dev override is preserved)', () => {
  const t = makeIo({ env: { OWENLOOP_HUB: 'http://127.0.0.1:30' } });
  writeGlobalConfig(globalConfigPath(t.home), { version: 1, hub: 'http://127.0.0.1:20' });
  assert.equal(resolveMcpOrigin(t.io, undefined), 'http://127.0.0.1:30');
});

test('mcp: resolveMcpOrigin — the config file is used when neither --hub nor OWENLOOP_HUB is set', () => {
  const t = makeIo({});
  writeGlobalConfig(globalConfigPath(t.home), { version: 1, hub: 'http://127.0.0.1:40' });
  assert.equal(resolveMcpOrigin(t.io, undefined), 'http://127.0.0.1:40');
});

test('mcp: resolveMcpOrigin — the config file (rung 3) beats a single inferred file-backend hub (rung 4)', async () => {
  const t = makeIo({ env: { OWENLOOP_NO_KEYCHAIN: '1' } });
  await storeCredential(t.io, 'http://127.0.0.1:50', { principal: 'human' }, PASTED_HUMAN);
  writeGlobalConfig(globalConfigPath(t.home), { version: 1, hub: 'http://127.0.0.1:40' });
  assert.equal(resolveMcpOrigin(t.io, undefined), 'http://127.0.0.1:40', 'rung 3 wins over the single-hub rung-4 inference');
});

test('mcp: resolveMcpOrigin — with nothing configured anywhere (keychain backend, nothing stored) → DEFAULT_HUB, no throw', () => {
  const t = makeIo({});
  assert.doesNotThrow(() => resolveMcpOrigin(t.io, undefined));
  assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB);
});

test('mcp: resolveMcpOrigin — a corrupt config.json falls through to DEFAULT_HUB, never throws, never resolves to garbage', () => {
  const write = (t: HubIo, content: string): void => {
    mkdirSync(join(t.home, '.owenloop'), { recursive: true });
    writeFileSync(globalConfigPath(t.home), content);
  };

  // Not valid JSON at all.
  {
    const t = makeIo({});
    write(t, '{not json');
    assert.doesNotThrow(() => resolveMcpOrigin(t.io, undefined));
    assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB);
  }
  // Valid JSON, but no `hub` field.
  {
    const t = makeIo({});
    write(t, JSON.stringify({ version: 1 }));
    assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB);
  }
  // `hub` present but not a string.
  {
    const t = makeIo({});
    write(t, JSON.stringify({ version: 1, hub: 12345 }));
    assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB);
  }
  // `hub` is a string but does not parse as a valid http(s) origin.
  {
    const t = makeIo({});
    write(t, JSON.stringify({ version: 1, hub: 'not a url' }));
    assert.equal(resolveMcpOrigin(t.io, undefined), DEFAULT_HUB);
  }
});

// ---- real loopback smoke ----------------------------------------------------

test('mcp: end-to-end over a real loopback server — handshake, then a tool call that hits the wire', async () => {
  const server = await realHttpServer({
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/whats_next': () => ({ status: 200, json: { orders: [] } }),
  });
  try {
    const t = makeIo({}); // no injected fetch → real global fetch against the loopback server
    seedHuman(t, server.origin);

    const { code, frames } = await driveMcp(t, ['mcp', '--hub', server.origin], [INIT, call(3, 'whats_next', {})]);
    assert.equal(code, 0, t.err.join('\n'));
    assert.deepEqual(resultJson(frames[1]!), { orders: [] });
    const whats = server.calls.filter((c) => c.pathname === '/api/whats_next');
    assert.equal(whats.length, 1);
    assert.equal(whats[0]!.authorization, 'Bearer mcpat_human');
  } finally {
    await server.close();
  }
});


test('mcp: command-only polls require the Hub acknowledgement and preserve explicit grants', async () => {
  for (const body of [
    { orders: [] },
    { command_lane: 'grant-v1', orders: [{ worker: 'agent' }] },
    { command_lane: 'grant-v1', orders: [{ worker: 'command' }] },
  ]) {
    const { fetch, calls } = routedFetch({
      'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
      'POST /api/command_lane/v1/whats_next': () => ({ status: 200, json: body }),
      'POST /api/grant_command_lane': () => ({ status: 200, json: { grant: { id: 'g1' } } }),
      'POST /api/revoke_command_lane': () => ({ status: 200, json: { revoked: true } }),
    });
    const t = makeIo({ fetch }); seedHuman(t);
    const grant = { principalKind: 'agent', principalId: 'a1', workflow: 'wf', step: 'build', expiresAt: 123456 };
    const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [INIT,
      call(3, 'whats_next', { workflow: 'wf', serve_commands: true }),
      call(4, 'grant_command_lane', grant), call(5, 'revoke_command_lane', { grantId: 'g1' }),
      call(6, 'whats_next_commands_v1', { workflow: 'wf' }),
    ]);
    const reply = frames.find(frame => frame.id === 3)!;
    assert.equal(reply.result!.isError === true, body.orders[0]?.worker !== 'command');
    assert.equal(frames.find(frame => frame.id === 6)!.result!.isError === true, body.orders[0]?.worker !== 'command');
    assert.equal(calls.filter(c => c.pathname === '/api/whats_next').length, 0);
    assert.equal(calls.filter(c => c.pathname === '/api/command_lane/v1/whats_next').length, 2);
    assert.deepEqual(JSON.parse(calls.find(c => c.pathname === '/api/command_lane/v1/whats_next')!.body!),
      { serve_capabilities: [], workflow: 'wf', serve_commands: true });
    assert.deepEqual(JSON.parse(calls.find(c => c.pathname === '/api/grant_command_lane')!.body!), grant);
    assert.deepEqual(JSON.parse(calls.find(c => c.pathname === '/api/revoke_command_lane')!.body!), { grantId: 'g1' });
  }
});

test('mcp: retries short transient 429 bursts with exponential backoff and fails fast on long Retry-After', async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  const { fetch } = routedFetch({
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'GET /api/workflows': () => {
      attempts += 1;
      if (attempts <= 2) {
        return {
          status: 429,
          headers: { 'retry-after': '1' },
          json: { error: 'rate_limited', message: 'rate limit exceeded (per-org): retry in 1s' },
        };
      }
      return { status: 200, json: { workflows: [{ name: 'smoke-test' }] } };
    },
    'POST /api/whats_next': () => ({
      status: 429,
      headers: { 'retry-after': '300' },
      json: { error: 'rate_limited', message: 'rate limit exceeded (per-org-10m): retry in 300s' },
    }),
  });
  const t = makeIo({ fetch });
  Object.assign(t.io, {
    sleep: async (ms: number) => { sleeps.push(ms); },
    random: () => 0.5,
  });
  seedHuman(t);

  const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'list_workflows', {}),
    call(4, 'whats_next', {}),
  ]);
  const okReply = frames.find((f) => f.id === 3)!;
  assert.equal(okReply.result!.isError, undefined);
  assert.deepEqual(resultJson(okReply), { workflows: [{ name: 'smoke-test' }] });
  // Attempt 1: max(500, 1000) + 0.5*(0.2*1000) = 1100; Attempt 2: max(1000, 1000) + 100 = 1100
  assert.deepEqual(sleeps, [1_100, 1_100]);

  const longReply = frames.find((f) => f.id === 4)!;
  assert.equal(longReply.result!.isError, true);
  assert.deepEqual(resultJson(longReply), {
    error: 'rate_limited',
    message: 'rate limit exceeded (per-org-10m): retry in 300s',
  });
  assert.deepEqual(sleeps, [1_100, 1_100], 'long Retry-After > 15s fails fast without sleeping');
});

test('mcp: whats_next inbox mode defaults missing serve_capabilities to []', async () => {
  let seenBody: Record<string, unknown> | undefined;
  const { fetch } = routedFetch({
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'POST /api/whats_next': (req) => {
      seenBody = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      return { status: 200, json: { instances: [] } };
    },
  });
  const t = makeIo({ fetch });
  seedHuman(t);
  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'whats_next', {}),
  ]);
  assert.equal(code, 0, t.err.join('\n'));
  const reply = frames.find((f) => f.id === 3)!;
  assert.equal(reply.result!.isError, undefined);
  assert.deepEqual(seenBody?.serve_capabilities, []);
});

test('mcp: get_run_routing, list_routing_alerts, and list_attention wrap read-only Hub REST endpoints', async () => {
  const seen: Array<{ method: string; path: string; query: string }> = [];
  const { fetch } = routedFetch({
    'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
    'GET /api/run_routing/wf_abc': (req) => {
      seen.push({ method: req.method, path: req.url.pathname, query: req.url.search });
      return { status: 200, json: { text: 'routing ok', workflow: 'wf_abc', alerts: [], resolutionReports: [] } };
    },
    'GET /api/routing_alerts': (req) => {
      seen.push({ method: req.method, path: req.url.pathname, query: req.url.search });
      return { status: 200, json: { text: 'alerts ok', alerts: [{ kind: 'unservable-release' }] } };
    },
    'GET /api/attention': (req) => {
      seen.push({ method: req.method, path: req.url.pathname, query: req.url.search });
      return { status: 200, json: { text: 'attention ok', items: [{ kind: 'stalled', workflow: 'wf_abc' }] } };
    },
  });
  const t = makeIo({ fetch });
  seedHuman(t);

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'get_run_routing', { workflow: 'wf_abc' }),
    call(4, 'list_routing_alerts', {}),
    call(5, 'list_routing_alerts', { workflow: 'wf_abc', limit: 25 }),
    call(6, 'list_attention', {}),
  ]);

  assert.equal(code, 0, t.err.join('\n'));
  assert.deepEqual(seen, [
    { method: 'GET', path: '/api/run_routing/wf_abc', query: '' },
    { method: 'GET', path: '/api/routing_alerts', query: '' },
    { method: 'GET', path: '/api/routing_alerts', query: '?workflow=wf_abc&limit=25' },
    { method: 'GET', path: '/api/attention', query: '' },
  ]);
  assert.deepEqual(resultJson(frames.find((f) => f.id === 3)!), {
    text: 'routing ok',
    workflow: 'wf_abc',
    alerts: [],
    resolutionReports: [],
  });
  assert.deepEqual(resultJson(frames.find((f) => f.id === 4)!), {
    text: 'alerts ok',
    alerts: [{ kind: 'unservable-release' }],
  });
  assert.deepEqual(resultJson(frames.find((f) => f.id === 6)!), {
    text: 'attention ok',
    items: [{ kind: 'stalled', workflow: 'wf_abc' }],
  });
});

// ---- managed host, shift, alias, access, and shift preset tools -------------

test('mcp: managed host and managed shift tools dispatch exact HTTP methods, encoded paths, query strings, and bodies', async () => {
  const routes: Record<string, RouteHandler> = {
    'GET /api/hosts': () => ({ status: 200, json: { hosts: [{ agentId: 'agt_1', displayName: 'Studio' }] } }),
    'GET /api/hosts/agt%2F1%3Fx%3D1': () => ({ status: 200, json: { host: { agentId: 'agt/1?x=1' } } }),
    'POST /api/hosts/agt%2F1/shifts': (req) => ({ status: 200, json: { saved: JSON.parse(req.body ?? '{}') } }),
    'POST /api/hosts/agt%2F1/shifts/sh%3F2%23x/state': (req) => ({ status: 200, json: { state: JSON.parse(req.body ?? '{}') } }),
    'DELETE /api/hosts/agt%2F1/shifts/sh%3F2%23x': (req) => {
      if (req.url.search === '?expectedRevision=4') return { status: 200, json: { deleted: true, mode: 'query-4' } };
      if (req.url.search === '?expectedRevision=0') return { status: 200, json: { deleted: true, mode: 'query-0' } };
      if (req.body !== undefined) return { status: 200, json: { deleted: true, body: JSON.parse(req.body) } };
      return { status: 200, json: { deleted: true, mode: 'omitted' } };
    },
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const fullShift = {
    agentId: 'agt/1',
    shiftId: 'sh_1',
    name: 'primary',
    desiredState: 'running',
    crews: ['eng'],
    scopes: ['owenloop'],
    rosterOverrides: {
      'build:deep': [{ harness: 'codex', model: 'gpt-5', effort: 'high' }],
      review: [{ harness: 'claude', model: 'sonnet', effort: 'medium' }],
    },
    presetId: 'pre_1',
    maxConcurrentAgents: 3,
    dispatchCap: 2,
    expectedRevision: 5,
  };

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'list_hosts', {}),
    call(4, 'get_host', { agentId: 'agt/1?x=1' }),
    call(5, 'upsert_managed_shift', { agentId: 'agt/1', name: 'minimal', crews: ['eng'] }),
    call(6, 'upsert_managed_shift', fullShift),
    call(7, 'upsert_managed_shift', {
      agentId: 'agt/1',
      name: 'nullable',
      crews: ['eng'],
      presetId: null,
      maxConcurrentAgents: null,
      dispatchCap: null,
      expectedRevision: null,
    }),
    call(8, 'set_managed_shift_state', { agentId: 'agt/1', shiftId: 'sh?2#x', desiredState: 'draining' }),
    call(9, 'set_managed_shift_state', { agentId: 'agt/1', shiftId: 'sh?2#x', desiredState: 'stopped', expectedRevision: 7 }),
    call(10, 'set_managed_shift_state', { agentId: 'agt/1', shiftId: 'sh?2#x', desiredState: 'running', expectedRevision: null }),
    call(11, 'delete_managed_shift', { agentId: 'agt/1', shiftId: 'sh?2#x' }),
    call(12, 'delete_managed_shift', { agentId: 'agt/1', shiftId: 'sh?2#x', expectedRevision: 4 }),
    call(13, 'delete_managed_shift', { agentId: 'agt/1', shiftId: 'sh?2#x', expectedRevision: 0 }),
    call(14, 'delete_managed_shift', { agentId: 'agt/1', shiftId: 'sh?2#x', expectedRevision: null }),
  ]);

  assert.equal(code, 0, t.err.join('\n'));
  const byId = (id: number): Frame => frames.find((f) => f.id === id)!;

  assert.deepEqual(resultJson(byId(3)), { hosts: [{ agentId: 'agt_1', displayName: 'Studio' }] });
  assert.deepEqual(resultJson(byId(4)), { host: { agentId: 'agt/1?x=1' } });
  assert.deepEqual(resultJson(byId(5)), { saved: { name: 'minimal', crews: ['eng'] } });
  const { agentId: _omitted, ...expectedFullBody } = fullShift;
  void _omitted;
  assert.deepEqual(resultJson(byId(6)), { saved: expectedFullBody });
  assert.deepEqual(resultJson(byId(7)), {
    saved: { name: 'nullable', crews: ['eng'], presetId: null, maxConcurrentAgents: null, dispatchCap: null, expectedRevision: null },
  });
  assert.deepEqual(resultJson(byId(8)), { state: { desiredState: 'draining' } });
  assert.deepEqual(resultJson(byId(9)), { state: { desiredState: 'stopped', expectedRevision: 7 } });
  assert.deepEqual(resultJson(byId(10)), { state: { desiredState: 'running', expectedRevision: null } });
  assert.equal(byId(11).result!.isError, undefined);
  assert.deepEqual(resultJson(byId(11)), { deleted: true, mode: 'omitted' });
  assert.deepEqual(resultJson(byId(12)), { deleted: true, mode: 'query-4' });
  assert.deepEqual(resultJson(byId(13)), { deleted: true, mode: 'query-0' });
  assert.deepEqual(resultJson(byId(14)), { deleted: true, body: { expectedRevision: null } });

  // Verify wire-level HTTP methods, percent-encoded paths, query strings, and bodies
  // order-independently (pumpStdin dispatches concurrent JSON-RPC requests).
  assert.equal(calls.length, 12);
  const byRoute = (method: string, pathname: string) =>
    calls.filter((c) => c.method === method && c.pathname === pathname);

  const listCalls = byRoute('GET', '/api/hosts');
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0]!.body, undefined);

  const getCalls = byRoute('GET', '/api/hosts/agt%2F1%3Fx%3D1');
  assert.equal(getCalls.length, 1);
  assert.equal(new URL(getCalls[0]!.url).search, '');
  assert.equal(getCalls[0]!.body, undefined);

  // upsert_managed_shift must never include agentId or omitted optional keys.
  const upsertCalls = byRoute('POST', '/api/hosts/agt%2F1/shifts');
  assert.equal(upsertCalls.length, 3);
  const upsertBodies = upsertCalls.map((c) => JSON.parse(c.body!) as Record<string, unknown>);
  assert.ok(upsertBodies.every((b) => !('agentId' in b)), 'agentId must be excluded from upsert_managed_shift body');
  assert.deepEqual(upsertBodies.find((b) => b['name'] === 'minimal'), { name: 'minimal', crews: ['eng'] });
  assert.deepEqual(upsertBodies.find((b) => b['name'] === 'primary'), expectedFullBody);
  assert.deepEqual(upsertBodies.find((b) => b['name'] === 'nullable'), {
    name: 'nullable',
    crews: ['eng'],
    presetId: null,
    maxConcurrentAgents: null,
    dispatchCap: null,
    expectedRevision: null,
  });

  // set_managed_shift_state encodes both agentId and shiftId and preserves optional expectedRevision.
  const stateCalls = byRoute('POST', '/api/hosts/agt%2F1/shifts/sh%3F2%23x/state');
  assert.equal(stateCalls.length, 3);
  assert.ok(stateCalls.every((c) => new URL(c.url).search === ''));
  const stateBodies = stateCalls.map((c) => JSON.parse(c.body!) as Record<string, unknown>);
  assert.deepEqual(stateBodies.find((b) => b['desiredState'] === 'draining'), { desiredState: 'draining' });
  assert.deepEqual(stateBodies.find((b) => b['desiredState'] === 'stopped'), { desiredState: 'stopped', expectedRevision: 7 });
  assert.deepEqual(stateBodies.find((b) => b['desiredState'] === 'running'), { desiredState: 'running', expectedRevision: null });

  // delete_managed_shift: omitted -> no query/body; numeric -> ?expectedRevision=<n>, no body; null -> JSON body, no query.
  const deleteCalls = byRoute('DELETE', '/api/hosts/agt%2F1/shifts/sh%3F2%23x');
  assert.equal(deleteCalls.length, 4);
  const deleteOmitted = deleteCalls.find((c) => new URL(c.url).search === '' && c.body === undefined);
  assert.ok(deleteOmitted, 'omitted expectedRevision sends no query and no body');
  const deleteRev4 = deleteCalls.find((c) => new URL(c.url).search === '?expectedRevision=4');
  assert.ok(deleteRev4 && deleteRev4.body === undefined, 'numeric expectedRevision=4 rides query string with no body');
  const deleteRev0 = deleteCalls.find((c) => new URL(c.url).search === '?expectedRevision=0');
  assert.ok(deleteRev0 && deleteRev0.body === undefined, 'numeric expectedRevision=0 rides query string with no body');
  const deleteRevNull = deleteCalls.find((c) => c.body === '{"expectedRevision":null}');
  assert.ok(deleteRevNull && new URL(deleteRevNull.url).search === '', 'null expectedRevision rides JSON body with no query');
});

test('mcp: host alias, host access, and shift preset tools dispatch exact HTTP methods, escaping, and bodies', async () => {
  const routes: Record<string, RouteHandler> = {
    'PATCH /api/hosts/agt%2F1/alias': (req) => ({ status: 200, json: { alias: JSON.parse(req.body ?? '{}') } }),
    'GET /api/hosts/agt%2F1/access': () => ({ status: 200, json: { grants: [{ subjectKind: 'member', subjectId: 'mem_1', accessRole: 'operator' }] } }),
    'POST /api/hosts/agt%2F1/access': (req) => ({ status: 200, json: { granted: JSON.parse(req.body ?? '{}') } }),
    'DELETE /api/hosts/agt%2F1/access': (req) => ({ status: 200, json: { revokedSearch: req.url.search } }),
    'GET /api/shift-presets': () => ({ status: 200, json: { presets: [{ id: 'pre_1', name: 'default' }] } }),
    'POST /api/shift-presets': (req) => ({ status: 201, json: { created: JSON.parse(req.body ?? '{}') } }),
    'PATCH /api/shift-presets/pre%2F1%3Fv%3D2': (req) => ({ status: 200, json: { updated: JSON.parse(req.body ?? '{}') } }),
    'DELETE /api/shift-presets/pre%2F1%23frag': () => ({ status: 200, json: { deleted: true } }),
  };
  const { fetch, calls } = routedFetch(routes);
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const createPresetPayload = {
    name: 'build-default',
    description: 'Default build preset',
    crews: ['eng'],
    scopes: ['owenloop'],
    rosterOverrides: { build: [{ harness: 'codex', model: 'gpt-5', effort: 'high' }] },
    maxConcurrentAgents: 4,
    dispatchCap: 2,
  };

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'set_host_alias', { agentId: 'agt/1', displayName: 'Studio Mac' }),
    call(4, 'set_host_alias', { agentId: 'agt/1', displayName: null }),
    call(5, 'list_host_access', { agentId: 'agt/1' }),
    call(6, 'grant_host_access', { agentId: 'agt/1', subjectKind: 'member', subjectId: 'mem_1', accessRole: 'operator' }),
    call(7, 'revoke_host_access', { agentId: 'agt/1', subjectKind: 'member&role=admin', subjectId: 'usr/2#frag?x=1' }),
    call(8, 'list_shift_presets', {}),
    call(9, 'create_shift_preset', createPresetPayload),
    call(10, 'update_shift_preset', {
      presetId: 'pre/1?v=2',
      name: 'build-updated',
      description: null,
      crews: ['eng'],
      maxConcurrentAgents: null,
    }),
    call(11, 'delete_shift_preset', { presetId: 'pre/1#frag' }),
  ]);

  assert.equal(code, 0, t.err.join('\n'));
  const byId = (id: number): Frame => frames.find((f) => f.id === id)!;

  assert.deepEqual(resultJson(byId(3)), { alias: { displayName: 'Studio Mac' } });
  assert.deepEqual(resultJson(byId(4)), { alias: { displayName: null } });
  assert.deepEqual(resultJson(byId(5)), { grants: [{ subjectKind: 'member', subjectId: 'mem_1', accessRole: 'operator' }] });
  assert.deepEqual(resultJson(byId(6)), { granted: { subjectKind: 'member', subjectId: 'mem_1', accessRole: 'operator' } });
  assert.deepEqual(resultJson(byId(7)), { revokedSearch: '?subjectKind=member%26role%3Dadmin&subjectId=usr%2F2%23frag%3Fx%3D1' });
  assert.deepEqual(resultJson(byId(8)), { presets: [{ id: 'pre_1', name: 'default' }] });
  assert.deepEqual(resultJson(byId(9)), { created: createPresetPayload });
  assert.deepEqual(resultJson(byId(10)), { updated: { name: 'build-updated', description: null, crews: ['eng'], maxConcurrentAgents: null } });
  assert.equal(byId(11).result!.isError, undefined);
  assert.deepEqual(resultJson(byId(11)), { deleted: true });

  assert.equal(calls.length, 9);
  const byRoute = (method: string, pathname: string) =>
    calls.filter((c) => c.method === method && c.pathname === pathname);

  const aliasCalls = byRoute('PATCH', '/api/hosts/agt%2F1/alias');
  assert.equal(aliasCalls.length, 2);
  const aliasBodies = aliasCalls.map((c) => JSON.parse(c.body!) as Record<string, unknown>);
  assert.deepEqual(aliasBodies.find((b) => b['displayName'] === 'Studio Mac'), { displayName: 'Studio Mac' });
  assert.deepEqual(aliasBodies.find((b) => b['displayName'] === null), { displayName: null });

  const listAccessCalls = byRoute('GET', '/api/hosts/agt%2F1/access');
  assert.equal(listAccessCalls.length, 1);
  assert.equal(listAccessCalls[0]!.body, undefined);

  const grantAccessCalls = byRoute('POST', '/api/hosts/agt%2F1/access');
  assert.equal(grantAccessCalls.length, 1);
  assert.deepEqual(JSON.parse(grantAccessCalls[0]!.body!), { subjectKind: 'member', subjectId: 'mem_1', accessRole: 'operator' });

  const revokeAccessCalls = byRoute('DELETE', '/api/hosts/agt%2F1/access');
  assert.equal(revokeAccessCalls.length, 1);
  assert.equal(new URL(revokeAccessCalls[0]!.url).search, '?subjectKind=member%26role%3Dadmin&subjectId=usr%2F2%23frag%3Fx%3D1');
  assert.equal(revokeAccessCalls[0]!.body, undefined);

  const listPresetsCalls = byRoute('GET', '/api/shift-presets');
  assert.equal(listPresetsCalls.length, 1);
  assert.equal(listPresetsCalls[0]!.body, undefined);

  const createPresetCalls = byRoute('POST', '/api/shift-presets');
  assert.equal(createPresetCalls.length, 1);
  assert.deepEqual(JSON.parse(createPresetCalls[0]!.body!), createPresetPayload);

  const updatePresetCalls = byRoute('PATCH', '/api/shift-presets/pre%2F1%3Fv%3D2');
  assert.equal(updatePresetCalls.length, 1);
  assert.equal('presetId' in JSON.parse(updatePresetCalls[0]!.body!), false, 'presetId must be excluded from PATCH body');
  assert.deepEqual(JSON.parse(updatePresetCalls[0]!.body!), { name: 'build-updated', description: null, crews: ['eng'], maxConcurrentAgents: null });

  const deletePresetCalls = byRoute('DELETE', '/api/shift-presets/pre%2F1%23frag');
  assert.equal(deletePresetCalls.length, 1);
  assert.equal(deletePresetCalls[0]!.body, undefined);
});

test('mcp: DELETE host/preset tools map a real 204 No Content response to a normal empty JSON result', async () => {
  const seen: Array<{ method: string; pathname: string }> = [];
  const fetch204 = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    seen.push({ method: (init?.method ?? 'GET').toUpperCase(), pathname: url.pathname });
    return new Response(null, { status: 204 });
  }) as typeof globalThis.fetch;
  const t = makeIo({ fetch: fetch204, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    call(3, 'delete_managed_shift', { agentId: 'agt_1', shiftId: 'sh_1' }),
    call(4, 'delete_shift_preset', { presetId: 'pre_1' }),
  ]);

  assert.equal(code, 0, t.err.join('\n'));
  for (const id of [3, 4]) {
    const frame = frames.find((f) => f.id === id)!;
    assert.equal(frame.result!.isError, undefined, '204 No Content is a normal 2xx result');
    assert.deepEqual(resultJson(frame), {});
  }
  assert.equal(seen.length, 2);
  assert.ok(seen.some((c) => c.method === 'DELETE' && c.pathname === '/api/hosts/agt_1/shifts/sh_1'));
  assert.ok(seen.some((c) => c.method === 'DELETE' && c.pathname === '/api/shift-presets/pre_1'));
});

test('mcp: host tools reject invalid schemas, unknown keys, empty/whitespace params, bad rosterOverrides, and dot-segment traversal with zero Hub calls', async () => {
  const { fetch, calls } = routedFetch({});
  const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
  seedHuman(t);

  const schemaRejectCalls: Array<[number, string, Record<string, unknown>]> = [
    [3, 'list_hosts', { unexpected: true }],
    [4, 'get_host', { agentId: '' }],
    [5, 'get_host', { agentId: '   ' }],
    [6, 'get_host', { agentId: 'agt_1', extra: 1 }],
    [7, 'upsert_managed_shift', { agentId: 'agt_1', name: 's1', crews: ['eng'], desiredState: 'paused' }],
    [8, 'upsert_managed_shift', { agentId: 'agt_1', name: 's1', crews: ['eng'], maxConcurrentAgents: 0 }],
    [9, 'upsert_managed_shift', { agentId: 'agt_1', name: 's1', crews: ['eng'], expectedRevision: -1 }],
    [10, 'upsert_managed_shift', {
      agentId: 'agt_1',
      name: 's1',
      crews: ['eng'],
      rosterOverrides: { build: [{ harness: 'codex', model: 'gpt-5' }] },
    }],
    [11, 'upsert_managed_shift', {
      agentId: 'agt_1',
      name: 's1',
      crews: ['eng'],
      rosterOverrides: { build: [{ harness: 'codex', model: 'gpt-5', effort: 'high', unknownKey: true }] },
    }],
    [12, 'set_managed_shift_state', { agentId: 'agt_1', shiftId: '   ', desiredState: 'running' }],
    [13, 'delete_managed_shift', { agentId: 'agt_1', shiftId: 'sh_1', expectedRevision: -2 }],
    [14, 'set_host_alias', { agentId: 'agt_1' }],
    [15, 'grant_host_access', { agentId: 'agt_1', subjectKind: ' ', subjectId: 'mem_1', accessRole: 'operator' }],
    [16, 'revoke_host_access', { agentId: 'agt_1', subjectKind: 'member', subjectId: '' }],
    [17, 'list_shift_presets', { extra: true }],
    [18, 'create_shift_preset', { name: 'p1', crews: ['eng'], dispatchCap: 0 }],
    [19, 'update_shift_preset', { presetId: '  ', name: 'p1', crews: ['eng'] }],
    [20, 'delete_shift_preset', { presetId: '' }],
  ];

  const dotSegmentCalls: Array<[number, string, Record<string, unknown>]> = [
    [30, 'get_host', { agentId: '.' }],
    [31, 'get_host', { agentId: '..' }],
    [32, 'upsert_managed_shift', { agentId: '..', name: 's1', crews: ['eng'] }],
    [33, 'set_managed_shift_state', { agentId: 'agt_1', shiftId: '..', desiredState: 'stopped' }],
    [34, 'delete_managed_shift', { agentId: 'agt_1', shiftId: '.' }],
    [35, 'set_host_alias', { agentId: '..', displayName: 'x' }],
    [36, 'list_host_access', { agentId: '.' }],
    [37, 'grant_host_access', { agentId: '..', subjectKind: 'member', subjectId: 'mem_1', accessRole: 'operator' }],
    [38, 'revoke_host_access', { agentId: '..', subjectKind: 'member', subjectId: 'mem_1' }],
    [39, 'update_shift_preset', { presetId: '..', name: 'p1', crews: ['eng'] }],
    [40, 'delete_shift_preset', { presetId: '.' }],
  ];

  const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
    INIT,
    ...schemaRejectCalls.map(([id, name, args]) => call(id, name, args)),
    ...dotSegmentCalls.map(([id, name, args]) => call(id, name, args)),
  ]);

  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(calls.length, 0, 'invalid schemas and dot-segment traversals must make zero Hub requests');
  assert.equal(t.err.length, 0, 'validation and dot-segment rejections must not log uncaught errors to stderr');

  for (const [id, name] of schemaRejectCalls) {
    const frame = frames.find((f) => f.id === id)!;
    assert.equal(frame.error?.code, -32602, `${name} (id=${id}) must fail locally with JSON-RPC -32602`);
  }
  for (const [id, name] of dotSegmentCalls) {
    const frame = frames.find((f) => f.id === id)!;
    assert.equal(frame.result?.isError, true, `${name} (id=${id}) must return isError: true for dot-segment traversal`);
    assert.match(frame.result?.content?.[0]?.text ?? '', /path traversal segments/u);
  }
});

test('mcp: all 13 host tools use HUMAN slot without leaking bearer tokens, return loginHint when unauthenticated, and forward non-2xx Hub errors', async () => {
  const SECRET_BEARER = 'mcpat_human_host_secret_98765';
  const routes: Record<string, RouteHandler> = {
    'GET /api/hosts': () => ({ status: 200, json: { hosts: [] } }),
    'GET /api/hosts/agt_1': () => ({ status: 404, json: { error: 'host_not_found', message: 'host agt_1 not found' } }),
    'POST /api/hosts/agt_1/shifts': () => ({ status: 422, json: { error: 'policy_ceiling_exceeded', message: 'crews exceed local host-policy.json ceiling' } }),
    'POST /api/hosts/agt_1/shifts/sh_1/state': () => ({ status: 409, json: { error: 'revision_conflict', message: 'expected revision 1, got 2' } }),
    'DELETE /api/hosts/agt_1/shifts/sh_1': () => ({ status: 409, json: { error: 'revision_conflict', message: 'shift revision mismatch' } }),
    'PATCH /api/hosts/agt_1/alias': () => ({ status: 403, json: { error: 'forbidden', message: 'not authorized to rename host' } }),
    'GET /api/hosts/agt_1/access': () => ({ status: 200, json: { grants: [] } }),
    'POST /api/hosts/agt_1/access': () => ({ status: 403, json: { error: 'forbidden', message: 'admin required to grant host access' } }),
    'DELETE /api/hosts/agt_1/access': () => ({ status: 404, json: { error: 'grant_not_found', message: 'access grant not found' } }),
    'GET /api/shift-presets': () => ({ status: 200, json: { presets: [] } }),
    'POST /api/shift-presets': () => ({ status: 400, json: { error: 'invalid_preset', message: 'duplicate preset name' } }),
    'PATCH /api/shift-presets/pre_1': () => ({ status: 404, json: { error: 'preset_not_found', message: 'preset pre_1 not found' } }),
    'DELETE /api/shift-presets/pre_1': () => ({ status: 409, json: { error: 'preset_in_use', message: 'preset is referenced by active shifts' } }),
  };

  // Part 1: Authenticated calls across all 13 tools — verify HUMAN Authorization header, error forwarding, and zero token leakage.
  {
    const { fetch, calls } = routedFetch(routes);
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
    seedHuman(t, ORIGIN, { kind: 'oauth-pasted', accessToken: SECRET_BEARER });

    const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
      INIT,
      call(3, 'list_hosts', {}),
      call(4, 'get_host', { agentId: 'agt_1' }),
      call(5, 'upsert_managed_shift', { agentId: 'agt_1', name: 's1', crews: ['eng'] }),
      call(6, 'set_managed_shift_state', { agentId: 'agt_1', shiftId: 'sh_1', desiredState: 'draining', expectedRevision: 1 }),
      call(7, 'delete_managed_shift', { agentId: 'agt_1', shiftId: 'sh_1', expectedRevision: 1 }),
      call(8, 'set_host_alias', { agentId: 'agt_1', displayName: 'Mac' }),
      call(9, 'list_host_access', { agentId: 'agt_1' }),
      call(10, 'grant_host_access', { agentId: 'agt_1', subjectKind: 'member', subjectId: 'mem_1', accessRole: 'operator' }),
      call(11, 'revoke_host_access', { agentId: 'agt_1', subjectKind: 'member', subjectId: 'mem_1' }),
      call(12, 'list_shift_presets', {}),
      call(13, 'create_shift_preset', { name: 'p1', crews: ['eng'] }),
      call(14, 'update_shift_preset', { presetId: 'pre_1', name: 'p1', crews: ['eng'] }),
      call(15, 'delete_shift_preset', { presetId: 'pre_1' }),
    ]);

    assert.equal(code, 0, t.err.join('\n'));
    assert.equal(calls.length, 13, 'every host tool made exactly one Hub request');
    for (const c of calls) {
      assert.equal(c.authorization, `Bearer ${SECRET_BEARER}`, `${c.method} ${c.pathname} must authenticate via HUMAN slot`);
    }
    for (const line of t.out) assert.ok(!line.includes(SECRET_BEARER), `bearer token leaked to stdout: ${line}`);
    for (const line of t.err) assert.ok(!line.includes(SECRET_BEARER), `bearer token leaked to stderr: ${line}`);

    const byId = (id: number): Frame => frames.find((f) => f.id === id)!;
    assert.equal(byId(4).result!.isError, true);
    assert.deepEqual(resultJson(byId(4)), { error: 'host_not_found', message: 'host agt_1 not found' });
    assert.equal(byId(5).result!.isError, true);
    assert.deepEqual(resultJson(byId(5)), { error: 'policy_ceiling_exceeded', message: 'crews exceed local host-policy.json ceiling' });
    assert.equal(byId(6).result!.isError, true);
    assert.deepEqual(resultJson(byId(6)), { error: 'revision_conflict', message: 'expected revision 1, got 2' });
    assert.equal(byId(7).result!.isError, true);
    assert.deepEqual(resultJson(byId(7)), { error: 'revision_conflict', message: 'shift revision mismatch' });
    assert.equal(byId(8).result!.isError, true);
    assert.deepEqual(resultJson(byId(8)), { error: 'forbidden', message: 'not authorized to rename host' });
    assert.equal(byId(10).result!.isError, true);
    assert.deepEqual(resultJson(byId(10)), { error: 'forbidden', message: 'admin required to grant host access' });
    assert.equal(byId(11).result!.isError, true);
    assert.deepEqual(resultJson(byId(11)), { error: 'grant_not_found', message: 'access grant not found' });
    assert.equal(byId(13).result!.isError, true);
    assert.deepEqual(resultJson(byId(13)), { error: 'invalid_preset', message: 'duplicate preset name' });
    assert.equal(byId(14).result!.isError, true);
    assert.deepEqual(resultJson(byId(14)), { error: 'preset_not_found', message: 'preset pre_1 not found' });
    assert.equal(byId(15).result!.isError, true);
    assert.deepEqual(resultJson(byId(15)), { error: 'preset_in_use', message: 'preset is referenced by active shifts' });
  }

  // Part 2: Missing human credential returns non-interactive loginHint with zero network requests across GET/POST/PATCH/DELETE.
  {
    const throwingFetch = (async () => {
      throw new Error('network must not be touched when human credential is missing');
    }) as typeof globalThis.fetch;
    const t = makeIo({ fetch: throwingFetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });

    const { code, frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
      INIT,
      call(3, 'list_hosts', {}),
      call(4, 'upsert_managed_shift', { agentId: 'agt_1', name: 's1', crews: ['eng'] }),
      call(5, 'set_host_alias', { agentId: 'agt_1', displayName: 'Mac' }),
      call(6, 'delete_shift_preset', { presetId: 'pre_1' }),
    ]);

    assert.equal(code, 0, t.err.join('\n'));
    assert.equal(t.openedUrls.length, 0, 'never opens a browser');
    for (const id of [3, 4, 5, 6]) {
      const frame = frames.find((f) => f.id === id)!;
      assert.equal(frame.result!.isError, true);
      assert.match(frame.result!.content![0]!.text, /owenloop login --hub http:\/\/127\.0\.0\.1:9/u);
    }
  }
});

test('mcp: collection submit validates member schema pre-reserve, reserves-signs-submits with 429 retry replay, and fails closed on missing key or 404', async () => {
  const collectionOrderJson = {
    text: '',
    workflow: 'wf1',
    run: 'run1',
    order: {
      run: 'run1',
      workflow: 'wf1',
      step: 'gather',
      key: '',
      defDigest: 'def-digest',
      inputs: ['seed'],
      outputs: ['items.sealed'],
      consumes: { seed: { q: 'hi' } },
      consumedFingerprint: { seed: 1 },
      owes: [
        {
          path: 'items.sealed',
          version: 2,
          judgmentRejects: 0,
          schemaRejects: 0,
          reasons: [],
          schemaAppliesTo: 'member',
          schema: {
            type: 'object',
            required: ['title'],
            properties: { title: { type: 'string' } },
          },
        },
      ],
    },
    lease: { claimed: true },
  };

  // 1. Pre-reserve schema refusal (0 reserve calls), done:false + done:true with 429 retry replay
  {
    const reserveBodies: Array<Record<string, unknown>> = [];
    const submitBodies: Array<Record<string, unknown>> = [];
    let legacySubmits = 0;
    let nextIdx = 0;
    const slotByKey = new Map<string, number>();
    let submit429Sent = false;
    const routes: Record<string, RouteHandler> = {
      'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
      'POST /api/get_order': () => ({ status: 200, json: collectionOrderJson }),
      'POST /api/collection/reserve-v1': (req) => {
        const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        reserveBodies.push(body);
        const key = String(body['idempotencyKey']);
        const existing = slotByKey.get(key);
        const index = existing ?? nextIdx++;
        slotByKey.set(key, index);
        return {
          status: 200,
          json: {
            ok: true,
            text: 'reserved',
            index,
            memberPath: `items[${index}]`,
            sealPath: 'items.sealed',
            sealVersion: 2,
            replayed: existing !== undefined,
          },
        };
      },
      'POST /api/submit/collection-v1': (req) => {
        const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
        submitBodies.push(body);
        if (!submit429Sent) {
          submit429Sent = true;
          return { status: 429, json: { error: 'rate_limited', message: 'slow down' }, headers: { 'retry-after': '0' } };
        }
        return {
          status: 200,
          json: {
            text: 'ok',
            outcome: 'green',
            closed: body['done'] !== false,
            conditionApplied: 'collection-reserve-v1',
            emittedPath: `items[${String(body['index'])}]`,
            ...(body['done'] !== false ? { sealedPath: 'items.sealed' } : {}),
            replayed: false,
          },
        };
      },
      'POST /api/submit': () => {
        legacySubmits += 1;
        return { status: 200, json: { text: 'legacy', outcome: 'green' } };
      },
    };
    const { fetch } = routedFetch(routes);
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
    seedHuman(t);
    const mcpIo = t.io as unknown as {
      principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
      sshProcess?: SshProcessAdapter;
      sleep?: (ms: number) => Promise<void>;
    };
    mcpIo.principalKeys = SIGNING_KEYS;
    mcpIo.sshProcess = fakeSshProcess();
    mcpIo.sleep = async () => {};

    const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
      INIT,
      call(3, 'submit', { workflow: 'wf1', run: 'run1', path: 'items.sealed', value: { bad: true }, done: false }),
      call(4, 'submit', { workflow: 'wf1', run: 'run1', path: 'items.sealed', value: { title: 'first' }, done: false }),
      call(5, 'submit', { workflow: 'wf1', run: 'run1', path: 'items.sealed', value: { title: 'second' }, done: true }),
    ]);

    const badFrame = frames.find((f) => f.id === 3)!;
    assert.equal(badFrame.result!.isError, true);
    assert.match(badFrame.result!.content![0]!.text, /submit schema validation failed/);
    assert.equal(reserveBodies.length, 2);
    assert.equal(legacySubmits, 0);

    // Call 4 retried once on HTTP 429 with identical idempotencyKey and signed proof bytes
    assert.equal(submitBodies.length, 3);
    const streamSubmits = submitBodies.filter((b) => b['done'] === false);
    const closeSubmits = submitBodies.filter((b) => b['done'] === true);
    assert.equal(streamSubmits.length, 2);
    assert.equal(closeSubmits.length, 1);
    assert.equal(streamSubmits[0]!['idempotencyKey'], streamSubmits[1]!['idempotencyKey']);
    assert.equal(streamSubmits[0]!['proof'], streamSubmits[1]!['proof']);
    assert.equal(streamSubmits[0]!['index'], streamSubmits[1]!['index']);
    assert.notEqual(streamSubmits[0]!['index'], closeSubmits[0]!['index']);

    const streamVerified = await dsseVerifySubmission(JSON.parse(String(streamSubmits[1]!['proof'])), {
      async verify() {
        return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
      },
    });
    const streamRecord = JSON.parse(streamVerified.payloadBytes.toString('utf8')) as {
      produced: Array<{ artifact: string; version: number }>;
    };
    assert.deepEqual(streamRecord.produced.map((p) => [p.artifact, p.version]), [
      [`items[${String(streamSubmits[0]!['index'])}]`, 1],
    ]);

    const closeVerified = await dsseVerifySubmission(JSON.parse(String(closeSubmits[0]!['proof'])), {
      async verify() {
        return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
      },
    });
    const closeRecord = JSON.parse(closeVerified.payloadBytes.toString('utf8')) as {
      produced: Array<{ artifact: string; version: number }>;
    };
    assert.deepEqual(closeRecord.produced.map((p) => [p.artifact, p.version]), [
      [`items[${String(closeSubmits[0]!['index'])}]`, 1],
      ['items.sealed', 2],
    ]);
  }

  // 2. Missing machine signing key fails closed (fetches get_order and refuses rather than falling back unsigned)
  {
    let legacySubmits = 0;
    const routes: Record<string, RouteHandler> = {
      'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
      'POST /api/get_order': () => ({ status: 200, json: collectionOrderJson }),
      'POST /api/collection/reserve-v1': () => ({
        status: 200,
        json: {
          ok: true,
          text: 'reserved',
          index: 0,
          memberPath: 'items[0]',
          sealPath: 'items.sealed',
          sealVersion: 2,
          replayed: false,
        },
      }),
      'POST /api/submit': () => {
        legacySubmits += 1;
        return { status: 200, json: { text: 'legacy', outcome: 'green' } };
      },
    };
    const { fetch } = routedFetch(routes);
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
    seedHuman(t);
    const mcpIo = t.io as unknown as {
      principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
    };
    mcpIo.principalKeys = {
      resolveRef: () => null,
      inspect: async () => ({ exists: false, source: undefined, backend: 'file', publicKey: undefined }),
      withSigningKey: async () => { throw new Error('must not sign'); },
    };

    const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
      INIT,
      call(3, 'submit', { workflow: 'wf1', run: 'run1', path: 'items.sealed', value: { title: 'first' } }),
    ]);
    assert.equal(frames[1]!.result!.isError, true);
    assert.match(frames[1]!.result!.content![0]!.text, /no machine signing key/);
    assert.equal(legacySubmits, 0);
  }

  // 3. HTTP 404 on /api/collection/reserve-v1 fails closed with zero /api/submit fallback
  {
    let legacySubmits = 0;
    const routes: Record<string, RouteHandler> = {
      'POST /api/stage_enrollment': () => ({ status: 404, json: {} }),
      'POST /api/get_order': () => ({ status: 200, json: collectionOrderJson }),
      'POST /api/collection/reserve-v1': () => ({ status: 404, json: { message: 'Not Found' } }),
      'POST /api/submit': () => {
        legacySubmits += 1;
        return { status: 200, json: { text: 'legacy', outcome: 'green' } };
      },
    };
    const { fetch } = routedFetch(routes);
    const t = makeIo({ fetch, env: { OWENLOOP_MCP_ENROLLMENT: '0' } });
    seedHuman(t);
    const mcpIo = t.io as unknown as {
      principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
      sshProcess?: SshProcessAdapter;
    };
    mcpIo.principalKeys = SIGNING_KEYS;
    mcpIo.sshProcess = fakeSshProcess();

    const { frames } = await driveMcp(t, ['mcp', '--hub', ORIGIN], [
      INIT,
      call(3, 'submit', { workflow: 'wf1', run: 'run1', path: 'items.sealed', value: { title: 'first' } }),
    ]);
    assert.equal(frames[1]!.result!.isError, true);
    assert.match(frames[1]!.result!.content![0]!.text, /HTTP 404/);
    assert.equal(legacySubmits, 0);
  }
});
