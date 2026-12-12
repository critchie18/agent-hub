# AH-0243 (from AH-0232): sandbox signals that match what a sandboxed process sees, and macOS

## Goal
`hub run <id>`, `hub task approve` and `hub review-reset` must refuse when hub runs inside an AI's command sandbox (the process list then hides the job). Make the Linux signals match what a sandbox really shows, and find out what Codex's macOS sandbox (Seatbelt) shows.

## What was checked
- `docs/plans/AH-0232-person-check.md` and `inSandbox` in `src/jobs.js:1173`: it reads `/proc/self/uid_map` (must be `0 0 4294967295`) and `NSpid` (must be one value), fails closed on unreadable files, and returns false off Linux.
- The measurements in the task (Grocky, pvm-ai, bwrap with Codex's flags): inside the sandbox `uid_map` is `1000 0 1` and `NSpid` is a single value, because the fresh `/proc` shows only the inner namespace. So the uid_map check is the one that catches Codex; NSpid only fires if `/proc` is not remounted (`NSpid: 896851 4`). The plan's fixtures (`1000 1000 1`, `NSpid: 888650 1`) were the host's view.
- Not re-measured by me: running `bwrap` needs approval in this delegated shell. The values above come from the task and need one re-run in the work phase.
- `docs/compliance/vendor-terms-log.md`: nothing here changes how any AI is run, signed in or billed. The work only reads `/proc` and runs local commands. A macOS check runs a few shell commands on a CI runner with no AI sign-in. No new vendor-terms entry is needed (add one only if a runner or AI invocation changes).

## Scope
1. **Fixtures and tests (Linux):** replace the fixtures with the measured in-sandbox values (`1000 0 1`, one-value `NSpid`). Keep a separate case for a sandbox without a fresh `/proc` (`NSpid: 896851 4`). Keep both checks.
2. **Third signal that survives a fresh `/proc`:** `/proc/1/comm` must be a system init (`systemd`, `init`). In Codex's sandbox PID 1 is bwrap or the command. Unreadable fails closed. Hosts that legitimately run hub in a container already use `person.checkProcesses: false`.
3. **macOS:** measure, don't guess. On a macOS CI runner (a throwaway job that runs shell commands only), run `ps -o pid,ppid,command -p <parent>` and `ps -ax` under `sandbox-exec` with a profile like Codex's (read Codex's Seatbelt profile from its open-source repository first). Record whether parents are visible. If they are hidden or blocked, `inSandbox` gets a macOS signal (an unreadable parent or process list, which already fails closed). Codex also sets `CODEX_SANDBOX=seatbelt` in sandboxed commands; treat it as extra evidence only, since an AI can unset an environment variable.

## Left out
- A privileged sandbox (root, PID namespace plus fresh `/proc`, no user namespace) passes every check. That is AH-0241 (separate AI user), Casey's decision.
- Windows.

## Risks
- `/proc/1/comm` could refuse legitimate hosts (containers, unusual init). Mitigation: the existing setting and a clear refusal message.
- The macOS result may show Seatbelt hides nothing; then the answer is "no change", recorded as a note.
- Fixtures drift from real sandbox output. Mitigation: record the measuring command beside each fixture.

## Rough steps
1. Spec the three Linux changes and the macOS measurement (small).
2. Dev: update `inSandbox`, tests and README limits; run the macOS measurement once and record the result as a hub note.
3. Review by a different AI (Codex or Grok), then PR for Casey.

## Go / no-go
**Go.** It is possible (reads `/proc` only), within vendor terms (no change to how any AI is run, signed in or billed), and small. Open item for the work phase: the macOS measurement needs a Mac or macOS CI runner; if none is available, ship the Linux part and leave macOS as a recorded limit.
