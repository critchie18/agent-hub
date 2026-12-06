# AH-0166 · Native runners and credential-file handling

## Goal

Keep vendor credentials inside the vendor CLI and run Agent Hub jobs through unmodified, vendor-installed CLIs on the user's own computer. See [Antigravity terms §6](https://antigravity.google/terms/) and [Claude Code credential rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).

## Changes

- Remove credential-file reads and content heuristics from the sign-in guard. Keep metadata checks for symlinks, shared paths, ownership, and permissions where supported. Treat those findings as signs of unsafe storage. Use only supported, non-interactive vendor status commands for sign-in evidence, and expose only classified status and fixed diagnostic reasons. Keep credentials out of Hub-injected environment variables, logs, notes, and MCP responses.
- Resolve each runner as it will be executed and check its canonical path against vendor installation locations before unattended dispatch or probes. Define configurable locations in `~/.agent-hub/config.json` for supported installations outside defaults. Have `hub doctor` warn about user wrappers, unexpected scripts, and unverified locations without running them. Validate vendor-shipped launchers against their documented layout and use the same checked executable for invocation. Path and file-type checks provide diagnostic evidence about the installation.
- Update README, `hub help signin`, and the AH-0013 automated-loop docs. Explain that Hub gives Antigravity whole tasks as a subagent and that raw model calls from another agent loop must never be relayed through Antigravity, Claude Code, Codex, Grok Build, or Muse Code.

## Out of scope

Vendor installation or sign-in changes, cryptographic binary attestation, new authentication or inference transports, and changes to task routing beyond runner eligibility.

## Verification

- Use synthetic credential files and assert that Hub never opens them, that changing their contents has no effect, and that symlink, shared-path, ownership, and mode diagnostics still work where supported. Verify subscription, API-key, signed-out, unknown, and CI/cloud behavior with stubbed status output and assert that raw output stays out of diagnostics.
- Use fixture executables to cover PATH shadowing, symlink targets, wrapper scripts, supported vendor launchers, and configured install roots. Verify that Doctor reports the problem and that dispatch and probes skip rejected candidates.
- Run `npm test` and the existing PR checks with fixtures and without subscription sign-ins.
