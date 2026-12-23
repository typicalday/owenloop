import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { HostPolicyError } from '../src/host/policy.ts';
import {
  buildHostServiceSpec,
  installHostService,
  renderLaunchdPlist,
  renderSystemdUnit,
  sanitizeServiceAccount,
  uninstallHostService,
  type HostServiceCommandInvocation,
  type HostServiceCommandResult,
} from '../src/host/service.ts';
import { strippedOwenloopEnv } from './helpers/ambient-env.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = join(REPO_ROOT, 'bin', 'owenloop.mjs');
const DIGEST_A = 'a'.repeat(64);

function writeValidPolicy(dir: string): string {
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
  return policyPath;
}

test('sanitizeServiceAccount: deterministic, safe, collision-resistant, and bounded', () => {
  assert.equal(sanitizeServiceAccount('default'), 'default');
  assert.equal(sanitizeServiceAccount('work-mac.1'), 'work-mac.1');

  const traversal = sanitizeServiceAccount('../evil/../../acct');
  assert.match(traversal, /^[A-Za-z0-9][A-Za-z0-9.-]*$/);
  assert.equal(traversal.includes('..'), false);
  assert.equal(traversal.includes('/'), false);

  const spaced = sanitizeServiceAccount('my host account');
  assert.match(spaced, /^[A-Za-z0-9][A-Za-z0-9.-]*$/);
  assert.equal(spaced, sanitizeServiceAccount('my host account'));

  // Collision resistance between distinct raw accounts that normalize similarly.
  const aUnderscoreB = sanitizeServiceAccount('a_b');
  const aDashB = sanitizeServiceAccount('a-b');
  const aSlashB = sanitizeServiceAccount('a/b');
  assert.notEqual(aUnderscoreB, aDashB);
  assert.notEqual(aUnderscoreB, aSlashB);
  assert.notEqual(aDashB, aSlashB);

  // Length cap on oversized accounts.
  const longAcct = sanitizeServiceAccount('x'.repeat(120));
  assert.ok(longAcct.length <= 55);
  assert.match(longAcct, /^[A-Za-z0-9][A-Za-z0-9.-]*$/);

  assert.throws(() => sanitizeServiceAccount('   '), /non-empty/);
});

test('renderLaunchdPlist and renderSystemdUnit: deterministic, escaped, and strictly zero-secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ol-hs-render-'));
  try {
    const homeDir = join(dir, 'home');
    const policyPath = writeValidPolicy(dir);
    const fakeNode = join(dir, 'bin', 'node');
    const fakeCli = join(dir, 'bin', 'owenloop.mjs');
    const secretEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: '/usr/local/bin:/usr/bin:/bin',
      TMPDIR: dir,
      GH_TOKEN: 'ghp_SUPERSECRETTOKEN1234567890',
      GITHUB_TOKEN: 'github_pat_ANOTHERSECRET9876543210',
      OWENLOOP_TOKEN: 'ow_live_SECRET_BEARER_TOKEN',
      CUSTOM_SECRET: 'must-not-leak',
    };

    // macOS LaunchAgent with --github-auth gh
    const macSpec = buildHostServiceSpec({
      platform: 'darwin',
      account: 'work-mac.1',
      policyPath,
      origin: 'https://hub.example.test',
      githubAuth: 'gh',
      env: secretEnv,
      execPath: fakeNode,
      cliEntrypoint: fakeCli,
    });
    assert.equal(macSpec.label, 'com.owenloop.host.work-mac.1');
    assert.equal(
      macSpec.unitPath,
      join(homeDir, 'Library', 'LaunchAgents', 'com.owenloop.host.work-mac.1.plist'),
    );
    assert.deepEqual(Object.keys(macSpec.environment).sort(), ['HOME', 'PATH', 'SHELL', 'TMPDIR']);
    assert.equal(macSpec.environment['SHELL'], '/bin/zsh');
    assert.ok(macSpec.programArguments.includes('--github-auth'));
    assert.ok(macSpec.programArguments.includes('gh'));

    // Even if a caller manually injects secrets into spec.environment, the renderer drops them.
    const taintedMacSpec = {
      ...macSpec,
      environment: {
        ...macSpec.environment,
        GH_TOKEN: 'ghp_MANUALINJECTION',
        OWENLOOP_TOKEN: 'ow_MANUALINJECTION',
      },
    };
    const plist = renderLaunchdPlist(taintedMacSpec);
    assert.match(plist, /<key>Label<\/key>\s*<string>com\.owenloop\.host\.work-mac\.1<\/string>/);
    assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(plist, /<key>ProcessType<\/key>\s*<string>Standard<\/string>/);
    assert.equal(plist.includes('<string>Background</string>'), false);
    assert.match(plist, /<key>StandardOutPath<\/key>/);
    assert.match(plist, /<key>StandardErrorPath<\/key>/);
    assert.match(plist, /<key>SHELL<\/key>\s*<string>\/bin\/zsh<\/string>/);
    assert.ok(plist.includes(`<string>${fakeNode}</string>`));
    assert.ok(plist.includes(`<string>${fakeCli}</string>`));
    assert.ok(plist.includes('<string>--github-auth</string>'));
    assert.ok(plist.includes('<string>gh</string>'));
    assert.equal(plist.includes('GH_TOKEN'), false);
    assert.equal(plist.includes('GITHUB_TOKEN'), false);
    assert.equal(plist.includes('OWENLOOP_TOKEN'), false);
    assert.equal(plist.includes('ghp_'), false);
    assert.equal(plist.includes('github_pat_'), false);
    assert.equal(plist.includes('ow_live_'), false);
    assert.equal(plist.includes('CUSTOM_SECRET'), false);

    // XML escaping check
    const escapedSpec = buildHostServiceSpec({
      platform: 'darwin',
      account: 'a&b<c>',
      policyPath,
      origin: 'https://hub.example.test/?a=1&b=2',
      env: secretEnv,
      execPath: fakeNode,
      cliEntrypoint: fakeCli,
    });
    const escapedPlist = renderLaunchdPlist(escapedSpec);
    assert.ok(escapedPlist.includes('a&amp;b&lt;c&gt;'));
    assert.ok(escapedPlist.includes('https://hub.example.test/?a=1&amp;b=2'));
    assert.equal(escapedPlist.includes('--github-auth'), false);

    // Linux systemd user unit
    const linuxSpec = buildHostServiceSpec({
      platform: 'linux',
      account: 'prod-box',
      policyPath,
      origin: 'https://hub.example.test',
      githubAuth: 'none',
      env: {
        ...secretEnv,
        PATH: '/opt/bin:/usr/bin',
        TMPDIR: join(dir, 'tmp%dir'),
      },
      execPath: fakeNode,
      cliEntrypoint: fakeCli,
    });
    assert.equal(linuxSpec.label, 'owenloop-host-prod-box.service');
    assert.equal(
      linuxSpec.unitPath,
      join(homeDir, '.config', 'systemd', 'user', 'owenloop-host-prod-box.service'),
    );
    const unit = renderSystemdUnit({
      ...linuxSpec,
      environment: {
        ...linuxSpec.environment,
        GH_TOKEN: 'ghp_LEAK',
        OWENLOOP_TOKEN: 'ow_LEAK',
      },
    });
    assert.ok(unit.includes('[Unit]'));
    assert.ok(unit.includes('[Service]'));
    assert.ok(unit.includes('Restart=always'));
    assert.ok(unit.includes('RestartSec=5'));
    assert.ok(unit.includes('ExecStart='));
    assert.ok(unit.includes('Environment="PATH=/opt/bin:/usr/bin"'));
    assert.ok(unit.includes('tmp%%dir'));
    assert.ok(unit.includes('[Install]'));
    assert.ok(unit.includes('WantedBy=default.target'));
    assert.ok(unit.includes('"--github-auth" "none"'));
    assert.equal(unit.includes('GH_TOKEN'), false);
    assert.equal(unit.includes('GITHUB_TOKEN'), false);
    assert.equal(unit.includes('OWENLOOP_TOKEN'), false);
    assert.equal(unit.includes('ghp_'), false);
    assert.equal(unit.includes('ow_LEAK'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installHostService fails closed on invalid, missing, 0644, or symlink host-policy.json before any side effect', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ol-hs-fail-'));
  try {
    const homeDir = join(dir, 'home');
    const env: NodeJS.ProcessEnv = { HOME: homeDir, PATH: '/usr/bin:/bin', OWENLOOP_CONFIG_DIR: dir };
    const invoked: HostServiceCommandInvocation[] = [];
    const runCommand = (cmd: string, args: string[]): HostServiceCommandResult => {
      invoked.push({ cmd, args });
      return { status: 0, stdout: '', stderr: '' };
    };

    // 1. Missing policy file
    const missingPath = join(dir, 'missing-policy.json');
    for (const dryRun of [false, true]) {
      assert.throws(
        () =>
          installHostService(
            { account: 'default', policyPath: missingPath, origin: 'https://hub.example.test', dryRun },
            { platform: 'darwin', env, getuid: () => 501, runCommand },
          ),
        HostPolicyError,
      );
    }

    // 2. Permissive mode 0644 policy file
    const permissivePath = writeValidPolicy(dir);
    chmodSync(permissivePath, 0o644);
    assert.throws(
      () =>
        installHostService(
          { account: 'default', policyPath: permissivePath, origin: 'https://hub.example.test', dryRun: false },
          { platform: 'linux', env, runCommand },
        ),
      HostPolicyError,
    );

    // 3. Symlink policy file
    chmodSync(permissivePath, 0o600);
    const linkPath = join(dir, 'link-policy.json');
    symlinkSync(permissivePath, linkPath);
    assert.throws(
      () =>
        installHostService(
          { account: 'default', policyPath: linkPath, origin: 'https://hub.example.test', dryRun: false },
          { platform: 'darwin', env, getuid: () => 501, runCommand },
        ),
      HostPolicyError,
    );

    // 4. Invalid policy content (remoteControl: false)
    const disabledPath = join(dir, 'disabled-policy.json');
    writeFileSync(
      disabledPath,
      JSON.stringify({ remoteControl: false, defPolicy: 'enforce', allowedWorkdirRoots: [dir], allowedCrews: ['a'] }),
      { mode: 0o600 },
    );
    assert.throws(
      () =>
        installHostService(
          { account: 'default', policyPath: disabledPath, origin: 'https://hub.example.test', dryRun: true },
          { platform: 'darwin', env, getuid: () => 501, runCommand },
        ),
      HostPolicyError,
    );

    assert.equal(invoked.length, 0);
    assert.equal(existsSync(join(homeDir, 'Library', 'LaunchAgents')), false);
    assert.equal(existsSync(join(homeDir, '.config', 'systemd')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installHostService and uninstallHostService: dry-run, darwin LaunchAgent, linux systemd, and idempotent uninstall', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ol-hs-io-'));
  try {
    const policyPath = writeValidPolicy(dir);

    // --dry-run produces zero disk writes and zero command invocations
    const dryHome = join(dir, 'dry-home');
    const dryCommands: HostServiceCommandInvocation[] = [];
    const dryRes = installHostService(
      { account: 'default', policyPath, origin: 'https://hub.example.test', githubAuth: 'gh', dryRun: true },
      {
        platform: 'darwin',
        env: { HOME: dryHome, PATH: '/usr/bin:/bin', GH_TOKEN: 'ghp_NEVER_WRITE' },
        getuid: () => 501,
        runCommand: (cmd, args) => {
          dryCommands.push({ cmd, args });
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryCommands.length, 0);
    assert.equal(existsSync(dryRes.spec.unitPath), false);
    assert.equal(existsSync(dryRes.spec.logDir), false);
    assert.equal(dryRes.content.includes('ghp_NEVER_WRITE'), false);

    // Real macOS install + idempotent uninstall
    const macHome = join(dir, 'mac-home');
    const macCommands: HostServiceCommandInvocation[] = [];
    const macInstall = installHostService(
      { account: 'work', policyPath, origin: 'https://hub.example.test', dryRun: false },
      {
        platform: 'darwin',
        env: { HOME: macHome, PATH: '/usr/bin:/bin', GH_TOKEN: 'ghp_NO_LEAK', OWENLOOP_TOKEN: 'ow_NO_LEAK' },
        getuid: () => 502,
        runCommand: (cmd, args) => {
          macCommands.push({ cmd, args });
          // Simulate bootout returning non-zero when not previously loaded
          if (args[0] === 'bootout') return { status: 3, stdout: '', stderr: 'No such process' };
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(existsSync(macInstall.spec.unitPath), true);
    assert.equal(statSync(macInstall.spec.unitPath).mode & 0o777, 0o644);
    assert.equal(statSync(macInstall.spec.logDir).mode & 0o777, 0o700);
    const writtenPlist = readFileSync(macInstall.spec.unitPath, 'utf8');
    assert.equal(writtenPlist.includes('ghp_NO_LEAK'), false);
    assert.equal(writtenPlist.includes('ow_NO_LEAK'), false);
    assert.deepEqual(macCommands, [
      { cmd: 'launchctl', args: ['bootout', 'gui/502/com.owenloop.host.work'] },
      { cmd: 'launchctl', args: ['bootstrap', 'gui/502', macInstall.spec.unitPath] },
    ]);

    const macUninstallCommands: HostServiceCommandInvocation[] = [];
    const macUninstall1 = uninstallHostService(
      { account: 'work' },
      {
        platform: 'darwin',
        env: { HOME: macHome },
        getuid: () => 502,
        runCommand: (cmd, args) => {
          macUninstallCommands.push({ cmd, args });
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(macUninstall1.removed, true);
    assert.equal(existsSync(macInstall.spec.unitPath), false);
    assert.deepEqual(macUninstallCommands, [
      { cmd: 'launchctl', args: ['bootout', 'gui/502/com.owenloop.host.work'] },
    ]);

    // Second uninstall is idempotent when already unloaded/absent
    const macUninstall2 = uninstallHostService(
      { account: 'work' },
      {
        platform: 'darwin',
        env: { HOME: macHome },
        getuid: () => 502,
        runCommand: () => ({ status: 3, stdout: '', stderr: 'not loaded' }),
      },
    );
    assert.equal(macUninstall2.removed, false);

    // Real Linux install + idempotent uninstall
    const linuxHome = join(dir, 'linux-home');
    const linuxCommands: HostServiceCommandInvocation[] = [];
    const linuxInstall = installHostService(
      { account: 'server', policyPath, origin: 'https://hub.example.test', githubAuth: 'env' },
      {
        platform: 'linux',
        env: { HOME: linuxHome, PATH: '/usr/bin:/bin', GH_TOKEN: 'ghp_LINUX_NO_LEAK' },
        runCommand: (cmd, args) => {
          linuxCommands.push({ cmd, args });
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(existsSync(linuxInstall.spec.unitPath), true);
    assert.equal(statSync(linuxInstall.spec.unitPath).mode & 0o777, 0o644);
    assert.equal(readFileSync(linuxInstall.spec.unitPath, 'utf8').includes('ghp_LINUX_NO_LEAK'), false);
    assert.deepEqual(linuxCommands, [
      { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
      { cmd: 'systemctl', args: ['--user', 'enable', '--now', 'owenloop-host-server.service'] },
    ]);

    const linuxUninstallCommands: HostServiceCommandInvocation[] = [];
    const linuxUninstall1 = uninstallHostService(
      { account: 'server' },
      {
        platform: 'linux',
        env: { HOME: linuxHome },
        runCommand: (cmd, args) => {
          linuxUninstallCommands.push({ cmd, args });
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(linuxUninstall1.removed, true);
    assert.equal(existsSync(linuxInstall.spec.unitPath), false);
    assert.deepEqual(linuxUninstallCommands, [
      { cmd: 'systemctl', args: ['--user', 'disable', '--now', 'owenloop-host-server.service'] },
      { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
    ]);

    const linuxUninstall2 = uninstallHostService(
      { account: 'server' },
      {
        platform: 'linux',
        env: { HOME: linuxHome },
        runCommand: () => ({ status: 1, stdout: '', stderr: 'not found' }),
      },
    );
    assert.equal(linuxUninstall2.removed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI round-trip: bin/owenloop.mjs host install --dry-run and invalid --github-auth exit 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ol-hs-cli-'));
  try {
    const homeDir = join(dir, 'home');
    mkdirSync(homeDir, { recursive: true });
    const policyPath = writeValidPolicy(dir);
    const childEnv = {
      ...process.env,
      ...strippedOwenloopEnv(),
      HOME: homeDir,
      OWENLOOP_CONFIG_DIR: dir,
      OWENLOOP_NO_KEYCHAIN: '1',
      GH_TOKEN: 'ghp_SHOULD_NOT_APPEAR_IN_DRY_RUN',
      OWENLOOP_TOKEN: 'ow_SHOULD_NOT_APPEAR_IN_DRY_RUN',
    };

    const dryRes = spawnSync(
      process.execPath,
      [
        BIN,
        'host',
        'install',
        '--as',
        'default',
        '--policy',
        policyPath,
        '--origin',
        'https://hub.example.test',
        '--github-auth',
        'gh',
        '--dry-run',
      ],
      { encoding: 'utf8', env: childEnv },
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.match(dryRes.stdout, /^# Target: /);
    assert.ok(dryRes.stdout.includes('--github-auth'));
    assert.equal(dryRes.stdout.includes('ghp_SHOULD_NOT_APPEAR_IN_DRY_RUN'), false);
    assert.equal(dryRes.stdout.includes('ow_SHOULD_NOT_APPEAR_IN_DRY_RUN'), false);
    // Dry run wrote nothing to disk
    const targetLine = dryRes.stdout.split('\n')[0]!.replace(/^# Target:\s*/, '').trim();
    assert.equal(existsSync(targetLine), false);
    assert.equal(existsSync(dirname(targetLine)), false);

    // Invalid --github-auth fails closed with exit 2
    const badRes = spawnSync(
      process.execPath,
      [
        BIN,
        'host',
        'install',
        '--policy',
        policyPath,
        '--origin',
        'https://hub.example.test',
        '--github-auth',
        'bogus',
        '--dry-run',
      ],
      { encoding: 'utf8', env: childEnv },
    );
    assert.equal(badRes.status, 2);
    assert.match(badRes.stderr, /invalid --github-auth/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host service SHELL allowlist normalizes darwin non-system shells to /bin/zsh, preserves safe shells, and rejects control chars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ol-hs-shell-'));
  try {
    const homeDir = join(dir, 'home');
    const policyPath = writeValidPolicy(dir);
    const fakeNode = join(dir, 'bin', 'node');
    const fakeCli = join(dir, 'bin', 'owenloop.mjs');
    const base = {
      account: 'default',
      policyPath,
      origin: 'https://hub.example.test',
      execPath: fakeNode,
      cliEntrypoint: fakeCli,
    };

    // macOS: Nix / Homebrew / unset SHELL all normalize to /bin/zsh.
    for (const rawShell of [undefined, '/run/current-system/sw/bin/zsh', '/opt/homebrew/bin/zsh', 'relative/zsh']) {
      const env: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: '/usr/bin:/bin',
        GH_TOKEN: 'ghp_SECRET_NEVER_LEAK',
        ...(rawShell !== undefined ? { SHELL: rawShell } : {}),
      };
      const spec = buildHostServiceSpec({ ...base, platform: 'darwin', env });
      assert.equal(spec.environment['SHELL'], '/bin/zsh', `expected /bin/zsh for darwin SHELL=${String(rawShell)}`);
      const plist = renderLaunchdPlist(spec);
      assert.match(plist, /<key>SHELL<\/key>\s*<string>\/bin\/zsh<\/string>/);
      assert.equal(plist.includes('ghp_SECRET_NEVER_LEAK'), false);
    }

    // macOS: safe Apple system shells (/bin/bash, /bin/sh, /bin/zsh) are preserved.
    for (const safeShell of ['/bin/bash', '/bin/sh', '/bin/zsh']) {
      const spec = buildHostServiceSpec({
        ...base,
        platform: 'darwin',
        env: { HOME: homeDir, PATH: '/usr/bin:/bin', SHELL: safeShell },
      });
      assert.equal(spec.environment['SHELL'], safeShell);
      const plist = renderLaunchdPlist(spec);
      assert.ok(plist.includes(`<string>${safeShell}</string>`));
    }

    // Control characters in SHELL fail closed on both darwin and linux.
    for (const platform of ['darwin', 'linux'] as const) {
      assert.throws(
        () =>
          buildHostServiceSpec({
            ...base,
            platform,
            env: { HOME: homeDir, PATH: '/usr/bin:/bin', SHELL: '/bin/zsh\nEVIL=1' },
          }),
        /SHELL must not contain newline or NUL/,
      );
    }

    // Linux: explicit absolute SHELL is preserved; unset or relative SHELL is omitted.
    const linuxWithShell = buildHostServiceSpec({
      ...base,
      platform: 'linux',
      env: { HOME: homeDir, PATH: '/usr/bin:/bin', SHELL: '/bin/bash', OWENLOOP_TOKEN: 'ow_SECRET' },
    });
    assert.equal(linuxWithShell.environment['SHELL'], '/bin/bash');
    const linuxUnit = renderSystemdUnit(linuxWithShell);
    assert.ok(linuxUnit.includes('Environment="SHELL=/bin/bash"'));
    assert.equal(linuxUnit.includes('ow_SECRET'), false);

    const linuxWithoutShell = buildHostServiceSpec({
      ...base,
      platform: 'linux',
      env: { HOME: homeDir, PATH: '/usr/bin:/bin', SHELL: 'relative/sh' },
    });
    assert.equal(linuxWithoutShell.environment['SHELL'], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
