/**
 * Human-signed PR approvals (`owenloop-pr-approval.v1`) — unit and CLI tests.
 *
 * Two test layers:
 *   1. Hermetic tests using a real Ed25519 `node:crypto` + SSHSIG-formatted
 *      `SshProcessAdapter` seam (runs on every host, even without `ssh-keygen -Y`).
 *   2. Real OpenSSH `ssh-keygen -Y` interop round-trip tests (skipped only when
 *      the host lacks `ssh-keygen -Y`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mainAsync } from '../src/cli.ts';
import {
  DSSE_SSH_NAMESPACE,
  PAYLOAD_TYPE_PR_APPROVAL,
  PAYLOAD_TYPE_PUBLICATION,
  PrincipalKeyManager,
  buildPrApprovalRecord,
  canonicalValueBytes,
  createSshSigner,
  dsseSignEnvelope,
  dsseSignPrApproval,
  dsseSignPublication,
  encodeBase64,
  normalizeProtectedPaths,
  parseAllowedSigners,
  publicKeyDescriptor,
  signPrApprovalRecord,
  signPrApprovalWithHumanKey,
  validateProtectedPath,
  verifyPrApproval,
} from '../src/index.ts';
import type {
  DsseEnvelope,
  HumanSigningKeyStore,
  PrApprovalRecord,
  PrincipalKeyRef,
  PublicKeyDescriptor,
  SshProcessAdapter,
} from '../src/index.ts';
import { hubBindingPath, writeHubBinding } from '../src/hub.ts';
import type { Credential } from '../src/hub.ts';
import { kcHuman, makeIo, routedFetch } from './hubkit.ts';

const ORIGIN = 'http://127.0.0.1:9';
const OTHER_ORIGIN = 'http://127.0.0.1:10';
const BASE_SHA = '0123456789abcdef0123456789abcdef01234567';
const HEAD_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const TREE_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const WORKFLOW_ID = 'wf_0123456789abcdef01234567';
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

function generateFakeEd25519Key(comment = 'human@test'): FakeEd25519Key {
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

function makeFakeSshProcess(keysByPath: Map<string, FakeEd25519Key>): SshProcessAdapter {
  const signDomainBytes = (namespace: string, message: Buffer): Buffer =>
    Buffer.concat([Buffer.from('SSHSIG'), sshString(namespace), sshString(message)]);

  return {
    probe() {
      return { status: 0, stderr: Buffer.alloc(0) };
    },
    async run(_cmd, args, opts) {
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
        const payload = opts.stdin ?? Buffer.alloc(0);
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
          const ok = cryptoVerify(null, signDomainBytes(namespace, opts.stdin ?? Buffer.alloc(0)), verifyKey, sigPart.value);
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
  sshProcess: SshProcessAdapter;
  ensureCalls: number;
  withSigningKeyCalls: number;
  inspectCalls: number;
  addKey(ref: PrincipalKeyRef, key: FakeEd25519Key, opts?: { exists?: boolean }): string;
  cleanup(): void;
}

function makeFakeKeyManager(): FakeKeyManagerBundle {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-pr-approval-keys-'));
  const keysByPath = new Map<string, FakeEd25519Key>();
  const refs = new Map<string, { ref: PrincipalKeyRef; key: FakeEd25519Key; keyPath: string; exists: boolean }>();
  const refKey = (ref: PrincipalKeyRef): string => `${ref.origin}\u0000${ref.kind}\u0000${ref.id}`;
  const bundle: FakeKeyManagerBundle = {
    ensureCalls: 0,
    withSigningKeyCalls: 0,
    inspectCalls: 0,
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
        throw new Error('ensure() must never be called by PR approval signing');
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

// ---- Unit tests: builder & path hygiene --------------------------------------

test('buildPrApprovalRecord deduplicates and sorts protectedPaths in strict UTF-16 code-unit order', () => {
  const key = generateFakeEd25519Key();
  const record = buildPrApprovalRecord({
    repository: 'typicalday/owenloop',
    pullRequest: 77,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    treeSha: TREE_SHA,
    // 'B/file' < 'a/file' in UTF-16 code-unit order (0x42 < 0x61), unlike localeCompare.
    protectedPaths: ['src/cli.ts', 'a/file.ts', 'B/file.ts', 'src/cli.ts', '.github/workflows/ci.yml'],
    reasons: ['Reviewed security-sensitive changes.'],
    approvedBy: 'usr_owner',
    attesterKeyId: key.descriptor.keyid,
    approvedAt: 1785800000000,
    workflowId: WORKFLOW_ID,
  });

  assert.deepEqual(record.protectedPaths, [
    '.github/workflows/ci.yml',
    'B/file.ts',
    'a/file.ts',
    'src/cli.ts',
  ]);
  assert.equal(record.workflowId, WORKFLOW_ID);

  // Without workflowId, the key is omitted from canonical JSON.
  const withoutWf = buildPrApprovalRecord({
    repository: 'typicalday/owenloop',
    pullRequest: 77,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    treeSha: TREE_SHA,
    protectedPaths: [],
    reasons: ['Approved.'],
    approvedBy: 'usr_owner',
    attesterKeyId: key.descriptor.keyid,
    approvedAt: 0,
  });
  assert.equal('workflowId' in withoutWf, false);
  const canonicalText = Buffer.from(canonicalValueBytes(withoutWf)).toString('utf8');
  assert.equal(canonicalText.includes('"workflowId"'), false);
});

test('validateProtectedPath and buildPrApprovalRecord reject invalid paths and invalid PR inputs', () => {
  const badPaths = [
    '',
    '/leading/slash.ts',
    'trailing/slash/',
    'windows\\path.ts',
    'double//slash.ts',
    '.',
    '..',
    './relative.ts',
    'a/../b.ts',
    'a/./b.ts',
    'control\nchar.ts',
    'nul\0byte.ts',
  ];
  for (const path of badPaths) {
    assert.throws(() => validateProtectedPath(path), RangeError, `rejects path ${JSON.stringify(path)}`);
    assert.throws(() => normalizeProtectedPaths([path]), RangeError);
  }

  const key = generateFakeEd25519Key();
  const base = {
    repository: 'typicalday/owenloop',
    pullRequest: 12,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    treeSha: TREE_SHA,
    protectedPaths: ['src/crypto/dsse.ts'],
    reasons: ['Checked diff.'],
    approvedBy: 'usr_owner',
    attesterKeyId: key.descriptor.keyid,
    approvedAt: 1785800000000,
  };

  assert.throws(() => buildPrApprovalRecord({ ...base, repository: 'noslash' }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, repository: '../owenloop' }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, repository: 'typicalday/.' }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, pullRequest: 0 }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, pullRequest: 1.5 }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, baseSha: 'ABCD'.repeat(10) }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, headSha: '0123456789abcdef' }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, treeSha: 'z'.repeat(40) }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, reasons: [] }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, reasons: ['   '] }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, approvedBy: '  ' }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, approvedBy: 'usr\nowner' }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, attesterKeyId: 'not-a-keyid' }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, approvedAt: -1 }), RangeError);
  assert.throws(() => buildPrApprovalRecord({ ...base, workflowId: 'wf_short' }), RangeError);
});

// ---- Unit tests: human-only signing & fail-closed behavior -------------------

test('signPrApprovalWithHumanKey signs with enrolled human key, never calls ensure(), and verifies cleanly', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const humanKey = generateFakeEd25519Key('owner@typicalday');
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_owner_1' };
    mgr.addKey(humanRef, humanKey);

    const signed = await signPrApprovalWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      repository: 'typicalday/owenloop',
      pullRequest: 101,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      treeSha: TREE_SHA,
      protectedPaths: ['src/cli.ts', '.github/workflows/ci.yml'],
      reasons: ['Verified PR diff and protected paths.'],
      workflowId: WORKFLOW_ID,
      approvedAt: 1785800000123,
      sshProcess: mgr.sshProcess,
    });

    assert.equal(mgr.ensureCalls, 0, 'ensure() must never be called');
    assert.equal(mgr.withSigningKeyCalls, 1);
    assert.equal(signed.envelope.payloadType, PAYLOAD_TYPE_PR_APPROVAL);
    assert.equal(signed.record.approvedBy, 'usr_owner_1');
    assert.equal(signed.record.attesterKeyId, humanKey.descriptor.keyid);
    assert.deepEqual(signed.record.protectedPaths, ['.github/workflows/ci.yml', 'src/cli.ts']);

    // Verify with explicit allowedSignersText.
    const bySigners = await verifyPrApproval(
      {
        envelope: signed.envelope,
        allowedSignersText: `owner@typicalday ${humanKey.pubLine}\n`,
        expected: {
          repository: 'typicalday/owenloop',
          pullRequest: 101,
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          treeSha: TREE_SHA,
          protectedPaths: ['src/cli.ts', '.github/workflows/ci.yml'],
          workflowId: WORKFLOW_ID,
        },
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(bySigners.kind, 'verified');
    if (bySigners.kind === 'verified') {
      assert.equal(bySigners.attesterKeyId, humanKey.descriptor.keyid);
      assert.equal(bySigners.principal, 'owner@typicalday');
      assert.equal(bySigners.payloadDigest, signed.payloadDigest);
      assert.deepEqual(bySigners.record, signed.record);
    }

    // Verify with explicit allowedPublicKeys (bare key string).
    const byKey = await verifyPrApproval(
      {
        envelope: JSON.stringify(signed.envelope),
        allowedPublicKeys: [humanKey.pubLine],
        expected: {
          repository: 'typicalday/owenloop',
          pullRequest: 101,
          headSha: HEAD_SHA,
          treeSha: TREE_SHA,
        },
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(byKey.kind, 'verified');
  } finally {
    mgr.cleanup();
  }
});

test('signPrApprovalWithHumanKey fails closed on missing human key, non-human key refs, and invalid inputs without calling ensure() or withSigningKey()', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const agentKey = generateFakeEd25519Key('agent@typicalday');
    const machineKey = generateFakeEd25519Key('machine@typicalday');
    const agentRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'agent', id: 'agt_1' };
    const machineRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'machine', id: 'local' };
    mgr.addKey(agentRef, agentKey);
    mgr.addKey(machineRef, machineKey);

    const baseInput = {
      keys: mgr.keys,
      repository: 'typicalday/owenloop',
      pullRequest: 55,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      treeSha: TREE_SHA,
      protectedPaths: [],
      reasons: ['Looks good.'],
      sshProcess: mgr.sshProcess,
    };

    // No human key enrolled for origin (even though agent & machine keys exist).
    await assert.rejects(
      signPrApprovalWithHumanKey({ ...baseInput, origin: ORIGIN }),
      /no enrolled human signing key/,
    );
    assert.equal(mgr.ensureCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Explicit agent ref rejected immediately.
    await assert.rejects(
      signPrApprovalWithHumanKey({ ...baseInput, principalKeyRef: agentRef }),
      /only be signed by a human principal key/,
    );
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Explicit machine ref rejected immediately.
    await assert.rejects(
      signPrApprovalWithHumanKey({ ...baseInput, principalKeyRef: machineRef }),
      /only be signed by a human principal key/,
    );
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Planted human ref whose record does not exist fails closed before withSigningKey.
    const humanKey = generateFakeEd25519Key('owner@typicalday');
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_owner' };
    mgr.addKey(humanRef, humanKey, { exists: false });
    await assert.rejects(
      signPrApprovalWithHumanKey({ ...baseInput, origin: ORIGIN }),
      /no enrolled human signing key/,
    );
    assert.equal(mgr.ensureCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Enrolled human key + invalid input fails validation BEFORE calling withSigningKey.
    mgr.addKey(humanRef, humanKey, { exists: true });
    await assert.rejects(
      signPrApprovalWithHumanKey({ ...baseInput, origin: ORIGIN, headSha: 'not-a-sha' }),
      RangeError,
    );
    assert.equal(mgr.ensureCalls, 0);
    assert.equal(mgr.withSigningKeyCalls, 0);
  } finally {
    mgr.cleanup();
  }
});

// ---- Unit tests: negative verification, tamper, and verify-before-schema -----

test('verifyPrApproval rejects missing explicit trust roots, wrong keys, tampered fields, extra fields, unsorted paths, and wrong payloadType', async () => {
  const mgr = makeFakeKeyManager();
  const home = mkdtempSync(join(tmpdir(), 'owenloop-ambient-home-'));
  try {
    const ownerKey = generateFakeEd25519Key('owner@typicalday');
    const otherKey = generateFakeEd25519Key('other@typicalday');
    const ownerRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_owner' };
    const ownerKeyPath = mgr.addKey(ownerRef, ownerKey);
    const otherKeyPath = mgr.addKey({ origin: OTHER_ORIGIN, kind: 'human', id: 'usr_other' }, otherKey);

    // Plant an ambient ~/.owenloop/allowed_signers containing the owner key to prove it is NEVER consulted.
    mkdirSync(join(home, '.owenloop'), { recursive: true });
    writeFileSync(join(home, '.owenloop', 'allowed_signers'), `owner@typicalday ${ownerKey.pubLine}\n`);

    const signed = await signPrApprovalWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      repository: 'typicalday/owenloop',
      pullRequest: 88,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      treeSha: TREE_SHA,
      protectedPaths: ['.github/workflows/ci.yml', 'src/crypto/pr-approval.ts'],
      reasons: ['Reviewed carefully.'],
      workflowId: WORKFLOW_ID,
      sshProcess: mgr.sshProcess,
    });

    // 1. No explicit allowedSignersText or allowedPublicKeys => unverifiable.
    const noTrust = await verifyPrApproval({ envelope: signed.envelope }, { sshProcess: mgr.sshProcess });
    assert.equal(noTrust.kind, 'unverifiable');
    assert.match(noTrust.reason, /explicit allowedSignersText or allowedPublicKeys is required/);

    // 2. Non-Ed25519 allowed public key => unverifiable.
    const nonEd = await verifyPrApproval(
      {
        envelope: signed.envelope,
        allowedPublicKeys: ['ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7fakekey'],
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(nonEd.kind, 'unverifiable');

    // 3. Key mismatch (signed by ownerKey, verified only against otherKey) => invalid.
    const wrongKey = await verifyPrApproval(
      {
        envelope: signed.envelope,
        allowedPublicKeys: [otherKey.pubLine],
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(wrongKey.kind, 'invalid');
    assert.match(wrongKey.reason, /could not be verified by an allowed signer/);

    // 4. Verify-before-schema: malformed payload signed by UNTRUSTED key fails on signature, not JSON parse.
    const untrustedSigner = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: otherKeyPath,
      process: mgr.sshProcess,
    });
    const { envelope: badPayloadUntrusted } = await dsseSignPrApproval(Buffer.from('not-json{'), untrustedSigner);
    const beforeSchema = await verifyPrApproval(
      {
        envelope: badPayloadUntrusted,
        allowedPublicKeys: [ownerKey.pubLine],
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(beforeSchema.kind, 'invalid');
    assert.match(beforeSchema.reason, /could not be verified by an allowed signer/);

    // 5. Post-sign tamper of headSha, treeSha, protectedPaths (payload altered without re-signing) => invalid.
    const mutatePayload = (mutate: (rec: Record<string, unknown>) => void): DsseEnvelope => {
      const clone: Record<string, unknown> = structuredClone(signed.record) as unknown as Record<string, unknown>;
      mutate(clone);
      return {
        ...signed.envelope,
        payload: encodeBase64(Buffer.from(canonicalValueBytes(clone))),
      };
    };

    for (const [label, tampered] of [
      ['headSha', mutatePayload((r) => { r.headSha = '1'.repeat(40); })],
      ['treeSha', mutatePayload((r) => { r.treeSha = '2'.repeat(40); })],
      ['protectedPaths', mutatePayload((r) => { r.protectedPaths = ['src/cli.ts']; })],
    ] as const) {
      const res = await verifyPrApproval(
        { envelope: tampered, allowedPublicKeys: [ownerKey.pubLine] },
        { sshProcess: mgr.sshProcess },
      );
      assert.equal(res.kind, 'invalid', `tampered ${label} must fail verification`);
    }

    // 6. Expectation mismatches on a validly signed envelope => invalid.
    for (const [label, expected] of [
      ['repository', { repository: 'other/repo' }],
      ['pullRequest', { pullRequest: 89 }],
      ['baseSha', { baseSha: 'a'.repeat(40) }],
      ['headSha', { headSha: 'b'.repeat(40) }],
      ['treeSha', { treeSha: 'c'.repeat(40) }],
      ['protectedPaths', { protectedPaths: ['.github/workflows/ci.yml'] }],
      ['workflowId', { workflowId: 'wf_ffffffffffffffffffffffff' }],
    ] as const) {
      const res = await verifyPrApproval(
        { envelope: signed.envelope, allowedPublicKeys: [ownerKey.pubLine], expected },
        { sshProcess: mgr.sshProcess },
      );
      assert.equal(res.kind, 'invalid', `mismatched expected.${label} must fail`);
    }

    // 7. Signed by allowed ownerKey, but payload carries wrong attesterKeyId, extra field, unsorted/traversal paths, or wrong payloadType.
    const ownerSigner = createSshSigner({
      namespace: DSSE_SSH_NAMESPACE,
      signKeyPath: ownerKeyPath,
      process: mgr.sshProcess,
    });

    // 7a. attesterKeyId mismatch
    const wrongAttesterRecord: PrApprovalRecord = {
      ...signed.record,
      attesterKeyId: otherKey.descriptor.keyid,
    };
    const { envelope: wrongAttesterEnv } = await signPrApprovalRecord(wrongAttesterRecord, ownerSigner);
    const attesterRes = await verifyPrApproval(
      { envelope: wrongAttesterEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(attesterRes.kind, 'invalid');
    assert.match(attesterRes.reason, /does not match record attesterKeyId/);

    // 7b. Extra unknown field (additionalProperties: false)
    const extraFieldPayload = Buffer.from(
      canonicalValueBytes({ ...signed.record, unexpectedExtra: true }),
    );
    const { envelope: extraFieldEnv } = await dsseSignPrApproval(extraFieldPayload, ownerSigner);
    const extraRes = await verifyPrApproval(
      { envelope: extraFieldEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(extraRes.kind, 'invalid');
    assert.match(extraRes.reason, /schema/);

    // 7c. Unsorted protectedPaths signed into payload
    const unsortedPayload = Buffer.from(
      canonicalValueBytes({ ...signed.record, protectedPaths: ['z/path.ts', 'a/path.ts'] }),
    );
    const { envelope: unsortedEnv } = await dsseSignPrApproval(unsortedPayload, ownerSigner);
    const unsortedRes = await verifyPrApproval(
      { envelope: unsortedEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(unsortedRes.kind, 'invalid');
    assert.match(unsortedRes.reason, /sorted in code-unit order/);

    // 7d. Duplicate protectedPaths signed into payload
    const duplicatePayload = Buffer.from(
      canonicalValueBytes({ ...signed.record, protectedPaths: ['a/path.ts', 'a/path.ts'] }),
    );
    const { envelope: duplicateEnv } = await dsseSignPrApproval(duplicatePayload, ownerSigner);
    const duplicateRes = await verifyPrApproval(
      { envelope: duplicateEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(duplicateRes.kind, 'invalid');

    // 7e. Path traversal in protectedPaths signed into payload
    const traversalPayload = Buffer.from(
      canonicalValueBytes({ ...signed.record, protectedPaths: ['../escape.ts'] }),
    );
    const { envelope: traversalEnv } = await dsseSignPrApproval(traversalPayload, ownerSigner);
    const traversalRes = await verifyPrApproval(
      { envelope: traversalEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(traversalRes.kind, 'invalid');
    assert.match(traversalRes.reason, /not allowed/);

    // 7f. Expected workflowId fails when signed record omits workflowId
    const noWfSigned = await signPrApprovalWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      repository: 'typicalday/owenloop',
      pullRequest: 88,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      treeSha: TREE_SHA,
      protectedPaths: [],
      reasons: ['No workflow binding.'],
      sshProcess: mgr.sshProcess,
    });
    const missingWfRes = await verifyPrApproval(
      {
        envelope: noWfSigned.envelope,
        allowedPublicKeys: [ownerKey.pubLine],
        expected: { workflowId: WORKFLOW_ID },
      },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(missingWfRes.kind, 'invalid');
    assert.match(missingWfRes.reason, /workflowId/);

    // 7e. Wrong payloadType (valid signature under PAYLOAD_TYPE_PUBLICATION)
    const validRecordBytes = Buffer.from(canonicalValueBytes(signed.record));
    const { envelope: wrongTypeEnv } = await dsseSignPublication(validRecordBytes, ownerSigner);
    const wrongTypeRes = await verifyPrApproval(
      { envelope: wrongTypeEnv, allowedPublicKeys: [ownerKey.pubLine] },
      { sshProcess: mgr.sshProcess },
    );
    assert.equal(wrongTypeRes.kind, 'invalid');
    assert.match(wrongTypeRes.reason, /payload type mismatch/);

    // 7f. Arbitrary unregistered payloadType
    const { envelope: evilTypeEnv } = await dsseSignEnvelope('application/vnd.evil.v1+json', validRecordBytes, ownerSigner);
    const evilTypeRes = await verifyPrApproval(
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

test('CLI approve-pr --output and verify-pr-approval round-trip offline with --allowed-key, --allowed-signers, and stdin', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@typicalday');
    const otherKey = generateFakeEd25519Key('other@typicalday');
    const humanRef: PrincipalKeyRef = { origin: OTHER_ORIGIN, kind: 'human', id: 'usr_owner_cli' };
    mgr.addKey(humanRef, humanKey);

    // Bind project to ORIGIN, but pass --hub OTHER_ORIGIN offline (resolvePublishingHub allows override).
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    // Plant ambient ~/.owenloop/allowed_signers to verify verify-pr-approval ignores it when no trust flag is passed.
    const configDir = join(t.home, '.owenloop');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'allowed_signers'), `owner@typicalday ${humanKey.pubLine}\n`);

    const outputPath = join(t.cwd, 'pr-42.approval.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };

    const approveCode = await mainAsync(
      [
        'approve-pr',
        '--hub',
        OTHER_ORIGIN,
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '42',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--protected-path',
        'src/cli.ts',
        '--protected-path',
        '.github/workflows/ci.yml',
        '--reason',
        'Reviewed security boundaries.',
        '--reason',
        'Verified test coverage.',
        '--workflow',
        WORKFLOW_ID,
        '--output',
        outputPath,
      ],
      io,
    );
    assert.equal(approveCode, 0, t.err.join('\n'));
    assert.equal(existsSync(outputPath), true);
    const approveJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(approveJson.ok, true);
    assert.equal(approveJson.output, outputPath);
    assert.equal(approveJson.attesterKeyId, humanKey.descriptor.keyid);
    assert.equal(approveJson.approvedBy, 'usr_owner_cli');
    assert.equal(mgr.ensureCalls, 0);

    // Verify with --allowed-key inline line and matching PR expectations.
    t.out.length = 0;
    t.err.length = 0;
    const verifyKeyCode = await mainAsync(
      [
        'verify-pr-approval',
        outputPath,
        '--allowed-key',
        humanKey.pubLine,
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '42',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--workflow',
        WORKFLOW_ID,
        '--protected-path',
        'src/cli.ts',
        '--protected-path',
        '.github/workflows/ci.yml',
      ],
      io,
    );
    assert.equal(verifyKeyCode, 0, t.err.join('\n'));
    const verifiedJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(verifiedJson.ok, true);
    assert.equal(verifiedJson.kind, 'verified');
    assert.equal(verifiedJson.attesterKeyId, humanKey.descriptor.keyid);

    // Verify with --allowed-signers file and stdin '-'.
    const signersFile = join(t.cwd, 'ci-allowed-signers');
    writeFileSync(signersFile, `owner@typicalday ${humanKey.pubLine}\n`);
    const envelopeText = readFileSync(outputPath, 'utf8');
    t.out.length = 0;
    t.err.length = 0;
    const verifyStdinCode = await mainAsync(
      ['verify-pr-approval', '-', '--allowed-signers', signersFile, '--head', HEAD_SHA],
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
      ['verify-pr-approval', outputPath, '--allowed-key', pubFile],
      io,
    );
    assert.equal(verifyPubFileCode, 0, t.err.join('\n'));

    // Missing both --allowed-signers and --allowed-key fails closed even though ambient ~/.owenloop/allowed_signers exists.
    t.out.length = 0;
    t.err.length = 0;
    const noTrustCode = await mainAsync(['verify-pr-approval', outputPath], io);
    assert.equal(noTrustCode, 1);
    const noTrustJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(noTrustJson.ok, false);
    assert.equal(noTrustJson.kind, 'unverifiable');

    // Wrong allowed key exits 1 with kind: 'invalid'.
    t.out.length = 0;
    t.err.length = 0;
    const wrongKeyCode = await mainAsync(
      ['verify-pr-approval', outputPath, '--allowed-key', otherKey.pubLine],
      io,
    );
    assert.equal(wrongKeyCode, 1);
    const wrongKeyJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(wrongKeyJson.ok, false);
    assert.equal(wrongKeyJson.kind, 'invalid');

    // Mismatched --head expectation exits 1 with kind: 'invalid'.
    t.out.length = 0;
    t.err.length = 0;
    const badHeadCode = await mainAsync(
      ['verify-pr-approval', outputPath, '--allowed-key', humanKey.pubLine, '--head', '1'.repeat(40)],
      io,
    );
    assert.equal(badHeadCode, 1);
    assert.equal((JSON.parse(t.out.join('\n')) as Record<string, unknown>).kind, 'invalid');
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('CLI approve-pr --gate enforces resolveStartHub, requires --workflow and human credential, and POSTs raw DSSEv1 envelope to /api/provide_input', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@typicalday');
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_owner_gate' };
    mgr.addKey(humanRef, humanKey);

    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    const { fetch, calls } = routedFetch({
      'POST /api/provide_input': () => ({ status: 200, json: { ok: true } }),
    });
    const io = { ...t.io, fetch, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };
    const commonArgs = [
      'approve-pr',
      '--repo',
      'typicalday/owenloop',
      '--pr',
      '99',
      '--base',
      BASE_SHA,
      '--head',
      HEAD_SHA,
      '--tree',
      TREE_SHA,
      '--reason',
      'Human security sign-off.',
    ];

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

    // 4. With human credential present, signs, self-verifies, and POSTs raw DSSEv1 envelope object.
    t.store.set(kcHuman(ORIGIN), JSON.stringify(HUMAN_CRED));
    t.out.length = 0;
    t.err.length = 0;
    code = await mainAsync(
      [
        ...commonArgs,
        '--protected-path',
        'src/crypto/pr-approval.ts',
        '--workflow',
        WORKFLOW_ID,
        '--gate',
        'humanApproval',
      ],
      io,
    );
    assert.equal(code, 0, t.err.join('\n'));
    assert.equal(calls.length, 1);
    const postCall = calls[0]!;
    assert.equal(postCall.method, 'POST');
    assert.equal(postCall.pathname, '/api/provide_input');
    assert.equal(postCall.authorization, `Bearer ${HUMAN_CRED.accessToken}`);

    const posted = JSON.parse(postCall.body!) as { workflow: string; name: string; value: DsseEnvelope };
    assert.equal(posted.workflow, WORKFLOW_ID);
    assert.equal(posted.name, 'humanApproval');
    // Raw DSSEv1 envelope shape: { payloadType, payload, signatures } — no wrapper object.
    assert.deepEqual(Object.keys(posted.value).sort(), ['payload', 'payloadType', 'signatures']);
    assert.equal(posted.value.payloadType, PAYLOAD_TYPE_PR_APPROVAL);

    const verifiedPosted = await verifyPrApproval(
      {
        envelope: posted.value,
        allowedPublicKeys: [humanKey.pubLine],
        expected: {
          repository: 'typicalday/owenloop',
          pullRequest: 99,
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          treeSha: TREE_SHA,
          protectedPaths: ['src/crypto/pr-approval.ts'],
          workflowId: WORKFLOW_ID,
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
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('CLI approve-pr and verify-pr-approval reject missingOptionValues, symlinks, and missing human keys with zero side effects', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@typicalday');
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });
    const outputPath = join(t.cwd, 'should-not-exist.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };

    // Missing value for --repo (parseArgs records missingOptionValues).
    let code = await mainAsync(
      [
        'approve-pr',
        '--repo',
        '--pr',
        '1',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--reason',
        'ok',
        '--output',
        outputPath,
      ],
      io,
    );
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /missing value for option.*--repo/);
    assert.equal(existsSync(outputPath), false);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Missing human key writes zero output file and never calls ensure().
    t.err.length = 0;
    code = await mainAsync(
      [
        'approve-pr',
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '1',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--reason',
        'ok',
        '--output',
        outputPath,
      ],
      io,
    );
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
    code = await mainAsync(
      [
        'approve-pr',
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '1',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--reason',
        'ok',
        '--output',
        symlinkTarget,
      ],
      io,
    );
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /owenloop approve-pr: output .* is a symlink/);
    assert.equal(readFileSync(realFile, 'utf8'), 'untouched');
    assert.equal(mgr.withSigningKeyCalls, 0);

    // Directory --output target is refused BEFORE signing with approve-pr prefix.
    const dirTarget = join(t.cwd, 'output-dir');
    mkdirSync(dirTarget);
    t.err.length = 0;
    code = await mainAsync(
      [
        'approve-pr',
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '1',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--reason',
        'ok',
        '--output',
        dirTarget,
      ],
      io,
    );
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /owenloop approve-pr: output .* is not a regular file/);
    assert.equal(mgr.withSigningKeyCalls, 0);

    // verify-pr-approval rejects missingOptionValues before reading files.
    t.err.length = 0;
    code = await mainAsync(['verify-pr-approval', realFile, '--allowed-key'], io);
    assert.equal(code, 1);
    assert.match(t.err.join('\n'), /missing value for option.*--allowed-key/);
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('regression: verifyPrApproval rejects comment, wildcard, negation, and metacharacter principals in allowedPublicKeys even alongside another valid key', async () => {
  const mgr = makeFakeKeyManager();
  try {
    const ownerKey = generateFakeEd25519Key('owner@typicalday');
    const secondKey = generateFakeEd25519Key('second@typicalday');
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, ownerKey);

    const signed = await signPrApprovalWithHumanKey({
      keys: mgr.keys,
      origin: ORIGIN,
      repository: 'typicalday/owenloop',
      pullRequest: 7,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      treeSha: TREE_SHA,
      protectedPaths: [],
      reasons: ['Checked.'],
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
      const verdict = await verifyPrApproval(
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

test('regression: approve-pr self-verification succeeds when PrincipalKeyRef.id contains spaces, commas, #, or wildcards', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const humanKey = generateFakeEd25519Key('owner@typicalday');
    const specialId = '#owner with spaces, *special*!';
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: specialId }, humanKey);
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    const outputPath = join(t.cwd, 'special-id.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };
    const code = await mainAsync(
      [
        'approve-pr',
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '31',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--reason',
        'Verified with special principal id.',
        '--output',
        outputPath,
      ],
      io,
    );
    assert.equal(code, 0, t.err.join('\n'));
    const parsed = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.approvedBy, specialId);
    assert.equal(existsSync(outputPath), true);
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

test('regression: verify-pr-approval --allowed-key rejects multi-line key files/inputs and reports --allowed-key on missing or symlinked files', async () => {
  const mgr = makeFakeKeyManager();
  const t = makeIo();
  try {
    const ownerKey = generateFakeEd25519Key('owner@typicalday');
    const extraKey = generateFakeEd25519Key('extra@typicalday');
    mgr.addKey({ origin: ORIGIN, kind: 'human', id: 'usr_owner' }, ownerKey);
    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });

    const approvalPath = join(t.cwd, 'approval.dsse');
    const io = { ...t.io, principalKeys: mgr.keys, sshProcess: mgr.sshProcess };
    const approveCode = await mainAsync(
      [
        'approve-pr',
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '64',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--reason',
        'Checked.',
        '--output',
        approvalPath,
      ],
      io,
    );
    assert.equal(approveCode, 0, t.err.join('\n'));

    // Multi-line .pub file (line 1 matches ownerKey, line 2 has extraKey) must fail closed as unverifiable.
    const multiLinePub = join(t.cwd, 'multi.pub');
    writeFileSync(multiLinePub, `${ownerKey.pubLine}\n${extraKey.pubLine}\n`);
    t.out.length = 0;
    t.err.length = 0;
    let code = await mainAsync(['verify-pr-approval', approvalPath, '--allowed-key', multiLinePub], io);
    assert.equal(code, 1);
    const multiFileJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(multiFileJson.ok, false);
    assert.equal(multiFileJson.kind, 'unverifiable');
    assert.match(String(multiFileJson.reason), /exactly one OpenSSH public key line/);

    // Inline multi-line --allowed-key must also fail closed as unverifiable.
    t.out.length = 0;
    t.err.length = 0;
    code = await mainAsync(
      ['verify-pr-approval', approvalPath, '--allowed-key', `${ownerKey.pubLine}\n${extraKey.pubLine}`],
      io,
    );
    assert.equal(code, 1);
    const multiInlineJson = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(multiInlineJson.ok, false);
    assert.equal(multiInlineJson.kind, 'unverifiable');
    assert.match(String(multiInlineJson.reason), /exactly one OpenSSH public key line/);

    // Missing --allowed-key file fails closed naming --allowed-key (not --key or enrollment key).
    t.out.length = 0;
    t.err.length = 0;
    const missingPub = join(t.cwd, 'missing.pub');
    code = await mainAsync(['verify-pr-approval', approvalPath, '--allowed-key', missingPub], io);
    assert.equal(code, 1);
    const missingErr = t.err.join('\n');
    assert.match(missingErr, /owenloop verify-pr-approval: --allowed-key file .* does not exist/);
    assert.doesNotMatch(missingErr, /--key\b|enrollment key/);

    // Symlinked --allowed-key file fails closed naming --allowed-key (not enrollment key).
    const singlePub = join(t.cwd, 'single.pub');
    writeFileSync(singlePub, `${ownerKey.pubLine}\n`);
    const symlinkPub = join(t.cwd, 'symlink.pub');
    symlinkSync(singlePub, symlinkPub);
    t.out.length = 0;
    t.err.length = 0;
    code = await mainAsync(['verify-pr-approval', approvalPath, '--allowed-key', symlinkPub], io);
    assert.equal(code, 1);
    const symlinkErr = t.err.join('\n');
    assert.match(symlinkErr, /owenloop verify-pr-approval: --allowed-key file .* is a symlink/);
    assert.doesNotMatch(symlinkErr, /enrollment key/);
  } finally {
    mgr.cleanup();
    cleanupIo(t);
  }
});

// ---- Real OpenSSH ssh-keygen -Y interop round-trip ---------------------------

test('interop: real OpenSSH approve-pr and verify-pr-approval round-trip via PrincipalKeyManager', { skip: SSH_SKIP }, async () => {
  const t = makeIo({ env: { OWENLOOP_NO_KEYCHAIN: '1' } });
  try {
    const keys = new PrincipalKeyManager({ env: t.io.env });
    const humanRef: PrincipalKeyRef = { origin: ORIGIN, kind: 'human', id: 'usr_real_owner' };
    const ensured = await keys.ensure(humanRef);

    writeHubBinding(hubBindingPath(t.cwd), { version: 1, hub: ORIGIN });
    const outputPath = join(t.cwd, 'real-pr-approval.dsse');

    // No sshProcess mock — exercises stock OpenSSH ssh-keygen -Y sign & verify end-to-end.
    const approveCode = await mainAsync(
      [
        'approve-pr',
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '512',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--protected-path',
        'src/crypto/pr-approval.ts',
        '--reason',
        'Real OpenSSH human sign-off.',
        '--output',
        outputPath,
      ],
      { ...t.io, principalKeys: keys },
    );
    assert.equal(approveCode, 0, t.err.join('\n'));
    assert.equal(existsSync(outputPath), true);

    t.out.length = 0;
    t.err.length = 0;
    const verifyCode = await mainAsync(
      [
        'verify-pr-approval',
        outputPath,
        '--allowed-key',
        ensured.publicKey.openSshPublicKey,
        '--repo',
        'typicalday/owenloop',
        '--pr',
        '512',
        '--base',
        BASE_SHA,
        '--head',
        HEAD_SHA,
        '--tree',
        TREE_SHA,
        '--protected-path',
        'src/crypto/pr-approval.ts',
      ],
      t.io,
    );
    assert.equal(verifyCode, 0, t.err.join('\n'));
    const verified = JSON.parse(t.out.join('\n')) as Record<string, unknown>;
    assert.equal(verified.ok, true);
    assert.equal(verified.kind, 'verified');
    assert.equal(verified.attesterKeyId, ensured.publicKey.keyid);

    // Tamper headSha in the real DSSE file and confirm real OpenSSH rejects it.
    const rawEnv = JSON.parse(readFileSync(outputPath, 'utf8')) as DsseEnvelope;
    const rawRec = JSON.parse(Buffer.from(rawEnv.payload, 'base64').toString('utf8')) as Record<string, unknown>;
    rawRec.headSha = '9'.repeat(40);
    const tamperedPath = join(t.cwd, 'tampered.dsse');
    writeFileSync(
      tamperedPath,
      JSON.stringify({ ...rawEnv, payload: encodeBase64(Buffer.from(canonicalValueBytes(rawRec))) }),
    );
    t.out.length = 0;
    t.err.length = 0;
    const tamperedCode = await mainAsync(
      ['verify-pr-approval', tamperedPath, '--allowed-key', ensured.publicKey.openSshPublicKey],
      t.io,
    );
    assert.equal(tamperedCode, 1);
    assert.equal((JSON.parse(t.out.join('\n')) as Record<string, unknown>).kind, 'invalid');
  } finally {
    cleanupIo(t);
  }
});
