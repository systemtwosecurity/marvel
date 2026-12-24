# Rebasing a Stacked Branch After Its Parent PR Merged

Use this when your branch was stacked on **another feature branch** (not `main`), and that
parent branch has since been merged into `main`. This is the single most common way a
"routine" rebase turns into a wall of spurious conflicts.

This recipe ends in a force-push, so it is for a rebase the user asked for. Without that request, merge `main` into the
child instead: see "Without a force-push: merge main into the child" below, and "Rebase or merge" in
[SKILL.md](../SKILL.md).

## The trap

You have a stack:

```
main ── A1 ── A2 ── A3   (branch: feature/parent — the PR that just merged)
                     └── B1 ── B2 ── B3   (branch: feature/child — you are here)
```

`feature/parent` gets **squash-merged** into `main` as a single commit `M`. Now `main`
*logically* contains A1–A3, but as one squashed commit with a **different patch-id** than
any of A1/A2/A3.

When you run the obvious `git rebase origin/main`, git walks every commit A1–A3–B1–B3 and
tries to reapply them. Git's patch-id dedup drops *some* of A's commits (the ones whose diff
still matches byte-for-byte) but **not all**: any A-commit that the squash subtly changed
(or that a later A-commit touched the same lines) is replayed against code that already has
it, producing **conflicts that look real but are just A fighting the squashed A in `main`.**

Symptoms that you are in this trap (not a real conflict):
- The rebase reports `dropping <sha> ... patch contents already upstream` for a few commits,
  then conflicts on a commit whose ticket/scope belongs to the **parent** slice, not yours.
- The conflicting file already exists in `main` in a *newer* form than your commit provides
  (e.g. `git diff origin/main:path <yourcommit>:path` shows main is ahead).
- The deleted/renamed files in the conflicting commit are **already deleted/renamed** in `main`.

## The fix: replay only YOUR commits with `--onto`

Do not try to resolve parent-slice conflicts. Skip the parent's commits entirely by rebasing
only the child range onto `main`:

```bash
git rebase --onto origin/main <last-parent-commit> <your-branch>
```

- `origin/main`: the new base.
- `<last-parent-commit>`: the tip of the parent slice (A3 above): the last commit **before**
  your own commits begin. Everything after it (B1–B3) is replayed; everything up to and
  including it is dropped.
- `<your-branch>`: optional (defaults to current HEAD); naming it is clearer.

Because only B1–B3 replay onto a `main` that already has A's work, there are no
parent-vs-squashed-parent conflicts. Any conflicts that *do* surface now are **genuine** (your
code vs. real new work in `main`) and worth resolving.

## Finding `<last-parent-commit>` reliably

Pick whichever is available, in order:

1. **Parent branch still exists locally** → its tip is the boundary:
   ```bash
   git rev-parse feature/parent          # = A3
   ```
2. **`--update-refs` todo shows it** → an aborted stacked rebase prints an
   `update-ref refs/heads/feature/parent` line in `.git/.../rebase-merge/git-rebase-todo`.
   The commit immediately **above** that line is A3.
3. **Read the log and split by ticket/scope**: the boundary is where the parent slice's
   commits end and yours begin:
   ```bash
   git log --oneline origin/main..HEAD    # (pre-rebase) find the last PARENT-ticket commit
   ```
   Confirm the range is only yours before rebasing:
   ```bash
   git log --oneline <last-parent-commit>..HEAD   # should list ONLY your commits
   ```

## Full safe sequence

```bash
# 0. Preserve a backup that --update-refs can't move (see gotcha below).
git push -u origin HEAD                 # remote ref is the durable backup, OR:
git tag backup/mybranch-prerebase HEAD  # a tag is not moved by --update-refs

# 1. Fetch and identify the boundary.
git fetch origin
git log --oneline <last-parent-commit>..HEAD   # verify: only your commits

# 2. Replay only your commits onto main.
git rebase --onto origin/main <last-parent-commit>

# 3. Verify nothing was lost — every line must read '=' (or '!' with an intended change).
git range-diff <last-parent-commit>..<backup> origin/main..HEAD

# 4. Confirm base and push.
git merge-base --is-ancestor origin/main HEAD && echo "on main"
git push --force-with-lease
```

`git range-diff` is the key verification for stacked rebases: `=` on every commit means the
patch is byte-for-byte preserved; `!` flags a commit whose diff changed (expected only where
you resolved a genuine conflict); a missing/added line means a commit was dropped or gained.

## Without a force-push: merge main into the child

The squash of the parent makes every file that both PRs touch conflict. Run this on the child:

1. Record the starting points: `OLD_HEAD=$(git rev-parse HEAD)` and
   `BUILT_ON=$(git merge-base <parent> "$OLD_HEAD")`.
2. `git merge --no-commit --no-ff origin/main`.
3. Resolve each conflicted file:
   - the child's version if `git diff --quiet "$BUILT_ON" origin/main -- <file>` succeeds;
   - main's version if `git diff --quiet "$BUILT_ON" "$OLD_HEAD" -- <file>` succeeds;
   - by hand otherwise.
4. Before committing, compare `git diff --cached origin/main` with `git diff "$BUILT_ON" "$OLD_HEAD"`. Both must name
   the same files with the same added and removed lines: the child's own changes and nothing else. In a file that main
   also changed, the `index` line, line numbers and context differ, and so do the lines you resolved by hand. Account
   for each such line; any other difference is a mistake in the merge.
5. Commit, then check that the commit has two parents. Never run `git checkout <branch>` while the merge is open, even
   for the current branch: it can drop the merge state and leave a plain commit.

## Gotcha: `--update-refs` moves your backup branch

With `rebase.updateRefs=true` in the git config (or when you pass `--update-refs`), a rebase
**moves every local branch that points at a commit inside the rebased range**, including a
`backup-…` branch you just created at the old HEAD. Your local backup silently follows HEAD to
the rebased position and is no longer a backup.

Durable backups that `--update-refs` will **not** clobber:
- The **remote** ref `origin/<your-branch>` (as long as you don't force-push until verified).
- A **tag** (`git tag backup/…`): update-refs only rewrites branch refs, not tags.
- A written-down SHA (`git rev-parse HEAD` → paste it somewhere).

A freshly-created `backup-<timestamp>` *branch* is fine as a backup for a **plain** `main`
rebase, but not for a stacked `--onto` rebase in an update-refs repo. Prefer a tag or the
remote ref there.

## Multi-level stacks

For `main ← A ← B ← C` where both A and B merged, the same move applies: set
`<last-parent-commit>` to the tip of the **last merged ancestor** (B's tip) and `--onto
origin/main`. If only A merged and B is still open, rebase B first, then rebase C `--onto B`.
Rebase from the bottom of the stack up, one level at a time.
