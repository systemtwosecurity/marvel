---
name: marvel-safe-rebase
description: Safe git rebase and conflict resolution workflow. Use when rebasing branches onto main/other branches, resolving merge conflicts, or updating feature branches. CRITICAL - preserves uncommitted work, commits before rebasing, and uses proper git operations (no reimplementation).
---

# Safe Git Rebase Workflow

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Overview

This skill provides a **safe** rebase workflow that prevents data loss. It addresses common pitfalls where uncommitted work is lost through improper stash handling or where developers "reimplement" changes instead of properly rebasing.

## When to Use This Skill

- Rebasing a feature branch onto main
- Rebasing a **stacked** branch after its parent PR merged (see the dedicated guide below: this is the #1 source of spurious conflicts)
- Updating a branch after main has new commits
- Resolving merge conflicts during rebase
- Recovering from a failed rebase
- Creating PRs after rebasing

## Rebase or merge

A rebase rewrites commits, so pushing a rebased branch that is already on the remote is a force-push. The commit stage
allows a force-push only when the user asks for one (`marvel-commit`). This section is the one statement of how that
rule applies to a branch that is behind its base; `marvel-autonomous-work` points here.

- **The user asked for a rebase, or the branch was never pushed:** rebase with the workflow below. A pushed branch then
  needs `git push --force-with-lease`.
- **Any other case:** keep the branch's commits. Merge the base into the branch, resolve the conflicts with
  [references/conflict-resolution.md](./references/conflict-resolution.md), and push without force. The base is
  `origin/main` for a branch cut from `main`, and the parent branch for a stacked child whose open parent changed. For a
  stacked child whose parent was squash-merged, follow "Without a force-push: merge main into the child" in
  [references/stacked-pr-rebase.md](./references/stacked-pr-rebase.md).

## Critical Rules

**NEVER do these:**
- `git stash` followed by `git stash drop` (loses uncommitted work)
- Reimplementing changes instead of rebasing
- Force pushing a rebase the user did not ask for (see "Rebase or merge")
- Force pushing without verification
- Rebasing shared/main branches

**ALWAYS do these:**
- Commit tracked changes BEFORE rebasing (`git add -u`, never `git add -A`)
- Create a backup branch before risky operations
- Use `git rebase --abort` if conflicts are too complex
- Verify work is preserved after rebase
- **If your branch was stacked on another feature branch that has since merged, do NOT `git rebase origin/main` — use the `--onto` recipe in [references/stacked-pr-rebase.md](./references/stacked-pr-rebase.md).** A plain rebase reapplies the parent's (now squash-merged) commits and throws conflicts that look real but aren't.

---

## Quick Reference

| Task | Command |
|------|---------|
| Check status | `git status` |
| Commit tracked changes | `git add -u && git commit -m "WIP: checkpoint before rebase"` |
| Create backup branch | `git branch backup-$(date +%Y%m%d-%H%M%S)` |
| Fetch latest | `git fetch origin` |
| Rebase onto main | `git rebase origin/main` |
| Rebase stacked branch (parent merged) | `git rebase --onto origin/main <last-parent-commit>` |
| Continue after fix | `git rebase --continue` |
| Abort rebase | `git rebase --abort` |
| Push a rebase the user asked for | `git push --force-with-lease` |
| Update a pushed branch without a rebase | `git merge origin/main`, then `git push` |

---

## Workflow Checklist

Copy this checklist and track progress:

```
Safe Rebase Progress:
- [ ] Step 1: Verify current state (git status, git log)
- [ ] Step 2: Commit tracked changes (git add -u, not -A)
- [ ] Step 3: Create backup branch
- [ ] Step 4: Fetch latest from remote
- [ ] Step 5: Perform rebase
- [ ] Step 6: Resolve conflicts (if any)
- [ ] Step 7: Verify work is preserved
- [ ] Step 8: Push to remote
- [ ] Step 9: Create/update PR
```

---

## Detailed Workflow

### Step 1: Verify Current State

```bash
# Check for uncommitted changes
git status

# View recent commits on this branch
git log --oneline -10

# View what branch you're on
git branch --show-current
```

**STOP if:** You see uncommitted changes. Go to Step 2 first.

### Step 2: Commit Tracked Changes

**This is the most critical step.** Never rebase with uncommitted changes.

```bash
# Stage only tracked files (modified + deleted) — NOT untracked files
git add -u

# Create a checkpoint commit (can amend message later)
git commit -m "WIP: checkpoint before rebase"
```

**Why `git add -u` instead of `git add -A`?**
- `git add -A` stages untracked files, which may include generated files, local experiments, or files not meant to be committed
- `git add -u` only stages changes to files already tracked by git
- Untracked files are safe during rebase: they stay in the working directory untouched
- A commit creates a recoverable point in history
- You can squash or amend it later

### Step 3: Create Backup Branch

Before any potentially destructive operation, create a backup:

```bash
# Create timestamped backup branch
git branch backup-$(date +%Y%m%d-%H%M%S)

# Verify backup exists
git branch | grep backup
```

### Step 4: Fetch Latest from Remote

```bash
git fetch origin
```

### Step 5: Perform Rebase

```bash
# Rebase onto origin/main
git rebase origin/main
```

**If no conflicts:** Skip to Step 7.

**If conflicts:** Continue to Step 6.

### Step 6: Resolve Conflicts

See [references/conflict-resolution.md](./references/conflict-resolution.md) for detailed conflict resolution.

**Quick conflict resolution:**

```bash
# See which files have conflicts
git status

# For each conflicted file:
# 1. Open the file
# 2. Look for conflict markers (<<<<<<<, =======, >>>>>>>)
# 3. Edit to resolve (keep both changes merged properly)
# 4. Stage the resolved file
git add <resolved-file>

# Continue rebase
git rebase --continue
```

**If conflicts are too complex:**

```bash
# Abort and return to pre-rebase state
git rebase --abort

# Your backup branch is still safe
```

**Generated files in a conflict: regenerate, do NOT pick a side.**

Files marked `linguist-generated` in `.gitattributes` (e.g. an `openapi.json`, a generated API client,
a `*.generated.css` theme) are codegen outputs, not source. Resolving their conflict with `git checkout --ours/--theirs` ships a **stale
artifact**: either side may be missing schemas the other branch added. To resolve quickly during the
rebase, take either side just to unblock `--continue`, then **regenerate from source after the rebase
finishes** and commit the result:

```bash
# during the rebase, unblock the generated-file conflict (content gets overwritten anyway)
git checkout --theirs <generated-file> && git add <generated-file> && git rebase --continue

# AFTER the rebase completes — regenerate from source so the artifact matches merged source:
<the repository's command that generates the file>
# then review the regenerated diff and commit it
```

A non-empty diff after regeneration means the conflict side you kept WAS stale: that's the bug this step
prevents. (See the `linguist-generated` list in `.gitattributes` for the full set of generated files.)

### Step 7: Verify Work is Preserved

**Critical verification step:**

```bash
# Compare against backup to ensure no work was lost
git diff backup-<timestamp>..HEAD

# If diff shows missing changes, something went wrong
# Recover from backup branch
```

### Step 8: Push to Remote

A branch that was never pushed takes a plain `git push -u origin HEAD`. A pushed branch reaches this step only when the
user asked for the rebase (see "Rebase or merge"):

```bash
# Use --force-with-lease (safer than --force)
# Fails if remote has new commits you haven't seen
git push --force-with-lease
```

**Never use `git push --force` on shared branches.**

### Step 9: Create/Update PR

If the branch has no PR, open one with the commit stage (`marvel-commit`), which fills the repository's template and
checks the description before it creates the PR. An existing PR updates on its own after the push:

```bash
gh pr view --web
```

---

## Detailed Guides

| Task | Guide |
|------|-------|
| Rebase a stacked branch (parent PR merged) | [references/stacked-pr-rebase.md](./references/stacked-pr-rebase.md) |
| Resolve merge conflicts | [references/conflict-resolution.md](./references/conflict-resolution.md) |
| Recover from failed rebase | [references/recovery.md](./references/recovery.md) |
| Cherry-pick alternative | [references/cherry-pick.md](./references/cherry-pick.md) |

---

## Common Scenarios

### Scenario: Rebase with uncommitted changes

**Wrong approach:**
```bash
git stash                    # Stashes changes
git rebase origin/main       # Rebase
git stash pop                # May fail with conflicts
git stash drop               # DANGER: May lose work if pop failed!
```

**Correct approach:**
```bash
git add -u
git commit -m "WIP: checkpoint before rebase"
git branch backup-$(date +%Y%m%d-%H%M%S)
git rebase origin/main
# Resolve conflicts if any
git push --force-with-lease
```

### Scenario: Rebase failed halfway through

```bash
# Check current state
git status

# If in middle of rebase:
git rebase --abort

# Return to your backup branch if needed
git checkout backup-<timestamp>
```

### Scenario: Update PR branch that's behind main

Without a request to rebase, merge instead: `git fetch origin && git merge origin/main && git push`. When the user asked
for a rebase:

```bash
# Commit any tracked changes first (not untracked files)
git add -u && git commit -m "WIP: checkpoint"

# Create backup
git branch backup-$(date +%Y%m%d-%H%M%S)

# Fetch and rebase
git fetch origin
git rebase origin/main

# Push updated branch
git push --force-with-lease
```

---

## Troubleshooting

### "You have unstaged changes"

Always commit tracked changes before rebasing:
```bash
git add -u
git commit -m "WIP: checkpoint before rebase"
```

### "Conflict in file X"

See [references/conflict-resolution.md](./references/conflict-resolution.md).

### "Failed to push: remote has work you don't have"

Someone pushed to the remote. Fetch and handle:
```bash
git fetch origin
# Either integrate their changes or coordinate with them
```

### "Lost my changes after rebase"

If you created a backup branch:
```bash
# List backup branches
git branch | grep backup

# Checkout your backup
git checkout backup-<timestamp>

# Create new branch from backup
git checkout -b my-feature-recovered
```
