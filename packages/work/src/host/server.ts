/**
 * Per-account singleton Unix socket status server and thin client for the
 * Standing Host Supervisor (`owenloop host start|status`).
 *
 * Socket path: `<baseStateDir>/host-<acct6>.sock` where `<acct6>` is the first
 * 6 lowercase hex characters of `sha256(account)`. Short by construction to
 * stay within macOS's 104-byte Unix-domain socket limit.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';

import type { ObservedShiftReport } from '../hub/types.ts';
import { shiftSocketAddress, shiftStartupLockPath } from '../shift/socket-address.ts';

export const MAX_HOST_REQUEST_BYTES = 16 * 1024;
export const MAX_HOST_RESPONSE_BYTES = 512 * 1024;
const REQUEST_IDLE_TIMEOUT_MS = 5_000;

export interface HostStatusResponse {
  account: string;
  origin: string;
  pid: number;
  startedAt: number;
  policyPath: string;
  revision: number;
  shifts: ObservedShiftReport[];
  agentId?: string;
}

export type HostSocketRequest = { op: 'status' };
export type HostSocketResponse = HostStatusResponse | { error: string };

export class HostSocketAlreadyRunningError extends Error {
  readonly socketPath: string;

  constructor(account: string, socketPath: string) {
    super(
      `host supervisor for account '${account}' is already running at ${socketPath}`,
    );
    this.name = 'HostSocketAlreadyRunningError';
    this.socketPath = socketPath;
  }
}

export class HostClientError extends Error {
  readonly absent: boolean;
  readonly code: string | undefined;

  constructor(message: string, opts: { absent?: boolean; code?: string } = {}) {
    super(message);
    this.name = 'HostClientError';
    this.absent = opts.absent ?? false;
    this.code = opts.code;
  }
}

export interface HostStatusServerOptions {
  account: string;
  socketPath: string;
  getStatus: () => HostStatusResponse;
  err?: (line: string) => void;
}

export interface HostStatusServer {
  readonly socketPath: string;
  close(): Promise<void>;
}

interface FileIdentity {
  dev: number;
  ino: number;
  ctimeMs: number;
}

function fileIdentity(stat: Stats): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, ctimeMs: stat.ctimeMs };
}

function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs;
}

function isStaleSocketError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === 'ECONNREFUSED' ||
    code === 'ENOENT' ||
    code === 'ENOTCONN' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT'
  );
}

/** First 6 lowercase hex characters of `sha256(account)`. */
export function deriveAccountId6(account: string): string {
  return createHash('sha256').update(account, 'utf8').digest('hex').slice(0, 6);
}

/** Deterministic per-account host supervisor Unix socket path. */
export function hostSocketPath(baseStateDir: string, account: string): string {
  return join(resolve(baseStateDir), `host-${deriveAccountId6(account)}.sock`);
}

async function probeSocket(path: string): Promise<'active' | 'stale'> {
  return new Promise<'active' | 'stale'>((resolvePromise, reject) => {
    const socket = createConnection(shiftSocketAddress(path));
    let settled = false;
    const finish = (result: 'active' | 'stale'): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(result);
    };
    socket.once('connect', () => finish('active'));
    socket.once('error', (error: unknown) => {
      if (isStaleSocketError(error)) finish('stale');
      else {
        settled = true;
        socket.destroy();
        reject(error);
      }
    });
    socket.setTimeout(250, () => finish('stale'));
  });
}

function unlinkIfSocket(path: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`refusing to remove non-socket path at ${path}`);
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function bindLockServer(lockPath: string): Promise<Server> {
  const server = createServer();
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolvePromise();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(shiftSocketAddress(lockPath));
    });
    try {
      chmodSync(lockPath, 0o600);
    } catch {
      // Best effort on platforms that ignore chmod on Unix sockets.
    }
    return server;
  } catch (error) {
    server.close();
    throw error;
  }
}

async function acquireStartupLock(
  socketPath: string,
  account: string,
): Promise<{ lockPath: string; server: Server; identity: FileIdentity }> {
  const lockPath = shiftStartupLockPath(socketPath);
  const deadline = Date.now() + 3_000;
  for (;;) {
    try {
      const server = await bindLockServer(lockPath);
      const identity = fileIdentity(lstatSync(lockPath));
      return { lockPath, server, identity };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      let stat: Stats;
      try {
        stat = lstatSync(lockPath);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw statError;
      }
      if (!stat.isSocket()) {
        throw new Error(`refusing to overwrite non-socket lock at ${lockPath}`);
      }
      const state = await probeSocket(lockPath);
      if (state === 'stale') {
        unlinkIfSocket(lockPath);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new HostSocketAlreadyRunningError(account, socketPath);
      }
      await new Promise<void>((r) => setTimeout(r, 30));
    }
  }
}

async function releaseStartupLock(lock: {
  lockPath: string;
  server: Server;
  identity: FileIdentity;
}): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    lock.server.close(() => resolvePromise());
  });
  try {
    const stat = lstatSync(lock.lockPath);
    if (stat.isSocket() && sameFileIdentity(fileIdentity(stat), lock.identity)) {
      unlinkSync(lock.lockPath);
    }
  } catch {
    // Already removed.
  }
}

/**
 * Bind the per-account singleton Unix socket status server.
 * Refuses to bind if another live host supervisor already owns the socket.
 * Automatically unlinks a stale (ECONNREFUSED) socket file.
 */
export async function startHostStatusServer(
  options: HostStatusServerOptions,
): Promise<HostStatusServer> {
  const { account, socketPath, getStatus } = options;
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  // Validate socket address length up front.
  shiftSocketAddress(socketPath);
  shiftSocketAddress(shiftStartupLockPath(socketPath));

  const lock = await acquireStartupLock(socketPath, account);
  const connections = new Set<Socket>();
  let server: Server | undefined;
  let boundIdentity: FileIdentity | undefined;

  try {
    // Probe any existing socket at `socketPath`.
    let existingStat: Stats | undefined;
    try {
      existingStat = lstatSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (existingStat !== undefined) {
      if (!existingStat.isSocket()) {
        throw new Error(`refusing to replace non-socket file at ${socketPath}`);
      }
      const probe = await probeSocket(socketPath);
      if (probe === 'active') {
        throw new HostSocketAlreadyRunningError(account, socketPath);
      }
      unlinkIfSocket(socketPath);
    }

    const srv = createServer((socket) => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
      socket.setTimeout(REQUEST_IDLE_TIMEOUT_MS, () => {
        socket.destroy();
      });

      let buf = Buffer.alloc(0);
      let handled = false;
      const respond = (payload: HostSocketResponse): void => {
        if (handled) return;
        handled = true;
        try {
          socket.end(`${JSON.stringify(payload)}\n`);
        } catch {
          socket.destroy();
        }
      };

      socket.on('data', (chunk: Buffer) => {
        if (handled) return;
        buf = Buffer.concat([buf, chunk]);
        if (buf.length > MAX_HOST_REQUEST_BYTES) {
          respond({ error: 'request line exceeds limit' });
          return;
        }
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          respond({ error: 'malformed JSON request' });
          return;
        }
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          Array.isArray(parsed) ||
          (parsed as { op?: unknown }).op !== 'status'
        ) {
          respond({ error: 'unsupported op; expected {"op":"status"}' });
          return;
        }
        try {
          respond(getStatus());
        } catch (error) {
          respond({ error: error instanceof Error ? error.message : String(error) });
        }
      });

      socket.on('error', () => {
        socket.destroy();
      });
    });

    await new Promise<void>((resolvePromise, reject) => {
      const onError = (error: Error): void => {
        srv.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        srv.off('error', onError);
        resolvePromise();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(shiftSocketAddress(socketPath));
    });
    server = srv;
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // Best effort.
    }
    boundIdentity = fileIdentity(lstatSync(socketPath));
  } catch (error) {
    if (server !== undefined) {
      server.close();
    }
    throw error;
  } finally {
    await releaseStartupLock(lock);
  }

  let closed = false;
  return {
    socketPath,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const socket of connections) {
        socket.destroy();
      }
      connections.clear();
      if (server !== undefined) {
        const srv = server;
        await new Promise<void>((resolvePromise) => {
          srv.close(() => resolvePromise());
        });
      }
      if (boundIdentity !== undefined) {
        try {
          const stat = lstatSync(socketPath);
          if (stat.isSocket() && sameFileIdentity(fileIdentity(stat), boundIdentity)) {
            unlinkSync(socketPath);
          }
        } catch {
          // Socket already gone or replaced.
        }
      }
    },
  };
}

/** Query a running host supervisor's local status socket. */
export function requestHostStatus(
  socketPath: string,
  timeoutMs = 5_000,
): Promise<HostStatusResponse> {
  return new Promise<HostStatusResponse>((resolvePromise, reject) => {
    const socket = createConnection(shiftSocketAddress(socketPath));
    let settled = false;
    let buf = Buffer.alloc(0);
    let timer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const fail = (error: HostClientError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(
          new HostClientError(
            `host supervisor at ${socketPath} timed out after ${timeoutMs}ms`,
            { code: 'ETIMEDOUT' },
          ),
        );
      }, timeoutMs);
    }

    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ op: 'status' })}\n`);
    });

    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_HOST_RESPONSE_BYTES) {
        fail(new HostClientError('host supervisor response exceeded size limit', { code: 'EMSGSIZE' }));
        return;
      }
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      const raw = buf.subarray(0, nl).toString('utf8');
      settled = true;
      cleanup();
      socket.destroy();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        reject(new HostClientError('host supervisor returned malformed JSON'));
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        reject(new HostClientError('host supervisor returned invalid response'));
        return;
      }
      const errField = (parsed as { error?: unknown }).error;
      if (typeof errField === 'string') {
        reject(new HostClientError(errField));
        return;
      }
      resolvePromise(parsed as HostStatusResponse);
    });

    socket.once('error', (error: NodeJS.ErrnoException) => {
      const code = error.code;
      const absent =
        code === 'ENOENT' ||
        code === 'ECONNREFUSED' ||
        code === 'ENOTSOCK' ||
        code === 'EPIPE';
      fail(
        new HostClientError(
          absent ? `no host supervisor running at ${socketPath}` : error.message,
          { absent, code },
        ),
      );
    });

    socket.once('close', () => {
      if (!settled) {
        fail(new HostClientError('host supervisor closed connection before replying'));
      }
    });
  });
}

export interface DiscoveredHostStatus {
  socketPath: string;
  status: HostStatusResponse;
}

const HOST_SOCKET_FILE_RE = /^host-[0-9a-f]{6}\.sock$/;

/**
 * Non-destructively scan `baseStateDir` for live host supervisor Unix sockets
 * (`host-<acct6>.sock`). Stale or unresponsive sockets and unrelated files are
 * silently ignored and never unlinked. Results are sorted deterministically by
 * `status.account`, then `socketPath`.
 */
export async function discoverLiveHostSockets(
  baseStateDir: string,
  timeoutMs = 1_000,
): Promise<DiscoveredHostStatus[]> {
  const dir = resolve(baseStateDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const candidates: string[] = [];
  for (const name of names) {
    if (!HOST_SOCKET_FILE_RE.test(name)) continue;
    const fullPath = join(dir, name);
    try {
      if (lstatSync(fullPath).isSocket()) {
        candidates.push(fullPath);
      }
    } catch {
      // Entry disappeared or is unreadable; ignore non-destructively.
    }
  }
  const probed = await Promise.all(
    candidates.map(async (socketPath): Promise<DiscoveredHostStatus | undefined> => {
      try {
        const status = await requestHostStatus(socketPath, timeoutMs);
        return { socketPath, status };
      } catch {
        return undefined;
      }
    }),
  );
  const live = probed.filter((entry): entry is DiscoveredHostStatus => entry !== undefined);
  live.sort(
    (a, b) =>
      a.status.account.localeCompare(b.status.account) ||
      a.socketPath.localeCompare(b.socketPath),
  );
  return live;
}
