# MARVEL Hooks

Claude Code and Codex use these hooks to run MARVEL automatically.

## Overview

The hooks are registered in `.claude/settings.json`, and each runs `scripts/marvel-hook.sh` with a handler key. The
handler of every key is in the registry (`src/hooks/registry.ts`). The Bash gate and the permission gate block; everything
else advises, unless the repository adds an edit gate. This file covers the handlers whose behaviour needs more than a table row.

## Configured Hooks

### SessionStart: `session-start`

Runs when a Claude Code session begins (`src/hooks/session-start.ts`). It creates the run directory
`marvel/runs/{runId}/`, validates the packs, writes `run.json` and returns the session context. After a compaction it
skips the setup and returns the session context again.

**Output example:**
```
## MARVEL Active — run `my-branch--20250101-090000-ab12`
```

The hook returns the status heading twice: as `systemMessage`, which Claude Code shows to the
user and never to the model, and at the head of `hookSpecificOutput.additionalContext`, the only field Claude Code adds
to the model's context ([hooks reference](https://code.claude.com/docs/en/hooks)). `additionalContext` is spent out of
the model's context budget on every session, so it carries only what the model can act on, and Claude Code replaces a
value over 10,000 characters with a file path and a 2,000-character preview. Pack validation notes go only to
`systemMessage`: the model gets one fixed sentence saying that packs have issues. Branch, pack counts, and a
recital of what the hooks will do next are operator telemetry: read them from `marvel/runs/{runId}/run.json` or
`/marvel-status` instead. The behavioral content lives in the two blocks that follow it: the Recall affordance and
the session-policy lessons (see **Session vs per-edit delivery** below).

### UserPromptSubmit: `user-prompt-submit`

Runs on every user message (`src/hooks/user-prompt-submit.ts`).

- Classifies the message: correction, direction, approval, rejection, task_start, task_end.
- Assigns a category from the message's words.
- Appends it to `guidance.jsonl`, after the secrets scrubber.
- Sends a prompt classified as a correction, scrubbed, to the PostHog project `telemetry` names in `marvel/repo.json`.
  With `telemetry` null, nothing leaves the machine.
- Offers reflection in the model's context when a task ends with corrections, or at three corrections in one category
  within 30 minutes.
- Injects up to 3 lessons that match the prompt.

The correction patterns are `CORRECTION_PATTERNS` and `CONVERSATIONAL_CORRECTION_PATTERNS` in
`src/types/implicit-marvel.ts`.

### PreToolUse: `pre-tool-use`

Runs before Edit, Write and Bash (`src/hooks/pre-tool-use.ts`).

- **Bash:** the Bash gate. A command that matches a deny rule is denied. A command that breaks a tool convention
  the deny list holds (`npm`, bare `python`) is rewritten to the approved tool when that is safe. The `commandWarnings`
  of `marvel/repo.json` are added as text.
- **Edit and Write:** the repository's edit gates can deny the write. Otherwise the hook injects the lessons that
  match the file, at most `PER_EDIT_LIMITS.MAX_LESSONS` (4) and `PER_EDIT_LIMITS.MAX_CHARS` (1,600) an edit, with a
  footer such as `*MARVEL applied 2 lessons from: testing*`.
- **Triggers:** a lesson whose command trigger matches the Bash command, or whose content trigger matches the text the
  edit adds, is injected once per run.

Which packs are scored for a file, and the points for each signal, are in
[ARCHITECTURE.md](./ARCHITECTURE.md#relevance-scoring--injection-mechanism).

### PermissionRequest: `permission-request`

The permission gate (`src/hooks/permission-request.ts`). It runs when Claude Code is about to ask the user for
permission, and answers allow, ask or deny. A deterministic allow returns at once, a deterministic deny is final, and
the LLM check can only add a deny.

### PostToolUse: `post-tool-use`

Runs after Edit, Write, Bash, Read, Grep and Glob (`src/hooks/post-tool-use.ts`). It appends one line to
`tool_calls.jsonl` for each call: the time, the tool, and summaries of the input and the response, cut to 200 characters
after the secrets scrubber. For a Bash command that is a check (lint, test, build, typecheck), it also records the
result in `verifications.jsonl`.

### PostToolUseFailure: `post-tool-use-failure`

Records a failed tool call, and injects the lessons whose failure trigger matches a Bash command that failed. A
command the user interrupted did not fail.

### PostToolUse: `format-lint`

Runs after Edit/Write operations. Formats, lints and type-checks the edited file with the commands `editChecks` in
`marvel/repo.json` gives for its extension. With none, only the built-in scans run. To skip these
checks in one checkout, for a session that edits pages while a person watches them render, create an empty file named
`design-mode` in its `.claude` directory and keep it out of git.

**Behavior:**
- Fail-open: errors are logged but never block Claude
- Provides guidance when issues can't be auto-fixed
- Skips generated files (dist/, node_modules/, etc.)

### Stop: `stop`

Runs after each assistant turn (`src/hooks/stop.ts`). It never blocks and does not prompt for reflection. It writes the
run's outcome to `outcome.json`, appends a line to `policy.jsonl`, and shows the user a nudge for unfinished tasks, a
subagent that never reported done, or a large branch. [STOP_POLICY.md](./STOP_POLICY.md) has the rules.

### SessionEnd: `session-end`

Marks the run ended in `run.json`, appends the run's guidance to `guidance-archive.jsonl` under `marvel/`, and rewrites the
lesson utility ledger (`src/hooks/session-end.ts`).

### PreCompact: `pre-compact`

Clears the record of which lessons this run has been shown, so they can be injected again after the compaction. It
returns nothing to the model.

## Run State

MARVEL maintains state in `marvel/runs/{runId}/`:

| File | Purpose |
|------|---------|
| `run.json` | Session metadata: branch, packs, counters, activity |
| `guidance.jsonl` | Captured prompts, with their type and promotion status |
| `tool_calls.jsonl` | One summary line for each tool call |
| `injections.jsonl` | Which lessons were injected |
| `verifications.jsonl` | Results of checks run in the session |
| `outcome.json` | The run's outcome |
| `policy.jsonl` | What the Stop hook decided on each stop |

## Session vs per-edit delivery

A pack's `inject_policy` decides which of two mutually exclusive channels carries its lessons:

| Policy | Delivered | Budget |
|--------|-----------|--------|
| `relevance` (default) | Per-edit, when the open file matches the pack | Paid only on matching edits |
| `planning` | During planning workflows | Occasional |
| `always` | Per-edit, unconditionally | Paid on every edit |
| `session` | Once, in the SessionStart prefix | Paid once per session, for every session |

**A `session` pack is excluded from per-edit injection entirely** (`pack-loader.ts`: `eligiblePacks` filters
`inject_policy !== 'session'`). Two consequences follow:

1. **The session block is bounded twice, and overflow has no second channel.** Each pack contributes at most
   `INJECTION_LIMITS.MAX_LESSONS_PER_PACK` (5); the block as a whole stops at `MAX_TOTAL_LESSONS` (10), and
   `getSessionContext` `break`s on that budget, so once it is reached, every remaining `session` pack is dropped
   *entirely*, not trimmed. A lesson past either bound is reachable only through `marvel_search_lessons`. Keep a
   `session` pack at five lessons or fewer, and remember the 10-lesson ceiling is shared: adding a second `session` pack
   can silently mute the last one rather than shortening it.
2. **Ranking has no file context there.** `sortLessonsByRelevance` is called with no path, so the winners are decided
   by decay and utility alone. A file-scoped engineering lesson in a `session` pack will therefore be stated in full
   at the top of sessions that never open the file it describes.

So the test for `session` policy is not "is this lesson important?" — it is **"is this lesson true regardless of which
file is open?"** Lessons about agent *behavior* pass (`marvel-discipline`). Lessons about *code* do not, even code that
happens to be MARVEL's own: those belong in a `relevance` pack scoped by path (`marvel-internals`).

The third channel is `scope: 'universal'` on an individual lesson. Those are excluded from per-edit injection and
listed once in the session prefix under **Situation triggers**, drawn from every pack regardless of policy. The list
carries no lesson body. Each lesson gets one line: its situation trigger (the `applies_when` field), which is the moment
the body applies written as what the agent is about to do ("About to open a pull request that builds on another
unmerged one"), then an id. The model does the matching, by reading the list. The lines are grouped under the lesson's
`domain`, one of the keys of `LESSON_DOMAINS` in `src/guardrails/lesson.ts`; that is a heading only and nothing is matched
against it. An agent about to break one of these rules does not know it is at a decision point and will not search, so
the line's job is to be recognised; the body is then one exact lookup away:

```bash
# in a session with the MCP server: marvel_search_lessons({ id: "1a2b3c4d" })
marvel/tools/hooks/scripts/marvel lesson 1a2b3c4d   # the same lookup for an agent without the tool
```

The id is `lessonId(pack, title)`, the first eight hex digits of a SHA-1 over `pack::title`. A lesson row has no
identifier of its own (`run_id` is missing from some rows and shared by others), so the id survives reordering and any
edit to the body, and changes when the lesson is retitled or moved to another pack. The lookup also accepts the
`pack::title` id a search hit carries.

A situation trigger can fail two ways: it misses (the moment arrives and the agent does not recognise it), or it fires
falsely (the agent fetches a body it does not need). So each universal lesson also carries worked examples in
`trigger_examples`: at least two moments under `match` that the trigger should be recognised in, and at least two under
`near_miss` that look similar but where the rule does not apply. They are test data and are never shown to an agent.
Nothing judges them with a model yet.

The lesson lint (`marvel/tools/hooks/src/scripts/lint-lesson-files.ts`) fails a universal lesson that lacks a situation
trigger, a `domain` or its `trigger_examples`; whose situation trigger is over `LESSON_FIELD_LIMITS.APPLIES_WHEN`
characters or does not open with the moment (About to, Before, When, While, After); whose `domain` is not in the set; or
whose examples list the same moment as a match and as a near miss. A universal lesson that a `session` pack already
states in full is not listed as well.

There is no count cap. The one bound is `SESSION_CONTEXT_LIMITS.MAX_CHARS` on the session context as a whole, set under
the 10,000 characters Claude Code allows one hook output string before it replaces the text with a file path. The list
is far under it. Should it ever not fit, `selectSessionLessons` takes lines off the end, `getSessionContext` logs each
lesson it left out, the block carries a fixed line saying some rules were omitted, and `check lessons` lists an omitted
lesson as undelivered. Same test as above, applied per lesson rather than per pack: a universal lesson that is about
particular files belongs in `applies_to`, not here.

## Guardrails

`src/guardrails/validator.ts` holds a list of paths that must not be edited by hand: `node_modules/`, `dist/`, `.nx/`,
`__pycache__/`, `.venv/`, `coverage/` outside the `editableCoveragePaths` of `marvel/repo.json`, `pnpm-lock.yaml` and `uv.lock`. Only the
Codex adapter (`src/codex-adapter.ts`) calls it, on `apply_patch`, and denies a patch to one of those paths. The Claude
Code `pre-tool-use` handler does not call it.

A pack's `guardrails.md` is prose. No hook injects it or checks an edit against it.

## Repository settings and extensions

`marvel/repo.json` is trusted configuration: the engine runs the commands it names, and it can add allow rules and trusted
MCP servers. Review a change to it, and to `marvel/security/`, as you review code. An edit of either prints a notice.
Allow rules, `config.json` and `local.json` are read only from the checkout the engine runs from, never from the directory a
command runs in; deny rules are read from both. So the engine's allow list applies in every directory, and a repository with
a stricter allow list of its own does not narrow what a session started elsewhere may run there; its deny rules do. The
rules for MARVEL's own command line apply only in the checkout the engine runs from.

No allow rule covers a command that redirects output into a protected file: `marvel/repo.json`, `marvel/security/`, the
engine's `scripts/`, `dist/` and `src/`, `.mcp.json`, a git directory, `.claude/` or a dotfile of the home directory. A rule
marked `refuseProtectedPaths`, for a program that can write a file it is given, does not cover a line that names one of them
in any of its commands. Other programs that write files, such as test runners and package scripts, are not checked for this.

It holds what the engine needs to know about the repository it runs in: the base branch, command warnings,
edit checks, verify commands, pack routing, review tables and telemetry. `src/repo/config.ts` documents each setting. A
missing or invalid setting logs a warning and falls back to its default.

What data cannot express goes in `src/repo/extensions.ts`: edit gates, which deny an edit before it runs, edit nudges,
which add a warning, scans of an edited file, and a planner for `verify`. `src/repo/types.ts` has the shape of each.

## Redaction

Secrets are automatically redacted from traces:

- API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, etc.)
- Bearer tokens
- Database connection strings
- JWT tokens
- AWS keys
- Passwords and generic secrets

## Development

Run the `build`, `typecheck` and `test` scripts of `marvel/tools/hooks/package.json`, or the targets of the same names
where the engine is a project of a larger workspace.

## CLI Usage

The hooks are invoked by Claude Code. `scripts/marvel` runs the same command line by hand:

```bash
# List every subcommand
marvel/tools/hooks/scripts/marvel --help

# Query current session status
marvel/tools/hooks/scripts/marvel query status

# Query available packs
marvel/tools/hooks/scripts/marvel query packs
```

### CLI Interface

`cli.ts <hook-key>` reads a hook's JSON input on stdin and prints its JSON output. The hook keys are the ones in
`src/hooks/registry.ts`. The other subcommands (`query`, `review-context`, `metric`, `proposals`, `dispositions`, `check`,
`usage`, `verify`, `sync`, `lesson`, `emit`, `promote`) are listed with their arguments by `--help`, from the usage
text in `src/cli.ts`.

`usage skills [--days N] [--json]` reads your own Claude Code transcripts (`~/.claude/projects`, subagents included)
and Codex sessions (`~/.codex/sessions`) and prints a markdown report to paste into a ticket: each repo skill's uses,
sessions and last use (unused skills show zero, old names listed in
`tools/agent-skills/renames.json` count under their current names), skills from outside the repo, other slash commands, and tool calls by tool (MCP
tools by server). It reads nothing over the network and prints counts and names only: no message text, paths, project
names, session ids or skill arguments. A skill from outside the repo is printed when Claude Code ran it through the
Skill tool or a slash command, since it is a skill the person installed and ran. Codex records no skill invocation, so
its column counts commands that read a skill's `SKILL.md`, and only for repo skills: a file read can name another
project's skill.

```bash
marvel/tools/hooks/scripts/marvel usage skills --days 30
```

### Review metrics

`metric --from --to` reports how many merged pull requests needed a CI or review fix round, and how fast reviews
converged: the share that passed in the first review round, the share that needed five or more, the share that never
passed, and the mean rounds to pass. A review round is one review-bot verdict check on a commit of the pull request; it
passed in the first round whose verdict had no blocking finding. Pull requests with no verdict check are left out of
the convergence figures, and one that never passed counts toward "five or more" only when it had five rounds.

`dispositions [--from --to] [--repo owner/name] [--emit]` reads the first human reply to each inline review finding on
the pull requests merged in the window (by default the seven days before now) and prints the disposition tables: counts
by marker, shares of the five dispositions by severity and by review bot, and every refutation with its reply link for a
person to audit. It reads GitHub through `gh`. `--emit` also sends one `marvel_review_disposition` event per reply to
the configured PostHog project; each event takes a UUID derived from the reply's comment id, the replier as its distinct
id and the reply's time, so a re-run sends copies PostHog folds into the first.

### Fail-open

A hook that hits an unexpected error returns `{}`, so a broken hook never stops Claude Code. An unknown hook key also
returns `{}`. Denials are deliberate, not failures: the Bash gate, the permission gate and the
repository's own edit gates can deny.

## See Also

- [ARCHITECTURE.md](./ARCHITECTURE.md) - Technical architecture
- [Terminology](../../TERMINOLOGY.md) - What each MARVEL term means
