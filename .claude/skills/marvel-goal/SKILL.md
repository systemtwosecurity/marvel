---
name: 'marvel-goal'
description:
  'Compose a well-formed /goal condition from the current spec, task list, or recent corrections. Use when the user has
  substantial multi-turn work and needs a /goal that the Haiku evaluator can decide.'
---

# Compose a `/goal` Condition

Claude Code's `/goal` command installs a session-scoped, prompt-based Stop hook backed by a Haiku evaluator
([docs](https://code.claude.com/docs/en/goal.md)). After each turn, the evaluator reads the transcript and decides
whether the condition is met. If not, Claude starts another turn. The goal clears automatically when the condition
holds.

This skill turns "I have substantial work to do" into a `/goal` invocation the evaluator can actually judge. MARVEL no
longer blocks Stop: `/goal` is the only mechanism that drives multi-turn completion.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## When to use

- Migrating a module to a new API across many call sites.
- Implementing a design doc with multiple acceptance criteria.
- Splitting a large file until each result is under a size budget.
- Working a labeled issue backlog until empty.
- Any task with a verifiable end state that won't finish in one turn.

Do **not** use `/goal` for trivial one-turn fixes: its evaluator runs Haiku on the whole transcript each turn and
that's wasted spend when a single turn would have finished.

## What to read before composing

Read whichever of these are relevant to the work in front of you. The condition should be derivable from concrete
evidence, not vibes:

1. **Open spec / plan file**: acceptance criteria, slice list, success metrics. Often the strongest source.
2. **`/marvel-status` output**: current run info, recent activity, pending tasks. Run it first if you're not sure what
   state the session is in.
3. **The user's prompt**: the explicit ask is often the implicit goal. Phrase the condition in their terms.
4. **Recent corrections** (`marvel/runs/<id>/guidance.jsonl` entries with `reflectionStatus: pending`): sometimes
   signal a contract the user has been re-stating.
5. **The ticket** if one is referenced: the ticket's acceptance criteria are the goal.

## Anatomy of a good condition

Every condition has three parts:

1. **One measurable end state**: a test result, a build exit code, a file count, an empty queue. Specific.
2. **A stated check**: _how_ the model should prove the end state. The Haiku evaluator only reads the transcript; if
   Claude doesn't run the check and surface the result, the evaluator can't judge it.
3. **A turn or time cap**, `or stop after N turns` keeps the loop bounded. Pick N based on work size: 10 for a focused
   refactor, 25 for a multi-slice plan, 50 for a migration.

Stack them with explicit `AND` / `OR` so the evaluator parses them cleanly.

### Good examples

The paths, ticket ids and `pnpm` commands below are made up: use the repository's own test, lint and build commands. Run
each check sequentially, with one project and one check per command. Replace `<project>` with the project selected in the
plan. Record the checks and exit codes in the plan's acceptance record, and surface that evidence for the evaluator.

```text
/goal apps/site/src/sse/__tests__/heartbeat.spec.ts passes AND pnpm --filter site test heartbeat exits 0, or stop after 15 turns
```

```text
/goal All 4 slices have passing checks linked in the plan's acceptance record AND pnpm --filter <project> lint exits 0 AND pnpm --filter <project> test exits 0 AND pnpm --filter <project> build exits 0, or stop after 25 turns
```

```text
/goal Every call site of `oldApiFn` in services/api/ replaced with `newApiFn`, no new TypeScript errors from `pnpm --filter <project> typecheck`, no other test file modified, or stop after 30 turns
```

```text
/goal Ticket ABC-123 acceptance criteria all satisfied: (a) `services/api/test/orders.spec.ts::orders rollup` exits 0, (b) feature flag `orders_rollup_v2` defaults to `false`, (c) route `/api/orders/rollup` returns 200 with shape `{ count, items }`. Or stop after 20 turns.
```

### Anti-patterns

```text
/goal the feature works                                # not verifiable
/goal tests pass                                       # which tests?
/goal we have good coverage                            # of what, against what spec?
/goal the user is happy                                # the user isn't reading the transcript
/goal continue until done                              # what's "done"?
/goal fix the bug                                      # how does the evaluator know it's fixed?
```

Common failure: declaring a condition the evaluator can't judge from the transcript alone. Haiku doesn't open files,
doesn't run commands, doesn't query the tracker. If Claude doesn't paste evidence into the conversation, the
evaluator can't see it.

See `references/anti-patterns.md` for the full list with explanations.

## How to invoke

1. Read the relevant context (spec, status, prompt).
2. Compose the condition with end state + check + cap.
3. Give the user the line `/goal <condition>` to type: it is a user-typed command that Claude cannot invoke. Setting the
   goal starts a turn immediately with the condition as the directive: the user doesn't need to send a separate prompt.

If a goal is already active, **continue against it** rather than replacing. Setting a new `/goal` clears the prior one.

## Cooperation with `/marvel-build`

`marvel-build` coordinates implementation; `marvel-tdd` guides behavioral verification without creating goals. Use `/marvel-goal` when:

- The work doesn't fit the build workflow (architecture refactor, dependency upgrade, infra change).
- The user explicitly wants a goal composed for arbitrary context.
- You need a goal for a multi-PR effort coordinated across worktrees.
