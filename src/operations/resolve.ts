import { createHash } from 'node:crypto';
import { isCanonicalSemver } from '../bundle/runtime.ts';
import { canonicalValueBytes, valueDigestHex } from '../crypto/canonical.ts';
import { summarizeIssues, validateValue } from '../schema.ts';
import { compareStoreText, DIGEST_RE } from '../store/types.ts';
import type { JsonSchema } from '../types.ts';
import {
  assertNoPathPrefixCollisions,
  assertPortableOutput,
  assertPortableValue,
  assertSafeOperationsRelPath,
} from './portable.ts';
import {
  OPERATION_V1_SCHEMA,
  OPERATIONS_LOCK_V1_SCHEMA,
  OPERATIONS_SNAPSHOT_V1_SCHEMA,
} from './schemas/index.ts';
import {
  OPERATIONS_API_VERSION,
  OPERATIONS_IDENTIFIER_RE,
  OperationsError,
  PACKAGE_NAME_RE,
  PROJECT_KEY_RE,
} from './types.ts';
import type {
  Binding,
  FieldProvenanceEntry,
  LockedPackageV1,
  OperationDescriptorV1,
  OperationsLockV1,
  OperationsSnapshotV1,
  OrganizationLimits,
  PackageDescriptorV1,
  PackageExportV1,
  PackageName,
  PortableScalar,
  ResolvedPackageV1,
  ResolvedProjectV1,
  ResolveOperationsOptions,
  ResolveOperationsResult,
  Resource,
  RoutingScope,
} from './types.ts';
import { parseStrictOperationsYaml } from './yaml.ts';

const LIMIT_KEYS = [
  'maxConcurrency',
  'maxPackageDepth',
  'maxResourcesPerProject',
  'maxBindingsPerProject',
] as const;

type LimitKey = (typeof LIMIT_KEYS)[number];

const PACKAGE_DESCRIPTOR_ALLOWED_KEYS = new Set(['apiVersion', 'name', 'version', 'exports', 'dependsOn']);
const PACKAGE_EXPORT_ALLOWED_KEYS = new Set(['kind', 'description', 'defaults']);
const SCALAR_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sortScalarRecord(record: Readonly<Record<string, PortableScalar>>): Record<string, PortableScalar> {
  const out: Record<string, PortableScalar> = {};
  for (const key of Object.keys(record).sort(compareStoreText)) {
    out[key] = record[key]!;
  }
  return out;
}

function compareFieldPath(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareStoreText(a[i]!, b[i]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

function validateSchemaOrThrow(schema: JsonSchema, value: unknown, sourceLabel: string): void {
  const check = validateValue(schema, value);
  if (check.valid) return;
  const hasUnknown = check.issues.some((issue) => issue.keyword === 'additionalProperties');
  throw new OperationsError(
    hasUnknown ? 'UNKNOWN_FIELD' : 'SCHEMA_ERROR',
    `${sourceLabel}: ${summarizeIssues(check.issues)}`,
    { source: sourceLabel },
  );
}

/**
 * Run targeted domain checks before closed JSON Schema validation so specific
 * refusal codes (path escape, version conflict, cross-project expansion) are
 * never masked behind generic `SCHEMA_ERROR`.
 */
function precheckRawOperationDescriptor(raw: unknown, entryRelPath: string): void {
  if (!isPlainRecord(raw)) return;

  if (isPlainRecord(raw.packages)) {
    for (const [pkgName, pkgDecl] of Object.entries(raw.packages)) {
      if (!isPlainRecord(pkgDecl)) continue;
      if (typeof pkgDecl.relPath === 'string') {
        assertSafeOperationsRelPath(pkgDecl.relPath, entryRelPath, ['packages', pkgName, 'relPath']);
      }
      if (typeof pkgDecl.version === 'string' && !isCanonicalSemver(pkgDecl.version)) {
        throw new OperationsError(
          'VERSION_CONFLICT',
          `${entryRelPath}: package '${pkgName}' version '${pkgDecl.version}' must be canonical SemVer`,
          { source: entryRelPath, fieldPath: ['packages', pkgName, 'version'] },
        );
      }
    }
  }

  if (isPlainRecord(raw.projects)) {
    for (const [projKey, projCfg] of Object.entries(raw.projects)) {
      if (!PROJECT_KEY_RE.test(projKey)) {
        throw new OperationsError(
          'CROSS_PROJECT_EXPANSION',
          `${entryRelPath}: project key '${projKey}' must be a lowercase ASCII slug without wildcards or path separators`,
          { source: entryRelPath, fieldPath: ['projects', projKey] },
        );
      }
      if (!isPlainRecord(projCfg)) continue;
      if (Array.isArray(projCfg.resources)) {
        for (let i = 0; i < projCfg.resources.length; i += 1) {
          const res = projCfg.resources[i];
          if (isPlainRecord(res) && typeof res.relPath === 'string') {
            assertSafeOperationsRelPath(res.relPath, entryRelPath, ['projects', projKey, 'resources', String(i), 'relPath']);
          }
        }
      }
      if (Array.isArray(projCfg.routingScopes)) {
        for (let i = 0; i < projCfg.routingScopes.length; i += 1) {
          const scope = projCfg.routingScopes[i];
          if (!isPlainRecord(scope)) continue;
          if ('isolation' in scope && scope.isolation !== 'project') {
            throw new OperationsError(
              'CROSS_PROJECT_EXPANSION',
              `${entryRelPath}: project '${projKey}' routingScope isolation must be 'project'`,
              { source: entryRelPath, fieldPath: ['projects', projKey, 'routingScopes', String(i), 'isolation'] },
            );
          }
          if (typeof scope.partition === 'string' && scope.partition.includes('*')) {
            throw new OperationsError(
              'CROSS_PROJECT_EXPANSION',
              `${entryRelPath}: project '${projKey}' routingScope partition '${scope.partition}' forbids wildcard expansion`,
              { source: entryRelPath, fieldPath: ['projects', projKey, 'routingScopes', String(i), 'partition'] },
            );
          }
        }
      }
    }
  }
}

function parsePackageDescriptor(raw: unknown, relPath: string): PackageDescriptorV1 {
  if (!isPlainRecord(raw)) {
    throw new OperationsError('SCHEMA_ERROR', `${relPath}: package descriptor must be a mapping`, { source: relPath });
  }
  for (const key of Object.keys(raw)) {
    if (!PACKAGE_DESCRIPTOR_ALLOWED_KEYS.has(key)) {
      throw new OperationsError('UNKNOWN_FIELD', `${relPath}: unknown field '${key}' in package descriptor`, {
        source: relPath,
        fieldPath: [key],
      });
    }
  }
  if (raw.apiVersion !== OPERATIONS_API_VERSION) {
    throw new OperationsError('SCHEMA_ERROR', `${relPath}: apiVersion must be '${OPERATIONS_API_VERSION}'`, {
      source: relPath,
      fieldPath: ['apiVersion'],
    });
  }
  if (typeof raw.name !== 'string' || !PACKAGE_NAME_RE.test(raw.name)) {
    throw new OperationsError('SCHEMA_ERROR', `${relPath}: package name must be a lowercase ASCII slug`, {
      source: relPath,
      fieldPath: ['name'],
    });
  }
  if (typeof raw.version !== 'string' || !isCanonicalSemver(raw.version)) {
    throw new OperationsError(
      'VERSION_CONFLICT',
      `${relPath}: package version '${String(raw.version)}' must be canonical SemVer`,
      { source: relPath, fieldPath: ['version'] },
    );
  }
  if (!isPlainRecord(raw.exports)) {
    throw new OperationsError('SCHEMA_ERROR', `${relPath}: exports must be a mapping`, {
      source: relPath,
      fieldPath: ['exports'],
    });
  }

  const exportsOut: Record<string, PackageExportV1> = {};
  for (const exportName of Object.keys(raw.exports).sort(compareStoreText)) {
    if (!OPERATIONS_IDENTIFIER_RE.test(exportName)) {
      throw new OperationsError('SCHEMA_ERROR', `${relPath}: invalid export name '${exportName}'`, {
        source: relPath,
        fieldPath: ['exports', exportName],
      });
    }
    const rawExport = raw.exports[exportName];
    if (!isPlainRecord(rawExport)) {
      throw new OperationsError('SCHEMA_ERROR', `${relPath}: export '${exportName}' must be a mapping`, {
        source: relPath,
        fieldPath: ['exports', exportName],
      });
    }
    for (const key of Object.keys(rawExport)) {
      if (!PACKAGE_EXPORT_ALLOWED_KEYS.has(key)) {
        throw new OperationsError(
          'UNKNOWN_FIELD',
          `${relPath}: unknown field '${key}' in export '${exportName}'`,
          { source: relPath, fieldPath: ['exports', exportName, key] },
        );
      }
    }
    if (typeof rawExport.kind !== 'string' || !OPERATIONS_IDENTIFIER_RE.test(rawExport.kind)) {
      throw new OperationsError('SCHEMA_ERROR', `${relPath}: export '${exportName}' requires a valid kind`, {
        source: relPath,
        fieldPath: ['exports', exportName, 'kind'],
      });
    }
    let description: string | undefined;
    if (rawExport.description !== undefined) {
      if (typeof rawExport.description !== 'string' || rawExport.description.length === 0 || rawExport.description.length > 512) {
        throw new OperationsError('SCHEMA_ERROR', `${relPath}: export '${exportName}' description must be a non-empty string`, {
          source: relPath,
          fieldPath: ['exports', exportName, 'description'],
        });
      }
      description = rawExport.description;
    }
    let defaults: Record<string, PortableScalar> | undefined;
    if (rawExport.defaults !== undefined) {
      if (!isPlainRecord(rawExport.defaults)) {
        throw new OperationsError('SCHEMA_ERROR', `${relPath}: export '${exportName}' defaults must be a mapping`, {
          source: relPath,
          fieldPath: ['exports', exportName, 'defaults'],
        });
      }
      defaults = {};
      for (const dk of Object.keys(rawExport.defaults).sort(compareStoreText)) {
        if (!SCALAR_KEY_RE.test(dk)) {
          throw new OperationsError('SCHEMA_ERROR', `${relPath}: invalid default key '${dk}'`, {
            source: relPath,
            fieldPath: ['exports', exportName, 'defaults', dk],
          });
        }
        const dv = rawExport.defaults[dk];
        if (typeof dv !== 'string' && typeof dv !== 'number' && typeof dv !== 'boolean') {
          throw new OperationsError('SCHEMA_ERROR', `${relPath}: default '${dk}' must be a portable scalar`, {
            source: relPath,
            fieldPath: ['exports', exportName, 'defaults', dk],
          });
        }
        defaults[dk] = dv;
      }
    }
    exportsOut[exportName] = {
      kind: rawExport.kind,
      ...(description === undefined ? {} : { description }),
      ...(defaults === undefined ? {} : { defaults }),
    };
  }

  let dependsOn: Record<string, string> | undefined;
  if (raw.dependsOn !== undefined) {
    if (!isPlainRecord(raw.dependsOn)) {
      throw new OperationsError('SCHEMA_ERROR', `${relPath}: dependsOn must be a package-to-version mapping`, {
        source: relPath,
        fieldPath: ['dependsOn'],
      });
    }
    dependsOn = {};
    for (const depName of Object.keys(raw.dependsOn).sort(compareStoreText)) {
      if (!PACKAGE_NAME_RE.test(depName)) {
        throw new OperationsError('SCHEMA_ERROR', `${relPath}: invalid dependency package name '${depName}'`, {
          source: relPath,
          fieldPath: ['dependsOn', depName],
        });
      }
      const depVer = raw.dependsOn[depName];
      if (typeof depVer !== 'string' || !isCanonicalSemver(depVer)) {
        throw new OperationsError(
          'VERSION_CONFLICT',
          `${relPath}: dependency '${depName}' version '${String(depVer)}' must be canonical SemVer`,
          { source: relPath, fieldPath: ['dependsOn', depName] },
        );
      }
      dependsOn[depName] = depVer;
    }
  }

  return {
    apiVersion: OPERATIONS_API_VERSION,
    name: raw.name,
    version: raw.version,
    exports: exportsOut,
    ...(dependsOn === undefined ? {} : { dependsOn }),
  };
}

function parseLockCoordinate(coord: string): { name: string; version: string } | undefined {
  const at = coord.indexOf('@');
  if (at <= 0 || at === coord.length - 1 || coord.indexOf('@', at + 1) !== -1) {
    return undefined;
  }
  return { name: coord.slice(0, at), version: coord.slice(at + 1) };
}

function verifyLockBytes(lockBytes: Uint8Array, expected: OperationsLockV1): void {
  const rawLock = parseStrictOperationsYaml(lockBytes, 'operations.lock');
  assertPortableValue(rawLock, 'operations.lock');
  validateSchemaOrThrow(OPERATIONS_LOCK_V1_SCHEMA, rawLock, 'operations.lock');
  const actual = rawLock as OperationsLockV1;

  const expectedByName = new Map<string, { coord: string; pkg: LockedPackageV1 }>();
  for (const [coord, pkg] of Object.entries(expected.packages)) {
    const parsed = parseLockCoordinate(coord);
    if (parsed) expectedByName.set(parsed.name, { coord, pkg });
  }

  const actualByName = new Map<string, { coord: string; pkg: LockedPackageV1 }>();
  for (const [coord, pkg] of Object.entries(actual.packages)) {
    const parsed = parseLockCoordinate(coord);
    if (parsed === undefined || parsed.version !== pkg.version || !isCanonicalSemver(pkg.version)) {
      throw new OperationsError(
        'VERSION_CONFLICT',
        `operations.lock: invalid or mismatched package coordinate '${coord}' for version '${pkg.version}'`,
        { source: 'operations.lock', fieldPath: ['packages', coord] },
      );
    }
    if (actualByName.has(parsed.name)) {
      throw new OperationsError(
        'VERSION_CONFLICT',
        `operations.lock: conflicting lock entries for package '${parsed.name}'`,
        { source: 'operations.lock', fieldPath: ['packages', coord] },
      );
    }
    actualByName.set(parsed.name, { coord, pkg });
  }

  for (const [name, exp] of expectedByName) {
    const act = actualByName.get(name);
    if (act !== undefined && act.pkg.version !== exp.pkg.version) {
      throw new OperationsError(
        'VERSION_CONFLICT',
        `operations.lock: package '${name}' pinned at '${act.pkg.version}' conflicts with declared '${exp.pkg.version}'`,
        { source: 'operations.lock', fieldPath: ['packages', act.coord, 'version'] },
      );
    }
  }

  const expectedSourceKeys = Object.keys(expected.sources).sort(compareStoreText);
  const actualSourceKeys = Object.keys(actual.sources).sort(compareStoreText);
  if (expectedSourceKeys.length !== actualSourceKeys.length) {
    throw new OperationsError(
      'STALE_LOCK',
      `operations.lock: source set mismatch (lock has ${actualSourceKeys.length}, expected ${expectedSourceKeys.length})`,
      { source: 'operations.lock', fieldPath: ['sources'] },
    );
  }
  for (let i = 0; i < expectedSourceKeys.length; i += 1) {
    const key = expectedSourceKeys[i]!;
    if (actualSourceKeys[i] !== key) {
      throw new OperationsError(
        'STALE_LOCK',
        `operations.lock: source path mismatch ('${actualSourceKeys[i]}' vs '${key}')`,
        { source: 'operations.lock', fieldPath: ['sources'] },
      );
    }
    if (actual.sources[key] !== expected.sources[key]) {
      throw new OperationsError(
        'STALE_LOCK',
        `operations.lock: source digest mismatch for '${key}'`,
        { source: 'operations.lock', fieldPath: ['sources', key] },
      );
    }
  }

  const expectedPkgCoords = Object.keys(expected.packages).sort(compareStoreText);
  const actualPkgCoords = Object.keys(actual.packages).sort(compareStoreText);
  if (expectedPkgCoords.length !== actualPkgCoords.length) {
    throw new OperationsError(
      'STALE_LOCK',
      `operations.lock: locked package set mismatch (lock has ${actualPkgCoords.length}, expected ${expectedPkgCoords.length})`,
      { source: 'operations.lock', fieldPath: ['packages'] },
    );
  }
  for (let i = 0; i < expectedPkgCoords.length; i += 1) {
    const coord = expectedPkgCoords[i]!;
    if (actualPkgCoords[i] !== coord) {
      throw new OperationsError(
        'STALE_LOCK',
        `operations.lock: package coordinate mismatch ('${actualPkgCoords[i]}' vs '${coord}')`,
        { source: 'operations.lock', fieldPath: ['packages'] },
      );
    }
    const actPkg = actual.packages[coord]!;
    const expPkg = expected.packages[coord]!;
    if (actPkg.digest !== expPkg.digest) {
      throw new OperationsError(
        'STALE_LOCK',
        `operations.lock: digest mismatch for locked package '${coord}'`,
        { source: 'operations.lock', fieldPath: ['packages', coord, 'digest'] },
      );
    }
    if (
      actPkg.deps.length !== expPkg.deps.length ||
      actPkg.deps.some((dep, idx) => dep !== expPkg.deps[idx])
    ) {
      throw new OperationsError(
        'STALE_LOCK',
        `operations.lock: dependency list mismatch for locked package '${coord}'`,
        { source: 'operations.lock', fieldPath: ['packages', coord, 'deps'] },
      );
    }
  }

  if (actual.snapshotDigest !== expected.snapshotDigest) {
    throw new OperationsError(
      'STALE_LOCK',
      `operations.lock: snapshotDigest mismatch (lock has '${actual.snapshotDigest}', expected '${expected.snapshotDigest}')`,
      { source: 'operations.lock', fieldPath: ['snapshotDigest'] },
    );
  }
}

export function resolveOperations(
  sources: ReadonlyMap<string, Uint8Array>,
  options?: ResolveOperationsOptions,
): ResolveOperationsResult {
  const entryRelPath = options?.entryRelPath ?? 'operation.yaml';
  assertSafeOperationsRelPath(entryRelPath, entryRelPath);

  const allSourceKeys = [...sources.keys()];
  for (const key of allSourceKeys) {
    assertSafeOperationsRelPath(key, key);
  }
  assertNoPathPrefixCollisions(allSourceKeys);

  const entryBytes = sources.get(entryRelPath);
  if (entryBytes === undefined) {
    throw new OperationsError(
      'MISSING_REFERENCE',
      `missing operations descriptor '${entryRelPath}'`,
      { source: entryRelPath },
    );
  }

  const consultedSources = new Map<string, string>();
  const entryDigest = sha256Hex(entryBytes);
  consultedSources.set(entryRelPath, entryDigest);

  const rawDescriptor = parseStrictOperationsYaml(entryBytes, entryRelPath);
  assertPortableValue(rawDescriptor, entryRelPath);
  precheckRawOperationDescriptor(rawDescriptor, entryRelPath);
  validateSchemaOrThrow(OPERATION_V1_SCHEMA, rawDescriptor, entryRelPath);
  const descriptor = rawDescriptor as OperationDescriptorV1;

  const provenance: FieldProvenanceEntry[] = [];
  const sortedPackageNames = Object.keys(descriptor.packages).sort(compareStoreText);
  const seenPackagePaths = new Map<string, string>();
  const parsedPackages = new Map<string, { doc: PackageDescriptorV1; digest: string; relPath: string; deps: string[] }>();

  for (const pkgName of sortedPackageNames) {
    const decl = descriptor.packages[pkgName]!;
    if (!isCanonicalSemver(decl.version)) {
      throw new OperationsError(
        'VERSION_CONFLICT',
        `${entryRelPath}: package '${pkgName}' version '${decl.version}' must be canonical SemVer`,
        { source: entryRelPath, fieldPath: ['packages', pkgName, 'version'] },
      );
    }
    if (!DIGEST_RE.test(decl.sha256)) {
      throw new OperationsError(
        'SCHEMA_ERROR',
        `${entryRelPath}: package '${pkgName}' sha256 must be lowercase 64-hex`,
        { source: entryRelPath, fieldPath: ['packages', pkgName, 'sha256'] },
      );
    }
    assertSafeOperationsRelPath(decl.relPath, entryRelPath, ['packages', pkgName, 'relPath']);

    if (decl.relPath === entryRelPath) {
      throw new OperationsError(
        'COLLISION',
        `${entryRelPath}: package '${pkgName}' cannot reuse descriptor path '${entryRelPath}'`,
        { source: entryRelPath, fieldPath: ['packages', pkgName, 'relPath'] },
      );
    }
    const existingOwner = seenPackagePaths.get(decl.relPath);
    if (existingOwner !== undefined) {
      throw new OperationsError(
        'COLLISION',
        `${entryRelPath}: packages '${existingOwner}' and '${pkgName}' collide on relPath '${decl.relPath}'`,
        { source: entryRelPath, fieldPath: ['packages', pkgName, 'relPath'] },
      );
    }
    seenPackagePaths.set(decl.relPath, pkgName);

    const pkgBytes = sources.get(decl.relPath);
    if (pkgBytes === undefined) {
      throw new OperationsError(
        'MISSING_REFERENCE',
        `${entryRelPath}: missing source file '${decl.relPath}' for package '${pkgName}'`,
        { source: entryRelPath, fieldPath: ['packages', pkgName, 'relPath'] },
      );
    }
    const actualDigest = sha256Hex(pkgBytes);
    if (actualDigest !== decl.sha256) {
      throw new OperationsError(
        'VERSION_CONFLICT',
        `${decl.relPath}: package '${pkgName}' sha256 mismatch (declared '${decl.sha256}', actual '${actualDigest}')`,
        { source: decl.relPath, fieldPath: ['packages', pkgName, 'sha256'] },
      );
    }
    consultedSources.set(decl.relPath, actualDigest);

    const rawPkg = parseStrictOperationsYaml(pkgBytes, decl.relPath);
    assertPortableValue(rawPkg, decl.relPath);
    const pkgDoc = parsePackageDescriptor(rawPkg, decl.relPath);

    if (pkgDoc.name !== pkgName) {
      throw new OperationsError(
        'COLLISION',
        `${decl.relPath}: package name '${pkgDoc.name}' does not match declared key '${pkgName}'`,
        { source: decl.relPath, fieldPath: ['packages', pkgName] },
      );
    }
    if (pkgDoc.version !== decl.version) {
      throw new OperationsError(
        'VERSION_CONFLICT',
        `${decl.relPath}: package '${pkgName}' version '${pkgDoc.version}' conflicts with declared '${decl.version}'`,
        { source: decl.relPath, fieldPath: ['packages', pkgName, 'version'] },
      );
    }

    const seenDeps = new Set<string>();
    for (const depName of decl.dependsOn) {
      if (seenDeps.has(depName)) {
        throw new OperationsError(
          'COLLISION',
          `${entryRelPath}: duplicate dependency '${depName}' on package '${pkgName}'`,
          { source: entryRelPath, fieldPath: ['packages', pkgName, 'dependsOn'] },
        );
      }
      if (!Object.prototype.hasOwnProperty.call(descriptor.packages, depName)) {
        throw new OperationsError(
          'MISSING_REFERENCE',
          `${entryRelPath}: package '${pkgName}' depends on undeclared package '${depName}'`,
          { source: entryRelPath, fieldPath: ['packages', pkgName, 'dependsOn'] },
        );
      }
      seenDeps.add(depName);
    }

    if (pkgDoc.dependsOn !== undefined) {
      for (const [depName, reqVersion] of Object.entries(pkgDoc.dependsOn)) {
        const depDecl = Object.prototype.hasOwnProperty.call(descriptor.packages, depName)
          ? descriptor.packages[depName]
          : undefined;
        if (depDecl === undefined) {
          throw new OperationsError(
            'MISSING_REFERENCE',
            `${decl.relPath}: package '${pkgName}' requires undeclared dependency '${depName}'`,
            { source: decl.relPath, fieldPath: ['dependsOn', depName] },
          );
        }
        if (depDecl.version !== reqVersion) {
          throw new OperationsError(
            'VERSION_CONFLICT',
            `${decl.relPath}: package '${pkgName}' requires '${depName}@${reqVersion}' but descriptor declares '${depName}@${depDecl.version}'`,
            { source: decl.relPath, fieldPath: ['dependsOn', depName] },
          );
        }
        if (!seenDeps.has(depName)) {
          throw new OperationsError(
            'MISSING_REFERENCE',
            `${entryRelPath}: package '${pkgName}' declaration omits dependency '${depName}' required by '${decl.relPath}'`,
            { source: entryRelPath, fieldPath: ['packages', pkgName, 'dependsOn'] },
          );
        }
      }
    }

    parsedPackages.set(pkgName, {
      doc: pkgDoc,
      digest: actualDigest,
      relPath: decl.relPath,
      deps: [...seenDeps].sort(compareStoreText),
    });
  }

  // 3-color DFS (0 = white, 1 = gray, 2 = black) detects every cycle deterministically.
  const color = new Map<string, 0 | 1 | 2>();
  const depthMap = new Map<string, number>();
  const stack: string[] = [];

  const visitPackage = (name: string): number => {
    const state = color.get(name) ?? 0;
    if (state === 2) return depthMap.get(name)!;
    if (state === 1) {
      const idx = stack.indexOf(name);
      const cycle = [...stack.slice(idx), name].join(' -> ');
      throw new OperationsError(
        'CYCLE_DETECTED',
        `${entryRelPath}: package dependency cycle detected: ${cycle}`,
        { source: entryRelPath, fieldPath: ['packages', name, 'dependsOn'] },
      );
    }
    color.set(name, 1);
    stack.push(name);
    let maxChildDepth = -1;
    for (const dep of parsedPackages.get(name)!.deps) {
      const childDepth = visitPackage(dep);
      if (childDepth > maxChildDepth) maxChildDepth = childDepth;
    }
    stack.pop();
    color.set(name, 2);
    const depth = maxChildDepth + 1;
    depthMap.set(name, depth);
    return depth;
  };

  for (const pkgName of sortedPackageNames) {
    visitPackage(pkgName);
  }

  const orgLimits = descriptor.organization.limits;
  if (orgLimits.maxPackageDepth !== undefined) {
    for (const pkgName of sortedPackageNames) {
      const depth = depthMap.get(pkgName)!;
      if (depth > orgLimits.maxPackageDepth) {
        throw new OperationsError(
          'INHERITANCE_VIOLATION',
          `${entryRelPath}: package '${pkgName}' dependency depth ${depth} exceeds organization.limits.maxPackageDepth (${orgLimits.maxPackageDepth})`,
          { source: entryRelPath, fieldPath: ['packages', pkgName, 'dependsOn'] },
        );
      }
    }
  }

  const resolvedPackages: Record<string, ResolvedPackageV1> = {};
  for (const pkgName of sortedPackageNames) {
    const entry = parsedPackages.get(pkgName)!;
    resolvedPackages[pkgName] = {
      name: pkgName as PackageName,
      version: entry.doc.version,
      digest: entry.digest,
      relPath: entry.relPath,
      dependsOn: entry.deps as PackageName[],
      exports: entry.doc.exports,
    };
    provenance.push({
      fieldPath: ['packages', pkgName],
      layer: 'package',
      source: entry.relPath,
      sourceDigest: entry.digest,
      yamlPath: 'name',
      rule: 'declared',
      overridden: false,
    });
    for (const exportName of Object.keys(entry.doc.exports).sort(compareStoreText)) {
      provenance.push({
        fieldPath: ['packages', pkgName, 'exports', exportName],
        layer: 'package',
        source: entry.relPath,
        sourceDigest: entry.digest,
        yamlPath: `exports.${exportName}`,
        rule: 'declared',
        overridden: false,
      });
    }
  }

  const normalizedOrgLimits: Record<string, number> = {};
  for (const limitKey of LIMIT_KEYS) {
    const val = orgLimits[limitKey];
    if (val !== undefined) {
      normalizedOrgLimits[limitKey] = val;
      provenance.push({
        fieldPath: ['organization', 'limits', limitKey],
        layer: 'organization',
        source: entryRelPath,
        sourceDigest: entryDigest,
        yamlPath: `organization.limits.${limitKey}`,
        rule: 'declared',
        overridden: false,
      });
    }
  }

  const sortedProjectKeys = Object.keys(descriptor.projects).sort(compareStoreText);
  const resourceOwners = new Map<string, Set<string>>();
  const scopeOwners = new Map<string, Set<string>>();
  for (const projKey of sortedProjectKeys) {
    const projCfg = descriptor.projects[projKey]!;
    for (const res of projCfg.resources) {
      let owners = resourceOwners.get(res.id);
      if (!owners) {
        owners = new Set<string>();
        resourceOwners.set(res.id, owners);
      }
      owners.add(projKey);
    }
    for (const scope of projCfg.routingScopes) {
      let owners = scopeOwners.get(scope.id);
      if (!owners) {
        owners = new Set<string>();
        scopeOwners.set(scope.id, owners);
      }
      owners.add(projKey);
    }
  }

  const resolvedProjects: Record<string, ResolvedProjectV1> = {};
  for (const projKey of sortedProjectKeys) {
    const projCfg = descriptor.projects[projKey]!;

    const projectLimitsObj: Record<string, number> = {};
    for (const limitKey of LIMIT_KEYS) {
      const orgVal = orgLimits[limitKey];
      const overrideVal = projCfg.limits?.[limitKey as LimitKey];
      if (overrideVal !== undefined) {
        if (orgVal !== undefined && overrideVal > orgVal) {
          throw new OperationsError(
            'INHERITANCE_VIOLATION',
            `${entryRelPath}: project '${projKey}' limit '${limitKey}' (${overrideVal}) exceeds organization ceiling (${orgVal})`,
            { source: entryRelPath, fieldPath: ['projects', projKey, 'limits', limitKey] },
          );
        }
        projectLimitsObj[limitKey] = overrideVal;
        provenance.push({
          fieldPath: ['projects', projKey, 'limits', limitKey],
          layer: 'project',
          source: entryRelPath,
          sourceDigest: entryDigest,
          yamlPath: `projects.${projKey}.limits.${limitKey}`,
          rule: orgVal !== undefined ? 'overridden' : 'declared',
          overridden: orgVal !== undefined,
        });
      } else if (orgVal !== undefined) {
        projectLimitsObj[limitKey] = orgVal;
        provenance.push({
          fieldPath: ['projects', projKey, 'limits', limitKey],
          layer: 'organization',
          source: entryRelPath,
          sourceDigest: entryDigest,
          yamlPath: `organization.limits.${limitKey}`,
          rule: 'inherited',
          overridden: false,
        });
      }
    }
    const resolvedLimits = projectLimitsObj as unknown as OrganizationLimits;

    const localResourceIds = new Set<string>();
    const normalizedResources: Resource[] = [];
    for (const res of projCfg.resources) {
      if (localResourceIds.has(res.id)) {
        throw new OperationsError(
          'COLLISION',
          `${entryRelPath}: duplicate resource id '${res.id}' in project '${projKey}'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'resources', res.id] },
        );
      }
      if (res.relPath !== undefined) {
        assertSafeOperationsRelPath(res.relPath, entryRelPath, ['projects', projKey, 'resources', res.id, 'relPath']);
      }
      localResourceIds.add(res.id);
      normalizedResources.push({
        id: res.id,
        kind: res.kind,
        ...(res.relPath === undefined ? {} : { relPath: res.relPath }),
        spec: sortScalarRecord(res.spec),
      });
    }
    if (
      resolvedLimits.maxResourcesPerProject !== undefined &&
      normalizedResources.length > resolvedLimits.maxResourcesPerProject
    ) {
      throw new OperationsError(
        'INHERITANCE_VIOLATION',
        `${entryRelPath}: project '${projKey}' defines ${normalizedResources.length} resources, exceeding maxResourcesPerProject (${resolvedLimits.maxResourcesPerProject})`,
        { source: entryRelPath, fieldPath: ['projects', projKey, 'resources'] },
      );
    }
    normalizedResources.sort((a, b) => compareStoreText(a.id, b.id));
    for (const res of normalizedResources) {
      provenance.push({
        fieldPath: ['projects', projKey, 'resources', res.id],
        layer: 'project',
        source: entryRelPath,
        sourceDigest: entryDigest,
        yamlPath: `projects.${projKey}.resources.${res.id}`,
        rule: 'declared',
        overridden: false,
      });
    }

    const localScopeIds = new Set<string>();
    const normalizedScopes: RoutingScope[] = [];
    for (const scope of projCfg.routingScopes) {
      if (localScopeIds.has(scope.id)) {
        throw new OperationsError(
          'COLLISION',
          `${entryRelPath}: duplicate routingScope id '${scope.id}' in project '${projKey}'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'routingScopes', scope.id] },
        );
      }
      if (scope.isolation !== 'project') {
        throw new OperationsError(
          'CROSS_PROJECT_EXPANSION',
          `${entryRelPath}: routingScope '${scope.id}' in project '${projKey}' must use isolation 'project'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'routingScopes', scope.id, 'isolation'] },
        );
      }
      if (scope.partition.includes('*')) {
        throw new OperationsError(
          'CROSS_PROJECT_EXPANSION',
          `${entryRelPath}: routingScope '${scope.id}' partition '${scope.partition}' forbids wildcards`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'routingScopes', scope.id, 'partition'] },
        );
      }
      for (const otherKey of sortedProjectKeys) {
        if (otherKey === projKey) continue;
        if (
          scope.partition === otherKey ||
          scope.partition.startsWith(`${otherKey}:`) ||
          scope.partition.startsWith(`${otherKey}/`)
        ) {
          throw new OperationsError(
            'CROSS_PROJECT_EXPANSION',
            `${entryRelPath}: routingScope '${scope.id}' in project '${projKey}' cannot target peer project '${otherKey}'`,
            { source: entryRelPath, fieldPath: ['projects', projKey, 'routingScopes', scope.id, 'partition'] },
          );
        }
      }
      localScopeIds.add(scope.id);
      normalizedScopes.push({
        id: scope.id,
        partition: scope.partition,
        isolation: 'project',
      });
    }
    normalizedScopes.sort((a, b) => compareStoreText(a.id, b.id));
    for (const scope of normalizedScopes) {
      provenance.push({
        fieldPath: ['projects', projKey, 'routingScopes', scope.id],
        layer: 'project',
        source: entryRelPath,
        sourceDigest: entryDigest,
        yamlPath: `projects.${projKey}.routingScopes.${scope.id}`,
        rule: 'declared',
        overridden: false,
      });
    }

    const localBindingIds = new Set<string>();
    const normalizedBindings: Binding[] = [];
    for (const binding of projCfg.bindings) {
      if (localBindingIds.has(binding.id)) {
        throw new OperationsError(
          'COLLISION',
          `${entryRelPath}: duplicate binding id '${binding.id}' in project '${projKey}'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id] },
        );
      }
      if (!localResourceIds.has(binding.resourceId)) {
        const externalOwners = resourceOwners.get(binding.resourceId);
        if (externalOwners && externalOwners.size > 0) {
          throw new OperationsError(
            'CROSS_PROJECT_EXPANSION',
            `${entryRelPath}: binding '${binding.id}' in project '${projKey}' cannot reference resource '${binding.resourceId}' from another project`,
            { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id, 'resourceId'] },
          );
        }
        throw new OperationsError(
          'MISSING_REFERENCE',
          `${entryRelPath}: binding '${binding.id}' in project '${projKey}' references unknown resource '${binding.resourceId}'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id, 'resourceId'] },
        );
      }
      if (!localScopeIds.has(binding.routingScopeId)) {
        const externalOwners = scopeOwners.get(binding.routingScopeId);
        if (externalOwners && externalOwners.size > 0) {
          throw new OperationsError(
            'CROSS_PROJECT_EXPANSION',
            `${entryRelPath}: binding '${binding.id}' in project '${projKey}' cannot reference routingScope '${binding.routingScopeId}' from another project`,
            { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id, 'routingScopeId'] },
          );
        }
        throw new OperationsError(
          'MISSING_REFERENCE',
          `${entryRelPath}: binding '${binding.id}' in project '${projKey}' references unknown routingScope '${binding.routingScopeId}'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id, 'routingScopeId'] },
        );
      }
      const pkg = Object.prototype.hasOwnProperty.call(resolvedPackages, binding.packageRef)
        ? resolvedPackages[binding.packageRef]
        : undefined;
      if (pkg === undefined) {
        throw new OperationsError(
          'MISSING_REFERENCE',
          `${entryRelPath}: binding '${binding.id}' in project '${projKey}' references undeclared package '${binding.packageRef}'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id, 'packageRef'] },
        );
      }
      if (!Object.prototype.hasOwnProperty.call(pkg.exports, binding.exportName)) {
        throw new OperationsError(
          'MISSING_REFERENCE',
          `${entryRelPath}: binding '${binding.id}' references unknown export '${binding.exportName}' on package '${binding.packageRef}'`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id, 'exportName'] },
        );
      }
      if (
        resolvedLimits.maxPackageDepth !== undefined &&
        depthMap.get(binding.packageRef)! > resolvedLimits.maxPackageDepth
      ) {
        throw new OperationsError(
          'INHERITANCE_VIOLATION',
          `${entryRelPath}: binding '${binding.id}' package '${binding.packageRef}' depth exceeds project maxPackageDepth (${resolvedLimits.maxPackageDepth})`,
          { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings', binding.id, 'packageRef'] },
        );
      }
      localBindingIds.add(binding.id);
      normalizedBindings.push({
        id: binding.id,
        resourceId: binding.resourceId,
        packageRef: binding.packageRef,
        exportName: binding.exportName,
        routingScopeId: binding.routingScopeId,
      });
    }
    if (
      resolvedLimits.maxBindingsPerProject !== undefined &&
      normalizedBindings.length > resolvedLimits.maxBindingsPerProject
    ) {
      throw new OperationsError(
        'INHERITANCE_VIOLATION',
        `${entryRelPath}: project '${projKey}' defines ${normalizedBindings.length} bindings, exceeding maxBindingsPerProject (${resolvedLimits.maxBindingsPerProject})`,
        { source: entryRelPath, fieldPath: ['projects', projKey, 'bindings'] },
      );
    }
    normalizedBindings.sort((a, b) => compareStoreText(a.id, b.id));
    for (const binding of normalizedBindings) {
      provenance.push({
        fieldPath: ['projects', projKey, 'bindings', binding.id],
        layer: 'project',
        source: entryRelPath,
        sourceDigest: entryDigest,
        yamlPath: `projects.${projKey}.bindings.${binding.id}`,
        rule: 'declared',
        overridden: false,
      });
    }

    resolvedProjects[projKey] = {
      limits: resolvedLimits,
      resources: normalizedResources,
      bindings: normalizedBindings,
      routingScopes: normalizedScopes,
    };
  }

  provenance.sort((a, b) => compareFieldPath(a.fieldPath, b.fieldPath));

  const snapshot: OperationsSnapshotV1 = {
    apiVersion: OPERATIONS_API_VERSION,
    organization: {
      limits: normalizedOrgLimits as unknown as OrganizationLimits,
    },
    packages: resolvedPackages,
    projects: resolvedProjects,
    provenance,
  };

  validateSchemaOrThrow(OPERATIONS_SNAPSHOT_V1_SCHEMA, snapshot, 'snapshot');
  assertPortableOutput(snapshot, 'snapshot');

  const snapshotBytes = canonicalValueBytes(snapshot);
  const snapshotDigest = valueDigestHex(snapshot);

  const lockSources: Record<string, string> = {};
  for (const relPath of [...consultedSources.keys()].sort(compareStoreText)) {
    lockSources[relPath] = consultedSources.get(relPath)!;
  }

  const lockPackages: Record<string, LockedPackageV1> = {};
  const lockPackageEntries: Array<[string, LockedPackageV1]> = [];
  for (const pkgName of sortedPackageNames) {
    const pkg = resolvedPackages[pkgName]!;
    const coord = `${pkg.name}@${pkg.version}`;
    const deps = pkg.dependsOn
      .map((depName) => `${depName}@${resolvedPackages[depName]!.version}`)
      .sort(compareStoreText);
    lockPackageEntries.push([
      coord,
      {
        version: pkg.version,
        digest: pkg.digest,
        deps,
      },
    ]);
  }
  lockPackageEntries.sort(([a], [b]) => compareStoreText(a, b));
  for (const [coord, locked] of lockPackageEntries) {
    lockPackages[coord] = locked;
  }

  const expectedLock: OperationsLockV1 = {
    apiVersion: OPERATIONS_API_VERSION,
    sources: lockSources,
    packages: lockPackages,
    snapshotDigest,
  };

  validateSchemaOrThrow(OPERATIONS_LOCK_V1_SCHEMA, expectedLock, 'operations.lock');
  assertPortableOutput(expectedLock, 'operations.lock');

  if (options?.lockBytes !== undefined) {
    verifyLockBytes(options.lockBytes, expectedLock);
  }

  const lockBytes = canonicalValueBytes(expectedLock);
  const lockDigest = valueDigestHex(expectedLock);

  return {
    snapshot,
    snapshotBytes,
    snapshotDigest,
    lock: expectedLock,
    lockBytes,
    lockDigest,
  };
}
