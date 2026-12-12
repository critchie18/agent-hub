# AH-0166 · Deploy native runner and sign-in checks

Apply per local Hub installation. No database migration or online Hub update is required.
Wait for independent runbook review, green CI on [PR #413](https://github.com/critchie18/agent-hub/pull/413),
Casey's merge and Casey's `hub task approve AH-0166 deploy`. Confirm approval with
`hub task show AH-0166`. Treat rollback as a deployment too.

## Update one computer first

1. As the local operator, record `hub version`, `hub status`, `hub daemon status`
   and the `paused` field from `hub loop status --json`. On Linux servers also
   record both states with `sudo systemctl is-active agent-hub-broker.service agent-hub.service`.
   If either unit is intentionally offline, defer the server install because it starts both. In the installer checkout (normally
   `~/agent-hub`), record `git rev-parse HEAD`. Check `git status -sb` for a clean
   main tracking origin/main. Stop on local changes or a different branch.
2. Run `hub pause`. Wait for active jobs to finish in `hub status`. Stop a
   manually started daemon with `hub daemon stop`. On Linux `--server` hosts with
   `jobs.runAs` (including pvm-ai), run
   `sudo systemctl stop agent-hub.service agent-hub-broker.service`.
   For other managed daemons use
   its service manager (Linux user service example, `systemctl --user stop agent-hub.service`).
   Close persistent Hub MCP clients so they reload the updated code.
3. Run `hub update` and `hub version`. Compare `git rev-parse HEAD` in the install
   checkout with the approved main revision. If the update fails or the revision
   differs, keep dispatch paused and investigate before starting services.

4. **Linux server only.** Keep dispatch paused. `hub update` updates only the
   operator checkout. From that checkout, rerun the installer as the operator
   with the existing AI account. It refreshes the root-owned installation and
   job wrapper and starts both system services. Run each command separately.

   ```bash
   bash ./install.sh --server
   git rev-parse HEAD
   sudo cat /opt/agent-hub/.hub-commit
   sudo test -r /opt/agent-hub/scripts/verify-runner.mjs
   sudo cmp scripts/hub-job /usr/local/libexec/hub-job
   sudo systemctl is-active agent-hub-broker.service agent-hub.service
   hub loop status --json
   ```

   Require both SHAs to match the approved main SHA, successful file checks,
   two `active` lines and `paused` set to true. On any failure pause again,
   stop both units as in step 2 and follow recovery below.
5. **Windows only.** For a custom npm global prefix, rerun `.\install.ps1`
   with that prefix configured or retain `NPM_CONFIG_PREFIX` or
   `agents.codex.installRoots` per [Native runner settings](../../README.md#native-runner-settings).
   Recheck the checkout revision and pause state after reinstalling.

## Verify before resuming

From the updated checkout with dependencies installed, run the synthetic checks
in a disposable home (Bash example). Existing Hub state can affect dispatch tests.

```bash
(
  tmp=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$tmp"' EXIT
  env -u HUB_HOME HOME="$tmp" node --test --test-name-pattern='AH-0166|auth metadata without reading credentials' test/unit.test.js
)
```

On Windows use PowerShell from the same checkout.

```powershell
$previous = $env:HUB_HOME
$tempHome = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
try {
    $env:HUB_HOME = $tempHome.FullName
    node --test --test-name-pattern='AH-0166|auth metadata without reading credentials' test/unit.test.js
    if ($LASTEXITCODE -ne 0) { throw 'Synthetic checks failed' }
} finally {
    $env:HUB_HOME = $previous
    Remove-Item -LiteralPath $tempHome.FullName -Recurse -Force
}
```

Expect six passes and zero failures. These cover metadata-only checks, first PATH
match, rejection before spawn, lease cleanup after a launcher swap, environment
filtering and redaction. Never introduce a wrapper into the live PATH to test this.

Back in the normal local account, run `hub doctor`. Check Headless sign-in for
each intended runner. Expect subscription sign-in and “hub may start unattended:
yes” for enabled runners. Leave intentionally disabled runners off. With `jobs.runAs`,
Headless sign-in directs you to **Server**. For each enabled `<Tool> as <user>`
expect `signed in (subscription); hub may start unattended: yes`. Diagnose failures
with `hub signin --user <ai-user>`, substituting the configured account.

- For a rejected launcher, put the official installation first on PATH and
  reinstall from the vendor if needed. For a custom location follow
  [Native runner settings](../../README.md#native-runner-settings). Restore
  the prior installRoots value if the change fails.
- For unsafe storage or failed sign-in, correct local ownership and permissions,
  remove API key variables from the launch environment and sign in locally with
  the official CLI. Never open, copy or log credential contents or raw probe output.
  Repeat Doctor after corrections. Keep dispatch paused on unexplained failures.

The server installer already restarted both units. On other hosts restart only previously running services (`hub daemon start` for manual startup
or `systemctl --user start agent-hub.service` for the Linux example). Reopen MCP
clients and confirm a read-only Hub search works. Check for a fresh heartbeat
with `hub daemon status` after one interval. Run `hub resume` only if previously
unpaused. Repeat on remaining approved hosts. Record revisions and check results
with `hub deployed AH-0166 "verified hosts and revisions" --agent user`, replacing the quoted
text with the actual outcome. An AI operator substitutes its own agent name for `user`.

## Undo a failed rollout

Pause and drain affected hosts again, stop services and close clients as above.
On Linux servers run `sudo systemctl stop agent-hub.service agent-hub-broker.service`
and verify both report `inactive` with the step 1 systemctl command.
Restore any changed PATH and installRoots settings. The previous implementation
can read credential files and launch unchecked commands. Keep it offline.
For a functional rollback, open a Hub repair task and PR restoring the affected
behavior while retaining the credential and launcher protections. Use the recorded
pre-update SHA as the comparison point. After independent review, passing CI,
Casey's merge and deployment approval, repeat the update and verification steps
on the corrected revision. If the checks still fail, leave dispatch paused and
record the affected host, revision and sanitized failure on the task.
