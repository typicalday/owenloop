import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { packBundle } from '../../../src/bundle/index.ts';
import { DSSE_SSH_NAMESPACE, dsseSignPublication } from '../../../src/crypto/dsse.ts';
import { publicKeyDescriptor } from '../../../src/crypto/keys.ts';
import { createSshSigner } from '../../../src/crypto/ssh.ts';
import { canonicalJsonBytes, defaultRecoveryMarkerDir } from '../../../src/install.ts';
import {
  createBundleIngestor,
  createPreCommitVerifier,
  defDigest,
  globalStoreRoot,
  installWorkflowBundle,
  workflowStoreStatePaths,
} from '../../../src/store/index.ts';
import { writeBundleSource } from '../../../test/helpers/store-fixture.ts';
import { createConsumedVerifier } from '../src/consumed-verifier.ts';
import {
  createDefaultStoreInstructionResolver,
  hostRecoveryFactory,
} from '../src/exec/instructions.ts';
import type { ManagedShiftPolicySnapshot } from '../src/host/snapshot.ts';
import type { OrderPacket } from '../src/hub/types.ts';

const AGENT_WORKFLOW = [
  'name: host-pin-wf',
  'inputs:',
  '  - name: seed',
  '    seedOwed: true',
  'steps:',
  '  - name: builder',
  '    consumes: [seed]',
  '    produces: [out]',
  '    capabilities: [build]',
  '    body: Build the feature.',
  '  - name: reviewer',
  '    consumes: [out]',
  '    produces: [verdict]',
  '    terminal: true',
  '    capabilities: [review]',
  '    body: Review the feature.',
  '',
].join('\n');

function cleanupDir(dir: string): void {
  const makeWritable = (p: string): void => {
    try {
      chmodSync(p, 0o700);
    } catch {
      // ignore
    }
    try {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        const child = join(p, entry.name);
        if (entry.isDirectory()) makeWritable(child);
        else {
          try {
            chmodSync(child, 0o600);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  };
  makeWritable(dir);
  rmSync(dir, { recursive: true, force: true });
}

interface KeyFixture {
  keyPath: string;
  keyId: string;
  allowedSignerLine: string;
}

function makeKey(dir: string, name: string): KeyFixture {
  const keyPath = join(dir, name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], { stdio: 'ignore' });
  const desc = publicKeyDescriptor(readFileSync(`${keyPath}.pub`, 'utf8'));
  return {
    keyPath,
    keyId: desc.keyid,
    allowedSignerLine: `${name}@example.com ${desc.openSshPublicKey}`,
  };
}

async function signBundle(packed: ReturnType<typeof packBundle>, key: KeyFixture): Promise<Uint8Array> {
  const signer = createSshSigner({ namespace: DSSE_SSH_NAMESPACE, signKeyPath: key.keyPath });
  const signed = await dsseSignPublication(
    Buffer.from(
      canonicalJsonBytes({
        digest: packed.digest,
        name: packed.manifest.package.name,
        version: packed.manifest.package.version,
        publisherKeyId: key.keyId,
        timestamp: Date.now(),
      }),
    ),
    signer,
  );
  return canonicalJsonBytes(signed.envelope);
}

async function installBundleIntoHome(args: {
  home: string;
  projectRoot: string;
  packed: ReturnType<typeof packBundle>;
  dsseBytes?: Uint8Array;
  env: Record<string, string | undefined>;
  allowedSignersText?: string;
  approvedSignerKeyIds?: readonly string[];
  policy?: 'enforce' | 'warn' | 'off';
}): Promise<void> {
  const globalRoot = globalStoreRoot(args.home);
  const paths = workflowStoreStatePaths(globalRoot);
  await installWorkflowBundle({
    bytes: args.packed.bytes,
    source: { kind: 'url', url: `https://hub.example/api/bundles/${args.packed.digest}` },
    root: globalRoot,
    level: 'global',
    projectRoot: args.projectRoot,
    globalRoot,
    lockPath: paths.lockPath,
    journalPath: paths.journalPath,
    recoveryMarkerDir: defaultRecoveryMarkerDir(args.home),
    ingestor: createBundleIngestor(),
    verifier: createPreCommitVerifier({
      env: args.env,
      policy: args.policy ?? 'enforce',
      ...(args.allowedSignersText !== undefined ? { allowedSignersText: args.allowedSignersText } : {}),
      ...(args.approvedSignerKeyIds !== undefined ? { approvedSignerKeyIds: args.approvedSignerKeyIds } : {}),
    }),
    expectedDigest: defDigest(args.packed.digest),
    verificationEvidence: {
      publication: args.dsseBytes !== undefined
        ? { state: 'signed', dsseBytes: args.dsseBytes }
        : { state: 'unsigned' },
    },
  });
}

function makeOrder(defDigest: string, step: string): OrderPacket {
  return {
    workflow: 'wf_pin',
    run: 'run_pin',
    step,
    key: '',
    defDigest,
    inputs: ['seed'],
    outputs: ['out'],
    consumes: { seed: { text: 'hello' } },
    owes: [{ path: 'out', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
  };
}

function makeSnapshot(overrides: Partial<ManagedShiftPolicySnapshot> & {
  policyOverrides?: Partial<ManagedShiftPolicySnapshot['policy']>;
}): ManagedShiftPolicySnapshot {
  const { policyOverrides, ...rest } = overrides;
  return {
    version: 1,
    shiftId: 'shift-1',
    revision: 1,
    approvedSignerKeyIds: [],
    rosterOverrides: {},
    ...rest,
    policy: {
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      allowCommandLane: false,
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRoots: ['/tmp'],
      defApprovalMode: 'pinned',
      allowHubAutoFetch: false,
      ...policyOverrides,
    },
  };
}

test('host-pinning: pinnedDigests steps and defApprovalMode gate instruction resolution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-pin-'));
  try {
    const home = join(dir, 'home');
    const projectRoot = join(dir, 'project');
    mkdirSync(join(home, '.owenloop'), { recursive: true, mode: 0o700 });
    mkdirSync(projectRoot, { recursive: true });

    const approvedKey = makeKey(dir, 'approved');
    const orgOnlyKey = makeKey(dir, 'orgonly');
    // Put BOTH keys in the org/local allowed_signers file
    writeFileSync(
      join(home, '.owenloop', 'allowed_signers'),
      `${approvedKey.allowedSignerLine}\n${orgOnlyKey.allowedSignerLine}\n`,
      { mode: 0o600 },
    );

    const sourceDir = writeBundleSource({ name: 'host-pin-wf', workflow: AGENT_WORKFLOW });
    const packed = packBundle(sourceDir);
    const approvedDsse = await signBundle(packed, approvedKey);

    const env = { HOME: home, OWENLOOP_DEF_POLICY: 'off', OWENLOOP_ARTIFACT_POLICY: 'off' };
    await installBundleIntoHome({
      home,
      projectRoot,
      packed,
      dsseBytes: approvedDsse,
      env,
      policy: 'enforce',
    });

    // 1. Mode 'pinned': digest pinned to ['builder'] allows builder, refuses reviewer, refuses unpinned digest
    const pinnedSnapshot = makeSnapshot({
      policyOverrides: {
        defApprovalMode: 'pinned',
        pinnedDigests: { [packed.digest]: { steps: ['builder'] } },
      },
    });
    const pinnedResolver = createDefaultStoreInstructionResolver({
      cwd: projectRoot,
      env,
      hostPolicySnapshot: pinnedSnapshot,
    });
    const okBuilder = await pinnedResolver.resolveStep(makeOrder(packed.digest, 'builder'));
    assert.equal(okBuilder.ok, true);
    const badReviewer = await pinnedResolver.resolveStep(makeOrder(packed.digest, 'reviewer'));
    assert.equal(badReviewer.ok, false);
    if (!badReviewer.ok) {
      assert.equal(badReviewer.kind, 'unverified-def');
      assert.match(badReviewer.reason, /step 'reviewer' is not allowed/i);
    }

    // Mode 'pinned' with different digest refuses
    const wrongDigestSnapshot = makeSnapshot({
      policyOverrides: {
        defApprovalMode: 'pinned',
        pinnedDigests: { ['f'.repeat(64)]: { steps: '*' } },
      },
    });
    const wrongDigestResolver = createDefaultStoreInstructionResolver({
      cwd: projectRoot,
      env,
      hostPolicySnapshot: wrongDigestSnapshot,
    });
    const refusedUnpinned = await wrongDigestResolver.resolveStep(makeOrder(packed.digest, 'builder'));
    assert.equal(refusedUnpinned.ok, false);
    if (!refusedUnpinned.ok) {
      assert.equal(refusedUnpinned.kind, 'unverified-def');
      assert.match(refusedUnpinned.reason, /not in host pinnedDigests/i);
    }

    // 1b. Mode 'pinned' with approvedSigners configured to Key A still accepts a validly
    //     pinned bundle signed by Key B, while continuing to refuse disallowed steps and unpinned digests.
    const keyBSourceDir = writeBundleSource({
      name: 'host-pin-wf-keyb',
      workflow: AGENT_WORKFLOW.replace('name: host-pin-wf', 'name: host-pin-wf-keyb'),
    });
    const keyBPacked = packBundle(keyBSourceDir);
    const keyBDsse = await signBundle(keyBPacked, orgOnlyKey);
    await installBundleIntoHome({
      home,
      projectRoot,
      packed: keyBPacked,
      dsseBytes: keyBDsse,
      env,
      policy: 'enforce',
    });
    const pinnedWithSignersSnapshot = makeSnapshot({
      allowedSignersText: `${approvedKey.allowedSignerLine}\n`,
      approvedSignerKeyIds: [approvedKey.keyId],
      policyOverrides: {
        defApprovalMode: 'pinned',
        pinnedDigests: { [keyBPacked.digest]: { steps: ['builder'] } },
      },
    });
    const pinnedWithSignersResolver = createDefaultStoreInstructionResolver({
      cwd: projectRoot,
      env,
      hostPolicySnapshot: pinnedWithSignersSnapshot,
    });
    const okKeyBBuilder = await pinnedWithSignersResolver.resolveStep(makeOrder(keyBPacked.digest, 'builder'));
    assert.equal(okKeyBBuilder.ok, true, 'defApprovalMode=pinned must allow a pinned bundle signed by a non-approvedSigners key');
    const badKeyBReviewer = await pinnedWithSignersResolver.resolveStep(makeOrder(keyBPacked.digest, 'reviewer'));
    assert.equal(badKeyBReviewer.ok, false);
    if (!badKeyBReviewer.ok) {
      assert.equal(badKeyBReviewer.kind, 'unverified-def');
      assert.match(badKeyBReviewer.reason, /step 'reviewer' is not allowed/i);
    }
    const badUnpinnedWithSigners = await pinnedWithSignersResolver.resolveStep(makeOrder(packed.digest, 'builder'));
    assert.equal(badUnpinnedWithSigners.ok, false);
    if (!badUnpinnedWithSigners.ok) {
      assert.equal(badUnpinnedWithSigners.kind, 'unverified-def');
      assert.match(badUnpinnedWithSigners.reason, /not in host pinnedDigests/i);
    }

    // 2. Mode 'signers': approved key passes; org-only key (not in snapshot) is refused even when env has defPolicy=off
    const signersSnapshot = makeSnapshot({
      allowedSignersText: `${approvedKey.allowedSignerLine}\n`,
      approvedSignerKeyIds: [approvedKey.keyId],
      policyOverrides: {
        defApprovalMode: 'signers',
      },
    });
    const signersResolver = createDefaultStoreInstructionResolver({
      cwd: projectRoot,
      env,
      hostPolicySnapshot: signersSnapshot,
    });
    assert.equal((await signersResolver.resolveStep(makeOrder(packed.digest, 'reviewer'))).ok, true);

    // Re-install signed by orgOnlyKey into a second home
    const home2 = join(dir, 'home2');
    mkdirSync(join(home2, '.owenloop'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home2, '.owenloop', 'allowed_signers'),
      `${approvedKey.allowedSignerLine}\n${orgOnlyKey.allowedSignerLine}\n`,
      { mode: 0o600 },
    );
    const orgOnlyDsse = await signBundle(packed, orgOnlyKey);
    const env2 = { HOME: home2, OWENLOOP_DEF_POLICY: 'off' };
    await installBundleIntoHome({ home: home2, projectRoot, packed, dsseBytes: orgOnlyDsse, env: env2, policy: 'enforce' });

    const signersResolver2 = createDefaultStoreInstructionResolver({
      cwd: projectRoot,
      env: env2,
      hostPolicySnapshot: signersSnapshot,
    });
    const refusedOrgOnly = await signersResolver2.resolveStep(makeOrder(packed.digest, 'builder'));
    assert.equal(refusedOrgOnly.ok, false);
    if (!refusedOrgOnly.ok) {
      assert.equal(refusedOrgOnly.kind, 'unverified-def');
    }

    // 3. Mode 'signers+pinned': requires BOTH valid approved signer AND matching digest+step pin
    const bothSnapshot = makeSnapshot({
      allowedSignersText: `${approvedKey.allowedSignerLine}\n`,
      approvedSignerKeyIds: [approvedKey.keyId],
      policyOverrides: {
        defApprovalMode: 'signers+pinned',
        pinnedDigests: { [packed.digest]: { steps: ['builder'] } },
      },
    });
    const bothResolverApproved = createDefaultStoreInstructionResolver({
      cwd: projectRoot,
      env,
      hostPolicySnapshot: bothSnapshot,
    });
    assert.equal((await bothResolverApproved.resolveStep(makeOrder(packed.digest, 'builder'))).ok, true);
    assert.equal((await bothResolverApproved.resolveStep(makeOrder(packed.digest, 'reviewer'))).ok, false);

    // Signed by orgOnlyKey even though digest+step is pinned -> refused
    const bothResolverOrgOnly = createDefaultStoreInstructionResolver({
      cwd: projectRoot,
      env: env2,
      hostPolicySnapshot: bothSnapshot,
    });
    assert.equal((await bothResolverOrgOnly.resolveStep(makeOrder(packed.digest, 'builder'))).ok, false);

    // 4. Consumed artifact verifier enforces artifactPolicy='enforce' under snapshot even when env sets 'off'
    const consumedVerifier = createConsumedVerifier({
      env,
      now: () => Date.now(),
      artifactPolicy: 'off',
      hostPolicySnapshot: pinnedSnapshot,
    });
    const consumedRes = await consumedVerifier(makeOrder(packed.digest, 'builder'), { hardRule: false });
    assert.equal(consumedRes.ok, false);
  } finally {
    cleanupDir(dir);
  }
});

test('host-pinning: approvedSigners replace org trust in pre-commit verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-precommit-'));
  try {
    const home = join(dir, 'home');
    const projectRoot = join(dir, 'project');
    mkdirSync(join(home, '.owenloop'), { recursive: true, mode: 0o700 });
    mkdirSync(projectRoot, { recursive: true });

    const approvedKey = makeKey(dir, 'approved');
    const orgKey = makeKey(dir, 'org');

    // Org allowed_signers trusts ONLY orgKey (and would accept orgKey-signed bundles)
    writeFileSync(
      join(home, '.owenloop', 'allowed_signers'),
      `${orgKey.allowedSignerLine}\n${approvedKey.allowedSignerLine}\n`,
      { mode: 0o600 },
    );

    const sourceDir = writeBundleSource({ name: 'host-pin-wf', workflow: AGENT_WORKFLOW });
    const packed = packBundle(sourceDir);
    const orgDsse = await signBundle(packed, orgKey);
    const approvedDsse = await signBundle(packed, approvedKey);

    const env = { HOME: home, OWENLOOP_DEF_POLICY: 'enforce' };

    // Bundle signed by orgKey (trusted by org roster) is REJECTED when approvedSigners only lists approvedKey
    await assert.rejects(
      installBundleIntoHome({
        home,
        projectRoot,
        packed,
        dsseBytes: orgDsse,
        env,
        policy: 'enforce',
        allowedSignersText: `${approvedKey.allowedSignerLine}\n`,
        approvedSignerKeyIds: [approvedKey.keyId],
      }),
      /not authorized|not in approvedSignerKeyIds|signature|verification/i,
    );

    // Bundle signed by approvedKey PASSES
    await installBundleIntoHome({
      home,
      projectRoot,
      packed,
      dsseBytes: approvedDsse,
      env,
      policy: 'enforce',
      allowedSignersText: `${approvedKey.allowedSignerLine}\n`,
      approvedSignerKeyIds: [approvedKey.keyId],
    });
  } finally {
    cleanupDir(dir);
  }
});

test('host-pinning: allowHubAutoFetch false disables hub bundle recovery at the shared factory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-host-autofetch-'));
  try {
    const base = {
      origin: 'https://hub.example',
      token: 'tok-test',
      home: dir,
      projectRoot: join(dir, 'project'),
      env: { HOME: dir },
    };

    // Unmanaged (no snapshot) returns a handler
    assert.ok(hostRecoveryFactory(undefined, base) !== undefined);

    // Managed with allowHubAutoFetch: false returns undefined
    const disabledSnapshot = makeSnapshot({
      policyOverrides: { allowHubAutoFetch: false },
    });
    assert.equal(hostRecoveryFactory(disabledSnapshot, base), undefined);

    // Managed with allowHubAutoFetch: true returns a handler
    const enabledSnapshot = makeSnapshot({
      allowedSignersText: 'alice@example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n',
      approvedSignerKeyIds: ['SHA256:testkey'],
      policyOverrides: {
        defApprovalMode: 'signers',
        allowHubAutoFetch: true,
      },
    });
    assert.ok(hostRecoveryFactory(enabledSnapshot, base) !== undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
