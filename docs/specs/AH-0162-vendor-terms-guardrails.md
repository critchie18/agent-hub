# AH-0162 spec: vendor terms compliance guardrails (umbrella)

Built from [AH-0162 plan](../plans/AH-0162-vendor-terms-guardrails.md) (planning review PASS by Claude on PR #181, merged 2026-12-09). GitHub issue: `#166`. Related records: finding `n-w9vw4` (2026-12-05 verified review), compliance log PR #336 (`docs/compliance/vendor-terms-log.md`, which explicitly left importing the December 5 report open under AH-0162), and open question `n-4z7pg` (requesting the original source file from `box` or Casey's confirmation if superseded).

This umbrella task is documentation and child-task tracking only. It changes no runtime code, settings, authentication, or billing. Behaviors are numbered `B<section>.<n>` and every behavior maps to one or more checks `C<n>` in the verification matrix at the end.

## 1. Importing the verified December 2026 report

- **B1.1 Source provenance and fail-closed handling when the source file is unavailable.**
  - The content of `docs/research/terms-review-2026-12.md` must come verbatim from the original verified report at `/home/box/.agent-hub/runs/specs/terms-review-2026-12.md` (either imported directly on `box` or supplied verbatim by Casey via a branch, repository attachment, or hub record).
  - A delegated job running on another computer (such as `pvm-ai`) must **not** attempt to read `/home/box/.agent-hub/runs/specs/terms-review-2026-12.md` (a denied local-path read aborts headless Antigravity jobs; see AH-0203) and must **not** reconstruct, paraphrase, or synthesize the report from `n-w9vw4`, `docs/compliance/vendor-terms-log.md`, or memory.
  - **Refusal / block behavior in `dev`:** If the `dev` runner does not have the verbatim source file, it must not create or commit `docs/research/terms-review-2026-12.md`, must not advance `AH-0162` out of `dev`, must ensure an open `question` note requests the source file from Casey (reusing `n-4z7pg` if still open), and must hand off via `hub handoff --agent <name> --task AH-0162` with the exact block reason:
    `Blocked: verbatim source file /home/box/.agent-hub/runs/specs/terms-review-2026-12.md is unavailable on this runner (see question n-4z7pg). Obtain the original file from box or Casey before importing.`
- **B1.2 Target path, encoding, and formatting-only preservation.**
  - Create `docs/research/` if absent and commit the report at `docs/research/terms-review-2026-12.md` using UTF-8 encoding, LF (`\n`) line endings, no trailing whitespace, and a single trailing newline.
  - Preserve all wording, findings, vendor clauses, quoted text, URLs, and the `2026-12-05` CT verification date verbatim from the original report.
  - Allowed formatting-only edits are strictly limited to: CRLF-to-LF conversion, stripping trailing whitespace, ensuring a trailing newline, and non-substantive Markdown spacing/fence/table alignment fixes needed for clean GitHub Flavored Markdown rendering that alter zero words, numbers, quotes, clause citations, URLs, or dates.
  - **Edge case — secrets or one-computer paths inside the source file:** Before committing to this public repository, inspect the source text for credentials, API keys, OAuth tokens, private keys, or unintended private host secrets. If any secret is present, do not commit it and do not silently rewrite prose; stop, record a `question` note for Casey naming the affected section (without pasting the secret), and hand off so Casey can approve redaction (`[REDACTED]`) or keep the file private.
  - **Edge case — target file already exists on `main`:** Diff the existing file against the original report before editing; never replace verified content with a summary or older draft.
- **B1.3 Provenance record in the dev PR and task link hygiene.**
  - The `dev` PR description must record:
    1. How the original file was obtained (imported on `box` or supplied verbatim by Casey).
    2. The SHA-256 checksum of the source file and the committed `docs/research/terms-review-2026-12.md` (identical when unmodified), plus the full formatting-only `diff -u` / `diff -w` output if any formatting normalization was applied, proving zero substantive changes.
    3. Confirmation that all wording, findings, clauses, URLs, and the `2026-12-05` CT verification date are preserved and no secrets are included.
  - Once `docs/research/terms-review-2026-12.md` is committed, update AH-0162's `research` link with `hub task link AH-0162 research docs/research/terms-review-2026-12.md`, replacing the one-computer path `/home/box/.agent-hub/runs/specs/terms-review-2026-12.md` so `hub doctor`'s AH-0203 local-path check no longer flags AH-0162.

## 2. README `Vendor terms guardrails` section

- **B2.1 Placement and heading.**
  - Add a `### Vendor terms guardrails` subsection inside `README.md`'s existing `## Goal` section (immediately after the five-vendor terms/docs table and before `## What it keeps track of`).
  - Keep all existing paragraphs and the vendor table in `## Goal` intact.
- **B2.2 Content and links.**
  - Keep the subsection concise (roughly 6–15 lines):
    - Link to `[the December 2026 vendor terms review](docs/research/terms-review-2026-12.md)` (noting it was verified against official vendor pages on 2026-12-05 CT) using a repository-relative Markdown link.
    - Link to `[the vendor terms compliance log](docs/compliance/vendor-terms-log.md)` so readers can also see the running record of subsequent terms updates and decisions.
    - Briefly list the five P0 guardrail areas tracked under AH-0162 (`F1`–`F5`):
      - **F1 (`AH-0163`):** treat vendor usage limits as a hard stop (no retry storms or splitting; one signed-in account per AI per computer).
      - **F2 (`AH-0164`):** enforce a configurable per-AI parallel-run cap (default 1).
      - **F3 (`AH-0165`):** set Muse Contributor mode explicitly on every run and bound unattended CLI runs (`--max-model-steps` and per-CLI run caps).
      - **F4 (`AH-0166`):** run only unmodified native vendor binaries and never read credential-file contents.
      - **F5 (`AH-0167`):** enforce human merge and deploy approval gates (no AI merges or deploys).
  - Describe F1–F5 as tracked/required guardrails rather than asserting every unmerged child is already deployed, so the text stays accurate both before and after individual child PRs merge.
- **B2.3 Narrow README scope.**
  - Make no changes to any other section of `README.md` in the umbrella documentation PR. Child tasks own their own settings, CLI, and automated-loop README updates.

## 3. Compliance log synchronization

- **B3.1 Dated import entry in `docs/compliance/vendor-terms-log.md`.**
  - Because the umbrella documentation PR makes no change to how any AI is run, signed in, or billed, do **not** alter the existing `Vendor status` table or rewrite the historical 2026-12-05 log entry (which noted the report was not yet imported).
  - Append one dated entry to the `## Log` section at the bottom of `docs/compliance/vendor-terms-log.md` recording that the verified 2026-12-05 report was imported verbatim at `docs/research/terms-review-2026-12.md` and linked from `README.md`, with no changes to runtime behavior, sign-in, or billing.

## 4. Child task tracking, PR hygiene, and closure gate

- **B4.1 Five P0 children tracked independently.**
  - AH-0162 tracks the following five P0 children to `done`, each on its own branch with cross-vendor reviews, PR, passing CI, Casey merge, and Casey-approved deploy where applicable:
    1. **AH-0163 (F1):** Stop dispatch at vendor usage limits and enforce one account per AI.
    2. **AH-0164 (F2):** Enforce configurable per-AI parallel-run caps.
    3. **AH-0165 (F3):** Set Muse contributor mode and model-step limits explicitly, and bound CLI runs.
    4. **AH-0166 (F4):** Use unmodified vendor binaries and stop reading credential-file contents.
    5. **AH-0167 (F5):** Enforce the human merge and deploy approval gates.
  - No runtime code, config schema, test suite, account/billing change, merge, or deploy belongs in the umbrella documentation PR.
- **B4.2 Umbrella PR workflow and non-premature issue closure.**
  - Open the umbrella documentation PR from an `ah-0162-*` feature branch against `main` (never push directly to `main`), with commit subjects starting with `AH-0162:` and trailing `Agent: <name>@<host>` lines.
  - **Edge case — preventing GitHub auto-close of `#166`:** Both the spec PR and the umbrella documentation PR must reference `#166` with `Refs #166` and must **not** use closing keywords (`Closes #166`, `Fixes #166`, `Resolves #166`) while any of AH-0163..AH-0167 remains open. Otherwise merging the documentation PR auto-closes issue `#166` and prematurely closes AH-0162 during GitHub sync.
  - Link the PR on AH-0162 (`hub task link AH-0162 pr <url>`), obtain a cross-vendor `pass` via `hub task review`, wait for all required CI checks to pass, and leave merging to Casey only.
  - **Edge case — documentation PR merged before all children finish:** After Casey merges the documentation PR while one or more of AH-0163..AH-0167 are still open, keep AH-0162 open (do not mark `done` and do not run repetitive no-op jobs on AH-0162); record a task note/handoff listing the remaining children and their phases.
- **B4.3 Closure precondition (`hub done AH-0162`).**
  - AH-0162 may be marked `done` (via `hub done AH-0162`) **only** when every condition below is verified true:
    1. The umbrella documentation PR is `MERGED` into `main`, and `docs/research/terms-review-2026-12.md` exists on `main`.
    2. `README.md` on `main` contains `### Vendor terms guardrails` with working relative links to `docs/research/terms-review-2026-12.md` and `docs/compliance/vendor-terms-log.md`.
    3. `hub task show AH-0162` shows `research: docs/research/terms-review-2026-12.md` (no one-computer `/home/box/...` link).
    4. All five children (`AH-0163`, `AH-0164`, `AH-0165`, `AH-0166`, `AH-0167`) show `Phase: done` in Agent Hub.
    5. Finding `n-w9vw4` is updated to `--status fixed` with evidence citing the merged documentation PR and the five completed children, and `docs/compliance/vendor-terms-log.md`'s `Known gaps` section has been updated on `main` (via the final child PR or a small reviewed docs PR merged by Casey) to reflect closure.
  - **Edge case — premature closure refusal:** If any of conditions (1)–(4) is false, do **not** call `hub done AH-0162`. Keep AH-0162 open and record a task note or handoff with the exact message:
    `Cannot close AH-0162: missing prerequisites — <comma-separated list of unmerged doc PR / unlinked research path / incomplete child IDs with current phases>.`
  - **Edge case — child superseded or cancelled by Casey:** If Casey explicitly cancels or supersedes any of AH-0163..AH-0167 with a recorded replacement task ID in Agent Hub, verify every recorded replacement task is `done` (or record a `question` note for Casey confirming closure eligibility) before calling `hub done AH-0162`.
  - **Edge case — Casey amends plan to drop the Dec 5 report import (via `n-4z7pg`):** If Casey answers `n-4z7pg` deciding that `docs/compliance/vendor-terms-log.md` supersedes importing the December 5 file, amend the plan and this spec through a reviewed PR before changing B1.1–B1.3 or B4.3.

## 5. Out of scope

- Runtime fixes, settings/config changes, account or billing changes, merges, and deployments (owned by AH-0163..AH-0167 and Casey).
- Re-auditing or rewriting the December 5, 2026 findings inside `docs/research/terms-review-2026-12.md` (subsequent terms checks belong in `docs/compliance/vendor-terms-log.md`).
- Merging any pull request or approving any deploy by an AI.

## 6. Verification matrix

Every behavior above has at least one concrete check to prove compliance during `dev`, cross-vendor `review`, and final closure:

| Check | Covers | Procedure and pass condition |
| --- | --- | --- |
| **C1** | B1.1 | **Missing-source fail-closed check (on a non-`box` runner without the verbatim file):** Confirm no read of `/home/box/...` is attempted, `docs/research/terms-review-2026-12.md` is not created, an open `question` note (`n-4z7pg` or equivalent) exists on `AH-0162`, `AH-0162` remains in `dev`, and `hub task show AH-0162` shows the B1.1 handoff message naming `/home/box/.agent-hub/runs/specs/terms-review-2026-12.md`. |
| **C2** | B1.2 | **Verbatim fidelity & hygiene check:** Compare the original report against `docs/research/terms-review-2026-12.md`: verify identical SHA-256 checksums, or verify `diff -u` / `diff -w` shows formatting-only edits with zero changes to wording, findings, vendor clauses, URLs, or the `2026-12-05` CT verification date. Confirm UTF-8/LF cleanliness with `git diff --check` (zero output, exit 0) and confirm a secret scan finds no tokens, keys, or credentials. |
| **C3** | B1.3 | **Provenance & task-link check:** Inspect the `dev` PR body for source provenance, SHA-256 checksum(s), and formatting diff (if any). Run `hub task show AH-0162` and confirm `research: docs/research/terms-review-2026-12.md` (no `/home/box/...` path), and confirm `hub doctor` reports no AH-0203 one-computer-path warning for AH-0162's `research` link. |
| **C4** | B2.1, B2.2, B2.3 | **README section & link check:** Inspect `git diff origin/main -- README.md` to confirm (a) `### Vendor terms guardrails` is placed inside `## Goal` after the vendor table and before `## What it keeps track of`, (b) existing `## Goal` text, the vendor table, and all other README sections are untouched, (c) relative targets `docs/research/terms-review-2026-12.md` and `docs/compliance/vendor-terms-log.md` exist on disk at the exact linked paths, and (d) F1 (`AH-0163`) through F5 (`AH-0167`) are summarized accurately without overclaiming unmerged work as deployed. |
| **C5** | B3.1 | **Compliance log check:** Inspect `git diff origin/main -- docs/compliance/vendor-terms-log.md` to confirm only a single dated import entry was appended under `## Log`, noting no runtime, sign-in, or billing change, and neither the `Vendor status` table nor the historical 2026-12-05 entry was rewritten. |
| **C6** | B4.1, Out of scope | **Scope & CI check:** Run `git diff --name-only origin/main` on the documentation PR branch and confirm only `docs/research/terms-review-2026-12.md`, `README.md`, and `docs/compliance/vendor-terms-log.md` changed (no `src/`, `test/`, `install.*`, or config edits). Run `git diff --check` and `npm test` locally (exit 0), and run `gh pr checks <doc-pr>` to confirm all required GitHub Actions CI checks pass. |
| **C7** | B4.2 | **PR hygiene & cross-vendor review check:** Inspect the PR branch (`ah-0162-*`), commit subjects (`AH-0162: ...`), commit trailers (`Agent: <name>@<host>`), and PR body (`Refs #166`, no `Closes`/`Fixes`/`Resolves #166` while any child is open). Run `hub task show AH-0162` to verify a cross-vendor `pass` review was recorded by an AI from another vendor, and verify only Casey merges the PR. |
| **C8** | B4.3 | **Umbrella closure gate check:** Before calling `hub done AH-0162`, verify: (a) `gh pr view <doc-pr> --json state,mergedAt` is `MERGED` and `docs/research/terms-review-2026-12.md` exists on `main`; (b) `rg "docs/research/terms-review-2026-12\.md" README.md` matches inside `### Vendor terms guardrails` on `main`; (c) `hub task show AH-0162` shows `research: docs/research/terms-review-2026-12.md`; (d) `hub task show` for each of `AH-0163`, `AH-0164`, `AH-0165`, `AH-0166`, and `AH-0167` reports `Phase: done` (or Casey-approved replacements all `done`); and (e) `hub show n-w9vw4` is marked `fixed` and `docs/compliance/vendor-terms-log.md` `Known gaps` is updated. Negative check: when any condition (a)–(d) fails, confirm `hub done AH-0162` is not called and the B4.3 refusal message is recorded in task notes/handoff. |
