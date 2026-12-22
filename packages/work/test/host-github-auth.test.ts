import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadHostPolicy } from '../src/host/policy.ts';
import {
  createDefaultReconcilerDeps,
  redactGithubSecrets,
  resolveManagedShiftGithubEnv,
} from '../src/host/reconciler.ts';
import {
  buildHostPolicySnapshot,
  writeHostPolicySnapshot,
} from '../src/host/snapshot.ts';
import { strippedOwenloopEnv } from './helpers/ambient-env.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = join(REPO_ROOT, 'bin', 'owenloop.mjs');
const DIGEST_A = 'a'.repeat(64);

test('resolveManagedShiftGithubEnv: env inherits GH_TOKEN without spawning gh', async () => {
  let called = 0;
  const env = await resolveManagedShiftGithubEnv(
    { PATH: '/usr/bin', GH_TOKEN: 'ghp_inherited_token', GITHUB_TOKEN: 'gho_other' },
    'env',
    {
      execGhAuthToken: async () => {
        called += 1;
        return 'ghp_unexpected';
      },
    },
  );
  assert.equal(called, 0);
  assert.equal(env['GH_TOKEN'], 'ghp_inherited_token');
  assert.equal(env['GITHUB_TOKEN'], 'gho_other');
});

test('resolveManagedShiftGithubEnv: none strips GH_TOKEN and GITHUB_TOKEN without spawning gh', async () => {
  let called = 0;
  const env = await resolveManagedShiftGithubEnv(
    { PATH: '/usr/bin', GH_TOKEN: 'ghp_strip_me', GITHUB_TOKEN: 'github_pat_strip_me' },
    'none',
    {
      execGhAuthToken: async () => {
        called += 1;
        return 'ghp_unexpected';
      },
    },
  );
  assert.equal(called, 0);
  assert.equal('GH_TOKEN' in env, false);
  assert.equal('GITHUB_TOKEN' in env, false);
  assert.equal(env['PATH'], '/usr/bin');
});

test('resolveManagedShiftGithubEnv: gh resolves token in-memory with bounded timeout and never persists to snapshots or logs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ol-gh-mem-'));
  try {
    const workRoot = join(dir, 'work');
    mkdirSync(workRoot, { recursive: true });
    const policyPath = join(dir, 'host-policy.json');
    writeFileSync(
      policyPath,
      JSON.stringify({
        remoteControl: true,
        defPolicy: 'enforce',
        allowedWorkdirRoots: [workRoot],
        allowedCrews: ['delivery'],
        pinnedDigests: { [DIGEST_A]: { steps: '*' } },
      }),
      { mode: 0o600 },
    );
    chmodSync(policyPath, 0o600);
    const policy = loadHostPolicy(policyPath, { OWENLOOP_CONFIG_DIR: dir });

    let observedTimeout = 0;
    const logs: string[] = [];
    const baseEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
    const resolved = await resolveManagedShiftGithubEnv(baseEnv, 'gh', {
      timeoutMs: 4_500,
      err: (line) => logs.push(line),
      execGhAuthToken: async (_env, timeoutMs) => {
        observedTimeout = timeoutMs;
        return 'ghp_MEMORY_ONLY_SECRET_123456\n';
      },
    });
    assert.equal(observedTimeout, 4_500);
    assert.equal(resolved['GH_TOKEN'], 'ghp_MEMORY_ONLY_SECRET_123456');
    // Original baseEnv was not mutated
    assert.equal(baseEnv['GH_TOKEN'], undefined);
    assert.equal(logs.length, 0);

    // Pre-existing GH_TOKEN skips gh invocation
    let callsWithExisting = 0;
    const kept = await resolveManagedShiftGithubEnv(
      { PATH: '/usr/bin', GH_TOKEN: 'ghp_ALREADY_SET' },
      'gh',
      {
        execGhAuthToken: async () => {
          callsWithExisting += 1;
          return 'ghp_OTHER';
        },
      },
    );
    assert.equal(callsWithExisting, 0);
    assert.equal(kept['GH_TOKEN'], 'ghp_ALREADY_SET');

    // Verify h-policy snapshot written by reconciler never contains GH_TOKEN
    const snapshot = buildHostPolicySnapshot({
      shiftId: 'shift-gh-1',
      revision: 1,
      policy,
      shiftCrews: ['delivery'],
    });
    const snapshotPath = writeHostPolicySnapshot(dir, snapshot);
    const snapshotText = readFileSync(snapshotPath, 'utf8');
    assert.equal(snapshotText.includes('GH_TOKEN'), false);
    assert.equal(snapshotText.includes('ghp_MEMORY_ONLY_SECRET_123456'), false);

    // Ensure createDefaultReconcilerDeps accepts githubAuth + execGhAuthToken cleanly
    const deps = createDefaultReconcilerDeps({
      policy,
      baseStateDir: dir,
      origin: 'https://hub.example.test',
      account: 'default',
      env: baseEnv,
      githubAuth: 'gh',
      execGhAuthToken: async () => 'ghp_MEMORY_ONLY_SECRET_123456',
      err: (line) => logs.push(line),
    });
    assert.equal(deps.policy, policy);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveManagedShiftGithubEnv: gh failure redacts secret-bearing errors and continues non-fatally', async () => {
  const warnings: string[] = [];
  const env = await resolveManagedShiftGithubEnv({ PATH: '/usr/bin' }, 'gh', {
    err: (line) => warnings.push(line),
    execGhAuthToken: async () => {
      throw new Error(
        'gh failed: invalid ghp_SECRETVALUE12345 and github_pat_ANOTHERSECRET67890 with Bearer supersecrettoken token=rawsecret',
      );
    },
  });
  assert.equal(env['GH_TOKEN'], undefined);
  assert.equal(warnings.length, 1);
  const warning = warnings[0]!;
  assert.match(warning, /gh auth token failed/i);
  assert.match(warning, /continuing without GH_TOKEN/i);
  assert.equal(warning.includes('ghp_SECRETVALUE12345'), false);
  assert.equal(warning.includes('github_pat_ANOTHERSECRET67890'), false);
  assert.equal(warning.includes('supersecrettoken'), false);
  assert.equal(warning.includes('rawsecret'), false);
  assert.ok(warning.includes('<redacted>'));

  // Direct redactor checks
  assert.equal(redactGithubSecrets('gho_abc123'), '<redacted>');
  assert.equal(redactGithubSecrets('github_pat_xyz_999'), '<redacted>');
  assert.equal(redactGithubSecrets('Authorization: Bearer tok_secret_val'), 'Authorization: Bearer <redacted>');
});

test('owenloop host start rejects invalid --github-auth and invalid OWENLOOP_HOST_GH_AUTH fail-closed with exit 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ol-gh-cli-'));
  try {
    const baseEnv = {
      ...process.env,
      ...strippedOwenloopEnv(),
      HOME: dir,
      OWENLOOP_CONFIG_DIR: dir,
      OWENLOOP_NO_KEYCHAIN: '1',
    };

    const badFlag = spawnSync(
      process.execPath,
      [BIN, 'host', 'start', '--github-auth', 'invalid-mode'],
      { encoding: 'utf8', env: baseEnv },
    );
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /invalid --github-auth 'invalid-mode'/i);

    const badEnv = spawnSync(
      process.execPath,
      [BIN, 'host', 'start'],
      { encoding: 'utf8', env: { ...baseEnv, OWENLOOP_HOST_GH_AUTH: 'shell' } },
    );
    assert.equal(badEnv.status, 2);
    assert.match(badEnv.stderr, /invalid OWENLOOP_HOST_GH_AUTH 'shell'/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
