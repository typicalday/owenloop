import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubCoordinationClient } from '../packages/work/src/hub/coordination.ts';
import { HubError } from '../packages/work/src/hub/types.ts';
import type { OpsCoordGrantOp } from '../packages/work/src/hub/coordination-types.ts';
import { createCoordinationHubFixture } from './coordination-hub-fixture.ts';
import { publishEditorialIssue } from '../examples/coordination/editorial-issue.ts';

const ORIGIN = 'https://hub.coord.test';
const SOURCE_DEF_DIGEST = `sha256:${'1'.repeat(64)}`;
const DEST_DEF_DIGEST = `sha256:${'2'.repeat(64)}`;
const OP_SNAP_DIGEST = `sha256:${'3'.repeat(64)}`;

const ALL_OPS: OpsCoordGrantOp[] = [
  'claim_acquire',
  'claim_inspect',
  'claim_renew',
  'claim_revoke',
  'claim_reconcile',
  'claim_supersede',
  'outcome_commit',
  'outbox_read',
  'outbox_ack',
];

function setupBaseFixture() {
  const fixture = createCoordinationHubFixture();
  fixture.addPrincipal({
    token: 'tok_human_admin',
    kind: 'member',
    id: 'usr_admin',
    role: 'admin',
    canManageTokens: true,
  });
  fixture.addPrincipal({
    token: 'tok_human_member',
    kind: 'member',
    id: 'usr_member',
    role: 'member',
    canManageTokens: false,
  });
  fixture.addPrincipal({
    token: 'tok_broad_agent',
    kind: 'agent',
    id: 'ag_broad',
    agentId: 'ag_broad',
    role: 'agent',
    scopes: ['shifts', 'runs'],
  });

  const src1 = fixture.seedSourceArtifact({
    projectId: 'proj_alpha',
    instanceId: 'wf_src_1',
    defName: 'producer-a',
    defDigest: SOURCE_DEF_DIGEST,
    digestKind: 'bundle',
    path: 'approved',
    acceptedVersion: 1,
    value: { title: 'item-one', approved: true },
  });
  const src2 = fixture.seedSourceArtifact({
    projectId: 'proj_alpha',
    instanceId: 'wf_src_2',
    defName: 'producer-a',
    defDigest: SOURCE_DEF_DIGEST,
    digestKind: 'bundle',
    path: 'approved',
    acceptedVersion: 1,
    value: { title: 'item-two', approved: true },
  });
  fixture.seedDestDef({
    defDigest: DEST_DEF_DIGEST,
    digestKind: 'bundle',
    workflowName: 'batch-consumer',
  });
  fixture.seedOperation({
    projectId: 'proj_alpha',
    operationId: 'op_launch_1',
    pinnedRev: 3,
    snapshotDigest: OP_SNAP_DIGEST,
  });

  const clientFor = (token: string) =>
    createHubCoordinationClient({
      origin: ORIGIN,
      getToken: async () => token,
      fetchImpl: fixture.fetch,
    });

  return { fixture, src1, src2, clientFor };
}

test('coordination: RBAC enforces human admin, zero-scope grants, broad-scope 403 denial, and human-only operationId launches', async () => {
  const { src1, clientFor } = setupBaseFixture();
  const admin = clientFor('tok_human_admin');
  const member = clientFor('tok_human_member');
  const broadAgent = clientFor('tok_broad_agent');

  // Broad-scope agent (scopes.length > 0) is denied 403 forbidden even before input validation.
  await assert.rejects(
    () => broadAgent.listGrants(),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );
  await assert.rejects(
    () => broadAgent.listClaims(),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );
  await assert.rejects(
    () => broadAgent.listOutbox(),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );

  // Non-admin human cannot mint service identities or create grants.
  await assert.rejects(
    () => member.createServiceIdentity({ name: 'svc-denied' }),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );

  // Human admin mints a zero-scope service identity (scopes: []).
  const minted = await admin.createServiceIdentity({ name: 'svc-worker-1' });
  assert.deepEqual(minted.scopes, []);
  const svc = clientFor(minted.token);

  // Without a grant, zero-scope service identity cannot acquire a claim.
  const memberRef = {
    projectId: 'proj_alpha',
    instanceId: src1.instanceId,
    defDigest: src1.defDigest,
    digestKind: src1.digestKind,
    path: src1.path,
    acceptedVersion: src1.acceptedVersion,
    valueDigest: src1.valueDigest,
  };
  await assert.rejects(
    () =>
      svc.acquireClaim({
        projectId: 'proj_alpha',
        namespace: 'batch.alpha',
        resourceKey: 'slot-1',
        requestId: 'req_no_grant',
        members: [memberRef],
        destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
      }),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );

  // Human admin creates a scoped grant with maxLeaseTtlMs = 60_000.
  const createdGrant = await admin.createGrant({
    agentId: minted.agentId,
    projectId: 'proj_alpha',
    namespace: 'batch.alpha',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ['claim_acquire', 'claim_inspect'],
    maxLeaseTtlMs: 60_000,
  });
  assert.equal(createdGrant.grant.agentId, minted.agentId);

  // Zero-scope service token requesting leaseTtlMs > maxLeaseTtlMs gets 400 ops_policy_denied.
  await assert.rejects(
    () =>
      svc.acquireClaim({
        projectId: 'proj_alpha',
        namespace: 'batch.alpha',
        resourceKey: 'slot-1',
        requestId: 'req_over_ttl',
        members: [memberRef],
        destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
        leaseTtlMs: 120_000,
      }),
    (err: unknown) => err instanceof HubError && err.status === 400 && err.code === 'ops_policy_denied',
  );

  // Optional K03 operationId launches are strictly human-only (403 forbidden for service identity).
  await assert.rejects(
    () =>
      svc.acquireClaim({
        projectId: 'proj_alpha',
        namespace: 'batch.alpha',
        resourceKey: 'slot-op',
        requestId: 'req_agent_op',
        members: [memberRef],
        destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
        operationId: 'op_launch_1',
        expectedPinnedRev: 3,
        expectedSnapshotDigest: OP_SNAP_DIGEST,
        leaseTtlMs: 30_000,
      }),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );

  // Human principal succeeds with K03 operationId launch.
  const humanClaim = await member.acquireClaim({
    projectId: 'proj_alpha',
    namespace: 'batch.alpha',
    resourceKey: 'slot-op',
    requestId: 'req_human_op',
    members: [memberRef],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
    operationId: 'op_launch_1',
    expectedPinnedRev: 3,
    expectedSnapshotDigest: OP_SNAP_DIGEST,
    leaseTtlMs: 30_000,
  });
  assert.equal(humanClaim.claim.operationId, 'op_launch_1');
  assert.equal(humanClaim.claim.operationRev, 3);
  assert.equal(humanClaim.claim.claimedByKind, 'member');
});

test('coordination: concurrent claimant contention yields one winner and 409 ops_conflict for loser', async () => {
  const { src1, src2, clientFor } = setupBaseFixture();
  const admin = clientFor('tok_human_admin');

  const svcA = await admin.createServiceIdentity({ name: 'claimant-a' });
  const svcB = await admin.createServiceIdentity({ name: 'claimant-b' });
  for (const agentId of [svcA.agentId, svcB.agentId]) {
    await admin.createGrant({
      agentId,
      projectId: 'proj_alpha',
      namespace: 'queue.shared',
      sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
      destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
      allowedOps: ALL_OPS,
      maxLeaseTtlMs: 60_000,
    });
  }

  const clientA = clientFor(svcA.token);
  const clientB = clientFor(svcB.token);

  const [resA, resB] = await Promise.allSettled([
    clientA.acquireClaim({
      projectId: 'proj_alpha',
      namespace: 'queue.shared',
      resourceKey: 'singleton-target',
      requestId: 'req_race_a',
      members: [{
        projectId: 'proj_alpha',
        instanceId: src1.instanceId,
        defDigest: src1.defDigest,
        digestKind: src1.digestKind,
        path: src1.path,
        acceptedVersion: src1.acceptedVersion,
        valueDigest: src1.valueDigest,
      }],
      destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
      leaseTtlMs: 30_000,
    }),
    clientB.acquireClaim({
      projectId: 'proj_alpha',
      namespace: 'queue.shared',
      resourceKey: 'singleton-target',
      requestId: 'req_race_b',
      members: [{
        projectId: 'proj_alpha',
        instanceId: src2.instanceId,
        defDigest: src2.defDigest,
        digestKind: src2.digestKind,
        path: src2.path,
        acceptedVersion: src2.acceptedVersion,
        valueDigest: src2.valueDigest,
      }],
      destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
      leaseTtlMs: 30_000,
    }),
  ]);

  const winners = [resA, resB].filter((r) => r.status === 'fulfilled');
  const losers = [resA, resB].filter((r) => r.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  const winner = winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof clientA.acquireClaim>>>;
  const loser = losers[0] as PromiseRejectedResult;
  assert.equal(winner.value.claim.generation, 1);
  assert.equal(winner.value.replayed, false);
  assert.ok(loser.reason instanceof HubError);
  assert.equal(loser.reason.status, 409);
  assert.equal(loser.reason.code, 'ops_conflict');
});

test('coordination: lost launch reply retries idempotently with same requestId and rejects mutated payload with 409', async () => {
  const { fixture, src1, src2, clientFor } = setupBaseFixture();
  const admin = clientFor('tok_human_admin');
  const svc = await admin.createServiceIdentity({ name: 'retry-worker' });
  await admin.createGrant({
    agentId: svc.agentId,
    projectId: 'proj_alpha',
    namespace: 'queue.retry',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ALL_OPS,
    maxLeaseTtlMs: 60_000,
  });
  const worker = clientFor(svc.token);

  const req = {
    projectId: 'proj_alpha',
    namespace: 'queue.retry',
    resourceKey: 'slot-retry',
    requestId: 'req_lost_reply_1',
    members: [{
      projectId: 'proj_alpha',
      instanceId: src1.instanceId,
      defDigest: src1.defDigest,
      digestKind: src1.digestKind,
      path: src1.path,
      acceptedVersion: src1.acceptedVersion,
      valueDigest: src1.valueDigest,
    }],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' as const },
    leaseTtlMs: 30_000,
  };

  // Simulate server committing the claim, then dropping the HTTP response.
  fixture.injectNextFault({ method: 'POST', pathname: '/api/ops/coordination/claims', mode: 'drop-after-commit' });
  await assert.rejects(() => worker.acquireClaim(req), /simulated lost reply/);

  // Retrying with the exact same requestId and payload replays the committed claim.
  const replayed = await worker.acquireClaim(req);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.claim.generation, 1);
  assert.equal(replayed.claim.requestId, 'req_lost_reply_1');

  // Reusing the same requestId with a mutated payload fails closed with 409 ops_conflict.
  await assert.rejects(
    () =>
      worker.acquireClaim({
        ...req,
        members: [{
          projectId: 'proj_alpha',
          instanceId: src2.instanceId,
          defDigest: src2.defDigest,
          digestKind: src2.digestKind,
          path: src2.path,
          acceptedVersion: src2.acceptedVersion,
          valueDigest: src2.valueDigest,
        }],
      }),
    (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'ops_conflict',
  );
});

test('coordination: mid-run grant revocation denies renew/outcomes 403 and mid-run claim revocation fences stale holder with 409', async () => {
  const { src1, clientFor } = setupBaseFixture();
  const admin = clientFor('tok_human_admin');
  const svc = await admin.createServiceIdentity({ name: 'revocable-worker' });
  const grantRes = await admin.createGrant({
    agentId: svc.agentId,
    projectId: 'proj_alpha',
    namespace: 'queue.revoke',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ALL_OPS,
    maxLeaseTtlMs: 60_000,
  });
  const worker = clientFor(svc.token);

  // Case A: Mid-run grant revocation denies subsequent renew and outcome_commit with 403 forbidden.
  const acquiredA = await worker.acquireClaim({
    projectId: 'proj_alpha',
    namespace: 'queue.revoke',
    resourceKey: 'slot-grant-revoke',
    requestId: 'req_revoke_a',
    members: [{
      projectId: 'proj_alpha',
      instanceId: src1.instanceId,
      defDigest: src1.defDigest,
      digestKind: src1.digestKind,
      path: src1.path,
      acceptedVersion: src1.acceptedVersion,
      valueDigest: src1.valueDigest,
    }],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
    leaseTtlMs: 30_000,
  });

  const revokedGrant = await admin.revokeGrant({ grantId: grantRes.grant.grantId, reason: 'key rotation' });
  assert.equal(revokedGrant.alreadyRevoked, false);
  const revokedAgain = await admin.revokeGrant({ grantId: grantRes.grant.grantId });
  assert.equal(revokedAgain.alreadyRevoked, true);

  await assert.rejects(
    () =>
      worker.renewClaim({
        claimId: acquiredA.claim.claimId,
        projectId: 'proj_alpha',
        expectedGeneration: acquiredA.claim.generation,
      }),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      worker.commitOutcomes({
        claimId: acquiredA.claim.claimId,
        projectId: 'proj_alpha',
        expectedGeneration: acquiredA.claim.generation,
        requestId: 'commit_after_grant_revoke',
        outcomes: [{ ordinal: 0, outcomeType: 'done', payload: { ok: true } }],
      }),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );

  // Case B: Mid-run claim revocation fences the holder with 409 ops_conflict.
  await admin.createGrant({
    agentId: svc.agentId,
    projectId: 'proj_alpha',
    namespace: 'queue.revoke',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ALL_OPS,
    maxLeaseTtlMs: 60_000,
  });
  const acquiredB = await worker.acquireClaim({
    projectId: 'proj_alpha',
    namespace: 'queue.revoke',
    resourceKey: 'slot-claim-revoke',
    requestId: 'req_revoke_b',
    members: [{
      projectId: 'proj_alpha',
      instanceId: src1.instanceId,
      defDigest: src1.defDigest,
      digestKind: src1.digestKind,
      path: src1.path,
      acceptedVersion: src1.acceptedVersion,
      valueDigest: src1.valueDigest,
    }],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
    leaseTtlMs: 30_000,
  });

  const revokedClaim = await admin.revokeClaim({
    claimId: acquiredB.claim.claimId,
    projectId: 'proj_alpha',
    expectedGeneration: acquiredB.claim.generation,
    reason: 'operator emergency stop',
  });
  assert.equal(revokedClaim.claim.state, 'revoked');

  await assert.rejects(
    () =>
      worker.renewClaim({
        claimId: acquiredB.claim.claimId,
        projectId: 'proj_alpha',
        expectedGeneration: acquiredB.claim.generation,
      }),
    (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'ops_conflict',
  );
  await assert.rejects(
    () =>
      worker.commitOutcomes({
        claimId: acquiredB.claim.claimId,
        projectId: 'proj_alpha',
        expectedGeneration: acquiredB.claim.generation,
        requestId: 'commit_after_claim_revoke',
        outcomes: [{ ordinal: 0, outcomeType: 'done', payload: { ok: true } }],
      }),
    (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'ops_conflict',
  );
});

test('coordination: lease expiry moves active claim to reconciling, blocks reuse until reconciled, and increments generation', async () => {
  const { fixture, src1, clientFor } = setupBaseFixture();
  const admin = clientFor('tok_human_admin');
  const svc = await admin.createServiceIdentity({ name: 'expiry-worker' });
  const limitedSvc = await admin.createServiceIdentity({ name: 'reconcile-only-worker' });

  await admin.createGrant({
    agentId: svc.agentId,
    projectId: 'proj_alpha',
    namespace: 'queue.expiry',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ALL_OPS,
    maxLeaseTtlMs: 60_000,
  });
  // Grant with claim_reconcile but WITHOUT outcome_commit.
  await admin.createGrant({
    agentId: limitedSvc.agentId,
    projectId: 'proj_alpha',
    namespace: 'queue.expiry',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ['claim_inspect', 'claim_reconcile'],
    maxLeaseTtlMs: 60_000,
  });

  const worker = clientFor(svc.token);
  const limitedWorker = clientFor(limitedSvc.token);
  const memberRef = {
    projectId: 'proj_alpha',
    instanceId: src1.instanceId,
    defDigest: src1.defDigest,
    digestKind: src1.digestKind,
    path: src1.path,
    acceptedVersion: src1.acceptedVersion,
    valueDigest: src1.valueDigest,
  };

  const first = await worker.acquireClaim({
    projectId: 'proj_alpha',
    namespace: 'queue.expiry',
    resourceKey: 'slot-exp',
    requestId: 'req_exp_1',
    members: [memberRef],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
    leaseTtlMs: 10_000,
  });
  assert.equal(first.claim.generation, 1);

  // Advance clock past lease expiry.
  fixture.advanceMs(15_000);

  // Inspection shows claim transitioned active -> reconciling.
  const inspected = await worker.getClaim({ claimId: first.claim.claimId, projectId: 'proj_alpha' });
  assert.equal(inspected.claim.state, 'reconciling');
  assert.equal(inspected.events.some((e) => e.eventKind === 'expired_to_reconciling'), true);

  // Lock reuse is refused while claim is reconciling.
  await assert.rejects(
    () =>
      worker.acquireClaim({
        projectId: 'proj_alpha',
        namespace: 'queue.expiry',
        resourceKey: 'slot-exp',
        requestId: 'req_exp_blocked',
        members: [memberRef],
        destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
        leaseTtlMs: 10_000,
      }),
    (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'ops_conflict',
  );

  // Reconcile with wrong expectedGeneration fails with 409 ops_conflict.
  await assert.rejects(
    () =>
      worker.reconcileClaim({
        claimId: first.claim.claimId,
        projectId: 'proj_alpha',
        expectedGeneration: 99,
        resolution: 'expired',
      }),
    (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'ops_conflict',
  );

  // reconcile('completed') requires live outcome_commit permission as well as claim_reconcile.
  await assert.rejects(
    () =>
      limitedWorker.reconcileClaim({
        claimId: first.claim.claimId,
        projectId: 'proj_alpha',
        expectedGeneration: 1,
        resolution: 'completed',
        requestId: 'commit_reconcile_1',
        outcomes: [{ ordinal: 0, outcomeType: 'settled', payload: { ok: true } }],
      }),
    (err: unknown) => err instanceof HubError && err.status === 403 && err.code === 'forbidden',
  );

  // Full worker resolves the reconciling claim as 'completed' with outcomes.
  const reconciled = await worker.reconcileClaim({
    claimId: first.claim.claimId,
    projectId: 'proj_alpha',
    expectedGeneration: 1,
    resolution: 'completed',
    requestId: 'commit_reconcile_1',
    outcomes: [{ ordinal: 0, outcomeType: 'settled', payload: { ok: true } }],
  });
  assert.equal(reconciled.claim.state, 'completed');
  assert.equal(reconciled.receipts.length, 1);
  assert.equal(reconciled.replayed, false);

  // Replaying reconcile('completed') with same requestId and payload returns replayed: true.
  const replayedReconcile = await worker.reconcileClaim({
    claimId: first.claim.claimId,
    projectId: 'proj_alpha',
    expectedGeneration: 1,
    resolution: 'completed',
    requestId: 'commit_reconcile_1',
    outcomes: [{ ordinal: 0, outcomeType: 'settled', payload: { ok: true } }],
  });
  assert.equal(replayedReconcile.replayed, true);
  assert.equal(replayedReconcile.receipts[0]?.receiptKey, reconciled.receipts[0]?.receiptKey);

  // After reconciliation, lock can be cleanly re-acquired at incremented generation 2.
  const second = await worker.acquireClaim({
    projectId: 'proj_alpha',
    namespace: 'queue.expiry',
    resourceKey: 'slot-exp',
    requestId: 'req_exp_2',
    members: [memberRef],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
    leaseTtlMs: 10_000,
  });
  assert.equal(second.claim.generation, 2);
  assert.equal(second.claim.state, 'active');
});

test('coordination: outbox receipts support replay-safe ack with matching ackKey and 409 conflict on mismatched ackKey', async () => {
  const { src1, clientFor } = setupBaseFixture();
  const admin = clientFor('tok_human_admin');
  const svc = await admin.createServiceIdentity({ name: 'outbox-worker' });
  await admin.createGrant({
    agentId: svc.agentId,
    projectId: 'proj_alpha',
    namespace: 'queue.outbox',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ALL_OPS,
    maxLeaseTtlMs: 60_000,
  });
  const worker = clientFor(svc.token);

  const acquired = await worker.acquireClaim({
    projectId: 'proj_alpha',
    namespace: 'queue.outbox',
    resourceKey: 'slot-outbox',
    requestId: 'req_outbox_1',
    members: [{
      projectId: 'proj_alpha',
      instanceId: src1.instanceId,
      defDigest: src1.defDigest,
      digestKind: src1.digestKind,
      path: src1.path,
      acceptedVersion: src1.acceptedVersion,
      valueDigest: src1.valueDigest,
    }],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
    leaseTtlMs: 30_000,
  });

  const committed = await worker.commitOutcomes({
    claimId: acquired.claim.claimId,
    projectId: 'proj_alpha',
    expectedGeneration: acquired.claim.generation,
    requestId: 'commit_outbox_1',
    outcomes: [{ ordinal: 0, outcomeType: 'delivered', payload: { batchId: 'b1' } }],
  });
  assert.equal(committed.replayed, false);
  const receiptKey = committed.receipts[0]!.receiptKey;

  // Pending receipt appears in outbox list.
  const pendingList = await worker.listOutbox({
    projectId: 'proj_alpha',
    claimId: acquired.claim.claimId,
    deliveryState: 'pending',
  });
  assert.equal(pendingList.receipts.length, 1);
  assert.equal(pendingList.receipts[0]?.receiptKey, receiptKey);

  // First ack transitions pending -> acked with replayed: false.
  const ack1 = await worker.ackOutboxReceipt({
    receiptKey,
    projectId: 'proj_alpha',
    ackKey: 'ack_key_alpha',
  });
  assert.equal(ack1.receipt.deliveryState, 'acked');
  assert.equal(ack1.receipt.ackKey, 'ack_key_alpha');
  assert.equal(ack1.replayed, false);

  // Repeating ack with identical ackKey returns replayed: true.
  const ack2 = await worker.ackOutboxReceipt({
    receiptKey,
    projectId: 'proj_alpha',
    ackKey: 'ack_key_alpha',
  });
  assert.equal(ack2.receipt.deliveryState, 'acked');
  assert.equal(ack2.replayed, true);

  // Repeating ack with a different ackKey fails closed with 409 ops_conflict.
  await assert.rejects(
    () =>
      worker.ackOutboxReceipt({
        receiptKey,
        projectId: 'proj_alpha',
        ackKey: 'ack_key_different',
      }),
    (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'ops_conflict',
  );
});

test('coordination: supersede atomically advances generation, fences old holder, and replays idempotently', async () => {
  const { src1, src2, clientFor } = setupBaseFixture();
  const admin = clientFor('tok_human_admin');
  const svc = await admin.createServiceIdentity({ name: 'supersede-worker' });
  await admin.createGrant({
    agentId: svc.agentId,
    projectId: 'proj_alpha',
    namespace: 'queue.super',
    sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
    destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
    allowedOps: ALL_OPS,
    maxLeaseTtlMs: 60_000,
  });
  const worker = clientFor(svc.token);

  const c1 = await worker.acquireClaim({
    projectId: 'proj_alpha',
    namespace: 'queue.super',
    resourceKey: 'slot-super',
    requestId: 'req_sup_1',
    members: [{
      projectId: 'proj_alpha',
      instanceId: src1.instanceId,
      defDigest: src1.defDigest,
      digestKind: src1.digestKind,
      path: src1.path,
      acceptedVersion: src1.acceptedVersion,
      valueDigest: src1.valueDigest,
    }],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
    leaseTtlMs: 30_000,
  });

  const supReq = {
    claimId: c1.claim.claimId,
    projectId: 'proj_alpha',
    expectedGeneration: 1,
    requestId: 'req_sup_2',
    members: [
      {
        projectId: 'proj_alpha',
        instanceId: src1.instanceId,
        defDigest: src1.defDigest,
        digestKind: src1.digestKind,
        path: src1.path,
        acceptedVersion: src1.acceptedVersion,
        valueDigest: src1.valueDigest,
      },
      {
        projectId: 'proj_alpha',
        instanceId: src2.instanceId,
        defDigest: src2.defDigest,
        digestKind: src2.digestKind,
        path: src2.path,
        acceptedVersion: src2.acceptedVersion,
        valueDigest: src2.valueDigest,
      },
    ],
    destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' as const },
    leaseTtlMs: 30_000,
    reason: 'batch expanded',
  };

  const sup = await worker.supersedeClaim(supReq);
  assert.equal(sup.replayed, false);
  assert.equal(sup.supersededClaim.state, 'superseded');
  assert.equal(sup.supersededClaim.supersededByClaimId, sup.claim.claimId);
  assert.equal(sup.claim.generation, 2);
  assert.equal(sup.claim.supersedesClaimId, c1.claim.claimId);

  // Stale generation-1 holder can no longer renew.
  await assert.rejects(
    () =>
      worker.renewClaim({
        claimId: c1.claim.claimId,
        projectId: 'proj_alpha',
        expectedGeneration: 1,
      }),
    (err: unknown) => err instanceof HubError && err.status === 409 && err.code === 'ops_conflict',
  );

  // Replaying supersede with same requestId returns replayed: true.
  const supReplay = await worker.supersedeClaim(supReq);
  assert.equal(supReplay.replayed, true);
  assert.equal(supReplay.claim.claimId, sup.claim.claimId);
});

test('editorial publication example collects inline and >64 KiB R2-backed articles into one issue without mutating source runs', async () => {
  const fixture = createCoordinationHubFixture();
  fixture.addPrincipal({
    token: 'tok_editor_admin',
    kind: 'member',
    id: 'usr_editor_chief',
    role: 'admin',
    canManageTokens: true,
  });

  const articleDefDigest = `sha256:${'a'.repeat(64)}`;
  const issueDefDigest = `sha256:${'b'.repeat(64)}`;

  const inlineArticle = fixture.seedSourceArtifact({
    projectId: 'proj_magazine',
    instanceId: 'wf_article_brief_1',
    defName: 'article-review',
    defDigest: articleDefDigest,
    digestKind: 'bundle',
    path: 'approved_manuscript',
    acceptedVersion: 2,
    value: {
      slug: 'editors-note',
      author: 'A. Writer',
      body: 'Welcome to the Autumn Issue.',
    },
  });

  // >64 KiB feature manuscript backed by R2 metadata on the Hub.
  const largeFeatureBody = 'Long-form investigative reporting paragraph. '.repeat(2_000);
  const r2FeatureArticle = fixture.seedSourceArtifact({
    projectId: 'proj_magazine',
    instanceId: 'wf_article_feature_2',
    defName: 'article-review',
    defDigest: articleDefDigest,
    digestKind: 'bundle',
    path: 'approved_manuscript',
    acceptedVersion: 4,
    value: {
      slug: 'deep-sea-cables',
      author: 'B. Reporter',
      body: largeFeatureBody,
    },
  });
  assert.equal(inlineArticle.r2Key, null);
  assert.ok(r2FeatureArticle.r2Key !== null);
  assert.ok(r2FeatureArticle.r2Hash !== null);
  assert.ok((r2FeatureArticle.r2Size ?? 0) > 65_536);

  // Snapshot source artifact bytes before publication to prove byte-for-byte immutability.
  const inlineBytesBefore = fixture.getSourceArtifactBytes('proj_magazine', inlineArticle.instanceId, inlineArticle.path);
  const featureBytesBefore = fixture.getSourceArtifactBytes('proj_magazine', r2FeatureArticle.instanceId, r2FeatureArticle.path);

  fixture.seedDestDef({
    defDigest: issueDefDigest,
    digestKind: 'bundle',
    workflowName: 'publish-magazine-issue',
  });

  const admin = createHubCoordinationClient({
    origin: ORIGIN,
    getToken: async () => 'tok_editor_admin',
    fetchImpl: fixture.fetch,
  });

  const publisherIdentity = await admin.createServiceIdentity({ name: 'editorial-issue-assembler' });
  await admin.createGrant({
    agentId: publisherIdentity.agentId,
    projectId: 'proj_magazine',
    namespace: 'editorial.issues',
    sourceAllowlist: [{ defDigest: articleDefDigest, digestKind: 'bundle', paths: ['approved_manuscript'] }],
    destDigests: [{ defDigest: issueDefDigest, digestKind: 'bundle' }],
    allowedOps: ['claim_acquire', 'claim_inspect', 'claim_renew', 'outcome_commit', 'outbox_read', 'outbox_ack'],
    maxLeaseTtlMs: 120_000,
  });

  const publisherClient = createHubCoordinationClient({
    origin: ORIGIN,
    getToken: async () => publisherIdentity.token,
    fetchImpl: fixture.fetch,
  });

  const result = await publishEditorialIssue({
    client: publisherClient,
    projectId: 'proj_magazine',
    namespace: 'editorial.issues',
    issueSlug: 'issue-2026-autumn',
    issueTitle: 'Autumn 2026 Issue',
    requestId: 'req_issue_2026_autumn',
    commitRequestId: 'commit_issue_2026_autumn',
    ackKeyPrefix: 'ack_issue_2026_autumn',
    articles: [
      {
        articleSlug: 'editors-note',
        section: 'front-matter',
        member: {
          projectId: 'proj_magazine',
          instanceId: inlineArticle.instanceId,
          defDigest: inlineArticle.defDigest,
          digestKind: inlineArticle.digestKind,
          path: inlineArticle.path,
          acceptedVersion: inlineArticle.acceptedVersion,
          valueDigest: inlineArticle.valueDigest,
        },
      },
      {
        articleSlug: 'deep-sea-cables',
        section: 'features',
        member: {
          projectId: 'proj_magazine',
          instanceId: r2FeatureArticle.instanceId,
          defDigest: r2FeatureArticle.defDigest,
          digestKind: r2FeatureArticle.digestKind,
          path: r2FeatureArticle.path,
          acceptedVersion: r2FeatureArticle.acceptedVersion,
          valueDigest: r2FeatureArticle.valueDigest,
        },
      },
    ],
    destination: {
      defDigest: issueDefDigest,
      digestKind: 'bundle',
      workflowName: 'publish-magazine-issue',
    },
    leaseTtlMs: 60_000,
    renewLeaseTtlMs: 90_000,
    onMidAssembly: () => {
      fixture.advanceMs(25_000);
    },
  });

  // Verify inline vs >64 KiB R2-backed member metadata.
  assert.equal(result.members.length, 2);
  assert.equal(result.members[0]?.r2Key, null);
  assert.equal(result.members[0]?.r2Hash, null);
  assert.equal(result.members[0]?.r2Size, null);
  assert.equal(result.members[1]?.r2Key, r2FeatureArticle.r2Key);
  assert.equal(result.members[1]?.r2Hash, r2FeatureArticle.r2Hash);
  assert.equal(result.members[1]?.r2Size, r2FeatureArticle.r2Size);
  assert.ok((result.members[1]?.r2Size ?? 0) > 65_536);

  // Verify lease renewal and external effects marker.
  assert.equal(result.renewEvents.some((e) => e.eventKind === 'renewed'), true);
  assert.equal(result.renewEvents.some((e) => e.eventKind === 'effects_marked'), true);

  // Verify outcomes committed and outbox receipts acknowledged.
  assert.equal(result.claim.state, 'completed');
  assert.equal(result.commit.receipts.length, 2);
  assert.equal(result.listedReceipts.length, 2);
  assert.equal(result.acks.length, 2);
  for (const ack of result.acks) {
    assert.equal(ack.receipt.deliveryState, 'acked');
    assert.equal(ack.replayed, false);
    assert.equal(ack.receipt.outcomeType, 'article.published');
  }

  // Re-acknowledging each receipt with its caller-owned ackKey is replay-safe.
  for (const ack of result.acks) {
    const replay = await publisherClient.ackOutboxReceipt({
      receiptKey: ack.receipt.receiptKey,
      projectId: 'proj_magazine',
      ackKey: ack.receipt.ackKey!,
    });
    assert.equal(replay.replayed, true);
  }

  // Prove byte-for-byte immutability of both source article runs/artifacts.
  const inlineBytesAfter = fixture.getSourceArtifactBytes('proj_magazine', inlineArticle.instanceId, inlineArticle.path);
  const featureBytesAfter = fixture.getSourceArtifactBytes('proj_magazine', r2FeatureArticle.instanceId, r2FeatureArticle.path);
  assert.equal(Buffer.compare(inlineBytesAfter, inlineBytesBefore), 0);
  assert.equal(Buffer.compare(featureBytesAfter, featureBytesBefore), 0);
});
