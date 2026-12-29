---
name: "marvel-refresh-pack"
description: "Walk every lesson in a pack and classify each as Keep, Update, Consolidate, Replace, or Delete. Per-lesson `[approve] [edit] [skip]`. Deletion uses git history as the archive — no `_archived/` directories."
disable-model-invocation: true
---
# Keep / Update / Consolidate / Replace / Delete sweep

Walk every lesson in a pack and classify each as Keep, Update, Consolidate, Replace, or Delete. Per-lesson `[approve] [edit] [skip]`. Deletion uses git history as the archive: no `_archived/` directories.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

## Instructions


Walk every lesson in a pack and classify each as Keep, Update, Consolidate, Replace, or Delete. Per-lesson `[approve] [edit] [skip]`. Deletion uses git history as the archive: no `_archived/` directories.

## Usage

```
/marvel-refresh-pack <pack-name>
```

Example: `/marvel-refresh-pack api-design`

## How this works

1. The MARVEL CLI emits a structured candidate report; for each lesson: hint (K/U/C/R/D), age, decay multiplier, duplicate detection, expiry status.
2. You (the assistant) read the report and present it to the user, then for each lesson you propose a final classification.
3. For each lesson, ask the user to confirm with one of: `keep`, `update`, `consolidate <#>`, `replace`, `delete`. Or `skip` to defer.
4. Apply approved decisions:
   - **Keep** → no change
   - **Update** → ask the user for new `description`/`actionable` text and edit the JSONL line in place; bump `last_validated_at` to now
   - **Consolidate** → merge two lessons into one; remove the consolidated source line
   - **Replace** → write a new lesson row, mark the old one with `valid_until: now`
   - **Delete** → remove the JSONL line outright

Deletion is a real `git rm`-equivalent edit. Commit each pack's changes as one logical commit so the change is auditable.

## Step 1: build the candidate report

Run the CLI and display the output:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel refresh-pack "<argument>"
```

The output is a Markdown table with one row per lesson. Use it verbatim as your starting point.

## Step 2: per-lesson dialogue

For each lesson the report flagged as anything other than **K**, walk the user through it:

1. Show the lesson's full body (title + description + actionable + age).
2. Show the hint and the reasoning the report gave.
3. If the lesson is a `consolidate` candidate, show the lesson it overlaps with.
4. Ask: `keep / update / consolidate / replace / delete / skip`.
5. Apply the decision via Edit on `marvel/packs/<pack>/lessons.jsonl`. An **update**, **consolidate** or **replace**
   writes new guidance, so first write the resulting row on one line to a scratch file and check it against the lessons
   of every pack: `marvel/tools/hooks/scripts/marvel conflicts --file <scratch-file> </dev/null`. The check leaves out an identical row, but compares against the
   lesson's own old version; a verdict that targets only that old version is the change you are making, not a conflict.
   - Exit 0: no conflict; write it.
   - Exit 1: it names the existing lesson (pack, title, id) the row contradicts or supersedes, the verdict, and
     the four ways to resolve it. Show the user that output and write nothing until they choose one: scope both
     lessons so each applies to its own case, update the old lesson, retire the old lesson, or drop the new one.
     Then make the change they chose.
   - Exit 2: the check did not run (no `claude` CLI, or the classifier gave no usable verdict). Tell the user it
     is unchecked and why, and write the row only if they say to.
   Keep, delete and skip write no guidance and need no check.

## Step 3: commit

When all decisions are applied, propose a single commit, in the repository's commit message format. For example:

```
refactor(marvel): refresh <pack> pack — Kn/Um/Cp/Rq/Dr lessons

- <one-liner per non-Keep decision>
```

Don't squash multiple packs into one commit: one pack per commit so reverts are surgical.

## Notes

- The classifier is conservative: prefer **Update** over **Delete** when in doubt.
- Don't auto-validate (`/marvel-validate`) lessons during a refresh; that's an explicit user action.
- If the report flags a duplicate but you find the duplicate is actually narrower (different scope), choose **keep** for both.
