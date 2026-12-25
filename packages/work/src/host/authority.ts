/**
 * Frozen Host authority bundle combining the 17-key `HostPolicy` ceiling,
 * subordinate `0600` `host-resource-bindings.json` state, and canonical
 * SHA-256 fingerprint, plus the unified path+token portable text sanitizer.
 */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';

import {
  OperationsK03Error,
  canonicalJsonK03,
} from '../../../../src/operations-k03.ts';
import type {
  HostResourceBindingsV1,
  OperationsK03ErrorCode,
} from '../../../../src/operations-k03.ts';
import { loadHostPolicy } from './policy.ts';
import type { HostPolicy } from './policy.ts';
import {
  defaultHostResourceBindingsPath,
  loadHostResourceBindings,
} from './resource-bindings.ts';

export type HostBindingsState =
  | {
      readonly kind: 'present';
      readonly data: HostResourceBindingsV1;
      readonly digest: string;
    }
  | {
      readonly kind: 'absent';
    }
  | {
      readonly kind: 'invalid';
      readonly code: OperationsK03ErrorCode;
      readonly portableReason: string;
    };

export interface HostAuthorityBundle {
  readonly policy: HostPolicy;
  readonly bindings: HostBindingsState;
  readonly fingerprint: string;
}

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\bBearer\s+\S+/gi;
const BASIC_RE = /\bBasic\s+[A-Za-z0-9+/=]{4,}/gi;
const KNOWN_TOKEN_RE =
  /\b(?:(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{6,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{6,}|sk_(?:live|test)_[A-Za-z0-9]{6,}|olp_[A-Za-z0-9_-]{6,}|mcpat_[A-Za-z0-9_-]{6,}|xox[baprs]-[A-Za-z0-9-]{6,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/g;
const KV_SECRET_RE =
  /\b(token|secret|password|passwd|api[_-]?key|access[_-]?token|authorization)\s*([=:])\s*([^\s'",;)}\]]+)/gi;
const FILE_URL_RE = /file:\/\/[^\s'",;)}\]]+/gi;
const UNC_PATH_RE = /\\\\[^\s'",;)}\]]+/g;
const WINDOWS_PATH_RE = /[A-Za-z]:[\\/][^\s'",;)}\]]+/g;
const HOME_PATH_RE = /(^|[\s(:='"`[,])(~[\\/][^\s'",;)}\]]*)/g;
const POSIX_PATH_RE = /(^|[\s(:='"`[,])(\/[^\s'",;)}\]]+)/g;

export function sanitizePortableHostText(raw: string, maxLength = 240): string {
  let text = String(raw)
    .replace(PEM_BLOCK_RE, '<redacted-token>')
    .replace(PEM_HEADER_RE, '<redacted-token>')
    .replace(BEARER_RE, '<redacted-token>')
    .replace(BASIC_RE, '<redacted-token>')
    .replace(KNOWN_TOKEN_RE, '<redacted-token>')
    .replace(KV_SECRET_RE, '$1$2<redacted-token>')
    .replace(FILE_URL_RE, '<redacted-path>')
    .replace(UNC_PATH_RE, '<redacted-path>')
    .replace(WINDOWS_PATH_RE, '<redacted-path>')
    .replace(HOME_PATH_RE, '$1<redacted-path>')
    .replace(POSIX_PATH_RE, (match, prefix: string, pathPart: string) => {
      // Preserve scheme separators like https:// while redacting absolute paths.
      if (prefix === ':' && pathPart.startsWith('//')) {
        return match;
      }
      return `${prefix}<redacted-path>`;
    })
    .replace(/[\r\n\t]+/g, ' ')
    .trim();

  if (maxLength <= 0) return '';
  if (text.length > maxLength) {
    text = maxLength > 3 ? `${text.slice(0, maxLength - 3)}...` : text.slice(0, maxLength);
  }
  return text;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeBindingsDigest(bindings: HostResourceBindingsV1): string {
  return sha256Hex(canonicalJsonK03(bindings));
}

export function computeAuthorityFingerprint(
  policy: HostPolicy,
  bindings: HostBindingsState,
): string {
  const portableBindings =
    bindings.kind === 'present'
      ? { kind: 'present' as const, digest: bindings.digest }
      : bindings.kind === 'absent'
        ? { kind: 'absent' as const }
        : {
            kind: 'invalid' as const,
            code: bindings.code,
            portableReason: bindings.portableReason,
          };
  return sha256Hex(canonicalJsonK03({ policy, bindings: portableBindings }));
}

export function buildHostAuthorityBundle(
  policy: HostPolicy,
  bindings: HostBindingsState,
): HostAuthorityBundle {
  const frozenBindings: HostBindingsState = Object.freeze(
    bindings.kind === 'present'
      ? { kind: 'present', data: bindings.data, digest: bindings.digest }
      : bindings.kind === 'absent'
        ? { kind: 'absent' }
        : {
            kind: 'invalid',
            code: bindings.code,
            portableReason: sanitizePortableHostText(bindings.portableReason),
          },
  );
  return Object.freeze({
    policy,
    bindings: frozenBindings,
    fingerprint: computeAuthorityFingerprint(policy, frozenBindings),
  });
}

export function loadHostBindingsState(
  env: Record<string, string | undefined> = process.env,
): HostBindingsState {
  const bindingsPath = defaultHostResourceBindingsPath(env);
  try {
    lstatSync(bindingsPath);
  } catch (error) {
    const errCode = (error as NodeJS.ErrnoException)?.code;
    if (errCode === 'ENOENT') {
      return Object.freeze({ kind: 'absent' });
    }
    const msg = error instanceof Error ? error.message : String(error);
    return Object.freeze({
      kind: 'invalid',
      code: 'DENIED_LOCAL_PATH',
      portableReason: sanitizePortableHostText(msg),
    });
  }

  try {
    const data = loadHostResourceBindings(bindingsPath);
    const digest = computeBindingsDigest(data);
    return Object.freeze({ kind: 'present', data, digest });
  } catch (error) {
    if (error instanceof OperationsK03Error) {
      return Object.freeze({
        kind: 'invalid',
        code: error.code,
        portableReason: sanitizePortableHostText(error.message),
      });
    }
    const msg = error instanceof Error ? error.message : String(error);
    return Object.freeze({
      kind: 'invalid',
      code: 'DENIED_LOCAL_PATH',
      portableReason: sanitizePortableHostText(msg),
    });
  }
}

export function loadHostAuthorityBundle(
  policyPath: string,
  env: Record<string, string | undefined> = process.env,
): HostAuthorityBundle {
  const policy = loadHostPolicy(policyPath, env);
  const bindings = loadHostBindingsState(env);
  return buildHostAuthorityBundle(policy, bindings);
}

export function bindingsDigestOf(bundle: HostAuthorityBundle): string | null {
  if (bundle.bindings.kind === 'present') {
    return bundle.bindings.digest;
  }
  if (bundle.bindings.kind === 'absent') {
    return null;
  }
  throw new OperationsK03Error(bundle.bindings.code, bundle.bindings.portableReason);
}
