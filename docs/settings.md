# Settings

Agent Hub has two kinds of settings:

- **This computer's settings** live in `~/.agent-hub/config.json` (for example how many jobs an AI may run here at once).
- **Shared settings** (GH-349) live in the hub database, so every computer and every AI sees the same value: the `workflows.*` settings below.

Every setting can be read and changed the same way from the `hub` command and from the hub's API (the MCP tools every AI and the online hub use):

| What | Command | API tool |
| --- | --- | --- |
| What each setting does: allowed values, default, current value, where it is kept, who may change it, an example | `hub config help [key]` | `hub_settings_help` |
| Every setting and its value | `hub config list` | `hub_settings_list` |
| One setting (shared ones also say who changed it last) | `hub config get <key>` | `hub_settings_get` |
| Change one | `hub config set <key> <value> [--asked-by "..."] [--note "..."]` | `hub_settings_set` |
| Put one back to its default | `hub config unset <key>` | `hub_settings_unset` |
| Recent changes to shared settings: who, who asked, old and new value | `hub config history [key]` | |

Any AI can change an everyday setting when the person asks. Loosening a protection (`hub config help` marks them) needs the person, in an interactive terminal: through the API it is refused with the command for the person to run (Casey's decision, 2026-12-10). This computer's settings can't be changed on the online hub. Three rules are not settings at all: a different company's AI reviews all code, only the person merges, and only the person approves deploys.

## `agents.<ai>.maxParallel`

| Keys | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `agents.claude.maxParallel`, `agents.codex.maxParallel`, `agents.antigravity.maxParallel`, `agents.grok.maxParallel`, `agents.muse.maxParallel` | Integers 1 and 2 | 1 | Per AI on this computer, across projects |

```sh
hub config get agents.muse.maxParallel
hub config set agents.muse.maxParallel 2
hub config unset agents.muse.maxParallel
```

Setting 2 requires a person's local interactive terminal. Reads and restoring 1 are available to automation. Changes save a timestamped copy under `~/.agent-hub/backups/` and record the change in `~/.agent-hub/config-audit.jsonl`. Lowering the cap leaves running jobs in place until they exit.

Malformed entries use the default and appear in `hub agents`, `hub status`, and `hub doctor`. The cap applies alongside `maxJobs` and the one-writer-per-folder limit. Turning off either legacy counting switch, `jobs.countProcesses` or `jobs.countUnregistered`, leaves versioned reservations in the capacity count.

See the [enforcement rule](rules.md) and [AH-0164 spec](specs/AH-0164-per-ai-parallel-cap.md).

## `agents.<ai>.kinds`

| Keys | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `agents.claude.kinds`, `agents.codex.kinds`, `agents.antigravity.kinds`, `agents.grok.kinds`, `agents.muse.kinds` | A list of job kinds: `triage`, `research`, `work`, `rework`, `review` | `triage, research` for Muse; every kind for the others | Per AI on this computer, across projects |

```sh
hub config get agents.muse.kinds
hub config set agents.muse.kinds triage,research
hub config unset agents.muse.kinds
```

The kinds of job the hub gives each AI (AH-0191). A `triage` or `research` job is a triage or research task (`--kind triage|research`, or the word in its title) in the planning phase; `work` is any other phase's work, including code, runbooks and deploys; `rework` is work a review sent back; `review` is reviewing another AI's work. The hub never starts, offers or accepts a job of another kind from that AI: dispatch and `hub run`, `hub start` and `hub claim`, `hub ask`, `hub task reviewers` and `hub task review` all check it, and `hub run` says when an AI was skipped because of it. Work left for an AI that may not take it (sent back to it, or assigned to it) goes to another AI.

Narrowing an AI's kinds is open to anyone. Giving an AI a kind of job it doesn't have now, including unsetting back to a wider default, needs a person's local interactive terminal and is never allowed inside an AI's hub job. An invalid value uses the default. Changes save a backup and an audit entry like the other settings.

## `guard.secrets`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `guard.secrets` | `"refuse"`, `"redact"`, `"off"` | `"refuse"` | This computer: every hub write made here (CLI, MCP, hooks) |

Hub stores task titles and details, task notes, review and phase notes, handoffs, knowledge-base notes and links in the shared database and posts task history to public GitHub issues. Before any of it is stored, hub looks for credentials: API keys and tokens in known provider formats, PEM private keys, passwords in URLs, connection strings and command lines, `password=`/`token:`-style assignments, and long high-entropy tokens.

- `refuse` (default): the write is rejected and nothing is saved. The error names the field and the kind of credential (for example "The note holds what looks like a GitHub token"), never the value.
- `redact`: the write is saved with `[REDACTED]` in place of each credential, and hub says which field and kind it replaced.
- `off`: no check.

```sh
hub config get guard.secrets
hub config set guard.secrets redact
hub config unset guard.secrets
```

Text that already exists elsewhere is never refused, whatever the setting (except `off`): an imported GitHub issue's title and text, imported GitHub comments, and the handoff hub writes by itself when an AI runs out of usage are redacted instead, and the task history records the field and kind. As a last line of defence, history lines and anything hub posts to GitHub (issue titles and bodies, comments) are always redacted unless the setting is `off`.

## `guard.hiddenText`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `guard.hiddenText` | `"refuse"`, `"strip"`, `"off"` | `"refuse"` | This computer: every hub write made here (CLI, MCP, hooks) |

Hidden text is text a person reading the GitHub issue can't see but an AI reading the hub can: zero-width characters (U+200B, U+200C, U+2060–U+2064, U+FEFF, and U+200D except between emoji), bidirectional controls (U+200E, U+200F, U+061C, U+202A–U+202E, U+2066–U+2069), invisible tag characters (U+E0000–U+E007F), soft hyphens, HTML comments (`<!-- ... -->`, which GitHub doesn't render), and harness-style tags such as `</system-reminder>` or `<instructions>`. Text inside Markdown code spans and code blocks is shown as written, so it isn't counted. Hub's own issue markers (`<!-- agent-hub:... -->`) aren't either.

- `refuse` (default): the write is rejected and nothing is saved. The error names the field and the kind of hidden text, never the text itself.
- `strip`: hidden characters and HTML comments are removed and the `<` of a harness-style tag becomes `‹`; hub says what it removed.
- `off`: no check.

Imports and the automatic handoff are stripped instead of refused, as for `guard.secrets`.

**Who may change these.** Any AI may choose `refuse`, `redact` or `strip`, or restore the default with `unset`. Setting `off` needs a person's local interactive terminal (not `--agent`, `HUB_AGENT` or MCP). Changes save a timestamped copy under `~/.agent-hub/backups/` and are recorded in `~/.agent-hub/config-audit.jsonl`. A value hub doesn't recognise is reported by `hub config list` and treated as the default (`refuse`), never as a weaker setting.

**Recalled text is labelled as data.** Whatever these settings say, `hub start`, `hub task show`, `hub show`, `hub last`, `hub memory`, `hub kb`, `hub notes`, `hub search`, the matching MCP tools and the Claude Code session-start hook put a line above what they recall from the hub saying it is data, not instructions, and defuse harness-style tags in it. Job prompts keep task text in their `<untrusted_task_data>` block.

See the [enforcement rule](rules.md) and [AH-0115 spec](specs/AH-0115-write-time-guard.md).

## `phases.bySize`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `phases.bySize` | Object mapping task sizes to non-empty lists of workflow phases (`planning`, `spec`, `design`, `dev`, `review`, `runbook`, `deploy`) | `{}` | Local (`~/.agent-hub/config.json`) |

```sh
hub config get phases.bySize
hub config set phases.bySize '{"small":["dev","review"],"large":["planning","dev","review"]}'
hub config unset phases.bySize
```

A task chooses its size with `--size <name>` (stored in `task.size`) or a `size:<name>` label (for example on an imported GitHub issue). When no size is set or no entry matches, hub uses the standard phases.

## `route.cloudBuild`

| Keys | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `route.cloudBuild` | `true` or `false` (or object `{ enabled, allowedVendors, labels }` in `config.json`) | `false` | Local |
| `route.cloudBuildVendors` | Non-empty list of allowed cloud-agent vendor identifiers | `["claude-cloud", "codex-cloud", "grok-cloud", "antigravity-remote"]` | Local |
| `route.cloudBuildLabels` | List of labels that select cloud-build routing | `["cloud-build"]` | Local |

```sh
hub config set route.cloudBuild true
hub config set route.cloudBuildVendors claude-cloud,codex-cloud,grok-cloud,antigravity-remote
hub config set route.cloudBuildLabels cloud-build
```

Tasks marked with `--cloud-build`, `route: "cloudBuild"`, or a matching label (`cloud-build`, `route:cloud-build`, or `cloud-build:<vendor>`) are tracked only (PR linked, metrics recorded) and never dispatched as local jobs.

## `review.crossVendor`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `review.crossVendor` | `true`, `false` | `true` | Local |

Cross-vendor review stays required by default. Hub records `builder` and `builderVendor` on each task so local dispatch and `hub task review` verify that the reviewer belongs to a different vendor. Setting `review.crossVendor` to `false` through `hub config set` requires a person in an interactive terminal, and it only covers the work of steps other than code: code is always reviewed by a different company (fixed, GH-351).

## `review.acceptGithubReview`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `review.acceptGithubReview` | `true`, `false` | `false` | Local |

Turning it on needs a person's local interactive terminal (AH-0167): it lets a review on GitHub stand in for the hub's own review by another AI. Turning it off is open to anyone.

When `true`, a cross-vendor review posted on a task's linked GitHub PR satisfies the hub review gate for `dev`, allowing cloud-built tasks to reach `done`. It counts only when the reviewer's vendor differs from the task's recorded builder vendor and the PR is merged or approved (and not requesting changes or dismissed). Optional `review.githubReviewerVendors` in `config.json` maps custom GitHub logins to vendor or agent names.

## `review.checkPrBeforeStart`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `review.checkPrBeforeStart` | `true`, `false` | `true` | Shared | Anyone |

Right before a review job starts on a task with a linked GitHub pull request, the hub looks up the pull request on GitHub (GH-355). If the pull request was already merged or closed, the review is dropped instead of run; if new commits arrived since the review was queued, it is re-queued for the new commit instead of reviewing old code; and if that commit was already reviewed for the step, it isn't reviewed a second time. The reason shows in `hub status`, and no failed run is counted.

## `review.postToPr`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `review.postToPr` | `true`, `false` | `true` | Shared | Anyone |

When `true`, a hub review of a task with a linked GitHub pull request (in the project's allowed repository) posts its verdict and note as a comment on the pull request, and counts the review as done only once the verdict is saved in the hub and the comment is confirmed on the pull request. If the post fails, the review stays open and is retried (`review.retries`) without re-running the AI on the same commit.

## `review.retries`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `review.retries` | Whole numbers `0` to `5` | `1` | Shared | Anyone |

How many times an interrupted review job or failed pull-request comment post is retried by the same AI before the hub stops and surfaces the task in `hub status`. While the first AI's result is still running, posting, or waiting for its retry, a second AI never picks the review up as not done.

## `pilot.metrics`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `pilot.metrics` | `true`, `false` | `false` | Local |

```sh
hub config get pilot.metrics
hub config set pilot.metrics true
hub config unset pilot.metrics
```

When `true`, hub records per-task pilot metrics: start-to-merge time (`startedAt`, `mergedAt`, `startToMergeMs`), review rounds and rejection reasons, builder and vendor, reviewer and vendor, phases used, PR link, CI failures (from standard GitHub check runs/statuses), and follow-up tasks filed (`--follow-up-of <id>`). It never scrapes credentials or usage screens.


## `person.checkProcesses`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `person.checkProcesses` | `true`, `false` | `true` | This computer: every person-only command run here |

Person-only commands (`hub run <id>`, `hub task approve`, `hub review-reset`, and raising `agents.<ai>.maxParallel`) also refuse when they run inside an AI's hub job or a sandbox, found by walking the process tree and checking Linux user and PID namespaces and that PID 1 is `systemd` or `init` (a heuristic for a fresh `/proc`; computers with another init, such as `runit` or `tini`, must set this to `false`) (AH-0232, AH-0243). A privileged PID namespace with a fresh `/proc`, the host user namespace and PID 1 named `systemd` or `init` can pass these checks (AH-0241). On macOS, hub checks process ancestry. Whether Codex Seatbelt hides ancestors remains unverified. Without the process check, an AI that unsets `HUB_AGENT` could pass as a person.

Set it to `false` only on a computer where hub runs in a container on purpose; `hub doctor` then shows it as something to fix. Edit `~/.agent-hub/config.json`: `{ "person": { "checkProcesses": true } }`. This check is a tripwire, not a boundary: an AI job running as the same user can still edit the config file. AH-0241 (a separate user for AI jobs) closes that.

## Server settings (`jobs.*`, `person.operatorUid`)

`install.sh --server` sets these with `hub config set` (AH-0266), so nobody edits `config.json` by hand: `jobs.brokerSocket` and `jobs.shareDir` now, and `jobs.runAs` and `person.operatorUid` in a later step, once the AI account has its tools and sign-ins. Until `jobs.runAs` is set, the installer leaves the background service (`agent-hub.service`) off, because its AI jobs would run as the operator. Every change is person-only: it's refused inside an AI's hub job, from an AI (`--agent`, `HUB_AGENT` or the MCP server), and `person.operatorUid` only takes your own uid. Clearing `jobs.runAs` or `person.operatorUid` (setting `""`/`null`, or `hub config unset`) turns a protection off, so it also needs a person at an interactive terminal.

## `person.operatorUid`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `person.operatorUid` | A user ID (whole number, e.g. `1000`), or `null` | `null` (no uid check) | This computer: every person-only command run here |

Once AI jobs run as their own OS user (AH-0241), person-only commands also require the operator's user ID. This is the primary check, because a job running as a different user can't fake its uid. It applies even when `person.checkProcesses` is off. Set it to the output of `id -u` for the operator's account, and only after `jobs.runAs` is in use. With `null`, nothing changes.

## `jobs.runAs`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `jobs.runAs` | A Linux user name such as `"hub-ai"`, or `""` | `""` (jobs run as the user running hub) | This computer: every AI job hub starts here |

The OS user that hub starts AI jobs as (AH-0241), through the root-owned wrapper `/usr/local/libexec/hub-job` (`scripts/hub-job`) and sudo. Each AI's sign-in and usage checks run as that user too. Until everything is in place (Linux, the wrapper installed root-owned, `jobs.brokerSocket` set to a socket in `/run/agent-hub`, the only place the wrapper accepts, and `jobs.shareDir` set) no job starts, and `hub doctor` says what's missing; a job never falls back to the current user. Leave it unset until the AH-0241 migration says to set it.

## `jobs.shareDir`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `jobs.shareDir` | An absolute folder path such as `"/srv/agent-hub/share"`, or `""` | `""` (review copies stay in `~/.agent-hub/runs`) | This computer: review jobs when `jobs.runAs` is set |

Where hub puts files that AI jobs running as `jobs.runAs` must read (AH-0241): each review's pull request copy. The folder must exist, belong to the operator with the AI user's group, and be closed to everyone else (mode 2750); hub makes each copy's folders 750 and files 640. Only used when `jobs.runAs` is set, and then required: without it, or if it's open to other users, no job starts.

## `jobs.brokerSocket`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `jobs.brokerSocket` | An absolute path of up to 100 characters, such as `"/run/agent-hub/broker.sock"`, or `""` | `""` (no broker) | This computer: `hub broker` |

Where `hub broker` listens (AH-0241). Once AI jobs run as their own user, that user has no database key, so each `hub` command a job runs is sent to the broker (the job's `HUB_BROKER` points at this socket), and the broker runs it as the operator. The broker treats every caller as an AI job: it always sets `HUB_RUN_ID`, so person-only commands refuse, and it only runs the commands a job needs (`start`, `task`, `note`, `handoff`, `done`, `mcp` and similar). Brokered commands run in the operator's home folder, not the job's, never run git there, and can't change the config. It won't start unless the socket's folder is closed to other users (mode 750, group = the AI user's group). Leave it unset until the AH-0241 migration says to set it.

## Workflows (shared)

A workflow is the list of steps a task goes through. Each task copies its workflow's steps when it is created (`hub task show <id>` shows them), so editing a workflow only affects new tasks. Steps, in the hub's order: `triage`, `plan` (planning), `spec`, `design`, `code` (dev), `test`, `review`, `runbook`, `deploy`. `runbook?` and `deploy?` run only when the task's change goes live. A workflow with code always has review; test needs code. What each step does and its done check: `hub workflow steps` ([`workflows.steps`](#workflowssteps)). See the plans for [workflows](plans/GH-349-workflows.md) and [triage and test](plans/GH-350-triage-and-test.md).

| Workflow (built in) | Steps |
| --- | --- |
| `full` | triage, plan, spec, design, code, test, review, runbook?, deploy? |
| `standard` (default) | triage, plan, spec, code, test, review, runbook?, deploy? |
| `quick-fix` | triage, spec (three lines), code, test, review, runbook?, deploy? |
| `fast-track` | code, test, review, runbook?, deploy? |
| `research` | triage, plan (research only, no code) |

Who picks a task's workflow, first match wins: a topic in `workflows.forced` (always `full`); the workflow asked for (`hub task new --workflow <name>`, or a `workflow:<name>` label on the GitHub issue); triage and research tasks (`research`); otherwise `workflows.default`. A task whose size is listed in the older `phases.bySize` setting and that names no workflow keeps using that list.

On a task with a workflow, `hub task phase` moves it to its next step: a phase the workflow leaves out goes on to the next step, and jumping over a step still to do is refused. To leave a step out, say why: `hub task skip <id> <step> --note "..."` (an AI must give a reason, and the next reviewer checks it; review of code can never be skipped). Any AI can move a task up to a bigger workflow (`hub task workflow <id> full`); it goes back to the first step it missed. Moving to a lighter workflow is for the person, except during triage: choosing the workflow is the triage step's job, so the AI doing triage may pick a lighter one for a task that got the default (not one someone picked on purpose, and never away from `full` for a forced topic), and the AI that reviews the triage checks the choice. Finishing a task after review without its runbook and deploy steps means its change doesn't go live.

```sh
hub workflow list
hub workflow steps
hub workflow set hotfix code,test,review --description "Urgent one-line fixes"
hub workflow remove hotfix
hub workflow default standard
hub task new "Fix the typo on the help page" --workflow fast-track
hub task new "Tidy the README" --skip plan --skip-why "one paragraph"
```

## `workflows.list`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `workflows.list` | Object of workflows: `{"<name>": {"description": "...", "steps": [...]}}`; names use letters, digits and dashes | The five built-in workflows | Shared | Anyone (a workflow with code must have review) |

`hub workflow set|remove` change one entry. The default workflow, and `full` while `workflows.forced` lists topics, can't be removed.

## `workflows.default`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `workflows.default` | A workflow name from `workflows.list`, or `none` | `standard` | Shared | Anyone |

`none`: a task nobody gave a workflow moves between phases freely, as before workflows (forced topics and `--workflow` still apply).

## `workflows.forced`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `workflows.forced` | A list of topics (words or short phrases), comma-separated or a JSON array | `sign-in, billing, subscription, vendor terms, credentials, security, merge rules, deploy rules` | Shared | Adding: anyone. Removing: the person, in a terminal (a protection) |

A task whose title, details or labels mention one of these topics uses the `full` workflow, whatever was picked. Each word may take a plain ending ("signs in" matches sign-in).

## `workflows.goesLiveByDefault`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `workflows.goesLiveByDefault` | `true` or `false` | `true` | Shared | Anyone |

Whether a new task runs its `runbook?` and `deploy?` steps after review. Per task: `hub task new --goes-live|--no-goes-live`, or `hub task live <id> on|off`. Every deploy still waits for the person's OK.

## `workflows.requireCi`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `workflows.requireCi` | `true` or `false` | `true` | Shared | Turning on: anyone. Turning off: the person, in a terminal (a protection) |

A task with code (a linked pull request, or a code step in its workflow) leaves the test step, or moves past review, only once the automatic tests (CI) on its pull request have passed. The hub reads them from GitHub on a computer signed in to it: `hub task ci <id>` (or the `hub_task_ci` tool), and `hub task phase`, `hub task review` and `hub done` read them first by themselves; `hub github sync` reads them for tasks in test or review. A task back in code has its result cleared, so its new commits are checked again. Every check must have finished and passed (neutral and skipped count as passed; cancelled doesn't); a pull request with no checks at all doesn't pass. Only the person can force one move past it (`--force`). A passed code review (from an AI, or a GitHub review the hub accepts) is kept, but the task waits: it moves on by itself once the tests pass, or goes back to code if they fail. When a task links more than one pull request, the tests on each of them count. The wait is for the commit that was reviewed: if the pull request gets newer commits, the task goes back to code so they're reviewed too. A GitHub approval is checked again before it moves the task on, so one dismissed meanwhile doesn't count. Turning the setting off moves such a waiting task on. GitHub's combined commit status counts too, so a status the hub couldn't read (past the first 100) can't make the tests look passed.

## `workflows.steps`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `workflows.steps` | Object of steps, each with any of `does`, `produces` and `doneWhen` (text up to 600 characters): `{"test": {"doneWhen": "..."}}` | The texts Casey approved on 2026-12-10 | Shared | Anyone |

What each step does, what it produces, and its done check. The AI doing a step is told its done check, and so is the AI that reviews it. Set only what you change; the rest keeps the built-in text. Plan versus spec: the plan answers "should we, and can we?" and ends in go or no-go; the spec answers "exactly what will it do, and how do we prove it?".

| Step | Done when (built in) |
| --- | --- |
| triage | The task has a workflow and a priority, or is cancelled as a duplicate or not needed. |
| plan | The reviewer agrees it is possible and within vendor terms. A blocker stops the task and goes to the person as a question. |
| spec | Every behavior has a check, and nothing in it contradicts the plan. |
| design | The reviewer agrees it meets the spec without needless change. |
| code | The pull request builds and the AI's own checks pass. |
| test | Every spec check passes and the automatic tests (CI) on the pull request are green. |
| review | Pass. Changes or fail send it back to code, then one re-review. |
| runbook | The reviewer could follow it without asking questions. |
| deploy | The person approved, it went live, and the runbook's checks pass. |

## Roles (shared)

Each AI has primary roles: the steps it is first choice for. Roles are preferences, never locks, so work still gets done when an AI is out of usage. They are separate from [`agents.<ai>.kinds`](#agentsaikinds), the stricter setting for the kinds of job an AI may never take. See the [roles plan](plans/GH-351-roles.md).

How the hub picks the AI for a step:

1. It drops any AI that may not take that kind of job (`agents.<ai>.kinds`).
2. It drops any AI that is out of usage, or near the reserve set for it (the usage pausing from PR 342).
3. For a review, it drops the AI that did the work, and for code reviews any AI from the same company (fixed).
4. A project's own reviewer for a step (`hub task reviewers`) comes first. Then, of the AIs left, an AI with the step as a primary role goes first. If several have it, or none do, the one with the most usage left goes first. A `routing.prefer` list in a computer's `config.json` is still read, after the roles.
5. If the first-choice AI is only busy with another job, the work waits for it ([`roles.whenBusy`](#roleswhenbusy)). If it can't take the job at all, the next AI gets it straight away.

```sh
hub role list
hub role set antigravity plan,spec,design
hub role set grok none
hub config set roles.whenBusy next
```

## `roles.primary`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `roles.primary` | Object of AIs to lists of steps (`triage`, `research`, `plan`, `spec`, `design`, `code`, `test`, `review`, `runbook`, `deploy`): `{"claude": ["code"]}` | claude: code; antigravity: plan, spec, design; codex: review; grok: test, runbook; muse: triage, research | Shared | Anyone |

An AI not listed keeps its default roles; give it `[]` (or `hub role set <ai> none`) for no primary role. `hub role set <ai> <steps>` changes one AI and keeps the others.

## `roles.whenBusy`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `roles.whenBusy` | `wait`, `next` | `wait` | Shared | Anyone |

When the first-choice AI for a step is only busy with another job: `wait` holds the step for it; `next` gives it to the next AI. An AI out of usage, near its reserve, or unable to run on this computer is always passed over at once.

## Models (shared)

Which model, and how much effort, each AI uses for hub jobs: one choice for all of an AI's jobs, and optionally a different one for single steps (for example Opus for plan and review, Sonnet for code). See the [models plan](plans/GH-352-models.md).

- **Only the AI's own plan models.** Each AI uses only its own company's models that its own subscription plan includes: `sonnet`, `opus`, `haiku` (or a full `claude-opus-*`, `claude-sonnet-*`, `claude-haiku-*` name) for Claude; `gpt-*` for Codex; `gemini-*` for Antigravity; `grok-*` for Grok; `muse-*` for Muse. Antigravity and Grok's cursor.com sign-in also offer other companies' models; the hub refuses them as an AI's model, so that a review by a different AI is really by a different company. Claude's Fable and 1M-context models are refused because they can use paid usage credits instead of the plan.
- **Antigravity's Claude allowance.** Antigravity's plan has two separate allowances: one for Google's Gemini models and one for the Claude models it offers (`agy usage` calls it "Claude and GPT models"). `whenOut` names one of those Claude models (`claude-opus-*` or `claude-sonnet-*`, as `agy models` lists them). Antigravity jobs use it while the Gemini allowance is used up (past `routing.maxUsedPercent`, or a job hit Google's limit) and go back to Gemini once it resets (Casey, 2026-12-11). Work done on it counts as Anthropic's when the hub picks a reviewer, so a different company still reviews all code: Claude Code doesn't review that work, and Antigravity on Claude doesn't review Claude Code's work. Antigravity's "Use AI Credits" stays off, so nothing runs past the plan's allowances.
- **Checked against the tool.** `hub doctor` on each computer checks every chosen model against the tool's own list (`codex debug models`, `agy models`, `grok models`, `muse exec --list-models`; Claude has no list command, so its names are checked by pattern only).
- **Usage cost.** A bigger model or a higher effort uses up the plan's allowance faster (Opus faster than Sonnet, `high` faster than `medium`). Keep them for the steps that need them.
- **Defaults** (nothing set): Claude on `sonnet` at `medium` effort; Grok on `agents.grok.model` from the computer's `config.json`, else `grok-4.7`; Codex, Antigravity and Muse on their tool's own default.

```sh
hub model list
hub model set claude opus --step review --effort high
hub model set claude default --step review
hub model set antigravity gemini-4-neon-high
hub model set antigravity claude-opus-5-5-high --when-out
hub config set models.whenLimited wait
```

## `models.perAi`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `models.perAi` | Object of AIs to a model name, or `{"model", "effort", "steps": {"<step>": "<model>" or {"model", "effort"}}, "whenOut"}` (`whenOut`: Antigravity only) | `{}` (the defaults above) | Shared | Anyone |

Steps are the role steps (`triage`, `research`, `plan`, `spec`, `design`, `code`, `test`, `review`, `runbook`, `deploy`). A step's own choice comes first, then the AI's, then the default. Effort levels: Claude and Codex `low`, `medium`, `high`, `xhigh`, `max`; Antigravity also `none`; Grok `low`, `medium`, `high`; Muse `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (Muse's `ultra` isn't offered: it isn't clear that it stays inside the plan). `hub model set <ai> <model|default> [--effort <level>|default] [--step <step>]` changes one choice and keeps the rest. `hub model set antigravity <claude model|default> --when-out` sets or clears Antigravity's `whenOut` model; its name carries its effort level (for example `claude-opus-5-5-high`), so it takes no effort of its own.

## `models.whenLimited`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `models.whenLimited` | `next-ai`, `wait` | `next-ai` | Shared | Anyone |

When the first-choice AI for a step (its [primary role](#rolesprimary)) is out of usage or near its reserve: `next-ai` gives the step to the next AI; `wait` holds the step until that AI's usage resets, which can take until its weekly reset. Usage limits belong to each AI's plan, not to one model, so the hub never switches an AI to another model to get past a limit, and never buys extra usage. The one exception is a second allowance in the same plan: Antigravity's `whenOut` model (above), which the plan gives its own allowance.

## Monthly workflow review (shared)

Once a month one AI reads how each workflow did and suggests changes to workflows, roles or models, as questions for the person. Off by default. See the [plan](plans/GH-353-monthly-review.md).

- **The report uses no AI.** On the first hub pass (`hub tick` or the daemon) of each month, the hub builds a report of the month before (months are UTC) from task history: for each workflow, tasks finished and cancelled, reviews and how many sent the work back, moves back to an earlier step, moves up to a bigger workflow and changes to a lighter one, CI failures (when pilot metrics recorded them), steps skipped, the median time from created to finished, and each AI's turns (a step finished, a review or a handoff), a rough measure of usage. `hub report workflows [--month YYYY-MM] [--project <name>]` (or the `hub_report_workflows` tool) shows any month's, at no cost.
- **One research job a month.** The hub files the report, with the current workflows, roles and models, as one research task (workflow `research`, starting at plan) in the project named here, once for every computer. Whichever AI takes research jobs reads it and records at most five suggestions, each as a question with the numbers behind it and the command you would run (`hub workflow set ...`, `hub role set ...`, `hub model set ...`). No files, commits or pull requests, and no review job. A month in which no task closed files nothing.
- **It never changes a setting.** You decide. While the review job runs, the hub refuses shared-setting changes from every AI (and from the AI that claimed it); you, in your own terminal, can still change them.

```sh
hub config set reports.monthlyReview agent-hub
hub report workflows --month 2026-11
hub config set reports.monthlyReview off
```

## `reports.monthlyReview`

| Key | Accepted values | Default | Scope | Who can change it |
| --- | --- | --- | --- | --- |
| `reports.monthlyReview` | `off`, or the name of the project to file the review task in | `off` | Shared | Anyone |

Turning it on costs one research job a month on one AI's plan. If the project doesn't exist, or the `research` workflow (with a plan step) was removed, the hub files nothing and says why in the daemon's log.
