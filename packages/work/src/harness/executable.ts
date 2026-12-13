/**
 * Hermetic local CLI binary probing for harness adapters.
 *
 * Every helper takes an explicit `env` map (defaulting to `process.env`) so
 * `owenloop doctor`, `owenloop roster show --resolve`, and `agent-run` stay
 * testable against synthetic `PATH` / override directories without mutating
 * ambient `process.env`.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/** True when `filePath` exists, is a regular file (following symlinks), and is executable. */
export function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve `command` to an executable file using `env.PATH` (or directly if
 * `command` contains a path separator). Returns `undefined` if not found or
 * not executable.
 */
export function findExecutableOnPath(
  command: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (command.trim() === '') return undefined;
  if (command.includes('/') || command.includes('\\')) {
    return isExecutableFile(command) ? command : undefined;
  }
  const pathValue = env['PATH'];
  if (pathValue === undefined || pathValue === '') return undefined;
  for (const dir of pathValue.split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * True when a harness CLI is locally installed and executable in `env`:
 * checks `env[overrideVar]` first (when non-empty), otherwise `defaultBin` on `env.PATH`.
 */
export function isCommandInstalled(
  overrideVar: string,
  defaultBin: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const override = env[overrideVar];
  const target = override !== undefined && override !== '' ? override : defaultBin;
  return findExecutableOnPath(target, env) !== undefined;
}
