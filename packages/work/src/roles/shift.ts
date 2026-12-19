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
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { loadSettings } from '../settings/settings.ts';
import { hostManagedShiftsRoot, listManagedStateDirs, resolveStateDir } from '../shift/state.ts';
import { resolveShiftLogDir, runLogFile, shiftLogFile } from '../shift/logretention.ts';
import { DEFAULT_SHIFT_LOG_MAX_BACKUPS } from '../shift/logsink.ts';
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
import {
  discoverActiveShifts,
  formatShiftChoices,
  matchShiftSelector,
  resolveShiftTarget,
} from '../shift/registry.ts';
import { normalizeScopes, validateScopeValue } from '../shift/scopes.ts';
import { isShiftError } from '../shift/protocol.ts';

interface StartArgs extends ParsedArgs {
  all?: boolean;
  crews: string[];
}

export type ShiftClientCommand = 'list' | 'status' | 'add' | 'remove' | 'next' | 'end';

function usage(): void {
  process.stderr.write(
    'usage: owenloop shift start <crew...> [--all] [--scope <scope>]... [--serve-commands] [--origin <url>] [--as <account>] [--name <n>]\n' +
      '                              [--cap <n>] [--max-agents <n>] [--exec-reserve <n>] [--local-queue-hold <ms>] [--poll-interval <ms>] [--once]\n' +
      '                              [--cache-dir <p>] [--state-dir <p>]\n' +
      '                              [--workflow <id>] [--log-dir <p>] [--log-max-age <ms>]\n' +
      '                              [--work-root <dir>]...   restrict this shift to these directories\n' +
      '       owenloop shift list [--state-dir <p>]\n' +
      '       owenloop shift status [<name|id>] [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift add <crew...> [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift remove <crew...> [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift next [--wait <seconds>] [--workflow <id>] [--shift <name|id>] [--state-dir <p>]\n' +
      '       owenloop shift logs [--shift <name|id>] [--run <run_id>] [--workflow <wf>] [--tail|--lines <n>] [--follow|-f] [--state-dir <p>] [--log-dir <p>]\n' +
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
    '--origin', '--as', '--name', '--scope', '--cap', '--max-agents', '--exec-reserve', '--local-queue-hold', '--poll-interval',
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
      } else if (name === '--scope') {
        const checked = validateScopeValue(value);
        if (!checked.ok) return { crews: parsed.crews, error: `invalid --scope value: ${checked.error}` };
        parsed.serveScopes = normalizeScopes([...(parsed.serveScopes ?? []), checked.value]);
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

const DEFAULT_LOGS_TAIL = 50;
const DEFAULT_LOGS_POLL_MS = 200;
const LOG_READ_CHUNK_BYTES = 64 * 1024;
const INITIAL_TAIL_MAX_SCAN_BYTES = 4 * 1024 * 1024;

export interface ParsedLogsArgs {
  shift?: string;
  run?: string;
  workflow?: string;
  tail: number;
  follow: boolean;
  stateDir?: string;
  logDir?: string;
  error?: string;
}

export function parseLogsArgs(args: string[]): ParsedLogsArgs {
  const parsed: ParsedLogsArgs = { tail: DEFAULT_LOGS_TAIL, follow: false };
  const valueFlags = new Set(['--shift', '--run', '--workflow', '--tail', '--lines', '--state-dir', '--log-dir']);
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    if (raw === '-f' || raw === '--follow') {
      parsed.follow = true;
      continue;
    }
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name === '--follow') {
      return { ...parsed, error: '--follow takes no value' };
    }
    if (valueFlags.has(name)) {
      const eq = raw.indexOf('=');
      const value = eq !== -1 ? raw.slice(eq + 1) : args[++i];
      if (value === undefined || value.trim() === '' || (eq === -1 && value.startsWith('--'))) {
        return { ...parsed, error: `missing value for ${name}` };
      }
      if (name === '--shift') parsed.shift = value.trim();
      else if (name === '--run') parsed.run = value.trim();
      else if (name === '--workflow') parsed.workflow = value.trim();
      else if (name === '--state-dir') parsed.stateDir = value;
      else if (name === '--log-dir') parsed.logDir = value;
      else if (name === '--tail' || name === '--lines') {
        const n = intValue(value, name);
        if (typeof n !== 'number') return { ...parsed, error: n };
        parsed.tail = n;
      }
      continue;
    }
    return { ...parsed, error: `unknown option '${raw}'` };
  }
  return parsed;
}

export interface ShiftLogsDeps {
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  signal?: AbortSignal;
  pollMs?: number;
}

function matchesShiftLogLine(
  line: string,
  parsed: ParsedLogsArgs,
  shiftAliases?: ReadonlySet<string>,
): boolean {
  if (parsed.run !== undefined) return true;
  if (parsed.workflow === undefined && parsed.shift === undefined) return true;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return false;
  const record = obj as Record<string, unknown>;
  if (parsed.workflow !== undefined && record['workflow'] !== parsed.workflow) return false;
  if (parsed.shift !== undefined) {
    const shiftVal = typeof record['shift'] === 'string' ? record['shift'] : undefined;
    const shiftIdVal = typeof record['shiftId'] === 'string' ? record['shiftId'] : undefined;
    if (shiftAliases !== undefined && shiftAliases.size > 0) {
      if (
        (shiftVal === undefined || !shiftAliases.has(shiftVal)) &&
        (shiftIdVal === undefined || !shiftAliases.has(shiftIdVal))
      ) {
        return false;
      }
    } else if (shiftVal !== parsed.shift && shiftIdVal !== parsed.shift) {
      return false;
    }
  }
  return true;
}

/**
 * Read up to the last `parsed.tail` matching lines from an already-opened fd
 * by walking backwards in 64 KiB chunks (bounded at 4 MiB) so large `<run>.log`
 * files are never loaded whole into RAM. Drops any partial first line when
 * scanning stopped mid-file, keeping UTF-8 scalar boundaries intact.
 */
function readBoundedTailLines(
  fd: number,
  fileSize: number,
  parsed: ParsedLogsArgs,
  maxScanBytes: number = INITIAL_TAIL_MAX_SCAN_BYTES,
  shiftAliases?: ReadonlySet<string>,
): string[] {
  if (parsed.tail === 0 || fileSize <= 0) return [];
  const hasFilter = parsed.run === undefined && (parsed.workflow !== undefined || parsed.shift !== undefined);
  const minPos = Math.max(0, fileSize - maxScanBytes);
  const chunks: Buffer[] = [];
  let pos = fileSize;
  let newlinesSeen = 0;

  while (pos > minPos) {
    const readSize = Math.min(LOG_READ_CHUNK_BYTES, pos - minPos);
    const nextPos = pos - readSize;
    const chunk = Buffer.allocUnsafe(readSize);
    const bytesRead = readSync(fd, chunk, 0, readSize, nextPos);
    if (bytesRead <= 0) break;
    const slice = bytesRead === readSize ? chunk : chunk.subarray(0, bytesRead);
    chunks.push(slice);
    pos = nextPos;
    if (!hasFilter) {
      for (let i = 0; i < slice.length; i++) {
        if (slice[i] === 0x0a) newlinesSeen++;
      }
      // Once we have seen at least `tail + 1` newlines (plus a leading boundary),
      // we have all `tail` complete lines without reading any further back.
      if (newlinesSeen >= parsed.tail + 2) break;
    }
  }

  chunks.reverse();
  let combined = Buffer.concat(chunks);
  // If we started mid-file, discard bytes up through the first `\n` (ASCII 0x0a)
  // so we never start mid-line or mid-UTF-8 multi-byte scalar.
  if (pos > 0) {
    const firstNl = combined.indexOf(0x0a);
    combined = firstNl === -1 ? Buffer.alloc(0) : combined.subarray(firstNl + 1);
  }
  const lines = combined.toString('utf8').split(/\r?\n/u);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const matched = lines.filter((line) => line !== '' && matchesShiftLogLine(line, parsed, shiftAliases));
  return matched.slice(-parsed.tail);
}

function isInsideDir(parentDir: string, candidateDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidateDir));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function shiftLogOrBackupExists(dir: string): boolean {
  const base = shiftLogFile(dir);
  if (existsSync(base)) return true;
  for (let i = 1; i <= DEFAULT_SHIFT_LOG_MAX_BACKUPS; i++) {
    if (existsSync(`${base}.${i}`)) return true;
  }
  return false;
}

function newestShiftLogMtime(dir: string): number {
  const base = shiftLogFile(dir);
  const paths = [base];
  for (let i = 1; i <= DEFAULT_SHIFT_LOG_MAX_BACKUPS; i++) {
    paths.push(`${base}.${i}`);
  }
  let newest = -1;
  for (const p of paths) {
    try {
      const mtime = statSync(p).mtimeMs;
      if (mtime > newest) newest = mtime;
    } catch {
      // ignore missing backup
    }
  }
  return newest;
}

function dirHasMatchingShiftLog(dir: string, selector: string): boolean {
  const probeParsed: ParsedLogsArgs = { shift: selector, tail: 1, follow: false };
  const base = shiftLogFile(dir);
  const paths = [base];
  for (let i = 1; i <= DEFAULT_SHIFT_LOG_MAX_BACKUPS; i++) {
    paths.push(`${base}.${i}`);
  }
  for (const p of paths) {
    let fd: number | undefined;
    try {
      fd = openSync(p, 'r');
      const st = fstatSync(fd);
      if (readBoundedTailLines(fd, st.size, probeParsed, INITIAL_TAIL_MAX_SCAN_BYTES).length > 0) {
        return true;
      }
    } catch {
      // ignore ENOENT or unreadable file
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
  return false;
}

function readRotatedShiftBackups(
  targetPath: string,
  needed: number,
  parsed: ParsedLogsArgs,
  shiftAliases?: ReadonlySet<string>,
): { lines: string[]; anyFound: boolean } {
  const olderChunks: string[][] = [];
  let collected = 0;
  let anyFound = false;
  for (let i = 1; i <= DEFAULT_SHIFT_LOG_MAX_BACKUPS; i++) {
    const backupPath = `${targetPath}.${i}`;
    let backupFd: number | undefined;
    try {
      backupFd = openSync(backupPath, 'r');
      const st = fstatSync(backupFd);
      anyFound = true;
      if (collected < needed) {
        const lines = readBoundedTailLines(
          backupFd,
          st.size,
          { ...parsed, tail: needed - collected },
          INITIAL_TAIL_MAX_SCAN_BYTES,
          shiftAliases,
        );
        if (lines.length > 0) {
          olderChunks.push(lines);
          collected += lines.length;
        }
      }
    } catch {
      // Missing or rotated-away backup is normal.
    } finally {
      if (backupFd !== undefined) {
        try {
          closeSync(backupFd);
        } catch {
          // ignore
        }
      }
    }
    if (anyFound && collected >= needed) break;
  }
  olderChunks.reverse();
  return { lines: olderChunks.flat(), anyFound };
}

async function resolveShiftScopedLogDir(
  baseStateDir: string,
  parsed: ParsedLogsArgs,
): Promise<{ logDir?: string; shiftAliases?: Set<string>; error?: string }> {
  const hostRoot = hostManagedShiftsRoot(baseStateDir);
  if (parsed.shift !== undefined) {
    // 1. Live shift discovery across base, standalone (<base>/s/*), and host-managed (<base>/h/*).
    try {
      const active = await discoverActiveShifts(baseStateDir, { includeHostManaged: true });
      const matches = matchShiftSelector(active, parsed.shift);
      if (matches.length > 1) {
        return {
          error:
            `owenloop shift logs: '${parsed.shift}' matches multiple shifts — specify the full name or shift id:\n` +
            formatShiftChoices(matches),
        };
      }
      if (matches.length === 1) {
        const matched = matches[0]!;
        const shiftAliases = new Set<string>([parsed.shift, matched.status.name]);
        if (matched.status.shift_id !== undefined) shiftAliases.add(matched.status.shift_id);
        const hasTarget = parsed.run !== undefined
          ? existsSync(runLogFile(matched.stateDir, parsed.run))
          : shiftLogOrBackupExists(matched.stateDir);
        if (hasTarget || isInsideDir(hostRoot, matched.stateDir)) {
          return { logDir: matched.stateDir, shiftAliases };
        }
        return { logDir: baseStateDir, shiftAliases };
      }
    } catch {
      // Fall through to filesystem directory discovery.
    }

    // 2. Offline / postmortem directory discovery across base, s/*, and h/*.
    const candidates = listManagedStateDirs(baseStateDir);
    if (parsed.run !== undefined) {
      const withRunLog = candidates.filter((dir) => existsSync(runLogFile(dir, parsed.run!)));
      const matchingShiftAndRun = withRunLog.find((dir) => dirHasMatchingShiftLog(dir, parsed.shift!));
      if (matchingShiftAndRun !== undefined) return { logDir: matchingShiftAndRun };
      if (withRunLog.length > 0) return { logDir: withRunLog[0]! };
    } else {
      let bestDir: string | undefined;
      let bestMtime = -Infinity;
      let bestIsSubdir = false;
      const baseResolved = resolve(baseStateDir);
      for (const dir of candidates) {
        if (!dirHasMatchingShiftLog(dir, parsed.shift)) continue;
        const mtime = newestShiftLogMtime(dir);
        const isSubdir = resolve(dir) !== baseResolved;
        if (
          bestDir === undefined ||
          mtime > bestMtime ||
          (mtime === bestMtime && isSubdir && !bestIsSubdir)
        ) {
          bestDir = dir;
          bestMtime = mtime;
          bestIsSubdir = isSubdir;
        }
      }
      if (bestDir !== undefined) return { logDir: bestDir };
    }
    return { logDir: baseStateDir };
  }

  if (parsed.run !== undefined && !existsSync(runLogFile(baseStateDir, parsed.run))) {
    for (const dir of listManagedStateDirs(baseStateDir)) {
      if (existsSync(runLogFile(dir, parsed.run))) {
        return { logDir: dir };
      }
    }
  }
  return { logDir: baseStateDir };
}

export async function runLogs(args: string[], deps: ShiftLogsDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string): void => void process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const env = deps.env ?? process.env;
  const parsed = parseLogsArgs(args);
  if (parsed.error !== undefined) {
    err(`owenloop shift logs: ${parsed.error}`);
    usage();
    return 2;
  }

  let settingsStateDir: string | undefined;
  let settingsLogDir: string | undefined;
  try {
    const settings = loadSettings(env);
    settingsStateDir = settings.stateDir;
    settingsLogDir = settings.shiftLogDir;
  } catch (error) {
    if (parsed.logDir === undefined) {
      err(`owenloop shift logs: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  let logDir: string;
  let shiftAliases: Set<string> | undefined;
  try {
    if (parsed.logDir !== undefined) {
      logDir = resolveShiftLogDir(parsed.logDir, env, settingsLogDir, '.');
    } else {
      const stateDirOverride = resolveStateDirOverride(parsed.stateDir, env, settingsStateDir);
      const baseStateDir = resolveStateDir(env, stateDirOverride);
      const explicitEnvOrSettingsLogDir =
        (env['OWENLOOP_SHIFT_LOG_DIR'] !== undefined && env['OWENLOOP_SHIFT_LOG_DIR'].trim() !== '') ||
        (settingsLogDir !== undefined && settingsLogDir.trim() !== '');
      if (explicitEnvOrSettingsLogDir) {
        logDir = resolveShiftLogDir(undefined, env, settingsLogDir, baseStateDir);
      } else {
        const resolved = await resolveShiftScopedLogDir(baseStateDir, parsed);
        if (resolved.error !== undefined || resolved.logDir === undefined) {
          err(resolved.error ?? 'owenloop shift logs: cannot resolve log directory');
          return 1;
        }
        logDir = resolved.logDir;
        shiftAliases = resolved.shiftAliases;
      }
    }
  } catch (error) {
    err(`owenloop shift logs: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const targetPath = parsed.run !== undefined
    ? runLogFile(logDir, parsed.run)
    : shiftLogFile(logDir);

  let fileDev: number | bigint | undefined;
  let fileIno: number | bigint | undefined;
  let offset = 0;
  let fileFound = false;
  let initFd: number | undefined;
  try {
    // Open-first (no stat->open TOCTOU): fstat the exact descriptor we read.
    initFd = openSync(targetPath, 'r');
    const st = fstatSync(initFd);
    fileFound = true;
    fileDev = st.dev;
    fileIno = st.ino;
    offset = st.size;
    const activeLines = readBoundedTailLines(initFd, st.size, parsed, INITIAL_TAIL_MAX_SCAN_BYTES, shiftAliases);
    if (parsed.run === undefined && parsed.tail > 0 && activeLines.length < parsed.tail) {
      const older = readRotatedShiftBackups(targetPath, parsed.tail - activeLines.length, parsed, shiftAliases);
      for (const line of [...older.lines, ...activeLines].slice(-parsed.tail)) out(line);
    } else {
      for (const line of activeLines) out(line);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && parsed.run === undefined) {
      const older = readRotatedShiftBackups(targetPath, parsed.tail, parsed, shiftAliases);
      if (older.anyFound) {
        const emitLines = parsed.tail === 0 ? [] : older.lines.slice(-parsed.tail);
        for (const line of emitLines) out(line);
        if (!parsed.follow) return 0;
      } else if (!parsed.follow) {
        err(`owenloop shift logs: log file not found: ${targetPath}`);
        return 1;
      }
    } else if (code !== 'ENOENT' || !parsed.follow) {
      err(
        code === 'ENOENT'
          ? `owenloop shift logs: log file not found: ${targetPath}`
          : `owenloop shift logs: cannot read ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  } finally {
    if (initFd !== undefined) {
      try {
        closeSync(initFd);
      } catch {
        // ignore close error
      }
    }
  }

  if (!parsed.follow) return 0;

  if (!fileFound) {
    err(`owenloop shift logs: waiting for ${targetPath}...`);
  }

  let decoder = new StringDecoder('utf8');
  let partial = '';
  const chunkBuf = Buffer.allocUnsafe(LOG_READ_CHUNK_BYTES);

  const emitCompleteLines = (): void => {
    let nl = partial.indexOf('\n');
    while (nl !== -1) {
      const line = partial.slice(0, nl).replace(/\r$/u, '');
      partial = partial.slice(nl + 1);
      if (line !== '' && matchesShiftLogLine(line, parsed, shiftAliases)) out(line);
      nl = partial.indexOf('\n');
    }
  };

  const resetStreamState = (dev?: number | bigint, ino?: number | bigint): void => {
    fileDev = dev;
    fileIno = ino;
    offset = 0;
    decoder = new StringDecoder('utf8');
    partial = '';
  };

  const drain = (): void => {
    let fd: number | undefined;
    try {
      // Open-first eliminates stat->open TOCTOU; comparing (dev, ino) catches
      // rotation even when the newly created file already grew >= offset bytes.
      fd = openSync(targetPath, 'r');
      const st = fstatSync(fd);
      const rotated =
        fileDev !== undefined &&
        fileIno !== undefined &&
        (st.dev !== fileDev || st.ino !== fileIno);
      if (rotated || st.size < offset) {
        resetStreamState(st.dev, st.ino);
      } else if (fileDev === undefined || fileIno === undefined) {
        fileDev = st.dev;
        fileIno = st.ino;
      }
      while (offset < st.size) {
        const toRead = Math.min(LOG_READ_CHUNK_BYTES, st.size - offset);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        partial += decoder.write(chunkBuf.subarray(0, bytesRead));
        emitCompleteLines();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        resetStreamState(undefined, undefined);
      }
      // File may be mid-rotation; retry on the next tick.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  };

  if (deps.signal?.aborted) return 0;

  return new Promise<number>((resolve) => {
    const timer = setInterval(drain, deps.pollMs ?? DEFAULT_LOGS_POLL_MS);
    const finish = (): void => {
      clearInterval(timer);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      deps.signal?.removeEventListener('abort', finish);
      drain();
      partial += decoder.end();
      emitCompleteLines();
      if (partial !== '') {
        const tailLine = partial.replace(/\r$/u, '');
        if (tailLine !== '' && matchesShiftLogLine(tailLine, parsed, shiftAliases)) out(tailLine);
        partial = '';
      }
      resolve(0);
    };
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    deps.signal?.addEventListener('abort', finish, { once: true });
  });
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
  if (command === 'logs') return runLogs(rest);
  if (command === 'end') return runEnd(rest);
  process.stderr.write(`owenloop shift: unknown command '${command}'\n`);
  usage();
  return 2;
}

export { parseStartArgs, resolveSocketPath };
