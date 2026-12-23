---
name: marvel-sfe-press-release
description:
  Write or critique a working-backwards big story — an Amazon-style PR-FAQ at product scale, or a LinkedIn announcement
  at feature scale — before anything is built.
disable-model-invocation: true
---

# SFE Press Release

Write (or critique) the **big story**: the announcement of the finished thing, published to the team before the work
exists. Vocabulary and laws come from `marvel-scenario-focused-engineering`: load it first.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Pick the scale

- **Amazon-style PR-FAQ**: product scale: multi-project efforts, launches, anything that will headline an event or a
  fundraise narrative.
- **LinkedIn announcement**: feature scale: one feature or thin-slice cluster. The template is
  deliberately small: 🚀 headline line, what it does for customers in one line,
  why they care in two sentences, a real customer quote, a link.
- **Velocity announcement**: infrastructure scale: 🔧 what engineering now has, **Before / After / Impact**. No
  customer quote; a named velocity improvement instead.

When in doubt, start with the LinkedIn announcement: if it can't hold the work, grow it into a PR-FAQ.

## The PR-FAQ shape

In order:

1. **Headline**: the customer outcome, not the product name ("Your books are closed before you've
   opened the spreadsheet").
2. **Bold subhead**: one sentence: what it does, for whom, with the payoff.
3. **Dateline + launch paragraph**: as if shipped, with the launch date.
4. **The problem, told as the customer's day**: what the work actually costs them today, in their own sequence of
   steps, with what it competes against. No product mention yet.
5. **How it works**: what it reads, does, and returns, as the customer experiences it. Implementation-free: name
   behaviors and guarantees, never architecture.
6. **Worked example**: the scenario nucleus. One persona, one trigger, one resolution. This passage is held to the full
   SPICIER bar (see `marvel-scenario-focused-engineering/SPICIER.md`): if it fails, the announcement is hype on an empty
   center.
7. **Leader quote**: why we built it, in the leader's voice.
8. **Customer quote**: a real quote from a named account, or an explicit `[PLACEHOLDER]` with an owner and the account
   you intend to get it from (a design partner). A placeholder is debt, not decoration.
9. **Availability and trust boundaries**: tier, supported integrations, approval gates ("no payment goes out
   without a person approving it"), data commitments, compliance posture.
10. **FAQ**: see below.

## FAQ discipline

The FAQ exists for the questions you're afraid of: _What do I actually get back? What does it mean when it finds
nothing? Does it act on its own? What if the output is bad? What's new versus what we already do?_ Each answer is a
product decision.

- If the honest answer is unknown, write the open question into the doc: a confident vague answer ("Continuously.") is
  worse than a stated gap, because it reads as decided.
- An answer that promises evidence ("shows you every record it checked") creates a scenario beat downstream work must serve.
  Flag these: they are commitments, not copy.

## The gate

Applied before any writing effort is spent polishing:

- Can't write an announcement that would excite a customer → don't build it.
- Can't imagine the customer quote → wrong feature.
- Infrastructure → the Before/After velocity claim must be meaningful, or don't build it.

## Critique mode

When pointed at an existing big story (a file, or a page fetched from the team's document tool together with
its open comments):

1. **Structure**: which of the ten sections are present, missing, or doing another section's job.
2. **Placeholders**: enumerate every `[PLACEHOLDER]`/`[NAME]`/`[EMAIL]`, each with a proposed owner and source.
3. **Claims vs reality**: cross-check each promised capability against the tracker's projects and shipped features:
   which claims have an owning project, which are unbacked. A claim with no project is the finding.
4. **FAQ gaps**: the questions a skeptical buyer or engineer would ask that the FAQ doesn't answer.
5. **SPICIER audit of the worked example.**
6. **Open discussions**: surface unresolved comments on the doc verbatim; they are open product questions, not noise.
   Read each full thread before quoting it: a fetched page may carry only previews.

Deliver findings in conversation. Only edit the page or add comments if the user asks.

## Publishing

Before creating the page, check the press release against the repository's writing rules, if it has any: rewrite any pattern that repeats and any cluster of several, while a single instance can stay, and keep every fact, quote, and required section.

New big stories go beside the team's existing strategy docs, or stay inline if the user prefers to place them.
Resolve the destination first: find where the strategy docs live, or ask the user. Never publish without being asked.

For a PR-FAQ or LinkedIn announcement, the natural next step is `/marvel-sfe-scenarios` to decompose the big story into
vignettes. A velocity announcement has no customer scenario to decompose: it exits the scenario pipeline and attaches
its Before/After claim directly to a spec via the Scenario Trace fallback in `marvel-project` (a named velocity improvement).
