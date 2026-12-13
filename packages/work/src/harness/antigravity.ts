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
import { isNeutralPermissionMode } from './contract.ts';
import type { HarnessSessionRef, NeutralPermissionModeMap, StepPermissions } from './contract.ts';
import { register } from './registry.ts';
import { JsonRpcError } from './jsonrpc-stdio.ts';
import {
  createAcpAdapter,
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

function resolveSessionMode(permissions: StepPermissions): string | undefined {
  const mode = permissions.permissionMode;
  if (mode === undefined) return 'default';
  if (isNeutralPermissionMode(mode)) return NEUTRAL_TO_MODE[mode] ?? undefined;
  return NATIVE_MODES.has(mode) ? mode : undefined;
}

function resolveGatePolicy(permissions: StepPermissions): AcpGatePolicy {
  const mode = permissions.permissionMode;
  if (mode === 'full-access' || mode === 'auto') return 'allow-all';
  if (mode === 'ask' || mode === 'plan') return 'human-gate';
  return 'classifier';
}

export const antigravityAdapter = createAcpAdapter({
  id: HARNESS_ID,
  resolveBin: resolveAntigravityBin,
  spawnArgs: ['acp', '--stdio'],
  nativeModes: NATIVE_MODES,
  neutralPermissionModes: NEUTRAL_TO_MODE,
  resolveSessionMode,
  resolveGatePolicy,
  effortConfigId: 'thought_level',
  isOwnMcpToolCall: isAntigravityOwnMcpToolCall,
  isResumeMiss: isAntigravityResumeMiss,
  resumeCommand(ref: HarnessSessionRef): { command: string; args: string[] } {
    return { command: resolveAntigravityBin(), args: ['--resume', ref.token] };
  },
});

register(antigravityAdapter);
