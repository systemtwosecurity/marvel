# Delta mode: iterated review of fix rounds

Delta mode exists because of a common failure pattern: across the review rounds
of one PR, most round-N+1 findings are defects **in round N's own fix
commits** — blast-radius residue, class members enumerated from memory instead
of mechanically, stale prose, and invisible downstream reach. The full-fleet
review only ever sees the original diff; nothing re-reviews the fixes. Delta
mode is that missing re-review: small, cheap, and repeated until clean.

## When to use

Delta mode is for PRs in the risk classes that the review risk rule in `marvel-autonomous-work` names. On any other PR
the PR review bot's next run, if the repository has one, is the re-review, and fixes go out one push per round without a local delta pass.

- On a PR in those classes, after a review-fix commit (local findings, PR review bot findings, `marvel-pr-triage` rounds) that
  materially changes behavior or risk, before pushing. "Decide whether another pass is warranted" in
  `marvel-autonomous-work`'s `references/review-funnel.md` is the one rule for whether a fix round needs a re-review:
  a wording or format correction, or a mechanical fix with unchanged behavior, does not. This is the review-side
  complement of `marvel-pr-triage`'s blast-radius sweep (step 8b).
- As the one local pre-flight such a PR gets before its first push, when the full fleet isn't warranted: run it against
  the merge-base instead of a last-reviewed sha. One finder with the same MUST FLAG inputs a CI reviewer
  reads catches that reviewer's first round locally at a fraction of the fleet's cost.
- NOT for the first review of a substantial new diff: that's the full pipeline (breadth pays there; delta mode trades
  breadth for depth-on-the-delta).

## Invocation

```
/marvel-review --delta <last-reviewed-sha>
```

`<last-reviewed-sha>` is the head the previous review round saw. The review
range is `<last-reviewed-sha>..HEAD`: only the fix commits.

## Phase D0: Impact manifest (scripted, before any agent)

```bash
sh marvel/tools/review/delta-manifest.sh <last-reviewed-sha>
```

The manifest is deterministic enumeration; agents judge it rather than
re-derive it from recall. Sections and the disposition each demands:

1. **Removed-token residue**: identifier-shaped tokens the delta deleted that
   still have repo-wide hits. Each row: stale residue to fix, or a named
   legitimate use. (This is what catches a `maxWorkers`-style key renamed in
   one config while a sibling config keeps the old spelling.) Short flag-value
   tokens (`-n 8`, `auto`) are below the identifier filter's floor: sweep
   those by hand from the `-U10` diff; the section cannot see them.
2. **Dependency-graph reach**: projects the task runner's dependency graph marks
   affected that have **no directly changed file** (`GRAPH-ONLY`). Each one is downstream code the diff
   never shows; state what contract it consumes from the changed project and
   whether the delta honors it. If the manifest says the graph was unavailable, the
   reviewer must enumerate dependents by hand: never skip the section.
3. **Doc-surface mentions**: docs/CLAUDE.md/skills/pack files mentioning a
   changed basename or removed token. Each: update, or "still accurate
   because …".
4. **Skill-copy drift**: when the repository keeps a second copy of
   `.claude/skills` for another runtime, skill files changed on one side only.
   Always a defect; fix in the same round.

Two carrier classes the manifest cannot see — sweep them BY HAND from the
`-U10` diff: **removed-phrase residue** (an error-message or doc-claim reword
whose old wording survives in a test regex, spec quote, or sibling doc —
identifier filtering cannot see `"failed to parse"`) and **line-citation
staleness** (docs citing `<changed-file>:<line>`; any earlier-line insertion
silently re-points the citation: a +30-line edit leaves a doc's `queue.js:57`
landing on unrelated code; a citation inside an edited doc rots just as easily).

Alongside the manifest, gather `git diff -U10 <last-reviewed-sha>..HEAD`: the
wide-context diff is the reviewer's paraphrase-detection input (prose that
describes the old behavior matches no grep).

## Phase D1: One deep finder (not a fleet)

Spawn **one** reviewer (`model: opus`, `effort: medium`) with:

- the manifest output (verbatim),
- the `-U10` delta diff,
- the matched MARVEL pack lessons + CI-review MUST FLAG rules from Phase 0's
  `review-context` (same inputs a CI reviewer gets: this is the local/remote
  alignment point),
- the previous round's findings list (so it reviews the fixes *as fixes*: does
  each one actually close its finding, and what did it break?).

Its charter, in priority order:

1. **Fix-closes-finding check**: for each previous finding, does the fix
   actually close it (not just the quoted instance)?
2. **Class re-enumeration**: when a fix claims a class ("all unguarded
   commands", "every config"), state the enumeration command and its output;
   the reviewer's job is to run it fresh, not trust the commit message.
3. **Manifest dispositions**: every residue row, GRAPH-ONLY project, doc
   mention, and skill-copy drift gets an explicit verdict.
4. **New-code bugs in the fix commits**: the fixes are new, unreviewed code;
   apply the correctness + gate-safety lens to them like any diff.
5. **Test-strength pass**: for every test the fix commits add or change, name
   the cheapest production mutation that would survive it (weakened bound,
   deleted anchor, collapsed branch). A test whose obvious mutation survives
   is a finding; the fix is a fixture verified to flip on that mutation, not
   more assertions. (CI reviewers run exactly this lens; running it locally
   is what keeps their round empty.)

Real bugs and binding-rule violations only: no style, no nits (`marvel-pr-triage`'s
real-bugs bar). Findings use the standard ` ```findings ` JSON blocks.

## Phase D2: Verify

One adversarial verifier per candidate, at the model and effort
`verification.md` states, with its standard 3-state rubric. Keep CONFIRMED +
PLAUSIBLE.

## Phase D3: Convergence loop

Tag each surviving finding by origin: `new-code`, `blast-radius` (residue of a
previous fix), or `doc-stale`.

- **Any findings** → fix them and commit. When the fix materially changes
  behavior or risk (the re-review rule under "When to use"), run delta mode
  again with `<last-reviewed-sha>` advanced to the head this round reviewed.
  Such a round is never terminal: breaking that rule is how review churn
  starts.
- **Zero findings** → clean; record the round so the pre-push delta gate can
  verify it, then push. The marker line is `<reviewed-base> <reviewed-head>`,
  where the base is the sha the FIRST delta round started from (the published
  remote head) — recording the head alone would let a tip-only review satisfy
  the gate for a push carrying older unreviewed commits:

  ```bash
  mkdir -p "$(git rev-parse --git-dir)/marvel" && echo "$(git rev-parse <first-round-base>) $(git rev-parse HEAD)" >> "$(git rev-parse --git-dir)/marvel/delta-clean"
  ```

  This line runs ONLY after a zero-finding D1/D2 round; hand-stamping it to
  get past the gate records a review that never happened and converts the
  churn-prevention mechanism into churn cover: the defects sit in exactly the
  ranges nobody reviewed.

  Where the repository's pre-push hook carries the delta gate, it blocks
  incremental pushes (including force-pushes after amend/rebase) with no
  recorded clean round covering the pushed range, but only for clones that
  opted in with `git config marvel.deltaGate true` (`SKIP_DELTA=1` is the
  deliberate bypass); without the gate the marker is a no-op record. One
  reviewed round per line (append, don't overwrite: a multi-branch push
  checks every head). Record only a genuinely clean round: any commit after
  the recorded head invalidates the record.
  The hook is the one other writer of this file, and it never mints credit
  there either: a rebased series that fingerprints identical to the published
  one carries the existing review forward rather than earning a new one. The
  hook's own code is the authority on when that happens and on every case that
  skips the write: read it there rather than trusting a restatement here.
- **Cap: 3 iterations.** If round 3 still finds `blast-radius` findings, the
  fix approach is wrong, not under-polished: stop and re-slice instead of
  iterating (same signal as a builder missing twice). The cap's verdict is
  binding: "record clean and push anyway" is exactly the override that
  produces churn.

**Doc-lens rider.** Read `.claude/agents/review-docs.md`'s `select_when` line first; if the fix-round diff matches
it, apply that agent's lenses. No fourth agent: the lenses ride the existing finder prompt.

Six rules bind every fix round (failure modes, not style). The first is
the admission criterion — it decides whether a finding becomes a diff at all:

- **Verify the trigger before you fix: trust the mechanism, verify the input.**
  A finding arrives carrying a `trigger` string, which makes its input look
  established. Usually it is not: the reviewer constructed it. Before designing
  anything, check whether that input OCCURS (fetch the artifact, grep the
  corpus, `git ls-files` the path, read the template that specifies the format)
  and write ONE line in the round's notes recording what you checked: "verified:
  comment <id> contains no such line", or "unverified: constructed input,
  ticketed". If you cannot write that line, do not write the fix. A constructed
  trigger is still worth reporting; it is a ticket, not a diff, unless the fix
  is pure subtraction, which "Fix rounds shrink" already prefers.

  A fix driven by a fetched artifact tends to hold; a fix driven by a
  constructed trigger tends to be reverted or re-fixed. It can be a no-op on its
  own motivation, with identical output on the real input before and after, or
  answer a shape the format it reads forbids. Green tests do not catch this
  class: such a fix passes its full suite, because it was verified against the
  hypothesis instead of against reality.

  The rule holds at every level: a reviewer's trigger, your own prose about how
  the code works, a cited measurement, a test asserting it pins behaviour (a
  truncation guard that a 2×-larger cap survives). **Claims terminate at artifacts, never at
  other claims**: verify against the code, a fetched record, `git ls-files`, or
  a corpus row, and stop. To check a number, re-run the command that produced it;
  re-reading its earlier output repeats the mistake.

- **Enumerate the contract's producers and consumers BEFORE designing a fix.**
  When a finding touches anything shared — a message format, a marker, a
  severity/status field, a posting channel, a file other tooling parses, a
  prompt clause another surface depends on — do NOT design from the finding's
  own text. First enumerate mechanically: `rg --hidden` the marker/field/format
  across the whole repo (scripts, workflows, skills, packs, specs, tests), walk
  symbols with the LSP where types are involved, `marvel_search_lessons` the
  domain noun for prior rules, and read the workflow steps that gate the
  channel. Paste the producer/consumer list into the round's notes; every entry
  is either "unaffected because …" or a carrier this fix must handle. Skip it and
  each round discovers one more consumer of the same contract: a collector that
  never reads the channel, a gate that drops the message on incomplete runs, a
  list tool that truncates the field the new rule depends on. None are
  regressions; all are boundaries the design never enumerated. The enumeration is cheap and one-time; discovering the same set
  one consumer per review round is not.

- **Fix rounds shrink.** A fix round's diff must be LOC-neutral or negative
  outside of tests. Every feature added while fixing (a notice, a hint, an
  extra pattern branch) is new unreviewed surface that spawns the next
  round's findings. If closing a finding genuinely needs new machinery,
  question the machinery it's patching first: deleting the feature is often
  the better fix.
- **Claims need executed evidence.** "Class swept" requires the enumeration
  command and its output pasted into the round's notes; "example works"
  requires the example actually run against the tool. An assertion without
  the command that proves it is unverified, and the next reviewer WILL run it.
- **Every fix sweeps its carriers before it commits.** A fix that changes a
  value, wording, or claim greps for the OLD form and the NEW form and
  dispositions every hit: the finding names one carrier; its siblings (a
  test regex, a spec row, a README sentence, the second doc stating the
  same number) are where round N+1's findings live. Manifest section 1
  catches identifier-shaped deletions mechanically; the sweep also covers
  phrase, regex, and paraphrase carriers the filter cannot see. Paste the grep and its hit
  dispositions into the round's notes ("Claims need executed evidence" applies to sweeps too).
- **Batch the fixes, then re-read the cumulative diff.** Apply all of a
  round's fixes first, then re-read `git diff -U10` against the PR's
  merge-base on every touched file, not just the fix delta. Fixes interact
  with the original diff (two protocol strings introduced by the same PR can
  contradict each other while no fix round's delta contains both).
  A round of point-edits reviewed only as points is how fix rounds author
  the next round's findings.

**Search the lessons before you re-derive a rule.** The corpus may already cover the failure a fix round keeps
repeating, and in a fix round the lesson often does not reach you by itself. Per-file lesson injection fires only on
`Edit`/`Write` carrying a `file_path`: see the `toolName === 'Edit' || toolName === 'Write'` branch in
`marvel/tools/hooks/src/hooks/pre-tool-use.ts`. An edit made by a script under `Bash` gets no file-scoped lesson.
Whenever a round's edits are scripted, run `marvel_search_lessons` on the domain noun yourself.

That search NARROWS the gap; it does not close it. Nothing enforces the search; a scripted edit still receives no
FILE-SCOPED injection (the session-start and prompt-submit paths are not tool-gated and still fire); and this paragraph
is read in fix rounds only: the same mistake in first-draft work is untouched.

Cost note: one opus-medium finder + a few verifiers per iteration is
an order of magnitude cheaper than the full fleet; running it 2–3× is the
intended shape, not a failure.
