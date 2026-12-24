# Design Challenge / Design It Twice

Use this before implementation planning when a task may introduce a new shape. The goal is to decide whether code is
needed, find the smallest existing seam to extend, and challenge structural designs before they become briefs.

Uses the vocabulary in [SKILL.md](SKILL.md): **module**, **interface**, **seam**, **adapter**, **leverage**.

## 1. Build the evidence and reuse dossier

Record:

- Triggering input or desired capability, where it was observed, and measured impact when real data is sampleable.
- Current behavior with `file:line` evidence.
- The ticket request separately from its suggested implementation.
- Applicable ADR and MARVEL constraints.
- Design-blocking unknowns, how to resolve each one, and the exit criterion.
- A **reuse ledger** for realistic duplication or interface risk: shared/exported constants and types, helpers intended
  for reuse, components, schemas and validation, persisted fields, endpoints, dependencies, and module interfaces or
  seams. Each entry names the searches performed and the existing target to reuse or why a new surface is warranted.

Do not create ledger entries for private local variables, one-off callbacks, or trivial internal helpers. Three similar
local lines are better than a speculative abstraction.

For a bug fix, name the observed triggering input. If none can be named, follow repository policy and ticket the
hypothesis instead of silently shipping defensive code.

### Minimum-change ladder

Before proposing custom code, walk these in order and stop at the first option that fully preserves acceptance:

1. No code: the capability already exists or the evidence does not warrant a change.
2. Extend an existing implementation or seam found by the reuse search.
3. Use the standard library.
4. Use a native language, platform, or framework feature.
5. Use an already-installed dependency.
6. Use direct minimum code when an abstraction would not remove complexity from multiple real callers or support a real
   variation seam.
7. Only then introduce the smallest new module or abstraction justified by the deletion test or a real variation seam.

Record the first rung that works and why higher-cost rungs are unnecessary. A new dependency is behind every existing
option. Three similar local lines remain better than a premature abstraction. Prefer the shortest safe diff across the
fewest files; do not add speculative fallbacks, retries, validation, compatibility layers, or configuration. Do not use
this ladder to weaken boundary validation, security, accessibility, or error handling that prevents data loss.

## 2. Classify design risk

Evaluate structural effects before labeling work mechanical: **Level 2 takes precedence** whenever any Level 2 trigger
applies, even when the edit is generated, a rename, or otherwise mechanical.

### Level 0: mechanical

Exact renames, generated updates, and formatting-only changes with no Level 2 effect. Skip the critic, record
`NOT_REQUIRED`, verify references, and run the appropriate checks.

### Level 1: bounded local behavior

A reproduced local bug, internal branch change, or small behavior using an established pattern, and only when no Level
2 trigger applies. Write a short dossier, consider the existing-seam and no-change options, and propose one design. Run
`design-critic` only when exploration finds a meaningful unknown. When no critic runs, record `NOT_REQUIRED` as the
gate outcome.

### Level 2: structural or high-risk

Use this level for persisted state; new or changed module interfaces, shared schemas, or public contracts; cross-service
behavior; lifecycle, retry, concurrency, or cancellation; a new dependency; several projects or services; or material
security or operational risk.

Produce three materially different alternatives in one orchestration pass. Include an existing-seam/minimum-code
alternative and a no-change/no-new-abstraction alternative where plausible. Compare depth, locality, seam placement,
failure behavior, and operational safety. One independent `design-critic` review is mandatory; do not spawn one agent
per alternative by default.

## 3. Apply the verdict

The critic returns one verdict:

- **PROCEED**: the chosen design is warranted.
- **REDESIGN**: replace it and rerun this gate.
- **NO_CHANGE**: produce an evidence-backed report; do not mark an existing ticket Done.
- **RESEARCH**: name the missing fact, how to obtain it, and the exit criterion.

For a design gate that runs, only PROCEED allows the implementation brief and builder dispatch. REDESIGN and RESEARCH
block them; NO_CHANGE ends the code path with an evidence report. The critic challenges implementation shape, not
product authority: it cannot cancel a requirement, close a ticket, or materially rewrite acceptance criteria. A simpler
implementation preserving acceptance may proceed; a change to product intent or public behavior goes to the autonomous
advisor or user.

This stop is binding for every consumer of this policy, including `marvel-autonomous-work`, `marvel-plan`, and
`marvel-adr`: on the second consecutive REDESIGN or RESEARCH for the same unresolved fact or invariant, stop the
automatic loop and surface the decision to the advisor or user. Rewording the same blocker does not reset the stop.
Persist the record pointer before acting on every verdict, and append later verdicts to that same design record so the
repeated blocker remains visible on resume; do not create a second retry-state schema.

Record the verdict, reuse ledger, rejected alternatives, relevant code references, base commit or review date, and
unresolved assumptions. A reviewed record may be reused, but refresh named code references, reuse searches, ADR/MARVEL
constraints, and dependency or contract state first. If those remain valid, do not repeat the full exercise.
