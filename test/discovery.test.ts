import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { mainAsync } from '../src/cli.ts';
import type { CliIO } from '../src/cli.ts';
import { kcHuman, makeFakeHub, makeIo, routedFetch } from './hubkit.ts';

const ORIGIN = 'http://127.0.0.1:9';
const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18' },
});

function mcpCall(id: number, name: string, args: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}

async function driveMcp(io: CliIO, lines: string[]): Promise<unknown[]> {
  const stdin = new PassThrough();
  io.stdinStream = stdin;
  const run = mainAsync(['mcp', '--hub', ORIGIN], io);
  for (const line of lines) stdin.write(line + '\n');
  stdin.end();
  await run;
  return [];
}

test('ship x.discovery survives publish, bundle push, and get_workflow unchanged', async () => {
  const t = makeIo();
  t.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'oauth-pasted', accessToken: 'mcpat_human' }));

  const source = join(t.cwd, 'discovery-bundle');
  const workflows = join(source, 'workflows');
  mkdirSync(workflows, { recursive: true });
  const samplePath = join(import.meta.dirname, '..', 'examples', 'workflows', 'ship.yaml');
  const sampleYaml = readFileSync(samplePath, 'utf8');
  copyFileSync(samplePath, join(workflows, 'ship.yaml'));
  writeFileSync(
    join(source, 'bundle.yaml'),
    [
      'formatVersion: 2',
      'package:',
      '  name: discovery-round-trip',
      '  version: 1.0.0',
      'workflows:',
      '  ship: workflows/ship.yaml',
      'default: ship',
      'platforms: []',
      'integrity:',
      '  algorithm: sha256',
      '  files: {}',
      'capabilities: {}',
      'lock: {}',
      '',
    ].join('\n'),
  );

  const archive = join(t.cwd, 'discovery-round-trip.wnlp');
  const publishCode = await mainAsync(['publish', source, '--unsigned', '--output', archive, '--hub', ORIGIN], t.io);
  assert.equal(publishCode, 0, t.err.join('\n'));
  const published = JSON.parse(t.out.at(-1)!) as { digest: string };

  const hub = makeFakeHub();
  hub.routes['POST /api/bundles'] = () => ({ status: 200, json: { ok: true } });
  hub.routes['POST /api/publications/' + published.digest] = () => ({ status: 200, json: { ok: true } });
  const pushedFetch = routedFetch(hub.routes);
  t.io.fetch = pushedFetch.fetch;
  t.out.length = 0;
  t.err.length = 0;

  const pushCode = await mainAsync(['push', '--bundle', archive, '--hub', ORIGIN], t.io);
  assert.equal(pushCode, 0, t.err.join('\n'));
  assert.equal(hub.state.get('ship')!.yaml, sampleYaml, 'push stores the archived workflow bytes verbatim');

  hub.routes['POST /api/stage_enrollment'] = () => ({ status: 404, json: { error: 'not_found' } });
  hub.routes['GET /api/workflows/ship'] = () => ({
    status: 200,
    json: parseYaml(hub.state.get('ship')!.yaml),
  });
  const mcpFetch = routedFetch(hub.routes);
  t.io.fetch = mcpFetch.fetch;
  t.out.length = 0;
  t.err.length = 0;

  await driveMcp(t.io, [INIT, mcpCall(2, 'get_workflow', { name: 'ship' })]);
  const frames = t.out.map((line) => JSON.parse(line) as {
    result?: { content?: Array<{ text: string }> };
  });
  const returned = JSON.parse(frames.at(-1)!.result!.content![0]!.text) as { x?: { discovery?: unknown } };
  const sourceDiscovery = (parseYaml(sampleYaml) as { x?: { discovery?: unknown } }).x?.discovery;

  assert.deepEqual(returned.x?.discovery, sourceDiscovery);
  assert.equal(JSON.stringify(returned.x?.discovery), JSON.stringify(sourceDiscovery));
});

test('step and judge title/description survive publish, bundle push, and MCP get_workflow, and tools/list documents them', async () => {
  const t = makeIo();
  t.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'oauth-pasted', accessToken: 'mcpat_human' }));

  const source = join(t.cwd, 'meta-bundle');
  const workflows = join(source, 'workflows');
  mkdirSync(workflows, { recursive: true });
  const workflowYaml = [
    'name: titled-flow',
    'title: Titled Flow',
    'description: Workflow carrying step and judge display metadata.',
    'inputs:',
    '  - name: proposal',
    'steps:',
    '  - name: planner',
    '    title: Plan Work',
    '    description: Drafts the execution plan.',
    '    consumes: [proposal]',
    '    produces:',
    '      - name: plan',
    '        judges:',
    '          - name: completeness',
    '            title: Completeness Gate',
    '            description: Verifies every requirement is covered.',
    '            body: Check completeness.',
    '    body: Draft a plan.',
    '',
  ].join('\n');
  writeFileSync(join(workflows, 'titled-flow.yaml'), workflowYaml);
  writeFileSync(
    join(source, 'bundle.yaml'),
    [
      'formatVersion: 2',
      'package:',
      '  name: meta-round-trip',
      '  version: 1.0.0',
      'workflows:',
      '  titled-flow: workflows/titled-flow.yaml',
      'default: titled-flow',
      'platforms: []',
      'integrity:',
      '  algorithm: sha256',
      '  files: {}',
      'capabilities: {}',
      'lock: {}',
      '',
    ].join('\n'),
  );

  const archive = join(t.cwd, 'meta-round-trip.wnlp');
  const publishCode = await mainAsync(['publish', source, '--unsigned', '--output', archive, '--hub', ORIGIN], t.io);
  assert.equal(publishCode, 0, t.err.join('\n'));
  const published = JSON.parse(t.out.at(-1)!) as { digest: string };

  const hub = makeFakeHub();
  hub.routes['POST /api/bundles'] = () => ({ status: 200, json: { ok: true } });
  hub.routes['POST /api/publications/' + published.digest] = () => ({ status: 200, json: { ok: true } });
  const pushedFetch = routedFetch(hub.routes);
  t.io.fetch = pushedFetch.fetch;
  t.out.length = 0;
  t.err.length = 0;

  const pushCode = await mainAsync(['push', '--bundle', archive, '--hub', ORIGIN], t.io);
  assert.equal(pushCode, 0, t.err.join('\n'));
  assert.equal(hub.state.get('titled-flow')!.yaml, workflowYaml);

  hub.routes['POST /api/stage_enrollment'] = () => ({ status: 404, json: { error: 'not_found' } });
  hub.routes['GET /api/workflows/titled-flow'] = () => ({
    status: 200,
    json: parseYaml(hub.state.get('titled-flow')!.yaml),
  });
  const mcpFetch = routedFetch(hub.routes);
  t.io.fetch = mcpFetch.fetch;
  t.out.length = 0;
  t.err.length = 0;

  const LIST_TOOLS = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  await driveMcp(t.io, [INIT, LIST_TOOLS, mcpCall(3, 'get_workflow', { name: 'titled-flow' })]);
  const frames = t.out.map((line) => JSON.parse(line) as {
    id?: number;
    result?: {
      tools?: Array<{ name: string; description: string }>;
      content?: Array<{ text: string }>;
    };
  });

  const listFrame = frames.find((f) => f.id === 2)!;
  const getWorkflowTool = listFrame.result!.tools!.find((tool) => tool.name === 'get_workflow')!;
  assert.match(getWorkflowTool.description, /title\/description/i);

  const callFrame = frames.find((f) => f.id === 3)!;
  const returned = JSON.parse(callFrame.result!.content![0]!.text) as {
    title?: string;
    description?: string;
    steps: Array<{
      name: string;
      title?: string;
      description?: string;
      produces: Array<{
        name: string;
        judges?: Array<{ name: string; title?: string; description?: string }>;
      }>;
    }>;
  };
  assert.equal(returned.title, 'Titled Flow');
  assert.equal(returned.description, 'Workflow carrying step and judge display metadata.');
  assert.equal(returned.steps[0]!.title, 'Plan Work');
  assert.equal(returned.steps[0]!.description, 'Drafts the execution plan.');
  assert.equal(returned.steps[0]!.produces[0]!.judges![0]!.title, 'Completeness Gate');
  assert.equal(returned.steps[0]!.produces[0]!.judges![0]!.description, 'Verifies every requirement is covered.');
});
