# MARVEL in this repository

MARVEL's hooks add this repository's lessons to an agent's context, record corrections, and check shell commands. Its
skills take a change from a plan to a merged pull request.

## How a session runs

The hooks are registered in `.claude/settings.json`. Nothing has to be started by hand.

1. **A session starts.** MARVEL creates a run directory and gives the model the session context: how to search lessons,
   the lessons of packs with `inject_policy: session`, and the list of situation triggers.
2. **You type a prompt.** It is stored in the run directory. A prompt that corrects the agent is marked, and lessons
   that match the prompt are added to the context.
3. **The agent edits a file.** The lessons that match the file are added first, at most 4 lessons and 1,600 characters
   an edit.
4. **The agent runs a command.** The Bash gate refuses it if it matches a deny rule. Lessons whose trigger matches the
   command, the text of an edit, or a command that failed are added.
5. **The agent stops.** MARVEL may show you a note about unfinished work. It never makes the agent continue. See
   [STOP_POLICY.md](tools/hooks/STOP_POLICY.md).
6. **You run `/marvel-reflect`.** Corrections you approve become lessons.

A script that rewrites files (`sed`, a Python loop) gets no per-edit lessons, because those are added only on an Edit or
Write that names a file.

## Start here

- `/marvel-tour` introduces the packs, `/marvel-status` shows the current run, and `/marvel-why` explains the last
  injection.
- `/marvel-autonomous-work` delivers a ticket. It runs the stages in `tools/agent-skills/stages.json`: plan, build,
  verify, review when the risk calls for it, commit, triage, and reflect after the merge. Each stage is also a skill of
  its own.
- `/marvel-teach` adds a lesson.

## Set up this repository

| File                                                             | Holds                                                                                    |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `conventions/README.md`                                          | Facts every skill and agent needs: tracker, tasks, tests, pull requests                  |
| `conventions/skills/<skill>.md`, `conventions/agents/<agent>.md` | What one skill or agent does differently here                                            |
| `repo.json`                                                      | Settings the engine reads: base branch, verify commands, pack maps, telemetry            |
| `packs/`                                                         | Your lessons                                                                             |
| `security/allowlist.json`, `security/denylist.json`              | Rules for shell commands, added to the built-in ones                                     |
| `security/config.json`                                           | The LLM evaluator: on or off, model, limits                                              |
| `tools/hooks/src/repo/extensions.ts`                             | Your own edit gates, nudges, scans and verify planner. Rebuild the engine after a change |
| `security/local.json`                                            | Your own overrides (`allowRules`, `denyRules`, `agentEvaluator`). Git ignores it         |

An update of MARVEL leaves these alone, with one exception: in `security/allowlist.json` it updates the rules it shipped
and you did not change. It also keeps a skill or an agent you edited, and names it. It replaces the other files it
installed under `marvel/`.

A rule in `security/denylist.json` needs an id of its own: one that reuses the id of a built-in rule is ignored, so a
built-in deny rule cannot be loosened there. The list may be empty.

## Knowledge packs

A pack is a directory in `packs/`:

- `pack.json`: name, version, owner, and the files it applies to ([schema](packs/_pack.schema.json))
- `lessons.jsonl`: the lessons, one JSON object per line ([schema](packs/_lesson.schema.json))
- `guardrails.md`: the same rules as prose. `/marvel-review` reads it. Hooks do not inject it
- `README.md`: what the pack covers

A lesson needs a `timestamp`, a `title` and an `actionable`. It reaches an agent only if something brings it up: the
files in `applies_to`, a command, content or failure trigger, a situation trigger, or a pack with
`inject_policy: session`. `marvel check lessons` lists the lessons nothing delivers. [TERMINOLOGY.md](TERMINOLOGY.md)
defines each kind of trigger.

A lesson counts for less as it ages. `/marvel-validate` marks one as still true.

## Blocking and advice

The Bash gate and the permission gate can refuse. Everything else is text the model reads.

- The **Bash gate** runs before every Bash command and refuses one that matches a deny rule.
- The **permission gate** runs when Claude Code is about to ask you for permission. An allow rule approves, a deny rule
  refuses, and an LLM check looks at the rest. The LLM can refuse and can never approve.

A deny is a decision for you to make: run the command yourself, or change the rule. An agent should not reword a command
to get past it.

## Hooks

Every hook runs `tools/hooks/scripts/marvel-hook.sh`.

| Event                              | What it does                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------- |
| `SessionStart`                     | Creates the run and adds the session context                                        |
| `UserPromptSubmit`                 | Records the prompt, marks corrections, adds matching lessons                        |
| `PreToolUse`                       | Bash gate; lessons for edits and commands                                           |
| `PermissionRequest`                | Permission gate                                                                     |
| `PostToolUse`                      | Records the call and check results; runs the format and lint step on an edited file |
| `PostToolUseFailure`               | Records the failure and adds lessons that match it                                  |
| `SubagentStart`, `SubagentStop`    | Gives a subagent its lessons; records its start and end                             |
| `Stop`                             | Writes the run's outcome and shows notes                                            |
| `PreCompact`                       | Lets lessons be added again after a compaction                                      |
| `SessionEnd`                       | Closes the run and archives its guidance                                            |
| `WorktreeCreate`, `WorktreeRemove` | Creates and removes worktrees for isolated agents under `.claude/worktrees/`        |

The other registered events are only logged. [tools/hooks/README.md](tools/hooks/README.md) has the details.

## Command line

`marvel/tools/hooks/scripts/marvel <subcommand>` works from any directory in the repository. `--help` lists every
subcommand.

```bash
marvel/tools/hooks/scripts/marvel verify </dev/null    # run this repository's checks
marvel/tools/hooks/scripts/marvel query packs          # list the packs
marvel/tools/hooks/scripts/marvel lesson <id>          # print one lesson
marvel/tools/hooks/scripts/marvel check lessons        # find lessons that nothing delivers
```

After a fresh clone, or if the hooks do nothing, install and build the engine:

```bash
cd marvel/tools/hooks && pnpm install && pnpm build
```

## Run directory

Each session writes to `runs/<branch>--<time>-<random>/`, which git ignores.

| File                  | Holds                                                        |
| --------------------- | ------------------------------------------------------------ |
| `run.json`            | Session state                                                |
| `guidance.jsonl`      | Your prompts, with their type and whether they were promoted |
| `tool_calls.jsonl`    | One summary line for each tool call                          |
| `injections.jsonl`    | The lessons that were added, and for which file or trigger   |
| `verifications.jsonl` | Results of the checks run in the session                     |
| `outcome.json`        | The run's outcome                                            |

A scrubber removes tokens, keys and passwords it recognises before these files are written. It does not remove anything
else you type.

## What leaves your machine

By default MARVEL sends no telemetry. The hooks use the network for these:

- **The permission gate's LLM check**, which is on by default and uses your Claude account. It sends a request that no
  rule decided, after the scrubber: for Bash the command and its description, for another tool its name and up to 400
  characters of its input. Turn it off with `agent_evaluator.enabled: false` in `security/config.json`, or for yourself
  with `{ "agentEvaluator": { "enabled": false } }` in `security/local.json`.
- **Creating an agent worktree**, which runs `git fetch origin`.

These happen only when you or a skill run them:

- `marvel conflicts`, which the skills that add lessons use, sends the new lesson and similar ones to Claude through
  `claude -p` to find contradictions.
- `marvel metric`, `marvel dispositions` and the pull request scripts read GitHub through `gh` or the GitHub API.
- `marvel proposals`, which `/marvel-reflect` can use, reads the past week's events back from the analytics project you
  configured, with the key in `POSTHOG_MARVEL_API_KEY`.
- `marvel sync` downloads newer versions of skills copied from other repositories.

**Telemetry.** `telemetry` in `repo.json` is `null`, and nothing is sent. If you set it to an analytics project of your
own, MARVEL sends that project these events. The first three carry free text, after the scrubber:

| Event                       | What it sends                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `marvel_correction`         | **The text of a prompt that corrected the agent**, up to 10,240 characters, with the skill, stage and model           |
| `marvel_lesson_searched`    | **The text of a lesson search**, up to 500 characters, the ids of the lessons found, counts and duration              |
| `marvel_stop`               | The rule that stopped a push or a CI run, what was done about it, and up to 500 characters of detail                  |
| `marvel_lesson_injected`    | The id and pack of a lesson, and what brought it up                                                                   |
| `marvel_pack_changed`       | The pack or skill that `/marvel-reflect` or `/marvel-teach` changed                                                   |
| `marvel_review_disposition` | From `marvel dispositions`: repository, pull request and comment numbers, who replied, and what became of the finding |
| `marvel_scrub`              | How many secrets of each kind the scrubber replaced in a text it sent                                                 |
| `marvel_mcp_started`        | That the lesson-search server started, how long it took, whether it was built first, and why the last start failed    |
| `marvel_mcp_stopped`        | That it stopped, why, how long it ran and how many calls it answered                                                  |

Every event also carries your GitHub login, or a hash of your git email when there is none, the commit, and which agent
was running. Tell your team before you turn it on. `MARVEL_TELEMETRY=0` in a person's environment turns it off for them.
