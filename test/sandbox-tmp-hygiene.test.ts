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
  'packages/work/test/shift-logs.test.ts',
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

/**
 * Strip `//` and `/* ... *\/` comments while preserving newlines so line numbers
 * remain accurate when reporting violations on multiline expressions.
 */
function stripCommentsPreservingLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, (block) => block.replace(/[^\n]/gu, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, (match, prefix: string) => `${prefix}${' '.repeat(match.length - prefix.length)}`);
}

// Catches single-line and multiline fs write/create calls targeting hardcoded `/tmp`,
// including via `join('/tmp', ...)` or `resolve('/tmp', ...)`.
const DIRECT_FS_TMP_RE =
  /\b(?:mkdtempSync|mkdtemp|mkdirSync|mkdir|writeFileSync|writeFile|appendFileSync|appendFile|openSync|open|createWriteStream|symlinkSync|symlink|linkSync|link|copyFileSync|copyFile)\s*\(\s*(?:(?:join|resolve)\s*\(\s*)?['"`]\/tmp(?:\/|['"`])/gu;

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 0x0a) line++;
  }
  return line;
}

test('no test file creates files directly under hardcoded /tmp without an OWENLOOP_COMMAND_SANDBOX / tmpdir() guard', () => {
  const violations: string[] = [];

  for (const absPath of listTestFiles()) {
    const relPath = relative(REPO_ROOT, absPath).replaceAll('\\', '/');
    if (relPath === 'test/sandbox-tmp-hygiene.test.ts') continue;
    const raw = readFileSync(absPath, 'utf8');
    const stripped = stripCommentsPreservingLines(raw);

    DIRECT_FS_TMP_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DIRECT_FS_TMP_RE.exec(stripped)) !== null) {
      const lineNo = lineNumberAt(stripped, match.index);
      const snippet = match[0].replace(/\s+/gu, ' ').trim();
      violations.push(`${relPath}:${lineNo}: direct fs write/create under hardcoded /tmp: ${snippet}`);
    }

    const lines = stripped.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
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

test('hygiene matcher catches multiline mkdtempSync and resolve(/tmp, ...) calls while ignoring comments', () => {
  const sample = stripCommentsPreservingLines(`
    // mkdtempSync('/tmp/comment-ignored')
    /* writeFileSync('/tmp/block-comment-ignored', 'x') */
    const a = mkdtempSync(
      '/tmp/multiline-bad-'
    );
    mkdirSync(resolve('/tmp', 'sub-bad'));
  `);
  const matches = [...sample.matchAll(DIRECT_FS_TMP_RE)].map((m) => m[0].replace(/\s+/gu, ' '));
  assert.equal(matches.length, 2);
  assert.match(matches[0]!, /mkdtempSync\( '\/tmp\//);
  assert.match(matches[1]!, /mkdirSync\(resolve\('\/tmp'/);
});

test('tests that call stripAmbientOwenloopEnv capture OWENLOOP_COMMAND_SANDBOX at module top level', () => {
  const violations: string[] = [];

  for (const absPath of listTestFiles()) {
    const relPath = relative(REPO_ROOT, absPath).replaceAll('\\', '/');
    if (relPath === 'test/sandbox-tmp-hygiene.test.ts') continue;
    const stripped = stripCommentsPreservingLines(readFileSync(absPath, 'utf8'));
    if (!stripped.includes('stripAmbientOwenloopEnv(') || !stripped.includes('OWENLOOP_COMMAND_SANDBOX')) {
      continue;
    }
    const firstHookOrTest = stripped.search(/^(?:beforeEach|before|test)\s*\(/mu);
    if (firstHookOrTest === -1) continue;
    const afterHook = stripped.slice(firstHookOrTest);
    const lateReadOffset = afterHook.indexOf('OWENLOOP_COMMAND_SANDBOX');
    if (lateReadOffset !== -1) {
      const lineNo = lineNumberAt(stripped, firstHookOrTest + lateReadOffset);
      violations.push(
        `${relPath}:${lineNo}: reads OWENLOOP_COMMAND_SANDBOX after beforeEach/test (stripAmbientOwenloopEnv removes OWENLOOP_*); capture it at module top level instead`,
      );
    }
  }

  assert.deepEqual(violations, []);
});
