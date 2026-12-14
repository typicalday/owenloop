/** Local-definition gate for Service v2 witnesses. Declared inputs are
 * trusted Service observations at the claim version; producer artifacts keep
 * the unchanged hard signature/chain verifier. */
import { valueDigestHex } from '../../../../src/crypto/canonical.ts';
import { parseWorkdirFrom } from '../../../../src/paths.ts';
import type { InputDef, StepDef } from '../../../../src/types.ts';

import type { ConsumedVerifier, VerifiedCallsProducer } from '../consumed-verifier.ts';
import type { OrderPacket } from '../hub/types.ts';
import { outputFor, validConsumedStructureV2 } from '../order-definition-binding.ts';
import type { TrustedReferenceV2 } from './trusted-reference-v2.ts';

export type TrustedBinding = { ok: true; order: OrderPacket; witnessDigest: string } |
  { ok: false; reason: string };

const refuse = (reason: string): TrustedBinding => ({ ok: false, reason });
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (a: unknown, b: unknown): boolean => {
  try { return valueDigestHex(a) === valueDigestHex(b); }
  catch { return false; }
};

function dotted(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split('.')) {
    if (!record(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function proofMap(raw: unknown, allowed: Set<string>): Record<string, string> | undefined {
  if (raw === undefined) return {};
  if (typeof raw !== 'string') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; }
  catch { return undefined; }
  if (!record(parsed)) return undefined;
  for (const [path, proof] of Object.entries(parsed)) {
    if (!allowed.has(path) || typeof proof !== 'string' || !proof) return undefined;
  }
  return parsed as Record<string, string>;
}

const MAX_REFUSAL_DETAIL_CHARS = 240;

function stripAnsiEscapes(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code !== 0x1b) {
      out += raw[i]!;
      continue;
    }
    const next = raw.charCodeAt(i + 1);
    if (next === 0x5b) {
      // CSI sequence: ESC [ ... final byte 0x40-0x7e
      i += 2;
      while (i < raw.length && (raw.charCodeAt(i) < 0x40 || raw.charCodeAt(i) > 0x7e)) {
        i += 1;
      }
    } else if (next === 0x5d) {
      // OSC sequence: ESC ] ... BEL (0x07) or ST (ESC \)
      i += 2;
      while (i < raw.length) {
        if (raw.charCodeAt(i) === 0x07) break;
        if (raw.charCodeAt(i) === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
          i += 1;
          break;
        }
        i += 1;
      }
    } else if (!Number.isNaN(next) && next >= 0x40 && next <= 0x5f) {
      i += 1;
    }
  }
  return out;
}

/**
 * Sanitize untrusted hub/producer refusal details before writing to stderr:
 * strip ANSI/CSI escape sequences, escape CR/LF and C0/C1 control characters,
 * and cap total length so untrusted text cannot forge terminal lines or inject
 * escape codes.
 */
export function sanitizeRefusalDetail(raw: string): string {
  const withoutAnsi = stripAnsiEscapes(raw);
  let cleaned = '';
  for (const ch of withoutAnsi) {
    const code = ch.codePointAt(0)!;
    if (ch === '\r') cleaned += '\\r';
    else if (ch === '\n') cleaned += '\\n';
    else if (ch === '\t') cleaned += ' ';
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      cleaned += `\\x${code.toString(16).padStart(2, '0')}`;
    } else {
      cleaned += ch;
    }
    if (cleaned.length >= MAX_REFUSAL_DETAIL_CHARS) {
      cleaned = `${cleaned.slice(0, MAX_REFUSAL_DETAIL_CHARS)}…`;
      break;
    }
  }
  return cleaned;
}

/** Called only after the pinned local publication and step were verified. */
export async function bindTrustedReferenceV2(args: {
  response: TrustedReferenceV2;
  expected: { workflow: string; run: string; defDigest: string; step: string; key: string };
  step: StepDef;
  declaredInputs: readonly InputDef[];
  consumedVerifier: ConsumedVerifier;
  callsProducers: Readonly<Record<string, VerifiedCallsProducer>>;
  /**
   * When true (default), refuse unproven/unverifiable producer artifacts even
   * under `artifactPolicy=warn`. Always forced true for command steps.
   */
  hardRule?: boolean;
  onRefusalDetail?: (detail: string) => void;
  onWarning?: (warning: string) => void;
  signal?: AbortSignal;
}): Promise<TrustedBinding> {
  const { response, expected, step } = args;
  const order = response.order;
  if (order.workflow !== expected.workflow || order.run !== expected.run || order.defDigest !== expected.defDigest
    || order.step !== expected.step || order.step !== step.name || order.key !== expected.key
    || !validConsumedStructureV2(step, order)) return refuse('order-structure-mismatch');
  const declared = new Map(args.declaredInputs.map(input => [input.name, input]));
  if (step.judges !== undefined) {
    // A judge issues a verdict on one existing producer artifact. The signed
    // definition declares no outputs of its own, but the live order owes that stem.
    const target = step.judges;
    if (!target || order.judge !== target || step.produces.length !== 0 || order.cause !== undefined
      || !step.consumes.some(consume => consume.mode === 'plain' && consume.stem === target)
      || declared.has(target) || !Object.hasOwn(order.consumes, target)
      || order.outputs.length !== 1 || order.outputs[0] !== target
      || order.owes.length !== 1 || order.owes[0]?.path !== target) return refuse('output-structure-mismatch');
  } else if (order.judge !== undefined || order.outputs.length !== order.owes.length
    || new Set(order.outputs).size !== order.outputs.length
    || new Set(order.owes.map(owed => owed.path)).size !== order.owes.length
    || order.owes.some(owed => !order.outputs.includes(owed.path) || outputFor(step, order, owed.path) === undefined)) {
    return refuse('output-structure-mismatch');
  }
  const witnesses = new Map(response.inputs.map(input => [input.path, input]));
  if (witnesses.size !== order.inputs.length || Object.keys(order.consumedFingerprint ?? {}).length !== order.inputs.length) {
    return refuse('witness-set-mismatch');
  }
  const producerPaths = new Set<string>();
  for (const path of order.inputs) {
    const witness = witnesses.get(path);
    const input = declared.get(path);
    if (!witness || witness.version !== order.consumedFingerprint?.[path]) return refuse('witness-version-mismatch');
    const present = Object.hasOwn(order.consumes, path);
    if (witness.present !== present || (present && !equal(order.consumes[path], witness.value))) {
      return refuse('witness-value-mismatch');
    }
    if (!present && (!input || input.seedOwed !== false)) return refuse('unwitnessed-absence');
    if (!input) producerPaths.add(path);
  }
  if (Object.keys(order.consumes).some(path => !witnesses.has(path))) return refuse('extra-consumed-path');
  const proofs = proofMap(order.consumesProof, producerPaths);
  if (!proofs) return refuse('producer-proof-map-mismatch');
  if (order.consumesProofRelay !== undefined && (!record(order.consumesProofRelay)
    || Object.keys(order.consumesProofRelay).some(path => !producerPaths.has(path)))) {
    return refuse('producer-relay-map-mismatch');
  }

  if (step.workdirFrom === undefined) {
    if (response.workdirInput !== undefined || order.workdir !== step.workdir) return refuse('workdir-mismatch');
  } else {
    const source = parseWorkdirFrom(step.workdirFrom, step.consumes, args.declaredInputs.map(input => input.name));
    if (!source || source.mode !== 'plain') return refuse('workdir-source-mismatch');
    let value: unknown;
    if (source.source === 'consume') {
      if (response.workdirInput !== undefined) return refuse('extra-workdir-witness');
      value = witnesses.get(source.stem)?.value;
      if (!witnesses.get(source.stem)?.present) return refuse('workdir-source-absent');
    } else {
      if (!response.workdirInput || response.workdirInput.stem !== source.stem
	|| order.inputs.includes(source.stem) || !Number.isSafeInteger(response.workdirInput.version)
	|| response.workdirInput.version < 1) return refuse('workdir-witness-mismatch');
      value = response.workdirInput.value;
    }
    const cwd = dotted(value, source.path);
    if (typeof cwd !== 'string' || !cwd.trim() || order.workdir !== cwd) return refuse('workdir-value-mismatch');
  }

  const verifiedOrder: OrderPacket = { ...order,
    consumes: Object.fromEntries(Object.entries(order.consumes).filter(([path]) => producerPaths.has(path))),
    consumedFingerprint: Object.fromEntries(Object.entries(order.consumedFingerprint ?? {})
      .filter(([path]) => producerPaths.has(path))),
    consumesProof: JSON.stringify(proofs),
    consumesProofRelay: order.consumesProofRelay,
    // Strip owes[].reasons ONLY for consumedVerifier (which checks producer
    // submission.v1 proofs); return the intact order.owes below.
    owes: order.owes.map(owed => ({ ...owed, reasons: [], judgmentRejects: 0, schemaRejects: 0 })),
  };
  const hardRule = step.executor === 'command' ? true : (args.hardRule ?? true);
  let verdict: Awaited<ReturnType<ConsumedVerifier>>;
  try { verdict = await args.consumedVerifier(verifiedOrder, { hardRule, callsProducers: args.callsProducers }); }
  catch { return refuse('producer-verifier-unavailable'); }
  if (!verdict.ok) {
    if (!args.signal?.aborted && args.onRefusalDetail !== undefined) {
      try {
        args.onRefusalDetail(sanitizeRefusalDetail(verdict.reason));
      } catch {
        // Diagnostic logging must never mask or alter refusal semantics.
      }
    }
    return refuse('producer-proof-refused');
  }
  if (!args.signal?.aborted && args.onWarning !== undefined) {
    for (const warning of verdict.warnings) {
      try { args.onWarning(warning); }
      catch { /* Diagnostic logging must never mask or alter admission semantics. */ }
    }
  }
  return {
    ok: true,
    order,
    witnessDigest: valueDigestHex({ inputs: response.inputs, workdirInput: response.workdirInput ?? null }),
  };
}
