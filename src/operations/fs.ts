import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readRegularFileNoFollow } from '../install.ts';
import { assertSafeOperationsRelPath } from './portable.ts';
import { resolveOperations } from './resolve.ts';
import { OPERATIONS_API_VERSION, OperationsError } from './types.ts';
import type {
  OperationsFsOptions,
  PreviewOperationsResult,
  ValidateOperationsResult,
} from './types.ts';
import { parseStrictOperationsYaml } from './yaml.ts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNoSymlinkComponentsUnderRoot(rootAbs: string, relPath: string): string {
  assertSafeOperationsRelPath(relPath, relPath);
  const segments = relPath.split('/');
  let current = rootAbs;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    current = join(current, segment);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st === undefined) {
      return join(rootAbs, ...segments);
    }
    if (st.isSymbolicLink()) {
      throw new OperationsError(
        'SYMLINK_REFUSED',
        `refusing symlink component '${segment}' while reading '${relPath}'`,
        { source: relPath },
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new OperationsError(
        'FORBIDDEN_PATH',
        `expected directory at component '${segment}' in '${relPath}'`,
        { source: relPath },
      );
    }
  }
  return current;
}

function readOperationsFileNoFollow(rootAbs: string, relPath: string): Uint8Array | undefined {
  const fullPath = assertNoSymlinkComponentsUnderRoot(rootAbs, relPath);
  try {
    return readRegularFileNoFollow(fullPath, relPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('symlink')) {
      throw new OperationsError('SYMLINK_REFUSED', message, { source: relPath });
    }
    if (message.includes('not a regular file')) {
      throw new OperationsError('FORBIDDEN_PATH', message, { source: relPath });
    }
    throw err;
  }
}

export function loadOperationsDirectory(
  dirPath: string,
  opts?: OperationsFsOptions,
): { sources: Map<string, Uint8Array>; lockBytes?: Uint8Array } {
  // Resolve first so a trailing slash on a symlinked root is stripped before lstatSync.
  const rootAbs = resolve(dirPath);
  const dirStat = lstatSync(rootAbs, { throwIfNoEntry: false });
  if (dirStat === undefined) {
    throw new OperationsError('MISSING_REFERENCE', `operations directory '${dirPath}' does not exist`);
  }
  if (dirStat.isSymbolicLink()) {
    throw new OperationsError('SYMLINK_REFUSED', `refusing symlinked operations directory '${dirPath}'`);
  }
  if (!dirStat.isDirectory()) {
    throw new OperationsError('FORBIDDEN_PATH', `operations path '${dirPath}' is not a directory`);
  }

  const sources = new Map<string, Uint8Array>();

  const entryBytes = readOperationsFileNoFollow(rootAbs, 'operation.yaml');
  if (entryBytes === undefined) {
    throw new OperationsError('MISSING_REFERENCE', `missing 'operation.yaml' in '${dirPath}'`, {
      source: 'operation.yaml',
    });
  }
  sources.set('operation.yaml', entryBytes);

  const rawEntry = parseStrictOperationsYaml(entryBytes, 'operation.yaml');
  if (isPlainRecord(rawEntry) && isPlainRecord(rawEntry.packages)) {
    for (const [pkgName, pkgDecl] of Object.entries(rawEntry.packages)) {
      if (!isPlainRecord(pkgDecl) || typeof pkgDecl.relPath !== 'string') continue;
      assertSafeOperationsRelPath(pkgDecl.relPath, 'operation.yaml', ['packages', pkgName, 'relPath']);
      if (sources.has(pkgDecl.relPath)) continue;
      const pkgBytes = readOperationsFileNoFollow(rootAbs, pkgDecl.relPath);
      if (pkgBytes !== undefined) {
        sources.set(pkgDecl.relPath, pkgBytes);
      }
    }
  }

  if (opts?.lockRelPath !== undefined) {
    assertSafeOperationsRelPath(opts.lockRelPath, opts.lockRelPath);
    const lockBytes = readOperationsFileNoFollow(rootAbs, opts.lockRelPath);
    if (lockBytes === undefined) {
      throw new OperationsError('MISSING_REFERENCE', `missing lockfile '${opts.lockRelPath}'`, {
        source: opts.lockRelPath,
      });
    }
    return { sources, lockBytes };
  }

  const defaultLockBytes = readOperationsFileNoFollow(rootAbs, 'operations.lock');
  return defaultLockBytes === undefined ? { sources } : { sources, lockBytes: defaultLockBytes };
}

export function validateOperations(
  dirPath: string,
  opts?: OperationsFsOptions,
): ValidateOperationsResult {
  const { sources, lockBytes } = loadOperationsDirectory(dirPath, opts);
  const resolved = resolveOperations(sources, lockBytes === undefined ? undefined : { lockBytes });
  return {
    valid: true,
    apiVersion: OPERATIONS_API_VERSION,
    snapshotDigest: resolved.snapshotDigest,
    lockDigest: resolved.lockDigest,
    sources: resolved.lock.sources,
  };
}

export function previewOperations(
  dirPath: string,
  opts?: OperationsFsOptions,
): PreviewOperationsResult {
  const { sources, lockBytes } = loadOperationsDirectory(dirPath, opts);
  const resolved = resolveOperations(sources, lockBytes === undefined ? undefined : { lockBytes });
  return {
    apiVersion: OPERATIONS_API_VERSION,
    snapshotDigest: resolved.snapshotDigest,
    lockDigest: resolved.lockDigest,
    snapshot: resolved.snapshot,
    lock: resolved.lock,
    snapshotBytes: resolved.snapshotBytes,
    lockBytes: resolved.lockBytes,
  };
}
