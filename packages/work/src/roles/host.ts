/**
 * Public `owenloop host init|start|status|install|uninstall|approve|revoke` command surface.
 *
 * Security-critical startup order for `owenloop host start`:
 *  1. Validate arguments & platform.
 *  2. Load and validate `host-policy.json` FAIL-CLOSED before resolving
 *     credentials, binding any socket, or making any Hub HTTP request.
 *  3. Acquire per-account singleton status socket (`host-<acct6>.sock`).
 *  4. Start the outbound-only host supervisor loop (`POST /api/host/envelope`,
 *     `GET /api/wake`, single-writer roster sync, `GET /api/host/desired_shifts`,
 *     child shift reconciliation, `POST /api/host/report_state`).
 */
import '../harnesses.ts';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';

import { packageVersion } from '../../../../src/package-version.ts';
import { resolveBearer } from '../credentials/resolve.ts';
import { registeredAdapters } from '../harness/registry.ts';
import {
  loadHostAuthorityBundle,
  sanitizePortableHostText,
  type HostAuthorityBundle,
} from '../host/authority.ts';
import { createHostLoop } from '../host/loop.ts';
import {
  approveDigest,
  defaultHostPolicyPath,
  hostEnvelopePolicy,
  initHostPolicy,
  revokeDigest,
} from '../host/policy.ts';
import {
  createDefaultReconcilerDeps,
  discoverObservedHostShifts,
  haltObservedHostShifts,
  reconcileDesiredShifts,
} from '../host/reconciler.ts';
import {
  discoverLiveHostSockets,
  HostClientError,
  hostSocketPath,
  requestHostStatus,
  startHostStatusServer,
  type HostStatusResponse,
} from '../host/server.ts';
import {
  installHostService,
  isHostGithubAuthMode,
  uninstallHostService,
  type HostGithubAuthMode,
} from '../host/service.ts';
import { createHubClient } from '../hub/client.ts';
import type { HostEnvelope } from '../hub/types.ts';
import { syncHubRosterCache, withHubRosterSyncTimeout } from '../settings/hub-roster-cache.ts';
import { loadSettings } from '../settings/settings.ts';
import { assertShiftDaemonPlatform, resolveStateDirOverride } from '../shift/runtime.ts';
import { resolveStateDir } from '../shift/state.ts';
import { installSignalHandlers } from './signals.ts';

const DIGEST_RE = /^[0-9a-f]{64}$/;

function usage(): void {
  process.stderr.write(
    'usage: owenloop host init [--policy <abs-path>]\n' +
      '       owenloop host start [--policy <abs-path>] [--as <account>] [--origin <url>] [--github-auth gh|env|none]\n' +
      '       owenloop host status [--as <account>]\n' +
      '       owenloop host install [--as <account>] [--policy <abs-path>] [--origin <url>] [--github-auth gh|env|none] [--dry-run]\n' +
      '       owenloop host uninstall [--as <account>] [--dry-run]\n' +
      '       owenloop host approve <defDigest> [--steps a,b|*] [--policy <abs-path>]\n' +
      '       owenloop host revoke <defDigest> [--policy <abs-path>]\n',
  );
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function resolvePolicyPathFlag(
  policyFlag: string | undefined,
  env: Record<string, string | undefined>,
): { path?: string; error?: string } {
  if (policyFlag === undefined) {
    return { path: defaultHostPolicyPath(env) };
  }
  if (policyFlag.trim() === '') {
    return { error: '--policy requires a non-empty absolute path' };
  }
  if (!isAbsolute(policyFlag)) {
    return { error: `--policy path must be absolute: '${policyFlag}'` };
  }
  return { path: policyFlag };
}

function takeFlagValue(args: string[], i: number, raw: string): { value: string; next: number } | { error: string } {
  const eq = raw.indexOf('=');
  if (eq !== -1) {
    const val = raw.slice(eq + 1);
    if (val.trim() === '') return { error: `missing value for ${raw.slice(0, eq)}` };
    return { value: val, next: i };
  }
  const val = args[i + 1];
  if (val === undefined || val.trim() === '' || val.startsWith('--')) {
    return { error: `missing value for ${raw}` };
  }
  return { value: val, next: i + 1 };
}

function resolveAccount(
  asFlag: string | undefined,
  env: Record<string, string | undefined>,
  settingsAccount: string | undefined,
): string {
  const envAccount = env['OWENLOOP_ACCOUNT']?.trim();
  const sAccount = settingsAccount?.trim();
  return (
    asFlag ??
    (envAccount !== undefined && envAccount !== '' ? envAccount : undefined) ??
    (sAccount !== undefined && sAccount !== '' ? sAccount : undefined) ??
    'default'
  );
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

async function runInit(args: string[]): Promise<number> {
  let policyFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--policy') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host init: ${taken.error}\n`);
        return 2;
      }
      policyFlag = taken.value;
      i = taken.next;
      continue;
    }
    process.stderr.write(`owenloop host init: unexpected argument '${raw}'\n`);
    usage();
    return 2;
  }

  const resolved = resolvePolicyPathFlag(policyFlag, process.env);
  if (resolved.error !== undefined || resolved.path === undefined) {
    process.stderr.write(`owenloop host init: ${resolved.error ?? 'invalid policy path'}\n`);
    return 1;
  }
  try {
    initHostPolicy(resolved.path);
    printJson({ ok: true, action: 'init', policyPath: resolved.path });
    return 0;
  } catch (error) {
    process.stderr.write(`owenloop host init: ${errMsg(error)}\n`);
    return 1;
  }
}

async function runApprove(args: string[]): Promise<number> {
  let policyFlag: string | undefined;
  let stepsRaw: string | undefined;
  let digest: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--policy') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host approve: ${taken.error}\n`);
        return 2;
      }
      policyFlag = taken.value;
      i = taken.next;
      continue;
    }
    if (name === '--steps') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host approve: ${taken.error}\n`);
        return 2;
      }
      stepsRaw = taken.value;
      i = taken.next;
      continue;
    }
    if (raw.startsWith('-')) {
      process.stderr.write(`owenloop host approve: unknown option '${raw}'\n`);
      usage();
      return 2;
    }
    if (digest !== undefined) {
      process.stderr.write(`owenloop host approve: unexpected positional argument '${raw}'\n`);
      return 2;
    }
    digest = raw;
  }

  if (digest === undefined || !DIGEST_RE.test(digest)) {
    process.stderr.write(
      `owenloop host approve: expected a 64-character lowercase hex workflow digest (got ${JSON.stringify(digest ?? '')})\n`,
    );
    return 2;
  }

  let steps: '*' | string[] = '*';
  if (stepsRaw !== undefined && stepsRaw.trim() !== '*') {
    const parsedSteps = stepsRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parsedSteps.length === 0) {
      process.stderr.write('owenloop host approve: --steps must be "*" or a comma-separated list of step names\n');
      return 2;
    }
    steps = parsedSteps;
  }

  const resolved = resolvePolicyPathFlag(policyFlag, process.env);
  if (resolved.error !== undefined || resolved.path === undefined) {
    process.stderr.write(`owenloop host approve: ${resolved.error ?? 'invalid policy path'}\n`);
    return 1;
  }
  try {
    const rule = approveDigest(resolved.path, digest, steps);
    printJson({ ok: true, action: 'approve', policyPath: resolved.path, digest, steps: rule.steps });
    return 0;
  } catch (error) {
    process.stderr.write(`owenloop host approve: ${errMsg(error)}\n`);
    return 1;
  }
}

async function runRevoke(args: string[]): Promise<number> {
  let policyFlag: string | undefined;
  let digest: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--policy') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host revoke: ${taken.error}\n`);
        return 2;
      }
      policyFlag = taken.value;
      i = taken.next;
      continue;
    }
    if (raw.startsWith('-')) {
      process.stderr.write(`owenloop host revoke: unknown option '${raw}'\n`);
      usage();
      return 2;
    }
    if (digest !== undefined) {
      process.stderr.write(`owenloop host revoke: unexpected positional argument '${raw}'\n`);
      return 2;
    }
    digest = raw;
  }

  if (digest === undefined || !DIGEST_RE.test(digest)) {
    process.stderr.write(
      `owenloop host revoke: expected a 64-character lowercase hex workflow digest (got ${JSON.stringify(digest ?? '')})\n`,
    );
    return 2;
  }

  const resolved = resolvePolicyPathFlag(policyFlag, process.env);
  if (resolved.error !== undefined || resolved.path === undefined) {
    process.stderr.write(`owenloop host revoke: ${resolved.error ?? 'invalid policy path'}\n`);
    return 1;
  }
  try {
    revokeDigest(resolved.path, digest);
    printJson({ ok: true, action: 'revoke', policyPath: resolved.path, digest });
    return 0;
  } catch (error) {
    process.stderr.write(`owenloop host revoke: ${errMsg(error)}\n`);
    return 1;
  }
}

async function runStatus(args: string[]): Promise<number> {
  let asFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--as') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host status: ${taken.error}\n`);
        return 2;
      }
      asFlag = taken.value;
      i = taken.next;
      continue;
    }
    process.stderr.write(`owenloop host status: unexpected argument '${raw}'\n`);
    usage();
    return 2;
  }

  try {
    assertShiftDaemonPlatform();
  } catch (error) {
    process.stderr.write(`owenloop host status: ${errMsg(error)}\n`);
    return 1;
  }

  const env = process.env;
  let settings;
  try {
    settings = loadSettings(env);
  } catch (error) {
    process.stderr.write(`owenloop host status: ${errMsg(error)}\n`);
    return 1;
  }
  const account = resolveAccount(asFlag, env, settings.defaultAccount);
  let baseStateDir: string;
  try {
    baseStateDir = resolveStateDir(env, resolveStateDirOverride(undefined, env, settings.stateDir));
  } catch (error) {
    process.stderr.write(`owenloop host status: ${errMsg(error)}\n`);
    return 1;
  }
  const socketPath = hostSocketPath(baseStateDir, account);
  try {
    const status = await requestHostStatus(socketPath);
    printJson(status);
    return 0;
  } catch (error) {
    if (asFlag === undefined && error instanceof HostClientError && error.absent) {
      const live = await discoverLiveHostSockets(baseStateDir);
      if (live.length === 1) {
        printJson(live[0]!.status);
        return 0;
      }
      if (live.length > 1) {
        process.stderr.write(
          `owenloop host status: multiple host supervisors are running in ${baseStateDir}; specify --as <account>:\n`,
        );
        for (const entry of live) {
          process.stderr.write(
            `  --as ${entry.status.account} (pid ${entry.status.pid}, origin ${entry.status.origin}, socket ${entry.socketPath})\n`,
          );
        }
        return 1;
      }
    }
    process.stderr.write(`owenloop host status: ${errMsg(error)}\n`);
    return 1;
  }
}

async function runStart(args: string[]): Promise<number> {
  let policyFlag: string | undefined;
  let asFlag: string | undefined;
  let originFlag: string | undefined;
  let githubAuthFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--policy' || name === '--as' || name === '--origin' || name === '--github-auth') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host start: ${taken.error}\n`);
        return 2;
      }
      if (name === '--policy') policyFlag = taken.value;
      else if (name === '--as') asFlag = taken.value;
      else if (name === '--origin') originFlag = taken.value;
      else githubAuthFlag = taken.value;
      i = taken.next;
      continue;
    }
    process.stderr.write(`owenloop host start: unexpected argument '${raw}'\n`);
    usage();
    return 2;
  }

  const env = process.env;
  const rawGithubAuth =
    githubAuthFlag?.trim() ??
    (env['OWENLOOP_HOST_GH_AUTH'] !== undefined && env['OWENLOOP_HOST_GH_AUTH'].trim() !== ''
      ? env['OWENLOOP_HOST_GH_AUTH'].trim()
      : 'env');
  if (!isHostGithubAuthMode(rawGithubAuth)) {
    const source = githubAuthFlag !== undefined ? '--github-auth' : 'OWENLOOP_HOST_GH_AUTH';
    process.stderr.write(
      `owenloop host start: invalid ${source} '${rawGithubAuth}' (expected gh, env, or none)\n`,
    );
    return 2;
  }
  const githubAuth: HostGithubAuthMode = rawGithubAuth;

  try {
    assertShiftDaemonPlatform();
  } catch (error) {
    process.stderr.write(`owenloop host start: ${errMsg(error)}\n`);
    return 1;
  }

  // 1. FAIL CLOSED: load and freeze HostPolicy BEFORE resolving credentials,
  //    binding any socket, or issuing any Hub request.
  const resolvedPolicy = resolvePolicyPathFlag(policyFlag, env);
  if (resolvedPolicy.error !== undefined || resolvedPolicy.path === undefined) {
    process.stderr.write(`owenloop host start: ${resolvedPolicy.error ?? 'invalid policy path'}\n`);
    return 1;
  }
  const policyPath = resolvedPolicy.path;
  let initialAuthority: HostAuthorityBundle;
  try {
    initialAuthority = loadHostAuthorityBundle(policyPath, env);
  } catch (error) {
    process.stderr.write(`owenloop host start: ${errMsg(error)}\n`);
    return 1;
  }
  if (initialAuthority.bindings.kind === 'invalid') {
    process.stderr.write(`owenloop host start: ${initialAuthority.bindings.portableReason}\n`);
    return 1;
  }
  let activeAuthority: HostAuthorityBundle = initialAuthority;

  // 2. Load settings, origin, account, stateDir, and credentials.
  let settings;
  try {
    settings = loadSettings(env);
  } catch (error) {
    process.stderr.write(`owenloop host start: ${errMsg(error)}\n`);
    return 1;
  }
  const origin = originFlag ?? settings.hubOrigin;
  if (origin === undefined || origin.trim() === '') {
    process.stderr.write(
      'owenloop host start: no hub origin — pass --origin <url> or set hubOrigin in settings\n',
    );
    return 2;
  }
  const account = resolveAccount(asFlag, env, settings.defaultAccount);

  let baseStateDir: string;
  try {
    baseStateDir = resolveStateDir(env, resolveStateDirOverride(undefined, env, settings.stateDir));
  } catch (error) {
    process.stderr.write(`owenloop host start: ${errMsg(error)}\n`);
    return 1;
  }

  const bearer = await resolveBearer({ origin, account, env });
  if (!bearer.ok) {
    process.stderr.write(`owenloop host start: ${bearer.message}\n`);
    return bearer.code;
  }

  // 3. Build host envelope using vendor-neutral adapter registry inspection.
  const installedHarnesses = registeredAdapters()
    .filter((adapter) => adapter.installed?.(env) ?? true)
    .map((adapter) => adapter.id);
  const buildEnvelopeFor = (bundle: HostAuthorityBundle): HostEnvelope => ({
    hostname: hostname(),
    platform: process.platform,
    cliVersion: packageVersion(),
    policy: hostEnvelopePolicy(bundle.policy, installedHarnesses),
  });
  const envelope: HostEnvelope = buildEnvelopeFor(activeAuthority);

  const startedAt = Date.now();
  const hub = createHubClient({ origin, getToken: async () => bearer.token });
  const pollIntervalMs = parsePositiveIntEnv(env['OWENLOOP_HOST_POLL_MS']);
  const fallbackSyncIntervalMs = parsePositiveIntEnv(env['OWENLOOP_HOST_FALLBACK_MS']);
  const childPollIntervalMs = parsePositiveIntEnv(env['OWENLOOP_HOST_CHILD_POLL_MS']);

  const reconcilerDeps = createDefaultReconcilerDeps({
    policy: activeAuthority.policy,
    authority: activeAuthority,
    getAuthority: () => activeAuthority,
    baseStateDir,
    origin,
    account,
    env,
    githubAuth,
    ...(childPollIntervalMs !== undefined ? { pollIntervalMs: childPollIntervalMs } : {}),
    err: (line) => process.stderr.write(`${line}\n`),
  });

  const loop = createHostLoop({
    hub,
    envelope,
    reloadAuthority: () => {
      try {
        const nextAuthority = loadHostAuthorityBundle(policyPath, env);
        if (nextAuthority.bindings.kind === 'invalid') {
          return { ok: false, reason: nextAuthority.bindings.portableReason };
        }
        activeAuthority = nextAuthority;
        return {
          ok: true,
          fingerprint: nextAuthority.fingerprint,
          envelope: buildEnvelopeFor(nextAuthority),
        };
      } catch (error) {
        return { ok: false, reason: sanitizePortableHostText(errMsg(error)) };
      }
    },
    onAuthorityRevoked: async (observed) => {
      await haltObservedHostShifts(observed, reconcilerDeps);
    },
    discoverObserved: () => discoverObservedHostShifts(baseStateDir),
    reconcile: (desired, observed) => reconcileDesiredShifts(desired, observed, reconcilerDeps),
    syncRosters: (signal) =>
      withHubRosterSyncTimeout((s) =>
        syncHubRosterCache({
          client: hub,
          env,
          origin,
          account,
          signal: signal !== undefined ? AbortSignal.any([s, signal]) : s,
        }),
      ),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    ...(fallbackSyncIntervalMs !== undefined ? { fallbackSyncIntervalMs } : {}),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });

  // 4. Bind per-account singleton status socket before starting the loop.
  const socketPath = hostSocketPath(baseStateDir, account);
  let statusServer;
  try {
    statusServer = await startHostStatusServer({
      account,
      socketPath,
      getStatus: (): HostStatusResponse => {
        const snap = loop.getStatusSnapshot();
        return {
          account,
          origin,
          pid: process.pid,
          startedAt,
          policyPath,
          revision: snap.revision,
          shifts: snap.shifts,
          ...(snap.agentId !== undefined ? { agentId: snap.agentId } : {}),
        };
      },
      err: (line) => process.stderr.write(`${line}\n`),
    });
  } catch (error) {
    process.stderr.write(`owenloop host start: ${errMsg(error)}\n`);
    return 1;
  }

  installSignalHandlers(loop, process, (line) => process.stderr.write(`${line}\n`), {
    role: 'host',
    drainNote: 'stopping supervisor, managed child shifts keep running',
  });

  try {
    return await loop.run();
  } finally {
    await statusServer.close();
  }
}

async function runInstall(args: string[]): Promise<number> {
  let asFlag: string | undefined;
  let policyFlag: string | undefined;
  let originFlag: string | undefined;
  let githubAuth: HostGithubAuthMode | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--dry-run') {
      if (raw !== name) {
        process.stderr.write('owenloop host install: --dry-run takes no value\n');
        return 2;
      }
      dryRun = true;
      continue;
    }
    if (name === '--as' || name === '--policy' || name === '--origin' || name === '--github-auth') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host install: ${taken.error}\n`);
        return 2;
      }
      if (name === '--as') asFlag = taken.value;
      else if (name === '--policy') policyFlag = taken.value;
      else if (name === '--origin') originFlag = taken.value;
      else {
        const mode = taken.value.trim();
        if (!isHostGithubAuthMode(mode)) {
          process.stderr.write(
            `owenloop host install: invalid --github-auth '${taken.value}' (expected gh, env, or none)\n`,
          );
          return 2;
        }
        githubAuth = mode;
      }
      i = taken.next;
      continue;
    }
    process.stderr.write(`owenloop host install: unexpected argument '${raw}'\n`);
    usage();
    return 2;
  }

  const env = process.env;
  const resolvedPolicy = resolvePolicyPathFlag(policyFlag, env);
  if (resolvedPolicy.error !== undefined || resolvedPolicy.path === undefined) {
    process.stderr.write(`owenloop host install: ${resolvedPolicy.error ?? 'invalid policy path'}\n`);
    return 1;
  }

  let settings;
  try {
    settings = loadSettings(env);
  } catch (error) {
    process.stderr.write(`owenloop host install: ${errMsg(error)}\n`);
    return 1;
  }
  const origin = originFlag ?? settings.hubOrigin;
  if (origin === undefined || origin.trim() === '') {
    process.stderr.write(
      'owenloop host install: no hub origin — pass --origin <url> or set hubOrigin in settings\n',
    );
    return 2;
  }
  const account = resolveAccount(asFlag, env, settings.defaultAccount);

  try {
    const result = installHostService(
      {
        account,
        policyPath: resolvedPolicy.path,
        origin,
        ...(githubAuth !== undefined ? { githubAuth } : {}),
        dryRun,
      },
      { env },
    );
    if (dryRun) {
      process.stdout.write(`# Target: ${result.spec.unitPath}\n${result.content}`);
    } else {
      printJson({
        ok: true,
        action: 'install',
        platform: result.spec.platform,
        account: result.spec.account,
        label: result.spec.label,
        path: result.spec.unitPath,
      });
    }
    return 0;
  } catch (error) {
    process.stderr.write(`owenloop host install: ${errMsg(error)}\n`);
    return 1;
  }
}

async function runUninstall(args: string[]): Promise<number> {
  let asFlag: string | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--dry-run') {
      if (raw !== name) {
        process.stderr.write('owenloop host uninstall: --dry-run takes no value\n');
        return 2;
      }
      dryRun = true;
      continue;
    }
    if (name === '--as') {
      const taken = takeFlagValue(args, i, raw);
      if ('error' in taken) {
        process.stderr.write(`owenloop host uninstall: ${taken.error}\n`);
        return 2;
      }
      asFlag = taken.value;
      i = taken.next;
      continue;
    }
    process.stderr.write(`owenloop host uninstall: unexpected argument '${raw}'\n`);
    usage();
    return 2;
  }

  const env = process.env;
  let settings;
  try {
    settings = loadSettings(env);
  } catch (error) {
    process.stderr.write(`owenloop host uninstall: ${errMsg(error)}\n`);
    return 1;
  }
  const account = resolveAccount(asFlag, env, settings.defaultAccount);

  try {
    const result = uninstallHostService({ account, dryRun }, { env });
    if (dryRun) {
      const cmdSummary = result.commands.map((c) => `${c.cmd} ${c.args.join(' ')}`).join(' && ');
      process.stdout.write(
        `# Target: ${result.unitPath}\n# Action: uninstall ${result.label} (${cmdSummary})\n`,
      );
    } else {
      printJson({
        ok: true,
        action: 'uninstall',
        platform: result.platform,
        account: result.account,
        label: result.label,
        path: result.unitPath,
        removed: result.removed,
      });
    }
    return 0;
  } catch (error) {
    process.stderr.write(`owenloop host uninstall: ${errMsg(error)}\n`);
    return 1;
  }
}

export async function run(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub === undefined || sub === '-h' || sub === '--help' || sub === 'help') {
    usage();
    return sub === undefined ? 2 : 0;
  }
  const rest = args.slice(1);
  switch (sub) {
    case 'init':
      return await runInit(rest);
    case 'start':
      return await runStart(rest);
    case 'status':
      return await runStatus(rest);
    case 'install':
      return await runInstall(rest);
    case 'uninstall':
      return await runUninstall(rest);
    case 'approve':
      return await runApprove(rest);
    case 'revoke':
      return await runRevoke(rest);
    default:
      process.stderr.write(`owenloop host: unknown subcommand '${sub}'\n`);
      usage();
      return 2;
  }
}
