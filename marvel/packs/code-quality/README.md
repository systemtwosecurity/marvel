# code-quality

A starter pack for TypeScript and JavaScript. Its lessons cover:

- type safety: `unknown` instead of `any`, discriminated unions, explicit public signatures
- error handling: handled promise rejections, errors that carry context
- readability: named constants instead of magic values

## When its lessons are injected

MARVEL considers this pack when an agent edits a `.ts`, `.tsx`, `.js` or `.jsx` file (`applies_to` in `pack.json`). The lessons about types apply to `.ts` and `.tsx` files only.

Three lessons also have a content trigger. They are injected when an edit adds the code they warn about: the `any` type, an async callback passed to `forEach`, or an empty catch block.

`guardrails.md` is the full list of rules, written for people to read. The hooks do not inject it when an agent edits a file: they inject only lessons from `lessons.jsonl`. A MARVEL review (`/marvel-review`) also reads `guardrails.md`.

## Adding to it

- `/marvel-teach` adds a rule you already know you want.
- `/marvel-reflect` proposes lessons from the corrections made during a session.

Write a lesson for a rule that agents get wrong in your repository. Leave out what your linter, formatter or compiler already reports. If a lesson contradicts a convention of your codebase, change or delete it: the pack is a starting point.
