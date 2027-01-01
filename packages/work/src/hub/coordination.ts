/**
 * Typed HTTP client for the 16 `/api/ops/coordination/*` Hub routes.
 *
 * Uses single-object parameters per verb, percent-encodes path segments and
 * query parameters, omits undefined query entries, enforces `redirect: 'error'`,
 * supports a single 401 token-refresh retry via `onUnauthorized` (preserving
 * caller replay keys verbatim), and validates every 2xx response shape with
 * strict runtime guards. Mint responses redact malformed bodies so one-time
 * tokens never leak into error messages.
 */

import { parseRetryAfterHeaderMs } from '../../../../src/rate-limit-backoff.ts';
import { HubError } from './types.ts';
import {
  OPS_COORD_CLAIM_EVENT_KINDS,
  OPS_COORD_CLAIM_STATES,
  OPS_COORD_DESTINATION_STATUSES,
  OPS_COORD_DIGEST_KINDS,
  OPS_COORD_GRANT_OPS,
  OPS_COORD_OUTBOX_DELIVERY_STATES,
} from './coordination-types.ts';
import type {
  ListOpsCoordSourcesRequest,
  ListOpsCoordSourcesResponse,
  OpsCoordAckOutboxReceiptRequest,
  OpsCoordAckOutboxReceiptResponse,
  OpsCoordAcquireClaimRequest,
  OpsCoordAcquireClaimResponse,
  OpsCoordClaimEventKind,
  OpsCoordClaimEventRow,
  OpsCoordClaimMemberRow,
  OpsCoordClaimRow,
  OpsCoordClaimState,
  OpsCoordCommitOutcomesRequest,
  OpsCoordCommitOutcomesResponse,
  OpsCoordCreateGrantRequest,
  OpsCoordCreateGrantResponse,
  OpsCoordCreateServiceIdentityRequest,
  OpsCoordCreateServiceIdentityResponse,
  OpsCoordDestDigestEntry,
  OpsCoordDestinationOutputSnapshot,
  OpsCoordDestinationStatus,
  OpsCoordDigestKind,
  OpsCoordGetClaimRequest,
  OpsCoordGetClaimResponse,
  OpsCoordGetOutboxReceiptRequest,
  OpsCoordGetOutboxReceiptResponse,
  OpsCoordGrantOp,
  OpsCoordGrantRow,
  OpsCoordListClaimsRequest,
  OpsCoordListClaimsResponse,
  OpsCoordListGrantsRequest,
  OpsCoordListGrantsResponse,
  OpsCoordListOutboxRequest,
  OpsCoordListOutboxResponse,
  OpsCoordOutboxDeliveryState,
  OpsCoordOutboxRow,
  OpsCoordReconcileClaimRequest,
  OpsCoordReconcileClaimResponse,
  OpsCoordRenewClaimRequest,
  OpsCoordRenewClaimResponse,
  OpsCoordRevokeClaimRequest,
  OpsCoordRevokeClaimResponse,
  OpsCoordRevokeGrantRequest,
  OpsCoordRevokeGrantResponse,
  OpsCoordSourceAllowEntry,
  OpsCoordSourceArtifactRow,
  OpsCoordSupersedeClaimRequest,
  OpsCoordSupersedeClaimResponse,
} from './coordination-types.ts';

export interface HubCoordinationClientOptions {
  /** Hub origin, e.g. `https://hub.owenloop.dev` (trailing slashes stripped). */
  origin: string;
  /** Resolves the bearer token for each request. */
  getToken: () => Promise<string>;
  /** Override HTTP transport in tests or CLI adapters; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * Optional single-shot 401 refresh hook. When a request fails with HTTP 401,
   * the client calls this hook once with the failing bearer token. Returning a
   * non-empty refreshed token retries the identical request once (keeping any
   * caller `requestId` or `ackKey` untouched); returning null or undefined
   * propagates the original 401 `HubError`.
   */
  onUnauthorized?: (failedToken: string) => Promise<string | null | undefined>;
}

export interface HubCoordinationClient {
  createServiceIdentity(
    req: OpsCoordCreateServiceIdentityRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordCreateServiceIdentityResponse>;
  createGrant(
    req: OpsCoordCreateGrantRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordCreateGrantResponse>;
  listGrants(
    req?: OpsCoordListGrantsRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordListGrantsResponse>;
  revokeGrant(
    req: OpsCoordRevokeGrantRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordRevokeGrantResponse>;
  listSources(
    req?: ListOpsCoordSourcesRequest,
    signal?: AbortSignal,
  ): Promise<ListOpsCoordSourcesResponse>;
  acquireClaim(
    req: OpsCoordAcquireClaimRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordAcquireClaimResponse>;
  listClaims(
    req?: OpsCoordListClaimsRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordListClaimsResponse>;
  getClaim(
    req: OpsCoordGetClaimRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordGetClaimResponse>;
  renewClaim(
    req: OpsCoordRenewClaimRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordRenewClaimResponse>;
  revokeClaim(
    req: OpsCoordRevokeClaimRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordRevokeClaimResponse>;
  reconcileClaim(
    req: OpsCoordReconcileClaimRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordReconcileClaimResponse>;
  supersedeClaim(
    req: OpsCoordSupersedeClaimRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordSupersedeClaimResponse>;
  commitOutcomes(
    req: OpsCoordCommitOutcomesRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordCommitOutcomesResponse>;
  listOutbox(
    req?: OpsCoordListOutboxRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordListOutboxResponse>;
  getOutboxReceipt(
    req: OpsCoordGetOutboxReceiptRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordGetOutboxReceiptResponse>;
  ackOutboxReceipt(
    req: OpsCoordAckOutboxReceiptRequest,
    signal?: AbortSignal,
  ): Promise<OpsCoordAckOutboxReceiptResponse>;
}

// ---- runtime validation helpers ---------------------------------------------

const DIGEST_KIND_SET: ReadonlySet<string> = new Set<OpsCoordDigestKind>(OPS_COORD_DIGEST_KINDS);
const GRANT_OP_SET: ReadonlySet<string> = new Set<OpsCoordGrantOp>(OPS_COORD_GRANT_OPS);
const CLAIM_STATE_SET: ReadonlySet<string> = new Set<OpsCoordClaimState>(OPS_COORD_CLAIM_STATES);
const CLAIM_EVENT_KIND_SET: ReadonlySet<string> = new Set<OpsCoordClaimEventKind>(OPS_COORD_CLAIM_EVENT_KINDS);
const OUTBOX_STATE_SET: ReadonlySet<string> = new Set<OpsCoordOutboxDeliveryState>(OPS_COORD_OUTBOX_DELIVERY_STATES);
const DESTINATION_STATUS_SET: ReadonlySet<string> = new Set<OpsCoordDestinationStatus>(OPS_COORD_DESTINATION_STATUSES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isDigestKind(value: unknown): value is OpsCoordDigestKind {
  return typeof value === 'string' && DIGEST_KIND_SET.has(value);
}

function isGrantOp(value: unknown): value is OpsCoordGrantOp {
  return typeof value === 'string' && GRANT_OP_SET.has(value);
}

function isClaimState(value: unknown): value is OpsCoordClaimState {
  return typeof value === 'string' && CLAIM_STATE_SET.has(value);
}

function isClaimEventKind(value: unknown): value is OpsCoordClaimEventKind {
  return typeof value === 'string' && CLAIM_EVENT_KIND_SET.has(value);
}

function isOutboxDeliveryState(value: unknown): value is OpsCoordOutboxDeliveryState {
  return typeof value === 'string' && OUTBOX_STATE_SET.has(value);
}

function isDestinationStatus(value: unknown): value is OpsCoordDestinationStatus {
  return typeof value === 'string' && DESTINATION_STATUS_SET.has(value);
}

function isSourceArtifactRow(value: unknown): value is OpsCoordSourceArtifactRow {
  if (!isRecord(value)) return false;
  return (
    typeof value['projectId'] === 'string' &&
    typeof value['instanceId'] === 'string' &&
    typeof value['rootWorkflowId'] === 'string' &&
    typeof value['defName'] === 'string' &&
    isFiniteNumber(value['defVersion']) &&
    typeof value['defDigest'] === 'string' &&
    isDigestKind(value['digestKind']) &&
    typeof value['path'] === 'string' &&
    isFiniteNumber(value['acceptedVersion']) &&
    typeof value['valueDigest'] === 'string' &&
    isFiniteNumber(value['attributedAt'])
  );
}

function isDestinationOutputSnapshot(value: unknown): value is OpsCoordDestinationOutputSnapshot {
  if (!isRecord(value)) return false;
  return (
    typeof value['present'] === 'boolean' &&
    (value['acceptance'] === undefined || typeof value['acceptance'] === 'string') &&
    (value['version'] === undefined || isFiniteNumber(value['version'])) &&
    (value['valueDigest'] === undefined || typeof value['valueDigest'] === 'string') &&
    (value['expired'] === undefined || typeof value['expired'] === 'boolean')
  );
}

function isDestinationOutputsMap(value: unknown): value is Record<string, OpsCoordDestinationOutputSnapshot> {
  return isRecord(value) && Object.values(value).every(isDestinationOutputSnapshot);
}

function isSourceAllowEntry(value: unknown): value is OpsCoordSourceAllowEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value['defDigest'] === 'string' &&
    isDigestKind(value['digestKind']) &&
    Array.isArray(value['paths']) &&
    value['paths'].every((p) => typeof p === 'string')
  );
}

function isDestDigestEntry(value: unknown): value is OpsCoordDestDigestEntry {
  if (!isRecord(value)) return false;
  return typeof value['defDigest'] === 'string' && isDigestKind(value['digestKind']);
}

function isGrantRow(value: unknown): value is OpsCoordGrantRow {
  if (!isRecord(value)) return false;
  return (
    typeof value['grantId'] === 'string' &&
    typeof value['agentId'] === 'string' &&
    typeof value['projectId'] === 'string' &&
    typeof value['namespace'] === 'string' &&
    Array.isArray(value['sourceAllowlist']) &&
    value['sourceAllowlist'].every(isSourceAllowEntry) &&
    Array.isArray(value['destDigests']) &&
    value['destDigests'].every(isDestDigestEntry) &&
    Array.isArray(value['allowedOps']) &&
    value['allowedOps'].every(isGrantOp) &&
    isFiniteNumber(value['maxLeaseTtlMs']) &&
    isNullableFiniteNumber(value['expiresAt']) &&
    typeof value['createdBy'] === 'string' &&
    isFiniteNumber(value['createdAt']) &&
    isNullableString(value['revokedBy']) &&
    isNullableFiniteNumber(value['revokedAt']) &&
    isNullableString(value['revokeReason'])
  );
}

function isClaimRow(value: unknown): value is OpsCoordClaimRow {
  if (!isRecord(value)) return false;
  const claimedByKind = value['claimedByKind'];
  return (
    typeof value['claimId'] === 'string' &&
    typeof value['projectId'] === 'string' &&
    typeof value['requestId'] === 'string' &&
    typeof value['requestDigest'] === 'string' &&
    typeof value['namespace'] === 'string' &&
    typeof value['resourceKey'] === 'string' &&
    isFiniteNumber(value['generation']) &&
    isClaimState(value['state']) &&
    typeof value['externalEffectsPossible'] === 'boolean' &&
    typeof value['rootWorkflowId'] === 'string' &&
    typeof value['destWorkflowName'] === 'string' &&
    isFiniteNumber(value['destDefVersion']) &&
    typeof value['destDefDigest'] === 'string' &&
    isDigestKind(value['destDigestKind']) &&
    isNullableString(value['operationId']) &&
    isNullableFiniteNumber(value['operationRev']) &&
    isNullableString(value['operationSnapshotDigest']) &&
    isNullableString(value['supersedesClaimId']) &&
    isNullableString(value['supersededByClaimId']) &&
    isFiniteNumber(value['leaseTtlMs']) &&
    isFiniteNumber(value['leaseExpiresAt']) &&
    typeof value['claimedBy'] === 'string' &&
    (claimedByKind === 'member' || claimedByKind === 'agent') &&
    isNullableString(value['grantId']) &&
    isFiniteNumber(value['createdAt']) &&
    isFiniteNumber(value['updatedAt']) &&
    isNullableFiniteNumber(value['closedAt']) &&
    isNullableString(value['closeReason'])
  );
}

function isClaimMemberRow(value: unknown): value is OpsCoordClaimMemberRow {
  if (!isRecord(value)) return false;
  return (
    typeof value['claimId'] === 'string' &&
    isFiniteNumber(value['ordinal']) &&
    typeof value['sourceProjectId'] === 'string' &&
    typeof value['sourceWorkflowId'] === 'string' &&
    typeof value['sourceRootWorkflowId'] === 'string' &&
    typeof value['sourceDefName'] === 'string' &&
    isFiniteNumber(value['sourceDefVersion']) &&
    typeof value['sourceDefDigest'] === 'string' &&
    isDigestKind(value['sourceDigestKind']) &&
    typeof value['artifactPath'] === 'string' &&
    isFiniteNumber(value['acceptedVersion']) &&
    typeof value['valueDigest'] === 'string' &&
    isNullableString(value['r2Key']) &&
    isNullableString(value['r2Hash']) &&
    isNullableFiniteNumber(value['r2Size'])
  );
}

function isClaimEventRow(value: unknown): value is OpsCoordClaimEventRow {
  if (!isRecord(value)) return false;
  const fromState = value['fromState'];
  return (
    typeof value['claimId'] === 'string' &&
    isFiniteNumber(value['seq']) &&
    isClaimEventKind(value['eventKind']) &&
    (fromState === null || isClaimState(fromState)) &&
    isClaimState(value['toState']) &&
    isFiniteNumber(value['generation']) &&
    typeof value['actorId'] === 'string' &&
    typeof value['actorRole'] === 'string' &&
    isNullableString(value['reason']) &&
    isRecord(value['detail']) &&
    isFiniteNumber(value['createdAt'])
  );
}

function isOutboxRow(value: unknown): value is OpsCoordOutboxRow {
  if (!isRecord(value)) return false;
  return (
    typeof value['receiptKey'] === 'string' &&
    typeof value['claimId'] === 'string' &&
    isFiniteNumber(value['ordinal']) &&
    typeof value['projectId'] === 'string' &&
    typeof value['namespace'] === 'string' &&
    typeof value['resourceKey'] === 'string' &&
    isFiniteNumber(value['generation']) &&
    typeof value['rootWorkflowId'] === 'string' &&
    typeof value['sourceProjectId'] === 'string' &&
    typeof value['sourceWorkflowId'] === 'string' &&
    typeof value['artifactPath'] === 'string' &&
    isFiniteNumber(value['acceptedVersion']) &&
    typeof value['valueDigest'] === 'string' &&
    typeof value['outcomeType'] === 'string' &&
    isRecord(value['outcomePayload']) &&
    typeof value['outcomeDigest'] === 'string' &&
    typeof value['commitRequestId'] === 'string' &&
    typeof value['commitDigest'] === 'string' &&
    isOutboxDeliveryState(value['deliveryState']) &&
    isNullableString(value['ackKey']) &&
    isNullableString(value['ackedBy']) &&
    isNullableFiniteNumber(value['ackedAt']) &&
    typeof value['committedBy'] === 'string' &&
    isFiniteNumber(value['committedAt'])
  );
}

function malformed(routeLabel: string, detail: string): HubError {
  return new HubError(200, `malformed ${routeLabel} response: ${detail}`, 'malformed_response');
}

function assertBaseEnvelope(raw: unknown, routeLabel: string): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw malformed(routeLabel, 'expected JSON object');
  }
  if (typeof raw['text'] !== 'string') {
    throw malformed(routeLabel, 'missing string text');
  }
  return raw;
}

function assertServiceIdentityResponse(raw: unknown): OpsCoordCreateServiceIdentityResponse {
  const route = '/api/ops/coordination/service-identities';
  if (!isRecord(raw)) {
    throw malformed(route, 'expected JSON object');
  }
  if (typeof raw['text'] !== 'string') {
    throw malformed(route, 'missing or invalid field text');
  }
  if (typeof raw['agentId'] !== 'string' || raw['agentId'].length === 0) {
    throw malformed(route, 'missing or invalid field agentId');
  }
  if (typeof raw['tokenId'] !== 'string' || raw['tokenId'].length === 0) {
    throw malformed(route, 'missing or invalid field tokenId');
  }
  if (typeof raw['name'] !== 'string' || raw['name'].length === 0) {
    throw malformed(route, 'missing or invalid field name');
  }
  if (!Array.isArray(raw['scopes']) || raw['scopes'].length !== 0) {
    throw malformed(route, 'expected empty scopes array');
  }
  if (typeof raw['token'] !== 'string' || !raw['token'].startsWith('olp_') || raw['token'].length <= 4) {
    throw malformed(route, 'missing or invalid field token');
  }
  return raw as unknown as OpsCoordCreateServiceIdentityResponse;
}

function encodeQuery(entries: ReadonlyArray<readonly [string, string | number | boolean | undefined]>): string {
  const parts: string[] = [];
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    const str = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value);
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(str)}`);
  }
  return parts.join('&');
}

// ---- client factory ---------------------------------------------------------

const COORD_PREFIX = '/api/ops/coordination';

export function createHubCoordinationClient(opts: HubCoordinationClientOptions): HubCoordinationClient {
  const base = opts.origin.replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  async function requestJson(
    method: 'GET' | 'POST',
    subpath: string,
    routeLabel: string,
    options: {
      query?: string;
      body?: unknown;
      signal?: AbortSignal;
      redactJsonParseError?: boolean;
    } = {},
  ): Promise<unknown> {
    const { query, body, signal, redactJsonParseError } = options;
    const url = query !== undefined && query !== '' ? `${base}${COORD_PREFIX}${subpath}?${query}` : `${base}${COORD_PREFIX}${subpath}`;
    const serializedBody = method === 'POST' ? JSON.stringify(body ?? {}) : undefined;

    const sendOnce = async (token: string): Promise<Response> => {
      signal?.throwIfAborted();
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      };
      return fetchImpl(url, {
        method,
        redirect: 'error',
        headers,
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
        ...(signal === undefined ? {} : { signal }),
      });
    };

    signal?.throwIfAborted();
    const initialToken = await opts.getToken();
    signal?.throwIfAborted();

    let res = await sendOnce(initialToken);
    if (res.status === 401 && opts.onUnauthorized !== undefined) {
      signal?.throwIfAborted();
      const refreshed = await opts.onUnauthorized(initialToken);
      if (typeof refreshed === 'string' && refreshed.length > 0) {
        signal?.throwIfAborted();
        res = await sendOnce(refreshed);
      }
    }

    const raw = await res.text();
    if (!res.ok) {
      let code: string | undefined;
      let message = redactJsonParseError ? `HTTP ${res.status}` : raw;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (isRecord(parsed)) {
          if (typeof parsed['error'] === 'string') code = parsed['error'];
          if (typeof parsed['message'] === 'string') message = parsed['message'];
        }
      } catch {
        // Keep fallback message (redacted for sensitive mint routes).
      }
      throw new HubError(res.status, message, code, parseRetryAfterHeaderMs(res.headers.get('retry-after')));
    }

    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw malformed(routeLabel, 'invalid JSON');
    }
  }

  return {
    createServiceIdentity: async (req, signal) => {
      const parsed = await requestJson('POST', '/service-identities', '/api/ops/coordination/service-identities', {
        body: { name: req.name },
        ...(signal === undefined ? {} : { signal }),
        redactJsonParseError: true,
      });
      return assertServiceIdentityResponse(parsed);
    },

    createGrant: async (req, signal) => {
      const route = '/api/ops/coordination/grants';
      const parsed = await requestJson('POST', '/grants', route, {
        body: {
          agentId: req.agentId,
          projectId: req.projectId,
          namespace: req.namespace,
          sourceAllowlist: req.sourceAllowlist,
          destDigests: req.destDigests,
          allowedOps: req.allowedOps,
          ...(req.maxLeaseTtlMs === undefined ? {} : { maxLeaseTtlMs: req.maxLeaseTtlMs }),
          ...(req.expiresAt === undefined ? {} : { expiresAt: req.expiresAt }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!isGrantRow(rec['grant'])) {
        throw malformed(route, 'invalid grant row');
      }
      return rec as unknown as OpsCoordCreateGrantResponse;
    },

    listGrants: async (req = {}, signal) => {
      const route = '/api/ops/coordination/grants';
      const query = encodeQuery([
        ['projectId', req.projectId],
        ['agentId', req.agentId],
        ['namespace', req.namespace],
        ['includeRevoked', req.includeRevoked],
        ['limit', req.limit],
      ]);
      const parsed = await requestJson('GET', '/grants', route, {
        query,
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!Array.isArray(rec['grants']) || !rec['grants'].every(isGrantRow)) {
        throw malformed(route, 'invalid grants array');
      }
      return rec as unknown as OpsCoordListGrantsResponse;
    },

    revokeGrant: async (req, signal) => {
      const route = '/api/ops/coordination/grants/:grantId/revoke';
      const parsed = await requestJson('POST', `/grants/${encodeURIComponent(req.grantId)}/revoke`, route, {
        body: {
          ...(req.reason === undefined ? {} : { reason: req.reason }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!isGrantRow(rec['grant']) || typeof rec['alreadyRevoked'] !== 'boolean') {
        throw malformed(route, 'expected grant and boolean alreadyRevoked');
      }
      return rec as unknown as OpsCoordRevokeGrantResponse;
    },

    listSources: async (req = {}, signal) => {
      const route = '/api/ops/coordination/sources';
      const query = encodeQuery([
        ['projectId', req.projectId],
        ['namespace', req.namespace],
        ['path', req.path],
        ['includeValues', req.includeValues],
        ['limit', req.limit],
        ['cursor', req.cursor],
      ]);
      const parsed = await requestJson('GET', '/sources', route, {
        query,
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!Array.isArray(rec['sources']) || !rec['sources'].every(isSourceArtifactRow)) {
        throw malformed(route, 'invalid sources array');
      }
      if (!isNullableString(rec['nextCursor'])) {
        throw malformed(route, 'expected string or null nextCursor');
      }
      return rec as unknown as ListOpsCoordSourcesResponse;
    },

    acquireClaim: async (req, signal) => {
      const route = '/api/ops/coordination/claims';
      const parsed = await requestJson('POST', '/claims', route, {
        body: {
          projectId: req.projectId,
          namespace: req.namespace,
          resourceKey: req.resourceKey,
          requestId: req.requestId,
          members: req.members,
          destination: req.destination,
          ...(req.operationId === undefined ? {} : { operationId: req.operationId }),
          ...(req.expectedPinnedRev === undefined ? {} : { expectedPinnedRev: req.expectedPinnedRev }),
          ...(req.expectedSnapshotDigest === undefined ? {} : { expectedSnapshotDigest: req.expectedSnapshotDigest }),
          ...(req.leaseTtlMs === undefined ? {} : { leaseTtlMs: req.leaseTtlMs }),
          ...(req.externalEffectsPossible === undefined ? {} : { externalEffectsPossible: req.externalEffectsPossible }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (
        !isClaimRow(rec['claim']) ||
        !Array.isArray(rec['members']) ||
        !rec['members'].every(isClaimMemberRow) ||
        !Array.isArray(rec['events']) ||
        !rec['events'].every(isClaimEventRow) ||
        typeof rec['replayed'] !== 'boolean'
      ) {
        throw malformed(route, 'expected claim, members[], events[], and boolean replayed');
      }
      return rec as unknown as OpsCoordAcquireClaimResponse;
    },

    listClaims: async (req = {}, signal) => {
      const route = '/api/ops/coordination/claims';
      const query = encodeQuery([
        ['projectId', req.projectId],
        ['namespace', req.namespace],
        ['resourceKey', req.resourceKey],
        ['state', req.state],
        ['limit', req.limit],
      ]);
      const parsed = await requestJson('GET', '/claims', route, {
        query,
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!Array.isArray(rec['claims']) || !rec['claims'].every(isClaimRow)) {
        throw malformed(route, 'invalid claims array');
      }
      return rec as unknown as OpsCoordListClaimsResponse;
    },

    getClaim: async (req, signal) => {
      const route = '/api/ops/coordination/claims/:claimId';
      const query = encodeQuery([
        ['projectId', req.projectId],
        ['includeDestination', req.includeDestination],
      ]);
      const parsed = await requestJson('GET', `/claims/${encodeURIComponent(req.claimId)}`, route, {
        query,
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (
        !isClaimRow(rec['claim']) ||
        !Array.isArray(rec['members']) ||
        !rec['members'].every(isClaimMemberRow) ||
        !Array.isArray(rec['events']) ||
        !rec['events'].every(isClaimEventRow) ||
        !isFiniteNumber(rec['currentFenceGeneration'])
      ) {
        throw malformed(route, 'expected claim, members[], events[], and numeric currentFenceGeneration');
      }
      if (rec['destinationStatus'] !== undefined && !isDestinationStatus(rec['destinationStatus'])) {
        throw malformed(route, 'invalid destinationStatus');
      }
      if (rec['destinationOutputs'] !== undefined && !isDestinationOutputsMap(rec['destinationOutputs'])) {
        throw malformed(route, 'invalid destinationOutputs');
      }
      return rec as unknown as OpsCoordGetClaimResponse;
    },

    renewClaim: async (req, signal) => {
      const route = '/api/ops/coordination/claims/:claimId/renew';
      const parsed = await requestJson('POST', `/claims/${encodeURIComponent(req.claimId)}/renew`, route, {
        body: {
          projectId: req.projectId,
          expectedGeneration: req.expectedGeneration,
          ...(req.leaseTtlMs === undefined ? {} : { leaseTtlMs: req.leaseTtlMs }),
          ...(req.externalEffectsPossible === undefined ? {} : { externalEffectsPossible: req.externalEffectsPossible }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (
        !isClaimRow(rec['claim']) ||
        !Array.isArray(rec['events']) ||
        !rec['events'].every(isClaimEventRow)
      ) {
        throw malformed(route, 'expected claim and events[]');
      }
      return rec as unknown as OpsCoordRenewClaimResponse;
    },

    revokeClaim: async (req, signal) => {
      const route = '/api/ops/coordination/claims/:claimId/revoke';
      const parsed = await requestJson('POST', `/claims/${encodeURIComponent(req.claimId)}/revoke`, route, {
        body: {
          projectId: req.projectId,
          ...(req.expectedGeneration === undefined ? {} : { expectedGeneration: req.expectedGeneration }),
          ...(req.reason === undefined ? {} : { reason: req.reason }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (
        !isClaimRow(rec['claim']) ||
        !Array.isArray(rec['events']) ||
        !rec['events'].every(isClaimEventRow)
      ) {
        throw malformed(route, 'expected claim and events[]');
      }
      return rec as unknown as OpsCoordRevokeClaimResponse;
    },

    reconcileClaim: async (req, signal) => {
      const route = '/api/ops/coordination/claims/:claimId/reconcile';
      const parsed = await requestJson('POST', `/claims/${encodeURIComponent(req.claimId)}/reconcile`, route, {
        body: {
          projectId: req.projectId,
          expectedGeneration: req.expectedGeneration,
          resolution: req.resolution,
          ...(req.reason === undefined ? {} : { reason: req.reason }),
          ...(req.requestId === undefined ? {} : { requestId: req.requestId }),
          ...(req.outcomes === undefined ? {} : { outcomes: req.outcomes }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (
        !isClaimRow(rec['claim']) ||
        !Array.isArray(rec['events']) ||
        !rec['events'].every(isClaimEventRow) ||
        !Array.isArray(rec['receipts']) ||
        !rec['receipts'].every(isOutboxRow) ||
        typeof rec['replayed'] !== 'boolean'
      ) {
        throw malformed(route, 'expected claim, events[], receipts[], and boolean replayed');
      }
      return rec as unknown as OpsCoordReconcileClaimResponse;
    },

    supersedeClaim: async (req, signal) => {
      const route = '/api/ops/coordination/claims/:claimId/supersede';
      const parsed = await requestJson('POST', `/claims/${encodeURIComponent(req.claimId)}/supersede`, route, {
        body: {
          projectId: req.projectId,
          expectedGeneration: req.expectedGeneration,
          requestId: req.requestId,
          members: req.members,
          destination: req.destination,
          ...(req.operationId === undefined ? {} : { operationId: req.operationId }),
          ...(req.expectedPinnedRev === undefined ? {} : { expectedPinnedRev: req.expectedPinnedRev }),
          ...(req.expectedSnapshotDigest === undefined ? {} : { expectedSnapshotDigest: req.expectedSnapshotDigest }),
          ...(req.leaseTtlMs === undefined ? {} : { leaseTtlMs: req.leaseTtlMs }),
          ...(req.externalEffectsPossible === undefined ? {} : { externalEffectsPossible: req.externalEffectsPossible }),
          ...(req.reason === undefined ? {} : { reason: req.reason }),
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (
        !isClaimRow(rec['supersededClaim']) ||
        !isClaimRow(rec['claim']) ||
        !Array.isArray(rec['members']) ||
        !rec['members'].every(isClaimMemberRow) ||
        !Array.isArray(rec['events']) ||
        !rec['events'].every(isClaimEventRow) ||
        typeof rec['replayed'] !== 'boolean'
      ) {
        throw malformed(route, 'expected supersededClaim, claim, members[], events[], and boolean replayed');
      }
      return rec as unknown as OpsCoordSupersedeClaimResponse;
    },

    commitOutcomes: async (req, signal) => {
      const route = '/api/ops/coordination/claims/:claimId/outcomes';
      const parsed = await requestJson('POST', `/claims/${encodeURIComponent(req.claimId)}/outcomes`, route, {
        body: {
          projectId: req.projectId,
          expectedGeneration: req.expectedGeneration,
          requestId: req.requestId,
          outcomes: req.outcomes,
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (
        !isClaimRow(rec['claim']) ||
        !Array.isArray(rec['receipts']) ||
        !rec['receipts'].every(isOutboxRow) ||
        typeof rec['replayed'] !== 'boolean'
      ) {
        throw malformed(route, 'expected claim, receipts[], and boolean replayed');
      }
      return rec as unknown as OpsCoordCommitOutcomesResponse;
    },

    listOutbox: async (req = {}, signal) => {
      const route = '/api/ops/coordination/outbox';
      const query = encodeQuery([
        ['projectId', req.projectId],
        ['claimId', req.claimId],
        ['namespace', req.namespace],
        ['resourceKey', req.resourceKey],
        ['sourceWorkflowId', req.sourceWorkflowId],
        ['artifactPath', req.artifactPath],
        ['deliveryState', req.deliveryState],
        ['limit', req.limit],
      ]);
      const parsed = await requestJson('GET', '/outbox', route, {
        query,
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!Array.isArray(rec['receipts']) || !rec['receipts'].every(isOutboxRow)) {
        throw malformed(route, 'invalid receipts array');
      }
      return rec as unknown as OpsCoordListOutboxResponse;
    },

    getOutboxReceipt: async (req, signal) => {
      const route = '/api/ops/coordination/outbox/:receiptKey';
      const query = encodeQuery([['projectId', req.projectId]]);
      const parsed = await requestJson('GET', `/outbox/${encodeURIComponent(req.receiptKey)}`, route, {
        query,
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!isOutboxRow(rec['receipt'])) {
        throw malformed(route, 'invalid receipt row');
      }
      return rec as unknown as OpsCoordGetOutboxReceiptResponse;
    },

    ackOutboxReceipt: async (req, signal) => {
      const route = '/api/ops/coordination/outbox/:receiptKey/ack';
      const parsed = await requestJson('POST', `/outbox/${encodeURIComponent(req.receiptKey)}/ack`, route, {
        body: {
          projectId: req.projectId,
          ackKey: req.ackKey,
        },
        ...(signal === undefined ? {} : { signal }),
      });
      const rec = assertBaseEnvelope(parsed, route);
      if (!isOutboxRow(rec['receipt']) || typeof rec['replayed'] !== 'boolean') {
        throw malformed(route, 'expected receipt and boolean replayed');
      }
      return rec as unknown as OpsCoordAckOutboxReceiptResponse;
    },
  };
}
