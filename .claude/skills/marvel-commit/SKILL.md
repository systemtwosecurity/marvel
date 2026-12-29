---
name: "marvel-commit"
description: "Create, verify, push, and open a PR for MARVEL work using runtime-appropriate commit and attribution conventions."
---
# Commit and open the pull request

The commit stage of the delivery order in `tools/agent-skills/stages.json`. `marvel-autonomous-work` calls it, and a
person can run it alone. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- A tree the verify stage passed, with no edit since.
- The ticket: its id for the commit message and PR, and its Agent notes for what the PR body reports. For a bug fix,
  the Agent notes also hold the observed trigger and, under Findings and Verification, the same-shape sites and the
  measured impact the PR carries.

## Runs

No script. Read `references/workflow.md` and follow it: run the health and scope checks, stage, commit, push, and open
or refresh the PR. Add a release-note entry when the change is user-facing and the repository keeps such entries.

For a bug fix, the description carries the ticket's observed trigger, cause, same-shape sites, impact and
reproduction steps, as the workflow's "The bug fix description" section says.

Build the PR description from `.github/PULL_REQUEST_TEMPLATE.md` when the repository has one, and run the repository's
description check, if it has one, on the draft before the PR is opened or refreshed. A fix is a new commit: never amend
or force-push unless the user asks. Refresh a published description from its live text.

Let the push hook run. Never fabricate a verification or review record, and never disable a gate to hide a failure. A
check asked for on named projects runs through a supported scoped path; do not report an affected run that did not
happen.

## Exit condition

Done when the intended commit is pushed and its PR URL is returned to the caller.

Next: `marvel-pr-triage`.

End your final message with this line, with nothing after it: `Step 5 of 7 done: marvel-commit. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. When `marvel-autonomous-work` called this skill, skip the line and return to `marvel-autonomous-work`, which decides the next step and writes the closing line.

## Runtime notes

- Invoke with `/marvel-commit`.
- Do not add Claude co-author trailers or Anthropic-generated attribution in Codex commits unless the user explicitly
  asks for that convention.
- Stage only the intended files for the current work; do not use broad staging if unrelated user changes are present.
