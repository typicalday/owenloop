/**
 * Worker-owned, claim-bound Service v2 read. This module never uses HubClient,
 * its replaceable fetchImpl, or MCP content to select an origin or credential.
 */
import { request as httpsRequest } from 'node:https';
import type { ClientRequest, IncomingHttpHeaders } from 'node:http';

import type { OrderPacket } from '../hub/types.ts';

const PROTOCOL = 'trusted-reference-read-v2';
const MAX_WIRE_BYTES = 2_000_000;
const MAX_PATHS = 64;
const MAX_DEPTH = 64;
const MAX_NODES = 50_000;
const MAX_MS = 5_000;
const transientHttpStatuses = new Set([408, 429, 500, 502, 503, 504]);
const transientNetworkCodes = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT',
]);
const ORDER_FIELDS = new Set(['workflow', 'run', 'step', 'key', 'index', 'defDigest', 'inputs', 'outputs',
  'consumes', 'consumedFingerprint', 'consumesProof', 'consumesProofRelay', 'owes', 'workdir', 'cause',
  'capabilities', 'crews', 'reroutedFrom', 'modifier', 'escalated', 'model', 'worker', 'judge', 'spec', 'x']);
const ENVELOPE_FIELDS = new Set(['protocol', 'state', 'workflow', 'run', 'order', 'inputs', 'workdirInput', 'lease']);
const NON_AVAILABLE_STATES = new Set(['unavailable', 'stale', 'denied', 'routing-unsupported']);
const OWED_FIELDS = new Set(['path', 'version', 'judgmentRejects', 'schemaRejects', 'reasons']);
const REASON_FIELDS = new Set(['at', 'action', 'kind', 'by', 'text', 'fromVersion', 'requested']);
const REASON_ACTIONS = new Set([
  'reject', 'retract', 'skip', 'reopen', 'retry', 'ask', 'born-rejected', 'schema-reject', 'pinned',
]);
const REJECT_KINDS = new Set([
  'judgment', 'structural', 'validation', 'invalidated-irreversible', 'question', 'exclusive',
]);
const MAX_REASONS = 256;
const MAX_REASON_TEXT_LENGTH = 65_536;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const DIGEST = /^[a-f0-9]{64}$/i;

export interface TrustedInputWitness {
  path: string;
  version: number;
  present: boolean;
  value?: unknown;
}

export interface TrustedReferenceV2 {
  protocol: typeof PROTOCOL;
  state: 'available';
  workflow: string;
  run: string;
  order: OrderPacket;
  inputs: TrustedInputWitness[];
  workdirInput?: { stem: string; version: number; value: unknown };
  lease: { claimed: true };
}

export type TrustedReferenceV2Result = TrustedReferenceV2 | {
  protocol: typeof PROTOCOL;
  state: 'unavailable' | 'stale' | 'denied' | 'routing-unsupported';
  workflow: string;
  run: string;
};

export interface TrustedReferenceV2Reader {
  read(signal?: AbortSignal): Promise<TrustedReferenceV2Result>;
}

const rec = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const nonNegative = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const ident = (value: unknown): value is string => typeof value === 'string' && value.length <= 160 && IDENTIFIER.test(value);
const pathName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512;
const exact = (value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(value).every(key => allowed.has(key));

function validReasonEntry(raw: unknown): boolean {
  const entry = rec(raw);
  if (!entry || !exact(entry, REASON_FIELDS)) return false;
  if (typeof entry.at !== 'number' || !Number.isFinite(entry.at) || entry.at < 0) return false;
  if (typeof entry.action !== 'string' || !REASON_ACTIONS.has(entry.action)) return false;
  if (typeof entry.kind !== 'string' || !REJECT_KINDS.has(entry.kind)) return false;
  if (typeof entry.by !== 'string' || entry.by.length === 0 || entry.by.length > 512) return false;
  if (typeof entry.text !== 'string' || entry.text.length > MAX_REASON_TEXT_LENGTH) return false;
  if (Object.hasOwn(entry, 'fromVersion') && !nonNegative(entry.fromVersion)) return false;
  if (Object.hasOwn(entry, 'requested')
    && (typeof entry.requested !== 'string' || entry.requested.length > 4096)) {
    return false;
  }
  return true;
}

function validOwedEntry(raw: unknown): boolean {
  const owed = rec(raw);
  if (!owed || !exact(owed, OWED_FIELDS)) return false;
  if (!pathName(owed.path) || !positive(owed.version)) return false;
  if (!nonNegative(owed.judgmentRejects) || !nonNegative(owed.schemaRejects)) return false;
  if (!Array.isArray(owed.reasons) || owed.reasons.length > MAX_REASONS) return false;
  return owed.reasons.every(validReasonEntry);
}

function bounded(value: unknown): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const next = pending.pop()!;
    if (++nodes > MAX_NODES || next.depth > MAX_DEPTH) return false;
    if (next.value !== null && typeof next.value === 'object') {
      for (const child of Object.values(next.value)) pending.push({ value: child, depth: next.depth + 1 });
    }
  }
  try { return Buffer.byteLength(JSON.stringify(value)) <= MAX_WIRE_BYTES; }
  catch { return false; }
}

/** Parse the entire bounded v2 wire envelope; never coerce a v1 response. */
export function parseTrustedReferenceV2(raw: unknown, expected: { workflow: string; run: string }): TrustedReferenceV2Result {
  if (!bounded(raw)) throw new Error('trusted reference v2 response exceeds bounds');
  const wire = rec(raw);
  if (!wire || wire.protocol !== PROTOCOL || !ident(wire.workflow) || wire.run !== expected.run
    || !exact(wire, ENVELOPE_FIELDS)) throw new Error('trusted reference v2 envelope mismatch');
  if (wire.state !== 'available') {
    if (typeof wire.state !== 'string' || !NON_AVAILABLE_STATES.has(wire.state)
      || wire.workflow !== expected.workflow || Object.keys(wire).length !== 4) {
      throw new Error('trusted reference v2 refusal malformed');
    }
    return wire as TrustedReferenceV2Result;
  }
  const order = rec(wire.order);
  const lease = rec(wire.lease);
  const fingerprint = rec(order?.consumedFingerprint);
  const consumes = rec(order?.consumes);
  if (!order || !exact(order, ORDER_FIELDS) || !lease || Object.keys(lease).length !== 1 || lease.claimed !== true
    || order.workflow !== wire.workflow || order.run !== expected.run || !ident(order.step)
    || typeof order.key !== 'string' || order.key.length > 200 || typeof order.defDigest !== 'string'
    || !DIGEST.test(order.defDigest) || !Array.isArray(order.inputs) || order.inputs.length > MAX_PATHS
    || !Array.isArray(order.outputs) || order.outputs.length > MAX_PATHS
    || !Array.isArray(order.owes) || order.owes.length > MAX_PATHS
    || !consumes || !fingerprint
    || order.inputs.some(path => !pathName(path)) || new Set(order.inputs).size !== order.inputs.length
    || Object.keys(fingerprint).length !== order.inputs.length
    || (order.consumesProof !== undefined && typeof order.consumesProof !== 'string')
    || (order.consumesProofRelay !== undefined && !rec(order.consumesProofRelay))
    || order.owes.some(owed => !validOwedEntry(owed))) throw new Error('trusted reference v2 order malformed');
  for (const field of ['capabilities', 'crews', 'reroutedFrom']) {
    if (!Object.hasOwn(order, field)) continue;
    const value = order[field];
    if (!Array.isArray(value) || value.length > MAX_PATHS
      || value.some(entry => typeof entry !== 'string' || entry.length === 0)) {
      throw new Error('trusted reference v2 offer malformed');
    }
  }
  for (const field of ['modifier', 'model', 'worker', 'judge']) {
    if (Object.hasOwn(order, field) && (typeof order[field] !== 'string' || order[field].length === 0)) {
      throw new Error('trusted reference v2 offer malformed');
    }
  }
  if (Object.hasOwn(order, 'escalated') && order.escalated !== true) {
    throw new Error('trusted reference v2 offer malformed');
  }
  for (const field of ['spec', 'x']) {
    if (Object.hasOwn(order, field) && !rec(order[field])) throw new Error('trusted reference v2 offer malformed');
  }
  if (!Array.isArray(wire.inputs) || wire.inputs.length !== order.inputs.length) {
    throw new Error('trusted reference v2 witness set mismatch');
  }
  const seen = new Set<string>();
  for (const entry of wire.inputs) {
    const witness = rec(entry);
    if (!witness || !exact(witness, new Set(['path', 'version', 'present', 'value'])) || !pathName(witness.path)
      || !order.inputs.includes(witness.path) || seen.has(witness.path) || !positive(witness.version)
      || fingerprint[witness.path] !== witness.version || typeof witness.present !== 'boolean'
      || Object.hasOwn(witness, 'value') !== witness.present) throw new Error('trusted reference v2 witness malformed');
    seen.add(witness.path);
  }
  if (wire.workdirInput !== undefined) {
    const source = rec(wire.workdirInput);
    if (!source || !exact(source, new Set(['stem', 'version', 'value'])) || !pathName(source.stem)
      || !positive(source.version) || !Object.hasOwn(source, 'value')) {
      throw new Error('trusted reference v2 workdir witness malformed');
    }
  }
  return wire as unknown as TrustedReferenceV2;
}

interface RawResponse { status: number; headers: IncomingHttpHeaders; body: string }

/** Contains only bounded transport diagnostics, never request or response contents. */
export class TrustedReferenceTransportError extends Error {
  readonly detail: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(detail: string, retryable: boolean, retryAfterMs?: number) {
    super(`trusted reference v2 transport: ${detail}`);
    this.detail = detail;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMs(header: IncomingHttpHeaders['retry-after'], now: number): number | undefined {
  if (typeof header !== 'string' || header.trim() === '') return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function postHttps(url: URL, token: string, body: string, remainingMs: number, ca?: string | Buffer, signal?: AbortSignal): Promise<RawResponse> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, result?: RawResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
	const code = (error as NodeJS.ErrnoException).code;
	reject(code !== undefined && transientNetworkCodes.has(code)
	  ? new TrustedReferenceTransportError(code, true) : error);
      }
      else resolve(result!);
    };
    const req: ClientRequest = httpsRequest(url, { method: 'POST', ...(ca === undefined ? {} : { ca }),
      ...(signal === undefined ? {} : { signal }), headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json',
      'content-length': Buffer.byteLength(body), 'cache-control': 'no-store',
    } }, response => {
      const status = response.statusCode ?? 0;
      if (status !== 200) {
	finish(undefined, { status, headers: response.headers, body: '' });
	response.destroy();
	return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
	size += chunk.length;
	if (size > MAX_WIRE_BYTES) { req.destroy(new Error('trusted reference v2 response too large')); return; }
	chunks.push(chunk);
      });
      response.once('error', error => finish(error));
      response.once('end', () => finish(undefined, { status,
	headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('error', error => finish(error));
    const timer = setTimeout(() => req.destroy(new TrustedReferenceTransportError('request timeout', true)), remainingMs);
    req.end(body);
  });
}

/** Production construction accepts no fetch override; the bearer stays here. */
export function createTrustedReferenceV2Reader(options: {
  origin: string;
  getToken: () => Promise<string>;
  expected: { workflow: string; run: string };
  now?: () => number;
  /** Monotonic elapsed time across credential resolution and HTTPS awaits. */
  elapsedNow?: () => number;
  /** Optional locally provisioned TLS trust root; never sourced from a Hub response. */
  trustedCa?: string | Buffer;
}): TrustedReferenceV2Reader {
  const origin = new URL(options.origin);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/'
    || origin.search || origin.hash || !ident(options.expected.workflow) || !ident(options.expected.run)) {
    throw new Error('trusted reference v2 requires a bound HTTPS origin and workflow/run');
  }
  const url = new URL('/api/reference_order/v2', origin);
  const now = options.now ?? Date.now;
  const elapsedNow = options.elapsedNow ?? (() => performance.now());
  let canonicalWorkflow: string | undefined;
  return { async read(signal) {
    signal?.throwIfAborted();
    const began = now();
    const beganElapsed = elapsedNow();
    if (!Number.isSafeInteger(began) || !Number.isFinite(beganElapsed) || beganElapsed < 0) {
      throw new Error('trusted reference v2 clock unavailable');
    }
    let lastWall = began;
    let lastElapsed = beganElapsed;
    const remainingBudget = (): number => {
      const wall = now();
      const elapsed = elapsedNow();
      if (!Number.isSafeInteger(wall) || wall < lastWall
	|| !Number.isFinite(elapsed) || elapsed < lastElapsed) {
	throw new Error('trusted reference v2 clock regressed or unavailable');
      }
      lastWall = wall;
      lastElapsed = elapsed;
      return MAX_MS - Math.max(wall - began, elapsed - beganElapsed);
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const token = await Promise.race([
      options.getToken(),
      new Promise<never>((_resolve, reject) => {
	timeout = setTimeout(() => reject(new Error('trusted reference v2 credential deadline exceeded')), MAX_MS);
      }),
    ]).finally(() => clearTimeout(timeout));
    signal?.throwIfAborted();
    const remaining = remainingBudget();
    if (typeof token !== 'string' || token.length === 0 || /[\r\n]/.test(token) || remaining <= 0) {
      throw new Error('trusted reference v2 credential or deadline unavailable');
    }
    const response = await postHttps(url, token, JSON.stringify({ workflow: options.expected.workflow, run: options.expected.run }),
      remaining, options.trustedCa, signal);
    signal?.throwIfAborted();
    if (response.status !== 200) {
      const retryable = transientHttpStatuses.has(response.status);
      throw new TrustedReferenceTransportError(`HTTP ${response.status}`, retryable,
	retryable ? retryAfterMs(response.headers['retry-after'], now()) : undefined);
    }
    if (remainingBudget() <= 0 || !String(response.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')
      || !String(response.headers['cache-control'] ?? '').toLowerCase().split(',').map(part => part.trim()).includes('no-store')) {
      throw new Error('trusted reference v2 transport refused');
    }
    const parsed = parseTrustedReferenceV2(JSON.parse(response.body) as unknown, options.expected);
    if (remainingBudget() <= 0) throw new Error('trusted reference v2 deadline exceeded');
    signal?.throwIfAborted();
    if (parsed.state === 'available') {
      // Service authorizes requested-root -> canonical-child through durable
      // ancestry. Keep every POST argv-bound; the private packet cannot choose
      // a new request target, and this reader never accepts canonical movement.
      if (canonicalWorkflow !== undefined && parsed.workflow !== canonicalWorkflow) {
	throw new Error('trusted reference v2 canonical workflow changed');
      }
      canonicalWorkflow ??= parsed.workflow;
    }
    return parsed;
  } };
}
