# Embedding owenloop

owenloop is a library first and a CLI second. The `owenloop` binary in
[`src/cli.ts`](../src/cli.ts) is a thin adapter: it maps `argv` to method calls
on an `Engine` and prints the results as JSON. Everything it does, a host
process can do **in-process** — and get the lifecycle back as typed objects
rather than JSON on stdout.

This document covers the in-process API: the one-call factory, the worker step
(the loop a Step Agent — or your own host code — runs), in-memory definitions,
lifecycle/concurrency, and **push-style events** so a host
can react the instant the graph advances instead of polling.

## The one-call factory

```ts
import { createEngine } from 'owenloop';

const { engine, store, resolver } = createEngine({
  db: '.owenloop/state.db',   // SQLite path; ':memory:' for ephemeral. Default: .owenloop/state.db
  defsDir: 'workflows',      // load *.yaml defs from a directory
});
```

`createEngine(opts)` returns `{ engine, store, defs, resolver }` — `resolver`
is the order's instruction resolver (see [The worker step](#the-worker-step)),
the same one the engine uses internally — and accepts:

| option      | meaning |
|-------------|---------|
| `db`        | SQLite path. `':memory:'` for an ephemeral store (great in tests). Defaults to `.owenloop/state.db`; parent dirs are created for a file path. When the **default** path is used, a symlinked `.owenloop` directory — and a symlinked `state.db` file (or its SQLite `-wal`/`-shm`/`-journal` sidecars) inside a real `.owenloop` — is refused (filesystem-isolation guard against a hostile checkout redirecting state writes); an explicit `db` path is the caller's responsibility and is created/opened as-is. |
| `defs`      | In-memory definitions as a `Map<string, WorkflowDef>` or an array of `WorkflowDef` (de-duped by name). Takes precedence over `defsDir`. Validated as a whole before use — see [In-memory definitions](#in-memory-definitions). |
| `defsDir`   | Directory of `*.yaml` definitions, loaded via `loadDefs`. A missing dir yields no defs (lenient, like the CLI), not an error. |
| `reapTtlMs` | Forwarded to the `Engine` — the stranded-lease reap TTL. |
| `maxLeaseMs` | Forwarded to the `Engine` — an opt-in hard cap on total lease lifetime (per-step `maxLease:` overrides). Unset (default): no cap; heartbeats extend a lease indefinitely. Set it only as a runaway backstop — it can reap a healthy, still-beating job. |
| `maxCallDepth` | Forwarded to the `Engine` — the hard cap on `calls:` composition depth (root instance = depth 0). Defaults to 64. Defense in depth against a `calls:` cycle; only relevant when you hand-wire a custom `DefResolver` that construction-time validation can't inspect. |
| `instructionSource` | The order-instruction source (`OrderInstructionSource`: `digestOf` + typed `lookup`). Each resolved record includes the exact static instruction bytes and the step's `maxAttempts` materialization metadata. Default: an adapter over the definitions this engine loads — the same reference-mode behavior the CLI gets. For a store-backed consumer, use `createStoreInstructionSource` and call its asynchronous `prime(defDigest)` before the synchronous resolver lookup; the source verifies and caches a local object before serving its bytes (see [Resolving instructions](#resolving-instructions)). The store source is a consumer-side resolver; the engine's default emitter remains the loaded-definition adapter. |
| `onEvent`   | A push-style observer registered at construction (equivalent to `engine.subscribe`). See [Events](#events). |
| `onListenerError` | Where a throwing listener's error is routed (default: swallowed). |

It mirrors exactly what the CLI's `openCtx` wires up, so the binary and an
embedder drive the *same* engine the same way.

Prefer to wire it yourself? The pieces are all exported — `createEngine` is just
sugar over them:

```ts
import { Engine, openStore, loadDefs, createDefInstructionSource } from 'owenloop';

const store = openStore('.owenloop/state.db');
const defs = loadDefs('workflows');
const instructionSource = createDefInstructionSource(defs.values());
const engine = new Engine(store, (name) => {
  const d = defs.get(name);
  if (!d) throw new Error(`unknown workflow definition '${name}'`);
  return d;
}, { instructionSource });
const { resolver } = engine;
```

`loadDefs` already validates what it reads from disk. If you build a def set by
hand and want the same whole-set checks the factory applies (cross-def `calls:`
validity and cycle detection, not just per-def `validateDef`), run it through
the exported `finalizeDefs(rawMap)` before wiring the resolver over it.

## The worker step

The shape is the same as a CLI wiring — `tick` to pull orders, run them, then
report with `green` / `emit` / `seal` / `reject`, and `close` the run:

```ts
const wf = engine.createInstance('delivery', {
  provide: { proposal: { text: 'add dark mode' } },
});

const { orders } = engine.tick(wf);
for (const order of orders) {
  const instructions = resolver.resolveOrder(order);      // { prompt?, command? }
  const result = await runYourWorker(order, instructions); // ← your domain
  const commit = engine.green(order.workflow, order.run, order.outputs[0], result);
  if (commit.outcome !== 'green') {
    // born-rejected (an input moved) or schema-rejected (§18) — inspect commit.reason
  }
  engine.close(order.workflow, order.run);
}

const status = engine.status(wf);   // { done, debts, eligible, blocked, inFlight }
```

Each `order` is a **reference packet**: `workflow` (the instance it belongs
to — see deep tick below), `defDigest` (identifies the definition snapshot to
resolve instructions from), `consumes` (the captured green inputs), `owes`
(the owed outputs + their accumulated reason threads), plus
`inputs`/`outputs`/`workdir`/`model`/`worker`/`spec`/`x`/`cause`. `workdir` may
be authored as a literal `workdir:` or resolved by a step's `workdirFrom:` from
either a consumed artifact or a declared input; the order field and wire shape
are the same in all three cases. If the resolved value cannot become a non-empty
string — including while a named input is still owed — `engine.tick()` returns a
`workdir-unresolved` deferral and emits no order. It carries
no authored prompt or command text — those resolve through `resolver` by
digest (next section). A consumer rejecting an upstream artifact is just
`engine.reject(wf, path, by, text)`; the forward cascade and stall liveness
behave exactly as they do under the CLI, because it's the same engine.

### Resolving instructions

Orders are resolved before dispatch through the `(defDigest, step, key)`
boundary — `resolver.resolveOrder(order)` (or `resolver.resolve(ref)` for a
bare reference). The resolver is backed by an `OrderInstructionSource`, and
the same path serves every caller: the CLI, this embedded engine, and orders
relayed from a remote coordinator or transport all resolve through one
boundary, against whatever source the deployer trusts. The shipped default is
the loaded-definition adapter (seeded with the defs this engine runs).

A host that distributes definitions from the content-addressed store can use
`createStoreInstructionSource({ projectRoot, globalRoot, verifier })`. The store
source performs filesystem verification asynchronously, so the host must prime
the order's digest before the resolver's synchronous lookup:

```ts
import {
  createBundleIngestor,
  createStoreInstructionSource,
  OrderResolver,
} from 'owenloop';

const source = createStoreInstructionSource({
  projectRoot: 'workflows',
  globalRoot: '/path/to/.owenloop/workflows',
  verifier: createBundleIngestor(),
});
const resolver = new OrderResolver(source);

await source.prime(order.defDigest);       // verify and cache the local object
const instructions = resolver.resolveOrder(order); // synchronous cache lookup
```

`prime` returns `resolved` or `unknown-digest`; an integrity failure is a
separate refusal. The source enumerates indexed bundle objects, verifies each
candidate on read, and for an exact versioned `calls:` edge follows only the
digest in that verified parent's manifest lock. Each pinned child is verified
before its workflow bytes are read; the combined closure is finalized strictly,
but only definitions from the requested object enter the instruction cache.
Later primes re-verify every object supporting that closure. The source matches
each requested definition's instruction projection digest to `order.defDigest`.
The order's digest is the
only instruction key supplied by the transport; the source never accepts
prompt or command text from the packet. `createEngine` keeps its default
loaded-definition emitter, because the store source's `digestOf` is deliberately
unable to emit a digest for an uninstalled definition.

Resolution returns `{ prompt?, command?, acceptance? }` — the exact authored
values, byte-for-byte (the loaded-definition adapter preserves an authored
empty body as `prompt: ''`; a source may omit prompt when no prompt exists), with
the runtime placeholders
(`${WORKFLOW}`/`${RUN}`/`${STEP}`/`${KEY}`/`${INDEX}`/`${MAX_ATTEMPTS}`)
materialized into the prompt. An unknown digest — the definition was never
delivered, or the bytes don't match what emitted the order — raises the named
refusal `UnknownDefDigestError` (it carries `defDigest`, and its message names
it). A known digest with an unknown `step` raises the distinct
`UnknownInstructionError` (it carries `defDigest`, `step`, and `key`). Treat
either refusal as refuse-the-job: there is no fallback to name-based
resolution and no degraded mode. See [`docs/design.md` §29](design.md) and
[§30](design.md) for the full contract.

`engine.tick(wf)` is **deep by default**: after ticking `wf` it descends into
every live `calls:` child (recursively), folding their orders, `reaped`, folded
`deferred` (each descendant's deferral tagged with its `workflow`; a root-frame
deferral stays unstamped), and the tree-minimum `dueAt`
into the one `TickResult`. So an order in the list may belong to a child, not
`wf` — commit (`green`/`emit`/`seal`/`reject`) and `close` against
`order.workflow`, not the id you passed to `tick`. Pass `engine.tick(wf, { deep:
false })` to tick just that one instance (every order then carries `wf`). The
childless example above never triggers descent, so `order.workflow === wf`
throughout; it matters once a step declares `calls:`.

**Migrating from shallow ticking.** Because a single deep `engine.tick(root)`
can advance *many* workflow instances in one call, an embedder moving off the
one-workflow-per-tick assumption must key any per-workflow logic —
checkpointing, batching, an external transaction, a progress counter — on
`order.workflow`, not on the id it passed to `tick`. Don't assume every order in
one `TickResult` belongs to the instance you ticked; each order carries its own
`order.workflow`, and a folded deferral is stamped with a descendant's
`workflow` (absent means the root you ticked). `engine.tick(wf, { deep: false })`
(CLI `--shallow`) stays the deliberate single-instance escape hatch when you
want exactly the old behavior.

`order.worker` is where dispatch-by-worker-type earns its keep in an
embedder: rather than every order going to the same LLM-driving `runYourWorker`,
branch on it before deciding how to run the order.

```ts
for (const order of orders) {
  const instructions = resolver.resolveOrder(order);
  const result =
    order.worker === 'command'
      ? await runCommand(instructions.command!, order.spec)  // resolved command text is opaque to owenloop — never shelled out by the engine itself
      : await runYourAgent(order, instructions.prompt);      // default / worker: 'agent' / anything else you handle the same way

  const commit = engine.green(order.workflow, order.run, order.outputs[0], result);
  engine.close(order.workflow, order.run);
}
```

`worker`/`spec` are optional and opaque on the order; the authored
`executor:`/`command:`/`spec:` are shape-checked at load time (`command` a
string, `spec` a plain map) and the engine never reads their contents itself.
`order.worker` maps verbatim from the authored step's `executor:` and is
`undefined` when the step never set it (today's default, unaffected by this
feature); the authored `command:` text is not on the order — it arrives via
`resolver.resolveOrder(order).command`. See
[`docs/design.md` §27.4](design.md) for the authored contract,
[§29](design.md) for the reference-mode order, and
[`docs/authoring.md`](authoring.md#executor--declaring-the-executor) for how to
declare it on a step.

A runnable version of this lives at [`examples/embed.ts`](../examples/embed.ts):

```sh
node examples/embed.ts
```

## Events

The worker step above pulls work with `tick`. A host can instead **react** to
changes: `engine.subscribe(listener)` registers a synchronous observer and
returns an idempotent unsubscribe. Each listener is handed a typed `EngineEvent`
the instant a mutation commits — so a host re-`tick`s only when there is new
eligible work, resolves a promise when the terminal seals, or streams progress,
without ever polling `status` on a timer.

```ts
const off = engine.subscribe((event) => {
  switch (event.type) {
    case 'instance':  /* a new workflow was created */ break;
    case 'commit':    /* a verb landed on event.path (event.action / event.outcome) */ break;
    case 'closed':    /* a run's lease was released */ break;
    case 'settled':   // the derived post-cascade view — the no-poll signal:
      if (event.done) resolveComplete();
      else if (event.eligible.length) engine.tick(event.workflow);
      break;
  }
});
// …later…
off();   // stop receiving events
```

Or register one up front via the factory — equivalent to subscribing immediately:

```ts
const { engine } = createEngine({ db: ':memory:', defsDir: 'workflows', onEvent: (e) => log(e) });
```

The event union (exported as `EngineEvent`):

| `type`     | fields | fired when |
|------------|--------|-----------|
| `instance` | `workflow`, `def` | a workflow instance was created and seeded |
| `commit`   | `workflow`, `path`, `action`, `run?`, `outcome?` | a state-changing verb landed — `action` is one of `green`/`emit`/`seal`/`reject`/`retract`/`skip`/`retry`/`provide`; `outcome` is present for the producer verbs (`green`/`emit`/`seal`), and carries a refusal (`born-rejected`/`schema-rejected`) too |
| `closed`   | `workflow`, `run`, `outcome` | a run's lease was released by `close` |
| `settled`  | `workflow`, `done`, `eligible` | the derived state **after** the forward cascade — `eligible` is the step names with work to do; `done` is workflow completion |

**Guarantees.**

- **After-commit ordering.** Events fire *after* the mutation's transaction
  commits (and the cascade has already settled inside that tx), so a listener
  that calls `status`/`tick`/`green` observes fully-committed, settled state —
  there is no open transaction to corrupt. A state-changing verb fires its
  specific `commit`/`instance` event followed by a `settled`. `close` fires only
  its `closed` lifecycle event and `tick` fires nothing of its own — `close`
  otherwise just releases a lease and `tick` just hands you orders — but either
  can advance `calls:` composition as a side
  effect, and that composition fires events: a deep `tick` that spawns a child
  emits `instance` + `settled`, and one that machine-greens or re-arms a parent
  `calls:` artifact from a child's outcome emits `commit` + `settled` on the
  parent; a `close` whose run belongs to a `calls:` child prompts that same
  parent maintenance, so it too can emit `commit`/`settled` on the parent. Only
  for an instance with no `calls:` parent or children does `close` fire just
  `closed` and `tick` fire nothing.
- **Synchronous, registration order.** The engine is single-writer and
  synchronous; listeners fire in the order they subscribed, on the calling
  thread. This is an in-process observer, not an async/cross-process bus —
  cross-process hosts still coordinate through the CAS and their own reads.
- **Error isolation.** A throwing listener cannot roll back the already-committed
  write or starve its siblings: each listener call is wrapped, and a throw is
  routed to `onListenerError(err, event)` (default: swallowed, never rethrown).
- **Backwards compatible.** With no subscribers the engine does zero extra work
  and behaves identically — the hook is purely additive.

A runnable, poll-free worker driven entirely by events lives at
[`examples/events.ts`](../examples/events.ts):

```sh
node examples/events.ts
```

## In-memory definitions

Defs don't have to come from disk. Build them in code and pass `defs` — useful
when a host generates workflows or keeps them out of the filesystem:

```ts
import { createEngine, parseDef } from 'owenloop';

const research = parseDef(/* a WorkflowDef-shaped object or YAML you parsed */);
const { engine } = createEngine({ db: ':memory:', defs: [research] });
```

An in-memory `defs` set is validated as a whole — exactly like the filesystem
`defsDir` loader — before the engine is returned: `calls:` targets must exist,
`callsInputs` keys must be valid, a called def must have exactly one child
output, each def passes `validateDef`, and the set is checked for `calls:`
cycles. An invalid set **throws `DefError`** instead of silently registering.
The returned `defs` is a validated *copy*, so mutating the `Map`/array you
passed after construction no longer changes resolution.

## Lifecycle & concurrency

- **Long-lived.** Create the `engine`/`store` once per database and reuse them;
  call `store.close()` on shutdown. There's no per-call open/close cost like the
  CLI pays.
- **Synchronous, single-writer-per-process.** The store is `node:sqlite` (`DatabaseSync`): every
  engine call is synchronous and blocks the event loop for its (short) duration,
  and there is one writer connection per process. This suits an embedded
  control-plane/orchestrator; it is not a high-QPS request path.
- **Concurrency-safe across processes.** A `BEGIN IMMEDIATE` transaction wraps
  each mutation and a commit-fingerprint CAS rejects a commit whose inputs moved
  underneath it (see [`src/store.ts`](../src/store.ts) and `docs/design.md`
  §12). Multiple processes can drive the same database safely.
- **Errors.** Most failures throw an `Error` (e.g. unknown instance/def, a
  closed run); schema failures on `green`/`emit` are returned as a
  `CommitResult`/`EmitResult` with `outcome: 'schema-rejected'` rather than
  thrown (§18). Handle both.

## What's exported

The package entry ([`src/index.ts`](../src/index.ts)) re-exports the engine
(`Engine`, `createEngine`), the store (`openStore`, `Store`), the definition
loaders (`loadDefs`, `parseDef`, `buildDef`, …), the pure model functions
(`eligibleFirings`, `workflowStatus`, `isStalled`, …), the schema helpers, and
all the shared types (`Order`, `CommitResult`, `WorkflowStatus`, `WorkflowDef`,
`EngineEvent`, `EngineListener`, …). For most hosts, `createEngine` + the engine methods + the `Order` /
`CommitResult` / `WorkflowStatus` types are the whole surface you need.

The index also exports a **credential surface** for hosts that need to read,
write, or refresh a stored hub credential through owenloop's own store logic
instead of duplicating it. The read entry is `readStoredCredential(origin, opts)`,
which returns the `Credential`
for a hub origin **and slot** (or `null` if none is stored), using the same
backend selection as the CLI — macOS Keychain, or the `0600` credentials file
elsewhere / with `OWENLOOP_NO_KEYCHAIN=1` (see
[where the credential lands](cli.md#hub-login--connect--push--logout)). The
backend is chosen once and a keychain-backed read never falls through to the
file; a corrupt keychain entry reads as absent. The origin is normalized with
the exported `normalizeOrigin` (invalid or plaintext-remote origins throw,
exactly as in the CLI), `ReadStoredCredentialOpts` lets tests and hosts
inject `env` and a `Keychain` backend — whose `get`/`set`/`delete` now take
`(service, account)`, the account being the slot — and the exported
`KeychainAccessError` (with `reason: KeychainAccessErrorReason`) lets callers
distinguish Keychain access failures structurally.

`opts` is required, and carries the slot selector: `{ principal: 'human' }` or
`{ principal: 'agent', account?: string }` (`account` defaults to `'default'`,
and is only meaningful for `'agent'`). The companion exports `credentialSlot`
(selector → the canonical slot string `human` / `agent:<account>`, throwing on
an invalid account name) and `keychainServiceFor` (normalized origin → the
keychain service name) let a host address the same slots the CLI does without
re-deriving the keying. Slots never fall back to one another: an empty
`agent:ci` reads as `null` even when `human` is populated. The function never
logs or echoes the secret.

The write entries let a host store or refresh a credential the same way the CLI
does, addressing the same slots. All three are **async** and take a `CredentialIO`
(`{ env, keychain?, fetch? }` — a strict subset of the CLI's own io, so the CLI
passes its `io` unchanged):

- `storeCredential(io, origin, slot, credential)` — writes a credential into a
  slot, merging with the other slots on the same origin (the file backend keeps
  `human` when you write `agent:ci`).
- `deleteCredential(io, origin, slot)` — removes one slot.
- `ensureFreshOAuth(io, origin, slot, credential)` — returns the credential if
  it is still fresh (more than 60s from expiry), otherwise refreshes the OAuth
  token over the network and persists the rotated result, returning it.

`storeCredential`, `deleteCredential`, and the persist inside `ensureFreshOAuth`
serialize through the `credentials.lock` file described in
[where the credential lands](cli.md#hub-login--connect--push--logout): a
concurrent refresh adopts a token another process already rotated rather than
double-refreshing and clobbering it. When `OWENLOOP_CREDENTIAL_COMMAND` is set,
that command owns the credential lifecycle — `storeCredential`/`deleteCredential`
refuse to write, and `ensureFreshOAuth` refreshes over the network without
persisting. `login`/`logout` are still the CLI's way to store or remove a
credential; these exports are the programmatic equivalent for a host embedding
the engine.

Two failure behaviours to handle:

- When the user has set `OWENLOOP_CREDENTIAL_COMMAND` (an external command that
  supplies the credential, ahead of both stores — see
  [where the credential lands](cli.md#hub-login--connect--push--logout)),
  `readStoredCredential` consults that command instead of any store, and a
  failing command **throws** rather than returning `null`. So in that mode
  `null` still means "no credential", but an exception means "the configured
  command could not produce one" — surface its message rather than treating it
  as an empty slot, because falling back to a local store is exactly what the
  setting forbids.
- On macOS, `readStoredCredential` throws `KeychainAccessError` (never falling
  through to the `0600` file store) both when `security` fails with a backend
  error (`reason: 'backend-failed'`) and when a host sandbox blocks Keychain
  access on status 44 (`reason: 'sandbox-blocked'`, via
  `SecKeychainSearchCreateFromAttributes` stderr or `EPERM`/`EACCES` on
  `$HOME/Library/Keychains` / `login.keychain-db` derived from `opts.env.HOME`).
  The thrown message is secret-free and, for `sandbox-blocked`, names both
  supported workarounds (`<origin>/mcp` via OAuth or `OWENLOOP_NO_KEYCHAIN=1`
  for the `0600` file store) — surface it directly rather than telling the user
  they are not logged in.

The index also exports the **crypto surface** ([Signing and key
storage](crypto.md) is the full reference):

- `PrincipalKeyManager` — generate/store/materialize the three principals'
  Ed25519 signing keys (`ensure`, `inspect`, `withSigningKey`; refs are
  `{ origin, kind, id }`, helpers `assertKeyRef`, `canonicalKeyRef`,
  `keyRefHash`, `keyidFromBlob`, `publicKeyDescriptor`). The internal record
  reader is private to `PrincipalKeyManager`; consumers receive **paths and
  public descriptors, never private-key strings**. `ensure`/`inspect` return
  only the public-key descriptor, and `withSigningKey` hands your callback a
  temporary usable key path that the manager removes after use (or the
  canonical path of an explicitly reused key).
- `SshSigner` / `createSshSigner` (behind the format-neutral `Signer`
  interface) — SSHSIG signing/verification through stock `ssh-keygen -Y`.
- `dsseSignEnvelope` / `dsseVerifyEnvelope` plus the record-class wrappers and
  the seven `PAYLOAD_TYPE_*` constants — DSSE envelopes with strict Base64 and
  exact-byte payload return.
- `buildAttestationRecord`, `validateAttestationSubject`, `signAttestation`,
  `signAttestationWithHumanKey`, `verifyAttestation`, and
  `MAX_ATTESTATION_RECORD_BYTES` (plus `ATTESTATION_FIELDS`, `attestationSchema`,
  `PAYLOAD_TYPE_ATTESTATION`, `dsseSignAttestation`, `dsseVerifyAttestation`,
  and `AttestationRecord` / `CanonicalJsonPrimitive` / `CanonicalJsonValue` /
  `CanonicalJsonObject` / `AttestationExpectation` / `AttestationVerdict` /
  `HumanSigningKeyStore` / `SignedAttestation` / `SignedAttestationWithHumanKey`
  types) — construct, sign with an already-enrolled local human Ed25519 key, and
  verify domain-agnostic `owenloop-attestation.v1` DSSEv1 envelopes against
  explicit allowed signer keys.
- `canonicalValueBytes` / `valueDigestHex` — deterministic JSON value bytes and
  lowercase SHA-256 value digests for submission records. The canonicalizer
  rejects values that JSON transport cannot represent faithfully.
- `buildSubmissionRecord` / `signSubmission` — build the frozen `submission.v1`
  record and return its serialized DSSE proof for a submitted artifact.
- `parseAllowedSigners` — structural parsing of stock `allowed_signers` files
  (never throws; malformed lines come back with line numbers).
- `DEFAULT_MACHINE_SCOPE` and `buildEnrollmentGrant` — construct an immutable
  machine enrollment grant from a public key descriptor without reading private
  key material or performing I/O.
- `verifyRosterEntry` — classify one relayed enrollment envelope locally as
  `enrolled`, `unenrolled`, `unverifiable`, or `invalid`. Pass an
  `EnrollmentChainValidator` through `VerifyRosterEntryOptions` when the host
  can prove that the grantor chains to the organization root; without that
  validator, verification deliberately remains `unverifiable`.

`SUPPORTED_ENGINE_VERSION` is the programmatic form of the design.md §27
engine-version contract — the highest `engine:` a def may declare and still load.
Tooling can preflight-check a def's `engine:` field against it before handing the
def to the engine.
