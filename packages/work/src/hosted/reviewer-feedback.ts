import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { valueDigestHex } from '../../../../src/crypto/canonical.ts';
import { validateProducer } from '../../../../src/crypto/chain.ts';
import { decodeBase64Strict, DSSE_SSH_NAMESPACE } from '../../../../src/crypto/dsse.ts';
import { PrincipalKeyManager } from '../../../../src/crypto/keys.ts';
import { loadGrants, loadRevocations, resolveOrgRoot } from '../../../../src/crypto/org-root.ts';
import { createSshSigner } from '../../../../src/crypto/ssh.ts';
import { verifyPriorSubmissionDigest } from '../../../../src/crypto/verify-consumed.ts';
import type { OrderPacket, RejectResponse, SingleRejectRequest } from '../hub/types.ts';
import { assertLegacyReviewerAssignment, assertReviewerHistoryHead, assertReviewerPendingJudgment, reviewerWitnessPublicKey,
  type ReviewerHistoryCorrection } from './reviewer-history-witness.ts';

const MAX_RESPONSE = 512 * 1024;
const hex = /^[a-f0-9]{64}$/;
const keyPrefix = Buffer.from('0000000b7373682d6564323535313900000020', 'hex');
const publicKey = (raw: string) => `ssh-ed25519 ${Buffer.concat([keyPrefix, Buffer.from(raw, 'hex')]).toString('base64')}`;
const fingerprint = (raw: string) => `SHA256:${createHash('sha256').update(keyPrefix).update(Buffer.from(raw, 'hex')).digest('base64').replace(/=+$/, '')}`;

function record(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid reviewer feedback response');
  return raw as Record<string, unknown>;
}

function json(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.length > 32_768) throw new Error('Invalid reviewer feedback document');
  return record(JSON.parse(raw));
}

function signature(raw: unknown): Buffer {
  if (typeof raw !== 'string' || raw.length > 1368) throw new Error('Invalid reviewer feedback signature');
  const bytes = Buffer.from(raw, 'base64');
  if (!bytes.length || bytes.toString('base64') !== raw) throw new Error('Invalid reviewer feedback signature');
  return bytes;
}

async function verify(publicKeyLine: string, message: string, proof: unknown): Promise<boolean> {
  const signer = createSshSigner({ namespace: DSSE_SSH_NAMESPACE,
    verify: { principal: 'reviewer', allowedSignersText: `reviewer ${publicKeyLine}\n` } });
  try { return (await signer.verify(Buffer.from(message), signature(proof))) !== null; }
  finally { signer.dispose?.(); }
}

function localTrust(env: Record<string, string | undefined>) {
  const root = resolveOrgRoot(env);
  if (root.kind !== 'present') throw new Error('Reviewer organization root is unavailable');
  const rootKey = root.publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
  const grants = loadGrants(env);
  const revocations = loadRevocations(env);
  const hash = valueDigestHex([...grants, ...revocations].map(envelope =>
    createHash('sha256').update(envelope).digest('hex')).sort());
  return { rootKey, grants, revocations, hash };
}

async function verifiedCheckpoint(value: unknown, workflow: string, env: Record<string, string | undefined>) {
  const checkpoint = record(value);
  const policy = json(checkpoint.statement);
  const trust = localTrust(env);
  if (policy.type !== 'owenloop.reviewer-roster-checkpoint.v1' || policy.workflow !== workflow ||
      typeof policy.org !== 'string' || typeof policy.pool !== 'string' || !Number.isSafeInteger(policy.sequence) ||
      policy.rootPublicKey !== trust.rootKey || policy.rosterSha256 !== trust.hash ||
      policy.witnessPublicKey === trust.rootKey || policy.witnessPublicKey !== reviewerWitnessPublicKey(env) ||
      checkpoint.digest !== valueDigestHex(checkpoint.statement) ||
      !await verify(trust.rootKey, checkpoint.statement as string, checkpoint.signature)) {
    throw new Error('Reviewer checkpoint does not match the locally trusted roster');
  }
  const at = Date.now();
  const revocationCutoff = trust.revocations.reduce((cutoff, envelope) => {
    const decoded = record(JSON.parse(Buffer.from(envelope).toString('utf8')));
    if (typeof decoded.payload !== 'string') throw new Error('Invalid local roster revocation');
    const payload = record(JSON.parse(decodeBase64Strict(decoded.payload).toString('utf8')));
    return typeof payload.effectiveFrom === 'number' && payload.effectiveFrom > at
      ? Math.min(cutoff, payload.effectiveFrom) : cutoff;
  }, Infinity);
  return {
    ...trust, org: policy.org, pool: policy.pool, checkpoint: checkpoint.digest, at,
    assertCurrent() {
      const latest = localTrust(env);
      if (latest.hash !== trust.hash || latest.rootKey !== trust.rootKey || Date.now() < at || Date.now() >= revocationCutoff) {
	throw new Error('Reviewer roster changed during verification');
      }
    },
  };
}

export interface VerifiedReviewerCorrection {
  path: string;
  rejectedVersion: number;
  reviewer: string;
  reason: string;
}

export interface NativeReviewerFeedback {
  read(order: OrderPacket, signal?: AbortSignal): Promise<VerifiedReviewerCorrection[]>;
  reject(request: SingleRejectRequest, order: OrderPacket, signal?: AbortSignal): Promise<RejectResponse | undefined>;
  close(): Promise<void>;
}

interface ReviewerFeedbackOptions {
  origin: string;
  workflow: string;
  run: string;
  getToken: () => Promise<string>;
  env: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

/** Worker-private client. Only the exact new native claim can receive a proof,
 * and only a verified correction is projected into the model's dynamic order. */
export function createNativeReviewerFeedback(opts: ReviewerFeedbackOptions): NativeReviewerFeedback {
  const origin = new URL(opts.origin);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Signed reviewer feedback requires an HTTPS hub origin');
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  let session: Promise<{ workflow: string; credential?: string }> | undefined;

  class TransportRefusal extends Error {
    readonly status: number;
    constructor(status: number) {
      super(`Reviewer feedback request refused (${status})`);
      this.status = status;
    }
  }

  async function post(path: string, data: unknown, signal?: AbortSignal, credential?: string): Promise<Record<string, unknown>> {
    const abort = AbortSignal.timeout(10_000);
    const actualSignal = signal === undefined ? abort : AbortSignal.any([signal, abort]);
    actualSignal.throwIfAborted();
    const authorization = `Bearer ${await opts.getToken()}`;
    const endpoint = path === '/close' ? '/api/routing_session_close' : `/api/reviewer_feedback/v1${path}`;
    const response = await fetchImpl(new URL(endpoint, origin), {
      method: 'POST', redirect: 'error', signal: actualSignal,
      headers: { authorization, 'content-type': 'application/json',
	...(credential ? { 'X-Owenloop-Routing-Session': credential } : {}) },
      body: JSON.stringify(data),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new TransportRefusal(response.status);
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for (;;) {
	const chunk = await reader.read();
	if (chunk.done) break;
	length += chunk.value.length;
	if (length > MAX_RESPONSE) throw new Error('Reviewer feedback response exceeds bounds');
	chunks.push(Buffer.from(chunk.value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  }

  function open(signal?: AbortSignal) {
    session ??= post('/session', { workflow: opts.workflow, run: opts.run }, signal).then(response => {
      if (typeof response.workflow !== 'string' || !/^wf_[a-f0-9]{24}$/.test(response.workflow)) {
	throw new Error('Invalid reviewer feedback workflow');
      }
      if (response.state === 'legacy') return { workflow: response.workflow };
      if (typeof response.credential !== 'string' || !/^rs1\.rs_[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(response.credential)) {
	throw new Error('Invalid reviewer feedback session');
      }
      return { workflow: response.workflow, credential: response.credential };
    }).catch(error => { session = undefined; throw error; });
    return session;
  }

  function assignment(workflow: string, order: OrderPacket) {
    return { workflow, frame: order.workflow, run: order.run, step: order.step, definitionDigest: order.defDigest };
  }

  return {
    async read(order, signal) {
      if (order.run !== opts.run || order.worker === 'command' || order.judge) return [];
      const current = await open(signal);
      const subject = assignment(current.workflow, order);
      const owed = order.owes.map(item => ({ path: item.path, version: item.version ?? null }))
        .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
      if (!current.credential) {
	await assertReviewerHistoryHead(opts.env, { ...subject, orderDigest: null, policy: 'legacy', owed, corrections: [] }, signal);
	return [];
      }
      const response = await post('', { workflow: current.workflow, run: opts.run }, signal, current.credential);
      if (response.protocol !== 'reviewer-feedback-v1' || response.workflow !== current.workflow ||
          response.frame !== order.workflow || response.run !== order.run || response.definitionDigest !== order.defDigest ||
          typeof response.orderDigest !== 'string' || !hex.test(response.orderDigest) ||
          !Array.isArray(response.corrections) || response.corrections.length > order.owes.length) {
	throw new Error('Reviewer feedback claim mismatch');
      }
      const corrections: VerifiedReviewerCorrection[] = [];
      const head: ReviewerHistoryCorrection[] = [];
      const policy = response.corrections.length ? await verifiedCheckpoint(response.checkpoint, current.workflow, opts.env) : undefined;
      const seen = new Set<string>();
      for (const value of response.corrections) {
	if (!policy) throw new Error('Reviewer checkpoint is unavailable');
	const correction = record(value);
	const proposal = json(correction.proposal);
	const assignment = json(proposal.assignment);
	const statement = json(assignment.statement);
	const binding = json(statement.binding);
	const prior = record(correction.prior);
	const path = correction.path;
	const version = correction.version;
	if (typeof path !== 'string' || seen.has(path) || typeof version !== 'number' ||
	    !order.owes.some(output => output.path === path && output.version === version) ||
	    proposal.type !== 'owenloop.reviewer-judgment.draft.v1' || proposal.org !== policy.org ||
	    proposal.workflow !== current.workflow || proposal.frame !== order.workflow || proposal.path !== path ||
	    proposal.version !== version - 1 || proposal.action !== 'reject' || proposal.kind !== 'judgment' ||
	    (proposal.requested !== null && typeof proposal.requested !== 'string') ||
	    typeof proposal.text !== 'string' || !proposal.text.trim() ||
	    typeof proposal.step !== 'string' || typeof proposal.run !== 'string' || proposal.run === order.run ||
	    proposal.principalKind !== 'agent' || typeof proposal.principal !== 'string' ||
	    statement.checkpoint !== policy.checkpoint || typeof statement.session !== 'string' || typeof statement.shift !== 'string' ||
	    binding.type !== 'owenloop.reviewer-assignment.draft.v1' ||
	    binding.org !== policy.org || binding.workflow !== current.workflow || binding.frame !== order.workflow ||
	    binding.step !== proposal.step || binding.run !== proposal.run || binding.path !== path ||
	    binding.definitionDigest !== order.defDigest || typeof binding.orderDigest !== 'string' || !hex.test(binding.orderDigest) ||
	    !Number.isSafeInteger(binding.admissionEpoch) || typeof proposal.ordinal !== 'number' || !Number.isSafeInteger(proposal.ordinal) ||
	    proposal.ordinal < 1 || proposal.ordinal !== correction.ordinal ||
	    proposal.historyDigest !== correction.historyDigest || typeof proposal.historyDigest !== 'string' || !hex.test(proposal.historyDigest) ||
	    typeof proposal.previousValueDigest !== 'string' || !hex.test(proposal.previousValueDigest) ||
	    proposal.previousValueDigest !== correction.previousValueDigest || prior.version !== proposal.version ||
	    typeof prior.run !== 'string' || !/^run_[a-f0-9]{24}$/.test(prior.run) || prior.run === order.run || prior.run === proposal.run ||
	    typeof prior.proof !== 'string' || prior.proof.length > 65_536 ||
	    binding.version !== proposal.version || binding.principal !== proposal.principal ||
	    binding.root !== policy.rootKey || binding.pool !== policy.pool || binding.signatureFormat !== 'sshsig' ||
	    typeof binding.key !== 'string' || !hex.test(binding.key)) throw new Error('Reviewer correction does not match the held retry');
	const key = publicKey(binding.key);
	const { rootKey, grants, revocations, at } = policy;
	const source = await verifyPriorSubmissionDigest({ path, digest: proposal.previousValueDigest, proof: prior.proof,
	  expectedWorkflow: order.workflow, expectedVersion: version - 1, run: prior.run, step: order.step, defDigest: order.defDigest,
	  orgRootPublicKey: rootKey, grants, revocations, at, demand: {} });
	const verdict = await validateProducer({ targetKeyId: fingerprint(binding.key), orgRootPublicKey: rootKey,
	  grants, revocations, at, demand: { pool: policy.pool } });
	if (verdict.kind !== 'verified' || verdict.depth < 1 || verdict.principal.kind !== 'agent' ||
	    verdict.principal.id !== proposal.principal ||
	    source.kind !== 'verified' ||
	    !await verify(key, assignment.statement as string, assignment.possession) ||
	    !await verify(key, correction.proposal as string, correction.signature)) {
	  throw new Error('Reviewer correction signatures refused');
	}
	head.push({ path, rejectedVersion: version - 1,
	  priorValueDigest: proposal.previousValueDigest, priorProofDigest: valueDigestHex(prior.proof),
	  producerRun: prior.run, reviewerOrderDigest: binding.orderDigest,
	  proposalDigest: valueDigestHex(correction.proposal), historyDigest: proposal.historyDigest,
	  ordinal: proposal.ordinal, checkpointDigest: String(policy.checkpoint),
	});
	seen.add(path);
	corrections.push({ path, rejectedVersion: version - 1, reviewer: proposal.step, reason: proposal.text });
      }
      const confirmed = await post('', { workflow: current.workflow, run: opts.run }, signal, current.credential);
      if (valueDigestHex(confirmed) !== valueDigestHex(response)) throw new Error('Reviewer feedback changed during verification');
      head.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
      await assertReviewerHistoryHead(opts.env, { ...subject, orderDigest: response.orderDigest, policy: 'signed', owed, corrections: head }, signal);
      policy?.assertCurrent();
      signal?.throwIfAborted();
      return corrections;
    },

    async reject(request, order, signal) {
      const { path, text, requested } = request;
      const version = order.consumedFingerprint?.[path];
      if (request.run !== opts.run || order.run !== opts.run ||
          !Object.hasOwn(order.consumes, path) || typeof version !== 'number' || !Number.isSafeInteger(version)) {
	throw new Error('Signed rejection requires a verified consumed artifact');
      }
      const current = await open(signal);
      if (!current.credential) {
	await assertLegacyReviewerAssignment(opts.env, assignment(current.workflow, order), signal);
	return undefined;
      }
      const credential = current.credential;
      const proofMap = order.consumesProof;
      if (typeof proofMap !== 'string' || proofMap.length > MAX_RESPONSE) {
	throw new Error('Signed rejection requires the original producer proof');
      }
      const consumedProof = record(JSON.parse(proofMap))[path];
      if (typeof consumedProof !== 'string' || consumedProof.length > 65_536) {
	throw new Error('Signed rejection requires a bounded original producer proof');
      }
      const keys = new PrincipalKeyManager({ env: opts.env });
      const ref = keys.resolveRef(origin.origin, 'agent');
      if (!ref) throw new Error('Enrolled agent signing key is unavailable');
      const inspected = await keys.inspect(ref);
      const blob = Buffer.from(inspected.publicKey?.openSshPublicKey.split(/\s+/)[1] ?? '', 'base64');
      if (blob.length !== keyPrefix.length + 32 || !blob.subarray(0, keyPrefix.length).equals(keyPrefix)) {
	throw new Error('Enrolled agent key is not Ed25519');
      }
      const publicKeyHex = blob.subarray(keyPrefix.length).toString('hex');
      const target = { workflow: current.workflow, run: opts.run, path, publicKeyHex, signatureFormat: 'sshsig' };
      const challenge = await post('/write', { ...target, phase: 'challenge' }, signal, credential);
      const statement = json(challenge.statement);
      const binding = json(statement.binding);
      const policy = await verifiedCheckpoint(challenge.checkpoint, current.workflow, opts.env);
      if (binding.type !== 'owenloop.reviewer-assignment.draft.v1' || binding.workflow !== current.workflow ||
	  binding.frame !== order.workflow || binding.run !== order.run || binding.step !== order.step ||
	  binding.version !== version || binding.path !== path || binding.key !== publicKeyHex || binding.definitionDigest !== order.defDigest ||
	  binding.principal !== ref.id || binding.signatureFormat !== 'sshsig' || binding.root !== policy.rootKey ||
          binding.pool !== policy.pool || binding.org !== policy.org || statement.checkpoint !== policy.checkpoint ||
          typeof binding.orderDigest !== 'string' || !hex.test(binding.orderDigest) || !Number.isSafeInteger(binding.admissionEpoch) ||
          typeof statement.session !== 'string' || typeof statement.shift !== 'string') {
	throw new Error('Reviewer signing challenge does not match the held order');
      }
      return keys.withSigningKey(ref, async keyPath => {
	const signer = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: keyPath, ...(signal ? { signal } : {}) });
	const sign = async (text: string) => (await signer.sign(Buffer.from(text))).sig.toString('base64');
	const body = { ...target, statement: challenge.statement, possession: await sign(challenge.statement as string),
	  reason: text, ...(requested === undefined ? {} : { requested }) };
	const response = await post('/write', { ...body, phase: 'prepare' }, signal, credential);
	const proposal = json(response.proposal);
	const assignment = json(proposal.assignment);
	if (proposal.type !== 'owenloop.reviewer-judgment.draft.v1' || proposal.org !== binding.org ||
	    proposal.workflow !== current.workflow || proposal.frame !== order.workflow || proposal.run !== order.run ||
	    proposal.step !== order.step || proposal.path !== path || proposal.version !== version ||
	    proposal.action !== 'reject' || proposal.kind !== 'judgment' || proposal.requested !== (requested ?? null) ||
	    proposal.principalKind !== 'agent' || proposal.principal !== ref.id || proposal.text !== text ||
	    proposal.previousValueDigest !== valueDigestHex(order.consumes[path]) ||
	    typeof proposal.ordinal !== 'number' || !Number.isSafeInteger(proposal.ordinal) || proposal.ordinal < 1 ||
	    typeof proposal.historyDigest !== 'string' || !hex.test(proposal.historyDigest) ||
	    assignment.statement !== body.statement || assignment.possession !== body.possession) {
	  throw new Error('Signed rejection proposal does not match the reviewed input');
	}
	const intent = await assertReviewerPendingJudgment(opts.env, {
	  org: policy.org, workflow: current.workflow, frame: order.workflow, reviewerRun: order.run,
	  reviewerOrderDigest: binding.orderDigest as string, path, version,
	  priorValueDigest: proposal.previousValueDigest as string, priorProofDigest: valueDigestHex(consumedProof),
	  proposalDigest: valueDigestHex(response.proposal),
	  historyDigest: proposal.historyDigest, ordinal: proposal.ordinal, checkpointDigest: String(policy.checkpoint),
	}, signal);
	policy.assertCurrent();
	const rejection = { ...body, phase: 'reject', proposal: response.proposal, intent,
	  signature: await sign(response.proposal as string) };
	const retrySignal = signal ?? AbortSignal.timeout(30_000);
	let backoff = 250;
	let accepted;
	for (;;) {
	  try {
	    accepted = await post('/write', rejection, retrySignal, credential);
	    break;
	  } catch (error) {
	    retrySignal.throwIfAborted();
	    if (error instanceof TransportRefusal && error.status !== 408 && error.status !== 429 && error.status < 500) throw error;
	    // The Service matches the identical signed bytes after closing the
	    // reviewer run. Reuse this proposal and signature on an ambiguous reply.
	    await delay(backoff, undefined, { signal: retrySignal });
	    backoff = Math.min(backoff * 2, 20_000);
	  }
	}
	if (accepted.ok !== true || accepted.closed !== true || accepted.outcome !== 'rejected') {
	  throw new Error('Signed rejection was not recorded');
	}
	return { text: 'Signed correction recorded.', ok: true, closed: true };
      }, signal);
    },
    async close() {
      const existing = session;
      session = undefined;
      if (!existing) return;
      const current = await existing;
      if (current.credential) await post('/close', {}, AbortSignal.timeout(2000), current.credential);
    },
  };
}
