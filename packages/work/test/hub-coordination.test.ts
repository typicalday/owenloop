import assert from 'node:assert/strict';
import test from 'node:test';
import { routedFetch } from '../../../test/hubkit.ts';
import {
  OPS_COORD_CLAIM_EVENT_KINDS,
  OPS_COORD_CLAIM_STATES,
  OPS_COORD_DEFAULT_LEASE_TTL_MS,
  OPS_COORD_DEFAULT_LIST_LIMIT,
  OPS_COORD_DESTINATION_STATUSES,
  OPS_COORD_DIGEST_KINDS,
  OPS_COORD_ERROR_CODES,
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
  OPS_COORD_OUTBOX_DELIVERY_STATES,
  OPS_COORD_OUTCOME_TYPE_RE,
  OPS_COORD_RECONCILE_RESOLUTIONS,
  createHubCoordinationClient,
} from '../../../src/index.ts';
import { createHubClient } from '../src/hub/client.ts';
import { HubError } from '../src/hub/types.ts';
import type {
  GetOpsCoordClaimRequest,
  GetOpsCoordClaimResponse,
  ListOpsCoordSourcesRequest,
  ListOpsCoordSourcesResponse,
  OpsCoordClaimEventRow,
  OpsCoordClaimMemberRow,
  OpsCoordClaimRow,
  OpsCoordDestinationOutputSnapshot,
  OpsCoordDestinationStatus,
  OpsCoordGetClaimRequest,
  OpsCoordGetClaimResponse,
  OpsCoordGrantRow,
  OpsCoordListSourcesRequest,
  OpsCoordListSourcesResponse,
  OpsCoordOutboxRow,
  OpsCoordSourceArtifactRow,
} from '../../../src/index.ts';

const ORIGIN = 'https://hub.example.test///';
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const VALUE_DIGEST = `sha256:${'c'.repeat(64)}`;

function sampleGrant(overrides: Partial<OpsCoordGrantRow> = {}): OpsCoordGrantRow {
  return {
    grantId: 'gr_1',
    agentId: 'ag_service_1',
    projectId: 'proj_1',
    namespace: 'release.queue',
    sourceAllowlist: [{ defDigest: DIGEST_A, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DIGEST_B, digestKind: 'bundle' }],
    allowedOps: ['claim_acquire', 'claim_inspect', 'claim_renew', 'outcome_commit', 'outbox_read', 'outbox_ack'],
    maxLeaseTtlMs: 300_000,
    expiresAt: null,
    createdBy: 'usr_1',
    createdAt: 1_700_000_000_000,
    revokedBy: null,
    revokedAt: null,
    revokeReason: null,
    ...overrides,
  };
}

function sampleClaim(overrides: Partial<OpsCoordClaimRow> = {}): OpsCoordClaimRow {
  return {
    claimId: 'clm_1',
    projectId: 'proj_1',
    requestId: 'req_1',
    requestDigest: `sha256:${'d'.repeat(64)}`,
    namespace: 'release.queue',
    resourceKey: 'slot-alpha',
    generation: 1,
    state: 'active',
    externalEffectsPossible: false,
    rootWorkflowId: 'wf_root_1',
    destWorkflowName: 'assemble-batch',
    destDefVersion: 1,
    destDefDigest: DIGEST_B,
    destDigestKind: 'bundle',
    operationId: null,
    operationRev: null,
    operationSnapshotDigest: null,
    supersedesClaimId: null,
    supersededByClaimId: null,
    leaseTtlMs: 60_000,
    leaseExpiresAt: 1_700_000_060_000,
    claimedBy: 'ag_service_1',
    claimedByKind: 'agent',
    grantId: 'gr_1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    closedAt: null,
    closeReason: null,
    ...overrides,
  };
}

function sampleMember(overrides: Partial<OpsCoordClaimMemberRow> = {}): OpsCoordClaimMemberRow {
  return {
    claimId: 'clm_1',
    ordinal: 0,
    sourceProjectId: 'proj_1',
    sourceWorkflowId: 'wf_src_1',
    sourceRootWorkflowId: 'wf_src_root_1',
    sourceDefName: 'producer',
    sourceDefVersion: 1,
    sourceDefDigest: DIGEST_A,
    sourceDigestKind: 'bundle',
    artifactPath: 'approved',
    acceptedVersion: 1,
    valueDigest: VALUE_DIGEST,
    r2Key: null,
    r2Hash: null,
    r2Size: null,
    ...overrides,
  };
}

function sampleEvent(overrides: Partial<OpsCoordClaimEventRow> = {}): OpsCoordClaimEventRow {
  return {
    claimId: 'clm_1',
    seq: 1,
    eventKind: 'acquired',
    fromState: null,
    toState: 'active',
    generation: 1,
    actorId: 'ag_service_1',
    actorRole: 'agent',
    reason: null,
    detail: {},
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function sampleOutbox(overrides: Partial<OpsCoordOutboxRow> = {}): OpsCoordOutboxRow {
  return {
    receiptKey: 'rcpt_1',
    claimId: 'clm_1',
    ordinal: 0,
    projectId: 'proj_1',
    namespace: 'release.queue',
    resourceKey: 'slot-alpha',
    generation: 1,
    rootWorkflowId: 'wf_root_1',
    sourceProjectId: 'proj_1',
    sourceWorkflowId: 'wf_src_1',
    artifactPath: 'approved',
    acceptedVersion: 1,
    valueDigest: VALUE_DIGEST,
    outcomeType: 'published',
    outcomePayload: { status: 'ok' },
    outcomeDigest: `sha256:${'e'.repeat(64)}`,
    commitRequestId: 'commit_1',
    commitDigest: `sha256:${'f'.repeat(64)}`,
    deliveryState: 'pending',
    ackKey: null,
    ackedBy: null,
    ackedAt: null,
    committedBy: 'ag_service_1',
    committedAt: 1_700_000_010_000,
    ...overrides,
  };
}

function sampleSourceArtifactRow(
  overrides: Partial<OpsCoordSourceArtifactRow> = {},
): OpsCoordSourceArtifactRow {
  return {
    projectId: 'proj_1',
    instanceId: 'wf_src_1',
    rootWorkflowId: 'wf_src_root_1',
    defName: 'producer',
    defVersion: 1,
    defDigest: DIGEST_A,
    digestKind: 'bundle',
    path: 'approved',
    acceptedVersion: 1,
    valueDigest: VALUE_DIGEST,
    attributedAt: 1_700_000_005_000,
    ...overrides,
  };
}

test('public index exports closed coordination enums and wire constants', () => {
  assert.deepEqual(OPS_COORD_DIGEST_KINDS, ['bundle', 'instruction']);
  assert.equal(OPS_COORD_GRANT_OPS.length, 9);
  assert.equal(OPS_COORD_CLAIM_STATES.length, 6);
  assert.equal(OPS_COORD_CLAIM_EVENT_KINDS.length, 9);
  assert.deepEqual(OPS_COORD_OUTBOX_DELIVERY_STATES, ['pending', 'acked']);
  assert.deepEqual(OPS_COORD_RECONCILE_RESOLUTIONS, ['completed', 'revoked', 'expired']);
  assert.deepEqual(OPS_COORD_DESTINATION_STATUSES, [
    'running',
    'cancelling',
    'done',
    'failed',
    'cancelled',
    'unknown',
  ]);
  assert.deepEqual(OPS_COORD_ERROR_CODES, [
    'forbidden',
    'ops_input_invalid',
    'ops_policy_denied',
    'ops_not_found',
    'ops_conflict',
  ]);
  assert.equal(OPS_COORD_NAMESPACE_RE.test('release.queue:v1'), true);
  assert.equal(OPS_COORD_NAMESPACE_RE.test('Bad Namespace'), false);
  assert.equal(OPS_COORD_OUTCOME_TYPE_RE.test('published.item_1'), true);
  assert.equal(OPS_COORD_OUTCOME_TYPE_RE.test('1bad'), false);
  assert.equal(OPS_COORD_MIN_LEASE_TTL_MS, 1_000);
  assert.equal(OPS_COORD_MAX_LEASE_TTL_MS, 86_400_000);
  assert.equal(OPS_COORD_DEFAULT_LEASE_TTL_MS, 300_000);
  assert.equal(OPS_COORD_MAX_MEMBERS, 64);
  assert.equal(OPS_COORD_MAX_OUTCOME_PAYLOAD_BYTES, 65_536);
  assert.equal(OPS_COORD_MAX_LAUNCH_INPUTS_BYTES, 65_536);
  assert.equal(OPS_COORD_MAX_RESOURCE_KEY_LEN, 256);
  assert.equal(OPS_COORD_MAX_REASON_LEN, 512);
  assert.equal(OPS_COORD_DEFAULT_LIST_LIMIT, 50);
  assert.equal(OPS_COORD_MAX_LIST_LIMIT, 200);
});

test('all 16 /api/ops/coordination/* routes encode paths, queries, bodies, headers, and redirect:error', async () => {
  const grant = sampleGrant();
  const sourceRow = sampleSourceArtifactRow();
  const claim = sampleClaim();
  const claim2 = sampleClaim({ claimId: 'clm_2', generation: 2, supersedesClaimId: 'clm_1' });
  const member = sampleMember();
  const event = sampleEvent();
  const outbox = sampleOutbox();

  const { fetch: fetchImpl, calls } = routedFetch({
    'POST /api/ops/coordination/service-identities': () => ({
      status: 200,
      json: {
        text: 'created',
        agentId: 'ag_svc_1',
        tokenId: 'tok_1',
        name: 'coord-worker',
        scopes: [],
        token: 'olp_minted_token_value',
      },
    }),
    'POST /api/ops/coordination/grants': () => ({
      status: 200,
      json: { text: 'grant created', grant },
    }),
    'GET /api/ops/coordination/grants': () => ({
      status: 200,
      json: { text: 'grants listed', grants: [grant] },
    }),
    'POST /api/ops/coordination/grants/gr%2F1%23a/revoke': () => ({
      status: 200,
      json: { text: 'grant revoked', grant: sampleGrant({ revokedBy: 'usr_1', revokedAt: 1_700_000_020_000 }), alreadyRevoked: false },
    }),
    'GET /api/ops/coordination/sources': () => ({
      status: 200,
      json: { text: 'sources listed', sources: [sourceRow], nextCursor: 'cur_next' },
    }),
    'POST /api/ops/coordination/claims': () => ({
      status: 200,
      json: { text: 'claim acquired', claim, members: [member], events: [event], replayed: false },
    }),
    'GET /api/ops/coordination/claims': () => ({
      status: 200,
      json: { text: 'claims listed', claims: [claim] },
    }),
    'GET /api/ops/coordination/claims/clm%2F1': () => ({
      status: 200,
      json: { text: 'claim fetched', claim, members: [member], events: [event], currentFenceGeneration: 1 },
    }),
    'POST /api/ops/coordination/claims/clm%2F1/renew': () => ({
      status: 200,
      json: { text: 'claim renewed', claim, events: [sampleEvent({ seq: 2, eventKind: 'renewed', fromState: 'active', toState: 'active' })] },
    }),
    'POST /api/ops/coordination/claims/clm%2F1/revoke': () => ({
      status: 200,
      json: { text: 'claim revoked', claim: sampleClaim({ state: 'revoked' }), events: [sampleEvent({ seq: 2, eventKind: 'revoked', fromState: 'active', toState: 'revoked' })] },
    }),
    'POST /api/ops/coordination/claims/clm%2F1/reconcile': () => ({
      status: 200,
      json: { text: 'claim reconciled', claim: sampleClaim({ state: 'completed' }), events: [sampleEvent({ seq: 3, eventKind: 'reconciled', fromState: 'reconciling', toState: 'completed' })], receipts: [outbox], replayed: false },
    }),
    'POST /api/ops/coordination/claims/clm%2F1/supersede': () => ({
      status: 200,
      json: { text: 'claim superseded', supersededClaim: sampleClaim({ state: 'superseded', supersededByClaimId: 'clm_2' }), claim: claim2, members: [sampleMember({ claimId: 'clm_2' })], events: [sampleEvent({ claimId: 'clm_2', generation: 2 })], replayed: false },
    }),
    'POST /api/ops/coordination/claims/clm%2F1/outcomes': () => ({
      status: 200,
      json: { text: 'outcomes committed', claim: sampleClaim({ state: 'completed' }), receipts: [outbox], replayed: false },
    }),
    'GET /api/ops/coordination/outbox': () => ({
      status: 200,
      json: { text: 'outbox listed', receipts: [outbox] },
    }),
    'GET /api/ops/coordination/outbox/rcpt%2F1': () => ({
      status: 200,
      json: { text: 'receipt fetched', receipt: outbox },
    }),
    'POST /api/ops/coordination/outbox/rcpt%2F1/ack': () => ({
      status: 200,
      json: { text: 'receipt acked', receipt: sampleOutbox({ deliveryState: 'acked', ackKey: 'ack_1' }), replayed: false },
    }),
  });

  const client = createHubCoordinationClient({
    origin: ORIGIN,
    getToken: async () => 'tok_bearer_1',
    fetchImpl,
  });

  // 1. createServiceIdentity
  const idRes = await client.createServiceIdentity({ name: 'coord-worker' });
  assert.equal(idRes.agentId, 'ag_svc_1');
  assert.deepEqual(idRes.scopes, []);

  // 2. createGrant
  const grantRes = await client.createGrant({
    agentId: 'ag_svc_1',
    projectId: 'proj_1',
    namespace: 'release.queue',
    sourceAllowlist: [{ defDigest: DIGEST_A, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DIGEST_B, digestKind: 'bundle' }],
    allowedOps: ['claim_acquire'],
    maxLeaseTtlMs: 60_000,
  });
  assert.equal(grantRes.grant.grantId, 'gr_1');

  // 3. listGrants (explicit query params, undefined omitted)
  const listGrantsRes = await client.listGrants({
    projectId: 'proj_1',
    includeRevoked: false,
    limit: 25,
  });
  assert.equal(listGrantsRes.grants.length, 1);

  // 4. revokeGrant (encoded grantId, body omits grantId)
  const revokeGrantRes = await client.revokeGrant({ grantId: 'gr/1#a', reason: 'rotated' });
  assert.equal(revokeGrantRes.alreadyRevoked, false);

  // 5. listSources
  const listSourcesReq: OpsCoordListSourcesRequest = {
    projectId: 'proj_1',
    path: 'approved',
    includeValues: true,
    limit: 10,
  };
  const listSourcesRes: OpsCoordListSourcesResponse = await client.listSources(listSourcesReq);
  assert.equal(listSourcesRes.sources.length, 1);
  assert.equal(listSourcesRes.nextCursor, 'cur_next');

  // 6. acquireClaim
  const acquireRes = await client.acquireClaim({
    projectId: 'proj_1',
    namespace: 'release.queue',
    resourceKey: 'slot-alpha',
    requestId: 'req_1',
    members: [{
      projectId: 'proj_1',
      instanceId: 'wf_src_1',
      defDigest: DIGEST_A,
      digestKind: 'bundle',
      path: 'approved',
      acceptedVersion: 1,
      valueDigest: VALUE_DIGEST,
    }],
    destination: { defDigest: DIGEST_B, digestKind: 'bundle', workflowName: 'assemble-batch' },
    leaseTtlMs: 60_000,
  });
  assert.equal(acquireRes.claim.claimId, 'clm_1');

  // 6. listClaims
  const listClaimsRes = await client.listClaims({ projectId: 'proj_1', state: 'active', limit: 10 });
  assert.equal(listClaimsRes.claims.length, 1);

  // 7. getClaim
  const getClaimRes = await client.getClaim({ claimId: 'clm/1', projectId: 'proj_1' });
  assert.equal(getClaimRes.currentFenceGeneration, 1);

  // 8. renewClaim
  const renewRes = await client.renewClaim({
    claimId: 'clm/1',
    projectId: 'proj_1',
    expectedGeneration: 1,
    leaseTtlMs: 120_000,
    externalEffectsPossible: true,
  });
  assert.equal(renewRes.events[0]?.eventKind, 'renewed');

  // 9. revokeClaim
  const revokeClaimRes = await client.revokeClaim({
    claimId: 'clm/1',
    projectId: 'proj_1',
    expectedGeneration: 1,
    reason: 'operator abort',
  });
  assert.equal(revokeClaimRes.claim.state, 'revoked');

  // 10. reconcileClaim
  const reconcileRes = await client.reconcileClaim({
    claimId: 'clm/1',
    projectId: 'proj_1',
    expectedGeneration: 1,
    resolution: 'completed',
    requestId: 'commit_1',
    outcomes: [{ ordinal: 0, outcomeType: 'published', payload: { status: 'ok' } }],
  });
  assert.equal(reconcileRes.receipts.length, 1);

  // 11. supersedeClaim
  const supersedeRes = await client.supersedeClaim({
    claimId: 'clm/1',
    projectId: 'proj_1',
    expectedGeneration: 1,
    requestId: 'req_2',
    members: [{
      projectId: 'proj_1',
      instanceId: 'wf_src_1',
      defDigest: DIGEST_A,
      digestKind: 'bundle',
      path: 'approved',
      acceptedVersion: 1,
      valueDigest: VALUE_DIGEST,
    }],
    destination: { defDigest: DIGEST_B, digestKind: 'bundle' },
    reason: 'new batch',
  });
  assert.equal(supersedeRes.supersededClaim.state, 'superseded');
  assert.equal(supersedeRes.claim.generation, 2);

  // 12. commitOutcomes
  const outcomesRes = await client.commitOutcomes({
    claimId: 'clm/1',
    projectId: 'proj_1',
    expectedGeneration: 1,
    requestId: 'commit_1',
    outcomes: [{ ordinal: 0, outcomeType: 'published', payload: { status: 'ok' } }],
  });
  assert.equal(outcomesRes.receipts[0]?.receiptKey, 'rcpt_1');

  // 13. listOutbox
  const listOutboxRes = await client.listOutbox({
    projectId: 'proj_1',
    deliveryState: 'pending',
    limit: 20,
  });
  assert.equal(listOutboxRes.receipts.length, 1);

  // 14. getOutboxReceipt
  const getOutboxRes = await client.getOutboxReceipt({ receiptKey: 'rcpt/1', projectId: 'proj_1' });
  assert.equal(getOutboxRes.receipt.receiptKey, 'rcpt_1');

  // 15. ackOutboxReceipt
  const ackRes = await client.ackOutboxReceipt({ receiptKey: 'rcpt/1', projectId: 'proj_1', ackKey: 'ack_1' });
  assert.equal(ackRes.receipt.deliveryState, 'acked');

  assert.equal(calls.length, 16);
  for (const call of calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.authorization, 'Bearer tok_bearer_1');
    assert.equal(call.headers['accept'], 'application/json');
    assert.ok(call.url.startsWith('https://hub.example.test/api/ops/coordination/'));
    if (call.method === 'POST') {
      assert.equal(call.headers['content-type'], 'application/json');
    } else {
      assert.equal(call.headers['content-type'], undefined);
    }
  }

  // Verify undefined query params were omitted and path params omitted from POST bodies.
  assert.equal(calls[2]?.url, 'https://hub.example.test/api/ops/coordination/grants?projectId=proj_1&includeRevoked=false&limit=25');
  assert.deepEqual(JSON.parse(calls[3]?.body ?? '{}'), { reason: 'rotated' });
  assert.equal(calls[4]?.url, 'https://hub.example.test/api/ops/coordination/sources?projectId=proj_1&path=approved&includeValues=true&limit=10');
  assert.equal(calls[6]?.url, 'https://hub.example.test/api/ops/coordination/claims?projectId=proj_1&state=active&limit=10');
  assert.equal(calls[7]?.url, 'https://hub.example.test/api/ops/coordination/claims/clm%2F1?projectId=proj_1');
  assert.equal('claimId' in JSON.parse(calls[8]?.body ?? '{}'), false);
  assert.equal('claimId' in JSON.parse(calls[9]?.body ?? '{}'), false);
  assert.equal('claimId' in JSON.parse(calls[10]?.body ?? '{}'), false);
  assert.equal('claimId' in JSON.parse(calls[11]?.body ?? '{}'), false);
  assert.equal('claimId' in JSON.parse(calls[12]?.body ?? '{}'), false);
  assert.equal(calls[13]?.url, 'https://hub.example.test/api/ops/coordination/outbox?projectId=proj_1&deliveryState=pending&limit=20');
  assert.equal(calls[14]?.url, 'https://hub.example.test/api/ops/coordination/outbox/rcpt%2F1?projectId=proj_1');
  assert.deepEqual(JSON.parse(calls[15]?.body ?? '{}'), { projectId: 'proj_1', ackKey: 'ack_1' });
});

test('onUnauthorized retries HTTP 401 once while preserving requestId and ackKey verbatim', async () => {
  let attempt = 0;
  const outbox = sampleOutbox({ deliveryState: 'acked', ackKey: 'ack_exact_42' });
  const { fetch: fetchImpl, calls } = routedFetch({
    'POST /api/ops/coordination/outbox/rcpt_1/ack': (req) => {
      attempt += 1;
      if (req.authorization === 'Bearer stale_tok') {
        return { status: 401, json: { error: 'unauthorized', message: 'token expired' } };
      }
      return { status: 200, json: { text: 'acked', receipt: outbox, replayed: false } };
    },
  });

  const failedTokens: string[] = [];
  const client = createHubCoordinationClient({
    origin: 'https://hub.example.test',
    getToken: async () => 'stale_tok',
    fetchImpl,
    onUnauthorized: async (failed) => {
      failedTokens.push(failed);
      return 'fresh_tok';
    },
  });

  const res = await client.ackOutboxReceipt({
    receiptKey: 'rcpt_1',
    projectId: 'proj_1',
    ackKey: 'ack_exact_42',
  });
  assert.equal(res.receipt.ackKey, 'ack_exact_42');
  assert.equal(attempt, 2);
  assert.deepEqual(failedTokens, ['stale_tok']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.authorization, 'Bearer stale_tok');
  assert.equal(calls[1]?.authorization, 'Bearer fresh_tok');
  assert.equal(calls[0]?.body, calls[1]?.body);
  assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), { projectId: 'proj_1', ackKey: 'ack_exact_42' });
});

test('onUnauthorized never retries more than once and propagates 401 when refresh returns null', async () => {
  let refreshCalls = 0;
  const { fetch: fetchImpl, calls } = routedFetch({
    'GET /api/ops/coordination/claims': () => ({
      status: 401,
      json: { error: 'unauthorized', message: 'still expired' },
    }),
  });

  const clientAlways401 = createHubCoordinationClient({
    origin: 'https://hub.example.test',
    getToken: async () => 'tok_1',
    fetchImpl,
    onUnauthorized: async () => {
      refreshCalls += 1;
      return 'tok_2';
    },
  });

  await assert.rejects(
    () => clientAlways401.listClaims({ projectId: 'proj_1' }),
    (err: unknown) => err instanceof HubError && err.status === 401 && err.code === 'unauthorized',
  );
  assert.equal(refreshCalls, 1);
  assert.equal(calls.length, 2);

  const clientNoRefresh = createHubCoordinationClient({
    origin: 'https://hub.example.test',
    getToken: async () => 'tok_1',
    fetchImpl,
    onUnauthorized: async () => null,
  });
  await assert.rejects(
    () => clientNoRefresh.listClaims({ projectId: 'proj_1' }),
    (err: unknown) => err instanceof HubError && err.status === 401,
  );
  assert.equal(calls.length, 3);
});

test('maps all 5 documented OpsCoordErrorCode statuses and Retry-After into HubError', async () => {
  const cases: Array<{ status: number; code: string; message: string; retryAfter?: string; expectedRetryMs?: number }> = [
    { status: 403, code: 'forbidden', message: 'broad-scope agent token denied' },
    { status: 400, code: 'ops_input_invalid', message: 'invalid namespace' },
    { status: 400, code: 'ops_policy_denied', message: 'lease exceeds maxLeaseTtlMs' },
    { status: 404, code: 'ops_not_found', message: 'claim not found' },
    { status: 409, code: 'ops_conflict', message: 'stale expectedGeneration', retryAfter: '2', expectedRetryMs: 2_000 },
  ];

  for (const tc of cases) {
    let onUnauthorizedCalled = false;
    const { fetch: fetchImpl } = routedFetch({
      'GET /api/ops/coordination/grants': () => ({
        status: tc.status,
        json: { error: tc.code, message: tc.message },
        ...(tc.retryAfter === undefined ? {} : { headers: { 'retry-after': tc.retryAfter } }),
      }),
    });
    const client = createHubCoordinationClient({
      origin: 'https://hub.example.test',
      getToken: async () => 'tok',
      fetchImpl,
      onUnauthorized: async () => {
        onUnauthorizedCalled = true;
        return 'tok_new';
      },
    });
    await assert.rejects(
      () => client.listGrants(),
      (err: unknown) =>
        err instanceof HubError &&
        err.status === tc.status &&
        err.code === tc.code &&
        err.message === tc.message &&
        err.retryAfterMs === tc.expectedRetryMs,
    );
    assert.equal(onUnauthorizedCalled, false);
  }
});

test('createServiceIdentity redacts malformed 2xx and non-JSON responses so olp_ tokens never leak', async () => {
  const secretToken = 'olp_super_secret_plaintext_99999';

  const malformedCases = [
    // Invalid JSON containing the plaintext token
    { status: 200, raw: `not-json ${secretToken}` },
    // Valid JSON missing tokenId, containing plaintext token
    {
      status: 200,
      json: { text: 'ok', agentId: 'ag_1', name: 'svc', scopes: [], token: secretToken },
    },
    // Valid JSON with non-empty scopes, containing plaintext token
    {
      status: 200,
      json: { text: 'ok', agentId: 'ag_1', tokenId: 'tok_1', name: 'svc', scopes: ['claims'], token: secretToken },
    },
    // Valid JSON with malformed token prefix
    {
      status: 200,
      json: { text: 'ok', agentId: 'ag_1', tokenId: 'tok_1', name: 'svc', scopes: [], token: 'bad_prefix' },
    },
    // Non-2xx raw body containing secret token
    { status: 500, raw: `server dump ${secretToken}` },
  ];

  for (const tc of malformedCases) {
    const { fetch: fetchImpl } = routedFetch({
      'POST /api/ops/coordination/service-identities': () => tc,
    });
    const client = createHubCoordinationClient({
      origin: 'https://hub.example.test',
      getToken: async () => 'human_tok',
      fetchImpl,
    });
    await assert.rejects(
      () => client.createServiceIdentity({ name: 'svc' }),
      (err: unknown) => {
        assert.ok(err instanceof HubError);
        assert.equal(err.message.includes(secretToken), false);
        assert.equal(err.message.includes('olp_'), false);
        if (tc.status === 200) {
          assert.equal(err.code, 'malformed_response');
        }
        return true;
      },
    );
  }
});

test('runtime 2xx guards reject malformed row payloads with malformed_response', async () => {
  const { fetch: fetchImpl } = routedFetch({
    'GET /api/ops/coordination/claims': () => ({
      status: 200,
      json: { text: 'ok', claims: [{ claimId: 'clm_1', state: 'not_a_state' }] },
    }),
    'GET /api/ops/coordination/outbox/rcpt_1': () => ({
      status: 200,
      json: { text: 'ok', receipt: { receiptKey: 'rcpt_1' } },
    }),
  });
  const client = createHubCoordinationClient({
    origin: 'https://hub.example.test',
    getToken: async () => 'tok',
    fetchImpl,
  });

  await assert.rejects(
    () => client.listClaims(),
    (err: unknown) => err instanceof HubError && err.status === 200 && err.code === 'malformed_response',
  );
  await assert.rejects(
    () => client.getOutboxReceipt({ receiptKey: 'rcpt_1', projectId: 'proj_1' }),
    (err: unknown) => err instanceof HubError && err.status === 200 && err.code === 'malformed_response',
  );
});

test('createHubClient composes non-optional coordination client and respects AbortSignal', async () => {
  const { fetch: fetchImpl, calls } = routedFetch({
    'GET /api/ops/coordination/grants': () => ({
      status: 200,
      json: { text: 'ok', grants: [] },
    }),
  });

  const hub = createHubClient({
    origin: 'https://hub.example.test',
    getToken: async () => 'tok_composed',
    fetchImpl,
  });
  const res = await hub.coordination.listGrants({ namespace: 'ops.test' });
  assert.deepEqual(res.grants, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://hub.example.test/api/ops/coordination/grants?namespace=ops.test');

  const controller = new AbortController();
  controller.abort(new Error('deadline exceeded'));
  await assert.rejects(
    () => hub.coordination.listGrants({}, controller.signal),
    /deadline exceeded/,
  );
  assert.equal(calls.length, 1);
});

test('listSources encodes query params, parses rows with/without value and string/null nextCursor, and respects AbortSignal', async () => {
  let callIndex = 0;
  const rowNoValue = sampleSourceArtifactRow();
  const rowWithValue = sampleSourceArtifactRow({
    instanceId: 'wf_src_2',
    path: 'out/approved#1',
    digestKind: 'instruction',
    acceptedVersion: 3,
    value: { ready: true, items: [1, 2] },
  });

  const { fetch: fetchImpl, calls } = routedFetch({
    'GET /api/ops/coordination/sources': () => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          status: 200,
          json: { text: 'Listed 1 source.', sources: [rowNoValue], nextCursor: null },
        };
      }
      return {
        status: 200,
        json: { text: 'Listed 1 source with value.', sources: [rowWithValue], nextCursor: 'cur_page_2' },
      };
    },
  });

  const client = createHubCoordinationClient({
    origin: ORIGIN,
    getToken: async () => 'tok_src',
    fetchImpl,
  });

  // 1. Default call omits all query params and accepts nextCursor: null + absent value.
  const emptyRes: ListOpsCoordSourcesResponse = await client.listSources();
  assert.equal(emptyRes.text, 'Listed 1 source.');
  assert.equal(emptyRes.sources.length, 1);
  assert.equal(emptyRes.sources[0]?.value, undefined);
  assert.equal(emptyRes.nextCursor, null);
  assert.equal(calls[0]?.url, 'https://hub.example.test/api/ops/coordination/sources');
  assert.equal(calls[0]?.redirect, 'error');
  assert.equal(calls[0]?.authorization, 'Bearer tok_src');

  // 2. Full filter call percent-encodes special chars and accepts value + string nextCursor.
  const filterReq: ListOpsCoordSourcesRequest = {
    projectId: 'proj_1',
    namespace: 'release.queue',
    path: 'out/approved#1',
    includeValues: true,
    limit: 25,
    cursor: 'cur/page+1=',
  };
  const filteredRes = await client.listSources(filterReq);
  assert.equal(filteredRes.nextCursor, 'cur_page_2');
  assert.deepEqual(filteredRes.sources[0]?.value, { ready: true, items: [1, 2] });
  assert.equal(
    calls[1]?.url,
    'https://hub.example.test/api/ops/coordination/sources?projectId=proj_1&namespace=release.queue&path=out%2Fapproved%231&includeValues=true&limit=25&cursor=cur%2Fpage%2B1%3D',
  );

  // 3. Partial filter omits undefined fields and encodes boolean false cleanly.
  await client.listSources({ projectId: 'proj_1', includeValues: false });
  assert.equal(
    calls[2]?.url,
    'https://hub.example.test/api/ops/coordination/sources?projectId=proj_1&includeValues=false',
  );

  // 4. Pre-aborted AbortSignal rejects before invoking fetch.
  const controller = new AbortController();
  controller.abort(new Error('sources aborted'));
  await assert.rejects(
    () => client.listSources({ projectId: 'proj_1' }, controller.signal),
    /sources aborted/,
  );
  assert.equal(calls.length, 3);
});

test('listSources rejects malformed 2xx payloads with malformed_response', async () => {
  const validRow = sampleSourceArtifactRow();
  const badPayloads: unknown[] = [
    // Missing nextCursor (undefined)
    { text: 'ok', sources: [validRow] },
    // Non-string, non-null nextCursor
    { text: 'ok', sources: [validRow], nextCursor: 123 },
    { text: 'ok', sources: [validRow], nextCursor: {} },
    // Non-array sources
    { text: 'ok', sources: null, nextCursor: null },
    { text: 'ok', sources: {}, nextCursor: null },
    // Missing required string field in source row
    { text: 'ok', sources: [{ ...validRow, valueDigest: undefined }], nextCursor: null },
    { text: 'ok', sources: [{ ...validRow, path: 42 }], nextCursor: null },
    // Invalid digestKind
    { text: 'ok', sources: [{ ...validRow, digestKind: 'unknown' }], nextCursor: null },
    // Invalid numeric fields
    { text: 'ok', sources: [{ ...validRow, defVersion: '1' }], nextCursor: null },
    { text: 'ok', sources: [{ ...validRow, acceptedVersion: null }], nextCursor: null },
    { text: 'ok', sources: [{ ...validRow, attributedAt: 'now' }], nextCursor: null },
    // Missing text
    { sources: [], nextCursor: null },
  ];

  for (const payload of badPayloads) {
    const { fetch: fetchImpl } = routedFetch({
      'GET /api/ops/coordination/sources': () => ({
        status: 200,
        json: payload,
      }),
    });
    const client = createHubCoordinationClient({
      origin: ORIGIN,
      getToken: async () => 'tok',
      fetchImpl,
    });
    await assert.rejects(
      () => client.listSources(),
      (err: unknown) => err instanceof HubError && err.status === 200 && err.code === 'malformed_response',
    );
  }
});

test('getClaim encodes optional includeDestination, validates destinationStatus/destinationOutputs, and stays backward compatible', async () => {
  const claim = sampleClaim();
  const member = sampleMember();
  const event = sampleEvent();

  // 1. Omitted includeDestination -> query omits param; server omitting destination fields succeeds.
  {
    const { fetch: fetchImpl, calls } = routedFetch({
      'GET /api/ops/coordination/claims/clm_1': () => ({
        status: 200,
        json: { text: 'claim', claim, members: [member], events: [event], currentFenceGeneration: 1 },
      }),
    });
    const client = createHubCoordinationClient({
      origin: ORIGIN,
      getToken: async () => 'tok',
      fetchImpl,
    });
    const req: GetOpsCoordClaimRequest = { claimId: 'clm_1', projectId: 'proj_1' };
    const res: GetOpsCoordClaimResponse = await client.getClaim(req);
    assert.equal(calls[0]?.url, 'https://hub.example.test/api/ops/coordination/claims/clm_1?projectId=proj_1');
    assert.equal(res.destinationStatus, undefined);
    assert.equal(res.destinationOutputs, undefined);
  }

  // 2. includeDestination: true -> query includes param; every closed OpsCoordDestinationStatus & output snapshot passes.
  for (const status of OPS_COORD_DESTINATION_STATUSES) {
    const typedStatus: OpsCoordDestinationStatus = status;
    const outputs: Record<string, OpsCoordDestinationOutputSnapshot> = {
      missingOut: { present: false },
      readyOut: {
        present: true,
        acceptance: 'green',
        version: 2,
        valueDigest: VALUE_DIGEST,
        expired: false,
        value: { ok: true },
      },
    };
    const { fetch: fetchImpl, calls } = routedFetch({
      'GET /api/ops/coordination/claims/clm_1': () => ({
        status: 200,
        json: {
          text: 'claim with destination',
          claim,
          members: [member],
          events: [event],
          currentFenceGeneration: 1,
          destinationStatus: typedStatus,
          destinationOutputs: outputs,
        },
      }),
    });
    const client = createHubCoordinationClient({
      origin: ORIGIN,
      getToken: async () => 'tok',
      fetchImpl,
    });
    const req: OpsCoordGetClaimRequest = {
      claimId: 'clm_1',
      projectId: 'proj_1',
      includeDestination: true,
    };
    const res: OpsCoordGetClaimResponse = await client.getClaim(req);
    assert.equal(
      calls[0]?.url,
      'https://hub.example.test/api/ops/coordination/claims/clm_1?projectId=proj_1&includeDestination=true',
    );
    assert.equal(res.destinationStatus, typedStatus);
    assert.deepEqual(res.destinationOutputs, outputs);
  }

  // 3. Backward compatibility: includeDestination: true succeeds when legacy server omits destination fields,
  //    and empty destinationOutputs `{}` is valid.
  {
    let n = 0;
    const { fetch: fetchImpl, calls } = routedFetch({
      'GET /api/ops/coordination/claims/clm_1': () => {
        n += 1;
        if (n === 1) {
          return {
            status: 200,
            json: { text: 'legacy claim', claim, members: [member], events: [event], currentFenceGeneration: 1 },
          };
        }
        return {
          status: 200,
          json: {
            text: 'empty outputs',
            claim,
            members: [member],
            events: [event],
            currentFenceGeneration: 1,
            destinationStatus: 'running',
            destinationOutputs: {},
          },
        };
      },
    });
    const client = createHubCoordinationClient({
      origin: ORIGIN,
      getToken: async () => 'tok',
      fetchImpl,
    });
    const legacyRes = await client.getClaim({ claimId: 'clm_1', projectId: 'proj_1', includeDestination: true });
    assert.equal(legacyRes.destinationStatus, undefined);
    assert.equal(legacyRes.destinationOutputs, undefined);

    const emptyOutRes = await client.getClaim({ claimId: 'clm_1', projectId: 'proj_1', includeDestination: false });
    assert.equal(
      calls[1]?.url,
      'https://hub.example.test/api/ops/coordination/claims/clm_1?projectId=proj_1&includeDestination=false',
    );
    assert.deepEqual(emptyOutRes.destinationOutputs, {});
  }
});

test('getClaim rejects malformed destinationStatus or destinationOutputs with malformed_response', async () => {
  const base = {
    text: 'claim',
    claim: sampleClaim(),
    members: [sampleMember()],
    events: [sampleEvent()],
    currentFenceGeneration: 1,
  };

  const badPayloads: unknown[] = [
    { ...base, destinationStatus: 'not_a_status' },
    { ...base, destinationStatus: null },
    { ...base, destinationStatus: 42 },
    { ...base, destinationOutputs: null },
    { ...base, destinationOutputs: [] },
    { ...base, destinationOutputs: { result: null } },
    { ...base, destinationOutputs: { result: {} } },
    { ...base, destinationOutputs: { result: { present: 'true' } } },
    { ...base, destinationOutputs: { result: { present: true, acceptance: 123 } } },
    { ...base, destinationOutputs: { result: { present: true, acceptance: null } } },
    { ...base, destinationOutputs: { result: { present: true, version: '2' } } },
    { ...base, destinationOutputs: { result: { present: true, version: null } } },
    { ...base, destinationOutputs: { result: { present: true, valueDigest: 99 } } },
    { ...base, destinationOutputs: { result: { present: true, expired: 'false' } } },
  ];

  for (const payload of badPayloads) {
    const { fetch: fetchImpl } = routedFetch({
      'GET /api/ops/coordination/claims/clm_1': () => ({
        status: 200,
        json: payload,
      }),
    });
    const client = createHubCoordinationClient({
      origin: ORIGIN,
      getToken: async () => 'tok',
      fetchImpl,
    });
    await assert.rejects(
      () => client.getClaim({ claimId: 'clm_1', projectId: 'proj_1', includeDestination: true }),
      (err: unknown) => err instanceof HubError && err.status === 200 && err.code === 'malformed_response',
    );
  }
});
