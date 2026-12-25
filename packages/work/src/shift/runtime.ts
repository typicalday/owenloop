/**
 * `owenloop work shift` — the internal standing Shift loop.
 *
 * The human-facing shift daemon uses the same setup and ShiftLoop through
 * `runShiftRuntime(..., { daemon: true })`; this module remains the single place
 * that resolves settings, credentials, caches, child spawners, and signal
 * behavior. The retired shift stdio-MCP mount is intentionally absent.
 */
import '../harnesses.ts';
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { createHubClient } from '../hub/client.ts';
import { HubError } from '../hub/types.ts';
import { resolveBearer } from '../credentials/resolve.ts';
import { loadSettings, settingsPath } from '../settings/settings.ts';
import { owenloopConfigDir } from '../../../../src/config-dir.ts';
import { DEFAULT_HUB_ROSTER_SYNC_TIMEOUT_MS, syncHubRosterCache, withHubRosterSyncTimeout } from '../settings/hub-roster-cache.ts';
import { computeServeCapabilities } from '../settings/serving.ts';
import { resolveCacheDir } from '../bundle/cache.ts';
import { checkDiskFloor, resolveDiskFloorBytes } from './disk-floor.ts';
import {
  createLockedRemovalCallbacks,
  createShiftLoop,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HUB_CALL_TIMEOUT_MS,
  type ShiftLoop,
} from './loop.ts';
import { hostRecoveryFactory } from '../exec/instructions.ts';
import {
  HOST_POLICY_SNAPSHOT_ENV,
  HOST_SHIFT_CONTROL_TOKEN_ENV,
  readHostPolicySnapshot,
  type ManagedShiftPolicySnapshot,
} from '../host/snapshot.ts';
import { verifyWorkerOpsOrder } from '../host/enforcement.ts';
import { createShiftLogSink } from './logsink.ts';
import { prepareShiftLogDir, shiftLogFile, sweepShiftLogs, unregisterShiftLogOwner } from './logretention.ts';
import { stampShiftEvent, type ShiftEvent, type ShiftEventBody } from './protocol.ts';
import { createDefaultSpawner, type Spawner, type WorkerExit, type WorkerFailure } from './spawn.ts';
import {
  cleanupEmptyManagedStateDir,
  ensureStateDir,
  HOST_MANAGED_SHIFTS_DIR_NAME,
  listManagedStateDirs,
  managedShiftsRoot,
  managedShiftStateDir,
  reconcileInFlight,
  resolveStateDir,
  type Liveness,
  type Reconciliation,
} from './state.ts';
import { FileLockTimeoutError, type AcquireFileLockOpts } from '../../../../src/lock.ts';
import { reconcileActiveSessions, sessionsPath } from '../harness/session-store.ts';
import { registeredAdapters } from '../harness/registry.ts';
import { probeInstalledQuotas, quotaCachePath, readQuotaCache, resolveCandidateSelectionConfig } from '../harness/quota.ts';
import {
  resolveAllowedWorkdirRoots,
  resolveWorkRepo,
  resolveWorkRoot,
} from '../agent/workdir.ts';
import { installSignalHandlers, type SignalHost } from '../roles/signals.ts';
import { shiftSocketPath } from './client.ts';
import { discoverActiveShifts } from './registry.ts';
import { normalizeScopes, validateScopeValue } from './scopes.ts';
import { shiftSocketAddress, shiftStartupLockPath } from './socket-address.ts';
import { createShiftDaemon, type ShiftDaemon } from './server.ts';
import {
  createBundleIngestor,
  createStoreInstructionSource,
  globalStoreRoot,
} from '../../../../src/store/index.ts';
import { resolveOrgRoot } from '../../../../src/crypto/org-root.ts';
import { syncVerifiedEnrollments } from '../../../../src/crypto/trust-ops.ts';

// Re-exported so existing importers keep their import site while the
// implementation lives in the shared signals seam.
export { installSignalHandlers, type SignalHost };

const DEFAULT_CAP = 5;
const DEFAULT_POLL_MS = 5_000;
const DEFAULT_IDLE_POLL_MAX_MS = 60_000;
const DEFAULT_MAX_AGENTS = 4;
const DEFAULT_EXEC_RESERVE = 1;
const DEFAULT_PRESENCE_MS = 60_000;
const DEFAULT_ROSTER_SYNC_MS = 15 * 60_000;

/**
 * Record types written to the LOG FILE but never delivered over the socket.
 *
 * The split is not "important vs unimportant" — it is what each consumer is.
 * A record about a UNIT OF WORK THAT MOVED (`dispatched`, `reaped`, `failed`,
 * `order-dropped`, `bundle-miss`, `ended`, `gate`) tells a socket client
 * something it cannot otherwise learn, so it goes to both sinks. Everything
 * else is about the SHIFT'S OWN CONDITION, and that is different on each side:
 *
 * - On the SOCKET it is redundant or harmful. Every `ShiftCapacity` response
 *   already carries live `cap`, `free`, and `running`, so `capacity` and
 *   `parked` restate on the wire what the response states anyway — while
 *   queueing ANY record instantly satisfies a parked `owenloop shift next`,
 *   which must BLOCK until there is work to report. That is the bug this set
 *   exists to prevent: a shift that is merely full, merely idle, or merely
 *   unable to reach the hub would wake every attending terminal with news of
 *   nothing having happened.
 * - In the FILE it is the only record of that condition. The file has no
 *   response envelope, so without these records a reader cannot tell an idle
 *   shift (no orders offered) from a saturated one (orders offered, no slots)
 *   from a stranded one (hub unreachable, so nothing was ever offered).
 *
 * `hub-error` IS IN THIS SET, AND THE REASON IS BOTH HALVES ABOVE.
 *
 * A FAILED HUB CALL IS NOT A UNIT OF WORK MOVING. Nothing was dispatched,
 * reaped, or dropped — the shift failed to ask. So the "a socket client cannot
 * learn it otherwise" justification for both-sinks does not apply, and the
 * blocking contract of `shift next` does.
 *
 * The volume makes it a correctness problem rather than a style one, because
 * `hub-error` is LEVEL-TRIGGERED and cannot self-limit. `noteServerBackoff`
 * (`loop.ts`) sets a backoff only for a `HubError` with `status === 429`; an
 * unreachable hub (ECONNREFUSED, DNS failure, timeout, HTTP 500) sets none, so
 * the loop emits one `hub-error` per poll tick for as long as the outage lasts
 * — about 720/hour per workflow at the 5s default. The socket queue holds
 * `MAX_EVENT_QUEUE` (1000) records and evicts the OLDEST, so roughly 83 minutes
 * of outage would evict every `dispatched`, `failed`, and `reaped` record a
 * parked client actually needs, and every `owenloop shift next` during the
 * outage would return instantly with a record that is not work.
 *
 * `shift.log` is append-only and unbounded, so it still keeps every attempt for
 * an operator to count and time. Whether the FILE should ALSO collapse a long
 * outage into fewer records is a separate, open question (idea
 * W99TXHD9jqwpymifl-5-C) — frequency and routing are independent concerns, and
 * this set is the one that decides routing.
 *
 * `event-queue-overflow` never reaches `consumeEvent` at all — `server.ts`
 * hands it straight to the log sink through `onSynthesized`, because the queue
 * is what overflowed. It is listed here so the category is stated in one place.
 *
 * `heartbeat` (issue #300) is periodic proof of life on a fixed cadence. It
 * carries nothing to act on, so the blocking contract of `shift next` applies:
 * a client parked for work must not be woken every five minutes by a record
 * that says only "still here". `stalled`, the watchdog's edge-triggered
 * counterpart, is NOT in this set for the reason `wedged` is not.
 */
const FILE_ONLY_EVENTS: ReadonlySet<ShiftEventBody['type']> = new Set([
  'parked',
  'capacity',
  'hub-error',
  'event-queue-overflow',
  'low-disk',
  'heartbeat',
]);

/**
 * Does this event type reach the SOCKET consumer (a parked `owenloop shift
 * next`), or only `shift.log`?
 *
 * The routing rule as a pure predicate so it can be asserted directly rather
 * than only through a daemon's timing. `consumeEvent` is its one production
 * caller; a `false` here means the record still reaches the file.
 */
export function reachesSocketConsumer(type: ShiftEventBody['type']): boolean {
  return !FILE_ONLY_EVENTS.has(type);
}

export function resolveCap(flagCap: number | undefined, settingsCap: number | undefined): number {
  return flagCap ?? settingsCap ?? DEFAULT_CAP;
}

export function resolveStateDirOverride(
  flag: string | undefined,
  env: Record<string, string | undefined>,
  settingsStateDir: string | undefined,
): string | undefined {
  const nonEmpty = (value: string | undefined): string | undefined =>
    value !== undefined && value.trim() !== '' ? value : undefined;
  return nonEmpty(flag) ?? nonEmpty(env['OWENLOOP_STATE_DIR']) ?? nonEmpty(settingsStateDir);
}

export function resolveMaxConcurrentAgents(
  flagMax: number | undefined,
  settingsMax: number | undefined,
): number {
  return flagMax ?? settingsMax ?? DEFAULT_MAX_AGENTS;
}

export function resolveExecReserve(
  flagReserve: number | undefined,
  settingsReserve: number | undefined,
): number {
  return flagReserve ?? settingsReserve ?? DEFAULT_EXEC_RESERVE;
}

export function resolveLocalQueueHoldMs(
  flagHold: number | undefined,
  settingsHold: number | undefined,
): number {
  return flagHold ?? settingsHold ?? 0;
}

export function resolveShiftName(
  flagName: string | undefined,
  opts: { shiftId?: string; hostname?: string; cwd?: string; pid?: number } = {},
): string {
  if (flagName !== undefined && flagName !== '') return flagName;
  const suffix =
    opts.shiftId !== undefined && opts.shiftId !== ''
      ? opts.shiftId.replace(/^shf_/, '').replace(/-/g, '').slice(0, 6)
      : `p${opts.pid ?? process.pid}`;
  return `${opts.hostname ?? hostname()}/${basename(opts.cwd ?? process.cwd())}#${suffix}`;
}

export interface ParsedArgs {
  origin?: string;
  as?: string;
  name?: string;
  serveCrews?: string[];
  /** `--scope <scope>` — REPEATABLE. Optional run scopes this shift filters for. */
  serveScopes?: string[];
  serveCommands?: boolean;
  cap?: number;
  workflow?: string;
  pollIntervalMs?: number;
  once?: boolean;
  maxAgents?: number;
  execReserve?: number;
  /** `--disk-floor <bytes>` — free space required to start new work. `0` disables. */
  diskFloorBytes?: number;
  localQueueHoldMs?: number;
  cacheDir?: string;
  stateDir?: string;
  /** `--log-dir` — where `shift.log` and `<run>.log` are written. */
  logDir?: string;
  /** `--log-max-age` — worker-log retention in milliseconds. `0` reaps eagerly. */
  logMaxAgeMs?: number;
  /**
   * `--work-root <dir>` — REPEATABLE. Each occurrence adds one directory the
   * shift may accept as an order's working directory; passing none leaves the
   * shift unrestricted. Distinct from `settings.workRoot` (singular), which is
   * where owenloop CREATES per-run directories — see `src/agent/workdir.ts`.
   */
  workRoots?: string[];
  error?: string;
}

/** Parse shift's internal `--flag value` and `--flag=value` forms. */
export function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = {};
  const takeValue = (a: string, i: number): { value: string; next: number } | { error: string } => {
    const eq = a.indexOf('=');
    if (eq !== -1) return { value: a.slice(eq + 1), next: i };
    const v = args[i + 1];
    if (v === undefined) return { error: `missing value for ${a}` };
    return { value: v, next: i + 1 };
  };
  const intFlag = (raw: string, flag: string): number | { error: string } => {
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
      return { error: `${flag} must be a non-negative integer, got '${raw}'` };
    }
    return n;
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    switch (name) {
      case '--once':
        parsed.once = true;
        break;
      case '--serve-commands':
        if (a !== '--serve-commands') return { error: '--serve-commands takes no value' };
        parsed.serveCommands = true;
        break;
      case '--origin':
      case '--as':
      case '--name':
      case '--serve-crews':
      case '--scope':
      case '--cap':
      case '--max-agents':
      case '--exec-reserve':
      case '--disk-floor':
      case '--local-queue-hold':
      case '--workflow':
      case '--poll-interval':
      case '--cache-dir':
      case '--log-dir':
      case '--log-max-age':
      case '--work-root':
      case '--state-dir': {
        const r = takeValue(a, i);
        if ('error' in r) return { error: r.error };
        i = r.next;
        if (name === '--origin') parsed.origin = r.value;
        else if (name === '--as') parsed.as = r.value;
        else if (name === '--name') {
          if (r.value.trim() === '') return { error: '--name requires a non-empty value' };
          parsed.name = r.value;
        } else if (name === '--serve-crews') {
          parsed.serveCrews = r.value.split(',').map((s) => s.trim()).filter((s) => s !== '');
        } else if (name === '--scope') {
          const checked = validateScopeValue(r.value);
          if (!checked.ok) return { error: `invalid --scope value: ${checked.error}` };
          parsed.serveScopes = normalizeScopes([...(parsed.serveScopes ?? []), checked.value]);
        } else if (name === '--workflow') parsed.workflow = r.value;
        else if (name === '--cache-dir') parsed.cacheDir = r.value;
        else if (name === '--state-dir') parsed.stateDir = r.value;
        else if (name === '--log-dir') parsed.logDir = r.value;
        else if (name === '--log-max-age') {
          const n = intFlag(r.value, '--log-max-age');
          if (typeof n !== 'number') return { error: n.error };
          parsed.logMaxAgeMs = n;
        } else if (name === '--cap') {
          const n = intFlag(r.value, '--cap');
          if (typeof n !== 'number') return { error: n.error };
          parsed.cap = n;
        } else if (name === '--max-agents') {
          const n = intFlag(r.value, '--max-agents');
          if (typeof n !== 'number') return { error: n.error };
          parsed.maxAgents = n;
		} else if (name === '--exec-reserve') {
	  const n = intFlag(r.value, '--exec-reserve');
	  if (typeof n !== 'number') return { error: n.error };
	  parsed.execReserve = n;
        } else if (name === '--disk-floor') {
          const n = intFlag(r.value, '--disk-floor');
          if (typeof n !== 'number') return { error: n.error };
          parsed.diskFloorBytes = n;
		} else if (name === '--local-queue-hold') {
	  const n = intFlag(r.value, '--local-queue-hold');
	  if (typeof n !== 'number') return { error: n.error };
	  parsed.localQueueHoldMs = n;
        } else if (name === '--poll-interval') {
          const n = intFlag(r.value, '--poll-interval');
          if (typeof n !== 'number') return { error: n.error };
          parsed.pollIntervalMs = n;
        } else if (name === '--work-root') {
          // ACCUMULATES rather than overwrites — one directory per occurrence
          // is what makes a multi-project boundary expressible at all. A shift
          // that may work in two projects needs two roots, and there is no
          // separator that is safe inside a path on every platform.
          (parsed.workRoots ??= []).push(r.value);
        }
        break;
      }
      default:
        return { error: `unknown option '${a}'` };
    }
  }
  return parsed;
}

function usage(): void {
  process.stderr.write(
    'usage: owenloop work shift [--origin <url>] [--as <account>] [--name <n>] [--serve-crews a,b] [--scope <scope>]... [--serve-commands] [--cap <n>]\n' +
      '                      [--workflow <id>] [--poll-interval <ms>] [--once]\n' +
      '                      [--max-agents <n>] [--exec-reserve <n>] [--local-queue-hold <ms>] [--cache-dir <p>] [--state-dir <p>]\n' +
      '                      [--log-dir <p>] [--log-max-age <ms>] [--work-root <dir>]...\n' +
      '  --serve-commands: command-only polls; each command needs a separate Hub admin grant.\n',
  );
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reconcile startup state under the same per-removal dispatch lock as the live
 * loop. A busy neighbour is recoverable: the first poll-loop iteration retries
 * shortly, whereas failing the entire Shift startup would strand its work.
 */
export function reconcileStartupState(
  stateDir: string,
  report: (line: string) => void,
  options: {
    dispatchLockOptions?: Pick<AcquireFileLockOpts, 'beforeOpen'>;
    isAlive?: Liveness;
  } = {},
): Reconciliation | undefined {
  try {
    return reconcileInFlight(stateDir, {
      ...(options.isAlive === undefined ? {} : { isAlive: options.isAlive }),
      ...createLockedRemovalCallbacks(stateDir, {
	dispatchLockOptions: options.dispatchLockOptions,
	waitMs: 1_000,
	label: 'owenloop Shift startup reaper',
      }),
    });
  } catch (error) {
    if (!(error instanceof FileLockTimeoutError)) throw error;
    report(`startup dispatch-state reconciliation deferred: ${errMsg(error)} (the poll-loop reconciliation will retry)`);
    return undefined;
  }
}

export interface ShiftRuntimeOptions {
  /** Build the Unix-socket shift daemon around the same loop instead of self-driving directly. */
  daemon?: boolean;
  /** Allocate an isolated per-shift subdirectory under the base state dir when `--state-dir` is not explicitly given. */
  managedStateDir?: boolean;
  /** Output prefix for errors and lifecycle messages. */
  role?: 'shift';
  /** Socket path selected by the shift command. */
  socketPath?: string;
  /** Test/embedder spawner; production uses the detached worker spawner. */
  spawner?: Spawner;
}

/** Public Shift daemon transport is a Unix-domain socket on macOS and Linux. */
export function assertShiftDaemonPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    throw new Error(
      'the public Shift daemon is not supported on Windows: Windows named-pipe transport is not implemented; ' +
      'use `owenloop work shift` directly',
    );
  }
}

/**
 * Shared runtime setup for the internal shift and public shift daemon.
 * `parsed` is already grammar-validated by the caller; this function owns all
 * credential/settings/cache/spawner resolution so the two entry points cannot
 * drift.
 */
/**
 * Derive supervised-shift invariants from a host policy snapshot (when present).
 * Pure helper exported for unit testing alongside `runShiftRuntime`.
 */
export function resolveHostSupervisedInvariants(args: {
  snapshot: ManagedShiftPolicySnapshot | undefined;
  stateDir: string;
  baseStateDir: string;
  requestedExecReserve: number;
  requestedAllowedWorkdirRoots: string[];
  requestedServeCommands?: boolean;
  cwd?: string;
}): {
  hostManaged: boolean;
  siblingBaseStateDir: string;
  execReserve: number;
  serveCommands: boolean;
  allowedWorkdirRoots: string[];
  projectRoot: string;
  skipOrgTrustSync: boolean;
  disableRosterCacheWrites: boolean;
} {
  const { snapshot, stateDir, baseStateDir } = args;
  const fallbackCwd = args.cwd ?? process.cwd();
  if (snapshot === undefined) {
    return {
      hostManaged: false,
      siblingBaseStateDir: baseStateDir,
      execReserve: args.requestedExecReserve,
      serveCommands: args.requestedServeCommands ?? false,
      allowedWorkdirRoots: args.requestedAllowedWorkdirRoots,
      projectRoot: join(fallbackCwd, 'workflows'),
      skipOrgTrustSync: false,
      disableRosterCacheWrites: false,
    };
  }
  const parent = dirname(resolve(stateDir));
  const siblingBaseStateDir =
    basename(parent) === HOST_MANAGED_SHIFTS_DIR_NAME ? dirname(parent) : baseStateDir;
  const projectBaseDir =
    snapshot.policy.allowedWorkdirRoots.length > 0
      ? snapshot.policy.allowedWorkdirRoots[0]!
      : fallbackCwd;
  return {
    hostManaged: true,
    siblingBaseStateDir,
    execReserve: snapshot.policy.allowCommandLane === false ? 0 : args.requestedExecReserve,
    serveCommands: snapshot.policy.allowCommandLane === false ? false : (args.requestedServeCommands ?? false),
    allowedWorkdirRoots: [...snapshot.policy.allowedWorkdirRoots],
    projectRoot: join(projectBaseDir, 'workflows'),
    skipOrgTrustSync: true,
    disableRosterCacheWrites: true,
  };
}

/**
 * Validate a host-managed shift's requested scopes against sealed host policy
 * ceilings (`allowedScopes` and `shiftScopes`). Returns an error message on
 * violation or `undefined` when permitted.
 */
export function validateHostSupervisedScopes(
  requestedScopes: readonly string[] | undefined,
  ceilings: {
    allowedScopes?: readonly string[];
    shiftScopes?: readonly string[];
  },
): string | undefined {
  const scopes = normalizeScopes(requestedScopes);
  if (ceilings.allowedScopes !== undefined) {
    const allowed = normalizeScopes(ceilings.allowedScopes);
    if (allowed.length === 0) {
      return 'sealed host allowedScopes is empty';
    }
    if (scopes.length === 0) {
      return 'host policy restricts allowedScopes; shift cannot run unfiltered';
    }
    for (const scope of scopes) {
      if (!allowed.includes(scope)) {
        return `scope '${scope}' is not in sealed host allowedScopes`;
      }
    }
  }
  if (ceilings.shiftScopes !== undefined && ceilings.shiftScopes.length > 0) {
    const sealedShift = normalizeScopes(ceilings.shiftScopes);
    if (scopes.length === 0) {
      return 'cannot omit or clear sealed shiftScopes on a scoped host-managed shift';
    }
    for (const scope of scopes) {
      if (!sealedShift.includes(scope)) {
        return `scope '${scope}' is not in sealed shiftScopes`;
      }
    }
  }
  return undefined;
}

function sameOptionalStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface HostSupervisedReconfigureContext {
  readonly bootBindingsDigest: string | null;
  readonly bootAllowedCapabilities?: readonly string[];
  readonly bootAllowCommandLane: boolean;
  readonly bootAllowedScopes?: readonly string[];
  readonly bootShiftScopes?: readonly string[];
}

export function validateHostSupervisedReconfigure(
  req: {
    crews: readonly string[];
    scopes?: readonly string[];
    maxConcurrentAgents?: number;
    dispatchCap?: number;
  },
  reloaded: ManagedShiftPolicySnapshot | undefined,
  currentServeScopes: readonly string[],
  ctx: HostSupervisedReconfigureContext,
): void {
  if (reloaded === undefined) {
    throw new Error('host policy snapshot is no longer configured');
  }
  if ((reloaded.bindingsDigest ?? null) !== ctx.bootBindingsDigest) {
    throw new Error('sealed host bindingsDigest changed; shift restart required');
  }
  if (reloaded.policy.allowCommandLane !== ctx.bootAllowCommandLane) {
    throw new Error('sealed host allowCommandLane changed; shift restart required');
  }
  if (!sameOptionalStringList(ctx.bootAllowedCapabilities, reloaded.policy.allowedCapabilities)) {
    throw new Error('sealed host allowedCapabilities changed; shift restart required');
  }
  const allowedCrews = reloaded.policy.allowedCrews;
  if (allowedCrews !== undefined) {
    for (const crew of req.crews) {
      if (!allowedCrews.includes(crew)) {
        throw new Error(`crew '${crew}' is not in sealed host allowedCrews`);
      }
    }
  }
  const sealedShiftCrews = reloaded.policy.shiftCrews;
  if (sealedShiftCrews !== undefined) {
    for (const crew of req.crews) {
      if (!sealedShiftCrews.includes(crew)) {
        throw new Error(`crew '${crew}' is not in sealed shift crews`);
      }
    }
  }
  const effectiveNextScopes = req.scopes !== undefined ? req.scopes : currentServeScopes;
  const bootScopeErr = validateHostSupervisedScopes(effectiveNextScopes, {
    allowedScopes: ctx.bootAllowedScopes,
    shiftScopes: ctx.bootShiftScopes,
  });
  if (bootScopeErr !== undefined) {
    throw new Error(bootScopeErr);
  }
  const reloadedScopeErr = validateHostSupervisedScopes(effectiveNextScopes, {
    allowedScopes: reloaded.policy.allowedScopes,
    shiftScopes: reloaded.policy.shiftScopes,
  });
  if (reloadedScopeErr !== undefined) {
    throw new Error(reloadedScopeErr);
  }
  if (
    req.maxConcurrentAgents !== undefined &&
    reloaded.policy.maxConcurrentAgents !== undefined &&
    req.maxConcurrentAgents > reloaded.policy.maxConcurrentAgents
  ) {
    throw new Error(
      `maxConcurrentAgents ${req.maxConcurrentAgents} exceeds sealed ceiling ${reloaded.policy.maxConcurrentAgents}`,
    );
  }
  if (
    req.dispatchCap !== undefined &&
    reloaded.policy.dispatchCap !== undefined &&
    req.dispatchCap > reloaded.policy.dispatchCap
  ) {
    throw new Error(
      `dispatchCap ${req.dispatchCap} exceeds sealed ceiling ${reloaded.policy.dispatchCap}`,
    );
  }
}

export async function runShiftRuntime(parsed: ParsedArgs, options: ShiftRuntimeOptions = {}): Promise<number> {
  const daemonMode = options.daemon === true;
  const roleLabel = options.role === 'shift' ? 'owenloop shift' : 'owenloop work shift';
  if (daemonMode) {
    try {
      assertShiftDaemonPlatform();
    } catch (error) {
      process.stderr.write(`${roleLabel}: ${errMsg(error)}\n`);
      return 1;
    }
  }
  const env = process.env;
  let hostSnapshot: ManagedShiftPolicySnapshot | undefined;
  try {
    hostSnapshot = readHostPolicySnapshot(env);
  } catch (err) {
    process.stderr.write(`${roleLabel}: invalid host policy snapshot: ${errMsg(err)}\n`);
    return 1;
  }
  // Capture immutable boot-sealed scope ceilings once at startup so a later
  // on-disk snapshot rewrite can never widen or clear this process's scopes
  // without a clean supervisor restart.
  const bootAllowedScopes =
    hostSnapshot?.policy.allowedScopes !== undefined
      ? Object.freeze(normalizeScopes(hostSnapshot.policy.allowedScopes))
      : undefined;
  const bootShiftScopes =
    hostSnapshot?.policy.shiftScopes !== undefined && hostSnapshot.policy.shiftScopes.length > 0
      ? Object.freeze(normalizeScopes(hostSnapshot.policy.shiftScopes))
      : undefined;
  const bootBindingsDigest = hostSnapshot?.bindingsDigest ?? null;
  const bootAllowedCapabilities =
    hostSnapshot?.policy.allowedCapabilities !== undefined
      ? Object.freeze([...hostSnapshot.policy.allowedCapabilities])
      : undefined;
  const bootAllowCommandLane = hostSnapshot?.policy.allowCommandLane ?? false;
  const normalizedServeScopes = normalizeScopes(parsed.serveScopes);
  if (hostSnapshot !== undefined) {
    const scopeErr = validateHostSupervisedScopes(normalizedServeScopes, {
      allowedScopes: bootAllowedScopes,
      shiftScopes: bootShiftScopes,
    });
    if (scopeErr !== undefined) {
      process.stderr.write(`${roleLabel}: host policy scope refusal: ${scopeErr}\n`);
      return 1;
    }
  }

  let settings;
  try {
    settings = loadSettings(env);
  } catch (err) {
    process.stderr.write(`${roleLabel}: ${errMsg(err)}\n`);
    return 1;
  }

  const origin = parsed.origin ?? settings.hubOrigin;
  if (origin === undefined || origin.trim() === '') {
    process.stderr.write(`${roleLabel}: no hub origin — pass --origin <url> or set hubOrigin in settings\n`);
    return 2;
  }

  if (parsed.as !== undefined && parsed.as.trim() === '') {
    process.stderr.write(`${roleLabel}: --as requires a non-empty account name\n`);
    return 2;
  }
  const envAccount = env['OWENLOOP_ACCOUNT']?.trim();
  const settingsAccount = settings.defaultAccount?.trim();
  const account = parsed.as
    ?? (envAccount !== undefined && envAccount !== '' ? envAccount : undefined)
    ?? (settingsAccount !== undefined && settingsAccount !== '' ? settingsAccount : undefined)
    ?? 'default';

  const now = () => Date.now();
  const shiftId = `shf_${randomUUID()}`;
  const startedAt = now();
  const name = resolveShiftName(parsed.name, { shiftId });

  let cacheDir: string;
  let baseStateDir: string;
  let stateDir: string;
  let socketPath: string;
  let isManaged = false;
  const duplicateNameMessage = (shiftName: string): string => {
    const quoted = /^[a-zA-Z0-9][a-zA-Z0-9_.:/#-]*$/u.test(shiftName)
      ? shiftName
      : `'${shiftName.replaceAll("'", "'\\''")}'`;
    return (
      `a shift named '${shiftName}' is already running on this machine — ` +
      `choose another --name or update it with 'owenloop shift add <crew...> --shift ${quoted}'`
    );
  };
  try {
    cacheDir = parsed.cacheDir ?? resolveCacheDir(env, settings.cacheDir);
    const stateDirOverride = resolveStateDirOverride(parsed.stateDir, env, settings.stateDir);
    baseStateDir = resolveStateDir(env, stateDirOverride);
    isManaged = daemonMode && options.managedStateDir === true && stateDirOverride === undefined;
    if (isManaged) {
      if (parsed.name !== undefined) {
        const active = await discoverActiveShifts(baseStateDir);
        if (active.some((entry) => entry.status.name === parsed.name)) {
          process.stderr.write(`${roleLabel}: ${duplicateNameMessage(parsed.name)}\n`);
          return 1;
        }
      }
      stateDir = managedShiftStateDir(baseStateDir, shiftId);
    } else {
      stateDir = baseStateDir;
    }
    socketPath = options.socketPath ?? shiftSocketPath(stateDir);
    if (daemonMode) shiftSocketAddress(shiftStartupLockPath(socketPath));
  } catch (err) {
    process.stderr.write(`${roleLabel}: ${errMsg(err)}\n`);
    return 1;
  }

  const bearer = await resolveBearer({ origin, account, env });
  if (!bearer.ok) {
    process.stderr.write(`${roleLabel}: ${bearer.message}\n`);
    return bearer.code;
  }
  const token = bearer.token;

  // Explicit names are the human/stable identity. Unnamed shifts deliberately
  // keep their per-boot public suffix for presence uniqueness, so their durable
  // base state directory is the stable owner key used by session reconciliation
  // (reconcileActiveSessions still probes PID liveness so live sibling shifts
  // sharing baseStateDir are never retired).
  const shiftOwner = parsed.name ?? (isManaged ? baseStateDir : stateDir);

  try {
    ensureStateDir(stateDir);
  } catch (err) {
    process.stderr.write(`${roleLabel}: cannot initialize dispatch state at ${stateDir}: ${errMsg(err)}\n`);
    return 1;
  }
  {
    // Reconcile the Shift's own dispatch records for capacity housekeeping. The
    // session sweep below must use the session row's PID and ownership fields,
    // not this run-id set, because every Shift on the machine shares the store.
    reconcileStartupState(stateDir, (line) => process.stderr.write(`${roleLabel}: ${line}\n`));
    try {
      const retired = reconcileActiveSessions(
        sessionsPath(cacheDir),
        { shiftName: name, shiftOwner },
        Date.now(),
      );
      for (const rec of retired) {
        process.stderr.write(
          `${roleLabel}: retired orphaned session ${rec.workflow}/${rec.run} step '${rec.step}' ` +
            `(harness '${rec.harness}', attempt ${String(rec.attempt ?? 1)}, ` +
            `shift '${String(rec.shiftName)}', pid ${String(rec.pid)} confirmed dead) — its worker is gone, ` +
            'so the next attempt replays cold\n',
        );
      }
    } catch (err) {
      process.stderr.write(`${roleLabel}: session reconcile failed (continuing): ${errMsg(err)}\n`);
    }
  }

  // ── ON-DISK LOGGING ──
  //
  // Prepared AFTER `ensureStateDir` because the log directory DEFAULTS to the
  // state directory, and BEFORE the spawner because every dispatch needs the
  // destination.
  //
  // `prepareShiftLogDir` resolves the directory, creates it, claims it for this
  // shift's state directory, and sweeps aged-out worker logs — and degrades to
  // "less logging" rather than failing the shift at every one of those steps.
  // Its branches are unit-tested directly; what THIS site owns is the wiring:
  // which flags, settings and environment reach it, and that a `ready: false`
  // result withholds both the sink and the spawner's log directory.
  const prepared = prepareShiftLogDir({
    flagDir: parsed.logDir,
    flagMaxAgeMs: parsed.logMaxAgeMs,
    env,
    settingsLogDir: settings.shiftLogDir,
    settingsMaxAgeMs: settings.shiftLogMaxAgeMs,
    stateDir,
    defaultLogDir: isManaged ? baseStateDir : stateDir,
    now: Date.now(),
    err: (line) => process.stderr.write(`${line}\n`),
    label: roleLabel,
  });
  const logDir = prepared.dir;
  const logDirReady = prepared.ready;

  // Opportunistically prune dead, empty managed sibling directories (with an age
  // floor so a concurrently starting shift awaiting roster sync is never touched)
  // and their stale `.owners` claims so exited managed shifts do not accumulate.
  if (isManaged) {
    const siblingPruneNow = Date.now();
    for (const dir of listManagedStateDirs(baseStateDir)) {
      if (dir === baseStateDir || dir === stateDir) continue;
      if (cleanupEmptyManagedStateDir(dir, { minAgeMs: 5 * 60_000, now: siblingPruneNow }) && logDirReady) {
        unregisterShiftLogOwner(logDir, dir);
      }
    }
  }

  const logSink = logDirReady
    ? createShiftLogSink({
        path: shiftLogFile(logDir),
        err: (line) => process.stderr.write(`${line}\n`),
      })
    : undefined;

  const cap = resolveCap(parsed.cap, settings.dispatchCap);
  const maxConcurrentAgents = resolveMaxConcurrentAgents(parsed.maxAgents, settings.maxConcurrentAgents);
  const requestedExecReserve = resolveExecReserve(parsed.execReserve, settings.execReserve);
  const localQueueHoldMs = resolveLocalQueueHoldMs(parsed.localQueueHoldMs, settings.localQueueHoldMs);
  const diskFloorBytes = resolveDiskFloorBytes(parsed.diskFloorBytes, settings.diskFloorBytes);
  const workRoot = resolveWorkRoot(env, settings.workRoot, cacheDir);
  const workRepo = resolveWorkRepo(env, settings.workRepo);
  const requestedAllowedWorkdirRoots =
    parsed.workRoots !== undefined && parsed.workRoots.length > 0
      ? parsed.workRoots.map((entry) => resolve(process.cwd(), entry))
      : resolveAllowedWorkdirRoots(env, settings.allowedWorkdirRoots, process.cwd());
  const supervised = resolveHostSupervisedInvariants({
    snapshot: hostSnapshot,
    stateDir,
    baseStateDir,
    requestedExecReserve,
    requestedAllowedWorkdirRoots,
    requestedServeCommands: parsed.serveCommands,
    cwd: process.cwd(),
  });
  const execReserve = supervised.execReserve;
  const allowedWorkdirRoots = supervised.allowedWorkdirRoots;
  const siblingBaseStateDir = supervised.siblingBaseStateDir;
  const witnessSocket = (env['OWENLOOP_REVIEWER_WITNESS_SOCKET'] ?? '').trim() !== '';
  const hub = createHubClient({
    origin,
    getToken: async () => token,
    ...(witnessSocket ? { reviewerFeedback: true } : {}),
  });
  const monotonicNow = () => performance.now();
  const home = [env.HOME, env.USERPROFILE].find(
    (value) => value !== undefined && value.trim() !== '',
  );
  // Legacy orders and modern agent orders do not need Shift-side instruction
  // lookup. Keep serving those lanes without a home directory; a modern command
  // order still fails closed because its exact digest cannot be resolved.
  const shiftRecoveryHandler = home === undefined
    ? undefined
    : hostRecoveryFactory(hostSnapshot, {
        origin,
        token,
        home,
        projectRoot: supervised.projectRoot,
        env,
        warn: (line) => process.stderr.write(`${roleLabel}: ${line}\n`),
      });
  const instructionSource = home === undefined
    ? undefined
    : createStoreInstructionSource({
	projectRoot: supervised.projectRoot,
	globalRoot: globalStoreRoot(home),
	verifier: createBundleIngestor(),
	...(shiftRecoveryHandler !== undefined ? { onMissing: shiftRecoveryHandler } : {}),
      });
  const resolveOrderStep = async (order: { defDigest?: string; step: string }) => {
    if (
      instructionSource === undefined ||
      order.defDigest === undefined ||
      order.defDigest.trim() === ''
    ) return undefined;
    if (await instructionSource.prime(order.defDigest) !== 'resolved') return undefined;
    return instructionSource.getVerifiedStep(order.defDigest, order.step);
  };
  let daemon: ShiftDaemon | undefined;
  /**
   * `loop` is constructed BELOW this function, so it is captured by reference
   * rather than value — exactly as `daemon` is, and for the same reason. Both
   * are safe because nothing calls `reportWorkerFailure` until a spawned child
   * exits, which cannot happen before construction finishes.
   *
   * A one-field holder rather than a bare `let`: `let loopRef; loopRef = loop;`
   * is a single write in the same scope as the declaration, which is exactly
   * the shape `prefer-const` rejects. The field write is not a rebinding, so
   * the holder can be `const`.
   */
  const loopRef: { current: ShiftLoop | undefined } = { current: undefined };

  /**
   * Attach the `{ts, shift, shiftId}` envelope. Reads the shift's name LIVE from
   * the loop rather than closing over the startup `name`, because `clock_in` can
   * rename a shift mid-run and a record must carry the name in force when it was
   * produced. Before the loop exists there is nothing to dispatch and therefore
   * nothing to stamp, so the fallback to `name` is unreachable in practice and
   * still correct if it is ever reached.
   */
  const stamp = (body: ShiftEventBody): ShiftEvent =>
    stampShiftEvent(body, { name: loopRef.current?.getShift().name ?? name, id: shiftId }, now());

  /**
   * THE ONE PLACE a shift event fans out to its consumers: the socket daemon
   * (live, ephemeral, only in daemon mode) and the on-disk log (durable, always
   * when a log directory resolved).
   *
   * Each consumer is wrapped SEPARATELY. A daemon whose FIFO throws must not
   * cost the file its record, and a full disk must not cost a parked client its
   * event. Neither failure may reach the loop, which is why nothing rethrows.
   *
   * The two consumers do NOT receive the same set: `FILE_ONLY_EVENTS` reaches
   * the file only. Routing is decided HERE rather than at each emit site so an
   * emitter never has to know how many sinks exist.
   */
  const consumeEvent = (event: ShiftEvent): void => {
    if (daemonMode && reachesSocketConsumer(event.type)) {
      try {
        daemon?.onEvent(event);
      } catch (err) {
        process.stderr.write(`${roleLabel}: shift event queue failed: ${errMsg(err)} (continuing)\n`);
      }
    }
    // `createShiftLogSink.write` already swallows and reports its own failures;
    // this guard covers a throw from anywhere else in the call.
    try {
      logSink?.write(event);
    } catch (err) {
      process.stderr.write(`${roleLabel}: shift event sink failed: ${errMsg(err)} (continuing)\n`);
    }
  };

  const syncHubTrustIfConfigured = async (signal?: AbortSignal): Promise<void> => {
    if (supervised.skipOrgTrustSync) return;
    if (hub.listEnrollments === undefined) return;
    let root;
    try {
      root = resolveOrgRoot(env);
    } catch (error) {
      const message = `trust sync skipped: unreadable org-root.pub (${errMsg(error)})`;
      process.stderr.write(`${roleLabel}: ${message}\n`);
      consumeEvent(stamp({ type: 'hub-error', op: 'roster_sync', message }));
      return;
    }
    if (root.kind === 'absent') return;
    try {
      const envelopes = await hub.listEnrollments(signal);
      const synced = await syncVerifiedEnrollments({ env, envelopes, signal });
      if (synced.grantsWritten.length > 0 || synced.revocationsWritten.length > 0) {
        process.stderr.write(
          `${roleLabel}: trust sync: verified ${synced.grantsWritten.length} grant(s), ${synced.revocationsWritten.length} revocation(s) from ${origin}\n`,
        );
      }
      for (const warning of synced.warnings) {
        process.stderr.write(`${roleLabel}: trust sync warning: ${warning}\n`);
        consumeEvent(stamp({ type: 'hub-error', op: 'roster_sync', message: `trust sync warning: ${warning}` }));
      }
      for (const conflict of synced.conflicts) {
        const message = `trust sync conflict: ${conflict.reason} — run \`owenloop trust status\` to reconcile`;
        process.stderr.write(`${roleLabel}: ${message}\n`);
        consumeEvent(stamp({ type: 'hub-error', op: 'roster_sync', message }));
      }
    } catch (error) {
      if (error instanceof HubError && error.status === 429) {
        // Propagate 429 so the shift loop applies hub Retry-After backoff.
        throw error;
      }
      const message = `trust sync failed: ${errMsg(error)} (continuing with local grants)`;
      process.stderr.write(`${roleLabel}: ${message}\n`);
      consumeEvent(stamp({ type: 'hub-error', op: 'roster_sync', message }));
    }
  };

  // The agent-run child must stay completely offline. Refresh before entering
  // the park loop, but let an unavailable hub degrade to machine layers. The
  // durable error is buffered until after `parked`: a parked shift's first log
  // record is its self-describing identity, even when this refresh fails.
  let startupRosterSyncFailure: string | undefined;
  if (!supervised.disableRosterCacheWrites) {
    try {
      await withHubRosterSyncTimeout((signal) => syncHubRosterCache({ client: hub, env, origin, account, signal }));
    } catch (error) {
      startupRosterSyncFailure = `roster sync failed at shift start: ${errMsg(error)} (continuing)`;
      process.stderr.write(`${roleLabel}: ${startupRosterSyncFailure}\n`);
    }
  }
  if (!supervised.skipOrgTrustSync) {
    await withHubRosterSyncTimeout((signal) => syncHubTrustIfConfigured(signal)).catch(() => undefined);
  }

  const reportWorkerFailure = (failure: WorkerFailure): void => {
    // A worker failure is detected by the SPAWNER's `exit`/`error` listener, not
    // inside the loop's sweep, so it never passes through the loop's `emit()`.
    // It is stamped here for the same reason `ended` is stamped in `server.ts`:
    // every record on the wire and in the file carries the same envelope, with
    // no exceptions a consumer would have to special-case.
    const event = stamp({
      type: 'failed' as const,
      workflow: failure.workflow,
      run: failure.run,
      step: failure.step ?? '(unknown)',
      kind: failure.kind,
      executable: failure.executable,
      exitStatus: failure.exitStatus,
      signal: failure.signal,
      message: failure.message,
    });
    consumeEvent(event);
    process.stderr.write(`${roleLabel}: worker failure ${JSON.stringify(event)}\n`);
    // The third consumer, and the one that changes behaviour: charge the
    // failure against the step's dispatch brake so a step that fails the same
    // way forever is re-dispatched on a backoff instead of once per poll.
    loopRef.current?.noteWorkerFailure(failure);
  };
  const reportWorkerExit = (exit: WorkerExit): void => {
    loopRef.current?.noteChildExited(exit);
  };
  const spawner = options.spawner ?? createDefaultSpawner(
    origin,
    account,
    undefined,
    shiftId,
    reportWorkerFailure,
    // `undefined` when the log directory could not be created, which is what
    // makes `buildSpawnPlan` emit no `logFile` and the worker launch with its
    // output discarded exactly as it did before this change.
    logDirReady
      ? { dir: logDir, err: (line: string) => process.stderr.write(`${line}\n`) }
      : undefined,
    allowedWorkdirRoots,
    reportWorkerExit,
    env[HOST_POLICY_SNAPSHOT_ENV],
  );
  const pollIntervalMs = parsed.pollIntervalMs ?? DEFAULT_POLL_MS;

  const loop = createShiftLoop({
    hub,
    spawner,
    sleep: (ms, signal) => sleep(ms, undefined, { signal }),
    now,
    monotonicNow,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    // Previously daemon-mode only, because the socket daemon was the only
    // consumer. The file sink is a second consumer that exists in BOTH modes, so
    // the loop now emits whenever either consumer is present.
    ...(daemonMode || logSink !== undefined ? { onEvent: consumeEvent } : {}),
    cacheDir,
    stateDir,
    cap,
    serveCrews: parsed.serveCrews ?? [],
    ...(normalizedServeScopes.length > 0 ? { serveScopes: normalizedServeScopes } : {}),
    serveCommands: supervised.serveCommands,
    name,
    shiftOwner,
    commandRouting: settings.commandRouting,
    resolveOrderStep,
    pollIntervalMs,
    ...(parsed.pollIntervalMs === undefined ? { idlePollMaxMs: DEFAULT_IDLE_POLL_MAX_MS } : {}),
    presenceIntervalMs: DEFAULT_PRESENCE_MS,
    ...(supervised.disableRosterCacheWrites
      ? { refreshRostersOnWake: true }
      : {
          rosterSyncIntervalMs: DEFAULT_ROSTER_SYNC_MS,
          rosterSyncTimeoutMs: DEFAULT_HUB_ROSTER_SYNC_TIMEOUT_MS,
        }),
    ...(hostSnapshot !== undefined ? { initialRevision: hostSnapshot.revision, enforceCrews: true } : {}),
    ...(() => {
      const cs = resolveCandidateSelectionConfig(settings.candidateSelection);
      if (cs.policy === 'first-available' || cs.probeIntervalMs <= 0) return {};
      return {
        quotaSyncIntervalMs: cs.probeIntervalMs,
        syncQuota: async (signal: AbortSignal) => {
          await probeInstalledQuotas(registeredAdapters(), {
            env,
            signal,
            onError: (harnessId, err) => {
              process.stderr.write(`${roleLabel}: shift: quota probe for '${harnessId}' failed: ${errMsg(err)} (continuing)\n`);
            },
          });
        },
      };
    })(),
    ...(supervised.disableRosterCacheWrites
      ? {}
      : {
          checkConfigChanged: (() => {
            const fingerprint = (): string => {
              const parts: string[] = [];
              const addStat = (label: string, path: string): void => {
                try {
                  const st = statSync(path);
                  parts.push(`${label}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`);
                } catch {
                  parts.push(`${label}:absent`);
                }
              };
              try {
                addStat('settings', settingsPath(env));
                const crewsDir = join(owenloopConfigDir(env), 'crews');
                let entries: string[] = [];
                try {
                  entries = readdirSync(crewsDir).sort();
                } catch {
                  entries = [];
                }
                for (const file of entries) {
                  addStat(`crew/${file}`, join(crewsDir, file));
                }
              } catch {
                return '';
              }
              return parts.join('|');
            };
            let lastFingerprint = fingerprint();
            return (): boolean => {
              const current = fingerprint();
              if (current === '' || current === lastFingerprint) return false;
              lastFingerprint = current;
              return true;
            };
          })(),
        }),
    hubCallTimeoutMs: DEFAULT_HUB_CALL_TIMEOUT_MS,
    heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
    ...(logDirReady
      ? {
          sweepLogs: () =>
            sweepShiftLogs({
              dir: logDir,
              stateDir,
              now: now(),
              maxAgeMs: prepared.maxAgeMs,
              err: (line) => process.stderr.write(`${line}\n`),
            }),
        }
      : {}),
    readQuotaSummary: () => {
      try {
        const cache = readQuotaCache(quotaCachePath(env));
        return Object.values(cache.pools).slice(0, 10).map((pool) => ({
          harness: pool.harness,
          pool: pool.pool,
          status: pool.status,
          ...(pool.shortWindow !== undefined ? { shortRemaining: pool.shortWindow.remainingFraction } : {}),
          ...(pool.longWindow !== undefined ? { longRemaining: pool.longWindow.remainingFraction } : {}),
          ...(pool.cooldownUntil !== undefined ? { cooldownUntil: pool.cooldownUntil } : {}),
        }));
      } catch {
        return [];
      }
    },
    ...(supervised.disableRosterCacheWrites
      ? {}
      : {
          syncRosters: async (signal) => {
            // Run trust sync independently of roster cache sync so a roster sync
            // error never starves revocation updates.
            let rosterErr: unknown;
            try {
              await syncHubRosterCache({ client: hub, env, origin, account, signal });
            } catch (err) {
              rosterErr = err;
            }
            await syncHubTrustIfConfigured(signal);
            if (rosterErr !== undefined) throw rosterErr;
          },
        }),
    computeServeCapabilities: (crews) => computeServeCapabilities({
      env,
      crews,
      hub: { origin, account },
      warn: (message) => process.stderr.write(`${roleLabel}: shift: ${message}\n`),
    }),
    maxConcurrentAgents,
    execReserve,
    localQueueHoldMs,
    workRoot,
    siblingStateDirs: () => listManagedStateDirs(siblingBaseStateDir).filter((dir) => dir !== stateDir),
    /*
     * Resolved here, not in the loop: `runtime.ts` owns flag/settings/default
     * precedence for every other tunable, and the loop consumes a decision. A
     * loop built without this closure has no disk gate at all, which is the
     * right default for a caller that never told it where work lands.
     */
    diskSpace: () => checkDiskFloor(workRoot, diskFloorBytes),
    ...(workRepo !== undefined ? { workRepo } : {}),
    ...(hostSnapshot !== undefined
      ? {
          preflightOpsOrder: async (order) => {
            const reloaded = readHostPolicySnapshot(env);
            if (reloaded === undefined) {
              return { ok: false as const, reason: 'host policy snapshot is no longer configured' };
            }
            if ((reloaded.bindingsDigest ?? null) !== bootBindingsDigest) {
              return {
                ok: false as const,
                reason: 'sealed host bindingsDigest changed; shift restart required',
              };
            }
            const verdict = await verifyWorkerOpsOrder({
              order,
              env,
              hub,
              expectedBindingsDigest: bootBindingsDigest,
            });
            if (!verdict.ok) {
              return { ok: false as const, reason: verdict.reason };
            }
            return { ok: true as const };
          },
        }
      : {}),
    shiftId,
    startedAt,
    ...(parsed.workflow !== undefined ? { workflow: parsed.workflow } : {}),
    ...(parsed.once === true ? { once: true } : {}),
  });
  // Close the loop on `reportWorkerFailure`'s forward reference. Assigned
  // immediately after construction, long before any child can exit.
  loopRef.current = loop;

  /**
   * The first record in a shift's log: what this process is, where it is, and
   * what it will serve. `shift.log` is read on a machine, days later, by someone
   * who has only the file — so the file must be SELF-DESCRIBING. Every later
   * record identifies the shift by name and id alone; this one is what those
   * names resolve to.
   *
   * Written by `runtime.ts` rather than the loop because the loop knows its cap
   * and crews but not the origin it was pointed at, the host, or the launch
   * directory. Suppressed under `--once`, matching the console `parked as …`
   * line — a one-shot drain is not a parked shift.
   *
   * FILE-ONLY, via `FILE_ONLY_EVENTS` — this goes through `consumeEvent` like
   * every other record, and `consumeEvent` withholds it from the socket. A
   * startup record sitting in the daemon's FIFO would make the first `next`
   * after every start return instantly with a record about the shift itself,
   * breaking the contract that an idle `next` BLOCKS until there is work to
   * report; `packages/work/test/shift-blocking-acceptance.test.ts` asserts that
   * blocking behaviour directly.
   */
  const emitParked = (): void => {
    consumeEvent(
      stamp({
        type: 'parked',
        origin,
        cap,
        serveCrews: parsed.serveCrews ?? [],
        ...(normalizedServeScopes.length > 0 ? { serveScopes: normalizedServeScopes } : {}),
        hostname: hostname(),
        cwd: process.cwd(),
      }),
    );
  };

  const emitStartupRosterSyncFailure = (): void => {
    if (startupRosterSyncFailure === undefined) return;
    consumeEvent(stamp({ type: 'hub-error', op: 'roster_sync', message: startupRosterSyncFailure }));
    startupRosterSyncFailure = undefined;
  };

  if (daemonMode) {
    const sharedStartupLockPath = isManaged && parsed.name !== undefined
      ? join(managedShiftsRoot(baseStateDir), '.name.lock')
      : undefined;
    const beforeBind = isManaged && parsed.name !== undefined
      ? async (): Promise<void> => {
          const active = await discoverActiveShifts(baseStateDir);
          if (active.some((entry) => entry.status.name === parsed.name)) {
            throw new Error(duplicateNameMessage(parsed.name!));
          }
        }
      : undefined;
    daemon = createShiftDaemon({
      socketPath,
      stateDir,
      ...(sharedStartupLockPath !== undefined ? { sharedStartupLockPath } : {}),
      ...(beforeBind !== undefined ? { beforeBind } : {}),
      onListening: () => {
        if (parsed.once !== true) {
          process.stdout.write(`owenloop shift: parked as '${name}' @ ${origin} (cap ${cap})\n`);
          emitParked();
          emitStartupRosterSyncFailure();
        } else {
          emitStartupRosterSyncFailure();
        }
      },
      loop,
      hub,
      now,
      startedAt,
      shiftId,
      origin,
      ...(parsed.workflow !== undefined ? { workflow: parsed.workflow } : {}),
      err: (line) => process.stderr.write(`${line}\n`),
      // The daemon's self-made records (`event-queue-overflow`, `ended`) go
      // STRAIGHT to the file, never back through `consumeEvent` — `consumeEvent`
      // feeds `daemon.onEvent`, and the daemon has already put each of these in
      // its own queue. For `event-queue-overflow` that routing is load-bearing
      // rather than merely tidy: its queue is the thing that just overflowed.
      ...(logSink !== undefined ? { onSynthesized: (event: ShiftEvent) => logSink.write(event) } : {}),
      ...(hostSnapshot !== undefined
        ? {
            hostManaged: true,
            ...(env[HOST_SHIFT_CONTROL_TOKEN_ENV] !== undefined && env[HOST_SHIFT_CONTROL_TOKEN_ENV].trim() !== ''
              ? { controlToken: env[HOST_SHIFT_CONTROL_TOKEN_ENV].trim() }
              : {}),
            onReconfigure: (req) => {
              // Fail closed if the host policy snapshot became unreadable or invalid,
              // or if the reconfigure payload or boot invariants drifted beyond the sealed snapshot.
              const reloaded = readHostPolicySnapshot(env);
              validateHostSupervisedReconfigure(
                req,
                reloaded,
                loop.getServeScopes?.() ?? [],
                {
                  bootBindingsDigest,
                  ...(bootAllowedCapabilities !== undefined ? { bootAllowedCapabilities } : {}),
                  bootAllowCommandLane,
                  ...(bootAllowedScopes !== undefined ? { bootAllowedScopes } : {}),
                  ...(bootShiftScopes !== undefined ? { bootShiftScopes } : {}),
                },
              );
            },
          }
        : {}),
    });
    installSignalHandlers(daemon, process, (line) => process.stderr.write(`${line}\n`), {
      role: 'shift',
      drainNote: 'draining, in-flight children keep running',
      stopReason: 'signal',
    });
    try {
      return await daemon.run();
    } catch (err) {
      process.stderr.write(`${roleLabel}: ${errMsg(err)}\n`);
      return 1;
    } finally {
      if (isManaged && cleanupEmptyManagedStateDir(stateDir) && logDirReady) {
        unregisterShiftLogOwner(logDir, stateDir);
      }
    }
  }

  installSignalHandlers(loop, process, (line) => process.stderr.write(`${line}\n`));
  if (parsed.once !== true) {
    process.stdout.write(`owenloop work shift: parked as '${name}' @ ${origin} (cap ${cap})\n`);
    emitParked();
    emitStartupRosterSyncFailure();
  } else {
    emitStartupRosterSyncFailure();
  }
  return loop.run();
}

export async function run(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if (parsed.error !== undefined) {
    process.stderr.write(`owenloop work shift: ${parsed.error}\n`);
    usage();
    return 2;
  }
  if (args.some((arg) => arg === '--mcp' || arg.startsWith('--mcp='))) {
    process.stderr.write('owenloop work shift: unknown option \'--mcp\'\n');
    usage();
    return 2;
  }
  return runShiftRuntime(parsed);
}
