/**
 * Pure, unit-testable helpers for the hub-onboarding CLI verbs (`owenloop
 * login` / `connect` / `push` / `logout`) — the client half of connecting the
 * open-source engine to the hosted control plane.
 *
 * Same split as `src/add.ts`: the network-free, filesystem-adjacent pieces live
 * here (origin normalization, PKCE, credential + project-binding (de)serialization
 * with strict file-mode enforcement, server-diff computation, API-response shape
 * guards); the async network + arg glue lives in `src/cli.ts` (`dispatchLogin`
 * etc.) so this module stays trivially testable and `cli.ts` doesn't widen its
 * export surface.
 *
 * The keychain backend selection and the read side of credential storage also
 * live here (`defaultKeychain` / `resolveKeychain` / `credentialBackend` /
 * `readStoredCredential`): the `security` shell-out is synchronous and
 * injectable, so it stays consistent with this module's network-free, testable
 * charter, and it lets the public barrel (`src/index.ts`) export a supported
 * read-only `readStoredCredential` without pulling in `cli.ts` (which the
 * core/hub boundary lint forbids). `cli.ts` keeps thin wrappers so there is one
 * implementation of backend selection, not two.
 *
 * Backend precedence is **external → keychain → file**, resolved once in
 * `credentialBackend`. The external backend is an OPTIONAL, explicitly
 * configured command (`OWENLOOP_CREDENTIAL_COMMAND`) that prints a credential
 * for the requested `(origin, slot)` — it gives non-macOS workers, CI, and
 * users whose secrets live in a secret manager a supported way to feed owenloop
 * a credential without owenloop learning about any specific manager. When it is
 * configured it is AUTHORITATIVE: a failure of any kind is a loud error and
 * never a fallthrough to a store (see `runCredentialCommand`). When it is not
 * configured, behaviour is byte-for-byte what it was before it existed.
 *
 * Credentials are keyed by **slot**, not by origin alone: one stored credential
 * per `(normalized origin, principal-account)` pair, the slot being `human` or
 * `agent:<account>` (account defaults to `default`). See `CredentialSlotSelector`
 * and `credentialSlot`. A reader must always name the slot it wants — it can
 * never guess — so a host or CLI verb can never accidentally read the wrong
 * principal's credential. There is deliberately NO migration from the older
 * one-slot-per-origin keying: entries written under it are simply never found
 * and read as absent; the upgrade step is re-running `login`.
 *
 * `.owenloop/hub.json` is a pure binding (which hub this project publishes to)
 * — there is no client-side push ledger. `push` diffs local defs against the
 * server's own `hash` (`GET /api/workflows`, see `computeServerDiff`), and
 * `POST /api/create_workflow` is idempotent, so the server is always the
 * source of truth for "did this change" — a client-side cache would just be a
 * second copy of that truth that can go stale.
 *
 * Secret hygiene is a hard rule here: credentials never land in the repo or a
 * plaintext `.env`. The 0600 file backend below (dir 0700) lives under the
 * user's config dir, never the project; all paths derive from the
 * caller-supplied `env` (HOME), never `process.env` directly,
 * so tests fixture `$HOME` and never touch ambient machine state. Both this
 * file and `.owenloop/hub.json` are written via `writeFileAtomic` — temp file
 * in the same dir + rename, refusing a symlinked destination (SEC-3). The
 * parent-directory half of that guard is `mkdirRefusingSymlink` (in `util.ts`,
 * so the core store factory can share it without core depending on this hub
 * module): before creating the project `.owenloop` dir we refuse a symlinked
 * `.owenloop` component, so a hostile checkout shipping `.owenloop -> /elsewhere`
 * cannot redirect the write outside the project even though the final file
 * itself is not (yet) a symlink.
 *
 * The server-parity def content hash (`hashDefForHub`) also lives here: it is a
 * hub-facing concern (reproducing owenloop-service's canonicalization for the
 * `push` diff), so keeping it in this module — not in engine core — is what
 * lets `defs.ts` stay host/hub-agnostic.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { owenloopConfigDir } from './config-dir.ts';
import { hashDef, parseDef } from './defs.ts';
import { mkdirRefusingSymlink } from './util.ts';

// ---- server-parity def content hash ------------------------------------------

/**
 * Reproduce the hub service's def content hash for the CLI `push` diff
 * (`owenloop-service` `apps/hub-edge/README.md`, "Hub API parity for CLI"):
 * `sha256(JSON.stringify(parseDef(YAML.parse(yaml))))` sliced to 16 hex
 * chars, computed with **no `baseDir`** — the compiled def (defaults filled),
 * exactly as the server computes it when it has no stored `defs` row. Taking
 * no `baseDir` is deliberate, not an oversight: it means `parseDef` throws a
 * `DefError` on any def using `bodyFile:` ("bodyFile requires a workflow
 * loaded from disk"), which is exactly the server's own limitation — such a
 * def can't be pushed as raw YAML anyway, so the caller should catch that and
 * refuse the push with a clear reason, the same way it already refuses an
 * `include:` def.
 *
 * Stable only per pinned engine version: the service pins its `parseDef`/
 * `hashDef` lineage to a specific commit (`VENDORED_SHA`). As of writing that
 * commit is an ancestor of this repo's `HEAD` with no changes to
 * `parseDef`/`buildDef`/`hashDef` in between, so a locally computed hash
 * currently matches the server's — but a future engine default change could
 * make them drift. A drifted hash reads as `changed`, not an error: pushing
 * converges state, because the server's own idempotent `create_workflow`
 * still recognizes byte-identical content and replies `unchanged: true`.
 */
export function hashDefForHub(yaml: string): string {
  return hashDef(parseDef(parseYaml(yaml)));
}

// ---- origin normalization ----------------------------------------------------

/**
 * Loopback hosts allowed to use plaintext `http` for local development. Exact
 * hostname match: WHATWG `URL` already lowercases hostnames (`HTTP://LOCALHOST`
 * → `localhost`), canonicalizes IPv4 shorthand (`http://127.1` → `127.0.0.1`),
 * and keeps the brackets on IPv6 (`http://[::1]` → `[::1]`), so a bare set
 * membership on `url.hostname` is correct and needs no range parsing.
 *
 * Deliberately NOT the whole `127.0.0.0/8` range nor `*.localhost` subdomains —
 * the exact enumeration the transport policy names (SEC-2). `http://127.0.0.2`
 * and `http://192.168.x.x` are remote for this purpose and rejected. Conservative
 * and cheap to widen later (a two-way door).
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The production hub. The sole fallback rung for every hub-resolution ladder
 * in this package that has one (`src/cli.ts`'s `resolveHub` and
 * `resolveSetupHub`, `src/mcp/serve.ts`'s `resolveMcpOrigin`) — there must be
 * exactly one literal `'https://api.owenloop.com'` in `src/`, and this is it.
 * `resolveAgentHub` (`src/cli.ts`) deliberately has NO fallback to this
 * constant: it mints credentials, and silently minting on the wrong org is
 * not undone by a retry.
 */
export const DEFAULT_HUB = 'https://api.owenloop.com';

/**
 * Normalize a hub URL to a bare origin (`scheme://host[:port]`), stripping any
 * path, query, trailing slash, and fragment. Requires an http(s) scheme. This
 * is the credential-store key and the project binding value, so it must be
 * canonical: `https://api.owenloop.com/` and `https://api.owenloop.com/foo`
 * both key to `https://api.owenloop.com`.
 *
 * Transport policy (SEC-2): `https` is required for every hub origin EXCEPT the
 * loopback hosts (`127.0.0.1`, `::1`, `localhost`), which may use `http` for
 * local development. Remote `http` is rejected here, at normalization time, so a
 * plaintext origin that would leak bearer/refresh tokens, auth codes, and
 * workflow YAML to an on-path attacker can never be persisted into a credential
 * key or a project binding.
 */
export function normalizeOrigin(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '') throw new Error('hub url is empty');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`invalid hub url '${input}' — expected an http(s) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`invalid hub url '${input}' — must be http or https, got '${url.protocol}'`);
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      `invalid hub url '${input}' — http is only allowed for loopback hosts (127.0.0.1, ::1, localhost); use https`,
    );
  }
  return url.origin;
}

/**
 * Join an origin and an endpoint that may be absolute or a root-relative path,
 * enforcing the same-origin policy for OAuth discovery metadata (SEC-4).
 *
 * This is the trust boundary for every endpoint consumed from OAuth metadata —
 * authorization, token, and registration endpoints all flow through here, as do
 * the CLI's own literal root-relative API paths. A metadata-derived absolute
 * endpoint is allowed, but must resolve to the SAME origin as the hub; a
 * cross-origin (or protocol-relative `//host`) endpoint is rejected so a
 * discovered `token_endpoint` on a foreign origin can never receive a refresh
 * token. Path and query are preserved — only `.origin` is compared. The
 * https-except-loopback rule holds for free: `origin` here is already a
 * `normalizeOrigin` output at every call site, so same-origin implies the
 * transport policy.
 */
export function resolveEndpoint(origin: string, endpoint: string): string {
  const resolved = new URL(endpoint, `${origin}/`);
  if (resolved.origin !== origin) {
    throw new Error(
      `refusing endpoint '${endpoint}' — it resolves to origin ${resolved.origin}, not the hub origin ${origin}`,
    );
  }
  return resolved.toString();
}

// ---- PKCE (RFC 7636) + state -------------------------------------------------

/** URL-safe base64 with no padding (RFC 7636 §A). */
export function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/**
 * Generate a PKCE verifier/challenge pair for the S256 method. The verifier is
 * 32 random bytes base64url-encoded (43 chars — within the RFC's 43..128 range
 * and drawn from the unreserved charset); the challenge is
 * base64url(sha256(verifier)).
 */
export function pkcePair(): PkcePair {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** A random anti-CSRF `state` token for the authorization request. */
export function randomState(): string {
  return base64url(randomBytes(16));
}

// ---- credential storage ------------------------------------------------------

/**
 * Stored per **slot** — one credential per `(normalized origin, slot)` pair,
 * the slot being `human` or `agent:<account>` (see `CredentialSlotSelector`).
 * Never logged or echoed. `oauth` carries a refreshable pair (loopback flow);
 * `agent` is a pasted `olp_` token and `oauth-pasted` a pasted `mcpat_` access
 * token — neither refreshes.
 */
export type Credential =
  | { kind: 'oauth'; accessToken: string; refreshToken: string; expiresAt: number; clientId: string }
  | { kind: 'agent'; accessToken: string }
  | { kind: 'oauth-pasted'; accessToken: string };

/**
 * Which stored credential to address: the human's, or a named agent account's.
 *
 * A credential lives in a **slot** — `human`, or `agent:<account>` with
 * `account` defaulting to `'default'`. The slot is part of the storage key on
 * both backends (keychain account, and the second level of the credential
 * file's `hubs` map), so `human` and `agent:default` on the same origin are
 * distinct entries that never collide, and neither does `agent:ci` with
 * `agent:release`.
 *
 * The discriminator is an **account**, never a "capability" — capabilities are a different
 * axis of the system and the word is reserved.
 */
export type CredentialSlotSelector =
  | { principal: 'human' }
  | { principal: 'agent'; account?: string };

/**
 * The credential file (`~/.owenloop/credentials.json`), v2: origin →
 * slot → credential. `version` is `2`; a file carrying any other version reads
 * as an EMPTY store (see `readCredentialFile`) — that is how entries under the
 * older one-slot-per-origin keying become invisible without any migration code.
 */
export interface CredentialFile {
  version: 2;
  hubs: Record<string, Record<string, Credential>>;
}

/**
 * Legal agent account names. Deliberately conservative — alphanumeric start,
 * then alphanumerics plus `.`/`_`/`-`, 1..64 chars — so an empty, over-long, or
 * exotic name can never reach the keychain or the file key. Widening this later
 * is a two-way door; narrowing it would not be.
 */
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The default agent account when `--as agent` names none. */
const DEFAULT_ACCOUNT = 'default';

/**
 * Resolve a selector to its slot string: `'human'` or `` `agent:${account}` ``.
 *
 * This is the ONE place account defaulting and validation happen — every read,
 * write, and delete path funnels through it, so no call site re-implements the
 * `agent:` concatenation. Throws on an invalid account name, and on `account`
 * supplied alongside `principal: 'human'`: TypeScript's excess-property check
 * does not reliably reject that against a union, so it is a runtime error too
 * rather than a silently ignored argument.
 *
 * `agent:human` cannot collide with `human` by construction — the `agent:`
 * prefix differs — so no extra guard is needed.
 */
export function credentialSlot(sel: CredentialSlotSelector): string {
  if (sel.principal === 'human') {
    if ((sel as { account?: unknown }).account !== undefined) {
      throw new Error("credential slot: `account` is only meaningful with principal 'agent', not 'human'");
    }
    return 'human';
  }
  if (sel.principal !== 'agent') {
    throw new Error(`credential slot: unknown principal '${String((sel as { principal?: unknown }).principal)}'`);
  }
  const account = sel.account ?? DEFAULT_ACCOUNT;
  if (typeof account !== 'string' || !ACCOUNT_RE.test(account)) {
    throw new Error(
      `invalid agent account '${String(account)}' — expected 1-64 chars matching [A-Za-z0-9][A-Za-z0-9._-]*`,
    );
  }
  return `agent:${account}`;
}

/**
 * The keychain SERVICE for a hub origin; the slot is the keychain ACCOUNT.
 * `origin` must already be `normalizeOrigin`d — every call site normalizes
 * first, so SEC-2 (remote plaintext rejected) happens before any keychain or
 * filesystem access.
 */
export function keychainServiceFor(normalizedOrigin: string): string {
  return `owenloop:${normalizedOrigin}`;
}

/**
 * Shape-guard a stored credential value, returning `null` when it is not a
 * well-formed `Credential`. Used on BOTH backends so "a corrupt entry reads as
 * absent" is symmetric: previously the keychain path did an unchecked
 * `JSON.parse(...) as Credential` and the file path validated nothing at all,
 * so a truncated or hand-edited entry could surface as a bogus credential
 * instead of a clean miss.
 */
export function parseCredential(raw: unknown): Credential | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.accessToken !== 'string' || c.accessToken === '') return null;
  if (c.kind === 'agent' || c.kind === 'oauth-pasted') {
    return { kind: c.kind, accessToken: c.accessToken };
  }
  if (c.kind === 'oauth') {
    if (typeof c.refreshToken !== 'string' || c.refreshToken === '') return null;
    if (typeof c.expiresAt !== 'number' || !Number.isFinite(c.expiresAt)) return null;
    if (typeof c.clientId !== 'string' || c.clientId === '') return null;
    return {
      kind: 'oauth',
      accessToken: c.accessToken,
      refreshToken: c.refreshToken,
      expiresAt: c.expiresAt,
      clientId: c.clientId,
    };
  }
  return null;
}

/**
 * The user-level config dir (never the project dir). Derives from the caller's
 * env via the one shared ladder in `config-dir.ts`:
 * `OWENLOOP_CONFIG_DIR` > `$HOME/.owenloop`.
 */
export function configDir(env: Record<string, string | undefined>): string {
  return owenloopConfigDir(env);
}

export function credentialFilePath(env: Record<string, string | undefined>): string {
  return join(configDir(env), 'credentials.json');
}

/**
 * Read the credential file; a missing file is an empty store, not an error.
 *
 * A file whose `version` is not `2` also reads as an EMPTY store — no throw, no
 * migration, no hybrid write. That is how entries under the older
 * one-slot-per-origin keying become invisible (there are no external users, so
 * the documented upgrade step is re-running `login`). Stated deliberately: the
 * next write then replaces such a file wholesale, which is acceptable because
 * its entries are unreachable by design.
 *
 * Genuinely broken JSON, or a `hubs` that is not an object, still throws —
 * "corrupt reads as absent" is about a corrupt ENTRY (see `parseCredential`),
 * not a destroyed file.
 */
export function readCredentialFile(path: string): CredentialFile {
  if (!existsSync(path)) return { version: 2, hubs: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<CredentialFile>;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.hubs !== 'object' || parsed.hubs === null) {
    throw new Error(`malformed credential file at ${path}`);
  }
  if (parsed.version !== 2) return { version: 2, hubs: {} };
  return { version: 2, hubs: parsed.hubs };
}

/**
 * Write `data` to `path` atomically, refusing a symlinked (or directory)
 * destination (SEC-3).
 *
 * 1. `lstat` the destination: if it already exists AND is a symlink, throw a
 *    clear error naming the path rather than clobbering the arbitrary,
 *    possibly-privileged file the link points at. A pre-existing directory is
 *    likewise refused with a named error (instead of a raw ENOTDIR from
 *    rename).
 * 2. Write to a temp file in the SAME directory (same-dir is required — a
 *    cross-filesystem rename is not atomic), then `chmod` the temp to `mode`
 *    BEFORE the rename so the final file never momentarily exists with a lax,
 *    umask-widened mode (preserving the old "re-chmod on every write"
 *    guarantee, now applied to the temp).
 * 3. `rename(tmp, path)` — an atomic replace. On any failure after the temp
 *    exists, best-effort unlink the temp and rethrow.
 *
 * The `lstat` check is a courtesy clear-error, not the security boundary:
 * `rename` replaces the destination inode rather than following it, so even a
 * symlink raced into place between the `lstat` and the `rename` is replaced,
 * never followed — the write can never escape to the link target.
 */
export function writeFileAtomic(path: string, data: string, opts?: { mode?: number }): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error(`refusing to write ${path}: it is a symbolic link`);
  }
  if (existing?.isDirectory()) {
    throw new Error(`refusing to write ${path}: it is a directory`);
  }
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, data, opts?.mode !== undefined ? { mode: opts.mode } : undefined);
    if (opts?.mode !== undefined) chmodSync(tmp, opts.mode);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Write the credential file with strict permissions: dir 0700, file 0600.
 * The file itself is written atomically via `writeFileAtomic` (temp + rename),
 * which also chmods the temp to 0600 before the rename — so the secret is
 * never visible under a laxer mode, even briefly, and a symlinked destination
 * is refused (SEC-3).
 */
export function writeCredentialFile(path: string, file: CredentialFile): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileAtomic(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}

// ---- keychain backend + credential read --------------------------------------

/**
 * An OS keychain backend, keyed by `(service, account)` — the service is
 * `keychainServiceFor(origin)` (`owenloop:<origin>`) and the account is the
 * credential slot (`human` / `agent:<name>`). The pair mirrors macOS
 * `security`'s own `-s`/`-a` arguments. The default implementation (macOS
 * `security` generic passwords) is `defaultKeychain`; tests and embedding hosts
 * inject their own. Never logs or echoes the secret.
 */
export interface Keychain {
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): void;
  delete(service: string, account: string): void;
}

/** Minimal command seam for the macOS `security` adapter. */
export interface MacosSecurityCommand {
  args: string[];
  /** Secret-bearing command input. Never include this value in an error. */
  input?: string;
  captureStdout?: boolean;
}

export type MacosSecurityRunner = (command: MacosSecurityCommand) => string;

export type KeychainAccessErrorReason = 'sandbox-blocked' | 'backend-failed';

/**
 * Typed error thrown when the local Keychain backend cannot be accessed (for
 * example, when a host sandbox blocks macOS Keychain IPC or Keychain files) or
 * fails with a backend error. Always strictly secret-free.
 */
export class KeychainAccessError extends Error {
  readonly reason: KeychainAccessErrorReason;
  readonly operation: string;

  constructor(reason: KeychainAccessErrorReason, operation: string, message: string) {
    super(message);
    this.name = 'KeychainAccessError';
    this.reason = reason;
    this.operation = operation;
  }
}

export type MacosKeychainPathKind = 'dir' | 'file';
export type MacosKeychainPathProbe = (path: string, kind: MacosKeychainPathKind) => void;

export interface MacosKeychainOpts {
  /** Caller-supplied env used to derive `$HOME/Library/Keychains` (never `process.env`). */
  env?: Record<string, string | undefined>;
  /** Injectable filesystem readability probe for hermetic unit tests. */
  probeKeychainPath?: MacosKeychainPathProbe;
}

const runMacosSecurity: MacosSecurityRunner = (command) => {
  if (command.captureStdout === true) {
    return execFileSync('security', command.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  if (command.input === undefined) {
    execFileSync('security', command.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return '';
  }
  execFileSync('security', command.args, {
    input: command.input,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  return '';
};

function macosSecurityStderr(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr === 'string') return stderr;
  if (Buffer.isBuffer(stderr)) return stderr.toString('utf8');
  return '';
}

function isMacosSecuritySubsystemFailure(error: unknown): boolean {
  return macosSecurityStderr(error).includes('SecKeychainSearchCreateFromAttributes');
}

function defaultProbeKeychainPath(path: string, kind: MacosKeychainPathKind): void {
  if (kind === 'dir') {
    readdirSync(path);
    return;
  }
  accessSync(path, fsConstants.R_OK);
}

function isMacosKeychainPathBlocked(
  env: Record<string, string | undefined> | undefined,
  probePath: MacosKeychainPathProbe,
): boolean {
  const rawHome = env?.HOME;
  const home = typeof rawHome === 'string' && rawHome.trim() !== '' ? rawHome : undefined;
  if (home === undefined) return false;
  const keychainsDir = join(home, 'Library', 'Keychains');
  const isPermissionDenied = (err: unknown): boolean => {
    const code = (err as { code?: unknown } | null)?.code;
    return code === 'EPERM' || code === 'EACCES';
  };
  try {
    probePath(keychainsDir, 'dir');
  } catch (err) {
    return isPermissionDenied(err);
  }
  try {
    probePath(join(keychainsDir, 'login.keychain-db'), 'file');
  } catch (err) {
    return isPermissionDenied(err);
  }
  return false;
}

function formatMacosKeychainBlockedMessage(operation: string, origin?: string): string {
  const target = origin ?? '<origin>';
  return (
    `macOS Keychain ${operation} blocked by host sandbox (unable to access macOS Keychain). ` +
    `Use the hosted Remote/Cloud MCP endpoint (${target}/mcp via OAuth), or run ` +
    `\`owenloop login --no-keychain --hub ${target}\` in a terminal and pass \`--no-keychain\` ` +
    `(or set \`OWENLOOP_NO_KEYCHAIN=1\`) to \`owenloop mcp\` to use the 0600 file store.`
  );
}

function macosSecurityFailure(operation: string, error: unknown): never {
  const detail = (error ?? {}) as { status?: unknown; signal?: unknown; code?: unknown };
  if (typeof detail.status === 'number') {
    throw new KeychainAccessError(
      'backend-failed',
      operation,
      `macOS Keychain ${operation} failed: security exited with status ${detail.status}`,
    );
  }
  if (typeof detail.signal === 'string') {
    throw new KeychainAccessError(
      'backend-failed',
      operation,
      `macOS Keychain ${operation} failed: security terminated by signal ${detail.signal}`,
    );
  }
  const code = typeof detail.code === 'string' ? detail.code : 'unknown error';
  throw new KeychainAccessError(
    'backend-failed',
    operation,
    `macOS Keychain ${operation} failed: security could not be run (${code})`,
  );
}

/**
 * Build the macOS generic-password backend around an injectable `security`
 * command runner. Status 44 (`errSecItemNotFound`) means absence only when the
 * macOS Keychain is accessible; when `security` reports a Keychain-subsystem
 * failure (`SecKeychainSearchCreateFromAttributes`) or the Keychain paths under
 * `opts.env.HOME` fail with `EPERM`/`EACCES`, status 44 throws a secret-free
 * `KeychainAccessError('sandbox-blocked', ...)`. Every other exit, signal, or
 * start failure throws a stable, secret-free `KeychainAccessError('backend-failed', ...)`.
 */
export function macosKeychain(runner: MacosSecurityRunner = runMacosSecurity, opts?: MacosKeychainOpts): Keychain {
  const probe = opts?.probeKeychainPath ?? defaultProbeKeychainPath;
  const isSandboxBlocked = (error: unknown): boolean =>
    isMacosSecuritySubsystemFailure(error) || isMacosKeychainPathBlocked(opts?.env, probe);
  return {
    get(service: string, account: string): string | null {
      try {
        const out = runner({
          args: ['find-generic-password', '-s', service, '-a', account, '-w'],
          captureStdout: true,
        });
        return out.replace(/\n$/, '');
      } catch (error) {
        if ((error as { status?: unknown } | null)?.status === 44) {
          if (isSandboxBlocked(error)) {
            throw new KeychainAccessError('sandbox-blocked', 'lookup', formatMacosKeychainBlockedMessage('lookup'));
          }
          return null;
        }
        return macosSecurityFailure('lookup', error);
      }
    },
    set(service: string, account: string, value: string): void {
      // `security -i` reads newline-terminated commands from stdin; the secret
      // rides in that stdin stream (single-quoted), never on this process's argv.
      // `security -i` treats `\` as an escape character even inside single
      // quotes, so backslashes are doubled before quote escaping.
      const sq = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, `'\\''`)}'`;
      const cmd = `add-generic-password -U -s ${sq(service)} -a ${sq(account)} -w ${sq(value)}\n`;
      try {
        runner({ args: ['-i'], input: cmd });
      } catch (error) {
        return macosSecurityFailure('write', error);
      }
    },
    delete(service: string, account: string): void {
      try {
        runner({ args: ['delete-generic-password', '-s', service, '-a', account] });
      } catch (error) {
        if ((error as { status?: unknown } | null)?.status === 44) {
          if (isSandboxBlocked(error)) {
            throw new KeychainAccessError('sandbox-blocked', 'delete', formatMacosKeychainBlockedMessage('delete'));
          }
          return;
        }
        return macosSecurityFailure('delete', error);
      }
    },
  };
}

/**
 * Every locally available Keychain backend, independent of the ordinary-store
 * override. Defensive logout uses this resolver so `OWENLOOP_NO_KEYCHAIN=1`
 * cannot hide a credential that would become authoritative again when the
 * override is removed. An injected backend remains available on every platform;
 * otherwise only macOS has a platform backend.
 */
export function resolveLocalKeychain(
  injected?: Keychain,
  env?: Record<string, string | undefined>,
): Keychain | undefined {
  if (injected !== undefined) return injected;
  if (process.platform !== 'darwin') return undefined;
  return macosKeychain(runMacosSecurity, env === undefined ? undefined : { env });
}

/**
 * The default Keychain selected for ordinary reads and writes. Returns
 * `undefined` off macOS or when `OWENLOOP_NO_KEYCHAIN=1` selects the 0600 file
 * store. Logout deliberately uses `resolveLocalKeychain` instead.
 */
export function defaultKeychain(env: Record<string, string | undefined>): Keychain | undefined {
  if (env.OWENLOOP_NO_KEYCHAIN === '1') return undefined;
  return resolveLocalKeychain(undefined, env);
}

/**
 * The configured external credential command, or `undefined` when it is unset
 * or blank.
 *
 * Configuration is a single environment variable, `OWENLOOP_CREDENTIAL_COMMAND`,
 * read off the caller-supplied `env` record like every other knob in this module
 * (`OWENLOOP_NO_KEYCHAIN`, `OWENLOOP_HUB`, the `*_TIMEOUT_MS` overrides) — never
 * `process.env` directly, so hosts and tests stay hermetic. Explicit config
 * only: there is deliberately no discovery, no scanning for helper binaries, and
 * no implicit default.
 *
 * An all-whitespace value is treated as NOT configured, and that decision is
 * made HERE rather than at each call site, so "is the external backend active?"
 * has exactly one answer.
 */
export function externalCredentialCommand(
  env: Record<string, string | undefined>,
): string | undefined {
  const raw = env.OWENLOOP_CREDENTIAL_COMMAND;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  return raw;
}

/** Request deadline for the external credential command; see `runCredentialCommand`. */
const CREDENTIAL_COMMAND_TIMEOUT_MS = 10_000;

/** Cap on the command's stdout, so a runaway helper cannot exhaust memory. */
const CREDENTIAL_COMMAND_MAX_BUFFER = 1024 * 1024;

function credentialCommandTimeoutMs(env: Record<string, string | undefined>): number {
  const override = Number(env.OWENLOOP_CREDENTIAL_COMMAND_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : CREDENTIAL_COMMAND_TIMEOUT_MS;
}

/**
 * Run the configured external credential command and return the credential it
 * printed. THROWS on every failure — it never returns `null` and never falls
 * through to a store.
 *
 * That asymmetry with the stores is deliberate. In a store a corrupt entry reads
 * as absent (REL-6, see `parseCredential`); from the external command a corrupt
 * result is a hard ERROR, because a configured command is AUTHORITATIVE and a
 * silent miss there is exactly the failure this feature exists to prevent — a
 * half-working helper quietly handing back a stale local key.
 *
 * Invocation contract:
 * - The configured value is a shell command line, run as `/bin/sh -c <command>`,
 *   so a user can write `my-helper --hub prod` or a pipeline.
 * - Context reaches the child through the ENVIRONMENT, never argv, so nothing
 *   has to be shell-quoted into the command string and the secret never rides on
 *   a command line: `OWENLOOP_CREDENTIAL_ORIGIN` (the NORMALIZED origin) and
 *   `OWENLOOP_CREDENTIAL_SLOT` (exactly what `credentialSlot()` returned).
 * - `OWENLOOP_CREDENTIAL_COMMAND` is DELETED from the child's environment. That
 *   deletion is deliberate: a helper that shells back into `owenloop` would
 *   otherwise recurse forever.
 * - stdout must be a JSON object that satisfies `parseCredential` — the same one
 *   guard both stores use, so there is exactly one definition of "a well-formed
 *   credential". A bare token is deliberately NOT accepted; inferring `kind`
 *   would duplicate `login`'s token-kind logic.
 * - stdio is `['ignore', 'pipe', 'inherit']`: the helper's own diagnostics go
 *   straight to the user's stderr and owenloop never captures, stores, or echoes
 *   them (captured stderr could carry the secret into an error message or a
 *   log). stdout is captured and never logged.
 */
function runCredentialCommand(
  command: string,
  env: Record<string, string | undefined>,
  origin: string,
  slot: string,
): Credential {
  // The command string itself came from the user's own config, not a secret
  // store, so naming it is useful. Captured stdout is or contains the SECRET and
  // must never reach an error message.
  const fail = (detail: string): never => {
    throw new Error(`external credential command failed for ${origin} slot \`${slot}\`: ${detail}`);
  };

  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) childEnv[k] = v;
  }
  delete childEnv.OWENLOOP_CREDENTIAL_COMMAND;
  childEnv.OWENLOOP_CREDENTIAL_ORIGIN = origin;
  childEnv.OWENLOOP_CREDENTIAL_SLOT = slot;

  const timeout = credentialCommandTimeoutMs(env);
  let out: string;
  try {
    out = execFileSync('/bin/sh', ['-c', command], {
      encoding: 'utf8',
      env: childEnv,
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout,
      maxBuffer: CREDENTIAL_COMMAND_MAX_BUFFER,
    });
  } catch (e) {
    const err = e as { status?: unknown; signal?: unknown; code?: unknown };
    if (err.code === 'ETIMEDOUT' || (err.status === null && typeof err.signal === 'string')) {
      return fail(`command timed out after ${timeout}ms`);
    }
    if (typeof err.status === 'number') return fail(`command exited with status ${err.status}`);
    // Only the errno CODE is surfaced — it is a fixed token (ENOENT, ENOBUFS,
    // …) that can never carry the child's output.
    return fail(`command could not be run (${typeof err.code === 'string' ? err.code : 'unknown error'})`);
  }

  const trimmed = out.trim();
  if (trimmed === '') return fail('command produced no output');
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    return fail('command produced output that is not JSON');
  }
  const cred = parseCredential(decoded);
  if (cred === null) return fail('command produced a value that is not a well-formed credential');
  return cred;
}

/**
 * Resolve the keychain backend for this env, honoring the hard override:
 * `OWENLOOP_NO_KEYCHAIN=1` forces the file backend (`undefined`) EVEN when a
 * keychain is injected; otherwise the injected backend wins, else the platform
 * default.
 */
export function resolveKeychain(
  env: Record<string, string | undefined>,
  injected?: Keychain,
): Keychain | undefined {
  if (env.OWENLOOP_NO_KEYCHAIN === '1') return undefined;
  return injected ?? defaultKeychain(env);
}

/**
 * The credential backend, decided ONCE from env/config and then used
 * consistently for read and write. Deciding once — rather than per-operation —
 * is the REL-6 fix: the old error-driven fallback let a write land in the file
 * while a later read hit the (absent/stale) keychain, so a credential could
 * shadow itself across backends.
 *
 * Precedence is **external → keychain → file**. Resolving all three here, in one
 * place, is what makes "decided once" and "a configured external command wins
 * over a populated keychain or file entry" the same fact, with no second
 * decision point that could drift.
 */
export type CredentialBackend =
  | { kind: 'external'; command: string }
  | { kind: 'keychain'; kc: Keychain }
  | { kind: 'file' };

/**
 * `OWENLOOP_NO_KEYCHAIN=1` deliberately does NOT affect the external branch: it
 * selects between the two LOCAL stores, and the external command sits in front
 * of both.
 */
export function credentialBackend(
  env: Record<string, string | undefined>,
  injected?: Keychain,
): CredentialBackend {
  const command = externalCredentialCommand(env);
  if (command !== undefined) return { kind: 'external', command };
  const kc = resolveKeychain(env, injected);
  return kc ? { kind: 'keychain', kc } : { kind: 'file' };
}

/**
 * Options for `readStoredCredential`. The slot selector is REQUIRED (it is
 * spread into this type, not optional): the caller must name which principal's
 * credential it wants.
 */
export type ReadStoredCredentialOpts = CredentialSlotSelector & {
  /** Environment to consult (OWENLOOP_NO_KEYCHAIN, HOME). Default: `process.env`. */
  env?: Record<string, string | undefined>;
  /** Injectable keychain backend (tests / embedding hosts). Ignored when OWENLOOP_NO_KEYCHAIN=1. */
  keychain?: Keychain;
};

/**
 * Read the stored hub credential for `origin` **in the named slot** from the
 * chosen backend ONLY — the supported, read-only programmatic surface
 * (owenloop's CredentialReader seam wires to this once released). Secret hygiene
 * is unchanged: this function never logs or echoes the returned credential, and
 * there is deliberately no write/delete companion on the public surface —
 * `login` / `logout` remain the only way to store or remove a credential.
 *
 * `opts` and its `principal` are both required, so a caller can never
 * accidentally read the wrong principal's credential:
 *
 * ```ts
 * readStoredCredential(origin, { principal: 'human' });
 * readStoredCredential(origin, { principal: 'agent' });                 // agent:default
 * readStoredCredential(origin, { principal: 'agent', account: 'ci' });  // agent:ci
 * ```
 *
 * Passing `account` with `principal: 'human'` throws (see `credentialSlot`),
 * because TypeScript's excess-property check does not reliably reject it
 * against a union.
 *
 * `origin` is normalized (idempotent on already-normalized input, so the CLI's
 * pre-normalized callers are unaffected) BEFORE any keychain or filesystem
 * access, so the storage key matches what `login` persisted and an invalid or
 * plaintext-remote origin throws at normalization (SEC-2), exactly as the CLI
 * would.
 *
 * Backend is selected once (`credentialBackend`), with precedence external →
 * keychain → file. A keychain-backed read NEVER falls through to the file (that
 * fallback was the REL-6 shadowing bug), and a corrupt entry reads as absent
 * (`null`) on either store — never as a reason to consult the other. The file
 * backend derives its path from the supplied `env` (HOME),
 * never `process.env` directly, so a caller passing `opts.env` stays hermetic;
 * only the top-level default falls back to `process.env`.
 *
 * **An authoritative backend failure throws instead of returning `null`.** For
 * `OWENLOOP_CREDENTIAL_COMMAND`, a nonzero exit, timeout, empty output, or
 * malformed credential is a loud error naming the origin and slot. For the
 * macOS Keychain, sandbox-blocked status 44 and every other `security` failure
 * throw a stable, secret-free `KeychainAccessError`. Neither backend falls
 * through to a stale file entry.
 */
export function readStoredCredential(origin: string, opts: ReadStoredCredentialOpts): Credential | null {
  const env = opts.env ?? process.env;
  // Normalization runs FIRST, so SEC-2 (plaintext remote origins rejected) and
  // slot validation both apply to the external path too — a bad origin or
  // account never reaches the child process.
  const key = normalizeOrigin(origin);
  const slot = credentialSlot(opts);
  const backend = credentialBackend(env, opts.keychain);
  if (backend.kind === 'external') {
    return runCredentialCommand(backend.command, env, key, slot);
  }
  if (backend.kind === 'keychain') {
    let raw: string | null;
    try {
      raw = backend.kc.get(keychainServiceFor(key), slot);
    } catch (error) {
      if (error instanceof KeychainAccessError && error.reason === 'sandbox-blocked') {
        throw new KeychainAccessError(
          'sandbox-blocked',
          error.operation,
          formatMacosKeychainBlockedMessage(error.operation, key),
        );
      }
      throw error;
    }
    if (!raw) return null;
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return null; // corrupt entry — treat as absent; do NOT consult the file
    }
    return parseCredential(decoded);
  }
  const file = readCredentialFile(credentialFilePath(env));
  return parseCredential(file.hubs[key]?.[slot]);
}

/**
 * Enumerate the hub origins that have a usable `human` credential stored, or
 * `null` when the active backend cannot be enumerated.
 *
 * Callers in `src/cli.ts` share a backend-aware discovery layer, while
 * `src/mcp/serve.ts` consumes this fact directly. Their policies deliberately
 * differ, turning the same three possible results (`null`, `[]`, length>1)
 * into different outcomes:
 *
 * - `resolveAgentHub` (`agent new`, `capability bind|unbind|list`, and
 *   `crew`'s subcommands) — mutating, mint-like commands. Every non-single
 *   result (`null`, `[]`, or length>1) is an immediate `CliError` (exit 2)
 *   naming `--hub <origin>` as the fix. There is no `DEFAULT_HUB` fallback
 *   here at all: silently minting against the production hub while the
 *   operator is logged into a dev hub would mint on the wrong org, and a mint
 *   is not undone by a retry.
 * - `resolveSetupHub` (`setup`, `doctor`) — `null` or `[]` fall back to
 *   `DEFAULT_HUB` with a printed notice so the operator can see what
 *   happened; length>1 is still a `CliError` (exit 2) naming the origins,
 *   because guessing among several logged-in hubs would be silently wrong for
 *   someone who has more than one.
 * - `resolvePublishingHub` (`connect`, `push`, `publish`) — one file-backed
 *   origin is the global fallback; more than one or none is an exit-2 error.
 *   For `null`, and only for `null`, this policy may use the validated
 *   execution-settings `hubOrigin` after checking the requested credential
 *   slot. It never guesses `DEFAULT_HUB`.
 * - `resolveMcpOrigin` (`owenloop mcp`'s origin ladder) — the most lenient:
 *   this is rung 4 of 5, tried only after `--hub`, `OWENLOOP_HUB`, and
 *   `~/.owenloop/config.json` have all had nothing to offer. `null`, `[]`,
 *   and length>1 are ALL just "this rung has nothing to offer either" and
 *   fall through silently to rung 5 (`DEFAULT_HUB`) — there is no error path
 *   left to reach from here.
 *
 * The backend determines whether enumeration is even possible in the first
 * place, independent of which of the three callers is asking:
 *
 * - **file** → the origins in `readCredentialFile(credentialFilePath(env)).hubs`
 *   whose `human` slot parses as a well-formed `Credential` (`parseCredential`).
 *   An origin present only under an `agent:<name>` slot is NOT returned — the
 *   control plane authenticates as the human.
 * - **keychain** → `null`. The `Keychain` interface (get/set/delete by
 *   `(service, account)`) has no list operation — macOS `security` cannot
 *   enumerate the accounts under a service without a keychain-wide dump this
 *   module deliberately does not perform. There is no way to know which origins
 *   have entries, so it returns `null` ("cannot enumerate") rather than a
 *   misleading empty list.
 * - **external** → `null`, for the same reason: the command answers a single
 *   `(origin, slot)` query; it has no listing contract.
 *
 * This function only reports the fact (and the backend-level reason behind
 * it); it never decides the outcome — that is each caller's job, per the list
 * above. It never logs or echoes any credential; only the origin KEYS (never
 * secrets) are returned.
 *
 * `env`/`keychain` are threaded exactly as `readStoredCredential` threads them,
 * so a caller passing a fixture `env` stays hermetic.
 */
export function listStoredHubOrigins(
  env: Record<string, string | undefined>,
  keychain?: Keychain,
): string[] | null {
  const backend = credentialBackend(env, keychain);
  if (backend.kind !== 'file') return null;
  const file = readCredentialFile(credentialFilePath(env));
  const origins: string[] = [];
  for (const [origin, slots] of Object.entries(file.hubs)) {
    if (parseCredential(slots?.['human']) !== null) origins.push(origin);
  }
  return origins;
}

// ---- project → hub binding (.owenloop/hub.json) ------------------------------

/**
 * `.owenloop/hub.json` — written by `connect`. Safe to commit: contains no
 * secrets, only the bound hub origin. Purely a binding — `push` diffs against
 * server truth (`GET /api/workflows`), so there is no client-side ledger to
 * carry here.
 */
export interface HubBinding {
  version: 1;
  hub: string;
}

export function hubBindingPath(cwd: string): string {
  return join(cwd, '.owenloop', 'hub.json');
}

/**
 * Read `.owenloop/hub.json`; a missing file is `null` (project not bound
 * yet). A file written by a pre-server-diff CLI may still carry a `pushed`
 * key (the old push ledger) — it parses fine and the key is silently
 * ignored; the next `connect` rewrite drops it.
 */
export function readHubBinding(path: string): HubBinding | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as HubBinding;
  if (!parsed || typeof parsed.hub !== 'string') {
    throw new Error(`malformed hub binding at ${path}`);
  }
  return { version: 1, hub: parsed.hub };
}

export function writeHubBinding(path: string, binding: HubBinding): void {
  // Refuse a symlinked `.owenloop` parent (SEC-3, parent-directory half): a
  // hostile checkout can ship `.owenloop -> /elsewhere` to redirect this write
  // outside the project. Unconditional — this function only ever writes the
  // project binding, so there is no operator-supplied override to honor.
  mkdirRefusingSymlink(dirname(path));
  // Atomic + symlink-refusing on the FILE (SEC-3). Default mode — hub.json
  // carries no secrets and is deliberately committable.
  writeFileAtomic(path, `${JSON.stringify(binding, null, 2)}\n`);
}

// ---- push candidates + server diff --------------------------------------------

/** A local def selected for a push, with its server-canonical content hash and raw source yaml. */
export interface DefPushCandidate {
  name: string;
  hash: string;
  yaml: string;
}

/** One entry from `GET /api/workflows`'s `workflows` array. */
export interface WorkflowSummary {
  name: string;
  hash: string;
  version?: number;
}

export interface ServerDiff<T extends { name: string; hash: string }> {
  toPush: (T & { status: 'new' | 'changed' })[];
  unchanged: T[];
}

/**
 * Partition selected defs into those that need pushing vs. those already
 * up-to-date, purely from the server's own `hash` for each name (from
 * `GET /api/workflows`, via `parseWorkflowList`): a name absent from the
 * server is `new`; present with a different (or missing) hash is `changed`;
 * present with an equal hash is `unchanged` (skipped — no request sent).
 *
 * `force` pushes every candidate regardless of hash — labeled `new` when the
 * server has no entry for it, `changed` otherwise (even when the hash is
 * equal: force means "send it", and the label should still read true).
 *
 * Server names with no local counterpart are ignored (this is a push, not a
 * sync — the CLI never deletes or reports on hub-only defs).
 */
export function computeServerDiff<T extends { name: string; hash: string }>(
  candidates: T[],
  server: Map<string, WorkflowSummary>,
  force: boolean,
): ServerDiff<T> {
  const toPush: (T & { status: 'new' | 'changed' })[] = [];
  const unchanged: T[] = [];
  for (const c of candidates) {
    const remote = server.get(c.name);
    const status: 'new' | 'changed' = remote === undefined ? 'new' : 'changed';
    if (force) {
      toPush.push({ ...c, status });
    } else if (remote === undefined) {
      toPush.push({ ...c, status: 'new' });
    } else if (remote.hash !== c.hash) {
      toPush.push({ ...c, status: 'changed' });
    } else {
      unchanged.push(c);
    }
  }
  return { toPush, unchanged };
}

// ---- API response shape guards ----------------------------------------------

/**
 * One line of the hub's capability publish report — what the org's capability
 * vocabulary looks like for the def that was just published, computed hub-side
 * AFTER the write transaction.
 *
 * Mirrors `owenloop-service`'s `CapabilityPublishReportEntry`
 * (`packages/hub-core/src/capability-publish-report.ts`). It is a WIRE shape
 * read from the hub, not a local model: the hub verb is the enforcement of
 * record and this is the client's narrowed copy of it.
 *
 * `authored` is emitted by the hub ONLY when a mapping changed the def author's
 * spelling into a different org name (identity mappings are dropped by the
 * hub's resolver), so its PRESENCE is a reliable signal that a non-identity
 * mapping already exists for that authored name.
 */
export interface CapabilityPublishReportEntry {
  /** The ORG name — what an operator would type into `capability bind`. */
  capability: string;
  /** The def author's spelling, present ONLY when a mapping changed it. */
  authored?: string;
  status: 'new' | 'shared' | 'bound';
  /** `bound` only: the NAMES of the crews serving it today, sorted. */
  crews?: string[];
  /** Other def names resolving to this same org name, sorted. Present for
   *  `shared`, and also alongside `bound` when both facts hold. */
  sharedWith?: string[];
}

/** Success shape of `POST /api/create_workflow`. */
export interface CreateWorkflowOk {
  ok: true;
  name: string;
  version: number;
  hash: string;
  /** `true` when the posted content's hash equals the latest stored version
   *  (server-side idempotent no-op) — no new version was minted. */
  unchanged?: boolean;
  /**
   * The org capability vocabulary this def resolves to, as the hub computed it.
   *
   * `undefined` and `[]` are DIFFERENT answers and are deliberately kept apart:
   * `undefined` is a hub older than the report (it sent no field at all), while
   * `[]` is a current hub saying "this def authors no capabilities". A hub that
   * sends the field sends it on every `ok:true` branch, the `unchanged:true`
   * no-op included, so the distinction is reliable.
   */
  capabilityReport?: CapabilityPublishReportEntry[];
}

/**
 * `POST /api/create_workflow` returns HTTP 200 with `{ok:false,error}` on a
 * def-parse failure (engine-version skew is the realistic cause) — so a 200 is
 * NOT sufficient; the body's `ok` must be inspected. Returns the parsed error
 * text (verbatim) when the reply is a failure, or `null` when it is a success.
 */
export function createWorkflowError(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return 'unexpected response shape (not an object)';
  const b = body as Record<string, unknown>;
  if (b.ok === true) return null;
  const err = typeof b.error === 'string' ? b.error : 'unknown error';
  return err;
}

/**
 * Narrow a create_workflow success body to its typed shape (after
 * `createWorkflowError` returns null), validating STRICTLY (REL-9): a 2xx with
 * `ok:true` is not enough — the identity fields must be present, well-typed, and
 * consistent with the def that was pushed, or the "success" is a malformed
 * response and must be treated as a failure, not silently coerced to defaults.
 *
 * - `name` must be a string equal to `expectedName` (the pushed def's name) —
 *   a mismatch means the server acknowledged the wrong workflow.
 * - `version` must be a positive integer (the server mints versions from 1).
 * - `hash` must be a non-empty string. Presence and type only: it is NOT
 *   required to equal the locally computed `hashDefForHub`, because engine
 *   drift between CLI and hub legitimately produces differing hashes (see
 *   `hashDefForHub`'s doc comment).
 * - `unchanged: true` passes through as an idempotent no-op, validated by the
 *   same field rules.
 *
 * Throws a descriptive `Error` (mirroring `asWhoami`'s throw-on-malformed style)
 * on any violation; the caller records it as a per-def failure.
 */
export function asCreateWorkflowOk(body: unknown, expectedName: string): CreateWorkflowOk {
  if (typeof body !== 'object' || body === null) {
    throw new Error('create_workflow: malformed success response — not an object');
  }
  const b = body as Record<string, unknown>;
  if (typeof b.name !== 'string') {
    throw new Error('create_workflow: malformed success response — missing string name');
  }
  if (b.name !== expectedName) {
    throw new Error(
      `create_workflow: malformed success response — name '${b.name}' does not match pushed def '${expectedName}'`,
    );
  }
  if (typeof b.version !== 'number' || !Number.isInteger(b.version) || b.version < 1) {
    throw new Error('create_workflow: malformed success response — version must be a positive integer');
  }
  if (typeof b.hash !== 'string' || b.hash === '') {
    throw new Error('create_workflow: malformed success response — missing non-empty hash');
  }
  const out: CreateWorkflowOk = { ok: true, name: b.name, version: b.version, hash: b.hash };
  if (b.unchanged === true) out.unchanged = true;
  if (b.capabilityReport !== undefined) {
    out.capabilityReport = asCapabilityPublishReport(b.capabilityReport, 'create_workflow: malformed success response');
  }
  return out;
}

/**
 * Narrow a `capabilityReport` payload to typed entries, or throw.
 *
 * Called ONLY when the field is present: an ABSENT field is a hub older than
 * the report and must stay `undefined` rather than fail the push (see
 * `CreateWorkflowOk.capabilityReport`). A PRESENT field, on the other hand, is
 * validated strictly (REL-9) — a malformed report is a malformed response, not
 * something to coerce to a default.
 *
 * Unknown extra fields on an entry are IGNORED, not rejected: the hub may add
 * facts to the report and an older CLI must keep pushing.
 *
 * Every message names the offending FIELD and INDEX only, never a body value.
 */
function asCapabilityPublishReport(value: unknown, prefix: string): CapabilityPublishReportEntry[] {
  if (!Array.isArray(value)) {
    throw new Error(`${prefix} — capabilityReport is not an array`);
  }
  return value.map((raw, i) => {
    const where = `capabilityReport[${i}]`;
    if (typeof raw !== 'object' || raw === null) {
      throw new Error(`${prefix} — ${where} is not an object`);
    }
    const e = raw as Record<string, unknown>;
    if (typeof e.capability !== 'string' || e.capability === '') {
      throw new Error(`${prefix} — ${where} missing non-empty string capability`);
    }
    if (e.status !== 'new' && e.status !== 'shared' && e.status !== 'bound') {
      throw new Error(`${prefix} — ${where} status must be one of new, shared, bound`);
    }
    const entry: CapabilityPublishReportEntry = { capability: e.capability, status: e.status };
    if (e.authored !== undefined) {
      if (typeof e.authored !== 'string' || e.authored === '') {
        throw new Error(`${prefix} — ${where} authored must be a non-empty string when present`);
      }
      entry.authored = e.authored;
    }
    for (const field of ['crews', 'sharedWith'] as const) {
      const list = e[field];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || v === '')) {
        throw new Error(`${prefix} — ${where} ${field} must be an array of non-empty strings when present`);
      }
      entry[field] = list as string[];
    }
    return entry;
  });
}

/**
 * The one human line a pusher reads after `owenloop push` / `owenloop install`.
 *
 * Deliberately a COPY of the hub's `capabilityPublishReportText`, not an import
 * of it: the CLI does not depend on `owenloop-service`, and the wire contract
 * that binds the two is the ENTRY SHAPE above, not the sentence. Empty string
 * for a def that authors no capabilities, so the caller appends nothing rather
 * than a dangling header.
 *
 * `authored → capability` whenever the hub reported an `authored` spelling —
 * that arrow is how an operator sees a mapping took effect.
 *
 * Goes to STDERR. Stdout is the machine JSON.
 */
export function capabilityPublishReportText(entries: CapabilityPublishReportEntry[]): string {
  if (entries.length === 0) return '';
  const parts = entries.map((entry) => {
    const name = entry.authored === undefined ? entry.capability : `${entry.authored} → ${entry.capability}`;
    if (entry.status === 'bound') return `${name}: bound (${(entry.crews ?? []).join(', ')})`;
    if (entry.status === 'shared') return `${name}: shared with ${(entry.sharedWith ?? []).join(', ')}`;
    return `${name}: new — nothing serves it yet`;
  });
  return `Capabilities — ${parts.join('; ')}.`;
}

/**
 * Narrow `GET /api/capability_mappings`'s 200 body to a plain `authored → org`
 * record. An EMPTY result is valid — that is "this def has no recorded
 * mapping", not an error.
 *
 * TWO BODY SHAPES ARE ACCEPTED, because the shipped hub and this CLI arrived at
 * the endpoint from opposite ends:
 *
 *  - `{ mappings: { <authored>: <org>, … } }` — the compact map this module
 *    originally proposed. One def, one function from authored name.
 *  - `{ mappings: [ { defName, authored, target, … }, … ] }` — the ROW ARRAY
 *    `owenloop-service` ships, whose read is a console listing that may span
 *    every def and carries provenance columns this caller does not need.
 *
 * Both collapse to the same record. Tolerating both is deliberate and is not
 * temporary compatibility scaffolding: the row array is the hub's answer to a
 * broader question (`what has this org remapped, anywhere`) and will keep its
 * shape, while an older hub that only ever spoke the compact map must not start
 * failing. A caller reading one def passes `defName` so a hub that ignores the
 * `?def=` filter cannot fold another def's rows into the answer — the array
 * carries `defName` precisely so that check is possible.
 *
 * Neither shape's VALUES are ever echoed in an error, only the position.
 */
export function asCapabilityMappings(body: unknown, defName?: string): Record<string, string> {
  const prefix = 'capability_mappings: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const raw = (body as Record<string, unknown>).mappings;
  if (Array.isArray(raw)) return capabilityMappingsFromRows(raw, prefix, defName);
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`${prefix} — expected a \`mappings\` object or array`);
  }
  const out: Record<string, string> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  for (let i = 0; i < entries.length; i++) {
    const [authored, target] = entries[i]!;
    if (authored === '') {
      throw new Error(`${prefix} — mappings[${i}] has an empty authored key`);
    }
    if (typeof target !== 'string' || target === '') {
      throw new Error(`${prefix} — mappings[${i}] must map to a non-empty string`);
    }
    out[authored] = target;
  }
  return out;
}

/**
 * The row-array half of `asCapabilityMappings`.
 *
 * A row whose `defName` is a string naming a DIFFERENT def is SKIPPED, not
 * rejected: an unfiltered listing is a well-formed answer to a filtered
 * question, just a broader one, and refusing it would fail a correct hub. A row
 * carrying no `defName` at all is kept — only a positive mismatch excludes.
 *
 * A LATER ROW WINS over an earlier one for the same authored name. The hub keys
 * this table `(def_name, authored)`, so within one def a duplicate cannot
 * happen; across defs the `defName` filter above is what separates them. This
 * rule therefore only ever settles a body that already contradicts itself, and
 * settling it deterministically beats throwing.
 */
function capabilityMappingsFromRows(
  rows: unknown[],
  prefix: string,
  defName: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new Error(`${prefix} — mappings[${i}] is not an object`);
    }
    const r = row as Record<string, unknown>;
    if (defName !== undefined && typeof r.defName === 'string' && r.defName !== defName) continue;
    if (typeof r.authored !== 'string' || r.authored === '') {
      throw new Error(`${prefix} — mappings[${i}] has no non-empty \`authored\``);
    }
    if (typeof r.target !== 'string' || r.target === '') {
      throw new Error(`${prefix} — mappings[${i}] has no non-empty \`target\``);
    }
    out[r.authored] = r.target;
  }
  return out;
}

/**
 * Identity returned by `GET /api/whoami` (bearer auth, no RBAC verb — a 200
 * proves the credential authenticates, not that it carries any particular
 * scope; `tokenStatus` is always `'active'` over the wire because a
 * revoked/unknown/disabled credential 401s in auth middleware before the
 * handler runs, so it is deliberately not carried here — branch on the HTTP
 * status, never on a `tokenStatus` field).
 */
export interface WhoamiIdentity {
  orgId: string;
  orgName: string;
  actor: { id: string; kind: string; role: string };
  authMethod: string;
  email?: string;
}

/** Narrow a `GET /api/whoami` 200 body to its typed shape. Throws on a malformed body. */
export function asWhoami(body: unknown): WhoamiIdentity {
  if (typeof body !== 'object' || body === null) throw new Error('whoami: unexpected response shape (not an object)');
  const b = body as Record<string, unknown>;
  if (typeof b.orgId !== 'string') throw new Error('whoami: response missing string orgId');
  const rawActor = (typeof b.actor === 'object' && b.actor !== null ? b.actor : {}) as Record<string, unknown>;
  const identity: WhoamiIdentity = {
    orgId: b.orgId,
    orgName: typeof b.orgName === 'string' ? b.orgName : '',
    actor: {
      id: typeof rawActor.id === 'string' ? rawActor.id : '',
      kind: typeof rawActor.kind === 'string' ? rawActor.kind : '',
      role: typeof rawActor.role === 'string' ? rawActor.role : '',
    },
    authMethod: typeof b.authMethod === 'string' ? b.authMethod : '',
  };
  if (typeof b.email === 'string') identity.email = b.email;
  return identity;
}

/**
 * Success shape of `POST /api/mint_agent_token` — the fields a caller is allowed
 * to keep. Deliberately a WHITELIST: the real 200 body also carries a `text`
 * field whose value CONTAINS the one-time `olp_` plaintext token ("Store this
 * secret now …\n<olp_…>"), so a caller must never spread the raw body — it must
 * build its result from these named fields only.
 *
 * `token` is the plaintext secret. It rides this typed shape exactly ONE hop:
 * from `asMintAgentTokenOk`'s caller into `storeCredential`. It is never logged,
 * printed, or embedded in an error — see `mintAgentCredential` (credentials.ts)
 * and the identity model's §6 "rule of gates".
 */
export interface MintAgentTokenOk {
  /** Token id — a non-secret revocation handle, safe to print. */
  id: string;
  /** The one-time `olp_` plaintext. SECRET — store-only, never echoed. */
  token: string;
  /** The minted agent's id — a non-secret handle, safe to print. */
  agentId: string;
  /** Resolved crew NAMES the token was granted on — non-secret. */
  crews: string[];
}

/**
 * Narrow a `POST /api/mint_agent_token` 200 body to its typed success shape,
 * validating STRICTLY (mirrors `asWhoami`/`asCreateWorkflowOk`'s throw-on-
 * malformed style): a 2xx is not enough — the identity fields must be present
 * and well-typed, or the "success" is a malformed response and must be treated
 * as a failure rather than silently coerced.
 *
 * **Token hygiene (load-bearing):** every error message names the offending
 * FIELD only — it never echoes a field VALUE. A malformed body could still carry
 * the `olp_` plaintext (in `text`, or in a mistyped `token`), so echoing values
 * here would be the exact leak §6 forbids. `id`/`agentId` must be non-empty
 * strings; `token` a non-empty string starting `olp_`; `crews` an array of
 * strings (empty allowed defensively — the server always resolves at least one,
 * but the client does not depend on that to stay leak-safe).
 */
export function asMintAgentTokenOk(body: unknown): MintAgentTokenOk {
  if (typeof body !== 'object' || body === null) {
    throw new Error('mint_agent_token: malformed success response — not an object');
  }
  const b = body as Record<string, unknown>;
  if (typeof b.id !== 'string' || b.id === '') {
    throw new Error('mint_agent_token: malformed success response — missing non-empty string id');
  }
  if (typeof b.agentId !== 'string' || b.agentId === '') {
    throw new Error('mint_agent_token: malformed success response — missing non-empty string agentId');
  }
  if (typeof b.token !== 'string' || b.token === '') {
    throw new Error('mint_agent_token: malformed success response — missing non-empty string token');
  }
  if (!b.token.startsWith('olp_')) {
    throw new Error('mint_agent_token: malformed success response — token is not an olp_ token');
  }
  if (!Array.isArray(b.crews) || b.crews.some((p) => typeof p !== 'string')) {
    throw new Error('mint_agent_token: malformed success response — crews must be an array of strings');
  }
  return { id: b.id, token: b.token, agentId: b.agentId, crews: b.crews as string[] };
}

/**
 * One Scoped Identity as `GET /api/agent_identities` reports it — the fields the
 * setup converger and the doctor probe consult. The row is non-secret: it names
 * agents and their crews, never a token.
 *
 * `lastContactAt` is identity-level (overwritten on EVERY authenticated contact,
 * `olp_` or `mcpat_`). `lastUsedAt` is the edge-computed max over the identity's
 * `agent`-kind tokens INCLUDING revoked ones — it deliberately survives a rekey.
 * Both are epoch-ms or `null`; the succession UI shows `max(non-null of the two)`
 * (see `lastActiveMs`). `disabled` gates whether the identity is a live
 * succession candidate.
 */
export interface AgentIdentitySummary {
  id: string;
  name: string;
  disabled: boolean;
  crews: string[];
  lastContactAt: number | null;
  lastUsedAt: number | null;
}

/**
 * Narrow `GET /api/agent_identities`'s 200 body (`{identities: [...]}`) to a
 * typed array. Throws on a malformed body (missing `identities` array, or a row
 * missing `id`/`name`). Non-secret shape — the rows carry no token — so errors
 * may name indices/fields freely. `lastContactAt`/`lastUsedAt` tolerate `null`
 * or absence (→ `null`) but reject a present non-number; `crews` defaults to an
 * empty array when absent, rejects a present non-array-of-strings; `disabled`
 * defaults to `false`.
 */
export function asAgentIdentities(body: unknown): AgentIdentitySummary[] {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).identities)) {
    throw new Error('agent_identities: malformed response — expected an `identities` array');
  }
  const list = (body as Record<string, unknown>).identities as unknown[];
  return list.map((entry, i) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new Error(`agent_identities: malformed response — identities[${i}] is not an object`);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== 'string' || e.id === '') {
      throw new Error(`agent_identities: malformed response — identities[${i}] missing non-empty string id`);
    }
    if (typeof e.name !== 'string' || e.name === '') {
      throw new Error(`agent_identities: malformed response — identities[${i}] missing non-empty string name`);
    }
    const epochOrNull = (v: unknown, field: string): number | null => {
      if (v === undefined || v === null) return null;
      if (typeof v !== 'number') throw new Error(`agent_identities: malformed response — identities[${i}].${field} must be a number or null`);
      return v;
    };
    let crews: string[] = [];
    if (e.crews !== undefined) {
      if (!Array.isArray(e.crews) || e.crews.some((p) => typeof p !== 'string')) {
        throw new Error(`agent_identities: malformed response — identities[${i}].crews must be an array of strings`);
      }
      crews = e.crews as string[];
    }
    return {
      id: e.id,
      name: e.name,
      disabled: e.disabled === true,
      crews,
      lastContactAt: epochOrNull(e.lastContactAt, 'lastContactAt'),
      lastUsedAt: epochOrNull(e.lastUsedAt, 'lastUsedAt'),
    };
  });
}

/**
 * One **capability route** as the hub reports it — an org-scoped row mapping a
 * workflow-def `capabilities:` entry to a crew. Unrelated to `HubBinding` above, which
 * is this project directory's route to a hub (`owenloop connect`); every
 * symbol in this family is `CapabilityRoute`-prefixed to keep the two apart.
 *
 * One row is ONE `(capability, crew)` PAIR, and a capability may bind MANY crews — so a
 * single capability appears as MANY rows and nothing may key a collection on `capability`.
 *
 * `crewName` is `string | null`. A `null` name IS the **dangling route** case:
 * the bound crew row was deleted, so the hub has no name left to resolve
 * (`manage-capability-routes.ts`'s `toWire`). A dangling route routes nothing and
 * never widens access, and it is deliberately SURFACED rather than filtered out —
 * seeing the row is exactly what tells an operator there is something to clean up.
 *
 * Non-secret: the row names a capability, a crew, and who created it — never a token.
 */
export interface CapabilityRouteWire {
  capability: string;
  crewId: string;
  crewName: string | null;
  createdBy: string;
  createdAt: number;
  /** Route scope: a string for a scoped route, `null` for an org-wide one (absent on the wire reads as `null`). */
  scope: string | null;
}

/**
 * Narrow an optional hub `scope` field leniently: absent or `null` is `null` (org-wide), because a
 * hub without scope support only has org-wide routes. Anything else must be a non-empty string;
 * the error names the field only, never the value.
 */
function asCapabilityRouteScope(value: unknown, message: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value === '') throw new Error(message);
  return value;
}

/**
 * `POST /api/add_capability_route`'s 200 body, narrowed.
 *
 * THE FIELD NAMES ARE THE HUB'S, NOT THIS CLI'S. The hub verb
 * (`hub-core/src/verbs/manage-capability-routes.ts`) returns `binding`,
 * `alreadyBound` and `boundCrewCount`; it does NOT return `route`,
 * `alreadyRouted` or `routedCrewCount`, which is what this narrower demanded
 * until now — so `capability bind` failed against every live hub with
 * `malformed success response — missing route`. Both repos migrated their
 * routing vocabulary on the same day and disagreed on the payload names. The
 * hub is the server of record, so the client mirrors it verbatim: an operator
 * correlating stdout against the hub's audit log never has to translate.
 *
 * NESTED exactly as the wire nests it: the row lives under `binding`, while
 * `alreadyBound` and `boundCrewCount` live at the BODY's top level. A flat
 * interface would blur where each field actually sits.
 *
 * - `alreadyBound` — was this exact `(capability, crew)` pair already present? The add
 *   is ADDITIVE and idempotent per pair, so a repeat is a 200 no-op, not an
 *   error, and `binding.createdBy`/`createdAt` then echo the ORIGINAL row.
 * - `boundCrewCount` — how many **LIVE** crews the capability binds AFTER the write. A
 *   route whose crew row was deleted routes nothing and is not counted.
 */
export interface CapabilityRouteAddedWire {
  binding: CapabilityRouteWire;
  alreadyBound: boolean;
  boundCrewCount: number;
}

/**
 * Validate the common `CapabilityRouteWire` fields on one row. `prefix` is the
 * endpoint-qualified lead-in the caller wants (e.g.
 * `add_capability_route: malformed success response`) and `where` names the
 * offending position (`binding`, or `bindings[2]`) — a FIELD/INDEX name only,
 * never a value.
 *
 * `crewName` is validated LENIENTLY here, unlike the other four fields: absent or
 * `null` both yield `null`, because `null` is the hub's own answer for a dangling
 * route. A caller that additionally KNOWS its crew is live (`asCapabilityRouteAdded`
 * resolves by name) layers its own non-null check on top of this shared call.
 */
function asCapabilityRouteRow(entry: unknown, prefix: string, where: string): CapabilityRouteWire {
  if (typeof entry !== 'object' || entry === null) {
    throw new Error(`${prefix} — ${where} is not an object`);
  }
  const e = entry as Record<string, unknown>;
  for (const field of ['capability', 'crewId', 'createdBy'] as const) {
    if (typeof e[field] !== 'string' || e[field] === '') {
      throw new Error(`${prefix} — ${where} missing non-empty string ${field}`);
    }
  }
  if (typeof e.createdAt !== 'number') {
    throw new Error(`${prefix} — ${where} missing number createdAt`);
  }
  // Lenient exactly like `asCrewRow`'s `ownerMemberId`: absent or null both mean
  // "no name to report" — here, a DANGLING route whose crew row is gone.
  let crewName: string | null = null;
  if (e.crewName !== undefined && e.crewName !== null) {
    if (typeof e.crewName !== 'string' || e.crewName === '') {
      throw new Error(`${prefix} — ${where} crewName must be a non-empty string or null`);
    }
    crewName = e.crewName;
  }
  const scope = asCapabilityRouteScope(e.scope, `${prefix} — ${where} scope must be a non-empty string or null`);
  return {
    capability: e.capability as string,
    crewId: e.crewId as string,
    crewName,
    createdBy: e.createdBy as string,
    createdAt: e.createdAt,
    scope,
  };
}

/**
 * Narrow `POST /api/add_capability_route`'s 200 body
 * (`{ text, binding, alreadyBound, boundCrewCount }`). Throws on anything
 * malformed, naming the offending FIELD only — same discipline as
 * `asAgentIdentities`, so no body value is echoed.
 *
 * `binding.crewName` is required to be a NON-NULL non-empty string here, on top
 * of `asCapabilityRouteRow`'s lenient check. That is not a contradiction: an add
 * resolves its crew BY NAME, so the crew is live by construction and a `null`
 * name in THIS response is genuinely malformed — whereas a `null` name in a
 * `capability_routes` row is the legitimate dangling-route case. Layering a
 * call-site-specific check on top of the shared row call is the established
 * shape in this family, not a new pattern.
 */
export function asCapabilityRouteAdded(body: unknown): CapabilityRouteAddedWire {
  const prefix = 'add_capability_route: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (b.binding === undefined) {
    throw new Error(`${prefix} — missing binding`);
  }
  const binding = asCapabilityRouteRow(b.binding, prefix, 'binding');
  if (binding.crewName === null) {
    throw new Error(`${prefix} — binding missing non-empty string crewName`);
  }
  if (typeof b.alreadyBound !== 'boolean') {
    throw new Error(`${prefix} — missing boolean alreadyBound`);
  }
  if (typeof b.boundCrewCount !== 'number') {
    throw new Error(`${prefix} — missing number boundCrewCount`);
  }
  return { binding, alreadyBound: b.alreadyBound, boundCrewCount: b.boundCrewCount };
}

/**
 * Which routing tier still has live routes for this capability after a
 * `POST /api/remove_capability_route` call (`owenloop-service@dc01bb51`):
 *   - `'scoped'` — at least one live route remains in the requested scope;
 *   - `'org'`    — org-tier routes remain (including fallback after removing the last scoped route);
 *   - `'none'`   — no live routes remain in any tier (the capability is parked).
 */
export type CapabilityRouteRemainingTier = 'scoped' | 'org' | 'none';

/**
 * Narrow `POST /api/remove_capability_route`'s 200 body
 * (`{ text, capability, crewId, removed, remainingTier, remainingCrewIds }`).
 *
 * `remove_capability_route` (`owenloop-service@dc01bb51`) does NOT echo a `scope`
 * field — instead it returns `remainingTier` (`'scoped' | 'org' | 'none'`).
 * When `remainingTier` is absent (`undefined`), it reads leniently as `null` for
 * unscoped calls against pre-scope hubs; when present (including explicit `null`,
 * `''`, numbers, or unknown strings) it must be one of the three valid tier names.
 *
 * `removed` must be a BOOLEAN — this guard is how the CLI proves the 2xx really
 * was the remove verb's answer. BOTH boolean values are valid, deliberate hub
 * responses:
 *   - `true`  — the `(capability, crew)` pair was bound and is now removed;
 *   - `false` — the pair was never bound, so there was nothing to do. The hub
 *     answers this with a 200, never a 404 (the `removeCrewMember` `{existed}`
 *     house pattern), and that tolerance is what makes `capability unbind` idempotent.
 *
 * `crewId` is LENIENT (absent or `null` both yield `null`) because `null` is a
 * real hub output, not a defect: `manage-capability-routes.ts` resolves it as
 * `namedCrew?.id ?? thisCapabilityRows.find(...)?.crewId ?? null`, so it is `null`
 * on exactly the tolerant `removed: false` path where the argument matched
 * neither a live crew name nor one of this capability's own route rows. Requiring a
 * non-empty string here would throw on a normal success.
 *
 * `remainingCrewIds` is deliberately NOT lenient — it must be PRESENT and an
 * array of non-empty strings. The asymmetry is the point: for a nullable name,
 * the lenient default (`null`) is the SAFE reading, but defaulting an absent
 * `remainingCrewIds` to `[]` would assert "this capability is now PARKED" — the
 * alarming reading, and exactly the signal an operator acts on — off a malformed
 * body. It lists LIVE crews only, so `[]` genuinely means zero live routes
 * remain (which can happen while a dangling row survives, since such a row routes
 * nothing).
 *
 * The stdout shape built from this is documented in `docs/cli.md`'s
 * "Printed JSON" table under capability routes.
 */
export function asCapabilityRouteRemoved(
  body: unknown,
): {
  capability: string;
  crewId: string | null;
  removed: boolean;
  remainingTier: CapabilityRouteRemainingTier | null;
  remainingCrewIds: string[];
} {
  const prefix = 'remove_capability_route: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (typeof b.removed !== 'boolean') {
    throw new Error(`${prefix} — missing boolean removed`);
  }
  if (typeof b.capability !== 'string' || b.capability === '') {
    throw new Error(`${prefix} — missing non-empty string capability`);
  }
  let crewId: string | null = null;
  if (b.crewId !== undefined && b.crewId !== null) {
    if (typeof b.crewId !== 'string' || b.crewId === '') {
      throw new Error(`${prefix} — crewId must be a non-empty string or null`);
    }
    crewId = b.crewId;
  }
  let remainingTier: CapabilityRouteRemainingTier | null = null;
  if (b.remainingTier !== undefined) {
    if (b.remainingTier !== 'scoped' && b.remainingTier !== 'org' && b.remainingTier !== 'none') {
      throw new Error(`${prefix} — remainingTier must be one of 'scoped', 'org', or 'none'`);
    }
    remainingTier = b.remainingTier;
  }
  if (!Array.isArray(b.remainingCrewIds)) {
    throw new Error(`${prefix} — missing array remainingCrewIds`);
  }
  const remainingCrewIds = (b.remainingCrewIds as unknown[]).map((entry, i) => {
    if (typeof entry !== 'string' || entry === '') {
      throw new Error(`${prefix} — remainingCrewIds[${i}] is not a non-empty string`);
    }
    return entry;
  });
  return { capability: b.capability, crewId, removed: b.removed, remainingTier, remainingCrewIds };
}

/**
 * Narrow `GET /api/capability_routes`'s 200 body (`{ text, bindings: [...] }`) to a
 * typed array. An EMPTY array is valid — that is the "this org has no routes
 * yet" case, not an error.
 *
 * THE ARRAY KEY IS `bindings`, WHICH IS THE HUB'S NAME — the endpoint PATH is
 * `capability_routes` but its payload key is not. This narrower demanded
 * `routes` until now, so `capability list` failed against every live hub with
 * `malformed response — expected a \`routes\` array` even on a perfectly good
 * 200. See `CapabilityRouteAddedWire` for why the client mirrors the hub.
 *
 * Rows are plain `CapabilityRouteWire`, ONE per `(capability, crew)` pair ordered by
 * `capability, crew_id`, so a capability bound to many crews yields MANY rows — the array
 * is forwarded as-is and must never be collapsed into a per-capability map. A row
 * whose `crewName` is `null` is a dangling route and is kept, not dropped.
 */
export function asCapabilityRoutes(body: unknown): CapabilityRouteWire[] {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).bindings)) {
    throw new Error('capability_routes: malformed response — expected a `bindings` array');
  }
  const list = (body as Record<string, unknown>).bindings as unknown[];
  return list.map((entry, i) =>
    asCapabilityRouteRow(entry, 'capability_routes: malformed response', `bindings[${i}]`),
  );
}

/** One signature-free row returned by `GET /api/interfaces`. */
export interface InterfaceCatalogRowWire {
  name: string;
  version: string;
  createdBy: string;
  createdAt: number;
}

/** The exact-coordinate form returned by register and exact get. */
export interface InterfaceCatalogVersionWire extends InterfaceCatalogRowWire {
  /** Opaque hub-owned signature. The CLI deliberately does not validate its semantics. */
  signature: unknown;
}

/**
 * Narrow one interface-catalog row without interpreting the signature or any
 * schemas it may contain. The hub is the only semantic validator; this guard
 * only protects CLI output from malformed transport data.
 */
function asInterfaceCatalogRow(
  entry: unknown,
  prefix: string,
  where: string,
): InterfaceCatalogRowWire {
  if (typeof entry !== 'object' || entry === null) {
    throw new Error(`${prefix} — ${where} is not an object`);
  }
  const value = entry as Record<string, unknown>;
  for (const field of ['name', 'version', 'createdBy'] as const) {
    if (typeof value[field] !== 'string' || value[field] === '') {
      throw new Error(`${prefix} — ${where} missing non-empty string ${field}`);
    }
  }
  if (typeof value.createdAt !== 'number') {
    throw new Error(`${prefix} — ${where} missing number createdAt`);
  }
  return {
    name: value.name as string,
    version: value.version as string,
    createdBy: value.createdBy as string,
    createdAt: value.createdAt,
  };
}

/** Narrow a register or exact-get response while retaining its opaque signature. */
export function asInterfaceCatalogVersion(
  body: unknown,
  endpoint: 'register_interface' | 'interfaces',
): InterfaceCatalogVersionWire {
  const prefix = `${endpoint}: malformed response`;
  const row = asInterfaceCatalogRow(body, prefix, 'response');
  const value = body as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(value, 'signature')) {
    throw new Error(`${prefix} — response missing signature`);
  }
  return { ...row, signature: value.signature };
}

/** Narrow `GET /api/interfaces`, preserving the hub's opaque row order. */
export function asInterfaceCatalogList(body: unknown): InterfaceCatalogRowWire[] {
  const prefix = 'interfaces: malformed response';
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).interfaces)) {
    throw new Error(`${prefix} — missing interfaces array`);
  }
  return ((body as Record<string, unknown>).interfaces as unknown[]).map((entry, index) =>
    asInterfaceCatalogRow(entry, prefix, `interfaces[${index}]`),
  );
}

/** The whitelisted success fields from set_workflow_catalog_visibility. */
export interface WorkflowCatalogVisibilityWire {
  name: string;
  catalogVisible: boolean;
  previousCatalogVisible: boolean;
  unchanged: boolean;
}

/** Narrow the visibility setter response without preserving its text or unknown fields. */
export function asWorkflowCatalogVisibility(body: unknown): WorkflowCatalogVisibilityWire {
  const prefix = 'set_workflow_catalog_visibility: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(prefix + ' — response is not an object');
  }
  const value = body as Record<string, unknown>;
  if (typeof value.name !== 'string' || value.name === '') {
    throw new Error(prefix + ' — response missing non-empty string name');
  }
  if (typeof value.catalogVisible !== 'boolean') {
    throw new Error(prefix + ' — response missing boolean catalogVisible');
  }
  if (typeof value.previousCatalogVisible !== 'boolean') {
    throw new Error(prefix + ' — response missing boolean previousCatalogVisible');
  }
  if (value.unchanged !== undefined && typeof value.unchanged !== 'boolean') {
    throw new Error(prefix + ' — response unchanged must be boolean when present');
  }
  return {
    name: value.name,
    catalogVisible: value.catalogVisible,
    previousCatalogVisible: value.previousCatalogVisible,
    unchanged: value.unchanged ?? false,
  };
}

/**
 * One **routing alert** as the hub reports it — an org-scoped record that the
 * hub made a routing decision an operator needs to know about.
 *
 * A routing alert is NOT a capability route and NOT a capability reroute rule:
 * a route and a reroute are both operator-owned CONFIGURATION rows, while an
 * alert is an immutable EVENT the hub wrote about one offer at one instant. The
 * three families share the word "routing" and nothing else.
 *
 * The alert that matters most is `kind: 'binding-gap'`: a step's composed
 * capability (e.g. `build:express`) had no LIVE crew binding, so the hub HELD
 * the offer instead of falling back to name matching. Holding is the intended
 * behavior; this row is how a human learns it happened.
 *
 * `kind` is `'binding-gap' | 'wait-start' | 'fallback' | 'reroute'` on the wire
 * today, but is deliberately NOT narrowed to that union — the same stance
 * `CrewWire.kind` takes. The hub verbs are the enforcement of record, and a kind
 * added there later must widen what the CLI PRINTS, never break the command.
 *
 * `capability` is always the COMPOUND the offer used (`build:express`), not the
 * bare authored capability.
 *
 * `detail` is a JSON metadata string the hub composed for the console. It is
 * forwarded VERBATIM as a string and never parsed here: parsing it would make
 * this CLI a second consumer of an internal shape that no contract pins.
 *
 * `modifier`, `step` and `detail` are `string | null` — a `null` is the hub's
 * own answer ("this alert has no step", "this run carries no modifier"), not a
 * defect, so all three are validated leniently exactly like
 * `CapabilityRouteWire.crewName`.
 *
 * Non-secret: the row names a workflow, a capability and a step — never a token.
 */
export interface RoutingAlertWire {
  id: string;
  at: number;
  workflow: string;
  kind: string;
  capability: string;
  modifier: string | null;
  step: string | null;
  detail: string | null;
}

/**
 * Validate the eight `RoutingAlertWire` fields on one row. `prefix` is the
 * endpoint-qualified lead-in the caller wants (e.g.
 * `routing_alerts: malformed response`) and `where` names the offending
 * position (`alerts[2]`) — a FIELD/INDEX name only, never a value.
 *
 * Shared by BOTH endpoints that carry alert rows (`GET /api/routing_alerts` and
 * `GET /api/run_routing/:wf`), so the two can never drift apart in what they
 * accept — the same reason `asCapabilityRouteRow` is shared by its three
 * callers.
 */
function asRoutingAlertRow(entry: unknown, prefix: string, where: string): RoutingAlertWire {
  if (typeof entry !== 'object' || entry === null) {
    throw new Error(`${prefix} — ${where} is not an object`);
  }
  const e = entry as Record<string, unknown>;
  for (const field of ['id', 'workflow', 'kind', 'capability'] as const) {
    if (typeof e[field] !== 'string' || e[field] === '') {
      throw new Error(`${prefix} — ${where} missing non-empty string ${field}`);
    }
  }
  if (typeof e.at !== 'number') {
    throw new Error(`${prefix} — ${where} missing number at`);
  }
  // Lenient exactly like `asCapabilityRouteRow`'s `crewName`: absent or `null`
  // both mean "the hub has nothing to report here", which is a normal answer for
  // all three of these fields.
  const nullableString = (field: 'modifier' | 'step' | 'detail'): string | null => {
    const value = e[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || value === '') {
      throw new Error(`${prefix} — ${where} ${field} must be a non-empty string or null`);
    }
    return value;
  };
  return {
    id: e.id as string,
    at: e.at,
    workflow: e.workflow as string,
    kind: e.kind as string,
    capability: e.capability as string,
    modifier: nullableString('modifier'),
    step: nullableString('step'),
    detail: nullableString('detail'),
  };
}

/**
 * Narrow `GET /api/routing_alerts`' 200 body (`{ text, alerts: [...] }`) to a
 * typed array. An EMPTY array is valid — "this org has recorded no routing
 * alerts" is a normal, and in fact the desirable, answer.
 *
 * **The array is forwarded IN WIRE ORDER and must never be re-sorted.** The
 * order is meaningful and it is not the same order in both modes: unscoped the
 * hub returns the org's alerts NEWEST-FIRST (an inbox), while `?workflow=`
 * scopes to one run AND flips to OLDEST-FIRST (a timeline). A client-side sort
 * would destroy whichever of the two the operator asked for.
 */
export function asRoutingAlerts(body: unknown): RoutingAlertWire[] {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).alerts)) {
    throw new Error('routing_alerts: malformed response — expected an `alerts` array');
  }
  const list = (body as Record<string, unknown>).alerts as unknown[];
  return list.map((entry, i) => asRoutingAlertRow(entry, 'routing_alerts: malformed response', `alerts[${i}]`));
}

/**
 * `GET /api/run_routing/:wf`'s 200 body, narrowed — one run's routing state with
 * the three adjacent subsystems that explain it joined in at read time.
 *
 * `modifier` is OPTIONAL and its ABSENCE is the signal: a run started without
 * `--modifier` carries no modifier at all, and the hub omits the key rather than
 * sending `''` or `null`. The key is therefore omitted from the narrowed value
 * too, never defaulted — an empty string here would read as "a modifier named
 * nothing", which is not a state the system has.
 *
 * **Validation depth is deliberately uneven, and the split is the point:**
 *
 *  - `workflow`, `defName`, `modifier`, `waitPolicy.wait` and every `alerts[]`
 *    row are THIS feature's own vocabulary, so they are validated in full.
 *  - `resolutionReports[]` and `escalations[]` are rows belonging to the shift
 *    -resolution and engine-escalation subsystems, joined here for reading only.
 *    Each entry is object-checked and then forwarded VERBATIM (the same stance
 *    `instance show` takes for its joined arrays), so an additive change to
 *    either subsystem widens what this command prints instead of breaking it.
 *
 * All three arrays must nonetheless be PRESENT. That is the
 * `asCapabilityRouteRemoved.remainingCrewIds` lesson applied again: defaulting
 * an absent array to `[]` would assert "nothing is degraded on this run" — the
 * reassuring reading — off a malformed body, and reassurance is exactly the
 * answer a reader must not be given by accident.
 *
 * `waitPolicy.then` is forwarded verbatim when present for the same reason the
 * joined rows are: its shape is the wait subsystem's to define.
 */
export interface RunRoutingWire {
  workflow: string;
  defName: string;
  modifier?: string;
  waitPolicy: { wait: string; then?: unknown };
  alerts: RoutingAlertWire[];
  resolutionReports: unknown[];
  escalations: unknown[];
}

/**
 * Narrow `GET /api/run_routing/:wf`'s 200 body. Throws on anything malformed,
 * naming the offending FIELD or INDEX only — no body value is ever echoed.
 *
 * Uses the `malformed success response` wording rather than `malformed
 * response`, matching `get_status`, the other single-resource GET: a body that
 * fails here arrived with a 2xx, and saying so distinguishes it from the hub
 * having refused the request outright.
 */
export function asRunRouting(body: unknown): RunRoutingWire {
  const prefix = 'run_routing: malformed success response';
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  for (const field of ['workflow', 'defName'] as const) {
    if (typeof b[field] !== 'string' || b[field] === '') {
      throw new Error(`${prefix} — missing non-empty string ${field}`);
    }
  }
  // ABSENT is legitimate (an unmodified run) and is preserved as absent. `''` is
  // NOT legitimate — the hub omits the key instead — so it is malformed here
  // rather than silently normalized to "no modifier".
  let modifier: string | undefined;
  if (b.modifier !== undefined) {
    if (typeof b.modifier !== 'string' || b.modifier === '') {
      throw new Error(`${prefix} — modifier must be a non-empty string when present`);
    }
    modifier = b.modifier;
  }
  if (typeof b.waitPolicy !== 'object' || b.waitPolicy === null || Array.isArray(b.waitPolicy)) {
    throw new Error(`${prefix} — waitPolicy is not an object`);
  }
  const waitPolicyWire = b.waitPolicy as Record<string, unknown>;
  if (typeof waitPolicyWire.wait !== 'string' || waitPolicyWire.wait === '') {
    throw new Error(`${prefix} — waitPolicy missing non-empty string wait`);
  }
  const waitPolicy: { wait: string; then?: unknown } = { wait: waitPolicyWire.wait };
  if (waitPolicyWire.then !== undefined) waitPolicy.then = waitPolicyWire.then;

  if (!Array.isArray(b.alerts)) {
    throw new Error(`${prefix} — missing array alerts`);
  }
  const alerts = (b.alerts as unknown[]).map((entry, i) => asRoutingAlertRow(entry, prefix, `alerts[${i}]`));

  // Object-checked and forwarded verbatim — see the interface's doc comment for
  // why these two are not deep-validated and why their PRESENCE is still required.
  const joined = (field: 'resolutionReports' | 'escalations'): unknown[] => {
    const value = b[field];
    if (!Array.isArray(value)) {
      throw new Error(`${prefix} — missing array ${field}`);
    }
    return (value as unknown[]).map((entry, i) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error(`${prefix} — ${field}[${i}] is not an object`);
      }
      return entry;
    });
  };

  return {
    workflow: b.workflow as string,
    defName: b.defName as string,
    ...(modifier === undefined ? {} : { modifier }),
    waitPolicy,
    alerts,
    resolutionReports: joined('resolutionReports'),
    escalations: joined('escalations'),
  };
}

/**
 * One **capability reroute rule** as the hub reports it — an operator-defined,
 * ORDERED statement that reads "when `<capability>` has no LIVE crew binding,
 * offer the work as `<target>` instead".
 *
 * **A reroute is NOT a binding.** It names no crew, grants nobody access, and
 * certifies nothing. It only renames the capability an already-unbound offer
 * goes out under, so the claiming shift resolves the TARGET's model rather than
 * silently falling back to a bare-name row. Whether the target can actually be
 * served is a separate, `capability_routes` question, and there is deliberately
 * no liveness column on this row to imply otherwise.
 *
 * `position` is the rule's rank WITHIN its source capability: the hub walks a
 * source's rules in ascending `position` and takes the first target that has a
 * live binding.
 *
 * Non-secret: the row names two capability strings and when the rule was written.
 */
export interface CapabilityRerouteWire {
  capability: string;
  target: string;
  position: number;
  createdAt: number;
}

/**
 * Validate the four common `CapabilityRerouteWire` fields on one row. `prefix`
 * is the endpoint-qualified lead-in and `where` names the offending position
 * (`reroute`, or `reroutes[2]`) — a FIELD/INDEX name only, never a value.
 *
 * No field here is nullable: unlike a capability route, a reroute rule names no
 * crew, so it has no dangling case to represent.
 */
function asCapabilityRerouteRow(entry: unknown, prefix: string, where: string): CapabilityRerouteWire {
  if (typeof entry !== 'object' || entry === null) {
    throw new Error(`${prefix} — ${where} is not an object`);
  }
  const e = entry as Record<string, unknown>;
  for (const field of ['capability', 'target'] as const) {
    if (typeof e[field] !== 'string' || e[field] === '') {
      throw new Error(`${prefix} — ${where} missing non-empty string ${field}`);
    }
  }
  for (const field of ['position', 'createdAt'] as const) {
    if (typeof e[field] !== 'number') {
      throw new Error(`${prefix} — ${where} missing number ${field}`);
    }
  }
  return {
    capability: e.capability as string,
    target: e.target as string,
    position: e.position as number,
    createdAt: e.createdAt as number,
  };
}

/**
 * Narrow `GET /api/capability_reroutes`' 200 body (`{ text, reroutes: [...] }`)
 * to a typed array. An EMPTY array is valid — "this org has configured no
 * reroute rules", which is the default and correct state for most orgs.
 *
 * THE ARRAY KEY IS `reroutes`. It is neither `bindings` (what the sibling
 * `capability_routes` endpoint uses) nor `rules` (what the feature is called in
 * prose). Guessing that key is precisely how `capability list` shipped broken
 * TWICE — see `asCapabilityRoutes` — so it is copied from
 * `hub-core/src/verbs/list-capability-reroutes.ts` rather than inferred.
 *
 * **Rows arrive in the order the hub TRIES them** (`capability`, then
 * `position`, then `target`) and are forwarded exactly as received. The order is
 * SEMANTIC: it is the sequence in which a source's targets are attempted.
 * Re-sorting it — in this function, in a caller, or in a test fixture — would
 * silently misreport which substitution happens first.
 */
export function asCapabilityReroutes(body: unknown): CapabilityRerouteWire[] {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).reroutes)) {
    throw new Error('capability_reroutes: malformed response — expected a `reroutes` array');
  }
  const list = (body as Record<string, unknown>).reroutes as unknown[];
  return list.map((entry, i) =>
    asCapabilityRerouteRow(entry, 'capability_reroutes: malformed response', `reroutes[${i}]`),
  );
}

/**
 * `POST /api/add_capability_reroute`'s 200 body, narrowed.
 *
 * NESTED exactly as the wire nests it: the row lives under `reroute`, while
 * `alreadyPresent` and `ruleCount` live at the BODY's top level — the same shape
 * (and the same reason for mirroring it literally) as `CapabilityRouteAddedWire`.
 *
 * - `alreadyPresent` — was this exact `(capability, target)` pair already a
 *   rule? The add is idempotent per pair, so a repeat is a 200 no-op rather than
 *   an error, and `reroute.createdAt` then echoes the ORIGINAL row.
 * - `ruleCount` — how many rules the SOURCE capability has after the write.
 */
export interface CapabilityRerouteAddedWire {
  reroute: CapabilityRerouteWire;
  alreadyPresent: boolean;
  ruleCount: number;
}

/**
 * Narrow `POST /api/add_capability_reroute`'s 200 body
 * (`{ text, reroute, alreadyPresent, ruleCount }`), naming the offending field
 * only — the same discipline as `asCapabilityRouteAdded`.
 *
 * There is no layered non-null check here of the kind `asCapabilityRouteAdded`
 * applies to `binding.crewName`: a reroute row has no nullable field, because it
 * resolves no crew.
 */
export function asCapabilityRerouteAdded(body: unknown): CapabilityRerouteAddedWire {
  const prefix = 'add_capability_reroute: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (b.reroute === undefined) {
    throw new Error(`${prefix} — missing reroute`);
  }
  const reroute = asCapabilityRerouteRow(b.reroute, prefix, 'reroute');
  if (typeof b.alreadyPresent !== 'boolean') {
    throw new Error(`${prefix} — missing boolean alreadyPresent`);
  }
  if (typeof b.ruleCount !== 'number') {
    throw new Error(`${prefix} — missing number ruleCount`);
  }
  return { reroute, alreadyPresent: b.alreadyPresent, ruleCount: b.ruleCount };
}

/**
 * Narrow `POST /api/remove_capability_reroute`'s 200 body
 * (`{ text, capability, target, removed, remainingTargets }`).
 *
 * `removed` must be a BOOLEAN — this guard is how the CLI proves the 2xx really
 * was the remove verb's answer. BOTH values are deliberate hub responses:
 *   - `true`  — the `(capability, target)` rule existed and is now gone;
 *   - `false` — there was no such rule, so there was nothing to do. The hub
 *     answers 200, never a 404 (the same tolerance `remove_capability_route`
 *     has), and that is what makes `routing rule rm` idempotent.
 *
 * `remainingTargets` is deliberately STRICT — PRESENT, an array, and every
 * element a non-empty string. This is the identical asymmetry argued at
 * `asCapabilityRouteRemoved`: defaulting an absent array to `[]` would assert
 * "this capability now HOLDS whenever it is unbound" — the alarming reading, and
 * exactly the signal an operator acts on — off a malformed body. Unlike the
 * capability-route family there is no nullable field to balance it against, so
 * every field here is strict.
 *
 * The stdout shape built from this is documented in `docs/cli.md` under Routing.
 */
export function asCapabilityRerouteRemoved(
  body: unknown,
): { capability: string; target: string; removed: boolean; remainingTargets: string[] } {
  const prefix = 'remove_capability_reroute: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (typeof b.removed !== 'boolean') {
    throw new Error(`${prefix} — missing boolean removed`);
  }
  for (const field of ['capability', 'target'] as const) {
    if (typeof b[field] !== 'string' || b[field] === '') {
      throw new Error(`${prefix} — missing non-empty string ${field}`);
    }
  }
  if (!Array.isArray(b.remainingTargets)) {
    throw new Error(`${prefix} — missing array remainingTargets`);
  }
  const remainingTargets = (b.remainingTargets as unknown[]).map((entry, i) => {
    if (typeof entry !== 'string' || entry === '') {
      throw new Error(`${prefix} — remainingTargets[${i}] is not a non-empty string`);
    }
    return entry;
  });
  return { capability: b.capability as string, target: b.target as string, removed: b.removed, remainingTargets };
}

/**
 * A **crew** as the hub reports it — an org-scoped queue that agent work is
 * stamped to. `kind` is `'personal' | 'shared' | 'orphan'` on the wire, but is
 * deliberately NOT narrowed to that union here: `'orphan'` is a real value
 * `GET /api/crews` returns, and the hub verbs (`packages/hub-core/src/verbs/
 * manage-crews.ts`) are the enforcement of record for the other two — the same
 * stance `agent new` takes for `--crews`.
 */
export interface CrewWire {
  id: string;
  name: string;
  kind: string;
  ownerMemberId: string | null;
  createdBy: string;
  createdAt: number;
}

/** One membership row on a `CrewListingWire` — `principalKind` is `'member' | 'agent'` on the wire, forwarded verbatim. */
export interface CrewMemberWire {
  principalKind: string;
  principalId: string;
  addedBy: string;
  addedAt: number;
}

/**
 * `GET /api/crews`' per-crew listing — a `CrewWire` plus its members inline
 * (one hop, no per-crew fan-out) plus a CLIENT-DERIVED `orphan` boolean. `orphan`
 * never appears on the wire; `asCrews` computes it with the same rule as the
 * hub's own `isOrphanCrew` (`manage-crews.ts:170-172`) so the CLI can mark the
 * org's reserved `orphan:unrouted` crew instead of filtering it out — an
 * operator has to be able to see where a deleted crew's work went.
 */
export interface CrewListingWire extends CrewWire {
  orphan: boolean;
  members: CrewMemberWire[];
}

/**
 * `POST /api/delete_crew`'s 200 body. `deleted` is always present; the six
 * transfer fields are OPTIONAL and, deliberately, absent (not `null`, not `0`)
 * when nothing moved — see `asCrewDeleted`.
 */
export interface CrewDeletedWire {
  crewId: string;
  deleted: boolean;
  membersRemoved?: number;
  orphanCrewId?: string;
  orphanCrewName?: string;
  stampsTransferred?: number;
  runsTransferred?: string[];
  runningRunsTransferred?: string[];
}

/** `POST /api/remove_crew_member`'s 200 body — tolerant of a non-member, exactly like `asCapabilityRouteRemoved`'s `removed`. */
export interface CrewMemberRemovedWire {
  crewId: string;
  principalId: string;
  removed: boolean;
}

/**
 * The `orphan:` prefix the hub uses to name its reserved orphan crew
 * (`packages/hub-core/src/crews-table.ts` / `verbs/manage-crews.ts`). Mirrored
 * here as a named constant — not an invention — so a future reader can tell at
 * a glance that this string is copied from the hub's source of truth, not
 * independently chosen.
 */
const ORPHAN_CREW_NAME_PREFIX = 'orphan:';

/**
 * Validate the common `CrewWire` fields on one row. `prefix` is the
 * endpoint-qualified lead-in (e.g. `crews: malformed response`) and `where`
 * names the offending position (`crew`, or `crews[2]`) — a FIELD/INDEX name
 * only, never a value, mirroring `asCapabilityRouteRow`'s discipline exactly.
 */
function asCrewRow(entry: unknown, prefix: string, where: string): CrewWire {
  if (typeof entry !== 'object' || entry === null) {
    throw new Error(`${prefix} — ${where} is not an object`);
  }
  const e = entry as Record<string, unknown>;
  for (const field of ['id', 'name', 'kind', 'createdBy'] as const) {
    if (typeof e[field] !== 'string' || e[field] === '') {
      throw new Error(`${prefix} — ${where} missing non-empty string ${field}`);
    }
  }
  if (typeof e.createdAt !== 'number') {
    throw new Error(`${prefix} — ${where} missing number createdAt`);
  }
  // Lenient exactly like `asCapabilityRouteRow`'s `crewName`: absent or null both
  // mean "no owner" — a serializer that drops `undefined` must not turn a valid
  // shared crew into a hard failure.
  let ownerMemberId: string | null = null;
  if (e.ownerMemberId !== undefined && e.ownerMemberId !== null) {
    if (typeof e.ownerMemberId !== 'string' || e.ownerMemberId === '') {
      throw new Error(`${prefix} — ${where} ownerMemberId must be a non-empty string or null`);
    }
    ownerMemberId = e.ownerMemberId;
  }
  return {
    id: e.id as string,
    name: e.name as string,
    kind: e.kind as string,
    ownerMemberId,
    createdBy: e.createdBy as string,
    createdAt: e.createdAt,
  };
}

/**
 * Validate one `CrewMemberWire` row. The wire row also carries `crewId`; it is
 * deliberately NOT validated and NOT printed here, because inside
 * `crews[i].members[j]` it is structurally the enclosing crew's `id` and
 * repeating it adds no information.
 */
function asCrewMemberRow(entry: unknown, prefix: string, where: string): CrewMemberWire {
  if (typeof entry !== 'object' || entry === null) {
    throw new Error(`${prefix} — ${where} is not an object`);
  }
  const e = entry as Record<string, unknown>;
  for (const field of ['principalKind', 'principalId', 'addedBy'] as const) {
    if (typeof e[field] !== 'string' || e[field] === '') {
      throw new Error(`${prefix} — ${where} missing non-empty string ${field}`);
    }
  }
  if (typeof e.addedAt !== 'number') {
    throw new Error(`${prefix} — ${where} missing number addedAt`);
  }
  return {
    principalKind: e.principalKind as string,
    principalId: e.principalId as string,
    addedBy: e.addedBy as string,
    addedAt: e.addedAt,
  };
}

/**
 * Narrow `GET /api/crews`'s 200 body (`{ text, crews: [...] }`) to a typed
 * array. An EMPTY array is valid (a brand-new org). `GET /api/crews`
 * deliberately returns the org's reserved orphan crew when it exists — this
 * never filters it out; instead every row gets a derived `orphan` boolean,
 * always present (`true` or `false`), so a scripted consumer never branches on
 * the key's existence.
 */
export function asCrews(body: unknown): CrewListingWire[] {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).crews)) {
    throw new Error('crews: malformed response — expected a `crews` array');
  }
  const list = (body as Record<string, unknown>).crews as unknown[];
  const prefix = 'crews: malformed response';
  return list.map((entry, i) => {
    const row = asCrewRow(entry, prefix, `crews[${i}]`);
    const e = entry as Record<string, unknown>;
    if (!Array.isArray(e.members)) {
      throw new Error(`${prefix} — crews[${i}] missing members array`);
    }
    const members = e.members.map((m, j) => asCrewMemberRow(m, prefix, `crews[${i}].members[${j}]`));
    const orphan = row.kind === 'orphan' || row.name.startsWith(ORPHAN_CREW_NAME_PREFIX);
    return { ...row, orphan, members };
  });
}

/**
 * Narrow `POST /api/create_crew`'s 200 body (`{ text, crew }`) to the typed
 * row.
 */
export function asCrewCreated(body: unknown): CrewWire {
  const prefix = 'create_crew: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (b.crew === undefined) {
    throw new Error(`${prefix} — missing crew`);
  }
  return asCrewRow(b.crew, prefix, 'crew');
}

/**
 * Narrow `POST /api/delete_crew`'s 200 body. `crewId` and `deleted` are always
 * present (`deleted` is a genuine boolean — both values are valid, deliberate
 * hub answers, exactly like `asCapabilityRouteRemoved`). Each of the six transfer
 * fields is validated ONLY IF PRESENT and OMITTED from the returned object when
 * absent — never defaulted to `0`, `null`, or `[]`. Absence is the hub's way of
 * saying "nothing moved"; default-filling would assert a transfer that never
 * happened. `runsTransferred`/`runningRunsTransferred` are ARRAYS OF IDS, not
 * counts — `stampsTransferred`/`membersRemoved` are the counts.
 */
export function asCrewDeleted(body: unknown): CrewDeletedWire {
  const prefix = 'delete_crew: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (typeof b.crewId !== 'string' || b.crewId === '') {
    throw new Error(`${prefix} — missing non-empty string crewId`);
  }
  if (typeof b.deleted !== 'boolean') {
    throw new Error(`${prefix} — missing boolean deleted`);
  }
  const out: CrewDeletedWire = { crewId: b.crewId, deleted: b.deleted };
  const numberIfPresent = (field: 'membersRemoved' | 'stampsTransferred'): void => {
    if (b[field] === undefined) return;
    if (typeof b[field] !== 'number') {
      throw new Error(`${prefix} — ${field} must be a number`);
    }
    out[field] = b[field] as number;
  };
  const stringIfPresent = (field: 'orphanCrewId' | 'orphanCrewName'): void => {
    if (b[field] === undefined) return;
    if (typeof b[field] !== 'string' || b[field] === '') {
      throw new Error(`${prefix} — ${field} must be a non-empty string`);
    }
    out[field] = b[field] as string;
  };
  const stringArrayIfPresent = (field: 'runsTransferred' | 'runningRunsTransferred'): void => {
    if (b[field] === undefined) return;
    const v = b[field];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === '')) {
      throw new Error(`${prefix} — ${field} must be an array of strings`);
    }
    out[field] = v as string[];
  };
  numberIfPresent('membersRemoved');
  stringIfPresent('orphanCrewId');
  stringIfPresent('orphanCrewName');
  numberIfPresent('stampsTransferred');
  stringArrayIfPresent('runsTransferred');
  stringArrayIfPresent('runningRunsTransferred');
  return out;
}

/** Narrow `POST /api/add_crew_member`'s 200 body (`{ text, member }`) to the typed row. */
export function asCrewMemberAdded(body: unknown): CrewMemberWire {
  const prefix = 'add_crew_member: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (b.member === undefined) {
    throw new Error(`${prefix} — missing member`);
  }
  return asCrewMemberRow(b.member, prefix, 'member');
}

/**
 * Narrow `POST /api/remove_crew_member`'s 200 body (`{ text, crewId,
 * principalId, removed }`). `removed` must be a genuine boolean — both values
 * are valid, deliberate hub answers: `false` means the principal was never a
 * member (tolerant, a normal success), exactly like `asCapabilityRouteRemoved`.
 */
export function asCrewMemberRemoved(body: unknown): CrewMemberRemovedWire {
  const prefix = 'remove_crew_member: malformed success response';
  if (typeof body !== 'object' || body === null) {
    throw new Error(`${prefix} — not an object`);
  }
  const b = body as Record<string, unknown>;
  if (typeof b.crewId !== 'string' || b.crewId === '') {
    throw new Error(`${prefix} — missing non-empty string crewId`);
  }
  if (typeof b.principalId !== 'string' || b.principalId === '') {
    throw new Error(`${prefix} — missing non-empty string principalId`);
  }
  if (typeof b.removed !== 'boolean') {
    throw new Error(`${prefix} — missing boolean removed`);
  }
  return { crewId: b.crewId, principalId: b.principalId, removed: b.removed };
}

/**
 * Success shape of `POST /api/rekey_agent_token` — the whitelist a caller may
 * keep. Sibling of `MintAgentTokenOk`, and MUST stay a whitelist for the same
 * reason: the real 200 body carries a `text` field whose value CONTAINS the new
 * one-time `olp_` plaintext, so a caller must never spread the raw body.
 *
 * Rekey has NO `crews` field (re-keying preserves the agent's existing crew
 * membership — the verb changes none), so `MintAgentTokenOk`/`asMintAgentTokenOk`
 * cannot be reused. `scopes` and `revokedTokenIds` are non-secret handles.
 */
export interface RekeyAgentTokenOk {
  /** New token id — a non-secret revocation handle, safe to print. */
  id: string;
  /** The new one-time `olp_` plaintext. SECRET — store-only, never echoed. */
  token: string;
  /** The rekeyed agent's id — a non-secret handle, safe to print. */
  agentId: string;
  /** Ids of the tokens this rekey revoked — non-secret. */
  revokedTokenIds: string[];
  /** The new token's scopes — non-secret. */
  scopes: string[];
}

/**
 * Narrow a `POST /api/rekey_agent_token` 200 body to its typed success shape.
 * Mirrors `asMintAgentTokenOk`'s discipline exactly: STRICT validation of the
 * identity fields, and every error names the offending FIELD only — never a
 * field VALUE — because a malformed body could still carry the `olp_` plaintext
 * (in `text`, or a mistyped `token`), and echoing values would be the exact leak
 * §6 forbids. `id`/`agentId` non-empty strings; `token` a non-empty string
 * starting `olp_`; `revokedTokenIds`/`scopes` arrays of strings, each tolerated
 * absent (→ empty array) but rejected if present-and-malformed.
 */
export function asRekeyAgentTokenOk(body: unknown): RekeyAgentTokenOk {
  if (typeof body !== 'object' || body === null) {
    throw new Error('rekey_agent_token: malformed success response — not an object');
  }
  const b = body as Record<string, unknown>;
  if (typeof b.id !== 'string' || b.id === '') {
    throw new Error('rekey_agent_token: malformed success response — missing non-empty string id');
  }
  if (typeof b.agentId !== 'string' || b.agentId === '') {
    throw new Error('rekey_agent_token: malformed success response — missing non-empty string agentId');
  }
  if (typeof b.token !== 'string' || b.token === '') {
    throw new Error('rekey_agent_token: malformed success response — missing non-empty string token');
  }
  if (!b.token.startsWith('olp_')) {
    throw new Error('rekey_agent_token: malformed success response — token is not an olp_ token');
  }
  const strArray = (v: unknown, field: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
      throw new Error(`rekey_agent_token: malformed success response — ${field} must be an array of strings`);
    }
    return v as string[];
  };
  return {
    id: b.id,
    token: b.token,
    agentId: b.agentId,
    revokedTokenIds: strArray(b.revokedTokenIds, 'revokedTokenIds'),
    scopes: strArray(b.scopes, 'scopes'),
  };
}

/**
 * Parse `GET /api/workflows`'s body into a `name -> WorkflowSummary` map for
 * `computeServerDiff`. Throws a descriptive error (the caller wraps it in a
 * `CliError`) on a missing/malformed `workflows` array.
 */
export function parseWorkflowList(body: unknown): Map<string, WorkflowSummary> {
  if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).workflows)) {
    throw new Error('malformed response from the hub: expected a `workflows` array');
  }
  const list = (body as Record<string, unknown>).workflows as unknown[];
  const out = new Map<string, WorkflowSummary>();
  list.forEach((entry, i) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new Error(`malformed response from the hub: workflows[${i}] is not an object`);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.name !== 'string') {
      throw new Error(`malformed response from the hub: workflows[${i}] missing string name`);
    }
    const summary: WorkflowSummary = {
      name: e.name,
      hash: typeof e.hash === 'string' ? e.hash : '',
    };
    if (typeof e.version === 'number') summary.version = e.version;
    out.set(e.name, summary);
  });
  return out;
}
