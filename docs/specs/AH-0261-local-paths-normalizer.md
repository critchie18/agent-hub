# AH-0261 spec: one normalizer for `localPathsIgnore` validation and matching

Built from `docs/plans/AH-0261-local-paths-normalizer.md` (planning review PASS, Codex, 2026-12-12, at `84a8b4a`, PR #422), incorporating the planning review's two spec requirements: capture Windows syntax before converting backslashes, and test nested home escapes such as `~/a/../../x`.

Follow-up to PR #316 (AH-0216, commit `9ebadf8`, issue #317). Amends `docs/specs/AH-0203-local-path-links.md`.

## Goal

Eliminate the normalization mismatch in `src/local-paths.js` so `localPathSettings()`, `ignored()`, and `oneComputerOnly()` all run through one shared normalizer (`normalizePath()`):
- Segment collapsing (`.`, `..`, redundant `/`) happens in one place, so accepted `..`/`.` entries outside `~/.agent-hub/runs` actually match in `ignored()`, and traversal paths into `~/.agent-hub/runs` are refused consistently.
- Case folding happens only for Windows-form inputs, so POSIX/Linux paths that differ only by case (such as `~/.Agent-Hub/Runs/specs/`) are accepted and match case-sensitively without ever hiding `~/.agent-hub/runs`.
- Entries that climb above `~` (`~/..`, `~/../...`, including nested escapes like `~/a/../../x`) are refused by `localPathSettings()`, preventing parent-traversal ignore entries from matching across users' home directories.

Normalization is deterministic across host operating systems: it inspects path syntax only and never consults `process.platform`.

## Shared normalizer (`normalizePath(p)` in `src/local-paths.js`)

`normalizePath(p)` executes the following steps in exact order:

1. **Coerce, trim, and strip `file://`**:
   - Convert with `String(p ?? '').trim()`. If empty (`''`), return `''` immediately (do not turn empty input into `'.'`).
   - Strip a leading `file://` (case-insensitive) plus optional `localhost` (case-insensitive): `/^file:\/\/(localhost)?/i`. If empty afterwards, return `''`.
2. **Capture Windows-form and UNC syntax BEFORE replacing `\` with `/`**:
   - `isUnc = /^\\\\[^\\/]+[\\/][^\\/]+/.test(s)` — matches a Windows UNC prefix `\\<server>\<share>` (optionally followed by `\` or `/` and more segments).
   - `isWindows` is `true` if any of the following hold on `s` (before backslash conversion):
     - `s.includes('\\')` (covers `C:\...`, `\\server\share\...`, `%USERPROFILE%\...`, `~\...`, `${HOME}\...`, `$HOME\...`, `file:///C:\...`, etc.);
     - `/^\/?[A-Za-z]:(?:[\\/]|$)/.test(s)` (covers forward-slash drive-letter paths `C:/...`, `C:`, `file:///C:/...`, `file://localhost/C:/...`, `file://C:/...`);
     - `/^%USERPROFILE%(?:[\\/]|$)/i.test(s)` (covers `%USERPROFILE%` alone or with forward slashes).
   - Forward-slash POSIX paths (`~/...`, `$HOME/...`, `${HOME}/...`, `/home/...`, `/Users/...`, `/root/...`, `/tmp/...`, `file:///home/...`) have `isWindows = false` and `isUnc = false`.
   - Forward-slash `//...` paths (such as `//home/box/.agent-hub/runs/specs/`) have `isUnc = false` so they normalize as POSIX paths and cannot bypass home-root rewriting.
3. **Convert separators and strip `file:///` drive-letter leading slash**:
   - Replace every `\` with `/`.
   - If `!isUnc && /^\/[A-Za-z]:(?:\/|$)/.test(s)`, strip the single leading `/` (`file:///C:/Users/x/a` -> `C:/Users/x/a`).
4. **Rewrite home-variable prefixes to `~`**:
   - `/^\$\{HOME\}(?=\/|$)/` -> `'~'`
   - `/^\$HOME(?=\/|$)/` -> `'~'`
   - `/^%USERPROFILE%(?=\/|$)/i` -> `'~'`
5. **Collapse `.`, `..`, and redundant `/` segments BEFORE rewriting absolute home roots**:
   Handled by five disjoint branches:
   - **UNC (`isUnc`)**: split into `root = '//' + server + '/' + share` and `rest` (everything after the share name, either `''` or starting with `'/'`).
     - If `rest === ''`, keep `root` (`'//server/share'`).
     - Otherwise, `s = root + path.posix.normalize(rest)`: `..` clamps at the share root (`\\server\share\..\other` -> `'//server/share/other'`), trailing `/` is preserved (`\\server\share\a\..\` -> `'//server/share/'`), and `\\server\share\a\..` collapses to `'//server/share/'`.
   - **Tilde-rooted (`s === '~'` or `s.startsWith('~/')`)**: keep `~` anchored so `..` can never pop `~` into a bare relative path.
     - If `s === '~'`, keep `'~'`.
     - Otherwise let `sub = s.slice(2).replace(/^\/+/, '')` (collapse any repeated slashes immediately after `~/`).
     - If `sub === ''`, result is `'~/'`.
     - Otherwise let `norm = path.posix.normalize(sub)`:
       - `norm === '.'` -> `'~'` (e.g. `'~/.'`, `'~/a/..'`);
       - `norm === './'` -> `'~/'` (e.g. `'~/./'`, `'~/a/../'`);
       - any other `norm` -> `'~/' + norm` (e.g. `'~/notes/a/../b.md'` -> `'~/notes/b.md'`, `'~/..'` -> `'~/..'`, `'~/../'` -> `'~/../'`, `'~/a/../../x'` -> `'~/../x'`, `'~/../box/.agent-hub/runs/specs/'` -> `'~/../box/.agent-hub/runs/specs/'`).
   - **Drive-letter (`/^[A-Za-z]:(?:\/|$)/.test(s)`)**: split into `drive = s.slice(0, 2)` and `rest = s.slice(2)`.
     - If `rest === ''`, keep `drive` (`'C:'`).
     - Otherwise `s = drive + path.posix.normalize(rest)`: `..` clamps at the drive root (`C:/..` -> `'C:/'`), trailing `/` is preserved (`C:/a/b/../` -> `'C:/a/'`), and `C:/Users/other/../Box/...` collapses to `'C:/Users/Box/...'`.
   - **POSIX absolute (`s.startsWith('/')`)**: `s = path.posix.normalize(s)`: collapses `.`, `..`, and redundant `/` (including leading `//`), clamps `..` at `'/'`, and preserves trailing `/` (`'/home/other/../box/.agent-hub/runs/specs/'` -> `'/home/box/.agent-hub/runs/specs/'`, `'//home/box/.agent-hub/runs/specs/'` -> `'/home/box/.agent-hub/runs/specs/'`).
   - **Other / relative**: `s = path.posix.normalize(s)` (`'docs/a/../B.md'` -> `'docs/B.md'`; Windows-form `'docs\\a\\..\\B.md'` -> `'docs/b.md'`).
6. **Rewrite absolute home roots to `~` (AFTER segment collapsing)**:
   - `/^\/(?:home|Users)\/[^/]+(?=\/|$)/` -> `'~'` (case-sensitive `/home/` and `/Users/`, matching POSIX conventions and existing behavior)
   - `/^\/root(?=\/|$)/` -> `'~'`
   - `/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/i` -> `'~'` (case-insensitive drive letter and `Users`)
   - Paths that climbed out of a home root in step 5 are not rewritten to `~`: e.g. `/home/box/..` becomes `'/home'`, `/root/..` becomes `'/'`, and `/home/box/../../root/.agent-hub/runs/x` becomes `'/root/.agent-hub/runs/x'` and then rewrites to `'~/.agent-hub/runs/x'`.
7. **Conditional case folding**:
   - If `isWindows`, return `s.toLowerCase()`.
   - Otherwise, return `s` with original case preserved.

### Edge-case summary for trailing slashes

`path.posix.normalize` preserves a trailing `/` when the input ends with `/` (including `/../` and `/./`), and omits it when the input ends with `..` or `.` without a trailing slash:
- `~/.agent-hub/runs/..` -> `'~/.agent-hub'` (exact file/name match only; does NOT end with `/`, so it cannot match `~/.agent-hub/runs` or children).
- `~/.agent-hub/runs/../` -> `'~/.agent-hub/'` (ends with `/`; covers `~/.agent-hub/runs`, so refused).
- `~/.agent-hub/runs/.` -> `'~/.agent-hub/runs'` (matches `RUNS_DIR`; refused).
- `~/.agent-hub/runs/./` -> `'~/.agent-hub/runs/'` (ends with `/`, covers `RUNS_PROBE`; refused).
- `~/.agent-hub/runs/specs/..` -> `'~/.agent-hub/runs'` (matches `RUNS_DIR`; refused).
- `~/a/..` -> `'~'` (matches `'~'`; refused).
- `~/a/../` -> `'~/'` (ends with `/`, covers `RUNS_PROBE`; refused).

## Settings validation (`localPathSettings(config)` in `src/local-paths.js`)

Existing validation for `tasks` (must be an object), `tasks.localPaths` (`"warn"`, `"refuse"`, `"off"`), and `tasks.localPathsIgnore` (must be an array of non-empty strings) is unchanged.

For each `entry` in `ignore`, compute `const e = normalizePath(entry)` (removing the old separate `path.posix.normalize` and unconditional `.toLowerCase()`). Check three refusal rules in order; every failure throws a `HubError` naming `tasks.localPathsIgnore` and quoting the original `"${entry}"`:

1. **Climbs above `~`** (`e === '~/..' || e.startsWith('~/../')`):
   - Refuses direct and nested parent traversals above `~`, including `~/..`, `~/../`, `~/../box/.agent-hub/runs/specs/`, `~/a/../../x`, `~/a/b/../../../x`, `$HOME/a/../../x`, `${HOME}/..`, `%USERPROFILE%\a\..\..\x`, `~\a\..\..\x`.
   - Exact error message:
     ```
     tasks.localPathsIgnore can't include "${entry}": it climbs above ~ with "..", which can resolve into another user's ~/.agent-hub/runs. Name specific paths under ~ or another folder without climbing above ~.
     ```
2. **Covers `~/.agent-hub/runs`** (`e === '~' || e === '/' || e === RUNS_DIR || (e.endsWith('/') && RUNS_PROBE.startsWith(e))`, where `RUNS_DIR = '~/.agent-hub/runs'` and `RUNS_PROBE = '~/.agent-hub/runs/x'`):
   - Exact error message (unchanged):
     ```
     tasks.localPathsIgnore can't include "${entry}": it covers ~/.agent-hub/runs, where hub's own run files live, which is the case this check exists for. Name specific files outside ~/.agent-hub/runs instead.
     ```
3. **Inside `~/.agent-hub/runs`** (`e.startsWith(`${RUNS_DIR}/`)`):
   - Exact error message (unchanged):
     ```
     tasks.localPathsIgnore can't include "${entry}": it is inside ~/.agent-hub/runs, where hub's own run files live, which is the case this check exists for. Put shared files in the repo or knowledge base instead.
     ```

When all entries pass, `localPathSettings(config)` returns `{ mode, ignore: [...ignore] }` with the original configured entry strings intact (matching existing behavior).

## Matching (`ignored(p, ignore)` in `src/local-paths.js`)

`ignored(p, ignore)` uses the exact same `normalizePath`:

```js
function ignored(p, ignore) {
  const n = normalizePath(p);
  return ignore.some((entry) => {
    const e = normalizePath(entry);
    return e.endsWith('/') ? n.startsWith(e) || `${n}/` === e : n === e;
  });
}
```

Behavior:
- **Exact entries** (normalized `e` does not end with `/`): match iff `n === e`.
- **Folder entries** (normalized `e` ends with `/`): match any path inside `e` (`n.startsWith(e)`) or the folder itself without trailing slash (`${n}/` === `e`).
- **Segment collapsing**: `~/notes/a/../b.md` normalizes to `~/notes/b.md` on both sides, matching `~/notes/b.md`, `/home/box/notes/b.md`, `~/notes/./b.md`, `~/notes/x/../b.md`, and `C:\Users\Casey\Notes\b.md`. Likewise `~/notes/a/../` normalizes to `~/notes/` and matches `~/notes/b.md` and `~/notes` (not `~/notes-other/b.md`).
- **POSIX case sensitivity**: `~/.Agent-Hub/Runs/specs/` preserves case, so it matches `~/.Agent-Hub/Runs/specs/x.md` and `/home/box/.Agent-Hub/Runs/specs/x.md`, and never matches `~/.agent-hub/runs/specs/x.md`, `/home/box/.agent-hub/runs/specs/x.md`, or `C:\Users\Box\.Agent-Hub\Runs\specs\x.md` (which folds to `~/.agent-hub/runs/specs/x.md`).
- **Windows-form case folding**: default `~/.agent-hub/config.json` matches `C:\Users\Casey\.Agent-Hub\Config.json`, `C:/Users/Casey/.Agent-Hub/Config.json`, `file:///C:/Users/Casey/.Agent-Hub/Config.json`, `%USERPROFILE%\.Agent-Hub\Config.json`, and `~\.Agent-Hub\Config.json`. Windows drive and UNC ignore entries fold case on both sides (`C:\Data\A\..\Keep\` matches `C:/data/keep/File.txt`; `\\Server\Share\A\..\Keep\` matches `\\server\share\keep\File.txt`).
- **Mixed-case POSIX ignore vs Windows task path (documented trade-off)**: a mixed-case POSIX entry like `~/Notes/Foo.md` stays `~/Notes/Foo.md`, while Windows-form `C:\Users\Casey\Notes\Foo.md` folds to `~/notes/foo.md` and will not match it. Lowercase entries (including the default `~/.agent-hub/config.json`) match across all forms.

## Security invariant (non-bypassability of `~/.agent-hub/runs`)

Because `localPathSettings()` and `ignored()` call the exact same `normalizePath()`:
1. No accepted entry `e` equals `'~/.agent-hub/runs'`, starts with `'~/.agent-hub/runs/'`, or is a trailing-slash prefix of `'~/.agent-hub/runs/x'` (`'~/'`, `'~/.agent-hub/'`, `'~/.agent-hub/runs/'`). Therefore no accepted entry can match any path `p` whose `normalizePath(p)` is `'~/.agent-hub/runs'` or starts with `'~/.agent-hub/runs/'` — including any Windows-form differently-cased runs path under a recognized home root (`[A-Za-z]:/Users/<user>`, `%USERPROFILE%`, `~\...`, `$HOME\...`, `${HOME}\...`, which rewrites to `~` and folds to `'~/.agent-hub/runs/...'`) and any absolute path using `..` or `//` to reach a recognized home root's `.agent-hub/runs/...`. By contrast, a Windows path outside any recognized home root such as `C:\Data\.Agent-Hub\Runs\x` folds to `'c:/data/.agent-hub/runs/x'`, not `'~/.agent-hub/runs/x'`, so it is outside the protected `~` runs root and may be ignored without affecting `'~/.agent-hub/runs/...'`.
2. No accepted entry `e` equals `'~'`, `'~/'`, `'~/..'`, or starts with `'~/../'`. Therefore no accepted entry can match any tilde parent-traversal path `p` such as `~/../box/.agent-hub/runs/specs/x.md` (which stays anchored as `'~/../box/.agent-hub/runs/specs/x.md'`).

## `oneComputerOnly(p, { user })` (`src/local-paths.js`)

`oneComputerOnly` continues calling `normalizePath(p)` for the `/^~\/\.agent-hub\/runs(?:\/|$)/` check, and uses the same pre-home-rewrite segment collapsing before extracting the home owner (`/home/<owner>`, `/Users/<owner>`, `[A-Za-z]:/Users/<owner>`):
- `/home/other/../box/.agent-hub/runs/specs/a.md` (`user: 'box'`) and `C:\Users\Casey\.Agent-Hub\Runs\specs\a.md` (`user: 'casey'`) return `true`.
- `/home/srvadmin/../box/notes.md` (`user: 'srvadmin'`) extracts collapsed owner `'box'` -> `true`; `/home/box/../srvadmin/notes.md` (`user: 'srvadmin'`) extracts collapsed owner `'srvadmin'` -> `false`.
- POSIX differently-cased `~/.Agent-Hub/Runs/specs/a.md` (`user: 'box'`) and `~/.agent-hub/runs/..` (`user: 'box'`) return `false`.

## Documentation updates (in `dev`)

- `docs/specs/AH-0203-local-path-links.md`: update the `tasks.localPathsIgnore` and `normalizePath(p)` bullets to note `.`/`..` segment collapsing, `~/..` refusal, and Windows-form-only case folding, and link to this spec (`docs/specs/AH-0261-local-paths-normalizer.md`).
- `README.md`: update the `tasks.localPathsIgnore` paragraph to document `.`/`..` normalization, refusal of entries that climb above `~`, and Windows-form-only case folding (while POSIX paths stay case-sensitive).

## Out of scope

- Changing `PATH_RE` token detection, `tasks.localPaths` modes (`warn`/`refuse`/`off`), or `unreachableLinks` in `src/review-packet.js`.
- Host-OS-dependent validation (`process.platform` is not checked).
- Changes to `src/store.js`, `src/cli.js`, `src/delegate.js`, `src/doctor.js`, or any AI runner, dispatch, authentication, or billing code.

## Checks (test matrix)

All unit checks live in `test/unit.test.js` under the `local-paths` test block and are verified via `npm test`. Every behavior above maps to at least one check:

| # | Behavior covered | Concrete test assertions |
|---|---|---|
| C1 | Empty input and `file://` prefix handling in `normalizePath` | `''`, `null`, `undefined`, `'   '`, `'file://'`, `'file://localhost'` -> `''`; `'file:///C:/Users/x/a'` -> `'~/a'`; `'file://localhost/C:/Users/X/A'` -> `'~/a'`; `'file://C:/Users/X/A'` -> `'~/a'`; `'file:///home/a/B.md'` -> `'~/B.md'`; `'file://localhost/home/other/../box/A.md'` -> `'~/A.md'`. |
| C2 | Windows-form detection before `\` conversion and conditional case folding | Windows-form inputs fold case: `'C:\\Users\\Casey\\.Agent-Hub\\Config.json'`, `'C:/Users/Casey/.Agent-Hub/Config.json'`, `'file:///C:/Users/Casey/.Agent-Hub/Config.json'`, `'%USERPROFILE%\\.Agent-Hub\\Config.json'`, `'%USERPROFILE%/.Agent-Hub/Config.json'` -> `'~/.agent-hub/config.json'`; `'~\\.Agent-Hub\\Runs\\specs\\'` -> `'~/.agent-hub/runs/specs/'`; `'${HOME}\\A'`, `'$HOME\\A'` -> `'~/a'`; `'C:\\Data\\A\\..\\B\\'` -> `'c:/data/b/'`; `'C:\\Data\\.Agent-Hub\\Runs\\x'` -> `'c:/data/.agent-hub/runs/x'` (non-home-root control, does not rewrite to `~`); `'\\\\Server\\Share\\A\\..\\B\\'` -> `'//server/share/b/'`. POSIX-form inputs preserve case: `'~/.Agent-Hub/Runs/specs/'`, `'/home/box/.Agent-Hub/Runs/specs/'` -> `'~/.Agent-Hub/Runs/specs/'`; `'/Users/Casey/Notes/Foo.md'`, `'$HOME/Notes/Foo.md'`, `'${HOME}/Notes/Foo.md'` -> `'~/Notes/Foo.md'`; `'/tmp/Foo/Bar'` -> `'/tmp/Foo/Bar'`. |
| C3 | Segment collapsing BEFORE absolute home-root rewriting (and `//home` not treated as UNC) | `'/home/other/../box/.agent-hub/runs/specs/'`, `'//home/box/.agent-hub/runs/specs/'`, `'///home/box/.agent-hub/runs/specs/'` -> `'~/.agent-hub/runs/specs/'`; `'/home/box/../../root/.agent-hub/runs/x'` -> `'~/.agent-hub/runs/x'`; `'/home/box/..'` -> `'/home'`; `'/root/..'` -> `'/'`; `'C:\\Users\\other\\..\\Box\\.Agent-Hub\\Runs\\specs\\'` -> `'~/.agent-hub/runs/specs/'`; `'C:/Users/Box/../../Data/y'` -> `'c:/data/y'`. |
| C4 | Tilde-anchored `.`/`..` collapsing, trailing-slash distinction, and nested escapes | `'~'`, `'~/.'`, `'~/a/..'` -> `'~'`; `'~/'`, `'~//'`, `'~/./'`, `'~/a/../'` -> `'~/'`; `'~///.//a///b/'` -> `'~/a/b/'`; `'~/notes/a/../b.md'` -> `'~/notes/b.md'`; `'~/notes/a/../'` -> `'~/notes/'`; `'~/.agent-hub/runs/..'` -> `'~/.agent-hub'`; `'~/.agent-hub/runs/../'` -> `'~/.agent-hub/'`; `'~/..'` -> `'~/..'`; `'~/../'` -> `'~/../'`; `'~/../box/.agent-hub/runs/specs/'` -> `'~/../box/.agent-hub/runs/specs/'`; `'~/a/../../x'`, `'~/a/b/../../../x'`, `'$HOME/a/../../x'`, `'${HOME}/a/../../x'`, `'%USERPROFILE%\\a\\..\\..\\x'` -> `'~/../x'`. |
| C5 | Drive-letter, UNC, and relative segment collapsing (`..` clamping and root preservation) | `'C:'` -> `'c:'`; `'C:/'`, `'C:/..'` -> `'c:/'`; `'C:/a/b/..'` -> `'c:/a'`; `'C:/a/b/../'` -> `'c:/a/'`; `'\\\\Server\\Share'` -> `'//server/share'`; `'\\\\Server\\Share\\'` -> `'//server/share/'`; `'\\\\Server\\Share\\a\\..\\b'` -> `'//server/share/b'`; `'\\\\Server\\Share\\..\\Other'` -> `'//server/share/other'`; `'\\\\Server\\Share\\a\\..'` -> `'//server/share/'`; `'docs/a/../B.md'` -> `'docs/B.md'`; `'docs\\a\\..\\B.md'` -> `'docs/b.md'`. |
| C6 | `localPathSettings` refuses `~/..` and nested `~` escapes with exact `HubError` | Each of `'~/..'`, `'~/../'`, `'~/../box/.agent-hub/runs/specs/'`, `'~/a/../../x'`, `'~/a/b/../../../x'`, `'$HOME/..'`, `'$HOME/a/../../x'`, `'${HOME}/a/../../x'`, `'%USERPROFILE%\\..\\box\\.agent-hub\\runs\\specs\\'`, `'%USERPROFILE%/a/../../x'`, `'~\\a\\..\\..\\x'` throws an error where `err instanceof HubError` and `` err.message === `tasks.localPathsIgnore can't include "${entry}": it climbs above ~ with "..", which can resolve into another user's ~/.agent-hub/runs. Name specific paths under ~ or another folder without climbing above ~.` ``. |
| C7 | `localPathSettings` refuses covers-`runs` and inside-`runs` across traversal and Windows-form case with exact `HubError` | Covers-`runs`: all existing AH-0203/AH-0216 entries plus `'~/.'`, `'~/./'`, `'~/a/..'`, `'~/a/../'`, `'/root/..'`, `'/root/../'`, `'~/.agent-hub/runs/.'`, `'~/.agent-hub/runs/./'`, `'~/.agent-hub/runs/specs/..'`, `'~/.agent-hub/runs/specs/../'`, `'~/.agent-hub/runs/../'`, `'/home/other/../box/.agent-hub/runs/'`, `'C:\\Users\\Box\\.Agent-Hub\\Runs\\'`, `'C:/Users/Box/.Agent-Hub/Runs/'`, `'%USERPROFILE%/.Agent-Hub/Runs/'`, `'~\\.Agent-Hub\\Runs\\'` each throw an error where `err instanceof HubError` and `` err.message === `tasks.localPathsIgnore can't include "${entry}": it covers ~/.agent-hub/runs, where hub's own run files live, which is the case this check exists for. Name specific files outside ~/.agent-hub/runs instead.` ``. Inside-`runs`: all existing entries plus `'/home/other/../box/.agent-hub/runs/specs/'`, `'//home/box/.agent-hub/runs/specs/'`, `'~/.agent-hub/other/../runs/specs/'`, `'C:\\Users\\Box\\.Agent-Hub\\Runs\\specs\\'`, `'C:\\Users\\other\\..\\Box\\.Agent-Hub\\Runs\\specs\\'`, `'C:/Users/Box/.Agent-Hub/Runs/specs/'`, `'file:///C:/Users/Box/.Agent-Hub/Runs/specs/'`, `'%USERPROFILE%\\.Agent-Hub\\Runs\\specs\\'`, `'%USERPROFILE%/.Agent-Hub/Runs/specs/'`, `'~\\.Agent-Hub\\Runs\\specs\\'` each throw an error where `err instanceof HubError` and `` err.message === `tasks.localPathsIgnore can't include "${entry}": it is inside ~/.agent-hub/runs, where hub's own run files live, which is the case this check exists for. Put shared files in the repo or knowledge base instead.` ``. |
| C8 | `localPathSettings` accepts POSIX differently-cased entries, non-home-root Windows `.Agent-Hub\Runs` paths, and valid `..` entries outside `runs` | Does not throw for `'~/.Agent-Hub/Runs/specs/'`, `'/home/box/.Agent-Hub/Runs/specs/'`, `'$HOME/.Agent-Hub/Runs/specs/'`, `'~/.agent-hub/runs/..'`, `'~/notes/a/../b.md'`, `'~/notes/a/../'`, `'/tmp/a/../b/'`, `'C:\\Users\\Casey\\Notes\\..\\Other\\a.md'`, `'C:\\Data\\.Agent-Hub\\Runs\\x'`, `'C:\\Data\\.Agent-Hub\\Runs\\'`; returned `ignore` preserves the raw configured strings. |
| C9 | `localPaths` / `ignored()` matches collapsed `.`/`..` entries outside `runs` and preserves runs protection | `ignore: ['~/notes/a/../b.md']` ignores `'~/notes/b.md'`, `'/home/box/notes/b.md'`, `'~/notes/./b.md'`, `'~/notes/x/../b.md'`, `'C:\\Users\\Casey\\Notes\\b.md'`, while reporting `'~/notes/B.md'` and `'~/notes/other.md'`. `ignore: ['~/notes/a/../']` ignores `'~/notes/b.md'` and `'~/notes'`, while reporting `'~/notes-other/b.md'`. `ignore: ['~/.agent-hub/runs/..']` ignores `'~/.agent-hub'` and `'/home/box/.agent-hub'`, while still reporting `'~/.agent-hub/runs'`, `'~/.agent-hub/runs/specs/x.md'`, and `'~/.agent-hub/config.json'`. `ignore: ['\\\\Server\\Share\\A\\..\\Keep\\']` ignores `'\\\\server\\share\\keep\\File.txt'` and reports `'\\\\server\\share\\other\\File.txt'`. |
| C10 | `localPaths` / `ignored()` POSIX case sensitivity vs Windows-form case folding (including non-home-root control and cross-form trade-off) | `ignore: ['~/.Agent-Hub/Runs/specs/']` ignores `'~/.Agent-Hub/Runs/specs/x.md'` and `'/home/box/.Agent-Hub/Runs/specs/x.md'`, while still reporting `'~/.agent-hub/runs/specs/x.md'`, `'/home/box/.agent-hub/runs/specs/x.md'`, and `'C:\\Users\\Box\\.Agent-Hub\\Runs\\specs\\x.md'`. Non-home-root Windows control: `ignore: ['C:\\Data\\.Agent-Hub\\Runs\\']` ignores `'C:\\Data\\.Agent-Hub\\Runs\\x'` and `'c:/data/.agent-hub/runs/x'`, while still reporting `'C:\\Users\\Box\\.Agent-Hub\\Runs\\x'` and `'~/.agent-hub/runs/x'`. Default ignore (`['~/.agent-hub/config.json']`) ignores `'C:\\Users\\Casey\\.Agent-Hub\\Config.json'`, `'C:/Users/Casey/.Agent-Hub/Config.json'`, `'file:///C:/Users/Casey/.Agent-Hub/Config.json'`, `'%USERPROFILE%\\.Agent-Hub\\Config.json'`, `'~\\.Agent-Hub\\Config.json'`, while reporting `'~/.Agent-Hub/Config.json'`. `ignore: ['~/Notes/Foo.md']` ignores `'~/Notes/Foo.md'` and `'/home/box/Notes/Foo.md'`, while reporting `'C:\\Users\\Casey\\Notes\\Foo.md'`. |
| C11 | `oneComputerOnly` uses the unified normalizer and pre-home segment collapsing | Returns `true` for `'/home/other/../box/.agent-hub/runs/specs/a.md'` (`user: 'box'`), `'C:\\Users\\Casey\\.Agent-Hub\\Runs\\specs\\a.md'` (`user: 'casey'`), `'/home/srvadmin/../box/notes.md'` (`user: 'srvadmin'`). Returns `false` for `'~/.Agent-Hub/Runs/specs/a.md'` (`user: 'box'`), `'~/.agent-hub/runs/..'` (`user: 'box'`), `'/home/box/../srvadmin/notes.md'` (`user: 'srvadmin'`). All existing AH-0223 cases still pass. |
| C12 | Full test suite regression | `npm test` passes with zero failures across all existing and new tests. |
