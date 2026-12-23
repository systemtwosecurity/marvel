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
   - Run the one command under Verification Commands. It chooses the projects and the targets
   - Add a project by name when the **Verification** field of the ticket's Agent notes asks for one the change does
     not touch
   - Run any other check that field names, such as a build, a browser run or an end-to-end run, after it

2. **Capture Results**
   - Copy the requested command, executed command, exit code and output tail the command prints for each task
   - Identify which task failed (if any)

3. **Handle Failures**
   - If verification fails, analyze root cause
   - Propose concrete fixes
   - Go back to the build stage if needed

### Verification Commands

Run the verify command from the repository root:

```bash
marvel/tools/hooks/scripts/marvel verify </dev/null
```

It checks what the change touched: the diff against the merge base with `origin/main`, plus uncommitted and untracked
files. One task at a time, it runs:

- the repository's lint and format checks over the changed files, without fixing;
- for each project that owns a changed file (its own files, not a project that depends on it; CI covers those), its
  type check and the tests the change can reach. When it cannot work out which tests those are, the suite runs whole
  and the output says so.

For each task it prints the requested command, the executed command, the exit code and the end of the output.

- To add a project the change does not touch, name it after `verify`: it runs that project's lint, typecheck and test
  targets whole. No argument removes a project.
- A project with no target for a check is reported as skipped. Say so in your report.
- After merging `main` into the branch, run verify again: the receipt names the tree.
- Exit code 0 means every task passed and a receipt for the verified files was written under the git directory. Any
  edit after that needs a new run.
- When a task fails, fix the cause and run the verify command again. Do not run a narrower command in its place.

### Reference Files

- The **Verification** field of the ticket's Agent notes, which the light `marvel-plan` writes

### After verification

An orchestrator that delegated the build decides whether to repeat a builder's passing command by the rule in
`marvel-autonomous-work`, "Re-running a builder's command".

Next: `marvel-review` when the review risk rule in `marvel-autonomous-work` requires a local review, otherwise
`marvel-commit`. The stage order is in `tools/agent-skills/stages.json`.
