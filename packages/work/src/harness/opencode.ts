/**
 * `opencodeAdapter` — the `HarnessAdapter` for OpenCode's `opencode acp`
 * server (pinned to `opencode 2.5.1`, the `"opencode"` key in
 * `harness-versions.json`).
 *
 * Protocol facts probed against `opencode 2.5.1` on 2026-12-11:
 *  - `opencode acp` speaks ACP v1 over newline-delimited JSON-RPC stdio.
 *  - `session/new` synchronously initializes stdio `mcpServers` and advertises
 *    modes `build` and `plan`, plus config option `model`.
 *  - Setting `OPENCODE_CONFIG_CONTENT` with `{ permission: { '*': 'ask' } }`
 *    routes tool calls through ACP `session/request_permission` (`allow_once`,
 *    `allow_always`, `reject_once`), enabling host-side `auto-safe`
 *    classification (path containment + destructive shell command deny-list).
 *  - Omitted `permissionMode` and native `build`/`plan` default to `classifier`
 *    with `{ permission: { '*': 'ask' } }`; only explicit `full-access` opts
 *    into `{ permission: { '*': 'allow' } }` + `allow-all`.
 *  - OpenCode executes MCP calls inside a generic sandboxed JS `execute` tool
 *    (`rawInput.code`), so the host cannot structurally isolate worker-owned
 *    `owenloop` MCP calls from arbitrary third-party MCP calls under `ask`
 *    without risking stranding `submit`/`ask`. `permissionMode: 'ask'`
 *    therefore fails closed in `preflight`.
 *  - `session/load` restores sessions across processes; unknown sessions return
 *    JSON-RPC `-32602` (`Invalid params: session not found: <id>` or
 *    `Invalid params: Invalid session ID`).
 */
import { isNeutralPermissionMode } from './contract.ts';
import type {
  HarnessSessionRef,
  NeutralPermissionMode,
  NeutralPermissionModeMap,
  StepPermissions,
} from './contract.ts';
import { register } from './registry.ts';
import { JsonRpcError } from './jsonrpc-stdio.ts';
import {
  createAcpAdapter,
  enforceAcpGatePolicyCeiling,
  type AcpGatePolicy,
} from './acp-transport.ts';

export const HARNESS_ID = 'opencode';

const NATIVE_MODES = new Set(['build', 'plan']);

const NEUTRAL_TO_MODE: NeutralPermissionModeMap = Object.freeze({
  'ask': null,
  'auto-safe': 'build',
  'full-access': 'build',
});

export function resolveOpenCodeBin(env: Record<string, string | undefined> = process.env): string {
  const override = env['OWENLOOP_OPENCODE_BIN'];
  return override !== undefined && override !== '' ? override : 'opencode';
}

export function isOpenCodeResumeMiss(err: unknown): boolean {
  if (!(err instanceof JsonRpcError)) return false;
  return (
    (err.code === -32602 || err.code === -32002) &&
    /session not found|invalid session id/i.test(err.message)
  );
}

export function opencodeEffectivePermissionMode(
  permissions: StepPermissions,
): NeutralPermissionMode | undefined {
  const mode = permissions.permissionMode;
  if (mode === undefined) {
    // OpenCode cannot enforce human-gate (`ask`); its narrowest runtime gate is
    // `auto-safe` (`classifier`), so under an `ask` ceiling preflight fails closed.
    return 'auto-safe';
  }
  if (isNeutralPermissionMode(mode)) return mode;
  if (mode === 'build' || mode === 'plan') return 'auto-safe';
  return undefined;
}

function resolveSessionMode(permissions: StepPermissions): string | undefined {
  const mode = permissions.permissionMode;
  if (mode === undefined) return 'build';
  if (isNeutralPermissionMode(mode)) return NEUTRAL_TO_MODE[mode] ?? undefined;
  return NATIVE_MODES.has(mode) ? mode : undefined;
}

function resolveGatePolicy(permissions: StepPermissions): AcpGatePolicy {
  const mode = permissions.permissionMode;
  const raw: AcpGatePolicy = mode === 'full-access' ? 'allow-all' : 'classifier';
  return enforceAcpGatePolicyCeiling(raw, permissions.permissionModeCeiling);
}

/**
 * Inject OpenCode's runtime permission overlay into `OPENCODE_CONFIG_CONTENT`
 * while preserving any existing user JSON config keys.
 */
export function buildOpenCodeEnv(
  filteredBaseEnv: Record<string, string | undefined>,
  permissions: StepPermissions,
): Record<string, string | undefined> {
  const policy = resolveGatePolicy(permissions);
  const ceiling = permissions.permissionModeCeiling;
  let baseConfig: Record<string, unknown> = {};
  const existing = filteredBaseEnv['OPENCODE_CONFIG_CONTENT'];
  if (typeof existing === 'string' && existing.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(existing);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        baseConfig = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed inherited override is replaced rather than crashing spawn.
    }
  }
  const allowAllPermitted = policy === 'allow-all' && (ceiling === undefined || ceiling === 'full-access');
  const permission = allowAllPermitted ? { '*': 'allow' } : { '*': 'ask' };
  return {
    ...filteredBaseEnv,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...baseConfig, permission }),
  };
}

export const opencodeAdapter = createAcpAdapter({
  id: HARNESS_ID,
  resolveBin: resolveOpenCodeBin,
  spawnArgs: ['acp'],
  buildEnv: buildOpenCodeEnv,
  nativeModes: NATIVE_MODES,
  neutralPermissionModes: NEUTRAL_TO_MODE,
  unsupportedPermissionModeReason(mode: string): string {
    return (
      `permissionMode '${mode}' is unsupported by the opencode adapter because ` +
      'OpenCode runs MCP calls inside a generic execute tool and cannot isolate owenloop submit/ask calls under human-gate'
    );
  },
  resolveSessionMode,
  resolveGatePolicy,
  effectivePermissionMode: opencodeEffectivePermissionMode,
  isResumeMiss: isOpenCodeResumeMiss,
  resumeCommand(ref: HarnessSessionRef): { command: string; args: string[] } {
    return { command: resolveOpenCodeBin(), args: ['--session', ref.token] };
  },
});

register(opencodeAdapter);
