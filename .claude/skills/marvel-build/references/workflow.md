# Enter MARVEL Building Mode

This is the converted Claude command workflow.

Execute the approved implementation plan in MARVEL building mode.

## Usage

```
/marvel-build
```

Run the light `marvel-plan` for the ticket before building when its Agent notes hold no plan. Follow the ticket's Agent
notes and, when one exists, the parent project's design record; use the full plan only for a stale record or
large ticket.

## Driving completion with `/goal`

For non-trivial builds (more than ~2 slices, anything with verification gates), compose a `/goal` condition before
starting and recommend that the user type it: `/goal` is a user-typed command the agent cannot invoke. Continue against verified acceptance criteria and the ticket's checks.

A well-formed build `/goal` condition has:

1. **One measurable end state**: the acceptance criteria are verified by the plan's checks.
2. **A verifiable check**: the verify command, `marvel/tools/hooks/scripts/marvel verify </dev/null`,
   exits 0. Add any check the ticket's Agent notes record that it does not run.
3. **A turn or time cap**, `or stop after N turns`.

Example:

```text
/goal All acceptance criteria verified AND marvel/tools/hooks/scripts/marvel verify </dev/null exits 0, or stop after 25 turns
```

If `/marvel-goal` is available, use it to compose the condition from the approved plan and current run state. If a
`/goal` is already active, continue against it rather than replacing.

---

Use `/marvel-build` after the plan in the ticket's Agent notes is approved.

---

## Required Skills

### Behavioral Verification

For behavior changes, load `@marvel-tdd` to choose meaningful verification. Use test-first where it adds useful feedback;
refactors can start with passing characterization tests, and simple presentation edits can use direct verification.
Follow the skill's scope decision instead of requiring a new failing test for every edit.

### Conditional Skills

Load the domain skill for each area the build touches, if the repository has one.

**Example skill loading at start of build:**

```
I'm implementing an API endpoint in services/api with authorization.
Loading required skills:
- @marvel-tdd (behavioral verification)
- the repository's API skill (API endpoint work)
- the repository's authorization skill (access checks)
```

---

## The build stage

### Your Responsibilities

**Architecture decisions:** Before changing code, read the decision records (ADRs) for the areas you touch.
Stop and raise a contradiction with an accepted ADR before proceeding.

When a build decision passes the three tests in `.claude/skills/marvel-domain-modeling/ADR-FORMAT.md`, use
the standalone decision path in the [MARVEL ADR workflow](../../marvel-adr/references/workflow.md) to record the decision
in the same PR as one short-form ADR with status `accepted`; it needs no separate review pass. Revise or supersede an
existing ADR when it covers the decision.
Use the repository's ADR template, if it has one.

When you find a missing decision or document, or a mismatch between the code, the docs and what the team wants, record
the gap in the PR body and name who should be told.

If you added or changed an ADR, update the ADR index, if the repository keeps one, and run the repository's document
checks before opening the PR.

Put a proposal or plan where the repository's conventions keep them, and ask before adding one as a new file in the
repository.

1. **Execute the Plan**
   - Follow the approved implementation plan step by step
   - Create new files as specified
   - Modify existing files as planned
   - Delete files if required

2. **Build It Yourself**
   - Run the plan in this session. A diff that spans several files or services is not a reason to delegate
   - Handing a slice to a builder is the orchestrator's decision: see "Delegate only when useful" in
     `marvel-autonomous-work`

3. **Enforce Guardrails**
   - Validate each action against active guardrails before executing
   - Lessons are injected for the file you are about to edit, so a convention you settle while reading code
     usually arrives with none. Search `marvel_search_lessons` before adding a dependency, naming a pattern, or resolving a
     branch the plan left open, and again to recover a lesson shown earlier that has scrolled out of context.
     Treat a hit as binding; say so explicitly if you deviate.
   - Never directly edit generated files (node_modules, dist, coverage)
   - Never use Edit/Write tools on lock files - use the package manager's commands instead
   - Note: Lock files modified by package managers SHOULD be committed (see marvel-commit)
   - Respect module boundaries
   - Check sensitive paths for escalated verification

4. **Handle Errors Gracefully**
   - If an action fails, analyze the error
   - Propose a fix or alternative approach
   - Don't proceed blindly through errors

### Key Learnings to Apply

1. **Read interface definitions before implementing** - Use Grep to find actual interface, don't assume structure
2. **Use `await` in try-catch blocks** - `return await asyncFn()` not `return asyncFn()` for proper error catching
3. **Type-safe test mocks** - When adding tests, use typed doubles and fixtures rather than casts
4. **Bug fixes require a root-cause test** - When fixing a bug (especially from code review), add one test at the public seam that would have caught the root cause (see "Handling Code Review Feedback" below)
5. **Never use `any` type** - Use `unknown`, `Record<string, unknown>`, `Pick<T, K>`, or define narrow interface types
   instead of `as any` casts. When passing objects between layers with different types (e.g., `StoredOrder` vs
   `OrderDetails`), define a shared `Pick` type that both satisfy rather than casting to `any`

### Handling Code Review Feedback

When `/marvel-build` is invoked with code review bot feedback:

1. **Validate, then pick one disposition from the closed menu** - Not all findings are valid; false positives happen.
   Every verified finding gets exactly one of the five dispositions (fixed, said wrong, intentional, did not matter,
   ticketed). The disposition menu in step 3 of `marvel-pr-triage`'s `references/workflow.md` defines them and the
   proportionality rule that goes with them.
2. **For valid bugs, add one test at the public seam that would have caught the root cause** - One test per root
   cause, not per finding, written at the module's public interface, not the internal seam the patch happened to
   touch. A per-patch test at the patch's own seam pins the accreted implementation instead of the intended behavior.
   - The test should fail with the old code and pass with the fix
   - This prevents regression and validates the fix
   - If the failure can't be asserted from the public interface, that's a design signal (the interface is the test surface) — fix the interface, don't add a seam just to test internals
3. **Check cross-language consistency** - If fixing a bug in one language (e.g., Python), verify the equivalent code in
   other languages (e.g., TypeScript) has the same behavior or the same bug
4. **Improve documentation if misleading** - If a code review bot was misled by comments or structure, clarify them
5. **Growth tripwire** - If a fix round adds a new module, endpoint, config knob, or state machine the PR's opening
   description doesn't cover, stop and propose a split instead of pushing

### Important Constraints

- **Follow the approved plan** - Minimize deviations
- **Respect guardrails** - Never bypass them
- **Test incrementally** - Verify changes work as you go
- **Ask before major deviations** - If plan needs significant changes

### Test Writing Guidelines

When adding or modifying tests:

1. **Mock only true external dependencies** - Do not mock our own code.
2. **Never scatter `as unknown as`** - Use a typed fixture or mock helper instead
3. **Keep function signatures honest** - Don't redefine return types

### Reference Files

- `marvel/tools/hooks/README.md` - Hook and guardrail details
- `marvel_search_lessons` - the recorded lessons, across every pack. Use this rather than reading `lessons.jsonl` by
  hand: it applies the same file gate and expiry rules the injector does, so it returns what you would have been
  shown; hand-reading reproduces that logic approximately and drifts from it silently.
- Pack guardrails in `marvel/packs/*/guardrails.md`

### After building

The build moves no spec file. When the ticket's spec is a file in the repository, update status, checkboxes and links
in place to match verified work.

When a design record exists, append `Landed: <ticket>, <PR>, <deviations>` to the ticket's section of it, and keep
that section in the ticket's Agent notes for a builder without access to the tracker. With no design record, append the `Landed:`
line to the ticket's Agent notes.

This build skill stops at the handoff to the verify stage. The stage order is in `tools/agent-skills/stages.json`.

Done when the plan's changes are in the working tree and every acceptance criterion has a check the verify stage can
run.

Next: `marvel-verify`.
