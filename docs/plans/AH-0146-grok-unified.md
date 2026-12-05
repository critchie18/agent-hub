# AH-0146 · Keep Grok on the unified release feed

## Goal

Install or migrate Grok through Agent Hub and keep existing unified installs current on their selected channel. Follow the current vendor release instead of pinning a 2.x build.

## Changes

- In `tools.json`, point the shell and Windows entries at the [unified shell installer](https://x.ai/cli/unified/install.sh) and [unified PowerShell installer](https://x.ai/cli/unified/install.ps1). The vendor documents shell installation for Linux, WSL, and macOS and PowerShell for native Windows. The shell script handles Intel and Apple Silicon Macs subject to artifact availability. This does not extend the Linux Hub bootstrap to macOS. [Vendor install and platform documentation](https://docs.grok.com/build/agents-window/enterprise/deployment-patterns)
- Add Grok-specific handling in `install_generic` in `install.sh` and `Install-Generic` in `install.ps1`, inside the existing opt-out and result handling. For fresh and positively identified legacy installs, use the platform's unified script, which selects and persists the feed. The vendor also documents `grok update --channel unified` for migration, but local Grok 1.0.104 [stable] omits `--channel` from `grok update --help`. Use the unified scripts for a common route that avoids depending on that flag. [Vendor migration documentation](https://docs.grok.com/build/whats-new)
- Resolve the actual Grok binary and effective user config (including `GROK_HOME`). For an existing unified install with a verified unified channel, run the documented `grok update` in place and preserve its selected feed. If the binary or config gives conflicting or unknown channel evidence, report the Grok step as failed without running a migration or bare updater that could switch it to legacy. Block legacy installer URLs even when the catalog comes from a stale fallback. Re-resolve Grok after installation and verify the version and channel before reporting success. [Vendor update documentation](https://docs.grok.com/build/overview) · [Vendor config documentation](https://docs.grok.com/build/settings)
- Keep explicit and saved `--no-grok` ahead of all Grok commands. Preserve `AGENT_HUB_SKIP_LOGIN=1`. After successful installation or update, report explicit signed-out results separately from installation failures. Use a verified noninteractive, read-only status probe if available. Validate the unified behavior of `grok models`, which the Hub sign-in guard uses today. If status is inconclusive, say it could not be checked and give the user the first-launch sign-in instruction. Leave credential files and login/logout to the user. Update the installer section in `README.md` with this behavior. [Vendor CLI reference](https://docs.grok.com/build/cli/reference)

## Validation

- Add fixture tests for both installer paths under `test/` with temporary homes, fake Grok binaries, fake vendor responses, and fake channel config. Cover fresh install, legacy 1.0.104 migration, unified in-place update and rerun, channel retention, ambiguous config, stale catalog, PATH shadowing, explicit and persisted opt-out, skip-login, signed-out and inconclusive status, and update failure with later tools still running. Assert that the legacy endpoint, login/logout, and credential writes are never used.
- Update `.github/workflows/installers.yml` path filters for `tools.json` (#49) and the new tests. Exercise Grok logic in CI with fixtures only. Keep the live Grok installer, real updates, and subscription sign-in out of the CI path.

## Out of scope

Changes to Grok usage reporting (#148), routing and sign-in checks (#151), account migration, other tool installers, and macOS support for the full Hub bootstrap. Planning used vendor docs, installer source, and local CLI help. Live migration and unified sign-in-probe behavior remain unverified.
