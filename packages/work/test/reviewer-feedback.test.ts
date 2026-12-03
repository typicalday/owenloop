import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { valueDigestHex } from '../../../src/crypto/canonical.ts';
import { DSSE_SSH_NAMESPACE, dsseSignEnrollmentGrant } from '../../../src/crypto/dsse.ts';
import { PrincipalKeyManager, publicKeyDescriptor } from '../../../src/crypto/keys.ts';
import { grantsDir, orgRootPublicKeyPath } from '../../../src/crypto/org-root.ts';
import { createSshSigner } from '../../../src/crypto/ssh.ts';
import { createNativeReviewerFeedback } from '../src/hosted/reviewer-feedback.ts';
import type { OrderPacket } from '../src/hub/types.ts';

test('native feedback verifies a signed correction and retries the identical rejection after a lost response', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-signed-feedback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, OWENLOOP_NO_KEYCHAIN: '1', PATH: process.env.PATH };
  const origin = 'https://reviewer.example.test';
  const workflow = 'wf_' + '1'.repeat(24), frame = 'wf_' + '2'.repeat(24);
  const maker = 'run_' + '3'.repeat(24), reviewer = 'run_' + '4'.repeat(24);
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
  const grant = await dsseSignEnrollmentGrant(Buffer.from(JSON.stringify({
    newKey: generated, principal: { kind: 'agent', id: principal }, grantedBy: root.keyid, validFrom: 1,
    scope: { pools: [pool], labels: [], namespaces: [], delegation: { allowed: false } },
  })), rootSigner);
  const envelope = Buffer.from(JSON.stringify(grant.envelope));
  writeFileSync(join(grantsDir(env), 'reviewer.grant.dsse'), envelope);
  const checkpointText = JSON.stringify({ type: 'owenloop.reviewer-roster-checkpoint.v1', org, workflow,
    rootPublicKey: rootKey, pool, sequence: 1, rosterSha256: valueDigestHex([createHash('sha256').update(envelope).digest('hex')]) });
  const checkpoint = { statement: checkpointText, digest: valueDigestHex(checkpointText),
    signature: (await rootSigner.sign(Buffer.from(checkpointText))).sig.toString('base64') };

  const path = 'executionPackage';
  const step = 'pstack-work-audit';
  const reason = 'Please check the total.';
  const previous = { total: 14 };
  const binding = JSON.stringify({ type: 'owenloop.reviewer-assignment.draft.v1', org, workflow, frame,
    run: reviewer, step, path, version: 1, definitionDigest: defDigest, principal, root: rootKey, pool,
    key: blob.subarray(-32).toString('hex'), signatureFormat: 'sshsig' });
  const statement = JSON.stringify({ binding, checkpoint: checkpoint.digest });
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
    checkpoint, corrections: [{ path, version: 2, proposal, signature: await sign(proposal) }],
  };
  const packet = {
    workflow: frame, run: maker, defDigest, step: 'pstack-work-plan', key: '', inputs: [], outputs: [path], consumes: {},
    owes: [{ path, version: 2, reasons: [], judgmentRejects: 0, schemaRejects: 0 }],
  } satisfies OrderPacket;
  const credential = `rs1.rs_${'0'.repeat(36)}.${'s'.repeat(43)}`;
  let changeOnConfirmation = false;
  let tamper = false;
  let observations = 0;
  const attempts: unknown[] = [];
  const transport: typeof fetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname;
    const input = JSON.parse(String(init?.body));
    if (endpoint.endsWith('/session')) return Response.json({ workflow, credential });
    assert.equal(new Headers(init?.headers).get('X-Owenloop-Routing-Session'), credential);
    if (endpoint.endsWith('/write')) {
      if (input.phase === 'challenge') return Response.json({ statement });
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
    if (changeOnConfirmation && observations % 2 === 0) return Response.json({ ...response, corrections: [] });
    return Response.json(response);
  };
  const create = (run: string) => createNativeReviewerFeedback({ origin, workflow: frame, run, env, fetchImpl: transport,
    getToken: async () => 'isolated-fixture-token' });

  const nativeMaker = create(maker);
  assert.deepEqual(await nativeMaker.read(packet), [{ path, rejectedVersion: 1, reviewer: step, reason }]);
  tamper = true;
  await assert.rejects(nativeMaker.read(packet), /signature/);
  tamper = false;
  changeOnConfirmation = true;
  observations = 0;
  await assert.rejects(nativeMaker.read(packet), /changed during verification/);

  const nativeAuditor = create(reviewer);
  const held = { ...packet, run: reviewer, step, inputs: [path], consumes: { [path]: previous },
    consumedFingerprint: { [path]: 1 }, outputs: [], owes: [] };
  const rejected = await nativeAuditor.reject({ workflow, run: reviewer, path, text: reason }, held);
  assert.equal(rejected.closed, true);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
});
