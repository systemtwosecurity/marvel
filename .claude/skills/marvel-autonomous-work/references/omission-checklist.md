# The omission checklist: canonical definition

This file is the single source of truth for the five omission classes and the edit-time anti-pattern rules.
`marvel-autonomous-work` (brief Constraints + pre-commit gate), `brief-critic` (lens 2), and the review funnel refer here —
do not restate the classes elsewhere; link to this file.

The findings that survive to PR review are overwhelmingly **omissions**, not a wrong line, but a missing one: a test
never written, a guard never added, a gate never applied. File-matched MARVEL lessons structurally can't catch these
(there's no edited line for a lesson to fire on), so they're enforced as a gate. The five classes are drawn from what
PR review keeps catching:

1. **Tests for new surface.** Verify critical paths, changed behavior, and meaningful failure cases through real
   interfaces. A regression test must fail when the observed bug is reintroduced. Reuse sufficient interface-level
   coverage; do not require a dedicated test for every helper, documentation sentence, or trivial branch.
2. **Per-item isolation.** Isolate failures when the batch contract promises independent item outcomes. Report
   intentionally handled failures to the repository's error tracker, never log-only; an item rejected for its own bad
   input is a counted result, not an error event. Do not add catch-and-default around internal calls or hide missing response data;
   atomic operations should fail together.
3. **Race safety.** Any check-then-act on filesystem / DB / shared state (stat-then-read, exists-then-write,
   read-modify-write) is atomic or scoped to a single handle/transaction: no TOCTOU window between the check and the
   use.
4. **Idempotency.** Mutations subject to retry, replay, or duplicate delivery must honor their deduplication contract:
   no unintended double-insert, double-charge, or double-notify. Separate duplicate delivery from a second intentional
   user action.
5. **Gating.** Every new user-facing surface or mutation inherits the page's **flag gate** _and_ its **permission
   gate**: it never paints or writes for a viewer who lacks the entitlement.

**In the brief:** name the classes that bind the diff in the Constraints section (an fs-scan slice → isolation + race;
a new mutation → idempotency + gating + tests). A lifecycle-shaped slice (background execution, retries, cancellation,
timers, webhooks, any concurrent actor) needs more than a class name — the four-part state model in
[`brief.md`](brief.md): actors, ownership rules, a transition table, and failure ordering.

**Before commit:** re-run the checklist against the actual diff. Passing `lint`/`test`/`build` will _not_ reveal an
omission (that's the whole point), so a gap here is a defect to fix now, not a review lens to defer. **Fix the class,
not the instance:** for every defect, state the invariant it violates in one sentence, enumerate every path in the
diff/touched modules that could violate it (grep, not memory), and fix all of them in one pass — sibling violations
left behind are what generate later review rounds.

## Anti-patterns the edit-time scanner flags

The PostToolUse hook scans every file you Edit/Write (on **both** Claude and Codex: the codex-adapter maps
`apply_patch` → per-file scan) against a small set of regex rules. The scan is **non-blocking** (it injects a warning as
context, it never denies the edit), so it's easy to ignore. Don't: a warning on code _you wrote this run_ is a must-fix,
not advice. Avoid these up front instead of discovering them reactively. Source of truth (ids + exact match logic):
`ANTI_PATTERN_RULES` in `marvel/tools/hooks/src/hooks/post-tool-use.ts` for the built-in rule below, and `editScans` in
`marvel/tools/hooks/src/repo/extensions.ts` for the ones this repository adds. Nothing built in looks for a swallowed
error, so no warning does not mean that a catch block reports its failure.

- **`weak-assertion-called-only`** (specs): `expect(x).toHaveBeenCalled()` with no argument/outcome assertion. Use
  `.toHaveBeenCalledWith(...)` so the test fails when the call is wrong.

This is the mechanical tail of omission class #1 (tests that actually fail): the scanner catches only what it can
pattern-match; the checklist catches the rest.
