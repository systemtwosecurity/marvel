# Working on MARVEL

This repository is the source of MARVEL and also runs it: its own hooks are registered in `.claude/settings.json`.

## MARVEL

- Overview: `README.md`. The installed directory: `marvel/README.md`. Terms: `marvel/TERMINOLOGY.md`.
- The engine is `marvel/tools/hooks/`, a pnpm project of its own. Read its `README.md` and `ARCHITECTURE.md` before you
  change it.
- An injected lesson is a rule for the file or command at hand. If one seems wrong for the case, say so.

## Commands

Run these from the repository root:

- `pnpm run setup` installs the engine's dependencies.
- `pnpm typecheck`, `pnpm build` and `pnpm test` check the engine. Run all of them before you call a change done.
- `pnpm smoke` installs MARVEL into a scratch repository and checks that the hooks answer. Run it after a change to
  `bin/marvel-init`, `.claude/settings.json` or a script in `marvel/tools/hooks/scripts/`.

## Rules

- Skills, agents and packs are written for any repository. Put nothing in them that is true of only one project. That
  belongs in the project's `marvel/conventions/`.
- `bin/marvel-init` runs on stock macOS: bash 3.2, no GNU tools, no `jq`.
- The installer never overwrites a file that holds the adopter's decisions, and a second run changes nothing.
- A new hook event goes in `.claude/settings.json`, which the installer merges into the adopter's settings.
