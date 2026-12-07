# AH-0166 · Native runners and credential-file handling

## Goal

Keep vendor credentials inside the vendor CLI and run Agent Hub jobs through unmodified vendor CLIs on the user's own computer. Follow the [Antigravity terms, section 6](https://antigravity.google/terms/) and [Claude Code credential rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).

## Changes

- In `src/signin-guard.js`, replace credential-content heuristics with metadata checks for symlinks, cloud-synced paths, ownership, and permissions where supported. Determine sign-in using supported non-interactive vendor status commands such as `claude auth status` and `codex login status`. Report classified status and fixed diagnostic reasons. Keep credential contents, raw status output, and secret values out of child environments supplied by Hub, logs, notes, and MCP responses.
- Use one verifier for Hub runtime vendor-CLI calls. Gate Doctor's AI apps version checks, Headless sign-in probes, and Setup plugin and sandbox probes in `src/doctor.js`. Gate `hub usage` and `readAllUsage` in `src/usage.js`, including the calls from dispatch and queue explanations before job selection. Gate CLI availability and pre-lease dispatch in `src/cli.js` and `src/dispatch.js`, and revalidate in `startJob` in `src/delegate.js` before spawn. Resolve PATH and platform extensions from the caller's environment, stop on a rejected PATH candidate, and invoke the exact verified absolute binary or fixed interpreter and verified entrypoint. Build an allowlisted child environment from that same caller context. Keep required local sign-in directories and OS runtime variables. Exclude `GH_TOKEN`, `GITHUB_TOKEN`, all vendor API keys and OAuth tokens, and shell or Node injection variables. Evaluate existing API-key and CI/cloud policy against the original environment before sanitizing it.
- Report invalid settings and rejected launchers as pre-lease blocks through `runnerConfigBlock`, `localRunnerBlock`, and `localRunnerAvailability`. Doctor shows `hub may start unattended: no (<reason>)` for the same block used by `hub agents`, `hub status`, `hub ask`, and `hub run`. Usage skips blocked probes. Preserve AH-0147's Doctor warning for unsafe credential-file metadata. Those metadata findings do not affect unattended eligibility or confirm sign-in.
- Add the optional array `agents.<agent>.installRoots` in `~/.agent-hub/config.json`, defaulting to an empty array. Entries add vendor-specific roots to the installer defaults and must still satisfy the same binary or launcher checks. Accept only explicit absolute directories dedicated to that vendor installation. Validate both the configured path and its canonical target. Reject relative paths, wildcards, filesystem or drive roots, whole home directories, broad shared directories, and cloud-synced paths. Report the invalid setting through Doctor and pre-lease availability checks.
- Update README settings, `hub help` settings in `src/cli.js`, `hub help signin` in `src/guides.js`, and both AH-0013 automated-loop documents in `docs/plans/` and `docs/specs/`. Document whole-task Antigravity delegation and the prohibition on relaying another agent loop's raw model calls through Antigravity, Claude Code, Codex, Grok Build, or Muse Code. Coordinate the research reference with AH-0162 / PR #181 and add a repository-relative link once `docs/research/terms-review-2026-12.md` lands.

### Vendor launcher layouts

Use `install.sh`, `install.ps1`, and `tools.json` as the compatibility baseline across Linux, macOS, and Windows where supported.

| Runner | Installer layouts to cover |
| --- | --- |
| Claude Code | Native `~/.local/bin/claude` and its versioned target under `~/.local/share/claude/versions/`, plus `%USERPROFILE%\.local\bin\claude.exe` on Windows. [Claude Code setup](https://code.claude.com/docs/en/setup) |
| Codex | npm's `node_modules/@openai/codex/bin/codex.js` launcher on Linux and macOS and `%APPDATA%\npm\codex.cmd` on Windows, as well as the standalone `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`. |
| Antigravity | Native `~/.local/bin/agy` on Linux and macOS and `agy.exe` in the vendor's Windows directories, including `%LOCALAPPDATA%\agy\bin` and `%ProgramFiles%\Google\antigravity-cli`. [Antigravity CLI troubleshooting](https://antigravity.google/docs/cli/troubleshooting/) |
| Grok Build | `${GROK_HOME:-~/.grok}/bin/grok` and Windows `bin\grok.exe` under the installer-selected Grok home. Validate the managed `agent-host` symlink or binary and the installer-supported download layout. |
| Muse Code | Native `~/.local/bin/muse` on Linux and the vendor `%LOCALAPPDATA%\Programs\muse\muse.cmd` launcher on Windows. Verify the Windows launcher and its packaged target together. |

A shared directory such as `~/.local/bin`, `/usr/local/bin`, or `%APPDATA%\npm` supplies no trust by itself. Accept a native executable only where the vendor layout permits it. For symlinks and vendor shims, resolve or strictly parse them without execution and require the canonical target to match the documented vendor package or install layout. Match only recognized vendor launcher forms and reject extra commands, arbitrary interpreter selection, and targets that escape the approved layout.

## Out of scope

Vendor installation and sign-in flows, cryptographic binary attestation, new authentication or inference transports, and routing changes beyond runner eligibility.

## Verification

- Replace the foreign-host and foreign-home JSON assertions in `test/unit.test.js` with a regression test that spies on `fs.readFileSync` and `fs.openSync` and proves `checkCopiedAuth` never opens credential files and ignores foreign JSON content. Retain symlink, `0644` mode, ownership, cloud-synced path, and secret-redaction tests. Exercise subscription, API key, signed-out, unknown, and CI/cloud cases with stubbed status output.
- Add fixtures for all supported launcher layouts, PATH shadowing, symlink escapes, unexpected wrappers, and invalid configured roots. Assert that Doctor's three probe groups, direct and queued usage, and job launch never spawn rejected candidates. Check that availability and Doctor agree, dispatch blocks before taking a lease, and allowed invocations receive the verified executable and sanitized environment across supported platforms.
- Adapt the existing `startJob` and usage fake-CLI script and `.cmd` fixtures, plus Doctor's injected `has` and `run` tests. Use realistic temporary vendor layouts and configured test roots for verifier coverage. Inject a verifier or spawn stub directly into unit tests that isolate callers, with explicit allow and deny cases. Provide no environment or configuration switch that bypasses the production verifier.
- Run `npm test` and the existing cross-platform PR checks with synthetic fixtures and without subscription sign-ins.
