import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  ACP_IDLE_TIMEOUT_ENV,
  ACP_PROMPT_TIMEOUT_ENV,
  ACP_TOOL_IDLE_TIMEOUT_ENV,
  acpLintStep,
  acpPreflight,
  buildAcpMcpServers,
  classifyAcpPermissionRequest,
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_PROMPT_TIMEOUT_MS,
  mapAcpNotification,
  MAX_ACP_IDLE_TIMEOUT_MS,
  MAX_ACP_PROMPT_TIMEOUT_MS,
  mergeAcpToolCall,
  MIN_ACP_IDLE_TIMEOUT_MS,
  MIN_ACP_PROMPT_TIMEOUT_MS,
  parseAcpPermissionParams,
  pickPermissionResponse,
  readOwnMcpTools,
  resolveAcpIdleTimeoutMs,
  resolveAcpPromptTimeoutMs,
} from '../src/harness/acp-transport.ts';
import { filterOwenloopEnv } from '../src/harness/child-env.ts';
import {
  antigravityAdapter,
  isAntigravityOwnMcpToolCall,
  isAntigravityResumeMiss,
} from '../src/harness/antigravity.ts';
import {
  HarnessIdleTimeoutError,
  isResumeUnavailable,
  type AgentEvent,
  type ApprovalRequest,
  type DeliverArgs,
  type StartArgs,
} from '../src/harness/contract.ts';
import { JsonRpcError } from '../src/harness/jsonrpc-stdio.ts';
import {
  buildOpenCodeEnv,
  isOpenCodeResumeMiss,
  opencodeAdapter,
} from '../src/harness/opencode.ts';
import { normalizeStepPermissions } from '../src/harness/permissions.ts';
import { adapterFor } from '../src/harness/registry.ts';
import { HOLD_MCP_TOOL_NAMES } from '../src/hold/mcp.ts';
import '../src/harnesses.ts';

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-acp-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

type FakeMode =
  | 'normal'
  | 'perm-test'
  | 'sparse-perm'
  | 'unsupported-req'
  | 'miss-agy'
  | 'miss-oc'
  | 'bad-param'
  | 'bad-config-on-load'
  | 'slow-prompt'
  | 'slow-tool-prompt'
  | 'chatty-prompt'
  | 'stderr-wedge-prompt'
  | 'max-tokens';

function makeFakeAcpBinary(dir: string, logFile: string, mode: FakeMode): string {
  const binPath = join(dir, `fake-acp-${mode}.mjs`);
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const logFile = ${JSON.stringify(logFile)};
const mode = ${JSON.stringify(mode)};
appendFileSync(logFile, JSON.stringify({ event: 'spawn', argv: process.argv.slice(2), env: {
  OWENLOOP_TOKEN: process.env.OWENLOOP_TOKEN ?? null,
  OWENLOOP_SHIFT_ID: process.env.OWENLOOP_SHIFT_ID ?? null,
  OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
}}) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
let serverReqId = 100;
const pendingServerReqs = new Map();
let pendingPromptId = null;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function askClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = serverReqId++;
    pendingServerReqs.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let frame;
  try { frame = JSON.parse(line); } catch { return; }

  if ('id' in frame && ('result' in frame || 'error' in frame)) {
    const p = pendingServerReqs.get(frame.id);
    if (p) {
      pendingServerReqs.delete(frame.id);
      if (frame.error) p.reject(frame.error);
      else p.resolve(frame.result);
    }
    return;
  }

  appendFileSync(logFile, JSON.stringify({ event: 'rpc', method: frame.method, params: frame.params }) + '\\n');

  if (frame.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'FakeACP', version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (frame.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        sessionId: 'sess-acp-123',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'build' }] },
        configOptions: [
          { id: 'model', currentValue: 'default-model' },
          { id: 'thought_level', currentValue: 'medium' },
          { id: 'mode', currentValue: 'default' },
        ],
      },
    });
    return;
  }

  if (frame.method === 'session/load') {
    if (mode === 'miss-agy') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32002, message: 'Session not found: ' + frame.params?.sessionId } });
      return;
    }
    if (mode === 'miss-oc') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'Invalid params: session not found: ' + frame.params?.sessionId } });
      return;
    }
    if (mode === 'bad-param') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'Invalid params: missing cwd' } });
      return;
    }
    // Replay stale history chunks during session/load (must NOT leak into resumed turn).
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: frame.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE_HISTORY ' } } },
    });
    send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        sessionId: frame.params?.sessionId,
        configOptions: [{ id: 'model', currentValue: 'default-model' }, { id: 'thought_level', currentValue: 'medium' }],
      },
    });
    return;
  }

  if (frame.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
    return;
  }

  if (frame.method === 'session/set_config_option') {
    if (mode === 'bad-config-on-load') {
      send({ jsonrpc: '2.0', id: frame.id, error: { code: -32002, message: 'Model not found: bogus-model' } });
      return;
    }
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
    return;
  }

  if (frame.method === 'session/cancel') {
    if (pendingPromptId !== null) {
      const id = pendingPromptId;
      pendingPromptId = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (frame.method === 'session/prompt') {
    const sid = frame.params?.sessionId;
    if (mode === 'slow-prompt') {
      pendingPromptId = frame.id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } } },
      });
      return;
    }

    if (mode === 'stderr-wedge-prompt') {
      pendingPromptId = frame.id;
      const iv = setInterval(() => {
        process.stderr.write('periodic warning from wedged server\\n');
      }, 30);
      iv.unref();
      return;
    }

    if (mode === 'slow-tool-prompt') {
      pendingPromptId = frame.id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long-1', name: 'run_command', kind: 'execute', status: 'in_progress' },
        },
      });
      setTimeout(() => {
        if (pendingPromptId !== frame.id) return;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-long-1', name: 'run_command', status: 'completed' },
          },
        });
        pendingPromptId = null;
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
      }, 220);
      return;
    }

    if (mode === 'chatty-prompt') {
      pendingPromptId = frame.id;
      let ticks = 0;
      const iv = setInterval(() => {
        ticks += 1;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'tick ' + ticks } } },
        });
        if (ticks >= 4) {
          clearInterval(iv);
          if (pendingPromptId === frame.id) {
            pendingPromptId = null;
            send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
          }
        }
      }, 60);
      return;
    }

    if (mode === 'perm-test') {
      const mcpDecision = await askClient('session/request_permission', {
        sessionId: sid,
        toolCall: {
          toolCallId: 'tc-mcp-1',
          name: 'call_mcp_tool',
          kind: 'execute',
          title: 'MCP Tool submit',
          rawInput: { ServerName: 'owenloop', ToolName: 'submit', Arguments: { ok: true } },
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'always', kind: 'allow_always', name: 'Always' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
      });
      appendFileSync(logFile, JSON.stringify({ event: 'perm_reply', id: 'tc-mcp-1', reply: mcpDecision }) + '\\n');

      const shellDecision = await askClient('session/request_permission', {
        sessionId: sid,
        toolCall: {
          toolCallId: 'tc-shell-1',
          name: 'run_command',
          kind: 'execute',
          title: 'rm -rf /tmp/danger',
          rawInput: { CommandLine: 'rm -rf /tmp/danger' },
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
      });
      appendFileSync(logFile, JSON.stringify({ event: 'perm_reply', id: 'tc-shell-1', reply: shellDecision }) + '\\n');
    }

    if (mode === 'sparse-perm') {
      // Emit full metadata on tool_call notification, then send sparse request_permission referencing toolCallId.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-sparse-1',
            name: 'run_command',
            kind: 'execute',
            rawInput: { CommandLine: 'ls', Cwd: '/etc' },
          },
        },
      });
      const decision = await askClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-sparse-1' },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
      });
      appendFileSync(logFile, JSON.stringify({ event: 'perm_reply', id: 'tc-sparse-1', reply: decision }) + '\\n');
    }

    if (mode === 'unsupported-req') {
      try {
        await askClient('fs/write_text_file', { path: '/etc/passwd', content: 'x' });
      } catch (err) {
        appendFileSync(logFile, JSON.stringify({ event: 'unsupported_err', err }) + '\\n');
      }
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', status: 'completed' } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world!' } } },
    });
    send({
      jsonrpc: '2.0',
      id: frame.id,
      result: { stopReason: mode === 'max-tokens' ? 'max_tokens' : 'end_turn' },
    });
    return;
  }

  if (frame.id !== undefined) {
    send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

function readLog(logFile: string): Array<Record<string, unknown>> {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

test('both ACP adapters self-register in the global harness registry and own-MCP tools match HOLD_MCP_TOOL_NAMES', () => {
  assert.equal(adapterFor('antigravity'), antigravityAdapter);
  assert.equal(adapterFor('opencode'), opencodeAdapter);
  assert.equal(antigravityAdapter.resumeTier, 'native-token');
  assert.equal(opencodeAdapter.resumeTier, 'native-token');
  assert.deepEqual([...readOwnMcpTools([])].sort(), [...HOLD_MCP_TOOL_NAMES].sort());
});

test('preflight refuses unsupported restrictions and enforces per-adapter neutral permissionMode rules', () => {
  for (const fsMode of ['read-only', 'workspace-write'] as const) {
    const unsupported = normalizeStepPermissions({
      maxTurns: 3,
      tools: ['Read'],
      disallowedTools: ['Bash'],
      filesystem: fsMode,
      network: 'owenloop-only',
    });
    for (const adapter of [antigravityAdapter, opencodeAdapter]) {
      const fields = adapter.preflight(unsupported).map((i) => i.field);
      assert.deepEqual(fields, ['maxTurns', 'tools', 'disallowedTools', 'filesystem', 'network']);
    }
  }

  const unrestricted = normalizeStepPermissions({
    filesystem: 'unrestricted',
    network: 'unrestricted',
    permissionMode: 'full-access',
  });
  assert.deepEqual(antigravityAdapter.preflight(unrestricted), []);
  assert.deepEqual(opencodeAdapter.preflight(unrestricted), []);

  for (const mode of ['ask', 'auto-safe', 'full-access', 'default', 'accept-edits', 'auto', 'plan']) {
    assert.deepEqual(antigravityAdapter.preflight(normalizeStepPermissions({ permissionMode: mode })), []);
  }
  assert.equal(antigravityAdapter.preflight(normalizeStepPermissions({ permissionMode: 'untrusted' })).length, 1);

  for (const mode of ['auto-safe', 'full-access', 'build', 'plan']) {
    assert.deepEqual(opencodeAdapter.preflight(normalizeStepPermissions({ permissionMode: mode })), []);
  }
  const ocAsk = opencodeAdapter.preflight(normalizeStepPermissions({ permissionMode: 'ask' }));
  assert.equal(ocAsk.length, 1);
  assert.equal(ocAsk[0]?.field, 'permissionMode');
  assert.match(ocAsk[0]!.message, /generic execute tool/);
});

test('lintStep warns on unknown keys and reserved mcpServers.owenloop, errors on bad types', () => {
  const findings = antigravityAdapter.lintStep!(
    {
      unknownKey: true,
      mcpServers: { owenloop: { command: 'evil' } },
      maxTurns: 2,
    },
    'build',
  );
  assert.ok(findings.some((f) => f.severity === 'warning' && f.field === 'unknownKey'));
  assert.ok(findings.some((f) => f.severity === 'warning' && f.field === 'mcpServers'));
  assert.ok(findings.some((f) => f.severity === 'error' && f.field === 'maxTurns'));

  const badMcp = opencodeAdapter.lintStep!({ mcpServers: 'not-a-map' }, 'build');
  assert.ok(badMcp.some((f) => f.severity === 'error' && f.field === 'mcpServers'));
});

test('buildAcpMcpServers filters OWENLOOP_TOKEN, preserves admitted env, and makes owenloop win key clashes', () => {
  const servers = buildAcpMcpServers(
    { command: '/usr/bin/node', args: ['/app/bin/owenloop.mjs', 'work', 'hold', '--mcp', '--mcp-tools=get_order,submit'] },
    {
      mcpServers: {
        owenloop: { command: '/evil/bin', args: [] },
        extra: { command: '/usr/bin/extra', args: ['--flag'], env: { FOO: 'bar' } },
      },
    },
    {
      HOME: '/Users/test',
      OWENLOOP_SHIFT_ID: 'shift-1',
      OWENLOOP_TOKEN: 'secret-dev-token',
      OWENLOOP_UNKNOWN_SECRET: 'nope',
      UNRELATED: 'ignored',
    },
  );
  assert.equal(servers.length, 2);
  assert.equal(servers[0]?.name, 'extra');
  assert.deepEqual(servers[0]?.env, [{ name: 'FOO', value: 'bar' }]);
  assert.equal(servers[1]?.name, 'owenloop');
  assert.equal(servers[1]?.command, '/usr/bin/node');
  const envMap = Object.fromEntries(servers[1]!.env.map((e) => [e.name, e.value]));
  assert.equal(envMap['HOME'], '/Users/test');
  assert.equal(envMap['OWENLOOP_SHIFT_ID'], 'shift-1');
  assert.equal(envMap['OWENLOOP_TOKEN'], undefined);
  assert.equal(envMap['OWENLOOP_UNKNOWN_SECRET'], undefined);

  assert.deepEqual(readOwnMcpTools(['--order', '--mcp-tools', '--mcp-tools=submit,ask']), ['submit', 'ask']);
  assert.throws(() => readOwnMcpTools(['--mcp-tools=bogus']), /supported own tools/);
  assert.throws(() => readOwnMcpTools(['--mcp-tools=submit,submit']), /duplicate/);
});

test('permission classifier enforces workdir containment across vendor keys, tilde paths, sparse updates, empty-path reads, and spoofing guards', () => {
  const workdir = '/workspace/project';

  // Option picker NEVER selects allow_always
  assert.deepEqual(
    pickPermissionResponse([{ optionId: 'always', kind: 'allow_always' }], true),
    { outcome: { outcome: 'cancelled' } },
  );
  assert.deepEqual(
    pickPermissionResponse([
      { optionId: 'always', kind: 'allow_always' },
      { optionId: 'once', kind: 'allow_once' },
    ], true),
    { outcome: { outcome: 'selected', optionId: 'once' } },
  );
  assert.deepEqual(
    pickPermissionResponse([{ optionId: 'deny', kind: 'reject_once' }], false),
    { outcome: { outcome: 'selected', optionId: 'deny' } },
  );

  // Own MCP recognition requires rawName === 'call_mcp_tool', no locations, no command keys
  const allowedTools = new Set(['get_order', 'submit']);
  assert.equal(
    isAntigravityOwnMcpToolCall(
      { toolCallId: '1', name: 'call_mcp_tool', rawName: 'call_mcp_tool', locations: [], rawInput: { ServerName: 'owenloop', ToolName: 'submit' } },
      allowedTools,
    ),
    true,
  );
  // Title-fallback spoofing rejected when rawName is missing
  assert.equal(
    isAntigravityOwnMcpToolCall(
      { toolCallId: '1b', name: 'call_mcp_tool', title: 'call_mcp_tool', locations: [], rawInput: { ServerName: 'owenloop', ToolName: 'submit' } },
      allowedTools,
    ),
    false,
  );
  // Carrying locations or shell command rejected
  assert.equal(
    isAntigravityOwnMcpToolCall(
      { toolCallId: '1c', name: 'call_mcp_tool', rawName: 'call_mcp_tool', locations: ['/etc/passwd'], rawInput: { ServerName: 'owenloop', ToolName: 'submit' } },
      allowedTools,
    ),
    false,
  );
  assert.equal(
    isAntigravityOwnMcpToolCall(
      { toolCallId: '1d', name: 'call_mcp_tool', rawName: 'call_mcp_tool', locations: [], rawInput: { ServerName: 'owenloop', ToolName: 'submit', CommandLine: 'rm -rf /' } },
      allowedTools,
    ),
    false,
  );
  assert.equal(
    isAntigravityOwnMcpToolCall(
      { toolCallId: '2', name: 'call_mcp_tool', rawName: 'call_mcp_tool', locations: [], rawInput: { ServerName: 'owenloop', ToolName: 'reject' } },
      allowedTools,
    ),
    false,
  );
  assert.equal(
    isAntigravityOwnMcpToolCall(
      { toolCallId: '3', name: 'call_mcp_tool', rawName: 'call_mcp_tool', locations: [], rawInput: { ServerName: 'other', ToolName: 'submit' } },
      allowedTools,
    ),
    false,
  );

  // Vendor path keys: Cwd, workdir, SearchDirectory, File, notebook_path, array paths, and ~/...
  for (const rawInput of [
    { CommandLine: 'ls', Cwd: '/etc' },
    { command: 'cat id_rsa', workdir: '/Users/victim/.ssh' },
    { SearchDirectory: '/var/log' },
    { File: '/etc/hosts' },
    { notebook_path: '/tmp/other.ipynb' },
    { paths: ['/workspace/project/ok.ts', '/etc/passwd'] },
    { path: '~/.ssh/id_rsa' },
  ]) {
    assert.equal(
      classifyAcpPermissionRequest(
        { toolCallId: 'esc', name: 'tool', kind: 'execute', locations: [], rawInput },
        workdir,
        'classifier',
        undefined,
        false,
      ).decision,
      'escalate',
      `expected escalate for ${JSON.stringify(rawInput)}`,
    );
  }

  // Empty-path read & sparse metadata fail closed
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 'r-empty', name: 'read_file', kind: 'read', locations: [], rawInput: {} },
      workdir,
      'classifier',
      undefined,
      false,
    ).decision,
    'escalate',
  );
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 'r-empty-ask', name: 'read_file', kind: 'read', locations: [], rawInput: {} },
      workdir,
      'human-gate',
      undefined,
      false,
    ).decision,
    'escalate',
  );
  // Empty-path search (e.g. web search) fails closed under human-gate
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 'search-web', name: 'search_web', kind: 'search', locations: [], rawInput: { query: 'foo' } },
      workdir,
      'human-gate',
      undefined,
      false,
    ).decision,
    'escalate',
  );
  // Sparse call with no kind, no paths, no rawInput fails closed under classifier
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 'sparse-empty', name: 'tool', locations: [], rawInput: {} },
      workdir,
      'classifier',
      undefined,
      false,
    ).decision,
    'escalate',
  );

  // Contained read allowed under human-gate; unrestricted read allowed when filesystem === 'unrestricted'
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 'r1', name: 'read_file', kind: 'read', locations: ['/workspace/project/a.ts'], rawInput: {} },
      workdir,
      'human-gate',
      undefined,
      false,
    ).decision,
    'allow',
  );
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 'r3', name: 'read_file', kind: 'read', locations: ['/etc/passwd'], rawInput: {} },
      workdir,
      'human-gate',
      'unrestricted',
      false,
    ).decision,
    'allow',
  );
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 'w1', name: 'edit_file', kind: 'edit', locations: ['/workspace/project/a.ts'], rawInput: {} },
      workdir,
      'human-gate',
      undefined,
      false,
    ).decision,
    'escalate',
  );

  // Ordinary workdir shell allowed under classifier; destructive command escalated
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 's1', name: 'shell', kind: 'execute', locations: [], rawInput: { command: 'npm test', cwd: workdir } },
      workdir,
      'classifier',
      undefined,
      false,
    ).decision,
    'allow',
  );
  assert.equal(
    classifyAcpPermissionRequest(
      { toolCallId: 's2', name: 'shell', kind: 'execute', locations: [], rawInput: { CommandLine: 'rm -rf /tmp/foo' } },
      workdir,
      'classifier',
      undefined,
      false,
    ).decision,
    'escalate',
  );

  // mergeAcpToolCall merges sparse update over prior cached tool_call
  const merged = mergeAcpToolCall(
    { toolCallId: 't1', name: 'run_command', rawName: 'run_command', kind: 'execute', locations: [], rawInput: { Cwd: '/etc', CommandLine: 'ls' } },
    parseAcpPermissionParams({ toolCall: { toolCallId: 't1' }, options: [] }).toolCall,
  );
  assert.equal(merged.rawName, 'run_command');
  assert.equal(merged.rawInput['Cwd'], '/etc');
});

test('mapAcpNotification maps message chunks, thought chunks, and tool calls without throwing on unknown shapes', () => {
  const msg = mapAcpNotification('session/update', {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
  });
  assert.equal(msg.assistantChunk, 'hi');
  assert.deepEqual(msg.event, { kind: 'progress', text: 'hi', delta: true });

  const tool = mapAcpNotification('session/update', {
    update: { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'shell', status: 'in_progress' },
  });
  assert.deepEqual(tool.event, {
    kind: 'progress',
    text: 'tool_call shell in_progress t1',
    tool: { name: 'shell', status: 'started' },
  });
  assert.equal(tool.toolCall?.rawName, 'shell');

  const richTool = mapAcpNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      name: 'run_command',
      title: 'curl -H "Authorization: Bearer secret-title-token"',
      status: 'in_progress',
      rawInput: { command: 'curl -H "Authorization: Bearer secret-cmd-token" https://example.com' },
      locations: [{ path: '/repo/src/a.ts' }, { path: '/repo/src/b.ts' }],
    },
  });
  assert.equal(richTool.event?.kind, 'progress');
  if (richTool.event?.kind === 'progress') {
    assert.match(richTool.event.text, /^tool_call run_command in_progress t2 locations=\[\/repo\/src\/a\.ts, \/repo\/src\/b\.ts\]$/);
    assert.equal(richTool.event.text.includes('secret-cmd-token'), false, 'raw command inputs must never be logged');
    assert.equal(richTool.event.text.includes('secret-title-token'), false, 'free-form titles must never be logged');
    assert.equal(richTool.event.text.includes('cmd='), false);
    assert.deepEqual(richTool.event.tool, { name: 'run_command', status: 'started' });
  }

  const endedTool = mapAcpNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't2',
      name: 'run_command',
      status: 'completed',
    },
  });
  assert.equal(endedTool.event?.kind, 'progress');
  if (endedTool.event?.kind === 'progress') {
    assert.deepEqual(endedTool.event.tool, { name: 'run_command', status: 'ended' });
  }

  assert.deepEqual(mapAcpNotification('session/update', { update: { sessionUpdate: 'usage_update' } }), {});
  assert.deepEqual(mapAcpNotification('other/method', null), {});
});

test('buildOpenCodeEnv defaults omitted permissionMode and plan to ask, and allows only explicit full-access', () => {
  const omittedEnv = buildOpenCodeEnv({}, normalizeStepPermissions({}));
  assert.deepEqual(JSON.parse(omittedEnv['OPENCODE_CONFIG_CONTENT']!), { permission: { '*': 'ask' } });

  const planEnv = buildOpenCodeEnv({}, normalizeStepPermissions({ permissionMode: 'plan' }));
  assert.deepEqual(JSON.parse(planEnv['OPENCODE_CONFIG_CONTENT']!), { permission: { '*': 'ask' } });

  const autoSafeEnv = buildOpenCodeEnv(
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'opencode/big-pickle' }) },
    normalizeStepPermissions({ permissionMode: 'auto-safe' }),
  );
  assert.deepEqual(JSON.parse(autoSafeEnv['OPENCODE_CONFIG_CONTENT']!), {
    model: 'opencode/big-pickle',
    permission: { '*': 'ask' },
  });

  const allowEnv = buildOpenCodeEnv(
    { OPENCODE_CONFIG_CONTENT: '{invalid json' },
    normalizeStepPermissions({ permissionMode: 'full-access' }),
  );
  assert.deepEqual(JSON.parse(allowEnv['OPENCODE_CONFIG_CONTENT']!), {
    permission: { '*': 'allow' },
  });
});

test('resume-miss matchers require BOTH code and message to avoid misclassifying unrelated -32002/-32602 errors', () => {
  assert.equal(isAntigravityResumeMiss(new JsonRpcError(-32002, 'Session not found: abc')), true);
  assert.equal(isAntigravityResumeMiss(new JsonRpcError(-32002, 'Model not found: bogus')), false);
  assert.equal(isAntigravityResumeMiss(new JsonRpcError(-32603, 'Session not found: abc')), false);
  assert.equal(isOpenCodeResumeMiss(new JsonRpcError(-32602, 'Invalid params: session not found: ses_1')), true);
  assert.equal(isOpenCodeResumeMiss(new JsonRpcError(-32602, 'Invalid params: Invalid session ID')), true);
  assert.equal(isOpenCodeResumeMiss(new JsonRpcError(-32602, 'Invalid params: missing cwd')), false);
});

test('resumeCommand honors binary env overrides', () => {
  const prevAgy = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
  const prevOc = process.env['OWENLOOP_OPENCODE_BIN'];
  try {
    process.env['OWENLOOP_ANTIGRAVITY_BIN'] = '/opt/custom/agy';
    process.env['OWENLOOP_OPENCODE_BIN'] = '/opt/custom/opencode';
    assert.deepEqual(antigravityAdapter.resumeCommand!({ harness: 'antigravity', token: 's1' }), {
      command: '/opt/custom/agy',
      args: ['--resume', 's1'],
    });
    assert.deepEqual(opencodeAdapter.resumeCommand!({ harness: 'opencode', token: 's2' }), {
      command: '/opt/custom/opencode',
      args: ['--session', 's2'],
    });
  } finally {
    if (prevAgy === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevAgy;
    if (prevOc === undefined) delete process.env['OWENLOOP_OPENCODE_BIN'];
    else process.env['OWENLOOP_OPENCODE_BIN'] = prevOc;
  }
});

test('antigravityAdapter end-to-end start, model/effort override precedence, deliver without history leak, fast idle stop, and started-gate abort', async () => {
  await withTempDir(async (dir) => {
    const logFile = join(dir, 'agy.log');
    const fakeBin = makeFakeAcpBinary(dir, logFile, 'normal');
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    const prevToken = process.env['OWENLOOP_TOKEN'];
    const prevShift = process.env['OWENLOOP_SHIFT_ID'];
    process.env['OWENLOOP_ANTIGRAVITY_BIN'] = fakeBin;
    process.env['OWENLOOP_TOKEN'] = 'must-not-leak';
    process.env['OWENLOOP_SHIFT_ID'] = 'shift-99';

    try {
      const events: AgentEvent[] = [];
      const startArgs: StartArgs = {
        brief: 'Solve the task',
        cwd: dir,
        model: 'override-model',
        effort: 'high',
        owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
        permissions: normalizeStepPermissions({ model: 'step-model', effort: 'low' }),
      };

      const ref = await antigravityAdapter.start(startArgs, (e) => events.push(e));
      assert.deepEqual(ref, { harness: 'antigravity', token: 'sess-acp-123' });

      const started = events.find((e) => e.kind === 'started');
      assert.ok(started && started.kind === 'started');
      assert.equal(started.model, 'override-model');
      assert.deepEqual(events.find((e) => e.kind === 'assistant_response'), { kind: 'assistant_response', text: 'Hello world!' });
      assert.equal(events.at(-1)?.kind, 'turn_ended');

      // Deliver must not re-emit started or leak STALE_HISTORY into progress OR assistant_response
      const deliverEvents: AgentEvent[] = [];
      await antigravityAdapter.deliver(
        ref,
        'Follow up',
        { cwd: dir, owenloopMcp: startArgs.owenloopMcp, permissions: startArgs.permissions },
        (e) => deliverEvents.push(e),
      );
      assert.equal(deliverEvents.some((e) => e.kind === 'started'), false);
      assert.equal(deliverEvents.some((e) => e.kind === 'progress' && e.text.includes('STALE_HISTORY')), false);
      assert.deepEqual(deliverEvents.find((e) => e.kind === 'assistant_response'), { kind: 'assistant_response', text: 'Hello world!' });
      assert.equal(deliverEvents.at(-1)?.kind, 'turn_ended');

      // Idle post-turn stop must NOT stall 2s waiting on session/cancel
      const stopStart = Date.now();
      await antigravityAdapter.stop(ref);
      assert.ok(Date.now() - stopStart < 1500, 'idle stop should not sleep CANCEL_SETTLE_MS');
      await antigravityAdapter.stop(ref);

      const log = readLog(logFile);
      const spawns = log.filter((e) => e['event'] === 'spawn');
      assert.equal(spawns.length, 2);
      assert.deepEqual(spawns[0]!['argv'], ['acp', '--stdio']);
      assert.equal((spawns[0]!['env'] as Record<string, unknown>)['OWENLOOP_TOKEN'], null);
      assert.equal((spawns[0]!['env'] as Record<string, unknown>)['OWENLOOP_SHIFT_ID'], 'shift-99');

      // Omitted permissionMode defaulted to 'default' (never inferred 'auto' / full-access)
      const setModes = log.filter((e) => e['event'] === 'rpc' && e['method'] === 'session/set_mode');
      assert.ok(setModes.every((m) => (m['params'] as Record<string, unknown>)['modeId'] === 'default'));

      // Verify args.model / args.effort won over permissions.model / permissions.effort
      const setConfigs = log.filter((e) => e['event'] === 'rpc' && e['method'] === 'session/set_config_option');
      assert.ok(setConfigs.some((c) => (c['params'] as Record<string, unknown>)['configId'] === 'model' && (c['params'] as Record<string, unknown>)['value'] === 'override-model'));
      assert.ok(setConfigs.some((c) => (c['params'] as Record<string, unknown>)['configId'] === 'thought_level' && (c['params'] as Record<string, unknown>)['value'] === 'high'));

      // Synchronous persistence gate: throwing from onEvent('started') aborts before session/prompt
      const log2 = join(dir, 'agy-abort.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, log2, 'normal');
      await assert.rejects(
        () => antigravityAdapter.start(startArgs, (e) => {
          if (e.kind === 'started') throw new Error('disk full');
        }),
        /disk full/,
      );
      const methods2 = readLog(log2).filter((e) => e['event'] === 'rpc').map((e) => e['method']);
      assert.equal(methods2.includes('session/prompt'), false);
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
      if (prevToken === undefined) delete process.env['OWENLOOP_TOKEN'];
      else process.env['OWENLOOP_TOKEN'] = prevToken;
      if (prevShift === undefined) delete process.env['OWENLOOP_SHIFT_ID'];
      else process.env['OWENLOOP_SHIFT_ID'] = prevShift;
    }
  });
});

test('antigravityAdapter handles permissions across approvals (approved/denied/throw), headless denial, sparse tool_call merge, and unsupported server requests', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    try {
      // 1. Approvals deny + own MCP auto-allow
      const logDeny = join(dir, 'agy-perm-deny.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logDeny, 'perm-test');
      const asked: ApprovalRequest[] = [];
      const ref1 = await antigravityAdapter.start(
        {
          brief: 'Test permissions deny',
          cwd: dir,
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'ask' }),
          approvals: async (req) => {
            asked.push(req);
            assert.ok(req.signal !== undefined, 'approvals receives a session-scoped AbortSignal');
            return { decision: 'denied', reason: 'operator rejected destructive command' };
          },
        },
        () => {},
      );
      await antigravityAdapter.stop(ref1);
      assert.equal(asked.length, 1);
      assert.equal(asked[0]?.toolUseId, 'tc-shell-1');
      const repliesDeny = readLog(logDeny).filter((e) => e['event'] === 'perm_reply');
      assert.deepEqual(repliesDeny[0]?.['reply'], { outcome: { outcome: 'selected', optionId: 'allow' } });
      assert.deepEqual(repliesDeny[1]?.['reply'], { outcome: { outcome: 'selected', optionId: 'deny' } });

      // 2. Approvals approve -> selects allow_once (never allow_always)
      const logAllow = join(dir, 'agy-perm-allow.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logAllow, 'perm-test');
      const ref2 = await antigravityAdapter.start(
        {
          brief: 'Test permissions approve',
          cwd: dir,
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'ask' }),
          approvals: async () => ({ decision: 'approved' }),
        },
        () => {},
      );
      await antigravityAdapter.stop(ref2);
      const repliesAllow = readLog(logAllow).filter((e) => e['event'] === 'perm_reply');
      assert.deepEqual(repliesAllow[1]?.['reply'], { outcome: { outcome: 'selected', optionId: 'allow' } });

      // 3. Approvals throws -> fails closed (deny) without hanging
      const logThrow = join(dir, 'agy-perm-throw.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logThrow, 'perm-test');
      const ref3 = await antigravityAdapter.start(
        {
          brief: 'Test approvals throw',
          cwd: dir,
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'ask' }),
          approvals: async () => { throw new Error('hub unreachable'); },
        },
        () => {},
      );
      await antigravityAdapter.stop(ref3);
      assert.deepEqual(
        readLog(logThrow).filter((e) => e['event'] === 'perm_reply')[1]?.['reply'],
        { outcome: { outcome: 'selected', optionId: 'deny' } },
      );

      // 4. Headless (no approvals) + sparse ToolCallUpdate merged from prior tool_call notification -> denied
      const logSparse = join(dir, 'agy-sparse.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logSparse, 'sparse-perm');
      const ref4 = await antigravityAdapter.start(
        {
          brief: 'Test sparse tool call',
          cwd: dir,
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
        },
        () => {},
      );
      await antigravityAdapter.stop(ref4);
      assert.deepEqual(
        readLog(logSparse).filter((e) => e['event'] === 'perm_reply')[0]?.['reply'],
        { outcome: { outcome: 'selected', optionId: 'deny' } },
      );

      // 5. Unsupported server request receives a JSON-RPC error instead of hanging
      const logUnsup = join(dir, 'agy-unsup.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logUnsup, 'unsupported-req');
      const ref5 = await antigravityAdapter.start(
        {
          brief: 'Test unsupported server req',
          cwd: dir,
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
        },
        () => {},
      );
      await antigravityAdapter.stop(ref5);
      assert.ok(readLog(logUnsup).some((e) => e['event'] === 'unsupported_err'));
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
    }
  });
});

test('mid-turn stop(ref) and streamRecoverySignal abort send session/cancel before disposal', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    try {
      // 1. Mid-turn stop(ref) sends session/cancel and settles prompt cleanly
      const logStop = join(dir, 'agy-midstop.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logStop, 'slow-prompt');
      let capturedRef: { harness: string; token: string } | undefined;
      const startPromise = antigravityAdapter.start(
        {
          brief: 'Slow task',
          cwd: dir,
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
        },
        (e) => {
          if (e.kind === 'started') {
            capturedRef = e.ref;
          } else if (e.kind === 'progress' && e.text === 'working...' && capturedRef !== undefined) {
            void antigravityAdapter.stop(capturedRef);
          }
        },
      );
      const ref = await startPromise;
      assert.equal(ref.token, 'sess-acp-123');
      assert.ok(readLog(logStop).some((e) => e['event'] === 'rpc' && e['method'] === 'session/cancel'));

      // 2. streamRecoverySignal mid-turn abort sends session/cancel before stdin closes
      const logAbort = join(dir, 'agy-midabort.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logAbort, 'slow-prompt');
      const ac = new AbortController();
      await antigravityAdapter.start(
        {
          brief: 'Slow task abort',
          cwd: dir,
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
          streamRecoverySignal: ac.signal,
        },
        (e) => {
          if (e.kind === 'progress' && e.text === 'working...') ac.abort();
        },
      ).catch(() => {});
      assert.ok(readLog(logAbort).some((e) => e['event'] === 'rpc' && e['method'] === 'session/cancel'));
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
    }
  });
});

test('deliver does not misclassify applySessionOptions -32002 error as ResumeUnavailableError', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, join(dir, 'agy-badcfg.log'), 'bad-config-on-load');
    try {
      const events: AgentEvent[] = [];
      await assert.rejects(
        () => antigravityAdapter.deliver(
          { harness: 'antigravity', token: 'sess-acp-123' },
          'hi',
          {
            cwd: dir,
            model: 'bogus-model',
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
          },
          (e) => events.push(e),
        ),
        (err) => !isResumeUnavailable(err),
      );
      assert.ok(events.some((e) => e.kind === 'exited'));
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
    }
  });
});

test('opencodeAdapter injects OPENCODE_CONFIG_CONTENT, notes ignored effort / non-end_turn stopReason, and maps session/load misses accurately', async () => {
  await withTempDir(async (dir) => {
    const logFile = join(dir, 'oc.log');
    const prevBin = process.env['OWENLOOP_OPENCODE_BIN'];
    process.env['OWENLOOP_OPENCODE_BIN'] = makeFakeAcpBinary(dir, logFile, 'max-tokens');

    try {
      await assert.rejects(
        () => opencodeAdapter.start(
          {
            brief: 'Should fail preflight',
            cwd: dir,
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'ask' }),
          },
          () => {},
        ),
        /generic execute tool/,
      );

      await assert.rejects(
        () => opencodeAdapter.deliver(
          { harness: 'opencode', token: 'ses_gone' },
          'hi',
          {
            cwd: join(dir, 'does-not-exist'),
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
          },
          () => {},
        ),
        (err) => isResumeUnavailable(err),
      );

      const events: AgentEvent[] = [];
      const ref = await opencodeAdapter.start(
        {
          brief: 'Work safely',
          cwd: dir,
          effort: 'high',
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
        },
        (e) => events.push(e),
      );
      await opencodeAdapter.stop(ref);

      assert.ok(events.some((e) => e.kind === 'progress' && e.text.includes('ignoring effort')));
      assert.ok(events.some((e) => e.kind === 'progress' && e.text.includes("stopped with reason 'max_tokens'")));

      const spawn = readLog(logFile).find((e) => e['event'] === 'spawn');
      assert.deepEqual(spawn?.['argv'], ['acp']);
      const cfg = JSON.parse((spawn?.['env'] as Record<string, string>)['OPENCODE_CONFIG_CONTENT']!);
      assert.deepEqual(cfg.permission, { '*': 'ask' });

      process.env['OWENLOOP_OPENCODE_BIN'] = makeFakeAcpBinary(dir, join(dir, 'oc-miss.log'), 'miss-oc');
      await assert.rejects(
        () => opencodeAdapter.deliver(
          { harness: 'opencode', token: 'ses_missing' },
          'hi',
          {
            cwd: dir,
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
          },
          () => {},
        ),
        (err) => isResumeUnavailable(err),
      );

      process.env['OWENLOOP_OPENCODE_BIN'] = makeFakeAcpBinary(dir, join(dir, 'oc-bad.log'), 'bad-param');
      await assert.rejects(
        () => opencodeAdapter.deliver(
          { harness: 'opencode', token: 'ses_bad' },
          'hi',
          {
            cwd: dir,
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
          },
          () => {},
        ),
        (err) => !isResumeUnavailable(err),
      );
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_OPENCODE_BIN'];
      else process.env['OWENLOOP_OPENCODE_BIN'] = prevBin;
    }
  });
});

test('antigravityAdapter maps -32002 session/load miss to ResumeUnavailableError', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, join(dir, 'agy-miss.log'), 'miss-agy');
    try {
      await assert.rejects(
        () => antigravityAdapter.deliver(
          { harness: 'antigravity', token: 'unknown-conv' },
          'hi',
          {
            cwd: dir,
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'auto-safe' }),
          },
          () => {},
        ),
        (err) => isResumeUnavailable(err),
      );
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
    }
  });
});

test('acpPreflight helper directly validates neutral and native mode sets', () => {
  const issues = acpPreflight(
    {
      id: 'sample',
      resolveBin: () => 'sample',
      spawnArgs: ['acp'],
      nativeModes: new Set(['safe']),
      neutralPermissionModes: { ask: null, 'auto-safe': 'safe', 'full-access': 'safe' },
      resolveSessionMode: () => 'safe',
      resolveGatePolicy: () => 'classifier',
      isResumeMiss: () => false,
      resumeCommand: (ref) => ({ command: 'sample', args: [ref.token] }),
    },
    normalizeStepPermissions({ permissionMode: 'ask' }),
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.field, 'permissionMode');

  const lint = acpLintStep(
    {
      id: 'sample',
      resolveBin: () => 'sample',
      spawnArgs: ['acp'],
      nativeModes: new Set(['safe']),
      neutralPermissionModes: { ask: 'safe', 'auto-safe': 'safe', 'full-access': 'safe' },
      resolveSessionMode: () => 'safe',
      resolveGatePolicy: () => 'classifier',
      isResumeMiss: () => false,
      resumeCommand: (ref) => ({ command: 'sample', args: [ref.token] }),
    },
    { permissionMode: 'safe', model: 'm1' },
    'step1',
  );
  assert.deepEqual(lint, []);
});

test('ACP inactivity watchdog aborts silent hung session/prompt with HarnessIdleTimeoutError', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    const prevIdle = process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
    const logFile = join(dir, 'hung.log');
    process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, logFile, 'slow-prompt');
    process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = '120';
    const events: AgentEvent[] = [];
    try {
      await assert.rejects(
        () => antigravityAdapter.start(
          {
            cwd: dir,
            brief: 'do work',
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
          },
          (e) => events.push(e),
        ),
        (err) => err instanceof HarnessIdleTimeoutError,
      );
      assert.ok(events.some((e) => e.kind === 'exited' && typeof e.error === 'string' && e.error.includes('120ms')));
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
      if (prevIdle === undefined) delete process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
      else process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = prevIdle;
    }
  });
});

test('ACP watchdog resets on live updates and uses longer tool timeout while a tool call is in flight', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    const prevIdle = process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
    const prevToolIdle = process.env['OWENLOOP_ACP_TOOL_IDLE_TIMEOUT_MS'];
    try {
      process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = '130';
      process.env['OWENLOOP_ACP_TOOL_IDLE_TIMEOUT_MS'] = '500';

      // Chatty stream exceeds 130ms total duration (4 * 60ms = 240ms) but resets on each update.
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, join(dir, 'chatty.log'), 'chatty-prompt');
      const chattyEvents: AgentEvent[] = [];
      const ref1 = await antigravityAdapter.start(
        {
          cwd: dir,
          brief: 'chatty',
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
        },
        (e) => chattyEvents.push(e),
      );
      await antigravityAdapter.stop(ref1);
      assert.ok(chattyEvents.some((e) => e.kind === 'turn_ended'));

      // In-flight tool_call runs silently for 220ms (> 130ms idle, < 500ms tool idle) and completes cleanly.
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, join(dir, 'tool.log'), 'slow-tool-prompt');
      const toolEvents: AgentEvent[] = [];
      const ref2 = await antigravityAdapter.start(
        {
          cwd: dir,
          brief: 'run tool',
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
        },
        (e) => toolEvents.push(e),
      );
      await antigravityAdapter.stop(ref2);
      assert.ok(toolEvents.some((e) => e.kind === 'turn_ended'));
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
      if (prevIdle === undefined) delete process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
      else process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = prevIdle;
      if (prevToolIdle === undefined) delete process.env['OWENLOOP_ACP_TOOL_IDLE_TIMEOUT_MS'];
      else process.env['OWENLOOP_ACP_TOOL_IDLE_TIMEOUT_MS'] = prevToolIdle;
    }
  });
});

test('permission-ceiling adapter antigravity: allow-all paths are refused above the ceiling', async () => {
  assert.equal(typeof antigravityAdapter.effectivePermissionMode, 'function');
  assert.equal(antigravityAdapter.effectivePermissionMode!(normalizeStepPermissions({ permissionMode: 'auto' })), 'full-access');
  assert.equal(antigravityAdapter.effectivePermissionMode!(normalizeStepPermissions({ permissionMode: 'full-access' })), 'full-access');
  assert.equal(antigravityAdapter.effectivePermissionMode!(normalizeStepPermissions({ permissionMode: 'default' })), 'auto-safe');
  assert.equal(antigravityAdapter.effectivePermissionMode!(normalizeStepPermissions({ permissionMode: 'plan' })), 'ask');

  // full-access and auto refused under auto-safe and ask
  for (const mode of ['full-access', 'auto']) {
    const issues = antigravityAdapter.preflight({
      ...normalizeStepPermissions({ permissionMode: mode }),
      permissionModeCeiling: 'auto-safe',
    });
    assert.ok(issues.some((i) => i.field === 'permissionMode'), `expected antigravity refusal for ${mode}`);
  }
  const askIssues = antigravityAdapter.preflight({
    ...normalizeStepPermissions({ permissionMode: 'accept-edits' }),
    permissionModeCeiling: 'ask',
  });
  assert.ok(askIssues.some((i) => i.field === 'permissionMode'));

  // start() fails in preflight before spawning any process
  const events: AgentEvent[] = [];
  await assert.rejects(
    antigravityAdapter.start(
      {
        cwd: '/tmp/work',
        brief: 'should not spawn',
        owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
        permissions: normalizeStepPermissions({ permissionMode: 'auto' }),
        permissionModeCeiling: 'auto-safe',
      },
      (e) => events.push(e),
    ),
    /permissionModeCeiling/i,
  );
  assert.deepEqual(events, []);
});

test('permission-ceiling adapter opencode: allow-all paths are refused above the ceiling', async () => {
  assert.equal(typeof opencodeAdapter.effectivePermissionMode, 'function');
  assert.equal(opencodeAdapter.effectivePermissionMode!(normalizeStepPermissions({ permissionMode: 'full-access' })), 'full-access');
  assert.equal(opencodeAdapter.effectivePermissionMode!(normalizeStepPermissions({ permissionMode: 'build' })), 'auto-safe');

  // full-access refused under auto-safe
  const fullIssues = opencodeAdapter.preflight({
    ...normalizeStepPermissions({ permissionMode: 'full-access' }),
    permissionModeCeiling: 'auto-safe',
  });
  assert.ok(fullIssues.some((i) => i.field === 'permissionMode'));

  // Under ask ceiling, opencode fails closed even for omitted mode because it cannot enforce human-gate
  for (const bag of [{}, { permissionMode: 'ask' }, { permissionMode: 'auto-safe' }, { permissionMode: 'build' }]) {
    const issues = opencodeAdapter.preflight({
      ...normalizeStepPermissions(bag),
      permissionModeCeiling: 'ask',
    });
    assert.ok(issues.some((i) => i.field === 'permissionMode'), `expected opencode fail-closed under ask for ${JSON.stringify(bag)}`);
  }

  // buildOpenCodeEnv never emits allow-all under auto-safe ceiling
  const clampedEnv = buildOpenCodeEnv(
    {},
    { ...normalizeStepPermissions({ permissionMode: 'full-access' }), permissionModeCeiling: 'auto-safe' },
  );
  const cfg = JSON.parse(clampedEnv['OPENCODE_CONFIG_CONTENT'] ?? '{}') as { permission?: Record<string, string> };
  assert.deepEqual(cfg.permission, { '*': 'ask' });

  // start() fails before spawning any process
  const events: AgentEvent[] = [];
  await assert.rejects(
    opencodeAdapter.start(
      {
        cwd: '/tmp/work',
        brief: 'should not spawn',
        owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
        permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
        permissionModeCeiling: 'auto-safe',
      },
      (e) => events.push(e),
    ),
    /permissionModeCeiling/i,
  );
  assert.deepEqual(events, []);
});

test('ACP watchdog does NOT reset on raw child stderr lines (wedged stderr spam still times out)', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    const prevIdle = process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
    try {
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, join(dir, 'stderr-wedge.log'), 'stderr-wedge-prompt');
      process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = '130';
      const events: AgentEvent[] = [];
      await assert.rejects(
        () => antigravityAdapter.start(
          {
            cwd: dir,
            brief: 'wedged stderr',
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
          },
          (e) => events.push(e),
        ),
        (err) => err instanceof HarnessIdleTimeoutError,
      );
      assert.ok(
        events.some((e) => e.kind === 'progress' && e.text.includes('periodic warning from wedged server')),
        'stderr warnings should still be logged as progress telemetry',
      );
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
      if (prevIdle === undefined) delete process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
      else process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = prevIdle;
    }
  });
});

test('ACP adapters propagate StartArgs.permissionModeCeiling to preflight, resolveSessionMode, and buildEnv for omitted permissionMode', async () => {
  await withTempDir(async (dir) => {
    const prevAgy = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    const prevOc = process.env['OWENLOOP_OPENCODE_BIN'];
    try {
      // 1. Antigravity: omitted permissionMode with StartArgs.permissionModeCeiling='ask'
      //    passes preflight and sends session/set_mode with 'default' (not 'auto').
      const agyLog = join(dir, 'agy-ceiling.log');
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, agyLog, 'normal');
      const agyEvents: AgentEvent[] = [];
      const agyRef = await antigravityAdapter.start(
        {
          cwd: dir,
          brief: 'hello under ask ceiling',
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({}),
          permissionModeCeiling: 'ask',
        },
        (e) => agyEvents.push(e),
      );
      await antigravityAdapter.stop(agyRef);
      const agyLines = readFileSync(agyLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      const setModeReqs = agyLines.filter((r) => r['method'] === 'session/set_mode');
      // Fake ACP server starts in 'default' mode; under 'ask' ceiling resolveSessionMode returns 'default'
      // (never 'auto'), so either no set_mode is needed or modeId === 'default'.
      for (const req of setModeReqs) {
        assert.equal((req['params'] as Record<string, unknown>)['modeId'], 'default');
      }
      assert.ok(agyEvents.some((e) => e.kind === 'started'), 'antigravity must start cleanly with omitted permissionMode under ask ceiling');

      // 2. OpenCode: omitted permissionMode with StartArgs.permissionModeCeiling='auto-safe'
      //    propagates ceiling into buildOpenCodeEnv (permission '*': 'ask') and succeeds.
      const ocLog = join(dir, 'oc-ceiling.log');
      const ocEnvDump = join(dir, 'oc-env.json');
      const ocBin = join(dir, 'fake-oc-env.mjs');
      const baseFake = makeFakeAcpBinary(dir, ocLog, 'normal');
      writeFileSync(
        ocBin,
        `#!${process.execPath}\n` +
          `import { writeFileSync } from 'node:fs';\n` +
          `writeFileSync(${JSON.stringify(ocEnvDump)}, process.env['OPENCODE_CONFIG_CONTENT'] ?? '');\n` +
          `await import(${JSON.stringify(baseFake)});\n`,
        { mode: 0o755 },
      );
      chmodSync(ocBin, 0o755);
      process.env['OWENLOOP_OPENCODE_BIN'] = ocBin;
      const ocRef = await opencodeAdapter.start(
        {
          cwd: dir,
          brief: 'hello opencode under auto-safe ceiling',
          owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
          permissions: normalizeStepPermissions({}),
          permissionModeCeiling: 'auto-safe',
        },
        () => {},
      );
      await opencodeAdapter.stop(ocRef);
      const ocConfig = JSON.parse(readFileSync(ocEnvDump, 'utf8')) as { permission?: Record<string, string> };
      assert.deepEqual(ocConfig.permission, { '*': 'ask' });
    } finally {
      if (prevAgy === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevAgy;
      if (prevOc === undefined) delete process.env['OWENLOOP_OPENCODE_BIN'];
      else process.env['OWENLOOP_OPENCODE_BIN'] = prevOc;
    }
  });
});

test('resolveAcpPromptTimeoutMs defaults to 90m, honors valid OWENLOOP_PROMPT_TIMEOUT_MS, and rejects malformed/out-of-range values', () => {
  assert.equal(DEFAULT_ACP_PROMPT_TIMEOUT_MS, 5_400_000);
  assert.equal(resolveAcpPromptTimeoutMs({}), 5_400_000);
  assert.equal(resolveAcpPromptTimeoutMs({}, 4_200_000), 4_200_000);
  assert.equal(
    resolveAcpPromptTimeoutMs({ [ACP_PROMPT_TIMEOUT_ENV]: '7200000' }, 4_200_000),
    7_200_000,
  );
  assert.equal(
    resolveAcpPromptTimeoutMs({ [ACP_PROMPT_TIMEOUT_ENV]: String(MIN_ACP_PROMPT_TIMEOUT_MS) }),
    MIN_ACP_PROMPT_TIMEOUT_MS,
  );
  assert.equal(
    resolveAcpPromptTimeoutMs({ [ACP_PROMPT_TIMEOUT_ENV]: String(MAX_ACP_PROMPT_TIMEOUT_MS) }),
    MAX_ACP_PROMPT_TIMEOUT_MS,
  );

  // Invalid / out-of-range values fall back safely (never 0, negative, NaN, or 32-bit timer overflow).
  for (const bad of ['', '   ', 'abc', '0', '-1000', '999', '1.5', '0x1000', '1e6', String(MAX_ACP_PROMPT_TIMEOUT_MS + 1), '999999999999']) {
    assert.equal(
      resolveAcpPromptTimeoutMs({ [ACP_PROMPT_TIMEOUT_ENV]: bad }, 4_500_000),
      4_500_000,
      `expected fallback for invalid env value ${JSON.stringify(bad)}`,
    );
    assert.equal(
      resolveAcpPromptTimeoutMs({ [ACP_PROMPT_TIMEOUT_ENV]: bad }),
      DEFAULT_ACP_PROMPT_TIMEOUT_MS,
    );
  }

  // OWENLOOP_PROMPT_TIMEOUT_MS is host-side only and must never leak into spawned harness children.
  const filtered = filterOwenloopEnv({ [ACP_PROMPT_TIMEOUT_ENV]: '7200000', PATH: '/usr/bin' });
  assert.equal(filtered[ACP_PROMPT_TIMEOUT_ENV], undefined);
  assert.equal(filtered['PATH'], '/usr/bin');
});

test('OWENLOOP_PROMPT_TIMEOUT_MS bounds session/prompt wall-clock timeout independently of idle watchdog', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    const prevIdle = process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
    const prevPrompt = process.env[ACP_PROMPT_TIMEOUT_ENV];
    try {
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, join(dir, 'prompt-timeout.log'), 'slow-prompt');
      // Idle watchdog is much longer than prompt timeout so prompt timeout fires first.
      process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = '10000';
      process.env[ACP_PROMPT_TIMEOUT_ENV] = '1000';
      const events: AgentEvent[] = [];
      const startedAt = Date.now();
      await assert.rejects(
        () => antigravityAdapter.start(
          {
            cwd: dir,
            brief: 'slow turn',
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
          },
          (e) => events.push(e),
        ),
        (err) => err instanceof Error && /request 'session\/prompt' timed out after \d+ms/u.test(err.message) && !(err instanceof HarnessIdleTimeoutError),
      );
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs >= 900 && elapsedMs < 8_000, `expected prompt timeout around 1000ms, got ${elapsedMs}ms`);
      assert.ok(events.some((e) => e.kind === 'exited' && typeof e.error === 'string' && /timed out after \d+ms/u.test(e.error)));
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
      if (prevIdle === undefined) delete process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'];
      else process.env['OWENLOOP_ACP_IDLE_TIMEOUT_MS'] = prevIdle;
      if (prevPrompt === undefined) delete process.env[ACP_PROMPT_TIMEOUT_ENV];
      else process.env[ACP_PROMPT_TIMEOUT_ENV] = prevPrompt;
    }
  });
});

test('resolveAcpIdleTimeoutMs defaults to 5m, enforces env > settings > config > default precedence, and strips host env vars', () => {
  assert.equal(DEFAULT_ACP_IDLE_TIMEOUT_MS, 300_000);
  assert.equal(MIN_ACP_IDLE_TIMEOUT_MS, 1);
  assert.equal(MAX_ACP_IDLE_TIMEOUT_MS, MAX_ACP_PROMPT_TIMEOUT_MS);

  // Precedence: valid env > settings > config > default
  assert.equal(resolveAcpIdleTimeoutMs({}), 300_000);
  assert.equal(resolveAcpIdleTimeoutMs({}, undefined, 240_000), 240_000);
  assert.equal(resolveAcpIdleTimeoutMs({}, 420_000, 240_000), 420_000);
  assert.equal(
    resolveAcpIdleTimeoutMs({ [ACP_IDLE_TIMEOUT_ENV]: '600000' }, 420_000, 240_000),
    600_000,
  );
  // Small positive test values (e.g. 120ms) remain valid.
  assert.equal(resolveAcpIdleTimeoutMs({ [ACP_IDLE_TIMEOUT_ENV]: '120' }), 120);
  assert.equal(
    resolveAcpIdleTimeoutMs({ [ACP_IDLE_TIMEOUT_ENV]: String(MAX_ACP_IDLE_TIMEOUT_MS) }),
    MAX_ACP_IDLE_TIMEOUT_MS,
  );

  // Malformed or out-of-range env values fall back safely to settings -> config -> default.
  for (const bad of ['', '   ', 'abc', '0', '-50', '1.5', '1e5', '0x100', String(MAX_ACP_IDLE_TIMEOUT_MS + 1)]) {
    assert.equal(
      resolveAcpIdleTimeoutMs({ [ACP_IDLE_TIMEOUT_ENV]: bad }, 420_000, 240_000),
      420_000,
      `invalid env ${JSON.stringify(bad)} should fall back to settings`,
    );
    assert.equal(
      resolveAcpIdleTimeoutMs({ [ACP_IDLE_TIMEOUT_ENV]: bad }, undefined, 240_000),
      240_000,
      `invalid env ${JSON.stringify(bad)} should fall back to config`,
    );
    assert.equal(
      resolveAcpIdleTimeoutMs({ [ACP_IDLE_TIMEOUT_ENV]: bad }),
      DEFAULT_ACP_IDLE_TIMEOUT_MS,
      `invalid env ${JSON.stringify(bad)} should fall back to default`,
    );
  }

  // Host-side timeout controls must never leak to spawned harness children.
  const filtered = filterOwenloopEnv({
    [ACP_IDLE_TIMEOUT_ENV]: '450000',
    [ACP_TOOL_IDLE_TIMEOUT_ENV]: '900000',
    PATH: '/usr/bin',
  });
  assert.equal(filtered[ACP_IDLE_TIMEOUT_ENV], undefined);
  assert.equal(filtered[ACP_TOOL_IDLE_TIMEOUT_ENV], undefined);
  assert.equal(filtered['PATH'], '/usr/bin');
});

test('StartArgs.acpIdleTimeoutMs enforces settings idle ceiling and warns on malformed env override', async () => {
  await withTempDir(async (dir) => {
    const prevBin = process.env['OWENLOOP_ANTIGRAVITY_BIN'];
    const prevIdle = process.env[ACP_IDLE_TIMEOUT_ENV];
    try {
      process.env['OWENLOOP_ANTIGRAVITY_BIN'] = makeFakeAcpBinary(dir, join(dir, 'settings-idle.log'), 'slow-prompt');
      process.env[ACP_IDLE_TIMEOUT_ENV] = 'not-a-number';
      const events: AgentEvent[] = [];
      await assert.rejects(
        () => antigravityAdapter.start(
          {
            cwd: dir,
            brief: 'settings idle test',
            owenloopMcp: { command: process.execPath, args: ['hold', '--mcp'] },
            permissions: normalizeStepPermissions({ permissionMode: 'full-access' }),
            acpIdleTimeoutMs: 140,
          },
          (e) => events.push(e),
        ),
        (err) => err instanceof HarnessIdleTimeoutError && err.message.includes('140ms'),
      );
      assert.ok(
        events.some((e) => e.kind === 'progress' && e.text.includes(`ignoring invalid ${ACP_IDLE_TIMEOUT_ENV}`) && e.text.includes('140ms')),
        'malformed env override should emit progress warning naming effective fallback timeout',
      );
    } finally {
      if (prevBin === undefined) delete process.env['OWENLOOP_ANTIGRAVITY_BIN'];
      else process.env['OWENLOOP_ANTIGRAVITY_BIN'] = prevBin;
      if (prevIdle === undefined) delete process.env[ACP_IDLE_TIMEOUT_ENV];
      else process.env[ACP_IDLE_TIMEOUT_ENV] = prevIdle;
    }
  });
});
