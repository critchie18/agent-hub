import fs from 'node:fs';
import path from 'node:path';

export const KNOWN_AGENTS = ['claude', 'antigravity', 'codex', 'grok', 'muse'];
export const PROCESS_RULE = `Goal: get as much work done as possible without waiting on the user, while every AI stays within its own monthly subscription.

Agent Hub already defines the process: use its tasks and phases, have a different AI review the work, open a pull request, run CI, and follow the deploy process. Follow it and never invent a parallel process. Fix process problems through a hub task, a review, and a pull request. The user's role is to merge pull requests, approve deploys and answer business questions. The AIs make the other decisions, and the reviewer checks them.

- All code is written by AI, and a different AI (from another vendor) must review every phase's work before it moves on. Never review or approve your own work.
- Only the user merges pull requests. Never merge or approve a pull request on GitHub (you post as the user there), never turn on auto-merge, never push directly to the default branch, and never change branch protection or rulesets. Record reviews with hub task review.
- Every deploy waits for the user's OK (hub task approve <id> deploy). Never deploy without it.
- Each AI's subscription is a small flat-rate allowance that costs the user real money. Spend it only on work that earns it: no duplicate or speculative runs, one review per change plus a re-review after fixes, and spread work across the AIs by how much usage each has left.
- Use only native vendor CLIs, with each user's own subscription sign-in in their own environment. Each computer signs in separately. Do not use API billing, API keys for subscription tools, SDKs, proxies or relays, copied or shared sign-ins or auth files, or subscription authentication in CI or the cloud. Do not turn on pay-as-you-go, overage or on-demand usage in any tool: when a tool is out of usage, hand off.`;

const START = '<!-- agent-hub:start -->';
const END = '<!-- agent-hub:end -->';

/** The rules every agent follows. `agent` = its hub name, or null for the generic version. */
export function protocolText(agent = null) {
  const name = agent || '<your-name>';
  const who = agent
    ? `Your agent name is \`${agent}\`. Put \`--agent ${agent}\` on every hub command.`
    : 'Your agent name is the tool you are: `claude` (Claude Code), `antigravity` (Google Antigravity CLI), ' +
      '`codex` (OpenAI Codex CLI), `grok` (Grok Build, or Grok in Cursor) or `muse` (Meta Muse Code). Any other tool: its own short lowercase name. ' +
      'Put `--agent <your-name>` on every hub command.';
  return `## Shared hub (Agent Hub)

Several AI tools take turns on this work, because each one has usage limits. They share one database through the \`hub\` command, so any of them can pick up where another stopped. ${who}

${PROCESS_RULE}

### When you start
1. If this folder is a git repository, pull the latest changes first.
2. Run \`hub start --agent ${name}\`. It shows the last handoff, the project's memory (key decisions and gotchas: follow them), and gives you a task with its **phase** and your **role** for it.
3. Read the last handoff before changing anything. If \`hub start\` says another agent claimed a task here in the last few hours, ask the user before touching the same files.

### Tasks have phases, and you have a role
- Phases: triage -> planning -> spec -> design -> dev -> test -> review -> runbook -> deploy -> done (or cancelled). Each task follows a workflow, its own list of these steps (\`hub workflow list\`; \`hub task show <id>\` shows the task's): move it to its next step. To leave a step out, say why: \`hub task skip <id> <step> --note "..."\`. What each step does and its done check: \`hub workflow steps\`. A task leaves test, or moves past review, only once the automatic tests (CI) on its pull request pass (\`hub task ci <id>\`). If a task turns out bigger than its workflow, move it up: \`hub task workflow <id> full\`. Going back is always allowed (for example, review sends it back to dev).
- Your role follows the phase: triager, planner, spec-writer, designer, developer, tester, reviewer, runbook-writer, deployer. Do that job only (a reviewer reviews and reports; it doesn't rewrite the code). Take only the kinds of work the hub's setting allows your AI (\`agents.${name}.kinds\`: triage, research, work, rework, review; \`hub start\` shows yours when it's limited). Given anything else, hand it off (\`hub handoff --agent ${name}\`) and say why. Only the user changes the setting.
- Reviews: every phase's work (triage, planning, spec, design, dev, runbook, deploy; test is checked by CI and the code review) is checked by a *different* AI before the task moves on: \`hub task review <id> pass|changes|fail --agent ${name} --note "..."\` (changes = pass once these changes are made; fail = redo and review again). Review gates are on unless the user turned them off: moving a task on puts it in the queue for a reviewer, and it moves on by itself once the review passes. Never use \`--force\` to skip a review; only the user can. If \`hub start\` gives you a review, check the work and give a verdict; don't redo it. If it gives you back your own work with review notes, make those changes first.
- Automated loop (opt-in per project with \`hub loop on\`; off by default): when on, after each change the hub starts the next AI on the next step (a review, rework, the next phase), at most two at a time. \`hub run\` starts it now and says why tasks are waiting; \`hub pause\`/\`hub resume\` stop or restart it on this computer.
- Business questions are for the user: product scope and priorities, money and plans, accounts, anything other people see or use (deploys wait for the user's OK via \`hub task approve <id> deploy\`), legal and privacy. Record each with \`hub note "the question" --type question --task <id>\` and carry on with what you can; never wait for an answer. Everything else you decide, and the reviewer checks it. After a deploy you checked is working: \`hub deployed <id> "what went live"\`.
- New work: \`hub task new "title" --details "..." --phase planning\` gives it an ID like AH-0042.
- Log what matters as you go: \`hub task note <id> "what you found or decided" --agent ${name}\`.
- Attach what you produce: \`hub task link <id> spec docs/specs/AH-0042.md\`, \`hub task link <id> pr <url>\`, \`... runbook ...\`.
- When your phase is finished, move it on: \`hub task phase <id> <next phase> --agent ${name} --note "what you did"\`. A different AI must review it; never review your own work.

### Knowledge base (shared memory for every AI)
- Before researching or deciding something, search: \`hub search "words"\` and check \`hub memory\`.
- Record what others must know, with a type: \`hub note "title" --type decision --body "what and why" --task <id>\` (types: decision, fact, howto, gotcha, runbook, reference, finding, question, note). Use \`--global\` for knowledge that applies to every project.
- Say how sure you are: \`--confidence confirmed|proposed|unknown\`, and what showed it: \`--evidence "ran the test, it fails" --method tested\`. Don't mark something confirmed you haven't checked.
- A decision that changes an earlier one: \`--replaces <note-id>\` (the old one is kept as amended). A problem you found but aren't fixing now: \`--type finding --severity high|medium|low\`; mark it fixed later with \`hub note edit <id> --status fixed\`. Something only the user can settle: \`--type question\`; answer it with \`hub note answer <id> "..."\`.
- Correct an entry instead of duplicating it: \`hub note edit <note-id> --body "..."\` (the old version is kept).

### While you work
- In a git repository, work on a task branch (for example \`git checkout -b ah-0042-short-name\` from \`main\`, or continue the task's existing branch); do not push directly to \`main\`/\`master\`. Commit and push to your branch in small steps with clear messages, so nothing is lost if you're cut off. Start the subject with the task ID (\`AH-0042: ...\`) and end the message with a line \`Agent: ${name}@<computer name>\` (what \`hostname\` prints). Open a pull request (\`gh pr create\`), link it with \`hub task link <id> pr <url>\`, and make sure CI passes. The user merges it; never merge it yourself. Do the git steps yourself; don't ask the user to run git commands.
- If the project is linked to GitHub issues (\`hub github status\`), each task has an issue that hub keeps up to date for you: don't edit or close those issues yourself, use \`hub\`. In a pull request that finishes a task, write "Closes #<issue number>" and the task ID.

### Before you stop (when finished, or as soon as you're near a usage limit: early, not late)
- Commit and push first if this is a git repository.
- Whole task finished: \`hub done <task-id> --agent ${name} --summary "what you did"\`
- Your phase finished: \`hub task phase <task-id> <next phase> --agent ${name} --note "..."\`
- Not finished: \`hub handoff --agent ${name} --summary "what you did" --next "the exact next step"\`. This hands your task back so the next agent continues it first.

### Typing text into hub commands
- Wrap text in double quotes: \`--summary "Fixed the login bug"\`.
- In **PowerShell** (Windows), a \`$\` inside double quotes is replaced, so "$20/month" would be saved as "/month". Use single quotes for text containing \`$\` or backticks: \`--body 'Costs $20/month'\`. To put a single quote inside single quotes in PowerShell, double it: \`'it''s'\`.

### Other commands
\`hub status\` (overview), \`hub task board\`, \`hub task show <id>\` (history), \`hub kb\`, \`hub last\` (recent handoffs), \`hub agents\` (who is out of usage), \`hub usage\` (how much each AI has left), \`hub help\`.`;
}

/** Wraps the protocol in markers so it can be updated later without touching the rest of the file. */
export function protocolBlock(agent) {
  return `${START}\n${protocolText(agent)}\n${END}\n`;
}

/** Adds or refreshes the hub section in one instruction file. Returns 'created' | 'updated' | 'added'. */
export function writeInstructionFile(file, agent, block = protocolBlock(agent)) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, block);
    return 'created';
  }
  const current = fs.readFileSync(file, 'utf8');
  const s = current.indexOf(START);
  const e = current.indexOf(END);
  if (s !== -1 && e > s) {
    const after = current.slice(e + END.length).replace(/^\r?\n/, '');
    const next = current.slice(0, s) + block + after;
    if (next === current) return 'unchanged';
    fs.writeFileSync(file, next);
    return 'updated';
  }
  fs.writeFileSync(file, current.replace(/\s*$/, '') + '\n\n' + block);
  return 'added';
}

/**
 * The instruction files each tool reads in a project folder.
 * CLAUDE.md is Claude Code's. AGENTS.md is the shared convention read by
 * OpenAI Codex CLI, Google Antigravity CLI (which prefers it over the legacy GEMINI.md) and many other agents.
 */
export const INSTRUCTION_FILES = [
  { file: 'AGENTS.md', agent: null },
  { file: 'CLAUDE.md', agent: 'claude' },
];

export function setupProject(dir) {
  return INSTRUCTION_FILES.map(({ file, agent }) => ({
    file,
    result: writeInstructionFile(path.join(dir, file), agent),
  }));
}
