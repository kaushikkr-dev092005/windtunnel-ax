-- WindTunnel AX: reference-contract kinds, bring-your-own contracts, shareable experiments.

ALTER TABLE workspaces ADD COLUMN contract_kind text NOT NULL DEFAULT 'none' CHECK (contract_kind IN ('acmepay', 'custom', 'none'));
-- Workspaces created before this migration could only ever be evaluated against the AcmePay contract.
UPDATE workspaces SET contract_kind = 'acmepay';

-- A user-supplied API contract: an OpenAPI file, one selected GET operation, an example response and a task.
-- The OpenAPI file is the ground truth and is never shown to agents (they only see the documentation snippet).
CREATE TABLE custom_contracts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  api_name     text NOT NULL,
  spec         text NOT NULL,
  operation    text NOT NULL,
  contract     jsonb NOT NULL,
  scenario     jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- An experiment compares two documentation versions (base vs head) on identical scenarios, models, limits and fixtures.
--   kind 'sentence': one edited span of text.   kind 'pr': a unified diff, as in a documentation pull request.
CREATE TABLE experiments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('sentence', 'pr')),
  title            text NOT NULL,
  base_version_id  uuid NOT NULL REFERENCES documentation_versions(id),
  head_version_id  uuid NOT NULL REFERENCES documentation_versions(id),
  scenarios        text[] NOT NULL,
  models           jsonb NOT NULL,
  attempts         integer NOT NULL CHECK (attempts BETWEEN 1 AND 5),
  limits           jsonb NOT NULL,
  label            text NOT NULL CHECK (label IN ('LIVE', 'SIMULATED', 'MIXED')),
  target           jsonb,
  original_text    text,
  replacement_text text,
  diff_text        text,
  changed_lines    jsonb,
  replay_budget    integer NOT NULL DEFAULT 0 CHECK (replay_budget >= 0),
  replays_used     integer NOT NULL DEFAULT 0 CHECK (replays_used >= 0),
  share_token      text UNIQUE,
  published_at     timestamptz,
  idempotency_key  text,
  created_by       text NOT NULL DEFAULT 'local',
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX experiments_workspace_idx ON experiments (workspace_id, created_at DESC);

ALTER TABLE evaluation_runs
  ADD COLUMN experiment_id uuid REFERENCES experiments(id) ON DELETE CASCADE,
  ADD COLUMN variant text CHECK (variant IN ('base', 'head')),
  ADD COLUMN attempt integer NOT NULL DEFAULT 1,
  ADD COLUMN origin text NOT NULL DEFAULT 'owner' CHECK (origin IN ('owner', 'public_replay'));
CREATE INDEX evaluation_runs_experiment_idx ON evaluation_runs (experiment_id);
