# MARVEL Hooks Architecture

## Overview

Claude Code registers `scripts/marvel-hook.sh` in `.claude/settings.json`. Codex registers
`scripts/marvel-codex-hook.sh` in `.codex/hooks.json`. Both launchers can use a
native client, when one is built, to contact the same Node daemon for a worktree.
The daemon and one-shot CLI dispatch Claude events through `src/hooks/registry.ts`.
Both pass Codex events through `src/codex-adapter.ts` so Codex retains its own response shapes and multi-file edits.

On a warm call the launcher replaces itself with the Rust client. It checks the source timestamps against both
bundles, checks the private directory and PID, then opens a Unix socket. A version probe must receive `v1`
before the client consumes stdin. The request carries a runtime, hook key and the original JSON encoded as one
string. Legacy Claude clients continue sending an input object. The daemon binds the session, cwd, runtime and
request ID to the asynchronous call. Codex uses the normal idle timeout because its Stop event can fire after
each turn. A recent Codex call therefore keeps the daemon available when the last Claude session leaves.

Claude retains its shell lifecycle hooks for owner registration and shutdown. A cold Codex client serializes
startup with a file lock and runs the existing Claude build and startup code without passing it the hook input.
Without a compatible daemon, the client hands stdin back to the original launcher. A socket failure after reading
stdin uses the direct CLI with the buffered input. If the daemon processed the hook but lost its reply, that
retry can repeat a side effect such as recording a tool trace. The one-shot path still handles stale bundles
and source builds.

Every hook key is in `src/hooks/registry.ts`, and [README.md](./README.md) describes the handlers that need more than a table row.

## Where things live

| Path                             | Holds                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `src/hooks/registry.ts`          | The hook key to handler map                                                  |
| `src/hooks/*.ts`                 | One file per handler                                                         |
| `src/guardrails/pack-loader.ts`  | Pack loading, relevance scoring, the session context and the lesson blocks   |
| `src/lib/trigger-injection.ts`   | Injection by command, content and failure triggers                           |
| `src/lib/subagent-injection.ts`  | What a starting subagent is given                                            |
| `src/lib/bash-security-gate.ts`  | The Bash gate's deterministic rules                                          |
| `src/types/implicit-marvel.ts`   | `RunState`, `Guidance`, the scoring weights and the injection limits         |
| `src/events/`                    | The telemetry event contract and sender                                      |
| `src/repo/`                      | The repository's settings (`marvel/repo.json`) and its own extensions        |
| `src/cli.ts`                     | Hook dispatch and the subcommands; `--help` prints the usage text            |

## Data Flow

Claude Code sends the hook's JSON input on stdin. A handler returns JSON on stdout. What the model reads is
`hookSpecificOutput.additionalContext`; `systemMessage` is shown to the user only. A gate answers with
`hookSpecificOutput.permissionDecision`.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "additionalContext": "## MARVEL Context for `app.ts`\n..."
  }
}
```

### Error Handling

A handler that hits an unexpected error returns `{}`, so a broken hook never stops Claude Code. The Bash gate, the
permission gate and the repository's edit gates deny on purpose; those are decisions, not errors.

## Relevance Scoring & Injection Mechanism

> `RELEVANCE_WEIGHTS` in `types/implicit-marvel.ts` is canonical.

**What gets injected, and when.** Every channel streams **only `lessons.jsonl` rows**. The per-edit channel is the
`PreToolUse` hook on `Edit|Write` (`hooks/pre-tool-use.ts` → `selectRelevantPacks` → `buildEnhancedContext`): each
lesson's `title` + `actionable`, rendered into the "MARVEL Context" block and delivered as
`hookSpecificOutput.additionalContext` (model-visible). The other channels are the session context at SessionStart
(packs with `inject_policy: 'session'` and the situation triggers), the prompt-time block in `UserPromptSubmit`, the
command, content and failure triggers (`lib/trigger-injection.ts`), and the block a starting subagent gets
(`lib/subagent-injection.ts`).
**`guardrails.md` prose is never injected**: it is read only by `review-context` (`queries/review-context.ts`) and the
tour and explain queries (`queries/tour.ts`). A rule placed only in `guardrails.md` will not surface before edits; it must be a
`lessons.jsonl` row.

**Scoring** (integer points, `guardrails/pack-loader.ts::calculatePackRelevance`; weights
`types/implicit-marvel.ts` `RELEVANCE_WEIGHTS`):

| Signal | Source (`pack.json` unless noted) | Points |
| --- | --- | --- |
| `applies_to.extensions` | hard gate: a mismatch scores 0; a match only passes the gate | 0 |
| `applies_to` path scope (`code_paths`, `paths`, `path_globs`) | hard gate: a mismatch scores 0 | +15 |
| lesson claim: a lesson's `applies_to.paths` or evidence `context.files_affected` matches | `lessons.jsonl` | +15 |
| `sensitive_paths` (glob -> regex) match | | +20 |
| `references.code_paths` substring match | | +5 |
| extension -> pack map match | `packs.extensionPacks` in `marvel/repo.json`, compound `.spec.ts` too | +10 |
| recent in-category corrections | `guidance.jsonl`, last 30 min × `categories` | +20 each, max +60 |
| category keyword mention | `packs.categoryKeywords` in `marvel/repo.json` | +8 |
| dependency boost | `depends_on` of a pack scoring ≥ 15 | +3 |

A `sensitive_paths` match or a lesson claim suppresses both gates: each is a more specific claim on
the file than the pack's scope, so the pack stays in scoring where a gate would have excluded it.
They suppress only the disqualification, so a file inside the path scope that a lesson also claims
earns `FILE_PATTERN_MATCH` twice. Corrections and keywords only amplify: a pack whose file signals
total 0 stays at 0 whatever the conversation says.

**Selection** (`selectRelevantPacks`): drop `'session'` packs; always include
`inject_policy: 'always'` (and `'planning'` under `/marvel-plan`) packs, and `testing` on a file
matching its `applies_to.extensions`; these bypass the cap. Of the rest, keep those scoring ≥
`MIN_RELEVANCE_SCORE` (**10**), sort descending, take the top `MAX_PACKS` (**3**). The per-edit
block's budget is `PER_EDIT_LIMITS`: 4 lessons and 1600 chars across all packs (the first lesson is exempt from the char cap), at most
`INJECTION_LIMITS.MAX_LESSONS_PER_PACK` (5) from one pack. `INJECTION_LIMITS.MAX_TOTAL_LESSONS`
(10) caps the SessionStart channel (`getSessionContext`), not the per-edit block. Lessons decay
(half-life 90 d, anchored on `last_validated_at`, falling back to `timestamp`) and dedup per run.

**Consequence for authoring.** To get a rule injected, write a schema-valid `lessons.jsonl` row
(required: `timestamp`, `title`, `actionable`) in a pack that actually scores on the target
files. Only file signals create a score: the `applies_to` path scope, a lesson claim,
`sensitive_paths`, `packs.extensionPacks`, and `references.code_paths`, whose 5 points stay below
`MIN_RELEVANCE_SCORE` alone. A pack carrying only `categories` or category keywords is unreachable
no matter how good its rows are. A pack's reach is the union of its own scope and every path its
lessons claim, so measure it before stating where a pack applies: `marvel-internals` scores 15 on
`marvel/README.md`, which none of its `applies_to.paths` covers, through a lesson claim alone. Use
an ext-gated pack (`applies_to.extensions`), a path-scoped pack (`applies_to.paths`, such as
`**/migrations/**` and `**/schemas/**`), or set `inject_policy: 'always'`.
Malformed JSONL rows (e.g. embedded literal newlines) are silently skipped (warn-only).

## Run State and Guidance

`run.json` holds the session state and `guidance.jsonl` one row for each captured prompt. Their shapes are the
`RunState` and `Guidance` interfaces in `src/types/implicit-marvel.ts`; they are not copied here.

## CLI Command Reference

```
cli.ts <hook-type>

Dispatch is single-arg: <hook-type> is the kebab-case key (cli.ts reads argv[2]).
Stateless hooks resolve through HOOK_HANDLERS (registry.ts); that map
is the authoritative list. State-bearing and query
entry points are handled directly in cli.ts:
  session-start      session-end      pre-compact      query <status|health|packs|utility>

Notes:
  - `query` outputs directly (no JSON wrapping)
  - A hook type reads JSON from stdin and writes JSON to stdout
  - `cli.ts --help` prints every other subcommand
```

## Testing

The `test` script of `marvel/tools/hooks/package.json` (or the `test` target where the engine is a project of a larger
workspace) runs Jest. `--testPathPatterns` picks files and `--testNamePattern` picks tests.

## Build

The `build` script bundles the daemon, the CLI and the MCP server. `scripts/marvel-hook.sh` runs the bundles it writes, `dist/cli.cjs` and `dist/daemon.cjs`, under
`marvel/tools/hooks/`.

## See Also

- [README.md](./README.md) - Usage documentation
- [Terminology](../../TERMINOLOGY.md) - What each MARVEL term means
- [Packs](../../packs/) - Knowledge pack definitions
