---
name: conduct
description: Supervise one hosted Owenloop workflow with a scoped shift, status checks, and human gate relay. Use when asked to run, conduct, or drive an Owenloop workflow.
---

# conduct

Supervise one workflow through the `owenloop_hub` MCP server and the local shift
CLI. Leave orders, submissions, retries, and run closure to the crew.

## Identify the workflow and shift

1. Call `list_workflows` and read the relevant definition with `get_workflow`.
   For an existing `wf_…` instance, confirm its state with `get_status` instead.
   Read the installed hub URL from `mcpServers.hub.env.OWENLOOP_HUB` in
   `~/.gemini/config/plugins/owenloop/mcp_config.json`.
2. Establish which crew serves the target before starting a daemon. Run
   `owenloop shift list` (or `owenloop shift status`) and verify whether an
   active daemon's `origin` and `serve_crews` match the requested hub and
   authorized scope. A daemon scoped to a `workflow` can be reused only for
   that exact existing target. A new run requires a daemon with no workflow
   filter. If an existing shift's scope differs or its origin is unverified,
   relay the exact list/status and ask how to proceed. Leave existing daemons
   running.
3. For a new workflow, start only the selected published definition and only
   after the human authorizes the launch. Use `start_run` for default routing.
   If the human explicitly chooses the default crew for this run, use
   `owenloop start <definition> --hub <hub-url> --crew <crew>` with any approved
   inputs. Use a directory without a conflicting hub binding for this command.
   Capture exactly one returned workflow ID and report routing errors verbatim.
4. If there is no compatible daemon (and after human confirmation if another
   shift is already running), start
   `owenloop shift start <crew> --name <unique-name> --origin <hub-url> --workflow <workflow-id>`
   as a background process owned by this session. Use `--as <account>` for a
   named Scoped Identity. The configured account names are visible in
   `owenloop doctor --hub <hub-url>`. Verify the daemon with
   `owenloop shift status --shift <name|id>`. A human-started terminal or tmux
   can host the daemon for supervision that outlives the session. Use `--all`
   only with explicit authorization.

## Attend the run

Keep one `owenloop shift next --wait 90` call outstanding (passing
`--shift <name|id>` whenever more than one shift is running on the machine).
The command itself blocks while idle. When it returns, relay relevant events
and call `get_status` for the captured ID, even if the event list was empty. Call
`pending_gates` to confirm owed human gates and relay them clearly. Use
`provide_input` only with the human's actual answer and the gate's required
JSON object. Never synthesize a gate answer.

If status reports `waitingOnCapabilities`, relay the exact missing
capabilities and affected steps to the human. Keep the run alive while
routing is resolved. Relay CLI failures verbatim, with status or log excerpts
limited to the last four lines per item.

If the target remains open, return to the blocking park. An idle result or
zero running workers leaves the conduct obligation active. Complete conduct
when the hub reports the target in a terminal state. End a session-owned
daemon dedicated to this target with `owenloop shift end --shift <name|id>`
(or `owenloop shift end` when it is the only shift). Leave any reused daemon
running.
