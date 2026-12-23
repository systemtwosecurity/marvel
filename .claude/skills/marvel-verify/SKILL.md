---
name: "marvel-verify"
description: "Run verification targets and report the results."
---
# Verify the change

The verify stage of the delivery order in `tools/agent-skills/stages.json`. `marvel-autonomous-work` calls it, and a
person can run it alone. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- The working tree, compared with its merge base on `origin/main`.
- The **Verification** field of the ticket's Agent notes: a project to add by name, and any check the verify command
  does not run, such as a build, a browser run or an end-to-end run.

## Runs

`marvel/tools/hooks/scripts/marvel verify </dev/null`, from the repository root. `references/workflow.md` says
what it runs, how to add a project and how to report the result.

## Exit condition

Done when the verify command exits 0 on the current tree, every other check the Agent notes name has run, and each is
reported with its requested command, executed command, exit code and output tail. An edit after that needs a new run.

Next: `marvel-review` when the review risk rule in the Stages section of `marvel-autonomous-work` calls for it, otherwise `marvel-commit`.

End your final message with this line, with nothing after it: `Step 3 of 7 done: marvel-verify. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. When `marvel-autonomous-work` called this skill, skip the line and return to `marvel-autonomous-work`, which decides the next step and writes the closing line.
