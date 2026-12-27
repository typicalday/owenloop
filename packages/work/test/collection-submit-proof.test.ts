import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { mainAsync } from '../../../src/cli.ts';
import {
  DSSE_SSH_NAMESPACE,
  buildEnrollmentGrant,
  buildSubmissionRecord,
  createSshSigner,
  dsseSignEnrollmentGrant,
  dsseSignSubmission,
  publicKeyDescriptor,
  valueDigestHex,
  type GrantScope,
  type PrincipalKeyManager,
} from '../../../src/crypto/index.ts';
import { buildDef } from '../../../src/defs.ts';
import { Engine, type Order } from '../../../src/engine.ts';
import { createDefInstructionSource } from '../../../src/order-resolver.ts';
import { elementPath, isMemberOf, parseElement, sealStem } from '../../../src/paths.ts';
import { openStore } from '../../../src/store.ts';
import type { WorkflowDef } from '../../../src/types.ts';
import { kcHuman, makeIo } from '../../../test/hubkit.ts';
import { createConsumedVerifier } from '../src/consumed-verifier.ts';
import { createExecLoop } from '../src/exec/loop.ts';
import type { InstructionResolver } from '../src/exec/instructions.ts';
import type { CommandResult, CommandRunner } from '../src/exec/runner.ts';
import { createHoldMcp } from '../src/hold/mcp.ts';
import type { ManagedShiftPolicySnapshot } from '../src/host/snapshot.ts';
import { bindTrustedReferenceV2 } from '../src/hosted/trusted-input-binding.ts';
import type { TrustedReferenceV2 } from '../src/hosted/trusted-reference-v2.ts';
import { createHubClient, type HubClient } from '../src/hub/client.ts';
import {
  type CollectionReserveRequest,
  type CollectionReserveResponse,
  type CollectionSubmitRequest,
  type CollectionSubmitResponse,
  type ContactHolder,
  type GetOrderResponse,
  type OrderPacket,
} from '../src/hub/types.ts';
import type { ToolCallContext, ToolRegistration } from '../src/mcp/server.ts';
import { collectionIdempotencyKey, type SubmissionKeyManager } from '../src/submit-proof.ts';

const ORIGIN = 'https://hub.collection-e2e.test';
const HOLDER: ContactHolder = { kind: 'exec', id: 'collection-e2e:worker' };
const CTX: ToolCallContext = { cancelled: false, onCancel: () => {}, sendProgress: () => {} };

function sshKeygenWorks(): boolean {
  try {
    execFileSync('ssh-keygen', ['-Y', 'find-principals'], { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch (error) {
    return typeof (error as { status?: unknown }).status === 'number';
  }
}

const OPENSSH_SKIP = !sshKeygenWorks() && 'host ssh-keygen lacks -Y support';

interface RealTrustFixture {
  dir: string;
  env: Record<string, string | undefined>;
  orgRootKeyPath: string;
  orgRootPublicKey: string;
  machineKeyPath: string;
  machinePublicKey: string;
  machineKeyId: string;
  principalKeys: SubmissionKeyManager;
  hostPolicySnapshot: ManagedShiftPolicySnapshot;
  cleanup: () => void;
}

async function createRealTrustFixture(): Promise<RealTrustFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'owenloop-collection-e2e-'));
  const homeDir = join(dir, 'home');
  const configDir = join(homeDir, '.owenloop');
  const grantsPath = join(configDir, 'grants');
  mkdirSync(grantsPath, { recursive: true });

  const orgRootKeyPath = join(dir, 'org-root');
  const machineKeyPath = join(dir, 'machine');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', orgRootKeyPath], {
    stdio: 'ignore',
    timeout: 15_000,
  });
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', machineKeyPath], {
    stdio: 'ignore',
    timeout: 15_000,
  });

  const orgRootPublicKey = readFileSync(`${orgRootKeyPath}.pub`, 'utf8').trim();
  const machinePublicKey = readFileSync(`${machineKeyPath}.pub`, 'utf8').trim();
  const orgRootDesc = publicKeyDescriptor(orgRootPublicKey);
  const machineDesc = publicKeyDescriptor(machinePublicKey);

  const scope: GrantScope = {
    pools: '*',
    labels: '*',
    namespaces: '*',
    delegation: { allowed: false },
  };
  const grant = buildEnrollmentGrant({
    newKey: machineDesc,
    principal: { kind: 'machine', id: 'collection-e2e-machine' },
    grantedBy: orgRootDesc.keyid,
    validFrom: 0,
    scope,
  });
  const rootSigner = createSshSigner({
    namespace: DSSE_SSH_NAMESPACE,
    signKeyPath: orgRootKeyPath,
  });
  const signedGrant = await dsseSignEnrollmentGrant(Buffer.from(JSON.stringify(grant), 'utf8'), rootSigner);
  rootSigner.dispose?.();

  writeFileSync(join(configDir, 'org-root.pub'), `${orgRootPublicKey}\n`, 'utf8');
  writeFileSync(join(grantsPath, 'machine.grant.dsse'), JSON.stringify(signedGrant.envelope), 'utf8');

  const env: Record<string, string | undefined> = {
    HOME: homeDir,
    OWENLOOP_CONFIG_DIR: configDir,
  };
  const principalKeys: SubmissionKeyManager = {
    resolveRef: (origin) => ({ origin, kind: 'machine', id: 'local' }),
    inspect: async () => ({
      exists: true,
      source: 'generated',
      backend: 'file',
      publicKey: machineDesc,
    }),
    withSigningKey: async (_ref, callback) => callback(machineKeyPath),
  };

  const hostPolicySnapshot: ManagedShiftPolicySnapshot = {
    version: 1,
    shiftId: 'shift-collection-e2e',
    revision: 1,
    policy: {
      defPolicy: 'enforce',
      artifactPolicy: 'enforce',
      allowCommandLane: true,
      permissionModeCeiling: 'auto-safe',
      allowedWorkdirRoots: [dir],
      defApprovalMode: 'signers',
      allowHubAutoFetch: false,
    },
    approvedSignerKeyIds: [orgRootDesc.keyid, machineDesc.keyid],
    rosterOverrides: { roles: [] },
  };

  return {
    dir,
    env,
    orgRootKeyPath,
    orgRootPublicKey,
    machineKeyPath,
    machinePublicKey,
    machineKeyId: machineDesc.keyid,
    principalKeys,
    hostPolicySnapshot,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function collectionWorkflow(mode: 'agent' | 'command' = 'agent'): WorkflowDef {
  return buildDef({
    name: mode === 'command' ? 'collection-cmd-e2e' : 'collection-e2e',
    inputs: [{ name: 'seed', seedOwed: true }],
    steps: [
      {
        name: 'gather',
        consumes: ['seed'],
        produces: [
          {
            name: 'items[]',
            schema:
              mode === 'command'
                ? {
                    type: 'object',
                    required: ['kind', 'exitCode', 'payload'],
                    properties: {
                      kind: { const: 'command-receipt' },
                      exitCode: { const: 0 },
                      payload: {
                        type: 'object',
                        required: ['id'],
                        properties: { id: { type: 'string' } },
                      },
                    },
                  }
                : {
                    type: 'object',
                    required: ['id'],
                    properties: { id: { type: 'string' } },
                  },
          },
        ],
        ...(mode === 'command' ? { executor: 'command', command: 'echo ok' } : {}),
      },
      {
        name: 'process',
        consumes: ['items[$i]'],
        produces: ['items[$i].done'],
        parallel: 4,
      },
      {
        name: 'reduce',
        consumes: ['items[*]'],
        produces: ['summary'],
      },
    ],
  });
}

interface ReservationEntry {
  index: number;
  memberPath: string;
  sealPath: string;
  sealVersion: number;
  committed?: CollectionSubmitResponse;
}

interface FakeHubFaults {
  reserveStatusOnce?: number;
  submitStatusOnce?: number;
  submitFailAfterCommitOnce?: number;
  force404?: boolean;
}

class RealEngineCollectionHub {
  readonly store = openStore(':memory:');
  readonly def: WorkflowDef;
  readonly engine: Engine;
  readonly proofs = new Map<string, string>();
  readonly reservations = new Map<string, ReservationEntry>();
  readonly orderCache = new Map<string, Order>();
  readonly reserveLog: Array<CollectionReserveRequest & { replayed: boolean; index: number }> = [];
  readonly submitCollectionLog: CollectionSubmitRequest[] = [];
  readonly legacySubmitLog: Array<Record<string, unknown>> = [];
  faults: FakeHubFaults;

  constructor(def: WorkflowDef, faults: FakeHubFaults = {}) {
    this.def = def;
    this.faults = faults;
    this.engine = new Engine(this.store, () => this.def, {
      instructionSource: createDefInstructionSource([this.def]),
    });
  }

  close(): void {
    this.store.close();
  }

  startWorkflow(seed: Record<string, unknown> = { topic: 'audit-item-2' }): string {
    return this.engine.createInstance(this.def.name, { provide: { seed } });
  }

  tickOrders(wf: string, now = 1_000): Order[] {
    const orders = this.engine.tick(wf, { now }).orders;
    for (const order of orders) {
      this.orderCache.set(`${wf}/${order.run}`, order);
    }
    return orders;
  }

  orderPacketFor(wf: string, run: string): OrderPacket {
    const raw = this.orderCache.get(`${wf}/${run}`);
    assert.ok(raw !== undefined, `order not cached for ${wf}/${run}`);
    const consumesProofMap: Record<string, string> = {};
    for (const inputPath of raw.inputs) {
      const version = raw.consumedFingerprint?.[inputPath];
      if (version === undefined) continue;
      const proof = this.proofs.get(`${wf}:${inputPath}@${version}`);
      if (proof !== undefined) consumesProofMap[inputPath] = proof;
    }
    return {
      ...(raw as unknown as OrderPacket),
      ...(Object.keys(consumesProofMap).length > 0 ? { consumesProof: JSON.stringify(consumesProofMap) } : {}),
    };
  }

  trustedReferenceFor(wf: string, run: string): TrustedReferenceV2 {
    const packet = this.orderPacketFor(wf, run);
    const inputs = packet.inputs.map((inputPath) => {
      const art = this.store.getArtifact(wf, inputPath);
      assert.ok(art !== undefined, `missing artifact ${inputPath} in engine store`);
      return {
        path: inputPath,
        version: art.version,
        present: true as const,
        value: art.value,
      };
    });
    return {
      protocol: 'trusted-reference-read-v2',
      state: 'available',
      workflow: wf,
      run,
      order: packet,
      inputs,
      lease: { claimed: true },
    };
  }

  private nextFreeIndex(wf: string, stem: string): number {
    const used = new Set<number>();
    for (const art of this.store.listArtifacts(wf)) {
      const el = parseElement(art.path);
      if (el && el.stem === stem) used.add(el.index);
    }
    for (const [key, entry] of this.reservations.entries()) {
      if (key.startsWith(`${wf}:`) && entry.sealPath === `${stem}.sealed`) {
        used.add(entry.index);
      }
    }
    let idx = 0;
    while (used.has(idx)) idx += 1;
    return idx;
  }

  handleRoute(method: string, pathname: string, rawBody: string | undefined): {
    status: number;
    json: unknown;
    headers?: Record<string, string>;
  } {
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    if (method === 'POST' && pathname === '/api/stage_enrollment') {
      return { status: 404, json: {} };
    }
    if (method === 'POST' && pathname === '/api/heartbeat') {
      return { status: 200, json: { text: '' } };
    }
    if (method === 'POST' && pathname === '/api/release') {
      return { status: 200, json: { text: '' } };
    }
    if (method === 'POST' && pathname === '/api/get_order') {
      const wf = String(body['workflow']);
      const run = String(body['run']);
      const packet = this.orderPacketFor(wf, run);
      const response: GetOrderResponse = {
        text: '',
        workflow: wf,
        run,
        order: packet,
        lease: { claimed: true },
      };
      return { status: 200, json: response };
    }
    if (method === 'POST' && pathname === '/api/collection/reserve-v1') {
      if (this.faults.force404) {
        return { status: 404, json: { message: 'Not Found' } };
      }
      if (this.faults.reserveStatusOnce !== undefined) {
        const status = this.faults.reserveStatusOnce;
        this.faults.reserveStatusOnce = undefined;
        return {
          status,
          json: { error: 'transient_reserve', message: `HTTP ${status}` },
          headers: status === 429 ? { 'retry-after': '0' } : undefined,
        };
      }
      const req = body as unknown as CollectionReserveRequest;
      const stem = sealStem(req.path);
      assert.ok(stem !== null && stem !== '', `invalid seal path ${req.path}`);
      const order = this.orderCache.get(`${req.workflow}/${req.run}`);
      assert.ok(order !== undefined, `unknown order ${req.workflow}/${req.run}`);
      const owed = order.owes.find((entry) => entry.path === req.path);
      assert.ok(owed?.version !== undefined, `missing owed version for ${req.path}`);

      const resKey = `${req.workflow}:${req.run}:${req.path}:${req.idempotencyKey}`;
      const existing = this.reservations.get(resKey);
      if (existing !== undefined) {
        this.reserveLog.push({ ...req, replayed: true, index: existing.index });
        const reply: CollectionReserveResponse = {
          text: `replayed ${existing.memberPath}`,
          ok: true,
          index: existing.index,
          memberPath: existing.memberPath,
          sealPath: existing.sealPath,
          sealVersion: existing.sealVersion,
          replayed: true,
        };
        return { status: 200, json: reply };
      }

      const index = this.nextFreeIndex(req.workflow, stem);
      const entry: ReservationEntry = {
        index,
        memberPath: elementPath(stem, index),
        sealPath: req.path,
        sealVersion: owed.version,
      };
      this.reservations.set(resKey, entry);
      this.reserveLog.push({ ...req, replayed: false, index });
      const reply: CollectionReserveResponse = {
        text: `reserved ${entry.memberPath}`,
        ok: true,
        index: entry.index,
        memberPath: entry.memberPath,
        sealPath: entry.sealPath,
        sealVersion: entry.sealVersion,
        replayed: false,
      };
      return { status: 200, json: reply };
    }
    if (method === 'POST' && pathname === '/api/submit/collection-v1') {
      if (this.faults.force404) {
        return { status: 404, json: { message: 'Not Found' } };
      }
      const req = body as unknown as CollectionSubmitRequest;
      this.submitCollectionLog.push(req);
      if (this.faults.submitStatusOnce !== undefined) {
        const status = this.faults.submitStatusOnce;
        this.faults.submitStatusOnce = undefined;
        return {
          status,
          json: { error: 'transient_submit', message: `HTTP ${status}` },
          headers: status === 429 ? { 'retry-after': '0' } : undefined,
        };
      }
      const resKey = `${req.workflow}:${req.run}:${req.path}:${req.idempotencyKey}`;
      const entry = this.reservations.get(resKey);
      assert.ok(entry !== undefined, `missing reservation for ${resKey}`);
      assert.equal(req.index, entry.index, 'submit index must match reserved index');
      assert.equal(req.expectedVersion, entry.sealVersion, 'submit expectedVersion must match reserved sealVersion');

      if (entry.committed !== undefined) {
        return { status: 200, json: { ...entry.committed, replayed: true } };
      }

      const emitRes = this.engine.emit(req.workflow, req.run, [
        { value: req.value as Record<string, unknown>, index: entry.index },
      ]);
      assert.equal(emitRes.outcome, 'emitted', `expected emit outcome 'emitted', got ${emitRes.outcome}`);
      assert.deepEqual(emitRes.created, [entry.memberPath]);
      if (typeof req.proof === 'string') {
        this.proofs.set(`${req.workflow}:${entry.memberPath}@1`, req.proof);
      }

      let closed = false;
      let sealedPath: string | undefined;
      if (req.done !== false) {
        const sealRes = this.engine.seal(req.workflow, req.run, {});
        assert.equal(sealRes.outcome, 'green');
        const sealArt = this.store.getArtifact(req.workflow, entry.sealPath);
        assert.ok(sealArt !== undefined);
        assert.equal(sealArt.version, entry.sealVersion);
        if (typeof req.proof === 'string') {
          this.proofs.set(`${req.workflow}:${entry.sealPath}@${sealArt.version}`, req.proof);
        }
        this.engine.close(req.workflow, req.run);
        closed = true;
        sealedPath = entry.sealPath;
      }

      const reply: CollectionSubmitResponse = {
        text: closed ? `emitted ${entry.memberPath} and sealed ${entry.sealPath}` : `emitted ${entry.memberPath}`,
        outcome: 'green',
        closed,
        conditionApplied: 'collection-reserve-v1',
        emittedPath: entry.memberPath,
        ...(sealedPath !== undefined ? { sealedPath } : {}),
        replayed: false,
      };
      entry.committed = reply;

      if (this.faults.submitFailAfterCommitOnce !== undefined) {
        const status = this.faults.submitFailAfterCommitOnce;
        this.faults.submitFailAfterCommitOnce = undefined;
        return {
          status,
          json: { error: 'gateway_timeout_after_commit', message: `HTTP ${status}` },
        };
      }
      return { status: 200, json: reply };
    }
    if (method === 'POST' && pathname === '/api/submit') {
      this.legacySubmitLog.push(body);
      return { status: 200, json: { text: 'legacy', outcome: 'green', closed: true } };
    }
    return { status: 404, json: { message: `unexpected route ${method} ${pathname}` } };
  }

  createFetch(): typeof fetch {
    return (async (input, init) => {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      const reply = this.handleRoute(method, url.pathname, rawBody);
      return new Response(JSON.stringify(reply.json), {
        status: reply.status,
        headers: {
          'content-type': 'application/json',
          ...(reply.headers ?? {}),
        },
      });
    }) as typeof fetch;
  }

  createClient(): HubClient {
    return createHubClient({
      origin: ORIGIN,
      getToken: async () => 'tok-collection-e2e',
      fetchImpl: this.createFetch(),
    });
  }
}

function findTool(tools: ToolRegistration[], name: string): ToolRegistration {
  const found = tools.find((candidate) => candidate.name === name);
  assert.ok(found !== undefined, `tool ${name} not found`);
  return found;
}

async function verifyDownstreamMapAndReduce(
  hub: RealEngineCollectionHub,
  wf: string,
  trust: RealTrustFixture,
  expectedCount: number,
): Promise<void> {
  const consumedVerifier = createConsumedVerifier({
    env: trust.env,
    now: () => Date.now() + 1_000,
    hostPolicySnapshot: trust.hostPolicySnapshot,
  });

  const downstream = hub.tickOrders(wf, 2_000);
  const mapOrders = downstream.filter((order) => order.step === 'process').sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const reduceOrders = downstream.filter((order) => order.step === 'reduce');
  assert.equal(mapOrders.length, expectedCount, `expected ${expectedCount} map orders`);
  assert.equal(reduceOrders.length, 1, 'expected 1 reduce order after seal');

  const processStep = hub.def.steps.find((s) => s.name === 'process')!;
  const reduceStep = hub.def.steps.find((s) => s.name === 'reduce')!;

  for (const mapOrder of mapOrders) {
    const packet = hub.orderPacketFor(wf, mapOrder.run);
    const gate = await consumedVerifier(packet, { hardRule: true, callsProducers: {} });
    assert.equal(gate.ok, true, `map order ${mapOrder.key} failed consumedVerifier: ${gate.ok ? '' : gate.reason}`);

    const bound = await bindTrustedReferenceV2({
      response: hub.trustedReferenceFor(wf, mapOrder.run),
      expected: {
        workflow: wf,
        run: mapOrder.run,
        defDigest: mapOrder.defDigest,
        step: processStep.name,
        key: mapOrder.key,
      },
      step: processStep,
      declaredInputs: hub.def.inputs,
      consumedVerifier,
      callsProducers: {},
      hardRule: true,
    });
    assert.equal(bound.ok, true, `map order ${mapOrder.key} failed bindTrustedReferenceV2: ${bound.ok ? '' : bound.reason}`);
  }

  const reduceOrder = reduceOrders[0]!;
  const reducePacket = hub.orderPacketFor(wf, reduceOrder.run);
  assert.ok(reducePacket.inputs.includes('items.sealed'), 'reduce order must consume items.sealed');
  for (let i = 0; i < expectedCount; i++) {
    assert.ok(reducePacket.inputs.includes(`items[${i}]`), `reduce order must consume items[${i}]`);
  }
  const reduceGate = await consumedVerifier(reducePacket, { hardRule: true, callsProducers: {} });
  assert.equal(reduceGate.ok, true, `reduce order failed consumedVerifier: ${reduceGate.ok ? '' : reduceGate.reason}`);

  const reduceBound = await bindTrustedReferenceV2({
    response: hub.trustedReferenceFor(wf, reduceOrder.run),
    expected: {
      workflow: wf,
      run: reduceOrder.run,
      defDigest: reduceOrder.defDigest,
      step: reduceStep.name,
      key: reduceOrder.key,
    },
    step: reduceStep,
    declaredInputs: hub.def.inputs,
    consumedVerifier,
    callsProducers: {},
    hardRule: true,
  });
  assert.equal(reduceBound.ok, true, `reduce order failed bindTrustedReferenceV2: ${reduceBound.ok ? '' : reduceBound.reason}`);
}

test('E2E hold/mcp: streaming done:false -> done:true and single-call omitted done pass Engine, createConsumedVerifier (enforce+snapshot), and bindTrustedReferenceV2', { skip: OPENSSH_SKIP }, async () => {
  const trust = await createRealTrustFixture();
  try {
    // Part A: streaming done:false then closing done:true (with a transient 503 replay in the middle)
    {
      const hub = new RealEngineCollectionHub(collectionWorkflow('agent'), {
        submitFailAfterCommitOnce: 503,
      });
      try {
        const wf = hub.startWorkflow();
        const [gather] = hub.tickOrders(wf, 1_000);
        assert.ok(gather !== undefined && gather.step === 'gather');

        const gatherStep = hub.def.steps.find((s) => s.name === 'gather')!;
        const mount = createHoldMcp({
          hub: hub.createClient(),
          workflow: wf,
          run: gather.run,
          workdir: trust.dir,
          origin: ORIGIN,
          sleep: async () => {},
          now: () => Date.now(),
          err: () => {},
          principalKeys: trust.principalKeys,
          modelOrderVerifier: async () => ({ ok: true, step: gatherStep }),
          consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
        });
        const submit = findTool(mount.tools, 'submit');

        // First call commits slot 0 in Engine then simulates a lost 503 ACK
        const firstTry = await submit.handler({ path: 'items.sealed', value: { id: 'alpha' }, done: false }, CTX);
        assert.equal(firstTry.isError, true);

        // Retry replays the exact same col1: key, slot 0 (replayed: true), and produces zero duplicate slots in Engine
        const replay = await submit.handler({ path: 'items.sealed', value: { id: 'alpha' }, done: false }, CTX);
        assert.equal(replay.isError, undefined, replay.content[0]!.text);
        const replayBody = JSON.parse(replay.content[0]!.text) as { closed: boolean; replayed?: boolean; emittedPath?: string };
        assert.equal(replayBody.closed, false);
        assert.equal(replayBody.replayed, true);
        assert.equal(replayBody.emittedPath, 'items[0]');
        assert.equal(hub.reserveLog.length, 2);
        assert.equal(hub.reserveLog[0]!.idempotencyKey, hub.reserveLog[1]!.idempotencyKey);
        assert.equal(hub.reserveLog[1]!.replayed, true);
        assert.equal(hub.reserveLog[1]!.index, 0);
        assert.equal(hub.submitCollectionLog.length, 2);
        assert.equal(hub.submitCollectionLog[0]!.idempotencyKey, hub.submitCollectionLog[1]!.idempotencyKey);

        // Closing done:true emits items[1] and seals items.sealed
        const closeRes = await submit.handler({ path: 'items.sealed', value: { id: 'beta' }, done: true }, CTX);
        assert.equal(closeRes.isError, undefined, closeRes.content[0]!.text);
        const closeBody = JSON.parse(closeRes.content[0]!.text) as { closed: boolean; emittedPath?: string; sealedPath?: string };
        assert.equal(closeBody.closed, true);
        assert.equal(closeBody.emittedPath, 'items[1]');
        assert.equal(closeBody.sealedPath, 'items.sealed');
        assert.equal(hub.legacySubmitLog.length, 0);

        const emittedMembers = hub.store.listArtifacts(wf).filter((a) => isMemberOf('items', a.path));
        assert.deepEqual(emittedMembers.map((a) => a.path).sort(), ['items[0]', 'items[1]']);

        await verifyDownstreamMapAndReduce(hub, wf, trust, 2);
      } finally {
        hub.close();
      }
    }

    // Part B: single-call sealing (done omitted)
    {
      const hub = new RealEngineCollectionHub(collectionWorkflow('agent'));
      try {
        const wf = hub.startWorkflow();
        const [gather] = hub.tickOrders(wf, 1_000);
        assert.ok(gather !== undefined);

        const gatherStep = hub.def.steps.find((s) => s.name === 'gather')!;
        const mount = createHoldMcp({
          hub: hub.createClient(),
          workflow: wf,
          run: gather.run,
          workdir: trust.dir,
          origin: ORIGIN,
          sleep: async () => {},
          now: () => Date.now(),
          err: () => {},
          principalKeys: trust.principalKeys,
          modelOrderVerifier: async () => ({ ok: true, step: gatherStep }),
          consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
        });
        const res = await findTool(mount.tools, 'submit').handler(
          { path: 'items.sealed', value: { id: 'only-one' } },
          CTX,
        );
        assert.equal(res.isError, undefined, res.content[0]!.text);
        assert.equal(JSON.parse(res.content[0]!.text).closed, true);
        await verifyDownstreamMapAndReduce(hub, wf, trust, 1);
      } finally {
        hub.close();
      }
    }
  } finally {
    trust.cleanup();
  }
});

test('E2E mcp/serve: streaming done:false -> done:true with 429 retry passes Engine, createConsumedVerifier, and bindTrustedReferenceV2', { skip: OPENSSH_SKIP }, async () => {
  const trust = await createRealTrustFixture();
  const hub = new RealEngineCollectionHub(collectionWorkflow('agent'), {
    submitStatusOnce: 429,
  });
  try {
    const wf = hub.startWorkflow();
    const [gather] = hub.tickOrders(wf, 1_000);
    assert.ok(gather !== undefined);

    const ioFixture = makeIo({
      fetch: hub.createFetch(),
      env: { ...trust.env, OWENLOOP_MCP_ENROLLMENT: '0' },
    });
    ioFixture.store.set(kcHuman(ORIGIN), JSON.stringify({ kind: 'oauth-pasted', accessToken: 'tok-mcp-e2e' }));
    const mcpIo = ioFixture.io as unknown as {
      stdinStream?: PassThrough;
      principalKeys?: Pick<PrincipalKeyManager, 'inspect' | 'resolveRef' | 'withSigningKey'>;
      sleep?: (ms: number) => Promise<void>;
    };
    mcpIo.principalKeys = trust.principalKeys;
    mcpIo.sleep = async () => {};

    const stdin = new PassThrough();
    mcpIo.stdinStream = stdin;
    const running = mainAsync(['mcp', '--hub', ORIGIN], ioFixture.io);
    const send = (msg: unknown) => {
      stdin.write(`${JSON.stringify(msg)}\n`);
    };
    const waitForId = async (id: number): Promise<{ result?: { isError?: boolean; content?: Array<{ text: string }> } }> => {
      for (let i = 0; i < 400; i++) {
        for (const line of ioFixture.out) {
          try {
            const parsed = JSON.parse(line) as { id?: number; result?: { isError?: boolean; content?: Array<{ text: string }> } };
            if (parsed.id === id) return parsed;
          } catch {
            // ignore non-json
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for JSON-RPC response id=${id}`);
    };

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } });
    await waitForId(1);

    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'submit', arguments: { workflow: wf, run: gather.run, path: 'items.sealed', value: { id: 'mcp-1' }, done: false } },
    });
    const r2 = await waitForId(2);
    assert.equal(r2.result?.isError, undefined, r2.result?.content?.[0]?.text);

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'submit', arguments: { workflow: wf, run: gather.run, path: 'items.sealed', value: { id: 'mcp-2' }, done: true } },
    });
    const r3 = await waitForId(3);
    assert.equal(r3.result?.isError, undefined, r3.result?.content?.[0]?.text);

    stdin.end();
    assert.equal(await running, 0);

    // 429 retry on the first submit resent identical key + proof bytes
    assert.equal(hub.submitCollectionLog.length, 3);
    assert.equal(hub.submitCollectionLog[0]!.idempotencyKey, hub.submitCollectionLog[1]!.idempotencyKey);
    assert.equal(hub.submitCollectionLog[0]!.proof, hub.submitCollectionLog[1]!.proof);
    assert.equal(hub.legacySubmitLog.length, 0);

    await verifyDownstreamMapAndReduce(hub, wf, trust, 2);
  } finally {
    hub.close();
    trust.cleanup();
  }
});

test('E2E exec/loop: single-call sealing with 429 reserve retry and 503 post-commit replay passes Engine, createConsumedVerifier, and bindTrustedReferenceV2', { skip: OPENSSH_SKIP }, async () => {
  const trust = await createRealTrustFixture();
  const hub = new RealEngineCollectionHub(collectionWorkflow('command'), {
    reserveStatusOnce: 429,
    submitFailAfterCommitOnce: 503,
  });
  try {
    const wf = hub.startWorkflow();
    const [gather] = hub.tickOrders(wf, 1_000);
    assert.ok(gather !== undefined);

    const runner: CommandRunner = {
      start() {
        const res: CommandResult = {
          exitCode: 0,
          outputHash: `sha256:${'0'.repeat(64)}`,
          stdoutBytes: 20,
          stderrBytes: 0,
          outputTail: '{"id":"cmd-item-0"}\n',
          payloadLine: '{"id":"cmd-item-0"}',
          startedAt: 1000,
          finishedAt: 1005,
          durationMs: 5,
        };
        return { done: Promise.resolve(res), kill: async () => {} };
      },
    };
    const instructions: InstructionResolver = {
      resolveCommand: async () => ({ ok: true, command: 'echo ok' }),
      resolveStep: async () => ({ ok: false, kind: 'unknown-step', reason: 'unused' }),
    };

    const loop = createExecLoop({
      hub: hub.createClient(),
      runner,
      workflow: wf,
      run: gather.run,
      origin: ORIGIN,
      holder: HOLDER,
      instructions,
      cwd: trust.dir,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
      now: () => Date.now(),
      out: () => {},
      err: () => {},
      principalKeys: trust.principalKeys,
      heartbeatIntervalMs: 10_000,
    });
    const outcome = await loop.run();
    assert.equal(outcome, 'submitted');

    // Reserve retried once after 429 with identical col1: key; submitCollection retried once after 503 with identical proof bytes
    assert.equal(hub.reserveLog.length, 1);
    assert.equal(hub.submitCollectionLog.length, 2);
    assert.equal(hub.submitCollectionLog[0]!.idempotencyKey, hub.submitCollectionLog[1]!.idempotencyKey);
    assert.equal(hub.submitCollectionLog[0]!.proof, hub.submitCollectionLog[1]!.proof);
    assert.equal(hub.legacySubmitLog.length, 0);

    const emittedMembers = hub.store.listArtifacts(wf).filter((a) => isMemberOf('items', a.path));
    assert.deepEqual(emittedMembers.map((a) => a.path), ['items[0]']);

    await verifyDownstreamMapAndReduce(hub, wf, trust, 1);
  } finally {
    hub.close();
    trust.cleanup();
  }
});

test('E2E refusals: pre-reserve schema refusal, duplicate produced[].artifact tampering, and HTTP 404 fail-closed', { skip: OPENSSH_SKIP }, async () => {
  const trust = await createRealTrustFixture();
  try {
    // 1. Pre-reserve member schema refusal -> 0 reserve calls, 0 artifacts emitted
    {
      const hub = new RealEngineCollectionHub(collectionWorkflow('agent'));
      try {
        const wf = hub.startWorkflow();
        const [gather] = hub.tickOrders(wf, 1_000);
        assert.ok(gather !== undefined);

        const mount = createHoldMcp({
          hub: hub.createClient(),
          workflow: wf,
          run: gather.run,
          workdir: trust.dir,
          origin: ORIGIN,
          sleep: async () => {},
          now: () => Date.now(),
          err: () => {},
          principalKeys: trust.principalKeys,
          modelOrderVerifier: async () => ({ ok: true }),
          consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
        });
        const bad = await findTool(mount.tools, 'submit').handler(
          { path: 'items.sealed', value: { missingId: true }, done: false },
          CTX,
        );
        assert.equal(bad.isError, true);
        assert.equal(hub.reserveLog.length, 0);
        assert.equal(hub.submitCollectionLog.length, 0);
        assert.equal(hub.legacySubmitLog.length, 0);
        assert.equal(hub.store.listArtifacts(wf).filter((a) => a.path.startsWith('items[')).length, 0);
      } finally {
        hub.close();
      }
    }

    // 2. Duplicate produced[].artifact tampering -> refused by real createConsumedVerifier (enforce+snapshot) and bindTrustedReferenceV2
    {
      const hub = new RealEngineCollectionHub(collectionWorkflow('agent'));
      try {
        const wf = hub.startWorkflow();
        const [gather] = hub.tickOrders(wf, 1_000);
        assert.ok(gather !== undefined);
        const memberValue = { id: 'forged-dup' };
        assert.equal(hub.engine.emit(wf, gather.run, [{ value: memberValue, index: 0 }]).outcome, 'emitted');
        assert.equal(hub.engine.seal(wf, gather.run, {}).outcome, 'green');
        hub.engine.close(wf, gather.run);

        const dupRecord = buildSubmissionRecord({
          run: gather.run,
          workflow: wf,
          defDigest: gather.defDigest,
          step: gather.step,
          key: gather.key,
          produced: [
            { artifact: 'items[0]', version: 1, value: memberValue },
            { artifact: 'items[0]', version: 1, value: { id: 'smuggled' } },
            { artifact: 'items.sealed', version: 1, value: {} },
          ],
          consumedFingerprint: gather.consumedFingerprint ?? {},
          producerKeyId: trust.machineKeyId,
          timestamp: Date.now(),
        });
        const machineSigner = createSshSigner({
          namespace: DSSE_SSH_NAMESPACE,
          signKeyPath: trust.machineKeyPath,
        });
        const signedDup = await dsseSignSubmission(Buffer.from(JSON.stringify(dupRecord), 'utf8'), machineSigner);
        machineSigner.dispose?.();
        const dupProofJson = JSON.stringify(signedDup.envelope);

        hub.proofs.set(`${wf}:items[0]@1`, dupProofJson);
        hub.proofs.set(`${wf}:items.sealed@1`, dupProofJson);

        const downstream = hub.tickOrders(wf, 2_000);
        const mapOrder = downstream.find((o) => o.step === 'process')!;
        const processStep = hub.def.steps.find((s) => s.name === 'process')!;

        const consumedVerifier = createConsumedVerifier({
          env: trust.env,
          now: () => Date.now() + 1_000,
          hostPolicySnapshot: trust.hostPolicySnapshot,
        });
        const directGate = await consumedVerifier(hub.orderPacketFor(wf, mapOrder.run), {
          hardRule: true,
          callsProducers: {},
        });
        assert.equal(directGate.ok, false);
        if (!directGate.ok) {
          assert.match(directGate.reason, /duplicate produced artifact 'items\[0\]'/);
        }

        const bound = await bindTrustedReferenceV2({
          response: hub.trustedReferenceFor(wf, mapOrder.run),
          expected: {
            workflow: wf,
            run: mapOrder.run,
            defDigest: mapOrder.defDigest,
            step: processStep.name,
            key: mapOrder.key,
          },
          step: processStep,
          declaredInputs: hub.def.inputs,
          consumedVerifier,
          callsProducers: {},
          hardRule: true,
        });
        assert.equal(bound.ok, false);
        if (!bound.ok) assert.equal(bound.reason, 'producer-proof-refused');
      } finally {
        hub.close();
      }
    }

    // 3. Older Hub returning HTTP 404 -> fail closed with zero legacy /api/submit fallback across hold/mcp and exec/loop
    {
      const hub = new RealEngineCollectionHub(collectionWorkflow('agent'), { force404: true });
      try {
        const wf = hub.startWorkflow();
        const [gather] = hub.tickOrders(wf, 1_000);
        assert.ok(gather !== undefined);

        const mount = createHoldMcp({
          hub: hub.createClient(),
          workflow: wf,
          run: gather.run,
          workdir: trust.dir,
          origin: ORIGIN,
          sleep: async () => {},
          now: () => Date.now(),
          err: () => {},
          principalKeys: trust.principalKeys,
          modelOrderVerifier: async () => ({ ok: true }),
          consumedVerifier: async (order) => ({ ok: true, order, warnings: [] }),
        });
        const res = await findTool(mount.tools, 'submit').handler(
          { path: 'items.sealed', value: { id: 'no-fallback' }, done: true },
          CTX,
        );
        assert.equal(res.isError, true);
        assert.match(res.content[0]!.text, /HTTP 404/);
        assert.equal(hub.legacySubmitLog.length, 0);
        assert.equal(hub.store.listArtifacts(wf).filter((a) => a.path.startsWith('items[')).length, 0);
      } finally {
        hub.close();
      }
    }

    // Also verify collectionIdempotencyKey determinism directly against the canonical order shape
    assert.equal(
      collectionIdempotencyKey({ workflow: 'wf', run: 'r', path: 'items.sealed', value: { b: 2, a: 1 }, done: true }),
      collectionIdempotencyKey({ workflow: 'wf', run: 'r', path: 'items.sealed', value: { a: 1, b: 2 } }),
    );
    assert.equal(valueDigestHex({ a: 1, b: 2 }), valueDigestHex({ b: 2, a: 1 }));
  } finally {
    trust.cleanup();
  }
});
