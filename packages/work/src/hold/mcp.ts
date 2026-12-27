/**
 * The `owenloop work hold --mcp` stdio-MCP mount (plan part 2).
 *
 * A born-bound work-holder: the D2 stamped Step Agent's frontmatter declares
 * `mcpServers.owenloop = owenloop work hold --order <wf>/<run> --origin <url> --mcp`,
 * so when the Step Agent session boots it launches THIS as a stdio MCP server. The
 * server exposes five bare tools the model uses to do its order:
 *   - `get_order` → the order packet (prompt, inputs, owed outputs) for the run
 *     this holder is bound to. No ids are arguments — they came in on argv, never
 *     through the model.
 *   - `submit`    → post a receipt for an owed output path; when the hub reports
 *     the submit CLOSED the run, the lease loop is stopped with `release:false`
 *     (the claim is already gone).
 *   - `reject`    → invalidate a consumed artifact through the claiming step's
 *     server-derived authority; the client never supplies `by`. A CLOSED reject
 *     also stops the lease loop without releasing the already-closed claim.
 *   - `ask`       → stop and escalate to a human about an OWED output path. The
 *     third exit. `submit` and `reject` both assume the worker can finish; until
 *     `ask` existed a worker that genuinely could not had only two moves, and
 *     both damaged the run: submit something it did not believe (greens a
 *     fabrication that every downstream step then builds on), or end its turn
 *     silently (the task re-arms and a fresh worker relearns the same blocker
 *     until the stall cap). `ask` holds the artifact with no counter movement
 *     and surfaces the question to an operator, who answers with
 *     `owenloop retry <workflow> <path> --text "<answer>"`.
 *   - `put_file_artifact` → store a file the step produced and get back the small
 *     JSON envelope that names it. An artifact value lives in the org's database
 *     and is size-capped for good reason, but a rendered video or a screenshot is
 *     an artifact too. Rather than let a step choose between truncating its own
 *     output and base64-inflating it past the cap, the bytes go to blob storage
 *     and the envelope — hash, size, content type — goes in the value, where a
 *     def's ordinary JSON Schema can still constrain it.
 *
 * Underneath the tools, the SAME lease loop the CLI `hold` runs keeps the order's
 * lease warm: `createHoldMcp` builds the loop with `onOrder` wired to capture the
 * first-contact packet (so `get_order` needn't re-fetch) and both output sinks
 * routed to stderr (stdout is the JSON-RPC channel). The role starts the loop and
 * pumps stdin into the server; loop and server share one process, and stdin EOF
 * (the session died) stops the loop for its final-breath release.
 *
 * This module is pure wiring + tool handlers — no stdio, no process, no timers of
 * its own — so a unit test drives the tools with a fake hub and a scriptable
 * clock. The role (`src/roles/hold.ts`) owns the real stdin/stdout pump.
 */
import { basename, extname } from 'node:path';

import { textResult, type ToolRegistration, type ToolResult, type ToolCallContext } from '../mcp/server.ts';
import type { HubClient } from '../hub/client.ts';
import { HubError, type ContactHolder, type GetOrderResponse, type OrderPacket } from '../hub/types.ts';
import type { StopOptions } from '../lease/loop.ts';
import {
  buildCollectionSubmitProof,
  buildSubmitProof,
  collectionIdempotencyKey,
  collectionOwe,
  outputVersionForSubmission,
  type CollectionSlot,
  type SubmissionKeyManager,
} from '../submit-proof.ts';
import { readSubmitValueFile } from '../submit-file.ts';
import { readContainedFile } from '../contained-path.ts';
import { normalizeSubmitValue } from '../submit-value.ts';
import { valueDigestHex } from '../../../../src/crypto/canonical.ts';
import type { SshProcessAdapter } from '../../../../src/crypto/ssh.ts';
import { owedSchema } from '../../../../src/model.ts';
import { summarizeIssues, validateValue } from '../../../../src/schema.ts';
import type { JsonSchema, StepDef } from '../../../../src/types.ts';
import { sanitizePortableHostText } from '../host/authority.ts';
import type { ConsumedVerifier } from '../consumed-verifier.ts';
import type { NativeReviewerFeedback, VerifiedReviewerCorrection } from '../hosted/reviewer-feedback.ts';
import type { TrustedInputAdmission } from '../hosted/trusted-input-admission.ts';
import { createHoldLoop, type HoldLoop, type HoldOutcome } from './loop.ts';

export const HOLD_MCP_TOOL_NAMES = ['get_order', 'submit', 'reject', 'ask', 'put_file_artifact'] as const;
export type HoldMcpToolName = (typeof HOLD_MCP_TOOL_NAMES)[number];

export interface HoldMcpDeps {
  hub: HubClient;
  workflow: string;
  run: string;
  /** Sole containment root for submit value files. */
  workdir: string;
  /** Positive registration list. Absent exposes every tool in `HOLD_MCP_TOOL_NAMES`. */
  tools?: readonly HoldMcpToolName[];
  /** Hub origin used to resolve the local machine signing key. */
  origin?: string;
  principalKeys?: SubmissionKeyManager;
  env?: Record<string, string | undefined>;
  /** Injectable ssh-keygen seam for hermetic submit-proof tests. */
  sshProcess?: SshProcessAdapter;
  /** Gate dynamic consumed values before the packet reaches the model. */
  consumedVerifier?: ConsumedVerifier;
  /** Local definition binding for fields that signed artifact proofs do not cover. */
  modelOrderVerifier?: (order: OrderPacket) => Promise<
    { ok: true; requiresInputWitness?: true; step?: StepDef } | { ok: false; reason: string }>;
  /** Optional Operations v2 T05 K04+T02 execution guard invoked before submit and put_file_artifact writes. */
  hostExecutionGuard?: (
    order: OrderPacket,
    stage: 'pre-submit' | 'pre-write',
    signal?: AbortSignal,
  ) => Promise<{ ok: true } | { ok: false; code: string; reason: string }>;
  /** Independent Service v2 admission for held input paths, including present ones. */
  trustedInputV2?: { observe(order: OrderPacket, signal?: AbortSignal): Promise<TrustedInputAdmission> };
  reviewerFeedback?: NativeReviewerFeedback;
  /** Includes zero-input packets, which otherwise use static compatibility. */
  requireTrustedInputV2?: boolean;
  /** Let a native model tool reread a transiently unavailable witness for its held order. */
  retryTrustedInputReads?: boolean;
  /** B3 holder tag; rides get_order/heartbeat when known. */
  holder?: ContactHolder;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  /** Diagnostics sink — stderr (stdout is the MCP transport). */
  err: (line: string) => void;
  heartbeatIntervalMs?: number;
  /** Wall-gap slack before a tick is treated as a clock jump (default 30_000). */
  jumpToleranceMs?: number;
}

export interface HoldMcpMount {
  /** Exactly the selected registrations; full mode has every tool. */
  tools: ToolRegistration[];
  /** The lease loop kept warm underneath — the role runs and stops it. */
  loop: HoldLoop;
  /** Process-local gated response; never registered as an MCP tool or sent to the model. */
  readGatedOrder: () => GetOrderResponse | undefined;
  /** Process-local snapshot for one successful tool result. Concurrent reads
   * may clear the shared cache while each result still has its own valid gate. */
  readGatedResult?: (result: ToolResult) => GetOrderResponse | undefined;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isJsonSchema(value: unknown): value is JsonSchema {
  return typeof value === 'boolean' || (typeof value === 'object' && value !== null && !Array.isArray(value));
}

function resolveSubmitSchema(
  order: OrderPacket,
  path: string,
  step: StepDef | undefined,
): JsonSchema | undefined {
  // Judge verdicts submit a verdict envelope, not the judged artifact's schema.
  if (order.judge !== undefined || step?.judges !== undefined) return undefined;

  // Priority 1: locally verified StepDef is authoritative when present.
  if (step !== undefined && Array.isArray(step.produces)) {
    const declared = owedSchema(step, path);
    if (declared === undefined) return undefined;
    return declared.schema;
  }

  // Priority 2: fallback only when no local StepDef was supplied.
  const owed = order.owes.find((entry) => entry.path === path);
  if (owed !== undefined && owed.schema !== undefined) {
    return isJsonSchema(owed.schema) ? owed.schema : undefined;
  }

  const expectedOutputs = (
    order as {
      expected_outputs?: Array<{ path?: unknown; schema?: unknown; schemaAppliesTo?: unknown }>;
    }
  ).expected_outputs;
  if (Array.isArray(expectedOutputs)) {
    const entry = expectedOutputs.find((item) => item.path === path);
    if (entry !== undefined && entry.schema !== undefined) {
      return isJsonSchema(entry.schema) ? entry.schema : undefined;
    }
  }

  return undefined;
}

/**
 * Extension-to-MIME map for `put_file_artifact`'s optional `contentType`.
 *
 * Deliberately short. This is a convenience for the common case, not a content
 * sniffer: the map covers what a step actually renders — images, video, audio,
 * documents, archives, text — and everything else falls through to
 * `application/octet-stream`, which is the honest answer for bytes whose type
 * this process did not determine. A step that knows better passes `contentType`
 * explicitly and this map is never consulted.
 */
const CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.log': 'text/plain',
};

function guessContentType(path: string): string {
  return CONTENT_TYPE_BY_EXTENSION[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/** Model-facing dynamic fields whose consumed values and reason threads have
 * passed the gate. The full packet stays private for proof construction. In
 * particular, hub-carried static extensions, schema and previousValue do not
 * inherit authenticity from a valid consumes/reasons proof. */
function orderView(res: GetOrderResponse, inputWitnesses?: Array<{ path: string; version: number; present: boolean }>,
  corrections?: VerifiedReviewerCorrection[]): unknown {
  const order = res.order;
  if (order === null) return { workflow: res.workflow, run: res.run, order: null };
  return {
    workflow: res.workflow,
    run: res.run,
    order: {
      workflow: order.workflow,
      run: order.run,
      step: order.step,
      key: order.key,
      defDigest: order.defDigest,
      inputs: order.inputs,
      outputs: order.outputs,
      consumes: order.consumes,
      ...(inputWitnesses === undefined ? {} : { inputWitnesses }),
      ...(corrections?.length ? { reviewerCorrections: corrections } : {}),
      owes: order.owes.map((owed) => ({
	path: owed.path,
	...(owed.version === undefined ? {} : { version: owed.version }),
	judgmentRejects: owed.judgmentRejects,
	schemaRejects: owed.schemaRejects,
	reasons: owed.reasons,
      })),
    },
  };
}

/**
 * Build the hold MCP mount: the lease loop plus a positive tool selection. The
 * default selection is the full `get_order`/`submit`/`reject` surface. A caller
 * can request an exact subset; future registrations do not enter that subset
 * unless the caller names them. The role creates the MCP server around `tools`,
 * starts `loop.run()`, and pumps stdin — stopping the loop on stdin EOF.
 */
export function createHoldMcp(deps: HoldMcpDeps): HoldMcpMount {
  const { hub, workflow, run } = deps;
  const holderReq = deps.holder !== undefined ? { holder: deps.holder } : {};

  // The loop's first contact arrives synchronously, but consume-side verification
  // is asynchronous. Keep the unverified response in a private pending slot until
  // a tool call gates it; only a gated response may populate `captured` and reach
  // either the model or submit-proof construction.
  let v2Required = deps.requireTrustedInputV2 === true;
  let v2Pin: { packetDigest: string; witnessDigest: string } | undefined;
  let inputWitnesses: Array<{ path: string; version: number; present: boolean }> | undefined;
  let firstContact: GetOrderResponse | undefined;
  let captured: GetOrderResponse | undefined;
  let verifiedStep: StepDef | undefined;
  let shownCorrections: { revision: number; digest: string } | undefined;
  // A newer failed observation invalidates requests already awaiting an older
  // witness. Their late completion cannot restore model data or write authority.
  let refusalRevision = 0;
  let observationLifetime = new AbortController();
  const gatedResults = new WeakMap<ToolResult, { response: GetOrderResponse; revision: number }>();
  let canonicalWorkflow: string | undefined;
  let firstContactIdentityRefusal: ToolResult | undefined;
  let stopping = false;
  const retryLifetime = new AbortController();
  // Set the moment the lease loop's run() settles (lease-lost, completed,
  // released, …): from then on this mount no longer holds the order, so BOTH
  // registered tools fast-fail with isError and never touch the hub again (plan section 4
  // — a lost claim must not be worked or double-submitted).
  let terminal: HoldOutcome | undefined;

  const inner = createHoldLoop({
    hub,
    workflow,
    run,
    sleep: deps.sleep,
    now: deps.now,
    // Both sinks to stderr: stdout is the JSON-RPC frame channel.
    out: deps.err,
    err: deps.err,
    onOrder: (res) => {
      firstContact = res;
      // The lease loop may contact the hub after a tool's direct read. Keep
      // that second canonical identity from silently replacing the first.
      const refusal = identityGuard(res);
      if (firstContactIdentityRefusal === undefined && refusal !== undefined) {
	firstContactIdentityRefusal = refusal;
	invalidateObservation(refusalRevision);
      }
    },
    ...(deps.holder !== undefined ? { holder: deps.holder } : {}),
    ...(deps.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: deps.heartbeatIntervalMs } : {}),
    ...(deps.jumpToleranceMs !== undefined ? { jumpToleranceMs: deps.jumpToleranceMs } : {}),
  });

  // The loop the role runs is a thin wrapper that records the terminal outcome
  // when run() settles, so the tool guards see it without the role's help.
  const loop: HoldLoop = {
    run: async () => {
      try {
	const outcome = await inner.run();
	terminal = outcome;
	return outcome;
      } finally {
	retryLifetime.abort();
      }
    },
    stop: (reason?: string, stopOpts?: StopOptions) => {
      // A closing submit or signal must revoke the model-facing packet before
      // the asynchronous lease loop has finished settling.
      stopping = true;
      retryLifetime.abort();
      inner.stop(reason, stopOpts);
    },
  };

  /** The fast-fail both tools apply once the hold is over. */
  function terminalGuard(requestRevision?: number, callContext?: ToolCallContext): ToolResult | undefined {
    if (terminal !== undefined || stopping) {
      return textResult({ error: `order no longer held (${terminal ?? 'stopping'}) — stop` }, true);
    }
    // Cancellation is scoped to this request, not a witness-loss event. It
    // fences work that has not been sent without invalidating sibling calls.
    if (callContext?.cancelled) return textResult({ error: 'call-cancelled' }, true);
    if (firstContactIdentityRefusal !== undefined) return firstContactIdentityRefusal;
    return requestRevision === undefined ? undefined : supersededGuard(requestRevision);
  }

  function supersededGuard(requestRevision: number): ToolResult | undefined {
    return requestRevision === refusalRevision ? undefined
      : textResult({ error: 'order observation superseded by a newer refusal' }, true);
  }

  function invalidateObservation(requestRevision: number): void {
    // An already-superseded completion cannot erase a later verified packet.
    if (requestRevision !== refusalRevision) return;
    refusalRevision++;
    observationLifetime.abort();
    observationLifetime = new AbortController();
    captured = undefined;
    verifiedStep = undefined;
    shownCorrections = undefined;
  }

  function identityGuard(res: GetOrderResponse): ToolResult | undefined {
    // Service get_order authorizes the requested root against the run's durable
    // child ancestry and returns the canonical child workflow. The run remains
    // argv-bound; the outer and inner canonical IDs must agree and cannot move
    // after the first authenticated read. Keep argv workflow for hub writes.
    if (res.run !== run || typeof res.workflow !== 'string' || res.workflow === ''
      || res.order === undefined
      || (res.order !== null && (res.order.workflow !== res.workflow || res.order.run !== run))
      || res.lease?.claimed !== true || res.lease.outcome !== undefined
      || (canonicalWorkflow !== undefined && canonicalWorkflow !== res.workflow)) {
      return textResult({ error: 'order identity refusal: response does not match the held run' }, true);
    }
    canonicalWorkflow ??= res.workflow;
    return undefined;
  }

  async function gate(res: GetOrderResponse, requestRevision: number, signal?: AbortSignal): Promise<ToolResult | undefined> {
    const superseded = supersededGuard(requestRevision);
    if (superseded !== undefined) return superseded;
    const gateSignal = deps.retryTrustedInputReads
      ? AbortSignal.any([retryLifetime.signal, observationLifetime.signal, ...(signal === undefined ? [] : [signal])])
      : signal;
    try {
      gateSignal?.throwIfAborted();
      const refused = await observeGate(res, requestRevision, gateSignal);
      gateSignal?.throwIfAborted();
      const afterObservation = supersededGuard(requestRevision);
      if (afterObservation !== undefined) return afterObservation;
      if (refused !== undefined) invalidateObservation(requestRevision);
      return refused;
    } catch (error) {
      if (!gateSignal?.aborted) invalidateObservation(requestRevision);
      else if (deps.retryTrustedInputReads && !signal?.aborted) {
	const ended = terminalGuard(requestRevision);
	if (ended !== undefined) return ended;
      }
      throw error;
    }
  }

  async function observeGate(res: GetOrderResponse, requestRevision: number, signal?: AbortSignal): Promise<ToolResult | undefined> {
    if (firstContactIdentityRefusal !== undefined) return firstContactIdentityRefusal;
    const refusedIdentity = identityGuard(res);
    if (refusedIdentity !== undefined) return refusedIdentity;
    if (res.order === null) return v2Required
      ? textResult({ error: 'trusted input v2 refusal: no live order' }, true) : undefined;
    // Normal role wiring supplies the independent reader. Input presence must
    // not select the compatibility gate; a v2 holder never falls back later.
    // Only empty static zero-input packets retain compatibility. An ordinary
    // agent may continue if Service independently witnesses the held order
    // while omitting unverified feedback.
    // A routing sidecar also leaves the static compatibility branch, even
    // when empty or null. Its presence cannot authorize a legacy write while
    // Service independently refuses routing until its signed protocol is ready.
    const hasReworkFeedback = res.order.owes.some(
      (owed) => owed.reasons.length > 0 || owed.judgmentRejects > 0 || owed.schemaRejects > 0,
    );
    v2Required ||= (deps.trustedInputV2 !== undefined && (res.order.inputs.length > 0 || hasReworkFeedback))
      || res.order.inputs.some(path => !Object.hasOwn(res.order!.consumes, path))
      || Object.hasOwn(res.order, 'routing');
    if (!v2Required) {
      if (deps.modelOrderVerifier === undefined) {
	return textResult({ error: 'model order refusal: local definition verifier is not configured' }, true);
      }
      try {
	const bound = await deps.modelOrderVerifier(res.order);
	const superseded = supersededGuard(requestRevision);
	if (superseded !== undefined) return superseded;
	if (!bound.ok) return textResult({ error: bound.reason }, true);
	verifiedStep = bound.step;
	// An unconsumed declared input may determine cwd while inputs is empty.
	// This decision comes only from the local definition, never the packet.
	v2Required ||= bound.requiresInputWitness === true;
      } catch {
	return textResult({ error: 'model order refusal: local definition binding failed' }, true);
      }
    }
    if (v2Required) {
      captured = undefined;
      const witness = deps.trustedInputV2;
      if (!witness) return textResult({ error: 'trusted input v2 refusal: witness reader unavailable' }, true);
      let observed: TrustedInputAdmission;
      for (let delay = 500; ; delay = Math.min(delay * 2, 30_000)) {
	try { observed = await witness.observe(res.order, signal); }
	catch { signal?.throwIfAborted(); return textResult({ error: 'trusted input v2 refusal: reference unavailable' }, true); }
	signal?.throwIfAborted();
	const ended = terminalGuard(requestRevision);
	if (ended !== undefined) return ended;
	if (observed.ok) break;
	if (!deps.retryTrustedInputReads || (!observed.retryableTransport && !observed.retryableObservation)) {
	  return textResult({ error: `trusted input v2 refusal: ${observed.reason}` }, true);
	}
	const wait = Math.min(2_147_483_647, Math.max(delay, observed.retryAfterMs ?? 0));
	deps.err(`owenloop work hold: trusted order read failed (${observed.reason}); retrying in ${wait}ms`);
	await deps.sleep(wait, signal);
	signal?.throwIfAborted();
	const stopped = terminalGuard(requestRevision);
	if (stopped !== undefined) return stopped;
      }
      const packetDigest = observed.packetDigest;
      if (v2Pin && (v2Pin.packetDigest !== packetDigest || v2Pin.witnessDigest !== observed.witnessDigest)) {
	captured = undefined;
	return textResult({ error: 'trusted input v2 refusal: claim input observation changed' }, true);
      }
      v2Pin ??= { packetDigest, witnessDigest: observed.witnessDigest };
      verifiedStep = observed.step?.step;
      inputWitnesses = observed.inputs.map(({ path, version, present }) => ({ path, version, present }));
      return undefined;
    }
    const hasConsumedData = Object.keys(res.order.consumes).length > 0
      || res.order.owes.some((owed) => owed.proof !== undefined);
    if (deps.consumedVerifier === undefined) {
      if (!hasConsumedData) return undefined;
      return textResult({
        error: `consumed artifact refusal (prerequisite) for ${res.workflow}/${res.run}: consume-side verifier is not configured; dynamic values cannot be admitted to the MCP model`,
      }, true);
    }
    try {
      const checked = await deps.consumedVerifier(res.order, { hardRule: false });
      const superseded = supersededGuard(requestRevision);
      if (superseded !== undefined) return superseded;
      if (!checked.ok) return textResult({ error: checked.reason }, true);
      for (const warning of checked.warnings) deps.err(warning);
      return undefined;
    } catch (error) {
      return textResult({ error: `consumed artifact refusal (prerequisite) for ${res.workflow}/${res.run}: ${errMsg(error)}` }, true);
    }
  }

  function gatedView(res: GetOrderResponse, revision: number, witnesses?: Array<{ path: string; version: number; present: boolean }>,
    corrections?: VerifiedReviewerCorrection[]): ToolResult {
    const result = textResult(orderView(res, witnesses, corrections));
    gatedResults.set(result, { response: res, revision });
    return result;
  }

  const getOrderTool: ToolRegistration = {
    name: 'get_order',
    description:
      "Return the bound run's verified inputs, owed paths, and any signed reviewer corrections. Call this before submitting revised work. Static instructions and schemas come from the locally verified workflow definition or agent brief. Takes no arguments.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => {
      const requestRevision = refusalRevision;
      const gone = terminalGuard(requestRevision, ctx);
      if (gone !== undefined) return gone;
      const controller = new AbortController();
      ctx.onCancel(() => controller.abort());
      if (deps.trustedInputV2) {
	try {
	  const res = await hub.getOrder({ workflow, run, ...holderReq }, controller.signal);
	  const afterRead = terminalGuard(requestRevision, ctx);
	  if (afterRead !== undefined) return afterRead;
	  const refused = await gate(res, requestRevision, controller.signal);
	  const afterGate = terminalGuard(refused === undefined ? requestRevision : undefined, ctx);
	  if (afterGate !== undefined) return afterGate;
	  if (refused !== undefined) return refused;
	  const corrections = res.order ? await deps.reviewerFeedback?.read(res.order, controller.signal) : undefined;
	  const afterFeedback = terminalGuard(requestRevision, ctx);
	  if (afterFeedback !== undefined) return afterFeedback;
	  if (corrections?.length) shownCorrections = { revision: requestRevision, digest: valueDigestHex(corrections) };
	  captured = res;
	  return gatedView(res, requestRevision, inputWitnesses, corrections);
	} catch {
	  const cancelled = terminalGuard(requestRevision, ctx);
	  if (cancelled !== undefined) return cancelled;
	  invalidateObservation(requestRevision);
	  return textResult({ error: 'held get_order unavailable' }, true);
	}
      }
      if (captured !== undefined) {
	const refused = await gate(captured, requestRevision, controller.signal);
	const afterGate = terminalGuard(refused === undefined ? requestRevision : undefined, ctx);
        if (afterGate !== undefined) return afterGate;
        if (refused !== undefined) return refused;
	return gatedView(captured, requestRevision);
      }
      if (firstContact !== undefined) {
	const refused = await gate(firstContact, requestRevision, controller.signal);
	const afterGate = terminalGuard(refused === undefined ? requestRevision : undefined, ctx);
        if (afterGate !== undefined) return afterGate;
        if (refused !== undefined) return refused;
        captured = firstContact;
	return gatedView(firstContact, requestRevision);
      }
      try {
	const res = await hub.getOrder({ workflow, run, ...holderReq }, controller.signal);
	const afterRead = terminalGuard(requestRevision, ctx);
	if (afterRead !== undefined) return afterRead;
	const refused = await gate(res, requestRevision, controller.signal);
	const afterGate = terminalGuard(refused === undefined ? requestRevision : undefined, ctx);
        if (afterGate !== undefined) return afterGate;
        if (refused !== undefined) return refused;
        captured = res;
	return gatedView(res, requestRevision);
      } catch (e) {
	const cancelled = terminalGuard(requestRevision, ctx);
	if (cancelled !== undefined) return cancelled;
	invalidateObservation(requestRevision);
        return textResult({ error: errMsg(e) }, true);
      }
    },
  };

  const submitTool: ToolRegistration = {
    name: 'submit',
    description:
      'Submit a receipt for one owed output path of this order. Provide exactly one of value or valueFile. valueFile names a UTF-8 JSON document inside the run working directory. Set done=true when this is the final value for the path. When the hub reports the run has closed, the holder releases and exits.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The owed output path to submit a receipt for.' },
        value: { description: 'The receipt value (any JSON).' },
	valueFile: { type: 'string', description: 'A UTF-8 JSON file inside the run working directory.' },
        done: { type: 'boolean', description: 'Mark this the final submit for the path.' },
      },
      oneOf: [
	{ required: ['value'] },
	{ required: ['valueFile'] },
      ],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const requestRevision = refusalRevision;
      const gone = terminalGuard(requestRevision, ctx);
      if (gone !== undefined) return gone;
      const path = args['path'];
      if (typeof path !== 'string' || path === '') {
        return textResult({ error: 'submit requires a non-empty string "path"' }, true);
      }
      const hasValue = Object.prototype.hasOwnProperty.call(args, 'value');
      const hasValueFile = Object.prototype.hasOwnProperty.call(args, 'valueFile');
      if (hasValue === hasValueFile) {
	return textResult({ error: 'submit-value-source-invalid: provide exactly one of value or valueFile' }, true);
      }
      const valueFile = args['valueFile'];
      if (hasValueFile && (typeof valueFile !== 'string' || valueFile.trim() === '')) {
	return textResult({ error: 'submit-value-file-invalid: valueFile must be a non-empty string' }, true);
      }
      const done = args['done'];
      // Normalize a JSON-encoded string value to the object the hub would
      // store BEFORE signing it. Signing the string instead makes the hub drop
      // the proof (it stores normalized bytes the signature does not cover),
      // silently, on both sides — see `../submit-value.ts`. One value is used
      // for both the proof and the wire so the two can never diverge.
      // Cancel pending reads/proof work; an already-sent submit keeps its ACK.
      const cancellation = new AbortController();
      let active = true;
      ctx.onCancel(() => { if (active) cancellation.abort(); });
      try {
	const rawValue = hasValue
	  ? args['value']
	  : await readSubmitValueFile(deps.workdir, valueFile);
	const value = normalizeSubmitValue(rawValue);
        // Submit is also a dynamic-data boundary. Fetch and gate the bound
        // packet even when no origin was supplied for submit-proof signing;
        // otherwise a direct submit call could bypass MCP consume-side
        // verification without first calling get_order.
	let orderResponse = deps.trustedInputV2 ? undefined : captured ?? firstContact;
        if (orderResponse === undefined) {
	  orderResponse = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
        }
	const refused = await gate(orderResponse, requestRevision, cancellation.signal);
        if (refused !== undefined) return refused;
	const afterGate = terminalGuard(requestRevision, ctx);
	if (afterGate !== undefined) return afterGate;
	if (orderResponse.order === null) {
	  return textResult({ error: 'submit order refusal: no bound order packet is available' }, true);
	}
	const allowedPaths = orderResponse.order.owes.length > 0
	  ? orderResponse.order.owes.map((owed) => owed.path)
	  : orderResponse.order.outputs;
	if (!allowedPaths.includes(path)) {
	  return textResult({ error: 'submit path refusal: path is not owed by the bound order' }, true);
	}
        captured = orderResponse;

        const schema = resolveSubmitSchema(orderResponse.order, path, verifiedStep);
        if (schema !== undefined) {
          const check = validateValue(schema, value);
          if (!check.valid) {
            return textResult(
              {
                error: `submit schema validation failed for "${path}": ${summarizeIssues(check.issues)}`,
                path,
                issues: check.issues,
              },
              true,
            );
          }
        }

        const isCollection = collectionOwe(orderResponse.order, path) !== undefined;
        if (isCollection) {
          if (deps.origin === undefined) {
            return textResult({ error: `collection submit refused: signing origin is not configured for "${path}"` }, true);
          }
          if (hub.reserveCollection === undefined || hub.submitCollection === undefined) {
            return textResult({ error: `collection submit refused: HubClient does not support collection reserve/submit routes for "${path}"` }, true);
          }

          let submitOrder: OrderPacket = orderResponse.order;
          if (deps.trustedInputV2) {
            const fresh = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
            const refusedFresh = await gate(fresh, requestRevision, cancellation.signal);
            if (refusedFresh !== undefined) return refusedFresh;
            if (fresh.order === null) {
              return textResult({ error: 'submit order refusal: no bound order packet is available' }, true);
            }
            submitOrder = fresh.order;
            const corrections = await deps.reviewerFeedback?.read(submitOrder, cancellation.signal);
            if (corrections?.length && (shownCorrections?.revision !== requestRevision ||
                shownCorrections.digest !== valueDigestHex(corrections))) {
              return textResult({ error: 'Call get_order and address the signed reviewer corrections before submitting.' }, true);
            }
            if (shownCorrections?.revision === requestRevision && !corrections?.length) {
              return textResult({ error: 'Signed reviewer corrections are unavailable for this assignment.' }, true);
            }
          }
          const beforeReserve = terminalGuard(requestRevision, ctx);
          if (beforeReserve !== undefined) return beforeReserve;
          if (deps.hostExecutionGuard !== undefined) {
            let guardVerdict: { ok: true } | { ok: false; code: string; reason: string };
            try {
              guardVerdict = await deps.hostExecutionGuard(submitOrder, 'pre-submit', cancellation.signal);
            } catch (guardError) {
              guardVerdict = {
                ok: false,
                code: 'FENCE_UNREACHABLE',
                reason: sanitizePortableHostText(errMsg(guardError)),
              };
            }
            if (!guardVerdict.ok) {
              const sanitized = sanitizePortableHostText(guardVerdict.reason);
              deps.err(
                `owenloop work hold: host execution guard refused submit for ${workflow}/${run} (${guardVerdict.code}): ${sanitized}`,
              );
              return textResult({ error: sanitized, code: guardVerdict.code }, true);
            }
            const afterHostGuard = terminalGuard(requestRevision, ctx);
            if (afterHostGuard !== undefined) return afterHostGuard;
          }

          const doneFlag = typeof done === 'boolean' ? done : undefined;
          const idempotencyKey = collectionIdempotencyKey({
            workflow: submitOrder.workflow,
            run: submitOrder.run,
            path,
            value,
            ...(doneFlag !== undefined ? { done: doneFlag } : {}),
          });

          let reserved: Awaited<ReturnType<NonNullable<HubClient['reserveCollection']>>>;
          try {
            reserved = await hub.reserveCollection(
              { workflow, run, path, idempotencyKey, ...holderReq },
              cancellation.signal,
            );
          } catch (reserveErr) {
            if (reserveErr instanceof HubError && reserveErr.status === 404) {
              return textResult(
                { error: `collection reserve-v1 is unavailable on this Hub (HTTP 404); refusing unsigned collection submit for "${path}"` },
                true,
              );
            }
            throw reserveErr;
          }
          if (
            reserved === null
            || typeof reserved !== 'object'
            || reserved.ok !== true
            || typeof reserved.index !== 'number'
            || typeof reserved.memberPath !== 'string'
            || typeof reserved.sealPath !== 'string'
            || typeof reserved.sealVersion !== 'number'
          ) {
            return textResult({ error: `collection submit refused: Hub returned malformed reservation for "${path}"` }, true);
          }

          const afterReserve = terminalGuard(requestRevision, ctx);
          if (afterReserve !== undefined) return afterReserve;

          const slot: CollectionSlot = {
            index: reserved.index,
            memberPath: reserved.memberPath,
            sealPath: reserved.sealPath,
            sealVersion: reserved.sealVersion,
          };
          const proof = await buildCollectionSubmitProof({
            origin: deps.origin,
            order: submitOrder,
            path,
            value,
            ...(doneFlag !== undefined ? { done: doneFlag } : {}),
            slot,
            now: deps.now,
            signal: cancellation.signal,
            ...(deps.principalKeys !== undefined ? { principalKeys: deps.principalKeys } : {}),
            ...(deps.env !== undefined ? { env: deps.env } : {}),
            ...(deps.sshProcess !== undefined ? { sshProcess: deps.sshProcess } : {}),
          });

          if (deps.trustedInputV2) {
            const freshAfterSign = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
            const refusedFreshAfterSign = await gate(freshAfterSign, requestRevision, cancellation.signal);
            if (refusedFreshAfterSign !== undefined) return refusedFreshAfterSign;
            if (freshAfterSign.order !== null) {
              const freshVer = outputVersionForSubmission(freshAfterSign.order, path);
              if (freshVer !== slot.sealVersion) {
                return textResult(
                  { error: `collection submit refused: owed seal version moved from ${slot.sealVersion} to ${String(freshVer)} during signing` },
                  true,
                );
              }
            }
          }
          const beforeCollectionSubmit = terminalGuard(requestRevision, ctx);
          if (beforeCollectionSubmit !== undefined) return beforeCollectionSubmit;

          let res: Awaited<ReturnType<NonNullable<HubClient['submitCollection']>>>;
          try {
            res = await hub.submitCollection(
              {
                workflow,
                run,
                path,
                value,
                ...(doneFlag !== undefined ? { done: doneFlag } : {}),
                proof,
                expectedVersion: slot.sealVersion,
                index: slot.index,
                idempotencyKey,
                ...holderReq,
              },
              cancellation.signal,
            );
          } catch (submitErr) {
            if (submitErr instanceof HubError && submitErr.status === 404) {
              return textResult(
                { error: `collection submit-v1 is unavailable on this Hub (HTTP 404); refusing unsigned collection submit for "${path}"` },
                true,
              );
            }
            throw submitErr;
          }
          if (res.conditionApplied !== 'collection-reserve-v1') {
            return textResult(
              { error: `collection submit refused: Hub did not acknowledge collection-reserve-v1 for "${path}"` },
              true,
            );
          }
          if (res.closed === true) loop.stop('submitted', { release: false });
          return textResult({
            outcome: res.outcome,
            closed: res.closed ?? false,
            text: res.text,
            ...(res.emittedPath !== undefined ? { emittedPath: res.emittedPath } : {}),
            ...(res.sealedPath !== undefined ? { sealedPath: res.sealedPath } : {}),
            ...(res.replayed !== undefined ? { replayed: res.replayed } : {}),
          });
        }

        let proof: string | undefined;
        if (deps.origin !== undefined && orderResponse.order !== null) {
	  proof = await buildSubmitProof({
	    origin: deps.origin,
	    order: orderResponse.order,
	    path,
	    value,
	    now: deps.now,
	    warn: deps.err,
	    signal: cancellation.signal,
	    ...(deps.principalKeys !== undefined ? { principalKeys: deps.principalKeys } : {}),
	    ...(deps.env !== undefined ? { env: deps.env } : {}),
	    ...(deps.sshProcess !== undefined ? { sshProcess: deps.sshProcess } : {}),
	  });
        }
	// Key access and signing may await. Fence the claim again before writing.
	let submitOrder: OrderPacket = orderResponse.order;
	if (deps.trustedInputV2) {
	  const fresh = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
	  const refusedFresh = await gate(fresh, requestRevision, cancellation.signal);
	  if (refusedFresh !== undefined) return refusedFresh;
	  if (fresh.order !== null) submitOrder = fresh.order;
	  const corrections = fresh.order ? await deps.reviewerFeedback?.read(fresh.order, cancellation.signal) : undefined;
	  if (corrections?.length && (shownCorrections?.revision !== requestRevision ||
	      shownCorrections.digest !== valueDigestHex(corrections))) {
	    return textResult({ error: 'Call get_order and address the signed reviewer corrections before submitting.' }, true);
	  }
	  if (shownCorrections?.revision === requestRevision && !corrections?.length) {
	    return textResult({ error: 'Signed reviewer corrections are unavailable for this assignment.' }, true);
	  }
	}
	const beforeSubmit = terminalGuard(requestRevision, ctx);
        if (beforeSubmit !== undefined) return beforeSubmit;
        if (deps.hostExecutionGuard !== undefined) {
          let guardVerdict: { ok: true } | { ok: false; code: string; reason: string };
          try {
            guardVerdict = await deps.hostExecutionGuard(submitOrder, 'pre-submit', cancellation.signal);
          } catch (guardError) {
            guardVerdict = {
              ok: false,
              code: 'FENCE_UNREACHABLE',
              reason: sanitizePortableHostText(errMsg(guardError)),
            };
          }
          if (!guardVerdict.ok) {
            const sanitized = sanitizePortableHostText(guardVerdict.reason);
            deps.err(
              `owenloop work hold: host execution guard refused submit for ${workflow}/${run} (${guardVerdict.code}): ${sanitized}`,
            );
            return textResult({ error: sanitized, code: guardVerdict.code }, true);
          }
          const afterHostGuard = terminalGuard(requestRevision, ctx);
          if (afterHostGuard !== undefined) return afterHostGuard;
        }
        const res = await hub.submit({
          workflow,
          run,
          path,
          value,
          ...(typeof done === 'boolean' ? { done } : {}),
          ...(proof !== undefined ? { proof } : {}),
          ...holderReq,
        });
        // The run closed — stop holding WITHOUT releasing (the claim is gone).
        if (res.closed === true) loop.stop('submitted', { release: false });
        return textResult({ outcome: res.outcome, closed: res.closed ?? false, text: res.text });
      } catch (e) {
	if (ctx.cancelled) return textResult({ error: 'call-cancelled' }, true);
        return textResult({ error: errMsg(e) }, true);
      } finally {
	active = false;
      }
    },
  };

  const rejectTool: ToolRegistration = {
    name: 'reject',
    description:
      'Reject one or more consumed artifact paths with reasons and optional requested modifiers. Pass `path` + `text` for a single rejection, or `rejections: [{ path, text, requested? }, ...]` to reject multiple consumed artifacts atomically in one pass before closing this run. The hub derives the rejecting step from this held run; the client cannot supply `by`.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The consumed artifact path to reject (single-rejection form).' },
        text: { type: 'string', description: 'The reason for rejecting the artifact (single-rejection form).' },
        requested: { type: 'string', description: 'Optional declared modifier to request from the producer.' },
        rejections: {
          type: 'array',
          minItems: 1,
          description: 'Batch of consumed artifact rejections applied atomically before closing this run.',
          items: {
            type: 'object',
            required: ['path', 'text'],
            properties: {
              path: { type: 'string' },
              text: { type: 'string' },
              requested: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const requestRevision = refusalRevision;
      const gone = terminalGuard(requestRevision, ctx);
      if (gone !== undefined) return gone;
      const rawBatch = args['rejections'];
      const path = args['path'];
      const text = args['text'];
      const requested = args['requested'];

      let batch: Array<{ path: string; text: string; requested?: string }> | undefined;
      if (rawBatch !== undefined) {
        if (path !== undefined || text !== undefined || requested !== undefined) {
          return textResult({ error: 'reject accepts either (path, text) or "rejections", not both' }, true);
        }
        if (!Array.isArray(rawBatch) || rawBatch.length === 0) {
          return textResult({ error: 'reject "rejections" must be a non-empty array' }, true);
        }
        batch = [];
        for (let i = 0; i < rawBatch.length; i++) {
          const item = rawBatch[i];
          if (typeof item !== 'object' || item === null || Array.isArray(item)) {
            return textResult({ error: `reject "rejections[${i}]" must be an object` }, true);
          }
          const rec = item as Record<string, unknown>;
          if (typeof rec['path'] !== 'string' || rec['path'].trim() === '') {
            return textResult({ error: `reject "rejections[${i}].path" must be a non-empty string` }, true);
          }
          if (typeof rec['text'] !== 'string' || rec['text'].trim() === '') {
            return textResult({ error: `reject "rejections[${i}].text" must be a non-empty string` }, true);
          }
          if (rec['requested'] !== undefined && (typeof rec['requested'] !== 'string' || rec['requested'].trim() === '')) {
            return textResult({ error: `reject "rejections[${i}].requested" must be a non-empty string when provided` }, true);
          }
          batch.push({
            path: rec['path'],
            text: rec['text'],
            ...(rec['requested'] === undefined ? {} : { requested: rec['requested'] as string }),
          });
        }
      } else {
        if (typeof path !== 'string' || path.trim() === '') {
          return textResult({ error: 'reject requires a non-empty string "path"' }, true);
        }
        if (typeof text !== 'string' || text.trim() === '') {
          return textResult({ error: 'reject requires a non-empty string "text"' }, true);
        }
        if (requested !== undefined && (typeof requested !== 'string' || requested.trim() === '')) {
          return textResult({ error: 'reject "requested" must be a non-empty string when provided' }, true);
        }
      }
      const cancellation = new AbortController();
      let active = true;
      ctx.onCancel(() => { if (active) cancellation.abort(); });
      try {
	let current: GetOrderResponse | undefined;
	if (deps.trustedInputV2 || deps.reviewerFeedback) {
	  current = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
	  const refused = await gate(current, requestRevision, cancellation.signal);
	  if (refused !== undefined) return refused;
	  const afterGate = terminalGuard(requestRevision, ctx);
	  if (afterGate !== undefined) return afterGate;
	}
        if (batch !== undefined) {
          if (deps.reviewerFeedback) {
            return textResult({ error: 'Signed reviewer rejection does not support batch "rejections" yet; reject one path at a time' }, true);
          }
          const res = await hub.reject({ workflow, run, rejections: batch });
          if (res.closed === true) loop.stop('submitted', { release: false });
          return textResult({
            ok: res.ok,
            closed: res.closed ?? false,
            ...(res.rejected !== undefined ? { rejected: res.rejected } : {}),
            ...(res.text !== undefined ? { text: res.text } : {}),
          });
        }
        const request = {
          workflow,
          run,
          path: path as string,
          text: text as string,
          ...(requested === undefined ? {} : { requested: requested as string }),
        };
        if (deps.reviewerFeedback && (!current?.order || !v2Pin)) {
	  return textResult({ error: 'Signed rejection requires a verified held order' }, true);
	}
        const signed = deps.reviewerFeedback
	  ? await deps.reviewerFeedback.reject(request, current!.order!, cancellation.signal) : undefined;
        const res = signed ?? await hub.reject(request);
        if (res.closed === true) loop.stop('submitted', { release: false });
        return textResult({ ok: res.ok, closed: res.closed ?? false, text: res.text });
      } catch (e) {
	if (ctx.cancelled) return textResult({ error: 'call-cancelled' }, true);
        return textResult({ error: errMsg(e) }, true);
      } finally {
	active = false;
      }
    },
  };

  const askTool: ToolRegistration = {
    name: 'ask',
    description:
      'Stop and ask a human about an output path you OWE, when you cannot produce it honestly — a required input is missing, wrong, or contradictory, or the order asks for a decision only a person can make. Use this INSTEAD of submitting a guess and INSTEAD of ending your turn without submitting: a guess greens and poisons every step downstream, and ending silently just re-runs this same step until it burns its retry budget. Asking does not count as a failure and costs you no attempts. The step is held until a human answers; your run ends here.',
    inputSchema: {
      type: 'object',
      required: ['path', 'question'],
      properties: {
        path: {
          type: 'string',
          description: 'The owed output path you are blocked on (one of the `owes` paths from get_order).',
        },
        question: {
          type: 'string',
          description:
            'The specific question for the human. State what decision or fact you need, not just that you are stuck — this is the whole message they receive.',
        },
        context: {
          type: 'string',
          description:
            'Optional: what you already tried, what you read, and why it was not enough. Saves the human from reconstructing it from logs.',
        },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const requestRevision = refusalRevision;
      const gone = terminalGuard(requestRevision, ctx);
      if (gone !== undefined) return gone;
      const path = args['path'];
      const question = args['question'];
      const context = args['context'];
      if (typeof path !== 'string' || path.trim() === '') {
        return textResult({ error: 'ask requires a non-empty string "path"' }, true);
      }
      if (typeof question !== 'string' || question.trim() === '') {
        return textResult({ error: 'ask requires a non-empty string "question"' }, true);
      }
      if (context !== undefined && typeof context !== 'string') {
        return textResult({ error: 'ask "context" must be a string when present' }, true);
      }
      const cancellation = new AbortController();
      let active = true;
      ctx.onCancel(() => { if (active) cancellation.abort(); });
      try {
	if (deps.trustedInputV2) {
	  const current = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
	  const refused = await gate(current, requestRevision, cancellation.signal);
	  if (refused !== undefined) return refused;
	  const afterGate = terminalGuard(requestRevision, ctx);
	  if (afterGate !== undefined) return afterGate;
	}
        const res = await hub.ask({
          workflow,
          run,
          path,
          question,
          ...(typeof context === 'string' && context.trim() !== '' ? { context } : {}),
        });
        // Asking ENDS the run. Same shape as submit/reject's closed branch:
        // stop without releasing, because the hub already closed the claim.
        if (res.closed === true) loop.stop('asked', { release: false });
        return textResult({ ok: res.ok, closed: res.closed ?? false, text: res.text });
      } catch (e) {
	if (ctx.cancelled) return textResult({ error: 'call-cancelled' }, true);
        return textResult({ error: errMsg(e) }, true);
      } finally {
	active = false;
      }
    },
  };

  const putFileArtifactTool: ToolRegistration = {
    name: 'put_file_artifact',
    description:
      'Store a FILE you produced (image, video, PDF, archive, log, any bytes) and get back a small JSON envelope that names it. Use this whenever an owed output IS a file, or CONTAINS one: upload the file, then call submit with the envelope as the value, or embedded inside your value, e.g. {"summary": "...", "render": <envelope>}. The bytes are stored outside the database, so a large asset does not count against the artifact value size limit — the envelope is what the workflow stores, schema-checks and shows a judge. Do NOT base64 a file into a submit value; upload it here instead.',
    inputSchema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          description:
            'Path to the file to store. Relative paths resolve against the run working directory, and the file must be inside it.',
        },
        contentType: {
          type: 'string',
          description:
            'MIME type of the bytes, e.g. image/png or video/mp4. Inferred from the file extension when omitted.',
        },
        filename: {
          type: 'string',
          description: 'Optional display name recorded in the envelope. Defaults to the file name.',
        },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const requestRevision = refusalRevision;
      const gone = terminalGuard(requestRevision, ctx);
      if (gone !== undefined) return gone;
      const file = args['file'];
      if (typeof file !== 'string' || file.trim() === '') {
        return textResult({ error: 'file-artifact-invalid: file must be a non-empty string' }, true);
      }
      const contentTypeArg = args['contentType'];
      if (contentTypeArg !== undefined && (typeof contentTypeArg !== 'string' || contentTypeArg.trim() === '')) {
        return textResult({ error: 'file-artifact-invalid: contentType must be a non-empty string when present' }, true);
      }
      const filenameArg = args['filename'];
      if (filenameArg !== undefined && (typeof filenameArg !== 'string' || filenameArg.trim() === '')) {
        return textResult({ error: 'file-artifact-invalid: filename must be a non-empty string when present' }, true);
      }
      const cancellation = new AbortController();
      let active = true;
      ctx.onCancel(() => { if (active) cancellation.abort(); });
      try {
        // Same two-phase containment as a submit value file, under this tool's
        // own error family: the working directory is the only root a step's
        // outputs may come from, and a symlink out of it is an exfiltration
        // path, not a convenience.
	const { path: resolved, bytes } = await readContainedFile(deps.workdir, file, 'file-artifact');
        if (bytes.byteLength === 0) {
          return textResult({ error: `file-artifact-empty: ${file} is zero bytes` }, true);
        }
        const contentType =
          typeof contentTypeArg === 'string' ? contentTypeArg.trim() : guessContentType(resolved);
        const filename = typeof filenameArg === 'string' ? filenameArg.trim() : basename(resolved);
	let artifactOrderResponse: GetOrderResponse | undefined;
	if (deps.trustedInputV2) {
	  const current = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
	  const refused = await gate(current, requestRevision, cancellation.signal);
	  if (refused !== undefined) return refused;
	  artifactOrderResponse = current;
	  const afterGate = terminalGuard(requestRevision, ctx);
	  if (afterGate !== undefined) return afterGate;
	}
	const beforeUpload = terminalGuard(requestRevision, ctx);
        if (beforeUpload !== undefined) return beforeUpload;
        if (deps.hostExecutionGuard !== undefined) {
          artifactOrderResponse ??= captured ?? firstContact;
          if (artifactOrderResponse === undefined) {
            artifactOrderResponse = await hub.getOrder({ workflow, run, ...holderReq }, cancellation.signal);
            const refused = await gate(artifactOrderResponse, requestRevision, cancellation.signal);
            if (refused !== undefined) return refused;
          }
          if (artifactOrderResponse.order === null) {
            return textResult(
              { error: 'file-artifact order refusal: no bound order packet is available' },
              true,
            );
          }
          let guardVerdict: { ok: true } | { ok: false; code: string; reason: string };
          try {
            guardVerdict = await deps.hostExecutionGuard(
              artifactOrderResponse.order,
              'pre-write',
              cancellation.signal,
            );
          } catch (guardError) {
            guardVerdict = {
              ok: false,
              code: 'FENCE_UNREACHABLE',
              reason: sanitizePortableHostText(errMsg(guardError)),
            };
          }
          if (!guardVerdict.ok) {
            const sanitized = sanitizePortableHostText(guardVerdict.reason);
            deps.err(
              `owenloop work hold: host execution guard refused put_file_artifact for ${workflow}/${run} (${guardVerdict.code}): ${sanitized}`,
            );
            return textResult({ error: sanitized, code: guardVerdict.code }, true);
          }
          const afterHostGuard = terminalGuard(requestRevision, ctx);
          if (afterHostGuard !== undefined) return afterHostGuard;
        }
        const res = await hub.putFileArtifact({ workflow, bytes, contentType, filename });
        // Hand back the envelope EXACTLY as it must be submitted. The hub's
        // `text` is dropped from the pointer so the model cannot paste a field
        // the artifact schema does not know about.
        const pointer = {
          __file: res.__file,
          hash: res.hash,
          size: res.size,
          contentType: res.contentType,
          ...(res.filename !== undefined ? { filename: res.filename } : {}),
        };
        return textResult({
          pointer,
          text: `Stored ${String(bytes.byteLength)} bytes as ${contentType}. Submit this pointer as your value, or embed it in one.`,
        });
      } catch (e) {
	if (ctx.cancelled) return textResult({ error: 'call-cancelled' }, true);
        return textResult({ error: errMsg(e) }, true);
      } finally {
	active = false;
      }
    },
  };

  const registrations: Record<HoldMcpToolName, ToolRegistration> = {
    get_order: getOrderTool,
    submit: submitTool,
    reject: rejectTool,
    ask: askTool,
    put_file_artifact: putFileArtifactTool,
  };
  const selected = deps.tools ?? HOLD_MCP_TOOL_NAMES;
  return {
    tools: selected.map((name) => registrations[name]), loop,
    readGatedOrder: () => terminal === undefined && !stopping ? captured : undefined,
    readGatedResult: result => {
      const gated = gatedResults.get(result);
      return terminal === undefined && !stopping && gated?.revision === refusalRevision ? gated.response : undefined;
    },
  };
}
