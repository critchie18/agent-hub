/** Plain-language guides shown by `hub help <topic>`. */

import { PROCESS_RULE } from './protocol.js';

export const TOPICS = {
  process: {
    summary: 'follow the hub workflow, from task to deploy',
    text: `The Agent Hub process
=====================

${PROCESS_RULE}

1. Create or claim a hub task. Follow its phase and role.
   Phases: triage -> planning -> spec -> design -> dev -> test -> review -> runbook -> deploy -> done.
   Each task's workflow says which of them it goes through (hub workflow list, hub workflow steps).
2. Record phase work in the hub. A different AI reviews it with hub task review
   before it moves on (review gates are on unless the user turned them off).
3. Commit on a task branch with the task ID in the subject and the Agent trailer.
   Push the branch, open a PR, and link it with hub task link <id> pr <url>.
   Check that CI passes. Only the user merges.
4. After the user approves the deploy, follow the runbook, check that it works, and record it in the hub.`,
  },
  project: {
    summary: 'turn the hub on for a project, and your first handoff between two AIs',
    text: `Setting up a project
====================

1. Open a terminal in the project's folder (on Windows: PowerShell).
   If the project lives on GitHub, use your local copy of that repository, so
   the AIs can save (push) their work for each other.

2. Turn the hub on for it:
     hub setup-project
   This adds a short "Shared hub" section to two files in the folder:
     AGENTS.md   read by Codex, Antigravity, Grok and Muse
     CLAUDE.md   read by Claude Code
   Anything already in those files is kept. Commit them like any other file.

3. Optional: add work for the AIs to pick up:
     hub add "Add a dark mode" --priority 1
   (Or just tell the AI what you want; it adds tasks itself.)

Your first handoff
------------------
1. Start one AI in the folder, for example:   claude
   It runs "hub start", reads the last handoff, and takes a task.
2. Work as normal. When it's near its usage limit (or you want to switch),
   tell it: "stop and hand off". It saves its work and records where it
   stopped (hub handoff).
3. Start another AI in the same folder, for example:   codex
   Say: "continue". It reads the handoff and carries on.

Useful commands
---------------
  hub status        what's happening in this project
  hub last          recent handoffs
  hub tasks         the to-do list
  hub out claude --until "tomorrow 9am"    note that an AI is out of usage

Other computers: the hub is shared, so the same project on another computer
sees the same tasks and handoffs (run "hub setup-project" there only if the
files aren't in the repository yet).

Check that everything is ready:   hub doctor`,
  },

  signin: {
    summary: 'sign in to each AI app, GitHub and Google (and what to do when one expires)',
    text: `Signing in
==========

Each AI app has its own account. Sign in to each once per computer; they stay
signed in until the sign-in expires or you sign out. "hub doctor" shows which
ones are signed in, and "hub signin" checks each one the way hub does before a job.
On a server that runs AI jobs as a separate AI account (install.sh --server), the
installer asks you to sign in to each AI as that account; "hub signin --user hub-ai"
checks them there.

Use each vendor's official CLI and your own local subscription. Hub asks the
CLI for sign-in status and checks only credential-file metadata. If Doctor
reports an unverified launcher, install the vendor CLI and check which command
comes first on PATH. For a dedicated custom installation, add its absolute
directory to agents.<agent>.installRoots in ~/.agent-hub/config.json.
Hub sends whole tasks to Antigravity through agy. Never relay raw model calls
from another agent loop through Antigravity, Claude Code, Codex, Grok Build,
or Muse Code.

  App              How to sign in                          Account it uses
  ---------------  --------------------------------------  ----------------------
  Claude Code      claude auth login   (or just: claude)   your Claude plan
  OpenAI Codex     codex login                             your ChatGPT plan
  Grok Build       grok login                              SuperGrok / X Premium+
  Antigravity      agy   (then follow the sign-in prompt)  your Google account
  Muse Code        muse login                              your Meta account
  Claude Desktop   open the app and sign in (Windows)      your Claude plan
  Cloudflare (cf)  cf auth login                           your Cloudflare account

The hub itself needs two more sign-ins (the installer does both for you):

  Google           gcloud auth application-default login
                   gcloud auth application-default set-quota-project <project-id>
                   then: hub init <project-id>
                   Use the Google account that owns the Firebase project.
  GitHub           gh auth login --web      then   gh auth setup-git
                   Lets the AIs push your work, so another computer gets it.

When a sign-in expires
----------------------
The app usually says so. Run the same sign-in command again. For the hub, if
it says Google didn't accept the sign-in, run:
  gcloud auth application-default login

No browser on this computer (for example over SSH)?
  claude: copy the link it prints into a browser on another device
  codex:  codex login --device-auth
  grok:   grok login --device-auth
  gcloud: gcloud auth application-default login --no-browser
  gh:     gh auth login (choose "Login with a web browser", open the link on another device)
  cf:     cf auth login --no-browser

Check everything at once:   hub doctor`,
  },
};

export function topicList() {
  return Object.entries(TOPICS)
    .map(([name, t]) => `  hub help ${name.padEnd(10)} ${t.summary}`)
    .join('\n');
}
