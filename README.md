# MARVEL

MARVEL is a set of hooks, skills and agents for [Claude Code](https://code.claude.com/docs/en/overview) that you install
into your own git repository. It puts your project's lessons in front of the agent when they apply, checks shell
commands before they run, and gives the agent a set of workflows for taking a change from a ticket to a merged pull
request.

## What's new in 0.2.0

Version 0.2.0 replaces 0.1.0 with the engine, skills, agents and packs that MARVEL's maintainers use every day. It is a
rewrite: [install it again](#upgrading-from-010) instead of merging it.

- **Lessons reach the agent in more ways.** They are added by file, by command, by the text of an edit, by a failed
  command, by prompt and by situation, and the agent can search every pack with the `marvel_search_lessons` tool. In
  0.1.0 the starter packs had no lessons and only `guardrails.md` was injected.
- **39 skills and 16 subagents replace the 13 slash commands and 7 agents.** `/marvel-autonomous-work` takes a ticket
  through plan, build, verify, review, commit and triage, and each stage is a skill you can run alone.
- **The command gate was rebuilt.** It parses each command and checks it against fixed allow and deny rules. A Claude
  model can refuse a request the rules did not decide and can never approve one. The gate no longer learns rules from
  your approvals.
- **Your repository's specifics live in files you own.** `marvel/repo.json` holds the engine's settings and
  `marvel/conventions/` holds what the skills need to know about your tracker, tests and pull requests. An update
  leaves both alone.
- **One command runs your checks.** `marvel verify` runs the commands you list for the files a change touches, and the
  skills use it before they call a change done.
- **Seven packs ship with 69 lessons.** `claude-code`, `marvel-discipline` and `marvel-internals` are new.
- **The installer keeps your files.** `bin/marvel-init` works in a repository that is not a Node project, merges into
  your existing Claude Code settings, and on an update replaces only what it installed and you did not change.
- **No telemetry by default.** Nothing is sent unless you point `marvel/repo.json` at an analytics project of your own.
- **Gone:** the dashboard, the HTTP server, `bin/marvel-daemon`, the prediction loop, and `.claude/commands/`.

[CHANGELOG.md](CHANGELOG.md) has the full list.

## How it works

Installing MARVEL registers its hooks in `.claude/settings.json`. They run on their own in every Claude Code session.

**Packs and lessons.** A pack is a directory under `marvel/packs/` that covers one subject, such as testing or git. Its
rules are lessons: one JSON object per line in `lessons.jsonl`, each with a title and the action to take. A pack's
`guardrails.md` holds the same subject as prose for people and reviewers. Hooks never inject it.

**Injection.** Before the agent edits a file, MARVEL adds the lessons that match the file to the agent's context, at
most 4 lessons and 1,600 characters an edit. A lesson can also name a command, a piece of new text or a failed command
that brings it up. A prompt you type can match lessons too.

**Situation triggers and lesson search.** Some rules hold whatever file is open. At session start the agent gets a list
of the moments they apply to, such as "About to open a pull request that builds on another unmerged one", each with an
id. It looks up the rule when it reaches that moment. The `marvel_search_lessons` tool, served by the `marvel` MCP
server, does that lookup and searches every pack.

**Corrections.** Your prompts are recorded in a local run directory, and one that corrects the agent is marked.
`/marvel-reflect` shows you those corrections and turns the ones you approve into lessons. `/marvel-teach` adds a lesson
directly. Nothing becomes a lesson without your approval.

**The command gate.** Before a Bash command runs, MARVEL checks it against deny rules: removing system directories,
piping a download into a shell, force-pushing to `main`, formatting a disk, uploading data with `curl` and similar. A
match is refused. When Claude Code is about to ask you for permission, MARVEL allows commands on its allowlist, refuses
those that match a deny rule, and asks a small Claude model about the rest. That model can refuse a command. It can
never approve one: if it sees no problem, you get Claude Code's normal permission prompt.

**The stop policy.** When the agent ends a turn, MARVEL may show you a note about unfinished tasks, a subagent that
never reported back or a branch that has grown large. It never forces the agent to continue. Claude Code's `/goal` does
that when you want it.

**The verify command.** `marvel/tools/hooks/scripts/marvel verify` runs the checks you list in `marvel/repo.json`. The
skills use it, so an agent has one command to run before it calls a change done.

**Conventions.** The skills and agents are written for any repository. What is specific to yours, such as the ticket
tracker, the test commands and the pull request rules, goes in `marvel/conventions/`, which they read first. You do not
edit the skills.

## Requirements

- macOS or Linux, with bash and git
- Node.js 26 or later
- pnpm 12
- Claude Code

The repository you install into does not have to be a Node project. The engine keeps its own dependencies in
`marvel/tools/hooks/`.

Some parts need more:

- `gh`, signed in, for the skills and commands that read pull requests
- `jq` for the pull request triage scripts
- `uv` for `marvel/tools/scripts/get_pr_comments.py`
- `nc` with Unix socket support for the fast path. Without it each hook starts its own Node process.
- GNU `timeout` on macOS (`brew install coreutils`), so a hook can rebuild the engine by itself after its source changes

## Install

```bash
git clone https://github.com/systemtwosecurity/marvel.git
marvel/bin/marvel-init /path/to/your-repository
```

The installer:

- copies `marvel/`, the skills, the agents and `tools/agent-skills/`, as far as git tracks them in the clone
- adds its hooks, its MCP server and one permission (`marvel_search_lessons`) to `.claude/settings.json`, and keeps your
  own hooks and settings
- adds the `marvel` server to `.mcp.json` and MARVEL's local data to `.gitignore`
- installs and builds the engine in `marvel/tools/hooks/`

It leaves out the engine's own test files, which your test runner would otherwise try to run. `marvel/.install.json`
records what was installed, so that an update can tell MARVEL's files from yours.

Then:

1. Review the changes and commit them. The built engine is not committed, so each teammate runs
   `cd marvel/tools/hooks && pnpm install && pnpm build` once in a new clone or worktree. Until then the hooks, the
   command gate included, may do nothing there.
2. Fill in `marvel/conventions/README.md`.
3. List your checks under `verify.commands` in `marvel/repo.json`.
4. If your linter, formatter or type checker covers the whole repository, exclude `marvel/tools/`,
   `tools/agent-skills/`, `.claude/skills/marvel-*/` and the MARVEL agents in `.claude/agents/`. An update keeps a skill
   or an agent that differs from what was installed, so one that a formatter rewrote is no longer updated.
5. Start a new Claude Code session and run `/marvel-tour`. `/marvel-status` shows whether the hooks are working.

### Updating

Pull the MARVEL clone and run `marvel-init` again. It updates the engine, the skills and the agents.

- **Your files are left alone:** `marvel/repo.json`, `marvel/conventions/`, a pack that already exists,
  `denylist.json` and `config.json` in `marvel/security/`, and `marvel/tools/hooks/src/repo/extensions.ts`. A starter
  pack you deleted stays deleted.
- **`marvel/security/allowlist.json` is updated rule by rule.** A rule you did not change follows MARVEL's version, so a
  rule that was tightened or withdrawn takes effect. A rule you added, changed or deleted stays that way.
- **If you edited a skill or an agent**, or had one of the same name, your file is kept and the installer names it.
- **Any other file under `marvel/` is replaced**, and the installer names the ones you had edited. It stops before it
  writes anything if such an edit is not committed, or if a symlink would take it outside the repository.

End your Claude Code sessions in the repository afterwards, so that the next one starts the new engine.

### Upgrading from 0.1.0

Version 0.2.0 is a rewrite. Install it again instead of merging it:

1. End every Claude Code session in the repository.
2. Delete `marvel/tools/`, `marvel/security/` and `.claude/commands/marvel-*.md`. In `.claude/agents/`, delete
   `marvel-explorer.md`, `marvel-planner.md`, `marvel-verifier.md`, `review-architecture.md`, `review-correctness.md`,
   `review-security.md` and `review-testing.md`. In `.claude/skills/`, delete `marvel-evolve/`, `marvel-health/` and
   `marvel-reflect/`. Keep a copy of any you changed.
3. Delete the starter packs you did not change: `code-quality`, `git-workflow`, `security` and `testing` under
   `marvel/packs/`. Their lesson files were empty in 0.1.0, and an existing pack is not replaced.
4. Run `marvel-init`. It replaces the old hook registrations.

What changed for someone who used 0.1.0 ([CHANGELOG.md](CHANGELOG.md) lists everything):

- Commands are now skills. You still type `/marvel-plan`, `/marvel-build` and so on. The read-only investigation command
  has no replacement.
- The dashboard, the HTTP server and `bin/marvel-daemon` are gone. The hooks start and stop their background process
  themselves.
- The reflection loop that recorded predictions before a task is gone. `/marvel-reflect` now only reviews your
  corrections.
- The command gate no longer learns rules from approvals, and it does not read `marvel/security/learned.jsonl`.
- `guardrails.md` is no longer injected. A rule the agent must see while it works has to be a lesson.

## Data and network use

MARVEL sends no telemetry unless you set `telemetry` in `marvel/repo.json` to a project of your own. Sessions, prompts
and tool summaries are written to `marvel/runs/`, which git ignores.

**The permission gate uses your Claude account by default.** When Claude Code is about to ask for permission and no rule
decides, the gate sends the request to a Claude model (Haiku unless you change it) through the Claude Agent SDK. For a
Bash command that is the command and its description. For another tool it is the tool's name and up to 400 characters of
its input. A scrubber first removes the secrets it recognises. The model may read files on your machine to judge a
request. It uses your Claude Code subscription login (`claude /login`), or a token from `claude setup-token` that you
put in `CLAUDE_CODE_OAUTH_TOKEN` or save with `marvel/tools/hooks/scripts/marvel setup-token`, and its use counts
against that account. It does not use `ANTHROPIC_API_KEY`: MARVEL removes that key from the check's environment. If an
API key is your only credential, the check cannot run and you get Claude Code's normal prompt. It also stops when one
background process has spent the `max_cumulative_cost_usd` in the configuration.

To turn it off for the repository, set `enabled` to `false` in `marvel/security/config.json`:

```json
{ "agent_evaluator": { "enabled": false } }
```

To turn it off only for yourself, put this in `marvel/security/local.json`, which git ignores:

```json
{ "agentEvaluator": { "enabled": false } }
```

**`marvel/repo.json` is trusted configuration.** MARVEL runs the commands it lists (edit checks after an edit, and your
verify commands), and it can allow commands and MCP servers without a prompt. Review a change to it, or to anything
under `marvel/security/`, as carefully as you review code.

**The command gate guards against accidents. It is not a security boundary** against an agent that is trying to get
around it. Know its limits before you rely on it:

- It reads the text of a command. It does not see what a script, package task, test runner or build does once it
  starts, and many of those are allowed.
- Its deny rules do not see commands inside a shell `coproc` block, and it cannot always tell what a variable holds,
  for example a start-up file named through `BASH_ENV=$x`.
- An allowed command can still write ordinary project files, through a redirection or through a tool's own output
  option. That includes `package.json` and the files of a git hook manager. `git add` and creating a branch are
  allowed, and both change the repository's git data.
- MARVEL's own files (`marvel/repo.json`, `marvel/security/`, the engine's code, `.claude/`, `.mcp.json`, the git
  directory and your home dotfiles) are recognised by path. A path hidden behind a wildcard or a variable can be missed
  when it is an argument instead of a redirection target, and so can `marvel/security` named as a directory. Other
  places that run code later, such as `.envrc`, `~/bin` and `~/Library/LaunchAgents`, are not on the list.
- An allowed AWS read can return a secret that someone stored in configuration, such as a function's environment
  variables, and `AWS_PROFILE` can select a profile that sets its own endpoint.
- An allowed `curl` is read-only, but it can put data in the URL it requests, and it follows the settings in your own
  `~/.curlrc`.
- The allow list of the checkout a session starts in applies in every directory. A stricter allow list in another
  repository does not narrow it; that repository's deny rules do apply.

The allow and deny rules keep working without it. [marvel/README.md](marvel/README.md#what-leaves-your-machine) lists
everything that uses the network.

## Skills

Start with `/marvel-autonomous-work` to take a ticket through every stage, or run one stage by its own skill.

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

The agents in `.claude/agents/` are used by those skills: `autonomous-builder` and its `-hard` and `-strong` variants
write code from a brief, `brief-critic` and `design-critic` read a plan before work starts, and the `review-*` agents
each review a diff for one kind of problem.

## Starter packs

`code-quality`, `git-workflow`, `security` and `testing` hold general rules. `claude-code` covers working inside Claude
Code, `marvel-discipline` how an agent runs MARVEL's workflows, and `marvel-internals` changes to MARVEL's own code.
Edit them, delete them, or add your own.

## Documentation

- [CHANGELOG.md](CHANGELOG.md): what changed in each release
- [marvel/README.md](marvel/README.md): the installed directory, configuration, packs and hooks
- [marvel/TERMINOLOGY.md](marvel/TERMINOLOGY.md): glossary
- [marvel/conventions/README.md](marvel/conventions/README.md): the template for your repository's conventions
- [marvel/tools/hooks/README.md](marvel/tools/hooks/README.md): each hook in detail
- [marvel/tools/hooks/ARCHITECTURE.md](marvel/tools/hooks/ARCHITECTURE.md): the engine
- [marvel/tools/hooks/STOP_POLICY.md](marvel/tools/hooks/STOP_POLICY.md): the stop policy
- [CONTRIBUTING.md](CONTRIBUTING.md): how to change MARVEL

The engine also contains a hook adapter for Codex. This version does not install or configure it.

## License

Apache License 2.0. Copyright 2026 Detections AI. See [LICENSE](LICENSE).
