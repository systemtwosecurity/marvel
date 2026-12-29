# ADR workflow

Use the tracker project or current ticket supplied by the caller. For a `marvel-plan` refresh, run the design session and
the refresh rules in [Save the design record](#save-the-design-record), then return to the planner with that record. A
project design that needs decomposition ends in the same run with [ticket creation](#decompose-into-tickets) and
[ticket-link write-back](#write-back-ticket-links). When returning with approved tickets that a standalone
`marvel-to-tickets` created, go directly to the write-back. For a standalone decision, limit the session to that decision
and return to the current ticket.

Call the Skill tool twice, for "marvel-grill" and "marvel-domain-modeling". Run the grilling session, using `marvel-domain-modeling` to capture the language and the decisions as they settle.

The two skills interleave: do not batch the writing to the end:

1. Run the grilling rounds as `marvel-grill` describes (frontier → numbered questions with recommendations → wait).
2. Whenever a **term** is pinned down or sharpened, write it into the right `GLOSSARY.md` immediately: the one for the context you're in, per `GLOSSARY-MAP.md` when the repository has one. Glossary only; no implementation detail.
3. **Architectural decisions stay provisional** while grilling. Capture the candidate decision and trade-offs, but do
   not finalize its ADR yet.
4. When the frontier appears empty, apply the risk-scaled design challenge in
   `../../marvel-codebase-design/DESIGN-IT-TWICE.md`. Run `design-critic` when that policy requires it. A REDESIGN or RESEARCH
   verdict, or any new design unknown, must reopen the frontier. NO_CHANGE ends the grilling code path with an
   evidence-backed report. Do not finalize an ADR for that rejected design or hand it off for ticket decomposition.
5. After PROCEED or `NOT_REQUIRED`, finalize ADRs that pass all three ADR tests (hard to reverse, surprising without
   context, a real trade-off) in the context's own ADR folder, or the root one if system-wide. Then list what
   you wrote (files + terms + ADR numbers) so the user can review it in one pass.

## Save the design record

Except after NO_CHANGE, save the design record after PROCEED or `NOT_REQUIRED` and before handing off. Read the existing
project description and linked record in the tracker, or the current ticket for work without a project, with its comments. Ask for a missing destination before
publishing; this skill does not create a project merely to hold a decision.

For project work, create or update the design record as a document attached to that project in the tracker, and
update the linked record instead of adding a second one when refreshing it. Keep the spec in the project
description; the record captures the design, not a second spec. For work without a project, keep the record in the
current ticket's Agent notes, preserving the ticket's other content and state.

When refreshing, patch the existing record in place: keep every ticket section and `Landed:` line, and change only
sections re-explored in this session. Stamp each changed section `Re-explored at: <main sha>`. Keep the record-level
`Explored at` unchanged while any section remains unchecked; advance it only when every section was re-explored at
that sha.
Copy each changed ticket section into that ticket's Agent notes, preserving unrelated ticket content and state.

Include `Explored at: <main sha>`, the design-challenge verdict, decisions with folder-qualified ADR ids, reuse paths,
rejected alternatives, binding lessons and constraints checked, and open assumptions. Each planned ticket has a section
with its exact paths, test seam and contracts; replace slice references with ticket links after publication. A design
with no new ADR still keeps this record. REDESIGN or RESEARCH reopens the frontier; NO_CHANGE keeps its evidence-backed
report and does not publish the accepted-design record or hand off to tickets.

## Complete the design's rollout checks

Once services and contracts are known, read the rollout section of the project's description, when it has one. Complete
the agreed design contributions to it: the health signals to watch, and the events that show a user reached the feature, first used it and succeeded with it. Name health sources and
limits, and the event or observation sources needed by the agreed measure. Refer to the project's existing outcome and
measure; do not write a second outcome or redefine what counts as an attempt or a success.

Preserve existing values and unrelated description content; update the rollout section in place only after the user
agrees to the changes. Ask for missing event names, health thresholds or sources. Product outcomes, targets, dates and
checkers stay with the project outcomes step; monitor scheduling stays with its owner. Work without a project keeps
applicable operational verification in the ticket's acceptance criteria.

## Decompose into tickets

This is the last step of project design. After the record, rollout checks and ADRs are saved, first read the tickets the
work already has in the tracker: the project's, or the current ticket's sub-issues for work without a
project. A ticket covers a planned slice when the record's section for that slice links it. A canceled or duplicate
ticket covers nothing, and a Done ticket does not cover work the design adds or changes. A ticket the record does not
link, whose description appears to deliver a slice, is only a candidate: list each candidate with its slice and ask the
user to confirm before counting it. Pass each declined candidate to `marvel-to-tickets` as not covering its slice. Map each applicable health, event and flag commitment in the rollout section to a
covering ticket's acceptance criteria, as `marvel-to-tickets` Process step 5 does; break down an unowned commitment with
the uncovered slices. When no slice is uncovered, name a covering ticket that is not Done and ask the user to approve
adding the commitment to its acceptance criteria, preserving the ticket's other content
and state. When every covering ticket is Done or the user declines, break the commitment down as new work. When every
planned slice is covered and every commitment owned, publish nothing, ask for no breakdown approval and go to the
[write-back](#write-back-ticket-links) with those tickets. Otherwise read
`../../marvel-to-tickets/SKILL.md` and follow it on the spec and the saved record in this run, for the uncovered slices
and unowned commitments only. `marvel-to-tickets` is
typed-only, so read the file instead of calling the Skill tool. Keep its breakdown approval and publication checks: stop
for the user's approval of the breakdown before anything is published. Skip this step for a planner refresh, a
standalone decision, `NO_CHANGE` and a design that reopens. When the user asks to stop at the record, finish with the
record and ADRs saved and tell them to run `/marvel-to-tickets` (Codex: `$marvel-to-tickets`) on the spec and the record;
`marvel-to-tickets` then points them back to the write-back.

## Write back ticket links

Run this straight after `marvel-to-tickets` publishes, with the tickets it created and any that already covered a slice. When the user instead returns with
approved tickets that a standalone `marvel-to-tickets` created, read them and their linked design record. Write their
links into the existing record sections and each related ADR's `Tickets:` line. Preserve links already present without duplicating
them. For the children of a ticket that `marvel-plan` split, add a section per child under the parent's section with its
paths, test seam and contracts, carrying the parent section's `Re-explored at` stamp when it has one. Each ticket links the design document and carries its own record section in Agent notes for a builder without
access to the tracker. Applicable health, event and flag implementation commitments belong to named tickets' acceptance criteria,
as `marvel-to-tickets` checks. Then hand the first unblocked ticket to `marvel-plan`, or,
when `marvel-plan` sent the split here, return to its step 7.

## Return from a standalone decision

For a standalone decision during a build or a small feature, link the single qualifying ADR from the current ticket.
Project-backed tickets update their project-record section and Agent notes copy; only no-project work uses Agent notes alone.
Return to the invoking workflow without creating a ticket chain or starting implementation.
