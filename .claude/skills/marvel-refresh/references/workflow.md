# Force Reload MARVEL Packs

Force MARVEL to reload all packs from disk, picking up any external changes.

## Usage

```
/marvel-refresh
```

---

## Instructions

When this command is invoked, clear the pack cache and reload all packs from disk.

### Step 1: Clear Pack Cache

The pack cache is in-memory in the hooks process. To clear it, we need to signal the hooks to reload.

Since hooks run as separate processes, the cache is automatically refreshed based on file modification times. However, you can force a full reload by:

1. Reading all pack directories to verify they exist
2. Reporting what changed since session start

### Step 2: Scan for Changes

1. Read `run.json` to get `packVersions` from session start
2. Scan `marvel/packs/` directory
3. For each pack, compute current hash of `pack.json` + `lessons.jsonl`
4. Compare to stored version

### Step 3: Display Results

```markdown
## MARVEL Pack Refresh

**Scanned**: {n} packs in `marvel/packs/`

### Changes Detected

| Pack | Status | Details |
|------|--------|---------|
| {packName} | **Updated** | +{n} lessons since session start |
| {packName} | **Updated** | pack.json modified |
| {packName} | **New** | Added during this session |
| {packName} | Unchanged | No changes |

### Summary

- **{updated}** pack(s) with changes
- **{new}** new pack(s) added
- **{unchanged}** unchanged

Changes will be picked up automatically on next file edit.
The pack cache uses file modification times to detect changes.

---

*Run `/marvel-packs` to see all packs and their lessons.*
```

### How Pack Caching Works

MARVEL uses mtime-based cache invalidation:

1. When a pack is loaded, we store the modification time of `pack.json` and `lessons.jsonl`
2. On subsequent loads, we check if mtimes have changed
3. If changed, the pack is reloaded from disk automatically

This means:
- **Adding lessons via `/marvel-reflect`**: Automatically picked up (cache is cleared)
- **External edits to pack files**: Automatically picked up (mtime changes)
- **No manual refresh needed** in most cases

### When to Use This Command

Use `/marvel-refresh` when:
- You manually edited pack files and want to verify changes
- You pulled changes that modified packs
- You want to see what's changed since session start
- Debugging unexpected lesson injection behavior

### Error Handling

If packs directory doesn't exist:
```markdown
## MARVEL Pack Refresh

**Error**: Pack directory not found at `marvel/packs/`

This shouldn't happen in a properly configured MARVEL project.
Check that you're in the correct project directory.
```

If no packs found:
```markdown
## MARVEL Pack Refresh

**Warning**: No packs found in `marvel/packs/`

MARVEL works best with at least one pack. Consider creating packs for your project's domains.

See `marvel/packs/_pack.schema.json` and `marvel/packs/_lesson.schema.json` for the pack structure.
```

---

## Notes

- This is primarily a diagnostic/verification command
- Pack changes are usually picked up automatically
- Safe to run anytime - doesn't modify any pack data
- Useful after git pull/merge that touched pack files
