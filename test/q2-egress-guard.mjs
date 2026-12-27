/**
 * Standalone Node `--import` ESM egress preload for Operations v2 L06 (Q2b).
 *
 * Patches `globalThis.fetch` and Node network/DNS builtin modules via
 * `createRequire` + `syncBuiltinESMExports()` so any outbound network or DNS
 * attempt inside a spawned CLI child process fails immediately with
 * `EgressBlockedError` (`code: 'Q2_EGRESS_BLOCKED'`), while keeping
 * `node:sqlite`, `node:fs`, and `node:child_process` untouched.
 *
 * Scoped strictly to spawned child processes via `--import`; never import
 * directly into the parent `node:test` runner process.
 */

import { createRequire, syncBuiltinESMExports } from 'node:module';

export const EGRESS_BLOCKED_CODE = 'Q2_EGRESS_BLOCKED';

export class EgressBlockedError extends Error {
  constructor(surface) {
    super(`${EGRESS_BLOCKED_CODE}: outbound/network access blocked on ${surface}`);
    this.name = 'EgressBlockedError';
    this.code = EGRESS_BLOCKED_CODE;
    this.surface = surface;
  }
}

function blockSync(surface) {
  return function blockedNetworkCall() {
    throw new EgressBlockedError(surface);
  };
}

function blockAsync(surface) {
  return async function blockedAsyncNetworkCall() {
    throw new EgressBlockedError(surface);
  };
}

function patchMethod(target, key, replacement) {
  if (target === null || target === undefined) return;
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc && desc.configurable === false && desc.writable === false) return;
  try {
    target[key] = replacement;
  } catch {
    Object.defineProperty(target, key, {
      value: replacement,
      writable: true,
      configurable: true,
    });
  }
}

function patchModule(mod, prefix, methods, asyncMode = false) {
  const makeBlocker = asyncMode ? blockAsync : blockSync;
  for (const name of methods) {
    patchMethod(mod, name, makeBlocker(`${prefix}.${name}`));
  }
}

Object.defineProperty(globalThis, 'fetch', {
  value: blockAsync('globalThis.fetch'),
  writable: true,
  configurable: true,
});

const require = createRequire(import.meta.url);

const http = require('node:http');
patchModule(http, 'node:http', ['request', 'get', 'createServer']);

const https = require('node:https');
patchModule(https, 'node:https', ['request', 'get', 'createServer']);

const net = require('node:net');
patchModule(net, 'node:net', ['connect', 'createConnection', 'createServer']);
if (net.Socket && net.Socket.prototype) {
  patchMethod(net.Socket.prototype, 'connect', blockSync('node:net.Socket.prototype.connect'));
}

const tls = require('node:tls');
patchModule(tls, 'node:tls', ['connect', 'createServer']);

const dgram = require('node:dgram');
patchModule(dgram, 'node:dgram', ['createSocket']);

const DNS_METHODS = [
  'lookup',
  'lookupService',
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCname',
  'resolveCaa',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTxt',
  'reverse',
];

const dns = require('node:dns');
patchModule(dns, 'node:dns', DNS_METHODS, false);
if (dns.promises) {
  patchModule(dns.promises, 'node:dns.promises', DNS_METHODS, true);
}

const dnsPromises = require('node:dns/promises');
if (dnsPromises && dnsPromises !== dns.promises) {
  patchModule(dnsPromises, 'node:dns.promises', DNS_METHODS, true);
}

syncBuiltinESMExports();
