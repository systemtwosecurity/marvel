---
name: marvel-architecture-docs
description:
  Write or update checked-in architecture documents. Use when documenting a system or changing its components, flows,
  data stores, ownership or boundaries, including when a code change makes an existing architecture document inaccurate.
---

# Architecture documents

Describe the system as built; put proposals and decision rationale in the decision records (ADRs) and link them under
Decisions. Use `marvel-domain-modeling` when recording an ADR.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Update the document with the code

Update the relevant document in the same PR when a change alters a documented component, flow, data store, boundary or
invariant. Create a document when a new system needs an architecture description and no existing document covers it.
Correct stale facts you verify; list anything you cannot verify under Known gaps rather than guessing.

Start from the repository's architecture template, if it has one. Keep Purpose, Context, Components, Flows, Data,
Decisions and Known gaps. Put an `Owner:` line and a `Last verified:` line under the title.
The author who knows the code owns the document; hand ownership off by editing its Owner line in a PR.

## Read and preserve both views

Read the whole Markdown file, including every agent block. The agent view is the complete Markdown; the human view is
the document with agent blocks removed. Everything outside a block appears in both views.

Agent blocks are optional. Put code-edit locations, verification commands and invariants there only when useful to an
agent. Put no system fact in an agent block that the human view lacks. Blocks are visible on GitHub and in diffs; they
are not private and must contain no secrets.

Use this exact marker, outside lists, fenced code blocks and other details elements:

```text
<details data-view="agent">
<summary>Agent view</summary>

[Agent-only working instructions.]

</details>
```

## Check and render before opening the PR

Run the repository's document check, if it has one, before opening the PR. Confirm by hand whatever it does not cover:

- `Owner:` contains one GitHub login.
- `Last verified:` is present; record the verification date and commit.
- Every cited repository path exists. Cite paths or areas, never line numbers.
- Each referenced local SVG exists.
- A Known gaps section records unverified claims and how to verify them, or says "None".

Do not bring unrelated documents up to this format as part of a code change. A passing check cannot establish that the
prose matches the code; verify the system facts yourself.

Render the human view with the repository's renderer, if it has one, and inspect the result; otherwise read the Markdown
with the agent blocks left out. Check that agent blocks are absent and that the human view contains every system fact.

Draw diagrams as Mermaid blocks in the Markdown. An SVG the document already has beside it stays, and a change may edit
it in place. Check the Mermaid steps against the Flows list after a change.
