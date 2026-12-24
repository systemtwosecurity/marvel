---
name: "marvel-retro"
description: "Find recurring review patterns across PRs and marvel-review sessions, then propose a lesson, guardrail, hook, CI review rule or skill update for each. Also runs any other retrospective the repository's conventions set up."
disable-model-invocation: true
---
# Retrospective Analysis of Review Patterns

Aggregate review findings across many PRs and/or marvel-review sessions, identify recurring patterns, and propose targeted fixes (lessons, guardrails, CI review rules, hooks, or skill updates).

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

When the first argument names another retrospective that this skill's own file under `marvel/conventions/skills/`
defines, select that workflow before running any review aggregation commands.

## Runtime notes

- Invoke this skill as `/marvel-retro`.

## Workflow

Read `references/workflow.md` before executing this skill. It contains the full workflow.
