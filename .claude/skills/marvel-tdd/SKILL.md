---
name: marvel-tdd
description: >-
  Choose meaningful behavioral tests for features, bug fixes, and refactors. Use when implementing behavior or assessing
  test quality, and for explicit test-first work; select verification proportional to the change.
---

# Behavioral Testing and TDD

Establish what the caller should observe and where to verify it before implementation. Test-first is a useful feedback
loop, not a requirement to add tests to every edit. Respect the project's domain language, ADRs, and testing policy.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Choose the evidence

- **Bug fix:** Name the observed input and its source. Reproduce it through the interface where the bug occurs, observe
  the expected failure, then fix it. A hypothetical input is not an observed regression; follow the project's policy for
  unobserved findings. For data-processing changes, replay representative real data and report the impact as well.
- **New behavior:** Derive expected outcomes from the requirement or an independently worked example. Prefer a failing
  test first for deterministic logic and consequential behavior. An unanswered product question is not permission to
  invent a limit, retry, fallback, or validation rule.
- **Refactor:** Run existing interface tests; add characterization tests only for meaningful gaps. Those tests should
  pass before the refactor. Preserve the externally observable behavior, not every internal implementation detail.
- **Presentation, configuration, or simple wiring:** Use relevant existing checks and direct verification. Add a test
  only when it protects a meaningful behavior. Explain material verification limits.
- **LLM or statistical behavior:** Use representative evaluations for output quality and deterministic tests for
  contracts and orchestration. A canned model response cannot prove live model quality.

Choose the smallest public interface that reaches the actual risk. Pure transformations can be tested directly;
persistence needs a real write followed by a public read; lifecycle bugs need the relevant ordering and cleanup;
cross-service contracts need the producer and consumer behavior exercised. Do not stop at a helper when the failure
occurs in their integration.

For web UI, test behavior through the rendered component, and check the component's existing tests first. Use a real
browser only when the layout or painted color is itself the requirement.

Infer the test boundary from the request and existing interfaces. State a non-obvious choice briefly and proceed. Ask
only when unresolved behavior or scope requires the user's decision, not for routine test-boundary approval.

## Make the test meaningful

Use real internal implementations. For dependency choices, read [mocking.md](mocking.md). For concrete assertion and
public-interface examples, read [tests.md](tests.md).

Expected results need an independent basis: an agreed contract, a worked example, or a trusted reference. Neither
copying the production algorithm into the assertion nor copying its output into a literal establishes correctness. An
independent reference implementation can be useful; explain why it is a trustworthy oracle.

Assert one coherent behavior, using as many observations as it needs. Check specific results and consequential forbidden
outcomes. A filter test must catch missing matches as well as unwanted matches; a success response alone does not prove
persistence. Avoid assertions on private helpers or internal call order that freeze a refactor.

Before keeping a test, identify a realistic incorrect implementation it rejects. For consequential or uncertain
coverage, demonstrate that sensitivity: run against the pre-fix implementation or introduce a targeted mutation in an
isolated copy. Restore mutations before final verification. An unrelated import/setup failure is not evidence. Mutation
failure establishes that the test detects that change, not that its requirement or environment is correct.

## Work in small steps

For test-first work, implement one small behavior at a time: write the test or related cases, observe the expected
failure, implement the general behavior, and run focused tests. Parameterized cases can belong to the same step. Do not
hard-code fixture answers or add speculative features to satisfy an imagined next test.

Refactor while green when it improves the current implementation. Keep broader redesign separate. Existing correct code
need not be deleted because it was written before its tests; establish meaningful evidence for it instead.

Run focused checks during the loop and relevant broader checks at completion using the project's task runner and
parallelism limits. Reuse existing coverage instead of accumulating duplicate tests. Report what was exercised, whether
the regression was observed, real-data impact where relevant, and anything not manually verified.
