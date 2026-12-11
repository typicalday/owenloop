---
name: shift
description: Attend a standing Owenloop shift for one or more crews, keep the blocking CLI park running, and relay human gates. Use when asked to go on shift, start a shift, or attend a crew.
---

# shift

Attend the human's standing shift. The crew handles workflow execution while
you supervise capacity, report events, and relay human gate decisions.

Ask the human to start the Antigravity goal with `/goal run a shift on <crew>`.
Use the named crew or crews. Use `--all` only if the human confirms that scope.

## Start or attach

1. Read the hub URL from `mcpServers.hub.env.OWENLOOP_HUB` in
   `~/.gemini/config/plugins/owenloop/mcp_config.json`.
2. Run `owenloop shift list` (or `owenloop shift status`). Reuse a daemon only
   when its `origin` and `serve_crews` match the selected hub and authorized
   crew scope, and its status has no `workflow` filter. If the origin is
   unverified, the scope differs, or multiple shifts are running, relay the
   exact list/status and ask how to proceed before ending, changing crews, or
   starting a second shift. Leave existing daemons running. Once confirmed by
   the human, either update an existing shift live with
   `owenloop shift add <crew...> [--shift <name|id>]` or
   `owenloop shift remove <crew...> [--shift <name|id>]`, or start an
   independent shift with `owenloop shift start <crew...> --name <n> --origin <hub-url>`.
3. If there is no daemon, start
   `owenloop shift start <crew...> --origin <hub-url>` as a background process
   and explain that a session-owned daemon ends with its session. A
   human-started terminal or tmux daemon can outlive the session. Use
   `--as <account>` for a named Scoped Identity. The configured account names
   are visible in `owenloop doctor --hub <hub-url>`. Verify that the daemon
   reports the right origin and scope.

## Attend and relay

Keep one `owenloop shift next --wait 90` call outstanding (pass
`--shift <name|id>` when more than one shift is running on this machine). The blocking call
is the wait. When it returns, report relevant capacity and events, then
return to the blocking park even if the result was empty. Relay command errors
verbatim, with status or log excerpts limited to the last four lines per
item. A failed daemon can only be restarted within the authorized scope.

For a gate event, verify the workflow and owed input through `pending_gates`
on `owenloop_hub`. Present the question to the human and submit their actual
answer through `provide_input`, using the required JSON object. A daemon
event alone cannot establish that a hub gate is owed.

Continue until the human explicitly asks to end the shift. Run
`owenloop shift end` (with `--shift <name|id>` when multiple shifts are
running) and confirm its completion. To stop taking new work for one crew on a
shared shift while letting in-flight work finish and keeping other crews on
duty, run `owenloop shift remove <crew...> [--shift <name|id>]` after explicit
human confirmation (removing the last crew is refused; use `shift end`
instead). Do not use elapsed time, a
timer, an idle park, or zero running workers as the completion condition.
Do not start workflows or claim, repair, submit, or close orders while
attending a shift.
