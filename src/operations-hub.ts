import {
  authHeader,
  ensureFreshOAuth,
  hubFetch,
  refreshOAuth,
} from './credentials.ts';
import type { CredentialIO } from './credentials.ts';
import {
  normalizeOrigin,
  readStoredCredential,
  resolveEndpoint,
} from './hub.ts';
import type { Credential, CredentialSlotSelector } from './hub.ts';
import {
  K03_IDENTIFIER_RE,
  OPERATIONS_K03_ERROR_CODES,
  OperationsK03Error,
  assertK03PortableOutput,
  assertK03PortableSourceText,
  assertSafeK03RelPath,
  canonicalJsonK03,
  compareUtf16,
  digestK03Value,
  isSha256Prefixed,
  sha256Prefixed,
  validateK03Lock,
  validateK03Snapshot,
} from './operations-k03.ts';
import type {
  K03OperationsBundle,
  OperationsK03ErrorCode,
  PlanResult,
  PortableApplyReceipt,
  PortableOperationPlan,
  PortableRollbackReceipt,
} from './operations-k03.ts';

const HUMAN_SLOT: CredentialSlotSelector = { principal: 'human' };
const KNOWN_ERROR_CODE_SET: ReadonlySet<string> = new Set(OPERATIONS_K03_ERROR_CODES);

export interface OperationIdempotencyInput {
  readonly project: string;
  readonly operation: string;
  readonly previewId: string;
  readonly approvalId: string;
  readonly expectedPreviousRevision: string | null;
}

export interface PlanOperationInput {
  readonly io: CredentialIO;
  readonly hubOrigin: string;
  readonly project: string;
  readonly operation: string;
  readonly bundle: K03OperationsBundle;
  readonly ttlMs?: number;
}

export interface ApplyOperationInput {
  readonly io: CredentialIO;
  readonly hubOrigin: string;
  readonly project: string;
  readonly operation: string;
  readonly previewId: string;
  readonly previewToken: string;
  readonly previewDigest: string;
  readonly expectedPreviousRevision: string | null;
  readonly approve?: boolean;
  readonly approvalId?: string;
  readonly approvalExpiresAt?: string;
  readonly idempotencyKey?: string;
}

export interface RollbackOperationInput {
  readonly io: CredentialIO;
  readonly hubOrigin: string;
  readonly project: string;
  readonly operation: string;
  readonly targetRevision: string;
  readonly expectedCurrentRevision: string;
  readonly reason?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function assertSafeRouteId(value: string, label: string): string {
  if (typeof value !== 'string' || !K03_IDENTIFIER_RE.test(value)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `${label} must be a valid non-empty identifier (got '${String(value)}')`,
    );
  }
  return value;
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label} must be a non-empty string`);
  }
  return value;
}

function normalizeHubOriginStrict(hubOrigin: string): string {
  try {
    return normalizeOrigin(hubOrigin);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new OperationsK03Error('SCHEMA_MISMATCH', `invalid hub origin: ${message}`);
  }
}

function sanitizeServerMessage(raw: unknown, fallback: string, secrets: readonly string[]): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  for (const secret of secrets) {
    if (secret.length > 0 && trimmed.includes(secret)) {
      return fallback;
    }
  }
  return trimmed.slice(0, 240);
}

function opsRouteBase(project: string, operation: string): string {
  const safeProject = encodeURIComponent(assertSafeRouteId(project, 'project'));
  const safeOperation = encodeURIComponent(assertSafeRouteId(operation, 'operation'));
  return `/api/ops/projects/${safeProject}/operations/${safeOperation}`;
}

export function deriveOperationIdempotencyKey(input: OperationIdempotencyInput): string {
  const project = assertSafeRouteId(input.project, 'project');
  const operation = assertSafeRouteId(input.operation, 'operation');
  const previewId = assertSafeRouteId(input.previewId, 'previewId');
  const approvalId = assertSafeRouteId(input.approvalId, 'approvalId');
  const expectedPreviousRevision = input.expectedPreviousRevision;
  if (
    expectedPreviousRevision !== null &&
    (typeof expectedPreviousRevision !== 'string' || expectedPreviousRevision.trim().length === 0)
  ) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'expectedPreviousRevision must be null or a non-empty revision string',
    );
  }
  return sha256Prefixed(
    canonicalJsonK03({
      approvalId,
      expectedPreviousRevision,
      operation,
      previewId,
      project,
    }),
  );
}

interface HumanSession {
  readonly origin: string;
  cred: Credential;
  readonly seenTokens: Set<string>;
}

async function openHumanSession(io: CredentialIO, hubOrigin: string): Promise<HumanSession> {
  const origin = normalizeHubOriginStrict(hubOrigin);
  let stored: Credential | null;
  try {
    stored = readStoredCredential(origin, {
      ...HUMAN_SLOT,
      env: io.env,
      keychain: io.keychain,
    });
  } catch {
    throw new OperationsK03Error(
      'REVOKED_AUTH',
      `unable to read human credential for ${origin}; run \`owenloop login\``,
    );
  }
  if (stored === null) {
    throw new OperationsK03Error(
      'REVOKED_AUTH',
      `no human credential stored for ${origin}; run \`owenloop login --hub ${origin}\``,
    );
  }
  const seenTokens = new Set<string>([stored.accessToken]);
  let fresh: Credential;
  try {
    fresh = await ensureFreshOAuth(io, origin, HUMAN_SLOT, stored);
  } catch {
    throw new OperationsK03Error(
      'REVOKED_AUTH',
      `human credential for ${origin} expired or was revoked; run \`owenloop login\``,
    );
  }
  seenTokens.add(fresh.accessToken);
  return { origin, cred: fresh, seenTokens };
}

async function parseJsonObjectBody(
  res: Response,
  label: string,
): Promise<Record<string, unknown> | undefined> {
  const text = await res.text();
  if (text.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: Hub returned malformed JSON`);
  }
  if (!isPlainRecord(parsed)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}: Hub response must be a JSON object`);
  }
  return parsed;
}

function mapHttpError(
  status: number,
  body: Record<string, unknown> | undefined,
  label: string,
  secrets: readonly string[],
): OperationsK03Error {
  const serverCode = typeof body?.['code'] === 'string' ? body['code'] : undefined;
  const serverError = typeof body?.['error'] === 'string' ? body['error'] : undefined;
  const detail = sanitizeServerMessage(
    body?.['message'] ?? body?.['error'],
    `Hub rejected ${label} with HTTP ${status}`,
    secrets,
  );

  if (status === 401) {
    return new OperationsK03Error(
      'REVOKED_AUTH',
      `Hub authentication failed or was revoked during ${label} (HTTP 401)`,
    );
  }
  if (status === 403) {
    return new OperationsK03Error('FORBIDDEN', `Hub denied permission during ${label} (HTTP 403): ${detail}`);
  }
  if (
    status === 409 ||
    serverCode === 'STALE_REVISION' ||
    serverError === 'stale_revision'
  ) {
    return new OperationsK03Error(
      'STALE_REVISION',
      `Hub rejected stale revision during ${label} (HTTP ${status}): ${detail}`,
    );
  }
  if (serverCode !== undefined && KNOWN_ERROR_CODE_SET.has(serverCode)) {
    return new OperationsK03Error(
      serverCode as OperationsK03ErrorCode,
      `${label} failed (${serverCode}): ${detail}`,
    );
  }
  return new OperationsK03Error('SCHEMA_MISMATCH', `${label} failed with HTTP ${status}: ${detail}`);
}

async function sendHubJson(
  io: CredentialIO,
  session: HumanSession,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  payload: unknown | undefined,
  extraSecrets: readonly string[] = [],
): Promise<Record<string, unknown>> {
  const url = resolveEndpoint(session.origin, path);
  const label = `${method} ${path}`;
  const bodyString = payload === undefined ? undefined : JSON.stringify(payload);

  const attempt = async (cred: Credential): Promise<Response> => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: authHeader(cred),
    };
    if (bodyString !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    return await hubFetch(io, url, {
      method,
      headers,
      ...(bodyString === undefined ? {} : { body: bodyString }),
    });
  };

  let res: Response;
  try {
    res = await attempt(session.cred);
  } catch (err) {
    const msg = sanitizeServerMessage(
      err instanceof Error ? err.message : String(err),
      `Hub transport failed for ${label}`,
      [...session.seenTokens, ...extraSecrets],
    );
    throw new OperationsK03Error('SCHEMA_MISMATCH', msg);
  }

  if (res.status === 401 && session.cred.kind === 'oauth') {
    let refreshed: Credential;
    try {
      refreshed = await refreshOAuth(io, session.origin, HUMAN_SLOT, session.cred);
    } catch {
      throw new OperationsK03Error(
        'REVOKED_AUTH',
        `Hub authentication failed or was revoked during ${label} (HTTP 401)`,
      );
    }
    session.cred = refreshed;
    session.seenTokens.add(refreshed.accessToken);
    try {
      res = await attempt(session.cred);
    } catch (err) {
      const msg = sanitizeServerMessage(
        err instanceof Error ? err.message : String(err),
        `Hub transport failed after refresh for ${label}`,
        [...session.seenTokens, ...extraSecrets],
      );
      throw new OperationsK03Error('SCHEMA_MISMATCH', msg);
    }
  }

  const secrets = [...session.seenTokens, ...extraSecrets];
  if (!res.ok) {
    let errBody: Record<string, unknown> | undefined;
    try {
      errBody = await parseJsonObjectBody(res, label);
    } catch {
      errBody = undefined;
    }
    throw mapHttpError(res.status, errBody, label, secrets);
  }

  const parsed = await parseJsonObjectBody(res, label);
  return parsed ?? {};
}

async function runLiveGetPreflight(
  io: CredentialIO,
  session: HumanSession,
  extraSecrets: readonly string[] = [],
): Promise<void> {
  await sendHubJson(io, session, 'GET', '/api/whoami', undefined, extraSecrets);
}

function validateBundleBeforeUpload(bundle: K03OperationsBundle): {
  readonly snapshotDigest: string;
  readonly lockDigest: string;
  readonly sortedFiles: readonly { readonly relPath: string; readonly contentText: string; readonly sha256: string }[];
} {
  const snapshot = validateK03Snapshot(bundle.snapshot, 'bundle.snapshot');
  const lock = validateK03Lock(bundle.lock, 'bundle.lock');
  if (snapshot.apiVersion !== lock.apiVersion) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      `bundle apiVersion mismatch (${snapshot.apiVersion} vs ${lock.apiVersion})`,
    );
  }
  const snapshotDigest = digestK03Value(snapshot);
  const lockDigest = digestK03Value(lock);
  if (lock.snapshotDigest !== snapshotDigest || bundle.snapshotDigest !== snapshotDigest) {
    throw new OperationsK03Error(
      'STALE_LOCK',
      'bundle snapshotDigest does not match computed UTF-16 canonical snapshot digest',
    );
  }
  if (bundle.lockDigest !== lockDigest) {
    throw new OperationsK03Error(
      'STALE_LOCK',
      'bundle lockDigest does not match computed UTF-16 canonical lock digest',
    );
  }

  const lockPaths = Object.keys(lock.sources).sort(compareUtf16);
  const sortedFiles: { relPath: string; contentText: string; sha256: string }[] = [];
  for (const relPath of lockPaths) {
    assertSafeK03RelPath(relPath, `bundle.sources['${relPath}']`);
    const contentText = bundle.sources.get(relPath);
    if (typeof contentText !== 'string') {
      throw new OperationsK03Error(
        'STALE_LOCK',
        `bundle is missing locked source content for '${relPath}'`,
      );
    }
    const sha256 = sha256Prefixed(contentText);
    if (sha256 !== lock.sources[relPath]) {
      throw new OperationsK03Error(
        'STALE_LOCK',
        `bundle source '${relPath}' digest does not match lockfile`,
      );
    }
    assertK03PortableSourceText(contentText, relPath);
    sortedFiles.push({ relPath, contentText, sha256 });
  }

  return { snapshotDigest, lockDigest, sortedFiles };
}

function optionalStringField(obj: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.${key}: expected string`);
  }
  return value;
}

function optionalNullableStringField(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string | null | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.${key}: expected string or null`);
  }
  return value;
}

function optionalRecordField(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): Readonly<Record<string, unknown>> | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.${key}: expected object`);
  }
  return value;
}

function optionalArrayField(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): readonly unknown[] | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.${key}: expected array`);
  }
  return value;
}

function optionalStringArrayField(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): readonly string[] | undefined {
  const arr = optionalArrayField(obj, key, label);
  if (arr === undefined) return undefined;
  for (let i = 0; i < arr.length; i += 1) {
    if (typeof arr[i] !== 'string') {
      throw new OperationsK03Error('SCHEMA_MISMATCH', `${label}.${key}[${i}]: expected string`);
    }
  }
  return arr as readonly string[];
}

export async function planOperation(input: PlanOperationInput): Promise<PlanResult> {
  const project = assertSafeRouteId(input.project, 'project');
  const operation = assertSafeRouteId(input.operation, 'operation');
  if (input.ttlMs !== undefined) {
    if (typeof input.ttlMs !== 'number' || !Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
      throw new OperationsK03Error('SCHEMA_MISMATCH', 'ttlMs must be a positive integer');
    }
  }

  const verified = validateBundleBeforeUpload(input.bundle);
  const session = await openHumanSession(input.io, input.hubOrigin);

  // Live GET preflight fails closed before any staging mutation.
  await runLiveGetPreflight(input.io, session);

  const base = opsRouteBase(project, operation);
  const uploadRes = await sendHubJson(input.io, session, 'POST', `${base}/uploads`, {
    snapshot: input.bundle.snapshot,
    lock: input.bundle.lock,
  });
  const uploadId = assertSafeRouteId(
    assertNonEmptyString(uploadRes['uploadId'], 'POST uploads response.uploadId'),
    'uploadId',
  );
  const encodedUploadId = encodeURIComponent(uploadId);

  for (const file of verified.sortedFiles) {
    await sendHubJson(input.io, session, 'PUT', `${base}/uploads/${encodedUploadId}/files`, {
      relPath: file.relPath,
      contentText: file.contentText,
      sha256: file.sha256,
    });
  }

  await sendHubJson(input.io, session, 'POST', `${base}/uploads/${encodedUploadId}/complete`, {});

  const previewBody = input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs };
  const previewRes = await sendHubJson(
    input.io,
    session,
    'POST',
    `${base}/uploads/${encodedUploadId}/preview`,
    previewBody,
  );

  const previewId = assertSafeRouteId(
    assertNonEmptyString(previewRes['previewId'], 'POST preview response.previewId'),
    'previewId',
  );
  const previewToken = assertNonEmptyString(
    previewRes['previewToken'],
    'POST preview response.previewToken',
  );
  const previewDigest = previewRes['previewDigest'];
  if (!isSha256Prefixed(previewDigest)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'POST preview response.previewDigest must be sha256:<64-lowercase-hex>',
    );
  }

  const expiresAt = optionalStringField(previewRes, 'expiresAt', 'preview');
  const currentRevision = optionalNullableStringField(previewRes, 'currentRevision', 'preview');
  const summary = optionalRecordField(previewRes, 'summary', 'preview');
  const diff = optionalRecordField(previewRes, 'diff', 'preview');
  const changes = optionalArrayField(previewRes, 'changes', 'preview');
  const warnings = optionalStringArrayField(previewRes, 'warnings', 'preview');

  const plan: PortableOperationPlan = {
    project,
    operation,
    uploadId,
    previewId,
    previewDigest,
    snapshotDigest: verified.snapshotDigest,
    lockDigest: verified.lockDigest,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(currentRevision === undefined ? {} : { currentRevision }),
    ...(summary === undefined ? {} : { summary }),
    ...(diff === undefined ? {} : { diff }),
    ...(changes === undefined ? {} : { changes }),
    ...(warnings === undefined ? {} : { warnings }),
  };

  assertK03PortableOutput(plan, [previewToken, ...session.seenTokens], 'PortableOperationPlan');

  return {
    plan,
    previewToken,
  };
}

export async function applyOperation(input: ApplyOperationInput): Promise<PortableApplyReceipt> {
  const project = assertSafeRouteId(input.project, 'project');
  const operation = assertSafeRouteId(input.operation, 'operation');
  const previewId = assertSafeRouteId(input.previewId, 'previewId');
  const previewToken = assertNonEmptyString(input.previewToken, 'previewToken');
  if (!isSha256Prefixed(input.previewDigest)) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'previewDigest must be sha256:<64-lowercase-hex>',
    );
  }
  if (
    input.expectedPreviousRevision !== null &&
    (typeof input.expectedPreviousRevision !== 'string' ||
      input.expectedPreviousRevision.trim().length === 0)
  ) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'expectedPreviousRevision must be null or a non-empty revision string',
    );
  }

  const wantsApprove = input.approve === true;
  const hasExplicitApprovalId = input.approvalId !== undefined;
  if (wantsApprove && hasExplicitApprovalId) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'specify either approve: true or approvalId, not both',
    );
  }
  if (!wantsApprove && !hasExplicitApprovalId) {
    throw new OperationsK03Error(
      'SCHEMA_MISMATCH',
      'explicit approval is required: pass approve: true or an explicit approvalId',
    );
  }
  if (input.approvalExpiresAt !== undefined) {
    assertNonEmptyString(input.approvalExpiresAt, 'approvalExpiresAt');
  }

  const session = await openHumanSession(input.io, input.hubOrigin);
  await runLiveGetPreflight(input.io, session, [previewToken]);

  const base = opsRouteBase(project, operation);
  let approvalId: string;
  if (wantsApprove) {
    const encodedPreviewId = encodeURIComponent(previewId);
    const approvalPayload = {
      previewToken,
      previewDigest: input.previewDigest,
      ...(input.approvalExpiresAt === undefined ? {} : { expiresAt: input.approvalExpiresAt }),
    };
    const approvalRes = await sendHubJson(
      input.io,
      session,
      'POST',
      `${base}/previews/${encodedPreviewId}/approvals`,
      approvalPayload,
      [previewToken],
    );
    approvalId = assertSafeRouteId(
      assertNonEmptyString(approvalRes['approvalId'], 'POST approvals response.approvalId'),
      'approvalId',
    );
  } else {
    approvalId = assertSafeRouteId(
      assertNonEmptyString(input.approvalId, 'approvalId'),
      'approvalId',
    );
  }

  const idempotencyKey =
    input.idempotencyKey !== undefined
      ? assertNonEmptyString(input.idempotencyKey, 'idempotencyKey')
      : deriveOperationIdempotencyKey({
          project,
          operation,
          previewId,
          approvalId,
          expectedPreviousRevision: input.expectedPreviousRevision,
        });

  if (idempotencyKey.includes(previewToken)) {
    throw new OperationsK03Error(
      'PORTABLE_OUTPUT_VIOLATION',
      'idempotencyKey must never embed previewToken',
    );
  }

  const activateRes = await sendHubJson(
    input.io,
    session,
    'POST',
    `${base}/activate`,
    {
      previewId,
      previewToken,
      approvalId,
      expectedPreviousRevision: input.expectedPreviousRevision,
      idempotencyKey,
    },
    [previewToken],
  );

  const rawRevision = activateRes['activeRevision'] ?? activateRes['revision'];
  const activeRevision = assertNonEmptyString(rawRevision, 'POST activate response.activeRevision');
  const activatedAt = optionalStringField(activateRes, 'activatedAt', 'activate');
  const status = optionalStringField(activateRes, 'status', 'activate');

  const receipt: PortableApplyReceipt = {
    project,
    operation,
    previewId,
    approvalId,
    idempotencyKey,
    expectedPreviousRevision: input.expectedPreviousRevision,
    activeRevision,
    ...(activatedAt === undefined ? {} : { activatedAt }),
    ...(status === undefined ? {} : { status }),
  };

  assertK03PortableOutput(receipt, [previewToken, ...session.seenTokens], 'PortableApplyReceipt');
  return receipt;
}

export async function rollbackOperation(
  input: RollbackOperationInput,
): Promise<PortableRollbackReceipt> {
  const project = assertSafeRouteId(input.project, 'project');
  const operation = assertSafeRouteId(input.operation, 'operation');
  const targetRevision = assertNonEmptyString(input.targetRevision, 'targetRevision');
  const expectedCurrentRevision = assertNonEmptyString(
    input.expectedCurrentRevision,
    'expectedCurrentRevision',
  );
  if (input.reason !== undefined) {
    assertNonEmptyString(input.reason, 'reason');
    assertK03PortableOutput({ reason: input.reason }, [], 'rollback.reason');
  }

  const session = await openHumanSession(input.io, input.hubOrigin);
  await runLiveGetPreflight(input.io, session);

  const base = opsRouteBase(project, operation);
  const rollbackPayload = {
    targetRevision,
    expectedCurrentRevision,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
  const rollbackRes = await sendHubJson(
    input.io,
    session,
    'POST',
    `${base}/rollback`,
    rollbackPayload,
  );

  const rawRevision = rollbackRes['activeRevision'] ?? rollbackRes['revision'] ?? targetRevision;
  const activeRevision = assertNonEmptyString(rawRevision, 'POST rollback response.activeRevision');
  const rolledBackAt = optionalStringField(rollbackRes, 'rolledBackAt', 'rollback');
  const status = optionalStringField(rollbackRes, 'status', 'rollback');

  const receipt: PortableRollbackReceipt = {
    project,
    operation,
    targetRevision,
    expectedCurrentRevision,
    activeRevision,
    ...(rolledBackAt === undefined ? {} : { rolledBackAt }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(status === undefined ? {} : { status }),
  };

  assertK03PortableOutput(receipt, [...session.seenTokens], 'PortableRollbackReceipt');
  return receipt;
}
