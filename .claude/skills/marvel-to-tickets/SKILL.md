---
name: marvel-to-tickets
description: Break a plan, spec, or the current conversation into a set of tracer-bullet tickets, each declaring its blocking edges, published to the tracker as sub-issues of the parent with native blocked-by links.
disable-model-invocation: true
---

# To Tickets

This skill wraps an outside skill. Read [upstream/to-tickets.md](./upstream/to-tickets.md) first, in full: it is the method (gather context, explore, draft vertical slices with blocking edges, quiz the user, publish in dependency order), kept unmodified from the source and commit in [upstream/manifest.json](./upstream/manifest.json). Then apply this file. Upstream holds except where "Where we override upstream" says otherwise. Never edit a file in `upstream/`: our text goes here.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

The steps below carry upstream's numbers and names, and each holds what we add to that step.

## Where we override upstream

- **Tracker setup.** Upstream takes the tracker and labels from its own setup command, `setup-matt-pocock-skills`. That is not installed here, so never run it. The tracker is the one the repository's conventions name: see "Tracker".
- **Local files.** Upstream's step 5 can publish tickets as local files. Here tickets go to the tracker only: the local-file form and `<local-ticket-template>` do not apply.
- **The `ready-for-agent` label.** Upstream applies it to every ticket unless told otherwise. Here no ticket gets it unless the repository's conventions define the label and say when it applies.
- **The issue template.** The `<issue-template>` in step 5 below replaces upstream's. It adds the binding ADRs, the design record and a Verification section.
- **A slice that is too big to review.** Upstream requires every slice to be demoable or verifiable on its own. Here that binds the parent when a slice is split into child sub-issues: see "Vertical is the default, not a mandate" in step 3.
- **File paths and snippets.** Upstream keeps them out of tickets because they go stale. Here each ticket's exact paths, test seam and contracts are kept in its design record section and copied into Agent notes, pinned by a `main` sha: see the end of step 5.

## Tracker

Use the tracker the repository's conventions name, through the tools they name. When they name none, ask the user where the tickets go before publishing.

- **Labels**: use the tracker's existing labels. Do not invent new ones.
- **State**: create every ticket in the tracker's default state for new work. The states downstream of it track **delivery events, not intent**: set one only when you have performed the event it names. You may advance a ticket to its "in progress" state when you open its PR. Never set a state that follows a merge or a release, which you do not perform. Leave triage and blocked states to the humans triaging.

- **Structure**: when the source is an existing ticket, create each new ticket as a **sub-issue** of it and set the tracker's native blocked-by relations between siblings. Never close or modify the parent.

## Process

### 1. Gather context

A reference passed as an argument may be a spec path, a ticket identifier such as `ABC-123` or a URL. Read its comments as well as its body: decisions frequently live only in comments.

Read the decision records (ADRs) for the area before drafting tickets. Name the ADRs each ticket must respect with
their folder-qualified ids and the constraints they impose.

Read the source design record when one exists. Keep its URL and each slice's section reference for
the tickets below. For work without a project, use the record in the current ticket's Agent notes. Ask for missing
record content or links rather than reconstructing design decisions from an unreadable record. A source with no design
record needs none: do not ask for one.

If the source or filing workflow identifies a project in the tracker, read its description and check that it states the
outcome the project is measured by, with its attempt and success definitions. Name missing values before filing, and do
not copy that outcome block into tickets. Work without a project remains valid and keeps its spec in the ticket.
Do not create or attach a project just to satisfy this check.

### 2. Explore the codebase (optional)

Use the vocabulary of the glossary for the area, if the repository has one. Ticket titles and descriptions also honour any MARVEL lessons that bind the area (`mcp__marvel__marvel_search_lessons`). For a slice that adds or moves a page, route, tab, panel or sidebar entry, say in the ticket's What to build where it goes and which existing pattern it follows, using the domain skill for the area if the repository has one, so the agent that picks it up builds in the right place.

### 3. Draft vertical slices

Add these to upstream's vertical-slice rules:

<vertical-slice-rules>

- Slices on one track ship together in one PR of about 1,000-1,500 authored lines; a slice gets its own PR only when it is a track of its own (`marvel-autonomous-work` has the PR rules)
- If a slice can't be described without "and then also", split it
- When the parent work carries a scenario trace (`marvel-scenario-focused-engineering`), each slice description names the beat it advances; a slice that can't name a beat gets challenged before it gets published
- When the work belongs to a project in the tracker, each slice also names the part of that project's measure it advances,
  using the existing outcome block. Keep its attempt and success definitions; do not invent a measure or another block.

</vertical-slice-rules>

**Vertical is the default, not a mandate: reviewability wins.** The point of a vertical slice is that it can be verified on its own; it is not a rule that every ticket must ship end-to-end in one PR. When the smallest genuinely end-to-end slice is still too big to review well, **break it into child sub-issues** and let them stack:

- The parent stays the vertical slice: it names the end-to-end behaviour and is what "done" means.
- The children are steps toward it, each its own PR of about 1,000-1,500 authored lines, each blocked by the previous because it builds on that child's code. Subdivide by **capability** first: a narrower end-to-end behaviour is still the best child. Fall back to layer-shaped children (service, then API contract, then UI) only when the capability genuinely cannot be cut thinner; the vertical-slice rules still govern, and layer-shaped children are the concession, not the goal. The migration rule below still binds: a schema change and the code that reads it stay in one child, never split across two.
- Green is promised at the parent. A child may be internally consistent without being independently demoable: say so on the child rather than inventing a fake user-visible outcome for it. This is the one place the rule that a completed slice is demoable on its own is relaxed: it binds the parent, not each child. Each child PR must still merge without breaking `main`. Keep incomplete user-facing behaviour behind a flag until the parent completes.
- Stack the PRs base-to-tip and rebase with `/marvel-safe-rebase`; review each child as it lands rather than saving one giant review for the end.

Prefer one reviewable vertical slice. Reach for the parent-plus-children shape when splitting would otherwise force you to either ship an unreviewable PR or fake a vertical boundary that the work doesn't have. Upstream's **wide refactor** is the other case where strict vertical slicing is the wrong tool.

Slices are **sequential by default**: one at a time, reviewed before the next starts. Only call two slices parallel when their file sets are verifiably disjoint.

**A migration and the code that reads it belong in ONE ticket.** Splitting a schema/enum change from the gate that depends on it leaves a window where prod reads a shape that doesn't exist yet.

### 4. Quiz the user

Also ask:

- Is any slice too big to review in one PR: should it become a parent with review-sized child sub-issues?

### 5. Publish the tickets to the tracker

Title each ticket by the repository's ticket-title rules, if it has any; otherwise use a short name for the behaviour it delivers. The issue body keeps the slice template below.

Before creating each issue, check its body against the repository's writing rules, if it has any, and keep every fact, acceptance criterion, and required template section.

Before publication, map every applicable health, event and flag implementation commitment in the project's canonical
rollout section to a named existing ticket or an approved slice's acceptance criteria. Refer to shared observations
and their sources instead of copying the project outcome block. Report unowned commitments and resolve them in the
breakdown before publishing; if that changes the approved scope or blocking edges, return to Process step 4. Do not
invent events, flags or new tickets for already-implemented observations. Work without a project keeps applicable
operational verification in its ticket acceptance criteria.

Publish the approved tickets **in dependency order (blockers first)** so each ticket's blocking edges can reference real ticket identifiers. Use the tracker's native blocked-by relation, and make each ticket a sub-issue of the parent when there is one.

When the source is a project spec in the tracker, file the approved tickets under that project. When the source has a design record, use the ticket-link handoff below for related ADRs.

For a UI ticket with a current product or design surface to compare, attach a before-and-after or current-and-proposed
comparison when words alone would not show the change. Simple edits can use ordinary acceptance criteria; do not invent
product screenshots for work with no rendered surface.

When publishing, the **frontier** is any ticket whose blockers are all published. For a purely linear chain that means top to bottom.

#### Duplicate search before each create

Immediately before each create, search the tracker for an issue already covering that slice and read any
candidate's full body and comments. A ticket the user has declined as covering this slice, in `marvel-adr` or in Process step 4, is
not a match. A match gets no new issue: report it and, if the approved chain
needs to change, return to Process step 4 (Quiz the user) and get approval before writing. Never restore a label a
person removed from an existing issue.
An incomplete or failed duplicate search stops that ticket's create.

In a dry run or preview, run the same search at the would-create point and report the proposed ticket or the reason to
skip it, but write nothing to the tracker. Approval of the breakdown is still required before a real publish.

Leave every new ticket in the default state: see "Tracker".

<issue-template>

## Parent

A reference to the parent issue (if the source was an existing issue, otherwise omit this section).

## What to build

The end-to-end behaviour this ticket makes work, from the user's perspective, not layer-by-layer implementation.

ADRs this ticket must respect: their qualified ids and the constraints they impose, or none when no ADR applies.

Design record, when applicable: the source document's URL and this ticket's section reference. Keep the ticket's
own pinned record section in Agent notes as well; for work without a project, the record lives in Agent notes.

## Acceptance criteria

- [ ] Criterion 1
- [ ] Criterion 2

## Verification

The test, lint and build commands that must be green, written out as the repository runs them. Where the ticket touches code that processes real, sampleable data, name the
corpus replay and the **rows changed** it must report.

## Blocked by

- A reference to each blocking ticket, or "None (can start immediately)".

</issue-template>

When the source has a design record, keep each ticket's exact paths, test seam and contracts in its section of the design record, pinned by that
section's `Re-explored at: <main sha>` when present, otherwise the record-level `Explored at: <main sha>`.
Copy that section and its applicable freshness sha into Agent notes so a builder without access to the tracker can use it. For the
children of a ticket that `marvel-plan` split, leave the record section and its Agent notes copy to the ticket-link
write-back, which adds one per child. When
there is no design record, leave the record line and the record section out of the ticket.
Keep prototype snippets only when they express a contract more precisely than prose.

### 6. Report

Upstream ends at step 5. Here, list the created identifiers and URLs in dependency order. `marvel-review` runs on a slice before its first push only when the review risk rule in `marvel-autonomous-work` requires it. Once any ticket-link write-back below is done, `marvel-autonomous-work` can take that chain from here.

When the source has a design record, the created tickets need the ticket-link write-back before planning. If `marvel-adr`
is running this skill, or `marvel-plan` sent a ticket here to split it, return the tickets to its [ticket-link write-back](../marvel-adr/references/workflow.md#write-back-ticket-links),
which runs in the same session. Otherwise, ask the user to run `/marvel-adr` (Codex: `$marvel-adr`)
with the created tickets. A source with no design record has no write-back.

Done when every approved ticket exists with blocking edges and binding ADR ids, plus its design-record section in Agent
notes when the source has a design record (for split children, after the write-back).
Next: for a source with a design record, the ticket-link write-back (in the same `marvel-adr` or `marvel-plan` run, or `marvel-adr` when typed on its own); then `marvel-plan` for the first unblocked ticket.

End your final message with this line, with nothing after it: `Step 3 of 3 done: marvel-to-tickets. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. A source that is not a project spec in the tracker is not a project step: end with the `Next:` part alone.
