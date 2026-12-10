import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { mainAsync, type CliIO } from '../src/cli.ts';
import { inspectAntigravityPlugin } from '../src/antigravity-plugin.ts';
import { packageVersion } from '../src/package-version.ts';

const prod = 'https://api.owenloop.com';
const stage = 'https://api.stg.owenloop.com';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'owenloop-antigravity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '.gemini', 'config', 'plugins', 'owenloop');
  const output: string[] = [];
  const io: CliIO = {
    cwd: home,
    env: { HOME: home, PATH: '/usr/bin', OWENLOOP_TOKEN: 'test-never-write' },
    out: (line) => output.push(line),
    err: () => {},
    fetch: () => { throw new Error('plugin-only setup should perform no network requests'); },
  };
  const setup = (origin: string) => mainAsync(['setup', '--antigravity-only', '--hub', origin], io);
  return { home, root, io, output, setup };
}

test('Antigravity-only setup installs the six skills and a pinned stdio server idempotently', async (t) => {
  const { root, io, output, setup } = fixture(t);
  assert.equal(await setup(prod), 0);
  const config = join(root, 'mcp_config.json');
  const manifest = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
  assert.equal(manifest.version, packageVersion());
  const expectedSkills = readdirSync(join(import.meta.dirname, '..', 'plugins', '_skills')).sort();
  assert.equal(expectedSkills.length, 6);
  assert.deepEqual(readdirSync(join(root, 'skills')).sort(), expectedSkills);
  for (const skill of expectedSkills) {
    const body = readFileSync(join(root, 'skills', skill, 'SKILL.md'), 'utf8');
    assert.doesNotMatch(body, /^allowed-tools:|mcp__plugin_owenloop|claude (?:mcp list|plugin )|Bash\(owenloop:/m);
  }
  assert.match(readFileSync(join(root, 'skills', 'shift', 'SKILL.md'), 'utf8'), /\/goal run a shift on <crew>/);
  const raw = readFileSync(config, 'utf8');
  const server = JSON.parse(raw).mcpServers.hub;
  assert.equal(realpathSync(server.command), realpathSync(process.execPath));
  assert.equal(isAbsolute(server.args[0]), true);
  assert.equal(server.args[1], 'mcp');
  assert.equal(server.env.OWENLOOP_HUB, prod);
  assert.deepEqual(Object.keys(server.tools), [
    'list_workflows', 'get_workflow', 'start_run', 'get_status',
    'whats_next', 'wake', 'pending_gates', 'provide_input',
  ]);
  assert.ok(Object.values(server.tools).every((tool) => (tool as { eager: boolean }).eager));
  assert.doesNotMatch(raw, /test-never-write|OWENLOOP_PLUGIN_VERSION/);
  assert.equal(inspectAntigravityPlugin(io.env, prod, packageVersion()), null);

  assert.equal(await setup(prod), 0);
  assert.equal(JSON.parse(output.at(-1)!).steps[0].action, 'skipped');
  assert.equal(await setup(stage), 0);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).mcpServers.hub.env.OWENLOOP_HUB, stage);
  assert.match(inspectAntigravityPlugin(io.env, prod, packageVersion())!, /differs/);
});

test('Antigravity-only setup preserves a manually installed plugin and sibling configuration', async (t) => {
  const { root, setup } = fixture(t);
  mkdirSync(root, { recursive: true });
  const manifest = join(root, 'plugin.json');
  const personal = join(dirname(dirname(root)), 'mcp_config.json');
  writeFileSync(manifest, 'existing plugin');
  writeFileSync(personal, 'other servers');
  assert.equal(await setup(prod), 1);
  assert.equal(readFileSync(manifest, 'utf8'), 'existing plugin');
  assert.equal(readFileSync(personal, 'utf8'), 'other servers');
});
