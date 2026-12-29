---
name: marvel-autonomous-work
description:
  Take a ticket to an open, CI-green PR by calling the stage skills in one order (plan, build, verify, review on risk,
  commit, triage, reflect after merge). Use for autonomous ticket delivery, freeform engineering work, dependent or
  independent ticket programs, and builder swarms (one orchestrator, parallel builders in their own worktrees, one
  integration branch).
---

# Autonomous Work

Own the requested work through an open, reviewed, CI-green PR by calling the stage skills in order. Never merge unless
the user asks. Respect the user's scope, dependency order, worktree choice, and authorization; this skill does not
grant additional permissions.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Arguments

- The work: one or more tickets, or a freeform task with the user's acceptance criteria.
- `autonomy=pr` (the default): run every stage through to a green PR without routine checkpoints.
- `autonomy=plan`: stop after the plan stage, show the plan, and wait for the user to approve it. After approval,
  continue as `autonomy=pr`. This is the only routine checkpoint.

Neither value authorizes a merge.

## Closing line

End every message that ends the run with the closing line of the last stage that ran, with nothing after it:
`Step <n> of 7 done: <stage skill>. Next: <stage skill, or the approval you are waiting on>.` That includes the final
message at Finish, the stop for plan approval under `autonomy=plan`, and any stop under Stop and reassess. Write
`not done` for `done` if that stage did not meet its exit condition. If no stage ran, end with
`Next: <what you are waiting on>.` alone.

## Stages

The order is recorded in `tools/agent-skills/stages.json`, with the script each stage runs and the condition under which
it runs. `marvel/tools/hooks/scripts/marvel check stages` fails when a flow skill's "Next:" or closing line disagrees with it. Call each stage with the
Skill tool and follow that skill. This skill keeps no copy of a stage's steps; it adds only the rules below, which
belong to the orchestrator.

| Stage | Skill | Runs when |
| --- | --- | --- |
| Plan | `marvel-plan` | Always |
| Build | `marvel-build` | Always |
| Verify | `marvel-verify` | Always, and again after any later edit |
| Review | `marvel-review` | Only when the review risk rule below calls for it |
| Commit and pull request | `marvel-commit` | Always |
| Triage | `marvel-pr-triage watch` | Always |
| Reflect | `marvel-reflect` | After the PR merges |

A bug ticket enters through `marvel-fixbug`, which applies its bug rules and then hands the ticket to this skill.

**Plan.** Before implementing each ticket, call the light `marvel-plan` and use its Agent notes. The light plan defines
when a stale record or a large ticket takes the full plan. With `autonomy=pr`, this orchestrator approves the plan
without asking the user. With `autonomy=plan`, the user approves it.

**Build.** Run the build stage yourself by default. Delegate a slice only under
[Delegate only when useful](#delegate-only-when-useful); a builder gets a brief, not the build stage.

**Verify.** Never claim CI-green from local results. The push hook runs its own static checks.

**Review risk rule.** One review per PR: your self-review plus the PR review bot, if the repository has one, is the default. Run the review stage
once, before the first push, only when the diff carries authorization, migration or data-loss, durable lifecycle or
concurrency, or cross-service contract risk. A Codex second review and delta rounds are for those same risks only. A
local review the user asked for is always run. Self-review and tests are not independent review.
[review-funnel.md](references/review-funnel.md) covers choosing a reviewer, verifying findings and fixing a round in one
push.

**Self-review, before the commit stage.** Review the actual diff against acceptance, applicable repository/MARVEL
rules, and [the omission checklist](references/omission-checklist.md). For each acceptance criterion, identify concrete
evidence and any unverified limitation. Persist the table for a program or complex task; bounded tasks can report it
concisely. Do not mark unmet acceptance PASS. Run the [scope checkpoint](references/scope-checkpoint.md) when the Stop
hook surfaces a `pr-size` nudge (default 1500 added authored lines). It catches work nobody asked for, not size:
separate task scope and required incidentals from surplus, and split surplus into its own PR unless evidence requires
keeping it here.

**Commit and pull request.** Confirm afterward that the ticket links to the PR; do not mark the ticket Done merely because a PR
exists.

**Triage.** For a program, schedule the next ready independent item while CI runs, then triage all PRs base-to-tip; a
changed parent requires bringing its children up to date and running the relevant checks on them. `marvel-safe-rebase`
says how under "Rebase or merge": merge, and rebase only when the user asked for a rebase.

**Merge.** When the user has authorized merging, merge a PR, or enable `gh pr merge --auto` on it, only when CI is
green, no review thread is unresolved, and the latest review summary on the current head has no blocking finding that is
neither fixed nor refuted. Auto-merge waits only for required checks, and green CI says nothing about the review
verdict, so read the verdict before you merge or enable it. A blocking finding refuted with evidence in a triage reply
is dispositioned: review bots are sometimes wrong. A clean review does not authorize merging.

**Reflect.** Run the reflect stage after the PR merges. Its lessons go in their own PR, never in the work's PR. When the
run ends at a green PR because merging was not authorized, say in the final report that reflect is still to run. Do
not turn a single clean review into a universal model-performance claim.

## Default: one agent owns the ticket

Run every stage of a bounded ticket yourself. Keep the working context together.
Do not delegate merely because the diff spans several files, includes UI work, or belongs to a program.
Choose additional process from concrete risk and uncertainty, not the caller's model name or a fixed file count.

| Situation | Additional process |
| --- | --- |
| Bounded change using understood code and contracts | The stages as listed; the PR review bot, if the repository has one, provides the independent review |
| Independent tracks with enough work to offset briefing and integration | Delegate with explicit ownership; keep coupled work together |
| A prototype or polish pass behind a flag that splits into whole-file slices, with thin tests by the user's choice | A builder swarm: read [swarm.md](references/swarm.md) |
| Material design uncertainty | Resolve the unknown before implementation; use a design critic for a structural or high-risk decision |
| A substantial builder handoff or an unresolved assumption in a complex plan | Use a brief critic if it can challenge a concrete omission |
| A diff in one of the risk classes of the [review risk rule](#stages) | The review stage, before the first push |
| Fixes that materially change behavior/risk or invalidate earlier review | Review the affected changes again; do not repeat the whole review fleet |

State the reason when adding a critic, delegated track, or additional review. Remove a process step when its reason no
longer applies, while preserving the evidence and checks needed for the remaining work.

## Start and resume

1. Read the ticket description **and comments**; read the parent for a child issue. For freeform work, use the user's
   acceptance criteria. Verify code references rather than treating ticket line numbers as current.
2. Confirm the current branch, absolute worktree path, and existing changes before editing. Preserve user changes.
   Start independent work from a fresh `origin/main` and pin the parent branch for a stack. To bring a pushed branch up
   to date with `main`, merge `origin/main` into it and rerun the affected checks. For other base changes or when the
   user asks to rebase, follow [marvel-safe-rebase](../marvel-safe-rebase/SKILL.md#rebase-or-merge). Start dependent work
   once its contract is settled.
3. Record the requested result, exclusions, relevant findings, and verification plan. A short task record is enough
   for bounded work. Use an ignored `marvel/runs/<run>/autonomous-work.json` manifest when dependencies, multiple
   tracks, or resumability need it; a single straightforward ticket does not require program bookkeeping.
4. Run the MARVEL health preflight, `marvel/tools/hooks/scripts/marvel query health`, before first build
   and before commit. Repair or report actual health failures.
5. If a `/goal` is already active for this work, continue it. If the user requests a goal, use the runtime's supported
   goal mechanism with the concrete end state and constraints. Otherwise begin work without making the user run a
   goal command first. Never invent completion or alter a goal merely to satisfy a process checkpoint.

On resume, read the task record and verify branch/base, dirty state, PR state, and recorded results. Continue from the
last evidenced state; do not repeat completed mutations or treat compaction as a new task.

For a multi-ticket program, read [multi-track-orchestration.md](references/multi-track-orchestration.md) before branching.
It owns the dependency graph, topological scheduling, one worktree per active track, file-overlap checks, and
contract-first ordering. Use at most two active editing tracks. Program size does not mandate delegation or extra
reviewers for every work item.

Shape a program as few reviewed PRs, not many small ones:

- **One PR per track**, at about 1,000 to 1,500 authored lines. Don't split a coherent track to meet a size.
- **Branch independent tracks from `origin/main`.** Stack a PR only when it needs another PR's unmerged code.
- **Create one follow-up ticket for the work up front.** Deferred advisories and out-of-scope ideas go on it as
  comments, not as new tickets or extra fix rounds. The orchestrator creates its tickets without asking.
- **Work every follow-up ticket this run creates, without asking the user.** That covers the work's follow-up ticket, a
  sub-issue split off at the scope checkpoint, and a finding `marvel-pr-triage` ticketed. Start one during the run when it needs
  no unmerged PR and a track slot is free; start the rest after every track's PR merges. Build each on a fresh branch
  from `origin/main` and give it the same review and triage. Before building one, write its payoff in one line: an
  observed input, a measured cost, or a clear improvement in code this work touched. With no payoff, comment a
  recommendation to cancel on the ticket and leave closing it to the user. Only a ticket that needs a user decision on
  product scope or authorization waits; name that decision in the final report.
- **Ship the advisories worth doing in one follow-up PR.** An advisory is worth doing when it names a real defect or a
  clear improvement in code this work touched, and you did not refute it. Refuted advisories stay on the ticket as
  comments. If merging is not authorized, build what needs no unmerged PR and list the rest in the final report.

## Investigate and design

Before choosing a design, call `marvel_search_lessons` with the work's domain terms. If the result is inconclusive,
read its `note` and search again. Record the matching lesson titles or IDs, a successful search with no matches,
or the lookup limitation in the task record. The `marvel-lessons` skill is user-invoked.

Name the observed trigger or requested capability. Trace the relevant producer, contract, and consumer, and search for
existing implementations before adding a helper, type, component, or dependency. Use the smallest change that satisfies
the acceptance criteria. For shared code, grep the shared packages and the local `utils/` or `lib/`.

The plan and build stages read the ADRs for the area and record a new decision.

Use [the shared design policy](../marvel-codebase-design/DESIGN-IT-TWICE.md) when the task introduces a structural shape or
material risk. Level 0 mechanical work and understood Level 1 local behavior can record `NOT_REQUIRED` without a
critic. Level 2 work follows that policy's independent design challenge. Reuse a reviewed design after refreshing its
code references, constraints, and dependency state; do not reopen a settled design just to satisfy another loop.

Keep the reuse ledger limited to realistic duplication/interface risks, not private local variables.
A design verdict of REDESIGN or RESEARCH blocks the dependent implementation; resolve the named issue before proceeding.
NO_CHANGE preserves the evidence and leaves any existing ticket open. A critic cannot cancel a requirement, expand
scope, or substitute for user authorization.

For UI work with design references, inspect the supplied design canvas or prototype, and look each of its
components up in the repository's own component library before styling. Use existing
primitives and tokens. Verify the completed browser interaction with representative data and compare it to the design.
For a rendered UI change a reviewer has to see to judge, attach before and after screenshots to the PR after browser
verification without waiting for an explicit request. Keep the comparison focused on the affected surfaces, honor
requests for fewer or no screenshots, and use normal verification for simple edits.

## Delegate only when useful

Run the build stage directly by default. Preserve the agreed scope and use the relevant domain skills.

For a genuine independent track, read [brief.md](references/brief.md). Give the builder an implementation brief with
settled findings, file:line evidence, exact reuse targets, owned files, binding constraints, Required Skills, exact
verification commands, exclusions, and a report-back contract. A builder owns only that slice; the lead owns branch
management, integration, commits, PRs, and completion.

For up to three builders in parallel worktrees feeding one integration branch, read
[swarm.md](references/swarm.md). It covers when a swarm fits and what it trades, worktree setup, the common and slice
briefs, and the merge.

A brief-critic is conditional on a substantial handoff or unresolved plan risk, not a ticket lane. If used, resolve
AMEND before dispatch; RE-SCOPE means re-slice. Do not write a retrospective builder brief for work you implemented
yourself. A short persistent plan can carry your own context.

Use available registered agent profiles appropriate to the task. Model and effort follow the repository's routing
rule, if it has one, and the registered agent's own frontmatter. In Codex, a context-free builder uses `fork_turns: "none"`
and receives the complete brief. Under Claude Code, optional advisor setup is in
`references/opus-advisor.md` and `references/codex-advisor.md`; those runtime-specific files are not required in Codex.

Before parallel editing, verify disjoint file sets, including barrels, package files, lockfiles, generated files, and
shared fixtures. Any overlap or unsettled contract requires sequencing or separate worktrees. Tell every builder it
is not alone and must preserve others' edits. Keep verification serialized while agents share machine resources.
Continue the same builder for a related fix when that retains useful context; do not create a new team for each finding.

### Re-running a builder's command

This is the one rule on whether the orchestrator repeats a check a builder already ran. Treat a delegated report as a
claim: inspect the diff and confirm each reported check from its actual output. For each check, distinguish the
requested command from the executed command, exit code, output, and any substitution. Do not re-run a command a builder
ran successfully on the same tree. Re-run it when the evidence is missing, the tree changed (for example after merging
`main` or another slice), or a concern remains. When a builder ran the verify command on the tree you are about to
commit, its output satisfies the verify stage. `verifications.jsonl` can corroborate execution; it is not a commit-bound
verification receipt.

## Finish

Do not start additional tickets the user deferred; a ticket this run created is not deferred. No dependent work may
start ahead of its settled contract or ownership gate.

Finish when the agreed acceptance is met, required checks and independent review are complete, and the PR is CI-green
with no unresolved findings. The work also includes every follow-up ticket this run created: each one built through
the same review and triage, or left with a cancel recommendation or the user decision it waits on. Report what was
implemented, what was verified, and any agreed limitations. If the user merges or changes scope before CI finishes,
report the actual state and follow that instruction without relabeling pending checks as passed.

## Stop and reassess

Resolve routine implementation choices yourself. Consult an advisor only for a specific unresolved question when
independent judgment would help. Evidence, then action: spot-check the cited evidence yourself before using an advisor's
claim to change scope or implementation.

Return to design analysis when the implementation contradicts the plan, a third special case appears, or a second
non-converging review exposes the same unresolved invariant. Do not respond by adding reviewers or retrying the same
brief indefinitely. Reassess scope and code shape, retain completed work, and state the concrete blocker.

Keep working until the Finish condition holds. A message with no tool call ends the turn and the run stops there, so
do not end a turn with a summary that announces the next step instead of taking it, an offer to continue unless the
user objects, a list of decisions none of which blocks the remaining work, or a progress report because a milestone
landed or the turn ran long. Put status notes and recommendations in the same message as the next tool call. While a
background command or subagent you started is still running, wait for its result instead of reporting the work done.
Stop only when nothing can move without the user (missing information, authorization, a product-scope decision, or
the plan approval that `autonomy=plan` asks for) or
when the blocker is a gate deliberately protected from you; confirm before risky or irreversible actions as usual. An
advisor cannot grant permission, decide product intent that the user deferred, or make an unavailable external
dependency ready.
When a blocker persists, preserve the evidence and resume only independent authorized work. Follow the runtime's
goal-status rules; do not mark a goal complete simply because work stopped.
