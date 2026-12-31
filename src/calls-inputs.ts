/**
 * Deterministic field projection for `calls:` and `callsInterface:` step inputs.
 *
 * Pure, zero-I/O domain module shared by definition parsing/validation, the
 * pure workflow model, the local Engine, bundle/CAS feature gating, and
 * external hosts (via `src/index.ts`).
 */

import type { Fingerprint, WorkflowDef } from './types.ts';

/** Runtime feature flag required by bundles that use `{ from, path }` calls input projections. */
export const CALLS_INPUT_PROJECTION_FEATURE = 'calls-input-projection.v1' as const;

/**
 * Explicit closed projection binding for a `calls:` or `callsInterface:` step input.
 * Always constructed in canonical key order `{ from, path }` so `JSON.stringify`
 * in `hashDef` and `defInstructionDigest` is deterministic.
 */
export interface CallsInputProjection {
  readonly from: string;
  readonly path: string;
}

/**
 * Binding for one child workflow input on a `calls:` / `callsInterface:` step.
 * Bare strings remain bare strings (never normalized to objects) so existing
 * non-projecting definitions keep byte-identical hashes.
 */
export type CallsInputBinding = string | CallsInputProjection;

export type ParseProjectionPathResult =
  | { readonly ok: true; readonly segments: string[] }
  | { readonly ok: false; readonly detail: string };

export type ResolveCallsInputFailureCode =
  | 'invalid-path'
  | 'non-object'
  | 'missing-key'
  | 'non-object-leaf';

export type ResolveCallsInputResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly code: ResolveCallsInputFailureCode; readonly detail: string };

/**
 * Typed refusal thrown when resolving a `calls:` / `callsInterface:` input
 * projection fails at runtime. Distinct from `SchemaRefusalError` so parent
 * projection failures record structural debt without consuming `schemaRejects`.
 */
export class CallsProjectionError extends Error {
  override readonly name = 'CallsProjectionError';
  readonly childInput: string;
  readonly from: string;
  readonly path: string;
  readonly detail: string;
  /**
   * B2 carry-and-compare gate fingerprint captured inside `provisionCallsChild`
   * so `recordCallsProjectionReject` discards stale refusals if the parent gate
   * concurrently advances.
   */
  gateFingerprint?: Fingerprint;

  constructor(childInput: string, from: string, path: string, detail: string) {
    const source = path.length > 0 ? `'${from}.${path}'` : `'${from}'`;
    super(`calls input '${childInput}' projection from ${source} failed: ${detail}`);
    this.childInput = childInput;
    this.from = from;
    this.path = path;
    this.detail = detail;
  }
}

const BANNED_PROJECTION_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

const ALLOWED_PROJECTION_KEYS: ReadonlySet<string> = new Set(['from', 'path']);

export function isCallsInputProjection(
  binding: CallsInputBinding,
): binding is CallsInputProjection {
  return typeof binding === 'object' && binding !== null;
}

/**
 * True only for plain objects (`Object.prototype` or `null` prototype).
 * Rejects primitives, `null`, arrays, Date, Map, Set, RegExp, and class instances.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Parse and validate a dot-separated projection path.
 * Rejects non-strings, empty strings, leading/trailing/consecutive dots,
 * whitespace-only segments, and prototype-chain segments (`__proto__`,
 * `prototype`, `constructor`).
 */
export function parseProjectionPath(path: string): ParseProjectionPathResult {
  if (typeof path !== 'string' || path.length === 0) {
    return { ok: false, detail: 'projection path must be a non-empty string' };
  }
  const segments = path.split('.');
  for (const seg of segments) {
    if (seg.length === 0) {
      return { ok: false, detail: `projection path '${path}' contains an empty segment` };
    }
    if (seg.trim().length === 0) {
      return { ok: false, detail: `projection path '${path}' contains a whitespace-only segment` };
    }
    if (BANNED_PROJECTION_SEGMENTS.has(seg)) {
      return { ok: false, detail: `projection path '${path}' contains forbidden segment '${seg}'` };
    }
  }
  return { ok: true, segments };
}

function describeBindingError(raw: unknown, context: string): string | null {
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) {
      return `${context}: parent artifact name must be a non-empty string`;
    }
    return null;
  }

  if (!isPlainObject(raw)) {
    return `${context}: must be a parent artifact name string or a closed { from, path } object`;
  }

  const keys = Object.keys(raw);
  const extraKeys = keys.filter((k) => !ALLOWED_PROJECTION_KEYS.has(k));
  if (extraKeys.length > 0) {
    return `${context}: input projection only permits keys 'from' and 'path' (unexpected: ${extraKeys.join(', ')})`;
  }

  const hasFrom = Object.hasOwn(raw, 'from') && Object.prototype.propertyIsEnumerable.call(raw, 'from');
  const hasPath = Object.hasOwn(raw, 'path') && Object.prototype.propertyIsEnumerable.call(raw, 'path');
  if (!hasFrom || typeof raw.from !== 'string' || raw.from.trim().length === 0) {
    return `${context}: input projection 'from' must be a non-empty string`;
  }
  if (!hasPath || typeof raw.path !== 'string') {
    return `${context}: input projection 'path' must be a non-empty string`;
  }

  const parsedPath = parseProjectionPath(raw.path);
  if (!parsedPath.ok) {
    return `${context}: ${parsedPath.detail}`;
  }

  return null;
}

/**
 * Parse a raw YAML/JSON `calls:` / `callsInterface:` input binding.
 * Bare strings are returned verbatim; object projections are validated strictly
 * against closed `{ from, path }` keys and returned in canonical key order.
 */
export function parseCallsInputBinding(raw: unknown, context: string): CallsInputBinding {
  const err = describeBindingError(raw, context);
  if (err !== null) {
    throw new Error(err);
  }
  if (typeof raw === 'string') {
    return raw;
  }
  const obj = raw as { from: string; path: string };
  return { from: obj.from, path: obj.path };
}

/**
 * Validate an already-constructed `CallsInputBinding` (e.g. programmatically
 * constructed `WorkflowDef` passed directly to `validateDef`).
 * Returns `null` when valid, or an error description string.
 */
export function validateCallsInputBinding(
  binding: CallsInputBinding,
  context: string,
): string | null {
  return describeBindingError(binding, context);
}

/** Extract the parent artifact stem referenced by a binding. */
export function callsInputStem(binding: CallsInputBinding): string {
  return typeof binding === 'string' ? binding : binding.from;
}

/**
 * Extract the ordered, deduplicated list of parent artifact stems gated by a
 * step's `callsInputs` map. Deduplication ensures multiple child inputs
 * projecting distinct paths from the same parent artifact do not duplicate
 * gate stems in fingerprints or firing inputs.
 */
export function callsGateStems(
  callsInputs?: Readonly<Record<string, CallsInputBinding>>,
): string[] {
  if (!callsInputs) return [];
  return [...new Set(Object.values(callsInputs).map(callsInputStem))];
}

/** True iff any step in `def` uses a `{ from, path }` projection in `callsInputs`. */
export function defUsesCallsInputProjection(def: Pick<WorkflowDef, 'steps'>): boolean {
  for (const step of def.steps) {
    if (!step.callsInputs) continue;
    for (const binding of Object.values(step.callsInputs)) {
      if (isCallsInputProjection(binding)) return true;
    }
  }
  return false;
}

/**
 * Resolve the plain-object value to provide to a child workflow input from its
 * parent artifact's value. Strictly walks own enumerable plain-object properties
 * and fails closed on missing keys, inherited/non-enumerable properties, or
 * non-plain-object intermediates and leaves.
 */
export function resolveCallsInputValue(
  binding: CallsInputBinding,
  parentValue: unknown,
): ResolveCallsInputResult {
  if (!isCallsInputProjection(binding)) {
    if (!isPlainObject(parentValue)) {
      return {
        ok: false,
        code: 'non-object',
        detail: `parent artifact '${binding}' value must be a plain object`,
      };
    }
    return { ok: true, value: parentValue };
  }

  const parsed = parseProjectionPath(binding.path);
  if (!parsed.ok) {
    return { ok: false, code: 'invalid-path', detail: parsed.detail };
  }

  if (!isPlainObject(parentValue)) {
    return {
      ok: false,
      code: 'non-object',
      detail: `parent artifact '${binding.from}' value must be a plain object`,
    };
  }

  let cur: Record<string, unknown> = parentValue;
  const { segments } = parsed;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!Object.hasOwn(cur, seg) || !Object.prototype.propertyIsEnumerable.call(cur, seg)) {
      const prefix = segments.slice(0, i + 1).join('.');
      return {
        ok: false,
        code: 'missing-key',
        detail: `missing own enumerable property '${prefix}' on parent artifact '${binding.from}'`,
      };
    }
    const next: unknown = cur[seg];
    const isLast = i === segments.length - 1;
    if (!isPlainObject(next)) {
      const prefix = segments.slice(0, i + 1).join('.');
      return {
        ok: false,
        code: isLast ? 'non-object-leaf' : 'non-object',
        detail: isLast
          ? `projected leaf '${prefix}' on parent artifact '${binding.from}' must be a plain object`
          : `intermediate segment '${prefix}' on parent artifact '${binding.from}' must be a plain object`,
      };
    }
    cur = next;
  }

  return { ok: true, value: cur };
}
