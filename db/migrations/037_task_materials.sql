-- One fresh authorization per dispatch. Persist references and digests, never
-- the file, rendered pixels, cell value or discussion body in a task/receipt.
CREATE TABLE IF NOT EXISTS task_material_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  generation integer NOT NULL CHECK(generation>0),
  attempt_id uuid UNIQUE,
  issuer uuid NOT NULL,
  agent_id uuid NOT NULL,
  device_id uuid NOT NULL,
  auth_version integer NOT NULL CHECK(auth_version>0),
  recipient_binding text NOT NULL CHECK(recipient_binding ~ '^[0-9a-f]{64}$'),
  origin text NOT NULL CHECK(origin IN ('chat','comment')),
  message_id uuid NOT NULL,
  message_version integer NOT NULL CHECK(message_version>0),
  items jsonb NOT NULL CHECK(jsonb_typeof(items)='array' AND jsonb_array_length(items) BETWEEN 1 AND 8),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY(task_id,attempt_id) REFERENCES attempts(task_id,id),
  FOREIGN KEY(project_id,issuer) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(project_id,agent_id) REFERENCES project_agents(project_id,agent_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_material_grant ON task_material_grants(task_id)
  WHERE attempt_id IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS task_grant_source ON task_material_grants(project_id,origin,message_id);
CREATE INDEX IF NOT EXISTS task_grant_history ON task_material_grants(task_id,created_at);

-- A draft cannot carry consent across a change of assignment or purpose.
CREATE OR REPLACE FUNCTION retire_task_materials() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE task_material_grants SET revoked_at=clock_timestamp()
  WHERE task_id=NEW.id AND revoked_at IS NULL AND
      (attempt_id IS NULL OR EXISTS (SELECT FROM attempts a WHERE a.id=attempt_id AND a.status IN ('queued','running','stopping')));
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER retire_task_grant AFTER UPDATE ON tasks
  FOR EACH ROW WHEN (OLD.generation<>NEW.generation OR OLD.owner_id<>NEW.owner_id
    OR OLD.assignee_agent_id IS DISTINCT FROM NEW.assignee_agent_id
    OR OLD.title<>NEW.title OR OLD.goal<>NEW.goal OR NEW.stage IN ('cancelling','cancelled','done'))
  EXECUTE FUNCTION retire_task_materials();

ALTER TABLE file_comments ADD COLUMN IF NOT EXISTS task_source_sha256 text;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS task_source_version integer;
