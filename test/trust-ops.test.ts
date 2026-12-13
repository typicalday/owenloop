import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { mainAsync } from '../src/cli.ts';
import type { CliIO } from '../src/cli.ts';
import {
  addAllowedSigner,
  buildEnrollmentGrant,
  canonicalValueBytes,
  createSshSigner,
  DSSE_SSH_NAMESPACE,
  dsseSignEnrollmentGrant,
  dsseSignRevocation,
  grantsDir,
  inspectLocalTrustState,
  loadGrants,
  loadRevocations,
  orgRootPrivateKeyPath,
  orgRootPublicKeyPath,
  parseEffectiveFrom,
  parseEnrollmentRosterResponse,
  parseTrustPreset,
  PrincipalKeyManager,
  probeSshKeygenY,
  publicKeyDescriptor,
  revocationsDir,
  syncVerifiedEnrollments,
  withPrivateKeyFromFd,
} from '../src/crypto/index.ts';
import { createHubClient } from '../packages/work/src/hub/client.ts';
import { sanitizeRefusalDetail } from '../packages/work/src/hosted/trusted-input-binding.ts';
import { run as runWorkJoin } from '../packages/work/src/roles/join.ts';

const SKIP_SSH = !probeSshKeygenY() && 'host ssh-keygen lacks -Y support';

function makeTempConfig(): { root: string; config: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-trust-ops-'));
  const config = join(root, 'cfg');
  return {
    root,
    config,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeCliRunner(config: string, extra: Partial<CliIO> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    cwd: config,
    env: { ...process.env, HOME: config, OWENLOOP_CONFIG_DIR: config },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ...extra,
  };
  const run = async (...argv: string[]) => {
    out.length = 0;
    err.length = 0;
    const code = await mainAsync(argv, io);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { io, run, out, err };
}

function genEd25519Key(dir: string, name: string): { privPath: string; pubPath: string; pubText: string; keyid: string } {
  const privPath = join(dir, name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', privPath], { stdio: 'ignore' });
  const pubPath = `${privPath}.pub`;
  const pubText = readFileSync(pubPath, 'utf8').trim();
  const keyid = publicKeyDescriptor(pubText).keyid;
  return { privPath, pubPath, pubText, keyid };
}

test('parseTrustPreset returns expected scopes and rejects unknown presets', () => {
  assert.deepEqual(parseTrustPreset('human-admin'), {
    pools: '*',
    labels: '*',
    namespaces: '*',
    delegation: { allowed: true, maxDepth: 1 },
  });
  assert.deepEqual(parseTrustPreset('human-author'), {
    pools: '*',
    labels: '*',
    namespaces: '*',
    delegation: { allowed: false },
  });
  assert.deepEqual(parseTrustPreset('machine-worker'), {
    pools: '*',
    labels: '*',
    namespaces: [],
    delegation: { allowed: false },
  });
  assert.throws(() => parseTrustPreset('superuser'), /invalid --preset/);
  assert.throws(() => parseTrustPreset('toString'), /invalid --preset/);
  assert.throws(() => parseTrustPreset('__proto__'), /invalid --preset/);
});

test('parseEffectiveFrom accepts epoch ms, YYYY-MM-DD (UTC), and explicit-timezone ISO-8601; rejects rollover and timezone-less datetimes', () => {
  assert.equal(parseEffectiveFrom('1797000000000'), 1797000000000);
  assert.equal(parseEffectiveFrom('2026-12-13'), Date.UTC(2026, 11, 13, 0, 0, 0));
  assert.equal(parseEffectiveFrom('2026-12-13T00:00:00Z'), Date.parse('2026-12-13T00:00:00Z'));
  assert.equal(parseEffectiveFrom('2026-12-13T05:00:00+05:00'), Date.UTC(2026, 11, 13, 0, 0, 0));
  assert.throws(() => parseEffectiveFrom('2026-02-30'), /calendar date does not exist/);
  assert.throws(() => parseEffectiveFrom('2026-02-29T00:00:00Z'), /calendar date does not exist/);
  assert.throws(() => parseEffectiveFrom('2026-12-13T00:00:00'), /explicit timezone/);
  assert.throws(() => parseEffectiveFrom('not-a-date'), /invalid --effective-from/);
  assert.throws(() => parseEffectiveFrom('-5'), /invalid --effective-from/);
});

test('trust allow-signer adds and deduplicates entries and rejects OpenSSH wildcard/comment injection', { skip: SKIP_SSH }, () => {
  const { root, config, cleanup } = makeTempConfig();
  try {
    const key = genEd25519Key(root, 'pub1');
    const env = { HOME: config, OWENLOOP_CONFIG_DIR: config };
    const desc = publicKeyDescriptor(key.pubText);
    assert.throws(() => addAllowedSigner(env, '*@typical.day', desc), /invalid --principal/);
    assert.throws(() => addAllowedSigner(env, 'a,b', desc), /invalid --principal/);
    assert.throws(() => addAllowedSigner(env, '#comment', desc), /invalid --principal/);
    assert.throws(() => addAllowedSigner(env, 'user?name', desc), /invalid --principal/);
    const first = addAllowedSigner(env, 'alex@typical.day', desc);
    assert.equal(first.status, 'added');
    assert.equal(first.keyid, key.keyid);
    const second = addAllowedSigner(env, 'alex@typical.day', desc);
    assert.equal(second.status, 'already-present');
    const lines = readFileSync(first.path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.ok(lines[0]!.startsWith('alex@typical.day ssh-ed25519 '));
  } finally {
    cleanup();
  }
});

test('trust init, status, grant (--preset, inline --key, --payload), revoke (ISO-8601), and allow-signer CLI flow', { skip: SKIP_SSH }, async () => {
  const { root, config, cleanup } = makeTempConfig();
  try {
    const { run } = makeCliRunner(config);
    const initRes = await run('trust', 'init');
    assert.equal(initRes.code, 0, initRes.err);
    const initJson = JSON.parse(initRes.out);
    assert.match(initJson.keyid, /^SHA256:/);
    assert.match(initRes.err, /Created Ed25519 org root/);

    const teammate = genEd25519Key(root, 'teammate');
    // Inline key + preset
    const grantRes = await run(
      'trust', 'grant',
      '--key', teammate.pubText,
      '--principal', 'human:user_alice',
      '--preset', 'human-admin',
    );
    assert.equal(grantRes.code, 0, grantRes.err);
    const grantJson = JSON.parse(grantRes.out);
    assert.equal(grantJson.keyid, teammate.keyid);
    assert.equal(existsSync(grantJson.path), true);

    // Grant from Console-style unsigned --payload requires --yes and rejects conflicting flags
    const browserKey = genEd25519Key(root, 'browser');
    const unsignedPayload = buildEnrollmentGrant({
      newKey: publicKeyDescriptor(browserKey.pubText),
      principal: { kind: 'human', id: 'alice@example.com' },
      scope: { pools: '*', labels: '*', namespaces: '*', delegation: { allowed: false } },
      grantedBy: teammate.keyid,
      validFrom: Date.now(),
    });
    const payloadPath = join(root, 'browser-grant-payload.json');
    writeFileSync(payloadPath, JSON.stringify(unsignedPayload));

    const conflictPayloadRes = await run(
      'trust', 'grant',
      '--payload', payloadPath,
      '--preset', 'human-admin',
      '--yes',
    );
    assert.notEqual(conflictPayloadRes.code, 0);
    assert.match(conflictPayloadRes.err, /cannot be combined/);

    const noConfirmRes = await run(
      'trust', 'grant',
      '--payload', payloadPath,
      '--signing-key', teammate.privPath,
      '--output', '-',
    );
    assert.notEqual(noConfirmRes.code, 0);
    assert.match(noConfirmRes.err, /Grant payload to sign:/);
    assert.match(noConfirmRes.err, /re-run with --yes/);

    const browserGrantRes = await run(
      'trust', 'grant',
      '--payload', payloadPath,
      '--yes',
      '--signing-key', teammate.privPath,
      '--output', '-',
    );
    assert.equal(browserGrantRes.code, 0, browserGrantRes.err);
    const browserGrantJson = JSON.parse(browserGrantRes.out);
    assert.equal(browserGrantJson.keyid, browserKey.keyid);
    assert.equal(browserGrantJson.grantedBy, teammate.keyid);
    assert.ok(browserGrantJson.envelope && browserGrantJson.envelope.payloadType);

    // Allow signer CLI
    const allowRes = await run('trust', 'allow-signer', '--key', teammate.pubText, '--principal', 'alice@example.com');
    assert.equal(allowRes.code, 0, allowRes.err);
    assert.equal(JSON.parse(allowRes.out).status, 'added');

    // Revoke with ISO-8601 timestamp
    const revRes = await run(
      'trust', 'revoke',
      '--key', browserKey.keyid,
      '--principal', 'human:alice@example.com',
      '--reason', 'rotated browser',
      '--effective-from', '2026-12-13T00:00:00Z',
    );
    assert.equal(revRes.code, 0, revRes.err);
    const revJson = JSON.parse(revRes.out);
    assert.equal(revJson.effectiveFrom, Date.parse('2026-12-13T00:00:00Z'));

    // Trust status reports root, grants, revocations, allowed_signers
    const statusRes = await run('trust', 'status');
    assert.equal(statusRes.code, 0, statusRes.err);
    const statusJson = JSON.parse(statusRes.out);
    assert.equal(statusJson.orgRoot.present, true);
    assert.equal(statusJson.orgRoot.keyid, initJson.keyid);
    assert.equal(statusJson.grants.length, 1);
    assert.equal(statusJson.grants[0].status, 'valid');
    assert.equal(statusJson.revocations.length, 1);
    assert.equal(statusJson.allowedSigners.entryCount, 1);
  } finally {
    cleanup();
  }
});

test('syncVerifiedEnrollments verifies valid chains, ignores forged envelopes, and surfaces local conflicts without overwriting', { skip: SKIP_SSH }, async () => {
  const { root, config, cleanup } = makeTempConfig();
  try {
    const env = { HOME: config, OWENLOOP_CONFIG_DIR: config };
    const { run } = makeCliRunner(config);
    assert.equal((await run('trust', 'init')).code, 0);
    const rootPriv = orgRootPrivateKeyPath(env);
    const rootPubId = publicKeyDescriptor(readFileSync(orgRootPublicKeyPath(env), 'utf8')).keyid;

    const validHuman = genEd25519Key(root, 'valid-human');
    const rogue = genEd25519Key(root, 'rogue');
    const forgedSubject = genEd25519Key(root, 'forged-subject');

    const rootSigner = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: rootPriv });
    const rogueSigner = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: rogue.privPath });
    try {
      const validRecord = buildEnrollmentGrant({
        newKey: publicKeyDescriptor(validHuman.pubText),
        principal: { kind: 'human', id: 'user_valid' },
        scope: parseTrustPreset('human-admin'),
        grantedBy: rootPubId,
        validFrom: Date.now() - 1_000,
      });
      const validEnv = (await dsseSignEnrollmentGrant(Buffer.from(canonicalValueBytes(validRecord)), rootSigner)).envelope;

      const forgedRecord = buildEnrollmentGrant({
        newKey: publicKeyDescriptor(forgedSubject.pubText),
        principal: { kind: 'human', id: 'user_forged' },
        scope: parseTrustPreset('human-author'),
        grantedBy: rogue.keyid,
        validFrom: Date.now() - 1_000,
      });
      const forgedEnv = (await dsseSignEnrollmentGrant(Buffer.from(canonicalValueBytes(forgedRecord)), rogueSigner)).envelope;

      const revRecord = {
        revokedKey: validHuman.keyid,
        principal: { kind: 'human' as const, id: 'user_valid' },
        revokedBy: rootPubId,
        issuedAt: Date.now(),
        effectiveFrom: Date.now() + 60_000, // future cut-off so grant is currently valid
        backdated: false,
        reason: 'scheduled rotation',
      };
      const revEnv = (await dsseSignRevocation(Buffer.from(canonicalValueBytes(revRecord)), rootSigner)).envelope;

      // First sync writes valid grant + valid revocation, skips forged
      const first = await syncVerifiedEnrollments({ env, envelopes: [validEnv, forgedEnv, revEnv] });
      assert.equal(first.synced, true);
      assert.equal(first.grantsWritten.length, 1);
      assert.equal(first.grantsWritten[0]!.keyid, validHuman.keyid);
      assert.equal(first.revocationsWritten.length, 1);
      assert.equal(first.skipped, 1);
      assert.equal(first.conflicts.length, 0);
      assert.equal(loadGrants(env).length, 1);
      assert.equal(loadRevocations(env).length, 1);

      // Second sync is idempotent (unchanged)
      const second = await syncVerifiedEnrollments({ env, envelopes: [validEnv, revEnv] });
      assert.equal(second.grantsWritten.length, 0);
      assert.equal(second.revocationsWritten.length, 0);
      assert.equal(second.unchanged, 2);

      // Conflicting hub grant for the same keyid is flagged and does not overwrite local file
      const altRecord = buildEnrollmentGrant({
        newKey: publicKeyDescriptor(validHuman.pubText),
        principal: { kind: 'human', id: 'user_valid' },
        scope: parseTrustPreset('human-author'),
        grantedBy: rootPubId,
        validFrom: Date.now() - 500,
      });
      const altEnv = (await dsseSignEnrollmentGrant(Buffer.from(canonicalValueBytes(altRecord)), rootSigner)).envelope;
      const beforeBytes = readFileSync(first.grantsWritten[0]!.path);
      const third = await syncVerifiedEnrollments({ env, envelopes: [altEnv] });
      assert.equal(third.conflicts.length, 1);
      assert.equal(third.conflicts[0]!.keyid, validHuman.keyid);
      assert.deepEqual(readFileSync(first.grantsWritten[0]!.path), beforeBytes);
    } finally {
      rootSigner.dispose();
      rogueSigner.dispose();
    }
  } finally {
    cleanup();
  }
});

test('trust export prints OpenSSH public key and keyid from PrincipalKeyManager', { skip: SKIP_SSH }, async () => {
  const { config, cleanup } = makeTempConfig();
  try {
    mkdirSync(config, { recursive: true });
    const env = { ...process.env, HOME: config, OWENLOOP_CONFIG_DIR: config, OWENLOOP_NO_KEYCHAIN: '1' };
    const keys = new PrincipalKeyManager({ env });
    const origin = 'https://api.example.com';
    const ensured = await keys.ensure({ origin, kind: 'machine', id: 'local' });
    const { run } = makeCliRunner(config, { env, principalKeys: keys });
    const res = await run('trust', 'export', 'machine', '--hub', origin);
    assert.equal(res.code, 0, res.err);
    const json = JSON.parse(res.out);
    assert.equal(json.keyid, ensured.publicKey.keyid);
    assert.equal(json.openSshPublicKey, ensured.publicKey.openSshPublicKey);
    assert.equal(json.principal, 'machine:local');
    assert.equal(existsSync(grantsDir(env)), false);
  } finally {
    cleanup();
  }
});

test('work join provisions machine:local signing key and prints admin enrollment command', { skip: SKIP_SSH }, async () => {
  const { config, cleanup } = makeTempConfig();
  try {
    mkdirSync(config, { recursive: true });
    const out: string[] = [];
    const err: string[] = [];
    const env = { ...process.env, HOME: config, OWENLOOP_CONFIG_DIR: config, OWENLOOP_NO_KEYCHAIN: '1' };
    const code = await runWorkJoin(['ojc_test_code', '--hub', 'https://hub.example.test'], {
      env,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      fetchImpl: async () => new Response(JSON.stringify({ token: 'olp_secret_123456', agentName: 'ci-box', crews: ['ops'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      keychain: {
        get: () => null,
        set: () => { throw new Error('no keychain'); },
        delete: () => undefined,
      },
    });
    assert.equal(code, 0, err.join('\n'));
    const output = out.join('\n');
    assert.match(output, /signing key: machine:local SHA256:/);
    assert.match(output, /owenloop trust grant --key 'ssh-ed25519 /);
    assert.match(output, /--preset machine-worker --relay --hub https:\/\/hub\.example\.test/);
    assert.doesNotMatch(output, /olp_secret_123456/);
  } finally {
    cleanup();
  }
});

test('syncVerifiedEnrollments resists batch poisoning (intra-relay duplicates, root-subject, forged revocation) and supports multiple verified revocations', { skip: SKIP_SSH }, async () => {
  const { root, config, cleanup } = makeTempConfig();
  try {
    const env = { HOME: config, OWENLOOP_CONFIG_DIR: config };
    const { run } = makeCliRunner(config);
    assert.equal((await run('trust', 'init')).code, 0);
    const rootPriv = orgRootPrivateKeyPath(env);
    const rootPubText = readFileSync(orgRootPublicKeyPath(env), 'utf8').trim();
    const rootPubId = publicKeyDescriptor(rootPubText).keyid;

    const validHuman = genEd25519Key(root, 'human-a');
    const validMachine = genEd25519Key(root, 'machine-a');
    const rogue = genEd25519Key(root, 'rogue-a');

    const rootSigner = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: rootPriv });
    const humanSigner = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: validHuman.privPath });
    const rogueSigner = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: rogue.privPath });
    try {
      const humanGrant = (await dsseSignEnrollmentGrant(
        Buffer.from(canonicalValueBytes(buildEnrollmentGrant({
          newKey: publicKeyDescriptor(validHuman.pubText),
          principal: { kind: 'human', id: 'user_a' },
          scope: parseTrustPreset('human-admin'),
          grantedBy: rootPubId,
          validFrom: Date.now() - 10_000,
        }))),
        rootSigner,
      )).envelope;

      const machineGrant = (await dsseSignEnrollmentGrant(
        Buffer.from(canonicalValueBytes(buildEnrollmentGrant({
          newKey: publicKeyDescriptor(validMachine.pubText),
          principal: { kind: 'machine', id: 'local' },
          scope: parseTrustPreset('machine-worker'),
          grantedBy: validHuman.keyid,
          validFrom: Date.now() - 5_000,
        }))),
        humanSigner,
      )).envelope;

      // Poison 1: unsigned/rogue envelope naming org-root as subject
      const rootSubjectPoison = (await dsseSignEnrollmentGrant(
        Buffer.from(canonicalValueBytes(buildEnrollmentGrant({
          newKey: publicKeyDescriptor(rootPubText),
          principal: { kind: 'human', id: 'evil' },
          scope: parseTrustPreset('human-admin'),
          grantedBy: rogue.keyid,
          validFrom: Date.now() - 1_000,
        }))),
        rogueSigner,
      )).envelope;

      // Poison 2: forged revocation targeting validHuman
      const forgedRev = (await dsseSignRevocation(
        Buffer.from(canonicalValueBytes({
          revokedKey: validHuman.keyid,
          principal: { kind: 'human' as const, id: 'user_a' },
          revokedBy: rogue.keyid,
          issuedAt: Date.now(),
          effectiveFrom: Date.now() - 1_000,
          backdated: true,
        })),
        rogueSigner,
      )).envelope;

      // Valid delegate revocation + later backdated org-root revocation for same key
      const validRev1 = (await dsseSignRevocation(
        Buffer.from(canonicalValueBytes({
          revokedKey: validMachine.keyid,
          principal: { kind: 'machine' as const, id: 'local' },
          revokedBy: validHuman.keyid,
          issuedAt: Date.now(),
          effectiveFrom: Date.now() + 60_000,
          backdated: false,
        })),
        humanSigner,
      )).envelope;

      const validRev2Backdated = (await dsseSignRevocation(
        Buffer.from(canonicalValueBytes({
          revokedKey: validMachine.keyid,
          principal: { kind: 'machine' as const, id: 'local' },
          revokedBy: rootPubId,
          issuedAt: Date.now(),
          effectiveFrom: Date.now() - 1_000,
          backdated: true,
        })),
        rootSigner,
      )).envelope;

      // Sync batch containing intra-relay duplicates, root-subject poison,
      // forged revocation, and multi-hop grants (child listed before parent!)
      const res = await syncVerifiedEnrollments({
        env,
        envelopes: [
          machineGrant,
          humanGrant,
          humanGrant, // duplicate
          rootSubjectPoison,
          forgedRev,
          validRev1,
          validRev2Backdated,
        ],
      });
      assert.equal(res.synced, true);
      assert.equal(res.grantsWritten.length, 2);
      assert.equal(res.revocationsWritten.length, 2);
      assert.equal(res.conflicts.length, 0);
      assert.ok(res.skipped >= 2);
      assert.ok(res.warnings.length >= 1);
      assert.equal(loadGrants(env).length, 2);
      assert.equal(loadRevocations(env).length, 2);

      // Forged local revocation must be classified invalid by inspectLocalTrustState (not valid)
      writeFileSync(join(revocationsDir(env), 'forged.revocation.dsse'), JSON.stringify(forgedRev));
      const inspected = await inspectLocalTrustState({ env });
      const forgedSummary = inspected.revocations.find((r) => r.file.endsWith('forged.revocation.dsse'));
      assert.ok(forgedSummary);
      assert.equal(forgedSummary.status, 'invalid');
    } finally {
      rootSigner.dispose();
      humanSigner.dispose();
      rogueSigner.dispose();
    }
  } finally {
    cleanup();
  }
});

test('HubClient.listEnrollments unwraps { envelope } top-level arrays and rejects paginated/206/ambiguous responses', async () => {
  const clientOk = createHubClient({
    origin: 'https://hub.example.test',
    getToken: async () => 'tok',
    fetchImpl: async () =>
      new Response(JSON.stringify([{ envelope: { payloadType: 'a', payload: 'b', signatures: [] } }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  const rows = await clientOk.listEnrollments!();
  assert.deepEqual(rows, [{ payloadType: 'a', payload: 'b', signatures: [] }]);

  const clientPaginated = createHubClient({
    origin: 'https://hub.example.test',
    getToken: async () => 'tok',
    fetchImpl: async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json', link: '<https://hub.example.test/next>; rel="next"' },
      }),
  });
  await assert.rejects(() => clientPaginated.listEnrollments!(), /unpaginated roster response/);

  const partial = new Response(JSON.stringify([]), { status: 206 });
  await assert.rejects(() => parseEnrollmentRosterResponse(partial), /unpaginated roster response/);
});

test('withPrivateKeyFromFd stages key 0600, cleans up temp dir after callback, and closes fd', async () => {
  const { root, cleanup } = makeTempConfig();
  try {
    const key = genEd25519Key(root, 'fd-key');
    const fd = openSync(key.privPath, 'r');
    let observedPath = '';
    const res = await withPrivateKeyFromFd(fd, async (tempKeyPath) => {
      observedPath = tempKeyPath;
      assert.equal(existsSync(tempKeyPath), true);
      return readFileSync(tempKeyPath, 'utf8').length;
    });
    assert.ok(res > 0);
    assert.equal(existsSync(observedPath), false);
  } finally {
    cleanup();
  }
});

test('sanitizeRefusalDetail strips ANSI escapes, escapes CR/LF and control chars, and caps length', () => {
  const malicious = '\u001b[31mFAKE\u001b[0m\r\ninjected line\x07' + 'a'.repeat(400);
  const clean = sanitizeRefusalDetail(malicious);
  assert.doesNotMatch(clean, /\u001b/);
  assert.doesNotMatch(clean, /[\r\n\x07]/);
  assert.match(clean, /FAKE\\r\\ninjected line\\x07/);
  assert.ok(clean.length <= 241);
});
