# Enter MARVEL Planning Mode

Plan a ticket before building. Use the light path by default; use the full path for a stale record or large ticket.

## Usage

```text
marvel-plan <ticket id or URL>
```

Read [Light per-ticket plan](#light-per-ticket-plan) first. The [full plan](#full-plan-for-a-stale-record-or-large-ticket)
is conditional. The spec is the description of the ticket's project, or the ticket itself when it has no project.
If a local copy is needed, use the ignored current run folder and never commit it.

---

Run before building each ticket. `marvel-autonomous-work` calls the light plan as its first stage, and `marvel-build`
calls it when the ticket's Agent notes hold no plan.

---

## Light per-ticket plan

Use this path by default. Take the [full plan](#full-plan-for-a-stale-record-or-large-ticket) when either holds:

- The design record is stale: step 2's scoped diff shows a contract changed, or the project has a design record with no
  section for this ticket.
- The ticket is large: its work will not fit one PR of the size `marvel-autonomous-work` sets for a track, or one fresh
  context window, the size `marvel-to-tickets` gives a slice.

The caller approves the plan. When `marvel-autonomous-work` calls this skill, its orchestrator approves the plan and
goes on without asking the user, unless it was started with `autonomy=plan`: then the user approves. When a person ran
`marvel-plan` or `marvel-build`, that person approves.

1. Read the ticket. If it has a project, read that project's description and, when it has a design record, the
   ticket's section of it. For work without a project, the ticket is the spec; no project or project block is required.
   Read the ticket's comments too. For a project-backed ticket, check that the project description states its outcome:
   who can do what they could not before, the measure that shows it with its baseline and target, the date to check it,
   and who checks. Ask only for what is missing before continuing. If the builder cannot reach the tracker and the
   ticket has a project, its Agent notes must carry the outcome context, and the record section when the project has a
   design record; ask for missing context.
2. Read the index of the decision records (ADRs), if the repository keeps one, and the linked ADRs. When the work has a
   design record, use this ticket's record section's `Re-explored at: <main sha>` when present, otherwise the record-level `Explored at: <main sha>`, and check
   that sha against `git diff --stat <sha>..origin/main -- <paths>`; read the scoped diff only when it is non-empty.
   With no design record, skip the freshness check.
3. If the record is stale, switch to the full plan, which refreshes it. For a decision made mid-build or without a
   project, use the standalone decision path in the [MARVEL ADR workflow](../../marvel-adr/references/workflow.md).
4. Apply the relevant pack guardrails and product constraints. Search MARVEL for decisions the record left open;
   carry binding lessons and ADR constraints into the ticket.
5. Write the plan into the ticket's Agent notes and keep the existing slices. A builder brief is written from these
   fields, so fill each one:
   - **Observed trigger**: the real input or request behind the ticket, and where it was seen.
   - **Findings**: current behaviour and settled decisions with file:line evidence, and any open question.
   - **Owned files**: the files to change.
   - **Reuse targets**: the existing code to build on.
   - **Constraints**: the binding ADR ids and lessons, and what is excluded.
   - **Required skills**: the domain skills the work needs, and `marvel-tdd` when tests come first.
   - **Test-first list**: the meaningful tests to write before the code.
   - **Verification**: what the verify stage needs beyond the verify command, which already lints the changed files and
     runs typecheck and the selected tests for each project owning one: a project to add by name, and any check it does not run, such as a build, a
     browser run or an end-to-end run.

   Present the plan once to its approver.
6. Keep the plan in the ticket. Before writing a plan or proposal file into the repository, stop and ask for a reason
   to keep it there.

The light path has no interview, re-slicing or pre-reflection. Return to the invoking builder after updating Agent notes.

## Full plan for a stale record or large ticket

The full plan reads the whole spec, refreshes the design record and has a large ticket split, then finishes as the
light plan does. It has no interview and no slicing of its own: the
[MARVEL ADR workflow](../../marvel-adr/references/workflow.md) owns the interview and the design record, and
`marvel-to-tickets` owns slicing.

Start the work when invoked, without asking whether to proceed. Planning is a separate phase: do not start implementing.

1. **Load the spec**
   - For project work, read the project description under the headings `marvel-project` writes:
     `## Scenario Trace`, `## Problem Statement`, `## Solution`, `## User Stories`, `## Product Implications`,
     `## Constraints and Guardrails`, `## Implementation Decisions`, `## Testing Decisions`, `## Rollout and Rollback`,
     `## Observability`, `## Out of Scope` and `## Further Notes`. The goal is in Problem Statement and Solution, the
     non-goals in Out of Scope, the binding packs and ADRs in Constraints and Guardrails, and the test seams and verify
     commands in Testing Decisions.
   - Check that the description states the project outcome, as step 1 of the light plan lists it, before continuing. If
     the description is unreadable or required values are missing, ask only for that context and resolve it first.
   - For work without a project, the ticket is the spec and needs no project block. Read the headings
     `marvel-to-tickets` writes: `## What to build`, `## Acceptance criteria`, `## Verification` and `## Blocked by`.
   - When the work has a design record, read it and the ticket's section of it.

2. **Load the packs**
   - Read each pack that `## Constraints and Guardrails` names, from `marvel/packs/<pack-name>/`: its README.md and
     guardrails.md.
   - **Always load every pack whose `pack.json` has `inject_policy: "planning"`**, whether or not it is named.
   - Guardrails are the pack's standing prose; the recorded lessons are not in them. Search `marvel_search_lessons` for the spec's domain nouns to reach those: a query per concern the spec raises, not one query per pack. Planning is where lessons are worth the most and where no file-scoped lesson is injected: the Edit/Write hook only fires once you are already writing the code the decision produced. The session-start and prompt-submit paths are not tool-gated and do fire, so a MARVEL lesson block arriving in a planning session is expected, not stale.

3. **Load existing ADRs**
   - Read the index of the decision records, if the repository keeps one, before planning
   - Read any ADRs that relate to the spec's domain (architecture, data model, integration patterns, technology choices)
   - Note constraints that the plan must respect: these are prior decisions with load-bearing reasons
   - During planning, flag proposed changes that contradict an ADR only when the friction is real enough to warrant reopening the decision. Don't list every theoretical conflict: only ones where the spec's goals genuinely collide with a recorded decision
   - When the plan changes a decision an ADR records, revise that ADR or supersede it in the same change, following
     `.claude/skills/marvel-domain-modeling/ADR-FORMAT.md` ("Revise or supersede"); the plan names the ADR it touches
   - Before writing a plan or proposal file into the repository, stop and ask for a reason to keep it there

4. **Explore the codebase**
   - Explore the codebase to find the relevant files, patterns and dependencies
   - Identify existing implementations that relate to the spec
   - Note risks, unknowns and areas needing clarification

5. **Refresh the design record**

   When the record is stale, follow the refresh path in the
   [MARVEL ADR workflow](../../marvel-adr/references/workflow.md) before writing the plan. That workflow runs the
   interview, applies the risk-scaled design challenge in
   [`marvel-codebase-design/DESIGN-IT-TWICE.md`](../../marvel-codebase-design/DESIGN-IT-TWICE.md) and saves the record.
   Only PROCEED or `NOT_REQUIRED` permits planning; REDESIGN and RESEARCH return to that workflow, while NO_CHANGE ends
   the planned code path with evidence. Skip this step when the record is current and the ticket is only large.

6. **Analyze and plan**
   - Synthesize the spec, the codebase exploration, the design record and the ADR constraints into an implementation plan
   - Map each acceptance criterion to implementation steps
   - Document assumptions about the codebase
   - Identify risks and unknowns
   - **Module depth check:** For each new module, abstraction, helper, or seam the plan introduces, apply the deletion test: imagine deleting it — if complexity vanishes, it's a pass-through and shouldn't be added; if complexity reappears across callers, it's earning its keep. Don't apply this to every existing module: only to new ones where shallowness is suspected. Flag any planned abstraction that fails the deletion test and propose inlining or restructuring instead.
   - **Check for a recorded rule before inventing one.** Every time the plan picks a library, names a convention, chooses a storage or transport, or settles a design branch, search `marvel_search_lessons` for that decision's nouns first. A hit is a repo rule, not a suggestion: follow it, or state in the plan that you are deviating and why. An empty result means no rule was recorded, not that the choice is unconstrained; a result marked `inconclusive` means the search never reached the corpus: re-query rather than concluding either way.

7. **Split a large ticket**

   Do not slice the work here. Hand a large ticket to `marvel-to-tickets` (`/marvel-to-tickets`, Codex:
   `$marvel-to-tickets`), which owns the slicing rules, the breakdown approval and the publication checks, and makes
   the ticket a parent with child sub-issues. When the ticket has a design record, then follow
   [Write back ticket links](../../marvel-adr/references/workflow.md#write-back-ticket-links) with the child tickets, so
   the record and each related ADR's `Tickets:` line name them. Then run the light plan on each child.

8. **Check product constraints**
   - Read the product constraints the repository records, in the planning packs from step 2 or where its conventions
     say. Skip this step when it records none
   - For each proposed change, verify:
     - Does the feature exist for the kinds of account or plan it targets?
     - Does the data model change follow the recorded rules for who owns a record and who can see it?
     - Does it let data cross a sharing boundary?
   - If any constraint is violated, **STOP and report** before proceeding

9. **Generate pre-reflection**
   - Create a structured pre-reflection
   - Include plan steps, assumptions, risks, unknowns
   - Assign confidence score (0-1)

10. **Write and present the plan**
   - Write the plan into the ticket's Agent notes with the fields in step 5 of the light plan
   - Explain how each acceptance criterion will be met
   - Highlight guardrail concerns
   - Show the project's rollout checks as they stand, when its description has them
   - Present the plan to the approver the light plan names

### Important Constraints

- **Validate assumptions** against the actual codebase
- **Be explicit about unknowns**
- **Map all acceptance criteria** - Ensure nothing is missed
- **Respect existing ADRs** - If the plan contradicts a recorded ADR, surface the conflict explicitly rather than silently ignoring it
- **Deletion test for new abstractions** - Before planning a new module or seam, imagine deleting it; if complexity vanishes, don't add it
- **Check plan prose against writing tropes** - the plan and any spec text you write are prose a developer reads, so check them against the repository's writing rules, if it has any, and rewrite any pattern that repeats and any cluster of several while a single instance can stay, keeping every fact, decision, and required section.

Done when the ticket's Agent notes hold every field in step 5 of the light plan and its approver has approved it.

Next: `marvel-build`. The stage order is in `tools/agent-skills/stages.json`.
