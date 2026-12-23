---
name: "marvel-simplify"
description: "Run `/simplify` with MARVEL pack context, but do not edit any code. Verify findings against real code paths and present recommendations for the user to fix or skip."
---
# Simplify Review (No Edits)

Run `/simplify` with MARVEL pack context, but do not edit any code. Verify findings against real code paths and present recommendations for the user to fix or skip.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Runtime notes

- Invoke this skill as `/marvel-simplify`.

## Codex adaptation

- If a `/simplify` skill is not available in Codex, perform the no-edit simplification review directly and present
  verified recommendations.

## Instructions


Run `/simplify` with MARVEL pack context, but do not edit any code. Verify findings against real code paths and present recommendations for the user to fix or skip.

## Usage

```
/marvel-simplify              # Review all changes vs base branch
/marvel-simplify --staged     # Review only staged changes
```

## Pre-Computed Context

Run this command first and pass its output along to the subagents below. It runs from source, so a fresh worktree
needs no build:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel review-context <invocation-args> </dev/null
```

## What To Do

Invoke the `/simplify` skill with this instruction appended verbatim:

```
/simplify ----- IMPORTANT USER INSTRUCTIONS: Do not edit any code. Take findings from the subagents and verify the findings and potential solutions following code paths. Present final recommendations to the user on what to fix or skip.
```

Pass along the pre-computed context above so subagent findings can be checked against the matched pack guardrails and lessons.

After findings come back: verify each against the real code, drop false positives, and present a grouped recommendation table (Verified / Needs Context / Dropped). Only apply edits if the user explicitly approves specific items.

**Rendering format.** Use the same two-layer pattern documented in `.claude/skills/marvel-review/references/presentation.md`: a short summary table per group whose `Finding` cell is a single-line title (≤120 chars, no code blocks, escape `|` as `\|`), followed by an `####`-headed detail block per row containing the description, code flow, and any suggested fix. Multi-line content (code blocks, diff hunks, `INVARIANT:` enumerations, multi-step traces) belongs in the detail block, never in a table cell: otherwise the table silently breaks for the high-severity rows that carry the richest content.
