---
name: "marvel-from-review"
description: "Extract actionable lessons from PR review comments and propose them for addition to MARVEL packs. Also drafts lessons from the other sources a repository's conventions set up, such as a ticket's comments or a pasted transcript."
---
# Extract Lessons from PR Reviews

Extract actionable lessons from PR review comments and propose them for addition to MARVEL packs.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

## Workflow

Read `references/workflow.md` before executing this skill. It contains the workflow and its details.

When the arguments ask for a source other than a PR's review comments, such as a ticket or a pasted transcript, follow
the steps this skill's own file under `marvel/conventions/skills/` gives for that source instead. When that file does not
exist or has no steps for the source, apply steps 2 to 6 of `references/workflow.md` to the text the user supplied, and
name the source in `run_id` in place of the PR number. If the user supplied no text, ask for it and stop.
