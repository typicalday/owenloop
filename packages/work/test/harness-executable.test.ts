/**
 * Hermetic CLI binary availability probing tests for `executable.ts` and every
 * shipped HarnessAdapter's `installed(env)` hook.
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  findExecutableOnPath,
  isCommandInstalled,
  isExecutableFile,
} from '../src/harness/executable.ts';
import { claudeAdapter } from '../src/harness/claude.ts';
import { codexAdapter } from '../src/harness/codex.ts';
import { antigravityAdapter } from '../src/harness/antigravity.ts';
import { opencodeAdapter } from '../src/harness/opencode.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-exec-probe-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeExec(filePath: string): void {
  writeFileSync(filePath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(filePath, 0o755);
}

test('isExecutableFile distinguishes executable regular files from non-executable files and directories', () => {
  withTempDir((dir) => {
    const execPath = join(dir, 'ok-bin');
    makeExec(execPath);
    const nonExecPath = join(dir, 'plain-file');
    writeFileSync(nonExecPath, 'hello', 'utf8');
    chmodSync(nonExecPath, 0o644);
    const subDir = join(dir, 'subdir');
    mkdirSync(subDir);

    assert.equal(isExecutableFile(execPath), true);
    assert.equal(isExecutableFile(nonExecPath), false);
    assert.equal(isExecutableFile(subDir), false);
    assert.equal(isExecutableFile(join(dir, 'missing')), false);
  });
});

test('findExecutableOnPath and isCommandInstalled respect override env vars and synthetic PATH', () => {
  withTempDir((dir) => {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir);
    const cli = join(binDir, 'tool');
    makeExec(cli);
    const custom = join(dir, 'custom-tool');
    makeExec(custom);

    assert.equal(findExecutableOnPath('tool', { PATH: binDir }), cli);
    assert.equal(findExecutableOnPath('tool', { PATH: '' }), undefined);
    assert.equal(isCommandInstalled('TEST_TOOL_BIN', 'tool', { PATH: binDir }), true);
    assert.equal(isCommandInstalled('TEST_TOOL_BIN', 'tool', { PATH: '' }), false);
    assert.equal(isCommandInstalled('TEST_TOOL_BIN', 'tool', { TEST_TOOL_BIN: custom, PATH: '' }), true);
    assert.equal(
      isCommandInstalled('TEST_TOOL_BIN', 'tool', { TEST_TOOL_BIN: join(dir, 'missing'), PATH: binDir }),
      false,
    );
  });
});

test('shipped adapters probe local CLI installation hermetically via installed(env)', () => {
  withTempDir((dir) => {
    const cases = [
      { adapter: claudeAdapter, override: 'OWENLOOP_CLAUDE_BIN', bin: 'claude' },
      { adapter: codexAdapter, override: 'OWENLOOP_CODEX_BIN', bin: 'codex' },
      { adapter: antigravityAdapter, override: 'OWENLOOP_ANTIGRAVITY_BIN', bin: 'agy' },
      { adapter: opencodeAdapter, override: 'OWENLOOP_OPENCODE_BIN', bin: 'opencode' },
    ] as const;

    const emptyEnv = { PATH: '' };
    const binDir = join(dir, 'bin');
    mkdirSync(binDir);

    for (const { adapter, override, bin } of cases) {
      assert.equal(typeof adapter.installed, 'function', `${adapter.id} must define installed()`);
      assert.equal(adapter.installed!(emptyEnv), false, `${adapter.id} absent on empty PATH`);

      const execPath = join(binDir, bin);
      makeExec(execPath);
      assert.equal(adapter.installed!({ PATH: binDir }), true, `${adapter.id} found on synthetic PATH`);

      const overridePath = join(dir, `${bin}-override`);
      makeExec(overridePath);
      assert.equal(
        adapter.installed!({ [override]: overridePath, PATH: '' }),
        true,
        `${adapter.id} found via ${override}`,
      );
      assert.equal(
        adapter.installed!({ [override]: join(dir, 'nonexistent'), PATH: binDir }),
        false,
        `${adapter.id} override to nonexistent binary overrides PATH`,
      );
    }
  });
});
