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
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Roster } from '../agent/capability-model.ts';
import type { DesiredShift, ObservedShiftReport } from '../hub/types.ts';
import { resolveOwenloopBin } from '../owenloop-bin.ts';
import { requestShift, ShiftClientError, shiftSocketPath } from '../shift/client.ts';
import { isShiftError, type ShiftStatus } from '../shift/protocol.ts';
import { hostManagedShiftsRoot, hostShiftDir } from '../shift/state.ts';
import type { HostPolicy } from './policy.ts';
import {
  buildHostPolicySnapshot,
  HOST_POLICY_SNAPSHOT_ENV,
  readPersistedHostPolicySnapshot,
  shiftBootInvariantsChanged,
  snapshotsEqual,
  writeHostPolicySnapshot,
  type ManagedShiftPolicySnapshot,
  type PersistedSnapshotState,
} from './snapshot.ts';
import { deriveHostShiftId6, validateDesiredShifts } from './validator.ts';

export interface ObservedChildShift {
  /** 6-hex directory name under `<baseStateDir>/h/<id6>`. */
  id6: string;
  stateDir: string;
  socketPath: string;
  status: ShiftStatus;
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
  maxConcurrentAgents?: number;
  dispatchCap?: number;
}

export interface ReconcilerDeps {
  policy: HostPolicy;
  baseStateDir: string;
  now?: () => number;
  /** Optional reader for the persisted snapshot on disk to detect policy drift across supervisor restarts. */
  readSnapshot?: (shiftId: string) => PersistedSnapshotState;
  writeSnapshot: (snapshot: ManagedShiftPolicySnapshot) => string;
  spawnShift: (params: SpawnManagedShiftParams) => Promise<ShiftStatus>;
  reconfigureShift: (socketPath: string, params: ReconfigureManagedShiftParams) => Promise<ShiftStatus>;
  drainShift: (socketPath: string, revision?: number) => Promise<ShiftStatus>;
  endShift: (socketPath: string) => Promise<void>;
  err?: (line: string) => void;
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function countActiveAgents(status: ShiftStatus): number {
  return (status.in_flight ?? []).filter((item) => item.kind === 'agent-run').length;
}

function countInFlight(status: ShiftStatus): number {
  return (status.in_flight ?? []).length;
}

function sameCrewSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const crew of setA) {
    if (!setB.has(crew)) return false;
  }
  return true;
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
  const results = validateDesiredShifts(deps.policy, desired);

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
            appliedRevision = running.status.applied_revision ?? 0;
            try {
              await deps.endShift(running.socketPath);
            } catch (error) {
              err(`host reconciler: failed to end denied shift '${id}': ${errMsg(error)}`);
            }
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
    const effMaxAgents = effectiveCap(shift.maxConcurrentAgents, deps.policy.maxConcurrentAgents);
    const effDispatchCap = effectiveCap(shift.dispatchCap, deps.policy.dispatchCap);

    const buildSnapshot = (): ManagedShiftPolicySnapshot =>
      buildHostPolicySnapshot({
        shiftId: shift.id,
        revision: shift.revision,
        policy: deps.policy,
        rosterOverrides: shift.rosterOverrides as Roster | undefined,
      });

    try {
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
          const bootInvariantsDrifted =
            persisted !== undefined &&
            (persisted.kind !== 'present' || shiftBootInvariantsChanged(persisted.snapshot, nextSnapshot));

          const capsDrifted =
            (effDispatchCap !== undefined && obs.status.cap !== effDispatchCap) ||
            (effMaxAgents !== undefined &&
              obs.status.agent_ceiling !== Math.min(effMaxAgents, effDispatchCap ?? obs.status.cap));
          const crewsDrifted = !sameCrewSet(obs.status.serve_crews, shift.crews);

          if (bootInvariantsDrifted) {
            // Boot-time shift invariants (allowHubAutoFetch, approvedSigners,
            // allowedWorkdirRoots) changed or snapshot is missing/corrupt: end
            // the running shift, atomically rewrite the snapshot, and respawn.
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
              activeAgents: countActiveAgents(status),
              inFlight: countInFlight(status),
              updatedAt: new Date(now()).toISOString(),
            });
          } else if (
            obs.status.applied_revision !== shift.revision ||
            obs.status.draining === true ||
            snapshotDrifted ||
            capsDrifted ||
            crewsDrifted
          ) {
            deps.writeSnapshot(nextSnapshot);
            const status = await deps.reconfigureShift(obs.socketPath, {
              revision: shift.revision,
              crews: shift.crews,
              ...(effMaxAgents !== undefined ? { maxConcurrentAgents: effMaxAgents } : {}),
              ...(effDispatchCap !== undefined ? { dispatchCap: effDispatchCap } : {}),
            });
            reports.push({
              id: shift.id,
              observedState: 'running',
              appliedRevision: status.applied_revision ?? shift.revision,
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
      } else {
        // desiredState === 'stopped'
        if (obs !== undefined) {
          await deps.endShift(obs.socketPath);
        }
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
      reports.push({
        id: shift.id,
        observedState: 'error',
        appliedRevision: obs?.status.applied_revision ?? 0,
        activeAgents: obs !== undefined ? countActiveAgents(obs.status) : 0,
        inFlight: obs !== undefined ? countInFlight(obs.status) : 0,
        error: errMsg(error),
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

/** Discover live host-managed child shifts under `<baseStateDir>/h/*`. */
export async function discoverObservedHostShifts(
  baseStateDir: string,
  timeoutMs = 2_000,
): Promise<ObservedChildShift[]> {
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
    try {
      const response = await requestShift(socketPath, { op: 'status' }, { timeoutMs });
      if (isShiftError(response)) continue;
      if ('in_flight' in response && 'serve_crews' in response) {
        found.push({
          id6: entry.name,
          stateDir,
          socketPath,
          status: response,
        });
      }
    } catch {
      // Stale or dead child shift socket — skip.
    }
  }
  return found;
}

export interface DefaultReconcilerOptions {
  policy: HostPolicy;
  baseStateDir: string;
  origin: string;
  account: string;
  env?: NodeJS.ProcessEnv;
  owenloopBin?: string;
  pollIntervalMs?: number;
  spawnTimeoutMs?: number;
  socketTimeoutMs?: number;
  err?: (line: string) => void;
}

/** Build production reconciler dependencies backed by real child shifts and Unix sockets. */
export function createDefaultReconcilerDeps(opts: DefaultReconcilerOptions): ReconcilerDeps {
  const bin = opts.owenloopBin ?? resolveOwenloopBin();
  const baseEnv = opts.env ?? process.env;
  const spawnTimeoutMs = opts.spawnTimeoutMs ?? 15_000;
  const socketTimeoutMs = opts.socketTimeoutMs ?? 5_000;

  return {
    policy: opts.policy,
    baseStateDir: opts.baseStateDir,
    err: opts.err,
    readSnapshot(shiftId) {
      return readPersistedHostPolicySnapshot(opts.baseStateDir, shiftId);
    },
    writeSnapshot(snapshot) {
      return writeHostPolicySnapshot(opts.baseStateDir, snapshot);
    },
    async spawnShift(params) {
      const args: string[] = [
        bin,
        'shift',
        'start',
        ...params.shift.crews,
        '--state-dir',
        params.stateDir,
        '--name',
        params.shift.name,
        '--origin',
        opts.origin,
        '--as',
        opts.account,
      ];
      if (params.effectiveDispatchCap !== undefined) {
        args.push('--cap', String(params.effectiveDispatchCap));
      }
      if (params.effectiveMaxConcurrentAgents !== undefined) {
        args.push('--max-agents', String(params.effectiveMaxConcurrentAgents));
      }
      if (opts.pollIntervalMs !== undefined) {
        args.push('--poll-interval', String(opts.pollIntervalMs));
      }

      const childEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        [HOST_POLICY_SNAPSHOT_ENV]: params.snapshotPath,
      };
      // Ensure stateDir exists and launch the managed child shift with cwd = stateDir
      // so relative socket paths (`shift.sock` / `shift.sock.lock`) always stay well
      // under macOS's 104-byte Unix-domain socket limit regardless of baseStateDir depth.
      mkdirSync(params.stateDir, { recursive: true, mode: 0o700 });
      const child = spawn(process.execPath, args, {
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

      const deadline = Date.now() + spawnTimeoutMs;
      while (Date.now() < deadline) {
        if (spawnError !== undefined) {
          throw new Error(`failed to spawn child shift '${params.shift.name}': ${spawnError.message}`);
        }
        if (earlyExit !== undefined) {
          throw new Error(
            `child shift '${params.shift.name}' exited before socket ready (code=${String(earlyExit.code)}, signal=${String(earlyExit.signal)})`,
          );
        }
        try {
          const response = await requestShift(params.socketPath, { op: 'status' }, { timeoutMs: 1_000 });
          if (!isShiftError(response) && 'in_flight' in response && 'serve_crews' in response) {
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
    },
    async reconfigureShift(socketPath, params) {
      const response = await requestShift(
        socketPath,
        {
          op: 'reconfigure',
          revision: params.revision,
          crews: params.crews,
          ...(params.maxConcurrentAgents !== undefined ? { maxConcurrentAgents: params.maxConcurrentAgents } : {}),
          ...(params.dispatchCap !== undefined ? { dispatchCap: params.dispatchCap } : {}),
        },
        { timeoutMs: socketTimeoutMs },
      );
      if (isShiftError(response)) {
        throw new Error(`reconfigure failed: ${response.error}`);
      }
      if (!('in_flight' in response && 'serve_crews' in response)) {
        throw new Error('reconfigure returned unexpected response shape');
      }
      return response;
    },
    async drainShift(socketPath, revision) {
      const response = await requestShift(
        socketPath,
        { op: 'drain', ...(revision !== undefined ? { revision } : {}) },
        { timeoutMs: socketTimeoutMs },
      );
      if (isShiftError(response)) {
        throw new Error(`drain failed: ${response.error}`);
      }
      if (!('in_flight' in response && 'serve_crews' in response)) {
        throw new Error('drain returned unexpected response shape');
      }
      return response;
    },
    async endShift(socketPath) {
      try {
        const response = await requestShift(socketPath, { op: 'end' }, { timeoutMs: socketTimeoutMs });
        if (isShiftError(response)) {
          throw new Error(`end failed: ${response.error}`);
        }
      } catch (error) {
        if (error instanceof ShiftClientError && error.absent) return;
        throw error;
      }
      // Wait briefly for the shutting-down shift daemon to close its socket so
      // an immediate respawn into the same `h/<id6>` directory never races with
      // the dying process.
      const closeDeadline = Date.now() + Math.min(socketTimeoutMs, 5_000);
      while (Date.now() < closeDeadline) {
        try {
          await requestShift(socketPath, { op: 'status' }, { timeoutMs: 250 });
        } catch {
          return;
        }
        await new Promise<void>((r) => setTimeout(r, 25));
      }
    },
  };
}
