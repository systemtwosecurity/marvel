# Review selection and confirmed fixes

Read this after the verify stage. Review effort follows the risk in the current diff.

## One review per PR

Always self-review the final diff against acceptance and applicable repository/MARVEL rules. Your self-review plus the
PR review bot, if the repository has one, is the default review for every PR. Do not also add a local review fleet, a second reviewer, or a
separate verifier for the same diff.

Run the review stage **before the first push** only when the review risk rule in the main skill's Stages section
requires it. That rule names the risk classes; this file does not repeat them.
Use the existing review skill or an appropriate read-only reviewer with the task, cumulative diff/base, and concrete
risk to examine. Explicitly requested review requirements still apply. If independent review is unavailable and not
waived by the user, report the limitation; self-review is not an equivalent substitute.

Give an independent reviewer the user's acceptance criteria and code/diff, not only your implementation brief.
Let it inspect the real paths. An advisor used during design is not automatically an independent reviewer.

A broader review wave is justified only by distinct risks that need different expertise and can be examined
independently. Name those risks and keep scopes disjoint where possible. Do not launch every available review tool.

## Verify findings and fix together

No finding is fixed unverified. For every source, including an advisor, establish the trigger and a reproducible
failure or a concrete code path that violates acceptance. Refute unsupported claims with evidence; don't implement
hypothetical fallbacks just to quiet a reviewer. The lead can do this directly. Use a separate verifier only for a
specific disputed finding that needs independent judgment.

Deduplicate findings by root cause, inspect sibling sites for the same confirmed violation, and fix every confirmed
finding from a round in one push. Answer the round's LOW advisories in one PR reply. A deferred advisory goes on the
work's follow-up ticket as a comment, not into a new ticket or another fix round; the ones worth doing and not refuted
ship together in one follow-up PR after every track's PR merges (see the main skill). The implementing agent fixes its
own work; if it was delegated, continue the same builder with a concise addendum. Do not let a fix round expand product
scope or silently rewrite acceptance.

## Decide whether another pass is warranted

Run the verify stage again after every fix. On a PR in one of the review risk rule's classes, request a focused delta
review when the fix changes control flow, contracts, authorization, persisted state, lifecycle ordering, or other behavior that
invalidates the earlier review, or when correctness remains uncertain. Otherwise the PR review bot's next run, if there is one, is the
re-review. A wording/format correction or a mechanical fix with unchanged behavior does not
automatically require independent delta review. Record why prior review still applies.

When additional review is warranted, review the changed range and its affected invariants. Do not restart the full
fleet. After a second non-converging round on the same invariant, return to design/scope analysis; do not add reviewers
or continue an unbounded fix/review loop.

Existing PR bots may rerun on a push; triage actual findings rather than requesting duplicate reviews.
If an explicit local delta gate is enabled, satisfy its actual range requirement. Never stamp `delta-clean` by hand
or carry credit onto changes it did not review. Do not enable that opt-in gate automatically for bounded work.

## Evidence and learning

Record the reviewed commit/range, review source, confirmed findings and dispositions, relevant checks, and remaining
limitations. Record additional review effort only for reviewers that actually ran. If `review-docs` ran, break its
findings out by naming `review-docs` so its usefulness can be evaluated.

Use `marvel-pr-triage` for remaining CI and review findings. Compare confirmed defects, escaped defects, fix-induced
regressions, review-driven rework, and delivery effort across tasks. Raw finding counts or one clean review do not
establish a model's accuracy or justify a permanent additional review layer.
