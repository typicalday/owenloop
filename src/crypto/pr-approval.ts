/**
 * Cryptographically signed human PR approvals (`owenloop-pr-approval.v1`).
 *
 * Keeps core signing and verification strictly free of hub/CLI coupling and
 * ambient filesystem trust roots:
 *   - `buildPrApprovalRecord` validates every subject field and canonicalizes
 *     `protectedPaths` by deduplicating and sorting in UTF-16 code-unit order.
 *   - `signPrApprovalWithHumanKey` signs exclusively with an already-enrolled
 *     local `human` Ed25519 key via read-only `resolveRef` + `inspect` (never
 *     calling `ensure()`), validating the record before materializing the key.
 *   - `verifyPrApproval` requires explicit `allowedSignersText` or Ed25519
 *     `allowedPublicKeys`, verifies the DSSEv1 signature BEFORE parsing or
 *     validating payload JSON, enforces `attesterKeyId === verified.keyid`,
 *     enforces canonical sorted unique `protectedPaths`, and binds exact PR
 *     expectations.
 */

import { createHash } from 'node:crypto';
import { parseAllowedSigners } from './allowed-signers.ts';
import { canonicalValueBytes } from './canonical.ts';
import {
  DSSE_SSH_NAMESPACE,
  DsseEnvelopeError,
  decodeDsseEnvelope,
  dsseSignPrApproval,
  dsseVerifyPrApproval,
} from './dsse.ts';
import type { DsseEnvelope } from './dsse.ts';
import { assertKeyRef, publicKeyDescriptor } from './keys.ts';
import type { PrincipalKeyManager, PrincipalKeyRef, PublicKeyDescriptor } from './keys.ts';
import type { PrApprovalRecord } from './records.ts';
import { SshSignerError, assertEd25519PubText, createSshSigner } from './ssh.ts';
import type { Signer, SshProcessAdapter } from './ssh.ts';
import { prApprovalSchema } from '../schemas/index.ts';
import { summarizeIssues, validateValue } from '../schema.ts';

const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const KEYID_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const WORKFLOW_ID_RE = /^wf_[0-9a-f]{24}$/;
const FORBIDDEN_ALLOWED_SIGNER_PRINCIPAL_RE = /[\s,*"'?!\\]/;

/** Read-only + ephemeral-signing subset of `PrincipalKeyManager` (deliberately omits `ensure`). */
export type HumanSigningKeyStore = Pick<PrincipalKeyManager, 'resolveRef' | 'inspect' | 'withSigningKey'>;

/** Inputs for building a closed `PrApprovalRecord`. */
export interface BuildPrApprovalRecordInput {
  repository: string;
  pullRequest: number;
  baseSha: string;
  headSha: string;
  treeSha: string;
  protectedPaths: readonly string[];
  reasons: readonly string[];
  approvedBy: string;
  attesterKeyId: string;
  approvedAt: number;
  workflowId?: string;
}

/** Result of signing a `PrApprovalRecord` into a DSSEv1 envelope. */
export interface SignedPrApproval {
  envelope: DsseEnvelope;
  record: PrApprovalRecord;
  payloadDigest: string;
}

/** Inputs for signing a PR approval with an already-enrolled local human key. */
export interface SignPrApprovalWithHumanKeyInput {
  keys: HumanSigningKeyStore;
  origin?: string;
  principalKeyRef?: PrincipalKeyRef;
  repository: string;
  pullRequest: number;
  baseSha: string;
  headSha: string;
  treeSha: string;
  protectedPaths: readonly string[];
  reasons: readonly string[];
  approvedBy?: string;
  approvedAt?: number;
  workflowId?: string;
  namespace?: string;
  sshProcess?: SshProcessAdapter;
  tempDir?: (prefix: string) => string;
}

/** Result of signing with a local human principal key. */
export interface SignedPrApprovalWithHumanKey extends SignedPrApproval {
  principalKeyRef: PrincipalKeyRef;
  publicKey: PublicKeyDescriptor;
}

/** Explicit allowed Ed25519 public key input (bare line or named principal + key line). */
export type AllowedPublicKeyInput = string | { principal?: string; publicKey: string };

/** Exact PR subject fields enforced after cryptographic verification. */
export interface PrApprovalExpectation {
  repository?: string;
  pullRequest?: number;
  baseSha?: string;
  headSha?: string;
  treeSha?: string;
  protectedPaths?: readonly string[];
  workflowId?: string;
}

/** Inputs to `verifyPrApproval`. At least one explicit trust root is required. */
export interface VerifyPrApprovalInput {
  /** DSSEv1 envelope object, JSON string, or raw UTF-8 JSON bytes. */
  envelope: unknown;
  /** Explicit OpenSSH `allowed_signers` text. */
  allowedSignersText?: string;
  /** Explicit Ed25519 OpenSSH public keys. */
  allowedPublicKeys?: ReadonlyArray<AllowedPublicKeyInput>;
  /** Exact PR subject expectations to enforce after cryptographic verification. */
  expected?: PrApprovalExpectation;
}

/** Optional signer/process seams for `verifyPrApproval`. */
export interface VerifyPrApprovalOptions {
  signerForPrincipal?: (args: {
    principal: string;
    allowedSignersText: string;
  }) => Pick<Signer, 'verify'> & { dispose?: () => void };
  sshProcess?: SshProcessAdapter;
  namespace?: string;
  tempDir?: (prefix: string) => string;
}

/** Discriminated verification outcome for a PR approval DSSEv1 envelope. */
export type PrApprovalVerdict =
  | {
      kind: 'verified';
      record: PrApprovalRecord;
      attesterKeyId: string;
      principal: string;
      payloadDigest: string;
    }
  | { kind: 'unverifiable'; reason: string }
  | { kind: 'invalid'; reason: string };

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertValidRepository(repository: string): void {
  if (typeof repository !== 'string' || !REPOSITORY_RE.test(repository)) {
    throw new RangeError(`invalid repository '${String(repository)}': expected strict owner/repo slug`);
  }
  const [owner, repo] = repository.split('/');
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new RangeError(`invalid repository '${repository}': owner and repo cannot be '.' or '..'`);
  }
}

function assertValidGitSha(sha: string, field: string): void {
  if (typeof sha !== 'string' || !GIT_SHA_RE.test(sha)) {
    throw new RangeError(`invalid ${field}: expected lowercase 40- or 64-hex Git SHA`);
  }
}

/**
 * Validate a single relative POSIX protected path.
 * Rejects empty strings, leading/trailing `/`, `\`, `//`, control characters,
 * NUL, and `.` or `..` segments.
 */
export function validateProtectedPath(path: string): void {
  if (typeof path !== 'string' || path.length === 0) {
    throw new RangeError('protected path must be a non-empty string');
  }
  if (hasControlChar(path)) {
    throw new RangeError(`invalid protected path '${path}': control characters are not allowed`);
  }
  if (path.startsWith('/')) {
    throw new RangeError(`invalid protected path '${path}': leading '/' is not allowed`);
  }
  if (path.endsWith('/')) {
    throw new RangeError(`invalid protected path '${path}': trailing '/' is not allowed`);
  }
  if (path.includes('\\')) {
    throw new RangeError(`invalid protected path '${path}': backslashes are not allowed`);
  }
  if (path.includes('//')) {
    throw new RangeError(`invalid protected path '${path}': empty path segments ('//') are not allowed`);
  }
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '..') {
      throw new RangeError(`invalid protected path '${path}': '.' and '..' segments are not allowed`);
    }
  }
}

/**
 * Validate, deduplicate, and deterministically sort protected paths by strict
 * UTF-16 code-unit order (never locale-dependent).
 */
export function normalizeProtectedPaths(paths: readonly string[]): string[] {
  if (!Array.isArray(paths)) {
    throw new RangeError('protectedPaths must be an array');
  }
  const unique = new Set<string>();
  for (const entry of paths) {
    validateProtectedPath(entry);
    unique.add(entry);
  }
  return [...unique].sort(compareCodeUnits);
}

/** Enforce canonical order, uniqueness, and path hygiene during verification/signing. */
function assertCanonicalProtectedPaths(paths: readonly string[]): void {
  if (!Array.isArray(paths)) {
    throw new RangeError('protectedPaths must be an array');
  }
  for (let i = 0; i < paths.length; i++) {
    const current = paths[i]!;
    validateProtectedPath(current);
    if (i > 0) {
      const previous = paths[i - 1]!;
      if (previous === current) {
        throw new RangeError(`duplicate protected path '${current}'`);
      }
      if (compareCodeUnits(previous, current) > 0) {
        throw new RangeError(`protectedPaths must be sorted in code-unit order ('${previous}' before '${current}')`);
      }
    }
  }
}

function assertValidReasons(reasons: readonly string[]): void {
  if (!Array.isArray(reasons) || reasons.length === 0) {
    throw new RangeError('reasons must contain at least one non-blank string');
  }
  for (const reason of reasons) {
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new RangeError('every approval reason must be a non-blank string');
    }
    if (reason.includes('\0')) {
      throw new RangeError('approval reason must not contain NUL bytes');
    }
  }
}

function assertValidApprovedBy(approvedBy: string): void {
  if (typeof approvedBy !== 'string' || approvedBy.trim().length === 0) {
    throw new RangeError('approvedBy must be a non-blank string');
  }
  if (hasControlChar(approvedBy)) {
    throw new RangeError('approvedBy must not contain control characters');
  }
}

function assertRecordInvariants(record: PrApprovalRecord): void {
  assertValidRepository(record.repository);
  if (typeof record.pullRequest !== 'number' || !Number.isSafeInteger(record.pullRequest) || record.pullRequest < 1) {
    throw new RangeError('pullRequest must be a safe integer >= 1');
  }
  assertValidGitSha(record.baseSha, 'baseSha');
  assertValidGitSha(record.headSha, 'headSha');
  assertValidGitSha(record.treeSha, 'treeSha');
  assertCanonicalProtectedPaths(record.protectedPaths);
  assertValidReasons(record.reasons);
  assertValidApprovedBy(record.approvedBy);
  if (typeof record.attesterKeyId !== 'string' || !KEYID_RE.test(record.attesterKeyId)) {
    throw new RangeError('attesterKeyId must match SHA256:<43-char-unpadded-base64>');
  }
  if (typeof record.approvedAt !== 'number' || !Number.isSafeInteger(record.approvedAt) || record.approvedAt < 0) {
    throw new RangeError('approvedAt must be a non-negative integer epoch ms');
  }
  if (record.workflowId !== undefined) {
    if (typeof record.workflowId !== 'string' || !WORKFLOW_ID_RE.test(record.workflowId)) {
      throw new RangeError('workflowId must match ^wf_[0-9a-f]{24}$');
    }
  }
  const check = validateValue(prApprovalSchema, record);
  if (!check.valid) {
    throw new RangeError(`PR approval record failed schema validation: ${summarizeIssues(check.issues)}`);
  }
}

/**
 * Construct and validate a closed `PrApprovalRecord`.
 * `protectedPaths` are validated, deduplicated, and sorted in UTF-16 code-unit order.
 */
export function buildPrApprovalRecord(input: BuildPrApprovalRecordInput): PrApprovalRecord {
  assertValidRepository(input.repository);
  if (typeof input.pullRequest !== 'number' || !Number.isSafeInteger(input.pullRequest) || input.pullRequest < 1) {
    throw new RangeError('pullRequest must be a safe integer >= 1');
  }
  assertValidGitSha(input.baseSha, 'baseSha');
  assertValidGitSha(input.headSha, 'headSha');
  assertValidGitSha(input.treeSha, 'treeSha');
  const protectedPaths = normalizeProtectedPaths(input.protectedPaths);
  assertValidReasons(input.reasons);
  assertValidApprovedBy(input.approvedBy);
  if (typeof input.attesterKeyId !== 'string' || !KEYID_RE.test(input.attesterKeyId)) {
    throw new RangeError('attesterKeyId must match SHA256:<43-char-unpadded-base64>');
  }
  if (typeof input.approvedAt !== 'number' || !Number.isSafeInteger(input.approvedAt) || input.approvedAt < 0) {
    throw new RangeError('approvedAt must be a non-negative integer epoch ms');
  }
  if (input.workflowId !== undefined) {
    if (typeof input.workflowId !== 'string' || !WORKFLOW_ID_RE.test(input.workflowId)) {
      throw new RangeError('workflowId must match ^wf_[0-9a-f]{24}$');
    }
  }

  const record: PrApprovalRecord = {
    repository: input.repository,
    pullRequest: input.pullRequest,
    baseSha: input.baseSha,
    headSha: input.headSha,
    treeSha: input.treeSha,
    protectedPaths,
    reasons: [...input.reasons],
    approvedBy: input.approvedBy,
    attesterKeyId: input.attesterKeyId,
    approvedAt: input.approvedAt,
    ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
  };

  const check = validateValue(prApprovalSchema, record);
  if (!check.valid) {
    throw new RangeError(`PR approval record failed schema validation: ${summarizeIssues(check.issues)}`);
  }
  return record;
}

/**
 * Re-validate a `PrApprovalRecord`, serialize it canonically, and sign it under
 * `PAYLOAD_TYPE_PR_APPROVAL`.
 */
export async function signPrApprovalRecord(
  record: PrApprovalRecord,
  signer: Pick<Signer, 'sign'>,
): Promise<SignedPrApproval> {
  assertRecordInvariants(record);
  const payloadBytes = Buffer.from(canonicalValueBytes(record));
  const payloadDigest = createHash('sha256').update(payloadBytes).digest('hex');
  const { envelope } = await dsseSignPrApproval(payloadBytes, signer);
  return { envelope, record, payloadDigest };
}

/**
 * Sign a PR approval using an already-enrolled local `human` principal key.
 *
 * Security invariants:
 *   - Rejects non-human (`machine`/`agent`) `PrincipalKeyRef` immediately.
 *   - Resolves and inspects the human key read-only; NEVER calls `ensure()`.
 *   - Builds and validates the record BEFORE calling `withSigningKey()`.
 */
export async function signPrApprovalWithHumanKey(
  input: SignPrApprovalWithHumanKeyInput,
): Promise<SignedPrApprovalWithHumanKey> {
  let ref: PrincipalKeyRef;
  if (input.principalKeyRef !== undefined) {
    assertKeyRef(input.principalKeyRef);
    if (input.principalKeyRef.kind !== 'human') {
      throw new Error('PR approvals may only be signed by a human principal key');
    }
    ref = input.principalKeyRef;
  } else if (input.origin !== undefined) {
    const resolved = input.keys.resolveRef(input.origin, 'human');
    if (resolved === null) {
      throw new Error(`no enrolled human signing key found for ${input.origin}; run owenloop setup first`);
    }
    if (resolved.kind !== 'human') {
      throw new Error('PR approvals may only be signed by a human principal key');
    }
    ref = resolved;
  } else {
    throw new Error('signPrApprovalWithHumanKey requires either origin or principalKeyRef');
  }

  const inspected = await input.keys.inspect(ref);
  if (!inspected.exists || inspected.publicKey === undefined) {
    throw new Error(`no enrolled human signing key found for ${ref.origin}; run owenloop setup first`);
  }
  assertEd25519PubText(inspected.publicKey.openSshPublicKey, 'human signing key');

  const record = buildPrApprovalRecord({
    repository: input.repository,
    pullRequest: input.pullRequest,
    baseSha: input.baseSha,
    headSha: input.headSha,
    treeSha: input.treeSha,
    protectedPaths: input.protectedPaths,
    reasons: input.reasons,
    approvedBy: input.approvedBy ?? ref.id,
    attesterKeyId: inspected.publicKey.keyid,
    approvedAt: input.approvedAt ?? Date.now(),
    ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
  });

  const signed = await input.keys.withSigningKey(ref, async (keyPath) => {
    const signer = createSshSigner({
      namespace: input.namespace ?? DSSE_SSH_NAMESPACE,
      signKeyPath: keyPath,
      ...(input.sshProcess !== undefined ? { process: input.sshProcess } : {}),
      ...(input.tempDir !== undefined ? { tempDir: input.tempDir } : {}),
    });
    try {
      return await signPrApprovalRecord(record, signer);
    } finally {
      signer.dispose();
    }
  });

  return {
    ...signed,
    principalKeyRef: ref,
    publicKey: inspected.publicKey,
  };
}

function invalid(reason: string): PrApprovalVerdict {
  return { kind: 'invalid', reason };
}

function unverifiable(reason: string): PrApprovalVerdict {
  return { kind: 'unverifiable', reason };
}

function assembleExplicitAllowedSigners(
  allowedSignersText?: string,
  allowedPublicKeys?: ReadonlyArray<AllowedPublicKeyInput>,
): { ok: true; text: string } | { ok: false; verdict: PrApprovalVerdict } {
  const hasSignersText = typeof allowedSignersText === 'string' && allowedSignersText.trim().length > 0;
  const hasPublicKeys = Array.isArray(allowedPublicKeys) && allowedPublicKeys.length > 0;
  if (!hasSignersText && !hasPublicKeys) {
    return {
      ok: false,
      verdict: unverifiable('explicit allowedSignersText or allowedPublicKeys is required'),
    };
  }

  const lines: string[] = [];
  if (hasSignersText) {
    lines.push(allowedSignersText.trimEnd());
  }

  if (hasPublicKeys) {
    for (let i = 0; i < allowedPublicKeys.length; i++) {
      const entry = allowedPublicKeys[i]!;
      const rawKey = typeof entry === 'string' ? entry : entry.publicKey;
      const rawPrincipal = typeof entry === 'string' ? undefined : entry.principal;

      if (typeof rawKey !== 'string') {
        return { ok: false, verdict: unverifiable(`allowedPublicKeys[${i}] must be an OpenSSH public key string`) };
      }
      const nonEmptyLines = rawKey
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (nonEmptyLines.length !== 1) {
        return {
          ok: false,
          verdict: unverifiable(`allowedPublicKeys[${i}] must contain exactly one OpenSSH public key line`),
        };
      }
      const keyLine = nonEmptyLines[0]!;
      let desc: PublicKeyDescriptor;
      try {
        assertEd25519PubText(keyLine, `allowedPublicKeys[${i}]`);
        desc = publicKeyDescriptor(keyLine);
      } catch (error) {
        return {
          ok: false,
          verdict: unverifiable(error instanceof Error ? error.message : String(error)),
        };
      }
      if (desc.keyType !== 'ssh-ed25519') {
        return {
          ok: false,
          verdict: unverifiable(`allowedPublicKeys[${i}]: only ssh-ed25519 keys are supported`),
        };
      }

      const principal = rawPrincipal ?? `allowed-key-${i + 1}`;
      if (
        typeof principal !== 'string' ||
        principal.length === 0 ||
        principal.startsWith('#') ||
        FORBIDDEN_ALLOWED_SIGNER_PRINCIPAL_RE.test(principal) ||
        hasControlChar(principal)
      ) {
        return {
          ok: false,
          verdict: unverifiable(`allowedPublicKeys[${i}]: invalid principal '${String(principal)}'`),
        };
      }

      const blobBase64 = desc.openSshPublicKey.split(' ')[1];
      if (!blobBase64) {
        return { ok: false, verdict: unverifiable(`allowedPublicKeys[${i}]: malformed OpenSSH public key`) };
      }
      lines.push(`${principal} ${desc.keyType} ${blobBase64}`);
    }
  }

  return { ok: true, text: `${lines.join('\n')}\n` };
}

function parseEnvelopeInput(envelope: unknown): { ok: true; value: unknown } | { ok: false; verdict: PrApprovalVerdict } {
  if (envelope instanceof Uint8Array) {
    try {
      return { ok: true, value: JSON.parse(Buffer.from(envelope).toString('utf8')) as unknown };
    } catch {
      return { ok: false, verdict: invalid('PR approval envelope is not valid JSON') };
    }
  }
  if (typeof envelope === 'string') {
    try {
      return { ok: true, value: JSON.parse(envelope) as unknown };
    } catch {
      return { ok: false, verdict: invalid('PR approval envelope is not valid JSON') };
    }
  }
  return { ok: true, value: envelope };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Verify a PR approval DSSEv1 envelope against explicit allowed signers.
 *
 * Verification order (fixed):
 *   1. Require and parse explicit `allowedSignersText` / `allowedPublicKeys`
 *      (never reads ambient `~/.owenloop/allowed_signers`).
 *   2. Parse envelope framing via `decodeDsseEnvelope` without trusting payload JSON.
 *   3. Cryptographically verify the DSSEv1 signature under `PAYLOAD_TYPE_PR_APPROVAL`.
 *   4. Only after signature verification succeeds: parse JSON, validate against
 *      `prApprovalSchema`, enforce `attesterKeyId === verified.keyid`, enforce
 *      canonical sorted unique `protectedPaths` and repository segments, and
 *      check exact PR subject expectations.
 */
export async function verifyPrApproval(
  input: VerifyPrApprovalInput,
  options: VerifyPrApprovalOptions = {},
): Promise<PrApprovalVerdict> {
  const assembled = assembleExplicitAllowedSigners(input.allowedSignersText, input.allowedPublicKeys);
  if (!assembled.ok) return assembled.verdict;
  const combinedAllowedSignersText = assembled.text;

  const parsedSigners = parseAllowedSigners(combinedAllowedSignersText);
  if (parsedSigners.errors.length > 0) {
    return unverifiable(
      `allowed_signers policy is malformed: ${parsedSigners.errors.map((e) => `line ${e.line}: ${e.message}`).join('; ')}`,
    );
  }
  if (parsedSigners.entries.length === 0) {
    return unverifiable('allowed_signers policy has no signer entries');
  }

  const parsedEnvelope = parseEnvelopeInput(input.envelope);
  if (!parsedEnvelope.ok) return parsedEnvelope.verdict;
  const envelopeObj = parsedEnvelope.value;

  try {
    decodeDsseEnvelope(envelopeObj);
  } catch (error) {
    return invalid(
      `PR approval envelope is malformed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const principals = new Set<string>();
  for (const entry of parsedSigners.entries) {
    for (const principal of entry.principals) {
      principals.add(principal);
    }
  }
  if (principals.size === 0) {
    return unverifiable('allowed_signers policy has no principals');
  }

  const makeSigner =
    options.signerForPrincipal ??
    ((args: { principal: string; allowedSignersText: string }) =>
      createSshSigner({
        namespace: options.namespace ?? DSSE_SSH_NAMESPACE,
        verify: args,
        ...(options.sshProcess !== undefined ? { process: options.sshProcess } : {}),
        ...(options.tempDir !== undefined ? { tempDir: options.tempDir } : {}),
      }));

  let verifiedResult: Awaited<ReturnType<typeof dsseVerifyPrApproval>> | null = null;
  let sawCryptographicMiss = false;

  for (const principal of principals) {
    let signer: Pick<Signer, 'verify'> & { dispose?: () => void };
    try {
      signer = makeSigner({ principal, allowedSignersText: combinedAllowedSignersText });
    } catch (error) {
      if (error instanceof SshSignerError) return unverifiable(error.message);
      return unverifiable(
        `PR approval verification setup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      verifiedResult = await dsseVerifyPrApproval(envelopeObj, signer, { threshold: 1 });
      break;
    } catch (error) {
      if (error instanceof SshSignerError) return unverifiable(error.message);
      if (error instanceof DsseEnvelopeError) {
        if (error.message.startsWith('DSSE verification failed:')) {
          sawCryptographicMiss = true;
          continue;
        }
        return invalid(`PR approval verification failed: ${error.message}`);
      }
      return invalid(
        `PR approval verification failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      signer.dispose?.();
    }
  }

  if (verifiedResult === null) {
    if (sawCryptographicMiss) {
      return invalid('PR approval signature could not be verified by an allowed signer');
    }
    return invalid('PR approval signature did not verify');
  }

  const verified = verifiedResult.signers[0];
  if (verified === undefined) {
    return invalid('PR approval signature produced no verified signer');
  }

  let decodedPayload: unknown;
  try {
    decodedPayload = JSON.parse(verifiedResult.payloadBytes.toString('utf8')) as unknown;
  } catch {
    return invalid('PR approval payload is not valid JSON');
  }
  if (!isPlainObject(decodedPayload)) {
    return invalid('PR approval payload is not a JSON object');
  }

  const shape = validateValue(prApprovalSchema, decodedPayload);
  if (!shape.valid) {
    return invalid(`PR approval record does not match schema: ${summarizeIssues(shape.issues)}`);
  }
  const record = decodedPayload as unknown as PrApprovalRecord;

  if (record.attesterKeyId !== verified.keyid) {
    return invalid(
      `PR approval signer key '${verified.keyid}' does not match record attesterKeyId '${record.attesterKeyId}'`,
    );
  }

  try {
    assertValidRepository(record.repository);
    assertCanonicalProtectedPaths(record.protectedPaths);
    assertValidReasons(record.reasons);
    assertValidApprovedBy(record.approvedBy);
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }

  const expected = input.expected;
  if (expected !== undefined) {
    if (expected.repository !== undefined && record.repository !== expected.repository) {
      return invalid(
        `PR approval repository '${record.repository}' does not match expected '${expected.repository}'`,
      );
    }
    if (expected.pullRequest !== undefined && record.pullRequest !== expected.pullRequest) {
      return invalid(
        `PR approval pullRequest ${record.pullRequest} does not match expected ${expected.pullRequest}`,
      );
    }
    if (expected.baseSha !== undefined && record.baseSha !== expected.baseSha) {
      return invalid(`PR approval baseSha '${record.baseSha}' does not match expected '${expected.baseSha}'`);
    }
    if (expected.headSha !== undefined && record.headSha !== expected.headSha) {
      return invalid(`PR approval headSha '${record.headSha}' does not match expected '${expected.headSha}'`);
    }
    if (expected.treeSha !== undefined && record.treeSha !== expected.treeSha) {
      return invalid(`PR approval treeSha '${record.treeSha}' does not match expected '${expected.treeSha}'`);
    }
    if (expected.protectedPaths !== undefined) {
      let normalizedExpected: string[];
      try {
        normalizedExpected = normalizeProtectedPaths(expected.protectedPaths);
      } catch (error) {
        return invalid(
          `invalid expected protectedPaths: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (
        record.protectedPaths.length !== normalizedExpected.length ||
        record.protectedPaths.some((entry, idx) => entry !== normalizedExpected[idx])
      ) {
        return invalid('PR approval protectedPaths do not match expected protectedPaths');
      }
    }
    if (expected.workflowId !== undefined && record.workflowId !== expected.workflowId) {
      return invalid(
        `PR approval workflowId '${record.workflowId ?? '<absent>'}' does not match expected '${expected.workflowId}'`,
      );
    }
  }

  const payloadDigest = createHash('sha256').update(verifiedResult.payloadBytes).digest('hex');
  return {
    kind: 'verified',
    record,
    attesterKeyId: verified.keyid,
    principal: verified.principal,
    payloadDigest,
  };
}
