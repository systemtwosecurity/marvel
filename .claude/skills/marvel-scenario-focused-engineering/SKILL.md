---
name: marvel-scenario-focused-engineering
description:
  Shared vocabulary for working backwards from customer scenarios. Use when the user wants to write or critique a press
  release, PR-FAQ, vignette, or product scenario, decompose a vision doc into scenarios, trace specs or tickets back to
  a scenario, walk a scenario against the product, mentions scenario-focused engineering or SFE, or when another skill
  needs the scenario-focused-engineering vocabulary.
---

# Scenario-Focused Engineering

Work backwards from a written customer story. A **big story** sets the destination before anything is built, each
**scenario** carries one insight and its bar, and every spec, ticket, and demo **traces** back to the scenario it
serves. The method (De Bonte & Fletcher, _Scenario-Focused Engineering_, Microsoft Press 2014) need not be new
process: it names the spine that announcement-first planning, thin slices and demos already form. What it adds is
connective tissue: a quality bar for the stories (SPICIER), a customer metric framed per scenario, and a trace from
every slice back to the story.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Glossary

Use these terms exactly.

**Big story**: the vision-level, end-to-end narrative of the customer's experience, written as if the work already
shipped and published before it exists. An Amazon-style PR-FAQ at product scale, a short announcement post at feature
scale. _Avoid_: vision doc, north star — neither implies a written narrative with a go/no-go bar.

**Scenario** — a story that introduces a target customer, a real situation in which they have a need, why that need
matters, and what a good solution would feel like — without saying how the solution works. The unit of product intent;
held to the SPICIER bar. The house written form is the **vignette** ([VIGNETTE-FORMAT.md](VIGNETTE-FORMAT.md)).
_Avoid_: use case, requirement, epic.

**Beat**: one discrete moment of a scenario's narrative that work can trace to ("Dana sees which clients are late before
she opens a single invoice" is a beat). Slices name beats. _Avoid_: step, feature.

**Persona**: the specific customer a scenario is about, grounded in real accounts and research. Keep one persona
registry, with a name, a role and the evidence behind each, and reuse its names (the examples here use **Dana**, a
bookkeeper at a small agency); never mint a new one per doc. _Avoid_: user, actor, per-doc invented names.

**SPICIER**: the seven-attribute quality bar for a scenario: tells a narrative **S**tory, includes **P**ersonal
details, is **I**mplementation-free, the **C**ustomer's story not the product's, reveals deep **I**nsight, includes
**E**motions and Environment, based on **R**esearch. Audit procedure in [SPICIER.md](SPICIER.md).

**Framed metric**: the customer-experience measure written into a scenario when it is framed, setting the bar for how
good the solution must be ("time from month end to every invoice paid or chased"). It flows into the spec's Acceptance
Criteria and Observability sections and becomes product analytics events. _Avoid_: KPI, success criteria — post-hoc and
unowned; a framed metric is part of the story itself.

**Scenario trace**: the named link from a spec, ticket, or PR back to the scenario and beats it serves. Work with no
trace is either velocity work with a stated before/after claim, or scope creep. _Avoid_: "related to", "supports the
vision".

**Scenario walk**: replaying a scenario beat by beat _as the persona_ against the current product, a spec, or a PR, to
find where the experience breaks. Spec- and PR-walks run async on the artifact they audit; product walks run in
sessions with customers. A team demo is a showcase, not a walk. _Avoid_: demo, QA pass, acceptance test.

## Laws

- **Scenarios scope specs: in both directions.** If a capability isn't required by any scenario, it's probably not in
  scope. If a scenario can't be satisfied by the spec, the spec is missing something.
- **Two scenarios 100% solved beat four 80% solved.** When cutting, cut scenario _count_, never scenario _completion_. A
  scenario 80% solved leaves the persona stranded mid-story.
- **Implementation-free until framed.** The scenario says what happens and why it matters; the spec says how. A scenario
  that names a table, service, or model has leaked. The big story may name the _product_ (it announces something), but
  never the mechanism.
- **The announcement test still gates.** Can't write an announcement that would excite a customer → don't build it.
  Can't imagine the customer quote → wrong feature. Infrastructure → name the velocity improvement instead.
- **Every slice names its beat.** A ticket under a scenario-traced parent says which beat it advances. A slice that
  can't name one gets challenged before it gets built.
- **A framed metric or an open question: never silence.** Every scenario ships with the measure that will judge it. If
  the honest measure is unknown, write the open question into the doc; a confident vague answer is worse than a gap.
- **A walk ends in the persona's resolution, not a feature list.** If the walk can't reach the scenario's ending, the
  finding is _which beat broke_, not "mostly works".

## How this maps onto practices a team may already have

Nothing below is replaced: SFE names how the pieces connect.

| Practice                           | SFE role                                                              |
| ---------------------------------- | --------------------------------------------------------------------- |
| Announcement before the feature    | Big story at feature scale                                            |
| Amazon-style PR-FAQ                | Big story at product scale                                            |
| What Must Be True                  | The frame razor: scenario → minimum scope that serves it              |
| Thin slices                        | Build-stage increments; each names the beat it advances               |
| Team demo                          | Showcase of shipped work: walks run async and in customer sessions    |
| Success metrics                    | Framed metrics, set when the scenario is written                      |

The loop behind it is the **Fast Feedback Cycle**: _Observe_ (customers, product analytics, support signals) → _Frame_
(write scenarios + framed metrics, apply What Must Be True) → _Brainstorm_ (cheap alternatives before code) → _Build_
(thin slices) → observe again. Ask the stage-appropriate question: don't polish details while the need itself is
unvalidated, and don't re-litigate the need when the open question is a detail.

## Pipeline

- `/marvel-sfe-press-release`: write or critique the big story (PR-FAQ or feature announcement).
- `/marvel-sfe-scenarios`: decompose a big story into SPICIER vignettes with framed metrics, or audit an existing set.
- `/marvel-sfe-frame`: map a scenario set onto the tracker's existing projects and specs, derive What Must Be True and
  the riskiest assumption, and produce scenario traces. Its frame document takes the project-doc shape of
  `marvel-project` (one pipeline, not competitors). Hands off to `marvel-project` for the spec and its ticket handoff.
- `/marvel-sfe-walk`: walk a scenario against a spec, PR, ticket set, or the running product; also produces demo
  scripts.
- `marvel-grill` stress-tests a story's decisions; `marvel-domain-modeling` keeps persona and term language consistent.

**Where artifacts live:** big stories and vignettes live beside the team's strategy docs and persona registry, each in
one place with a stable URL. Specs and tickets carry the scenario trace by name and URL: never duplicate a scenario's
body into them.

## Rejected framings

- **The BDD/Gherkin "scenario"**: an executable acceptance test written _after_ the solution is known. Downstream
  artifact; never what "scenario" means here.
- **User story as scenario**: "As a role, I want X, so that Y" is a backlog scheduling token, too thin to carry
  insight, emotion, or a metric. Specs still enumerate user stories (in `marvel-project`); they derive from scenarios rather
  than replace them.
- **Persona as demographic fiction**: invented age/title/company details fail the R of SPICIER. Ground personas in
  named accounts and research, or mark the research as an open gap.
- **Big story as marketing copy**: it reads like a press release, but its audience is the team and its job is
  alignment. Hype without a framed metric and an FAQ that answers the hard questions is copy, not a big story.

## Going deeper

- **Auditing or writing a scenario**: [SPICIER.md](SPICIER.md): the seven attributes as pass/fail tests, with good and
  bad examples.
- **The house vignette format**: [VIGNETTE-FORMAT.md](VIGNETTE-FORMAT.md): the per-vignette shape and the set-level
  sections (dimensions table, open questions, spec mapping).
