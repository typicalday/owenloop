/**
 * `owenloop work hold --order <id>` (C4) — keeps one order's lease alive on behalf
 * of an interactive session and performs the final-breath handoff when that
 * session goes away.
 *
 * It heartbeats the order's lease on a safe cadence (default 60s — well inside
 * the hub's reap TTL; no verb exposes the TTL, so the cadence is a client
 * constant) with jitter/backoff on transient failures, and on SIGINT, SIGTERM,
 * or stdin EOF performs a targeted `release` so the order re-offers immediately
 * instead of stranding until its lease expires. The loop CORE lives in
 * `src/hold/loop.ts` with every side effect injected; this role parses flags,
 * resolves origin/token, builds the real hub client, wires the signal + stdin
 * seams (`src/roles/signals.ts`), and maps the loop's `HoldOutcome` to an exit
 * code.
 *
 * SESSION IDENTITY: `--session <id>` (env fallback `OWENLOOP_SESSION`) rides
 * every get_order/heartbeat as the B3 holder tag `{kind:'session', id}`. A
 * holder is now ALWAYS sent (D5): when no session id is configured, `id`
 * falls back to `anon:<hostname>:<pid>` — never omitted. Only `kind:'session'`
 * — exec identity is C5's.
 *
 * SHIFT ATTRIBUTION: `--shift <cid>` (env fallback
 * `OWENLOOP_SHIFT_ID`), when known, rides along on the holder as
 * `shiftId` — self-declared and advisory only (D8/INV-82), never used for
 * authorization, routing, dispatch, or claim correctness.
 *
 * STDIN EOF: a live stdin pipe closing means the parent interactive session
 * died, so hold takes its final breath. When stdin is `/dev/null` or already
 * closed at spawn (backgrounded/detached use), pass `--ignore-stdin` so hold
 * does not final-breath at birth.
 *
 * HOLDER OF RECORD: by default this process IS the holder — its final breath
 * releases the claim. `--never-release` says the opposite: some OTHER process
 * holds the claim and this one is only along for the ride. `owenloop work
 * agent-run` is the case that matters — it claims the order under its own
 * `exec` lease loop and spawns `hold --mcp --never-release` purely to serve the
 * agent's tool calls. There, a stop is a fact about this child (its stdin
 * closed, it got a signal), never a fact about the order, so releasing would
 * strip a live agent of the claim it is still working under. With
 * `--never-release` every stop path skips the release and the loop settles as
 * `stopped`; the holder of record decides the order's fate.
 *
 * Origin/credential resolution mirrors `shift`: origin `--origin` → settings;
 * the bearer comes from owenloop's store via `resolveBearer`, reading the
 * `agent:<account>` slot for `--as <account>` (default `default`, so a hand-run
 * hold and a shift-stamped `hold --as <account>` both work), with
 * `OWENLOOP_TOKEN` as a documented dev-only override. Exit codes are documented
 * in `src/usage.ts`.
 */
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';

import { packageVersion } from '../../../../src/package-version.ts';
import { createHubClient, type HubClient } from '../hub/client.ts';
import { resolveBearer } from '../credentials/resolve.ts';
import { loadSettings } from '../settings/settings.ts';
import { createHoldLoop, type HoldOutcome } from '../hold/loop.ts';
import type { StopOptions } from '../lease/loop.ts';
import { createHoldMcp, HOLD_MCP_TOOL_NAMES, type HoldMcpToolName } from '../hold/mcp.ts';
import { createTrustedInputV2Admission } from '../hosted/trusted-input-admission.ts';
import { createTrustedReferenceV2Reader, type TrustedReferenceV2Reader } from '../hosted/trusted-reference-v2.ts';
import { createNativeReviewerFeedback } from '../hosted/reviewer-feedback.ts';
import { createConsumedVerifier } from '../consumed-verifier.ts';
import {
  createDefaultStoreInstructionResolver,
  hostRecoveryFactory,
  type InstructionResolver,
} from '../exec/instructions.ts';
import { verifyWorkerOpsOrder } from '../host/enforcement.ts';
import { isWorkdirWithinAllowedRoots } from '../host/policy.ts';
import { readHostPolicySnapshot, type ManagedShiftPolicySnapshot } from '../host/snapshot.ts';
import { validModelOrderFields } from '../order-definition-binding.ts';
import { parseWorkdirFrom } from '../../../../src/paths.ts';
import { createMcpServer, pumpStdin, type LineStream } from '../mcp/server.ts';
import type { ContactHolder } from '../hub/types.ts';
import { installSignalHandlers, watchStdinEof, type SignalHost, type StdinHost } from './signals.ts';

const DEFAULT_INTERVAL_MS = 60_000;

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value.trim() : undefined;
}

function isHostedHttpsOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && !url.username && !url.password
      && url.pathname === '/' && !url.search && !url.hash;
  } catch {
    return false;
  }
}

interface ParsedArgs {
  order?: string;
  workflow?: string;
  session?: string;
  origin?: string;
  as?: string;
  shift?: string;
  heartbeatIntervalMs?: number;
  jumpToleranceMs?: number;
  ignoreStdin: boolean;
  mcp: boolean;
  mcpTools?: HoldMcpToolName[];
  /** Never hand the claim back — another process is the holder of record. */
  neverRelease?: boolean;
  error?: string;
}

function parseMcpTools(value: string): HoldMcpToolName[] | { error: string } {
  const names = value.split(',');
  if (names.length === 0 || names.some((name) => name === '')) {
    return { error: '--mcp-tools must be a comma-separated list with no empty names' };
  }
  const allowed = new Set<string>(HOLD_MCP_TOOL_NAMES);
  const unknown = names.filter((name) => !allowed.has(name));
  if (unknown.length > 0) {
    return {
      error: `--mcp-tools contains unknown tool(s): ${unknown.join(', ')}; expected ${HOLD_MCP_TOOL_NAMES.join(',')}`,
    };
  }
  if (new Set(names).size !== names.length) {
    return { error: '--mcp-tools must not contain duplicate names' };
  }
  return names as HoldMcpToolName[];
}

/** Parse `--flag value` and `--flag=value`; unknown flags are an error. */
export function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = { ignoreStdin: false, mcp: false };
  const takeValue = (a: string, i: number): { value: string; next: number } | { error: string } => {
    const eq = a.indexOf('=');
    if (eq !== -1) return { value: a.slice(eq + 1), next: i };
    const v = args[i + 1];
    if (v === undefined) return { error: `missing value for ${a}` };
    return { value: v, next: i + 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    switch (name) {
      case '--ignore-stdin':
        parsed.ignoreStdin = true;
        break;
      case '--mcp':
        parsed.mcp = true;
        break;
      case '--never-release':
        parsed.neverRelease = true;
        break;
      case '--order':
      case '--workflow':
      case '--session':
      case '--origin':
      case '--as':
      case '--shift':
      case '--heartbeat-interval':
      case '--jump-tolerance':
      case '--mcp-tools': {
        const r = takeValue(a, i);
        if ('error' in r) return { ignoreStdin: false, mcp: false, error: r.error };
        i = r.next;
        if (name === '--order') parsed.order = r.value;
        else if (name === '--workflow') parsed.workflow = r.value;
        else if (name === '--session') parsed.session = r.value;
        else if (name === '--origin') parsed.origin = r.value;
        else if (name === '--as') parsed.as = r.value;
        else if (name === '--shift') parsed.shift = r.value;
	else if (name === '--mcp-tools') {
	  const selected = parseMcpTools(r.value);
	  if ('error' in selected) return { ignoreStdin: false, mcp: false, error: selected.error };
	  parsed.mcpTools = selected;
	} else if (name === '--heartbeat-interval') {
          const n = Number(r.value);
          if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
            return { ignoreStdin: false, mcp: false, error: `--heartbeat-interval must be a positive integer, got '${r.value}'` };
          }
          parsed.heartbeatIntervalMs = n;
        } else if (name === '--jump-tolerance') {
          const n = Number(r.value);
          if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
            return { ignoreStdin: false, mcp: false, error: `--jump-tolerance must be a positive integer, got '${r.value}'` };
          }
          parsed.jumpToleranceMs = n;
        }
        break;
      }
      default:
        return { ignoreStdin: false, mcp: false, error: `unknown option '${a}'` };
    }
  }
  return parsed;
}

/** Both accepted `--order` forms, for usage messages. */
const ORDER_FORMS = '--order <workflow>/<run>  (or  --order <run> --workflow <wf>)';

/**
 * Resolve (workflow, run) from `--order` (+ optional `--workflow`).
 *  - composite `<workflow>/<run>`: split on the FIRST `/` only (run ids must
 *    not be silently truncated). A conflicting `--workflow` is a usage error.
 *  - bare `<run>`: requires `--workflow`.
 */
export function resolveTarget(order: string, workflowFlag?: string): { workflow: string; run: string } | { error: string } {
  const slash = order.indexOf('/');
  if (slash !== -1) {
    const workflow = order.slice(0, slash);
    const run = order.slice(slash + 1);
    if (workflow === '' || run === '') {
      return { error: `--order '${order}' is malformed — expected ${ORDER_FORMS}` };
    }
    if (workflowFlag !== undefined && workflowFlag !== workflow) {
      return { error: `--order carries workflow '${workflow}' but --workflow says '${workflowFlag}' — drop one` };
    }
    return { workflow, run };
  }
  if (workflowFlag === undefined || workflowFlag === '') {
    return { error: `--order '${order}' has no workflow — use ${ORDER_FORMS}` };
  }
  return { workflow: workflowFlag, run: order };
}

function usage(): void {
  process.stderr.write(
    'usage: owenloop work hold --order <workflow>/<run> [--origin <url>] [--as <account>] [--session <id>]\n' +
      '                     [--shift <id>] [--heartbeat-interval <ms>] [--jump-tolerance <ms>] [--ignore-stdin] [--mcp]\n' +
      '                     [--mcp-tools <get_order,submit,reject>]\n' +
      '   or: owenloop work hold --order <run> --workflow <wf> [...]\n' +
      '  --mcp requires the order definition in the local workflow store (project cwd or global store).\n',
  );
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolve the born-bound `--shift` cid: explicit `--shift`, else env
 * `OWENLOOP_SHIFT_ID`, else `undefined` (no cid known — a hand-run hold
 * with no stamped/exported cid). Advisory only (D8/INV-82).
 */
export function resolveShiftId(shift: string | undefined, env: Record<string, string | undefined>): string | undefined {
  const id = shift ?? env['OWENLOOP_SHIFT_ID'];
  return id !== undefined && id !== '' ? id : undefined;
}

/**
 * Resolve the B3 session-holder tag (D5): explicit `--session`, else env
 * `OWENLOOP_SESSION`, else a per-process fallback `anon:<hostname>:<pid>` —
 * NEVER undefined. The fallback is deliberately unique per process (not a
 * shared constant like `'anon'`): `release --session <id>` drains match on
 * session id, and a shared constant would let unrelated Shifts' claims
 * collide in a drain. `opts.shiftId` rides along on the holder when known
 * (advisory only, D8/INV-82); `opts.hostname`/`opts.pid` are test seams.
 */
export function resolveHolder(
  session: string | undefined,
  env: Record<string, string | undefined>,
  opts: { shiftId?: string; hostname?: string; pid?: number } = {},
): ContactHolder {
  const configured = session ?? env['OWENLOOP_SESSION'];
  const id =
    configured !== undefined && configured !== '' ? configured : `anon:${opts.hostname ?? hostname()}:${opts.pid ?? process.pid}`;
  return {
    kind: 'session',
    id,
    ...(opts.shiftId !== undefined ? { shiftId: opts.shiftId } : {}),
  };
}

/** Map the loop's outcome onto the process exit code (see usage.ts). */
export function exitCodeFor(outcome: HoldOutcome): number {
  switch (outcome) {
    case 'completed':
    case 'released':
    case 'stopped':
      return 0;
    case 'ownership-error':
    case 'lease-lost':
    case 'hub-unreachable':
    case 'release-failed':
      return 1;
  }
}

/**
 * Injectable process-boundary deps for `run` — defaulting to the real ones.
 * Mirrors the loop's injected-seams pattern so the ROLE wiring (signal
 * handlers, stdin-EOF watcher, message lines) is testable without signaling
 * the test process, closing real stdin, or reaching a real hub.
 */
export interface RunDeps {
  signalHost?: SignalHost;
  stdin?: StdinHost;
  hub?: HubClient;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Environment used for settings and local trust-root resolution. */
  env?: Record<string, string | undefined>;
  /** Working directory override for tests (default `process.cwd()`). */
  cwd?: string;
  /** Injected local resolver for model-field binding tests. */
  modelInstructionResolver?: InstructionResolver;
  /** Hermetic read seam; production uses the independent HTTPS reader. */
  trustedInputV2Reader?: TrustedReferenceV2Reader;
}

export async function run(args: string[], deps: RunDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string): void => void process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const parsed = parseArgs(args);
  if (parsed.error !== undefined) {
    err(`owenloop work hold: ${parsed.error}`);
    usage();
    return 2;
  }
  if (parsed.order === undefined || parsed.order === '') {
    err('owenloop work hold: missing required --order <id>');
    usage();
    return 2;
  }
  // In --mcp mode stdin IS the JSON-RPC transport; its EOF is the session-death
  // signal that fires the final breath. --ignore-stdin (don't watch stdin) is
  // therefore contradictory.
  if (parsed.mcp && parsed.ignoreStdin) {
    err('owenloop work hold: --mcp and --ignore-stdin are mutually exclusive (stdin is the MCP transport)');
    usage();
    return 2;
  }
  if (parsed.mcpTools !== undefined && !parsed.mcp) {
    err('owenloop work hold: --mcp-tools requires --mcp');
    usage();
    return 2;
  }

  const target = resolveTarget(parsed.order, parsed.workflow);
  if ('error' in target) {
    err(`owenloop work hold: ${target.error}`);
    usage();
    return 2;
  }

  const env = deps.env ?? process.env;
  let hostSnapshot: ManagedShiftPolicySnapshot | undefined;
  try {
    hostSnapshot = readHostPolicySnapshot(env);
  } catch (e) {
    err(`owenloop work hold: host policy snapshot invalid: ${errMsg(e)}`);
    return 1;
  }

  let settings;
  try {
    settings = loadSettings(env);
  } catch (e) {
    err(`owenloop work hold: ${errMsg(e)}`);
    return 1;
  }

  const origin = parsed.origin ?? settings.hubOrigin;
  if (origin === undefined || origin.trim() === '') {
    err('owenloop work hold: no hub origin — pass --origin <url> or set hubOrigin in settings');
    return 2;
  }

  if (parsed.as !== undefined && parsed.as.trim() === '') {
    err('owenloop work hold: --as requires a non-empty account name');
    return 2;
  }
  const account = parsed.as ?? nonEmpty(env['OWENLOOP_ACCOUNT']) ?? nonEmpty(settings.defaultAccount) ?? 'default';
  const bearer = await resolveBearer({ origin, account, env });
  if (!bearer.ok) {
    err(`owenloop work hold: ${bearer.message}`);
    return bearer.code;
  }
  const token = bearer.token;

  const shiftId = resolveShiftId(parsed.shift, env);
  const holder = resolveHolder(parsed.session, env, { shiftId });

  const hub = deps.hub ?? createHubClient({ origin, getToken: async () => token });

  // --never-release: this hold is NOT the holder of record. `owenloop work
  // agent-run` already claimed the order with its own `exec` lease loop and
  // spawned this process only to serve the MCP tool surface (see
  // `agent/brief.ts` buildOwenloopMcp). Under that parent, a stop of ANY kind —
  // stdin EOF, SIGINT, SIGTERM — is a transport or lifecycle event for THIS
  // child, not evidence that the order is finished, so it must never call
  // `release`. Doing so hands the claim back while the agent is still working:
  // the hub marks the run unclaimed, the mount's terminal guard fast-fails every
  // subsequent get_order/submit, the agent dies empty-handed, and the shift
  // re-dispatches the same order to a fresh worker that repeats the whole cycle.
  // Every stop path below therefore routes through `stopOpts`/`stopTarget`.
  const stopOpts: StopOptions | undefined = parsed.neverRelease === true ? { release: false } : undefined;
  const stopTarget = (l: { stop(reason?: string, stopOpts?: StopOptions): void }): { stop(reason?: string): void } => ({
    stop: (reason?: string) => l.stop(reason, stopOpts),
  });

  // --mcp: run the born-bound work-holder as a stdio MCP server. The default
  // registers get_order/submit/reject; --mcp-tools selects an exact positive
  // subset. The lease loop stays warm underneath. stdout is the JSON-RPC
  // channel, so every diagnostic (and the loop's own lines) goes to stderr;
  // stdin is the transport, and its EOF ends the mount. Whether that EOF also
  // releases the claim depends on `--never-release` (see stopOpts above): a
  // human-launched `hold --mcp` is the holder of record and releases; the
  // `agent-run` child is not and does not.
  if (parsed.mcp) {
    const workdir = deps.cwd ?? process.cwd();
    if (
      hostSnapshot !== undefined &&
      !isWorkdirWithinAllowedRoots(workdir, hostSnapshot.policy.allowedWorkdirRoots)
    ) {
      err(`owenloop work hold: workdir '${workdir}' is outside host allowedWorkdirRoots`);
      return 1;
    }
    let modelResolver = deps.modelInstructionResolver;
    const instructionCwd = parsed.neverRelease ? env['OWENLOOP_INSTRUCTION_CWD'] ?? workdir : workdir;
    const home = [env.HOME, env.USERPROFILE].find((value) => value !== undefined && value.trim() !== '');
    const getModelResolver = (): InstructionResolver => {
      const recoveryHandler = deps.hub === undefined && home !== undefined
        ? hostRecoveryFactory(hostSnapshot, {
            origin,
            token,
            home,
            projectRoot: join(instructionCwd, 'workflows'),
            env,
            warn: (line) => err(`owenloop work hold: ${line}`),
          })
        : undefined;
      modelResolver ??= createDefaultStoreInstructionResolver({
        cwd: instructionCwd,
        env,
        warn: (line) => err(`owenloop work hold: ${line}`),
        ...(hostSnapshot !== undefined ? { hostPolicySnapshot: hostSnapshot } : {}),
        ...(recoveryHandler !== undefined ? { onMissing: recoveryHandler } : {}),
      });
      return modelResolver;
    };
    const consumedVerifier = createConsumedVerifier({
      env,
      now: () => Date.now(),
      ...(hostSnapshot !== undefined ? { hostPolicySnapshot: hostSnapshot } : {}),
    });
    const reviewerFeedback = nonEmpty(env['OWENLOOP_REVIEWER_WITNESS_SOCKET']) !== undefined
      ? createNativeReviewerFeedback({
          origin, workflow: target.workflow, run: target.run, getToken: async () => token, env,
        })
      : undefined;
    const hostedV2 = deps.trustedInputV2Reader !== undefined
      || (deps.hub === undefined && isHostedHttpsOrigin(origin));
    let admission: ReturnType<typeof createTrustedInputV2Admission> | undefined;
    const trustedInputV2 = { async observe(order: Parameters<InstructionResolver['resolveStep']>[0], signal?: AbortSignal) {
      admission ??= createTrustedInputV2Admission({
	reader: deps.trustedInputV2Reader ?? createTrustedReferenceV2Reader({
	  origin, getToken: async () => token, expected: target,
	}),
	instructions: getModelResolver(),
	consumedVerifier,
	expected: target,
	hardRule: false,
	onWarning: (line) => err(`owenloop work hold: ${line}`),
      });
      return admission.observe(order, signal);
    } };
    const modelOrderVerifier: NonNullable<Parameters<typeof createHoldMcp>[0]['modelOrderVerifier']> = async (order) => {
      try {
	const resolved = await getModelResolver().resolveStep(order);
	if (!resolved.ok) return { ok: false, reason: 'model order refusal: local definition unavailable' };
	if (!validModelOrderFields(resolved.step, order, resolved.inputNames)) {
	  return { ok: false, reason: 'model order refusal: fields differ from local definition' };
	}
	if (resolved.step.workdirFrom !== undefined
	  && parseWorkdirFrom(resolved.step.workdirFrom, resolved.step.consumes, resolved.inputNames ?? [])?.source === 'input') {
	  return { ok: true, requiresInputWitness: true, step: resolved.step };
	}
	return { ok: true, step: resolved.step };
      } catch {
	return { ok: false, reason: 'model order refusal: local definition binding failed' };
      }
    };
    const mount = createHoldMcp({
      hub,
      workflow: target.workflow,
      run: target.run,
      workdir,
      ...(parsed.mcpTools !== undefined ? { tools: parsed.mcpTools } : {}),
      origin,
      env,
      consumedVerifier,
      requireTrustedInputV2: hostedV2,
      ...(reviewerFeedback ? { reviewerFeedback } : {}),
      retryTrustedInputReads: parsed.neverRelease === true,
      ...(hostedV2 ? { trustedInputV2 } : {}),
      modelOrderVerifier,
      hostExecutionGuard: async (order, _stage, signal) => {
        const result = await verifyWorkerOpsOrder({
          order,
          env,
          hub,
          ...(hostSnapshot !== undefined
            ? { expectedBindingsDigest: hostSnapshot.bindingsDigest ?? null }
            : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        if (!result.ok) {
          return { ok: false as const, code: result.code, reason: result.reason };
        }
        return { ok: true as const };
      },
      sleep: (ms, signal) => sleepFor(ms, undefined, { signal }),
      now: () => Date.now(),
      err,
      holder,
      ...(parsed.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: parsed.heartbeatIntervalMs } : {}),
      ...(parsed.jumpToleranceMs !== undefined ? { jumpToleranceMs: parsed.jumpToleranceMs } : {}),
    });
    const server = createMcpServer({
      name: 'owenloop-hold',
      version: packageVersion(),
      tools: mount.tools,
      write: (msg) => void process.stdout.write(`${JSON.stringify(msg)}\n`),
      err,
    });
    installSignalHandlers(stopTarget(mount.loop), deps.signalHost ?? process, err, {
      role: 'hold',
      drainNote: parsed.neverRelease === true ? 'stopping (claim stays with the holder of record)' : 'final breath',
      stopReason: 'signal',
    });
    // The MCP server must keep answering until the TRANSPORT ends, not until
    // the lease loop does (plan section 4): a submit that closes the run
    // terminates the loop, but the submit's own response frame may still be
    // racing down the stdout pipe and the client may issue further calls (they
    // fast-fail via the mount's terminal guard). So: stdin EOF is both the
    // final-breath trigger AND the exit condition; the loop's outcome only
    // decides the exit code. A signal stops the loop early too — the process
    // then serves fast-fails until the parent closes the pipe (a second signal
    // still hard-exits via installSignalHandlers).
    const stdin = (deps.stdin ?? process.stdin) as unknown as LineStream;
    const eof = new Promise<void>((resolve) => {
      pumpStdin(stdin, server, () => {
        mount.loop.stop('stdin-eof', stopOpts);
        resolve();
      });
    });
    const outcome = await mount.loop.run();
    await eof;
    await reviewerFeedback?.close().catch(() => {});
    return exitCodeFor(outcome);
  }

  const loop = createHoldLoop({
    hub,
    workflow: target.workflow,
    run: target.run,
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    out,
    err,
    heartbeatIntervalMs: parsed.heartbeatIntervalMs ?? DEFAULT_INTERVAL_MS,
    // Test affordance only: exposes the lease loop's existing jumpToleranceMs
    // knob (default unchanged) so a drill can trip the clock-jump lease check
    // with a short freeze instead of a real >30s laptop sleep.
    ...(parsed.jumpToleranceMs !== undefined ? { jumpToleranceMs: parsed.jumpToleranceMs } : {}),
    holder,
  });

  installSignalHandlers(stopTarget(loop), deps.signalHost ?? process, err, {
    role: 'hold',
    drainNote: parsed.neverRelease === true ? 'stopping (claim stays with the holder of record)' : 'final breath',
    stopReason: 'signal',
  });
  if (!parsed.ignoreStdin) {
    watchStdinEof(deps.stdin ?? process.stdin, () => loop.stop('stdin-eof', stopOpts));
  }

  const outcome = await loop.run();
  return exitCodeFor(outcome);
}
