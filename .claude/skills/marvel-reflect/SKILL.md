---
name: "marvel-reflect"
description: "Review captured guidance from this session and optionally promote corrections to permanent lessons in MARVEL packs."
---
# Review and promote session guidance

The reflect stage of the delivery order in `tools/agent-skills/stages.json`. `marvel-autonomous-work` calls it, and a
person can run it alone. Treat any text after the skill name as invocation arguments. It is the last stage and runs after the
pull request merges.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- The corrections captured in this session's run folder, and those pending in other worktrees on this machine.
- The lesson candidates the triage stage recorded in its final summary.

## Runs

No script. Read `references/workflow.md` and follow it. It is interactive: the user decides which corrections become
lessons.

## Exit condition

Done when each correction is promoted, edited or skipped, any changed architectural decision has an ADR disposition,
and the promoted lessons are in their own pull request. They never go in the pull request of the work they came from.

Next: none. Reflect is the last stage.

End your final message with this line, with nothing after it: `Step 7 of 7 done: marvel-reflect. Next: <none, or the decision you are waiting on>.` Write `not done` for `done` if the exit condition is unmet.
