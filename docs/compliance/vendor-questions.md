# Questions to each vendor (drafts)

Casey sends these himself, through each vendor's own support channel, and records the answer in the log in `vendor-terms-log.md`. Each one describes the same setup, then asks one specific question. Nothing in them asks for an exception; they ask whether this use is allowed as it is.

## The setup (same text for every vendor)

> I use a small open-source tool I run myself (Agent Hub) to build software with AI. I'm not a programmer. I describe a problem in plain words to an AI, the AI writes it up as an issue, and then the AIs plan, write code and open pull requests on GitHub. A different AI reviews each change. I approve and merge every pull request myself and approve every deployment myself; the AIs ask me any business questions.
>
> Each AI is used only through its vendor's own unmodified app or cloud service, signed in with my own personal subscription. There are no API keys, no shared or copied sign-ins, no pay-as-you-go, and nothing is resold or used for anyone else. The tool runs on my own server and starts the vendor's command-line app for a task, at most one or two at a time per AI. When I reach my plan's usage limit, the tool stops using that AI until the limit resets.

## Anthropic (Claude Pro), via support.claude.com

> On my Claude Pro plan, is it within the Consumer Terms for my own tool, on my own server, to start Claude Code non-interactively (`claude -p`) for tasks like these, without me typing each request, with usage counted against my plan's normal limits? If not, what is the allowed way to do this on a consumer plan?

## OpenAI (ChatGPT Plus), via help.openai.com

> On my ChatGPT Plus plan, is it within the terms for my own tool, on my own private server, to run `codex exec` signed in with my ChatGPT account for tasks like these? Your CI/CD sign-in guide says not to use that workflow for public or open-source repositories; my repository is public, but the sign-in stays only on my own server and never in CI. Is that allowed, or should the repository be private?

## xAI (Grok), via xAI's support page

> On my Grok subscription, is it within the terms for my own tool, on my own server, to start the Grok Build CLI non-interactively (headless) for tasks like these, signed in with my own account?

## Meta (Muse Code), via dev.meta.ai/help

> On my Muse Code subscription, is it within the terms for my own tool, on my own server, to start the Muse Code CLI non-interactively (`muse exec`) for issue triage and research, signed in with my own account? Your help page says the subscription works only through the Muse Code CLI while signed in; this uses only the CLI. Or is a Model API key required for this?

## Google (Antigravity, Google AI Pro), via the Antigravity support forum

> Since the December 1, 2026 update to the Antigravity terms, is it within the terms for my own tool, on my own server, to run the unmodified `agy -p` headless for tasks like these on my personal Google AI Pro plan?
