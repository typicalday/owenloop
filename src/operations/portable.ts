import { canonicalBundleFilePrefix, canonicalBundlePathViolation } from '../archive.ts';
import { compareStoreText } from '../store/types.ts';
import { OperationsError } from './types.ts';

const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]/;

const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '.git',
  '.owenloop',
  '.ssh',
  '.aws',
  '.gnupg',
  '.env',
  'node_modules',
]);

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const EXECUTION_KEYS: ReadonlySet<string> = new Set([
  'command',
  'cmd',
  'script',
  'shell',
  'exec',
  'entrypoint',
  'args',
  'argv',
  'env',
  'worker',
  'interpreter',
  'eval',
  'run',
  'hook',
  'hooks',
]);

const SECRET_KEY_RE = /(?:^|[_.-])(secret|token|password|passwd|pwd|credential|credentials|apikey|api_key|private_key|privatekey|access_key|accesskey|client_secret|auth|authorization|bearer|cookie|session_token|signing_key|pem)(?:$|[_.-])/i;

// Prefixed secret detectors intentionally omit generic entropy heuristics so
// lowercase 64-hex SHA-256 digests never trigger false positives.
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /^Bearer\s+\S+/i,
  /^Basic\s+[A-Za-z0-9+/=]{8,}/i,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/,
];

function isAbsoluteMachinePath(value: string): boolean {
  if (value.startsWith('/')) return true;
  if (value.startsWith('~/') || value.startsWith('~\\')) return true;
  if (value.startsWith('\\\\')) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^file:\/\//i.test(value)) return true;
  if (/\/(?:Users|home)\/[^\s/]+/.test(value)) return true;
  if (/[A-Za-z]:[\\/]Users[\\/][^\s\\/]+/i.test(value)) return true;
  return false;
}

function isAbsoluteRelPath(relPath: string): boolean {
  if (/^[\\/]/.test(relPath)) return true;
  if (/^[A-Za-z]:/.test(relPath)) return true;
  if (/^~[\\/]/.test(relPath)) return true;
  if (/^file:\/\//i.test(relPath)) return true;
  return false;
}

function isSecretKeyName(key: string): boolean {
  const normalized = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return SECRET_KEY_RE.test(normalized);
}

function matchesSecretValue(value: string): boolean {
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(value)) return true;
  }
  return false;
}

function formatContext(sourceLabel: string | undefined, fieldPath: readonly string[] | undefined): string {
  const field = fieldPath && fieldPath.length > 0 ? fieldPath.join('.') : undefined;
  if (sourceLabel !== undefined && field !== undefined) return `${sourceLabel}:${field}`;
  if (sourceLabel !== undefined) return sourceLabel;
  if (field !== undefined) return field;
  return 'operations';
}

export function assertSafeOperationsRelPath(
  relPath: string,
  sourceLabel?: string,
  fieldPath?: readonly string[],
): void {
  const details = {
    ...(sourceLabel === undefined ? {} : { source: sourceLabel }),
    ...(fieldPath === undefined ? {} : { fieldPath }),
  };
  const ctx = formatContext(sourceLabel, fieldPath);

  if (relPath.length === 0 || relPath !== relPath.trim()) {
    throw new OperationsError('FORBIDDEN_PATH', `${ctx}: relative path must be non-empty without surrounding whitespace`, details);
  }
  if (isAbsoluteRelPath(relPath)) {
    throw new OperationsError('ABSOLUTE_PATH', `${ctx}: absolute path '${relPath}' is forbidden`, details);
  }

  const violation = canonicalBundlePathViolation(relPath);
  if (violation !== undefined) {
    if (violation.includes("'.' or '..'")) {
      throw new OperationsError('PATH_ESCAPE', `${ctx}: path '${relPath}' ${violation}`, details);
    }
    throw new OperationsError('FORBIDDEN_PATH', `${ctx}: path '${relPath}' ${violation}`, details);
  }

  if (relPath.includes('//') || relPath.endsWith('/')) {
    throw new OperationsError('FORBIDDEN_PATH', `${ctx}: path '${relPath}' contains empty path segments`, details);
  }
  if (NON_PRINTABLE_ASCII_RE.test(relPath)) {
    throw new OperationsError('FORBIDDEN_PATH', `${ctx}: path '${relPath}' must contain printable ASCII only`, details);
  }

  for (const segment of relPath.split('/')) {
    const lower = segment.toLowerCase();
    if (FORBIDDEN_PATH_SEGMENTS.has(lower) || lower.startsWith('.env.')) {
      throw new OperationsError('FORBIDDEN_PATH', `${ctx}: forbidden path segment '${segment}' in '${relPath}'`, details);
    }
  }
}

export function assertNoPathPrefixCollisions(relPaths: readonly string[]): void {
  const sorted = [...relPaths].sort(compareStoreText);
  const seen = new Set<string>();
  for (const relPath of sorted) {
    if (seen.has(relPath)) {
      throw new OperationsError('COLLISION', `duplicate source path '${relPath}'`);
    }
    const prefix = canonicalBundleFilePrefix(relPath, seen);
    if (prefix !== undefined) {
      throw new OperationsError(
        'COLLISION',
        `path '${relPath}' collides with file prefix '${prefix}'`,
      );
    }
    seen.add(relPath);
  }
}

export function assertPortableValue(
  value: unknown,
  sourceLabel?: string,
  fieldPath: readonly string[] = [],
): void {
  if (typeof value === 'string') {
    const ctx = formatContext(sourceLabel, fieldPath);
    const details = {
      ...(sourceLabel === undefined ? {} : { source: sourceLabel }),
      fieldPath,
    };
    if (matchesSecretValue(value)) {
      throw new OperationsError('SECRET_DETECTED', `${ctx}: embedded credential or secret literal is forbidden`, details);
    }
    if (isAbsoluteMachinePath(value)) {
      throw new OperationsError('ABSOLUTE_PATH', `${ctx}: absolute machine path '${value}' is forbidden`, details);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertPortableValue(value[i], sourceLabel, [...fieldPath, String(i)]);
    }
    return;
  }

  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const nextPath = [...fieldPath, key];
      const ctx = formatContext(sourceLabel, nextPath);
      const details = {
        ...(sourceLabel === undefined ? {} : { source: sourceLabel }),
        fieldPath: nextPath,
      };
      if (PROTOTYPE_KEYS.has(key)) {
        throw new OperationsError('UNSAFE_FIELD', `${ctx}: unsafe prototype key '${key}' is forbidden`, details);
      }
      if (EXECUTION_KEYS.has(key.toLowerCase())) {
        throw new OperationsError('UNSAFE_FIELD', `${ctx}: execution key '${key}' is forbidden in operations/v1`, details);
      }
      if (isSecretKeyName(key)) {
        throw new OperationsError('SECRET_DETECTED', `${ctx}: credential/secret field '${key}' is forbidden in operations/v1`, details);
      }
      assertPortableValue((value as Record<string, unknown>)[key], sourceLabel, nextPath);
    }
  }
}

export function assertPortableOutput(value: unknown, sourceLabel?: string): void {
  assertPortableValue(value, sourceLabel, []);
}
