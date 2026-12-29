# claude-code

Lessons for an agent that works inside Claude Code. They cover the places where the tool's behaviour, or the habits of a
long session, lead to a wrong result that looks right.

## What it covers

- Subagents: naming, model and effort choice, how many to start
- Skills, output styles and agent files: where each reaches, and how shell blocks in them run
- Shell calls: multi-line edits, background jobs, commits chained with pushes
- Pull requests: editing a description, stacked branches, squashing, replies to reviewers
- Reports: status, existence and CI answers that come from a lookup rather than from memory

## When its lessons are injected

- Most lessons have a situation trigger. The session context lists the trigger line, and the agent fetches the lesson
  when the moment arrives.
- Some also have a command or content trigger, and are injected before a matching Bash call or edit.
- The lessons about writing agents, skills, output styles and `CLAUDE.md` are injected when one of those files is edited.

The pack has no file filter of its own, because its lessons do not belong to one language.

## Adding to it

- `/marvel-teach` adds a lesson you state directly.
- `/marvel-reflect` turns corrections from a session into lessons.

Record behaviour that holds across Claude Code releases. Leave out tool inventories, token counts and version numbers:
they change without notice. `guardrails.md` holds the same rules for a human reader.
