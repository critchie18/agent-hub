import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hubDir, refuseBrokeredConfigWrite } from './config.js';
import { HubError } from './errors.js';
import { RUNNER_ORDER } from './signin-guard.js';
import { DEFAULT_AGENT_KINDS, JOB_KINDS, agentKindsSettings, parseKinds } from './agent-kinds.js';
import { DEFAULT_GUARD, GUARD_HIDDEN_MODES, GUARD_SECRET_MODES } from './guard.js';
import { brokerSocketSetting, personSettings, runAsSetting, shareDirSetting } from './jobs.js';
import {
  DEFAULT_CLOUD_BUILD_LABELS,
  DEFAULT_CLOUD_BUILD_VENDORS,
  DEFAULT_PHASES_BY_SIZE,
  DEFAULT_PILOT,
  DEFAULT_REVIEW,
  DEFAULT_ROUTE,
  WORKFLOW_PHASES,
  phaseSettings,
  pilotSettings,
  reviewSettings,
  routeSettings,
  validatePhasesBySize,
} from './workflow.js';
import {
  DEFAULT_CHECK_PR_BEFORE_START,
  DEFAULT_POST_REVIEW_TO_PR,
  DEFAULT_REVIEW_RETRIES,
  MAX_REVIEW_RETRIES,
  MIN_REVIEW_RETRIES,
  parseReviewRunSetting,
  reviewRunSettings,
} from './review-runs.js';
import {
  BUILTIN_WORKFLOWS,
  DEFAULT_FORCED_TOPICS,
  DEFAULT_REQUIRE_CI,
  DEFAULT_STEP_TEXT,
  DEFAULT_GOES_LIVE,
  DEFAULT_WORKFLOW,
  FORCED_WORKFLOW,
  formatSteps,
  parseWorkflowSetting,
  safeWorkflowSettings,
} from './task-workflows.js';
import { DEFAULT_ROLES, DEFAULT_WHEN_BUSY, ROLE_STEPS, WHEN_BUSY, formatRoles, parseRoleSetting, rolesSettings } from './roles.js';
import { DEFAULT_WHEN_LIMITED, EFFORTS, WHEN_LIMITED, modelsSettings, parseModelSetting } from './models.js';
import { DEFAULT_MONTHLY_REVIEW, MAX_SUGGESTIONS, parseMonthlyReview } from './reports.js';

/**
 * Canonical per-AI concurrency settings (AH-0164, AH-0222) and compatible settings registry hooks
 * for AH-0194 (hub config, docs/settings.md) and AH-0197 (docs/rules.md).
 * AH-0177 reuses `agents.<ai>.maxParallel` and `parallelCapSettings` for shared accounting.
 */

export const PARALLEL_CAP_MIN = 1;
export const PARALLEL_CAP_MAX = 2;
export const DEFAULT_MAX_PARALLEL = 1;
export const PARALLEL_CAPS_LABEL = 'Configured per-AI parallel run caps (agents.<ai>.maxParallel)';

const RUNNER_SET = new Set(RUNNER_ORDER);
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const PARALLEL_SCHEMA = RUNNER_ORDER.map((agent) => Object.freeze({
  key: `agents.${agent}.maxParallel`,
  agent,
  type: 'integer',
  default: DEFAULT_MAX_PARALLEL,
  range: Object.freeze({ min: PARALLEL_CAP_MIN, max: PARALLEL_CAP_MAX, values: Object.freeze([1, 2]) }),
  scope: 'local',
  authorization: 'person-above-default',
  description: `Maximum concurrent Agent Hub runs for ${agent} on this computer (1 or 2; default 1).`,
  docAnchor: 'agents-ai-maxparallel',
}));

// AH-0191: the kinds of job each AI may take. Narrowing is open to anyone; giving an AI a kind of
// job it doesn't have now (or unsetting back to a wider default) is for a person at a terminal.
const KINDS_SCHEMA = RUNNER_ORDER.map((agent) => Object.freeze({
  key: `agents.${agent}.kinds`,
  path: Object.freeze(['agents', agent, 'kinds']),
  agent,
  type: 'kinds',
  default: DEFAULT_AGENT_KINDS[agent],
  range: Object.freeze({ values: JOB_KINDS }),
  scope: 'local',
  authorization: 'person-to-widen',
  description: `The kinds of job the hub gives ${agent} (${JOB_KINDS.join(', ')}; default ${DEFAULT_AGENT_KINDS[agent].join(', ')}).`,
  docAnchor: 'agents-ai-kinds',
}));

// AH-0115: the write-time guard for secrets and hidden text (src/guard.js). Turning a check off
// needs a person in an interactive terminal; tightening it or restoring the default doesn't.
const GUARD_SCHEMA = [
  {
    key: 'guard.secrets', path: ['guard', 'secrets'], type: 'enum', default: DEFAULT_GUARD.secrets,
    range: Object.freeze({ values: Object.freeze([...GUARD_SECRET_MODES]) }),
    description: 'What hub does with text that looks like a credential before storing or posting it: refuse, redact, or off.',
    docAnchor: 'guardsecrets',
  },
  {
    key: 'guard.hiddenText', path: ['guard', 'hiddenText'], type: 'enum', default: DEFAULT_GUARD.hiddenText,
    range: Object.freeze({ values: Object.freeze([...GUARD_HIDDEN_MODES]) }),
    description: 'What hub does with zero-width, bidirectional and other hidden text before storing or posting it: refuse, strip, or off.',
    docAnchor: 'guardhiddentext',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'local', authorization: 'person-to-turn-off' }));

// AH-0252: size-based phases, cloud-build routing, cross-vendor and GitHub PR review gate, and pilot metrics.
const WORKFLOW_SCHEMA = [
  {
    key: 'phases.bySize', path: ['phases', 'bySize'], type: 'object', default: DEFAULT_PHASES_BY_SIZE,
    range: Object.freeze({ phases: WORKFLOW_PHASES }),
    authorization: 'any',
    description: 'Phase lists per task size (e.g. {"small":["dev","review"],"large":["planning","dev","review"]}). Empty by default (uses standard phases).',
    docAnchor: 'phasesbysize',
  },
  {
    key: 'route.cloudBuild', path: ['route', 'cloudBuild'], type: 'boolean', default: DEFAULT_ROUTE.cloudBuild,
    range: Object.freeze({ values: Object.freeze([false, true]) }),
    authorization: 'any',
    description: 'Track-only cloud-build route for tasks marked cloud-build: links PR and records metrics without local dispatch (default false).',
    docAnchor: 'routecloudbuild',
  },
  {
    key: 'route.cloudBuildVendors', path: ['route', 'cloudBuildVendors'], type: 'list', default: DEFAULT_CLOUD_BUILD_VENDORS,
    range: Object.freeze({ nonEmpty: true }),
    authorization: 'any',
    description: 'Allowed cloud-agent builder identifiers for cloud-build tasks (default: claude-cloud, codex-cloud, grok-cloud, antigravity-remote).',
    docAnchor: 'routecloudbuild',
  },
  {
    key: 'route.cloudBuildLabels', path: ['route', 'cloudBuildLabels'], type: 'list', default: DEFAULT_CLOUD_BUILD_LABELS,
    range: Object.freeze({ nonEmpty: false }),
    authorization: 'any',
    description: 'Task or issue labels that select the cloud-build route when route.cloudBuild is enabled (default: ["cloud-build"]).',
    docAnchor: 'routecloudbuild',
  },
  {
    key: 'review.crossVendor', path: ['review', 'crossVendor'], type: 'boolean', default: DEFAULT_REVIEW.crossVendor,
    range: Object.freeze({ values: Object.freeze([true, false]) }),
    authorization: 'person-to-turn-off',
    description: 'Require a reviewer from a different vendor than the author for the work of steps other than code (default true). Code is always reviewed by a different company, whatever this says.',
    docAnchor: 'reviewcrossvendor',
  },
  {
    key: 'review.acceptGithubReview', path: ['review', 'acceptGithubReview'], type: 'boolean', default: DEFAULT_REVIEW.acceptGithubReview,
    range: Object.freeze({ values: Object.freeze([false, true]) }),
    // AH-0167: turning it on lets a GitHub review stand in for the hub's own review by another AI.
    authorization: 'person-to-turn-on',
    description: 'Allow a cross-vendor review on the linked GitHub PR to satisfy the review gate when merged or approved (default false).',
    docAnchor: 'reviewacceptgithubreview',
  },
  {
    key: 'pilot.metrics', path: ['pilot', 'metrics'], type: 'boolean', default: DEFAULT_PILOT.metrics,
    range: Object.freeze({ values: Object.freeze([false, true]) }),
    authorization: 'any',
    description: 'Record per-task pilot metrics (start-to-merge time, review rounds/rejections, builder, reviewer, phases, PR link, CI failures, follow-ups; default false).',
    docAnchor: 'pilotmetrics',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'local' }));

// GH-355 (AH-0281): no wasted or repeated review runs. Shared settings so every computer behaves the same.
const SHARED_REVIEW_SCHEMA = [
  {
    key: 'review.checkPrBeforeStart', path: ['review', 'checkPrBeforeStart'], type: 'boolean', default: DEFAULT_CHECK_PR_BEFORE_START,
    range: Object.freeze({ values: Object.freeze([true, false]) }),
    authorization: 'any',
    description: 'Check a task\'s linked GitHub pull request right before a review job starts: drop the review if merged or closed, re-queue if new commits arrived, and skip commits already reviewed (default true).',
    help: 'Saves AI subscription usage on reviews nobody needs. When a review is dropped or re-queued, no failed run is counted and the reason is shown in hub status.',
    example: 'hub config set review.checkPrBeforeStart true',
    docAnchor: 'reviewcheckprbeforestart',
  },
  {
    key: 'review.postToPr', path: ['review', 'postToPr'], type: 'boolean', default: DEFAULT_POST_REVIEW_TO_PR,
    range: Object.freeze({ values: Object.freeze([true, false]) }),
    authorization: 'any',
    description: 'Post hub review verdicts on a task\'s linked GitHub pull request as a PR comment, and mark the review done only once the comment is on the PR (default true).',
    help: 'Applies when the task links a GitHub pull request in the project\'s allowed repository. If posting fails, the review stays open with the saved verdict and is retried up to review.retries times without re-running the AI on the same commit.',
    example: 'hub config set review.postToPr true',
    docAnchor: 'reviewposttopr',
  },
  {
    key: 'review.retries', path: ['review', 'retries'], type: 'review-retries', default: DEFAULT_REVIEW_RETRIES,
    range: Object.freeze({ min: MIN_REVIEW_RETRIES, max: MAX_REVIEW_RETRIES, values: `a whole number from ${MIN_REVIEW_RETRIES} to ${MAX_REVIEW_RETRIES}` }),
    authorization: 'any',
    description: `How many times an interrupted or unposted review is retried by the same AI before stopping (default ${DEFAULT_REVIEW_RETRIES}).`,
    help: 'While the first AI\'s review is running, posting, or waiting for its retry, a second AI never picks it up as not done. Set 0 to stop immediately without a retry.',
    example: 'hub config set review.retries 1',
    docAnchor: 'reviewretries',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'shared' }));

// AH-0266: the server settings `install.sh --server` writes (AH-0241's separate AI account). Every
// write is person-only (never inside an AI's hub job); turning a protection off (unset runAs or
// operatorUid, or clearing them) also needs a person at an interactive terminal.
const SERVER_SCHEMA = [
  {
    key: 'jobs.runAs', path: ['jobs', 'runAs'], type: 'string', default: '',
    parse: (v) => runAsSetting({ jobs: { runAs: v } }), loosensWhenEmpty: true,
    description: 'The Linux user AI jobs run as (e.g. "hub-ai"); "" runs them as the user running hub (default).',
    docAnchor: 'jobsrunas',
  },
  {
    key: 'jobs.brokerSocket', path: ['jobs', 'brokerSocket'], type: 'string', default: '',
    parse: (v) => brokerSocketSetting({ jobs: { brokerSocket: v } }),
    description: 'Where the hub job broker listens (e.g. "/run/agent-hub/broker.sock"); "" for none (default).',
    docAnchor: 'jobsbrokersocket',
  },
  {
    key: 'jobs.shareDir', path: ['jobs', 'shareDir'], type: 'string', default: '',
    parse: (v) => shareDirSetting({ jobs: { shareDir: v } }),
    description: 'Folder for files an AI job running as jobs.runAs must read, such as review packets (e.g. "/srv/agent-hub/share"); "" for none (default).',
    docAnchor: 'jobssharedir',
  },
  {
    key: 'person.operatorUid', path: ['person', 'operatorUid'], type: 'uid', default: null,
    parse: (v) => personSettings({ person: { operatorUid: v } }).operatorUid, loosensWhenEmpty: true,
    description: 'The operator\'s user ID; person-only commands are refused for any other user (default null, no check).',
    docAnchor: 'personoperatoruid',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'local', authorization: 'person' }));

// GH-349: workflows. Shared settings: kept in the hub database, the same on every computer.
const SHARED_WORKFLOW_SCHEMA = [
  {
    key: 'workflows.list', path: ['workflows', 'list'], type: 'workflows', default: BUILTIN_WORKFLOWS,
    range: Object.freeze({ steps: Object.freeze(['triage', 'plan', 'spec', 'design', 'code', 'test', 'review', 'runbook?', 'deploy?']) }),
    authorization: 'any',
    description: 'The workflows a task can follow: each has a name, a description and its steps.',
    help: 'Each workflow is a list of steps in the hub\'s order: triage, plan, spec, design, code, test, review, runbook, deploy (what each does: workflows.steps). "runbook?" and "deploy?" run only when the task\'s change goes live. '
      + 'Test needs code. A workflow with code always has review (a different company\'s AI reviews all code; that is fixed). A task keeps the steps it started with, so a change here only affects new tasks. '
      + `Built in: ${Object.entries(BUILTIN_WORKFLOWS).map(([n, w]) => `${n} (${formatSteps(w.steps)})`).join('; ')}.`,
    example: 'hub workflow set hotfix code,test,review --description "Urgent one-line fixes"   (or the whole list: hub config set workflows.list \'{"hotfix":{"steps":["code","review"]}}\')',
    docAnchor: 'workflowslist',
  },
  {
    key: 'workflows.default', path: ['workflows', 'default'], type: 'workflow-name', default: DEFAULT_WORKFLOW,
    range: Object.freeze({ values: 'a workflow name from workflows.list, or none (a task nobody gave a workflow moves between phases freely, as before workflows)' }),
    authorization: 'any',
    description: `The workflow a task follows when nobody picked one (default ${DEFAULT_WORKFLOW}).`,
    help: 'Who picks a task\'s workflow, first match wins: a topic in workflows.forced (always full); the person or AI that asked for the work (--workflow, or a workflow:<name> label on the GitHub issue); triage and research tasks (research); otherwise this default.',
    example: 'hub config set workflows.default standard',
    docAnchor: 'workflowsdefault',
  },
  {
    key: 'workflows.forced', path: ['workflows', 'forced'], type: 'topics', default: DEFAULT_FORCED_TOPICS,
    range: Object.freeze({ values: 'a list of topics (words or short phrases)' }),
    authorization: 'person-to-narrow',
    description: `Topics that always use the ${FORCED_WORKFLOW} workflow, whatever was picked.`,
    help: `A task whose title, details or labels mention one of these topics uses the ${FORCED_WORKFLOW} workflow even if a lighter one was asked for, so a change to sign-ins, billing or the merge and deploy rules can't slip through a fast-track. `
      + 'It is a protection: adding a topic is open to anyone; removing one needs the person.',
    example: 'hub config set workflows.forced "sign-in,billing,subscription,vendor terms,credentials,security,merge rules,deploy rules,firestore rules"',
    docAnchor: 'workflowsforced',
  },
  {
    key: 'workflows.goesLiveByDefault', path: ['workflows', 'goesLiveByDefault'], type: 'boolean', default: DEFAULT_GOES_LIVE,
    range: Object.freeze({ values: Object.freeze([true, false]) }),
    authorization: 'any',
    description: 'Whether a new task runs its "runbook?" and "deploy?" steps (its change goes live) unless told otherwise.',
    help: 'Per task: --goes-live or --no-goes-live on hub task new, or hub task live <id> on|off. Every deploy still waits for the person\'s OK (fixed).',
    example: 'hub config set workflows.goesLiveByDefault false',
    docAnchor: 'workflowsgoeslivebydefault',
  },
  {
    key: 'workflows.requireCi', path: ['workflows', 'requireCi'], type: 'boolean', default: DEFAULT_REQUIRE_CI,
    range: Object.freeze({ values: Object.freeze([true, false]) }),
    authorization: 'person-to-turn-off',
    description: 'Whether the automatic tests (CI) on a task\'s pull request must pass before it leaves the test step or moves past review.',
    help: 'The hub reads the tests from GitHub (hub task ci <id>; hub task phase, hub task review and hub done check them first by themselves, and hub github sync for tasks in test or review). '
      + 'A task with code needs a linked pull request whose checks all passed. A passed code review waits for them, then moves the task on by itself (or back to code if they fail). It is a protection: turning it off needs the person; only the person can also force one move past it.',
    example: 'hub config set workflows.requireCi true',
    docAnchor: 'workflowsrequireci',
  },
  {
    key: 'workflows.steps', path: ['workflows', 'steps'], type: 'steps', default: DEFAULT_STEP_TEXT,
    range: Object.freeze({ values: 'an object of steps (triage, plan, spec, design, code, test, review, runbook, deploy), each with any of does, produces and doneWhen (text)' }),
    authorization: 'any',
    description: 'What each step does, what it produces, and its done check (doneWhen), which the AI doing the step and its reviewer work to.',
    help: 'Includes plan versus spec: the plan answers "should we, and can we?" and the spec "exactly what will it do, and how do we prove it?". '
      + 'Set only what you change; the rest keeps the built-in text (hub workflow steps shows them all). The fixed rules (a different company reviews code, the person merges and approves deploys) don\'t depend on this text.',
    example: 'hub config set workflows.steps \'{"test": {"doneWhen": "Every spec check passes, CI is green, and the change was tried by hand once."}}\'',
    docAnchor: 'workflowssteps',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'shared' }));

// GH-351: each AI's primary roles. Shared, like the workflows.
const SHARED_ROLES_SCHEMA = [
  {
    key: 'roles.primary', path: ['roles', 'primary'], type: 'roles', default: DEFAULT_ROLES,
    range: Object.freeze({ steps: ROLE_STEPS }),
    authorization: 'any',
    description: 'The steps each AI is first choice for (its primary roles).',
    help: 'How the hub picks the AI for a step: it drops AIs that may not take that kind of job (agents.<ai>.kinds), AIs out of usage or near their reserve, '
      + 'and for a review the AI that did the work (for code, any AI from the same company). Of the AIs left, one with the step as a primary role goes first; '
      + 'if several have it, or none do, the one with the most usage left. Roles are preferences, never locks: work still gets done when an AI is out of usage. '
      + 'An AI not listed keeps its default roles; give it [] for none. Set one AI\'s roles with hub role set <ai> <steps>. '
      + `Defaults: ${formatRoles(DEFAULT_ROLES)}. A project's own reviewer for a step (hub task reviewers) still comes before roles, and routing.prefer in a computer's config.json comes after them.`,
    example: 'hub role set antigravity plan,spec,design   (or all at once: hub config set roles.primary \'{"claude": ["code"], "codex": ["review"]}\')',
    docAnchor: 'rolesprimary',
  },
  {
    key: 'roles.whenBusy', path: ['roles', 'whenBusy'], type: 'enum', default: DEFAULT_WHEN_BUSY,
    range: Object.freeze({ values: WHEN_BUSY }),
    authorization: 'any',
    description: 'When the first-choice AI for a step is only busy with another job: wait for it (wait, the default) or give the step to the next AI (next).',
    help: 'An AI that is out of usage, near its reserve, or can\'t run on this computer is always passed over at once; this setting is only about one that is busy.',
    example: 'hub config set roles.whenBusy next',
    docAnchor: 'roleswhenbusy',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'shared' }));

// GH-352: the model (and effort) each AI uses for hub jobs, optionally per step. Shared, like the roles.
const SHARED_MODELS_SCHEMA = [
  {
    key: 'models.perAi', path: ['models', 'perAi'], type: 'models', default: {},
    range: Object.freeze({ steps: ROLE_STEPS, efforts: EFFORTS }),
    authorization: 'any',
    description: 'The model, and effort, each AI uses for hub jobs, with optional choices for single steps.',
    help: 'Each AI uses only its own company\'s models that its own subscription plan includes: sonnet, opus or haiku for Claude; gpt-* for Codex; gemini-* for Antigravity; grok-* for Grok; muse-* for Muse. '
      + 'Other companies\' models (Antigravity and Grok\'s cursor.com sign-in list some) are refused as an AI\'s model, so a review by a different AI is really by a different company, and so are models that can use paid usage credits instead of the plan (Claude\'s Fable and 1M-context models). '
      + 'One exception, as a second model: Antigravity\'s plan has a separate allowance for the Claude models it offers, and "whenOut" names one of them (claude-opus-* or claude-sonnet-*, e.g. {"antigravity": {"whenOut": "claude-opus-5-5-high"}} or hub model set antigravity claude-opus-5-5-high --when-out). Antigravity jobs use it while its Gemini allowance is used up, and go back to Gemini once that resets. '
      + 'Work done on it counts as Anthropic\'s when the hub picks a reviewer, so a different company still reviews all code: Claude Code doesn\'t review that work, and Antigravity on Claude doesn\'t review Claude Code\'s work. The model\'s name carries its effort level, so no effort is set with it. Antigravity\'s "Use AI Credits" stays off, so it never runs past the plan\'s allowance. '
      + 'hub doctor checks each choice against the tool\'s own model list on that computer. A step\'s own choice comes first, then the AI\'s, then the default: Claude on sonnet at medium effort, Grok on agents.grok.model (else grok-4.7), the others on their tool\'s own default. '
      + 'Usage cost: a bigger model or higher effort uses up the plan\'s allowance faster (for example Opus faster than Sonnet, high effort faster than medium), so save them for the steps that need them, such as plan and review. '
      + `Steps: ${ROLE_STEPS.join(', ')}. Effort levels: ${Object.entries(EFFORTS).map(([a, e]) => `${a} ${e.join('|')}`).join('; ')}.`,
    example: 'hub model set claude opus --step review --effort high   (or all at once: hub config set models.perAi \'{"claude": {"model": "sonnet", "steps": {"review": {"model": "opus", "effort": "high"}}}}\')',
    docAnchor: 'modelsperai',
  },
  {
    key: 'models.whenLimited', path: ['models', 'whenLimited'], type: 'enum', default: DEFAULT_WHEN_LIMITED,
    range: Object.freeze({ values: WHEN_LIMITED }),
    authorization: 'any',
    description: 'When the first-choice AI for a step is out of usage: give the step to the next AI (next-ai, the default) or wait until its usage resets (wait).',
    help: 'Usage limits belong to each AI\'s plan, so this is about the AI, whichever model it was using. The hub never switches an AI to another model to get past a limit, and never buys extra usage. '
      + 'With wait, steps whose first-choice AI is out of usage wait for it, which can take up to its weekly reset; other steps go on.',
    example: 'hub config set models.whenLimited wait',
    docAnchor: 'modelswhenlimited',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'shared' }));

// GH-353: the monthly workflow review. Shared; off by default.
const SHARED_REPORTS_SCHEMA = [
  {
    key: 'reports.monthlyReview', path: ['reports', 'monthlyReview'], type: 'text', default: DEFAULT_MONTHLY_REVIEW,
    range: Object.freeze({ values: 'off, or the name of the project to file the review task in' }),
    parse: parseMonthlyReview,
    authorization: 'any',
    description: 'Once a month, file a task for one AI to review how each workflow did last month and suggest changes as questions for the person (default off).',
    help: 'On the first hub pass of each month (UTC), the hub builds a report of the month before from task history, using no AI: per workflow, tasks finished and cancelled, reviews that sent work back, moves back to an earlier step, moves up to a bigger workflow, steps skipped, median time taken, and each AI\'s turns as a rough measure of usage. '
      + `It files one research task in this project with the report and the current workflows, roles and models. One AI reads it and records up to ${MAX_SUGGESTIONS} suggested changes to workflows, roles or models as questions for the person, with the command to run. `
      + 'The AI never changes a setting itself: while that job runs, the hub refuses setting changes from AIs. Cost: one research job a month on one AI\'s plan; no job when no tasks closed. See any month\'s report without an AI: hub report workflows --month YYYY-MM.',
    example: 'hub config set reports.monthlyReview agent-hub   (off again: hub config set reports.monthlyReview off)',
    docAnchor: 'reportsmonthlyreview',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'shared' }));

export const SETTINGS_SCHEMA = Object.freeze([...PARALLEL_SCHEMA, ...KINDS_SCHEMA, ...GUARD_SCHEMA, ...WORKFLOW_SCHEMA, ...SHARED_REVIEW_SCHEMA, ...SERVER_SCHEMA, ...SHARED_WORKFLOW_SCHEMA, ...SHARED_ROLES_SCHEMA, ...SHARED_MODELS_SCHEMA, ...SHARED_REPORTS_SCHEMA]);

export const SETTINGS_BY_KEY = new Map(SETTINGS_SCHEMA.map((entry) => [entry.key, entry]));

export const RULES_REGISTER = Object.freeze([
  Object.freeze({
    id: 'per-ai-parallel-cap',
    rule: 'At most agents.<ai>.maxParallel concurrent Hub-started runs per AI on this computer (default 1, maximum 2)',
    why: 'Honors vendor subscription terms (ordinary individual usage and no session splitting to evade limits) and prevents runaway background fan-out.',
    settingKey: 'agents.<ai>.maxParallel',
    cli: 'hub config get|set|unset agents.<ai>.maxParallel',
    enforcedIn: ['src/settings.js', 'src/jobs.js', 'src/dispatch.js', 'src/supervisor.js', 'src/cli.js', 'src/doctor.js'],
    testRef: 'test/unit.test.js, test/firestore.test.js (AH-0164)',
  }),
  Object.freeze({
    id: 'write-time-guard',
    rule: 'Text is checked for credentials and hidden text before it is stored or posted to GitHub (guard.secrets and guard.hiddenText, default refuse)',
    why: 'Hub mirrors task text, notes and handoffs to public GitHub issues and shows them to later AIs; a stored secret is published and a hidden instruction is replayed.',
    settingKey: 'guard.secrets, guard.hiddenText',
    cli: 'hub config get|set|unset guard.secrets|guard.hiddenText',
    enforcedIn: ['src/guard.js', 'src/store.js', 'src/sync.js', 'src/github.js', 'src/cli.js', 'src/settings.js'],
    testRef: 'test/guard.test.js, test/firestore.test.js (AH-0115)',
  }),
  Object.freeze({
    id: 'agent-job-kinds',
    rule: 'Each AI gets only the kinds of job in agents.<ai>.kinds (triage, research, work, rework, review); Muse Code defaults to triage and research',
    why: 'Casey\'s rule: Muse Code does issue triage and research only, and never writes, reviews or deploys code.',
    settingKey: 'agents.<ai>.kinds',
    cli: 'hub config get|set|unset agents.<ai>.kinds',
    enforcedIn: ['src/agent-kinds.js', 'src/dispatch.js', 'src/delegate.js', 'src/store.js', 'src/cli.js', 'src/settings.js'],
    testRef: 'test/unit.test.js, test/firestore.test.js (AH-0191)',
  }),
  Object.freeze({
    id: 'cross-vendor-review',
    rule: 'Code reviews always require a different vendor than the builder (fixed); other steps\' reviews do too unless review.crossVendor is turned off; linked GitHub PR reviews count only when review.acceptGithubReview is true, the vendor differs, and the PR is merged or approved',
    why: 'Keeps independent cross-vendor verification across both local and cloud-built tasks.',
    settingKey: 'review.crossVendor, review.acceptGithubReview',
    cli: 'hub config get|set|unset review.crossVendor|review.acceptGithubReview',
    enforcedIn: ['src/workflow.js', 'src/store.js', 'src/dispatch.js', 'src/sync.js', 'src/settings.js'],
    testRef: 'test/unit.test.js (AH-0252)',
  }),
  Object.freeze({
    id: 'plan-models-only',
    rule: 'Hub jobs use only each AI\'s own company\'s models that its subscription plan includes (models.perAi), except Antigravity\'s whenOut model from its plan\'s Claude allowance, whose work counts as Anthropic\'s for reviews; models that can bill paid usage credits are refused',
    why: 'No API billing or paid extra usage, and a review by a different AI is really by a different company.',
    settingKey: 'models.perAi',
    cli: 'hub model list|set, hub config get|set|unset models.perAi',
    enforcedIn: ['src/models.js', 'src/settings.js', 'src/delegate.js', 'src/doctor.js', 'src/routing.js', 'src/dispatch.js', 'src/store.js', 'src/workflow.js'],
    testRef: 'test/unit.test.js, test/firestore.test.js (GH-352, Antigravity whenOut)',
  }),
  Object.freeze({
    id: 'review-only-suggests',
    rule: 'The monthly workflow review only suggests changes, as questions for the person; AIs can\'t change shared settings while its job runs',
    why: 'The person decides how workflows, roles and models change; one AI reading its own numbers must not retune the hub by itself.',
    settingKey: 'reports.monthlyReview',
    cli: 'hub report workflows, hub config get|set reports.monthlyReview',
    enforcedIn: ['src/reports.js', 'src/cli.js', 'src/delegate.js'],
    testRef: 'test/unit.test.js, test/firestore.test.js (GH-353)',
  }),
]);

/**
 * Same person-only interactive check as `hub review-reset`: local CLI invocation with interactive
 * stdin, no `--agent`, no `HUB_AGENT`, and no MCP context.
 */
export function isInteractivePerson(ctx = {}, values = {}, env = process.env) {
  return Boolean(!ctx?.viaMcp && !values?.agent && !env?.HUB_AGENT && (ctx?.stdin ?? process.stdin)?.isTTY);
}

export function requireInteractivePerson(ctx, values, action, env = process.env) {
  if (!isInteractivePerson(ctx, values, env)) {
    throw new HubError(`A person must run ${action} in an interactive terminal.`);
  }
}

/**
 * Validates `agents.<ai>.maxParallel` across `RUNNER_ORDER` without throwing.
 * Missing caps silently default to 1. Invalid `agents`, runner objects, cap values, and unknown
 * runner keys produce diagnostics while affected runners fall back to 1.
 */
export function parallelCapSettings(config) {
  const caps = Object.fromEntries(RUNNER_ORDER.map((agent) => [agent, DEFAULT_MAX_PARALLEL]));
  const sources = Object.fromEntries(RUNNER_ORDER.map((agent) => [agent, 'default']));
  const diagnostics = [];

  if (config === undefined || config === null) {
    return { caps, sources, diagnostics, errors: [] };
  }
  if (!isPlainObject(config)) {
    diagnostics.push({
      path: 'config',
      key: 'config',
      agent: null,
      message: '~/.agent-hub/config.json must contain a JSON object; using default maxParallel (1) for all runners',
      fix: 'replace ~/.agent-hub/config.json with a valid JSON object',
    });
    return { caps, sources, diagnostics, errors: diagnostics.map((d) => d.message) };
  }

  const agents = config.agents;
  if (agents === undefined) {
    return { caps, sources, diagnostics, errors: [] };
  }
  if (!isPlainObject(agents)) {
    diagnostics.push({
      path: 'agents',
      key: 'agents',
      agent: null,
      message: 'agents in ~/.agent-hub/config.json must be an object; using default maxParallel (1) for all runners',
      fix: 'edit "agents" in ~/.agent-hub/config.json to be an object',
    });
    return { caps, sources, diagnostics, errors: diagnostics.map((d) => d.message) };
  }

  for (const key of Object.keys(agents)) {
    if (!RUNNER_SET.has(key)) {
      diagnostics.push({
        path: `agents.${key}`,
        key: `agents.${key}`,
        agent: key,
        message: `agents.${key} in ~/.agent-hub/config.json is not a runnable AI (runnable: ${RUNNER_ORDER.join(', ')}); ignored`,
        fix: `remove agents.${key} from ~/.agent-hub/config.json`,
      });
    }
  }

  for (const agent of RUNNER_ORDER) {
    if (!Object.hasOwn(agents, agent) || agents[agent] === undefined) continue;
    const entry = agents[agent];
    if (!isPlainObject(entry)) {
      diagnostics.push({
        path: `agents.${agent}`,
        key: `agents.${agent}.maxParallel`,
        agent,
        message: `agents.${agent} in ~/.agent-hub/config.json must be an object; using default maxParallel (1) for ${agent}`,
        fix: `edit agents.${agent} in ~/.agent-hub/config.json to be an object`,
      });
      continue;
    }
    if (!Object.hasOwn(entry, 'maxParallel') || entry.maxParallel === undefined) continue;
    const val = entry.maxParallel;
    if (Number.isInteger(val) && val >= PARALLEL_CAP_MIN && val <= PARALLEL_CAP_MAX) {
      caps[agent] = val;
      sources[agent] = 'custom';
    } else {
      diagnostics.push({
        path: `agents.${agent}.maxParallel`,
        key: `agents.${agent}.maxParallel`,
        agent,
        message: `agents.${agent}.maxParallel in ~/.agent-hub/config.json must be the integer 1 or 2 (got ${JSON.stringify(val)}); using default 1`,
        fix: `hub config unset agents.${agent}.maxParallel`,
      });
    }
  }

  return { caps, sources, diagnostics, errors: diagnostics.map((d) => d.message) };
}

export function formatParallelCaps(config) {
  const { caps, sources } = parallelCapSettings(config);
  return RUNNER_ORDER.map((agent) => `  ${agent} | maxParallel ${caps[agent]} (${sources[agent]})`);
}

function resolveSchemaEntry(key) {
  const normalized = String(key || '').trim();
  const entry = SETTINGS_BY_KEY.get(normalized);
  if (!entry) {
    throw new HubError(`Unknown setting "${key}". Supported keys: ${SETTINGS_SCHEMA.map((s) => s.key).join(', ')}.`);
  }
  return entry;
}

/** The value of one path-based setting, its source, and a diagnostic when invalid (the default is used). */
function pathSettingValue(schema, config) {
  if (schema.type === 'kinds') {
    const r = agentKindsSettings(config);
    const diagnostic = r.diagnostics.find((d) => d.agent === schema.agent);
    return { value: r.kinds[schema.agent], source: r.sources[schema.agent], ...(diagnostic && { diagnostic }) };
  }
  const [group, name] = schema.path;
  const section = isPlainObject(config) ? config[group] : undefined;
  if (section !== undefined && section !== null && !isPlainObject(section)) {
    return {
      value: schema.default,
      source: 'default',
      diagnostic: {
        path: group, key: schema.key, agent: null,
        message: `${group} in ~/.agent-hub/config.json must be an object; using the default ${schema.key} (${JSON.stringify(schema.default)})`,
        fix: `edit "${group}" in ~/.agent-hub/config.json to be an object`,
      },
    };
  }
  if (schema.parse) {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    try {
      return { value: schema.parse(raw), source: 'custom' };
    } catch (e) {
      return { value: schema.default, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default (${JSON.stringify(schema.default)}).`, fix: `hub config unset ${schema.key}` } };
    }
  }
  if (schema.type === 'enum') {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    if (schema.range.values.includes(raw)) return { value: raw, source: 'custom' };
    return {
      value: schema.default,
      source: 'default',
      diagnostic: {
        path: schema.key, key: schema.key, agent: null,
        message: `${schema.key} in ~/.agent-hub/config.json must be ${schema.range.values.map((v) => `"${v}"`).join(', ')} (got ${JSON.stringify(raw)}); using the default "${schema.default}"`,
        fix: `hub config unset ${schema.key}`,
      },
    };
  }
  if (group === 'models') {
    const m = modelsSettings(config);
    const diagnostic = m.diagnostics.find((d) => d.key === schema.key);
    const custom = section?.[name] !== undefined && section?.[name] !== null && !diagnostic;
    return { value: name === 'perAi' ? m.perAi : m.whenLimited, source: custom ? 'custom' : 'default', ...(diagnostic && { diagnostic }) };
  }
  if (group === 'roles') {
    const r = rolesSettings(config);
    const diagnostic = r.diagnostics.find((d) => d.key === schema.key);
    const custom = section?.[name] !== undefined && section?.[name] !== null && !diagnostic;
    return { value: name === 'primary' ? r.primary : r.whenBusy, source: custom ? 'custom' : 'default', ...(diagnostic && { diagnostic }) };
  }
  if (group === 'workflows') {
    const w = safeWorkflowSettings(config);
    const diagnostic = w.diagnostics.find((d) => d.key === schema.key);
    const custom = section?.[name] !== undefined && section?.[name] !== null && !diagnostic;
    const value = name === 'list' ? w.list : name === 'default' ? w.default : name === 'forced' ? w.forced
      : name === 'requireCi' ? w.requireCi : name === 'steps' ? Object.fromEntries(Object.keys(DEFAULT_STEP_TEXT).map((p) => [p, { ...DEFAULT_STEP_TEXT[p], ...(w.steps[p] || {}) }]))
        : w.goesLiveByDefault;
    return { value, source: custom ? 'custom' : 'default', ...(diagnostic && { diagnostic }) };
  }
  if (schema.key === 'phases.bySize') {
    const raw = section?.bySize;
    if (raw === undefined || raw === null) return { value: {}, source: 'default' };
    try {
      return { value: phaseSettings({ phases: { bySize: raw } }).bySize, source: 'custom' };
    } catch (e) {
      return { value: {}, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using default phases.`, fix: `hub config unset ${schema.key}` } };
    }
  }
  if (group === 'route') {
    const nested = isPlainObject(section?.cloudBuild) ? section.cloudBuild : null;
    const raw = name === 'cloudBuild'
      ? (nested ? nested.enabled : section?.cloudBuild)
      : name === 'cloudBuildVendors'
        ? (nested && nested.allowedVendors !== undefined ? nested.allowedVendors : section?.cloudBuildVendors)
        : (nested && nested.labels !== undefined ? nested.labels : section?.cloudBuildLabels);
    if (raw === undefined || raw === null) {
      return { value: Array.isArray(schema.default) ? [...schema.default] : schema.default, source: 'default' };
    }
    try {
      const parsed = routeSettings({ route: section });
      return { value: parsed[name], source: 'custom' };
    } catch (e) {
      return {
        value: Array.isArray(schema.default) ? [...schema.default] : schema.default,
        source: 'default',
        diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default.`, fix: `hub config unset ${schema.key}` },
      };
    }
  }
  if (group === 'review') {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    if (schema.scope === 'shared') {
      const r = reviewRunSettings({ review: { [name]: raw } });
      const diagnostic = r.diagnostics.find((d) => d.key === schema.key);
      if (diagnostic) return { value: schema.default, source: 'default', diagnostic };
      return { value: r[name], source: 'custom' };
    }
    try {
      const parsed = reviewSettings({ review: { [name]: raw } });
      return { value: parsed[name], source: 'custom' };
    } catch (e) {
      return { value: schema.default, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default (${schema.default}).`, fix: `hub config unset ${schema.key}` } };
    }
  }
  if (group === 'pilot') {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    try {
      const parsed = pilotSettings({ pilot: { [name]: raw } });
      return { value: parsed[name], source: 'custom' };
    } catch (e) {
      return { value: schema.default, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default (${schema.default}).`, fix: `hub config unset ${schema.key}` } };
    }
  }
  return { value: schema.default, source: 'default' };
}

export function listConfigSettings(config) {
  const parallel = parallelCapSettings(config);
  const { caps, sources } = parallel;
  const diagnostics = [...parallel.diagnostics];
  const pathSchemas = [...KINDS_SCHEMA, ...GUARD_SCHEMA, ...WORKFLOW_SCHEMA, ...SHARED_REVIEW_SCHEMA, ...SERVER_SCHEMA, ...SHARED_WORKFLOW_SCHEMA, ...SHARED_ROLES_SCHEMA, ...SHARED_MODELS_SCHEMA, ...SHARED_REPORTS_SCHEMA];
  const pathValues = new Map(pathSchemas.map((schema) => [schema.key, pathSettingValue(schema, config)]));
  for (const row of pathValues.values()) if (row.diagnostic) diagnostics.push(row.diagnostic);
  const byKey = new Map(diagnostics.filter((d) => d.key).map((d) => [d.key, d]));
  const settings = SETTINGS_SCHEMA.map((schema) => {
    const diag = byKey.get(schema.key);
    const resolved = pathValues.get(schema.key);
    return {
      key: schema.key,
      agent: schema.agent,
      type: schema.type,
      value: resolved ? resolved.value : caps[schema.agent],
      default: schema.default,
      range: schema.range,
      source: resolved ? resolved.source : sources[schema.agent],
      scope: schema.scope,
      authorization: schema.authorization,
      description: schema.description,
      docAnchor: schema.docAnchor,
      ...(diag ? { warning: diag.message } : {}),
    };
  });
  return { settings, diagnostics, warnings: diagnostics.map((d) => d.message) };
}

export function getConfigSetting(key, config) {
  const schema = resolveSchemaEntry(key);
  const { settings } = listConfigSettings(config);
  return settings.find((row) => row.key === schema.key);
}

function readConfigForWrite(file) {
  if (!fs.existsSync(file)) return { existed: false, raw: null, data: {} };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new HubError(`Couldn't read ${file}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new HubError(`${file} is not valid JSON (${e.message}); fix it before running hub config.`);
  }
  if (!isPlainObject(parsed)) {
    throw new HubError(`${file} must contain a JSON object; fix it before running hub config.`);
  }
  return { existed: true, raw, data: parsed };
}

function parseParallelCapInput(key, rawValue) {
  if (typeof rawValue === 'number') {
    if (Number.isInteger(rawValue) && rawValue >= PARALLEL_CAP_MIN && rawValue <= PARALLEL_CAP_MAX) return rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (/^(1|2)$/.test(trimmed)) return Number(trimmed);
  }
  throw new HubError(`${key} must be the integer 1 or 2 (default 1), not ${JSON.stringify(rawValue)}.`);
}

function parseBooleanInput(key, defaultVal, rawValue) {
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'string') {
    const s = rawValue.trim().toLowerCase();
    if (s === 'true' || s === 'on') return true;
    if (s === 'false' || s === 'off') return false;
  }
  throw new HubError(`${key} must be true or false (default ${defaultVal}), not ${JSON.stringify(rawValue)}.`);
}

function parseListInput(key, rawValue, { nonEmpty = false } = {}) {
  let arr;
  if (Array.isArray(rawValue)) {
    arr = rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith('[')) {
      try {
        arr = JSON.parse(trimmed);
      } catch (e) {
        throw new HubError(`${key} must be a JSON array or comma-separated list (${e.message}).`);
      }
    } else {
      arr = trimmed ? trimmed.split(',').map((s) => s.trim()) : [];
    }
  } else {
    throw new HubError(`${key} must be a list of names, not ${JSON.stringify(rawValue)}.`);
  }
  if (!Array.isArray(arr) || arr.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new HubError(`${key} must be a list of non-empty names.`);
  }
  const list = [...new Set(arr.map((item) => item.trim().toLowerCase()))];
  if (nonEmpty && !list.length) throw new HubError(`${key} must contain at least one entry.`);
  return list;
}

function parseObjectInput(key, rawValue) {
  let obj = rawValue;
  if (typeof rawValue === 'string') {
    try {
      obj = JSON.parse(rawValue);
    } catch (e) {
      throw new HubError(`${key} must be a valid JSON object (${e.message}).`);
    }
  }
  return validatePhasesBySize(obj, key);
}

function writeBackupAndConfig({ dir, file, existed, raw, nextData, auditEntry }) {
  refuseBrokeredConfigWrite();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backupsDir = path.join(dir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const stamp = auditEntry.at.replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const backupPath = path.join(backupsDir, `config-${stamp}-${suffix}.json`);
  fs.writeFileSync(backupPath, existed ? raw : '{}\n', { mode: 0o600, flag: 'wx' });

  const tmpFile = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify(nextData, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpFile, file);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }

  const auditPath = path.join(dir, 'config-audit.jsonl');
  const record = { ...auditEntry, backup: backupPath };
  fs.appendFileSync(auditPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return { backupPath, auditPath };
}

function writePathSetting(schema, nextValue, action, { ctx, values, env, now, dir }) {
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  const [group, name] = schema.path;
  if (data[group] !== undefined && data[group] !== null && !isPlainObject(data[group])) {
    throw new HubError(`Cannot update ${schema.key}: "${group}" in ${file} must be an object.`);
  }
  const section = data[group] ? { ...data[group] } : {};
  const previous = Object.hasOwn(section, name) ? section[name] : undefined;
  if (nextValue === undefined) {
    delete section[name];
    if (group === 'route' && isPlainObject(section.cloudBuild)) {
      const cb = { ...section.cloudBuild };
      if (name === 'cloudBuildVendors') delete cb.allowedVendors;
      if (name === 'cloudBuildLabels') delete cb.labels;
      section.cloudBuild = cb;
    }
  } else if (schema.key === 'route.cloudBuild' && isPlainObject(section.cloudBuild)) {
    section.cloudBuild = { ...section.cloudBuild, enabled: nextValue };
  } else {
    section[name] = nextValue;
    if (group === 'route' && isPlainObject(section.cloudBuild)) {
      const cb = { ...section.cloudBuild };
      if (name === 'cloudBuildVendors') delete cb.allowedVendors;
      if (name === 'cloudBuildLabels') delete cb.labels;
      section.cloudBuild = cb;
    }
  }
  const nextData = { ...data };
  if (Object.keys(section).length) nextData[group] = section;
  else delete nextData[group];
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir, file, existed, raw, nextData,
    auditEntry: {
      at: now.toISOString(), actor: values?.agent || env?.HUB_AGENT || 'user', viaMcp: Boolean(ctx?.viaMcp),
      action, key: schema.key, previous: previous === undefined ? null : previous, value: nextValue ?? schema.default, existed,
    },
  });
  return {
    key: schema.key, agent: null, value: nextValue ?? schema.default, default: schema.default,
    previous: previous === undefined ? schema.default : previous, source: nextValue === undefined ? 'default' : 'custom',
    backup: backupPath, audit: auditPath,
  };
}

/** AH-0266: server settings are person-only; clearing a protection also needs an interactive terminal. */
function checkServerWrite(schema, value, options) {
  if (schema.authorization !== 'person') return;
  const what = `hub config ${value === undefined ? 'unset' : 'set'} ${schema.key}`;
  if (schema.loosensWhenEmpty && (value === undefined || value === '' || value === null)) {
    requireInteractivePerson(options.ctx, options.values, what, options.env);
  }
  options.ctx?.personCheck?.(what);
  // Not from an AI, however it runs: not through MCP and not under an AI's name (--agent, HUB_AGENT).
  // The installer runs these as the person, without a terminal, so a terminal isn't required.
  const env = options.env || process.env;
  if (options.ctx?.viaMcp || options.values?.agent || env.HUB_AGENT) {
    throw new HubError(`${what} is for the person who runs this computer, not an AI. Run it yourself, without --agent.`);
  }
  // person.operatorUid names you: setting someone else's uid would lock you out of person-only commands.
  const me = typeof process.getuid === 'function' ? process.getuid() : null;
  if (schema.key === 'person.operatorUid' && value !== undefined && value !== null && me !== null && value !== me) {
    throw new HubError(`person.operatorUid must be your own uid (${me}), not ${value}: it's how hub knows the person at this computer.`);
  }
}

function parseServerInput(schema, rawValue) {
  let v = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
  if (schema.type === 'uid' && typeof v === 'string') {
    if (v === '' || v === 'null') v = null;
    else if (/^\d+$/.test(v)) v = Number(v);
  }
  return schema.parse(v);
}

/** AH-0191: agents.<ai>.kinds (set, or unset with value undefined). Widening needs a person. */
function writeKindsSetting(schema, value, action, { ctx, values, env, now, dir }) {
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  const current = agentKindsSettings(data).kinds[schema.agent];
  const next = value ?? [...schema.default];
  const added = next.filter((k) => !current.includes(k));
  if (added.length) {
    const what = `hub config ${action} ${schema.key}${action === 'set' ? ` ${next.join(',')}` : ''} (adds ${added.join(', ')})`;
    requireInteractivePerson(ctx, values, what, env);
    ctx?.personCheck?.(what);
  }
  if (data.agents !== undefined && !isPlainObject(data.agents)) {
    throw new HubError(`Cannot update ${schema.key}: "agents" in ${file} must be an object.`);
  }
  const agents = data.agents ? { ...data.agents } : {};
  if (agents[schema.agent] !== undefined && !isPlainObject(agents[schema.agent])) {
    throw new HubError(`Cannot update ${schema.key}: "agents.${schema.agent}" in ${file} must be an object.`);
  }
  const entry = agents[schema.agent] ? { ...agents[schema.agent] } : {};
  const previous = Object.hasOwn(entry, 'kinds') ? entry.kinds : undefined;
  if (value === undefined) delete entry.kinds;
  else entry.kinds = value;
  if (Object.keys(entry).length) agents[schema.agent] = entry;
  else delete agents[schema.agent];
  const nextData = { ...data };
  if (Object.keys(agents).length) nextData.agents = agents;
  else delete nextData.agents;
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir, file, existed, raw, nextData,
    auditEntry: {
      at: now.toISOString(), actor: values?.agent || env?.HUB_AGENT || 'user', viaMcp: Boolean(ctx?.viaMcp),
      action, key: schema.key, previous: previous === undefined ? null : previous, value: next, existed,
    },
  });
  return {
    key: schema.key, agent: schema.agent, value: next, default: schema.default,
    previous: previous === undefined ? [...schema.default] : previous, source: value === undefined ? 'default' : 'custom',
    backup: backupPath, audit: auditPath,
  };
}

function setPathSetting(schema, rawValue, options) {
  let value;
  if (schema.type === 'kinds') return writeKindsSetting(schema, parseKinds(schema.key, rawValue), 'set', options);
  if (schema.parse) {
    value = parseServerInput(schema, rawValue);
    checkServerWrite(schema, value, options);
  } else if (schema.type === 'enum') {
    value = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
    if (!schema.range.values.includes(value)) {
      throw new HubError(`${schema.key} must be ${schema.range.values.map((v) => `"${v}"`).join(', ')} (default "${schema.default}"), not ${JSON.stringify(rawValue)}.`);
    }
    if (schema.authorization === 'person-to-turn-off' && value === 'off') {
      requireInteractivePerson(options.ctx, options.values, `hub config set ${schema.key} off`, options.env);
    }
  } else if (schema.type === 'boolean') {
    value = parseBooleanInput(schema.key, schema.default, rawValue);
    if (schema.authorization === 'person-to-turn-off' && value === false) {
      requireInteractivePerson(options.ctx, options.values, `hub config set ${schema.key} false`, options.env);
    }
    if (schema.authorization === 'person-to-turn-on' && value === true) {
      requireInteractivePerson(options.ctx, options.values, `hub config set ${schema.key} true`, options.env);
      options.ctx?.personCheck?.(`hub config set ${schema.key} true`);
    }
  } else if (schema.type === 'list') {
    value = parseListInput(schema.key, rawValue, schema.range);
  } else if (schema.type === 'object') {
    value = parseObjectInput(schema.key, rawValue);
  } else {
    throw new HubError(`Unsupported setting type "${schema.type}" for ${schema.key}.`);
  }
  return writePathSetting(schema, value, 'set', options);
}

export function setConfigSetting(key, rawValue, { ctx = {}, values = {}, env = process.env, now = new Date(), dir = hubDir() } = {}) {
  const schema = resolveSchemaEntry(key);
  refuseLocalWrite(schema, env);
  if (schema.path) return setPathSetting(schema, rawValue, { ctx, values, env, now, dir });
  const parsed = parseParallelCapInput(schema.key, rawValue);
  if (parsed > DEFAULT_MAX_PARALLEL) {
    requireInteractivePerson(ctx, values, `hub config set ${schema.key} ${parsed}`, env);
    ctx?.personCheck?.(`hub config set ${schema.key} ${parsed}`); // AH-0232: not inside an AI's hub job
  }
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  if (data.agents !== undefined && !isPlainObject(data.agents)) {
    throw new HubError(`Cannot update ${schema.key}: "agents" in ${file} must be an object.`);
  }
  const currentAgents = data.agents ? { ...data.agents } : {};
  if (currentAgents[schema.agent] !== undefined && !isPlainObject(currentAgents[schema.agent])) {
    throw new HubError(`Cannot update ${schema.key}: "agents.${schema.agent}" in ${file} must be an object.`);
  }
  const previousRunner = currentAgents[schema.agent] ? { ...currentAgents[schema.agent] } : {};
  const previous = Object.hasOwn(previousRunner, 'maxParallel') ? previousRunner.maxParallel : undefined;
  const nextData = {
    ...data,
    agents: {
      ...currentAgents,
      [schema.agent]: {
        ...previousRunner,
        maxParallel: parsed,
      },
    },
  };
  const actor = values?.agent || env?.HUB_AGENT || 'user';
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir,
    file,
    existed,
    raw,
    nextData,
    auditEntry: {
      at: now.toISOString(),
      actor,
      viaMcp: Boolean(ctx?.viaMcp),
      action: 'set',
      key: schema.key,
      previous: previous === undefined ? null : previous,
      value: parsed,
      existed,
    },
  });
  return {
    key: schema.key,
    agent: schema.agent,
    value: parsed,
    default: schema.default,
    previous: previous === undefined ? schema.default : previous,
    source: 'custom',
    backup: backupPath,
    audit: auditPath,
  };
}

export function unsetConfigSetting(key, { ctx = {}, values = {}, env = process.env, now = new Date(), dir = hubDir() } = {}) {
  const schema = resolveSchemaEntry(key);
  refuseLocalWrite(schema, env);
  if (schema.type === 'kinds') return writeKindsSetting(schema, undefined, 'unset', { ctx, values, env, now, dir });
  if (schema.path) {
    checkServerWrite(schema, undefined, { ctx, values, env });
    return writePathSetting(schema, undefined, 'unset', { ctx, values, env, now, dir });
  }
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  if (data.agents !== undefined && !isPlainObject(data.agents)) {
    throw new HubError(`Cannot update ${schema.key}: "agents" in ${file} must be an object.`);
  }
  const currentAgents = data.agents ? { ...data.agents } : {};
  if (currentAgents[schema.agent] !== undefined && !isPlainObject(currentAgents[schema.agent])) {
    throw new HubError(`Cannot update ${schema.key}: "agents.${schema.agent}" in ${file} must be an object.`);
  }
  const previousRunner = currentAgents[schema.agent] ? { ...currentAgents[schema.agent] } : {};
  const previous = Object.hasOwn(previousRunner, 'maxParallel') ? previousRunner.maxParallel : undefined;
  delete previousRunner.maxParallel;
  if (Object.keys(previousRunner).length) currentAgents[schema.agent] = previousRunner;
  else delete currentAgents[schema.agent];
  const nextData = { ...data };
  if (Object.keys(currentAgents).length) nextData.agents = currentAgents;
  else delete nextData.agents;

  const actor = values?.agent || env?.HUB_AGENT || 'user';
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir,
    file,
    existed,
    raw,
    nextData,
    auditEntry: {
      at: now.toISOString(),
      actor,
      viaMcp: Boolean(ctx?.viaMcp),
      action: 'unset',
      key: schema.key,
      previous: previous === undefined ? null : previous,
      value: schema.default,
      existed,
    },
  });
  return {
    key: schema.key,
    agent: schema.agent,
    value: schema.default,
    default: schema.default,
    previous: previous === undefined ? schema.default : previous,
    source: 'default',
    backup: backupPath,
    audit: auditPath,
  };
}

// ---------- GH-349: shared settings, and help for every setting ----------

/** True for a setting kept in the hub database (the same on every computer). */
export function isSharedSetting(key) {
  return SETTINGS_BY_KEY.get(String(key || '').trim())?.scope === 'shared';
}

function refuseLocalWrite(schema, env) {
  if (schema.scope === 'shared') {
    throw new HubError(`${schema.key} is kept in the hub database, shared by every computer; change it with hub config set (connected to the hub) or the hub_settings_set tool.`);
  }
  if (env?.HUB_CLOUD) {
    throw new HubError(`${schema.key} belongs to one computer, and this is the online hub. Change it on that computer: hub config set ${schema.key} <value>.`);
  }
}

/**
 * Checks a new value (or, with rawValue undefined, an unset) of a shared setting against the
 * current settings (`config`, shared values included) and who may make the change. Returns the
 * value to store (undefined for an unset). Loosening a protection needs the person in a terminal
 * (Casey's decision, 2026-12-10): through the API an AI gets a refusal that says what to ask for.
 */
export function checkSharedSetting(key, rawValue, { ctx = {}, values = {}, env = process.env, config = {} } = {}) {
  const schema = resolveSchemaEntry(key);
  if (schema.scope !== 'shared') throw new HubError(`${schema.key} isn't a shared setting.`);
  const [group, name] = schema.path;
  // GH-355: review check, PR posting and retry count are shared everyday settings.
  if (group === 'review') return rawValue === undefined ? undefined : parseReviewRunSetting(name, rawValue);
  // GH-351: roles are everyday settings (preferences, never locks): checked, open to anyone.
  if (group === 'roles') return rawValue === undefined ? undefined : parseRoleSetting(name, rawValue);
  // GH-352: models are everyday settings too; the check keeps each AI on its own company's plan models.
  if (group === 'models') return rawValue === undefined ? undefined : parseModelSetting(name, rawValue);
  // GH-353: turning the monthly review on or off is an everyday setting; the review only suggests.
  if (group === 'reports') return rawValue === undefined ? undefined : parseMonthlyReview(rawValue);
  const current = safeWorkflowSettings(config);
  const unset = rawValue === undefined;
  const next = unset ? (Array.isArray(schema.default) ? [...schema.default] : structuredClone(schema.default)) : parseWorkflowSetting(name, rawValue, config);
  const nextList = name === 'list' ? next : current.list;
  const nextDefault = name === 'default' ? next : current.default;
  const nextForced = name === 'forced' ? next : current.forced;
  if (nextDefault !== 'none' && !Object.hasOwn(nextList, nextDefault)) {
    throw new HubError(`That would remove ${nextDefault}, the default workflow (workflows.default). Choose another default first: hub config set workflows.default <name>.`);
  }
  if (nextForced.length && !Object.hasOwn(nextList, FORCED_WORKFLOW)) {
    throw new HubError(`The topics in workflows.forced use the "${FORCED_WORKFLOW}" workflow, so it can't be removed while there are any.`);
  }
  if (name === 'requireCi' && current.requireCi && next === false) {
    const what = `hub config set ${schema.key} false`;
    if (!isInteractivePerson(ctx, values, env)) {
      throw new HubError(`Turning ${schema.key} off loosens a protection (the automatic tests must pass), so it waits for the person. Ask them to confirm by running, in a terminal: ${what} (record it as a question: hub note "..." --type question).`);
    }
    ctx?.personCheck?.(what);
  }
  if (schema.authorization === 'person-to-narrow') {
    const removed = current.forced.filter((t) => !nextForced.includes(t));
    if (removed.length) {
      const what = `hub config ${unset ? 'unset' : 'set'} ${schema.key} (removes ${removed.join(', ')})`;
      if (!isInteractivePerson(ctx, values, env)) {
        throw new HubError(`Removing ${removed.join(', ')} from ${schema.key} loosens a protection, so it waits for the person. Ask them to confirm by running, in a terminal: hub config ${unset ? 'unset' : 'set'} ${schema.key}${unset ? '' : ` "${nextForced.join(',')}"`} (record it as a question: hub note "..." --type question).`);
      }
      ctx?.personCheck?.(what);
    }
  }
  return unset ? undefined : next;
}

const AUTHORIZATION_TEXT = {
  any: 'Any AI or person can change it.',
  'person-above-default': 'Lowering it is open to anyone; raising it above the default needs the person, in a terminal.',
  'person-to-widen': 'Narrowing it is open to anyone; giving an AI more kinds of job needs the person, in a terminal.',
  'person-to-turn-off': 'Turning it on is open to anyone; turning it off loosens a protection and needs the person, in a terminal.',
  'person-to-turn-on': 'Turning it off is open to anyone; turning it on loosens a protection and needs the person, in a terminal.',
  'person-to-narrow': 'Adding to it is open to anyone; removing from it loosens a protection and needs the person, in a terminal.',
  person: 'Only the person who runs the computer can change it, never an AI.',
};

function allowedText(schema) {
  if (schema.type === 'steps') return schema.range.values;
  if (schema.type === 'roles') return `an object of AIs to lists of steps; steps: ${schema.range.steps.join(', ')}`;
  if (schema.type === 'models') return `an object of AIs to a model name or {"model", "effort", "steps": {"<step>": ...}}; steps: ${schema.range.steps.join(', ')}`;
  if (schema.type === 'workflows') return `an object of workflows, each {"description": "...", "steps": [...]}; steps: ${schema.range.steps.join(', ')}`;
  if (schema.type === 'kinds') return `a list of job kinds: ${schema.range.values.join(', ')}`;
  if (schema.type === 'boolean') return 'true or false';
  if (schema.type === 'integer') return schema.range?.values ? schema.range.values.join(' or ') : 'a whole number';
  if (schema.type === 'list') return 'a list of names, comma-separated or a JSON array';
  if (schema.type === 'object') return `an object of task sizes to phase lists (phases: ${(schema.range?.phases || []).join(', ')})`;
  if (Array.isArray(schema.range?.values)) return schema.range.values.map((v) => JSON.stringify(v)).join(', ');
  if (typeof schema.range?.values === 'string') return schema.range.values;
  if (schema.type === 'uid') return 'a user ID number, or null';
  return 'text';
}

const fmtValue = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : JSON.stringify(v));

/**
 * Help for every setting (or one): what it does, allowed values, default, current value, where it
 * is kept, who may change it, and an example. `rows` is listConfigSettings(config).settings;
 * `changes` is { key: { by, askedBy, at } } for shared settings.
 */
export function settingsHelp(rows, { key = null, changes = {} } = {}) {
  const pick = key ? [resolveSchemaEntry(key).key] : SETTINGS_SCHEMA.map((s) => s.key);
  return pick.map((k) => {
    const schema = SETTINGS_BY_KEY.get(k);
    const row = rows.find((r) => r.key === k) || {};
    const changed = changes[k] || null;
    return {
      key: k,
      description: schema.description,
      ...(schema.help ? { help: schema.help } : {}),
      allowed: allowedText(schema),
      default: schema.default,
      value: row.value,
      source: row.source,
      kept: schema.scope === 'shared' ? 'shared by every computer (hub database)' : 'this computer (~/.agent-hub/config.json)',
      whoCanChange: AUTHORIZATION_TEXT[schema.authorization] || schema.authorization,
      protection: schema.authorization !== 'any',
      ...(schema.example ? { example: schema.example } : { example: `hub config set ${k} <value>` }),
      ...(changed ? { lastChanged: changed } : {}),
      ...(row.warning ? { warning: row.warning } : {}),
      docs: `docs/settings.md#${schema.docAnchor}`,
    };
  });
}

/** settingsHelp as text. Short (one line per setting) for the whole list; full for one setting. */
export function formatSettingsHelp(entries, { full = false } = {}) {
  if (!full) {
    return [
      'Settings (hub config help <key> for one in full; hub config get|set|unset <key>; the same through the hub_settings_* tools):',
      ...entries.map((e) => `  ${e.key}${e.protection ? ' [protection]' : ''}${e.kept.startsWith('shared') ? ' [shared]' : ''}: ${e.description}`),
    ].join('\n');
  }
  return entries.map((e) => [
    e.key,
    `  What it does: ${e.description}${e.help ? ` ${e.help}` : ''}`,
    `  Allowed: ${e.allowed}`,
    `  Default: ${fmtValue(e.default)}`,
    `  Now: ${fmtValue(e.value)} (${e.source || 'default'})${e.lastChanged ? `, last changed by ${e.lastChanged.by}${e.lastChanged.askedBy ? ` (asked by ${e.lastChanged.askedBy})` : ''}${e.lastChanged.at ? ` on ${new Date(e.lastChanged.at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}` : ''}`,
    `  Kept: ${e.kept}`,
    `  Who can change it: ${e.whoCanChange}`,
    `  Example: ${e.example}`,
    ...(e.warning ? [`  Warning: ${e.warning}`] : []),
    `  More: ${e.docs}`,
  ].join('\n')).join('\n\n');
}
