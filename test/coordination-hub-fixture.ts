/**
 * Hermetic in-memory stateful Hub fixture implementing all 15
 * `/api/ops/coordination/*` routes matching `typicalday/owenloop-service#561`.
 *
 * Uses zero TCP sockets and zero filesystem state so every test runs cleanly
 * under strict sandboxes with deterministic clocks and optional fault injection.
 */

import { createHash } from 'node:crypto';
import { canonicalValueBytes } from '../src/crypto/index.ts';
import {
  OPS_COORD_DEFAULT_LEASE_TTL_MS,
  OPS_COORD_DEFAULT_LIST_LIMIT,
  OPS_COORD_DIGEST_KINDS,
  OPS_COORD_GRANT_OPS,
  OPS_COORD_MAX_LAUNCH_INPUTS_BYTES,
  OPS_COORD_MAX_LEASE_TTL_MS,
  OPS_COORD_MAX_LIST_LIMIT,
  OPS_COORD_MAX_MEMBERS,
  OPS_COORD_MAX_OUTCOME_PAYLOAD_BYTES,
  OPS_COORD_MAX_REASON_LEN,
  OPS_COORD_MAX_RESOURCE_KEY_LEN,
  OPS_COORD_MIN_LEASE_TTL_MS,
  OPS_COORD_NAMESPACE_RE,
  OPS_COORD_OUTCOME_TYPE_RE,
  OPS_COORD_RECONCILE_RESOLUTIONS,
} from '../packages/work/src/hub/coordination-types.ts';
import type {
  OpsCoordClaimEventRow,
  OpsCoordClaimMemberRow,
  OpsCoordClaimRow,
  OpsCoordClaimState,
  OpsCoordDestDigestEntry,
  OpsCoordDestinationInput,
  OpsCoordDigestKind,
  OpsCoordGrantOp,
  OpsCoordGrantRow,
  OpsCoordMemberRefInput,
  OpsCoordOutboxDeliveryState,
  OpsCoordOutboxRow,
  OpsCoordOutcomeInput,
  OpsCoordReconcileResolution,
  OpsCoordSourceAllowEntry,
} from '../packages/work/src/hub/coordination-types.ts';
import type { RecordedCall, RouteResult } from './hubkit.ts';

export interface FixturePrincipal {
  token: string;
  kind: 'member' | 'agent';
  id: string;
  role: string;
  canManageTokens?: boolean;
  /** Empty array = zero-scope coordination service identity; non-empty = broad-scope agent (denied 403). */
  scopes?: string[];
  agentId?: string;
}

export interface SeedSourceArtifactInput {
  projectId: string;
  instanceId: string;
  rootWorkflowId?: string;
  defName: string;
  defVersion?: number;
  defDigest: string;
  digestKind: OpsCoordDigestKind;
  path: string;
  acceptedVersion: number;
  value: unknown;
}

export interface SeededSourceArtifact {
  projectId: string;
  instanceId: string;
  rootWorkflowId: string;
  defName: string;
  defVersion: number;
  defDigest: string;
  digestKind: OpsCoordDigestKind;
  path: string;
  acceptedVersion: number;
  canonicalBytes: Uint8Array;
  valueDigest: string;
  r2Key: string | null;
  r2Hash: string | null;
  r2Size: number | null;
}

export interface SeedDestDefInput {
  defDigest: string;
  digestKind: OpsCoordDigestKind;
  workflowName: string;
  defVersion?: number;
}

export interface SeedOperationInput {
  projectId: string;
  operationId: string;
  pinnedRev: number;
  snapshotDigest: string;
}

export interface InjectedFault {
  method: string;
  pathname: string;
  mode: 'drop-after-commit' | 'drop-before-commit';
}

const R2_INLINE_THRESHOLD_BYTES = 65_536;
const DIGEST_KIND_SET: ReadonlySet<string> = new Set<OpsCoordDigestKind>(OPS_COORD_DIGEST_KINDS);
const GRANT_OP_SET: ReadonlySet<string> = new Set<OpsCoordGrantOp>(OPS_COORD_GRANT_OPS);
const RECONCILE_SET: ReadonlySet<string> = new Set<OpsCoordReconcileResolution>(OPS_COORD_RECONCILE_RESOLUTIONS);

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256Prefixed(value: unknown): string {
  return `sha256:${sha256Hex(canonicalValueBytes(value))}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function errRes(status: number, error: string, message: string): RouteResult {
  return { status, json: { error, message } };
}

function okRes(json: unknown): RouteResult {
  return { status: 200, json };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseBody(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface CoordinationHubFixture {
  readonly calls: RecordedCall[];
  readonly fetch: typeof globalThis.fetch;
  nowMs(): number;
  advanceMs(deltaMs: number): number;
  addPrincipal(principal: FixturePrincipal): void;
  removeToken(token: string): void;
  seedSourceArtifact(input: SeedSourceArtifactInput): SeededSourceArtifact;
  getSourceArtifactBytes(projectId: string, instanceId: string, path: string): Uint8Array;
  seedDestDef(input: SeedDestDefInput): void;
  seedOperation(input: SeedOperationInput): void;
  injectNextFault(fault: InjectedFault): void;
  handleRequest(req: {
    method: string;
    url: URL;
    body: string | undefined;
    authorization: string | null;
  }): RouteResult;
}

export function createCoordinationHubFixture(opts: { startMs?: number } = {}): CoordinationHubFixture {
  let clockMs = opts.startMs ?? 1_700_000_000_000;
  let seqId = 0;
  const nextId = (prefix: string): string => `${prefix}_${++seqId}`;

  const calls: RecordedCall[] = [];
  const principals = new Map<string, FixturePrincipal>();
  const serviceIdentityNames = new Set<string>();
  const grants = new Map<string, OpsCoordGrantRow>();
  const sources = new Map<string, SeededSourceArtifact>();
  const destDefs = new Map<string, { defDigest: string; digestKind: OpsCoordDigestKind; workflowName: string; defVersion: number }>();
  const operations = new Map<string, SeedOperationInput>();

  const claims = new Map<string, OpsCoordClaimRow>();
  const claimMembers = new Map<string, OpsCoordClaimMemberRow[]>();
  const claimEvents = new Map<string, OpsCoordClaimEventRow[]>();
  const lockGeneration = new Map<string, number>();
  const acquireReplay = new Map<string, { claimId: string; requestDigest: string; supersededClaimId?: string }>();
  const outcomeReplay = new Map<string, { claimId: string; commitDigest: string; receiptKeys: string[] }>();
  const outbox = new Map<string, OpsCoordOutboxRow>();
  const faults: InjectedFault[] = [];

  const sourceKey = (projectId: string, instanceId: string, path: string): string =>
    `${projectId}\u0000${instanceId}\u0000${path}`;
  const destKey = (defDigest: string, digestKind: OpsCoordDigestKind): string =>
    `${digestKind}\u0000${defDigest}`;
  const opKey = (projectId: string, operationId: string): string => `${projectId}\u0000${operationId}`;
  const lockKey = (namespace: string, resourceKey: string): string => `${namespace}\u0000${resourceKey}`;
  const replayKey = (projectId: string, requestId: string): string => `${projectId}\u0000${requestId}`;

  function appendEvent(
    claim: OpsCoordClaimRow,
    eventKind: OpsCoordClaimEventRow['eventKind'],
    fromState: OpsCoordClaimState | null,
    toState: OpsCoordClaimState,
    actor: FixturePrincipal,
    reason: string | null = null,
    detail: Record<string, unknown> = {},
  ): void {
    const list = claimEvents.get(claim.claimId) ?? [];
    list.push({
      claimId: claim.claimId,
      seq: list.length + 1,
      eventKind,
      fromState,
      toState,
      generation: claim.generation,
      actorId: actor.agentId ?? actor.id,
      actorRole: actor.role,
      reason,
      detail,
      createdAt: clockMs,
    });
    claimEvents.set(claim.claimId, list);
  }

  function expireStaleClaims(): void {
    for (const claim of claims.values()) {
      if (claim.state === 'active' && claim.leaseExpiresAt <= clockMs) {
        const prev = claim.state;
        claim.state = 'reconciling';
        claim.updatedAt = clockMs;
        const list = claimEvents.get(claim.claimId) ?? [];
        list.push({
          claimId: claim.claimId,
          seq: list.length + 1,
          eventKind: 'expired_to_reconciling',
          fromState: prev,
          toState: 'reconciling',
          generation: claim.generation,
          actorId: 'system:lease-reaper',
          actorRole: 'system',
          reason: 'lease expired',
          detail: { leaseExpiresAt: claim.leaseExpiresAt, observedAt: clockMs },
          createdAt: clockMs,
        });
        claimEvents.set(claim.claimId, list);
      }
    }
  }

  function findActiveOrReconcilingLockHolder(namespace: string, resourceKey: string): OpsCoordClaimRow | undefined {
    for (const claim of claims.values()) {
      if (
        claim.namespace === namespace &&
        claim.resourceKey === resourceKey &&
        (claim.state === 'active' || claim.state === 'reconciling')
      ) {
        return claim;
      }
    }
    return undefined;
  }

  function liveGrantsForAgent(agentId: string): OpsCoordGrantRow[] {
    const result: OpsCoordGrantRow[] = [];
    for (const g of grants.values()) {
      if (g.agentId !== agentId) continue;
      if (g.revokedAt !== null) continue;
      if (g.expiresAt !== null && g.expiresAt <= clockMs) continue;
      result.push(g);
    }
    return result;
  }

  function authorizePrincipal(authHeader: string | null): { ok: true; principal: FixturePrincipal } | { ok: false; res: RouteResult } {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { ok: false, res: errRes(401, 'unauthorized', 'missing bearer token') };
    }
    const token = authHeader.slice('Bearer '.length);
    const principal = principals.get(token);
    if (!principal) {
      return { ok: false, res: errRes(401, 'unauthorized', 'invalid or expired token') };
    }
    // Broad-scope agent tokens (scopes.length > 0) are strictly denied 403 on all 15 endpoints.
    if (principal.kind === 'agent' && (principal.scopes?.length ?? 0) > 0) {
      return { ok: false, res: errRes(403, 'forbidden', 'broad-scope agent tokens are denied on coordination routes') };
    }
    return { ok: true, principal };
  }

  function findMatchingGrant(
    principal: FixturePrincipal,
    params: {
      projectId: string;
      namespace: string;
      requiredOps: OpsCoordGrantOp[];
      members?: OpsCoordMemberRefInput[];
      destination?: OpsCoordDestinationInput;
      leaseTtlMs?: number;
    },
  ): { ok: true; grant: OpsCoordGrantRow | null } | { ok: false; res: RouteResult } {
    if (principal.kind === 'member') {
      return { ok: true, grant: null };
    }
    const agentId = principal.agentId ?? principal.id;
    const candidates = liveGrantsForAgent(agentId).filter(
      (g) => g.projectId === params.projectId && g.namespace === params.namespace,
    );
    if (candidates.length === 0) {
      return { ok: false, res: errRes(403, 'forbidden', 'no live coordination grant for project/namespace') };
    }
    let matchedScopeGrant: OpsCoordGrantRow | null = null;
    for (const g of candidates) {
      const opsOk = params.requiredOps.every((op) => g.allowedOps.includes(op));
      if (!opsOk) continue;
      if (params.members !== undefined) {
        const membersOk = params.members.every((m) =>
          g.sourceAllowlist.some(
            (allow) =>
              allow.defDigest === m.defDigest &&
              allow.digestKind === m.digestKind &&
              allow.paths.includes(m.path),
          ),
        );
        if (!membersOk) continue;
      }
      if (params.destination !== undefined) {
        const destOk = g.destDigests.some(
          (d) => d.defDigest === params.destination!.defDigest && d.digestKind === params.destination!.digestKind,
        );
        if (!destOk) continue;
      }
      matchedScopeGrant = g;
      if (params.leaseTtlMs === undefined || params.leaseTtlMs <= g.maxLeaseTtlMs) {
        return { ok: true, grant: g };
      }
    }
    if (matchedScopeGrant !== null && params.leaseTtlMs !== undefined && params.leaseTtlMs > matchedScopeGrant.maxLeaseTtlMs) {
      return { ok: false, res: errRes(400, 'ops_policy_denied', 'requested leaseTtlMs exceeds grant maxLeaseTtlMs') };
    }
    return { ok: false, res: errRes(403, 'forbidden', 'coordination grant does not permit requested operation or scope') };
  }

  function validateOutcomesAndCreateReceipts(
    claim: OpsCoordClaimRow,
    principal: FixturePrincipal,
    commitRequestId: string,
    outcomesRaw: unknown,
  ): { ok: true; receipts: OpsCoordOutboxRow[]; replayed: boolean } | { ok: false; res: RouteResult } {
    if (!Array.isArray(outcomesRaw) || outcomesRaw.length === 0) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'outcomes must be a non-empty array') };
    }
    const members = claimMembers.get(claim.claimId) ?? [];
    const membersByOrdinal = new Map(members.map((m) => [m.ordinal, m]));
    const seenOrdinals = new Set<number>();
    const parsedOutcomes: OpsCoordOutcomeInput[] = [];

    for (const item of outcomesRaw) {
      if (!isRecord(item)) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', 'each outcome must be an object') };
      }
      const ordinal = item['ordinal'];
      const outcomeType = item['outcomeType'];
      const payload = item['payload'];
      if (typeof ordinal !== 'number' || !Number.isInteger(ordinal) || !membersByOrdinal.has(ordinal)) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', `invalid member ordinal: ${String(ordinal)}`) };
      }
      if (seenOrdinals.has(ordinal)) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', `duplicate outcome ordinal: ${ordinal}`) };
      }
      seenOrdinals.add(ordinal);
      if (typeof outcomeType !== 'string' || !OPS_COORD_OUTCOME_TYPE_RE.test(outcomeType)) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', 'invalid outcomeType') };
      }
      if (!isRecord(payload)) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', 'outcome payload must be an object') };
      }
      const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (payloadBytes > OPS_COORD_MAX_OUTCOME_PAYLOAD_BYTES) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', 'outcome payload exceeds 65536 bytes') };
      }
      parsedOutcomes.push({ ordinal, outcomeType, payload });
    }

    const commitDigest = sha256Prefixed({
      claimId: claim.claimId,
      generation: claim.generation,
      outcomes: parsedOutcomes,
    });
    const rKey = `${claim.claimId}\u0000${commitRequestId}`;
    const existing = outcomeReplay.get(rKey);
    if (existing !== undefined) {
      if (existing.commitDigest !== commitDigest) {
        return { ok: false, res: errRes(409, 'ops_conflict', 'commit requestId replayed with different payload') };
      }
      const receipts = existing.receiptKeys
        .map((k) => outbox.get(k))
        .filter((r): r is OpsCoordOutboxRow => r !== undefined)
        .map(clone);
      return { ok: true, receipts, replayed: true };
    }

    const created: OpsCoordOutboxRow[] = [];
    for (const outcome of parsedOutcomes) {
      const member = membersByOrdinal.get(outcome.ordinal)!;
      const receiptKey = nextId('rcpt');
      const row: OpsCoordOutboxRow = {
        receiptKey,
        claimId: claim.claimId,
        ordinal: outcome.ordinal,
        projectId: claim.projectId,
        namespace: claim.namespace,
        resourceKey: claim.resourceKey,
        generation: claim.generation,
        rootWorkflowId: claim.rootWorkflowId,
        sourceProjectId: member.sourceProjectId,
        sourceWorkflowId: member.sourceWorkflowId,
        artifactPath: member.artifactPath,
        acceptedVersion: member.acceptedVersion,
        valueDigest: member.valueDigest,
        outcomeType: outcome.outcomeType,
        outcomePayload: clone(outcome.payload),
        outcomeDigest: sha256Prefixed(outcome.payload),
        commitRequestId,
        commitDigest,
        deliveryState: 'pending',
        ackKey: null,
        ackedBy: null,
        ackedAt: null,
        committedBy: principal.agentId ?? principal.id,
        committedAt: clockMs,
      };
      outbox.set(receiptKey, row);
      created.push(clone(row));
    }
    outcomeReplay.set(rKey, {
      claimId: claim.claimId,
      commitDigest,
      receiptKeys: created.map((r) => r.receiptKey),
    });
    return { ok: true, receipts: created, replayed: false };
  }

  function validateClaimLaunchInputs(
    principal: FixturePrincipal,
    body: Record<string, unknown>,
    requiredOps: OpsCoordGrantOp[],
  ):
    | {
        ok: true;
        projectId: string;
        namespace: string;
        resourceKey: string;
        requestId: string;
        members: OpsCoordMemberRefInput[];
        resolvedSources: SeededSourceArtifact[];
        destination: OpsCoordDestinationInput;
        destDef: { defDigest: string; digestKind: OpsCoordDigestKind; workflowName: string; defVersion: number };
        operationId: string | null;
        operationRev: number | null;
        operationSnapshotDigest: string | null;
        leaseTtlMs: number;
        externalEffectsPossible: boolean;
        grant: OpsCoordGrantRow | null;
      }
    | { ok: false; res: RouteResult } {
    const projectId = body['projectId'];
    const namespace = body['namespace'];
    const resourceKey = body['resourceKey'];
    const requestId = body['requestId'];
    const membersRaw = body['members'];
    const destRaw = body['destination'];
    const operationIdRaw = body['operationId'];
    const expectedPinnedRev = body['expectedPinnedRev'];
    const expectedSnapshotDigest = body['expectedSnapshotDigest'];
    const leaseTtlMsRaw = body['leaseTtlMs'];
    const externalEffectsPossible = body['externalEffectsPossible'] === true;

    // Enforce human-only operationId BEFORE Ops input checks.
    if (operationIdRaw !== undefined && operationIdRaw !== null && principal.kind !== 'member') {
      return { ok: false, res: errRes(403, 'forbidden', 'operationId launches are restricted to human principals') };
    }

    if (typeof projectId !== 'string' || projectId.length === 0) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'projectId is required') };
    }
    if (typeof namespace !== 'string' || !OPS_COORD_NAMESPACE_RE.test(namespace)) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'invalid namespace') };
    }
    if (typeof resourceKey !== 'string' || resourceKey.length === 0 || resourceKey.length > OPS_COORD_MAX_RESOURCE_KEY_LEN) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'invalid resourceKey') };
    }
    if (typeof requestId !== 'string' || requestId.length === 0) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'requestId is required') };
    }
    if (!Array.isArray(membersRaw) || membersRaw.length === 0 || membersRaw.length > OPS_COORD_MAX_MEMBERS) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'members must contain between 1 and 64 items') };
    }
    if (!isRecord(destRaw) || typeof destRaw['defDigest'] !== 'string' || !DIGEST_KIND_SET.has(String(destRaw['digestKind']))) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'invalid destination') };
    }
    const destination = destRaw as unknown as OpsCoordDestinationInput;
    if (destination.inputs !== undefined) {
      const inputBytes = Buffer.byteLength(JSON.stringify(destination.inputs), 'utf8');
      if (inputBytes > OPS_COORD_MAX_LAUNCH_INPUTS_BYTES) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', 'destination.inputs exceeds 65536 bytes') };
      }
    }

    const leaseTtlMs = leaseTtlMsRaw === undefined ? OPS_COORD_DEFAULT_LEASE_TTL_MS : leaseTtlMsRaw;
    if (
      typeof leaseTtlMs !== 'number' ||
      !Number.isInteger(leaseTtlMs) ||
      leaseTtlMs < OPS_COORD_MIN_LEASE_TTL_MS ||
      leaseTtlMs > OPS_COORD_MAX_LEASE_TTL_MS
    ) {
      return { ok: false, res: errRes(400, 'ops_input_invalid', 'leaseTtlMs out of bounds') };
    }

    const members: OpsCoordMemberRefInput[] = [];
    for (const m of membersRaw) {
      if (
        !isRecord(m) ||
        typeof m['projectId'] !== 'string' ||
        typeof m['instanceId'] !== 'string' ||
        typeof m['defDigest'] !== 'string' ||
        !DIGEST_KIND_SET.has(String(m['digestKind'])) ||
        typeof m['path'] !== 'string' ||
        typeof m['acceptedVersion'] !== 'number' ||
        typeof m['valueDigest'] !== 'string'
      ) {
        return { ok: false, res: errRes(400, 'ops_input_invalid', 'invalid member entry') };
      }
      members.push(m as unknown as OpsCoordMemberRefInput);
    }

    const grantCheck = findMatchingGrant(principal, {
      projectId,
      namespace,
      requiredOps,
      members,
      destination,
      leaseTtlMs,
    });
    if (!grantCheck.ok) return grantCheck;

    const resolvedSources: SeededSourceArtifact[] = [];
    for (const m of members) {
      const src = sources.get(sourceKey(m.projectId, m.instanceId, m.path));
      if (!src) {
        return { ok: false, res: errRes(404, 'ops_not_found', `source artifact not found: ${m.instanceId}/${m.path}`) };
      }
      if (
        src.defDigest !== m.defDigest ||
        src.digestKind !== m.digestKind ||
        src.acceptedVersion !== m.acceptedVersion ||
        src.valueDigest !== m.valueDigest
      ) {
        return { ok: false, res: errRes(409, 'ops_conflict', `source artifact digest/version mismatch for ${m.instanceId}/${m.path}`) };
      }
      resolvedSources.push(src);
    }

    const destDef = destDefs.get(destKey(destination.defDigest, destination.digestKind));
    if (!destDef) {
      return { ok: false, res: errRes(404, 'ops_not_found', 'destination definition not found') };
    }

    let operationId: string | null = null;
    let operationRev: number | null = null;
    let operationSnapshotDigest: string | null = null;
    if (typeof operationIdRaw === 'string' && operationIdRaw.length > 0) {
      const op = operations.get(opKey(projectId, operationIdRaw));
      if (!op) {
        return { ok: false, res: errRes(404, 'ops_not_found', `operation not found: ${operationIdRaw}`) };
      }
      if (expectedPinnedRev !== undefined && op.pinnedRev !== expectedPinnedRev) {
        return { ok: false, res: errRes(409, 'ops_conflict', 'operation pinnedRev mismatch') };
      }
      if (expectedSnapshotDigest !== undefined && op.snapshotDigest !== expectedSnapshotDigest) {
        return { ok: false, res: errRes(409, 'ops_conflict', 'operation snapshotDigest mismatch') };
      }
      operationId = op.operationId;
      operationRev = op.pinnedRev;
      operationSnapshotDigest = op.snapshotDigest;
    }

    return {
      ok: true,
      projectId,
      namespace,
      resourceKey,
      requestId,
      members,
      resolvedSources,
      destination,
      destDef,
      operationId,
      operationRev,
      operationSnapshotDigest,
      leaseTtlMs,
      externalEffectsPossible,
      grant: grantCheck.grant,
    };
  }

  function handleRequest(req: {
    method: string;
    url: URL;
    body: string | undefined;
    authorization: string | null;
  }): RouteResult {
    const auth = authorizePrincipal(req.authorization);
    if (!auth.ok) return auth.res;
    const principal = auth.principal;

    expireStaleClaims();

    const method = req.method.toUpperCase();
    const pathname = req.url.pathname;
    const search = req.url.searchParams;

    // 1. POST /api/ops/coordination/service-identities
    if (method === 'POST' && pathname === '/api/ops/coordination/service-identities') {
      if (principal.kind !== 'member' || principal.canManageTokens !== true) {
        return errRes(403, 'forbidden', 'service-identities mint requires human admin manage_tokens permission');
      }
      const body = parseBody(req.body);
      if (!body || typeof body['name'] !== 'string' || body['name'].trim().length === 0) {
        return errRes(400, 'ops_input_invalid', 'name is required');
      }
      const name = body['name'].trim();
      if (serviceIdentityNames.has(name)) {
        return errRes(409, 'ops_conflict', `service identity already exists: ${name}`);
      }
      serviceIdentityNames.add(name);
      const agentId = nextId('ag_svc');
      const tokenId = nextId('tok_svc');
      const token = `olp_${sha256Hex(`${agentId}:${tokenId}:${clockMs}`).slice(0, 32)}`;
      principals.set(token, {
        token,
        kind: 'agent',
        id: agentId,
        agentId,
        role: 'agent',
        scopes: [],
      });
      return okRes({
        text: `Minted zero-scope service identity ${name} (${agentId}).`,
        agentId,
        tokenId,
        name,
        scopes: [],
        token,
      });
    }

    // 2. POST /api/ops/coordination/grants
    if (method === 'POST' && pathname === '/api/ops/coordination/grants') {
      if (principal.kind !== 'member' || principal.canManageTokens !== true) {
        return errRes(403, 'forbidden', 'grant creation requires human admin manage_tokens permission');
      }
      const body = parseBody(req.body);
      if (!body) return errRes(400, 'ops_input_invalid', 'invalid JSON body');
      const agentId = body['agentId'];
      const projectId = body['projectId'];
      const namespace = body['namespace'];
      const sourceAllowlist = body['sourceAllowlist'];
      const destDigests = body['destDigests'];
      const allowedOps = body['allowedOps'];
      const maxLeaseTtlMs = body['maxLeaseTtlMs'] ?? OPS_COORD_DEFAULT_LEASE_TTL_MS;
      const expiresAt = body['expiresAt'] ?? null;

      if (
        typeof agentId !== 'string' || agentId.length === 0 ||
        typeof projectId !== 'string' || projectId.length === 0 ||
        typeof namespace !== 'string' || !OPS_COORD_NAMESPACE_RE.test(namespace) ||
        !Array.isArray(sourceAllowlist) ||
        !Array.isArray(destDigests) ||
        !Array.isArray(allowedOps) || allowedOps.length === 0 ||
        !allowedOps.every((op) => typeof op === 'string' && GRANT_OP_SET.has(op)) ||
        typeof maxLeaseTtlMs !== 'number' ||
        maxLeaseTtlMs < OPS_COORD_MIN_LEASE_TTL_MS ||
        maxLeaseTtlMs > OPS_COORD_MAX_LEASE_TTL_MS ||
        (expiresAt !== null && typeof expiresAt !== 'number')
      ) {
        return errRes(400, 'ops_input_invalid', 'invalid grant payload');
      }

      const grant: OpsCoordGrantRow = {
        grantId: nextId('gr'),
        agentId,
        projectId,
        namespace,
        sourceAllowlist: clone(sourceAllowlist as OpsCoordSourceAllowEntry[]),
        destDigests: clone(destDigests as OpsCoordDestDigestEntry[]),
        allowedOps: [...(allowedOps as OpsCoordGrantOp[])],
        maxLeaseTtlMs,
        expiresAt,
        createdBy: principal.id,
        createdAt: clockMs,
        revokedBy: null,
        revokedAt: null,
        revokeReason: null,
      };
      grants.set(grant.grantId, grant);
      return okRes({ text: `Created coordination grant ${grant.grantId}.`, grant: clone(grant) });
    }

    // 3. GET /api/ops/coordination/grants
    if (method === 'GET' && pathname === '/api/ops/coordination/grants') {
      const projectId = search.get('projectId') ?? undefined;
      const agentIdFilter = search.get('agentId') ?? undefined;
      const namespace = search.get('namespace') ?? undefined;
      const includeRevoked = search.get('includeRevoked') === 'true';
      const limitRaw = search.get('limit');
      const limit = limitRaw !== null ? Math.min(Number(limitRaw), OPS_COORD_MAX_LIST_LIMIT) : OPS_COORD_DEFAULT_LIST_LIMIT;

      if (principal.kind === 'agent') {
        const selfId = principal.agentId ?? principal.id;
        if (agentIdFilter !== undefined && agentIdFilter !== selfId) {
          return errRes(403, 'forbidden', 'service identities may only list their own grants');
        }
      }

      const items = [...grants.values()]
        .filter((g) => {
          if (principal.kind === 'agent' && g.agentId !== (principal.agentId ?? principal.id)) return false;
          if (!includeRevoked && g.revokedAt !== null) return false;
          if (projectId !== undefined && g.projectId !== projectId) return false;
          if (agentIdFilter !== undefined && g.agentId !== agentIdFilter) return false;
          if (namespace !== undefined && g.namespace !== namespace) return false;
          return true;
        })
        .slice(0, limit)
        .map(clone);
      return okRes({ text: `Listed ${items.length} coordination grant(s).`, grants: items });
    }

    // 4. POST /api/ops/coordination/grants/:grantId/revoke
    const revokeGrantMatch = /^\/api\/ops\/coordination\/grants\/([^/]+)\/revoke$/.exec(pathname);
    if (method === 'POST' && revokeGrantMatch !== null) {
      if (principal.kind !== 'member' || principal.canManageTokens !== true) {
        return errRes(403, 'forbidden', 'grant revocation requires human admin manage_tokens permission');
      }
      const grantId = decodeURIComponent(revokeGrantMatch[1]!);
      const grant = grants.get(grantId);
      if (!grant) return errRes(404, 'ops_not_found', `grant not found: ${grantId}`);
      const body = parseBody(req.body);
      if (!body) return errRes(400, 'ops_input_invalid', 'invalid JSON body');
      const reason = body['reason'];
      if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > OPS_COORD_MAX_REASON_LEN)) {
        return errRes(400, 'ops_input_invalid', 'invalid revoke reason');
      }
      if (grant.revokedAt !== null) {
        return okRes({ text: `Grant ${grantId} already revoked.`, grant: clone(grant), alreadyRevoked: true });
      }
      grant.revokedBy = principal.id;
      grant.revokedAt = clockMs;
      grant.revokeReason = typeof reason === 'string' ? reason : null;
      return okRes({ text: `Revoked grant ${grantId}.`, grant: clone(grant), alreadyRevoked: false });
    }

    // 5. POST /api/ops/coordination/claims
    if (method === 'POST' && pathname === '/api/ops/coordination/claims') {
      const body = parseBody(req.body);
      if (!body) return errRes(400, 'ops_input_invalid', 'invalid JSON body');
      const validated = validateClaimLaunchInputs(principal, body, ['claim_acquire']);
      if (!validated.ok) return validated.res;

      const reqDigest = sha256Prefixed({
        projectId: validated.projectId,
        namespace: validated.namespace,
        resourceKey: validated.resourceKey,
        members: validated.members,
        destination: validated.destination,
        operationId: validated.operationId,
        expectedPinnedRev: body['expectedPinnedRev'] ?? null,
        expectedSnapshotDigest: body['expectedSnapshotDigest'] ?? null,
        leaseTtlMs: validated.leaseTtlMs,
        externalEffectsPossible: validated.externalEffectsPossible,
      });

      const rKey = replayKey(validated.projectId, validated.requestId);
      const existingReplay = acquireReplay.get(rKey);
      if (existingReplay !== undefined) {
        if (existingReplay.requestDigest !== reqDigest) {
          return errRes(409, 'ops_conflict', 'requestId replayed with different claim payload');
        }
        const existingClaim = claims.get(existingReplay.claimId)!;
        return okRes({
          text: `Replayed claim ${existingClaim.claimId}.`,
          claim: clone(existingClaim),
          members: clone(claimMembers.get(existingClaim.claimId) ?? []),
          events: clone(claimEvents.get(existingClaim.claimId) ?? []),
          replayed: true,
        });
      }

      const holder = findActiveOrReconcilingLockHolder(validated.namespace, validated.resourceKey);
      if (holder !== undefined) {
        return errRes(
          409,
          'ops_conflict',
          `resource (${validated.namespace}, ${validated.resourceKey}) is held by claim ${holder.claimId} in state ${holder.state}`,
        );
      }

      const lKey = lockKey(validated.namespace, validated.resourceKey);
      const generation = (lockGeneration.get(lKey) ?? 0) + 1;
      lockGeneration.set(lKey, generation);

      const claimId = nextId('clm');
      const claim: OpsCoordClaimRow = {
        claimId,
        projectId: validated.projectId,
        requestId: validated.requestId,
        requestDigest: reqDigest,
        namespace: validated.namespace,
        resourceKey: validated.resourceKey,
        generation,
        state: 'active',
        externalEffectsPossible: validated.externalEffectsPossible,
        rootWorkflowId: nextId('wf_root'),
        destWorkflowName: validated.destination.workflowName ?? validated.destDef.workflowName,
        destDefVersion: validated.destDef.defVersion,
        destDefDigest: validated.destDef.defDigest,
        destDigestKind: validated.destDef.digestKind,
        operationId: validated.operationId,
        operationRev: validated.operationRev,
        operationSnapshotDigest: validated.operationSnapshotDigest,
        supersedesClaimId: null,
        supersededByClaimId: null,
        leaseTtlMs: validated.leaseTtlMs,
        leaseExpiresAt: clockMs + validated.leaseTtlMs,
        claimedBy: principal.agentId ?? principal.id,
        claimedByKind: principal.kind,
        grantId: validated.grant?.grantId ?? null,
        createdAt: clockMs,
        updatedAt: clockMs,
        closedAt: null,
        closeReason: null,
      };
      const memberRows: OpsCoordClaimMemberRow[] = validated.resolvedSources.map((src, ordinal) => ({
        claimId,
        ordinal,
        sourceProjectId: src.projectId,
        sourceWorkflowId: src.instanceId,
        sourceRootWorkflowId: src.rootWorkflowId,
        sourceDefName: src.defName,
        sourceDefVersion: src.defVersion,
        sourceDefDigest: src.defDigest,
        sourceDigestKind: src.digestKind,
        artifactPath: src.path,
        acceptedVersion: src.acceptedVersion,
        valueDigest: src.valueDigest,
        r2Key: src.r2Key,
        r2Hash: src.r2Hash,
        r2Size: src.r2Size,
      }));
      claims.set(claimId, claim);
      claimMembers.set(claimId, memberRows);
      claimEvents.set(claimId, []);
      appendEvent(claim, 'acquired', null, 'active', principal);
      acquireReplay.set(rKey, { claimId, requestDigest: reqDigest });

      return okRes({
        text: `Acquired claim ${claimId} at generation ${generation}.`,
        claim: clone(claim),
        members: clone(memberRows),
        events: clone(claimEvents.get(claimId) ?? []),
        replayed: false,
      });
    }

    // 6. GET /api/ops/coordination/claims
    if (method === 'GET' && pathname === '/api/ops/coordination/claims') {
      const projectId = search.get('projectId') ?? undefined;
      const namespace = search.get('namespace') ?? undefined;
      const resourceKey = search.get('resourceKey') ?? undefined;
      const state = search.get('state') ?? undefined;
      const limitRaw = search.get('limit');
      const limit = limitRaw !== null ? Math.min(Number(limitRaw), OPS_COORD_MAX_LIST_LIMIT) : OPS_COORD_DEFAULT_LIST_LIMIT;

      let agentLiveGrants: OpsCoordGrantRow[] | null = null;
      if (principal.kind === 'agent') {
        agentLiveGrants = liveGrantsForAgent(principal.agentId ?? principal.id).filter((g) =>
          g.allowedOps.includes('claim_inspect'),
        );
        if (projectId !== undefined && namespace !== undefined) {
          if (!agentLiveGrants.some((g) => g.projectId === projectId && g.namespace === namespace)) {
            return errRes(403, 'forbidden', 'no live claim_inspect grant for requested project/namespace');
          }
        }
      }

      const items = [...claims.values()]
        .filter((c) => {
          if (agentLiveGrants !== null && !agentLiveGrants.some((g) => g.projectId === c.projectId && g.namespace === c.namespace)) {
            return false;
          }
          if (projectId !== undefined && c.projectId !== projectId) return false;
          if (namespace !== undefined && c.namespace !== namespace) return false;
          if (resourceKey !== undefined && c.resourceKey !== resourceKey) return false;
          if (state !== undefined && c.state !== state) return false;
          return true;
        })
        .slice(0, limit)
        .map(clone);
      return okRes({ text: `Listed ${items.length} claim(s).`, claims: items });
    }

    // 7. GET /api/ops/coordination/claims/:claimId
    const getClaimMatch = /^\/api\/ops\/coordination\/claims\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && getClaimMatch !== null) {
      const claimId = decodeURIComponent(getClaimMatch[1]!);
      const projectId = search.get('projectId');
      if (!projectId) return errRes(400, 'ops_input_invalid', 'projectId query parameter is required');
      const claim = claims.get(claimId);
      if (!claim || claim.projectId !== projectId) {
        return errRes(404, 'ops_not_found', `claim not found: ${claimId}`);
      }
      const grantCheck = findMatchingGrant(principal, {
        projectId: claim.projectId,
        namespace: claim.namespace,
        requiredOps: ['claim_inspect'],
      });
      if (!grantCheck.ok) return grantCheck.res;

      const currentFenceGeneration = lockGeneration.get(lockKey(claim.namespace, claim.resourceKey)) ?? claim.generation;
      return okRes({
        text: `Claim ${claimId} (${claim.state}, generation ${claim.generation}).`,
        claim: clone(claim),
        members: clone(claimMembers.get(claimId) ?? []),
        events: clone(claimEvents.get(claimId) ?? []),
        currentFenceGeneration,
      });
    }

    // 8. POST /api/ops/coordination/claims/:claimId/renew
    const renewMatch = /^\/api\/ops\/coordination\/claims\/([^/]+)\/renew$/.exec(pathname);
    if (method === 'POST' && renewMatch !== null) {
      const claimId = decodeURIComponent(renewMatch[1]!);
      const body = parseBody(req.body);
      if (!body || typeof body['projectId'] !== 'string' || typeof body['expectedGeneration'] !== 'number') {
        return errRes(400, 'ops_input_invalid', 'projectId and expectedGeneration are required');
      }
      const claim = claims.get(claimId);
      if (!claim || claim.projectId !== body['projectId']) {
        return errRes(404, 'ops_not_found', `claim not found: ${claimId}`);
      }
      const leaseTtlMs = body['leaseTtlMs'] === undefined ? claim.leaseTtlMs : body['leaseTtlMs'];
      if (
        typeof leaseTtlMs !== 'number' ||
        !Number.isInteger(leaseTtlMs) ||
        leaseTtlMs < OPS_COORD_MIN_LEASE_TTL_MS ||
        leaseTtlMs > OPS_COORD_MAX_LEASE_TTL_MS
      ) {
        return errRes(400, 'ops_input_invalid', 'leaseTtlMs out of bounds');
      }
      const grantCheck = findMatchingGrant(principal, {
        projectId: claim.projectId,
        namespace: claim.namespace,
        requiredOps: ['claim_renew'],
        leaseTtlMs,
      });
      if (!grantCheck.ok) return grantCheck.res;

      if (claim.generation !== body['expectedGeneration']) {
        return errRes(409, 'ops_conflict', `stale expectedGeneration: expected ${claim.generation}`);
      }
      if (claim.state !== 'active') {
        return errRes(409, 'ops_conflict', `cannot renew claim in state ${claim.state}`);
      }
      claim.leaseTtlMs = leaseTtlMs;
      claim.leaseExpiresAt = clockMs + leaseTtlMs;
      claim.updatedAt = clockMs;
      if (body['externalEffectsPossible'] === true && !claim.externalEffectsPossible) {
        claim.externalEffectsPossible = true;
        appendEvent(claim, 'effects_marked', 'active', 'active', principal);
      }
      appendEvent(claim, 'renewed', 'active', 'active', principal, null, { leaseExpiresAt: claim.leaseExpiresAt });
      return okRes({
        text: `Renewed claim ${claimId}.`,
        claim: clone(claim),
        events: clone(claimEvents.get(claimId) ?? []),
      });
    }

    // 9. POST /api/ops/coordination/claims/:claimId/revoke
    const revokeClaimMatch = /^\/api\/ops\/coordination\/claims\/([^/]+)\/revoke$/.exec(pathname);
    if (method === 'POST' && revokeClaimMatch !== null) {
      const claimId = decodeURIComponent(revokeClaimMatch[1]!);
      const body = parseBody(req.body);
      if (!body || typeof body['projectId'] !== 'string') {
        return errRes(400, 'ops_input_invalid', 'projectId is required');
      }
      const claim = claims.get(claimId);
      if (!claim || claim.projectId !== body['projectId']) {
        return errRes(404, 'ops_not_found', `claim not found: ${claimId}`);
      }
      const grantCheck = findMatchingGrant(principal, {
        projectId: claim.projectId,
        namespace: claim.namespace,
        requiredOps: ['claim_revoke'],
      });
      if (!grantCheck.ok) return grantCheck.res;

      if (body['expectedGeneration'] !== undefined && body['expectedGeneration'] !== claim.generation) {
        return errRes(409, 'ops_conflict', `stale expectedGeneration: expected ${claim.generation}`);
      }
      if (claim.state !== 'active' && claim.state !== 'reconciling') {
        return errRes(409, 'ops_conflict', `cannot revoke claim in state ${claim.state}`);
      }
      const reason = typeof body['reason'] === 'string' ? body['reason'] : null;
      const fromState = claim.state;
      claim.state = 'revoked';
      claim.updatedAt = clockMs;
      claim.closedAt = clockMs;
      claim.closeReason = reason;
      appendEvent(claim, 'revoked', fromState, 'revoked', principal, reason);
      return okRes({
        text: `Revoked claim ${claimId}.`,
        claim: clone(claim),
        events: clone(claimEvents.get(claimId) ?? []),
      });
    }

    // 10. POST /api/ops/coordination/claims/:claimId/reconcile
    const reconcileMatch = /^\/api\/ops\/coordination\/claims\/([^/]+)\/reconcile$/.exec(pathname);
    if (method === 'POST' && reconcileMatch !== null) {
      const claimId = decodeURIComponent(reconcileMatch[1]!);
      const body = parseBody(req.body);
      if (
        !body ||
        typeof body['projectId'] !== 'string' ||
        typeof body['expectedGeneration'] !== 'number' ||
        typeof body['resolution'] !== 'string' ||
        !RECONCILE_SET.has(body['resolution'])
      ) {
        return errRes(400, 'ops_input_invalid', 'projectId, expectedGeneration, and valid resolution are required');
      }
      const resolution = body['resolution'] as OpsCoordReconcileResolution;
      const claim = claims.get(claimId);
      if (!claim || claim.projectId !== body['projectId']) {
        return errRes(404, 'ops_not_found', `claim not found: ${claimId}`);
      }
      const requiredOps: OpsCoordGrantOp[] =
        resolution === 'completed' ? ['claim_reconcile', 'outcome_commit'] : ['claim_reconcile'];
      const grantCheck = findMatchingGrant(principal, {
        projectId: claim.projectId,
        namespace: claim.namespace,
        requiredOps,
      });
      if (!grantCheck.ok) return grantCheck.res;

      if (claim.generation !== body['expectedGeneration']) {
        return errRes(409, 'ops_conflict', `stale expectedGeneration: expected ${claim.generation}`);
      }

      if (resolution === 'completed') {
        const requestId = body['requestId'];
        if (typeof requestId !== 'string' || requestId.length === 0) {
          return errRes(400, 'ops_input_invalid', 'requestId is required when resolution is completed');
        }
        // Allow idempotent replay if already completed by the same commit requestId.
        if (claim.state === 'completed') {
          const replayCheck = validateOutcomesAndCreateReceipts(claim, principal, requestId, body['outcomes']);
          if (!replayCheck.ok) return replayCheck.res;
          if (!replayCheck.replayed) {
            return errRes(409, 'ops_conflict', 'claim is already completed with a different commit requestId');
          }
          return okRes({
            text: `Replayed reconcile(completed) for claim ${claimId}.`,
            claim: clone(claim),
            events: clone(claimEvents.get(claimId) ?? []),
            receipts: replayCheck.receipts,
            replayed: true,
          });
        }
        if (claim.state !== 'reconciling') {
          return errRes(409, 'ops_conflict', `cannot reconcile claim in state ${claim.state}`);
        }
        const committed = validateOutcomesAndCreateReceipts(claim, principal, requestId, body['outcomes']);
        if (!committed.ok) return committed.res;
        const reason = typeof body['reason'] === 'string' ? body['reason'] : null;
        claim.state = 'completed';
        claim.updatedAt = clockMs;
        claim.closedAt = clockMs;
        claim.closeReason = reason;
        appendEvent(claim, 'reconciled', 'reconciling', 'completed', principal, reason, { resolution: 'completed' });
        appendEvent(claim, 'completed', 'completed', 'completed', principal, reason);
        return okRes({
          text: `Reconciled claim ${claimId} as completed.`,
          claim: clone(claim),
          events: clone(claimEvents.get(claimId) ?? []),
          receipts: committed.receipts,
          replayed: committed.replayed,
        });
      }

      if (claim.state !== 'reconciling') {
        return errRes(409, 'ops_conflict', `cannot reconcile claim in state ${claim.state}`);
      }
      const reason = typeof body['reason'] === 'string' ? body['reason'] : null;
      claim.state = resolution;
      claim.updatedAt = clockMs;
      claim.closedAt = clockMs;
      claim.closeReason = reason;
      appendEvent(claim, 'reconciled', 'reconciling', resolution, principal, reason, { resolution });
      if (resolution === 'expired') {
        appendEvent(claim, 'expired', 'expired', 'expired', principal, reason);
      }
      return okRes({
        text: `Reconciled claim ${claimId} as ${resolution}.`,
        claim: clone(claim),
        events: clone(claimEvents.get(claimId) ?? []),
        receipts: [],
        replayed: false,
      });
    }

    // 11. POST /api/ops/coordination/claims/:claimId/supersede
    const supersedeMatch = /^\/api\/ops\/coordination\/claims\/([^/]+)\/supersede$/.exec(pathname);
    if (method === 'POST' && supersedeMatch !== null) {
      const oldClaimId = decodeURIComponent(supersedeMatch[1]!);
      const body = parseBody(req.body);
      if (!body || typeof body['expectedGeneration'] !== 'number') {
        return errRes(400, 'ops_input_invalid', 'expectedGeneration is required');
      }
      const oldClaim = claims.get(oldClaimId);
      if (!oldClaim || oldClaim.projectId !== body['projectId']) {
        return errRes(404, 'ops_not_found', `claim not found: ${oldClaimId}`);
      }

      const validated = validateClaimLaunchInputs(
        principal,
        {
          ...body,
          namespace: oldClaim.namespace,
          resourceKey: oldClaim.resourceKey,
        },
        ['claim_supersede', 'claim_acquire'],
      );
      if (!validated.ok) return validated.res;

      const reqDigest = sha256Prefixed({
        supersedesClaimId: oldClaimId,
        expectedGeneration: body['expectedGeneration'],
        projectId: validated.projectId,
        namespace: oldClaim.namespace,
        resourceKey: oldClaim.resourceKey,
        members: validated.members,
        destination: validated.destination,
        operationId: validated.operationId,
        leaseTtlMs: validated.leaseTtlMs,
        externalEffectsPossible: validated.externalEffectsPossible,
        reason: body['reason'] ?? null,
      });

      const rKey = replayKey(validated.projectId, validated.requestId);
      const existingReplay = acquireReplay.get(rKey);
      if (existingReplay !== undefined) {
        if (existingReplay.requestDigest !== reqDigest) {
          return errRes(409, 'ops_conflict', 'supersede requestId replayed with different payload');
        }
        const newClaim = claims.get(existingReplay.claimId)!;
        return okRes({
          text: `Replayed supersede for ${oldClaimId} -> ${newClaim.claimId}.`,
          supersededClaim: clone(oldClaim),
          claim: clone(newClaim),
          members: clone(claimMembers.get(newClaim.claimId) ?? []),
          events: clone(claimEvents.get(newClaim.claimId) ?? []),
          replayed: true,
        });
      }

      if (oldClaim.generation !== body['expectedGeneration']) {
        return errRes(409, 'ops_conflict', `stale expectedGeneration: expected ${oldClaim.generation}`);
      }
      if (oldClaim.state !== 'active') {
        return errRes(409, 'ops_conflict', `cannot supersede claim in state ${oldClaim.state}`);
      }

      const lKey = lockKey(oldClaim.namespace, oldClaim.resourceKey);
      const generation = (lockGeneration.get(lKey) ?? oldClaim.generation) + 1;
      lockGeneration.set(lKey, generation);

      const newClaimId = nextId('clm');
      const reason = typeof body['reason'] === 'string' ? body['reason'] : null;
      oldClaim.state = 'superseded';
      oldClaim.supersededByClaimId = newClaimId;
      oldClaim.updatedAt = clockMs;
      oldClaim.closedAt = clockMs;
      oldClaim.closeReason = reason;
      appendEvent(oldClaim, 'superseded', 'active', 'superseded', principal, reason, { supersededByClaimId: newClaimId });

      const newClaim: OpsCoordClaimRow = {
        claimId: newClaimId,
        projectId: validated.projectId,
        requestId: validated.requestId,
        requestDigest: reqDigest,
        namespace: oldClaim.namespace,
        resourceKey: oldClaim.resourceKey,
        generation,
        state: 'active',
        externalEffectsPossible: validated.externalEffectsPossible,
        rootWorkflowId: nextId('wf_root'),
        destWorkflowName: validated.destination.workflowName ?? validated.destDef.workflowName,
        destDefVersion: validated.destDef.defVersion,
        destDefDigest: validated.destDef.defDigest,
        destDigestKind: validated.destDef.digestKind,
        operationId: validated.operationId,
        operationRev: validated.operationRev,
        operationSnapshotDigest: validated.operationSnapshotDigest,
        supersedesClaimId: oldClaimId,
        supersededByClaimId: null,
        leaseTtlMs: validated.leaseTtlMs,
        leaseExpiresAt: clockMs + validated.leaseTtlMs,
        claimedBy: principal.agentId ?? principal.id,
        claimedByKind: principal.kind,
        grantId: validated.grant?.grantId ?? null,
        createdAt: clockMs,
        updatedAt: clockMs,
        closedAt: null,
        closeReason: null,
      };
      const memberRows: OpsCoordClaimMemberRow[] = validated.resolvedSources.map((src, ordinal) => ({
        claimId: newClaimId,
        ordinal,
        sourceProjectId: src.projectId,
        sourceWorkflowId: src.instanceId,
        sourceRootWorkflowId: src.rootWorkflowId,
        sourceDefName: src.defName,
        sourceDefVersion: src.defVersion,
        sourceDefDigest: src.defDigest,
        sourceDigestKind: src.digestKind,
        artifactPath: src.path,
        acceptedVersion: src.acceptedVersion,
        valueDigest: src.valueDigest,
        r2Key: src.r2Key,
        r2Hash: src.r2Hash,
        r2Size: src.r2Size,
      }));
      claims.set(newClaimId, newClaim);
      claimMembers.set(newClaimId, memberRows);
      claimEvents.set(newClaimId, []);
      appendEvent(newClaim, 'acquired', null, 'active', principal, reason, { supersedesClaimId: oldClaimId });
      acquireReplay.set(rKey, { claimId: newClaimId, requestDigest: reqDigest, supersededClaimId: oldClaimId });

      return okRes({
        text: `Superseded claim ${oldClaimId} with ${newClaimId} at generation ${generation}.`,
        supersededClaim: clone(oldClaim),
        claim: clone(newClaim),
        members: clone(memberRows),
        events: clone(claimEvents.get(newClaimId) ?? []),
        replayed: false,
      });
    }

    // 12. POST /api/ops/coordination/claims/:claimId/outcomes
    const outcomesMatch = /^\/api\/ops\/coordination\/claims\/([^/]+)\/outcomes$/.exec(pathname);
    if (method === 'POST' && outcomesMatch !== null) {
      const claimId = decodeURIComponent(outcomesMatch[1]!);
      const body = parseBody(req.body);
      if (
        !body ||
        typeof body['projectId'] !== 'string' ||
        typeof body['expectedGeneration'] !== 'number' ||
        typeof body['requestId'] !== 'string' ||
        body['requestId'].length === 0
      ) {
        return errRes(400, 'ops_input_invalid', 'projectId, expectedGeneration, and requestId are required');
      }
      const claim = claims.get(claimId);
      if (!claim || claim.projectId !== body['projectId']) {
        return errRes(404, 'ops_not_found', `claim not found: ${claimId}`);
      }
      const grantCheck = findMatchingGrant(principal, {
        projectId: claim.projectId,
        namespace: claim.namespace,
        requiredOps: ['outcome_commit'],
      });
      if (!grantCheck.ok) return grantCheck.res;

      if (claim.generation !== body['expectedGeneration']) {
        return errRes(409, 'ops_conflict', `stale expectedGeneration: expected ${claim.generation}`);
      }

      if (claim.state === 'completed') {
        const replayCheck = validateOutcomesAndCreateReceipts(claim, principal, body['requestId'], body['outcomes']);
        if (!replayCheck.ok) return replayCheck.res;
        if (!replayCheck.replayed) {
          return errRes(409, 'ops_conflict', 'claim is already completed');
        }
        return okRes({
          text: `Replayed outcomes for claim ${claimId}.`,
          claim: clone(claim),
          receipts: replayCheck.receipts,
          replayed: true,
        });
      }

      if (claim.state !== 'active') {
        return errRes(409, 'ops_conflict', `cannot commit outcomes for claim in state ${claim.state}`);
      }

      const committed = validateOutcomesAndCreateReceipts(claim, principal, body['requestId'], body['outcomes']);
      if (!committed.ok) return committed.res;

      claim.state = 'completed';
      claim.updatedAt = clockMs;
      claim.closedAt = clockMs;
      appendEvent(claim, 'completed', 'active', 'completed', principal);
      return okRes({
        text: `Committed ${committed.receipts.length} outcome receipt(s) for claim ${claimId}.`,
        claim: clone(claim),
        receipts: committed.receipts,
        replayed: committed.replayed,
      });
    }

    // 13. GET /api/ops/coordination/outbox
    if (method === 'GET' && pathname === '/api/ops/coordination/outbox') {
      const projectId = search.get('projectId') ?? undefined;
      const claimId = search.get('claimId') ?? undefined;
      const namespace = search.get('namespace') ?? undefined;
      const resourceKey = search.get('resourceKey') ?? undefined;
      const sourceWorkflowId = search.get('sourceWorkflowId') ?? undefined;
      const artifactPath = search.get('artifactPath') ?? undefined;
      const deliveryState = (search.get('deliveryState') ?? undefined) as OpsCoordOutboxDeliveryState | undefined;
      const limitRaw = search.get('limit');
      const limit = limitRaw !== null ? Math.min(Number(limitRaw), OPS_COORD_MAX_LIST_LIMIT) : OPS_COORD_DEFAULT_LIST_LIMIT;

      let agentLiveGrants: OpsCoordGrantRow[] | null = null;
      if (principal.kind === 'agent') {
        agentLiveGrants = liveGrantsForAgent(principal.agentId ?? principal.id).filter((g) =>
          g.allowedOps.includes('outbox_read'),
        );
        if (projectId !== undefined && namespace !== undefined) {
          if (!agentLiveGrants.some((g) => g.projectId === projectId && g.namespace === namespace)) {
            return errRes(403, 'forbidden', 'no live outbox_read grant for requested project/namespace');
          }
        }
      }

      const items = [...outbox.values()]
        .filter((r) => {
          if (agentLiveGrants !== null && !agentLiveGrants.some((g) => g.projectId === r.projectId && g.namespace === r.namespace)) {
            return false;
          }
          if (projectId !== undefined && r.projectId !== projectId) return false;
          if (claimId !== undefined && r.claimId !== claimId) return false;
          if (namespace !== undefined && r.namespace !== namespace) return false;
          if (resourceKey !== undefined && r.resourceKey !== resourceKey) return false;
          if (sourceWorkflowId !== undefined && r.sourceWorkflowId !== sourceWorkflowId) return false;
          if (artifactPath !== undefined && r.artifactPath !== artifactPath) return false;
          if (deliveryState !== undefined && r.deliveryState !== deliveryState) return false;
          return true;
        })
        .slice(0, limit)
        .map(clone);
      return okRes({ text: `Listed ${items.length} outbox receipt(s).`, receipts: items });
    }

    // 14. GET /api/ops/coordination/outbox/:receiptKey
    const getOutboxMatch = /^\/api\/ops\/coordination\/outbox\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && getOutboxMatch !== null) {
      const receiptKey = decodeURIComponent(getOutboxMatch[1]!);
      const projectId = search.get('projectId');
      if (!projectId) return errRes(400, 'ops_input_invalid', 'projectId query parameter is required');
      const receipt = outbox.get(receiptKey);
      if (!receipt || receipt.projectId !== projectId) {
        return errRes(404, 'ops_not_found', `receipt not found: ${receiptKey}`);
      }
      const grantCheck = findMatchingGrant(principal, {
        projectId: receipt.projectId,
        namespace: receipt.namespace,
        requiredOps: ['outbox_read'],
      });
      if (!grantCheck.ok) return grantCheck.res;
      return okRes({ text: `Receipt ${receiptKey} (${receipt.deliveryState}).`, receipt: clone(receipt) });
    }

    // 15. POST /api/ops/coordination/outbox/:receiptKey/ack
    const ackMatch = /^\/api\/ops\/coordination\/outbox\/([^/]+)\/ack$/.exec(pathname);
    if (method === 'POST' && ackMatch !== null) {
      const receiptKey = decodeURIComponent(ackMatch[1]!);
      const body = parseBody(req.body);
      if (
        !body ||
        typeof body['projectId'] !== 'string' ||
        typeof body['ackKey'] !== 'string' ||
        body['ackKey'].length === 0
      ) {
        return errRes(400, 'ops_input_invalid', 'projectId and ackKey are required');
      }
      const receipt = outbox.get(receiptKey);
      if (!receipt || receipt.projectId !== body['projectId']) {
        return errRes(404, 'ops_not_found', `receipt not found: ${receiptKey}`);
      }
      const grantCheck = findMatchingGrant(principal, {
        projectId: receipt.projectId,
        namespace: receipt.namespace,
        requiredOps: ['outbox_ack'],
      });
      if (!grantCheck.ok) return grantCheck.res;

      if (receipt.deliveryState === 'acked') {
        if (receipt.ackKey === body['ackKey']) {
          return okRes({ text: `Replayed ack for receipt ${receiptKey}.`, receipt: clone(receipt), replayed: true });
        }
        return errRes(409, 'ops_conflict', `receipt ${receiptKey} already acknowledged with a different ackKey`);
      }

      receipt.deliveryState = 'acked';
      receipt.ackKey = body['ackKey'];
      receipt.ackedBy = principal.agentId ?? principal.id;
      receipt.ackedAt = clockMs;
      return okRes({ text: `Acknowledged receipt ${receiptKey}.`, receipt: clone(receipt), replayed: false });
    }

    return errRes(404, 'ops_not_found', `no coordination route for ${method} ${pathname}`);
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const url = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const authorization = headers['authorization'] ?? null;
    calls.push({
      method,
      url: urlStr,
      pathname: url.pathname,
      body,
      authorization,
      headers,
      redirect: init?.redirect,
    });

    const faultIndex = faults.findIndex((f) => f.method.toUpperCase() === method && f.pathname === url.pathname);
    const fault = faultIndex >= 0 ? faults.splice(faultIndex, 1)[0] : undefined;

    if (fault?.mode === 'drop-before-commit') {
      throw new Error(`ECONNRESET: simulated drop before commit on ${method} ${url.pathname}`);
    }

    const result = handleRequest({ method, url, body, authorization });

    if (fault?.mode === 'drop-after-commit') {
      throw new Error(`ECONNRESET: simulated lost reply after server commit on ${method} ${url.pathname}`);
    }

    const resHeaders = { 'Content-Type': 'application/json', ...(result.headers ?? {}) };
    const payload = result.raw !== undefined ? result.raw : result.json === undefined ? '' : JSON.stringify(result.json);
    return new Response(payload, { status: result.status, headers: resHeaders });
  }) as typeof globalThis.fetch;

  return {
    calls,
    fetch: fetchImpl,
    nowMs: () => clockMs,
    advanceMs: (deltaMs: number) => {
      clockMs += deltaMs;
      return clockMs;
    },
    addPrincipal: (principal: FixturePrincipal) => {
      principals.set(principal.token, principal);
    },
    removeToken: (token: string) => {
      principals.delete(token);
    },
    seedSourceArtifact: (input: SeedSourceArtifactInput) => {
      const canonicalBytes = Uint8Array.from(canonicalValueBytes(input.value));
      const hashHex = sha256Hex(canonicalBytes);
      const valueDigest = `sha256:${hashHex}`;
      const isR2 = canonicalBytes.byteLength > R2_INLINE_THRESHOLD_BYTES;
      const seeded: SeededSourceArtifact = {
        projectId: input.projectId,
        instanceId: input.instanceId,
        rootWorkflowId: input.rootWorkflowId ?? input.instanceId,
        defName: input.defName,
        defVersion: input.defVersion ?? 1,
        defDigest: input.defDigest,
        digestKind: input.digestKind,
        path: input.path,
        acceptedVersion: input.acceptedVersion,
        canonicalBytes,
        valueDigest,
        r2Key: isR2 ? `r2://coordination/${input.projectId}/${input.instanceId}/${hashHex}` : null,
        r2Hash: isR2 ? hashHex : null,
        r2Size: isR2 ? canonicalBytes.byteLength : null,
      };
      sources.set(sourceKey(input.projectId, input.instanceId, input.path), seeded);
      return seeded;
    },
    getSourceArtifactBytes: (projectId: string, instanceId: string, path: string) => {
      const found = sources.get(sourceKey(projectId, instanceId, path));
      if (!found) throw new Error(`missing seeded source artifact ${projectId}/${instanceId}/${path}`);
      return Uint8Array.from(found.canonicalBytes);
    },
    seedDestDef: (input: SeedDestDefInput) => {
      destDefs.set(destKey(input.defDigest, input.digestKind), {
        defDigest: input.defDigest,
        digestKind: input.digestKind,
        workflowName: input.workflowName,
        defVersion: input.defVersion ?? 1,
      });
    },
    seedOperation: (input: SeedOperationInput) => {
      operations.set(opKey(input.projectId, input.operationId), input);
    },
    injectNextFault: (fault: InjectedFault) => {
      faults.push(fault);
    },
    handleRequest,
  };
}
