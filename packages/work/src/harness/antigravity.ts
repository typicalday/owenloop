/**
 * `antigravityAdapter` — the `HarnessAdapter` for Google Antigravity's
 * `agy acp --stdio` server (pinned to `agy 1.5.29`, the `"antigravity"` key in
 * `harness-versions.json`).
 *
 * Protocol facts probed against `agy 1.5.29` on 2026-12-11:
 *  - `agy acp --stdio` speaks ACP v1 over newline-delimited JSON-RPC stdio.
 *  - `session/new` advertises modes `default`, `accept-edits`, `auto`, `plan`,
 *    and config options `model`, `thought_level`, and `mode`.
 *  - In `default` mode, tool calls (including MCP calls via `call_mcp_tool`
 *    with `rawInput: { ServerName, ToolName, Arguments }`) arrive as
 *    `session/request_permission` server requests with `allow_once` /
 *    `reject_once` options, enabling host-side gatekeeping for `ask` and
 *    `auto-safe` while always allowing the worker-mounted `owenloop` MCP tools.
 *  - Omitted `permissionMode` defaults to `default` + `classifier` (matching
 *    `auto-safe`) rather than inferring unsandboxed `full-access`.
 *  - `session/load` restores sessions across processes; unknown sessions return
 *    JSON-RPC `-32002` (`Session not found: <id>`).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { filterOwenloopEnv } from './child-env.ts';
import { isNeutralPermissionMode } from './contract.ts';
import type {
  HarnessSessionRef,
  NeutralPermissionMode,
  NeutralPermissionModeMap,
  StepPermissions,
} from './contract.ts';
import { defaultPermissionModeUnderCeiling } from './permissions.ts';
import {
  clampFraction,
  DEFAULT_LONG_WINDOW_MS,
  DEFAULT_SHORT_WINDOW_MS,
  type QuotaPoolSnapshot,
  type QuotaWindow,
} from './quota.ts';
import { register } from './registry.ts';

const execFileAsync = promisify(execFile);
import { JsonRpcError } from './jsonrpc-stdio.ts';
import {
  createAcpAdapter,
  enforceAcpGatePolicyCeiling,
  extractCommandString,
  type AcpGatePolicy,
  type AcpToolCallInfo,
} from './acp-transport.ts';

export const HARNESS_ID = 'antigravity';

const NATIVE_MODES = new Set(['default', 'accept-edits', 'auto', 'plan']);

const NEUTRAL_TO_MODE: NeutralPermissionModeMap = Object.freeze({
  'ask': 'default',
  'auto-safe': 'default',
  'full-access': 'auto',
});

export function resolveAntigravityBin(env: Record<string, string | undefined> = process.env): string {
  const override = env['OWENLOOP_ANTIGRAVITY_BIN'];
  return override !== undefined && override !== '' ? override : 'agy';
}

export function isAntigravityResumeMiss(err: unknown): boolean {
  if (!(err instanceof JsonRpcError)) return false;
  return (
    err.code === -32002 &&
    /session not found|conversation not found/i.test(err.message)
  );
}

/**
 * Strictly recognize an Antigravity MCP tool call targeting the worker-owned
 * `owenloop` mount. Uses `rawName` (never `title` fallback) and rejects any
 * call carrying filesystem locations or shell command arguments.
 */
export function isAntigravityOwnMcpToolCall(
  toolCall: AcpToolCallInfo,
  allowedOwnTools: ReadonlySet<string>,
): boolean {
  if (toolCall.rawName !== 'call_mcp_tool') return false;
  if (toolCall.locations.length > 0) return false;
  if (extractCommandString(toolCall.rawInput) !== undefined) return false;
  const serverName = toolCall.rawInput['ServerName'];
  const toolName = toolCall.rawInput['ToolName'];
  return (
    serverName === 'owenloop' &&
    typeof toolName === 'string' &&
    allowedOwnTools.has(toolName)
  );
}

export function antigravityEffectivePermissionMode(
  permissions: StepPermissions,
): NeutralPermissionMode | undefined {
  const mode = permissions.permissionMode;
  if (mode === undefined) {
    return permissions.permissionModeCeiling !== undefined
      ? defaultPermissionModeUnderCeiling(permissions.permissionModeCeiling)
      : 'auto-safe';
  }
  if (isNeutralPermissionMode(mode)) return mode;
  if (mode === 'plan') return 'ask';
  if (mode === 'default' || mode === 'accept-edits') return 'auto-safe';
  if (mode === 'auto') return 'full-access';
  return undefined;
}

function resolveSessionMode(permissions: StepPermissions): string | undefined {
  const mode = permissions.permissionMode;
  const ceiling = permissions.permissionModeCeiling;
  if (mode === undefined) return 'default';
  if (isNeutralPermissionMode(mode)) {
    const mapped = NEUTRAL_TO_MODE[mode] ?? undefined;
    if (ceiling !== undefined && ceiling !== 'full-access' && mapped === 'auto') return 'default';
    return mapped;
  }
  if (!NATIVE_MODES.has(mode)) return undefined;
  if (ceiling !== undefined && ceiling !== 'full-access' && (mode === 'auto' || mode === 'accept-edits')) {
    return 'default';
  }
  return mode;
}

function resolveGatePolicy(permissions: StepPermissions): AcpGatePolicy {
  const mode = permissions.permissionMode;
  let policy: AcpGatePolicy;
  if (mode === 'full-access' || mode === 'auto') policy = 'allow-all';
  else if (mode === 'ask' || mode === 'plan') policy = 'human-gate';
  else policy = 'classifier';
  return enforceAcpGatePolicyCeiling(policy, permissions.permissionModeCeiling);
}

/** Map an Antigravity model id to its quota pool (`gemini` vs `3p`). */
export function antigravityQuotaPoolForModel(model: string): string {
  return /^(?:claude|gpt)/i.test(model.trim()) ? '3p' : 'gemini';
}

function poolIdFromAntigravityBucket(groupName: string, bucketId: string): string {
  if (/^gemini[-_]/i.test(bucketId)) return 'gemini';
  if (/^3p[-_]/i.test(bucketId)) return '3p';
  if (/gemini/i.test(groupName)) return 'gemini';
  if (/claude|gpt|3p/i.test(groupName)) return '3p';
  return groupName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'default';
}

const AUTH_ERROR_RE = /401|unauthoriz|not logged in|login required|token.?expired/i;

/** Parse `agy usage --json` stdout into normalized per-pool snapshots. */
export function parseAntigravityUsageJson(raw: string, now = Date.now()): QuotaPoolSnapshot[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
  const root = parsed as Record<string, unknown>;
  if (typeof root['status'] === 'string' && root['status'] !== 'SUCCESS') {
    const errText = [root['error'], root['message'], root['response']]
      .filter((v): v is string => typeof v === 'string')
      .join(' ');
    if (AUTH_ERROR_RE.test(errText)) {
      return [
        {
          harness: HARNESS_ID,
          pool: 'default',
          status: 'auth-error',
          observedAt: now,
          source: 'probe',
          detail: 'antigravity authentication required',
        },
      ];
    }
    return [];
  }
  const cmd = root['command'];
  if (typeof cmd !== 'object' || cmd === null || Array.isArray(cmd)) return [];
  const data = (cmd as Record<string, unknown>)['data'];
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return [];
  const groups = (data as Record<string, unknown>)['groups'];
  if (!Array.isArray(groups)) return [];

  const byPool = new Map<string, QuotaPoolSnapshot>();
  for (const rawGroup of groups) {
    if (typeof rawGroup !== 'object' || rawGroup === null || Array.isArray(rawGroup)) continue;
    const group = rawGroup as Record<string, unknown>;
    const groupName = typeof group['name'] === 'string' ? group['name'] : '';
    const buckets = group['buckets'];
    if (!Array.isArray(buckets)) continue;
    for (const rawBucket of buckets) {
      if (typeof rawBucket !== 'object' || rawBucket === null || Array.isArray(rawBucket)) continue;
      const bucket = rawBucket as Record<string, unknown>;
      const bucketId = typeof bucket['id'] === 'string' ? bucket['id'] : '';
      const windowKind = typeof bucket['window'] === 'string' ? bucket['window'] : '';
      const frac = bucket['remaining_fraction'];
      if (typeof frac !== 'number' || !Number.isFinite(frac)) continue;
      const resetRaw = bucket['reset_time'];
      const resetsAt = typeof resetRaw === 'string' && resetRaw.trim() !== '' ? Date.parse(resetRaw) : Number.NaN;
      const win: QuotaWindow = {
        remainingFraction: clampFraction(frac),
        ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
        windowMs: windowKind === '5h' ? DEFAULT_SHORT_WINDOW_MS : DEFAULT_LONG_WINDOW_MS,
      };
      const pool = poolIdFromAntigravityBucket(groupName, bucketId);
      const existing = byPool.get(pool) ?? {
        harness: HARNESS_ID,
        pool,
        status: 'ok' as const,
        observedAt: now,
        source: 'probe' as const,
      };
      if (windowKind === '5h') existing.shortWindow = win;
      else existing.longWindow = win;
      const minRem = Math.min(
        existing.shortWindow?.remainingFraction ?? 1,
        existing.longWindow?.remainingFraction ?? 1,
      );
      existing.status = minRem <= 0 ? 'exhausted' : minRem < 0.15 ? 'warning' : 'ok';
      byPool.set(pool, existing);
    }
  }
  return [...byPool.values()];
}

export async function probeAntigravityQuota(
  signal?: AbortSignal,
  env: Record<string, string | undefined> = process.env,
): Promise<QuotaPoolSnapshot[]> {
  if (signal?.aborted) return [];
  const bin = resolveAntigravityBin(env);
  try {
    const { stdout } = await execFileAsync(bin, ['usage', '--json'], {
      env: filterOwenloopEnv(env),
      timeout: 10_000,
      maxBuffer: 1_024 * 1_024,
      ...(signal !== undefined ? { signal } : {}),
    });
    return parseAntigravityUsageJson(stdout);
  } catch (err) {
    const e = err as { message?: unknown; stdout?: unknown; stderr?: unknown };
    const combined = [e.message, e.stdout, e.stderr]
      .filter((v): v is string => typeof v === 'string')
      .join('\n');
    if (typeof e.stdout === 'string') {
      const parsedFromStdout = parseAntigravityUsageJson(e.stdout);
      if (parsedFromStdout.length > 0) return parsedFromStdout;
    }
    if (AUTH_ERROR_RE.test(combined)) {
      return [
        {
          harness: HARNESS_ID,
          pool: 'default',
          status: 'auth-error',
          observedAt: Date.now(),
          source: 'probe',
          detail: 'antigravity authentication required',
        },
      ];
    }
    return [];
  }
}

export const antigravityAdapter = {
  ...createAcpAdapter({
    id: HARNESS_ID,
    resolveBin: resolveAntigravityBin,
    spawnArgs: ['acp', '--stdio'],
    nativeModes: NATIVE_MODES,
    neutralPermissionModes: NEUTRAL_TO_MODE,
    resolveSessionMode,
    resolveGatePolicy,
    effectivePermissionMode: antigravityEffectivePermissionMode,
    effortConfigId: 'thought_level',
    isOwnMcpToolCall: isAntigravityOwnMcpToolCall,
    isResumeMiss: isAntigravityResumeMiss,
    resumeCommand(ref: HarnessSessionRef): { command: string; args: string[] } {
      return { command: resolveAntigravityBin(), args: ['--resume', ref.token] };
    },
  }),
  quotaPoolForModel: antigravityQuotaPoolForModel,
  probeQuota: probeAntigravityQuota,
};

register(antigravityAdapter);
