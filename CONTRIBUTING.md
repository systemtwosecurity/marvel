# Contributing to MARVEL

## Set up

You need Node.js 26 or later and pnpm 12.

```bash
git clone https://github.com/systemtwosecurity/marvel.git
cd marvel
pnpm run setup
pnpm build
```

## Check a change

```bash
pnpm typecheck
pnpm build
pnpm test
pnpm smoke
```

`pnpm smoke` installs MARVEL into a scratch git repository and sends its hooks real input. The installer copies only
what git tracks, so `git add` a new file first. CI runs the same commands, and the tests of the pull request scripts:

```bash
bash marvel/tools/scripts/pr-triage-info.test.sh
bash marvel/tools/review/pr-comments-triage.test.sh
```

To run one test file:

```bash
cd marvel/tools/hooks && pnpm test src/lib/redact.spec.ts
```

## Layout

| Path                                            | Holds                                                                         |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| `marvel/tools/hooks/`                           | The engine: hook handlers, the command line and the MCP server, in TypeScript |
| `marvel/tools/scripts/`, `marvel/tools/review/` | Scripts the skills run                                                        |
| `marvel/packs/`                                 | The starter packs and the pack and lesson schemas                             |
| `marvel/security/`                              | Default command rules and the evaluator's configuration                       |
| `.claude/skills/`, `.claude/agents/`            | Skills and agents                                                             |
| `tools/agent-skills/`                           | The skill manifest and the order of the delivery stages                       |
| `bin/marvel-init`                               | The installer                                                                 |

## Packs and lessons

- Keep a pack to one subject, and write lessons that hold in any repository.
- State what to do. "Use `unknown` instead of `any` for untyped values" can be followed; "write good types" cannot.
- Give each lesson a way to reach an agent: files in `applies_to`, a trigger, or a situation.
  `marvel/tools/hooks/scripts/marvel check lessons` lists the ones that have none.
- Put a rule an agent must see in `lessons.jsonl`. Hooks do not inject `guardrails.md`.

## Skills

- List a new skill in `tools/agent-skills/manifest.json`.
- Leave out trackers, commands and paths that belong to one project. Tell the reader to look in `marvel/conventions/`.

## Command rules

The rules in the engine and in `marvel/security/` decide which commands run on other people's machines. An allow rule
must be safe with any arguments the pattern accepts. A deny rule must be wrong for nearly everyone. Leave the rest to
Claude Code's permission prompt. Add a test for a command that should match and one that should not.

## Pull requests

This repository is published from a source tree its maintainers keep elsewhere, and each release replaces the files
here with a fresh copy. A pull request is still the way to propose a change: a maintainer reviews it here, applies it to
the source, and it arrives with the next release. The pull request is closed with a link to that release instead of
being merged, because a change merged only here would be overwritten.

- Branch from `main`.
- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `refactor:`, `test:`,
  `chore:`. Say in the body why the change is needed.
- Add a test for a behavior change.

## Report a problem

Open an issue with what you did, what you expected and what happened. Include the output of
`marvel/tools/hooks/scripts/marvel query health`. The hook log is `mhd-<your user id>/p-project-<hash>.log` in your
temporary directory (`$TMPDIR`, or `/tmp`). It can contain commands from your sessions, so read it before you share it.

## License

Your contribution is licensed under the Apache License 2.0, the license of this project. Copyright 2026 Detections AI.
