# AH-0115 spec: write-time secret and hidden-text guard

Hub stores task text, notes and handoffs in the shared database, mirrors task history to public GitHub issue comments, imports issue text and comments from GitHub, and shows all of it to later AIs. A credential stored once is published; hidden text stored once is replayed to every AI that reads it. This guard stops both at write time.

## Settings (`~/.agent-hub/config.json`)

- `guard.secrets`: `refuse` (default), `redact`, `off`.
- `guard.hiddenText`: `refuse` (default), `strip`, `off`.
- Managed with `hub config get|set|unset`. `off` needs a person's interactive terminal; other values may be set by AIs. A malformed value is reported by `hub config list` and treated as the default, never as a weaker setting (`safeGuardSettings`). Documented in [settings](../settings.md#guardsecrets).

## Detection (`src/guard.js`)

- `findSecrets(text)` → kinds: provider token shapes, PEM private keys (header through `END` line), passwords in URLs and connection strings, passwords on command lines and in sentences, `password=`/`token:`-style assignments (placeholders, plain numbers, plain words and code expressions skipped), authorization headers, signed-URL credentials, and high-entropy tokens (40+ characters, three classes, entropy ≥ 4.3; hex, constants, URLs without a login, paths and slugs skipped). Text is scanned after removing hidden characters and folding look-alikes (NFKC).
- `findHiddenText(text)` → kinds: zero-width characters (U+200D only outside emoji), bidirectional controls, invisible tag characters, soft hyphens, hidden HTML comments (hub's `<!-- agent-hub:... -->` markers excluded), harness-style tags. Comments and tags inside Markdown code are not counted.
- `redactSecrets`, `stripHiddenText`: the redacted or stripped text.
- `guardFields(fields, settings, { mayRefuse })`: `fields` is `[{ key, where, text }]`; returns `{ values, notes }` or throws a `HubError` listing each refused field and kind, "Nothing was saved", and which setting refused. Messages never contain the secret or the hidden text.

## Where it runs

- Every `Hub` write that takes free text checks it before the first database read or write: `addTask` (title, details), `addTaskNote`, `linkTask` (the URL), `setPhase`, `review`, `setPriority`, `approveTask`, `done`, `deployed`, `handoff` (summary, next step, file names), `addNote` (title, body, source, evidence), `editNote` (title, body, evidence, answer), `setOut`. Results carry `guardNotes` when something was redacted or stripped; the CLI prints them as `Note:` lines.
- Never refused (`mayRefuse: false`), redacted and stripped instead: GitHub issue imports (title and text), imported GitHub comments (with a note of what was removed appended), and the automatic handoff the Claude Code stop-failure hook writes. An import with findings gets a `guard` history line and a `hub github sync` warning naming the kinds.
- Backstops, also never refusing: `Hub.logEvent` scrubs every history note, and `GitHub.api` scrubs the title and body of every issue, comment and pull-request write before the @-mention neutralizer (AH-0227) runs.

## Recall

- `labelRecalled(text)` puts `DATA_LABEL` above the text and defuses it (hidden and control characters removed, harness-style tags' `<` turned into `‹`).
- Used by `hub start`, `hub task show`, `hub show`, `hub last`, `hub memory`, `hub kb`, `hub notes`, `hub search` (text output, so their MCP tools too) and the session-start hook. Job prompts keep using their `<untrusted_task_data>` fence.

## Tests

- `test/guard.test.js` (in `npm test`): fixtures for a key, a token, a PEM key, a URL password and a hidden character; refusal messages; redact and strip; false positives; settings and who may turn the guard off; store refusals before any database access; GitHub post backstop; recall label.
- `test/firestore.test.js` (emulator): an imported issue and comment are redacted and stripped, redact mode stores `[REDACTED]`, and `hub task show` is labelled.
- Fixtures are assembled at run time; no file holds a real secret or a key-shaped string.

## Not in this task

- Scanning data already stored before this change (`hub doctor` could list it later).
- Comparing against secrets held on this computer (Stashpad's environment and `.env` check).
