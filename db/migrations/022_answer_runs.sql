CREATE TABLE IF NOT EXISTS answer_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  room_id uuid NOT NULL, message_id uuid NOT NULL,
  requester_membership_id uuid NOT NULL, owner_membership_id uuid NOT NULL,
  agent_id uuid NOT NULL REFERENCES agents, device_id uuid NOT NULL,
  access_revision uuid NOT NULL, auth_version integer NOT NULL CHECK (auth_version > 0),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  turn integer NOT NULL DEFAULT 1 CHECK (turn > 0), cutoff bigint NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','stopping','stopped','failed','completed')),
  question text NOT NULL DEFAULT '', context text NOT NULL DEFAULT '',
  inference jsonb, runtime_snapshot jsonb, usage jsonb, failure text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), offered_at timestamptz,
  start_id uuid, started_at timestamptz, external_session_id text, lease_expires_at timestamptz,
  stop_requested_at timestamptz, stop_confirmed_at timestamptz, stop_proof_json jsonb, completed_at timestamptz,
  UNIQUE(message_id,agent_id,turn),
  FOREIGN KEY(project_id,room_id,message_id) REFERENCES chat_messages(project_id,room_id,id),
  FOREIGN KEY(project_id,requester_membership_id) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(project_id,owner_membership_id) REFERENCES project_memberships(project_id,id)
);
CREATE INDEX IF NOT EXISTS active_answer_runs ON answer_runs(agent_id,status,created_at)
  WHERE status IN ('queued','running','stopping');
CREATE UNIQUE INDEX IF NOT EXISTS answer_session ON answer_runs(agent_id,external_session_id)
  WHERE external_session_id IS NOT NULL;
