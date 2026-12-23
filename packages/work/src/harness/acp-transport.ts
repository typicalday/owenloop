/**
 * Shared Agent Client Protocol (ACP v1) stdio transport and adapter factory.
 *
 * VENDOR-NEUTRAL BY MANDATE. `test/harness-isolation.test.ts` and
 * `test/vendor-gate.test.ts` enforce that no neutral file under `src/harness/`
 * names any harness vendor in code or comments. Every vendor-specific binary
 * name, flag, mode name, env knob, and error pattern lives in the thin adapter
 * modules that call `createAcpAdapter(...)`.
 *
 * Protocol flow (ACP v1 over newline-delimited JSON-RPC 2.0 stdio):
 *  1. `initialize({ protocolVersion: 1, clientCapabilities: {}, clientInfo })`
 *  2. `session/new({ cwd, mcpServers })` (or `session/load({ sessionId, cwd, mcpServers })` on resume)
 *  3. Optional `session/set_mode` / `session/set_config_option` (`model`, effort)
 *  4. `session/prompt({ sessionId, prompt: [{ type: 'text', text }] })`
 *     - Streams `session/update` notifications while running
 *     - Handles `session/request_permission` server requests through the host gatekeeper
 *     - Resolves at turn end with `{ stopReason }`
 *  5. Best-effort `session/cancel({ sessionId })` (only when a turn is live) +
 *     process-group disposal on `stop(ref)`
 */
import { existsSync } from 'node:fs';
import {
  HarnessIdleTimeoutError,
  isNeutralPermissionMode,
  NEUTRAL_PERMISSION_MODES,
  ResumeUnavailableError,
} from './contract.ts';
import type {
  AgentEvent,
  DeliverArgs,
  FilesystemPermission,
  HarnessAdapter,
  HarnessSessionRef,
  NeutralPermissionMode,
  NeutralPermissionModeMap,
  PermissionIssue,
  StartArgs,
  StepPermissions,
} from './contract.ts';
import type { LintFinding } from './types.ts';
import { ADMITTED_OWENLOOP_KEYS, filterOwenloopEnv } from './child-env.ts';
import { findExecutableOnPath } from './executable.ts';
import { dangerousCommand, isInside } from './gatekeeper.ts';
import { startStdioRpc, type StdioRpcClient } from './jsonrpc-stdio.ts';
import {
  normalizeStepPermissions,
  preflightPermissionCeiling,
  resolvePermissionModeCeiling,
  validateHarnessOptions,
} from './permissions.ts';

/** ACP protocol major version spoken by this transport. */
export const ACP_PROTOCOL_VERSION = 1;

const OWENLOOP_MCP_NAME = 'owenloop';
const CLIENT_INFO = { name: 'owenloop', version: '0.1.0' } as const;
const SETUP_TIMEOUT_MS = 30_000;
/**
 * Default wall-clock ceiling for one ACP `session/prompt` turn (90 minutes).
 * Bounded liveness is enforced independently by the 5m/10m inactivity watchdog
 * (`DEFAULT_ACP_IDLE_TIMEOUT_MS` / `DEFAULT_ACP_TOOL_IDLE_TIMEOUT_MS`), so
 * long, actively progressing build/test turns are not killed at 60m right
 * before submitting.
 */
export const DEFAULT_ACP_PROMPT_TIMEOUT_MS = 90 * 60_000;
export const MIN_ACP_PROMPT_TIMEOUT_MS = 1_000;
/** 6 hours — safely below Node's 32-bit `setTimeout` limit (~24.8 days). */
export const MAX_ACP_PROMPT_TIMEOUT_MS = 6 * 60 * 60_000;
export const ACP_PROMPT_TIMEOUT_ENV = 'OWENLOOP_PROMPT_TIMEOUT_MS';

function parseBoundedPromptTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_ACP_PROMPT_TIMEOUT_MS ||
    parsed > MAX_ACP_PROMPT_TIMEOUT_MS
  ) {
    return undefined;
  }
  return parsed;
}

/**
 * Resolve the effective ACP `session/prompt` wall-clock timeout (ms).
 * Precedence: valid `OWENLOOP_PROMPT_TIMEOUT_MS` env var → `configPromptTimeoutMs`
 * → `DEFAULT_ACP_PROMPT_TIMEOUT_MS` (90 minutes).
 *
 * Only canonical base-10 integer strings within
 * `[MIN_ACP_PROMPT_TIMEOUT_MS, MAX_ACP_PROMPT_TIMEOUT_MS]` are accepted;
 * malformed or out-of-range values fall back to the configured default.
 */
export function resolveAcpPromptTimeoutMs(
  env: Record<string, string | undefined> = process.env,
  configPromptTimeoutMs?: number,
): number {
  const envPrompt = parseBoundedPromptTimeoutMs(env[ACP_PROMPT_TIMEOUT_ENV]);
  if (envPrompt !== undefined) return envPrompt;
  if (
    configPromptTimeoutMs !== undefined &&
    Number.isSafeInteger(configPromptTimeoutMs) &&
    configPromptTimeoutMs >= MIN_ACP_PROMPT_TIMEOUT_MS &&
    configPromptTimeoutMs <= MAX_ACP_PROMPT_TIMEOUT_MS
  ) {
    return configPromptTimeoutMs;
  }
  return DEFAULT_ACP_PROMPT_TIMEOUT_MS;
}
/**
 * Default inactivity ceiling during an active `session/prompt` turn when no
 * tool call is currently in progress (5 minutes). Catches deadlocked ACP
 * servers (e.g. an async subagent wait that never resolves) without aborting
 * legitimate multi-minute reasoning or subagent waits.
 */
export const DEFAULT_ACP_IDLE_TIMEOUT_MS = 5 * 60_000;
/**
 * Longer silence ceiling while at least one ACP tool call is in progress
 * (e.g. a long test suite or build command whose stdio is buffered until exit).
 */
export const DEFAULT_ACP_TOOL_IDLE_TIMEOUT_MS = 10 * 60_000;
export const ACP_IDLE_TIMEOUT_ENV = 'OWENLOOP_ACP_IDLE_TIMEOUT_MS';
export const ACP_TOOL_IDLE_TIMEOUT_ENV = 'OWENLOOP_ACP_TOOL_IDLE_TIMEOUT_MS';
export const MIN_ACP_IDLE_TIMEOUT_MS = 1;
export const MAX_ACP_IDLE_TIMEOUT_MS = MAX_ACP_PROMPT_TIMEOUT_MS;

function parseBoundedIdleTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_ACP_IDLE_TIMEOUT_MS ||
    parsed > MAX_ACP_IDLE_TIMEOUT_MS
  ) {
    return undefined;
  }
  return parsed;
}

/**
 * Resolve the effective ACP inactivity silence ceiling (ms) when no tool call
 * is in flight. Precedence: valid `OWENLOOP_ACP_IDLE_TIMEOUT_MS` env var →
 * valid `settingsIdleTimeoutMs` → valid `configIdleTimeoutMs` →
 * `DEFAULT_ACP_IDLE_TIMEOUT_MS` (5 minutes).
 */
export function resolveAcpIdleTimeoutMs(
  env: Record<string, string | undefined> = process.env,
  settingsIdleTimeoutMs?: number,
  configIdleTimeoutMs?: number,
): number {
  const envIdle = parseBoundedIdleTimeoutMs(env[ACP_IDLE_TIMEOUT_ENV]);
  if (envIdle !== undefined) return envIdle;
  if (
    settingsIdleTimeoutMs !== undefined &&
    Number.isSafeInteger(settingsIdleTimeoutMs) &&
    settingsIdleTimeoutMs >= MIN_ACP_IDLE_TIMEOUT_MS &&
    settingsIdleTimeoutMs <= MAX_ACP_IDLE_TIMEOUT_MS
  ) {
    return settingsIdleTimeoutMs;
  }
  if (
    configIdleTimeoutMs !== undefined &&
    Number.isSafeInteger(configIdleTimeoutMs) &&
    configIdleTimeoutMs >= MIN_ACP_IDLE_TIMEOUT_MS &&
    configIdleTimeoutMs <= MAX_ACP_IDLE_TIMEOUT_MS
  ) {
    return configIdleTimeoutMs;
  }
  return DEFAULT_ACP_IDLE_TIMEOUT_MS;
}
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error', 'denied']);
const CANCEL_SETTLE_MS = 2_000;
const PROGRESS_TEXT_CAP = 2_000;
const LOCATION_CAP = 80;
const MAX_CACHED_TOOL_CALLS = 256;

const MOUNT_ENV_KEEP = ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'] as const;

const OWN_MCP_TOOLS = ['get_order', 'submit', 'reject', 'ask', 'put_file_artifact'] as const;
const HOLD_VALUE_FLAGS = new Set([
  '--order', '--workflow', '--session', '--origin', '--as', '--shift',
  '--heartbeat-interval', '--jump-tolerance',
]);

const BASE_KNOWN_FIELDS = [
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
  'mcpServers',
] as const;

const PATH_INPUT_KEYS = [
  'path',
  'file_path',
  'filePath',
  'notebook_path',
  'Path',
  'AbsolutePath',
  'TargetFile',
  'File',
  'DirectoryPath',
  'SearchPath',
  'SearchDirectory',
  'cwd',
  'Cwd',
  'workdir',
  'WorkingDirectory',
  'dir',
  'directory',
  'root',
  'source',
  'src',
  'dest',
  'destination',
  'target',
  'paths',
  'files',
  'Paths',
  'Files',
  'TargetFiles',
  'Directories',
] as const;

const COMMAND_INPUT_KEYS = ['command', 'CommandLine', 'cmd'] as const;

export type AcpGatePolicy = 'allow-all' | 'classifier' | 'human-gate';

export interface AcpMcpEnvEntry {
  name: string;
  value: string;
}

export interface AcpMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: AcpMcpEnvEntry[];
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpToolCallInfo {
  toolCallId: string;
  /** Display name (`rawName ?? title ?? 'tool'`). */
  name: string;
  /** Explicit wire `toolCall.name` without `title` fallback (for strict matching). */
  rawName?: string;
  title?: string;
  kind?: string;
  locations: string[];
  rawInput: Record<string, unknown>;
}

export type AcpGateVerdict =
  | { decision: 'allow' }
  | { decision: 'escalate'; reason: string };

export interface AcpAdapterConfig {
  /** Registry harness id. */
  id: string;
  /** Resolve the executable path or bare command name. */
  resolveBin(env?: Record<string, string | undefined>): string;
  /** Arguments passed to the executable to launch its ACP stdio server. */
  spawnArgs: readonly string[];
  /**
   * Optional child environment hook invoked AFTER `filterOwenloopEnv(process.env)`.
   * The returned env is filtered again through `filterOwenloopEnv` so no adapter
   * can bypass the `OWENLOOP_*` namespace allowlist.
   */
  buildEnv?(
    filteredBaseEnv: Record<string, string | undefined>,
    permissions: StepPermissions,
  ): Record<string, string | undefined>;
  /** Native mode strings accepted by this ACP server. */
  nativeModes: ReadonlySet<string>;
  /** Exhaustive neutral `permissionMode` mapping (`null` refuses in preflight). */
  neutralPermissionModes: NeutralPermissionModeMap;
  /** Human-readable reason used when a neutral `permissionMode` maps to `null`. */
  unsupportedPermissionModeReason?(mode: string): string;
  /** Map normalized permissions to the ACP `session/set_mode` modeId (if any). */
  resolveSessionMode(permissions: StepPermissions): string | undefined;
  /** Map normalized permissions to the host-side ACP permission gate policy. */
  resolveGatePolicy(permissions: StepPermissions): AcpGatePolicy;
  /** Optional mapping from authored/omitted mode onto the neutral ceiling ladder. */
  effectivePermissionMode?(permissions: StepPermissions): NeutralPermissionMode | undefined;
  /** Optional `configId` used with `session/set_config_option` for `effort`. */
  effortConfigId?: string;
  /**
   * Recognizes a tool call targeting the worker-mounted `owenloop` MCP server
   * so `submit`/`ask`/`get_order` are never stranded under `ask` or `auto-safe`.
   */
  isOwnMcpToolCall?(
    toolCall: AcpToolCallInfo,
    allowedOwnTools: ReadonlySet<string>,
  ): boolean;
  /** True only when the server explicitly reports that the session token is unknown. */
  isResumeMiss(err: unknown): boolean;
  /** Human-facing interactive CLI resume command for `owenloop work sessions`. */
  resumeCommand(ref: HarnessSessionRef): { command: string; args: string[] };
  /** Extra adapter-specific bag keys recognized by `lintStep`. */
  extraKnownFields?: readonly string[];
  /** Optional default silence timeout (ms) when no tool call is in progress. */
  idleTimeoutMs?: number;
  /** Optional silence timeout (ms) while at least one tool call is in progress. */
  toolIdleTimeoutMs?: number;
  /** Optional wall-clock timeout (ms) for one `session/prompt` turn. */
  promptTimeoutMs?: number;
}

function isPlainMap(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asMap(v: unknown): Record<string, unknown> {
  return isPlainMap(v) ? v : {};
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function cap(text: string): string {
  return text.length > PROGRESS_TEXT_CAP ? `${text.slice(0, PROGRESS_TEXT_CAP)}…` : text;
}

function summarizeLocation(text: string, maxChars = LOCATION_CAP): string {
  const oneLine = text.replace(/\s+/gu, ' ').trim();
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 1)}…` : oneLine;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

function noop(): void {
  /* settled promise at teardown is informational */
}

/** Validate and read the `--mcp-tools` positive selector from the holder argv. */
export function readOwnMcpTools(args: readonly string[]): string[] {
  let selected: string[] = [...OWN_MCP_TOOLS];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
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
    selected = names;
  }
  return selected;
}

/** Forward only admitted `OWENLOOP_*` keys plus XDG/HOME roots to the holder mount. */
export function buildMountEnvList(
  source: Record<string, string | undefined> = process.env,
): AcpMcpEnvEntry[] {
  const out: AcpMcpEnvEntry[] = [];
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (ADMITTED_OWENLOOP_KEYS.has(name) || (MOUNT_ENV_KEEP as readonly string[]).includes(name)) {
      out.push({ name, value });
    }
  }
  return out;
}

/** Build the ACP v1 `mcpServers` list. Worker-owned `owenloop` always wins clashes. */
export function buildAcpMcpServers(
  owenloopMcp: { command: string; args: string[] },
  extensions: Record<string, unknown>,
  envSource: Record<string, string | undefined> = process.env,
): AcpMcpServerSpec[] {
  // Always validate the holder tool selector even though ACP servers do not
  // take a per-server tool allow-list field.
  readOwnMcpTools(owenloopMcp.args);

  const servers: AcpMcpServerSpec[] = [];
  const extra = extensions['mcpServers'];
  if (isPlainMap(extra)) {
    for (const [name, raw] of Object.entries(extra)) {
      if (name === OWENLOOP_MCP_NAME) continue;
      if (!isPlainMap(raw)) continue;
      const command = str(raw['command']);
      if (command === undefined) continue;
      const args = Array.isArray(raw['args'])
        ? raw['args'].filter((a): a is string => typeof a === 'string')
        : [];
      const env: AcpMcpEnvEntry[] = [];
      if (isPlainMap(raw['env'])) {
        for (const [k, v] of Object.entries(raw['env'])) {
          if (typeof v === 'string') env.push({ name: k, value: v });
        }
      } else if (Array.isArray(raw['env'])) {
        for (const entry of raw['env']) {
          const item = asMap(entry);
          const k = str(item['name']);
          const v = typeof item['value'] === 'string' ? item['value'] : undefined;
          if (k !== undefined && v !== undefined) env.push({ name: k, value: v });
        }
      }
      servers.push({ name, command, args, env });
    }
  }

  servers.push({
    name: OWENLOOP_MCP_NAME,
    command: owenloopMcp.command,
    args: [...owenloopMcp.args],
    env: buildMountEnvList(envSource),
  });
  return servers;
}

export function acpPreflight(
  config: AcpAdapterConfig,
  permissions: StepPermissions,
  ceiling?: NeutralPermissionMode,
): PermissionIssue[] {
  const issues: PermissionIssue[] = [];
  const acceptedModes = new Set<string>([...config.nativeModes, ...NEUTRAL_PERMISSION_MODES]);

  if (permissions.maxTurns !== undefined) {
    issues.push({
      field: 'maxTurns',
      message: 'maxTurns is unsupported by this adapter because ACP has no turn limit parameter',
    });
  }
  if (permissions.tools !== undefined) {
    issues.push({ field: 'tools', message: 'tool allow-lists are unsupported by this adapter' });
  }
  if (permissions.disallowedTools !== undefined) {
    issues.push({ field: 'disallowedTools', message: 'tool deny-lists are unsupported by this adapter' });
  }
  if (permissions.filesystem === 'read-only' || permissions.filesystem === 'workspace-write') {
    issues.push({
      field: 'filesystem',
      message: `filesystem '${permissions.filesystem}' is unsupported by this adapter because ACP does not enforce OS-level filesystem sandboxing`,
    });
  }
  if (permissions.network === 'owenloop-only') {
    issues.push({
      field: 'network',
      message: "network 'owenloop-only' is unsupported by this adapter",
    });
  }
  const authoredMode = permissions.permissionMode;
  if (authoredMode !== undefined) {
    if (!acceptedModes.has(authoredMode)) {
      issues.push({
        field: 'permissionMode',
        message: `permissionMode must be one of ${[...acceptedModes].join('|')}`,
      });
    } else if (
      isNeutralPermissionMode(authoredMode) &&
      config.neutralPermissionModes[authoredMode] === null
    ) {
      issues.push({
        field: 'permissionMode',
        message:
          config.unsupportedPermissionModeReason?.(authoredMode) ??
          `permissionMode '${authoredMode}' is unsupported by this adapter`,
      });
    }
  }
  const activeCeiling = resolvePermissionModeCeiling(permissions, ceiling);
  if (activeCeiling !== undefined) {
    const ceilingIssue = preflightPermissionCeiling(
      permissions,
      activeCeiling,
      config.effectivePermissionMode
        ? (p) => config.effectivePermissionMode!(p)
        : undefined,
    );
    if (ceilingIssue !== undefined && !issues.some((i) => i.field === 'permissionMode')) {
      issues.push(ceilingIssue);
    }
  }
  return issues;
}

export function acpLintStep(
  config: AcpAdapterConfig,
  bag: Record<string, unknown>,
  step: string,
): LintFinding[] {
  const knownFields = new Set<string>([
    ...BASE_KNOWN_FIELDS,
    ...(config.extraKnownFields ?? []),
  ]);
  const findings: LintFinding[] = [
    ...validateHarnessOptions(bag, step),
    ...acpPreflight(config, normalizeStepPermissions(bag)).map((issue) => ({
      severity: 'error' as const,
      step,
      message: issue.message,
      ...(issue.field !== undefined ? { field: issue.field } : {}),
    })),
  ];

  for (const key of Object.keys(bag)) {
    if (!knownFields.has(key)) {
      findings.push({
        severity: 'warning',
        step,
        field: key,
        message: `unknown field '${key}' — known fields: ${[...knownFields].join(', ')}`,
      });
    }
  }
  if ('mcpServers' in bag && !isPlainMap(bag['mcpServers'])) {
    findings.push({ severity: 'error', step, field: 'mcpServers', message: 'mcpServers must be a map' });
  }
  if (isPlainMap(bag['mcpServers']) && OWENLOOP_MCP_NAME in bag['mcpServers']) {
    findings.push({
      severity: 'warning',
      step,
      field: 'mcpServers',
      message: 'mcpServers.owenloop is reserved and is replaced by the worker at start',
    });
  }
  return findings;
}

/** Parse one ACP `tool_call` / `tool_call_update` object into `AcpToolCallInfo`. */
export function parseAcpToolCall(raw: unknown): AcpToolCallInfo {
  const tc = asMap(raw);
  const rawLocations = Array.isArray(tc['locations']) ? tc['locations'] : [];
  const locations: string[] = [];
  for (const loc of rawLocations) {
    const path = str(asMap(loc)['path']);
    if (path !== undefined) locations.push(path);
  }
  const rawInput = isPlainMap(tc['rawInput'])
    ? tc['rawInput']
    : isPlainMap(tc['args'])
      ? tc['args']
      : {};
  const rawName = str(tc['name']);
  const title = str(tc['title']);
  const kind = str(tc['kind']);
  return {
    toolCallId: str(tc['toolCallId']) ?? 'unknown',
    name: rawName ?? title ?? 'tool',
    ...(rawName !== undefined ? { rawName } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(kind !== undefined ? { kind } : {}),
    locations,
    rawInput,
  };
}

/** Merge a sparse `ToolCallUpdate` over previously observed metadata for the same `toolCallId`. */
export function mergeAcpToolCall(
  prior: AcpToolCallInfo | undefined,
  incoming: AcpToolCallInfo,
): AcpToolCallInfo {
  if (prior === undefined) return incoming;
  const rawName = incoming.rawName ?? prior.rawName;
  const title = incoming.title ?? prior.title;
  const kind = incoming.kind ?? prior.kind;
  const locations = incoming.locations.length > 0 ? incoming.locations : prior.locations;
  const rawInput = { ...prior.rawInput, ...incoming.rawInput };
  return {
    toolCallId: incoming.toolCallId !== 'unknown' ? incoming.toolCallId : prior.toolCallId,
    name: rawName ?? title ?? prior.name,
    ...(rawName !== undefined ? { rawName } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(kind !== undefined ? { kind } : {}),
    locations,
    rawInput,
  };
}

/** Parse the `session/request_permission` params into normalized structures. */
export function parseAcpPermissionParams(params: unknown): {
  toolCall: AcpToolCallInfo;
  options: AcpPermissionOption[];
} {
  const p = asMap(params);
  const toolCall = parseAcpToolCall(p['toolCall']);
  const rawOptions = Array.isArray(p['options']) ? p['options'] : [];
  const options: AcpPermissionOption[] = [];
  for (const rawOpt of rawOptions) {
    const o = asMap(rawOpt);
    const optionId = str(o['optionId']);
    if (optionId === undefined) continue;
    options.push({
      optionId,
      ...(str(o['name']) !== undefined ? { name: str(o['name'])! } : {}),
      ...(str(o['kind']) !== undefined ? { kind: str(o['kind'])! } : {}),
    });
  }
  return { toolCall, options };
}

export function extractCommandString(rawInput: Record<string, unknown>): string | undefined {
  for (const key of COMMAND_INPUT_KEYS) {
    const v = rawInput[key];
    if (typeof v === 'string' && v !== '') return v;
    if (Array.isArray(v)) {
      const parts = v.filter((part): part is string => typeof part === 'string');
      if (parts.length > 0) return parts.join(' ');
    }
  }
  return undefined;
}

function extractCandidatePaths(toolCall: AcpToolCallInfo): string[] {
  const out = [...toolCall.locations];
  for (const key of PATH_INPUT_KEYS) {
    const v = toolCall.rawInput[key];
    if (typeof v === 'string' && v !== '') {
      out.push(v);
    } else if (Array.isArray(v)) {
      for (const entry of v) {
        if (typeof entry === 'string' && entry !== '') out.push(entry);
      }
    }
  }
  return out;
}

function isTildePath(candidate: string): boolean {
  return candidate === '~' || candidate.startsWith('~/');
}

/**
 * Clamp an ACP gate policy against a host `permissionModeCeiling`.
 * `allow-all` is admitted ONLY when `ceiling` is absent or `'full-access'`.
 */
export function enforceAcpGatePolicyCeiling(
  policy: AcpGatePolicy,
  ceiling?: NeutralPermissionMode,
): AcpGatePolicy {
  if (ceiling === undefined || ceiling === 'full-access') return policy;
  if (ceiling === 'ask') return 'human-gate';
  return policy === 'allow-all' ? 'classifier' : policy;
}

/**
 * Decide whether an ACP `session/request_permission` tool call can proceed
 * automatically under the step's gate policy or must escalate.
 */
export function classifyAcpPermissionRequest(
  toolCall: AcpToolCallInfo,
  workdir: string,
  policy: AcpGatePolicy,
  filesystem: FilesystemPermission | undefined,
  isOwnMcp: boolean,
  ceiling?: NeutralPermissionMode,
): AcpGateVerdict {
  if (isOwnMcp) return { decision: 'allow' };
  const effectivePolicy = enforceAcpGatePolicyCeiling(policy, ceiling);
  if (effectivePolicy === 'allow-all' && (ceiling === undefined || ceiling === 'full-access')) {
    return { decision: 'allow' };
  }

  const isSafeReadKind = toolCall.kind === 'read' || toolCall.kind === 'search';
  const paths = extractCandidatePaths(toolCall);

  if (filesystem !== 'unrestricted' || !isSafeReadKind) {
    for (const candidate of paths) {
      if (isTildePath(candidate) || !isInside(workdir, candidate)) {
        return {
          decision: 'escalate',
          reason: `\`${candidate}\` is outside this step's working directory (\`${workdir}\`)`,
        };
      }
    }
    // Fail closed when a read/search call omits verifiable path metadata under
    // restricted filesystem semantics (e.g. sparse update or unrecognized key,
    // or a network search tagged `search` under `ask`).
    if (toolCall.kind === 'read' && paths.length === 0) {
      return {
        decision: 'escalate',
        reason: `\`${toolCall.name}\` did not supply a verifiable path inside \`${workdir}\``,
      };
    }
  }

  if (effectivePolicy === 'human-gate') {
    if (isSafeReadKind) {
      // Under `ask`, a `search` call with no verifiable local path (for example
      // a web search) escalates rather than bypassing the human gate.
      if (toolCall.kind === 'search' && paths.length === 0 && filesystem !== 'unrestricted') {
        return {
          decision: 'escalate',
          reason: `permissionMode is \`ask\`, and \`${toolCall.name}\` did not supply a verifiable path inside \`${workdir}\``,
        };
      }
      return { decision: 'allow' };
    }
    return {
      decision: 'escalate',
      reason: `permissionMode is \`ask\`, so \`${toolCall.name}\` needs a person's approval`,
    };
  }

  // `classifier` (`auto-safe`) policy: check shell commands against the deny-list.
  const command = extractCommandString(toolCall.rawInput);
  if (command !== undefined) {
    const what = dangerousCommand(command);
    if (what !== undefined) {
      return { decision: 'escalate', reason: `the command ${what}` };
    }
  }

  // Fail closed when a sparse permission update carries no kind, no paths, and
  // no command or rawInput at all — we cannot verify safety without call data.
  if (
    toolCall.kind === undefined &&
    paths.length === 0 &&
    Object.keys(toolCall.rawInput).length === 0
  ) {
    return {
      decision: 'escalate',
      reason: `\`${toolCall.name}\` carried no verifiable tool metadata`,
    };
  }

  return { decision: 'allow' };
}

/**
 * Choose an ACP `RequestPermissionResponse` outcome.
 *
 * NEVER selects `allow_always`: a single approval must never become a standing
 * session-wide grant for unreviewed future calls.
 */
export function pickPermissionResponse(
  options: readonly AcpPermissionOption[],
  allow: boolean,
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  if (allow) {
    const once = options.find((o) => o.kind === 'allow_once');
    if (once !== undefined) {
      return { outcome: { outcome: 'selected', optionId: once.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }
  const reject =
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always');
  if (reject !== undefined) {
    return { outcome: { outcome: 'selected', optionId: reject.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function extractTextFromContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  const obj = asMap(content);
  if (typeof obj['text'] === 'string') return obj['text'];
  const nested = asMap(obj['content']);
  if (typeof nested['text'] === 'string') return nested['text'];
  return undefined;
}

/**
 * Map one ACP server→client notification (`session/update`) to an `AgentEvent`,
 * optional assistant text chunk, and optional parsed tool-call update. Pure and total.
 */
export function mapAcpNotification(
  method: string,
  params: unknown,
): { event?: AgentEvent; assistantChunk?: string; toolCall?: AcpToolCallInfo; toolStatus?: string } {
  if (method !== 'session/update') return {};
  const update = asMap(asMap(params)['update']);
  const kind = str(update['sessionUpdate']);
  switch (kind) {
    case 'agent_message_chunk': {
      const text = extractTextFromContent(update['content']) ?? str(update['text']);
      if (text === undefined || text === '') return {};
      return {
        assistantChunk: text,
        event: { kind: 'progress', text: cap(text), delta: true },
      };
    }

    case 'agent_thought_chunk': {
      const text = extractTextFromContent(update['content']) ?? str(update['text']);
      if (text === undefined || text === '') return {};
      return { event: { kind: 'progress', text: cap(text), delta: true } };
    }

    case 'tool_call':
    case 'tool_call_update': {
      const parsed = parseAcpToolCall(update);
      const status = str(update['status']);
      // TOOL INPUTS ARE NEVER LOGGED. Never include `rawInput`, command
      // strings, or free-form titles (which may echo command arguments or
      // secrets). Emit only safe structural metadata: tool name, status,
      // toolCallId, and file locations (paths only).
      const safeName = parsed.rawName ?? parsed.kind ?? 'tool';
      const locationParts: string[] = [];
      if (parsed.locations.length > 0) {
        const shown = parsed.locations.slice(0, 3).map((loc) => summarizeLocation(loc)).filter((loc) => loc !== '');
        if (shown.length > 0) {
          const suffix = parsed.locations.length > 3 ? `, +${parsed.locations.length - 3} more` : '';
          locationParts.push(`locations=[${shown.join(', ')}${suffix}]`);
        }
      }
      const parts = [
        kind,
        safeName,
        ...(status !== undefined ? [status] : []),
        ...(parsed.toolCallId !== 'unknown' ? [parsed.toolCallId] : []),
        ...locationParts,
      ];
      const isTerminal = status !== undefined && TERMINAL_TOOL_STATUSES.has(status.toLowerCase());
      return {
        event: {
          kind: 'progress',
          text: cap(parts.join(' ')),
          tool: { name: safeName, status: isTerminal ? 'ended' : 'started' },
        },
        toolCall: parsed,
        ...(status !== undefined ? { toolStatus: status } : {}),
      };
    }

    default:
      return {};
  }
}

function readConfigOptions(res: Record<string, unknown>): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  const raw = res['configOptions'];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    const obj = asMap(item);
    const id = str(obj['id']);
    if (id !== undefined) out.set(id, str(obj['currentValue']));
  }
  return out;
}

function readCurrentMode(res: Record<string, unknown>, configOpts: Map<string, string | undefined>): string | undefined {
  return str(asMap(res['modes'])['currentModeId']) ?? configOpts.get('mode');
}

function readReportedModel(res: Record<string, unknown>, configOpts: Map<string, string | undefined>): string | undefined {
  return configOpts.get('model') ?? str(asMap(res['models'])['currentModelId']);
}

interface LiveAcpSession {
  client: StdioRpcClient;
  sessionId: string;
  sessionAbort: AbortController;
  exited: boolean;
  activePrompt?: Promise<unknown>;
  teardownPromise?: Promise<void>;
}

/** Build a complete `HarnessAdapter` backed by ACP v1 stdio JSON-RPC. */
export function createAcpAdapter(config: AcpAdapterConfig): HarnessAdapter {
  const sessions = new Map<string, LiveAcpSession>();

  const preflight = (permissions: StepPermissions): PermissionIssue[] =>
    acpPreflight(config, permissions);

  const lintStep = (bag: Record<string, unknown>, step: string): LintFinding[] =>
    acpLintStep(config, bag, step);

  function assertPreflight(permissions: StepPermissions, ceiling?: NeutralPermissionMode): void {
    const issues = acpPreflight(config, permissions, ceiling);
    if (issues.length > 0) {
      throw new Error(issues.map((i) => i.message).join('; '));
    }
  }

  function recordToolCall(cache: Map<string, AcpToolCallInfo>, incoming: AcpToolCallInfo): void {
    if (incoming.toolCallId === 'unknown') return;
    const merged = mergeAcpToolCall(cache.get(incoming.toolCallId), incoming);
    if (!cache.has(incoming.toolCallId) && cache.size >= MAX_CACHED_TOOL_CALLS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(incoming.toolCallId, merged);
  }

  async function teardownSession(session: LiveAcpSession): Promise<void> {
    if (session.teardownPromise !== undefined) return session.teardownPromise;
    session.teardownPromise = (async (): Promise<void> => {
      session.sessionAbort.abort();
      if (session.activePrompt !== undefined && !session.exited) {
        try {
          session.client.notify('session/cancel', { sessionId: session.sessionId });
          await Promise.race([
            session.activePrompt.then(noop, noop),
            sleepUnref(CANCEL_SETTLE_MS),
          ]);
        } catch {
          // Best-effort cancellation.
        }
      }
      try {
        await session.client.dispose();
      } catch {
        // Idempotent teardown.
      }
    })();
    return session.teardownPromise;
  }

  interface AcpActivityTracker {
    onActivity(): void;
    onToolUpdate(toolCallId: string, status: string | undefined): void;
    pause(): void;
    resume(): void;
  }

  function resolveTurnTimeouts(args: DeliverArgs): {
    idleTimeoutMs: number;
    toolIdleTimeoutMs: number;
    promptTimeoutMs: number;
    invalidIdleEnv: boolean;
    invalidToolIdleEnv: boolean;
    invalidPromptEnv: boolean;
  } {
    const rawIdleEnv = process.env[ACP_IDLE_TIMEOUT_ENV];
    const invalidIdleEnv =
      rawIdleEnv !== undefined &&
      rawIdleEnv.trim() !== '' &&
      parseBoundedIdleTimeoutMs(rawIdleEnv) === undefined;
    const rawToolIdleEnv = process.env[ACP_TOOL_IDLE_TIMEOUT_ENV];
    const envToolIdle = parseBoundedIdleTimeoutMs(rawToolIdleEnv);
    const invalidToolIdleEnv =
      rawToolIdleEnv !== undefined &&
      rawToolIdleEnv.trim() !== '' &&
      envToolIdle === undefined;
    const idleTimeoutMs =
      args.recoveryPolicy?.idleTimeoutMs ??
      resolveAcpIdleTimeoutMs(process.env, args.acpIdleTimeoutMs, config.idleTimeoutMs);
    const toolIdleTimeoutMs =
      envToolIdle ??
      config.toolIdleTimeoutMs ??
      Math.max(idleTimeoutMs, DEFAULT_ACP_TOOL_IDLE_TIMEOUT_MS);
    const rawPromptEnv = process.env[ACP_PROMPT_TIMEOUT_ENV];
    const invalidPromptEnv =
      rawPromptEnv !== undefined &&
      rawPromptEnv.trim() !== '' &&
      parseBoundedPromptTimeoutMs(rawPromptEnv) === undefined;
    const promptTimeoutMs = resolveAcpPromptTimeoutMs(process.env, config.promptTimeoutMs);
    return {
      idleTimeoutMs,
      toolIdleTimeoutMs,
      promptTimeoutMs,
      invalidIdleEnv,
      invalidToolIdleEnv,
      invalidPromptEnv,
    };
  }

  async function openClient(
    args: DeliverArgs,
    onEvent: (e: AgentEvent) => void,
    shouldEmitPromptUpdates: () => boolean,
    onAssistantChunk: (chunk: string) => void,
    allowedOwnTools: ReadonlySet<string>,
    getActivityTracker: () => AcpActivityTracker | undefined,
  ): Promise<{
    client: StdioRpcClient;
    sessionAbort: AbortController;
    isExited: () => boolean;
    bindSession: (session: LiveAcpSession) => void;
    reportExit: (exitCode: number | null, error: string | undefined) => void;
    clearAbortListener: () => void;
  }> {
    const signal = args.streamRecoverySignal;
    signal?.throwIfAborted();

    const activeCeiling = resolvePermissionModeCeiling(args.permissions, args.permissionModeCeiling);
    const effectivePermissions: StepPermissions =
      activeCeiling !== undefined && args.permissions.permissionModeCeiling !== activeCeiling
        ? { ...args.permissions, permissionModeCeiling: activeCeiling }
        : args.permissions;
    const gatePolicy = enforceAcpGatePolicyCeiling(
      config.resolveGatePolicy(effectivePermissions),
      activeCeiling,
    );
    const sessionAbort = new AbortController();
    const seenToolCalls = new Map<string, AcpToolCallInfo>();
    let exited = false;
    let boundSession: LiveAcpSession | undefined;
    let exitReported = false;

    const reportExit = (exitCode: number | null, error: string | undefined): void => {
      if (exitReported) return;
      exitReported = true;
      onEvent({ kind: 'exited', exitCode, ...(error !== undefined ? { error } : {}) });
    };

    const approvalSignal =
      signal !== undefined
        ? AbortSignal.any([sessionAbort.signal, signal])
        : sessionAbort.signal;

    const filteredBase = filterOwenloopEnv(process.env);
    const childEnv = filterOwenloopEnv(
      config.buildEnv ? config.buildEnv(filteredBase, effectivePermissions) : filteredBase,
    );

    const client = startStdioRpc({
      command: config.resolveBin(),
      args: [...config.spawnArgs],
      cwd: args.cwd,
      env: childEnv,
      onNotification: (method, params) => {
        if (signal?.aborted || sessionAbort.signal.aborted) return;
        const mapped = mapAcpNotification(method, params);
        if (mapped.toolCall !== undefined) {
          recordToolCall(seenToolCalls, mapped.toolCall);
          if (shouldEmitPromptUpdates()) {
            getActivityTracker()?.onToolUpdate(mapped.toolCall.toolCallId, mapped.toolStatus);
          }
        }
        if (shouldEmitPromptUpdates()) {
          getActivityTracker()?.onActivity();
        }
        if (!shouldEmitPromptUpdates()) return;
        if (mapped.assistantChunk !== undefined) onAssistantChunk(mapped.assistantChunk);
        if (mapped.event !== undefined) onEvent(mapped.event);
      },
      onServerRequest: async (method, params) => {
        if (shouldEmitPromptUpdates()) getActivityTracker()?.onActivity();
        if (method === 'session/request_permission') {
          const { toolCall: rawCall, options } = parseAcpPermissionParams(params);
          if (signal?.aborted || sessionAbort.signal.aborted) {
            return pickPermissionResponse(options, false);
          }
          const toolCall =
            rawCall.toolCallId !== 'unknown'
              ? mergeAcpToolCall(seenToolCalls.get(rawCall.toolCallId), rawCall)
              : rawCall;
          const isOwnMcp = config.isOwnMcpToolCall?.(toolCall, allowedOwnTools) ?? false;
          const verdict = classifyAcpPermissionRequest(
            toolCall,
            args.cwd,
            gatePolicy,
            args.permissions.filesystem,
            isOwnMcp,
            activeCeiling,
          );
          if (verdict.decision === 'allow') {
            return pickPermissionResponse(options, true);
          }
          if (args.approvals !== undefined) {
            let denial = 'the approval channel produced no answer';
            getActivityTracker()?.pause();
            try {
              const outcome = await args.approvals({
                toolUseId: toolCall.toolCallId,
                toolName: toolCall.name,
                toolInput: toolCall.rawInput,
                reason: verdict.reason,
                title: cap(toolCall.title ?? toolCall.name),
                signal: approvalSignal,
              });
              if (outcome.decision === 'approved') {
                onEvent({ kind: 'progress', text: `approved '${toolCall.name}': ${cap(toolCall.title ?? toolCall.name)}` });
                return pickPermissionResponse(options, true);
              }
              denial = outcome.note !== undefined && outcome.note !== ''
                ? `${outcome.reason ?? 'denied'} — ${outcome.note}`
                : (outcome.reason ?? 'denied');
            } catch (err) {
              denial = `the approval channel failed: ${describe(err)}`;
            } finally {
              getActivityTracker()?.resume();
            }
            onEvent({ kind: 'progress', text: `denied '${toolCall.name}': ${cap(denial)}` });
            return pickPermissionResponse(options, false);
          }
          onEvent({
            kind: 'progress',
            text: `refusing '${toolCall.name}': ${cap(verdict.reason)}`,
          });
          return pickPermissionResponse(options, false);
        }

        onEvent({ kind: 'progress', text: `refusing unsupported server request '${method}'` });
        throw new Error(`'${method}' is not supported by this host`);
      },
      onStderr: (line) => {
        // Raw child stderr must NOT reset the ACP idle timer: a wedged server
        // emitting periodic stderr warnings would otherwise defeat the 3m/10m
        // silence ceiling without producing any real JSON-RPC progress.
        const text = cap(line);
        onEvent({ kind: 'progress', text, failure: text });
      },
      onExit: (code, exitSignal) => {
        exited = true;
        if (boundSession !== undefined) boundSession.exited = true;
        sessionAbort.abort();
        signal?.removeEventListener('abort', onAbort);
        reportExit(code, exitSignal === null ? undefined : `killed by ${exitSignal}`);
      },
    });

    // Single coordinated abort handler: if a prompt turn is active, send
    // `session/cancel` BEFORE disposing so stdin is still open for the cancel.
    function onAbort(): void {
      sessionAbort.abort();
      if (boundSession !== undefined) {
        void teardownSession(boundSession);
      } else {
        void client.dispose();
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const init = asMap(
        await client.request(
          'initialize',
          {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: CLIENT_INFO,
          },
          SETUP_TIMEOUT_MS,
        ),
      );
      signal?.throwIfAborted();
      const info = asMap(init['agentInfo']);
      const agentLabel = [str(info['name']), str(info['version'])].filter((s): s is string => s !== undefined).join(' ');
      onEvent({
        kind: 'progress',
        text: `acp server ready: ${agentLabel !== '' ? agentLabel : '(unknown)'}`,
      });
      return {
        client,
        sessionAbort,
        isExited: () => exited,
        bindSession: (session) => {
          boundSession = session;
          session.exited = exited;
        },
        reportExit,
        clearAbortListener: () => signal?.removeEventListener('abort', onAbort),
      };
    } catch (err) {
      signal?.removeEventListener('abort', onAbort);
      sessionAbort.abort();
      reportExit(null, describe(err));
      await client.dispose();
      throw err;
    }
  }

  async function applySessionOptions(
    client: StdioRpcClient,
    sessionId: string,
    sessionRes: Record<string, unknown>,
    args: DeliverArgs,
    onEvent: (e: AgentEvent) => void,
  ): Promise<string | undefined> {
    const configOpts = readConfigOptions(sessionRes);
    let reportedModel = readReportedModel(sessionRes, configOpts);

    const activeCeiling = resolvePermissionModeCeiling(args.permissions, args.permissionModeCeiling);
    const effectivePermissions: StepPermissions =
      activeCeiling !== undefined && args.permissions.permissionModeCeiling !== activeCeiling
        ? { ...args.permissions, permissionModeCeiling: activeCeiling }
        : args.permissions;
    const desiredMode = config.resolveSessionMode(effectivePermissions);
    const currentMode = readCurrentMode(sessionRes, configOpts);
    if (desiredMode !== undefined && desiredMode !== currentMode) {
      await client.request('session/set_mode', { sessionId, modeId: desiredMode }, SETUP_TIMEOUT_MS);
    }

    const desiredModel = str(args.model) ?? str(args.permissions.model);
    if (desiredModel !== undefined) {
      await client.request(
        'session/set_config_option',
        { sessionId, configId: 'model', value: desiredModel },
        SETUP_TIMEOUT_MS,
      );
      reportedModel = desiredModel;
    }

    const desiredEffort = str(args.effort) ?? str(args.permissions.effort);
    if (desiredEffort !== undefined) {
      if (config.effortConfigId !== undefined && (configOpts.size === 0 || configOpts.has(config.effortConfigId))) {
        await client.request(
          'session/set_config_option',
          { sessionId, configId: config.effortConfigId, value: desiredEffort },
          SETUP_TIMEOUT_MS,
        );
      } else {
        onEvent({
          kind: 'progress',
          text: `ignoring effort '${desiredEffort}': server does not advertise an effort config option`,
        });
      }
    }

    return reportedModel;
  }

  async function runPromptTurn(
    session: LiveAcpSession,
    text: string,
    getAssistantText: () => string,
    onEvent: (e: AgentEvent) => void,
    reportExit: (exitCode: number | null, error: string | undefined) => void,
    clearAbortListener: () => void,
    bindActivityTracker: (tracker: AcpActivityTracker | undefined) => void,
    timeouts: {
      idleTimeoutMs: number;
      toolIdleTimeoutMs: number;
      promptTimeoutMs: number;
      invalidIdleEnv: boolean;
      invalidToolIdleEnv: boolean;
      invalidPromptEnv: boolean;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    if (timeouts.invalidIdleEnv) {
      onEvent({
        kind: 'progress',
        text: `ignoring invalid ${ACP_IDLE_TIMEOUT_ENV} (must be an integer between ${MIN_ACP_IDLE_TIMEOUT_MS} and ${MAX_ACP_IDLE_TIMEOUT_MS}); using ${timeouts.idleTimeoutMs}ms`,
      });
    }
    if (timeouts.invalidToolIdleEnv) {
      onEvent({
        kind: 'progress',
        text: `ignoring invalid ${ACP_TOOL_IDLE_TIMEOUT_ENV} (must be an integer between ${MIN_ACP_IDLE_TIMEOUT_MS} and ${MAX_ACP_IDLE_TIMEOUT_MS}); using ${timeouts.toolIdleTimeoutMs}ms`,
      });
    }
    if (timeouts.invalidPromptEnv) {
      onEvent({
        kind: 'progress',
        text: `ignoring invalid ${ACP_PROMPT_TIMEOUT_ENV} (must be an integer between ${MIN_ACP_PROMPT_TIMEOUT_MS} and ${MAX_ACP_PROMPT_TIMEOUT_MS}); using ${timeouts.promptTimeoutMs}ms`,
      });
    }
    const inFlightToolCalls = new Set<string>();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let pauseDepth = 0;
    let settled = false;
    let rejectIdle!: (err: Error) => void;
    const idlePromise = new Promise<never>((_resolve, reject) => {
      rejectIdle = reject;
    });
    // Prevent unhandled rejection if promptPromise settles before idlePromise.
    idlePromise.catch(noop);

    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const armIdleTimer = (): void => {
      clearIdleTimer();
      if (settled || pauseDepth > 0) return;
      const limitMs = inFlightToolCalls.size > 0 ? timeouts.toolIdleTimeoutMs : timeouts.idleTimeoutMs;
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        if (settled) return;
        settled = true;
        rejectIdle(new HarnessIdleTimeoutError(limitMs));
      }, limitMs);
      idleTimer.unref();
    };

    bindActivityTracker({
      onActivity: () => armIdleTimer(),
      onToolUpdate: (toolCallId, status) => {
        if (toolCallId !== 'unknown') {
          if (status !== undefined && TERMINAL_TOOL_STATUSES.has(status.toLowerCase())) {
            inFlightToolCalls.delete(toolCallId);
          } else {
            inFlightToolCalls.add(toolCallId);
          }
        }
        armIdleTimer();
      },
      pause: () => {
        pauseDepth += 1;
        clearIdleTimer();
      },
      resume: () => {
        pauseDepth = Math.max(0, pauseDepth - 1);
        if (pauseDepth === 0) armIdleTimer();
      },
    });
    armIdleTimer();

    try {
      signal?.throwIfAborted();
      const promptPromise = session.client.request<Record<string, unknown>>(
        'session/prompt',
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text }],
        },
        timeouts.promptTimeoutMs,
      );
      promptPromise.catch(noop);
      session.activePrompt = promptPromise;
      const result = asMap(await Promise.race([promptPromise, idlePromise]));
      settled = true;
      clearIdleTimer();
      const stopReason = str(result['stopReason']);
      if (stopReason !== undefined && stopReason !== 'end_turn') {
        onEvent({ kind: 'progress', text: `session/prompt stopped with reason '${stopReason}'` });
      }
      const reply = getAssistantText().trim();
      if (reply !== '') onEvent({ kind: 'assistant_response', text: reply });
      onEvent({ kind: 'turn_ended' });
    } catch (err) {
      settled = true;
      clearIdleTimer();
      reportExit(null, describe(err));
      if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId);
      await teardownSession(session);
      throw err;
    } finally {
      settled = true;
      clearIdleTimer();
      bindActivityTracker(undefined);
      delete session.activePrompt;
      clearAbortListener();
    }
  }

  return {
    id: config.id,
    resumeTier: 'native-token',
    installed: (env = process.env) => findExecutableOnPath(config.resolveBin(env), env) !== undefined,
    ...(config.effectivePermissionMode !== undefined
      ? { effectivePermissionMode: (p: StepPermissions) => config.effectivePermissionMode!(p) }
      : {}),
    preflight,
    lintStep,
    resumeCommand: (ref: HarnessSessionRef) => config.resumeCommand(ref),

    async start(args: StartArgs, onEvent: (e: AgentEvent) => void): Promise<HarnessSessionRef> {
      assertPreflight(args.permissions, args.permissionModeCeiling);
      const allowedOwnTools = new Set(readOwnMcpTools(args.owenloopMcp.args));
      const mcpServers = buildAcpMcpServers(args.owenloopMcp, args.permissions.extensions);

      let assistantText = '';
      let collectingPromptUpdates = false;
      let activityTracker: AcpActivityTracker | undefined;
      const { client, sessionAbort, isExited, bindSession, reportExit, clearAbortListener } = await openClient(
        args,
        onEvent,
        () => collectingPromptUpdates,
        (chunk) => { assistantText += chunk; },
        allowedOwnTools,
        () => activityTracker,
      );

      let sessionId: string;
      let reportedModel: string | undefined;
      try {
        const res = asMap(
          await client.request(
            'session/new',
            { cwd: args.cwd, mcpServers },
            SETUP_TIMEOUT_MS,
          ),
        );
        args.streamRecoverySignal?.throwIfAborted();
        const id = str(res['sessionId']);
        if (id === undefined) throw new Error('session/new returned no sessionId');
        sessionId = id;
        reportedModel = await applySessionOptions(client, sessionId, res, args, onEvent);
        args.streamRecoverySignal?.throwIfAborted();
      } catch (err) {
        clearAbortListener();
        sessionAbort.abort();
        reportExit(null, describe(err));
        await client.dispose();
        throw err;
      }

      const ref: HarnessSessionRef = { harness: config.id, token: sessionId };
      const session: LiveAcpSession = { client, sessionId, sessionAbort, exited: isExited() };
      bindSession(session);
      sessions.set(sessionId, session);

      try {
        onEvent({
          kind: 'started',
          ref,
          ...(reportedModel !== undefined ? { model: reportedModel } : {}),
        });
      } catch (err) {
        clearAbortListener();
        if (sessions.get(sessionId) === session) sessions.delete(sessionId);
        await teardownSession(session);
        throw err;
      }

      collectingPromptUpdates = true;
      await runPromptTurn(
        session,
        args.brief,
        () => assistantText,
        onEvent,
        reportExit,
        clearAbortListener,
        (tracker) => { activityTracker = tracker; },
        resolveTurnTimeouts(args),
        args.streamRecoverySignal,
      );
      return ref;
    },

    async deliver(
      ref: HarnessSessionRef,
      message: string,
      args: DeliverArgs,
      onEvent: (e: AgentEvent) => void,
    ): Promise<void> {
      assertPreflight(args.permissions, args.permissionModeCeiling);
      const allowedOwnTools = new Set(readOwnMcpTools(args.owenloopMcp.args));
      const mcpServers = buildAcpMcpServers(args.owenloopMcp, args.permissions.extensions);

      if (!existsSync(args.cwd)) {
        throw new ResumeUnavailableError(`resume cwd no longer exists: ${args.cwd}`);
      }

      const previous = sessions.get(ref.token);
      if (previous !== undefined) {
        sessions.delete(ref.token);
        await teardownSession(previous);
      }

      let assistantText = '';
      // Suppress replayed history chunks & progress telemetry during `session/load`.
      let collectingPromptUpdates = false;
      let activityTracker: AcpActivityTracker | undefined;
      const { client, sessionAbort, isExited, bindSession, reportExit, clearAbortListener } = await openClient(
        args,
        onEvent,
        () => collectingPromptUpdates,
        (chunk) => { assistantText += chunk; },
        allowedOwnTools,
        () => activityTracker,
      );

      let loadRes: Record<string, unknown>;
      try {
        loadRes = asMap(
          await client.request(
            'session/load',
            { sessionId: ref.token, cwd: args.cwd, mcpServers },
            SETUP_TIMEOUT_MS,
          ),
        );
        args.streamRecoverySignal?.throwIfAborted();
      } catch (err) {
        clearAbortListener();
        sessionAbort.abort();
        if (config.isResumeMiss(err)) {
          await client.dispose();
          throw new ResumeUnavailableError(
            `provider no longer knows session ${ref.token}: ${describe(err)}`,
          );
        }
        reportExit(null, describe(err));
        await client.dispose();
        throw err;
      }

      // Separate try/catch so option failures (invalid model/mode/effort) are
      // never misclassified as `ResumeUnavailableError`.
      try {
        await applySessionOptions(client, ref.token, loadRes, args, onEvent);
        args.streamRecoverySignal?.throwIfAborted();
      } catch (err) {
        clearAbortListener();
        sessionAbort.abort();
        reportExit(null, describe(err));
        await client.dispose();
        throw err;
      }

      const session: LiveAcpSession = { client, sessionId: ref.token, sessionAbort, exited: isExited() };
      bindSession(session);
      sessions.set(ref.token, session);

      collectingPromptUpdates = true;
      await runPromptTurn(
        session,
        message,
        () => assistantText,
        onEvent,
        reportExit,
        clearAbortListener,
        (tracker) => { activityTracker = tracker; },
        resolveTurnTimeouts(args),
        args.streamRecoverySignal,
      );
    },

    async stop(ref: HarnessSessionRef): Promise<void> {
      const session = sessions.get(ref.token);
      if (session === undefined) return;
      try {
        await teardownSession(session);
      } finally {
        if (sessions.get(ref.token) === session) sessions.delete(ref.token);
      }
    },
  };
}
