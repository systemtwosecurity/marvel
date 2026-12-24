# Browse Pack Lessons

View lessons in a specific MARVEL pack or search across all packs.

## Usage

```
/marvel-lessons <pack-name>
/marvel-lessons --search <query>
/marvel-lessons --all
```

**Examples:**
```
/marvel-lessons http-api
/marvel-lessons test-design
/marvel-lessons --search timeout
/marvel-lessons --all
```

---

## Instructions

### Mode 1: View Pack Lessons

When invoked with a pack name (`/marvel-lessons <pack-name>`):

1. Read `marvel/packs/{pack-name}/lessons.jsonl`
2. Parse each line as a JSON lesson
3. Display in readable format

```markdown
## Lessons: {pack-name}

**Pack**: `{pack-name}`
**Total Lessons**: {count}
**Last Updated**: {most recent lesson timestamp}

---

### 1. {lesson.title}

**Category**: {category}
**Added**: {timestamp formatted}
**From Run**: `{run_id}`

**Description**:
{description}

**Actionable**:
> {actionable}

{if context.files_affected}
**Files**: {files_affected joined}
{end if}

---

### 2. {next lesson}...
```

### Mode 2: Search Across Packs

When invoked with `--search <query>`:

1. Scan all packs in `marvel/packs/`
2. Search lesson titles, descriptions, and actionables for the query
3. Display matching lessons grouped by pack

```markdown
## Lesson Search: "{query}"

Found **{total}** lesson(s) matching "{query}"

---

### http-api ({count} matches)

**1. {lesson.title}**
> {actionable with query highlighted}

---

### test-design ({count} matches)

**1. {lesson.title}**
> {actionable with query highlighted}

---

*Searched {n} packs, {total lessons} lessons*
```

### Mode 3: List All Lessons

When invoked with `--all`:

1. Load all packs
2. Display summary of all lessons across all packs

```markdown
## All MARVEL Lessons

**Total**: {total lessons} lessons across {pack count} packs

---

### By Pack

| Pack | Lessons | Last Updated |
|------|---------|--------------|
| http-api | {count} | {date} |
| test-design | {count} | {date} |
| ... | ... | ... |

### By Category

| Category | Lessons |
|----------|---------|
| pattern | {count} |
| issue | {count} |
| implementation | {count} |
| ... | ... |

### Recent Additions (last 10)

| Date | Pack | Title |
|------|------|-------|
| {date} | {pack} | {title} |
| ... | ... | ... |

---

*Use `/marvel-lessons <pack>` to see lessons in a specific pack*
```

### Error Handling

If pack doesn't exist:
```markdown
## Lessons: {pack-name}

**Pack not found**: `{pack-name}`

Available packs:
- http-api
- test-design
- schema-changes
- ...

Use `/marvel-packs` to see all packs with descriptions.
```

If pack has no lessons:
```markdown
## Lessons: {pack-name}

**Pack**: `{pack-name}`
**Total Lessons**: 0

This pack has no lessons yet.

Lessons are added through:
- `/marvel-reflect` - Promoting corrections from sessions
- `/marvel-teach` - Adding a lesson directly, after the conflict check
```

If search has no results:
```markdown
## Lesson Search: "{query}"

**No lessons found** matching "{query}"

Try:
- A different search term
- `/marvel-lessons --all` to see all lessons
- `/marvel-packs` to see pack descriptions
```

---

## Lesson File Format

Lessons are stored in `marvel/packs/{pack}/lessons.jsonl` as newline-delimited JSON:

```json
{
  "timestamp": "2026-01-21T14:30:00Z",
  "run_id": "main--20260121-143000-abc1",
  "category": "implementation",
  "title": "Set a timeout on every outbound HTTP call",
  "description": "An HTTP client without a timeout holds its request open for as long as the remote server stays silent, so one slow dependency can use up every worker",
  "actionable": "Pass an explicit timeout to every outbound HTTP call, and handle the timeout error where the call is made",
  "context": {
    "files_affected": ["services/api/**/*.client.ts"],
    "confidence_after": 0.9
  }
}
```

---

## Notes

- This is a read-only browsing command
- Lessons are sorted by timestamp (most recent first) by default
- Search is case-insensitive
- Use this to understand what MARVEL knows about a domain
