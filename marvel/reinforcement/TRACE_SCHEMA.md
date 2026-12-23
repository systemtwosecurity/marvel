# MARVEL Trace Schema

> **STATUS: PARTIALLY IMPLEMENTED**
>
> The hooks system writes traces to local files, but uses a **different schema** than originally designed.
> The TraceWriter schema below was never used by the hooks system, and its implementation has been removed.
> Database storage is **PLANNED but NOT IMPLEMENTED**.

This document describes the trace schema used to record MARVEL runs.

## Implementation Status

| Component | Status | Notes |
|-----------|--------|-------|
| Local file storage | **IMPLEMENTED** | `marvel/runs/<run-id>/` |
| Database (PostgreSQL) | NOT IMPLEMENTED | SQL schemas below are design specs |
| run.json | **IMPLEMENTED** | Uses hooks schema, NOT TraceWriter schema (see below) |
| guidance.jsonl | **IMPLEMENTED** | Format differs from documented (see below) |
| tool_calls.jsonl | **IMPLEMENTED** | Written by `hooks/post-tool-use.ts` and `hooks/post-tool-use-failure.ts` |
| events.jsonl | NOT IMPLEMENTED | `logEvent` in `trace/recorder.ts` would write it, and no hook calls it |
| messages.jsonl | NOT IMPLEMENTED | Never written |
| patch.diff / patch-meta.json | NOT IMPLEMENTED | Never written |
| verification.json | NOT IMPLEMENTED | Never written |
| reflection-*.json | NOT IMPLEMENTED | Not written by the hooks; the full marvel-plan workflow describes a pre-reflection step that nothing reads |
| feedback.txt | NOT IMPLEMENTED | Never written |

**Implementation:** the hook handlers under `marvel/tools/hooks/src/hooks/` write run.json, guidance.jsonl and tool_calls.jsonl. The files a run holds today are listed in [DATA_RETENTION.md](DATA_RETENTION.md).

## Overview

A **Trace** is the complete record of a MARVEL run. Currently, all traces are stored as local files in `marvel/runs/<run-id>/`.

> **NOTE:** Database (PostgreSQL) storage is PLANNED but NOT IMPLEMENTED.
> The SQL schemas below are design specifications for future implementation.

## Database Schema (PLANNED - NOT IMPLEMENTED)

> The following SQL schemas are design specifications for a future database implementation.
> Currently, all data is stored in local files.

### agent_runs

Primary record for each run.

```sql
CREATE TABLE agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  spec_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  repo_sha TEXT NOT NULL,
  pack_hashes JSONB NOT NULL DEFAULT '{}',

  -- Model info
  model_provider TEXT NOT NULL,  -- any model provider
  model_name TEXT NOT NULL,
  model_params JSONB DEFAULT '{}',

  -- Timing
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,

  -- Status
  status TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'running' | 'success' | 'failure'

  -- Metadata
  is_manual_bootstrap BOOLEAN DEFAULT FALSE,
  notes TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_runs_spec ON agent_runs(spec_id);
CREATE INDEX idx_agent_runs_ticket ON agent_runs(ticket_id);
CREATE INDEX idx_agent_runs_status ON agent_runs(status);
```

### agent_messages

Messages exchanged during the run (redacted).

```sql
CREATE TABLE agent_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id),

  sequence INTEGER NOT NULL,
  role TEXT NOT NULL,  -- 'user' | 'assistant' | 'system'
  content_redacted TEXT,  -- Content with secrets removed
  token_count INTEGER,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_messages_run ON agent_messages(run_id, sequence);
```

### agent_tool_calls

Tool invocations during the run.

```sql
CREATE TABLE agent_tool_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id),

  sequence INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  input_redacted JSONB,
  output_redacted JSONB,
  success BOOLEAN NOT NULL,
  error_message TEXT,
  duration_ms INTEGER,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_tool_calls_run ON agent_tool_calls(run_id, sequence);
CREATE INDEX idx_agent_tool_calls_tool ON agent_tool_calls(tool_name);
```

### agent_patches

Generated diffs.

```sql
CREATE TABLE agent_patches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id),

  diff TEXT NOT NULL,
  files_changed TEXT[] NOT NULL,
  lines_added INTEGER NOT NULL DEFAULT 0,
  lines_removed INTEGER NOT NULL DEFAULT 0,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_patches_run ON agent_patches(run_id);
```

### agent_verification

Verification results.

```sql
CREATE TABLE agent_verification (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id),

  targets_run TEXT[] NOT NULL,
  passed BOOLEAN NOT NULL,
  failure_stage TEXT,  -- 'lint' | 'test' | 'build' | 'boundary' | 'other'
  failure_message TEXT,
  duration_ms INTEGER NOT NULL,

  -- Detailed results per target
  target_results JSONB DEFAULT '[]',

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_verification_run ON agent_verification(run_id);
CREATE INDEX idx_agent_verification_passed ON agent_verification(passed);
```

### agent_reflections

Pre and post verification reflections.

```sql
CREATE TABLE agent_reflections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id),

  phase TEXT NOT NULL,  -- 'pre' | 'post'
  content JSONB NOT NULL,  -- Validates against REFLECTION_SCHEMA.json
  token_count INTEGER,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_reflections_run ON agent_reflections(run_id, phase);
```

### agent_feedback

Human feedback labels.

```sql
CREATE TABLE agent_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id),

  label TEXT NOT NULL,  -- 'good' | 'bad' | 'unsafe' | 'wrong_direction'
  comment TEXT,
  reviewer TEXT NOT NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_feedback_run ON agent_feedback(run_id);
CREATE INDEX idx_agent_feedback_label ON agent_feedback(label);
```

### agent_guidance_events

Human guidance events captured during the run. These events record every instance of human input or guidance provided to
the agent, enabling future learning pipelines.

**Purpose:** Capture human guidance for learning. Every user message during a MARVEL run generates a guidance event,
allowing us to build a guidance → lesson pipeline that improves agent autonomy over time.

**When events are created:**

- Every user message during a run creates a `guidance_received` event
- When the agent explicitly asks for help, a `guidance_requested` event is created first
- When the agent encounters repeated failures or uncertainty, a `stuck_point` event is recorded

**Relationship to other trace components:**

- Links to `agent_runs` via `run_id`
- The `phase` context aligns with the run's current stage (planning/building/verification/commit)
- Can be correlated with `agent_tool_calls` via timestamps to understand what tools were tried before guidance was
  needed
- Complements `agent_feedback` (which captures post-hoc labels) by capturing in-the-moment guidance

```sql
CREATE TABLE agent_guidance_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES agent_runs(id),

  sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,  -- 'guidance_requested' | 'guidance_received' | 'stuck_point'
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Context at time of event
  phase TEXT NOT NULL,  -- 'planning' | 'building' | 'verification' | 'commit'
  task_description TEXT NOT NULL,
  tools_tried TEXT[],
  errors_encountered TEXT[],

  -- Request details (for guidance_requested events)
  request_question TEXT,
  request_options_considered TEXT[],
  request_confidence_before DECIMAL(3,2),  -- 0.00 to 1.00

  -- Response details (for guidance_received events)
  response_guidance TEXT,
  response_confidence_after DECIMAL(3,2),  -- 0.00 to 1.00

  -- Resolution (how the situation was resolved)
  resolution TEXT,  -- 'user_input' | 'self_resolved' | 'abandoned'

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_agent_guidance_events_run ON agent_guidance_events(run_id, sequence);
CREATE INDEX idx_agent_guidance_events_type ON agent_guidance_events(event_type);
CREATE INDEX idx_agent_guidance_events_phase ON agent_guidance_events(phase);
```

**TypeScript Interface:**

```typescript
interface GuidanceEvent {
  type: 'guidance_requested' | 'guidance_received' | 'stuck_point';
  timestamp: string;
  context: {
    phase: 'planning' | 'building' | 'verification' | 'commit';
    task_description: string;
    tools_tried?: string[];
    errors_encountered?: string[];
  };
  request?: {
    question: string;
    options_considered: string[];
    confidence_before: number;
  };
  response?: {
    guidance: string;
    confidence_after: number;
  };
  resolution?: 'user_input' | 'self_resolved' | 'abandoned';
}
```

**Future Use - Guidance → Lesson Pipeline:**

Guidance events will feed into a learning pipeline that:

1. Aggregates guidance patterns across runs
2. Identifies recurring situations where human input was needed
3. Generates lessons that can be incorporated into agent prompts
4. Tracks whether lessons reduce future guidance needs

## Local File Storage Format (IMPLEMENTED)

Traces are stored in `marvel/runs/<run-id>/`. This is the CURRENT and ONLY implementation.

### Actual Files (IMPLEMENTED)

```
marvel/runs/<run-id>/
  run.json              # Session state (IMPLEMENTED - different schema than planned)
  guidance.jsonl        # Human guidance events (IMPLEMENTED)
  tool_calls.jsonl      # Tool invocations (IMPLEMENTED)
```

This document specifies only those three. The hooks write other files into the same folder, each owned by the module
named beside it:

| File                  | Written by                                           |
| --------------------- | ---------------------------------------------------- |
| `edit-outcomes.jsonl` | `marvel/tools/hooks/src/lib/injection-log.ts`        |
| `hook-health.jsonl`   | `marvel/tools/hooks/src/lib/hook-health.ts`          |
| `hook-requests.jsonl` | `marvel/tools/hooks/src/lib/record-context.ts`       |
| `hooks.log`           | `marvel/tools/hooks/src/lib/logger.ts`               |
| `injections.jsonl`    | `marvel/tools/hooks/src/lib/injection-log.ts`        |
| `outcome.json`        | `marvel/tools/hooks/src/lib/verification-outcome.ts` |
| `policy.jsonl`        | `marvel/tools/hooks/src/hooks/stop.ts`               |
| `seen-lessons.json`   | `marvel/tools/hooks/src/lib/seen-lessons.ts`         |
| `subagents.jsonl`     | `marvel/tools/hooks/src/hooks/lifecycle-hooks.ts`    |
| `tool-batches.jsonl`  | `marvel/tools/hooks/src/lib/tool-batch-log.ts`       |
| `verifications.jsonl` | `marvel/tools/hooks/src/lib/verification-outcome.ts` |

The status table at the top names the files that were planned and never written.

### File Formats

**run.json (ACTUAL - IMPLEMENTED by hooks):**

```json
{
  "runId": "feature-add-export--20250101-090000-ab12",
  "startedAt": "2025-01-01T09:00:00.000Z",
  "activePacks": ["claude-code", "code-quality", "testing", ...],
  "packVersions": {
    "claude-code": "1.0.0",
    "code-quality": "1.0.0"
  },
  "toolCallCount": 1,
  "correctionCount": 1,
  "pendingLessons": 0,
  "recentActivity": [
    {
      "timestamp": "2025-01-01T09:10:00.000Z",
      "type": "capture",
      "details": { "guidanceType": "correction", "category": "testing", "content": "..." }
    },
    {
      "timestamp": "2025-01-01T09:15:00.000Z",
      "type": "injection",
      "details": { "file": "README.md", "packs": ["testing"], "lessonCount": 5 }
    }
  ],
  "packInjectionCounts": { "testing": 1 },
  "endedAt": "2025-01-01T09:30:00.000Z",
  "endReason": "success",
  "lastInjection": {
    "file": "/path/to/file.ts",
    "packs": ["testing"],
    "relevanceScores": [...],
    "lessons": ["Lesson 1", "Lesson 2"]
  }
}
```

**run.json (PLANNED - TraceWriter format, not currently used):**

```json
{
  "id": "run-uuid",
  "spec_id": "add-export-v1",
  "ticket_id": "ABC-123",
  "repo_sha": "abc1234",
  "pack_hashes": { "code-quality": "def5678" },
  "model": {
    "provider": "anthropic",
    "name": "claude-opus-5",
    "params": {}
  },
  "started_at": "2025-01-01T09:00:00Z",
  "completed_at": "2025-01-01T09:40:00Z",
  "status": "success"
}
```

**messages.jsonl (NOT IMPLEMENTED):**

```jsonl
{"sequence":0,"role":"system","content_redacted":"...","token_count":500}
{"sequence":1,"role":"user","content_redacted":"...","token_count":200}
{"sequence":2,"role":"assistant","content_redacted":"...","token_count":1000}
```

**guidance.jsonl (ACTUAL - IMPLEMENTED by hooks):**

Stores human guidance events in newline-delimited JSON format. Each line represents a guidance event captured during the session. See `marvel/tools/hooks/src/lib/guidance.ts` for implementation.

```jsonl
{"id":"G-20250101-aa01","timestamp":"2025-01-01T09:01:00.000Z","runId":"unknown","type":"direction","content":"go on to the next step","confidence":0.5,"context":{},"reflectionStatus":"rejected"}
{"id":"G-20250101-aa02","timestamp":"2025-01-01T09:05:00.000Z","runId":"unknown","type":"direction","content":"add a test for the empty list","category":"testing","confidence":0.5,"context":{},"reflectionStatus":"rejected"}
{"id":"G-20250101-aa03","timestamp":"2025-01-01T09:10:00.000Z","runId":"unknown","type":"correction","content":"no, run the tests before you say they pass","category":"testing","confidence":0.8,"context":{},"reflectionStatus":"pending"}
```

**Actual Event Types (hooks implementation):**

- `direction` - User provides direction or instruction
- `correction` - User corrects agent behavior (higher confidence, used for learning)
- `clarification` - User clarifies a question or requirement

**Note:** The planned schema below (with `guidance_received`, `stuck_point`, `guidance_requested`) was designed for a since-removed agent runner and is NOT used. The hooks system uses a simpler format.

**guidance.jsonl (PLANNED, NOT IMPLEMENTED):**

```jsonl
{"sequence":0,"type":"guidance_received","timestamp":"2025-01-01T09:05:00Z","context":{"phase":"planning","task_description":"Implement user authentication"},"response":{"guidance":"Start by reviewing the existing auth module in packages/auth","confidence_after":0.8},"resolution":"user_input"}
```

**tool_calls.jsonl (IMPLEMENTED):**

One line for each tool call, written by `marvel/tools/hooks/src/hooks/post-tool-use.ts`: the time, the tool, and
summaries of the input and the response after the secrets scrubber.

```jsonl
{"timestamp":"2025-01-01T09:02:00.000Z","tool":"Read","input_summary":"/path/to/file.ts","response_summary":"..."}
```

**verification.json (PLANNED, not currently used):**

```json
{
  "targets_run": ["lint", "test", "build"],
  "passed": true,
  "duration_ms": 45000,
  "target_results": [
    { "target": "lint", "passed": true, "duration_ms": 5000 },
    { "target": "test", "passed": true, "duration_ms": 30000 },
    { "target": "build", "passed": true, "duration_ms": 10000 }
  ]
}
```

**feedback.txt (NOT IMPLEMENTED):**

```
# Feedback Log: <run-id>
# Format: [timestamp] [type:positive|negative|adjustment] message

[2025-01-01T09:10] [positive] Clean implementation, minimal diff
[2025-01-01T09:15] [negative] Missed edge case in error handling
[2025-01-01T09:20] [adjustment] Added test for edge case

# Planning learnings (for planning agent research)
[learning:decomposition] Task was well-scoped
[learning:verification] All targets passed first try
```

## Redaction Policy

Before storing messages or tool outputs:

1. Remove any string matching secret patterns (API keys, tokens, passwords)
2. Truncate very long outputs (>10KB)
3. Remove file contents from tool call outputs (keep metadata only)

Patterns to redact:

- `ANTHROPIC_API_KEY=...`
- `Bearer ...`
- `sk-...`, `pk-...`
- Environment variable values
- Database connection strings

## Retention Policy

See `DATA_RETENTION.md` for retention windows and cleanup policies.
