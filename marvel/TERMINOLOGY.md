# MARVEL Terminology

This glossary defines the concepts used in MARVEL. Terms are grouped by implementation status.

---

## Core Concepts (Implemented)

### Pack

A **Pack** is a versioned knowledge domain containing domain-specific context and constraints. Each pack lives in
`marvel/packs/<pack-name>/` and includes:

- `pack.json` - Machine-readable metadata (name, version, owner, categories, sensitive_paths)
- `README.md` - Human-readable documentation
- `guardrails.md` - The domain's rules as prose (see [Guardrails](#guardrails))
- `lessons.jsonl` - Learned patterns from user corrections (optional)

Hooks inject a pack's lessons, never its `guardrails.md`. `scripts/marvel query packs`, under
`marvel/tools/hooks/`, lists the packs.

### Lesson

A **Lesson** is a structured insight stored in a pack's `lessons.jsonl`. Each lesson contains:

- `timestamp` - When the lesson was created
- `run_id` - The session that produced this lesson
- `category` - Domain category (e.g., "hooks", "testing", "api")
- `title` - Brief summary of the insight
- `description` - Detailed explanation
- `actionable` - Specific guidance for applying the lesson
- `context` - Metadata including `files_affected` and `confidence`

Lessons are promoted from guidance via the `/marvel-reflect` command.

### Body

The **body** of a lesson is the rule and what to do about it: the `actionable` field, with `description` as the reason
behind it. An agent reads the body once the rule applies. It is the part a trigger exists to deliver.

### Trigger

A **trigger** is the condition under which a lesson's body is put in front of an agent. A lesson can have more than
one. A path trigger (`applies_to`, and the files in `context.files_affected`) is a set of file globs that code matches
against the file about to be edited. A lesson whose `applies_to.paths` names the file is shown on that file even when
its pack loses the cut to three packs, two such lessons an edit, taking turns across edits. Code also matches the
command, content and failure triggers below; the model matches a situation trigger. Code sees only the first 4,000
characters of a command or of an edit's new text, so a pattern must not depend on text after that. Every lesson needs
at least one trigger that can fire, which is what `check lessons` verifies.

A trigger must be accurate both ways: it must not miss the moment its body is for, and it must not fire on a moment
that only looks like it. A false fire teaches agents to ignore what is injected.

### Command trigger

A **command trigger** (`applies_on_command`) is a list of regular expressions matched against a Bash command before
it runs. The command is matched as typed, followed by ` &` when the call sets `run_in_background` and the command does
not already end in `&`. A command the gate denies gets none.

### Content trigger

A **content trigger** (`applies_on_content`) is a list of regular expressions matched against the new text of an Edit
or Write (`new_string`, or `content`), never the text being replaced. Its `extensions` limit it to files of those
types.

### Failure trigger

A **failure trigger** (`applies_on_failure`) is a list of regular expressions matched against a Bash command that has
just failed. A command the user interrupted did not fail.

Command, content and failure triggers share one shape and one set of rules. `patterns` are JavaScript regular
expressions with no flags, and the trigger fires when any one matches the first 4,000 characters. `examples` holds
`match` and `near_miss` texts, at least two of each: the lesson validator rejects a trigger that misses a match, fires
on a near miss, or carries a pattern no match is for. A pattern must match in linear time, checked by
`lesson-triggers.spec.ts` with the method the Bash gate's rules pass. A lesson is injected once per run for each kind
of trigger, in the main thread and in each subagent separately, and again after a compaction.

### Situation trigger

A **situation trigger** is a trigger written in words: one line naming a moment, such as "About to open a pull request
that builds on another unmerged one" (the `applies_when` field). The model matches it, by reading the list of
situation triggers in the session context and recognising what it is about to do, then fetching the body by the id on
that line. A lesson with `scope: universal` has no path to trigger on, so it must carry one, with worked examples of
moments that should match and near misses that should not (`trigger_examples`). The `domain` field is only the heading
a situation trigger is listed under and plays no part in matching.

### Title

A lesson's **title** is a label for a person browsing a pack. It says what the rule concludes, where a situation
trigger says when the rule applies. Nothing is matched against a title to decide whether a body is delivered.

### Guidance

**Guidance** is a user message captured during a Claude Code session. The UserPromptSubmit hook automatically captures
and classifies all user messages. Each guidance entry contains:

- `id` - Unique identifier
- `timestamp` - When captured
- `runId` - Current session ID
- `type` - Classification: `correction`, `direction`, `task_start`, `task_end`, `clarification`, `approval`, `rejection`
- `content` - The user's message (redacted for secrets)
- `category` - Detected domain (e.g., "testing", "api")
- `confidence` - Classification confidence score
- `reflectionStatus` - `pending`, `promoted`, `rejected` or `deferred`

Corrections (type: `correction`) boost relevance scoring for related packs. A prompt classified as a correction is also
sent, after the secrets scrubber, to the telemetry project `marvel/repo.json` names, when it names one.

### Run

A **Run** is a tracked Claude Code session. Each run creates a directory in `marvel/runs/{runId}/` containing:

- `run.json` - Session state (runId, startedAt, activePacks, packVersions, counters, recentActivity)
- `guidance.jsonl` - All captured user messages
- `tool_calls.jsonl` - Recorded tool invocations

Run IDs include the branch name for context (e.g., `main--20250101-090000-ab12`).

### Guardrails

**Guardrails** are the prose rules in a pack's `guardrails.md`. No Claude Code hook injects or checks them: the pack
loader reads `pack.json` and `lessons.jsonl`. They reach an agent through `review-context`, which prints the guardrails
of the packs a diff matches, or through a deliberate read. A rule that must reach an agent while it edits belongs in a
lesson.

### Gates

Two **gates** block. The Bash gate denies a Bash command that matches a deny rule, and the permission gate answers a
permission request with allow, ask or deny. Everything else MARVEL does advises: it is text the model reads. A
repository can add edit gates of its own in `marvel/tools/hooks/src/repo/extensions.ts`.

---

## Technical Concepts (Implemented)

### Hooks

**Hooks** are Claude Code integration points that run MARVEL logic automatically. They are configured in
`.claude/settings.json` and run via the `marvel-hooks` package. Every hook is in the handler
registry, `marvel/tools/hooks/src/hooks/registry.ts`.

### Relevance Scoring

**Relevance Scoring** decides which packs' lessons are injected before an edit. The signals, their points and the
thresholds are in [ARCHITECTURE.md](tools/hooks/ARCHITECTURE.md#relevance-scoring--injection-mechanism), and the constants are `RELEVANCE_WEIGHTS` and
`INJECTION_LIMITS` in `marvel/tools/hooks/src/types/implicit-marvel.ts`.

### Trace

A **Trace** is the collection of files in a run directory that record what happened during a session:

- Tool calls (what Claude executed)
- Guidance (what the user said)
- Session metadata (timing, packs, counters)

Traces are stored locally in `marvel/runs/`. Telemetry events are separate: [README.md](README.md)
says what leaves your machine.

---

## Delivery Artifacts

Each artifact has one name and one home. The skills that plan and build work use these names.

### Spec

A **spec** says what to build and how it is judged: the goal, the non-goals, the acceptance criteria and the
verification. It is the tracker project's description, or the ticket for work without a project. The repo
holds no specs.

### Design record

A **design record** holds the design behind a spec: the decisions with their ADR ids, the code to reuse, the rejected
alternatives and one section for each ticket. It is a document on the tracker project, or part of the ticket's Agent
notes for work without a project. The [ADR workflow](../.claude/skills/marvel-adr/references/workflow.md) writes it.

### Slice

A **slice** is a part of the work that can be built and verified on its own. `marvel-to-tickets` publishes each slice
as one ticket.

### Plan

A **plan** is what one ticket needs before it is built: the files to change, the tests to write first, the
verification commands and the binding ADRs. `marvel-plan` writes it into the ticket's Agent notes, and its light plan
lists every field.

### Agent notes

**Agent notes** are the collapsed section at the end of a ticket's description. They hold the plan and the other
detail an agent needs and a person does not have to read. The section opens with `>>> Agent notes` and closes with
`>>>` on its own line.

### Brief

A **brief** is the handoff an orchestrator writes for a builder that has no conversation history: the goal, the owned
files, the constraints, the required skills and the verification commands. Its contents are listed in
[brief.md](../.claude/skills/marvel-autonomous-work/references/brief.md).

### Landed line

A **Landed line** is the line a build appends to its ticket's section of the design record, or to the ticket's Agent
notes when there is no design record: `Landed: <ticket>, <PR>, <deviations>`. It records what shipped and where it
departed from the design.

### Glossary

A **glossary** is the file that defines one context's domain terms. It is named `GLOSSARY.md` and sits at the root of
its context. `GLOSSARY-MAP.md` at the repository root lists every context, its glossary and how
the contexts relate. `marvel-domain-modeling` says how to write one.

---

## Outside Skills

Every skill in `tools/agent-skills/manifest.json` has one category.

### Ours

A skill is **ours** when we wrote its words.

### Adopted

A skill is **adopted** when we copied its words from outside the repository. The copy is a **snapshot**: the upstream
files, unmodified, in the `upstream/` folder of a **wrapper**, with a `manifest.json` that names the source, the commit
and each file's sha256. The wrapper is the `marvel-` skill around it. Its `SKILL.md` holds what we add and lists where
we override upstream.

A snapshot is refreshed by `marvel/tools/hooks/scripts/marvel sync`, never by hand. It fetches each recorded file at the head of the source's
default branch and, when the content differs, rewrites the snapshot files and the manifest's commit and hashes. A
scheduled workflow can run it and open one pull request that links each upstream comparison. A person decides whether to
merge it and whether the wrapper needs adjusting. `sync --check` changes nothing and exits 1 when a snapshot is behind. A skill whose
source cannot be fetched is left untouched and makes `sync` exit 2, while the other skills are still refreshed and still
get their pull request.

### Called

An outside skill is **called** when one of our skills or instruction files invokes a built-in or plugin skill directly.
The caller lists it under `calls` in the manifest. A called skill has no wrapper.

### Installed only

A plugin skill is **installed only** when nothing of ours calls it. Installing a plugin does not adopt it.

---

## Planned Concepts (Not Yet Implemented)

### Trace Database

A shared database for centralized trace storage. Not implemented: traces are stored locally in `marvel/runs/`.

### Critic Model

A model that ranks candidate patches and predicts risk. Would enable best-of-N candidate selection. Not implemented.

### CI Enforcement

Automated verification that PRs meet MARVEL requirements (trace exists, verification passed, guardrails satisfied). Not
implemented.

### Reward Signals

Structured feedback for reinforcement learning based on verification outcomes, diff risk profiles, and human labels. Not
implemented.

### Best-of-N Selection

Generating multiple candidate patches for the same task and selecting the best one based on critic scores. Not
implemented.

---

## Quick Reference

| Term          | What It Is                               | Where It Lives                                                       |
| ------------- | ---------------------------------------- | -------------------------------------------------------------------- |
| Pack          | Knowledge domain                         | `marvel/packs/<name>/`                                               |
| Lesson        | Learned pattern                          | `<pack>/lessons.jsonl`                                               |
| Guidance      | Captured user message                    | `<run>/guidance.jsonl`                                               |
| Run           | Session record                           | `marvel/runs/<runId>/`                                               |
| Guardrails    | Prose rules, not injected                | `<pack>/guardrails.md`                                               |
| Spec          | What to build                            | Project description, or the ticket for work without a project        |
| Design record | The design behind a spec                 | A document on the tracker project                                    |
| Plan          | Files, tests and commands for one ticket | The ticket's Agent notes                                             |
| Agent notes   | Collapsed agent detail                   | End of the ticket's description                                      |
| Brief         | Builder handoff                          | The orchestrator's message to the builder                            |
| Landed line   | What shipped                             | The design record's ticket section, else the ticket's Agent notes    |
| Glossary      | One context's domain terms               | `GLOSSARY.md` at the context's root, listed in `GLOSSARY-MAP.md`     |
