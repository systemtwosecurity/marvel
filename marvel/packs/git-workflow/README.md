# git-workflow

Conventions for commits, branches, protected branches and pull requests. The pack assumes that `main` is protected and
that changes reach it through pull requests.

## What it covers

- Commit messages: Conventional Commits subjects, and a body that gives the reason
- Commit contents: one logical change per commit
- Protected branches: no direct pushes to `main`, no force pushes to `main` or a shared branch
- Pull requests: a focused diff, green CI before review, every comment addressed before merge

## When its lessons are injected

These rules depend on what the agent is doing, not on which file is open, so every lesson has `scope` "universal" and
the pack has no `applies_to`. Each lesson reaches the agent in two ways:

- At session start, the lesson's `applies_when` line is listed with an id. The agent fetches the full rule with
  `marvel_search_lessons` when the moment arrives.
- Before a matching shell command, such as `git commit`, `git push --force` or `gh pr merge`, the full rule is injected
  through the lesson's `applies_on_command` patterns.

`guardrails.md` holds the same conventions for human readers, plus branch naming in full. It is not injected.

## Adding to it

- `/marvel-teach` adds a rule you already know, such as your own branch name format.
- `/marvel-reflect` proposes lessons from the corrections made during a session.

If your repository uses a different convention, edit the lesson in `lessons.jsonl` and the matching section of
`guardrails.md` together.
