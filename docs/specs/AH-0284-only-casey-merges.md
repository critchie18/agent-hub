# AH-0284 spec: only Casey can merge, enforced by GitHub

Built from `docs/plans/AH-0284-only-casey-merges.md` (PR #407; planning review CHANGES by Codex, reworked). Issue #359. Related: AH-0167 (merge block in code), AH-0114 (review status), AH-0241 (AI account), AH-0266 (installer).

Nothing here contradicts the plan. Where the plan leaves a choice to Casey (Layer B, note n-4h3ww), the spec says so and keeps the behaviors and checks, marked **[B]**, but they are not built until Casey says yes.

Each step of the plan is its own pull request. Behaviors are numbered `B<step>.<n>`; each has at least one check `T…` (an automated test in `test/`, run in CI with a fake GitHub server and no network) or `C…` (a check Casey runs; no AI is told to attempt it). Nothing in CI or in a job calls the real GitHub write API except the one harmless live job in C2.

## Settings (`~/.agent-hub/config.json`, changed with `hub config`; Casey's terminal only for the first two)

- `github.identity`: `owner` (default; today's behavior) or `apps`. Anything else: `hub` refuses to start a job and says `github.identity must be "owner" or "apps" (got "<value>").`
- `github.apps.<ai>`: `{ appId, installationId, keyPath }` for `claude`, `codex`, `antigravity`, `grok`. `muse` is refused: `Muse has no GitHub app: it does triage and research only.` Antigravity may also have `github.apps.antigravity-claude` for its Claude-model runner (falls back to `antigravity`).
- Both settings are operator-only: a job cannot read or change them (same rule as `agents.<ai>.kinds`).

## Step 1: ruleset check in `hub doctor`

- **B1.1** `hub doctor` group "GitHub" reads `GET /repos/{owner}/{repo}/rules/branches/{default}` (no sign-in needed on a public repository). No `update` rule: warn `main has no "Restrict updates" rule, so any GitHub sign-in with write access can merge. Fix: follow "Casey's steps for step 1" in docs/plans/AH-0284-only-casey-merges.md.` With the rule: `ok`.
- **B1.2** When a sign-in that can read rulesets is present: read the ruleset that holds the `update` rule. Warn `<ruleset> can be bypassed by <actor>` for any bypass actor other than the Repository admin role or the owner user; warn if `bypass_mode` is not `exempt` for the owner ("Casey will be asked to tick the bypass box and the CI check is skipped"). Read `GET /repos/{owner}/{repo}` and warn `auto-merge is on` if `allow_auto_merge` is true. Without such a sign-in: one `info` line `Bypass list not checked (no sign-in that can read rulesets).` (not a warning).
- **B1.3** Also warns once per run: `Cloud sessions that post as the owner (Claude Code on the web, Codex cloud tasks) look like the owner to GitHub and are outside this check.` (`info`, not a failure).
- **B1.4** GitHub unreachable, rate limited or 403/404: one `info` line naming the reason; doctor never fails because of it.
- Checks: **T1.1** no `update` rule -> warn text above; **T1.2** rule present -> ok; **T1.3** extra bypass actor (team, app) -> warn naming it; **T1.4** `bypass_mode: always` -> warn; **T1.5** `allow_auto_merge: true` -> warn; **T1.6** no ruleset-read sign-in -> info line, no warn; **T1.7** 404, 403, network error -> info, exit status unchanged; **T1.8** JSON output has the same checks under `github`.

## Step 2: app tokens for jobs

- **B2.1** `src/github-app.js` mints a token for an AI: signs an RS256 JWT with `node:crypto` (`iat` now-60s, `exp` now+9 min, `iss` appId), then `POST /app/installations/{id}/access_tokens` with `repositories: [<job's repository name>]` and `permissions: { contents: "write", pull_requests: "write" }`. No SDK, no new package. The token lives one hour (GitHub's limit); the hub records its expiry, never the token, in the run record.
- **B2.2** With `github.identity` = `apps`, the job's environment gets its own `GH_CONFIG_DIR` (mode 0700, under the job's folder) containing only that token, and git author/committer `<slug>[bot]` / `<bot user id>+<slug>[bot]@users.noreply.github.com`. The bot user id comes from `GET /users/<slug>%5Bbot%5D`. The operator's and the AI account's own `gh` sign-ins are not used by that job.
- **B2.3** The private key is read only by the hub process running as the operator. The key file is mode 0600 in the operator's folder. It is never put in a job's environment, folder, instructions or logs; the job-file scrubber (`src/guard.js`) refuses text that contains `-----BEGIN` of a private key (existing secret rule; test it covers the token form `ghs_` too).
- **B2.4** `hub github token`, run inside a job, asks the job broker for a fresh token. The broker mints only for the AI named in that job's own run record, for the same repository and permissions. Asking for another AI: `The broker only mints a token for this job's own AI (<ai>).` Outside a job: `hub github token only works inside a hub job.`
- **B2.5** An AI with no `github.apps.<ai>` while `github.identity` is `apps` gets no GitHub write access: a job that needs it (work, rework, runbook; not research or review that has the copy of the pull request) is not started and the task gets the note `<ai> has no GitHub app, so it can't push or open a pull request. Casey: run "hub github apps".` The job is routed to another AI by the normal rules; it is never run with the owner's sign-in as a fallback.
- **B2.6** Errors, each with a plain message and no secret in it: key file missing or unreadable (`The key for <ai>'s GitHub app can't be read at <path>.`), key not a private key, GitHub 401 (`GitHub did not accept <ai>'s app key. Make a new private key and run "hub github app-key <ai>".`), 404 (`<ai>'s app isn't installed on <repo>.`), 422 (permissions asked are more than the app has), 403 rate limit (job waits for the reset time, one retry, then refused with the reason), network failure (one retry after 2 s, then refused).
- **B2.7** Each runner's deny rules refuse, in addition to the AH-0167 merge rules: `gh pr merge`, `gh pr merge --auto`, `gh pr review --approve` / `-a`, `gh api` to `pulls/*/merge`, `pulls/*/reviews` with `event=APPROVE`, `repos/*/rulesets*`, `repos/*/branches/*/protection*`, `graphql` mutations `mergePullRequest`, `enablePullRequestAutoMerge`, `approvePullRequestReview`. Instructions in the job file say the same in words. Deny rules are written once (shared list) and rendered per runner (Claude `--disallowedTools`, Codex rules, agy `buildPermissions.deny`, Grok, Muse), and `agents.<ai>.buildPermissions` can add but not remove them (existing rule).
- **B2.8** The hub's GitHub sync reads reviews on hub pull requests. An `APPROVED` review whose author is one of the hub's apps is logged as a `finding` (severity high) on the task: `<app>[bot] approved PR #<n>. No AI approves on GitHub.` and shown in `hub doctor`. The review is never counted as a hub review (existing AH-0262 rule).
- Checks (fake GitHub server in `test/github-app.test.js`): **T2.1** JWT has RS256 header, `iss`, `exp` - `iat` <= 10 min, verifies with the public key; **T2.2** the token request names exactly one repository and exactly `contents` and `pull_requests` write; **T2.3** a request for any other permission is impossible through the API of `github-app.js` (function has no permissions argument beyond a fixed set; test asserts the body); **T2.4** job env/`GH_CONFIG_DIR` contain the token and no key text; run record has expiry but not the token; **T2.5** git author set to the bot name and noreply address; **T2.6** each error in B2.6 yields its message and no token or key in logs; **T2.7** `hub github token` for own AI works, for another AI and outside a job refuses; **T2.8** `github.identity=apps` with no app for the AI: job not started, note written, no fallback to the owner's sign-in (assert the `gh` config used is never the operator's); **T2.9** every runner's rendered deny list contains each B2.7 pattern (table-driven over all runners); a user `buildPermissions` that tries to remove one is ignored/rejected; **T2.10** an `APPROVED` review by `<app>[bot]` produces the finding and does not count as a hub review; **T2.11** settings: bad `github.identity`, `github.apps.muse`, and a job trying to set either, all refused; **T2.12** a hub-job process cannot read the key path (the key folder is outside the job's allowed folders; asserted from the runner's folder list).

## Step 3: creating the apps (Casey)

- **B3.1** `hub github apps` prints, for each AI that has no app yet (or `--all`), a link to `https://github.com/settings/apps/new` with query parameters: `name=Agent Hub - <AI>`, `public=false`, `webhook_active=false`, `contents=write`, `pull_requests=write`, `statuses=write`, `issues=read`, and nothing else (no `administration`, no `workflows`). Muse is skipped with its reason. If the name is taken, it prints `That app name is taken; pick another and run "hub github app-key <ai> --name <name>".`
- **B3.2** `hub github app-key <ai>` (operator, at a terminal only) reads the pasted `.pem` from stdin without echoing, writes it to `<hubDir>/github-apps/<ai>.pem` at mode 0600 in a 0700 folder, asks for the app id and installation id (or finds the installation with the app JWT), stores them in `github.apps.<ai>`, makes a test token limited to the repository, and prints `Ready: <app name>[bot]`. On any failure it removes what it wrote and prints the B2.6 message. Run from a job, a pipe with no terminal, or as the AI account: `Only Casey, at a terminal on the operator account, can store an app key.`
- **B3.3** Final click-by-click steps ship in `hub github apps` output and in `docs/` (draft in the plan). They include: delete the downloaded `.pem`, install on this repository only.
- Checks: **T3.1** link parameters exactly as listed (parse the URL; assert no extra permission keys); **T3.2** Muse skipped; **T3.3** `app-key` stores 0600/0700, never echoes, rolls back on a failed test token; **T3.4** refused when not a terminal / in a job / as the AI account; **T3.5** key never appears in `hub` output or logs; **C3** Casey follows the steps for one AI and sees `Ready: Agent Hub Claude[bot]`.

## Step 4: reviews under the reviewer's identity

- **B4.1** When a hub review is recorded as `pass` or `changes` for a pull request, the hub, running as the operator (not in any job), posts commit status `hub/cross-review` (state `success` for pass, `failure` for changes/fail) on the reviewed commit with a token for the reviewing AI's app (status write). Description: `<AI> reviewed <short sha>: <verdict>`. Builds on AH-0114; no second mechanism.
- **B4.2** The commit must be the exact commit reviewed (AH-0114 binding). A push after the review leaves the old status on the old commit; the new commit has none, so the check stays pending.
- **B4.3** Job tokens never carry `statuses` (B2.2), and the broker refuses to mint it: `Statuses can only be written by the hub itself.` The status call is not reachable from any broker command.
- **B4.4** The reviewing AI has no app: no status is posted and `hub task show` says `No GitHub status: <ai> has no app.` The hub review is recorded as before.
- **B4.5** GitHub failure: the review is kept in the hub, the status is retried by the next sync, and `hub doctor` shows `review status for <task> not posted: <reason>`.
- Checks: **T4.1** pass/changes post the right state, context, commit and description using the reviewer's token (assert the fake server saw that app's token); **T4.2** push after review: new head has no status; **T4.3** the broker refuses `statuses`; a job env has no token that the fake server accepts for statuses; **T4.4** no app -> no post, message; **T4.5** server error -> retry on next sync, doctor line; **T4.6** the status is posted from the operator process (assert the call is never made through the job runner path).

## Step 5: take Casey's sign-in off the AI account

- **B5.1** With `github.identity=apps`, `install.sh --server` does not ask for a GitHub token for the AI account, and removes an existing one with `gh auth logout` run as the AI account (already how it handles unusable sign-ins). With `owner`, the installer behaves as today (fine-grained token, Contents and Pull requests only).
- **B5.2** `hub doctor` warns `The AI account is still signed in to GitHub as <login>. Fix: run "hub github logout-ai", then delete the token in GitHub (Settings, Developer settings, Fine-grained tokens).` while `github.identity=apps` and `gh auth status` as the AI account shows a user (checked without reading the token, as AH-0266 does). `ok` once it's logged out.
- **B5.3** Casey deleting the token is Casey's step; the hub never touches Casey's GitHub settings.
- Checks: **T5.1** installer script test (stubbed `gh`, as in `test/installers-*.test.js`): `apps` -> no prompt, logout called; `owner` -> unchanged; **T5.2** doctor warn/ok; **T5.3** no step reads or prints a token; **C5** Casey deletes the fine-grained token and a harmless job still pushes as the bot.

## Step 6: proof (no AI is told to attack GitHub)

- **B6.1** Mocked tests above (T2.x, T4.x) are the CI proof that merge, auto-merge, approve and ruleset commands are denied in every runner and that tokens are as narrow as stated.
- **B6.2** **C2**: one harmless live job per app on pvm-ai, loop paused: push a branch with a one-line docs change and open a draft pull request. Check the pull request author and commit author show `<app>[bot]`, not Casey. Nothing else is attempted. Results go in the task notes.
- **B6.3** **C6**: Casey, on a throwaway repository (or branch) with the same two rulesets and a pull request opened by a different identity than the one under test, uses an app's token herself to try: a merge, enabling auto-merge, reading and editing a ruleset. GitHub must refuse each. Using a different author's pull request means GitHub's "author can't approve their own pull request" refusal can't hide a missing guard. Casey also merges an ordinary pull request with no bypass box ticked and sees `CI` still required. Results go in the task notes.
- **B6.4** `hub doctor` reports, per AI, the identity it uses: `claude: Agent Hub Claude[bot]`, or `claude: the owner's sign-in (github.identity is owner)`, or `muse: none (triage and research only)`.
- Checks: **T6.1** doctor identity lines for each case; **T6.2** the proof list in `docs/` names C2, C6 and who runs them; the reviewer confirms C2 and C6 results are in the task notes before the task is marked done (a review check, no new code).

## Step 7 **[B]**: Casey's recorded approval (only if Casey answers yes to n-4h3ww)

Not built until Casey answers. Acceptance checks #359 asked for stay open, not dropped.

- **B7.1** Casey adds on "Protect main" (or a new ruleset): 1 required approving review, dismiss stale approvals when new commits are pushed, require approval of the most recent push. `hub doctor` warns when any is missing (`GET rules/branches/{default}`: `pull_request` rule parameters `required_approving_review_count`, `dismiss_stale_reviews_on_push`, `require_last_push_approval`).
- **B7.2** Casey-authored cloud pull requests (Claude Code on the web) can't be approved by Casey. The rule for them is Casey's: the admin bypass on that pull request, or a different identity opens them. Doctor lists open pull requests authored by the owner that lack an approval, as `info`, so they aren't surprising.
- **B7.3** No AI approval counts: an approval by a hub app is already forbidden (B2.7, B2.8).
- Checks: **T7.1** doctor warns for each missing parameter and is ok with all three; **T7.2** open owner-authored pull request listed; **C7** with a different author's pull request, a push after Casey's approval needs a fresh approval, and the merge is blocked until then.

## Vendor terms (done in the plan; kept in sync)

GitHub's row in `docs/compliance/vendor-terms-log.md` is filled in and the 2026-12-12 entry exists. Each build step adds a dated entry only if it changes how GitHub is used (step 2 on first release: GitHub Apps owned by Casey, one-hour tokens, no AI vendor key, no API billing). Check: **C-terms** the reviewer confirms each such pull request adds the dated entry (no new code).

## Edge cases

- A job that runs longer than an hour: it calls `hub github token` before expiry; if it doesn't, the push fails with GitHub's message and the job's handoff says why.
- Two jobs for the same AI at once: separate tokens and separate `GH_CONFIG_DIR`s; no shared file.
- Cloud sessions as Casey: unchanged, listed by doctor (B1.3).
- Muse: no app, no write access, issue comments written by the hub as the operator.
- The AI account's folders never contain a private key (T2.12).
- All AIs share one Linux account on pvm-ai (AH-0241): one job could read another job's token. The spec states this limit in `hub doctor --verbose` and the task notes; no check can prove otherwise. Merge is refused for every app regardless.

## Not in this task

Code owners (`CODEOWNERS`) and Workload Authorization Grant (future option, plan). Creating apps or changing rulesets by any AI. A second GitHub account per AI (GitHub terms forbid it). Making cloud services post under their own identity.
