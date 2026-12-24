# Multi-track program orchestration

`marvel-autonomous-work` is the sole program orchestrator. For multi-ticket input, read the tracker's dependency graph and
schedule ready work items topologically; never rely on spec frontmatter, fixed slice numbers, or a fixed agent team.

Scheduling tracks does not require delegating them. The lead can implement ready items directly. Follow the main
skill's risk-based review policy for each item; program bookkeeping does not add critics or review fleets.

## Durable run state

Persist ignored state at `marvel/runs/<run>/autonomous-work.json`. Write it after every lifecycle transition and load it
before doing new work. Use this minimum schema; add evidence fields, never remove ownership fields:

```json
{
  "version": 1,
  "runId": "<run>",
  "leadWorktree": "<absolute path>",
  "updatedAt": "<ISO timestamp>",
  "tracks": [{ "id": "track-1", "worktreePath": null, "currentBranch": null, "status": "queued" }],
  "items": [
    {
      "id": "ABC-123",
      "dependencies": [],
      "trackId": "track-1",
      "branch": "feat/abc-123-example",
      "baseBranch": "origin/main",
      "baseSha": null,
      "worktreePath": null,
      "designRisk": null,
      "designStatus": "pending",
      "designRecordPath": null,
      "briefPath": null,
      "ownedFiles": [],
      "builderOwner": null,
      "status": "queued",
      "acceptance": [],
      "verification": [],
      "pr": null
    }
  ]
}
```

Valid item progression is
`queued → ready → design_pending → designed → building → verified → pr_open → complete`.
`no_change` is a terminal manifest outcome that preserves an evidence report without changing the ticket to
Done; `blocked` is allowed only by the skill's stop policy. `designStatus` is one of `pending`, `not_required`,
`proceed`, `redesign`, `research`, or `no_change`. Only `not_required` or `proceed` permits `designed`. Persist
`designRisk`, `designStatus`, and `designRecordPath` immediately whenever an outcome is recorded, before acting on it;
append every later verdict to that same design record.

For direct implementation, `builderOwner` names the lead and `briefPath` may point to its short working plan; a
delegated item's brief is at `briefPath` before `building`. `verified` means the checks, the final self-review, the
acceptance table below, and any pre-push review its risk class requires are done. The PR review runs while the item is
`pr_open` and must finish before `complete`.

Use this decision table; do not add a parallel retry state machine:

| `designStatus` | Next action | Meaning |
| --- | --- | --- |
| `not_required` | Permit | Move to `designed` |
| `proceed` | Permit | Move to `designed` |
| `redesign` | Block | Return to design analysis |
| `research` | Block | Resolve the named unknown |
| `no_change` | End | Preserve the evidence report |
| `pending` | Block | Complete or rerun the design gate |

The shared design policy stops on the second consecutive REDESIGN or RESEARCH for the same unresolved fact or
invariant. Append that verdict, persist item status `blocked` before stopping, and hand the decision to the advisor or
user under the existing STOP policy.

On resume, revalidate the recorded design evidence and freshness checks before trusting `designed` or any later status.
If they are absent, stale, or blocking, reset the item to `design_pending`; never infer completion from the status string
alone. A findings-addendum or other redispatch may reuse a still-valid `not_required`/`proceed` outcome, but a circuit
breaker invalidates it by persisting `designStatus: pending` and item status `design_pending` while preserving
`designRecordPath` and the append-only verdict history before design analysis restarts. `NO_CHANGE` maps to
`designStatus: no_change` plus item status `no_change`. Dependents remain unscheduled unless the advisor confirms the
evidence already satisfies the dependency's acceptance criteria.

## Scheduling and isolation

1. Read every ticket, comment, and blocking relation. Reject a cyclic graph as a contract decision; do not
   guess an order.
2. Schedule an item only when every dependency has a recorded stable branch/base SHA. Shared API/schema work is its own
   contract-first item; dependent briefs pin that contract path and SHA.
3. Allocate at most two ready, file-disjoint editing tracks. A dependent chain stays in one track and reuses its
   worktree. Independent chains use different worktrees.
4. Before creating any item branch, resolve `git rev-parse <baseBranch>` and persist that commit as `baseSha`. Create a
   track worktree only when its first item is ready to edit: `git worktree add -b <branch> <path> <base>`. Look-ahead research does not
   create a worktree. The next item in a dependent chain commits to the same branch and ships in the track's one PR. Only when that PR would outgrow about 1,500 authored lines does the next item become a stacked child: require a clean worktree, persist the parent branch as `baseBranch`,
   resolve and persist that parent branch tip as `baseSha`, then create the child branch from that recorded parent in
   the same track.
5. Before parallel editing, compare normalized owned paths. Any overlap—or ownership of a barrel, package file,
   lockfile, generated file, shared fixture, or unsettled contract—serializes the items.

Before every editing delegation, the orchestrator records the builder owner and verifies `pwd -P`,
`git branch --show-current`, and `git status --short`. The delegation repeats the expected absolute path, branch, base,
brief path, and exact owned files. The builder must report the observed path and branch before claiming work.

Allow at most two active editing tracks. While a track builds, a ready item may get read-only research or design, but
never edits, branches, commits, or reserves file ownership. A delegated builder receives only its owned files and
approved brief; use an available registered profile appropriate to the task.

## Lifecycle and health

The orchestrator owns verification, acceptance alignment, commits, pushes, PRs, ticket updates, and CI triage. Builders
own only brief-listed edits and focused checks. Before the first build and before each commit, run
`marvel/tools/hooks/scripts/marvel query health`; a non-zero exit is a concrete preflight failure to repair or
record, never an inference from missing logs. Accept or repeat a builder's reported check by the main skill's rule,
"Re-running a builder's command". Never assume lessons loaded.

Before commit, produce and persist this table; every row must be `PASS`:

| Acceptance criterion | Evidence (file:line or test) | Verdict                     |
| -------------------- | ---------------------------- | --------------------------- |
| `<ticket criterion>` | `<observable proof>`         | `PASS` / `FAIL` / `PARTIAL` |

Open every PR against `main`, including stacked children, and store its URL or number: CI often runs only on PRs that
target a long-lived branch, so a child opened against its parent's branch can go unchecked.
Track the branch and commit the child builds on in `baseBranch` and `baseSha`. Name the parent with `Stacked on #N`
on the first line of the child's PR description. After all PRs are open, triage dependency chains
base-to-tip; when a parent changes, use `/marvel-safe-rebase` before verifying its children. Never instruct a plain rebase.
Before each delegation and PR, compare `git rev-parse <baseBranch>` with `baseSha`; if the base advanced, `marvel-safe-rebase`,
rerun the affected checks, and persist the new `baseSha` before continuing.

On resume, verify the lead path, every existing worktree path, branch, clean/dirty state, base SHA, brief, PR state, and
recorded checks. Recreate only a missing worktree for an existing branch; never repeat a completed mutation merely
because the prior agent session disappeared.
