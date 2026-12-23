# MARVEL Discipline Pack

Rules for how an agent conducts itself while it runs MARVEL workflows such as `/marvel-build`, `/marvel-review`,
`/marvel-plan` and `marvel-autonomous-work`. They are about process, not about the code the agent writes.

## What it covers

- **Completion.** `/goal` decides when multi-turn work is done. MARVEL's Stop hook only shows nudges.
- **Approvals.** Routine read-only commands run without asking the user.
- **Reviews and reports.** A review names every file it inspected, and a baseline is checked before it is called one.
- **Proportion.** Review, verification and delegation match the risk and size of the work.
- **Delegation.** Builder agents produce a verified diff; the orchestrator owns branches, commits and pull requests.
- **Learning.** Corrections become pack lessons through `/marvel-reflect`.

## When its lessons are injected

The pack's `inject_policy` is `session`, so its lessons arrive at session start and never on an edit. Up to five of them,
the highest ranked, are stated in full. The remaining lessons with `scope: "universal"` are listed by their situation
trigger, and the agent fetches the full text with `marvel_search_lessons` when the trigger matches. A lesson that is
neither in the top five nor universal is not delivered at session start, so give a new lesson `scope: "universal"`.

Every lesson here costs context in every session. Keep the pack small, and put lessons about MARVEL's own code in
`marvel-internals`.

## Adding to it

- `/marvel-teach` adds one lesson directly and keeps it valid against the schema.
- `/marvel-reflect` promotes the corrections captured during a session.

`guardrails.md` holds the same rules, with more explanation, for a human reader.
