-- WindTunnel AX: documentation versioning core.
-- Documentation versions are application-level immutable records. They are NOT Netlify
-- database branches: editing documentation never creates a branch.

CREATE TABLE workspaces (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '',
  is_demo     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documentation_sources (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('url', 'upload', 'paste', 'sample')),
  title       text NOT NULL,
  source_url  text,
  owner       text NOT NULL DEFAULT 'local',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documentation_sources_workspace_idx ON documentation_sources (workspace_id);

CREATE TABLE documentation_versions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id         uuid NOT NULL REFERENCES documentation_sources(id) ON DELETE CASCADE,
  version_number    integer NOT NULL CHECK (version_number >= 1),
  parent_version_id uuid REFERENCES documentation_versions(id),
  content_hash      text NOT NULL,
  format            text NOT NULL CHECK (format IN ('markdown', 'llms_txt', 'llms_full_txt', 'openapi', 'text', 'mixed')),
  pages             jsonb NOT NULL,
  parsed            jsonb NOT NULL,
  change_note       text NOT NULL DEFAULT '',
  created_by        text NOT NULL DEFAULT 'local',
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, version_number),
  UNIQUE (source_id, content_hash)
);
CREATE INDEX documentation_versions_workspace_idx ON documentation_versions (workspace_id, created_at DESC);

CREATE TABLE document_passages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id    uuid NOT NULL REFERENCES documentation_versions(id) ON DELETE CASCADE,
  passage_key   text NOT NULL,
  page_name     text NOT NULL,
  ordinal       integer NOT NULL,
  heading_path  text[] NOT NULL DEFAULT '{}',
  content       text NOT NULL,
  start_line    integer NOT NULL,
  end_line      integer NOT NULL,
  UNIQUE (version_id, passage_key)
);
CREATE INDEX document_passages_version_idx ON document_passages (version_id, ordinal);

CREATE TABLE api_contracts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES documentation_versions(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('endpoint', 'auth', 'header', 'pagination', 'rate_limit', 'error_code', 'code_example')),
  method     text,
  path       text,
  key        text NOT NULL,
  data       jsonb NOT NULL,
  evidence   jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX api_contracts_version_idx ON api_contracts (version_id, kind);

-- Immutability: once written, documentation records cannot be updated. Content changes
-- always create a new documentation_versions row. (Deleting a workspace still cascades.)
CREATE FUNCTION wt_forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'WindTunnel: % on % is not allowed (documentation versions are immutable)', TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER documentation_versions_immutable
  BEFORE UPDATE ON documentation_versions FOR EACH ROW EXECUTE FUNCTION wt_forbid_mutation();
CREATE TRIGGER document_passages_immutable
  BEFORE UPDATE ON document_passages FOR EACH ROW EXECUTE FUNCTION wt_forbid_mutation();
CREATE TRIGGER api_contracts_immutable
  BEFORE UPDATE ON api_contracts FOR EACH ROW EXECUTE FUNCTION wt_forbid_mutation();

CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  actor        text NOT NULL,
  action       text NOT NULL,
  entity_type  text NOT NULL,
  entity_id    text,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_workspace_idx ON audit_log (workspace_id, created_at DESC);
