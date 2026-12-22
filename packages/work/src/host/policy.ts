/**
 * Fail-closed local security ceiling (`host-policy.json`) for the Standing
 * Host Supervisor.
 *
 * The supervisor loads this file once at startup into an immutable frozen
 * object and never mutates it. Only offline operator CLI commands (`init`,
 * `approve`, `revoke`) write it, always via atomic `0600` temp-file rename.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { owenloopConfigDir } from '../../../../src/config-dir.ts';
import { parseCapabilityPattern } from '../../../../src/capabilities.ts';
import { parseAllowedSigners } from '../../../../src/crypto/allowed-signers.ts';
import { keyidFromBlob } from '../../../../src/crypto/keys.ts';
import { EFFORT_LADDER, type Effort } from '../agent/capability-model.ts';
import { validateScopeList } from '../shift/scopes.ts';
import {
  NEUTRAL_PERMISSION_MODES,
  isNeutralPermissionMode,
  type NeutralPermissionMode,
} from '../harness/contract.ts';
import type {
  HostDefApprovalMode,
  HostEnvelopeHarnessRule,
  HostEnvelopePolicy,
} from '../hub/types.ts';

export const HOST_POLICY_FILENAME = 'host-policy.json';
export const DEFAULT_HOST_MAX_CONCURRENT_AGENTS = 4;
export const DEFAULT_HOST_DISPATCH_CAP = 4;
export const DEFAULT_HOST_MAX_MANAGED_SHIFTS = 16;

const DIGEST_RE = /^[0-9a-f]{64}$/;

const ALLOWED_POLICY_KEYS = new Set([
  'remoteControl',
  'defPolicy',
  'artifactPolicy',
  'allowCommandLane',
  'permissionModeCeiling',
  'allowedWorkdirRoots',
  'allowedCrews',
  'allowedScopes',
  'allowedCapabilities',
  'allowedHarnesses',
  'maxConcurrentAgents',
  'dispatchCap',
  'approvedSigners',
  'pinnedDigests',
  'defApprovalMode',
  'allowHubAutoFetch',
  'localAllowedOperators',
]);

const ALLOWED_SIGNERS_KEYS = new Set(['allowedSignersPath', 'keyIds']);
const ALLOWED_HARNESS_RULE_KEYS = new Set(['models', 'maxEffort']);
const ALLOWED_PINNED_DIGEST_KEYS = new Set(['steps']);
const DEF_APPROVAL_MODES = new Set<HostDefApprovalMode>(['signers', 'pinned', 'signers+pinned']);

export interface AllowedHarnessRule {
  readonly models: readonly string[] | '*';
  readonly maxEffort: Effort;
}

export interface ApprovedSignersConfig {
  readonly allowedSignersPath?: string;
  readonly keyIds?: readonly string[];
}

export interface PinnedDigestRule {
  readonly steps: '*' | readonly string[];
}

export interface ResolvedApprovedSigners {
  readonly allowedSignersText: string;
  readonly keyIds: readonly string[];
}

export interface HostPolicy {
  readonly remoteControl: true;
  readonly defPolicy: 'enforce';
  readonly artifactPolicy: 'enforce';
  readonly allowCommandLane: boolean;
  readonly permissionModeCeiling: NeutralPermissionMode;
  readonly allowedWorkdirRoots: readonly string[];
  readonly allowedCrews: readonly string[];
  readonly allowedScopes?: readonly string[];
  readonly allowedCapabilities?: readonly string[];
  readonly allowedHarnesses?: Readonly<Record<string, AllowedHarnessRule>>;
  readonly maxConcurrentAgents?: number;
  readonly dispatchCap?: number;
  readonly approvedSigners?: ApprovedSignersConfig;
  readonly pinnedDigests?: Readonly<Record<string, PinnedDigestRule>>;
  readonly defApprovalMode: HostDefApprovalMode;
  readonly allowHubAutoFetch: boolean;
  readonly localAllowedOperators?: readonly string[];
  readonly allowedSignersText?: string;
  readonly approvedSignerKeyIds: readonly string[];
}

export interface HostPolicyTemplate {
  remoteControl: boolean;
  defPolicy: 'enforce';
  artifactPolicy: 'enforce';
  allowCommandLane: boolean;
  permissionModeCeiling: NeutralPermissionMode;
  allowedWorkdirRoots: string[];
  allowedCrews: string[];
  allowHubAutoFetch: boolean;
  pinnedDigests: Record<string, { steps: '*' | string[] }>;
}

/** Thrown whenever host-policy.json fails any startup validation check. */
export class HostPolicyError extends Error {
  readonly violations: readonly string[];

  constructor(violations: readonly string[], message?: string) {
    const list = violations.length > 0 ? [...violations] : ['invalid host policy'];
    super(message ?? `host policy invalid (${list.length} violation${list.length === 1 ? '' : 's'}): ${list.join('; ')}`);
    this.name = 'HostPolicyError';
    this.violations = Object.freeze(list);
  }
}

export function defaultHostPolicyPath(env: Record<string, string | undefined> = process.env): string {
  return join(owenloopConfigDir(env), HOST_POLICY_FILENAME);
}

/** Numeric rank for neutral effort rungs, or `undefined` for unknown values. */
export function effortRank(effort: string): number | undefined {
  const index = (EFFORT_LADDER as readonly string[]).indexOf(effort);
  return index === -1 ? undefined : index;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/**
 * Determine whether `capability` (exact, compound, or pattern) is permitted by
 * `allowedCapabilities`. Absent `allowedCapabilities` imposes no restriction;
 * an empty array denies every capability.
 */
export function isCapabilityAllowedByPolicy(
  capability: string,
  allowedCapabilities: readonly string[] | undefined,
): boolean {
  if (allowedCapabilities === undefined) return true;
  if (allowedCapabilities.length === 0) return false;
  let parsedCap: ReturnType<typeof parseCapabilityPattern>;
  try {
    parsedCap = parseCapabilityPattern(capability);
  } catch {
    return false;
  }
  for (const rawAllowed of allowedCapabilities) {
    let allowed: ReturnType<typeof parseCapabilityPattern>;
    try {
      allowed = parseCapabilityPattern(rawAllowed);
    } catch {
      continue;
    }
    if (allowed.kind === 'wildcard') return true;
    if (allowed.raw === parsedCap.raw) return true;
    if (allowed.kind === 'prefix') {
      if (parsedCap.kind === 'exact' && parsedCap.raw.startsWith(allowed.prefix)) return true;
      if (parsedCap.kind === 'prefix' && parsedCap.prefix.startsWith(allowed.prefix)) return true;
    } else if (!allowed.raw.includes(':')) {
      // Bare capability name covers both the bare capability and any modifier form.
      if (parsedCap.kind === 'exact' && parsedCap.raw.startsWith(`${allowed.raw}:`)) return true;
      if (parsedCap.kind === 'prefix' && parsedCap.prefix.startsWith(`${allowed.raw}:`)) return true;
    }
  }
  return false;
}

export function readSecureLocalFile(
  filePath: string,
  label: string,
): { text: string; stat: Stats } {
  if (!isNonEmptyString(filePath) || !isAbsolute(filePath)) {
    throw new Error(`${label} path must be an absolute path: ${JSON.stringify(filePath)}`);
  }
  const resolvedPath = resolve(filePath);
  const parentDir = dirname(resolvedPath);
  let parentStat: Stats;
  try {
    parentStat = lstatSync(parentDir);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot stat parent directory of ${label} at ${resolvedPath}: ${msg}`);
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`parent directory of ${label} at ${resolvedPath} must be a non-symlink directory`);
  }
  if ((parentStat.mode & 0o022) !== 0) {
    throw new Error(
      `parent directory of ${label} at ${resolvedPath} has unsafe permissions 0${(parentStat.mode & 0o777).toString(8)} (must not be group/world writable)`,
    );
  }
  if (typeof process.getuid === 'function' && parentStat.uid !== process.getuid() && parentStat.uid !== 0) {
    throw new Error(
      `parent directory of ${label} at ${resolvedPath} is owned by uid ${parentStat.uid} (expected ${process.getuid()})`,
    );
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(resolvedPath, openFlags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') {
        throw new Error(`${label} at ${resolvedPath} must be a regular file (symlinks are refused)`);
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`cannot open ${label} at ${resolvedPath}: ${msg}`);
    }

    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`${label} at ${resolvedPath} must be a regular file`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        `${label} at ${resolvedPath} has unsafe permissions 0${(stat.mode & 0o777).toString(8)} (expected 0600 or stricter)`,
      );
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error(
        `${label} at ${resolvedPath} is owned by uid ${stat.uid} (expected ${process.getuid()})`,
      );
    }
    const text = readFileSync(fd, 'utf8');
    return { text, stat };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

const MAX_SYMLINK_DEPTH = 40;

/**
 * Canonicalize `target` safely for containment checks, resolving both existing
 * paths and dangling symlinks (leaf or intermediate) without failing open.
 */
export function canonicalizePathForRootCheck(target: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`symlink loop while canonicalizing path '${target}'`);
  }
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    // Walk upward until an existing ancestor can be realpath-resolved, then
    // walk downward through the tail checking lstatSync for dangling symlinks.
    const tail: string[] = [];
    let current = resolved;
    let base: string | undefined;
    while (true) {
      const parent = dirname(current);
      if (parent === current) {
        base = resolved;
        break;
      }
      const segment = current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1));
      tail.unshift(segment);
      current = parent;
      try {
        base = realpathSync(current);
        break;
      } catch {
        // Keep walking up.
      }
    }

    let cursor = base ?? resolved;
    for (let i = 0; i < tail.length; i++) {
      const next = join(cursor, tail[i]!);
      let st: Stats | undefined;
      try {
        st = lstatSync(next);
      } catch {
        // Non-existent path component; join remaining tail lexically onto canonical cursor.
        return join(cursor, ...tail.slice(i));
      }
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(next);
        const expanded = isAbsolute(linkTarget) ? linkTarget : resolve(cursor, linkTarget);
        const rest = tail.slice(i + 1);
        return canonicalizePathForRootCheck(
          rest.length > 0 ? join(expanded, ...rest) : expanded,
          depth + 1,
        );
      }
      cursor = next;
    }
    return cursor;
  }
}

/**
 * True iff `workdir` resolves inside at least one configured allowedWorkdirRoot.
 * Compares canonicalized paths with a path-separator boundary so `/work` never
 * matches `/workshop`. Fails closed on symlink loops or canonicalization errors.
 */
export function isWorkdirWithinAllowedRoots(
  workdir: string,
  allowedWorkdirRoots: readonly string[],
): boolean {
  if (!isNonEmptyString(workdir) || !isAbsolute(workdir)) return false;
  if (allowedWorkdirRoots.length === 0) return false;
  let canonicalWorkdir: string;
  try {
    canonicalWorkdir = canonicalizePathForRootCheck(workdir);
  } catch {
    return false;
  }
  for (const root of allowedWorkdirRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalizePathForRootCheck(root);
    } catch {
      continue;
    }
    if (canonicalWorkdir === canonicalRoot) return true;
    const prefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
    if (canonicalWorkdir.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Load and filter OpenSSH `allowed_signers` material from `policy.approvedSigners`.
 * Fails closed when the source file is unreadable, has parse errors, or filters
 * down to zero signing keys.
 */
export function resolveApprovedSigners(
  policy: Pick<HostPolicy, 'approvedSigners'>,
  env: Record<string, string | undefined> = process.env,
): ResolvedApprovedSigners {
  const cfg = policy.approvedSigners;
  if (cfg === undefined) {
    throw new HostPolicyError(['approvedSigners is not configured']);
  }

  let sourcePath: string;
  if (cfg.allowedSignersPath !== undefined) {
    if (!isAbsolute(cfg.allowedSignersPath)) {
      throw new HostPolicyError([`approvedSigners.allowedSignersPath must be an absolute path: ${cfg.allowedSignersPath}`]);
    }
    sourcePath = cfg.allowedSignersPath;
  } else {
    try {
      sourcePath = join(owenloopConfigDir(env), 'allowed_signers');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new HostPolicyError([`approvedSigners: cannot locate config allowed_signers (${msg})`]);
    }
  }

  let rawText: string;
  try {
    rawText = readSecureLocalFile(sourcePath, 'approvedSigners file').text;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new HostPolicyError([`approvedSigners: unable to read ${sourcePath}: ${msg}`]);
  }

  const parsed = parseAllowedSigners(rawText);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0]!;
    throw new HostPolicyError([
      `approvedSigners: malformed allowed_signers at ${sourcePath}:${first.line}: ${first.message}`,
    ]);
  }
  if (parsed.entries.length === 0) {
    throw new HostPolicyError([`approvedSigners: no signer keys found in ${sourcePath}`]);
  }

  const lines = rawText.split(/\r?\n/);
  const wantedKeyIds = cfg.keyIds !== undefined ? new Set(cfg.keyIds) : undefined;
  const matchedLines: string[] = [];
  const matchedKeyIds = new Set<string>();

  for (const entry of parsed.entries) {
    const keyId = keyidFromBlob(entry.keyBlob);
    if (wantedKeyIds !== undefined && !wantedKeyIds.has(keyId)) continue;
    const rawLine = lines[entry.line - 1];
    if (rawLine !== undefined) {
      matchedLines.push(rawLine);
      matchedKeyIds.add(keyId);
    }
  }

  if (matchedLines.length === 0 || matchedKeyIds.size === 0) {
    throw new HostPolicyError([
      `approvedSigners: filtering ${sourcePath} yielded zero approved signer keys`,
    ]);
  }

  return Object.freeze({
    allowedSignersText: `${matchedLines.join('\n')}\n`,
    keyIds: Object.freeze([...matchedKeyIds].sort()),
  });
}

function deepFreezePolicy(policy: HostPolicy): HostPolicy {
  Object.freeze(policy.allowedWorkdirRoots);
  Object.freeze(policy.allowedCrews);
  if (policy.allowedScopes) Object.freeze(policy.allowedScopes);
  if (policy.allowedCapabilities) Object.freeze(policy.allowedCapabilities);
  if (policy.allowedHarnesses) {
    for (const rule of Object.values(policy.allowedHarnesses)) {
      if (Array.isArray(rule.models)) Object.freeze(rule.models);
      Object.freeze(rule);
    }
    Object.freeze(policy.allowedHarnesses);
  }
  if (policy.approvedSigners) {
    if (policy.approvedSigners.keyIds) Object.freeze(policy.approvedSigners.keyIds);
    Object.freeze(policy.approvedSigners);
  }
  if (policy.pinnedDigests) {
    for (const rule of Object.values(policy.pinnedDigests)) {
      if (Array.isArray(rule.steps)) Object.freeze(rule.steps);
      Object.freeze(rule);
    }
    Object.freeze(policy.pinnedDigests);
  }
  if (policy.localAllowedOperators) Object.freeze(policy.localAllowedOperators);
  Object.freeze(policy.approvedSignerKeyIds);
  return Object.freeze(policy);
}

/**
 * Load and validate `host-policy.json` fail-closed. Collects every violation
 * before throwing `HostPolicyError`.
 */
export function loadHostPolicy(
  policyPath: string,
  env: Record<string, string | undefined> = process.env,
): HostPolicy {
  if (!isNonEmptyString(policyPath) || !isAbsolute(policyPath)) {
    throw new HostPolicyError([`policy path must be an absolute path: ${JSON.stringify(policyPath)}`]);
  }

  let rawText: string;
  try {
    rawText = readSecureLocalFile(policyPath, 'host policy').text;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new HostPolicyError([`cannot read host policy at ${policyPath}: ${msg}`]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new HostPolicyError([`malformed JSON in host policy at ${policyPath}: ${msg}`]);
  }

  if (!isPlainObject(parsed)) {
    throw new HostPolicyError([`host policy at ${policyPath} must be a JSON object`]);
  }

  const violations: string[] = [];

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_POLICY_KEYS.has(key)) {
      violations.push(`unknown host policy key '${key}'`);
    }
  }

  // remoteControl: must be strictly true
  if (parsed['remoteControl'] !== true) {
    violations.push('remoteControl must be true');
  }

  // defPolicy: required and must equal 'enforce'
  if (parsed['defPolicy'] !== 'enforce') {
    violations.push(`defPolicy must be 'enforce' (got ${JSON.stringify(parsed['defPolicy'])})`);
  }

  // artifactPolicy: default 'enforce', any other value fails
  const rawArtifactPolicy = parsed['artifactPolicy'];
  if (rawArtifactPolicy !== undefined && rawArtifactPolicy !== 'enforce') {
    violations.push(`artifactPolicy must be 'enforce' (got ${JSON.stringify(rawArtifactPolicy)})`);
  }

  // allowCommandLane: default false; opt-in local-only boolean (never remotely toggleable)
  const rawAllowCommandLane = parsed['allowCommandLane'];
  let allowCommandLane = false;
  if (rawAllowCommandLane !== undefined) {
    if (typeof rawAllowCommandLane !== 'boolean') {
      violations.push('allowCommandLane must be a boolean');
    } else {
      allowCommandLane = rawAllowCommandLane;
    }
  }

  // permissionModeCeiling: default 'auto-safe'
  const rawCeiling = parsed['permissionModeCeiling'];
  let permissionModeCeiling: NeutralPermissionMode = 'auto-safe';
  if (rawCeiling !== undefined) {
    if (typeof rawCeiling === 'string' && isNeutralPermissionMode(rawCeiling)) {
      permissionModeCeiling = rawCeiling;
    } else {
      violations.push(
        `permissionModeCeiling must be one of ${NEUTRAL_PERMISSION_MODES.join(', ')} (got ${JSON.stringify(rawCeiling)})`,
      );
    }
  }

  // allowedWorkdirRoots: non-empty array of absolute paths
  const rawRoots = parsed['allowedWorkdirRoots'];
  const allowedWorkdirRoots: string[] = [];
  if (!Array.isArray(rawRoots) || rawRoots.length === 0) {
    violations.push('allowedWorkdirRoots must be a non-empty array of absolute paths');
  } else {
    for (const [idx, entry] of rawRoots.entries()) {
      if (!isNonEmptyString(entry) || !isAbsolute(entry)) {
        violations.push(`allowedWorkdirRoots[${idx}] must be an absolute path (got ${JSON.stringify(entry)})`);
      } else {
        const normalized = resolve(entry);
        if (!allowedWorkdirRoots.includes(normalized)) {
          allowedWorkdirRoots.push(normalized);
        }
      }
    }
  }

  // allowedCrews: non-empty array of non-empty strings
  const rawCrews = parsed['allowedCrews'];
  const allowedCrews: string[] = [];
  if (!Array.isArray(rawCrews) || rawCrews.length === 0) {
    violations.push('allowedCrews must be a non-empty array of crew names');
  } else {
    for (const [idx, entry] of rawCrews.entries()) {
      if (!isNonEmptyString(entry)) {
        violations.push(`allowedCrews[${idx}] must be a non-empty string`);
      } else if (!allowedCrews.includes(entry)) {
        allowedCrews.push(entry);
      }
    }
  }

  // allowedScopes: optional non-empty array of strict scope strings (sorted, deduped)
  let allowedScopes: string[] | undefined;
  const rawScopes = parsed['allowedScopes'];
  if (rawScopes !== undefined) {
    const checked = validateScopeList(rawScopes, 'allowedScopes');
    if (!checked.ok) {
      violations.push(...checked.errors);
    } else if (checked.scopes.length === 0) {
      violations.push('allowedScopes must be a non-empty array of scope names when provided');
    } else {
      allowedScopes = checked.scopes;
    }
  }

  // allowedCapabilities: optional array of capability patterns (empty array = deny all)
  let allowedCapabilities: string[] | undefined;
  const rawCaps = parsed['allowedCapabilities'];
  if (rawCaps !== undefined) {
    if (!Array.isArray(rawCaps)) {
      violations.push('allowedCapabilities must be an array of strings when provided');
    } else {
      allowedCapabilities = [];
      for (const [idx, entry] of rawCaps.entries()) {
        if (!isNonEmptyString(entry)) {
          violations.push(`allowedCapabilities[${idx}] must be a non-empty string`);
        } else {
          try {
            parseCapabilityPattern(entry);
            allowedCapabilities.push(entry);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            violations.push(`allowedCapabilities[${idx}]: ${msg}`);
          }
        }
      }
    }
  }

  // allowedHarnesses: optional map of harness -> { models: string[] | '*', maxEffort }
  let allowedHarnesses: Record<string, AllowedHarnessRule> | undefined;
  const rawHarnesses = parsed['allowedHarnesses'];
  if (rawHarnesses !== undefined) {
    if (!isPlainObject(rawHarnesses)) {
      violations.push('allowedHarnesses must be an object when provided');
    } else {
      allowedHarnesses = Object.create(null) as Record<string, AllowedHarnessRule>;
      for (const [harness, rawRule] of Object.entries(rawHarnesses)) {
        if (!isNonEmptyString(harness)) {
          violations.push('allowedHarnesses keys must be non-empty strings');
          continue;
        }
        if (!isPlainObject(rawRule)) {
          violations.push(`allowedHarnesses['${harness}'] must be an object`);
          continue;
        }
        for (const k of Object.keys(rawRule)) {
          if (!ALLOWED_HARNESS_RULE_KEYS.has(k)) {
            violations.push(`allowedHarnesses['${harness}'] has unknown key '${k}'`);
          }
        }
        const rawModels = rawRule['models'];
        let models: string[] | '*' | undefined;
        if (rawModels === '*') {
          models = '*';
        } else if (Array.isArray(rawModels)) {
          const validModels: string[] = [];
          let badModel = false;
          for (const [mIdx, m] of rawModels.entries()) {
            if (!isNonEmptyString(m)) {
              violations.push(`allowedHarnesses['${harness}'].models[${mIdx}] must be a non-empty string`);
              badModel = true;
            } else {
              validModels.push(m);
            }
          }
          if (!badModel) models = validModels;
        } else {
          violations.push(`allowedHarnesses['${harness}'].models must be '*' or an array of model names`);
        }

        const rawMaxEffort = rawRule['maxEffort'];
        let maxEffort: Effort | undefined;
        if (typeof rawMaxEffort === 'string' && effortRank(rawMaxEffort) !== undefined) {
          maxEffort = rawMaxEffort as Effort;
        } else {
          violations.push(
            `allowedHarnesses['${harness}'].maxEffort must be one of ${EFFORT_LADDER.join(', ')} (got ${JSON.stringify(rawMaxEffort)})`,
          );
        }

        if (models !== undefined && maxEffort !== undefined) {
          allowedHarnesses[harness] = { models, maxEffort };
        }
      }
    }
  }

  // maxConcurrentAgents: optional positive int
  let maxConcurrentAgents: number | undefined;
  const rawMaxAgents = parsed['maxConcurrentAgents'];
  if (rawMaxAgents !== undefined) {
    if (!isPositiveInt(rawMaxAgents)) {
      violations.push('maxConcurrentAgents must be a positive integer');
    } else {
      maxConcurrentAgents = rawMaxAgents;
    }
  }

  // dispatchCap: optional positive int
  let dispatchCap: number | undefined;
  const rawDispatchCap = parsed['dispatchCap'];
  if (rawDispatchCap !== undefined) {
    if (!isPositiveInt(rawDispatchCap)) {
      violations.push('dispatchCap must be a positive integer');
    } else {
      dispatchCap = rawDispatchCap;
    }
  }

  // approvedSigners: optional { allowedSignersPath?, keyIds? }
  let approvedSigners: ApprovedSignersConfig | undefined;
  const rawSigners = parsed['approvedSigners'];
  if (rawSigners !== undefined) {
    if (!isPlainObject(rawSigners)) {
      violations.push('approvedSigners must be an object when provided');
    } else {
      for (const k of Object.keys(rawSigners)) {
        if (!ALLOWED_SIGNERS_KEYS.has(k)) {
          violations.push(`approvedSigners has unknown key '${k}'`);
        }
      }
      let allowedSignersPath: string | undefined;
      if (rawSigners['allowedSignersPath'] !== undefined) {
        if (!isNonEmptyString(rawSigners['allowedSignersPath']) || !isAbsolute(rawSigners['allowedSignersPath'])) {
          violations.push('approvedSigners.allowedSignersPath must be an absolute path');
        } else {
          allowedSignersPath = resolve(rawSigners['allowedSignersPath']);
        }
      }
      let keyIds: string[] | undefined;
      if (rawSigners['keyIds'] !== undefined) {
        if (!Array.isArray(rawSigners['keyIds']) || rawSigners['keyIds'].length === 0) {
          violations.push('approvedSigners.keyIds must be a non-empty array of key IDs');
        } else {
          keyIds = [];
          for (const [idx, id] of rawSigners['keyIds'].entries()) {
            if (!isNonEmptyString(id)) {
              violations.push(`approvedSigners.keyIds[${idx}] must be a non-empty string`);
            } else {
              keyIds.push(id);
            }
          }
        }
      }
      if (allowedSignersPath === undefined && keyIds === undefined) {
        violations.push('approvedSigners must specify allowedSignersPath, keyIds, or both');
      } else {
        approvedSigners = {
          ...(allowedSignersPath !== undefined ? { allowedSignersPath } : {}),
          ...(keyIds !== undefined ? { keyIds } : {}),
        };
      }
    }
  }

  // pinnedDigests: optional { [64-hex]: { steps: '*' | string[] } }
  let pinnedDigests: Record<string, PinnedDigestRule> | undefined;
  const rawPinned = parsed['pinnedDigests'];
  if (rawPinned !== undefined) {
    if (!isPlainObject(rawPinned)) {
      violations.push('pinnedDigests must be an object when provided');
    } else {
      pinnedDigests = Object.create(null) as Record<string, PinnedDigestRule>;
      for (const [digest, rawRule] of Object.entries(rawPinned)) {
        if (!DIGEST_RE.test(digest)) {
          violations.push(`pinnedDigests key '${digest}' must be a 64-character lowercase hex sha256 digest`);
          continue;
        }
        if (!isPlainObject(rawRule)) {
          violations.push(`pinnedDigests['${digest}'] must be an object with a 'steps' field`);
          continue;
        }
        for (const k of Object.keys(rawRule)) {
          if (!ALLOWED_PINNED_DIGEST_KEYS.has(k)) {
            violations.push(`pinnedDigests['${digest}'] has unknown key '${k}'`);
          }
        }
        const rawSteps = rawRule['steps'];
        if (rawSteps === '*') {
          pinnedDigests[digest] = { steps: '*' };
        } else if (Array.isArray(rawSteps)) {
          const validSteps: string[] = [];
          let bad = false;
          for (const [sIdx, s] of rawSteps.entries()) {
            if (!isNonEmptyString(s)) {
              violations.push(`pinnedDigests['${digest}'].steps[${sIdx}] must be a non-empty string`);
              bad = true;
            } else if (!validSteps.includes(s)) {
              validSteps.push(s);
            }
          }
          if (!bad) {
            pinnedDigests[digest] = { steps: validSteps };
          }
        } else {
          violations.push(`pinnedDigests['${digest}'].steps must be '*' or an array of step names`);
        }
      }
    }
  }

  // Resolve approvedSigners material now so unreadable/empty signer sets fail startup.
  let resolvedSigners: ResolvedApprovedSigners | undefined;
  if (approvedSigners !== undefined) {
    try {
      resolvedSigners = resolveApprovedSigners({ approvedSigners }, env);
    } catch (error) {
      if (error instanceof HostPolicyError) {
        violations.push(...error.violations);
      } else {
        violations.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  const hasSigners = resolvedSigners !== undefined;
  const hasSignersConfigured = approvedSigners !== undefined;
  const hasPins = pinnedDigests !== undefined && Object.keys(pinnedDigests).length > 0;

  // defApprovalMode: default based on configured material, fail closed on mismatch
  const rawMode = parsed['defApprovalMode'];
  let defApprovalMode: HostDefApprovalMode | undefined;
  if (rawMode !== undefined) {
    if (typeof rawMode === 'string' && DEF_APPROVAL_MODES.has(rawMode as HostDefApprovalMode)) {
      defApprovalMode = rawMode as HostDefApprovalMode;
    } else {
      violations.push(`defApprovalMode must be 'signers', 'pinned', or 'signers+pinned' (got ${JSON.stringify(rawMode)})`);
    }
  } else if (hasSignersConfigured && hasPins) {
    defApprovalMode = 'signers+pinned';
  } else if (hasPins) {
    defApprovalMode = 'pinned';
  } else if (hasSignersConfigured) {
    defApprovalMode = 'signers';
  } else {
    violations.push('host policy must configure approvedSigners, pinnedDigests, or both');
  }

  if (defApprovalMode === 'signers' && !hasSignersConfigured) {
    violations.push("defApprovalMode 'signers' requires approvedSigners");
  } else if (defApprovalMode === 'pinned' && !hasPins) {
    violations.push("defApprovalMode 'pinned' requires non-empty pinnedDigests");
  } else if (defApprovalMode === 'signers+pinned') {
    if (!hasSignersConfigured) violations.push("defApprovalMode 'signers+pinned' requires approvedSigners");
    if (!hasPins) violations.push("defApprovalMode 'signers+pinned' requires non-empty pinnedDigests");
  }

  // allowHubAutoFetch: default false; true requires resolved approvedSigners
  const rawAutoFetch = parsed['allowHubAutoFetch'];
  let allowHubAutoFetch = false;
  if (rawAutoFetch !== undefined) {
    if (typeof rawAutoFetch !== 'boolean') {
      violations.push('allowHubAutoFetch must be a boolean');
    } else {
      allowHubAutoFetch = rawAutoFetch;
    }
  }
  if (allowHubAutoFetch && !hasSigners) {
    violations.push('allowHubAutoFetch=true requires resolvable approvedSigners');
  }

  // localAllowedOperators: optional string[]
  let localAllowedOperators: string[] | undefined;
  const rawOperators = parsed['localAllowedOperators'];
  if (rawOperators !== undefined) {
    if (!Array.isArray(rawOperators)) {
      violations.push('localAllowedOperators must be an array of operator IDs when provided');
    } else {
      localAllowedOperators = [];
      for (const [idx, op] of rawOperators.entries()) {
        if (!isNonEmptyString(op)) {
          violations.push(`localAllowedOperators[${idx}] must be a non-empty string`);
        } else if (!localAllowedOperators.includes(op)) {
          localAllowedOperators.push(op);
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new HostPolicyError(violations);
  }

  const resolvedMaxConcurrentAgents = maxConcurrentAgents ?? DEFAULT_HOST_MAX_CONCURRENT_AGENTS;
  const resolvedDispatchCap = dispatchCap ?? Math.max(DEFAULT_HOST_DISPATCH_CAP, resolvedMaxConcurrentAgents);

  const result: HostPolicy = {
    remoteControl: true,
    defPolicy: 'enforce',
    artifactPolicy: 'enforce',
    allowCommandLane,
    permissionModeCeiling,
    allowedWorkdirRoots,
    allowedCrews,
    ...(allowedScopes !== undefined ? { allowedScopes } : {}),
    ...(allowedCapabilities !== undefined ? { allowedCapabilities } : {}),
    ...(allowedHarnesses !== undefined ? { allowedHarnesses } : {}),
    maxConcurrentAgents: resolvedMaxConcurrentAgents,
    dispatchCap: resolvedDispatchCap,
    ...(approvedSigners !== undefined ? { approvedSigners } : {}),
    ...(pinnedDigests !== undefined ? { pinnedDigests } : {}),
    defApprovalMode: defApprovalMode!,
    allowHubAutoFetch,
    ...(localAllowedOperators !== undefined ? { localAllowedOperators } : {}),
    ...(resolvedSigners !== undefined ? { allowedSignersText: resolvedSigners.allowedSignersText } : {}),
    approvedSignerKeyIds: resolvedSigners !== undefined ? resolvedSigners.keyIds : [],
  };

  return deepFreezePolicy(result);
}

/**
 * Atomically write a host policy JSON document with mode `0600` via a sibling
 * temp file and `rename(2)`.
 */
export function writeHostPolicyAtomic(
  policyPath: string,
  policy: Record<string, unknown> | HostPolicyTemplate,
): void {
  if (!isNonEmptyString(policyPath) || !isAbsolute(policyPath)) {
    throw new HostPolicyError([`policy path must be an absolute path: ${JSON.stringify(policyPath)}`]);
  }
  const dir = dirname(policyPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.host-policy.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const payload = `${JSON.stringify(policy, null, 2)}\n`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, policyPath);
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
 * Initialize a strict-default `host-policy.json` template with mode `0600`.
 * Refuses to overwrite an existing file.
 */
export function initHostPolicy(policyPath: string): HostPolicyTemplate {
  if (!isNonEmptyString(policyPath) || !isAbsolute(policyPath)) {
    throw new HostPolicyError([`policy path must be an absolute path: ${JSON.stringify(policyPath)}`]);
  }
  if (existsSync(policyPath)) {
    throw new Error(`host policy already exists at ${policyPath}; refusing to overwrite`);
  }
  try {
    lstatSync(policyPath);
    throw new Error(`host policy already exists at ${policyPath}; refusing to overwrite`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  const template: HostPolicyTemplate = {
    remoteControl: false,
    defPolicy: 'enforce',
    artifactPolicy: 'enforce',
    allowCommandLane: false,
    permissionModeCeiling: 'auto-safe',
    allowedWorkdirRoots: [],
    allowedCrews: [],
    allowHubAutoFetch: false,
    pinnedDigests: {},
  };
  writeHostPolicyAtomic(policyPath, template);
  return template;
}

function readRawPolicyObjectForEdit(policyPath: string): Record<string, unknown> {
  if (!isNonEmptyString(policyPath) || !isAbsolute(policyPath)) {
    throw new HostPolicyError([`policy path must be an absolute path: ${JSON.stringify(policyPath)}`]);
  }
  let rawText: string;
  try {
    rawText = readSecureLocalFile(policyPath, 'host policy').text;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read host policy at ${policyPath}: ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`malformed JSON in host policy at ${policyPath}: ${msg}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`host policy at ${policyPath} must be a JSON object`);
  }
  return parsed;
}

/**
 * Approve (pin) a workflow definition digest and its allowed steps in `host-policy.json`.
 * If the digest is already pinned, steps are merged deterministically (sorted, deduped;
 * `'*'` dominates specific step lists). Written atomically with mode `0600`.
 */
export function approveDigest(
  policyPath: string,
  digest: string,
  steps: '*' | readonly string[] = '*',
): PinnedDigestRule {
  if (!DIGEST_RE.test(digest)) {
    throw new Error(`invalid workflow digest '${digest}': expected 64 lowercase hex characters`);
  }
  let normalizedNew: '*' | string[];
  if (steps === '*') {
    normalizedNew = '*';
  } else {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error('steps must be "*" or a non-empty list of step names');
    }
    const cleaned: string[] = [];
    for (const s of steps) {
      if (!isNonEmptyString(s)) {
        throw new Error(`invalid step name ${JSON.stringify(s)}`);
      }
      if (!cleaned.includes(s)) cleaned.push(s);
    }
    cleaned.sort();
    normalizedNew = cleaned;
  }

  const raw = readRawPolicyObjectForEdit(policyPath);
  const existingPinned = raw['pinnedDigests'];
  if (existingPinned !== undefined && !isPlainObject(existingPinned)) {
    throw new Error(`host policy at ${policyPath}: pinnedDigests must be an object`);
  }
  const pinned: Record<string, { steps: '*' | string[] }> = {
    ...((existingPinned as Record<string, { steps: '*' | string[] }> | undefined) ?? {}),
  };

  let mergedSteps: '*' | string[] = normalizedNew;
  const prior = Object.prototype.hasOwnProperty.call(pinned, digest) ? pinned[digest] : undefined;
  if (prior !== undefined && isPlainObject(prior)) {
    const priorSteps = prior['steps'];
    if (priorSteps === '*' || normalizedNew === '*') {
      mergedSteps = '*';
    } else if (Array.isArray(priorSteps)) {
      const union = new Set<string>([
        ...priorSteps.filter((s): s is string => isNonEmptyString(s)),
        ...normalizedNew,
      ]);
      mergedSteps = [...union].sort();
    }
  }

  pinned[digest] = { steps: mergedSteps };
  const updated: Record<string, unknown> = { ...raw, pinnedDigests: pinned };
  writeHostPolicyAtomic(policyPath, updated);
  return { steps: mergedSteps };
}

/**
 * Revoke (unpin) a workflow definition digest from `host-policy.json`.
 * Throws without rewriting the file if the digest is not currently pinned.
 */
export function revokeDigest(policyPath: string, digest: string): void {
  if (!DIGEST_RE.test(digest)) {
    throw new Error(`invalid workflow digest '${digest}': expected 64 lowercase hex characters`);
  }
  const raw = readRawPolicyObjectForEdit(policyPath);
  const existingPinned = raw['pinnedDigests'];
  if (!isPlainObject(existingPinned) || !Object.prototype.hasOwnProperty.call(existingPinned, digest)) {
    throw new Error(`digest '${digest}' is not pinned in ${policyPath}`);
  }
  const pinned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existingPinned)) {
    if (k !== digest) pinned[k] = v;
  }
  const updated: Record<string, unknown> = { ...raw, pinnedDigests: pinned };
  writeHostPolicyAtomic(policyPath, updated);
}

/**
 * Project the frozen HostPolicy into the safe Hub envelope representation.
 * Never exposes local workdir root paths or raw signer key material.
 */
export function hostEnvelopePolicy(
  policy: HostPolicy,
  installedHarnesses: readonly string[],
): HostEnvelopePolicy {
  let allowedHarnesses: Record<string, HostEnvelopeHarnessRule> | undefined;
  if (policy.allowedHarnesses !== undefined) {
    allowedHarnesses = {};
    for (const [harness, rule] of Object.entries(policy.allowedHarnesses)) {
      allowedHarnesses[harness] = {
        models: rule.models === '*' ? '*' : [...rule.models],
        maxEffort: rule.maxEffort,
      };
    }
  }
  const pinnedDefDigests = policy.pinnedDigests !== undefined ? Object.keys(policy.pinnedDigests).sort() : [];
  return {
    remoteControl: policy.remoteControl,
    allowedCrews: [...policy.allowedCrews],
    ...(policy.allowedScopes !== undefined ? { allowedScopes: [...policy.allowedScopes] } : {}),
    ...(policy.allowedCapabilities !== undefined ? { allowedCapabilities: [...policy.allowedCapabilities] } : {}),
    ...(allowedHarnesses !== undefined ? { allowedHarnesses } : {}),
    installedHarnesses: [...installedHarnesses],
    ...(policy.maxConcurrentAgents !== undefined ? { maxConcurrentAgents: policy.maxConcurrentAgents } : {}),
    ...(policy.dispatchCap !== undefined ? { dispatchCap: policy.dispatchCap } : {}),
    allowCommandLane: policy.allowCommandLane,
    defPolicy: policy.defPolicy,
    artifactPolicy: policy.artifactPolicy,
    permissionModeCeiling: policy.permissionModeCeiling,
    allowedWorkdirRootsConfigured: policy.allowedWorkdirRoots.length > 0,
    defApprovalMode: policy.defApprovalMode,
    approvedSignerKeyIds: [...policy.approvedSignerKeyIds],
    pinnedDefDigests,
    allowHubAutoFetch: policy.allowHubAutoFetch,
    ...(policy.localAllowedOperators !== undefined
      ? { localAllowedOperators: [...policy.localAllowedOperators] }
      : {}),
  };
}
