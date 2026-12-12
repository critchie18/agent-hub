import os from 'node:os';
import readline from 'node:readline';
import { explain } from './explain.js';
import { TASK_KINDS } from './store.js';
import { readConfig } from './config.js';
import { jobSettings, jobSnapshot, listProcesses } from './jobs.js';
import { strictestGitHubMode } from './github-mode.js';
import { hubVersion } from './version.js';

/**
 * hub as an MCP server (stdio, newline-delimited JSON-RPC 2.0), so every AI tool can use the
 * hub through real tools instead of shell commands. Each tool call runs the same code as the
 * matching hub command, so the two always behave alike.
 *
 * Started by each AI tool as:  hub mcp --agent <its name>   (registered by hub setup-agents)
 */

export const SERVER_NAME = 'agent-hub';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const oneOf = (values, description) => ({ type: 'string', enum: values, description });

const PHASES = ['triage', 'planning', 'spec', 'design', 'dev', 'test', 'review', 'runbook', 'deploy', 'done', 'cancelled'];
const NOTE_TYPES = ['note', 'decision', 'fact', 'howto', 'gotcha', 'runbook', 'reference', 'finding', 'question'];

// Every tool also takes these: which project (default: from the folder) and the folder itself.
const COMMON = {
  project: str('Project name. Leave it out to use the project of the folder you are working in.'),
  folder: str('Full path of the folder you are working in (used to work out the project). Recommended.'),
};

/** Builds hub's argv: options first, then "--" so nothing typed by an AI is read as an option. */
function argv(words, flags = {}) {
  const out = [];
  for (const [k, v] of Object.entries(flags)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    if (Array.isArray(v)) {
      if (v.length) out.push(`--${k}`, v.join(','));
    } else if (v === true) out.push(`--${k}`);
    else out.push(`--${k}`, String(v));
  }
  return [...out, '--', ...words.filter((w) => w !== undefined && w !== null && w !== '').map(String)];
}

/** The tools: name, what it does (for the AI), its inputs, and the hub command it runs. */
export const TOOLS = [
  {
    name: 'hub_start',
    description: 'Run this first when you start work in a project (or the user says "continue"). Shows the last handoff, the project memory (decisions, gotchas, open findings and questions) and gives you a task with its phase and your role.',
    props: {},
    cmd: () => argv(['start']),
  },
  { name: 'hub_status', description: 'Everything about this project right now: agents, claimed and open tasks, last handoff.', props: {}, cmd: () => argv(['status']) },
  {
    name: 'hub_task_new',
    description: 'Add a task. It gets an ID like AH-0042.',
    props: {
      title: str('Short title'),
      details: str('What needs doing, in a few lines'),
      priority: { type: 'integer', enum: [0, 1, 2, 3], description: '0 critical, 1 high, 2 normal, 3 low' },
      phase: oneOf(PHASES, 'Starting phase (default from phases.bySize if configured, else planning)'),
      kind: oneOf(TASK_KINDS, 'Mark triage or research work (notes, not code)'),
      size: str('Task size for phases.bySize, e.g. small or large'),
      labels: list('Labels, e.g. ["size:small", "cloud-build"]'),
      cloud_build: bool('Mark as a track-only cloud-build task when route.cloudBuild is enabled'),
      builder: str('Builder agent name (records builder vendor on the task)'),
      follow_up_of: str('Parent task ID if this is a follow-up task'),
      workflow: str('Workflow to follow, e.g. fast-track (hub_workflow_list shows them; default from the workflows.default setting)'),
      skip: list('Steps to leave out, e.g. ["plan"]. Say why in skip_why; review of code can never be skipped'),
      skip_why: str('Why the skipped steps are not needed (the next reviewer checks it)'),
      goes_live: bool('Whether the change goes live (runs runbook and deploy steps). Default from workflows.goesLiveByDefault'),
    },
    required: ['title'],
    cmd: (a) => argv(['add', a.title], {
      details: a.details,
      priority: a.priority,
      phase: a.phase,
      kind: a.kind,
      size: a.size,
      labels: a.labels,
      'cloud-build': a.cloud_build,
      builder: a.builder,
      'follow-up-of': a.follow_up_of,
      workflow: a.workflow,
      skip: a.skip,
      'skip-why': a.skip_why,
      'goes-live': a.goes_live === true,
      'no-goes-live': a.goes_live === false,
    }),
  },
  {
    name: 'hub_task_workflow',
    description: "Show a task's workflow and steps, or move it to another workflow. Move a task up to a bigger workflow when it turns out bigger than it looked (it goes back to the first step it missed). Only the person can move a task to a lighter workflow.",
    props: { id: str('Task ID'), workflow: str('Workflow to move it to (leave out to just show it)'), note: str('Why') },
    required: ['id'],
    cmd: (a) => argv(['task', 'workflow', a.id, a.workflow], { note: a.note }),
  },
  {
    name: 'hub_task_ci',
    description: "Read the automatic tests (CI) on a task's pull request from GitHub and record them. In the test step, check them before moving the task on: it leaves test only once they pass (workflows.requireCi).",
    props: { id: str('Task ID') },
    required: ['id'],
    cmd: (a) => argv(['task', 'ci', a.id]),
  },
  {
    name: 'hub_task_skip',
    description: 'Leave one step still ahead out of a task (e.g. spec for a one-line fix). Say why: the next reviewer checks it. Review of code can never be skipped.',
    props: { id: str('Task ID'), step: str('The step: triage, plan, spec, design, test, runbook or deploy'), note: str('Why it is not needed') },
    required: ['id', 'step', 'note'],
    cmd: (a) => argv(['task', 'skip', a.id, a.step], { note: a.note }),
  },
  {
    name: 'hub_workflow_list',
    description: 'The workflow table: each workflow and its steps, the default one, and the topics that always use the full workflow.',
    props: {},
    cmd: () => argv(['workflow', 'list']),
  },
  {
    name: 'hub_workflow_steps',
    description: 'What each step (triage, plan, spec, design, code, test, review, runbook, deploy) does, what it produces, and its done check, which the AI doing it and its reviewer work to.',
    props: {},
    cmd: () => argv(['workflow', 'steps']),
  },
  {
    name: 'hub_workflow_set',
    description: 'Add or change a workflow when the user asks. Steps in order from: triage, plan, spec, design, code, test, review, runbook?, deploy? (? = only when the change goes live). A workflow with code must have review; test needs code. Changes only affect new tasks.',
    props: { name: str('Workflow name, e.g. hotfix'), steps: list('Steps, e.g. ["code", "review"]'), description: str('When to use it'), asked_by: str('Who asked for the change') },
    required: ['name', 'steps'],
    cmd: (a) => argv(['workflow', 'set', a.name, ...(a.steps || [])], { description: a.description, 'asked-by': a.asked_by }),
  },
  {
    name: 'hub_workflow_remove',
    description: 'Remove a workflow when the user asks (not the default one).',
    props: { name: str('Workflow name'), asked_by: str('Who asked for the change') },
    required: ['name'],
    cmd: (a) => argv(['workflow', 'remove', a.name], { 'asked-by': a.asked_by }),
  },
  { name: 'hub_roles', description: 'Each AI\'s primary roles (the steps it is first choice for), the kinds of job it may take, and what happens when the first choice is busy.', props: {}, cmd: () => argv(['role', 'list']) },
  {
    name: 'hub_role_set',
    description: 'Set one AI\'s primary roles when the user asks: the steps it is first choice for, from triage, research, plan, spec, design, code, test, review, runbook, deploy ([] for none). Roles are preferences, not locks.',
    props: { ai: str('The AI: claude, codex, antigravity, grok or muse'), steps: list('Steps, e.g. ["plan", "spec"]'), asked_by: str('Who asked for the change') },
    required: ['ai', 'steps'],
    cmd: (a) => argv(['role', 'set', a.ai, (a.steps || []).length ? a.steps.join(',') : 'none'], { 'asked-by': a.asked_by }),
  },
  {
    name: 'hub_report_workflows',
    description: 'How each workflow did in a month (last month by default; months are UTC), from task history: tasks finished and cancelled, work sent back, moves back and up, steps skipped, time taken, and each AI\'s turns. Uses no AI. Pass project to count only one project.',
    props: { month: str('The month, YYYY-MM (leave out for last month)') },
    cmd: (a) => argv(['report', 'workflows'], { month: a.month }),
  },
  { name: 'hub_models', description: 'The model and effort each AI uses for hub jobs (per step where set), and what happens when the first-choice AI is out of usage.', props: {}, cmd: () => argv(['model', 'list']) },
  {
    name: 'hub_model_set',
    description: 'Choose an AI\'s model and/or effort for hub jobs when the user asks, for every job or for one step (triage, research, plan, spec, design, code, test, review, runbook, deploy). Only that AI\'s own company\'s models that its plan includes; "default" goes back to the default. when_out: Antigravity\'s model for while its Gemini allowance is used up, one of its plan\'s Claude models (its work is then reviewed as Anthropic\'s).',
    props: { ai: str('The AI: claude, codex, antigravity, grok or muse'), model: str('Model, e.g. opus, gpt-6.2-sol, gemini-4-neon-high, grok-4.7, muse-spark-1.3, or default'), effort: str('Effort, e.g. low, medium, high, or default'), step: str('Only for this step (leave out for every job)'), when_out: bool('Antigravity only: set the model for while its Gemini allowance is used up (e.g. claude-opus-5-5-high)'), asked_by: str('Who asked for the change') },
    required: ['ai'],
    cmd: (a) => argv(['model', 'set', a.ai, ...(a.model ? [a.model] : [])], { effort: a.effort, step: a.step, 'when-out': a.when_out === true, 'asked-by': a.asked_by }),
  },
  {
    name: 'hub_settings_help',
    description: 'What every hub setting does: allowed values, default, current value, where it is kept, who may change it, and an example. Give key for one setting in full.',
    props: { key: str('One setting, e.g. workflows.default (leave out for all)') },
    cmd: (a) => argv(['config', 'help', a.key]),
  },
  { name: 'hub_settings_list', description: 'Every hub setting and its current value.', props: {}, cmd: () => argv(['config', 'list']) },
  {
    name: 'hub_settings_get',
    description: 'One hub setting: its value, and for shared settings who changed it last.',
    props: { key: str('Setting key, e.g. workflows.default') },
    required: ['key'],
    cmd: (a) => argv(['config', 'get', a.key]),
  },
  {
    name: 'hub_settings_set',
    description: 'Change a hub setting when the user asks (hub_settings_help says what each does). Shared settings reach every computer. Loosening a protection is refused here: it waits for the person to confirm in a terminal, so record a question for them instead.',
    props: { key: str('Setting key'), value: str('New value; JSON for lists and objects'), asked_by: str('Who asked for the change'), note: str('Why') },
    required: ['key', 'value'],
    cmd: (a) => argv(['config', 'set', a.key, a.value], { 'asked-by': a.asked_by, note: a.note }),
  },
  {
    name: 'hub_settings_unset',
    description: 'Put a hub setting back to its default when the user asks. Refused when that loosens a protection (the person confirms those).',
    props: { key: str('Setting key'), asked_by: str('Who asked for the change'), note: str('Why') },
    required: ['key'],
    cmd: (a) => argv(['config', 'unset', a.key], { 'asked-by': a.asked_by, note: a.note }),
  },
  {
    name: 'hub_ask',
    description: 'Send a job to another AI when the user asks (e.g. "ask muse to create a web page"). It becomes a task for that AI. Unless you pass run: false, the hub also tries to start it right away in the background (folder is optional): it starts only if that AI is installed here, this computer knows the project\'s folder, and capacity, usage and review rules allow it. The result says whether it started, queued or is task-only. Otherwise the AI gets the job the next time it starts.',
    props: {
      agent: oneOf(['claude', 'codex', 'antigravity', 'grok', 'muse', 'grok-bot', 'chatgpt'], 'Which AI should do it (grok = Grok Build on this computer, grok-bot = the Grok Bot app)'),
      job: str('What to do, in a sentence'), details: str('More detail: what done looks like, files, constraints'),
      priority: { type: 'integer', enum: [0, 1, 2, 3], description: '0 critical, 1 high, 2 normal, 3 low' }, run: bool('Start it now if possible (default true)'),
      kind: oneOf(TASK_KINDS, 'Mark triage or research work (notes, not code)'),
    },
    required: ['agent', 'job'],
    cmd: (a) => argv(['ask', a.agent, a.job], { details: a.details, priority: a.priority, kind: a.kind, 'no-run': a.run === false }),
  },
  { name: 'hub_task_board', description: 'Tasks by phase.', props: { all: bool('All projects') }, cmd: (a) => argv(['task', 'board'], { all: a.all }) },
  { name: 'hub_tasks', description: 'The to-do list (or finished tasks with done: true).', props: { done: bool('Finished tasks instead'), all: bool('All projects') }, cmd: (a) => argv(['tasks'], { done: a.done, all: a.all }) },
  { name: 'hub_task_show', description: 'A task in full: details, links, reviews and history.', props: { id: str('Task ID, e.g. AH-0042') }, required: ['id'], cmd: (a) => argv(['task', 'show', a.id]) },
  {
    name: 'hub_claim',
    description: 'Claim a task to work on (the next one if no id is given). hub_start already does this.',
    props: { id: str('Task ID (optional)'), role: str('Your role, if not the usual one for the phase'), force: bool('Take it even though another AI has it claimed (only if it has stopped)') },
    cmd: (a) => argv(['claim', a.id], { role: a.role, force: a.force }),
  },
  {
    name: 'hub_task_priority',
    description: 'Change an open task’s priority and update the priority label on its linked GitHub issue.',
    props: { id: str('Task ID'), priority: { type: 'integer', enum: [0, 1, 2, 3], description: '0 critical, 1 high, 2 normal, 3 low' }, note: str('Why the priority changed'), role: str('Your role') },
    required: ['id', 'priority'],
    cmd: (a) => argv(['task', 'priority', a.id, a.priority], { note: a.note, role: a.role }),
  },
  {
    name: 'hub_task_phase',
    description: "Move a task to another phase when your phase's work is finished (it can skip phases or go back). Unless the user turned the project's review gates off, it waits for a review by another AI first.",
    props: { id: str('Task ID'), phase: oneOf(PHASES, 'The phase to move it to'), note: str('What you did'), role: str('Your role, if not the usual one'), keep: bool('Keep it claimed by you for the next phase') },
    required: ['id', 'phase'],
    cmd: (a) => String(a.phase).trim().toLowerCase() === 'done'
      ? argv(['done', a.id], { summary: a.note })
      : argv(['task', 'phase', a.id, a.phase], { note: a.note, role: a.role, keep: a.keep }),
  },
  {
    name: 'hub_task_review',
    description: "Give your verdict on another AI's work for a task (you can't review your own). pass: accepted. changes: accepted once these changes are made (back to its author). fail: back to its author to redo, then another review.",
    props: { id: str('Task ID'), verdict: oneOf(['pass', 'changes', 'fail'], 'Your verdict'), note: str('What must change (needed for changes and fail)'), then: oneOf(PHASES, 'On pass, the phase to move it to') },
    required: ['id', 'verdict'],
    cmd: (a) => argv(['task', 'review', a.id, a.verdict], { note: a.note, then: a.then }),
  },
  { name: 'hub_task_note', description: "Add a line to a task's history (what you found or did).", props: { id: str('Task ID'), note: str('What happened'), role: str('Your role') }, required: ['id', 'note'], cmd: (a) => argv(['task', 'note', a.id], { note: a.note, role: a.role }) },
  { name: 'hub_task_link', description: 'Attach a link to a task: spec, pr, runbook, deploy, or any name.', props: { id: str('Task ID'), kind: str('Link name, e.g. pr'), url: str('URL or path'), builder: str('Builder agent name when linking a PR') }, required: ['id', 'kind', 'url'], cmd: (a) => argv(['task', 'link', a.id, a.kind, a.url], { builder: a.builder }) },
  { name: 'hub_done', description: 'Mark a task finished.', props: { id: str('Task ID'), summary: str('What was done') }, required: ['id', 'summary'], cmd: (a) => argv(['done', a.id], { summary: a.summary }) },
  { name: 'hub_release', description: 'Put a task you claimed back in the queue.', props: { id: str('Task ID') }, required: ['id'], cmd: (a) => argv(['release', a.id]) },
  { name: 'hub_deployed', description: "Record that a task's work went live (in the deploy phase, after checking it works). The user is told about it.", props: { id: str('Task ID'), what: str('What went live, e.g. "online hub revision 00009"') }, required: ['id', 'what'], cmd: (a) => argv(['deployed', a.id, a.what]) },
  { name: 'hub_run', description: 'Start the next AI jobs now (reviews, rework, next phases) and see why other tasks are waiting. With id: start only that task, even with the loop off (only if the person set run.agentsMayStartOne).', props: { id: str('Task ID (optional)') }, required: [], cmd: (a) => argv(a.id ? ['run', a.id] : ['run']) },
  {
    name: 'hub_handoff',
    description: 'Record where you left off, so another AI can continue. Do this before you stop mid-task or when you are near a usage limit (commit and push first).',
    props: { summary: str('What you did'), next: str('The exact next step'), task: str('Task ID (default: your claimed tasks)'), files: list('Files that matter') },
    required: ['summary'],
    cmd: (a) => argv(['handoff'], { summary: a.summary, next: a.next, task: a.task, files: a.files }),
  },
  {
    name: 'hub_note',
    description: 'Save something every AI should know in the shared knowledge base. Search first (hub_search) and edit an existing entry rather than adding a duplicate.',
    props: {
      title: str('Short title'), body: str('The details: what and why'), type: oneOf(NOTE_TYPES, 'Kind of entry (default note)'), tags: list('Tags'),
      source: str('Where it came from (URL)'), tasks: list('Related task IDs'), global: bool('Applies to every project'),
      confidence: oneOf(['confirmed', 'proposed', 'unknown'], "How sure: confirmed only if you checked it"), evidence: str('What showed it'), method: str('How: tested, read-code, docs, observed'),
      severity: oneOf(['high', 'medium', 'low'], 'For a finding'), replaces: str('For a decision: the note ID of the decision it amends'),
    },
    required: ['title'],
    cmd: (a) => argv(['note', a.title], { body: a.body, type: a.type, tags: a.tags, source: a.source, task: a.tasks, global: a.global, confidence: a.confidence, evidence: a.evidence, method: a.method, severity: a.severity, replaces: a.replaces }),
  },
  {
    name: 'hub_note_edit',
    description: 'Correct or update a knowledge-base entry (the old version is kept): wording, status (e.g. a finding fixed, a decision reversed), confidence, or more evidence.',
    props: { id: str('Note ID, e.g. n-abc12'), title: str('New title'), body: str('New body'), type: oneOf(NOTE_TYPES, 'New type'), tags: list('New tags'), status: str('decision: active, amended, reversed, expired; finding: open, fixed, wontfix'), confidence: oneOf(['confirmed', 'proposed', 'unknown'], 'How sure'), evidence: str('More evidence'), method: str('How it was found'), severity: oneOf(['high', 'medium', 'low'], 'For a finding') },
    required: ['id'],
    cmd: (a) => argv(['note', 'edit', a.id], { title: a.title, body: a.body, type: a.type, tags: a.tags, status: a.status, confidence: a.confidence, evidence: a.evidence, method: a.method, severity: a.severity }),
  },
  { name: 'hub_note_answer', description: 'Answer an open question in the knowledge base.', props: { id: str('Note ID of the question'), answer: str('The answer'), settled_by: str('Note ID of the decision or fact that settles it') }, required: ['id', 'answer'], cmd: (a) => argv(['note', 'answer', a.id], { note: a.answer, 'settled-by': a.settled_by }) },
  { name: 'hub_search', description: 'Search the shared knowledge base (every project). Do this before researching or deciding something.', props: { query: str('A few words') }, required: ['query'], cmd: (a) => argv(['search', a.query]) },
  { name: 'hub_memory', description: "The project's decisions in force, gotchas, open findings and open questions.", props: {}, cmd: () => argv(['memory']) },
  { name: 'hub_kb', description: "This project's knowledge-base entries (and global ones).", props: { type: oneOf(NOTE_TYPES, 'Only this type'), status: str('Only this status, e.g. open'), all: bool('All projects') }, cmd: (a) => argv(['kb'], { type: a.type, status: a.status, all: a.all }) },
  { name: 'hub_show', description: 'A knowledge-base entry (n-...) or task (AH-0042) in full.', props: { id: str('Note or task ID') }, required: ['id'], cmd: (a) => argv(['show', a.id]) },
  { name: 'hub_last', description: 'Recent handoffs in this project.', props: {}, cmd: () => argv(['last']) },
  { name: 'hub_agents', description: 'Which AIs are available and which are out of usage.', props: {}, cmd: () => argv(['agents']) },
  { name: 'hub_usage', description: "How much of each AI's usage limit is used (5-hour, weekly...) and when it resets, plus who is out in the hub. Read from each AI's own usage command on this computer; spends no usage.", props: { agents: list('Only these AIs, e.g. ["codex"] (default: all)') }, cmd: (a) => argv(['usage', ...(a.agents || [])]) },
  { name: 'hub_out', description: 'Mark yourself out of usage (near your limit), optionally until a time.', props: { until: str('e.g. 3pm, 2h, "tomorrow 9am"'), note: str('Why') }, cmd: (a, agent) => argv(['out', agent], { until: a.until, note: a.note }) },
  { name: 'hub_back', description: 'Mark yourself available again.', props: {}, cmd: (a, agent) => argv(['back', agent]) },
  { name: 'hub_github_sync', description: "Bring the project's tasks and its GitHub issues up to date (if the project is linked to GitHub).", props: {}, cmd: () => argv(['github', 'sync']) },
];

export function toolList() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: { type: 'object', properties: { ...t.props, ...COMMON }, required: t.required || [], additionalProperties: false },
  }));
}

/** Runs one tool call through hub's own command code. Returns MCP tool-call content. */
const NO_FOLDER_OK = new Set(['hub_search', 'hub_agents', 'hub_show', 'hub_out', 'hub_back', 'hub_task_show', 'hub_note_edit', 'hub_note_answer', 'hub_usage',
  'hub_task_workflow', 'hub_task_skip', 'hub_task_ci', 'hub_workflow_list', 'hub_workflow_steps', 'hub_workflow_set', 'hub_workflow_remove', 'hub_roles', 'hub_role_set', 'hub_models', 'hub_model_set', 'hub_report_workflows', 'hub_settings_help', 'hub_settings_list', 'hub_settings_get', 'hub_settings_set', 'hub_settings_unset']);

export async function callTool({ name, args = {}, run, ctx, agent, desktop = false }) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: [{ type: 'text', text: `There's no hub tool called ${name}.` }], isError: true };
  // A desktop chat app isn't working in a project folder, so the folder can't say which project.
  if (desktop && !args.project && !args.folder && !NO_FOLDER_OK.has(name)) {
    return { content: [{ type: 'text', text: "Say which project: pass project (its name, e.g. the repository's folder name). Ask the user if you aren't sure; hub_status with project shows what's in it." }], isError: true };
  }
  for (const r of tool.required || []) {
    if (args[r] === undefined || args[r] === null || args[r] === '') return { content: [{ type: 'text', text: `Missing ${r}.` }], isError: true };
  }
  const out = [];
  const flags = [];
  if (agent) flags.push('--agent', agent);
  if (args.project) flags.push('--project', String(args.project));
  try {
    const data = await run([...flags, ...tool.cmd(args, agent)], { ...ctx, cwd: args.folder || ctx.cwd, print: (s) => out.push(s), viaMcp: true });
    const ask = name === 'hub_ask' && data?.launch;
    const text = out.join('\n') || 'Done.';
    return {
      content: [{ type: 'text', text: ask ? `${text}\nLaunch: ${data.launch.status} (${data.launch.reason}).` : text }],
      ...(ask && { structuredContent: data }),
    };
  } catch (e) {
    return { content: [{ type: 'text', text: [out.join('\n'), explain(e)].filter(Boolean).join('\n') }], isError: true };
  }
}

/**
 * Serves MCP over stdin/stdout until stdin closes. Nothing but protocol messages may reach
 * stdout, so anything else printed goes to stderr.
 */
/** Tools that only read (MCP clients such as ChatGPT treat these differently from tools that change things). */
/** Tools that only read. Also the only extra tools a review job may be given (reviewTools in config.json). */
export const READ_ONLY = new Set(['hub_status', 'hub_task_board', 'hub_tasks', 'hub_task_show', 'hub_search', 'hub_memory', 'hub_kb', 'hub_show', 'hub_last', 'hub_agents', 'hub_usage',
  'hub_workflow_list', 'hub_workflow_steps', 'hub_report_workflows', 'hub_settings_help', 'hub_settings_list', 'hub_settings_get']);
/** Tools the online hub doesn't offer (they need this computer's own GitHub sign-in). */
const LOCAL_ONLY = new Set(['hub_github_sync', 'hub_run', 'hub_usage']); // the online hub has no AI tools to start or ask

/**
 * Answers one JSON-RPC message. Returns the response object, or null for a notification.
 * Shared by the local (stdio) server and the online (HTTP) one.
 */
export async function handleRpc(msg, { run, ctx, agent, desktop = false, online = false }) {
  const { id, method, params = {} } = msg || {};
  const result = (r) => (id === undefined ? null : { jsonrpc: '2.0', id, result: r });
  const error = (code, message) => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize': {
        const want = params.protocolVersion;
        return result({
          protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: 'Agent Hub', version: hubVersion().version || '0' },
          instructions:
            `Agent Hub: shared tasks, handoffs and knowledge for several AI tools${agent ? `; you are the agent "${agent}"` : ''}. ` +
            'Call hub_start when you begin work in a project, hub_search before researching or deciding, hub_note to record what others must know, ' +
            'and hub_handoff (after committing and pushing) before you stop mid-task. ' +
            (desktop ? 'This is a chat app, not a project folder: pass project (the project name) on every call; ask the user which project if unsure.' : 'Pass folder (the full path you are working in) on every call.'),
        });
      }
      case 'ping':
        return result({});
      case 'tools/list':
        return result({
          tools: toolList()
            .filter((t) => !(online && LOCAL_ONLY.has(t.name)))
            .map((t) => ({ ...t, annotations: { readOnlyHint: READ_ONLY.has(t.name), destructiveHint: false, openWorldHint: false } })),
        });
      case 'tools/call':
        if (online && LOCAL_ONLY.has(params.name)) return result({ content: [{ type: 'text', text: `${params.name} only works on a computer, not in the online hub.` }], isError: true });
        return result(await callTool({ name: params.name, args: params.arguments || {}, run, ctx, agent, desktop }));
      case 'resources/list':
        return result({ resources: [] });
      case 'prompts/list':
        return result({ prompts: [] });
      default:
        if (typeof method === 'string' && method.startsWith('notifications/')) return null;
        return error(-32601, `Method not found: ${method}`);
    }
  } catch (e) {
    return error(-32603, e.message);
  }
}

/** Resolve the launching job before falling back to project-scoped candidates. */
export function resolveJobGitHubMode(jobs, { agent, project, runId, ppid, processes = listProcesses }) {
  const matches = jobs.filter((job) => job.agent === agent);
  const direct = runId && matches.find((job) => job.runId === runId && job.hasKnownMode);
  if (direct) return { confirmed: true, mode: direct.githubMode };
  if (ppid && matches.some((job) => job.runner || job.supervisor)) {
    try {
      const byPid = new Map(processes().map((proc) => [proc.pid, proc]));
      const seen = new Set();
      let parent = byPid.get(ppid);
      while (parent && !seen.has(parent.pid)) {
        seen.add(parent.pid);
        const ancestors = matches.filter((job) => job.hasKnownMode && [job.runner, job.supervisor]
          .some((identity) => identity?.pid === parent.pid && identity.procStart && identity.procStart === parent.start));
        if (ancestors.length === 1) return { confirmed: true, mode: ancestors[0].githubMode };
        if (ancestors.length > 1) return { confirmed: false, mode: strictestGitHubMode(...ancestors.map((job) => job.githubMode)) };
        parent = byPid.get(parent.ppid);
      }
    } catch {
      // The local register may still identify this MCP session without a process listing.
    }
  }
  const candidates = matches.filter((job) => !job.project || job.project === project);
  return {
    confirmed: candidates.length === 1 && candidates[0].hasKnownMode && candidates[0].project === project,
    mode: strictestGitHubMode(...candidates.map((job) => job.githubMode)),
  };
}

/** Serves newline-delimited MCP over stdio until the input closes. */
export function serveMcp({ run, ctx, agent, desktop = false, input = process.stdin, output = process.stdout }) {
  console.log = (...a) => console.error(...a);
  if (agent && !desktop) {
    const computer = os.hostname();
    const runId = process.env.HUB_RUN_ID;
    let mode = strictestGitHubMode(process.env.HUB_GITHUB);
    let confirmed = false;
    const jobGitHubMode = async (project) => {
      if (confirmed) return mode;
      const hub = ctx.getHub();
      const config = readConfig();
      const tasks = await hub.openTasks();
      if (confirmed) return mode;
      const settings = jobSettings(config);
      const scan = jobSnapshot({
        settings, tasks, computer, folders: config?.projectFolders,
        scan: ctx.jobs?.scan(settings), fakeAlive: ctx.runnerOptions?.alive,
        liveLease: (lease) => hub.liveRun(lease),
      });
      const resolved = resolveJobGitHubMode(scan.jobs, { agent, project, runId, ppid: process.ppid });
      mode = strictestGitHubMode(mode, resolved.mode);
      confirmed = resolved.confirmed;
      return mode;
    };
    ctx = { ...ctx, jobGitHubMode };
  }
  const send = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  const pending = new Set();
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  return new Promise((resolve) => {
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const p = handleRpc(msg, { run, ctx, agent, desktop }).then((r) => r && send(r));
      pending.add(p);
      p.finally(() => pending.delete(p));
    });
    rl.on('close', async () => {
      await Promise.allSettled([...pending]);
      resolve();
    });
  });
}
