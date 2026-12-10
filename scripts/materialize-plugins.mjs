/**
 * Materialize the committed plugin copies from their
 * source files.
 *
 * The `_skills/` and `_hooks/` trees are the single source of truth. The copies
 * under `claude-code/plugin/` and `codex/plugins/owenloop/` are committed
 * because `claude plugin marketplace add` reads a checkout directly;
 * generating them only during `prepack` would leave a fresh checkout unable to
 * install the marketplace. Do not wire this
 * command into `prepack`, `build`, or `check`: the committed-output test must
 * detect drift rather than repairing drift before it is asserted. Run
 * `npm run materialize:plugins` after changing a source tree.
 */

import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const checkAntigravity = process.argv.includes('--check-antigravity');

for (const [sourceRel, destinationRel] of [
  ['plugins/_skills', 'plugins/claude-code/plugin/skills'],
  ['plugins/_hooks', 'plugins/claude-code/plugin/hooks'],
  ['plugins/_skills', 'plugins/codex/plugins/owenloop/skills'],
  ['plugins/_hooks', 'plugins/codex/plugins/owenloop/hooks'],
]) {
  if (checkAntigravity) continue;
  const source = join(ROOT, sourceRel);
  const destination = join(ROOT, destinationRel);
  rmSync(destination, { recursive: true, force: true });
  cpSync(source, destination, { recursive: true });
}

const antigravitySkills = join(ROOT, 'plugins/antigravity/skills');
// Antigravity's conduct and shift skills use hosted run and gate commands.
for (const skill of ['author', 'ephemeral', 'graduate', 'plan']) {
  const path = join(antigravitySkills, skill, 'SKILL.md');
  let content = readFileSync(join(ROOT, 'plugins/_skills', skill, 'SKILL.md'), 'utf8')
    .replace(/^allowed-tools: .*\n/m, '');
  if (skill === 'author') {
    content = content.replace(
      /This plugin attaches[\s\S]+?confirm the real names before proceeding\./,
      'Use the `owenloop_hub` MCP server. Call eager tools such as `mcp_owenloop_hub_start_run` directly. For lazy tools such as `create_workflow`, read their schemas and invoke them with Antigravity’s MCP tools.',
    ).replace(
      /ask the human to run `owenloop work lint\n   <workflow-name \| path>` in their own shell\. This skill grants no Bash tool, so\n   you cannot run the command yourself\./,
      'save the exact draft to a temporary YAML file and run `owenloop work lint <path.yaml>` with Antigravity’s normal terminal permissions.',
    ).replace(
      /## Setup \(once per machine\)[\s\S]*$/,
      '## Setup (once per machine)\n\nRun `owenloop setup --antigravity-only --hub <origin>` after onboarding the machine to Owenloop. Enable Owenloop in Antigravity’s plugin settings and use its normal permissions for MCP calls and terminal commands.\n',
    );
  }
  if (skill === 'graduate') {
    content = content.replace(
      /`Write`, `Bash\(mktemp:\*\)`,\n`Bash\(owenloop:\*\)`, and `Bash\(rm:\*\)` exist only to/,
      'Use Antigravity’s file and terminal tools only to',
    );
  }
  if (skill === 'plan') {
    content = content.replace(
      /This is deliberately a mixed MCP-plus-CLI permission surface:[\s\S]+?substitute for the durable gate\./,
      'Use the `owenloop_hub` MCP server for discovery and live workflow actions. Use Antigravity’s file and terminal tools to stage the checked closure and run the local model check. Relay approval through the durable gate.',
    ).replace(
      /Run `owenloop cancel <workflow>\n   --reason "compiled plan declined"`/,
      'Read the hub URL from `mcpServers.hub.env.OWENLOOP_HUB` in `~/.gemini/config/plugins/owenloop/mcp_config.json`. Run `owenloop cancel <workflow> --hub <hub-url> --reason "compiled plan declined"` from a directory without a conflicting hub binding',
    );
  }
  if (checkAntigravity) {
    if (readFileSync(path, 'utf8') !== content) {
      throw new Error(`Antigravity skill ${skill} is out of date; run npm run materialize:plugins`);
    }
  } else {
    writeFileSync(path, content);
  }
}
