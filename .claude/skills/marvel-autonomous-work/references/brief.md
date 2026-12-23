# Delegated implementation brief

Read this when handing a substantial independent slice to a builder. Direct implementation needs a short working plan,
not a builder handoff document or a retrospective brief.

A builder may have no conversation history. Give it enough settled context to work independently. Read the observed
trigger, findings, owned files, reuse targets, constraints, required skills and verification from the ticket's Agent
notes: step 5 of the [light plan](../../marvel-plan/references/workflow.md#light-per-ticket-plan) lists the fields it
writes there. Add what only the orchestrator knows: the worktree, the branch and base, the other active owners and the
report-back contract.

- Goal, observed trigger, and why the change matters.
- Current behavior and decisions with file:line evidence; separate facts from unresolved questions.
- Exact worktree, branch/base, owned files, and reuse targets. State that others are working and their edits must be preserved.
- Applicable constraints, exclusions, and the relevant classes from [omission-checklist.md](omission-checklist.md).
- Required Skills: the relevant domain skills and `marvel-tdd` when applicable. This is a floor, not a ban
  on another relevant skill.
- Verification: say "run the verify command" unless the slice needs narrower checks, as a swarm slice does. Then
  list the exact commands, after confirming that each one exists for the project.
- Report-back contract: files/rationale, requested command, executed command, exit code, bounded output, and any
  substitution or unverified requirement. A command's label must match the command that actually ran.

For lifecycle/concurrency work, include actors, state ownership, relevant transitions including failure/terminal paths,
and failure ordering. For fixtures, identify the producer or observed data that makes the important scenario plausible.
For regression tests, state what real bug pattern they reach and show a meaningful red-to-green result.
Do not demand a separate mutation experiment for every assertion or provenance for every incidental literal.

Use a brief critic when the handoff is substantial or a complex plan contains a concrete unresolved assumption that
an independent reader can challenge. Routine well-understood slices do not require one. If used, resolve AMEND before
dispatch and re-slice on RE-SCOPE; a critic cannot change user scope or grant permission.

## Template

Trim sections that add no information.

```markdown
# Task and why

## Findings and decisions
Observed trigger, code evidence, reuse targets, unresolved questions.

## Ownership and plan
Absolute worktree, branch/base, owned files, intended changes, other active owners.

## Constraints and out of scope
Only constraints that bind this slice; lifecycle model when applicable.

## Required Skills
Relevant skills to load.

## Verify
Exact commands, expected behavior, and representative fixtures.

## Report back
Changed files, command/output evidence, remaining limitations.
```

## Related fixes

Send confirmed findings to the same builder when it still has useful context: `SendMessage` under Claude Code,
`send_message` or the available follow-up tool under Codex. Include the violated invariant, sibling sites, and fix
expectation. Start another builder only when the old session is unavailable or the work is actually a separate slice.
The lead retains integration, commit, PR, and completion ownership.
