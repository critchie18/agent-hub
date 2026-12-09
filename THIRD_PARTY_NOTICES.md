# Third-party notices

Agent Hub is released under the MIT License (see `package.json`). This file lists every piece of third-party code copied, ported or adapted into Agent Hub. The full license texts are in [`third_party/licenses/`](third_party/licenses/).

Rules for adding an entry:

1. Only code under a license that allows reuse in an MIT project (MIT, Apache-2.0, BSD) may be included. Never GPL, AGPL, a source-available license, or code with no clear license.
2. Add a row below before the code is merged: project, source, commit, license, copyright holder, the Agent Hub files derived from it, and what changed.
3. Copy the full license text into `third_party/licenses/`. For Apache-2.0 projects, also copy the upstream `NOTICE` file if there is one.
4. Keep a short header in each derived file that names the source, its license and copyright holder, and says it was modified.

## Code included

| Project | Source | Commit | License | Copyright | Agent Hub files |
|---|---|---|---|---|---|
| Stashpad | https://github.com/laaielichter/Stashpad (`src/security.mjs`, `test/secrets.test.mjs`, `test/security.test.mjs`) | `7e69d2174b05e139ee50a66b125688f671ccb92f` | MIT ([text](third_party/licenses/Stashpad-MIT.txt)) | Copyright (c) 2026 laaielichter | `src/guard.js`, `test/guard.test.js` |
| shared-agent-memory | https://github.com/dan-calin/shared-agent-memory (`lib/secrets.js`) | `29e96c663a43da557c25132c4d569bce9d9e6b12` | MIT ([text](third_party/licenses/shared-agent-memory-MIT.txt)) | Copyright (c) 2026 dan calin | `src/guard.js` |
| plutos-multi-agent-memory (PLUT_OS) | https://github.com/Zeatrex01/plutos-multi-agent-memory (`lib/memory.mjs` uses `hasHiddenUnicode`, defined in `lib/context.mjs`) | `e5faf3af25fbe5426e4fd6679bb19bf8df81ad14` | Apache-2.0 ([text](third_party/licenses/plutos-multi-agent-memory-Apache-2.0.txt), [NOTICE](third_party/licenses/plutos-multi-agent-memory-NOTICE.txt)) | Copyright 2026 Zeatrex | `src/guard.js` |

## What changed

### Stashpad `src/security.mjs` → `src/guard.js` (AH-0115)

- **Used:** `findSecrets`, `findHiddenCharacters`, `redactSecrets`, `normalizeForScan`, the secret pattern list (including the `keep` group that leaves a name or flag readable), the harness tag list, `defuse` and `DATA_LABEL`.
- `findSecrets` and `redactSecrets` now return the kind of each finding as well as the text, so hub can name the field and kind without the value. A known provider shape is reported once, not also as a high-entropy token.
- Removed the comparison with this computer's environment variables and `.env` files (`localSecretValues`, `isSecretName`, `looksSecretValue`) and the dependency on Stashpad's `locate.mjs`. Hub checks shapes only.
- Added patterns from shared-agent-memory (below), and `pwd`, `client_secret`, `auth_token` and `private_key` to the assignment pattern. The private-key pattern now also covers the key body through its `END` line, so redaction removes the whole block.
- Assignment, URL-password, command-line and sentence patterns skip placeholders (`${DB_PASSWORD}`, `<your-password>`) plain numbers or words (`tokens: 128000`, `secret: required`), and code (`FIXTURES.token.text`, `guard?.secrets`, Markdown code spans, plain identifiers), so notes about code aren't refused.
- The hidden-character set is split into kinds (zero-width, bidirectional, invisible tag characters, soft hyphen) for messages, and adds U+061C and U+180E. U+200D counts unless it joins two emoji (Stashpad never counts it; PLUT_OS always does).
- The harness tag list is narrowed to names that aren't ordinary words or type parameters (`<user>`, `<document>`, `<parameter>` and `<important>` were dropped so `Array<User>` passes) and adds `untrusted*` and hub's own fence name. Detecting them, and hidden HTML comments (new), skips Markdown code.
- `DATA_LABEL` is reworded for the hub. `labelRecalled` (new) puts it above recalled text. Stashpad's `fence`, `findInstructionLikeText` (phrase list) and length caps are not used.
- Redaction keeps the original text and only folds it (NFKC) when a secret hides behind look-alike characters.

### Stashpad tests → `test/guard.test.js`

- Adapted the provider-shape samples and the "ordinary text is not flagged" cases from `test/secrets.test.mjs` and `test/security.test.mjs`, including Stashpad's way of building fake keys at run time so no file holds a key-shaped string. Kind names follow hub's list. The store, hook and environment-variable tests were not taken.

### shared-agent-memory `lib/secrets.js` → `src/guard.js` (AH-0115)

- **Used:** the extra provider patterns (AWS `ASIA` keys, Google OAuth client secrets `GOCSPX-`, PyPI tokens, Basic authorization, signed-URL credentials), `isPlaceholder`, `entropy` and `looksLikeOpaqueSecret` (40+ token characters, three character classes, entropy at least 4.3).
- Converted from CommonJS to an ES module. `scan`, `scanString` and `summary` (structural JSON paths) are not used; hub names fields itself.
- `isPlaceholder` also accepts `$NAME`, `%NAME%`, `{{ ... }}` and `<anything>`.
- `looksLikeOpaqueSecret` also skips runs of four or more short parts (paths, branch names, slugs), and the caller skips tokens inside URLs without a login and file paths.

### plutos-multi-agent-memory `hasHiddenUnicode` → `src/guard.js` (AH-0115)

- **Used:** `hasHiddenUnicode` and its character set (zero-width, BOM and bidirectional controls), with the rule that such text is refused on write.
- The set is merged with Stashpad's wider one (soft hyphen, U+2060–U+2064, U+200E/U+200F, invisible tag characters) and U+061C and U+180E, and U+200D between emoji is allowed. The refusal message names the field and kind, and a `strip` setting removes the characters instead.
