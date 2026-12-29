---
name: marvel-sfe-frame
description:
  Frame a scenario set for delivery — map it onto existing projects and specs, derive What Must Be True and the
  riskiest assumption per scenario, and produce the scenario traces that marvel-project and marvel-to-tickets carry.
disable-model-invocation: true
---

# SFE Frame

Turn a **vignette set** into a delivery frame: what already exists, what must be true, what's riskiest, and the
**scenario traces** downstream specs and tickets will carry. Vocabulary and laws come from
`marvel-scenario-focused-engineering`: load it first.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Process

### 1. Map onto what exists: before inventing anything

A new scenario rarely means a new project. A big story usually decomposes onto several _existing_ projects: a
"checkout in one tap" story might land on saved payments, address lookup, fraud checks and order tracking. That mapping
is the norm, not the exception.

For each vignette, list its beats, then map every beat to its owner:

- **Projects**: search the tracker. Check work in progress, paused, specified but not started, and in the backlog:
  paused projects that own a beat are a finding ("this scenario needs X un-paused"), not a gap to rebuild.
- **Specs**: wherever the repository keeps them, for a project and for a ticket without one.
- **Shipped behavior**: the feature may already exist; check before scoping it again.

Output: a beat → owner table per vignette. The **"no owner" rows are the actual new work**: everything else is
sequencing and dependencies on work already chartered.

### 2. What Must Be True

Per vignette, 3–5 items, applying this razor:

- Absolute minimum for the persona to reach the scenario's resolution.
- Can't fake, mock, or work around it.
- Without it, the vignette is worthless.
- Everything else gets cut: list the cuts explicitly (the "NOT must be true" list is half the value).

### 3. Riskiest assumption and release grouping

Name the **riskiest assumption** in the set (the belief that, if wrong, makes the rest worthless) and the **cheapest
validation** that tests it (for example: "ship Release 1, measure how many people who see the prompt act on it"). Then
group the must-be-trues into releases, each with: why these belong together, what we learn, and the metric that tells
us.

### 4. Wire the framed metrics

Each vignette's framed metric becomes concrete: name the analytics events now, so the spec inherits them. One rule
applies downstream: declared events are emitted in the same PR that ships the behavior.

Prepare a `## Framed metric` block for each project the vignettes map onto: the outcome, what counts as an attempt and
as a success, the measure with its baseline, the target, the date to check it and who checks. Hand the block to
`marvel-project`; this skill does not write to the tracker. The per-vignette `**Framed metric:**` labels stay as prose.

### 5. Hand off with traces

The frame document takes the project-doc shape (the `marvel-project` format: Problem / User / Outcome with success
metrics / Not in Scope / riskiest assumption / suggested releases), with the beat → owner table and traces as its SFE
additions. It lives inline, or beside the scenario set if asked, and closes with one **scenario trace** per cluster of
new work: scenario name + link, the beats served, and the framed metric. From here:

- `marvel-project` writes the spec for a cluster, carrying its trace.
- Its `marvel-to-tickets` handoff slices the spec; every slice names its beat.

This skill **reads** the tracker; it never creates or modifies projects and tickets: that is
`marvel-project`/`marvel-to-tickets` territory.
