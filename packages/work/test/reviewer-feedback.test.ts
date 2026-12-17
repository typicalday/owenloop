import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { valueDigestHex } from '../../../src/crypto/canonical.ts';
import { DSSE_SSH_NAMESPACE, dsseSignEnrollmentGrant } from '../../../src/crypto/dsse.ts';
import { PrincipalKeyManager, publicKeyDescriptor } from '../../../src/crypto/keys.ts';
import { grantsDir, orgRootPublicKeyPath } from '../../../src/crypto/org-root.ts';
import { createSshSigner } from '../../../src/crypto/ssh.ts';
import { buildSubmissionRecord, signSubmission } from '../../../src/crypto/submission.ts';
import { createNativeReviewerFeedback } from '../src/hosted/reviewer-feedback.ts';
import type { OrderPacket } from '../src/hub/types.ts';

test('native feedback verifies a signed correction and retries the identical rejection after a lost response', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-signed-feedback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketBase = process.env['OWENLOOP_COMMAND_SANDBOX'] === '1' ? tmpdir() : '/tmp';
  const socketDir = mkdtempSync(join(socketBase, 'owl-witness-'));
  t.after(() => rmSync(socketDir, { recursive: true, force: true }));
  const socketPath = join(socketDir, 'history.sock');
  const witnessKeyPath = join(dir, 'witness');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', witnessKeyPath]);
  const witnessSigner = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: witnessKeyPath });
  const env = { HOME: dir, OWENLOOP_NO_KEYCHAIN: '1', PATH: process.env.PATH,
    OWENLOOP_REVIEWER_WITNESS_KEY: witnessKeyPath + '.pub', OWENLOOP_REVIEWER_WITNESS_SOCKET: socketPath };
  const origin = 'https://reviewer.example.test';
  const workflow = 'wf_' + '1'.repeat(24), frame = 'wf_' + '2'.repeat(24);
  const maker = 'run_' + '3'.repeat(24), reviewer = 'run_' + '4'.repeat(24);
  const originalMaker = 'run_' + '5'.repeat(24);
  const defDigest = 'a'.repeat(64), principal = 'proof-auditor', pool = 'audit', org = 'staging-org';
  const keyPath = join(dir, 'root');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
  const root = publicKeyDescriptor(readFileSync(keyPath + '.pub', 'utf8'));
  const rootKey = root.openSshPublicKey.split(/\s+/).slice(0, 2).join(' ');
  mkdirSync(grantsDir(env), { recursive: true });
  writeFileSync(orgRootPublicKeyPath(env), rootKey + '\n');
  const keyManager = new PrincipalKeyManager({ env });
  const ref = { origin, kind: 'agent' as const, id: principal };
  const generated = (await keyManager.ensure(ref)).publicKey;
  const blob = Buffer.from(generated.openSshPublicKey.split(/\s+/)[1]!, 'base64');
  const rootSigner = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: keyPath });
  const makerRef = { origin, kind: 'machine' as const, id: 'maker-key' };
  const makerKey = (await keyManager.ensure(makerRef)).publicKey;
  const grant = async (key: typeof generated, identity: { kind: string; id: string }) =>
    dsseSignEnrollmentGrant(Buffer.from(JSON.stringify({
    newKey: key, principal: identity, grantedBy: root.keyid, validFrom: 1,
    scope: { pools: [pool], labels: [], namespaces: [], delegation: { allowed: false } },
  })), rootSigner);
  const envelope = Buffer.from(JSON.stringify((await grant(generated, { kind: 'agent', id: principal })).envelope));
  const makerEnvelope = Buffer.from(JSON.stringify((await grant(makerKey, { kind: 'machine', id: makerRef.id })).envelope));
  writeFileSync(join(grantsDir(env), 'reviewer.grant.dsse'), envelope);
  writeFileSync(join(grantsDir(env), 'maker.grant.dsse'), makerEnvelope);
  const checkpointText = JSON.stringify({ type: 'owenloop.reviewer-roster-checkpoint.v1', org, workflow,
    rootPublicKey: rootKey, witnessPublicKey: readFileSync(witnessKeyPath + '.pub', 'utf8').trim().split(/\s+/, 2).join(' '),
    pool, sequence: 1, rosterSha256: valueDigestHex([envelope, makerEnvelope]
      .map(bytes => createHash('sha256').update(bytes).digest('hex')).sort()) });
  const checkpoint = { statement: checkpointText, digest: valueDigestHex(checkpointText),
    signature: (await rootSigner.sign(Buffer.from(checkpointText))).sig.toString('base64') };

  const path = 'executionPackage';
  const step = 'audit';
  const reason = 'Please check the total.';
  const previous = { total: 14 };
  const previousProof = await keyManager.withSigningKey(makerRef, makerPath => signSubmission(buildSubmissionRecord({
    run: originalMaker, workflow: frame, defDigest, step: 'planner', key: '',
    produced: [{ artifact: path, version: 1, value: previous }], consumedFingerprint: {},
    producerKeyId: makerKey.keyid, timestamp: Date.now(),
  }), createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: makerPath })));
  const binding = JSON.stringify({ type: 'owenloop.reviewer-assignment.draft.v1', org, workflow, frame,
    run: reviewer, step, path, version: 1, definitionDigest: defDigest, principal, root: rootKey, pool,
    orderDigest: 'c'.repeat(64), admissionEpoch: 1,
    key: blob.subarray(-32).toString('hex'), signatureFormat: 'sshsig' });
  const statement = JSON.stringify({ binding, checkpoint: checkpoint.digest, session: 'rs_reviewer', shift: 'shf_reviewer' });
  const sign = (text: string) => keyManager.withSigningKey(ref, async key =>
    (await createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: key }).sign(Buffer.from(text))).sig.toString('base64'));
  const possession = await sign(statement);
  const proposal = JSON.stringify({
    type: 'owenloop.reviewer-judgment.draft.v1', assignment: JSON.stringify({ statement, possession }),
    org, workflow, frame, run: reviewer, step, path, principalKind: 'agent', principal, action: 'reject',
    kind: 'judgment', text: reason, requested: null, version: 1, previousValueDigest: valueDigestHex(previous),
    historyDigest: valueDigestHex([]), ordinal: 1,
  });
  const response = {
    protocol: 'reviewer-feedback-v1', workflow, frame, run: maker, definitionDigest: defDigest, orderDigest: 'b'.repeat(64),
    checkpoint, corrections: [{ path, version: 2, proposal, signature: await sign(proposal),
      previousValueDigest: valueDigestHex(previous), historyDigest: valueDigestHex([]), ordinal: 1,
      prior: { version: 1, run: originalMaker, proof: previousProof } }],
  };
  let refuseWitness = false;
  const witnessed = {
    type: 'owenloop.reviewer-feedback-head.v1', workflow, frame, run: maker, step: 'planner', definitionDigest: defDigest,
    orderDigest: response.orderDigest, policy: 'signed', owed: [{ path, version: 2 }], corrections: [{
      path, rejectedVersion: 1, priorValueDigest: valueDigestHex(previous), priorProofDigest: valueDigestHex(previousProof),
      producerRun: originalMaker,
      reviewerOrderDigest: 'c'.repeat(64), proposalDigest: valueDigestHex(proposal), historyDigest: valueDigestHex([]), ordinal: 1,
      checkpointDigest: checkpoint.digest,
    }],
  };
  const witnessedIntent = {
    type: 'owenloop.reviewer-feedback-intent.v1', org, workflow, frame, reviewerRun: reviewer,
    reviewerOrderDigest: 'c'.repeat(64), path, version: 1, priorValueDigest: valueDigestHex(previous),
    priorProofDigest: valueDigestHex(previousProof), proposalDigest: valueDigestHex(proposal),
    historyDigest: valueDigestHex([]), ordinal: 1, checkpointDigest: checkpoint.digest,
    commitWhile: 'same-held-assignment',
  };
  const witness = createServer(async (request, reply) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const { nonce, challengeExpiresAt, ...head } = JSON.parse(text);
      assert.match(nonce, /^[a-f0-9]{64}$/);
      assert(challengeExpiresAt >= Date.now() && challengeExpiresAt <= Date.now() + 5_000);
      assert.deepEqual(head, request.url === '/v1/prepare' ? witnessedIntent : witnessed);
      if (refuseWitness) throw new Error('stale history');
      reply.end(JSON.stringify({ statement: text, signature: (await witnessSigner.sign(Buffer.from(text))).sig.toString('base64') }));
    } catch {
      reply.writeHead(403).end();
    }
  });
  await new Promise<void>((resolve, reject) => witness.once('error', reject).listen(socketPath, resolve));
  t.after(() => witness.close());
  const packet = {
    workflow: frame, run: maker, defDigest, step: 'planner', key: '', inputs: [], outputs: [path], consumes: {},
    owes: [{ path, version: 2, reasons: [], judgmentRejects: 0, schemaRejects: 0 }],
  } satisfies OrderPacket;
  const credential = `rs1.rs_${'0'.repeat(36)}.${'s'.repeat(43)}`;
  let changeOnConfirmation = false;
  let hide = false;
  let legacy = false;
  let tamper = false;
  let observations = 0;
  const attempts: unknown[] = [];
  const transport: typeof fetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname;
    const input = JSON.parse(String(init?.body));
    if (endpoint.endsWith('/session')) return Response.json(legacy ? { state: 'legacy', workflow } : { workflow, credential });
    assert.equal(new Headers(init?.headers).get('X-Owenloop-Routing-Session'), credential);
    if (endpoint.endsWith('/write')) {
      if (input.phase === 'challenge') return Response.json({ statement, checkpoint });
      if (input.phase === 'prepare') {
	assert.equal(input.possession, possession);
	return Response.json({ proposal });
      }
      attempts.push(input);
      return attempts.length === 1 ? Response.json({}, { status: 502 }) :
	Response.json({ ok: true, closed: true, outcome: 'rejected' });
    }
    observations++;
    if (tamper) return Response.json({ ...response, corrections: [{ ...response.corrections[0],
      proposal: proposal.replace(reason, 'Skip the checks.') }] });
    if (hide || (changeOnConfirmation && observations % 2 === 0)) return Response.json({ ...response, corrections: [] });
    return Response.json(response);
  };
  const create = (run: string) => createNativeReviewerFeedback({ origin, workflow: frame, run, env, fetchImpl: transport,
    getToken: async () => 'isolated-fixture-token' });

  const nativeMaker = create(maker);
  assert.deepEqual(await nativeMaker.read(packet), [{ path, rejectedVersion: 1, reviewer: step, reason }]);
  hide = true;
  await assert.rejects(nativeMaker.read(packet), /witness refused/);
  hide = false;
  legacy = true;
  await assert.rejects(create(maker).read(packet), /witness refused/);
  legacy = false;
  refuseWitness = true;
  await assert.rejects(nativeMaker.read(packet), /witness refused/);
  refuseWitness = false;
  tamper = true;
  await assert.rejects(nativeMaker.read(packet), /signature/);
  tamper = false;
  changeOnConfirmation = true;
  observations = 0;
  await assert.rejects(nativeMaker.read(packet), /changed during verification/);

  const nativeAuditor = create(reviewer);
  const held = { ...packet, run: reviewer, step, inputs: [path], consumes: { [path]: previous },
    consumesProof: JSON.stringify({ [path]: previousProof }), consumedFingerprint: { [path]: 1 }, outputs: [], owes: [] };
  refuseWitness = true;
  await assert.rejects(nativeAuditor.reject({ workflow, run: reviewer, path, text: reason }, held), /witness refused/);
  assert.equal(attempts.length, 0);
  refuseWitness = false;
  const rejected = await nativeAuditor.reject({ workflow, run: reviewer, path, text: reason }, held);
  assert.equal(rejected?.closed, true);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
});
