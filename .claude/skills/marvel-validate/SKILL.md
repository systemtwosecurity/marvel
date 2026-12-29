---
name: "marvel-validate"
description: "Mark a lesson as still-applicable so the relevance scorer stops down-weighting it. Lessons decay exponentially with a 90-day half-life by default; running this resets the clock."
disable-model-invocation: true
---
# Re-validate a lesson (bumps `last_validated_at`)

Mark a lesson as still-applicable so the relevance scorer stops down-weighting it. Lessons decay exponentially with a 90-day half-life by default; running this resets the clock.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Runtime notes

- Invoke this skill as `/marvel-validate`.

## Instructions


Mark a lesson as still-applicable so the relevance scorer stops down-weighting it. Lessons decay exponentially with a 90-day half-life by default; running this resets the clock.

## Usage

```
/marvel-validate <pack> <lesson-title-or-index>
```

`<lesson-title-or-index>` may be a substring of the lesson title (case-insensitive) or a 1-based index into `marvel/packs/<pack>/lessons.jsonl`.

## Instructions

Run this single command and display its output verbatim:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel validate "<argument-1>" "<argument-2>"
```

Where `<argument-1>` is the pack name and `<argument-2>` is the lesson title or index. If either is missing, the CLI lists candidates and exits.

## What this changes

- Sets `last_validated_at` on the lesson to now (ISO-8601).
- Does not modify `actionable` or `description`. Use `/marvel-teach` (or edit the JSONL directly) for content changes.
- Does not extend `valid_until`: that's a hard expiry the user sets explicitly.
