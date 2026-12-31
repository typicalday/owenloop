/**
 * The pure dataflow model — eligibility, fingerprints, and cascade decisions.
 *
 * Everything here is a pure function of (workflow definition, current artifact
 * set). No IO, no clock, no store — so the firing rule (§3), the collection
 * eligibility (§11.4), the forward cascade (§11.8), and the level-triggered
 * re-derivation (§12.3) can all be unit-tested in isolation. The engine
 * (engine.ts) is the only thing that turns these decisions into writes.
 *
 * The artifact set for one workflow instance is passed as a `Map<path, data>`.
 */

import {
  bindProduce,
  elementPath,
  isMemberOf,
  parseElement,
  sealPath,
  sealStem,
} from './paths.ts';
import { validateValue } from './schema.ts';
import { callsGateStems } from './calls-inputs.ts';
import { DEBT_STATES, isCallStep, OUTSTANDING_STATES, SETTLED_STATES } from './types.ts';
import type {
  Acceptance,
  ArtifactBiography,
  ArtifactData,
  CheckOptions,
  CheckReport,
  CheckStep,
  ConsumePattern,
  FiringTrigger,
  Fingerprint,
  GraphEdge,
  GraphNode,
  GraphNodeState,
  InvariantPredicate,
  JsonSchema,
  StepDef,
  ProducePattern,
  RejectKind,
  RunData,
  TimelineEvent,
  WorkflowDef,
  WorkflowGraph,
  WorkflowTrace,
} from './types.ts';

export type ArtifactMap = ReadonlyMap<string, ArtifactData>;

/**
 * Clock and quiescence facts needed for idle-trigger eligibility.
 * Passed as an explicit parameter — model.ts is pure (no Date, no nowMs).
 */
export interface TimeFacts {
  /** Current time (ms since epoch). */
  now: number;
  /** Timestamp of the most recent artifact state change for this workflow. */
  lastProgressMs: number;
  /** Whether any run is genuinely in flight (claimed + lease fresh). */
  inFlight: boolean;
  /** Per-step alarm_at values: step name → alarm_at in ms (if set). */
  alarms: Map<string, number>;
}

/**
 * Time facts used only when classifying a model-checker no-moves state. This
 * asks whether elapsed idle time could release a move; it deliberately does
 * not make time an input to BFS expansion or canonical state identity.
 */
const EVENTUAL_TIME_FACTS: TimeFacts = {
  now: Number.POSITIVE_INFINITY,
  lastProgressMs: 0,
  inFlight: false,
  alarms: new Map(),
};

/** A candidate run: a step bound to a particular key, with its concrete edges. */
export interface Firing {
  step: string;
  key: string; // "" for plain/reduce, the element path for a map element
  index?: number; // the bound element index, for map firings
  inputs: string[]; // concrete consumed input paths (all green) — the claim fingerprint domain
  outputs: string[]; // concrete owed/rejected output paths this firing discharges
  /** The trigger that made this firing eligible (§21). Absent means 'inputsGreen'. */
  cause?: FiringTrigger;
}

/**
 * A model-only authority action: a non-judge consumer retracts a bare
 * collection member. This is not an eligible worker run, so it must stay out
 * of `eligibleFirings()` (which is also the live scheduler).
 */
export interface MemberRetractFiring extends Firing {
  modelTransition: 'member-retract';
}

/** A structural maintenance op the engine should apply (level-triggered). */
export type CascadeOp =
  | { kind: 'reject'; path: string; reason: string; held?: true } // green→rejected, value kept; held=true for escalate
  | { kind: 'retract'; path: string; reason: string } // tombstone a map child of a retracted element
  | { kind: 'skip'; path: string; reason: string; rejectKind?: RejectKind } // cascade skip down a dead branch (§26: auto-skip of a losing group sibling sets rejectKind: 'exclusive'; default 'structural')
  | { kind: 'rearm'; path: string; reason: string } // skipped→owed when the branch revives
  | { kind: 'pin'; path: string; reason: string } // stays green, fingerprint re-pointed to current inputs
  | { kind: 'arm'; handlerStep: string; reason: string; path?: undefined }; // arm a handler step on invalidation of L

// ---- step shape classification ----------------------------------------------

export function mapConsume(step: StepDef): ConsumePattern | undefined {
  return step.consumes.find((c) => c.mode === 'map');
}
export function reduceConsume(step: StepDef): ConsumePattern | undefined {
  return step.consumes.find((c) => c.mode === 'reduce');
}
export function plainConsumes(step: StepDef): ConsumePattern[] {
  return step.consumes.filter((c) => c.mode === 'plain');
}

export type StepMode = 'plain' | 'map' | 'reduce';
export function stepMode(step: StepDef): StepMode {
  if (mapConsume(step)) return 'map';
  if (reduceConsume(step)) return 'reduce';
  return 'plain';
}

/**
 * §24: the sign-off-ledger key for a synthesized judge step — the last
 * dot-segment of its synthesized name (`${producerStep}.${stem}.judges.${judgeName}`,
 * see defs.ts `synthesizeJudgeSteps`). Shared by eligibleFirings (model.ts) and
 * the commit-path actor discrimination (engine.ts) so both sides agree on the
 * one naming convention.
 */
export function judgeNameOf(step: StepDef): string {
  const marker = '.judges.';
  const idx = step.name.lastIndexOf(marker);
  return idx === -1 ? step.name : step.name.slice(idx + marker.length);
}

/**
 * The sole lifecycle authority for native-judge activation. A scope matches
 * only the instance's stored modifier; per-offer escalation routing never
 * participates here. Unknown/non-singleton stems intentionally fail closed.
 */
export function activeJudgesForStem(
  def: WorkflowDef,
  stem: string,
  modifier?: string,
): NonNullable<ProducePattern['judges']> {
  const owners = def.steps.flatMap((step) =>
    step.produces.filter((produce) => produce.kind === 'singleton' && produce.stem === stem),
  );
  if (owners.length !== 1) return [];
  return (owners[0]!.judges ?? []).filter((judge) =>
    judge.modifiers === undefined || (modifier !== undefined && judge.modifiers.includes(modifier)),
  );
}

export function mapProduce(step: StepDef): ProducePattern | undefined {
  return step.produces.find((p) => p.kind === 'map');
}

/** All per-element outputs a map step owns for each input index. */
export function mapProduces(step: StepDef): ProducePattern[] {
  return step.produces.filter((p) => p.kind === 'map');
}
/**
 * The concrete input artifact a map element binds on for index `i`. Normally the
 * bare collection member `stem[i]`. But when the map consume carries a suffix
 * (`stem[$i].sub` — the step chains off *another* map's per-element output), the
 * gate is that suffixed per-element child `stem[i].sub`, not the bare member.
 * The bare member set still fixes the index space (cardinality, §11.1); the
 * suffix only moves where the greenness/fingerprint gate points.
 */
export function mapInputPath(mc: ConsumePattern, index: number): string {
  return elementPath(mc.stem, index, mc.suffix);
}
/**
 * The concrete input artifact a reduce fan-in gates on for member index `i`.
 * Normally the bare collection member `stem[i]`. But when the reduce consume
 * carries a suffix (`stem[*].child` — fan-in over a map step's per-element
 * output), the gate is that suffixed per-element child `stem[i].child`, not
 * the bare member. Mirrors mapInputPath's suffix-chaining trick one level up.
 */
export function reduceInputPath(rc: ConsumePattern, index: number): string {
  return elementPath(rc.stem, index, rc.suffix);
}
/** The collection stem a step produces (`gather.source` for `gather.source[]`), if any. */
export function collectionStem(step: StepDef): string | undefined {
  return step.produces.find((p) => p.kind === 'collection')?.stem;
}
export function singletonProduces(step: StepDef): ProducePattern[] {
  return step.produces.filter((p) => p.kind === 'singleton');
}
export function collectionProduces(step: StepDef): ProducePattern[] {
  return step.produces.filter((p) => p.kind === 'collection');
}

// ---- small predicates --------------------------------------------------------

export function isDebt(a: ArtifactData | undefined): boolean {
  return !!a && DEBT_STATES.has(a.acceptance);
}
export function isGreen(a: ArtifactData | undefined): boolean {
  return !!a && a.acceptance === 'green';
}

/** The newest skip event wins: later structural routing can supersede an older exclusive skip. */
function latestSkipKind(art: ArtifactData): RejectKind | undefined {
  for (let i = art.reasons.length - 1; i >= 0; i--) {
    const reason = art.reasons[i]!;
    if (reason.action === 'skip') return reason.kind;
  }
  return undefined;
}

/** Only engine-authored structural skips are dead-branch cascades eligible for gate revival. */
function isEngineStructuralSkip(art: ArtifactData): boolean {
  for (let i = art.reasons.length - 1; i >= 0; i--) {
    const reason = art.reasons[i]!;
    if (reason.action === 'skip') return reason.kind === 'structural' && reason.by === 'engine';
  }
  return false;
}
/**
 * §6 liveness: a judgment-rejected artifact that has been knocked back `cap`
 * times has *stalled*. It stays a debt (so it surfaces as stuck), but the engine
 * stops re-arming it — no firing is eligible to rebuild it until a human clears
 * the stall (`retry` resets the count, or `retract` drops a collection member).
 * Only *judgment* rejects count toward `judgmentRejects` (structural cascade /
 * born-rejected / level-trigger churn never bump it), so this bounds genuine
 * verdict-thrash without tripping on bookkeeping (§11.9). `cap` is resolved by
 * the caller from the artifact's owning produce override, falling back to the
 * step default — see `effectiveMaxAttempts()`. This function itself is
 * agnostic to where `cap` came from.
 */
export function isStalled(a: ArtifactData | undefined, cap: number): boolean {
  return !!a && a.acceptance === 'rejected' && a.judgmentRejects >= cap;
}
/**
 * §18 liveness: an output that has failed its declared JSON Schema `cap` times
 * has stalled the same way (it stays a debt but stops re-arming). Tracked on a
 * *separate* counter from judgment rejects — a schema failure is the engine
 * refusing a malformed value, not a consumer's verdict — so the two stalls are
 * tuned independently (`maxSchemaFailures` vs `maxAttempts`) and a `retry`
 * clears both. A `cap` of 0 disables the schema stall (unbounded retries).
 * `cap` is resolved by the caller from the artifact's owning produce override,
 * falling back to the step default — see `effectiveMaxSchemaFailures()`. This
 * function itself is agnostic to where `cap` came from.
 */
export function isSchemaStalled(a: ArtifactData | undefined, cap: number): boolean {
  return !!a && cap > 0 && a.acceptance === 'rejected' && a.schemaRejects >= cap;
}
/** Reason kinds that hold an artifact: the producer is not auto-eligible to re-fire. */
const HOLDING_KINDS: ReadonlySet<string> = new Set(['invalidated-irreversible', 'question']);

/**
 * True if the artifact is held — rejected-and-held, producer not auto-eligible
 * to re-fire. Detected by the last reasons entry having a holding kind. A retry
 * call appends a 'structural' entry, which clears the held condition
 * automatically, so `retry --text '<answer>'` is the release for both kinds.
 *
 * TWO WAYS IN, ONE WAY OUT.
 *  - `invalidated-irreversible`: the engine held it because an input moved under
 *    a non-idempotent producer.
 *  - `question`: the producing STEP held it, via `Engine.ask`, because it could
 *    not proceed honestly and needs a human. Without this second kind an agent
 *    has no way to stop: its only alternatives are to submit something it does
 *    not believe (which greens and silently poisons every downstream step) or to
 *    end its turn without submitting (which re-arms the step into a retry storm
 *    whose every worker fails identically). Both were observed in production.
 */
export function isHeld(a: ArtifactData | undefined): boolean {
  if (!a || a.acceptance !== 'rejected') return false;
  return a.reasons.length > 0 && HOLDING_KINDS.has(a.reasons[a.reasons.length - 1]!.kind);
}

/**
 * The open question on a held artifact, if it is held by `ask`. Returns the
 * question text so an operator-facing read can print WHAT is being asked
 * instead of only that something is stuck — the whole point of the channel.
 */
export function openQuestion(a: ArtifactData | undefined): string | undefined {
  if (!a || a.acceptance !== 'rejected' || a.reasons.length === 0) return undefined;
  const last = a.reasons[a.reasons.length - 1]!;
  return last.kind === 'question' ? last.text : undefined;
}

/**
 * §7 escalation trigger: has this artifact been judgment-rejected at least
 * `after` times in the CURRENT rejection episode?
 *
 * Reads `judgmentRejects`, the same counter `isStalled` reads and the same one
 * `retry` zeroes — so "current episode" needs no separate bookkeeping: a human
 * `retry` resets the counter and the trigger goes false again by itself.
 *
 * The state this tests is derived, never stored. Every offer of the step
 * re-evaluates it, so the transition cannot half-apply, cannot be lost, and
 * cannot be applied twice to one offer. It is deliberately independent of
 * `acceptance`: unlike `isStalled` (which describes a FROZEN artifact and must
 * only be true while it is sitting rejected), this describes the routing of the
 * NEXT offer, and by the time that offer is built the artifact has been re-armed
 * to `owed`.
 *
 * `after` comes from the step's authored `escalation.after`. Install validation
 * (`defs.ts` R2) guarantees `after < effectiveMaxAttempts`, so there is always a
 * window between "escalate" and "freeze" in which the escalated attempt runs.
 */
export function isEscalated(a: ArtifactData | undefined, after: number): boolean {
  return !!a && a.judgmentRejects >= after;
}

/**
 * Which rejection episode this artifact is in: 0 before any human `retry`, 1
 * after the first, and so on.
 *
 * `retry` is the only lever that ends an episode (it zeroes `judgmentRejects`),
 * and it appends a `'retry'` entry to the append-only reason thread — so
 * counting those entries yields a monotonic episode ordinal with no new column
 * and no new state to keep consistent.
 *
 * Used to key an escalation's ONE history record per episode. It is not used to
 * decide anything: the trigger above reads the counter, which is authoritative.
 * If the thread and the counter ever disagreed, the ordinal would only mislabel
 * a history row, never change routing.
 */
export function rejectionEpisode(a: ArtifactData | undefined): number {
  if (!a) return 0;
  let n = 0;
  for (const r of a.reasons) if (r.action === 'retry') n++;
  return n;
}

/** Resolve the effective maxAttempts for a specific produce, falling back to
 *  the owning step's default (§6). `produce` may be undefined if the artifact
 *  couldn't be matched to a produce pattern (defensive; should not happen for
 *  a well-formed def) — falls back to the step value in that case too. */
function effectiveMaxAttempts(step: StepDef, produce: ProducePattern | undefined): number {
  return produce?.maxAttempts ?? step.maxAttempts;
}
/** Resolve the effective maxSchemaFailures for a specific produce, falling
 *  back to the owning step's default (§18). Same fallback rule as
 *  effectiveMaxAttempts. */
function effectiveMaxSchemaFailures(step: StepDef, produce: ProducePattern | undefined): number {
  return produce?.maxSchemaFailures ?? step.maxSchemaFailures;
}

/** The produce pattern on `step` that owns artifact `path` (by stem/suffix
 *  match), or undefined if none matches (should not happen for a
 *  well-formed def — defensive fallback only). Singleton/collection
 *  produces match by exact stem; map produces match a parsed element's
 *  stem+suffix (mirrors matchConsume's map branch); collection members
 *  match via isMemberOf. Group declarations never appear in step.produces
 *  (they live in step.groups), so no special case is needed for them. */
function produceOwning(step: StepDef, path: string): ProducePattern | undefined {
  for (const p of step.produces) {
    if (p.kind === 'map') {
      const el = parseElement(path);
      if (el && el.stem === p.stem && el.suffix === p.suffix) return p;
      continue;
    }
    if (p.kind === 'collection' && isMemberOf(p.stem, path)) return p;
    // singleton: p.stem is the bare artifact path.
    if (p.stem === path) return p;
  }
  return undefined;
}

/**
 * The JSON Schema the engine will enforce on an OWED path, plus what that
 * schema governs — for projection onto the order packet (`Order.owes[]`).
 *
 * This is a read of the definition for the producer's benefit; it decides
 * nothing. Enforcement stays where it already is, and this function's whole
 * job is to return the same schema those sites will apply, so an order never
 * advertises a shape the commit path would not check. Each branch names the
 * site it mirrors:
 *
 *  1. MAP CHILD (`stem[3].suffix`) → the map produce's schema, governing the
 *     element value. Mirrors `engine.ts` `produceSchema()`'s map branch, which
 *     `green()` calls on the element.
 *  2. COLLECTION SEAL (`stem` + the seal suffix) → the collection produce's
 *     schema, governing EACH MEMBER. Mirrors `engine.ts`'s `emit` path, which
 *     looks the schema up by `p.kind === 'collection' && p.stem === stem` and
 *     validates the member being emitted. The owed path is the seal because
 *     `plainOutputs()` pushes `sealPath(stem)` for a collection — the seal is
 *     what the step discharges, the members are what the schema describes.
 *     Reporting `appliesTo: 'member'` is the whole reason this function returns
 *     a discriminator instead of a bare schema.
 *  3. SINGLETON → the singleton produce's schema, governing the submitted
 *     value. Mirrors `produceSchema()`'s singleton branch.
 *
 * Map is tested before singleton because a map produce's `stem` and a
 * singleton's can be spelled the same; only the owed path's index token tells
 * them apart, and `parseElement` is the thing that reads it.
 *
 * Returns undefined when the produce declares no schema, which is the common
 * case — the engine then accepts any JSON, and the order should say nothing
 * rather than imply a constraint that does not exist.
 */
export function owedSchema(
  step: StepDef,
  path: string,
): { schema: JsonSchema; appliesTo: 'value' | 'member' } | undefined {
  const el = parseElement(path);
  if (el && el.suffix !== '') {
    const mp = step.produces.find(
      (p) => p.kind === 'map' && p.stem === el.stem && p.suffix === el.suffix,
    );
    return mp?.schema === undefined ? undefined : { schema: mp.schema, appliesTo: 'value' };
  }

  const sealed = sealStem(path);
  if (sealed !== null) {
    const cp = step.produces.find((p) => p.kind === 'collection' && p.stem === sealed);
    return cp?.schema === undefined ? undefined : { schema: cp.schema, appliesTo: 'member' };
  }

  const sp = step.produces.find((p) => p.kind === 'singleton' && p.stem === path);
  return sp?.schema === undefined ? undefined : { schema: sp.schema, appliesTo: 'value' };
}

/** An artifact is frozen (no firing re-arms it) when either stall trips or it is held. */
function frozen(a: ArtifactData | undefined, step: StepDef): boolean {
  if (!a) return false;
  const produce = produceOwning(step, a.path);
  return (
    isStalled(a, effectiveMaxAttempts(step, produce)) ||
    isSchemaStalled(a, effectiveMaxSchemaFailures(step, produce)) ||
    isHeld(a)
  );
}

/** Resolve the effective effect contract for a step. Defaults: idempotent=true. */
function resolvedEffect(step: StepDef | undefined): { idempotent: boolean; onInvalidate: 'pin' | 'escalate' | string } {
  const idempotent = step?.effect?.idempotent ?? true;
  const onInvalidate = step?.effect?.onInvalidate ?? 'escalate';
  return { idempotent, onInvalidate };
}

/** The effective set of firing triggers for a step. Defaults to ['inputsGreen']. */
function resolvedTriggers(step: StepDef): FiringTrigger[] {
  return step.on ?? ['inputsGreen'];
}

/**
 * Returns true when every artifact in `arts` is NOT a debt, excluding any
 * artifact whose path is in `excludePaths`. Used for the allGreen trigger's
 * bootstrap exclusion (the evaluator's own outputs are excluded from the check
 * so that 'all-green except for the evaluator itself' can be true).
 */
function allArtifactsGreen(arts: ArtifactMap, excludePaths: ReadonlySet<string>): boolean {
  for (const [path, a] of arts) {
    if (excludePaths.has(path)) continue;
    if (OUTSTANDING_STATES.has(a.acceptance)) return false;
  }
  return true;
}

function isSettledOut(a: ArtifactData): boolean {
  // retracted/skipped members drop out of a set; they don't block a reduce.
  return a.acceptance === 'retracted' || a.acceptance === 'skipped';
}

/** Bare elements (no further suffix) of a collection stem, in index order. */
export function members(arts: ArtifactMap, stem: string): ArtifactData[] {
  const out: ArtifactData[] = [];
  for (const a of arts.values()) if (isMemberOf(stem, a.path)) out.push(a);
  out.sort((x, y) => (parseElement(x.path)?.index ?? 0) - (parseElement(y.path)?.index ?? 0));
  return out;
}

function stepByName(def: WorkflowDef, name: string): StepDef | undefined {
  return def.steps.find((l) => l.name === name);
}

/**
 * §26: the single source of truth for "does `path` sit behind a produce-group
 * that already has a different green winner?" Looks up `path`'s producer step
 * (via `arts.get(path)?.producer`, not a step lookup on `path` itself — this
 * must work for a judged stem, whose producer is the ORIGINAL producer step,
 * not the synthesized judge step), finds the exactlyOne/atMostOne group (if
 * any) on that step whose `of:` contains `path`, and returns the winning
 * sibling's stem if one is already green — undefined otherwise (no group, an
 * atLeastOne group, or no winner yet). `atLeastOne` never blocks (§26: "never
 * refuses a commit and never auto-skips").
 *
 * Shared by:
 *  - Engine.groupCasCheck (engine.ts) — the commit-time refusal.
 *  - groupWouldReject (model.ts, checker) — BFS outcome prediction.
 *  - eligibleFirings (below) — the pre-filter this change adds, so eligibility
 *    can never offer a firing the commit check is guaranteed to refuse.
 */
export function groupBlockingWinner(
  def: WorkflowDef,
  arts: ArtifactMap,
  path: string,
): string | undefined {
  const art = arts.get(path);
  const producer = art ? stepByName(def, art.producer) : undefined;
  if (!producer) return undefined;
  const group = producer.groups?.find((g) => g.of.includes(path));
  if (!group || group.mode === 'atLeastOne') return undefined;
  return group.of.find((stem) => stem !== path && arts.get(stem)?.acceptance === 'green');
}

// ---- required inputs & fingerprints -----------------------------------------

/**
 * The concrete artifact paths `art` must rest on (all green) to legitimately be
 * green. This is the domain of its build fingerprint and the level-trigger's
 * standing check (§12.3). It is derived from the producer step's consume
 * patterns and the artifact's own role (seal / element / map child / singleton).
 */
export function requiredInputs(def: WorkflowDef, arts: ArtifactMap, art: ArtifactData): string[] {
  return requiredInputsForStep(stepByName(def, art.producer), arts, art);
}

function requiredInputsForStep(step: StepDef | undefined, arts: ArtifactMap, art: ArtifactData): string[] {
  if (!step) return [];
  const plain = plainConsumes(step).map((c) => c.stem);

  // a seal or a bare collection element rests only on the producer's plain inputs
  if (art.sealOf) return plain;
  const el = parseElement(art.path);
  if (el && el.suffix === '') return plain;

  // a map child (src[i].suffix) rests on its actual consumed per-element input
  // + plain gates. With a bare map consume (`src[$i]`) that input is the bare
  // member; with a suffixed map consume (`src[$i].dossier`, chaining off another
  // map) it is that suffixed child — so a stale dossier cascades to its assets.
  if (el && el.suffix !== '') {
    const mc = mapConsume(step);
    if (mc) return [mapInputPath(mc, el.index), ...plain];
    return [elementPath(el.stem, el.index), ...plain];
  }

  // a singleton: a reduce output rests on the whole live set + seal; a plain
  // output rests only on its plain inputs
  const rc = reduceConsume(step);
  if (rc) {
    const live = members(arts, rc.stem).filter((m) => !isSettledOut(m));
    const memberInputs = live.map((m) => {
      const el = parseElement(m.path);
      return el ? reduceInputPath(rc, el.index) : m.path;
    });
    return [...memberInputs, sealPath(rc.stem), ...plain];
  }
  return plain;
}

/** The {path → version} snapshot over a set of input paths. */
export function computeFingerprint(arts: ArtifactMap, paths: readonly string[]): Fingerprint {
  const fp: Fingerprint = {};
  for (const p of paths) fp[p] = arts.get(p)?.version ?? -1;
  return fp;
}

/** Does `fp` exactly match the current versions of `paths` (same keys, same versions)? */
export function fingerprintMatches(
  arts: ArtifactMap,
  paths: readonly string[],
  fp: Fingerprint,
): boolean {
  const keys = Object.keys(fp);
  if (keys.length !== paths.length) return false;
  for (const p of paths) {
    if (!(p in fp)) return false;
    if ((arts.get(p)?.version ?? -1) !== fp[p]) return false;
  }
  return true;
}

// ---- materialization: which owed outputs must exist -------------------------

/**
 * The owed output artifacts that should exist but don't yet. Singletons and
 * collection seals are owed from instance start; a map child becomes owed the
 * moment its bound element greens (dynamic cardinality, §11.1).
 */
export function pendingOwed(def: WorkflowDef, arts: ArtifactMap): ArtifactData[] {
  const out: ArtifactData[] = [];
  const ensure = (path: string, producer: string, sealOf?: string): void => {
    if (arts.has(path)) return;
    if (out.some((o) => o.path === path)) return;
    const a: ArtifactData = {
      workflow: '',
      path,
      producer,
      acceptance: 'owed',
      version: 0,
      reasons: [],
      judgmentRejects: 0,
      schemaRejects: 0,
    };
    if (sealOf) a.sealOf = sealOf;
    out.push(a);
  };

  // D-A: handler steps are dormant at creation — exclude their outputs from normal seeding.
  // A step H is a handler iff some other step L declares effect.onInvalidate === H.name.
  const handlerStepNames = new Set<string>();
  for (const step of def.steps) {
    const oi = step.effect?.onInvalidate;
    if (oi && oi !== 'pin' && oi !== 'escalate') handlerStepNames.add(oi);
  }

  for (const step of def.steps) {
    if (handlerStepNames.has(step.name)) continue; // handler: dormant, skip normal seeding
    const mode = stepMode(step);
    if (mode === 'map') {
      const mc = mapConsume(step);
      const mps = mapProduces(step);
      if (!mc || mps.length === 0) continue;
      // the bare members fix the index space; a child is owed only once that
      // index's actual consumed input (bare member, or its suffixed child) greens
      for (const m of members(arts, mc.stem)) {
        const el = parseElement(m.path);
        if (!el) continue;
        if (!isGreen(arts.get(mapInputPath(mc, el.index)))) continue;
        for (const mp of mps) ensure(bindProduce(mp, el.index), step.name);
      }
    } else {
      for (const p of singletonProduces(step)) ensure(p.stem, step.name);
      for (const p of collectionProduces(step)) ensure(sealPath(p.stem), step.name, p.stem);
    }
  }
  return out;
}

// ---- eligibility (§3 / §11.4) ------------------------------------------------

/**
 * Returns true if the idle trigger is eligible for this step.
 * Pure — takes only explicit parameters; no Date, no nowMs.
 *
 * Eligibility: now >= (alarm_at ?? last_progress + idleAfterMs)
 *   AND workflow is NOT done (has debts excluding evaluator outputs)
 *   AND no run is in-flight for this step
 */
function idleEligible(
  step: StepDef,
  arts: ArtifactMap,
  time: TimeFacts,
): boolean {
  const { now, lastProgressMs, inFlight, alarms } = time;
  if (inFlight) return false; // R12: in-flight ≠ idle

  const idleAfterMs = step.idleAfterMs!; // validated: idle requires idleAfter
  const alarmAt = alarms.get(step.name);
  const threshold = alarmAt ?? (lastProgressMs + idleAfterMs);
  if (now < threshold) return false;

  // Compute evaluator's own outputs to exclude from all-green check.
  const evaluatorOutputs = new Set<string>(plainOutputs(step));

  // Not-done gate: idle fires only when there ARE non-evaluator debts.
  // (If the workflow is all-green → allGreen fires, not idle.)
  const wfAllGreen = allArtifactsGreen(arts, evaluatorOutputs);
  if (wfAllGreen) return false; // allGreen owns this condition

  return true;
}

/**
 * Is a `calls:` step's gate ready in this state — i.e. is every parent artifact
 * wired into `callsInputs` green? Those stems are also the maintenance
 * dead-input edges for the calls output. They intentionally remain absent from
 * `StepDef.consumes` and `requiredInputs()`, which define build fingerprints:
 * a live calls output additionally carries its child-outcome pin.
 *
 * This is the model-side mirror of `Engine.callsGateReady` (engine.ts) and MUST
 * read the same field it does: `callsInputs`, the mapping {child input name →
 * parent artifact name}. A `calls:` step's `StepDef.consumes` is ALWAYS `[]`
 * (`buildStep` hardcodes it — "eligibility is engine-managed", defs.ts), so
 * gating on `plainConsumes(step)` is vacuously true for every `calls:` step and
 * is NOT a gate at all. An empty `callsInputs` gate is genuinely always ready —
 * same rule the engine applies.
 */
function callsGateReady(step: StepDef, arts: ArtifactMap): boolean {
  const gateStems = callsGateStems(step.callsInputs);
  return gateStems.every((s) => isGreen(arts.get(s)));
}

/**
 * The `calls:` discharges available in THIS state — one firing per `calls:` step
 * whose gate is ready (the engine would provision/re-provide the child now) and
 * whose produced artifact is still a debt (the child has not yet discharged it).
 *
 * Why this exists: `eligibleFirings` skips every `calls:` step (M2 — the engine
 * spawns a child rather than issuing a worker order), and `modelCheck` explores
 * ONE def with no child engine attached. Without modeling the handoff, the
 * exploration mistakes "waiting on a child I can't see" for "structurally dead",
 * which made `hasDefiniteCheckDefect` reject EVERY `calls:`-using def at install
 * time — including the repo's own `examples/workflows/provisioned-delivery.yaml`.
 *
 * This is a TRANSITION, not a reclassification. That distinction is the whole
 * point: an earlier version of this fix was a def-wide boolean OR'd into the
 * deadlock/stall branch, which relabelled EVERY zero-firing state in the def —
 * so one unrelated `calls:` step anywhere in a def suppressed every genuine
 * deadlock in it. Modeling the discharge as a successor state instead keeps the
 * classification strictly per-state: the synthetic green represents the
 * opaque completion of the whole child plus exposure of its one declared
 * output, and nothing else in the parent changes. A deadlock elsewhere in the
 * same def is therefore still reached and still reported.
 *
 * Kept separate from `eligibleFirings` deliberately: that function is the LIVE
 * engine scheduler and a `calls:` step must never become a worker order. These
 * firings are consumed only by `modelCheck`'s successor expansion.
 */
function callsDischargeFirings(def: WorkflowDef, arts: ArtifactMap): Firing[] {
  const firings: Firing[] = [];
  for (const step of def.steps) {
    if (!isCallStep(step) || step.callsInterface?.selection === 'invocation') continue;
    if (!callsGateReady(step, arts)) continue;
    const outs = plainOutputs(step).filter((p) => isDebt(arts.get(p)));
    if (outs.length === 0) continue;
    firings.push({
      step: step.name,
      key: '',
      inputs: callsGateStems(step.callsInputs),
      outputs: outs,
    });
  }
  return firings;
}

/**
 * The model-only collection-member retractions available in THIS state.
 *
 * `Engine.retract()` is an authority action rather than a scheduler action:
 * every existing bare member that is not already retracted remains available
 * to each authorized non-judge consumer. In particular, the transition must
 * remain available after rejection, when a member has no ordinary map firing;
 * otherwise modelCheck would call that runtime-valid state a deadlock.
 *
 * Kept separate from `eligibleFirings` deliberately: that function is the
 * live worker scheduler, while these synthetic firings are consumed only by
 * modelCheck's successor expansion.
 */
export function memberRetractFirings(def: WorkflowDef, arts: ArtifactMap): MemberRetractFiring[] {
  const members = [...arts.values()]
    .flatMap((art) => {
      const el = parseElement(art.path);
      return el && el.suffix === '' && art.acceptance !== 'retracted' ? [{ art, el }] : [];
    })
    .sort((a, b) =>
      a.el.stem.localeCompare(b.el.stem) || a.el.index - b.el.index || a.art.path.localeCompare(b.art.path),
    );

  const firings: MemberRetractFiring[] = [];
  for (const step of def.steps) {
    // Synthesized judges may only invalidate the singleton in their `judges:`
    // marker; their read-only context consumes grant no member-retract authority.
    if (step.judges !== undefined) continue;

    for (const { art, el } of members) {
      // Match Engine.assertAuthority's defensive exact-path comparison as well
      // as its normal stem comparison. `some` also deduplicates repeated edges.
      if (!step.consumes.some((consume) => consume.stem === el.stem || consume.stem === art.path)) continue;
      firings.push({
        modelTransition: 'member-retract',
        step: step.name,
        key: art.path,
        index: el.index,
        inputs: [],
        outputs: [art.path],
      });
    }
  }
  return firings;
}

/**
 * Return the bare collection member that would be terminally removed by
 * retracting an indexed debt. A bare member maps to itself; a suffixed map
 * child maps back to its bare member, whose retraction cascades to that child.
 * Non-indexed debts, including collection seals, have no member-retract
 * recovery path.
 */
function retractableMemberPath(path: string): string | undefined {
  const element = parseElement(path);
  return element ? elementPath(element.stem, element.index) : undefined;
}

/** Whether a modeled authority retraction can clear this stalled debt. */
function retractClearsDebt(path: string, retractFirings: readonly MemberRetractFiring[]): boolean {
  const memberPath = retractableMemberPath(path);
  return memberPath !== undefined && retractFirings.some((firing) => firing.outputs[0] === memberPath);
}

/**
 * A remaining output of the stalled debt's own producer or of an upstream
 * producer is not unrelated-line progress. One worker may separately commit
 * singleton and collection outputs, but that does not make a downstream
 * schema-stalled sibling output `stuck`.
 */
function progressMovesAnotherBranch(
  def: WorkflowDef,
  path: string,
  arts: ArtifactMap,
  progressFirings: readonly Firing[],
): boolean {
  const producer = arts.get(path)?.producer;
  if (producer === undefined) return progressFirings.length > 0;

  const sameLine = new Set<string>([producer]);
  const pending = [producer];
  while (pending.length > 0) {
    const stepName = pending.pop()!;
    const step = def.steps.find((candidate) => candidate.name === stepName);
    if (!step) continue;
    for (const consume of step.consumes) {
      for (const candidate of def.steps) {
		if (!candidate.produces.some((produce) => produce.stem === consume.stem)) continue;
		if (!sameLine.has(candidate.name)) {
		  sameLine.add(candidate.name);
		  pending.push(candidate.name);
		}
      }
    }
  }
  return progressFirings.some((firing) => !sameLine.has(firing.step));
}

/**
 * Every firing eligible *right now* — inputs satisfied AND an owed/rejected
 * output to discharge. This is the scheduling gate (§11.4): necessary, not
 * sufficient; the commit fingerprint (§12.2) is the correctness boundary.
 * Assumes `pendingOwed` has already been materialized into `arts`.
 *
 * `opts.ignoreFreeze` (used by `modelCheck`'s stall-vs-true-deadlock
 * recompute): when true, treat every `frozen()` guard as false — i.e.
 * "what would be eligible if every maxAttempts/maxSchemaFailures/held brake
 * were lifted (a human `retry` = unlimited attempts)". It ONLY lifts the
 * freeze; group-exclusivity, input-green gates, and `isDebt` are untouched.
 */
export function eligibleFirings(
  def: WorkflowDef,
  arts: ArtifactMap,
  time?: TimeFacts,
  opts?: { ignoreFreeze?: boolean; modifier?: string },
): Firing[] {
  const firings: Firing[] = [];

  for (const step of def.steps) {
    // M2: calls: steps are machine-handled (the engine spawns the child); never emit a worker firing.
    if (isCallStep(step)) continue;

    // §24: a judge step fires through the NORMAL pipeline (§7.1) — level-triggered
    // on "the judged stem is submitted and this judge hasn't approved the current
    // version yet", replacing the inputsGreen check entirely. It has no outputs
    // of its own; `outputs: [judgedStem]` carries the judged artifact through
    // buildOrder's `owes` so the order surfaces the value + current acceptance,
    // and the judge's later green/reject verb targets that same path (Q2).
    // §26: a judge order for a `submitted` stem that already lost its exclusivity
    // group (a different sibling is green) would only ever be refused as
    // 'group-rejected' at judge-approve time (groupCasCheck) — never offer it.
    if (step.judges) {
      const judgedStem = step.judges;
      const judged = arts.get(judgedStem);
      const active = activeJudgesForStem(def, judgedStem, opts?.modifier);
      if (active.some((judge) => judge.name === judgeNameOf(step))
	&& judged && judged.acceptance === 'submitted' && groupBlockingWinner(def, arts, judgedStem) === undefined) {
        const approvedVersion = judged.approvals?.[judgeNameOf(step)];
        if (approvedVersion !== judged.version) {
          firings.push({
            step: step.name,
            key: '',
            inputs: step.consumes.map((c) => c.stem),
            outputs: [judgedStem],
          });
        }
      }
      continue;
    }

    const triggers = resolvedTriggers(step);
    const hasInputsGreen = triggers.includes('inputsGreen');
    const hasAllGreen = triggers.includes('allGreen');
    const hasIdle = triggers.includes('idle');

    if (hasInputsGreen) {
      const mode = stepMode(step);
      const plain = plainConsumes(step);
      const plainPaths = plain.map((c) => c.stem);
      const plainSatisfied = plainPaths.every((p) => isGreen(arts.get(p)));

      if (mode === 'plain') {
        if (plainSatisfied) {
          const outs = plainOutputs(step).filter((p) => {
            const a = arts.get(p);
            return isDebt(a) && (opts?.ignoreFreeze || !frozen(a, step)) && groupBlockingWinner(def, arts, p) === undefined;
          });
          if (outs.length) {
            firings.push({ step: step.name, key: '', inputs: plainPaths, outputs: outs });
          }
        }
      } else if (mode === 'map') {
        if (plainSatisfied) {
          const mc = mapConsume(step);
          const mps = mapProduces(step);
          if (mc && mps.length > 0) {
            for (const m of members(arts, mc.stem)) {
              const el = parseElement(m.path);
              if (!el) continue;
              // gate on the actual per-element input: the bare member, or its
              // suffixed child when this map chains off another map's output.
              const inPath = mapInputPath(mc, el.index);
              if (!isGreen(arts.get(inPath))) continue;
              const outputs = mps
                .map((mp) => bindProduce(mp, el.index))
                .filter((outPath) => {
                  const outArt = arts.get(outPath);
                  // Group membership is singleton-only (§26.3), so a map-produce
                  // path cannot be a group member today. Keep the defensive check
                  // so a future relaxation cannot reopen the eligibility/commit gap.
                  return isDebt(outArt)
                    && (opts?.ignoreFreeze || !frozen(outArt, step))
                    && groupBlockingWinner(def, arts, outPath) === undefined;
                });
              if (outputs.length === 0) continue;
              firings.push({
                step: step.name,
                key: m.path,
                index: el.index,
                inputs: [inPath, ...plainPaths],
                outputs,
              });
            }
          }
        }
      } else {
        // reduce
        const rc = reduceConsume(step);
        if (rc && plainSatisfied) {
          const seal = arts.get(sealPath(rc.stem));
          if (isGreen(seal)) {
            const mem = members(arts, rc.stem);
            const live = mem.filter((m) => !isSettledOut(m));
            const liveInputPaths = live.map((m) => {
              const el = parseElement(m.path)!; // members() only returns bare elements
              return reduceInputPath(rc, el.index);
            });
            const allChildrenGreen = liveInputPaths.every((p) => isGreen(arts.get(p)));
            if (allChildrenGreen) {
              const outs = singletonProduces(step)
                .map((p) => p.stem)
                .filter((p) => {
                  const a = arts.get(p);
                  return isDebt(a) && (opts?.ignoreFreeze || !frozen(a, step)) && groupBlockingWinner(def, arts, p) === undefined;
                });
              if (outs.length) {
                firings.push({
                  step: step.name,
                  key: '',
                  inputs: [...liveInputPaths, sealPath(rc.stem), ...plainPaths],
                  outputs: outs,
                });
              }
            }
          }
        }
      }
    }

    if (hasAllGreen) {
      // Compute the set of output paths this evaluator step produces.
      // These are excluded from the all-green check (bootstrap exclusion).
      const evaluatorOutputs = new Set<string>(plainOutputs(step));

      // The workflow is all-green (excluding the evaluator's own outputs).
      const wfAllGreen = allArtifactsGreen(arts, evaluatorOutputs);
      if (wfAllGreen) {
        // Workflow IS all-green. Check if the evaluator still has a debt to discharge.
        const outs = plainOutputs(step).filter((p) => {
          const a = arts.get(p);
          return isDebt(a) && (opts?.ignoreFreeze || !frozen(a, step)) && groupBlockingWinner(def, arts, p) === undefined;
        });
        if (outs.length > 0) {
          firings.push({
            step: step.name,
            key: '',
            inputs: [], // allGreen step has no consumed inputs to fingerprint
            outputs: outs,
            cause: 'allGreen',
          });
        }
      }
    }

    if (hasIdle && time) {
      if (idleEligible(step, arts, time)) {
        const outs = plainOutputs(step).filter((p) => {
          const a = arts.get(p);
          return isDebt(a) && (opts?.ignoreFreeze || !frozen(a, step)) && groupBlockingWinner(def, arts, p) === undefined;
        });
        if (outs.length > 0) {
          firings.push({
            step: step.name,
            key: '',
            inputs: [],
            outputs: outs,
            cause: 'idle',
          });
        }
      }
    }
  }

  return firings;
}

/** The concrete output paths a plain step drives eligibility from (singletons + seals). */
function plainOutputs(step: StepDef): string[] {
  const out: string[] = [];
  for (const p of singletonProduces(step)) out.push(p.stem);
  for (const p of collectionProduces(step)) out.push(sealPath(p.stem));
  return out;
}

/**
 * Forward stem-reachability fixpoint from the seeded workflow inputs: a step's
 * produced stems become reachable once every one of its consumed stems is
 * reachable. Intentionally duplicates defs.ts's `reachabilityErrors` fixpoint
 * rather than importing it — defs.ts does not import model.ts and model.ts
 * does not import defs.ts; canEverFire's discharge-set logic (below) depends
 * on model.ts's own mode helpers, so importing across the boundary either way
 * would create a cycle. This local copy keeps the import graph acyclic.
 */
function reachableStems(def: WorkflowDef): Set<string> {
  const reachable = new Set<string>(def.inputs.map((i) => i.name));
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of def.steps) {
      if (!step.consumes.every((c) => reachable.has(c.stem))) continue;
      for (const p of step.produces) {
        if (!reachable.has(p.stem)) {
          reachable.add(p.stem);
          changed = true;
        }
      }
    }
  }
  return reachable;
}

/**
 * Pure static predicate: can `step` EVER fire, under ANY search bounds?
 *
 * A SOUND detector of deadness: returns false ONLY when we are CERTAIN no
 * firing can ever be pushed for this step, mirroring the discharge-set logic
 * `eligibleFirings` (above) actually uses. When uncertain, returns true (the
 * safe, non-failing default) — a false "structurally dead" would wrongly make
 * `check` exit nonzero, so soundness is biased toward under-reporting.
 *
 * - Reachability: if any consumed stem is not reachable from the workflow
 *   inputs (see `reachableStems`), the step can never fire. Belt-and-suspenders
 *   — `validateDef`'s `reachabilityErrors` already turns this into a hard error
 *   before `modelCheck` ever runs, so this arm is defensive, not the live path.
 * - Judge step (`step.judges`): fires against the judged stem, not a produces
 *   set; can-fire iff the judged stem is reachable (already implied by the
 *   reachability arm above, since a judge step consumes the judged stem — kept
 *   explicit for clarity and to stay correct if judge-step synthesis changes).
 * - reduce: the discharge set is `singletonProduces(step)` only (see the
 *   reduce branch of `eligibleFirings`) — zero singleton produces means no
 *   firing is ever pushed, regardless of bounds.
 * - map: needs both a map-consume and a map-produce to bind an element.
 * - plain (inputsGreen / allGreen / idle): the discharge set is `plainOutputs`
 *   (singleton produces + collection seals) — empty means no firing ever.
 *
 * `reachable` may be precomputed once by the caller and passed in (modelCheck
 * calls this per dead step and must not recompute the fixpoint each time).
 */
export function canEverFire(step: StepDef, def: WorkflowDef, reachable?: Set<string>): boolean {
  const reach = reachable ?? reachableStems(def);
  if (!step.consumes.every((c) => reach.has(c.stem))) return false;

  if (step.judges) return reach.has(step.judges);

  switch (stepMode(step)) {
    case 'reduce':
      return singletonProduces(step).length > 0;
    case 'map':
      return mapProduces(step).length > 0 && !!mapConsume(step);
    case 'plain':
      return plainOutputs(step).length > 0;
    default:
      return true; // not certain of deadness — default to can-fire (soundness bias)
  }
}

// ---- level-triggered maintenance (§11.8, §12.3) -----------------------------

/**
 * The standing guard: re-derive the invariant "an artifact is green only while
 * every artifact it directly consumed is green and unmoved" and report the
 * structural ops needed to restore it. Pure — the engine applies the ops and
 * re-runs to a fixpoint. Covers ordinary build-fingerprint invalidation,
 * retract/skip tombstoning of map children, skip-propagation down dead branches,
 * and skipped-subtree revival. Calls gates are maintenance-local: they settle a
 * dead calls branch and revive its engine cascade skip, but never validate a
 * green calls fingerprint (which also includes a child-outcome pin).
 */
export function maintainDecisions(def: WorkflowDef, arts: ArtifactMap, time?: TimeFacts): CascadeOp[] {
  const ops: CascadeOp[] = [];
  // A green terminal artifact seals the workflow and prevents evaluator rearming.
  let anyTerminalGreen = false;

  for (const art of arts.values()) {
    if (art.acceptance === 'green' && art.terminal) {
      anyTerminalGreen ||= art.terminal === true;
      continue;
    }
    if (art.acceptance === 'retracted') continue; // terminal — nothing to maintain

    const producer = stepByName(def, art.producer);
    const calls = producer !== undefined && isCallStep(producer);

    // A skipped artifact is settled-but-re-armable. It stays skipped while the
    // routing decision that produced it still holds — i.e. while its inputs are
    // unmoved from the fingerprint captured at skip time. It re-arms only when
    // those inputs come back green *and have moved* (the branch was re-decided).
    // Re-arming on "inputs are green" alone would thrash, since the skip itself
    // was made on green inputs (§16.1).
    if (art.acceptance === 'skipped') {
      const req = calls && isEngineStructuralSkip(art)
	? callsGateStems(producer.callsInputs)
	: requiredInputsForStep(producer, arts, art);
      const allGreen = req.length > 0 && req.every((p) => isGreen(arts.get(p)));
      if (allGreen && !fingerprintMatches(arts, req, art.fingerprint ?? {})) {
        ops.push({ kind: 'rearm', path: art.path, reason: 'branch revived: inputs moved since skip' });
      }
      continue;
    }

    // A calls step's scheduling gates are also its dead-branch edges. Its
    // fingerprint is still based on the ordinary build inputs and a child pin.
    const maintenanceReq = calls ? callsGateStems(producer.callsInputs) : requiredInputsForStep(producer, arts, art);

    // the first input that is not green (settled-dead or merely in-flight)
    let offender: ArtifactData | undefined;
    let offenderPath: string | undefined;
    for (const p of maintenanceReq) {
      const dep = arts.get(p);
      if (!isGreen(dep)) {
        offender = dep;
        offenderPath = p;
        break;
      }
    }

    // A non-terminal green — or a `submitted` artifact awaiting/holding judge
    // sign-off (§24 §4.3) — is subject to the forward reject cascade: it may
    // only stay usable while every input is green *and unmoved* from its build
    // (§11.8). `submitted` is never terminal (terminal applies at judge-approve
    // time, §4.8, so a still-submitted artifact cannot have terminal:true yet).
    if (art.acceptance === 'green' || art.acceptance === 'submitted') {
      if (offender && offenderPath) {
	ops.push(cascadeFromDeadInput(art.path, offender, offenderPath));
        continue;
      }

      const req = calls ? requiredInputsForStep(producer, arts, art) : maintenanceReq;
      if (req.length === 0) continue; // a seeded input with no producer-inputs: nothing to rest on
      const versionsOk = fingerprintMatches(arts, req, art.fingerprint ?? {});
      if (versionsOk) continue; // invariant holds

      // All inputs are green but at least one moved (version changed). Route on effect:.
      const moved = req.find((p) => (arts.get(p)?.version ?? -1) !== (art.fingerprint ?? {})[p]);
      const effect = resolvedEffect(producer);

      if (effect.idempotent) {
        // Default (idempotent=true): re-arm as before. No behavior change for existing defs.
        ops.push({ kind: 'reject', path: art.path, reason: `auto-invalidated: ${moved ?? 'an input'} moved version` });
      } else if (effect.onInvalidate === 'pin') {
        // Pin: keep green, re-point fingerprint to current input versions. Producer does not re-fire.
        ops.push({ kind: 'pin', path: art.path, reason: `pinned: ${moved ?? 'an input'} moved; held green per effect.onInvalidate=pin` });
      } else if (effect.onInvalidate !== 'escalate') {
        // Named handler (D-B): pin the original L + arm the handler H.
        // Pin re-points fingerprint so the next pass sees invariant holds (no thrash, D-C).
        ops.push({ kind: 'pin', path: art.path, reason: `pinned: ${moved ?? 'an input'} moved; original kept green, handler '${effect.onInvalidate}' armed` });
        ops.push({ kind: 'arm', handlerStep: effect.onInvalidate, reason: `handler '${effect.onInvalidate}' armed: L='${art.producer}' artifact pinned on input move` });
      } else {
        // Escalate: reject-and-hold — producer must not auto-fire; surfaces as stalled.
        ops.push({ kind: 'reject', path: art.path, held: true, reason: `held: ${moved ?? 'an input'} moved; irreversible — escalate to human (effect.onInvalidate=escalate)` });
      }
      continue;
    }

    // A debt (owed/rejected) resting on a *settled-dead* input can never be
    // discharged — no producer firing is eligible while the input is non-green,
    // and a retracted/skipped input will not green on its own. Settle it the same
    // way (retract a dead map child terminally; skip a dead-branch dependent,
    // which re-arms if the branch later revives). A debt on a merely in-flight
    // input (owed/rejected) is just blocked, not dead — leave it.
    if (isDebt(art) && offender && offenderPath && isSettledOut(offender)) {
      ops.push(cascadeFromDeadInput(art.path, offender, offenderPath));
    }
  }

  // §26: declarative exclusive produce-groups. A green winner auto-skips
  // competing debt/submitted siblings. Once no winner remains, only siblings
  // whose latest skip reason is 'exclusive' re-arm: their routing decision was
  // the winner, not their producer inputs. The generic fingerprint gate above
  // intentionally cannot cover winner-only movement because those inputs did
  // not move. The two paths are mutually exclusive in one maintenance pass.
  for (const step of def.steps) {
    if (!step.groups || step.groups.length === 0) continue;
    for (const g of step.groups) {
      if (g.mode === 'atLeastOne') continue;
      const winner = g.of.find((stem) => arts.get(stem)?.acceptance === 'green');
      if (!winner) {
        for (const stem of g.of) {
          const sib = arts.get(stem);
          if (sib?.acceptance !== 'skipped' || latestSkipKind(sib) !== 'exclusive') continue;
          ops.push({
            kind: 'rearm',
            path: stem,
            reason: `group '${g.group}' (${g.mode}): winner is no longer green, re-arming exclusive sibling`,
          });
        }
        continue;
      }
      for (const stem of g.of) {
        if (stem === winner) continue;
        const sib = arts.get(stem);
        if (!sib) continue;
        if (
          sib.acceptance !== 'owed' &&
          sib.acceptance !== 'rejected' &&
          sib.acceptance !== 'submitted'
        )
          continue; // already skipped/retracted/green
        ops.push({
          kind: 'skip',
          path: stem,
          reason: `group '${g.group}' (${g.mode}): '${winner}' won, auto-skipping sibling`,
          rejectKind: 'exclusive',
        });
      }
    }
  }

  // allGreen re-arm: a green outcome of an allGreen-triggered step is re-armed
  // when the workflow is no longer all-green (excluding the evaluator's own outputs).
  // This ensures the evaluator re-fires if the workflow later falls out of done.
  for (const step of def.steps) {
    const triggers = resolvedTriggers(step);
    if (!triggers.includes('allGreen')) continue;
    if (anyTerminalGreen) continue; // sealed — terminal artifact already green

    // Compute this evaluator's output paths.
    const evaluatorOutputPaths = plainOutputs(step);
    const evaluatorOutputSet = new Set<string>(evaluatorOutputPaths);

    // Check workflow all-green status excluding this evaluator's outputs.
    const wfAllGreen = allArtifactsGreen(arts, evaluatorOutputSet);
    if (wfAllGreen) continue; // workflow is all-green — no re-arm needed (stable)

    // Workflow is NOT all-green. Re-arm any green (non-terminal) evaluator output.
    for (const path of evaluatorOutputPaths) {
      const art = arts.get(path);
      if (!art || art.acceptance !== 'green' || art.terminal) continue;
      ops.push({
        kind: 'reject',
        path,
        reason: 'allGreen-rearm: workflow fell out of done — re-evaluating',
      });
    }
  }

  // idle heartbeat re-arm: if an idle evaluator's outcome is green AND the idle
  // threshold has elapsed again (alarm set by the evaluator), re-arm outcome.
  if (time) {
    for (const step of def.steps) {
      const triggers = resolvedTriggers(step);
      if (!triggers.includes('idle')) continue;
      if (!idleEligible(step, arts, time)) continue; // threshold not reached
      if (anyTerminalGreen) continue; // sealed — terminal artifact already green

      const evaluatorOutputPaths = plainOutputs(step);
      for (const path of evaluatorOutputPaths) {
        const art = arts.get(path);
        if (!art || art.acceptance !== 'green' || art.terminal) continue;
        ops.push({
          kind: 'reject',
          path,
          reason: 'idle-rearm: alarm elapsed again — re-evaluating idle condition',
        });
      }
    }
  }

  return ops;
}

/** Classify the cascade op for an artifact whose input `offender` is non-green. */
function cascadeFromDeadInput(
  path: string,
  offender: ArtifactData,
  offenderPath: string,
): CascadeOp {
  if (offender.acceptance === 'retracted') {
    const element = parseElement(path);
    if (element && element.suffix !== '') {
      return { kind: 'retract', path, reason: `auto-retracted: ${offenderPath} was retracted` };
    }
  }
  if (offender.acceptance === 'skipped') {
    return { kind: 'skip', path, reason: `skipped: ${offenderPath} not taken` };
  }
  return { kind: 'reject', path, reason: `auto-invalidated: ${offenderPath} changed` };
}

// ---- observability (§17) -----------------------------------------------------

export interface Blocker {
  step: string;
  blockedOn: string[]; // non-green inputs holding the step back
}

/**
 * A compact summary of a `calls:` child instance, attached to the parent's
 * `calls:` debt by `Engine.status()`. A pure data shape (no logic) so it can
 * live here next to `WorkflowStatus` — the `debts[]` entry type references it,
 * and `model.ts` imports nothing from `engine.ts`, which avoids a source cycle.
 * All the instance-crossing work that populates it (resolving the child def,
 * reading the child's artifacts, recursing along the unpaid `calls:` path)
 * stays in `engine.ts`; `workflowStatus` never sets it.
 * - `workflow` — the child instance id (the handle a human uses to inspect /
 *   `retry` the child).
 * - `def` — the child def name.
 * - `done` — the child's own done-ness.
 * - `stalled` — true when the child (or, recursively, any descendant on ITS
 *   unpaid `calls:` path) has a stalled debt; lets a grandchild stall surface
 *   as `child.stalled: true` on the root debt.
 * - `debts` — a COUNT of the child's own debts (the `workflow` id is the
 *   inspection handle for the detail).
 */
export interface ChildStatusSummary {
  workflow: string;
  def: string;
  done: boolean;
  stalled: boolean;
  debts: number;
}

export interface WorkflowStatus {
  done: boolean;
  debts: Array<{
    path: string;
    acceptance: Acceptance;
    kind: 'judgment' | 'structural' | 'validation' | 'unbuilt' | 'invalidated-irreversible' | 'question';
    /** §6/§18/held: rejected past its producer's cap, or held — the engine won't re-arm it */
    stalled: boolean;
    reason?: string;
    /**
     * The open question, when `kind === 'question'` — the producing step called
     * `Engine.ask` and stopped waiting on a human. Same string as `reason`,
     * surfaced under its own name so an operator-facing reader can filter for
     * "what is waiting on ME" without pattern-matching a kind. Absent on every
     * other debt shape.
     */
    question?: string;
    /**
     * Consecutive trailing `failed` runs for this debt's producer (crash-step
     * signal). Enriched by `engine.status()` from the run log — `workflowStatus`
     * is pure and never sets it. Absent when zero or unknown.
     */
    failedRuns?: number;
    /**
     * Reaper strikes (lease churn) for this step — how many times the task has
     * been reaped and re-armed. Enriched by `engine.status()` from the task row.
     * Absent when zero or unknown.
     */
    attempts?: number;
    /**
     * §23.6.8: when this debt is a `calls:` step's produced artifact and a
     * child instance has been spawned, a summary of that child (id, def,
     * done-ness, recursive stall flag, own-debt count). Engine-enriched from
     * the cross-instance store like `failedRuns`/`attempts` — populated only
     * by `Engine.status()`, never by the pure `workflowStatus`. Absent when
     * the debt is not a `calls:` artifact, no child exists yet, or the child's
     * def is unresolvable (unpinned row whose def was removed — the summary is
     * enrichment and must not make `status` throw).
     */
    child?: ChildStatusSummary;
  }>;
  eligible: Firing[];
  blocked: Blocker[];
  /**
   * §24 §4.7: artifacts `submitted` (built, awaiting judge sign-off). Not a
   * producer debt — the producer already discharged it — but still outstanding
   * for done-ness. `pendingJudges` lists active judge names that have not
   * yet approved the current version.
   */
  pending: Array<{ path: string; version: number; pendingJudges: string[] }>;
  /**
   * Claimed (in-flight) tasks across the workflow. Always an engine-side
   * enrichment (like `debts[].failedRuns`/`.attempts`) since it needs the task
   * table — `workflowStatus` itself has no store access and always returns
   * `[]`; `Engine.status()` populates this after calling into this function.
   */
  inFlight: Array<{
    step: string;
    key: string;
    run?: string;
    claimedAt?: number;
    heartbeatAt?: number;
    attempts: number;
    claimAgeMs?: number;
    heartbeatAgeMs?: number;
  }>;
}

/**
 * Whether one workflow instance has no outstanding artifact state (§17/§26).
 *
 * `atLeastOne` is the sole exception to a straight outstanding-state scan:
 * once any member is green, owed siblings may remain untouched forever without
 * keeping the workflow open. This predicate is intentionally cheaper than
 * `workflowStatus` so hot engine paths can share its exact completion rule
 * without building debts, eligibility, blockers, or pending-judge details.
 */
export function workflowDone(def: WorkflowDef, arts: ArtifactMap): boolean {
  const satisfiedAtLeastOneMembers = new Set<string>();
  for (const step of def.steps) {
    if (!step.groups) continue;
    for (const g of step.groups) {
      if (g.mode !== 'atLeastOne') continue;
      if (g.of.some((stem) => arts.get(stem)?.acceptance === 'green')) {
        for (const stem of g.of) satisfiedAtLeastOneMembers.add(stem);
      }
    }
  }
  return ![...arts.values()].some(
    (a) => OUTSTANDING_STATES.has(a.acceptance) && !(a.acceptance === 'owed' && satisfiedAtLeastOneMembers.has(a.path)),
  );
}

/** Derive the operator view purely from artifact state (§17) — never stored. */
export function workflowStatus(
  def: WorkflowDef,
  arts: ArtifactMap,
  opts: { modifier?: string } = {},
): WorkflowStatus {
  const debts: WorkflowStatus['debts'] = [];
  for (const a of arts.values()) {
    if (!DEBT_STATES.has(a.acceptance)) continue;
    const last = a.reasons[a.reasons.length - 1];
    const kind: 'judgment' | 'structural' | 'validation' | 'unbuilt' | 'invalidated-irreversible' | 'question' = last
      ? last.kind === 'judgment'
        ? 'judgment'
        : last.kind === 'validation'
          ? 'validation'
          : last.kind === 'invalidated-irreversible'
            ? 'invalidated-irreversible'
            : last.kind === 'question'
              ? 'question'
              : 'structural'
      : 'unbuilt';
    const prod = stepByName(def, a.producer);
    const producePat = prod && produceOwning(prod, a.path);
    // Held artifacts (isHeld) surface as stalled: true — they require human intervention.
    //
    // `isHeld` is deliberately OUTSIDE the `prod &&` guard that the two counter
    // caps sit inside. Those caps are read off a producer STEP, so they are
    // meaningless without one — but held-ness is read off the artifact's own
    // reason thread and is just as real for a `producer: human` input. Keeping
    // it inside the guard meant a human-produced artifact could never be
    // reported stalled no matter how many times it was rejected, so a run
    // waiting on a PERSON was indistinguishable from any other owed row. That
    // is the single thing an operator most needs told.
    const stalled =
      isHeld(a) ||
      (!!prod &&
        (isStalled(a, effectiveMaxAttempts(prod, producePat)) ||
          isSchemaStalled(a, effectiveMaxSchemaFailures(prod, producePat))));
    const entry: WorkflowStatus['debts'][number] = { path: a.path, acceptance: a.acceptance, kind, stalled };
    if (last) entry.reason = last.text;
    // The question text is already in `reason`, but a caller filtering for
    // "what is waiting on me" should not have to infer it from a kind string.
    const q = openQuestion(a);
    if (q !== undefined) entry.question = q;
    debts.push(entry);
  }
  debts.sort((x, y) => x.path.localeCompare(y.path));

  const eligible = eligibleFirings(def, arts, undefined, { modifier: opts.modifier });
  const eligibleSteps = new Set(eligible.map((f) => f.step));

  const blocked: Blocker[] = [];
  for (const step of def.steps) {
    if (eligibleSteps.has(step.name)) continue;
    if (!stepOwesSomething(def, step, arts)) continue; // owes nothing → done, not blocked
    const blockedOn = blockingInputs(def, step, arts);
    if (blockedOn.length) blocked.push({ step: step.name, blockedOn });
  }

  const pending: WorkflowStatus['pending'] = [];
  for (const a of arts.values()) {
    if (a.acceptance !== 'submitted') continue;
    const judgeNames = activeJudgesForStem(def, a.path, opts.modifier).map((judge) => judge.name);
    const pendingJudges = judgeNames.filter((jn) => a.approvals?.[jn] !== a.version);
    pending.push({ path: a.path, version: a.version, pendingJudges });
  }
  pending.sort((x, y) => x.path.localeCompare(y.path));

  return { done: workflowDone(def, arts), debts, eligible, blocked, pending, inFlight: [] };
}

function stepOwesSomething(def: WorkflowDef, step: StepDef, arts: ArtifactMap): boolean {
  const mode = stepMode(step);
  if (mode === 'map') {
    const mc = mapConsume(step);
    const mps = mapProduces(step);
    if (!mc || mps.length === 0) return false;
    return members(arts, mc.stem).some((m) => {
      const el = parseElement(m.path);
      return el !== null && mps.some((mp) => isDebt(arts.get(bindProduce(mp, el.index))));
    });
  }
  return plainOutputs(step).some((p) => isDebt(arts.get(p)));
}

function blockingInputs(def: WorkflowDef, step: StepDef, arts: ArtifactMap): string[] {
  const out: string[] = [];
  for (const c of plainConsumes(step)) if (!isGreen(arts.get(c.stem))) out.push(c.stem);
  const rc = reduceConsume(step);
  if (rc) {
    const seal = sealPath(rc.stem);
    if (!isGreen(arts.get(seal))) out.push(seal);
    for (const m of members(arts, rc.stem)) {
      if (isSettledOut(m)) continue;
      // bare reduce (rc.suffix === '') gates on the member itself; a suffixed
      // reduce gates on the member's child (reduceInputPath degenerates to
      // m.path when the suffix is empty, same trick as eligibleFirings).
      const el = parseElement(m.path);
      const gatePath = el ? reduceInputPath(rc, el.index) : m.path;
      if (!isGreen(arts.get(gatePath))) out.push(gatePath);
    }
  }
  // a map child that owes but can't fire is blocked on its per-element input
  // (its bare member, or — for a chained map — the suffixed child upstream owes)
  const mc = mapConsume(step);
  const mps = mapProduces(step);
  if (mc && mps.length > 0) {
    for (const m of members(arts, mc.stem)) {
      const el = parseElement(m.path);
      if (!el) continue;
      if (!mps.some((mp) => isDebt(arts.get(bindProduce(mp, el.index))))) continue;
      const inPath = mapInputPath(mc, el.index);
      if (!isGreen(arts.get(inPath))) out.push(inPath);
    }
  }
  return out;
}

export { SETTLED_STATES };

// ---- invariant evaluation ---------------------------------------------------

/** A trivially-true predicate sentinel for `when` defaulting ({all:[]} = empty AND = true). */
const ALWAYS_TRUE: InvariantPredicate = { all: [] };

/**
 * Pure evaluation of a structured invariant predicate against artifact state.
 * Total — never throws on well-formed (validated) predicates.
 */
export function evalInvariantPredicate(
  pred: InvariantPredicate,
  arts: ReadonlyMap<string, ArtifactData>,
  status: WorkflowStatus,
): boolean {
  if ('path' in pred) {
    const { path, is } = pred;
    if (is === 'present') return arts.has(path);
    if (is === 'absent') return !arts.has(path);
    return arts.get(path)?.acceptance === is;
  }
  if ('state' in pred) return status.done;
  if ('all' in pred) return pred.all.every((p) => evalInvariantPredicate(p, arts, status));
  if ('any' in pred) return pred.any.some((p) => evalInvariantPredicate(p, arts, status));
  return !evalInvariantPredicate(pred.not, arts, status); // 'not'
}

/**
 * With an unresolved assumed provide, only the initial state of inputs that
 * createInstance itself seeds green is independent of the missing value. Later
 * states and derived artifacts can depend on that provide, even if an invariant
 * does not name the input directly.
 */
function invariantIndependentOfUnresolvedProvide(
  pred: InvariantPredicate,
  definitelySeededInputs: ReadonlySet<string>,
): boolean {
  if ('path' in pred) return definitelySeededInputs.has(pred.path);
  if ('state' in pred) return false;
  if ('all' in pred) return pred.all.every((part) => invariantIndependentOfUnresolvedProvide(part, definitelySeededInputs));
  if ('any' in pred) return pred.any.every((part) => invariantIndependentOfUnresolvedProvide(part, definitelySeededInputs));
  return invariantIndependentOfUnresolvedProvide(pred.not, definitelySeededInputs);
}

// ---- trace builder (§17 derived temporal view) --------------------------------

/**
 * Build a causal timeline and per-artifact biographies for one workflow
 * instance. Pure — no DB, no clock, no IO. Same purity contract as
 * workflowStatus.
 *
 * Causality gap: a successful run does not append a ReasonEntry and there is
 * no stored FK from an artifact version back to its producing run. The
 * produced→consumed edges are therefore inferred (see WorkflowTrace.inferenceNote),
 * not stored facts. We represent this honestly: producedStems is derived from
 * the def (structural, not temporal) and consumedInputs is from the run
 * fingerprint (a stored fact at claim time).
 */
export function buildTrace(
  def: WorkflowDef,
  artifacts: ReadonlyArray<ArtifactData & { updatedAt?: number }>,
  runs: ReadonlyArray<RunData & { id: string; createdAt: number; updatedAt: number }>,
): WorkflowTrace {
  // --- step 1: build an ArtifactMap for workflowStatus reuse ---
  const artMap: ArtifactMap = new Map(artifacts.map((a) => [a.path, a]));

  // --- step 2: build the step → producedStems map from the def ---
  // For map steps: the raw produce pattern string (e.g. "gather.source[$i].formatcheck")
  // For collection producers: the collection stem (e.g. "gather.source")
  // For singletons: the stem name (e.g. "plan", "pr")
  const stepProducedStems = new Map<string, string[]>();
  for (const step of def.steps) {
    const stems: string[] = [];
    for (const p of singletonProduces(step)) stems.push(p.stem);
    for (const p of collectionProduces(step)) stems.push(p.stem);
    for (const mp of mapProduces(step)) stems.push(mp.raw); // use raw patterns (e.g. "gather.source[$i].check")
    stepProducedStems.set(step.name, stems);
  }

  // --- step 3: build the timeline ---
  // Runs are already ordered by (created_at, rowid) from store.listRuns.
  // We re-sort here defensively in case caller passes unsorted input.
  const sortedRuns = [...runs].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // id tiebreak (lexicographic, stable)
  });

  const stepByName = new Map<string, StepDef>(def.steps.map((s) => [s.name, s]));
  const timeline: TimelineEvent[] = sortedRuns.map((run, idx) => {
    const stepDef = stepByName.get(run.step);
    return {
      seq: idx + 1,
      at: run.createdAt,
      endedAt: run.updatedAt,
      step: run.step,
      ...(stepDef?.title !== undefined ? { stepTitle: stepDef.title } : {}),
      ...(stepDef?.description !== undefined ? { stepDescription: stepDef.description } : {}),
      key: run.key ?? '',
      outcome: run.outcome,
      summary: run.summary,
      sessionId: run.sessionId,
      consumedInputs: run.fingerprint,
      producedStems: stepProducedStems.get(run.step) ?? [],
    };
  });

  // --- step 4: build artifact biographies ---
  // Count actions across all artifact reason threads for the summary.
  let totalRejects = 0;
  let totalRetries = 0;
  const stalledArtifacts: string[] = [];

  const biographies: ArtifactBiography[] = [...artifacts]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((art) => {
      for (const e of art.reasons) {
        if (e.action === 'reject' || e.action === 'born-rejected' || e.action === 'schema-reject') {
          totalRejects++;
        }
        if (e.action === 'retry') totalRetries++;
      }

      // Check stall. Two independent sources, and they are checked separately
      // on purpose:
      //  1. The two counter caps — read off the PRODUCER STEP, so they can only
      //     be evaluated when there is a producer step to read them off.
      //  2. Held-ness — read off the artifact's own reason thread, so it is
      //     just as true for a `producer: human` input. Checking it inside the
      //     `if (producerStep)` block (as this did until 2026-08-15) meant an
      //     artifact a PERSON owes could never appear in `stalledArtifacts`,
      //     which is exactly the row a trace reader is looking for.
      let stalled = isHeld(art);
      const producerStep = def.steps.find((l) => l.name === art.producer);
      if (!stalled && producerStep) {
        const producePat = produceOwning(producerStep, art.path);
        const stallJ = isStalled(art, effectiveMaxAttempts(producerStep, producePat));
        const stallS = isSchemaStalled(art, effectiveMaxSchemaFailures(producerStep, producePat));
        stalled = stallJ || stallS;
      }
      if (stalled) stalledArtifacts.push(art.path);

      const bio: ArtifactBiography = {
        path: art.path,
        producer: art.producer,
        terminal: art.terminal ?? false,
        acceptance: art.acceptance,
        version: art.version,
        judgmentRejects: art.judgmentRejects,
        schemaRejects: art.schemaRejects,
        events: art.reasons, // already chronological (append-only thread)
      };
      if (art.approvals !== undefined) bio.approvals = art.approvals;
      return bio;
    });

  // --- step 5: summary ---
  const byOutcome: Record<string, number> = {};
  for (const run of sortedRuns) {
    const k = run.outcome ?? 'open';
    byOutcome[k] = (byOutcome[k] ?? 0) + 1;
  }

  const status = workflowStatus(def, artMap);

  return {
    workflow: artifacts[0]?.workflow ?? '',
    timeline,
    artifacts: biographies,
    summary: {
      totalRuns: sortedRuns.length,
      byOutcome,
      totalRejects,
      totalRetries,
      stalledArtifacts,
      done: status.done,
    },
    inferenceNote:
      'producedStems is derived from the workflow definition (structural) and ' +
      'identifies which stems a step is responsible for, not which version it ' +
      'produced in a specific run. consumedInputs is the run fingerprint (a ' +
      'stored fact at claim time). The causal edge run→artifact-version is an ' +
      'inference: the Nth ok run of step L corresponds to version N of its ' +
      "output stems. This is a heuristic — no stored FK exists (by design, " +
      "to avoid schema changes).",
  };
}

// ---- graph builder (§spatial view: wiring + live-state overlay) ---------------

/**
 * Build a structural wiring graph for a workflow definition.
 * When `artifacts` are provided, annotate each node with the live acceptance
 * state derived from the artifact set (overlay mode).
 *
 * Pure — no IO, no clock, no DB. Same purity contract as buildTrace.
 *
 * Edge derivation replicates validateDef's producerOf map exactly:
 *   inputs → input node id (= input name)
 *   singleton/collection produces → the step that produces them
 *   map produces (per-element) are NOT registered in producerOf —
 *     they live under the collection they annotate
 *
 * A dangling consume (nothing produces the stem) yields an edge with
 * from = '__dangling__' + stem — it renders visually (shows the missing
 * wiring) and never crashes. This can only occur on an invalid def that
 * lint already errors on; graph never validates.
 */
export function buildGraph(
  def: WorkflowDef,
  artifacts?: ReadonlyArray<ArtifactData>,
): WorkflowGraph {
  // --- 1. Build producerOf exactly as validateDef does ---
  const producerOf = new Map<string, string>(); // stem → node id (input name or step name)
  const collectionStems = new Set<string>();

  for (const inp of def.inputs) {
    producerOf.set(inp.name, inp.name); // input node id = input name
  }
  for (const l of def.steps) {
    for (const p of l.produces) {
      if (p.kind === 'collection') {
        collectionStems.add(p.stem);
        if (!producerOf.has(p.stem)) producerOf.set(p.stem, l.name);
      } else if (p.kind === 'singleton') {
        if (!producerOf.has(p.stem)) producerOf.set(p.stem, l.name);
      }
      // map produces (p.kind === 'map') are per-element children; not registered
    }
  }

  // --- 2. Build nodes ---
  const nodes: GraphNode[] = [];

  // Input nodes
  for (const inp of def.inputs) {
    nodes.push({ id: inp.name, kind: 'input', label: inp.name });
  }

  // Step nodes — overlay state computed below
  for (const l of def.steps) {
    const node: GraphNode = {
      id: l.name,
      kind: 'step',
      label: l.title ?? l.name,
    };
    if (l.title !== undefined) node.title = l.title;
    if (l.description !== undefined) node.description = l.description;
    if (l.terminal) node.terminal = true;
    if (l.parallel !== undefined) node.parallel = l.parallel;
    if (l.model !== undefined) node.model = l.model;
    nodes.push(node);
  }

  // --- 3. Build edges ---
  const edges: GraphEdge[] = [];

  for (const l of def.steps) {
    for (const c of l.consumes) {
      // Resolve producer: look up c.stem in producerOf
      const producerNode = producerOf.get(c.stem) ?? `__dangling__${c.stem}`;

      // Skip self-edges (should never occur in a valid def, but guard gracefully)
      if (producerNode === l.name) continue;

      const edge: GraphEdge = {
        from: producerNode,
        to: l.name,
        stem: c.stem,
        mode: c.mode,
      };
      if (c.binder !== undefined) edge.binder = c.binder;
      if (c.mode === 'reduce' && c.suffix !== '') edge.suffix = c.suffix;
      edges.push(edge);
    }
  }

  // --- 4. Overlay: annotate nodes with live artifact state ---
  const hasOverlay = artifacts !== undefined && artifacts.length > 0;
  if (artifacts && artifacts.length > 0) {
    // Build a step name → StepDef map for cap lookup
    const stepMap = new Map<string, StepDef>(def.steps.map((l) => [l.name, l]));
    // Build a set of input names for membership test
    const inputNames = new Set<string>(def.inputs.map((i) => i.name));

    // Group artifacts for node lookup:
    //   - step nodes:  match by a.producer (= step name)
    //   - input nodes: match by a.path (= input name), since inputs have producer = 'human'
    const byProducer = new Map<string, ArtifactData[]>();
    const byPath = new Map<string, ArtifactData>();
    for (const a of artifacts) {
      const existing = byProducer.get(a.producer) ?? [];
      existing.push(a);
      byProducer.set(a.producer, existing);
      byPath.set(a.path, a);
    }

    for (const node of nodes) {
      // For input nodes, look up by path; for step nodes, look up by producer name.
      const nodeArts: ArtifactData[] =
        node.kind === 'input'
          ? (inputNames.has(node.id) && byPath.has(node.id) ? [byPath.get(node.id)!] : [])
          : (byProducer.get(node.id) ?? []);
      if (nodeArts.length === 0) {
        node.state = 'none';
        continue;
      }

      const step = stepMap.get(node.id);

      // Determine worst-state using priority: stalled > rejected > owed > skipped/retracted > green
      let worstState: GraphNodeState = 'green';
      let anyStalled = false;

      for (const a of nodeArts) {
        const producePat = step && produceOwning(step, a.path);
        const maxAttempts = step ? effectiveMaxAttempts(step, producePat) : 3;
        const maxSchema = step ? effectiveMaxSchemaFailures(step, producePat) : 5;
        const stallJ = isStalled(a, maxAttempts);
        const stallS = isSchemaStalled(a, maxSchema);
        if (stallJ || stallS) {
          anyStalled = true;
          worstState = 'stalled';
          break; // stalled is the worst; short-circuit
        }
      }

      if (!anyStalled) {
        for (const a of nodeArts) {
          if (a.acceptance === 'rejected') {
            worstState = 'rejected';
            break;
          }
        }
        if (worstState !== 'rejected') {
          for (const a of nodeArts) {
            if (a.acceptance === 'owed') {
              worstState = 'owed';
              break;
            }
          }
          if (worstState !== 'owed') {
            // §24: submitted (awaiting judge sign-off) ranks below owed — not a
            // producer debt — but above skipped/retracted/green, since it is not
            // yet usable by consumers. Without this branch a submitted artifact
            // falls through to the implicit "all green" case below.
            for (const a of nodeArts) {
              if (a.acceptance === 'submitted') {
                worstState = 'submitted';
                break;
              }
            }
            if (worstState !== 'submitted') {
              const allSkipped = nodeArts.every((a) => a.acceptance === 'skipped');
              const allRetracted = nodeArts.every((a) => a.acceptance === 'retracted');
              if (allSkipped) worstState = 'skipped';
              else if (allRetracted) worstState = 'retracted';
              // else: all green
            }
          }
        }
      }

      node.state = worstState;
      if (anyStalled) node.stalled = true;
    }
  }

  // --- 5. Sort for determinism ---
  nodes.sort((a, b) => a.id.localeCompare(b.id));
  edges.sort((a, b) => {
    const f = a.from.localeCompare(b.from);
    if (f !== 0) return f;
    const t = a.to.localeCompare(b.to);
    if (t !== 0) return t;
    return a.stem.localeCompare(b.stem);
  });

  return { def: def.name, nodes, edges, hasOverlay };
}

// ---- graph renderers ----------------------------------------------------------

const STATE_FILL_COLORS: Record<string, string> = {
  green: '#c8e6c9',
  owed: '#e0e0e0',
  rejected: '#ffcc80',
  stalled: '#ef9a9a',
  skipped: '#f5f5f5',
  retracted: '#eeeeee',
  submitted: '#fff59d',
};

function dotEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * Render a WorkflowGraph as a Graphviz DOT string.
 * Pure — no IO, no side effects. Deterministic (nodes/edges already sorted).
 */
export function graphToDot(g: WorkflowGraph): string {
  const lines: string[] = [];
  lines.push(`digraph "${dotEscape(g.def)}" {`);
  lines.push('  rankdir=LR;');
  lines.push('  node [fontname="Helvetica"];');
  lines.push('');

  // Collect dangling node ids from edges
  const danglingIds = new Set(
    g.edges
      .filter((e) => e.from.startsWith('__dangling__'))
      .map((e) => e.from),
  );

  // Emit dangling phantom nodes (before real nodes)
  for (const id of [...danglingIds].sort()) {
    const stem = id.slice('__dangling__'.length);
    lines.push(`  "${dotEscape(id)}" [label="(missing: ${dotEscape(stem)})", shape=plaintext, color=red];`);
  }

  // Emit real nodes
  for (const node of g.nodes) {
    const shape =
      node.kind === 'input' ? 'ellipse' : node.terminal ? 'doublecircle' : 'box';
    const attrs: string[] = [`shape=${shape}`, `label="${dotEscape(node.label)}"`];
    if (g.hasOverlay && node.state && node.state !== 'none') {
      const fillcolor = STATE_FILL_COLORS[node.state];
      const style =
        node.state === 'skipped' || node.state === 'retracted'
          ? '"filled,dashed"'
          : 'filled';
      attrs.push(`style=${style}`);
      if (fillcolor) attrs.push(`fillcolor="${fillcolor}"`);
    }
    lines.push(`  "${dotEscape(node.id)}" [${attrs.join(', ')}];`);
  }

  lines.push('');

  // Emit edges
  for (const edge of g.edges) {
    const edgeAttrs: string[] = [];
    if (edge.mode === 'map') {
      edgeAttrs.push(`label="map [${dotEscape(edge.binder ?? '$i')}]"`);
      edgeAttrs.push('style=dashed');
    } else if (edge.mode === 'reduce') {
      edgeAttrs.push(`label="reduce [*]${dotEscape(edge.suffix ?? '')}"`);
      edgeAttrs.push('style=bold');
    } else {
      edgeAttrs.push('style=solid');
    }
    const attrStr = edgeAttrs.length ? ` [${edgeAttrs.join(', ')}]` : '';
    lines.push(`  "${dotEscape(edge.from)}" -> "${dotEscape(edge.to)}"${attrStr};`);
  }

  lines.push('}');
  return lines.join('\n');
}

function mmdSafeId(id: string): string {
  if (id.startsWith('__dangling__')) {
    return 'dangling_' + id.slice('__dangling__'.length).replace(/[^a-zA-Z0-9]/g, '_');
  }
  return id.replace(/[^a-zA-Z0-9_]/g, '_');
}

function mmdEscape(s: string): string {
  return s.replace(/"/g, '#quot;').replace(/\r\n|\r|\n/g, '<br/>');
}

/**
 * Render a WorkflowGraph as a Mermaid flowchart string.
 * Pure — no IO, no side effects. Deterministic (nodes/edges already sorted).
 */
export function graphToMermaid(g: WorkflowGraph): string {
  const lines: string[] = [];
  lines.push('flowchart LR');

  // Collect dangling ids
  const danglingIds = new Set(
    g.edges.filter((e) => e.from.startsWith('__dangling__')).map((e) => e.from),
  );

  // Emit dangling phantom nodes
  for (const id of [...danglingIds].sort()) {
    const stem = id.slice('__dangling__'.length);
    const mid = mmdSafeId(id);
    lines.push(`  ${mid}["(missing: ${mmdEscape(stem)})"]`);
    lines.push(`  style ${mid} stroke:red`);
  }

  // Emit real nodes
  for (const node of g.nodes) {
    const mid = mmdSafeId(node.id);
    const lbl = mmdEscape(node.label);
    if (node.kind === 'input') {
      lines.push(`  ${mid}(("${lbl}"))`);
    } else if (node.terminal) {
      lines.push(`  ${mid}(["${lbl}"])`);
    } else {
      lines.push(`  ${mid}["${lbl}"]`);
    }
  }

  lines.push('');

  // Emit classDefs (only when overlay present)
  if (g.hasOverlay) {
    lines.push('  classDef green fill:#c8e6c9,stroke:#333;');
    lines.push('  classDef owed fill:#e0e0e0,stroke:#333;');
    lines.push('  classDef rejected fill:#ffcc80,stroke:#333;');
    lines.push('  classDef stalled fill:#ef9a9a,stroke:#333;');
    lines.push('  classDef skipped fill:#f5f5f5,stroke:#333,stroke-dasharray:5 5;');
    lines.push('  classDef retracted fill:#eeeeee,stroke:#333,stroke-dasharray:5 5;');
    lines.push('');
  }

  // Emit edges
  for (const edge of g.edges) {
    const from = mmdSafeId(edge.from);
    const to = mmdSafeId(edge.to);
    if (edge.mode === 'map') {
      lines.push(`  ${from} -->|"map [${mmdEscape(edge.binder ?? '$i')}]"| ${to}`);
    } else if (edge.mode === 'reduce') {
      lines.push(`  ${from} -->|"reduce [*]${mmdEscape(edge.suffix ?? '')}"| ${to}`);
    } else {
      lines.push(`  ${from} --> ${to}`);
    }
  }

  lines.push('');

  // Emit class assignments
  if (g.hasOverlay) {
    for (const node of g.nodes) {
      if (node.state && node.state !== 'none') {
        lines.push(`  class ${mmdSafeId(node.id)} ${node.state}`);
      }
    }
  }

  return lines.join('\n');
}

// ---- model checker (§check) ---------------------------------------------------
//
// A pure bounded BFS over the workflow state space. No store, no engine, no IO.
// A differential conformance test (test/check.test.ts) pins settleInMemory and
// applyOutcome to the real Engine field-by-field.

/**
 * Internal helper — mirrors Engine.applyOp field-spread EXACTLY.
 * The `reasons` thread is NOT maintained (irrelevant to reachability).
 * born-rejected (CAS race) omitted — single-threaded exploration.
 */
function applyOpInMemory(
  arts: Map<string, ArtifactData>,
  def: WorkflowDef,
  op: CascadeOp,
): void {
  if (op.kind === 'arm') {
    // Arm the handler: materialize each of its singleton/collection outputs as owed
    // if absent, or re-arm to owed if currently green (re-invalidation, D-C re-arm).
    const handlerStep = def.steps.find((l) => l.name === op.handlerStep);
    if (!handlerStep) return;
    for (const p of handlerStep.produces.filter((pp) => pp.kind === 'singleton')) {
      const existing = arts.get(p.stem);
      if (!existing) {
        arts.set(p.stem, {
          workflow: '',
          path: p.stem,
          producer: handlerStep.name,
          acceptance: 'owed',
          version: 0,
          reasons: [],
          judgmentRejects: 0,
          schemaRejects: 0,
        });
      } else if (existing.acceptance === 'green') {
        // Re-invalidation: H already fired once; re-arm it.
        arts.set(p.stem, { ...existing, acceptance: 'owed' });
      }
      // If owed or rejected already, no change needed (already a debt).
    }
    // Collection seals: same pattern on sealPath(stem).
    for (const p of handlerStep.produces.filter((pp) => pp.kind === 'collection')) {
      const sealKey = p.stem + '.sealed';
      const existing = arts.get(sealKey);
      if (!existing) {
        arts.set(sealKey, {
          workflow: '',
          path: sealKey,
          producer: handlerStep.name,
          acceptance: 'owed',
          version: 0,
          reasons: [],
          judgmentRejects: 0,
          schemaRejects: 0,
          sealOf: p.stem,
        });
      } else if (existing.acceptance === 'green') {
        arts.set(sealKey, { ...existing, acceptance: 'owed' });
      }
    }
    return;
  }
  const art = arts.get(op.path);
  if (!art) return;
  if (op.kind === 'rearm') {
    // mirrors Engine.applyOp rearm branch: acceptance → 'owed' + reopen reason.
    arts.set(op.path, {
      ...art,
      acceptance: 'owed',
      reasons: [
        ...art.reasons,
        { at: 0, action: 'reopen', kind: 'structural', by: 'engine', text: op.reason, fromVersion: art.version },
      ],
    });
    return;
  }
  if (op.kind === 'skip') {
    // mirrors Engine.applyOp skip branch: acceptance → 'skipped' + fingerprint.
    // §26.2: also mirrors the approvals-clear now applied on the engine side —
    // a submitted sibling auto-skipped out of a losing group must not carry a
    // stale partial sign-off into a later re-arm.
    const clearApprovals = art.acceptance === 'submitted' && art.approvals !== undefined;
    arts.set(op.path, {
      ...art,
      acceptance: 'skipped',
      ...(clearApprovals ? { approvals: undefined } : {}),
      fingerprint: computeFingerprint(arts, requiredInputs(def, arts, art)),
      reasons: [
        ...art.reasons,
        {
          at: 0,
          action: 'skip',
          kind: op.rejectKind ?? 'structural',
          by: 'engine',
          text: op.reason,
          fromVersion: art.version,
        },
      ],
    });
    return;
  }
  if (op.kind === 'pin') {
    // Pin: artifact stays green; fingerprint re-pointed to current input versions.
    // Does NOT change acceptance, does NOT bump version, does NOT reset stall counters.
    const req = requiredInputs(def, arts, art);
    arts.set(op.path, {
      ...art,
      fingerprint: computeFingerprint(arts, req),
      reasons: [
        ...art.reasons,
        {
          // E-PURITY: the pure in-memory twin (applyOpInMemory / settleInMemory) must not
          // read wall-clock time.  reason.at is non-semantic in the model layer — the
          // conformance test compares cascade state (acceptance/version/fingerprint), not
          // reasons — so a deterministic sentinel (0) keeps model.ts clock-free.
          at: 0,
          action: 'pinned',
          kind: 'structural',
          by: 'engine',
          text: op.reason,
          fromVersion: art.version,
        },
      ],
    });
    return;
  }
  // reject and retract
  const acceptance: Acceptance = op.kind === 'reject' ? 'rejected' : 'retracted';
  const newArt: ArtifactData = { ...art, acceptance };
  // §24 §4.3: mirrors Engine.applyOp — a cascade reject off `submitted` discards
  // the sign-off ledger (see engine.ts applyOp for the full rationale).
  if (art.acceptance === 'submitted' && art.approvals !== undefined) {
    newArt.approvals = undefined;
  }
  if (op.kind === 'reject' && op.held) {
    // Append a reason entry with kind='invalidated-irreversible' to mark this as held.
    // The held condition is detected by isHeld() via the last reasons entry's kind.
    newArt.reasons = [
      ...art.reasons,
      {
        // E-PURITY sentinel — same reasoning as the pin case above: reason.at is
        // non-semantic in the model layer; 0 keeps model.ts clock-free.
        at: 0,
        action: 'reject',
        kind: 'invalidated-irreversible',
        by: 'engine',
        text: op.reason,
        fromVersion: art.version,
      },
    ];
  }
  arts.set(op.path, newArt);
}

/**
 * Pure in-memory fixpoint: mirror Engine.settle() without any store or IO.
 * Clones `arts`, materializes pendingOwed, applies every maintainDecisions op,
 * repeats until no more changes. Throws on non-convergence (>1000 iterations),
 * matching the engine's guard. The conformance test pins this to the real Engine.
 */
export function settleInMemory(
  def: WorkflowDef,
  arts: Map<string, ArtifactData>,
): Map<string, ArtifactData> {
  const limit = 1000;
  for (let i = 0; i < limit; i++) {
    const owed = pendingOwed(def, arts);
    for (const a of owed) arts.set(a.path, a);

    const ops = maintainDecisions(def, arts);
    if (owed.length === 0 && ops.length === 0) return arts;
    for (const op of ops) {
      applyOpInMemory(arts, def, op);
    }
  }
  throw new Error(`settleInMemory did not converge (possible cascade cycle)`);
}

/** Internal: seed only input states reachable through Engine's schema-checked provide. */
function seedArts(def: WorkflowDef, assumeProvided = false): {
  arts: Map<string, ArtifactData>;
  inputSchemaValidityUnknown: boolean;
} {
  const arts = new Map<string, ArtifactData>();
  let inputSchemaValidityUnknown = false;
  for (const input of def.inputs) {
    // seedOwed=false → seed green (version 1); seedOwed=true → seed owed (version 0)
    // An assumed provide must have a concrete schema-valid object, just as
    // createInstance/provideInput require. An absent sampled witness is not a
    // proof that an arbitrary schema has no valid value.
    // This function's own default stays false; the `owenloop check` CLI command
    // now passes assumeProvided: true by default (its `--strict-inputs` flag
    // passes false to restore this owed-start behavior) — see CheckOptions.
    const witness = input.seedOwed && assumeProvided
      ? collectionValueWitnesses(input.schema) : undefined;
    if (witness && witness.valid === undefined && !witness.validClassKnown) {
      inputSchemaValidityUnknown = true;
    }
    const seedGreen = !input.seedOwed || witness?.valid !== undefined;
    arts.set(input.name, {
      workflow: '',
      path: input.name,
      producer: input.producer,
      acceptance: seedGreen ? 'green' : 'owed',
      version: seedGreen ? 1 : 0,
      reasons: [],
      judgmentRejects: 0,
      schemaRejects: 0,
      ...(witness?.valid !== undefined ? { value: witness.valid } : {}),
    });
  }
  return { arts: settleInMemory(def, arts), inputSchemaValidityUnknown };
}

/** @internal Eligible outcomes for focused checker/runtime conformance tests; not a package-root API. */
export function eligibleOutcomes(
  def: WorkflowDef,
  arts: Map<string, ArtifactData>,
  firing: Firing,
  opts: { modifier?: string } = {},
): CheckStep['outcome'][] {
  return firingOutcomes(def, arts, firing, opts.modifier);
}

function firingOutcomes(
  def: WorkflowDef,
  arts: Map<string, ArtifactData>,
  firing: Firing,
  modifier: string | undefined,
  checkedWitnesses?: SingletonWitnesses,
): CheckStep['outcome'][] {
  if ((firing as Partial<MemberRetractFiring>).modelTransition === 'member-retract') {
    return ['retract'];
  }

  const step = def.steps.find((l) => l.name === firing.step);
  if (!step) return ['green'];

  // §24: a judge firing's own verdict is against the judged stem, not against a
  // produce of its own (judge steps declare `produces: []`). Model the two verbs
  // the judge Step Agent can issue (green/reject, Q2) as their own outcomes, entirely
  // separate from the producer-outcome branches below.
  if (step.judges) {
    // §26: if this is the last pending judge and approving would flip the
    // judged stem green, a group refusal (if any) preempts 'judge-approve'
    // exactly like the real engine's judge-actor branch (groupCasCheck runs
    // before the artifact is landed green).
    const judgedStem = step.judges;
    const judgedArt = arts.get(judgedStem);
    if (judgedArt?.acceptance === 'submitted') {
      const jName = judgeNameOf(step);
      const approvals = { ...(judgedArt.approvals ?? {}), [jName]: judgedArt.version };
      const judgeNames = activeJudgesForStem(def, judgedStem, modifier).map((judge) => judge.name);
      const allApproved = judgeNames.every((jn) => approvals[jn] === judgedArt.version);
      if (allApproved && groupWouldReject(def, arts, judgedStem)) {
        return ['group-reject', 'judge-reject'];
      }
    }
    return ['judge-approve', 'judge-reject'];
  }

  // M2: a `calls:` firing is the machine handing off to a child instance, not a
  // worker order. The only outcome the PARENT def can observe is the child's
  // terminal completion cascading up as a green on the calls artifact while
  // exposing the child's declared output. None of the worker-verb outcomes
  // apply: there is no worker to schema-reject a value, no
  // consumer to judgment-reject (a calls: step declares `consumes: []`), and a
  // calls: produce may carry neither `judges:` nor `group:` (rejected by
  // `buildStep`). Modeling only the green keeps the successor set faithful to
  // what the engine can actually do here.
  if (isCallStep(step)) return ['green'];

  const outPath = firing.outputs[0] ?? '';
  const el = parseElement(outPath);
  const isMember = !!el && el.suffix === '';

  const outcomes: CheckStep['outcome'][] = [];
  // A mixed producer commits its singleton outputs separately from collection
  // emit/seal, in either order on the same run. `plainOutputs()` lists those
  // singletons before the seal, so only the seal is the collection verb.
  if (!el && collectionProduces(step).some((produce) => outPath === sealPath(produce.stem))) {
    // collection producer's actual seal output — emit-seal path
    outcomes.push('emit-seal');
    return outcomes;
  }

  // §26: if committing this output green would violate its group's
  // exactlyOne/atMostOne exclusivity (a sibling already won), the engine
  // refuses the commit — model 'group-reject' instead of 'green' so the
  // checker explores the real refusal path rather than an impossible green.
  // A judged produce's actual green-moment is judge-approve (handled above),
  // so this only applies to a plain (non-judged) producer output.
  const hasJudges = activeJudgesForStem(def, outPath, modifier).length > 0;
  const groupRejectsGreen = !hasJudges && outPath !== '' && groupWouldReject(def, arts, outPath);
  const produce = produceOwning(step, outPath);
  const witnesses = checkedWitnesses ?? (produce && singletonValueWitnesses(def, produce, modifier));
  if (groupRejectsGreen) {
    outcomes.push('group-reject');
  } else if (!witnesses || witnesses.green) {
    // Value-dependent commits need a concrete payload accepted by both guards.
    outcomes.push('green');
  }

  // Model step-produced green consume targets here. Runtime authority also
  // permits rejecting a human-provided consumed input, but the corresponding
  // human reprovide transition is outside this finite checker graph.
  if (rejectableFiringInputs(def, arts, firing).length > 0) {
    outcomes.push('judgment-reject');
  }

  // green() checks plain produce-group exclusion before schema/bind validation.
  // A refusal also needs a concrete payload. A schema-valid payload alone
  // does not prove that bind validation can reject it.
  if (!groupRejectsGreen && witnesses?.refusal) {
    outcomes.push('schema-reject');
  }
  // skip is valid for any non-retracted output (producer can route dead branch)
  outcomes.push('skip');
  // retract only for bare collection members
  if (isMember) outcomes.push('retract');
  return outcomes;
}

/** Concrete built inputs this consumer can reject under Engine.assertAuthority. */
function rejectableFiringInputs(def: WorkflowDef, arts: ArtifactMap, firing: Firing): string[] {
  const step = def.steps.find((candidate) => candidate.name === firing.step);
  if (!step || step.judges !== undefined) return [];
  return [...new Set(firing.inputs)].filter((path) => {
    const art = arts.get(path);
    if (!art || art.producer === 'human'
      || (art.acceptance !== 'green' && art.acceptance !== 'submitted')) return false;
    const stem = parseElement(path)?.stem ?? sealStem(path) ?? path;
    return step.consumes.some((consume) => consume.stem === stem || consume.stem === path);
  });
}

/**
 * §26: the checker-side twin of `Engine.groupCasCheck` — would committing
 * `path` as green violate its produce-group's exactlyOne/atMostOne contract?
 * Same rule: refuse iff a *different* sibling in the group is already green.
 * `atLeastOne` groups never refuse.
 */
function groupWouldReject(def: WorkflowDef, arts: Map<string, ArtifactData>, path: string): boolean {
  return groupBlockingWinner(def, arts, path) !== undefined;
}

/** Legacy one-step conformance helper. modelCheck uses collection leases instead. */
function applyEmitSeal(
  def: WorkflowDef,
  arts: Map<string, ArtifactData>,
  firing: Firing,
  maxCollectionSize: number,
): Array<Map<string, ArtifactData>> {
  const step = def.steps.find((l) => l.name === firing.step);
  if (!step) return [];
  const stem = collectionProduces(step).find((produce) =>
    firing.outputs.includes(sealPath(produce.stem)))?.stem;
  if (!stem) return [];
  const sealP = sealPath(stem);
  const sealArt = arts.get(sealP);
  if (!sealArt) return [];

  const fp = computeFingerprint(arts, firing.inputs);
  const results: Array<Map<string, ArtifactData>> = [];

  for (let count = 0; count <= maxCollectionSize; count++) {
    const next = new Map(arts);
    // determine starting index from existing members
    let nextIdx = 0;
    for (const a of arts.values()) {
      const el = parseElement(a.path);
      if (el && el.stem === stem && el.suffix === '') nextIdx = Math.max(nextIdx, el.index + 1);
    }
    for (let j = 0; j < count; j++) {
      const p = elementPath(stem, nextIdx + j);
      next.set(p, {
        workflow: '',
        path: p,
        producer: firing.step,
        acceptance: 'green',
        version: 1,
        fingerprint: fp,
        reasons: [],
        judgmentRejects: 0,
        schemaRejects: 0,
      });
    }
    // seal it
    next.set(sealP, {
      ...sealArt,
      acceptance: 'green',
      version: sealArt.version + 1,
      fingerprint: fp,
    });
    results.push(settleInMemory(def, next));
  }
  return results;
}

/** A model-only open collection run. The live engine keeps this in its task table. */
/** @internal Checker-only task state; not a package-root API. */
export interface CollectionLease {
  step: string;
  key: string;
  /** First stem remains for internal single-collection conformance callers. */
  stem: string;
  /** All seals owed by this one claimed run, in declaration order. */
  stems?: string[];
  inputs: string[];
  fingerprint: Fingerprint;
}

/** @internal Checker-only combined artifact/task state; not a package-root API. */
export interface CollectionCheckState {
  arts: Map<string, ArtifactData>;
  leases: CollectionLease[];
  modifier?: string;
  /** Selected by an accepted submission; routing changes only on final approval. */
  pendingModifiers?: Record<string, string>;
}

function clonePendingModifiers(pending?: Record<string, string>): Record<string, string> {
  return Object.assign(Object.create(null) as Record<string, string>, pending);
}

/** One bounded sample for a concatenation of ASCII atoms, + and {n}. */
function sampleLinearPattern(pattern: string, minLength: number): string | undefined {
  const atom = /(?:\[([A-Za-z0-9_.-]+)\]|\\([./-])|([A-Za-z0-9_:/-]))(?:\{([1-9][0-9]{0,2})\}|(\+))?/y;
  let value = '';
  let extendAt = -1;
  while (atom.lastIndex < pattern.length) {
    const match = atom.exec(pattern);
    if (!match) return undefined;
    const char = match[1]?.[0] ?? match[2] ?? match[3]!;
    const count = Number(match[4] ?? 1);
    if (value.length + count > 128) return undefined;
    if (match[5]) extendAt = value.length;
    value += char.repeat(count);
  }
  if (value.length >= minLength) return value;
  if (extendAt === -1) return undefined;
  return value.slice(0, extendAt) + value[extendAt]!.repeat(minLength - value.length) + value.slice(extendAt);
}

function sampleStringPattern(pattern: string, minLength: number): string | undefined {
  if (pattern.length > 256 || !pattern.startsWith('^') || !pattern.endsWith('$')
    || !Number.isSafeInteger(minLength) || minLength > 128) return undefined;
  const body = pattern.slice(1, -1);
  if (!body.startsWith('(')) return sampleLinearPattern(body, minLength);
  if (!body.endsWith(')') || (body.startsWith('(?') && !body.startsWith('(?:'))) return undefined;

  // The validator will try earlier branches against the new candidate too.
  // Admit only fixed-width atoms and unquantified groups, with at most seven
  // choices across all levels. Sample flat branches of the outer group.
  let start = body.startsWith('(?:') ? 3 : 1;
  let depth = 0;
  let separators = 0;
  let inClass = false;
  const branches: string[] = [];
  for (let i = start; i < body.length - 1; i++) {
    const char = body[i]!;
    if (char === '\\') {
      if (++i === body.length - 1 || !'./-|()[]\\'.includes(body[i]!)) return undefined;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
    } else if (char === '(') {
      depth++;
      if (body.startsWith('(?:', i)) i += 2;
    } else if (char === ')') {
      if (depth === 0) return undefined;
      depth--;
    } else if (char === '|') {
      if (++separators > 7) return undefined;
      if (depth === 0) {
	branches.push(body.slice(start, i));
	start = i + 1;
      }
    } else if (!/[A-Za-z0-9_:/-]/.test(char)) {
      return undefined;
    }
  }
  if (depth !== 0 || inClass || branches.length === 0) return undefined;
  branches.push(body.slice(start, -1));
  for (const branch of branches) {
    const candidate = sampleLinearPattern(branch, minLength);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

/** Bounded concrete JSON candidates, shared by collection and singleton guards. */
function schemaValueCandidates(schema: JsonSchema | undefined, includePrimitives = false): {
  candidates: unknown[];
  additionalSamples: unknown[];
} {
  // Width and depth alone are not a resource bound: four items at every nested
  // array level would allocate exponentially. Exhaustion leaves this class
  // unsampled; the caller must report incomplete coverage.
  let remainingSampleNodes = 1_024;
  let sampleBudgetExhausted = false;
  let sawUnionSiblings = false;
  let useUnionSiblings = false;
  let sawPatternSample = false;
  let usePatternSamples = false;
  let sawLargerArray = false;
  let useLargerArrays = false;
  // Keep overlapping schemas as shallow layers. Only look up properties and
  // items we actually sample, even if an optional subtree is very deep.
  const sample = (parts: Array<JsonSchema | undefined>, depth: number): unknown => {
    if (depth > 16 || remainingSampleNodes-- <= 0) {
      sampleBudgetExhausted = true;
      return undefined;
    }
    const layers = parts.filter((part): part is Record<string, unknown> =>
      part !== undefined && typeof part !== 'boolean');
    if (layers.length === 0) return parts.find((part) => part !== undefined) === false ? undefined : {};
    if (useUnionSiblings && parts.includes(false)) return undefined;
    const shape = layers.length === 1 ? layers[0]! : Object.assign({}, ...layers) as Record<string, unknown>;
    if ('const' in shape) return shape.const;
    const values = shape.enum;
    if (Array.isArray(values) && values.length > 0) return values[0];
    const union = shape.anyOf ?? shape.oneOf;
    if (Array.isArray(union) && union.length > 0) {
      const keyword = shape.anyOf === union ? 'anyOf' : 'oneOf';
      const first = union[0] as JsonSchema;
      if (layers.length > 1 || Object.keys(shape).some((key) => key !== keyword)) {
	sawUnionSiblings = true;
	if (useUnionSiblings) {
	  const siblings = [...layers];
	  const owner = layers.map((layer) => layer[keyword]).lastIndexOf(union);
	  const rest = { ...layers[owner] };
	  delete rest[keyword];
	  siblings[owner] = rest;
	  return sample([...siblings, first], depth + 1);
	}
      }
      return sample([first], depth + 1);
    }
    const type = Array.isArray(shape.type) ? shape.type[0] : shape.type;
    if (type === 'string') {
      const minLength = typeof shape.minLength === 'number' ? Math.max(1, shape.minLength) : 1;
      const fallback = 'x'.repeat(Math.min(minLength, 32));
      const strings = ['x', 'E1', 'C1', 'S1', 'SC1', 'U1', 'F1', 'R1', '1', '2026-01-01'];
      if (typeof shape.pattern === 'string') {
	try {
	  const pattern = new RegExp(shape.pattern);
	  const matching = strings.find((value) => value.length >= minLength && pattern.test(value));
	  if (matching !== undefined) return matching;
	} catch { /* The validator below remains authoritative. */ }
	const patterned = sampleStringPattern(shape.pattern, minLength);
	if (patterned !== undefined && patterned !== fallback) {
	  sawPatternSample = true;
	  if (usePatternSamples) return patterned;
	}
      }
      return fallback;
    }
    if (type === 'integer' || type === 'number') return typeof shape.minimum === 'number' ? shape.minimum : 1;
    if (type === 'boolean') return true;
    if (type === 'null') return null;
    if (type === 'array') {
      // One concrete nonempty value can reveal downstream structure. This is
      // never a claim about arbitrary collection widths or schema values:
      // every completed candidate is checked by the runtime validator below.
      const count = typeof shape.minItems === 'number' ? shape.minItems : 0;
      if (!Number.isSafeInteger(count) || count < 0) return [];
      if (count > 4) {
	// Keep recursive item synthesis at four. For moderate minima, a
	// sequence of small integers can satisfy the ordinary runtime schema
	// without multiplying nested objects, enum values or string literals.
	if (count > 32 || count > remainingSampleNodes) return [];
	if (!useLargerArrays) {
	  sawLargerArray = true;
	  return [];
	}
	remainingSampleNodes -= count;
	return Array.from({ length: count }, (_, index) => index);
      }
      const items = (useUnionSiblings ? layers : [shape]).map((layer) => layer.items as JsonSchema | undefined);
      const values: unknown[] = [];
      for (let i = 0; i < count; i++) {
	const value = sample(items, depth + 1);
	if (value === undefined) return undefined;
	values.push(value);
      }
      return values;
    }
    const object: Record<string, unknown> = {};
    const propertyParts = (name: string) => layers.map((layer) => {
      const props = layer.properties;
      return props && typeof props === 'object' && Object.hasOwn(props, name)
	? (props as Record<string, JsonSchema>)[name] : undefined;
    });
    // The branch-only pass keeps the established conditional override. The
    // sibling-aware pass needs the required names from every applicable layer.
    for (const layer of useUnionSiblings ? layers : [shape]) {
      if (!Array.isArray(layer.required)) continue;
      for (const name of layer.required) {
	if (sampleBudgetExhausted) return undefined;
	if (typeof name === 'string' && !Object.hasOwn(object, name)) {
	  const value = sample(propertyParts(name), depth + 1);
	  if (value === undefined) return undefined;
	  object[name] = value;
	}
      }
    }
    if (Array.isArray(shape.allOf)) {
      for (const branch of shape.allOf) {
	if (typeof branch !== 'object' || branch === null || Array.isArray(branch)) continue;
	const conditional = branch as Record<string, unknown>;
	if (conditional.if !== undefined) {
	  if (!validateValue(conditional.if as JsonSchema, object).valid) continue;
	  const then = conditional.then;
	  if (typeof then !== 'object' || then === null || Array.isArray(then)) continue;
	  const thenProps = (then as Record<string, unknown>).properties;
	  if (typeof thenProps !== 'object' || thenProps === null || Array.isArray(thenProps)) continue;
	  for (const [name, hints] of Object.entries(thenProps)) {
	    if (Object.prototype.hasOwnProperty.call(object, name)) {
	      const value = sample([...propertyParts(name), hints as JsonSchema], depth + 1);
	      // Earlier hints may already have changed whether the condition
	      // holds. Keep the concrete field if this hint yields no value.
	      if (value !== undefined) object[name] = value;
	    }
	  }
	} else {
	  const part = sample([branch as JsonSchema], depth + 1);
	  if (part && typeof part === 'object' && !Array.isArray(part)) Object.assign(object, part);
	}
      }
    }
    return object;
  };

  const generated = sample([schema], 0);
  const generatedComplete = !sampleBudgetExhausted && generated !== undefined;
  let combined: unknown;
  if (sawUnionSiblings && !sampleBudgetExhausted) {
    useUnionSiblings = true;
    const candidate = sample([schema], 0);
    if (!sampleBudgetExhausted) combined = candidate;
  }
  const additionalSamples: unknown[] = [];
  // A different field in a union can make the unmodified string valid. Keep
  // the original samples and build this alternative within the same node budget.
  if (sawPatternSample && !sampleBudgetExhausted) {
    usePatternSamples = true;
    const candidate = sample([schema], 0);
    if (!sampleBudgetExhausted && candidate !== undefined) additionalSamples.push(candidate);
  }
  if (sawLargerArray && !sampleBudgetExhausted) {
    useLargerArrays = true;
    // Retain concrete witnesses for any patterned or union-shaped siblings.
    usePatternSamples = true;
    useUnionSiblings = true;
    const candidate = sample([schema], 0);
    if (!sampleBudgetExhausted && candidate !== undefined) additionalSamples.push(candidate);
  }

  const candidates: unknown[] = [
    {},
    { ok: true }, { ok: false }, { url: 'x' }, { value: 'x' },
    { n: 1 }, { value: 1 }, { items: [] },
  ];
  if (generatedComplete && (includePrimitives
    || (generated !== null && typeof generated === 'object' && !Array.isArray(generated)))) {
    candidates.unshift(generated);
  }
  if (includePrimitives) {
    // Singleton binding varies the first 16 candidates. Keep all original
    // object seeds ahead of the new one and within that window.
    if (combined !== undefined) candidates.push(combined);
    candidates.push(null, false, true, 0, 1, '', 'x', []);
  }
  if (generatedComplete && generated !== null && typeof generated === 'object' && !Array.isArray(generated)) {
    const object = generated as Record<string, unknown>;
    for (const key of Object.keys(object)) {
      const omitted = { ...object };
      delete omitted[key];
      candidates.push(omitted, { ...object, [key]: null });
    }
  }
  // Collection callers use only the first accepted object. Preserve their
  // existing choice, including an omission or null variant if it validates.
  if (!includePrimitives && combined !== null && typeof combined === 'object' && !Array.isArray(combined)) {
    candidates.push(combined);
  }
  return { candidates, additionalSamples };
}

/**
 * A collection schema constrains each emit item, not the seal. Candidate
 * discovery is sampled; absence of a witness is proved only for false (no
 * accepted JSON) and true/{} (no rejected JSON).
 */
/** @internal Concrete candidate values for differential checker/runtime tests. */
export function collectionValueWitnesses(schema: JsonSchema | undefined): {
  valid?: Record<string, unknown>;
  invalid?: Record<string, unknown>;
  validClassKnown: boolean;
  invalidClassKnown: boolean;
} {
  if (schema === undefined) return { valid: {}, validClassKnown: true, invalidClassKnown: true };
  let valid: Record<string, unknown> | undefined;
  let invalid: Record<string, unknown> | undefined;
  const { candidates, additionalSamples } = schemaValueCandidates(schema);
  candidates.push(...additionalSamples);
  for (const value of candidates) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const object = value as Record<string, unknown>;
    if (validateValue(schema, value).valid) {
      if (valid === undefined) valid = object;
    } else if (invalid === undefined) invalid = object;
    if (valid !== undefined && invalid !== undefined) break;
  }
  const universal = schema === true || (schema !== false && Object.keys(schema).length === 0);
  return {
    valid, invalid,
    validClassKnown: valid !== undefined || schema === false,
    invalidClassKnown: invalid !== undefined || universal,
  };
}

/** Mirror the runtime bind preflight: every segment must be an own object key. */
function boundCandidate(def: WorkflowDef, produce: ProducePattern, value: unknown): {
  accepted: boolean;
  modifier?: string;
} {
  const bind = produce.bind;
  if (!bind) return { accepted: true };
  let selected: unknown = value;
  for (const key of bind.from.split('.')) {
    if (selected === null || typeof selected !== 'object' || Array.isArray(selected)
      || !Object.prototype.hasOwnProperty.call(selected, key)) return { accepted: false };
    selected = (selected as Record<string, unknown>)[key];
  }
  if (bind.to !== 'modifier') return { accepted: true };
  if (typeof selected !== 'string' || !(def.modifiers ?? []).includes(selected)) return { accepted: false };
  return { accepted: true, modifier: selected };
}

/** A bind-shaped JSON object, used only after the real schema accepts it. */
function bindCandidate(path: string, leaf: unknown): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let cursor = root;
  const keys = path.split('.');
  for (const key of keys.slice(0, -1)) {
    const child: Record<string, unknown> = {};
    cursor[key] = child;
    cursor = child;
  }
  cursor[keys[keys.length - 1]!] = leaf;
  return root;
}

/** Replace a bound leaf without discarding the other schema-required fields. */
function bindVariant(base: unknown, path: string, leaf: unknown): Record<string, unknown> | undefined {
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return undefined;
  const root = { ...base } as Record<string, unknown>;
  let cursor = root;
  const keys = path.split('.');
  for (const key of keys.slice(0, -1)) {
    const child = cursor[key];
    if (child === null || typeof child !== 'object' || Array.isArray(child)) return undefined;
    const copy = { ...child } as Record<string, unknown>;
    cursor[key] = copy;
    cursor = copy;
  }
  cursor[keys[keys.length - 1]!] = leaf;
  return root;
}

type SingletonWitnesses = {
  green: boolean;
  refusal: boolean;
  schemaValidClassKnown: boolean;
  schemaRefusalClassKnown: boolean;
  greenClassKnown: boolean;
  bindRefusal: boolean;
  acceptedModifiers: Array<string | undefined>;
};

/** Concrete singleton commit classes; no declaration alone creates a branch. */
function singletonValueWitnesses(def: WorkflowDef, produce: ProducePattern, modifier?: string): SingletonWitnesses {
  const schema = produce.schema;
  const bind = produce.bind;
  if (schema === undefined && bind === undefined) {
    return { green: true, refusal: false, schemaValidClassKnown: true,
      schemaRefusalClassKnown: true, greenClassKnown: true, bindRefusal: false,
      acceptedModifiers: [undefined] };
  }
  const { candidates, additionalSamples } = schemaValueCandidates(schema, true);
  if (bind) {
    // A bare bind-shaped object often omits another required schema field.
    // Vary the bound leaf in a bounded set of complete sampled objects too;
    // the runtime validator below remains the acceptance authority.
    const leaves = bind.to === 'modifier'
      ? [...(def.modifiers ?? []), '__invalid_modifier__'] : [null];
    const addBindVariants = (base: unknown): void => {
      for (const leaf of leaves) {
	const variant = bindVariant(base, bind.from, leaf);
	if (variant !== undefined) candidates.push(variant);
      }
    };
    for (const base of candidates.slice(0, 16)) addBindVariants(base);
    candidates.unshift(bindCandidate(bind.from, bind.to === 'modifier'
      ? (modifier ?? def.modifiers?.[0] ?? 'x') : null));
    for (const name of def.modifiers ?? []) candidates.push(bindCandidate(bind.from, name));
    candidates.push(bindCandidate(bind.from, '__invalid_modifier__'));
    for (const sample of additionalSamples) {
      candidates.push(sample);
      addBindVariants(sample);
    }
  } else {
    candidates.push(...additionalSamples);
  }
  let green = false;
  let refusal = false;
  let schemaValid = false;
  let schemaRefusal = false;
  let bindRefusal = false;
  const acceptedModifiers = new Set<string | undefined>();
  for (const value of candidates) {
    // Without a bind, every schema-valid value represents the same green
    // transition. Once both classes are witnessed, later samples add nothing.
    if (!bind && schemaValid && schemaRefusal) break;
    if (schema !== undefined && !validateValue(schema, value).valid) {
      refusal = true;
      schemaRefusal = true;
      continue;
    }
    schemaValid = true;
    const bound = boundCandidate(def, produce, value);
    if (!bound.accepted) {
      refusal = true;
      bindRefusal = true;
    }
    else {
      green = true;
      acceptedModifiers.add(bound.modifier);
    }
  }
  return {
    green, refusal,
    schemaValidClassKnown: schemaValid || schema === false,
    schemaRefusalClassKnown: schemaRefusal || schema === undefined || schema === true
      || (schema !== false && Object.keys(schema).length === 0),
    greenClassKnown: green || schema === false,
    bindRefusal, acceptedModifiers: [...acceptedModifiers],
  };
}

/** @internal Checker key includes the open collection task. */
export function collectionCheckKey(def: WorkflowDef, state: CollectionCheckState): string {
  const leases = state.leases.map((lease) => ({
    step: lease.step,
    key: lease.key,
    stems: lease.stems ?? [lease.stem],
    inputs: lease.inputs.map((path) => [
      path,
      isGreen(state.arts.get(path)) && state.arts.get(path)?.version === lease.fingerprint[path]
	? 'current' : 'moved',
    ]),
  })).sort((a, b) => a.step.localeCompare(b.step) || a.key.localeCompare(b.key));
  // A rejected/skipped/cascaded submission can leave a stale pending choice.
  // Only a submitted artifact can reach final judge approval, and a later
  // submission replaces its pending value, so stale entries are inert.
  const pending = Object.entries(state.pendingModifiers ?? {})
    .filter(([path]) => state.arts.get(path)?.acceptance === 'submitted')
    .sort((a, b) => a[0].localeCompare(b[0]));
  return `${canonicalKey(def, state.arts)}|modifier:${JSON.stringify(state.modifier ?? null)}`
    + `|pending:${JSON.stringify(pending)}`
    + `|leases:${JSON.stringify(leases)}`;
}

/** @internal One visible action by an open collection producer. */
export function collectionLeaseSuccessors(
  def: WorkflowDef,
  state: CollectionCheckState,
  lease: CollectionLease,
  maxCollectionSize: number,
  modifier?: string,
  witnessesForSchema = collectionValueWitnesses,
): Array<{ state: CollectionCheckState; step: CheckStep }> {
  const step = def.steps.find((candidate) => candidate.name === lease.step);
  if (!step) return [];
  if (collectionProduces(step).length > 1 && lease.stems === undefined) {
    throw new Error(`multi-collection checker lease for '${step.name}' must enumerate its owed stems`);
  }
  const stems = lease.stems ?? [lease.stem];
  const sealPaths = stems.map(sealPath);
  if (sealPaths.some((path) => !state.arts.has(path))) return [];
  const withoutLease = state.leases.filter((candidate) => candidate !== lease);
  const result: Array<{ state: CollectionCheckState; step: CheckStep }> = [];
  // applyOutcome already returns a fixpoint. Only settle the transitions built here.
  const addSettledMove = (
    outcome: CheckStep['outcome'], arts: Map<string, ArtifactData>,
    leases = state.leases, count?: number, path?: string,
    routing = state.modifier ?? modifier, pending = state.pendingModifiers,
    selectedModifier?: string,
  ): void => {
    result.push({
      state: { arts, leases, modifier: routing,
	pendingModifiers: pending },
      step: { step: lease.step, key: lease.key, outcome,
	...(count === undefined ? {} : { count }), ...(path === undefined ? {} : { path }),
	...(selectedModifier === undefined ? {} : { selectedModifier }) },
    });
  };

  // `close()` always releases the task. It may be the only live action after a
  // seal, a human intervention, or an input move.
  addSettledMove('collection-close', settleInMemory(def, new Map(state.arts)), withoutLease);

  const singletonPaths = singletonProduces(step)
    .map((produce) => produce.stem)
    // An open run may commit the same singleton again after it is green or
    // submitted. That bumps its version and may invalidate downstream work.
    .filter((path) => state.arts.has(path));

  // skip() checks producer authority, not the run's input CAS, and leaves a
  // claimed task open. Both seals and singleton outputs can be skipped even
  // when the claimed run's inputs have moved.
  for (const path of [...sealPaths, ...singletonPaths]) {
    const firing: Firing = { step: lease.step, key: lease.key, inputs: lease.inputs, outputs: [path] };
    for (const arts of applyOutcome(def, state.arts, firing, 'skip',
      { maxCollectionSize, modifier: state.modifier ?? modifier })) {
      addSettledMove('skip', arts, state.leases, undefined, path);
    }
  }

  // Ordinary consumer rejection follows the consume edge, not the run's
  // submission CAS. It remains legal after sealing or an input version move,
  // including for collection-only producers. Enumerate each target once,
  // independently of the number of singleton outputs on this run.
  const consumer: Firing = {
    step: lease.step, key: lease.key, inputs: lease.inputs, outputs: sealPaths,
  };
  for (const rejectPath of rejectableFiringInputs(def, state.arts, consumer)) {
    for (const arts of applyOutcome(def, state.arts, consumer, 'judgment-reject',
      { maxCollectionSize, modifier: state.modifier ?? modifier, rejectPath })) {
      addSettledMove('judgment-reject', arts, state.leases, undefined, rejectPath);
    }
  }

  const stale = lease.inputs.some((path) =>
    !isGreen(state.arts.get(path)) || state.arts.get(path)?.version !== lease.fingerprint[path]);
  if (stale) {
    // The worker may attempt green() on a singleton or emit()/seal() on the
    // collection. Each CAS-refused verb born-rejects its OWN target and releases
    // the same run; the alternative targets have distinct artifact effects.
    for (const path of [...sealPaths, ...singletonPaths]) {
      const target = state.arts.get(path);
      if (!target) continue;
      // A plain singleton's group refusal precedes the runtime CAS check.
      // It leaves the open run and the already-settled loser untouched.
      if (!sealPaths.includes(path)
	  && activeJudgesForStem(def, path, state.modifier ?? modifier).length === 0
	  && groupWouldReject(def, state.arts, path)) {
	addSettledMove('group-reject', settleInMemory(def, new Map(state.arts)), state.leases, undefined, path);
	continue;
      }
      const next = new Map(state.arts);
      next.set(path, {
	...target, acceptance: 'rejected',
	reasons: [...target.reasons, {
	  at: 0, action: 'born-rejected', kind: 'structural', by: 'engine',
	  text: 'input moved during collection run', fromVersion: target.version,
	}],
      });
      addSettledMove('collection-born-reject', settleInMemory(def, next), withoutLease, undefined, path);
    }
    return result;
  }

  // A mixed producer owns its singleton outputs on this SAME run. Runtime may
  // green/skip/reject one before or after any emit(), including after sealing;
  // there is no enforced singleton-before-collection order.
  for (const path of singletonPaths) {
    const produce = step.produces.find((candidate) => candidate.kind === 'singleton' && candidate.stem === path);
    const witnesses = produce && singletonValueWitnesses(def, produce, state.modifier ?? modifier);
    const firing: Firing = {
      step: lease.step, key: lease.key, inputs: lease.inputs, outputs: [path],
    };
    for (const outcome of eligibleOutcomes(def, state.arts, firing, { modifier: state.modifier ?? modifier })) {
      if (outcome === 'skip') continue; // Already modeled for both fresh and stale leases.
      if (outcome === 'judgment-reject') continue; // One transition per consumed target above.
      if (outcome === 'green' && !witnesses?.green) continue;
      if (outcome === 'schema-reject' && !witnesses?.refusal) continue;
      const selected = outcome === 'green' ? witnesses!.acceptedModifiers : [undefined];
      for (const selectedModifier of selected) {
	for (const arts of applyOutcome(def, state.arts, firing, outcome,
	  { maxCollectionSize, modifier: state.modifier ?? modifier })) {
	  const submitted = arts.get(path)?.acceptance === 'submitted';
	  const pending = clonePendingModifiers(state.pendingModifiers);
	  if (outcome === 'green' && selectedModifier !== undefined && submitted) pending[path] = selectedModifier;
	  else if (outcome === 'green') delete pending[path];
	  addSettledMove(outcome, arts, state.leases, undefined, path,
	    outcome === 'green' && selectedModifier !== undefined && !submitted
	      ? selectedModifier : state.modifier ?? modifier, pending, selectedModifier);
	}
      }
    }
  }

  const fp = computeFingerprint(state.arts, lease.inputs);
  for (const stem of stems) {
    const sealP = sealPath(stem);
    const seal = state.arts.get(sealP)!;
    const sealed = new Map(state.arts);
    sealed.set(sealP, {
      ...seal, acceptance: 'green', version: seal.version + 1, fingerprint: fp,
    });
    // seal() can repeat while the run remains open; emit() then refuses only
    // for this sealed stem, leaving sibling collections available.
    addSettledMove('collection-seal', settleInMemory(def, sealed), state.leases, undefined, sealP);
    if (seal.acceptance === 'green') continue;

    const produce = step.produces.find((pattern) => pattern.kind === 'collection' && pattern.stem === stem);
    const witnesses = witnessesForSchema(produce?.schema);
    const nextIdx = members(state.arts, stem).reduce((max, member) => {
      const element = parseElement(member.path);
      return element ? Math.max(max, element.index + 1) : max;
    }, 0);
    if (witnesses.valid !== undefined) {
      // Bound total emitted indices independently for each collection.
      for (let count = 1; count <= maxCollectionSize - nextIdx; count++) {
        const next = new Map(state.arts);
        for (let offset = 0; offset < count; offset++) {
	  const path = elementPath(stem, nextIdx + offset);
	  next.set(path, {
	    workflow: '', path, producer: lease.step, acceptance: 'green',
	    version: 1, value: witnesses.valid,
	    fingerprint: fp, reasons: [], judgmentRejects: 0, schemaRejects: 0,
	  });
        }
	addSettledMove('collection-emit', settleInMemory(def, next), state.leases, count, sealP);
      }
    }
    if (witnesses.invalid !== undefined) {
      const next = new Map(state.arts);
      next.set(sealP, {
        ...seal, acceptance: 'rejected', schemaRejects: seal.schemaRejects + 1,
        reasons: [...seal.reasons, {
	  at: 0, action: 'schema-reject', kind: 'validation', by: 'engine',
	  text: 'collection member failed schema validation', fromVersion: seal.version,
        }],
      });
      addSettledMove('collection-schema-reject', settleInMemory(def, next), state.leases, undefined, sealP);
    }
  }
  // emit([]) and an emit on a green seal do not change artifacts or the lease;
  // their stuttering loops are omitted from the finite state graph.
  return result;
}

/**
 * Given a firing and a nondeterministic outcome, produce the post-commit
 * in-memory state (cloned from arts) then run settleInMemory.
 *
 * Outcomes modeled (single-threaded; born-rejected CAS races omitted):
 *   'green'           — singleton/map output: acceptance green, version+1,
 *                       fingerprint = computeFingerprint(arts, firing.inputs)
 *   'judgment-reject' — reject a concrete green consumed input that this step
 *                       has authority to invalidate (selected by rejectPath),
 *                       bumping judgmentRejects+1
 *   'schema-reject'   — acceptance rejected, schemaRejects+1 on the output
 *   'skip'            — acceptance skipped + fingerprint of requiredInputs
 *   'retract'         — a non-judge consumer retracts an authorized bare
 *                       collection member; acceptance becomes retracted
 *   'emit-seal'       — legacy one-step conformance helper only; modelCheck
 *                       uses separate claim/emit/seal/close transitions
 *
 * Returns an array of successor states (>1 only for emit-seal). Each successor
 * is already settled.
 */
export function applyOutcome(
  def: WorkflowDef,
  arts: Map<string, ArtifactData>,
  firing: Firing,
  outcome: CheckStep['outcome'],
  opts: { maxCollectionSize: number; modifier?: string; rejectPath?: string },
): Array<Map<string, ArtifactData>> {
  // emit-seal branches: return one map per element count 0..maxCollectionSize
  if (outcome === 'emit-seal') {
    return applyEmitSeal(def, arts, firing, opts.maxCollectionSize);
  }

  // all other outcomes: single successor
  const next = new Map(arts);
  const outPath = firing.outputs[0];

  // §26: a group-refused commit is a pure no-op — like schema-rejected, the
  // value is never applied and no counters move. Mirrors the real engine's
  // groupCasCheck refusal (both the plain-producer and judge-approve moments).
  if (outcome === 'group-reject') {
    return [settleInMemory(def, next)];
  }

  if (outcome === 'judgment-reject') {
    // A reducer can reject either a live member or its seal. The checker must
    // preserve the chosen target, since the two verdicts reoffer different work.
    const targets = rejectableFiringInputs(def, arts, firing);
    if (opts.rejectPath !== undefined && !targets.includes(opts.rejectPath)) {
      throw new Error(`'${firing.step}' cannot judgment-reject '${opts.rejectPath}'`);
    }
    const rejectTarget = opts.rejectPath ?? targets[0];

    if (rejectTarget !== undefined) {
      const targetArt = next.get(rejectTarget);
      if (targetArt) {
        next.set(rejectTarget, {
          ...targetArt,
          acceptance: 'rejected',
          judgmentRejects: targetArt.judgmentRejects + 1,
	  approvals: undefined,
        });
      }
    }
    return [settleInMemory(def, next)];
  }

  if (!outPath) return [settleInMemory(def, next)];
  const art = next.get(outPath);
  if (!art) return [settleInMemory(def, next)];

  const step = def.steps.find((l) => l.name === firing.step);

  // §24: a judge firing's outcomes act on the JUDGED stem (firing.outputs[0],
  // per eligibleFirings), not on an output of the judge step itself (it has none).
  if (outcome === 'judge-approve' || outcome === 'judge-reject') {
    if (step?.judges && art.acceptance === 'submitted') {
      const jName = judgeNameOf(step);
      if (outcome === 'judge-reject') {
        next.set(outPath, {
          ...art,
          acceptance: 'rejected',
          judgmentRejects: art.judgmentRejects + 1,
          approvals: undefined,
        });
      } else {
        const approvals = { ...(art.approvals ?? {}), [jName]: art.version };
	const judgeNames = activeJudgesForStem(def, outPath, opts.modifier).map((judge) => judge.name);
        const allApproved = judgeNames.every((jn) => approvals[jn] === art.version);
        if (allApproved) {
          const producerStep = def.steps.find((l) =>
            l.produces.some((p) => p.stem === outPath && p.kind !== 'map'),
          );
          const updated: ArtifactData = {
            ...art,
            acceptance: 'green',
            approvals,
          };
          if (producerStep?.terminal) updated.terminal = true;
          next.set(outPath, updated);
        } else {
          next.set(outPath, { ...art, approvals });
        }
      }
    }
    return [settleInMemory(def, next)];
  }

  if (outcome === 'green') {
    const fp = computeFingerprint(arts, firing.inputs);
    const hasJudges = activeJudgesForStem(def, outPath, opts.modifier).length > 0;
    const updated: ArtifactData = {
      ...art,
      acceptance: hasJudges ? 'submitted' : 'green',
      version: art.version + 1,
      fingerprint: fp,
      approvals: undefined,
    };
    if (step?.terminal && !hasJudges) updated.terminal = true;
    next.set(outPath, updated);
  } else if (outcome === 'schema-reject') {
    next.set(outPath, {
      ...art,
      acceptance: 'rejected',
      schemaRejects: art.schemaRejects + 1,
    });
  } else if (outcome === 'skip') {
    next.set(outPath, {
      ...art,
      acceptance: 'skipped',
      fingerprint: computeFingerprint(arts, requiredInputs(def, arts, art)),
      reasons: [
        ...art.reasons,
        { at: 0, action: 'skip', kind: 'structural', by: 'engine', text: 'producer skipped output', fromVersion: art.version },
      ],
    });
  } else if (outcome === 'retract') {
    next.set(outPath, { ...art, acceptance: 'retracted' });
  }

  return [settleInMemory(def, next)];
}

/**
 * Canonical key for a state map — used by the BFS visited-set.
 *
 * Normalization rules (so equivalent states deduplicate):
 *   acceptance: stored as-is (5 values)
 *   version: NORMALIZED to rank:
 *     0 = never-green (version 0, acceptance != green)
 *     1 = currently green (version >= 1, acceptance == green)
 *     2 = was-green-now-moved (version >= 1, acceptance != green)
 *   judgmentRejects: BUCKETED to min(count, maxAttempts) so that e.g. 0, 1, 2
 *     are distinct but anything >= cap is the same (frozen state)
 *   schemaRejects: BUCKETED to min(count, maxSchemaFailures) similarly
 *   held: encoded for rejected artifacts that cannot re-arm without a retry
 *
 * For 'skipped' artifacts, the fingerprint and latest skip kind are encoded to
 * capture their distinct rearm eligibility correctly.
 */
/** @internal Exported for focused checker equivalence tests; not part of the package root API. */
export function canonicalKey(def: WorkflowDef, arts: Map<string, ArtifactData>): string {
  const parts: string[] = [];
  const stepMap = new Map(def.steps.map((l) => [l.name, l]));

  for (const [path, art] of [...arts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const step = stepMap.get(art.producer);
    const producePat = step && produceOwning(step, path);
    const maxAttempts = step ? effectiveMaxAttempts(step, producePat) : 3;
    const maxSchema = step ? effectiveMaxSchemaFailures(step, producePat) : 5;

    // §24: `submitted` gets its own rank (3) — distinct from both green (1) and
    // owed/rejected (2). Without this, a `submitted` dependency and a
    // `rejected` dependency canonicalize identically in the skip-fingerprint
    // encoding below, and the BFS silently under-explores the submitted branch
    // of the state space.
    const vRank = art.version === 0 ? 0 : art.acceptance === 'green' ? 1 : art.acceptance === 'submitted' ? 3 : 2;
    const jBucket = Math.min(art.judgmentRejects, maxAttempts);
    const sBucket = Math.min(art.schemaRejects, maxSchema);

    let entry = `${path}:${art.acceptance}:${vRank}:${jBucket}:${sBucket}`;
    if (isHeld(art)) entry += '|held';

    // §24: encode the sign-off ledger so two states differing only in which
    // judges have approved (same acceptance/version) are not canonicalized
    // as the same BFS node.
    if (art.approvals && Object.keys(art.approvals).length > 0) {
      const apParts = Object.entries(art.approvals)
        .sort((a, b) => a[0].localeCompare(b[0]))
        // Versions are rank-normalized above. Only whether this approval is
        // for the current version can affect judge eligibility or completion.
        .map(([judge, v]) => `${judge}@${v === art.version ? 'current' : 'stale'}`)
        .join(',');
      entry += `|ap:${apParts}`;
    }

    // For skipped: encode fingerprint as sorted "fPath:fRank" pairs
    if (art.acceptance === 'skipped' && art.fingerprint) {
      const fpParts = Object.entries(art.fingerprint)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, v]) => {
          const dep = arts.get(k);
          const depRank = v === 0 ? 0 : dep?.acceptance === 'green' ? 1 : dep?.acceptance === 'submitted' ? 3 : 2;
          return `${k}@${depRank}`;
        })
        .join(',');
      entry += `|fp:${fpParts}`;
    }
    if (art.acceptance === 'skipped') entry += `|skip:${latestSkipKind(art) ?? 'none'}`;
    parts.push(entry);
  }
  return parts.join(';');
}

// Neighboring states share most artifact entries. Give each distinct fragment of
// the canonical key a run-local ID so the visited set needn't retain all that
// repeated text. Splitting and rejoining on ';' is lossless, even for empty
// fragments or a delimiter inside a user-supplied name.
class VisitedStates {
  private readonly fragments = new Map<string, string>();
  private readonly keys = new Set<string>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  admit(key: string): 'seen' | 'added' | 'full' {
    const full = this.keys.size >= this.limit;
    const ids: string[] = [];
    for (const fragment of key.split(';')) {
      let id = this.fragments.get(fragment);
      if (id === undefined) {
	// An unknown fragment proves the whole key is new. At capacity,
	// leave discarded candidates out of both the set and its dictionary.
	if (full) return 'full';
	id = this.fragments.size.toString(36);
	this.fragments.set(fragment, id);
      }
      ids.push(id);
    }
    const compact = ids.join(',');
    if (this.keys.has(compact)) return 'seen';
    if (full) return 'full';
    this.keys.add(compact);
    return 'added';
  }
}

/**
 * Bounded reachability / liveness checker over a workflow definition.
 *
 * Explores the full (or depth/state-bounded) state space via BFS to find:
 * - a non-done, zero-eligible-firings state is split into exactly ONE of two
 *   mutually exclusive buckets by recomputing eligibility with every freeze
 *   lifted and eventual idle time (unlimited attempts — see
 *   `eligibleFirings`'s `ignoreFreeze`):
 *   - stall states: the recompute yields >= 1 firing — a retryable frozen debt
 *     or future idle threshold is the only blocker. An expected brake/wait,
 *     never a defect.
 *   - true deadlocks: the recompute STILL yields zero firings. They are a
 *     definite defect only when the graph has neither BFS bounds nor known
 *     collection-width/value undercoverage.
 * - stuck states: reachable states that have a stalled debt but STILL have
 *   >= 1 eligible firing elsewhere (a brake tripped on one branch while the
 *   line moves on another). Informational only; a no-moves state is never
 *   listed here — it lands in `stallStates` or `deadlocks` instead, so no
 *   state is ever double-listed.
 * - completability: whether any reachable state is done (with an example path)
 * - dead steps: steps whose name never appears as a firing in any explored
 *   transition. Split into two categories by the static `canEverFire` check
 *   (independent of search bounds):
 *   - structurally-dead: `canEverFire` is false — the step can NEVER fire
 *     regardless of `--max-depth`/`--max-states`. A genuine wiring defect.
 *   - unreached-within-bounds: `canEverFire` is true — the step CAN fire in
 *     principle but the bounded search didn't reach it. A bounds artifact,
 *     not a defect; raising `--max-states`/`--max-depth` may surface it.
 *
 * Pure — no store, no engine, no IO.
 */
export function modelCheck(def: WorkflowDef, opts: CheckOptions = {}): CheckReport {
  // Match createInstance's pinned-vocabulary preflight. An undeclared initial
  // route has no runtime instance, so its checker paths cannot be witnesses.
  if (opts.modifier !== undefined && !(def.modifiers ?? []).includes(opts.modifier)) {
    throw new Error(`modifier '${opts.modifier}' is not declared by workflow '${def.name}'`);
  }
  const maxDepth = opts.maxDepth ?? 50;
  const maxStates = opts.maxStates ?? 5000;
  if (!Number.isSafeInteger(maxStates) || maxStates < 1) throw new Error('maxStates must be a positive safe integer');
  const maxCollectionSize = opts.maxCollectionSize ?? 2;

  // All leases and offers for a collection use the same schema throughout this check.
  const examplesBySchema = new Map<JsonSchema | undefined, ReturnType<typeof collectionValueWitnesses>>();
  function collectionWitnesses(schema: JsonSchema | undefined) {
    let examples = examplesBySchema.get(schema);
    if (!examples) {
      examples = collectionValueWitnesses(schema);
      examplesBySchema.set(schema, examples);
    }
    return examples;
  }

  // Schema/bind witnesses depend on the declaration, modifier and this definition,
  // never on artifact state. A later check may receive a mutated definition.
  const witnessesByRoute = new Map<string | undefined, Map<ProducePattern, SingletonWitnesses>>();
  function checkedWitnesses(produce: ProducePattern, modifier: string | undefined) {
    const route = produce.bind?.to === 'modifier' ? modifier : undefined;
    let byProduce = witnessesByRoute.get(route);
    if (!byProduce) {
      byProduce = new Map();
      witnessesByRoute.set(route, byProduce);
    }
    let witnesses = byProduce.get(produce);
    if (!witnesses) {
      witnesses = singletonValueWitnesses(def, produce, route);
      byProduce.set(produce, witnesses);
    }
    return witnesses;
  }

  const seeded = seedArts(def, opts.assumeProvided ?? false);
  const initial: CollectionCheckState = { arts: seeded.arts, leases: [], modifier: opts.modifier };
  const definitelySeededInputs = new Set(def.inputs.filter((input) => !input.seedOwed).map((input) => input.name));
  const initialKey = collectionCheckKey(def, initial);

  type QueuedState = {
    state: Omit<CollectionCheckState, 'arts'> & { artifacts: ArtifactData[] };
    id: number;
    depth: number;
  };

  // Keep one predecessor link per discovered state. Copying a full path for
  // every successor makes queue/visited storage grow with both states and
  // depth, even though only reported findings need materialized paths.
  const predecessors: Array<{ parent: number; step?: CheckStep }> = [{ parent: -1 }];
  const visited = new VisitedStates(maxStates);
  visited.admit(initialKey);
  const pathTo = (id: number): CheckStep[] => {
    const reversed: CheckStep[] = [];
    while (id !== 0) {
      const link = predecessors[id]!;
      reversed.push(link.step!);
      id = link.parent;
    }
    return reversed.reverse();
  };
  // The frontier can have many more states than the one being expanded. It
  // only needs artifacts in insertion order. The checker keys each artifact by
  // its own path, so rebuild the lookup map when the state reaches the head.
  const queue: Array<QueuedState | undefined> = [];
  const enqueue = ({ arts, ...state }: CollectionCheckState, id: number, depth: number): void => {
    queue.push({ state: { ...state, artifacts: Array.from(arts.values()) }, id, depth });
  };
  enqueue(initial, 0, 0);
  let queueHead = 0;

  const report: CheckReport = {
    def: def.name,
    bounded: false,
    boundsHit: [],
    coverageIncomplete: seeded.inputSchemaValidityUnknown ? ['input-schema-validity'] : [],
    collectionCapApplied: false,
    maxCollectionSize,
    deadlocks: [],
    stallStates: [],
    stuck: [],
    completable: false,
    completePath: undefined,
    structurallyDeadSteps: [],
    unreachedSteps: [],
    invariantViolations: [],
    stats: { statesExplored: 0, depthReached: 0 },
  };

  /** Invariant names already recorded (BFS → first hit is the shortest path). */
  const reportedInvariants = new Set<string>();
  const firedSteps = new Set<string>();
  let depthReached = 0;
  const boundsHit = new Set<'maxDepth' | 'maxStates'>();

  search: while (queueHead < queue.length) {
    const queued = queue[queueHead]!;
    queue[queueHead++] = undefined;
    const { artifacts, ...state } = queued.state;
    const arts = new Map<string, ArtifactData>();
    for (const artifact of artifacts) arts.set(artifact.path, artifact);
    const node = { id: queued.id, depth: queued.depth, state: { ...state, arts } };
    let reportedPath: CheckStep[] | undefined;
    const nodePath = (): CheckStep[] => (reportedPath ??= pathTo(node.id));
    report.stats.statesExplored++;
    if (node.depth > depthReached) depthReached = node.depth;

    const modifier = node.state.modifier;
    const status = workflowStatus(def, arts, { modifier });

    // ---- invariant checking -------------------------------------------------
    // A state violates an invariant iff eval(when ?? ALWAYS_TRUE) && !eval(requires).
    // Checked BEFORE the `done` continue so terminal properties ("when done,
    // merge must be green") are verified.
    //
    // With an unresolved assumed provide, the owed fallback is only one possible
    // initial state. Report only properties of independently seeded inputs at
    // depth zero; derived/later states might change after a valid provide.
    // Other reported counterexamples remain executable under the model's bounds.
    if (def.invariants) {
      for (const inv of def.invariants) {
        if (reportedInvariants.has(inv.name)) continue;
	if (seeded.inputSchemaValidityUnknown && (node.depth !== 0 ||
	  !invariantIndependentOfUnresolvedProvide(inv.when ?? ALWAYS_TRUE, definitelySeededInputs) ||
	  !invariantIndependentOfUnresolvedProvide(inv.requires, definitelySeededInputs))) continue;
	const whenHolds = evalInvariantPredicate(inv.when ?? ALWAYS_TRUE, arts, status);
	if (whenHolds && !evalInvariantPredicate(inv.requires, arts, status)) {
          report.invariantViolations.push({ invariant: inv.name, path: nodePath() });
          reportedInvariants.add(inv.name);
        }
      }
    }
    // -------------------------------------------------------------------------

    // Check done
    if (status.done) {
      if (!report.completable) {
        report.completable = true;
        report.completePath = nodePath();
      }
      // A claimed producer can still call seal() again or close(). Continue
      // exploring its lease actions even if the artifacts are presently done.
      if (node.state.leases.length === 0) continue;
    }

    // WS-6 — model the `calls:` handoff as a real TRANSITION, not a
    // reclassification. M2 makes `eligibleFirings` skip every `calls:` step (the
    // engine spawns a child to discharge it, so it must never become a worker
    // firing), and the model has no child engine attached. Left unmodeled, a
    // state waiting on a child reaches the classification branch below with zero
    // firings and gets called a TRUE deadlock — asserting this report's own
    // documented claim ("no path to completion even at unlimited attempts"),
    // which is false: the engine does spawn the child and the debt is
    // discharged.
    //
    // The child is modeled as a single opaque whole-child completion that greens
    // the calls artifact and exposes its declared output — the only thing the
    // parent def can observe about it. `callsDischargeFirings`
    // gates per-step on `callsInputs` (the same field `Engine.callsGateReady`
    // reads), so a `calls:` step whose gate is NOT green yields no firing and
    // the state is classified on its own merits. Because the discharge greens
    // only that step's own artifact, an unrelated deadlock elsewhere in the same
    // def is still reached and still reported.
    //
    // `eligibleFirings` (the LIVE engine scheduler) and `hasDefiniteCheckDefect`
    // (shared by check / add / push / install) are deliberately untouched.
    const callsFirings = callsDischargeFirings(def, arts);
    // Member retraction is likewise a runtime-valid authority transition, not
    // a worker firing. It is separate from eligibleFirings so a rejected map
    // input still has the later retract move the runtime permits.
    const retractFirings = memberRetractFirings(def, arts);
    // Member retractions remain real successor transitions, including in the
    // zero-move branch below. They are recovery authority actions, though, not
    // ordinary worker/calls progress on another branch for `stuck` reporting.
    const openSteps = new Set(node.state.leases.map((lease) => lease.step));
    // An open collection task cannot be re-offered merely because its seal is
    // still owed or rejected. Its own emit/seal/close actions remain possible,
    // including when a schema counter has frozen *new* offers.
    const workerFirings = status.eligible.filter((firing) => !openSteps.has(firing.step));
    const leaseMoves = node.state.leases.flatMap((lease) =>
      collectionLeaseSuccessors(def, node.state, lease, maxCollectionSize, modifier, collectionWitnesses));
    const leaseProgressFirings: Firing[] = node.state.leases.flatMap((lease) =>
      leaseMoves.filter((move) => move.step.step === lease.step
        && move.step.outcome !== 'collection-close' && move.step.path !== undefined)
        .map((move) => ({ step: lease.step, key: lease.key, inputs: lease.inputs,
          outputs: [move.step.path!] })));
    const progressFirings = [...workerFirings, ...callsFirings, ...leaseProgressFirings];
    const firings = status.done ? [] : [...workerFirings, ...callsFirings, ...retractFirings];

    // Non-done state with no eligible firings: classify by recomputing
    // eligibility as if every freeze/stall were lifted and idle time had
    // elapsed. If retry or time would make a producer eligible, this is an
    // expected stall/wait; otherwise it is a true structural deadlock.
    // EVENTUAL_TIME_FACTS is classification-only: the timeless BFS below does
    // not enqueue these future idle transitions or include time in its key.
    if (firings.length === 0 && leaseMoves.length === 0 && !status.done) {
      const waiting = def.steps.filter((step) => step.callsInterface?.selection === 'invocation'
	&& callsGateReady(step, arts) && plainOutputs(step).some((path) => isDebt(arts.get(path))));
      if (waiting.length > 0) {
	(report.externalSelectionWait ??= []).push({
	  kind: 'external-selection-wait', path: nodePath(), calls: waiting.map((step) => step.name),
	});
	// An owed root input cannot be supplied by an invocation selection.
	// Classify this actual no-move state even while another branch waits.
	if (!def.inputs.some((input) => arts.get(input.name)?.acceptance === 'owed')) continue;
      }
      const eventualFirings = eligibleFirings(def, arts, EVENTUAL_TIME_FACTS, { ignoreFreeze: true, modifier });
      if (eventualFirings.length > 0) {
        report.stallStates.push({ path: nodePath() });
      } else {
        report.deadlocks.push({ path: nodePath() });
      }
      continue;
    }

    // A state is stuck only if ordinary work (or a machine child discharge) can
    // still progress while another debt is irrecoverably stalled. A retract-only
    // transition is intentionally explored but is authority recovery, not
    // unrelated-branch progress; likewise a stalled indexed debt that an
    // authorized member retract clears is recoverable rather than stranded.
    // A no-moves state never reaches here, so it is never also a stall/deadlock.
    if (status.debts.some((debt) =>
      debt.stalled
      && !retractClearsDebt(debt.path, retractFirings)
      // A schema-stalled seal can still be corrected or sealed by its already
      // claimed producer. `frozen()` blocks a NEW offer, not verbs on that
      // open run. Do not call this `stuck` merely because a map can also move.
      && !leaseMoves.some((move) =>
	move.step.outcome === 'collection-seal' && move.step.path === debt.path)
      && progressMovesAnotherBranch(def, debt.path, arts, progressFirings),
    )) {
      report.stuck.push({ path: nodePath() });
    }

    // Respect maxDepth
    if (node.depth >= maxDepth) {
      boundsHit.add('maxDepth');
      continue;
    }

    // Only a previously unseen state consumes a slot. At capacity we may
    // still follow duplicate edges. If a new state would exceed the limit,
    // move on to the next queued state so admitted witnesses are inspected.
    const tryEnqueue = (state: CollectionCheckState, step: CheckStep): boolean => {
      const admission = visited.admit(collectionCheckKey(def, state));
      if (admission === 'seen') return true;
      if (admission === 'full') {
	boundsHit.add('maxStates');
	return false;
      }
      const id = predecessors.length;
      predecessors.push({ parent: node.id, step });
      enqueue(state, id, node.depth + 1);
      return true;
    };

    let retractedMembers: Set<string> | undefined;
    let rejectedInputs: Set<string> | undefined;

    // Expand ordinary worker/calls/retract transitions. A collection producer
    // first claims a run; subsequent emit/refusal/seal actions occur through
    // the lease transitions below and can interleave with all other firings.
    for (const firing of firings) {
      // An authority-only member retract does not prove its actor ever
      // produced an ordinary firing; preserve structural-dead-step accounting.
      if ((firing as Partial<MemberRetractFiring>).modelTransition !== 'member-retract') {
        firedSteps.add(firing.step);
      }
      const producer = def.steps.find((candidate) => candidate.name === firing.step);
      const collections = producer ? collectionProduces(producer)
        .filter((produce) => firing.outputs.includes(sealPath(produce.stem))) : [];
      if (collections.length > 0) {
	report.collectionCapApplied = true;
	if (!report.coverageIncomplete.includes('collection-width-cap')) {
	  report.coverageIncomplete.push('collection-width-cap');
	}
	for (const collectionProduce of collections) {
	  if (collectionProduce.schema === undefined) continue;
	  report.collectionSchemaValuesSampled = true;
	  const witnesses = collectionWitnesses(collectionProduce.schema);
	  if (!witnesses.validClassKnown && !report.coverageIncomplete.includes('collection-schema-validity')) {
	    report.coverageIncomplete.push('collection-schema-validity');
	  }
	  if (!witnesses.invalidClassKnown && !report.coverageIncomplete.includes('collection-schema-refusal')) {
	    report.coverageIncomplete.push('collection-schema-refusal');
	  }
	}
	if (producer?.produces.some((p) => p.kind === 'singleton' && p.schema !== undefined)) {
	  if (!report.coverageIncomplete.includes('collection-mixed-output-values')) {
	    report.coverageIncomplete.push('collection-mixed-output-values');
	  }
	}
	for (const produce of producer?.produces ?? []) {
	  if (produce.kind !== 'singleton' || produce.bind === undefined) continue;
	  const witnesses = checkedWitnesses(produce, modifier);
	  if (!witnesses.greenClassKnown && !report.coverageIncomplete.includes('singleton-bind-validity')) {
	    report.coverageIncomplete.push('singleton-bind-validity');
	  }
	  if (!witnesses.bindRefusal && produce.schema !== false
	    && !report.coverageIncomplete.includes('singleton-bind-refusal')) {
	    report.coverageIncomplete.push('singleton-bind-refusal');
	  }
	  if (produce.bind.to === 'modifier'
	    && (def.modifiers ?? []).some((name) => !witnesses.acceptedModifiers.includes(name))
	    && !report.coverageIncomplete.includes('singleton-bind-modifier')) {
	    report.coverageIncomplete.push('singleton-bind-modifier');
	  }
	}
	const lease: CollectionLease = {
	  // Runtime emit/seal CAS the step's declared plain consumes even for
	  // allGreen/idle firings whose claim fingerprint contains no inputs.
	  step: firing.step, key: firing.key, stem: collections[0]!.stem,
	  stems: collections.map((produce) => produce.stem),
	  inputs: plainConsumes(producer!).map((consume) => consume.stem),
	  fingerprint: computeFingerprint(arts, firing.inputs),
	};
	const claimed = { ...node.state, leases: [...node.state.leases, lease] };
	if (!tryEnqueue(claimed, { step: firing.step, key: firing.key, outcome: 'collection-claim' })) continue search;
	continue;
      }

      // One ordinary order can owe several artifacts. The worker may submit
      // any of them first, with that output's own schema, judges and binding.
      const targets = firing.outputs.length ? firing.outputs : [undefined];
      for (const [index, path] of targets.entries()) {
	const target = firing.outputs.length > 1 && path !== undefined
	  ? { ...firing, outputs: [path] } : firing;
	const ordinaryProduce = producer && produceOwning(producer, path ?? '');
	const witnesses = ordinaryProduce && checkedWitnesses(ordinaryProduce, modifier);
	if (ordinaryProduce && witnesses) {
	  if (ordinaryProduce.schema !== undefined && !witnesses.schemaValidClassKnown
	    && !report.coverageIncomplete.includes('singleton-schema-validity')) {
	    report.coverageIncomplete.push('singleton-schema-validity');
	  }
	  if (ordinaryProduce.schema !== undefined && !witnesses.schemaRefusalClassKnown
	    && !report.coverageIncomplete.includes('singleton-schema-refusal')) {
	    report.coverageIncomplete.push('singleton-schema-refusal');
	  }
	  if (ordinaryProduce.bind !== undefined && !witnesses.greenClassKnown
	    && !report.coverageIncomplete.includes('singleton-bind-validity')) {
	    report.coverageIncomplete.push('singleton-bind-validity');
	  }
	  if (ordinaryProduce.bind !== undefined && !witnesses.bindRefusal && ordinaryProduce.schema !== false
	    && !report.coverageIncomplete.includes('singleton-bind-refusal')) {
	    report.coverageIncomplete.push('singleton-bind-refusal');
	  }
	  if (ordinaryProduce.bind?.to === 'modifier'
	    && (def.modifiers ?? []).some((name) => !witnesses.acceptedModifiers.includes(name))
	    && !report.coverageIncomplete.includes('singleton-bind-modifier')) {
	    report.coverageIncomplete.push('singleton-bind-modifier');
	  }
	}

	const outcomes = firingOutcomes(def, arts, target, modifier, witnesses);

	for (const outcome of outcomes) {
	  // Rejecting a consumed input is a single choice for the entire order.
	  if (outcome === 'judgment-reject' && index > 0) continue;
	  if (outcome === 'retract' && path !== undefined) {
	    // From this state, every authorized actor retracting this member
	    // produces the same successor. Keep the first actor's BFS witness.
	    retractedMembers ??= new Set<string>();
	    if (retractedMembers.has(path)) continue;
	    retractedMembers.add(path);
	  }
	  const rejectPaths = outcome === 'judgment-reject'
	    ? rejectableFiringInputs(def, arts, firing) : [undefined];
	  for (const rejectPath of rejectPaths) {
	    // Once authorized, an ordinary rejection depends only on the input
	    // path and the parent state. Preserve the first firing's BFS witness.
	    if (rejectPath !== undefined) {
	      rejectedInputs ??= new Set<string>();
	      if (rejectedInputs.has(rejectPath)) continue;
	      rejectedInputs.add(rejectPath);
	    }
	    const successors = applyOutcome(def, arts, target, outcome,
	      { maxCollectionSize, modifier, rejectPath });

	    for (const suc of successors) {
	      const pendingModifiers = clonePendingModifiers(node.state.pendingModifiers);
	      if (outcome === 'judge-reject' && path) delete pendingModifiers[path];
	      let nextModifier = modifier;
	      let approvedModifier: string | undefined;
	      if (outcome === 'judge-approve' && path && suc.get(path)?.acceptance === 'green') {
		approvedModifier = pendingModifiers[path];
		nextModifier = approvedModifier ?? modifier;
		delete pendingModifiers[path];
	      }
	      const choices = outcome === 'green' && ordinaryProduce?.bind?.to === 'modifier' && witnesses
		? witnesses.acceptedModifiers : [undefined];
	      for (const selected of choices) {
		const nextPending = clonePendingModifiers(pendingModifiers);
		let routed = nextModifier;
		if (outcome === 'green' && path) {
		  delete nextPending[path];
		  if (selected !== undefined) {
		    if (suc.get(path)?.acceptance === 'submitted') nextPending[path] = selected;
		    else routed = selected;
		  }
		}
		const selectedModifier = outcome === 'green' ? selected : approvedModifier;
		const tracePath = rejectPath ?? (firing.outputs.length > 1 ? path : undefined);
		const trace: CheckStep = { step: firing.step, key: firing.key, outcome,
		  ...(tracePath === undefined ? {} : { path: tracePath }),
		  ...(selectedModifier === undefined ? {} : { selectedModifier }) };
		if (!tryEnqueue({ arts: suc, leases: node.state.leases, modifier: routed,
		  pendingModifiers: nextPending }, trace)) continue search;
	      }
	    }
	  }
	}
      }
    }

    for (const move of leaseMoves) {
      if (!tryEnqueue(move.state, move.step)) continue search;
    }
  }

  report.stats.depthReached = depthReached;
  report.boundsHit = [...boundsHit];
  report.bounded = boundsHit.size > 0;
  // A declaration hidden behind a BFS prefix still has runtime collection
  // behavior. Admission cannot treat an unexpanded finite graph as proof that
  // the collection width/value abstraction was never needed.
  if (!report.collectionCapApplied && def.steps.some((step) => collectionStem(step) !== undefined)) {
    report.coverageIncomplete.push('collection-unexplored');
  }

  // Dead steps: steps in the def that never appeared as a firing.step, split
  // by the static canEverFire check into structurally-dead (a real wiring
  // defect — can never fire regardless of bounds) vs unreached-within-bounds
  // (can fire in principle; the bounded search just didn't reach it).
  // Compute the reachability fixpoint once, not per dead step.
  const reachable = reachableStems(def);
  const canRebindModifier = def.steps.some((step) =>
    step.produces.some((produce) => produce.bind?.to === 'modifier'));
  for (const l of def.steps) {
    if (l.judges && !(canRebindModifier ? [opts.modifier, ...(def.modifiers ?? [])] : [opts.modifier]).some((modifier) =>
      activeJudgesForStem(def, l.judges!, modifier).some((judge) => judge.name === judgeNameOf(l)))) {
      continue;
    }
    if (firedSteps.has(l.name)) continue;
    if (canEverFire(l, def, reachable)) {
      report.unreachedSteps.push(l.name);
    } else {
      report.structurallyDeadSteps.push(l.name);
    }
  }

  return report;
}

/**
 * The single "definite defect" predicate over a modelCheck `report`, shared by
 * every acceptance gate that accepts or rejects a def (`check`, `add`'s GitHub
 * route, `add`'s workflow-bundle route, `push`). A pure function of the report
 * object — it does NOT read or change how any caller seeded its modelCheck
 * (install/push seed `assumeProvided: true`; check seeds
 * `assumeProvided: !strictInputs`).
 *
 * Reported invariant violations are executable witnesses, including
 * independent initial-state violations when an assumed provide is unresolved.
 * Structurally-dead steps remain definite regardless of bounds. A true
 * deadlock counts ONLY when the search was
 * exhaustive (`!bounded`) because a tight maxCollectionSize cap can manufacture
 * a spurious one. A finite collection-width cap or unresolved schema-value
 * class can also manufacture a no-moves state, so those reports cannot make a
 * deadlock definite. `unreachedSteps` is deliberately EXCLUDED — it is a bounds
 * artifact ("raise --max-states/--max-depth"), never a definite defect.
 */
export function hasDefiniteCheckDefect(report: CheckReport): boolean {
  return (
    report.invariantViolations.length > 0 ||
    report.structurallyDeadSteps.length > 0 ||
    (!report.bounded && report.coverageIncomplete.length === 0 && report.deadlocks.length > 0)
  );
}
