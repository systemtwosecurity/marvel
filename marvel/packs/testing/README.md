# testing

Rules for writing tests that fail when the behavior breaks and stay green when it does not. They hold for any
language and any test framework.

The lessons cover six points:

- mocking only at system boundaries
- asserting the exact value
- testing behavior through the public interface
- keeping tests independent of each other
- covering edge cases and error paths
- testing one action per test, under a name that states the result

## When the lessons are injected

- **Before an edit to a test file.** `pack.json` matches `*.test.*`, `*.spec.*`, `*_test.*` and `test_*.py`. If your
  test files are named differently, add your pattern to `applies_to.paths`.
- **When an edit adds a certain text.** Two lessons also have a content trigger: one fires on a mock of a module by
  relative path, the other on a loose assertion such as `toBeTruthy()`.

MARVEL shows a few lessons per edit, so a session may see them over several edits. An agent can also find them with the
`marvel_search_lessons` tool.

## Adding to this pack

- `/marvel-teach` adds a rule you already know you want.
- `/marvel-reflect` proposes lessons from the corrections you made during a session.

Lessons live in `lessons.jsonl`, one JSON object per line. `guardrails.md` holds the same rules for people to read; it is
not injected, so a rule that agents must follow needs a lesson.
