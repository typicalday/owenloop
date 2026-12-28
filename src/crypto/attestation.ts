/**
 * Cryptographically signed, domain-agnostic human attestations (`owenloop-attestation.v1`).
 *
 * Keeps core signing and verification strictly free of hub/CLI coupling and
 * ambient filesystem trust roots:
 *   - `validateAttestationSubject` validates and defensively clones an open
 *     domain-defined canonical JSON plain object, rejecting prototype-pollution
 *     keys (`__proto__`, `constructor`, `prototype`), non-finite numbers,
 *     non-JSON values, non-plain objects, own symbols, and circular references.
 *   - `buildAttestationRecord` validates every outer field and subject, enforces
 *     the reserved `owenloop.` kind prefix exclusion, validates against
 *     `attestationSchema`, and bounds canonical UTF-8 payload bytes to 256 KiB.
 *   - `signAttestationWithHumanKey` signs exclusively with an already-enrolled
 *     local `human` Ed25519 key via read-only `resolveRef` + `inspect` (never
 *     calling `ensure()`), validating the record before materializing the key.
 *   - `verifyAttestation` requires explicit `allowedSignersText` or Ed25519
 *     `allowedPublicKeys`, verifies the DSSEv1 signature BEFORE parsing or
 *     validating payload JSON, enforces the 256 KiB byte bound before
 *     `JSON.parse`, enforces exact canonical payload bytes, closed outer schema,
 *     `attesterKeyId === verified.keyid`, and optional caller expectations.
 */

import { createHash } from 'node:crypto';
import { parseAllowedSigners } from './allowed-signers.ts';
import { canonicalValueBytes, valueDigestHex } from './canonical.ts';
import {
  DSSE_SSH_NAMESPACE,
  DsseEnvelopeError,
  decodeDsseEnvelope,
  dsseSignAttestation,
  dsseVerifyAttestation,
} from './dsse.ts';
import type { DsseEnvelope } from './dsse.ts';
import { assertKeyRef, publicKeyDescriptor } from './keys.ts';
import type { PrincipalKeyManager, PrincipalKeyRef, PublicKeyDescriptor } from './keys.ts';
import type { AttestationRecord, CanonicalJsonObject, CanonicalJsonValue } from './records.ts';
import { SshSignerError, assertEd25519PubText, createSshSigner } from './ssh.ts';
import type { Signer, SshProcessAdapter } from './ssh.ts';
import { attestationSchema } from '../schemas/index.ts';
import { summarizeIssues, validateValue } from '../schema.ts';

/** Maximum serialized UTF-8 byte length of a canonical `AttestationRecord`. */
export const MAX_ATTESTATION_RECORD_BYTES = 256 * 1024;

const KIND_RE = /^[a-z0-9][a-z0-9._-]{1,127}$/;
const RESERVED_KIND_PREFIX = 'owenloop.';
const WORKFLOW_ID_RE = /^wf_[0-9a-f]{24}$/;
const KEYID_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const FORBIDDEN_ALLOWED_SIGNER_PRINCIPAL_RE = /[\s,*"'?!\\]/;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_GATE_LENGTH = 128;
const MAX_ATTESTER_LENGTH = 256;

/** Read-only + ephemeral-signing subset of `PrincipalKeyManager` (deliberately omits `ensure`). */
export type HumanSigningKeyStore = Pick<PrincipalKeyManager, 'resolveRef' | 'inspect' | 'withSigningKey'>;

/** Inputs for building a closed `AttestationRecord`. */
export interface BuildAttestationRecordInput {
  kind: string;
  subject: CanonicalJsonObject;
  attester: string;
  attesterKeyId: string;
  attestedAt: number;
  workflowId?: string;
  gate?: string;
}

/** Result of signing an `AttestationRecord` into a DSSEv1 envelope. */
export interface SignedAttestation {
  envelope: DsseEnvelope;
  record: AttestationRecord;
  payloadDigest: string;
  subjectDigest: string;
}

/** Inputs for signing an attestation with an already-enrolled local human key. */
export interface SignAttestationWithHumanKeyInput {
  keys: HumanSigningKeyStore;
  origin?: string;
  principalKeyRef?: PrincipalKeyRef;
  kind: string;
  subject: CanonicalJsonObject;
  workflowId?: string;
  gate?: string;
  attester?: string;
  attestedAt?: number;
  namespace?: string;
  sshProcess?: SshProcessAdapter;
  tempDir?: (prefix: string) => string;
}

/** Result of signing with a local human principal key. */
export interface SignedAttestationWithHumanKey extends SignedAttestation {
  principalKeyRef: PrincipalKeyRef;
  publicKey: PublicKeyDescriptor;
}

/** Explicit allowed Ed25519 public key input (bare line or named principal + key line). */
export type AllowedPublicKeyInput = string | { principal?: string; publicKey: string };

/** Optional attestation expectations enforced after cryptographic verification. */
export interface AttestationExpectation {
  kind?: string;
  workflowId?: string;
  gate?: string;
  subjectDigest?: string;
  subject?: CanonicalJsonObject;
  requireWorkflowId?: boolean;
  forbidWorkflowId?: boolean;
}

/** Inputs to `verifyAttestation`. At least one explicit trust root is required. */
export interface VerifyAttestationInput {
  /** DSSEv1 envelope object, JSON string, or raw UTF-8 JSON bytes. */
  envelope: unknown;
  /** Explicit OpenSSH `allowed_signers` text. */
  allowedSignersText?: string;
  /** Explicit Ed25519 OpenSSH public keys. */
  allowedPublicKeys?: ReadonlyArray<AllowedPublicKeyInput>;
  /** Optional attestation expectations to enforce after cryptographic verification. */
  expected?: AttestationExpectation;
}

/** Optional signer/process seams for `verifyAttestation`. */
export interface VerifyAttestationOptions {
  signerForPrincipal?: (args: {
    principal: string;
    allowedSignersText: string;
  }) => Pick<Signer, 'verify'> & { dispose?: () => void };
  sshProcess?: SshProcessAdapter;
  namespace?: string;
  tempDir?: (prefix: string) => string;
}

/** Discriminated verification outcome for an attestation DSSEv1 envelope. */
export type AttestationVerdict =
  | {
      kind: 'verified';
      record: AttestationRecord;
      attesterKeyId: string;
      principal: string;
      payloadDigest: string;
      subjectDigest: string;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoForbiddenOwnKeys(obj: object, path: string): void {
  for (const name of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_JSON_KEYS.has(name)) {
      throw new RangeError(`${path}: forbidden property '${name}' is not allowed`);
    }
  }
}

function cloneCanonicalJsonValue(value: unknown, path: string, stack: Set<object>): CanonicalJsonValue {
  if (value === null) return null;

  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (!Number.isFinite(value)) {
        throw new RangeError(`${path}: non-finite number is not allowed in canonical JSON`);
      }
      return Object.is(value, -0) ? 0 : value;
    case 'undefined':
    case 'function':
    case 'symbol':
    case 'bigint':
      throw new RangeError(`${path}: ${typeof value} value is not allowed in canonical JSON`);
    case 'object':
      break;
    default:
      throw new RangeError(`${path}: unsupported value type in canonical JSON`);
  }

  if (stack.has(value)) {
    throw new RangeError(`${path}: circular reference is not allowed in canonical JSON`);
  }

  if (Array.isArray(value)) {
    stack.add(value);
    try {
      const out: CanonicalJsonValue[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) {
          throw new RangeError(`${path}[${i}]: sparse array holes are not allowed in canonical JSON`);
        }
        out.push(cloneCanonicalJsonValue(value[i], `${path}[${i}]`, stack));
      }
      return out;
    } finally {
      stack.delete(value);
    }
  }

  if (!isPlainObject(value)) {
    throw new RangeError(`${path}: non-plain object is not allowed in canonical JSON`);
  }

  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new RangeError(`${path}: symbol keys are not allowed in canonical JSON`);
  }

  assertNoForbiddenOwnKeys(value, path);

  stack.add(value);
  try {
    const out: CanonicalJsonObject = {};
    const keys = Object.keys(value).sort(compareCodeUnits);
    for (const key of keys) {
      const cloned = cloneCanonicalJsonValue(value[key], `${path}.${key}`, stack);
      Object.defineProperty(out, key, {
        value: cloned,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    stack.delete(value);
  }
}

/**
 * Validate and defensively clone an attestation `subject` as a canonical JSON
 * plain object. Rejects non-plain objects, `__proto__`/`constructor`/`prototype`
 * own keys at any nesting depth, non-finite numbers, `undefined`/functions/
 * symbols/bigints, own symbol keys, sparse arrays, and circular references.
 */
export function validateAttestationSubject(subject: unknown): CanonicalJsonObject {
  if (!isPlainObject(subject)) {
    throw new RangeError('attestation subject must be a plain JSON object');
  }
  return cloneCanonicalJsonValue(subject, 'subject', new Set<object>()) as CanonicalJsonObject;
}

function assertValidKind(kind: string): void {
  if (typeof kind !== 'string' || !KIND_RE.test(kind)) {
    throw new RangeError(
      `invalid attestation kind '${String(kind)}': must match ^[a-z0-9][a-z0-9._-]{1,127}$`,
    );
  }
  if (kind.startsWith(RESERVED_KIND_PREFIX)) {
    throw new RangeError(
      `invalid attestation kind '${kind}': '${RESERVED_KIND_PREFIX}' prefix is reserved for core records`,
    );
  }
}

function assertValidWorkflowId(workflowId: string): void {
  if (typeof workflowId !== 'string' || !WORKFLOW_ID_RE.test(workflowId)) {
    throw new RangeError('workflowId must match ^wf_[0-9a-f]{24}$');
  }
}

function assertValidGate(gate: string): void {
  if (typeof gate !== 'string' || gate.length === 0 || gate.trim().length === 0) {
    throw new RangeError('gate must be a non-blank string');
  }
  if (gate.length > MAX_GATE_LENGTH) {
    throw new RangeError(`gate must be at most ${MAX_GATE_LENGTH} characters`);
  }
  if (hasControlChar(gate)) {
    throw new RangeError('gate must not contain control characters');
  }
}

function assertValidAttester(attester: string): void {
  if (typeof attester !== 'string' || attester.length === 0 || attester.trim().length === 0) {
    throw new RangeError('attester must be a non-blank string');
  }
  if (attester.length > MAX_ATTESTER_LENGTH) {
    throw new RangeError(`attester must be at most ${MAX_ATTESTER_LENGTH} characters`);
  }
  if (hasControlChar(attester)) {
    throw new RangeError('attester must not contain control characters');
  }
}

function assertValidAttesterKeyId(attesterKeyId: string): void {
  if (typeof attesterKeyId !== 'string' || !KEYID_RE.test(attesterKeyId)) {
    throw new RangeError('attesterKeyId must match SHA256:<43-char-unpadded-base64>');
  }
}

function assertValidAttestedAt(attestedAt: number): void {
  if (typeof attestedAt !== 'number' || !Number.isSafeInteger(attestedAt) || attestedAt < 0) {
    throw new RangeError('attestedAt must be a non-negative integer epoch ms');
  }
}

function validateAndNormalizeRecord(record: AttestationRecord): { record: AttestationRecord; canonicalBytes: Buffer } {
  if (!isPlainObject(record)) {
    throw new RangeError('attestation record must be a plain JSON object');
  }
  assertNoForbiddenOwnKeys(record, 'record');

  assertValidKind(record.kind);
  const subject = validateAttestationSubject(record.subject);
  if (record.workflowId !== undefined) {
    assertValidWorkflowId(record.workflowId);
  }
  if (record.gate !== undefined) {
    assertValidGate(record.gate);
  }
  assertValidAttester(record.attester);
  assertValidAttesterKeyId(record.attesterKeyId);
  assertValidAttestedAt(record.attestedAt);

  const shape = validateValue(attestationSchema, record);
  if (!shape.valid) {
    throw new RangeError(`attestation record failed schema validation: ${summarizeIssues(shape.issues)}`);
  }

  const normalized: AttestationRecord = {
    kind: record.kind,
    subject,
    ...(record.workflowId !== undefined ? { workflowId: record.workflowId } : {}),
    ...(record.gate !== undefined ? { gate: record.gate } : {}),
    attester: record.attester,
    attesterKeyId: record.attesterKeyId,
    attestedAt: record.attestedAt,
  };

  const normalizedShape = validateValue(attestationSchema, normalized);
  if (!normalizedShape.valid) {
    throw new RangeError(`attestation record failed schema validation: ${summarizeIssues(normalizedShape.issues)}`);
  }

  const canonicalBytes = Buffer.from(canonicalValueBytes(normalized));
  if (canonicalBytes.byteLength > MAX_ATTESTATION_RECORD_BYTES) {
    throw new RangeError(
      `attestation record exceeds maximum size of ${MAX_ATTESTATION_RECORD_BYTES} bytes (got ${canonicalBytes.byteLength} bytes)`,
    );
  }

  return { record: normalized, canonicalBytes };
}

/**
 * Construct and validate a closed `AttestationRecord`.
 * Defensively validates and clones `subject` as canonical JSON and enforces the
 * 256 KiB serialized canonical record limit.
 */
export function buildAttestationRecord(input: BuildAttestationRecordInput): AttestationRecord {
  assertValidKind(input.kind);
  const subject = validateAttestationSubject(input.subject);
  if (input.workflowId !== undefined) {
    assertValidWorkflowId(input.workflowId);
  }
  if (input.gate !== undefined) {
    assertValidGate(input.gate);
  }
  assertValidAttester(input.attester);
  assertValidAttesterKeyId(input.attesterKeyId);
  assertValidAttestedAt(input.attestedAt);

  const record: AttestationRecord = {
    kind: input.kind,
    subject,
    ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
    ...(input.gate !== undefined ? { gate: input.gate } : {}),
    attester: input.attester,
    attesterKeyId: input.attesterKeyId,
    attestedAt: input.attestedAt,
  };

  return validateAndNormalizeRecord(record).record;
}

/**
 * Re-validate an `AttestationRecord`, serialize it canonically, and sign it
 * under `PAYLOAD_TYPE_ATTESTATION`.
 */
export async function signAttestation(
  record: AttestationRecord,
  signer: Pick<Signer, 'sign'>,
): Promise<SignedAttestation> {
  const { record: validatedRecord, canonicalBytes } = validateAndNormalizeRecord(record);
  const payloadDigest = createHash('sha256').update(canonicalBytes).digest('hex');
  const subjectDigest = valueDigestHex(validatedRecord.subject);
  const { envelope } = await dsseSignAttestation(canonicalBytes, signer);
  return { envelope, record: validatedRecord, payloadDigest, subjectDigest };
}

/**
 * Sign an attestation using an already-enrolled local `human` principal key.
 *
 * Security invariants:
 *   - Rejects non-human (`machine`/`agent`) `PrincipalKeyRef` immediately.
 *   - Resolves and inspects the human key read-only; NEVER calls `ensure()`.
 *   - Builds and validates the record BEFORE calling `withSigningKey()`.
 */
export async function signAttestationWithHumanKey(
  input: SignAttestationWithHumanKeyInput,
): Promise<SignedAttestationWithHumanKey> {
  let ref: PrincipalKeyRef;
  if (input.principalKeyRef !== undefined) {
    assertKeyRef(input.principalKeyRef);
    if (input.principalKeyRef.kind !== 'human') {
      throw new Error('attestations may only be signed by a human principal key');
    }
    ref = input.principalKeyRef;
  } else if (input.origin !== undefined) {
    const resolved = input.keys.resolveRef(input.origin, 'human');
    if (resolved === null) {
      throw new Error(`no enrolled human signing key found for ${input.origin}; run owenloop setup first`);
    }
    if (resolved.kind !== 'human') {
      throw new Error('attestations may only be signed by a human principal key');
    }
    ref = resolved;
  } else {
    throw new Error('signAttestationWithHumanKey requires either origin or principalKeyRef');
  }

  const inspected = await input.keys.inspect(ref);
  if (!inspected.exists || inspected.publicKey === undefined) {
    throw new Error(`no enrolled human signing key found for ${ref.origin}; run owenloop setup first`);
  }
  assertEd25519PubText(inspected.publicKey.openSshPublicKey, 'human signing key');

  const record = buildAttestationRecord({
    kind: input.kind,
    subject: input.subject,
    ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
    ...(input.gate !== undefined ? { gate: input.gate } : {}),
    attester: input.attester ?? ref.id,
    attesterKeyId: inspected.publicKey.keyid,
    attestedAt: input.attestedAt ?? Date.now(),
  });

  const signed = await input.keys.withSigningKey(ref, async (keyPath) => {
    const signer = createSshSigner({
      namespace: input.namespace ?? DSSE_SSH_NAMESPACE,
      signKeyPath: keyPath,
      ...(input.sshProcess !== undefined ? { process: input.sshProcess } : {}),
      ...(input.tempDir !== undefined ? { tempDir: input.tempDir } : {}),
    });
    try {
      return await signAttestation(record, signer);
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

function invalid(reason: string): AttestationVerdict {
  return { kind: 'invalid', reason };
}

function unverifiable(reason: string): AttestationVerdict {
  return { kind: 'unverifiable', reason };
}

function assembleExplicitAllowedSigners(
  allowedSignersText?: string,
  allowedPublicKeys?: ReadonlyArray<AllowedPublicKeyInput>,
): { ok: true; text: string } | { ok: false; verdict: AttestationVerdict } {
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

function parseEnvelopeInput(envelope: unknown): { ok: true; value: unknown } | { ok: false; verdict: AttestationVerdict } {
  if (envelope instanceof Uint8Array) {
    try {
      return { ok: true, value: JSON.parse(Buffer.from(envelope).toString('utf8')) as unknown };
    } catch {
      return { ok: false, verdict: invalid('attestation envelope is not valid JSON') };
    }
  }
  if (typeof envelope === 'string') {
    try {
      return { ok: true, value: JSON.parse(envelope) as unknown };
    } catch {
      return { ok: false, verdict: invalid('attestation envelope is not valid JSON') };
    }
  }
  return { ok: true, value: envelope };
}

/**
 * Verify an attestation DSSEv1 envelope against explicit allowed signers.
 *
 * Verification order (fixed):
 *   1. Require and parse explicit `allowedSignersText` / `allowedPublicKeys`
 *      (never reads ambient `~/.owenloop/allowed_signers`).
 *   2. Parse envelope framing via `decodeDsseEnvelope` without trusting payload JSON.
 *   3. Cryptographically verify the DSSEv1 signature under `PAYLOAD_TYPE_ATTESTATION`.
 *   4. Only after signature verification succeeds: enforce the 256 KiB payload
 *      byte bound before `JSON.parse`, parse JSON, reject forbidden keys and
 *      non-canonical subjects, validate against `attestationSchema`, enforce
 *      `attesterKeyId === verified.keyid`, enforce exact canonical payload
 *      bytes, and evaluate optional `expected` predicates.
 */
export async function verifyAttestation(
  input: VerifyAttestationInput,
  options: VerifyAttestationOptions = {},
): Promise<AttestationVerdict> {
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
      `attestation envelope is malformed: ${error instanceof Error ? error.message : String(error)}`,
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

  let verifiedResult: Awaited<ReturnType<typeof dsseVerifyAttestation>> | null = null;
  let sawCryptographicMiss = false;

  for (const principal of principals) {
    let signer: Pick<Signer, 'verify'> & { dispose?: () => void };
    try {
      signer = makeSigner({ principal, allowedSignersText: combinedAllowedSignersText });
    } catch (error) {
      if (error instanceof SshSignerError) return unverifiable(error.message);
      return unverifiable(
        `attestation verification setup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      verifiedResult = await dsseVerifyAttestation(envelopeObj, signer, { threshold: 1 });
      break;
    } catch (error) {
      if (error instanceof SshSignerError) return unverifiable(error.message);
      if (error instanceof DsseEnvelopeError) {
        if (error.message.startsWith('DSSE verification failed:')) {
          sawCryptographicMiss = true;
          continue;
        }
        return invalid(`attestation verification failed: ${error.message}`);
      }
      return invalid(
        `attestation verification failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      signer.dispose?.();
    }
  }

  if (verifiedResult === null) {
    if (sawCryptographicMiss) {
      return invalid('attestation signature could not be verified by an allowed signer');
    }
    return invalid('attestation signature did not verify');
  }

  const verified = verifiedResult.signers[0];
  if (verified === undefined) {
    return invalid('attestation signature produced no verified signer');
  }

  if (verifiedResult.payloadBytes.byteLength > MAX_ATTESTATION_RECORD_BYTES) {
    return invalid(
      `attestation payload exceeds maximum size of ${MAX_ATTESTATION_RECORD_BYTES} bytes (got ${verifiedResult.payloadBytes.byteLength} bytes)`,
    );
  }

  let decodedPayload: unknown;
  try {
    decodedPayload = JSON.parse(verifiedResult.payloadBytes.toString('utf8')) as unknown;
  } catch {
    return invalid('attestation payload is not valid JSON');
  }
  if (!isPlainObject(decodedPayload)) {
    return invalid('attestation payload is not a JSON object');
  }

  try {
    assertNoForbiddenOwnKeys(decodedPayload, 'record');
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }

  const shape = validateValue(attestationSchema, decodedPayload);
  if (!shape.valid) {
    return invalid(`attestation record does not match schema: ${summarizeIssues(shape.issues)}`);
  }
  const candidateRecord = decodedPayload as unknown as AttestationRecord;

  if (candidateRecord.attesterKeyId !== verified.keyid) {
    return invalid(
      `attestation signer key '${verified.keyid}' does not match record attesterKeyId '${candidateRecord.attesterKeyId}'`,
    );
  }

  let record: AttestationRecord;
  let canonicalBytes: Buffer;
  try {
    const validated = validateAndNormalizeRecord(candidateRecord);
    record = validated.record;
    canonicalBytes = validated.canonicalBytes;
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }

  if (!verifiedResult.payloadBytes.equals(canonicalBytes)) {
    return invalid('attestation payload bytes are not canonical JSON');
  }

  const payloadDigest = createHash('sha256').update(canonicalBytes).digest('hex');
  const subjectDigest = valueDigestHex(record.subject);

  const expected = input.expected;
  if (expected !== undefined) {
    if (expected.requireWorkflowId && expected.forbidWorkflowId) {
      return invalid('contradictory expectations: requireWorkflowId and forbidWorkflowId cannot both be true');
    }
    if (expected.forbidWorkflowId && expected.workflowId !== undefined) {
      return invalid('contradictory expectations: forbidWorkflowId cannot be combined with expected workflowId');
    }
    if (expected.kind !== undefined && record.kind !== expected.kind) {
      return invalid(`attestation kind '${record.kind}' does not match expected '${expected.kind}'`);
    }
    if (expected.requireWorkflowId && record.workflowId === undefined) {
      return invalid('attestation is missing required workflowId');
    }
    if (expected.forbidWorkflowId && record.workflowId !== undefined) {
      return invalid(`attestation carries forbidden workflowId '${record.workflowId}'`);
    }
    if (expected.workflowId !== undefined && record.workflowId !== expected.workflowId) {
      return invalid(
        `attestation workflowId '${record.workflowId ?? '<absent>'}' does not match expected '${expected.workflowId}'`,
      );
    }
    if (expected.gate !== undefined && record.gate !== expected.gate) {
      return invalid(
        `attestation gate '${record.gate ?? '<absent>'}' does not match expected '${expected.gate}'`,
      );
    }
    if (expected.subjectDigest !== undefined) {
      if (typeof expected.subjectDigest !== 'string' || !SHA256_HEX_RE.test(expected.subjectDigest)) {
        return invalid('invalid expected subjectDigest: expected lowercase 64-hex SHA-256');
      }
      if (subjectDigest !== expected.subjectDigest) {
        return invalid(
          `attestation subjectDigest '${subjectDigest}' does not match expected '${expected.subjectDigest}'`,
        );
      }
    }
    if (expected.subject !== undefined) {
      let expectedSubject: CanonicalJsonObject;
      try {
        expectedSubject = validateAttestationSubject(expected.subject);
      } catch (error) {
        return invalid(`invalid expected subject: ${error instanceof Error ? error.message : String(error)}`);
      }
      const actualSubjectBytes = Buffer.from(canonicalValueBytes(record.subject));
      const expectedSubjectBytes = Buffer.from(canonicalValueBytes(expectedSubject));
      if (!actualSubjectBytes.equals(expectedSubjectBytes)) {
        return invalid('attestation subject does not match expected subject');
      }
    }
  }

  return {
    kind: 'verified',
    record,
    attesterKeyId: verified.keyid,
    principal: verified.principal,
    payloadDigest,
    subjectDigest,
  };
}
