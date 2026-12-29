---
name: marvel-sfe-scenarios
description:
  Decompose a big story or vision into SPICIER vignettes with framed metrics, or audit an existing scenario set against
  the SPICIER bar.
disable-model-invocation: true
---

# SFE Scenarios

Turn a **big story** into a **vignette set**, or audit a set that already exists. Vocabulary, laws, the SPICIER bar,
and the vignette format all come from `marvel-scenario-focused-engineering`: load it and its `SPICIER.md` and
`VIGNETTE-FORMAT.md` before writing anything.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Process

### 1. Gather the source

The input is a big story (a document or its URL), an `/marvel-sfe-press-release` draft in the conversation, or a
described vision. Unresolved comments on the source doc are open product questions: carry them into the set, never drop
them. Read the full comment threads first, not only the previews a document tool may return.

### 2. Ground the personas

Personas come from evidence, not imagination:

- Personas come from the canon: the team's one persona registry. With no registry, reuse the personas in its existing
  scenarios. Never mint a new name per doc.
- Ground the chosen persona in a live account shape: customer or design-partner docs, interview and meeting notes, and
  the channels where customers talk to the team.
- Where behavior claims matter, check the product analytics rather than asserting.
- Where the research simply doesn't exist, keep the vignette but log the gap as an open question: the R of SPICIER is
  allowed to be _open_, never _faked_.

### 3. Write the set

Follow `VIGNETTE-FORMAT.md`: 3–7 vignettes, each with Persona / Scenario / What this uniquely shows / Framed metric,
then the set-level sections (Dimensions covered with honest value scores, Open product questions, How this informs the
spec).

While writing, hold the two directions of the scope law:

- Every claim the big story makes lands in at least one vignette, or gets flagged as unbacked.
- Every vignette shows something unique, or gets merged.

### 4. Audit (when the set already exists)

Score each vignette against the seven SPICIER attributes, quoting the failing sentence for every "needs work". Then
check the set-level rules: uniqueness, big-story coverage, extractable beats, honest value scores, carried-over open
questions. Deliver the audit in conversation; don't rewrite the doc unless asked.

### 5. Publish

The set lives beside the big story, where the team keeps its product documents, or inline if the user prefers. Never
publish without being asked.

The natural next step is `/marvel-sfe-frame` to map the set onto existing projects and derive What Must Be True.
