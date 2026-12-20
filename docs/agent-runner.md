# Agent runner and harness policy

`owenloop work agent-run` is the only supported dispatcher for workflow Step Agents. The Shift daemon starts `agent-run` children for agent orders. Plugins and skills supervise the Shift daemon; plugins do not package or dispatch a static workflow-worker agent.

The runtime worker resolves the verified workflow definition from the local workflow store, selects the final harness after crew-roster selection and any CLI debug override, and runs permission preflight before either a cold start or a resume. A policy refusal starts no model SDK, CLI, or app-server process. The worker prints every refusal reason, releases the held claim, and exits non-zero.

Runtime preflight is authoritative. `owenloop work lint` runs the same common and adapter checks for author feedback, but lint cannot account for a later `--harness` override or a selected crew-roster candidate.

## Capability-silent steps

A step with no declared capabilities is valid loud-proceed work: no crew roster
model or effort is injected. An authored `x.harness.model` or
`x.harness.effort` still applies; only when neither is authored does the
selected harness choose its own default. The worker emits a
`CAPABILITY-SILENT` claim-time warning that names the selected harness and
which policy applies. If the turn ends without a hub outcome, its
terminal local line repeats the provider-reported runtime model and a bounded
harness diagnostic when either was reported; missing values are named rather
than guessed. These messages are telemetry only. The hub remains the sole
source of task outcome. Its targeted release receives the stable
`capability-silent-no-submit` reason, while the provider-reported runtime model
and bounded harness diagnostic remain local to the worker output.

Native judge entries do not carry a separately authored `x` map. The definition
compiler deep-clones the producer step's complete parsed `x` map onto every
synthesized judge step, and generated and persisted judge orders expose that
map as `Order.x`. The worker therefore reads the current judge's inherited
`x.harness` from the same verified definition snapshot used for the judge's
instructions. Final-adapter selection and mandatory preflight apply before
both judge cold starts and judge resumes. A judge entry's first-class `model`
continues to win over an inherited `x.harness.model` value.

## `x.harness` permission fields

The reserved neutral fields are:

```yaml
x:
  harness:
    id: claude-code
    tools: [Read, Glob]
    disallowedTools: [Bash]
    filesystem: read-only
    network: owenloop-only
    permissionMode: default
    maxTurns: 20
    model: sonnet
    effort: high
```

- `tools` and `disallowedTools` accept a comma-separated string or a string array.
- An absent `tools` field means that the workflow did not declare a built-in-tool allow-list.
- `tools: []` is an explicit empty allow-list and disables all built-in tools on adapters that support tool lists.
- `filesystem` is one of `read-only`, `workspace-write`, or `unrestricted`.
- `network` is one of `owenloop-only` or `unrestricted`.
- `permissionMode` accepts each adapter's own vocabulary, plus three neutral values: `ask`, `auto-safe`, and `full-access`.
- `tools` and `disallowedTools` must not overlap.
- Invalid types, invalid closed-set values, generated `name`/`description` fields, and the legacy `x.claude-code` carrier are definition errors.
- Unknown `x.harness` keys remain opaque extension data. The selected adapter may interpret or warn about those keys.

A cache created by an older CLI may contain `filesystem` or `network` under `permissions.extensions`. The cache reader and final permission preflight refuse that shape because the old normalization would ignore the restriction. Run `owenloop work prepare <workflow>` again.

## Capability matrix

| Restriction | Claude Code adapter | Codex adapter | Antigravity adapter (`agy acp --stdio`) | OpenCode adapter (`opencode acp`) |
|---|---|---|---|---|
| absent `tools` | preserves the normal SDK built-in-tool default unless another restriction requires an audited set | supported only because no tool list was authored | supported only because no tool list was authored | supported only because no tool list was authored |
| `tools: []` | disables all built-in tools; only the born-bound Owenloop control tools remain | refused; Codex cannot enforce per-thread tool lists | refused; ACP has no tool allow-list | refused; ACP has no tool allow-list |
| non-empty `tools` | enforced through both `tools` and `allowedTools`; settings, skills, and external MCP are isolated so unlisted tools cannot widen the surface | refused | refused | refused |
| `disallowedTools` | enforced through `disallowedTools` | refused | refused | refused |
| `filesystem: read-only` | with `network: unrestricted`, uses `Read`, `Glob`, `Grep`, `WebFetch`, and `WebSearch`; with `network: owenloop-only`, uses only `Read`, `Glob`, and `Grep` | refused; Codex cannot prove a complete neutral read-only boundary because app-server configuration layers are outside the thread sandbox | refused; ACP does not enforce OS-level filesystem sandboxing | refused; ACP does not enforce OS-level filesystem sandboxing |
| `filesystem: workspace-write` | refused; the adapter cannot enforce an exact workspace boundary | refused; Codex cannot prove a complete neutral workspace-write boundary because app-server configuration layers are outside the thread sandbox | refused; ACP does not enforce OS-level filesystem sandboxing | refused; ACP does not enforce OS-level filesystem sandboxing |
| `filesystem: unrestricted` | supported | maps to sandbox `danger-full-access`; open-ended `codexConfig`, external MCP, and operator configuration remain backward compatible because no filesystem boundary is claimed | supported | supported |
| `network: owenloop-only` | supported through isolated settings, skills, MCP, and built-in tools | refused | refused | refused |
| `network: unrestricted` | supported | supported with `filesystem: unrestricted`, or with an omitted filesystem field and legacy sandbox `workspace-write` / `danger-full-access`; legacy sandbox `read-only` is refused because Codex has no independent read-only network control | supported | supported |
| `maxTurns` | enforced by the SDK | refused; Codex app-server has no thread or turn limit parameter | refused; ACP has no turn limit parameter | refused; ACP has no turn limit parameter |
| `permissionMode: ask` | translated to `default`, with the adapter's gatekeeper set to `human-gate` | translated to `approvalPolicy: untrusted` | translated to `default`, with the ACP host gatekeeper set to `human-gate` (worker-mounted `owenloop` MCP calls allowed) | refused; OpenCode executes MCP calls inside a generic execute tool and cannot isolate `owenloop` calls under `human-gate` |
| `permissionMode: auto-safe` | translated to `default` (NOT the SDK's `auto`, which never reaches the permission callback), with the adapter's gatekeeper set to `classifier`; no danger companion flag | translated to `approvalPolicy: on-request` | translated to `default`, with the ACP host gatekeeper set to `classifier` | translated to `build`, with `OPENCODE_CONFIG_CONTENT` `{ permission: { '*': 'ask' } }` and the ACP host gatekeeper set to `classifier` |
| `permissionMode: full-access` | translated to `bypassPermissions` plus the SDK's `allowDangerouslySkipPermissions` companion flag | translated to `approvalPolicy: never` | translated to `auto`, with host gatekeeper set to `allow-all` | translated to `build`, with `OPENCODE_CONFIG_CONTENT` `{ permission: { '*': 'allow' } }` and host gatekeeper set to `allow-all` |
| another adapter's `permissionMode` value | refused; the Claude Code adapter accepts only its own SDK union plus the three neutral values | refused; the Codex adapter accepts only `untrusted`, `on-request`, `never`, plus the three neutral values | refused; the Antigravity adapter accepts only `default`, `accept-edits`, `auto`, `plan`, plus the three neutral values | refused; the OpenCode adapter accepts only `build`, `plan`, plus `auto-safe` and `full-access` |

Codex refusal of explicit `filesystem: read-only` and `filesystem: workspace-write` is intentional and runs before both cold start and resume. Codex app-server loads configuration from thread, project, global/managed, and persisted session layers. The pinned Codex version has no reliable switch that isolates every layer, and some layers can introduce host processes, providers, endpoints, MCP servers, or additional writable roots outside the thread sandbox. Partial filtering would claim a boundary the adapter cannot prove, so the adapter starts no app-server process and the worker releases the held claim.

Codex also refuses every defined `maxTurns` value before both cold start and resume. Codex app-server has no thread or turn limit parameter, so accepting `maxTurns` would silently discard an authored execution limit. The adapter starts no app-server process and the worker releases the held claim.

An omitted `filesystem` field preserves the existing Codex default sandbox behavior. `filesystem: unrestricted` preserves the existing explicit `danger-full-access` behavior. The legacy adapter extension `sandbox` remains available with `read-only`, `workspace-write`, or `danger-full-access` for backward compatibility, but `sandbox` is a vendor-specific pass-through rather than Owenloop's neutral filesystem guarantee. A workflow that requires an enforceable neutral read-only policy must select the Claude Code adapter.

The worker-created `owenloop` MCP mount still wins any `mcp_servers.owenloop` name clash. The default mount registers `get_order`, `submit`, `reject`, `ask`, and `put_file_artifact`. Codex approval policy still accepts only `untrusted`, `on-request`, or `never` as vendor values.

The Codex adapter also emits an explicit per-thread `enabled_tools` list and a
`tools.<name>.approval_mode: approve` entry for each selected own-mount tool.
Without a selector this names all five holder tools above, including file
artifacts. `--mcp-tools=a,b` and `--mcp-tools a,b` on the worker's mount select
exactly that supported subset. Like the holder parser, each occurrence is
validated and the last valid occurrence wins; missing values, unknown or empty
names, duplicate names, and malformed selectors refuse rather than falling
back to the full surface. New holder tools require an explicit adapter and test
change. There is no wildcard or server-wide default approval.

The supplied September 19, 2026 diagnostic found that Desktop
`0.154.0-alpha.6.2` rejected an MCP call under `approvalPolicy: never` before
emitting the legacy callback, while standalone `0.147.0` emitted
`mcpServer/elicitation/request`. The supplied named-policy probe succeeded for
synthetic `get_order` on the Desktop runtime. That is evidence for this seam,
not a claim about the first version that changed behavior or live success of
every tool. The adapter retains the recorded `0.146.0` / supplied `0.147.0`
own-mount tool-approval callback handling; foreign and non-tool elicitations
remain refused, and ordinary command/file approvals still use their existing
bridge.

Start and resume, including reconstruction without local session state, install
this policy on the worker-created reserved mount and recompute the full per-thread
`config.mcp_servers` map from the current step permissions (warm resume does not
retain birth-time MCP servers that the current step no longer authorizes).
Authored `mcpServers.owenloop` and `codexConfig.mcp_servers.owenloop` entries
cannot replace or widen the reserved mount, and command, copied argv, admitted
environment, sandbox, and thread approval policy are preserved.

Because Codex merges per-thread `config.mcp_servers` with the operator's user
configuration rather than replacing it, the adapter reads only the resolved
`$CODEX_HOME/config.toml` (resolving a relative `CODEX_HOME` against the thread
`cwd` to match `codex app-server`, and defaulting to `~/.codex/config.toml` when
`CODEX_HOME` is unset or empty) and emits `{ enabled: false }` per thread for
every discovered `[mcp_servers.<name>]` table name not authorized by the current
step. Precedence is `ambient disabled overlays < codexConfig.mcp_servers <
mcpServers < worker-owned owenloop mount`, so step-authorized servers remain
enabled when permitted by the active permission ceiling and the worker-owned
`owenloop` mount always wins. Authentication (`auth.json` / OS keyring),
`CODEX_HOME`, and all operator files remain untouched. Discovery is strictly
read-only and fail-soft: a missing, empty, unreadable, or malformed
`config.toml` (or an unresolvable home directory) adds no worker-start crash and
discovers no ambient names — which means fail-soft fallback is not proof that
unknown servers in an unreadable or malformed file were disabled.

This boundary suppresses only discoverable `[mcp_servers.<name>]` entries in the
resolved user `config.toml`. It does **not** isolate plugin-contributed MCP
servers loaded from enabled `[plugins."<id>"]` tables in the same user
`config.toml` via plugin `.mcp.json` files: that surface is an explicit
out-of-scope, fail-open gap because per-name `{ enabled: false }` overlays only
work when Codex already has a transport definition in the `mcp_servers` layer
and otherwise fail bootstrap with `invalid transport`. The worker-owned reserved
`owenloop` mount still overrides any plugin-provided `owenloop` entry because it
supplies a complete transport spec. Likewise, this does not edit operator
settings, select a different binary, or claim complete isolation of project,
managed, provider, hook, or other configuration layers described above.

`harness-codex.test.ts` checks exact default/subset policies and builder purity;
`harness-contract-fixtures.test.ts` drives the real adapter through the separately
marked synthetic `codex-app-server-mcp-policy.jsonl` policy model. The latter
checks all five tools and smaller subsets under `never`, excluded/unknown tools,
foreign authority, and cross-process-style resume without own-tool elicitation.
These are offline protocol tests with constant fixture results, not new live
provider runs or real holder side effects. Historical recordings remain
unchanged; existing replay and approval tests retain legacy coverage. Opt-in
live tests are not needed for this regression proof.

## Neutral approval modes

`permissionMode` names how much a step may do before a human is consulted. It is the one neutral field whose values were vendor-specific: Claude Code's never-prompt mode is `bypassPermissions` and Codex's is `never`, and each adapter refuses the other's. A step that must never prompt therefore had to name one vendor's word, which pinned the step to that vendor exactly as an explicit `id:` would.

The neutral vocabulary is three positions on one axis:

| Neutral value | What is the gate | Claude Code | Codex | Antigravity | OpenCode |
|---|---|---|---|---|---|
| `ask` | a human, before anything beyond trivially safe reads | `default` | `untrusted` | `default` + ACP `human-gate` | refused in preflight |
| `auto-safe` | a classifier; it proceeds on ordinary work and escalates only when an action is potentially dangerous | `default` + the adapter's gatekeeper | `on-request` | `default` + ACP `classifier` | `build` + `permission: {'*':'ask'}` + ACP `classifier` |
| `full-access` | nothing; the harness never consults a human and a failed action is reported back to the model | `bypassPermissions` + `allowDangerouslySkipPermissions` | `never` | `auto` + ACP `allow-all` | `build` + `permission: {'*':'allow'}` + ACP `allow-all` |

`auto-safe` is not a milder `full-access`. It can still escalate, which is the whole point of it, so an adapter must never map it onto a never-ask mode. The two exist separately so a definition states the choice rather than having it inferred.

### Who does the gating, and how a headless step escalates

The vendor classifiers do not, in practice, consult anyone. The SDK's `auto` mode was probed with five actions — among them a recursive delete on an absolute path outside the session working directory, an outbound network request, and a read of a file outside that directory. It consulted the host on none of them, auto-denied none of them, and four ran. `auto` also never reaches the SDK's `canUseTool` callback, so no host-side wiring can give it an exception path.

The Claude Code adapter therefore does not delegate `auto-safe` to `auto`. Both `ask` and `auto-safe` translate to `default`, the one SDK mode that routes every unapproved tool call to `canUseTool`, and the adapter's own gatekeeper decides:

- **Path containment.** A tool call naming a path outside the step's working directory escalates under either policy, except when both the step explicitly declares `filesystem: unrestricted` and the call is one of the shared audited filesystem readers: `Read`, `Glob`, or `Grep`. A harness-reported `blockedPath` remains authoritative, and writes, non-read tools, and calls with narrower or omitted filesystem declarations remain workdir-contained. This is decidable and is the check that catches the probes above.
- **A shell deny-list.** Under `auto-safe`, `Bash` escalates on a short list of destructive or exfiltrating patterns (`sudo`, recursive force-delete, device writes, ownership changes, `curl`/`wget` carrying a request body, changes to what runs on the machine outside the step). It is a deny-list, not a proof: an obfuscated command gets past it. A step whose every command must be reviewed says `ask`, which escalates all of them without consulting the list.
- **Policy.** `ask` allows a declared-safe filesystem read: normally that means a contained read, while an explicitly unrestricted filesystem also permits the audited `Read`/`Glob`/`Grep` exception above. It still escalates writes, network readers, and every other operation. `auto-safe` allows ordinary work and escalates what the two checks above establish. The worker-owned `owenloop` MCP mount is allowed under both, because gating it would remove a stuck step's ability to say so.

An escalation in a Shift-dispatched run cannot be a synchronous prompt — no person is watching at the moment of the call, and a call left waiting is a stall that re-arms the step into a retry storm. The adapter denies the call and routes the agent to the `ask` MCP tool, which freezes the owed artifact, closes the run without burning further attempts, and puts the question on a human's attention feed with an answer path back into the next attempt. The denial is also emitted as a progress event, so an operator can see a gate that fired.

A step that names no `permissionMode` at all reaches the SDK's `default` and is gated under the `classifier` policy. Before the gatekeeper existed such a step was denied wholesale — `default` denies when no callback is wired — silently and finally, with nobody prompted and nothing recorded.

For each neutral value an adapter must either map it onto the vendor mode with the same meaning, or refuse it in preflight. Refusal is a legitimate answer and fails closed: the worker releases its claim and starts no model process. Mapping a value onto a mode that grants more than the value describes is never legitimate.

Each adapter still accepts its own vendor vocabulary and still refuses the other's, so no already-published definition changes meaning. A definition that uses a neutral value must declare the `neutral-approval-modes.v1` runtime feature. On a CLI that predates the feature, both shipped adapters refuse the neutral value as out-of-vocabulary and the step fails closed, but the message names a bad permission mode rather than an old runtime; the feature declaration moves that diagnosis to the bundle compatibility check, before any order is offered.

The Claude Code adapter refuses a `read-only` allow-list containing anything outside `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, and the born-bound control tools. With `network: owenloop-only`, the allowed read-only built-ins narrow to `Read`, `Glob`, and `Grep`; `WebFetch` and `WebSearch` remain available only with `network: unrestricted`. The Claude Code adapter refuses an `owenloop-only` allow-list containing Bash, web tools, skills, agent delegation, or any unaudited tool. The Claude Code adapter also refuses authored external MCP tool names because the current option surface cannot prove an exact per-tool allow-list for an external server.

## Owenloop control-plane exception

`network: owenloop-only` means that the Step Agent may reach only the born-bound Owenloop MCP control plane for the held order. The exception exists so the Step Agent can call `get_order`, `submit`, and `ask`; without those calls the Step Agent cannot inspect, complete, or honestly hold an impossible order.

For Claude Code isolation, the adapter sets `settingSources: []`, `strictMcpConfig: true`, disables skills, excludes hooks and external MCP servers, and mounts only the worker-created `owenloop` MCP server. The restricted MCP child positively registers exactly `get_order`, `submit`, and `ask`; the restricted MCP child does not register `reject`. A future work-holder tool therefore does not enter restricted sessions unless the adapter explicitly adds the tool to the positive registration list. The adapter also restricts built-in tools to an audited no-network set. The same option construction runs for cold start and resume.

The born-bound Owenloop MCP server is created by the worker from the live workflow, run, origin, account, Shift, and held claim. Workflow extension data cannot replace that mount. During isolation, the adapter adds `mcp__owenloop__get_order`, `mcp__owenloop__submit`, and `mcp__owenloop__ask` to `allowedTools` so those control calls execute without an unattended permission prompt. `allowedTools` controls permission automation; `allowedTools` does not filter the MCP server's `tools/list` response. The positive registration list on the MCP child is the visibility boundary. The adapter also adds `mcp__owenloop__reject` to `disallowedTools` as defense in depth. A direct deny or an MCP wildcard deny that blocks Owenloop `get_order`, `submit`, or `ask` is refused.

Outside Claude Code isolation, the default work-holder MCP child registers `get_order`, `submit`, `reject`, `ask`, and `put_file_artifact`.

## Security boundary

### Claude exact work root

A dedicated audit Shift may enable `OWENLOOP_CLAUDE_EXACT_WORKDIR=1` in the
host environment. It is a host-only setting: it is removed before the Claude
child is launched and is not carried in prompts, events, provider options, or
durable session records. Absence leaves existing workflows unchanged; any other
present value fails configuration before a provider query starts.

This profile requires an explicit or derived built-in surface containing only
`Read`, `Glob`, and `Grep` (an explicit `tools: []` remains valid). It forces
the same isolated settings/MCP/skills profile described above, rejects an
incompatible authored surface rather than silently filtering it, and keeps the
born-bound `get_order`, `submit`, and `ask` controls headless.

Every path-bearing built-in is intercepted by a host-owned `PreToolUse` guard
before the SDK's bare `allowedTools` approval can run. A well-formed lexical
path inside the exact step directory proceeds headlessly. Outside, malformed,
or SDK-blocked paths are final fixed-message denials: they never create a human
tool approval, and the agent must work inside the directory or use `ask` when
the order is impossible there. The callback retains the same final-deny check
as defense in depth.

For a configured model, both cold and resumed strict turns require the provider
to confirm the identical literal model name. Missing identity, a different
model, an unavailable model, or a structured fallback event fails the turn
instead of accepting a substitute. No fallback model is configured.

The boundary is lexical containment only; it does not claim to defeat symlinks
or special files. Snapshot construction remains responsible for those separate
checks.

`x.harness` permission fields are enforced policy. Adapter preflight must prove that the selected adapter can implement each authored restriction exactly; unsupported policy fails closed.

`advisory.tools` is model guidance only. `advisory.tools` does not configure an adapter, does not remove a provider tool, and is not a security boundary.

### Host `permissionModeCeiling`

When a managed shift runs under a Standing Host Supervisor (`OWENLOOP_HOST_POLICY_SNAPSHOT`), the local `host-policy.json` ceiling (`permissionModeCeiling`, default `auto-safe`) bounds every step's effective permission mode across the neutral security ladder:

- `ask` (rank `0`) < `auto-safe` (rank `1`) < `full-access` (rank `2`).

Enforcement is layered and fail-closed:

1. **Neutral preflight (`harness/permissions.ts`)**: `preflightStepPermissions` and `preflightPermissionCeiling` refuse any step whose effective mode exceeds the ceiling (or cannot be ranked by the selected adapter) with a `PermissionIssue` on `permissionMode`, before any model process starts. When a step omits `permissionMode`, it defaults to the ceiling itself rather than widening.
2. **Gatekeeper and ACP transport clamping (`harness/gatekeeper.ts`, `harness/acp-transport.ts`)**: `enforceGatePolicyCeiling` and `enforceAcpGatePolicyCeiling` clamp tool-call decisions as defense in depth. Under an `ask` ceiling, classifier auto-approvals tighten to `human-gate` (non-trivial mutations and shell calls escalate). Under an `auto-safe` ceiling, path containment and dangerous-command checks remain mandatory, and ACP `allow-all` shortcuts are disabled unless `permissionModeCeiling === 'full-access'`.
3. **Adapter preflight and safe defaults**: each adapter implements `effectivePermissionMode(permissions)` to map both neutral and vendor-native modes onto the ladder:
   - **Claude Code (`claude.ts`)**: `plan`/`dontAsk` → `ask`; `default`/`acceptEdits` → `auto-safe`; `bypassPermissions`/`auto` → `full-access`. Under a ceiling, omitted `permissionMode` explicitly sets SDK `permissionMode: 'default'` with no `allowDangerouslySkipPermissions` flag, and `start`/`deliver` refuse modes above the ceiling before constructing an SDK query.
   - **Codex (`codex.ts`)**: `untrusted` → `ask`; `on-request` → `auto-safe`; `never` → `full-access`. Under a ceiling, the legacy omitted-mode default of `never` is replaced by `untrusted` (`ask` ceiling) or `on-request` (`auto-safe` ceiling), and `start`/`deliver` refuse `full-access`/`never` above the ceiling before spawning `codex app-server`.
   - **Antigravity (`antigravity.ts`)**: `plan` → `ask`; `default`/`accept-edits` → `auto-safe`; `auto` → `full-access`. `auto` and `full-access` are refused above the ceiling and never select ACP `allow-all` under `ask` or `auto-safe`.
   - **OpenCode (`opencode.ts`)**: `build`/`plan` and omitted mode map to `auto-safe`; `full-access` maps to `full-access`. Because OpenCode cannot isolate `owenloop` MCP calls under `human-gate`, an `ask` ceiling fails closed in preflight for every step (including omitted `permissionMode`), and `OPENCODE_CONFIG_CONTENT` never emits `{ "*": "allow" }` unless `permissionModeCeiling === 'full-access'`.

When `OWENLOOP_HOST_POLICY_SNAPSHOT` is absent (unmanaged shifts), ceiling checks are inactive and existing adapter defaults remain unchanged.

## Claude SDK idle recovery

`OWENLOOP_CLAUDE_IDLE_TIMEOUT_MS` is an opt-in, host-only Claude Code setting. It accepts a canonical decimal duration from `1000` through `3600000` milliseconds; a present invalid value is a typed configuration failure before the model is started. The pilot value is `600000` (ten minutes). The setting is deliberately not passed to the SDK child environment.

When enabled, the timer measures silence between raw SDK messages, including partial stream events, rather than total turn time. Recovery logs contain only local lifecycle lines, typed failure categories, and sanitized timestamps: provider session ids, cwd, stderr, result/init prose, assistant/user payloads, and partial events are suppressed. Recovery applies only when the order has exactly one non-empty owed output: it permits a primary turn, one same-session wake, and one cold replay. A submit or other hub outcome wins every race. Authentication, permission-policy, model-unavailable, and configuration failures go straight to a producer-side `ask`; exhausted recovery also holds through `ask` rather than releasing the debt.

Phase and consumed wake/cold flags are fsynced before dispatch. A crash may therefore skip a phase but cannot duplicate it; re-dispatch of the same run reads the same checkpoint. A human retry has a new run id and a fresh budget. Once the hub confirms submission or claim loss, the worker stops its lease before provider cleanup; recovery cleanup is best-effort and bounded to five seconds, so a stuck adapter cannot keep heartbeats or ownership semantics alive. `work sessions` shows phase, flags, activity/deadline and typed category for recovery rows, identifies `held` as requiring human action, and redacts the provider token/resume command in both table and JSON output. Start and resume retain the dedicated `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` isolation environment.
