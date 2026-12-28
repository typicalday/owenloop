/**
 * `owenloop mcp` — the owenloop-cli-mcp stdio control-plane surface (O2).
 *
 * TWO-PLANE MODEL (identity-and-setup-model doc, §5/§6/§8, in the
 * owenloop-service repo): owenloop runs two distinct planes. The HUMAN control
 * plane is the everyday operator surface — starting runs, answering gates,
 * pushing defs — and it authenticates as the logged-in human. The AGENT plane
 * is what a Step Agent uses with its own `olp_` bearer. This module
 * serves the HUMAN plane to a local MCP host (Claude Code) over stdio: it reads
 * newline-delimited JSON-RPC 2.0 on stdin, translates each `tools/call` into one
 * authenticated HTTPS request to the hub's `/api/*` REST mirror, and writes the
 * JSON-RPC reply on stdout. It is spawned by hosts, never run by a human at a
 * prompt.
 *
 * The model doc's cardinal rule (§6): the MODEL must never see a live token.
 * Two consequences are load-bearing here:
 *   1. Every hub call reads the stored `human` credential fresh and refreshes it
 *      through O1's locked path (`ensureFreshOAuth`/`refreshOAuth` in
 *      `src/credentials.ts`); the bearer only ever rides the `Authorization`
 *      header, never a tool result. The server holds NO credential state between
 *      calls — its only state is the resolved origin and the fixed tool list.
 *   2. `create_agent` MINTS an `olp_` agent token and writes it straight to the
 *      local store (`storeCredential`, slot `agent:<name>`, caller-chosen scopes,
 *      default `['work']`);
 *      the token is NEVER returned in a tool result, printed, or logged. The
 *      mint response body carries the plaintext in TWO fields (`data.token` AND
 *      the human `text` "Store this secret now…"), so the handler builds its
 *      result object FROM SCRATCH (`{name, crews, stored:true}`) and never
 *      passes any field of the raw body outbound.
 *
 * The transport core is in `./server.ts` (a copy of owenloop's; see its header).
 * Everything owenloop-specific — origin resolution, the authenticated hub
 * client, the tool registrations, the enrollment capability gate, and the
 * command body — lives here.
 */

import { packageVersion } from '../package-version.ts';
import { CliError } from '../util.ts';
import {
  DSSE_SSH_NAMESPACE,
  PrincipalKeyManager,
  buildSubmissionRecord,
  createSshSigner,
  signSubmission,
} from '../crypto/index.ts';
import {
  authHeader,
  ensureFreshOAuth,
  hubFetch,
  refreshOAuth,
  storeCredential,
} from '../credentials.ts';
import type { CredentialIO } from '../credentials.ts';
import {
  DEFAULT_HUB,
  KeychainAccessError,
  listStoredHubOrigins,
  normalizeOrigin,
  readStoredCredential,
  resolveEndpoint,
} from '../hub.ts';
import { sealStem } from '../paths.ts';
import { summarizeIssues, validateValue } from '../schema.ts';
import type { JsonSchema } from '../types.ts';
import type { OrderPacket } from '../../packages/work/src/hub/types.ts';
import {
  buildCollectionSubmitProof,
  collectionIdempotencyKey,
  collectionOwe,
  type CollectionSlot,
} from '../../packages/work/src/submit-proof.ts';
import type { Credential, CredentialSlotSelector } from '../hub.ts';
import type { Order } from '../types.ts';
import type { SshProcessAdapter } from '../crypto/ssh.ts';
import { globalConfigPath, readGlobalConfig } from '../global-config.ts';
import { computeRateLimitBackoffMs, parseRetryAfterHeaderMs } from '../rate-limit-backoff.ts';
import { createMcpServer, pumpStdin, textResult } from './server.ts';
import type { LineStream, ToolRegistration, ToolResult } from './server.ts';

/**
 * The IO surface `runMcpCommand` needs — a strict subset of the CLI's `CliIO`,
 * which structurally satisfies it, so `dispatchMcp` passes its `io` unchanged.
 * `stdinStream` is the injectable transport (tests feed a `PassThrough`; the
 * command falls back to `process.stdin`).
 */
export interface McpIo extends CredentialIO {
  /** The session's working directory — the repo the MCP host was launched in. */
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  stdinStream?: LineStream;
  /**
   * Local command runner, used only to read the git `origin` remote for the
   * `start_run` scope default. Without it the default cannot be resolved.
  */
  runCommand?: (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
  principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
  /** Injectable ssh-keygen seam for hermetic submit-proof tests. */
  sshProcess?: SshProcessAdapter;
  /** Injectable sleep seam for rate-limit retry tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable random seam in [0, 1) for rate-limit jitter tests. */
  random?: () => number;
}

/** The resolved server context handed to every tool handler. */
interface McpDeps {
  io: McpIo;
  origin: string;
  /** Repo-name scope default for `start_run`, resolved once at startup. */
  repoScope?: string;
}

/** The human control plane authenticates as the human slot, always. */
const HUMAN: CredentialSlotSelector = { principal: 'human' };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// ---- origin resolution ------------------------------------------------------

/**
 * Resolve the hub origin this server binds to, precedence:
 *   1. `--hub <origin>` flag,
 *   2. `OWENLOOP_HUB` env,
 *   3. `~/.owenloop/config.json` (written by `owenloop login`; see
 *      `src/global-config.ts`'s header for why this is a separate file from
 *      the execution plane's `settings.json`),
 *   4. if the FILE credential backend holds exactly ONE hub with a valid
 *      `human` slot, use it (back-compat for a login that predates rung 3),
 *   5. else `DEFAULT_HUB` (`src/hub.ts`) — the production hub.
 *
 * Rungs 1–2 normalize the origin (a malformed value throws a `CliError` → the
 * command's exit-1 path via `mainAsync`'s catch, matching every other
 * command). Rung 3 reads `home` from `io.env.HOME`/`io.env.USERPROFILE` (the
 * first non-blank of the two, mirroring `src/cli.ts`'s `workflowHome`) — but
 * unlike `workflowHome`, an absent home does NOT throw here: it just means
 * this rung has nothing to offer, same as a missing or malformed config file
 * (`readGlobalConfig` never throws; see its doc comment in
 * `src/global-config.ts`). Rung 4 is file-backend-only because only the file
 * backend can enumerate (`listStoredHubOrigins`); `null` (cannot enumerate —
 * keychain/external), `[]` (nothing stored), and length>1 (ambiguous) are ALL
 * just "this rung has nothing to offer" and fall through to rung 5 — none of
 * them is an error here.
 *
 * This function used to stop at what is now rung 4 and exit 2 instead of
 * falling through, with a comment reading: "DELIBERATELY there is NO silent
 * production fallback (the CLI's `resolveHub` `DEFAULT_HUB` rung): a
 * control-plane server must never bind to a hub the operator did not name."
 * Two things were wrong with that rule:
 *   1. `resolveHub` (`src/cli.ts:2667-2674`) — used by `login` (`:2869`),
 *      `logout` (`:3173`), and `connect` (`:3193`) — ALREADY falls back to
 *      `DEFAULT_HUB`. `capability` and `crew` use `resolveAgentHub` instead;
 *      that resolver has no `DEFAULT_HUB` rung and still exits 2. The `login`
 *      command that CREATES credentials defaults to production while MCP's
 *      startup origin resolution exited 2 before it could reach any read or
 *      write tool. That asymmetry was the real inconsistency.
 *   2. The no-fallback rule bought no safety. With no credential for the
 *      resolved origin, the server fails at the FIRST TOOL CALL with
 *      `loginHint` (below): "not logged in to <origin> — run `owenloop login
 *      --hub <origin>` in a terminal, then retry". That is a strictly better
 *      failure than dying before `initialize` — the host shows an actionable
 *      tool error instead of a dead server.
 */
export function resolveMcpOrigin(io: McpIo, hubFlag: string | undefined): string {
  const explicit = hubFlag ?? io.env.OWENLOOP_HUB;
  if (explicit !== undefined && explicit.trim() !== '') {
    try {
      return normalizeOrigin(explicit);
    } catch (e) {
      throw new CliError((e as Error).message);
    }
  }
  const home = [io.env.HOME, io.env.USERPROFILE].find((value) => value !== undefined && value.trim() !== '');
  if (home !== undefined) {
    const config = readGlobalConfig(globalConfigPath(home));
    if (config !== null) return config.hub;
  }
  const origins = listStoredHubOrigins(io.env, io.keychain);
  if (origins !== null && origins.length === 1) {
    return origins[0]!;
  }
  return DEFAULT_HUB;
}

/** Repo-name charset — kept local so this module does not depend on the installer. */
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * The default `scope` for a run started from inside a repo session: the repo
 * name, taken from the `origin` remote's URL (last path segment, trailing
 * `.git` removed). Worktree-stable by construction — every checkout of one repo
 * reports the same remote, whereas the directory name differs per worktree.
 *
 * Returns `undefined` — meaning "send no scope at all" — for every failure:
 * no runner seam, not a git repo, no `origin` remote, empty or unparseable URL,
 * or a segment outside the legal charset. Never guesses a label.
 */
export function resolveRepoScope(io: McpIo): string | undefined {
  if (io.runCommand === undefined) return undefined;
  const r = io.runCommand('git', ['-C', io.cwd, 'remote', 'get-url', 'origin']);
  if (r.status !== 0) return undefined;
  const url = r.stdout.trim().replace(/\/+$/, '');
  if (url === '') return undefined;
  const segment = (url.split(/[/:]/).pop() ?? '').replace(/\.git$/, '');
  return REPO_SEGMENT_RE.test(segment) ? segment : undefined;
}

// ---- the authenticated hub client -------------------------------------------

/** The non-interactive "you are not authenticated" instruction (Decision 8). */
function loginHint(origin: string): string {
  return `not logged in to ${origin} — run \`owenloop login --hub ${origin}\` in a terminal, then retry`;
}

/**
 * Format an authentication or credential-store error for an MCP tool result.
 * `KeychainAccessError` already carries its own complete, secret-free guidance
 * (for example, when a host sandbox blocks macOS Keychain), so we never append
 * the contradictory "not logged in" hint.
 */
function authErrorMessage(origin: string, error: unknown): string {
  if (error instanceof KeychainAccessError) return error.message;
  return `${(error as Error).message}\n${loginHint(origin)}`;
}

interface HubCall {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  /** A pre-built query string beginning with `?`, or omitted. */
  query?: string;
  /** Extra request headers for an endpoint with a protocol-specific session. */
  headers?: Record<string, string>;
  /** Select this JSON-RPC response from a Streamable HTTP SSE reply. */
  jsonRpcResponseId?: string | number;
}

interface HubCallResult {
  status: number;
  json: unknown;
  /** Session id issued by a Streamable HTTP MCP initialization, if any. */
  mcpSessionId?: string;
  /** True when the call could not authenticate (missing/expired/rejected credential). */
  authFailed?: boolean;
  /** The tool-facing message for an `authFailed` result — always names the fix. */
  authMessage?: string;
}

/**
 * Make ONE authenticated hub call for the current `tools/call`, mirroring the
 * CLI's `authedGet` refresh-and-retry discipline (cli.ts):
 *   1. read the `human` slot fresh (picks up a `login` performed while the
 *      server runs) — missing → `authFailed`;
 *   2. `ensureFreshOAuth` (persist=true → O1's locked, double-checked refresh) —
 *      a `CliError` → `authFailed` with its message + the login hint;
 *   3. the HTTP call with `Authorization: authHeader(cred)`;
 *   4. on a 401 with an oauth credential, exactly ONE `refreshOAuth` + one
 *      retry; a final 401 → `authFailed`.
 * The response body is parsed leniently (a parse failure yields `{}`, status
 * preserved), including Streamable HTTP's JSON and SSE response forms. The
 * bearer never leaves the `Authorization` header.
 */
function parseSseMessages(body: string): unknown[] {
  const messages: unknown[] = [];
  let data: string[] = [];
  const dispatch = (): void => {
    if (data.length === 0) return;
    const payload = data.join('\n');
    data = [];
    if (payload === '[DONE]') return;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // A malformed event is not a valid MCP response. Keep looking in case a
      // later event carries the request's response, then fail closed if not.
    }
  };
  for (const rawLine of body.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatch();
      continue;
    }
    if (!line.startsWith('data:')) continue;
    const value = line.slice('data:'.length);
    data.push(value.startsWith(' ') ? value.slice(1) : value);
  }
  dispatch();
  return messages;
}

async function parseHubResponse(res: Response, jsonRpcResponseId?: string | number): Promise<unknown> {
  const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('text/event-stream')) return res.json();
  const messages = parseSseMessages(await res.text());
  if (jsonRpcResponseId !== undefined) {
    return messages.find((message) => isObject(message) && message['id'] === jsonRpcResponseId) ?? {};
  }
  return messages.at(-1) ?? {};
}

async function callHub(deps: McpDeps, req: HubCall): Promise<HubCallResult> {
  const { io, origin } = deps;

  let cred: Credential | null;
  try {
    cred = readStoredCredential(origin, { principal: 'human', env: io.env, keychain: io.keychain });
  } catch (e) {
    // Keychain sandbox/backend failures or external-command failures are auth failures.
    return { status: 0, json: undefined, authFailed: true, authMessage: authErrorMessage(origin, e) };
  }
  if (cred === null) {
    return { status: 0, json: undefined, authFailed: true, authMessage: loginHint(origin) };
  }

  let current: Credential;
  try {
    current = await ensureFreshOAuth(io, origin, HUMAN, cred);
  } catch (e) {
    return { status: 0, json: undefined, authFailed: true, authMessage: authErrorMessage(origin, e) };
  }

  const fetchOnce = async (c: Credential): Promise<Response> => {
    const headers: Record<string, string> = {
      Authorization: authHeader(c),
      Accept: 'application/json',
      ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(req.headers ?? {}),
    };
    return hubFetch(io, resolveEndpoint(origin, req.path + (req.query ?? '')), {
      method: req.method,
      headers,
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
    });
  };

  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const MCP_RATE_LIMIT_MAX_RETRIES = 3;
  const MCP_RATE_LIMIT_MAX_WAIT_MS = 15_000;

  let res = await fetchOnce(current);
  if (res.status === 401 && current.kind === 'oauth') {
    try {
      current = await refreshOAuth(io, origin, HUMAN, current as Extract<Credential, { kind: 'oauth' }>);
    } catch (e) {
      return { status: 401, json: undefined, authFailed: true, authMessage: authErrorMessage(origin, e) };
    }
    res = await fetchOnce(current);
  }
  for (let attempt = 1; res.status === 429 && attempt <= MCP_RATE_LIMIT_MAX_RETRIES; attempt += 1) {
    const retryAfterMs = parseRetryAfterHeaderMs(res.headers.get('retry-after'));
    if (retryAfterMs !== undefined && retryAfterMs > MCP_RATE_LIMIT_MAX_WAIT_MS) break;
    const delayMs = computeRateLimitBackoffMs({
      attempt,
      baseMs: 500,
      maxMs: 4_000,
      retryAfterMs,
      maxJitterMs: 1_000,
      random: io.random,
    });
    if (delayMs > MCP_RATE_LIMIT_MAX_WAIT_MS) break;
    if (delayMs > 0) await sleep(delayMs);
    res = await fetchOnce(current);
  }
  if (res.status === 401) {
    return { status: 401, json: undefined, authFailed: true, authMessage: loginHint(origin) };
  }

  let json: unknown;
  try {
    json = await parseHubResponse(res, req.jsonRpcResponseId);
  } catch {
    json = {};
  }
  return { status: res.status, json, mcpSessionId: res.headers.get('mcp-session-id') ?? undefined };
}

/** Whether an HTTP status is a 2xx success. */
const isOk = (status: number): boolean => status >= 200 && status < 300;

/**
 * The MCP tool result for a baseline REST passthrough: 2xx → the body as one
 * text block; non-2xx → an `isError` result carrying the body's `message` when
 * it parses as `{error, message}`, else `HTTP <status>`.
 */
function toolResultFromRest(r: HubCallResult): ToolResult {
  if (isOk(r.status)) return textResult(r.json);
  let error = `http_${r.status}`;
  let message = `HTTP ${r.status}`;
  if (isObject(r.json)) {
    if (typeof r.json['error'] === 'string') error = r.json['error'];
    if (typeof r.json['message'] === 'string') message = r.json['message'];
  }
  return textResult({ error, message }, true);
}

/** An `isError` result whose single text block is `text` verbatim (not JSON). */
function errorText(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * Attest the *remote* hub's ephemeral workflow contract before forwarding an
 * `ephemeral:true` create. The local proxy always advertises its newest schema,
 * so neither its tools/list response nor a successful inclusive REST listing
 * can establish that an older selected hub honors these fields. This follows
 * the Streamable HTTP lifecycle with authenticated, non-mutating requests:
 * initialize, notifications/initialized, then tools/list. The negotiated
 * protocol version and any returned session id ride every later request.
 */
async function attestRemoteEphemeralWorkflowSupport(deps: McpDeps): Promise<string | undefined> {
  const noCreate = '; no create request was sent';
  const jsonRpcError = (stage: string, response: unknown): string | undefined => {
    const error = isObject(response) ? response['error'] : undefined;
    if (error === undefined) return undefined;
    return `ephemeral workflow preflight remote MCP ${stage} returned JSON-RPC error ${JSON.stringify(error)}${noCreate}`;
  };
  const initialize = await callHub(deps, {
    method: 'POST',
    path: '/mcp',
    headers: { Accept: 'application/json, text/event-stream' },
    jsonRpcResponseId: 'owenloop-ephemeral-preflight-initialize',
    body: {
      jsonrpc: '2.0',
      id: 'owenloop-ephemeral-preflight-initialize',
      method: 'initialize',
      params: {
	protocolVersion: '2025-06-18',
	capabilities: {},
	clientInfo: { name: 'owenloop-cli-mcp', version: packageVersion() },
      },
    },
  });
  if (initialize.authFailed) return initialize.authMessage ?? loginHint(deps.origin);
  const initializeError = jsonRpcError('initialize', initialize.json);
  if (initializeError !== undefined) return initializeError;
  if (!isOk(initialize.status)) {
    return `ephemeral workflow preflight could not initialize remote MCP at ${deps.origin} (HTTP ${initialize.status}); no create request was sent`;
  }
  const initializeResult = isObject(initialize.json) ? initialize.json['result'] : undefined;
  const protocolVersion = isObject(initializeResult) ? initializeResult['protocolVersion'] : undefined;
  if (typeof protocolVersion !== 'string' || protocolVersion === '') {
    return `ephemeral workflow preflight received no negotiated remote MCP protocol version from ${deps.origin}${noCreate}`;
  }
  const subsequentHeaders = {
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': protocolVersion,
    ...(initialize.mcpSessionId === undefined ? {} : { 'Mcp-Session-Id': initialize.mcpSessionId }),
  };

  const initialized = await callHub(deps, {
    method: 'POST',
    path: '/mcp',
    headers: subsequentHeaders,
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  if (initialized.authFailed) return initialized.authMessage ?? loginHint(deps.origin);
  const initializedError = jsonRpcError('initialized notification', initialized.json);
  if (initializedError !== undefined) return initializedError;
  if (!isOk(initialized.status)) {
    return `ephemeral workflow preflight could not send remote MCP initialized notification to ${deps.origin} (HTTP ${initialized.status})${noCreate}`;
  }

  const listed = await callHub(deps, {
    method: 'POST',
    path: '/mcp',
    headers: subsequentHeaders,
    jsonRpcResponseId: 'owenloop-ephemeral-preflight-tools-list',
    body: {
      jsonrpc: '2.0',
      id: 'owenloop-ephemeral-preflight-tools-list',
      method: 'tools/list',
      params: {},
    },
  });
  if (listed.authFailed) return listed.authMessage ?? loginHint(deps.origin);
  const listedError = jsonRpcError('tools/list', listed.json);
  if (listedError !== undefined) return listedError;
  if (!isOk(listed.status)) {
    return `ephemeral workflow preflight could not list remote MCP tools at ${deps.origin} (HTTP ${listed.status}); no create request was sent`;
  }

  const response = isObject(listed.json) ? listed.json['result'] : undefined;
  const tools = isObject(response) && Array.isArray(response['tools']) ? response['tools'] : undefined;
  if (tools === undefined) {
    return `ephemeral workflow preflight received no remote MCP tools/list result from ${deps.origin}; no create request was sent`;
  }

  const findTool = (name: string): Record<string, unknown> | undefined =>
    tools.find((tool): tool is Record<string, unknown> => isObject(tool) && tool['name'] === name);
  const supportsBoolean = (tool: Record<string, unknown> | undefined, field: string): boolean => {
    const schema = tool?.['inputSchema'];
    const properties = isObject(schema) ? schema['properties'] : undefined;
    const property = isObject(properties) ? properties[field] : undefined;
    return isObject(property) && property['type'] === 'boolean';
  };

  const missing = [
    !supportsBoolean(findTool('create_workflow'), 'ephemeral') ? 'create_workflow.ephemeral' : undefined,
    !supportsBoolean(findTool('list_workflows'), 'include_ephemeral') ? 'list_workflows.include_ephemeral' : undefined,
    findTool('delete_workflow') === undefined ? 'delete_workflow' : undefined,
  ].filter((item): item is string => item !== undefined);
  if (missing.length > 0) {
    return `ephemeral workflow preflight found that remote MCP at ${deps.origin} lacks ${missing.join(', ')}; no create request was sent`;
  }
  return undefined;
}

// ---- tool table -------------------------------------------------------------

/** JSON-Schema fragment for a `{kind:'session'|'exec', id}` holder tag. */
const HOLDER_SCHEMA = {
  type: 'object',
  properties: { kind: { type: 'string', enum: ['session', 'exec'] }, id: { type: 'string' } },
  required: ['kind', 'id'],
  additionalProperties: false,
} as const;

/** JSON-Schema fragment requiring a non-empty, non-whitespace string. */
const NON_EMPTY_STRING_SCHEMA = {
  type: 'string',
  minLength: 1,
  pattern: '\\S',
} as const;

/** JSON-Schema fragment for managed shift desired states (`DesiredShiftState`). */
const DESIRED_STATE_SCHEMA = {
  type: 'string',
  enum: ['running', 'draining', 'stopped'],
} as const;

/** JSON-Schema fragment for one roster candidate (`{ harness, model, effort }`). */
const ROSTER_CANDIDATE_SCHEMA = {
  type: 'object',
  properties: {
    harness: NON_EMPTY_STRING_SCHEMA,
    model: NON_EMPTY_STRING_SCHEMA,
    effort: NON_EMPTY_STRING_SCHEMA,
  },
  required: ['harness', 'model', 'effort'],
  additionalProperties: false,
} as const;

/** JSON-Schema fragment mapping capability names to ordered roster candidate lists. */
const ROSTER_OVERRIDES_SCHEMA = {
  type: 'object',
  additionalProperties: {
    type: 'array',
    items: ROSTER_CANDIDATE_SCHEMA,
  },
} as const;

/**
 * Thrown by a passthrough request builder when a runtime argument guard fails
 * before `callHub` (e.g., dot-segment traversal `'.'`/`'..'` that `encodeURIComponent`
 * leaves unencoded). Caught by `passthrough` and returned as a clean `isError` result
 * with zero Hub requests and no uncaught exception noise on stderr.
 */
class InvalidToolInputError extends Error {}

/**
 * Defense-in-depth URL path segment validator and percent-encoder.
 * Rejects empty/whitespace values and literal `.` / `..` segments before
 * `resolveEndpoint` (`new URL`), because `encodeURIComponent('..') === '..'`
 * would otherwise normalize upward out of the target REST resource.
 */
function encodePathSegment(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new InvalidToolInputError(`invalid ${field} — expected a non-empty string`);
  }
  if (raw === '.' || raw === '..') {
    throw new InvalidToolInputError(`invalid ${field} — path traversal segments '.' and '..' are not allowed`);
  }
  return encodeURIComponent(raw);
}

/**
 * Defense-in-depth URL query parameter validator and percent-encoder.
 * Rejects empty/whitespace values and percent-encodes reserved delimiters
 * (`&`, `=`, `#`, `?`, `/`, etc.) so a single argument cannot inject parameters.
 */
function encodeQueryParam(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new InvalidToolInputError(`invalid ${field} — expected a non-empty string`);
  }
  return encodeURIComponent(raw);
}

/** Build a baseline passthrough handler from a request-builder. */
function passthrough(deps: McpDeps, build: (args: Record<string, unknown>) => HubCall): ToolRegistration['handler'] {
  return async (args) => {
    let req: HubCall;
    try {
      req = build(args);
    } catch (e) {
      if (e instanceof InvalidToolInputError) return errorText(e.message);
      throw e;
    }
    const r = await callHub(deps, req);
    if (r.authFailed) return errorText(r.authMessage ?? loginHint(deps.origin));
    return toolResultFromRest(r);
  };
}

let warnedMcpUnsigned = false;

/** Sign the baseline MCP submit when a claimed order can be resolved locally. */
async function signMcpSubmit(deps: McpDeps, args: Record<string, unknown>): Promise<string | undefined> {
  const workflow = args['workflow'];
  const run = args['run'];
  const path = args['path'];
  if (typeof workflow !== 'string' || typeof run !== 'string' || typeof path !== 'string' || !('value' in args)) {
    return undefined;
  }

  let keys: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
  try {
    keys = deps.io.principalKeys ?? new PrincipalKeyManager({ env: deps.io.env });
  } catch (e) {
    warnMcpUnsigned(deps, `machine signing is unavailable (${(e as Error).message}); submitting without a proof`);
    return undefined;
  }

  const ref = keys.resolveRef(deps.origin, 'machine');
  if (ref === null) {
    warnMcpUnsigned(deps, `no machine signing key for ${deps.origin}; submitting without a proof`);
    return undefined;
  }
  const inspected = await keys.inspect(ref);
  if (!inspected.exists || inspected.publicKey === undefined) {
    warnMcpUnsigned(deps, `machine signing key for ${deps.origin} is unavailable; submitting without a proof`);
    return undefined;
  }

  const orderResponse = await callHub(deps, {
    method: 'POST',
    path: '/api/get_order',
    body: { workflow, run },
  });
  if (!isOk(orderResponse.status) || !isObject(orderResponse.json) || !isObject(orderResponse.json['order'])) {
    warnMcpUnsigned(deps, `order metadata for ${workflow}/${run} was unavailable; submitting without a proof`);
    return undefined;
  }

  const order = orderResponse.json['order'] as unknown as Order;
  const version = outputVersion(order, path);
  if (version === undefined) {
    warnMcpUnsigned(deps, `order ${workflow}/${run} omitted authoritative version metadata for output '${path}'; submitting without a proof`);
    return undefined;
  }
  const consumedFingerprint = submissionFingerprint(order, deps);
  if (consumedFingerprint === undefined) return undefined;

  const record = buildSubmissionRecord({
    run: order.run,
    workflow: order.workflow,
    defDigest: order.defDigest,
    step: order.step,
    key: order.key,
    ...(order.index !== undefined ? { index: order.index } : {}),
    produced: [{ artifact: path, version, value: args['value'] }],
    consumedFingerprint,
    producerKeyId: inspected.publicKey.keyid,
    timestamp: Date.now(),
  });

  return keys.withSigningKey(ref, async (keyPath) => {
    const signer = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: keyPath,
      ...(deps.io.sshProcess !== undefined ? { process: deps.io.sshProcess } : {}),
    });
    return signSubmission(record, signer);
  });
}

function submissionFingerprint(order: Order, deps: McpDeps): NonNullable<Order['consumedFingerprint']> | undefined {
  if (order.consumedFingerprint !== undefined) return order.consumedFingerprint;
  if (order.inputs.length > 0 || Object.keys(order.consumes).length > 0) {
    warnMcpUnsigned(deps, `order ${order.workflow}/${order.run} omitted its consumed fingerprint; submitting without a proof`);
    return undefined;
  }
  return {};
}

/**
 * Resolve a signed submit version from authoritative immutable metadata only.
 * Judge claims name the already-submitted version in their fingerprint; the
 * judge-approve commit does not increment it. Producer claims name
 * `owes[].version`, the target the engine issued for this owed output inside
 * the claim transaction — the version the next successful commit lands, and
 * the version the consumer checks the proof against. It is re-read off the
 * order on every submit and never cached, because a reject that re-arms an
 * open claim re-stamps it. See `outputVersionForSubmission` in
 * packages/work/src/submit-proof.ts for the retry-safety argument; this is the
 * same rule on the local MCP path.
 */
function outputVersion(order: Order, path: string): number | undefined {
  if (order.judge === path) return order.consumedFingerprint?.[path];
  const target = order.owes.find((owed) => owed.path === path)?.version;
  // Only a positive integer is a target this protocol issued; see
  // outputVersionForSubmission for why 0 submits unsigned instead.
  return typeof target === 'number' && Number.isInteger(target) && target > 0 ? target : undefined;
}

function warnMcpUnsigned(deps: McpDeps, reason: string): void {
  if (warnedMcpUnsigned) return;
  warnedMcpUnsigned = true;
  deps.io.err(`owenloop mcp: ${reason}`);
}

/**
 * The baseline tools — names, descriptions, and schemas mirror the hub's own
 * HTTP-MCP toolset (owenloop-service `apps/hub-edge/src/mcp/tools.ts`); each maps
 * to an H3 `/api/*` REST mirror. Descriptions say "Scoped Identity" for the identity
 * (wire names keep `agent`), never "tool" (model-doc §0/§10).
 *
 * This is not the server's whole tool list. `runMcpCommand` assembles the full
 * set: these tools, plus `createAgentTool`, plus the four crew tools from
 * `buildCrewTools`, plus the thirteen managed host / shift / alias / access /
 * preset tools from `buildHostTools` (below — deliberately NOT folded in here,
 * since they do not mirror the hub's own MCP toolset), plus the
 * conditionally-registered `stageEnrollmentTool`.
 */
function buildBaselineTools(deps: McpDeps): ToolRegistration[] {
  const commandWhatsNext = async (args: Record<string, unknown>) => {
    const result = await callHub(deps, { method: 'POST', path: '/api/command_lane/v1/whats_next',
      body: { serve_capabilities: [], ...args, serve_commands: true } });
    if (result.authFailed) return errorText(result.authMessage ?? loginHint(deps.origin));
    if (isOk(result.status) && (!isObject(result.json) || result.json['command_lane'] !== 'grant-v1'
      || (result.json['orders'] !== undefined && (!Array.isArray(result.json['orders'])
	|| result.json['orders'].some(order => !isObject(order) || order['worker'] !== 'command'))))) {
      return errorText('Hub did not acknowledge a command-only grant lane; no work may be dispatched');
    }
    return toolResultFromRest(result);
  };
  const ordinaryWhatsNext = passthrough(deps, args => ({
    method: 'POST',
    path: '/api/whats_next',
    body:
      args['workflow'] === undefined && args['serve_capabilities'] === undefined
        ? { serve_capabilities: [], ...args }
        : args,
  }));
  return [
    {
      name: 'whats_next',
      description:
		'The chief-of-staff follow-up, tick, and inbox operation: relay returned work or status to the human and let crews execute it rather than treating orders as inline scratchpad work. With workflow: ticks it and returns the next work order(s), or a status summary if none. Without workflow: the inbox of started instances. Serves only YOUR OWN runs by default. Pass serve_crews to partition your own runs further (intersects with each step\'s capabilities; absent or [] = no capability filter). serve_crews is ignored in inbox mode (no workflow).',
      inputSchema: {
        type: 'object',
	properties: {
	  workflow: { type: 'string' },
	  serve_crews: { type: 'array', items: { type: 'string' } },
	  serve_capabilities: {
	    type: 'array',
	    items: { type: 'string' },
	    description:
	      'Raw capability keys this caller serves (bare names and exact compounds). ' +
	      'Shifts derive them from their effective rosters; other callers normally omit them.',
	  },
          serve_commands: { type: 'boolean', description: 'Poll only explicitly granted command steps; grants no agent work or host access.' },
	},
        additionalProperties: false,
      },
      handler: (a, ctx) => a['serve_commands'] === true
	? commandWhatsNext(a)
	: ordinaryWhatsNext(a, ctx),
    },
    {
      name: 'whats_next_commands_v1',
      description: 'List command work or claim a command through the versioned grant lane. An older Hub refuses without claiming ordinary work.',
      inputSchema: {
	type: 'object',
	properties: {
	  workflow: { type: 'string' },
	  serve_crews: { type: 'array', items: { type: 'string' } },
	  serve_capabilities: { type: 'array', items: { type: 'string' } },
	},
	additionalProperties: false,
      },
      handler: commandWhatsNext,
    },
    {
      name: 'grant_command_lane',
      description: 'Admin-only. Grant an active principal one pinned command step in one live workflow until expiresAt. Grants no agent work, host access or credentials. Cancellation cleanup needs a separate grant after cancellation starts.',
      inputSchema: { type: 'object', properties: {
        principalKind: { type: 'string', enum: ['member', 'agent'] }, principalId: { type: 'string' },
        workflow: { type: 'string' }, step: { type: 'string' }, expiresAt: { type: 'integer', minimum: 0 },
      }, required: ['principalKind', 'principalId', 'workflow', 'step', 'expiresAt'], additionalProperties: false },
      handler: passthrough(deps, a => ({ method: 'POST', path: '/api/grant_command_lane', body: a })),
    },
    {
      name: 'revoke_command_lane', description: 'Admin-only. Immediately revoke a command grant, including its held claims. A replacement cannot revive an old claim.',
      inputSchema: { type: 'object', properties: { grantId: { type: 'string' } }, required: ['grantId'], additionalProperties: false },
      handler: passthrough(deps, a => ({ method: 'POST', path: '/api/revoke_command_lane', body: a })),
    },
    {
      name: 'pending_gates',
      description:
		'Find workflow gates currently waiting on a person. A gate is an owed workflow input that no worker can supply; call this after starting or attending runs, or whenever the human asks what decisions or values need attention. Pass serve_crews to narrow the result to those crews.',
      inputSchema: {
		type: 'object',
		properties: { serve_crews: { type: 'array', items: { type: 'string' } } },
		additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/pending_gates', body: a })),
    },
    {
      name: 'submit',
      description:
		'A crew member or held-order holder returns an owed output here; a chief of staff must not use it to fabricate inline step progress. On schema rejection the run stays open — fix the value and submit again with the same run.',
      inputSchema: {
        type: 'object',
        properties: {
          workflow: { type: 'string' },
          run: { type: 'string' },
          path: { type: 'string' },
          value: { type: 'object', additionalProperties: true },
          done: { type: 'boolean' },
        },
        required: ['workflow', 'run', 'path', 'value'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const workflow = args['workflow'];
        const run = args['run'];
        const path = args['path'];
        const done = args['done'];
        const stem = typeof path === 'string' ? sealStem(path) : null;
        if (stem !== null && stem !== '' && typeof workflow === 'string' && typeof run === 'string' && 'value' in args) {
          const orderRes = await callHub(deps, {
            method: 'POST',
            path: '/api/get_order',
            body: { workflow, run },
          });
          if (orderRes.authFailed) return errorText(orderRes.authMessage ?? loginHint(deps.origin));
          if (!isOk(orderRes.status)) return toolResultFromRest(orderRes);
          if (!isObject(orderRes.json) || !isObject(orderRes.json['order'])) {
            return errorText(`collection submit refused: order metadata for ${workflow}/${run} was unavailable`);
          }
          const order = orderRes.json['order'] as unknown as OrderPacket;
          const owed = collectionOwe(order, path as string);
          if (owed !== undefined) {
            if (
              owed.schema !== undefined
              && owed.schemaAppliesTo === 'member'
              && (typeof owed.schema === 'boolean' || (typeof owed.schema === 'object' && owed.schema !== null && !Array.isArray(owed.schema)))
            ) {
              const check = validateValue(owed.schema as JsonSchema, args['value']);
              if (!check.valid) {
                return errorText(`submit schema validation failed for "${path as string}": ${summarizeIssues(check.issues)}`);
              }
            }

            const doneFlag = typeof done === 'boolean' ? done : undefined;
            const idempotencyKey = collectionIdempotencyKey({
              workflow: order.workflow,
              run: order.run,
              path: path as string,
              value: args['value'],
              ...(doneFlag !== undefined ? { done: doneFlag } : {}),
            });
            const reserveRes = await callHub(deps, {
              method: 'POST',
              path: '/api/collection/reserve-v1',
              body: { workflow, run, path, idempotencyKey },
            });
            if (reserveRes.authFailed) return errorText(reserveRes.authMessage ?? loginHint(deps.origin));
            if (reserveRes.status === 404) {
              return errorText(
                `collection reserve-v1 is unavailable on this Hub (HTTP 404); refusing unsigned collection submit for "${path as string}"`,
              );
            }
            if (!isOk(reserveRes.status)) return toolResultFromRest(reserveRes);
            if (
              !isObject(reserveRes.json)
              || reserveRes.json['ok'] !== true
              || typeof reserveRes.json['index'] !== 'number'
              || typeof reserveRes.json['memberPath'] !== 'string'
              || typeof reserveRes.json['sealPath'] !== 'string'
              || typeof reserveRes.json['sealVersion'] !== 'number'
            ) {
              return errorText(`collection submit refused: Hub returned malformed reservation for "${path as string}"`);
            }

            const slot: CollectionSlot = {
              index: reserveRes.json['index'],
              memberPath: reserveRes.json['memberPath'],
              sealPath: reserveRes.json['sealPath'],
              sealVersion: reserveRes.json['sealVersion'],
            };
            let proof: string;
            try {
              proof = await buildCollectionSubmitProof({
                origin: deps.origin,
                order,
                path: path as string,
                value: args['value'],
                ...(doneFlag !== undefined ? { done: doneFlag } : {}),
                slot,
                now: () => Date.now(),
                ...(deps.io.principalKeys !== undefined ? { principalKeys: deps.io.principalKeys } : {}),
                env: deps.io.env,
                ...(deps.io.sshProcess !== undefined ? { sshProcess: deps.io.sshProcess } : {}),
              });
            } catch (e) {
              return errorText((e as Error).message);
            }

            const submitRes = await callHub(deps, {
              method: 'POST',
              path: '/api/submit/collection-v1',
              body: {
                workflow,
                run,
                path,
                value: args['value'],
                ...(doneFlag !== undefined ? { done: doneFlag } : {}),
                proof,
                expectedVersion: slot.sealVersion,
                index: slot.index,
                idempotencyKey,
              },
            });
            if (submitRes.authFailed) return errorText(submitRes.authMessage ?? loginHint(deps.origin));
            if (submitRes.status === 404) {
              return errorText(
                `collection submit-v1 is unavailable on this Hub (HTTP 404); refusing unsigned collection submit for "${path as string}"`,
              );
            }
            if (!isOk(submitRes.status)) return toolResultFromRest(submitRes);
            if (!isObject(submitRes.json) || submitRes.json['conditionApplied'] !== 'collection-reserve-v1') {
              return errorText(`collection submit refused: Hub did not acknowledge collection-reserve-v1 for "${path as string}"`);
            }
            return toolResultFromRest(submitRes);
          }
        }

        let proof: string | undefined;
        try {
          proof = await signMcpSubmit(deps, args);
        } catch (e) {
          // A configured signer/tool failure is a submit error, not an
          // unsigned fallback. The missing-key cases are handled inside the
          // helper and remain compatible with pre-WP-D2 clients.
          return errorText((e as Error).message);
        }
        const body = proof === undefined ? args : { ...args, proof };
        const r = await callHub(deps, { method: 'POST', path: '/api/submit', body });
        if (r.authFailed) return errorText(r.authMessage ?? loginHint(deps.origin));
        return toolResultFromRest(r);
      },
    },
    {
      name: 'reject_artifact',
      description:
		'Surface actionable feedback on a real upstream defect by sending it to its producer with a concrete reason. Rejection must be handled, never bypassed to force progress.',
      inputSchema: {
        type: 'object',
		properties: {
			workflow: { type: 'string' },
			path: { type: 'string' },
			reason: { type: 'string' },
			requested: { type: 'string' },
		},
        required: ['workflow', 'path', 'reason'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/reject_artifact', body: a })),
    },
    {
      name: 'retry_artifact',
      description:
	"The deliberate human stall-clear and worker-`ask` answer path: re-arm a stalled or rejected artifact to 'owed', resetting its " +
	'reject counters, but never use it to bypass unresolved rejection feedback. `text` rides to the next producer on ' +
	"the artifact's reason thread; omit it only for a bare stall-clear.",
      inputSchema: {
	type: 'object',
	properties: { workflow: { type: 'string' }, path: { type: 'string' }, text: { type: 'string' } },
	required: ['workflow', 'path'],
	additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/retry_artifact', body: a })),
    },
    {
      name: 'provide_input',
      description: 'Relay a human answer into a seeded or owed gate by providing its input value.',
      inputSchema: {
        type: 'object',
        properties: {
          workflow: { type: 'string' },
          name: { type: 'string' },
          value: { type: 'object', additionalProperties: true },
        },
        required: ['workflow', 'name', 'value'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/provide_input', body: a })),
    },
    {
      name: 'start_run',
      description:
		'For a fitting multi-step playbook, start a run from its selected definition name and let its crews execute; optionally seed provided inputs. ' +
		'`scope` is a free routing label recorded on the run; when omitted it defaults to this ' +
		"session's repository name (the `origin` remote's last path segment) when one can be " +
		'determined, and is sent as nothing otherwise. `priority` is the rate-limit band; omit it ' +
		'and the hub applies `normal`.',
      inputSchema: {
        type: 'object',
		properties: {
			workflow_name: { type: 'string' },
			provide: { type: 'object', additionalProperties: true },
			scope: { type: 'string' },
			// Unlike crew `kind`/`principalKind`, this is a fixed local wire
			// contract, so the MCP schema rejects an out-of-set value too.
			priority: { type: 'string', enum: ['low', 'normal', 'high'] },
		},
        required: ['workflow_name'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
		method: 'POST',
		path: '/api/start_run',
		// A default, never an override: explicit `scope`, including '', wins.
		body: deps.repoScope !== undefined && !('scope' in a) ? { ...a, scope: deps.repoScope } : a,
      })),
    },
    {
      name: 'create_workflow',
      description:
		'Only when no catalog entry fits and the human chooses ordinary authoring, use this parse-and-load hard gate for a workflow definition YAML. It is stored only if it loads clean; failures return the engine/parser error verbatim. Idempotent: re-pushing identical content is a no-op success (unchanged: true with the existing version); changed content version-forwards.',
      inputSchema: {
        type: 'object',
		properties: { yaml: { type: 'string' }, bundle_digest: { type: 'string' }, ephemeral: { type: 'boolean' } },
        required: ['yaml'],
        additionalProperties: false,
      },
      handler: async (a) => {
	if (a['ephemeral'] === true) {
	  const preflightFailure = await attestRemoteEphemeralWorkflowSupport(deps);
	  if (preflightFailure !== undefined) return errorText(preflightFailure);
	}
	const r = await callHub(deps, { method: 'POST', path: '/api/create_workflow', body: a });
	if (r.authFailed) return errorText(r.authMessage ?? loginHint(deps.origin));
	return toolResultFromRest(r);
      },
    },
    {
      name: 'get_workflow',
      description:
		'Inspect a promising catalog entry in full before selecting it: def summary and bundle with optional workflow, step, and judge title/description metadata, steps, consumes/produces, schemas, judges, each step\'s prompt body, model/executor/command, and x extension bags, plus mermaid source and the def content hash/version.',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'GET',
        path: `/api/workflows/${encodeURIComponent(String(a['name'] ?? ''))}`,
      })),
    },
    {
      name: 'list_workflows',
      description: 'Discover published workflow definitions and decide which one fits a task.',
      inputSchema: { type: 'object', properties: { include_ephemeral: { type: 'boolean' } }, additionalProperties: false },
      handler: passthrough(deps, (a) => ({
		method: 'GET',
		path: '/api/workflows',
		...('include_ephemeral' in a ? { query: `?include_ephemeral=${String(a['include_ephemeral'])}` } : {}),
      })),
    },
    {
      name: 'search_workflows',
      description:
		'Search the same published catalog as a context-smaller ranked read when it is too large to read whole or the host cannot spend the full-list context. For smaller catalogs (roughly below 75 definitions), reading the full listing can support better selection.',
      // Deliberately stricter than the REST route, which ignores unknown fields: MCP callers fail locally without a hub round-trip.
      inputSchema: {
		type: 'object',
		properties: {
		  query: { type: 'string' },
		  limit: { type: 'integer', minimum: 1 },
		  include_ephemeral: { type: 'boolean' },
		},
		required: ['query'],
		additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/search_workflows', body: a })),
    },
    {
      name: 'delete_workflow',
      description:
		'Retire an ephemeral workflow live name. Refuses while an active root references its exact pinned definition closure.',
      inputSchema: {
		type: 'object',
		properties: { name: { type: 'string', minLength: 1 } },
		required: ['name'],
		additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/delete_workflow', body: a })),
    },
    {
      name: 'get_status',
      description: 'Inspect and relay a run\'s current state rather than performing its work: engine.status verbatim plus a plain-English one-paragraph rendering.',
      inputSchema: {
        type: 'object',
        properties: { workflow: { type: 'string' } },
        required: ['workflow'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'GET',
        path: `/api/status/${encodeURIComponent(String(a['workflow'] ?? ''))}`,
      })),
    },
    {
      name: 'heartbeat',
      description:
		'A held-run liveness and first-contact signal, distinct from Shift presence: touch an open run so it is not reaped mid-step (the design-doc "renew"). The first heartbeat on a freshly served claim closes the ~2-minute pickup window. Optionally tag who holds the claim (session or exec).',
      inputSchema: {
        type: 'object',
        properties: { workflow: { type: 'string' }, run: { type: 'string' }, holder: HOLDER_SCHEMA },
        required: ['workflow', 'run'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/heartbeat', body: a })),
    },
    {
      name: 'get_order',
      description:
		'For a holder rebinding to a persisted order already served to it, re-fetch that packet and its live lease state (claimed/claimedAt/heartbeatAt/outcome); this is not workflow discovery. Optionally tag who holds the claim.',
      inputSchema: {
        type: 'object',
        properties: { workflow: { type: 'string' }, run: { type: 'string' }, holder: HOLDER_SCHEMA },
        required: ['workflow', 'run'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/get_order', body: a })),
    },
    {
      name: 'release',
      description:
		'Give a held claim back so its order can be re-offered without waiting for the reap TTL. Either target one run (`workflow`+`run`) or drain a session (`session`). Idempotent: releasing an unheld/closed run is a no-op, never an error.',
      inputSchema: {
        type: 'object',
        properties: { workflow: { type: 'string' }, run: { type: 'string' }, session: { type: 'string' } },
        additionalProperties: false,
      },
      handler: async (a) => {
        // Mirror the hub tool's client-side "either session or workflow+run" guard.
        const hasSession = a['session'] !== undefined;
        const hasRunPair = a['workflow'] !== undefined && a['run'] !== undefined;
        if (!hasSession && !hasRunPair) {
          return errorText('release requires either `session`, or both `workflow` and `run`.');
        }
        const r = await callHub(deps, { method: 'POST', path: '/api/release', body: a });
        if (r.authFailed) return errorText(r.authMessage ?? loginHint(deps.origin));
        return toolResultFromRest(r);
      },
    },
    {
      name: 'publish_event',
      description:
		'Delegate event-driven work through matching subscriptions: validate the payload against the pinned contract version schema, then start one run per matched active subscription (best-effort, per-target isolation). Returns the per-match outcome. Requires agent scope `run`.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          version: { type: 'integer', minimum: 1 },
          payload: {},
        },
        required: ['name', 'payload'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/publish_event', body: a })),
    },
    {
      name: 'list_subscriptions',
      description:
		"Preview which playbooks a publish may start through the org's contract subscriptions. Creating or revoking a subscription is admin-only and deliberately not exposed here.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/subscriptions' })),
    },
    {
      name: 'presence_ping',
      description:
		'Report Shift availability only by registering or refreshing its presence: name, crews served, and optionally process incarnation. Call it on a ~60s cadence; the entry reads as offline once ~3 min have passed since its last ping — derived when the registry is read, nothing sweeps it. Observability only: it never affects serving and never wakes anyone. This is NOT the lease `heartbeat`, which is per claimed run and whose lapse reaps that claim. Every field overwrites, not keeps-previous: omitting serve_crews stores an empty set, meaning every crew this principal belongs to (the same reading whats_next gives an empty serve_crews), not no crews; omitting shift_id/started_at clears them.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          serve_crews: { type: 'array', items: { type: 'string' } },
	  serve_capabilities: {
	    type: 'array',
	    items: { type: 'string' },
	    description:
	      'Raw capability keys this caller serves (bare names and exact compounds). ' +
	      'Shifts derive them from their effective rosters; other callers normally omit them.',
	  },
          shift_id: { type: 'string' },
          started_at: { type: 'number' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/presence_ping', body: a })),
    },
    {
      name: 'list_shifts',
      description:
		"Show available or offline execution coverage for this principal so gaps can be relayed: registered Shifts with an online/offline flag (derived at read time from its last ping, ~3 min), last-seen age, crews served (returned as `crews`; an empty list means every crew this principal belongs to, not none), and recorded process incarnation (`shiftId`/`startedAt`).",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/shifts' })),
    },
    {
      name: 'get_rosters',
      description:
	"Inspect post-crew routing choices rather than execute work: the org's roster cascade has one org-global capability table plus optional per-crew tables, whose rows select harness/model/effort after the hub has already routed work to a crew.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/rosters' })),
    },
    {
      name: 'list_harness_models',
      description:
	"Read-only roster-planning data: the hub's known harnesses and model snapshots, including each model's supported effort values. Roster writes stay in the terminal CLI.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/harness_models' })),
    },
    {
      name: 'get_run_routing',
      description:
        "Everything that decided how ONE run's steps were routed, joined at read time: the run's current modifier, effective wait policy, routing alerts, the resolution reports shifts filed, and engine escalation promotions. Start here when a run is not offering work — a binding-gap alert means the capability has no live crew bound; an unservable-release alert means a worker claimed the step and returned it with a reason. Read-only.",
      inputSchema: {
        type: 'object',
        properties: { workflow: { type: 'string' } },
        required: ['workflow'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'GET',
        path: `/api/run_routing/${encodeURIComponent(String(a['workflow'] ?? ''))}`,
      })),
    },
    {
      name: 'list_routing_alerts',
      description:
        'Why runs routed the way they did: binding-gap, serving-gap, unservable-release, reroute, wait-start, fallback, and modifier-changed alerts. Org-wide newest-first by default; pass workflow to get ONE run oldest-first as a timeline, and optionally limit to cap results. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          workflow: { type: 'string' },
          limit: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => {
        const qs = new URLSearchParams();
        if (typeof a['workflow'] === 'string' && a['workflow'] !== '') qs.set('workflow', a['workflow']);
        if (typeof a['limit'] === 'number') qs.set('limit', String(a['limit']));
        const query = qs.toString();
        return {
          method: 'GET',
          path: '/api/routing_alerts',
          ...(query !== '' ? { query: `?${query}` } : {}),
        };
      }),
    },
    {
      name: 'list_attention',
      description:
        'List the organization-wide attention feed — stalled debts, worker asks, pending gates, and routing holds needing human or operator action. Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/attention' })),
    },
    {
      name: 'wake',
      description:
		'The cheap place to park between changes: a polling pre-check returning only { cursor, changed }. Keep the returned cursor and pass it next time; call whats_next ONLY when changed is true. Omit cursor to bootstrap. It is not a substitute for whats_next — it never returns work orders, only whether to ask.',
      inputSchema: {
        type: 'object',
        properties: { cursor: { type: 'integer', minimum: 0 }, serve_commands: { type: 'boolean' } },
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => {
        const cursor = a['cursor'];
        const parts = typeof cursor === 'number' ? [`cursor=${encodeURIComponent(String(cursor))}`] : [];
        if (a['serve_commands'] === true) parts.push('serve_commands=true');
        const query = parts.length ? `?${parts.join('&')}` : undefined;
        return { method: 'GET', path: '/api/wake', query };
      }),
    },
  ];
}

/** Legal agent name, mirroring hub.ts's `ACCOUNT_RE` shape — advisory in the schema, ENFORCED in the handler. */
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Tool 18 — `create_agent`. Mints a NEW Scoped Identity and writes its `olp_`
 * token straight to the local store; NEVER returns the token. Decision 6: the
 * mint response leaks the plaintext in `data.token` AND the human `text` field,
 * so this handler never passes the raw body outbound — it takes only the
 * validated `token` (to store) and the safe `crews` names (to report), and
 * builds `{name, crews, stored:true}` from scratch.
 */
function createAgentTool(deps: McpDeps): ToolRegistration {
  return {
    name: 'create_agent',
    description:
      'Administrative setup that enables crews to execute runs, not the normal task path: create a NEW Scoped Identity on the hub and store its credential locally. NEVER returns the token — it is written to this machine\'s credential store only. Refuses a name that is already taken. Mints with `work` scope by default; pass `scopes` (e.g. ["work","run"]) to choose.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' },
        crews: { type: 'array', items: { type: 'string' } },
        scopes: { type: 'array', items: { type: 'string' } },
      },
      required: ['name'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const name = args['name'];
      // Re-validate the name BEFORE any network call — the advertised schema is
      // advisory (hosts may not enforce it); `credentialSlot` is the backstop.
      if (typeof name !== 'string' || !AGENT_NAME_RE.test(name)) {
        return errorText('invalid agent name — expected 1-64 chars matching [A-Za-z0-9][A-Za-z0-9._-]*');
      }
      // `scopes` is optional. When present it must be a non-empty array of
      // non-empty strings — validated BEFORE any network call (the schema is
      // advisory). Absent → the `work`-only default. No scope-NAME check: the
      // hub is the enforcement of record (same stance as crews).
      const scopesArg = args['scopes'];
      let scopes: string[] | undefined;
      if (scopesArg !== undefined) {
        if (!Array.isArray(scopesArg) || scopesArg.length === 0 || !scopesArg.every((s) => typeof s === 'string' && s !== '')) {
          return errorText('invalid scopes — expected a non-empty array of scope name strings');
        }
        scopes = scopesArg as string[];
      }
      const crews = args['crews'];
      const body: Record<string, unknown> = { name, scopes: scopes ?? ['work'] };
      if (Array.isArray(crews)) body.crews = crews;

      const r = await callHub(deps, { method: 'POST', path: '/api/mint_agent_token', body });
      if (r.authFailed) return errorText(r.authMessage ?? loginHint(deps.origin));
      if (!isOk(r.status)) {
        // Surface the hub's `message` ONLY (error bodies never carry tokens, but
        // never echo the whole body regardless).
        const message = isObject(r.json) && typeof r.json['message'] === 'string' ? r.json['message'] : `HTTP ${r.status}`;
        return errorText(message);
      }

      // 2xx: extract and validate the token WITHOUT echoing the body.
      const token = isObject(r.json) ? r.json['token'] : undefined;
      if (typeof token !== 'string' || !token.startsWith('olp_')) {
        return errorText('hub response did not include an agent token');
      }
      try {
        await storeCredential(deps.io, deps.origin, { principal: 'agent', account: name }, { kind: 'agent', accessToken: token });
      } catch (e) {
        return errorText(
          `${(e as Error).message} — the minted token was NOT stored — revoke/re-key the Scoped Identity '${name}' from the console`,
        );
      }
      // Success: built from scratch. `crews` (crewNames) is safe; token/text/id
      // /agentId/crewIds from the body must never reach an outbound frame.
      const outCrews = isObject(r.json) && Array.isArray(r.json['crews']) ? r.json['crews'] : [];
      return textResult({ name, crews: outCrews, stored: true });
    },
  };
}

/** Tool 20 (gated) — `stage_enrollment`: a plain passthrough (join codes are transcript-legal per model-doc §6). */
function stageEnrollmentTool(deps: McpDeps): ToolRegistration {
  return {
    name: 'stage_enrollment',
    description:
      'Administrative setup that enables crews to execute runs, not the normal task path: stage a Scoped Identity enrollment on the hub, returning a join code the enrolling machine redeems. A join code is transferred authority, not a credential — it is safe to surface.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' },
        crews: { type: 'array', items: { type: 'string' } },
      },
      required: ['name'],
      additionalProperties: false,
    },
    handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/stage_enrollment', body: a })),
  };
}

/**
 * Crew management — the MCP counterpart to the `owenloop crew` CLI family
 * (`src/cli.ts`'s `dispatchCrew`, merged as PR #88). All FOUR tools below are
 * plain `passthrough` registrations: the hub's crew response bodies carry no
 * secret (unlike `create_agent`'s mint body), so there is no reason to
 * hand-build a result, and the hub's `/api/*` routes plus the verbs underneath
 * them are already the enforcement of record for every field — a client-side
 * copy of that validation would just be a second place for the rules to drift.
 *
 * CREDENTIAL PLANE: unchanged, and worth restating because it is what makes
 * crew mutation reachable at all from this server. `callHub` always
 * authenticates as the `human` slot (`HUMAN`, above) — `owenloop mcp` never
 * calls the hub as a Scoped Identity. On the hub, `createCrew`, `addCrewMember`,
 * and `removeCrewMember` gate through `assertCrewMutationAllowed`
 * (`packages/hub-core/src/verbs/manage-crews.ts`), which falls through to
 * `assertAllowed(actor, 'manage_crews')` — a verb with NO entry in
 * `AGENT_SCOPE_FOR_VERB` (`rbac.ts`), so an agent-kind actor is refused
 * `ForbiddenError` there no matter what scopes it holds. Because this server
 * always authenticates as a human, that refusal never applies to it. `listCrews`
 * is gated on the separate, agent-reachable `list` verb instead.
 *
 * `delete_crew` IS DELIBERATELY ABSENT, and stays absent — a decision by the
 * repo's human owner, not a technical gap. Deleting a crew transfers its live
 * `order_crews` stamps onto the org's orphan crew and deletes the crew's own
 * membership rows outright; that is not an operation a model-driven host
 * should be able to trigger. Do not add a `delete_crew` tool, an env-flag
 * variant, or a confirmation-style variant — `owenloop crew rm` on the CLI
 * remains the only way to delete a crew. Removing a single MEMBER (below) is a
 * different, reversible operation and stays in scope.
 */
function buildCrewTools(deps: McpDeps): ToolRegistration[] {
  return [
    {
      name: 'list_crews',
      description:
		"Inspect execution capacity and membership before a run or membership change: the org's crews, each with its membership rows inline (principalKind/principalId/addedBy/addedAt) — " +
        'one call, no per-crew fan-out. An org with no crews at all is a normal empty result, not an error. ' +
        "The org's reserved ORPHAN crew (kind: \"orphan\", or a name starting \"orphan:\") IS returned when it " +
        'exists and is deliberately NOT filtered out — it is where the hub re-homes work whose crew was ' +
        'deleted, so a caller has to be able to see where that work went. It is materialized LAZILY: a fresh ' +
        "org has none. Its membership is derived (always the org's current admins) and cannot be edited — " +
        'add_crew_member/remove_crew_member both refuse it.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/crews' })),
    },
    {
      name: 'create_crew',
      description:
		"Configure who can execute by creating a crew on the hub org. `kind` is 'personal' or 'shared', forwarded verbatim — the hub is the " +
        "enforcement of record for legal values ('orphan' is reserved for the hub's own crew and is refused). " +
        "`ownerMemberId` is required for a 'personal' crew and is simply omitted from the request when not " +
        'passed. NOT admin-only: an org admin may create any crew, AND a non-admin may create a personal crew ' +
        'they own by passing kind:"personal" with ownerMemberId set to their own member id (the ' +
        'self-service branch of the mutation gate). A non-admin asking for a shared crew, for a personal crew ' +
        'owned by someone else, or for a personal crew with ownerMemberId OMITTED, is refused 403 — the hub ' +
        'deliberately does not infer the caller as the owner.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          kind: { type: 'string' },
          ownerMemberId: { type: 'string' },
        },
        required: ['name', 'kind'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/create_crew', body: a })),
    },
    {
      name: 'add_crew_member',
      description:
		"Configure who can execute by adding one principal to a crew. `principalKind` is 'member' (a human) or 'agent' (a Scoped Identity), " +
        'forwarded verbatim; the hub validates it. NOT admin-only: an org admin may act on any crew, AND the ' +
        'OWNER of a personal crew may add members to that crew without being an admin. HTTP 400 (not a ' +
        'permissions error, and NOT tolerant): an unknown crewId, an unknown principalId, or a principal that ' +
        'is ALREADY a member — a duplicate add IS an error, unlike remove_crew_member below. REFUSED OUTRIGHT ' +
        "against the org's orphan crew, for every caller including an admin, as a 400 (never a 403 — the " +
        "refusal is identity-independent: it objects to the target crew, not the caller's role). The orphan " +
        "crew's membership is the derived org admin roster and cannot be edited this way.",
      inputSchema: {
        type: 'object',
        properties: {
          crewId: { type: 'string' },
          principalKind: { type: 'string' },
          principalId: { type: 'string' },
        },
        required: ['crewId', 'principalKind', 'principalId'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/add_crew_member', body: a })),
    },
    {
      name: 'remove_crew_member',
      description:
		'Configure who can execute by removing one principal from a crew. TOLERANT: removing a principal that was never a member is a normal ' +
        'success — HTTP 200 with removed:false, NOT a 404. Read the `removed` boolean rather than treating a ' +
        'false as a failure. An unknown crewId is DIFFERENT and is an HTTP 400 error. NOT admin-only: same ' +
        'self-service carve-out as add_crew_member — an org admin, or the owner of the personal crew being ' +
        "acted on. REFUSED OUTRIGHT against the org's orphan crew, for every caller including an admin, as a " +
        '400 — and that orphan refusal is NOT tolerant: it throws even when the principal was never a member, ' +
        'because the objection is to the target crew and is decided before the hub looks at the membership ' +
        'row. Removing a member is reversible. DELETING a crew is deliberately NOT available on this server at ' +
        'all — use the `owenloop crew rm` CLI command for that.',
      inputSchema: {
        type: 'object',
        properties: {
          crewId: { type: 'string' },
          principalId: { type: 'string' },
        },
        required: ['crewId', 'principalId'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/remove_crew_member', body: a })),
    },
  ];
}

/**
 * Managed Host, Managed Shift, Host Alias, Host Access, and Shift Preset tools.
 * All 13 tools are plain `passthrough` registrations routed exclusively through
 * `callHub` on the `HUMAN` credential slot — bearer tokens never leave the
 * `Authorization` header and local `host-policy.json` ceilings remain read-only,
 * enforced by the Hub and local host daemon.
 */
function buildHostTools(deps: McpDeps): ToolRegistration[] {
  const POLICY_NOTE = 'Local host-policy.json ceilings are read-only and enforced by the Hub and local host daemon.';
  return [
    {
      name: 'list_hosts',
      description: `List standing Managed Hosts visible to the logged-in human, including host aliases, online status, and reported policy envelopes. ${POLICY_NOTE}`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/hosts' })),
    },
    {
      name: 'get_host',
      description: `Inspect one Managed Host by agentId, including its reported capabilities, policy envelope, and desired/observed managed shifts. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: { agentId: NON_EMPTY_STRING_SCHEMA },
        required: ['agentId'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'GET',
        path: `/api/hosts/${encodePathSegment(a['agentId'], 'agentId')}`,
      })),
    },
    {
      name: 'upsert_managed_shift',
      description:
        'Create or update a managed shift on a Managed Host (with crews, optional shiftId, desiredState, scopes, rosterOverrides, presetId, concurrency caps, and optimistic expectedRevision). ' +
        POLICY_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          agentId: NON_EMPTY_STRING_SCHEMA,
          shiftId: NON_EMPTY_STRING_SCHEMA,
          name: NON_EMPTY_STRING_SCHEMA,
          desiredState: DESIRED_STATE_SCHEMA,
          crews: { type: 'array', items: NON_EMPTY_STRING_SCHEMA },
          scopes: { type: 'array', items: NON_EMPTY_STRING_SCHEMA },
          rosterOverrides: ROSTER_OVERRIDES_SCHEMA,
          presetId: { type: ['string', 'null'] },
          maxConcurrentAgents: { type: ['integer', 'null'], minimum: 1 },
          dispatchCap: { type: ['integer', 'null'], minimum: 1 },
          expectedRevision: { type: ['integer', 'null'], minimum: 0 },
        },
        required: ['agentId', 'name', 'crews'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => {
        const { agentId, ...body } = a;
        return {
          method: 'POST',
          path: `/api/hosts/${encodePathSegment(agentId, 'agentId')}/shifts`,
          body,
        };
      }),
    },
    {
      name: 'set_managed_shift_state',
      description: `Transition a managed shift on a Managed Host to running, draining, or stopped, optionally guarded by expectedRevision. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          agentId: NON_EMPTY_STRING_SCHEMA,
          shiftId: NON_EMPTY_STRING_SCHEMA,
          desiredState: DESIRED_STATE_SCHEMA,
          expectedRevision: { type: ['integer', 'null'], minimum: 0 },
        },
        required: ['agentId', 'shiftId', 'desiredState'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'POST',
        path: `/api/hosts/${encodePathSegment(a['agentId'], 'agentId')}/shifts/${encodePathSegment(a['shiftId'], 'shiftId')}/state`,
        body: {
          desiredState: a['desiredState'],
          ...(a['expectedRevision'] !== undefined ? { expectedRevision: a['expectedRevision'] } : {}),
        },
      })),
    },
    {
      name: 'delete_managed_shift',
      description: `Delete a managed shift from a Managed Host, optionally guarded by expectedRevision. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          agentId: NON_EMPTY_STRING_SCHEMA,
          shiftId: NON_EMPTY_STRING_SCHEMA,
          expectedRevision: { type: ['integer', 'null'], minimum: 0 },
        },
        required: ['agentId', 'shiftId'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => {
        const path = `/api/hosts/${encodePathSegment(a['agentId'], 'agentId')}/shifts/${encodePathSegment(a['shiftId'], 'shiftId')}`;
        const expectedRevision = a['expectedRevision'];
        if (expectedRevision === null) {
          return { method: 'DELETE', path, body: { expectedRevision: null } };
        }
        if (typeof expectedRevision === 'number') {
          return { method: 'DELETE', path, query: `?expectedRevision=${encodeURIComponent(String(expectedRevision))}` };
        }
        return { method: 'DELETE', path };
      }),
    },
    {
      name: 'set_host_alias',
      description: `Set or clear (displayName: null) the human-friendly alias for a Managed Host. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          agentId: NON_EMPTY_STRING_SCHEMA,
          displayName: { type: ['string', 'null'] },
        },
        required: ['agentId', 'displayName'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'PATCH',
        path: `/api/hosts/${encodePathSegment(a['agentId'], 'agentId')}/alias`,
        body: { displayName: a['displayName'] },
      })),
    },
    {
      name: 'list_host_access',
      description: `List Hub-side operator access grants configured for a Managed Host. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: { agentId: NON_EMPTY_STRING_SCHEMA },
        required: ['agentId'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'GET',
        path: `/api/hosts/${encodePathSegment(a['agentId'], 'agentId')}/access`,
      })),
    },
    {
      name: 'grant_host_access',
      description:
        'Grant Hub-side operator access on a Managed Host to a subjectKind/subjectId with accessRole (the Hub is the enforcement of record for legal subjectKind and accessRole values). ' +
        POLICY_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          agentId: NON_EMPTY_STRING_SCHEMA,
          subjectKind: NON_EMPTY_STRING_SCHEMA,
          subjectId: NON_EMPTY_STRING_SCHEMA,
          accessRole: NON_EMPTY_STRING_SCHEMA,
        },
        required: ['agentId', 'subjectKind', 'subjectId', 'accessRole'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'POST',
        path: `/api/hosts/${encodePathSegment(a['agentId'], 'agentId')}/access`,
        body: {
          subjectKind: a['subjectKind'],
          subjectId: a['subjectId'],
          accessRole: a['accessRole'],
        },
      })),
    },
    {
      name: 'revoke_host_access',
      description: `Revoke Hub-side operator access on a Managed Host for a subjectKind and subjectId. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          agentId: NON_EMPTY_STRING_SCHEMA,
          subjectKind: NON_EMPTY_STRING_SCHEMA,
          subjectId: NON_EMPTY_STRING_SCHEMA,
        },
        required: ['agentId', 'subjectKind', 'subjectId'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'DELETE',
        path: `/api/hosts/${encodePathSegment(a['agentId'], 'agentId')}/access`,
        query: `?subjectKind=${encodeQueryParam(a['subjectKind'], 'subjectKind')}&subjectId=${encodeQueryParam(a['subjectId'], 'subjectId')}`,
      })),
    },
    {
      name: 'list_shift_presets',
      description: `List reusable managed shift presets configured on the Hub. Presets never override host bounds; ${POLICY_NOTE}`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: passthrough(deps, () => ({ method: 'GET', path: '/api/shift-presets' })),
    },
    {
      name: 'create_shift_preset',
      description: `Create a reusable managed shift preset on the Hub with crews, optional description, scopes, rosterOverrides, and concurrency caps. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          name: NON_EMPTY_STRING_SCHEMA,
          description: { type: ['string', 'null'] },
          crews: { type: 'array', items: NON_EMPTY_STRING_SCHEMA },
          scopes: { type: 'array', items: NON_EMPTY_STRING_SCHEMA },
          rosterOverrides: ROSTER_OVERRIDES_SCHEMA,
          maxConcurrentAgents: { type: ['integer', 'null'], minimum: 1 },
          dispatchCap: { type: ['integer', 'null'], minimum: 1 },
        },
        required: ['name', 'crews'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({ method: 'POST', path: '/api/shift-presets', body: a })),
    },
    {
      name: 'update_shift_preset',
      description: `Update an existing managed shift preset on the Hub by presetId. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          presetId: NON_EMPTY_STRING_SCHEMA,
          name: NON_EMPTY_STRING_SCHEMA,
          description: { type: ['string', 'null'] },
          crews: { type: 'array', items: NON_EMPTY_STRING_SCHEMA },
          scopes: { type: 'array', items: NON_EMPTY_STRING_SCHEMA },
          rosterOverrides: ROSTER_OVERRIDES_SCHEMA,
          maxConcurrentAgents: { type: ['integer', 'null'], minimum: 1 },
          dispatchCap: { type: ['integer', 'null'], minimum: 1 },
        },
        required: ['presetId', 'name', 'crews'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => {
        const { presetId, ...body } = a;
        return {
          method: 'PATCH',
          path: `/api/shift-presets/${encodePathSegment(presetId, 'presetId')}`,
          body,
        };
      }),
    },
    {
      name: 'delete_shift_preset',
      description: `Delete a managed shift preset on the Hub by presetId. ${POLICY_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: { presetId: NON_EMPTY_STRING_SCHEMA },
        required: ['presetId'],
        additionalProperties: false,
      },
      handler: passthrough(deps, (a) => ({
        method: 'DELETE',
        path: `/api/shift-presets/${encodePathSegment(a['presetId'], 'presetId')}`,
      })),
    },
  ];
}

// ---- enrollment capability gate (Decision 7) --------------------------------

/** The probe deadline; `OWENLOOP_MCP_PROBE_TIMEOUT_MS` overrides the 3000ms default. */
function probeTimeoutMs(env: Record<string, string | undefined>): number {
  const override = Number(env.OWENLOOP_MCP_PROBE_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : 3000;
}

/**
 * Decide, ONCE at startup, whether `stage_enrollment` is registered (the core's
 * tool list is fixed at construction). `OWENLOOP_MCP_ENROLLMENT=1` → yes; `=0` →
 * no; unset → PROBE. Probe (only when a human credential is stored): a
 * short-deadline `POST /api/stage_enrollment {}` via the authed client; register
 * iff the call completes with a status that is neither 404 nor 401 (a registered
 * route answers 400/403/2xx to an empty body; an unregistered route 404s). Any
 * network error, timeout, refresh failure, or missing credential → NOT
 * registered (fail-closed: worst case the tool is hidden until H4/H7 revisit).
 */
async function shouldRegisterEnrollment(deps: McpDeps): Promise<boolean> {
  const flag = deps.io.env.OWENLOOP_MCP_ENROLLMENT;
  if (flag === '1') return true;
  if (flag === '0') return false;
  try {
    const cred = readStoredCredential(deps.origin, { principal: 'human', env: deps.io.env, keychain: deps.io.keychain });
    if (cred === null) return false;
    const probeTimeout = probeTimeoutMs(deps.io.env);
    const probeIo: McpIo = { ...deps.io, env: { ...deps.io.env, OWENLOOP_HUB_TIMEOUT_MS: String(probeTimeout) } };
    const r = await callHub({ io: probeIo, origin: deps.origin }, { method: 'POST', path: '/api/stage_enrollment', body: {} });
    if (r.authFailed) return false;
    return r.status !== 404 && r.status !== 401;
  } catch {
    return false;
  }
}

// ---- command body -----------------------------------------------------------

/**
 * Run the `owenloop mcp` command: resolve the origin, decide the enrollment
 * gate, build the tool list, construct the JSON-RPC server, and pump stdin until
 * EOF. Returns the process exit code: always 0 on stdin EOF — origin
 * resolution has no exit-2 path of its own anymore (see `resolveMcpOrigin`;
 * it always resolves to some origin, falling back as far as `DEFAULT_HUB`).
 * A malformed `--hub`/`OWENLOOP_HUB` still throws a `CliError` (exit-1 path,
 * via `mainAsync`'s catch).
 */
export async function runMcpCommand(io: McpIo, opts: { hubFlag?: string }): Promise<number> {
  const origin = resolveMcpOrigin(io, opts.hubFlag);
  const deps: McpDeps = { io, origin, repoScope: resolveRepoScope(io) };

  const tools = [
    ...buildBaselineTools(deps),
    createAgentTool(deps),
    ...buildCrewTools(deps),
    ...buildHostTools(deps),
  ];
  if (await shouldRegisterEnrollment(deps)) tools.push(stageEnrollmentTool(deps));

  const server = createMcpServer({
    name: 'owenloop-cli-mcp',
    version: packageVersion(),
    tools,
    write: (msg) => io.out(JSON.stringify(msg)),
    err: (line) => io.err(line),
  });

  return new Promise<number>((resolve) => {
    const stream = io.stdinStream ?? (process.stdin as unknown as LineStream);
    pumpStdin(stream, server, () => resolve(0));
  });
}
