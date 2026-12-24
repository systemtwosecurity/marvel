---
name: marvel-context
description: "Use for MARVEL repository learning workflows: inspecting packs and lessons, explaining injected context, reviewing captured guidance, promoting lessons, investigating reinforcement traces, or checking Codex/Claude hook status."
disable-model-invocation: true
---

# MARVEL Context

MARVEL is the repository learning system. It captures guidance, injects pack lessons, records traces, and promotes
validated learnings.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Fast Orientation

Run commands from the repository root.

```bash
marvel/tools/hooks/scripts/marvel query status
marvel/tools/hooks/scripts/marvel query packs
```

Use `marvel/tools/hooks/README.md` for architecture details only when the task needs them.

## When Working With Lessons

1. Read the relevant `marvel/packs/<pack>/pack.json` and `lessons.jsonl`.
2. Prefer existing packs over creating new ones.
3. Promote only durable, reusable corrections.
4. Lesson rows must include `timestamp`, `run_id`, `category`, `title`, `description`, and `actionable`.
5. Keep actionables specific and prescriptive.

## When Working With Hooks

1. Treat Claude and Codex as separate adapters over the same MARVEL behavior.
2. Keep Claude-specific code paths working unless the task explicitly removes them.
3. For Codex, remember that `apply_patch` is the file-edit tool and PreToolUse context must use the event-specific
   `hookSpecificOutput.additionalContext` shape; a top-level `systemMessage` does not reliably reach the model.
4. Keep hooks fail-open unless they are returning an explicit security denial.
5. Record traces under `marvel/runs/` and keep local runtime data out of git.

## Reflection Workflow

When asked to reflect or promote guidance:

1. Find this session's run. Each session owns its own run, so match on `sessionId` rather than taking the newest:
   `grep -l "\"sessionId\": \"${CLAUDE_CODE_SESSION_ID:-$CODEX_THREAD_ID}\"" marvel/runs/*/run.json`
2. Read `guidance.jsonl`.
3. Group pending corrections by category.
4. Suggest one concise lesson per durable pattern.
5. Check each accepted lesson before appending it, one at a time: write its row on one line to a scratch file and run
   `marvel/tools/hooks/scripts/marvel conflicts --file <scratch-file> </dev/null`.
   - Exit 0: no conflict; append it to the selected pack's `lessons.jsonl`.
   - Exit 1: it names the existing lesson (pack, title, id) the row contradicts or supersedes, the verdict, and
     the four ways to resolve it. Show the user that output and write nothing until they choose one: scope both
     lessons so each applies to its own case, update the old lesson, retire the old lesson, or drop the new one.
     Then make the change they chose.
   - Exit 2: the check did not run (no `claude` CLI, or the classifier gave no usable verdict). Tell the user it
     is unchecked and why, and write the row only if they say to.
6. Update to `reflectionStatus: "promoted"` only the guidance rows of lessons you appended; the rest stay pending.
