import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/owenloop.mjs', import.meta.url));

test('bin/owenloop.mjs silences Node ExperimentalWarning: SQLite on stderr for --help and defs', () => {
  for (const args of [['--help'], ['defs']]) {
    const cwd = mkdtempSync(join(tmpdir(), 'owenloop-cli-stderr-'));
    try {
      const result = spawnSync(process.execPath, [BIN, ...args], {
        cwd,
        env: { ...process.env, HOME: cwd },
        encoding: 'utf8',
      });
      assert.equal(
        result.status,
        0,
        `owenloop ${args.join(' ')} exited with ${String(result.status)}: stderr=${result.stderr}`,
      );
      assert.doesNotMatch(result.stderr, /ExperimentalWarning/i);
      assert.doesNotMatch(result.stderr, /SQLite is an experimental feature/i);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test('bin/owenloop.mjs warning filter suppresses only ExperimentalWarning for SQLite and forwards all other warnings', () => {
  const shimSource = readFileSync(BIN, 'utf8');
  const startMarker = 'const originalEmitWarning = process.emitWarning.bind(process);';
  const endMarker = "const { mainAsync } = await import('../dist/src/cli.js');";
  const startIdx = shimSource.indexOf(startMarker);
  const endIdx = shimSource.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx !== -1 && endIdx > startIdx, 'expected emitWarning wrapper in bin/owenloop.mjs');
  const filterSnippet = shimSource.slice(startIdx, endIdx);

  const code = `${filterSnippet}
await import('node:sqlite');
process.emitWarning('SQLite is an experimental feature (options form)', { type: 'ExperimentalWarning' });
const errSqlite = new Error('SQLite is an experimental feature (error form)');
errSqlite.name = 'ExperimentalWarning';
process.emitWarning(errSqlite);

// Non-SQLite warnings must still emit unchanged:
process.emitWarning('Other experimental thing', 'ExperimentalWarning');
process.emitWarning('SQLite is an experimental feature', 'DeprecationWarning');
process.emitWarning('Custom notice', 'CustomWarning');
process.emitWarning(new Error('Plain error warning'));
`;

  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `subprocess failed: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /ExperimentalWarning: SQLite is an experimental feature/i);
  assert.match(result.stderr, /ExperimentalWarning: Other experimental thing/);
  assert.match(result.stderr, /DeprecationWarning: SQLite is an experimental feature/);
  assert.match(result.stderr, /CustomWarning: Custom notice/);
  assert.match(result.stderr, /Error: Plain error warning/);
});
