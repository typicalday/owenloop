/**
 * The shift's structured on-disk log — `<log-dir>/shift.log`, JSON Lines.
 *
 * This is the SECOND consumer of the `ShiftEvent` contract (the Unix socket is
 * the first), and it is deliberately not a new logging abstraction: it receives
 * the same stamped records `emit()` fans to the socket, serializes each as one
 * line, and appends. A future hub uploader becomes the THIRD consumer of those
 * same records by tailing this file — not by rewriting this code.
 *
 * ── WHY `appendFileSync`, NOT `createWriteStream` ──
 *
 * Shift events are low volume — a handful per dispatch, reap, failure, or gate
 * — so throughput is not the constraint. Crash durability is. A stream's
 * buffered lines are lost when the process dies abruptly, which is exactly the
 * crash the log exists to explain. `appendFileSync` holds NO descriptor between
 * writes: every line is on disk before `write()` returns, and there is nothing
 * to flush or close at shutdown. That is why this module exposes no `close()` —
 * there is no open resource to release, and a no-op `close()` would only invite
 * a caller to believe ordering or durability depended on calling it.
 *
 * ── WHY ONE SYSCALL PER LINE ──
 *
 * Each record is serialized to a complete `…\n` string and written with a
 * SINGLE `appendFileSync` call, and two shifts sharing a log directory both
 * open with `O_APPEND`, so in practice lines stay individually parseable and
 * the `shiftId` on each record says which process wrote it.
 *
 * BE PRECISE ABOUT WHERE THAT GUARANTEE COMES FROM: it is a property of an
 * `O_APPEND` `write()` to a REGULAR FILE ON A LOCAL FILESYSTEM, not of
 * `appendFileSync` itself. `appendFileSync` loops on a short write, and each
 * iteration of that loop is a separate `write()` a second process could append
 * between. Under the sizes involved (one JSON Lines record, bounded at
 * `MAX_RESPONSE_LINE_BYTES`) a local filesystem does not short-write, which is
 * why the property holds — but a reader on NFS, or one tailing a file being
 * written by a process that died mid-line, can still see a partial trailing
 * line. Parse whole lines and treat a trailing fragment as not-yet-written;
 * `docs/shift-logs.md` states this as the uploader contract.
 *
 * ── WHY A WRITE FAILURE IS NOT AN ERROR THE CALLER SEES ──
 *
 * `write()` never throws. A shift that cannot log must still dispatch work: a
 * full disk is not a reason to stop delivering. The failure is reported ONCE
 * through `err` — the report is latched, not the writing — so a broken sink
 * cannot spam one line per event, while a transient failure (a disk that frees
 * up, a directory an operator recreates) starts logging again on its own.
 */
import { appendFileSync, renameSync, rmSync, statSync } from 'node:fs';

import { MAX_RESPONSE_LINE_BYTES, type ShiftEvent } from './protocol.ts';
import { truncateEventToBytes } from './truncate.ts';

/** Default size threshold at which `shift.log` rotates: 10 MiB. */
export const DEFAULT_SHIFT_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Default number of rotated backups retained (`shift.log.1` .. `shift.log.3`). */
export const DEFAULT_SHIFT_LOG_MAX_BACKUPS = 3;

export interface ShiftLogSinkOptions {
  /** Absolute path of the JSON Lines file to append to. */
  path: string;
  /** Where the one-time failure report goes. Never the sink itself. */
  err: (line: string) => void;
  /** Maximum bytes before rotating `shift.log` (default 10 MiB; `0` disables rotation). */
  maxBytes?: number;
  /** Number of rotated backups to keep (`shift.log.1..N`, default 3). */
  maxBackups?: number;
  /** Injected for tests; defaults to `node:fs` `appendFileSync`. */
  append?: (path: string, line: string) => void;
  /** Injected for tests; returns current file byte size or `undefined` if absent. */
  statSize?: (path: string) => number | undefined;
  /** Injected for tests; defaults to `node:fs` `renameSync`. */
  rename?: (from: string, to: string) => void;
  /** Injected for tests; defaults to `node:fs` `rmSync(..., { force: true })`. */
  remove?: (path: string) => void;
}

export interface ShiftLogSink {
  /** Append one event as a single JSON Lines record. Never throws. */
  write(event: ShiftEvent): void;
}

/** Serialized bytes of one JSON Lines record, newline included. */
function lineBytes(event: ShiftEvent): number {
  return Buffer.byteLength(`${JSON.stringify(event)}\n`, 'utf8');
}

export function createShiftLogSink(opts: ShiftLogSinkOptions): ShiftLogSink {
  const maxBytes = opts.maxBytes ?? DEFAULT_SHIFT_LOG_MAX_BYTES;
  const maxBackups = Math.max(0, Math.floor(opts.maxBackups ?? DEFAULT_SHIFT_LOG_MAX_BACKUPS));
  const append = opts.append ?? ((path: string, line: string) => {
    // MODE 0600, OWNER ONLY, and it takes effect only on the call that CREATES
    // the file — every later append leaves the existing mode alone. `shift.log`
    // carries the same class of data as `<run>.log`: `order-dropped` and
    // `hub-error` records quote hub and workflow messages verbatim, so the file
    // is owner-only for the same reason `exec/loop.ts` writes its artifact JSON
    // 0600. Without the option this would be 0666 & ~umask — 0644 in practice.
    appendFileSync(path, line, { mode: 0o600 });
  });
  const statSize = opts.statSize ?? ((path: string): number | undefined => {
    try {
      return statSync(path).size;
    } catch {
      return undefined;
    }
  });
  const rename = opts.rename ?? ((from: string, to: string) => renameSync(from, to));
  const remove = opts.remove ?? ((path: string) => rmSync(path, { force: true }));
  let reported = false;

  const rotateIfNeeded = (incomingBytes: number): void => {
    if (maxBytes <= 0) return;
    // Skip filesystem stat when a custom append sink is injected without a matching statSize seam.
    if (opts.append !== undefined && opts.statSize === undefined) return;
    const currentSize = statSize(opts.path);
    if (currentSize === undefined || currentSize <= 0) return;
    if (currentSize + incomingBytes <= maxBytes) return;

    try {
      if (maxBackups === 0) {
        remove(opts.path);
        return;
      }
      // Drop the oldest backup and shift shift.log.(N-1) -> shift.log.N, ..., shift.log -> shift.log.1.
      remove(`${opts.path}.${maxBackups}`);
      for (let i = maxBackups - 1; i >= 1; i--) {
        try {
          rename(`${opts.path}.${i}`, `${opts.path}.${i + 1}`);
        } catch {
          // Older backup absent — normal before all slots fill.
        }
      }
      try {
        rename(opts.path, `${opts.path}.1`);
      } catch {
        // Raced a sibling shift rotating the same file — safe to proceed and append.
      }
    } catch {
      // Best-effort rotation must never prevent logging the current event.
    }
  };

  return {
    write(event: ShiftEvent): void {
      let line: string;
      try {
        // Bound the line by the SAME ceiling the socket applies, so the file
        // never carries a record the wire protocol would have refused and an
        // uploader can size its reads from one documented number.
        const bounded = truncateEventToBytes(event, MAX_RESPONSE_LINE_BYTES, lineBytes);
        line = `${JSON.stringify(bounded)}\n`;
      } catch (e) {
        // Serialization itself failed (a cyclic or unserializable field). There
        // is no line to write, and no partial write happened.
        if (!reported) {
          reported = true;
          opts.err(`shift log sink could not serialize an event: ${errMsg(e)} (logging continues)`);
        }
        return;
      }
      try {
        rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
        append(opts.path, line);
      } catch (e) {
        if (!reported) {
          reported = true;
          opts.err(`shift log sink write to ${opts.path} failed: ${errMsg(e)} (continuing without it)`);
        }
      }
    },
  };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
