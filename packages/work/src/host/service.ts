/**
 * Background daemon installer for the Standing Host Supervisor
 * (`owenloop host install` / `owenloop host uninstall`).
 *
 * Security invariants:
 *  - `installHostService()` validates `host-policy.json` FAIL-CLOSED via
 *    `loadHostPolicy()` BEFORE creating directories, writing files, or
 *    invoking `launchctl`/`systemctl` (including under `--dry-run`).
 *  - Account labels are strictly sanitized to `[A-Za-z0-9.-]+` with no
 *    path traversal or collisions.
 *  - Environment blocks use an explicit non-secret allowlist (`HOME`,
 *    `PATH`, validated `SHELL`, optional `TMPDIR`) and NEVER persist `GH_TOKEN`,
 *    `GITHUB_TOKEN`, `OWENLOOP_TOKEN`, or any credentials to disk.
 *  - Pure renderers (`renderLaunchdPlist`, `renderSystemdUnit`) and
 *    injectable runner deps allow deterministic unit testing on any OS.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { resolveOwenloopBin } from '../owenloop-bin.ts';
import { loadHostPolicy } from './policy.ts';

export type HostGithubAuthMode = 'gh' | 'env' | 'none';

export function isHostGithubAuthMode(value: string): value is HostGithubAuthMode {
  return value === 'gh' || value === 'env' || value === 'none';
}

export type HostServicePlatform = 'darwin' | 'linux';

export interface HostServiceSpec {
  platform: HostServicePlatform;
  account: string;
  sanitizedAccount: string;
  label: string;
  unitPath: string;
  logDir: string;
  stdoutLogPath: string;
  stderrLogPath: string;
  programArguments: string[];
  environment: Record<string, string>;
}

export interface HostServiceCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type HostServiceCommandRunner = (cmd: string, args: string[]) => HostServiceCommandResult;

export interface HostServiceCommandInvocation {
  cmd: string;
  args: string[];
}

export interface HostServiceDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  cliEntrypoint?: string;
  getuid?: () => number;
  runCommand?: HostServiceCommandRunner;
}

export interface BuildHostServiceSpecOptions {
  platform: HostServicePlatform;
  account: string;
  policyPath: string;
  origin: string;
  githubAuth?: HostGithubAuthMode;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  cliEntrypoint?: string;
}

export interface InstallHostServiceOptions {
  account: string;
  policyPath: string;
  origin: string;
  githubAuth?: HostGithubAuthMode;
  dryRun?: boolean;
}

export interface InstallHostServiceResult {
  ok: true;
  dryRun: boolean;
  spec: HostServiceSpec;
  content: string;
  commands: HostServiceCommandInvocation[];
}

export interface UninstallHostServiceOptions {
  account: string;
  dryRun?: boolean;
}

export interface UninstallHostServiceResult {
  ok: true;
  dryRun: boolean;
  platform: HostServicePlatform;
  account: string;
  sanitizedAccount: string;
  label: string;
  unitPath: string;
  removed: boolean;
  commands: HostServiceCommandInvocation[];
}

const SAFE_ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const ALLOWED_SERVICE_ENV_KEYS = ['HOME', 'PATH', 'SHELL', 'TMPDIR'] as const;
const ALLOWED_SERVICE_ENV_SET: ReadonlySet<string> = new Set(ALLOWED_SERVICE_ENV_KEYS);
const SAFE_DARWIN_SHELLS = new Set(['/bin/zsh', '/bin/bash', '/bin/sh']);
const DEFAULT_DARWIN_SHELL = '/bin/zsh';
const CONTROL_CHAR_RE = /[\r\n\0]/;

function assertSupportedPlatform(platform: NodeJS.Platform): HostServicePlatform {
  if (platform === 'darwin' || platform === 'linux') return platform;
  throw new Error(
    `owenloop host install/uninstall is only supported on macOS (darwin) and Linux (linux); got '${platform}'`,
  );
}

function assertNoControlChars(value: string, label: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${label} must not contain newline or NUL characters`);
  }
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  const fromEnv = env['HOME']?.trim();
  const home = fromEnv !== undefined && fromEnv !== '' ? fromEnv : homedir();
  if (home.trim() === '') {
    throw new Error('cannot determine home directory for service installation');
  }
  return resolve(home);
}

/**
 * Derive a deterministic, filesystem- and service-manager-safe account label
 * strictly matching `[A-Za-z0-9.-]+` with no `..` traversal or collisions.
 */
export function sanitizeServiceAccount(account: string): string {
  const trimmed = account.trim();
  if (trimmed === '') {
    throw new Error('account name must be non-empty');
  }
  assertNoControlChars(trimmed, 'account');
  if (SAFE_ACCOUNT_RE.test(trimmed) && !trimmed.includes('..') && trimmed.length <= 64) {
    return trimmed;
  }
  const hash6 = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 6);
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9.-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48)
    .replace(/[-.]+$/g, '');
  const prefix = cleaned.length > 0 ? cleaned : 'acct';
  return `${prefix}-${hash6}`;
}

function deriveServicePaths(
  platform: HostServicePlatform,
  account: string,
  env: NodeJS.ProcessEnv,
): {
  account: string;
  sanitizedAccount: string;
  label: string;
  unitPath: string;
  logDir: string;
  stdoutLogPath: string;
  stderrLogPath: string;
  home: string;
} {
  const trimmedAccount = account.trim();
  const sanitizedAccount = sanitizeServiceAccount(trimmedAccount);
  const home = resolveHomeDir(env);
  const xdgState = env['XDG_STATE_HOME']?.trim();
  const stateRoot = xdgState !== undefined && xdgState !== '' ? resolve(xdgState) : join(home, '.local', 'state');
  const logDir = join(stateRoot, 'owenloop');
  const stdoutLogPath = join(logDir, `host-${sanitizedAccount}.out.log`);
  const stderrLogPath = join(logDir, `host-${sanitizedAccount}.err.log`);

  if (platform === 'darwin') {
    const label = `com.owenloop.host.${sanitizedAccount}`;
    const unitPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    return {
      account: trimmedAccount,
      sanitizedAccount,
      label,
      unitPath,
      logDir,
      stdoutLogPath,
      stderrLogPath,
      home,
    };
  }

  const label = `owenloop-host-${sanitizedAccount}.service`;
  const xdgConfig = env['XDG_CONFIG_HOME']?.trim();
  const configRoot = xdgConfig !== undefined && xdgConfig !== '' ? resolve(xdgConfig) : join(home, '.config');
  const unitPath = join(configRoot, 'systemd', 'user', label);
  return {
    account: trimmedAccount,
    sanitizedAccount,
    label,
    unitPath,
    logDir,
    stdoutLogPath,
    stderrLogPath,
    home,
  };
}

function resolveAllowedServiceShell(
  platform: HostServicePlatform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const rawShell = env['SHELL'];
  if (rawShell !== undefined && rawShell.trim() !== '') {
    assertNoControlChars(rawShell, 'SHELL');
  }
  const trimmed = rawShell?.trim();
  if (platform === 'darwin') {
    return trimmed !== undefined && SAFE_DARWIN_SHELLS.has(trimmed)
      ? trimmed
      : DEFAULT_DARWIN_SHELL;
  }
  if (trimmed !== undefined && trimmed !== '' && isAbsolute(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function buildAllowedServiceEnv(
  platform: HostServicePlatform,
  env: NodeJS.ProcessEnv,
  home: string,
): Record<string, string> {
  const out: Record<string, string> = { HOME: home };
  const pathVal = env['PATH'];
  if (pathVal !== undefined && pathVal.trim() !== '') {
    assertNoControlChars(pathVal, 'PATH');
    out['PATH'] = pathVal;
  }
  const shellVal = resolveAllowedServiceShell(platform, env);
  if (shellVal !== undefined) {
    out['SHELL'] = shellVal;
  }
  const tmpdirVal = env['TMPDIR'];
  if (tmpdirVal !== undefined && tmpdirVal.trim() !== '') {
    assertNoControlChars(tmpdirVal, 'TMPDIR');
    out['TMPDIR'] = tmpdirVal;
  }
  return out;
}

export function buildHostServiceSpec(options: BuildHostServiceSpecOptions): HostServiceSpec {
  const env = options.env ?? process.env;
  const origin = options.origin.trim();
  if (origin === '') {
    throw new Error('origin must be non-empty');
  }
  assertNoControlChars(origin, 'origin');
  if (options.policyPath.trim() === '' || !isAbsolute(options.policyPath)) {
    throw new Error(`policy path must be absolute: '${options.policyPath}'`);
  }
  assertNoControlChars(options.policyPath, 'policyPath');
  if (options.githubAuth !== undefined && !isHostGithubAuthMode(options.githubAuth)) {
    throw new Error(`invalid --github-auth mode '${String(options.githubAuth)}': expected gh, env, or none`);
  }

  const execPath = resolve(options.execPath ?? process.execPath);
  const cliEntrypoint = resolve(options.cliEntrypoint ?? resolveOwenloopBin());
  assertNoControlChars(execPath, 'execPath');
  assertNoControlChars(cliEntrypoint, 'cliEntrypoint');

  const derived = deriveServicePaths(options.platform, options.account, env);
  const programArguments: string[] = [
    execPath,
    cliEntrypoint,
    'host',
    'start',
    '--as',
    derived.account,
    '--policy',
    resolve(options.policyPath),
    '--origin',
    origin,
  ];
  if (options.githubAuth !== undefined) {
    programArguments.push('--github-auth', options.githubAuth);
  }

  return {
    platform: options.platform,
    account: derived.account,
    sanitizedAccount: derived.sanitizedAccount,
    label: derived.label,
    unitPath: derived.unitPath,
    logDir: derived.logDir,
    stdoutLogPath: derived.stdoutLogPath,
    stderrLogPath: derived.stderrLogPath,
    programArguments,
    environment: buildAllowedServiceEnv(options.platform, env, derived.home),
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function escapeSystemdQuoted(value: string): string {
  assertNoControlChars(value, 'systemd unit value');
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%');
}

function filteredEnvironmentEntries(environment: Record<string, string>): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const key of ALLOWED_SERVICE_ENV_KEYS) {
    if (!ALLOWED_SERVICE_ENV_SET.has(key)) continue;
    const value = environment[key];
    if (value !== undefined && value.trim() !== '') {
      assertNoControlChars(value, `environment.${key}`);
      entries.push([key, value]);
    }
  }
  return entries;
}

/**
 * Render a macOS user LaunchAgent XML plist for the standing host supervisor.
 * Pure function — never touches disk or launchd and never emits secret env vars.
 */
export function renderLaunchdPlist(spec: HostServiceSpec): string {
  const argsXml = spec.programArguments
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join('\n');
  const envEntries = filteredEnvironmentEntries(spec.environment);
  const envXml = envEntries
    .map(
      ([key, value]) =>
        `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`,
    )
    .join('\n');

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(spec.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...(envXml.length > 0 ? [envXml] : []),
    '  </dict>',
    '  <key>LimitLoadToSessionType</key>',
    '  <string>Aqua</string>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(spec.stdoutLogPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(spec.stderrLogPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ];
  return lines.join('\n');
}

/**
 * Render a Linux systemd user service unit for the standing host supervisor.
 * Pure function — never touches disk or systemd and never emits secret env vars.
 */
export function renderSystemdUnit(spec: HostServiceSpec): string {
  assertNoControlChars(spec.account, 'account');
  const execStart = spec.programArguments
    .map((arg) => `"${escapeSystemdQuoted(arg)}"`)
    .join(' ');
  const envLines = filteredEnvironmentEntries(spec.environment).map(
    ([key, value]) => `Environment="${key}=${escapeSystemdQuoted(value)}"`,
  );

  const lines: string[] = [
    '[Unit]',
    `Description=Owenloop Standing Host Supervisor (${spec.account})`,
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
    'Restart=always',
    'RestartSec=5',
    ...envLines,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return lines.join('\n');
}

function defaultRunCommand(cmd: string, args: string[]): HostServiceCommandResult {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    shell: false,
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    ...(res.error !== undefined ? { error: res.error } : {}),
  };
}

function writeFileAtomic(targetPath: string, content: string, mode: number): void {
  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.owenloop-svc.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure during rollback
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore unlink failure during rollback
    }
    throw error;
  }
}

function resolveNumericUid(deps: HostServiceDeps): number {
  const uid = deps.getuid !== undefined ? deps.getuid() : process.getuid?.();
  if (uid === undefined || !Number.isInteger(uid) || uid < 0) {
    throw new Error('cannot determine numeric user id for launchctl');
  }
  return uid;
}

function formatCommandFailure(cmd: string, args: string[], res: HostServiceCommandResult): string {
  const detail = res.error?.message ?? (res.stderr.trim() || res.stdout.trim() || `exit code ${String(res.status)}`);
  return `${cmd} ${args.join(' ')} failed: ${detail}`;
}

/**
 * Validate `host-policy.json` fail-closed, render the platform service unit,
 * and (unless `dryRun`) atomically install and enable/bootstrap it.
 */
export function installHostService(
  options: InstallHostServiceOptions,
  deps: HostServiceDeps = {},
): InstallHostServiceResult {
  const platform = assertSupportedPlatform(deps.platform ?? process.platform);
  const env = deps.env ?? process.env;

  // FAIL CLOSED FIRST: validate host-policy.json before any filesystem or
  // service-manager side effect (including under --dry-run).
  loadHostPolicy(options.policyPath, env);

  const spec = buildHostServiceSpec({
    platform,
    account: options.account,
    policyPath: options.policyPath,
    origin: options.origin,
    ...(options.githubAuth !== undefined ? { githubAuth: options.githubAuth } : {}),
    env,
    ...(deps.execPath !== undefined ? { execPath: deps.execPath } : {}),
    ...(deps.cliEntrypoint !== undefined ? { cliEntrypoint: deps.cliEntrypoint } : {}),
  });
  const content = platform === 'darwin' ? renderLaunchdPlist(spec) : renderSystemdUnit(spec);

  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      spec,
      content,
      commands: [],
    };
  }

  const runCommand = deps.runCommand ?? defaultRunCommand;
  const commands: HostServiceCommandInvocation[] = [];

  if (platform === 'darwin') {
    mkdirSync(spec.logDir, { recursive: true, mode: 0o700 });
    chmodSync(spec.logDir, 0o700);
    mkdirSync(dirname(spec.unitPath), { recursive: true, mode: 0o755 });
    writeFileAtomic(spec.unitPath, content, 0o644);

    const uid = resolveNumericUid(deps);
    const bootoutArgs = ['bootout', `gui/${uid}/${spec.label}`];
    commands.push({ cmd: 'launchctl', args: bootoutArgs });
    // Ignore non-zero exit on bootout when the service is not yet loaded.
    runCommand('launchctl', bootoutArgs);

    const bootstrapArgs = ['bootstrap', `gui/${uid}`, spec.unitPath];
    commands.push({ cmd: 'launchctl', args: bootstrapArgs });
    const bootRes = runCommand('launchctl', bootstrapArgs);
    if (bootRes.error !== undefined || bootRes.status !== 0) {
      throw new Error(formatCommandFailure('launchctl', bootstrapArgs, bootRes));
    }
  } else {
    mkdirSync(dirname(spec.unitPath), { recursive: true, mode: 0o700 });
    writeFileAtomic(spec.unitPath, content, 0o644);

    const reloadArgs = ['--user', 'daemon-reload'];
    commands.push({ cmd: 'systemctl', args: reloadArgs });
    const reloadRes = runCommand('systemctl', reloadArgs);
    if (reloadRes.error !== undefined || reloadRes.status !== 0) {
      throw new Error(formatCommandFailure('systemctl', reloadArgs, reloadRes));
    }

    const enableArgs = ['--user', 'enable', '--now', spec.label];
    commands.push({ cmd: 'systemctl', args: enableArgs });
    const enableRes = runCommand('systemctl', enableArgs);
    if (enableRes.error !== undefined || enableRes.status !== 0) {
      throw new Error(formatCommandFailure('systemctl', enableArgs, enableRes));
    }
  }

  return {
    ok: true,
    dryRun: false,
    spec,
    content,
    commands,
  };
}

/**
 * Unload/stop and remove the installed host supervisor LaunchAgent or systemd
 * user service unit. Idempotent when already unloaded or absent.
 */
export function uninstallHostService(
  options: UninstallHostServiceOptions,
  deps: HostServiceDeps = {},
): UninstallHostServiceResult {
  const platform = assertSupportedPlatform(deps.platform ?? process.platform);
  const env = deps.env ?? process.env;
  const derived = deriveServicePaths(platform, options.account, env);

  const plannedCommands: HostServiceCommandInvocation[] =
    platform === 'darwin'
      ? [{ cmd: 'launchctl', args: ['bootout', `gui/${resolveNumericUid(deps)}/${derived.label}`] }]
      : [
          { cmd: 'systemctl', args: ['--user', 'disable', '--now', derived.label] },
          { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
        ];

  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      platform,
      account: derived.account,
      sanitizedAccount: derived.sanitizedAccount,
      label: derived.label,
      unitPath: derived.unitPath,
      removed: false,
      commands: plannedCommands,
    };
  }

  const runCommand = deps.runCommand ?? defaultRunCommand;
  const commands: HostServiceCommandInvocation[] = [];

  if (platform === 'darwin') {
    const bootout = plannedCommands[0]!;
    commands.push(bootout);
    // Ignore non-zero exit when the LaunchAgent is not currently loaded.
    runCommand(bootout.cmd, bootout.args);
  } else {
    const disable = plannedCommands[0]!;
    commands.push(disable);
    // Ignore non-zero exit when the systemd unit is absent or already stopped.
    runCommand(disable.cmd, disable.args);
  }

  let removed = false;
  try {
    unlinkSync(derived.unitPath);
    removed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  if (platform === 'linux') {
    const reload = plannedCommands[1]!;
    commands.push(reload);
    runCommand(reload.cmd, reload.args);
  }

  return {
    ok: true,
    dryRun: false,
    platform,
    account: derived.account,
    sanitizedAccount: derived.sanitizedAccount,
    label: derived.label,
    unitPath: derived.unitPath,
    removed,
    commands,
  };
}
