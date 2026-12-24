# PR Triage: Continuous Watch Loop

Continuous mode for `/marvel-pr-triage watch` (or `/marvel-pr-triage watch <PR>`). Use this after a PR is created to keep triaging
findings and fixing CI: without re-invoking the skill by hand each round. The loop's objective: the PR is green and
every finding is **dispositioned** with one of the five dispositions in the menu in `workflow.md` step 3 (a valid
finding is input to a proportional fix, not a build order) — with its thread replied-to and resolved
whichever one it is, so zero unresolved threads remains the transport-level `STATE: CLEAN` condition — **or** the
autonomous remediation cap is reached and the loop escalates to a human (`STATE: ESCALATE`, see step 5).

One-shot triage (`/marvel-pr-triage` with no `watch` arg) still follows `workflow.md`. This file layers a loop on top of it and
adds the MARVEL feedback step.

## The loop, end to end

Each iteration:

1. **Triage the current state.** Run the full `workflow.md` flow against whatever is unresolved right now: validate
   every automated finding with code evidence, fix verified in-scope bugs, and — if any CI check is failing —
   diagnose the failure from its logs and fix the root cause. Reply to and resolve threads as `workflow.md` describes.

   When a finding's mechanism turns on an **implicit runtime default** (shell flags, which contexts a scope can see,
   framework defaults), read the default off the declaration that sets it before accepting the finding. Absence of the
   thing in the script body is not evidence it is off, and a confident-sounding bot chain built on the wrong default
   costs a round to refute.

   `workflow.md`'s Impact Analysis applies in full, and its **name the triggering input** gate matters most here: an
   unobserved finding is ticketed, not fixed, once a PR is past its opening scope. A stream of individually-correct
   fixes for inputs nobody has observed is *the* way this loop runs away: every round is defensible on its own and
   the diff triples.

2. **Capture why MARVEL missed it: capture only, don't edit MARVEL mid-remediation.**
   For every finding that turned out to be a *real bug we introduced* (not a false positive, not pre-existing), ask:
   why didn't our MARVEL packs/skills/hooks catch this while we were writing the code? Record a lesson candidate (the
   finding's link, a one-line root cause, and where the fix would go) in the run's final summary. **Attribute the miss to checks and reviews actually used**: record which check or review could have caught it, naming `review-docs` when the missed lens was doc consistency. Distinguish original code from a later fix, and record a missing review as a process choice rather than inventing a review that ran. Use confirmed defects and rework to assess whether an additional check would help. The routing table
   below is kept as a reference for that "where":

   | Root cause of the miss | Where the fix would go |
   |------------------------|--------------------|
   | A rule existed but wasn't stated as a lesson | New lesson in the relevant `marvel/packs/*` (via `/marvel-from-review` or `/marvel-teach`) |
   | A skill's workflow had a gap | Edit the skill's `references/workflow.md` |
   | Missing/weak guardrail at edit time | Adjust a MARVEL hook or `marvel/tools/*` |
   | Stale or wrong architecture doc | Update the doc |

   Do **not** modify MARVEL packs, skills, hooks, or documentation in this remediation PR unless those files are the
   PR's original purpose: extract the captured candidates after merge, in the reflect stage (`marvel-reflect`) or via
   `/marvel-from-review <PR>`, in a separate PR. Editing MARVEL mid-remediation turns every fix diff into new review surface for the next round. If a real bug had no
   plausible MARVEL-level prevention (genuine one-off), say so explicitly rather than inventing a lesson.

3. **Self-check the fix, then verify, commit, push.** Read your own `git diff` as a review surface before the verify
   command runs. On a watch loop the PR review bot is often the only reviewer of your fix, so every defect you push
   costs a whole round, and the fix diff is the code least likely to have been reviewed by anyone. Five checks, cheapest first:

   - **Does the fix close the failure mode the finding described**: not an adjacent one? Walk the finding's own "Code
     Flow" against the new code. A fix for a neighbouring mode leaves the thread legitimately re-openable.
   - **Verify every claim the fix's comments make.** A rationale comment ("gated on X, so Y can't happen") is a claim
     the next reviewer *will* check against the code, and one that over-claims is itself a finding. Scope it to what the
     code does; when a case is deliberately not covered, name that case and say why excluding it is correct.
   - **List what the fix newly assumes** (a context being available at that scope, a step's `outcome`, a path being
     writable, a shell flag being set) and confirm each from the declaration that establishes it, not from memory.
   - **Growth tripwire: does this fix round add a new module, endpoint, config knob, or state machine the PR's opening
     description doesn't cover?** Stop and propose a split instead of pushing. The ledger backs this up mechanically:
     it tracks the PR's diff size across cycles and can escalate on runaway growth even if you miss it here (see the
     `STATE: ESCALATE` bullet below). MARVEL's Stop hook is a third, independent signal: a `pr-size` nudge fires each
     time the branch crosses another multiple of the configured pr-size threshold (default 1500 added lines of
     authored source). Whichever signal fires, work the split with the scope checkpoint (`.claude/skills/marvel-autonomous-work/references/scope-checkpoint.md`): bucket the diff into
     ticket scope, load-bearing incidentals, and surplus, and give each split-off group its own ticket.

   - **Step 6 of `workflow.md`'s Impact Analysis — corpus impact — is due before every push, not just the first.**
     Step 8b already mandates the diff sweep each round; what it cannot tell you is whether round N's fix changes any
     real row. A fix round that leaves the corpus untouched answers an input nobody has observed, and each round is
     written under more pressure than the last. Replay and report rows changed.

   Then run the verify command from `workflow.md` step 8, commit the round's bug-fix changes together
   (MARVEL/doc edits are captured in the summary per step 2, not committed in this remediation PR) and push once. One
   push per round, never one per finding: each push triggers a fresh CI run and re-runs the bot reviewers.

4. **Wait for everything to settle.** Launch the blocking watch with the Bash tool's **`run_in_background: true`** so the
   turn ends and you are re-woken when checks finish (CI can run past the foreground timeout):

   ```bash
   marvel/tools/scripts/pr-triage-watch.sh --after-push
   ```

   **Invoke it exactly as written — and if it fails, re-run it rather than replacing it.** This script is the only
   caller of `pr-triage-ledger.sh observe`, which is the only state-advancing ledger command. A hand-rolled polling
   loop (`gh pr checks` in a `while`/`sleep`) reports CI accurately and still disarms *every* brake at once: the
   cycle counter freezes, and `diff_growth` / `non_convergence` never receive the `--diff-size` / `--thread-ids` they
   need, so they degrade to "unknown" and can never fire. The loop then runs uncapped while appearing to work.

   One invocation mistake looks identical to a broken tool:

   - **Piping to `tail`/`head`.** They buffer the whole stream, so a watch killed before it exits writes **0 bytes**.
     Empty output means *your pipe swallowed it*, not that the script failed. Never pipe this script.

   The script takes no PR number. Run it from the worktree that has the PR's branch checked out.

   If the task is killed anyway, the correct recovery is to run it again unpiped, or (if you must inspect state
   directly), to run `pr-triage-ledger.sh observe <pr> <head_sha> <unresolved_count> --thread-ids <csv> --diff-size
   <n>` yourself before any further fix round, so the brake still sees the cycle. Never push a fix round that the
   ledger has not observed. Use the same `--diff-size` source the watch script does:
   `gh pr view <pr> --json additions,deletions --jq '.additions + .deletions'`, a bare integer. It **must** be an
   integer: `pr-triage-ledger.sh` folds any non-numeric value to the `null` unknown sentinel and exits 0, so a prose
   source like `git diff --shortstat` silently disarms `diff_growth` — the exact failure this paragraph exists to
   prevent.

   It grace-waits for new checks to register against the just-pushed commit, blocks until **all** checks settle
   (including the PR review bot's check, if the repository has one — its settling means its inline comments have posted),
   then prints the failed/pending checks, the unresolved-thread dump, and a final machine-readable `STATE:` line — one
   of three terminal states: `STATE: CLEAN`, `STATE: DIRTY (...)`, or `STATE: ESCALATE (...)`. `DIRTY` is a **prefix**,
   not a fixed literal — it carries a parenthetical suffix, e.g. `STATE: DIRTY (cycle N of CAP)` or `STATE: DIRTY (no
   checks registered yet — re-run the watch)`.

5. **Decide.** Read the `Review:` line first. It gives the blocking and advisory counts of the latest review, and the
   `### Latest Review` section lists both kinds, also after the summary got a reply. `outdated` or `missing` means
   no review covers the current head: say so in the report instead of calling the review clean. Then branch on the watch
   script's `STATE:` line:

   - **`STATE: CLEAN`**: post the final summary comment (`workflow.md` step 13) and stop.
   - **`STATE: DIRTY`**: go back to step 1 against the newly-reported findings/failures.
   - **`STATE: ESCALATE (...)`**: stop autonomous work immediately: no further fix pushes. The parenthetical names
     which trigger fired: `autonomous remediation cap reached: cycle N of CAP` (the hard cycle-count backstop),
     `non-convergence: this cycle opened as many or more findings than it closed`, or `remediation diff growth: the
     PR has grown well past its opening size` (both of the latter two can fire **before** the cap is reached — see
     below). A corrupt or unreadable ledger fails closed to this same cap escalation. Report to the user a compact
     summary of the remaining findings, plus the human disposition menu
     `simplify | revert | split | defer | continue`: for `split`, follow the scope checkpoint
     (`.claude/skills/marvel-autonomous-work/references/scope-checkpoint.md`). If the human chooses `continue`, run
     `marvel/tools/scripts/pr-triage-ledger.sh grant <PR_NUM>` (+2 cycles) and resume from step 1. Any other choice is
     executed under the human's direction, not the loop's.

     Special case: if the ledger reports `initialized_mid_flight: true` for a PR the human just asked you to triage,
     that triage request is itself the human decision — record it with `grant` and continue; tell the user you did so.

## What drives the loop

The loop is **self-driving**: no `/goal` is required and the skill does not set one (there is no tool or API for the
model to set `/goal`; it is a user-typed command only). The drive mechanism is step 4: launching
`pr-triage-watch.sh --after-push` with the Bash tool's `run_in_background: true` ends the turn, and the harness re-wakes
you when the watch exits (checks settled). On that wake you read the watch output, branch on `STATE:` (step 5), and the
next fix round begins the next iteration: repeat until `STATE: CLEAN` or `STATE: ESCALATE`. The "Stop / escalate
conditions" below are the exit criteria you enforce yourself each wake.

### Optional: a user-set `/goal` as a hard turn cap

`/goal` is **not** how this loop iterates: it's an optional safety wrapper the *user* can type before invoking
`/marvel-pr-triage watch` to bound runaway rounds (e.g. flaky-CI death spiral). If the user wants one, this condition fits:

```text
/goal pr-triage watch loop on PR #<PR_NUM> complete: latest `marvel/tools/scripts/pr-triage-watch.sh` output in the transcript shows EITHER `STATE: CLEAN` (CI green, 0 failed/pending checks, 0 unresolved review threads) OR `STATE: ESCALATE` AND the human disposition menu (`simplify | revert | split | defer | continue`) has been reported to the user. Or stop after 12 turns.
```

Notes if the user composes one (see `/marvel-goal` for the full anatomy):

- Two terminal states, not one. `STATE: CLEAN` is success. `STATE: ESCALATE` is a **stop, not success**: it's met only
  once the disposition menu has been reported to the user, and the agent must not push another fix round after
  reporting it without a human `continue` (plus a `grant`).
- Both `STATE:` lines are already in the transcript each round, so the Haiku evaluator can see them (it can't run
  commands or read files).
- Cap turns (12 is a reasonable default); a flaky-CI death-spiral should surface to the user, not loop forever.

## Stop / escalate conditions

Break the loop and surface to the user instead of looping when:

- **`STATE: ESCALATE`**: the autonomous remediation cap (2 cycles + 2 per human grant, tracked by
  `marvel/tools/scripts/pr-triage-ledger.sh`) is reached with findings still open. This is the primary escalation path
  (step 5): stop and present the human disposition menu; don't push another fix round without a `grant`. Escalation
  now also fires **before** the cap on either of two convergence signals the ledger tracks per cycle: a fix cycle
  opened as many or more findings as it closed (non-convergence), or the PR's diff has grown well past its opening
  size (runaway diff growth). The human disposition menu and `grant` flow are identical regardless of which trigger
  fired.
- A CI failure is **unrelated** to this PR (flaky test, infra outage): note it and stop retrying; don't burn CI runs.
- A finding is technically valid but is an **accepted-risk** call: `workflow.md` step 7 requires user input.
- The same check keeps failing across **two** iterations for the same reason: you're stuck; stop and report.
- A fix round would add a new module, endpoint, config knob, or state machine the PR's opening description doesn't
  cover: the growth tripwire (step 3). Propose a split instead of pushing.
- The turn cap is hit: report remaining findings/failures.
