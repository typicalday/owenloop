import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dsseVerifySubmission, valueDigestHex } from '../../../src/crypto/index.ts';
import { publicKeyDescriptor } from '../../../src/crypto/keys.ts';
import { resetSshKeygenProbe } from '../../../src/crypto/ssh.ts';
import type { SshProcessAdapter } from '../../../src/crypto/ssh.ts';
import {
  buildCollectionSubmitProof,
  buildSubmitProof,
  collectionIdempotencyKey,
  collectionOwe,
  collectionProduced,
  resetSubmitProofWarningForTests,
  type CollectionSlot,
  type SubmissionKeyManager,
} from '../src/submit-proof.ts';
import type { OrderPacket } from '../src/hub/types.ts';

const PUB_TEXT = readFileSync(new URL('../../../test/fixtures/crypto/fixture-key.pub', import.meta.url), 'utf8');
const PUBLIC_KEY = publicKeyDescriptor(PUB_TEXT);
const ORIGIN = 'https://hub.example.test';
const REF = { origin: ORIGIN, kind: 'machine' as const, id: 'local' };
const ARMOR = '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n';

const ORDER: OrderPacket = {
  run: 'run-1',
  workflow: 'workflow-1',
  step: 'producer',
  key: '',
  defDigest: 'def-digest',
  inputs: ['input'],
  outputs: ['result'],
  consumes: { input: { value: 'seen' } },
  consumedFingerprint: { input: 0 },
  owes: [
    {
      path: 'result',
      version: 4,
      judgmentRejects: 0,
      schemaRejects: 1,
      reasons: [{ at: 10, action: 'schema-reject', kind: 'validation', by: 'engine', text: 'bad shape', fromVersion: 99 }],
    },
  ],
};

function keysFor(path = '/fake/private-key'): SubmissionKeyManager {
  return {
    resolveRef: () => REF,
    inspect: async () => ({ exists: true, source: 'generated', backend: 'file', publicKey: PUBLIC_KEY }),
    withSigningKey: async (_ref, callback) => callback(path),
  };
}

function fakeSshProcess(calls: Array<{ cmd: string; args: string[]; stdin?: Buffer }>): SshProcessAdapter {
  return {
    probe: () => ({ status: 255, stderr: Buffer.from('No principal matched\n') }),
    async run(cmd, args, opts) {
      calls.push({ cmd, args, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
      if (args[0] === '-y' && args[1] === '-f') {
        return { status: 0, stdout: Buffer.from(PUB_TEXT), stderr: Buffer.alloc(0), timedOut: false, truncated: false };
      }
      return { status: 0, stdout: Buffer.from(ARMOR), stderr: Buffer.alloc(0), timedOut: false, truncated: false };
    },
  };
}

afterEach(() => {
  resetSubmitProofWarningForTests();
  resetSshKeygenProbe();
});

test('buildSubmitProof signs at the driver boundary over the original value when the hub supplies the target version', async () => {
  const calls: Array<{ cmd: string; args: string[]; stdin?: Buffer }> = [];
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: ORDER,
    path: 'result',
    value: { z: 2, a: ['unicode-雪'] },
    version: 5,
    now: () => 1234,
    warn: () => {},
    principalKeys: keysFor(),
    sshProcess: fakeSshProcess(calls),
  });
  assert.ok(proof !== undefined);
  const envelope = JSON.parse(proof) as { payloadType: string; payload: string; signatures: Array<{ sig: string }> };
  assert.equal(envelope.payloadType, 'application/vnd.owenloop.submission.v1+json');
  assert.equal(envelope.signatures.length, 1);
  assert.equal(calls[0]?.cmd, 'ssh-keygen');
  assert.deepEqual(calls[1]?.args.slice(0, 3), ['-Y', 'sign', '-f']);
  assert.equal(calls[1]?.stdin?.length !== undefined, true);

  const verified = await dsseVerifySubmission(envelope, {
    async verify(_bytes, signature) {
      return signature.toString('utf8') === ARMOR
        ? { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const }
        : null;
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as {
    produced: Array<{ artifact: string; version: number; valueDigest: string }>;
    consumedFingerprint: Record<string, number>;
    producerKeyId: string;
    timestamp: number;
  };
  assert.deepEqual(record.consumedFingerprint, { input: 0 });
  assert.equal(record.produced[0]!.artifact, 'result');
  assert.equal(record.produced[0]!.version, 5);
  assert.equal(record.producerKeyId, PUBLIC_KEY.keyid);
  assert.equal(record.timestamp, 1234);
});

test('buildSubmitProof uses an explicit committed version when provided', async () => {
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: ORDER,
    path: 'result',
    value: { ok: true },
    version: 9,
    now: () => 1,
    warn: () => {},
    principalKeys: keysFor(),
    sshProcess: fakeSshProcess([]),
  });
  assert.ok(proof !== undefined);
  const envelope = JSON.parse(proof) as { payload: string };
  const verified = await dsseVerifySubmission(envelope, {
    async verify() {
      return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as { produced: Array<{ version: number }> };
  assert.equal(record.produced[0]!.version, 9);
});

test('buildSubmitProof signs a producer submit at the hub-issued owed target version', async () => {
  const warnings: string[] = [];
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: ORDER,
    path: 'result',
    value: { ok: true },
    now: () => 1,
    warn: (line) => warnings.push(line),
    principalKeys: keysFor(),
    sshProcess: fakeSshProcess([]),
  });
  assert.ok(proof !== undefined);
  assert.deepEqual(warnings, []);
  const envelope = JSON.parse(proof) as { payload: string };
  const verified = await dsseVerifySubmission(envelope, {
    async verify() {
      return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as { produced: Array<{ version: number }> };
  // ORDER.owes[0].version is the target the engine issued for this claim, not
  // the currently-committed version — the producer signs it verbatim.
  assert.equal(record.produced[0]!.version, 4);
});

test('buildSubmitProof picks the owed target for the submitted path, not the first owed entry', async () => {
  const twoOutputs: OrderPacket = {
    ...ORDER,
    outputs: ['other', 'result'],
    owes: [
      { path: 'other', version: 7, judgmentRejects: 0, schemaRejects: 0, reasons: [] },
      { path: 'result', version: 4, judgmentRejects: 0, schemaRejects: 0, reasons: [] },
    ],
  };
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: twoOutputs,
    path: 'result',
    value: { ok: true },
    now: () => 1,
    warn: () => {},
    principalKeys: keysFor(),
    sshProcess: fakeSshProcess([]),
  });
  assert.ok(proof !== undefined);
  const envelope = JSON.parse(proof) as { payload: string };
  const verified = await dsseVerifySubmission(envelope, {
    async verify() {
      return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as { produced: Array<{ version: number }> };
  assert.equal(record.produced[0]!.version, 4);
});

test('buildSubmitProof falls back unsigned when the hub issues no owed target version', async () => {
  const warnings: string[] = [];
  let signingCalls = 0;
  const noTarget: OrderPacket = {
    ...ORDER,
    owes: ORDER.owes.map(({ version: _version, ...rest }) => rest),
  };
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: noTarget,
    path: 'result',
    value: { ok: true },
    now: () => 1,
    warn: (line) => warnings.push(line),
    principalKeys: {
      ...keysFor(),
      withSigningKey: async () => {
	signingCalls += 1;
	throw new Error('withSigningKey must not run');
      },
    },
    sshProcess: fakeSshProcess([]),
  });
  assert.equal(proof, undefined);
  assert.equal(signingCalls, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /omitted authoritative version metadata/);
});

test('buildSubmitProof refuses a proof when consumed inputs have no fingerprint', async () => {
  const warnings: string[] = [];
  const omittedFingerprint = { ...ORDER, consumedFingerprint: undefined };
  let signingCalls = 0;
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: omittedFingerprint,
    path: 'result',
    value: { ok: true },
    version: 5,
    now: () => 1,
    warn: (line) => warnings.push(line),
    principalKeys: {
      ...keysFor(),
      withSigningKey: async () => {
        signingCalls += 1;
        throw new Error('withSigningKey must not run');
      },
    },
    sshProcess: fakeSshProcess([]),
  });
  assert.equal(proof, undefined);
  assert.equal(signingCalls, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /omitted its consumed fingerprint/);
});

test('buildSubmitProof signs an explicitly empty fingerprint only for an order with no consumed inputs', async () => {
  const emptyOrder = { ...ORDER, inputs: [], consumes: {}, consumedFingerprint: undefined };
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: emptyOrder,
    path: 'result',
    value: { ok: true },
    version: 5,
    now: () => 1,
    warn: () => {},
    principalKeys: keysFor(),
    sshProcess: fakeSshProcess([]),
  });
  assert.ok(proof !== undefined);
  const verified = await dsseVerifySubmission(JSON.parse(proof), {
    async verify() {
      return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
    },
  });
  const record = JSON.parse(verified.payloadBytes.toString('utf8')) as { consumedFingerprint: Record<string, number> };
  assert.deepEqual(record.consumedFingerprint, {});
});

test('buildSubmitProof warns once and falls back unsigned when the machine key is absent', async () => {
  const warnings: string[] = [];
  const opts = {
    origin: ORIGIN,
    order: ORDER,
    path: 'result',
    value: { ok: true },
    version: 5,
    now: () => 1,
    warn: (line: string) => warnings.push(line),
    principalKeys: {
      resolveRef: () => null,
      inspect: async () => {
        throw new Error('inspect must not run');
      },
      withSigningKey: async () => {
        throw new Error('withSigningKey must not run');
      },
    } satisfies SubmissionKeyManager,
  };
  assert.equal(await buildSubmitProof(opts), undefined);
  assert.equal(await buildSubmitProof(opts), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /without a proof/);
});

test('buildSubmitProof treats missing HOME as an absent-key fallback', async () => {
  const warnings: string[] = [];
  const proof = await buildSubmitProof({
    origin: ORIGIN,
    order: ORDER,
    path: 'result',
    value: { ok: true },
    version: 5,
    now: () => 1,
    warn: (line) => warnings.push(line),
    env: {},
  });
  assert.equal(proof, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /machine signing is unavailable/);
});

const COLLECTION_ORDER: OrderPacket = {
  ...ORDER,
  outputs: ['items.sealed'],
  owes: [
    {
      path: 'items.sealed',
      version: 2,
      judgmentRejects: 0,
      schemaRejects: 0,
      reasons: [],
      schemaAppliesTo: 'member',
    },
  ],
};

const COLLECTION_SLOT: CollectionSlot = {
  index: 3,
  memberPath: 'items[3]',
  sealPath: 'items.sealed',
  sealVersion: 2,
};

test('collectionOwe matches owed seal paths and ignores plain, judge, and bare .sealed paths', () => {
  assert.equal(collectionOwe(COLLECTION_ORDER, 'items.sealed')?.path, 'items.sealed');
  assert.equal(collectionOwe(COLLECTION_ORDER, 'other.sealed'), undefined);
  assert.equal(collectionOwe(ORDER, 'result'), undefined);
  assert.equal(collectionOwe({ ...COLLECTION_ORDER, judge: 'items.sealed' }, 'items.sealed'), undefined);
  assert.equal(
    collectionOwe({
      ...COLLECTION_ORDER,
      outputs: ['.sealed'],
      owes: [{ path: '.sealed', version: 1, judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
    }, '.sealed'),
    undefined,
  );
});

test('collectionIdempotencyKey is canonical, prefixed with col1:, and separates done:false from done:true/omitted', () => {
  const k1 = collectionIdempotencyKey({
    workflow: 'wf-1',
    run: 'run-1',
    path: 'items.sealed',
    value: { b: 2, a: 1 },
    done: true,
  });
  const k2 = collectionIdempotencyKey({
    workflow: 'wf-1',
    run: 'run-1',
    path: 'items.sealed',
    value: { a: 1, b: 2 },
  });
  const k3 = collectionIdempotencyKey({
    workflow: 'wf-1',
    run: 'run-1',
    path: 'items.sealed',
    value: { a: 1, b: 2 },
    done: false,
  });
  assert.match(k1, /^col1:[0-9a-f]{64}$/);
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
});

test('collectionProduced builds single-entry on done:false, dual-entry on done:true/omitted, and rejects invalid slots', () => {
  const single = collectionProduced(COLLECTION_SLOT, { x: 1 }, false);
  assert.deepEqual(single, [{ artifact: 'items[3]', version: 1, value: { x: 1 } }]);

  const dualExplicit = collectionProduced(COLLECTION_SLOT, { x: 1 }, true);
  assert.deepEqual(dualExplicit, [
    { artifact: 'items[3]', version: 1, value: { x: 1 } },
    { artifact: 'items.sealed', version: 2, value: {} },
  ]);

  const dualDefault = collectionProduced(COLLECTION_SLOT, { x: 1 });
  assert.deepEqual(dualDefault, dualExplicit);

  assert.throws(() => collectionProduced({ ...COLLECTION_SLOT, index: -1 }, { x: 1 }), /non-negative safe integer/);
  assert.throws(() => collectionProduced({ ...COLLECTION_SLOT, index: 1.5 }, { x: 1 }), /non-negative safe integer/);
  assert.throws(() => collectionProduced({ ...COLLECTION_SLOT, sealPath: 'items' }, { x: 1 }), /valid collection seal path/);
  assert.throws(() => collectionProduced({ ...COLLECTION_SLOT, sealPath: '.sealed' }, { x: 1 }), /valid collection seal path/);
  assert.throws(() => collectionProduced({ ...COLLECTION_SLOT, memberPath: 'items[4]' }, { x: 1 }), /does not match expected/);
  assert.throws(() => collectionProduced({ ...COLLECTION_SLOT, sealVersion: 0 }, { x: 1 }), /positive safe integer/);
});

test('buildCollectionSubmitProof signs single-entry (done:false) and dual-entry (done:true/omitted) DSSE envelopes', async () => {
  const memberValue = { z: 2, a: 'hello' };
  const streamingProof = await buildCollectionSubmitProof({
    origin: ORIGIN,
    order: COLLECTION_ORDER,
    path: 'items.sealed',
    value: memberValue,
    done: false,
    slot: COLLECTION_SLOT,
    now: () => 5555,
    principalKeys: keysFor(),
    sshProcess: fakeSshProcess([]),
  });
  const verifiedStreaming = await dsseVerifySubmission(JSON.parse(streamingProof), {
    async verify(_bytes, signature) {
      return signature.toString('utf8') === ARMOR
        ? { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const }
        : null;
    },
  });
  const streamingRecord = JSON.parse(verifiedStreaming.payloadBytes.toString('utf8')) as {
    produced: Array<{ artifact: string; version: number; valueDigest: string }>;
  };
  assert.deepEqual(streamingRecord.produced, [
    { artifact: 'items[3]', version: 1, valueDigest: valueDigestHex(memberValue) },
  ]);

  const closingProof = await buildCollectionSubmitProof({
    origin: ORIGIN,
    order: COLLECTION_ORDER,
    path: 'items.sealed',
    value: memberValue,
    slot: COLLECTION_SLOT,
    now: () => 5556,
    principalKeys: keysFor(),
    sshProcess: fakeSshProcess([]),
  });
  const verifiedClosing = await dsseVerifySubmission(JSON.parse(closingProof), {
    async verify() {
      return { keyid: PUBLIC_KEY.keyid, principal: 'machine', format: 'sshsig' as const };
    },
  });
  const closingRecord = JSON.parse(verifiedClosing.payloadBytes.toString('utf8')) as {
    produced: Array<{ artifact: string; version: number; valueDigest: string }>;
  };
  assert.deepEqual(closingRecord.produced, [
    { artifact: 'items[3]', version: 1, valueDigest: valueDigestHex(memberValue) },
    { artifact: 'items.sealed', version: 2, valueDigest: valueDigestHex({}) },
  ]);
});

test('buildCollectionSubmitProof fails closed on all invariant violations without touching warnedUnsigned', async () => {
  const missingKeyMgr: SubmissionKeyManager = {
    resolveRef: () => null,
    inspect: async () => {
      throw new Error('inspect must not run');
    },
    withSigningKey: async () => {
      throw new Error('withSigningKey must not run');
    },
  };

  await assert.rejects(
    buildCollectionSubmitProof({
      origin: ORIGIN,
      order: COLLECTION_ORDER,
      path: 'items.sealed',
      value: { a: 1 },
      slot: COLLECTION_SLOT,
      now: () => 1,
      principalKeys: missingKeyMgr,
    }),
    /no machine signing key/,
  );

  await assert.rejects(
    buildCollectionSubmitProof({
      origin: ORIGIN,
      order: { ...COLLECTION_ORDER, consumedFingerprint: undefined },
      path: 'items.sealed',
      value: { a: 1 },
      slot: COLLECTION_SLOT,
      now: () => 1,
      principalKeys: keysFor(),
      sshProcess: fakeSshProcess([]),
    }),
    /omitted its consumed fingerprint/,
  );

  await assert.rejects(
    buildCollectionSubmitProof({
      origin: ORIGIN,
      order: COLLECTION_ORDER,
      path: 'items.sealed',
      value: { a: 1 },
      slot: { ...COLLECTION_SLOT, sealVersion: 9 },
      now: () => 1,
      principalKeys: keysFor(),
      sshProcess: fakeSshProcess([]),
    }),
    /does not match reserved sealVersion/,
  );

  await assert.rejects(
    buildCollectionSubmitProof({
      origin: ORIGIN,
      order: COLLECTION_ORDER,
      path: 'items.sealed',
      value: { a: 1 },
      slot: { ...COLLECTION_SLOT, sealPath: 'other.sealed', memberPath: 'other[3]' },
      now: () => 1,
      principalKeys: keysFor(),
      sshProcess: fakeSshProcess([]),
    }),
    /slot sealPath/,
  );

  await assert.rejects(
    buildCollectionSubmitProof({
      origin: ORIGIN,
      order: COLLECTION_ORDER,
      path: 'items.sealed',
      value: { a: 1 },
      slot: { ...COLLECTION_SLOT, memberPath: 'items[4]' },
      now: () => 1,
      principalKeys: keysFor(),
      sshProcess: fakeSshProcess([]),
    }),
    /memberPath/,
  );

  // Confirm warnedUnsigned latch was not touched by any collection refusal.
  const warnings: string[] = [];
  assert.equal(
    await buildSubmitProof({
      origin: ORIGIN,
      order: ORDER,
      path: 'result',
      value: { ok: true },
      version: 5,
      now: () => 1,
      warn: (line) => warnings.push(line),
      principalKeys: missingKeyMgr,
    }),
    undefined,
  );
  assert.equal(warnings.length, 1);
});
