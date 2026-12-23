# Teach MARVEL a Lesson Directly

Submit product knowledge, business rules, or engineering lessons directly to a MARVEL pack without going through the correction flow.

## Usage

```
/marvel-teach <pack-name>
```

**Examples:**

```
/marvel-teach billing
/marvel-teach api-conventions
/marvel-teach error-handling
```

---

## What This Command Does

This command lets any engineer directly contribute knowledge to MARVEL packs. Unlike the correction flow (which captures lessons from mistakes during sessions), `/marvel-teach` lets you proactively add knowledge you already have.

## Execution Steps

1. **Validate Pack Exists**
   - Check that `marvel/packs/<pack-name>/pack.json` exists
   - Read the pack's README.md to understand its scope
   - If the pack doesn't exist, list available packs and ask the user to choose

2. **Gather the Lesson**
   - Ask the user to describe the rule, constraint, or knowledge they want to teach
   - Ask for the actionable guidance (what should the engineer DO or NOT DO?)
   - Ask for related files or code paths (optional)

3. **Format as Lesson**
   - Generate a lesson object matching the `lessons.jsonl` format:
     ```json
     {
       "timestamp": "<ISO timestamp>",
       "run_id": "teach-<date>-<random>",
       "category": "<pack-name>",
       "title": "<concise title>",
       "description": "<what the rule is and why>",
       "actionable": "<what to DO or NOT DO>",
       "context": {
         "files_affected": ["<related paths>"],
         "acceptance_criteria": "<how to verify compliance>"
       }
     }
     ```

   - The template shows only the fields an author provides. The authoritative,
     complete field set — system-managed scoring/decay
     (`decay_half_life_days`, …) and the optional `applies_to`
     file/extension targeting — is defined in `marvel/packs/_lesson.schema.json`.
     Add `applies_to` when a lesson should inject only for matching files.

4. **Review and Confirm**
   - Show the formatted lesson to the user
   - Ask for confirmation before appending
   - Allow edits if the user wants to refine

5. **Check for Conflicts**
   - Write the confirmed lesson row on one line to a scratch file and check it against the lessons of every pack:
     `marvel/tools/hooks/scripts/marvel conflicts --file <scratch-file> </dev/null`
   - Exit 0: no conflict; go on to step 6.
   - Exit 1: it names the existing lesson (pack, title, id) the new one contradicts or supersedes, the verdict, and the
     four ways to resolve it. Show the user that output and append nothing until they choose one: scope both lessons so
     each applies to its own case, update the old lesson, retire the old lesson, or drop the new one. Make the change
     they chose; append in step 6 only if the choice keeps the new lesson.
   - Exit 2: the check did not run (no `claude` CLI, or the classifier gave no usable verdict). Tell the user it is
     unchecked and why, and append only if they say to.

6. **Append to Pack**
   - Append the lesson JSON to `marvel/packs/<pack-name>/lessons.jsonl`
   - Record the change. When the lesson answers a group in the stop proposals (the output of
     `marvel/tools/hooks/scripts/marvel proposals`), add `--rule <rule-id>` with the group's rule id exactly as the
     proposal lists it (for example `pre-push/typecheck`), so the next proposals list that group as handled. The command
     sends the pack name and the rule id only, prints nothing and always exits 0:
     `marvel/tools/hooks/scripts/marvel emit pack-change --source teach --kind pack --name <pack-name> [--rule <rule-id>] </dev/null`
   - Confirm success and show the lesson count for the pack

## Important Notes

- Lessons added via `/marvel-teach` use `run_id: "teach-<date>-<random>"` to distinguish them from correction-derived lessons
- The lesson should be specific and actionable, not vague guidance
- If the knowledge spans multiple packs, run `/marvel-teach` for each relevant pack
- Product knowledge (feature availability, business constraints) should go in the pack that covers the product, if the repository has one
