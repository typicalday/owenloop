/**
 * Pure hub helpers (src/hub.ts): origin normalization, PKCE, credential + hub
 * binding round-trips with strict file-mode assertions, and push-diff logic.
 * Fully hermetic — every path is under an `mkdtempSync` fixture; nothing reads
 * the developer's real `~/.config` or keychain.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseYamlText } from 'yaml';
import {
  asCapabilityMappings,
  asCreateWorkflowOk,
  capabilityPublishReportText,
  asMintAgentTokenOk,
  asWhoami,
  base64url,
  computeServerDiff,
  configDir,
  createWorkflowError,
  credentialFilePath,
  hashDefForHub,
  hubBindingPath,
  KeychainAccessError,
  listStoredHubOrigins,
  macosKeychain,
  normalizeOrigin,
  parseWorkflowList,
  pkcePair,
  randomState,
  readCredentialFile,
  readHubBinding,
  readStoredCredential,
  resolveEndpoint,
  writeCredentialFile,
  writeFileAtomic,
  writeHubBinding,
} from '../src/hub.ts';
import type { Credential, HubBinding, WorkflowSummary } from '../src/hub.ts';
import { DefError, hashDef, loadDefsRaw, parseDef } from '../src/defs.ts';
import { KeychainAccessError as BarrelKeychainAccessError } from '../src/index.ts';
import { fakeKeychain } from './hubkit.ts';

// ---- origin normalization ----------------------------------------------------

test('normalizeOrigin strips path/query/trailing slash and keeps scheme+host+port', () => {
  assert.equal(normalizeOrigin('https://api.owenloop.com/'), 'https://api.owenloop.com');
  assert.equal(normalizeOrigin('https://api.owenloop.com/foo/bar?x=1'), 'https://api.owenloop.com');
  assert.equal(normalizeOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeOrigin('  https://api.stg.owenloop.com  '), 'https://api.stg.owenloop.com');
});

test('normalizeOrigin rejects non-http(s) and empty input', () => {
  assert.throws(() => normalizeOrigin(''), /empty/);
  assert.throws(() => normalizeOrigin('ftp://example.com'), /http or https/);
  assert.throws(() => normalizeOrigin('not a url'), /invalid hub url/);
});

test('normalizeOrigin: http allowed only for loopback hosts (SEC-2 transport policy)', () => {
  // Loopback http is accepted for local dev, across the canonicalizing forms.
  assert.equal(normalizeOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeOrigin('http://[::1]:8080'), 'http://[::1]:8080');
  // URL canonicalization: LOCALHOST lowercases, 127.1 shorthand → 127.0.0.1.
  assert.equal(normalizeOrigin('http://LOCALHOST:3000'), 'http://localhost:3000');
  assert.equal(normalizeOrigin('http://127.1:9'), 'http://127.0.0.1:9');
  // userinfo is dropped by .origin — the canonical loopback origin remains.
  assert.equal(normalizeOrigin('http://user:pass@127.0.0.1'), 'http://127.0.0.1');
  // https is always accepted.
  assert.equal(normalizeOrigin('https://api.owenloop.com'), 'https://api.owenloop.com');
});

test('normalizeOrigin: rejects remote http so credentials can never go plaintext to a non-loopback host', () => {
  assert.throws(() => normalizeOrigin('http://api.owenloop.com'), /only allowed for loopback/);
  assert.throws(() => normalizeOrigin('http://127.0.0.2'), /only allowed for loopback/);
  assert.throws(() => normalizeOrigin('http://192.168.1.5'), /only allowed for loopback/);
  assert.throws(() => normalizeOrigin('http://[::2]:8080'), /only allowed for loopback/);
});

// ---- endpoint resolution (OAuth-metadata trust boundary, SEC-4) --------------

test('resolveEndpoint: resolves root-relative and same-origin absolute endpoints, keeping path/query', () => {
  assert.equal(resolveEndpoint('https://api.owenloop.com', '/api/whoami'), 'https://api.owenloop.com/api/whoami');
  assert.equal(resolveEndpoint('https://api.owenloop.com', '/mcp/token?x=1'), 'https://api.owenloop.com/mcp/token?x=1');
  // An absolute endpoint is allowed when it is same-origin with the hub.
  assert.equal(resolveEndpoint('http://127.0.0.1:9', 'http://127.0.0.1:9/mcp/token'), 'http://127.0.0.1:9/mcp/token');
});

test('resolveEndpoint: rejects a cross-origin or protocol-relative endpoint (no foreign token_endpoint)', () => {
  assert.throws(() => resolveEndpoint('https://api.owenloop.com', 'https://evil.example/token'), /not the hub origin/);
  assert.throws(() => resolveEndpoint('http://127.0.0.1:9', '//evil.example/token'), /not the hub origin/);
});

// ---- PKCE --------------------------------------------------------------------

test('pkcePair: verifier is unreserved-charset and challenge is S256 of the verifier', () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9\-_]+$/, 'verifier is base64url (unreserved)');
  assert.ok(verifier.length >= 43 && verifier.length <= 128, `verifier length ${verifier.length} in RFC range`);
  const expected = base64url(createHash('sha256').update(verifier).digest());
  assert.equal(challenge, expected);
  assert.doesNotMatch(challenge, /[+/=]/, 'challenge has no non-url-safe base64 chars');
});

test('base64url matches the RFC 7636 Appendix B S256 vector', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  assert.equal(challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('randomState yields distinct url-safe tokens', () => {
  const a = randomState();
  const b = randomState();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9\-_]+$/);
});

// ---- config dir derives from env, never process.env --------------------------

test('configDir prefers OWENLOOP_CONFIG_DIR, then HOME/.owenloop, else throws', () => {
  // `OWENLOOP_CONFIG_DIR` is used VERBATIM — no `owenloop` segment is appended,
  // unlike the HOME default. See src/config-dir.ts for why the variable exists.
  assert.equal(configDir({ OWENLOOP_CONFIG_DIR: '/cfg', XDG_CONFIG_HOME: '/x', HOME: '/home/me' }), '/cfg');
  assert.equal(configDir({ XDG_CONFIG_HOME: '/x', HOME: '/home/me' }), join('/home/me', '.owenloop'));
  assert.equal(configDir({ HOME: '/home/me' }), join('/home/me', '.owenloop'));
  assert.throws(() => configDir({}), /set OWENLOOP_CONFIG_DIR or HOME/);
});

// ---- macOS Keychain status handling ------------------------------------------

test('macosKeychain lookup returns the secret and strips one security newline', () => {
  const commands: Array<{ args: string[]; captureStdout?: boolean }> = [];
  const keychain = macosKeychain((command) => {
    commands.push(command);
    return 'stored-secret\n';
  });

  assert.equal(keychain.get('service-name', 'account-name'), 'stored-secret');
  assert.deepEqual(commands, [{
    args: ['find-generic-password', '-s', 'service-name', '-a', 'account-name', '-w'],
    captureStdout: true,
  }]);
});

test('macosKeychain lookup maps only security status 44 to absence', () => {
  const absent = macosKeychain(() => {
    throw Object.assign(new Error('not found'), { status: 44 });
  });
  assert.equal(absent.get('service', 'account'), null);

  for (const status of [36, 45, 128]) {
    const failed = macosKeychain(() => {
      throw Object.assign(new Error('sensitive backend detail'), { status });
    });
    assert.throws(
      () => failed.get('service-secret', 'account-secret'),
      new RegExp(`macOS Keychain lookup failed: security exited with status ${status}`),
    );
  }
});

test('macosKeychain lookup reports signal and command-start failures without backend detail', () => {
  const signalled = macosKeychain(() => {
    throw Object.assign(new Error('service-secret account-secret'), { signal: 'SIGKILL' });
  });
  assert.throws(
    () => signalled.get('service-secret', 'account-secret'),
    (error: unknown) =>
      error instanceof Error
      && error.message === 'macOS Keychain lookup failed: security terminated by signal SIGKILL'
      && !error.message.includes('service-secret')
      && !error.message.includes('account-secret'),
  );

  const unavailable = macosKeychain(() => {
    throw Object.assign(new Error('credential-secret'), { code: 'ENOENT' });
  });
  assert.throws(
    () => unavailable.get('service-secret', 'account-secret'),
    (error: unknown) =>
      error instanceof Error
      && error.message === 'macOS Keychain lookup failed: security could not be run (ENOENT)'
      && !error.message.includes('credential-secret'),
  );
});

test('macosKeychain delete is idempotent only for security status 44', () => {
  const absent = macosKeychain(() => {
    throw Object.assign(new Error('not found'), { status: 44 });
  });
  assert.doesNotThrow(() => absent.delete('service', 'account'));

  const failed = macosKeychain(() => {
    throw Object.assign(new Error('sensitive delete detail'), { status: 45 });
  });
  assert.throws(
    () => failed.delete('service-secret', 'account-secret'),
    (error: unknown) =>
      error instanceof Error
      && error.message === 'macOS Keychain delete failed: security exited with status 45'
      && !error.message.includes('service-secret')
      && !error.message.includes('account-secret')
      && !error.message.includes('sensitive delete detail'),
  );
});

test('macosKeychain writes secrets through stdin and never argv', () => {
  const commands: Array<{ args: string[]; input?: string }> = [];
  const keychain = macosKeychain((command) => {
    commands.push(command);
    return '';
  });
  const service = "service-'secret";
  const account = 'account-secret';
  const credential = "credential-\\-'secret";

  keychain.set(service, account, credential);

  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0]!.args, ['-i']);
  assert.equal(commands[0]!.args.join(' ').includes(service), false);
  assert.equal(commands[0]!.args.join(' ').includes(account), false);
  assert.equal(commands[0]!.args.join(' ').includes(credential), false);
  assert.ok(commands[0]!.input?.includes('add-generic-password'));
  assert.ok(commands[0]!.input?.endsWith('\n'));
});

test('macosKeychain write failures remain secret-free', () => {
  const service = 'service-secret';
  const account = 'account-secret';
  const credential = 'credential-secret';
  const keychain = macosKeychain(() => {
    throw Object.assign(new Error(`${service} ${account} ${credential}`), { status: 1 });
  });

  assert.throws(
    () => keychain.set(service, account, credential),
    (error: unknown) =>
      error instanceof KeychainAccessError
      && error.reason === 'backend-failed'
      && error.operation === 'write'
      && error.message === 'macOS Keychain write failed: security exited with status 1'
      && !error.message.includes(service)
      && !error.message.includes(account)
      && !error.message.includes(credential),
  );
});

test('macosKeychain status 44 with accessible, absent, or unconfigured Keychain path still returns null', () => {
  const fixtureHome = join(tmpdir(), 'owenloop-kc-accessible');
  const probed: Array<{ path: string; kind: string }> = [];
  const accessible = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
      });
    },
    {
      env: { HOME: fixtureHome },
      probeKeychainPath: (path, kind) => {
        probed.push({ path, kind });
      },
    },
  );
  assert.equal(accessible.get('service', 'account'), null);
  assert.deepEqual(probed, [
    { path: join(fixtureHome, 'Library', 'Keychains'), kind: 'dir' },
    { path: join(fixtureHome, 'Library', 'Keychains', 'login.keychain-db'), kind: 'file' },
  ]);

  // ENOENT / ENOTDIR on the Keychains directory or ENOENT on login.keychain-db is not a sandbox block.
  for (const code of ['ENOENT', 'ENOTDIR']) {
    const missingDir = macosKeychain(
      () => {
        throw Object.assign(new Error('not found'), { status: 44 });
      },
      {
        env: { HOME: fixtureHome },
        probeKeychainPath: () => {
          throw Object.assign(new Error(code), { code });
        },
      },
    );
    assert.equal(missingDir.get('service', 'account'), null);
  }

  const missingDb = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), { status: 44 });
    },
    {
      env: { HOME: fixtureHome },
      probeKeychainPath: (_path, kind) => {
        if (kind === 'file') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    },
  );
  assert.equal(missingDb.get('service', 'account'), null);

  // Absent or blank env.HOME never consults process.env.HOME or calls probeKeychainPath.
  for (const env of [undefined, {}, { HOME: '' }, { HOME: '   ' }]) {
    let probeCalls = 0;
    const noHome = macosKeychain(
      () => {
        throw Object.assign(new Error('not found'), { status: 44 });
      },
      {
        env,
        probeKeychainPath: () => {
          probeCalls += 1;
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        },
      },
    );
    assert.equal(noHome.get('service', 'account'), null);
    assert.equal(probeCalls, 0);
  }
});

test('macosKeychain status 44 with EPERM or EACCES on $HOME/Library/Keychains or login.keychain-db throws sandbox-blocked KeychainAccessError', () => {
  const fixtureHome = join(tmpdir(), 'owenloop-kc-sandbox-home');
  for (const code of ['EPERM', 'EACCES'] as const) {
    const probedPaths: Array<{ path: string; kind: string }> = [];
    const blockedDir = macosKeychain(
      () => {
        throw Object.assign(new Error('not found'), {
          status: 44,
          stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
        });
      },
      {
        env: { HOME: fixtureHome },
        probeKeychainPath: (path, kind) => {
          probedPaths.push({ path, kind });
          throw Object.assign(new Error(`${code} denied`), { code });
        },
      },
    );
    assert.throws(
      () => blockedDir.get('service-secret', 'account-secret'),
      (error: unknown) =>
        error instanceof KeychainAccessError
        && error instanceof BarrelKeychainAccessError
        && error.reason === 'sandbox-blocked'
        && error.operation === 'lookup'
        && error.message.includes('macOS Keychain lookup blocked by host sandbox')
        && error.message.includes('<origin>/mcp via OAuth')
        && error.message.includes('owenloop login --no-keychain --hub <origin>')
        && error.message.includes('`--no-keychain`')
        && error.message.includes('OWENLOOP_NO_KEYCHAIN=1')
        && !error.message.includes('service-secret')
        && !error.message.includes('account-secret'),
    );
    assert.deepEqual(probedPaths, [{ path: join(fixtureHome, 'Library', 'Keychains'), kind: 'dir' }]);
  }

  for (const code of ['EPERM', 'EACCES'] as const) {
    const probedPaths: Array<{ path: string; kind: string }> = [];
    const blockedDb = macosKeychain(
      () => {
        throw Object.assign(new Error('not found'), { status: 44 });
      },
      {
        env: { HOME: fixtureHome },
        probeKeychainPath: (path, kind) => {
          probedPaths.push({ path, kind });
          if (kind === 'file') throw Object.assign(new Error(`${code} denied`), { code });
        },
      },
    );
    assert.throws(
      () => blockedDb.get('service', 'account'),
      (error: unknown) =>
        error instanceof KeychainAccessError
        && error.reason === 'sandbox-blocked'
        && error.operation === 'lookup'
        && error.message.includes('blocked by host sandbox'),
    );
    assert.deepEqual(probedPaths, [
      { path: join(fixtureHome, 'Library', 'Keychains'), kind: 'dir' },
      { path: join(fixtureHome, 'Library', 'Keychains', 'login.keychain-db'), kind: 'file' },
    ]);
  }
});

test('macosKeychain status 44 with SecKeychainSearchCreateFromAttributes stderr (string or Buffer) throws sandbox-blocked KeychainAccessError even when Keychain path is readable', () => {
  const fixtureHome = join(tmpdir(), 'owenloop-kc-mach-denied');
  const stderrText =
    'security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.\n';

  for (const stderr of [stderrText, Buffer.from(stderrText, 'utf8')]) {
    const blocked = macosKeychain(
      () => {
        throw Object.assign(new Error('not found'), { status: 44, stderr });
      },
      {
        env: { HOME: fixtureHome },
        probeKeychainPath: () => {
          // Path is readable — Case A (Mach IPC denied) must still be caught via stderr.
        },
      },
    );
    assert.throws(
      () => blocked.get('service-secret', 'account-secret'),
      (error: unknown) =>
        error instanceof KeychainAccessError
        && error.reason === 'sandbox-blocked'
        && error.operation === 'lookup'
        && error.message.includes('macOS Keychain lookup blocked by host sandbox')
        && error.message.includes('<origin>/mcp via OAuth')
        && error.message.includes('owenloop login --no-keychain --hub <origin>')
        && error.message.includes('`--no-keychain`')
        && error.message.includes('OWENLOOP_NO_KEYCHAIN=1')
        && !error.message.includes('SecKeychainSearchCreateFromAttributes')
        && !error.message.includes('service-secret')
        && !error.message.includes('account-secret'),
    );
  }
});

test('macosKeychain sandbox-blocked errors never leak stdout, stderr, message, service, or account secrets', () => {
  const secretStdout = 'olp_super_secret_stdout_token';
  const secretStderr = 'SecKeychainSearchCreateFromAttributes leaked_stderr_secret_xyz';
  const secretMessage = 'wrapper_error_secret_abc';
  const service = 'service_secret_123';
  const account = 'account_secret_456';

  const blockedCaseA = macosKeychain(() => {
    throw Object.assign(new Error(secretMessage), {
      status: 44,
      stdout: secretStdout,
      stderr: secretStderr,
    });
  });

  assert.throws(
    () => blockedCaseA.get(service, account),
    (error: unknown) => {
      assert.ok(error instanceof KeychainAccessError);
      assert.equal(error.reason, 'sandbox-blocked');
      for (const secret of [secretStdout, secretStderr, 'leaked_stderr_secret_xyz', secretMessage, service, account]) {
        assert.equal(error.message.includes(secret), false, `error must not leak ${secret}`);
      }
      return true;
    },
  );

  const blockedCaseB = macosKeychain(
    () => {
      throw Object.assign(new Error(secretMessage), {
        status: 44,
        stdout: secretStdout,
        stderr: 'SecKeychainSearchCopyNext leaked_case_b_secret',
      });
    },
    {
      env: { HOME: join(tmpdir(), 'owenloop-kc-secret-hygiene') },
      probeKeychainPath: () => {
        throw Object.assign(new Error('eperm_secret_detail'), { code: 'EPERM' });
      },
    },
  );

  assert.throws(
    () => blockedCaseB.get(service, account),
    (error: unknown) => {
      assert.ok(error instanceof KeychainAccessError);
      assert.equal(error.reason, 'sandbox-blocked');
      for (const secret of [secretStdout, 'leaked_case_b_secret', 'eperm_secret_detail', secretMessage, service, account]) {
        assert.equal(error.message.includes(secret), false, `error must not leak ${secret}`);
      }
      return true;
    },
  );
});

test('readStoredCredential enriches sandbox-blocked KeychainAccessError with normalized origin and never falls back to file store (REL-6)', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-kc-rel6-'));
  const env = { HOME: home };
  const origin = 'https://hub.example.com/';
  const normalized = 'https://hub.example.com';
  const fileCred: Credential = { kind: 'oauth-pasted', accessToken: 'mcpat_file_store_secret' };
  writeCredentialFile(credentialFilePath(env), {
    version: 2,
    hubs: { [normalized]: { human: fileCred } },
  });

  // Case A (SecurityServer Mach IPC denied) throws with normalized origin, never returns file credential.
  const caseAKeychain = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stderr: 'security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.\n',
      });
    },
    { env, probeKeychainPath: () => {} },
  );
  assert.throws(
    () => readStoredCredential(origin, { principal: 'human', env, keychain: caseAKeychain }),
    (error: unknown) =>
      error instanceof KeychainAccessError
      && error.reason === 'sandbox-blocked'
      && error.operation === 'lookup'
      && error.message.includes(`${normalized}/mcp via OAuth`)
      && error.message.includes(`owenloop login --no-keychain --hub ${normalized}`)
      && error.message.includes('`--no-keychain`')
      && error.message.includes('OWENLOOP_NO_KEYCHAIN=1')
      && !error.message.includes('<origin>')
      && !error.message.includes('mcpat_file_store_secret'),
  );

  // Case B ($HOME/Library/Keychains EPERM) throws with normalized origin, never returns file credential.
  const caseBKeychain = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), { status: 44 });
    },
    {
      env,
      probeKeychainPath: () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
    },
  );
  assert.throws(
    () => readStoredCredential(origin, { principal: 'human', env, keychain: caseBKeychain }),
    (error: unknown) =>
      error instanceof KeychainAccessError
      && error.reason === 'sandbox-blocked'
      && error.operation === 'lookup'
      && error.message.includes(`${normalized}/mcp via OAuth`)
      && error.message.includes(`owenloop login --no-keychain --hub ${normalized}`)
      && error.message.includes('`--no-keychain`')
      && error.message.includes('OWENLOOP_NO_KEYCHAIN=1')
      && !error.message.includes('<origin>')
      && !error.message.includes('mcpat_file_store_secret'),
  );

  // Genuine status-44 absence still returns null and never falls back to the file store (REL-6).
  const genuineMissKeychain = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
      });
    },
    { env, probeKeychainPath: () => {} },
  );
  assert.equal(readStoredCredential(origin, { principal: 'human', env, keychain: genuineMissKeychain }), null);
});

test('macosKeychain delete fails closed on sandbox-blocked status 44 while remaining idempotent on genuine absence', () => {
  const fixtureHome = join(tmpdir(), 'owenloop-kc-delete');
  const genuineMiss = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
      });
    },
    { env: { HOME: fixtureHome }, probeKeychainPath: () => {} },
  );
  assert.doesNotThrow(() => genuineMiss.delete('service', 'account'));

  const blockedCaseA = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), {
        status: 44,
        stderr: 'security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.\n',
      });
    },
    { env: { HOME: fixtureHome }, probeKeychainPath: () => {} },
  );
  assert.throws(
    () => blockedCaseA.delete('service-secret', 'account-secret'),
    (error: unknown) =>
      error instanceof KeychainAccessError
      && error.reason === 'sandbox-blocked'
      && error.operation === 'delete'
      && error.message.includes('macOS Keychain delete blocked by host sandbox')
      && !error.message.includes('service-secret')
      && !error.message.includes('account-secret'),
  );

  const blockedCaseB = macosKeychain(
    () => {
      throw Object.assign(new Error('not found'), { status: 44 });
    },
    {
      env: { HOME: fixtureHome },
      probeKeychainPath: () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
    },
  );
  assert.throws(
    () => blockedCaseB.delete('service-secret', 'account-secret'),
    (error: unknown) =>
      error instanceof KeychainAccessError
      && error.reason === 'sandbox-blocked'
      && error.operation === 'delete'
      && error.message.includes('macOS Keychain delete blocked by host sandbox'),
  );
});

// ---- credential file round-trip + strict modes -------------------------------

test('writeCredentialFile round-trips and enforces 0600 file / 0700 dir', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-cred-'));
  const env = { HOME: home };
  const path = credentialFilePath(env);

  const cred: Credential = {
    kind: 'oauth',
    accessToken: 'mcpat_secret',
    refreshToken: 'refresh_secret',
    expiresAt: 123,
    clientId: 'client-1',
  };
  writeCredentialFile(path, { version: 2, hubs: { 'https://api.owenloop.com': { human: cred } } });

  const readBack = readCredentialFile(path);
  assert.deepEqual(readBack.hubs['https://api.owenloop.com']?.human, cred);

  assert.equal(statSync(path).mode & 0o777, 0o600, 'credential file is 0600');
  assert.equal(statSync(join(home, '.owenloop')).mode & 0o777, 0o700, 'config dir is 0700');
});

test('readCredentialFile: a missing file is an empty store', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-cred-'));
  const store = readCredentialFile(credentialFilePath({ HOME: home }));
  assert.deepEqual(store, { version: 2, hubs: {} });
});

test('readCredentialFile: a non-v2 file reads as an EMPTY store (old keying is invisible, no migration)', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-cred-v1-'));
  const path = credentialFilePath({ HOME: home });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const cred: Credential = { kind: 'agent', accessToken: 'olp_old' };
  writeFileSync(path, `${JSON.stringify({ version: 1, hubs: { 'https://api.owenloop.com': cred } })}\n`);
  assert.deepEqual(readCredentialFile(path), { version: 2, hubs: {} });
});

test('readCredentialFile: a genuinely malformed file still THROWS (a corrupt entry is not a destroyed file)', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-cred-bad-'));
  const path = credentialFilePath({ HOME: home });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, '{ not json');
  assert.throws(() => readCredentialFile(path));
  writeFileSync(path, JSON.stringify({ version: 2, hubs: 'nope' }));
  assert.throws(() => readCredentialFile(path), /malformed credential file/);
});

// ---- atomic, symlink-refusing writes (SEC-3) ---------------------------------

test('SEC-3: writeCredentialFile / writeHubBinding refuse a symlinked destination, leaving the link target intact', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-sym-'));
  const path = credentialFilePath({ HOME: home });
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });

  // A real file elsewhere that an attacker's symlink at the dest points at.
  const target = join(home, 'victim.txt');
  writeFileSync(target, 'original-secret');
  symlinkSync(target, path);

  assert.throws(
    () => writeCredentialFile(path, { version: 2, hubs: {} }),
    (e: Error) =>
      e.message.includes('refusing to write') && e.message.includes('symbolic link') && e.message.includes(path),
  );
  assert.equal(readFileSync(target, 'utf8'), 'original-secret', 'the link target was never followed or clobbered');

  // writeHubBinding shares the same guard.
  const bindPath = join(home, 'bind.json');
  symlinkSync(target, bindPath);
  assert.throws(
    () => writeHubBinding(bindPath, { version: 1, hub: 'https://api.owenloop.com' }),
    /refusing to write .*symbolic link/,
  );
  assert.equal(readFileSync(target, 'utf8'), 'original-secret');
});

test('SEC-3: writeCredentialFile atomically overwrites, re-tightens to 0600 / dir 0700, and leaves no temp file', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-atomic-'));
  const path = credentialFilePath({ HOME: home });
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });

  // Pre-existing file with a lax mode and junk content.
  writeFileSync(path, 'junk', { mode: 0o644 });
  chmodSync(path, 0o644);

  const cred: Credential = { kind: 'agent', accessToken: 'olp_x' };
  writeCredentialFile(path, { version: 2, hubs: { 'https://api.owenloop.com': { human: cred } } });

  assert.deepEqual(readCredentialFile(path).hubs['https://api.owenloop.com']?.human, cred, 'content replaced');
  assert.equal(statSync(path).mode & 0o777, 0o600, 'file re-tightened to 0600 despite the prior 0644');
  assert.equal(statSync(dir).mode & 0o777, 0o700, 'dir 0700');
  const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp'));
  assert.deepEqual(leftovers, [], 'no leftover temp file after the atomic rename');
});

test('SEC-3: writeFileAtomic refuses a directory destination and leaves no stray temp file behind', () => {
  const base = mkdtempSync(join(tmpdir(), 'owenloop-dir-'));
  const dest = join(base, 'iamdir');
  mkdirSync(dest);

  assert.throws(() => writeFileAtomic(dest, 'data', { mode: 0o600 }), /refusing to write .*directory/);
  const leftovers = readdirSync(base).filter((f) => f.includes('.tmp'));
  assert.deepEqual(leftovers, [], 'no stray temp file after a refused write');
});

test('SEC-3: writeHubBinding refuses a symlinked `.owenloop` parent, leaving the link target directory intact', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'owenloop-parentsym-'));
  // The attacker's redirect target: a real directory elsewhere.
  const elsewhere = mkdtempSync(join(tmpdir(), 'owenloop-elsewhere-'));
  // A hostile checkout ships `.owenloop -> /elsewhere`.
  symlinkSync(elsewhere, join(cwd, '.owenloop'));

  const bindPath = hubBindingPath(cwd);
  assert.throws(
    () => writeHubBinding(bindPath, { version: 1, hub: 'https://api.owenloop.com' }),
    (e: Error) =>
      e.message.includes('refusing to write under') &&
      e.message.includes('symbolic link') &&
      e.message.includes(join(cwd, '.owenloop')),
  );
  // The link target directory gained no hub.json — the write never escaped.
  assert.deepEqual(readdirSync(elsewhere), [], 'the symlink target directory was never written into');
});

test('SEC-3: writeFileAtomic fresh-create round-trips (trailing newline preserved) via the readers', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-fresh-'));
  const path = credentialFilePath({ HOME: home });
  const cred: Credential = { kind: 'oauth-pasted', accessToken: 'mcpat_z' };
  writeCredentialFile(path, { version: 2, hubs: { 'https://api.owenloop.com': { human: cred } } });
  assert.deepEqual(readCredentialFile(path).hubs['https://api.owenloop.com']?.human, cred);
  assert.equal(readFileSync(path, 'utf8').endsWith('\n'), true, 'trailing newline preserved');

  const cwd = mkdtempSync(join(tmpdir(), 'owenloop-fresh-bind-'));
  const bindPath = hubBindingPath(cwd);
  const binding: HubBinding = { version: 1, hub: 'https://api.owenloop.com' };
  writeHubBinding(bindPath, binding);
  assert.deepEqual(readHubBinding(bindPath), binding);
});

// ---- hub binding round-trip ----------------------------------------------

test('hub binding round-trips; missing file is null', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'owenloop-bind-'));
  const path = hubBindingPath(cwd);
  assert.equal(readHubBinding(path), null);

  const binding: HubBinding = { version: 1, hub: 'https://api.owenloop.com' };
  writeHubBinding(path, binding);
  assert.deepEqual(readHubBinding(path), binding);
});

test('readHubBinding: a file with a leftover legacy `pushed` key still parses, key ignored', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'owenloop-bind-'));
  const path = hubBindingPath(cwd);
  writeHubBinding(path, {
    version: 1,
    hub: 'https://api.owenloop.com',
    // @ts-expect-error -- simulating a pre-server-diff CLI's binding file
    pushed: { alpha: { localHash: 'h1', remoteVersion: 3, remoteHash: 'rh1', pushedAt: 10 } },
  });
  assert.deepEqual(readHubBinding(path), { version: 1, hub: 'https://api.owenloop.com' });
});

// ---- server diff ---------------------------------------------------------------

test('computeServerDiff: new when absent from server, changed when hash differs, unchanged when equal', () => {
  const server = new Map<string, WorkflowSummary>([
    ['same', { name: 'same', hash: 'H' }],
    ['drifted', { name: 'drifted', hash: 'OLD' }],
  ]);
  const defs = [
    { name: 'same', hash: 'H' },
    { name: 'drifted', hash: 'NEW' },
    { name: 'brandnew', hash: 'X' },
  ];
  const { toPush, unchanged } = computeServerDiff(defs, server, false);
  assert.deepEqual(unchanged.map((d) => d.name), ['same']);
  assert.deepEqual(
    toPush.map((d) => ({ name: d.name, status: d.status })).sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: 'brandnew', status: 'new' },
      { name: 'drifted', status: 'changed' },
    ],
  );
});

test('computeServerDiff: --force pushes everything, even unchanged, still labeled by presence', () => {
  const server = new Map<string, WorkflowSummary>([
    ['same', { name: 'same', hash: 'H' }],
  ]);
  const { toPush, unchanged } = computeServerDiff(
    [{ name: 'same', hash: 'H' }, { name: 'brandnew', hash: 'X' }],
    server,
    true,
  );
  assert.equal(unchanged.length, 0);
  assert.deepEqual(
    toPush.map((d) => ({ name: d.name, status: d.status })).sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: 'brandnew', status: 'new' },
      { name: 'same', status: 'changed' },
    ],
  );
});

test('computeServerDiff: a name absent from the server-vs-local diff on the server side is ignored', () => {
  const server = new Map<string, WorkflowSummary>([
    ['hubonly', { name: 'hubonly', hash: 'H' }],
  ]);
  const { toPush, unchanged } = computeServerDiff([{ name: 'local', hash: 'X' }], server, false);
  assert.deepEqual(toPush.map((d) => d.name), ['local']);
  assert.equal(unchanged.length, 0);
});

test('computeServerDiff: a server entry with no/undefined hash is treated as present-but-changed, not new', () => {
  // The type says `hash: string`, but a server response can omit it in
  // practice (e.g. a workflow row created before hashing existed). It's
  // present in the map (server.get returns a summary, not undefined), so it
  // must not be classified 'new' — it's 'changed', same as any other hash
  // mismatch, and will be re-pushed to backfill the hash.
  const server = new Map<string, WorkflowSummary>([
    ['nohash', { name: 'nohash' } as WorkflowSummary],
  ]);
  const { toPush, unchanged } = computeServerDiff([{ name: 'nohash', hash: 'X' }], server, false);
  assert.equal(unchanged.length, 0);
  assert.deepEqual(
    toPush.map((d) => ({ name: d.name, status: d.status })),
    [{ name: 'nohash', status: 'changed' }],
  );
});

// ---- create_workflow response guard ------------------------------------------

test('createWorkflowError: ok:true is null, ok:false surfaces the error verbatim', () => {
  assert.equal(createWorkflowError({ ok: true, name: 'x', version: 2, hash: 'h' }), null);
  assert.equal(createWorkflowError({ ok: false, error: 'engine version 2 unsupported' }), 'engine version 2 unsupported');
  assert.match(createWorkflowError('nope') ?? '', /unexpected response shape/);
});

test('asCreateWorkflowOk: carries unchanged:true through when the server reports a no-op', () => {
  const ok = asCreateWorkflowOk({ ok: true, name: 'x', version: 2, hash: 'h', unchanged: true }, 'x');
  assert.equal(ok.unchanged, true);
  const fresh = asCreateWorkflowOk({ ok: true, name: 'x', version: 3, hash: 'h2' }, 'x');
  assert.equal(fresh.unchanged, undefined);
});

test('asCreateWorkflowOk: a malformed 2xx is an error, not a defaulted success (REL-9)', () => {
  assert.throws(() => asCreateWorkflowOk('nope', 'x'), /not an object/);
  assert.throws(() => asCreateWorkflowOk({ ok: true, version: 2, hash: 'h' }, 'x'), /missing string name/);
  assert.throws(() => asCreateWorkflowOk({ ok: true, name: 'y', version: 2, hash: 'h' }, 'x'), /does not match pushed def/);
  assert.throws(() => asCreateWorkflowOk({ ok: true, name: 'x', hash: 'h' }, 'x'), /version must be a positive integer/);
  assert.throws(() => asCreateWorkflowOk({ ok: true, name: 'x', version: 0, hash: 'h' }, 'x'), /version must be a positive integer/);
  assert.throws(() => asCreateWorkflowOk({ ok: true, name: 'x', version: 1.5, hash: 'h' }, 'x'), /version must be a positive integer/);
  assert.throws(() => asCreateWorkflowOk({ ok: true, name: 'x', version: 2, hash: '' }, 'x'), /non-empty hash/);
  // A well-formed, consistent success still narrows cleanly.
  assert.deepEqual(asCreateWorkflowOk({ ok: true, name: 'x', version: 2, hash: 'h' }, 'x'), {
    ok: true,
    name: 'x',
    version: 2,
    hash: 'h',
  });
});

test('asCreateWorkflowOk: a well-formed capabilityReport survives narrowing, extra fields and all', () => {
  const ok = asCreateWorkflowOk(
    {
      ok: true,
      name: 'x',
      version: 2,
      hash: 'h',
      capabilityReport: [
        { capability: 'x.review', authored: 'review', status: 'bound', crews: ['reviewers'], unknownFuture: 1 },
        { capability: 'triage', status: 'shared', sharedWith: ['other'] },
        { capability: 'solo', status: 'new' },
      ],
    },
    'x',
  );
  assert.deepEqual(ok.capabilityReport, [
    { capability: 'x.review', status: 'bound', authored: 'review', crews: ['reviewers'] },
    { capability: 'triage', status: 'shared', sharedWith: ['other'] },
    { capability: 'solo', status: 'new' },
  ]);
});

test('asCreateWorkflowOk: an ABSENT report and an EMPTY one are deliberately distinct', () => {
  // `undefined` = a hub older than the report. `[]` = this def authors no
  // capabilities. Collapsing them would make "nothing to say" indistinguishable
  // from "this hub cannot say".
  assert.equal(asCreateWorkflowOk({ ok: true, name: 'x', version: 2, hash: 'h' }, 'x').capabilityReport, undefined);
  assert.deepEqual(
    asCreateWorkflowOk({ ok: true, name: 'x', version: 2, hash: 'h', capabilityReport: [] }, 'x').capabilityReport,
    [],
  );
});

test('asCreateWorkflowOk: a malformed capabilityReport throws naming the field and index, never a value (REL-9)', () => {
  const base = { ok: true, name: 'x', version: 2, hash: 'h' };
  assert.throws(
    () => asCreateWorkflowOk({ ...base, capabilityReport: {} }, 'x'),
    /create_workflow: malformed success response — capabilityReport is not an array/,
  );
  assert.throws(
    () => asCreateWorkflowOk({ ...base, capabilityReport: [{ capability: 'r', status: 'weird' }] }, 'x'),
    /capabilityReport\[0\] status must be one of new, shared, bound/,
  );
  assert.throws(
    () => asCreateWorkflowOk({ ...base, capabilityReport: [{ capability: 'r', status: 'bound', crews: 'reviewers' }] }, 'x'),
    /capabilityReport\[0\] crews must be an array of non-empty strings when present/,
  );
  try {
    asCreateWorkflowOk({ ...base, capabilityReport: [{ capability: 'secret-name', status: 'weird' }] }, 'x');
    assert.fail('expected a throw');
  } catch (e) {
    assert.doesNotMatch((e as Error).message, /secret-name|weird/, 'the guard names the position, never echoes the body');
  }
});

test('capabilityPublishReportText: one line per status, silent for an empty report', () => {
  assert.equal(capabilityPublishReportText([]), '');
  assert.equal(
    capabilityPublishReportText([
      { capability: 'x.review', authored: 'review', status: 'bound', crews: ['reviewers', 'seniors'] },
      { capability: 'triage', status: 'shared', sharedWith: ['other'] },
      { capability: 'solo', status: 'new' },
    ]),
    'Capabilities — review → x.review: bound (reviewers, seniors); ' +
      'triage: shared with other; solo: new — nothing serves it yet.',
  );
});

test('asCapabilityMappings: narrows a well-formed table and refuses a malformed one without echoing it', () => {
  assert.deepEqual(asCapabilityMappings({ ok: true, mappings: { review: 'code-review' } }), { review: 'code-review' });
  assert.deepEqual(asCapabilityMappings({ ok: true, mappings: {} }), {});
  assert.throws(() => asCapabilityMappings({ ok: true }), /capability_mappings: malformed success response/);
  assert.throws(() => asCapabilityMappings({ ok: true, mappings: 7 }), /expected a `mappings` object or array/);
  try {
    asCapabilityMappings({ ok: true, mappings: { 'secret-authored': 7 } });
    assert.fail('expected a throw');
  } catch (e) {
    assert.match((e as Error).message, /mappings\[0\]/, 'the position is named');
    assert.doesNotMatch((e as Error).message, /secret-authored/, 'the body value is not echoed');
  }
});

test('asCapabilityMappings: reads the hub row array as well as the compact map', () => {
  // The shape `owenloop-service`'s GET /api/capability_mappings actually returns:
  // one row per (defName, authored), carrying provenance this caller ignores.
  assert.deepEqual(
    asCapabilityMappings({
      mappings: [
        { defName: 'their-flow', authored: 'review', target: 'their-flow.review', createdBy: 'm_1', createdAt: 1 },
        { defName: 'their-flow', authored: 'coding', target: 'coding', createdBy: 'm_1', createdAt: 1 },
      ],
    }),
    { review: 'their-flow.review', coding: 'coding' },
    'provenance columns are dropped, authored → target is kept',
  );
  assert.deepEqual(asCapabilityMappings({ mappings: [] }), {}, 'an empty listing is not an error');
});

test('asCapabilityMappings: a row array is filtered by defName, so an unfiltered listing still answers one def', () => {
  const body = {
    mappings: [
      { defName: 'their-flow', authored: 'review', target: 'their-flow.review' },
      { defName: 'other-flow', authored: 'review', target: 'other-flow.review' },
      { authored: 'triage', target: 'their-flow.triage' },
    ],
  };
  assert.deepEqual(
    asCapabilityMappings(body, 'their-flow'),
    { review: 'their-flow.review', triage: 'their-flow.triage' },
    "another def's row is skipped; a row carrying no defName is kept",
  );
  assert.deepEqual(
    asCapabilityMappings(body),
    { review: 'other-flow.review', triage: 'their-flow.triage' },
    'with no filter the whole listing collapses and a later row wins',
  );
});

test('asCapabilityMappings: a malformed row names its position and never echoes it', () => {
  assert.throws(
    () => asCapabilityMappings({ mappings: [{ authored: 'review', target: 'x' }, 'not-an-object'] }),
    /mappings\[1\] is not an object/,
  );
  assert.throws(
    () => asCapabilityMappings({ mappings: [{ authored: '', target: 'x' }] }),
    /mappings\[0\] has no non-empty `authored`/,
  );
  try {
    asCapabilityMappings({ mappings: [{ authored: 'secret-authored', target: '' }] });
    assert.fail('expected a throw');
  } catch (e) {
    assert.match((e as Error).message, /mappings\[0\] has no non-empty `target`/);
    assert.doesNotMatch((e as Error).message, /secret-authored/, 'the body value is not echoed');
  }
});

// ---- whoami response guard -----------------------------------------------

test('asWhoami: narrows a well-formed body, defaults missing optional fields', () => {
  const identity = asWhoami({
    orgId: 'org_1',
    orgName: 'Acme',
    actor: { id: 'user_1', kind: 'user', role: 'admin' },
    authMethod: 'oauth',
    email: 'a@example.com',
  });
  assert.deepEqual(identity, {
    orgId: 'org_1',
    orgName: 'Acme',
    actor: { id: 'user_1', kind: 'user', role: 'admin' },
    authMethod: 'oauth',
    email: 'a@example.com',
  });
});

test('asWhoami: throws on a missing orgId or non-object body', () => {
  assert.throws(() => asWhoami({}), /missing string orgId/);
  assert.throws(() => asWhoami('nope'), /unexpected response shape/);
});

// ---- mint_agent_token response guard (whitelist; token hygiene) ------------

test('asMintAgentTokenOk: narrows a well-formed body to the whitelisted fields only', () => {
  const ok = asMintAgentTokenOk({
    // The real server also carries the plaintext in `text` and extra fields like
    // crewIds — none of which must survive the narrow.
    text: 'Store this secret now — it will not be shown again:\nolp_secret',
    id: 'tok_1',
    token: 'olp_secret',
    agentId: 'agent_1',
    crews: ['personal-alex'],
    crewIds: ['crew_1'],
  });
  assert.deepEqual(ok, { id: 'tok_1', token: 'olp_secret', agentId: 'agent_1', crews: ['personal-alex'] });
  // No `text`/`crewIds` leaked through the whitelist.
  assert.equal((ok as unknown as Record<string, unknown>).text, undefined);
  assert.equal((ok as unknown as Record<string, unknown>).crewIds, undefined);
});

test('asMintAgentTokenOk: empty crews array is allowed defensively', () => {
  const ok = asMintAgentTokenOk({ id: 'tok_1', token: 'olp_x', agentId: 'a', crews: [] });
  assert.deepEqual(ok.crews, []);
});

test('asMintAgentTokenOk: a malformed body throws NAMING THE FIELD ONLY, never echoing a value', () => {
  // Each malformed field is rejected; the token value is never echoed in the message.
  const cases: [unknown, RegExp][] = [
    ['nope', /not an object/],
    [{ token: 'olp_x', agentId: 'a', crews: [] }, /missing non-empty string id/],
    [{ id: '', token: 'olp_x', agentId: 'a', crews: [] }, /missing non-empty string id/],
    [{ id: 'tok_1', token: 'olp_x', crews: [] }, /missing non-empty string agentId/],
    [{ id: 'tok_1', token: '', agentId: 'a', crews: [] }, /missing non-empty string token/],
    [{ id: 'tok_1', agentId: 'a', crews: [] }, /missing non-empty string token/],
    [{ id: 'tok_1', token: 'sk-live-notolp', agentId: 'a', crews: [] }, /not an olp_ token/],
    [{ id: 'tok_1', token: 'olp_x', agentId: 'a' }, /crews must be an array of strings/],
    [{ id: 'tok_1', token: 'olp_x', agentId: 'a', crews: [1, 2] }, /crews must be an array of strings/],
  ];
  for (const [body, re] of cases) {
    assert.throws(() => asMintAgentTokenOk(body), re);
    // The non-olp_ value must never appear verbatim in the thrown message.
    try {
      asMintAgentTokenOk(body);
    } catch (e) {
      assert.doesNotMatch((e as Error).message, /sk-live-notolp/);
    }
  }
});

// ---- listStoredHubOrigins — file-store origin enumeration ------------------

test('listStoredHubOrigins: file backend lists human-slot origins; keychain → null', () => {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-origins-'));
  // OWENLOOP_NO_KEYCHAIN=1 forces the FILE backend so the enumeration path runs
  // regardless of the host OS (on macOS the default backend is the keychain).
  const env = { HOME: home, OWENLOOP_NO_KEYCHAIN: '1' };
  // Missing credentials.json → empty store.
  assert.deepEqual(listStoredHubOrigins(env), []);
  // v2 with two origins that each carry a valid `human` slot, plus one that has
  // ONLY an `agent:<name>` slot — the agent-only origin is NOT returned, because
  // enumeration is for the human principal (auto-resolving `mcp` / `agent new`).
  const path = credentialFilePath(env);
  writeCredentialFile(path, {
    version: 2,
    hubs: {
      'https://a.example': { human: { kind: 'agent', accessToken: 'x' } },
      'https://b.example': { human: { kind: 'agent', accessToken: 'y' } },
      'https://agent-only.example': { 'agent:ci': { kind: 'agent', accessToken: 'z' } },
    },
  });
  // Non-null assertion: OWENLOOP_NO_KEYCHAIN=1 pins the file backend, which never
  // returns null (only the keychain/external backends do).
  assert.deepEqual(listStoredHubOrigins(env)!.sort(), ['https://a.example', 'https://b.example']);
  // A non-v2 file reads as an empty store (old keying is invisible).
  writeFileSync(path, JSON.stringify({ version: 1, hubs: { 'https://c.example': {} } }));
  assert.deepEqual(listStoredHubOrigins(env), []);
  // A keychain (or external-command) backend cannot enumerate → null, a signal
  // distinct from [] (file backend, nothing stored) that callers turn into a
  // "pass --hub" message.
  const { keychain } = fakeKeychain();
  assert.equal(listStoredHubOrigins({ HOME: home }, keychain), null);
});

// ---- workflow list response guard -----------------------------------------

test('parseWorkflowList: builds a name -> summary map, keeps optional version', () => {
  const map = parseWorkflowList({
    text: '',
    workflows: [
      { name: 'a', hash: 'ha', version: 3, steps: [] },
      { name: 'b', hash: 'hb', steps: [] },
    ],
  });
  assert.deepEqual(map.get('a'), { name: 'a', hash: 'ha', version: 3 });
  assert.deepEqual(map.get('b'), { name: 'b', hash: 'hb' });
  assert.equal(map.size, 2);
});

test('parseWorkflowList: throws on a missing/malformed workflows array or entry', () => {
  assert.throws(() => parseWorkflowList({}), /expected a `workflows` array/);
  assert.throws(() => parseWorkflowList({ workflows: ['nope'] }), /workflows\[0\] is not an object/);
  assert.throws(() => parseWorkflowList({ workflows: [{}] }), /workflows\[0\] missing string name/);
});

// ---- hashDefForHub — server-canonical content hash for the CLI push diff ----

function mktempDefsDir(): string {
  return mkdtempSync(join(tmpdir(), 'owenloop-defs-hub-'));
}

const CONTENT_YAML = 'name: portable\ninputs:\n  - name: x\nsteps:\n  - name: a\n    consumes: [x]\n    produces: [y]\n';

test('hashDefForHub: identical yaml hashes the same regardless of checkout directory, unlike hashDef', () => {
  const dirA = mktempDefsDir();
  const dirB = mktempDefsDir();
  try {
    const fileA = join(dirA, 'portable.yaml');
    const fileB = join(dirB, 'portable.yaml');
    writeFileSync(fileA, CONTENT_YAML);
    writeFileSync(fileB, CONTENT_YAML);
    const a = loadDefsRaw(dirA).get('portable')!;
    const b = loadDefsRaw(dirB).get('portable')!;
    assert.notEqual(a.dir, b.dir, 'sanity: the two defs really do live at different absolute paths');
    assert.notEqual(hashDef(a), hashDef(b), 'hashDef stays checkout-specific (includes def.dir)');

    // hashDefForHub must match the hub's own canonicalization exactly:
    // parseDef(YAML.parse(yaml)) with no baseDir — hub-canonical, not a stand-in.
    assert.equal(
      hashDefForHub(CONTENT_YAML),
      hashDef(parseDef(parseYamlText(CONTENT_YAML))),
      'hashDefForHub must reproduce parseDef(YAML.parse(yaml)) with no baseDir, exactly as the hub computes it',
    );

    // And it must be baseDir-independent in practice: loading the same YAML
    // text from two different checkout directories yields the same hub hash,
    // even though hashDef of the loaded defs differs (per the assertion above).
    assert.equal(
      hashDefForHub(readFileSync(fileA, 'utf8')),
      hashDefForHub(readFileSync(fileB, 'utf8')),
      'hashDefForHub is a pure function of the yaml text — portable across checkouts',
    );
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('hashDefForHub: changes when the def body changes', () => {
  const a = hashDefForHub(CONTENT_YAML);
  const b = hashDefForHub(
    'name: portable\ninputs:\n  - name: x\nsteps:\n  - name: a\n    consumes: [x]\n    produces: [z]\n',
  );
  assert.notEqual(a, b);
});

test('hashDefForHub: throws a DefError naming bodyFile for a def that uses it (no baseDir to resolve against)', () => {
  const yaml = 'name: needs-file\nsteps:\n  - name: a\n    bodyFile: prompt.md\n    produces: [y]\n';
  assert.throws(() => hashDefForHub(yaml), (e: unknown) => e instanceof DefError && /bodyFile/.test((e as Error).message));
});
