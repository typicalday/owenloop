/**
 * Domain-agnostic human-signed attestations (`owenloop-attestation.v1`) — unit and CLI tests.
 *
 * Two test layers:
 *   1. Hermetic tests using a real Ed25519 `node:crypto` + SSHSIG-formatted
 *      `SshProcessAdapter` seam (runs on every host, even without `ssh-keygen -Y`).
 *   2. Real OpenSSH `ssh-keygen -Y` interop round-trip tests (skipped only when
 *      the host lacks `ssh-keygen -Y`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ASYNC_COMMANDS, COMMAND_OPTIONS, mainAsync } from '../src/cli.ts';
import {
  DSSE_SSH_NAMESPACE,
  MAX_ATTESTATION_RECORD_BYTES,
  PAYLOAD_TYPE_ATTESTATION,
  PrincipalKeyManager,
  buildAttestationRecord,
  canonicalValueBytes,
  createSshSigner,
  dsseSignAttestation,
  dsseSignEnvelope,
  dsseSignPublication,
  encodeBase64,
  parseAllowedSigners,
  publicKeyDescriptor,
  signAttestation,
  signAttestationWithHumanKey,
  validateAttestationSubject,
  valueDigestHex,
  verifyAttestation,
} from '../src/index.ts';
import type {
  AttestationRecord,
  CanonicalJsonObject,
  DsseEnvelope,
  HumanSigningKeyStore,
  PrincipalKeyRef,
  PublicKeyDescriptor,
  SshProcessAdapter,
} from '../src/index.ts';
import { hubBindingPath, writeHubBinding } from '../src/hub.ts';
import type { Credential } from '../src/hub.ts';
import { kcHuman, makeIo, routedFetch } from './hubkit.ts';

const ORIGIN = 'http://127.0.0.1:9';
const OTHER_ORIGIN = 'http://127.0.0.1:10';
const WORKFLOW_ID = 'wf_0123456789abcdef01234567';
const SAMPLE_KIND = 'acme.deploy-approval.v1';
const HUMAN_CRED: Credential = {
  kind: 'oauth',
  accessToken: 'mcpat_human_token',
  refreshToken: 'rt_human',
  expiresAt: Date.now() + 3_600_000,
  clientId: 'client_1',
};

function sshKeygenWorks(): boolean {
  try {
    execFileSync('ssh-keygen', ['-Y', 'find-principals'], { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch (error) {
    return typeof (error as { status?: unknown }).status === 'number';
  }
}

const SSH_SKIP = !sshKeygenWorks() && 'host ssh-keygen lacks -Y support';

// ---- Hermetic Ed25519 SSHSIG adapter -----------------------------------------

function sshString(data: Buffer | string): Buffer {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function readSshString(buf: Buffer, offset: number): { value: Buffer; next: number } {
  if (offset + 4 > buf.length) throw new Error('truncated ssh string length');
  const len = buf.readUInt32BE(offset);
  const start = offset + 4;
  if (start + len > buf.length) throw new Error('truncated ssh string payload');
  return { value: buf.subarray(start, start + len), next: start + len };
}

interface FakeEd25519Key {
  publicKey: KeyObject;
  privateKey: KeyObject;
  pubBlob: Buffer;
  pubLine: string;
  descriptor: PublicKeyDescriptor;
}

function generateFakeEd25519Key(comment = 'human@example.test'): FakeEd25519Key {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const pubBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(rawPub)]);
  const pubLine = `ssh-ed25519 ${pubBlob.toString('base64')} ${comment}`;
  const descriptor = publicKeyDescriptor(pubLine);
  return { publicKey, privateKey, pubBlob, pubLine, descriptor };
}

function publicKeyFromSshBlob(pubBlob: Buffer): KeyObject {
  const typePart = readSshString(pubBlob, 0);
  if (typePart.value.toString('ascii') !== 'ssh-ed25519') {
    throw new Error('not ssh-ed25519');
  }
  const rawPart = readSshString(pubBlob, typePart.next);
  if (rawPart.value.length !== 32) throw new Error('bad ed25519 key length');
  // Standard ASN.1 SPKI prefix for Ed25519 (OID 1.3.101.112).
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  return createPublicKey({ key: Buffer.concat([spkiPrefix, rawPart.value]), format: 'der', type: 'spki' });
}

function makeFakeSshProcess(
  keysByPath: Map<string, FakeEd25519Key>,
  opts?: { failVerify?: boolean },
): SshProcessAdapter {
  const signDomainBytes = (namespace: string, message: Buffer): Buffer =>
    Buffer.concat([Buffer.from('SSHSIG'), sshString(namespace), sshString(message)]);

  return {
    probe() {
      return { status: 0, stderr: Buffer.alloc(0) };
    },
    async run(_cmd, args, runOpts) {
      if (args[0] === '-y' && args[1] === '-f') {
        const keyPath = args[2]!;
        const key = keysByPath.get(keyPath);
        if (!key) {
          return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('missing key'), timedOut: false, truncated: false };
        }
        return {
          status: 0,
          stdout: Buffer.from(`${key.pubLine}\n`, 'utf8'),
          stderr: Buffer.alloc(0),
          timedOut: false,
          truncated: false,
        };
      }
      if (args[0] === '-Y' && args[1] === 'sign') {
        const keyPath = args[args.indexOf('-f') + 1]!;
        const namespace = args[args.indexOf('-n') + 1]!;
        const key = keysByPath.get(keyPath);
        if (!key) {
          return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('missing key'), timedOut: false, truncated: false };
        }
        const payload = runOpts.stdin ?? Buffer.alloc(0);
        const sigRaw = cryptoSign(null, signDomainBytes(namespace, payload), key.privateKey);
        const version = Buffer.alloc(4);
        version.writeUInt32BE(1, 0);
        const sshsig = Buffer.concat([
          Buffer.from('SSHSIG', 'ascii'),
          version,
          sshString(key.pubBlob),
          sshString(namespace),
          sshString(Buffer.alloc(0)),
          sshString('sha512'),
          sshString(sigRaw),
        ]);
        const armored = `-----BEGIN SSH SIGNATURE-----\n${sshsig.toString('base64')}\n-----END SSH SIGNATURE-----\n`;
        return {
          status: 0,
          stdout: Buffer.from(armored, 'utf8'),
          stderr: Buffer.alloc(0),
          timedOut: false,
          truncated: false,
        };
      }
      if (args[0] === '-Y' && args[1] === 'verify') {
        if (opts?.failVerify) {
          return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('Could not verify signature.'), timedOut: false, truncated: false };
        }
        const allowedPath = args[args.indexOf('-f') + 1]!;
        const principal = args[args.indexOf('-I') + 1]!;
        const namespace = args[args.indexOf('-n') + 1]!;
        const sigPath = args[args.indexOf('-s') + 1]!;
        const allowedText = readFileSync(allowedPath, 'utf8');
        const sigText = readFileSync(sigPath, 'utf8');
        const begin = '-----BEGIN SSH SIGNATURE-----';
        const end = '-----END SSH SIGNATURE-----';
        const start = sigText.indexOf(begin);
        const finish = sigText.indexOf(end);
        if (start < 0 || finish <= start) {
          return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('Could not verify signature.'), timedOut: false, truncated: false };
        }
        try {
          const raw = Buffer.from(sigText.slice(start + begin.length, finish).replace(/[\r\n]/g, ''), 'base64');
          if (raw.subarray(0, 6).toString('ascii') !== 'SSHSIG' || raw.readUInt32BE(6) !== 1) {
            return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('Could not verify signature.'), timedOut: false, truncated: false };
          }
          const pubPart = readSshString(raw, 10);
          const nsPart = readSshString(raw, pubPart.next);
          const reservedPart = readSshString(raw, nsPart.next);
          const hashAlgPart = readSshString(raw, reservedPart.next);
          const sigPart = readSshString(raw, hashAlgPart.next);
          if (nsPart.value.toString('utf8') !== namespace) {
            return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('Namespace does not match'), timedOut: false, truncated: false };
          }
          const parsed = parseAllowedSigners(allowedText);
          const allowedMatch = parsed.entries.some(
            (entry) =>
              (entry.principals.includes(principal) || entry.principals.includes('*')) &&
              entry.keyBlob.equals(pubPart.value),
          );
          if (!allowedMatch) {
            return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('Could not verify signature.'), timedOut: false, truncated: false };
          }
          const verifyKey = publicKeyFromSshBlob(pubPart.value);
          const ok = cryptoVerify(null, signDomainBytes(namespace, runOpts.stdin ?? Buffer.alloc(0)), verifyKey, sigPart.value);
          if (!ok) {
            return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('Could not verify signature.'), timedOut: false, truncated: false };
          }
          return {
            status: 0,
            stdout: Buffer.from(`Good "git" signature for ${principal}\n`, 'utf8'),
            stderr: Buffer.alloc(0),
            timedOut: false,
            truncated: false,
          };
        } catch {
          return { status: 255, stdout: Buffer.alloc(0), stderr: Buffer.from('Could not verify signature.'), timedOut: false, truncated: false };
        }
      }
      return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('unsupported args'), timedOut: false, truncated: false };
    },
  };
}

interface FakeKeyManagerBundle {
  keys: HumanSigningKeyStore & { ensure: (ref: PrincipalKeyRef) => Promise<never> };
  keysByPath: Map<string, FakeEd25519Key>;
  sshProcess: SshProcessAdapter;
  ensureCalls: number;
  withSigningKeyCalls: number;
  inspectCalls: number;
  addKey(ref: PrincipalKeyRef, key: FakeEd25519Key, opts?: { exists?: boolean }): string;
  cleanup(): void;
}

function makeFakeKeyManager(): FakeKeyManagerBundle {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-attestation-keys-'));
  const keysByPath = new Map<string, FakeEd25519Key>();
  const refs = new Map<string, { ref: PrincipalKeyRef; key: FakeEd25519Key; keyPath: string; exists: boolean }>();
  const refKey = (ref: PrincipalKeyRef): string => `${ref.origin}\u0000${ref.kind}\u0000${ref.id}`;
  const bundle: FakeKeyManagerBundle = {
    ensureCalls: 0,
    withSigningKeyCalls: 0,
    inspectCalls: 0,
    keysByPath,
    sshProcess: makeFakeSshProcess(keysByPath),
    addKey(ref, key, opts) {
      const keyPath = join(dir, `key-${refs.size + 1}`);
      writeFileSync(keyPath, 'FAKE-PRIVATE-KEY-HANDLE\n', { mode: 0o600 });
      keysByPath.set(keyPath, key);
      refs.set(refKey(ref), { ref, key, keyPath, exists: opts?.exists ?? true });
      return keyPath;
    },
    keys: {
      async ensure() {
        bundle.ensureCalls += 1;
        throw new Error('ensure() must never be called by attestation signing');
      },
      resolveRef(origin, kind) {
        for (const entry of refs.values()) {
          if (entry.ref.origin === origin && entry.ref.kind === kind) return entry.ref;
        }
        return null;
      },
      async inspect(ref) {
        bundle.inspectCalls += 1;
        const entry = refs.get(refKey(ref));
        if (!entry || !entry.exists) {
          return { exists: false, source: undefined, backend: undefined, publicKey: undefined };
        }
        return {
          exists: true,
          source: 'generated',
          backend: 'file',
          publicKey: entry.key.descriptor,
        };
      },
      async withSigningKey(ref, fn) {
        bundle.withSigningKeyCalls += 1;
        const entry = refs.get(refKey(ref));
        if (!entry || !entry.exists) throw new Error('key missing');
        return await fn(entry.keyPath);
      },
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return bundle;
}

function cleanupIo(t: { cwd: string; home: string }): void {
  rmSync(t.cwd, { recursive: true, force: true });
  rmSync(t.home, { recursive: true, force: true });
}

// ---- Unit tests: builder, canonicalization, digests, & size bounds -----------

test('buildAttestationRecord and signAttestation produce key-order-invariant payloadDigest and subjectDigest and defensively clone subject', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const key = generateFakeEd25519Key();
    const keyPath = mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, key);
    const signer = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: keyPath,
      process: mgr.sshProcess,
    });

    const subjectA: CanonicalJsonObject = {
      z: 1,
      a: { second: true, first: [null, 'ok', 42] },
    };
    const subjectB: CanonicalJsonObject = {
      a: { first: [null, 'ok', 42], second: true },
      z: 1,
    };

    const recA = buildAttestationRecord({
      kind: SAMPLE_KIND,
      subject: subjectA,
      workflowId: WORKFLOW_ID,
      gate: 'prodSignoff',
      attester: 'usr_owner',
      attesterKeyId: key.descriptor.keyid,
      attestedAt: 1785800000000,
    });
    const recB = buildAttestationRecord({
      kind: SAMPLE_KIND,
      subject: subjectB,
      workflowId: WORKFLOW_ID,
      gate: 'prodSignoff',
      attester: 'usr_owner',
      attesterKeyId: key.descriptor.keyid,
      attestedAt: 1785800000000,
    });

    // Mutating caller input after construction must not affect the built record.
    subjectA.z = 999;
    (subjectA.a as CanonicalJsonObject).second = false;
    assert.equal(recA.subject.z, 1);

    const signedA = await signAttestation(recA, signer);
    const signedB = await signAttestation(recB, signer);
    assert.equal(signedA.payloadDigest, signedB.payloadDigest);
    assert.equal(signedA.subjectDigest, signedB.subjectDigest);
    assert.equal(signedA.subjectDigest, valueDigestHex(recA.subject));
    assert.equal(
      signedA.payloadDigest,
      createHash('sha256').update(canonicalValueBytes(recA)).digest('hex'),
    );

    // Optional workflowId and gate are omitted from canonical JSON when absent.
    const minimal = buildAttestationRecord({
      kind: 'example.signoff.v1',
      subject: {},
      attester: 'owner@example.com',
      attesterKeyId: key.descriptor.keyid,
      attestedAt: 0,
    });
    assert.equal('workflowId' in minimal, false);
    assert.equal('gate' in minimal, false);
    const canonicalText = Buffer.from(canonicalValueBytes(minimal)).toString('utf8');
    assert.equal(canonicalText.includes('"workflowId"'), false);
    assert.equal(canonicalText.includes('"gate"'), false);
  } finally {
    mgr.cleanup();
  }
});

test('validateAttestationSubject and buildAttestationRecord reject reserved kinds, prototype pollution, non-canonical JSON values, and invalid field bounds', () => {
  const key = generateFakeEd25519Key();
  const base = {
    kind: SAMPLE_KIND,
    subject: { env: 'prod' } as CanonicalJsonObject,
    attester: 'usr_owner',
    attesterKeyId: key.descriptor.keyid,
    attestedAt: 1785800000000,
  };

  // Reserved owenloop. prefix and invalid kind patterns
  assert.throws(() => buildAttestationRecord({ ...base, kind: 'owenloop.internal.v1' }), /reserved/);
  assert.throws(() => buildAttestationRecord({ ...base, kind: 'owenloop.a' }), /reserved/);
  assert.throws(() => buildAttestationRecord({ ...base, kind: 'Acme.Deploy.v1' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, kind: 'a' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, kind: '.leading.dot' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, kind: 'a'.repeat(129) }), RangeError);
  // 128-char valid kind passes
  assert.equal(buildAttestationRecord({ ...base, kind: 'a'.repeat(128) }).kind.length, 128);

  // Non-object subjects
  for (const badSubject of [null, undefined, [], 'text', 123, true, new Date(), new Map(), new Set(), /re/]) {
    assert.throws(() => validateAttestationSubject(badSubject), RangeError);
  }

  // Prototype-pollution own keys at root and nested depth
  assert.throws(() => validateAttestationSubject(JSON.parse('{"__proto__":{"polluted":true}}')), /forbidden property '__proto__'/);
  assert.throws(() => validateAttestationSubject(JSON.parse('{"nested":{"constructor":{"x":1}}}')), /forbidden property 'constructor'/);
  assert.throws(() => validateAttestationSubject(JSON.parse('{"nested":[{"prototype":{}}]}')), /forbidden property 'prototype'/);
  const nonEnumProto = {};
  Object.defineProperty(nonEnumProto, 'prototype', { value: {}, enumerable: false });
  assert.throws(() => validateAttestationSubject(nonEnumProto), /forbidden property 'prototype'/);

  // Non-finite numbers, non-JSON types, symbols, sparse arrays, circular references
  assert.throws(() => validateAttestationSubject({ n: Number.NaN }), RangeError);
  assert.throws(() => validateAttestationSubject({ n: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => validateAttestationSubject({ n: Number.NEGATIVE_INFINITY }), RangeError);
  assert.throws(() => validateAttestationSubject({ u: undefined }), RangeError);
  assert.throws(() => validateAttestationSubject({ f: () => 1 }), RangeError);
  assert.throws(() => validateAttestationSubject({ s: Symbol('x') }), RangeError);
  assert.throws(() => validateAttestationSubject({ b: 10n }), RangeError);
  assert.throws(() => validateAttestationSubject({ d: new Date() }), RangeError);
  const withSymKey: Record<PropertyKey, unknown> = { ok: 1 };
  withSymKey[Symbol('secret')] = 'nope';
  assert.throws(() => validateAttestationSubject(withSymKey), /symbol keys/);
  const sparse = new Array(2);
  sparse[0] = 1;
  assert.throws(() => validateAttestationSubject({ arr: sparse }), /sparse array/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => validateAttestationSubject(cyclic), /circular reference/);

  // gate & attester bounds and control chars
  assert.equal(buildAttestationRecord({ ...base, gate: 'g'.repeat(128) }).gate?.length, 128);
  assert.throws(() => buildAttestationRecord({ ...base, gate: 'g'.repeat(129) }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, gate: '' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, gate: '   ' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, gate: 'gate\nname' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, gate: 'gate\x7f' }), RangeError);

  assert.equal(buildAttestationRecord({ ...base, attester: 'a'.repeat(256) }).attester.length, 256);
  assert.throws(() => buildAttestationRecord({ ...base, attester: 'a'.repeat(257) }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, attester: '   ' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, attester: 'usr\towner' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, attester: 'usr\0owner' }), RangeError);

  // attesterKeyId, attestedAt, workflowId
  assert.throws(() => buildAttestationRecord({ ...base, attesterKeyId: 'not-a-keyid' }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, attestedAt: -1 }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, attestedAt: 1.5 }), RangeError);
  assert.throws(() => buildAttestationRecord({ ...base, workflowId: 'wf_short' }), RangeError);
});

test('attestation enforces exact 256 KiB (262,144 byte) canonical record size boundary', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const key = generateFakeEd25519Key();
    const keyPath = mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, key);
    const signer = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: keyPath,
      process: mgr.sshProcess,
    });

    const emptyBlobRec = buildAttestationRecord({
      kind: SAMPLE_KIND,
      subject: { blob: '' },
      attester: 'usr_owner',
      attesterKeyId: key.descriptor.keyid,
      attestedAt: 1785800000000,
    });
    const overhead = canonicalValueBytes(emptyBlobRec).byteLength;
    const exactFill = MAX_ATTESTATION_RECORD_BYTES - overhead;
    assert.ok(exactFill > 0);

    // Exact 262,144 bytes succeeds across build, sign, and verify.
    const exactRec = buildAttestationRecord({
      kind: SAMPLE_KIND,
      subject: { blob: 'x'.repeat(exactFill) },
      attester: 'usr_owner',
      attesterKeyId: key.descriptor.keyid,
      attestedAt: 1785800000000,
    });
    assert.equal(canonicalValueBytes(exactRec).byteLength, MAX_ATTESTATION_RECORD_BYTES);
    const signed = await signAttestation(exactRec, signer);
    const verdict = await verifyAttestation(
      { envelope: signed.envelope, allowedPublicKeys: [key.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(verdict.kind, 'verified');

    // 262,145 bytes (1 byte over cap) fails in buildAttestationRecord and signAttestation.
    assert.throws(
      () =>
        buildAttestationRecord({
          kind: SAMPLE_KIND,
          subject: { blob: 'x'.repeat(exactFill + 1) },
          attester: 'usr_owner',
          attesterKeyId: key.descriptor.keyid,
          attestedAt: 1785800000000,
        }),
      /exceeds maximum size/,
    );

    const oversizedRec: AttestationRecord = {
      ...exactRec,
      subject: { blob: 'x'.repeat(exactFill + 1) },
    };
    await assert.rejects(signAttestation(oversizedRec, signer), /exceeds maximum size/);

    // Signed oversized payload also fails closed in verifyAttestation before JSON.parse.
    const oversizedBytes = Buffer.from(canonicalValueBytes(oversizedRec));
    assert.equal(oversizedBytes.byteLength, MAX_ATTESTATION_RECORD_BYTES + 1);
    const { envelope: oversizedEnv } = await dsseSignAttestation(oversizedBytes, signer);
    const oversizedVerdict = await verifyAttestation(
      { envelope: oversizedEnv, allowedPublicKeys: [key.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(oversizedVerdict.kind, 'invalid');
    assert.match(oversizedVerdict.reason, /exceeds maximum size/);
  } finally {
    mgr.cleanup();
  }
});

// ---- Unit tests: human-only signing & fail-closed behavior -------------------

test('signAttestationWithHumanKey signs with enrolled human key, never calls ensure(), and verifies cleanly', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const humanKey = generateFakeEd25519Key('owner@example.com');
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_owner_1' };
    mgr.addKey(humanRef, humanKey);

    const subject: CanonicalJsonObject = {
      environment: 'production',
      release: '2026.12.28',
      checks: ['unit', 'canary'],
    };

    const signed = await signAttestationWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      kind: SAMPLE_KIND,
      subject,
      workflowId: WORKFLOW_ID,
      gate: 'prodSignoff',
      attestedAt: 1785800000123,
      sshProcess: mgr.sshProcess,
    });

    assert.equal(mgr.ensureCalls, 0, 'ensure() must never be called');
    assert.equal(mgr.withSigningKeyCalls, 1);
    assert.equal(signed.envelope.payloadType, PAYLOAD_TYPE_ATTESTATION);
    assert.equal(signed.record.attester, 'usr_owner_1');
    assert.equal(signed.record.attesterKeyId, humanKey.descriptor.keyid);
    assert.equal(signed.record.workflowId, WORKFLOW_ID);
    assert.equal(signed.record.gate, 'prodSignoff');

    // Verify with explicit allowedSignersText and full expectations.
    const bySigners = await verifyAttestation(
      {
        envelope: signed.envelope,
        allowedSignersText: `owner@example.com ${humanKey.pubLine}\n`,
        expected: {
          kind: SAMPLE_KIND,
          workflowId: WORKFLOW_ID,
          gate: 'prodSignoff',
          subjectDigest: signed.subjectDigest,
          subject: { checks: ['unit', 'canary'], release: '2026.12.28', environment: 'production' },
          requireWorkflowId: true,
        },
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(bySigners.kind, 'verified');
    if (bySigners.kind === 'verified') {
      assert.equal(bySigners.attesterKeyId, humanKey.descriptor.keyid);
      assert.equal(bySigners.principal, 'owner@example.com');
      assert.equal(bySigners.payloadDigest, signed.payloadDigest);
      assert.equal(bySigners.subjectDigest, signed.subjectDigest);
      assert.deepEqual(bySigners.record, signed.record);
    }

    // Verify with explicit allowedPublicKeys (bare key string).
    const byKey = await verifyAttestation(
      {
        envelope: JSON.stringify(signed.envelope),
        allowedPublicKeys: [humanKey.pubLine],
        expected: { kind: SAMPLE_KIND },
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(byKey.kind, 'verified');
  } finally {
    mgr.cleanup();
  }
});

test('signAttestationWithHumanKey fails closed on missing human key, non-human key refs, and invalid inputs without calling ensure() or withSigningKey()', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const agentKey = generateFakeEd25519Key('agent@example.com');
    const machineKey = generateFakeEd25519Key('machine@example.com');
    const agentRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'agent', id: 'agt_1' };
    const machineRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'machine', id: 'local' };
    mgr.addKey(agentRef, agentKey);
    mgr.addKey(machineRef, machineKey);

    const baseInput = {
      keys: mgr.keys,
      kind: SAMPLE_KIND,
      subject: { release: '1.0.0' } as CanonicalJsonObject,
      sshProcess: mgr.sshProcess,
    };

    // No human key enrolled for origin (even though agent & machine keys exist).
    await assert.rejects(
      signAttestationWithHumanKey({ ...baseInput, origin: ORIGIN }),
      /no enrolled human signing key/,
    );
    assert.equal(mgr.ensureCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Explicit agent ref rejected immediately before inspect/withSigningKey.
    await assert.rejects(
      signAttestationWithHumanKey({ ...baseInput, principalKeyRef: agentRef }),
      /only be signed by a human principal key/,
    );
    assert.equal(mgr.inspectCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Explicit machine ref rejected immediately before inspect/withSigningKey.
    await assert.rejects(
      signAttestationWithHumanKey({ ...baseInput, principalKeyRef: machineRef }),
      /only be signed by a human principal key/,
    );
    assert.equal(mgr.inspectCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Planted human ref whose record does not exist fails closed before withSigningKey.
    const humanKey = generateFakeEd25519Key('owner@example.com');
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_owner' };
    mgr.addKey(humanRef, humanKey, { exists: false });
    await assert.rejects(
      signAttestationWithHumanKey({ ...baseInput, origin: ORIGIN }),
      /no enrolled human signing key/,
    );
    assert.equal(mgr.ensureCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Enrolled human key + invalid input fails validation BEFORE calling withSigningKey.
    mgr.addKey(humanRef, humanKey, { exists: true });
    await assert.rejects(
      signAttestationWithHumanKey({ ...baseInput, origin: ORIGIN, kind: 'owenloop.forged.v1' }),
      RangeError,
    );
    assert.equal(mgr.ensureCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);
  } finally {
    mgr.cleanup();
  }
});

// ---- Unit tests: negative verification, tamper, & verify-before-parse --------

test('verifyAttestation rejects missing trust roots, bad signatures before parse, non-canonical bytes, forbidden keys, wrong payloadType, and mismatched/contradictory expectations', async () => {
  const mgr = makeFakeKeyManager();
  const home = mkdtempSync(join(tmpdir(), 'owenloop-ambient-home-'));
  try {
    const ownerKey = generateFakeEd25519Key('owner@example.com');
    const otherKey = generateFakeEd25519Key('other@example.com');
    const ownerKeyPath = mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, ownerKey);
    const otherKeyPath = mgr.addKey({ origin: OTHER_ORIGIN, kind: 'human', id: 'usr_other' }, otherKey);

    // Plant ambient ~/.owenloop/allowed_signers containing ownerKey to prove it is NEVER consulted.
    mkdirSync(join(home, '.owenloop'), { recursive: true });
    writeFileSync(join(home, '.owenloop', 'allowed_signers'), `owner@example.com ${ownerKey.pubLine}\n`);

    const signed = await signAttestationWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      kind: SAMPLE_KIND,
      subject: { env: 'prod', version: 2 },
      workflowId: WORKFLOW_ID,
      gate: 'releaseGate',
      sshProcess: mgr.sshProcess,
    });

    // 1. No explicit allowedSignersText or allowedPublicKeys => unverifiable.
    const noTrust = await verifyAttestation({ envelope: signed.envelope }, { sshProcess: mgr.sshProcess });
    assert.equal(noTrust.kind, 'unverifiable');
    assert.match(noTrust.reason, /explicit allowedSignersText or allowedPublicKeys is required/);

    // 2. Non-Ed25519 allowed public key => unverifiable.
    const nonEd = await verifyAttestation(
      {
        envelope: signed.envelope,
        allowedPublicKeys: ['ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7fakekey'],
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(nonEd.kind, 'unverifiable');

    // 3. Key mismatch => invalid.
    const wrongKey = await verifyAttestation(
      { envelope: signed.envelope, allowedPublicKeys: [otherKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(wrongKey.kind, 'invalid');
    assert.match(wrongKey.reason, /could not be verified by an allowed signer/);

    // 4. Verify-before-parse: malformed JSON and oversized payload signed by UNTRUSTED key fail on signature, not parse/size.
    const untrustedSigner = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: otherKeyPath,
      process: mgr.sshProcess,
    });
    const { envelope: badJsonUntrusted } = await dsseSignAttestation(Buffer.from('not-json{'), untrustedSigner);
    const beforeParse = await verifyAttestation(
      { envelope: badJsonUntrusted, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(beforeParse.kind, 'invalid');
    assert.match(beforeParse.reason, /could not be verified by an allowed signer/);

    const { envelope: hugeUntrusted } = await dsseSignAttestation(
      Buffer.alloc(MAX_ATTESTATION_RECORD_BYTES + 100, 0x78),
      untrustedSigner,
    );
    const hugeBeforeParse = await verifyAttestation(
      { envelope: hugeUntrusted, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(hugeBeforeParse.kind, 'invalid');
    assert.match(hugeBeforeParse.reason, /could not be verified by an allowed signer/);

    // 5. Post-sign payload tamper => invalid.
    const tampered: DsseEnvelope = {
      ...signed.envelope,
      payload: encodeBase64(Buffer.from(canonicalValueBytes({ ...signed.record, subject: { env: 'staging', version: 2 } }))),
    };
    const tamperedRes = await verifyAttestation(
      { envelope: tampered, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(tamperedRes.kind, 'invalid');

    // 6. All expected predicates & contradictions.
    for (const [label, expected] of [
      ['kind', { kind: 'acme.other.v1' }],
      ['workflowId', { workflowId: 'wf_ffffffffffffffffffffffff' }],
      ['gate', { gate: 'otherGate' }],
      ['subjectDigest', { subjectDigest: '0'.repeat(64) }],
      ['bad subjectDigest', { subjectDigest: 'not-hex' }],
      ['subject', { subject: { env: 'staging', version: 2 } }],
      ['forbidWorkflowId', { forbidWorkflowId: true }],
      ['require+forbid contradiction', { requireWorkflowId: true, forbidWorkflowId: true }],
      ['forbid+workflowId contradiction', { forbidWorkflowId: true, workflowId: WORKFLOW_ID }],
    ] as const) {
      const res = await verifyAttestation(
        { envelope: signed.envelope, allowedPublicKeys: [ownerKey.pubLine], expected },
        { sshProcess: mgr.sshProcess },
      );
      assert.equal(res.kind, 'invalid', `expected.${label} must fail`);
    }

    // 6b. Signed record without workflowId satisfies forbidWorkflowId and fails requireWorkflowId.
    const noWfSigned = await signAttestationWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      kind: SAMPLE_KIND,
      subject: { env: 'dev' },
      sshProcess: mgr.sshProcess,
    });
    const forbidOk = await verifyAttestation(
      { envelope: noWfSigned.envelope, allowedPublicKeys: [ownerKey.pubLine], expected: { forbidWorkflowId: true } },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(forbidOk.kind, 'verified');
    const requireFail = await verifyAttestation(
      { envelope: noWfSigned.envelope, allowedPublicKeys: [ownerKey.pubLine], expected: { requireWorkflowId: true } },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(requireFail.kind, 'invalid');
    assert.match(requireFail.reason, /missing required workflowId/);

    // 7. Signed by ALLOWED ownerKey with semantic/security defects.
    const ownerSigner = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: ownerKeyPath,
      process: mgr.sshProcess,
    });

    // 7a. attesterKeyId mismatch
    const wrongAttesterRec: AttestationRecord = { ...signed.record, attesterKeyId: otherKey.descriptor.keyid };
    const { envelope: wrongAttesterEnv } = await signAttestation(wrongAttesterRec, ownerSigner);
    const attesterRes = await verifyAttestation(
      { envelope: wrongAttesterEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(attesterRes.kind, 'invalid');
    assert.match(attesterRes.reason, /does not match record attesterKeyId/);

    // 7b. Extra unknown outer field (additionalProperties: false)
    const { envelope: extraFieldEnv } = await dsseSignAttestation(
      Buffer.from(canonicalValueBytes({ ...signed.record, unexpectedExtra: true })),
      ownerSigner,
    );
    const extraRes = await verifyAttestation(
      { envelope: extraFieldEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(extraRes.kind, 'invalid');
    assert.match(extraRes.reason, /schema/);

    // 7c. Non-canonical JSON (pretty-printed / unsorted keys) signed by allowed key => invalid
    const prettyJsonBytes = Buffer.from(JSON.stringify(signed.record, null, 2), 'utf8');
    const { envelope: prettyEnv } = await dsseSignAttestation(prettyJsonBytes, ownerSigner);
    const prettyRes = await verifyAttestation(
      { envelope: prettyEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(prettyRes.kind, 'invalid');
    assert.match(prettyRes.reason, /not canonical JSON/);

    // 7d. Duplicate JSON keys signed by allowed key => rejected as non-canonical
    const dupKeyJson =
      `{"attestedAt":1,"attestedAt":2,"attester":"usr_owner","attesterKeyId":"${ownerKey.descriptor.keyid}","kind":"${SAMPLE_KIND}","subject":{}}`;
    const { envelope: dupKeyEnv } = await dsseSignAttestation(Buffer.from(dupKeyJson, 'utf8'), ownerSigner);
    const dupKeyRes = await verifyAttestation(
      { envelope: dupKeyEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(dupKeyRes.kind, 'invalid');
    assert.match(dupKeyRes.reason, /not canonical JSON/);

    // 7e. __proto__ key inside signed subject => invalid
    const protoSubjectJson =
      `{"attestedAt":1,"attester":"usr_owner","attesterKeyId":"${ownerKey.descriptor.keyid}","kind":"${SAMPLE_KIND}","subject":{"__proto__":{"polluted":true}}}`;
    const { envelope: protoEnv } = await dsseSignAttestation(Buffer.from(protoSubjectJson, 'utf8'), ownerSigner);
    const protoRes = await verifyAttestation(
      { envelope: protoEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(protoRes.kind, 'invalid');
    assert.match(protoRes.reason, /forbidden property '__proto__'/);

    // 7f. Reserved owenloop. kind signed directly => invalid
    const { envelope: reservedKindEnv } = await dsseSignAttestation(
      Buffer.from(canonicalValueBytes({ ...signed.record, kind: 'owenloop.forged.v1' })),
      ownerSigner,
    );
    const reservedKindRes = await verifyAttestation(
      { envelope: reservedKindEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(reservedKindRes.kind, 'invalid');

    // 7g. Wrong payloadType (PAYLOAD_TYPE_PUBLICATION and unregistered type)
    const validRecordBytes = Buffer.from(canonicalValueBytes(signed.record));
    const { envelope: wrongTypeEnv } = await dsseSignPublication(validRecordBytes, ownerSigner);
    const wrongTypeRes = await verifyAttestation(
      { envelope: wrongTypeEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(wrongTypeRes.kind, 'invalid');
    assert.match(wrongTypeRes.reason, /payload type mismatch/);

    const { envelope: evilTypeEnv } = await dsseSignEnvelope('application/vnd.evil.v1+json', validRecordBytes, ownerSigner);
    const evilTypeRes = await verifyAttestation(
      { envelope: evilTypeEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(evilTypeRes.kind, 'invalid');
    assert.match(evilTypeRes.reason, /payload type mismatch/);
  } finally {
    mgr.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- CLI round-trip tests (hermetic via CliIO.sshProcess) --------------------

test('CLI attest (--subject, --subject-file, --subject-file -, --output) and verify-attestation round-trip offline', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@example.com');
    const otherKey = generateFakeEd25519Key('other@example.com');
    const humanRef: PrincipalKeyRef = { origin: OTHER_ORIGIN, kind: 'human', id: 'usr_owner_cli' };
    mgr.addKey(humanRef, humanKey);

    // Bind project to ORIGIN, but pass --hub OTHER_ORIGIN offline (resolvePublishingHub allows override).
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    // Plant ambient ~/.owenloop/allowed_signers to prove verify-attestation ignores it when no trust flag is passed.
    const configDir = join(t.home, '.owenloop');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'allowed_signers'), `owner@example.com ${humanKey.pubLine}\n`);

    const outputPath = join(t.cwd, 'release.attestation.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };
    const subjectObj = { release: '2026.12.28', env: 'production', replicas: 3 };

    const attestCode = await mainAsync(
      [
        'attest',
        '--hub',
        OTHER_ORIGIN,
        '--kind',
        SAMPLE_KIND,
        '--subject',
        JSON.stringify(subjectObj),
        '--workflow',
        WORKFLOW_ID,
        '--output',
        outputPath,
      ],
      io,
    );
    assert.equal(attestCode, 0, t.err.join('\n'));
    assert.equal(existsSync(outputPath), true);
    const attestJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(attestJson.ok, true);
    assert.equal(attestJson.output, outputPath);
    assert.equal(attestJson.attesterKeyId, humanKey.descriptor.keyid);
    assert.equal(attestJson.attester, 'usr_owner_cli');
    assert.equal(attestJson.subjectDigest, valueDigestHex(subjectObj));
    assert.equal(mgr.ensureCalls, 0);

    // Verify with --allowed-key inline line and matching expectations.
    t.out.length = 0;
    t.err.length = 0;
    const verifyKeyCode = await mainAsync(
      [
        'verify-attestation',
        outputPath,
        '--allowed-key',
        humanKey.pubLine,
        '--kind',
        SAMPLE_KIND,
        '--workflow',
        WORKFLOW_ID,
        '--subject-digest',
        String(attestJson.subjectDigest),
      ],
      io,
    );
    assert.equal(verifyKeyCode, 0, t.err.join('\n'));
    const verifiedJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(verifiedJson.ok, true);
    assert.equal(verifiedJson.kind, 'verified');
    assert.equal(verifiedJson.attesterKeyId, humanKey.descriptor.keyid);
    assert.equal(verifiedJson.subjectDigest, attestJson.subjectDigest);

    // Sign via --subject-file (regular file) and verify via --allowed-signers + stdin '-'.
    const subjectFilePath = join(t.cwd, 'subject.json');
    writeFileSync(subjectFilePath, JSON.stringify({ replicas: 3, env: 'production', release: '2026.12.28' }));
    t.out.length = 0;
    t.err.length = 0;
    const fileCode = await mainAsync(
      ['attest', '--hub', OTHER_ORIGIN, '--kind', SAMPLE_KIND, '--subject-file', subjectFilePath],
      io,
    );
    assert.equal(fileCode, 0, t.err.join('\n'));
    const fileAttestJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(fileAttestJson.subjectDigest, attestJson.subjectDigest);

    // Sign via --subject-file - (stdin).
    t.out.length = 0;
    t.err.length = 0;
    const stdinSubjectCode = await mainAsync(
      ['attest', '--hub', OTHER_ORIGIN, '--kind', SAMPLE_KIND, '--subject-file', '-'],
      { ...io, readStdin: async () => JSON.stringify(subjectObj) },
    );
    assert.equal(stdinSubjectCode, 0, t.err.join('\n'));
    const stdinAttestJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(stdinAttestJson.subjectDigest, attestJson.subjectDigest);

    // Verify with --allowed-signers file and stdin '-'.
    const signersFile = join(t.cwd, 'ci-allowed-signers');
    writeFileSync(signersFile, `owner@example.com ${humanKey.pubLine}\n`);
    const envelopeText = readFileSync(outputPath, 'utf8');
    t.out.length = 0;
    t.err.length = 0;
    const verifyStdinCode = await mainAsync(
      ['verify-attestation', '-', '--allowed-signers', signersFile, '--kind', SAMPLE_KIND],
      { ...io, readStdin: async () => envelopeText },
    );
    assert.equal(verifyStdinCode, 0, t.err.join('\n'));
    assert.equal((JSON.parse(t.out.join('\n')) as Record<string, unknown>).kind, 'verified');

    // Verify with .pub file path via --allowed-key.
    const pubFile = join(t.cwd, 'owner.pub');
    writeFileSync(pubFile, `${humanKey.pubLine}\n`);
    t.out.length = 0;
    t.err.length = 0;
    const verifyPubFileCode = await mainAsync(
      ['verify-attestation', outputPath, '--allowed-key', pubFile],
      io,
    );
    assert.equal(verifyPubFileCode, 0, t.err.join('\n'));

    // Missing both --allowed-signers and --allowed-key fails closed even with ambient ~/.owenloop/allowed_signers.
    t.out.length = 0;
    t.err.length = 0;
    const noTrustCode = await mainAsync(['verify-attestation', outputPath], io);
    assert.equal(noTrustCode, 1);
    const noTrustJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(noTrustJson.ok, false);
    assert.equal(noTrustJson.kind, 'unverifiable');

    // Wrong allowed key exits 1 with kind: 'invalid'.
    t.out.length = 0;
    t.err.length = 0;
    const wrongKeyCode = await mainAsync(
      ['verify-attestation', outputPath, '--allowed-key', otherKey.pubLine],
      io,
    );
    assert.equal(wrongKeyCode, 1);
    const wrongKeyJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(wrongKeyJson.ok, false);
    assert.equal(wrongKeyJson.kind, 'invalid');

    // Mismatched --subject-digest expectation exits 1 with kind: 'invalid'.
    t.out.length = 0;
    t.err.length = 0;
    const badDigestCode = await mainAsync(
      ['verify-attestation', outputPath, '--allowed-key', humanKey.pubLine, '--subject-digest', '1'.repeat(64)],
      io,
    );
    assert.equal(badDigestCode, 1);
    assert.equal((JSON.parse(t.out.join('\n')) as Record<string, unknown>).kind, 'invalid');
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('CLI attest --gate enforces resolveStartHub, requires --workflow and human credential (exit 3), and POSTs raw DSSEv1 envelope to /api/provide_input', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@example.com');
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_owner_gate' };
    mgr.addKey(humanRef, humanKey);

    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    const { fetch, calls } = routedFetch({
      'POST /api/provide_input': () => ({ status: 200, json: { ok: true } }),
    });
    const io = { ...t.io, fetch, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };
    const commonArgs = ['attest', '--kind', SAMPLE_KIND, '--subject', '{"release":"2026.12.28"}'];

    // 1. --gate without --workflow fails closed with zero signing or network calls.
    let code = await mainAsync([...commonArgs, '--gate', 'humanApproval'], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /--gate requires --workflow/);
    assert.equal(mgr.withSigningKeyCalls, 0);
    assert.equal(calls.length, 0);

    // 2. Cross-hub --hub mismatch under --gate is blocked by resolveStartHub.
    t.err.length = 0;
    code = await mainAsync(
      [...commonArgs, '--hub', OTHER_ORIGIN, '--workflow', WORKFLOW_ID, '--gate', 'humanApproval'],
      io,
    );
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /bound to/);
    assert.equal(mgr.withSigningKeyCalls, 0);
    assert.equal(calls.length, 0);

    // 3. Missing human credential under --gate exits 3 before signing or POST.
    t.err.length = 0;
    code = await mainAsync([...commonArgs, '--workflow', WORKFLOW_ID, '--gate', 'humanApproval'], io);
    assert.equal(code, 3);
    assert.match(t.err.join('\n'), /no human credential/);
    assert.equal(mgr.withSigningKeyCalls, 0);
    assert.equal(calls.length, 0);

    // 4. With human credential present, signs, self-verifies, stamps workflowId+gate, and POSTs raw DSSEv1 envelope.
    t.store.set(kcHuman(ORIGIN), JSON.stringify(HUMAN_CRED));
    t.out.length = 0;
    t.err.length = 0;
    code = await mainAsync([...commonArgs, '--workflow', WORKFLOW_ID, '--gate', 'humanApproval'], io);
    assert.equal(code, 0, t.err.join('\n'));
    assert.equal(calls.length, 1);
    const postCall = calls[0]!;
    assert.equal(postCall.method, 'POST');
    assert.equal(postCall.pathname, '/api/provide_input');
    assert.equal(postCall.authorization, `Bearer ${HUMAN_CRED.accessToken}`);

    const posted = JSON.parse(postCall.body!) as { workflow: string; name: string; value: DsseEnvelope };
    assert.equal(posted.workflow, WORKFLOW_ID);
    assert.equal(posted.name, 'humanApproval');
    assert.deepEqual(Object.keys(posted.value).sort(), ['payload', 'payloadType', 'signatures']);
    assert.equal(posted.value.payloadType, PAYLOAD_TYPE_ATTESTATION);

    const verifiedPosted = await verifyAttestation(
      {
        envelope: posted.value,
        allowedPublicKeys: [humanKey.pubLine],
        expected: {
          kind: SAMPLE_KIND,
          workflowId: WORKFLOW_ID,
          gate: 'humanApproval',
          subject: { release: '2026.12.28' },
        },
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(verifiedPosted.kind, 'verified');

    const stdoutJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(stdoutJson.ok, true);
    assert.equal(stdoutJson.hub, ORIGIN);
    assert.equal(stdoutJson.workflow, WORKFLOW_ID);
    assert.equal(stdoutJson.provided, 'humanApproval');
    assert.equal(stdoutJson.attester, 'usr_owner_gate');
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('CLI attest self-verification failure blocks both --output disk write and Hub POST', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@example.com');
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, humanKey);
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });
    t.store.set(kcHuman(ORIGIN), JSON.stringify(HUMAN_CRED));

    const { fetch, calls } = routedFetch({
      'POST /api/provide_input': () => ({ status: 200, json: { ok: true } }),
    });
    const outputPath = join(t.cwd, 'must-not-write.dsse');
    const failingVerifyProcess = makeFakeSshProcess(mgr.keysByPath, { failVerify: true });

    const code = await mainAsync(
      [
        'attest',
        '--kind',
        SAMPLE_KIND,
        '--subject',
        '{"release":"1.0.0"}',
        '--workflow',
        WORKFLOW_ID,
        '--gate',
        'humanApproval',
        '--output',
        outputPath,
      ],
      { ...t.io, fetch, principalKeys: mgr.keys, sshProcess: failingVerifyProcess },
    );
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /owenloop attest: self-verification failed/);
    assert.equal(existsSync(outputPath), false, '--output must not be written when self-verification fails');
    assert.equal(calls.length, 0, 'Hub POST must not fire when self-verification fails');
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('CLI attest and verify-attestation reject bad subject inputs, missingOptionValues, symlinks, and missing human keys with zero side effects', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@example.com');
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });
    const outputPath = join(t.cwd, 'should-not-exist.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };

    // Mutual exclusion: neither --subject nor --subject-file
    let code = await mainAsync(['attest', '--kind', SAMPLE_KIND, '--output', outputPath], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /supply exactly one of --subject or --subject-file/);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Mutual exclusion: both --subject and --subject-file
    const subjectFile = join(t.cwd, 'subj.json');
    writeFileSync(subjectFile, '{"a":1}');
    t.err.length = 0;
    code = await mainAsync(
      ['attest', '--kind', SAMPLE_KIND, '--subject', '{"a":1}', '--subject-file', subjectFile],
      io,
    );
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /supply exactly one of --subject or --subject-file/);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Non-object JSON in --subject
    t.err.length = 0;
    code = await mainAsync(['attest', '--kind', SAMPLE_KIND, '--subject', '[1,2,3]'], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /plain JSON object/);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Prototype pollution in --subject
    t.err.length = 0;
    code = await mainAsync(['attest', '--kind', SAMPLE_KIND, '--subject', '{"__proto__":{"x":1}}'], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /forbidden property '__proto__'/);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Symlinked --subject-file refused before signing
    const symlinkSubject = join(t.cwd, 'subj-link.json');
    symlinkSync(subjectFile, symlinkSubject);
    t.err.length = 0;
    code = await mainAsync(['attest', '--kind', SAMPLE_KIND, '--subject-file', symlinkSubject], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /owenloop attest: subject file .* is a symlink/);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Missing option value for --kind
    t.err.length = 0;
    code = await mainAsync(['attest', '--kind', '--subject', '{"a":1}', '--output', outputPath], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /missing value for option.*--kind/);
    assert.equal(existsSync(outputPath), false);

    // Missing human key writes zero output file and never calls ensure().
    t.err.length = 0;
    code = await mainAsync(['attest', '--kind', SAMPLE_KIND, '--subject', '{"a":1}', '--output', outputPath], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /no enrolled human signing key/);
    assert.equal(existsSync(outputPath), false);
    assert.equal(mgr.ensureCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Symlink --output target is refused BEFORE signing.
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, humanKey);
    const realFile = join(t.cwd, 'real.txt');
    const symlinkTarget = join(t.cwd, 'link.dsse');
    writeFileSync(realFile, 'untouched');
    symlinkSync(realFile, symlinkTarget);
    t.err.length = 0;
    code = await mainAsync(['attest', '--kind', SAMPLE_KIND, '--subject', '{"a":1}', '--output', symlinkTarget], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /owenloop attest: output .* is a symlink/);
    assert.equal(readFileSync(realFile, 'utf8'), 'untouched');
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Directory --output target is refused BEFORE signing with attest prefix.
    const dirTarget = join(t.cwd, 'output-dir');
    mkdirSync(dirTarget);
    t.err.length = 0;
    code = await mainAsync(['attest', '--kind', SAMPLE_KIND, '--subject', '{"a":1}', '--output', dirTarget], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /owenloop attest: output .* is not a regular file/);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // verify-attestation rejects missingOptionValues before reading files.
    t.err.length = 0;
    code = await mainAsync(['verify-attestation', realFile, '--allowed-key'], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /missing value for option.*--allowed-key/);
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('regression: verifyAttestation rejects comment, wildcard, negation, and metacharacter principals in allowedPublicKeys even alongside another valid key', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const ownerKey = generateFakeEd25519Key('owner@example.com');
    const secondKey = generateFakeEd25519Key('second@example.com');
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, ownerKey);

    const signed = await signAttestationWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      kind: SAMPLE_KIND,
      subject: { ok: true },
      sshProcess: mgr.sshProcess,
    });

    const badPrincipals = [
      '#owner',
      '!owner',
      'owner*',
      '*',
      'owner?',
      'owner"quote',
      "owner'quote",
      'owner\\escape',
      'owner with space',
      'owner,second',
    ];
    for (const principal of badPrincipals) {
      const verdict = await verifyAttestation(
        {
          envelope: signed.envelope,
          allowedPublicKeys: [
            { principal: 'valid-owner', publicKey: secondKey.pubLine },
            { principal, publicKey: ownerKey.pubLine },
          ],
        },
        { sshProcess: mgr.sshProcess },
      );
      assert.equal(verdict.kind, 'unverifiable', `principal ${JSON.stringify(principal)} must return unverifiable`);
      assert.match(verdict.reason, /invalid principal/);
    }
  } finally {
    mgr.cleanup();
  }
});

test('regression: attest self-verification succeeds when PrincipalKeyRef.id contains spaces, commas, #, or wildcards', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@example.com');
    const specialId = '#owner with spaces, *special*!';
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: specialId }, humanKey);
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    const outputPath = join(t.cwd, 'special-id.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };
    const code = await mainAsync(
      ['attest', '--kind', SAMPLE_KIND, '--subject', '{"checked":true}', '--output', outputPath],
      io,
    );
    assert.equal(code, 0, t.err.join('\n'));
    const parsed = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.attester, specialId);
    assert.equal(existsSync(outputPath), true);
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('regression: verify-attestation --allowed-key rejects multi-line key files/inputs and reports --allowed-key on missing or symlinked files', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const ownerKey = generateFakeEd25519Key('owner@example.com');
    const extraKey = generateFakeEd25519Key('extra@example.com');
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, ownerKey);
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    const attestationPath = join(t.cwd, 'attestation.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };
    const attestCode = await mainAsync(
      ['attest', '--kind', SAMPLE_KIND, '--subject', '{"checked":true}', '--output', attestationPath],
      io,
    );
    assert.equal(attestCode, 0, t.err.join('\n'));

    // Multi-line .pub file fails closed as unverifiable.
    const multiLinePub = join(t.cwd, 'multi.pub');
    writeFileSync(multiLinePub, `${ownerKey.pubLine}\n${extraKey.pubLine}\n`);
    t.out.length = 0;
    t.err.length = 0;
    let code = await mainAsync(['verify-attestation', attestationPath, '--allowed-key', multiLinePub], io);
    assert.equal(code, 1);
    const multiFileJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(multiFileJson.ok, false);
    assert.equal(multiFileJson.kind, 'unverifiable');
    assert.match(String(multiFileJson.reason), /exactly one OpenSSH public key line/);

    // Inline multi-line --allowed-key fails closed as unverifiable.
    t.out.length = 0;
    t.err.length = 0;
    code = await mainAsync(
      ['verify-attestation', attestationPath, '--allowed-key', `${ownerKey.pubLine}\n${extraKey.pubLine}`],
      io,
    );
    assert.equal(code, 1);
    const multiInlineJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(multiInlineJson.ok, false);
    assert.equal(multiInlineJson.kind, 'unverifiable');
    assert.match(String(multiInlineJson.reason), /exactly one OpenSSH public key line/);

    // Missing --allowed-key file fails closed naming --allowed-key.
    t.out.length = 0;
    t.err.length = 0;
    const missingPub = join(t.cwd, 'missing.pub');
    code = await mainAsync(['verify-attestation', attestationPath, '--allowed-key', missingPub], io);
    assert.equal(code, 1);
    const missingErr = t.err.join('\n');
    assert.match(missingErr, /owenloop verify-attestation: --allowed-key file .* does not exist/);
    assert.doesNotMatch(missingErr, /--key\b|enrollment key/);

    // Symlinked --allowed-key file fails closed naming --allowed-key.
    const singlePub = join(t.cwd, 'single.pub');
    writeFileSync(singlePub, `${ownerKey.pubLine}\n`);
    const symlinkPub = join(t.cwd, 'symlink.pub');
    symlinkSync(singlePub, symlinkPub);
    t.out.length = 0;
    t.err.length = 0;
    code = await mainAsync(['verify-attestation', attestationPath, '--allowed-key', symlinkPub], io);
    assert.equal(code, 1);
    const symlinkErr = t.err.join('\n');
    assert.match(symlinkErr, /owenloop verify-attestation: --allowed-key file .* is a symlink/);
    assert.doesNotMatch(symlinkErr, /enrollment key/);
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('removed domain-specific legacy commands are absent from CLI registries and fail as unknown commands', async () => {
  const t = makeIo();
  try {
    const legacySignCmd = ['approve', 'pr'].join('-');
    const legacyVerifyCmd = ['verify', 'pr', 'approval'].join('-');

    assert.equal(COMMAND_OPTIONS.has('attest'), true);
    assert.equal(COMMAND_OPTIONS.has('verify-attestation'), true);
    assert.equal(ASYNC_COMMANDS.has('attest'), true);
    assert.equal(ASYNC_COMMANDS.has('verify-attestation'), true);

    assert.equal(COMMAND_OPTIONS.has(legacySignCmd), false);
    assert.equal(COMMAND_OPTIONS.has(legacyVerifyCmd), false);
    assert.equal(ASYNC_COMMANDS.has(legacySignCmd), false);
    assert.equal(ASYNC_COMMANDS.has(legacyVerifyCmd), false);

    // Help / USAGE output advertises attest & verify-attestation, never removed legacy verbs.
    const helpCode = await mainAsync(['help'], t.io);
    assert.equal(helpCode, 0);
    const usageText = t.out.join('\n');
    assert.match(usageText, /\battest\b/);
    assert.match(usageText, /\bverify-attestation\b/);
    assert.equal(usageText.includes(legacySignCmd), false);
    assert.equal(usageText.includes(legacyVerifyCmd), false);

    for (const cmd of [legacySignCmd, legacyVerifyCmd]) {
      t.out.length = 0;
      t.err.length = 0;
      const code = await mainAsync([cmd], t.io);
      assert.equal(code, 1);
      assert.match(t.err.join('\n'), /unknown command/i);
    }
  } finally {
    cleanupIo(t);
  }
});

// ---- Real OpenSSH ssh-keygen -Y interop round-trip ---------------------------

test('interop: real OpenSSH attest and verify-attestation round-trip via PrincipalKeyManager', { skip: SSH_SKIP }, async () => {
  const t = makeIo({ env: { OWENLOOP_NO_KEYCHAIN: '1' } });
  try {
    const keys = new PrincipalKeyManager({ env: t.io.env });
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_real_owner' };
    const ensured = await keys.ensure(humanRef);

    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });
    const outputPath = join(t.cwd, 'real-attestation.dsse');
    const subjectObj = { release: '2026.12.28-rc1', environment: 'production' };

    // No sshProcess mock — exercises stock OpenSSH ssh-keygen -Y sign & verify end-to-end.
    const attestCode = await mainAsync(
      [
        'attest',
        '--kind',
        SAMPLE_KIND,
        '--subject',
        JSON.stringify(subjectObj),
        '--output',
        outputPath,
      ],
      { ...t.io, principalKeys: keys },
    );
    assert.equal(attestCode, 0, t.err.join('\n'));
    assert.equal(existsSync(outputPath), true);
    const attestOut = JSON.parse(t.out.join('\n')) as Record<string, unknown>;

    t.out.length = 0;
    t.err.length = 0;
    const verifyCode = await mainAsync(
      [
        'verify-attestation',
        outputPath,
        '--allowed-key',
        ensured.publicKey.openSshPublicKey,
        '--kind',
        SAMPLE_KIND,
        '--subject-digest',
        String(attestOut.subjectDigest),
      ],
      t.io,
    );
    assert.equal(verifyCode, 0, t.err.join('\n'));
    const verified = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(verified.ok, true);
    assert.equal(verified.kind, 'verified');
    assert.equal(verified.attesterKeyId, ensured.publicKey.keyid);
    assert.equal(verified.subjectDigest, valueDigestHex(subjectObj));

    // Tamper subject in the real DSSE file and confirm real OpenSSH rejects it.
    const rawEnv = JSON.parse(readFileSync(outputPath, 'utf8')) as DsseEnvelope;
    const rawRec = JSON.parse(Buffer.from(rawEnv.payload, 'base64').toString('utf8')) as Record<string, unknown>;
    rawRec.subject = { release: 'tampered', environment: 'production' };
    const tamperedPath = join(t.cwd, 'tampered.dsse');
    writeFileSync(
      tamperedPath,
      JSON.stringify({ ...rawEnv, payload: encodeBase64(Buffer.from(canonicalValueBytes(rawRec))) }),
    );
    t.out.length = 0;
    t.err.length = 0;
    const tamperedCode = await mainAsync(
      ['verify-attestation', tamperedPath, '--allowed-key', ensured.publicKey.openSshPublicKey],
      t.io,
    );
    assert.equal(tamperedCode, 1);
    assert.equal((JSON.parse(t.out.join('\n')) as Record<string, unknown>).kind, 'invalid');
  } finally {
    cleanupIo(t);
  }
});
