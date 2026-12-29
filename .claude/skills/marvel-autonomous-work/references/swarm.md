# Builder swarm

Read this before running one orchestrator with up to three builders, each in its own git worktree, all feeding one
integration branch. It extends [brief.md](brief.md) and the isolation rules in
[multi-track-orchestration.md](multi-track-orchestration.md); where this file is silent, they apply.

A swarm is one track: one integration branch and, when published, one PR. The builders are slices inside that track,
so the two-track cap still holds. The orchestrator owns git, integration, verification and the browser; builders
own only their files.

Contents: when a swarm fits; 1. prepare the base; 2. split by file ownership; 3. create the worktrees; 4. write the
briefs; 5. while builders run; 6. merge; 7. finish the integration.

## When a swarm fits

Use it only when the user asks for parallel builders, or the work is a prototype or polish pass behind a flag and the
user is away and has said parallel work is fine. The default is still to build directly.

| Fits | Does not fit |
| --- | --- |
| A prototype or polish pass behind a flag | Work in a risk class of the main skill's review risk rule |
| Work that splits by screen or module into whole files that do not overlap | Work where one slice needs another's unmerged output |
| Thin tests by the user's choice | |

**What it trades.** A swarm produces a large diff quickly, and the speed comes from what is skipped: far fewer tests
than a ticket-by-ticket build, and one review at the end instead of one per ticket. Say this in the PR. It also costs
tokens: each builder is a separate context, and Anthropic measured multi-agent runs at about 15 times the tokens of a
chat. A design pass and a UI audit after the build will find many items, so plan a polish round: a swarm gives breadth,
not finish.

Claude Code's built-in options do not fit this shape. `/batch` opens one PR per unit, and agent teams are built for
teammates that message each other. A swarm needs one integration branch and builders that only report back.

## 1. Prepare the base

1. Create the integration branch in a clean worktree from a fresh `origin/main`, as the main skill's Start step says.
   Run the MARVEL health preflight there before the first commit. Commit the base, then record its sha once:
   `base=$(git rev-parse HEAD)`. Builders branch from that sha.
2. Write the shared modules first and commit them: anything two slices would otherwise build separately (a drawer
   shell, a filter component, a hook, a URL-state helper). Builders adopt one version instead of inventing three.
3. Give each unbuilt screen a stub file, so each builder owns whole files from the start.

## 2. Split by file ownership

- Split by files, not by feature. Each builder owns whole files, with their co-located tests. List them in the slice
  brief.
- Confirm the sets are disjoint. Put each slice's paths in `.autonomous/swarm/slice-<name>.txt` and run
  `sort .autonomous/swarm/slice-*.txt | uniq -d` (no output means disjoint). Then check imports across slices, once
  per slice: `grep -lE '<the other slices folder or file names, joined by |>' $(cat .autonomous/swarm/slice-<name>.txt)`.
- Confirm how each screen is gated by the flag, and grep the importers of each owned file. A file that is also
  rendered outside the flag changes what every user sees: make it read-only or take it out of scope.
- Name the read-only files in the common brief: barrels, generated files, `package.json`, lockfiles, migrations,
  shared hooks and modules from step 1, and anything rendered outside the flag.
- Shared files every builder must touch get a per-builder rule, and the orchestrator unions them at merge:
  - A translation file, such as `apps/<app>/locales/en.json`: list the key paths each slice's screens read in its slice brief, and run the
    same `uniq -d` check on them. Keys more than one slice reads, such as `common`, are read-only.
  - A types `index.ts` (one export line), an API schema registry (own register lines), a queries `index.ts`, a router
    that includes sub-routers.

  Additions go mid-list or mid-object, not as the last entry: when two builders both append the last key of a JSON
  object, a union merge drops the comma between them.

Three builders is the practical ceiling. With more, the bottleneck moves to the orchestrator's merging and review.

## 3. Create the worktrees

Use plain `git worktree add` from the base sha. Claude Code's agent worktree isolation does create a real worktree, but
`marvel/tools/hooks/scripts/agent-worktree.sh` branches it from `origin/main`, so the builder would not see the local
base commit or the shared modules from step 1.

```bash
wt=<absolute path>/<name>      # absolute; a relative path nests inside the current worktree
git worktree add "$wt" -b <slice-branch> "$base"
```

- Install dependencies in each worktree, and build any generated types or declarations the slice's typecheck needs,
  before the builder starts. Install only what the slice uses.
- Reuse a finished worktree for the next slice: `git -C "$wt" checkout -B <new-branch> <sha>`. Dependencies stay
  installed.

Retest any environment claim, a memory included, before designing around it: the problem it describes may already be
fixed.

## 4. Write the briefs

One common brief plus one slice brief per builder, written to `.autonomous/swarm/` in the orchestrator's worktree
(keep it out of git) and passed by absolute path.

**Common brief:**

- What the product is, the flag it sits behind, the base sha and the patterns to read (not edit).
- Hard rules: no git (no commit, stage, branch, stash, reset, push); owned files only; no backend unless the slice
  says so; no dev server, no browser; no new tests unless the slice asks, but keep the co-located tests of owned
  files passing; no subagents; do not read `.env*` or call external services.
- Read-only files and the shared-file subtree rules from step 2.
- The shared modules from step 1 with their props, and the old patterns they replace.
- Repo code rules the reviewer will enforce (i18n keys, copy rules, file size, reuse first, let errors propagate).
- Verify commands, run from the worktree root, only on changed files. Write out the repository's exact command for each:
  - typecheck of the project;
  - lint of each changed source file;
  - format check of each changed file, shared files included;
  - any check of a shared file, such as translation validation;
  - the tests of the owned files.

  A full lint or test run is slow with several builders on one machine, so builders check only their files. The
  orchestrator runs the verify command on the merged tree.
- A fixed report format: per item fixed / partly / not done with the reason; files changed, created, deleted; i18n
  keys added, changed, deleted; changes needed in read-only files; owner decisions left alone; each verify command
  with its exit code.

**Slice brief:**

- Absolute worktree path and branch.
- Owned files and owned i18n subtrees.
- Findings with file and line, numbered so the report can answer per number.
- What is already done, so the builder does not redo it.
- What is out of scope and why.
- Owner decisions: leave them and list them in the report.

Spawn each builder as `autonomous-builder`, or `autonomous-builder-strong` when the slice carries real judgment. Give
it the absolute worktree path, the branch and both brief paths.
The builder reports its observed `pwd -P` and branch before editing.

## 5. While builders run

- Do not stage, commit, diff, snapshot or verify in a worktree while its builder is live. A builder can be in the
  middle of a mutation check, and a read taken then is wrong the moment it finishes.
- Run one dev server, from the orchestrator's worktree, plus the backend when the screens need real data. Builders never
  start one.
- Browser screenshots are heavy. When a UI audit is needed, give it to one agent so the screenshots stay out of the
  orchestrator's context.
- Send a confirmed amendment to the running builder rather than starting a new one.

## 6. Merge

For each finished builder, in turn:

1. Confirm the builder has stopped and will not be messaged again. Read its final result text: "completed" is not
   proof the tree is at rest.
2. Read the diff in its worktree (`git -C "$wt" diff "$base"`): only owned files changed, nothing outside the shared
   subtrees, no leftover mutation lines (`if False`, `if (false)`, `# MUTATION`).
3. Check its reported verify commands by the main skill's rule, "Re-running a builder's command". Step 7 runs the
   checks again on the merged tree, because the merge changes the tree.
4. Commit in the worktree with a message in the repository's format, then merge into the integration branch
   from the orchestrator's worktree: `git merge --no-ff <slice-branch>`. These are local merges that build the
   integration branch; the main skill's rule against merging covers PRs, not these.
5. Resolve conflicts:
   - Shared source files: keep both sides with a union merge, then check the result parses and compiles.

     ```zsh
     f=apps/site/locales/en.json
     git merge-file -p --union =(git show :2:$f) =(git show :1:$f) =(git show :3:$f) > $f
     jq . $f > /dev/null
     ```

   - Generated files (an exported API schema, generated client models): `git checkout --ours <file>`, then regenerate
     after the merge.
6. Regenerate and rebuild: the schema export and client regeneration if a contract changed, then the generated types or
   declarations, or the typecheck misses the new types. Run any new migration locally.
7. Verify the merged tree before the next merge, one at a time: the typecheck, any shared-file check, the slice's
   filtered tests, and lint for the other projects it touched. A failure here goes back to that slice's builder.

## 7. Finish the integration

- Do the cross-slice items yourself: anything that touches two builders' files, and the read-only-file changes the
  reports asked for.
- Check each screen in the browser with real data.
- Run the polish round: a design pass and a UI audit, then a second, smaller swarm or direct fixes.
- Remove finished worktrees with `git worktree remove "$wt"` and delete their slice branches.

Before the PR, ask the user whether to squash the merge history into reviewable commits. Then continue the main
skill's stages from verify: the verify command on the integration tree, the scope checkpoint, commit and PR. No slice
was reviewed on its own, so a review the user asks for covers the whole integration diff.
