# `/goal` Anti-patterns

The Haiku evaluator reads only the transcript. Every condition below fails because it asks the evaluator to judge
something it cannot observe.

The paths, ticket ids and `pnpm` commands below are made up: use the repository's own test, lint and build commands. Run
the plan's selected checks sequentially, with one project and one check per command. Replace `<project>` with that
project. Record the checks and exit codes in the plan's acceptance record, and surface that evidence for the evaluator.

## "The feature works"

The evaluator has no way to test the feature. It only sees what Claude wrote and what tools returned. Rewrite as a
measurable check the model can run:

- ❌ `the feature works`
- ✅
  `pnpm --filter site test my-feature exits 0 AND a manual test of /api/my-feature returns 200 (paste the curl output)`

## "Tests pass"

Which tests? Across the whole repo? Just the affected ones? Use a specific test command or path:

- ❌ `tests pass`
- ✅ `pnpm --filter <project> test exits 0 (link the final summary in the plan's acceptance record)`

## "We have good coverage"

Coverage of what? Against what spec? Coverage percentages are noise unless they're tied to specific files.

- ❌ `we have good coverage of the SSE module`
- ✅
  `apps/site/src/sse/sse-manager.ts has tests for: connect, disconnect, message-received, reconnect-on-close. Each test is in apps/site/src/sse/__tests__/sse-manager.spec.ts and pnpm --filter site test sse-manager exits 0`

## "Continue until done"

The evaluator has no model of "done" without a stated check. Define it:

- ❌ `continue until the migration is done`
- ✅
  `every import of legacy/http-client.ts in services/ replaced with shared/http-client.ts AND pnpm --filter <project> typecheck exits 0 AND no remaining grep hit for "from '@acme/legacy-http'" in src/`

## "Fix the bug"

A passing test is the evaluator's only handle on a fix:

- ❌ `fix the React render race condition`
- ✅
  `the regression test in apps/site/src/components/__tests__/list-race.spec.ts is added, fails on the bad branch, and passes on this branch AND pnpm --filter site test list-race exits 0`

## Conditions that require external systems

The evaluator can't call the tracker, an error monitor, GitHub, or any HTTP endpoint. Anything you want it to judge must be
surfaced in the transcript by Claude:

- ❌ `ticket ABC-123 is marked done`
- ✅
  `ticket ABC-123 acceptance criteria 1–3 each have a passing test in the named files (list them in the condition) AND pnpm --filter <project> test exits 0`

## No turn cap

Unbounded loops are how you wake up to a 200-turn session that ran overnight. Always include a cap:

- ❌ `complete the slice plan`
- ✅
  `every slice has passing checks linked in the plan's acceptance record AND pnpm --filter <project> test exits 0, or stop after 25 turns`

## Conditions the model can't influence

Goal conditions must be things the model can move toward. "GitHub PR has 2 approvals" is not something the model can do:
it can't make humans review. Goals that depend on out-of-band action become traps.

- ❌ `PR has 2 approvals and is merged`
- ✅
  `PR description is up-to-date with the final scope, every commit message follows the repository's commit convention, and pnpm --filter <project> lint exits 0 AND pnpm --filter <project> test exits 0 AND pnpm --filter <project> build exits 0`
