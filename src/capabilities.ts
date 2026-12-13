/**
 * Routing capabilities: composition at offer time, and the claim-side match.
 *
 * Four vocabularies meet here and must not be confused:
 *
 *   - **Authored capability** — what a def writes on a step (`wise`). Never
 *     contains the separator; the parser rejects one that does.
 *   - **Org capability** — the name this org actually routes on, which for a
 *     def installed from elsewhere may be a scoped form of the authored name.
 *     Substituted for the authored one BEFORE composition, and only when the
 *     caller supplies a mapping; absent a mapping the two are the same string.
 *   - **Modifier** — the ONE plain name a run carries (`deep`). Optional. The
 *     engine attaches no meaning, no order and no arithmetic to it.
 *   - **Compound capability** — `<org>:<modifier>` (`wise:deep`), composed by
 *     the engine when it builds an order. Only the engine composes it.
 *
 * Nothing here reads the store, the def or the clock. Mapping is a pure
 * function of (authored capabilities, mappings); composition is a pure function
 * of (capabilities, modifier); matching is a pure function of (offered
 * capabilities, caller capabilities, per-capability match mode).
 */

/**
 * The character the engine reserves as the capability/modifier separator.
 *
 * A def author never writes it. `wise:deep` is a value the ENGINE composes at
 * offer time from an authored capability plus the run's modifier, and a crew
 * binding is matched against that composed form. If an author could also write
 * a literal `wise:deep` capability, two different things — an authored name and
 * a composed compound — would be indistinguishable downstream, and the name
 * part of a compound would stop being recoverable by splitting on the first
 * colon. So the position is reserved, and reserving it is enforced in the def
 * parser (`assertAuthoredCapability`).
 */
export const MODIFIER_SEPARATOR = ':';

/** Wildcard token for operator-side capability pattern matching (never regex). */
export const CAPABILITY_WILDCARD = '*';

/** Pattern kind for an operator-side capability pattern. */
export type CapabilityPatternKind = 'exact' | 'prefix' | 'wildcard';

/** Parsed, validated operator-side capability pattern. */
export interface ParsedCapabilityPattern {
  /** The exact input string (`*`, `build:*`, `bundle.*`, or `build:deep`). */
  raw: string;
  kind: CapabilityPatternKind;
  /** Literal capability for `exact`, prefix before trailing `*` for `prefix`, or `''` for `wildcard`. */
  prefix: string;
}

/** Thrown when an operator-side capability pattern is malformed. */
export class CapabilityPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CapabilityPatternError';
  }
}

const DISALLOWED_PATTERN_META = /[?[\](){}|^$+\\]/;

/**
 * Parse and validate an operator-side capability pattern (NOT regex).
 *
 * Accepts:
 *  - exact capability (`build`, `build:deep`, `pstack.plan:standard`)
 *  - single trailing-`*` prefix (`build:*`, `pstack.*`, `pstack.plan:*`)
 *  - catch-all wildcard (`*`)
 *
 * Rejects empty/whitespace-only keys, leading/trailing whitespace, control
 * characters, mid-string `*`, repeated `*`, and regex/glob metacharacters.
 */
export function parseCapabilityPattern(raw: string): ParsedCapabilityPattern {
  if (raw.length === 0 || raw.trim().length === 0) {
    throw new CapabilityPatternError('capability pattern must not be empty or whitespace');
  }
  if (raw.trim() !== raw) {
    throw new CapabilityPatternError(`invalid capability pattern ${JSON.stringify(raw)}: leading or trailing whitespace is not allowed`);
  }
  if (/\p{Cc}/u.test(raw)) {
    throw new CapabilityPatternError(`invalid capability pattern ${JSON.stringify(raw)}: control characters are not allowed`);
  }
  if (DISALLOWED_PATTERN_META.test(raw)) {
    throw new CapabilityPatternError(`invalid capability pattern ${JSON.stringify(raw)}: regex and glob metacharacters are not supported; only a single trailing '*' is allowed`);
  }
  if (raw === CAPABILITY_WILDCARD) {
    return { raw, kind: 'wildcard', prefix: '' };
  }
  if (raw.includes(CAPABILITY_WILDCARD)) {
    if (!raw.endsWith(CAPABILITY_WILDCARD)) {
      throw new CapabilityPatternError(`invalid capability pattern ${JSON.stringify(raw)}: '*' is only allowed at the end`);
    }
    const prefix = raw.slice(0, -1);
    if (prefix.includes(CAPABILITY_WILDCARD)) {
      throw new CapabilityPatternError(`invalid capability pattern ${JSON.stringify(raw)}: repeated '*' is not supported`);
    }
    return { raw, kind: 'prefix', prefix };
  }
  return { raw, kind: 'exact', prefix: raw };
}

/** True when `raw` is a valid operator-side capability pattern (`exact`, trailing-`*` `prefix`, or `*`). */
export function isValidCapabilityPattern(raw: string): boolean {
  try {
    parseCapabilityPattern(raw);
    return true;
  } catch {
    return false;
  }
}

/** True when `raw` is a valid wildcard (`*` or trailing-`*` prefix) pattern. */
export function isWildcardCapabilityPattern(raw: string): boolean {
  try {
    return parseCapabilityPattern(raw).kind !== 'exact';
  } catch {
    return false;
  }
}

/** True when `pattern` matches concrete capability `capability`. */
export function capabilityPatternMatches(
  pattern: string | ParsedCapabilityPattern,
  capability: string,
): boolean {
  const parsed = typeof pattern === 'string' ? parseCapabilityPattern(pattern) : pattern;
  if (parsed.kind === 'wildcard') return true;
  if (parsed.kind === 'prefix') return capability.startsWith(parsed.prefix);
  return parsed.prefix === capability;
}

const PATTERN_KIND_RANK: Record<CapabilityPatternKind, number> = {
  exact: 3,
  prefix: 2,
  wildcard: 1,
};

/**
 * Deterministic specificity comparator: positive means `a` is MORE specific than `b`.
 * Precedence: `exact > longest trailing-* prefix > '*'`, with lexicographic tie-breaking.
 */
export function compareCapabilityPatternSpecificity(
  a: ParsedCapabilityPattern,
  b: ParsedCapabilityPattern,
): number {
  const rankDiff = PATTERN_KIND_RANK[a.kind] - PATTERN_KIND_RANK[b.kind];
  if (rankDiff !== 0) return rankDiff;
  if (a.kind === 'prefix' && b.kind === 'prefix') {
    const lenDiff = a.prefix.length - b.prefix.length;
    if (lenDiff !== 0) return lenDiff;
  }
  if (a.raw === b.raw) return 0;
  return a.raw < b.raw ? 1 : -1;
}

/**
 * Select the single most specific matching pattern entry for `capability`.
 * Ignores malformed pattern strings safely rather than throwing on unrelated rows.
 */
export function selectBestCapabilityPattern<T>(
  entries: readonly { pattern: string; value: T }[],
  capability: string,
): { pattern: string; kind: CapabilityPatternKind; value: T } | undefined {
  let best: { parsed: ParsedCapabilityPattern; value: T } | undefined;
  for (const entry of entries) {
    let parsed: ParsedCapabilityPattern;
    try {
      parsed = parseCapabilityPattern(entry.pattern);
    } catch {
      continue;
    }
    if (!capabilityPatternMatches(parsed, capability)) continue;
    if (best === undefined || compareCapabilityPatternSpecificity(parsed, best.parsed) > 0) {
      best = { parsed, value: entry.value };
    }
  }
  return best === undefined
    ? undefined
    : { pattern: best.parsed.raw, kind: best.parsed.kind, value: best.value };
}

/**
 * How a claim is matched against one offered capability.
 *
 * - `'exact'` — the caller must present the offered string literally. Stamped
 *   by the hub when at least one crew is bound to the exact compound
 *   (Scenario A): the binding exists, so the order belongs to the crews that
 *   opted into serving that slice, and a name-part-only crew must not take it.
 * - `'name'` — the caller matches on the name part alone, modifier ignored
 *   both sides. Stamped when no binding for the compound exists (Scenario B),
 *   and re-stamped when a wait policy degrades an Scenario-A order.
 *
 * The mode is a HUB decision — it depends on `capability_routes`, which the
 * pure engine cannot see. The engine only enforces the mode it is handed, and
 * defaults to `'name'` for any capability the caller says nothing about.
 */
export type MatchMode = 'exact' | 'name';

/** The default when a caller supplies no mode for an offered capability. */
export const DEFAULT_MATCH_MODE: MatchMode = 'name';

/**
 * The name part of a capability: everything before the FIRST separator.
 *
 * Split on the first, not the last: an authored name can never contain the
 * separator, so the first occurrence is always the one the engine composed at.
 * A bare capability is its own name part.
 */
export function capabilityName(capability: string): string {
  const i = capability.indexOf(MODIFIER_SEPARATOR);
  return i === -1 ? capability : capability.slice(0, i);
}

/**
 * Compose a step's authored capabilities against a run's modifier.
 *
 * No modifier (an unmodified run) returns the authored list unchanged — the
 * order is offered on bare capabilities, exactly as before modifiers existed.
 * An empty authored list stays empty: a capability-silent step has nothing to
 * compose onto, and inventing a lone `:deep` would be meaningless.
 */
export function composeCapabilities(
  authored: readonly string[] | undefined,
  modifier: string | undefined,
): string[] {
  if (authored === undefined || authored.length === 0) return [];
  if (modifier === undefined) return [...authored];
  return authored.map((c) => `${c}${MODIFIER_SEPARATOR}${modifier}`);
}

/**
 * A per-run substitution from an AUTHORED capability to the capability string
 * this org actually routes on, applied BEFORE composition.
 *
 * `{ coding: 'repo-a-flow.coding' }` means: wherever a step of this run
 * authored `coding`, offer the org's `repo-a-flow.coding` instead — so under
 * modifier `deep` the offer composes to `repo-a-flow.coding:deep`, never
 * `coding:deep`. Two vocabularies meet in one entry: the KEY is the authored
 * name a def wrote, the VALUE is the name the org's crews are bound to.
 *
 * The reason it exists: a def that entered the org from a third party must be
 * scoped by default, because two unrelated defs may both author `coding` and
 * nothing should make them share crews by accident. Scoping is expressed as a
 * mapping rather than a def edit so the def content stays byte-exact with its
 * source and re-installs cleanly.
 *
 * The engine ENFORCES a mapping, it never CHOOSES one — same doctrine as
 * `matchModes` and `capabilityRewrites`, and for the same reason: choosing
 * means reading an install-scoped routing table the pure engine has never seen.
 * The caller that owns that table hands the map down per tick.
 *
 * DISTINCT FROM `CapabilityRewrites`, which must not be reused for this. A
 * mapping is applied BEFORE composition and is keyed by the AUTHORED name, so
 * one entry covers every modifier including escalation targets and the
 * no-modifier case. A rewrite is applied AFTER composition and is keyed by the
 * COMPOSED string, so the same intent would need one entry per
 * (capability x modifier) pair, and would collide with the reroute decisions
 * that already own that key space. Both may apply within a single tick, in
 * that order: authored → mapped → composed → rewritten → offered.
 *
 * SINGLE HOP, BY CONTRACT, exactly as for a rewrite: a mapped value is never
 * itself looked up in the map, and is never inspected or validated. The caller
 * resolves any chain and validates any target before calling.
 */
export type CapabilityMappings = Readonly<Record<string, string>>;

/**
 * A reroute decision the caller has already made, keyed by the composed
 * capability the engine would otherwise offer.
 *
 * `{ 'build:express': 'build:standard' }` means: when this offer composes to
 * `build:express`, offer `build:standard` instead. The engine attaches no
 * meaning to either side and performs no lookup — it substitutes the string it
 * is handed, exactly like `matchModes`, and for the same reason: deciding a
 * reroute requires reading `capability_routes`, which the pure engine has never
 * seen.
 *
 * SINGLE HOP, BY CONTRACT. A rewrite target is never itself looked up in the
 * map. A caller with a multi-step rule chain resolves the whole chain and hands
 * the engine the final answer, so a cycle is impossible here rather than merely
 * bounded.
 */
export type CapabilityRewrites = Readonly<Record<string, string>>;

/**
 * Crews matched per SERVED capability, supplied by the caller that owns the
 * routing table. Keys are post-reroute capability strings; values are crew
 * names in match order. Hub → worker; unrelated to `serve_crews`.
 */
export type CrewStamps = Readonly<Record<string, readonly string[]>>;

/**
 * Substitute a caller's capability mappings into a step's AUTHORED list, before
 * that list is composed with the run's modifier. See `CapabilityMappings` for
 * what a mapping is and why it is not a rewrite.
 *
 * An authored list no entry applies to is returned BY REFERENCE — the identical
 * array, not a copy — and `undefined` and `[]` fall straight through. That is
 * what makes an absent or empty map exact identity rather than merely
 * equivalent: with `{}` the composition downstream receives byte-for-byte what
 * it received before this pass existed, so no caller can observe the pass at
 * all. It also preserves multiplicity, which matters: a step may author
 * `capabilities: ['a', 'a']` (the parser validates each entry but never rejects
 * a duplicate) and an untouched offer must still stamp both.
 *
 * Duplicates ARE removed once an entry actually fires, mirroring
 * `applyCapabilityRewrites`: two authored names may map onto one org name, and
 * an offer listing it twice would read as a mistake. Dedup is a consequence of
 * mapping, never a tidy-up applied on the way past.
 *
 * Lookup is by OWN property. Keys here are arbitrary authored words, so a step
 * authoring `constructor` or `toString` must resolve to "no entry" rather than
 * to an inherited `Object.prototype` member.
 */
export function applyCapabilityMappings(
  authored: readonly string[] | undefined,
  mappings: CapabilityMappings,
): readonly string[] | undefined {
  if (authored === undefined || authored.length === 0) return authored;
  let changed = false;
  const out: string[] = [];
  for (const c of authored) {
    const target = Object.prototype.hasOwnProperty.call(mappings, c) ? mappings[c] : undefined;
    const next = target ?? c;
    if (target !== undefined && target !== c) changed = true;
    if (!out.includes(next)) out.push(next);
  }
  return changed ? out : authored;
}

/**
 * Substitute a caller's reroute decisions into a composed offer.
 *
 * Returns the offer to use plus — only when something actually changed — the
 * list it replaced. The two are kept as SEPARATE fields rather than folded into
 * one, because a rerouted order has two different true answers to "which
 * capability is this?": the one being served (`offered`, which is what a shift
 * resolves its model against) and the one that was asked for (`reroutedFrom`,
 * which is what an operator wrote in the def). Collapsing them would make an
 * order's routing history unrecoverable.
 *
 * Duplicates are removed FROM A REWRITTEN OFFER: two authored capabilities may
 * reroute onto the same target, and an offer listing it twice would
 * double-count in nothing but would read as a mistake.
 *
 * An offer no rule touched is returned VERBATIM, duplicates included. A step
 * may author `capabilities: ['a', 'a']` — `defs.ts` validates each entry but
 * never checks for duplicates — and `composeCapabilities` preserves that
 * multiplicity, so deduplicating an untouched offer would change the stamped
 * `order.capabilities` for a caller that supplied no rewrites at all. Dedup is
 * a consequence of rerouting, not a tidy-up applied on the way past: with no
 * applicable rule, this function returns byte-for-byte what it was handed.
 */
export function applyCapabilityRewrites(
  offered: readonly string[],
  rewrites: CapabilityRewrites,
): { offered: string[]; reroutedFrom?: string[] } {
  if (offered.length === 0) return { offered: [] };
  let changed = false;
  const out: string[] = [];
  for (const c of offered) {
    const target = Object.prototype.hasOwnProperty.call(rewrites, c) ? rewrites[c] : undefined;
    const next = target ?? c;
    if (target !== undefined && target !== c) changed = true;
    if (!out.includes(next)) out.push(next);
  }
  return changed ? { offered: out, reroutedFrom: [...offered] } : { offered: [...offered] };
}

/** True when one caller capability (or operator wildcard pattern) satisfies one offered capability under `mode`. */
function matchesOne(offered: string, caller: string, mode: MatchMode): boolean {
  if (caller.includes(CAPABILITY_WILDCARD)) {
    let parsed: ParsedCapabilityPattern;
    try {
      parsed = parseCapabilityPattern(caller);
    } catch {
      return false;
    }
    if (mode === 'exact') return capabilityPatternMatches(parsed, offered);
    return capabilityPatternMatches(parsed, offered) || capabilityPatternMatches(parsed, capabilityName(offered));
  }
  return mode === 'exact' ? caller === offered : capabilityName(caller) === capabilityName(offered);
}

/**
 * The claim-side match: may a caller presenting `caller` claim a step offered
 * on `offered`?
 *
 * `caller` distinguishes two states that must not be collapsed:
 *
 *   - `undefined` — **no filter presented**. The caller is not claiming as a
 *     crew at all (a local operator running `owenloop tick`, a test driver).
 *     Everything matches, exactly as before capabilities existed.
 *   - `[]` — **a caller that serves nothing**. A crew presenting an empty
 *     capability list. This matches only capability-silent steps (case 2).
 *
 * Four cases, kept explicit because they are genuinely different rules:
 *
 *   1. **No filter presented** — always matches. See above.
 *   2. **Capability-silent step** (`offered` empty) — claimable by anyone,
 *      including a caller presenting an empty list. Unchanged behavior: a def
 *      that authors no capabilities expresses no routing preference.
 *   3. **Empty caller list, capabilities offered** — NO match. This is the A2
 *      caller-side change: today an empty list bypasses the filter and can
 *      claim every step, including compounds its shift cannot resolve, costing
 *      a claim/release cycle per order and able to hot-loop. Such a caller now
 *      matches only case 2.
 *   4. **Both non-empty** — match when SOME offered capability is satisfied by
 *      SOME caller capability under that offered capability's own mode. The
 *      mode is looked up per offered capability, so an order carrying two
 *      compounds with different bindings is judged correctly on each.
 */
export function claimMatches(
  offered: readonly string[],
  caller: readonly string[] | undefined,
  modes: Readonly<Record<string, MatchMode>> = {},
): boolean {
  if (caller === undefined) return true;
  if (offered.length === 0) return true;
  if (caller.length === 0) return false;
  return offered.some((o) => {
    const mode = modes[o] ?? DEFAULT_MATCH_MODE;
    return caller.some((c) => matchesOne(o, c, mode));
  });
}

import type { ResolveStepCapabilitiesInput, ResolvedStepContext } from './types.ts';

/** Resolve one exact firing synchronously. Caller policy never runs here.
 * Own explicit entries (including identity mappings) precede exact inference;
 * legacy entries are only a fallback. Copy/freeze the result before sharing it
 * between eligibility and the order writer. */
export function resolveStepCapabilities(input: ResolveStepCapabilitiesInput): ResolvedStepContext {
  const mappings: Record<string, string> = Object.create(null);
  const own = (map: CapabilityMappings | undefined, key: string): string | undefined =>
    map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
  for (const authored of input.authored ?? []) {
    const explicit = own(input.explicitMappings, authored);
    const matches = explicit === undefined ? (input.scopedMappings ?? []).filter(m =>
      m.DefRef.bundleDigest === input.DefRef.bundleDigest && m.DefRef.workflowName === input.DefRef.workflowName
      && m.step === input.step && m.authored === authored && m.meaningDigest === input.meaningDigest
      && m.evidenceGeneration === input.evidenceGeneration) : [];
    if (new Set(matches.map(m => m.target)).size > 1) throw new Error('conflicting exact scoped capability mappings');
    const target = explicit ?? matches[0]?.target ?? own(input.legacyMappings, authored);
    if (target !== undefined) mappings[authored] = target;
  }
  const composed = composeCapabilities(applyCapabilityMappings(input.authored, mappings), input.modifier);
  const { offered, reroutedFrom } = applyCapabilityRewrites(composed, input.rewrites ?? {});
  const crews: string[] = [];
  const matchModes: Record<string, MatchMode> = Object.create(null);
  for (const c of offered) {
    matchModes[c] = input.matchModes && Object.prototype.hasOwnProperty.call(input.matchModes, c)
      ? input.matchModes[c]! : DEFAULT_MATCH_MODE;
    if (!input.crewStamps || !Object.prototype.hasOwnProperty.call(input.crewStamps, c)) continue;
    for (const crew of input.crewStamps[c] ?? []) if (!crews.includes(crew)) crews.push(crew);
  }
  return Object.freeze({ capabilities: Object.freeze(offered), crews: Object.freeze(crews),
    matchModes: Object.freeze(matchModes), revision: input.revision,
    ...(input.modifier === undefined ? {} : { modifier: input.modifier }),
    ...(reroutedFrom === undefined ? {} : { reroutedFrom: Object.freeze(reroutedFrom) }) });
}
