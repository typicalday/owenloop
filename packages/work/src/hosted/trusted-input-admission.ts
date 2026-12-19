/** One worker's Service v2 observation, bound to its private held order
 * and the locally verified publication. No v1 fallback exists here. */
import { valueDigestHex } from '../../../../src/crypto/canonical.ts';

import type { ConsumedVerifier } from '../consumed-verifier.ts';
import type { InstructionResolver, ResolvedHostedStep } from '../exec/instructions.ts';
import type { OrderPacket } from '../hub/types.ts';
import { bindTrustedReferenceV2 } from './trusted-input-binding.ts';
import { TrustedReferenceTransportError, type TrustedInputWitness, type TrustedReferenceV2, type TrustedReferenceV2Reader } from './trusted-reference-v2.ts';

const MAX_OBSERVATION_MS = 5_000;
const CLAIM_FACING_FIELDS = ['capabilities', 'crews', 'reroutedFrom', 'modifier', 'escalated',
  'model', 'worker', 'judge', 'spec', 'x'] as const;
const equal = (left: unknown, right: unknown): boolean => {
  try { return valueDigestHex(left) === valueDigestHex(right); }
  catch { return false; }
};
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function observationDuration(start: { wall: number; elapsed: number }, end: { wall: number; elapsed: number }) {
  const wall = end.wall - start.wall;
  const elapsed = end.elapsed - start.elapsed;
  if (!Number.isSafeInteger(end.wall) || wall < 0 || !Number.isFinite(elapsed) || elapsed < 0) return undefined;
  return { wall, elapsed };
}

/** Ordinary get_order can carry advisory human provideProof. Only producer
 * proof entries are authority; Service v2 deliberately omits the advisory. */
function producerProofView(order: OrderPacket, declared: ReadonlySet<string>): unknown {
  let proofs: unknown = {};
  if (order.consumesProof !== undefined) {
    try { proofs = JSON.parse(order.consumesProof) as unknown; }
    catch { return undefined; }
  }
  if (!record(proofs)) return undefined;
  const relay = order.consumesProofRelay ?? {};
  if (!record(relay)) return undefined;
  return {
    proofs: Object.fromEntries(Object.entries(proofs).filter(([path]) => !declared.has(path))),
    relay: Object.fromEntries(Object.entries(relay).filter(([path]) => !declared.has(path))),
  };
}

export type TrustedInputAdmission = {
  ok: true;
  order: OrderPacket;
  step: ResolvedHostedStep;
  packetDigest: string;
  witnessDigest: string;
  observedAt: number;
  expiresAt: number;
  inputs: TrustedInputWitness[];
} | { ok: false; reason: string; retryableTransport?: true; retryableObservation?: true; retryAfterMs?: number };

export function createTrustedInputV2Admission(args: {
  reader: TrustedReferenceV2Reader;
  instructions: InstructionResolver;
  consumedVerifier: ConsumedVerifier;
  expected: { workflow: string; run: string };
  /**
   * Whether `bindTrustedReferenceV2` enforces `hardRule: true` on producer
   * artifacts (default `true`). Agent `hold --mcp` and `agent-run` pass `false`
   * so `consumedVerifier` honors effective `artifactPolicy`; command steps
   * always force `hardRule: true` regardless of this option.
   */
  hardRule?: boolean;
  now?: () => number;
  /** An elapsed clock across remote awaits. */
  elapsedNow?: () => number;
  /** Optional sink for sanitized `producer-proof-refused` diagnostics. */
  onRefusalDetail?: (detail: string) => void;
  /** Optional sink for non-fatal consume-side policy warnings. */
  onWarning?: (warning: string) => void;
}): { observe(privateOrder: OrderPacket, signal?: AbortSignal): Promise<TrustedInputAdmission> } {
  const now = args.now ?? Date.now;
  const elapsedNow = args.elapsedNow ?? (() => performance.now());
  const clock = () => ({ wall: now(), elapsed: elapsedNow() });
  const refused = (reason: string): TrustedInputAdmission => ({ ok: false, reason });
  const unavailable = (error: unknown, signal?: AbortSignal): TrustedInputAdmission => {
    signal?.throwIfAborted();
    if (!(error instanceof TrustedReferenceTransportError)) return refused('reference-v2-unavailable');
    const reason = `reference-v2-unavailable: ${error.detail}`;
    return { ok: false, reason, ...(error.retryable ? { retryableTransport: true } : {}),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }) };
  };
  let canonicalWorkflow: string | undefined;
  return { async observe(privateOrder, signal) {
    signal?.throwIfAborted();
    let started = clock();
    if (!Number.isSafeInteger(started.wall) || privateOrder.run !== args.expected.run) {
      return refused('private-order-out-of-scope');
    }
    let response: Awaited<ReturnType<TrustedReferenceV2Reader['read']>>;
    try { response = await args.reader.read(signal); }
    catch (error) { return unavailable(error, signal); }
    signal?.throwIfAborted();
    if (response.state !== 'available') return refused(`service-${response.state}`);
    const direct = response.order;
    if (response.run !== args.expected.run || direct.run !== args.expected.run
      || response.workflow !== direct.workflow) return refused('private-order-v2-mismatch');
    if (canonicalWorkflow !== undefined && direct.workflow !== canonicalWorkflow) {
      return refused('canonical-workflow-changed');
    }
    const initialDigest = direct.worker !== 'command' && direct.judge === undefined
      ? valueDigestHex(response) : undefined;
    const dynamic = (order: OrderPacket) => ({
      workflow: order.workflow, run: order.run, step: order.step, key: order.key,
      index: order.index ?? null, defDigest: order.defDigest,
      inputs: order.inputs, outputs: order.outputs, consumes: order.consumes,
      consumedFingerprint: order.consumedFingerprint ?? null, workdir: order.workdir ?? null,
      cause: order.cause ?? null,
      offer: Object.fromEntries(CLAIM_FACING_FIELDS.filter(field => Object.hasOwn(order, field))
	.map(field => [field, (order as unknown as Record<string, unknown>)[field]])),
      owes: order.owes.map(owed => ({
        path: owed.path,
        version: owed.version ?? null,
        judgmentRejects: owed.judgmentRejects,
        schemaRejects: owed.schemaRejects,
        reasons: owed.reasons,
      })),
    });
    if (!equal(dynamic(privateOrder), dynamic(direct))) {
      return refused('private-order-v2-mismatch');
    }
    // Still refuse private fields outside the exact v2 projection. Routing is
    // separately fenced by Service v2 until its own signed protocol is ready.
    if (['routing'].some(field => Object.hasOwn(privateOrder, field))) {
      return refused('private-order-unwitnessed-field');
    }
    if (!args.instructions.resolveHostedStep) return refused('local-definition-verifier-unavailable');
    let step: Awaited<ReturnType<NonNullable<InstructionResolver['resolveHostedStep']>>>;
    try { step = await args.instructions.resolveHostedStep(direct); }
    catch { return refused('local-definition-verifier-unavailable'); }
    signal?.throwIfAborted();
    if (!step.ok) return refused(`local-definition-${step.kind}`);
    const local = step.step;
    if (!equal(privateOrder.model ?? null, local.model ?? null)
      || !equal(privateOrder.judge ?? null, local.judges ?? null)
      || !equal(privateOrder.spec ?? null, local.spec ?? null)
      || !equal(privateOrder.x ?? null, local.x ?? null)
      || (privateOrder.modifier !== undefined && !step.allowedModifiers?.includes(privateOrder.modifier))
      || (privateOrder.escalated === true && local.escalation?.modifier !== privateOrder.modifier)
      || ((local.capabilities?.length ?? 0) > 0 && (!privateOrder.capabilities?.length || !privateOrder.crews?.length))
      || ((local.capabilities?.length ?? 0) === 0 && (privateOrder.capabilities?.length ?? 0) > 0)) {
      return refused('local-offer-structure-mismatch');
    }
    const declared = new Set(step.declaredInputs.map(input => input.name));
    const privateProof = producerProofView(privateOrder, declared);
    const directProof = producerProofView(direct, declared);
    if (privateProof === undefined || directProof === undefined || !equal(privateProof, directProof)) {
      return refused('private-order-producer-proof-mismatch');
    }
    if ((step.step.executor === 'command' ? privateOrder.worker !== 'command'
      : privateOrder.worker !== undefined && privateOrder.worker !== 'agent')) {
      return refused('private-order-worker-mismatch');
    }
    let loggedRefusal = false;
    const reportRefusal = (detail: string): void => {
      if (loggedRefusal || signal?.aborted) return;
      loggedRefusal = true;
      if (args.onRefusalDetail !== undefined) {
        args.onRefusalDetail(detail);
      } else {
        process.stderr.write(`owenloop work: producer-proof-refused detail: ${detail}\n`);
      }
    };
    const bind = (observed: TrustedReferenceV2) => bindTrustedReferenceV2({ response: observed,
      expected: { workflow: direct.workflow, run: args.expected.run,
	defDigest: direct.defDigest, step: privateOrder.step, key: privateOrder.key },
      step: step.step, declaredInputs: step.declaredInputs,
      consumedVerifier: args.consumedVerifier, callsProducers: step.callsProducers,
      ...(args.hardRule === undefined ? {} : { hardRule: args.hardRule }),
      ...(args.onWarning === undefined ? {} : { onWarning: args.onWarning }),
      signal,
      onRefusalDetail: reportRefusal });
    let bound = await bind(response);
    signal?.throwIfAborted();
    if (!bound.ok) return refused(bound.reason);
    const finished = clock();
    const duration = observationDuration(started, finished);
    if (duration === undefined) return refused('observation-expired');
    if (duration.wall >= MAX_OBSERVATION_MS || duration.elapsed >= MAX_OBSERVATION_MS) {
      if (duration.wall < MAX_OBSERVATION_MS || duration.elapsed < MAX_OBSERVATION_MS) {
	return refused('observation-expired');
      }
      // A native judge needs a new, complete observation of the same held
      // order. It cannot use the quicker renewal below or admit this witness.
      if (local.executor !== 'command' && local.judges !== undefined) {
	return { ok: false, reason: 'observation-expired', retryableObservation: true };
      }
      // Native agents can spend most of a witness window verifying a cold
      // local publication. Re-observe the same claim after that work and
      // verify its producer proofs within a fresh window. A single clock
      // jumping across the deadline or a changed packet cannot authorize it.
      if (initialDigest === undefined || local.executor === 'command' || local.judges !== undefined || (local.groups?.length ?? 0) > 0) return refused('observation-expired');
      started = finished;
      let renewed: Awaited<ReturnType<TrustedReferenceV2Reader['read']>>;
      try { renewed = await args.reader.read(signal); }
      catch (error) { return unavailable(error, signal); }
      signal?.throwIfAborted();
      if (renewed.state !== 'available') return refused(`service-${renewed.state}`);
      if (valueDigestHex(renewed) !== initialDigest) return refused('claim-input-observation-changed');
      bound = await bind(renewed);
      signal?.throwIfAborted();
      if (!bound.ok) return refused(bound.reason);
      response = renewed;
      const freshDuration = observationDuration(started, clock());
      if (freshDuration === undefined || freshDuration.wall >= MAX_OBSERVATION_MS || freshDuration.elapsed >= MAX_OBSERVATION_MS) {
	return refused('observation-expired');
      }
    }
    signal?.throwIfAborted();
    canonicalWorkflow ??= direct.workflow;
    const immutableClaimPacket = (order: OrderPacket) => ({
      workflow: order.workflow, run: order.run, step: order.step, key: order.key,
      index: order.index ?? null, defDigest: order.defDigest,
      inputs: order.inputs, outputs: order.outputs, consumes: order.consumes,
      consumedFingerprint: order.consumedFingerprint ?? null, workdir: order.workdir ?? null,
      cause: order.cause ?? null,
      offer: Object.fromEntries(CLAIM_FACING_FIELDS.filter(field => Object.hasOwn(order, field))
	.map(field => [field, (order as unknown as Record<string, unknown>)[field]])),
      owes: order.owes.map(owed => ({
        path: owed.path,
        version: owed.version ?? null,
        judgmentRejects: owed.judgmentRejects,
        // Same-claim schema validation rejections keep the claim open and mutate
        // `owes[].schemaRejects` and append engine validation `schema-reject`
        // entries to `owes[].reasons`. `dynamic()` above still enforces exact
        // equality between `privateOrder` and Service v2 on every read, while
        // the cross-call `packetDigest` stays strictly bound to immutable claim
        // inputs, order identity, owed paths/versions, and all non-schema-reject
        // rework feedback.
        reasons: owed.reasons.filter(
          (entry) => !(
            entry.action === 'schema-reject' &&
            entry.kind === 'validation' &&
            entry.by === 'engine' &&
            entry.requested === undefined
          ),
        ),
      })),
    });
    return {
      ok: true,
      order: privateOrder,
      step,
      packetDigest: valueDigestHex(immutableClaimPacket(direct)),
      witnessDigest: bound.witnessDigest,
      observedAt: started.wall,
      expiresAt: started.wall + MAX_OBSERVATION_MS,
      inputs: response.inputs,
    };
  } };
}
