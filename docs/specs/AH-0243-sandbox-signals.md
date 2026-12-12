# AH-0243 spec: Linux sandbox signals matching real sandboxes, and macOS Seatbelt verification

Built from `docs/plans/AH-0243-sandbox-signals.md` (planning review PASS by `codex` at `1bdb98f`).

## Goal

Every person-only command that goes through `refuseInsideJob` (`src/cli.js`: `hub run <id>` when `run.agentsMayStartOne` is `false`, `hub task approve`, `hub review-reset`, raising `agents.<ai>.maxParallel`, server-setting changes, `hub project forget/move`, `hub task gates off`, `hub broker`, and `--force` on `task phase`/`done`/`task review`) must refuse when hub runs inside an AI's command sandbox, where the process list may hide the parent job.

This task:
1. Tightens Linux `inSandbox` (`src/jobs.js`) so missing/malformed `NSpid` fails closed, adds a third Linux heuristic (`/proc/1/comm`) that survives a fresh `/proc` remount, isolates every signal in unit tests using measured in-sandbox fixtures, and re-verifies the Linux `bwrap` measurements once in dev.
2. Measures what Codex's pinned macOS Seatbelt policy actually hides from `ps` / `listProcesses()` on a macOS CI runner (shell commands only, no AI sign-in), distinguishing full visibility, command failure, and a successful partial process list, and implements a macOS fail-closed signal if parents are hidden or blocked.

---

## 1. Linux sandbox detection (`inSandbox` in `src/jobs.js`)

### 1.1 Function contract

```js
inSandbox({ proc = '/proc', platform = process.platform, run = runText, env = process.env } = {})
// -> { sandbox: boolean, why: string | null }
```

- Existing callers (`inSandbox()` and `inSandbox({ proc, platform })`) remain fully backwards-compatible; `run` and `env` are optional injection seams used only on `darwin` if macOS Outcome 2 or 3 requires a macOS check (Section 2.3).
- On `platform === 'linux'`, `inSandbox` evaluates three signals in deterministic order (`uid_map` -> `status` `NSpid` -> `/proc/1/comm`) and returns immediately on the first failing signal.
- On `platform === 'win32'` (and other unsupported platforms outside `linux`/`darwin`), `inSandbox` returns `{ sandbox: false, why: null }` without reading `/proc`.

### 1.2 Signal 1: User namespace (`<proc>/self/uid_map`)

- Read `<proc>/self/uid_map` as UTF-8.
- Normalize whitespace with `.trim().split(/\s+/).join(' ')`.
- **Pass:** normalized value equals `'0 0 4294967295'` (full host identity mapping).
- **Fail (sandbox):** any other value — including Codex's measured `bwrap` value `'      1000          0          1\n'` (`"1000 0 1"`), an empty/whitespace-only file (`""`), or a multi-line mapping (e.g. rootless container subuid ranges):
  - Returns `{ sandbox: true, why: 'a user namespace (uid_map "<normalized>")' }`.
- **Fail closed (unreadable):** any read error (`ENOENT`, `EACCES`, etc.):
  - Returns `{ sandbox: true, why: "<file> can't be read (<e.code || e.message>)" }`.

### 1.3 Signal 2: Nested PID namespace (`<proc>/self/status`, `NSpid:` line)

- Read `<proc>/self/status` as UTF-8.
- **Fail closed (unreadable):** any read error returns `{ sandbox: true, why: "<file> can't be read (<e.code || e.message>)" }`.
- Match the `NSpid:` line using horizontal whitespace only: `/^NSpid:[ \t]*(.*)$/m` (NOT `\s*`, which would cross a newline and capture the next line such as `NSpgid:\t1` if `NSpid:` is empty).
- **Fail closed (missing `NSpid:` line):** if no `NSpid:` line is present (fixes the current bug where missing `NSpid:` silently passes):
  - Returns `{ sandbox: true, why: '<file> has no NSpid line' }`.
- Parse the captured text: trim horizontal whitespace and split on `[ \t]+` (filtering empty strings) into `pids`.
- **Fail closed (empty or malformed `NSpid:`):** if `pids.length === 0` or any token fails `/^[1-9]\d*$/`:
  - Returns `{ sandbox: true, why: '<file> has an invalid NSpid line ("<trimmed>")' }`.
- **Fail (nested PID namespace without fresh `/proc`):** if `pids.length > 1` (e.g. measured `bwrap --unshare-pid` without `--proc /proc`, `'896851\t4'`):
  - Returns `{ sandbox: true, why: 'a nested PID namespace (NSpid "<pids.join(\' \')>")' }`.
- **Pass:** `pids.length === 1` and it is a positive integer (covers both host processes like `'896839'` and a fresh `/proc` inside a PID namespace like `'3'`).

### 1.4 Signal 3: PID 1 heuristic for fresh-`/proc` PID namespaces (`<proc>/1/comm`)

- **Why:** When `bwrap` mounts a fresh `/proc` (`--proc /proc`), `NSpid` reports only the inner namespace's PID (single value, e.g. `'3'`), so Signal 2 cannot fire. Inside Codex's sandbox (`--as-pid-1 --proc /proc`), PID 1 is `bwrap` or the sandboxed command (`sh`, `bash`, etc.), not the host's init daemon.
- **Nature and limits (heuristic):**
  - This check is explicitly a **heuristic**, not a hard security boundary.
  - **Known false positives:** legitimate Linux hosts whose PID 1 is neither `systemd` nor `init` (for example `openrc-init`, `runit`, `s6-svscan`, `tini`, `dumb-init`, container entrypoints) or hosts mounting `/proc` with `hidepid=2` where PID 1 is unreadable to non-root users. Those hosts opt out with `person.checkProcesses: false` in `~/.agent-hub/config.json`, which the refusal message names.
  - **Known false negatives:** a privileged sandbox (root, PID namespace + fresh `/proc`, no user namespace) that also renames its PID 1 `comm` to `systemd` or `init` bypasses all three checks. That threat model is explicitly out of scope here and belongs to AH-0241 (`jobs.runAs` + `person.operatorUid`).
- **Behavior:**
  - Read `<proc>/1/comm` as UTF-8 and `.trim()`.
  - **Fail closed (unreadable):** any read error (`ENOENT`, `EACCES`, etc.) returns `{ sandbox: true, why: "<file> can't be read (<e.code || e.message>)" }`.
  - **Pass:** trimmed value is exact `'systemd'` or `'init'`.
  - **Fail (sandbox heuristic):** empty string or any other value (e.g. `'bwrap'`, `'sh'`, `'bash'`, `'runit'`, `'tini'`):
    - Returns `{ sandbox: true, why: 'PID 1 is "<comm>", not systemd or init (heuristic for a fresh /proc PID namespace)' }`.

### 1.5 CLI refusal message (`refuseInsideJob` in `src/cli.js`)

- `refuseInsideJob` keeps the format:
  `<what> is for a person; hub is running inside a sandbox (<sb.why>), so it can't tell whether this is an AI's job. <off>`
- Update `off` so legitimate hosts with alternative init systems know why they were refused and how to override:
  `If that is wrong on this computer (for example hub runs in a container on purpose, or Linux uses an init other than systemd/init), set person.checkProcesses to false in ~/.agent-hub/config.json.`
- Preserves existing regex expectations (`/is for a person; hub is running inside a sandbox \(...[\s\S]*person\.checkProcesses to false/`).

### 1.6 Linux fixtures and live re-measurement (dev phase)

- In dev, run one live Linux `bwrap` re-measurement (on pvm-ai where `bwrap` is allowed, or in a Linux CI step if unprivileged user namespaces are enabled) to confirm the exact outputs of:
  1. **Host baseline:** `cat /proc/self/uid_map`, `grep '^NSpid:' /proc/self/status`, `cat /proc/1/comm`.
  2. **Codex-like `bwrap` with fresh `/proc`:**
     `bwrap --ro-bind / / --dev /dev --proc /proc --unshare-user --unshare-pid --unshare-ipc --new-session --as-pid-1 -- sh -c 'cat /proc/self/uid_map; grep ^NSpid: /proc/self/status; cat /proc/1/comm'`
  3. **`bwrap` PID namespace without fresh `/proc`:**
     `bwrap --ro-bind / / --unshare-pid -- sh -c 'cat /proc/self/uid_map; grep ^NSpid: /proc/self/status; cat /proc/1/comm'` (adding `--unshare-user` if required by the host kernel for unprivileged `bwrap`, and recording exact flags used).
- Record the measured outputs, host/kernel, `bwrap --version`, and exact commands in a confirmed hub note (`--type fact --confidence confirmed --method tested`) and record the exact measuring command as a comment beside each fixture in `test/unit.test.js`.
- If the live re-measurement shows a different `/proc/1/comm` value under `--as-pid-1` (e.g. `sh` vs `bwrap`), use that exact measured string in the combined Codex fixture while still keeping isolated unit tests for both `bwrap` and a command name.
- Unit tests in `npm test` remain pure temp-dir fixture tests (no `bwrap` invocation during `npm test`).

---

## 2. macOS Seatbelt verification and conditional signal

### 2.1 Pinning Codex's effective Seatbelt policy and parameters

An approximate or hand-written Seatbelt profile **cannot** establish that no macOS change is needed.

Before running the macOS measurement in dev:
1. Pin a specific `openai/codex` commit SHA (and release tag corresponding to the Codex CLI version in use) from the open-source repository `https://github.com/openai/codex`.
2. Read `codex-rs/sandboxing/src/seatbelt.rs` (and every SBPL file it embeds via `include_str!`, such as `seatbelt_base_policy.sbpl`, `seatbelt_read_only_platform_defaults.sbpl`, `seatbelt_preferences_policy.sbpl`, `seatbelt_network_policy.sbpl`) at that pinned commit.
3. Assemble the **exact effective SBPL policy** and **exact `-D` parameters** that `create_seatbelt_command_args` / `create_seatbelt_command_args_with_profile` produces for BOTH sandbox modes Agent Hub invokes in `src/delegate.js`:
   - `--sandbox read-only` (used for `review` jobs)
   - `--sandbox workspace-write` (used for `work`/`rework` jobs, with workspace writable root and `.git` read-only protection)
4. Record the pinned commit SHA, release tag, assembled SBPL policy (or SHA-256 + file paths and generated clauses), and `-D` parameter names/values in the measurement hub note.

### 2.2 Controlled inside-vs-outside measurement protocol (macOS CI)

Run a throwaway shell-only job on GitHub Actions `macos-latest` (no AI CLI, no sign-in, no API keys, no vendor-terms change; remove the throwaway workflow step before final merge unless converted into a stable non-flaky test).

1. **Setup known same-user ancestor chain:**
   - An outer script (`$OUTER_PID`, distinguishable command line, e.g. `node -e ...` or `sh` with a unique argument marker) spawns a middle process (`$MID_PID`, also owned by the current user, distinguishable command line).
   - `$MID_PID` runs two sets of probes:
     - **Control (outside `sandbox-exec`)**: direct child of `$MID_PID`, and nested subshell child (`sh -c 'sh -c ...'`).
     - **Treatment (inside `/usr/bin/sandbox-exec -f <policy> -D ...`)**: run separately for BOTH pinned `read-only` and pinned `workspace-write` policies, and for BOTH a direct child of `sandbox-exec` AND a nested subshell (`sh -c 'sh -c ...'`) inside `sandbox-exec`.
2. **Probes run identically in control and treatment** (recording exit code, stdout, and stderr separately for each):
   - Hub's exact `macProcesses` command (`src/jobs.js:83`):
     `ps -axo pid=,ppid=,pgid=,uid=,stat=,lstart=,command=`
   - Hub's exact `procStartOf` command (`src/jobs.js:123`):
     `ps -o lstart= -p $$`, `ps -o lstart= -p $MID_PID`, `ps -o lstart= -p $OUTER_PID`
   - Targeted parent and PID 1 queries:
     `ps -o pid,ppid,command -p $MID_PID`, `ps -o pid,ppid,command -p $OUTER_PID`, `ps -o pid=,comm= -p 1`, `ps -ax`
   - End-to-end `src/jobs.js` check using `node`: call `listProcesses()` and `insideHubJob()` with a matcher matching `$MID_PID`'s marker command and another matching `$OUTER_PID`'s marker command.
3. **Required comparison fields recorded in the hub note:**
   - macOS runner version (`sw_vers`, `uname -a`).
   - Control vs treatment (`read-only` direct, `read-only` nested, `workspace-write` direct, `workspace-write` nested):
     - Exit code and stderr of `ps -axo ...` (distinguishing command failure from exit 0).
     - Total process count returned by `ps -axo ...`.
     - Presence and intact `ppid`/`command=` of self, `$MID_PID`, `$OUTER_PID`, and PID 1 (`launchd`).
     - Whether `listProcesses()` threw, returned a partial list (self present, `$MID_PID` or `$OUTER_PID` missing or command redacted), or returned the full ancestor chain.
     - Exact return value of `insideHubJob()` against `$MID_PID` and `$OUTER_PID`.

### 2.3 Deterministic outcome table (what dev must ship for each measured result)

| Outcome | Measured evidence | Required code & doc changes |
|---|---|---|
| **Outcome 1: Full visibility** | Under BOTH pinned `read-only` and `workspace-write` policies (direct & nested), `ps -axo ...` exits 0, `listProcesses()` includes self, `$MID_PID`, and `$OUTER_PID` with intact `ppid` and `command=`, and `insideHubJob()` matches both ancestors identically to control. | No macOS change in `inSandbox` (`inSandbox({ platform: 'darwin' })` keeps returning `{ sandbox: false, why: null }`). Record confirmed `fact` hub note with pinned commit, policy/params, macOS version, and outputs. Update `README.md` to replace the "not verified yet" limit with the verified fact and pinned Codex version. |
| **Outcome 2: Command failure** | Under either pinned policy, `ps -axo ...` exits non-zero or fails to list self. | `listProcesses()` throws / `insideHubJob()` fails closed (`problem` set) already. Add `darwin` unit tests verifying `listProcesses()` failure and missing-self fail closed in `refuseInsideJob()`. Optionally implement the macOS probe in `inSandbox` (same contract as Outcome 3) so the error specifically reports a sandbox. Record confirmed `fact` hub note; update `README.md` and `docs/settings.md`. |
| **Outcome 3: Successful partial list (silent hiding)** | Under either pinned policy, `ps -axo ...` exits 0 and includes self, **but omits** `$MID_PID` or `$OUTER_PID` (or redacts their `command=`) so `insideHubJob()` returns `{ job: null, problem: null }`. | **Must** implement the macOS fail-closed signal in `inSandbox({ platform: 'darwin', run, env, pid })` (Section 2.4). Record confirmed `fact` hub note; update `README.md` and `docs/settings.md`; add isolated `darwin` unit tests (Section 4). |
| **Outcome 4: Blocked / unpinned** | No macOS runner available or Codex Seatbelt policy could not be pinned. | Ship Linux changes only (Section 1). Do **not** claim macOS needs no change. Keep the unverified macOS limit in `README.md` and record an open hub finding (`--type finding --confidence unknown`). |

Classify each policy and nesting combination separately. Apply all observed failure requirements together. Any Outcome 3 makes §2.4 mandatory even alongside Outcome 2. Replay each measured partial result with the environment marker removed and require refusal. Only unanimous full visibility qualifies for Outcome 1.

### 2.4 macOS `inSandbox` signal specification (required if Outcome 3, optional if Outcome 2)

If Outcome 3 occurs (Seatbelt hides outside processes while letting `ps` exit 0):

- **Primary OS-level check (cannot be bypassed by unsetting env vars):**
  1. Run `run('ps', ['-axo', 'pid=,ppid=,comm='])` (unfiltered by UID — so root-owned ancestors like `sshd`/`login`/`launchd` remain visible on an un-sandboxed Mac).
  2. Map PID to PPID and comm. Also obtain the same `command=` data used by `listProcesses()` for the marker check. Preserve spaces in command lines. A visible executable name alone cannot establish that the marker arguments are readable.
  3. **Fail closed on command error:** if `run(...)` throws -> `{ sandbox: true, why: "macOS process list can't be read (<e.message>)" }`.
  4. **Fail closed if self is missing:** if `pid` (default `process.pid`) is not in the map -> `{ sandbox: true, why: 'this process (<pid>) is missing from the macOS process list' }`.
  5. **Check PID 1 (`launchd`):** PID 1 must be present in the map and `path.basename(pid1.comm)` must equal `'launchd'`. If missing or different:
     - Returns `{ sandbox: true, why: 'PID 1 (launchd) is hidden from the macOS process list' }` (or `'PID 1 is "<comm>", not launchd'`).
  6. **Walk unfiltered parent chain from `pid` to PID 1** (with cycle protection via `seen` set):
     - For each visited PID above 1, refuse a repeat with `cycle in macOS parent chain at process <pid>`. Refuse missing, blank or redacted command data (including the observed marker-masking format from §2.2) with `command for process <pid> is hidden from the macOS process list`. Ignore unrelated rows. If masking looks like a normal command, require an independent OS signal demonstrated against that sample and its host control before counting the case as covered.
     - If the parent is absent, query the child once with `ps -o pid=,ppid=,comm= -p <child>`. An error, empty response, wrong PID or invalid PPID (anything except a positive integer) gives `cannot verify parent of macOS process <child>`. Use this same refusal for an invalid initial PPID above PID 1.
     - Follow the refreshed PPID. PID 1 ends the walk successfully. For another visible parent continue the walk. For a still absent parent query that PID once with the same single-process command. An error or missing matching row gives `parent process <ppid> is hidden from the macOS process list`. Otherwise continue from that row with the same command and cycle checks.
     - Each refusal returns `{ sandbox: true, why: <message> }`. Only reaching the verified launchd returns `{ sandbox: false, why: null }` with the environment marker unset.
- **Supplemental env evidence (extra evidence only):**
  - If `env.CODEX_SANDBOX` is a non-empty trimmed string on `darwin`, `inSandbox` may return `{ sandbox: true, why: 'CODEX_SANDBOX is set ("<val>")' }` immediately.
  - Because an AI can unset `CODEX_SANDBOX`, it is **never** sufficient on its own: when `CODEX_SANDBOX` is unset, the OS-level probe above must still catch the sandbox and fail closed.

---

## 3. Documentation updates

- **`README.md` (person-only commands & limits, around lines 394–402):**
  - List all three Linux sandbox signals: user namespace (`/proc/self/uid_map`), nested PID namespace (`NSpid` in `/proc/self/status`, failing closed if missing/unreadable), and the PID 1 heuristic (`/proc/1/comm` must be `systemd` or `init`, catching fresh-`/proc` PID namespaces).
  - Document the false-positive cases that require `person.checkProcesses: false`: rootless containers, Flatpak terminals, Linux systems whose PID 1 is not `systemd`/`init` (e.g. `openrc-init`, `runit`, `s6-svscan`, `tini`), and `/proc` mounted with `hidepid=2`.
  - State the privileged-sandbox limit (root + PID namespace + fresh `/proc` without user namespace, or a sandbox renaming PID 1 to `systemd`/`init`) is left to AH-0241.
  - Update the macOS limit line to match the measured outcome (Section 2.3).
- **`docs/settings.md` (`person.checkProcesses` section):**
  - Align description with `README.md` (mentioning `/proc/1/comm` heuristic and alternative Linux init systems alongside containers, plus the macOS outcome).
- **`docs/compliance/vendor-terms-log.md`:**
  - No entry needed unless dev changes how any AI is invoked, signed in, or billed (none planned).

---

## 4. Verification matrix (every behavior has a check)

### 4.1 Linux unit tests (`test/unit.test.js`)

The `fake(uidMap, statusOrNspid, pid1Comm)` helper creates a temp `/proc` directory containing `self/uid_map`, `self/status`, and `1/comm`. Every Linux signal is tested **in isolation** (all other signals set to valid host values). Each real-world fixture includes an inline comment with the exact measuring command.

| Req | Behavior | Check (`test/unit.test.js` unless noted) |
|---|---|---|
| R1 | Host baseline passes with `systemd` | **C1:** `uid_map = '         0          0 4294967295\n'`, `NSpid:\t896839`, `1/comm = 'systemd\n'` -> `{ sandbox: false, why: null }`. |
| R2 | Host baseline passes with `init` | **C2:** Same host `uid_map` and `NSpid`, `1/comm = 'init\n'` -> `{ sandbox: false, why: null }`. |
| R3 | Signal 1 isolated: measured Codex user namespace | **C3:** `uid_map = '      1000          0          1\n'`, `NSpid:\t3` (single value), `1/comm = 'systemd\n'` -> `sandbox: true`, `why` matches `/user namespace \(uid_map "1000 0 1"\)/`. Measuring command commented beside fixture. |
| R4 | Signal 1 edge cases: empty & multi-line `uid_map` | **C4:** `uid_map = ''` and multi-line `uid_map = '0 1000 1\n1 100000 65536\n'` (with valid `NSpid` and `systemd`) -> both return `sandbox: true`, `why` matches `/user namespace/`. |
| R5 | Signal 1 fail-closed on unreadable `uid_map` | **C5:** Missing `uid_map` (with valid `NSpid` and `systemd`) -> `sandbox: true`, `why` matches `/uid_map can't be read \(ENOENT\)/`. |
| R6 | Signal 2 isolated: nested PID namespace without fresh `/proc` | **C6:** Host `uid_map`, `NSpid:\t896851\t4`, `1/comm = 'systemd\n'` -> `sandbox: true`, `why` matches `/nested PID namespace \(NSpid "896851 4"\)/`. Measuring command commented beside fixture. |
| R7 | Signal 2 fail-closed on missing `NSpid:` line | **C7:** Host `uid_map`, `status = 'Name:\tnode\nPid:\t896839\nNSpgid:\t1\n'` (no `NSpid:` line), `1/comm = 'systemd\n'` -> `sandbox: true`, `why` matches `/has no NSpid line/`. |
| R8 | Signal 2 fail-closed on empty `NSpid:` line (no newline bleed) and malformed `NSpid:` | **C8:** Host `uid_map`, `1/comm = 'systemd\n'`, tested with `status = 'Name:\tnode\nNSpid:\nNSpgid:\t1\n'` (empty value followed by another line) and `status = 'Name:\tnode\nNSpid:\tabc\n'` -> both return `sandbox: true`. Assert exact `why` values `<file> has an invalid NSpid line ("")` and `<file> has an invalid NSpid line ("abc")` respectively. |
| R9 | Signal 2 fail-closed on unreadable `status` | **C9:** Host `uid_map`, missing `status`, `1/comm = 'systemd\n'` -> `sandbox: true`, `why` matches `/status can't be read/`. |
| R10 | Signal 3 isolated: fresh-`/proc` PID 1 heuristic catches `bwrap` and sandboxed command | **C10:** Host `uid_map`, single `NSpid:\t3`, tested with `1/comm = 'bwrap\n'` and `1/comm = 'bash\n'` (or live-measured command) -> both return `sandbox: true`, `why` matches `/PID 1 is "(bwrap|bash)", not systemd or init \(heuristic/`. |
| R11 | Signal 3 heuristic false-positive documented behavior (other init) & empty `comm` | **C11:** Host `uid_map`, `NSpid:\t896839`, tested with `1/comm = 'runit\n'` and `1/comm = '\n'` -> `sandbox: true`, `why` matches `/PID 1 is "runit", not systemd or init/` and `/PID 1 is "", not systemd or init/`. |
| R12 | Signal 3 fail-closed on unreadable `/proc/1/comm` | **C12:** Host `uid_map`, `NSpid:\t896839`, missing `1/comm` -> `sandbox: true`, `why` matches `/comm can't be read/`. |
| R13 | Combined real Codex bwrap fixture (fresh `/proc`) | **C13:** `uid_map = '      1000          0          1\n'`, `NSpid:\t3`, `1/comm = '<measured>'` -> `sandbox: true`, `why` matches `/user namespace \(uid_map "1000 0 1"\)/`; and with `uid_map` swapped to host identity, the same `NSpid:\t3` + `1/comm` still returns `sandbox: true` via Signal 3. |
| R14 | CLI refusal names `person.checkProcesses` and mentions alternative init systems | **C14:** `refuseInsideJob` via person-only commands (`run`, `task approve`, `review-reset`, `config set agents.codex.maxParallel`) with a Signal 3 `why` rejects with both the `PID 1 is ...` reason and `person.checkProcesses to false` + init-system hint; setting `person.checkProcesses: false` allows the person path. |
| R15 | Non-Linux (`win32`) untouched | **C15:** `inSandbox({ proc: '/nowhere', platform: 'win32' })` -> `{ sandbox: false, why: null }`. |

### 4.2 Live Linux & macOS measurement checks (dev phase + CI)

| Req | Behavior / Measurement | Check |
|---|---|---|
| R16 | Linux `bwrap` fixtures match real sandbox output | **C16:** Run the Section 1.6 `bwrap` commands once in dev on Linux; record outputs, kernel, `bwrap --version`, and exact commands in a confirmed hub note (`--type fact --confidence confirmed --method tested`) and update fixture comments/values in `test/unit.test.js` if any output differs. |
| R17 | macOS Seatbelt policy pinned from `openai/codex` | **C17:** Hub note records exact `openai/codex` commit SHA/tag, assembled SBPL policy, and `-D` parameters for BOTH `read-only` and `workspace-write` modes. |
| R18 | macOS inside-vs-outside comparison run on `macos-latest` CI | **C18:** Throwaway shell-only `macos-latest` CI run executes Section 2.2 control and treatment probes (both modes, direct and nested subshell), compares known ancestors `$MID_PID` and `$OUTER_PID`, distinguishes command failure from successful partial list, and records raw results + outcome classification (1/2/3/4) in a confirmed hub note. |
| R19 | macOS code & unit tests match measured outcome | **C19:** Outcome 1: `inSandbox({ proc: '/nowhere', platform: 'darwin' })` asserts `{ sandbox: false, why: null }`. Outcome 2: unit tests prove `listProcesses()` failure and missing-self fail closed on `darwin` in `refuseInsideJob()`. Outcome 3 requires C19a–d below, including when another run yields Outcome 2. Apply these checks whenever §2.4 ships. |
| R19a | Visibility | **C19a** With `CODEX_SANDBOX` unset, inject self 40 → shell 30 → marker 20 → launchd 1. Expect success. Change one thing per refusal test and assert the exact §2.4 reason for a thrown list error, missing self, missing PID 1, wrong init, or a cycle 20 → 30. Test the supplemental seatbelt value separately. |
| R19b | Command visibility | **C19b** Keep all PIDs, PPIDs and comm values intact. With the environment marker unset, remove, blank or redact only PID 20's command. Require command refusal naming 20. Replay each measured partial result through the guard and verify refusal, including mixed Outcome 2/3 runs. A blank unrelated command must leave the control passing. |
| R19c | Missing ancestors | **C19c** Keep launchd visible and the environment marker unset. Omit 30 or, separately, only grandparent 20. Return unchanged child links and simulate empty and failed parent lookups. Expect hidden-parent refusal naming the missing PID. Also test a recovered parent with intact command leading to launchd (pass). |
| R19d | Parent exit race | **C19d** With 20 missing, verify one refresh of 30. Throw, return nothing, return a different PID or supply PPID 0 and expect the child verification error naming 30. Also reject initial PPID 0 on 30. Refresh to PPID 1 or another visible parent leading to launchd and expect success without querying stale PID 20. |
| R20 | Docs and full CI pass | **C20:** `README.md` and `docs/settings.md` match the shipped Linux signals, PID 1 heuristic false positives, privileged-sandbox limit (AH-0241), and measured macOS outcome; full GitHub Actions CI matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`) passes on the PR. |
