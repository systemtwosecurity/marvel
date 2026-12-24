---
name: "marvel-tour"
description: "A guided introduction to MARVEL for someone who has never used it (or hasn't in a while). Output is intentionally compact (~3 KB) so it fits cleanly in context."
disable-model-invocation: true
---
# Orientation walkthrough of the lesson store

A guided introduction to MARVEL for someone who has never used it (or hasn't in a while). Output is intentionally compact (~3 KB) so it fits cleanly in context.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Runtime notes

- Invoke this skill as `/marvel-tour`.

## Instructions


A guided introduction to MARVEL for someone who has never used it (or hasn't in a while). Output is intentionally compact (~3 KB) so it fits cleanly in context.

## Usage

```
/marvel-tour
```

## Instructions

Run this single command and display its output verbatim:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel tour
```

The CLI does the heavy lifting: it walks `marvel/packs/`, picks the top-3 most-injected lessons per pack from the most recent run, and renders a single Markdown block.

If the CLI subcommand is missing (older builds), fall back to summarizing manually:

1. List packs from `marvel/packs/*/pack.json` (name, owner, description).
2. For each pack, read up to 3 lessons from `marvel/packs/<name>/lessons.jsonl` and surface their `title` only.
3. Append a footer with the four core commands: `/marvel-status`, `/marvel-why`, `/marvel-lessons <pack>`, `/marvel-teach`.

Keep the total output under ~4 KB. Do not paginate; do not include full lesson bodies.

## What the user should learn from this command

- Where lessons live (`marvel/packs/`).
- Which packs apply to which kinds of work.
- That `/marvel-why` explains the lessons injected on the last file edit.
- That `/marvel-teach` is how to add a lesson manually (vs `/marvel-reflect` for promoting captured guidance).
