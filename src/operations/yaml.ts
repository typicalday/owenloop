import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from 'yaml';
import type { Pair, ParsedNode } from 'yaml';
import { OperationsError } from './types.ts';

// eslint-disable-next-line no-control-regex -- rejecting embedded control bytes is the invariant.
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
// Restricting mapping keys to printable ASCII eliminates UTF-16 vs UTF-8 sort drift across runtimes.
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]/;

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function nodeAnchor(node: unknown): string | undefined {
  const anchor = (node as { anchor?: unknown }).anchor;
  return typeof anchor === 'string' && anchor.length > 0 ? anchor : undefined;
}

function nodeTag(node: unknown): string | undefined {
  const tag = (node as { tag?: unknown }).tag;
  return typeof tag === 'string' && tag.length > 0 ? tag : undefined;
}

function formatLocation(sourceLabel: string, path: readonly string[]): string {
  return path.length === 0 ? sourceLabel : `${sourceLabel}:${path.join('.')}`;
}

function astToPlain(
  node: ParsedNode | Pair<ParsedNode, ParsedNode | null> | null,
  sourceLabel: string,
  path: readonly string[],
): unknown {
  const loc = formatLocation(sourceLabel, path);
  if (node === null) {
    throw new OperationsError('YAML_ERROR', `${loc}: empty or null value is not allowed`, {
      source: sourceLabel,
      fieldPath: path,
    });
  }
  if (isPair(node)) {
    throw new OperationsError('YAML_ERROR', `${loc}: unexpected key/value pair outside a mapping`, {
      source: sourceLabel,
      fieldPath: path,
    });
  }
  if (isAlias(node)) {
    throw new OperationsError('YAML_ERROR', `${loc}: YAML aliases are not allowed`, {
      source: sourceLabel,
      fieldPath: path,
    });
  }
  const anchor = nodeAnchor(node);
  if (anchor !== undefined) {
    throw new OperationsError('YAML_ERROR', `${loc}: YAML anchor '&${anchor}' is not allowed`, {
      source: sourceLabel,
      fieldPath: path,
    });
  }
  const tag = nodeTag(node);
  if (tag !== undefined) {
    throw new OperationsError('YAML_ERROR', `${loc}: YAML tag '${tag}' is not allowed`, {
      source: sourceLabel,
      fieldPath: path,
    });
  }

  if (isMap(node)) {
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const item of node.items) {
      const keyNode = item.key;
      if (keyNode === null) {
        throw new OperationsError('YAML_ERROR', `${loc}: empty mapping key is not allowed`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      if (isAlias(keyNode)) {
        throw new OperationsError('YAML_ERROR', `${loc}: YAML alias keys are not allowed`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      const keyAnchor = nodeAnchor(keyNode);
      if (keyAnchor !== undefined) {
        throw new OperationsError('YAML_ERROR', `${loc}: YAML anchor '&${keyAnchor}' on key is not allowed`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      const keyTag = nodeTag(keyNode);
      if (keyTag !== undefined) {
        throw new OperationsError('YAML_ERROR', `${loc}: YAML tag '${keyTag}' on key is not allowed`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      if (!isScalar(keyNode) || typeof keyNode.value !== 'string') {
        throw new OperationsError('YAML_ERROR', `${loc}: mapping keys must be strings`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      const key = keyNode.value;
      if (key.length === 0) {
        throw new OperationsError('YAML_ERROR', `${loc}: empty mapping key is not allowed`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      if (key === '<<') {
        throw new OperationsError('YAML_ERROR', `${loc}: YAML merge key '<<' is not allowed`, {
          source: sourceLabel,
          fieldPath: [...path, key],
        });
      }
      if (NON_PRINTABLE_ASCII_RE.test(key)) {
        throw new OperationsError('YAML_ERROR', `${loc}: mapping key '${key}' must contain printable ASCII only`, {
          source: sourceLabel,
          fieldPath: [...path, key],
        });
      }
      if (PROTOTYPE_KEYS.has(key)) {
        throw new OperationsError('UNSAFE_FIELD', `${loc}: unsafe prototype key '${key}' is forbidden`, {
          source: sourceLabel,
          fieldPath: [...path, key],
        });
      }
      if (seen.has(key)) {
        throw new OperationsError('YAML_ERROR', `${loc}: duplicate mapping key '${key}'`, {
          source: sourceLabel,
          fieldPath: [...path, key],
        });
      }
      seen.add(key);
      out[key] = astToPlain(item.value, sourceLabel, [...path, key]);
    }
    return out;
  }

  if (isSeq(node)) {
    return node.items.map((item, idx) => astToPlain(item, sourceLabel, [...path, String(idx)]));
  }

  if (isScalar(node)) {
    const value = node.value;
    if (value === null || value === undefined) {
      throw new OperationsError('YAML_ERROR', `${loc}: null scalar value is not allowed`, {
        source: sourceLabel,
        fieldPath: path,
      });
    }
    if (typeof value === 'string') {
      if (CONTROL_CHAR_RE.test(value)) {
        throw new OperationsError('YAML_ERROR', `${loc}: string scalar contains forbidden control characters`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new OperationsError('YAML_ERROR', `${loc}: non-finite numeric scalar is not allowed`, {
          source: sourceLabel,
          fieldPath: path,
        });
      }
      return Object.is(value, -0) ? 0 : value;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    throw new OperationsError('YAML_ERROR', `${loc}: unsupported YAML scalar type '${typeof value}'`, {
      source: sourceLabel,
      fieldPath: path,
    });
  }

  throw new OperationsError('YAML_ERROR', `${loc}: unsupported YAML node`, {
    source: sourceLabel,
    fieldPath: path,
  });
}

export function parseStrictOperationsYaml(bytes: Uint8Array, sourceLabel: string): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new OperationsError('YAML_ERROR', `${sourceLabel}: invalid UTF-8 bytes`, {
      source: sourceLabel,
    });
  }
  if (text.trim().length === 0) {
    throw new OperationsError('YAML_ERROR', `${sourceLabel}: empty YAML document is not allowed`, {
      source: sourceLabel,
    });
  }

  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0) {
    throw new OperationsError('YAML_ERROR', `${sourceLabel}: ${doc.errors[0]!.message}`, {
      source: sourceLabel,
    });
  }
  if (doc.warnings.length > 0) {
    throw new OperationsError('YAML_ERROR', `${sourceLabel}: ${doc.warnings[0]!.message}`, {
      source: sourceLabel,
    });
  }
  if (doc.contents === null) {
    throw new OperationsError('YAML_ERROR', `${sourceLabel}: empty YAML document is not allowed`, {
      source: sourceLabel,
    });
  }

  return astToPlain(doc.contents, sourceLabel, []);
}
