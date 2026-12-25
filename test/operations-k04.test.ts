import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { COMMAND_OPTIONS, USAGE, main } from '../src/cli.ts';
import type { Credential } from '../src/hub.ts';
import {
  OperationsK03Error,
  assertK03PortableOutput,
  assertK03PortableValue,
  assertSafeK03RelPath,
  canonicalJsonK03,
  digestK03Value,
  loadK03OperationsBundle,
  sha256Prefixed,
} from '../src/operations-k03.ts';
import type {
  K03LockV1,
  K03OperationsBundle,
  K03SnapshotV1,
  OperationsK03ErrorCode,
} from '../src/operations-k03.ts';
import {
  applyOperation,
  deriveOperationIdempotencyKey,
  planOperation,
  rollbackOperation,
} from '../src/operations-hub.ts';
import { loadHostPolicy } from '../packages/work/src/host/policy.ts';
import type { HostPolicy } from '../packages/work/src/host/policy.ts';
import {
  defaultHostResourceBindingsPath,
  loadHostResourceBindings,
  preflightHostOperation,
  resolveHostResourceBinding,
  resolveLocalResourcePath,
  summarizeHostPreflightPortable,
} from '../packages/work/src/host/resource-bindings.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const BIN_PATH = join(REPO_ROOT, 'bin', 'owenloop.mjs');
const DIST_INDEX_URL = new URL('../dist/src/index.js', import.meta.url).href;
const DIGEST_PIN = 'a'.repeat(64);
const HUMAN_BEARER_TOKEN = 'mcpat_k04_human_session_secret_9876543210';
const AGENT_BEARER_TOKEN = 'olp_k04_agent_slot_secret_1234567890';
const PREVIEW_SECRET_TOKEN = 'pvt_k04_ephemeral_preview_token_secret_xyz987';

function assertK03Error(fn: () => unknown, expectedCode: OperationsK03ErrorCode): OperationsK03Error {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof OperationsK03Error, `expected OperationsK03Error(${expectedCode}), got ${String(caught)}`);
  assert.equal(caught.code, expectedCode, `expected code ${expectedCode}, got ${caught.code}: ${caught.message}`);
  return caught;
}

async function assertK03Rejects(
  fn: () => Promise<unknown>,
  expectedCode: OperationsK03ErrorCode,
): Promise<OperationsK03Error> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof OperationsK03Error, `expected OperationsK03Error(${expectedCode}), got ${String(caught)}`);
  assert.equal(caught.code, expectedCode, `expected code ${expectedCode}, got ${caught.code}: ${caught.message}`);
  return caught;
}

function makeSampleK03Dir(parentDir: string, name = 'k03-sample'): {
  readonly dir: string;
  readonly snapshot: K03SnapshotV1;
  readonly lock: K03LockV1;
  readonly sources: Readonly<Record<string, string>>;
} {
  const dir = join(parentDir, name);
  mkdirSync(join(dir, 'packages'), { recursive: true });

  const sources: Record<string, string> = {
    'packages/Z-policy.yaml': 'apiVersion: operations/v1\nname: z-policy\nversion: 1.0.0\n',
    'packages/a-ci.yaml': 'apiVersion: operations/v1\nname: a-ci\nversion: 2.0.0\n',
    'packages/b-vcs.yaml': 'apiVersion: operations/v1\nname: b-vcs\nversion: 1.2.0\n',
  };

  for (const [relPath, content] of Object.entries(sources)) {
    writeFileSync(join(dir, relPath), content, 'utf8');
  }

  const snapshot: K03SnapshotV1 = {
    apiVersion: 'operations/v2',
    project: 'platform-api',
    operation: 'release-ops',
    capabilities: ['build:standard'],
    crews: ['delivery'],
    scopes: ['prod'],
    requireCommandLane: false,
    resources: [
      { id: 'repo-core', kind: 'git_repo', locality: 'local' },
      { id: 'ops-book', kind: 'workbook', locality: 'local' },
      { id: 'artifacts', kind: 'artifact_store', locality: 'local' },
      { id: 'runbook', kind: 'document', locality: 'local' },
      { id: 'upstream-gh', kind: 'github_repo', locality: 'remote' },
    ],
  };

  const lockSources: Record<string, string> = {};
  for (const [relPath, content] of Object.entries(sources)) {
    lockSources[relPath] = sha256Prefixed(content);
  }

  const lock: K03LockV1 = {
    apiVersion: 'operations/v2',
    snapshotDigest: digestK03Value(snapshot),
    sources: lockSources,
  };

  writeFileSync(join(dir, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  writeFileSync(join(dir, 'operations.lock'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');

  return { dir, snapshot, lock, sources };
}

function writeHumanCredentials(
  configDir: string,
  origin: string,
  cred: Credential,
  extraSlots?: Record<string, Credential>,
): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  const credPath = join(configDir, 'credentials.json');
  const hubs: Record<string, Record<string, Credential>> = {
    [origin]: {
      ...(extraSlots ?? {}),
      human: cred,
    },
  };
  writeFileSync(credPath, `${JSON.stringify({ version: 2, hubs }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(credPath, 0o600);
}

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly auth: string | undefined;
  readonly body: unknown;
}

interface MockK03HubState {
  activeRevision: string | null;
  revCounter: number;
  uploadCounter: number;
  previewCounter: number;
  approvalCounter: number;
  whoamiStatus: number;
  validToken: string;
  refreshedToken?: string;
  leakInPreview?: boolean;
  uploads: Map<string, { files: string[]; completed: boolean }>;
  previews: Map<string, { previewToken: string; previewDigest: string }>;
  approvals: Map<string, { previewId: string; previewDigest: string }>;
  idempotencyReceipts: Map<string, Record<string, unknown>>;
  requests: RecordedRequest[];
}

async function readReqJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) return undefined;
  if (req.headers['content-type']?.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text).entries());
  }
  return JSON.parse(text) as unknown;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(bytes.byteLength),
  });
  res.end(bytes);
}

async function startMockK03Hub(): Promise<{
  readonly origin: string;
  readonly state: MockK03HubState;
  readonly close: () => Promise<void>;
}> {
  const state: MockK03HubState = {
    activeRevision: null,
    revCounter: 0,
    uploadCounter: 0,
    previewCounter: 0,
    approvalCounter: 0,
    whoamiStatus: 200,
    validToken: HUMAN_BEARER_TOKEN,
    uploads: new Map(),
    previews: new Map(),
    approvals: new Map(),
    idempotencyReceipts: new Map(),
    requests: [],
  };

  let origin = '';
  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const path = req.url ?? '/';
    const auth = req.headers.authorization;
    const body = method === 'GET' ? undefined : await readReqJson(req);
    state.requests.push({ method, path, auth, body });

    if (method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      sendJson(res, 200, { token_endpoint: `${origin}/oauth/token` });
      return;
    }
    if (method === 'POST' && path === '/oauth/token') {
      if (state.refreshedToken !== undefined) {
        state.validToken = state.refreshedToken;
        sendJson(res, 200, {
          access_token: state.refreshedToken,
          refresh_token: 'rt_k04_rotated',
          expires_in: 3600,
        });
        return;
      }
      sendJson(res, 401, { error: 'invalid_grant', message: 'refresh token revoked' });
      return;
    }

    if (auth !== `Bearer ${state.validToken}`) {
      sendJson(res, 401, { code: 'REVOKED_AUTH', message: 'invalid or revoked token' });
      return;
    }

    if (method === 'GET' && path === '/api/whoami') {
      if (state.whoamiStatus !== 200) {
        sendJson(res, state.whoamiStatus, { message: `whoami denied (${state.whoamiStatus})` });
        return;
      }
      sendJson(res, 200, { principal: 'human', orgId: 'org_k04' });
      return;
    }

    const uploadMatch = /^\/api\/ops\/projects\/([^/]+)\/operations\/([^/]+)\/uploads$/.exec(path);
    if (method === 'POST' && uploadMatch) {
      state.uploadCounter += 1;
      const uploadId = `opu_${state.uploadCounter}`;
      state.uploads.set(uploadId, { files: [], completed: false });
      sendJson(res, 201, { uploadId });
      return;
    }

    const fileMatch = /^\/api\/ops\/projects\/([^/]+)\/operations\/([^/]+)\/uploads\/([^/]+)\/files$/.exec(path);
    if (method === 'PUT' && fileMatch) {
      const uploadId = decodeURIComponent(fileMatch[3]!);
      const entry = state.uploads.get(uploadId);
      const record = body as Record<string, unknown>;
      if (!entry || typeof record['relPath'] !== 'string') {
        sendJson(res, 400, { code: 'SCHEMA_MISMATCH', message: 'invalid file upload' });
        return;
      }
      entry.files.push(record['relPath']);
      sendJson(res, 200, { ok: true, relPath: record['relPath'] });
      return;
    }

    const completeMatch = /^\/api\/ops\/projects\/([^/]+)\/operations\/([^/]+)\/uploads\/([^/]+)\/complete$/.exec(path);
    if (method === 'POST' && completeMatch) {
      const uploadId = decodeURIComponent(completeMatch[3]!);
      const entry = state.uploads.get(uploadId);
      if (!entry) {
        sendJson(res, 404, { code: 'SCHEMA_MISMATCH', message: 'unknown uploadId' });
        return;
      }
      entry.completed = true;
      sendJson(res, 200, { uploadId, status: 'completed' });
      return;
    }

    const previewMatch = /^\/api\/ops\/projects\/([^/]+)\/operations\/([^/]+)\/uploads\/([^/]+)\/preview$/.exec(path);
    if (method === 'POST' && previewMatch) {
      const uploadId = decodeURIComponent(previewMatch[3]!);
      const entry = state.uploads.get(uploadId);
      if (!entry || !entry.completed) {
        sendJson(res, 400, { code: 'SCHEMA_MISMATCH', message: 'upload not complete' });
        return;
      }
      state.previewCounter += 1;
      const previewId = `opp_${state.previewCounter}`;
      const previewToken = `${PREVIEW_SECRET_TOKEN}_${state.previewCounter}`;
      const previewDigest = sha256Prefixed(`preview:${uploadId}:${state.previewCounter}`);
      state.previews.set(previewId, { previewToken, previewDigest });
      sendJson(res, 200, {
        previewId,
        previewToken,
        previewDigest,
        expiresAt: '2026-12-31T00:00:00Z',
        currentRevision: state.activeRevision,
        summary: state.leakInPreview
          ? { note: `leaked ${previewToken}` }
          : { fileCount: entry.files.length, status: 'ready' },
      });
      return;
    }

    const approvalMatch = /^\/api\/ops\/projects\/([^/]+)\/operations\/([^/]+)\/previews\/([^/]+)\/approvals$/.exec(path);
    if (method === 'POST' && approvalMatch) {
      const previewId = decodeURIComponent(approvalMatch[3]!);
      const pv = state.previews.get(previewId);
      const record = body as Record<string, unknown>;
      if (!pv || record['previewToken'] !== pv.previewToken || record['previewDigest'] !== pv.previewDigest) {
        sendJson(res, 403, { code: 'FORBIDDEN', message: 'preview token or digest mismatch' });
        return;
      }
      state.approvalCounter += 1;
      const approvalId = `opa_${state.approvalCounter}`;
      state.approvals.set(approvalId, { previewId, previewDigest: pv.previewDigest });
      sendJson(res, 201, { approvalId });
      return;
    }

    const activateMatch = /^\/api\/ops\/projects\/([^/]+)\/operations\/([^/]+)\/activate$/.exec(path);
    if (method === 'POST' && activateMatch) {
      const record = body as Record<string, unknown>;
      const previewId = record['previewId'] as string;
      const approvalId = record['approvalId'] as string;
      const idempotencyKey = record['idempotencyKey'] as string;
      const expectedPrev = record['expectedPreviousRevision'] as string | null;

      const existing = state.idempotencyReceipts.get(idempotencyKey);
      if (existing !== undefined) {
        sendJson(res, 200, existing);
        return;
      }
      const pv = state.previews.get(previewId);
      const ap = state.approvals.get(approvalId);
      if (!pv || !ap || ap.previewId !== previewId || record['previewToken'] !== pv.previewToken) {
        sendJson(res, 403, { code: 'FORBIDDEN', message: 'invalid approval or preview token' });
        return;
      }
      if (expectedPrev !== state.activeRevision) {
        sendJson(res, 409, {
          code: 'STALE_REVISION',
          message: `expectedPreviousRevision=${String(expectedPrev)} != active=${String(state.activeRevision)}`,
        });
        return;
      }
      state.revCounter += 1;
      state.activeRevision = `rev_${state.revCounter}`;
      const receipt = {
        activeRevision: state.activeRevision,
        activatedAt: '2026-12-25T01:30:00Z',
        status: 'activated',
      };
      state.idempotencyReceipts.set(idempotencyKey, receipt);
      sendJson(res, 200, receipt);
      return;
    }

    const rollbackMatch = /^\/api\/ops\/projects\/([^/]+)\/operations\/([^/]+)\/rollback$/.exec(path);
    if (method === 'POST' && rollbackMatch) {
      const record = body as Record<string, unknown>;
      const targetRevision = record['targetRevision'] as string;
      const expectedCurrent = record['expectedCurrentRevision'] as string;
      if (expectedCurrent !== state.activeRevision) {
        sendJson(res, 409, {
          code: 'STALE_REVISION',
          message: `expectedCurrentRevision=${expectedCurrent} != active=${String(state.activeRevision)}`,
        });
        return;
      }
      state.activeRevision = targetRevision;
      sendJson(res, 200, {
        activeRevision: targetRevision,
        rolledBackAt: '2026-12-25T01:35:00Z',
        status: 'rolled_back',
      });
      return;
    }

    sendJson(res, 404, { message: `unexpected route ${method} ${path}` });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    state,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

function makeHostFixture(
  rootDir: string,
  hostName: string,
  opts?: {
    allowedCapabilities?: readonly string[];
    allowedCrews?: readonly string[];
    allowedScopes?: readonly string[];
    allowCommandLane?: boolean;
  },
): {
  readonly hostRoot: string;
  readonly workRoot: string;
  readonly policyPath: string;
  readonly bindingsPath: string;
  readonly policy: HostPolicy;
  readonly localPaths: Readonly<Record<string, string>>;
} {
  const hostRoot = join(rootDir, hostName);
  const configDir = join(hostRoot, 'config');
  const workRoot = join(hostRoot, 'work');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);

  const localPaths: Record<string, string> = {
    'repo-core': join(workRoot, 'repos', 'core'),
    'ops-book': join(workRoot, 'workbooks', 'ops'),
    artifacts: join(workRoot, 'artifacts', 'dist'),
    runbook: join(workRoot, 'docs', 'runbook.md'),
  };
  mkdirSync(localPaths['repo-core']!, { recursive: true });
  mkdirSync(localPaths['ops-book']!, { recursive: true });
  mkdirSync(localPaths['artifacts']!, { recursive: true });
  mkdirSync(join(workRoot, 'docs'), { recursive: true });
  writeFileSync(localPaths['runbook']!, '# Runbook\n', 'utf8');

  const policyObj: Record<string, unknown> = {
    remoteControl: true,
    defPolicy: 'enforce',
    artifactPolicy: 'enforce',
    allowCommandLane: opts?.allowCommandLane ?? false,
    permissionModeCeiling: 'auto-safe',
    allowedWorkdirRoots: [workRoot],
    allowedCrews: opts?.allowedCrews ?? ['delivery'],
    ...(opts?.allowedCapabilities === undefined ? { allowedCapabilities: ['build:*', 'verify'] } : { allowedCapabilities: opts.allowedCapabilities }),
    ...(opts?.allowedScopes === undefined ? { allowedScopes: ['prod'] } : { allowedScopes: opts.allowedScopes }),
    pinnedDigests: { [DIGEST_PIN]: { steps: '*' } },
  };
  const policyPath = join(configDir, 'host-policy.json');
  writeFileSync(policyPath, `${JSON.stringify(policyObj, null, 2)}\n`, { mode: 0o600 });
  chmodSync(policyPath, 0o600);

  const bindingsObj = {
    version: 1,
    bindings: {
      'repo-core': { kind: 'local', resourceKind: 'git_repo', localPath: localPaths['repo-core'] },
      'ops-book': { kind: 'local', resourceKind: 'workbook', localPath: localPaths['ops-book'] },
      artifacts: { kind: 'local', resourceKind: 'artifact_store', localPath: localPaths['artifacts'] },
      runbook: { kind: 'local', resourceKind: 'document', localPath: localPaths['runbook'] },
      'upstream-gh': {
        kind: 'remote',
        resourceKind: 'github_repo',
        ref: 'github://typicalday/owenloop#main',
      },
    },
  };
  const bindingsPath = join(configDir, 'host-resource-bindings.json');
  writeFileSync(bindingsPath, `${JSON.stringify(bindingsObj, null, 2)}\n`, { mode: 0o600 });
  chmodSync(bindingsPath, 0o600);

  const policy = loadHostPolicy(policyPath, { OWENLOOP_CONFIG_DIR: configDir });
  return { hostRoot, workRoot, policyPath, bindingsPath, policy, localPaths };
}

async function runCompiledCli(
  argv: readonly string[],
  opts: {
    readonly cwd: string;
    readonly env: Record<string, string | undefined>;
    readonly stdin?: string;
  },
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [BIN_PATH, ...argv], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error(`compiled CLI timed out: ${argv.join(' ')}`));
    }, 15_000);
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({
        status: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin, 'utf8');
    }
    child.stdin.end();
  });
}

// ---- 1. K03 contracts, canonical UTF-16 digests, guards, and dist exports ---

test('K03 contracts: dist/src/index.js exports, UTF-16 canonicalJson, digests, toJSON/secret/path/no-follow guards', async () => {
  const distBarrel = (await import(DIST_INDEX_URL)) as Record<string, unknown>;
  for (const name of [
    'OperationsK03Error',
    'canonicalJsonK03',
    'sha256Prefixed',
    'digestK03Value',
    'assertSafeK03RelPath',
    'assertK03PortableValue',
    'assertK03PortableOutput',
    'loadK03OperationsBundle',
    'deriveOperationIdempotencyKey',
    'planOperation',
    'applyOperation',
    'rollbackOperation',
  ]) {
    assert.equal(typeof distBarrel[name], 'function', `dist/src/index.js must export ${name}`);
  }

  // UTF-16 code-unit sort: 'Z' (0x5a) < 'a' (0x61), -0 normalized to 0
  assert.equal(canonicalJsonK03({ b: 1, Z: -0, a: 2 }), '{"Z":0,"a":2,"b":1}');
  assert.match(digestK03Value({ hello: 'world' }), /^sha256:[0-9a-f]{64}$/);
  assert.equal(digestK03Value({ a: 1, b: 2 }), digestK03Value({ b: 2, a: 1 }));

  // Reject non-finite, undefined array element, circular, prototype key, own/inherited toJSON
  assertK03Error(() => canonicalJsonK03(Number.NaN), 'SCHEMA_MISMATCH');
  assertK03Error(() => canonicalJsonK03([1, undefined]), 'SCHEMA_MISMATCH');
  const circular: Record<string, unknown> = {};
  circular['self'] = circular;
  assertK03Error(() => canonicalJsonK03(circular), 'SCHEMA_MISMATCH');
  assertK03Error(() => canonicalJsonK03(JSON.parse('{"__proto__":1}')), 'SCHEMA_MISMATCH');
  assertK03Error(() => canonicalJsonK03({ toJSON: () => ({ safe: true }) }), 'SCHEMA_MISMATCH');
  assertK03Error(() => canonicalJsonK03(new Date()), 'SCHEMA_MISMATCH');
  class CustomToJson {
    toJSON(): Record<string, unknown> {
      return { ok: true };
    }
  }
  assertK03Error(() => canonicalJsonK03(new CustomToJson()), 'SCHEMA_MISMATCH');

  // Portable value guards: execution keys, secrets, absolute paths, forbidden relPaths
  assertK03Error(() => assertK03PortableValue({ command: 'echo hi' }), 'SCHEMA_MISMATCH');
  assertK03Error(() => assertK03PortableValue({ previewToken: 'abc' }), 'SECRET_DETECTED');
  assertK03Error(() => assertK03PortableValue({ note: 'ghp_1234567890abcdef' }), 'SECRET_DETECTED');
  assertK03Error(() => assertK03PortableValue({ note: 'olp_1234567890abcdef' }), 'SECRET_DETECTED');
  assertK03Error(() => assertK03PortableValue({ note: 'Bearer tok_abcdef1234' }), 'SECRET_DETECTED');
  assertK03Error(() => assertK03PortableValue({ dir: '/Users/alice/work' }), 'ABSOLUTE_PATH');
  assertK03Error(() => assertSafeK03RelPath('/etc/passwd'), 'ABSOLUTE_PATH');
  assertK03Error(() => assertSafeK03RelPath('../escape.yaml'), 'SCHEMA_MISMATCH');
  assertK03Error(() => assertSafeK03RelPath('.git/config'), 'SCHEMA_MISMATCH');

  // Portable output guard rejects injected secrets, tokens, absolute paths, and toJSON traps
  assertK03Error(
    () => assertK03PortableOutput({ previewId: 'opp_1', previewToken: 'secret' }),
    'PORTABLE_OUTPUT_VIOLATION',
  );
  assertK03Error(
    () => assertK03PortableOutput({ note: `token=${PREVIEW_SECRET_TOKEN}` }, [PREVIEW_SECRET_TOKEN]),
    'PORTABLE_OUTPUT_VIOLATION',
  );
  assertK03Error(
    () => assertK03PortableOutput({ path: '/tmp/hostA/repo' }),
    'PORTABLE_OUTPUT_VIOLATION',
  );
  assertK03Error(
    () => assertK03PortableOutput({ trap: { toJSON: () => 'clean' } }),
    'PORTABLE_OUTPUT_VIOLATION',
  );

  // No-follow bundle loader: valid bundle, stale lock, symlink refusal, secret in source
  const tempDir = mkdtempSync(join(tmpdir(), 'owenloop-k04-bundle-'));
  try {
    const sample = makeSampleK03Dir(tempDir);
    const loaded = loadK03OperationsBundle(sample.dir);
    assert.equal(loaded.snapshotDigest, sample.lock.snapshotDigest);
    assert.deepEqual([...loaded.sources.keys()], [
      'packages/Z-policy.yaml',
      'packages/a-ci.yaml',
      'packages/b-vcs.yaml',
    ]);

    // Symlinked directory refused
    const symDir = join(tempDir, 'sym-bundle');
    symlinkSync(sample.dir, symDir);
    assertK03Error(() => loadK03OperationsBundle(symDir), 'DENIED_LOCAL_PATH');

    // Symlinked source file refused
    const symFileSample = makeSampleK03Dir(tempDir, 'k03-sym-file');
    const outsideFile = join(tempDir, 'outside.yaml');
    writeFileSync(outsideFile, symFileSample.sources['packages/a-ci.yaml']!, 'utf8');
    rmSync(join(symFileSample.dir, 'packages/a-ci.yaml'));
    symlinkSync(outsideFile, join(symFileSample.dir, 'packages/a-ci.yaml'));
    assertK03Error(() => loadK03OperationsBundle(symFileSample.dir), 'DENIED_LOCAL_PATH');

    // Stale lock refused
    const staleSample = makeSampleK03Dir(tempDir, 'k03-stale');
    writeFileSync(join(staleSample.dir, 'packages/a-ci.yaml'), 'tampered: true\n', 'utf8');
    assertK03Error(() => loadK03OperationsBundle(staleSample.dir), 'STALE_LOCK');

    // Secret in source refused
    const secretSample = makeSampleK03Dir(tempDir, 'k03-secret-src');
    const badText = 'note: ghp_secretvalue1234567890\n';
    writeFileSync(join(secretSample.dir, 'packages/a-ci.yaml'), badText, 'utf8');
    const updatedLock: K03LockV1 = {
      ...secretSample.lock,
      sources: {
        ...secretSample.lock.sources,
        'packages/a-ci.yaml': sha256Prefixed(badText),
      },
    };
    writeFileSync(join(secretSample.dir, 'operations.lock'), JSON.stringify(updatedLock), 'utf8');
    assertK03Error(() => loadK03OperationsBundle(secretSample.dir), 'SECRET_DETECTED');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---- 2. Two Hosts with distinct local paths & opaque remote refs -----------

test('Host resource bindings: two Hosts map identical logical IDs to distinct paths while keeping remote refs opaque', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'owenloop-k04-hosts-'));
  try {
    assert.equal(
      defaultHostResourceBindingsPath({ OWENLOOP_CONFIG_DIR: join(tempDir, 'cfg') }),
      join(tempDir, 'cfg', 'host-resource-bindings.json'),
    );

    const hostA = makeHostFixture(tempDir, 'hostA');
    const hostB = makeHostFixture(tempDir, 'hostB');

    const bindingsA = loadHostResourceBindings(hostA.bindingsPath);
    const bindingsB = loadHostResourceBindings(hostB.bindingsPath);

    const reqs = {
      capabilities: ['build:standard', 'verify'],
      crews: ['delivery'],
      scopes: ['prod'],
      requireCommandLane: false,
      resources: [
        { id: 'repo-core', kind: 'git_repo', locality: 'local' as const },
        { id: 'ops-book', kind: 'workbook', locality: 'local' as const },
        { id: 'artifacts', kind: 'artifact_store', locality: 'local' as const },
        { id: 'runbook', kind: 'document', locality: 'local' as const },
        { id: 'upstream-gh', kind: 'github_repo', locality: 'remote' as const },
      ],
    };

    const preflightA = preflightHostOperation(reqs, bindingsA, hostA.policy);
    const preflightB = preflightHostOperation(reqs, bindingsB, hostB.policy);

    const byIdA = new Map(preflightA.resolvedBindings.map((b) => [b.resourceId, b]));
    const byIdB = new Map(preflightB.resolvedBindings.map((b) => [b.resourceId, b]));

    for (const id of ['repo-core', 'ops-book', 'artifacts', 'runbook']) {
      const resA = byIdA.get(id)!;
      const resB = byIdB.get(id)!;
      assert.equal(resA.kind, 'local');
      assert.equal(resB.kind, 'local');
      assert.equal(resA.canonicalLocalPath, realpathSync(hostA.localPaths[id]!));
      assert.equal(resB.canonicalLocalPath, realpathSync(hostB.localPaths[id]!));
      assert.notEqual(resA.canonicalLocalPath, resB.canonicalLocalPath);
    }

    // Remote reference stays opaque and identical on both Hosts without filesystem expansion
    const remoteA = byIdA.get('upstream-gh')!;
    const remoteB = byIdB.get('upstream-gh')!;
    assert.deepEqual(remoteA, {
      kind: 'remote',
      resourceId: 'upstream-gh',
      resourceKind: 'github_repo',
      ref: 'github://typicalday/owenloop#main',
    });
    assert.deepEqual(remoteB, remoteA);

    // Portable preflight summary contains zero local paths
    const portableSummary = summarizeHostPreflightPortable(preflightA);
    assert.deepEqual(portableSummary, {
      ok: true,
      localBindingCount: 4,
      remoteBindingCount: 1,
      resourceIds: ['artifacts', 'ops-book', 'repo-core', 'runbook', 'upstream-gh'],
    });
    assertK03PortableOutput(portableSummary, [hostA.hostRoot, hostA.workRoot, hostB.hostRoot]);

    // Negative controls on Host bindings & ceilings
    // 1. UNSUPPORTED_BINDING: missing resource, wrong kind, unsupported local resourceKind
    assertK03Error(
      () =>
        resolveHostResourceBinding(
          { id: 'missing-res', kind: 'git_repo', locality: 'local' },
          bindingsA,
          hostA.policy,
        ),
      'UNSUPPORTED_BINDING',
    );
    assertK03Error(
      () =>
        resolveHostResourceBinding(
          { id: 'repo-core', kind: 'workbook', locality: 'local' },
          bindingsA,
          hostA.policy,
        ),
      'UNSUPPORTED_BINDING',
    );
    const badLocalKindPath = join(hostA.hostRoot, 'config', 'bad-local-kind.json');
    writeFileSync(
      badLocalKindPath,
      JSON.stringify({
        version: 1,
        bindings: {
          r1: { kind: 'local', resourceKind: 'github_repo', localPath: hostA.localPaths['repo-core'] },
        },
      }),
      { mode: 0o600 },
    );
    assertK03Error(() => loadHostResourceBindings(badLocalKindPath), 'UNSUPPORTED_BINDING');

    // 2. DENIED_LOCAL_PATH: outside allowedWorkdirRoots, intra-root symlink, loose 0644 mode, symlinked bindings file, relative path
    const outsidePath = join(tempDir, 'outside-dir');
    mkdirSync(outsidePath, { recursive: true });
    assertK03Error(() => resolveLocalResourcePath(outsidePath, hostA.policy), 'DENIED_LOCAL_PATH');

    const intraRootLink = join(hostA.workRoot, 'repos', 'core-link');
    symlinkSync(hostA.localPaths['repo-core']!, intraRootLink);
    assertK03Error(() => resolveLocalResourcePath(intraRootLink, hostA.policy), 'DENIED_LOCAL_PATH');

    const looseBindingsPath = join(hostA.hostRoot, 'config', 'loose-bindings.json');
    writeFileSync(looseBindingsPath, readFileSync(hostA.bindingsPath, 'utf8'), { mode: 0o644 });
    chmodSync(looseBindingsPath, 0o644);
    assertK03Error(() => loadHostResourceBindings(looseBindingsPath), 'DENIED_LOCAL_PATH');

    const symBindingsPath = join(hostA.hostRoot, 'config', 'sym-bindings.json');
    symlinkSync(hostA.bindingsPath, symBindingsPath);
    assertK03Error(() => loadHostResourceBindings(symBindingsPath), 'DENIED_LOCAL_PATH');

    assertK03Error(() => resolveLocalResourcePath('relative/repo', hostA.policy), 'DENIED_LOCAL_PATH');

    // 3. INCOMPATIBLE_HOST: disallowed capability, disallowed crew, disallowed scope, disallowed command lane
    assertK03Error(
      () => preflightHostOperation({ capabilities: ['deploy:prod'] }, bindingsA, hostA.policy),
      'INCOMPATIBLE_HOST',
    );
    assertK03Error(
      () => preflightHostOperation({ crews: ['other-crew'] }, bindingsA, hostA.policy),
      'INCOMPATIBLE_HOST',
    );
    assertK03Error(
      () => preflightHostOperation({ scopes: ['staging'] }, bindingsA, hostA.policy),
      'INCOMPATIBLE_HOST',
    );
    assertK03Error(
      () => preflightHostOperation({ requireCommandLane: true }, bindingsA, hostA.policy),
      'INCOMPATIBLE_HOST',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---- 3. Compiled CLI K03 round-trip, token handoff, no state.db, zero leakage

test('Compiled bin/owenloop.mjs operations plan/apply/rollback round-trip with mock K03 Hub and zero leakage', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'owenloop-k04-e2e-'));
  const hub = await startMockK03Hub();
  try {
    const sample = makeSampleK03Dir(tempDir);
    const hostA = makeHostFixture(tempDir, 'hostA');
    const hostB = makeHostFixture(tempDir, 'hostB');
    const workCwd = join(tempDir, 'cwd');
    const homeDir = join(tempDir, 'home');
    const configDir = join(homeDir, '.owenloop');
    mkdirSync(workCwd, { recursive: true });
    writeHumanCredentials(
      configDir,
      hub.origin,
      { kind: 'oauth-pasted', accessToken: HUMAN_BEARER_TOKEN },
      { 'agent:default': { kind: 'agent', accessToken: AGENT_BEARER_TOKEN } },
    );

    const cliEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: homeDir,
      OWENLOOP_CONFIG_DIR: configDir,
      OWENLOOP_NO_KEYCHAIN: '1',
      OWENLOOP_PREVIEW_TOKEN: undefined,
    };

    const tokenFile = join(tempDir, 'preview.token');
    const planRes = await runCompiledCli(
      [
        'operations',
        'plan',
        sample.dir,
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--hub',
        hub.origin,
        '--ttl-ms',
        '60000',
        '--preview-token-file',
        tokenFile,
        '--host-policy',
        hostA.policyPath,
        '--host-bindings',
        hostA.bindingsPath,
        '--capabilities',
        'verify',
        '--json',
      ],
      { cwd: workCwd, env: cliEnv },
    );
    assert.equal(planRes.status, 0, `plan failed: ${planRes.stderr}`);
    assert.equal(existsSync(join(workCwd, '.owenloop', 'state.db')), false, 'operations plan must not create state.db');

    const planJson = JSON.parse(planRes.stdout) as Record<string, unknown>;
    assert.equal(planJson['project'], 'platform-api');
    assert.equal(planJson['operation'], 'release-ops');
    assert.equal(planJson['uploadId'], 'opu_1');
    assert.equal(planJson['previewId'], 'opp_1');
    assert.equal(planJson['snapshotDigest'], sample.lock.snapshotDigest);
    assert.equal('previewToken' in planJson, false, 'PortableOperationPlan must not include previewToken');

    // Token file must exist with strict 0600 permissions
    const tokenStat = statSync(tokenFile);
    assert.equal(tokenStat.mode & 0o777, 0o600);
    const savedToken = readFileSync(tokenFile, 'utf8').trim();
    assert.equal(savedToken, `${PREVIEW_SECRET_TOKEN}_1`);

    // Verify exact K03 staging routes and UTF-16 sorted PUT upload order
    assert.deepEqual(
      hub.state.requests.map((r) => `${r.method} ${r.path}`),
      [
        'GET /api/whoami',
        'POST /api/ops/projects/platform-api/operations/release-ops/uploads',
        'PUT /api/ops/projects/platform-api/operations/release-ops/uploads/opu_1/files',
        'PUT /api/ops/projects/platform-api/operations/release-ops/uploads/opu_1/files',
        'PUT /api/ops/projects/platform-api/operations/release-ops/uploads/opu_1/files',
        'POST /api/ops/projects/platform-api/operations/release-ops/uploads/opu_1/complete',
        'POST /api/ops/projects/platform-api/operations/release-ops/uploads/opu_1/preview',
      ],
    );
    assert.deepEqual(hub.state.uploads.get('opu_1')?.files, [
      'packages/Z-policy.yaml',
      'packages/a-ci.yaml',
      'packages/b-vcs.yaml',
    ]);
    assert.deepEqual(hub.state.requests[6]?.body, { ttlMs: 60000 });

    // Refuses overwriting an existing --preview-token-file
    const overwriteRes = await runCompiledCli(
      [
        'operations',
        'plan',
        sample.dir,
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--hub',
        hub.origin,
        '--preview-token-file',
        tokenFile,
        '--json',
      ],
      { cwd: workCwd, env: cliEnv },
    );
    assert.notEqual(overwriteRes.status, 0);
    assert.match(overwriteRes.stderr, /\[DENIED_LOCAL_PATH\]/);

    // Apply #1 via --preview-token-file + --approve (null -> rev_1)
    const apply1 = await runCompiledCli(
      [
        'operations',
        'apply',
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--preview-id',
        String(planJson['previewId']),
        '--preview-digest',
        String(planJson['previewDigest']),
        '--expected-previous-revision',
        'null',
        '--approve',
        '--preview-token-file',
        tokenFile,
        '--host-policy',
        hostA.policyPath,
        '--host-bindings',
        hostA.bindingsPath,
        '--capabilities',
        'build:standard',
        '--hub',
        hub.origin,
        '--json',
      ],
      { cwd: workCwd, env: cliEnv },
    );
    assert.equal(apply1.status, 0, `apply #1 failed: ${apply1.stderr}`);
    const apply1Json = JSON.parse(apply1.stdout) as Record<string, unknown>;
    assert.equal(apply1Json['activeRevision'], 'rev_1');
    assert.equal(apply1Json['approvalId'], 'opa_1');
    assert.equal(
      apply1Json['idempotencyKey'],
      deriveOperationIdempotencyKey({
        project: 'platform-api',
        operation: 'release-ops',
        previewId: 'opp_1',
        approvalId: 'opa_1',
        expectedPreviousRevision: null,
      }),
    );

    // Plan #2 on Host B + Apply #2 via --preview-token-stdin (rev_1 -> rev_2)
    const tokenFile2 = join(tempDir, 'preview2.token');
    const plan2 = await runCompiledCli(
      [
        'operations',
        'plan',
        sample.dir,
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--hub',
        hub.origin,
        '--preview-token-file',
        tokenFile2,
        '--host-policy',
        hostB.policyPath,
        '--host-bindings',
        hostB.bindingsPath,
        '--json',
      ],
      { cwd: workCwd, env: cliEnv },
    );
    assert.equal(plan2.status, 0, plan2.stderr);
    const plan2Json = JSON.parse(plan2.stdout) as Record<string, unknown>;
    const token2 = readFileSync(tokenFile2, 'utf8').trim();

    const apply2 = await runCompiledCli(
      [
        'operations',
        'apply',
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--preview-id',
        String(plan2Json['previewId']),
        '--preview-digest',
        String(plan2Json['previewDigest']),
        '--expected-previous-revision',
        'rev_1',
        '--approve',
        '--preview-token-stdin',
        '--hub',
        hub.origin,
        '--json',
      ],
      { cwd: workCwd, env: cliEnv, stdin: `${token2}\n` },
    );
    assert.equal(apply2.status, 0, `apply #2 stdin failed: ${apply2.stderr}`);
    const apply2Json = JSON.parse(apply2.stdout) as Record<string, unknown>;
    assert.equal(apply2Json['activeRevision'], 'rev_2');

    // Plan #3 + Apply #3 via OWENLOOP_PREVIEW_TOKEN env var (rev_2 -> rev_3)
    const tokenFile3 = join(tempDir, 'preview3.token');
    const plan3 = await runCompiledCli(
      [
        'operations',
        'plan',
        sample.dir,
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--hub',
        hub.origin,
        '--preview-token-file',
        tokenFile3,
        '--json',
      ],
      { cwd: workCwd, env: cliEnv },
    );
    assert.equal(plan3.status, 0, plan3.stderr);
    const plan3Json = JSON.parse(plan3.stdout) as Record<string, unknown>;
    const token3 = readFileSync(tokenFile3, 'utf8').trim();

    const apply3 = await runCompiledCli(
      [
        'operations',
        'apply',
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--preview-id',
        String(plan3Json['previewId']),
        '--preview-digest',
        String(plan3Json['previewDigest']),
        '--expected-previous-revision',
        'rev_2',
        '--approve',
        '--hub',
        hub.origin,
        '--json',
      ],
      {
        cwd: workCwd,
        env: { ...cliEnv, OWENLOOP_PREVIEW_TOKEN: token3 },
      },
    );
    assert.equal(apply3.status, 0, `apply #3 env failed: ${apply3.stderr}`);
    const apply3Json = JSON.parse(apply3.stdout) as Record<string, unknown>;
    assert.equal(apply3Json['activeRevision'], 'rev_3');

    // Conflicting previewToken sources fail closed
    const conflictRes = await runCompiledCli(
      [
        'operations',
        'apply',
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--preview-id',
        String(plan3Json['previewId']),
        '--preview-digest',
        String(plan3Json['previewDigest']),
        '--expected-previous-revision',
        'rev_3',
        '--approve',
        '--preview-token-file',
        tokenFile3,
        '--preview-token-stdin',
        '--hub',
        hub.origin,
      ],
      { cwd: workCwd, env: cliEnv, stdin: token3 },
    );
    assert.notEqual(conflictRes.status, 0);
    assert.match(conflictRes.stderr, /\[SCHEMA_MISMATCH\]/);

    // Rollback rev_3 -> rev_1
    const rollbackRes = await runCompiledCli(
      [
        'operations',
        'rollback',
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--target-revision',
        'rev_1',
        '--expected-current-revision',
        'rev_3',
        '--reason',
        'revert canary anomaly',
        '--hub',
        hub.origin,
        '--json',
      ],
      { cwd: workCwd, env: cliEnv },
    );
    assert.equal(rollbackRes.status, 0, `rollback failed: ${rollbackRes.stderr}`);
    const rollbackJson = JSON.parse(rollbackRes.stdout) as Record<string, unknown>;
    assert.equal(rollbackJson['activeRevision'], 'rev_1');
    assert.equal(rollbackJson['reason'], 'revert canary anomaly');
    assert.equal(existsSync(join(workCwd, '.owenloop', 'state.db')), false, 'operations commands must never create state.db');

    // Zero leakage scan across EVERY portable JSON, stdout, and stderr produced
    const forbiddenLeakStrings = [
      HUMAN_BEARER_TOKEN,
      AGENT_BEARER_TOKEN,
      PREVIEW_SECRET_TOKEN,
      savedToken,
      token2,
      token3,
      hostA.hostRoot,
      hostA.workRoot,
      realpathSync(hostA.workRoot),
      hostB.hostRoot,
      hostB.workRoot,
      realpathSync(hostB.workRoot),
    ];
    const allCapturedOutputs = [
      planRes.stdout,
      planRes.stderr,
      overwriteRes.stdout,
      overwriteRes.stderr,
      apply1.stdout,
      apply1.stderr,
      plan2.stdout,
      plan2.stderr,
      apply2.stdout,
      apply2.stderr,
      plan3.stdout,
      plan3.stderr,
      apply3.stdout,
      apply3.stderr,
      conflictRes.stdout,
      conflictRes.stderr,
      rollbackRes.stdout,
      rollbackRes.stderr,
    ].join('\n');
    for (const secret of forbiddenLeakStrings) {
      assert.equal(
        allCapturedOutputs.includes(secret),
        false,
        `portable CLI output/stderr leaked forbidden value (${secret.slice(0, 12)}...)`,
      );
    }
  } finally {
    await hub.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---- 4. Hub negative controls: REVOKED_AUTH, FORBIDDEN, STALE_REVISION, OAuth refresh, leakage

test('K03 Hub client & CLI negative controls: revoked auth, forbidden, stale revision, incompatible Host, leaked preview, OAuth refresh', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'owenloop-k04-neg-'));
  const hub = await startMockK03Hub();
  try {
    const sample = makeSampleK03Dir(tempDir);
    const bundle: K03OperationsBundle = loadK03OperationsBundle(sample.dir);
    const hostA = makeHostFixture(tempDir, 'hostA', { allowedCapabilities: ['verify'] });
    const homeDir = join(tempDir, 'home');
    const configDir = join(homeDir, '.owenloop');
    const io = {
      env: {
        HOME: homeDir,
        OWENLOOP_CONFIG_DIR: configDir,
        OWENLOOP_NO_KEYCHAIN: '1',
      },
    };

    // 1. Missing human credential slot (even when agent slot exists) -> REVOKED_AUTH with 0 network calls
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDir, 'credentials.json'),
      JSON.stringify({
        version: 2,
        hubs: {
          [hub.origin]: {
            'agent:default': { kind: 'agent', accessToken: AGENT_BEARER_TOKEN },
          },
        },
      }),
      { mode: 0o600 },
    );
    await assertK03Rejects(
      () =>
        planOperation({
          io,
          hubOrigin: hub.origin,
          project: 'platform-api',
          operation: 'release-ops',
          bundle,
        }),
      'REVOKED_AUTH',
    );
    assert.equal(hub.state.requests.length, 0, 'missing human credential must fail before any network call');

    // 2. Revoked token (401 on GET /api/whoami) fails closed BEFORE any mutating upload/activate/rollback
    writeHumanCredentials(configDir, hub.origin, {
      kind: 'oauth-pasted',
      accessToken: 'mcpat_revoked_token_99999999',
    });
    await assertK03Rejects(
      () =>
        planOperation({
          io,
          hubOrigin: hub.origin,
          project: 'platform-api',
          operation: 'release-ops',
          bundle,
        }),
      'REVOKED_AUTH',
    );
    assert.deepEqual(
      hub.state.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /api/whoami'],
      '401 on preflight must halt before POST /uploads',
    );

    // 3. FORBIDDEN (403 on GET /api/whoami) fails closed BEFORE mutation
    writeHumanCredentials(configDir, hub.origin, {
      kind: 'oauth-pasted',
      accessToken: HUMAN_BEARER_TOKEN,
    });
    hub.state.requests.length = 0;
    hub.state.whoamiStatus = 403;
    await assertK03Rejects(
      () =>
        rollbackOperation({
          io,
          hubOrigin: hub.origin,
          project: 'platform-api',
          operation: 'release-ops',
          targetRevision: 'rev_1',
          expectedCurrentRevision: 'rev_2',
        }),
      'FORBIDDEN',
    );
    assert.deepEqual(
      hub.state.requests.map((r) => `${r.method} ${r.path}`),
      ['GET /api/whoami'],
      '403 on preflight must halt before POST /rollback',
    );
    hub.state.whoamiStatus = 200;

    // 4. OAuth 401 refreshes once and retries cleanly
    hub.state.requests.length = 0;
    hub.state.refreshedToken = 'mcpat_refreshed_k04_token_555555';
    writeHumanCredentials(configDir, hub.origin, {
      kind: 'oauth',
      accessToken: 'mcpat_stale_oauth_token_111111',
      refreshToken: 'rt_k04_initial',
      expiresAt: Date.now() + 3_600_000,
      clientId: 'cli_k04',
    });
    const refreshedPlan = await planOperation({
      io,
      hubOrigin: hub.origin,
      project: 'platform-api',
      operation: 'release-ops',
      bundle,
    });
    assert.equal(refreshedPlan.plan.previewId, 'opp_1');
    assert.equal(hub.state.validToken, 'mcpat_refreshed_k04_token_555555');

    // 5. STALE_REVISION (409 on activate and rollback)
    const activated = await applyOperation({
      io,
      hubOrigin: hub.origin,
      project: 'platform-api',
      operation: 'release-ops',
      previewId: refreshedPlan.plan.previewId,
      previewToken: refreshedPlan.previewToken,
      previewDigest: refreshedPlan.plan.previewDigest,
      expectedPreviousRevision: null,
      approve: true,
    });
    assert.equal(activated.activeRevision, 'rev_1');

    await assertK03Rejects(
      () =>
        applyOperation({
          io,
          hubOrigin: hub.origin,
          project: 'platform-api',
          operation: 'release-ops',
          previewId: refreshedPlan.plan.previewId,
          previewToken: refreshedPlan.previewToken,
          previewDigest: refreshedPlan.plan.previewDigest,
          expectedPreviousRevision: 'rev_stale',
          approvalId: activated.approvalId,
        }),
      'STALE_REVISION',
    );

    await assertK03Rejects(
      () =>
        rollbackOperation({
          io,
          hubOrigin: hub.origin,
          project: 'platform-api',
          operation: 'release-ops',
          targetRevision: 'rev_0',
          expectedCurrentRevision: 'rev_wrong',
        }),
      'STALE_REVISION',
    );

    // 6. Hub response leaking previewToken into portable plan triggers PORTABLE_OUTPUT_VIOLATION
    hub.state.leakInPreview = true;
    await assertK03Rejects(
      () =>
        planOperation({
          io,
          hubOrigin: hub.origin,
          project: 'platform-api',
          operation: 'release-ops',
          bundle,
        }),
      'PORTABLE_OUTPUT_VIOLATION',
    );
    hub.state.leakInPreview = false;

    // 7. CLI incompatible Host fails closed BEFORE any Hub network call and leaks no local paths
    hub.state.requests.length = 0;
    const incompatRes = await runCompiledCli(
      [
        'operations',
        'plan',
        sample.dir,
        '--project',
        'platform-api',
        '--operation',
        'release-ops',
        '--hub',
        hub.origin,
        '--host-policy',
        hostA.policyPath,
        '--host-bindings',
        hostA.bindingsPath,
        '--json',
      ],
      {
        cwd: tempDir,
        env: { ...process.env, HOME: homeDir, OWENLOOP_CONFIG_DIR: configDir, OWENLOOP_NO_KEYCHAIN: '1' },
      },
    );
    assert.notEqual(incompatRes.status, 0);
    assert.match(incompatRes.stderr, /\[INCOMPATIBLE_HOST\]/);
    assert.equal(hub.state.requests.length, 0, 'incompatible Host must fail closed before Hub upload');
    assert.equal(incompatRes.stderr.includes(hostA.hostRoot), false, 'stderr must not leak Host path');
  } finally {
    await hub.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---- 5. Sync main() guard, offline validate/preview preservation, USAGE parity

test('CLI preserves sync offline validate/preview, guards sync main() for async ops, and keeps USAGE/COMMAND_OPTIONS aligned', async () => {
  // Sync main() rejects plan/apply/rollback cleanly
  for (const sub of ['plan', 'apply', 'rollback']) {
    let errLine = '';
    const code = main(['operations', sub], {
      cwd: REPO_ROOT,
      env: process.env,
      out: () => {},
      err: (line) => {
        errLine += line;
      },
    });
    assert.equal(code, 1);
    assert.match(errLine, new RegExp(`owenloop operations ${sub} requires the async entry point`));
  }

  // Offline validate and preview still run cleanly via compiled CLI
  const fixtureDir = join(REPO_ROOT, 'test', 'fixtures', 'operations', 'engineering-operations');
  const validateRes = await runCompiledCli(['operations', 'validate', fixtureDir, '--json'], {
    cwd: REPO_ROOT,
    env: process.env,
  });
  assert.equal(validateRes.status, 0, validateRes.stderr);
  const validateJson = JSON.parse(validateRes.stdout) as Record<string, unknown>;
  assert.equal(validateJson['valid'], true);
  assert.equal(validateJson['apiVersion'], 'operations/v1');

  const previewRes = await runCompiledCli(['operations', 'preview', fixtureDir, '--json'], {
    cwd: REPO_ROOT,
    env: process.env,
  });
  assert.equal(previewRes.status, 0, previewRes.stderr);
  const previewJson = JSON.parse(previewRes.stdout) as Record<string, unknown>;
  assert.equal(previewJson['apiVersion'], 'operations/v1');

  // USAGE advertises plan/apply/rollback and COMMAND_OPTIONS registers all required K04 flags
  assert.match(USAGE, /operations plan /);
  assert.match(USAGE, /operations apply /);
  assert.match(USAGE, /operations rollback /);
  const opsOpts = COMMAND_OPTIONS.get('operations');
  assert.ok(opsOpts);
  for (const opt of [
    'lock',
    'json',
    'hub',
    'project',
    'operation',
    'ttl-ms',
    'preview-token-file',
    'preview-token-stdin',
    'preview-id',
    'preview-digest',
    'approval-id',
    'approve',
    'expected-previous-revision',
    'target-revision',
    'expected-current-revision',
    'reason',
    'idempotency-key',
    'host-policy',
    'host-bindings',
    'capabilities',
  ]) {
    assert.equal(opsOpts.has(opt), true, `COMMAND_OPTIONS.operations must include --${opt}`);
  }
});
