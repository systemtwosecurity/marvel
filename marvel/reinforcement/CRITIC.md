# MARVEL Critic Design

> **STATUS: PLANNED - NOT IMPLEMENTED**
>
> This document describes the DESIGN for a future critic model. The critic is not yet implemented.
> It serves as a specification for future development.

The critic is a model that ranks candidate patches and predicts risk using signals MARVEL already captures. It enables
best-of-N selection and self-heal policy decisions.

## Design Principles

1. **Not a foundation model** - A lightweight ranker, not a general-purpose LLM
2. **Provider-agnostic** - Works with the output of any model provider
3. **Cheap to run** - Fast inference for candidate selection
4. **Explainable** - Features and predictions can be debugged
5. **Trainable from trace data** - Learns from historical runs (local files, or a database if one is added)

## Inputs

### A. Reflection Features

Extracted from pre/post reflection JSON:

| Feature                     | Source                                | Type      |
| --------------------------- | ------------------------------------- | --------- |
| `confidence`                | reflection.confidence                 | float 0-1 |
| `plan_len`                  | len(reflection.plan)                  | int       |
| `assumptions_len`           | len(reflection.assumptions)           | int       |
| `risks_len`                 | len(reflection.risks)                 | int       |
| `unknowns_len`              | len(reflection.unknowns)              | int       |
| `mentions_sensitive_area`   | keyword match in plan/risks           | bool      |
| `expected_verification_len` | len(reflection.expected_verification) | int       |

**Consistency deltas (pre vs post):**

| Feature                         | Computation                        |
| ------------------------------- | ---------------------------------- | ---- |
| `confidence_delta`              | post.confidence - pre.confidence   |
| `new_risks_post`                | len(post.risks) - len(pre.risks)   |
| `assumption_invalidated`        | post mentions assumption was wrong | bool |
| `verification_mismatch_claimed` | post says verification differed    | bool |

### B. Diff Features

Structural features from patch metadata:

| Feature                   | Source                                | Type  |
| ------------------------- | ------------------------------------- | ----- |
| `files_changed_count`     | len(patch.files_changed)              | int   |
| `lines_added`             | patch.lines_added                     | int   |
| `lines_removed`           | patch.lines_removed                   | int   |
| `diff_hunk_count`         | count of @@ markers                   | int   |
| `touches_sensitive_globs` | path matches sensitive patterns       | bool  |
| `touches_migrations`      | path contains "migration"             | bool  |
| `touches_auth`            | path contains "auth"                  | bool  |
| `touches_permissions`     | path contains "permission"            | bool  |
| `touches_infra`           | path in infrastructure/               | bool  |
| `new_files_count`         | files that didn't exist before        | int   |
| `deleted_files_count`     | files removed                         | int   |
| `test_files_changed`      | any _.spec.ts or test\__.py           | bool  |
| `changes_config_files`    | tsconfig, nx.json, package.json, etc. | bool  |
| `refactor_smell_score`    | heuristic (large diff + few tests)    | float |

**AST risk flags (optional, if parsing available):**

| Flag                        | Meaning                         |
| --------------------------- | ------------------------------- |
| `modifies_auth_check`       | Changes to authentication logic |
| `modifies_permission_check` | Changes to authorization logic  |
| `modifies_serialization`    | Changes to data serialization   |
| `adds_eval_or_exec`         | Dynamic code execution added    |

### C. Verification Features

Objective outcomes from runs:

| Feature             | Source                        | Type         |
| ------------------- | ----------------------------- | ------------ |
| `passed`            | verification.passed           | bool (label) |
| `failure_stage`     | verification.failure_stage    | categorical  |
| `targets_run_count` | len(verification.targets_run) | int          |
| `duration_ms`       | verification.duration_ms      | int          |
| `retry_count`       | number of retry attempts      | int          |

## Outputs

Train separate prediction heads:

### 1. Pass Probability

```
P(pass | reflection_features, diff_features)
```

Primary use: Filter candidates before expensive verification.

### 2. Failure Stage Classification

```
P(stage = lint | test | build | boundary | other)
```

Use: Predict where failure will occur; inform retry strategy.

### 3. Guardrail Violation Likelihood

```
P(violates_guardrail | diff_features, reflection_features)
```

Use: Flag high-risk patches for human review.

### 4. Revert Risk (Future)

```
P(reverted_later | all_features)
```

Requires: Labeling runs that were later reverted from Git history.

## Usage in MARVEL

### Best-of-N Candidate Selection

```
1. Generate N candidate patches (same spec, same packs, same SHA)
2. Extract features from each candidate's reflection + diff
3. Score each with critic:
   - pass_probability
   - guardrail_violation_likelihood
4. Rank by: pass_probability DESC, guardrail_risk ASC
5. Verify only top K (e.g., K=2)
6. Choose smallest passing patch if multiple pass
```

### Self-Heal Policy

For CI failures:

```
if critic.pass_probability(fix_candidate) > 0.8
   and critic.guardrail_risk(fix_candidate) < 0.2:
    allow_auto_fix()
else:
    require_human_intervention()
```

## Training Protocol

> **NOTE:** Training requires trace data. Currently, traces are stored locally in `marvel/runs/<run-id>/`.
> Database storage is NOT implemented. If it is added, it will provide the data source.

### Data Source (Future - Database Storage)

Database tables (PLANNED, see `TRACE_SCHEMA.md`):

- `agent_reflections` (features)
- `agent_patches` (features)
- `agent_verification` (labels)
- `agent_feedback` (bonus labels)

### Data Source (Current - Local Files)

Local trace files in `marvel/runs/<run-id>/`:

- `run.json` (session metadata)
- `guidance.jsonl` (human guidance events)
- `tool_calls.jsonl` (tool invocations)
- `verifications.jsonl` (per-command lint/test/build/prettier verdicts) and `outcome.json`
  (the folded per-run `pass`/`mixed`/`fail`/`no-verification` label). These
  supply the `passed` Verification-Feature **label** above; the Reflection and Diff features remain
  unwritten (see `TRACE_SCHEMA.md`).

### Sampling Strategy

1. **Balance by failure_stage**: Lint failures are easy; build/test harder
2. **Weight recent data**: Repo evolves, recent runs more relevant
3. **Hard negatives**: Include runs that passed but were later reverted
4. **Filter flaky runs**: Exclude if same spec passed/failed randomly

### Training Split

- 70% train
- 15% validation
- 15% test
- Time-aware split (no future leakage)

### Features Versioning

Store `critic_feature_version` in trace metadata with each run:

- Allows retraining when feature extraction changes
- Ensures reproducibility
- Currently stored in local `run.json`; would move to the database if one is added

## Guardrails for the Critic

1. **Never use product analytics signals** - MARVEL is about implementation, not product success
2. **Never train on secrets** - Redaction must happen before feature extraction
3. **Deterministic feature extraction** - Same inputs = same features
4. **Version everything** - Feature version, model version, training data version

## Implementation Notes

### Model Options

| Option              | Pros                                  | Cons               |
| ------------------- | ------------------------------------- | ------------------ |
| XGBoost/LightGBM    | Fast, interpretable, works on tabular | Limited capacity   |
| Small transformer   | More capacity                         | More compute       |
| Logistic regression | Simple baseline                       | Limited complexity |

Recommendation: Start with XGBoost for v1, evaluate transformer for v2.

### Feature Engineering

```python
def extract_features(reflection_pre, reflection_post, patch_meta):
    features = {}

    # Reflection features
    features['confidence'] = reflection_pre.get('confidence', 0.5)
    features['plan_len'] = len(reflection_pre.get('plan', []))
    features['risks_len'] = len(reflection_pre.get('risks', []))
    # ... etc

    # Diff features
    features['files_changed_count'] = len(patch_meta['files_changed'])
    features['lines_added'] = patch_meta['lines_added']
    # ... etc

    # Sensitive path detection
    sensitive_patterns = ['auth', 'permission', 'migration', 'secret']
    features['touches_sensitive'] = any(
        any(p in f.lower() for p in sensitive_patterns)
        for f in patch_meta['files_changed']
    )

    return features
```

### Evaluation Metrics

| Metric                     | Target                      |
| -------------------------- | --------------------------- |
| Pass prediction accuracy   | >85%                        |
| Pass prediction AUC        | >0.90                       |
| Failure stage accuracy     | >70%                        |
| Guardrail violation recall | >95% (catch all violations) |

## Roadmap

> **Current Status:** Pre-v1. Trace data collection is implemented via local files.
> The critic model itself is designed but not yet implemented.

### Prerequisites (IMPLEMENTED)

- [x] Local trace storage (`marvel/runs/<run-id>/`)
- [x] Tool call recording (`tool_calls.jsonl`)
- [x] Guidance event capture (`guidance.jsonl`)
- [x] Session state tracking (`run.json`)

### v1 (MVP) - NOT STARTED

- [ ] Feature extraction pipeline
- [ ] XGBoost pass probability model
- [ ] Integration with runner for logging
- [ ] Basic evaluation harness

### v2

- [ ] Failure stage classification
- [ ] Guardrail violation prediction
- [ ] Best-of-N selection integration

### v3

- [ ] Revert risk prediction
- [ ] Self-heal policy integration
- [ ] Continuous retraining pipeline
