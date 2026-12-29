# This repository's conventions for MARVEL skills and agents

MARVEL's skills (`.claude/skills/marvel-*`) and subagents (`.claude/agents/*`) are written for any repository. This
directory is where you write down what is specific to yours, so the skills do not have to be edited.

- `README.md` (this file): facts every skill and agent shares.
- `skills/<skill-name>.md`: what one skill does differently here: tools, IDs, templates, extra steps, domain skills.
- `agents/<agent-name>.md`: the same for one subagent.

A skill or agent reads this file, and its own file when one exists, before its first step. Where it says "the tracker",
"the verify command" or "the domain skill for the area", it means what is named here. What is written here adds to the
skill and, where the two differ, replaces it.

Fill in the sections below and delete the ones you do not need. A section left as it is tells the agent nothing, so a
short true answer beats a long template.

## Ticket tracker

Which tracker holds tickets and projects, how an agent reaches it (an MCP server, a CLI), what a ticket id looks like,
and where a project's spec lives. If you have no tracker, say that a ticket is the text the user gives.

## Package manager and task runner

How to install dependencies and run a task in this repository, and anything an agent must never run directly.

## Verify command

`marvel/tools/hooks/scripts/marvel verify </dev/null` runs the commands listed under `verify.commands` in
`marvel/repo.json`. Say here what those commands cover and what they leave to CI.

## Tests

How to run one test, one file and one project's tests, and any rule about what a test may reach.

## Commits and pull requests

The commit message convention, the base branch, the pull request template, and how a change is merged.

## Review

Whether a bot reviews pull requests, what its check is called, and where its rules live.

## Decisions and documents

Where decision records (ADRs), glossaries and architecture documents live, and where a proposal or plan belongs.

## Domain skills

The skills this repository keeps for its own product and stack, one line each: the area and the skill to load for it.
