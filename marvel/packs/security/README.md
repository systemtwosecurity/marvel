# security

Security rules for application code: validating input, handling secrets, building queries, returning
errors, checking access and adding dependencies. The rules assume no particular framework.

## When its lessons are injected

- **On an edit to a file that a lesson names.** API, route, controller and handler folders get the
  input, access and error lessons. Middleware folders get the access and error lessons, and auth
  folders the access lesson. Database folders get the query lesson, config files the secrets lesson,
  and dependency manifests the dependency lesson.
- **On an edit whose new text matches.** Reading a request body, assigning a literal to something
  named like a secret, building SQL from strings, returning an exception's message, or adding a route
  brings up the matching lesson in any folder.
- **On a command.** Installing a named package brings up the dependency lesson.

A content match is a prompt to think, not a verdict: a fake key in a test is fine.

`guardrails.md` states the same rules for a person to read, plus a few with no lesson of their own.
It is not injected.

## Adding to it

- `/marvel-teach` adds a rule you already know, such as which validator your project uses.
- `/marvel-reflect` turns corrections from the current session into lessons.

Give each new lesson a way to be injected: `applies_to.paths`, or a command or content trigger. A
lesson with only `applies_to.extensions` does not bring this pack up by itself. If your routes or
queries live in folders with other names, add those folders to the lessons' `applies_to.paths`.
