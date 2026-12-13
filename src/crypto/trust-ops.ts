/**
 * Operator-facing trust & enrollment helpers for CLI ergonomics, diagnostics,
 * and verified hub-to-local enrollment sync (Phases 1 & 3).
 *
 * Security invariants preserved:
 * - Never prints, logs, or persists private key bytes to stdout/stderr.
 * - Symlink-refusing atomic writes for every local trust artifact.
 * - Hub remains a pure courier: `syncVerifiedEnrollments` verifies every
 *   relayed grant/revocation cryptographically against the pinned local
 *   `org-root.pub` before writing anything to `~/.owenloop/grants` or
 *   `~/.owenloop/revocations`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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
import { enrollmentRosterStatuses } from './roster-status.ts';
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
  const preset = TRUST_PRESETS[raw as TrustPresetName];
  if (preset === undefined) {
    throw new Error(
      `invalid --preset '${raw}': expected one of human-admin, human-author, machine-worker`,
    );
  }
  return structuredClone(preset);
}

/**
 * Parse `--effective-from`: accepts either non-negative integer epoch ms
 * (existing format) or an ISO-8601 date/time string (e.g. `2026-12-13T00:00:00Z`).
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
  // Require explicit ISO-8601 date prefix so arbitrary strings aren't coerced by Date.parse.
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
    throw new Error(
      `invalid --effective-from '${raw}': expected epoch milliseconds or an ISO-8601 timestamp (e.g. 2026-12-13T00:00:00Z)`,
    );
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`invalid --effective-from '${raw}': could not parse timestamp`);
  }
  return ms;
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
  assertEd25519PubText(record.newKey.openSshPublicKey, 'enrollment key');
  const desc = publicKeyDescriptor(record.newKey.openSshPublicKey);
  if (desc.keyid !== record.newKey.keyid) {
    throw new Error(
      `grant --payload keyid '${record.newKey.keyid}' does not match its openSshPublicKey fingerprint '${desc.keyid}'`,
    );
  }
  return record;
}

/**
 * Materialize an OpenSSH private key read from an already-open file descriptor
 * (such as `av inject --mode=fd +OWENLOOP_ORG_ROOT_KEY_PRODUCTION:3`) into a
 * private 0700 temp directory with 0600 permissions, run `fn(keyPath)`, and
 * remove the temp directory unconditionally in `finally`.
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
    pem = readFileSync(fd);
  } catch (error) {
    throw new Error(`cannot read --signing-key-fd ${fd}: ${(error as Error).message}`);
  }
  if (pem.length === 0) {
    throw new Error(`--signing-key-fd ${fd} produced empty key material`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-key-fd-'));
  chmodSync(dir, 0o700);
  const keyPath = join(dir, 'signing-key');
  try {
    writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' });
    return await fn(keyPath);
  } finally {
    pem.fill(0);
    rmSync(dir, { recursive: true, force: true });
  }
}

function mkdirRefusingSymlinkLocal(dir: string): void {
  const parts: string[] = [];
  let cursor = resolve(dir);
  while (true) {
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) throw new Error(`path is a symlink: ${cursor}`);
      if (!stat.isDirectory()) throw new Error(`path is not a directory: ${cursor}`);
      break;
    }
    parts.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    mkdirSync(parts[i]!, { mode: 0o700 });
  }
}

export function writeTrustFileAtomic(path: string, bytes: Buffer | Uint8Array | string, mode = 0o644): void {
  const parent = dirname(path);
  mkdirRefusingSymlinkLocal(parent);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`path is a symlink: ${path}`);
  if (stat !== undefined && !stat.isFile()) throw new Error(`path is not a regular file: ${path}`);

  let tempDir: string | undefined;
  try {
    tempDir = mkdtempSync(join(parent, '.owenloop-trust-'));
    chmodSync(tempDir, 0o700);
    const temp = join(tempDir, basename(path));
    writeFileSync(temp, bytes, { mode, flag: 'wx' });
    renameSync(temp, path);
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

/**
 * Safely append a trusted Ed25519 signer line to `~/.owenloop/allowed_signers`
 * (`0600`), deduplicating any existing entry matching the same principal & key.
 */
export function addAllowedSigner(
  env: Record<string, string | undefined>,
  principal: string,
  descriptor: PublicKeyDescriptor,
): AllowSignerResult {
  const trimmedPrincipal = principal.trim();
  if (trimmedPrincipal === '' || /\s/.test(trimmedPrincipal)) {
    throw new Error(`invalid --principal '${principal}': expected a non-empty principal without whitespace`);
  }
  const path = allowedSignersPath(env);
  const existing = resolveAllowedSigners(env);
  let currentText = '';
  if (existing.kind === 'present') {
    currentText = existing.text;
    const parsed = parseAllowedSigners(currentText);
    for (const entry of parsed.entries) {
      if (
        entry.principals.includes(trimmedPrincipal) &&
        keyidFromBlob(entry.keyBlob) === descriptor.keyid
      ) {
        return { path, principal: trimmedPrincipal, keyid: descriptor.keyid, status: 'already-present' };
      }
    }
  }
  const keyLine = descriptor.openSshPublicKey.trim();
  const entryLine = `${trimmedPrincipal} ${keyLine}`;
  const prefix = currentText === '' ? '' : currentText.endsWith('\n') ? currentText : `${currentText}\n`;
  writeTrustFileAtomic(path, `${prefix}${entryLine}\n`, 0o600);
  return { path, principal: trimmedPrincipal, keyid: descriptor.keyid, status: 'added' };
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
  const res = spawnSync('ssh-keygen', ['-Y', 'find-principals', '-h'], {
    stdio: 'ignore',
    timeout: 5_000,
  });
  if (res.error !== undefined) return false;
  // OpenSSH prints usage and exits non-zero (typically 1) when -Y is supported;
  // check `-Y` support more directly via stderr of `-Y`.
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
      const canonicalBytes = Buffer.from(canonicalValueBytes(envelope));
      if (expectedKind === 'grant') {
        const g = payload as EnrollmentGrantRecord;
        parsed.push({
          file,
          kind: 'grant',
          keyid: g.newKey.keyid,
          principal: `${g.principal.kind}:${g.principal.id}`,
          issuer: g.grantedBy,
          canonicalBytes,
          rawBytes,
        });
      } else {
        const r = payload as RevocationRecord;
        parsed.push({
          file,
          kind: 'revocation',
          keyid: r.revokedKey,
          principal: `${r.principal.kind}:${r.principal.id}`,
          issuer: r.revokedBy,
          canonicalBytes,
          rawBytes,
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

export async function inspectLocalTrustState(args: {
  env: Record<string, string | undefined>;
  keys?: Pick<PrincipalKeyManager, 'inspect'>;
  principalRefs?: Array<{ origin: string; kind: PrincipalKind; id: string }>;
  at?: number;
}): Promise<LocalTrustInspection> {
  const { env } = args;
  const at = args.at ?? Date.now();
  const rootPath = orgRootPublicKeyPath(env);
  const rootPrivPath = orgRootPrivateKeyPath(env);
  const privateKeyOnDisk = lstatSync(rootPrivPath, { throwIfNoEntry: false }) !== undefined;

  let rootPresent = false;
  let rootKeyText: string | undefined;
  let rootKeyId: string | undefined;
  try {
    const resolved = resolveOrgRoot(env);
    if (resolved.kind === 'present') {
      rootPresent = true;
      rootKeyText = resolved.publicKey;
      rootKeyId = publicKeyDescriptor(resolved.publicKey).keyid;
    }
  } catch {
    rootPresent = true; // present but malformed
  }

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
  const byKey = new Map<string, ParsedLocalEnvelope[]>();
  for (const g of scannedGrants.parsed) {
    const list = byKey.get(g.keyid) ?? [];
    list.push(g);
    byKey.set(g.keyid, list);
  }
  const duplicateKeyIds: string[] = [];
  const uniqueGrantBytes: Uint8Array[] = [];
  for (const [keyid, list] of byKey.entries()) {
    const distinct = list.filter((row, idx) =>
      list.findIndex((other) => other.canonicalBytes.equals(row.canonicalBytes)) === idx,
    );
    if (distinct.length > 1) {
      duplicateKeyIds.push(keyid);
    }
    if (distinct[0] !== undefined) uniqueGrantBytes.push(distinct[0].rawBytes);
  }

  const uniqueRevBytes = scannedRevs.parsed.map((r) => r.rawBytes);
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
        reason: `org-root.pub is absent at '${rootPath}'`,
      });
    } else if (duplicateKeyIds.includes(g.keyid)) {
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
        grants: uniqueGrantBytes,
        revocations: uniqueRevBytes,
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

  const revocations: LocalTrustFileSummary[] = [
    ...scannedRevs.malformed,
    ...scannedRevs.parsed.map((r) => ({
      file: r.file,
      kind: 'revocation' as const,
      keyid: r.keyid,
      principal: r.principal,
      issuer: r.issuer,
      status: rootPresent && rootKeyText !== undefined ? ('valid' as const) : ('unverifiable' as const),
      ...(rootPresent && rootKeyText !== undefined ? {} : { reason: `org-root.pub is absent at '${rootPath}'` }),
    })),
  ];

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

  const principalKeys: LocalPrincipalKeySummary[] = [];
  if (args.keys !== undefined && args.principalRefs !== undefined) {
    for (const ref of args.principalRefs) {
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
}

function trustKeyHashHex(keyid: string): string {
  return createHash('sha256').update(keyid).digest('hex');
}

/**
 * Phase 3: Cryptographically verify hub-relayed enrollment grants & revocations
 * against the pinned local `org-root.pub`, and persist ONLY verified records
 * into `~/.owenloop/grants` and `~/.owenloop/revocations`.
 *
 * - Forged, unchained, or malformed hub envelopes are never written to disk.
 * - Byte-identical local files are left untouched (`unchanged`).
 * - Conflicting local files for the same `(kind, keyid)` are never silently
 *   overwritten; they are surfaced in `conflicts` with exact file paths so the
 *   operator can reconcile them cleanly.
 */
export async function syncVerifiedEnrollments(args: {
  env: Record<string, string | undefined>;
  envelopes: unknown[];
  at?: number;
}): Promise<TrustSyncResult> {
  const { env, envelopes } = args;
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
    };
  }
  assertNoStrandedLegacyGrants(env);

  const gDir = grantsDir(env);
  const rDir = revocationsDir(env);
  const localGrantsScanned = scanLocalTrustDir(gDir, '.grant.dsse', 'grant');
  const localRevsScanned = scanLocalTrustDir(rDir, '.revocation.dsse', 'revocation');

  const localGrantByKey = new Map<string, ParsedLocalEnvelope>();
  for (const row of localGrantsScanned.parsed) {
    if (!localGrantByKey.has(row.keyid)) localGrantByKey.set(row.keyid, row);
  }
  const localRevByKey = new Map<string, ParsedLocalEnvelope>();
  for (const row of localRevsScanned.parsed) {
    if (!localRevByKey.has(row.keyid)) localRevByKey.set(row.keyid, row);
  }

  // Filter out hub envelopes that conflict with an existing different local
  // file for the same (kind, keyid) so one conflict does not poison verification
  // of all other valid org keys.
  const conflicts: TrustSyncConflict[] = [];
  const candidateEnvelopes: unknown[] = [];
  const candidateDecoded: Array<{ kind: 'grant' | 'revocation'; keyid: string; bytes: Buffer }> = [];
  let skipped = 0;

  for (const raw of envelopes) {
    try {
      const envelope: unknown =
        typeof raw === 'string' || raw instanceof Uint8Array
          ? JSON.parse(Buffer.from(raw).toString('utf8'))
          : raw;
      const decoded = decodeDsseEnvelope(envelope);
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
      const kind = isGrant ? ('grant' as const) : ('revocation' as const);
      const keyid = isGrant
        ? (payload as EnrollmentGrantRecord).newKey.keyid
        : (payload as RevocationRecord).revokedKey;
      const bytes = Buffer.from(canonicalValueBytes(envelope));
      const existingLocal = isGrant ? localGrantByKey.get(keyid) : localRevByKey.get(keyid);
      if (existingLocal !== undefined && !existingLocal.canonicalBytes.equals(bytes)) {
        conflicts.push({
          kind,
          keyid,
          localFile: existingLocal.file,
          reason: `local ${kind} file '${existingLocal.file}' differs from hub-relayed ${kind} for '${keyid}'`,
        });
        continue;
      }
      candidateEnvelopes.push(envelope);
      candidateDecoded.push({ kind, keyid, bytes });
    } catch {
      skipped += 1;
    }
  }

  if (candidateEnvelopes.length === 0) {
    return {
      synced: true,
      grantsWritten: [],
      revocationsWritten: [],
      unchanged: 0,
      skipped,
      conflicts,
    };
  }

  const statuses = await enrollmentRosterStatuses({
    envelopes: candidateEnvelopes,
    localGrants: localGrantsScanned.parsed.map((r) => r.rawBytes),
    localRevocations: localRevsScanned.parsed.map((r) => r.rawBytes),
    orgRootPublicKey: root.publicKey,
    at,
  });

  const grantsWritten: TrustSyncResult['grantsWritten'] = [];
  const revocationsWritten: TrustSyncResult['revocationsWritten'] = [];
  let unchanged = 0;

  for (let i = 0; i < statuses.length; i += 1) {
    const status = statuses[i]!;
    const meta = candidateDecoded[i]!;
    if (status.kind === 'enrolled') {
      const existing = localGrantByKey.get(status.keyid);
      if (existing !== undefined && existing.canonicalBytes.equals(meta.bytes)) {
        unchanged += 1;
        continue;
      }
      const outPath = join(gDir, `${trustKeyHashHex(status.keyid)}.grant.dsse`);
      writeTrustFileAtomic(outPath, meta.bytes, 0o644);
      grantsWritten.push({ keyid: status.keyid, principal: status.principal, path: outPath });
    } else if (status.kind === 'revocation') {
      const existing = localRevByKey.get(status.keyid);
      if (existing !== undefined && existing.canonicalBytes.equals(meta.bytes)) {
        unchanged += 1;
        continue;
      }
      const outPath = join(rDir, `${trustKeyHashHex(status.keyid)}.revocation.dsse`);
      writeTrustFileAtomic(outPath, meta.bytes, 0o644);
      revocationsWritten.push({ keyid: status.keyid, effectiveFrom: status.effectiveFrom, path: outPath });
    } else {
      skipped += 1;
    }
  }

  return {
    synced: true,
    grantsWritten,
    revocationsWritten,
    unchanged,
    skipped,
    conflicts,
  };
}
