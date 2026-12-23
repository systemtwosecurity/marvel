# Extract Lessons from PR Reviews

Extract actionable lessons from PR review comments and propose them for addition to MARVEL packs.

## Usage

```
/marvel-from-review <pr-number>
```

**Examples:**

```
/marvel-from-review 123
/marvel-from-review 456
```

---

## What This Command Does

PR reviews contain valuable feedback that often repeats across PRs. This command reads review comments from a GitHub PR, identifies actionable feedback, and proposes MARVEL lessons so the same feedback doesn't need to be given twice.

## Execution Steps

1. **Fetch PR Review Comments**
   - Run `gh pr view <pr-number> --json reviews,comments,title,body`
   - Run `gh api repos/{owner}/{repo}/pulls/<pr-number>/comments` for inline review comments
   - Parse all review comments (both general and inline)

2. **Identify Actionable Feedback**
   - Filter for comments that contain actionable guidance (not just "LGTM" or questions)
   - Look for patterns: corrections, suggestions, "should be", "don't", "always", "never", etc.
   - Group related comments (e.g., multiple comments about the same pattern)

3. **Classify Into Packs**
   - For each actionable comment, determine the best target pack among those in `marvel/packs/`. Each pack's
     `pack.json` states its description, its categories and the files it applies to
   - Use file paths from inline comments to help classify

4. **Propose Lessons**
   - Format each piece of feedback as a proposed lesson:
     ```json
     {
       "timestamp": "<ISO timestamp>",
       "run_id": "review-pr<number>-<date>",
       "category": "<pack-name>",
       "title": "<concise rule>",
       "description": "<what the reviewer said and why>",
       "actionable": "<what to do or not do>",
       "context": {
         "files_affected": ["<files from PR>"],
         "acceptance_criteria": "<how to verify>"
       }
     }
     ```

5. **Review and Approve**
   - Present all proposed lessons to the user
   - Let the user approve, edit, or reject each one
   - Take the approved lessons one at a time, so each is checked against the ones appended before it. Before
     appending one, write its row on one line to a scratch file and check it against the lessons
     of every pack: `marvel/tools/hooks/scripts/marvel conflicts --file <scratch-file> </dev/null`
     - Exit 0: no conflict; append it to the target pack's `lessons.jsonl`.
     - Exit 1: it names the existing lesson (pack, title, id) the new one contradicts or supersedes, the verdict, and the
       four ways to resolve it. Show the user that output and append nothing until they choose one: scope both lessons
       so each applies to its own case, update the old lesson, retire the old lesson, or drop the new one. Then make
       the change they chose.
     - Exit 2: the check did not run (no `claude` CLI, or the classifier gave no usable verdict). Tell the user it is
       unchecked and why, and append only if they say to.

6. **Summary**
   - Report how many lessons were added and to which packs
   - Suggest running `/marvel-refresh` if the user wants to use them immediately

## Important Notes

- Only extracts from review comments, not from the PR description or commit messages. For other sources,
  such as a ticket or a transcript, see the Workflow section of `SKILL.md`
- Lessons use `run_id: "review-pr<number>-<date>"` for traceability
- Requires `gh` CLI to be authenticated
- Duplicate detection: checks existing lessons in target pack before proposing; the conflict check in step 5 covers
  every pack
- Focus on recurring patterns, not one-off fixes
