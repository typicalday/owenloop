import { valueDigestHex } from '../../../../src/crypto/canonical.ts';
import type { InvocationBindingSource, VerifiedInvocationReceipt } from '../../../../src/types.ts';
/**
 * Driver-side instruction resolution.
 *
 * A worker packet is a reference packet. The packet's `defDigest` selects
 * instruction bytes from a verified local workflow-store object; command text,
 * prompt text, and step metadata supplied by a remote coordinator are never
 * authoritative. The command resolver returns the exact authored command and
 * does not perform placeholder substitution.
 */

import { join } from 'node:path';
import { createBundleIngestor, createStoreInstructionSource } from '../../../../src/store/index.ts';
import type { BundleIngestor, MissingObjectHandler, StoreInstructionSource } from '../../../../src/store/index.ts';
import { readWorkflowStoreIndex } from '../../../../src/store/index-file.ts';
import { projectStoreRoot, probeStoreRoot, storeIndexPath, globalStoreRoot } from '../../../../src/store/resolve.ts';
import { compareStoreText, parseWorkflowCoordinate } from '../../../../src/store/types.ts';
import type { InputDef, StepDef, WorkflowDef } from '../../../../src/types.ts';
import type { DefPolicy, DefVerdict } from '../../../../src/crypto/verify-publication.ts';
import { evaluateOriginRule, matchOriginRule } from '../../../../src/crypto/origin-rules.ts';
import type { OriginRuleMatch, OriginRules } from '../../../../src/crypto/origin-rules.ts';
import type { OriginVerdict } from '../../../../src/crypto/verify-origin.ts';
import { mergePolicyFloorWithLocal } from '../../../../src/crypto/policy-floor.ts';
import type { PolicyFloor } from '../../../../src/crypto/records.ts';
import {
  createExecutionDefinitionVerifier,
  createExecutionOriginVerifier,
  resolveDefPolicy,
  resolveOriginPolicy,
  resolveArtifactPolicy,
  resolveOriginRules,
} from '../../../../src/store/pre-commit-verifier.ts';
import type { OrderPacket } from '../hub/types.ts';
import { validFixedWorkdir } from '../order-definition-binding.ts';
import type { ConsumedVerifier, VerifiedCallsProducer } from '../consumed-verifier.ts';
import { createHubBundleRecoveryHandler, type HubBundleRecoveryOptions } from '../bundle/pull.ts';
import { readHostPolicySnapshot, type ManagedShiftPolicySnapshot } from '../host/snapshot.ts';

export type InstructionRefusalKind =
  | 'unknown-digest'
  | 'unknown-step'
  | 'ambiguous-step'
  | 'integrity'
  | 'no-digest'
  | 'missing-command'
  | 'unverified-def'
  | 'origin-policy'
  | 'unverified-consumed';

export interface InstructionRefusal {
  ok: false;
  reason: string;
  kind: InstructionRefusalKind;
}

export interface ResolvedCommand {
  /** Trusted capability, called after payload preparation immediately before start. */
  revalidate?: () => Promise<InstructionRefusal | undefined>;
  ok: true;
  command: string;
  /** Verified installed bundle root, when resolution has bundle provenance. */
  bundleDir?: string;
}

export interface ResolvedStep {
  ok: true;
  step: StepDef;
  /** Names from the same locally verified definition as `step`. */
  inputNames?: readonly string[];
  /** Verified installed bundle root, when resolution has bundle provenance. */
  bundleDir?: string;
}

/** Static step and calls-boundary facts from one verified local publication. */
export interface ResolvedHostedStep extends ResolvedStep {
  callsProducers: Readonly<Record<string, VerifiedCallsProducer>>;
  /** Input and modifier declarations from the same verified publication. */
  declaredInputs: readonly InputDef[];
  allowedModifiers?: readonly string[];
}

export interface InstructionResolver {
  resolveCommand(order: OrderPacket): Promise<ResolvedCommand | InstructionRefusal>;
  resolveStep(order: OrderPacket): Promise<ResolvedStep | InstructionRefusal>;
  /** Strict publication gate for a locally hosted, model-facing order adapter. */
  resolveHostedStep?(order: OrderPacket): Promise<ResolvedHostedStep | InstructionRefusal>;
}

export interface DefinitionVerifierInput {
  defDigest: string;
  definition: WorkflowDef;
  step: StepDef;
  /** Bundle digest and installed object path used to locate publication evidence. */
  bundleDigest: string;
  objectPath: string;
}

/**
 * Execution-time trust check. The verifier is called after the store has
 * re-verified the installed bytes and before instruction text is returned.
 * Returning a verdict keeps unsigned/unverifiable distinct from an invalid
 * present signature; throwing is treated as an integrity-style refusal.
 */
export type DefinitionVerifier = (input: DefinitionVerifierInput) => Promise<DefVerdict> | DefVerdict;

/** Execution-time origin verifier bound to installed bundle evidence. */
export interface OriginVerifierInput {
  bundleDigest: string;
  objectPath: string;
}

export type OriginVerifier = (input: OriginVerifierInput) => Promise<OriginVerdict> | OriginVerdict;

export interface StoreInstructionResolverOptions {
  projectRoot?: string;
  globalRoot: string;
  verifier: BundleIngestor;
  source?: StoreInstructionSource;
  /** Optional one-shot authenticated recovery hook for a true store miss. */
  onMissing?: MissingObjectHandler;
  /** Optional execution-time publication verifier. Omitted means publication trust is unverifiable and command orders refuse. */
  definitionVerifier?: DefinitionVerifier;
  /** Optional execution-time origin verifier. */
  originVerifier?: OriginVerifier;
  /** Gate dynamic consumed values before a command can reach the shell. */
  consumedVerifier?: ConsumedVerifier;
  invocationBindingSource?: InvocationBindingSource;
  /** Explicit publication policy override; otherwise env > settings file > warn. */
  defPolicy?: DefPolicy;
  /** Explicit origin policy override; otherwise env > settings file > warn. */
  originPolicy?: DefPolicy;
  /** Explicit namespace-scoped origin rules. */
  originRules?: OriginRules;
  /** Already-verified organization floor; absent means local policy only. */
  policyFloor?: PolicyFloor;
  /** Diagnostic sink for `defPolicy=warn` and `originPolicy=warn`. Defaults to stderr. */
  warn?: (line: string) => void;
  /** Injected environment used for policy resolution. */
  env?: Record<string, string | undefined>;
  /** Optional sealed host policy snapshot (defaults to reading OWENLOOP_HOST_POLICY_SNAPSHOT from env). */
  hostPolicySnapshot?: ManagedShiftPolicySnapshot;
}

/**
 * Single snapshot-aware factory for Hub bundle recovery (`onMissing`).
 *
 * When a managed host snapshot is active:
 *  - `allowHubAutoFetch === false` returns `undefined` (store misses fail closed).
 *  - `allowHubAutoFetch === true` returns a recovery handler pinned to
 *    `policy: 'enforce'` and the snapshot's filtered approved signer trust.
 * In unmanaged mode (no snapshot), returns the standard recovery handler.
 */
export function hostRecoveryFactory(
  snapshot: ManagedShiftPolicySnapshot | undefined,
  base: HubBundleRecoveryOptions,
): MissingObjectHandler | undefined {
  const effective = snapshot ?? readHostPolicySnapshot(base.env);
  if (effective === undefined) {
    return createHubBundleRecoveryHandler(base);
  }
  if (!effective.policy.allowHubAutoFetch) {
    return undefined;
  }
  const inner = createHubBundleRecoveryHandler({
    ...base,
    policy: 'enforce',
    allowedSignersText: effective.allowedSignersText ?? '',
    approvedSignerKeyIds: effective.approvedSignerKeyIds,
  });
  if (
    effective.policy.defApprovalMode === 'pinned' ||
    effective.policy.defApprovalMode === 'signers+pinned'
  ) {
    const pinnedDigests = effective.policy.pinnedDigests;
    return {
      async onMissing(requestedDigest: string): Promise<'retry' | 'refuse'> {
        if (
          pinnedDigests === undefined ||
          !Object.prototype.hasOwnProperty.call(pinnedDigests, requestedDigest)
        ) {
          base.warn?.(
            `host pinning: refusing Hub bundle auto-fetch for unpinned digest '${requestedDigest}'`,
          );
          return 'refuse';
        }
        return inner.onMissing(requestedDigest);
      },
    };
  }
  return inner;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refusal(
  kind: InstructionRefusalKind,
  order: OrderPacket,
  detail: string,
): InstructionRefusal {
  const digest = order.defDigest === undefined || order.defDigest === '' ? '<missing>' : order.defDigest;
  return {
    ok: false,
    kind,
    reason: `instruction refusal (${kind}) for ${order.workflow}/${order.run} step '${order.step}' defDigest '${digest}': ${detail}`,
  };
}

function digestFor(order: OrderPacket): string | InstructionRefusal {
  if (typeof order.defDigest !== 'string' || order.defDigest.trim() === '') {
    return refusal('no-digest', order, 'the order has no non-empty defDigest');
  }
  return order.defDigest;
}

interface ResolvedDefinition {
  ok: true;
  definition: WorkflowDef;
  step: StepDef;
  bundleDigest: string;
  objectPath: string;
}

type ResolvedDefinitionOrRefusal = ResolvedDefinition | InstructionRefusal;

function verdictDescription(verdict: DefVerdict): string {
  if (verdict.kind === 'verified') return 'definition is verified';
  if (verdict.kind === 'unsigned') return 'unsigned: definition has no publication signature';
  return `${verdict.kind}: ${verdict.reason}`;
}

export function createStoreInstructionResolver(
  options: StoreInstructionResolverOptions,
): InstructionResolver {
  const source = options.source ?? createStoreInstructionSource({
    projectRoot: options.projectRoot,
    globalRoot: options.globalRoot,
    verifier: options.verifier,
    ...(options.onMissing !== undefined ? { onMissing: options.onMissing } : {}),
  });
  const env = options.env ?? {};
  const snapshot = options.hostPolicySnapshot ?? readHostPolicySnapshot(env);
  let mergedPolicies: ReturnType<typeof mergePolicyFloorWithLocal> | undefined;
  const readPolicies = (): ReturnType<typeof mergePolicyFloorWithLocal> => {
    mergedPolicies ??= mergePolicyFloorWithLocal(
      snapshot !== undefined ? 'enforce' : resolveDefPolicy(env, options.defPolicy),
      options.policyFloor,
      resolveOriginPolicy(env, options.originPolicy),
      snapshot !== undefined ? 'enforce' : resolveArtifactPolicy(env),
    );
    return mergedPolicies;
  };
  const readPolicy = (): DefPolicy => (snapshot !== undefined ? 'enforce' : readPolicies().effective);
  const readOriginPolicy = (): DefPolicy => readPolicies().originPolicy;
  let originRules: OriginRules | undefined;
  const readOriginRules = (): OriginRules => {
    originRules ??= resolveOriginRules(env, options.originRules);
    return originRules;
  };
  const warn = options.warn ?? ((line: string): void => void console.error(line));

  const resolveVerifiedStep = async (order: OrderPacket): Promise<ResolvedDefinitionOrRefusal> => {
    const digest = digestFor(order);
    if (typeof digest !== 'string') return digest;
    try {
      const primed = await source.prime(digest);
      if (primed === 'unknown-digest') {
        return refusal('unknown-digest', order, 'no verified local workflow bundle matches the order digest');
      }
      const lookup = source.lookup({ defDigest: digest, step: order.step, key: order.key });
      if (lookup.status === 'unknown-digest') {
	return refusal('integrity', order, 'the primed workflow digest disappeared before instruction lookup');
      }
      if (lookup.status === 'unknown-step') {
	return refusal('unknown-step', order, 'the verified workflow definition has no matching step');
      }
      if (lookup.status === 'ambiguous-step') {
	return refusal('ambiguous-step', order, 'multiple workflows in the verified bundle define the requested step');
      }
      const step = source.getVerifiedStep(digest, order.step);
      if (step === undefined) {
	return refusal('integrity', order, 'the resolved workflow step is unavailable after instruction lookup');
      }
      const definition = source.getVerifiedDefinition(digest, order.step);
      if (definition === undefined) return refusal('integrity', order, 'the verified workflow definition is unavailable after priming');
      if (!validFixedWorkdir(step, order, definition.inputs.map((input) => input.name))) {
	return refusal('integrity', order, 'order workdir differs from the locally verified step');
      }
      const object = source.getVerifiedObject(digest);
      if (object === undefined) return refusal('integrity', order, 'the verified workflow object metadata is unavailable after priming');
      return { ok: true, definition, step, bundleDigest: object.bundleDigest, objectPath: object.objectPath };
    } catch (error) {
      return refusal('integrity', order, errorText(error));
    }
  };

  const trustFor = async (order: OrderPacket, resolved: ResolvedDefinition): Promise<DefVerdict> => {
    if (options.definitionVerifier === undefined) {
      return { kind: 'unverifiable', reason: 'execution-time publication verifier is not configured' };
    }
    try {
      return await options.definitionVerifier({ defDigest: order.defDigest, definition: resolved.definition, step: resolved.step, bundleDigest: resolved.bundleDigest, objectPath: resolved.objectPath });
    } catch (error) {
      return { kind: 'unverifiable', reason: errorText(error) };
    }
  };

  const refuseUnverified = (order: OrderPacket, verdict: DefVerdict): InstructionRefusal =>
    refusal('unverified-def', order, verdictDescription(verdict));

  const checkHostPinning = (
    order: OrderPacket,
    resolved: ResolvedDefinition,
    activeSnapshot: ManagedShiftPolicySnapshot,
  ): InstructionRefusal | undefined => {
    const pinned = activeSnapshot.policy.pinnedDigests;
    const rule = pinned !== undefined && Object.prototype.hasOwnProperty.call(pinned, resolved.bundleDigest)
      ? pinned[resolved.bundleDigest]
      : undefined;
    if (rule === undefined) {
      return refusal(
        'unverified-def',
        order,
        `definition digest '${resolved.bundleDigest}' is not in host pinnedDigests`,
      );
    }
    if (rule.steps !== '*' && !rule.steps.includes(order.step)) {
      return refusal(
        'unverified-def',
        order,
        `step '${order.step}' is not allowed for pinned definition digest '${resolved.bundleDigest}'`,
      );
    }
    return undefined;
  };

  const checkHostApproval = (
    order: OrderPacket,
    resolved: ResolvedDefinition,
    verdict: DefVerdict,
    activeSnapshot: ManagedShiftPolicySnapshot,
  ): InstructionRefusal | undefined => {
    if (verdict.kind === 'invalid') {
      return refuseUnverified(order, verdict);
    }
    const mode = activeSnapshot.policy.defApprovalMode;
    if (mode === 'pinned' || mode === 'signers+pinned') {
      const pinRefusal = checkHostPinning(order, resolved, activeSnapshot);
      if (pinRefusal !== undefined) return pinRefusal;
    }
    if (mode === 'signers' || mode === 'signers+pinned') {
      if (verdict.kind !== 'verified') {
        return refuseUnverified(order, verdict);
      }
      if (!activeSnapshot.approvedSignerKeyIds.includes(verdict.publisherKeyId)) {
        return refusal(
          'unverified-def',
          order,
          `publisher key '${verdict.publisherKeyId}' is not in host approvedSigners`,
        );
      }
    }
    return undefined;
  };

  interface IndexedOriginRule {
    coordinate: string;
    namespace: string;
    match: OriginRuleMatch;
  }

  type OriginRuleResolution =
    | { kind: 'none' }
    | { kind: 'unknown' }
    | { kind: 'match'; match: OriginRuleMatch; entries: IndexedOriginRule[] }
    | { kind: 'ambiguous'; entries: IndexedOriginRule[] };

  const recoverOriginRule = (
    bundleDigest: string,
    rules: OriginRules,
  ): OriginRuleResolution => {
    const roots = [
      options.projectRoot === undefined ? undefined : projectStoreRoot(options.projectRoot),
      projectStoreRoot(options.globalRoot),
    ].filter((root): root is string => root !== undefined);
    const uniqueRoots = [...new Set(roots)];
    const entries: IndexedOriginRule[] = [];
    let foundCoordinate = false;

    for (const root of uniqueRoots) {
      if (probeStoreRoot(root) !== 'dir') continue;
      const index = readWorkflowStoreIndex(storeIndexPath(root));
      // Sorted, not index key order: `entries[0]` below supplies the rule KEY
      // named in the refusal message, and the whole list is joined into the
      // ambiguity message. Both would otherwise vary with JSON key order.
      const coordinates = Object.keys(index.entries).sort(compareStoreText);
      for (const coordinate of coordinates) {
        const entry = index.entries[coordinate]!;
        if (entry.digest !== bundleDigest) continue;
        foundCoordinate = true;
        const { namespace } = parseWorkflowCoordinate(coordinate);
        const match = matchOriginRule(rules, namespace);
        if (match !== undefined) entries.push({ coordinate, namespace, match });
      }
    }

    if (!foundCoordinate) return { kind: 'unknown' };
    if (entries.length === 0) return { kind: 'none' };

    const requirements = new Set(entries.map((entry) => entry.match.value));
    if (requirements.size > 1) return { kind: 'ambiguous', entries };
    return { kind: 'match', match: entries[0]!.match, entries };
  };

  const originFor = async (
    resolved: ResolvedDefinition,
  ): Promise<OriginVerdict> => {
    if (options.originVerifier === undefined) {
      return { kind: 'unverifiable', reason: 'execution-time origin verifier is not configured' };
    }
    try {
      return await options.originVerifier({ bundleDigest: resolved.bundleDigest, objectPath: resolved.objectPath });
    } catch (error) {
      return { kind: 'unverifiable', reason: errorText(error) };
    }
  };

  const originPolicyWarning = (
    order: OrderPacket,
    detail: string,
  ): void => {
    warn(`workflow definition '${order.defDigest}' was not admitted by origin policy; originPolicy=warn allows execution: ${detail}`);
  };

  const checkOrigin = async (
    order: OrderPacket,
    resolved: ResolvedDefinition,
  ): Promise<InstructionRefusal | undefined> => {
    const rules = readOriginRules();
    const verdict = await originFor(resolved);
    if (verdict.kind === 'invalid') {
      return refusal('origin-policy', order, `invalid origin evidence: ${verdict.reason}`);
    }
    if (Object.keys(rules).length === 0) return undefined;

    let resolution: OriginRuleResolution;
    try {
      resolution = recoverOriginRule(resolved.bundleDigest, rules);
    } catch (error) {
      return refusal('origin-policy', order, `could not recover the definition namespace from workflow-store indexes: ${errorText(error)}`);
    }

    const selectedPolicy = readOriginPolicy();
    if (resolution.kind === 'none') return undefined;
    if (resolution.kind === 'unknown') {
      const detail = 'the definition digest is not indexed under any namespace, so its origin rule cannot be determined';
      if (selectedPolicy === 'enforce') return refusal('origin-policy', order, detail);
      if (selectedPolicy === 'warn') originPolicyWarning(order, detail);
      return undefined;
    }
    if (resolution.kind === 'ambiguous') {
      const detail = resolution.entries
        .map((entry) => `${entry.namespace}=${entry.match.key} (${entry.match.value})`)
        .join(', ');
      const message = `the definition digest is indexed under namespaces with different origin rules: ${detail}`;
      if (selectedPolicy === 'enforce') return refusal('origin-policy', order, message);
      if (selectedPolicy === 'warn') originPolicyWarning(order, message);
      return undefined;
    }

    const evaluation = evaluateOriginRule(resolution.match.value, verdict);
    if (evaluation.ok) return undefined;
    const detail = `${evaluation.kind} — ${evaluation.detail}; rule ${resolution.match.key} requires ${resolution.match.value}`;
    if (selectedPolicy === 'enforce') return refusal('origin-policy', order, detail);
    if (selectedPolicy === 'warn') originPolicyWarning(order, detail);
    return undefined;
  };

  const hasConsumedData = (order: OrderPacket): boolean =>
    Object.keys(order.consumes).length > 0;

  /**
   * A command child receives neither `owes[].reasons` nor `owes[].proof`.
   * Keep the launch gate scoped to dynamic values that can influence the child;
   * the claim-time output version is separate lifecycle metadata retained by the
   * exec holder for receipt signing. Agent holders still verify the complete
   * order because their rendered prompt includes the feedback thread.
   */
  const commandConsumedOrder = (order: OrderPacket): OrderPacket => ({
    ...order,
    owes: order.owes.map((owed) => ({
      path: owed.path,
      ...(owed.version !== undefined ? { version: owed.version } : {}),
      judgmentRejects: owed.judgmentRejects,
      schemaRejects: owed.schemaRejects,
      reasons: [],
    })),
  });

  /**
   * Calls boundary. For every consumed path the VERIFIED definition produces
   * through a `calls:` step, read the facts a relayed child record is checked
   * against — the pinned child definition digest and the child's outcome stem
   * — from the same verified store closure the definition came from. Nothing
   * here consults hub-supplied step text. A source without a dependency
   * closure yields no context, and the verifier then treats any relay as
   * unverifiable rather than guessing.
   */
  const verifiedCallsProducers = async (
    order: OrderPacket,
    resolved: ResolvedDefinition,
    requireClosure = false,
  ): Promise<{ ok: true; producers: Record<string, VerifiedCallsProducer>; receipts: VerifiedInvocationReceipt[] } | InstructionRefusal> => {
    const receipts: VerifiedInvocationReceipt[] = [];
    const producers: Record<string, VerifiedCallsProducer> = {};
    for (const path of Object.keys(order.consumes)) {
      const callsStep = resolved.definition.steps.find(
        (step) => (step.calls !== undefined || step.callsInterface !== undefined) && step.produces.some((produce) => produce.stem === path),
      );
      if (callsStep?.callsInterface?.selection === 'invocation') {
        if (!options.invocationBindingSource) return refusal('unverified-consumed', order, 'dynamic relay requires a trusted InvocationBindingSource');
        const version = order.consumedFingerprint?.[path];
        if (version === undefined) return refusal('unverified-consumed', order, 'dynamic relay requires the parent artifact version');
        const key = { parentWorkflow: order.workflow, parentDefRef: { bundleDigest: resolved.bundleDigest, workflowName: resolved.definition.name },
          callPath: path, parentArtifactVersion: version };
        let trusted: VerifiedInvocationReceipt | undefined;
        try { trusted = await options.invocationBindingSource.read(key); }
        catch (error) { return refusal('unverified-consumed', order, `trusted invocation read failed: ${errorText(error)}`); }
        if (!trusted || valueDigestHex(trusted.receipt) !== trusted.receiptDigest
          || valueDigestHex(trusted.receipt.parentDefRef) !== valueDigestHex(key.parentDefRef)
          || trusted.receipt.callPath !== path || trusted.receipt.parentArtifactVersion !== version) {
          return refusal('unverified-consumed', order, 'trusted invocation receipt is missing or moved');
        }
        receipts.push(trusted);
        producers[path] = { step: callsStep.name, target: trusted.receipt.childDefRef.workflowName,
          childDefDigest: trusted.receipt.childDefRef.bundleDigest, childWorkflow: trusted.receipt.childWorkflow,
          childOutcome: trusted.receipt.childOutcome, childVersion: trusted.receipt.childOutcomeVersion };
        continue;
      }
      if (callsStep?.calls === undefined) continue;
      const relayed = order.consumesProofRelay?.[path] !== undefined;
      const child = source.getVerifiedCallsChild?.(order.defDigest, order.step, callsStep.name);
      if (child === undefined) {
	if (!relayed && !requireClosure) continue;
        return refusal(
          'integrity',
          order,
          `the verified definition produces artifact '${path}' through calls: step '${callsStep.name}' (${callsStep.calls}), but its child definition could not be resolved from the verified store closure`,
        );
      }
      const childOutcome = child.definition.outputs?.[0];
      if (childOutcome === undefined) {
	if (!relayed && !requireClosure) continue;
        return refusal(
          'integrity',
          order,
          `the verified definition produces artifact '${path}' through calls: step '${callsStep.name}' (${callsStep.calls}), but the verified child definition '${child.definition.name}' declares no outcome`,
        );
      }
      producers[path] = { step: callsStep.name, target: callsStep.calls, childDefDigest: child.bundleDigest, childOutcome };
    }
    return { ok: true, producers, receipts };
  };

  const gateConsumed = async (
    order: OrderPacket,
    hardRule: boolean,
    resolved: ResolvedDefinition,
  ): Promise<InstructionRefusal | { ok: true; receipts: VerifiedInvocationReceipt[] }> => {
    if (!hasConsumedData(order)) return { ok: true, receipts: [] };
    if (options.consumedVerifier === undefined) {
      return refusal(
        'unverified-consumed',
        order,
        'consume-side verifier is not configured; dynamic values cannot be admitted to a command worker',
      );
    }
    const callsContext = await verifiedCallsProducers(order, resolved);
    if (!callsContext.ok) return callsContext;
    try {
      const checked = await options.consumedVerifier(commandConsumedOrder(order), {
        hardRule,
        ...(callsContext.producers === undefined ? {} : { callsProducers: callsContext.producers }),
      });
      if (!checked.ok) return refusal('unverified-consumed', order, checked.reason);
      for (const warning of checked.warnings) warn(warning);
      return { ok: true, receipts: callsContext.receipts };
    } catch (error) {
      return refusal('unverified-consumed', order, `consume-side verification failed: ${errorText(error)}`);
    }
  };

  const resolveAgentStep = async (order: OrderPacket): Promise<ResolvedStep | InstructionRefusal> => {
    const resolved = await resolveVerifiedStep(order);
    if (!resolved.ok) return resolved;
    const verdict = await trustFor(order, resolved);

    if (snapshot !== undefined) {
      const hostRefusal = checkHostApproval(order, resolved, verdict, snapshot);
      if (hostRefusal !== undefined) return hostRefusal;
    } else if (verdict.kind !== 'verified') {
      // Read the policy only after the execution-time verdict is known. This
      // keeps invalid signatures fail-closed and leaves command handling below
      // independent from policy lookup.
      const selected = readPolicy();
      if (verdict.kind === 'invalid' || selected === 'enforce') return refuseUnverified(order, verdict);
      if (selected === 'warn') {
        warn(`workflow definition '${order.defDigest}' is ${verdict.kind}; defPolicy=warn allows agent execution: ${verdict.kind === 'unverifiable' ? verdict.reason : 'no publication signature'}`);
      }
    }
    const originRefusal = await checkOrigin(order, resolved);
    if (originRefusal !== undefined) return originRefusal;
    return { ok: true, step: resolved.step, inputNames: resolved.definition.inputs.map((input) => input.name),
      ...(resolved.objectPath !== undefined ? { bundleDir: resolved.objectPath } : {}) };
  };

  return {
    async resolveHostedStep(order: OrderPacket): Promise<ResolvedHostedStep | InstructionRefusal> {
      const resolved = await resolveVerifiedStep(order);
      if (!resolved.ok) return resolved;
      const verdict = await trustFor(order, resolved);
      if (snapshot !== undefined) {
        if (resolved.step.executor === 'command' && verdict.kind !== 'verified') {
          return refuseUnverified(order, verdict);
        }
        const hostRefusal = checkHostApproval(order, resolved, verdict, snapshot);
        if (hostRefusal !== undefined) return hostRefusal;
      } else if (verdict.kind !== 'verified') {
        // Command steps ALWAYS require a verified publication regardless of defPolicy.
        // Agent steps honor defPolicy (default 'warn'), while still refusing invalid signatures.
        if (resolved.step.executor === 'command' || verdict.kind === 'invalid') {
          return refuseUnverified(order, verdict);
        }
        const selected = readPolicy();
        if (selected === 'enforce') return refuseUnverified(order, verdict);
        if (selected === 'warn') {
          warn(`workflow definition '${order.defDigest}' is ${verdict.kind}; defPolicy=warn allows agent execution: ${verdict.kind === 'unverifiable' ? verdict.reason : 'no publication signature'}`);
        }
      }
      const originRefusal = await checkOrigin(order, resolved);
      if (originRefusal !== undefined) return originRefusal;
      const calls = await verifiedCallsProducers(order, resolved, true);
      if (!calls.ok) return calls;
      return {
	  ok: true,
	  step: resolved.step,
	  inputNames: resolved.definition.inputs.map((input) => input.name),
	  declaredInputs: resolved.definition.inputs,
	  allowedModifiers: resolved.definition.modifiers ?? [],
	  callsProducers: calls.producers ?? {},
	  ...(resolved.objectPath !== undefined ? { bundleDir: resolved.objectPath } : {}),
      };
    },
    async resolveCommand(order: OrderPacket): Promise<ResolvedCommand | InstructionRefusal> {
      const resolved = await resolveVerifiedStep(order);
      if (!resolved.ok) return resolved;
      const verdict = await trustFor(order, resolved);
      // HARD RULE: command orders never consult defPolicy before this gate.
      // An unverified definition must never reach `/bin/sh -c`, including off.
      if (verdict.kind !== 'verified') return refuseUnverified(order, verdict);
      if (snapshot !== undefined) {
        const hostRefusal = checkHostApproval(order, resolved, verdict, snapshot);
        if (hostRefusal !== undefined) return hostRefusal;
      }
      // HARD RULE: consume-side verification runs before any policy lookup,
      // including origin and artifact policy. A command worker never admits
      // absent, unverifiable, or invalid dynamic evidence under
      // artifactPolicy=off; otherwise a future command interpolation could
      // carry an unverified value into `/bin/sh -c`.
      const consumedRefusal = await gateConsumed(order, true, resolved);
      if (!consumedRefusal.ok) return consumedRefusal;

      const originRefusal = await checkOrigin(order, resolved);
      if (originRefusal !== undefined) return originRefusal;

      if (typeof resolved.step.command !== 'string' || resolved.step.command.trim() === '') {
        return refusal('missing-command', order, 'the verified step has no non-empty command text');
      }
      // Deliberately return the authored bytes exactly. Runtime substitutions
      // belong to prompts only; this string is passed to `/bin/sh -c`.
      return { ok: true, command: resolved.step.command, ...(resolved.objectPath !== undefined ? { bundleDir: resolved.objectPath } : {}),
        ...(consumedRefusal.receipts.length ? { revalidate: async () => {
          const fresh = await gateConsumed(order, true, resolved);
          if (!fresh.ok) return fresh;
          if (valueDigestHex(fresh.receipts) !== valueDigestHex(consumedRefusal.receipts)) return refusal('unverified-consumed', order, 'invocation receipt moved before launch');
          return undefined;
        } } : {}),
      };
    },

    resolveStep: resolveAgentStep,
  };
}

/** Build the production resolver from injected process environment and cwd. */
export function createDefaultStoreInstructionResolver(args: {
  cwd: string;
  env: Record<string, string | undefined>;
  verifier?: BundleIngestor;
  onMissing?: MissingObjectHandler;
  definitionVerifier?: DefinitionVerifier;
  originVerifier?: OriginVerifier;
  consumedVerifier?: ConsumedVerifier;
  invocationBindingSource?: InvocationBindingSource;
  defPolicy?: DefPolicy;
  originPolicy?: DefPolicy;
  originRules?: OriginRules;
  policyFloor?: PolicyFloor;
  warn?: (line: string) => void;
  hostPolicySnapshot?: ManagedShiftPolicySnapshot;
}): InstructionResolver {
  const snapshot = args.hostPolicySnapshot ?? readHostPolicySnapshot(args.env);
  const home = [args.env.HOME, args.env.USERPROFILE].find(
    (value) => value !== undefined && value.trim() !== '',
  );
  if (home === undefined) {
    throw new Error('cannot locate the global workflow store: set HOME or USERPROFILE');
  }
  const projectRoot = join(args.cwd, 'workflows');
  const globalRoot = globalStoreRoot(home);
  const verifier = args.verifier ?? createBundleIngestor();
  const source = createStoreInstructionSource({
    projectRoot,
    globalRoot,
    verifier,
    ...(args.onMissing !== undefined ? { onMissing: args.onMissing } : {}),
  });
  const defaultDefVerifier = snapshot !== undefined
    ? createExecutionDefinitionVerifier({
        env: args.env,
        policy: 'enforce',
        // Under defApprovalMode === 'pinned', approval is governed solely by
        // pinnedDigests + steps (plus bundle digest & sidecar structure integrity).
        // Passing '' still fails closed on malformed JSON/DSSE sidecars without
        // falsely rejecting validly pinned bundles signed by a key outside
        // snapshot.approvedSigners (which may still be configured for auto-fetch).
        allowedSignersText:
          snapshot.policy.defApprovalMode === 'pinned'
            ? ''
            : (snapshot.allowedSignersText ?? ''),
        ...(snapshot.policy.defApprovalMode === 'signers' || snapshot.policy.defApprovalMode === 'signers+pinned'
          ? { approvedSignerKeyIds: snapshot.approvedSignerKeyIds }
          : {}),
      })
    : createExecutionDefinitionVerifier({ env: args.env });
  const defaultOriginVerifier = snapshot !== undefined
    ? createExecutionOriginVerifier({
        env: args.env,
        allowedSignersText: snapshot.allowedSignersText ?? '',
        approvedSignerKeyIds: snapshot.approvedSignerKeyIds,
      })
    : createExecutionOriginVerifier({ env: args.env });
  return createStoreInstructionResolver({
    projectRoot,
    globalRoot,
    verifier,
    source,
    ...(args.onMissing !== undefined ? { onMissing: args.onMissing } : {}),
    definitionVerifier: args.definitionVerifier ?? defaultDefVerifier,
    originVerifier: args.originVerifier ?? defaultOriginVerifier,
    ...(args.consumedVerifier !== undefined ? { consumedVerifier: args.consumedVerifier } : {}),
    ...(args.invocationBindingSource !== undefined ? { invocationBindingSource: args.invocationBindingSource } : {}),
    ...(args.defPolicy !== undefined ? { defPolicy: args.defPolicy } : {}),
    ...(args.originPolicy !== undefined ? { originPolicy: args.originPolicy } : {}),
    ...(args.originRules !== undefined ? { originRules: args.originRules } : {}),
    ...(args.policyFloor !== undefined ? { policyFloor: args.policyFloor } : {}),
    ...(args.warn !== undefined ? { warn: args.warn } : {}),
    ...(snapshot !== undefined ? { hostPolicySnapshot: snapshot } : {}),
    env: args.env,
  });
}
