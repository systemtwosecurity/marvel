---
name: 'marvel-build'
description:
  'Execute the approved implementation plan in MARVEL building mode, with /goal driving multi-turn completion.'
---
# Build a planned ticket

The build stage of the delivery order in `tools/agent-skills/stages.json`. `marvel-autonomous-work` calls it, and a
person can run it alone. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- The plan in the ticket's Agent notes. When they hold no plan, run the light `marvel-plan` first.
- The ticket's section of the project's design record, when one exists, and the ADRs it names.

## Runs

No script. Read `references/workflow.md` and follow it. It covers the skills to load, the ADR rules, the `/goal`
condition for a build that takes several turns, and the Landed line. If a `/goal` is already active, continue against
it and do not replace it.

## Exit condition

Done when the plan's changes are in the working tree and every acceptance criterion has a check the verify stage can
run.

Next: `marvel-verify`.

End your final message with this line, with nothing after it: `Step 2 of 7 done: marvel-build. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. When `marvel-autonomous-work` called this skill, skip the line and return to `marvel-autonomous-work`, which decides the next step and writes the closing line.
