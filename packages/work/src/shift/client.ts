/**
 * Thin client for the local shift daemon's one-request-per-connection socket.
 */
import { createConnection } from 'node:net';
import { join } from 'node:path';

import {
  DEFAULT_NEXT_WAIT_MS,
  MAX_REQUEST_LINE_BYTES,
  MAX_RESPONSE_LINE_BYTES,
  NO_DAEMON_SUFFIX,
  SHIFT_SOCKET_NAME,
  type ShiftRequest,
  type ShiftResponse,
} from './protocol.ts';
import { shiftSocketAddress } from './socket-address.ts';

export interface ShiftClientErrorOptions {
  absent?: boolean;
  code?: string;
}

export class ShiftClientError extends Error {
  readonly absent: boolean;
  readonly code: string | undefined;

  constructor(message: string, opts: ShiftClientErrorOptions = {}) {
    super(message);
    this.name = 'ShiftClientError';
    this.absent = opts.absent ?? false;
    this.code = opts.code;
  }
}

export function shiftSocketPath(stateDir: string): string {
  return join(stateDir, SHIFT_SOCKET_NAME);
}

export function noDaemonMessage(socketPath: string): string {
  return `no shift daemon at ${socketPath}${NO_DAEMON_SUFFIX}`;
}

export interface RequestShiftOptions {
  /** Optional total timeout in ms for discovery/control probes. Omit for long-polling `next`. */
  timeoutMs?: number;
}

/** Send one request and parse the daemon's one-line response. */
export function requestShift(
  socketPath: string,
  request: ShiftRequest,
  options: RequestShiftOptions = {},
): Promise<ShiftResponse> {
  return new Promise<ShiftResponse>((resolve, reject) => {
    const socket = createConnection(shiftSocketAddress(socketPath));
    let settled = false;
    let buffer = Buffer.alloc(0);
    let timer: NodeJS.Timeout | undefined;

    const cleanupTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const fail = (error: ShiftClientError): void => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      socket.destroy();
      reject(error);
    };

    if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(new ShiftClientError(`shift daemon at ${socketPath} timed out after ${options.timeoutMs}ms`, { code: 'ETIMEDOUT' }));
      }, options.timeoutMs);
    }

    socket.once('connect', () => {
      const line = Buffer.from(`${JSON.stringify(request)}\n`, 'utf8');
      if (line.length > MAX_REQUEST_LINE_BYTES) {
        fail(new ShiftClientError('request is too large', { code: 'EMSGSIZE' }));
        return;
      }
      socket.write(line);
    });

    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_RESPONSE_LINE_BYTES) {
        fail(new ShiftClientError('daemon response is too large', { code: 'EMSGSIZE' }));
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      const raw = buffer.subarray(0, newline).toString('utf8');
      settled = true;
      cleanupTimer();
      socket.destroy();
      try {
        resolve(JSON.parse(raw) as ShiftResponse);
      } catch {
        reject(new ShiftClientError('daemon returned malformed JSON'));
      }
    });

    socket.once('error', (error: NodeJS.ErrnoException) => {
      const code = error.code;
      const absent = code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK' || code === 'EPIPE';
      fail(new ShiftClientError(absent ? noDaemonMessage(socketPath) : error.message, { absent, code }));
    });

    socket.once('close', () => {
      if (!settled) fail(new ShiftClientError('shift daemon closed the connection before replying'));
    });
  });
}

export interface ParsedNextArgs {
  waitMs: number;
  shift?: string;
  stateDir?: string;
  workflow?: string;
  error?: string;
}

export function parseNextArgs(args: string[]): ParsedNextArgs {
  let waitMs = DEFAULT_NEXT_WAIT_MS;
  let shift: string | undefined;
  let stateDir: string | undefined;
  let workflow: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    const readValue = (): string | undefined => {
      const eq = raw.indexOf('=');
      if (eq !== -1) return raw.slice(eq + 1);
      i++;
      return args[i];
    };
    if (name === '--wait') {
      const value = readValue();
      if (value === undefined || value.trim() === '') return { waitMs, error: 'missing value for --wait' };
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds < 0) return { waitMs, error: `--wait must be a finite non-negative number of seconds, got '${value}'` };
      waitMs = seconds * 1000;
    } else if (name === '--shift') {
      const value = readValue();
      if (value === undefined || value.trim() === '' || (!raw.includes('=') && value.startsWith('--'))) {
        return { waitMs, error: 'missing value for --shift' };
      }
      if (shift !== undefined) return { waitMs, error: '--shift may only be supplied once' };
      shift = value.trim();
    } else if (name === '--state-dir') {
      const value = readValue();
      if (value === undefined || value.trim() === '' || (!raw.includes('=') && value.startsWith('--'))) {
        return { waitMs, error: 'missing value for --state-dir' };
      }
      stateDir = value;
    } else if (name === '--workflow') {
      const value = readValue();
      if (value === undefined || value.trim() === '' || (!raw.includes('=') && value.startsWith('--'))) {
        return { waitMs, error: 'missing value for --workflow' };
      }
      if (workflow !== undefined) return { waitMs, error: '--workflow may only be supplied once' };
      workflow = value.trim();
    } else {
      return { waitMs, error: `unknown option '${raw}'` };
    }
  }
  if (shift !== undefined && stateDir !== undefined) {
    return { waitMs, error: '--shift cannot be combined with --state-dir' };
  }
  return {
    waitMs,
    ...(shift !== undefined ? { shift } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
  };
}

export interface ParsedTargetArgs {
  shift?: string;
  stateDir?: string;
  error?: string;
}

export function parseTargetArgs(args: string[], options: { allowPositionalShift?: boolean } = {}): ParsedTargetArgs {
  let shift: string | undefined;
  let positionalShift: string | undefined;
  let stateDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    const readValue = (): string | undefined => {
      const eq = raw.indexOf('=');
      if (eq !== -1) return raw.slice(eq + 1);
      i++;
      return args[i];
    };
    if (name === '--shift') {
      const value = readValue();
      if (value === undefined || value.trim() === '' || (!raw.includes('=') && value.startsWith('--'))) {
        return { error: 'missing value for --shift' };
      }
      if (shift !== undefined) return { error: '--shift may only be supplied once' };
      shift = value.trim();
    } else if (name === '--state-dir') {
      const value = readValue();
      if (value === undefined || value.trim() === '' || (!raw.includes('=') && value.startsWith('--'))) {
        return { error: 'missing value for --state-dir' };
      }
      stateDir = value;
    } else if (raw.startsWith('-')) {
      return { error: `unknown option '${raw}'` };
    } else if (options.allowPositionalShift === true) {
      const trimmed = raw.trim();
      if (trimmed === '') return { error: 'shift selector must be non-empty' };
      if (positionalShift !== undefined) return { error: `unexpected extra argument '${raw}'` };
      positionalShift = trimmed;
    } else {
      return { error: `unknown option '${raw}'` };
    }
  }
  if (shift !== undefined && positionalShift !== undefined) {
    return { error: 'specify the shift either positionally or with --shift, not both' };
  }
  const resolvedShift = shift ?? positionalShift;
  if (resolvedShift !== undefined && stateDir !== undefined) {
    return { error: '--shift cannot be combined with --state-dir' };
  }
  return {
    ...(resolvedShift !== undefined ? { shift: resolvedShift } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
  };
}

export interface ParsedCrewEditArgs {
  crews: string[];
  shift?: string;
  stateDir?: string;
  error?: string;
}

export function parseCrewEditArgs(args: string[], verb: 'add' | 'remove'): ParsedCrewEditArgs {
  const crews: string[] = [];
  let shift: string | undefined;
  let stateDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    const readValue = (): string | undefined => {
      const eq = raw.indexOf('=');
      if (eq !== -1) return raw.slice(eq + 1);
      i++;
      return args[i];
    };
    if (name === '--shift') {
      const value = readValue();
      if (value === undefined || value.trim() === '' || (!raw.includes('=') && value.startsWith('--'))) {
        return { crews, error: 'missing value for --shift' };
      }
      if (shift !== undefined) return { crews, error: '--shift may only be supplied once' };
      shift = value.trim();
    } else if (name === '--state-dir') {
      const value = readValue();
      if (value === undefined || value.trim() === '' || (!raw.includes('=') && value.startsWith('--'))) {
        return { crews, error: 'missing value for --state-dir' };
      }
      stateDir = value;
    } else if (raw.startsWith('-')) {
      return { crews, error: `unknown option '${raw}'` };
    } else {
      const crew = raw.trim();
      if (crew === '') return { crews, error: 'crew name must be non-empty' };
      if (!crews.includes(crew)) crews.push(crew);
    }
  }
  if (shift !== undefined && stateDir !== undefined) {
    return { crews, error: '--shift cannot be combined with --state-dir' };
  }
  if (crews.length === 0) {
    return { crews, error: `name at least one crew to ${verb}` };
  }
  return {
    crews,
    ...(shift !== undefined ? { shift } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
  };
}

export function parseStateDirArgs(args: string[]): { stateDir?: string; error?: string } {
  let stateDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const name = raw.startsWith('--') && raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    if (name !== '--state-dir') return { error: `unknown option '${raw}'` };
    const eq = raw.indexOf('=');
    const value = eq !== -1 ? raw.slice(eq + 1) : args[++i];
    if (value === undefined || value.trim() === '' || (eq === -1 && value.startsWith('--'))) {
      return { error: 'missing value for --state-dir' };
    }
    stateDir = value;
  }
  return { ...(stateDir !== undefined ? { stateDir } : {}) };
}
