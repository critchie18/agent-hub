# AH-0012 · Keep delegated prompts within Windows command limits

## Goal

Deliver the complete delegated prompt even when the task text alone exceeds the 8,191-character limit of Windows Command Prompt. [Microsoft Learn](https://learn.microsoft.com/en-us/troubleshoot/windows-client/shell-experience/command-line-string-limitation)

## Changes

- Keep the full UTF-8 instructions in the existing run file for work, rework, review and `hub ask` jobs. Preserve the current short file instruction for Claude, Codex and Antigravity and the native prompt-file options for Grok and Muse. The command length should be independent of task text.
- Validate the file reference through native executables and Windows batch shims. Preserve the exact path to the readable run file, including literal percent signs that `pointer()` currently rewrites. Limit any launch changes to what prompt delivery requires.

## Out of scope

Runner permissions and sign-in, task routing, prompt content, and general command-launch changes.

## Tests

- Extend the existing spawn-stub test to cover all five runners. Compare short and oversized jobs using the same run path, assert that the launch arguments stay the same, and verify the saved file preserves the complete prompt.
- In Windows CI, run a real `.cmd` fixture that uses the received reference to read the saved prompt. Use a path with spaces, Unicode and a literal percent sign, and job text exceeding 8,191 characters with quotes, percent signs, backslashes, newlines and Unicode. Assert successful launch and exact file content. Use local fixtures so the test needs no vendor sign-in or live AI calls.
