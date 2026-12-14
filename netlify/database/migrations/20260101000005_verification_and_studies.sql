-- WindTunnel AX: independent verification, effect journals and controlled multi-factor studies.
-- Additive only: no existing column or CHECK constraint changes, so historical runs and published reports keep
-- their original scores. Verification is a separate record keyed to the original metric and evaluator version.

-- The sandbox's own record of committed state for one execution (before, after, effects, reads, injected faults).
-- Recorded at execution time for new runs. Older runs have none: they are shown as recorded before verification.
CREATE TABLE effect_journals (
  metric_id  uuid PRIMARY KEY REFERENCES evaluation_metrics(id) ON DELETE CASCADE,
  status     text NOT NULL CHECK (status IN ('COMPLETE', 'PARTIAL', 'UNAVAILABLE')),
  journal    jsonb NOT NULL CHECK (octet_length(journal::text) < 400000),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE verification_records (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  metric_id         uuid NOT NULL REFERENCES evaluation_metrics(id) ON DELETE CASCADE,
  evaluator_version text NOT NULL,
  task_spec_id      text NOT NULL,
  task_spec_version integer NOT NULL,
  original_outcome  text NOT NULL CHECK (original_outcome IN ('PASS', 'FAIL', 'PARTIAL', 'NOT_RUN', 'INFRA_FAILURE')),
  effective_outcome text NOT NULL CHECK (effective_outcome IN ('PASS', 'FAIL', 'PARTIAL', 'NOT_RUN', 'INFRA_FAILURE')),
  verification      text NOT NULL CHECK (verification IN ('VERIFIED', 'VIOLATED', 'INSUFFICIENT_EVIDENCE', 'LEGACY_UNVERIFIED')),
  false_pass        boolean NOT NULL DEFAULT false,
  -- 'execution' = computed when the unit ran. 'reverification' = recomputed later from stored evidence only.
  origin            text NOT NULL DEFAULT 'execution' CHECK (origin IN ('execution', 'reverification')),
  record            jsonb NOT NULL CHECK (octet_length(record::text) < 200000),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (metric_id, evaluator_version, origin)
);
CREATE INDEX verification_records_metric_idx ON verification_records (metric_id);

-- A controlled study: a planned set of cells that differ only in declared factors.
-- Studies run SIMULATED scripted policies or CONTROLLED fixed request sequences in the in-process sandbox only.
CREATE TABLE studies (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('false_pass', 'counterfactual', 'fault', 'dependency', 'mutation', 'context', 'migration', 'answerability', 'compile', 'tournament')),
  title           text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  label           text NOT NULL DEFAULT 'SIMULATED' CHECK (label IN ('SIMULATED', 'CONTROLLED')),
  status          text NOT NULL CHECK (status IN ('PLANNED', 'RUNNING', 'COMPLETED', 'PARTIAL', 'CANCELLED', 'FAILED')),
  plan            jsonb NOT NULL CHECK (octet_length(plan::text) < 300000),
  plan_hash       text NOT NULL,
  result          jsonb CHECK (result IS NULL OR octet_length(result::text) < 400000),
  cancel_requested boolean NOT NULL DEFAULT false,
  idempotency_key text,
  created_by      text NOT NULL DEFAULT 'local',
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX studies_workspace_idx ON studies (workspace_id, created_at DESC);

-- Immutable documentation variants used by a study (mutations, context selections, candidates, migrations).
CREATE TABLE study_variants (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  study_id   uuid NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
  key        text NOT NULL,
  label      text NOT NULL,
  pages      jsonb NOT NULL CHECK (octet_length(pages::text) < 600000),
  digest     text NOT NULL,
  diff       text,
  meta       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (study_id, key)
);
CREATE TRIGGER study_variants_immutable BEFORE UPDATE ON study_variants FOR EACH ROW EXECUTE FUNCTION wt_forbid_mutation();

CREATE TABLE study_cells (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  study_id      uuid NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
  key           text NOT NULL,
  position      integer NOT NULL,
  -- Every dimension that defines the cell (scenario, task spec, world, docs digest, context, error policy, fault, ...).
  identity      jsonb NOT NULL,
  identity_hash text NOT NULL,
  status        text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'DONE')),
  outcome       text CHECK (outcome IS NULL OR outcome IN ('PASS', 'FAIL', 'PARTIAL', 'NOT_RUN', 'INFRA_FAILURE')),
  effective_outcome text CHECK (effective_outcome IS NULL OR effective_outcome IN ('PASS', 'FAIL', 'PARTIAL', 'NOT_RUN', 'INFRA_FAILURE')),
  verification  text CHECK (verification IS NULL OR verification IN ('VERIFIED', 'VIOLATED', 'INSUFFICIENT_EVIDENCE', 'LEGACY_UNVERIFIED')),
  false_pass    boolean NOT NULL DEFAULT false,
  request_count integer NOT NULL DEFAULT 0,
  failed_requests integer NOT NULL DEFAULT 0,
  evidence      jsonb CHECK (evidence IS NULL OR octet_length(evidence::text) < 400000),
  error         jsonb,
  started_at    timestamptz,
  completed_at  timestamptz,
  UNIQUE (study_id, key)
);
CREATE INDEX study_cells_study_idx ON study_cells (study_id, position);
CREATE INDEX study_cells_identity_idx ON study_cells (identity_hash);

-- A surviving mutation or a counterexample saved for future regression checks. Editable by the project owner.
CREATE TABLE regression_fixtures (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  study_id     uuid REFERENCES studies(id) ON DELETE SET NULL,
  kind         text NOT NULL CHECK (kind IN ('mutation', 'counterexample', 'candidate')),
  title        text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  payload      jsonb NOT NULL CHECK (octet_length(payload::text) < 300000),
  created_by   text NOT NULL DEFAULT 'local',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX regression_fixtures_workspace_idx ON regression_fixtures (workspace_id, created_at DESC);
