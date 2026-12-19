import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_DIRS = [
  join(REPO_ROOT, 'test'),
  join(REPO_ROOT, 'packages', 'work', 'test'),
];

const SHORT_SOCKET_TEST_FILES = [
  'packages/work/test/host-shift-controls.test.ts',
  'packages/work/test/host-supervisor.test.ts',
  'packages/work/test/shift-crew-management-e2e.test.ts',
  'packages/work/test/reviewer-feedback.test.ts',
];

function listTestFiles(): string[] {
  const files: string[] = [];
  for (const dir of TEST_DIRS) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        files.push(join(dir, entry.name));
      }
    }
  }
  return files.sort();
}

const DIRECT_FS_TMP_RE =
  /\b(?:mkdtempSync|mkdtemp|mkdirSync|mkdir|writeFileSync|writeFile|appendFileSync|appendFile|openSync|open|createWriteStream|symlinkSync|symlink|linkSync|link|copyFileSync|copyFile)\s*\(\s*(?:join\s*\(\s*)?['"`]\/tmp(?:\/|['"`])/;

test('no test file creates files directly under hardcoded /tmp without an OWENLOOP_COMMAND_SANDBOX / tmpdir() guard', () => {
  const violations: string[] = [];

  for (const absPath of listTestFiles()) {
    const relPath = relative(REPO_ROOT, absPath).replaceAll('\\', '/');
    if (relPath === 'test/sandbox-tmp-hygiene.test.ts') continue;
    const lines = readFileSync(absPath, 'utf8').split(/\r?\n/u);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (DIRECT_FS_TMP_RE.test(line)) {
        violations.push(`${relPath}:${i + 1}: direct fs write/create under hardcoded /tmp: ${trimmed}`);
      }
      // Also catch `const base = '/tmp'` followed by fs creation without sandbox guard.
      if (
        /\b(?:const|let|var)\s+\w+\s*=\s*['"`]\/tmp['"`]\s*;?$/u.test(trimmed) &&
        !line.includes('OWENLOOP_COMMAND_SANDBOX') &&
        !line.includes('tmpdir()')
      ) {
        violations.push(`${relPath}:${i + 1}: unguarded hardcoded '/tmp' root variable: ${trimmed}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found unguarded /tmp creation in test files (use tmpdir() or guard with OWENLOOP_COMMAND_SANDBOX === '1' ? tmpdir() : '/tmp'):\n${violations.join('\n')}`,
  );
});

test('short-socket test files guard /tmp fallback with OWENLOOP_COMMAND_SANDBOX and os.tmpdir()', () => {
  for (const relPath of SHORT_SOCKET_TEST_FILES) {
    const source = readFileSync(join(REPO_ROOT, relPath), 'utf8');
    assert.match(
      source,
      /process\.env\[['"]OWENLOOP_COMMAND_SANDBOX['"]\]\s*===\s*['"]1['"]\s*\?\s*tmpdir\(\)\s*:\s*['"]\/tmp['"]/,
      `${relPath} must guard short-path /tmp usage with OWENLOOP_COMMAND_SANDBOX === '1' ? tmpdir() : '/tmp'`,
    );
  }
});
