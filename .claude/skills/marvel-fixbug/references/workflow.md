# MARVEL Bug Fix Workflow

The entry to the delivery order for a bug. This file holds the bug rules. `marvel-autonomous-work` runs the stages
(plan, build, verify, review when its risk rule calls for it, commit, triage, and reflect after the merge), so none of
their steps are repeated here.

## Usage

```
/marvel-fixbug <ticket-id-or-description>
```

**Examples:**

```
/marvel-fixbug ABC-123
/marvel-fixbug "pagination leaves user at bottom of page"
```

## 1. Find or create the ticket

The ticket is the spec; this workflow writes no spec file in the repository.

- Given a ticket id, fetch the ticket from the tracker.
- Given a description, search the tracker before creating anything, so no duplicate is filed.
- If no ticket exists, create one and label it as a bug. Assign its project by the repository's
  conventions, if it has any.

The ticket carries what a reviewer or QA needs to confirm the fix:

```markdown
## Problem
[What is broken, who is affected, and any error message or log line]

## Steps to Reproduce
1. Navigate to...
2. Click on...
3. Observe: [actual behavior]
4. Expected: [expected behavior]

## Test Instructions
After the fix is deployed:
- [ ] Test case 1
- [ ] Edge case
```

## 2. Name the triggering input, before any code is written

State in one line the real input that triggers this bug and where you saw it: the corpus, prod data, the ticket's
artifact, a failing test. Write it in the **Observed trigger** field of the ticket's Agent notes, where the plan stage
reads it. If you cannot name one, file the ticket and stop. Do not write the diff, even when the finding is real and
the fix is small.

A root cause identifies a value that _would_ break the code. It never establishes that the value occurs. Where the
data is available, "I did not check" is not the same as "unobserved": go look, with the repository's read-only
replay harnesses if it has any.

## 3. Hand the ticket to the orchestrator

Call `marvel-autonomous-work` with the ticket. Two bug rules bind its stages, so add them to the **Constraints** and
**Verification** fields of the ticket's Agent notes when the plan stage writes them.

**Fix the class, not the instance.** Before the fix is written, grep for every other site with the same shape and list
them. The bug you were handed is one instance of a pattern; a fix that lands on that instance alone leaves the rest of
the pattern shipping. Fix them all in this diff, or say in the ticket which ones you left and why. A one-file diff is a
valid outcome when the grep found one site. It is never the goal, and "keep the change small" is not a reason to leave
a known second instance broken.

**Replay against real data and report rows changed.** A green suite is not impact. When the fix touches code that
processes real, sampleable data (extractors, parsers, normalizers, classifiers, ranking, migrations), replay it against
a real corpus and report **rows changed**, not only tests passed. Zero rows changed means the fix answers an input
nobody has observed; say so, and consider a ticket instead of a diff.

Passing type-checks and tests is not the same as the feature working. Where you did not confirm behavior by hand,
write "implemented, not manually verified".

Before handing off, write the root cause, the fix location and the other sites fixed or left into the ticket's Agent
notes, under **Findings**. The commit stage reads Agent notes for what the PR reports, so they reach the PR
description.

Done when the bug has a ticket with reproduction steps and the triggering input is in its Agent notes.

Next: `marvel-autonomous-work`, with the ticket.
