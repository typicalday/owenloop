/**
 * CLI command adapter for `owenloop coordination <service-identities|grants|sources|claims|outbox>`.
 *
 * Delegates all 16 `/api/ops/coordination/*` HTTP operations to
 * `createHubCoordinationClient`, reusing `hubFetch`, `ensureFreshOAuth`,
 * `refreshOAuth`, and `storeCredential` so human OAuth refresh/retry,
 * least-privilege agent slots, store-only minting, and caller-owned replay keys
 * stay consistent with the rest of the CLI.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHubCoordinationClient } from '../packages/work/src/hub/coordination.ts';
import type { HubCoordinationClient } from '../packages/work/src/hub/coordination.ts';
import {
  HubError,
  OPS_COORD_CLAIM_STATES,
  OPS_COORD_OUTBOX_DELIVERY_STATES,
} from '../packages/work/src/hub/types.ts';
import type {
  OpsCoordAcquireClaimRequest,
  OpsCoordClaimState,
  OpsCoordCommitOutcomesRequest,
  OpsCoordCreateGrantRequest,
  OpsCoordOutboxDeliveryState,
  OpsCoordReconcileClaimRequest,
  OpsCoordRenewClaimRequest,
  OpsCoordRevokeClaimRequest,
  OpsCoordSupersedeClaimRequest,
} from '../packages/work/src/hub/types.ts';
import { ensureFreshOAuth, hubFetch, refreshOAuth, storeCredential } from './credentials.ts';
import type { CredentialIO } from './credentials.ts';
import {
  credentialSlot,
  externalCredentialCommand,
  hubBindingPath,
  normalizeOrigin,
  readHubBinding,
  readStoredCredential,
} from './hub.ts';
import type { Credential, CredentialSlotSelector } from './hub.ts';
import { CliError } from './util.ts';

export interface CoordinationCliArgs {
  positionals: string[];
  options: Map<string, string[]>;
  missingOptionValues: Set<string>;
  explicitOptionValues: Set<string>;
}

export interface CoordinationCliIO extends CredentialIO {
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  readStdin?: () => Promise<string>;
}

const CLAIM_STATE_SET: ReadonlySet<string> = new Set<OpsCoordClaimState>(OPS_COORD_CLAIM_STATES);
const DELIVERY_STATE_SET: ReadonlySet<string> = new Set<OpsCoordOutboxDeliveryState>(OPS_COORD_OUTBOX_DELIVERY_STATES);
const OLP_TOKEN_RE = /olp_[A-Za-z0-9._-]+/g;

export const COORDINATION_USAGE = `Usage: owenloop coordination <group> <verb> [args]

Groups and commands:
  service-identities create <name> [--hub <url>] [--json]
      Mint a zero-scope service identity (human admin) and store it in agent:<name> (store-only).
  grants create --input <file|-> [--hub <url>] [--json]
      Create a scoped coordination grant (human admin).
  grants list [--project <id>] [--agent <id>] [--namespace <ns>] [--include-revoked] [--limit <n>] [--as <slot>] [--hub <url>] [--json]
      List coordination grants (default slot: human; accepts --as agent[:<account>]|human).
  grants revoke <grantId> [--reason <text>] [--hub <url>] [--json]
      Revoke a coordination grant (human admin).
  sources list [--project <id>] [--namespace <ns>] [--path <path>] [--include-values] [--limit <n>] [--cursor <token>] [--as <slot>] [--hub <url>] [--json]
      List coordination source artifacts (default slot: agent:default; accepts --as agent[:<account>]|human).
  claims acquire --input <file|-> [--as <slot>] [--hub <url>] [--json]
      Acquire a coordination claim (default slot: agent:default; caller requestId preserved verbatim).
  claims list [--project <id>] [--namespace <ns>] [--resource-key <key>] [--state <state>] [--limit <n>] [--as <slot>] [--hub <url>] [--json]
      List coordination claims (default slot: agent:default).
  claims get <claimId> --project <id> [--include-destination] [--as <slot>] [--hub <url>] [--json]
      Inspect a coordination claim, members, events, currentFenceGeneration, and optional destination state.
  claims renew <claimId> (--project <id> --expected-generation <n> [--lease-ttl-ms <ms>] [--external-effects-possible] | --input <file|->) [--as <slot>] [--hub <url>] [--json]
      Renew an active claim lease fenced by expectedGeneration.
  claims revoke <claimId> (--project <id> [--expected-generation <n>] [--reason <text>] | --input <file|->) [--as <slot>] [--hub <url>] [--json]
      Revoke an active or reconciling claim.
  claims reconcile <claimId> --input <file|-> [--as <slot>] [--hub <url>] [--json]
      Reconcile an expired/reconciling claim (completed|revoked|expired).
  claims supersede <claimId> --input <file|-> [--as <slot>] [--hub <url>] [--json]
      Atomically supersede an active claim with a replacement claim.
  claims outcomes <claimId> --input <file|-> [--as <slot>] [--hub <url>] [--json]
      Commit outcome receipts for an active claim fenced by expectedGeneration.
  outbox list [--project <id>] [--claim <id>] [--namespace <ns>] [--resource-key <key>] [--source-workflow <id>] [--artifact-path <path>] [--delivery-state pending|acked] [--limit <n>] [--as <slot>] [--hub <url>] [--json]
      List outbox receipts (default slot: agent:default).
  outbox get <receiptKey> --project <id> [--as <slot>] [--hub <url>] [--json]
      Read one outbox receipt.
  outbox ack <receiptKey> (--project <id> --ack-key <key> | --input <file|->) [--as <slot>] [--hub <url>] [--json]
      Acknowledge an outbox receipt with a caller-owned ackKey.`;

function opt(args: CoordinationCliArgs, key: string): string | undefined {
  if (args.missingOptionValues.has(key)) {
    throw new CliError(`--${key} requires a value`);
  }
  const values = args.options.get(key);
  return values ? values[values.length - 1] : undefined;
}

function hasFlag(args: CoordinationCliArgs, key: string): boolean {
  const values = args.options.get(key);
  if (!values || values.length === 0) return false;
  const v = values[values.length - 1];
  return v === 'true' || v === '' || (v !== undefined && v !== 'false');
}

function parseIntOpt(args: CoordinationCliArgs, key: string): number | undefined {
  const raw = opt(args, key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new CliError(`--${key} must be a non-negative integer, got '${raw}'`);
  }
  return parsed;
}

function scrubTokens(message: string): string {
  return message.replace(OLP_TOKEN_RE, '[redacted]');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve the Hub origin from `.owenloop/hub.json` and/or `--hub <url>`,
 * rejecting conflicts and never silently falling back to a default hub.
 */
function resolveCoordinationHub(io: CoordinationCliIO, args: CoordinationCliArgs): string {
  const binding = readHubBinding(hubBindingPath(io.cwd));
  let bound: string | undefined;
  if (binding !== null) {
    try {
      bound = normalizeOrigin(binding.hub);
    } catch (e) {
      throw new CliError(`${(e as Error).message} — re-run \`owenloop connect\` to rebind`);
    }
  }

  const hubArg = opt(args, 'hub');
  if (hubArg !== undefined) {
    let requested: string;
    try {
      requested = normalizeOrigin(hubArg);
    } catch (e) {
      throw new CliError((e as Error).message);
    }
    if (bound !== undefined && requested !== bound) {
      throw new CliError(
        `this project is bound to ${bound}, not ${requested} — re-run \`owenloop connect\` to rebind`,
      );
    }
    return requested;
  }

  if (bound !== undefined) return bound;
  throw new CliError('this project is not bound to a hub — run `owenloop connect`, or pass --hub <url>');
}

function parseAsSlot(
  raw: string | undefined,
  defaultSlot: CredentialSlotSelector,
  humanOnly: boolean,
): CredentialSlotSelector {
  if (raw === undefined) return defaultSlot;
  const trimmed = raw.trim();
  let selected: CredentialSlotSelector;
  if (trimmed === 'human') {
    selected = { principal: 'human' };
  } else if (trimmed === 'agent') {
    selected = { principal: 'agent', account: 'default' };
  } else if (trimmed.startsWith('agent:')) {
    const account = trimmed.slice('agent:'.length);
    try {
      credentialSlot({ principal: 'agent', account });
    } catch (e) {
      throw new CliError((e as Error).message);
    }
    selected = { principal: 'agent', account };
  } else {
    throw new CliError(`invalid --as value '${raw}' — expected 'human', 'agent', or 'agent:<account>'`);
  }

  if (humanOnly && selected.principal !== 'human') {
    throw new CliError(`this command requires the 'human' credential slot; --as '${raw}' is not permitted`);
  }
  return selected;
}

async function readJsonInput(io: CoordinationCliIO, inputArg: string): Promise<Record<string, unknown>> {
  let raw: string;
  if (inputArg === '-') {
    if (!io.readStdin) {
      throw new CliError('cannot read --input -: stdin reader is not available');
    }
    raw = await io.readStdin();
  } else {
    const fullPath = resolve(io.cwd, inputArg);
    try {
      raw = readFileSync(fullPath, 'utf8');
    } catch (e) {
      throw new CliError(`cannot read --input file '${inputArg}': ${(e as Error).message}`);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (e) {
    throw new CliError(`invalid JSON in --input '${inputArg}': ${(e as Error).message}`);
  }
  if (!isPlainRecord(parsed)) {
    throw new CliError(`--input '${inputArg}' must contain a JSON object`);
  }
  return parsed;
}

async function openCoordinationClient(
  io: CoordinationCliIO,
  origin: string,
  slot: CredentialSlotSelector,
): Promise<HubCoordinationClient> {
  const slotName = credentialSlot(slot);
  const stored = readStoredCredential(origin, {
    ...slot,
    env: io.env,
    keychain: io.keychain,
  });
  if (stored === null) {
    const hint =
      slot.principal === 'human'
        ? `run \`owenloop login --hub ${origin}\``
        : `mint a service identity with \`owenloop coordination service-identities create <name> --hub ${origin}\` or pass \`--as human\``;
    throw new CliError(`no credential stored for ${origin} in slot '${slotName}' — ${hint}`);
  }

  let current: Credential =
    slot.principal === 'human' ? await ensureFreshOAuth(io, origin, slot, stored) : stored;

  const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return hubFetch(io, urlStr, init);
  }) as typeof globalThis.fetch;

  return createHubCoordinationClient({
    origin,
    getToken: async () => current.accessToken,
    fetchImpl: wrappedFetch,
    onUnauthorized: async () => {
      if (slot.principal !== 'human' || current.kind !== 'oauth') {
        return null;
      }
      current = await refreshOAuth(io, origin, slot, current);
      return current.accessToken;
    },
  });
}

function emitOutput(io: CoordinationCliIO, jsonMode: boolean, data: unknown, textFallback: string): void {
  if (jsonMode) {
    io.out(JSON.stringify(data, null, 2));
  } else {
    io.out(textFallback);
  }
}

function mapHubError(err: unknown): never {
  if (err instanceof CliError) throw err;
  if (err instanceof HubError) {
    const cleanMessage = scrubTokens(err.message);
    if (err.code !== undefined) {
      throw new CliError(`${err.code} (HTTP ${err.status}): ${cleanMessage}`);
    }
    throw new CliError(`HTTP ${err.status}: ${cleanMessage}`);
  }
  const msg = err instanceof Error ? err.message : String(err);
  throw new CliError(scrubTokens(msg));
}

export async function dispatchCoordination(io: CoordinationCliIO, args: CoordinationCliArgs): Promise<number> {
  const group = args.positionals[1];
  const verb = args.positionals[2];
  const jsonMode = hasFlag(args, 'json');

  if (!group || group === 'help') {
    io.out(COORDINATION_USAGE);
    return 0;
  }

  if (group === 'service-identities') {
    if (verb !== 'create') {
      throw new CliError(
        `unknown coordination service-identities verb '${verb ?? ''}' — expected 'create'\n\n${COORDINATION_USAGE}`,
      );
    }
    const name = args.positionals[3];
    if (!name || name.trim().length === 0) {
      throw new CliError('usage: owenloop coordination service-identities create <name> [--hub <url>] [--json]');
    }
    // Enforce human-only slot, slot name validation, and external-command refusal BEFORE any network I/O.
    const humanSlot = parseAsSlot(opt(args, 'as'), { principal: 'human' }, true);
    let targetSlotName: string;
    try {
      targetSlotName = credentialSlot({ principal: 'agent', account: name });
    } catch (e) {
      throw new CliError((e as Error).message);
    }
    if (externalCredentialCommand(io.env) !== undefined) {
      throw new CliError(
        'an external credential command is configured (OWENLOOP_CREDENTIAL_COMMAND), so it — not the ' +
          'local store — supplies credentials for this hub; unset it to store minted service identities',
      );
    }

    const origin = resolveCoordinationHub(io, args);
    const client = await openCoordinationClient(io, origin, humanSlot);
    let minted;
    try {
      minted = await client.createServiceIdentity({ name });
    } catch (e) {
      mapHubError(e);
    }

    let storage: 'keychain' | 'file';
    try {
      storage = await storeCredential(
        io,
        origin,
        { principal: 'agent', account: name },
        { kind: 'agent', accessToken: minted.token },
      );
    } catch (e) {
      const storeErr = scrubTokens(e instanceof Error ? e.message : String(e));
      throw new CliError(
        `service identity '${name}' (${minted.agentId}) was minted on ${origin} but could not be stored locally: ${storeErr}`,
      );
    }

    const summary = {
      ok: true,
      hub: origin,
      agentId: minted.agentId,
      tokenId: minted.tokenId,
      name: minted.name,
      scopes: minted.scopes,
      slot: targetSlotName,
      storage,
    };
    emitOutput(
      io,
      jsonMode,
      summary,
      `Minted zero-scope service identity '${summary.name}' (${summary.agentId}, tokenId=${summary.tokenId}) and stored it in ${summary.slot} (${summary.storage}).`,
    );
    return 0;
  }

  if (group === 'grants') {
    if (verb === 'create') {
      const humanSlot = parseAsSlot(opt(args, 'as'), { principal: 'human' }, true);
      const inputArg = opt(args, 'input');
      if (!inputArg) {
        throw new CliError('grants create requires --input <file|->');
      }
      const payload = await readJsonInput(io, inputArg);
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, humanSlot);
      try {
        const res = await client.createGrant(payload as unknown as OpsCoordCreateGrantRequest);
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'list') {
      const slot = parseAsSlot(opt(args, 'as'), { principal: 'human' }, false);
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      const projectId = opt(args, 'project');
      const agentId = opt(args, 'agent');
      const namespace = opt(args, 'namespace');
      const includeRevoked = args.options.has('include-revoked') ? hasFlag(args, 'include-revoked') : undefined;
      const limit = parseIntOpt(args, 'limit');
      try {
        const res = await client.listGrants({
          ...(projectId === undefined ? {} : { projectId }),
          ...(agentId === undefined ? {} : { agentId }),
          ...(namespace === undefined ? {} : { namespace }),
          ...(includeRevoked === undefined ? {} : { includeRevoked }),
          ...(limit === undefined ? {} : { limit }),
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'revoke') {
      const humanSlot = parseAsSlot(opt(args, 'as'), { principal: 'human' }, true);
      const grantId = args.positionals[3];
      if (!grantId) {
        throw new CliError('usage: owenloop coordination grants revoke <grantId> [--reason <text>] [--hub <url>] [--json]');
      }
      const reason = opt(args, 'reason');
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, humanSlot);
      try {
        const res = await client.revokeGrant({
          grantId,
          ...(reason === undefined ? {} : { reason }),
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    throw new CliError(`unknown coordination grants verb '${verb ?? ''}' — expected create|list|revoke`);
  }

  if (group === 'sources') {
    const defaultAgentSlot: CredentialSlotSelector = { principal: 'agent', account: 'default' };
    const slot = parseAsSlot(opt(args, 'as'), defaultAgentSlot, false);

    if (verb === 'list') {
      const projectId = opt(args, 'project');
      const namespace = opt(args, 'namespace');
      const path = opt(args, 'path');
      const includeValues = args.options.has('include-values') ? hasFlag(args, 'include-values') : undefined;
      const limit = parseIntOpt(args, 'limit');
      const cursor = opt(args, 'cursor');
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.listSources({
          ...(projectId === undefined ? {} : { projectId }),
          ...(namespace === undefined ? {} : { namespace }),
          ...(path === undefined ? {} : { path }),
          ...(includeValues === undefined ? {} : { includeValues }),
          ...(limit === undefined ? {} : { limit }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    throw new CliError(`unknown coordination sources verb '${verb ?? ''}' — expected list`);
  }

  if (group === 'claims') {
    const defaultAgentSlot: CredentialSlotSelector = { principal: 'agent', account: 'default' };
    const slot = parseAsSlot(opt(args, 'as'), defaultAgentSlot, false);

    if (verb === 'acquire') {
      const inputArg = opt(args, 'input');
      if (!inputArg) throw new CliError('claims acquire requires --input <file|->');
      const payload = await readJsonInput(io, inputArg);
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.acquireClaim(payload as unknown as OpsCoordAcquireClaimRequest);
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'list') {
      const projectId = opt(args, 'project');
      const namespace = opt(args, 'namespace');
      const resourceKey = opt(args, 'resource-key');
      const stateRaw = opt(args, 'state');
      if (stateRaw !== undefined && !CLAIM_STATE_SET.has(stateRaw)) {
        throw new CliError(
          `invalid --state '${stateRaw}' — expected one of: ${OPS_COORD_CLAIM_STATES.join(', ')}`,
        );
      }
      const limit = parseIntOpt(args, 'limit');
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.listClaims({
          ...(projectId === undefined ? {} : { projectId }),
          ...(namespace === undefined ? {} : { namespace }),
          ...(resourceKey === undefined ? {} : { resourceKey }),
          ...(stateRaw === undefined ? {} : { state: stateRaw as OpsCoordClaimState }),
          ...(limit === undefined ? {} : { limit }),
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'get') {
      const claimId = args.positionals[3];
      const projectId = opt(args, 'project');
      if (!claimId || !projectId) {
        throw new CliError(
          'usage: owenloop coordination claims get <claimId> --project <id> [--include-destination] [--as <slot>] [--hub <url>] [--json]',
        );
      }
      const includeDestination = args.options.has('include-destination')
        ? hasFlag(args, 'include-destination')
        : undefined;
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.getClaim({
          claimId,
          projectId,
          ...(includeDestination === undefined ? {} : { includeDestination }),
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'renew') {
      const claimId = args.positionals[3];
      if (!claimId) {
        throw new CliError(
          'usage: owenloop coordination claims renew <claimId> (--project <id> --expected-generation <n> [--lease-ttl-ms <ms>] [--external-effects-possible] | --input <file|->)',
        );
      }
      const inputArg = opt(args, 'input');
      let req: OpsCoordRenewClaimRequest;
      if (inputArg !== undefined) {
        const payload = await readJsonInput(io, inputArg);
        req = { ...(payload as unknown as Omit<OpsCoordRenewClaimRequest, 'claimId'>), claimId };
      } else {
        const projectId = opt(args, 'project');
        const expectedGeneration = parseIntOpt(args, 'expected-generation');
        if (!projectId || expectedGeneration === undefined) {
          throw new CliError('claims renew requires --project <id> and --expected-generation <n> (or --input <file|->)');
        }
        const leaseTtlMs = parseIntOpt(args, 'lease-ttl-ms');
        const externalEffectsPossible = args.options.has('external-effects-possible')
          ? hasFlag(args, 'external-effects-possible')
          : undefined;
        req = {
          claimId,
          projectId,
          expectedGeneration,
          ...(leaseTtlMs === undefined ? {} : { leaseTtlMs }),
          ...(externalEffectsPossible === undefined ? {} : { externalEffectsPossible }),
        };
      }
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.renewClaim(req);
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'revoke') {
      const claimId = args.positionals[3];
      if (!claimId) {
        throw new CliError(
          'usage: owenloop coordination claims revoke <claimId> (--project <id> [--expected-generation <n>] [--reason <text>] | --input <file|->)',
        );
      }
      const inputArg = opt(args, 'input');
      let req: OpsCoordRevokeClaimRequest;
      if (inputArg !== undefined) {
        const payload = await readJsonInput(io, inputArg);
        req = { ...(payload as unknown as Omit<OpsCoordRevokeClaimRequest, 'claimId'>), claimId };
      } else {
        const projectId = opt(args, 'project');
        if (!projectId) {
          throw new CliError('claims revoke requires --project <id> (or --input <file|->)');
        }
        const expectedGeneration = parseIntOpt(args, 'expected-generation');
        const reason = opt(args, 'reason');
        req = {
          claimId,
          projectId,
          ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
          ...(reason === undefined ? {} : { reason }),
        };
      }
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.revokeClaim(req);
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'reconcile') {
      const claimId = args.positionals[3];
      const inputArg = opt(args, 'input');
      if (!claimId || !inputArg) {
        throw new CliError('usage: owenloop coordination claims reconcile <claimId> --input <file|-> [--as <slot>] [--hub <url>] [--json]');
      }
      const payload = await readJsonInput(io, inputArg);
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.reconcileClaim({
          ...(payload as unknown as Omit<OpsCoordReconcileClaimRequest, 'claimId'>),
          claimId,
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'supersede') {
      const claimId = args.positionals[3];
      const inputArg = opt(args, 'input');
      if (!claimId || !inputArg) {
        throw new CliError('usage: owenloop coordination claims supersede <claimId> --input <file|-> [--as <slot>] [--hub <url>] [--json]');
      }
      const payload = await readJsonInput(io, inputArg);
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.supersedeClaim({
          ...(payload as unknown as Omit<OpsCoordSupersedeClaimRequest, 'claimId'>),
          claimId,
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'outcomes') {
      const claimId = args.positionals[3];
      const inputArg = opt(args, 'input');
      if (!claimId || !inputArg) {
        throw new CliError('usage: owenloop coordination claims outcomes <claimId> --input <file|-> [--as <slot>] [--hub <url>] [--json]');
      }
      const payload = await readJsonInput(io, inputArg);
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.commitOutcomes({
          ...(payload as unknown as Omit<OpsCoordCommitOutcomesRequest, 'claimId'>),
          claimId,
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    throw new CliError(
      `unknown coordination claims verb '${verb ?? ''}' — expected acquire|list|get|renew|revoke|reconcile|supersede|outcomes`,
    );
  }

  if (group === 'outbox') {
    const defaultAgentSlot: CredentialSlotSelector = { principal: 'agent', account: 'default' };
    const slot = parseAsSlot(opt(args, 'as'), defaultAgentSlot, false);

    if (verb === 'list') {
      const projectId = opt(args, 'project');
      const claimId = opt(args, 'claim');
      const namespace = opt(args, 'namespace');
      const resourceKey = opt(args, 'resource-key');
      const sourceWorkflowId = opt(args, 'source-workflow');
      const artifactPath = opt(args, 'artifact-path');
      const deliveryStateRaw = opt(args, 'delivery-state');
      if (deliveryStateRaw !== undefined && !DELIVERY_STATE_SET.has(deliveryStateRaw)) {
        throw new CliError(
          `invalid --delivery-state '${deliveryStateRaw}' — expected one of: ${OPS_COORD_OUTBOX_DELIVERY_STATES.join(', ')}`,
        );
      }
      const limit = parseIntOpt(args, 'limit');
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.listOutbox({
          ...(projectId === undefined ? {} : { projectId }),
          ...(claimId === undefined ? {} : { claimId }),
          ...(namespace === undefined ? {} : { namespace }),
          ...(resourceKey === undefined ? {} : { resourceKey }),
          ...(sourceWorkflowId === undefined ? {} : { sourceWorkflowId }),
          ...(artifactPath === undefined ? {} : { artifactPath }),
          ...(deliveryStateRaw === undefined ? {} : { deliveryState: deliveryStateRaw as OpsCoordOutboxDeliveryState }),
          ...(limit === undefined ? {} : { limit }),
        });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'get') {
      const receiptKey = args.positionals[3];
      const projectId = opt(args, 'project');
      if (!receiptKey || !projectId) {
        throw new CliError('usage: owenloop coordination outbox get <receiptKey> --project <id> [--as <slot>] [--hub <url>] [--json]');
      }
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.getOutboxReceipt({ receiptKey, projectId });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    if (verb === 'ack') {
      const receiptKey = args.positionals[3];
      if (!receiptKey) {
        throw new CliError(
          'usage: owenloop coordination outbox ack <receiptKey> (--project <id> --ack-key <key> | --input <file|->) [--as <slot>] [--hub <url>] [--json]',
        );
      }
      const inputArg = opt(args, 'input');
      let projectId: string;
      let ackKey: string;
      if (inputArg !== undefined) {
        const payload = await readJsonInput(io, inputArg);
        if (typeof payload['projectId'] !== 'string' || typeof payload['ackKey'] !== 'string') {
          throw new CliError('outbox ack --input JSON must contain string projectId and ackKey');
        }
        projectId = payload['projectId'];
        ackKey = payload['ackKey'];
      } else {
        const p = opt(args, 'project');
        const k = opt(args, 'ack-key');
        if (!p || !k) {
          throw new CliError('outbox ack requires --project <id> and --ack-key <key> (or --input <file|->)');
        }
        projectId = p;
        ackKey = k;
      }
      const origin = resolveCoordinationHub(io, args);
      const client = await openCoordinationClient(io, origin, slot);
      try {
        const res = await client.ackOutboxReceipt({ receiptKey, projectId, ackKey });
        emitOutput(io, jsonMode, res, res.text);
        return 0;
      } catch (e) {
        mapHubError(e);
      }
    }

    throw new CliError(`unknown coordination outbox verb '${verb ?? ''}' — expected list|get|ack`);
  }

  throw new CliError(
    `unknown coordination group '${group}' — expected service-identities|grants|sources|claims|outbox\n\n${COORDINATION_USAGE}`,
  );
}
