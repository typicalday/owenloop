/**
 * Domain-agnostic wire contracts for `/api/ops/coordination/*`.
 *
 * Every enum tuple, limit constant, row shape, and request/response envelope
 * matches the remote Hub coordination surface verbatim.
 */

import type { HubResponse } from './types.ts';

// ---- closed enums and error slugs -------------------------------------------

export const OPS_COORD_DIGEST_KINDS = ['bundle', 'instruction'] as const;
export type OpsCoordDigestKind = (typeof OPS_COORD_DIGEST_KINDS)[number];

export const OPS_COORD_GRANT_OPS = [
  'claim_acquire',
  'claim_inspect',
  'claim_renew',
  'claim_revoke',
  'claim_reconcile',
  'claim_supersede',
  'outcome_commit',
  'outbox_read',
  'outbox_ack',
] as const;
export type OpsCoordGrantOp = (typeof OPS_COORD_GRANT_OPS)[number];

export const OPS_COORD_CLAIM_STATES = [
  'active',
  'reconciling',
  'revoked',
  'superseded',
  'completed',
  'expired',
] as const;
export type OpsCoordClaimState = (typeof OPS_COORD_CLAIM_STATES)[number];

export const OPS_COORD_CLAIM_EVENT_KINDS = [
  'acquired',
  'renewed',
  'revoked',
  'expired_to_reconciling',
  'expired',
  'reconciled',
  'superseded',
  'completed',
  'effects_marked',
] as const;
export type OpsCoordClaimEventKind = (typeof OPS_COORD_CLAIM_EVENT_KINDS)[number];

export const OPS_COORD_OUTBOX_DELIVERY_STATES = ['pending', 'acked'] as const;
export type OpsCoordOutboxDeliveryState = (typeof OPS_COORD_OUTBOX_DELIVERY_STATES)[number];

export const OPS_COORD_RECONCILE_RESOLUTIONS = ['completed', 'revoked', 'expired'] as const;
export type OpsCoordReconcileResolution = (typeof OPS_COORD_RECONCILE_RESOLUTIONS)[number];

export const OPS_COORD_DESTINATION_STATUSES = [
  'running',
  'cancelling',
  'done',
  'failed',
  'cancelled',
  'unknown',
] as const;
export type OpsCoordDestinationStatus = (typeof OPS_COORD_DESTINATION_STATUSES)[number];

export const OPS_COORD_ERROR_CODES = [
  'forbidden',
  'ops_input_invalid',
  'ops_policy_denied',
  'ops_not_found',
  'ops_conflict',
] as const;
export type OpsCoordErrorCode = (typeof OPS_COORD_ERROR_CODES)[number];

// ---- wire limits and patterns -----------------------------------------------

export const OPS_COORD_NAMESPACE_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
export const OPS_COORD_OUTCOME_TYPE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

export const OPS_COORD_MIN_LEASE_TTL_MS = 1_000;
export const OPS_COORD_MAX_LEASE_TTL_MS = 86_400_000;
export const OPS_COORD_DEFAULT_LEASE_TTL_MS = 300_000;

export const OPS_COORD_MAX_MEMBERS = 64;
export const OPS_COORD_MAX_OUTCOME_PAYLOAD_BYTES = 65_536;
export const OPS_COORD_MAX_LAUNCH_INPUTS_BYTES = 65_536;
export const OPS_COORD_MAX_RESOURCE_KEY_LEN = 256;
export const OPS_COORD_MAX_REASON_LEN = 512;
export const OPS_COORD_DEFAULT_LIST_LIMIT = 50;
export const OPS_COORD_MAX_LIST_LIMIT = 200;

// ---- shared input and row records -------------------------------------------

export interface OpsCoordSourceAllowEntry {
  defDigest: string;
  digestKind: OpsCoordDigestKind;
  paths: string[];
}

export interface OpsCoordDestDigestEntry {
  defDigest: string;
  digestKind: OpsCoordDigestKind;
}

export interface OpsCoordSourceArtifactRow {
  projectId: string;
  instanceId: string;
  rootWorkflowId: string;
  defName: string;
  defVersion: number;
  defDigest: string;
  digestKind: OpsCoordDigestKind;
  path: string;
  acceptedVersion: number;
  valueDigest: string;
  attributedAt: number;
  value?: unknown;
}

export interface OpsCoordDestinationOutputSnapshot {
  present: boolean;
  acceptance?: string;
  version?: number;
  valueDigest?: string;
  expired?: boolean;
  value?: unknown;
}

export interface OpsCoordGrantRow {
  grantId: string;
  agentId: string;
  projectId: string;
  namespace: string;
  sourceAllowlist: OpsCoordSourceAllowEntry[];
  destDigests: OpsCoordDestDigestEntry[];
  allowedOps: OpsCoordGrantOp[];
  maxLeaseTtlMs: number;
  expiresAt: number | null;
  createdBy: string;
  createdAt: number;
  revokedBy: string | null;
  revokedAt: number | null;
  revokeReason: string | null;
}

export interface OpsCoordClaimRow {
  claimId: string;
  projectId: string;
  requestId: string;
  requestDigest: string;
  namespace: string;
  resourceKey: string;
  generation: number;
  state: OpsCoordClaimState;
  externalEffectsPossible: boolean;
  rootWorkflowId: string;
  destWorkflowName: string;
  destDefVersion: number;
  destDefDigest: string;
  destDigestKind: OpsCoordDigestKind;
  operationId: string | null;
  operationRev: number | null;
  operationSnapshotDigest: string | null;
  supersedesClaimId: string | null;
  supersededByClaimId: string | null;
  leaseTtlMs: number;
  leaseExpiresAt: number;
  claimedBy: string;
  claimedByKind: 'member' | 'agent';
  grantId: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  closeReason: string | null;
}

export interface OpsCoordClaimMemberRow {
  claimId: string;
  ordinal: number;
  sourceProjectId: string;
  sourceWorkflowId: string;
  sourceRootWorkflowId: string;
  sourceDefName: string;
  sourceDefVersion: number;
  sourceDefDigest: string;
  sourceDigestKind: OpsCoordDigestKind;
  artifactPath: string;
  acceptedVersion: number;
  valueDigest: string;
  r2Key: string | null;
  r2Hash: string | null;
  r2Size: number | null;
}

export interface OpsCoordClaimEventRow {
  claimId: string;
  seq: number;
  eventKind: OpsCoordClaimEventKind;
  fromState: OpsCoordClaimState | null;
  toState: OpsCoordClaimState;
  generation: number;
  actorId: string;
  actorRole: string;
  reason: string | null;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface OpsCoordOutboxRow {
  receiptKey: string;
  claimId: string;
  ordinal: number;
  projectId: string;
  namespace: string;
  resourceKey: string;
  generation: number;
  rootWorkflowId: string;
  sourceProjectId: string;
  sourceWorkflowId: string;
  artifactPath: string;
  acceptedVersion: number;
  valueDigest: string;
  outcomeType: string;
  outcomePayload: Record<string, unknown>;
  outcomeDigest: string;
  commitRequestId: string;
  commitDigest: string;
  deliveryState: OpsCoordOutboxDeliveryState;
  ackKey: string | null;
  ackedBy: string | null;
  ackedAt: number | null;
  committedBy: string;
  committedAt: number;
}

export interface OpsCoordMemberRefInput {
  projectId: string;
  instanceId: string;
  defDigest: string;
  digestKind: OpsCoordDigestKind;
  path: string;
  acceptedVersion: number;
  valueDigest: string;
}

export interface OpsCoordDestinationInput {
  defDigest: string;
  digestKind: OpsCoordDigestKind;
  workflowName?: string;
  inputs?: Record<string, Record<string, unknown>>;
  title?: string;
  modifier?: string;
  waitPolicy?: unknown;
  priority?: unknown;
  scope?: string;
  defaultCrew?: string;
}

export interface OpsCoordOutcomeInput {
  ordinal: number;
  outcomeType: string;
  payload: Record<string, unknown>;
}

// ---- 1. POST /api/ops/coordination/service-identities -----------------------

export interface OpsCoordCreateServiceIdentityRequest {
  name: string;
}

export interface OpsCoordCreateServiceIdentityResponse extends HubResponse {
  agentId: string;
  tokenId: string;
  name: string;
  scopes: [];
  token: string;
}

// ---- 2. POST /api/ops/coordination/grants -----------------------------------

export interface OpsCoordCreateGrantRequest {
  agentId: string;
  projectId: string;
  namespace: string;
  sourceAllowlist: OpsCoordSourceAllowEntry[];
  destDigests: OpsCoordDestDigestEntry[];
  allowedOps: OpsCoordGrantOp[];
  maxLeaseTtlMs?: number;
  expiresAt?: number | null;
}

export interface OpsCoordCreateGrantResponse extends HubResponse {
  grant: OpsCoordGrantRow;
}

// ---- 3. GET /api/ops/coordination/grants ------------------------------------

export interface OpsCoordListGrantsRequest {
  projectId?: string;
  agentId?: string;
  namespace?: string;
  includeRevoked?: boolean;
  limit?: number;
}

export interface OpsCoordListGrantsResponse extends HubResponse {
  grants: OpsCoordGrantRow[];
}

// ---- 4. POST /api/ops/coordination/grants/:grantId/revoke -------------------

export interface OpsCoordRevokeGrantRequest {
  grantId: string;
  reason?: string | null;
}

export interface OpsCoordRevokeGrantResponse extends HubResponse {
  grant: OpsCoordGrantRow;
  alreadyRevoked: boolean;
}

// ---- GET /api/ops/coordination/sources --------------------------------------

export interface ListOpsCoordSourcesRequest {
  projectId?: string;
  namespace?: string;
  path?: string;
  includeValues?: boolean;
  limit?: number;
  cursor?: string;
}

export interface ListOpsCoordSourcesResponse extends HubResponse {
  sources: OpsCoordSourceArtifactRow[];
  nextCursor: string | null;
}

export type OpsCoordListSourcesRequest = ListOpsCoordSourcesRequest;
export type OpsCoordListSourcesResponse = ListOpsCoordSourcesResponse;

// ---- 5. POST /api/ops/coordination/claims -----------------------------------

export interface OpsCoordAcquireClaimRequest {
  projectId: string;
  namespace: string;
  resourceKey: string;
  requestId: string;
  members: OpsCoordMemberRefInput[];
  destination: OpsCoordDestinationInput;
  operationId?: string | null;
  expectedPinnedRev?: number;
  expectedSnapshotDigest?: string;
  leaseTtlMs?: number;
  externalEffectsPossible?: boolean;
}

export interface OpsCoordAcquireClaimResponse extends HubResponse {
  claim: OpsCoordClaimRow;
  members: OpsCoordClaimMemberRow[];
  events: OpsCoordClaimEventRow[];
  replayed: boolean;
}

// ---- 6. GET /api/ops/coordination/claims ------------------------------------

export interface OpsCoordListClaimsRequest {
  projectId?: string;
  namespace?: string;
  resourceKey?: string;
  state?: OpsCoordClaimState;
  limit?: number;
}

export interface OpsCoordListClaimsResponse extends HubResponse {
  claims: OpsCoordClaimRow[];
}

// ---- 7. GET /api/ops/coordination/claims/:claimId ---------------------------

export interface OpsCoordGetClaimRequest {
  claimId: string;
  projectId: string;
  includeDestination?: boolean;
}

export interface OpsCoordGetClaimResponse extends HubResponse {
  claim: OpsCoordClaimRow;
  members: OpsCoordClaimMemberRow[];
  events: OpsCoordClaimEventRow[];
  currentFenceGeneration: number;
  destinationStatus?: OpsCoordDestinationStatus;
  destinationOutputs?: Record<string, OpsCoordDestinationOutputSnapshot>;
}

export type GetOpsCoordClaimRequest = OpsCoordGetClaimRequest;
export type GetOpsCoordClaimResponse = OpsCoordGetClaimResponse;

// ---- 8. POST /api/ops/coordination/claims/:claimId/renew --------------------

export interface OpsCoordRenewClaimRequest {
  claimId: string;
  projectId: string;
  expectedGeneration: number;
  leaseTtlMs?: number;
  externalEffectsPossible?: boolean;
}

export interface OpsCoordRenewClaimResponse extends HubResponse {
  claim: OpsCoordClaimRow;
  events: OpsCoordClaimEventRow[];
}

// ---- 9. POST /api/ops/coordination/claims/:claimId/revoke -------------------

export interface OpsCoordRevokeClaimRequest {
  claimId: string;
  projectId: string;
  expectedGeneration?: number;
  reason?: string | null;
}

export interface OpsCoordRevokeClaimResponse extends HubResponse {
  claim: OpsCoordClaimRow;
  events: OpsCoordClaimEventRow[];
}

// ---- 10. POST /api/ops/coordination/claims/:claimId/reconcile ---------------

export interface OpsCoordReconcileClaimRequest {
  claimId: string;
  projectId: string;
  expectedGeneration: number;
  resolution: OpsCoordReconcileResolution;
  reason?: string | null;
  requestId?: string;
  outcomes?: OpsCoordOutcomeInput[];
}

export interface OpsCoordReconcileClaimResponse extends HubResponse {
  claim: OpsCoordClaimRow;
  events: OpsCoordClaimEventRow[];
  receipts: OpsCoordOutboxRow[];
  replayed: boolean;
}

// ---- 11. POST /api/ops/coordination/claims/:claimId/supersede ---------------

export interface OpsCoordSupersedeClaimRequest {
  claimId: string;
  projectId: string;
  expectedGeneration: number;
  requestId: string;
  members: OpsCoordMemberRefInput[];
  destination: OpsCoordDestinationInput;
  operationId?: string | null;
  expectedPinnedRev?: number;
  expectedSnapshotDigest?: string;
  leaseTtlMs?: number;
  externalEffectsPossible?: boolean;
  reason?: string | null;
}

export interface OpsCoordSupersedeClaimResponse extends HubResponse {
  supersededClaim: OpsCoordClaimRow;
  claim: OpsCoordClaimRow;
  members: OpsCoordClaimMemberRow[];
  events: OpsCoordClaimEventRow[];
  replayed: boolean;
}

// ---- 12. POST /api/ops/coordination/claims/:claimId/outcomes ----------------

export interface OpsCoordCommitOutcomesRequest {
  claimId: string;
  projectId: string;
  expectedGeneration: number;
  requestId: string;
  outcomes: OpsCoordOutcomeInput[];
}

export interface OpsCoordCommitOutcomesResponse extends HubResponse {
  claim: OpsCoordClaimRow;
  receipts: OpsCoordOutboxRow[];
  replayed: boolean;
}

// ---- 13. GET /api/ops/coordination/outbox -----------------------------------

export interface OpsCoordListOutboxRequest {
  projectId?: string;
  claimId?: string;
  namespace?: string;
  resourceKey?: string;
  sourceWorkflowId?: string;
  artifactPath?: string;
  deliveryState?: OpsCoordOutboxDeliveryState;
  limit?: number;
}

export interface OpsCoordListOutboxResponse extends HubResponse {
  receipts: OpsCoordOutboxRow[];
}

// ---- 14. GET /api/ops/coordination/outbox/:receiptKey -----------------------

export interface OpsCoordGetOutboxReceiptRequest {
  receiptKey: string;
  projectId: string;
}

export interface OpsCoordGetOutboxReceiptResponse extends HubResponse {
  receipt: OpsCoordOutboxRow;
}

// ---- 15. POST /api/ops/coordination/outbox/:receiptKey/ack ------------------

export interface OpsCoordAckOutboxReceiptRequest {
  receiptKey: string;
  projectId: string;
  ackKey: string;
}

export interface OpsCoordAckOutboxReceiptResponse extends HubResponse {
  receipt: OpsCoordOutboxRow;
  replayed: boolean;
}
