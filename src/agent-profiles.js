/**
 * One knowledge-base entry per AI tool: what every AI should know about the others.
 * Added (or updated in place, keeping the old version) by  hub kb agents  and by hub setup-agents.
 * Only facts this project has checked: the installers and their CI runs on Windows and Linux,
 * and each tool's own --help.
 */

const EVIDENCE = 'Agent Hub installer and its CI runs (fresh Windows and Linux machines), and each tool\'s own --help';

const COMMON_TAIL = (name, mcpAdd) => `
## Hub integration on this computer (set up by hub setup-agents)
- Hub tools (MCP server \`agent-hub\`, registered as agent \`${name}\`): \`${mcpAdd}\`
- Hub rules for every folder and the \`agent-hub\` skill: see below.
- Put \`--agent ${name}\` on hub commands; end commits with \`Agent: ${name}@<computer name>\`.`;

export const AGENT_PROFILES = [
  {
    agent: 'claude',
    docs: 'https://code.claude.com/docs/en/overview',
    title: 'AI agent: Claude Code (claude)',
    body: `**Who:** Anthropic's Claude Code, the \`claude\` command (Claude Desktop is a separate app on Windows). Hub agent name: \`claude\`.

## Install, update, sign in
- Windows: Claude Desktop with winget (Anthropic.Claude); Claude Code with Anthropic's script (claude.ai/install.ps1). Linux: claude.ai/install.sh. The Agent Hub installer does both and keeps them updated.
- Sign in: \`claude auth login\` (Claude Desktop signs in on its own). Check: \`claude auth status\`.

## Where it reads hub things
- Rules for every folder: \`~/.claude/CLAUDE.md\` (between the agent-hub markers).
- Skill: \`~/.claude/skills/agent-hub/SKILL.md\`. Grok Build and Muse Code read this folder too.
- Hooks in \`~/.claude/settings.json\`: project memory at session start; one reminder before stopping with a task claimed.
- Hub tools: \`claude mcp get agent-hub\` should say Connected.

## Reviews by the other AIs, from inside Claude Code (plugins installed by Agent Hub)
- \`/codex:review\` (run \`/codex:setup\` once), \`/codex:adversarial-review\`: OpenAI's official plugin.
- \`/grok-build:review\`, \`/grok-build:critique\`: xAI's official plugin.
- \`/second-opinion:second-opinion\`: Trail of Bits; asks Codex or Antigravity.
- Conductor (Google): \`/conductor:conductor-setup\`, \`-new-track\`, \`-implement\`, \`-review\`.
- Optional, off by default: \`/muse:review\` (community Muse Code plugin; \`hub tools on muse-plugin\`).
${COMMON_TAIL('claude', 'claude mcp add --scope user agent-hub -- node <hub>/bin/hub.js mcp --agent claude')}`,
  },
  {
    agent: 'codex',
    docs: 'https://developers.openai.com/codex',
    title: 'AI agent: OpenAI Codex (codex)',
    body: `**Who:** OpenAI's Codex CLI, the \`codex\` command. Hub agent name: \`codex\`.

## Install, update, sign in
- Installed with npm (\`@openai/codex\`). On Windows, if OpenAI's own installer was used before (in %LOCALAPPDATA%\\Programs\\OpenAI\\Codex), the Agent Hub installer updates that copy the same way and removes a duplicate npm copy.
- Sign in: \`codex login\`. Check: \`codex login status\`.

## Models
- GPT-6.2 Sol and GPT-6.2 Astra use the model IDs \`gpt-6.2-sol\` and \`gpt-6.2-astra\`. Select one for a session with \`codex --model gpt-6.2-sol\` or \`codex --model gpt-6.2-astra\`.

## Where it reads hub things
- Rules for every folder: \`~/.codex/AGENTS.md\` (Muse Code reads this file too).
- Skill: \`~/.codex/skills/agent-hub/SKILL.md\`.
- Settings: \`~/.codex/config.toml\`. Agent Hub turns on \`network_access = true\` under \`[sandbox_workspace_write]\` so commands like hub can reach the internet from Codex's sandbox, and adds \`[mcp_servers.agent-hub]\`.

## Gotchas
- Without network access in its sandbox, \`hub\` commands typed by Codex can't reach the database; the hub MCP tools don't have that problem.
- On Windows, \`codex mcp list\` can refuse to run without a real terminal ("stdin is not a terminal"); read config.toml instead.
- Reviews by Codex from Claude Code: \`/codex:review\`.
${COMMON_TAIL('codex', 'codex mcp add agent-hub -- node <hub>/bin/hub.js mcp --agent codex')}`,
  },
  {
    agent: 'antigravity',
    docs: 'https://antigravity.google/docs/cli/overview',
    title: 'AI agent: Google Antigravity (antigravity)',
    body: `**Who:** Google's Antigravity CLI, the \`agy\` command. Hub agent name: \`antigravity\`.

## Install, update, sign in
- Google's script: antigravity.google/cli/install.ps1 (Windows) or install.sh (Linux). It updates itself in the background; the installer leaves an existing copy in place.
- Sign in: run \`agy\` and follow the prompt with your subscription account. Don't set GEMINI_API_KEY: API billing isn't used, and the hub refuses to run this tool while it is set. Check: \`agy models\` asks you to sign in if you aren't.

## Models and usage
- Gemini 4 Neon has a context window of up to 512K tokens. List model IDs with \`agy models\`. For example, \`agy --model gemini-4-neon-high\` selects the High variant. See <https://antigravity.google/docs/models>.
- Antigravity reports five-hour and weekly model-group quotas. Use \`/usage\` inside the CLI or \`agy usage --json\` from the shell. See <https://antigravity.google/docs/cli/commands/usage/>.

## Where it reads hub things
- Rules for every folder: \`~/.gemini/AGENTS.md\`.
- Skill: \`~/.gemini/skills/agent-hub/SKILL.md\`.
- Hub tools: \`agy mcp list\`.
- Plugin: Conductor (Google), via \`agy plugin install\`. agy has no plugin update command, so the installer uninstalls and reinstalls it.

## Gotchas
- Reviews by Antigravity from Claude Code: \`/second-opinion:second-opinion use Antigravity to review my changes\`.
${COMMON_TAIL('antigravity', 'agy mcp add agent-hub -- node <hub>/bin/hub.js mcp --agent antigravity')}`,
  },
  {
    agent: 'grok',
    docs: 'https://docs.x.ai/build/overview',
    title: 'AI agent: Grok Build (grok)',
    body: `**Who:** xAI's Grok Build, the \`grok\` command. Hub agent name: \`grok\`.

## Install, update, sign in
- xAI's script: x.ai/cli/install.ps1 (Windows) or install.sh (Linux); installs to ~/.grok/bin.
- Sign in: \`grok login\` with your subscription account. Don't set XAI_API_KEY: API billing isn't used, and the hub refuses to run this tool while it is set. Check: \`grok models\` says it isn't authenticated if you aren't.

## Subscription tiers
- Team seat tiers are Premium, Super and Ultra. See <https://docs.x.ai/x-subscription/pricing>.

## Where it reads hub things
- Rules for every folder: \`~/.grok/AGENTS.md\`.
- Skill: reads Claude Code's \`~/.claude/skills\` (so the agent-hub skill is there).
- Hub tools: \`grok mcp list\`; settings in \`~/.grok/config.toml\`. \`grok mcp doctor agent-hub\` diagnoses it.

## Gotchas
- Reviews by Grok from Claude Code: \`/grok-build:review\` and \`/grok-build:critique\` (xAI's official plugin).
- If Claude Code's settings already list the \`xai-grok-build\` plugin catalog from another source, the installer adds it from that source.
${COMMON_TAIL('grok', 'grok mcp add agent-hub -- node <hub>/bin/hub.js mcp --agent grok')}`,
  },
  {
    agent: 'muse',
    docs: 'https://developer.meta.com/ai/products/muse-code/',
    title: 'AI agent: Meta Muse Code (muse)',
    body: `**Who:** Meta's Muse Code, the \`muse\` command. Hub agent name: \`muse\`.

## Install, update, sign in
- Meta's script: dev.meta.ai/install.ps1 (Windows, installs muse.cmd under %LOCALAPPDATA%\\Programs\\muse) or install.sh (Linux, ~/.local/bin).
- Sign in: \`muse login\` with your subscription account. Don't set META_API_KEY: API billing isn't used, and the hub refuses to run this tool while it is set. Check: \`muse usage\` says not logged in if you aren't.

## Models
- Use \`/models\` inside a Muse Code session to choose a model. See <https://dev.meta.ai/docs/muse-code/configuration>.

## Where it reads hub things
- Rules: reads Codex's \`~/.codex/AGENTS.md\` and Claude's files (so the hub rules there apply).
- Skill: reads Claude Code's \`~/.claude/skills\` (so the agent-hub skill is there). \`muse skills list\` shows it.
- Hub tools: \`muse mcp list --user\`. \`muse mcp add\` refuses a name that already exists, so hub removes and re-adds an entry only when hub wrote it, and leaves customized entries in place.

## Gotchas
- Reviews by Muse from Claude Code: optional community plugin (rtravellin/muse-code-plugin-cc, not by Meta), off by default: \`hub tools on muse-plugin\`, then \`/muse:review\`.
- On Windows, a PowerShell window opened before Muse was installed can't find \`muse\`: open a new window.
${COMMON_TAIL('muse', 'muse mcp add agent-hub --user -- node <hub>/bin/hub.js mcp --agent muse')}`,
  },
];

export const PROFILE_TAGS = ['ai-agent', 'agent-hub'];
export const PROFILE_EVIDENCE = EVIDENCE;

/** A profile's text, with the user's plan and account for that tool when known. */
export function profileBody(profile, acct = null) {
  const base = profile.docs ? `**Docs:** <${profile.docs}>\n\n${profile.body}` : profile.body;
  if (!acct || (!acct.plan && !acct.account)) return base;
  return `${base}

## Plan and account
${acct.plan ? `- Plan: **${acct.plan}**. Usage limits depend on it; near the limit, hand off (\`hub handoff\`) and mark it out (\`hub out ${profile.agent} --until ...\`) so another AI takes over.\n` : ''}${acct.account ? `- Signed in as: ${acct.account}\n` : ''}`.trimEnd();
}
