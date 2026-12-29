# Retrospective Analysis of Review Patterns

Aggregate review findings across many PRs and/or marvel-review sessions, identify recurring patterns, and propose targeted fixes (lessons, guardrails, CI review rules, hooks, or skill updates).

## Choose the workflow

If the first argument names a retrospective that `marvel/conventions/skills/marvel-retro.md` defines, follow that
workflow and stop after it. Otherwise use the review pattern aggregation below.

## Review pattern aggregation

```
/marvel-retro                          # Run both sources with defaults
/marvel-retro --prs 100                # Analyze last N PRs only
/marvel-retro --sessions               # Analyze marvel-review sessions only
/marvel-retro --prs 300 --sessions     # Both sources (default)
```

---

## Why This Exists

`/marvel-from-review` extracts lessons from **one PR**. `/marvel-reflect` promotes corrections from **one session**. Neither finds **aggregate patterns**: the same mistake repeated across 20 PRs over 3 weeks.

This command closes that gap by analyzing review data in bulk, clustering findings into themes, filtering to generic patterns, and recommending the right enforcement mechanism for each.

---

## Pre-Computed Data

Collect each source once and write the results to `/tmp/`. Then read the output files: do NOT collect them again.

For the sessions source, find the `/marvel-review` invocations in this repository's Claude Code session transcripts (the JSONL files under `~/.claude/projects/`, in the directory named after the checkout's path with `/` and other punctuation such as `.` and `_` replaced by `-`; list `~/.claude/projects/` to confirm the name). Write the report that follows each one to `/tmp/marvel-retro-sessions.json`. When the repository has a script for this, use it.

For the PR source, run this command and read its output. The number is how many PRs to fetch. The script starts through `uv`, which installs its one dependency, and reads GitHub through `gh`:

```bash
"$(git rev-parse --show-toplevel)/marvel/tools/scripts/get_pr_comments.py" 300 --output /tmp/marvel-retro-prs.json 2>&1 | tail -5
```

**Output files to read:**
- `/tmp/marvel-retro-sessions.json`: marvel-review session reports (structured findings from local reviews)
- `/tmp/marvel-retro-prs.json`: PR review comments (structured findings from GitHub CI reviews)

---

## Execution Steps

### Step 1: Load Pre-Computed Data

Read the two JSON files above. For the PR reviews file, focus on comments where `extraction_quality` is `full` or `partial` and `extracted.severity` is HIGH/MEDIUM/LOW.

### Step 2: Analyze with One Reviewer Agent

Split findings into thematic groups (e.g., race conditions, security, frontend, testing, other) and give all groups to one reviewer agent using the available runtime profile. The reviewer:

1. Reads all groups of findings
2. Identifies recurring sub-patterns (3+ occurrences)
3. Provides concrete examples (PR#, file, description)
4. Suggests fix type for each pattern

Provide the reviewer with the list of **already-addressed patterns** so it skips known issues. Build this list by:
- Reading titles from all `lessons.jsonl` files in `marvel/packs/*/`
- Reading section headers from all `guardrails.md` files
- Reading the rules the PR review bot follows, if the repository has one

### Step 3: Triage and Filter

For each pattern the reviewer found, evaluate:

1. **Generic enough?** Does it apply to any component hitting this pattern, or is it specific to one file/feature? Drop component-specific patterns.
2. **Already addressed?** Does an existing lesson, guardrail, or CI review rule already cover it? Skip duplicates.
3. **Frequency threshold:** Only keep patterns with 3+ findings.
4. **What enforcement?** Choose the right mechanism:

| Signal | Mechanism | When to use |
|--------|-----------|-------------|
| Mechanically detectable in a single file | **PostToolUse hook regex** | bare catch, noop .catch, weak assertions |
| Needs surrounding code context | **MARVEL pack lesson** | injected on PreToolUse when editing relevant files |
| Architectural constraint | **Pack guardrail** | write atomicity, test requirements |
| Pattern for CI bot reviewers | **CI review rule** | must flag / do not flag rules for automated review |
| Dev workflow guidance | **Skill update** | error handling section, state management patterns |

### Step 4: Implement Fixes

For each approved pattern:

- **Lessons:** Append to the appropriate pack's `lessons.jsonl` with generic title, description, and actionable. Never reference specific component names in the title or actionable: use the pattern name. Before each append, write the row on one line to a scratch file and check it against the lessons of every pack: `marvel/tools/hooks/scripts/marvel conflicts --file <scratch-file> </dev/null`
  - Exit 0: no conflict; append it.
  - Exit 1: it names the existing lesson (pack, title, id) the row contradicts or supersedes, the verdict, and
    the four ways to resolve it. Show the user that output and write nothing until they choose one: scope both
    lessons so each applies to its own case, update the old lesson, retire the old lesson, or drop the new one.
    Then make the change they chose.
  - Exit 2: the check did not run (no `claude` CLI, or the classifier gave no usable verdict). Tell the user it
    is unchecked and why, and write the row only if they say to.
- **Guardrails:** Add section to the pack's `guardrails.md` with RULE, code examples, and rationale.
- **CI review rules:** Add to the file the PR review bot reads its rules from, if the repository has one.
- **Hook regexes:** Add to the `ANTI_PATTERN_RULES` array in `marvel/tools/hooks/src/hooks/post-tool-use.ts`. Rebuild with `cd marvel/tools/hooks && pnpm build`.
- **Skill updates:** Add section to the relevant `.claude/skills/*/SKILL.md`.

### Step 5: Present Summary

```markdown
## Retrospective Summary

**Data analyzed:** N PRs, M marvel-review sessions
**Unique findings:** X (after dedup)
**New patterns found:** Y (above threshold)
**Already addressed:** Z (skipped)

### New Fixes Applied

| # | Pattern | Frequency | Fix Type | Target |
|---|---------|-----------|----------|--------|
| 1 | Pattern name | N findings | lesson | pack-name |
| 2 | Pattern name | N findings | guardrail | pack-name |
| ...

### Patterns Below Threshold (watched)
- Pattern A (2 findings) — revisit next retro
```

### Step 6: Commit

Offer to commit all changes, following the repository's commit conventions.

---

## Quality Rules

- **Never reference specific component names** in lesson titles or actionable text. Use the pattern name.
- **Every lesson must apply to 2+ different files/features**: if it only applies to one spot, it's a bug fix, not a lesson.
- **Guardrails are for constraints**, lessons are for guidance. If you can write a regex for it, prefer a hook. If it needs code context, prefer a lesson.
- **Check for duplicates** before adding: read existing lessons in the target pack first.
- **Rebuild hooks** after adding hook regexes: `cd marvel/tools/hooks && pnpm build`.

---

## Scheduling

Consider running `/marvel-retro` periodically (e.g., bi-weekly) to catch emerging patterns before they accumulate. The `/schedule` command can automate this.
