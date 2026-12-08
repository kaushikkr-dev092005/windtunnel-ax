-- WindTunnel AX: isolated visitor copies for the public "Try your own edit" experience.
-- A trial is an ordinary workspace that is addressed by an unguessable token and deleted after it expires.
-- Everything under it (versions, experiments, runs, traces) is removed by the existing ON DELETE CASCADE rules.

ALTER TABLE workspaces ADD COLUMN trial_token text UNIQUE;
ALTER TABLE workspaces ADD COLUMN trial_expires_at timestamptz;
CREATE INDEX workspaces_trial_expiry_idx ON workspaces (trial_expires_at) WHERE trial_token IS NOT NULL;
