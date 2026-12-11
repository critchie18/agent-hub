# Vendor terms compliance log

Casey's intent, in his words (2026-12-09): "I am absolutely not trying to get around or bypass any terms or conditions. I'm not trying to take advantage of grey areas or loopholes. My intent is to stay within what the terms and conditions allow from each vendor all in a single hub."

This file is the running record of how Agent Hub uses each AI, what each vendor's terms say about that use, and what has been decided or is still open. Every AI that works on this repository keeps it current: **before changing how any AI is run, signed in, or billed, read this file; after the change, add a dated entry to the log at the bottom.** Where something is unclear, it is listed under "Open questions" until the vendor answers or the use is changed so that it is clearly allowed. Unclear is never treated as permission: no new automation is built on an unclear use, and Casey decides what happens in the meantime.

## How Agent Hub operates

Confirmed by Casey, 2026-12-09.

**Who it's for.** People who don't write code and want to build software with AI, with every change reviewed by a different AI. Each person uses their own subscriptions on their own machine. Nothing is resold, and no one's subscription serves anyone else.

**What the person does**
- Describes the problem or idea in plain words to any of the AIs; the AI writes the issue.
- Answers business questions the AIs raise (the AIs record them and carry on with other work).
- Approves and merges every pull request.
- Approves every deploy. No AI merges or deploys.

**What the AIs do**
- Read the issues, plan, write code and open pull requests.
- Review each other's work. A different vendor's AI always does the review.

**How each AI is used**
- Only through the vendor's own unmodified product, signed in with the person's own personal subscription:
  - the vendor's own cloud service where it has one (for example Claude Code on the web, Codex reviewing pull requests on GitHub), signed in through the vendor's own website; or
  - the vendor's own command-line app (Claude Code, Codex, Antigravity, Grok Build, Muse Code) on the person's own computer or server.
- No API keys, no pay-as-you-go or overage, no copied or shared sign-ins, and no subscription sign-in put into anyone else's cloud or a build server.
- At most one or two jobs per AI at a time (`agents.<ai>.maxParallel`, default 1).
- When an AI reaches its usage limit, the hub stops using it and hands the work to another AI. It never retries around or splits work to get past a limit.

**Not decided yet.** The repository is public. Making it private is acceptable if a vendor's terms call for it.

## Vendor status

Last checked 2026-12-09 unless noted. "Clear" means the vendor's own pages allow this use; "unclear" means they neither clearly allow nor forbid it.

| AI | How the hub uses it | What the vendor says | Status |
| --- | --- | --- | --- |
| Claude (Anthropic), Pro | Claude Code; background jobs with `claude -p`; Claude Code on the web | Using the plan in Claude Code, including `claude -p`, counts against the plan's normal limits ([support article](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)). Subscription sign-in is for "ordinary use of Claude Code", and plan limits assume "ordinary, individual usage"; products built for others should use API keys ([Claude Code legal](https://code.claude.com/docs/en/legal-and-compliance)). Anthropic doesn't allow other companies' apps to use Claude subscriptions. | Unclear: whether jobs started automatically by the hub around the clock count as ordinary individual use |
| ChatGPT (OpenAI), Plus | Codex CLI `codex exec`; Codex cloud reviews on GitHub | Signing in with a ChatGPT account for automation is documented for "trusted private automation", with API keys recommended, and "do not use this workflow for public or open-source repositories" ([Codex CI/CD auth](https://developers.openai.com/codex/auth/ci-cd-auth)). Codex cloud reviews are OpenAI's own product. | Unclear: that page is about CI runners; this repository is public |
| Google AI Pro | Antigravity CLI `agy -p` | Reported Dec 1, 2026 terms update allows running the unmodified CLI headless and calling it from another tool; credential extraction and account rotation stay forbidden ([report](https://aicoder.com/news/news-20261201-google-antigravity-terms-update-call-agy-harness-from-other-harnesses-violations-only-suspend-agy-not-google-account-varun-mohan)). Not yet read on Google's own page. | Likely clear; confirm on Google's own terms page |
| Grok (xAI) | Grok Build CLI; Grok in Cursor (included usage only) | Headless use is a documented feature of Grok Build. No terms found that address it on a subscription either way. | Unclear |
| Muse Code (Meta), Everyday ($5/month) | `muse exec`; issue triage and research only | Meta's Model API terms (version of Dec 2, 2026, read 2026-12-10, [terms](https://dev.meta.ai/legal/terms-of-service)): a Coding Harness Subscription's key or credential is for use only inside the coding harness, never outside it or to get around the plan's usage limits or billing (3.2). Nothing in them forbids automated or unattended use, and they speak of actions "executed automatically or with manual (human) review" (16.1). No sharing keys or reaching Meta through a gateway or proxy (10.1(i)), no evading rate limits (10.1(xii)), no excessive use for the plan (10.1(xiii)). Subscription use is in Contributor mode by default (3.3). Meta's help page still points automation at a paid API key ([Meta](https://dev.meta.ai/help/subscriptions/what-is-a-muse-code-subscription)). | Likely clear for `muse exec` on the subscription. Still to read: Meta's separate Subscription Terms, which define "Additional AI Usage" (extra paid usage) |
| GitHub | All AIs push branches and comment as the person's account | — | Not yet reviewed |

## Known gaps in the hub itself

- **Sign-in check reads credential files.** `src/signin-guard.js` opens each AI's sign-in file and reads its contents to spot copied sign-ins. That breaks the hub's own rule never to read credential files. Tracked as AH-0166.
- **Other guardrails from the Dec 5 review**, all still open: usage limits as a stop sign for every AI (AH-0163; background jobs that hit a limit now pause the AI instead of failing, Dec 10), per-AI parallel cap (AH-0164), Muse contributor mode and step caps (AH-0165), human merge and deploy gates in code (AH-0167). Umbrella: AH-0162.

## Open questions

- Ask Anthropic, OpenAI, xAI, Meta and Google, in writing, whether the use described above is allowed on their consumer plans. Drafts: [vendor-questions.md](vendor-questions.md); Casey sends them and the answers go in the log.
- Should the repository be private? (Casey: acceptable if needed.)

## Log

Newest last. Each entry: date, who, what happened or was decided, and where it is recorded.

- 2026-12-02 — Casey: the hub may run Antigravity headless (`agy -p`) for jobs (hub note n-bhjht).
- 2026-12-05 — Grok (grok-bot): vendor terms review from official pages; found no current use clearly prohibited, filed P0 guardrails AH-0162 to AH-0167 (hub note n-w9vw4). The full report was not yet imported into the repository (AH-0162).
- 2026-12-06 — Casey paused the loop on pvm-ai: jobs ran as the operator account, so an AI job could reach the operator's settings. Fix: AH-0241 (separate AI account).
- 2026-12-09 — Casey: only Casey merges and approves deploys; cloud deploy sign-ins (Google Cloud, Firebase, Cloudflare) stay on the operator account and never on the AI account (hub note n-xqwrb).
- 2026-12-09 — Casey: no workarounds; anything worked around is documented and filed as an issue (#334, #335).
- 2026-12-09 — Claude: OpenCode considered and not adopted. It adds no usage, Anthropic forbids Claude subscriptions in third-party apps, and Codex works there only through unofficial add-ons.
- 2026-12-09 — Claude: re-checked each vendor's terms (table above); found the credential-file reading gap (AH-0166) and the open questions above. Casey confirmed the operating description and his intent.
- 2026-12-10 — Claude: the server installer (AH-0266 stages 5 to 7, `install.sh --server`) installs each AI's official CLI for the AI account (hub-ai) from the vendor's own installer, and asks the person to sign in to each one as that account, in the terminal, with their own subscription (for Claude, `claude auth login --claudeai`, the subscription sign-in, never `--console`). That is a fresh native sign-in by the same person on the same computer: nothing is copied from the operator's account, no API key is used, and the installer never opens a credential file (hub's own `hub signin` check runs each CLI's status command). GitHub for the AI account is a fine-grained token the person makes, limited to the hub's repositories with Contents and Pull requests access only. AI jobs switch to the AI account only once hub finds an AI signed in there. Not checked: whether any vendor limits how many places one subscription is signed in at once; none of the pages in the table mention a limit. This changes which Linux account runs the AIs, not how they're used or billed, and settles none of the "Unclear" items above: turning the loop on stays Casey's decision.
- 2026-12-10 — Claude: fixes from Antigravity's review of the server installer (#343, PR #344). Codex's hub MCP entry now passes on named hub variables (`env_vars`: the job broker's socket, the job's identity, `HUB_HOME`), so a Codex job run as the AI account reaches the hub. No sign-in, key or token is passed on, and Codex still runs on the person's own ChatGPT sign-in. In the installer, sign-ins as the AI account are never offered or checked in CI or the cloud, nor with `AGENT_HUB_SKIP_LOGIN=1`. The AI account's GitHub sign-in must be exactly one fine-grained token, checked without reading the token (only `gh auth status`'s masked kind), and anything that can't be confirmed counts as unusable. Anything run as the AI account from a terminal gets a terminal of its own (sudo `use_pty`). No change to which plans are used or how they're billed.
- 2026-12-10 — Claude: when a background job ends with its AI's own usage-limit message, the hub now marks that AI out until the limit resets and gives the task to another AI, instead of counting a failed run (part of AH-0163). This matches "How each AI is used" above: the hub stops using an AI at its limit and never retries around it. Nothing changes in how any AI is signed in or billed; the hub only reads the end of the job's own output and, when that gives no reset time, the AI's own usage command (`hub usage`, which spends no usage). Settles none of the "Unclear" items above.
- 2026-12-10 — Claude: Casey's rules for which AI does what are now enforced in code, not only in instructions (AH-0191, part of AH-0167). Muse Code gets only issue triage and research jobs: the hub never starts, offers or accepts code, rework, review or deploy work from it (setting `agents.<ai>.kinds`; only Casey, at a terminal, can widen it). Every AI's work is reviewed by a different AI unless Casey turns a project's review gates off; no AI can skip a review with `--force`, turn the gates off, accept a GitHub review in place of the hub's own, or act under another AI's name inside a hub job. This changes which jobs the hub gives each AI, not how any AI is signed in or billed. Muse runs fewer jobs, and other AIs run a review for each phase's work where gates were off before, which uses some of their plan allowances (each review is one job, as before). Settles none of the "Unclear" items above.
- 2026-12-10 — Claude: read Meta's Model API terms of service ("Last updated: December 2, 2026", https://dev.meta.ai/legal/terms-of-service) for Muse Code. Casey is on the Muse Code Everyday plan ($5/month). What they say about how the hub uses Muse: nothing forbids automated, unattended or CI use, and the disclaimer covers actions the service takes "automatically or with manual (human) review" (16.1). Casey is responsible for everything Muse does on Casey's behalf, including commands it runs and files it changes (4.1, 16.1), which is why Muse's sandbox and the hub's review rules matter. The subscription's key or credential may be used only inside the coding harness (the Muse Code app) and never outside it or to get around the plan's usage limits or billing (3.2). No giving the key to anyone else or reaching Meta through a gateway, proxy or similar (10.1(i)); no getting around rate limits or usage quotas (10.1(xii)); no use that is excessive for the plan (10.1(xiii)); Meta may throttle, limit or cut off access without notice (11). Subscription use is in Contributor mode by default, so Meta may use the sessions under its Contributor terms (section 6) until Casey changes the setting in the Meta account; the change only applies from then on (3.3). Meta can charge a payment method automatically when use reaches a limit Meta sets (13.2(i)); subscription use isn't charged that way, but any use outside the subscription is (13.4). The plan's allowance expires at the end of each period and does not roll over (13.4). How the hub fits: it runs only the `muse exec` command on Casey's own sign-in, never passes a Muse key to anything else, stops using Muse at its limit and never retries around it (AH-0163), and gives Muse only light triage and research jobs (AH-0191), which suits the $5 plan. Still to do: Casey checks two settings in the Meta account (any automatic charge or pay-as-you-go past the allowance is off; Contributor mode or Standard, Casey's choice), and the hub gets a check or reminder for both (#360). Not read yet: Meta's separate Subscription Terms, which define "Additional AI Usage". Changes no code and nothing about how Muse is signed in or billed.
- 2026-12-11 — Claude: the server installer's sign-ins for the AI account now run as a step of their own, talking to the person's terminal directly instead of passing through the install log (#375): on Ubuntu 26.04 the keyboard never reached them. Same sign-in commands, same person, own subscription, a fresh sign-in on the same computer; links, codes and tokens still never go into the log, and sign-ins are still never offered in CI or the cloud. No change to which plans are used or how they're billed.
