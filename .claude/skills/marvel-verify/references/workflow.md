# Run MARVEL Verification

Run verification targets and report the results.

## Usage

```
/marvel-verify
```

Run this after `/marvel-build` is complete, and again after any later edit.

---

## The verify stage

### Your Responsibilities

1. **Run the verify command**
   - Run the one command under Verification Commands. It chooses which checks to run
   - Add a check by name when the **Verification** field of the ticket's Agent notes asks for one the change does
     not bring up by itself
   - Run any other check that field names, such as a build, a browser run or an end-to-end run, after it

2. **Capture Results**
   - Copy the requested command, executed command, exit code and output tail the command prints for each check
   - Identify which check failed (if any)

3. **Handle Failures**
   - If verification fails, analyze root cause
   - Propose concrete fixes
   - Go back to the build stage if needed

### Verification Commands

Run the verify command from the repository root:

```bash
marvel/tools/hooks/scripts/marvel verify </dev/null
```

The checks are the commands listed under `verify.commands` in `marvel/repo.json`, run one at a time in that order. A
command without `files` always runs. One with `files` runs only when the change touched a file those globs match. The
change is the diff against the merge base with the base branch (`baseBranch` in the same file), plus uncommitted and
untracked files. A repository can replace this with a planner of its own; its conventions file then says what runs.

For each check it prints the requested command, the executed command, the exit code and the end of the output.

- To add a check the change does not bring up, give its `name` after `verify`. No argument leaves a check out.
- A check with nothing to run on is reported as skipped. Say so in your report.
- `no checks are configured` with exit code 1 means `verify.commands` is empty, so nothing was verified. Do not report
  the change as verified. Propose the commands this repository's own scripts and CI use, and add them once the user
  agrees.
- Exit code 1 with "is not one of the checks" means the name after `verify` is not in the list. The message shows the
  names that are.
- After merging the base branch into yours, run verify again: the receipt names the tree.
- Exit code 0 means every check that ran passed and a receipt for the verified files was written under the git
  directory. Any edit after that needs a new run.
- When a check fails, fix the cause and run the verify command again. Do not run a narrower command in its place.

### Reference Files

- The **Verification** field of the ticket's Agent notes, which the light `marvel-plan` writes

### After verification

An orchestrator that delegated the build decides whether to repeat a builder's passing command by the rule in
`marvel-autonomous-work`, "Re-running a builder's command".

Next: `marvel-review` when the review risk rule in `marvel-autonomous-work` requires a local review, otherwise
`marvel-commit`. The stage order is in `tools/agent-skills/stages.json`.
