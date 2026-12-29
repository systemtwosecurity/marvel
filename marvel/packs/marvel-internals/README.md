# marvel-internals

Engineering lessons about the code that implements MARVEL: hook entrypoints and their shell wrappers, the pack loader's
gates and ranking, run ownership, locks and atomic file writes, and the daemon.

## When its lessons are injected

The pack uses `inject_policy: "relevance"` and applies to files under `marvel/tools/hooks/`. Its lessons arrive when an
agent is about to edit that code. The daemon lesson is narrower and arrives only for daemon files. If you never change
MARVEL's own code, you will not see this pack in a session, but `marvel_search_lessons` can still find its lessons.

## Which pack a lesson belongs in

- **`marvel-internals`**: how MARVEL's own code must be written. Examples are concurrency, lifecycle, the order of gates
  and signals, and wrapper behaviour.
- **`marvel-discipline`**: how an agent should behave while it runs a MARVEL workflow. Examples are completion, permission
  prompts, review quality and honest task status.

The split matters because `marvel-discipline` is a `session` pack. A session pack is delivered at session start and is
left out of per-edit injection, so a lesson about one kind of file does not belong there.

## Adding to it

- `/marvel-teach` adds a lesson directly.
- `/marvel-reflect` reviews the corrections captured in a session and offers to promote them to lessons.

Write the title as a short rule, the description as the general reason, and the actionable as an instruction to an
agent. Set `applies_to` on the lesson when it concerns only some of the files the pack covers. The rules in prose are in
[guardrails.md](guardrails.md).
