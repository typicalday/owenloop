/**
 * Subordinate Host local resource-binding loader and fail-closed preflight
 * under frozen `HostPolicy` security ceilings.
 *
 * Stored in `<configDir>/host-resource-bindings.json` (mode `0600`) rather than
 * widening `host-policy.json`'s closed 17-key ceiling. Local resource paths are
 * resolved strictly inside `HostPolicy.allowedWorkdirRoots` with intra-root
 * symlink refusal and are never emitted into portable artifacts. Remote
 * resources remain opaque references without local path expansion.
 */
import { lstatSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { owenloopConfigDir } from '../../../../src/config-dir.ts';
import {
  K03_IDENTIFIER_RE,
  OperationsK03Error,
  assertSafeK03RelPath,
  compareUtf16,
  isOpsLocalResourceKind,
  isOpsResourceKind,
} from '../../../../src/operations-k03.ts';
import type {
  HostResourceBindingEntry,
  HostResourceBindingsV1,
  K03HostRequirements,
  K03ResourceRequirement,
  OpsLocalResourceKind,
  OpsResourceKind,
} from '../../../../src/operations-k03.ts';
import {
  canonicalizePathForRootCheck,
  isCapabilityAllowedByPolicy,
  isWorkdirWithinAllowedRoots,
  readSecureLocalFile,
} from './policy.ts';
import type { HostPolicy } from './policy.ts';

export const HOST_RESOURCE_BINDINGS_FILENAME = 'host-resource-bindings.json';

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(['version', 'bindings']);
const LOCAL_ENTRY_KEYS: ReadonlySet<string> = new Set(['kind', 'resourceKind', 'localPath']);
const REMOTE_ENTRY_KEYS: ReadonlySet<string> = new Set(['kind', 'resourceKind', 'ref']);

export interface ResolvedLocalResourceBinding {
  readonly kind: 'local';
  readonly resourceId: string;
  readonly resourceKind: OpsLocalResourceKind;
  readonly canonicalLocalPath: string;
}

export interface ResolvedRemoteResourceBinding {
  readonly kind: 'remote';
  readonly resourceId: string;
  readonly resourceKind: OpsResourceKind;
  readonly ref: string;
}

export type ResolvedHostResourceBinding =
  | ResolvedLocalResourceBinding
  | ResolvedRemoteResourceBinding;

export interface HostPreflightResult {
  readonly ok: true;
  readonly resolvedBindings: readonly ResolvedHostResourceBinding[];
}

export interface PortableHostPreflightSummary {
  readonly ok: true;
  readonly localBindingCount: number;
  readonly remoteBindingCount: number;
  readonly resourceIds: readonly string[];
}

export function defaultHostResourceBindingsPath(
  env: Record<string, string | undefined> = process.env,
): string {
  return join(owenloopConfigDir(env), HOST_RESOURCE_BINDINGS_FILENAME);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if ('toJSON' in value) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) return false;
  for (const prop of Object.getOwnPropertyNames(value)) {
    if (PROTOTYPE_KEYS.has(prop)) return false;
  }
  return true;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(obj)) {
    if (PROTOTYPE_KEYS.has(key) || !allowed.has(key)) {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: unknown or forbidden key '${key}'`);
    }
  }
}

export function parseHostResourceBindings(raw: unknown): HostResourceBindingsV1 {
  if (!isPlainRecord(raw)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'host resource bindings must be a plain JSON object',
    );
  }
  assertAllowedKeys(raw, TOP_LEVEL_KEYS, 'host-resource-bindings');

  if (raw['version'] !== 1) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'host resource bindings version must equal 1',
    );
  }

  const rawBindings = raw['bindings'];
  if (!isPlainRecord(rawBindings)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'host resource bindings.bindings must be a plain object',
    );
  }

  const normalized: Record<string, HostResourceBindingEntry> = Object.create(null) as Record<
    string,
    HostResourceBindingEntry
  >;
  const sortedIds = Object.keys(rawBindings).sort(compareUtf16);

  for (const resourceId of sortedIds) {
    if (PROTOTYPE_KEYS.has(resourceId) || !K03_IDENTIFIER_RE.test(resourceId)) {
      throw new OperationsK03Error(
        'SCHEMA_MISMATCH',
        `invalid resourceId '${resourceId}' in host resource bindings`,
      );
    }
    const entry = rawBindings[resourceId];
    if (!isPlainRecord(entry)) {
      throw new OperationsK03Error(
        'SCHEMA_MISMATCH',
        `binding '${resourceId}' must be a plain object`,
      );
    }
    const kind = entry['kind'];
    if (kind === 'local') {
      assertAllowedKeys(entry, LOCAL_ENTRY_KEYS, `bindings.${resourceId}`);
      const resourceKind = entry['resourceKind'];
      if (!isOpsLocalResourceKind(resourceKind)) {
        throw new OperationsK03Error(
          'UNSUPPORTED_BINDING',
          `local binding '${resourceId}' declares unsupported local resourceKind '${String(resourceKind)}'`,
        );
      }
      const localPath = entry['localPath'];
      if (
        typeof localPath !== 'string' ||
        localPath.trim().length === 0 ||
        localPath.includes('\0') ||
        !isAbsolute(localPath)
      ) {
        throw new OperationsK03Error(
          'DENIED_LOCAL_PATH',
          `local binding '${resourceId}' must declare a non-empty absolute localPath`,
        );
      }
      normalized[resourceId] = Object.freeze({
        kind: 'local',
        resourceKind,
        localPath,
      });
    } else if (kind === 'remote') {
      assertAllowedKeys(entry, REMOTE_ENTRY_KEYS, `bindings.${resourceId}`);
      const resourceKind = entry['resourceKind'];
      if (!isOpsResourceKind(resourceKind)) {
        throw new OperationsK03Error(
          'UNSUPPORTED_BINDING',
          `remote binding '${resourceId}' declares invalid resourceKind '${String(resourceKind)}'`,
        );
      }
      const ref = entry['ref'];
      if (typeof ref !== 'string' || ref.trim().length === 0 || ref.includes('\0')) {
        throw new OperationsK03Error(
          'SCHEMA_MISMATCH',
          `remote binding '${resourceId}' must declare a non-empty opaque ref string`,
        );
      }
      normalized[resourceId] = Object.freeze({
        kind: 'remote',
        resourceKind,
        ref,
      });
    } else {
      throw new OperationsK03Error(
        'UNSUPPORTED_BINDING',
        `binding '${resourceId}' has unsupported kind '${String(kind)}' (expected 'local' or 'remote')`,
      );
    }
  }

  return Object.freeze({
    version: 1,
    bindings: Object.freeze(normalized),
  });
}

export function loadHostResourceBindings(filePath: string): HostResourceBindingsV1 {
  let rawText: string;
  try {
    rawText = readSecureLocalFile(filePath, 'host resource bindings').text;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      `refusing host resource bindings file: ${detail}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'malformed JSON in host resource bindings file',
    );
  }

  return parseHostResourceBindings(parsed);
}

function hasParentTraversalSegment(pathValue: string): boolean {
  for (const segment of pathValue.split(/[\\/]/)) {
    if (segment === '..') return true;
  }
  return false;
}

function matchAnchorRelativeTail(resolvedTarget: string, anchor: string): string | undefined {
  if (resolvedTarget === anchor) return '';
  const prefix = anchor.endsWith(sep) ? anchor : `${anchor}${sep}`;
  if (resolvedTarget.startsWith(prefix)) {
    return relative(anchor, resolvedTarget);
  }
  return undefined;
}

function rootAliasCandidates(root: string, canonicalRoot: string): readonly string[] {
  const resolvedRoot = resolve(root);
  const candidates = new Set<string>([canonicalRoot, resolvedRoot]);
  if (canonicalRoot.startsWith('/private/var/')) {
    candidates.add(canonicalRoot.slice('/private'.length));
  } else if (canonicalRoot.startsWith('/private/tmp/')) {
    candidates.add(canonicalRoot.slice('/private'.length));
  }
  return [...candidates];
}

function containsCanonicalPath(canonicalRoot: string, canonicalTarget: string): boolean {
  if (canonicalTarget === canonicalRoot) return true;
  const prefix = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  return canonicalTarget.startsWith(prefix);
}

/**
 * Resolve a Host local resource path under `policy.allowedWorkdirRoots` with
 * fail-closed canonical root containment AND zero intra-root symlinks.
 */
export function resolveLocalResourcePath(localPath: string, policy: HostPolicy): string {
  if (
    typeof localPath !== 'string' ||
    localPath.trim().length === 0 ||
    localPath.includes('\0') ||
    !isAbsolute(localPath)
  ) {
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      'local resource binding path must be a non-empty absolute path',
    );
  }
  if (hasParentTraversalSegment(localPath)) {
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      'local resource binding path must not contain parent traversal segments',
    );
  }
  if (policy.allowedWorkdirRoots.length === 0) {
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      'Host policy defines no allowedWorkdirRoots ceiling for local resources',
    );
  }
  if (!isWorkdirWithinAllowedRoots(localPath, policy.allowedWorkdirRoots)) {
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      'local resource path is outside Host policy allowedWorkdirRoots ceiling',
    );
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = canonicalizePathForRootCheck(localPath);
  } catch {
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      'failed to canonicalize local resource path under Host policy ceiling',
    );
  }

  const resolvedTarget = resolve(localPath);
  let matchedCanonicalRoot: string | undefined;
  let relTail: string | undefined;

  for (const root of policy.allowedWorkdirRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalizePathForRootCheck(root);
    } catch {
      continue;
    }
    if (!containsCanonicalPath(canonicalRoot, canonicalTarget)) {
      continue;
    }
    for (const anchor of rootAliasCandidates(root, canonicalRoot)) {
      const tail = matchAnchorRelativeTail(resolvedTarget, anchor);
      if (tail !== undefined) {
        matchedCanonicalRoot = canonicalRoot;
        relTail = tail;
        break;
      }
    }
    if (matchedCanonicalRoot !== undefined) break;
  }

  if (matchedCanonicalRoot === undefined || relTail === undefined) {
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      'local resource path traverses outside or through a symlink above allowedWorkdirRoots',
    );
  }

  const segments = relTail.length === 0 ? [] : relTail.split(sep);
  let cursor = matchedCanonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment === '' || segment === '.' || segment === '..') {
      throw new OperationsK03Error(
        'DENIED_LOCAL_PATH',
        'invalid relative segment while walking local resource path',
      );
    }
    cursor = join(cursor, segment);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (st === undefined) {
      // Non-existent suffix beneath the canonical root: remaining segments
      // cannot be symlinks, so continue assembling the canonical path.
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new OperationsK03Error(
        'DENIED_LOCAL_PATH',
        'refusing symbolic link component inside Host allowedWorkdirRoots',
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new OperationsK03Error(
        'DENIED_LOCAL_PATH',
        'non-directory path component inside Host allowedWorkdirRoots',
      );
    }
  }

  if (cursor !== canonicalTarget || !containsCanonicalPath(matchedCanonicalRoot, cursor)) {
    throw new OperationsK03Error(
      'DENIED_LOCAL_PATH',
      'local resource path did not resolve cleanly without symlinks inside allowedWorkdirRoots',
    );
  }

  return cursor;
}

export function resolveHostResourceBinding(
  resource: K03ResourceRequirement,
  bindings: HostResourceBindingsV1,
  policy: HostPolicy,
): ResolvedHostResourceBinding {
  if (!K03_IDENTIFIER_RE.test(resource.id) || PROTOTYPE_KEYS.has(resource.id)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `invalid resource identifier '${resource.id}'`,
    );
  }
  if (!Object.prototype.hasOwnProperty.call(bindings.bindings, resource.id)) {
    throw new OperationsK03Error(
      'UNSUPPORTED_BINDING',
      `no Host resource binding configured for resource '${resource.id}'`,
    );
  }
  const entry = bindings.bindings[resource.id]!;
  if (entry.resourceKind !== resource.kind) {
    throw new OperationsK03Error(
      'UNSUPPORTED_BINDING',
      `resource '${resource.id}' requires kind '${resource.kind}' but Host binding declares '${entry.resourceKind}'`,
    );
  }
  if (resource.locality !== undefined && entry.kind !== resource.locality) {
    throw new OperationsK03Error(
      'UNSUPPORTED_BINDING',
      `resource '${resource.id}' requires '${resource.locality}' locality but Host binding is '${entry.kind}'`,
    );
  }

  if (entry.kind === 'remote') {
    return Object.freeze({
      kind: 'remote',
      resourceId: resource.id,
      resourceKind: entry.resourceKind,
      ref: entry.ref,
    });
  }

  if (!isOpsLocalResourceKind(entry.resourceKind)) {
    throw new OperationsK03Error(
      'UNSUPPORTED_BINDING',
      `local resource '${resource.id}' has unsupported kind '${String(entry.resourceKind)}'`,
    );
  }

  const baseLocalPath = resolveLocalResourcePath(entry.localPath, policy);
  let canonicalLocalPath = baseLocalPath;
  if (resource.relPath !== undefined) {
    assertSafeK03RelPath(resource.relPath, `resource.${resource.id}.relPath`);
    canonicalLocalPath = resolveLocalResourcePath(join(baseLocalPath, resource.relPath), policy);
  }

  return Object.freeze({
    kind: 'local',
    resourceId: resource.id,
    resourceKind: entry.resourceKind,
    canonicalLocalPath,
  });
}

export function preflightHostOperation(
  requirements: K03HostRequirements,
  bindings: HostResourceBindingsV1,
  policy: HostPolicy,
): HostPreflightResult {
  if (requirements.requireCommandLane === true && !policy.allowCommandLane) {
    throw new OperationsK03Error(
      'INCOMPATIBLE_HOST',
      'Host policy disallows command lane required by operation',
    );
  }

  for (const capability of requirements.capabilities ?? []) {
    if (!isCapabilityAllowedByPolicy(capability, policy.allowedCapabilities)) {
      throw new OperationsK03Error(
        'INCOMPATIBLE_HOST',
        `Host policy does not allow required capability '${capability}'`,
      );
    }
  }

  for (const crew of requirements.crews ?? []) {
    if (!policy.allowedCrews.includes(crew)) {
      throw new OperationsK03Error(
        'INCOMPATIBLE_HOST',
        `Host policy does not allow required crew '${crew}'`,
      );
    }
  }

  if (policy.allowedScopes !== undefined) {
    for (const scope of requirements.scopes ?? []) {
      if (!policy.allowedScopes.includes(scope)) {
        throw new OperationsK03Error(
          'INCOMPATIBLE_HOST',
          `Host policy does not allow required scope '${scope}'`,
        );
      }
    }
  }

  const resolvedBindings: ResolvedHostResourceBinding[] = [];
  for (const resource of requirements.resources ?? []) {
    resolvedBindings.push(resolveHostResourceBinding(resource, bindings, policy));
  }

  return Object.freeze({
    ok: true,
    resolvedBindings: Object.freeze(resolvedBindings),
  });
}

export function summarizeHostPreflightPortable(
  result: HostPreflightResult,
): PortableHostPreflightSummary {
  let localBindingCount = 0;
  let remoteBindingCount = 0;
  const resourceIds: string[] = [];
  for (const binding of result.resolvedBindings) {
    resourceIds.push(binding.resourceId);
    if (binding.kind === 'local') localBindingCount += 1;
    else remoteBindingCount += 1;
  }
  resourceIds.sort(compareUtf16);
  return Object.freeze({
    ok: true,
    localBindingCount,
    remoteBindingCount,
    resourceIds: Object.freeze(resourceIds),
  });
}
