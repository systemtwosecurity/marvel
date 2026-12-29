# Finder Angles: one independent agent per angle

Each angle below is spawned as its **own** finder agent via the `Agent` tool,
running in parallel with the domain reviewers (`reviewer-tiers.md`) and with one
another. Give each agent a single angle and nothing else; it surfaces candidates
only through that one lens.

This mirrors how Claude Code's `/code-review` runs its finder phase, and the
single-lens-per-agent split is deliberate, not incidental:

- **Independence beats suppression.** One agent told to "run all the angles"
  quietly trades them off: it finds a removed guard, decides the diff is
  basically fine, and stops hunting language pitfalls. Separate agents can't
  suppress each other. **If two angles flag the same line for different reasons,
  both are recorded**: dedup happens later, at verification, not here.
- **Narrow goes deeper.** An agent whose only job is the removed-behavior audit
  digs further on that one axis than a generalist correctness reviewer who is
  also juggling null derefs and races.

These agents are **additive to**, not a replacement for, the domain reviewers.
Domain reviewers bring framework/security/async expertise and MARVEL pack
lessons; angle agents bring exhaustive single-axis bug hunting. They overlap
(e.g. `review-correctness` covers some of Angle A/D): that's fine; the verify
phase dedups by line + mechanism.

## Recall first, then verify

Each angle agent **over-surfaces**: surface any candidate with a nameable
failure scenario, even one you're only half-sure of. A separate verification
phase (`verification.md`) culls false positives with a quote-the-line rubric:
that two-stage split is the whole design. An angle agent that silently drops
half-believed candidates bypasses verification and is the dominant cause of
missed bugs. The angle agent's job is recall; precision is the verifier's job.

State a concrete `trigger` for every candidate (inputs/state → wrong
output or crash). A candidate with no nameable trigger isn't a finding: it's a
vibe; drop those, not the half-sure-but-concrete ones. There is no candidate
count limit: return them all, most severe first.

---

## Correctness angles (one agent each)

### Angle A: line-by-line diff scan

Read every changed hunk line by line, then read the *enclosing function* for
each hunk: bugs in unchanged lines of a touched function are in scope, because
the PR re-exposes or fails to fix them. For each line ask: what input, state,
timing, or platform makes this line wrong? Hunt for inverted/wrong conditions,
off-by-one, null/undefined deref, missing `await`, falsy-zero checks
(`if (count)` when `0` is valid), wrong-variable copy-paste, an error swallowed
in a `catch` that should propagate, unescaped regex metacharacters.

### Angle B: removed-behavior auditor

For every line the diff DELETES or replaces, name the invariant or behavior it
enforced, then search the new code for where that invariant is re-established.
If you can't find it, that's a candidate: a removed guard, a dropped error
path, a narrowed validation, a deleted test that covered a real case. This is
the angle that catches refactors which read as locally consistent on both sides
but quietly lost a check.

### Angle C: cross-file tracer

For each function the diff changes, find its callers (Grep for the symbol) and
check whether the change breaks any call site: a new precondition, a changed
return shape, a new thrown exception, a new timing/ordering dependency. Then
check callees: does a parallel change elsewhere in the same PR make a call
here unsafe? **Return-shape consumer audit** lives here: when the diff adds,
removes, or renames a field on a return type, list every caller that reads the
OLD shape and confirm each was updated. Telemetry, logging, and tracker calls
riding the old shape are the classic silent breakage: they don't fail tests but
lie in production.

**Alternate-path / uncovered sibling caller**: the higher-value direction is the
inverse trace. When the diff adds a guard, wait, cache/marker refresh, or
telemetry emit at ONE entry point, the sibling call sites that reach the same
downstream state are usually NOT in the diff, so scanning only changed hunks
misses them. Grep the invariant, not the diff: `rg` the state field, cache key,
event name, or marker the diff touched, list every writer/caller that reaches it,
and surface any left uncovered as a candidate, naming the specific sibling (a
guard added on the bulk path but not the single-write path; a wait added for one
queue consumer but not its sibling). This is one of the most frequent shapes a
review finds; it overlaps the altitude dimension below: record it from both
angles and let the verifier dedup.

### Angle D: language-pitfall specialist

Scan for the classic traps of the diff's language/framework: JS falsy-zero,
`==` coercion, closure-captured loop vars; Python mutable default args,
late-binding closures, truthiness of empty collections; Go nil-map write,
range-var capture; SQL/NoSQL injection; timezone/DST drift; float equality;
unawaited promises / un-gathered tasks. Flag any instance the diff introduces.

### Angle E: wrapper/proxy correctness

When the PR adds or modifies a type that wraps another (cache, proxy,
decorator, adapter, repository): check that every method routes to the wrapped
instance and not back through a registry/session/global, e.g. a caching
provider whose `delegate` resolves IDs via `session.get(...)` instead of
`delegate.get(...)` will re-enter the cache or recurse. Also confirm the
wrapper forwards every method its callers actually use; a silently missing
forward surfaces as `undefined`/`AttributeError` only on the uncommon path.

---

## Dimension: altitude

Check that each change sits at the right depth, not as a fragile bandaid.
Special cases layered onto shared infrastructure are a signal the fix isn't
deep enough: a guard added at one call site for a problem that lives in the
shared mechanism will be forgotten at the next call site. Prefer generalizing
the underlying mechanism over stacking special cases. Flag a change as an
altitude problem only when you can name the call site(s) that will reintroduce
the bug because the fix didn't go deep enough.

## Dimension: efficiency (only when the diff adds real waste)

Flag wasted work the diff *introduces*: redundant computation or repeated I/O
in a loop, independent awaits run sequentially that could run together, blocking
work added to startup or a hot path, a query inside a loop that should be a
single batched call. Also flag long-lived objects built from closures that keep
a large enclosing scope alive for the object's lifetime (a memory leak). Name
the cheaper alternative. Do **not** micro-optimize cold paths or flag
theoretical inefficiency with no measurable cost: that's noise.

---

## Cleanup & design angles (one agent each)

These surface reuse, simplification, and module-depth opportunities: quality,
not correctness. They are **low/medium severity** and clearly labelled (`cleanup:`
/ `design:`) so they never crowd out bug findings (see `presentation.md`). They
earn their place because they are held to a stated bar, not taste: the DRY rule
is explicit (search the shared packages and the local module's own helpers before
writing a new one; import the canonical source and extend rather than redeclare),
and `codebase-design.md` sets a concrete bar for abstractions (the deletion test;
"one adapter = hypothetical seam, two = real").

A refactor _is_ a valid recommendation when it removes real complexity or makes a
module deeper (a smaller interface in front of substantial behavior). The
guardrail is that bar, not a blanket ban: **propose a refactor only
when it passes the deletion test — imagine deleting the abstraction; if
complexity reappears across callers it earns its keep, if it vanishes it was a
pass-through. Never propose a seam, port, or abstraction whose only justification
is a hypothetical future caller (KISS/YAGNI).**

### Angle F: reuse / dedup auditor

For each new symbol the diff introduces — a constant, type, enum, helper,
validator, util, hook, or component — search for one that already exists before
accepting it. Grep the repository's shared packages and the local module's
`utils/`/`lib/` first. Flag: a newly-written helper/constant that duplicates an
existing one; an inline union/enum that diverges from a canonical type that
should be imported; hand-rolled validation that a shared schema (say, one in
`@acme/api-types`) already provides; a re-implemented design-system component (cross-check `design-system-charter.md`). Name the existing symbol and
its import path so the fix is import-and-delete, not a rewrite.

### Angle G: simplification finder

Flag needless complexity the diff *introduces* (not pre-existing code): a
special-case branch the general path already covers; a manual loop a single
built-in expresses (`map`/`filter`/`Object.fromEntries`); redundant intermediate
state; a condition that always evaluates one way; dead code the diff leaves
behind. Propose the simpler equivalent concretely. A refactor that genuinely
collapses this complexity is welcome, including extracting a helper when **two
or more** real call sites already duplicate the logic. What you must **not** do
is propose a "cleaner" rewrite of code that already works and is no more complex
than the task needs, or extract an abstraction for a single caller: three
similar lines beat a premature abstraction (KISS/YAGNI). If you can't name the
concrete redundancy the diff added, there's no finding.

### Angle H: module depth (codebase-design)

Read `codebase-design.md` for the vocabulary and bar (Module, Interface, Depth,
Seam, Adapter, the deletion test, the two-adapter rule). This angle judges the
_shape_ of what the diff added against that bar, in both directions:

- **Shallow module / pass-through**: a new wrapper, manager, helper, or layer
  whose interface is about as complex as its implementation and hides nothing.
  Apply the deletion test: if deleting it and inlining the body removes a file
  without adding complexity anywhere, it's pass-through indirection — flag it.
- **Speculative seam**: a port, interface type, DI seam, or strategy map with
  exactly one implementation and no second real adapter (production + a genuine
  test fake counts; an imagined future one does not). One adapter = hypothetical
  seam; recommend collapsing to the concrete.
- **Missed deepening**: substantial logic the diff spreads across several call
  sites (each re-deriving the same shape, ordering, or invariant) that a single
  small interface would absorb. Recommend the deeper module only when you can
  name the call sites that would shed complexity: this is the inverse of
  pass-through, and the deletion test is what tells them apart.
- **Leaked invariant**: a value that's only valid from a specific source or in
  a specific unit/shape passed around as a bare `string`/`number`/`dict`, forcing
  every caller to re-assert the constraint (the "encode invariants in types"
  rule). Recommend a NewType/brand/discriminated union blessed at the one
  construction seam: a thin wrapper, not a class hierarchy.

Every Angle H finding names the concrete cost (the file to delete, the callers
that re-derive, the comment that's really a type). "Could be cleaner" with no
named cost is not a finding.

---

## Out of scope

Do not surface, from any angle:

- Style, naming, formatting, import ordering.
- New abstractions / seams / "cleaner" rewrites whose only payoff is taste or a
  hypothetical future caller: respect KISS/YAGNI and the deletion test. (Angles
  G and H propose refactors that collapse real, present complexity; they do not
  propose aspirational architecture.)
- Missing tests for code with no documented contract (the testing reviewer owns
  coverage; don't double-flag).
- Anything outside the changed hunks and their enclosing functions/callers.

Deep, codebase-wide cleanup sweeps are still `/simplify`'s job; these angles
surface only what's visible in the diff and its immediate neighbours.
