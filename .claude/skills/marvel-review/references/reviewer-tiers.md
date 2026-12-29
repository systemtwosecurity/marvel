# Reviewer Tiers

The roster is the `review-*.md` agent files under `.claude/agents/`. Each
carries its own `tier:` and, when conditional, a `select_when:` line in its
frontmatter. This file keeps no list of them: Phase 0's `review-context` output
reads that frontmatter and prints the roster for the diff. A CI reviewer, if the
repository has one, can read the same files with the same selection rule.

Under **Review Agents** the context prints:

- **Always**: spawn each one on this diff.
- **Conditional**: each reviewer beside its `select_when`. Match that line
  against the diff and spawn the reviewer only when it applies. A conditional
  reviewer whose rule clearly doesn't apply is noise that dilutes the run.

The selection treats the diff as high risk, so a reviewer's `tier:` can change
with the diff. The rule is `marvel/tools/hooks/src/lib/review-roster.ts`, and
`marvel/tools/review/roster-agreement.json` holds sample diffs, each with the
reviewers it must get, that the rule is tested against.

`design-system-charter.md` is the charter for a design-system reviewer, if the
repository has one; read it only when that reviewer is spawned.

These domain reviewers are what `/marvel-review` has that a generic diff review
doesn't: each one applies real framework/language/security expertise plus the
relevant MARVEL pack lessons, and over-surfaces candidates for the verification
phase. They are **one of two finder populations** spawned in Phase 2: the
other is the angle finders in `finder-angles.md` (one independent agent per
angle). Domain reviewers stay focused on their domain; the angle finders cover
the generic bug classes. The two overlap and the verify phase dedups them.

## Finding output contract

Every reviewer emits findings inside ` ```findings ` JSON blocks per
`marvel/tools/code-review/src/types/findings-schema.json`. Each candidate must
carry a concrete `trigger`; recall-first means surface the half-sure ones too:
verification will cull them.

## Mandatory passes (every reviewer runs these three)

These catch failure modes that a review of the changed lines alone tends to miss
and that then surface only after merge. They are earned, not ceremonial: each
maps to a real class of bug.

1. **Contract-test pass.** For every function whose JSDoc/comment/docstring
   lists accepted inputs ("we accept X, Y, Z"), confirm at least one test pins
   each shape. Re-derive the list from the docs, not the existing test file. A
   documented input with no matching test is a finding: that's the class that
   hides a regex which rejects one of its documented forms.
2. **Return-shape consumer audit.** (Also Angle C.) When a return field is
   added/removed/renamed, list every caller reading the OLD shape and verify
   each was updated. Telemetry/logging riding the old shape is the silent
   breakage: it doesn't fail tests but lies in production. That's the class
   that hides a log line still reading `itemTitles` after the field became
   `itemCount`.
3. **Regression invariant pass (refactor-aware).** If the diff is a refactor
   (signatures preserved, internals rewritten), enumerate the behavioral
   invariants the OLD code guaranteed and verify each is preserved, listing them
   as `INVARIANT: <statement>` lines. A control-flow path that lost a guard,
   dedup, or fallback is a finding even when each side reads as locally
   consistent. That's the class that hides a dropped "already sent" check.

## Verification recipes: check before flagging these classes

Before flagging the left-hand class, run the grep on the right; if the guard
exists, don't flag (or downgrade to PLAUSIBLE and say why):

- "unhandled exception" → `ExceptionFilter`, `APP_FILTER`, `AllExceptionsFilter`
- "missing auth" → `@UseGuards`, `APP_GUARD`, `@Public`
- "no cleanup" → `OnModuleDestroy` and other lifecycle hooks in the full class
- "race condition" → `SETNX`, `WATCH`, `Mutex`, `lock`, `ConditionExpression`
- "SSRF" → `ssrf`, `validate_url`, and the repository's own URL-fetch guard
- "sensitive data in logs" → `LogFilter`, `scrub`, `redact`, `mask`
