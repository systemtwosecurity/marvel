# Review and Promote Session Guidance

Review captured guidance from this session and optionally promote corrections to permanent lessons in MARVEL packs.

## Usage

```
/marvel-reflect
```

---

## When to run, and where the lessons go

Reflect is the last stage of the delivery order in `tools/agent-skills/stages.json`. Run it after the pull request of
the work merges. Put the promoted lessons, and any ADR change they bring, on a fresh branch from `origin/main` and open
their own pull request. Never add them to the pull request of the work they came from: the triage stage has the same
rule (`marvel-pr-triage/references/watch-loop.md`, step 2), because a pack, skill or doc edit in a work PR is new review
surface for every later round.

A person can run `/marvel-reflect` alone at any time. The lessons still go in their own pull request.

---

## Note: Corrections Are Captured Automatically

The UserPromptSubmit hook automatically captures corrections and guidance during normal work. Use `/marvel-reflect` to:

- Review pending corrections from the current session
- Promote valuable corrections to permanent pack lessons
- Skip corrections that aren't generalizable

---

## Instructions

When this command is invoked, analyze the captured guidance from the current session and help the user decide which corrections should become permanent lessons.

### Step 1: Locate and Read Guidance

1. Find this session's run directory. Each session owns its own run, so the newest run may belong to another
   session; match on `sessionId` instead:
   `grep -l "\"sessionId\": \"${CLAUDE_CODE_SESSION_ID:-$CODEX_THREAD_ID}\"" marvel/runs/*/run.json`
2. Read `guidance.jsonl` to get all captured guidance
3. Filter for entries with `type: "correction"` and `reflectionStatus: "pending"`
4. Find domain lesson candidates by running:
   ```bash
   marvel/tools/hooks/scripts/marvel promote
   ```
   This returns a markdown `systemMessage` block listing domain lesson candidates. MARVEL learns no permission rules, so there are no security candidates: `marvel/security/allowlist.json` changes only by a reviewed PR.
5. Surface pending corrections captured in OTHER worktrees on this machine by running:
   ```bash
   marvel/tools/hooks/scripts/marvel promote --all-worktrees
   ```
   This additionally scans every registered git worktree (via `git worktree list --porcelain`) — run stores and `guidance-archive.jsonl` both for untriaged corrections from the last 30 days. It is machine-local: run dirs are gitignored, so only worktrees on this machine are visible. Review these candidates alongside the current run's.

### Step 2: Group and Analyze Corrections

Group corrections by category. For each group:
- Count how many corrections are in this category
- Extract the common theme
- Generate a suggested lesson title and actionable

### Step 3: Display Reflection Interface

```markdown
## MARVEL Reflection

You have **{total}** pending correction(s) from this session.

---

### 1. {category} ({count} correction{s})

**Corrections:**
- "{correction1 content truncated to 80 chars}"
- "{correction2 content truncated to 80 chars}"

**Suggested Lesson:**
- **Title**: {generated title based on corrections}
- **Actionable**: {generated actionable guidance}
- **Pack**: `{category}` (or closest match)

**Options:**
- `promote` - Add this lesson to the pack
- `edit` - Modify the lesson before adding
- `skip` - Don't save this (not generalizable)

---

### 2. {next category}...

---

## Quick Actions

- Say `promote all` to add all suggested lessons (domain only)
- Say `skip all` to dismiss all without saving
- Say `promote 1, 3` to add specific lessons by number
- Say `edit 2` to modify a specific lesson before adding
```

### Step 4: Handle User Response

Based on user response:

For a promoted correction that changes an architectural decision, or a skipped correction with a load-bearing reason,
read the index of the repository's decision records (ADRs), check for an existing ADR and evaluate the decision against
the three tests in `.claude/skills/marvel-domain-modeling/ADR-FORMAT.md`.

If all three gates pass, offer to revise or supersede the existing ADR, or create one if none exists. Preserve the
history when a decision changes. Use `.claude/skills/marvel-domain-modeling/ADR-FORMAT.md` for format and placement:

```markdown
This decision looks worth recording. Want me to {create an ADR / revise or supersede the existing ADR}?

**Draft ADR:** {short title summarizing the decision}
{1-3 sentences: what was considered, what was decided, and why}
```

If any gate fails, skip the ADR offer. Ephemeral reasons ("not worth it right now") and self-evident ones don't need ADRs.

**For "promote" or "promote all":**
1. Take the lessons to promote one at a time, so each is checked against the rows appended before it. Write its row
   (the JSON below, on one line) to a scratch file and check it against the lessons of every pack before appending it:
```bash
marvel/tools/hooks/scripts/marvel conflicts --file {scratch file} </dev/null
```
   - Exit 0: no conflict; append it.
   - Exit 1: it names the existing lesson (pack, title, id) the new one contradicts or supersedes, the verdict, and the
     four ways to resolve it. Show the user that output and append nothing until they choose one: scope both lessons so
     each applies to its own case, update the old lesson, retire the old lesson, or drop the new one. Then make the
     change they chose.
   - Exit 2: the check did not run (no `claude` CLI, or the classifier gave no usable verdict). Tell the user it is
     unchecked and why, and append only if they say to.

   Append each row that is kept (exit 0, a resolution that keeps the new lesson, or an unchecked row the user said to
   add) to `marvel/packs/{category}/lessons.jsonl` before checking the next one:
```json
{
  "timestamp": "{now ISO}",
  "run_id": "{current runId}",
  "category": "{category}",
  "title": "{lesson title}",
  "description": "{description from corrections}",
  "actionable": "{actionable guidance}",
  "context": {
    "files_affected": ["{files from guidance context}"],
    "confidence_after": 0.85
  }
}
```

2. For each row appended in step 1, and only those, update its guidance entries in `guidance.jsonl` to set
   `reflectionStatus: "promoted"` and `promotedTo: "{pack name}"`. A row that was dropped, or left unchecked and not
   added, keeps its guidance entries `pending`, so it comes back on the next run. For a correction promoted
   from ANOTHER worktree (surfaced by `promote --all-worktrees`), apply the same status update to the row in that
   worktree's own `guidance.jsonl`/`guidance-archive.jsonl` (the report names the source worktree): sibling stores
   are gitignored, so without the write-back the row resurfaces as pending on every cross-worktree run; the
   containment dedupe only covers promotions that quote the correction verbatim

3. Record the change, once for each pack you appended to, naming the pack the lesson went into. When the lesson answers
   a group in the stop proposals (the output of `marvel/tools/hooks/scripts/marvel proposals`), add
   `--rule {rule}` with the group's rule id exactly as the proposal lists it (for example `pre-push/typecheck`), so the
   next proposals list that group as handled. The command sends the pack name and the rule id only, prints nothing and
   always exits 0:
```bash
marvel/tools/hooks/scripts/marvel emit pack-change --source reflect --kind pack --name {pack} [--rule {rule}] </dev/null
```

4. Confirm, counting only the rows appended in step 1:
```markdown
**Promoted {n} lesson(s):**
- "{title}" → `{pack}/lessons.jsonl`
- ...

**Not promoted (still pending):** {each dropped or unchecked title, and why}

These lessons will be injected in future sessions when working on related files.
```

**For "edit {n}":**
Present the lesson details and ask for modifications:
```markdown
## Edit Lesson {n}

Current:
- **Title**: {title}
- **Actionable**: {actionable}
- **Pack**: {pack}

What would you like to change? You can:
- Provide a new title
- Provide new actionable text
- Change the target pack
- Or say "cancel" to go back
```

**For "skip" or "skip all":**
1. Update guidance entries to set `reflectionStatus: "rejected"`
2. Confirm:
```markdown
Skipped {n} correction(s). They won't be prompted again.
```

### Step 5: Update Run State

After reflection, update `run.json`:
- Set `lastReflectionAt` to current timestamp
- Update `pendingLessons` count

---

## Lesson Generation Guidelines

When generating lessons from corrections:

1. **Extract the "don't do X, do Y instead" pattern**
   - Correction: "No, use the shared date formatter not toLocaleString"
   - Lesson: "Use the shared date formatter for displayed dates, not toLocaleString"

2. **Make actionables specific and prescriptive**
   - Bad: "Consider using the right helper"
   - Good: "Always format dates shown to users with `formatDate` from the shared UI package"

3. **Match to existing pack categories**
   - If category matches a pack name, use that pack
   - If no match, suggest the closest pack in `marvel/packs/`

4. **Preserve user's exact words when meaningful**
   - The `source.userWords` field should capture the original correction verbatim

---

## Error Handling

If no pending corrections:
```markdown
## MARVEL Reflection

**No pending corrections to review.**

Corrections are captured when you provide feedback during the session.
Examples that trigger capture:
- "No, use X instead of Y"
- "Actually, we do it this way..."
- "Don't use that pattern"

Run `/marvel-status` to see session activity.
```

If pack doesn't exist for category:
```markdown
**Warning**: Pack `{category}` doesn't exist.

Options:
1. Create a new pack for this category
2. Add to a different existing pack: {list of packs}
3. Skip this lesson
```

---

## Notes

- This is an interactive command - it expects user responses
- Lessons are appended (never overwriting existing lessons)
- Original corrections are preserved in guidance.jsonl with updated status
- A person can run this command at any time; in the delivery order it runs after the merge
- Promotes transparency: user sees exactly what gets saved

Done when each correction is promoted, edited or skipped, any changed architectural decision has an ADR disposition,
and the promoted lessons are in their own pull request.

Next: none. Reflect is the last stage.
