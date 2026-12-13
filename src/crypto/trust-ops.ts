/**
 * Operator-facing trust & enrollment helpers for CLI ergonomics, diagnostics,
 * and verified hub-to-local enrollment sync (Phases 1 & 3).
 *
 * Security invariants preserved:
 * - Never prints, logs, or persists private key bytes to stdout/stderr.
 * - Symlink-refusing atomic writes for every local trust artifact, staging
 *   outside `grants/` and `revocations/` so concurrent readers never see temp dirs.
 * - Hub remains a pure courier: `syncVerifiedEnrollments` verifies every
 *   relayed grant/revocation cryptographically against the pinned local
 *   `org-root.pub` independently before writing anything to `~/.owenloop/grants`
 *   or `~/.owenloop/revocations`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { canonicalValueBytes } from './canonical.ts';
import { inspectEnrollmentChain } from './chain.ts';
import {
  decodeDsseEnvelope,
  PAYLOAD_TYPE_ENROLLMENT_GRANT,
  PAYLOAD_TYPE_REVOCATION,
} from './dsse.ts';
import { parseAllowedSigners } from './allowed-signers.ts';
import {
  keyidFromBlob,
  PrincipalKeyManager,
  publicKeyDescriptor,
  type KeyStorageBackendKind,
  type PrincipalKind,
  type PublicKeyDescriptor,
} from './keys.ts';
import {
  assertNoStrandedLegacyGrants,
  grantsDir,
  orgRootPrivateKeyPath,
  orgRootPublicKeyPath,
  resolveOrgRoot,
  revocationsDir,
} from './org-root.ts';
import type { EnrollmentGrantRecord, GrantScope, RevocationRecord } from './records.ts';
import { assertEd25519PubText } from './ssh.ts';
import { allowedSignersPath, resolveAllowedSigners } from './trust-roots.ts';
import { summarizeIssues, validateValue } from '../schema.ts';
import { enrollmentGrantSchema, revocationSchema } from '../schemas/index.ts';

export type TrustPresetName = 'human-admin' | 'human-author' | 'machine-worker';

const TRUST_PRESETS: Record<TrustPresetName, GrantScope> = {
  'human-admin': {
    pools: '*',
    labels: '*',
    namespaces: '*',
    delegation: { allowed: true, maxDepth: 1 },
  },
  'human-author': {
    pools: '*',
    labels: '*',
    namespaces: '*',
    delegation: { allowed: false },
  },
  'machine-worker': {
    pools: '*',
    labels: '*',
    namespaces: [],
    delegation: { allowed: false },
  },
};

export function parseTrustPreset(raw: string): GrantScope {
  if (!Object.hasOwn(TRUST_PRESETS, raw)) {
    throw new Error(
      `invalid --preset '${raw}': expected one of human-admin, human-author, machine-worker`,
    );
  }
  return structuredClone(TRUST_PRESETS[raw as TrustPresetName]);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/**
 * Parse `--effective-from`: accepts either non-negative integer epoch ms
 * (existing format) or a strict ISO-8601 UTC/offset timestamp
 * (`YYYY-MM-DD` interpreted as UTC midnight, or `YYYY-MM-DDTHH:MM[:SS[.sss]](Z|±HH:MM)`).
 * Rejects nonexistent calendar dates (e.g. Feb 30) and timezone-less datetimes.
 */
export function parseEffectiveFrom(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed);
    if (!Number.isSafeInteger(ms)) {
      throw new Error(`invalid --effective-from '${raw}': integer is too large`);
    }
    return ms;
  }

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      throw new Error(`invalid --effective-from '${raw}': calendar date does not exist`);
    }
    const ms = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`invalid --effective-from '${raw}': timestamp precedes Unix epoch`);
    }
    return ms;
  }

  const fullMatch =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|([+-])(\d{2}):?(\d{2}))$/.exec(
      trimmed,
    );
  if (fullMatch === null) {
    throw new Error(
      `invalid --effective-from '${raw}': expected epoch milliseconds, YYYY-MM-DD (UTC midnight), or ISO-8601 with explicit timezone (e.g. 2026-12-13T00:00:00Z)`,
    );
  }
  const year = Number(fullMatch[1]);
  const month = Number(fullMatch[2]);
  const day = Number(fullMatch[3]);
  const hour = Number(fullMatch[4]);
  const minute = Number(fullMatch[5]);
  const second = fullMatch[6] !== undefined ? Number(fullMatch[6]) : 0;
  const fracRaw = fullMatch[7] ?? '';
  const msPart = fracRaw === '' ? 0 : Number(fracRaw.padEnd(3, '0').slice(0, 3));
  const tzSign = fullMatch[9];
  const tzHour = fullMatch[10] !== undefined ? Number(fullMatch[10]) : 0;
  const tzMin = fullMatch[11] !== undefined ? Number(fullMatch[11]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new Error(`invalid --effective-from '${raw}': calendar date does not exist`);
  }
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error(`invalid --effective-from '${raw}': time component out of range`);
  }
  if (tzHour > 23 || tzMin > 59) {
    throw new Error(`invalid --effective-from '${raw}': timezone offset out of range`);
  }

  let utcMs = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  if (tzSign !== undefined) {
    const offsetMs = (tzHour * 60 + tzMin) * 60_000;
    utcMs += tzSign === '+' ? -offsetMs : offsetMs;
  }
  if (!Number.isFinite(utcMs) || utcMs < 0) {
    throw new Error(`invalid --effective-from '${raw}': timestamp precedes Unix epoch`);
  }
  return utcMs;
}

/**
 * Read a public key from:
 * - `'-'` (reads `stdinText` or fd 0),
 * - an inline OpenSSH public key line (`ssh-ed25519 AAAA...`), or
 * - a regular file path on disk (refusing symlinks).
 */
export function loadPublicKeyInput(
  rawKey: string,
  cwd: string,
  stdinText?: string,
): PublicKeyDescriptor {
  let keyText: string;
  const trimmed = rawKey.trim();
  if (trimmed === '-') {
    keyText = stdinText ?? readFileSync(0, 'utf8');
  } else if (/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-|sk-ssh-)\S*\s+\S+/.test(trimmed)) {
    keyText = trimmed;
  } else {
    const publicKeyPath = resolve(cwd, rawKey);
    const stat = lstatSync(publicKeyPath, { throwIfNoEntry: false });
    if (stat === undefined) {
      throw new Error(`cannot read --key '${rawKey}': file does not exist`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`enrollment key '${publicKeyPath}' is a symlink`);
    }
    if (!stat.isFile()) {
      throw new Error(`enrollment key '${publicKeyPath}' is not a regular file`);
    }
    keyText = readFileSync(publicKeyPath, 'utf8');
  }
  assertEd25519PubText(keyText, 'enrollment key');
  return publicKeyDescriptor(keyText);
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Parse a canonical unsigned EnrollmentGrantRecord JSON payload (e.g. produced
 * by the Hub Console's "Build grant" helper on `/settings/signing`) from stdin
 * (`-`) or a regular file.
 */
export function loadGrantPayloadInput(
  rawPayload: string,
  cwd: string,
  stdinText?: string,
): EnrollmentGrantRecord {
  let text: string;
  if (rawPayload.trim() === '-') {
    text = stdinText ?? readFileSync(0, 'utf8');
  } else {
    const payloadPath = resolve(cwd, rawPayload);
    const stat = lstatSync(payloadPath, { throwIfNoEntry: false });
    if (stat === undefined) throw new Error(`cannot read --payload '${rawPayload}': file does not exist`);
    if (stat.isSymbolicLink()) throw new Error(`grant payload '${payloadPath}' is a symlink`);
    if (!stat.isFile()) throw new Error(`grant payload '${payloadPath}' is not a regular file`);
    text = readFileSync(payloadPath, 'utf8');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('grant --payload is not valid JSON');
  }
  const check = validateValue(enrollmentGrantSchema, parsed);
  if (!check.valid) {
    throw new Error(`grant --payload failed schema validation: ${summarizeIssues(check.issues)}`);
  }
  const record = parsed as EnrollmentGrantRecord;
  if (record.newKey.keyType !== 'ssh-ed25519') {
    throw new Error(`grant --payload keyType '${record.newKey.keyType}' is not supported (expected ssh-ed25519)`);
  }
  if (
    record.principal.id.trim() === '' ||
    /\s/.test(record.principal.id) ||
    hasAsciiControlChar(record.principal.id)
  ) {
    throw new Error(`grant --payload has invalid principal.id '${record.principal.id}'`);
  }
  assertEd25519PubText(record.newKey.openSshPublicKey, 'enrollment key');
  const desc = publicKeyDescriptor(record.newKey.openSshPublicKey);
  if (desc.keyid !== record.newKey.keyid) {
    throw new Error(
      `grant --payload keyid '${record.newKey.keyid}' does not match its openSshPublicKey fingerprint '${desc.keyid}'`,
    );
  }
  return record;
}

const MAX_PRIVATE_KEY_FD_BYTES = 64 * 1024;

function readFdBounded(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.alloc(4096);
  try {
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`--signing-key-fd ${fd} exceeds maximum private key size (${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
  } finally {
    scratch.fill(0);
    if (fd > 2) {
      try {
        closeSync(fd);
      } catch {
        // ignore already-closed fd
      }
    }
  }
  const combined = Buffer.concat(chunks, total);
  for (const chunk of chunks) chunk.fill(0);
  return combined;
}

function wipeAndRemoveKeyDir(dir: string | undefined, keyPath: string | undefined): void {
  if (keyPath !== undefined) {
    try {
      const stat = lstatSync(keyPath, { throwIfNoEntry: false });
      if (stat !== undefined && stat.isFile() && !stat.isSymbolicLink()) {
        const wfd = openSync(keyPath, 'r+');
        try {
          const zeros = Buffer.alloc(Math.min(Math.max(stat.size, 64), MAX_PRIVATE_KEY_FD_BYTES), 0);
          writeSync(wfd, zeros, 0, zeros.length, 0);
          ftruncateSync(wfd, 0);
        } finally {
          closeSync(wfd);
        }
      }
    } catch {
      // best-effort overwrite before unlink
    }
  }
  if (dir !== undefined) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on exit
    }
  }
}

/**
 * Materialize an OpenSSH private key read from an already-open file descriptor
 * (such as `av inject --mode=fd +OWENLOOP_ORG_ROOT_KEY_PRODUCTION:3`) into a
 * private 0700 temp directory with 0600 permissions, run `fn(keyPath)`, and
 * overwrite + remove the temp directory unconditionally in `finally` (and on
 * SIGINT/SIGTERM).
 */
export async function withPrivateKeyFromFd<T>(
  fd: number,
  fn: (keyPath: string) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(fd) || fd < 0) {
    throw new Error(`invalid --signing-key-fd '${fd}': expected a non-negative file descriptor`);
  }
  let pem: Buffer;
  try {
    pem = readFdBounded(fd, MAX_PRIVATE_KEY_FD_BYTES);
  } catch (error) {
    throw new Error(`cannot read --signing-key-fd ${fd}: ${(error as Error).message}`);
  }
  if (pem.length === 0) {
    throw new Error(`--signing-key-fd ${fd} produced empty key material`);
  }
  let dir: string | undefined;
  let keyPath: string | undefined;
  const onSignal = (sig: NodeJS.Signals): void => {
    pem.fill(0);
    wipeAndRemoveKeyDir(dir, keyPath);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    process.kill(process.pid, sig);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    dir = mkdtempSync(join(tmpdir(), 'owenloop-key-fd-'));
    chmodSync(dir, 0o700);
    keyPath = join(dir, 'signing-key');
    writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' });
    chmodSync(keyPath, 0o600);
    pem.fill(0);
    return await fn(keyPath);
  } finally {
    pem.fill(0);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    wipeAndRemoveKeyDir(dir, keyPath);
  }
}

/**
 * Ensure `targetDir` exists while refusing symlinks on `targetDir` itself and
 * on every managed owenloop directory component below `managedRoot` (if
 * `targetDir` lives under `managedRoot`). Deliberately does NOT walk above
 * `managedRoot` so legitimate OS root symlinks such as macOS `/tmp -> /private/tmp`
 * are never falsely rejected.
 */
function ensureDirRefusingSymlink(targetDir: string, managedRoot?: string): void {
  const absTarget = resolve(targetDir);
  if (managedRoot !== undefined) {
    const absRoot = resolve(managedRoot);
    const rel = relative(absRoot, absTarget);
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))) {
      const segments = rel === '' ? [] : rel.split(/[\\/]+/).filter((s) => s !== '');
      let cursor = absRoot;
      const rootStat = lstatSync(cursor, { throwIfNoEntry: false });
      if (rootStat === undefined) {
        mkdirSync(cursor, { recursive: true, mode: 0o700 });
      } else {
        if (rootStat.isSymbolicLink()) throw new Error(`path is a symlink: ${cursor}`);
        if (!rootStat.isDirectory()) throw new Error(`path is not a directory: ${cursor}`);
      }
      for (const seg of segments) {
        cursor = join(cursor, seg);
        const st = lstatSync(cursor, { throwIfNoEntry: false });
        if (st === undefined) {
          mkdirSync(cursor, { mode: 0o700 });
        } else {
          if (st.isSymbolicLink()) throw new Error(`path is a symlink: ${cursor}`);
          if (!st.isDirectory()) throw new Error(`path is not a directory: ${cursor}`);
        }
      }
      return;
    }
  }
  const st = lstatSync(absTarget, { throwIfNoEntry: false });
  if (st !== undefined) {
    if (st.isSymbolicLink()) throw new Error(`path is a symlink: ${absTarget}`);
    if (!st.isDirectory()) throw new Error(`path is not a directory: ${absTarget}`);
    return;
  }
  mkdirSync(absTarget, { recursive: true, mode: 0o700 });
}

/**
 * Atomically write a local trust file (`0600` or `0644`).
 * When writing inside `grants/` or `revocations/`, stages temporary files in
 * the parent config directory (same filesystem, outside `grants/` and
 * `revocations/`) so concurrent `loadGrants`/`loadRevocations` readers and
 * crash recovery never encounter temporary subdirectories inside trust dirs.
 */
export function writeTrustFileAtomic(
  path: string,
  bytes: Buffer | Uint8Array | string,
  mode = 0o644,
  env?: Record<string, string | undefined>,
): void {
  const absPath = resolve(path);
  const parent = dirname(absPath);
  const managedRoot = env !== undefined ? dirname(grantsDir(env)) : undefined;
  ensureDirRefusingSymlink(parent, managedRoot);
  const stat = lstatSync(absPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`path is a symlink: ${absPath}`);
  if (stat !== undefined && !stat.isFile()) throw new Error(`path is not a regular file: ${absPath}`);

  const parentBase = basename(parent);
  const stagingParent =
    parentBase === 'grants' || parentBase === 'revocations' ? dirname(parent) : parent;
  ensureDirRefusingSymlink(stagingParent, managedRoot);

  let tempDir: string | undefined;
  try {
    tempDir = mkdtempSync(join(stagingParent, '.owenloop-trust-'));
    chmodSync(tempDir, 0o700);
    const temp = join(tempDir, basename(absPath));
    writeFileSync(temp, bytes, { mode, flag: 'wx' });
    chmodSync(temp, mode);
    renameSync(temp, absPath);
  } finally {
    if (tempDir !== undefined) rmSync(tempDir, { recursive: true, force: true });
  }
}

export interface AllowSignerResult {
  path: string;
  principal: string;
  keyid: string;
  status: 'added' | 'already-present';
}

const FORBIDDEN_ALLOWED_SIGNER_PRINCIPAL_RE = /[\s,*"'?!\\]/;

/**
 * Safely append a trusted Ed25519 signer line to `~/.owenloop/allowed_signers`
 * (`0600`), refusing OpenSSH wildcard/list/comment injection, refusing
 * malformed existing files, and deduplicating only entries with no restrictive
 * options.
 */
export function addAllowedSigner(
  env: Record<string, string | undefined>,
  principal: string,
  descriptor: PublicKeyDescriptor,
): AllowSignerResult {
  const trimmedPrincipal = principal.trim();
  if (
    trimmedPrincipal === '' ||
    trimmedPrincipal.startsWith('#') ||
    FORBIDDEN_ALLOWED_SIGNER_PRINCIPAL_RE.test(trimmedPrincipal) ||
    hasAsciiControlChar(trimmedPrincipal)
  ) {
    throw new Error(
      `invalid --principal '${principal}': expected a single literal principal identifier without whitespace, leading '#', wildcards, commas, quotes, or control characters`,
    );
  }
  const keyLine = descriptor.openSshPublicKey.trim();
  if (/[\r\n]/.test(keyLine)) {
    throw new Error('allowed signer key must be a single line');
  }
  assertEd25519PubText(keyLine, 'allowed signer key');
  const verifiedDesc = publicKeyDescriptor(keyLine);
  if (verifiedDesc.keyid !== descriptor.keyid) {
    throw new Error(
      `allowed signer keyid mismatch: descriptor has '${descriptor.keyid}', key blob has '${verifiedDesc.keyid}'`,
    );
  }

  const path = allowedSignersPath(env);
  const existing = resolveAllowedSigners(env);
  let currentText = '';
  if (existing.kind === 'present') {
    currentText = existing.text;
    const parsed = parseAllowedSigners(currentText);
    if (parsed.errors.length > 0) {
      throw new Error(
        `existing allowed_signers at '${path}' has ${parsed.errors.length} parse error(s) (first at line ${parsed.errors[0]!.line}: ${parsed.errors[0]!.message}) — fix it before adding new signers`,
      );
    }
    for (const entry of parsed.entries) {
      const unrestricted =
        !entry.options.certAuthority &&
        entry.options.namespaces === undefined &&
        entry.options.validAfter === undefined &&
        entry.options.validBefore === undefined;
      if (
        unrestricted &&
        entry.principals.includes(trimmedPrincipal) &&
        keyidFromBlob(entry.keyBlob) === verifiedDesc.keyid
      ) {
        return { path, principal: trimmedPrincipal, keyid: verifiedDesc.keyid, status: 'already-present' };
      }
    }
  }
  const entryLine = `${trimmedPrincipal} ${keyLine}`;
  const prefix = currentText === '' ? '' : currentText.endsWith('\n') ? currentText : `${currentText}\n`;
  writeTrustFileAtomic(path, `${prefix}${entryLine}\n`, 0o600, env);
  return { path, principal: trimmedPrincipal, keyid: verifiedDesc.keyid, status: 'added' };
}

/**
 * Shared strict enrollment roster body decoder (used by both the CLI and
 * `HubClient.listEnrollments`). Rejects ambiguous multi-field responses,
 * extra metadata keys, `ok !== true`, and unwraps `{ envelope }` wrappers in
 * both top-level arrays and object payloads.
 */
export function decodeEnrollmentRosterBody(body: unknown): unknown[] {
  const unwrap = (row: unknown): unknown => {
    if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
      const wrapper = row as Record<string, unknown>;
      if (Object.hasOwn(wrapper, 'envelope')) return wrapper['envelope'];
    }
    return row;
  };
  if (Array.isArray(body)) return body.map(unwrap);
  if (body === null || typeof body !== 'object') {
    throw new Error('enrollments: malformed response — expected an array of entries');
  }
  const record = body as Record<string, unknown>;
  const fields = ['enrollments', 'entries', 'envelopes', 'items', 'envelope'].filter((key) =>
    Object.hasOwn(record, key),
  );
  if (fields.length > 1) {
    throw new Error('enrollments: ambiguous response — multiple roster fields');
  }
  if (fields.length === 1) {
    const field = fields[0]!;
    if (
      Object.keys(record).some((key) => key !== field && key !== 'ok') ||
      ('ok' in record && record['ok'] !== true)
    ) {
      throw new Error('enrollments: unsupported roster metadata, cannot establish a complete listing');
    }
    if (field === 'envelope') return [record['envelope']];
    const rows = record[field];
    if (Array.isArray(rows)) return rows.map(unwrap);
  }
  throw new Error('enrollments: malformed response — expected an array of entries');
}

/**
 * Strict HTTP response decoder for `GET /api/enrollments`: refuses HTTP 206 or
 * any non-200 status, refuses `Content-Range` and `Link` headers (a partial
 * page could omit a revocation while delivering a grant), and enforces
 * `decodeEnrollmentRosterBody`.
 */
export async function parseEnrollmentRosterResponse(res: Response): Promise<unknown[]> {
  if (res.status !== 200 || res.headers.has('content-range') || res.headers.has('link')) {
    throw new Error('enrollments: expected a complete, unpaginated roster response');
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error('enrollments: malformed response — body is not valid JSON');
  }
  return decodeEnrollmentRosterBody(body);
}

/**
 * Strip unauthenticated top-level or signature-level extension fields from a
 * DSSE envelope, retaining ONLY the canonical authenticated fields
 * (`payloadType`, `payload`, `signatures[].keyid`, `signatures[].sig`).
 */
export function normalizeDsseEnvelope(raw: unknown): {
  envelope: {
    payloadType: string;
    payload: string;
    signatures: Array<{ keyid?: string; sig: string }>;
  };
  canonicalBytes: Buffer;
} {
  decodeDsseEnvelope(raw);
  const obj = raw as {
    payloadType: string;
    payload: string;
    signatures: Array<{ keyid?: string; sig: string }>;
  };
  const envelope = {
    payloadType: obj.payloadType,
    payload: obj.payload,
    signatures: obj.signatures.map((sig) => ({
      ...(sig.keyid !== undefined ? { keyid: sig.keyid } : {}),
      sig: sig.sig,
    })),
  };
  return {
    envelope,
    canonicalBytes: Buffer.from(canonicalValueBytes(envelope)),
  };
}

export interface LocalTrustFileSummary {
  file: string;
  kind: 'grant' | 'revocation';
  keyid?: string;
  principal?: string;
  issuer?: string;
  status: 'valid' | 'revoked' | 'invalid' | 'unverifiable';
  reason?: string;
}

export interface LocalPrincipalKeySummary {
  kind: PrincipalKind;
  id: string;
  exists: boolean;
  backend?: KeyStorageBackendKind | 'reused';
  keyid?: string;
  openSshPublicKey?: string;
  inAllowedSigners?: boolean;
}

export interface LocalTrustInspection {
  sshKeygenSupported: boolean;
  orgRoot: {
    present: boolean;
    state: 'present' | 'absent' | 'malformed';
    error?: string;
    path: string;
    keyid?: string;
    privateKeyOnDisk: boolean;
    privateKeyPath: string;
  };
  strandedLegacyError?: string;
  grantsDir: string;
  revocationsDir: string;
  grants: LocalTrustFileSummary[];
  revocations: LocalTrustFileSummary[];
  duplicateKeyIds: string[];
  allowedSigners: {
    present: boolean;
    path: string;
    entryCount: number;
    parseErrors: number;
    keyids: string[];
  };
  principalKeys: LocalPrincipalKeySummary[];
}

export function probeSshKeygenY(): boolean {
  const check = spawnSync('ssh-keygen', ['-Y'], { encoding: 'utf8', timeout: 5_000 });
  if (check.error !== undefined) return false;
  const output = `${check.stdout ?? ''}${check.stderr ?? ''}`;
  return /sign|verify|find-principals/i.test(output);
}

interface ParsedLocalEnvelope {
  file: string;
  kind: 'grant' | 'revocation';
  keyid: string;
  principal: string;
  issuer: string;
  effectiveFrom?: number;
  issuedAt?: number;
  canonicalBytes: Buffer;
  rawBytes: Buffer;
}

function scanLocalTrustDir(
  dir: string,
  suffix: '.grant.dsse' | '.revocation.dsse',
  expectedKind: 'grant' | 'revocation',
): { parsed: ParsedLocalEnvelope[]; malformed: LocalTrustFileSummary[] } {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) return { parsed: [], malformed: [] };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return {
      parsed: [],
      malformed: [{
        file: dir,
        kind: expectedKind,
        status: 'invalid',
        reason: `${dir} is not a regular directory`,
      }],
    };
  }
  const parsed: ParsedLocalEnvelope[] = [];
  const malformed: LocalTrustFileSummary[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(suffix)) continue;
    const file = join(dir, name);
    try {
      const fstat = lstatSync(file);
      if (fstat.isSymbolicLink() || !fstat.isFile()) {
        malformed.push({ file, kind: expectedKind, status: 'invalid', reason: 'not a regular file' });
        continue;
      }
      const rawBytes = readFileSync(file);
      const envelope: unknown = JSON.parse(rawBytes.toString('utf8'));
      const decoded = decodeDsseEnvelope(envelope);
      const expectedType = expectedKind === 'grant' ? PAYLOAD_TYPE_ENROLLMENT_GRANT : PAYLOAD_TYPE_REVOCATION;
      if (decoded.payloadType !== expectedType) {
        malformed.push({ file, kind: expectedKind, status: 'invalid', reason: `unexpected payloadType '${decoded.payloadType}'` });
        continue;
      }
      const payload: unknown = JSON.parse(decoded.payloadBytes.toString('utf8'));
      const shape = validateValue(expectedKind === 'grant' ? enrollmentGrantSchema : revocationSchema, payload);
      if (!shape.valid) {
        malformed.push({ file, kind: expectedKind, status: 'invalid', reason: summarizeIssues(shape.issues) });
        continue;
      }
      const normalized = normalizeDsseEnvelope(envelope);
      if (expectedKind === 'grant') {
        const g = payload as EnrollmentGrantRecord;
        parsed.push({
          file,
          kind: 'grant',
          keyid: g.newKey.keyid,
          principal: `${g.principal.kind}:${g.principal.id}`,
          issuer: g.grantedBy,
          canonicalBytes: normalized.canonicalBytes,
          rawBytes: normalized.canonicalBytes,
        });
      } else {
        const r = payload as RevocationRecord;
        parsed.push({
          file,
          kind: 'revocation',
          keyid: r.revokedKey,
          principal: `${r.principal.kind}:${r.principal.id}`,
          issuer: r.revokedBy,
          effectiveFrom: r.effectiveFrom,
          issuedAt: r.issuedAt,
          canonicalBytes: normalized.canonicalBytes,
          rawBytes: normalized.canonicalBytes,
        });
      }
    } catch (error) {
      malformed.push({
        file,
        kind: expectedKind,
        status: 'invalid',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { parsed, malformed };
}

/**
 * Cryptographically verify a single revocation envelope against a verified
 * grant pool and org root. Returns `{ ok: true }` only if the revocation
 * carries a valid DSSE signature from an authorized ancestor of `rev.keyid`,
 * satisfies backdated temporal rules, and (when issued by a non-root delegate)
 * its issuer was not already revoked by another verified revocation at `issuedAt`.
 */
async function verifySingleRevocation(args: {
  orgRootPublicKey: string;
  rootKeyId: string;
  verifiedGrantBytes: Uint8Array[];
  otherVerifiedRevocations: Uint8Array[];
  rev: {
    keyid: string;
    issuer: string;
    effectiveFrom: number;
    issuedAt: number;
    bytes: Uint8Array;
  };
  at: number;
}): Promise<{ ok: true } | { ok: false; status: 'invalid' | 'unverifiable'; reason: string }> {
  const { orgRootPublicKey, rootKeyId, verifiedGrantBytes, otherVerifiedRevocations, rev, at } = args;
  if (rev.keyid === rootKeyId) {
    return { ok: false, status: 'invalid', reason: `revocation of the org root '${rootKeyId}' is not permitted` };
  }
  if (rev.issuer !== rootKeyId) {
    const issuerCheck = await inspectEnrollmentChain({
      orgRootPublicKey,
      grants: verifiedGrantBytes,
      revocations: otherVerifiedRevocations,
      targetKeyId: rev.issuer,
      at: rev.issuedAt,
    });
    if (issuerCheck.kind !== 'verified') {
      return {
        ok: false,
        status: issuerCheck.kind === 'revoked' ? 'invalid' : issuerCheck.kind,
        reason: issuerCheck.reason,
      };
    }
  }
  const decision = await inspectEnrollmentChain({
    orgRootPublicKey,
    grants: verifiedGrantBytes,
    revocations: [rev.bytes],
    targetKeyId: rev.keyid,
    at: Math.max(at, rev.effectiveFrom),
  });
  if (decision.kind === 'revoked') return { ok: true };
  if (decision.kind === 'verified') {
    return { ok: false, status: 'invalid', reason: `revocation for '${rev.keyid}' did not apply to target chain` };
  }
  return { ok: false, status: decision.kind, reason: decision.reason };
}

export async function inspectLocalTrustState(args: {
  env: Record<string, string | undefined>;
  keys?: Pick<PrincipalKeyManager, 'inspect'> & Partial<Pick<PrincipalKeyManager, 'listRefs'>>;
  principalRefs?: Array<{ origin: string; kind: PrincipalKind; id: string }>;
  at?: number;
}): Promise<LocalTrustInspection> {
  const { env } = args;
  const at = args.at ?? Date.now();
  const rootPath = orgRootPublicKeyPath(env);
  const rootPrivPath = orgRootPrivateKeyPath(env);
  const privateKeyOnDisk = lstatSync(rootPrivPath, { throwIfNoEntry: false }) !== undefined;

  let rootState: 'present' | 'absent' | 'malformed' = 'absent';
  let rootError: string | undefined;
  let rootKeyText: string | undefined;
  let rootKeyId: string | undefined;
  try {
    const resolved = resolveOrgRoot(env);
    if (resolved.kind === 'present') {
      assertEd25519PubText(resolved.publicKey, 'org root public key');
      const desc = publicKeyDescriptor(resolved.publicKey);
      rootState = 'present';
      rootKeyText = desc.openSshPublicKey;
      rootKeyId = desc.keyid;
    }
  } catch (error) {
    rootState = 'malformed';
    rootError = error instanceof Error ? error.message : String(error);
  }
  const rootPresent = rootState === 'present';

  let strandedLegacyError: string | undefined;
  try {
    assertNoStrandedLegacyGrants(env);
  } catch (error) {
    strandedLegacyError = error instanceof Error ? error.message : String(error);
  }

  const gDir = grantsDir(env);
  const rDir = revocationsDir(env);
  const scannedGrants = scanLocalTrustDir(gDir, '.grant.dsse', 'grant');
  const scannedRevs = scanLocalTrustDir(rDir, '.revocation.dsse', 'revocation');

  // Detect duplicate non-identical grant files for the same keyid.
  // Exclude conflicted keyids from the trusted grant set so descendants of a
  // conflicted parent cannot silently verify.
  const byKey = new Map<string, ParsedLocalEnvelope[]>();
  for (const g of scannedGrants.parsed) {
    const list = byKey.get(g.keyid) ?? [];
    list.push(g);
    byKey.set(g.keyid, list);
  }
  const duplicateKeyIds: string[] = [];
  const duplicateKeySet = new Set<string>();
  const unambiguousGrants: ParsedLocalEnvelope[] = [];
  for (const [keyid, list] of byKey.entries()) {
    const distinct = list.filter(
      (row, idx) => list.findIndex((other) => other.canonicalBytes.equals(row.canonicalBytes)) === idx,
    );
    if (distinct.length > 1) {
      duplicateKeyIds.push(keyid);
      duplicateKeySet.add(keyid);
    } else if (distinct[0] !== undefined && (rootKeyId === undefined || keyid !== rootKeyId)) {
      unambiguousGrants.push(distinct[0]);
    }
  }

  // First verify local grants (signature/chain only, without unverified local
  // revocations) so we know the verified grant pool for checking local revocations.
  const verifiedGrantBytes: Uint8Array[] = [];
  if (rootPresent && rootKeyText !== undefined) {
    const unambiguousBytes = unambiguousGrants.map((g) => g.rawBytes);
    for (const g of unambiguousGrants) {
      const sigCheck = await inspectEnrollmentChain({
        orgRootPublicKey: rootKeyText,
        grants: unambiguousBytes,
        revocations: [],
        targetKeyId: g.keyid,
        at,
      });
      if (sigCheck.kind === 'verified') {
        verifiedGrantBytes.push(g.rawBytes);
      }
    }
  }

  // Cryptographically verify every local revocation independently instead of
  // marking parsed revocations valid unconditionally.
  const rootUnavailableReason =
    rootState === 'malformed'
      ? `org-root.pub is malformed at '${rootPath}': ${rootError ?? 'unreadable'}`
      : `org-root.pub is absent at '${rootPath}'`;

  const revocations: LocalTrustFileSummary[] = [...scannedRevs.malformed];
  const verifiedRevBytes: Uint8Array[] = [];
  if (rootPresent && rootKeyText !== undefined && rootKeyId !== undefined) {
    // Two-pass: verify root-issued revocations first so delegate-issued
    // revocations can check whether their issuer was already cut by root.
    const rootRevs = scannedRevs.parsed.filter((r) => r.issuer === rootKeyId);
    const otherRevs = scannedRevs.parsed.filter((r) => r.issuer !== rootKeyId);
    const revOutcomes = new Map<ParsedLocalEnvelope, { status: 'valid' | 'invalid' | 'unverifiable'; reason?: string }>();
    for (const r of [...rootRevs, ...otherRevs]) {
      const res = await verifySingleRevocation({
        orgRootPublicKey: rootKeyText,
        rootKeyId,
        verifiedGrantBytes,
        otherVerifiedRevocations: verifiedRevBytes,
        rev: {
          keyid: r.keyid,
          issuer: r.issuer,
          effectiveFrom: r.effectiveFrom ?? 0,
          issuedAt: r.issuedAt ?? 0,
          bytes: r.rawBytes,
        },
        at,
      });
      if (res.ok) {
        verifiedRevBytes.push(r.rawBytes);
        revOutcomes.set(r, { status: 'valid' });
      } else {
        revOutcomes.set(r, { status: res.status, reason: res.reason });
      }
    }
    for (const r of scannedRevs.parsed) {
      const outcome = revOutcomes.get(r)!;
      revocations.push({
        file: r.file,
        kind: 'revocation',
        keyid: r.keyid,
        principal: r.principal,
        issuer: r.issuer,
        status: outcome.status,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      });
    }
  } else {
    for (const r of scannedRevs.parsed) {
      revocations.push({
        file: r.file,
        kind: 'revocation',
        keyid: r.keyid,
        principal: r.principal,
        issuer: r.issuer,
        status: 'unverifiable',
        reason: rootUnavailableReason,
      });
    }
  }

  // Evaluate each local grant against unambiguous grants + verified revocations.
  const unambiguousGrantBytes = unambiguousGrants.map((g) => g.rawBytes);
  const grants: LocalTrustFileSummary[] = [...scannedGrants.malformed];
  for (const g of scannedGrants.parsed) {
    if (!rootPresent || rootKeyText === undefined) {
      grants.push({
        file: g.file,
        kind: 'grant',
        keyid: g.keyid,
        principal: g.principal,
        issuer: g.issuer,
        status: 'unverifiable',
        reason: rootUnavailableReason,
      });
    } else if (duplicateKeySet.has(g.keyid)) {
      grants.push({
        file: g.file,
        kind: 'grant',
        keyid: g.keyid,
        principal: g.principal,
        issuer: g.issuer,
        status: 'invalid',
        reason: `duplicate conflicting grant files for '${g.keyid}' in ${gDir}`,
      });
    } else {
      const decision = await inspectEnrollmentChain({
        orgRootPublicKey: rootKeyText,
        grants: unambiguousGrantBytes,
        revocations: verifiedRevBytes,
        targetKeyId: g.keyid,
        at,
      });
      grants.push({
        file: g.file,
        kind: 'grant',
        keyid: g.keyid,
        principal: g.principal,
        issuer: g.issuer,
        status: decision.kind === 'verified' ? 'valid' : decision.kind,
        ...(decision.kind === 'verified' ? {} : { reason: decision.reason }),
      });
    }
  }

  // allowed_signers
  const asPath = allowedSignersPath(env);
  let asPresent = false;
  let asEntryCount = 0;
  let asParseErrors = 0;
  const asKeyIds: string[] = [];
  try {
    const resolved = resolveAllowedSigners(env);
    if (resolved.kind === 'present') {
      asPresent = true;
      const parsed = parseAllowedSigners(resolved.text);
      asEntryCount = parsed.entries.length;
      asParseErrors = parsed.errors.length;
      for (const entry of parsed.entries) {
        asKeyIds.push(keyidFromBlob(entry.keyBlob));
      }
    }
  } catch {
    asPresent = true;
    asParseErrors = 1;
  }

  // Strictly read-only principal key discovery: avoid calling `keys.inspect()`
  // when `listRefs()` reports no stored keys (which prevents creating
  // `~/.owenloop/keys` on the file backend during read-only `trust status`).
  const principalKeys: LocalPrincipalKeySummary[] = [];
  if (args.keys !== undefined && args.principalRefs !== undefined) {
    let existingRefsSet: Set<string> | undefined;
    if (typeof args.keys.listRefs === 'function') {
      try {
        existingRefsSet = new Set(args.keys.listRefs().map((r) => `${r.origin}\0${r.kind}\0${r.id}`));
      } catch {
        existingRefsSet = undefined;
      }
    }
    for (const ref of args.principalRefs) {
      if (existingRefsSet !== undefined && !existingRefsSet.has(`${ref.origin}\0${ref.kind}\0${ref.id}`)) {
        principalKeys.push({ kind: ref.kind, id: ref.id, exists: false });
        continue;
      }
      try {
        const info = await args.keys.inspect(ref);
        principalKeys.push({
          kind: ref.kind,
          id: ref.id,
          exists: info.exists,
          ...(info.backend !== undefined ? { backend: info.backend } : {}),
          ...(info.publicKey !== undefined
            ? {
                keyid: info.publicKey.keyid,
                openSshPublicKey: info.publicKey.openSshPublicKey,
                inAllowedSigners: asKeyIds.includes(info.publicKey.keyid),
              }
            : {}),
        });
      } catch {
        principalKeys.push({ kind: ref.kind, id: ref.id, exists: false });
      }
    }
  }

  return {
    sshKeygenSupported: probeSshKeygenY(),
    orgRoot: {
      present: rootPresent,
      state: rootState,
      ...(rootError !== undefined ? { error: rootError } : {}),
      path: rootPath,
      ...(rootKeyId !== undefined ? { keyid: rootKeyId } : {}),
      privateKeyOnDisk,
      privateKeyPath: rootPrivPath,
    },
    ...(strandedLegacyError !== undefined ? { strandedLegacyError } : {}),
    grantsDir: gDir,
    revocationsDir: rDir,
    grants,
    revocations,
    duplicateKeyIds,
    allowedSigners: {
      present: asPresent,
      path: asPath,
      entryCount: asEntryCount,
      parseErrors: asParseErrors,
      keyids: asKeyIds,
    },
    principalKeys,
  };
}

export interface TrustSyncConflict {
  kind: 'grant' | 'revocation';
  keyid: string;
  localFile: string;
  reason: string;
}

export interface TrustSyncResult {
  synced: boolean;
  reason?: string;
  grantsWritten: Array<{ keyid: string; principal: string; path: string }>;
  revocationsWritten: Array<{ keyid: string; effectiveFrom: number; path: string }>;
  unchanged: number;
  skipped: number;
  conflicts: TrustSyncConflict[];
  warnings: string[];
}

function trustKeyHashHex(keyid: string): string {
  return createHash('sha256').update(keyid).digest('hex');
}

function envelopeDigestHex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Phase 3: Cryptographically verify hub-relayed enrollment grants & revocations
 * against the pinned local `org-root.pub`, and persist ONLY verified records
 * into `~/.owenloop/grants` and `~/.owenloop/revocations`.
 *
 * Hardened against batch-poisoning & silent revocation suppression:
 * - Deduplicates identical hub envelopes by canonical authenticated digest.
 * - Drops malformed envelopes or envelopes naming the org-root as subject
 *   without poisoning valid peers in the same batch.
 * - Verifies grants iteratively outward from `org-root` (isolated from
 *   unverified revocations so a forged revocation cannot block valid grants or
 *   revocations).
 * - Verifies each candidate revocation independently against verified grants.
 * - Never classifies an unverified/forged hub envelope as a local conflict.
 * - Supports multiple distinct verified revocations per `revokedKey` (e.g., a
 *   backdated org-root revocation superseding an earlier revocation).
 */
export async function syncVerifiedEnrollments(args: {
  env: Record<string, string | undefined>;
  envelopes: unknown[];
  at?: number;
  signal?: AbortSignal;
}): Promise<TrustSyncResult> {
  const { env, envelopes, signal } = args;
  const at = args.at ?? Date.now();
  const root = resolveOrgRoot(env);
  if (root.kind === 'absent') {
    return {
      synced: false,
      reason: `no org-root.pub found at '${root.path}' — run \`owenloop trust init\` (org admin) or copy your org's org-root.pub there first`,
      grantsWritten: [],
      revocationsWritten: [],
      unchanged: 0,
      skipped: envelopes.length,
      conflicts: [],
      warnings: [],
    };
  }
  assertEd25519PubText(root.publicKey, 'org root public key');
  const rootDesc = publicKeyDescriptor(root.publicKey);
  const rootKeyId = rootDesc.keyid;
  assertNoStrandedLegacyGrants(env);

  const gDir = grantsDir(env);
  const rDir = revocationsDir(env);
  const localGrantsScanned = scanLocalTrustDir(gDir, '.grant.dsse', 'grant');
  const localRevsScanned = scanLocalTrustDir(rDir, '.revocation.dsse', 'revocation');

  // Map local grants by keyid, detecting any pre-existing local duplicates.
  const localGrantsByKey = new Map<string, ParsedLocalEnvelope[]>();
  for (const row of localGrantsScanned.parsed) {
    const list = localGrantsByKey.get(row.keyid) ?? [];
    if (!list.some((existing) => existing.canonicalBytes.equals(row.canonicalBytes))) {
      list.push(row);
    }
    localGrantsByKey.set(row.keyid, list);
  }
  const localRevDigestsByKey = new Map<string, Set<string>>();
  for (const row of localRevsScanned.parsed) {
    const set = localRevDigestsByKey.get(row.keyid) ?? new Set<string>();
    set.add(envelopeDigestHex(row.canonicalBytes));
    localRevDigestsByKey.set(row.keyid, set);
  }

  // Decode, normalize (authenticated DSSE fields only), and deduplicate hub
  // envelopes by canonical digest. Never poison the batch on bad rows.
  interface HubGrantCandidate {
    keyid: string;
    principal: string;
    grantedBy: string;
    digest: string;
    bytes: Buffer;
  }
  interface HubRevCandidate {
    keyid: string;
    principal: string;
    revokedBy: string;
    effectiveFrom: number;
    issuedAt: number;
    digest: string;
    bytes: Buffer;
  }

  const seenDigests = new Set<string>();
  const grantCandidates: HubGrantCandidate[] = [];
  const revCandidates: HubRevCandidate[] = [];
  const warnings: string[] = [];
  let skipped = 0;

  for (const raw of envelopes) {
    signal?.throwIfAborted();
    try {
      const parsedObj: unknown =
        typeof raw === 'string' || raw instanceof Uint8Array
          ? JSON.parse(Buffer.from(raw).toString('utf8'))
          : raw;
      const decoded = decodeDsseEnvelope(parsedObj);
      const isGrant = decoded.payloadType === PAYLOAD_TYPE_ENROLLMENT_GRANT;
      const isRev = decoded.payloadType === PAYLOAD_TYPE_REVOCATION;
      if (!isGrant && !isRev) {
        skipped += 1;
        continue;
      }
      const payload: unknown = JSON.parse(decoded.payloadBytes.toString('utf8'));
      const shape = validateValue(isGrant ? enrollmentGrantSchema : revocationSchema, payload);
      if (!shape.valid) {
        skipped += 1;
        continue;
      }
      const { canonicalBytes } = normalizeDsseEnvelope(parsedObj);
      const digest = envelopeDigestHex(canonicalBytes);
      if (seenDigests.has(digest)) {
        // Exact duplicate inside the hub relay batch — collapse cleanly.
        continue;
      }
      seenDigests.add(digest);

      if (isGrant) {
        const g = payload as EnrollmentGrantRecord;
        if (g.newKey.keyid === rootKeyId) {
          skipped += 1;
          warnings.push(`ignored hub grant targeting org root '${rootKeyId}'`);
          continue;
        }
        grantCandidates.push({
          keyid: g.newKey.keyid,
          principal: `${g.principal.kind}:${g.principal.id}`,
          grantedBy: g.grantedBy,
          digest,
          bytes: canonicalBytes,
        });
      } else {
        const r = payload as RevocationRecord;
        if (r.revokedKey === rootKeyId) {
          skipped += 1;
          warnings.push(`ignored hub revocation targeting org root '${rootKeyId}'`);
          continue;
        }
        revCandidates.push({
          keyid: r.revokedKey,
          principal: `${r.principal.kind}:${r.principal.id}`,
          revokedBy: r.revokedBy,
          effectiveFrom: r.effectiveFrom,
          issuedAt: r.issuedAt,
          digest,
          bytes: canonicalBytes,
        });
      }
    } catch {
      skipped += 1;
    }
  }

  // Seed verified grant anchors from unambiguous, cryptographically verified local grants.
  const verifiedGrantPool = new Map<string, Buffer>();
  const unambiguousLocalGrants: ParsedLocalEnvelope[] = [];
  for (const [keyid, list] of localGrantsByKey.entries()) {
    if (list.length === 1 && keyid !== rootKeyId) {
      unambiguousLocalGrants.push(list[0]!);
    }
  }
  const localGrantBytesAll = unambiguousLocalGrants.map((g) => g.canonicalBytes);
  for (const lg of unambiguousLocalGrants) {
    signal?.throwIfAborted();
    const check = await inspectEnrollmentChain({
      orgRootPublicKey: rootDesc.openSshPublicKey,
      grants: localGrantBytesAll,
      revocations: [],
      targetKeyId: lg.keyid,
      at,
    });
    if (check.kind === 'verified') {
      verifiedGrantPool.set(lg.keyid, lg.canonicalBytes);
    }
  }

  // Iteratively verify hub candidate grants outward from org-root.
  // Each candidate is verified in isolation against `verifiedGrantPool` (with
  // `revocations: []` so unverified revocations cannot poison grant chain
  // discovery). If two distinct verified hub grants target the same keyid,
  // record a conflict and do not persist either.
  const verifiedHubGrantsByKey = new Map<string, HubGrantCandidate[]>();
  const remaining = [...grantCandidates];
  const maxPasses = remaining.length + 1;
  for (let pass = 0; pass < maxPasses && remaining.length > 0; pass += 1) {
    signal?.throwIfAborted();
    let progressed = false;
    const nextRemaining: HubGrantCandidate[] = [];

    for (const candidate of remaining) {
      signal?.throwIfAborted();
      const parentKnown =
        candidate.grantedBy === rootKeyId || verifiedGrantPool.has(candidate.grantedBy);
      if (!parentKnown) {
        nextRemaining.push(candidate);
        continue;
      }

      // Build chain grant set excluding any prior grant for candidate.keyid so
      // candidate is verified purely on its own signature and parent chain.
      const poolWithoutTarget: Uint8Array[] = [];
      for (const [k, b] of verifiedGrantPool.entries()) {
        if (k !== candidate.keyid) poolWithoutTarget.push(b);
      }
      poolWithoutTarget.push(candidate.bytes);

      const decision = await inspectEnrollmentChain({
        orgRootPublicKey: rootDesc.openSshPublicKey,
        grants: poolWithoutTarget,
        revocations: [],
        targetKeyId: candidate.keyid,
        at,
      });

      if (decision.kind === 'verified') {
        const list = verifiedHubGrantsByKey.get(candidate.keyid) ?? [];
        list.push(candidate);
        verifiedHubGrantsByKey.set(candidate.keyid, list);
        if (list.length === 1 && !verifiedGrantPool.has(candidate.keyid)) {
          verifiedGrantPool.set(candidate.keyid, candidate.bytes);
          progressed = true;
        }
      } else {
        skipped += 1;
      }
    }

    remaining.length = 0;
    remaining.push(...nextRemaining);
    if (!progressed) break;
  }
  // Any remaining hub grants whose parent never resolved are unverified.
  skipped += remaining.length;

  const conflicts: TrustSyncConflict[] = [];
  const grantsWritten: TrustSyncResult['grantsWritten'] = [];
  const revocationsWritten: TrustSyncResult['revocationsWritten'] = [];
  let unchanged = 0;

  // Persist verified hub grants only after cryptographic verification.
  for (const [keyid, verifiedList] of verifiedHubGrantsByKey.entries()) {
    if (verifiedList.length > 1) {
      const existingLocal = localGrantsByKey.get(keyid)?.[0];
      conflicts.push({
        kind: 'grant',
        keyid,
        localFile: existingLocal?.file ?? join(gDir, `${trustKeyHashHex(keyid)}.grant.dsse`),
        reason: `hub relayed ${verifiedList.length} conflicting verified grants for '${keyid}'`,
      });
      continue;
    }
    const candidate = verifiedList[0]!;
    const localList = localGrantsByKey.get(keyid) ?? [];
    if (localList.length > 1) {
      conflicts.push({
        kind: 'grant',
        keyid,
        localFile: localList[0]!.file,
        reason: `multiple conflicting local grant files already exist for '${keyid}'`,
      });
      continue;
    }
    const existing = localList[0];
    if (existing !== undefined) {
      if (existing.canonicalBytes.equals(candidate.bytes)) {
        unchanged += 1;
      } else {
        conflicts.push({
          kind: 'grant',
          keyid,
          localFile: existing.file,
          reason: `local grant file '${existing.file}' differs from verified hub-relayed grant for '${keyid}'`,
        });
      }
      continue;
    }
    const outPath = join(gDir, `${trustKeyHashHex(keyid)}.grant.dsse`);
    writeTrustFileAtomic(outPath, candidate.bytes, 0o644, env);
    grantsWritten.push({ keyid, principal: candidate.principal, path: outPath });
  }

  // Verify local revocations first to seed `verifiedRevPool` for issuer checks,
  // then verify every hub revocation independently (root-issued first).
  const allVerifiedGrantBytes = [...verifiedGrantPool.values()];
  const verifiedRevPool: Uint8Array[] = [];
  for (const lr of localRevsScanned.parsed) {
    signal?.throwIfAborted();
    const res = await verifySingleRevocation({
      orgRootPublicKey: rootDesc.openSshPublicKey,
      rootKeyId,
      verifiedGrantBytes: allVerifiedGrantBytes,
      otherVerifiedRevocations: verifiedRevPool,
      rev: {
        keyid: lr.keyid,
        issuer: lr.issuer,
        effectiveFrom: lr.effectiveFrom ?? 0,
        issuedAt: lr.issuedAt ?? 0,
        bytes: lr.canonicalBytes,
      },
      at,
    });
    if (res.ok) verifiedRevPool.push(lr.canonicalBytes);
  }

  const orderedHubRevs = [
    ...revCandidates.filter((r) => r.revokedBy === rootKeyId),
    ...revCandidates.filter((r) => r.revokedBy !== rootKeyId),
  ];
  for (const rev of orderedHubRevs) {
    signal?.throwIfAborted();
    const res = await verifySingleRevocation({
      orgRootPublicKey: rootDesc.openSshPublicKey,
      rootKeyId,
      verifiedGrantBytes: allVerifiedGrantBytes,
      otherVerifiedRevocations: verifiedRevPool,
      rev: {
        keyid: rev.keyid,
        issuer: rev.revokedBy,
        effectiveFrom: rev.effectiveFrom,
        issuedAt: rev.issuedAt,
        bytes: rev.bytes,
      },
      at,
    });
    if (!res.ok) {
      skipped += 1;
      continue;
    }
    verifiedRevPool.push(rev.bytes);

    const existingDigests = localRevDigestsByKey.get(rev.keyid) ?? new Set<string>();
    if (existingDigests.has(rev.digest)) {
      unchanged += 1;
      continue;
    }
    // Support multiple distinct verified revocations per keyid (e.g., an
    // org-root backdated revocation arriving after a delegate revocation).
    const defaultPath = join(rDir, `${trustKeyHashHex(rev.keyid)}.revocation.dsse`);
    const outPath =
      lstatSync(defaultPath, { throwIfNoEntry: false }) === undefined
        ? defaultPath
        : join(rDir, `${trustKeyHashHex(rev.keyid)}-${rev.digest.slice(0, 12)}.revocation.dsse`);
    writeTrustFileAtomic(outPath, rev.bytes, 0o644, env);
    existingDigests.add(rev.digest);
    localRevDigestsByKey.set(rev.keyid, existingDigests);
    revocationsWritten.push({ keyid: rev.keyid, effectiveFrom: rev.effectiveFrom, path: outPath });
  }

  if (skipped > 0) {
    warnings.push(`skipped ${skipped} unverified or malformed hub enrollment record(s)`);
  }

  return {
    synced: true,
    grantsWritten,
    revocationsWritten,
    unchanged,
    skipped,
    conflicts,
    warnings,
  };
}
