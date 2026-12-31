/**
 * Managed child-shift reconciler for the Standing Host Supervisor.
 *
 * Pure-ish convergence logic (`reconcileDesiredShifts`) compares validated Hub
 * `DesiredShift` directives against live child shifts under `<baseStateDir>/h/<id6>/`:
 *  - Invalid directive -> reports `policy_denied`, never spawns, ends any running child for that id.
 *  - Valid `running`:
 *      - absent -> writes sealed `h-policy/<id6>.json` snapshot and spawns `owenloop shift start`.
 *      - present & revision changed (or draining) -> rewrites snapshot atomically, sends `reconfigure`.
 *      - present & same revision & not draining -> idempotent no-op.
 *  - Valid `draining`: sends `drain` if running and not yet draining; reports `stopped` if absent.
 *  - Valid `stopped`: sends `end` if running (detached in-flight workers finish their leases).
 *  - Any running child shift under `h/*` not in the desired set is ended.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { Roster } from '../agent/capability-model.ts';
import type { DesiredShift, ObservedShiftReport } from '../hub/types.ts';
import { resolveOwenloopBin } from '../owenloop-bin.ts';
import { requestShift, ShiftClientError, shiftSocketPath } from '../shift/client.ts';
import {
  isShiftError,
  type ShiftRequest,
  type ShiftResponse,
  type ShiftStatus,
} from '../shift/protocol.ts';
import { hostManagedShiftsRoot, hostShiftDir } from '../shift/state.ts';
import { normalizeScopes, scopesWidenedOrCleared } from '../shift/scopes.ts';
import { sanitizePortableHostText, type HostAuthorityBundle } from './authority.ts';
import { readSecureLocalFile, type HostPolicy } from './policy.ts';
import type { HostGithubAuthMode } from './service.ts';
import {
  buildHostPolicySnapshot,
  clearHostPolicySnapshotCache,
  HOST_POLICY_SNAPSHOT_ENV,
  HOST_SHIFT_CONTROL_TOKEN_ENV,
  hostPolicySnapshotsDir,
  readPersistedHostPolicySnapshot,
  removeHostPolicySnapshot,
  shiftBootInvariantsChanged,
  snapshotsEqual,
  writeHostPolicySnapshot,
  type ManagedShiftPolicySnapshot,
  type PersistedSnapshotState,
} from './snapshot.ts';
import { deriveHostShiftId6, validateDesiredShifts } from './validator.ts';

export interface LiveObservedChildShift {
  /** 6-hex directory name under `<baseStateDir>/h/<id6>`. */
  id6: string;
  stateDir: string;
  socketPath: string;
  reachable?: true;
  status: ShiftStatus;
}

export interface UnreachableObservedChildShift {
  /** 6-hex directory name under `<baseStateDir>/h/<id6>`. */
  id6: string;
  stateDir: string;
  socketPath: string;
  reachable: false;
  error: string;
}

export type ObservedChildShift = LiveObservedChildShift | UnreachableObservedChildShift;

export function isObservedShiftUnreachable(
  obs: ObservedChildShift,
): obs is UnreachableObservedChildShift {
  return obs.reachable === false;
}

export interface SpawnManagedShiftParams {
  shift: DesiredShift;
  stateDir: string;
  socketPath: string;
  snapshotPath: string;
  effectiveMaxConcurrentAgents?: number;
  effectiveDispatchCap?: number;
}

export interface ReconfigureManagedShiftParams {
  revision: number;
  crews: string[];
  scopes?: string[];
  maxConcurrentAgents?: number;
  dispatchCap?: number;
}

export interface ReconcilerDeps {
  policy: HostPolicy;
  authority?: HostAuthorityBundle;
  getAuthority?: () => HostAuthorityBundle;
  baseStateDir: string;
  now?: () => number;
  /** Optional reader for the persisted snapshot on disk to detect policy drift across supervisor restarts. */
  readSnapshot?: (shiftId: string) => PersistedSnapshotState;
  writeSnapshot: (snapshot: ManagedShiftPolicySnapshot) => string;
  /** Optional removal hook invoked when a shift is stopped or policy_denied. */
  removeSnapshot?: (shiftId: string) => void;
  spawnShift: (params: SpawnManagedShiftParams) => Promise<ShiftStatus>;
  reconfigureShift: (socketPath: string, params: ReconfigureManagedShiftParams) => Promise<ShiftStatus>;
  drainShift: (socketPath: string, revision?: number) => Promise<ShiftStatus>;
  endShift: (socketPath: string) => Promise<void>;
  err?: (line: string) => void;
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sanitize local reconciler errors before sending to the Hub via
 * `POST /api/host/report_state` so local filesystem paths never leak remotely.
 * Full details remain in local supervisor logs (`deps.err`).
 */
export function sanitizeReconcilerErrorForHub(error: unknown): string {
  const raw = errMsg(error);
  if (/child shift unreachable/i.test(raw)) {
    return 'reconcile_failed: child shift temporarily unreachable';
  }
  if (/timed out waiting for child shift/i.test(raw)) {
    return 'reconcile_failed: child shift startup timed out';
  }
  if (/exited before socket ready/i.test(raw)) {
    return 'reconcile_failed: child shift exited before ready';
  }
  if (/failed to spawn child shift/i.test(raw)) {
    return 'reconcile_failed: child shift spawn error';
  }
  if (/reconfigure failed/i.test(raw)) {
    return 'reconcile_failed: shift reconfigure rejected';
  }
  if (/drain failed/i.test(raw)) {
    return 'reconcile_failed: shift drain rejected';
  }
  if (/end failed/i.test(raw)) {
    return 'reconcile_failed: shift stop rejected';
  }
  const sanitized = sanitizePortableHostText(raw, 240);
  return sanitized || 'reconcile_failed';
}

function countActiveAgents(status: ShiftStatus): number {
  return (status.in_flight ?? []).filter((item) => item.kind === 'agent-run').length;
}

function countInFlight(status: ShiftStatus): number {
  return (status.in_flight ?? []).length;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

function desiredShiftScopes(shift: DesiredShift): string[] {
  return normalizeScopes(shift.scopes ?? shift.serveScopes ?? []);
}

function extractRawId(raw: unknown, index: number): { id: string; validId: boolean } {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const candidate = (raw as Record<string, unknown>)['id'];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return { id: candidate, validId: true };
    }
  }
  return { id: `invalid-${index}`, validId: false };
}

function effectiveCap(shiftVal: number | null | undefined, policyVal: number | undefined): number | undefined {
  if (typeof shiftVal === 'number') return shiftVal;
  return policyVal;
}

/**
 * Reconcile desired shifts from the Hub against observed running child shifts.
 * Returns one `ObservedShiftReport` per desired shift entry in input order.
 */
export async function reconcileDesiredShifts(
  desired: readonly unknown[],
  observed: readonly ObservedChildShift[],
  deps: ReconcilerDeps,
): Promise<ObservedShiftReport[]> {
  const now = deps.now ?? (() => Date.now());
  const err = deps.err ?? (() => {});
  const activeAuthority = deps.getAuthority?.() ?? deps.authority;
  const activePolicy = activeAuthority?.policy ?? deps.policy;
  const activeBindingsDigest =
    activeAuthority !== undefined
      ? activeAuthority.bindings.kind === 'present'
        ? activeAuthority.bindings.digest
        : null
      : undefined;
  const results = validateDesiredShifts(activePolicy, desired, activeAuthority);

  const observedById6 = new Map<string, ObservedChildShift>();
  for (const obs of observed) {
    observedById6.set(obs.id6, obs);
  }
  const claimedId6 = new Set<string>();
  const reports: ObservedShiftReport[] = [];

  for (let i = 0; i < desired.length; i++) {
    const raw = desired[i];
    const validation = results[i]!;
    const updatedAt = new Date(now()).toISOString();

    if (!validation.ok) {
      const { id, validId } = extractRawId(raw, i);
      let appliedRevision = 0;
      if (validId) {
        const id6 = deriveHostShiftId6(id);
        if (!claimedId6.has(id6)) {
          claimedId6.add(id6);
          const running = observedById6.get(id6);
          if (running !== undefined) {
            appliedRevision = isObservedShiftUnreachable(running)
              ? 0
              : (running.status.applied_revision ?? 0);
            try {
              await deps.endShift(running.socketPath);
            } catch (error) {
              err(`host reconciler: failed to end denied shift '${id}': ${errMsg(error)}`);
            }
          }
          try {
            deps.removeSnapshot?.(id);
          } catch (error) {
            err(`host reconciler: failed to remove denied shift snapshot '${id}': ${errMsg(error)}`);
          }
        }
      }
      reports.push({
        id,
        observedState: 'policy_denied',
        appliedRevision,
        activeAgents: 0,
        inFlight: 0,
        violations: validation.violations.map((v) => ({ dimension: v.dimension, detail: v.detail })),
        updatedAt,
      });
      continue;
    }

    const shift = validation.shift;
    const id6 = deriveHostShiftId6(shift.id);
    claimedId6.add(id6);
    const obs = observedById6.get(id6);
    const effMaxAgents = effectiveCap(shift.maxConcurrentAgents, activePolicy.maxConcurrentAgents);
    const effDispatchCap = effectiveCap(shift.dispatchCap, activePolicy.dispatchCap);
    const desiredScopes = desiredShiftScopes(shift);

    const buildSnapshot = (): ManagedShiftPolicySnapshot =>
      buildHostPolicySnapshot({
        shiftId: shift.id,
        revision: shift.revision,
        policy: activePolicy,
        ...(activeBindingsDigest !== undefined ? { bindingsDigest: activeBindingsDigest } : {}),
        shiftCrews: shift.crews,
        ...(desiredScopes.length > 0 ? { shiftScopes: desiredScopes } : {}),
        rosterOverrides: shift.rosterOverrides as Roster | undefined,
      });

    try {
      if (obs !== undefined && isObservedShiftUnreachable(obs)) {
        err(`host reconciler: shift '${shift.id}' is temporarily unreachable: ${obs.error}`);
        reports.push({
          id: shift.id,
          observedState: 'error',
          appliedRevision: 0,
          activeAgents: 0,
          inFlight: 0,
          error: sanitizeReconcilerErrorForHub(new Error(`child shift unreachable: ${obs.error}`)),
          updatedAt: new Date(now()).toISOString(),
        });
        continue;
      }
      if (shift.desiredState === 'running') {
        if (obs === undefined) {
          const snapshotPath = deps.writeSnapshot(buildSnapshot());
          const stateDir = hostShiftDir(deps.baseStateDir, shift.id);
          const socketPath = shiftSocketPath(stateDir);
          const status = await deps.spawnShift({
            shift,
            stateDir,
            socketPath,
            snapshotPath,
            ...(effMaxAgents !== undefined ? { effectiveMaxConcurrentAgents: effMaxAgents } : {}),
            ...(effDispatchCap !== undefined ? { effectiveDispatchCap: effDispatchCap } : {}),
          });
          reports.push({
            id: shift.id,
            observedState: 'running',
            appliedRevision: status.applied_revision ?? shift.revision,
            ...(status.shift_id !== undefined ? { shiftId: status.shift_id } : {}),
            activeAgents: countActiveAgents(status),
            inFlight: countInFlight(status),
            updatedAt: new Date(now()).toISOString(),
          });
        } else {
          const nextSnapshot = buildSnapshot();
          const persisted = deps.readSnapshot?.(shift.id);
          const snapshotDrifted =
            persisted !== undefined &&
            (persisted.kind !== 'present' || !snapshotsEqual(persisted.snapshot, nextSnapshot));
          const observedScopesWidened = scopesWidenedOrCleared(obs.status.serve_scopes, desiredScopes);
          const bootInvariantsDrifted =
            observedScopesWidened ||
            (persisted !== undefined &&
              (persisted.kind !== 'present' || shiftBootInvariantsChanged(persisted.snapshot, nextSnapshot)));

          const effCap = effDispatchCap ?? obs.status.cap;
          const maxAgentsDrifted =
            effMaxAgents !== undefined &&
            (obs.status.max_concurrent_agents !== undefined
              ? obs.status.max_concurrent_agents !== effMaxAgents
              : obs.status.exec_reserve !== undefined
                ? obs.status.agent_ceiling !==
                  Math.max(
                    0,
                    Math.min(
                      effMaxAgents,
                      effCap - Math.min(Math.max(0, obs.status.exec_reserve), Math.max(0, effCap - 1)),
                    ),
                  )
                : obs.status.agent_ceiling !== Math.min(effMaxAgents, effCap));
          const capsDrifted =
            (effDispatchCap !== undefined && obs.status.cap !== effDispatchCap) || maxAgentsDrifted;
          const crewsDrifted = !sameStringSet(obs.status.serve_crews, shift.crews);
          const scopesDrifted = !sameStringSet(obs.status.serve_scopes ?? [], desiredScopes);

          if (bootInvariantsDrifted) {
            // Boot-time shift invariants (allowCommandLane, allowHubAutoFetch,
            // approvedSigners, allowedWorkdirRoots) changed or snapshot is
            // missing/corrupt: end the running shift, atomically rewrite the
            // snapshot, and respawn.
            await deps.endShift(obs.socketPath);
            const snapshotPath = deps.writeSnapshot(nextSnapshot);
            const stateDir = hostShiftDir(deps.baseStateDir, shift.id);
            const socketPath = shiftSocketPath(stateDir);
            const status = await deps.spawnShift({
              shift,
              stateDir,
              socketPath,
              snapshotPath,
              ...(effMaxAgents !== undefined ? { effectiveMaxConcurrentAgents: effMaxAgents } : {}),
              ...(effDispatchCap !== undefined ? { effectiveDispatchCap: effDispatchCap } : {}),
            });
            reports.push({
              id: shift.id,
              observedState: 'running',
              appliedRevision: status.applied_revision ?? shift.revision,
              ...(status.shift_id !== undefined ? { shiftId: status.shift_id } : {}),
              activeAgents: countActiveAgents(status),
              inFlight: countInFlight(status),
              updatedAt: new Date(now()).toISOString(),
            });
          } else if (
            obs.status.applied_revision !== shift.revision ||
            obs.status.draining === true ||
            snapshotDrifted ||
            capsDrifted ||
            crewsDrifted ||
            scopesDrifted
          ) {
            deps.writeSnapshot(nextSnapshot);
            const status = await deps.reconfigureShift(obs.socketPath, {
              revision: shift.revision,
              crews: shift.crews,
              ...(desiredScopes.length > 0 || (obs.status.serve_scopes?.length ?? 0) > 0
                ? { scopes: desiredScopes }
                : {}),
              ...(effMaxAgents !== undefined ? { maxConcurrentAgents: effMaxAgents } : {}),
              ...(effDispatchCap !== undefined ? { dispatchCap: effDispatchCap } : {}),
            });
            reports.push({
              id: shift.id,
              observedState: 'running',
              appliedRevision: status.applied_revision ?? shift.revision,
              ...(status.shift_id !== undefined ? { shiftId: status.shift_id } : {}),
              activeAgents: countActiveAgents(status),
              inFlight: countInFlight(status),
              updatedAt: new Date(now()).toISOString(),
            });
          } else {
            // Idempotent convergence: already running at the desired revision with matching snapshot.
            reports.push({
              id: shift.id,
              observedState: 'running',
              appliedRevision: obs.status.applied_revision ?? shift.revision,
              ...(obs.status.shift_id !== undefined ? { shiftId: obs.status.shift_id } : {}),
              activeAgents: countActiveAgents(obs.status),
              inFlight: countInFlight(obs.status),
              updatedAt,
            });
          }
        }
      } else if (shift.desiredState === 'draining') {
        if (obs === undefined) {
          reports.push({
            id: shift.id,
            observedState: 'stopped',
            appliedRevision: shift.revision,
            activeAgents: 0,
            inFlight: 0,
            updatedAt,
          });
        } else {
          const nextSnapshot = buildSnapshot();
          const persisted = deps.readSnapshot?.(shift.id);
          const observedScopesWidened = scopesWidenedOrCleared(obs.status.serve_scopes, desiredScopes);
          const bootInvariantsDrifted =
            observedScopesWidened ||
            (persisted !== undefined &&
              (persisted.kind !== 'present' || shiftBootInvariantsChanged(persisted.snapshot, nextSnapshot)));
          if (bootInvariantsDrifted) {
            // Boot invariants (allowCommandLane, allowedWorkdirRoots,
            // approvedSigners, allowHubAutoFetch) tightened while draining: end
            // immediately and clear snapshot so no worker continues under
            // superseded boot trust.
            await deps.endShift(obs.socketPath);
            deps.removeSnapshot?.(shift.id);
            reports.push({
              id: shift.id,
              observedState: 'stopped',
              appliedRevision: shift.revision,
              activeAgents: 0,
              inFlight: 0,
              updatedAt: new Date(now()).toISOString(),
            });
          } else {
            const snapshotDrifted =
              persisted !== undefined &&
              (persisted.kind !== 'present' || !snapshotsEqual(persisted.snapshot, nextSnapshot));
            if (snapshotDrifted) {
              deps.writeSnapshot(nextSnapshot);
            }
            if (obs.status.draining !== true || obs.status.applied_revision !== shift.revision) {
              const status = await deps.drainShift(obs.socketPath, shift.revision);
              reports.push({
                id: shift.id,
                observedState: 'draining',
                appliedRevision: status.applied_revision ?? shift.revision,
                ...(status.shift_id !== undefined ? { shiftId: status.shift_id } : {}),
                activeAgents: countActiveAgents(status),
                inFlight: countInFlight(status),
                updatedAt: new Date(now()).toISOString(),
              });
            } else {
              reports.push({
                id: shift.id,
                observedState: 'draining',
                appliedRevision: obs.status.applied_revision ?? shift.revision,
                ...(obs.status.shift_id !== undefined ? { shiftId: obs.status.shift_id } : {}),
                activeAgents: countActiveAgents(obs.status),
                inFlight: countInFlight(obs.status),
                updatedAt,
              });
            }
          }
        }
      } else {
        // desiredState === 'stopped'
        if (obs !== undefined) {
          await deps.endShift(obs.socketPath);
        }
        deps.removeSnapshot?.(shift.id);
        reports.push({
          id: shift.id,
          observedState: 'stopped',
          appliedRevision: shift.revision,
          activeAgents: 0,
          inFlight: 0,
          updatedAt: new Date(now()).toISOString(),
        });
      }
    } catch (error) {
      err(`host reconciler: shift '${shift.id}' failed: ${errMsg(error)}`);
      const liveObs = obs !== undefined && !isObservedShiftUnreachable(obs) ? obs : undefined;
      reports.push({
        id: shift.id,
        observedState: 'error',
        appliedRevision: liveObs?.status.applied_revision ?? 0,
        activeAgents: liveObs !== undefined ? countActiveAgents(liveObs.status) : 0,
        inFlight: liveObs !== undefined ? countInFlight(liveObs.status) : 0,
        error: sanitizeReconcilerErrorForHub(error),
        updatedAt: new Date(now()).toISOString(),
      });
    }
  }

  // End any live child shifts under h/* that are no longer in the desired set.
  for (const obs of observed) {
    if (claimedId6.has(obs.id6)) continue;
    try {
      await deps.endShift(obs.socketPath);
    } catch (error) {
      err(`host reconciler: failed to end orphan shift at ${obs.stateDir}: ${errMsg(error)}`);
    }
  }

  return reports;
}

/**
 * Stop every observed managed child shift and unlink every sealed policy
 * snapshot under `<baseStateDir>/h-policy/*.json` when local authority is
 * revoked or becomes invalid.
 */
export async function haltObservedHostShifts(
  observed: readonly ObservedChildShift[],
  deps: Pick<ReconcilerDeps, 'baseStateDir' | 'endShift' | 'removeSnapshot' | 'err'>,
): Promise<void> {
  const err = deps.err ?? (() => {});
  for (const obs of observed) {
    try {
      await deps.endShift(obs.socketPath);
    } catch (error) {
      err(`host reconciler: failed to halt shift '${obs.id6}': ${sanitizePortableHostText(errMsg(error))}`);
    }
  }
  clearHostPolicySnapshotCache();
  const snapDir = hostPolicySnapshotsDir(deps.baseStateDir);
  if (!existsSync(snapDir)) return;
  let entries;
  try {
    entries = readdirSync(snapDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    err(`host reconciler: failed to scan policy snapshots: ${sanitizePortableHostText(errMsg(error))}`);
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      unlinkSync(join(snapDir, entry.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        err(`host reconciler: failed to unlink policy snapshot: ${sanitizePortableHostText(errMsg(error))}`);
      }
    }
  }
}

export interface DiscoverObservedHostShiftsOptions {
  request?: typeof requestShift;
  retryDelayMs?: number;
}

/** Discover live or temporarily unreachable host-managed child shifts under `<baseStateDir>/h/*`. */
export async function discoverObservedHostShifts(
  baseStateDir: string,
  timeoutMs = 2_000,
  options: DiscoverObservedHostShiftsOptions = {},
): Promise<ObservedChildShift[]> {
  const request = options.request ?? requestShift;
  const retryDelayMs = options.retryDelayMs ?? 100;
  const root = hostManagedShiftsRoot(baseStateDir);
  if (!existsSync(root)) return [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found: ObservedChildShift[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const stateDir = join(root, entry.name);
    const socketPath = shiftSocketPath(stateDir);
    if (!existsSync(socketPath)) continue;

    let resolved: ObservedChildShift | undefined;
    let absent = false;
    let lastError = 'status probe failed';

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await request(socketPath, { op: 'status' }, { timeoutMs });
        if (!isShiftError(response) && 'in_flight' in response && 'serve_crews' in response) {
          resolved = {
            id6: entry.name,
            stateDir,
            socketPath,
            status: response,
          };
          break;
        }
        lastError = isShiftError(response) ? response.error : 'unexpected status response shape';
      } catch (error) {
        if (error instanceof ShiftClientError && error.absent) {
          absent = true;
          break;
        }
        lastError = errMsg(error);
      }
      if (attempt === 0 && retryDelayMs > 0) {
        await new Promise<void>((r) => setTimeout(r, retryDelayMs));
      }
    }

    if (resolved !== undefined) {
      found.push(resolved);
    } else if (!absent) {
      found.push({
        id6: entry.name,
        stateDir,
        socketPath,
        reachable: false,
        error: lastError,
      });
    }
  }
  return found;
}

export const DEFAULT_GH_AUTH_TIMEOUT_MS = 5_000;

export type ExecGhAuthTokenFn = (env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<string>;

/**
 * Redact GitHub PATs, OAuth tokens, and bearer/token credential values from
 * diagnostic strings so failed `gh auth token` calls never leak secrets to logs.
 */
export function redactGithubSecrets(text: string): string {
  return text
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '<redacted>')
    .replace(/github_pat_[A-Za-z0-9_]+/g, '<redacted>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/\b(token\s*[=:]\s*|\btoken\s+)\S+/gi, '$1<redacted>');
}

function defaultExecGhAuthToken(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    execFile(
      'gh',
      ['auth', 'token'],
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const stderrText = typeof stderr === 'string' ? stderr.trim() : '';
          const detail = stderrText.length > 0 ? `${error.message}: ${stderrText}` : error.message;
          reject(new Error(redactGithubSecrets(detail)));
          return;
        }
        resolvePromise(typeof stdout === 'string' ? stdout.trim() : '');
      },
    );
  });
}

/**
 * Resolve child-shift GitHub auth environment strictly in memory according to
 * `HostGithubAuthMode` (`'env' | 'none' | 'gh'`). Never writes tokens to disk,
 * snapshots, or logs, and continues non-fatally if `gh auth token` fails.
 */
export async function resolveManagedShiftGithubEnv(
  baseEnv: NodeJS.ProcessEnv,
  mode: HostGithubAuthMode,
  deps: {
    execGhAuthToken?: ExecGhAuthTokenFn;
    err?: (line: string) => void;
    timeoutMs?: number;
  } = {},
): Promise<NodeJS.ProcessEnv> {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (mode === 'env') {
    return childEnv;
  }
  if (mode === 'none') {
    delete childEnv['GH_TOKEN'];
    delete childEnv['GITHUB_TOKEN'];
    return childEnv;
  }
  const existing = baseEnv['GH_TOKEN'];
  if (existing !== undefined && existing.trim() !== '') {
    return childEnv;
  }
  const execGh = deps.execGhAuthToken ?? defaultExecGhAuthToken;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_GH_AUTH_TIMEOUT_MS;
  try {
    const token = (await execGh(baseEnv, timeoutMs)).trim();
    if (token.length > 0) {
      childEnv['GH_TOKEN'] = token;
    } else {
      deps.err?.('owenloop host: gh auth token returned empty output; continuing without GH_TOKEN');
    }
  } catch (error) {
    const detail = redactGithubSecrets(error instanceof Error ? error.message : String(error));
    deps.err?.(`owenloop host: gh auth token failed (${detail}); continuing without GH_TOKEN`);
  }
  return childEnv;
}

export interface DefaultReconcilerOptions {
  policy: HostPolicy;
  authority?: HostAuthorityBundle;
  getAuthority?: () => HostAuthorityBundle;
  baseStateDir: string;
  origin: string;
  account: string;
  env?: NodeJS.ProcessEnv;
  owenloopBin?: string;
  pollIntervalMs?: number;
  spawnTimeoutMs?: number;
  socketTimeoutMs?: number;
  githubAuth?: HostGithubAuthMode;
  execGhAuthToken?: ExecGhAuthTokenFn;
  ghAuthTimeoutMs?: number;
  request?: typeof requestShift;
  verifyManagedShiftPid?: (pid: number, stateDir: string) => Promise<boolean>;
  findManagedShiftPid?: (stateDir: string) => Promise<number | undefined>;
  signalPid?: (pid: number, signal: NodeJS.Signals) => void;
  spawnChild?: typeof spawn;
  err?: (line: string) => void;
}

interface ControlTokenCandidate {
  kind: 'active' | 'pending';
  token: string;
}

function hostControlTokenPath(baseStateDir: string, id6: string): string {
  return join(resolve(baseStateDir), 'h-control', `${id6}.token`);
}

function hostPendingControlTokenPath(baseStateDir: string, id6: string): string {
  return join(resolve(baseStateDir), 'h-control', `${id6}.token.pending`);
}

function socketId6(socketPath: string): string | undefined {
  const id6 = dirname(resolve(socketPath)).split(/[/\\]/).pop();
  return id6 !== undefined && id6 !== '' ? id6 : undefined;
}

function writeSecureTokenFile(targetPath: string, token: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmpPath = join(dir, `.token.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, `${token}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

function stagePendingHostControlToken(baseStateDir: string, id6: string, token: string): void {
  writeSecureTokenFile(hostPendingControlTokenPath(baseStateDir, id6), token);
}

function promotePendingHostControlToken(baseStateDir: string, id6: string): void {
  renameSync(
    hostPendingControlTokenPath(baseStateDir, id6),
    hostControlTokenPath(baseStateDir, id6),
  );
}

function removePendingHostControlToken(baseStateDir: string, id6: string): void {
  try {
    unlinkSync(hostPendingControlTokenPath(baseStateDir, id6));
  } catch {
    // ignore ENOENT
  }
}

function removeAllHostControlTokensForSocket(baseStateDir: string, socketPath: string): void {
  const id6 = socketId6(socketPath);
  if (id6 === undefined) return;
  for (const tokenPath of [
    hostControlTokenPath(baseStateDir, id6),
    hostPendingControlTokenPath(baseStateDir, id6),
  ]) {
    try {
      unlinkSync(tokenPath);
    } catch {
      // ignore ENOENT
    }
  }
}

function readSecureControlToken(tokenPath: string, label: string): string | undefined {
  try {
    const token = readSecureLocalFile(tokenPath, label).text.trim();
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

function readHostControlTokenCandidates(
  baseStateDir: string,
  socketPath: string,
): { id6: string | undefined; candidates: ControlTokenCandidate[]; hasPendingFile: boolean } {
  const id6 = socketId6(socketPath);
  if (id6 === undefined) {
    return { id6: undefined, candidates: [], hasPendingFile: false };
  }
  const activePath = hostControlTokenPath(baseStateDir, id6);
  const pendingPath = hostPendingControlTokenPath(baseStateDir, id6);
  const hasPendingFile = existsSync(pendingPath);
  const activeToken = readSecureControlToken(activePath, 'shift control token');
  const pendingToken = readSecureControlToken(pendingPath, 'pending shift control token');
  const candidates: ControlTokenCandidate[] = [];
  if (activeToken !== undefined) {
    candidates.push({ kind: 'active', token: activeToken });
  }
  if (pendingToken !== undefined && pendingToken !== activeToken) {
    candidates.push({ kind: 'pending', token: pendingToken });
  }
  return { id6, candidates, hasPendingFile };
}

function isInvalidControlTokenError(message: string): boolean {
  return /invalid supervisor control token/i.test(message);
}

function isPlausibleTargetPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

function canonicalizePath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function stateDirMatchSet(stateDir: string): Set<string> {
  const variants = new Set<string>();
  const resolved = resolve(stateDir);
  const canonical = canonicalizePath(resolved);
  variants.add(resolved);
  variants.add(canonical);
  // macOS `/tmp` -> `/private/tmp` and `/var` -> `/private/var` symlinks:
  // allow matching either form only when it resolves to the same canonical directory.
  if (canonical.startsWith('/private/tmp/') || canonical === '/private/tmp') {
    const alias = canonical.slice('/private'.length);
    if (canonicalizePath(alias) === canonical) variants.add(alias);
  } else if (canonical.startsWith('/private/var/') || canonical === '/private/var') {
    const alias = canonical.slice('/private'.length);
    if (canonicalizePath(alias) === canonical) variants.add(alias);
  }
  return variants;
}

function matchesShiftStartArgv(
  argv: readonly string[],
  expectedStateDirs: ReadonlySet<string>,
): boolean {
  let hasShiftStart = false;
  for (let i = 0; i + 1 < argv.length; i++) {
    if (argv[i] === 'shift' && argv[i + 1] === 'start') {
      hasShiftStart = true;
      break;
    }
  }
  if (!hasShiftStart) return false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    let candidateDir: string | undefined;
    if (token === '--state-dir' && i + 1 < argv.length) {
      candidateDir = argv[i + 1]!;
    } else if (token.startsWith('--state-dir=')) {
      candidateDir = token.slice('--state-dir='.length);
    }
    if (candidateDir !== undefined && candidateDir.length > 0) {
      if (
        expectedStateDirs.has(resolve(candidateDir)) ||
        expectedStateDirs.has(canonicalizePath(candidateDir))
      ) {
        return true;
      }
    }
  }
  return false;
}

function matchesShiftStartCommandLine(
  commandLine: string,
  expectedStateDirs: ReadonlySet<string>,
): boolean {
  if (!/\bshift\s+start\b/.test(commandLine)) return false;
  for (const dir of expectedStateDirs) {
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`--state-dir(?:=|\\s+)${escaped}(?:\\s|$)`);
    if (pattern.test(commandLine)) return true;
  }
  return false;
}

function execPs(args: string[], maxBuffer: number): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    execFile(
      'ps',
      args,
      {
        timeout: 2_000,
        maxBuffer,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolvePromise(typeof stdout === 'string' ? stdout : '');
      },
    );
  });
}

function execPgrepShiftStart(myUid: number): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    execFile(
      'pgrep',
      ['-U', String(myUid), '-lf', 'shift start'],
      {
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error !== null) {
          // pgrep exits 1 when zero processes match the pattern.
          if ((error as { code?: unknown }).code === 1) {
            resolvePromise('');
            return;
          }
          reject(error);
          return;
        }
        resolvePromise(typeof stdout === 'string' ? stdout : '');
      },
    );
  });
}

// macOS fallback when both setuid `/bin/ps` (EPERM) and `pgrep` (sysmond mach-lookup
// blocked under strict Seatbelt sandboxes) fail: query XNU `KERN_PROC_RUID` and
// `KERN_PROCARGS2` directly via `sysctl`, which only requires `sysctl-read`.
const DARWIN_SYSCTL_PROCARGS_SCRIPT = `
import ctypes, json, os, struct, sys
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
KINFO_SIZE = 648
PID_OFFSET = 40

def ruid_pids(uid):
    mib = (ctypes.c_int * 4)(1, 14, 6, uid)  # CTL_KERN, KERN_PROC, KERN_PROC_RUID
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 4, None, ctypes.byref(size), None, 0) != 0 or size.value == 0:
        return None
    alloc = size.value + KINFO_SIZE * 32
    buf = ctypes.create_string_buffer(alloc)
    out_size = ctypes.c_size_t(alloc)
    if libc.sysctl(mib, 4, buf, ctypes.byref(out_size), None, 0) != 0:
        return None
    n = out_size.value
    if n % KINFO_SIZE != 0:
        return None
    raw = buf.raw[:n]
    return {struct.unpack_from("<i", raw, off + PID_OFFSET)[0] for off in range(0, n, KINFO_SIZE)}

def proc_argv(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value < 4:
        return None
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return None
    raw = buf.raw[:size.value]
    argc = struct.unpack_from("<i", raw, 0)[0]
    if argc <= 0:
        return None
    pos = raw.find(b"\\x00", 4)
    if pos == -1:
        return None
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    argv = []
    for _ in range(argc):
        nxt = raw.find(b"\\x00", pos)
        if nxt == -1:
            break
        argv.append(raw[pos:nxt].decode("utf-8", "replace"))
        pos = nxt + 1
    return argv

uid = int(sys.argv[1])
pids = ruid_pids(uid)
if pids is None:
    sys.exit(1)
if len(sys.argv) >= 3:
    target = int(sys.argv[2])
    argv = proc_argv(target) if target in pids else None
    print(json.dumps({"argv": argv}))
else:
    me = os.getpid()
    out = []
    for pid in sorted(pids):
        if pid <= 1 or pid == me:
            continue
        argv = proc_argv(pid)
        if not argv:
            continue
        for i in range(len(argv) - 1):
            if argv[i] == "shift" and argv[i + 1] == "start":
                out.append({"pid": pid, "argv": argv})
                break
    print(json.dumps(out))
`;

function execDarwinSysctlProcArgs(myUid: number, targetPid?: number): Promise<string> {
  const args = ['-c', DARWIN_SYSCTL_PROCARGS_SCRIPT, String(myUid)];
  if (targetPid !== undefined) args.push(String(targetPid));
  return new Promise<string>((resolvePromise, reject) => {
    execFile(
      'python3',
      args,
      {
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolvePromise(typeof stdout === 'string' ? stdout : '');
      },
    );
  });
}

function readLinuxProcRealUid(pid: number): number | undefined {
  try {
    const statusText = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^Uid:\s+(\d+)/m.exec(statusText);
    if (match === null) return undefined;
    const uid = Number(match[1]);
    return Number.isInteger(uid) ? uid : undefined;
  } catch {
    return undefined;
  }
}

function readLinuxProcArgv(pid: number): string[] | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (raw.length === 0) return undefined;
    const parts = raw.split('\0');
    while (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop();
    }
    return parts.length > 0 ? parts : undefined;
  } catch {
    return undefined;
  }
}

async function defaultVerifyManagedShiftPid(pid: number, stateDir: string): Promise<boolean> {
  if (!isPlausibleTargetPid(pid)) return false;
  const myUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (myUid === undefined) return false;
  const expectedStateDirs = stateDirMatchSet(stateDir);

  if (process.platform === 'linux') {
    const procUid = readLinuxProcRealUid(pid);
    if (procUid !== myUid) return false;
    const argv = readLinuxProcArgv(pid);
    if (argv === undefined) return false;
    return matchesShiftStartArgv(argv, expectedStateDirs);
  }

  try {
    const stdout = await execPs(['-ww', '-p', String(pid), '-o', 'uid=,command='], 64 * 1024);
    const line = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (line === undefined) return false;
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (match === null) return false;
    const procUid = Number(match[1]);
    if (!Number.isInteger(procUid) || procUid !== myUid) return false;
    return matchesShiftStartCommandLine(match[2]!, expectedStateDirs);
  } catch {
    // On macOS, `/bin/ps` is setuid-root and fails with EPERM inside sandbox-exec.
  }

  try {
    const stdout = await execPgrepShiftStart(myUid);
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (match === null) continue;
      if (Number(match[1]) === pid) {
        return matchesShiftStartCommandLine(match[2]!, expectedStateDirs);
      }
    }
    // Under a strict Seatbelt sandbox, `pgrep` prints a sysmond error to stderr
    // and exits 0 with empty stdout; fall through to XNU sysctl on darwin when
    // pgrep returned nothing.
    if (process.platform !== 'darwin' || stdout.trim().length > 0) {
      return false;
    }
  } catch {
    // Fall through to darwin sysctl fallback below.
  }

  if (process.platform === 'darwin') {
    try {
      const stdout = await execDarwinSysctlProcArgs(myUid, pid);
      const parsed = JSON.parse(stdout) as { argv?: unknown };
      if (Array.isArray(parsed.argv) && parsed.argv.every((a) => typeof a === 'string')) {
        return matchesShiftStartArgv(parsed.argv, expectedStateDirs);
      }
    } catch {
      return false;
    }
  }

  return false;
}

async function defaultFindManagedShiftPid(stateDir: string): Promise<number | undefined> {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (myUid === undefined) return undefined;
  const expectedStateDirs = stateDirMatchSet(stateDir);
  const matches: number[] = [];

  if (process.platform === 'linux') {
    let entries: string[];
    try {
      entries = readdirSync('/proc');
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (!isPlausibleTargetPid(pid)) continue;
      if (readLinuxProcRealUid(pid) !== myUid) continue;
      const argv = readLinuxProcArgv(pid);
      if (argv !== undefined && matchesShiftStartArgv(argv, expectedStateDirs)) {
        matches.push(pid);
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  try {
    const stdout = await execPs(['-ww', '-eo', 'pid=,uid=,command='], 4 * 1024 * 1024);
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      if (match === null) continue;
      const pid = Number(match[1]);
      const procUid = Number(match[2]);
      if (!isPlausibleTargetPid(pid) || !Number.isInteger(procUid) || procUid !== myUid) continue;
      if (matchesShiftStartCommandLine(match[3]!, expectedStateDirs)) {
        matches.push(pid);
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  } catch {
    // On macOS, `/bin/ps` is setuid-root and fails with EPERM inside sandbox-exec.
  }

  try {
    const stdout = await execPgrepShiftStart(myUid);
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const match = /^(\d+)\s+(.+)$/.exec(line);
      if (match === null) continue;
      const pid = Number(match[1]);
      if (!isPlausibleTargetPid(pid)) continue;
      if (matchesShiftStartCommandLine(match[2]!, expectedStateDirs)) {
        matches.push(pid);
      }
    }
    if (matches.length > 0 || process.platform !== 'darwin' || stdout.trim().length > 0) {
      return matches.length === 1 ? matches[0] : undefined;
    }
  } catch {
    // Fall through to darwin sysctl fallback below.
  }

  if (process.platform === 'darwin') {
    try {
      const stdout = await execDarwinSysctlProcArgs(myUid);
      const parsed = JSON.parse(stdout) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item !== 'object' || item === null) continue;
          const pid = (item as { pid?: unknown }).pid;
          const argv = (item as { argv?: unknown }).argv;
          if (
            isPlausibleTargetPid(pid) &&
            Array.isArray(argv) &&
            argv.every((a) => typeof a === 'string') &&
            matchesShiftStartArgv(argv, expectedStateDirs)
          ) {
            matches.push(pid);
          }
        }
      }
      return matches.length === 1 ? matches[0] : undefined;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export function buildManagedShiftSpawnArgs(
  bin: string,
  params: SpawnManagedShiftParams,
  opts: { origin: string; account: string; pollIntervalMs?: number },
): string[] {
  const args: string[] = [
    bin,
    'shift',
    'start',
    ...params.shift.crews,
    '--state-dir',
    params.stateDir,
    `--name=${params.shift.name}`,
    '--origin',
    opts.origin,
    '--as',
    opts.account,
  ];
  for (const scope of desiredShiftScopes(params.shift)) {
    args.push(`--scope=${scope}`);
  }
  if (params.effectiveDispatchCap !== undefined) {
    args.push('--cap', String(params.effectiveDispatchCap));
  }
  if (params.effectiveMaxConcurrentAgents !== undefined) {
    args.push('--max-agents', String(params.effectiveMaxConcurrentAgents));
  }
  if (opts.pollIntervalMs !== undefined) {
    args.push('--poll-interval', String(opts.pollIntervalMs));
  }
  return args;
}

/** Build production reconciler dependencies backed by real child shifts and Unix sockets. */
export function createDefaultReconcilerDeps(opts: DefaultReconcilerOptions): ReconcilerDeps {
  const bin = opts.owenloopBin ?? resolveOwenloopBin();
  const baseEnv = opts.env ?? process.env;
  const spawnTimeoutMs = opts.spawnTimeoutMs ?? 15_000;
  const socketTimeoutMs = opts.socketTimeoutMs ?? 5_000;
  const request = opts.request ?? requestShift;
  const verifyManagedShiftPid = opts.verifyManagedShiftPid ?? defaultVerifyManagedShiftPid;
  const findManagedShiftPid = opts.findManagedShiftPid ?? defaultFindManagedShiftPid;
  const signalPid =
    opts.signalPid ??
    ((pid: number, signal: NodeJS.Signals): void => {
      process.kill(pid, signal);
    });
  const spawnChild = opts.spawnChild ?? spawn;

  const requestWithControlTokenFallback = async (
    socketPath: string,
    buildRequest: (controlToken: string | undefined) => ShiftRequest,
  ): Promise<{ response: ShiftResponse; tokenRejected: boolean }> => {
    const { id6, candidates, hasPendingFile } = readHostControlTokenCandidates(
      opts.baseStateDir,
      socketPath,
    );
    if (candidates.length === 0) {
      const response = await request(socketPath, buildRequest(undefined), {
        timeoutMs: socketTimeoutMs,
      });
      return {
        response,
        tokenRejected: isShiftError(response) && isInvalidControlTokenError(response.error),
      };
    }

    let lastResponse: ShiftResponse | undefined;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      const response = await request(socketPath, buildRequest(candidate.token), {
        timeoutMs: socketTimeoutMs,
      });
      if (!isShiftError(response)) {
        if (id6 !== undefined) {
          if (candidate.kind === 'pending') {
            try {
              promotePendingHostControlToken(opts.baseStateDir, id6);
            } catch (error) {
              opts.err?.(
                `host reconciler: failed to promote pending control token for '${id6}': ${errMsg(error)}`,
              );
            }
          } else if (hasPendingFile) {
            removePendingHostControlToken(opts.baseStateDir, id6);
          }
        }
        return { response, tokenRejected: false };
      }
      lastResponse = response;
      const rejected = isInvalidControlTokenError(response.error);
      if (rejected && i + 1 < candidates.length) {
        continue;
      }
      return { response, tokenRejected: rejected };
    }
    return {
      response: lastResponse ?? { error: 'control request failed' },
      tokenRejected: false,
    };
  };

  return {
    policy: opts.policy,
    ...(opts.authority !== undefined ? { authority: opts.authority } : {}),
    ...(opts.getAuthority !== undefined ? { getAuthority: opts.getAuthority } : {}),
    baseStateDir: opts.baseStateDir,
    err: opts.err,
    readSnapshot(shiftId) {
      return readPersistedHostPolicySnapshot(opts.baseStateDir, shiftId);
    },
    writeSnapshot(snapshot) {
      return writeHostPolicySnapshot(opts.baseStateDir, snapshot);
    },
    removeSnapshot(shiftId) {
      removeHostPolicySnapshot(opts.baseStateDir, shiftId);
    },
    async spawnShift(params) {
      const id6 = deriveHostShiftId6(params.shift.id);
      const controlToken = randomBytes(32).toString('hex');
      stagePendingHostControlToken(opts.baseStateDir, id6, controlToken);

      try {
        const args = buildManagedShiftSpawnArgs(bin, params, opts);

        const resolvedGithubEnv = await resolveManagedShiftGithubEnv(
          baseEnv,
          opts.githubAuth ?? 'env',
          {
            ...(opts.execGhAuthToken !== undefined ? { execGhAuthToken: opts.execGhAuthToken } : {}),
            ...(opts.err !== undefined ? { err: opts.err } : {}),
            ...(opts.ghAuthTimeoutMs !== undefined ? { timeoutMs: opts.ghAuthTimeoutMs } : {}),
          },
        );
        const childEnv: NodeJS.ProcessEnv = {
          ...resolvedGithubEnv,
          [HOST_POLICY_SNAPSHOT_ENV]: params.snapshotPath,
          [HOST_SHIFT_CONTROL_TOKEN_ENV]: controlToken,
        };
        // Ensure stateDir exists and launch the managed child shift with cwd = stateDir
        // so relative socket paths (`shift.sock` / `shift.sock.lock`) always stay well
        // under macOS's 104-byte Unix-domain socket limit regardless of baseStateDir depth.
        mkdirSync(params.stateDir, { recursive: true, mode: 0o700 });
        const child = spawnChild(process.execPath, args, {
          cwd: params.stateDir,
          detached: true,
          stdio: 'ignore',
          env: childEnv,
        });
        let earlyExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let spawnError: Error | undefined;
        child.once('error', (error) => {
          spawnError = error;
        });
        child.once('exit', (code, signal) => {
          earlyExit = { code, signal };
        });
        child.unref();

        const checkChildHealth = (): void => {
          if (spawnError !== undefined) {
            throw new Error(`failed to spawn child shift '${params.shift.name}': ${spawnError.message}`);
          }
          if (earlyExit !== undefined) {
            throw new Error(
              `child shift '${params.shift.name}' exited before socket ready (code=${String(earlyExit.code)}, signal=${String(earlyExit.signal)})`,
            );
          }
        };

        const deadline = Date.now() + spawnTimeoutMs;
        while (Date.now() < deadline) {
          checkChildHealth();
          if (child.pid === undefined) {
            await new Promise<void>((r) => setTimeout(r, 10));
            checkChildHealth();
            if (child.pid === undefined) {
              throw new Error(`failed to spawn child shift '${params.shift.name}': missing child PID`);
            }
          }
          try {
            const response = await request(params.socketPath, { op: 'status' }, { timeoutMs: 1_000 });
            if (
              !isShiftError(response) &&
              'in_flight' in response &&
              'serve_crews' in response &&
              typeof response.pid === 'number' &&
              response.pid === child.pid
            ) {
              promotePendingHostControlToken(opts.baseStateDir, id6);
              return response;
            }
          } catch {
            // Socket not ready yet; keep polling until deadline.
          }
          await new Promise<void>((r) => setTimeout(r, 50));
        }
        throw new Error(
          `timed out waiting for child shift '${params.shift.name}' socket at ${params.socketPath}`,
        );
      } catch (error) {
        removePendingHostControlToken(opts.baseStateDir, id6);
        throw error;
      }
    },
    async reconfigureShift(socketPath, params) {
      const { response } = await requestWithControlTokenFallback(socketPath, (controlToken) => ({
        op: 'reconfigure',
        revision: params.revision,
        crews: params.crews,
        ...(params.scopes !== undefined ? { scopes: params.scopes } : {}),
        ...(params.maxConcurrentAgents !== undefined ? { maxConcurrentAgents: params.maxConcurrentAgents } : {}),
        ...(params.dispatchCap !== undefined ? { dispatchCap: params.dispatchCap } : {}),
        ...(controlToken !== undefined ? { controlToken } : {}),
      }));
      if (isShiftError(response)) {
        throw new Error(`reconfigure failed: ${response.error}`);
      }
      if (!('in_flight' in response && 'serve_crews' in response)) {
        throw new Error('reconfigure returned unexpected response shape');
      }
      return response;
    },
    async drainShift(socketPath, revision) {
      const { response } = await requestWithControlTokenFallback(socketPath, (controlToken) => ({
        op: 'drain',
        ...(revision !== undefined ? { revision } : {}),
        ...(controlToken !== undefined ? { controlToken } : {}),
      }));
      if (isShiftError(response)) {
        throw new Error(`drain failed: ${response.error}`);
      }
      if (!('in_flight' in response && 'serve_crews' in response)) {
        throw new Error('drain returned unexpected response shape');
      }
      return response;
    },
    async endShift(socketPath) {
      let tokenRejectedError: string | undefined;
      try {
        const { response, tokenRejected } = await requestWithControlTokenFallback(
          socketPath,
          (controlToken) => ({
            op: 'end',
            ...(controlToken !== undefined ? { controlToken } : {}),
          }),
        );
        if (isShiftError(response)) {
          if (tokenRejected) {
            tokenRejectedError = response.error;
          } else {
            throw new Error(`end failed: ${response.error}`);
          }
        }
      } catch (error) {
        if (error instanceof ShiftClientError && error.absent) {
          removeAllHostControlTokensForSocket(opts.baseStateDir, socketPath);
          return;
        }
        throw error;
      }

      const waitForSocketClose = async (): Promise<boolean> => {
        const closeDeadline = Date.now() + Math.min(socketTimeoutMs, 5_000);
        while (Date.now() < closeDeadline) {
          try {
            await request(socketPath, { op: 'status' }, { timeoutMs: 250 });
          } catch (error) {
            if (error instanceof ShiftClientError && error.absent) {
              return true;
            }
          }
          await new Promise<void>((r) => setTimeout(r, 25));
        }
        return false;
      };

      if (tokenRejectedError !== undefined) {
        let statusResp: ShiftResponse;
        try {
          statusResp = await request(
            socketPath,
            { op: 'status' },
            { timeoutMs: Math.min(socketTimeoutMs, 2_000) },
          );
        } catch (error) {
          if (error instanceof ShiftClientError && error.absent) {
            removeAllHostControlTokensForSocket(opts.baseStateDir, socketPath);
            return;
          }
          throw new Error(`end failed: ${tokenRejectedError}`);
        }
        if (
          isShiftError(statusResp) ||
          !('in_flight' in statusResp && 'serve_crews' in statusResp)
        ) {
          throw new Error(`end failed: ${tokenRejectedError}`);
        }

        const stateDir = dirname(resolve(socketPath));
        let targetPid: number | undefined;
        if (statusResp.pid !== undefined) {
          if (
            !isPlausibleTargetPid(statusResp.pid) ||
            !(await verifyManagedShiftPid(statusResp.pid, stateDir))
          ) {
            throw new Error(`end failed: ${tokenRejectedError}`);
          }
          targetPid = statusResp.pid;
        } else {
          // Pre-upgrade 0.5.91 child shifts omit `status.pid`; recover only on a unique verified match.
          const foundPid = await findManagedShiftPid(stateDir);
          if (!isPlausibleTargetPid(foundPid)) {
            throw new Error(`end failed: ${tokenRejectedError}`);
          }
          targetPid = foundPid;
        }

        opts.err?.(
          `host reconciler: control token rejected for shift at ${stateDir}; recovering via SIGTERM to verified pid ${targetPid}`,
        );
        try {
          signalPid(targetPid, 'SIGTERM');
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH') {
            throw new Error(`end failed: failed to signal shift pid ${targetPid}: ${errMsg(error)}`);
          }
        }

        const closed = await waitForSocketClose();
        if (!closed) {
          throw new Error(
            'end failed: timed out waiting for child shift socket to close after SIGTERM recovery',
          );
        }
        removeAllHostControlTokensForSocket(opts.baseStateDir, socketPath);
        return;
      }

      // Wait briefly for the shutting-down shift daemon to close its socket so
      // an immediate respawn into the same `h/<id6>` directory never races with
      // the dying process.
      await waitForSocketClose();
      removeAllHostControlTokensForSocket(opts.baseStateDir, socketPath);
    },
  };
}
