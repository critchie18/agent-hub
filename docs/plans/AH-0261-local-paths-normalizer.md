# AH-0261 Plan: One normalizer for `localPathsIgnore` validation and matching

## Goal

Fix the normalization mismatch in `src/local-paths.js` left by PR #316 (AH-0216, commit `9ebadf8`). Today `localPathSettings()` collapses `.`/`..` segments via `path.posix.normalize` and unconditionally lowercases before checking `~/.agent-hub/runs`, while `ignored()` still compares raw `normalizePath()` output literally and case-sensitively.

That mismatch causes two side effects:
1. POSIX/Linux paths that only differ by case (for example `~/.Agent-Hub/Runs/specs/`, a distinct folder on Linux) are over-refused.
2. Ignore entries containing `..` or `.` outside `~/.agent-hub/runs` (for example `~/notes/a/../b.md`) are accepted by validation but never match in `ignored()`.

Using one shared normalizer across validation and matching keeps both sides in lockstep: any entry accepted by `localPathSettings()` is guaranteed unable to hide `~/.agent-hub/runs` in `ignored()`, and valid `..`/`.` entries outside `runs` actually match.

## Scope

- **`src/local-paths.js`**:
  - Consolidate path normalization into a single helper (updating `normalizePath(p)` itself or backing `normalizePath`, `localPathSettings`, `ignored`, and `oneComputerOnly` with one shared function) that:
    1. Strips `file://(localhost)?`, turns `\` into `/`, and strips the leading `/` before a Windows drive letter (`file:///C:/...`).
    2. Identifies Windows-form inputs (`%USERPROFILE%...`, drive-letter paths `[A-Za-z]:/...`, UNC paths `\\server\share...`, or inputs originally containing `\`).
    3. Collapses `.` and `..` segments safely:
       - Before rewriting absolute home roots (`/home/<user>`, `/Users/<user>`, `/root`, `[A-Za-z]:/Users/<user>`) to `~`, so paths like `/home/other/../box/.agent-hub/runs/specs/` collapse to `/home/box/.agent-hub/runs/specs/` and normalize to `~/.agent-hub/runs/specs/`.
       - Keeping `~` anchored when normalizing `~/...` (or `$HOME`/`${HOME}`/`%USERPROFILE%`), so `..` cannot pop `~` into a relative path like `box/.agent-hub/runs/specs/`.
       - Preserving drive-letter (`C:/...`) and UNC (`//server/share/...`) roots while collapsing segments after them.
    4. Folds case (`.toLowerCase()`) only for Windows-form inputs; preserves case for POSIX-form inputs.
  - Update `localPathSettings()` to use the single normalizer (removing its separate `path.posix.normalize` and unconditional `.toLowerCase()`), keep the existing covers-`runs` and inside-`runs` refusals, and refuse entries that climb above `~` (`~/..`, `~/../...`) so parent-traversal entries like `~/../box/.agent-hub/runs/specs/` cannot pass validation and match in `ignored()`.
  - Update `ignored()` (and keep `oneComputerOnly()`) on the same single normalizer.
- **`test/unit.test.js`**:
  - Add unit tests for `..`/`.` entries (both refused inside/covering `runs`, refused `~/..` escapes, and accepted entries outside `runs` like `~/notes/a/../b.md` matching `~/notes/b.md`, plus `~/.agent-hub/runs/..` vs `~/.agent-hub/runs/../`).
  - Add unit tests for Linux/POSIX case sensitivity (`~/.Agent-Hub/Runs/specs/` accepted and matches only `~/.Agent-Hub/Runs/specs/...`, never `~/.agent-hub/runs/specs/...`) alongside Windows-form case folding (`C:\Users\Box\.Agent-Hub\Runs\specs\`, `%USERPROFILE%\.Agent-Hub\Runs\specs\`, `~\.Agent-Hub\Runs\specs\` refused; `C:\Users\Casey\.Agent-Hub\Config.json` matches default `~/.agent-hub/config.json`).
- **Docs**:
  - Update `docs/specs/AH-0203-local-path-links.md` (and `README.md` if needed) to document segment normalization and Windows-form-only case folding.

## Out of scope

- Changing `PATH_RE` path detection, `tasks.localPaths` modes (`warn`/`refuse`/`off`), or `unreachableLinks` in `src/review-packet.js`.
- Host-OS-dependent validation (for example checking `process.platform` for macOS APFS case-insensitivity); normalization stays deterministic across machines based on path syntax.
- Changes to `src/store.js`, `src/cli.js`, `src/delegate.js`, `src/doctor.js`, or any AI runner/dispatch code.

## Rough steps

1. **Spec**: Specify exact Windows-form detection rules, segment-collapsing behavior for POSIX, tilde, drive-letter, and UNC paths, the `~/..` refusal rule/message, and the test matrix (in `docs/specs/AH-0261-local-paths-normalizer.md` or by amending `docs/specs/AH-0203-local-path-links.md`).
2. **Dev**: Refactor `src/local-paths.js` to use the single normalizer in `localPathSettings()`, `ignored()`, and `oneComputerOnly()`, add unit tests in `test/unit.test.js`, and update docs.
3. **Verify & review**: Run `npm test` and PR CI; complete cross-vendor review before Casey merges.

## Risks and mitigations

- **New `..` bypass if `~` is popped**: Today `~/../box/.agent-hub/runs/specs/` is harmless only because `ignored()` does not collapse `..`. Once `ignored()` uses the shared normalizer, naive `path.posix.normalize('~/../box/...')` would turn both the ignore entry and a task path into `box/.agent-hub/runs/specs/`, creating a real bypass. *Mitigation*: collapse segments before rewriting `/home/<user>` to `~`, keep `~` anchored on tilde paths, and refuse `~/..` / `~/../...` in `localPathSettings()`.
- **Mixed-case POSIX vs Windows cross-matching**: If a user configures a mixed-case POSIX entry like `~/Notes/Foo.md`, a Windows-form path `C:\Users\x\Notes\Foo.md` folds to `~/notes/foo.md` and will not match it. Lowercase paths (including the default `~/.agent-hub/config.json`) still match across all forms. *Mitigation*: document this behavior clearly and keep cross-platform tests for `~/.agent-hub/config.json`.
- **Callers of exported `normalizePath`**: All references in the repo were checked (`src/local-paths.js` and `test/unit.test.js` only); existing tests (`file:///C:/Users/x/a` -> `~/a`, `${HOME}\a` -> `~/a`) remain compatible.

## What was checked

- `src/local-paths.js` (full file): `normalizePath`, `ignored`, `localPathSettings`, `oneComputerOnly`, and `PATH_RE`.
- `test/unit.test.js` (lines 3761–3900): existing AH-0203, AH-0216, and AH-0223 unit tests.
- Repo-wide callers of `local-paths.js` and `normalizePath`: `src/store.js`, `src/cli.js`, `src/delegate.js`, `test/unit.test.js`, `test/firestore.test.js`.
- `docs/specs/AH-0203-local-path-links.md`, `README.md` (lines 776–801), PR #316 (`9ebadf8`), and GitHub issue #317.
- `docs/compliance/vendor-terms-log.md`: confirmed this change is purely internal Node.js path normalization and tests; it does not touch how any AI is run, signed in, or billed, stays strictly within all vendor terms, and needs no compliance log update.

## Verdict

**Go.** The fix is small, well-scoped, self-contained in `src/local-paths.js` and unit tests, within vendor terms, and has no blockers or open business questions.
