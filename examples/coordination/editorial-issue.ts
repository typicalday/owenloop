/**
 * Non-engineering editorial publication example using only `HubCoordinationClient`
 * and domain-agnostic coordination wire types.
 *
 * Collects independently approved source articles (including >64 KiB R2-backed
 * feature manuscripts referenced by canonical `sha256:` `valueDigest`) into a
 * single published issue without modifying any source article workflow.
 */

import type { HubCoordinationClient } from '../../packages/work/src/hub/coordination.ts';
import type {
  OpsCoordAckOutboxReceiptResponse,
  OpsCoordAcquireClaimResponse,
  OpsCoordClaimEventRow,
  OpsCoordClaimMemberRow,
  OpsCoordClaimRow,
  OpsCoordCommitOutcomesResponse,
  OpsCoordDigestKind,
  OpsCoordMemberRefInput,
  OpsCoordOutboxRow,
} from '../../packages/work/src/hub/coordination-types.ts';

export interface ApprovedArticleInput {
  articleSlug: string;
  section: string;
  member: OpsCoordMemberRefInput;
}

export interface PublishEditorialIssueInput {
  client: HubCoordinationClient;
  projectId: string;
  namespace: string;
  issueSlug: string;
  issueTitle: string;
  requestId: string;
  commitRequestId: string;
  ackKeyPrefix: string;
  articles: readonly ApprovedArticleInput[];
  destination: {
    defDigest: string;
    digestKind: OpsCoordDigestKind;
    workflowName?: string;
  };
  leaseTtlMs?: number;
  renewLeaseTtlMs?: number;
  /** Optional callback invoked between claim acquisition and mid-assembly lease renewal. */
  onMidAssembly?: () => Promise<void> | void;
}

export interface PublishEditorialIssueResult {
  acquire: OpsCoordAcquireClaimResponse;
  claim: OpsCoordClaimRow;
  members: OpsCoordClaimMemberRow[];
  renewEvents: OpsCoordClaimEventRow[];
  commit: OpsCoordCommitOutcomesResponse;
  listedReceipts: OpsCoordOutboxRow[];
  acks: OpsCoordAckOutboxReceiptResponse[];
}

/**
 * Coordinates assembly and publication of one magazine issue from multiple
 * independently approved source articles:
 * 1. Acquire exclusive claim over `(namespace, issueSlug)` with caller `requestId`.
 * 2. Renew lease mid-assembly and mark `externalEffectsPossible: true` before publishing.
 * 3. Commit one publication outcome per article ordinal with caller `commitRequestId`.
 * 4. Read pending outbox receipts and acknowledge each with a caller-owned `ackKey`.
 */
export async function publishEditorialIssue(
  input: PublishEditorialIssueInput,
): Promise<PublishEditorialIssueResult> {
  if (input.articles.length === 0) {
    throw new Error('publishEditorialIssue requires at least one approved article');
  }

  const acquire = await input.client.acquireClaim({
    projectId: input.projectId,
    namespace: input.namespace,
    resourceKey: input.issueSlug,
    requestId: input.requestId,
    members: input.articles.map((article) => article.member),
    destination: {
      defDigest: input.destination.defDigest,
      digestKind: input.destination.digestKind,
      ...(input.destination.workflowName === undefined
        ? {}
        : { workflowName: input.destination.workflowName }),
      title: input.issueTitle,
      inputs: {
        issueManifest: {
          issueSlug: input.issueSlug,
          issueTitle: input.issueTitle,
          articleSlugs: input.articles.map((a) => a.articleSlug),
        },
      },
    },
    ...(input.leaseTtlMs === undefined ? {} : { leaseTtlMs: input.leaseTtlMs }),
    externalEffectsPossible: false,
  });

  if (input.onMidAssembly !== undefined) {
    await input.onMidAssembly();
  }

  const renewed = await input.client.renewClaim({
    claimId: acquire.claim.claimId,
    projectId: input.projectId,
    expectedGeneration: acquire.claim.generation,
    ...(input.renewLeaseTtlMs === undefined ? {} : { leaseTtlMs: input.renewLeaseTtlMs }),
    externalEffectsPossible: true,
  });

  const commit = await input.client.commitOutcomes({
    claimId: acquire.claim.claimId,
    projectId: input.projectId,
    expectedGeneration: renewed.claim.generation,
    requestId: input.commitRequestId,
    outcomes: input.articles.map((article, ordinal) => ({
      ordinal,
      outcomeType: 'article.published',
      payload: {
        issueSlug: input.issueSlug,
        issueTitle: input.issueTitle,
        articleSlug: article.articleSlug,
        section: article.section,
        ordinal,
      },
    })),
  });

  const outbox = await input.client.listOutbox({
    projectId: input.projectId,
    claimId: acquire.claim.claimId,
    deliveryState: 'pending',
  });

  const acks: OpsCoordAckOutboxReceiptResponse[] = [];
  for (const receipt of outbox.receipts) {
    const ack = await input.client.ackOutboxReceipt({
      receiptKey: receipt.receiptKey,
      projectId: input.projectId,
      ackKey: `${input.ackKeyPrefix}:${receipt.ordinal}`,
    });
    acks.push(ack);
  }

  return {
    acquire,
    claim: commit.claim,
    members: acquire.members,
    renewEvents: renewed.events,
    commit,
    listedReceipts: outbox.receipts,
    acks,
  };
}
