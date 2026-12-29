# MARVEL Stop Policy

The MARVEL Stop hook decides whether to **let Claude end a turn quietly** (silent) or **surface a status line to the
user** (nudge). It does **not** block. Claude Code's `/goal` (shipped May 2026) owns completion gating now.

## Anthropic contract

Claude Code 2.1.x (`@anthropic-ai/claude-agent-sdk` ≥0.2.116) fires a `Stop` hook after each assistant response with
this stdin payload:

```json
{
  "session_id": "<uuid>",
  "transcript_path": "<absolute path to session JSONL>",
  "cwd": "<working directory>",
  "permission_mode": "<current mode>",
  "hook_event_name": "Stop",
  "stop_hook_active": false,
  "last_assistant_message": "<assistant text from this turn>"
}
```

The hook _could_ return `{"decision":"block","reason":"..."}` to force another turn. MARVEL no longer does. On the
retried turn, the SDK would set `stop_hook_active: true`; this is the **mandatory loop-prevention contract**: any hook
that blocks must allow the stop on retry to avoid trapping the user. We preserve this as a design constraint for any
future code that re-introduces a block.

## Cooperation with `/goal`

`/goal` is a session-scoped, prompt-based Stop hook ([docs](https://code.claude.com/docs/en/goal.md)). After each turn,
the user-configured small fast model (Haiku by default) evaluates the goal condition against the transcript and either
lets the turn end (`yes`) or continues the loop (`no`, with a short reason).

MARVEL's Stop hook fires on the same event. The split:

- **`/goal`** decides "is the turn finished" via its Haiku evaluator. Authoritative.
- **MARVEL** captures `goal_active` in `policy.jsonl` for telemetry and surfaces observability nudges (`pending-tasks`,
  `in-flight-subagent`, `pr-size`) so the user sees what's still in flight. No block, no override.

`detectActiveGoal` (`src/lib/active-goal.ts`) reads the transcript and looks for `type: "system"` entries with
`subtype: goal_set | goal_status | goal_met | goal_cleared` to determine whether `/goal` is driving the session. The
result is recorded in `policy.jsonl` as `goal_active: boolean | undefined`.

## Nudge conditions

A nudge writes a `systemMessage` shown to the user but lets the turn end normally. Three reasons survive:

- **`pending-tasks`**: `TaskCreate` / `TaskUpdate` / `TodoWrite` items the model authored but didn't mark `completed`
  or `cancelled`. Surfaces as a soft prompt: "you said you'd do X, did you?" Stale lists
  (`> MARVEL_PENDING_TASKS_TTL_MS`, default 1h) are dropped entirely so abandoned task bookkeeping doesn't keep ringing.
- **`in-flight-subagent`**: `subagent_start` without a matching `subagent_stop` inside
  `MARVEL_SUBAGENT_INFLIGHT_WINDOW_MS` (default 30 min). Usually telemetry loss; surfaces so the user knows a spawned
  agent never reported done.
- **`pr-size`**: the current branch has added at least `MARVEL_PR_SIZE_THRESHOLD` (default 1500) lines of authored
  source relative to its base, measured by `src/lib/branch-size.ts`. Points the agent at the scope checkpoint
  (`.claude/skills/marvel-autonomous-work/references/scope-checkpoint.md`) to re-check the diff against the originating
  ticket. Two details shape the reason string, which is `pr-size:<branch>:<bucket>`: it buckets by threshold multiple,
  so churn inside a bucket stays quiet while crossing into the next one re-fires, and it carries the branch, because
  the dedup cache is scoped to the run and a multi-ticket run cuts a new branch per ticket. Additions only:
  counting deletions would nudge toward splitting exactly the large cleanup PRs worth encouraging.
  Note this is deliberately not the same number as `pr-triage-ledger.sh --diff-size`, which is GitHub's additions +
  deletions over the whole PR. Set `MARVEL_PR_SIZE_THRESHOLD=0` to disable, before the project's first session starts:
  a running daemon evaluates the environment it was started with.

Dedup is per `(runId, reason)`, to suppress chronic noise: each reason surfaces at most once per run, and later
occurrences are only recorded.

## Removed conditions

Earlier versions had a block tier and more nudge categories. They were removed for the reasons below, which apply to any
proposal to add one back.

### `failed-verification` (block)

Tracked verification outcomes in `RunState.verificationResults` with a 30-min TTL. Three structural problems: (1) the
Bash tool's `outcome` reflects the whole shell pipeline, so diagnostic commands wrote phantom `passed: false` entries;
(2) the TTL never expired in active sessions; (3) every block auto-released on retry, so it was pure friction.

### `stopped-mid-intent`, `incomplete-build-slices`, `tdd-no-verification` (block)

The "model can correct this by continuing" tier sounded right but never delivered. A block must be released on the retry
(the loop-prevention contract above), so the model effectively got the reason as advisory feedback, which is what a nudge
already does, with less friction. While the condition still held, the next turn blocked and released again, and the
session alternated between the two without any progress on the condition.

### `pending-corrections`, `security-promotion-candidates`, `pending-success-patterns` (nudge)

These fired often and led to no user action. The reflection prompt belongs in `/marvel-reflect`, invoked deliberately at
the end of a session, not surfaced on every stop.

## Calibration

Run the walker against your own `marvel/runs/`:

```bash
node marvel/tools/hooks/tools/calibrate-stop-policy.mjs
```

Output is markdown showing per-reason fire counts, tier shares, and the `/goal coverage` table (active / inactive /
unknown buckets). `unknown` is the pre-feature bucket: rows written before the `goal_active` column shipped. Once it
drops to ~0, the corpus has rolled over to the new schema.

The per-reason rows are keyed by a label, not by the reason string in `policy.jsonl`: a reason that embeds
per-occurrence identity for dedup's sake is collapsed first, so `pr-size:<branch>:<bucket>` reports as
`pr-size:<bucket>`. `reasonLabel` in the walker is the authority on which reasons that applies to and why.

The killer signal for "this nudge adds nothing": high fire-count, zero downstream user action. That was the shape of the
deleted nudge categories.

## What this policy does NOT enforce

- **Mid-turn claims.** Stop fires only at end-of-turn. If the model emits a completion claim mid-turn and never reaches
  Stop, MARVEL doesn't see it. `/goal`'s evaluator does: it reads the whole transcript each turn.
- **Verification quality.** Pending-tasks staleness counts elapsed wall-clock, not test quality. A
  test run whose filter matches no test would count as activity. Detecting empty-test-suite runs is out of
  scope.
- **Adversarial agents.** Stop is honor-based now. A model determined to stop mid-task can do so. `/goal` is the only
  mechanism that forces continuation; MARVEL is observability.
- **Non-Claude-Code clients.** Stop hooks only fire inside Claude Code. SDK-direct usage and API proxies are unguarded.

## Files

- `src/lib/stop-policy.ts`: pure evaluator (`evaluateStopConditions`)
- `src/lib/stop-output.ts`: wire-shape helpers (`nudgeStop`, `quietStop`)
- `src/lib/active-goal.ts`: `/goal` state detection from session transcript
- `src/hooks/stop.ts`: Stop hook entry; reads run state, computes inputs, dispatches the evaluator, writes
  `policy.jsonl` telemetry
- `src/lib/pending-tasks.ts`: reconstructs TaskCreate/TodoWrite state from the SDK transcript
- `src/lib/branch-size.ts`: measures added authored-source lines against the branch's base; all git IO for the
  `pr-size` nudge lives here so the evaluator stays pure
- `src/lib/source-paths.ts`: the shared answer to "is this path authored source", used by branch-size measurement,
  the format/lint gate, and comment hygiene
- `tools/calibrate-stop-policy.mjs`: corpus walker that emits per-reason fire-rate stats and `/goal coverage`
