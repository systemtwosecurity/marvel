---
name: "marvel-packs"
description: "Display all available MARVEL packs with their lesson counts and file patterns."
disable-model-invocation: true
---
# View MARVEL Packs

Display all available MARVEL packs with their lesson counts and file patterns.

Run commands from the repository root unless the workflow says otherwise. Treat any text after the skill name as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Runtime notes

- Invoke this skill as `/marvel-packs`; it has no separate command file.

## Instructions


Display all available MARVEL packs with their lesson counts and file patterns.

## Usage

```
/marvel-packs
```

---

## Instructions

Run this single command to get the packs list:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel query packs
```

That's it - just run that one command and display its output directly to the user.

The CLI handles all the file reading and formatting internally for fast performance.
