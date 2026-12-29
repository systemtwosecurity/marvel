---
name: "marvel-plan"
description: "Plan a ticket with the light workflow by default; use the full workflow when the design record is stale or the ticket is large."
---
# Plan a ticket

The plan stage of the delivery order in `tools/agent-skills/stages.json`. `marvel-autonomous-work` calls it, and a
person can run it alone. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- A ticket id or URL.
- The ticket's project description, its section of the design record, and the ADRs it names.

## Runs

No script. Read `references/workflow.md` and follow its light plan. Take its full plan only for a stale design record
or a large ticket; the light plan defines both and says who approves the plan.

## Exit condition

Done when the ticket's Agent notes hold every field the light plan lists and its approver has approved it.

Next: `marvel-build`.

End your final message with this line, with nothing after it: `Step 1 of 7 done: marvel-plan. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. When `marvel-autonomous-work` called this skill, skip the line and return to `marvel-autonomous-work`, which decides the next step and writes the closing line.

## Runtime notes

- Invoke this skill as `/marvel-plan`; it has no separate command file.
- If this skill is used while Codex is in Plan Mode, ask material planning questions with `request_user_input`; outside
  Plan Mode, ask concise plain-text questions only when needed.
