/**
 * `owenloop login` / `logout` driven in-process through `mainAsync`. The OAuth
 * AS (metadata / DCR / token) is a canned `routedFetch`; the browser step is an
 * injected `openUrl` that drives the REAL loopback server the login flow binds
 * (loopback-only, still hermetic). Credentials land in an injected fake keychain
 * or, with OWENLOOP_NO_KEYCHAIN=1, the 0600 file under a fixture `$HOME`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mainAsync } from '../src/cli.ts';
import type { Keychain } from '../src/cli.ts';
import { globalConfigPath, readGlobalConfig } from '../src/global-config.ts';
import { credentialFilePath, readCredentialFile, writeCredentialFile } from '../src/hub.ts';
import type { Credential } from '../src/hub.ts';
import { kcHuman, kcKey, makeIo, OAUTH_METADATA, routedFetch, stallingFetch, WHOAMI_BODY } from './hubkit.ts';
import type { RouteHandler } from './hubkit.ts';

const HUB = 'http://127.0.0.1:9';
const ORIGIN = 'http://127.0.0.1:9';

/** Routes for a successful OAuth loopback exchange. */
function loginRoutes(overrides: Record<string, RouteHandler> = {}) {
  return routedFetch({
    'GET /.well-known/oauth-authorization-server': () => ({ status: 200, json: OAUTH_METADATA }),
    'POST /mcp/register': () => ({ status: 200, json: { client_id: 'client-abc' } }),
    'POST /mcp/token': () => ({
      status: 200,
      json: { access_token: 'mcpat_access', refresh_token: 'rt_refresh', expires_in: 3600, token_type: 'Bearer' },
    }),
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
    ...overrides,
  });
}

/** An openUrl that plays the browser+consent: drives the loopback callback with the given code/state override. */
function driveCallback(mutate?: (u: { code: string; state: string }) => Record<string, string>) {
  return (authUrl: string) => {
    const u = new URL(authUrl);
    const redirectUri = u.searchParams.get('redirect_uri')!;
    const state = u.searchParams.get('state')!;
    const params = mutate ? mutate({ code: 'auth-code-1', state }) : { code: 'auth-code-1', state };
    const cb = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) cb.searchParams.set(k, v);
    // Real loopback fetch (not the injected fake) — fire-and-forget after login awaits.
    void fetch(cb.toString()).catch(() => {});
  };
}

test('login: loopback OAuth stores an oauth credential in the keychain', async () => {
  const { fetch, calls } = loginRoutes();
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 0, t.err.join('\n'));

  const result = JSON.parse(t.out.join('\n'));
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'oauth');
  assert.equal(result.storage, 'keychain');
  assert.equal(result.hub, ORIGIN);
  assert.equal(result.org, WHOAMI_BODY.orgName);
  assert.equal(result.orgId, WHOAMI_BODY.orgId);
  assert.deepEqual(result.identity, WHOAMI_BODY.actor);

  const stored = JSON.parse(t.store.get(kcHuman(ORIGIN))!) as Credential;
  assert.equal(stored.kind, 'oauth');
  assert.equal(stored.accessToken, 'mcpat_access');
  assert.deepEqual(readGlobalConfig(globalConfigPath(t.home)), { version: 1, hub: ORIGIN }, 'OAuth login records its normalized hub');

  // Verified against GET /api/whoami with the exchanged token before storing.
  const verify = calls.find((c) => c.pathname === '/api/whoami')!;
  assert.equal(verify.authorization, 'Bearer mcpat_access');

  // DCR carried the exact loopback redirect URI, token_endpoint_auth_method:none.
  const dcr = calls.find((c) => c.pathname === '/mcp/register')!;
  const dcrBody = JSON.parse(dcr.body!);
  assert.equal(dcrBody.token_endpoint_auth_method, 'none');
  assert.match(dcrBody.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

  // No token value leaks to stdout/stderr.
  const combined = t.out.join('\n') + t.err.join('\n');
  assert.doesNotMatch(combined, /mcpat_access|rt_refresh/);
});

test('login --huub (typo of --hub) is rejected before any keychain or network access', async () => {
  const { fetch, calls } = loginRoutes();
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--huub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /--huub/, 'names the offending option');
  assert.match(t.err.join('\n'), /did you mean --hub\?/, 'suggests the intended flag');
  assert.equal(calls.length, 0, 'no OAuth discovery/exchange before the rejection');
  assert.equal(t.openedUrls.length, 0, 'no browser/loopback flow started');
  assert.equal(t.store.get(kcHuman(ORIGIN)), undefined, 'no credential stored');
});

test('login: OWENLOOP_NO_KEYCHAIN forces the 0600 file fallback', async () => {
  const { fetch } = loginRoutes();
  const t = makeIo({ fetch, env: { OWENLOOP_NO_KEYCHAIN: '1' }, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(JSON.parse(t.out.join('\n')).storage, 'file');

  const path = credentialFilePath(t.io.env);
  const file = readCredentialFile(path);
  assert.equal(file.hubs[ORIGIN]?.human?.accessToken, 'mcpat_access');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(t.store.size, 0, 'nothing written to the keychain when NO_KEYCHAIN=1');
});

test('login --no-keychain: loopback OAuth stores in the 0600 file backend without mutating caller io.env', async () => {
  const { fetch } = loginRoutes();
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--no-keychain', '--hub', HUB], t.io);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(JSON.parse(t.out.join('\n')).storage, 'file');

  const path = credentialFilePath(t.io.env);
  const file = readCredentialFile(path);
  assert.equal(file.hubs[ORIGIN]?.human?.accessToken, 'mcpat_access');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(t.store.size, 0, 'nothing written to the keychain when --no-keychain is passed');
  assert.equal(t.io.env.OWENLOOP_NO_KEYCHAIN, undefined, 'caller io.env must remain unmutated');
});

test('login --no-keychain --with-token: stores token in 0600 file backend regardless of flag order and overrides OWENLOOP_NO_KEYCHAIN=0', async () => {
  for (const argv of [
    ['login', '--no-keychain', '--hub', HUB, '--with-token'],
    ['login', '--hub', HUB, '--with-token', '--no-keychain'],
  ]) {
    const { fetch } = routedFetch({
      'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
    });
    const t = makeIo({ fetch, env: { OWENLOOP_NO_KEYCHAIN: '0' }, stdin: 'olp_file_agent_tok\n' });

    const code = await mainAsync(argv, t.io);
    assert.equal(code, 0, t.err.join('\n'));
    const parsed = JSON.parse(t.out.join('\n'));
    assert.equal(parsed.storage, 'file');
    assert.equal(parsed.kind, 'agent');

    const path = credentialFilePath(t.io.env);
    const file = readCredentialFile(path);
    assert.equal(file.hubs[ORIGIN]?.['agent:default']?.accessToken, 'olp_file_agent_tok');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(t.store.size, 0, 'keychain remains empty');
    assert.equal(t.io.env.OWENLOOP_NO_KEYCHAIN, '0', 'caller io.env must remain unmutated');
  }
});

test('login --no-keychain: still refuses when OWENLOOP_CREDENTIAL_COMMAND is configured (REL-6)', async () => {
  const { fetch, calls } = routedFetch({
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
  });
  const t = makeIo({
    fetch,
    env: { OWENLOOP_CREDENTIAL_COMMAND: 'my-helper --hub prod' },
    stdin: 'olp_tok',
    onOpenUrl: driveCallback(),
  });

  const code = await mainAsync(['login', '--no-keychain', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /OWENLOOP_CREDENTIAL_COMMAND/);
  assert.match(t.err.join('\n'), /unset it to use `owenloop login`/);
  assert.equal(calls.length, 0);
  assert.equal(t.openedUrls.length, 0);
  assert.equal(t.store.size, 0);
  assert.deepEqual(readCredentialFile(credentialFilePath(t.io.env)).hubs, {});
  assert.equal(t.io.env.OWENLOOP_NO_KEYCHAIN, undefined);
});

test('login: rejects --no-keychain=<value> and stray positional arguments before any side effects', async () => {
  const badArgvs = [
    ['login', '--no-keychain=false', '--hub', HUB],
    ['login', '--no-keychain=true', '--hub', HUB],
    ['login', '--no-keychain=1', '--hub', HUB],
    ['login', '--no-keychain=0', '--hub', HUB],
    ['login', '--no-keychain=foo', '--hub', HUB],
    ['login', '--no-keychain=', '--hub', HUB],
    ['login', '--no-keychain', 'extra', '--hub', HUB],
  ];

  for (const argv of badArgvs) {
    const { fetch, calls } = loginRoutes();
    const t = makeIo({ fetch, onOpenUrl: driveCallback() });
    const code = await mainAsync(argv, t.io);
    assert.equal(code, 1, `expected exit 1 for ${argv.join(' ')}`);
    assert.match(
      t.err.join('\n'),
      /--no-keychain is a boolean flag and does not take a value|unexpected argument 'extra'/,
      `unexpected stderr for ${argv.join(' ')}: ${t.err.join('\n')}`,
    );
    assert.equal(calls.length, 0, `no network call for ${argv.join(' ')}`);
    assert.equal(t.openedUrls.length, 0, `no browser open for ${argv.join(' ')}`);
    assert.equal(t.store.size, 0, `no keychain write for ${argv.join(' ')}`);
    assert.deepEqual(readCredentialFile(credentialFilePath(t.io.env)).hubs, {});
  }
});

test('login: a state mismatch on the callback aborts, storing nothing', async () => {
  const { fetch } = loginRoutes();
  const t = makeIo({ fetch, onOpenUrl: driveCallback(() => ({ code: 'auth-code-1', state: 'WRONG' })) });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /state mismatch/);
  assert.equal(t.store.size, 0);
});

test('login: a token-exchange failure aborts, storing nothing', async () => {
  const { fetch } = loginRoutes({ 'POST /mcp/token': () => ({ status: 400, json: { error: 'invalid_grant' } }) });
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /token exchange failed/);
  assert.equal(t.store.size, 0);
});

test('login: consent denied (error=access_denied) aborts', async () => {
  const { fetch } = loginRoutes();
  const t = makeIo({ fetch, onOpenUrl: driveCallback(() => ({ error: 'access_denied' })) });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /login denied/);
  assert.equal(t.store.size, 0);
});

test('login --with-token: reads an olp_ agent token from stdin, verifies, and stores it', async () => {
  const { fetch, calls } = routedFetch({
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
  });
  const t = makeIo({ fetch, stdin: '  olp_org_secret\n' });

  const code = await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 0, t.err.join('\n'));

  const result = JSON.parse(t.out.join('\n'));
  assert.equal(result.kind, 'agent');
  assert.equal(result.org, WHOAMI_BODY.orgName);
  assert.equal(result.orgId, WHOAMI_BODY.orgId);
  const stored = JSON.parse(t.store.get(kcKey(ORIGIN, { principal: 'agent' }))!) as Credential;
  assert.equal(stored.accessToken, 'olp_org_secret');
  assert.equal(result.slot, 'agent:default');
  assert.deepEqual(readGlobalConfig(globalConfigPath(t.home)), { version: 1, hub: ORIGIN }, '--with-token login records its normalized hub');

  // Verified via GET /api/whoami before storing, with the bearer token.
  const verify = calls.find((c) => c.pathname === '/api/whoami')!;
  assert.equal(verify.authorization, 'Bearer olp_org_secret');
  assert.doesNotMatch(t.out.join('\n') + t.err.join('\n'), /olp_org_secret/);
});

test('login --with-token: writes a normalized origin and last login wins', async () => {
  const { fetch } = routedFetch({
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
  });
  const t = makeIo({ fetch, stdin: 'olp_first' });
  const secondOrigin = 'http://127.0.0.1:10';

  assert.equal(await mainAsync(['login', '--hub', `${HUB}/some/path`, '--with-token'], t.io), 0, t.err.join('\n'));
  assert.deepEqual(readGlobalConfig(globalConfigPath(t.home)), { version: 1, hub: ORIGIN }, 'the stored origin is normalized');

  t.io.readStdin = async () => 'olp_second';
  assert.equal(await mainAsync(['login', '--hub', secondOrigin, '--with-token'], t.io), 0, t.err.join('\n'));
  assert.deepEqual(readGlobalConfig(globalConfigPath(t.home)), { version: 1, hub: secondOrigin }, 'the newest login replaces the previous origin');
});

test('login: a global config write failure warns but does not fail a successful login', async () => {
  const { fetch } = routedFetch({
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
  });
  const t = makeIo({ fetch, stdin: 'olp_tok' });
  const redirectTarget = mkdtempSync(join(tmpdir(), 'owenloop-login-config-target-'));
  mkdirSync(join(t.home, '.owenloop'));
  symlinkSync(redirectTarget, join(t.home, '.owenloop', 'config.json'));

  const code = await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 0, t.err.join('\n'));
  assert.ok(t.store.has(kcHuman(ORIGIN)) || t.store.has(kcKey(ORIGIN, { principal: 'agent' })), 'the credential remains stored');
  assert.ok(t.err.some((line) => line.includes('warning: could not write ~/.owenloop/config.json')));
  assert.deepEqual(readdirSync(redirectTarget), [], 'the symlink target remains untouched');
});

test('login --with-token: an unverifiable token (401) is not stored', async () => {
  const { fetch } = routedFetch({
    'GET /api/whoami': () => ({ status: 401, json: { error: 'invalid' } }),
  });
  const t = makeIo({ fetch, stdin: 'olp_bad' });

  const code = await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /revoked or invalid/);
  assert.equal(t.store.size, 0);
});

test('login: refuses to write while an external credential command is configured', async () => {
  // The command supplies credentials for this hub, so the local store is never
  // read. Letting `login` write into it anyway would strand a credential nobody
  // consults — the stale-key failure the external command exists to prevent.
  const { fetch } = routedFetch({
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
  });
  const t = makeIo({ fetch, env: { OWENLOOP_CREDENTIAL_COMMAND: 'my-helper --hub prod' }, stdin: 'olp_tok' });

  const code = await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /OWENLOOP_CREDENTIAL_COMMAND/);
  assert.match(t.err.join('\n'), /unset it to use `owenloop login`/);
  assert.equal(t.store.size, 0);
});

test('login: a cross-origin token_endpoint from discovery metadata is rejected — no foreign request (SEC-4)', async () => {
  // A discovered token_endpoint on a different origin must never receive the
  // code exchange (which carries the PKCE verifier and mints refresh tokens).
  const { fetch, calls } = loginRoutes({
    'GET /.well-known/oauth-authorization-server': () => ({
      status: 200,
      json: { ...OAUTH_METADATA, token_endpoint: 'https://evil.example/token' },
    }),
  });
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /not the hub origin/);
  assert.equal(t.store.size, 0, 'nothing stored when a metadata endpoint is cross-origin');
  assert.ok(!calls.some((c) => c.url.includes('evil.example')), 'no request is ever made to the foreign origin');
});

test('login: an absolute but same-origin token_endpoint from metadata is accepted (SEC-4)', async () => {
  const { fetch, calls } = loginRoutes({
    'GET /.well-known/oauth-authorization-server': () => ({
      status: 200,
      json: { ...OAUTH_METADATA, token_endpoint: `${HUB}/mcp/token` },
    }),
  });
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 0, t.err.join('\n'));
  assert.equal(JSON.parse(t.out.join('\n')).kind, 'oauth');
  assert.ok(calls.some((c) => c.pathname === '/mcp/token'), 'the same-origin absolute token endpoint was used');
});

test('login: OAuth loopback exchange succeeds but whoami 401s — credential is not stored', async () => {
  const { fetch } = loginRoutes({ 'GET /api/whoami': () => ({ status: 401, json: { error: 'invalid' } }) });
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /credential rejected/);
  assert.equal(t.store.size, 0, 'never store an unverified oauth token');
});

test('login --with-token: an unrecognized token prefix is rejected before any network call', async () => {
  const { fetch, calls } = routedFetch({});
  const t = makeIo({ fetch, stdin: 'garbage-token' });

  const code = await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /unrecognized token/);
  assert.equal(calls.length, 0);
});

test('logout: deletes the credential from the keychain', async () => {
  const { fetch } = routedFetch({
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
  });
  const t = makeIo({ fetch, stdin: 'olp_tok' });
  await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  const agentSlot = kcKey(ORIGIN, { principal: 'agent' });
  assert.ok(t.store.has(agentSlot));

  t.out.length = 0; // drop the login output so we parse only logout's JSON
  const code = await mainAsync(['logout', '--hub', HUB, '--as', 'agent'], t.io);
  assert.equal(code, 0);
  assert.equal(JSON.parse(t.out.join('\n')).removed, true);
  assert.ok(!t.store.has(agentSlot), 'credential removed from the keychain');
});

test('logout: also deletes the FILE-side credential (OWENLOOP_NO_KEYCHAIN)', async () => {
  const { fetch } = routedFetch({
    'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
  });
  const t = makeIo({ fetch, env: { OWENLOOP_NO_KEYCHAIN: '1' }, stdin: 'olp_tok' });
  await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  const path = credentialFilePath(t.io.env);
  assert.ok(readCredentialFile(path).hubs[ORIGIN]?.['agent:default'], 'credential landed in the file store, not the keychain');

  t.out.length = 0;
  const code = await mainAsync(['logout', '--hub', HUB, '--as', 'agent'], t.io);
  assert.equal(code, 0);
  assert.equal(JSON.parse(t.out.join('\n')).removed, true);
  assert.equal(readCredentialFile(path).hubs[ORIGIN], undefined, 'credential removed from the file store too');
});

// ---- credential backend authority (REL-6) -----------------------------------

test('login --with-token: a keychain write failure is a hard error, never a silent file fallback (REL-6)', async () => {
  const { fetch } = routedFetch({ 'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }) });
  const throwingKeychain: Keychain = {
    get: () => null,
    set: () => {
      throw new Error('keychain locked');
    },
    delete: () => {},
  };
  const t = makeIo({ fetch, keychain: throwingKeychain, stdin: 'olp_tok' });

  const code = await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /could not write the credential/);
  // No silent fallback: the file store never received the origin.
  const file = readCredentialFile(credentialFilePath(t.io.env));
  assert.equal(file.hubs[ORIGIN], undefined, 'no credential silently written to the file store');
});

test('connect: a credential present ONLY in the file is not read by the keychain backend (REL-6, no shadowing)', async () => {
  // Seed the file store with a valid credential, but the chosen backend is the
  // (empty) keychain — the read must NOT fall through to the file, so connect
  // reports "no stored credential" rather than shadow-reading the stray file.
  const { fetch } = routedFetch({ 'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }) });
  const t = makeIo({ fetch });
  writeCredentialFile(credentialFilePath(t.io.env), {
    version: 2,
    hubs: { [ORIGIN]: { human: { kind: 'agent', accessToken: 'olp_stray' } } },
  });

  const code = await mainAsync(['connect', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /no stored credential/);
});

test('logout: OWENLOOP_NO_KEYCHAIN still clears BOTH the keychain and file store', async () => {
  const { fetch } = routedFetch({});
  const t = makeIo({ fetch, env: { OWENLOOP_NO_KEYCHAIN: '1' } });
  t.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'agent', accessToken: 'olp_kc' }));
  const path = credentialFilePath(t.io.env);
  writeCredentialFile(path, { version: 2, hubs: { [ORIGIN]: { human: { kind: 'agent', accessToken: 'olp_file' } } } });

  const code = await mainAsync(['logout', '--hub', HUB], t.io);
  assert.equal(code, 0);
  assert.equal(JSON.parse(t.out.join('\n')).removed, true);
  assert.ok(!t.store.has(kcHuman(ORIGIN)), 'keychain entry cleared');
  assert.equal(readCredentialFile(path).hubs[ORIGIN], undefined, 'file entry cleared too');
});

test('logout under OWENLOOP_NO_KEYCHAIN fails closed when Keychain lookup is not status 44', async () => {
  const pathEnv = { ...makeIo().io.env, OWENLOOP_NO_KEYCHAIN: '1' };
  const path = credentialFilePath(pathEnv);
  writeCredentialFile(path, {
    version: 2,
    hubs: { [ORIGIN]: { human: { kind: 'agent', accessToken: 'olp_file' } } },
  });
  const keychain: Keychain = {
    get: () => {
      throw new Error('macOS Keychain lookup failed: security exited with status 45');
    },
    set: () => {},
    delete: () => {
      assert.fail('delete must not follow a failed lookup');
    },
  };
  const t = makeIo({ env: pathEnv, keychain });

  const code = await mainAsync(['logout', '--hub', HUB], t.io);

  assert.equal(code, 1);
  assert.equal(t.out.length, 0, 'logout emits no success JSON');
  assert.match(t.err.join('\n'), /Keychain lookup failed/u);
  assert.ok(readCredentialFile(path).hubs[ORIGIN]?.human, 'file credential remains untouched');
});

test('logout under OWENLOOP_NO_KEYCHAIN reports no success when Keychain deletion is not status 44', async () => {
  const key = kcHuman(ORIGIN);
  const keychainValues = new Map([[key, JSON.stringify({ kind: 'agent', accessToken: 'olp_kc' })]]);
  const keychain: Keychain = {
    get: (service, account) => keychainValues.get(`${service}\0${account}`) ?? null,
    set: () => {},
    delete: () => {
      throw new Error('macOS Keychain delete failed: security exited with status 45');
    },
  };
  const t = makeIo({ env: { OWENLOOP_NO_KEYCHAIN: '1' }, keychain });
  const path = credentialFilePath(t.io.env);
  writeCredentialFile(path, {
    version: 2,
    hubs: { [ORIGIN]: { human: { kind: 'agent', accessToken: 'olp_file' } } },
  });

  const code = await mainAsync(['logout', '--hub', HUB], t.io);

  assert.equal(code, 1);
  assert.equal(t.out.length, 0, 'logout emits no removed:true success JSON');
  assert.match(t.err.join('\n'), /Keychain delete failed/u);
  assert.ok(keychainValues.has(key), 'authoritative keychain credential remains present');
  assert.ok(readCredentialFile(path).hubs[ORIGIN]?.human, 'file credential remains untouched');
});

// ---- request deadlines on hub/auth calls (REL-7) ----------------------------

/** The full login OAuth route map (stateless handlers), for `stallingFetch`. */
const LOGIN_ROUTE_MAP: Record<string, RouteHandler> = {
  'GET /.well-known/oauth-authorization-server': () => ({ status: 200, json: OAUTH_METADATA }),
  'POST /mcp/register': () => ({ status: 200, json: { client_id: 'client-abc' } }),
  'POST /mcp/token': () => ({
    status: 200,
    json: { access_token: 'mcpat_access', refresh_token: 'rt_refresh', expires_in: 3600, token_type: 'Bearer' },
  }),
  'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }),
};

test('login: a stalled OAuth discovery times out with a clear message (REL-7)', async () => {
  const { fetch } = stallingFetch(LOGIN_ROUTE_MAP, ['GET /.well-known/oauth-authorization-server']);
  const t = makeIo({ fetch, env: { OWENLOOP_HUB_TIMEOUT_MS: '200' }, onOpenUrl: driveCallback() });
  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /hub did not respond within [\d.]+s/);
  assert.equal(t.store.size, 0);
});

test('login: a stalled dynamic client registration times out (REL-7)', async () => {
  const { fetch } = stallingFetch(LOGIN_ROUTE_MAP, ['POST /mcp/register']);
  const t = makeIo({ fetch, env: { OWENLOOP_HUB_TIMEOUT_MS: '200' }, onOpenUrl: driveCallback() });
  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /hub did not respond within [\d.]+s/);
  assert.equal(t.store.size, 0);
});

test('login: a stalled code exchange times out (REL-7)', async () => {
  const { fetch } = stallingFetch(LOGIN_ROUTE_MAP, ['POST /mcp/token']);
  const t = makeIo({ fetch, env: { OWENLOOP_HUB_TIMEOUT_MS: '200' }, onOpenUrl: driveCallback() });
  const code = await mainAsync(['login', '--hub', HUB], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /hub did not respond within [\d.]+s/);
  assert.equal(t.store.size, 0);
});

test('login --with-token: a stalled whoami verification times out (REL-7)', async () => {
  const { fetch } = stallingFetch(
    { 'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }) },
    ['GET /api/whoami'],
  );
  const t = makeIo({ fetch, env: { OWENLOOP_HUB_TIMEOUT_MS: '200' }, stdin: 'olp_tok' });
  const code = await mainAsync(['login', '--hub', HUB, '--with-token'], t.io);
  assert.equal(code, 1);
  assert.match(t.err.join('\n'), /hub did not respond within [\d.]+s/);
  assert.equal(t.store.size, 0);
});

// ---- login timeout must not crash the process (unhandled rejection) ---------

/** Wraps `inner` so the given pathname's response resolves only after `delayMs`. */
function delayedFetch(inner: typeof globalThis.fetch, pathname: string, delayMs: number): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (new URL(urlStr).pathname === pathname) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return inner(input, init);
  }) as typeof globalThis.fetch;
}

test('login: a timeout firing mid-metadata-fetch surfaces a clean CliError, never an unhandledRejection', async () => {
  const { fetch } = loginRoutes();
  // The timer (30ms, via the test-only env knob) fires while the metadata GET
  // is still in flight (resolves after ~120ms) — dispatchLogin hasn't reached
  // its `await waitForCallback` yet, so without the no-op .catch this would be
  // an unhandled rejection that crashes the process.
  const slowFetch = delayedFetch(fetch, '/.well-known/oauth-authorization-server', 120);
  const t = makeIo({ fetch: slowFetch, env: { OWENLOOP_LOGIN_TIMEOUT_MS: '30' }, onOpenUrl: driveCallback() });

  let unhandled: unknown;
  const onUnhandled = (reason: unknown): void => {
    unhandled = reason;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const code = await mainAsync(['login', '--hub', HUB], t.io);
    assert.equal(code, 1);
    assert.match(
      t.err.join('\n'),
      /login timed out after 30ms waiting for the browser callback/,
      'message derives from the actual (overridden) timeout, not a hardcoded "5 minutes"',
    );
    assert.equal(t.store.size, 0, 'nothing stored after a timeout');

    // Give any (incorrectly) unhandled rejection a tick to surface.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(unhandled, undefined, 'the timeout rejection must never surface as an unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---- credential slots (--as) ------------------------------------------------

/** A whoami-only fake hub: enough to verify a pasted token, nothing more. */
function whoamiOnly() {
  return routedFetch({ 'GET /api/whoami': () => ({ status: 200, json: WHOAMI_BODY }) });
}

test('login --with-token: an `olp_` token lands in agent:default, and --as agent:ci lands in agent:ci', async () => {
  const t = makeIo({ fetch: whoamiOnly().fetch, stdin: 'olp_default' });
  assert.equal(await mainAsync(['login', '--hub', HUB, '--with-token'], t.io), 0, t.err.join('\n'));
  assert.equal(JSON.parse(t.out.join('\n')).slot, 'agent:default');
  assert.equal(
    (JSON.parse(t.store.get(kcKey(ORIGIN, { principal: 'agent' }))!) as Credential).accessToken,
    'olp_default',
  );
  assert.equal(t.store.get(kcHuman(ORIGIN)), undefined, 'the human slot is untouched');

  const t2 = makeIo({ fetch: whoamiOnly().fetch, stdin: 'olp_ci' });
  assert.equal(await mainAsync(['login', '--hub', HUB, '--with-token', '--as', 'agent:ci'], t2.io), 0, t2.err.join('\n'));
  assert.equal(JSON.parse(t2.out.join('\n')).slot, 'agent:ci');
  assert.equal(
    (JSON.parse(t2.store.get(kcKey(ORIGIN, { principal: 'agent', account: 'ci' }))!) as Credential).accessToken,
    'olp_ci',
  );
  assert.equal(t2.store.get(kcKey(ORIGIN, { principal: 'agent' })), undefined, 'agent:default is untouched');
});

test('login: the loopback OAuth credential lands in the human slot', async () => {
  const { fetch } = loginRoutes();
  const t = makeIo({ fetch, onOpenUrl: driveCallback() });

  assert.equal(await mainAsync(['login', '--hub', HUB], t.io), 0, t.err.join('\n'));
  assert.ok(t.store.has(kcHuman(ORIGIN)));
  assert.equal(t.store.size, 1, 'exactly one slot written');
});

test('login: the two slot contradictions are refused without verifying or storing anything', async () => {
  // An `olp_` agent token explicitly aimed at the human slot.
  const a = whoamiOnly();
  const ta = makeIo({ fetch: a.fetch, stdin: 'olp_tok' });
  assert.equal(await mainAsync(['login', '--hub', HUB, '--with-token', '--as', 'human'], ta.io), 1);
  assert.match(ta.err.join('\n'), /cannot be stored in the `human` slot/);
  assert.equal(a.calls.length, 0, 'refused before the verify call');
  assert.equal(ta.store.size, 0, 'nothing stored');

  // A pasted human `mcpat_` token aimed at an agent slot.
  const b = whoamiOnly();
  const tb = makeIo({ fetch: b.fetch, stdin: 'mcpat_tok' });
  assert.equal(await mainAsync(['login', '--hub', HUB, '--with-token', '--as', 'agent:ci'], tb.io), 1);
  assert.match(tb.err.join('\n'), /cannot be stored in the `agent:ci` slot/);
  assert.equal(b.calls.length, 0, 'refused before the verify call');
  assert.equal(tb.store.size, 0, 'nothing stored');

  // The loopback OAuth flow aimed at an agent slot: refused before the browser.
  const c = loginRoutes();
  const tc = makeIo({ fetch: c.fetch, onOpenUrl: driveCallback() });
  assert.equal(await mainAsync(['login', '--hub', HUB, '--as', 'agent'], tc.io), 1);
  assert.match(tc.err.join('\n'), /cannot be stored in the `agent:default` slot/);
  assert.equal(tc.openedUrls.length, 0, 'no browser opened');
  assert.equal(c.calls.length, 0, 'no OAuth discovery');
  assert.equal(tc.store.size, 0, 'nothing stored');
});

test('login: an unusable --as value is rejected as a usage error', async () => {
  const { fetch, calls } = whoamiOnly();
  const t = makeIo({ fetch, stdin: 'olp_tok' });
  assert.equal(await mainAsync(['login', '--hub', HUB, '--with-token', '--as', 'robot'], t.io), 1);
  assert.match(t.err.join('\n'), /--as: unrecognized slot 'robot'/);

  const t2 = makeIo({ fetch, stdin: 'olp_tok' });
  assert.equal(await mainAsync(['login', '--hub', HUB, '--with-token', '--as', 'agent:has space'], t2.io), 1);
  assert.match(t2.err.join('\n'), /--as: invalid agent account/);
  assert.equal(calls.length, 0, 'no network touched by either rejection');
});

test('logout --as agent:ci removes only that slot; plain logout removes only human', async () => {
  const { fetch } = routedFetch({});
  const t = makeIo({ fetch });
  const human = kcHuman(ORIGIN);
  const ci = kcKey(ORIGIN, { principal: 'agent', account: 'ci' });
  const dflt = kcKey(ORIGIN, { principal: 'agent' });
  for (const key of [human, ci, dflt]) {
    t.store.set(key, JSON.stringify({ kind: 'agent', accessToken: `olp_${key}` }));
  }

  assert.equal(await mainAsync(['logout', '--hub', HUB, '--as', 'agent:ci'], t.io), 0, t.err.join('\n'));
  const first = JSON.parse(t.out.join('\n'));
  assert.equal(first.removed, true);
  assert.equal(first.slot, 'agent:ci');
  assert.ok(!t.store.has(ci), 'agent:ci removed');
  assert.ok(t.store.has(human) && t.store.has(dflt), 'the other slots survive');

  t.out.length = 0;
  assert.equal(await mainAsync(['logout', '--hub', HUB], t.io), 0, t.err.join('\n'));
  const second = JSON.parse(t.out.join('\n'));
  assert.equal(second.removed, true);
  assert.equal(second.slot, 'human');
  assert.ok(!t.store.has(human), 'human removed');
  assert.ok(t.store.has(dflt), 'agent:default still survives');
});

test('logout: an empty slot reports removed:false and names --as in the hint', async () => {
  const { fetch } = routedFetch({});
  const t = makeIo({ fetch });
  t.store.set(kcKey(ORIGIN, { principal: 'agent' }), JSON.stringify({ kind: 'agent', accessToken: 'olp_tok' }));

  assert.equal(await mainAsync(['logout', '--hub', HUB], t.io), 0, t.err.join('\n'));
  assert.equal(JSON.parse(t.out.join('\n')).removed, false);
  assert.match(t.err.join('\n'), /--as/);
  assert.ok(t.store.has(kcKey(ORIGIN, { principal: 'agent' })), 'the agent slot was not collaterally removed');
});
