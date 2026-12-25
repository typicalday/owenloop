/**
 * Unified fail-closed K04 resource-binding preflight and Hub T02 monotonic
 * write-fence guard for Operations v2 T05.
 *
 * `canonicalLocalPath` remains strictly in-memory; all portable summaries and
 * refusal reasons are routed through `sanitizePortableHostText`.
 */
import {
  K03_IDENTIFIER_RE,
  OperationsK03Error,
  assertSafeK03RelPath,
  isOpsLocalResourceKind,
  isOpsResourceKind,
} from '../../../../src/operations-k03.ts';
import type {
  HostResourceBindingsV1,
  K03HostRequirements,
  K03ResourceRequirement,
  OperationsK03ErrorCode,
  OpsResourceKind,
} from '../../../../src/operations-k03.ts';
import type { HubClient } from '../hub/client.ts';
import { HubError } from '../hub/types.ts';
import {
  buildHostAuthorityBundle,
  loadHostAuthorityBundle,
  loadHostBindingsState,
  sanitizePortableHostText,
} from './authority.ts';
import type { HostAuthorityBundle } from './authority.ts';
import { defaultHostPolicyPath } from './policy.ts';
import type { HostPolicy } from './policy.ts';
import {
  preflightHostOperation,
  resolveHostResourceBinding,
  summarizeHostPreflightPortable,
} from './resource-bindings.ts';
import type {
  PortableHostPreflightSummary,
  ResolvedHostResourceBinding,
} from './resource-bindings.ts';
import { readHostPolicySnapshot } from './snapshot.ts';
import type { ManagedShiftPolicySnapshot } from './snapshot.ts';

export { sanitizePortableHostText } from './authority.ts';

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const EMPTY_HOST_RESOURCE_BINDINGS: HostResourceBindingsV1 = Object.freeze({
  version: 1,
  bindings: Object.freeze(Object.create(null) as Record<string, never>),
});

export interface OpsWriteFence {
  readonly resourceId: string;
  readonly resourceKind: OpsResourceKind;
  readonly fenceToken: string | number;
  readonly resourceRev: string | number;
}

export interface OpsExecutionContext {
  readonly projectId: string;
  readonly workflowId?: string;
  readonly requestId: string;
  readonly requirements: K03HostRequirements;
  readonly writeFences: readonly OpsWriteFence[];
}

export type ExecutionGuardErrorCode =
  | OperationsK03ErrorCode
  | 'STALE_FENCE'
  | 'FENCE_UNREACHABLE';

export type ExecutionGuardVerdict =
  | {
      readonly ok: true;
      readonly portableSummary: PortableHostPreflightSummary;
      readonly resolvedBindings: readonly ResolvedHostResourceBinding[];
      readonly fences: readonly OpsWriteFence[];
    }
  | {
      readonly ok: false;
      readonly code: ExecutionGuardErrorCode;
      readonly portableReason: string;
    };

export type ExtractedOpsExecutionContext =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly context: OpsExecutionContext }
  | {
      readonly kind: 'invalid';
      readonly code: OperationsK03ErrorCode;
      readonly portableReason: string;
    };

export interface EnforceHostExecutionGuardParams {
  readonly bundle: HostAuthorityBundle;
  readonly context: OpsExecutionContext;
  readonly hub?: Pick<HubClient, 'checkOpsWriteFence' | 'getOpsResourceFence'>;
  readonly requireFenceCheck?: boolean;
  readonly signal?: AbortSignal;
}

export interface VerifyWorkerOpsOrderParams {
  readonly order: unknown;
  readonly env?: Record<string, string | undefined>;
  readonly hub?: Pick<HubClient, 'checkOpsWriteFence' | 'getOpsResourceFence'>;
  readonly expectedBindingsDigest?: string | null;
  readonly requireFenceCheck?: boolean;
  readonly signal?: AbortSignal;
}

export type VerifyWorkerOpsOrderResult =
  | {
      readonly ok: true;
      readonly verdict?: Extract<ExecutionGuardVerdict, { readonly ok: true }>;
    }
  | {
      readonly ok: false;
      readonly code: ExecutionGuardErrorCode;
      readonly reason: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (PROTOTYPE_KEYS.has(key)) return false;
  }
  return true;
}

function isNonEmptySafeString(value: unknown, maxLen = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLen &&
    value.trim() === value &&
    !hasControlChar(value)
  );
}

function isFenceScalar(value: unknown): value is string | number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
  }
  return isNonEmptySafeString(value, 256);
}

function parseStringArray(
  raw: unknown,
  label: string,
): { ok: true; value: readonly string[] } | { ok: false; code: OperationsK03ErrorCode; reason: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', reason: `${label} must be an array of non-empty strings` };
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isNonEmptySafeString(item, 256)) {
      return { ok: false, code: 'SCHEMA_MISMATCH', reason: `${label}[${i}] must be a non-empty string` };
    }
    out.push(item);
  }
  return { ok: true, value: Object.freeze(out) };
}

function parseResourceRequirement(
  raw: unknown,
  label: string,
):
  | { ok: true; value: K03ResourceRequirement }
  | { ok: false; code: OperationsK03ErrorCode; reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', reason: `${label} must be a plain object` };
  }
  const id = raw['id'];
  if (typeof id !== 'string' || !K03_IDENTIFIER_RE.test(id) || PROTOTYPE_KEYS.has(id)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', reason: `${label}.id must be a valid resource identifier` };
  }
  const kind = raw['kind'];
  if (!isOpsResourceKind(kind)) {
    return { ok: false, code: 'UNSUPPORTED_BINDING', reason: `${label}.kind is missing or invalid` };
  }
  const locality = raw['locality'];
  if (locality !== undefined && locality !== 'local' && locality !== 'remote') {
    return { ok: false, code: 'SCHEMA_MISMATCH', reason: `${label}.locality must be 'local' or 'remote'` };
  }
  const relPath = raw['relPath'];
  if (relPath !== undefined) {
    if (typeof relPath !== 'string') {
      return { ok: false, code: 'SCHEMA_MISMATCH', reason: `${label}.relPath must be a string` };
    }
    try {
      assertSafeK03RelPath(relPath, `${label}.relPath`);
    } catch (error) {
      if (error instanceof OperationsK03Error) {
        return { ok: false, code: error.code, reason: sanitizePortableHostText(error.message) };
      }
      return {
        ok: false,
        code: 'SCHEMA_MISMATCH',
        reason: sanitizePortableHostText(error instanceof Error ? error.message : String(error)),
      };
    }
  }
  const spec = raw['spec'];
  if (spec !== undefined && !isPlainRecord(spec)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', reason: `${label}.spec must be a plain object` };
  }
  return {
    ok: true,
    value: Object.freeze({
      id,
      kind,
      ...(locality !== undefined ? { locality } : {}),
      ...(relPath !== undefined ? { relPath } : {}),
      ...(spec !== undefined ? { spec: Object.freeze({ ...spec }) } : {}),
    }),
  };
}

function parseRequirements(
  raw: unknown,
):
  | { ok: true; value: K03HostRequirements }
  | { ok: false; code: OperationsK03ErrorCode; reason: string } {
  if (raw === undefined) {
    return { ok: true, value: Object.freeze({}) };
  }
  if (!isPlainRecord(raw)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', reason: 'ops.requirements must be a plain object' };
  }
  let capabilities: readonly string[] | undefined;
  if (raw['capabilities'] !== undefined) {
    const parsed = parseStringArray(raw['capabilities'], 'ops.requirements.capabilities');
    if (!parsed.ok) return parsed;
    capabilities = parsed.value;
  }
  let crews: readonly string[] | undefined;
  if (raw['crews'] !== undefined) {
    const parsed = parseStringArray(raw['crews'], 'ops.requirements.crews');
    if (!parsed.ok) return parsed;
    crews = parsed.value;
  }
  let scopes: readonly string[] | undefined;
  if (raw['scopes'] !== undefined) {
    const parsed = parseStringArray(raw['scopes'], 'ops.requirements.scopes');
    if (!parsed.ok) return parsed;
    scopes = parsed.value;
  }
  const requireCommandLane = raw['requireCommandLane'];
  if (requireCommandLane !== undefined && typeof requireCommandLane !== 'boolean') {
    return {
      ok: false,
      code: 'SCHEMA_MISMATCH',
      reason: 'ops.requirements.requireCommandLane must be a boolean',
    };
  }
  let resources: readonly K03ResourceRequirement[] | undefined;
  if (raw['resources'] !== undefined) {
    if (!Array.isArray(raw['resources'])) {
      return {
        ok: false,
        code: 'SCHEMA_MISMATCH',
        reason: 'ops.requirements.resources must be an array',
      };
    }
    const parsedResources: K03ResourceRequirement[] = [];
    for (let i = 0; i < raw['resources'].length; i += 1) {
      const entry = parseResourceRequirement(raw['resources'][i], `ops.requirements.resources[${i}]`);
      if (!entry.ok) return entry;
      parsedResources.push(entry.value);
    }
    resources = Object.freeze(parsedResources);
  }
  return {
    ok: true,
    value: Object.freeze({
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(crews !== undefined ? { crews } : {}),
      ...(scopes !== undefined ? { scopes } : {}),
      ...(requireCommandLane !== undefined ? { requireCommandLane } : {}),
      ...(resources !== undefined ? { resources } : {}),
    }),
  };
}

function parseWriteFences(
  raw: unknown,
):
  | { ok: true; value: readonly OpsWriteFence[] }
  | { ok: false; code: OperationsK03ErrorCode; reason: string } {
  if (raw === undefined) {
    return { ok: true, value: Object.freeze([]) };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', reason: 'ops.writeFences must be an array' };
  }
  const out: OpsWriteFence[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainRecord(entry)) {
      return { ok: false, code: 'SCHEMA_MISMATCH', reason: `ops.writeFences[${i}] must be a plain object` };
    }
    const resourceId = entry['resourceId'];
    if (
      typeof resourceId !== 'string' ||
      !K03_IDENTIFIER_RE.test(resourceId) ||
      PROTOTYPE_KEYS.has(resourceId)
    ) {
      return {
        ok: false,
        code: 'SCHEMA_MISMATCH',
        reason: `ops.writeFences[${i}].resourceId must be a valid resource identifier`,
      };
    }
    const resourceKind = entry['resourceKind'];
    if (!isOpsResourceKind(resourceKind)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_BINDING',
        reason: `ops.writeFences[${i}].resourceKind is missing or invalid`,
      };
    }
    const fenceToken = entry['fenceToken'];
    if (!isFenceScalar(fenceToken)) {
      return {
        ok: false,
        code: 'SCHEMA_MISMATCH',
        reason: `ops.writeFences[${i}].fenceToken must be a non-empty string or non-negative integer`,
      };
    }
    const resourceRev = entry['resourceRev'];
    if (!isFenceScalar(resourceRev)) {
      return {
        ok: false,
        code: 'SCHEMA_MISMATCH',
        reason: `ops.writeFences[${i}].resourceRev must be a non-empty string or non-negative integer`,
      };
    }
    out.push(
      Object.freeze({
        resourceId,
        resourceKind,
        fenceToken,
        resourceRev,
      }),
    );
  }
  return { ok: true, value: Object.freeze(out) };
}

function locateRawOpsCandidate(source: unknown): { found: boolean; raw: unknown } {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return { found: false, raw: undefined };
  }
  const rec = source as Record<string, unknown>;
  const directOpsExecution = rec['opsExecution'];
  if (directOpsExecution !== undefined && directOpsExecution !== null) {
    return { found: true, raw: directOpsExecution };
  }
  const directOps = rec['ops'];
  if (directOps !== undefined && directOps !== null) {
    return { found: true, raw: directOps };
  }
  for (const containerKey of ['x', 'spec', 'consumes'] as const) {
    const container = rec[containerKey];
    if (container !== null && typeof container === 'object' && !Array.isArray(container)) {
      const nested = (container as Record<string, unknown>)['ops'];
      if (nested !== undefined && nested !== null) {
        return { found: true, raw: nested };
      }
    }
  }
  return { found: false, raw: undefined };
}

export function extractOpsExecutionContext(source: unknown): ExtractedOpsExecutionContext {
  const located = locateRawOpsCandidate(source);
  if (!located.found) {
    return Object.freeze({ kind: 'absent' });
  }
  const raw = located.raw;
  if (!isPlainRecord(raw)) {
    return Object.freeze({
      kind: 'invalid',
      code: 'SCHEMA_MISMATCH',
      portableReason: 'ops execution context must be a plain object',
    });
  }
  const projectId = raw['projectId'];
  if (typeof projectId !== 'string' || !K03_IDENTIFIER_RE.test(projectId)) {
    return Object.freeze({
      kind: 'invalid',
      code: 'SCHEMA_MISMATCH',
      portableReason: 'ops.projectId must be a valid identifier',
    });
  }
  const requestId = raw['requestId'];
  if (!isNonEmptySafeString(requestId, 256)) {
    return Object.freeze({
      kind: 'invalid',
      code: 'SCHEMA_MISMATCH',
      portableReason: 'ops.requestId must be a non-empty string',
    });
  }
  const workflowId = raw['workflowId'];
  if (workflowId !== undefined && !isNonEmptySafeString(workflowId, 256)) {
    return Object.freeze({
      kind: 'invalid',
      code: 'SCHEMA_MISMATCH',
      portableReason: 'ops.workflowId must be a non-empty string when present',
    });
  }
  const requirements = parseRequirements(raw['requirements']);
  if (!requirements.ok) {
    return Object.freeze({
      kind: 'invalid',
      code: requirements.code,
      portableReason: sanitizePortableHostText(requirements.reason),
    });
  }
  const writeFences = parseWriteFences(raw['writeFences']);
  if (!writeFences.ok) {
    return Object.freeze({
      kind: 'invalid',
      code: writeFences.code,
      portableReason: sanitizePortableHostText(writeFences.reason),
    });
  }

  return Object.freeze({
    kind: 'present',
    context: Object.freeze({
      projectId,
      ...(workflowId !== undefined ? { workflowId } : {}),
      requestId,
      requirements: requirements.value,
      writeFences: writeFences.value,
    }),
  });
}

export function preflightOpsExecutionSync(
  bundle: HostAuthorityBundle,
  context: OpsExecutionContext,
): ExecutionGuardVerdict {
  if (bundle.bindings.kind === 'invalid') {
    return Object.freeze({
      ok: false,
      code: bundle.bindings.code,
      portableReason: bundle.bindings.portableReason,
    });
  }

  // T05 strict scope rule: when Host policy restricts allowedScopes, an ops
  // context cannot bypass scope enforcement by omitting requirements.scopes.
  if (
    bundle.policy.allowedScopes !== undefined &&
    (context.requirements.scopes ?? []).length === 0
  ) {
    return Object.freeze({
      ok: false,
      code: 'INCOMPATIBLE_HOST',
      portableReason: 'operation omits required scopes while Host policy restricts allowedScopes',
    });
  }

  if (
    (context.requirements.resources ?? []).length > 0 &&
    bundle.bindings.kind === 'absent'
  ) {
    return Object.freeze({
      ok: false,
      code: 'UNSUPPORTED_BINDING',
      portableReason: 'Host has no local resource bindings configured for required operation resources',
    });
  }

  const bindingsData =
    bundle.bindings.kind === 'present' ? bundle.bindings.data : EMPTY_HOST_RESOURCE_BINDINGS;

  let preflightResult: ReturnType<typeof preflightHostOperation>;
  try {
    preflightResult = preflightHostOperation(context.requirements, bindingsData, bundle.policy);
  } catch (error) {
    if (error instanceof OperationsK03Error) {
      return Object.freeze({
        ok: false,
        code: error.code,
        portableReason: sanitizePortableHostText(error.message),
      });
    }
    return Object.freeze({
      ok: false,
      code: 'INCOMPATIBLE_HOST',
      portableReason: sanitizePortableHostText(
        error instanceof Error ? error.message : String(error),
      ),
    });
  }

  const resolvedById = new Map<string, ResolvedHostResourceBinding>();
  for (const resolved of preflightResult.resolvedBindings) {
    resolvedById.set(resolved.resourceId, resolved);
  }

  for (const fence of context.writeFences) {
    if (
      !K03_IDENTIFIER_RE.test(fence.resourceId) ||
      PROTOTYPE_KEYS.has(fence.resourceId) ||
      !isOpsResourceKind(fence.resourceKind)
    ) {
      return Object.freeze({
        ok: false,
        code: 'UNSUPPORTED_BINDING',
        portableReason: sanitizePortableHostText(
          `invalid write fence resource '${fence.resourceId}'`,
        ),
      });
    }

    const resolved = resolvedById.get(fence.resourceId);
    if (resolved !== undefined) {
      if (resolved.resourceKind !== fence.resourceKind) {
        return Object.freeze({
          ok: false,
          code: 'UNSUPPORTED_BINDING',
          portableReason: sanitizePortableHostText(
            `write fence resource '${fence.resourceId}' kind '${fence.resourceKind}' mismatches resolved kind '${resolved.resourceKind}'`,
          ),
        });
      }
      continue;
    }

    if (
      bundle.bindings.kind === 'present' &&
      Object.prototype.hasOwnProperty.call(bundle.bindings.data.bindings, fence.resourceId)
    ) {
      const configured = bundle.bindings.data.bindings[fence.resourceId]!;
      if (configured.resourceKind !== fence.resourceKind) {
        return Object.freeze({
          ok: false,
          code: 'UNSUPPORTED_BINDING',
          portableReason: sanitizePortableHostText(
            `write fence resource '${fence.resourceId}' kind '${fence.resourceKind}' mismatches Host binding kind '${configured.resourceKind}'`,
          ),
        });
      }
      if (configured.kind === 'local') {
        try {
          resolveHostResourceBinding(
            { id: fence.resourceId, kind: fence.resourceKind, locality: 'local' },
            bundle.bindings.data,
            bundle.policy,
          );
        } catch (error) {
          if (error instanceof OperationsK03Error) {
            return Object.freeze({
              ok: false,
              code: error.code,
              portableReason: sanitizePortableHostText(error.message),
            });
          }
          return Object.freeze({
            ok: false,
            code: 'DENIED_LOCAL_PATH',
            portableReason: sanitizePortableHostText(
              error instanceof Error ? error.message : String(error),
            ),
          });
        }
      }
      continue;
    }

    if (isOpsLocalResourceKind(fence.resourceKind)) {
      return Object.freeze({
        ok: false,
        code: 'UNSUPPORTED_BINDING',
        portableReason: sanitizePortableHostText(
          `no Host resource binding configured for fenced local resource '${fence.resourceId}'`,
        ),
      });
    }
  }

  return Object.freeze({
    ok: true,
    portableSummary: summarizeHostPreflightPortable(preflightResult),
    resolvedBindings: preflightResult.resolvedBindings,
    fences: Object.freeze([...context.writeFences]),
  });
}

function classifyFenceRejection(
  code: string | undefined,
  reason: string | undefined,
  fence: OpsWriteFence,
  currentResourceRev: string | number | undefined,
): ExecutionGuardErrorCode {
  if (code === 'STALE_REVISION') return 'STALE_REVISION';
  if (
    currentResourceRev !== undefined &&
    String(currentResourceRev) !== String(fence.resourceRev)
  ) {
    return 'STALE_REVISION';
  }
  const combined = `${code ?? ''} ${reason ?? ''}`;
  if (/\b(?:stale_?rev|resource_?rev|revision)\b/i.test(combined)) {
    return 'STALE_REVISION';
  }
  return 'STALE_FENCE';
}

export async function enforceHostExecutionGuard(
  params: EnforceHostExecutionGuardParams,
): Promise<ExecutionGuardVerdict> {
  const syncVerdict = preflightOpsExecutionSync(params.bundle, params.context);
  if (!syncVerdict.ok) {
    return syncVerdict;
  }

  const shouldCheckFences =
    params.context.writeFences.length > 0 && params.requireFenceCheck !== false;

  if (shouldCheckFences) {
    const checkFence = params.hub?.checkOpsWriteFence;
    if (checkFence === undefined) {
      return Object.freeze({
        ok: false,
        code: 'FENCE_UNREACHABLE',
        portableReason: 'Hub client does not support T02 write-fence-check',
      });
    }

    for (const fence of params.context.writeFences) {
      try {
        const res = await checkFence(
          {
            projectId: params.context.projectId,
            resourceId: fence.resourceId,
            requestId: params.context.requestId,
            fenceToken: fence.fenceToken,
            resourceRev: fence.resourceRev,
            ...(params.context.workflowId !== undefined
              ? { workflowId: params.context.workflowId }
              : {}),
          },
          params.signal,
        );
        if (res.allowed !== true) {
          const code = classifyFenceRejection(
            res.code,
            res.reason,
            fence,
            res.currentResourceRev,
          );
          const detail = res.reason ?? res.code ?? 'write-fence-check denied';
          return Object.freeze({
            ok: false,
            code,
            portableReason: sanitizePortableHostText(
              `write fence denied for resource '${fence.resourceId}': ${detail}`,
            ),
          });
        }
      } catch (error) {
        if (error instanceof HubError) {
          let code: ExecutionGuardErrorCode;
          if (error.status === 409) {
            code = classifyFenceRejection(error.code, error.message, fence, undefined);
          } else if (error.status === 401) {
            code = 'REVOKED_AUTH';
          } else if (error.status === 403) {
            code = 'FORBIDDEN';
          } else {
            code = 'FENCE_UNREACHABLE';
          }
          return Object.freeze({
            ok: false,
            code,
            portableReason: sanitizePortableHostText(
              `write fence check failed for resource '${fence.resourceId}': ${error.message}`,
            ),
          });
        }
        return Object.freeze({
          ok: false,
          code: 'FENCE_UNREACHABLE',
          portableReason: sanitizePortableHostText(
            `write fence check unreachable for resource '${fence.resourceId}': ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        });
      }
    }
  }

  return syncVerdict;
}

export function hostPolicyFromSnapshot(snapshot: ManagedShiftPolicySnapshot): HostPolicy {
  const effectiveCrews = snapshot.policy.shiftCrews ?? snapshot.policy.allowedCrews ?? [];
  const effectiveScopes = snapshot.policy.shiftScopes ?? snapshot.policy.allowedScopes;
  return Object.freeze({
    remoteControl: true as const,
    defPolicy: snapshot.policy.defPolicy,
    artifactPolicy: snapshot.policy.artifactPolicy,
    allowCommandLane: snapshot.policy.allowCommandLane,
    permissionModeCeiling: snapshot.policy.permissionModeCeiling,
    allowedWorkdirRoots: snapshot.policy.allowedWorkdirRoots,
    allowedCrews: effectiveCrews,
    ...(effectiveScopes !== undefined ? { allowedScopes: effectiveScopes } : {}),
    ...(snapshot.policy.allowedCapabilities !== undefined
      ? { allowedCapabilities: snapshot.policy.allowedCapabilities }
      : {}),
    ...(snapshot.policy.allowedHarnesses !== undefined
      ? { allowedHarnesses: snapshot.policy.allowedHarnesses }
      : {}),
    ...(snapshot.policy.maxConcurrentAgents !== undefined
      ? { maxConcurrentAgents: snapshot.policy.maxConcurrentAgents }
      : {}),
    ...(snapshot.policy.dispatchCap !== undefined
      ? { dispatchCap: snapshot.policy.dispatchCap }
      : {}),
    ...(snapshot.policy.pinnedDigests !== undefined
      ? { pinnedDigests: snapshot.policy.pinnedDigests }
      : {}),
    defApprovalMode: snapshot.policy.defApprovalMode,
    allowHubAutoFetch: snapshot.policy.allowHubAutoFetch,
    ...(snapshot.allowedSignersText !== undefined
      ? { allowedSignersText: snapshot.allowedSignersText }
      : {}),
    approvedSignerKeyIds: snapshot.approvedSignerKeyIds,
  });
}

export async function verifyWorkerOpsOrder(
  params: VerifyWorkerOpsOrderParams,
): Promise<VerifyWorkerOpsOrderResult> {
  const extracted = extractOpsExecutionContext(params.order);
  if (extracted.kind === 'absent') {
    return Object.freeze({ ok: true });
  }
  if (extracted.kind === 'invalid') {
    return Object.freeze({
      ok: false,
      code: extracted.code,
      reason: extracted.portableReason,
    });
  }

  const env = params.env ?? process.env;
  let bundle: HostAuthorityBundle;
  try {
    const snapshot = readHostPolicySnapshot(env);
    if (snapshot !== undefined) {
      const bindings = loadHostBindingsState(env);
      if (bindings.kind === 'invalid') {
        return Object.freeze({
          ok: false,
          code: bindings.code,
          reason: bindings.portableReason,
        });
      }
      const actualDigest = bindings.kind === 'present' ? bindings.digest : null;
      if (params.expectedBindingsDigest !== undefined) {
        if ((snapshot.bindingsDigest ?? null) !== params.expectedBindingsDigest) {
          return Object.freeze({
            ok: false,
            code: 'INCOMPATIBLE_HOST',
            reason: 'Host policy snapshot bindingsDigest changed since worker boot',
          });
        }
        if (actualDigest !== params.expectedBindingsDigest) {
          return Object.freeze({
            ok: false,
            code: 'INCOMPATIBLE_HOST',
            reason: 'Host resource bindings changed since worker boot',
          });
        }
      }
      if (snapshot.bindingsDigest !== undefined && actualDigest !== snapshot.bindingsDigest) {
        return Object.freeze({
          ok: false,
          code: 'INCOMPATIBLE_HOST',
          reason: 'Host resource bindings changed since shift policy snapshot was sealed',
        });
      }
      bundle = buildHostAuthorityBundle(hostPolicyFromSnapshot(snapshot), bindings);
    } else {
      bundle = loadHostAuthorityBundle(defaultHostPolicyPath(env), env);
      if (params.expectedBindingsDigest !== undefined) {
        if (bundle.bindings.kind === 'invalid') {
          return Object.freeze({
            ok: false,
            code: bundle.bindings.code,
            reason: bundle.bindings.portableReason,
          });
        }
        const actualDigest = bundle.bindings.kind === 'present' ? bundle.bindings.digest : null;
        if (actualDigest !== params.expectedBindingsDigest) {
          return Object.freeze({
            ok: false,
            code: 'INCOMPATIBLE_HOST',
            reason: 'Host resource bindings changed since worker boot',
          });
        }
      }
    }
  } catch (error) {
    return Object.freeze({
      ok: false,
      code: 'REVOKED_AUTH',
      reason: sanitizePortableHostText(
        error instanceof Error ? error.message : String(error),
      ),
    });
  }

  const verdict = await enforceHostExecutionGuard({
    bundle,
    context: extracted.context,
    ...(params.hub !== undefined ? { hub: params.hub } : {}),
    requireFenceCheck: params.requireFenceCheck ?? extracted.context.writeFences.length > 0,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  });

  if (!verdict.ok) {
    return Object.freeze({
      ok: false,
      code: verdict.code,
      reason: verdict.portableReason,
    });
  }

  return Object.freeze({ ok: true, verdict });
}
