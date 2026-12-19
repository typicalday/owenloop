/**
 * Shared strict scope validation and canonical normalization.
 *
 * Used across CLI flags (`--scope`), local shift socket `reconfigure`,
 * `HostPolicy.allowedScopes`, Hub `DesiredShift` validation, and sealed host
 * policy snapshots so every layer enforces the exact same contract.
 */

export const MAX_SCOPE_LENGTH = 200;

/** ASCII C0 control characters (including CR, LF, TAB, NUL), DEL, and C1 controls. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;

export type ScopeValidationResult =
  | { ok: true; value: string }
  | { ok: false; error: string };

/**
 * Validate a single scope string strictly:
 * - non-empty after trimming
 * - at most 200 characters
 * - must not start with `-` (prevents option smuggling in argv)
 * - must not contain ASCII or C1 control characters / newlines
 */
export function validateScopeValue(raw: unknown): ScopeValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'scope must be a non-empty string' };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: 'scope must not contain control characters or newlines' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'scope must be a non-empty string' };
  }
  if (trimmed.length > MAX_SCOPE_LENGTH) {
    return { ok: false, error: `scope must be at most ${MAX_SCOPE_LENGTH} characters` };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: `scope ${JSON.stringify(trimmed)} must not start with '-'` };
  }
  return { ok: true, value: trimmed };
}

/** Deterministic codepoint sort (locale-independent) + deduplication + trim. */
export function normalizeScopes(scopes: readonly string[] | undefined): string[] {
  if (scopes === undefined || scopes.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of scopes) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) unique.add(trimmed);
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export type ScopeListValidationResult =
  | { ok: true; scopes: string[] }
  | { ok: false; errors: string[] };

/** Validate an array of scope strings and return them in canonical sorted, deduped order. */
export function validateScopeList(raw: unknown, label: string): ScopeListValidationResult {
  if (!Array.isArray(raw)) {
    return { ok: false, errors: [`${label} must be an array of scope names`] };
  }
  const errors: string[] = [];
  const valid: string[] = [];
  for (const [idx, entry] of raw.entries()) {
    const checked = validateScopeValue(entry);
    if (!checked.ok) {
      errors.push(`${label}[${idx}]: ${checked.error}`);
    } else {
      valid.push(checked.value);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, scopes: normalizeScopes(valid) };
}

/**
 * True when transitioning from `previous` scopes to `next` scopes widens or
 * clears a scoped shift's scope boundary (i.e. `previous` was non-empty and
 * `next` is empty or introduces any scope absent from `previous`).
 */
export function scopesWidenedOrCleared(
  previous: readonly string[] | undefined,
  next: readonly string[] | undefined,
): boolean {
  const prev = normalizeScopes(previous);
  if (prev.length === 0) return false;
  const nextNorm = normalizeScopes(next);
  if (nextNorm.length === 0) return true;
  const prevSet = new Set(prev);
  return nextNorm.some((scope) => !prevSet.has(scope));
}
