/**
 * Typed hub client for the verb surface the roles call. Transport and auth
 * wiring are real; in tests the client is exercised only against a fake
 * `fetchImpl` or a throwaway `node:http` server (never a live hub).
 *
 * Every call sends `Authorization: Bearer <token>` (from the injected
 * `getToken` — the seam where a CredentialReader plugs in later) and
 * `content-type: application/json`, POSTs JSON to `<origin>/api/<verb>` (GET
 * for `whoami`), and parses the `{ text, ...data }` envelope. Non-2xx becomes a
 * `HubError`.
 *
 * `putFileArtifact` is the single exception to the JSON rule: its body is the
 * asset's raw bytes under the asset's own content type. Base64 in a JSON field
 * would inflate every upload by a third and force a multi-megabyte file through
 * a JavaScript string, so the bytes travel as bytes.
 *
 * PRESENCE (B4) + WAKE (B5): the C1 client deliberately omitted these because
 * their hub surface did not exist yet. Both are merged now, so C3 adds
 * `presencePing` (POST `/api/presence_ping`) and `wake` (GET `/api/wake`,
 * cursor in the query string) matching the hub-edge shapes.
 *
 * No retries/backoff and no token refresh in C1 — the roles own their retry
 * policy later, and oauth-kind token refresh stays inside owenloop.
 */
import { createHash } from 'node:crypto';
import { parseRetryAfterHeaderMs } from '../../../../src/rate-limit-backoff.ts';
import { createHubCoordinationClient } from './coordination.ts';
import type { HubCoordinationClient } from './coordination.ts';
import { HubError } from './types.ts';
import { parseEnrollmentRosterResponse } from '../../../../src/crypto/index.ts';
import { sanitizePortableHostText } from '../host/authority.ts';
import type {
  AnswerApprovalRequest,
  AnswerApprovalResponse,
  AskRequest,
  AskResponse,
  CollectionReserveRequest,
  CollectionReserveResponse,
  CollectionSubmitRequest,
  CollectionSubmitResponse,
  ConditionalSubmitRequest,
  ConditionalSubmitResponse,
  DesiredShiftsResponse,
  GetRostersResponse,
  HostEnvelope,
  HostEnvelopeResponse,
  ListHarnessModelsResponse,
  ListHostsResponse,
  ListPendingApprovalsResponse,
  OpsResourceFenceResponse,
  OpsWriteFenceCheckRequest,
  OpsWriteFenceCheckResponse,
  ReportHostStateRequest,
  ReportHostStateResponse,
  RequestApprovalRequest,
  RequestApprovalResponse,
  SetHostShiftStateRequest,
  SetHostShiftStateResponse,
  GetOrderRequest,
  GetOrderResponse,
  HeartbeatRequest,
  HeartbeatResponse,
  PresencePingRequest,
  PresencePingResponse,
  PutFileArtifactRequest,
  PutFileArtifactResponse,
  ReleaseRequest,
  ReleaseResponse,
  RejectRequest,
  RejectResponse,
  RetryArtifactRequest,
  RetryArtifactResponse,
  ReportResolutionRequest,
  ReportResolutionResponse,
  SubmitRequest,
  SubmitResponse,
  UpsertHostShiftRequest,
  UpsertHostShiftResponse,
  WakeResponse,
  WhatsNextRequest,
  WhatsNextResponse,
  WhoamiResponse,
} from './types.ts';

export interface HubClientOptions {
  /** Hub origin, e.g. `https://hub.owenloop.dev` (no trailing slash needed). */
  origin: string;
  /** Resolves the bearer token per call — the CredentialReader seam. */
  getToken: () => Promise<string>;
  /** Override the transport in tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Bind ordinary native claims for the opt-in signed reviewer protocol. */
  reviewerFeedback?: boolean;
  /** Defer exclusive reoffers that are incomplete because a sibling is held. */
  completeGroups?: boolean;
  /** Optional sink for non-fatal client compatibility notices (defaults to stderr). */
  warn?: (line: string) => void;
}

export interface HubClient {
  /**
   * `signal` on this and the other poll-loop verbs (`wake`, `presencePing`)
   * is the shift loop's per-call deadline (issue #300): a hub call that never
   * settles used to hang the poll loop forever while the control socket kept
   * answering. Optional and trailing so every existing fake keeps compiling;
   * a fake that ignores it simply cannot be cut short.
   */
  whatsNext(req: WhatsNextRequest, signal?: AbortSignal): Promise<WhatsNextResponse>;
  getOrder(req: GetOrderRequest, signal?: AbortSignal): Promise<GetOrderResponse>;
  /** Fetch relayed enrollment DSSE envelopes (`GET /api/enrollments`) for local verified trust sync. */
  listEnrollments?(signal?: AbortSignal): Promise<unknown[]>;
  heartbeat(req: HeartbeatRequest, signal?: AbortSignal): Promise<HeartbeatResponse>;
  release(req: ReleaseRequest): Promise<ReleaseResponse>;
  submit(req: SubmitRequest): Promise<SubmitResponse>;
  /** Versioned route only; callers must never fall back to legacy submit. */
  submitConditional?(req: ConditionalSubmitRequest): Promise<ConditionalSubmitResponse>;
  /** Reserve a collection element slot before signing a dual-entry submission.v1 proof. */
  reserveCollection?(req: CollectionReserveRequest, signal?: AbortSignal): Promise<CollectionReserveResponse>;
  /** Submit a collection element (and optional seal) bound to a reserved slot. */
  submitCollection?(req: CollectionSubmitRequest, signal?: AbortSignal): Promise<CollectionSubmitResponse>;
  reject(req: RejectRequest): Promise<RejectResponse>;
  /**
   * ESCALATION: the worker stops and asks a human about an artifact it OWES.
   * Distinct from `reject`, which is a verdict on somebody else's delivered
   * work. Holds the artifact (no counter moves) until a human answers with
   * `owenloop retry <workflow> <path> --text "<answer>"`, or with
   * `retryArtifact` on this client.
   */
  ask(req: AskRequest): Promise<AskResponse>;
  /**
   * The HUMAN half of the escalation channel and the answer to `ask` above:
   * re-arm a stalled or rejected artifact to `owed`, resetting its reject
   * counters. `text` rides to the next producer on the artifact's reason
   * thread. Omit `text` for a bare stall-clear — the engine supplies its own
   * default, so do NOT default it here. Human-only by hub RBAC; an agent
   * token is refused. Optional on this interface for the same reason
   * `getRosters` is: it was added after the existing HubClient fakes.
   */
  retryArtifact?(req: RetryArtifactRequest): Promise<RetryArtifactResponse>;
  /**
   * TOOL APPROVAL — raise AND poll, one idempotent call. The worker is mid-flight
   * and needs yes/no on ONE tool call; unlike `ask`, the session stays alive, the
   * run does not close, and the answer comes back to the very same blocked call.
   * Repeating the call with the same `tool_use_id` re-reads the existing row.
   */
  requestApproval(req: RequestApprovalRequest): Promise<RequestApprovalResponse>;
  /** The HUMAN half — the operator CLI, never a worker. An agent token is
   *  refused this verb by the hub's RBAC, deliberately. */
  answerApproval(req: AnswerApprovalRequest): Promise<AnswerApprovalResponse>;
  /** Every approval a worker is currently blocked on, org-wide. */
  listPendingApprovals(): Promise<ListPendingApprovalsResponse>;
  /**
   * Plan §6: record what this shift resolved the order's compound capability to,
   * BEFORE the harness launches. Idempotent on the hub by order id, so a
   * re-dispatch no-ops rather than overwriting the first (pre-spend) record.
   */
  reportResolution(req: ReportResolutionRequest): Promise<ReportResolutionResponse>;
  whoami(signal?: AbortSignal): Promise<WhoamiResponse>;
  /** Read the org's roster cascade using this caller's scoped identity. */
  getRosters?(signal?: AbortSignal): Promise<GetRostersResponse>;
  /** Read the hub's known harness/model registry. */
  listHarnessModels?(): Promise<ListHarnessModelsResponse>;
  /** B5 cheap wake pre-check; `cursor` rides the query string only when set. */
  wake(cursor?: number, signal?: AbortSignal, serveCommands?: boolean): Promise<WakeResponse>;
  /** B4 Shift presence register/refresh. */
  presencePing(req: PresencePingRequest, signal?: AbortSignal): Promise<PresencePingResponse>;
  /** Standing host supervisor: register/refresh local host ceiling envelope. */
  postHostEnvelope?(env: HostEnvelope, signal?: AbortSignal): Promise<HostEnvelopeResponse>;
  /** Standing host supervisor: fetch desired managed shifts for this scoped host. */
  getDesiredShifts?(signal?: AbortSignal): Promise<DesiredShiftsResponse>;
  /** Standing host supervisor: report observed child shift states and policy denials. */
  reportHostState?(req: ReportHostStateRequest, signal?: AbortSignal): Promise<ReportHostStateResponse>;
  /** Human REST API: list managed hosts visible to the authenticated human operator. */
  listHosts?(signal?: AbortSignal): Promise<ListHostsResponse>;
  /** Human REST API: create or update a desired managed shift on a host. */
  upsertHostShift?(
    agentId: string,
    req: UpsertHostShiftRequest,
    signal?: AbortSignal,
  ): Promise<UpsertHostShiftResponse>;
  /** Human REST API: transition a managed shift's desiredState (e.g. 'stopped'). */
  setHostShiftState?(
    agentId: string,
    shiftId: string,
    req: SetHostShiftStateRequest,
    signal?: AbortSignal,
  ): Promise<SetHostShiftStateResponse>;
  /** Operations v2 T02: fail-closed monotonic write-fence check for a resource. */
  checkOpsWriteFence?(
    req: OpsWriteFenceCheckRequest,
    signal?: AbortSignal,
  ): Promise<OpsWriteFenceCheckResponse>;
  /** Operations v2 T02: read current resource fence state. */
  getOpsResourceFence?(
    projectId: string,
    resourceId: string,
    signal?: AbortSignal,
  ): Promise<OpsResourceFenceResponse>;
  /** Generalized Hub coordination client (`/api/ops/coordination/*`). */
  coordination?: HubCoordinationClient;
  /**
   * Store opaque bytes as a file artifact and return the envelope naming them.
   *
   * The only byte-bodied call on this client. Everything else sends JSON, so
   * this one bypasses `post` rather than teaching `post` a second body mode:
   * one call site with an explicit content type is easier to audit than a
   * shared helper that silently means two different things.
   */
  putFileArtifact(req: PutFileArtifactRequest): Promise<PutFileArtifactResponse>;
}

export function createHubClient(opts: HubClientOptions): HubClient & { coordination: HubCoordinationClient } {
  const base = opts.origin.replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const coordination = createHubCoordinationClient({
    origin: opts.origin,
    getToken: opts.getToken,
    ...(opts.fetchImpl === undefined ? {} : { fetchImpl: opts.fetchImpl }),
  });
  const warn = opts.warn ?? ((line: string): void => {
    process.stderr.write(`${line}\n`);
  });
  let omitAllowedScopesCompat = false;
  let warnedAllowedScopesCompat = false;

  async function authHeaders(): Promise<Record<string, string>> {
    const token = await opts.getToken();
    return {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
  }

  function retryAfterMs(res: Response): number | undefined {
    return parseRetryAfterHeaderMs(res.headers.get('retry-after'));
  }

  async function parse<T>(res: Response): Promise<T> {
    const raw = await res.text();
    if (!res.ok) {
      let code: string | undefined;
      let message = raw;
      try {
        const body = JSON.parse(raw) as { error?: string; message?: string };
        if (body && typeof body === 'object') {
          code = body.error;
          message = body.message ?? raw;
        }
      } catch {
        // Not JSON — keep the raw text as the message.
      }
      throw new HubError(res.status, message, code, retryAfterMs(res));
    }
    return JSON.parse(raw) as T;
  }

  async function post<T>(verb: string, body: unknown, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const headers = await authHeaders();
    // A credential lookup can outlive the caller's deadline. Do not let its
    // late completion start an already-expired authenticated request.
    signal?.throwIfAborted();
    const res = await fetchImpl(`${base}/api/${verb}`, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    return parse<T>(res);
  }

  async function get<T>(verb: string, query?: string, signal?: AbortSignal): Promise<T> {
    const url = query !== undefined && query !== '' ? `${base}/api/${verb}?${query}` : `${base}/api/${verb}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: await authHeaders(),
      ...(signal === undefined ? {} : { signal }),
    });
    return parse<T>(res);
  }

  async function postBytes<T>(path: string, req: PutFileArtifactRequest): Promise<T> {
    const token = await opts.getToken();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': req.contentType,
    };
    // The name rides a header rather than the body because the body IS the
    // bytes. It is a display label only; the hub never resolves it as a path.
    if (req.filename !== undefined) headers['x-file-name'] = req.filename;
    // Bind the acknowledgement to the bytes/headers passed to fetch, before
    // awaiting its response. A caller changing its buffer later cannot change
    // the expected digest of this already-sent request.
    const expectedHash = createHash('sha256').update(req.bytes).digest('hex');
    const expectedSize = req.bytes.byteLength;
    const normalizedHeaders = new Headers(headers);
    const expectedFilename = normalizedHeaders.get('x-file-name') || undefined;
    const res = await fetchImpl(`${base}${path}?workflow=${encodeURIComponent(req.workflow)}`, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: req.bytes,
    });
    const ack = await parse<unknown>(res);
    if (ack === null || typeof ack !== 'object' || Array.isArray(ack)) {
      throw new Error('file-artifact-ack-invalid');
    }
    const pointer = ack as Record<string, unknown>;
    if (typeof pointer.__file !== 'string' || pointer.__file.length === 0
      || pointer.hash !== expectedHash || pointer.size !== expectedSize
      || pointer.contentType !== normalizedHeaders.get('content-type')
      || pointer.filename !== expectedFilename) {
      throw new Error('file-artifact-ack-invalid');
    }
    return ack as T;
  }

  return {
    whatsNext: async (req, signal) => {
      // A legacy targeted poll may create a claim before its response can be checked.
      const completeGroups = opts.completeGroups === true && !!req.workflow && !req.serve_commands;
      const path = req.serve_commands ? 'command_lane/v1/whats_next'
	: completeGroups ? 'complete_groups/v1/whats_next' : 'whats_next';
      const body = req.serve_commands ? req : {
	...req,
	...(req.serve_scopes !== undefined && req.serve_scopes.length > 0 ? { serve_scopes: req.serve_scopes } : {}),
	...(req.worker_kinds !== undefined && req.worker_kinds.length > 0 ? { worker_kinds: req.worker_kinds } : {}),
	...(opts.reviewerFeedback ? { reviewer_feedback: 'lease-v1' } : {}),
	...(completeGroups ? { complete_groups: 'question-hold-v1' } : {}),
      };
      const result = await post<WhatsNextResponse>(path, body, signal);
      if (completeGroups && result.complete_groups !== 'question-hold-v1') {
	throw new Error('Hub did not acknowledge the complete-group claim lane; no work may be dispatched');
      }
      if (req.serve_commands && (result.command_lane !== 'grant-v1' || result.orders?.some(order => order.worker !== 'command'))) {
        throw new Error('Hub did not acknowledge a command-only grant lane; no work may be dispatched');
      }
      return result;
    },
    getOrder: (req, signal) => post<GetOrderResponse>('get_order', req, signal),
    heartbeat: (req, signal) => post<HeartbeatResponse>('heartbeat', req, signal),
    release: (req) => post<ReleaseResponse>('release', req),
    submit: (req) => post<SubmitResponse>('submit', req),
    submitConditional: (req) => post<ConditionalSubmitResponse>('submit/conditional-v1', req),
    reserveCollection: (req, signal) => post<CollectionReserveResponse>('collection/reserve-v1', req, signal),
    submitCollection: (req, signal) => post<CollectionSubmitResponse>('submit/collection-v1', req, signal),
    reject: (req) => post<RejectResponse>('reject', req),
    ask: (req) => post<AskResponse>('ask', req),
    retryArtifact: (req) => post<RetryArtifactResponse>('retry_artifact', req),
    requestApproval: (req) => post<RequestApprovalResponse>('request_approval', req),
    answerApproval: (req) => post<AnswerApprovalResponse>('answer_approval', req),
    listPendingApprovals: () => post<ListPendingApprovalsResponse>('list_pending_approvals', {}),
    reportResolution: (req) => post<ReportResolutionResponse>('report_resolution', req),
    whoami: (signal) => get<WhoamiResponse>('whoami', undefined, signal),
    getRosters: (signal) => get<GetRostersResponse>('rosters', undefined, signal),
    listEnrollments: async (signal) => {
      signal?.throwIfAborted();
      const headers = await authHeaders();
      signal?.throwIfAborted();
      const res = await fetchImpl(`${base}/api/enrollments`, {
        method: 'GET',
        redirect: 'error',
        headers,
        ...(signal === undefined ? {} : { signal }),
      });
      if (!res.ok) {
        const raw = await res.text();
        let code: string | undefined;
        let message = raw;
        try {
          const body = JSON.parse(raw) as { error?: string; message?: string };
          if (body && typeof body === 'object') {
            code = body.error;
            message = body.message ?? raw;
          }
        } catch {
          // keep raw
        }
        throw new HubError(res.status, message, code, retryAfterMs(res));
      }
      return parseEnrollmentRosterResponse(res);
    },
    listHarnessModels: () => get<ListHarnessModelsResponse>('harness_models'),
    // Cursor is an opaque non-negative integer; omit it entirely to bootstrap
    // (the hub treats missing/invalid as a `changed: true` first sweep).
    wake: (cursor, signal, serveCommands = false) => {
      const parts = typeof cursor === 'number' ? [`cursor=${encodeURIComponent(String(cursor))}`] : [];
      if (serveCommands) parts.push('serve_commands=true');
      return get<WakeResponse>('wake', parts.length ? parts.join('&') : undefined, signal);
    },
    presencePing: (req, signal) => post<PresencePingResponse>('presence_ping', req, signal),
    postHostEnvelope: async (env, signal) => {
      const normalizedHarnesses: Record<string, { models: string[]; maxEffort: string }> = {};
      if (env.policy.allowedHarnesses !== undefined) {
        for (const [harness, rule] of Object.entries(env.policy.allowedHarnesses)) {
          normalizedHarnesses[harness] = {
            models: rule.models === '*' ? ['*'] : [...rule.models],
            maxEffort: rule.maxEffort,
          };
        }
      }
      const maxConcurrentAgents = env.policy.maxConcurrentAgents ?? 4;
      const dispatchCap = env.policy.dispatchCap ?? Math.max(4, maxConcurrentAgents);
      const buildWireEnvelope = (includeAllowedScopes: boolean): Record<string, unknown> => ({
        ...(env.hostId !== undefined ? { hostId: env.hostId } : {}),
        hostname: env.hostname,
        platform: env.platform,
        cliVersion: env.cliVersion,
        policy: {
          remoteControl: env.policy.remoteControl,
          allowedCrews: [...env.policy.allowedCrews],
          ...(includeAllowedScopes && env.policy.allowedScopes !== undefined
            ? { allowedScopes: [...env.policy.allowedScopes] }
            : {}),
          allowedCapabilities: env.policy.allowedCapabilities !== undefined ? [...env.policy.allowedCapabilities] : [],
          allowedHarnesses: normalizedHarnesses,
          installedHarnesses: [...env.policy.installedHarnesses],
          maxConcurrentAgents,
          dispatchCap,
          allowCommandLane: env.policy.allowCommandLane,
          defPolicy: env.policy.defPolicy,
          artifactPolicy: env.policy.artifactPolicy,
          permissionModeCeiling: env.policy.permissionModeCeiling,
          allowedWorkdirRootsConfigured: env.policy.allowedWorkdirRootsConfigured,
          defApprovalMode: env.policy.defApprovalMode,
          approvedSignerKeyIds: [...env.policy.approvedSignerKeyIds],
          pinnedDefDigests: [...env.policy.pinnedDefDigests],
          allowHubAutoFetch: env.policy.allowHubAutoFetch,
          ...(env.policy.localAllowedOperators !== undefined
            ? { localAllowedOperators: [...env.policy.localAllowedOperators] }
            : {}),
        },
      });
      const sendingAllowedScopes = env.policy.allowedScopes !== undefined && !omitAllowedScopesCompat;
      let res: unknown;
      try {
        res = await post<unknown>('host/envelope', buildWireEnvelope(sendingAllowedScopes), signal);
      } catch (error) {
        const shouldRetryWithoutAllowedScopes =
          sendingAllowedScopes &&
          error instanceof HubError &&
          error.status === 400 &&
          error.code === 'managed_host_input_invalid' &&
          /allowedScopes/i.test(error.message);
        if (!shouldRetryWithoutAllowedScopes) throw error;
        omitAllowedScopesCompat = true;
        if (!warnedAllowedScopesCompat) {
          warnedAllowedScopesCompat = true;
          warn(
            'owenloop host: hub rejected allowedScopes in host envelope (older Hub); retrying without allowedScopes',
          );
        }
        res = await post<unknown>('host/envelope', buildWireEnvelope(false), signal);
      }
      if (typeof res !== 'object' || res === null || Array.isArray(res) || (res as Record<string, unknown>)['ok'] !== true) {
        throw new HubError(200, 'malformed /api/host/envelope response: expected object with ok: true', 'malformed_response');
      }
      return res as HostEnvelopeResponse;
    },
    getDesiredShifts: async (signal) => {
      const res = await get<unknown>('host/desired_shifts', undefined, signal);
      if (typeof res !== 'object' || res === null || Array.isArray(res)) {
        throw new HubError(200, 'malformed /api/host/desired_shifts response: expected object', 'malformed_response');
      }
      const rec = res as Record<string, unknown>;
      if (
        rec['ok'] !== true ||
        typeof rec['agentId'] !== 'string' ||
        typeof rec['revision'] !== 'number' ||
        !Number.isFinite(rec['revision']) ||
        !Array.isArray(rec['shifts'])
      ) {
        throw new HubError(
          200,
          'malformed /api/host/desired_shifts response: expected { ok: true, agentId, revision, shifts[] }',
          'malformed_response',
        );
      }
      return res as DesiredShiftsResponse;
    },
    reportHostState: async (req, signal) => {
      const wireShifts = req.shifts.map((entry) => {
        let reason: string | null = entry.reason ?? null;
        if (reason === null) {
          if (entry.violations !== undefined && entry.violations.length > 0) {
            reason = entry.violations.map((v) => `${v.dimension}: ${v.detail}`).join('; ');
          } else if (entry.error !== undefined && entry.error.length > 0) {
            reason = entry.error;
          }
        }
        if (reason !== null) {
          reason = sanitizePortableHostText(reason, 1000);
        }
        const parsedMs = Date.parse(entry.updatedAt);
        const updatedAt = Number.isFinite(parsedMs) && parsedMs >= 0 ? Math.trunc(parsedMs) : Date.now();
        return {
          id: entry.id,
          observedState: entry.observedState,
          appliedRevision: entry.appliedRevision,
          shiftId: entry.shiftId ?? null,
          reason,
          blockedDefDigests: entry.blockedDefDigests ?? [],
          updatedAt,
        };
      });
      const res = await post<unknown>('host/report_state', { shifts: wireShifts }, signal);
      if (typeof res !== 'object' || res === null || Array.isArray(res) || (res as Record<string, unknown>)['ok'] !== true) {
        throw new HubError(200, 'malformed /api/host/report_state response: expected object with ok: true', 'malformed_response');
      }
      return res as ReportHostStateResponse;
    },
    listHosts: async (signal) => {
      const res = await get<unknown>('hosts', undefined, signal);
      if (
        typeof res !== 'object' ||
        res === null ||
        Array.isArray(res) ||
        !Array.isArray((res as Record<string, unknown>)['hosts'])
      ) {
        throw new HubError(200, 'malformed /api/hosts response: expected object with hosts[]', 'malformed_response');
      }
      return res as ListHostsResponse;
    },
    upsertHostShift: async (agentId, req, signal) => {
      const res = await post<unknown>(`hosts/${encodeURIComponent(agentId)}/shifts`, req, signal);
      if (typeof res !== 'object' || res === null || Array.isArray(res)) {
        throw new HubError(200, 'malformed /api/hosts/:agentId/shifts response: expected object', 'malformed_response');
      }
      return res as UpsertHostShiftResponse;
    },
    setHostShiftState: async (agentId, shiftId, req, signal) => {
      const res = await post<unknown>(
        `hosts/${encodeURIComponent(agentId)}/shifts/${encodeURIComponent(shiftId)}/state`,
        req,
        signal,
      );
      if (typeof res !== 'object' || res === null || Array.isArray(res)) {
        throw new HubError(
          200,
          'malformed /api/hosts/:agentId/shifts/:shiftId/state response: expected object',
          'malformed_response',
        );
      }
      return res as SetHostShiftStateResponse;
    },
    checkOpsWriteFence: async (req, signal) => {
      const res = await post<unknown>(
        `ops/projects/${encodeURIComponent(req.projectId)}/resources/${encodeURIComponent(req.resourceId)}/write-fence-check`,
        {
          requestId: req.requestId,
          fenceToken: req.fenceToken,
          resourceRev: req.resourceRev,
          ...(req.workflowId !== undefined ? { workflowId: req.workflowId } : {}),
        },
        signal,
      );
      if (typeof res !== 'object' || res === null || Array.isArray(res)) {
        throw new HubError(200, 'malformed write-fence-check response', 'malformed_response');
      }
      const rec = res as Record<string, unknown>;
      if (typeof rec['allowed'] !== 'boolean') {
        throw new HubError(200, 'malformed write-fence-check response', 'malformed_response');
      }
      return res as OpsWriteFenceCheckResponse;
    },
    getOpsResourceFence: async (projectId, resourceId, signal) => {
      const res = await get<unknown>(
        `ops/projects/${encodeURIComponent(projectId)}/resources/${encodeURIComponent(resourceId)}/fence`,
        undefined,
        signal,
      );
      if (typeof res !== 'object' || res === null || Array.isArray(res)) {
        throw new HubError(200, 'malformed resource fence response', 'malformed_response');
      }
      return res as OpsResourceFenceResponse;
    },
    coordination,
    putFileArtifact: (req) => postBytes<PutFileArtifactResponse>('/api/file-artifacts', req),
  };
}
