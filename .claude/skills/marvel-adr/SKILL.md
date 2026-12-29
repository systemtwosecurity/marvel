---
name: marvel-adr
description: "Explore a project design and create its tickets with their links, refresh its design record, or record one architectural decision for the current ticket. Use marvel-project to start with the project outcome and spec."
disable-model-invocation: true
---

# MARVEL ADR

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

Read [the ADR workflow](references/workflow.md). It covers project design, ticket creation and ticket-link write-back in one run, planner refresh, and a single decision during a build. Use the project or ticket supplied by the caller.

Done when the accepted design record, applicable rollout contributions and qualifying ADRs are saved in their canonical
homes with the applicable links. For a project design, finish when every planned slice has a ticket, linked by the record,
confirmed by the user or published by `marvel-to-tickets` after approval, every applicable rollout commitment is in a
named ticket's acceptance criteria, and the links are recorded in the record and the ADRs. When the user asks to stop at the record, finish when the record and ADRs are saved. For ticket-link write-back alone, finish when the approved links are recorded. For a standalone
decision, finish when the ADR and its current ticket link are saved. For `NO_CHANGE`, finish with the evidence-backed report.
Next: `marvel-plan` after ticket-link write-back, `marvel-to-tickets` when the user stopped at the record, or
the invoking workflow for a refresh or standalone decision. Stop after `NO_CHANGE`.

End your final message with this line, with nothing after it: `Step 2 of 3 done: marvel-adr. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. If this run also published the tickets, report the `marvel-to-tickets` line instead. A standalone decision, a refresh and `NO_CHANGE` are not project steps: end with the `Next:` part alone.
