---
name: marvel-sfe-walk
description:
  Walk a scenario beat by beat as its persona against the current product, a spec, a PR, or a ticket set — reporting
  which beats work, which break, and whether the framed metric is wired.
disable-model-invocation: true
---

# SFE Walk

Replay a scenario **as the persona** against the work in front of you, and report where the story breaks. Vocabulary
comes from `marvel-scenario-focused-engineering`: load it first. A walk is read-only: it produces findings, never edits.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Setup

Identify the scenario and the target:

- If given a scenario (a URL or inline), walk that.
- If given only a work item (spec, PR, ticket), find its scenario trace. **A missing trace is the first finding**:
  report it, then either walk the scenario the work plausibly serves (say you inferred it) or stop if none exists.

Decompose the scenario into numbered beats before looking at any code: the beat list comes from the story, not from
what the implementation happens to do.

## Persona discipline

Use only what the persona has: their tier, their workspace type, their integrations, their screen. No admin backdoors,
no direct DB reads, no "the engineer could just…". If a beat requires something the persona wouldn't have, that is the
finding.

## The walk

For each beat, gather evidence and assign one of four states — keep them distinct, the difference is the point:

| State          | Meaning                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------ |
| **works**      | Evidence the persona gets through this beat (code path, endpoint, UI, spec section, test). |
| **partial**    | The beat happens but not as the story tells it: name the divergence.                      |
| **missing**    | Searched and confirmed absent.                                                             |
| **can't tell** | Could not verify from here. Never collapse this into "missing".                            |

Cite evidence as `file:line`, spec section, ticket, or a walked URL: a state without evidence is an opinion.

**Verdict:** does the persona reach the scenario's resolution? If not, name the first beat that breaks: "mostly works"
is not a verdict.

**Metric check:** is the framed metric wired? The declared analytics events exist in code (grep the capture calls) and
land where someone will look. An unshipped metric on a shipped beat is a finding: the events ship in the same PR as the beat.

## Modes

- **Spec walk** (pre-build): walk the scenario through the spec's sections. Both directions of the scope law: a beat
  the spec doesn't serve means the spec is missing something; a spec capability no beat requires is scope to challenge.
- **PR walk**: does this diff advance the beat its ticket names, and only that? Off-beat changes are scope findings.
- **Product walk** — walk the deployed app, in a non-production environment, as the persona. When an authenticated
  session is needed, use the repository's end-to-end login helper if it has one. That session is a fixed test account,
  so record any persona tier/workspace mismatch as "can't tell", not as the persona's experience.
- **Demo script**: for a showcase or a session with a customer: output the beat-by-beat script, with what to show, what
  to say, and the framed metric to put on screen. The walk itself runs async on the spec/PR, or live with the customer:
  a demo is a showcase, not a review.

## Report

A table of beats × state × evidence, then the verdict, then findings ranked by how early they break the story. Findings
go to the conversation (or a ticket comment if asked): never fix them in the same session as the walk; a walk that
edits is grading its own homework.
