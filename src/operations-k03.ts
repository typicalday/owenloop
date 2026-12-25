import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const OPERATIONS_K03_ERROR_CODES = [
  'SCHEMA_MISMATCH',
  'STALE_LOCK',
  'SECRET_DETECTED',
  'ABSOLUTE_PATH',
  'UNSUPPORTED_BINDING',
  'DENIED_LOCAL_PATH',
  'REVOKED_AUTH',
  'FORBIDDEN',
  'STALE_REVISION',
  'INCOMPATIBLE_HOST',
  'PORTABLE_OUTPUT_VIOLATION',
] as const;

export type OperationsK03ErrorCode = (typeof OPERATIONS_K03_ERROR_CODES)[number];

export class OperationsK03Error extends Error {
  readonly code: OperationsK03ErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: OperationsK03ErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'OperationsK03Error';
    this.code = code;
    if (details !== undefined) {
      this.details = Object.freeze({ ...details });
    }
  }
}

export const OPS_LOCAL_RESOURCE_KINDS = [
  'git_repo',
  'workbook',
  'artifact_store',
  'document',
] as const;

export type OpsLocalResourceKind = (typeof OPS_LOCAL_RESOURCE_KINDS)[number];

export const OPS_REMOTE_RESOURCE_KINDS = [
  'github_repo',
  'linear_project',
  'jira_project',
  'slack_channel',
  's3_bucket',
  'gcs_bucket',
  'http_endpoint',
  'webhook',
  'remote_service',
  'remote_resource',
] as const;

export type OpsRemoteResourceKind = (typeof OPS_REMOTE_RESOURCE_KINDS)[number];
export type OpsResourceKind = OpsLocalResourceKind | OpsRemoteResourceKind | (string & {});

export const SHA256_PREFIXED_RE = /^sha256:[0-9a-f]{64}$/;
export const K03_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const K03_RESOURCE_KIND_RE = /^[a-z][a-z0-9._-]{0,63}$/;

const LOCAL_RESOURCE_KIND_SET: ReadonlySet<string> = new Set(OPS_LOCAL_RESOURCE_KINDS);
const SUPPORTED_API_VERSIONS: ReadonlySet<string> = new Set(['operations/v1', 'operations/v2']);
const LOCK_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'apiVersion',
  'snapshotDigest',
  'sources',
  'packages',
]);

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

const SECRET_KEY_RE =
  /(?:^|[_.-])(secret|token|password|passwd|pwd|credential|credentials|apikey|api_key|private_key|privatekey|access_key|accesskey|client_secret|auth|authorization|bearer|cookie|session_token|signing_key|pem)(?:$|[_.-])/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bolp_[A-Za-z0-9_-]{8,}/,
  /\bmcpat_[A-Za-z0-9_-]{8,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+\S+/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

const EMBEDDED_ABS_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'`=:(,])~[\\/]/,
  /(?:^|[\s"'`=:(,])\\\\[^\s\\/]+/,
  /(?:^|[\s"'`=:(,])[A-Za-z]:[\\/][^\s"'`]+/,
  /file:\/\//i,
  /(?:^|[\s"'`=:(,])\/(?:Users|home|private\/var|var\/folders|tmp|etc|opt|root)\/[^\s"'`]+/,
];

export interface K03ResourceRequirement {
  readonly id: string;
  readonly kind: OpsResourceKind;
  readonly locality?: 'local' | 'remote';
  readonly relPath?: string;
  readonly spec?: Readonly<Record<string, unknown>>;
}

export interface K03HostRequirements {
  readonly capabilities?: readonly string[];
  readonly crews?: readonly string[];
  readonly scopes?: readonly string[];
  readonly requireCommandLane?: boolean;
  readonly resources?: readonly K03ResourceRequirement[];
}

export interface K03SnapshotV1 {
  readonly apiVersion: 'operations/v1' | 'operations/v2';
  readonly operation?: string;
  readonly project?: string;
  readonly organization?: Readonly<Record<string, unknown>>;
  readonly packages?: Readonly<Record<string, unknown>>;
  readonly projects?: Readonly<Record<string, unknown>>;
  readonly resources?: readonly K03ResourceRequirement[];
  readonly bindings?: readonly Readonly<Record<string, unknown>>[];
  readonly capabilities?: readonly string[];
  readonly crews?: readonly string[];
  readonly scopes?: readonly string[];
  readonly requireCommandLane?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export interface K03LockV1 {
  readonly apiVersion: 'operations/v1' | 'operations/v2';
  readonly snapshotDigest: string;
  readonly sources: Readonly<Record<string, string>>;
  readonly packages?: Readonly<Record<string, unknown>>;
}

export interface K03OperationsBundle {
  readonly snapshot: K03SnapshotV1;
  readonly lock: K03LockV1;
  readonly sources: ReadonlyMap<string, string>;
  readonly snapshotDigest: string;
  readonly lockDigest: string;
}

export interface PortableOperationPlan {
  readonly project: string;
  readonly operation: string;
  readonly uploadId: string;
  readonly previewId: string;
  readonly previewDigest: string;
  readonly snapshotDigest: string;
  readonly lockDigest: string;
  readonly expiresAt?: string;
  readonly currentRevision?: string | null;
  readonly summary?: Readonly<Record<string, unknown>>;
  readonly diff?: Readonly<Record<string, unknown>>;
  readonly changes?: readonly unknown[];
  readonly warnings?: readonly string[];
}

export interface PlanResult {
  readonly plan: PortableOperationPlan;
  readonly previewToken: string;
}

export interface PortableApplyReceipt {
  readonly project: string;
  readonly operation: string;
  readonly previewId: string;
  readonly approvalId: string;
  readonly idempotencyKey: string;
  readonly expectedPreviousRevision: string | null;
  readonly activeRevision: string;
  readonly activatedAt?: string;
  readonly status?: string;
}

export interface PortableRollbackReceipt {
  readonly project: string;
  readonly operation: string;
  readonly targetRevision: string;
  readonly expectedCurrentRevision: string;
  readonly activeRevision: string;
  readonly rolledBackAt?: string;
  readonly reason?: string;
  readonly status?: string;
}

export type HostResourceBindingEntry =
  | {
      readonly kind: 'local';
      readonly resourceKind: OpsLocalResourceKind;
      readonly localPath: string;
    }
  | {
      readonly kind: 'remote';
      readonly resourceKind: OpsResourceKind;
      readonly ref: string;
    };

export interface HostResourceBindingsV1 {
  readonly version: 1;
  readonly bindings: Readonly<Record<string, HostResourceBindingEntry>>;
}

export interface LoadK03OperationsBundleOptions {
  readonly snapshotRelPath?: string;
  readonly lockRelPath?: string;
}

export function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isSha256Prefixed(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PREFIXED_RE.test(value);
}

export function isOpsLocalResourceKind(value: unknown): value is OpsLocalResourceKind {
  return typeof value === 'string' && LOCAL_RESOURCE_KIND_SET.has(value);
}

export function isOpsResourceKind(value: unknown): value is OpsResourceKind {
  return typeof value === 'string' && K03_RESOURCE_KIND_RE.test(value);
}

export function sha256Prefixed(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function hasToJsonProperty(obj: object): boolean {
  if (Object.prototype.hasOwnProperty.call(obj, 'toJSON')) return true;
  if ('toJSON' in obj) return true;
  return false;
}

function assertPlainCanonicalObject(obj: object, label: string): void {
  if (hasToJsonProperty(obj)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}: objects exposing a toJSON property or method are forbidden`,
    );
  }
  const proto = Object.getPrototypeOf(obj) as object | null;
  if (proto !== Object.prototype && proto !== null) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}: non-plain object instances are forbidden`,
    );
  }
  for (const prop of Object.getOwnPropertyNames(obj)) {
    if (PROTOTYPE_KEYS.has(prop)) {
      throw new OperationsK03Error(
        'SCHEMA_MISMATCH',
        `${label}: forbidden prototype key '${prop}'`,
      );
    }
  }
}

function serializeCanonicalK03(value: unknown, seen: Set<object>, path: string): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `${path}: non-finite number is forbidden`);
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (kind === 'undefined') {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${path}: undefined value is forbidden`);
  }
  if (kind === 'function' || kind === 'symbol' || kind === 'bigint') {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${path}: unsupported value type '${kind}'`);
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${path}: circular structure is forbidden`);
  }
  if (hasToJsonProperty(obj)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${path}: objects exposing a toJSON property or method are forbidden`,
    );
  }

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        if (!(i in obj) || obj[i] === undefined) {
          throw new OperationsK03Error(
            'SCHEMA_MISMATCH',
            `${path}[${i}]: undefined array element is forbidden`,
          );
        }
        parts.push(serializeCanonicalK03(obj[i], seen, `${path}[${i}]`));
      }
      return `[${parts.join(',')}]`;
    }

    assertPlainCanonicalObject(obj, path);
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareUtf16);
    const entries: string[] = [];
    for (const key of keys) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw new OperationsK03Error('SCHEMA_MISMATCH', `${path}.${key}: forbidden prototype key`);
      }
      const propVal = record[key];
      if (propVal === undefined) continue;
      entries.push(`${JSON.stringify(key)}:${serializeCanonicalK03(propVal, seen, `${path}.${key}`)}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

export function canonicalJsonK03(value: unknown): string {
  return serializeCanonicalK03(value, new Set<object>(), '$');
}

export function digestK03Value(value: unknown): string {
  return sha256Prefixed(canonicalJsonK03(value));
}

function isAbsoluteMachinePathValue(value: string): boolean {
  if (value.startsWith('/')) return true;
  if (value.startsWith('~/') || value.startsWith('~\\')) return true;
  if (value.startsWith('\\\\')) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  if (/^file:\/\//i.test(value)) return true;
  for (const pattern of EMBEDDED_ABS_PATH_PATTERNS) {
    if (pattern.test(value)) return true;
  }
  return false;
}

function isAbsoluteRelPath(relPath: string): boolean {
  if (/^[\\/]/.test(relPath)) return true;
  if (/^[A-Za-z]:/.test(relPath)) return true;
  if (/^~(?:[\\/]|$)/.test(relPath)) return true;
  if (/^file:\/\//i.test(relPath)) return true;
  return false;
}

function isSecretKeyName(key: string): boolean {
  const normalized = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return SECRET_KEY_RE.test(normalized);
}

function matchesSecretLiteral(value: string): boolean {
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(value)) return true;
  }
  return false;
}

function formatCtx(label: string | undefined, fieldPath: readonly string[]): string {
  const suffix = fieldPath.length > 0 ? fieldPath.join('.') : undefined;
  if (label !== undefined && suffix !== undefined) return `${label}:${suffix}`;
  if (label !== undefined) return label;
  if (suffix !== undefined) return suffix;
  return 'operations-k03';
}

export function assertSafeK03RelPath(
  relPath: string,
  label = 'relPath',
): void {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath !== relPath.trim()) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}: relative path must be a non-empty trimmed string`,
    );
  }
  if (isAbsoluteRelPath(relPath)) {
    throw new OperationsK03Error(
      'ABSOLUTE_PATH',
      `${label}: absolute or home-relative path is forbidden`,
    );
  }
  if (relPath.includes('\\')) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}: backslash separators are forbidden in relative paths`,
    );
  }
  if (NON_PRINTABLE_ASCII_RE.test(relPath)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}: relative path must contain printable ASCII characters only`,
    );
  }
  if (relPath.includes('//') || relPath.endsWith('/')) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}: relative path contains empty segments or trailing slash`,
    );
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new OperationsK03Error(
        'SCHEMA_MISMATCH',
        `${label}: path traversal or empty segment '${segment}' is forbidden`,
      );
    }
    const lower = segment.toLowerCase();
    if (FORBIDDEN_PATH_SEGMENTS.has(lower) || lower.startsWith('.env.')) {
      throw new OperationsK03Error(
        'SCHEMA_MISMATCH',
        `${label}: forbidden path segment '${segment}'`,
      );
    }
  }
}

export function assertNoK03PathPrefixCollisions(relPaths: readonly string[]): void {
  const sorted = [...relPaths].sort(compareUtf16);
  const seen = new Set<string>();
  for (const relPath of sorted) {
    assertSafeK03RelPath(relPath, 'sources');
    if (seen.has(relPath)) {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `duplicate relative path '${relPath}'`);
    }
    const segments = relPath.split('/');
    let prefix = '';
    for (let i = 0; i < segments.length - 1; i += 1) {
      prefix = i === 0 ? segments[i]! : `${prefix}/${segments[i]!}`;
      if (seen.has(prefix)) {
        throw new OperationsK03Error(
          'SCHEMA_MISMATCH',
          `relative path '${relPath}' collides with file prefix '${prefix}'`,
        );
      }
    }
    seen.add(relPath);
  }
}

interface PortableScanOptions {
  readonly label?: string;
  readonly outputMode: boolean;
  readonly forbiddenTokens: readonly string[];
}

function throwPortableError(
  opts: PortableScanOptions,
  inputCode: OperationsK03ErrorCode,
  message: string,
): never {
  throw new OperationsK03Error(opts.outputMode ? 'PORTABLE_OUTPUT_VIOLATION' : inputCode, message);
}

function scanPortableValue(
  value: unknown,
  opts: PortableScanOptions,
  fieldPath: readonly string[],
  seen: Set<object>,
): void {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throwPortableError(opts, 'SCHEMA_MISMATCH', `${formatCtx(opts.label, fieldPath)}: non-finite number is forbidden`);
    }
    return;
  }
  if (typeof value === 'string') {
    const ctx = formatCtx(opts.label, fieldPath);
    for (const token of opts.forbiddenTokens) {
      if (token.length > 0 && value.includes(token)) {
        throwPortableError(
          opts,
          'SECRET_DETECTED',
          `${ctx}: forbidden token or machine-local secret detected in portable payload`,
        );
      }
    }
    if (matchesSecretLiteral(value)) {
      throwPortableError(
        opts,
        'SECRET_DETECTED',
        `${ctx}: embedded credential or secret literal is forbidden`,
      );
    }
    if (isAbsoluteMachinePathValue(value)) {
      throwPortableError(
        opts,
        'ABSOLUTE_PATH',
        `${ctx}: absolute machine path is forbidden in portable payload`,
      );
    }
    return;
  }
  if (typeof value === 'undefined') {
    if (fieldPath.length === 0) {
      throwPortableError(opts, 'SCHEMA_MISMATCH', `${formatCtx(opts.label, fieldPath)}: undefined value is forbidden`);
    }
    return;
  }
  if (typeof value !== 'object') {
    throwPortableError(
      opts,
      'SCHEMA_MISMATCH',
      `${formatCtx(opts.label, fieldPath)}: unsupported value type '${typeof value}'`,
    );
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throwPortableError(opts, 'SCHEMA_MISMATCH', `${formatCtx(opts.label, fieldPath)}: circular structure is forbidden`);
  }
  if (hasToJsonProperty(obj)) {
    throwPortableError(
      opts,
      'SCHEMA_MISMATCH',
      `${formatCtx(opts.label, fieldPath)}: object exposing toJSON is forbidden`,
    );
  }

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i += 1) {
        if (!(i in obj) || obj[i] === undefined) {
          throwPortableError(
            opts,
            'SCHEMA_MISMATCH',
            `${formatCtx(opts.label, [...fieldPath, String(i)])}: undefined array element is forbidden`,
          );
        }
        scanPortableValue(obj[i], opts, [...fieldPath, String(i)], seen);
      }
      return;
    }

    const proto = Object.getPrototypeOf(obj) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      throwPortableError(
        opts,
        'SCHEMA_MISMATCH',
        `${formatCtx(opts.label, fieldPath)}: non-plain object is forbidden`,
      );
    }
    for (const prop of Object.getOwnPropertyNames(obj)) {
      if (PROTOTYPE_KEYS.has(prop)) {
        throwPortableError(
          opts,
          'SCHEMA_MISMATCH',
          `${formatCtx(opts.label, [...fieldPath, prop])}: prototype key '${prop}' is forbidden`,
        );
      }
    }

    const record = obj as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const nextPath = [...fieldPath, key];
      const ctx = formatCtx(opts.label, nextPath);
      if (PROTOTYPE_KEYS.has(key)) {
        throwPortableError(opts, 'SCHEMA_MISMATCH', `${ctx}: prototype key '${key}' is forbidden`);
      }
      if (EXECUTION_KEYS.has(key.toLowerCase())) {
        throwPortableError(opts, 'SCHEMA_MISMATCH', `${ctx}: execution key '${key}' is forbidden`);
      }
      if (isSecretKeyName(key)) {
        throwPortableError(opts, 'SECRET_DETECTED', `${ctx}: secret/token key '${key}' is forbidden`);
      }
      const propVal = record[key];
      if (propVal !== undefined) {
        scanPortableValue(propVal, opts, nextPath, seen);
      }
    }
  } finally {
    seen.delete(obj);
  }
}

export function assertK03PortableValue(value: unknown, label?: string): void {
  scanPortableValue(
    value,
    { label, outputMode: false, forbiddenTokens: [] },
    [],
    new Set<object>(),
  );
}

export function assertK03PortableOutput(
  value: unknown,
  forbiddenTokens: readonly string[] = [],
  label = 'portable-output',
): void {
  const filteredTokens = forbiddenTokens.filter((t) => typeof t === 'string' && t.length > 0);
  scanPortableValue(
    value,
    { label, outputMode: true, forbiddenTokens: filteredTokens },
    [],
    new Set<object>(),
  );
  // Ensure canonical JSON serialization succeeds and contains none of the forbidden tokens.
  const serialized = canonicalJsonK03(value);
  for (const token of filteredTokens) {
    if (serialized.includes(token)) {
      throw new OperationsK03Error(
        'PORTABLE_OUTPUT_VIOLATION',
        `${label}: forbidden token or machine-local path appeared in serialized portable output`,
      );
    }
  }
}

export function assertK03PortableSourceText(contentText: string, relPath: string): void {
  if (typeof contentText !== 'string') {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${relPath}: source content must be a UTF-8 string`);
  }
  if (matchesSecretLiteral(contentText)) {
    throw new OperationsK03Error(
      'SECRET_DETECTED',
      `${relPath}: embedded credential or secret literal is forbidden in operation source`,
    );
  }
  for (const pattern of EMBEDDED_ABS_PATH_PATTERNS) {
    if (pattern.test(contentText)) {
      throw new OperationsK03Error(
        'ABSOLUTE_PATH',
        `${relPath}: absolute machine path is forbidden in operation source`,
      );
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function validateStringList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: expected an array of non-empty strings`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}[${i}]: expected a non-empty string`);
    }
    out.push(item);
  }
  return out;
}

function validateResourceEntry(value: unknown, label: string): K03ResourceRequirement {
  if (!isPlainRecord(value)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: expected a resource object`);
  }
  const id = value['id'];
  const kind = value['kind'];
  const locality = value['locality'];
  const relPath = value['relPath'];
  const spec = value['spec'];

  if (typeof id !== 'string' || !K03_IDENTIFIER_RE.test(id)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.id: expected a valid resource identifier`);
  }
  if (!isOpsResourceKind(kind)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.kind: invalid resource kind`);
  }
  if (locality !== undefined && locality !== 'local' && locality !== 'remote') {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.locality: expected 'local' or 'remote'`);
  }
  if (relPath !== undefined) {
    if (typeof relPath !== 'string') {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.relPath: expected a relative path string`);
    }
    assertSafeK03RelPath(relPath, `${label}.relPath`);
  }
  if (spec !== undefined && !isPlainRecord(spec)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.spec: expected a plain object`);
  }
  return {
    id,
    kind,
    ...(locality === undefined ? {} : { locality }),
    ...(relPath === undefined ? {} : { relPath }),
    ...(spec === undefined ? {} : { spec }),
  };
}

export function validateK03Snapshot(value: unknown, label = 'snapshot.json'): K03SnapshotV1 {
  assertK03PortableValue(value, label);
  if (!isPlainRecord(value)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: snapshot must be a JSON object`);
  }
  const apiVersion = value['apiVersion'];
  if (typeof apiVersion !== 'string' || !SUPPORTED_API_VERSIONS.has(apiVersion)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}.apiVersion: expected 'operations/v1' or 'operations/v2'`,
    );
  }
  if (value['operation'] !== undefined && (typeof value['operation'] !== 'string' || !K03_IDENTIFIER_RE.test(value['operation']))) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.operation: invalid operation identifier`);
  }
  if (value['project'] !== undefined && (typeof value['project'] !== 'string' || !K03_IDENTIFIER_RE.test(value['project']))) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.project: invalid project identifier`);
  }
  if (value['resources'] !== undefined) {
    if (!Array.isArray(value['resources'])) {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.resources: expected an array`);
    }
    for (let i = 0; i < value['resources'].length; i += 1) {
      validateResourceEntry(value['resources'][i], `${label}.resources[${i}]`);
    }
  }
  if (value['capabilities'] !== undefined) {
    validateStringList(value['capabilities'], `${label}.capabilities`);
  }
  if (value['crews'] !== undefined) {
    validateStringList(value['crews'], `${label}.crews`);
  }
  if (value['scopes'] !== undefined) {
    validateStringList(value['scopes'], `${label}.scopes`);
  }
  if (value['requireCommandLane'] !== undefined && typeof value['requireCommandLane'] !== 'boolean') {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.requireCommandLane: expected boolean`);
  }
  // Verify canonicalization succeeds.
  canonicalJsonK03(value);
  return value as K03SnapshotV1;
}

export function validateK03Lock(value: unknown, label = 'operations.lock'): K03LockV1 {
  assertK03PortableValue(value, label);
  if (!isPlainRecord(value)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: lockfile must be a JSON object`);
  }
  for (const key of Object.keys(value)) {
    if (!LOCK_ALLOWED_KEYS.has(key)) {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: unknown lockfile field '${key}'`);
    }
  }
  const apiVersion = value['apiVersion'];
  if (typeof apiVersion !== 'string' || !SUPPORTED_API_VERSIONS.has(apiVersion)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}.apiVersion: expected 'operations/v1' or 'operations/v2'`,
    );
  }
  const snapshotDigest = value['snapshotDigest'];
  if (!isSha256Prefixed(snapshotDigest)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label}.snapshotDigest: expected sha256:<64-lowercase-hex>`,
    );
  }
  const sources = value['sources'];
  if (!isPlainRecord(sources)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.sources: expected an object mapping relPath to sha256 digest`);
  }
  const sourcePaths = Object.keys(sources);
  assertNoK03PathPrefixCollisions(sourcePaths);
  for (const relPath of sourcePaths) {
    if (!isSha256Prefixed(sources[relPath])) {
      throw new OperationsK03Error(
        'SCHEMA_MISMATCH',
        `${label}.sources['${relPath}']: expected sha256:<64-lowercase-hex>`,
      );
    }
  }
  if (value['packages'] !== undefined && !isPlainRecord(value['packages'])) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.packages: expected a plain object`);
  }
  canonicalJsonK03(value);
  return value as unknown as K03LockV1;
}

export function extractK03HostRequirements(
  snapshot: K03SnapshotV1,
  projectKey?: string,
): K03HostRequirements {
  const resources: K03ResourceRequirement[] = [];
  const seenResourceIds = new Set<string>();

  const addResource = (entry: unknown, label: string): void => {
    const parsed = validateResourceEntry(entry, label);
    if (!seenResourceIds.has(parsed.id)) {
      seenResourceIds.add(parsed.id);
      resources.push(parsed);
    }
  };

  if (Array.isArray(snapshot.resources)) {
    for (let i = 0; i < snapshot.resources.length; i += 1) {
      addResource(snapshot.resources[i], `snapshot.resources[${i}]`);
    }
  }

  if (isPlainRecord(snapshot.projects)) {
    const projectEntries =
      projectKey !== undefined && isPlainRecord(snapshot.projects[projectKey])
        ? [[projectKey, snapshot.projects[projectKey]] as const]
        : Object.entries(snapshot.projects).sort(([a], [b]) => compareUtf16(a, b));
    for (const [proj, projVal] of projectEntries) {
      if (!isPlainRecord(projVal) || !Array.isArray(projVal['resources'])) continue;
      for (let i = 0; i < projVal['resources'].length; i += 1) {
        addResource(projVal['resources'][i], `snapshot.projects.${proj}.resources[${i}]`);
      }
    }
  }

  return {
    ...(snapshot.capabilities === undefined ? {} : { capabilities: [...snapshot.capabilities] }),
    ...(snapshot.crews === undefined ? {} : { crews: [...snapshot.crews] }),
    ...(snapshot.scopes === undefined ? {} : { scopes: [...snapshot.scopes] }),
    ...(snapshot.requireCommandLane === undefined
      ? {}
      : { requireCommandLane: snapshot.requireCommandLane }),
    resources,
  };
}

function readBundleUtf8NoFollow(rootAbs: string, relPath: string): string | undefined {
  assertSafeK03RelPath(relPath, relPath);
  const segments = relPath.split('/');
  let current = rootAbs;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    current = join(current, segment);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st === undefined) return undefined;
    if (st.isSymbolicLink()) {
      throw new OperationsK03Error(
        'DENIED_LOCAL_PATH',
        `refusing symlink component '${segment}' while reading '${relPath}'`,
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new OperationsK03Error(
        'SCHEMA_MISMATCH',
        `expected directory component '${segment}' while reading '${relPath}'`,
      );
    }
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(current, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return undefined;
      if (code === 'ELOOP') {
        throw new OperationsK03Error(
          'DENIED_LOCAL_PATH',
          `refusing symlink file '${relPath}'`,
        );
      }
      throw new OperationsK03Error(
        'DENIED_LOCAL_PATH',
        `cannot open '${relPath}' (${code ?? 'IO_ERROR'})`,
      );
    }
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new OperationsK03Error(
        'DENIED_LOCAL_PATH',
        `refusing non-regular file '${relPath}'`,
      );
    }
    return readFileSync(fd, 'utf8');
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

export function loadK03OperationsBundle(
  dirPath: string,
  opts?: LoadK03OperationsBundleOptions,
): K03OperationsBundle {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', 'operations bundle directory path must be non-empty');
  }
  const rootAbs = resolve(dirPath);
  const rootStat = lstatSync(rootAbs, { throwIfNoEntry: false });
  if (rootStat === undefined) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', 'operations bundle directory does not exist');
  }
  if (rootStat.isSymbolicLink()) {
    throw new OperationsK03Error('DENIED_LOCAL_PATH', 'refusing symlinked operations bundle directory');
  }
  if (!rootStat.isDirectory()) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', 'operations bundle path is not a directory');
  }

  const snapshotRelPath = opts?.snapshotRelPath ?? 'snapshot.json';
  const lockRelPath = opts?.lockRelPath ?? 'operations.lock';
  assertSafeK03RelPath(snapshotRelPath, 'snapshotRelPath');
  assertSafeK03RelPath(lockRelPath, 'lockRelPath');

  const snapshotText = readBundleUtf8NoFollow(rootAbs, snapshotRelPath);
  if (snapshotText === undefined) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `missing K03 snapshot file '${snapshotRelPath}'`,
    );
  }
  const lockText = readBundleUtf8NoFollow(rootAbs, lockRelPath);
  if (lockText === undefined) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `missing K03 lockfile '${lockRelPath}'`,
    );
  }

  let parsedSnapshot: unknown;
  try {
    parsedSnapshot = JSON.parse(snapshotText) as unknown;
  } catch {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `malformed JSON in '${snapshotRelPath}'`);
  }
  let parsedLock: unknown;
  try {
    parsedLock = JSON.parse(lockText) as unknown;
  } catch {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `malformed JSON in '${lockRelPath}'`);
  }

  const snapshot = validateK03Snapshot(parsedSnapshot, snapshotRelPath);
  const lock = validateK03Lock(parsedLock, lockRelPath);
  if (snapshot.apiVersion !== lock.apiVersion) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `apiVersion mismatch between '${snapshotRelPath}' (${snapshot.apiVersion}) and '${lockRelPath}' (${lock.apiVersion})`,
    );
  }

  const snapshotDigest = digestK03Value(snapshot);
  const lockDigest = digestK03Value(lock);
  if (lock.snapshotDigest !== snapshotDigest) {
    throw new OperationsK03Error(
      'STALE_LOCK',
      `lock snapshotDigest (${lock.snapshotDigest}) does not match computed snapshotDigest (${snapshotDigest})`,
    );
  }

  const sources = new Map<string, string>();
  const sortedSourcePaths = Object.keys(lock.sources).sort(compareUtf16);
  for (const relPath of sortedSourcePaths) {
    const expectedDigest = lock.sources[relPath]!;
    const contentText = readBundleUtf8NoFollow(rootAbs, relPath);
    if (contentText === undefined) {
      throw new OperationsK03Error(
        'STALE_LOCK',
        `locked source file '${relPath}' is missing from bundle directory`,
      );
    }
    const actualDigest = sha256Prefixed(contentText);
    if (actualDigest !== expectedDigest) {
      throw new OperationsK03Error(
        'STALE_LOCK',
        `source '${relPath}' digest (${actualDigest}) does not match lockfile (${expectedDigest})`,
      );
    }
    assertK03PortableSourceText(contentText, relPath);
    sources.set(relPath, contentText);
  }

  return {
    snapshot,
    lock,
    sources,
    snapshotDigest,
    lockDigest,
  };
}
