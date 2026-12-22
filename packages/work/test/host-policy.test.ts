import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { keyidFromBlob } from '../../../src/crypto/keys.ts';
import {
  HostPolicyError,
  approveDigest,
  defaultHostPolicyPath,
  hostEnvelopePolicy,
  initHostPolicy,
  isWorkdirWithinAllowedRoots,
  loadHostPolicy,
  resolveApprovedSigners,
  revokeDigest,
} from '../src/host/policy.ts';
import {
  HOST_POLICY_SNAPSHOT_ENV,
  HostPolicySnapshotError,
  buildHostPolicySnapshot,
  clearHostPolicySnapshotCache,
  hostPolicySnapshotPath,
  readHostPolicySnapshot,
  shiftBootInvariantsChanged,
  writeHostPolicySnapshot,
} from '../src/host/snapshot.ts';
import {
  deriveHostShiftId6,
  validateDesiredShift,
  validateDesiredShifts,
} from '../src/host/validator.ts';

function makeEd25519Blob(seedByte: number): Buffer {
  const type = Buffer.from('ssh-ed25519', 'ascii');
  const key = Buffer.alloc(32, seedByte);
  const out = Buffer.alloc(4 + type.length + 4 + key.length);
  out.writeUInt32BE(type.length, 0);
  type.copy(out, 4);
  out.writeUInt32BE(key.length, 4 + type.length);
  key.copy(out, 8 + type.length);
  return out;
}

function makeAllowedSignerLine(principal: string, seedByte: number): { line: string; keyId: string } {
  const blob = makeEd25519Blob(seedByte);
  const keyId = keyidFromBlob(blob);
  return {
    line: `${principal} ssh-ed25519 ${blob.toString('base64')} test-key-${seedByte}`,
    keyId,
  };
}

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

test('host-policy: loader fails closed on every startup violation and applies strict defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-policy-'));
  try {
    const configDir = join(dir, 'config');
    const env = { OWENLOOP_CONFIG_DIR: configDir };
    const workRoot = join(dir, 'work');
    const signer1 = makeAllowedSignerLine('alice@example.com', 1);
    const signer2 = makeAllowedSignerLine('bob@example.com', 2);
    const signersPath = join(dir, 'allowed_signers');
    writeFileSync(signersPath, `${signer1.line}\n${signer2.line}\n`, { mode: 0o600 });

    assert.equal(defaultHostPolicyPath(env), join(configDir, 'host-policy.json'));

    const writePolicy = (name: string, content: string | Record<string, unknown>): string => {
      const p = join(dir, name);
      writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      return p;
    };

    const validBase = (): Record<string, unknown> => ({
      remoteControl: true,
      defPolicy: 'enforce',
      allowedWorkdirRoots: [workRoot],
      allowedCrews: ['crew-a'],
      pinnedDigests: { [DIGEST_A]: { steps: '*' } },
    });

    // Strict defaults applied when optional fields omitted
    const minimalPath = writePolicy('minimal.json', validBase());
    const minimal = loadHostPolicy(minimalPath, env);
    assert.equal(minimal.remoteControl, true);
    assert.equal(minimal.defPolicy, 'enforce');
    assert.equal(minimal.artifactPolicy, 'enforce');
    assert.equal(minimal.allowCommandLane, false);
    assert.equal(minimal.permissionModeCeiling, 'auto-safe');
    assert.equal(minimal.allowHubAutoFetch, false);
    assert.equal(minimal.defApprovalMode, 'pinned');
    assert.deepEqual(minimal.approvedSignerKeyIds, []);

    // Symlinked policy file is refused fail-closed (root-of-trust O_NOFOLLOW)
    const symlinkPath = join(dir, 'linked-policy.json');
    symlinkSync(minimalPath, symlinkPath);
    assert.throws(() => loadHostPolicy(symlinkPath, env), /symlink|regular file/i);

    // Envelope never leaks workdir root paths or raw signer key material
    const envelope = hostEnvelopePolicy(minimal, ['harness-a']);
    assert.equal(envelope.allowCommandLane, false);
    assert.equal(envelope.allowedWorkdirRootsConfigured, true);
    assert.equal('allowedWorkdirRoots' in (envelope as unknown as Record<string, unknown>), false);
    assert.equal('allowedSignersText' in (envelope as unknown as Record<string, unknown>), false);
    assert.deepEqual(envelope.installedHarnesses, ['harness-a']);
    assert.deepEqual(envelope.pinnedDefDigests, [DIGEST_A]);

    // Explicit allowCommandLane: false and opt-in local allowCommandLane: true
    const cmdFalsePath = writePolicy('cmd-false.json', { ...validBase(), allowCommandLane: false });
    const cmdFalse = loadHostPolicy(cmdFalsePath, env);
    assert.equal(cmdFalse.allowCommandLane, false);
    assert.equal(hostEnvelopePolicy(cmdFalse, ['harness-a']).allowCommandLane, false);

    const cmdTruePath = writePolicy('cmd-true.json', { ...validBase(), allowCommandLane: true });
    const cmdTrue = loadHostPolicy(cmdTruePath, env);
    assert.equal(cmdTrue.allowCommandLane, true);
    assert.equal(hostEnvelopePolicy(cmdTrue, ['harness-a']).allowCommandLane, true);

    // Signers resolution with keyIds filter
    const filteredPolicyPath = writePolicy('filtered.json', {
      ...validBase(),
      approvedSigners: { allowedSignersPath: signersPath, keyIds: [signer1.keyId] },
      allowHubAutoFetch: true,
    });
    const filtered = loadHostPolicy(filteredPolicyPath, env);
    assert.equal(filtered.defApprovalMode, 'signers+pinned');
    assert.deepEqual(filtered.approvedSignerKeyIds, [signer1.keyId]);
    assert.ok(filtered.allowedSignersText?.includes('alice@example.com'));
    assert.equal(filtered.allowedSignersText?.includes('bob@example.com'), false);
    const resolved = resolveApprovedSigners(filtered, env);
    assert.deepEqual(resolved.keyIds, [signer1.keyId]);

    // Table-driven startup violations
    const cases: Array<{ name: string; path: string; expectMatch: RegExp }> = [
      { name: 'relative path', path: 'relative/host-policy.json', expectMatch: /absolute path/i },
      { name: 'missing file', path: join(dir, 'does-not-exist.json'), expectMatch: /does-not-exist\.json/ },
      { name: 'malformed JSON', path: writePolicy('bad.json', '{not json'), expectMatch: /malformed JSON/i },
      {
        name: 'unknown key',
        path: writePolicy('unknown.json', { ...validBase(), rogueKey: 123 }),
        expectMatch: /unknown host policy key 'rogueKey'/,
      },
      {
        name: 'remoteControl false',
        path: writePolicy('rc-false.json', { ...validBase(), remoteControl: false }),
        expectMatch: /remoteControl must be true/,
      },
      {
        name: 'remoteControl absent',
        path: writePolicy('rc-absent.json', (() => { const o = validBase(); delete o['remoteControl']; return o; })()),
        expectMatch: /remoteControl must be true/,
      },
      {
        name: 'defPolicy warn',
        path: writePolicy('def-warn.json', { ...validBase(), defPolicy: 'warn' }),
        expectMatch: /defPolicy must be 'enforce'/,
      },
      {
        name: 'artifactPolicy warn',
        path: writePolicy('art-warn.json', { ...validBase(), artifactPolicy: 'warn' }),
        expectMatch: /artifactPolicy must be 'enforce'/,
      },
      {
        name: 'allowCommandLane string',
        path: writePolicy('cmd-string.json', { ...validBase(), allowCommandLane: 'true' }),
        expectMatch: /allowCommandLane must be a boolean/,
      },
      {
        name: 'allowCommandLane number',
        path: writePolicy('cmd-num.json', { ...validBase(), allowCommandLane: 1 }),
        expectMatch: /allowCommandLane must be a boolean/,
      },
      {
        name: 'allowCommandLane null',
        path: writePolicy('cmd-null.json', { ...validBase(), allowCommandLane: null }),
        expectMatch: /allowCommandLane must be a boolean/,
      },
      {
        name: 'empty allowedWorkdirRoots',
        path: writePolicy('roots-empty.json', { ...validBase(), allowedWorkdirRoots: [] }),
        expectMatch: /allowedWorkdirRoots must be a non-empty array/,
      },
      {
        name: 'relative allowedWorkdirRoots',
        path: writePolicy('roots-rel.json', { ...validBase(), allowedWorkdirRoots: ['relative/root'] }),
        expectMatch: /allowedWorkdirRoots\[0\] must be an absolute path/,
      },
      {
        name: 'empty allowedCrews',
        path: writePolicy('crews-empty.json', { ...validBase(), allowedCrews: [] }),
        expectMatch: /allowedCrews must be a non-empty array/,
      },
      {
        name: 'allowHubAutoFetch true without signers',
        path: writePolicy('autofetch-nosigners.json', { ...validBase(), allowHubAutoFetch: true }),
        expectMatch: /allowHubAutoFetch=true requires resolvable approvedSigners/,
      },
      {
        name: 'unreadable allowedSignersPath',
        path: writePolicy('signers-missing.json', {
          ...validBase(),
          approvedSigners: { allowedSignersPath: join(dir, 'no-such-signers') },
        }),
        expectMatch: /unable to read/i,
      },
      {
        name: 'keyIds filtering to zero keys',
        path: writePolicy('signers-zero.json', {
          ...validBase(),
          approvedSigners: { allowedSignersPath: signersPath, keyIds: ['SHA256:nonexistentkeyid'] },
        }),
        expectMatch: /zero approved signer keys/i,
      },
      {
        name: 'neither signers nor pins configured',
        path: writePolicy('neither.json', {
          remoteControl: true,
          defPolicy: 'enforce',
          allowedWorkdirRoots: [workRoot],
          allowedCrews: ['crew-a'],
        }),
        expectMatch: /must configure approvedSigners, pinnedDigests, or both/,
      },
      {
        name: 'defApprovalMode signers without signers',
        path: writePolicy('mode-signers.json', { ...validBase(), defApprovalMode: 'signers' }),
        expectMatch: /defApprovalMode 'signers' requires approvedSigners/,
      },
      {
        name: 'defApprovalMode pinned without pins',
        path: writePolicy('mode-pinned.json', {
          remoteControl: true,
          defPolicy: 'enforce',
          allowedWorkdirRoots: [workRoot],
          allowedCrews: ['crew-a'],
          approvedSigners: { allowedSignersPath: signersPath },
          defApprovalMode: 'pinned',
        }),
        expectMatch: /defApprovalMode 'pinned' requires non-empty pinnedDigests/,
      },
      {
        name: 'defApprovalMode signers+pinned missing signers',
        path: writePolicy('mode-both.json', { ...validBase(), defApprovalMode: 'signers+pinned' }),
        expectMatch: /defApprovalMode 'signers\+pinned' requires approvedSigners/,
      },
    ];

    for (const tc of cases) {
      assert.throws(
        () => loadHostPolicy(tc.path, env),
        (err: unknown) => {
          assert.ok(err instanceof HostPolicyError, `${tc.name}: expected HostPolicyError, got ${String(err)}`);
          assert.match(err.message, tc.expectMatch, `${tc.name}: unexpected error message: ${err.message}`);
          return true;
        },
        `expected failure for ${tc.name}`,
      );
    }

    // Multiple violations reported together (not just the first)
    const multiBadPath = writePolicy('multi-bad.json', {
      remoteControl: false,
      defPolicy: 'warn',
      artifactPolicy: 'warn',
      allowCommandLane: 'yes',
      allowedWorkdirRoots: [],
      allowedCrews: [],
    });
    assert.throws(
      () => loadHostPolicy(multiBadPath, env),
      (err: unknown) => {
        assert.ok(err instanceof HostPolicyError);
        assert.ok(err.violations.length >= 7, `expected >= 7 violations, got ${err.violations.length}`);
        assert.ok(
          err.violations.some((v) => /allowCommandLane must be a boolean/.test(v)),
          `expected allowCommandLane boolean violation in ${JSON.stringify(err.violations)}`,
        );
        return true;
      },
    );

    // init / approve / revoke atomic 0600 helpers
    const initPath = join(dir, 'sub', 'host-policy.json');
    initHostPolicy(initPath);
    assert.equal(statSync(initPath).mode & 0o777, 0o600);
    // init refuses existing file
    assert.throws(() => initHostPolicy(initPath), /already exists/i);

    // approve merges steps deterministically and keeps 0600
    approveDigest(initPath, DIGEST_A, ['step-b', 'step-a']);
    assert.equal(statSync(initPath).mode & 0o777, 0o600);
    approveDigest(initPath, DIGEST_A, ['step-c', 'step-a']);
    const afterMerge = JSON.parse(readFileSync(initPath, 'utf8')) as {
      pinnedDigests: Record<string, { steps: '*' | string[] }>;
    };
    assert.deepEqual(afterMerge.pinnedDigests[DIGEST_A], { steps: ['step-a', 'step-b', 'step-c'] });

    // wildcard approve dominates step list
    approveDigest(initPath, DIGEST_A, '*');
    const afterStar = JSON.parse(readFileSync(initPath, 'utf8')) as {
      pinnedDigests: Record<string, { steps: '*' | string[] }>;
    };
    assert.deepEqual(afterStar.pinnedDigests[DIGEST_A], { steps: '*' });

    // revoke unknown digest throws without rewriting file
    const beforeRevokeUnknown = readFileSync(initPath, 'utf8');
    assert.throws(() => revokeDigest(initPath, DIGEST_B), /not pinned/i);
    assert.equal(readFileSync(initPath, 'utf8'), beforeRevokeUnknown);

    // revoke existing digest removes it and maintains 0600
    revokeDigest(initPath, DIGEST_A);
    assert.equal(statSync(initPath).mode & 0o777, 0o600);
    const afterRevoke = JSON.parse(readFileSync(initPath, 'utf8')) as {
      pinnedDigests: Record<string, unknown>;
    };
    assert.deepEqual(afterRevoke.pinnedDigests, {});

    // workdir prefix confusion check (/work vs /workshop)
    assert.equal(isWorkdirWithinAllowedRoots(join(workRoot, 'repo'), [workRoot]), true);
    assert.equal(isWorkdirWithinAllowedRoots(`${workRoot}shop/repo`, [workRoot]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host-validator: every ceiling dimension yields policy_denied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-val-'));
  try {
    const policyPath = join(dir, 'host-policy.json');
    writeFileSync(
      policyPath,
      JSON.stringify({
        remoteControl: true,
        defPolicy: 'enforce',
        allowedWorkdirRoots: [join(dir, 'work')],
        allowedCrews: ['crew-alpha'],
        allowedCapabilities: ['build', 'review:standard'],
        allowedHarnesses: {
          'harness-one': { models: ['model-a', 'model-b'], maxEffort: 'high' },
        },
        maxConcurrentAgents: 4,
        dispatchCap: 10,
        pinnedDigests: { [DIGEST_A]: { steps: '*' } },
        localAllowedOperators: ['op-alice'],
      }),
      { mode: 0o600 },
    );
    const policy = loadHostPolicy(policyPath, { OWENLOOP_CONFIG_DIR: dir });

    const validShift = {
      id: 'shift-1',
      name: 'primary',
      desiredState: 'running',
      crews: ['crew-alpha'],
      rosterOverrides: {
        'build:deep': [{ harness: 'harness-one', model: 'model-a', effort: 'high' }],
      },
      presetId: null,
      maxConcurrentAgents: 2,
      dispatchCap: 5,
      revision: 1,
      updatedBy: 'op-alice',
      updatedAt: '2026-12-17T00:00:00Z',
    };

    const accepted = validateDesiredShift(policy, validShift);
    assert.equal(accepted.ok, true);

    const violationCases: Array<{ dimension: string; mutate: (s: Record<string, unknown>) => Record<string, unknown> }> = [
      { dimension: 'crew', mutate: (s) => ({ ...s, crews: ['crew-forbidden'] }) },
      {
        dimension: 'capability',
        mutate: (s) => ({
          ...s,
          rosterOverrides: { deploy: [{ harness: 'harness-one', model: 'model-a', effort: 'low' }] },
        }),
      },
      {
        dimension: 'harness',
        mutate: (s) => ({
          ...s,
          rosterOverrides: { build: [{ harness: 'harness-other', model: 'model-a', effort: 'low' }] },
        }),
      },
      {
        dimension: 'model',
        mutate: (s) => ({
          ...s,
          rosterOverrides: { build: [{ harness: 'harness-one', model: 'model-disallowed', effort: 'low' }] },
        }),
      },
      {
        dimension: 'effort',
        mutate: (s) => ({
          ...s,
          rosterOverrides: { build: [{ harness: 'harness-one', model: 'model-a', effort: 'max' }] },
        }),
      },
      { dimension: 'maxConcurrentAgents', mutate: (s) => ({ ...s, maxConcurrentAgents: 8 }) },
      { dimension: 'dispatchCap', mutate: (s) => ({ ...s, dispatchCap: 20 }) },
      { dimension: 'operator', mutate: (s) => ({ ...s, updatedBy: 'op-mallory' }) },
      { dimension: 'shape', mutate: (s) => ({ ...s, desiredState: 'bogus-state' }) },
    ];

    for (const tc of violationCases) {
      const result = validateDesiredShift(policy, tc.mutate(structuredClone(validShift)));
      assert.equal(result.ok, false, `expected policy_denied for dimension ${tc.dimension}`);
      if (!result.ok) {
        assert.ok(
          result.violations.some((v) => v.dimension === tc.dimension),
          `expected violation dimension '${tc.dimension}', got ${JSON.stringify(result.violations)}`,
        );
      }
    }

    // Duplicate shift id yields shape violation for the later entry
    const batch = validateDesiredShifts(policy, [validShift, { ...validShift, revision: 2 }]);
    assert.equal(batch[0]?.ok, true);
    assert.equal(batch[1]?.ok, false);
    if (batch[1] && !batch[1].ok) {
      assert.ok(batch[1].violations.some((v) => v.dimension === 'shape' && /duplicate/i.test(v.detail)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host-snapshot: round-trip, 0600 permissions, disjoint h-policy dir, and fail-closed reader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-snap-'));
  try {
    clearHostPolicySnapshotCache();
    const policyPath = join(dir, 'host-policy.json');
    const signersPath = join(dir, 'allowed_signers');
    const signer = makeAllowedSignerLine('alice@example.com', 7);
    writeFileSync(signersPath, `${signer.line}\n`, { mode: 0o600 });
    writeFileSync(
      policyPath,
      JSON.stringify({
        remoteControl: true,
        defPolicy: 'enforce',
        allowedWorkdirRoots: [join(dir, 'work')],
        allowedCrews: ['crew-alpha'],
        allowedHarnesses: { 'harness-one': { models: '*', maxEffort: 'high' } },
        approvedSigners: { allowedSignersPath: signersPath },
        pinnedDigests: { [DIGEST_A]: { steps: ['builder'] } },
      }),
      { mode: 0o600 },
    );
    const policy = loadHostPolicy(policyPath, { OWENLOOP_CONFIG_DIR: dir });
    const baseStateDir = join(dir, 'state');
    const snapshot = buildHostPolicySnapshot({
      shiftId: 'shift-prod-1',
      revision: 3,
      policy,
      rosterOverrides: { build: [{ harness: 'harness-one', model: 'm1', effort: 'medium' }] },
    });

    const writtenPath = writeHostPolicySnapshot(baseStateDir, snapshot);
    const id6 = deriveHostShiftId6('shift-prod-1');
    assert.equal(writtenPath, hostPolicySnapshotPath(baseStateDir, 'shift-prod-1'));
    assert.equal(writtenPath, join(baseStateDir, 'h-policy', `${id6}.json`));
    assert.equal(writtenPath.includes(`${join(baseStateDir, 'h', id6)}`), false);
    assert.equal(statSync(writtenPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(baseStateDir, 'h-policy')).mode & 0o777, 0o700);

    // Unmanaged mode returns undefined when env var absent
    assert.equal(readHostPolicySnapshot({}), undefined);

    // Managed mode returns validated frozen snapshot
    const loaded = readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: writtenPath });
    assert.ok(loaded);
    assert.equal(loaded.shiftId, 'shift-prod-1');
    assert.equal(loaded.revision, 3);
    assert.equal(loaded.policy.allowCommandLane, false);
    assert.deepEqual(loaded.approvedSignerKeyIds, [signer.keyId]);
    assert.equal(Object.isFrozen(loaded), true);

    // Snapshot round-trip with allowCommandLane: true and shiftBootInvariantsChanged
    const cmdPolicyPath = join(dir, 'host-policy-cmd.json');
    writeFileSync(
      cmdPolicyPath,
      JSON.stringify({
        remoteControl: true,
        defPolicy: 'enforce',
        allowCommandLane: true,
        allowedWorkdirRoots: [join(dir, 'work')],
        allowedCrews: ['crew-alpha'],
        allowedHarnesses: { 'harness-one': { models: '*', maxEffort: 'high' } },
        approvedSigners: { allowedSignersPath: signersPath },
        pinnedDigests: { [DIGEST_A]: { steps: ['builder'] } },
      }),
      { mode: 0o600 },
    );
    const cmdPolicy = loadHostPolicy(cmdPolicyPath, { OWENLOOP_CONFIG_DIR: dir });
    const cmdSnapshot = buildHostPolicySnapshot({
      shiftId: 'shift-prod-1',
      revision: 3,
      policy: cmdPolicy,
      rosterOverrides: { build: [{ harness: 'harness-one', model: 'm1', effort: 'medium' }] },
    });
    assert.equal(shiftBootInvariantsChanged(snapshot, snapshot), false);
    assert.equal(shiftBootInvariantsChanged(cmdSnapshot, cmdSnapshot), false);
    assert.equal(shiftBootInvariantsChanged(snapshot, cmdSnapshot), true);
    assert.equal(shiftBootInvariantsChanged(cmdSnapshot, snapshot), true);

    const cmdWrittenPath = writeHostPolicySnapshot(baseStateDir, cmdSnapshot);
    const loadedCmd = readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: cmdWrittenPath });
    assert.ok(loadedCmd);
    assert.equal(loadedCmd.policy.allowCommandLane, true);

    // Missing or non-boolean allowCommandLane in snapshot fails closed
    for (const badAllow of [undefined, 'true', 1]) {
      const badPolicy: Record<string, unknown> = { ...snapshot.policy };
      if (badAllow === undefined) {
        delete badPolicy['allowCommandLane'];
      } else {
        badPolicy['allowCommandLane'] = badAllow;
      }
      writeFileSync(writtenPath, JSON.stringify({ ...snapshot, policy: badPolicy }), { mode: 0o600 });
      clearHostPolicySnapshotCache();
      assert.throws(
        () => readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: writtenPath }),
        HostPolicySnapshotError,
      );
    }

    // Restore valid snapshot before subsequent mode/corrupt/delete checks
    writeHostPolicySnapshot(baseStateDir, snapshot);

    // Wrong file mode fails closed
    chmodSync(writtenPath, 0o644);
    assert.throws(
      () => readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: writtenPath }),
      HostPolicySnapshotError,
    );
    chmodSync(writtenPath, 0o600);

    // Malformed JSON fails closed
    writeFileSync(writtenPath, '{broken', { mode: 0o600 });
    assert.throws(
      () => readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: writtenPath }),
      HostPolicySnapshotError,
    );

    // Unsupported version fails closed
    writeFileSync(writtenPath, JSON.stringify({ ...snapshot, version: 99 }), { mode: 0o600 });
    assert.throws(
      () => readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: writtenPath }),
      HostPolicySnapshotError,
    );

    // Deleted mid-run fails closed
    unlinkSync(writtenPath);
    assert.throws(
      () => readHostPolicySnapshot({ [HOST_POLICY_SNAPSHOT_ENV]: writtenPath }),
      HostPolicySnapshotError,
    );
  } finally {
    clearHostPolicySnapshotCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host-policy: allowedScopes enforces strict validation, canonical sorting, and DesiredShift ceiling', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-scopes-'));
  try {
    const policyPath = join(dir, 'host-policy.json');
    const basePolicy = {
      remoteControl: true,
      defPolicy: 'enforce',
      allowedWorkdirRoots: [join(dir, 'work')],
      allowedCrews: ['crew-alpha'],
      pinnedDigests: { [DIGEST_A]: { steps: '*' } },
    };

    // Valid allowedScopes is canonically sorted & deduped.
    writeFileSync(
      policyPath,
      JSON.stringify({ ...basePolicy, allowedScopes: [' repo-b ', 'repo-a', 'repo-b'] }),
      { mode: 0o600 },
    );
    const loaded = loadHostPolicy(policyPath, { OWENLOOP_CONFIG_DIR: dir });
    assert.deepEqual(loaded.allowedScopes, ['repo-a', 'repo-b']);

    // hostEnvelopePolicy() includes allowedScopes when defined and omits it when absent.
    const envWithScopes = hostEnvelopePolicy(loaded, ['codex']);
    assert.deepEqual(envWithScopes.allowedScopes, ['repo-a', 'repo-b']);

    writeFileSync(policyPath, JSON.stringify(basePolicy), { mode: 0o600 });
    const loadedWithoutScopes = loadHostPolicy(policyPath, { OWENLOOP_CONFIG_DIR: dir });
    const envWithoutScopes = hostEnvelopePolicy(loadedWithoutScopes, ['codex']);
    assert.equal(Object.hasOwn(envWithoutScopes, 'allowedScopes'), false);

    // Restore scoped policy for DesiredShift ceiling checks below.
    writeFileSync(
      policyPath,
      JSON.stringify({ ...basePolicy, allowedScopes: [' repo-b ', 'repo-a', 'repo-b'] }),
      { mode: 0o600 },
    );

    // DesiredShift must specify scopes within allowedScopes (omitting or widening fails closed).
    const baseShift = {
      id: 'shift-1',
      name: 'primary',
      desiredState: 'running',
      crews: ['crew-alpha'],
      revision: 1,
    };
    assert.equal(validateDesiredShift(loaded, { ...baseShift, scopes: ['repo-b', 'repo-a'] }).ok, true);
    const missingScopes = validateDesiredShift(loaded, baseShift);
    assert.equal(missingScopes.ok, false);
    if (!missingScopes.ok) {
      assert.ok(missingScopes.violations.some((v) => v.dimension === 'scope'));
    }
    const disallowedScope = validateDesiredShift(loaded, { ...baseShift, scopes: ['repo-a', 'repo-evil'] });
    assert.equal(disallowedScope.ok, false);
    if (!disallowedScope.ok) {
      assert.ok(disallowedScope.violations.some((v) => v.dimension === 'scope' && v.detail.includes('repo-evil')));
    }

    // Invalid allowedScopes values fail closed on policy load.
    for (const bad of [[], [''], ['-bad'], ['a\nb'], ['a\x00b'], ['x'.repeat(201)]]) {
      writeFileSync(policyPath, JSON.stringify({ ...basePolicy, allowedScopes: bad }), { mode: 0o600 });
      assert.throws(() => loadHostPolicy(policyPath, { OWENLOOP_CONFIG_DIR: dir }), HostPolicyError);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
