# Commit and open the pull request

Commit the verified tree, push it, and open or refresh its pull request with a description that passes the
repository's description check, if it has one, on its first run.

## Usage

```
/marvel-commit
```

Run this after `/marvel-verify` passes and, when the review risk rule in `marvel-autonomous-work` required a local
review, after `/marvel-review`. Read the ticket's Agent notes for what the change must report; no repo spec file is
read.

The steps run in this order:

1. [Check before committing](#1-check-before-committing)
2. [Stage](#2-stage)
3. [Commit](#3-commit)
4. [Write the pull request description](#4-write-the-pull-request-description)
5. [Push and open the pull request](#5-push-and-open-the-pull-request)

[Refresh an existing pull request](#refresh-an-existing-pull-request) replaces step 5 when the branch already has one.
[The bug fix description](#the-bug-fix-description) adds to step 4 when the change is a bug fix.

---

## 1. Check before committing

- **Verified tree.** The verify command must have exited 0 on the files being committed, with no edit since. If
  anything changed, format the changed files with the repository's formatter and run it again. A lint or type error is
  fixed in the verify stage (`marvel-verify`), which names the failing task and line; this stage has no fix commands of
  its own.

  ```bash
  marvel/tools/hooks/scripts/marvel verify </dev/null
  ```

- **Health.** Run the MARVEL health preflight that `marvel-autonomous-work` defines under
  [Start and resume](../../marvel-autonomous-work/SKILL.md#start-and-resume), and repair or report a failure before
  committing.
- **Scope.** Run the [scope checkpoint](../../marvel-autonomous-work/references/scope-checkpoint.md) when the Stop hook
  surfaced a `pr-size` nudge, or when the diff holds work you cannot trace to the ticket.
- **Release note.** When the repository keeps release-note entries (a changelog or changeset file), add one when the
  change is user-facing. A change with no effect a user, API caller or operator can see needs none.
- **Ticket id.** Take the id from the ticket, for example `ABC-123`. Do not guess it from the branch name.

## 2. Stage

Stage the files of this work by name. Use `git add -A` only when the tree holds nothing else. Stage everything you
intend to commit before committing: a commit hook that formats staged files can set unstaged changes aside during the
commit and does not always restore a file it touched.

Lock files (for example `pnpm-lock.yaml`) are committed whenever a package manager command changed them. A CI install
from a frozen lock file fails when the file does not match. The rule against modifying lock files means not editing them
with Edit or Write; it does not mean leaving them out of the commit.

Check that no secret or credential file is staged.

## 3. Commit

Use a conventional commit, unless the repository's conventions say otherwise. The scope names the part of the repository
that changed, and the subject ends with the ticket id in parentheses:

```
feat(scope): brief summary of change (ABC-123)

- Implementation detail 1
- Implementation detail 2

Ticket: ABC-123

Generated with <current session runtime>

Co-Authored-By: <current session model> <appropriate email>
```

Replace the attribution placeholders with the current session's actual model and runtime. Use the co-author identity
your runtime gives; when it gives none, leave the trailer out and do not invent one.

| Type       | When to use                                |
| ---------- | ------------------------------------------ |
| `feat`     | New feature or capability                  |
| `fix`      | Bug fix                                    |
| `refactor` | Code restructuring without behavior change |
| `docs`     | Documentation only                         |
| `test`     | Adding or updating tests                   |
| `chore`    | Maintenance, dependencies                  |
| `perf`     | Performance improvement                    |

When the repository checks commit messages, use a type and scope its configuration accepts.

Pass the message through a heredoc so its line breaks survive:

```bash
git commit -m "$(cat <<'EOF'
feat(scope): summary (ABC-123)

- Detail 1

Ticket: ABC-123
EOF
)"
```

### When a hook stops or changes the commit

Never bypass a hook with `--no-verify`.

- **The hook rejected the commit.** `HEAD` did not move. Fix what the hook named (formatting with the
  repository's formatter, a rejected commit message by rewording it, anything else through the verify stage), stage the
  fix, and commit again.
- **The commit succeeded and a hook changed files.** Stage those files and make a new commit.

**A fix is always a new commit.** Never amend a commit and never force-push unless the user asks for it. This holds
before the first push and after it, for hook changes, review fixes and CI fixes alike.

## 4. Write the pull request description

The description is the repository's template, filled in. Read `.github/PULL_REQUEST_TEMPLATE.md` now, copy it to a
draft file outside the repository, and fill every section in the draft. Keep the template's headings and their order.
Do not write a description from memory or from another outline: the template changes, and its comments say what each
section needs. When the repository has no template, use the section names below as the headings and leave out a section
that does not apply.

```bash
DRAFT="$(mktemp -d)/pr-body.md"
cp .github/PULL_REQUEST_TEMPLATE.md "$DRAFT"
```

Fill the sections from the change and from the ticket's Agent notes, which say what the pull request must report:

- **Summary.** What the pull request does and why, with the ticket id.
- **Behavior Change.** Write it from the diff, in the form the template gives or else this one: a `**TL;DR:**` line,
  then one `**Before:**` and `**After:**` pair for each distinct change, in plain English about what a user, API
  caller or operator sees. Name no file or function. When nothing observable changes, write
  `No behavior change: <reason>.` with a real reason.
- **Risk and How to revert.** Write both from the diff, in the form the template gives. Name a revert step
  beyond reverting the pull request only when the diff needs one.
- **Type of Change, Testing and any checklist.** Tick the boxes that are true and leave the rest unticked. Under
  Testing, name the commands that ran and their result.
- **User-Perspective Verification.** Follow the template's instructions, or give numbered steps from an exact URL, route
  or command, with the expected result of each. When nothing is observable from outside, write "Not applicable" with a
  reason.

For a bug fix, fill the sections as [the bug fix description](#the-bug-fix-description) says.

Remove each instruction comment once its section is filled. Do not invent a URL, a resource identifier, a test result
or an outcome.

If your runtime's instructions give an attribution line for pull requests, end the draft with it. Otherwise add none.

For rendered UI changes, add before and after images when a reviewer needs them to judge the change. Visual evidence
complements the testing section; it does not prove nonvisual behavior.

Check the commit message and the draft against the repository's writing rules, if it has any, and keep every fact,
command, caveat and template section.

### Check the draft

When the repository checks pull request descriptions in CI and the check can run locally, run it on the draft. Fix what
it names and run it again. Do not open or refresh the pull request until it exits 0. The rules live in that check; this
skill keeps no copy of them. With no such check, read the draft once against the template instead.

## 5. Push and open the pull request

```bash
git push -u origin <branch>
gh pr view --json number,url 2>/dev/null
```

Let the push hook run. When the branch has no pull request, create one from the checked draft. The title is the commit
subject, ticket id included, which also lets a tracker that is connected to GitHub link the two:

```bash
gh pr create --title "feat(scope): summary (ABC-123)" --body-file "$DRAFT"
```

When the branch already has a pull request, follow the next section instead.

## Refresh an existing pull request

Refresh the description when the final behavior or the verification no longer matches it. This is the one rule for
changing a description that is already published:

1. Read the live description from GitHub.
2. Change only the lines that are wrong or missing, in that text.
3. Run the description check, if the repository has one, on the result.
4. Write the result back.

```bash
LIVE="$(mktemp -d)/live-body.md"
gh api "repos/{owner}/{repo}/pulls/<number>" --jq .body > "$LIVE"
# edit the target lines in "$LIVE", then run the description check on it
gh api --method PATCH "repos/{owner}/{repo}/pulls/<number>" -F "body=@$LIVE"
```

Never replace a published description with a draft written from scratch, whether through `gh pr edit --body-file`,
`gh pr edit --body` or the API. Other writers put text there that a new draft does not have: a reviewer's edit, visual
evidence, or a block that automation maintains, often between HTML comment markers. Such a block must be in the text you
write back, unchanged.

## The bug fix description

A change is a fix when the ticket is labelled as a bug or its Agent notes have an **Observed trigger** field, which
`marvel-fixbug` writes. The ticket usually already holds what the description needs: the Observed trigger, the
**Findings** (root cause, fix location, and the other sites fixed or left), the **Verification** result and the Steps to
Reproduce. Carry those into the description. Do not swap them for a generic example or rebuild them from the diff.

When this pull request fixes one of several bugs on a ticket, such as a follow-up found while fixing the first, the
trigger is the one this pull request answers, not the ticket's.

- **Summary.** The triggering input and where it was seen (an error report, a failing run, production data, a user
  report), the cause in one sentence, then the ticket id. When the bug is in a system the reader may not know, such as a
  scheduled job, a poller or a release step, say first in one or two sentences what it does and why it exists.
- **Behavior Change.** Use the observed trigger as the example in **Before**, and the same input in **After**. Add one
  pair for each distinct symptom the fix removes, not one per file touched. When people had a workaround, name it in
  **Before**.
- **Risk.** Who sees the corrected behavior, what else reads the code the fix changed, and how a wrong fix would show.
  Say what stays the same, such as the same resource, the same order or the same permissions. When the fix changes data
  already stored, name the rows that change on the next run.
- **How to revert.** Add the extra step when the fix has already corrected stored data: reverting the pull request does
  not restore it.
- **Type of Change.** Tick "Bug fix". Also tick "Breaking change" when callers must change.
- **Testing.** Name the regression test and say it fails without the fix. For a perf, CI, infrastructure or data fix,
  where such a test does not fit, give the re-run of the failing check on the real input instead: the plan, run or
  query, with its result before and after the fix. When the fix touches code that processes real data, give the replay
  command and rows changed. Write "implemented, not manually verified" for behavior you did not confirm by hand.
- **Same-shape sites.** Say in Summary which other sites with the same shape were fixed here and which were
  left, with the reason, as the ticket's Findings record them.
- **User-Perspective Verification.** Reuse the ticket's Steps to Reproduce, with the expected result after the fix.

## Before you finish

- [ ] The verify command exited 0 on the files that were pushed.
- [ ] The commit subject and the pull request title carry the ticket id.
- [ ] The description check, if the repository has one, exited 0 on the text that was published.
- [ ] No secret or sensitive data was committed.
- [ ] For a fix: the description carries the observed trigger, a Before that uses it, and the impact.

Keep the commit to the ticket's changes.

Done when the intended commit is pushed and its PR URL is returned to the caller.

Next: `marvel-pr-triage`. The stage order is in `tools/agent-skills/stages.json`.
