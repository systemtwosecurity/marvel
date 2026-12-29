# Claude Code Pack Guardrails

## Complement Claude Code, don't duplicate it

Claude Code already tells the model what its tools do, how to communicate, how to handle git safely and when to call
tools in parallel. It also loads `CLAUDE.md`. Packs, skills and agent files should add only what is missing:

- When and why to use a tool for the work in hand, not what the tool does.
- Security constraints of the domain, not general safety rules.
- Policies for one area of the code that are too narrow for `CLAUDE.md`.

Keep each pack's guardrails under about 1,000 tokens, so that context is left for code. Don't cite tool inventories,
token counts or feature names that change between releases; check `claude --version` and the current docs.

## Subagents, models and prompts

- Leave out `name:` when all you need from an agent is its report. With agent teams enabled, a named agent becomes a
  teammate that idles when it finishes, and its report does not come back as the tool result.
- Use `opus` for deep reasoning and `sonnet` for search and mechanical work. Set effort by how much judgment the work
  needs. Never append `[1m]` to a subagent's model.
- Delegate large, independent work only. Don't delegate a few tool calls, or the checking of your own work.
- Effort changes how much the model thinks, not how much it writes. Ask for concision in words.
- Output styles hold tone better than `CLAUDE.md`, but do not reach subagents.
- In the Agent SDK, `allowedTools` blocks nothing under `bypassPermissions`. Use `disallowedTools` for a real block.

## Shell blocks in skills and commands

A session can start in any directory, so a relative path in a skill may fail. Inline blocks prefixed with `!` run before
the model does, through a parser that rejects variable expansion and quoted command substitution. Put shell that depends
on the working directory in a fenced block, which the model runs with the Bash tool:

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel review-context $ARGUMENTS </dev/null
```

`git rev-parse --show-toplevel` returns the root of the current worktree. Hook commands in `.claude/settings.json` are
different: Claude Code runs them directly, and they do support `${CLAUDE_PROJECT_DIR}`.

## Shell calls

- Make edits that span lines with the Edit tool, not `perl -0pi` or `sed`.
- A background job ends with its session. Have it write its own completion marker and check that.
- Run `git commit` in its own call and confirm that HEAD moved before you push or reply.

## Git and branches

- When a test fails, stay on the current branch. Don't check out another branch to see whether the failure is older
  without asking; a separate worktree avoids the switch.
- If you do switch, make a WIP commit first, commit nothing on the other branch, and return at once.
- Compare a branch with its merge base (`main...HEAD`), not with the tip of main.
- Squash onto the merge base. A soft reset onto a newer main reverts what main gained.

## Pull requests

- Edit a description from its live text, and read a generated body before you post it.
- Where CI runs only for pull requests into main, open a stacked pull request against main and say what it is stacked on.
- After a parent is squash-merged and you cannot force-push, merge main into the child and check that its diff is still
  only its own change.
- Check a claim in the code before you repeat it in a review thread.

## Reports and measurements

- Answer questions about status, existence or counts from a lookup you ran in that turn. Mark the rest unverified.
- Check every place a CI setting, flag or secret can live before you say how it behaves.
- Read CI results from check-run conclusions, not from a filtered listing.
- Take an environment's address from its deploy configuration.
- Name things in words. A reader does not know your internal short ids.
- Give a profiling pass a time budget. Read the per-file timings before you propose a fix for a slow test job.
- Read Claude Code's MCP connection log before you explain a dropped server.
