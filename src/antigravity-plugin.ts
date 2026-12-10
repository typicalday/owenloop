import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRegularFileNoFollow } from './install.ts';
import { writeFileAtomic } from './hub.ts';
import { mkdirRefusingSymlink } from './util.ts';

type Env = Record<string, string | undefined>;

const marker = '.owenloop-managed';
const eagerTools = [
  'list_workflows', 'get_workflow', 'start_run', 'get_status',
  'whats_next', 'wake', 'pending_gates', 'provide_input',
];

function readPluginFile(path: string): string | undefined {
  const bytes = readRegularFileNoFollow(path);
  return bytes === undefined ? undefined : Buffer.from(bytes).toString('utf8');
}

function configRoot(env: Env): string | undefined {
  const home = env.HOME || env.USERPROFILE;
  return home && isAbsolute(home) ? join(home, '.gemini', 'config') : undefined;
}

export function antigravityDetected(env: Env): boolean {
  const root = configRoot(env);
  return root !== undefined && (
    existsSync(root) || existsSync(join(root, '..', 'antigravity-cli'))
  );
}

function bundledPlugin(): string {
  for (const prefix of ['../', '../../']) {
    const root = fileURLToPath(new URL(`${prefix}plugins/antigravity/`, import.meta.url));
    if (existsSync(join(root, 'plugin.json'))) return root;
  }
  throw new Error('bundled Antigravity plugin is missing');
}

function pluginFiles(env: Env, origin: string, version: string): Map<string, string> {
  const source = bundledPlugin();
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  const manifest = JSON.parse(readFileSync(join(source, 'plugin.json'), 'utf8')) as Record<string, unknown>;
  const launcher = join(source, '..', '..', 'bin', 'owenloop.mjs');
  if (!existsSync(launcher)) throw new Error('bundled Owenloop launcher is missing');

  const mcpEnv: Env = { OWENLOOP_HUB: origin };
  const pathEntries = (env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const runningNode = realpathSync(process.execPath);
  const nodeCommand = pathEntries.map((dir) => join(dir, process.platform === 'win32' ? 'node.exe' : 'node'))
    .find((path) => {
      try {
	return realpathSync(path) === runningNode;
      } catch {
	return false;
      }
    }) ?? process.execPath;
  mcpEnv.PATH = [...new Set([dirname(nodeCommand), ...pathEntries])].join(delimiter);
  for (const key of ['OWENLOOP_CONFIG_DIR', 'OWENLOOP_NO_KEYCHAIN'] as const) {
    if (env[key] !== undefined) mcpEnv[key] = env[key];
  }

  const files = new Map<string, string>([
    ['mcp_config.json', json({
      mcpServers: {
	hub: {
	  command: nodeCommand,
	  args: [launcher, 'mcp'],
	  env: mcpEnv,
	  tools: Object.fromEntries(eagerTools.map((tool) => [tool, { eager: true }])),
	},
      },
    })],
  ]);
  for (const entry of readdirSync(join(source, 'skills'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skill = join('skills', entry.name, 'SKILL.md');
    files.set(skill, readFileSync(join(source, skill), 'utf8'));
  }
  files.set('plugin.json', json({ ...manifest, version }));
  return files;
}

export function inspectAntigravityPlugin(env: Env, origin: string, version: string): string | null {
  const config = configRoot(env);
  if (!config) return 'could not resolve the Antigravity personal config directory';
  const root = join(config, 'plugins', 'owenloop');
  try {
    const entry = lstatSync(root, { throwIfNoEntry: false });
    if (!entry) return 'Owenloop plugin is missing';
    if (!entry.isDirectory() || readPluginFile(join(root, marker)) === undefined) return 'Owenloop plugin is managed outside setup';
    for (const [file, content] of pluginFiles(env, origin, version)) {
      if (readPluginFile(join(root, file)) !== content) {
	return 'installed plugin differs from this CLI or hub';
      }
    }
    return null;
  } catch {
    return 'could not read the bundled or installed plugin';
  }
}

function writePluginFiles(root: string, files: ReadonlyMap<string, string>): boolean {
  mkdirRefusingSymlink(join(root, 'skills'));
  let changed = false;
  for (const [file, content] of files) {
    const target = join(root, file);
    if (dirname(target) !== root) mkdirRefusingSymlink(dirname(target));
    if (readPluginFile(target) === content) continue;
    writeFileAtomic(target, content);
    changed = true;
  }
  return changed;
}

export function installAntigravityPlugin(env: Env, origin: string, version: string): boolean {
  const config = configRoot(env);
  if (!config) throw new Error('could not resolve the Antigravity personal config directory');
  const files = pluginFiles(env, origin, version);
  const plugins = join(config, 'plugins');
  const root = join(plugins, 'owenloop');

  for (const dir of [dirname(config), config, plugins]) mkdirRefusingSymlink(dir);
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    // An interrupted first install never exposes a plugin without an ownership
    // marker or manifest. Stage outside Antigravity's discovery directory.
    const staging = mkdtempSync(join(config, '.owenloop-install-'));
    try {
      writeFileAtomic(join(staging, marker), 'Managed by owenloop setup.\n');
      writePluginFiles(staging, files);
      renameSync(staging, root);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  if (!lstatSync(root).isDirectory() || readPluginFile(join(root, marker)) === undefined) {
    throw new Error(`existing Antigravity plugin at ${root} is managed outside setup`);
  }
  return writePluginFiles(root, files);
}
