import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { valueDigestHex } from '../src/crypto/canonical.ts';
import {
  assertNoPathPrefixCollisions,
  assertPortableOutput,
  assertSafeOperationsRelPath,
  BINDING_FIELDS,
  FIELD_PROVENANCE_ENTRY_FIELDS,
  LOCKED_PACKAGE_FIELDS,
  OPERATION_DESCRIPTOR_FIELDS,
  OPERATION_V1_SCHEMA,
  OPERATIONS_API_VERSION,
  OPERATIONS_LOCK_FIELDS,
  OPERATIONS_LOCK_V1_SCHEMA,
  OPERATIONS_SNAPSHOT_FIELDS,
  OPERATIONS_SNAPSHOT_V1_SCHEMA,
  OperationsError,
  ORGANIZATION_CONFIG_FIELDS,
  ORGANIZATION_LIMITS_FIELDS,
  PACKAGE_DECLARATION_FIELDS,
  PACKAGE_EXPORT_FIELDS,
  parseStrictOperationsYaml,
  previewOperations,
  PROJECT_CONFIG_FIELDS,
  PROJECT_LIMITS_OVERRIDE_FIELDS,
  RESOLVED_PACKAGE_FIELDS,
  RESOLVED_PROJECT_FIELDS,
  resolveOperations,
  RESOURCE_FIELDS,
  ROUTING_SCOPE_FIELDS,
  validateOperations,
} from '../src/index.ts';
import type { OperationsErrorCode } from '../src/index.ts';
import { validateValue } from '../src/schema.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN_PATH = join(REPO_ROOT, 'bin', 'owenloop.mjs');
const ENG_FIXTURE = join(REPO_ROOT, 'test', 'fixtures', 'operations', 'engineering-operations');
const WORKBOOK_FIXTURE = join(REPO_ROOT, 'test', 'fixtures', 'operations', 'workbook-git-free');

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha256 = (text: string): string => createHash('sha256').update(enc(text)).digest('hex');

function assertOperationsError(fn: () => unknown, expectedCode: OperationsErrorCode): OperationsError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof OperationsError, `expected OperationsError(${expectedCode}), got: ${String(caught)}`);
  assert.equal(caught.code, expectedCode, `expected code ${expectedCode}, got ${caught.code}: ${caught.message}`);
  return caught;
}

function makeBasePkg(name: string, version: string, extra = ''): string {
  return [
    'apiVersion: operations/v1',
    `name: ${name}`,
    `version: ${version}`,
    'exports:',
    '  check:',
    '    kind: audit',
    ...(extra ? [extra] : []),
    '',
  ].join('\n');
}

function makeValidSources(): Map<string, Uint8Array> {
  const vcs = makeBasePkg('vcs', '1.2.0');
  const ci = makeBasePkg('ci', '2.0.0', 'dependsOn:\n  vcs: 1.2.0');
  const op = [
    'apiVersion: operations/v1',
    'organization:',
    '  limits:',
    '    maxConcurrency: 8',
    '    maxPackageDepth: 3',
    '    maxResourcesPerProject: 4',
    '    maxBindingsPerProject: 4',
    'packages:',
    '  vcs:',
    '    version: 1.2.0',
    `    sha256: ${sha256(vcs)}`,
    '    relPath: packages/vcs.yaml',
    '    dependsOn: []',
    '  ci:',
    '    version: 2.0.0',
    `    sha256: ${sha256(ci)}`,
    '    relPath: packages/ci.yaml',
    '    dependsOn:',
    '      - vcs',
    'projects:',
    '  alpha:',
    '    resources:',
    '      - id: res-a',
    '        kind: dataset',
    '        spec:',
    '          tier: primary',
    '    routingScopes:',
    '      - id: scope-a',
    '        partition: alpha:main',
    '        isolation: project',
    '    bindings:',
    '      - id: bind-a',
    '        resourceId: res-a',
    '        packageRef: ci',
    '        exportName: check',
    '        routingScopeId: scope-a',
    '  beta:',
    '    limits:',
    '      maxConcurrency: 4',
    '    resources:',
    '      - id: res-b',
    '        kind: dataset',
    '        spec:',
    '          tier: secondary',
    '    routingScopes:',
    '      - id: scope-b',
    '        partition: beta:main',
    '        isolation: project',
    '    bindings:',
    '      - id: bind-b',
    '        resourceId: res-b',
    '        packageRef: vcs',
    '        exportName: check',
    '        routingScopeId: scope-b',
    '',
  ].join('\n');
  return new Map<string, Uint8Array>([
    ['operation.yaml', enc(op)],
    ['packages/vcs.yaml', enc(vcs)],
    ['packages/ci.yaml', enc(ci)],
  ]);
}

// ---- 1. FieldManifest & closed-schema drift checks ---------------------------

function assertSchemaMatchesManifest(
  schemaObj: Record<string, unknown>,
  manifest: Readonly<Record<string, 'required' | 'optional'>>,
  label: string,
): void {
  const props = schemaObj.properties as Record<string, unknown> | undefined;
  assert.ok(props && typeof props === 'object', `${label}: missing properties`);
  assert.equal(schemaObj.additionalProperties, false, `${label}: must declare additionalProperties: false`);

  const manifestKeys = Object.keys(manifest).sort();
  const schemaKeys = Object.keys(props).sort();
  assert.deepEqual(schemaKeys, manifestKeys, `${label}: schema properties drifted from FieldManifest`);

  const expectedRequired = Object.entries(manifest)
    .filter(([, kind]) => kind === 'required')
    .map(([k]) => k)
    .sort();
  const actualRequired = Array.isArray(schemaObj.required) ? [...(schemaObj.required as string[])].sort() : [];
  assert.deepEqual(actualRequired, expectedRequired, `${label}: schema required drifted from FieldManifest`);
}

function assertAllObjectSchemasClosed(node: unknown, path = '#'): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => assertAllObjectSchemasClosed(item, `${path}[${idx}]`));
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.type === 'object') {
    assert.equal(rec.additionalProperties, false, `${path}: object schema must set additionalProperties: false`);
  }
  for (const [key, value] of Object.entries(rec)) {
    if (key === 'properties' || key === '$defs' || key === 'patternProperties') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [subKey, subVal] of Object.entries(value as Record<string, unknown>)) {
          assertAllObjectSchemasClosed(subVal, `${path}.${key}.${subKey}`);
        }
      }
      continue;
    }
    assertAllObjectSchemasClosed(value, `${path}.${key}`);
  }
}

test('operations/v1 FieldManifest maps match closed draft-2020-12 JSON Schemas', () => {
  const opSchema = OPERATION_V1_SCHEMA as Record<string, unknown>;
  const opDefs = opSchema.$defs as Record<string, Record<string, unknown>>;
  const lockSchema = OPERATIONS_LOCK_V1_SCHEMA as Record<string, unknown>;
  const lockDefs = lockSchema.$defs as Record<string, Record<string, unknown>>;
  const snapSchema = OPERATIONS_SNAPSHOT_V1_SCHEMA as Record<string, unknown>;
  const snapDefs = snapSchema.$defs as Record<string, Record<string, unknown>>;

  assertSchemaMatchesManifest(opSchema, OPERATION_DESCRIPTOR_FIELDS, 'operation.v1 root');
  assertSchemaMatchesManifest(opDefs.organizationConfig!, ORGANIZATION_CONFIG_FIELDS, 'operation.v1 organizationConfig');
  assertSchemaMatchesManifest(opDefs.organizationLimits!, ORGANIZATION_LIMITS_FIELDS, 'operation.v1 organizationLimits');
  assertSchemaMatchesManifest(opDefs.projectLimitsOverride!, PROJECT_LIMITS_OVERRIDE_FIELDS, 'operation.v1 projectLimitsOverride');
  assertSchemaMatchesManifest(opDefs.packageDeclaration!, PACKAGE_DECLARATION_FIELDS, 'operation.v1 packageDeclaration');
  assertSchemaMatchesManifest(opDefs.resource!, RESOURCE_FIELDS, 'operation.v1 resource');
  assertSchemaMatchesManifest(opDefs.binding!, BINDING_FIELDS, 'operation.v1 binding');
  assertSchemaMatchesManifest(opDefs.routingScope!, ROUTING_SCOPE_FIELDS, 'operation.v1 routingScope');
  assertSchemaMatchesManifest(opDefs.projectConfig!, PROJECT_CONFIG_FIELDS, 'operation.v1 projectConfig');

  assertSchemaMatchesManifest(lockSchema, OPERATIONS_LOCK_FIELDS, 'operations-lock.v1 root');
  assertSchemaMatchesManifest(lockDefs.lockedPackage!, LOCKED_PACKAGE_FIELDS, 'operations-lock.v1 lockedPackage');

  assertSchemaMatchesManifest(snapSchema, OPERATIONS_SNAPSHOT_FIELDS, 'operations-snapshot.v1 root');
  assertSchemaMatchesManifest(snapDefs.organizationConfig!, ORGANIZATION_CONFIG_FIELDS, 'operations-snapshot.v1 organizationConfig');
  assertSchemaMatchesManifest(snapDefs.organizationLimits!, ORGANIZATION_LIMITS_FIELDS, 'operations-snapshot.v1 organizationLimits');
  assertSchemaMatchesManifest(snapDefs.resolvedPackage!, RESOLVED_PACKAGE_FIELDS, 'operations-snapshot.v1 resolvedPackage');
  assertSchemaMatchesManifest(snapDefs.packageExport!, PACKAGE_EXPORT_FIELDS, 'operations-snapshot.v1 packageExport');
  assertSchemaMatchesManifest(snapDefs.resource!, RESOURCE_FIELDS, 'operations-snapshot.v1 resource');
  assertSchemaMatchesManifest(snapDefs.binding!, BINDING_FIELDS, 'operations-snapshot.v1 binding');
  assertSchemaMatchesManifest(snapDefs.routingScope!, ROUTING_SCOPE_FIELDS, 'operations-snapshot.v1 routingScope');
  assertSchemaMatchesManifest(snapDefs.resolvedProject!, RESOLVED_PROJECT_FIELDS, 'operations-snapshot.v1 resolvedProject');
  assertSchemaMatchesManifest(snapDefs.fieldProvenanceEntry!, FIELD_PROVENANCE_ENTRY_FIELDS, 'operations-snapshot.v1 fieldProvenanceEntry');

  assertAllObjectSchemasClosed(OPERATION_V1_SCHEMA, 'operation.v1');
  assertAllObjectSchemasClosed(OPERATIONS_LOCK_V1_SCHEMA, 'operations-lock.v1');
  assertAllObjectSchemasClosed(OPERATIONS_SNAPSHOT_V1_SCHEMA, 'operations-snapshot.v1');

  for (const schema of [OPERATION_V1_SCHEMA, OPERATIONS_LOCK_V1_SCHEMA, OPERATIONS_SNAPSHOT_V1_SCHEMA]) {
    assert.equal(validateValue(schema, { unexpected: true }).valid, false);
  }
});

// ---- 2. Golden fixtures, provenance, and determinism -------------------------

test('golden fixtures compile deterministically with inheritance, provenance, and externalized digest', () => {
  const engVal = validateOperations(ENG_FIXTURE);
  const engPrev1 = previewOperations(ENG_FIXTURE);
  const engPrev2 = previewOperations(ENG_FIXTURE);
  assert.equal(engVal.valid, true);
  assert.equal(engVal.apiVersion, OPERATIONS_API_VERSION);
  assert.equal(engVal.snapshotDigest, engPrev1.snapshotDigest);
  assert.equal(engPrev1.snapshotDigest, valueDigestHex(engPrev1.snapshot));
  assert.equal(engPrev1.lockDigest, valueDigestHex(engPrev1.lock));
  assert.equal('snapshotDigest' in engPrev1.snapshot, false, 'snapshotDigest must stay externalized');
  assert.deepEqual(engPrev1.snapshotBytes, engPrev2.snapshotBytes);
  assert.deepEqual(engPrev1.lockBytes, engPrev2.lockBytes);

  const platformApi = engPrev1.snapshot.projects['platform-api']!;
  const mobileClient = engPrev1.snapshot.projects['mobile-client']!;
  assert.equal(platformApi.limits.maxConcurrency, 8);
  assert.equal(mobileClient.limits.maxConcurrency, 4);
  assert.equal(mobileClient.limits.maxPackageDepth, 4);

  const inheritedProv = engPrev1.snapshot.provenance.find(
    (p) => p.fieldPath.join('.') === 'projects.platform-api.limits.maxConcurrency',
  );
  assert.ok(inheritedProv);
  assert.equal(inheritedProv.layer, 'organization');
  assert.equal(inheritedProv.rule, 'inherited');
  assert.equal(inheritedProv.overridden, false);

  const overriddenProv = engPrev1.snapshot.provenance.find(
    (p) => p.fieldPath.join('.') === 'projects.mobile-client.limits.maxConcurrency',
  );
  assert.ok(overriddenProv);
  assert.equal(overriddenProv.layer, 'project');
  assert.equal(overriddenProv.rule, 'overridden');
  assert.equal(overriddenProv.overridden, true);

  for (const entry of engPrev1.snapshot.provenance) {
    assert.ok(Array.isArray(entry.fieldPath) && entry.fieldPath.length > 0);
    for (const seg of entry.fieldPath) {
      assert.equal(seg.startsWith('/'), false);
    }
  }

  for (const dir of [ENG_FIXTURE, WORKBOOK_FIXTURE]) {
    const valJson = execFileSync('node', [BIN_PATH, 'operations', 'validate', dir, '--json'], { encoding: 'utf8' });
    const valParsed = JSON.parse(valJson) as { valid: boolean; snapshotDigest: string; apiVersion: string };
    assert.equal(valParsed.valid, true);
    assert.equal(valParsed.apiVersion, OPERATIONS_API_VERSION);
    assert.match(valParsed.snapshotDigest, /^[0-9a-f]{64}$/);

    const valExplicitLock = execFileSync(
      'node',
      [BIN_PATH, 'operations', 'validate', dir, '--lock', 'operations.lock', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(valExplicitLock, valJson);

    const prev1 = execFileSync('node', [BIN_PATH, 'operations', 'preview', dir, '--json'], { encoding: 'utf8' });
    const prev2 = execFileSync('node', [BIN_PATH, 'operations', 'preview', dir, '--json'], { encoding: 'utf8' });
    assert.equal(prev1, prev2);

    const textVal = execFileSync('node', [BIN_PATH, 'operations', 'validate', dir], { encoding: 'utf8' });
    const textPrev = execFileSync('node', [BIN_PATH, 'operations', 'preview', dir], { encoding: 'utf8' });
    assert.match(textVal, /valid: true/);
    assert.match(textPrev, /snapshotDigest: [0-9a-f]{64}/);
  }
});

test('Git-free Workbook fixture runs identically outside any Git repo without creating .owenloop/state.db', () => {
  const wbText = [
    readFileSync(join(WORKBOOK_FIXTURE, 'operation.yaml'), 'utf8'),
    readFileSync(join(WORKBOOK_FIXTURE, 'packages', 'sheets.yaml'), 'utf8'),
    readFileSync(join(WORKBOOK_FIXTURE, 'operations.lock'), 'utf8'),
  ].join('\n');
  assert.doesNotMatch(wbText, /\b(git|repo|repository|branch|commit|vcs)\b/i);

  const inRepoPreview = execFileSync('node', [BIN_PATH, 'operations', 'preview', WORKBOOK_FIXTURE, '--json'], {
    encoding: 'utf8',
  });
  const tmpDir = mkdtempSync(join(tmpdir(), 'owenloop-ops-workbook-'));
  try {
    cpSync(WORKBOOK_FIXTURE, tmpDir, { recursive: true });
    assert.equal(existsSync(join(tmpDir, '.git')), false);

    const outVal = execFileSync('node', [BIN_PATH, 'operations', 'validate', '.', '--json'], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(outVal).valid, true);

    const outPrev = execFileSync('node', [BIN_PATH, 'operations', 'preview', '.', '--json'], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.equal(outPrev, inRepoPreview);
    assert.equal(existsSync(join(tmpDir, '.owenloop')), false);
    assert.equal(existsSync(join(tmpDir, '.owenloop', 'state.db')), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('key-order and array-order permutations produce byte-identical snapshot and lock outputs', () => {
  const base = resolveOperations(makeValidSources());

  const vcs = makeBasePkg('vcs', '1.2.0');
  const ci = makeBasePkg('ci', '2.0.0', 'dependsOn:\n  vcs: 1.2.0');
  const permutedOp = [
    'projects:',
    '  beta:',
    '    bindings:',
    '      - routingScopeId: scope-b',
    '        exportName: check',
    '        packageRef: vcs',
    '        resourceId: res-b',
    '        id: bind-b',
    '    routingScopes:',
    '      - isolation: project',
    '        partition: beta:main',
    '        id: scope-b',
    '    resources:',
    '      - spec:',
    '          tier: secondary',
    '        kind: dataset',
    '        id: res-b',
    '    limits:',
    '      maxConcurrency: 4',
    '  alpha:',
    '    routingScopes:',
    '      - id: scope-a',
    '        partition: alpha:main',
    '        isolation: project',
    '    bindings:',
    '      - id: bind-a',
    '        resourceId: res-a',
    '        packageRef: ci',
    '        exportName: check',
    '        routingScopeId: scope-a',
    '    resources:',
    '      - id: res-a',
    '        kind: dataset',
    '        spec:',
    '          tier: primary',
    'packages:',
    '  ci:',
    '    dependsOn:',
    '      - vcs',
    '    relPath: packages/ci.yaml',
    `    sha256: ${sha256(ci)}`,
    '    version: 2.0.0',
    '  vcs:',
    '    dependsOn: []',
    '    relPath: packages/vcs.yaml',
    `    sha256: ${sha256(vcs)}`,
    '    version: 1.2.0',
    'organization:',
    '  limits:',
    '    maxBindingsPerProject: 4',
    '    maxResourcesPerProject: 4',
    '    maxPackageDepth: 3',
    '    maxConcurrency: 8',
    'apiVersion: operations/v1',
    '',
  ].join('\n');

  const permuted = resolveOperations(
    new Map([
      ['packages/ci.yaml', enc(ci)],
      ['operation.yaml', enc(permutedOp)],
      ['packages/vcs.yaml', enc(vcs)],
    ]),
  );

  // Source digests differ because operation.yaml bytes changed, so snapshotDigest
  // embeds sourceDigest in provenance; verify equivalent project/package compilation
  // and verify identical-bytes map insertion order yields byte-identical output.
  assert.deepEqual(permuted.snapshot.packages, base.snapshot.packages);
  assert.deepEqual(permuted.snapshot.projects, base.snapshot.projects);

  const reorderedMap = new Map<string, Uint8Array>([
    ['packages/ci.yaml', makeValidSources().get('packages/ci.yaml')!],
    ['packages/vcs.yaml', makeValidSources().get('packages/vcs.yaml')!],
    ['operation.yaml', makeValidSources().get('operation.yaml')!],
  ]);
  const sameBytes = resolveOperations(reorderedMap, { lockBytes: base.lockBytes });
  assert.deepEqual(sameBytes.snapshotBytes, base.snapshotBytes);
  assert.equal(sameBytes.snapshotDigest, base.snapshotDigest);
  assert.deepEqual(sameBytes.lockBytes, base.lockBytes);
  assert.equal(sameBytes.lockDigest, base.lockDigest);
});

// ---- 3. Negative controls: inheritance, collisions, cycles -------------------

test('inheritance violations fail closed with INHERITANCE_VIOLATION', () => {
  // Project relaxing maxConcurrency above organization ceiling
  const relaxed = makeValidSources();
  relaxed.set(
    'operation.yaml',
    enc(new TextDecoder().decode(relaxed.get('operation.yaml')!).replace('maxConcurrency: 4', 'maxConcurrency: 12')),
  );
  assertOperationsError(() => resolveOperations(relaxed), 'INHERITANCE_VIOLATION');

  // Package graph (depth 2: deploy -> ci -> vcs) exceeding maxPackageDepth: 1
  const vcs = makeBasePkg('vcs', '1.2.0');
  const ci = makeBasePkg('ci', '2.0.0', 'dependsOn:\n  vcs: 1.2.0');
  const deploy = makeBasePkg('deploy', '1.0.0', 'dependsOn:\n  ci: 2.0.0');
  const deepOp = [
    'apiVersion: operations/v1',
    'organization:',
    '  limits:',
    '    maxConcurrency: 4',
    '    maxPackageDepth: 1',
    'packages:',
    '  vcs:',
    '    version: 1.2.0',
    `    sha256: ${sha256(vcs)}`,
    '    relPath: packages/vcs.yaml',
    '    dependsOn: []',
    '  ci:',
    '    version: 2.0.0',
    `    sha256: ${sha256(ci)}`,
    '    relPath: packages/ci.yaml',
    '    dependsOn:',
    '      - vcs',
    '  deploy:',
    '    version: 1.0.0',
    `    sha256: ${sha256(deploy)}`,
    '    relPath: packages/deploy.yaml',
    '    dependsOn:',
    '      - ci',
    'projects: {}',
    '',
  ].join('\n');
  assertOperationsError(
    () =>
      resolveOperations(
        new Map([
          ['operation.yaml', enc(deepOp)],
          ['packages/vcs.yaml', enc(vcs)],
          ['packages/ci.yaml', enc(ci)],
          ['packages/deploy.yaml', enc(deploy)],
        ]),
      ),
    'INHERITANCE_VIOLATION',
  );

  // Project exceeding maxResourcesPerProject
  const tooManyResources = makeValidSources();
  tooManyResources.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(tooManyResources.get('operation.yaml')!)
        .replace(
          'maxResourcesPerProject: 4',
          'maxResourcesPerProject: 1',
        )
        .replace(
          '      - id: res-a\n        kind: dataset\n        spec:\n          tier: primary',
          '      - id: res-a\n        kind: dataset\n        spec:\n          tier: primary\n      - id: res-a2\n        kind: dataset\n        spec:\n          tier: extra',
        ),
    ),
  );
  assertOperationsError(() => resolveOperations(tooManyResources), 'INHERITANCE_VIOLATION');

  // Project exceeding maxBindingsPerProject
  const tooManyBindings = makeValidSources();
  tooManyBindings.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(tooManyBindings.get('operation.yaml')!)
        .replace('maxBindingsPerProject: 4', 'maxBindingsPerProject: 1')
        .replace(
          '      - id: bind-a\n        resourceId: res-a\n        packageRef: ci\n        exportName: check\n        routingScopeId: scope-a',
          '      - id: bind-a\n        resourceId: res-a\n        packageRef: ci\n        exportName: check\n        routingScopeId: scope-a\n      - id: bind-a2\n        resourceId: res-a\n        packageRef: vcs\n        exportName: check\n        routingScopeId: scope-a',
        ),
    ),
  );
  assertOperationsError(() => resolveOperations(tooManyBindings), 'INHERITANCE_VIOLATION');
});

test('collisions fail closed with COLLISION (and duplicate YAML keys with YAML_ERROR)', () => {
  // Duplicate resource ID
  const dupRes = makeValidSources();
  dupRes.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(dupRes.get('operation.yaml')!)
        .replace(
          '      - id: res-a\n        kind: dataset\n        spec:\n          tier: primary',
          '      - id: res-a\n        kind: dataset\n        spec:\n          tier: primary\n      - id: res-a\n        kind: dataset\n        spec:\n          tier: dup',
        ),
    ),
  );
  assertOperationsError(() => resolveOperations(dupRes), 'COLLISION');

  // Duplicate binding ID
  const dupBind = makeValidSources();
  dupBind.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(dupBind.get('operation.yaml')!)
        .replace(
          '      - id: bind-a\n        resourceId: res-a\n        packageRef: ci\n        exportName: check\n        routingScopeId: scope-a',
          '      - id: bind-a\n        resourceId: res-a\n        packageRef: ci\n        exportName: check\n        routingScopeId: scope-a\n      - id: bind-a\n        resourceId: res-a\n        packageRef: vcs\n        exportName: check\n        routingScopeId: scope-a',
        ),
    ),
  );
  assertOperationsError(() => resolveOperations(dupBind), 'COLLISION');

  // Duplicate routingScope ID
  const dupScope = makeValidSources();
  dupScope.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(dupScope.get('operation.yaml')!)
        .replace(
          '      - id: scope-a\n        partition: alpha:main\n        isolation: project',
          '      - id: scope-a\n        partition: alpha:main\n        isolation: project\n      - id: scope-a\n        partition: alpha:alt\n        isolation: project',
        ),
    ),
  );
  assertOperationsError(() => resolveOperations(dupScope), 'COLLISION');

  // Two packages sharing the same relPath
  const sharedRelPath = makeValidSources();
  const vcsText = new TextDecoder().decode(sharedRelPath.get('packages/vcs.yaml')!);
  sharedRelPath.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(sharedRelPath.get('operation.yaml')!)
        .replace(`sha256: ${sha256(new TextDecoder().decode(sharedRelPath.get('packages/ci.yaml')!))}`, `sha256: ${sha256(vcsText)}`)
        .replace('relPath: packages/ci.yaml', 'relPath: packages/vcs.yaml'),
    ),
  );
  assertOperationsError(() => resolveOperations(sharedRelPath), 'COLLISION');

  // File-prefix path collision
  assertOperationsError(() => assertNoPathPrefixCollisions(['packages/a', 'packages/a/b.yaml']), 'COLLISION');

  // Duplicate YAML keys
  assertOperationsError(
    () => parseStrictOperationsYaml(enc('apiVersion: operations/v1\napiVersion: operations/v1\n'), 'operation.yaml'),
    'YAML_ERROR',
  );
});

test('dependency cycles (self, 2-cycle, 3-cycle) fail closed with CYCLE_DETECTED', () => {
  const buildCycle = (edges: Record<string, string[]>): Map<string, Uint8Array> => {
    const map = new Map<string, Uint8Array>();
    const pkgLines: string[] = [];
    for (const [name, deps] of Object.entries(edges)) {
      const depBlock = deps.length > 0 ? `dependsOn:\n${deps.map((d) => `  ${d}: 1.0.0`).join('\n')}` : '';
      const body = makeBasePkg(name, '1.0.0', depBlock);
      const rel = `packages/${name}.yaml`;
      map.set(rel, enc(body));
      pkgLines.push(
        `  ${name}:`,
        '    version: 1.0.0',
        `    sha256: ${sha256(body)}`,
        `    relPath: ${rel}`,
        deps.length > 0 ? `    dependsOn:\n${deps.map((d) => `      - ${d}`).join('\n')}` : '    dependsOn: []',
      );
    }
    const op = [
      'apiVersion: operations/v1',
      'organization:',
      '  limits:',
      '    maxConcurrency: 4',
      'packages:',
      ...pkgLines,
      'projects: {}',
      '',
    ].join('\n');
    map.set('operation.yaml', enc(op));
    return map;
  };

  assertOperationsError(() => resolveOperations(buildCycle({ a: ['a'] })), 'CYCLE_DETECTED');
  assertOperationsError(() => resolveOperations(buildCycle({ a: ['b'], b: ['a'] })), 'CYCLE_DETECTED');
  assertOperationsError(() => resolveOperations(buildCycle({ a: ['b'], b: ['c'], c: ['a'] })), 'CYCLE_DETECTED');
});

// ---- 4. Negative controls: paths, symlinks, YAML traps, unsafe fields, secrets

test('forbidden paths, path escapes, absolute paths, and symlinks fail closed', () => {
  assertOperationsError(() => assertSafeOperationsRelPath('../escape.yaml'), 'PATH_ESCAPE');
  assertOperationsError(() => assertSafeOperationsRelPath('./rel.yaml'), 'PATH_ESCAPE');
  assertOperationsError(() => assertSafeOperationsRelPath('a/../b.yaml'), 'PATH_ESCAPE');

  assertOperationsError(() => assertSafeOperationsRelPath('packages\\a.yaml'), 'FORBIDDEN_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('.git/config'), 'FORBIDDEN_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('.owenloop/state.db'), 'FORBIDDEN_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('.ssh/id_ed25519'), 'FORBIDDEN_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('node_modules/pkg/op.yaml'), 'FORBIDDEN_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('packages//dup.yaml'), 'FORBIDDEN_PATH');

  assertOperationsError(() => assertSafeOperationsRelPath('/etc/passwd'), 'ABSOLUTE_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('~/secret.yaml'), 'ABSOLUTE_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('C:\\Users\\alice\\op.yaml'), 'ABSOLUTE_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('\\\\server\\share\\op.yaml'), 'ABSOLUTE_PATH');
  assertOperationsError(() => assertSafeOperationsRelPath('file:///tmp/op.yaml'), 'ABSOLUTE_PATH');

  assertOperationsError(() => assertPortableOutput({ note: '/Users/alice/work' }), 'ABSOLUTE_PATH');
  assertOperationsError(() => assertPortableOutput({ note: 'C:\\Users\\alice\\work' }), 'ABSOLUTE_PATH');
  assertOperationsError(() => assertPortableOutput({ note: 'ref C:/Users/alice/work' }), 'ABSOLUTE_PATH');
  assertOperationsError(() => assertPortableOutput({ note: '~/private' }), 'ABSOLUTE_PATH');
  const embeddedWinPath = makeValidSources();
  embeddedWinPath.set(
    'operation.yaml',
    enc(new TextDecoder().decode(embeddedWinPath.get('operation.yaml')!).replace('tier: primary', 'tier: "ref C:/Users/alice/work"')),
  );
  assertOperationsError(() => resolveOperations(embeddedWinPath), 'ABSOLUTE_PATH');

  // Symlinked file, symlinked parent directory, and symlinked root directory
  const tmpDir = mkdtempSync(join(tmpdir(), 'owenloop-ops-symlink-'));
  try {
    const realDir = join(tmpDir, 'real');
    cpSync(WORKBOOK_FIXTURE, realDir, { recursive: true });

    // Symlinked operations root directory (both bare and with trailing slash)
    const symRoot = join(tmpDir, 'sym-root');
    symlinkSync(realDir, symRoot);
    assertOperationsError(() => validateOperations(symRoot), 'SYMLINK_REFUSED');
    assertOperationsError(() => validateOperations(`${symRoot}/`), 'SYMLINK_REFUSED');
    assertOperationsError(() => previewOperations(`${symRoot}/`), 'SYMLINK_REFUSED');

    // Symlinked package file
    const symFileDir = join(tmpDir, 'sym-file');
    cpSync(WORKBOOK_FIXTURE, symFileDir, { recursive: true });
    const outsidePkg = join(tmpDir, 'outside.yaml');
    writeFileSync(outsidePkg, readFileSync(join(WORKBOOK_FIXTURE, 'packages', 'sheets.yaml')));
    rmSync(join(symFileDir, 'packages', 'sheets.yaml'));
    symlinkSync(outsidePkg, join(symFileDir, 'packages', 'sheets.yaml'));
    assertOperationsError(() => validateOperations(symFileDir), 'SYMLINK_REFUSED');

    // Symlinked parent directory
    const symParentDir = join(tmpDir, 'sym-parent');
    mkdirSync(symParentDir, { recursive: true });
    writeFileSync(join(symParentDir, 'operation.yaml'), readFileSync(join(WORKBOOK_FIXTURE, 'operation.yaml')));
    symlinkSync(join(realDir, 'packages'), join(symParentDir, 'packages'));
    assertOperationsError(() => validateOperations(symParentDir), 'SYMLINK_REFUSED');

    // Symlinked lockfile
    const symLockDir = join(tmpDir, 'sym-lock');
    cpSync(WORKBOOK_FIXTURE, symLockDir, { recursive: true });
    const outsideLock = join(tmpDir, 'outside.lock');
    writeFileSync(outsideLock, readFileSync(join(WORKBOOK_FIXTURE, 'operations.lock')));
    rmSync(join(symLockDir, 'operations.lock'));
    symlinkSync(outsideLock, join(symLockDir, 'operations.lock'));
    assertOperationsError(() => validateOperations(symLockDir), 'SYMLINK_REFUSED');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('YAML traps, unsafe/unknown fields, and secrets fail closed with exact codes', () => {
  // YAML traps
  assertOperationsError(() => parseStrictOperationsYaml(enc('a: &x 1\nb: *x\n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(enc('<<:\n  a: 1\n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(enc('a: !!str hello\n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(enc('a: !custom hello\n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(enc('a: null\n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(enc('café: 1\n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(enc('a: "bad\u0007bell"\n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(enc('   \n'), 'operation.yaml'), 'YAML_ERROR');
  assertOperationsError(() => parseStrictOperationsYaml(new Uint8Array([0xff, 0xfe]), 'operation.yaml'), 'YAML_ERROR');

  // Prototype keys
  assertOperationsError(() => parseStrictOperationsYaml(enc('__proto__:\n  polluted: true\n'), 'operation.yaml'), 'UNSAFE_FIELD');
  assertOperationsError(() => parseStrictOperationsYaml(enc('constructor: bad\n'), 'operation.yaml'), 'UNSAFE_FIELD');
  assertOperationsError(() => parseStrictOperationsYaml(enc('prototype: bad\n'), 'operation.yaml'), 'UNSAFE_FIELD');

  // Execution keys
  for (const execKey of ['command', 'script', 'shell', 'worker', 'env', 'exec']) {
    const src = makeValidSources();
    src.set(
      'operation.yaml',
      enc(new TextDecoder().decode(src.get('operation.yaml')!).replace('tier: primary', `tier: primary\n          ${execKey}: echo`)),
    );
    assertOperationsError(() => resolveOperations(src), 'UNSAFE_FIELD');
  }

  // Unknown extra field in operation.yaml
  const extraOp = makeValidSources();
  extraOp.set('operation.yaml', enc(`${new TextDecoder().decode(extraOp.get('operation.yaml')!)}extraRootField: 123\n`));
  assertOperationsError(() => resolveOperations(extraOp), 'UNKNOWN_FIELD');

  // Unknown extra field in operations.lock
  const base = resolveOperations(makeValidSources());
  const badLock = JSON.parse(new TextDecoder().decode(base.lockBytes)) as Record<string, unknown>;
  badLock.unexpectedLockKey = true;
  assertOperationsError(
    () => resolveOperations(makeValidSources(), { lockBytes: enc(JSON.stringify(badLock)) }),
    'UNKNOWN_FIELD',
  );

  // Secret keys (including dotted and acronym-prefixed forms) and prefixed secret values
  for (const keyName of [
    'api_key',
    'apiKey',
    'token',
    'password',
    'clientSecret',
    'db.password',
    'api.token',
    'aws.secret',
    'auth.header',
    'DBPassword',
  ]) {
    assertOperationsError(() => assertPortableOutput({ [keyName]: 'placeholder' }), 'SECRET_DETECTED');
    const src = makeValidSources();
    src.set(
      'operation.yaml',
      enc(new TextDecoder().decode(src.get('operation.yaml')!).replace('tier: primary', `tier: primary\n          ${keyName}: placeholder`)),
    );
    assertOperationsError(() => resolveOperations(src), 'SECRET_DETECTED');
  }
  for (const secretVal of [
    'ghp_1234567890abcdef1234567890',
    'sk-proj-1234567890abcdef',
    'AKIAIOSFODNN7EXAMPLE',
    '-----BEGIN PRIVATE KEY-----',
    'Bearer some-jwt-token-value',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890',
  ]) {
    assertOperationsError(() => assertPortableOutput({ label: secretVal }), 'SECRET_DETECTED');
  }
});

// ---- 5. Negative controls: stale locks, version conflicts, missing refs, cross-project

test('stale locks fail closed with STALE_LOCK', () => {
  const sources = makeValidSources();
  const compiled = resolveOperations(sources);
  const lockObj = JSON.parse(new TextDecoder().decode(compiled.lockBytes)) as {
    apiVersion: string;
    sources: Record<string, string>;
    packages: Record<string, { version: string; digest: string; deps: string[] }>;
    snapshotDigest: string;
  };

  // Tampered source bytes
  const modifiedSources = makeValidSources();
  modifiedSources.set(
    'operation.yaml',
    enc(`${new TextDecoder().decode(modifiedSources.get('operation.yaml')!)}# comment\n`),
  );
  assertOperationsError(() => resolveOperations(modifiedSources, { lockBytes: compiled.lockBytes }), 'STALE_LOCK');

  // Extra source in lock
  const extraSrcLock = structuredClone(lockObj);
  extraSrcLock.sources['packages/extra.yaml'] = 'a'.repeat(64);
  assertOperationsError(() => resolveOperations(sources, { lockBytes: enc(JSON.stringify(extraSrcLock)) }), 'STALE_LOCK');

  // Missing source in lock
  const missingSrcLock = structuredClone(lockObj);
  delete missingSrcLock.sources['packages/vcs.yaml'];
  assertOperationsError(() => resolveOperations(sources, { lockBytes: enc(JSON.stringify(missingSrcLock)) }), 'STALE_LOCK');

  // Mutated package digest in lock
  const mutatedDigestLock = structuredClone(lockObj);
  mutatedDigestLock.packages['vcs@1.2.0']!.digest = 'b'.repeat(64);
  assertOperationsError(() => resolveOperations(sources, { lockBytes: enc(JSON.stringify(mutatedDigestLock)) }), 'STALE_LOCK');

  // Mutated package deps in lock
  const mutatedDepsLock = structuredClone(lockObj);
  mutatedDepsLock.packages['ci@2.0.0']!.deps = [];
  assertOperationsError(() => resolveOperations(sources, { lockBytes: enc(JSON.stringify(mutatedDepsLock)) }), 'STALE_LOCK');

  // Tampered snapshotDigest in lock
  const badSnapLock = structuredClone(lockObj);
  badSnapLock.snapshotDigest = 'c'.repeat(64);
  assertOperationsError(() => resolveOperations(sources, { lockBytes: enc(JSON.stringify(badSnapLock)) }), 'STALE_LOCK');
});

test('version conflicts fail closed with VERSION_CONFLICT', () => {
  // Non-canonical SemVer (quoted so YAML parses as string, not float)
  for (const badVer of ['"v1.2.0"', '"^1.2.0"', '"1.2"']) {
    const src = makeValidSources();
    src.set('operation.yaml', enc(new TextDecoder().decode(src.get('operation.yaml')!).replace('version: 1.2.0', `version: ${badVer}`)));
    assertOperationsError(() => resolveOperations(src), 'VERSION_CONFLICT');
  }

  // Package file version disagrees with operation.yaml declaration
  const mismatchedPkg = makeBasePkg('vcs', '1.2.1');
  const mismatchSources = makeValidSources();
  mismatchSources.set('packages/vcs.yaml', enc(mismatchedPkg));
  mismatchSources.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(mismatchSources.get('operation.yaml')!)
        .replace(sha256(makeBasePkg('vcs', '1.2.0')), sha256(mismatchedPkg)),
    ),
  );
  assertOperationsError(() => resolveOperations(mismatchSources), 'VERSION_CONFLICT');

  // Transitive dependency version conflict
  const conflictCi = makeBasePkg('ci', '2.0.0', 'dependsOn:\n  vcs: 1.9.0');
  const depConflictSources = makeValidSources();
  depConflictSources.set('packages/ci.yaml', enc(conflictCi));
  depConflictSources.set(
    'operation.yaml',
    enc(
      new TextDecoder()
        .decode(depConflictSources.get('operation.yaml')!)
        .replace(sha256(makeBasePkg('ci', '2.0.0', 'dependsOn:\n  vcs: 1.2.0')), sha256(conflictCi)),
    ),
  );
  assertOperationsError(() => resolveOperations(depConflictSources), 'VERSION_CONFLICT');

  // Lockfile pins a conflicting package version
  const sources = makeValidSources();
  const compiled = resolveOperations(sources);
  const versionLock = JSON.parse(new TextDecoder().decode(compiled.lockBytes)) as {
    apiVersion: string;
    sources: Record<string, string>;
    packages: Record<string, { version: string; digest: string; deps: string[] }>;
    snapshotDigest: string;
  };
  const vcsLocked = versionLock.packages['vcs@1.2.0']!;
  delete versionLock.packages['vcs@1.2.0'];
  versionLock.packages['vcs@1.1.0'] = { ...vcsLocked, version: '1.1.0' };
  assertOperationsError(() => resolveOperations(sources, { lockBytes: enc(JSON.stringify(versionLock)) }), 'VERSION_CONFLICT');
});

test('missing references fail closed with MISSING_REFERENCE', () => {
  // Missing operation.yaml
  assertOperationsError(() => resolveOperations(new Map()), 'MISSING_REFERENCE');

  // Missing package file
  const noPkgFile = makeValidSources();
  noPkgFile.delete('packages/vcs.yaml');
  assertOperationsError(() => resolveOperations(noPkgFile), 'MISSING_REFERENCE');

  // Missing dependsOn package
  const badDep = makeValidSources();
  badDep.set('operation.yaml', enc(new TextDecoder().decode(badDep.get('operation.yaml')!).replace('- vcs', '- ghost-pkg')));
  assertOperationsError(() => resolveOperations(badDep), 'MISSING_REFERENCE');

  // Missing binding resourceId
  const badResRef = makeValidSources();
  badResRef.set('operation.yaml', enc(new TextDecoder().decode(badResRef.get('operation.yaml')!).replace('resourceId: res-a', 'resourceId: unknown-res')));
  assertOperationsError(() => resolveOperations(badResRef), 'MISSING_REFERENCE');

  // Missing binding routingScopeId
  const badScopeRef = makeValidSources();
  badScopeRef.set('operation.yaml', enc(new TextDecoder().decode(badScopeRef.get('operation.yaml')!).replace('routingScopeId: scope-a', 'routingScopeId: unknown-scope')));
  assertOperationsError(() => resolveOperations(badScopeRef), 'MISSING_REFERENCE');

  // Missing binding packageRef (including Object.prototype property name 'constructor')
  const badPkgRef = makeValidSources();
  badPkgRef.set('operation.yaml', enc(new TextDecoder().decode(badPkgRef.get('operation.yaml')!).replace('packageRef: ci', 'packageRef: unknown-pkg')));
  assertOperationsError(() => resolveOperations(badPkgRef), 'MISSING_REFERENCE');

  const protoPkgRef = makeValidSources();
  protoPkgRef.set('operation.yaml', enc(new TextDecoder().decode(protoPkgRef.get('operation.yaml')!).replace('packageRef: ci', 'packageRef: constructor')));
  assertOperationsError(() => resolveOperations(protoPkgRef), 'MISSING_REFERENCE');

  // Missing binding exportName
  const badExportRef = makeValidSources();
  badExportRef.set('operation.yaml', enc(new TextDecoder().decode(badExportRef.get('operation.yaml')!).replace('exportName: check', 'exportName: unknown-export')));
  assertOperationsError(() => resolveOperations(badExportRef), 'MISSING_REFERENCE');

  // Explicit --lock pointing to absent file (API and CLI)
  assertOperationsError(() => validateOperations(WORKBOOK_FIXTURE, { lockRelPath: 'does-not-exist.lock' }), 'MISSING_REFERENCE');
  assert.throws(
    () => execFileSync('node', [BIN_PATH, 'operations', 'validate', WORKBOOK_FIXTURE, '--lock', 'does-not-exist.lock'], { stdio: 'pipe' }),
    (err: unknown) => {
      const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
      return stderr.includes('[MISSING_REFERENCE]');
    },
  );
});

test('cross-project expansion fails closed with CROSS_PROJECT_EXPANSION', () => {
  // Wildcard ProjectKey
  const wildKey = makeValidSources();
  wildKey.set('operation.yaml', enc(new TextDecoder().decode(wildKey.get('operation.yaml')!).replace('  beta:', '  "*":')));
  assertOperationsError(() => resolveOperations(wildKey), 'CROSS_PROJECT_EXPANSION');

  // Path-like ProjectKey
  const slashKey = makeValidSources();
  slashKey.set('operation.yaml', enc(new TextDecoder().decode(slashKey.get('operation.yaml')!).replace('  beta:', '  "alpha/beta":')));
  assertOperationsError(() => resolveOperations(slashKey), 'CROSS_PROJECT_EXPANSION');

  // Non-project routingScope isolation
  const orgIsolation = makeValidSources();
  orgIsolation.set(
    'operation.yaml',
    enc(new TextDecoder().decode(orgIsolation.get('operation.yaml')!).replace('isolation: project', 'isolation: organization')),
  );
  assertOperationsError(() => resolveOperations(orgIsolation), 'CROSS_PROJECT_EXPANSION');

  // Wildcard partition
  const wildPartition = makeValidSources();
  wildPartition.set(
    'operation.yaml',
    enc(new TextDecoder().decode(wildPartition.get('operation.yaml')!).replace('partition: alpha:main', 'partition: "alpha:*"')),
  );
  assertOperationsError(() => resolveOperations(wildPartition), 'CROSS_PROJECT_EXPANSION');

  // RoutingScope partition targeting peer project
  const peerPartition = makeValidSources();
  peerPartition.set(
    'operation.yaml',
    enc(new TextDecoder().decode(peerPartition.get('operation.yaml')!).replace('partition: beta:main', 'partition: alpha:main')),
  );
  assertOperationsError(() => resolveOperations(peerPartition), 'CROSS_PROJECT_EXPANSION');

  // Binding referencing another project's resourceId
  const crossRes = makeValidSources();
  crossRes.set(
    'operation.yaml',
    enc(new TextDecoder().decode(crossRes.get('operation.yaml')!).replace('resourceId: res-b', 'resourceId: res-a')),
  );
  assertOperationsError(() => resolveOperations(crossRes), 'CROSS_PROJECT_EXPANSION');

  // Binding referencing another project's routingScopeId
  const crossScope = makeValidSources();
  crossScope.set(
    'operation.yaml',
    enc(new TextDecoder().decode(crossScope.get('operation.yaml')!).replace('routingScopeId: scope-b', 'routingScopeId: scope-a')),
  );
  assertOperationsError(() => resolveOperations(crossScope), 'CROSS_PROJECT_EXPANSION');
});

// ---- 6. Operations core/vendor boundary guard --------------------------------

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('src/operations/** enforces core import and vendor-vocabulary boundaries', () => {
  const opsDir = join(REPO_ROOT, 'src', 'operations');
  const files = listTsFiles(opsDir);
  assert.ok(files.length >= 6, 'expected all src/operations/*.ts modules');

  const FORBIDDEN_IMPORT = /(?:from|import)\s+['"](?:(?:\.\.\/)+|\.\/)(hub|cli|add|untar|store|engine|defs)\.ts['"]/;
  const BANNED_TERMS: readonly RegExp[] = [
    /\bclaude\b/i,
    /\banthropic\b/i,
    /\bsonnet\b/i,
    /\bopus\b/i,
    /\bhaiku\b/i,
    /\bopenai\b/i,
    /\bgpt-/i,
    /\bclaude[ -]code\b/i,
  ];

  const violations: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const imp = line.match(FORBIDDEN_IMPORT);
      if (imp) violations.push(`${file}:${idx + 1}: forbidden import '${imp[1]}.ts'`);
      for (const term of BANNED_TERMS) {
        const hit = line.match(term);
        if (hit) violations.push(`${file}:${idx + 1}: banned vendor term '${hit[0]}'`);
      }
    });
  }
  assert.deepEqual(violations, []);
});
