/**
 * Sealed per-shift policy snapshot written by the host supervisor and read-only
 * to managed child shifts and workers.
 *
 * Lives at `<baseStateDir>/h-policy/<id6>.json` (strictly disjoint from the
 * shift run directory `<baseStateDir>/h/<id6>/`) with `0700` dir and `0600`
 * file permissions, written atomically via temp-file + rename.
 *
 * Fail-closed contract:
 *  - When `OWENLOOP_HOST_POLICY_SNAPSHOT` is absent or blank, `readHostPolicySnapshot`
 *    returns `undefined` (unmanaged legacy mode).
 *  - When set, any unreadable, symlinked, wrong-mode, wrong-owner, malformed,
 *    or wrong-version file throws `HostPolicySnapshotError`.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { validateRoster, type Roster } from '../agent/capability-model.ts';
import { isNeutralPermissionMode, type NeutralPermissionMode } from '../harness/contract.ts';
import type { HostDefApprovalMode } from '../hub/types.ts';
import {
  effortRank,
  readSecureLocalFile,
  type AllowedHarnessRule,
  type HostPolicy,
  type PinnedDigestRule,
} from './policy.ts';
import { deriveHostShiftId6 } from './validator.ts';
import {
  normalizeScopes,
  scopesWidenedOrCleared,
  validateScopeList,
} from '../shift/scopes.ts';

export const HOST_POLICY_SNAPSHOT_ENV = 'OWENLOOP_HOST_POLICY_SNAPSHOT';
export const HOST_SHIFT_CONTROL_TOKEN_ENV = 'OWENLOOP_HOST_SHIFT_CONTROL_TOKEN';
export const HOST_POLICY_SNAPSHOT_DIR_NAME = 'h-policy';
export const HOST_POLICY_SNAPSHOT_VERSION = 1;

export interface HostPolicySnapshotPolicy {
  readonly defPolicy: 'enforce';
  readonly artifactPolicy: 'enforce';
  readonly allowCommandLane: boolean;
  readonly permissionModeCeiling: NeutralPermissionMode;
  readonly allowedWorkdirRoots: readonly string[];
  readonly allowedCrews?: readonly string[];
  readonly allowedScopes?: readonly string[];
  readonly shiftCrews?: readonly string[];
  readonly shiftScopes?: readonly string[];
  readonly maxConcurrentAgents?: number;
  readonly dispatchCap?: number;
  readonly allowedCapabilities?: readonly string[];
  readonly allowedHarnesses?: Readonly<Record<string, AllowedHarnessRule>>;
  readonly pinnedDigests?: Readonly<Record<string, PinnedDigestRule>>;
  readonly defApprovalMode: HostDefApprovalMode;
  readonly allowHubAutoFetch: boolean;
}

export interface ManagedShiftPolicySnapshot {
  readonly version: 1;
  readonly shiftId: string;
  readonly revision: number;
  readonly bindingsDigest?: string | null;
  readonly policy: HostPolicySnapshotPolicy;
  readonly allowedSignersText?: string;
  readonly approvedSignerKeyIds: readonly string[];
  readonly rosterOverrides: Roster;
}

export class HostPolicySnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostPolicySnapshotError';
  }
}

export function hostPolicySnapshotsDir(baseStateDir: string): string {
  return join(resolve(baseStateDir), HOST_POLICY_SNAPSHOT_DIR_NAME);
}

export function hostPolicySnapshotPath(baseStateDir: string, shiftId: string): string {
  return join(hostPolicySnapshotsDir(baseStateDir), `${deriveHostShiftId6(shiftId)}.json`);
}

function canonicalSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalSerialize(v)}`).join(',')}}`;
}

/** Deterministic deep equality between two sealed policy snapshots. */
export function snapshotsEqual(
  a: ManagedShiftPolicySnapshot,
  b: ManagedShiftPolicySnapshot,
): boolean {
  return canonicalSerialize(a) === canonicalSerialize(b);
}

/**
 * True when any shift boot-time invariant captured once at `shift/runtime.ts`
 * startup changed between two snapshots, requiring the child shift to be
 * restarted (ended and respawned) rather than live-reconfigured.
 */
export function shiftBootInvariantsChanged(
  prev: ManagedShiftPolicySnapshot,
  next: ManagedShiftPolicySnapshot,
): boolean {
  if (prev.policy.allowCommandLane !== next.policy.allowCommandLane) return true;
  if (prev.policy.allowHubAutoFetch !== next.policy.allowHubAutoFetch) return true;
  if ((prev.allowedSignersText ?? '') !== (next.allowedSignersText ?? '')) return true;
  if (canonicalSerialize(prev.approvedSignerKeyIds) !== canonicalSerialize(next.approvedSignerKeyIds)) {
    return true;
  }
  if (canonicalSerialize(prev.policy.allowedWorkdirRoots) !== canonicalSerialize(next.policy.allowedWorkdirRoots)) {
    return true;
  }
  if (
    canonicalSerialize(prev.policy.allowedScopes ?? null) !==
    canonicalSerialize(next.policy.allowedScopes ?? null)
  ) {
    return true;
  }
  if (scopesWidenedOrCleared(prev.policy.shiftScopes, next.policy.shiftScopes)) {
    return true;
  }
  if ((prev.bindingsDigest ?? null) !== (next.bindingsDigest ?? null)) {
    return true;
  }
  if (
    canonicalSerialize(prev.policy.allowedCapabilities ?? null) !==
    canonicalSerialize(next.policy.allowedCapabilities ?? null)
  ) {
    return true;
  }
  if (
    canonicalSerialize(prev.policy.allowedCrews ?? null) !==
    canonicalSerialize(next.policy.allowedCrews ?? null)
  ) {
    return true;
  }
  return false;
}

export type PersistedSnapshotState =
  | { kind: 'present'; snapshot: ManagedShiftPolicySnapshot }
  | { kind: 'missing' }
  | { kind: 'corrupt'; error: string };

/**
 * Inspect the currently persisted snapshot at `<baseStateDir>/h-policy/<id6>.json`
 * so the host reconciler can detect local `host-policy.json` edits/revocations
 * after supervisor restart even when the Hub's `shift.revision` is unchanged.
 */
export function readPersistedHostPolicySnapshot(
  baseStateDir: string,
  shiftId: string,
): PersistedSnapshotState {
  const snapshotPath = hostPolicySnapshotPath(baseStateDir, shiftId);
  try {
    lstatSync(snapshotPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'missing' };
    }
    return { kind: 'corrupt', error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const snapshot = readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: snapshotPath });
    if (snapshot === undefined) return { kind: 'missing' };
    return { kind: 'present', snapshot };
  } catch (error) {
    return { kind: 'corrupt', error: error instanceof Error ? error.message : String(error) };
  }
}

export function buildHostPolicySnapshot(params: {
  shiftId: string;
  revision: number;
  policy: HostPolicy;
  bindingsDigest?: string | null;
  shiftCrews?: readonly string[];
  shiftScopes?: readonly string[];
  rosterOverrides?: Roster;
}): ManagedShiftPolicySnapshot {
  const { shiftId, revision, policy } = params;
  const rosterOverrides = params.rosterOverrides ?? {};
  const normalizedAllowedScopes =
    policy.allowedScopes !== undefined ? normalizeScopes(policy.allowedScopes) : undefined;
  const normalizedShiftScopes =
    params.shiftScopes !== undefined ? normalizeScopes(params.shiftScopes) : [];
  if (normalizedAllowedScopes !== undefined) {
    if (normalizedAllowedScopes.length === 0) {
      throw new HostPolicySnapshotError('host policy allowedScopes cannot be empty');
    }
    if (normalizedShiftScopes.length === 0) {
      throw new HostPolicySnapshotError(
        `shift '${shiftId}' cannot omit scopes when host policy restricts allowedScopes`,
      );
    }
    for (const scope of normalizedShiftScopes) {
      if (!normalizedAllowedScopes.includes(scope)) {
        throw new HostPolicySnapshotError(
          `shift '${shiftId}' scope '${scope}' is not in host policy allowedScopes`,
        );
      }
    }
  }
  const snapshotPolicy: HostPolicySnapshotPolicy = {
    defPolicy: policy.defPolicy,
    artifactPolicy: policy.artifactPolicy,
    allowCommandLane: policy.allowCommandLane,
    permissionModeCeiling: policy.permissionModeCeiling,
    allowedWorkdirRoots: [...policy.allowedWorkdirRoots],
    allowedCrews: [...policy.allowedCrews],
    ...(normalizedAllowedScopes !== undefined ? { allowedScopes: normalizedAllowedScopes } : {}),
    ...(params.shiftCrews !== undefined ? { shiftCrews: [...params.shiftCrews] } : {}),
    ...(normalizedShiftScopes.length > 0 ? { shiftScopes: normalizedShiftScopes } : {}),
    ...(policy.maxConcurrentAgents !== undefined ? { maxConcurrentAgents: policy.maxConcurrentAgents } : {}),
    ...(policy.dispatchCap !== undefined ? { dispatchCap: policy.dispatchCap } : {}),
    ...(policy.allowedCapabilities !== undefined ? { allowedCapabilities: [...policy.allowedCapabilities] } : {}),
    ...(policy.allowedHarnesses !== undefined
      ? {
          allowedHarnesses: Object.fromEntries(
            Object.entries(policy.allowedHarnesses).map(([h, r]) => [
              h,
              { models: r.models === '*' ? '*' : [...r.models], maxEffort: r.maxEffort },
            ]),
          ),
        }
      : {}),
    ...(policy.pinnedDigests !== undefined
      ? {
          pinnedDigests: Object.fromEntries(
            Object.entries(policy.pinnedDigests).map(([d, r]) => [
              d,
              { steps: r.steps === '*' ? '*' : [...r.steps] },
            ]),
          ),
        }
      : {}),
    defApprovalMode: policy.defApprovalMode,
    allowHubAutoFetch: policy.allowHubAutoFetch,
  };

  return {
    version: 1,
    shiftId,
    revision,
    ...(params.bindingsDigest !== undefined ? { bindingsDigest: params.bindingsDigest } : {}),
    policy: snapshotPolicy,
    ...(policy.allowedSignersText !== undefined ? { allowedSignersText: policy.allowedSignersText } : {}),
    approvedSignerKeyIds: [...policy.approvedSignerKeyIds],
    rosterOverrides,
  };
}

/**
 * Atomically write a sealed `0600` policy snapshot to `<baseStateDir>/h-policy/<id6>.json`.
 * Returns the absolute snapshot path.
 */
export function writeHostPolicySnapshot(
  baseStateDir: string,
  snapshot: ManagedShiftPolicySnapshot,
): string {
  const snapshotPath = hostPolicySnapshotPath(baseStateDir, snapshot.shiftId);
  // Validate the serialized object before touching disk so malformed/corrupt
  // directives can never overwrite a live shift's on-disk policy snapshot.
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  validateSnapshotObject(JSON.parse(payload) as unknown, snapshotPath);

  const dir = dirname(snapshotPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmpPath = join(dir, `.snapshot.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, snapshotPath);
    snapshotCache.delete(snapshotPath);
    return snapshotPath;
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

/**
 * Remove a shift's sealed policy snapshot (used when a shift is stopped or
 * policy_denied so detached workers fail closed on their next policy read).
 */
export function removeHostPolicySnapshot(baseStateDir: string, shiftId: string): void {
  const snapshotPath = hostPolicySnapshotPath(baseStateDir, shiftId);
  snapshotCache.delete(snapshotPath);
  try {
    unlinkSync(snapshotPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
  }
}

interface SnapshotCacheEntry {
  ino: number;
  mtimeMs: number;
  size: number;
  snapshot: ManagedShiftPolicySnapshot;
}

const snapshotCache = new Map<string, SnapshotCacheEntry>();

export function clearHostPolicySnapshotCache(): void {
  snapshotCache.clear();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSnapshotObject(parsed: unknown, path: string): ManagedShiftPolicySnapshot {
  if (!isPlainObject(parsed)) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} must be a JSON object`);
  }
  if (parsed['version'] !== HOST_POLICY_SNAPSHOT_VERSION) {
    throw new HostPolicySnapshotError(
      `host policy snapshot at ${path} has unsupported version ${JSON.stringify(parsed['version'])}`,
    );
  }
  if (typeof parsed['shiftId'] !== 'string' || parsed['shiftId'].trim() === '') {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} missing valid shiftId`);
  }
  if (typeof parsed['revision'] !== 'number' || !Number.isInteger(parsed['revision']) || parsed['revision'] < 0) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} missing valid revision`);
  }
  const bindingsDigest = parsed['bindingsDigest'];
  if (
    bindingsDigest !== undefined &&
    bindingsDigest !== null &&
    (typeof bindingsDigest !== 'string' || !/^[0-9a-f]{64}$/.test(bindingsDigest))
  ) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid bindingsDigest`);
  }
  const rawPolicy = parsed['policy'];
  if (!isPlainObject(rawPolicy)) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} missing policy object`);
  }
  if (rawPolicy['defPolicy'] !== 'enforce') {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid defPolicy`);
  }
  if (rawPolicy['artifactPolicy'] !== 'enforce') {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid artifactPolicy`);
  }
  if (typeof rawPolicy['allowCommandLane'] !== 'boolean') {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowCommandLane`);
  }
  const ceiling = rawPolicy['permissionModeCeiling'];
  if (typeof ceiling !== 'string' || !isNeutralPermissionMode(ceiling)) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid permissionModeCeiling`);
  }
  const roots = rawPolicy['allowedWorkdirRoots'];
  if (!Array.isArray(roots) || roots.length === 0 || !roots.every((r) => typeof r === 'string' && isAbsolute(r))) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowedWorkdirRoots`);
  }
  if (
    rawPolicy['allowedCrews'] !== undefined &&
    (!Array.isArray(rawPolicy['allowedCrews']) ||
      rawPolicy['allowedCrews'].length === 0 ||
      !rawPolicy['allowedCrews'].every((c) => typeof c === 'string' && c.trim().length > 0))
  ) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowedCrews`);
  }
  let validatedAllowedScopes: string[] | undefined;
  if (rawPolicy['allowedScopes'] !== undefined) {
    const checked = validateScopeList(rawPolicy['allowedScopes'], 'allowedScopes');
    if (!checked.ok || checked.scopes.length === 0) {
      throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowedScopes`);
    }
    validatedAllowedScopes = checked.scopes;
  }
  if (
    rawPolicy['shiftCrews'] !== undefined &&
    (!Array.isArray(rawPolicy['shiftCrews']) ||
      !rawPolicy['shiftCrews'].every((c) => typeof c === 'string' && c.trim().length > 0))
  ) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid shiftCrews`);
  }
  if (rawPolicy['shiftScopes'] !== undefined) {
    const checked = validateScopeList(rawPolicy['shiftScopes'], 'shiftScopes');
    if (!checked.ok) {
      throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid shiftScopes`);
    }
    if (validatedAllowedScopes !== undefined) {
      if (checked.scopes.length === 0) {
        throw new HostPolicySnapshotError(
          `host policy snapshot at ${path} has empty shiftScopes while allowedScopes is restricted`,
        );
      }
      for (const scope of checked.scopes) {
        if (!validatedAllowedScopes.includes(scope)) {
          throw new HostPolicySnapshotError(
            `host policy snapshot at ${path} has shiftScope '${scope}' outside allowedScopes`,
          );
        }
      }
    }
  } else if (validatedAllowedScopes !== undefined) {
    throw new HostPolicySnapshotError(
      `host policy snapshot at ${path} omits shiftScopes while allowedScopes is restricted`,
    );
  }
  if (
    rawPolicy['maxConcurrentAgents'] !== undefined &&
    (typeof rawPolicy['maxConcurrentAgents'] !== 'number' ||
      !Number.isInteger(rawPolicy['maxConcurrentAgents']) ||
      rawPolicy['maxConcurrentAgents'] < 1)
  ) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid maxConcurrentAgents`);
  }
  if (
    rawPolicy['dispatchCap'] !== undefined &&
    (typeof rawPolicy['dispatchCap'] !== 'number' ||
      !Number.isInteger(rawPolicy['dispatchCap']) ||
      rawPolicy['dispatchCap'] < 1)
  ) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid dispatchCap`);
  }
  const defApprovalMode = rawPolicy['defApprovalMode'];
  if (defApprovalMode !== 'signers' && defApprovalMode !== 'pinned' && defApprovalMode !== 'signers+pinned') {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid defApprovalMode`);
  }
  if (typeof rawPolicy['allowHubAutoFetch'] !== 'boolean') {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowHubAutoFetch`);
  }
  if (
    rawPolicy['allowedCapabilities'] !== undefined &&
    (!Array.isArray(rawPolicy['allowedCapabilities']) ||
      !rawPolicy['allowedCapabilities'].every((c) => typeof c === 'string' && c.trim().length > 0))
  ) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowedCapabilities`);
  }
  if (rawPolicy['allowedHarnesses'] !== undefined) {
    if (!isPlainObject(rawPolicy['allowedHarnesses'])) {
      throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowedHarnesses`);
    }
    for (const [h, rule] of Object.entries(rawPolicy['allowedHarnesses'])) {
      if (!isPlainObject(rule)) {
        throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowedHarnesses['${h}']`);
      }
      const models = rule['models'];
      if (models !== '*' && (!Array.isArray(models) || !models.every((m) => typeof m === 'string' && m.length > 0))) {
        throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid models for harness '${h}'`);
      }
      if (typeof rule['maxEffort'] !== 'string' || effortRank(rule['maxEffort']) === undefined) {
        throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid maxEffort for harness '${h}'`);
      }
    }
  }
  if (rawPolicy['pinnedDigests'] !== undefined) {
    if (!isPlainObject(rawPolicy['pinnedDigests'])) {
      throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid pinnedDigests`);
    }
    for (const [digest, rule] of Object.entries(rawPolicy['pinnedDigests'])) {
      if (!/^[0-9a-f]{64}$/.test(digest) || !isPlainObject(rule)) {
        throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid pinnedDigests entry '${digest}'`);
      }
      const steps = rule['steps'];
      if (steps !== '*' && (!Array.isArray(steps) || !steps.every((s) => typeof s === 'string' && s.trim().length > 0))) {
        throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid steps for '${digest}'`);
      }
    }
  }

  const allowedSignersText = parsed['allowedSignersText'];
  if (allowedSignersText !== undefined && typeof allowedSignersText !== 'string') {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid allowedSignersText`);
  }
  const approvedSignerKeyIds = parsed['approvedSignerKeyIds'];
  if (
    !Array.isArray(approvedSignerKeyIds) ||
    !approvedSignerKeyIds.every((id) => typeof id === 'string' && id.trim().length > 0)
  ) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} has invalid approvedSignerKeyIds`);
  }
  if (rawPolicy['allowHubAutoFetch'] === true && (allowedSignersText === undefined || approvedSignerKeyIds.length === 0)) {
    throw new HostPolicySnapshotError(
      `host policy snapshot at ${path} enables allowHubAutoFetch without approved signer trust`,
    );
  }

  const rawOverrides = parsed['rosterOverrides'];
  if (!isPlainObject(rawOverrides)) {
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} missing rosterOverrides object`);
  }
  try {
    validateRoster(rawOverrides, 'rosterOverrides');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new HostPolicySnapshotError(`host policy snapshot at ${path} invalid rosterOverrides: ${msg}`);
  }

  const snapshot = parsed as unknown as ManagedShiftPolicySnapshot;
  Object.freeze(snapshot.policy.allowedWorkdirRoots);
  if (snapshot.policy.allowedCrews) Object.freeze(snapshot.policy.allowedCrews);
  if (snapshot.policy.allowedScopes) Object.freeze(snapshot.policy.allowedScopes);
  if (snapshot.policy.shiftCrews) Object.freeze(snapshot.policy.shiftCrews);
  if (snapshot.policy.shiftScopes) Object.freeze(snapshot.policy.shiftScopes);
  if (snapshot.policy.allowedCapabilities) Object.freeze(snapshot.policy.allowedCapabilities);
  if (snapshot.policy.allowedHarnesses) Object.freeze(snapshot.policy.allowedHarnesses);
  if (snapshot.policy.pinnedDigests) Object.freeze(snapshot.policy.pinnedDigests);
  Object.freeze(snapshot.policy);
  Object.freeze(snapshot.approvedSignerKeyIds);
  Object.freeze(snapshot.rosterOverrides);
  return Object.freeze(snapshot);
}

/**
 * Read the sealed host policy snapshot named by `OWENLOOP_HOST_POLICY_SNAPSHOT`.
 * Returns `undefined` when the env var is absent/blank (unmanaged legacy mode).
 * Fails closed (throws `HostPolicySnapshotError`) on any unreadable, wrong-mode,
 * wrong-owner, symlinked, malformed, or incompatible snapshot file.
 *
 * Uses `openSync(O_NOFOLLOW) + fstatSync(fd)` to eliminate symlink/TOCTOU races.
 */
export function readHostPolicySnapshot(
  env: Record<string, string | undefined> = process.env,
): ManagedShiftPolicySnapshot | undefined {
  const rawPath = env[HOST_POLICY_SNAPSHOT_ENV];
  if (rawPath === undefined || rawPath.trim() === '') {
    return undefined;
  }
  if (!isAbsolute(rawPath)) {
    throw new HostPolicySnapshotError(
      `${HOST_POLICY_SNAPSHOT_ENV} must be an absolute path, received ${JSON.stringify(rawPath)}`,
    );
  }
  const snapshotPath = resolve(rawPath);

  let rawText: string;
  let stat;
  try {
    const opened = readSecureLocalFile(snapshotPath, 'host policy snapshot');
    rawText = opened.text;
    stat = opened.stat;
  } catch (error) {
    snapshotCache.delete(snapshotPath);
    const msg = error instanceof Error ? error.message : String(error);
    throw new HostPolicySnapshotError(msg);
  }

  const cached = snapshotCache.get(snapshotPath);
  if (
    cached !== undefined &&
    cached.ino === stat.ino &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return cached.snapshot;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    snapshotCache.delete(snapshotPath);
    const msg = error instanceof Error ? error.message : String(error);
    throw new HostPolicySnapshotError(`malformed JSON in host policy snapshot at ${snapshotPath}: ${msg}`);
  }

  const snapshot = validateSnapshotObject(parsed, snapshotPath);
  snapshotCache.set(snapshotPath, {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    snapshot,
  });
  return snapshot;
}
