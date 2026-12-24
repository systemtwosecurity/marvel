---
name: marvel-domain-modeling
description: Build and sharpen a project's domain model. Use when discussing codebase terminology, writing or editing a GLOSSARY.md, or recording or editing an ADR.
---

# Domain Modeling

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

This skill wraps an outside skill. Read [upstream/domain-modeling.md](./upstream/domain-modeling.md) first, in full: it is the method (challenge terms against the glossary, sharpen fuzzy language, test with concrete scenarios, check the code, update `GLOSSARY.md` inline, offer ADRs sparingly), kept unmodified from the source and commit in [upstream/manifest.json](./upstream/manifest.json). Then apply this file. Upstream holds except where "Where we override upstream" says otherwise. Never edit a file in `upstream/`: our text goes here.

The glossary format is upstream's, unchanged: [upstream/GLOSSARY-FORMAT.md](./upstream/GLOSSARY-FORMAT.md).

## Where we override upstream

- **File structure.** Upstream's "File structure" section describes a single-context repo first and creates `GLOSSARY.md` and `docs/adr/` lazily at the root. In a repo with several contexts, use "File structure with several contexts" below in its place.
- **ADR format.** [ADR-FORMAT.md](./ADR-FORMAT.md) in this folder replaces `upstream/ADR-FORMAT.md` whole. Ours keeps upstream's three tests and its list of what qualifies, and changes the template (required `status` and `date` frontmatter, a numbered title, a Tickets line), the folder and id rules, numbering, and how an ADR is revised or superseded. Upstream's "When a decision changes" section says to delete the old ADR when the code moves on, and upstream has no `status` frontmatter. Here an ADR is never deleted: a reversal sets the old ADR's status to `superseded by <id>` and the file stays. Do not read the upstream file for format.

## File structure with several contexts

A repo with a `GLOSSARY-MAP.md` at the root is **multi-context**. The map is the index: it lists each context, the `GLOSSARY.md` that holds its glossary, and the relationships between contexts. Read it first and work in the context you're actually in: never borrow a term across contexts without checking the map.

```
/
├── GLOSSARY-MAP.md                   ← index of contexts + their relationships
├── docs/adr/                         ← system-wide decisions
├── services/
│   ├── ordering/
│   │   ├── GLOSSARY.md
│   │   └── docs/adr/                 ← context-specific decisions
│   └── billing/GLOSSARY.md
```

Create files lazily: only when you have something to write. A brand-new context means a new `GLOSSARY.md` **and** a new row in `GLOSSARY-MAP.md`, including its relationships to existing contexts; a context that isn't on the map is invisible.

`docs/adr/` at the root holds decisions that cross contexts. A decision contained inside one context goes in that context's own `docs/adr/`.

## What we add during the session

- **Sharpen fuzzy language.** Watch for the terms the repository has already ruled on, for example `customer` vs account or `order` vs purchase. Check the glossary before inventing a synonym.
- **Cross-reference with code.** Also cross-reference MARVEL (`mcp__marvel__marvel_search_lessons`): a lesson that contradicts the term or decision under discussion is authoritative for this repo, and a conflict must be raised, not quietly resolved.
- **Update GLOSSARY.md inline.** Update the right `GLOSSARY.md`: the one for the context you are in, found through `GLOSSARY-MAP.md` when there is one.
- **Offer ADRs sparingly.** To record an ADR that passes the three tests, follow the
  [ADR workflow](../marvel-adr/references/workflow.md), which says when a decision is final and where its ADR and
  design record go. Use the format in [ADR-FORMAT.md](./ADR-FORMAT.md).
- **Superseding.** When an ADR supersedes an existing one, say so in the new ADR **and** mark the old one: a decommissioned decision left unmarked is how stale architecture keeps getting cited. If `CLAUDE.md` points at the ADR you superseded, update that pointer in the same change.
