# Agent Hub rules

| Rule | Rationale | Setting and command | Enforcement | Tests |
| --- | --- | --- | --- | --- |
| Per-AI parallel-run cap | Keep Hub-started work within ordinary individual subscription use and limit background fan-out. | [`agents.<ai>.maxParallel`](settings.md#agentsaimaxparallel), default 1, maximum 2. Use `hub config get\|set\|unset agents.<ai>.maxParallel`. | CLI, MCP, and daemon dispatch share the same per-computer reservation and scheduler. A slot lasts until the runner and its job processes exit. Each future Hub-managed fan-out session must reserve a slot through dispatch. | AH-0164 cases in [unit.test.js](../test/unit.test.js) and [firestore.test.js](../test/firestore.test.js). |
