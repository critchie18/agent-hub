# AH-0258 · Installer gh step must not report a shadowed old gh as OK

## Goal

On Linux, after the `gh` step installs or upgrades the package-managed GitHub CLI (`/usr/bin/gh`), the installer must check that the `gh` first on PATH is that copy. If an older copy earlier on PATH (seen: image-provided `/usr/local/bin/gh` 2.103.0 over apt's 2.106.1) hides it, the step fails with a message naming both copies. It must not print `OK gh version <old>`.

## Evidence (what was checked)

- `install.sh` `t_gh` (line ~411): apt/dnf install only. Success is judged by `run_tool`, which runs `gh --version` through PATH. That is why a shadowing copy passes.
- Same class already handled twice: `grok_check_path` (AH-0146, `docs/plans/AH-0146-grok-unified.md`) and the Codex check in `t_codex` (`type -ap codex`, #378: more than one copy fails the step). Reuse that pattern.
- `tools.json` gh entry: Linux `builtin`, command `gh`. Windows uses winget, which has no `/usr/local/bin` equivalent; out of scope.
- Vendor terms (`docs/compliance/vendor-terms-log.md`): gh is not an AI subscription tool. The change only reads `type -ap gh` and `gh --version`. No sign-in, token, billing or vendor-CLI run mode changes. A dated log entry is still added when this ships, as the log asks for installer changes.

## Scope

1. In `t_gh`, after the package install succeeds, take the managed copy (`/usr/bin/gh`, installed by both apt and dnf) and list `type -ap gh` (deduplicated; compare with `readlink -f` so a link to the same file is not a shadow). Put the check in a helper (`gh_check_path`) like `grok_check_path`.
2. If the first copy on PATH is not the managed one: `warn` that another `gh` shadows it, `note` each copy with its `--version`, say which one the installer manages, and `return 1` so the step shows FAILED. Wording in the style of `t_codex`.
3. Never delete or rewrite the foreign copy: it may belong to the image or an admin. The person removes it or reorders PATH.
4. If the managed `/usr/bin/gh` is absent (`PM=none`, AI account), keep today's behaviour.
5. Test `test/installers-gh.test.js` (added to the `npm test` list), in the style of `installers-node.test.js`: run the helper in bash with fake `gh` scripts in temp dirs on an isolated PATH. Cases: single copy OK; shadowed by an older copy fails and names both; symlink to the same file OK; managed copy first with another later is OK.
6. README line and a dated vendor-terms-log entry ("no change to plans, sign-in or billing").

## Left out

The AI account path (`PM=none`), Windows/winget, other tools' PATH checks, auto-removal of the foreign copy.

## Steps and risks

Steps: helper and call in `t_gh`, tests, README and log entry, PR.
Risks: (a) a deliberate newer `/usr/local/bin/gh` of the person's own now fails the step. Acceptable: the message says how to resolve it, it matches the Codex rule, and a failed step does not stop later tools. (b) Tests must avoid real apt/sudo, so only the helper is run.

## Verdict

**Go.** Possible (small change on an existing pattern), within vendor terms (no AI tool, sign-in or billing involved), no business question needed.
