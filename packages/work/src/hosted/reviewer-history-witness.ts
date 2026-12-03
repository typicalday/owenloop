import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { isAbsolute } from 'node:path';

import { DSSE_SSH_NAMESPACE, decodeBase64Strict } from '../../../../src/crypto/dsse.ts';
import { createSshSigner } from '../../../../src/crypto/ssh.ts';

export interface ReviewerHistoryHead {
  workflow: string;
  frame: string;
  run: string;
  step: string;
  definitionDigest: string;
  orderDigest: string | null;
  policy: 'signed' | 'legacy';
  owed: { path: string; version: number | null }[];
  corrections: ReviewerHistoryCorrection[];
}

export interface ReviewerHistoryCorrection {
  path: string;
  rejectedVersion: number;
  priorValueDigest: string;
  priorProofDigest: string;
  producerRun: string;
  reviewerOrderDigest: string;
  proposalDigest: string;
  historyDigest: string;
  ordinal: number;
  checkpointDigest: string;
}

export type ReviewerPendingJudgment = Omit<ReviewerHistoryCorrection, 'rejectedVersion' | 'producerRun'>
  & { org: string; workflow: string; frame: string; reviewerRun: string; version: number };

/** The Unix-socket authority runs outside the worker and Hub trust domains.
 * It signs only a challenged head from its own accepted-history ledger. */
export function assertReviewerHistoryHead(env: Record<string, string | undefined>, head: ReviewerHistoryHead, signal?: AbortSignal) {
  return assertWitness(env, '/v1/current', 'owenloop.reviewer-feedback-head.v1', head, signal);
}

export function assertReviewerPendingJudgment(env: Record<string, string | undefined>, pending: ReviewerPendingJudgment, signal?: AbortSignal) {
  return assertWitness(env, '/v1/prepare', 'owenloop.reviewer-feedback-intent.v1', { ...pending, commitWhile: 'same-held-assignment' }, signal);
}

export function assertLegacyReviewerAssignment(env: Record<string, string | undefined>,
  assignment: Pick<ReviewerHistoryHead, 'workflow' | 'frame' | 'run' | 'step' | 'definitionDigest'>, signal?: AbortSignal) {
  return assertWitness(env, '/v1/legacy', 'owenloop.reviewer-feedback-legacy.v1', assignment, signal);
}

export function reviewerWitnessPublicKey(env: Record<string, string | undefined>): string {
  const keyPath = env['OWENLOOP_REVIEWER_WITNESS_KEY'];
  if (!keyPath || !isAbsolute(keyPath) || !lstatSync(keyPath).isFile()) {
    throw new Error('Independent reviewer history witness public key is unavailable');
  }
  return readFileSync(keyPath, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
}

async function assertWitness(env: Record<string, string | undefined>, path: string, type: string,
  fields: ReviewerHistoryHead | (ReviewerPendingJudgment & { commitWhile: 'same-held-assignment' }) |
    Pick<ReviewerHistoryHead, 'workflow' | 'frame' | 'run' | 'step' | 'definitionDigest'>, signal?: AbortSignal) {
  const socketPath = env['OWENLOOP_REVIEWER_WITNESS_SOCKET'];
  if (!socketPath || !isAbsolute(socketPath) || !lstatSync(socketPath).isSocket()) {
    throw new Error('Independent reviewer history witness is unavailable');
  }
  const publicKey = reviewerWitnessPublicKey(env);
  const statement = JSON.stringify({ type, nonce: randomBytes(32).toString('hex'), challengeExpiresAt: Date.now() + 5_000, ...fields });
  const abort = AbortSignal.timeout(3000);
  const response = await new Promise<string>((resolve, reject) => {
    const req = request({ socketPath, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(statement) },
      signal: signal ? AbortSignal.any([signal, abort]) : abort }, res => {
      if (res.statusCode !== 200) {
	res.resume();
	reject(new Error('Reviewer history witness refused the current head'));
	return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
	bytes += chunk.length;
	if (bytes > 8192) req.destroy(new Error('Reviewer history proof exceeds bounds'));
	else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.end(statement);
  });
  const proof = JSON.parse(response);
  if (proof.statement !== statement || typeof proof.signature !== 'string') throw new Error('Reviewer history proof does not bind this retry');
  const signer = createSshSigner({ namespace: DSSE_SSH_NAMESPACE,
    verify: { principal: 'reviewer-history-witness', allowedSignersText: `reviewer-history-witness ${publicKey}\n` } });
  try {
    if (!await signer.verify(Buffer.from(statement), decodeBase64Strict(proof.signature))) throw new Error('Reviewer history witness signature refused');
    abort.throwIfAborted();
    signal?.throwIfAborted();
    return { statement, signature: proof.signature as string };
  } finally {
    signer.dispose?.();
  }
}
