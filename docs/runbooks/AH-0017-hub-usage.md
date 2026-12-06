# AH-0017 · Roll out and verify Hub usage reporting

[PR #16](https://github.com/critchie18/agent-hub/pull/16) introduced `hub usage` and the `hub_usage` MCP tool in merge commit `2d7113b`. Both read usage from the computer running Hub. Roll out the feature to local installations with `hub update`. The hosted MCP server omits this tool.

## Deploy

1. Wait for the runbook review and Hub deploy approval for AH-0017. Start with one computer and OS account that already uses Agent Hub and has at least one vendor CLI signed in through its own subscription.
2. Record `hub version --json` and the branch and full commit of the installed Hub checkout. The installer normally clones into `~/agent-hub` on Linux or `%USERPROFILE%\agent-hub` on Windows. For a custom installation, use its actual checkout path, such as the directory set through `AGENT_HUB_DIR` at install time. Confirm the checkout matches the commit reported by the active `hub`. Save or commit any local changes before updating.
3. Run `hub update` in that account. If it reports an agent setup failure, correct the reported issue and rerun `hub setup-agents`. Restart the local MCP client to refresh its tool list. Confirm the installed checkout includes the feature with `git merge-base --is-ancestor 2d7113b HEAD` from that checkout. Exit status zero means it does.
4. Complete the smoke checks below before repeating on the remaining computers and accounts. Keep each vendor CLI signed in locally. Run usage checks outside CI.

## Verify

Run these commands from the target account's normal terminal.

```sh
hub usage
hub usage codex --json
hub agents
```

- The full report includes Claude Code, OpenAI Codex, Grok Build, Antigravity, and Muse Code. A populated row shows percent used for each reported window, any known reset time in the computer's local time, and the age of the reading. The JSON example returns one row with `agent: "codex"`. Populated windows have numeric `usedPercent` values and ISO timestamps for known resets.
- Compare any `OUT in hub` row and its until time with `hub agents`. The agents command can also show local runner eligibility, such as a sign-in problem, while the usage command shows the shared Hub out/back state. If Hub reports it could not reach the database, rerun after restoring the normal Hub connection. JSON returns `hub: null` while that lookup is unavailable. Usage and Hub availability can be checked without changing an agent's out/back state.
- In a client connected to the local `agent-hub` MCP server, confirm `hub_usage` is listed and call it with `{"agents":["codex"]}`. Compare the single result to the CLI report. If the client has both local and hosted connections, select the local server.
- On the pilot computer, confirm at least one signed-in CLI reports a populated window. Compare that window with the vendor's own usage view. Small differences can come from rounding or a newer reading. Repeat with another available agent if Codex has no usage data in that account.

A row can be unavailable while the command and MCP tool are working. Use the reported reason and the corresponding local check.

| AI | Local check |
| --- | --- |
| Claude Code | Hub reads the snapshot written by Claude Code's configured Hub status line. Check `/usage` in Claude Code. A missing or stale snapshot can refresh during normal Claude Code use. |
| OpenAI Codex | Check that the native Codex CLI is on the same account's PATH and signed in. Hub reads rate limits through the local Codex app server. |
| Antigravity | Compare with `agy usage --json`. Hub converts remaining quota to used quota. |
| Muse Code | Compare with `muse usage --json`. Muse can have no usage numbers before the first use in a new window. |
| Grok Build | Hub's CLI check is best effort. On a route without account usage reporting, use `/usage` in Grok or the account's Settings → Usage view. |

## Roll back

1. Pause further rollout. If the problem affects only usage reporting, stop calling `hub usage` and `hub_usage` while investigating. These read-only entry points require no database rollback.
2. If an update disrupted other local Hub operations, pause scheduled updates and local Hub jobs on that account. In the installed Hub checkout, confirm the working tree is clean, then run `git switch --detach <pre-update-commit>` using the recorded full commit and run `npm ci` there. This restores the previous Hub revision for that account, including any other code changed by the update. If the pre-update commit already included AH-0017, this procedure only undoes the latest update.
3. Restart local MCP clients and any paused local Hub processes. Confirm `hub version --json` reports the recorded commit and `hub agents` can reach the database. If that revision predates AH-0017, the usage command and MCP tool should be absent. Keep updates paused while the checkout is pinned.
4. To resume rollout after a fix, switch back to the recorded branch, run `hub update`, and repeat verification. If AH-0017 itself needs to be removed from a newer shared revision, prepare a reviewed follow-up PR that accounts for later consumers of usage data. The local pin is temporary and leaves shared Git history intact.
