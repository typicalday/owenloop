/**
 * Public `owenloop shift start|list|status|add|remove|next|end` command surface.
 *
 * `start` delegates all origin, credential, settings, cache, spawner, and loop
 * construction to the shift runtime. Independent shifts started without an
 * explicit state-dir override automatically isolate under `<baseStateDir>/s/<slot>/`
 * so multiple shifts can coexist on one machine without exposing sockets or state
 * directories to users. All client commands (`list`, `status`, `add`, `remove`,
 * `next`, `end`) talk only to local Unix sockets and never contact the hub
 * directly.
 */
import { loadSettings } from '../settings/settings.ts';
import { resolveStateDir } from '../shift/state.ts';
import {
  assertShiftDaemonPlatform,
  resolveStateDirOverride,
  runShiftRuntime,
  type ParsedArgs,
} from '../shift/runtime.ts';
import {
  noDaemonMessage,
  parseCrewEditArgs,
  parseNextArgs,
  parseStateDirArgs,
  parseTargetArgs,
  requestShift,
  ShiftClientError,
  shiftSocketPath,
} from '../shift/client.ts';
import { discoverActiveShifts, resolveShiftTarget } from '../shift/registry.ts';
import { isShiftError } from '../shift/protocol.ts';

interface StartArgs extends ParsedArgs {
  all?: boolean;
  crews: string[];
}

export type ShiftClientCommand = 'list' | 'status' | 'add' | 'remove' | 'next' | 'end';

function usage(): void {
  process.stderr.write(
    'usage: owenloop shift start <crew...> [--all] [--serve-commands] [--origin <url>] [--as <account>] [--name <n>]\n' +
      '                              [--cap <n>] [--max-agents <n>] [--exec-reserve <n>] [--local-queue-hold <ms>] [--poll-interval <ms>] [--once]\n' +
      '                              [--cache-dir <p>] [--state-dir <p>]\n' +
      '                              [--workflow <id>] [--log-dir <p>] [--log-max-age <ms>]\n' +
      '                              [--work-root <dir>]...   restrict this shift to these directories\n' +
      '       owenloop shift list [--state-dir <p>]\n' +
      '       owenloop shift status [<name|id>] [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift add <crew...> [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift remove <crew...> [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift next [--wait <seconds>] [--workflow <id>] [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift end [<name|id>] [--shift <name|id>] [--state-dir <p>]\n',
  );
}

function intValue(raw: string, flag: string): number | string {
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    return `${flag} must be a non-negative integer, got '${raw}'`;
  }
  return value;
}

function parseStartArgs(args: string[]): StartArgs {
  const parsed: StartArgs = { crews: [] };
  const valueFlags = new Set([
    '--origin', '--as', '--name', '--cap', '--max-agents', '--exec-reserve', '--local-queue-hold', '--poll-interval',
    '--cache-dir', '--state-dir', '--log-dir', '--log-max-age', '--work-root', '--disk-floor', '--workflow',
  ]);
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--all') {
      parsed.all = true;
      continue;
    }
    if (name === '--serve-commands') {
      if (raw !== name) return { crews: parsed.crews, error: '--serve-commands takes no value' };
      parsed.serveCommands = true;
      continue;
    }
    if (name === '--once') {
      parsed.once = true;
      continue;
    }
    if (valueFlags.has(name)) {
      const eq = raw.indexOf('=');
      const value = eq !== -1 ? raw.slice(eq + 1) : args[++i];
      if (value === undefined || value.trim() === '' || (eq === -1 && value.startsWith('--'))) {
        return { crews: parsed.crews, error: `missing value for ${name}` };
      }
      if (name === '--origin') parsed.origin = value;
      else if (name === '--as') parsed.as = value;
      else if (name === '--workflow') {
        if (parsed.workflow !== undefined) return { crews: parsed.crews, error: '--workflow may only be supplied once' };
        if (!/^wf_[0-9a-f]{24}$/u.test(value)) {
          return { crews: parsed.crews, error: '--workflow expects a hosted workflow ID (wf_ followed by 24 lowercase hexadecimal characters)' };
        }
        parsed.workflow = value;
      } else if (name === '--name') {
        if (value.trim() === '') return { crews: parsed.crews, error: '--name requires a non-empty value' };
        parsed.name = value.trim();
      } else if (name === '--cache-dir') parsed.cacheDir = value;
      else if (name === '--state-dir') parsed.stateDir = value;
      else if (name === '--log-dir') parsed.logDir = value;
      else if (name === '--log-max-age') {
        const n = intValue(value, '--log-max-age');
        if (typeof n !== 'number') return { crews: parsed.crews, error: n };
        parsed.logMaxAgeMs = n;
      } else if (name === '--cap') {
        const n = intValue(value, '--cap');
        if (typeof n !== 'number') return { crews: parsed.crews, error: n };
        parsed.cap = n;
      } else if (name === '--max-agents') {
        const n = intValue(value, '--max-agents');
        if (typeof n !== 'number') return { crews: parsed.crews, error: n };
        parsed.maxAgents = n;
      } else if (name === '--exec-reserve') {
        const n = intValue(value, '--exec-reserve');
        if (typeof n !== 'number') return { crews: parsed.crews, error: n };
        parsed.execReserve = n;
      } else if (name === '--local-queue-hold') {
        const n = intValue(value, '--local-queue-hold');
        if (typeof n !== 'number') return { crews: parsed.crews, error: n };
        parsed.localQueueHoldMs = n;
      } else if (name === '--disk-floor') {
        const n = intValue(value, '--disk-floor');
        if (typeof n !== 'number') return { crews: parsed.crews, error: n };
        parsed.diskFloorBytes = n;
      } else if (name === '--poll-interval') {
        const n = intValue(value, '--poll-interval');
        if (typeof n !== 'number') return { crews: parsed.crews, error: n };
        parsed.pollIntervalMs = n;
      } else if (name === '--work-root') {
        // REPEATABLE — one directory per occurrence. See `ParsedArgs.workRoots`
        // in `src/shift/runtime.ts` for why this accumulates instead of taking
        // a separated list, and `src/agent/workdir.ts` for how this differs
        // from the singular `workRoot` setting.
        (parsed.workRoots ??= []).push(value);
      }
      continue;
    }
    if (raw.startsWith('-')) return { crews: parsed.crews, error: `unknown option '${raw}'` };
    const crew = raw.trim();
    if (crew !== '' && !parsed.crews.includes(crew)) parsed.crews.push(crew);
  }
  if (parsed.all === true && parsed.crews.length > 0) {
    return { crews: parsed.crews, error: '--all cannot be combined with named crews' };
  }
  if (parsed.all !== true && parsed.crews.length === 0) {
    return { crews: parsed.crews, error: 'name at least one crew or pass --all to serve every crew' };
  }
  parsed.serveCrews = parsed.all === true ? [] : parsed.crews;
  return parsed;
}

function resolveBaseStateDir(flag: string | undefined): { stateDir?: string; pinned?: boolean; error?: string } {
  const env = process.env;
  let settingsStateDir: string | undefined;
  if (flag === undefined && (env['OWENLOOP_STATE_DIR'] === undefined || env['OWENLOOP_STATE_DIR']?.trim() === '')) {
    try {
      settingsStateDir = loadSettings(env).stateDir;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  const override = resolveStateDirOverride(flag, env, settingsStateDir);
  try {
    const stateDir = resolveStateDir(env, override);
    return { stateDir, pinned: override !== undefined };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function resolveSocketPath(flag: string | undefined): { path?: string; error?: string } {
  const resolved = resolveBaseStateDir(flag);
  if (resolved.error !== undefined || resolved.stateDir === undefined) {
    return { error: resolved.error };
  }
  return { path: shiftSocketPath(resolved.stateDir) };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function shiftDaemonClientPlatformError(
  command: ShiftClientCommand,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  try {
    assertShiftDaemonPlatform(platform);
    return undefined;
  } catch (error) {
    return `owenloop shift ${command}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function rejectUnsupportedDaemonClient(command: ShiftClientCommand): boolean {
  const error = shiftDaemonClientPlatformError(command);
  if (error === undefined) return false;
  process.stderr.write(`${error}\n`);
  return true;
}

async function runList(args: string[]): Promise<number> {
  const parsed = parseStateDirArgs(args);
  if (parsed.error !== undefined) {
    process.stderr.write(`owenloop shift list: ${parsed.error}\n`);
    usage();
    return 2;
  }
  if (rejectUnsupportedDaemonClient('list')) return 1;
  const resolved = resolveBaseStateDir(parsed.stateDir);
  if (resolved.error !== undefined || resolved.stateDir === undefined) {
    process.stderr.write(`owenloop shift list: ${resolved.error ?? 'cannot resolve state directory'}\n`);
    return 1;
  }
  try {
    const active = await discoverActiveShifts(resolved.stateDir);
    printJson({
      shifts: active.map((entry) => ({
        ...entry.status,
        scope_all: entry.status.serve_crews.length === 0,
      })),
    });
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runNext(args: string[]): Promise<number> {
  const parsed = parseNextArgs(args);
  if (parsed.error !== undefined) {
    process.stderr.write(`owenloop shift next: ${parsed.error}\n`);
    usage();
    return 2;
  }
  if (rejectUnsupportedDaemonClient('next')) return 1;
  const resolved = resolveBaseStateDir(parsed.stateDir);
  if (resolved.error !== undefined || resolved.stateDir === undefined) {
    process.stderr.write(`owenloop shift next: ${resolved.error ?? 'cannot resolve state directory'}\n`);
    return 1;
  }
  const target = await resolveShiftTarget(resolved.stateDir, {
    ...(resolved.pinned === true ? { directStateDir: resolved.stateDir } : {}),
    selector: parsed.shift,
    command: 'next',
  });
  if (target.kind === 'ambiguous' || target.kind === 'not-found') {
    process.stderr.write(`${target.message}\n`);
    return 1;
  }
  if (target.kind === 'none') {
    process.stderr.write(`${noDaemonMessage(target.fallbackSocketPath)}\n`);
    return 1;
  }
  const socketPath = target.kind === 'direct' ? target.socketPath : target.shift.socketPath;
  try {
    const response = await requestShift(socketPath, {
      op: 'next',
      wait_ms: parsed.waitMs,
      ...(parsed.workflow !== undefined ? { workflow: parsed.workflow } : {}),
    });
    if (isShiftError(response)) {
      process.stderr.write(`${response.error}\n`);
      return 1;
    }
    printJson(response);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runStatus(args: string[]): Promise<number> {
  const parsed = parseTargetArgs(args, { allowPositionalShift: true });
  if (parsed.error !== undefined) {
    process.stderr.write(`owenloop shift status: ${parsed.error}\n`);
    usage();
    return 2;
  }
  if (rejectUnsupportedDaemonClient('status')) return 1;
  const resolved = resolveBaseStateDir(parsed.stateDir);
  if (resolved.error !== undefined || resolved.stateDir === undefined) {
    process.stderr.write(`owenloop shift status: ${resolved.error ?? 'cannot resolve state directory'}\n`);
    return 1;
  }
  const target = await resolveShiftTarget(resolved.stateDir, {
    ...(resolved.pinned === true ? { directStateDir: resolved.stateDir } : {}),
    selector: parsed.shift,
    command: 'status',
  });
  if (target.kind === 'ambiguous' || target.kind === 'not-found') {
    process.stderr.write(`${target.message}\n`);
    return 1;
  }
  if (target.kind === 'none') {
    printJson({ status: 'no daemon', socket: target.fallbackSocketPath });
    return 0;
  }
  if (target.kind === 'found') {
    printJson(target.shift.status);
    return 0;
  }
  try {
    const response = await requestShift(target.socketPath, { op: 'status' });
    if (isShiftError(response)) {
      process.stderr.write(`${response.error}\n`);
      return 1;
    }
    printJson(response);
    return 0;
  } catch (error) {
    if (error instanceof ShiftClientError && error.absent) {
      printJson({ status: 'no daemon', socket: target.socketPath });
      return 0;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runCrewEdit(verb: 'add' | 'remove', args: string[]): Promise<number> {
  const parsed = parseCrewEditArgs(args, verb);
  if (parsed.error !== undefined) {
    process.stderr.write(`owenloop shift ${verb}: ${parsed.error}\n`);
    usage();
    return 2;
  }
  if (rejectUnsupportedDaemonClient(verb)) return 1;
  const resolved = resolveBaseStateDir(parsed.stateDir);
  if (resolved.error !== undefined || resolved.stateDir === undefined) {
    process.stderr.write(`owenloop shift ${verb}: ${resolved.error ?? 'cannot resolve state directory'}\n`);
    return 1;
  }
  const target = await resolveShiftTarget(resolved.stateDir, {
    ...(resolved.pinned === true ? { directStateDir: resolved.stateDir } : {}),
    selector: parsed.shift,
    command: verb,
  });
  if (target.kind === 'ambiguous' || target.kind === 'not-found') {
    process.stderr.write(`${target.message}\n`);
    return 1;
  }
  if (target.kind === 'none') {
    process.stderr.write(`${noDaemonMessage(target.fallbackSocketPath)}\n`);
    return 1;
  }
  const socketPath = target.kind === 'direct' ? target.socketPath : target.shift.socketPath;
  const op = verb === 'add' ? 'add_crews' : 'remove_crews';
  try {
    const response = await requestShift(socketPath, { op, crews: parsed.crews });
    if (isShiftError(response)) {
      const legacyHint = response.error === `unknown operation '${op}'`
        ? " (the running shift daemon is an older version — restart it with 'owenloop shift end' and 'owenloop shift start <crew...>')"
        : '';
      process.stderr.write(`${response.error}${legacyHint}\n`);
      return 1;
    }
    printJson(response);
    return 0;
  } catch (error) {
    if (error instanceof ShiftClientError && error.absent) {
      process.stderr.write(`${noDaemonMessage(socketPath)}\n`);
      return 1;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runEnd(args: string[]): Promise<number> {
  const parsed = parseTargetArgs(args, { allowPositionalShift: true });
  if (parsed.error !== undefined) {
    process.stderr.write(`owenloop shift end: ${parsed.error}\n`);
    usage();
    return 2;
  }
  if (rejectUnsupportedDaemonClient('end')) return 1;
  const resolved = resolveBaseStateDir(parsed.stateDir);
  if (resolved.error !== undefined || resolved.stateDir === undefined) {
    process.stderr.write(`owenloop shift end: ${resolved.error ?? 'cannot resolve state directory'}\n`);
    return 1;
  }
  const target = await resolveShiftTarget(resolved.stateDir, {
    ...(resolved.pinned === true ? { directStateDir: resolved.stateDir } : {}),
    selector: parsed.shift,
    command: 'end',
  });
  if (target.kind === 'ambiguous' || target.kind === 'not-found') {
    process.stderr.write(`${target.message}\n`);
    return 1;
  }
  if (target.kind === 'none') {
    process.stderr.write(`${noDaemonMessage(target.fallbackSocketPath)}\n`);
    return 1;
  }
  const socketPath = target.kind === 'direct' ? target.socketPath : target.shift.socketPath;
  try {
    const response = await requestShift(socketPath, { op: 'end' });
    if (isShiftError(response)) {
      process.stderr.write(`${response.error}\n`);
      return 1;
    }
    printJson(response);
    return 0;
  } catch (error) {
    if (error instanceof ShiftClientError && error.absent) {
      process.stderr.write(`${noDaemonMessage(socketPath)}\n`);
      return 1;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export async function run(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    usage();
    return command === undefined ? 2 : 0;
  }
  if (command === 'start') {
    const parsed = parseStartArgs(rest);
    if (parsed.error !== undefined) {
      process.stderr.write(`owenloop shift start: ${parsed.error}\n`);
      usage();
      return 2;
    }
    return runShiftRuntime(parsed, {
      daemon: true,
      managedStateDir: parsed.stateDir === undefined,
      role: 'shift',
    });
  }
  if (command === 'list') return runList(rest);
  if (command === 'status') return runStatus(rest);
  if (command === 'add') return runCrewEdit('add', rest);
  if (command === 'remove') return runCrewEdit('remove', rest);
  if (command === 'next') return runNext(rest);
  if (command === 'end') return runEnd(rest);
  process.stderr.write(`owenloop shift: unknown command '${command}'\n`);
  usage();
  return 2;
}

export { parseStartArgs, resolveSocketPath };
