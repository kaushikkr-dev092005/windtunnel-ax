-- WindTunnel AX: scenarios, evaluation runs, per-model execution, traces, findings, patches.

CREATE TABLE test_scenarios (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug            text NOT NULL,
  definition_hash text NOT NULL,
  title           text NOT NULL,
  prompt          text NOT NULL,
  definition      jsonb NOT NULL,
  fixtures        jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug, definition_hash)
);

CREATE TABLE evaluation_runs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  version_id        uuid NOT NULL REFERENCES documentation_versions(id),
  status            text NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'PARTIAL', 'CANCELLED', 'FAILED')),
  label             text NOT NULL CHECK (label IN ('LIVE', 'SIMULATED', 'MIXED')),
  scenario_set_hash text NOT NULL,
  fixture_hash      text NOT NULL,
  config            jsonb NOT NULL,
  config_hash       text NOT NULL,
  execution_order   jsonb NOT NULL,
  idempotency_key   text,
  cancel_requested  boolean NOT NULL DEFAULT false,
  aggregates        jsonb,
  created_by        text NOT NULL DEFAULT 'local',
  created_at        timestamptz NOT NULL DEFAULT now(),
  started_at        timestamptz,
  completed_at      timestamptz,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX evaluation_runs_workspace_idx ON evaluation_runs (workspace_id, created_at DESC);
CREATE INDEX evaluation_runs_version_idx ON evaluation_runs (version_id);
-- At most one active run per (version, scenario set, model config): duplicate launches are rejected.
CREATE UNIQUE INDEX evaluation_runs_active_dedupe_idx
  ON evaluation_runs (version_id, scenario_set_hash, config_hash)
  WHERE status IN ('QUEUED', 'RUNNING');

CREATE TABLE evaluation_run_scenarios (
  run_id      uuid NOT NULL REFERENCES evaluation_runs(id) ON DELETE CASCADE,
  scenario_id uuid NOT NULL REFERENCES test_scenarios(id),
  position    integer NOT NULL,
  PRIMARY KEY (run_id, scenario_id)
);

CREATE TABLE model_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id             uuid NOT NULL REFERENCES evaluation_runs(id) ON DELETE CASCADE,
  model_key          text NOT NULL,
  family             text NOT NULL,
  provider           text NOT NULL,
  model_id           text NOT NULL,
  execution_mode     text NOT NULL CHECK (execution_mode IN ('LIVE', 'SIMULATED')),
  availability       text NOT NULL CHECK (availability IN ('AVAILABLE', 'CONFIGURED', 'UNAVAILABLE')),
  status             text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED', 'UNAVAILABLE', 'CANCELLED')),
  unavailable_reason text,
  config             jsonb NOT NULL,
  input_tokens       integer NOT NULL DEFAULT 0,
  output_tokens      integer NOT NULL DEFAULT 0,
  latency_ms         integer NOT NULL DEFAULT 0,
  estimated_cost_usd numeric(12, 6),
  error              jsonb,
  started_at         timestamptz,
  completed_at       timestamptz,
  UNIQUE (run_id, model_key)
);

CREATE TABLE evaluation_metrics (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id         uuid NOT NULL REFERENCES evaluation_runs(id) ON DELETE CASCADE,
  model_run_id   uuid NOT NULL REFERENCES model_runs(id) ON DELETE CASCADE,
  scenario_id    uuid NOT NULL REFERENCES test_scenarios(id),
  status         text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'DONE')),
  outcome        text NOT NULL CHECK (outcome IN ('PASS', 'FAIL', 'PARTIAL', 'NOT_RUN', 'INFRA_FAILURE')),
  score          numeric(5, 4) NOT NULL DEFAULT 0,
  assertions     jsonb NOT NULL DEFAULT '[]'::jsonb,
  request_count  integer NOT NULL DEFAULT 0,
  input_tokens   integer NOT NULL DEFAULT 0,
  output_tokens  integer NOT NULL DEFAULT 0,
  latency_ms     integer NOT NULL DEFAULT 0,
  cost_usd       numeric(12, 6),
  first_try_clean boolean NOT NULL DEFAULT false,
  final_answer   jsonb,
  agent_summary  text,
  assumptions    jsonb NOT NULL DEFAULT '[]'::jsonb,
  error          jsonb,
  started_at     timestamptz,
  completed_at   timestamptz,
  UNIQUE (model_run_id, scenario_id)
);
CREATE INDEX evaluation_metrics_run_idx ON evaluation_metrics (run_id);

CREATE TABLE tool_calls (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  metric_id            uuid NOT NULL REFERENCES evaluation_metrics(id) ON DELETE CASCADE,
  model_run_id         uuid NOT NULL REFERENCES model_runs(id) ON DELETE CASCADE,
  seq                  integer NOT NULL,
  turn                 integer NOT NULL,
  tool_name            text NOT NULL,
  method               text,
  url                  text,
  normalized_path      text,
  status_code          integer,
  request              jsonb NOT NULL,
  response             jsonb NOT NULL,
  violations           jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_passage_ids text[] NOT NULL DEFAULT '{}',
  duration_ms          integer NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (metric_id, seq)
);
CREATE INDEX tool_calls_model_run_idx ON tool_calls (model_run_id);

CREATE TABLE findings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id              uuid NOT NULL REFERENCES evaluation_runs(id) ON DELETE CASCADE,
  model_run_id        uuid NOT NULL REFERENCES model_runs(id) ON DELETE CASCADE,
  metric_id           uuid NOT NULL REFERENCES evaluation_metrics(id) ON DELETE CASCADE,
  scenario_id         uuid NOT NULL REFERENCES test_scenarios(id),
  tool_call_id        uuid REFERENCES tool_calls(id) ON DELETE SET NULL,
  category            text NOT NULL,
  root_cause_category text,
  severity            text NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')),
  attribution         text NOT NULL CHECK (attribution IN ('DOC_DEFECT', 'MODEL_BEHAVIOR', 'SANDBOX_DEFECT', 'INFRASTRUCTURE', 'EVALUATION_UNCERTAINTY')),
  failed_assertion    text NOT NULL,
  actual_action       text NOT NULL,
  expected_behavior   text NOT NULL,
  evidence            jsonb NOT NULL DEFAULT '[]'::jsonb,
  suggested_fix       text NOT NULL DEFAULT '',
  confidence          numeric(4, 3) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  endpoint            text,
  drift_id            text,
  recovered           boolean NOT NULL DEFAULT false,
  signal              jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX findings_run_idx ON findings (run_id, category);
CREATE INDEX findings_model_run_idx ON findings (model_run_id);

CREATE TABLE documentation_patches (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  base_version_id      uuid NOT NULL REFERENCES documentation_versions(id),
  resulting_version_id uuid REFERENCES documentation_versions(id),
  page_name            text NOT NULL,
  passage_id           text,
  kind                 text NOT NULL CHECK (kind IN ('replace', 'insert_after')),
  start_line           integer NOT NULL DEFAULT 0,
  original_text        text NOT NULL,
  proposed_text        text NOT NULL,
  approved_text        text,
  reason               text NOT NULL,
  drift_id             text,
  finding_ids          uuid[] NOT NULL DEFAULT '{}',
  origin               text NOT NULL DEFAULT 'deterministic' CHECK (origin IN ('deterministic', 'model', 'manual')),
  status               text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED', 'ACCEPTED', 'REJECTED', 'APPLIED')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  decided_at           timestamptz
);
CREATE INDEX documentation_patches_base_idx ON documentation_patches (base_version_id);

CREATE TABLE run_events (
  id           bigserial PRIMARY KEY,
  run_id       uuid NOT NULL REFERENCES evaluation_runs(id) ON DELETE CASCADE,
  model_run_id uuid REFERENCES model_runs(id) ON DELETE CASCADE,
  type         text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX run_events_run_idx ON run_events (run_id, id);
