# ADR Format

ADRs live in an ADR folder (`docs/adr/` unless the context keeps an older path) and use sequential numbering:
`0001-slug.md`, `0002-slug.md`, etc.

**Which `docs/adr/`**: a decision contained inside one context goes in that context's own directory (e.g.
`services/<context>/docs/adr/`); a decision that crosses contexts goes in the root `docs/adr/`. `GLOSSARY-MAP.md`
lists where each context lives.

**A context that already has an ADR folder keeps it**, even when the folder is not named `docs/adr/` (for example
a `decisions` folder). No ADR file moves. A context with no ADR folder creates `docs/adr/` under its own root,
lazily: only when the first ADR is needed.

**Ids**: a bare `ADR-NNNN` means the root `docs/adr/`. An ADR in any other folder is cited with its folder key, for
example `ordering/ADR-0007`, so `ADR-0003` is never ambiguous between folders.

## Template

```md
---
status: accepted
date: YYYY-MM-DD
---

# ADR-NNNN: Short title of the decision

Tickets: [optional links to related tickets]

Supersedes: [only when this ADR reverses another: its folder-qualified id, for example ordering/ADR-0003]

1 to 3 sentences: what the context is, what we decided and why.
```

An ADR can be a single paragraph: it records that a decision was made and why.

## Required frontmatter

- `status`: `proposed`, `accepted`, `deprecated` or `superseded by <id>`, optionally followed by a parenthesised dated
  note. A new ADR merges as `accepted`; a decision still under discussion is not an ADR yet.
- `date`: `YYYY-MM-DD`, the day the decision was made.

## Optional sections

Only include these when they add genuine value. Most ADRs won't need them.

- **Tickets**: links to the tickets that build the decision; `marvel-adr` writes them after `marvel-to-tickets` creates the tickets.
- **Considered options**: only when the rejected alternatives are worth remembering
- **Consequences**: only when non-obvious downstream effects need to be called out

## Revise or supersede

When a decision changes, find the ADR it touches first (read the ADR index, if the repository has one, then the
ADRs for the area).

- **Small revision**: edit the ADR in place and add a dated note to its status, for example
  `accepted (revised 2026-01-15: the cap is now 50)`. Never change the decision an accepted ADR records without a new
  date in its status.
- **Reversal**: write a new ADR and record the supersession on both, as an RFC records Obsoletes and Obsoleted by.
  - The new ADR gets a `Supersedes: <id>` field, under its status or in its frontmatter, and a `## Supersedes` section:
    what stands from the old ADR and is restated, and what is reversed. Restate what stands, so the old ADR is
    superseded whole and nobody has to read both to know the decision in force.
  - The old ADR's status becomes `superseded by <id>`, and it gets a `## Superseded by` section: the new ADR, the date,
    and what no longer holds. Leave the rest of the old ADR as it was written.
  - Both ADRs must exist and must name each other. Use a folder-qualified id or a link to the file.
  - An ADR that replaces only part of another is a revision of that ADR: edit it in place with a dated note, and do not
    use the field.
  - If `CLAUDE.md` points at the superseded ADR, update that pointer in the same change.

## Numbering

Scan the target ADR folder for the highest existing number and increment by one. Numbering is per-directory, so a
context's ADR numbers are independent of the root's. When a folder has older three-digit filenames alongside
four-digit ones, count them when finding the highest number, and write new files four-digit.

## When to offer an ADR

All three of these must be true:

1. **Hard to reverse**: the cost of changing your mind later is meaningful
2. **Surprising without context**: a future reader will look at the code and wonder "why on earth did they do it this
   way?"
3. **The result of a real trade-off**: there were genuine alternatives and you picked one for specific reasons

If a decision is easy to reverse, skip it: you'll just reverse it. If it's not surprising, nobody will wonder why. If
there was no real alternative, there's nothing to record beyond "we did the obvious thing."

### What qualifies

- **Architectural shape.** "We're using a monorepo." "The write model is event-sourced, the read model is projected into
  Postgres."
- **Integration patterns between contexts.** "Ordering and Billing communicate via domain events, not synchronous HTTP."
- **Technology choices that carry lock-in.** Database, message bus, auth provider, deployment target. Not every library:
  just the ones that would take a quarter to swap out.
- **Boundary and scope decisions.** "Customer data is owned by the Customer context; other contexts reference it by ID
  only." The explicit no-s are as valuable as the yes-s.
- **Deliberate deviations from the obvious path.** "We're using manual SQL instead of an ORM because X." Anything where
  a reasonable reader would assume the opposite. These stop the next engineer from "fixing" something that was
  deliberate.
- **Constraints not visible in the code.** "We can't use AWS because of compliance requirements." "Response times must
  be under 200ms because of the partner API contract."
- **Rejected alternatives when the rejection is non-obvious.** If you considered GraphQL and picked REST for subtle
  reasons, record it: otherwise someone will suggest GraphQL again in six months.
