import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mainAsync } from '../src/cli.ts';
import type { CliIO, Keychain } from '../src/cli.ts';
import { fakeKeychain, kcHuman, kcKey, routedFetch } from './hubkit.ts';
import { createCoordinationHubFixture } from './coordination-hub-fixture.ts';

const ORIGIN = 'https://hub.coord-cli.test';
const SOURCE_DEF_DIGEST = `sha256:${'1'.repeat(64)}`;
const DEST_DEF_DIGEST = `sha256:${'2'.repeat(64)}`;

interface CliTestHarness {
  cwd: string;
  home: string;
  keychain: Keychain;
  store: Map<string, string>;
  run(argv: string[], opts?: {
    fetch?: typeof globalThis.fetch;
    env?: Record<string, string | undefined>;
    readStdin?: () => Promise<string>;
    keychain?: Keychain;
  }): Promise<{ code: number; out: string; err: string }>;
  bindHub(hubUrl?: string): void;
  cleanup(): void;
}

function makeHarness(): CliTestHarness {
  const root = mkdtempSync(join(tmpdir(), 'owenloop-coord-cli-'));
  const cwd = join(root, 'work');
  const home = join(root, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  const { keychain, store } = fakeKeychain();

  return {
    cwd,
    home,
    keychain,
    store,
    bindHub(hubUrl = ORIGIN) {
      mkdirSync(join(cwd, '.owenloop'), { recursive: true });
      writeFileSync(join(cwd, '.owenloop', 'hub.json'), JSON.stringify({ hub: hubUrl }));
    },
    async run(argv, opts = {}) {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIO = {
        cwd,
        env: { HOME: home, ...(opts.env ?? {}) },
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        keychain: opts.keychain ?? keychain,
        ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
        ...(opts.readStdin === undefined ? {} : { readStdin: opts.readStdin }),
      };
      const code = await mainAsync(argv, io);
      return { code, out: out.join('\n'), err: err.join('\n') };
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('coordination CLI end-to-end covers service-identities, grants, claims, and outbox with least-privilege defaults', async () => {
  const h = makeHarness();
  try {
    h.bindHub(ORIGIN);
    const fixture = createCoordinationHubFixture();
    fixture.addPrincipal({
      token: 'tok_admin_oauth',
      kind: 'member',
      id: 'usr_admin',
      role: 'admin',
      canManageTokens: true,
    });
    const src = fixture.seedSourceArtifact({
      projectId: 'proj_cli',
      instanceId: 'wf_src_cli',
      defName: 'producer',
      defDigest: SOURCE_DEF_DIGEST,
      digestKind: 'bundle',
      path: 'approved',
      acceptedVersion: 1,
      value: { ready: true },
    });
    fixture.seedDestDef({
      defDigest: DEST_DEF_DIGEST,
      digestKind: 'bundle',
      workflowName: 'consumer',
    });

    // Seed human credential in keychain.
    h.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'oauth-pasted', accessToken: 'tok_admin_oauth' }));

    // 1. Mint zero-scope service identity into agent:default (store-only, zero olp_ leak).
    const mintRes = await h.run(['coordination', 'service-identities', 'create', 'default', '--json'], {
      fetch: fixture.fetch,
    });
    assert.equal(mintRes.code, 0, mintRes.err);
    assert.equal(mintRes.out.includes('olp_'), false);
    assert.equal(mintRes.err.includes('olp_'), false);
    const mintJson = JSON.parse(mintRes.out) as {
      ok: boolean;
      agentId: string;
      tokenId: string;
      name: string;
      scopes: string[];
      slot: string;
      storage: string;
    };
    assert.equal(mintJson.ok, true);
    assert.equal(mintJson.name, 'default');
    assert.deepEqual(mintJson.scopes, []);
    assert.equal(mintJson.slot, 'agent:default');
    assert.equal(mintJson.storage, 'keychain');
    assert.equal('token' in mintJson, false);

    // Verify minted token landed in agent:default slot.
    const storedAgentRaw = h.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'default' }));
    assert.ok(storedAgentRaw !== undefined);
    const storedAgent = JSON.parse(storedAgentRaw) as { kind: string; accessToken: string };
    assert.equal(storedAgent.kind, 'agent');
    assert.ok(storedAgent.accessToken.startsWith('olp_'));

    // 2. Create a grant from --input <file> (human slot).
    const grantInputPath = join(h.cwd, 'grant.json');
    writeFileSync(
      grantInputPath,
      JSON.stringify({
        agentId: mintJson.agentId,
        projectId: 'proj_cli',
        namespace: 'cli.queue',
        sourceAllowlist: [{ defDigest: SOURCE_DEF_DIGEST, digestKind: 'bundle', paths: ['approved'] }],
        destDigests: [{ defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' }],
        allowedOps: [
          'claim_acquire',
          'claim_inspect',
          'claim_renew',
          'claim_revoke',
          'claim_reconcile',
          'claim_supersede',
          'outcome_commit',
          'outbox_read',
          'outbox_ack',
        ],
        maxLeaseTtlMs: 60_000,
      }),
    );
    const grantCreate = await h.run(['coordination', 'grants', 'create', '--input', 'grant.json', '--json'], {
      fetch: fixture.fetch,
    });
    assert.equal(grantCreate.code, 0, grantCreate.err);
    const createdGrant = JSON.parse(grantCreate.out) as { grant: { grantId: string } };
    assert.ok(createdGrant.grant.grantId.length > 0);

    // 3. List grants as human (default) and as --as agent:default with --include-revoked boolean flag.
    const grantListHuman = await h.run(
      ['coordination', 'grants', 'list', '--include-revoked', '--project', 'proj_cli', '--json'],
      { fetch: fixture.fetch },
    );
    assert.equal(grantListHuman.code, 0, grantListHuman.err);
    assert.equal((JSON.parse(grantListHuman.out) as { grants: unknown[] }).grants.length, 1);

    const grantListAgent = await h.run(
      ['coordination', 'grants', 'list', '--as', 'agent:default', '--project', 'proj_cli', '--json'],
      { fetch: fixture.fetch },
    );
    assert.equal(grantListAgent.code, 0, grantListAgent.err);
    assert.equal((JSON.parse(grantListAgent.out) as { grants: unknown[] }).grants.length, 1);

    // 4. Acquire claim via --input - (stdin), defaulting to least-privilege agent:default.
    const acquirePayload = {
      projectId: 'proj_cli',
      namespace: 'cli.queue',
      resourceKey: 'slot-cli-1',
      requestId: 'req_cli_verbatim_1',
      members: [{
        projectId: 'proj_cli',
        instanceId: src.instanceId,
        defDigest: src.defDigest,
        digestKind: src.digestKind,
        path: src.path,
        acceptedVersion: src.acceptedVersion,
        valueDigest: src.valueDigest,
      }],
      destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
      leaseTtlMs: 30_000,
    };
    const acquireRes = await h.run(['coordination', 'claims', 'acquire', '--input', '-', '--json'], {
      fetch: fixture.fetch,
      readStdin: async () => JSON.stringify(acquirePayload),
    });
    assert.equal(acquireRes.code, 0, acquireRes.err);
    const acquired = JSON.parse(acquireRes.out) as { claim: { claimId: string; generation: number; claimedByKind: string } };
    assert.equal(acquired.claim.claimedByKind, 'agent');
    assert.equal(acquired.claim.generation, 1);

    // 5. List & get claims (default agent:default).
    const claimsList = await h.run(['coordination', 'claims', 'list', '--project', 'proj_cli', '--state', 'active', '--json'], {
      fetch: fixture.fetch,
    });
    assert.equal(claimsList.code, 0, claimsList.err);
    assert.equal((JSON.parse(claimsList.out) as { claims: unknown[] }).claims.length, 1);

    const claimGet = await h.run(['coordination', 'claims', 'get', acquired.claim.claimId, '--project', 'proj_cli', '--json'], {
      fetch: fixture.fetch,
    });
    assert.equal(claimGet.code, 0, claimGet.err);
    assert.equal((JSON.parse(claimGet.out) as { currentFenceGeneration: number }).currentFenceGeneration, 1);

    // 6. Renew claim using inline flags including boolean --external-effects-possible before positional/other flags.
    const claimRenew = await h.run(
      [
        'coordination',
        'claims',
        'renew',
        '--external-effects-possible',
        acquired.claim.claimId,
        '--project',
        'proj_cli',
        '--expected-generation',
        '1',
        '--lease-ttl-ms',
        '45000',
        '--json',
      ],
      { fetch: fixture.fetch },
    );
    assert.equal(claimRenew.code, 0, claimRenew.err);
    assert.equal((JSON.parse(claimRenew.out) as { claim: { externalEffectsPossible: boolean } }).claim.externalEffectsPossible, true);

    // 7. Commit outcomes via --input -.
    const commitRes = await h.run(
      ['coordination', 'claims', 'outcomes', acquired.claim.claimId, '--input', '-', '--json'],
      {
        fetch: fixture.fetch,
        readStdin: async () =>
          JSON.stringify({
            projectId: 'proj_cli',
            expectedGeneration: 1,
            requestId: 'commit_cli_1',
            outcomes: [{ ordinal: 0, outcomeType: 'cli.done', payload: { ok: true } }],
          }),
      },
    );
    assert.equal(commitRes.code, 0, commitRes.err);
    const committed = JSON.parse(commitRes.out) as { receipts: Array<{ receiptKey: string }> };
    const receiptKey = committed.receipts[0]!.receiptKey;

    // 8. List, get, and ack outbox receipts (default agent:default) with verbatim ackKey.
    const outboxList = await h.run(
      ['coordination', 'outbox', 'list', '--project', 'proj_cli', '--delivery-state', 'pending', '--json'],
      { fetch: fixture.fetch },
    );
    assert.equal(outboxList.code, 0, outboxList.err);
    assert.equal((JSON.parse(outboxList.out) as { receipts: unknown[] }).receipts.length, 1);

    const outboxGet = await h.run(
      ['coordination', 'outbox', 'get', receiptKey, '--project', 'proj_cli', '--json'],
      { fetch: fixture.fetch },
    );
    assert.equal(outboxGet.code, 0, outboxGet.err);
    assert.equal((JSON.parse(outboxGet.out) as { receipt: { receiptKey: string } }).receipt.receiptKey, receiptKey);

    const outboxAck = await h.run(
      ['coordination', 'outbox', 'ack', receiptKey, '--project', 'proj_cli', '--ack-key', 'ack_cli_verbatim_1', '--json'],
      { fetch: fixture.fetch },
    );
    assert.equal(outboxAck.code, 0, outboxAck.err);
    const acked = JSON.parse(outboxAck.out) as { receipt: { deliveryState: string; ackKey: string }; replayed: boolean };
    assert.equal(acked.receipt.deliveryState, 'acked');
    assert.equal(acked.receipt.ackKey, 'ack_cli_verbatim_1');
    assert.equal(acked.replayed, false);

    // 9. Revoke grant (human slot).
    const grantRevoke = await h.run(
      ['coordination', 'grants', 'revoke', createdGrant.grant.grantId, '--reason', 'completed', '--json'],
      { fetch: fixture.fetch },
    );
    assert.equal(grantRevoke.code, 0, grantRevoke.err);
    assert.equal((JSON.parse(grantRevoke.out) as { alreadyRevoked: boolean }).alreadyRevoked, false);
  } finally {
    h.cleanup();
  }
});

test('coordination CLI refreshes human OAuth on HTTP 401 once and forwards caller requestId verbatim', async () => {
  const h = makeHarness();
  try {
    h.bindHub(ORIGIN);
    const fixture = createCoordinationHubFixture();
    // Only the refreshed token is accepted by the hub; initial token returns 401.
    fixture.addPrincipal({
      token: 'tok_human_fresh',
      kind: 'member',
      id: 'usr_admin',
      role: 'admin',
      canManageTokens: true,
    });
    const src = fixture.seedSourceArtifact({
      projectId: 'proj_oauth',
      instanceId: 'wf_src_oauth',
      defName: 'producer',
      defDigest: SOURCE_DEF_DIGEST,
      digestKind: 'bundle',
      path: 'approved',
      acceptedVersion: 1,
      value: { ok: true },
    });
    fixture.seedDestDef({
      defDigest: DEST_DEF_DIGEST,
      digestKind: 'bundle',
      workflowName: 'consumer',
    });

    // Store an OAuth credential that looks unexpired locally (so ensureFreshOAuth doesn't pre-refresh),
    // forcing a real HTTP 401 -> onUnauthorized -> refreshOAuth -> single retry cycle.
    h.store.set(
      kcHuman(ORIGIN),
      JSON.stringify({
        kind: 'oauth',
        accessToken: 'tok_human_stale',
        refreshToken: 'ref_tok_1',
        expiresAt: Date.now() + 3_600_000,
        clientId: 'cli_client',
      }),
    );

    let refreshCount = 0;
    const oauthAndFixtureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({ token_endpoint: '/oauth/token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/oauth/token') {
        refreshCount += 1;
        return new Response(
          JSON.stringify({ access_token: 'tok_human_fresh', refresh_token: 'ref_tok_2', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return fixture.fetch(input, init);
    }) as typeof globalThis.fetch;

    const res = await h.run(['coordination', 'claims', 'acquire', '--as', 'human', '--input', '-', '--json'], {
      fetch: oauthAndFixtureFetch,
      readStdin: async () =>
        JSON.stringify({
          projectId: 'proj_oauth',
          namespace: 'oauth.retry',
          resourceKey: 'slot-1',
          requestId: 'req_must_stay_verbatim',
          members: [{
            projectId: 'proj_oauth',
            instanceId: src.instanceId,
            defDigest: src.defDigest,
            digestKind: src.digestKind,
            path: src.path,
            acceptedVersion: src.acceptedVersion,
            valueDigest: src.valueDigest,
          }],
          destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
        }),
    });

    assert.equal(res.code, 0, res.err);
    assert.equal(refreshCount, 1);
    const parsed = JSON.parse(res.out) as { claim: { requestId: string; claimedByKind: string } };
    assert.equal(parsed.claim.requestId, 'req_must_stay_verbatim');
    assert.equal(parsed.claim.claimedByKind, 'member');

    // Verify both claim requests sent identical requestId verbatim.
    const claimCalls = fixture.calls.filter((c) => c.pathname === '/api/ops/coordination/claims');
    assert.equal(claimCalls.length, 2);
    assert.equal(claimCalls[0]?.authorization, 'Bearer tok_human_stale');
    assert.equal(claimCalls[1]?.authorization, 'Bearer tok_human_fresh');
    assert.equal(claimCalls[0]?.body, claimCalls[1]?.body);

    // Verify rotated OAuth credential was persisted.
    const persisted = JSON.parse(h.store.get(kcHuman(ORIGIN)) ?? '{}') as { accessToken: string; refreshToken: string };
    assert.equal(persisted.accessToken, 'tok_human_fresh');
    assert.equal(persisted.refreshToken, 'ref_tok_2');
  } finally {
    h.cleanup();
  }
});

test('service-identities create enforces pre-I/O OWENLOOP_CREDENTIAL_COMMAND refusal, invalid name refusal, and zero olp_ leak on errors', async () => {
  const h = makeHarness();
  try {
    h.bindHub(ORIGIN);
    h.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'oauth-pasted', accessToken: 'tok_human' }));

    const secretToken = 'olp_never_leak_this_secret_token';
    const { fetch: malformedFetch, calls: malformedCalls } = routedFetch({
      'POST /api/ops/coordination/service-identities': () => ({
        status: 200,
        raw: `corrupted-body ${secretToken}`,
      }),
    });

    // 1. Pre-I/O refusal when OWENLOOP_CREDENTIAL_COMMAND is set (0 network calls).
    const extRes = await h.run(['coordination', 'service-identities', 'create', 'worker-a'], {
      fetch: malformedFetch,
      env: { OWENLOOP_CREDENTIAL_COMMAND: '/bin/echo' },
    });
    assert.equal(extRes.code, 1);
    assert.match(extRes.err, /OWENLOOP_CREDENTIAL_COMMAND/);
    assert.equal(malformedCalls.length, 0);

    // 2. Pre-I/O refusal on invalid agent account name (0 network calls).
    const badNameRes = await h.run(['coordination', 'service-identities', 'create', 'bad name!'], {
      fetch: malformedFetch,
    });
    assert.equal(badNameRes.code, 1);
    assert.match(badNameRes.err, /invalid agent account/i);
    assert.equal(malformedCalls.length, 0);

    // 3. Pre-I/O refusal when --as agent:foo is passed to human-only mint (0 network calls).
    const wrongSlotRes = await h.run(['coordination', 'service-identities', 'create', 'worker-a', '--as', 'agent:foo'], {
      fetch: malformedFetch,
    });
    assert.equal(wrongSlotRes.code, 1);
    assert.match(wrongSlotRes.err, /requires the 'human' credential slot/);
    assert.equal(malformedCalls.length, 0);

    // 4. Malformed 2xx response never leaks olp_ token.
    const malRes = await h.run(['coordination', 'service-identities', 'create', 'worker-a'], {
      fetch: malformedFetch,
    });
    assert.equal(malRes.code, 1);
    assert.equal(malRes.out.includes(secretToken), false);
    assert.equal(malRes.err.includes(secretToken), false);
    assert.equal(malRes.err.includes('olp_'), false);
    assert.equal(malformedCalls.length, 1);

    // 5. Keychain write failure after successful mint never leaks olp_ token.
    const { fetch: okMintFetch } = routedFetch({
      'POST /api/ops/coordination/service-identities': () => ({
        status: 200,
        json: {
          text: 'minted',
          agentId: 'ag_1',
          tokenId: 'tok_1',
          name: 'worker-b',
          scopes: [],
          token: secretToken,
        },
      }),
    });
    const failingKeychain: Keychain = {
      get: (service, account) => h.keychain.get(service, account),
      set: () => {
        throw new Error('keychain locked');
      },
      delete: (service, account) => h.keychain.delete(service, account),
    };
    const storeFailRes = await h.run(['coordination', 'service-identities', 'create', 'worker-b'], {
      fetch: okMintFetch,
      keychain: failingKeychain,
    });
    assert.equal(storeFailRes.code, 1);
    assert.match(storeFailRes.err, /could not be stored locally/);
    assert.equal(storeFailRes.out.includes(secretToken), false);
    assert.equal(storeFailRes.err.includes(secretToken), false);
    assert.equal(storeFailRes.err.includes('olp_'), false);
  } finally {
    h.cleanup();
  }
});

test('coordination CLI refuses --hub mismatch, unbound cwd without --hub, missing agent:default slot, and prints --help', async () => {
  const h = makeHarness();
  try {
    // 1. coordination --help exits 0 and includes coordination usage.
    const helpRes = await h.run(['coordination', '--help']);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.out, /coordination <service-identities\|grants\|claims\|outbox>/);

    // 2. Unbound cwd without --hub fails closed before network I/O.
    const { fetch: noopFetch, calls } = routedFetch({});
    const unboundRes = await h.run(['coordination', 'claims', 'list'], { fetch: noopFetch });
    assert.equal(unboundRes.code, 1);
    assert.match(unboundRes.err, /not bound to a hub/);
    assert.equal(calls.length, 0);

    // 3. Bound cwd with mismatched --hub fails closed before network I/O.
    h.bindHub(ORIGIN);
    const mismatchRes = await h.run(['coordination', 'claims', 'list', '--hub', 'https://other.example.test'], {
      fetch: noopFetch,
    });
    assert.equal(mismatchRes.code, 1);
    assert.match(mismatchRes.err, /bound to https:\/\/hub\.coord-cli\.test/);
    assert.equal(calls.length, 0);

    // 4. Operational claims list defaults to agent:default and fails when only human is stored.
    h.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'oauth-pasted', accessToken: 'tok_human' }));
    const missingAgentRes = await h.run(['coordination', 'claims', 'list'], { fetch: noopFetch });
    assert.equal(missingAgentRes.code, 1);
    assert.match(missingAgentRes.err, /slot 'agent:default'/);
    assert.equal(calls.length, 0);

    // 5. Named agent account override (--as agent:ci) reads agent:ci slot.
    const { fetch: listFetch, calls: listCalls } = routedFetch({
      'GET /api/ops/coordination/claims': () => ({
        status: 200,
        json: { text: 'Listed 0 claim(s).', claims: [] },
      }),
    });
    h.store.set(
      kcKey(ORIGIN, { principal: 'agent', account: 'ci' }),
      JSON.stringify({ kind: 'agent', accessToken: 'olp_ci_token' }),
    );
    const ciRes = await h.run(['coordination', 'claims', 'list', '--as', 'agent:ci'], { fetch: listFetch });
    assert.equal(ciRes.code, 0, ciRes.err);
    assert.equal(listCalls.length, 1);
    assert.equal(listCalls[0]?.authorization, 'Bearer olp_ci_token');
  } finally {
    h.cleanup();
  }
});

test('coordination CLI covers claims supersede, revoke, and reconcile with caller-owned inputs', async () => {
  const h = makeHarness();
  try {
    h.bindHub(ORIGIN);
    const fixture = createCoordinationHubFixture();
    fixture.addPrincipal({
      token: 'tok_admin',
      kind: 'member',
      id: 'usr_admin',
      role: 'admin',
      canManageTokens: true,
    });
    const src = fixture.seedSourceArtifact({
      projectId: 'proj_life',
      instanceId: 'wf_src_life',
      defName: 'producer',
      defDigest: SOURCE_DEF_DIGEST,
      digestKind: 'bundle',
      path: 'approved',
      acceptedVersion: 1,
      value: { item: 'v1' },
    });
    fixture.seedDestDef({
      defDigest: DEST_DEF_DIGEST,
      digestKind: 'bundle',
      workflowName: 'consumer',
    });
    h.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'oauth-pasted', accessToken: 'tok_admin' }));

    const memberRef = {
      projectId: 'proj_life',
      instanceId: src.instanceId,
      defDigest: src.defDigest,
      digestKind: src.digestKind,
      path: src.path,
      acceptedVersion: src.acceptedVersion,
      valueDigest: src.valueDigest,
    };

    // Acquire generation 1.
    const acq = await h.run(['coordination', 'claims', 'acquire', '--as', 'human', '--input', '-', '--json'], {
      fetch: fixture.fetch,
      readStdin: async () =>
        JSON.stringify({
          projectId: 'proj_life',
          namespace: 'life.ns',
          resourceKey: 'slot-1',
          requestId: 'req_life_1',
          members: [memberRef],
          destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
          leaseTtlMs: 10_000,
        }),
    });
    assert.equal(acq.code, 0, acq.err);
    const c1 = (JSON.parse(acq.out) as { claim: { claimId: string } }).claim.claimId;

    // Supersede generation 1 -> generation 2.
    const sup = await h.run(['coordination', 'claims', 'supersede', c1, '--as', 'human', '--input', '-', '--json'], {
      fetch: fixture.fetch,
      readStdin: async () =>
        JSON.stringify({
          projectId: 'proj_life',
          expectedGeneration: 1,
          requestId: 'req_life_2',
          members: [memberRef],
          destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
          leaseTtlMs: 10_000,
          reason: 'replaced',
        }),
    });
    assert.equal(sup.code, 0, sup.err);
    const c2 = (JSON.parse(sup.out) as { claim: { claimId: string; generation: number } }).claim;
    assert.equal(c2.generation, 2);

    // Expire generation 2 and reconcile as expired.
    fixture.advanceMs(15_000);
    const rec = await h.run(
      ['coordination', 'claims', 'reconcile', c2.claimId, '--as', 'human', '--input', '-', '--json'],
      {
        fetch: fixture.fetch,
        readStdin: async () =>
          JSON.stringify({
            projectId: 'proj_life',
            expectedGeneration: 2,
            resolution: 'expired',
            reason: 'worker vanished',
          }),
      },
    );
    assert.equal(rec.code, 0, rec.err);
    assert.equal((JSON.parse(rec.out) as { claim: { state: string } }).claim.state, 'expired');

    // Acquire generation 3 and revoke via inline flags.
    const acq3 = await h.run(['coordination', 'claims', 'acquire', '--as', 'human', '--input', '-', '--json'], {
      fetch: fixture.fetch,
      readStdin: async () =>
        JSON.stringify({
          projectId: 'proj_life',
          namespace: 'life.ns',
          resourceKey: 'slot-1',
          requestId: 'req_life_3',
          members: [memberRef],
          destination: { defDigest: DEST_DEF_DIGEST, digestKind: 'bundle' },
          leaseTtlMs: 10_000,
        }),
    });
    assert.equal(acq3.code, 0, acq3.err);
    const c3 = (JSON.parse(acq3.out) as { claim: { claimId: string; generation: number } }).claim;
    assert.equal(c3.generation, 3);

    const rev = await h.run(
      [
        'coordination',
        'claims',
        'revoke',
        c3.claimId,
        '--as',
        'human',
        '--project',
        'proj_life',
        '--expected-generation',
        '3',
        '--reason',
        'operator cancel',
        '--json',
      ],
      { fetch: fixture.fetch },
    );
    assert.equal(rev.code, 0, rev.err);
    assert.equal((JSON.parse(rev.out) as { claim: { state: string } }).claim.state, 'revoked');
  } finally {
    h.cleanup();
  }
});
