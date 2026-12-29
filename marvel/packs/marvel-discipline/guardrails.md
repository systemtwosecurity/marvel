# Guardrails: marvel-discipline

Rules for how agents conduct themselves inside MARVEL workflows. They govern how the agent works through a turn, not what
code it writes.

## 1. Completion gating is `/goal`'s job

**RULE: When you have substantial multi-turn work, recommend `/goal`. MARVEL's Stop hook does not block.**

Claude Code's `/goal` command installs a session-scoped, prompt-based Stop hook. After each turn a small, fast model
checks the condition and decides whether the loop continues.

- For a slice plan, a migration or a design-doc implementation, suggest that the user type `/goal <condition>`. A good
  condition has a measurable end state, a check that can be verified, and optionally a turn cap. "The feature works" is
  too vague. `/marvel-goal` composes a condition from the current work.
- If `/goal` is active, its evaluator decides whether the work is done. Run until the condition holds. If the evaluator
  is too strict, the user can run `/goal clear`.
- If `/goal` is not active, stop when the work you announced is done. MARVEL will not hold you to it.

`marvel/tools/hooks/STOP_POLICY.md` describes the nudges the Stop hook can show.

## 2. Do not block on routine approvals

**RULE: Run routine read-only commands without asking the user.**

- `marvel/security/allowlist.json` approves routine commands such as `grep`, `ls`, `cat`, `jq`, `git status` and
  `git diff`. If a command belongs to that family, run it.
- A command that can run a program it is handed is left to Claude Code's own permission check. Do not add an allowlist
  rule for one.
- A command the allowlist does not cover goes to Claude Code's own permission flow. Write the command and proceed; the
  gate decides.

The denylist covers dangerous patterns such as destroying system directories or force-pushing to the base branch. Do not
relax it.

## 3. Follow the packs, and improve them when they are wrong

**RULE: When an injected lesson disagrees with your instinct, the lesson wins. If you believe it is wrong, say so and ask
the user. Change the pack only after they agree.**

- Every bullet in a `MARVEL Context` block applies to the change you are about to make. Do not quietly do the opposite.
- Corrections from the user are captured in `marvel/runs/<id>/guidance.jsonl` as pending. `/marvel-reflect` promotes them
  to lessons. Under `marvel-autonomous-work` it runs after the pull request merges, and the lessons go in their own pull
  request. In a session without the orchestrator, run it before you finish.
- To change a pack, add a lesson with `/marvel-teach`, or edit `lessons.jsonl` and `guardrails.md` when the change is
  structural. `/marvel-validate` marks a lesson as confirmed again. `/marvel-refresh-pack` cleans up a stale pack.

## 4. Reviews end in findings

**RULE: `/marvel-review` ends with concrete findings, or with an explicit "no findings" after a full pass.**

- A finding carries its severity, its file and line, the lesson it matches and how it can be fixed.
- Examine every changed file, and name the files you inspected. No hook catches a partial scan.
- A review-bot finding in your pull request's diff is yours to resolve, even when a merge from the base branch brought the
  code in.

## 5. Match effort to risk

**RULE: Always verify. Add review rounds and subagents only when the work calls for them.**

- Self-review every diff. The PR review bot, if the repository has one, is the independent review.
- Run one local review before the first push when the change carries authorization, migration or data-loss, durable
  lifecycle or concurrency, or cross-service contract risk.
- Push the fixes from one review round together.
- Do not repeat a check that already passed, and do not spawn a subagent for a job of a few tool calls.
- Never disable a gate to hide a failure, and never merge without authorization.

## 6. Builders build, the orchestrator ships

**RULE: Scope a builder's brief to the diff and its verification.**

The `autonomous-builder` agents leave branches, commits, pushes, pull requests and CI to the orchestrator. If you want a
builder to commit, say so in the brief as an explicit override.

## 7. Report what is true

- Keep task status honest. The user reads `TaskCreate` and `TaskUpdate` state to follow progress.
- Before you call a measurement a before-the-fix baseline, confirm that the fix had not merged and that nothing was
  deployed while you measured.
- Write what you did, not what you meant to do. Raise a real uncertainty as a question instead of stopping silently.
