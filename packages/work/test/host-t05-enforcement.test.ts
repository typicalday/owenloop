/**
 * Operations v2 T05 hermetic end-to-end Host enforcement proof suite.
 *
 * Isolates all config/policy/bindings/snapshot files inside `mkdtempSync` with
 * explicit `OWENLOOP_CONFIG_DIR`, `HOME`, and `OWENLOOP_HOST_POLICY_SNAPSHOT`
 * overrides against local `node:http` mock Hub/T02 servers — never reads or
 * mutates `~/.owenloop/host-policy.json`.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { OperationsK03Error } from '../../../src/operations-k03.ts';
import {
  bindingsDigestOf,
  loadHostAuthorityBundle,
  sanitizePortableHostText,
  type HostAuthorityBundle,
} from '../src/host/authority.ts';
import {
  enforceHostExecutionGuard,
  extractOpsExecutionContext,
  verifyWorkerOpsOrder,
} from '../src/host/enforcement.ts';
import { createHostLoop } from '../src/host/loop.ts';
import {
  defaultHostPolicyPath,
  hostEnvelopePolicy,
  HostPolicyError,
  loadHostPolicy,
} from '../src/host/policy.ts';
import {
  haltObservedHostShifts,
  reconcileDesiredShifts,
  sanitizeReconcilerErrorForHub,
  type LiveObservedChildShift,
  type ReconcilerDeps,
} from '../src/host/reconciler.ts';
import { defaultHostResourceBindingsPath } from '../src/host/resource-bindings.ts';
import {
  buildHostPolicySnapshot,
  clearHostPolicySnapshotCache,
  HOST_POLICY_SNAPSHOT_ENV,
  HOST_SHIFT_CONTROL_TOKEN_ENV,
  hostPolicySnapshotPath,
  readPersistedHostPolicySnapshot,
  removeHostPolicySnapshot,
  shiftBootInvariantsChanged,
  writeHostPolicySnapshot,
} from '../src/host/snapshot.ts';
import { deriveHostShiftId6, validateDesiredShift } from '../src/host/validator.ts';
import { createHubClient, type HubClient } from '../src/hub/client.ts';
import {
  HubError,
  type DesiredShift,
  type HostEnvelope,
  type OrderPacket,
  type WorkOrder,
} from '../src/hub/types.ts';
import { createShiftLoop } from '../src/shift/loop.ts';
import { validateHostSupervisedReconfigure } from '../src/shift/runtime.ts';
import { buildSpawnPlan } from '../src/shift/spawn.ts';
import type { ShiftStatus } from '../src/shift/protocol.ts';
import { createExecLoop } from '../src/exec/loop.ts';
import type { CommandResult, CommandRunner, RunningCommand } from '../src/exec/runner.ts';
import { createAgentRunLoop } from '../src/agent/loop.ts';
import type { HarnessAdapter } from '../src/harness/contract.ts';
import { createHoldMcp } from '../src/hold/mcp.ts';
import type { ToolCallContext, ToolRegistration, ToolResult } from '../src/mcp/server.ts';

const DIGEST_A = 'a'.repeat(64);
const TEST_BEARER = 'olp_test_super_secret_bearer_token_999';
const TEST_GHP = 'ghp_1234567890abcdef1234567890abcdef';
const TEST_SK = 'sk-proj-secret1234567890abcdef';

interface FenceState {
  fenceToken: number;
  resourceRev: number;
}

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  bodyText: string;
  bodyJson?: unknown;
}

interface MockHubControl {
  readonly server: Server;
  readonly origin: string;
  readonly captured: CapturedRequest[];
  readonly fences: Map<string, FenceState>;
  desiredRevision: number;
  desiredShifts: DesiredShift[];
  wakeCursor: number;
  wakeChanged: boolean;
  offline: boolean;
  failStatus?: number;
  overrideFenceResponse?: { status: number; body: unknown };
  externalWrites: number;
  submitCalls: number;
  putFileArtifactCalls: number;
  envelopePosts: number;
  reportStateBodies: unknown[];
  close(): Promise<void>;
}

function writeJson0600(filePath: string, doc: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

function makeHostFixture(rootDir: string, label: string, overrides?: {
  policy?: Record<string, unknown>;
  bindings?: Record<string, unknown> | null;
}) {
  const hostRoot = join(rootDir, label);
  const configDir = join(hostRoot, 'config');
  const stateDir = join(hostRoot, 'state');
  const workRoot = join(hostRoot, 'work');
  const repoDir = join(workRoot, 'repo-main');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  mkdirSync(repoDir, { recursive: true });

  const env: Record<string, string | undefined> = {
    HOME: hostRoot,
    OWENLOOP_CONFIG_DIR: configDir,
    [HOST_POLICY_SNAPSHOT_ENV]: undefined,
  };
  const policyPath = defaultHostPolicyPath(env);
  const bindingsPath = defaultHostResourceBindingsPath(env);

  const policyDoc: Record<string, unknown> = {
    remoteControl: true,
    defPolicy: 'enforce',
    artifactPolicy: 'enforce',
    allowCommandLane: true,
    permissionModeCeiling: 'auto-safe',
    allowedWorkdirRoots: [workRoot],
    allowedCrews: ['alpha', 'beta'],
    allowedScopes: ['ops-prod'],
    allowedCapabilities: ['build', 'ops'],
    maxConcurrentAgents: 4,
    dispatchCap: 4,
    defApprovalMode: 'pinned',
    pinnedDigests: { [DIGEST_A]: { steps: '*' } },
    allowHubAutoFetch: false,
    ...(overrides?.policy ?? {}),
  };
  writeJson0600(policyPath, policyDoc);

  if (overrides?.bindings !== null) {
    const bindingsDoc = overrides?.bindings ?? {
      version: 1,
      bindings: {
        'repo-main': {
          kind: 'local',
          resourceKind: 'git_repo',
          localPath: repoDir,
        },
        'gh-main': {
          kind: 'remote',
          resourceKind: 'github_repo',
          ref: 'github://typicalday/owenloop',
        },
      },
    };
    writeJson0600(bindingsPath, bindingsDoc);
  }

  return { hostRoot, configDir, stateDir, workRoot, repoDir, env, policyPath, bindingsPath };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks);
}

async function startMockHub(port = 0): Promise<MockHubControl> {
  const captured: CapturedRequest[] = [];
  const fences = new Map<string, FenceState>();
  const reportStateBodies: unknown[] = [];

  const state: Omit<MockHubControl, 'server' | 'origin' | 'close'> = {
    captured,
    fences,
    desiredRevision: 1,
    desiredShifts: [],
    wakeCursor: 1,
    wakeChanged: true,
    offline: false,
    externalWrites: 0,
    submitCalls: 0,
    putFileArtifactCalls: 0,
    envelopePosts: 0,
    reportStateBodies,
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';
    const rawBuf = await readBody(req);
    const bodyText = rawBuf.toString('utf8');
    let bodyJson: unknown;
    try {
      bodyJson = bodyText.length > 0 ? (JSON.parse(bodyText) as unknown) : undefined;
    } catch {
      bodyJson = undefined;
    }
    captured.push({
      method,
      url,
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      bodyText,
      bodyJson,
    });

    if (state.offline) {
      res.destroy();
      return;
    }
    if (state.failStatus !== undefined) {
      res.writeHead(state.failStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'injected_error', message: `injected ${state.failStatus}` }));
      return;
    }

    const sendJson = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (method === 'POST' && url === '/api/host/envelope') {
      state.envelopePosts += 1;
      sendJson(200, { ok: true, agentId: 'agt_mock_host' });
      return;
    }
    if (method === 'GET' && url.startsWith('/api/wake')) {
      sendJson(200, { text: 'ok', cursor: state.wakeCursor, changed: state.wakeChanged });
      return;
    }
    if (method === 'GET' && url === '/api/host/desired_shifts') {
      sendJson(200, {
        ok: true,
        agentId: 'agt_mock_host',
        revision: state.desiredRevision,
        shifts: state.desiredShifts,
      });
      return;
    }
    if (method === 'POST' && url === '/api/host/report_state') {
      reportStateBodies.push(bodyJson);
      sendJson(200, { ok: true });
      return;
    }

    const fenceCheckMatch = /^\/api\/ops\/projects\/([^/]+)\/resources\/([^/]+)\/write-fence-check$/.exec(url);
    if (method === 'POST' && fenceCheckMatch !== null) {
      if (state.overrideFenceResponse !== undefined) {
        sendJson(state.overrideFenceResponse.status, state.overrideFenceResponse.body);
        return;
      }
      const projectId = decodeURIComponent(fenceCheckMatch[1]!);
      const resourceId = decodeURIComponent(fenceCheckMatch[2]!);
      const key = `${projectId}:${resourceId}`;
      const current = fences.get(key);
      const body = (bodyJson ?? {}) as Record<string, unknown>;
      if (current === undefined) {
        sendJson(404, { error: 'resource_not_found', message: `unknown resource ${resourceId}` });
        return;
      }
      if (String(body['fenceToken']) !== String(current.fenceToken)) {
        sendJson(409, {
          ok: false,
          allowed: false,
          error: 'STALE_FENCE',
          code: 'STALE_FENCE',
          message: `stale fenceToken ${String(body['fenceToken'])} != ${current.fenceToken}`,
          reason: `stale fenceToken ${String(body['fenceToken'])} != ${current.fenceToken}`,
          currentFenceToken: current.fenceToken,
          currentResourceRev: current.resourceRev,
        });
        return;
      }
      if (String(body['resourceRev']) !== String(current.resourceRev)) {
        sendJson(409, {
          ok: false,
          allowed: false,
          error: 'STALE_REVISION',
          code: 'STALE_REVISION',
          message: `stale resourceRev ${String(body['resourceRev'])} != ${current.resourceRev}`,
          reason: `stale resourceRev ${String(body['resourceRev'])} != ${current.resourceRev}`,
          currentFenceToken: current.fenceToken,
          currentResourceRev: current.resourceRev,
        });
        return;
      }
      sendJson(200, {
        ok: true,
        allowed: true,
        currentFenceToken: current.fenceToken,
        currentResourceRev: current.resourceRev,
      });
      return;
    }

    const fenceGetMatch = /^\/api\/ops\/projects\/([^/]+)\/resources\/([^/]+)\/fence$/.exec(url);
    if (method === 'GET' && fenceGetMatch !== null) {
      const projectId = decodeURIComponent(fenceGetMatch[1]!);
      const resourceId = decodeURIComponent(fenceGetMatch[2]!);
      const key = `${projectId}:${resourceId}`;
      const current = fences.get(key);
      if (current === undefined) {
        sendJson(404, { error: 'resource_not_found', message: `unknown resource ${resourceId}` });
        return;
      }
      sendJson(200, {
        ok: true,
        resourceId,
        fenceToken: current.fenceToken,
        resourceRev: current.resourceRev,
      });
      return;
    }

    if (method === 'POST' && url === '/api/submit') {
      state.submitCalls += 1;
      state.externalWrites += 1;
      sendJson(200, { text: 'submitted', outcome: 'green', closed: true });
      return;
    }
    if (method === 'POST' && url.startsWith('/api/file-artifacts')) {
      state.putFileArtifactCalls += 1;
      state.externalWrites += 1;
      const hash = createHash('sha256').update(rawBuf).digest('hex');
      const contentType =
        typeof req.headers['content-type'] === 'string'
          ? req.headers['content-type']
          : 'application/octet-stream';
      const filename =
        typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : undefined;
      sendJson(200, {
        __file: `art_${state.putFileArtifactCalls}`,
        hash,
        size: rawBuf.byteLength,
        contentType,
        ...(filename !== undefined ? { filename } : {}),
        text: 'stored',
      });
      return;
    }
    if (method === 'POST' && url === '/api/heartbeat') {
      sendJson(200, { text: 'ok', alive: true, leaseTtlMs: 30_000 });
      return;
    }
    if (method === 'POST' && url === '/api/release') {
      sendJson(200, { text: 'released', released: true });
      return;
    }

    sendJson(404, { error: 'not_found', message: `unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolvePromise());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;

  return Object.assign(state, {
    server,
    origin,
    close: () =>
      new Promise<void>((resolvePromise, reject) => {
        server.close((err) => (err ? reject(err) : resolvePromise()));
      }),
  });
}

function makeFakeShiftStatus(
  shift: DesiredShift,
  overrides: Partial<ShiftStatus> = {},
): ShiftStatus {
  const cap = shift.dispatchCap ?? 4;
  return {
    name: shift.name,
    shift_id: `shf_${deriveHostShiftId6(shift.id)}`,
    origin: 'http://127.0.0.1:1',
    started_at: 1,
    attended_at: null,
    cap,
    free: cap,
    running: 0,
    max_concurrent_agents: shift.maxConcurrentAgents ?? 4,
    agent_ceiling: shift.maxConcurrentAgents ?? 4,
    exec_reserve: 0,
    serve_crews: [...shift.crews],
    ...(shift.scopes !== undefined ? { serve_scopes: [...shift.scopes] } : {}),
    in_flight: [],
    ...(shift.desiredState === 'draining' ? { draining: true as const } : {}),
    applied_revision: shift.revision,
    cycles_completed: 1,
    last_poll_at: 1,
    ...overrides,
  };
}

function makeToolCtx(): ToolCallContext {
  return {
    cancelled: false,
    onCancel: () => {},
    sendProgress: () => {},
  };
}

function makeCommandResult(tail: string, durationMs = 5): CommandResult {
  return {
    exitCode: 0,
    outputHash: `sha256:${createHash('sha256').update(tail, 'utf8').digest('hex')}`,
    stdoutBytes: Buffer.byteLength(tail, 'utf8'),
    stderrBytes: 0,
    outputTail: tail,
    startedAt: 1,
    finishedAt: 1 + durationMs,
    durationMs,
  };
}

function findTool(tools: readonly ToolRegistration[], name: string): ToolRegistration {
  const found = tools.find((t) => t.name === name);
  assert.ok(found !== undefined, `missing MCP tool '${name}'`);
  return found;
}

function assertZeroLeaks(text: string, forbiddenSubstrings: readonly string[], label: string): void {
  for (const secret of forbiddenSubstrings) {
    assert.equal(
      text.includes(secret),
      false,
      `${label} leaked forbidden substring '${secret}' in: ${text}`,
    );
  }
}

test('T05 FC-1 & FC-6: HostAuthorityBundle enforces 17-key ceiling, 0600/no-symlink bindings, digests, and path+token sanitization', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-t05-fc1-'));
  try {
    const fixture = makeHostFixture(dir, 'host-a');

    // 1. Valid 0600 policy + 0600 bindings -> present with 64-hex digest and fingerprint
    const bundle1 = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    assert.equal(bundle1.bindings.kind, 'present');
    const digest1 = bindingsDigestOf(bundle1);
    assert.match(digest1 ?? '', /^[0-9a-f]{64}$/);
    assert.match(bundle1.fingerprint, /^[0-9a-f]{64}$/);
    assertZeroLeaks(bundle1.fingerprint, [fixture.workRoot, fixture.repoDir], 'authority fingerprint');

    // 2. Absent bindings (ENOENT) -> kind: 'absent', digest null
    unlinkSync(fixture.bindingsPath);
    const bundleAbsent = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    assert.equal(bundleAbsent.bindings.kind, 'absent');
    assert.equal(bindingsDigestOf(bundleAbsent), null);
    assert.notEqual(bundleAbsent.fingerprint, bundle1.fingerprint);

    // 3. 0644 bindings -> kind: 'invalid', portableReason sanitized, bindingsDigestOf throws fail-closed
    writeFileSync(
      fixture.bindingsPath,
      JSON.stringify({ version: 1, bindings: {} }),
      { mode: 0o644 },
    );
    chmodSync(fixture.bindingsPath, 0o644);
    const bundleLoose = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    assert.equal(bundleLoose.bindings.kind, 'invalid');
    if (bundleLoose.bindings.kind === 'invalid') {
      assertZeroLeaks(bundleLoose.bindings.portableReason, [dir, fixture.bindingsPath], '0644 bindings reason');
    }
    assert.throws(() => bindingsDigestOf(bundleLoose), OperationsK03Error);

    // 4. Symlinked host-resource-bindings.json -> kind: 'invalid' fail-closed
    const realTarget = join(dir, 'real-bindings.json');
    writeJson0600(realTarget, { version: 1, bindings: {} });
    unlinkSync(fixture.bindingsPath);
    symlinkSync(realTarget, fixture.bindingsPath);
    const bundleSymlink = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    assert.equal(bundleSymlink.bindings.kind, 'invalid');
    if (bundleSymlink.bindings.kind === 'invalid') {
      assertZeroLeaks(bundleSymlink.bindings.portableReason, [dir, realTarget], 'symlink bindings reason');
    }

    // 5. Frozen 17-key HostPolicy refuses any extra 18th key (zero expansion of local authority)
    const expandedPolicyPath = join(fixture.configDir, 'expanded-policy.json');
    writeJson0600(expandedPolicyPath, {
      remoteControl: true,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      allowCommandLane: false,
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRoots: [fixture.workRoot],
      allowedCrews: ['alpha'],
      pinnedDigests: { [DIGEST_A]: { steps: '*' } },
      resourceBindings: { 'repo-main': fixture.repoDir },
    });
    assert.throws(() => loadHostPolicy(expandedPolicyPath, fixture.env), HostPolicyError);

    // 6. Unified path + token sanitizer strips all local paths and credential forms
    const dirty =
      `failed at ${fixture.repoDir}/secret.txt and ~/private/key and file:///Users/alice/a ` +
      `C:\\Users\\alice\\secret.json \\\\fileserver\\share\\doc ` +
      `Authorization: Bearer ${TEST_BEARER} ${TEST_GHP} ${TEST_SK} ` +
      `token=my_secret_value -----BEGIN OPENSSH PRIVATE KEY-----abc-----END OPENSSH PRIVATE KEY-----`;
    const clean = sanitizePortableHostText(dirty, 500);
    assertZeroLeaks(
      clean,
      [fixture.repoDir, '/Users/alice', '~/private', 'C:\\Users', '\\\\fileserver', TEST_BEARER, TEST_GHP, TEST_SK, 'my_secret_value', 'BEGIN OPENSSH'],
      'sanitizePortableHostText',
    );
    assert.match(clean, /<redacted-path>/);
    assert.match(clean, /<redacted-token>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05 FC-2: HubClient T02 write-fence-check/fence fail closed and reportHostState redacts paths and tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-t05-fc2-'));
  const hubServer = await startMockHub();
  try {
    const fixture = makeHostFixture(dir, 'host-a');
    const bundle = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    hubServer.fences.set('proj-1:repo-main', { fenceToken: 3, resourceRev: 7 });

    const client = createHubClient({
      origin: hubServer.origin,
      getToken: async () => TEST_BEARER,
    });

    // 1. Positive T02 GET fence and POST write-fence-check
    const fence = await client.getOpsResourceFence!('proj-1', 'repo-main');
    assert.equal(fence.fenceToken, 3);
    assert.equal(fence.resourceRev, 7);

    const checkOk = await client.checkOpsWriteFence!({
      projectId: 'proj-1',
      resourceId: 'repo-main',
      requestId: 'req-1',
      fenceToken: 3,
      resourceRev: 7,
      workflowId: 'wf-ops-1',
    });
    assert.equal(checkOk.allowed, true);
    const lastPost = hubServer.captured.find((r) => r.url.endsWith('/write-fence-check'));
    assert.ok(lastPost !== undefined);
    assert.equal(lastPost.method, 'POST');
    assert.equal(lastPost.url, '/api/ops/projects/proj-1/resources/repo-main/write-fence-check');
    assert.equal(lastPost.authorization, `Bearer ${TEST_BEARER}`);
    assert.deepEqual(lastPost.bodyJson, {
      requestId: 'req-1',
      fenceToken: 3,
      resourceRev: 7,
      workflowId: 'wf-ops-1',
    });

    // 2. Stale fenceToken -> HTTP 409 -> STALE_FENCE
    const staleFenceVerdict = await enforceHostExecutionGuard({
      bundle,
      hub: client,
      context: {
        projectId: 'proj-1',
        requestId: 'req-stale-token',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          capabilities: ['ops'],
          resources: [{ id: 'repo-main', kind: 'git_repo', locality: 'local' }],
        },
        writeFences: [{ resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken: 2, resourceRev: 7 }],
      },
    });
    assert.equal(staleFenceVerdict.ok, false);
    if (!staleFenceVerdict.ok) {
      assert.equal(staleFenceVerdict.code, 'STALE_FENCE');
    }

    // 3. Stale resourceRev -> HTTP 409 -> STALE_REVISION
    const staleRevVerdict = await enforceHostExecutionGuard({
      bundle,
      hub: client,
      context: {
        projectId: 'proj-1',
        requestId: 'req-stale-rev',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          resources: [{ id: 'repo-main', kind: 'git_repo', locality: 'local' }],
        },
        writeFences: [{ resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken: 3, resourceRev: 6 }],
      },
    });
    assert.equal(staleRevVerdict.ok, false);
    if (!staleRevVerdict.ok) {
      assert.equal(staleRevVerdict.code, 'STALE_REVISION');
    }

    // 4. Non-explicit allowed (HTTP 200 without boolean allowed) -> malformed_response -> fail closed
    hubServer.overrideFenceResponse = { status: 200, body: { ok: true, allowed: 'yes' } };
    await assert.rejects(
      () =>
        client.checkOpsWriteFence!({
          projectId: 'proj-1',
          resourceId: 'repo-main',
          requestId: 'req-malformed',
          fenceToken: 3,
          resourceRev: 7,
        }),
      (err: unknown) => err instanceof HubError && err.code === 'malformed_response',
    );
    const malformedVerdict = await enforceHostExecutionGuard({
      bundle,
      hub: client,
      context: {
        projectId: 'proj-1',
        requestId: 'req-malformed',
        requirements: { crews: ['alpha'], scopes: ['ops-prod'] },
        writeFences: [{ resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken: 3, resourceRev: 7 }],
      },
    });
    assert.equal(malformedVerdict.ok, false);
    if (!malformedVerdict.ok) {
      assert.equal(malformedVerdict.code, 'FENCE_UNREACHABLE');
    }

    // 5a. Explicit HTTP 200 with allowed: false -> fail closed with STALE_FENCE
    hubServer.overrideFenceResponse = {
      status: 200,
      body: {
        ok: true,
        allowed: false,
        code: 'STALE_FENCE',
        reason: `fence token expired at ${fixture.repoDir} Bearer ${TEST_BEARER}`,
      },
    };
    const explicitFalseVerdict = await enforceHostExecutionGuard({
      bundle,
      hub: client,
      context: {
        projectId: 'proj-1',
        requestId: 'req-200-false',
        requirements: { crews: ['alpha'], scopes: ['ops-prod'] },
        writeFences: [{ resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken: 3, resourceRev: 7 }],
      },
    });
    assert.equal(explicitFalseVerdict.ok, false);
    if (!explicitFalseVerdict.ok) {
      assert.equal(explicitFalseVerdict.code, 'STALE_FENCE');
      assertZeroLeaks(
        explicitFalseVerdict.portableReason,
        [dir, fixture.repoDir, TEST_BEARER],
        '200 allowed:false portableReason',
      );
    }

    // 5b. HTTP 500 -> FENCE_UNREACHABLE fail-closed
    hubServer.overrideFenceResponse = { status: 500, body: { error: 'internal', message: 'boom' } };
    const err500Verdict = await enforceHostExecutionGuard({
      bundle,
      hub: client,
      context: {
        projectId: 'proj-1',
        requestId: 'req-500',
        requirements: { crews: ['alpha'], scopes: ['ops-prod'] },
        writeFences: [{ resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken: 3, resourceRev: 7 }],
      },
    });
    assert.equal(err500Verdict.ok, false);
    if (!err500Verdict.ok) {
      assert.equal(err500Verdict.code, 'FENCE_UNREACHABLE');
    }
    hubServer.overrideFenceResponse = undefined;

    // 6. HubClient.reportHostState directly redacts raw unsanitized paths & tokens (without pre-wrapping)
    await client.reportHostState!({
      shifts: [
        {
          id: 'sh-raw-error',
          observedState: 'error',
          appliedRevision: 1,
          activeAgents: 0,
          inFlight: 0,
          error: `raw error at ${fixture.repoDir}/data with Bearer ${TEST_BEARER} ${TEST_GHP} ${TEST_SK}`,
          updatedAt: new Date().toISOString(),
        },
        {
          id: 'sh-raw-reason',
          observedState: 'policy_denied',
          appliedRevision: 1,
          activeAgents: 0,
          inFlight: 0,
          reason: `raw reason ~/secret ${fixture.workRoot}/leak token=raw_secret_val ${TEST_BEARER}`,
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    const serializedReport = JSON.stringify(hubServer.reportStateBodies);
    assertZeroLeaks(
      serializedReport,
      [dir, fixture.repoDir, fixture.workRoot, '~/secret', TEST_BEARER, TEST_GHP, TEST_SK, 'raw_secret_val'],
      'POST /api/host/report_state raw payload',
    );
    assert.match(serializedReport, /<redacted-path>/);
    assert.match(serializedReport, /<redacted-token>/);

    // Also verify sanitizeReconcilerErrorForHub strips both paths and tokens directly
    const sanitizedReconcilerErr = sanitizeReconcilerErrorForHub(
      new Error(`reconciler error at ${fixture.repoDir}/data Bearer ${TEST_BEARER} ${TEST_GHP}`),
    );
    assertZeroLeaks(
      sanitizedReconcilerErr,
      [dir, fixture.repoDir, TEST_BEARER, TEST_GHP],
      'sanitizeReconcilerErrorForHub',
    );
  } finally {
    await hubServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05 FC-3: offline start safe wait, reconnect envelope re-post, live shiftCrews vs ceiling/bindingsDigest restart, and authority revocation unlink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-t05-fc3-'));
  let liveHub: MockHubControl | undefined;
  try {
    const fixture = makeHostFixture(dir, 'host-sup');
    let activeAuthority: HostAuthorityBundle = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    const buildEnvelope = (bundle: HostAuthorityBundle): HostEnvelope => ({
      hostname: 'test-host',
      platform: process.platform,
      cliVersion: '0.5.86',
      policy: hostEnvelopePolicy(bundle.policy, ['claude']),
    });

    // Reserve an ephemeral port, then close it immediately so startup sees genuine ECONNREFUSED.
    const probeServer = createServer();
    await new Promise<void>((r) => probeServer.listen(0, '127.0.0.1', () => r()));
    const reservedPort = (probeServer.address() as AddressInfo).port;
    await new Promise<void>((r) => probeServer.close(() => r()));

    const offlineOrigin = `http://127.0.0.1:${reservedPort}`;
    const hubClient = createHubClient({
      origin: offlineOrigin,
      getToken: async () => TEST_BEARER,
    });

    const runningShifts = new Map<string, LiveObservedChildShift>();
    let spawnCount = 0;
    let reconfigureCount = 0;
    let endCount = 0;
    const supervisorErrs: string[] = [];

    const reconcilerDeps: ReconcilerDeps = {
      policy: activeAuthority.policy,
      getAuthority: () => activeAuthority,
      baseStateDir: fixture.stateDir,
      readSnapshot: (shiftId) => readPersistedHostPolicySnapshot(fixture.stateDir, shiftId),
      writeSnapshot: (snapshot) => writeHostPolicySnapshot(fixture.stateDir, snapshot),
      removeSnapshot: (shiftId) => removeHostPolicySnapshot(fixture.stateDir, shiftId),
      spawnShift: async (params) => {
        spawnCount += 1;
        const status = makeFakeShiftStatus(params.shift);
        const id6 = deriveHostShiftId6(params.shift.id);
        runningShifts.set(id6, {
          id6,
          stateDir: params.stateDir,
          socketPath: params.socketPath,
          status,
        });
        return status;
      },
      reconfigureShift: async (socketPath, params) => {
        reconfigureCount += 1;
        const found = [...runningShifts.values()].find((s) => s.socketPath === socketPath);
        assert.ok(found !== undefined);
        found.status = {
          ...found.status,
          serve_crews: [...params.crews],
          ...(params.scopes !== undefined ? { serve_scopes: [...params.scopes] } : {}),
          applied_revision: params.revision,
        };
        return found.status;
      },
      drainShift: async (socketPath, revision) => {
        const found = [...runningShifts.values()].find((s) => s.socketPath === socketPath);
        assert.ok(found !== undefined);
        found.status = { ...found.status, draining: true, applied_revision: revision ?? found.status.applied_revision };
        return found.status;
      },
      endShift: async (socketPath) => {
        endCount += 1;
        for (const [k, v] of runningShifts.entries()) {
          if (v.socketPath === socketPath) runningShifts.delete(k);
        }
      },
      err: (line) => supervisorErrs.push(line),
    };

    let fakeNow = 10_000;
    const loop = createHostLoop({
      hub: hubClient,
      envelope: buildEnvelope(activeAuthority),
      monotonicNow: () => fakeNow,
      reloadAuthority: () => {
        try {
          const next = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
          if (next.bindings.kind === 'invalid') {
            return { ok: false, reason: next.bindings.portableReason };
          }
          activeAuthority = next;
          return { ok: true, fingerprint: next.fingerprint, envelope: buildEnvelope(next) };
        } catch (error) {
          return {
            ok: false,
            reason: sanitizePortableHostText(error instanceof Error ? error.message : String(error)),
          };
        }
      },
      onAuthorityRevoked: async (observed) => {
        await haltObservedHostShifts(observed, reconcilerDeps);
      },
      discoverObserved: async () => [...runningShifts.values()],
      reconcile: (desired, observed) => reconcileDesiredShifts(desired, observed, reconcilerDeps),
      err: (line) => supervisorErrs.push(line),
    });

    // 1. Offline start -> fails closed locally, backs off safely with ZERO spawns
    await loop.iterate();
    assert.equal(spawnCount, 0, 'offline start must spawn zero shifts');
    assert.equal(runningShifts.size, 0);
    assert.ok(loop.getBackoffMs() > 0, 'offline start must enter safe backoff');

    // 2. Bring Hub online on the reserved port -> reconnect posts envelope and spawns shift
    liveHub = await startMockHub(reservedPort);
    const shift1: DesiredShift = {
      id: 'shift-ops-1',
      name: 'ops-primary',
      desiredState: 'running',
      crews: ['alpha'],
      scopes: ['ops-prod'],
      revision: 1,
      ops: {
        projectId: 'proj-1',
        requestId: 'req-shift-1',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          capabilities: ['ops'],
          resources: [{ id: 'repo-main', kind: 'git_repo', locality: 'local' }],
        },
      },
    };
    liveHub.desiredShifts = [shift1];
    fakeNow += 120_000;
    await loop.iterate();
    assert.equal(liveHub.envelopePosts, 1);
    assert.equal(spawnCount, 1);
    assert.equal(reconfigureCount, 0);
    assert.equal(endCount, 0);
    const snapPath = hostPolicySnapshotPath(fixture.stateDir, shift1.id);
    assert.equal(existsSync(snapPath), true);

    // 3. In-ceiling shiftCrews update stays LIVE reconfigure (no end/restart)
    liveHub.desiredRevision = 2;
    liveHub.wakeCursor = 2;
    liveHub.desiredShifts = [{ ...shift1, crews: ['alpha', 'beta'], revision: 2 }];
    fakeNow += 10_000;
    await loop.iterate();
    assert.equal(reconfigureCount, 1, 'in-ceiling shiftCrews change must live-reconfigure');
    assert.equal(endCount, 0, 'in-ceiling shiftCrews change must NOT restart shift');
    assert.equal(spawnCount, 1);

    // 4. Hub disconnect -> reconnect re-posts envelope even if authority unchanged
    liveHub.failStatus = 503;
    fakeNow += 10_000;
    await loop.iterate();
    assert.ok(loop.getBackoffMs() > 0);
    liveHub.failStatus = undefined;
    fakeNow += 120_000;
    await loop.iterate();
    assert.equal(liveHub.envelopePosts, 2, 'reconnect must re-post host envelope');

    // 5. Modify host-resource-bindings.json (bindingsDigest drift) -> re-posts envelope & restarts shift
    const repoDir2 = join(fixture.workRoot, 'repo-main-v2');
    mkdirSync(repoDir2, { recursive: true });
    writeJson0600(fixture.bindingsPath, {
      version: 1,
      bindings: {
        'repo-main': { kind: 'local', resourceKind: 'git_repo', localPath: repoDir2 },
        'gh-main': { kind: 'remote', resourceKind: 'github_repo', ref: 'github://typicalday/owenloop' },
      },
    });
    liveHub.wakeChanged = false;
    fakeNow += 10_000;
    await loop.iterate();
    assert.equal(liveHub.envelopePosts, 3, 'bindings drift must re-post host envelope');
    assert.equal(endCount, 1, 'bindingsDigest drift must end running shift');
    assert.equal(spawnCount, 2, 'bindingsDigest drift must respawn shift with new digest');

    // 6. Verify shiftBootInvariantsChanged detects bindingsDigest, allowedCapabilities, and allowedCrews ceiling drift
    const prevSnap = readPersistedHostPolicySnapshot(fixture.stateDir, shift1.id);
    assert.equal(prevSnap.kind, 'present');
    if (prevSnap.kind === 'present') {
      const sameCeilingCrewMove = buildHostPolicySnapshot({
        shiftId: shift1.id,
        revision: 3,
        policy: activeAuthority.policy,
        bindingsDigest: bindingsDigestOf(activeAuthority),
        shiftCrews: ['beta'],
        shiftScopes: ['ops-prod'],
      });
      assert.equal(shiftBootInvariantsChanged(prevSnap.snapshot, sameCeilingCrewMove), false);

      const capDrift = buildHostPolicySnapshot({
        shiftId: shift1.id,
        revision: 3,
        policy: { ...activeAuthority.policy, allowedCapabilities: ['ops'] },
        bindingsDigest: bindingsDigestOf(activeAuthority),
        shiftCrews: ['alpha', 'beta'],
        shiftScopes: ['ops-prod'],
      });
      assert.equal(shiftBootInvariantsChanged(prevSnap.snapshot, capDrift), true);

      const crewCeilingDrift = buildHostPolicySnapshot({
        shiftId: shift1.id,
        revision: 3,
        policy: { ...activeAuthority.policy, allowedCrews: ['alpha'] },
        bindingsDigest: bindingsDigestOf(activeAuthority),
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      });
      assert.equal(shiftBootInvariantsChanged(prevSnap.snapshot, crewCeilingDrift), true);
    }

    // 7. Narrow policy so desired shift violates crew ceiling -> policy_denied, shift ended, snapshot unlinked
    writeJson0600(fixture.policyPath, {
      remoteControl: true,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      allowCommandLane: true,
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRoots: [fixture.workRoot],
      allowedCrews: ['alpha'],
      allowedScopes: ['ops-prod'],
      allowedCapabilities: ['build', 'ops'],
      maxConcurrentAgents: 4,
      dispatchCap: 4,
      defApprovalMode: 'pinned',
      pinnedDigests: { [DIGEST_A]: { steps: '*' } },
      allowHubAutoFetch: false,
    });
    fakeNow += 10_000;
    await loop.iterate();
    assert.equal(endCount, 2, 'narrowed allowedCrews must stop shift serving removed crew beta');
    assert.equal(runningShifts.size, 0);
    assert.equal(existsSync(snapPath), false, 'policy_denied must unlink h-policy/<id6>.json');

    // Re-admit with alpha-only shift so we can prove authority revocation halts live shift & unlinks snapshot
    liveHub.desiredRevision = 3;
    liveHub.wakeCursor = 3;
    liveHub.wakeChanged = true;
    liveHub.desiredShifts = [{ ...shift1, crews: ['alpha'], revision: 3 }];
    fakeNow += 10_000;
    await loop.iterate();
    assert.equal(runningShifts.size, 1);
    assert.equal(existsSync(snapPath), true);

    // 8. Revoke local authority (`remoteControl: false`) -> halts running shifts and unlinks snapshot immediately
    writeJson0600(fixture.policyPath, {
      remoteControl: false,
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      allowCommandLane: true,
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRoots: [fixture.workRoot],
      allowedCrews: ['alpha'],
      allowedScopes: ['ops-prod'],
      pinnedDigests: { [DIGEST_A]: { steps: '*' } },
    });
    const envelopesBeforeRevoke = liveHub.envelopePosts;
    fakeNow += 10_000;
    await loop.iterate();
    assert.equal(runningShifts.size, 0, 'authority revocation must end every running shift');
    assert.equal(existsSync(snapPath), false, 'authority revocation must unlink h-policy/<id6>.json');
    assert.equal(liveHub.envelopePosts, envelopesBeforeRevoke, 'revoked host must not post envelope');

    // Verify ZERO local path or token leaks across all captured mock-Hub envelopes and report_state payloads
    const allHubTraffic = JSON.stringify(liveHub.captured.map((c) => ({ url: c.url, body: c.bodyJson })));
    assertZeroLeaks(allHubTraffic, [dir, fixture.workRoot, fixture.repoDir, repoDir2, TEST_BEARER], 'Hub traffic');
    assertZeroLeaks(supervisorErrs.join('\n'), [dir, fixture.workRoot, TEST_BEARER], 'supervisor stderr');
  } finally {
    if (liveHub !== undefined) await liveHub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05 FC-4: shift onReconfigure refuses boot-invariant drift while keeping in-ceiling shiftCrews, shift loop preflights ops pre-spawn, and spawn stays within admitted env keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-t05-fc4-'));
  try {
    const fixture = makeHostFixture(dir, 'host-shift');
    const bundle = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    const digest = bindingsDigestOf(bundle);
    assert.ok(digest !== null);

    const bootSnap = buildHostPolicySnapshot({
      shiftId: 'shift-1',
      revision: 1,
      policy: bundle.policy,
      bindingsDigest: digest,
      shiftCrews: ['alpha', 'beta'],
      shiftScopes: ['ops-prod'],
    });
    const ctx = {
      bootBindingsDigest: bootSnap.bindingsDigest ?? null,
      bootAllowedCapabilities: bootSnap.policy.allowedCapabilities,
      bootAllowCommandLane: bootSnap.policy.allowCommandLane,
      bootAllowedScopes: bootSnap.policy.allowedScopes,
      bootShiftScopes: bootSnap.policy.shiftScopes,
    };

    // 1. In-ceiling shiftCrews reconfigure passes
    assert.doesNotThrow(() =>
      validateHostSupervisedReconfigure(
        { crews: ['beta'], scopes: ['ops-prod'] },
        bootSnap,
        ['ops-prod'],
        ctx,
      ),
    );

    // 2. bindingsDigest drift refused on reconfigure
    const driftedDigestSnap = { ...bootSnap, bindingsDigest: 'b'.repeat(64) };
    assert.throws(
      () => validateHostSupervisedReconfigure({ crews: ['alpha'] }, driftedDigestSnap, ['ops-prod'], ctx),
      /bindingsDigest changed/,
    );

    // 3. allowedCapabilities drift refused on reconfigure
    const driftedCapsSnap = {
      ...bootSnap,
      policy: { ...bootSnap.policy, allowedCapabilities: ['ops'] },
    };
    assert.throws(
      () => validateHostSupervisedReconfigure({ crews: ['alpha'] }, driftedCapsSnap, ['ops-prod'], ctx),
      /allowedCapabilities changed/,
    );

    // 4. allowCommandLane drift refused on reconfigure
    const driftedLaneSnap = {
      ...bootSnap,
      policy: { ...bootSnap.policy, allowCommandLane: false },
    };
    assert.throws(
      () => validateHostSupervisedReconfigure({ crews: ['alpha'] }, driftedLaneSnap, ['ops-prod'], ctx),
      /allowCommandLane changed/,
    );

    // 5. shift/loop.ts pre-spawn ops preflight blocks ineligible ops WorkOrder before spawner()
    const snapPath = writeHostPolicySnapshot(fixture.stateDir, bootSnap);
    const workerEnv: Record<string, string | undefined> = {
      ...fixture.env,
      [HOST_POLICY_SNAPSHOT_ENV]: snapPath,
    };
    const spawned: string[] = [];
    const released: Array<{ run: string; reason?: string }> = [];

    const badOpsOrder: WorkOrder = {
      workflow: 'wf-ops',
      run: 'run-bad-ops',
      step: 'apply',
      defDigest: DIGEST_A,
      worker: 'agent',
      crews: ['alpha'],
      capabilities: ['ops'],
      consumes: {},
      expected_outputs: [{ path: 'result' }],
      feedback: [],
      advisory: {},
      submit_hint: 'submit result',
      ops: {
        projectId: 'proj-1',
        requestId: 'req-bad',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          resources: [{ id: 'repo-main', kind: 'workbook', locality: 'local' }], // mismatched resourceKind!
        },
      },
    };

    const fakeHub = {
      wake: async () => ({ text: 'ok', cursor: 1, changed: true }),
      presencePing: async () => ({ text: 'ok', ok: true as const, name: 'ops', lastSeen: 1 }),
      whatsNext: async (req: { workflow?: string }) =>
        req.workflow === undefined
          ? {
              text: 'ok',
              instances: [{ workflow: 'wf-ops', def: 'ops', done: false, eligible: 1, blocked: 0, owedSeededInputs: [] }],
            }
          : { text: 'ok', workflow: 'wf-ops', def: 'ops', orders: [badOpsOrder] },
      release: async (req: { run: string; reason?: string }) => {
        released.push({ run: req.run, reason: req.reason });
        return { text: 'ok', released: true };
      },
    } as unknown as HubClient;

    const shiftStateDir = join(fixture.stateDir, 'shift-test');
    const shiftCacheDir = join(fixture.stateDir, 'cache-test');
    mkdirSync(shiftStateDir, { recursive: true });
    mkdirSync(shiftCacheDir, { recursive: true });

    const shiftLoop = createShiftLoop({
      hub: fakeHub,
      spawner: (spec) => {
        spawned.push(spec.run);
        return { pid: 12345, run: spec.run, workflow: spec.workflow };
      },
      preflightOpsOrder: async (order) => {
        const res = await verifyWorkerOpsOrder({ order, env: workerEnv, requireFenceCheck: false });
        return res.ok ? { ok: true } : { ok: false, reason: res.reason };
      },
      stateDir: shiftStateDir,
      cacheDir: shiftCacheDir,
      cap: 4,
      serveCrews: ['alpha'],
      serveScopes: ['ops-prod'],
      name: 'ops-shift',
      pollIntervalMs: 10,
      presenceIntervalMs: 60_000,
      once: true,
      sleep: async () => {},
      now: () => Date.now(),
      out: () => {},
      err: () => {},
    });

    await shiftLoop.run();
    assert.equal(spawned.length, 0, 'ineligible ops order must never spawn a worker');
    assert.equal(released.length, 1, 'ineligible ops order must release claim back to Hub');
    assert.equal(released[0]!.run, 'run-bad-ops');
    assertZeroLeaks(released[0]!.reason ?? '', [dir, fixture.workRoot, fixture.repoDir], 'shift release reason');

    // 6. buildSpawnPlan keeps OWENLOOP_HOST_POLICY_SNAPSHOT and drops HOST_SHIFT_CONTROL_TOKEN
    const prevToken = process.env[HOST_SHIFT_CONTROL_TOKEN_ENV];
    const prevConfig = process.env['OWENLOOP_CONFIG_DIR'];
    process.env[HOST_SHIFT_CONTROL_TOKEN_ENV] = 'secret-shift-control-token';
    process.env['OWENLOOP_CONFIG_DIR'] = fixture.configDir;
    try {
      const plan = buildSpawnPlan(
        { workflow: 'wf-ops', run: 'run-1', kind: 'agent-run' },
        'http://127.0.0.1:9999',
        'default',
        '/fake/bin/owenloop.mjs',
        process.execPath,
        'shf_1',
        undefined,
        [fixture.workRoot],
        snapPath,
      );
      assert.equal(plan.options.env[HOST_POLICY_SNAPSHOT_ENV], snapPath);
      assert.equal(plan.options.env['OWENLOOP_CONFIG_DIR'], fixture.configDir);
      assert.equal(plan.options.env[HOST_SHIFT_CONTROL_TOKEN_ENV], undefined);
    } finally {
      if (prevToken === undefined) delete process.env[HOST_SHIFT_CONTROL_TOKEN_ENV];
      else process.env[HOST_SHIFT_CONTROL_TOKEN_ENV] = prevToken;
      if (prevConfig === undefined) delete process.env['OWENLOOP_CONFIG_DIR'];
      else process.env['OWENLOOP_CONFIG_DIR'] = prevConfig;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05 FC-5: post-reservation disconnect, 2nd eligible Host recovery, and stale worker refusal across exec, agent-run, and hold MCP yield exactly 1 external write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-t05-fc5-'));
  const hubServer = await startMockHub();
  try {
    clearHostPolicySnapshotCache();
    // Provision two independent eligible Hosts (Host A and Host B) with distinct local paths
    const hostA = makeHostFixture(dir, 'host-a');
    const hostB = makeHostFixture(dir, 'host-b');

    const bundleA = loadHostAuthorityBundle(hostA.policyPath, hostA.env);
    const bundleB = loadHostAuthorityBundle(hostB.policyPath, hostB.env);

    const snapPathA = writeHostPolicySnapshot(
      hostA.stateDir,
      buildHostPolicySnapshot({
        shiftId: 'shift-a',
        revision: 1,
        policy: bundleA.policy,
        bindingsDigest: bindingsDigestOf(bundleA),
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      }),
    );
    const snapPathB = writeHostPolicySnapshot(
      hostB.stateDir,
      buildHostPolicySnapshot({
        shiftId: 'shift-b',
        revision: 1,
        policy: bundleB.policy,
        bindingsDigest: bindingsDigestOf(bundleB),
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      }),
    );

    const envA: Record<string, string | undefined> = { ...hostA.env, [HOST_POLICY_SNAPSHOT_ENV]: snapPathA };
    const envB: Record<string, string | undefined> = { ...hostB.env, [HOST_POLICY_SNAPSHOT_ENV]: snapPathB };

    // Initialize Hub T02 resource fences at (fenceToken=1, resourceRev=1) for Host A
    hubServer.fences.set('proj-1:repo-main', { fenceToken: 1, resourceRev: 1 });
    hubServer.fences.set('proj-1:gh-main', { fenceToken: 1, resourceRev: 1 });

    const makeOpsOrder = (
      runId: string,
      requestId: string,
      fenceToken: number,
      resourceRev: number,
      workdir: string,
      worker: 'command' | 'agent' = 'command',
    ): OrderPacket => ({
      workflow: 'wf-ops',
      run: runId,
      step: 'deploy',
      key: '',
      defDigest: DIGEST_A,
      worker,
      workdir,
      crews: ['alpha'],
      capabilities: ['ops'],
      inputs: [],
      outputs: ['receipt'],
      consumes: {},
      owes: [{ path: 'receipt', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
      ops: {
        projectId: 'proj-1',
        workflowId: 'wf-ops',
        requestId,
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          capabilities: ['ops'],
          requireCommandLane: worker === 'command',
          resources: [
            { id: 'repo-main', kind: 'git_repo', locality: 'local' },
            { id: 'gh-main', kind: 'github_repo', locality: 'remote' },
          ],
        },
        writeFences: [
          { resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken, resourceRev },
          { resourceId: 'gh-main', resourceKind: 'github_repo', fenceToken, resourceRev },
        ],
      },
    });

    const realHttpHub = createHubClient({
      origin: hubServer.origin,
      getToken: async () => TEST_BEARER,
    });

    const wrapHubWithOrder = (packet: OrderPacket): HubClient => ({
      ...realHttpHub,
      getOrder: async () => ({
        text: 'ok',
        workflow: packet.workflow,
        run: packet.run,
        order: packet,
        lease: { claimed: true },
      }),
    });

    // --- 1. Host A exec worker reserves and passes pre-handoff, then pauses/disconnects mid-run ---
    const orderHostA = makeOpsOrder('run-a', 'req-a', 1, 1, hostA.repoDir, 'command');
    let releaseHostACommand!: (res: CommandResult) => void;
    let hostACommandStarted!: () => void;
    const hostAStartedPromise = new Promise<void>((r) => { hostACommandStarted = r; });
    const hostACommandDone = new Promise<CommandResult>((r) => { releaseHostACommand = r; });

    const runnerA: CommandRunner = {
      start: (): RunningCommand => {
        hostACommandStarted();
        return {
          done: hostACommandDone,
          kill: async () => {},
        };
      },
    };
    const hostAErrs: string[] = [];
    const execLoopA = createExecLoop({
      hub: wrapHubWithOrder(orderHostA),
      runner: runnerA,
      workflow: 'wf-ops',
      run: 'run-a',
      env: envA,
      holder: { kind: 'exec', id: 'host-a:1' },
      instructions: {
        resolveCommand: async () => ({ ok: true, command: 'echo ok' }),
        resolveStep: async () => ({ ok: false, kind: 'unknown-digest', reason: 'unused' }),
      },
      cwd: hostA.repoDir,
      allowedWorkdirRoots: [hostA.workRoot],
      hostExecutionGuard: async (order) => {
        const res = await verifyWorkerOpsOrder({ order, env: envA, hub: realHttpHub });
        return res.ok ? { ok: true } : { ok: false, code: res.code, reason: res.reason };
      },
      sleep: async () => {},
      now: () => Date.now(),
      out: () => {},
      err: (line) => hostAErrs.push(line),
    });

    const hostARunPromise = execLoopA.run();
    await hostAStartedPromise;
    assert.equal(hubServer.externalWrites, 0, 'no external write yet while Host A is paused');

    // --- 2. Lease expires during Host A disconnect; Hub advances fences to (2, 2) for Host B ---
    hubServer.fences.set('proj-1:repo-main', { fenceToken: 2, resourceRev: 2 });
    hubServer.fences.set('proj-1:gh-main', { fenceToken: 2, resourceRev: 2 });

    const orderHostB = makeOpsOrder('run-b', 'req-b', 2, 2, hostB.repoDir, 'command');
    const runnerB: CommandRunner = {
      start: (): RunningCommand => ({
        done: Promise.resolve(makeCommandResult('{"ok":true}', 5)),
        kill: async () => {},
      }),
    };
    const execLoopB = createExecLoop({
      hub: wrapHubWithOrder(orderHostB),
      runner: runnerB,
      workflow: 'wf-ops',
      run: 'run-b',
      env: envB,
      holder: { kind: 'exec', id: 'host-b:1' },
      instructions: {
        resolveCommand: async () => ({ ok: true, command: 'echo ok' }),
        resolveStep: async () => ({ ok: false, kind: 'unknown-digest', reason: 'unused' }),
      },
      cwd: hostB.repoDir,
      allowedWorkdirRoots: [hostB.workRoot],
      hostExecutionGuard: async (order) => {
        const res = await verifyWorkerOpsOrder({ order, env: envB, hub: realHttpHub });
        return res.ok ? { ok: true } : { ok: false, code: res.code, reason: res.reason };
      },
      sleep: async () => {},
      now: () => Date.now(),
      out: () => {},
      err: () => {},
    });

    const outcomeB = await execLoopB.run();
    assert.equal(outcomeB, 'submitted', 'second eligible Host B must recover and commit cleanly');
    assert.equal(hubServer.externalWrites, 1, 'Host B commit produces exactly 1 external write');

    // --- 3. Stale Host A worker returns and attempts pre-submit -> REFUSED, zero duplicate writes ---
    releaseHostACommand(makeCommandResult('{"stale":true}', 50));
    const outcomeA = await hostARunPromise;
    assert.equal(outcomeA, 'submit-rejected', 'stale Host A exec worker must be refused at pre-submit');
    assert.equal(hubServer.externalWrites, 1, 'stale Host A return must produce ZERO duplicate writes');
    assert.equal(hubServer.submitCalls, 1);
    assertZeroLeaks(hostAErrs.join('\n'), [dir, hostA.workRoot, hostA.repoDir, TEST_BEARER], 'exec refusal stderr');

    // --- 3b. Direct exec pre-handoff refusal on stale fence (policy-denied, zero command starts) ---
    let preHandoffCommandStarts = 0;
    const preHandoffErrs: string[] = [];
    const stalePreHandoffOrder = makeOpsOrder('run-exec-prehandoff', 'req-exec-pre', 1, 1, hostA.repoDir, 'command');
    const execPreHandoffLoop = createExecLoop({
      hub: wrapHubWithOrder(stalePreHandoffOrder),
      runner: {
        start: (): RunningCommand => {
          preHandoffCommandStarts += 1;
          return {
            done: Promise.resolve(makeCommandResult('should-not-run', 1)),
            kill: async () => {},
          };
        },
      },
      workflow: 'wf-ops',
      run: 'run-exec-prehandoff',
      env: envA,
      holder: { kind: 'exec', id: 'host-a:prehandoff' },
      instructions: {
        resolveCommand: async () => ({ ok: true, command: 'echo should-not-run' }),
        resolveStep: async () => ({ ok: false, kind: 'unknown-digest', reason: 'unused' }),
      },
      cwd: hostA.repoDir,
      allowedWorkdirRoots: [hostA.workRoot],
      hostExecutionGuard: async (order) => {
        const res = await verifyWorkerOpsOrder({
          order,
          env: envA,
          hub: realHttpHub,
          expectedBindingsDigest: bindingsDigestOf(bundleA),
        });
        return res.ok ? { ok: true } : { ok: false, code: res.code, reason: res.reason };
      },
      sleep: async () => {},
      now: () => Date.now(),
      out: () => {},
      err: (line) => preHandoffErrs.push(line),
    });
    const preHandoffOutcome = await execPreHandoffLoop.run();
    assert.equal(preHandoffOutcome, 'policy-denied', 'stale exec pre-handoff must return policy-denied');
    assert.equal(preHandoffCommandStarts, 0, 'stale exec pre-handoff must never start command');
    assert.match(preHandoffErrs.join('\n'), /host execution guard refused.*pre-handoff.*STALE_FENCE/);
    assertZeroLeaks(preHandoffErrs.join('\n'), [dir, hostA.workRoot, hostA.repoDir, TEST_BEARER], 'exec pre-handoff stderr');
    assert.equal(hubServer.externalWrites, 1);

    // --- 4. Stale Host A agent-run pre-handoff guard refuses before starting harness ---
    let agentAdapterStarts = 0;
    const fakeAdapter: HarnessAdapter = {
      id: 'fake',
      resumeTier: 'replay',
      effectivePermissionMode: () => 'auto-safe',
      preflight: () => [],
      start: async () => {
        agentAdapterStarts += 1;
        return { harness: 'fake', token: 'tok', stop: async () => {} };
      },
      deliver: async () => {
        agentAdapterStarts += 1;
      },
      stop: async () => {},
    };
    const staleAgentOrder = makeOpsOrder('run-agent-stale', 'req-agent-stale', 1, 1, hostA.repoDir, 'agent');
    const agentErrs: string[] = [];
    let observedAgentGuardSignal: AbortSignal | undefined;
    const agentLoop = createAgentRunLoop({
      hub: wrapHubWithOrder(staleAgentOrder),
      workflow: 'wf-ops',
      run: 'run-agent-stale',
      holder: { kind: 'exec', id: 'host-a:agent' },
      origin: hubServer.origin,
      account: 'default',
      cwd: hostA.repoDir,
      allowedWorkdirRoots: [hostA.workRoot],
      hostPolicySnapshot: buildHostPolicySnapshot({
        shiftId: 'shift-a',
        revision: 1,
        policy: bundleA.policy,
        bindingsDigest: bindingsDigestOf(bundleA),
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      }),
      hostExecutionGuard: async (order, _stage, signal) => {
        observedAgentGuardSignal = signal;
        const res = await verifyWorkerOpsOrder({
          order,
          env: envA,
          hub: realHttpHub,
          expectedBindingsDigest: bindingsDigestOf(bundleA),
          ...(signal !== undefined ? { signal } : {}),
        });
        return res.ok ? { ok: true } : { ok: false, code: res.code, reason: res.reason };
      },
      loadStep: async () => ({
        step: 'deploy',
        brief: 'deploy',
        harness: 'fake',
        permissions: { extensions: {} },
      }),
      resolveCrewRosters: () => ({
        ok: true,
        rosters: [
          {
            ops: {
              candidates: [{ harness: 'fake', model: 'm1', effort: 'low' }],
              source: 'test',
            },
          },
        ],
      }),
      resolveAdapter: () => ({ id: 'fake', adapter: fakeAdapter, registered: ['fake'] }),
      harnessAvailable: () => true,
      appendSession: () => {},
      nextAttempt: () => 1,
      dirExists: () => true,
      sleep: async () => {},
      now: () => Date.now(),
      out: () => {},
      err: (line) => agentErrs.push(line),
    });
    const agentOutcome = await agentLoop.run();
    assert.equal(agentOutcome, 'incompatible-harness-policy');
    assert.equal(agentAdapterStarts, 0, 'stale agent-run must never launch harness');
    assert.ok(observedAgentGuardSignal instanceof AbortSignal, 'agent pre-handoff guard must receive AbortSignal');
    assert.match(agentErrs.join('\n'), /host execution guard refused/);
    assert.match(agentErrs.join('\n'), /STALE_FENCE/);
    assertZeroLeaks(agentErrs.join('\n'), [dir, hostA.workRoot, TEST_BEARER], 'agent refusal stderr');

    // --- 4b. agent-run pre-handoff abort race: stop() during guard await aborts signal and skips adapter.start ---
    let abortRaceSignal: AbortSignal | undefined;
    let releaseBlockedGuard!: () => void;
    let enteredBlockedGuard!: () => void;
    const enteredBlockedGuardPromise = new Promise<void>((r) => { enteredBlockedGuard = r; });
    const blockedGuardDone = new Promise<void>((r) => { releaseBlockedGuard = r; });
    const abortRaceOrder = makeOpsOrder('run-agent-abort', 'req-agent-abort', 2, 2, hostB.repoDir, 'agent');
    const abortRaceLoop = createAgentRunLoop({
      hub: wrapHubWithOrder(abortRaceOrder),
      workflow: 'wf-ops',
      run: 'run-agent-abort',
      holder: { kind: 'exec', id: 'host-b:abort' },
      origin: hubServer.origin,
      account: 'default',
      cwd: hostB.repoDir,
      allowedWorkdirRoots: [hostB.workRoot],
      hostPolicySnapshot: buildHostPolicySnapshot({
        shiftId: 'shift-b',
        revision: 1,
        policy: bundleB.policy,
        bindingsDigest: bindingsDigestOf(bundleB),
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      }),
      hostExecutionGuard: async (_order, _stage, signal) => {
        abortRaceSignal = signal;
        enteredBlockedGuard();
        await blockedGuardDone;
        return { ok: true };
      },
      loadStep: async () => ({
        step: 'deploy',
        brief: 'deploy',
        harness: 'fake',
        permissions: { extensions: {} },
      }),
      resolveCrewRosters: () => ({
        ok: true,
        rosters: [
          {
            ops: {
              candidates: [{ harness: 'fake', model: 'm1', effort: 'low' }],
              source: 'test',
            },
          },
        ],
      }),
      resolveAdapter: () => ({ id: 'fake', adapter: fakeAdapter, registered: ['fake'] }),
      harnessAvailable: () => true,
      appendSession: () => {},
      nextAttempt: () => 1,
      dirExists: () => true,
      sleep: async () => {},
      now: () => Date.now(),
      out: () => {},
      err: () => {},
    });
    const abortRaceRun = abortRaceLoop.run();
    await enteredBlockedGuardPromise;
    assert.ok(abortRaceSignal instanceof AbortSignal);
    assert.equal(abortRaceSignal.aborted, false);
    abortRaceLoop.stop('signal');
    assert.equal(abortRaceSignal.aborted, true, 'stop() must abort pre-handoff guard signal');
    releaseBlockedGuard();
    const abortRaceOutcome = await abortRaceRun;
    assert.equal(abortRaceOutcome, 'killed');
    assert.equal(agentAdapterStarts, 0, 'aborted agent-run must never launch harness after guard returns');

    // --- 5. hold --mcp submit AND put_file_artifact through real modelOrderVerifier + hostExecutionGuard ---
    const artifactFile = join(hostA.repoDir, 'output.txt');
    writeFileSync(artifactFile, 'hello-artifact', 'utf8');
    writeFileSync(join(hostB.repoDir, 'output.txt'), 'hello-b', 'utf8');
    const holdErrs: string[] = [];
    const parseToolJson = (res: ToolResult): Record<string, unknown> =>
      JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    const countFenceChecks = (): number =>
      hubServer.captured.filter((r) => r.method === 'POST' && r.url.endsWith('/write-fence-check')).length;

    const runHoldTools = async (
      packet: OrderPacket,
      env: Record<string, string | undefined>,
      workdir: string,
      expectedBindingsDigest: string | null,
      order: 'submit-then-put' | 'put-then-submit' = 'submit-then-put',
    ) => {
      const guardStages: string[] = [];
      const mount = createHoldMcp({
        hub: wrapHubWithOrder(packet),
        workflow: packet.workflow,
        run: packet.run,
        workdir,
        env,
        modelOrderVerifier: async () => ({ ok: true }),
        hostExecutionGuard: async (ord, stage, signal) => {
          guardStages.push(stage);
          const res = await verifyWorkerOpsOrder({
            order: ord,
            env,
            hub: realHttpHub,
            expectedBindingsDigest,
            ...(signal !== undefined ? { signal } : {}),
          });
          return res.ok ? { ok: true } : { ok: false, code: res.code, reason: res.reason };
        },
        sleep: async () => {},
        now: () => Date.now(),
        err: (line) => holdErrs.push(line),
      });
      const submitTool = findTool(mount.tools, 'submit');
      const putTool = findTool(mount.tools, 'put_file_artifact');
      let submitRes: ToolResult;
      let putRes: ToolResult;
      if (order === 'put-then-submit') {
        putRes = await putTool.handler({ file: 'output.txt' }, makeToolCtx());
        submitRes = await submitTool.handler({ path: 'receipt', value: { ok: true }, done: true }, makeToolCtx());
      } else {
        submitRes = await submitTool.handler({ path: 'receipt', value: { ok: true }, done: true }, makeToolCtx());
        putRes = await putTool.handler({ file: 'output.txt' }, makeToolCtx());
      }
      mount.loop.stop('test-done', { release: false });
      return { submitRes, putRes, guardStages };
    };

    // 5a. Stale fenceToken=1 & resourceRev=1 -> STALE_FENCE via T02 write-fence-check
    const fenceChecksBefore5a = countFenceChecks();
    const staleTokenHold = await runHoldTools(
      makeOpsOrder('run-hold-stale-tok', 'req-hold-1', 1, 1, hostA.repoDir, 'agent'),
      envA,
      hostA.repoDir,
      bindingsDigestOf(bundleA),
    );
    assert.deepEqual(staleTokenHold.guardStages, ['pre-submit', 'pre-write']);
    assert.ok(countFenceChecks() >= fenceChecksBefore5a + 2, '5a must invoke T02 write-fence-check');
    assert.equal(staleTokenHold.submitRes.isError, true, 'hold MCP submit must refuse stale fenceToken');
    assert.equal(parseToolJson(staleTokenHold.submitRes)['code'], 'STALE_FENCE');
    assert.equal(staleTokenHold.putRes.isError, true, 'hold MCP put_file_artifact must refuse stale fenceToken');
    assert.equal(parseToolJson(staleTokenHold.putRes)['code'], 'STALE_FENCE');
    assert.equal(hubServer.externalWrites, 1);

    // 5b. Stale resourceRev=1 (with current fenceToken=2) -> STALE_REVISION via T02 write-fence-check
    const fenceChecksBefore5b = countFenceChecks();
    const staleRevHold = await runHoldTools(
      makeOpsOrder('run-hold-stale-rev', 'req-hold-2', 2, 1, hostA.repoDir, 'agent'),
      envA,
      hostA.repoDir,
      bindingsDigestOf(bundleA),
    );
    assert.deepEqual(staleRevHold.guardStages, ['pre-submit', 'pre-write']);
    assert.ok(countFenceChecks() >= fenceChecksBefore5b + 2, '5b must invoke T02 write-fence-check');
    assert.equal(staleRevHold.submitRes.isError, true, 'hold MCP submit must refuse stale resourceRev');
    assert.equal(parseToolJson(staleRevHold.submitRes)['code'], 'STALE_REVISION');
    assert.equal(staleRevHold.putRes.isError, true, 'hold MCP put_file_artifact must refuse stale resourceRev');
    assert.equal(parseToolJson(staleRevHold.putRes)['code'], 'STALE_REVISION');
    assert.equal(hubServer.externalWrites, 1);

    // 5c. Revoked/unlinked snapshot on Host B immediately blocks hold MCP submit & put_file_artifact -> REVOKED_AUTH
    removeHostPolicySnapshot(hostB.stateDir, 'shift-b');
    const unlinkedSnapHold = await runHoldTools(
      makeOpsOrder('run-hold-revoked', 'req-hold-3', 2, 2, hostB.repoDir, 'agent'),
      envB,
      hostB.repoDir,
      bindingsDigestOf(bundleB),
    );
    assert.deepEqual(unlinkedSnapHold.guardStages, ['pre-submit', 'pre-write']);
    assert.equal(unlinkedSnapHold.submitRes.isError, true, 'unlinked snapshot must fail closed on hold MCP submit');
    assert.equal(parseToolJson(unlinkedSnapHold.submitRes)['code'], 'REVOKED_AUTH');
    assert.equal(unlinkedSnapHold.putRes.isError, true, 'unlinked snapshot must fail closed on hold MCP put_file_artifact');
    assert.equal(parseToolJson(unlinkedSnapHold.putRes)['code'], 'REVOKED_AUTH');
    assert.equal(hubServer.externalWrites, 1, 'total external writes must remain strictly 1 across all stale/revoked attempts');
    assert.equal(hubServer.putFileArtifactCalls, 0);
    assert.ok(holdErrs.length >= 6, 'holdErrs must capture every guard refusal diagnostic');
    assert.match(holdErrs.join('\n'), /STALE_FENCE/);
    assert.match(holdErrs.join('\n'), /STALE_REVISION/);
    assert.match(holdErrs.join('\n'), /REVOKED_AUTH/);
    assertZeroLeaks(holdErrs.join('\n'), [dir, hostA.workRoot, hostB.workRoot, TEST_BEARER], 'hold MCP refusal stderr');

    // 5d. Positive control: valid Host B (2, 2) hold --mcp put_file_artifact + submit succeed through hostExecutionGuard
    writeHostPolicySnapshot(
      hostB.stateDir,
      buildHostPolicySnapshot({
        shiftId: 'shift-b',
        revision: 1,
        policy: bundleB.policy,
        bindingsDigest: bindingsDigestOf(bundleB),
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      }),
    );
    const fenceChecksBefore5d = countFenceChecks();
    const validHold = await runHoldTools(
      makeOpsOrder('run-hold-valid-b', 'req-hold-4', 2, 2, hostB.repoDir, 'agent'),
      envB,
      hostB.repoDir,
      bindingsDigestOf(bundleB),
      'put-then-submit',
    );
    assert.deepEqual(validHold.guardStages, ['pre-write', 'pre-submit']);
    assert.equal(countFenceChecks(), fenceChecksBefore5d + 4, 'positive hold MCP control must verify both writeFences for both tools');
    assert.equal(validHold.putRes.isError, undefined, 'valid Host B hold MCP put_file_artifact must succeed');
    assert.ok(parseToolJson(validHold.putRes)['pointer'] !== undefined);
    assert.equal(validHold.submitRes.isError, undefined, 'valid Host B hold MCP submit must succeed');
    assert.equal(parseToolJson(validHold.submitRes)['outcome'], 'green');
    assert.equal(hubServer.putFileArtifactCalls, 1);
    assert.equal(hubServer.submitCalls, 2);
  } finally {
    await hubServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05 FC-5 & FC-6: K04 negative controls (intra-root symlink, missing/mismatched resourceKind, omitted scopes, multi-resource partial stale fence)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-t05-neg-'));
  const hubServer = await startMockHub();
  try {
    const fixture = makeHostFixture(dir, 'host-neg');
    const outsideDir = join(dir, 'outside-root');
    mkdirSync(outsideDir, { recursive: true });
    const symlinkInsideRoot = join(fixture.workRoot, 'evil-link');
    symlinkSync(outsideDir, symlinkInsideRoot);

    writeJson0600(fixture.bindingsPath, {
      version: 1,
      bindings: {
        'repo-main': { kind: 'local', resourceKind: 'git_repo', localPath: fixture.repoDir },
        'symlink-repo': { kind: 'local', resourceKind: 'git_repo', localPath: symlinkInsideRoot },
        'gh-main': { kind: 'remote', resourceKind: 'github_repo', ref: 'github://typicalday/owenloop' },
      },
    });
    const bundle = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    const client = createHubClient({ origin: hubServer.origin, getToken: async () => TEST_BEARER });

    // 1. Intra-root symlink fails closed with DENIED_LOCAL_PATH and zero path leakage
    const symlinkVerdict = await enforceHostExecutionGuard({
      bundle,
      context: {
        projectId: 'proj-1',
        requestId: 'req-symlink',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          resources: [{ id: 'symlink-repo', kind: 'git_repo', locality: 'local' }],
        },
        writeFences: [],
      },
    });
    assert.equal(symlinkVerdict.ok, false);
    if (!symlinkVerdict.ok) {
      assert.equal(symlinkVerdict.code, 'DENIED_LOCAL_PATH');
      assertZeroLeaks(symlinkVerdict.portableReason, [dir, symlinkInsideRoot, outsideDir], 'symlink refusal');
    }

    // 2. Missing resourceKind in ops payload fails closed during extraction
    const missingKind = extractOpsExecutionContext({
      ops: {
        projectId: 'proj-1',
        requestId: 'req-missing-kind',
        writeFences: [{ resourceId: 'repo-main', fenceToken: 1, resourceRev: 1 }],
      },
    });
    assert.equal(missingKind.kind, 'invalid');
    if (missingKind.kind === 'invalid') {
      assert.equal(missingKind.code, 'UNSUPPORTED_BINDING');
    }

    // 3. Mismatched resourceKind in writeFences fails closed with UNSUPPORTED_BINDING
    const mismatchedKindVerdict = await enforceHostExecutionGuard({
      bundle,
      context: {
        projectId: 'proj-1',
        requestId: 'req-mismatch',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          resources: [{ id: 'repo-main', kind: 'git_repo', locality: 'local' }],
        },
        writeFences: [{ resourceId: 'repo-main', resourceKind: 'workbook', fenceToken: 1, resourceRev: 1 }],
      },
    });
    assert.equal(mismatchedKindVerdict.ok, false);
    if (!mismatchedKindVerdict.ok) {
      assert.equal(mismatchedKindVerdict.code, 'UNSUPPORTED_BINDING');
    }

    // 4. Omitted scopes when policy.allowedScopes is restricted fails closed in T05 ops preflight
    const omittedScopesVerdict = await enforceHostExecutionGuard({
      bundle,
      context: {
        projectId: 'proj-1',
        requestId: 'req-no-scopes',
        requirements: {
          crews: ['alpha'],
          resources: [{ id: 'repo-main', kind: 'git_repo', locality: 'local' }],
        },
        writeFences: [],
      },
    });
    assert.equal(omittedScopesVerdict.ok, false);
    if (!omittedScopesVerdict.ok) {
      assert.equal(omittedScopesVerdict.code, 'INCOMPATIBLE_HOST');
    }

    // 5. Multi-resource writeFences[]: resource 1 passes, resource 2 stale -> atomic refusal
    hubServer.fences.set('proj-1:repo-main', { fenceToken: 5, resourceRev: 5 });
    hubServer.fences.set('proj-1:gh-main', { fenceToken: 6, resourceRev: 6 });
    const partialStaleVerdict = await enforceHostExecutionGuard({
      bundle,
      hub: client,
      context: {
        projectId: 'proj-1',
        requestId: 'req-multi-stale',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          resources: [
            { id: 'repo-main', kind: 'git_repo', locality: 'local' },
            { id: 'gh-main', kind: 'github_repo', locality: 'remote' },
          ],
        },
        writeFences: [
          { resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken: 5, resourceRev: 5 },
          { resourceId: 'gh-main', resourceKind: 'github_repo', fenceToken: 5, resourceRev: 6 },
        ],
      },
    });
    assert.equal(partialStaleVerdict.ok, false);
    if (!partialStaleVerdict.ok) {
      assert.equal(partialStaleVerdict.code, 'STALE_FENCE');
    }

    // 6. DesiredShift validator catches K04 resource violation cleanly with sanitized detail
    const badShiftValidation = validateDesiredShift(
      bundle.policy,
      {
        id: 'shift-bad-res',
        name: 'bad-res',
        desiredState: 'running',
        crews: ['alpha'],
        scopes: ['ops-prod'],
        revision: 1,
        ops: {
          projectId: 'proj-1',
          requestId: 'req-shift-bad',
          requirements: {
            crews: ['alpha'],
            scopes: ['ops-prod'],
            resources: [{ id: 'symlink-repo', kind: 'git_repo', locality: 'local' }],
          },
        },
      },
      bundle,
    );
    assert.equal(badShiftValidation.ok, false);
    if (!badShiftValidation.ok) {
      assert.ok(badShiftValidation.violations.some((v) => v.dimension === 'resource'));
      assertZeroLeaks(
        JSON.stringify(badShiftValidation.violations),
        [dir, symlinkInsideRoot, outsideDir],
        'validator violations',
      );
    }

    // 7. Portable summary contains zero canonicalLocalPath
    const okVerdict = await enforceHostExecutionGuard({
      bundle,
      context: {
        projectId: 'proj-1',
        requestId: 'req-portable',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          resources: [
            { id: 'repo-main', kind: 'git_repo', locality: 'local' },
            { id: 'gh-main', kind: 'github_repo', locality: 'remote' },
          ],
        },
        writeFences: [],
      },
    });
    assert.equal(okVerdict.ok, true);
    if (okVerdict.ok) {
      assert.equal(okVerdict.portableSummary.localBindingCount, 1);
      assert.equal(okVerdict.portableSummary.remoteBindingCount, 1);
      assert.deepEqual(okVerdict.portableSummary.resourceIds, ['gh-main', 'repo-main']);
      assertZeroLeaks(
        JSON.stringify(okVerdict.portableSummary),
        [dir, fixture.workRoot, fixture.repoDir],
        'PortableHostPreflightSummary',
      );
    }
  } finally {
    await hubServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T05 FC-3 & FC-5: in-place h-policy/<id6>.json overwrite on bindingsDigest drift (D1 -> D2) still fails closed for in-flight workers pinned to D1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-t05-drift-pin-'));
  const hubServer = await startMockHub();
  try {
    clearHostPolicySnapshotCache();
    const fixture = makeHostFixture(dir, 'host-drift');
    const bundleD1 = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    const digestD1 = bindingsDigestOf(bundleD1);
    assert.ok(digestD1 !== null);

    const snapPath = writeHostPolicySnapshot(
      fixture.stateDir,
      buildHostPolicySnapshot({
        shiftId: 'shift-drift-1',
        revision: 1,
        policy: bundleD1.policy,
        bindingsDigest: digestD1,
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      }),
    );
    const workerEnv: Record<string, string | undefined> = {
      ...fixture.env,
      [HOST_POLICY_SNAPSHOT_ENV]: snapPath,
    };

    hubServer.fences.set('proj-1:repo-main', { fenceToken: 1, resourceRev: 1 });
    const realHttpHub = createHubClient({
      origin: hubServer.origin,
      getToken: async () => TEST_BEARER,
    });

    const opsOrder: OrderPacket = {
      workflow: 'wf-drift',
      run: 'run-drift-1',
      step: 'apply',
      key: '',
      defDigest: DIGEST_A,
      worker: 'command',
      workdir: fixture.repoDir,
      crews: ['alpha'],
      capabilities: ['ops'],
      inputs: [],
      outputs: ['receipt'],
      consumes: {},
      owes: [{ path: 'receipt', judgmentRejects: 0, schemaRejects: 0, reasons: [] }],
      ops: {
        projectId: 'proj-1',
        workflowId: 'wf-drift',
        requestId: 'req-drift-1',
        requirements: {
          crews: ['alpha'],
          scopes: ['ops-prod'],
          capabilities: ['ops'],
          requireCommandLane: true,
          resources: [{ id: 'repo-main', kind: 'git_repo', locality: 'local' }],
        },
        writeFences: [
          { resourceId: 'repo-main', resourceKind: 'git_repo', fenceToken: 1, resourceRev: 1 },
        ],
      },
    };

    // Before drift, a worker pinned to D1 passes verification cleanly.
    const beforeDrift = await verifyWorkerOpsOrder({
      order: opsOrder,
      env: workerEnv,
      hub: realHttpHub,
      expectedBindingsDigest: digestD1,
    });
    assert.equal(beforeDrift.ok, true);

    // Simulate reconciler restart on bindingsDigest drift: update host-resource-bindings.json (D1 -> D2)
    // AND overwrite the exact same h-policy/<id6>.json in place with D2.
    const repoDirV2 = join(fixture.workRoot, 'repo-main-v2');
    mkdirSync(repoDirV2, { recursive: true });
    writeJson0600(fixture.bindingsPath, {
      version: 1,
      bindings: {
        'repo-main': { kind: 'local', resourceKind: 'git_repo', localPath: repoDirV2 },
        'gh-main': { kind: 'remote', resourceKind: 'github_repo', ref: 'github://typicalday/owenloop' },
      },
    });
    const bundleD2 = loadHostAuthorityBundle(fixture.policyPath, fixture.env);
    const digestD2 = bindingsDigestOf(bundleD2);
    assert.ok(digestD2 !== null && digestD2 !== digestD1);

    const overwrittenSnapPath = writeHostPolicySnapshot(
      fixture.stateDir,
      buildHostPolicySnapshot({
        shiftId: 'shift-drift-1',
        revision: 1,
        policy: bundleD2.policy,
        bindingsDigest: digestD2,
        shiftCrews: ['alpha'],
        shiftScopes: ['ops-prod'],
      }),
    );
    assert.equal(overwrittenSnapPath, snapPath, 'reconciler overwrites the same h-policy/<id6>.json path');

    // 1. In-flight worker booted under D1 MUST fail closed with INCOMPATIBLE_HOST despite D2 === D2 on disk.
    const staleWorkerCheck = await verifyWorkerOpsOrder({
      order: opsOrder,
      env: workerEnv,
      hub: realHttpHub,
      expectedBindingsDigest: digestD1,
    });
    assert.equal(staleWorkerCheck.ok, false);
    if (!staleWorkerCheck.ok) {
      assert.equal(staleWorkerCheck.code, 'INCOMPATIBLE_HOST');
      assertZeroLeaks(staleWorkerCheck.reason, [dir, fixture.workRoot, repoDirV2], 'drift pin refusal');
    }

    // 2. Also prove an in-flight hold --mcp worker pinned to D1 refuses both submit and put_file_artifact.
    writeFileSync(join(fixture.repoDir, 'artifact.txt'), 'payload', 'utf8');
    const driftErrs: string[] = [];
    const mount = createHoldMcp({
      hub: {
        ...realHttpHub,
        getOrder: async () => ({
          text: 'ok',
          workflow: opsOrder.workflow,
          run: opsOrder.run,
          order: opsOrder,
          lease: { claimed: true },
        }),
      },
      workflow: opsOrder.workflow,
      run: opsOrder.run,
      workdir: fixture.repoDir,
      env: workerEnv,
      modelOrderVerifier: async () => ({ ok: true }),
      hostExecutionGuard: async (order, _stage, signal) => {
        const res = await verifyWorkerOpsOrder({
          order,
          env: workerEnv,
          hub: realHttpHub,
          expectedBindingsDigest: digestD1,
          ...(signal !== undefined ? { signal } : {}),
        });
        return res.ok ? { ok: true } : { ok: false, code: res.code, reason: res.reason };
      },
      sleep: async () => {},
      now: () => Date.now(),
      err: (line) => driftErrs.push(line),
    });
    const submitRes = await findTool(mount.tools, 'submit').handler(
      { path: 'receipt', value: { ok: true }, done: true },
      makeToolCtx(),
    );
    const putRes = await findTool(mount.tools, 'put_file_artifact').handler(
      { file: 'artifact.txt' },
      makeToolCtx(),
    );
    mount.loop.stop('test-done', { release: false });

    assert.equal(submitRes.isError, true);
    assert.equal((JSON.parse(submitRes.content[0]!.text) as Record<string, unknown>)['code'], 'INCOMPATIBLE_HOST');
    assert.equal(putRes.isError, true);
    assert.equal((JSON.parse(putRes.content[0]!.text) as Record<string, unknown>)['code'], 'INCOMPATIBLE_HOST');
    assert.equal(hubServer.externalWrites, 0, 'in-flight worker under superseded D1 must perform zero writes');
    assert.ok(driftErrs.length >= 2);
    assertZeroLeaks(driftErrs.join('\n'), [dir, fixture.workRoot, repoDirV2, TEST_BEARER], 'drift hold stderr');

    // 3. A newly booted worker pinned to D2 passes cleanly.
    const freshWorkerCheck = await verifyWorkerOpsOrder({
      order: opsOrder,
      env: workerEnv,
      hub: realHttpHub,
      expectedBindingsDigest: digestD2,
    });
    assert.equal(freshWorkerCheck.ok, true);
  } finally {
    await hubServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
