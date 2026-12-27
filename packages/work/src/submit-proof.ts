import {
  DSSE_SSH_NAMESPACE,
  PrincipalKeyManager,
  buildSubmissionRecord,
  createSshSigner,
  signSubmission,
  valueDigestHex,
  type SubmissionProducedInput,
} from '../../../src/crypto/index.ts';
import { elementPath, sealStem } from '../../../src/paths.ts';
import type { SshProcessAdapter } from '../../../src/crypto/ssh.ts';
import type { OrderPacket } from './hub/types.ts';

export type SubmissionKeyManager = Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;

export interface SubmitProofOptions {
  origin: string;
  order: OrderPacket;
  path: string;
  value: unknown;
  /** Exact target version issued by a version-aware, retry-safe hub protocol. */
  version?: number;
  now: () => number;
  warn: (line: string) => void;
  principalKeys?: SubmissionKeyManager;
  env?: Record<string, string | undefined>;
  /** Injectable ssh-keygen seam for hermetic callers and tests. */
  sshProcess?: SshProcessAdapter;
  signal?: AbortSignal;
}

export interface CollectionSlot {
  index: number;
  memberPath: string;
  sealPath: string;
  sealVersion: number;
}

export interface CollectionIdempotencyKeyInput {
  workflow: string;
  run: string;
  path: string;
  value: unknown;
  done?: boolean;
}

export interface CollectionSubmitProofOptions {
  origin: string;
  order: OrderPacket;
  path: string;
  value: unknown;
  done?: boolean;
  slot: CollectionSlot;
  now: () => number;
  principalKeys?: SubmissionKeyManager;
  env?: Record<string, string | undefined>;
  /** Injectable ssh-keygen seam for hermetic callers and tests. */
  sshProcess?: SshProcessAdapter;
  signal?: AbortSignal;
}

export function collectionOwe(order: OrderPacket, path: string): OrderPacket['owes'][number] | undefined {
  if (order.judge === path) return undefined;
  const stem = sealStem(path);
  if (stem === null || stem === '') return undefined;
  return order.owes?.find((owed) => owed.path === path);
}

export function collectionIdempotencyKey(input: CollectionIdempotencyKeyInput): string {
  const valueDigest = valueDigestHex(input.value);
  const seal = input.done !== false;
  return `col1:${valueDigestHex({
    workflow: input.workflow,
    run: input.run,
    path: input.path,
    valueDigest,
    seal,
  })}`;
}

export function collectionProduced(
  slot: CollectionSlot,
  value: unknown,
  done?: boolean,
): SubmissionProducedInput[] {
  if (typeof slot.index !== 'number' || !Number.isSafeInteger(slot.index) || slot.index < 0) {
    throw new Error(`collection slot index must be a non-negative safe integer (got ${String(slot.index)})`);
  }
  const stem = sealStem(slot.sealPath);
  if (stem === null || stem === '') {
    throw new Error(`collection slot sealPath '${slot.sealPath}' is not a valid collection seal path`);
  }
  const expectedMemberPath = elementPath(stem, slot.index);
  if (slot.memberPath !== expectedMemberPath) {
    throw new Error(
      `collection slot memberPath '${slot.memberPath}' does not match expected '${expectedMemberPath}'`,
    );
  }
  if (typeof slot.sealVersion !== 'number' || !Number.isSafeInteger(slot.sealVersion) || slot.sealVersion < 1) {
    throw new Error(`collection slot sealVersion must be a positive safe integer (got ${String(slot.sealVersion)})`);
  }

  const produced: SubmissionProducedInput[] = [
    { artifact: slot.memberPath, version: 1, value },
  ];
  if (done !== false) {
    produced.push({ artifact: slot.sealPath, version: slot.sealVersion, value: {} });
  }
  return produced;
}

/**
 * Build and sign one dual-entry submission.v1 envelope for a Hub-reserved
 * collection slot. Always fails closed by throwing (never returns undefined and
 * never touches the legacy unsigned warning latch).
 */
export async function buildCollectionSubmitProof(opts: CollectionSubmitProofOptions): Promise<string> {
  opts.signal?.throwIfAborted();
  const owed = collectionOwe(opts.order, opts.path);
  if (owed === undefined) {
    throw new Error(`collection submit proof refused: '${opts.path}' is not an owed collection seal path`);
  }
  if (opts.slot.sealPath !== opts.path) {
    throw new Error(
      `collection submit proof refused: slot sealPath '${opts.slot.sealPath}' does not match path '${opts.path}'`,
    );
  }
  const expectedVersion = outputVersionForSubmission(opts.order, opts.path);
  if (expectedVersion === undefined || expectedVersion !== opts.slot.sealVersion) {
    throw new Error(
      `collection submit proof refused: order owed version (${String(expectedVersion)}) does not match reserved sealVersion (${String(opts.slot.sealVersion)})`,
    );
  }

  let consumedFingerprint: NonNullable<OrderPacket['consumedFingerprint']>;
  if (opts.order.consumedFingerprint !== undefined) {
    consumedFingerprint = opts.order.consumedFingerprint;
  } else if (opts.order.inputs.length > 0 || Object.keys(opts.order.consumes).length > 0) {
    throw new Error(
      `collection submit proof refused: order ${opts.order.workflow}/${opts.order.run} omitted its consumed fingerprint`,
    );
  } else {
    consumedFingerprint = {};
  }

  const produced = collectionProduced(opts.slot, opts.value, opts.done);

  let keys: SubmissionKeyManager;
  try {
    keys = opts.principalKeys ?? new PrincipalKeyManager({ env: opts.env ?? process.env });
  } catch (error) {
    throw new Error(`collection submit proof refused: machine signing is unavailable (${errorMessage(error)})`, { cause: error });
  }
  const ref = keys.resolveRef(opts.origin, 'machine');
  if (ref === null) {
    throw new Error(`collection submit proof refused: no machine signing key for ${opts.origin}`);
  }
  const inspected = await keys.inspect(ref);
  opts.signal?.throwIfAborted();
  if (!inspected.exists || inspected.publicKey === undefined) {
    throw new Error(`collection submit proof refused: machine signing key for ${opts.origin} is unavailable`);
  }

  const record = buildSubmissionRecord({
    run: opts.order.run,
    workflow: opts.order.workflow,
    defDigest: opts.order.defDigest,
    step: opts.order.step,
    key: opts.order.key,
    ...(opts.order.index !== undefined ? { index: opts.order.index } : {}),
    produced,
    consumedFingerprint,
    producerKeyId: inspected.publicKey.keyid,
    timestamp: opts.now(),
  });

  return keys.withSigningKey(ref, async (keyPath) => {
    opts.signal?.throwIfAborted();
    const signer = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: keyPath,
      ...(opts.sshProcess !== undefined ? { process: opts.sshProcess } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    return signSubmission(record, signer);
  }, opts.signal);
}

let warnedUnsigned = false;

/**
 * Sign one driver submit at the transport boundary. A missing machine key is
 * deliberately an unsigned fallback for WP-D2; signer/tool failures still
 * propagate because silently dropping a configured key would hide corruption.
 */
export async function buildSubmitProof(opts: SubmitProofOptions): Promise<string | undefined> {
  opts.signal?.throwIfAborted();
  const version = outputVersionForSubmission(opts.order, opts.path, opts.version);
  if (version === undefined) {
    warnUnsigned(
      opts.warn,
      `order ${opts.order.workflow}/${opts.order.run} omitted authoritative version metadata for output '${opts.path}'; submitting without a proof`,
    );
    return undefined;
  }
  const consumedFingerprint = submissionFingerprint(opts.order, opts.warn);
  if (consumedFingerprint === undefined) return undefined;

  let keys: SubmissionKeyManager;
  try {
    keys = opts.principalKeys ?? new PrincipalKeyManager({ env: opts.env ?? process.env });
  } catch (error) {
    warnUnsigned(opts.warn, `machine signing is unavailable (${errorMessage(error)}); submitting without a proof`);
    return undefined;
  }
  const ref = keys.resolveRef(opts.origin, 'machine');
  if (ref === null) {
    warnUnsigned(opts.warn, `no machine signing key for ${opts.origin}; submitting without a proof`);
    return undefined;
  }

  const inspected = await keys.inspect(ref);
  opts.signal?.throwIfAborted();
  if (!inspected.exists || inspected.publicKey === undefined) {
    warnUnsigned(opts.warn, `machine signing key for ${opts.origin} is unavailable; submitting without a proof`);
    return undefined;
  }

  const record = buildSubmissionRecord({
    run: opts.order.run,
    workflow: opts.order.workflow,
    defDigest: opts.order.defDigest,
    step: opts.order.step,
    key: opts.order.key,
    ...(opts.order.index !== undefined ? { index: opts.order.index } : {}),
    produced: [{ artifact: opts.path, version, value: opts.value }],
    consumedFingerprint,
    producerKeyId: inspected.publicKey.keyid,
    timestamp: opts.now(),
  });

  return keys.withSigningKey(ref, async (keyPath) => {
    opts.signal?.throwIfAborted();
    const signer = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: keyPath,
      ...(opts.sshProcess !== undefined ? { process: opts.sshProcess } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    return signSubmission(record, signer);
  }, opts.signal);
}

function submissionFingerprint(
  order: OrderPacket,
  warn: (line: string) => void,
): NonNullable<OrderPacket['consumedFingerprint']> | undefined {
  if (order.consumedFingerprint !== undefined) return order.consumedFingerprint;
  if (order.inputs.length > 0 || Object.keys(order.consumes).length > 0) {
    warnUnsigned(warn, `order ${order.workflow}/${order.run} omitted its consumed fingerprint; submitting without a proof`);
    return undefined;
  }
  return {};
}

/**
 * Resolve the version named by the next submission from authoritative lifecycle
 * metadata only — never from a process-local guess.
 *
 * Three sources, in precedence order:
 *
 *  1. `explicit` — a caller-supplied target, used verbatim.
 *  2. A judge approval attests the already-submitted version captured in the
 *     claim fingerprint and does not increment it (the engine's judge-approve
 *     branch flips acceptance without bumping `version`).
 *  3. A producer submit uses `owes[].version`, the target the hub issued for
 *     this owed output inside the claim transaction. It is the version the
 *     next successful commit lands, which is exactly what the consumer checks
 *     the proof against.
 *
 * Retry-safety comes from the hub, not from this function. The target is
 * issued inside the claim transaction and persisted with the order, so a
 * reconnect, a lost response, or a restarted holder re-reads the same number
 * rather than guessing one; a refinement is a NEW claim and therefore a newly
 * issued target. It is not, however, frozen for the life of the claim. A
 * refusal that leaves the run open without bumping the artifact (a schema
 * reject) leaves the target correct, but a judgment/human reject FOLLOWS a
 * commit that already bumped it, so the engine re-stamps the target on the
 * still-open claim at the reject site — this function simply re-reads whatever
 * the current order says, which is why it must never cache one. If a target
 * does go stale anyway, the consumer's version check refuses the artifact. The
 * failure mode is a refusal, never an admitted unverified value.
 *
 * A hub that projects no `owes[].version` (pre-version-aware) yields
 * `undefined`, and the caller submits unsigned rather than signing a guess.
 *
 * A target is only authoritative when it is a positive integer: the smallest
 * commit any producer can land is v1, so 0 (or anything non-integral) is not a
 * target this protocol issued — it is a pre-target-semantics hub or a corrupt
 * packet. Both are treated as absent metadata and submit unsigned, rather than
 * signing a number the consumer is guaranteed to reject.
 */
export function outputVersionForSubmission(
  order: OrderPacket,
  path: string,
  explicit?: number,
): number | undefined {
  if (explicit !== undefined) return explicit;
  if (order.judge === path) return order.consumedFingerprint?.[path];
  const target = order.owes?.find((owed) => owed.path === path)?.version;
  return typeof target === 'number' && Number.isInteger(target) && target > 0 ? target : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function warnUnsigned(warn: (line: string) => void, reason: string): void {
  if (warnedUnsigned) return;
  warnedUnsigned = true;
  warn(`owenloop: ${reason}`);
}

/** Reset the process-local warning latch for hermetic tests. */
export function resetSubmitProofWarningForTests(): void {
  warnedUnsigned = false;
}
