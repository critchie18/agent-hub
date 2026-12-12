# AH-0182: deploy the online hub automatically when a PR merges to main

**Verdict: GO**, with two points for Casey (recorded as questions; neither blocks writing the spec).

## Goal
When Casey merges to `main` and CI passes on that commit, a GitHub Actions workflow deploys the online hub (Cloud Run `agent-hub`, project `agent-hub-rsc`, `us-central1`). If the new revision fails its health check, traffic goes back to the previous revision and the workflow fails. No keys are stored, and no AI sign-in is used.

## Scope
- New `.github/workflows/deploy-online.yml`: trigger `workflow_run` of "Tests" (completed, success, branch main, event push), plus `workflow_dispatch` for a manual re-run. It deploys the commit CI tested (`head_sha`), not whatever main is later.
- Sign-in by Workload Identity Federation (OIDC, `id-token: write`, `google-github-actions/auth`, pinned in `actions.lock`). The pool's provider is limited to this repo and `refs/heads/main`. A dedicated deployer service account has only the roles needed to deploy, build, and act as the runtime and build accounts.
- Same settings as `hub online update`: reuse `deployArgs()` in `src/online.js` through a small script (for example `hub online deploy-args`) so the flags have one source and cannot drift (min 0, max 1, 512Mi, same runtime and build service accounts, `HUB_CLOUD=1,HUB_GITHUB=defer`).
- Commit in `/health`: the deploy sets an env var `HUB_COMMIT`, since the container has no `.git`. `/health` then returns `{ok, version, commit}`.
- Health check and rollback: record the serving revision before deploy; after it, GET `/health` with retries and require `ok`, the package version, and the commit. On failure, `gcloud run services update-traffic --to-revisions <previous>=100` and exit non-zero.
- Concurrency group so two deploys never overlap; no cancel in progress.
- Docs: README, `hub help`, a runbook for the one-time WIF setup (Casey runs it from the operator account) and a manual rollback.
- Registry cleanup: the "keep 5 newest images" policy lives in GCP, not in the repo. Add it to the setup steps (`gcloud artifacts repositories set-cleanup-policies`) so it is written down and repeatable; the workflow never changes it.

## Left out
- No deploy on pull requests, forks, or tags. No key files, no AI sign-in, no AI-triggered deploy. No change to who merges (only Casey).
- No change to Firestore data, the runtime service account, or the `hub online update` path (stays as the manual fallback).
- AH-0171 (web control page) is separate and depends on this.

## Rough steps
1. Spec; then the `src/online.js` helper and `HUB_COMMIT` in `/health`, with tests.
2. Workflow and `actions.lock` entries; a CI check that the workflow's flags match `deployArgs()`.
3. WIF setup commands (in `setupSteps` or a printout) and docs.
4. Casey does the one-time WIF setup; the first deploy runs after his next merge. Rollback is checked with a deliberate bad-health run on a test revision, only with Casey's OK.

## Checked
- `.github/workflows/test.yml`: job `CI` aggregates all jobs and runs on push to main, so `workflow_run` can gate on it. It already builds the Dockerfile and probes `/health`.
- `src/online.js` `deployArgs()`, `src/remote.js` `/health` (returns only `ok`, `version`, `you`), `Dockerfile` (no `.git`), `.gcloudignore`.
- `docs/compliance/vendor-terms-log.md`: the rows cover AI subscriptions. A GitHub Actions deploy with OIDC uses none of them and no API key, so "no subscription authentication in CI or the cloud" is kept. Nothing there covers Google Cloud or GitHub Actions deploys; the spec adds a dated log entry.
- Notes n-xqwrb (cloud sign-ins stay on the operator account) and n-b7d45 (deploys go live on their own once reviewed and CI is green).
- Not checked from this job: the live GCP project (cleanup policy, existing IAM). The spec/runbook step must confirm them from the operator account.

## Risks
- **Rules conflict (question):** project rules say Casey approves every deploy (`hub task approve <id> deploy`). Here the merge itself triggers the deploy. This is consistent only if Casey's merge counts as the approval (same shape as n-4h3ww). Fallback: a GitHub Environment that needs his approval before the deploy job runs.
- **Cloud sign-in rule (question):** n-xqwrb keeps cloud sign-ins on the operator account. WIF is a CI identity held by GitHub and Google, not the AI account, and no AI can trigger it (AIs cannot merge). Casey should confirm this fits his intent.
- A bad merge to main goes live; mitigated by CI gating, the health check and automatic rollback. Rollback covers code only: a Firestore data change is not undone.
- Too-wide WIF trust would let other branches or forks deploy: pin the provider condition to this repo and `refs/heads/main`.
- Cloud Build costs a little; the 5-image cleanup and max-instances 1 keep it inside the free tier. Deploys happen only on merges.
