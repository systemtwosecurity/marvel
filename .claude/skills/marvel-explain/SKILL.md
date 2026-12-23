---
name: "marvel-explain"
description: "Print a single pack's purpose, scope, lesson count, top-5 most-injected lessons, and recent guardrail rules. Use this before editing a pack or when MARVEL surfaces a lesson from a pack you don't recognize."
disable-model-invocation: true
---
# Pack-level orientation

Print a single pack's purpose, scope, lesson count, top-5 most-injected lessons, and recent guardrail rules. Use this before editing a pack or when MARVEL surfaces a lesson from a pack you don't recognize.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Instructions


Print a single pack's purpose, scope, lesson count, top-5 most-injected lessons, and recent guardrail rules. Use this before editing a pack or when MARVEL surfaces a lesson from a pack you don't recognize.

## Usage

```
/marvel-explain <pack-name>
```

Example: `/marvel-explain api-errors`

## Instructions

Run this single command and display its output verbatim:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel explain "<argument>"
```

If `<argument>` is empty, list available pack names from `marvel/packs/*/pack.json` and ask the user which pack they want.

If the CLI subcommand is missing (older builds), fall back manually:

1. Read `marvel/packs/<name>/pack.json`: surface `name`, `owner`, `description`, `categories`, `applies_to.extensions`, `inject_policy`, `sensitive_paths`.
2. Read `marvel/packs/<name>/lessons.jsonl`: count lessons, list top 5 by injection count (read `marvel/runs/*/run.json` `packInjectionCounts` aggregated across runs; if unavailable, list by recency).
3. Read `marvel/packs/<name>/guardrails.md`: surface `## RULE:` headers only (not bodies).

Keep output under ~3 KB. Do not dump full lesson bodies: link to `/marvel-lessons <pack>` for those.
