/**
 * Local multi-shift discovery and unambiguous target resolution.
 *
 * Independent shifts started without an explicit state-dir override each live
 * in their own isolated subdirectory under `<baseStateDir>/s/<slot>/`, while
 * legacy or pinned single-directory shifts live directly at
 * `<baseStateDir>/shift.sock`. Discovery probes both so a second terminal
 * always sees every running shift on the machine without knowing what a socket
 * or state directory is.
 */
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { requestShift, shiftSocketPath } from './client.ts';
import { isShiftError, type ShiftStatus } from './protocol.ts';
import { hostManagedShiftsRoot, managedShiftsRoot } from './state.ts';

const DEFAULT_DISCOVERY_TIMEOUT_MS = 2_000;
const MIN_ID_PREFIX_HEX_CHARS = 4;

export interface DiscoveredShift {
  stateDir: string;
  socketPath: string;
  status: ShiftStatus;
  hostManaged?: boolean;
}

export type ResolvedShiftTarget =
  | { kind: 'direct'; socketPath: string }
  | { kind: 'found'; shift: DiscoveredShift }
  | { kind: 'none'; fallbackSocketPath: string }
  | { kind: 'not-found'; message: string; active: DiscoveredShift[] }
  | { kind: 'ambiguous'; message: string; matches: DiscoveredShift[] };

function isShiftStatus(value: unknown): value is ShiftStatus {
  if (typeof value !== 'object' || value === null || isShiftError(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record['name'] === 'string' && Array.isArray(record['serve_crews']);
}

function canonicalDir(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function isSocketFile(path: string): boolean {
  try {
    return lstatSync(path).isSocket();
  } catch {
    return false;
  }
}

export function shellQuoteShiftArg(value: string): string {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:/#-]*$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;
}

interface CandidateStateDir {
  stateDir: string;
  hostManaged: boolean;
}

function candidateStateDirs(baseStateDir: string, includeHostManaged = false): CandidateStateDir[] {
  const dirs: CandidateStateDir[] = [];
  const seen = new Set<string>();
  const add = (dir: string, hostManaged: boolean): void => {
    const abs = resolve(dir);
    const key = canonicalDir(abs);
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push({ stateDir: abs, hostManaged });
  };

  const base = resolve(baseStateDir);
  if (existsSync(shiftSocketPath(base)) && isSocketFile(shiftSocketPath(base))) {
    add(base, false);
  }

  const roots: Array<{ root: string; hostManaged: boolean }> = includeHostManaged
    ? [
        { root: managedShiftsRoot(base), hostManaged: false },
        { root: hostManagedShiftsRoot(base), hostManaged: true },
      ]
    : [{ root: managedShiftsRoot(base), hostManaged: false }];
  for (const { root: shiftsRoot, hostManaged } of roots) {
    let entries: string[];
    try {
      entries = readdirSync(shiftsRoot).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const dir = join(shiftsRoot, entry);
      const sock = shiftSocketPath(dir);
      if (existsSync(sock) && isSocketFile(sock)) add(dir, hostManaged);
    }
  }
  return dirs;
}

/**
 * Discover every live shift daemon under `baseStateDir` (both legacy root and
 * `<baseStateDir>/s/*`, plus `<baseStateDir>/h/*` when `includeHostManaged` is true).
 * Stale or unreachable sockets are silently ignored.
 */
export async function discoverActiveShifts(
  baseStateDir: string,
  options: { timeoutMs?: number; includeHostManaged?: boolean } = {},
): Promise<DiscoveredShift[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const dirs = candidateStateDirs(baseStateDir, options.includeHostManaged === true);
  const probed = await Promise.all(
    dirs.map(async ({ stateDir, hostManaged }): Promise<DiscoveredShift | undefined> => {
      const socketPath = shiftSocketPath(stateDir);
      try {
        const response = await requestShift(socketPath, { op: 'status' }, { timeoutMs });
        if (!isShiftStatus(response)) return undefined;
        return { stateDir, socketPath, status: response, hostManaged };
      } catch {
        return undefined;
      }
    }),
  );
  return probed
    .filter((entry): entry is DiscoveredShift => entry !== undefined)
    .sort((left, right) => {
      const startedDiff = (left.status.started_at ?? 0) - (right.status.started_at ?? 0);
      if (startedDiff !== 0) return startedDiff;
      return left.status.name.localeCompare(right.status.name);
    });
}

function formatShiftCrews(status: ShiftStatus): string {
  return status.serve_crews.length === 0 ? '--all' : status.serve_crews.join(', ');
}

export function formatShiftChoiceLine(shift: DiscoveredShift): string {
  const parts: string[] = [];
  if (shift.hostManaged === true) parts.push('host-managed');
  if (shift.status.shift_id !== undefined) parts.push(`id: ${shift.status.shift_id}`);
  parts.push(`crews: ${formatShiftCrews(shift.status)}`);
  if (shift.status.serve_scopes !== undefined && shift.status.serve_scopes.length > 0) {
    parts.push(`scopes: ${shift.status.serve_scopes.join(', ')}`);
  }
  parts.push(`running: ${shift.status.running}/${shift.status.cap}`);
  if (shift.status.origin !== undefined) parts.push(`origin: ${shift.status.origin}`);
  if (shift.status.workflow !== undefined) parts.push(`workflow: ${shift.status.workflow}`);
  return `  ${shift.status.name} (${parts.join(', ')})`;
}

export function formatShiftChoices(shifts: readonly DiscoveredShift[]): string {
  return shifts.map(formatShiftChoiceLine).join('\n');
}

/**
 * Extract a normalized hex prefix from a shift-id selector (`shf_<hex>`,
 * `#<hex>`, or bare hex/UUID prefix). Requires at least `MIN_ID_PREFIX_HEX_CHARS`
 * hex digits so short typos like `s`, `sh`, `shf`, `shf_`, or `shf_1` can never
 * accidentally match an unrelated shift's `shf_...` ID.
 */
function parseIdHexPrefix(selector: string): string | undefined {
  let body = selector;
  if (body.startsWith('shf_')) body = body.slice(4);
  else if (body.startsWith('#')) body = body.slice(1);
  if (!/^[0-9a-f-]+$/iu.test(body)) return undefined;
  const hex = body.replace(/-/gu, '').toLowerCase();
  return hex.length >= MIN_ID_PREFIX_HEX_CHARS ? hex : undefined;
}

export function matchShiftSelector(shifts: readonly DiscoveredShift[], rawSelector: string): DiscoveredShift[] {
  const selector = rawSelector.trim();
  if (selector === '') return [];

  const exact = shifts.filter(
    (entry) => entry.status.name === selector || entry.status.shift_id === selector,
  );
  if (exact.length > 0) return exact;

  const hexPrefix = parseIdHexPrefix(selector);
  if (hexPrefix === undefined) return [];

  const hashSuffix = selector.startsWith('#') ? hexPrefix : undefined;
  return shifts.filter((entry) => {
    const id = entry.status.shift_id;
    if (id !== undefined) {
      const hex = id.replace(/^shf_/u, '').replace(/-/gu, '').toLowerCase();
      if (hex.startsWith(hexPrefix)) return true;
    }
    if (hashSuffix !== undefined && entry.status.name.toLowerCase().endsWith(`#${hashSuffix}`)) {
      return true;
    }
    return false;
  });
}

/**
 * Resolve which local shift daemon a command targets.
 *
 * - Explicit pinned state dir (`--state-dir`, `OWENLOOP_STATE_DIR`, or
 *   `settings.stateDir`) targets that single socket directly.
 * - Explicit `--shift <name|id>` matches by exact name/id or unique id prefix
 *   (requiring at least 4 hex characters).
 * - Otherwise, 1 active shift is targeted automatically, 0 returns `none`, and
 *   2+ returns `ambiguous` with all choices listed so nothing is mutated silently.
 */
export async function resolveShiftTarget(
  baseStateDir: string,
  options: {
    directStateDir?: string;
    selector?: string;
    command: string;
    timeoutMs?: number;
    includeHostManaged?: boolean;
  },
): Promise<ResolvedShiftTarget> {
  if (options.directStateDir !== undefined && options.selector === undefined) {
    return { kind: 'direct', socketPath: shiftSocketPath(resolve(options.directStateDir)) };
  }

  const active = options.directStateDir !== undefined
    ? await (async (): Promise<DiscoveredShift[]> => {
        const stateDir = resolve(options.directStateDir!);
        const socketPath = shiftSocketPath(stateDir);
        try {
          const response = await requestShift(socketPath, { op: 'status' }, { timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS });
          return isShiftStatus(response) ? [{ stateDir, socketPath, status: response, hostManaged: false }] : [];
        } catch {
          return [];
        }
      })()
    : await discoverActiveShifts(baseStateDir, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.includeHostManaged !== undefined ? { includeHostManaged: options.includeHostManaged } : {}),
      });

  if (options.selector !== undefined) {
    if (active.length === 0) {
      return {
        kind: 'not-found',
        active,
        message: `owenloop shift ${options.command}: no active shifts found matching '${options.selector}' — start one with: owenloop shift start <crew…>`,
      };
    }
    const matches = matchShiftSelector(active, options.selector);
    if (matches.length === 1) return { kind: 'found', shift: matches[0]! };
    if (matches.length > 1) {
      return {
        kind: 'ambiguous',
        matches,
        message:
          `owenloop shift ${options.command}: '${options.selector}' matches multiple shifts — specify the full name or shift id:\n` +
          formatShiftChoices(matches),
      };
    }
    const crewHolders = active.filter((entry) => entry.status.serve_crews.includes(options.selector!));
    let crewHint = '';
    if (options.command === 'end' && crewHolders.length === 1) {
      const holder = crewHolders[0]!;
      const quotedShift = shellQuoteShiftArg(holder.status.name);
      const quotedCrew = shellQuoteShiftArg(options.selector);
      if (holder.status.serve_crews.length === 1) {
        crewHint =
          `\nNote: '${options.selector}' is the only crew served by shift '${holder.status.name}'. ` +
          `To stop that shift while in-flight steps finish, run: owenloop shift end --shift ${quotedShift}`;
      } else {
        crewHint =
          `\nNote: '${options.selector}' is a crew served by shift '${holder.status.name}'. ` +
          `To stop taking '${options.selector}' work on that shift, run: owenloop shift remove ${quotedCrew} --shift ${quotedShift}`;
      }
    } else if (options.command === 'end' && crewHolders.length > 1) {
      const quotedCrew = shellQuoteShiftArg(options.selector);
      crewHint =
        `\nNote: '${options.selector}' is a crew served by multiple shifts. ` +
        `To remove a crew from one multi-crew shift, run: owenloop shift remove ${quotedCrew} --shift <name|id>`;
    }
    return {
      kind: 'not-found',
      active,
      message:
        `owenloop shift ${options.command}: no active shift matching '${options.selector}'. Active shifts:\n` +
        formatShiftChoices(active) +
        crewHint,
    };
  }

  if (active.length === 0) {
    return { kind: 'none', fallbackSocketPath: shiftSocketPath(resolve(baseStateDir)) };
  }
  if (active.length === 1) {
    return { kind: 'found', shift: active[0]! };
  }
  const extraHint = options.command === 'status' ? " (or run 'owenloop shift list' to see all)" : '';
  return {
    kind: 'ambiguous',
    matches: active,
    message:
      `owenloop shift ${options.command}: multiple shifts are running — specify one with --shift <name|id>${extraHint}:\n` +
      formatShiftChoices(active),
  };
}
