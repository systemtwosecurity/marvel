# Explain Last Injection Reasoning

Explain why MARVEL selected specific packs and lessons for the most recent file edit.

## Usage

```
/marvel-why
```

---

## Instructions

When this command is invoked, explain the relevance scoring that led to the last lesson injection.

### Step 1: Read Last Injection Data

1. Find the current run directory
2. Read `run.json` and extract the `lastInjection` field:
   ```json
   {
     "lastInjection": {
       "file": "/path/to/edited/file.ts",
       "packs": ["http-api", "service-patterns"],
       "relevanceScores": [
         { "packName": "http-api", "score": 45, "reasons": [...] },
         { "packName": "service-patterns", "score": 23, "reasons": [...] }
       ],
       "lessons": ["Validate request bodies at the boundary", "Set a timeout on every outbound call"]
     }
   }
   ```

### Step 2: Display Explanation

```markdown
## Why These Lessons?

**Last Edit**: `{file basename}`
**Full Path**: `{full file path}`

---

### Selected Packs

#### 1. {packName} (score: {score})

**Why this pack was selected:**
{for each reason in reasons}
- {reason}
{end for}

**Lessons injected from this pack:**
- {lesson1}
- {lesson2}
...

---

#### 2. {packName} (score: {score})
...

---

### Packs Considered but Not Selected

| Pack | Score | Why Not |
|------|-------|---------|
| {packName} | {score} | Score below threshold (10) |
| {packName} | {score} | Lower priority than top 3 |

---

### Relevance Scoring Weights

For reference, here's how relevance scores are calculated:

| Factor | Weight | Description |
|--------|--------|-------------|
| Sensitive path | +20 | File matches the pack's `sensitive_paths` |
| Path scope | +15 | File matches the pack's `applies_to` path scope (`code_paths`, `paths`, `path_globs`) |
| Lesson claim | +15 | One of the pack's lessons claims the file through `applies_to.paths` or an evidence `files_affected` file path |
| Extension match | +10 | File extension maps to the pack in `packs.extensionPacks` of `marvel/repo.json` |
| Reference path | +5 | File path contains a `references.code_paths` entry |
| Recent correction | +20 | Per correction in this domain in the last 30 minutes, at most 3 |
| Category keyword | +8 | Recent conversation mentions pack topics |
| Dependency boost | +3 | Per depended-on pack scoring 15 or more, for a pack already above 0 |

`applies_to.extensions` and the `applies_to` path scope are hard gates: a mismatch scores 0 and shows as
`Extension gate:` or `Path gate:` in the reasons. A `sensitive_paths` match or a lesson claim suppresses both gates, so
a pack's reach is its own scope plus every path its lessons claim. Corrections and keywords only add to a pack that
already has a file signal.

**Minimum score for injection**: 10. Packs with `inject_policy: 'always'` (or `'planning'` under
`/marvel-plan`), and a pack named `testing` on a file matching its extensions, are injected whatever their score and outside the
3-pack cap.

---

### Recent Corrections Boost

{if corrections boosted relevance}
The following recent corrections increased relevance:

| Correction | Category | Boost |
|------------|----------|-------|
| "{correction truncated}" | {category} | +{boost} |

{else}
No recent corrections boosted relevance for this edit.
{end if}
```

### Error Handling

If no last injection data:
```markdown
## Why These Lessons?

**No injection data available.**

Edit a file matching pack patterns and run `/marvel-why` again to see the reasoning.
```

If lastInjection exists but no packs were selected:
```markdown
## Why These Lessons?

**Last Edit**: `{file basename}`

**No lessons were injected** for this file.

Possible reasons:
- File path doesn't match any pack patterns
- No recent corrections in related categories
- All packs scored below the minimum threshold (10)

Run `/marvel-packs` to see what patterns each pack covers.
```

---

## Notes

- This is a read-only visibility command
- Helps engineers understand MARVEL's decision-making
- Useful for debugging why expected lessons weren't injected
- Data comes from `run.json` which is updated on each edit
