---
name: marvel-pr-triage
description: "Validate and fix findings from automated PR review tools and human GitHub PR comments. Supports a continuous watch loop that fixes bugs + CI, gives every finding one of five dispositions (fixed, said wrong, intentional, did not matter, ticketed), captures MARVEL lesson candidates for post-merge extraction (no in-PR pack/skill/doc edits), and runs to STATE: CLEAN or escalates to a human at the autonomy cap."
allowed-tools: "Bash(git:*), Bash(gh:*), Bash(marvel/tools/scripts/*), Bash(marvel/tools/hooks/scripts/marvel:*)"
---
# Triage a pull request

The triage stage of the delivery order in `tools/agent-skills/stages.json`. `marvel-autonomous-work` calls it in watch
mode, and a person can run it alone. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- A PR number, or the PR of the current branch.
- The mode: one-shot by default, or `watch`.

## Runs

- **One-shot** (`/marvel-pr-triage` or `/marvel-pr-triage <PR>`): read `marvel/tools/scripts/pr-triage-info.sh` output,
  then triage the currently unresolved findings once. Read `references/workflow.md` and follow it.
- **Watch** (`/marvel-pr-triage watch` or `/marvel-pr-triage watch <PR>`): block on
  `marvel/tools/scripts/pr-triage-watch.sh` and re-triage whatever comes back. The script takes no PR number: run it
  from the worktree that has the PR's branch checked out. Read `references/watch-loop.md`, which builds on
  `workflow.md`, and follow it.

## Exit condition

Done in one-shot mode when every currently unresolved finding has one of the five dispositions in step 3 of
`references/workflow.md` (fixed, said wrong, intentional, did not matter, ticketed). Done in watch mode when
the watch script prints `STATE: CLEAN`, or prints `STATE: ESCALATE` and the disposition menu has been reported to a
person. Lesson candidates are recorded, not applied: this PR carries no pack, skill or doc edits.

Next: `marvel-reflect`, after the pull request merges.

End your final message with this line, with nothing after it: `Step 6 of 7 done: marvel-pr-triage. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. When `marvel-autonomous-work` called this skill, skip the line and return to `marvel-autonomous-work`, which decides the next step and writes the closing line.

## Codex adaptation

- Run `marvel/tools/scripts/pr-triage-info.sh` explicitly and read its output; Claude command-style `!` injection is not
  available in Codex.
