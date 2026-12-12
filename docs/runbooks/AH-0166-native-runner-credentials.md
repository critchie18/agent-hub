# AH-0166 · Deploy native runner and sign-in checks

Apply per local Hub installation. No database migration or online Hub update is required.
Wait for independent runbook review, green CI on [PR #413](https://github.com/critchie18/agent-hub/pull/413),
Casey's merge and Casey's `hub task approve AH-0166 deploy`. Confirm approval with
`hub task show AH-0166`. Treat rollback as a deployment too.

## Update one computer first

1. As the local operator, record `hub version`, `hub status`, `hub daemon status`
   and whether dispatch was already paused. In the installer checkout (normally
   `~/agent-hub`), record `git rev-parse HEAD`. Check `git status -sb` for a clean
   main tracking origin/main. Stop on local changes or a different branch.
2. Run `hub pause`. Wait for active jobs to finish in `hub status`. Stop a
   manually started daemon with `hub daemon stop`. For a managed daemon use
   its service manager (Linux user service example, `systemctl --user stop agent-hub.service`).
   Close persistent Hub MCP clients so they reload the updated code.
3. Run `hub update` and `hub version`. Compare `git rev-parse HEAD` in the install
   checkout with the approved main revision. If the update fails or the revision
   differs, keep dispatch paused and investigate before starting services.

## Verify before resuming

From the updated checkout with dependencies installed, run the synthetic checks
in a disposable home (Bash example). Existing Hub state can affect dispatch tests.

```bash
HOME=$(mktemp -d) node --test --test-name-pattern='AH-0166|auth metadata without reading credentials' test/unit.test.js
```

Expect six passes and zero failures. These cover metadata-only checks, first PATH
match, rejection before spawn, lease cleanup after a launcher swap, environment
filtering and redaction. Never introduce a wrapper into the live PATH to test this.

Back in the normal local account, run `hub doctor`. Check Headless sign-in for
each intended runner. Expect subscription sign-in and “hub may start unattended:
yes” for enabled runners. Leave intentionally disabled runners off. For a
separate jobs account check the Server section and verify under that account.

- For a rejected launcher, put the official installation first on PATH and
  reinstall from the vendor if needed. For a custom location follow
  [Native runner settings](../../README.md#native-runner-settings). Restore
  the prior installRoots value if the change fails.
- For unsafe storage or failed sign-in, correct local ownership and permissions,
  remove API key variables from the launch environment and sign in locally with
  the official CLI. Never open, copy or log credential contents or raw probe output.
  Repeat Doctor after corrections. Keep dispatch paused on unexplained failures.

Restart only previously running services (`hub daemon start` for manual startup
or `systemctl --user start agent-hub.service` for the Linux example). Reopen MCP
clients and confirm a read-only Hub search works. Check for a fresh heartbeat
with `hub daemon status` after one interval. Run `hub resume` only if previously
unpaused. Repeat on remaining approved hosts. Record revisions and check results
with `hub deployed AH-0166 "verified hosts and revisions"`, replacing the quoted
text with the actual outcome.

## Undo a failed rollout

Pause and drain affected hosts again, stop services and close clients as above.
Restore any changed PATH and installRoots settings. The previous implementation
can read credential files and launch unchecked commands. Keep it offline.
For a functional rollback, open a Hub repair task and PR restoring the affected
behavior while retaining the credential and launcher protections. Use the recorded
pre-update SHA as the comparison point. After independent review, passing CI,
Casey's merge and deployment approval, repeat the update and verification steps
on the corrected revision. If the checks still fail, leave dispatch paused and
record the affected host, revision and sanitized failure on the task.
