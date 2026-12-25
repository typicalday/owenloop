/**
 * Pure directive validator for the Standing Host Supervisor.
 *
 * Every desired shift received from the Hub is re-validated against the local
 * frozen `HostPolicy` before reaching the reconciler. Violations are collected
 * across every ceiling dimension so operators receive a complete `policy_denied`
 * report rather than discovering one violation per round trip.
 */
import { createHash } from 'node:crypto';
import { parseCapabilityPattern } from '../../../../src/capabilities.ts';
import type { DesiredShift, DesiredShiftState, RosterCandidateWire } from '../hub/types.ts';
import { validateScopeList } from '../shift/scopes.ts';
import {
  buildHostAuthorityBundle,
  sanitizePortableHostText,
  type HostAuthorityBundle,
} from './authority.ts';
import {
  extractOpsExecutionContext,
  preflightOpsExecutionSync,
} from './enforcement.ts';
import {
  DEFAULT_HOST_DISPATCH_CAP,
  DEFAULT_HOST_MAX_CONCURRENT_AGENTS,
  DEFAULT_HOST_MAX_MANAGED_SHIFTS,
  effortRank,
  isCapabilityAllowedByPolicy,
  type HostPolicy,
} from './policy.ts';

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type ViolationDimension =
  | 'crew'
  | 'scope'
  | 'capability'
  | 'harness'
  | 'model'
  | 'effort'
  | 'maxConcurrentAgents'
  | 'dispatchCap'
  | 'operator'
  | 'resource'
  | 'shape';

export interface Violation {
  dimension: ViolationDimension;
  detail: string;
}

export type DesiredShiftValidationResult =
  | { ok: true; shift: DesiredShift }
  | { ok: false; violations: Violation[] };

const DESIRED_STATES = new Set<DesiredShiftState>(['running', 'draining', 'stopped']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** Short 6-hex identifier derived from a shift id for `h/<id6>/` and `h-policy/<id6>.json`. */
export function deriveHostShiftId6(shiftId: string): string {
  return createHash('sha256').update(shiftId, 'utf8').digest('hex').slice(0, 6);
}

/**
 * Validate one Hub desired-shift directive against the frozen local HostPolicy.
 * Collects every violation across shape, operator, crew, capability, harness,
 * model, effort, maxConcurrentAgents, and dispatchCap.
 */
export function validateDesiredShift(
  policy: HostPolicy,
  rawShift: unknown,
  authority?: HostAuthorityBundle,
): DesiredShiftValidationResult {
  const violations: Violation[] = [];

  if (!isPlainObject(rawShift)) {
    return {
      ok: false,
      violations: [{ dimension: 'shape', detail: 'desired shift must be a JSON object' }],
    };
  }

  const id = rawShift['id'];
  if (!isNonEmptyString(id)) {
    violations.push({ dimension: 'shape', detail: 'desired shift requires a non-empty string id' });
  }

  const name = rawShift['name'];
  if (!isNonEmptyString(name)) {
    violations.push({ dimension: 'shape', detail: 'desired shift requires a non-empty string name' });
  } else if (name.trim().startsWith('-')) {
    violations.push({
      dimension: 'shape',
      detail: `desired shift name ${JSON.stringify(name)} must not start with '-'`,
    });
  }

  const desiredState = rawShift['desiredState'];
  if (typeof desiredState !== 'string' || !DESIRED_STATES.has(desiredState as DesiredShiftState)) {
    violations.push({
      dimension: 'shape',
      detail: `desiredState must be 'running', 'draining', or 'stopped' (got ${JSON.stringify(desiredState)})`,
    });
  }

  const revision = rawShift['revision'];
  if (!isNonNegativeInt(revision)) {
    violations.push({
      dimension: 'shape',
      detail: `revision must be a non-negative integer (got ${JSON.stringify(revision)})`,
    });
  }

  // Operator ceiling check
  const updatedBy = rawShift['updatedBy'];
  if (updatedBy !== undefined && updatedBy !== null && typeof updatedBy !== 'string') {
    violations.push({ dimension: 'shape', detail: 'updatedBy must be a string when present' });
  }
  if (policy.localAllowedOperators !== undefined) {
    if (typeof updatedBy !== 'string' || !policy.localAllowedOperators.includes(updatedBy)) {
      violations.push({
        dimension: 'operator',
        detail: `operator ${JSON.stringify(updatedBy ?? null)} is not in localAllowedOperators`,
      });
    }
  }

  // Crews check
  const rawCrews = rawShift['crews'];
  const crews: string[] = [];
  if (!Array.isArray(rawCrews)) {
    violations.push({ dimension: 'shape', detail: 'crews must be an array of crew names' });
  } else {
    if (rawCrews.length === 0 && desiredState !== 'stopped') {
      violations.push({ dimension: 'shape', detail: 'crews must be non-empty when desiredState is not stopped' });
    }
    for (const [idx, crew] of rawCrews.entries()) {
      if (!isNonEmptyString(crew)) {
        violations.push({ dimension: 'shape', detail: `crews[${idx}] must be a non-empty string` });
      } else {
        crews.push(crew);
        if (!policy.allowedCrews.includes(crew)) {
          violations.push({
            dimension: 'crew',
            detail: `crew '${crew}' is not in allowedCrews`,
          });
        }
      }
    }
  }

  // Optional run scopes filter (accepts Hub's `scopes` or `serveScopes`)
  const parseScopesField = (raw: unknown, fieldName: string): string[] | undefined => {
    if (raw === undefined || raw === null) return undefined;
    const checked = validateScopeList(raw, fieldName);
    if (!checked.ok) {
      for (const detail of checked.errors) {
        violations.push({ dimension: 'shape', detail });
      }
      return undefined;
    }
    return checked.scopes;
  };
  const parsedScopes = parseScopesField(rawShift['scopes'], 'scopes');
  const parsedServeScopes = parseScopesField(rawShift['serveScopes'], 'serveScopes');
  if (parsedScopes !== undefined && parsedServeScopes !== undefined) {
    const same =
      parsedScopes.length === parsedServeScopes.length &&
      parsedScopes.every((s, idx) => s === parsedServeScopes[idx]);
    if (!same) {
      violations.push({
        dimension: 'shape',
        detail: 'scopes and serveScopes disagree when both are provided',
      });
    }
  }
  const scopes = parsedScopes ?? parsedServeScopes;
  if (policy.allowedScopes !== undefined) {
    const effectiveScopes = scopes ?? [];
    if (effectiveScopes.length === 0 && desiredState !== 'stopped') {
      violations.push({
        dimension: 'scope',
        detail: 'scopes must be non-empty when host policy restricts allowedScopes',
      });
    }
    for (const scope of effectiveScopes) {
      if (!policy.allowedScopes.includes(scope)) {
        violations.push({
          dimension: 'scope',
          detail: `scope '${scope}' is not in allowedScopes`,
        });
      }
    }
  }

  // Concurrency ceiling
  const maxConcurrentAgents = rawShift['maxConcurrentAgents'];
  if (maxConcurrentAgents !== undefined && maxConcurrentAgents !== null) {
    if (!isPositiveInt(maxConcurrentAgents)) {
      violations.push({
        dimension: 'shape',
        detail: `maxConcurrentAgents must be a positive integer (got ${JSON.stringify(maxConcurrentAgents)})`,
      });
    } else if (policy.maxConcurrentAgents !== undefined && maxConcurrentAgents > policy.maxConcurrentAgents) {
      violations.push({
        dimension: 'maxConcurrentAgents',
        detail: `maxConcurrentAgents ${maxConcurrentAgents} exceeds host ceiling ${policy.maxConcurrentAgents}`,
      });
    }
  }

  // Dispatch cap ceiling
  const dispatchCap = rawShift['dispatchCap'];
  if (dispatchCap !== undefined && dispatchCap !== null) {
    if (!isPositiveInt(dispatchCap)) {
      violations.push({
        dimension: 'shape',
        detail: `dispatchCap must be a positive integer (got ${JSON.stringify(dispatchCap)})`,
      });
    } else if (policy.dispatchCap !== undefined && dispatchCap > policy.dispatchCap) {
      violations.push({
        dimension: 'dispatchCap',
        detail: `dispatchCap ${dispatchCap} exceeds host ceiling ${policy.dispatchCap}`,
      });
    }
  }

  // rosterOverrides validation across capability / harness / model / effort
  const rawOverrides = rawShift['rosterOverrides'];
  const normalizedOverrides = Object.create(null) as Record<string, RosterCandidateWire[]>;
  if (rawOverrides !== undefined && rawOverrides !== null) {
    if (!isPlainObject(rawOverrides)) {
      violations.push({ dimension: 'shape', detail: 'rosterOverrides must be an object when present' });
    } else {
      const overrideKeys = Object.getOwnPropertyNames(rawOverrides);
      for (const cap of overrideKeys) {
        if (FORBIDDEN_RECORD_KEYS.has(cap)) {
          violations.push({
            dimension: 'shape',
            detail: `rosterOverrides contains forbidden key '${cap}'`,
          });
          continue;
        }
        const rawCandidates = rawOverrides[cap];
        if (!isNonEmptyString(cap) || cap.trim() !== cap) {
          violations.push({
            dimension: 'shape',
            detail: `rosterOverrides capability key ${JSON.stringify(cap)} must be a trimmed non-empty string`,
          });
          continue;
        }
        try {
          parseCapabilityPattern(cap);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          violations.push({
            dimension: 'shape',
            detail: `rosterOverrides capability key '${cap}' is invalid: ${msg}`,
          });
          continue;
        }
        if (!isCapabilityAllowedByPolicy(cap, policy.allowedCapabilities)) {
          violations.push({
            dimension: 'capability',
            detail: `capability '${cap}' is not allowed by host allowedCapabilities`,
          });
        }
        if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
          violations.push({
            dimension: 'shape',
            detail: `rosterOverrides['${cap}'] must be a non-empty array of candidates`,
          });
          continue;
        }
        const validatedCandidates: RosterCandidateWire[] = [];
        for (const [idx, rawCand] of rawCandidates.entries()) {
          if (!isPlainObject(rawCand)) {
            violations.push({
              dimension: 'shape',
              detail: `rosterOverrides['${cap}'][${idx}] must be an object`,
            });
            continue;
          }
          const harness = rawCand['harness'];
          const model = rawCand['model'];
          const effort = rawCand['effort'];
          if (!isNonEmptyString(harness) || !isNonEmptyString(model) || !isNonEmptyString(effort)) {
            violations.push({
              dimension: 'shape',
              detail: `rosterOverrides['${cap}'][${idx}] requires non-empty string harness, model, and effort`,
            });
            continue;
          }

          if (policy.allowedHarnesses === undefined) {
            violations.push({
              dimension: 'harness',
              detail: `rosterOverrides['${cap}'][${idx}]: harness '${harness}' denied because host policy defines no allowedHarnesses`,
            });
          } else if (!Object.prototype.hasOwnProperty.call(policy.allowedHarnesses, harness)) {
            violations.push({
              dimension: 'harness',
              detail: `harness '${harness}' is not in allowedHarnesses`,
            });
          } else {
            const harnessRule = policy.allowedHarnesses[harness]!;
            if (harnessRule.models !== '*' && !harnessRule.models.includes(model)) {
              violations.push({
                dimension: 'model',
                detail: `model '${model}' is not allowed for harness '${harness}'`,
              });
            }
            const candEffortRank = effortRank(effort);
            const maxEffortRank = effortRank(harnessRule.maxEffort);
            if (candEffortRank === undefined || maxEffortRank === undefined || candEffortRank > maxEffortRank) {
              violations.push({
                dimension: 'effort',
                detail: `effort '${effort}' exceeds maxEffort '${harnessRule.maxEffort}' for harness '${harness}'`,
              });
            }
          }

          validatedCandidates.push({ harness, model, effort });
        }
        normalizedOverrides[cap] = validatedCandidates;
      }
    }
  }

  if (desiredState !== 'stopped') {
    if (authority !== undefined && authority.bindings.kind === 'invalid') {
      violations.push({
        dimension: 'resource',
        detail: sanitizePortableHostText(authority.bindings.portableReason),
      });
    } else {
      const extractedOps = extractOpsExecutionContext(rawShift);
      if (extractedOps.kind === 'invalid') {
        const dimension: ViolationDimension =
          extractedOps.code === 'UNSUPPORTED_BINDING' || extractedOps.code === 'DENIED_LOCAL_PATH'
            ? 'resource'
            : 'shape';
        violations.push({
          dimension,
          detail: sanitizePortableHostText(extractedOps.portableReason),
        });
      } else if (extractedOps.kind === 'present') {
        const effectiveAuthority =
          authority ?? buildHostAuthorityBundle(policy, { kind: 'absent' });
        const verdict = preflightOpsExecutionSync(effectiveAuthority, extractedOps.context);
        if (!verdict.ok) {
          let dimension: ViolationDimension = 'resource';
          if (verdict.code === 'INCOMPATIBLE_HOST') {
            if (/\bscope/i.test(verdict.portableReason)) dimension = 'scope';
            else if (/\bcrew/i.test(verdict.portableReason)) dimension = 'crew';
            else if (/\bcapability/i.test(verdict.portableReason)) dimension = 'capability';
          } else if (verdict.code === 'SCHEMA_MISMATCH') {
            dimension = 'shape';
          }
          violations.push({
            dimension,
            detail: sanitizePortableHostText(verdict.portableReason),
          });
        }
      }
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  const presetId = rawShift['presetId'];
  const updatedAt = rawShift['updatedAt'];
  const rawOps = rawShift['ops'];
  const rawOpsExecution = rawShift['opsExecution'];
  const shift: DesiredShift = {
    id: id as string,
    name: name as string,
    desiredState: desiredState as DesiredShiftState,
    crews,
    ...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}),
    ...(Object.keys(normalizedOverrides).length > 0 ? { rosterOverrides: normalizedOverrides } : {}),
    ...(typeof presetId === 'string' || presetId === null ? { presetId } : {}),
    ...(typeof maxConcurrentAgents === 'number' || maxConcurrentAgents === null ? { maxConcurrentAgents } : {}),
    ...(typeof dispatchCap === 'number' || dispatchCap === null ? { dispatchCap } : {}),
    revision: revision as number,
    ...(typeof updatedBy === 'string' || updatedBy === null ? { updatedBy } : {}),
    ...(typeof updatedAt === 'string' || typeof updatedAt === 'number' || updatedAt === null ? { updatedAt } : {}),
    ...(isPlainObject(rawOps) ? { ops: rawOps } : {}),
    ...(isPlainObject(rawOpsExecution) ? { opsExecution: rawOpsExecution } : {}),
  };
  return { ok: true, shift };
}

/**
 * Validate a batch of desired shifts, additionally catching:
 *  - duplicate shift IDs or colliding 6-hex `h/<id6>/` directory prefixes
 *  - aggregate `maxConcurrentAgents`, aggregate `dispatchCap`, and maximum active
 *    managed shift count across active (`running` / `draining`) directives.
 */
export function validateDesiredShifts(
  policy: HostPolicy,
  shifts: readonly unknown[],
  authority?: HostAuthorityBundle,
): DesiredShiftValidationResult[] {
  const seenIds = new Set<string>();
  const seenId6 = new Map<string, string>();
  const hostMaxAgents = policy.maxConcurrentAgents ?? DEFAULT_HOST_MAX_CONCURRENT_AGENTS;
  const hostDispatchCap = policy.dispatchCap ?? Math.max(DEFAULT_HOST_DISPATCH_CAP, hostMaxAgents);
  let usedMaxAgents = 0;
  let usedDispatchCap = 0;
  let activeCount = 0;

  return shifts.map((rawShift) => {
    const result = validateDesiredShift(policy, rawShift, authority);
    const rawId = isPlainObject(rawShift) && isNonEmptyString(rawShift['id']) ? rawShift['id'] : undefined;
    const extra: Violation[] = [];
    if (rawId !== undefined) {
      const id6 = deriveHostShiftId6(rawId);
      if (seenIds.has(rawId)) {
        extra.push({ dimension: 'shape', detail: `duplicate desired shift id '${rawId}'` });
      } else if (seenId6.has(id6)) {
        extra.push({
          dimension: 'shape',
          detail: `desired shift id '${rawId}' collides on id6 '${id6}' with shift '${seenId6.get(id6)}'`,
        });
      } else {
        seenIds.add(rawId);
        seenId6.set(id6, rawId);
      }
    }

    if (result.ok && extra.length === 0 && result.shift.desiredState !== 'stopped') {
      const effAgents = result.shift.maxConcurrentAgents ?? hostMaxAgents;
      const effDispatch = result.shift.dispatchCap ?? hostDispatchCap;
      if (activeCount + 1 > DEFAULT_HOST_MAX_MANAGED_SHIFTS) {
        extra.push({
          dimension: 'shape',
          detail: `active managed shift count exceeds host limit (${DEFAULT_HOST_MAX_MANAGED_SHIFTS})`,
        });
      }
      if (usedMaxAgents + effAgents > hostMaxAgents) {
        extra.push({
          dimension: 'maxConcurrentAgents',
          detail: `aggregate maxConcurrentAgents (${usedMaxAgents + effAgents}) exceeds host ceiling ${hostMaxAgents}`,
        });
      }
      if (usedDispatchCap + effDispatch > hostDispatchCap) {
        extra.push({
          dimension: 'dispatchCap',
          detail: `aggregate dispatchCap (${usedDispatchCap + effDispatch}) exceeds host ceiling ${hostDispatchCap}`,
        });
      }
      if (extra.length === 0) {
        activeCount += 1;
        usedMaxAgents += effAgents;
        usedDispatchCap += effDispatch;
      }
    }

    if (extra.length === 0) return result;
    if (!result.ok) {
      return { ok: false, violations: [...result.violations, ...extra] };
    }
    return { ok: false, violations: extra };
  });
}
