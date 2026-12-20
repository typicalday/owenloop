/**
 * `codexAdapter` — the `HarnessAdapter` for OpenAI's `codex app-server`
 * (pinned to `codex-cli 0.146.0`, the `"codex"` key in `harness-versions.json`).
 *
 * THIS IS THE ONLY FILE UNDER `src/harness/` ALLOWED TO KNOW THE NAME `codex`.
 * `test/harness-isolation.test.ts` allowlists `src/harness/codex.ts` by exact
 * path; every other module in the layer, including `./jsonrpc-stdio.ts`, is
 * checked against `/claude|codex|anthropic|openai/i` over its full text,
 * comments included. Keep vendor knowledge — argv, method names, param shapes,
 * notification names — inside this file.
 *
 * Attribution: the JSON-RPC client in `./jsonrpc-stdio.ts` was adapted from the
 * kanna project (`github.com/jakemor/kanna`), specifically the knowledge in its
 * `src/server/codex-app-server.ts` and `src/server/codex-app-server-protocol.ts`
 * — knowledge only, no source, and kanna is not a dependency. Copyright (c) 2025
 * Jake Mor. Its LICENSE is the MIT text with the grant narrowed to "any person
 * other than Jacob Eiting and RevenueCat, Inc." (which is why GitHub reports
 * NOASSERTION rather than MIT). That carve-out does not name typicalday, so the
 * port is permitted; the permission notice requires the copyright line be
 * reproduced, which it is here and in `./jsonrpc-stdio.ts`.
 *
 * PROTOCOL FACTS THIS FILE IS BUILT ON (all probed against the pinned binary on
 * 2026-07-30; the full account is `docs/agent-runner.md`, "Phase 2B"):
 *  - `thread/start` does NOT carry the brief. The brief rides a separate
 *    `turn/start`.
 *  - There is a mandatory `initialize` request followed by an `initialized`
 *    notification. Both are in the DEFAULT (non-experimental) method set.
 *  - Inbound frames omit the `jsonrpc` member entirely.
 *  - An unknown method sent as a REQUEST (one carrying an `id`) IS answered, but
 *    with `-32600 Invalid request: unknown variant '<method>', expected one of
 *    ...` — NOT the `-32601 Method not found` the JSON-RPC spec reserves for it.
 *    Sent as a NOTIFICATION (no `id`) it is silently dropped, which is correct.
 *    Malformed params on a KNOWN method also come back as `-32600`
 *    (`Invalid request: missing field 'threadId'`). So `-32600` is this server's
 *    catch-all for "I could not make sense of your request" — see below.
 *  - An unknown thread id on `thread/resume` returns `-32600` with the message
 *    `no rollout found for thread id <id>`. Because `-32600` is the catch-all
 *    above, the resume-unavailable test matches the code AND the message.
 *  - `turn/start`'s RESPONSE is an ACK: it came back in 5 ms carrying the created
 *    `Turn` with `status:'inProgress'`, while the turn actually ended 7.4 s later
 *    with a `turn/completed` notification. Resolving `start`/`deliver` on the
 *    response would report a finished turn that had barely begun. Both recorded
 *    timings are visible in `test/fixtures/codex-app-server-session.jsonl`.
 *  - The owenloop MCP mount is `config.mcp_servers.<name>`, a PER-THREAD option
 *    that MERGES with `~/.codex/config.toml` rather than replacing it. Because
 *    Codex merges rather than replaces, `buildThreadStartParams` reads ambient
 *    user-config server names and prepends `{ enabled: false }` overlays for
 *    every server not authorized by the current step.
 *  - An MCP server child does NOT inherit this process's environment. codex hands
 *    it only `HOME, LOGNAME, PATH, SHELL, TMPDIR, USER, __CF_USER_TEXT_ENCODING`
 *    plus `mcp_servers.<name>.env`. See `mountEnv` — without it the owenloop
 *    mount dies before its MCP `initialize` reply and the step agent has no
 *    `submit` tool.
 *
 * ENVIRONMENT IS INHERITED UNTOUCHED — a decision, not an omission. `codex`
 * reads its own `~/.codex/auth.json` or the OS keyring, and there is no API-key
 * environment variable on this side that silently shadows subscription auth and
 * bills API credits. The Claude adapter strips its child environment for exactly
 * that reason; copying the strip here would be cargo-culted protection against a
 * failure mode that does not exist. So: no `env` on the spawn, no strip list, no
 * billing opt-out flag.
 *
 * Failure stance: every diagnostic leaves as `{kind:'progress'}` through
 * `onEvent` — nothing under `src/` prints. A resume against a token the provider
 * has forgotten rejects with `ResumeUnavailableError`; every other failure emits
 * `{kind:'exited'}` and rejects with the underlying error.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  HarnessStreamDisconnectedError,
  HarnessTurnError,
  ResumeUnavailableError,
  NEUTRAL_PERMISSION_MODES,
  isNeutralPermissionMode,
} from './contract.ts';
import type {
  AgentEvent,
  ApprovalRequester,
  DeliverArgs,
  HarnessAdapter,
  HarnessSessionRef,
  NeutralPermissionMode,
  NeutralPermissionModeMap,
  PermissionIssue,
  StartArgs,
  StepPermissions,
} from './contract.ts';
import type { LintFinding } from './types.ts';
import {
  clampFraction,
  DEFAULT_LONG_WINDOW_MS,
  DEFAULT_SHORT_WINDOW_MS,
  type QuotaPoolSnapshot,
  type QuotaPoolStatus,
  type QuotaWindow,
} from './quota.ts';
import { register } from './registry.ts';
import { isCommandInstalled } from './executable.ts';
import {
  defaultPermissionModeUnderCeiling,
  normalizeStepPermissions,
  preflightPermissionCeiling,
  resolvePermissionModeCeiling,
  validateHarnessOptions,
} from './permissions.ts';
import { ADMITTED_OWENLOOP_KEYS, filterOwenloopEnv } from './child-env.ts';
import { JsonRpcError, startStdioRpc, type StdioRpcClient } from './jsonrpc-stdio.ts';

/** The adapter id. Matches the `"codex"` key in `harness-versions.json`, so the
 *  worker can use one string for both the version pin and the adapter lookup. */
export const HARNESS_ID = 'codex';

/** The MCP server name the step agent's `get_order` / `submit` tools live under. */
const OWENLOOP_MCP_NAME = 'owenloop';

/** `codex app-server` — the subcommand that speaks JSON-RPC over stdio. */
const APP_SERVER_ARGS = ['app-server'] as const;

/** Client identity sent on `initialize`. Version is informational only. */
const CLIENT_INFO = { name: 'owenloop', version: '0.1.0' } as const;

/** Handshake and thread setup are fast; a long budget would only mask a hang. */
const SETUP_TIMEOUT_MS = 30_000;
/**
 * Budget for the `turn/start` ACK only — measured at 5 ms, so this is enormous
 * slack, deliberately. It costs nothing: the gate settles on `turn/completed`
 * independently, so a generous ack budget can never delay a finished turn, while
 * a tight one could fail a healthy turn on a slow machine.
 */
const TURN_START_TIMEOUT_MS = 15 * 60_000;
/** `turn/interrupt` is best-effort during teardown; never block on it. */
const INTERRUPT_TIMEOUT_MS = 5_000;
/**
 * How long teardown waits, AFTER an accepted `turn/interrupt`, for the server to
 * emit the `turn/completed` that carries `status:'interrupted'`.
 *
 * Without this wait, teardown would kill the child while the in-flight
 * `start`/`deliver` promise is still parked on the gate; the child's death then
 * REJECTS that promise through `onExit`, and a caller who asked for an orderly
 * stop gets a process-death error instead of an interrupted turn. Bounded, so a
 * server that never answers cannot stall teardown.
 */
const INTERRUPT_SETTLE_MS = 5_000;
/** `item/commandExecution/outputDelta` can be enormous; cap what reaches the log. */
const PROGRESS_TEXT_CAP = 2_000;

/**
 * The resume-failure signature, in ONE place.
 *
 * Observed verbatim on 0.146.0: `no rollout found for thread id <uuid>` with
 * code `-32600`. The `thread not found` alternative is defensive against a
 * wording change.
 *
 * Matching `-32600` ALONE would be actively wrong, and that is measured, not
 * assumed: the same code and no other comes back for an unknown method name
 * (`unknown variant '<method>'`) and for a missing required param
 * (`missing field 'threadId'`). A client that read bare `-32600` as
 * "thread is gone" would answer a typo in a method name by throwing away a live
 * thread and cold-replaying the entire step.
 */
export const RESUME_UNAVAILABLE_MESSAGE_RE = /no rollout found|thread not found/i;
/** The JSON-RPC code the resume failure rides. Never sufficient on its own. */
export const RESUME_UNAVAILABLE_CODE = -32600;

/** True only when BOTH the code and the message say "I do not know this thread". */
export function isResumeMiss(err: unknown): boolean {
  if (!(err instanceof JsonRpcError)) return false;
  return err.code === RESUME_UNAVAILABLE_CODE && RESUME_UNAVAILABLE_MESSAGE_RE.test(err.message);
}

/** The three legal `SandboxMode` values in 0.146.0. */
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
/**
 * Default sandbox. A delivery-line step agent must be able to edit its own
 * worktree, so `read-only` would fail every builder step; `danger-full-access`
 * is available when a step asks for it, but granting it silently is not this
 * adapter's call.
 */
const DEFAULT_SANDBOX = 'workspace-write';

/** `AskForApproval` values this adapter passes through untouched. */
const NATIVE_APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);

/**
 * This adapter's neutral-vocabulary translation. Every value maps: Codex's
 * `AskForApproval` draws all three distinctions itself, so none is refused here.
 *
 * - `ask` → `untrusted` (`AskForApproval::UnlessTrusted`). It escalates every
 *   command to the user except a small trusted read-only allowlist — `ls`,
 *   `cat`, `sed`. The allowlist is why this is "consults a human before
 *   anything beyond trivially safe reads" rather than a literal every-call
 *   prompt, which is exactly how the neutral value is worded.
 * - `auto-safe` → `on-request`. The model decides when to escalate. That is the
 *   model-side-judgment position, matching the neutral value's meaning.
 * - `full-access` → `never`. Never asks; a failed command is returned to the
 *   model instead of raising a prompt.
 *
 * SEPARATE AXIS, DELIBERATELY. None of these touches `sandbox`. What the step
 * may REACH comes from neutral `filesystem` (and the legacy `sandbox`
 * extension); this field only decides who approves reaching it. `full-access`
 * therefore means "never ask", not "unsandboxed" — a step wanting both states
 * both.
 */
const NEUTRAL_TO_APPROVAL_POLICY: NeutralPermissionModeMap = Object.freeze({
  'ask': 'untrusted',
  'auto-safe': 'on-request',
  'full-access': 'never',
});

/** Values `codexPreflight` accepts: this adapter's own set plus the neutral vocabulary. */
const ACCEPTED_APPROVAL_POLICIES = new Set<string>([
  ...NATIVE_APPROVAL_POLICIES,
  ...NEUTRAL_PERMISSION_MODES,
]);

const UNRESTRICTED_SANDBOX = 'danger-full-access';

const RESTRICTED_CODEX_CONFIG_KEYS = new Set([
  'sandbox',
  'sandbox_mode',
  'approval_policy',
  'ask_for_approval',
  'sandbox_workspace_write',
  'writable_roots',
  'network_access',
  'mcp_servers',
  'shell_environment_policy',
]);

function unsupportedFilesystemMessage(filesystem: 'read-only' | 'workspace-write'): string {
  return (
    `filesystem '${filesystem}' is unsupported by this adapter because Codex app-server ` +
    'configuration layers are outside the thread sandbox'
  );
}

const UNSUPPORTED_MAX_TURNS_MESSAGE =
  'maxTurns is unsupported by this adapter because Codex app-server has no thread or turn limit parameter';

export function codexEffectivePermissionMode(
  permissions: StepPermissions,
): NeutralPermissionMode | undefined {
  const mode = permissions.permissionMode;
  if (mode === undefined) {
    return permissions.permissionModeCeiling !== undefined
      ? defaultPermissionModeUnderCeiling(permissions.permissionModeCeiling)
      : 'full-access';
  }
  if (isNeutralPermissionMode(mode)) return mode;
  if (mode === 'untrusted') return 'ask';
  if (mode === 'on-request') return 'auto-safe';
  if (mode === 'never') return 'full-access';
  return undefined;
}

function codexPreflight(
  permissions: StepPermissions,
  ceiling?: NeutralPermissionMode,
): PermissionIssue[] {
  const issues: PermissionIssue[] = [];
  if (permissions.maxTurns !== undefined) {
    issues.push({ field: 'maxTurns', message: UNSUPPORTED_MAX_TURNS_MESSAGE });
  }
  if (permissions.filesystem === 'read-only' || permissions.filesystem === 'workspace-write') {
    issues.push({
      field: 'filesystem',
      message: unsupportedFilesystemMessage(permissions.filesystem),
    });
  }
  if (permissions.tools !== undefined) {
    issues.push({ field: 'tools', message: 'tool allow-lists are unsupported by this adapter' });
  }
  if (permissions.disallowedTools !== undefined) {
    issues.push({ field: 'disallowedTools', message: 'tool deny-lists are unsupported by this adapter' });
  }
  if (permissions.network === 'owenloop-only') {
    issues.push({
      field: 'network',
      message: "network 'owenloop-only' is unsupported by this adapter",
    });
  }
  if (
    permissions.filesystem === undefined &&
    permissions.network === 'unrestricted' &&
    permissions.extensions['sandbox'] === 'read-only'
  ) {
    issues.push({
      field: 'network',
      message:
	"network 'unrestricted' cannot be enabled with sandbox 'read-only'; " +
	"use sandbox 'workspace-write' or 'danger-full-access'",
    });
  }
  const authoredMode = permissions.permissionMode;
  if (authoredMode !== undefined) {
    if (!ACCEPTED_APPROVAL_POLICIES.has(authoredMode)) {
      issues.push({
        field: 'permissionMode',
        message: `permissionMode must be one of ${[...ACCEPTED_APPROVAL_POLICIES].join('|')}`,
      });
    } else if (
      isNeutralPermissionMode(authoredMode) &&
      NEUTRAL_TO_APPROVAL_POLICY[authoredMode] === null
    ) {
      // Unreachable today — every neutral value maps here. Kept because the
      // table's `null` arm is a real contract option, and a refusal that only
      // exists once someone uses it is a refusal nobody has tested.
      issues.push({
        field: 'permissionMode',
        message: `permissionMode '${authoredMode}' is unsupported by this adapter`,
      });
    }
  }
  const activeCeiling = resolvePermissionModeCeiling(permissions, ceiling);
  if (activeCeiling !== undefined && !issues.some((i) => i.field === 'permissionMode')) {
    const ceilingIssue = preflightPermissionCeiling(
      permissions,
      activeCeiling,
      codexEffectivePermissionMode,
    );
    if (ceilingIssue !== undefined) issues.push(ceilingIssue);
  }
  const sandbox = permissions.extensions['sandbox'];
  if (sandbox !== undefined && (typeof sandbox !== 'string' || !SANDBOX_MODES.has(sandbox))) {
    issues.push({
      field: 'sandbox',
      message: `sandbox must be one of ${[...SANDBOX_MODES].join('|')}`,
    });
  }
  if (
    permissions.filesystem === 'unrestricted' &&
    typeof sandbox === 'string' &&
    SANDBOX_MODES.has(sandbox) &&
    UNRESTRICTED_SANDBOX !== sandbox
  ) {
    issues.push({
      field: 'sandbox',
      message:
	`sandbox '${sandbox}' conflicts with filesystem 'unrestricted' ` +
	`(which requires '${UNRESTRICTED_SANDBOX}')`,
    });
  }
  if (activeCeiling !== undefined && activeCeiling !== 'full-access') {
    if (permissions.filesystem === 'unrestricted') {
      issues.push({
        field: 'filesystem',
        message: `filesystem 'unrestricted' is denied under host permissionModeCeiling '${activeCeiling}'`,
      });
    }
    if (sandbox === UNRESTRICTED_SANDBOX) {
      issues.push({
        field: 'sandbox',
        message: `sandbox '${UNRESTRICTED_SANDBOX}' is denied under host permissionModeCeiling '${activeCeiling}'`,
      });
    }
    const rawCodexCfg = permissions.extensions['codexConfig'];
    if (isPlainMap(rawCodexCfg)) {
      const blockedKeys = Object.keys(rawCodexCfg).filter((k) => RESTRICTED_CODEX_CONFIG_KEYS.has(k));
      if (blockedKeys.length > 0) {
        issues.push({
          field: 'codexConfig',
          message: `codexConfig keys [${blockedKeys.join(', ')}] are denied under host permissionModeCeiling '${activeCeiling}'`,
        });
      }
    }
    const rawMcpServers = permissions.extensions['mcpServers'];
    if (isPlainMap(rawMcpServers) && Object.keys(rawMcpServers).length > 0) {
      issues.push({
        field: 'mcpServers',
        message: `external mcpServers are denied under host permissionModeCeiling '${activeCeiling}'`,
      });
    }
  }
  return issues;
}

/** `permissionMode` → `approvalPolicy`, with no invalid-value fallback. */
function toApprovalPolicy(
  mode: string | undefined,
  ceiling?: NeutralPermissionMode,
): string {
  if (mode === undefined) {
    if (ceiling !== undefined) {
      const defaulted = defaultPermissionModeUnderCeiling(ceiling);
      const mapped = NEUTRAL_TO_APPROVAL_POLICY[defaulted];
      if (mapped !== null) return mapped;
      throw new Error(`permissionMode '${defaulted}' is unsupported by this adapter`);
    }
    return 'never';
  }
  if (ceiling !== undefined) {
    const issue = preflightPermissionCeiling(
      { permissionMode: mode, extensions: {} },
      ceiling,
      codexEffectivePermissionMode,
    );
    if (issue !== undefined) throw new Error(issue.message);
  }
  if (isNeutralPermissionMode(mode)) {
    const mapped = NEUTRAL_TO_APPROVAL_POLICY[mode];
    if (mapped !== null) return mapped;
    throw new Error(`permissionMode '${mode}' is unsupported by this adapter`);
  }
  if (NATIVE_APPROVAL_POLICIES.has(mode)) return mode;
  throw new Error(`permissionMode must be one of ${[...ACCEPTED_APPROVAL_POLICIES].join('|')}`);
}

function isPlainMap(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isTomlHorizontalWs(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function isTomlBareKeyChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f ||
    code === 0x2d
  );
}

function isTomlForbiddenControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09) || code === 0x7f;
}

function parseHexCodePoint(src: string, start: number, digits: number): string | undefined {
  if (start + digits > src.length) return undefined;
  let value = 0;
  for (let idx = start; idx < start + digits; idx++) {
    const c = src.charCodeAt(idx);
    let digit: number;
    if (c >= 0x30 && c <= 0x39) digit = c - 0x30;
    else if (c >= 0x41 && c <= 0x46) digit = c - 0x41 + 10;
    else if (c >= 0x61 && c <= 0x66) digit = c - 0x61 + 10;
    else return undefined;
    value = value * 16 + digit;
  }
  if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return undefined;
  return String.fromCodePoint(value);
}

function parseTomlBasicString(
  src: string,
  start: number,
): { value: string; next: number } | undefined {
  let i = start + 1;
  let out = '';
  while (i < src.length) {
    const ch = src[i]!;
    const code = src.charCodeAt(i);
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === '\n' || ch === '\r' || isTomlForbiddenControl(code)) return undefined;
    if (ch === '\\') {
      i++;
      if (i >= src.length) return undefined;
      const esc = src[i]!;
      switch (esc) {
        case 'b':
          out += '\b';
          i++;
          break;
        case 't':
          out += '\t';
          i++;
          break;
        case 'n':
          out += '\n';
          i++;
          break;
        case 'f':
          out += '\f';
          i++;
          break;
        case 'r':
          out += '\r';
          i++;
          break;
        case '"':
          out += '"';
          i++;
          break;
        case '\\':
          out += '\\';
          i++;
          break;
        case 'u': {
          const decoded = parseHexCodePoint(src, i + 1, 4);
          if (decoded === undefined) return undefined;
          out += decoded;
          i += 5;
          break;
        }
        case 'U': {
          const decoded = parseHexCodePoint(src, i + 1, 8);
          if (decoded === undefined) return undefined;
          out += decoded;
          i += 9;
          break;
        }
        default:
          return undefined;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return undefined;
}

function parseTomlLiteralString(
  src: string,
  start: number,
): { value: string; next: number } | undefined {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    const code = src.charCodeAt(i);
    if (ch === "'") return { value: src.slice(start + 1, i), next: i + 1 };
    if (ch === '\n' || ch === '\r' || isTomlForbiddenControl(code)) return undefined;
    i++;
  }
  return undefined;
}

function skipTomlMultilineBasicString(src: string, start: number): number | undefined {
  let i = start + 3;
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2;
      if (i > src.length) return undefined;
      continue;
    }
    if (src.startsWith('"""', i)) {
      i += 3;
      let extraQuotes = 0;
      while (i < src.length && src[i] === '"' && extraQuotes < 2) {
        i++;
        extraQuotes++;
      }
      if (src[i] === '"') return undefined;
      return i;
    }
    i++;
  }
  return undefined;
}

function skipTomlMultilineLiteralString(src: string, start: number): number | undefined {
  let i = start + 3;
  while (i < src.length) {
    if (src.startsWith("'''", i)) {
      i += 3;
      let extraQuotes = 0;
      while (i < src.length && src[i] === "'" && extraQuotes < 2) {
        i++;
        extraQuotes++;
      }
      if (src[i] === "'") return undefined;
      return i;
    }
    i++;
  }
  return undefined;
}

function skipHorizontalWs(src: string, start: number): number {
  let i = start;
  while (i < src.length && isTomlHorizontalWs(src.charCodeAt(i))) i++;
  return i;
}

function skipToLineEnd(src: string, start: number): number {
  let i = start;
  while (i < src.length && src[i] !== '\n') i++;
  return i;
}

function parseTomlKeySegment(
  src: string,
  start: number,
): { value: string; next: number } | undefined {
  if (start >= src.length) return undefined;
  const ch = src[start]!;
  if (ch === '"') {
    if (src.startsWith('"""', start)) return undefined;
    return parseTomlBasicString(src, start);
  }
  if (ch === "'") {
    if (src.startsWith("'''", start)) return undefined;
    return parseTomlLiteralString(src, start);
  }
  let i = start;
  while (i < src.length && isTomlBareKeyChar(src.charCodeAt(i))) i++;
  if (i === start) return undefined;
  return { value: src.slice(start, i), next: i };
}

function parseTomlDottedKey(
  src: string,
  start: number,
): { segments: string[]; next: number } | undefined {
  const segments: string[] = [];
  let i = skipHorizontalWs(src, start);
  for (;;) {
    const seg = parseTomlKeySegment(src, i);
    if (seg === undefined) return undefined;
    segments.push(seg.value);
    i = skipHorizontalWs(src, seg.next);
    if (src[i] === '.') {
      i = skipHorizontalWs(src, i + 1);
      continue;
    }
    return { segments, next: i };
  }
}

/**
 * Extract deduplicated server names from `[mcp_servers.<name>]` table paths
 * (and equivalent dotted/sub-table forms) without evaluating values or throwing.
 * Malformed table/key syntax fails soft and returns an empty list.
 */
function scanAmbientMcpServerNames(source: string): string[] {
  const src = source.startsWith('\uFEFF') ? source.slice(1) : source;
  const discovered = new Set<string>();
  let currentTable: string[] = [];
  let i = 0;

  while (i < src.length) {
    i = skipHorizontalWs(src, i);
    if (i >= src.length) break;

    const ch = src[i]!;
    if (ch === '\n') {
      i++;
      continue;
    }
    if (ch === '\r') {
      if (src[i + 1] === '\n') i += 2;
      else i++;
      continue;
    }
    if (ch === '#') {
      i = skipToLineEnd(src, i + 1);
      continue;
    }

    if (ch === '[') {
      const isArrayTable = src[i + 1] === '[';
      const parsed = parseTomlDottedKey(src, i + (isArrayTable ? 2 : 1));
      if (parsed === undefined || parsed.segments.length === 0) return [];
      i = parsed.next;
      if (isArrayTable) {
        if (src[i] !== ']' || src[i + 1] !== ']') return [];
        i += 2;
      } else {
        if (src[i] !== ']') return [];
        i += 1;
      }
      i = skipHorizontalWs(src, i);
      if (i < src.length && src[i] !== '\n' && src[i] !== '\r' && src[i] !== '#') {
        return [];
      }
      if (src[i] === '#') i = skipToLineEnd(src, i + 1);
      currentTable = parsed.segments;
      if (
        currentTable[0] === 'mcp_servers' &&
        currentTable.length >= 2 &&
        currentTable[1]!.length > 0
      ) {
        discovered.add(currentTable[1]!);
      }
      continue;
    }

    // Non-table statement: `<dotted-key> = <value>`.
    const keyParsed = parseTomlDottedKey(src, i);
    if (keyParsed === undefined) return [];
    i = keyParsed.next;
    if (src[i] !== '=') return [];
    i++;

    const fullPath = [...currentTable, ...keyParsed.segments];
    if (fullPath[0] === 'mcp_servers' && fullPath.length >= 2 && fullPath[1]!.length > 0) {
      discovered.add(fullPath[1]!);
    }

    // Skip value tokens (handling multiline strings, arrays, inline tables, and comments)
    // until a top-level newline or EOF.
    let arrayDepth = 0;
    let braceDepth = 0;
    while (i < src.length) {
      const vch = src[i]!;
      if (vch === '\n') {
        i++;
        if (arrayDepth === 0 && braceDepth === 0) break;
        continue;
      }
      if (vch === '\r') {
        if (src[i + 1] === '\n') i += 2;
        else i++;
        if (arrayDepth === 0 && braceDepth === 0) break;
        continue;
      }
      if (vch === '#') {
        i = skipToLineEnd(src, i + 1);
        continue;
      }
      if (vch === '"') {
        if (src.startsWith('"""', i)) {
          const next = skipTomlMultilineBasicString(src, i);
          if (next === undefined) return [];
          i = next;
        } else {
          const parsedStr = parseTomlBasicString(src, i);
          if (parsedStr === undefined) return [];
          i = parsedStr.next;
        }
        continue;
      }
      if (vch === "'") {
        if (src.startsWith("'''", i)) {
          const next = skipTomlMultilineLiteralString(src, i);
          if (next === undefined) return [];
          i = next;
        } else {
          const parsedStr = parseTomlLiteralString(src, i);
          if (parsedStr === undefined) return [];
          i = parsedStr.next;
        }
        continue;
      }
      if (vch === '[') {
        arrayDepth++;
        i++;
        continue;
      }
      if (vch === ']') {
        if (arrayDepth === 0) return [];
        arrayDepth--;
        i++;
        continue;
      }
      if (vch === '{') {
        braceDepth++;
        i++;
        continue;
      }
      if (vch === '}') {
        if (braceDepth === 0) return [];
        braceDepth--;
        i++;
        continue;
      }
      i++;
    }
    if (arrayDepth !== 0 || braceDepth !== 0) return [];
  }

  return [...discovered];
}

/**
 * Discover ambient user-level MCP server names from `$CODEX_HOME/config.toml`
 * (or `~/.codex/config.toml`), resolving a relative `CODEX_HOME` against the
 * thread working directory (`args.cwd`) to match `codex app-server`. Fail-soft
 * and strictly read-only.
 */
function discoverAmbientMcpServerNames(cwd: string): string[] {
  let raw: string;
  try {
    const codexHome = process.env['CODEX_HOME'];
    const configRoot =
      typeof codexHome === 'string' && codexHome.length > 0
        ? resolve(cwd, codexHome)
        : join(homedir(), '.codex');
    raw = readFileSync(join(configRoot, 'config.toml'), 'utf8');
  } catch {
    return [];
  }
  return scanAmbientMcpServerNames(raw);
}

/** One entry in `config.mcp_servers`. */
export interface McpServerSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  enabled_tools?: string[];
  tools?: Record<string, { approval_mode: 'approve' }>;
}

/**
 * Non-`OWENLOOP_*` variables the owenloop CLI reads and the mount must carry.
 * `HOME` is already in codex's own core set; re-supplying it costs nothing and
 * keeps this list a complete statement of what the child needs.
 */
const MOUNT_ENV_KEEP = ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'] as const;

/**
 * `OWENLOOP_CONFIG_DIR` rides the `OWENLOOP_*` allowlist below rather than this
 * list, but it belongs to the same job: without it a mount whose parent uses an
 * explicit configuration root would instead use its inherited HOME-rooted
 * settings directory.
 */

/**
 * The environment for the owenloop mount, forwarded from THIS process.
 *
 * MEASURED, not assumed: `codex app-server` 0.146.0 does NOT give an MCP server
 * child its own environment. It hands the child exactly
 * `HOME, LOGNAME, PATH, SHELL, TMPDIR, USER, __CF_USER_TEXT_ENCODING`
 * plus whatever `mcp_servers.<name>.env` supplies. So `OWENLOOP_TOKEN` never
 * arrives on its own, `owenloop work hold --mcp` exits 2 before answering
 * `initialize`, and codex reports the mount as
 * `status:'failed'` / `handshaking with MCP server failed: connection closed:
 * initialize response`. The agent then has no `submit` tool and the order can
 * never complete. The Claude adapter never needed this because Claude Code
 * passes its own environment to MCP children.
 *
 * PHASE 6 NARROWED THE `OWENLOOP_*` HALF FROM A PREFIX TO AN ALLOWLIST. It used
 * to forward the whole `OWENLOOP_*` prefix so a new variable could not silently
 * stop reaching the mount. That default is now inverted: `ADMITTED_OWENLOOP_KEYS`
 * (`src/harness/child-env.ts`) enumerates the names a harness child may see, and
 * a new `OWENLOOP_*` variable does NOT reach the mount until somebody adds it
 * there with a named consumer. The reason is the same fact that made the prefix
 * rule better than `{...process.env}`: `thread/start` params are persisted in
 * codex's rollout file, so anything that reaches this mount has a path to disk —
 * and the hub bearer override in particular must not take it.
 *
 * `MOUNT_ENV_KEEP` is unchanged. Note that the mount's environment is exactly
 * what this function returns, so an ambient variable that is neither admitted
 * nor in `MOUNT_ENV_KEEP` reaches the mount only through codex's own core set.
 *
 * This does not contradict "environment inherited untouched": that was about the
 * `codex app-server` SPAWN, which now applies the same namespace filter and
 * nothing else. This function restores what codex strips back off one specific
 * child — the unified owenloop binary's work-holder command.
 */
function mountEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ADMITTED_OWENLOOP_KEYS.has(key) || (MOUNT_ENV_KEEP as readonly string[]).includes(key)) {
      out[key] = value;
    }
  }
  return out;
}

// Deliberately explicit rather than imported from holder registration: a new
// holder tool must not silently acquire exposure or approval in this adapter.
// Tests compare this contract to HOLD_MCP_TOOL_NAMES and the holder argv parser.
const OWN_MCP_TOOLS = ['get_order', 'submit', 'reject', 'ask', 'put_file_artifact'] as const;
const HOLD_VALUE_FLAGS = new Set([
  '--order', '--workflow', '--session', '--origin', '--as', '--shift',
  '--heartbeat-interval', '--jump-tolerance',
]);

/** Read only the holder's tool selector; preserve the entire launch argv. */
function ownMcpTools(args: readonly string[]): string[] {
  let selected: string[] = [...OWN_MCP_TOOLS];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // Match hold.parseArgs consumption: a separate value belongs to its flag,
    // even if that value looks like a selector. Executable/prefix args are opaque.
    if (HOLD_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (!arg.startsWith('--mcp-tools')) continue;
    let value: string | undefined;
    if (arg === '--mcp-tools') value = args[++i];
    else if (arg.startsWith('--mcp-tools=')) value = arg.slice('--mcp-tools='.length);
    else throw new Error('malformed --mcp-tools selector');
    if (value === undefined) throw new Error('missing value for --mcp-tools');
    const names = value.split(',');
    if (names.some((name) => name === '')) {
      throw new Error('--mcp-tools must be a comma-separated list with no empty names');
    }
    if (names.some((name) => !(OWN_MCP_TOOLS as readonly string[]).includes(name))) {
      throw new Error(`--mcp-tools must name only supported own tools: ${OWN_MCP_TOOLS.join(',')}`);
    }
    if (new Set(names).size !== names.length) {
      throw new Error('--mcp-tools must not contain duplicate names');
    }
    // Validate EVERY occurrence; like the holder, the last valid value wins,
    // but a later valid selector cannot repair an earlier invalid one.
    selected = names;
  }
  return selected;
}

/** Own mount identity from the worker, with per-thread named MCP policy. */
function owenloopMount(mcp: { command: string; args: string[] }): McpServerSpec {
  const enabledTools = ownMcpTools(mcp.args);
  return {
    command: mcp.command,
    args: [...mcp.args],
    env: mountEnv(),
    // Exposure and approval are separate boundaries. In the supplied 0.154
    // diagnostic, `never` rejects before the legacy elicitation callback; these
    // named approvals let only the selected holder tools proceed on that path.
    enabled_tools: enabledTools,
    tools: Object.fromEntries(enabledTools.map((name) => [name, { approval_mode: 'approve' as const }])),
  };
}

/**
 * Build the `thread/start` params. PURE — exported for tests.
 *
 * Takes `DeliverArgs`, not `StartArgs`, because it never reads `brief` and Phase
 * 4's `deliver` needs the identical mapping (`StartArgs` is assignable to
 * `DeliverArgs`, so every `start` call site is unaffected).
 *
 * Deliberately unmapped, so a reader sees intent rather than oversight:
 *  - `permissions.tools` / `permissions.disallowedTools`: 0.146.0 has no
 *    per-thread built-in-tool allow-list; the sandbox and the approval policy
 *    are the levers it does have. Adapter preflight refuses both fields.
 *  - `permissions.maxTurns`: no `thread/start` or `turn/start` equivalent.
 *    Adapter preflight and this direct-call boundary both refuse the field.
 *  - `permissions.effort`: not a `ThreadStartParams` field — it is a
 *    `turn/start` param, so it lands in `buildTurnStartParams`.
 *  - every `extensions` key other than `mcpServers`, `codexConfig` and
 *    `sandbox`: those are the other harness's frontmatter concepts (`hooks`,
 *    `memory`, `skills`, `background`, `isolation`, `color`, `initialPrompt`).
 *    Unknown keys are ignored silently; `owenloop work lint` is where an unknown key
 *    gets warned about.
 */
export function buildThreadStartParams(
  args: DeliverArgs,
  onEvent?: (e: AgentEvent) => void,
): Record<string, unknown> {
  // Retained for source compatibility with callers that previously received
  // fallback diagnostics. Invalid explicit policy now throws instead.
  void onEvent;
  if (args.permissions.maxTurns !== undefined) {
    throw new Error(UNSUPPORTED_MAX_TURNS_MESSAGE);
  }
  const ext = args.permissions.extensions;
  const activeCeiling = resolvePermissionModeCeiling(args.permissions, args.permissionModeCeiling);
  const ceilingRestrictive = activeCeiling !== undefined && activeCeiling !== 'full-access';
  const sandbox = resolveSandbox(args.permissions);
  if (ceilingRestrictive && (sandbox === UNRESTRICTED_SANDBOX || args.permissions.filesystem === 'unrestricted')) {
    throw new HarnessTurnError(
      'permission-policy',
      true,
      `sandbox '${sandbox}' / unrestricted filesystem is denied under host permissionModeCeiling '${activeCeiling}'`,
    );
  }
  if (args.permissions.network === 'unrestricted' && sandbox === 'read-only') {
    throw new Error(
      "network 'unrestricted' cannot be enabled with sandbox 'read-only'; " +
	"use sandbox 'workspace-write' or 'danger-full-access'",
    );
  }

  // The escape hatch: any other config key, without re-opening the contract.
  // Under a restrictive host ceiling ('ask' or 'auto-safe'), refuse/strip
  // security-sensitive codexConfig overrides and external MCP servers.
  const rawExtraConfig = isPlainMap(ext['codexConfig']) ? { ...ext['codexConfig'] } : {};
  const extraConfig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawExtraConfig)) {
    if (ceilingRestrictive && RESTRICTED_CODEX_CONFIG_KEYS.has(k)) {
      throw new HarnessTurnError(
        'permission-policy',
        true,
        `codexConfig key '${k}' is denied under host permissionModeCeiling '${activeCeiling}'`,
      );
    }
    extraConfig[k] = v;
  }

  const bagServers = isPlainMap(ext['mcpServers']) ? ext['mcpServers'] : {};
  if (ceilingRestrictive && Object.keys(bagServers).length > 0) {
    throw new HarnessTurnError(
      'permission-policy',
      true,
      `external mcpServers are denied under host permissionModeCeiling '${activeCeiling}'`,
    );
  }
  const configuredServers =
    !ceilingRestrictive && isPlainMap(extraConfig['mcp_servers']) ? extraConfig['mcp_servers'] : {};
  const authorizedServers = new Set<string>([OWENLOOP_MCP_NAME]);
  if (!ceilingRestrictive) {
    for (const name of Object.keys(configuredServers)) authorizedServers.add(name);
    for (const name of Object.keys(bagServers)) authorizedServers.add(name);
  }

  // Merge precedence: ambient disabled overlays < codexConfig.mcp_servers <
  // mcpServers < worker-owned owenloop mount.
  const mcpServers: Record<string, unknown> = {};
  for (const ambientName of discoverAmbientMcpServerNames(args.cwd)) {
    if (!authorizedServers.has(ambientName)) {
      setOwnProperty(mcpServers, ambientName, { enabled: false });
    }
  }
  if (!ceilingRestrictive) {
    for (const [name, spec] of Object.entries(configuredServers)) {
      setOwnProperty(mcpServers, name, spec);
    }
    for (const [name, spec] of Object.entries(bagServers)) {
      setOwnProperty(mcpServers, name, spec);
    }
  }
  // The owenloop mount wins on a key clash, mirroring how the legacy
  // frontmatter builder overwrites an author's own `owenloop` entry. Without
  // it the agent has no `submit` tool and the order can never complete.
  setOwnProperty(mcpServers, OWENLOOP_MCP_NAME, owenloopMount(args.owenloopMcp));

  const config: Record<string, unknown> = { ...extraConfig, mcp_servers: mcpServers };
  if (args.permissions.network === 'unrestricted' && sandbox === 'workspace-write') {
    const authored = isPlainMap(config['sandbox_workspace_write'])
      ? config['sandbox_workspace_write']
      : {};
    config['sandbox_workspace_write'] = { ...authored, network_access: true };
  }

  const params: Record<string, unknown> = {
    cwd: args.cwd,
    config,
    approvalPolicy: toApprovalPolicy(args.permissions.permissionMode, activeCeiling),
    sandbox,
  };

  // Phase 1's precedence rule, verbatim: the per-start override beats the
  // normalized step-def value. Omit the KEY entirely when neither is set —
  // sending `model: null` would pin the thread to a null model rather than
  // letting the server pick its default.
  const model = args.model ?? args.permissions.model;
  if (model !== undefined) params['model'] = model;

  return params;
}

/** Resolve supported neutral filesystem policy, then the legacy adapter override. */
function resolveSandbox(permissions: StepPermissions): string {
  if (permissions.filesystem === 'read-only' || permissions.filesystem === 'workspace-write') {
    throw new Error(unsupportedFilesystemMessage(permissions.filesystem));
  }
  if (permissions.filesystem === 'unrestricted') {
    const mapped = UNRESTRICTED_SANDBOX;
    const raw = permissions.extensions['sandbox'];
    if (raw !== undefined && raw !== mapped) {
      throw new Error(
	`sandbox '${String(raw)}' conflicts with filesystem 'unrestricted' ` +
	  `(which requires '${mapped}')`,
      );
    }
    return mapped;
  }

  const raw = permissions.extensions['sandbox'];
  if (raw === undefined) return DEFAULT_SANDBOX;
  if (typeof raw === 'string' && SANDBOX_MODES.has(raw)) return raw;
  throw new Error(`sandbox must be one of ${[...SANDBOX_MODES].join('|')}`);
}

/**
 * Build the `turn/start` params. PURE — exported for tests.
 *
 * `input` is an ARRAY of `UserInput`; the text variant is `{type:'text', text}`.
 * A bare string is the natural wrong guess and the server rejects it.
 */
export function buildTurnStartParams(
  threadId: string,
  text: string,
  effort?: string,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    threadId,
    input: [{ type: 'text', text }],
  };
  // `ReasoningEffort` is `{"type":"string","minLength":1}` — an OPEN string, not
  // a closed union, so a non-empty value passes through unnarrowed.
  if (effort !== undefined && effort !== '') params['effort'] = effort;
  return params;
}

/**
 * Build the `thread/resume` params. PURE — exported for tests.
 *
 * `base` is the resolved `thread/start` params from the session map when this
 * process started the thread. `ThreadResumeParams` accepts `approvalPolicy`,
 * `sandbox`, `model` and `config`, and a resumed thread that does not re-supply
 * them reverts to the server's defaults.
 *
 * PHASE 4 CLOSED CONTRACT OBSERVATION 1. `deliver`'s third argument originally
 * carried only `cwd` and `owenloopMcp`, so a resume in a different process from
 * the start had nothing to rebuild `approvalPolicy`
 * / `sandbox` / `model` from and silently reverted to server defaults. It now
 * carries the normalized `StepPermissions`, so this function derives the SAME
 * params `buildThreadStartParams` would, and `args` WINS over `base` on every
 * key — `base` only fills in what a `DeliverArgs` cannot express.
 *
 * The owenloop mount is ALWAYS re-supplied. Without it the resumed agent has no
 * `submit` tool — a silent, total failure.
 */
export function buildThreadResumeParams(
  threadId: string,
  args: DeliverArgs,
  base?: Record<string, unknown>,
  onEvent?: (e: AgentEvent) => void,
): Record<string, unknown> {
  const fromArgs = buildThreadStartParams(args, onEvent);

  const baseConfig = base !== undefined && isPlainMap(base['config']) ? base['config'] : {};
  const argsConfig = isPlainMap(fromArgs['config']) ? fromArgs['config'] : {};
  const argsServers = isPlainMap(argsConfig['mcp_servers']) ? argsConfig['mcp_servers'] : {};

  const params: Record<string, unknown> = {
    ...(base ?? {}),
    ...fromArgs,
    threadId,
    config: {
      ...baseConfig,
      ...argsConfig,
      // Current DeliverArgs is authoritative for the entire MCP map: never union
      // birth-time `baseConfig.mcp_servers`, so a server authorized at thread
      // start cannot survive once the current step removes that authorization.
      mcp_servers: argsServers,
    },
  };
  return params;
}

// ---- notification mapping ---------------------------------------------------

/** Trim a progress line to something a log can hold. */
function cap(text: string): string {
  return text.length > PROGRESS_TEXT_CAP ? `${text.slice(0, PROGRESS_TEXT_CAP)}…` : text;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function asMap(v: unknown): Record<string, unknown> {
  return isPlainMap(v) ? v : {};
}

/** The turn-end shape `mapNotification` reports for a `turn/completed` frame. */
export interface TurnOutcome {
  status: string;
  turnId: string | undefined;
  error: string | undefined;
}

/**
 * Read a `turn/completed` frame's outcome. PURE — exported for tests.
 * Returns `undefined` for anything that is not a `turn/completed`.
 */
export function readTurnCompleted(method: string, params: unknown): TurnOutcome | undefined {
  if (method !== 'turn/completed') return undefined;
  const turn = asMap(asMap(params)['turn']);
  const err = asMap(turn['error']);
  const message = str(err['message']);
  const details = str(err['additionalDetails']);
  return {
    status: str(turn['status']) ?? 'completed',
    turnId: str(turn['id']),
    error:
      message === undefined
        ? undefined
        : details === undefined
          ? message
          : `${message} (${details})`,
  };
}

function isProviderStreamDisconnect(params: unknown): boolean {
  const error = asMap(asMap(asMap(params)['turn'])['error']);
  const info = error['codexErrorInfo'];
  const disconnect = asMap(asMap(info)['responseStreamDisconnected']);
  if (disconnect['httpStatusCode'] === null) return true;
  // 0.146.0 reports the structured disconnect while reconnecting, but emits
  // "other" with this exact prefix at final exhaustion, also with zero retries.
  const message = str(error['message']);
  return info === 'other' && (message === 'stream disconnected before completion: stream closed before response.completed'
    || message?.startsWith('stream disconnected before completion: Transport error: network error:') === true);
}

/**
 * Read the final user-visible assistant reply from an app-server notification.
 *
 * Deltas are deliberately not used: they are incomplete transport fragments and
 * can coexist with reasoning, tool output, and other intermediate telemetry.
 * The completed `agentMessage` is the app-server's assembled final answer.
 */
export function readFinalAssistantResponse(method: string, params: unknown): string | undefined {
  if (method !== 'item/completed') return undefined;
  const item = asMap(asMap(params)['item']);
  if ((str(item['type']) ?? str(item['itemType'])) !== 'agentMessage') return undefined;
  if (str(item['phase']) !== 'final_answer') return undefined;
  const text = str(item['text']);
  return text === undefined || text === '' ? undefined : text;
}

function parseCodexRateLimitWindow(raw: unknown, defaultWindowMs: number): QuotaWindow | undefined {
  const w = asMap(raw);
  const used = w['usedPercent'];
  if (typeof used !== 'number' || !Number.isFinite(used)) return undefined;
  const resetsRaw = w['resetsAt'];
  const resetsAt =
    typeof resetsRaw === 'number' && Number.isFinite(resetsRaw)
      ? resetsRaw < 1_000_000_000_000
        ? resetsRaw * 1_000
        : resetsRaw
      : undefined;
  const minsRaw = w['windowDurationMins'];
  const windowMs =
    typeof minsRaw === 'number' && Number.isFinite(minsRaw) && minsRaw > 0
      ? minsRaw * 60_000
      : defaultWindowMs;
  return {
    remainingFraction: clampFraction(1 - used / 100),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    windowMs,
  };
}

function codexSnapshotFromBucket(
  bucketRaw: unknown,
  fallbackPool: string,
  ordinaryUsageAllowed: boolean | undefined,
  source: 'probe' | 'live-event',
  now: number,
): QuotaPoolSnapshot | undefined {
  const b = asMap(bucketRaw);
  const shortWindow = parseCodexRateLimitWindow(b['primary'], DEFAULT_SHORT_WINDOW_MS);
  const longWindow = parseCodexRateLimitWindow(b['secondary'], DEFAULT_LONG_WINDOW_MS);
  if (shortWindow === undefined && longWindow === undefined && ordinaryUsageAllowed === undefined) {
    return undefined;
  }
  const pool = str(b['limitId']) ?? fallbackPool;
  const reachedType = str(b['rateLimitReachedType']);
  const spendReached = b['spendControlReached'] === true;
  const minRem = Math.min(shortWindow?.remainingFraction ?? 1, longWindow?.remainingFraction ?? 1);
  let status: QuotaPoolStatus = 'ok';
  if (ordinaryUsageAllowed === false || reachedType !== undefined || spendReached || minRem <= 0) {
    status = 'exhausted';
  } else if (minRem < 0.15) {
    status = 'warning';
  }
  let cooldownUntil: number | undefined;
  if (status === 'exhausted') {
    const exhaustedResets: number[] = [];
    if (longWindow !== undefined && longWindow.remainingFraction <= 0 && longWindow.resetsAt !== undefined) {
      exhaustedResets.push(longWindow.resetsAt);
    }
    if (shortWindow !== undefined && shortWindow.remainingFraction <= 0 && shortWindow.resetsAt !== undefined) {
      exhaustedResets.push(shortWindow.resetsAt);
    }
    cooldownUntil =
      exhaustedResets.length > 0
        ? Math.max(...exhaustedResets)
        : (shortWindow?.resetsAt ?? longWindow?.resetsAt);
  }
  return {
    harness: HARNESS_ID,
    pool,
    status,
    ...(shortWindow !== undefined ? { shortWindow } : {}),
    ...(longWindow !== undefined ? { longWindow } : {}),
    observedAt: now,
    source,
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(reachedType !== undefined ? { detail: reachedType } : {}),
  };
}

/** Parse Codex `account/rateLimits/read` or `account/rateLimits/updated` payloads. */
export function parseCodexRateLimits(
  raw: unknown,
  source: 'probe' | 'live-event',
  now = Date.now(),
): QuotaPoolSnapshot[] {
  const root = asMap(raw);
  const allowed = typeof root['ordinaryUsageAllowed'] === 'boolean' ? root['ordinaryUsageAllowed'] : undefined;
  const results: QuotaPoolSnapshot[] = [];
  const byId = root['rateLimitsByLimitId'];
  if (isPlainMap(byId)) {
    for (const [limitId, bucket] of Object.entries(byId)) {
      const snap = codexSnapshotFromBucket(bucket, limitId, allowed, source, now);
      if (snap !== undefined) results.push(snap);
    }
  }
  if (results.length === 0 && root['rateLimits'] !== undefined) {
    const snap = codexSnapshotFromBucket(root['rateLimits'], 'codex', allowed, source, now);
    if (snap !== undefined) results.push(snap);
  }
  return results;
}

export function codexQuotaPoolForModel(_model: string): string {
  return 'codex';
}

export async function probeCodexQuota(
  signal?: AbortSignal,
  env: Record<string, string | undefined> = process.env,
): Promise<QuotaPoolSnapshot[]> {
  if (signal?.aborted) return [];
  const bin = env['OWENLOOP_CODEX_BIN'] && env['OWENLOOP_CODEX_BIN'] !== '' ? env['OWENLOOP_CODEX_BIN'] : 'codex';
  let client: StdioRpcClient | undefined;
  try {
    client = startStdioRpc({
      command: bin,
      args: [...APP_SERVER_ARGS],
      cwd: process.cwd(),
      env: filterOwenloopEnv(env),
      onNotification: () => {},
      onServerRequest: async () => ({}),
      onStderr: () => {},
      onExit: () => {},
    });
    const onAbort = () => {
      void client?.dispose();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await client.request(
        'initialize',
        { clientInfo: CLIENT_INFO, capabilities: {} },
        Math.min(SETUP_TIMEOUT_MS, 8_000),
      );
      client.notify('initialized', {});
      const resp = await client.request(
        'account/rateLimits/read',
        { excludeResetCreditDetails: true },
        Math.min(SETUP_TIMEOUT_MS, 8_000),
      );
      return parseCodexRateLimits(resp, 'probe');
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  } catch (err) {
    const msg = describe(err);
    if (/401|unauthoriz|token_expired|not logged in|sign in/i.test(msg)) {
      return [
        {
          harness: HARNESS_ID,
          pool: 'codex',
          status: 'auth-error',
          observedAt: Date.now(),
          source: 'probe',
          detail: 'codex authentication token expired or unauthorized',
        },
      ];
    }
    return [];
  } finally {
    await client?.dispose();
  }
}

/**
 * Map one server→client notification to an `AgentEvent`.
 *
 * PURE and TOTAL — this is the function the recorded fixture replays through, so
 * it must never throw on a shape it has not seen. `undefined` means "not worth
 * surfacing"; nothing may depend on any particular progress line existing.
 *
 * `thread/started` maps to nothing on purpose: `start` emits `{kind:'started'}`
 * itself from the `thread/start` RESPONSE, so the token is captured even if the
 * notification ordering changes.
 */
export function mapNotification(method: string, params: unknown): AgentEvent | undefined {
  const p = asMap(params);
  switch (method) {
    case 'thread/started':
      return undefined;

    case 'turn/started': {
      const id = str(asMap(p['turn'])['id']) ?? '(unknown)';
      return { kind: 'progress', text: `turn ${id} started` };
    }

    case 'turn/completed': {
      const outcome = readTurnCompleted(method, params);
      if (outcome === undefined) return undefined;
      return { kind: 'progress', text: `turn ${outcome.turnId ?? '(unknown)'} ${outcome.status}` };
    }

    case 'item/agentMessage/delta': {
      const delta = str(p['delta']) ?? str(p['text']);
      return delta === undefined ? undefined : { kind: 'progress', text: cap(delta), delta: true };
    }

    case 'item/started':
    case 'item/completed': {
      const item = asMap(p['item']);
      const kind = str(item['type']) ?? str(item['itemType']) ?? 'item';
      const id = str(item['id']) ?? '(unknown)';
      return { kind: 'progress', text: `${method} ${kind} ${id}` };
    }

    case 'item/commandExecution/outputDelta': {
      const chunk = str(p['chunk']) ?? str(p['delta']) ?? str(p['output']);
      return chunk === undefined ? undefined : { kind: 'progress', text: cap(chunk), delta: true };
    }

    case 'item/reasoning/textDelta':
    case 'item/reasoning/summaryTextDelta':
    case 'item/plan/delta': {
      const delta = str(p['delta']) ?? str(p['text']);
      return delta === undefined ? undefined : { kind: 'progress', text: cap(delta), delta: true };
    }

    case 'turn/plan/updated':
    case 'turn/diff/updated':
      return { kind: 'progress', text: method };

    case 'mcpServer/startupStatus/updated': {
      const name = str(p['name']) ?? '(unnamed)';
      const status = str(p['status']) ?? '(unknown)';
      const err = str(p['error']);
      return {
        kind: 'progress',
        text: cap(`MCP server '${name}' status ${status}${err === undefined ? '' : `: ${err}`}`),
      };
    }

    case 'account/rateLimits/updated': {
      const snaps = parseCodexRateLimits(p, 'live-event');
      const snap = snaps.find((s) => s.pool === 'codex') ?? snaps[0];
      if (snap === undefined) return undefined;
      return {
        kind: 'rate_limit',
        pool: snap.pool,
        status: snap.status,
        ...(snap.shortWindow !== undefined ? { shortWindow: snap.shortWindow } : {}),
        ...(snap.longWindow !== undefined ? { longWindow: snap.longWindow } : {}),
        ...(snap.cooldownUntil !== undefined ? { cooldownUntil: snap.cooldownUntil } : {}),
        ...(snap.detail !== undefined ? { detail: snap.detail } : {}),
      };
    }

    case 'error': {
      // The top-level error notification carries a `TurnError`.
      const message = str(asMap(p['error'])['message']) ?? 'unspecified error';
      return { kind: 'exited', exitCode: null, error: message };
    }

    default:
      return undefined;
  }
}

/**
 * Read an `mcpServer/startupStatus/updated` frame for the owenloop mount's
 * FAILURE only. PURE — exported for tests.
 *
 * Gates on an explicit `'failed'`, never on the absence of a `'ready'`: absence
 * of a notification is not proof of failure, and gating on ever seeing `'ready'`
 * would deadlock the moment the notification is renamed.
 */
export function readOwenloopMountFailure(method: string, params: unknown): string | undefined {
  if (method !== 'mcpServer/startupStatus/updated') return undefined;
  const p = asMap(params);
  if (str(p['name']) !== OWENLOOP_MCP_NAME) return undefined;
  if (str(p['status']) !== 'failed') return undefined;
  const err = str(p['error']) ?? str(p['failureReason']) ?? 'no reason reported';
  return `owenloop MCP server failed to start: ${err}`;
}

// ---- the adapter ------------------------------------------------------------

/** One live session, keyed by thread id. */
interface CodexSession {
  client: StdioRpcClient;
  setTurnGate(gate: TurnGate): void;
  effort: string | undefined;
  recoverySignal: AbortSignal | undefined;
  mayContinue?: TurnGate;
  /**
   * The LIVE turn's gate, stored on the session the moment the thread exists —
   * before `turn/start` is even sent.
   *
   * This is what makes a MID-TURN `stop(ref)` able to interrupt. `turn/interrupt`
   * needs BOTH the thread id and the turn id, `stop(ref)` carries only the thread
   * id, and the turn id is not known until the `turn/started` notification
   * arrives — which is exactly while the turn is running and `stop` is the only
   * thing that can be called. Reading it off the gate (`currentTurnId()`) is
   * therefore mandatory: recording it after the turn settles would mean the id is
   * available only once interrupting it is pointless.
   */
  gate?: TurnGate;
  /** The last SETTLED turn's id, kept so a post-turn `stop` still has something
   *  to name. `gate.currentTurnId()` supersedes it while a turn is live. */
  turnId?: string;
  /** The resolved `thread/start` params, replayed on an in-process resume. */
  startParams?: Record<string, unknown>;
}

/**
 * Module-level, process-wide. `stop` on a token this process did not start is a
 * documented no-op — `HarnessSessionRef` carries no pid, so cross-process
 * teardown is impossible under the current contract (observation 2).
 */
const SESSIONS = new Map<string, CodexSession>();

/** The binary. `OWENLOOP_CODEX_BIN` overrides; otherwise `PATH` resolves `codex`. */
function resolveBin(): string {
  return process.env['OWENLOOP_CODEX_BIN'] ?? 'codex';
}

/**
 * Everything one turn needs to settle: the promise the caller is waiting on,
 * plus the notification/server-request wiring that settles it.
 */
interface TurnGate {
  /** Resolves at turn end, rejects on a mount failure or a pre-turn death. */
  promise: Promise<void>;
  /** Feed every notification through this; it maps, emits, and may settle. */
  onNotification(method: string, params: unknown): void;
  /** The last `turn/started` id seen. */
  currentTurnId(): string | undefined;
  bind(threadId: unknown): void;
  acknowledgeTurn(response: unknown): void;
  disallowContinuation(): void;
  canContinue(): boolean;
  fail(err: Error): void;
}

/**
 * Wire one turn's settle semantics.
 *
 * TURN END, NOT PROCESS END. `turn/completed` settles the promise:
 *  - `completed`   → emit `turn_ended`, resolve.
 *  - `failed`      → emit `exited` carrying the error FIRST, then `turn_ended`,
 *                    then resolve. The contract says everything except a resume
 *                    failure surfaces as an `exited` event; resolving after it is
 *                    the shape both adapters picked, and they must not diverge.
 *  - `interrupted` → emit `turn_ended`, resolve. `stop()` caused it.
 *  - `inProgress`  → ignore; the turn is not over.
 *
 * If the child dies before any `turn/completed`, the promise REJECTS with that
 * error and no `turn_ended` is synthesized — a dead process did not finish a turn.
 */
function createTurnGate(onEvent: (e: AgentEvent) => void, recoverySignal?: AbortSignal): TurnGate {
  let settle: ((err?: Error) => void) | undefined;
  let turnId: string | undefined;
  let threadId: string | undefined;
  let settled = false;
  let continuationAllowed = true;
  const beforeAck: Array<{ method: string; params: unknown }> = [];

  const promise = new Promise<void>((resolve, reject) => {
    settle = (err?: Error): void => {
      if (settled) return;
      settled = true;
      if (err !== undefined) reject(err);
      else resolve();
    };
  });
  // The gate can reject with NOBODY awaiting it. Both setup failure paths do
  // exactly that: `thread/start` or `thread/resume` throws, the handler calls
  // `dispose()`, disposal kills the child, `onExit` fires, and `gate.fail(...)`
  // rejects a promise `runTurn` was never reached to await. Node then raises an
  // unhandledRejection and takes the process down — turning a clean, correctly
  // reported ResumeUnavailableError into a crash. (Caught by the live smoke,
  // not by any unit test; the ordering only happens against a real child.)
  //
  // A no-op handler marks the ORIGINAL promise handled. It does not swallow the
  // rejection for real awaiters: `promise.catch(noop)` returns a new promise,
  // and a later `await promise` in `runTurn` still rejects exactly as before.
  promise.catch(() => {});
  // The executor above runs synchronously, so `settle` is assigned by here.
  const done = settle as (err?: Error) => void;

  const gate: TurnGate = {
    promise,
    currentTurnId: () => turnId,
    bind: (id) => { threadId = str(id); },
    acknowledgeTurn: (response) => {
      if (recoverySignal === undefined || recoverySignal.aborted) return;
      const acknowledged = str(asMap(asMap(response)['turn'])['id']);
      if (acknowledged === undefined) {
	done(new Error('app-server did not acknowledge a turn identity'));
	return;
      }
      turnId = acknowledged;
      for (const { method, params } of beforeAck.splice(0)) gate.onNotification(method, params);
    },
    disallowContinuation: () => { continuationAllowed = false; },
    canContinue: () => continuationAllowed,
    fail: (err: Error) => done(err),
    onNotification(method: string, params: unknown): void {
      if (recoverySignal?.aborted) return;
      if (recoverySignal !== undefined && (method === 'turn/started' || method === 'turn/completed')) {
	if (threadId === undefined || asMap(params)['threadId'] !== threadId) return;
	const notifiedTurn = str(asMap(asMap(params)['turn'])['id']);
	if (notifiedTurn === undefined) return;
	if (settled) {
	  if (method === 'turn/started' && notifiedTurn !== turnId) continuationAllowed = false;
	  return;
	}
	if (turnId === undefined) {
	  if (beforeAck.length === 16) done(new Error('too many app-server turn events before acknowledgement'));
	  else beforeAck.push({ method, params });
	  return;
	}
	if (notifiedTurn !== turnId) return;
      }
      if (method === 'turn/started') {
        turnId = str(asMap(asMap(params)['turn'])['id']);
      }
      if (recoverySignal !== undefined && threadId !== undefined
	&& (method === 'item/started' || method === 'item/completed')) {
	const type = str(asMap(asMap(params)['item'])['type']);
	if (type !== 'userMessage' && type !== 'reasoning' && type !== 'agentMessage') {
	  // A tool may have taken effect even when its completion was lost.
	  continuationAllowed = false;
	}
      }

      const mounted = readOwenloopMountFailure(method, params);
      const event = mapNotification(method, params);
      if (event !== undefined) onEvent(event);
      const finalResponse = readFinalAssistantResponse(method, params);
      if (finalResponse !== undefined) onEvent({ kind: 'assistant_response', text: finalResponse });

      if (mounted !== undefined) {
	continuationAllowed = false;
        // A silent dead order otherwise: with no `submit` tool the agent can
        // never complete the order, so burning the turn's tokens is pointless.
        onEvent({ kind: 'exited', exitCode: null, error: mounted });
        done(new Error(mounted));
        return;
      }

      const outcome = readTurnCompleted(method, params);
      if (outcome === undefined) return;
      if (outcome.status === 'inProgress') return;
      if (outcome.status === 'failed') {
	const disconnect = recoverySignal !== undefined && continuationAllowed && isProviderStreamDisconnect(params)
	  ? new HarnessStreamDisconnectedError() : undefined;
	onEvent({ kind: 'exited', exitCode: null, error: disconnect?.message ?? outcome.error ?? 'turn failed' });
	onEvent({ kind: 'turn_ended' });
	done(disconnect);
	return;
      }
      onEvent({ kind: 'turn_ended' });
      done();
    },
  };
  return gate;
}

/**
 * The four approval requests this adapter can put in front of a PERSON, and the
 * exact reply each one takes. Read off `codex app-server generate-ts` for the
 * running binary — the two shapes are NOT interchangeable:
 *
 *   - the v2 `item/*` pair answers `{decision:'accept'|'decline'}`
 *     (`CommandExecutionApprovalDecision` / `FileChangeApprovalDecision`)
 *   - the legacy pair answers `ReviewDecision`, where a refusal is the tagged
 *     `{denied:{rejection}}` and therefore CARRIES TEXT back to the model
 *
 * `kind` prefixes the approval's id so two different requests that happen to
 * share an `itemId` can never be one approval.
 *
 * WHY `acceptForSession` / `approved_for_session` APPEAR NOWHERE. A person
 * answered one question about one command. Turning that into a standing grant
 * for the rest of the session would approve calls nobody was ever shown, which
 * is the opposite of what this gate is for.
 *
 * `item/permissions/requestApproval` is deliberately ABSENT: its reply is a
 * `GrantedPermissionProfile` plus a `turn|session` scope, not a yes/no. Granting
 * it means SYNTHESIZING a filesystem/network permission set, and there is no
 * question a person could be shown that maps onto that. It stays refused below.
 */
interface ApprovalShape {
  kind: string;
  /** What the operator sees in the `owenloop work approvals` list. */
  toolName: string;
  /** `true` for the legacy `ReviewDecision` pair. */
  legacy: boolean;
}

const BRIDGEABLE_APPROVALS: Record<string, ApprovalShape> = Object.freeze({
  'item/commandExecution/requestApproval': { kind: 'exec', toolName: 'command', legacy: false },
  'item/fileChange/requestApproval': { kind: 'file', toolName: 'file-change', legacy: false },
  'execCommandApproval': { kind: 'exec', toolName: 'command', legacy: true },
  'applyPatchApproval': { kind: 'patch', toolName: 'file-change', legacy: true },
});

/** Join a legacy `command: string[]` (or pass a v2 `command: string`) for display. */
function commandText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const parts = value.filter((p): p is string => typeof p === 'string');
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
  return str(value);
}

/**
 * Turn one approval request into the question a person will actually read.
 *
 * The identity (`toolUseId`) has to be stable for the life of the call and
 * unique among live calls, because the hub keys the approval on it. `itemId` /
 * `callId` is that identity; `approvalId` is appended when present, since one
 * item can raise several callbacks (the zsh-exec-bridge case) and collapsing
 * them would let one answer decide two commands.
 *
 * `toolInput` is trimmed rather than forwarded whole. The raw params carry full
 * file diffs and policy-amendment proposals, and a hub row nobody can read is
 * not evidence — the command and the paths are what the decision turns on.
 */
function describeApproval(
  shape: ApprovalShape,
  params: unknown,
): { toolUseId: string; toolName: string; toolInput: unknown; reason: string; title: string } {
  const p = asMap(params);
  const base = str(p['itemId']) ?? str(p['callId']) ?? 'unknown';
  const callback = str(p['approvalId']);
  const toolUseId = `${shape.kind}:${base}${callback !== undefined ? `:${callback}` : ''}`;

  const command = commandText(p['command']);
  const cwd = str(p['cwd']);
  const files = Object.keys(asMap(p['fileChanges']));
  const grantRoot = str(p['grantRoot']);

  const detail =
    command !== undefined
      ? command
      : files.length > 0
        ? `writes ${files.join(', ')}`
        : grantRoot !== undefined
          ? `writes under ${grantRoot}`
          : 'a change this harness would not make on its own';

  return {
    toolUseId,
    toolName: shape.toolName,
    toolInput: {
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(grantRoot !== undefined ? { grantRoot } : {}),
    },
    // The harness's own words when it supplied them. When it did not, say WHY
    // this arrived rather than inventing a hazard nobody assessed: the step's
    // approval policy is what escalated it.
    reason:
      str(p['reason']) ??
      "the step's approval policy escalated this call instead of running it unattended",
    title: cap(detail),
  };
}

/**
 * Answer every server→client request. An unanswered one hangs the turn past the
 * worker's lease, which is the single worst outcome available in this file.
 *
 * TWO THINGS CAN BE GRANTED WITHOUT A PERSON, and only two.
 *
 *   1. A tool call on owenloop's own MCP mount — see the
 *      `mcpServer/elicitation/request` case.
 *   2. Nothing else.
 *
 * WHAT CHANGED WHEN THE APPROVAL CHANNEL LANDED. The four requests in
 * `BRIDGEABLE_APPROVALS` used to be refused with a throw, on the reasoning that
 * "inventing an approval the policy said would never be asked for is a security
 * decision this adapter is not authorized to make". That reasoning still holds
 * exactly — and it is why `approvals` is the ONLY thing that changes it. With a
 * requester wired in, this adapter is no longer inventing anything: it is
 * relaying a question to a person and replying with THEIR answer. With no
 * requester, the old refusal is what still happens, byte for byte.
 *
 * A REFUSAL IS NEVER A HANG. Every path here replies: an approval becomes
 * `accept`/`approved`, and a denial, a deadline, an unreachable hub, or a
 * requester that throws all become `decline`/`denied` plus a `progress` line
 * naming the cause. On the legacy pair the person's reason travels back to the
 * model inside `{denied:{rejection}}`; the v2 decision enum has no message
 * field, so there the reason reaches the log and not the model.
 *
 * `item/permissions/requestApproval` is still refused unconditionally — see
 * `BRIDGEABLE_APPROVALS` for why a permission profile is not a yes/no question.
 *
 * `item/tool/requestUserInput` and every non-owenloop elicitation emit
 * `needs_input` and then throw: the Phase 1 contract deliberately has no reply
 * channel, so replying `{answers:{}}` would be fabricating a user's answer. The
 * error reply surfaces to the model as a failed tool call — the least-wrong
 * behavior available (contract observation 3).
 */
export function handleServerRequest(
  onEvent: (e: AgentEvent) => void,
  approvals?: ApprovalRequester,
) {
  return async (method: string, params: unknown): Promise<unknown> => {
    const shape = BRIDGEABLE_APPROVALS[method];
    if (shape !== undefined && approvals !== undefined) {
      const ask = describeApproval(shape, params);
      let denial = 'the approval channel produced no answer';
      try {
        const outcome = await approvals(ask);
        if (outcome.decision === 'approved') {
          onEvent({ kind: 'progress', text: `approved '${method}': ${ask.title}` });
          return shape.legacy ? { decision: 'approved' } : { decision: 'accept' };
        }
        denial = outcome.note !== undefined && outcome.note !== ''
          ? `${outcome.reason ?? 'denied'} — ${outcome.note}`
          : (outcome.reason ?? 'denied');
      } catch (err) {
        // The requester is contracted to always answer, so this is a defect in
        // it rather than an expected path. It still cannot be allowed to hang
        // the turn: a broken channel denies, exactly like a silent one.
        denial = `the approval channel failed: ${describe(err)}`;
      }
      onEvent({ kind: 'progress', text: `denied '${method}': ${cap(denial)}` });
      return shape.legacy
        ? { decision: { denied: { rejection: denial } } }
        : { decision: 'decline' };
    }

    switch (method) {
      case 'item/tool/requestUserInput': {
        const questions = asMap(params)['questions'];
        const asked = Array.isArray(questions)
          ? questions.map((q) => str(asMap(q)['question']) ?? str(asMap(q)['header']) ?? '').filter((q) => q !== '')
          : [];
        const question = asked.length > 0 ? asked.join(' / ') : 'the harness asked for user input';
        onEvent({ kind: 'needs_input', question: cap(question) });
        throw new Error('owenloop hosts this session headlessly and cannot answer user input');
      }

      case 'mcpServer/elicitation/request': {
        const p = asMap(params);

        // MEASURED: `approvalPolicy:'never'` does NOT cover MCP tool calls in
        // 0.146.0. Every single call to an MCP tool arrives here first as an
        // elicitation carrying `_meta.codex_approval_kind:'mcp_tool_call'`, and
        // an error reply is recorded as `user rejected MCP tool call`. Refusing
        // therefore does not fail safe — it makes `submit` impossible, so the
        // agent can never green its artifact and every codex order dies owing.
        //
        // This grants exactly one thing: a call to a tool on owenloop's OWN
        // mount. That mount is not third-party code — this adapter wrote it into
        // `thread/start` itself, and `buildThreadStartParams` lets the owenloop
        // entry win any key clash, so `serverName === 'owenloop'` cannot be some
        // other server wearing the name. Any other server, and any elicitation
        // that is not a tool-call approval, still gets `needs_input` + a throw.
        if (
          str(p['serverName']) === OWENLOOP_MCP_NAME &&
          str(asMap(p['_meta'])['codex_approval_kind']) === 'mcp_tool_call'
        ) {
          return { action: 'accept', content: {} };
        }

        const message = str(p['message']) ?? 'an MCP server asked for user input';
        onEvent({ kind: 'needs_input', question: cap(message) });
        throw new Error('owenloop hosts this session headlessly and cannot answer an elicitation');
      }

      case 'item/permissions/requestApproval': {
        // Refused even WITH an approval channel: the reply is a permission
        // profile, not a decision, so there is no question a person could be
        // shown whose answer this would be.
        onEvent({
          kind: 'progress',
          text: `refusing '${method}': granting it means synthesizing a permission profile, not answering a question`,
        });
        throw new Error(`'${method}' is not answerable by a headless host`);
      }

      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'applyPatchApproval':
      case 'execCommandApproval': {
        // Only reachable with NO approval channel wired in — with one, the
        // branch above this switch handled it. Unchanged from before the
        // channel existed: this adapter does not invent an approval.
        onEvent({
          kind: 'progress',
          text: `refusing '${method}': no approval channel is wired to this session, so nobody can grant it`,
        });
        throw new Error(`'${method}' is not answerable by a headless host`);
      }

      default: {
        onEvent({ kind: 'progress', text: `refusing unsupported server request '${method}'` });
        throw new Error(`'${method}' is not supported by this host`);
      }
    }
  };
}

/** A spawned, handshaken app-server plus the one-shot `exited` reporter for it. */
interface OpenedClient {
  client: StdioRpcClient;
  setTurnGate(gate: TurnGate): void;
  /**
   * Emit `{kind:'exited'}` for THIS child at most once, whoever notices first.
   *
   * Two observers race to report the same death: the failure handler that
   * decided to tear the child down, and `onExit` firing because the teardown
   * killed it. Both must call this — the handler because a child that never
   * spawned (a bad `OWENLOOP_CODEX_BIN`) emits `error` and `close` but never
   * `exit`, so `onExit` alone would report nothing; `onExit` because a child that
   * dies on its own is nobody else's news. The latch is what keeps the pair from
   * emitting two `exited` events for one death, and first-caller-wins is
   * deliberate: the handler's message names the actual failure, while `onExit`'s
   * only names the signal that teardown itself sent.
   */
  reportExit(exitCode: number | null, error: string | undefined): void;
}

/** Spawn one app-server, complete the handshake, and return the wired client. */
async function openClient(
  cwd: string,
  onEvent: (e: AgentEvent) => void,
  gate: TurnGate,
  approvals?: ApprovalRequester,
  signal?: AbortSignal,
): Promise<OpenedClient> {
  signal?.throwIfAborted();
  let exitReported = false;
  const reportExit = (exitCode: number | null, error: string | undefined): void => {
    if (exitReported) return;
    exitReported = true;
    onEvent({ kind: 'exited', exitCode, ...(error !== undefined ? { error } : {}) });
  };

  const serverRequest = handleServerRequest(onEvent, approvals);
  const client = startStdioRpc({
    command: resolveBin(),
    args: [...APP_SERVER_ARGS],
    cwd,
    // PHASE 6 ITEM 5 — the `OWENLOOP_*` namespace filter, and ONLY that.
    //
    // This is NOT the other adapter's vendor API-key strip, and it must not
    // drift into one: `ANTHROPIC_*` and `OPENAI_*` continue to reach this
    // app-server untouched, which is the recorded decision in
    // `docs/agent-runner.md`. What changes is that owenloop's own variables with
    // no consumer inside this process tree — the hub bearer override above all —
    // stop arriving, because this server persists `thread/start` params under
    // `~/.codex/sessions/` and an inherited secret therefore reaches disk.
    //
    // The value is a FULL environment (`process.env` minus the denied names),
    // because supplying `env` to the transport replaces the child's environment
    // rather than merging into it.
    env: filterOwenloopEnv(process.env),
    // Every unknown notification lands here and is ignored by `mapNotification`
    // — unsolicited traffic arrives before any request completes, and throwing
    // on one would kill a healthy session.
    onNotification: (method, params) => gate.onNotification(method, params),
    // A blocked approval parks INSIDE this handler, for as long as it takes a
    // person to answer. That is safe here and nowhere else in this file: the
    // transport fires each server request without awaiting it (`void (async …)`
    // in `jsonrpc-stdio.ts`), so the reader keeps draining notifications, and no
    // timeout wraps a server request the way `client.request` wraps ours.
    onServerRequest: (method, params) => {
      gate.disallowContinuation();
      return serverRequest(method, params);
    },
    onStderr: (line) => {
      const text = cap(line);
      onEvent({ kind: 'progress', text, failure: text });
    },
    onExit: (code, exitSignal) => {
      signal?.removeEventListener('abort', abort);
      reportExit(code, exitSignal === null ? undefined : `killed by ${exitSignal}`);
      // Resolve-on-turn-end means a death BEFORE `turn/completed` is a failure,
      // not a finished turn. If the turn already ended this is a no-op.
      gate.fail(new Error(`app-server exited (code=${String(code)}, signal=${String(exitSignal)})`));
    },
  });
  function abort(): void { void client.dispose(); }
  signal?.addEventListener('abort', abort, { once: true });

  try {
    const init = await client.request<Record<string, unknown>>(
      'initialize',
      { clientInfo: CLIENT_INFO },
      SETUP_TIMEOUT_MS,
    );
    signal?.throwIfAborted();
    client.notify('initialized', {});
    // The only place the running binary's own version is observable, and the
    // intended input to a `harness-versions.json` mismatch WARNING that is still
    // NOT BUILT as of Phase 6 — see the "known gap" entry in
    // `docs/agent-runner.md`. This line only surfaces the value; nothing reads
    // it back. `test/harness-contract-fixtures.test.ts` pins the line's shape so
    // a future consumer has something stable to parse.
    onEvent({
      kind: 'progress',
      text: `app-server ready: userAgent=${str(init['userAgent']) ?? '(unknown)'}`,
    });
    return { client, reportExit, setTurnGate: (next) => { gate = next; } };
  } catch (err) {
    // THE HANDSHAKE IS INSIDE THE TRY FOR A REASON. It is spawn-adjacent, so it
    // is tempting to treat it as part of "starting up" and leave the failure to
    // the caller — but the child is ALREADY SPAWNED and, being `detached`, it is
    // the leader of its own process group. A wedged binary, a wrong
    // `OWENLOOP_CODEX_BIN`, or an `initialize` that times out would otherwise
    // leave that group running with nobody holding a handle to it, and the caller
    // would see a rejection with no `exited` event to explain it.
    reportExit(null, describe(err));
    await client.dispose();
    throw err;
  }
}

/** The message text for an `exited` event or a progress line. */
function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A timer that cannot by itself hold the event loop — or a test runner — open. */
function sleepUnref(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

/**
 * Tear one session's child down: interrupt the live turn if there is one, wait
 * briefly for the interruption to land, then dispose.
 *
 * Shared by `stop` and by the failure path of a turn that never ended, because
 * both need the same thing and the failure path is the easier one to get wrong:
 * a turn whose gate rejected (an owenloop mount failure is the case that
 * matters) is still RUNNING on the server, and leaving it alone burns tokens on
 * an answer nobody will ever read.
 *
 * Never throws. Every step is best-effort: an already-finished turn, a dead
 * child, and a timeout all mean the same thing at teardown — the child is going
 * away — and none of them is a failure of `stop`.
 */
async function teardownSession(token: string, session: CodexSession): Promise<void> {
  const turnId = session.gate?.currentTurnId() ?? session.turnId;
  if (turnId !== undefined) {
    try {
      await session.client.request(
        'turn/interrupt',
        { threadId: token, turnId },
        INTERRUPT_TIMEOUT_MS,
      );
      // The interrupt was accepted; give the server its beat to emit
      // `turn/completed{status:'interrupted'}` so a caller parked on the gate
      // sees an interrupted turn rather than the child's death.
      const gate = session.gate;
      if (gate !== undefined) {
        await Promise.race([gate.promise.then(noop, noop), sleepUnref(INTERRUPT_SETTLE_MS)]);
      }
    } catch {
      // Best effort — see the doc comment.
    }
  }

  try {
    await session.client.dispose();
  } catch {
    // Disposal of an already-exited child is exactly the case the contract
    // calls not-an-error.
  }
}

function noop(): void {
  /* a settled gate is information, not an outcome, at teardown */
}

/**
 * A turn that rejected did NOT end — drop the session and tear the child down.
 *
 * The case this exists for is the owenloop mount failure: the gate rejects the
 * instant `mcpServer/startupStatus/updated` reports `failed`, but the SERVER is
 * still happily running the turn, and an agent with no `submit` tool can only
 * spend tokens on an order it cannot possibly complete. A child death or a
 * `turn/start` ACK timeout land here too, and the same answer fits: nothing more
 * will come of this turn, so nothing should still be running for it.
 *
 * The resume token stays valid — the rollout on disk outlives the child, so a
 * later `deliver` can still resume the thread with a fresh app-server.
 */
async function abandonTurn(token: string, session: CodexSession): Promise<void> {
  if (SESSIONS.get(token) === session) SESSIONS.delete(token);
  await teardownSession(token, session);
}

async function runTurn(
  client: StdioRpcClient,
  gate: TurnGate,
  params: Record<string, unknown>,
): Promise<void> {
  gate.bind(params['threadId']);
  // The RESPONSE acknowledges the turn's creation; it is NOT turn end. Awaiting
  // both means a server that answers late still cannot make us miss the
  // `turn/completed` that already settled the gate.
  const issued = client.request('turn/start', params, TURN_START_TIMEOUT_MS)
    .then(response => gate.acknowledgeTurn(response));
  await Promise.all([issued, gate.promise]);
}

async function provedToolFree(
  session: CodexSession,
  threadId: string,
  gate: TurnGate,
): Promise<boolean> {
  const turnId = gate.currentTurnId();
  if (turnId === undefined || session.recoverySignal?.aborted) return false;
  try {
    // Completion notifications can omit all items. This pinned app-server
    // supports a full history read on the live thread, including failed turns.
    const response = asMap(await session.client.request(
      'thread/read', { threadId, includeTurns: true }, SETUP_TIMEOUT_MS,
    ));
    const thread = asMap(response['thread']);
    if (thread['id'] !== threadId || !Array.isArray(thread['turns'])) return false;
    const turns = thread['turns'].map(asMap);
    const turn = turns.at(-1);
    if (turn?.['id'] !== turnId || turns.slice(0, -1).some(earlier => earlier['id'] === turnId)) return false;
    const items: unknown = turn['items'];
    return gate.canContinue() && session.recoverySignal?.aborted !== true
      && turn['itemsView'] === 'full' && turn['status'] === 'failed'
      && Array.isArray(items) && items.length > 0 && items.every(item => {
	const type = asMap(item)['type'];
	return type === 'userMessage' || type === 'reasoning' || type === 'agentMessage';
      });
  } catch {
    return false;
  }
}

async function runSessionTurn(
  threadId: string,
  session: CodexSession,
  gate: TurnGate,
  message: string,
): Promise<void> {
  session.gate = gate;
  try {
    session.recoverySignal?.throwIfAborted();
    await runTurn(session.client, gate, buildTurnStartParams(threadId, message, session.effort));
  } catch (error) {
    if (error instanceof HarnessStreamDisconnectedError) {
      if (await provedToolFree(session, threadId, gate)) {
	session.mayContinue = gate;
	throw error;
      }
      // The turn ended. Preserve the ordinary failure path when the history
      // cannot prove that a new turn would be safe.
      return;
    }
    await abandonTurn(threadId, session);
    throw error;
  } finally {
    session.turnId = gate.currentTurnId();
    delete session.gate;
  }
}

const KNOWN_FIELDS = new Set([
  'name',
  'description',
  'tools',
  'disallowedTools',
  'filesystem',
  'network',
  'permissionMode',
  'maxTurns',
  'model',
  'effort',
  'sandbox',
  'mcpServers',
  'codexConfig',
]);

function lintStep(bag: Record<string, unknown>, step: string): LintFinding[] {
  const findings: LintFinding[] = [
    ...validateHarnessOptions(bag, step),
    ...codexPreflight(normalizeStepPermissions(bag)).map((issue) => ({
      severity: 'error' as const,
      step,
      message: issue.message,
      ...(issue.field !== undefined ? { field: issue.field } : {}),
    })),
  ];
  const error = (field: string, message: string): void => {
    findings.push({ severity: 'error', step, field, message });
  };
  const warning = (field: string, message: string): void => {
    findings.push({ severity: 'warning', step, field, message });
  };

  for (const key of Object.keys(bag)) {
    if (!KNOWN_FIELDS.has(key)) {
      warning(key, `unknown field '${key}' — known fields: ${[...KNOWN_FIELDS].join(', ')}`);
    }
  }
  for (const field of ['mcpServers', 'codexConfig'] as const) {
    if (field in bag && !isPlainMap(bag[field])) error(field, `${field} must be a map`);
  }
  if (isPlainMap(bag['mcpServers']) && 'owenloop' in bag['mcpServers']) {
    warning('mcpServers', 'mcpServers.owenloop is reserved and is replaced by the worker at start');
  }
  if (
    isPlainMap(bag['codexConfig']) &&
    isPlainMap(bag['codexConfig']['mcp_servers']) &&
    'owenloop' in bag['codexConfig']['mcp_servers']
  ) {
    warning(
      'codexConfig',
      'codexConfig.mcp_servers.owenloop is reserved and is replaced by the worker at start',
    );
  }
  return findings;
}

/**
 * What this sandbox lets the step write, as plain paths.
 *
 * The three modes map cleanly: `read-only` writes nowhere; `danger-full-access`
 * writes everywhere, which no finite list describes, so it answers `undefined`
 * rather than a list that would read as a restriction; `workspace-write` writes
 * to the working directory plus the two temp roots this vendor grants by
 * default, minus whichever of those two the step excluded itself.
 *
 * A permissions bag this adapter would refuse at preflight answers `undefined`
 * too: `resolveSandbox` throws on it, and a brief line is not the place to
 * surface a configuration error that `preflight` already reports properly.
 */
function deniesAllWrites(permissions: StepPermissions): boolean {
  let sandbox: string;
  try {
    sandbox = resolveSandbox(permissions);
  } catch {
    // A bag this adapter refuses is a bag it cannot reason about. Claiming the
    // step is shut out would be a guess, and the honest answer to a guess here
    // is silence.
    return false;
  }
  // Only `read-only` grants no writable root. The other two modes grant at
  // least one, and the vendor names those itself, so this adapter does not.
  return sandbox === 'read-only';
}

export const codexAdapter: HarnessAdapter = {
  id: HARNESS_ID,
  resumeTier: 'native-token',
  installed: (env = process.env) => isCommandInstalled('OWENLOOP_CODEX_BIN', 'codex', env),
  effectivePermissionMode: codexEffectivePermissionMode,
  preflight: codexPreflight,
  lintStep,
  deniesAllWrites,

  /**
   * The command a human runs to re-open this thread in an interactive terminal.
   *
   * It goes through `resolveBin`, the SAME resolution the app-server spawn uses,
   * so an operator who set `OWENLOOP_CODEX_BIN` is handed a command that runs on
   * their machine rather than a bare name their shell cannot find. The token in
   * `HarnessSessionRef` is the thread id, which is exactly what the CLI's
   * `resume` subcommand takes.
   */
  resumeCommand(ref: HarnessSessionRef): { command: string; args: string[] } {
    return { command: resolveBin(), args: ['resume', ref.token] };
  },

  async start(args: StartArgs, onEvent: (e: AgentEvent) => void): Promise<HarnessSessionRef> {
    const activeCeiling = resolvePermissionModeCeiling(args.permissions, args.permissionModeCeiling);
    if (activeCeiling !== undefined) {
      const ceilingIssues = codexPreflight(args.permissions, activeCeiling);
      if (ceilingIssues.length > 0) {
        throw new Error(ceilingIssues.map((i) => i.message).join('; '));
      }
    }
    const signal = args.streamRecoverySignal;
    const gate = createTurnGate(onEvent, signal);
    const startParams = buildThreadStartParams(args, onEvent);
    // Handshake failure disposes the child inside `openClient` — see the catch
    // there. Nothing is spawned and unowned by the time this rejects.
    const { client, reportExit, setTurnGate } = await openClient(args.cwd, onEvent, gate, args.approvals, signal);

    let threadId: string;
    let reportedModel: string | undefined;
    try {
      const res = await client.request<Record<string, unknown>>(
        'thread/start',
        startParams,
        SETUP_TIMEOUT_MS,
      );
      signal?.throwIfAborted();
      const id = str(asMap(res['thread'])['id']);
      if (id === undefined) throw new Error('thread/start returned no thread id');
      threadId = id;
      // The app-server resolves an omitted model to the actual session model in
      // this response. Surface it with the durable session reference so callers
      // can attribute measurements without scraping persisted Codex state.
      reportedModel = str(res['model']);
    } catch (err) {
      // No token exists yet, so there is nothing to hand back and nothing to
      // invent. Report, tear down, reject.
      reportExit(null, describe(err));
      await client.dispose();
      throw err;
    }

    const ref: HarnessSessionRef = { harness: HARNESS_ID, token: threadId };
    // The gate goes on the session BEFORE the turn is started, so a `stop` that
    // lands mid-turn can read the live turn id off it and interrupt.
    const session: CodexSession = {
      client, setTurnGate, startParams, effort: args.effort ?? args.permissions.effort, recoverySignal: signal,
    };
    SESSIONS.set(threadId, session);
    // BEFORE the turn runs and before resolving: the caller persists the token
    // on this event, so a mid-turn crash still leaves a resumable record.
    try {
      onEvent({ kind: 'started', ref, ...(reportedModel === undefined ? {} : { model: reportedModel }) });
    } catch (error) {
      await abandonTurn(threadId, session);
      throw error;
    }
    await runSessionTurn(threadId, session, gate, args.brief);
    return ref;
  },

  async deliver(
    ref: HarnessSessionRef,
    message: string,
    args: DeliverArgs,
    onEvent: (e: AgentEvent) => void,
  ): Promise<void> {
    const activeCeiling = resolvePermissionModeCeiling(args.permissions, args.permissionModeCeiling);
    if (activeCeiling !== undefined) {
      const ceilingIssues = codexPreflight(args.permissions, activeCeiling);
      if (ceilingIssues.length > 0) {
        throw new Error(ceilingIssues.map((i) => i.message).join('; '));
      }
    }
    const previous = SESSIONS.get(ref.token);
    // PHASE 4: the map is no longer the source of truth for thread configuration.
    // `args.permissions` is, and `buildThreadResumeParams` maps it. `startParams`
    // survives only as a filler for keys a `DeliverArgs` cannot express, and a
    // miss is now an ordinary cross-process resume rather than a degraded one —
    // which is why the "minimal thread configuration" warning is gone.
    const startParams = previous?.startParams;
    // Match cold start: validate all thread configuration before checking the
    // worktree, disposing an existing session, or spawning a replacement
    // app-server. Unsupported policy is the first direct-call boundary.
    const resumeParams = buildThreadResumeParams(ref.token, args, startParams, onEvent);

    // A rollout records its cwd; a vanished worktree cannot host the resumed
    // turn, and finding that out from the server takes a spawn plus a handshake.
    if (!existsSync(args.cwd)) {
      throw new ResumeUnavailableError(`resume cwd no longer exists: ${args.cwd}`);
    }

    const signal = args.streamRecoverySignal;
    const gate = createTurnGate(onEvent, signal);
    if (previous !== undefined) {
      // A reoffer can change policy or the mounted holder. Resume with the
      // current firing's options on a fresh app-server.
      SESSIONS.delete(ref.token);
      await previous.client.dispose();
    }

    const { client, reportExit, setTurnGate } = await openClient(args.cwd, onEvent, gate, args.approvals, signal);

    try {
      await client.request('thread/resume', resumeParams, SETUP_TIMEOUT_MS);
      signal?.throwIfAborted();
    } catch (err) {
      if (isResumeMiss(err)) {
        // The ONLY failure that rejects with ResumeUnavailableError. The caller
        // owns the cold-replay fallback; this adapter only reports. The `exited`
        // event for the disposed child comes from `onExit`, unchanged — a
        // forgotten thread is reported by the rejection, not by a second
        // synthesized failure message.
        await client.dispose();
        throw new ResumeUnavailableError(
          `provider no longer knows thread ${ref.token}: ${describe(err)}`,
        );
      }
      reportExit(null, describe(err));
      await client.dispose();
      throw err;
    }

    const session: CodexSession = {
      client, setTurnGate, effort: args.effort ?? args.permissions.effort, recoverySignal: signal,
      ...(startParams !== undefined ? { startParams } : {}),
    };
    SESSIONS.set(ref.token, session);

    await runSessionTurn(ref.token, session, gate, message);
  },

  async prepareStreamContinuation(ref, signal) {
    signal.throwIfAborted();
    const session = SESSIONS.get(ref.token);
    const previousGate = session?.mayContinue;
    if (session === undefined || session.recoverySignal !== signal || session.gate !== undefined
      || previousGate?.canContinue() !== true) {
      throw new ResumeUnavailableError('the disconnected turn cannot continue in its original process');
    }
    delete session.mayContinue;
    const stillToolFree = await provedToolFree(session, ref.token, previousGate);
    signal.throwIfAborted();
    if (!stillToolFree) {
      throw new ResumeUnavailableError('the disconnected turn is no longer safe to continue');
    }
    let used = false;
    return async (message, onEvent) => {
      signal.throwIfAborted();
      if (used || !previousGate.canContinue() || SESSIONS.get(ref.token) !== session || session.gate !== undefined) {
	throw new ResumeUnavailableError('the disconnected turn is no longer safe to continue');
      }
      used = true;
      const gate = createTurnGate(onEvent, signal);
      session.setTurnGate(gate);
      await runSessionTurn(ref.token, session, gate, message);
    };
  },

  async stop(ref: HarnessSessionRef): Promise<void> {
    const session = SESSIONS.get(ref.token);
    // A miss is NOT an error: the contract requires idempotence, an already-dead
    // session is fine, and a session started by another process is simply not
    // reachable from here.
    if (session === undefined) return;
    SESSIONS.delete(ref.token);
    await teardownSession(ref.token, session);
  },

  quotaPoolForModel: codexQuotaPoolForModel,
  probeQuota: probeCodexQuota,
};

// Adapters self-register at IMPORT time; whoever imports this module is what
// puts it in the runtime registry. Phase 3's worker owns that import — this
// phase only makes the import sufficient.
register(codexAdapter);
