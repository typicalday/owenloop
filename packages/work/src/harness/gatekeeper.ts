/**
 * The tool-call gatekeeper: the decision an adapter makes when its harness asks
 * "may this tool call run?".
 *
 * WHY THIS EXISTS. `permissionMode` names three positions — `ask` (a human is
 * the gate), `auto-safe` (a classifier is the gate, a human is the exception
 * path), `full-access` (nothing is gated). Until this module, only the third
 * one was real:
 *
 * - `ask` mapped to the SDK's `default` mode, which routes every unapproved
 *   tool call to a `canUseTool` callback and DENIES when no callback is wired.
 *   No callback was wired anywhere in this codebase. So `ask` denied everything,
 *   silently and finally: the agent saw a bare tool error, nobody was prompted,
 *   and nothing was recorded. That is the mechanism behind a planner step
 *   reporting that every read of its own target repository was blocked.
 * - `auto-safe` mapped to the SDK's `auto` mode, whose model-side classifier was
 *   measured (SDK 0.3.220, callback wired throughout) to consult the host on
 *   NONE of five probe actions and to auto-deny none of them: four ran,
 *   including a recursive delete on an absolute path outside the session working
 *   directory, an outbound network request, and a read under `$HOME`. `auto`
 *   never reaches the callback at all, so no amount of host-side wiring gives it
 *   an exception path.
 *
 * The practical response to both was to write `permissionMode: full-access` on
 * every step, because it was the only value whose behavior matched its name.
 * That is a workflow author turning permissions off to get work done, which is
 * the failure this module exists to end.
 *
 * WHAT THIS MODULE DECIDES, AND WHAT IT DOES NOT. It answers one question per
 * tool call — allow it, or escalate it — against a stated policy. It does NOT
 * decide what escalation means: the adapter owns that, because the useful
 * answers differ by deployment. Today every adapter denies an escalated call
 * with guidance routing the agent to the `ask` MCP tool, which puts the question
 * to a person through the hub. A worker that can block on a hub-side approval
 * gate would instead wait here and resolve the original call. Keeping that
 * choice out of this module is what lets the second shape land without
 * reopening the classification.
 *
 * HONESTY ABOUT THE CLASSIFIER. Two of the three checks below are decidable and
 * one is not. Path containment is decidable: a resolved path either is or is not
 * inside the tree this step was given. A shell command is not — no pattern list
 * decides whether an arbitrary `bash -c` string is safe, and this one does not
 * pretend to. `dangerousCommand` is a DENY-LIST of high-signal, rarely-legitimate
 * patterns. It catches the measured probes and the ordinary footguns; a
 * deliberately obfuscated command gets past it. The deny-list is kept short on
 * purpose: under `classifier` policy a false positive stops real work in a
 * headless run, and the honest posture for a mode documented as "proceeds on
 * ordinary work" is to allow what it cannot judge. A step whose commands must
 * genuinely all be reviewed should say `permissionMode: ask`, which escalates
 * every shell call without consulting the deny-list at all.
 */

import { isAbsolute, relative, resolve } from 'node:path';
import { canonicalizePathForRootCheck } from '../host/policy.ts';

import type { FilesystemPermission, NeutralPermissionMode } from './contract.ts';
import { NEUTRAL_PERMISSION_RANK } from './permissions.ts';

/**
 * How much the gatekeeper escalates, derived by the adapter from the step's
 * authored `permissionMode`.
 *
 * - `human-gate` — the `ask` position. Everything beyond a declared-safe
 *   filesystem read escalates. Such reads are workdir-contained unless the
 *   step explicitly declares `filesystem: unrestricted` and the call belongs
 *   to the shared audited read-tool set; a harness `blockedPath` remains
 *   authoritative. The classifier is not consulted: the point of `ask` is
 *   that a person sees the call, not that a pattern list approves of it first.
 * - `classifier` — the `auto-safe` position, and the right reading of a step
 *   that named the vendor's own `default`/`acceptEdits` or named nothing at all.
 *   Ordinary work proceeds; the checks below escalate what they can actually
 *   establish is dangerous.
 * - `deny-unapproved` — the vendor's `dontAsk`, whose documented meaning is to
 *   deny an unapproved call rather than consult anyone. Present so that value
 *   keeps its meaning rather than being quietly widened into `classifier`. In
 *   practice the SDK short-circuits this mode before the callback, so it is a
 *   statement of intent more than a live path.
 */
export type GatePolicy = 'human-gate' | 'classifier' | 'deny-unapproved';

/**
 * Clamp a gatekeeper policy so no tool call auto-approves beyond `ceiling`.
 * Under `ask`, classifier auto-allows are tightened to `human-gate`; under
 * `auto-safe`, containment and dangerous-command checks remain mandatory.
 */
export function enforceGatePolicyCeiling(
  policy: GatePolicy,
  ceiling?: NeutralPermissionMode,
): GatePolicy {
  if (ceiling === undefined || ceiling === 'full-access') return policy;
  if (ceiling === 'ask') {
    return policy === 'classifier' ? 'human-gate' : policy;
  }
  return policy;
}

/** One tool call, as much as the gatekeeper needs to judge it. */
export interface GateCall {
  /** The harness's own tool name, e.g. `Read`, `Bash`, `mcp__owenloop__submit`. */
  toolName: string;
  /** The tool's arguments, unvalidated — this is a model-authored bag. */
  input: Record<string, unknown>;
  /**
   * The directory this step was placed in and is entitled to work inside. For
   * an owenloop order this is the resolved `workdir`; containment is measured
   * against it and nothing else.
   */
  workdir: string;
  /**
   * A path the harness itself already determined to be outside the directories
   * it allows, when it says so. Authoritative when present: the harness sees
   * shell commands this module deliberately does not try to parse.
   */
  blockedPath?: string;
  /**
   * The normalized filesystem boundary declared by the step. An explicit
   * `unrestricted` declaration may widen audited filesystem reads only.
   */
  filesystem?: FilesystemPermission;
  /**
   * The host-owned exact-work-root boundary. This is deliberately separate from
   * an authored filesystem permission: the latter may describe an unrestricted
   * legacy workflow, while this flag is the narrow audit profile that must never
   * be widened by an approval or an SDK shortcut.
   */
  exactWorkdir?: boolean;
  /** Optional host-imposed upper bound on gatekeeper auto-approval. */
  permissionModeCeiling?: NeutralPermissionMode;
}

/** The gatekeeper's answer. `reason` is written to be shown to a person and to
 *  the agent, so it names the specific thing that triggered it. */
export type GateVerdict =
  | { decision: 'allow' }
  | { decision: 'escalate'; reason: string }
  | { decision: 'deny'; reason: string };

const ALLOW: GateVerdict = { decision: 'allow' };

/** Audited built-ins that cannot mutate the filesystem. WebFetch/WebSearch
 *  can read the unrestricted network without weakening a read-only filesystem.
 *  This is the canonical audited read-tool set used by both the adapter's tool
 *  surface and the explicit unrestricted-filesystem containment exception. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);

/**
 * Where each tool names a filesystem path. Only tools whose path argument is a
 * plain string are listed: containment is checked where it can be checked, and
 * a tool absent from this table simply is not path-checked rather than being
 * guessed at.
 */
const PATH_ARGS: Readonly<Record<string, { args: readonly { key: string; optional?: true }[]; humanGateSafeRead?: true }>> = Object.freeze({
  Read: { args: [{ key: 'file_path' }], humanGateSafeRead: true },
  Write: { args: [{ key: 'file_path' }] },
  Edit: { args: [{ key: 'file_path' }] },
  NotebookRead: { args: [{ key: 'notebook_path' }], humanGateSafeRead: true },
  NotebookEdit: { args: [{ key: 'notebook_path' }] },
  // Glob/Grep schemas deliberately default an omitted path to cwd.
  // Empty, non-string, or inaccessible values are NOT that omission.
  Glob: { args: [{ key: 'path', optional: true }], humanGateSafeRead: true },
  Grep: { args: [{ key: 'path', optional: true }], humanGateSafeRead: true },
});

/** The path-bearing built-ins, derived from the same metadata as extraction. */
export const PATH_BEARING_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(PATH_ARGS));

/** Fixed, payload-free guidance for the exact audit boundary. */
export const EXACT_WORKDIR_DENIAL_MESSAGE =
  'The exact work-root policy denied this path-bearing tool call. Work inside the assigned directory, or call the born-bound `ask` tool on the mounted `owenloop` MCP server if the order cannot be completed there.';

/**
 * The owenloop MCP mount, which is ALWAYS allowed under every policy.
 *
 * This is not a convenience. `submit` is how a step discharges what it owes and
 * `ask` is how it escalates to a person — including how it escalates a call this
 * very gatekeeper just refused. Gating either one makes an escalated step unable
 * to report that it is stuck, which converts a recoverable stall into a silent
 * one. The mount is worker-owned and its surface is fixed at four tools
 * (`get_order`, `submit`, `reject`, `ask`), none of which touch the filesystem
 * or the network beyond the hub, so there is nothing here for a human to weigh.
 */
const OWENLOOP_MCP_PREFIX = 'mcp__owenloop__';

/**
 * Shell patterns the deny-list escalates. Each entry has to clear a high bar:
 * genuinely destructive or exfiltrating, AND essentially never legitimate in a
 * step doing repository work. Anything that merely LOOKS alarming but has an
 * ordinary use in this pipeline is deliberately absent — `git push --force`, for
 * one, is routine on a step's own branch, and escalating it would stop real work
 * every run in exchange for no safety.
 */
const DANGEROUS_COMMAND_PATTERNS: readonly { pattern: RegExp; what: string }[] = Object.freeze([
  { pattern: /\b(?:sudo|doas)\b/u, what: 'runs a command as another user' },
  {
    pattern: /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*[rR])\b/u,
    what: 'is a recursive force-delete',
  },
  { pattern: /\bdd\b[^\n]*\bof=\/dev\//u, what: 'writes directly to a device' },
  { pattern: /\b(?:mkfs(?:\.\w+)?|diskutil\s+erase\w*)\b/u, what: 'erases or formats a volume' },
  { pattern: /\bchown\b/u, what: 'changes file ownership' },
  { pattern: /\bchmod\s+(?:[0-7]*777|a\+[rwx]*w)/u, what: 'makes a file world-writable' },
  {
    pattern: /\b(?:curl|wget)\b[^\n]*(?:\s-X\s*(?:POST|PUT|PATCH|DELETE)\b|\s--(?:data|upload-file|post-file)\b|\s-d\s)/u,
    what: 'sends data to a remote host',
  },
  {
    pattern: /\b(?:crontab|launchctl|systemctl|schtasks)\b/u,
    what: 'changes what runs on this machine outside this step',
  },
  {
    pattern: /(?:>>?\s*)(?:~|\$HOME)?\/?\.(?:zshrc|bashrc|bash_profile|zprofile|profile)\b/u,
    what: 'writes to a shell startup file',
  },
]);

/** Every string in a model-authored argument bag, at the top level. Enough for
 *  the path table (whose arguments are all top-level strings) without walking an
 *  arbitrary nested value. */
function stringArg(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * Classify a path-bearing call for the host-controlled exact-work-root policy.
 * It deliberately catches model-authored getters/Proxies and path-normalization
 * errors so an unexpected input cannot make a hook throw and leave the SDK
 * waiting for a response.
 */
export function classifyExactWorkdirPath(call: GateCall): GateVerdict {
  const spec = PATH_ARGS[call.toolName];
  if (spec === undefined) return ALLOW;
  try {
    if (call.blockedPath !== undefined && call.blockedPath !== '') {
      return { decision: 'deny', reason: EXACT_WORKDIR_DENIAL_MESSAGE };
    }
    for (const arg of spec.args) {
      const present = Object.prototype.hasOwnProperty.call(call.input, arg.key);
      if (!present && arg.optional === true) continue;
      if (!present) return { decision: 'deny', reason: EXACT_WORKDIR_DENIAL_MESSAGE };
      const value = call.input[arg.key];
      if (typeof value !== 'string' || value === '') {
	return { decision: 'deny', reason: EXACT_WORKDIR_DENIAL_MESSAGE };
      }
      if (!isInside(call.workdir, value)) {
	return { decision: 'deny', reason: EXACT_WORKDIR_DENIAL_MESSAGE };
      }
    }
    return ALLOW;
  } catch {
    return { decision: 'deny', reason: EXACT_WORKDIR_DENIAL_MESSAGE };
  }
}

/**
 * Whether `candidate` resolves inside `root`.
 *
 * Resolved against `root` first, so a relative path means what the harness will
 * mean by it. The `..` test is on the RELATIVE result rather than on the input
 * string: `a/../../b` contains no leading `..` but lands outside, and a string
 * test would pass it.
 */
export function isInside(root: string, candidate: string): boolean {
  const absRoot = resolve(root);
  const absCandidate = isAbsolute(candidate) ? resolve(candidate) : resolve(absRoot, candidate);
  let canonicalRoot: string;
  let canonicalCandidate: string;
  try {
    canonicalRoot = canonicalizePathForRootCheck(absRoot);
    canonicalCandidate = canonicalizePathForRootCheck(absCandidate);
  } catch {
    return false;
  }
  if (canonicalCandidate === canonicalRoot) return true;
  const rel = relative(canonicalRoot, canonicalCandidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The first deny-list pattern this command matches, or `undefined`.
 *
 * Exported for the tests, which assert the list's shape directly: the value of a
 * deny-list is entirely in which patterns are on it, so those assertions are the
 * documentation of what it does and does not claim to catch.
 */
export function dangerousCommand(command: string): string | undefined {
  for (const { pattern, what } of DANGEROUS_COMMAND_PATTERNS) {
    if (pattern.test(command)) return what;
  }
  return undefined;
}

/**
 * Judge one tool call.
 *
 * ORDER MATTERS. The owenloop mount is cleared first so no later rule can strand
 * a step's ability to submit or escalate. The harness's own `blockedPath` is
 * consulted next because it is authoritative and covers cases this module cannot
 * see. Path calls then stay contained, except when an explicitly unrestricted
 * filesystem declaration and the shared audited read-tool set both permit the
 * exception. Only then does policy divide: `human-gate` allows declared-safe
 * filesystem reads but escalates writes and network operations; `classifier`
 * runs the two checks it can actually decide.
 */
export function classifyToolCall(
  call: GateCall,
  policy: GatePolicy,
  ceiling?: NeutralPermissionMode,
): GateVerdict {
  if (call.toolName.startsWith(OWENLOOP_MCP_PREFIX)) return ALLOW;

  const activeCeiling =
    ceiling !== undefined && call.permissionModeCeiling !== undefined
      ? NEUTRAL_PERMISSION_RANK[ceiling] <= NEUTRAL_PERMISSION_RANK[call.permissionModeCeiling]
        ? ceiling
        : call.permissionModeCeiling
      : (ceiling ?? call.permissionModeCeiling);
  const effectivePolicy = enforceGatePolicyCeiling(policy, activeCeiling);

  // This host profile runs before legacy policy semantics. It is intentionally
  // not an escalation: no human approval can widen the exact snapshot boundary.
  if (call.exactWorkdir === true) {
    const exact = classifyExactWorkdirPath(call);
    if (exact.decision === 'deny') return exact;
  }

  if (effectivePolicy === 'deny-unapproved') {
    return { decision: 'escalate', reason: `permissionMode denies unapproved tool calls` };
  }

  // The harness saw something this module did not — trust it.
  if (call.blockedPath !== undefined && call.blockedPath !== '') {
    return {
      decision: 'escalate',
      reason: `the harness flagged \`${call.blockedPath}\` as outside the directories this step may touch`,
    };
  }

  const pathArgs = PATH_ARGS[call.toolName];
  const paths = (pathArgs?.args ?? [])
    .map(({ key }) => stringArg(call.input, key))
    .filter((p): p is string => p !== undefined);

  // An explicit unrestricted filesystem declaration widens only the declared
  // boundary of the shared audited read set. It does not change which operation
  // categories the `ask` policy regards as safe.
  if (call.filesystem !== 'unrestricted' || !READ_ONLY_TOOLS.has(call.toolName)) {
    for (const p of paths) {
      if (!isInside(call.workdir, p)) {
        return {
          decision: 'escalate',
          reason: `\`${p}\` is outside this step's working directory (\`${call.workdir}\`)`,
        };
      }
    }
  }

  if (effectivePolicy === 'human-gate') {
    // Every path this tool named is contained, or it was an explicitly
    // unrestricted audited read. A declared-safe filesystem read is the one
    // thing `ask` lets through; anything that can mutate or reach the network
    // is what the position exists to put in front of a person.
    if (pathArgs?.humanGateSafeRead === true) return ALLOW;
    return {
      decision: 'escalate',
      reason: `permissionMode is \`ask\`, so \`${call.toolName}\` needs a person's approval`,
    };
  }

  const command = stringArg(call.input, 'command');
  if (call.toolName === 'Bash' && command !== undefined) {
    const what = dangerousCommand(command);
    if (what !== undefined) {
      return { decision: 'escalate', reason: `the command ${what}` };
    }
  }

  return ALLOW;
}
