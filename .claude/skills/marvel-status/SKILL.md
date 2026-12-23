---
name: 'marvel-status'
description:
  'Display the current MARVEL session status including run information, recent activity, hot packs, and /goal state.'
disable-model-invocation: true
---

# View MARVEL Session Status

Display the current MARVEL session status including run information, recent activity, hot packs, and `/goal` state. The
`/goal` section reports whether Claude Code's `/goal` is driving the session (active / inactive / none / unknown:
unknown if the transcript can't be located).

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as
invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Instructions

Display the current MARVEL session status including run information, recent activity, and hot packs.

## Usage

```
/marvel-status
```

---

## Instructions

Run this single command to get the full status report:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel query status
```

That's it - just run that one command and display its output directly to the user.

The CLI handles all the file reading and formatting internally for fast performance.
