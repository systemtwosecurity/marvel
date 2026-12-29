# Presenting Findings

Present findings grouped by severity in a **two-layer format**: a one-line
summary table per severity for at-a-glance scanning, then a detail block per
finding for the actionable content.

**Why two layers.** The findings schema
(`marvel/tools/code-review/src/types/findings-schema.json`) has multi-line
fields: `code_flow`, `suggested_fix` (often a diff hunk), and `description`.
Markdown tables can't hold newlines, fenced code blocks, or unescaped pipes, so
cramming a finding's full content into one cell silently breaks the table. The
summary row is the scannable index; the detail block holds everything the table
can't.

## Rules that keep the table intact

Summary-row cells must be single-line:

- **Finding**: the schema `title` (≤120 chars), one line, no code blocks,
  escape any `|` as `\|`.
- **File:Line**: `` `path:start_line` ``.
- **Source**: the comma-separated `found_by` list.
- **Confidence**: `HIGH` or `MEDIUM` (from the verifier verdict: CONFIRMED →
  HIGH, PLAUSIBLE → MEDIUM).
- Never put `description`, `code_flow`, or `suggested_fix` in the table.

Detail block per finding: an `####` header with the finding's index and title
(stable anchors), then prose for the description and bulleted structured fields.
Render `code_flow` as a numbered list (one step per line) and `suggested_fix` as
a fenced ` ```diff ` block (or the appropriate language). Render section headers
in title case (`### Critical`, `### High`, `### Medium`, `### Low`); omit any
severity with zero findings.

## Severity (matches the schema: lowercase, four levels)

- **critical**: exploitable vuln with a concrete attack path, data corruption
  with a triggered scenario, or production-down failure mode.
- **high**: runtime crash, missing test for a documented contract, or
  framework-level violation, with a concrete trigger.
- **medium**: logic error, weak/incomplete test, pack-guardrail violation
  without an immediate failure trigger, or a **reuse/dedup** finding (Angle F;
  re-implemented helper/type/validator; DRY-convention drift).
- **low**: **simplification** (Angle G), **module-depth/design** (Angle H;
  pass-through, speculative seam, missed deepening, leaked invariant),
  style-adjacent, advisory pack lesson, or minor pattern deviation.

Cleanup & design findings (Angles F/G/H) are capped at medium/low so they never
outrank a real bug. Prefix their `title` with `cleanup:` (F/G) or `design:` (H)
so they read as quality, not correctness, at a glance.

Sort critical → high → medium → low, then by file path.

## Worked example

Outer fence uses four backticks so the inner ` ```diff ` doesn't close it early.

````markdown
## Review Results

**Files reviewed:** 12 | **Reviewers run:** 4 | **Verified findings:** 1 critical, 2 high

### Critical

| #   | Finding                                  | File:Line          | Source   | Confidence |
| --- | ---------------------------------------- | ------------------ | -------- | ---------- |
| 1   | Auth guard returns `true` in catch block | `auth.guard.ts:28` | security | HIGH       |

#### 1. Auth guard returns `true` in catch block — `auth.guard.ts:28-35`

Any error during JWT verification is swallowed and the guard returns `true`,
allowing unauthenticated access to every protected route.

- **Trigger:** any malformed or expired JWT.
- **Verdict:** CONFIRMED.
- **Code flow:**
  1. `auth.guard.ts:23` [SOURCE] — JWT extracted from header
  2. `auth.guard.ts:28` [FLOW] — `try { verify(...) }`
  3. `auth.guard.ts:29` [SINK] — `catch { return true }`
- **Suggested fix:**
  ```diff
  -    } catch (err) {
  -      return true;
  +    } catch (err) {
  +      throw new UnauthorizedException(err.message);
       }
  ```
````

## Dispositions

Every presented finding ends with exactly one of five dispositions: **fixed**,
**said wrong**, **intentional**, **did not matter** or **ticketed**. The
"disposition menu" in `marvel-pr-triage`'s `references/workflow.md` defines
each one, and the triage skill uses the same five. This file does not define
them again. When the review is done, list each finding with its
disposition.

## Supporting tables (include only when non-empty)

**Pack Compliance**: pack | rule | status (Pass / Violation in `file:line`).

**Consensus Findings**: findings multiple reviewers independently flagged;
columns finding | reviewers | confidence. Independent agreement is a strong
signal; surface it so the user weights it.
