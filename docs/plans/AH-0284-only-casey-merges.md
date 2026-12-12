# AH-0284 · Only Casey can merge, enforced by GitHub (issue #359)

## In short

Today GitHub can't tell an AI from Casey, because every AI signs in to GitHub as Casey. So GitHub lets any of them merge. The fix has two halves, and neither works alone:

1. **A GitHub rule that only Casey may change `main`.** Merging a pull request changes `main`, so this is the rule "only Casey merges", enforced by GitHub itself. Casey adds it in GitHub's settings (steps below). It is safe to add today: it changes nothing for Casey, and nothing else can merge today except through Casey's own sign-in.
2. **Each AI gets its own GitHub identity** (a free GitHub App that Casey owns, one per AI). Hub jobs on pvm-ai then push and open pull requests as `agent-hub-claude[bot]`, `agent-hub-codex[bot]` and so on, not as Casey. GitHub refuses a merge from any of them because of rule 1. Casey's own sign-in is then taken off the AI account.

What this doesn't cover, and can't from our side: vendor cloud services that post through their own GitHub connection as Casey (Claude Code on the web, Codex cloud). GitHub sees those as Casey. They stay limited by their own product rules and the hub's instructions, and the plan says how to tell them apart in the history.

## Where things stand (checked 2026-12-12)

- Repository: public, personal (owner `critchie18`), so rulesets are free (GitHub Free covers rulesets on public repositories, [available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)). On a personal repository the owner is the only admin.
- One ruleset, "Protect main" (id 28537313), on the default branch: no deletion, no force push, pull request required with **0** approvals, required check `CI`. Bypass: the Repository admin role, "for pull requests only".
- Repository settings: auto-merge off (`allow_auto_merge: false`).
- The last 60 pull requests were all opened as `critchie18`, whichever AI wrote them. Codex's reviews show as Codex's own bot.
- Hub jobs on pvm-ai run as the AI account (`hub-ai`, AH-0241). Its GitHub sign-in is a fine-grained token Casey made on Casey's own account (installer, AH-0266), so GitHub sees Casey.
- The hub's own merge block (AH-0167) is instructions plus per-runner deny rules. It is the hub checking itself.

## Restrict updates, and Casey's approval (open question)

Issue #359 asked for 1 approving review from Casey, dismissed on new commits, with approval of the latest push. The first version of this plan replaced that with GitHub's **Restrict updates** rule, and Casey has already created that ruleset ("Only Casey merges", id 29340504, 2026-12-12). Codex's review pointed out that nobody has said Casey is happy to drop the approval part. So that is now a question for Casey (note n-4h3ww on AH-0284), and this plan treats the two as separate layers:

- **Layer A, kept either way: Restrict updates** (live). It stops every identity but Casey from merging.
- **Layer B, only if Casey wants it: Casey's recorded approval** (step 7). Until Casey answers, step 7 is not built, and its acceptance checks stay open in the task rather than being dropped.

Why Restrict updates is the base, for three reasons:

1. **It enforces the actual rule.** "If selected, only users with bypass permissions can push to branches or tags whose name matches the pattern" ([available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)). A merge is a push to `main`. With only Casey allowed past it, no other identity can merge, approved or not. A required approval doesn't do that: once Casey approves, "anyone with write permissions" can merge, including an AI's app.
2. **Approval would block Casey-authored pull requests.** GitHub never lets a pull request's author approve it. Pull requests from Claude Code on the web and other cloud services are opened as Casey, so a required approval on them can't be given by Casey and would need the admin bypass on each. Step 7 therefore has to name how those are handled (Casey's answer decides: bypass, or a different identity opens them).
3. **It costs Casey no extra click.** Casey already looks at each pull request before merging. An approval step would add a click on every one.

Code-owner approval stays possible later, if Casey ever wants a second person or a recorded "approved" mark: add a `CODEOWNERS` file (`* @critchie18`) and turn on "Require review from Code Owners". Not part of this plan.

### Why two rulesets

GitHub's normal bypass ("Always allow" or "For pull requests only") makes the person tick "Merge without waiting for requirements to be met (bypass rules)" on every merge, and that also skips the `CI` check. People report exactly this with Restrict updates ([community discussion 113172](https://github.com/orgs/community/discussions/113172)). GitHub's **Exempt** bypass type "silently skips enforcement" and matches the old "Restrict who can push" behavior ([changelog, 2025-09-10](https://github.blog/changelog/2025-09-10-github-ruleset-exemptions-and-repository-insights-updates/)). But Exempt skips every rule in its ruleset. So:

- **"Protect main"** (existing, unchanged): pull request, `CI` check, no force push, no deletion. Applies to everyone, Casey included, as today.
- **"Only Casey merges"** (new): only Restrict updates, with Casey exempt. Applies to everyone else.

Casey's merges then look and work exactly as today, `CI` included. Everything that isn't Casey can't update `main` at all.

The existing "Protect main" ruleset also lists the Repository admin role as a bypass ("for pull requests only"). Casey is the only admin, so that is Casey alone, and it is deliberate: it is Casey's one route around a failing check. It stays as it is. `hub doctor` (step 1) warns if anyone else ever holds that role or a bypass on either ruleset.

## Choosing the AIs' GitHub identity

| Option | Says which AI did it | GitHub's terms | Cost | Merge blocked by "Only Casey merges" |
| --- | --- | --- | --- | --- |
| Casey's own account (today, incl. fine-grained token) | No | Fine | Free | **No**: it is Casey |
| One machine account shared by all AIs | No | "You may maintain no more than one free machine account in addition to your free Personal Account" ([ToS B.3](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)); a second free personal account per AI is not allowed | Free; needs its own email and 2FA | Yes |
| **One GitHub App per AI (chosen)** | Yes: `<slug>[bot]` | Apps are GitHub's own way to automate; they aren't accounts, so the one-free-account rule doesn't apply | Free; private to Casey (`public=false`) | Yes |

Why apps: they name the AI, they're free and inside GitHub's terms, their tokens last one hour ("The installation access token will expire after 1 hour") and can be cut down to one repository and fewer permissions per job ([installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)). The app's private key stays with the operator account, never the AI account.

Apps, one per tool that writes code: **Claude**, **Codex**, **Antigravity** (one app for both its Gemini and Claude runners by default, the model named in the commit's `Agent:` line; since Casey counts the two runners as separate companies for reviews, the setting is per runner and the Claude-model runner can get an app of its own), **Grok**. **Muse** gets none: it only does triage and research, and the hub writes issue comments for it as the operator. A setting maps each AI to its app (`github.apps.<ai>`), so Casey can start with fewer apps and add the rest later; an AI without an app gets no GitHub write access in hub jobs.

App permissions (repository): Contents read and write, Pull requests read and write, Commit statuses read and write (step 4), Issues read, Metadata read (always on). **Not** Administration (rulesets), **not** Workflows (as AH-0241 step 7 decided for the AI account's token), no account permissions, no webhook.

What an app can still do: push task branches, open and update pull requests, comment, set a commit status. It cannot merge (Restrict updates), turn on auto-merge (off for the repository, and a merge would be refused anyway), or change rulesets (no Administration permission).

GitHub would also let an app with Pull requests write post an approving review. That stays forbidden: the hub's rule that no AI approves a pull request on GitHub, and that reviews are recorded with `hub task review`, doesn't change with the new identities. Step 2 keeps it in every job's instructions and adds approving reviews to the job’s gh command guard and available runner deny rules alongside the merge commands (`gh pr review --approve`, `gh pr review -a`, and `gh api` calls to `pulls/*/reviews` with `event=APPROVE`, as AH-0167 step 3 does for merges). Because approvals then carry the app's name, the hub's GitHub sync also checks: an approving review from any of the hub's apps is reported in `hub doctor` and logged as a finding on the task. GitHub can't refuse the approval itself, since an app's review permission covers comments and approvals together.

Known limit: all AIs share one Linux account on pvm-ai (AH-0241, Casey's decision), so a job could read another running job's token. Identities therefore say which AI the hub *gave* the work to; they are not proof against a misbehaving AI pretending to be another. None of them can merge either way.

## How vendor cloud services show up

| Service | How it posts | Can we change it |
| --- | --- | --- |
| Claude Code on the web | As Casey (its GitHub connection acts for the signed-in person); pull request bodies carry a Claude Code link | No. Stays under Anthropic's product rules and the hub's instructions |
| Codex cloud reviews | `chatgpt-codex-connector[bot]`; review only | Already its own identity |
| Codex cloud tasks, Antigravity remote agents, Grok, Muse cloud | Not checked one by one. Pull request authors show only `critchie18`, so anything they pushed here went as Casey | Revisit each one if it's used to push here |

So after this plan GitHub stops every hub job from merging, and cloud sessions acting as Casey remain the one route GitHub can't tell apart. `hub doctor` lists it so it isn't forgotten.

## Steps

Each step is its own pull request, written by one AI and reviewed by an AI from a different company. Steps marked **Casey** are account actions only Casey can take; no AI changes rulesets or creates apps.

1. **Casey: add the "Only Casey merges" ruleset** (steps below). Safe now. *Code, same step:* `hub doctor` checks the default branch's rules (`GET /repos/{owner}/{repo}/rules/branches/{branch}`, readable by anyone) and warns when there's no `update` rule; with Casey's sign-in it also reads the bypass lists of all active rulesets covering the default branch and warns if anything but the Repository admin role (or Casey's user) may bypass it, or if auto-merge is on. Covers AH-0167 step 4's "diagnostic" check.
2. **Code: app tokens for jobs.** New settings `github.apps.<ai>` (app id, installation id, key path) and `github.identity` (`owner` today; `apps` once set up). With `apps`, the hub, running as the operator, makes a one-hour token for the job's AI, limited to the job's repository and the permissions above, using the app's private key (`node:crypto` RS256 signing and one REST call; no SDK, no new package). The job gets it in its own `GH_CONFIG_DIR`, plus `git` author `<slug>[bot]` / `<bot id>+<slug>[bot]@users.noreply.github.com`. Job tokens carry Contents and Pull requests only; the status permission (step 4) is used on the operator side, never handed to a job. Jobs that run past the hour get a fresh token through a new broker command, `hub github token`, which only mints for the AI of the job's own run. No AI ever holds the private key. An AI with no app gets no GitHub write access, and a job that needs it is refused before it starts, with the reason. Tests use a fake GitHub server.
3. **Casey: create the apps** (draft steps below; the final ones ship with step 2). `hub github apps` prints, for each AI, a link that fills in GitHub's "new app" form ([URL parameters](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-using-url-parameters)): name, `public=false`, `webhook_active=false`, the permissions above. Casey clicks Create, generates a private key, installs the app on this repository only, and runs `hub github app-key <ai>` on pvm-ai as the operator, pasting the key. The hub stores it at mode 600 in the operator's folder, checks it by making a token, and prints the bot name.
4. **Code: reviews under the reviewer's identity.** When the hub records pass (success), changes or fail (both failure), the hub, running as the operator (never inside a job), posts the `hub/cross-review` commit status on the reviewed commit with that reviewer's app token. A job never gets a token with status-write, so it can't publish its own result. So the pull request page shows which AI reviewed which commit. This is AH-0114's status, built on these identities, not a second mechanism.
5. **Code, then Casey: take Casey's sign-in off the AI account.** The installer stops asking for a fine-grained token for the AI account once `github.identity` is `apps`, and removes it with `gh auth logout` (it already does this for unusable sign-ins). `hub doctor` warns while the AI account still has a sign-in as Casey. Casey then deletes that token in GitHub (Settings, Developer settings, Fine-grained tokens).
6. **Proof, without asking any AI to attack GitHub.** No job is told to try a live merge, approval, auto-merge or ruleset edit. Instead:
   - *Mocked tests (CI):* the job’s gh command guard and available runner deny rules refuse merge, auto-merge, approve (`gh pr review --approve`/`-a`, `gh api` to `pulls/*/reviews` with `event=APPROVE`) and ruleset commands; a fake GitHub server checks that job tokens are asked for only Contents and Pull requests, and that the status write only happens on the operator side.
   - *One harmless live job per app on pvm-ai* (loop paused): push a branch and open a pull request, and check the bot shows as author. Nothing else is attempted.
   - *Casey-controlled check, run by Casey on a throwaway repository or branch:* Casey uses an app's token herself to try a merge, auto-merge and a ruleset read/edit, and verifies GitHub refuses both merge operations and the edit. [Ruleset metadata](https://docs.github.com/en/rest/repos/rules) may be readable. The pull request is opened by a different identity from the one tested, to cover an app acting on another author’s work. Casey merges a normal pull request with no bypass box. Results go in the task's notes.
7. **Only if Casey says yes to Layer B: Casey's recorded approval.** Casey adds 1 required approving review, dismiss stale approvals on new commits, and require approval of the most recent push. `hub doctor` then also checks for these. Casey-authored cloud pull requests (see above) are handled as Casey decides. Tests and acceptance checks for this layer come into scope then.

## Casey's steps for step 1 (can be done now)

On github.com, signed in as yourself:

1. Open https://github.com/critchie18/agent-hub/settings/rules
2. Click **New ruleset**, then **New branch ruleset**.
3. **Ruleset name:** `Only Casey merges`
4. **Enforcement status:** choose **Active**.
5. **Bypass list:** click **Add bypass**, tick **Repository admin**, click **Add selected**. Then click the **…** next to Repository admin and choose **Exempt**. (You are the only admin of this repository.)
6. **Target branches:** click **Add target**, choose **Include default branch**.
7. **Branch rules:** tick only **Restrict updates**. Untick everything else, including **Restrict deletions** and **Block force pushes** (they're already in "Protect main").
8. Click **Create**.

Leave "Protect main" as it is.

**Check it worked:** open any open pull request whose checks have passed. The green **Merge pull request** button should look as it did before, with no "bypass rules" box. If you see "Merging is blocked: the base branch does not allow updates", reopen the ruleset and check step 5 says **Exempt**, not "Always allow". If **Exempt** isn't offered, choose **Always allow** instead and tell me: you'd then tick a bypass box on each merge, and I'll change the plan.

## Draft of Casey's steps for step 3 (final version ships with step 2)

For each AI (Claude, Codex, Antigravity, Grok), on your own computer:

1. On pvm-ai, as srvadmin, run `hub github apps`. It prints one link per AI.
2. Open the link for one AI. The form is filled in. Scroll down and click **Create GitHub App**.
3. On the app's page, under **Private keys**, click **Generate a private key**. Your browser downloads a `.pem` file.
4. Click **Install App** on the left, then **Install** next to your account, choose **Only select repositories**, pick `agent-hub`, click **Install**.
5. On pvm-ai, as srvadmin, run `hub github app-key claude` (use the AI's name), and paste the whole `.pem` file when asked. It prints `Ready: agent-hub-claude[bot]`.
6. Delete the downloaded `.pem` from your computer.

## Vendor terms

GitHub's row in `docs/compliance/vendor-terms-log.md` is filled in by this plan. Using GitHub Apps owned by Casey is GitHub's documented way to automate; it isn't an AI vendor key and uses no AI API billing. GitHub's API terms apply to the apps' REST calls (normal rate limits; jobs make few calls). No AI's sign-in or billing changes.

## Later option, not now

Anthropic's Workload Authorization Grant (announced 2026-12-08) gives each agent its own short-lived credential. It's in beta, and Claude Managed Agents are API-billed, which the hub doesn't use. If it reaches the subscription products and GitHub accepts it, it could replace step 2's tokens for Claude jobs.

## Acceptance checks (issue #359, as changed above)

- A pull request opened by a hub job shows the AI's app as author, not Casey (step 6).
- Nothing but Casey can merge into `main`: an app token's merge is refused by GitHub (step 6, run by Casey). Casey's merges still need `CI`.
- *Open until Casey answers:* a pull request can't merge without Casey's approval, and a push after approval needs a fresh one (step 7). The plan does not drop these on its own.
- No AI identity can merge, turn on auto-merge or change rulesets (step 6). Approving on GitHub stays forbidden for every AI: refused by the job’s gh command guard, and any approval from a hub app is reported by `hub doctor` (steps 2 and 6).
- `hub doctor` reports each AI's GitHub identity and warns when `main` has no "Restrict updates" rule, when anything but Casey can bypass it, when auto-merge is on, or when the AI account still signs in as Casey (steps 1, 2, 5).
- GitHub's row in the vendor-terms log is filled in, with a dated entry (this plan).

## Related

AH-0167 (#171: this plan delivers its step 4 GitHub boundary), AH-0114 (#117: step 4 here), AH-0241 (separate AI account), AH-0266 (installer), AH-0262 (#319: which GitHub reviews count).
