---
name: "marvel-fixbug"
description: "Streamlined workflow for fixing a bug from a ticket or a description: find or create the ticket, name the input that triggers the bug, then hand over to the delivery stages."
---
# Fix a bug

The entry to the delivery order for a bug. It applies the bug rules below, then `marvel-autonomous-work` runs the
stages. It writes no repo spec: the ticket is the spec, and what an agent needs goes in the ticket's Agent notes.
Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- A ticket id, or a description of the bug.

## Bug rules

Read `references/workflow.md` for the detail of each rule.

- **Name the triggering input before any fix is written**: the real input that breaks it and where you saw it. Record
  it in the **Observed trigger** field of the ticket's Agent notes. If you cannot name one, file the ticket and stop.
- **Replay against real data**: when the fix touches code that processes real, sampleable data, replay it against a
  real corpus and report rows changed, not only tests passed.
- **Fix the class, not the instance**: grep for every site with the same shape and fix them together, or name the ones
  you left and why.

## Exit condition

Done when the bug has a ticket with reproduction steps and the triggering input is in its Agent notes.

Next: `marvel-autonomous-work`, with the ticket.

## Runtime notes

- Invoke this skill as `/marvel-fixbug`.
