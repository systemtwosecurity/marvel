---
name: marvel-project
description: "Start or update a project in the tracker with its spec, outcome and rollout checks, then hand off design and ticket decomposition. For standalone work, keep the spec in the ticket."
disable-model-invocation: true
---

# MARVEL Project

Start with the settled work and its intended outcome. Fill gaps in the project spec at the checkpoint below. Cover design questions in the ADR workflow after that checkpoint.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Tracker

Read and save projects and tickets with the tools the repository has for its tracker.

- **Labels**: pick from the tracker's existing vocabulary. Do not invent new labels.
- **State**: create standalone tickets in the tracker's default state for new work. The states downstream of it track **delivery events, not intent**: set one only when you have performed the event it names. You may advance a ticket to the state that means "a PR exists" when you open its PR. **Never set a state that means merged, released or done**: those follow a merge or a release, which you do not perform. Leave the triage, backlog and blocked states to the humans triaging.

- **Project / parent**: update the existing project's spec when one exists; link standalone tickets to their parent issue and preserve that issue's fields and state.

## Spec and design record in the tracker

Write the spec in the tracker's project description. For work without a project, the ticket itself is the spec. Use a
linked proposal document only when collaboration or an unresolved decision needs it before the project.

When design exploration is needed, use the [MARVEL ADR workflow](../marvel-adr/references/workflow.md). It keeps the design record in a document on the project and records qualifying decisions in ADRs.

## Process

1. Read the decision records (ADRs) for the area, starting from their index if there is one, before drafting the spec. Explore the repo to understand the current state of the codebase, if you haven't already. Use the vocabulary from the relevant glossary throughout the spec. Search MARVEL (`mcp__marvel__marvel_search_lessons`) for lessons binding the area: a lesson that constrains the design belongs in Implementation Decisions, not discovered later at review time. Also check for an upstream SFE scenario: an `/marvel-sfe-frame` handoff in the conversation, or a big story / vignette set the work descends from (`marvel-scenario-focused-engineering`). If one exists, the spec opens with its Scenario Trace. If the repository has a domain skill for the area, run it and record what it settles under Implementation Decisions.

2. Sketch out the seams at which you're going to test the feature. Call the Skill tool with "marvel-codebase-design" and use its vocabulary. Existing seams should be preferred to new ones. Use the highest seam possible. If new seams are needed, propose them at the highest point you can. The fewer seams across the codebase, the better: the ideal number is one.

   For an existing project, read its current description in the tracker before
   preparing an update. If the description cannot be read, bring that missing context to the checkpoint below.
   Do not save an existing project until its current description is available. For a new project, gather outcome
   information from settled context.

   For project work, the description carries one `## Framed metric` block with these fields: `Outcome` (one sentence on
   who can do what they could not before), `Attempts` and `Successes` (what counts as one of each, and the query or
   insight that counts it), `Measure` (the quantity checked, its baseline today and where it is read), `Expect` (the
   target), `Check on` (a real date) and `Watched by` (who checks the result). An unknown value stays named as missing;
   do not invent one.
   Bring unsettled choices of attempt event, framed measure, check date and checker to this checkpoint.

   Standalone-ticket work keeps its spec in the ticket and needs no project or project outcome block.

   At the spec checkpoint, confirm the seams and resolve missing required project-description or outcome information.
   Get the user's approval for the draft and its destination in the tracker before saving.

3. For project work, write the spec using the template below and save it to the tracker's project only after the
   checkpoint has resolved the required context and outcome information. Merge agreed changes into an existing
   description, preserving unrelated content and updating its rollout section and fields in place,
   keeping rollout field lines except changes agreed at the checkpoint.
   For a new project, include one complete `## Framed metric` block and one section for the rollout checks (what will be
   checked after release, when, and by whom) with the spec. For work without a project, save the spec to the ticket.
   Before publishing, edit the prose for clarity and preserve every decision.

<spec-template>

## Scenario Trace

If the work descends from an SFE scenario (`marvel-scenario-focused-engineering`): the scenario name + a link to it, the beats this spec serves, and the framed metric; the Observability section below must wire that metric. If there is no scenario, say instead why the work is still worth building (the announcement test: a customer-exciting claim, or a named velocity improvement for internal work).

For project work without an SFE scenario, carry the project Outcome sentence into this fallback.
Standalone work keeps the announcement test above.

## Problem Statement

The problem that the user is facing, from the user's perspective.

## Solution

The solution to the problem, from the user's perspective.

## User Stories

A LONG, numbered list of user stories. Each user story should be in the format of:

1. As an <actor>, I want a <feature>, so that <benefit>

<user-story-example>
1. As a mobile bank customer, I want to see balance on my accounts, so that I can make better informed decisions about my spending
</user-story-example>

This list of user stories should be extremely extensive and cover all aspects of the feature.

## Product Implications

Address these product implications in the spec.

**Scope**: which kinds of user, account or workspace does this affect? Does the feature or entity already exist for each of them, and if you are adding it to a new one, is that an intentional product expansion?

**Data scoping**: what owns the data (for example a user, a team or an organization)? Visibility across owners requires explicit justification.

## Constraints and Guardrails

Reference the pack sections that bind this work; do not restate their rules:

- `marvel/packs/<pack>/guardrails.md#...`
- `marvel/packs/<another-pack>/guardrails.md#...`

Plus the ADRs and glossary terms that constrain the area, and any forbidden or sensitive paths the work approaches.

## Implementation Decisions

A list of implementation decisions that were made. This can include:

- The modules that will be built/modified, and their interfaces
- Technical clarifications from the developer
- Architectural decisions, and any ADR that constrains them
- Schema changes, including index changes
- API contracts
- MARVEL lessons that bind this area
- Specific interactions

Do NOT include specific file paths or code snippets. They may end up being outdated very quickly.

Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it within the relevant decision and note briefly that it came from a prototype. Trim to the decision-rich parts: not a working demo, just the important bits.

## Testing Decisions

A list of testing decisions that were made. Include:

- A description of what makes a good test here: exercise behaviour through the module's public interface, never a side channel. **No mocking of our own code**: the only acceptable double is a true external boundary (third-party API/LLM, network, clock, filesystem), and each one needs a justification. No tautological tests: if breaking the production logic wouldn't fail the test, don't write it.
- Which modules will be tested, and at which seam
- Prior art for the tests (similar types of tests in the codebase)
- The commands that verify the work: the repository's test, lint and build commands for the parts it touches
- Where the change touches code that processes real, sampleable data (extractors, parsers, normalizers, classifiers, ranking, migrations): the corpus replay that will measure **rows changed**, not just a green suite

## Rollout and Rollback

The safe revert path: feature flag, revert commit, or migration rollback steps.

Name the flag for its **rollout shape**, decided here rather than at implementation time: a gradual percentage rollout and a single-user or named-list gate get names that tell them apart (for example `gradual-new-checkout` and `allowlist-new-checkout`). Say explicitly if a flag is a permanent kill switch rather than a temporary gate.

## Observability

What logs, metrics, or errors this needs for operational correctness, and what would page someone if it broke.

For project work, name the `Attempts` and `Successes` observations and their query or insight sources from the project's `## Framed metric`, and say which operational signals and rollout checks use them.
Refer to those fields; do not copy them into a second block.

## Out of Scope

A description of the things that are out of scope for this spec. State the non-goals, not just the omissions.

## Further Notes

Any further notes about the feature.

</spec-template>

## Hand off the work

If the project needs design exploration, follow the [MARVEL ADR workflow](../marvel-adr/references/workflow.md) with the
approved spec. Once the design is accepted, that workflow creates the tickets with `marvel-to-tickets` and writes their
links back in the same run unless the user stops at the record, and then the workflow tells them to run
`/marvel-to-tickets` themselves. Wait when the design reopens. If
the result is `NO_CHANGE`, return its evidence and stop the handoff. For a project on existing patterns that needs no
design exploration, ask the user to run `/marvel-to-tickets` (Codex: `$marvel-to-tickets`) with the approved spec.

For standalone work, keep the current ticket as the spec. Use the [MARVEL ADR workflow](../marvel-adr/references/workflow.md)
for a qualifying decision on that ticket, then hand the ticket to `marvel-plan`.

Done when the approved spec is saved in the tracker and ready for handoff with its source link and any applicable design
record, or the ADR workflow returns the evidence for `NO_CHANGE`.
Next: `marvel-to-tickets` for a project that needs no design work or whose user stopped at the record, `marvel-plan` for the first ticket once the ADR workflow has created the tickets, or `marvel-plan` for a standalone ticket.

End your final message with this line, with nothing after it: `Step 1 of 3 done: marvel-project. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the spec is not saved. If this run went on into the ADR workflow, report the furthest step it reached instead. Standalone work and `NO_CHANGE` are not project steps: end with the `Next:` part alone.
