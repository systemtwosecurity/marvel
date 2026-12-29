---
name: marvel-grill
description: Grill the user relentlessly about a plan, decision, or idea. Use when the user wants to stress-test their thinking, or uses any 'grill' trigger phrases.
---

# Grilling

This skill wraps an outside skill. Read [upstream/grilling.md](./upstream/grilling.md) first, in full: it is the method (the design tree, rounds, the frontier, who finds facts, when the session is done), kept unmodified from the source and commit in [upstream/manifest.json](./upstream/manifest.json). Then apply this file. Upstream holds except where "Where we override upstream" says otherwise. Never edit a file in `upstream/`: our text goes here.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Where we override upstream

- **How much is asked at once.** Upstream asks the whole frontier in one message. Here a round still covers the whole frontier, but it is sent in blocks of up to 4 questions: see "Asking a round".
- **The question format.** Upstream's format gives a question body and a recommended answer. Ours also carries the options and what each implies, and goes through the runtime's ask-question tool when there is one: see "Asking a round". Use our format in place of upstream's.

## Asking a round

Ask the whole frontier in each round, in blocks of up to 4 questions. Number the questions through the round, and wait for each block's answers before sending the next.

Each question carries:

- its **context**: what is being decided and the facts it rests on, enough to answer without looking anything up;
- the **options**;
- what each option **implies**: what it changes in what gets built;
- your **recommended** option.

Where the runtime has an ask-question tool (`AskUserQuestion` in Claude Code, `request_user_input` in Codex), send each block through it, in smaller blocks if the tool takes fewer than 4 questions. Put the context in the question text and each implication in its option's description. List the recommended option first, marked as recommended, with the reason in its description. The user may see only the dialog, so each question stands on its own.

Print the block instead, in this format, and wait for the answers when there is no such tool, when the call is refused (Codex refuses `request_user_input` outside Plan mode by default), or when a question does not fit the tool: it has more options than the tool takes, or it asks for a value with no options to choose from. A question with no options drops the option lines.

```
❓ **Q1** - **<question title>**: <context, might be multiple paragraphs>

- **A**: <option> (implies: <what it changes>)
- **B**: <option> (implies: <what it changes>)

➡️ <recommended option and why>

---

❓ **Q2** - **<question title>**: <context>

- **A**: <option> (implies: <what it changes>)
- **B**: <option> (implies: <what it changes>)

➡️ <recommended option and why>
```

If the user asks to dig into a question, note it and carry on with the next block. Do not research it, yourself or through a sub-agent, until every block of the round has been asked. Then research the noted questions, report what you found on each, and compute the next round. A noted question the user has not answered comes back in it with the findings in its context: do not settle it yourself.

## In this repo

- **Look facts up here first, in this order**: the glossary for vocabulary, the decision records (ADRs) for decisions already made, MARVEL lesson search (`mcp__marvel__marvel_search_lessons`) for rules that bind the area, then the code. A question the glossary, an ADR, or a MARVEL lesson already answers is not a frontier question: it's a fact you state.
- **Dispatch `Explore` sub-agents** for wide fact-finding (many files, several naming conventions). Keep spawn counts low; one agent beats several.
- **A settled decision that conflicts with an ADR, a glossary term, or a MARVEL lesson is a finding, not a silent override.** Surface the conflict in that round and make the user choose explicitly.
- For questions about shape, call the Skill tool with "marvel-codebase-design" and use its vocabulary (module, interface, depth, seam, adapter): where a seam goes is itself a frontier decision.
- Prefer questions that change what gets built. Skip anything whose answer wouldn't alter the design.

## Project outcome

For work that will be filed under a project in the tracker, include its outcome in the existing design tree: who can do
what they could not before, the measure that shows it with its baseline and target, the date to check it, and who checks.
For an existing project, read its current description in the tracker; if unreadable, ask the user for its current
description.
For a new project, gather the outcome information from settled context.

Required project outcome questions apply even when they do not change the design.
Reuse settled values. Missing decisions join the existing frontier when their prerequisites are settled; do not add
another interview checkpoint. A project handoff is not settled while required outcome information or current
description context is missing.
After user confirmation, carry the agreed values into the session summary and any `marvel-project` or `marvel-to-tickets` handoff.

Standalone work needs no project or project outcome. A rejected or no-change design keeps its existing terminal
path; do not create a project or gather outcome information merely to finish a rejected design.
