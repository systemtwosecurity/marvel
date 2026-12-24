# PR Triage


# Context

You are an expert software engineer validating and fixing potential issues identified by automated code review tools (a PR review bot, a code scanner, etc.) and human reviewers in GitHub PR review comments.

## Current Branch & PR Info

Run this command and read its output. Without a number it reads the PR of the checked-out branch:

```bash
marvel/tools/scripts/pr-triage-info.sh [<PR number>]
```

## Your Task

<invocation-args>

**Accepted argument formats:**
- No arguments → triage all unresolved findings on the current branch's PR
- PR number or URL → triage that specific PR (checkout the branch first)
- Specific finding text → focus on that single finding only

### Workflow

#### 1. Check CI Status First

The script output includes a **CI Status** section. If CI is failing:
- Fix CI failures before triaging review comments: review bots may re-run after CI fixes and post new/different findings
- If the CI failure is unrelated to this PR (flaky test, infra issue), note it and proceed with triage

#### 2. Understand the PR

Before looking at individual findings, build context on what this PR does:

```bash
# Read the PR description
gh pr view <PR_NUM> --json title,body --jq '"\(.title)\n\n\(.body)"'

# Get a summary of what changed
git diff main...HEAD --stat
```

Understanding the PR's purpose helps you assess whether findings are relevant and avoids wasting time on false positives that a holistic view would immediately dismiss.

#### 3. Classify Findings

Before diving into validation, classify each finding along two dimensions:

**Source type: human vs. automated:**

| Source | Treatment |
|--------|-----------|
| **Human reviewer** (team member) | High deference. Fix unless you can prove it's clearly wrong. Human reviewers have context about the codebase, team conventions, and business logic that automated tools lack. |
| **Automated tool** (a PR review bot, a code scanner) | Full validation gauntlet. These tools have high false-positive rates. Every finding must be proved or disproved with code evidence. |

**Scope: in-scope vs. pre-existing:**

```bash
# Get the files and lines changed in this PR
git diff main...HEAD --unified=0
```

- **In-scope**: Finding is on code added or modified in this PR → fix it now
- **Pre-existing**: Finding is on untouched code → defer it (to the program's follow-up ticket when there is one, otherwise a new ticket) unless it's a security issue actively exploitable via the new code

**Proportionality: disposition menu (closed):**

Every verified finding gets exactly ONE of these five dispositions. This list is the one statement of them: `marvel-review`'s presentation step points here, and the PR review bot's prompt should too, if the repository has one. Each names the reply marker (step 10) that records it.

- **Fixed**: the minimum change consistent with the finding's realistic harm on this system. Marker `fixed`, or `fixed-elsewhere` when another PR carries the fix.
- **Said wrong**: the finding is refuted with evidence: production data, an installed-source trace, a guard that rules the trigger out. Marker `refuted`.
- **Intentional**: the mechanism is as described and the behaviour is deliberate or an owner decision. Marker `declined reason=intended`, or `accepted-risk` when the user approved the risk.
- **Did not matter**: the mechanism is real and no observed input reaches it, so nothing changes. Marker `declined reason=unobserved`.
- **Ticketed**: the finding is real and the fix belongs elsewhere: a WAF/ALB/edge rule, a follow-up PR, or code this PR did not touch. File the ticket, or add to the work's follow-up ticket. Marker `ticketed`, or `preexisting` for untouched code.

"Implement the suggested fix as written" is not on the menu: the suggestion is input; the diff's intent is the constraint. Proportionality is calibrated-to-risk, not minimal-always: when the right fix is genuinely in reach of the PR, do it in the PR; the test is "what would the risk owner ask for," not "what is the smallest diff."

#### 4. Prioritize and Deduplicate

**Ordering:** Work through findings in this order:
1. Human reviewer comments (highest priority)
2. HIGH severity automated findings on in-scope code
3. MEDIUM severity automated findings on in-scope code
4. LOW severity automated findings on in-scope code
5. Pre-existing findings (usually deferred)

**Deduplication:** Multiple tools often flag the same underlying issue. Group findings that point to the same code location or the same root cause. Address them once and reply to all related comments together.

**Batching:** When multiple findings share a pattern (e.g., 5 similar missing null checks), batch them into a single fix + test cycle rather than doing an individual test loop for each.

**LOW advisories:** the script lists them under `### Latest Review`, also after the summary got a reply. Answer all of a round's LOW advisories in one PR reply, not one reply each. When the work has a follow-up ticket, a deferred advisory goes there as a comment rather than into a new ticket or another fix round. Say in the reply which advisories are worth doing and which you refuted: the ones worth doing and not refuted ship together in one follow-up PR after every PR of the work merges (`marvel-autonomous-work` owns that step).

**Merging:** before you merge or enable `gh pr merge --auto`, confirm that every blocking finding in the latest review summary on the current head was fixed (a new head with a new review) or refuted with evidence in a triage reply. Green CI and resolved threads don't show this: a blocking finding can sit only in the summary, and STATE: CLEAN only records that the summary got a reply.

#### 5. Thorough Validation (REQUIRED)

**Every automated finding MUST be rigorously validated.** Do not dismiss or accept findings without concrete evidence.

For each finding:
- **Read the affected code** and trace the complete code flow (callers, callees, data flow)
- **Gather evidence** by examining related code, tests, and documentation
- **Prove or disprove** the finding with specific code references and line numbers
- **Document your analysis** with code samples showing why the finding is valid or invalid

**Validation checklist:**
- [ ] Traced the code path from entry point to the flagged location
- [ ] Checked if existing safeguards/validation already address the concern
- [ ] Verified assumptions about data sources, user input, and trust boundaries
- [ ] Examined similar patterns elsewhere in the codebase for consistency

**Do NOT:**
- Dismiss findings based on assumptions without verifying in code
- Accept findings at face value without understanding the full context
- Skip validation because a finding "looks correct" or "seems unlikely"

#### 6. Fix Verified Bugs

For findings confirmed as valid bugs, choose the evidence the way `marvel-tdd` does. A behavior bug gets a test that fails before the fix. A finding in text or configuration gets the existing checks and direct verification:

**Step 0: Generalize before fixing — fix the class, not the instance**
- State in one sentence the invariant this finding violates
- Enumerate EVERY path in the diff and the touched modules that could violate the same invariant (grep/Explore
  sweep: do not rely on the finding list; the reviewer enumerates, and a fixer who only patches named instances
  hands the reviewer the sibling violations for the next round)
- **A scripted fix gets no MARVEL lessons: search them yourself.** Per-file injection fires only on `Edit`/`Write`
  carrying a `file_path` (the `toolName === 'Edit' || toolName === 'Write'` branch in
  `marvel/tools/hooks/src/hooks/pre-tool-use.ts`), so a `sed`/`perl -pi`/python rewrite loop changes files with no
  lesson in view. Search by domain noun before you fix. Three rules this checklist keeps catching are worth a search
  each: scope a rationale comment to what the code does and name what it excludes; a predicate that narrows which
  record you READ must also gate the WRITER targeting it; and removing one allowlist verb does nothing if a sibling
  verb has the same capability. This narrows the gap; nothing enforces the search.

- **Read the finding's `Trigger` line first, if it has one.** A reviewer that writes the line labels each trigger
  `observed` (it cites the artifact), `constructed` (reasoned out; it says what was not run, and for an outside tool names the check that decides it) or
  `static` (the defect is in the text or config and needs no input). A `static` finding needs no trigger check. For a
  `constructed` one, run the check it names before anything else. Treat a finding with no
  `Trigger` line as constructed.
- **Verify the finding's TRIGGER before you fix it.** A CI finding arrives with a concrete-looking input, which
  makes the trigger look established, but the reviewer usually constructed it. Check whether that input actually
  OCCURS: fetch the artifact it cites, grep the corpus, `git ls-files` the path, read the template that specifies
  the format. State what you checked in the disposition reply, in one line; "verified: the cited comment contains
  no such line", or "unverified: constructed input, ticketed". A constructed trigger is a legitimate report and a
  legitimate ticket; it is not a diff, unless the fix is pure deletion. A fix driven by a fetched artifact tends to
  hold; a fix driven by a constructed trigger tends to be reverted or re-fixed even though its full test suite
  passed, because it was verified against the hypothesis rather than against reality. **Claims terminate at
  artifacts, never at other claims**: re-run the grep, do not re-read your earlier answer.

- **If the finding touches a shared CONTRACT — a message format, marker, status/severity field, posting channel,
  a file other tooling parses, or a prompt clause another surface depends on — enumerate its producers and
  consumers before designing the fix.** `rg --hidden` the marker/field/format repo-wide (scripts, workflows,
  skills, packs, specs, tests), walk symbols with the LSP where types are involved, `marvel_search_lessons` the
  domain noun, and read the workflow steps that gate the channel. Every hit is either "unaffected because …" or a
  carrier this fix must handle: list them in the disposition reply. A fix designed from the finding's own text
  discovers those consumers one per review round instead.
- Fix all violating sites in the same commit and list the sites checked in the finding's disposition reply

**Step 1: For a behavior bug, write a failing test first**
- Write a test that reproduces the bug or verifies the missing behavior
- Run it and **watch it fail**: this proves the test catches the issue
- If the test passes immediately, you're testing the wrong thing

**Step 2: Present fix plan**
- In one-shot mode, show the user the failing test and proposed implementation and wait for approval
- In watch mode, proceed without stopping

**Step 3: Implement minimal fix**
- Write the simplest code to make the test pass
- Run tests to verify the fix works and nothing else breaks
- Minimal means consistent-with-realistic-harm (the disposition menu in step 3, Classify Findings), not "as the reviewer wrote it"
- When the correct control layer is outside this repo (ALB/WAF/edge), choose the ticket disposition instead of building in-process machinery

**DRY & Reuse Requirements:**

Before writing new code, **search the codebase first**:
- Check the repository's shared packages for existing utilities (e.g., `@acme/utils`, `@acme/auth`)
- Check the current service/app for existing helpers, validators, or patterns
- Look for similar implementations elsewhere in the codebase

**Prefer standard libraries:**
- Use established libraries over custom implementations (e.g., `zod` for validation, `date-fns` for dates)
- Use language built-ins when sufficient (e.g., `Array.prototype.filter` over lodash `_.filter`)
- Check `package.json` for already-installed libraries before adding new dependencies

**Do NOT:**
- Reimplement validation logic that exists in shared types or schemas
- Write custom error handling when the framework in use already has a pattern for it
- Add new dependencies when existing ones cover the use case
- Copy-paste code: extract to shared utility if used in multiple places

**Impact Analysis (REQUIRED before implementing):**

**Do NOT rely solely on tests passing.** Tests may have gaps. Before changing any code:

**First, name the triggering input: correct is not the same as warranted.** A review finding is a *hypothesis about
input*: it describes a value that would break the code, not one anybody has seen. Confirming the mechanism proves the
hypothesis is coherent, never that the input occurs. State in one line what real input requires this fix and where you
saw it: the corpus, prod data, the ticket's own artifact, the failing test. If you cannot name one, **ticket it and
move on**, even though the finding is real and the fix is small. Where the data is *available* (an eval corpus, a
sampleable table, a reprocess recipe), "I did not check" is not the same as "unobserved": go look, because that check
also tells you whether the PR's original fix works.

1. **Trace all callers**: Find every place that calls the function/method you're changing
   - Use grep, LSP references, or search to find all usages
   - Include indirect callers (functions that call functions that call your code)

2. **Understand the contract**: What do callers expect?
   - Return type, shape, and possible values
   - Side effects (database writes, events emitted, state changes)
   - Error handling behavior (what exceptions, when thrown)

3. **Identify implicit dependencies**: Code may depend on:
   - Specific error messages (caught and handled elsewhere)
   - Return value structure (destructured by callers)
   - Timing or ordering (async flows, event sequences)
   - Null/undefined behavior (callers may rely on falsy returns)

4. **Verify fix is safe**: For each caller, confirm:
   - [ ] Caller will handle new behavior correctly
   - [ ] No implicit contract is broken
   - [ ] Edge cases in caller code won't break

5. **Measure the algorithm you replaced.** Step 8b sweeps the fix round for stale references and unenumerated class
   members; it does not catch a fix that is reference-complete and *slower*. Complexity added under review pressure can
   turn a linear single pass into an O(n²) rewrite that no later review round flags: review tooling
   checks the fix against the finding and is markedly weaker on what the fix itself cost. If the fix touches an
   algorithm, a loop bound, or a hot path, state its complexity before and after.

6. **A green suite is not impact.** For code that processes real, sampleable data — extractors, parsers, normalizers,
   classifiers, ranking, migrations — replay the change against a real corpus and report **rows changed**, not just
   tests passed. Tests you wrote alongside the fix, checked by mutations you also wrote, are self-referential: they
   prove the test is load-bearing, never that the code path executes on real input. Zero rows changed means the fix
   answers an unobserved input: revert the hunk and ticket it.

**If you can't verify safety for all callers, flag this to the user before proceeding.**

**Test Quality Requirements:**

| Requirement | Good | Bad |
|-------------|------|-----|
| **Real types** | `user: User` | `user: any` |
| **Real behavior** | Test actual function output | Test that mock was called |
| **Minimal mocks** | Mock external APIs only | Mock everything "to be safe" |
| **Clear assertions** | `expect(result.error).toBe('Invalid email')` | `expect(mock).toHaveBeenCalled()` |

**Anti-patterns to avoid:**
- `any` types in test code: use real interfaces/types from the codebase
- Testing mock existence (`expect(mockFn).toHaveBeenCalled()`) instead of actual behavior
- Partial mocks that hide structural assumptions
- Skipping the "watch it fail" step

**Reference:** See `.claude/skills/marvel-tdd/SKILL.md` and its `tests.md` reference for full guidance.

**Edit-time mechanical checks (apply to EVERY fix before committing it):**

Step 8b sweeps the round's diff after the fact; these three fire while making each fix, and each is one grep or one
read. Most next-round findings are skips of exactly these.

1. **Touched a shared symbol** (env var, config key, constant, exported function)? Grep its consumers repo-wide before
   claiming the change is a no-op or equivalent: an unexecuted equivalence claim is a guess.
2. **Wrote one side of a pair** (one regex alternation branch, one leg of parallel enums, a comment describing adjacent
   code, one of two mirrored files)? Read the other side before committing.
3. **A test you wrote or rely on passes?** Name the concrete mutation of the production code that would make it fail:
   if you can't, it's coverage theater, not coverage.

#### 7. Handle Potential Accepted Risks (REQUIRES USER INPUT)

**You MUST ask the user before marking any finding as "Acknowledged - Won't Fix".**

When you identify a finding that is technically valid but may be acceptable risk, present to the user:

```
## Risk Assessment: [Finding Title]

**Finding:** [Brief description of the issue]

**Location:** [file:line]

**Risk Level:** [Low/Medium/High]

**Technical Details:**
[Explain what the vulnerability/issue is and how it could be exploited]

**Current Mitigations:**
[List any existing safeguards that reduce the risk]

**Pros of Accepting Risk:**
- [e.g., Low likelihood of exploitation]
- [e.g., Significant refactoring required to fix]
- [e.g., Defense in depth already covers this]

**Cons of Accepting Risk:**
- [e.g., Could be exploited under specific conditions]
- [e.g., Violates security best practices]
- [e.g., May fail security audits]

**Recommendation:** [Your recommendation with reasoning]

**Options:**
1. Fix it anyway (describe effort required)
2. Accept the risk and document why
3. Defer to a future PR with a tracking issue
```

**Wait for user response before proceeding.**

#### 8. Verify Changes

**Before committing, run the verify command** from the repository root:

```bash
marvel/tools/hooks/scripts/marvel verify </dev/null
```

It checks what the fix round changed. The `marvel-verify` workflow describes the scope.

**Fix any failures**
- If a task fails, fix the cause before proceeding
- Run the verify command again until it exits 0

**Do NOT skip this step**: CI will catch these failures anyway, better to catch them now.

#### 8b. Blast-Radius Sweep of the Fix Round (REQUIRED before every push)

A fix commit is a **new change**, not a terminal action: it gets the same reference-sweep discipline as any rename or
deletion. Most "round N+1" findings are blast-radius misses of round N's own fixes: stale prose quoting the old value,
sibling sites spelling the same knob differently, or a "class fix" that covered the flagged shapes but not the family.
Before pushing any fix round, run all three passes on the fix diff itself:

**Pass 1: grep the old value, all spellings.** For every value/identifier the round changed, grep repo-wide for the
*old* value including comments, docs, `*.md`, and config prose, and for **sibling spellings of the same knob** (a
`-n auto` audit cannot see a hardcoded `-n 8`; a `parallel: 5` edit misses a doc that says "parallel=5"). An audit grep
that returns clean only proves the spelling you grepped for.

**Pass 2: read `git diff -U10` on every touched file.** Prose that *paraphrases* the old behavior matches no grep.
Check surrounding comments/docs still tell the truth after the change.

**Pass 3: re-enumerate the class.** If the fix claimed to cover a class (e.g. "all poll-loop headers", "all xdist
sites"), list the class members from first principles (not from the finding's examples) and check each. The reviewer's
table is a sample, not the enumeration.

The lead can perform this sweep directly; it does not require a separate reviewer or workflow.

#### 9. Commit, Push, and Keep the PR Description Current

After fixes are verified and relevant checks pass, follow the
[shared review policy](../../marvel-autonomous-work/references/review-funnel.md). Obtain another review when fixes materially
change behavior or risk, invalidate prior review, or leave correctness uncertain. A mechanical edit does not require
another review round merely because it creates a commit. Honor an enabled delta gate's exact reviewed range; never
fabricate review credit. Then push.

After pushing, compare the current PR body with the final diff. Refresh it when a fix materially changes the shipped
behavior, root cause, scope, test evidence, or user-perspective verification. Use the
repository's pull request template, if it has one, as the source of truth for the sections and what goes in them. Change
the body the way the commit stage does, from its live text: the steps are in
`marvel-commit/references/workflow.md` under "Refresh an existing pull request". Re-read the published body after
editing it.

When a fix changes rendered UI and the PR already carries screenshots or recordings of an affected state, recapture the
affected after-states before declaring the PR clean. Changes with no rendered effect need no new screenshots.

Do not churn the description for false positives or fixes that leave those facts unchanged. Do not create a separate
MARVEL spec, skill, or documentation file to narrate triage; keep the durable delivery record in the PR body.

#### 10. Reply to Review Comments (Code Comments)

Before posting a reply or the final summary (step 13), check it against the repository's writing rules, if it has any, and for the stock patterns of machine-written prose: rewrite any pattern that repeats and any cluster of several, while a single instance can stay, and keep every fact, command, caveat, and required template section.

These are comments on specific lines of code. Reply using the **REST API numeric ID** (`restId` from the script output), then resolve the thread.

**Start every reply with the disposition marker.** The weekly retro counts dispositions from it
(`marvel/tools/hooks/src/lib/retro-dispositions.ts`); without it the collector guesses from the reply's opening words
and gets many of the refutations and declines wrong. The marker is the reply's first line:

```
<!-- review-disposition: <fixed|fixed-elsewhere|refuted|declined|ticketed|preexisting|accepted-risk>[ reason=<stack|deploy-order|intended|unobserved|external|unreachable>] -->
```

Add a reason when one fits: `stack` (the code or the fix belongs to another PR in the stack), `deploy-order` (merge or
deploy order covers it), `intended` (the behaviour is deliberate or an owner decision), `unobserved` (the mechanism is
real and no such input exists), `external` (settled by running an outside tool or reading a live system),
`unreachable` (a guard in the code rules the trigger out). The marker reports what you did; it never clears a finding
for the reviewer.

**For verified bugs (after fixing):**
```bash
gh api repos/{owner}/{repo}/pulls/{pr}/comments \
  -f body=$'<!-- review-disposition: fixed -->\n✅ **Verified & Fixed**\n\n[Brief description of the fix]\n\nFixed in commit [short-sha].' \
  -F in_reply_to=<restId>
```

**For false positives (with proof):**
```bash
gh api repos/{owner}/{repo}/pulls/{pr}/comments \
  -f body=$'<!-- review-disposition: refuted -->\nℹ️ **False Positive**\n\n[Detailed explanation with code evidence showing why this is not a real issue]' \
  -F in_reply_to=<restId>
```

**For accepted risks (only after user approval):**
```bash
gh api repos/{owner}/{repo}/pulls/{pr}/comments \
  -f body=$'<!-- review-disposition: accepted-risk -->\n⚠️ **Acknowledged - Accepted Risk**\n\n[Risk summary and user-approved rationale for accepting]' \
  -F in_reply_to=<restId>
```

**For pre-existing findings (deferred):**
```bash
gh api repos/{owner}/{repo}/pulls/{pr}/comments \
  -f body=$'<!-- review-disposition: preexisting -->\n📋 **Pre-existing — Deferred**\n\nThis finding is on code not changed in this PR. Deferred: added to <follow-up ticket>.' \
  -F in_reply_to=<restId>
```

**For findings fixed in another PR (a lower PR in the stack, or a PR that merges with this one):**

```bash
gh api repos/{owner}/{repo}/pulls/{pr}/comments \
  -f body=$'<!-- review-disposition: fixed-elsewhere reason=stack -->\n🔗 **Fixed in another PR**\n\nFixed in #[PR] ([short-sha]): [what that PR changes]. This PR [is rebased on it | merges after it].' \
  -F in_reply_to=<restId>
```

**For findings that are real and not changed here (name where the decision is recorded; write `reason=unobserved` or
`reason=deploy-order` in place of `intended` when that is why):**

```bash
gh api repos/{owner}/{repo}/pulls/{pr}/comments \
  -f body=$'<!-- review-disposition: declined reason=intended -->\n⏸️ **Declined**\n\nThe mechanism is as described. Not changed because [reason], recorded in [PR body section | ticket | owner decision].' \
  -F in_reply_to=<restId>
```

**For correct-layer-elsewhere findings (the ticketed disposition, after filing the ticket):**
```bash
gh api repos/{owner}/{repo}/pulls/{pr}/comments \
  -f body=$'<!-- review-disposition: ticketed -->\n🏗️ **Correct Layer Is Elsewhere — Ticketed**\n\nThe finding is real; the durable control belongs at <layer>.\nFiled <ticket-ID>; no in-process machinery added.' \
  -F in_reply_to=<restId>
```

#### 11. Reply to PR Conversation Comments (Issue Comments)

These are general PR comments (not on specific code lines). **Cannot be resolved**: mark as processed by replying with a hidden marker.

**IMPORTANT:** Always start the reply with `<!-- pr-triage:COMMENT_ID -->` so the script knows it's been processed.

A marker covers the comment **as it read when you replied**, not forever. A sticky comment that a workflow PATCHes in
place keeps its id across runs: when a later run rewrites it, `pr-triage-info.sh` compares the comment's `updated_at`
against your marker's `created_at` and re-surfaces it with `"status": "REVISED_SINCE_TRIAGE"`. That is a new revision
of the summary (new verdict, new findings, new advisories), so triage it and post a fresh marker reply; a write-once
human comment never re-surfaces this way. Notices that carry no findings are excluded by the markers the script lists
in `FINDING_FREE_STICKY_MARKERS`, and stay muted after the first reply.

**For actionable feedback (after addressing):**
```bash
gh pr comment <PR_NUM> --body $'<!-- pr-triage:<COMMENT_ID> -->\n✅ **Addressed**\n\n[Brief description of what was done in response to this feedback]'
```

**For feedback that doesn't require action:**
```bash
gh pr comment <PR_NUM> --body $'<!-- pr-triage:<COMMENT_ID> -->\nℹ️ **Acknowledged**\n\n[Brief response explaining why no action needed or deferring to future work]'
```

**For feedback deferred to future work:**
```bash
gh pr comment <PR_NUM> --body $'<!-- pr-triage:<COMMENT_ID> -->\n📋 **Deferred**\n\nCreated follow-up: [ticket link]'
```

#### 12. Mark Review Threads as Resolved

After replying, resolve the thread using the **GraphQL thread ID** (`threadId` from the script output):
```bash
gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "<threadId>"}) { thread { id isResolved } } }'
```

#### 13. Final Comment

When all findings are addressed, post the summary with a leading `<!-- pr-triage:auto -->` marker so the watch loop
recognizes it as loop-generated and doesn't count it as an unprocessed human comment:

```bash
gh pr comment <PR_NUM> --body $'<!-- pr-triage:auto -->\nAll review findings triaged.'
```

> **Continuous mode:** to keep doing this in a loop after each push — fixing CI, feeding misses back into MARVEL, and
> re-triaging until the PR is green — use `/marvel-pr-triage watch` and follow `references/watch-loop.md`.


### ID Reference

The `pr-triage-info.sh` script outputs a unified view per unresolved thread:

| Field | Example | Use For |
|-------|---------|---------|
| `threadId` | `PRRT_kwDOABCDEF5abcde` | `resolveReviewThread` mutation |
| `restId` | `1234567890` | `-F in_reply_to=` when replying to review comments |
| `commentId` | `2345678901` | `<!-- pr-triage:ID -->` marker for conversation comments |

### Comment Types

| Type | Location | Can Resolve? | How to Mark Processed |
|------|----------|--------------|----------------------|
| **Review comments** | Code lines (Files changed tab) | Yes | Reply + `resolveReviewThread` |
| **Conversation comments** | PR conversation tab | No | Reply with `<!-- pr-triage:ID -->` marker |
