# AH-0219 live job cap on pvm-ai

PRs #267 and #285 shipped the runtime to main. [PR #401](https://github.com/critchie18/agent-hub/pull/401) changes tests and documentation only. Its rollout is a check of the installed runtime. No database migration or online Hub update is needed.

## Prepare

Wait for independent review, green CI, Casey's merge and Casey's recorded `hub task approve AH-0219 deploy`. Work as the operator on pvm-ai in the registered Agent Hub project. Use the operator's Hub and normal Hub home. For a human operator set `agent=user`. An assigned AI sets its own Hub name, for example `agent=codex`.

```sh
hub task show AH-0219 --agent "$agent"
hub loop status --json
hub status
hub doctor
hub config get jobs.runAs
hub config get agents.codex.maxParallel
systemctl status agent-hub agent-hub-broker --no-pager
```

Record JSON fields `loop` and `paused` separately, even when the loop is off. If paused, inspect only `pausedReason` in `~/.agent-hub/config.json` and confirm its origin against task notes before considering a resume. Record service states, active jobs and `jobs.runAs` (empty for single-user mode, `hub-ai` for separate accounts).

**Hold live checks for separate accounts** until `hub task show AH-0312 --agent "$agent"` confirms cross-user counting is verified for the installed version. The operator's Linux scan can miss jobs owned by other users after a lease ends. Keep the loop off while unresolved.

Check that no other computer runs the loop, participating AIs have cap 1 and doctor reports neither counting switch disabled. Stop on remote activity, unknown occupancy, an invalid setting or an unrelated pause. Leave subscriptions, unattended permissions and caps alone.

## Check the installation

Find the operator checkout in the service's ExecStart line with `systemctl cat agent-hub` (directory above bin). In that checkout run the following.

```sh
git fetch origin main
git rev-parse HEAD
cat /opt/agent-hub/.hub-commit
cat ~/.agent-hub/server-services-commit
git status --short
git diff --name-only HEAD origin/main -- src/jobs.js src/dispatch.js src/supervisor-launch.js src/supervisor.js src/delegate.js src/cli.js scripts/hub-job
git diff --name-only "$(cat /opt/agent-hub/.hub-commit)" origin/main -- src/jobs.js src/dispatch.js src/supervisor-launch.js src/supervisor.js src/delegate.js src/cli.js scripts/hub-job
```

Record all three revisions. Require HEAD, the installed copy and the service restart marker to agree. A missing or stale marker can mean services still run older code. Proceed without reinstalling only if the revisions agree, the checkout is clean, both diffs are empty and every command succeeds. For differences, inspect the diffs against the [spec](../specs/AH-0219-live-job-cap.md). If the required implementation is missing or versions cannot be verified, keep the loop off and record the mismatch. Use the approved server update process (`bash install.sh --server` from the operator's reviewed main checkout) under separate approval for the additional changes. It refreshes the operator and root-owned copies. Repeat preflight before continuing.

## Observe real work

Use an approved loop window with ordinary queued work. If enabling the loop is outside approval, leave it off and report live checks pending. In the project run `hub loop on` only if needed. Do not launch extra paid jobs. In another operator terminal repeat these samples through a phase change and the next launch.

```sh
date -Is
hub status
ps -eo user:24,pid,ppid,pgid,sid,etime,args --forest
sudo journalctl -u agent-hub -u agent-hub-broker --since '5 minutes ago' --no-pager
```

In separate-account mode, locate the operator's `supervisor.js` and brokered `hub mcp`, the root-owned `sudo -n -u hub-ai /usr/local/libexec/hub-job` (its PID is the runner PID in `hub status`), and the `hub-ai` wrapper and AI runner started via `setsid`. Follow PPIDs to the actual AI session leader. In single-user mode look for the operator's direct runner without sudo.

- Match task IDs and timestamps with dispatch records and the job log named in its run record. Check supervisor and runner leaders each have PID = PGID = SID in distinct sessions. Include an MCP-triggered launch and verify the launching client exits while the runner continues.
- Watch a Codex task move to review while its runner remains. Expect one occupied slot marked lingering. Even with another eligible Codex task queued, no second Codex session starts until the first tree exits. Confirm the stale entry clears and the next eligible job can start. Check every AI for overlap, counting each tree once.
- If an independent leftover `codex-linux-sandbox` exists, run `hub doctor`. Expect its PID, unregistered status and no new Codex launch until it exits. Never create or kill a leftover for this check.

Record times, task IDs, PIDs, session IDs and outcomes in `hub task note AH-0219 "observations" --agent "$agent"`. Omit raw arguments and private logs. Mark missing scenarios pending and continue at the next approved opportunity. CI alone cannot establish live acceptance.

## Restore or stop

After success or a pending observation, run `hub loop off` if originally off. Verify original states with `hub loop status --json` and check `hub status`. Leave pending checks open. Once all live checks pass, record the deployment and then request completion through the normal review gate.

```sh
hub deployed AH-0219 "Verified live job limits on pvm-ai at recorded revisions" --agent "$agent"
hub done AH-0219 --agent "$agent" --summary "Verified live job limits and restored original states on pvm-ai"
```

On overlap, chaining or unreliable counts, immediately run `hub pause "AH-0219 live job check failed"` and `hub loop off`. Verify `loop: false` and `paused: true` with `hub loop status --json` and monitor existing jobs to completion. Preserve registers and logs. Do not disable counting, delete reservations or kill processes. Replace the sample details with your observations and return the task to dev.

```sh
hub task note AH-0219 "Failure, time, affected tasks, PIDs and three revisions" --agent "$agent"
hub task phase AH-0219 dev --agent "$agent" --note "Live acceptance failed. See failure note. Starts paused."
```

Leave starts paused until the fault is resolved and a retry approved. Confirm `pausedReason` in `~/.agent-hub/config.json` still matches `AH-0219 live job check failed`. Use `hub resume` only to lift this incident's pause after checking other projects are safe to resume. There is no binary rollback for #401. Revert its docs/tests if necessary through a reviewed revert PR for Casey to merge. Rolling back the runtime to lease-only counting would reintroduce overlap.
