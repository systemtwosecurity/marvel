# Changelog

Each release of MARVEL is listed here, newest first.

## 0.2.1

- **Command gate:** `git fetch origin --prune tag '*'` is no longer approved as a read-only fetch. It deletes every local
  tag the remote does not have, including tags that were never pushed. 0.2.0 closed the same hole for `--prune-tags` only.
  Fetching a branch, a commit or a variable is approved as before.

To update from 0.2.0, pull the MARVEL clone and run `marvel-init` again, as described in [Updating](README.md#updating).

## 0.2.0

Version 0.2.0 replaces the 0.1.0 tree with the engine, skills, agents and packs that MARVEL's maintainers use every day.
It is a rewrite, so you install it again instead of merging it. The steps are in the
[README](README.md#upgrading-from-010).

The short version:

- Lessons now reach the agent in five ways instead of one, and the agent can search them.
- The slash commands became 39 skills, with 16 subagents, and together they take a change from a ticket to a merged pull
  request.
- The command gate was rebuilt around fixed rules. A Claude model can refuse a request the rules did not decide, and it
  can never approve one.
- Everything specific to your repository lives in two places you own, `marvel/repo.json` and `marvel/conventions/`, so an
  update never overwrites it.
- The dashboard, the HTTP server, the prediction loop and learned gate rules are gone.

### How lessons reach the agent

In 0.1.0 a pack's `guardrails.md` was injected and `lessons.jsonl` was empty in every starter pack. Now the lessons are
the rules, and `guardrails.md` is prose for people and reviewers that hooks never inject.

- **By file.** Before an edit, the lessons whose `applies_to` matches the file are added, at most 4 lessons and 1,600
  characters an edit.
- **By command, new text or failure.** A lesson can name a Bash command, a pattern in the text an edit adds, or a failed
  command that brings it up.
- **By prompt.** A prompt you type can match lessons.
- **By situation.** Some rules hold whatever file is open. At session start the agent gets a list of the moments they
  apply to, each with an id, and looks the rule up when it reaches that moment.
- **By session.** A pack with `inject_policy: session` has its lessons added when the session starts.
- **Search.** The `marvel` MCP server gives the agent a `marvel_search_lessons` tool that searches every pack and fetches
  one lesson by id.
- **Subagents.** A subagent gets lessons when it starts, and the per-edit lessons when it edits.
- **After a compaction.** Lessons can be added again, so a rule is not lost when the context is summarised.
- **Ageing.** A lesson counts for less as it gets older. `/marvel-validate` marks one as still true.
- `marvel check lessons` lists the lessons that nothing delivers, so a rule cannot sit in a pack unseen.

### Corrections

- A prompt that corrects the agent is marked in the run directory. `/marvel-reflect` shows you those corrections and
  turns the ones you approve into lessons. `/marvel-teach` adds a lesson directly.
- `marvel conflicts` checks a new lesson against the lessons in every pack before it is added.
- Nothing becomes a lesson without your approval.

### The command gate

The 0.1.0 gate had four layers: an allow list, a deny list, rules it learned from your approvals, and a model that could
approve a command. The new gate has rules and a model that can only refuse.

- **Bash gate.** Before every Bash command, MARVEL checks it against deny rules and refuses a match. The built-in rules
  cover removing system directories, piping a download into a shell, force-pushing to the base branch, formatting a
  disk, uploading data with `curl` and similar. The gate parses a command instead of matching its raw text, so it
  also checks the commands inside a pipeline, a command substitution, a `bash -c` string, or a wrapper such as `env`
  or `xargs`.
- **Permission gate.** When Claude Code is about to ask you for permission, an allow rule approves, a deny rule refuses,
  and a Claude model looks at the rest. If the model sees no problem you get Claude Code's normal prompt.
- **Protected files.** MARVEL's own files are recognised by path, so an allowed command that writes to them through a
  redirection or an output option is not approved without asking. They are `marvel/repo.json`, `marvel/security/`, the
  engine's code, `.claude/`, `.mcp.json`, the git directory and your home dotfiles.
- **Your rules add to the built-in ones.** `marvel/security/denylist.json` and `allowlist.json` hold your rules. A deny
  rule that reuses the id of a built-in rule is ignored, so a built-in deny rule cannot be loosened there. A rule can
  carry an `unless` list of exceptions.
- **Per-person overrides.** `marvel/security/local.json`, which git ignores, holds your own allow rules, deny rules and
  evaluator setting.
- **Where rules come from.** Allow rules and the evaluator's configuration are read only from the checkout a session
  starts in. Deny rules are read from that checkout and from the repository a command runs in, so another repository
  can tighten the gate and cannot loosen it.
- **Style rules.** A deny rule can name the tool to use instead (for example `pnpm` in place of `npm`). The gate
  rewrites the command only to the tool the rule's own reason names.
- **Problems are reported.** A settings file or rule list that fails to load is shown at session start and in
  `/marvel-status`, instead of being skipped silently.
- **Removed:** learned rules. The gate no longer writes or reads `marvel/security/learned.jsonl`.

The gate guards against accidents. It is not a security boundary against an agent that is trying to get around it. The
README lists [its limits](README.md#data-and-network-use).

### Skills and agents

The 13 slash commands in `.claude/commands/` are replaced by 39 skills in `.claude/skills/`. You still type
`/marvel-plan`, `/marvel-build` and so on.

| Purpose                      | Skills                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Deliver a change             | `marvel-autonomous-work`, `marvel-plan`, `marvel-build`, `marvel-verify`, `marvel-review`, `marvel-commit`, `marvel-pr-triage`, `marvel-reflect` |
| Fix a bug                    | `marvel-fixbug`                                                                                                                                  |
| Shape a project              | `marvel-project`, `marvel-adr`, `marvel-to-tickets`, `marvel-grill`, `marvel-goal`                                                               |
| Design and document code     | `marvel-codebase-design`, `marvel-domain-modeling`, `marvel-architecture-docs`, `marvel-tdd`, `marvel-simplify`, `marvel-safe-rebase`            |
| Work from customer scenarios | `marvel-scenario-focused-engineering`, `marvel-sfe-frame`, `marvel-sfe-press-release`, `marvel-sfe-scenarios`, `marvel-sfe-walk`                 |
| Look at packs and lessons    | `marvel-tour`, `marvel-status`, `marvel-why`, `marvel-packs`, `marvel-lessons`, `marvel-explain`, `marvel-context`                               |
| Change packs and lessons     | `marvel-teach`, `marvel-from-review`, `marvel-retro`, `marvel-refresh`, `marvel-refresh-pack`, `marvel-validate`                                 |
| Maintain MARVEL              | `marvel-claude-update`                                                                                                                           |

- **One delivery order.** `/marvel-autonomous-work` takes a ticket through plan, build, verify, review when the risk
  calls for it, commit, triage, and reflect after the merge. The order is recorded in `tools/agent-skills/stages.json`,
  and each stage is also a skill you can run alone.
- **Review.** `/marvel-review` runs domain reviewers and bug-hunting angles over a diff in parallel, has a separate
  verifier try to refute each finding, and gives every finding that survives one of five dispositions.
- **Triage.** `/marvel-pr-triage` reads the review comments and CI results on a pull request, fixes what is real,
  answers the rest, and can keep watching until the pull request is clean.
- **Agents.** `autonomous-builder` and its `-hard` and `-strong` variants write code from a brief. `brief-critic` and
  `design-critic` read a plan before work starts. Eleven `review-*` agents each review a diff for one kind of problem:
  correctness, security, architecture, testing, docs, async Python, API resilience, observability, regex safety,
  gate safety, and prior lessons.
- **Removed:** the `marvel-explorer`, `marvel-planner` and `marvel-verifier` agents, the `marvel-evolve` and
  `marvel-health` skills, and the read-only `/marvel-investigate` command, which has no replacement.
- `marvel-domain-modeling`, `marvel-grill` and `marvel-to-tickets` are adapted from other open-source work. Each keeps
  the original text and its licence in an `upstream/` directory, and `marvel sync` checks for newer versions.

### Your repository's settings

The skills, the agents and the engine are written for any repository and install unchanged. What is specific to yours
goes in files that an update leaves alone.

- **`marvel/repo.json`** holds the settings the engine reads: the base branch, the commands `marvel verify` runs and the
  files each one covers, which packs a kind of subagent starts with, extra allow rules, trusted MCP servers, the review
  bot's name, and telemetry. Every setting has a default.
- **`marvel/conventions/`** holds what the skills and agents need to know about your repository: the ticket tracker,
  the test commands, the pull request rules. Each skill and agent reads `conventions/README.md` and its own file there
  before its first step. The release ships a template.
- **`marvel/tools/hooks/src/repo/extensions.ts`** is where you register your own edit gates, nudges, scans and verify
  planner in code.

### The verify command and the command line

`marvel/tools/hooks/scripts/marvel` is a new command line that works from any directory in the repository.

- `marvel verify` runs the checks you list under `verify.commands` for the files a change touches, and records the
  result. It refuses to report success when a check was dropped. The skills use it, so an agent has one command to run
  before it calls a change done.
- `marvel check refs`, `check stages`, `check lessons` and `check skills` find instruction files that name something
  that does not exist, flow skills that disagree with the stage order, lessons nothing delivers, and skill metadata
  that is out of date.
- `marvel query status`, `query health` and `query packs` report the current run, whether the hooks are working, and
  the packs.
- `marvel lesson <id>` prints one lesson. `marvel conflicts` checks a lesson against the others.
- `marvel review-context` gathers what a review needs for a diff: the changed files, the reviewers to use and the
  lessons that match.
- `marvel metric`, `marvel dispositions` and `marvel usage skills` report on merged pull requests, on replies to review
  findings, and on which skills are used.
- `marvel generate-settings` writes the hook registrations, and `marvel setup-token` saves a Claude token for the
  permission gate.

### Hooks and the engine

- **28 hook events are registered, up from 14.** Thirteen do work: `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
  `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `SubagentStart`, `SubagentStop`, `Stop`, `PreCompact`,
  `SessionEnd`, `WorktreeCreate` and `WorktreeRemove`. The rest are logged only.
- **The background process manages itself.** The hooks start one process for each worktree, talk to it over a Unix
  socket, and rebuild it when its source changes. `bin/marvel-daemon` is gone, and so are the HTTP server and the
  dashboard. Without `nc` each hook starts its own Node process instead.
- **Edit checks.** After an edit, the format and lint step you configure runs on the edited file, and its result is
  recorded.
- **The stop policy.** When the agent ends a turn, MARVEL may show you a note about unfinished tasks, a subagent that
  never reported back or a branch that has grown large. It never forces the agent to continue.
  [STOP_POLICY.md](marvel/tools/hooks/STOP_POLICY.md) describes it.
- **Agent worktrees.** The `WorktreeCreate` and `WorktreeRemove` hooks create and remove a worktree for an isolated
  subagent under `.claude/worktrees/`.
- **Run directory.** Each session writes its prompts, tool call summaries, injections, check results and outcome to
  `marvel/runs/`, which git ignores. A scrubber removes the tokens, keys and passwords it recognises first.
- **Removed:** the reflection loop that recorded predictions before a task and checked them afterwards.
  `/marvel-reflect` now only reviews your corrections.
- The engine also contains a hook adapter for Codex. This release does not install or configure it.

### Packs

- `code-quality`, `git-workflow`, `security` and `testing` now carry 6 lessons each. In 0.1.0 their lesson files were
  empty.
- Three packs are new: `claude-code` (27 lessons on working inside Claude Code), `marvel-discipline` (9 lessons on how
  an agent runs MARVEL's workflows) and `marvel-internals` (9 lessons on changing MARVEL's own code).
- Each pack has a `pack.json`. The schemas for it and for a lesson are `marvel/packs/_pack.schema.json` and
  `_lesson.schema.json`.

### Installer

`bin/marvel-init` was rewritten.

- It works in a repository that is not a Node project. The engine keeps its own dependencies in `marvel/tools/hooks/`.
- It adds its hooks, its MCP server and one permission to `.claude/settings.json` and `.mcp.json`, and keeps your own
  hooks and settings.
- It plans every change before it writes anything, and stops if a file it would replace has an uncommitted edit or a
  symlink would take it outside the repository.
- Run again, it updates MARVEL and leaves your files alone: `marvel/repo.json`, `marvel/conventions/`, your packs, your
  deny list and evaluator configuration, and `extensions.ts`. It updates `allowlist.json` rule by rule, so a rule you
  did not change follows MARVEL's version and a rule you added, changed or deleted stays that way.
- It keeps a skill or an agent you edited and names it. `marvel/.install.json` records what was installed.
- It runs on the bash that macOS ships and does not need `jq`.

### Data and network use

- **No telemetry by default.** `telemetry` in `marvel/repo.json` is `null` and nothing is sent. If you point it at an
  analytics project of your own, MARVEL sends that project nine kinds of event, which
  [marvel/README.md](marvel/README.md#what-leaves-your-machine) lists with what each carries.
- **The permission gate's model check is on by default and uses your Claude account**, through your Claude Code login or
  a token from `claude setup-token`. It does not use `ANTHROPIC_API_KEY`. One line in `marvel/security/config.json`
  turns it off.
- **`marvel/repo.json` is trusted configuration.** MARVEL runs the commands it lists and can allow commands and MCP
  servers without a prompt. Review a change to it as carefully as you review code.

### Requirements

- Node.js 26 or later (0.1.0 needed 24) and pnpm 12 (0.1.0 needed 10).
- macOS or Linux, with bash and git.
- `gh`, `jq`, `uv`, `nc` and GNU `timeout` are each needed by one part. The README says which.

### Tests and CI

- The engine ships with its tests: 120 suites and 5,429 tests, all passing on this tree.
- `tests/smoke-test.sh` installs MARVEL into a scratch repository that is not a Node project and already has a hook of
  its own, then checks that the hooks answer and the health query passes.
- A CI workflow runs the install, typecheck, build, tests, two shell test scripts and the smoke test on Ubuntu and
  macOS for every pull request.

### Removed

- The HTTP server, the dashboard and `bin/marvel-daemon`.
- The prediction and validation reflection loop.
- Learned gate rules and `marvel/security/learned.jsonl`.
- `.claude/commands/`. The commands are skills now.
- `docs/` and `marvel/specs/`. The documentation is in `README.md`, `marvel/README.md`, `marvel/TERMINOLOGY.md` and the
  files under `marvel/tools/hooks/`.
- `tests/validate-installation.sh`. `/marvel-status` and `marvel query health` report whether an installation works.
- Injection of `guardrails.md`. A rule the agent must see while it works has to be a lesson.

### Known limits

- Node versions below 26 and pnpm versions below 12 were not tried.
- The Codex skill mirror (`.agents/`) and `.codex/` are not included.
- The prebuilt native hook client is not included. The launchers fall back to shell.
- The health check expects all 28 hook events to be registered, including the ones that are only logged.

## 0.1.0

The first public release: hooks that injected each pack's `guardrails.md`, 13 slash commands, 7 agents, four starter
packs, a three-layer command gate with learned rules, an HTTP server with a dashboard, and a reflection loop that
recorded predictions before a task and checked them afterwards.
