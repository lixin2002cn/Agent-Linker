-- A thread remains readable by its original membership. Its Agent can only
-- continue while the original grant and device are current.
CREATE TABLE IF NOT EXISTS private_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  membership_id uuid NOT NULL,
  agent_id uuid NOT NULL REFERENCES agents,
  device_id uuid NOT NULL,
  auth_version integer NOT NULL,
  agent_label text NOT NULL,
  last_seq bigint NOT NULL DEFAULT 0,
  read_seq bigint NOT NULL DEFAULT 0 CHECK(read_seq >= 0 AND read_seq <= last_seq),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(project_id,membership_id) REFERENCES project_memberships(project_id,id)
);
CREATE INDEX IF NOT EXISTS private_inbox ON private_threads(membership_id,project_id);
-- A decision is deliberately separate from both chat and ephemeral summaries.
-- Redact its derived text as soon as the original changes. Retain audit IDs.
CREATE TABLE IF NOT EXISTS project_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  room_id uuid NOT NULL REFERENCES project_rooms(id),
  message_id uuid NOT NULL,
  message_version integer NOT NULL,
  proposed_by uuid NOT NULL,
  confirmed_by uuid,
  body text,
  state text NOT NULL DEFAULT 'proposed' CHECK(state IN ('proposed','confirmed','withdrawn')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((state='withdrawn')=(body IS NULL)),
  CHECK(state<>'confirmed' OR confirmed_by IS NOT NULL),
  FOREIGN KEY(project_id,room_id,message_id) REFERENCES chat_messages(project_id,room_id,id),
  FOREIGN KEY(project_id,proposed_by) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(project_id,confirmed_by) REFERENCES project_memberships(project_id,id)
);
CREATE INDEX IF NOT EXISTS decisions_by_source ON project_decisions(project_id,message_id);
CREATE OR REPLACE FUNCTION invalidate_chat_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE project_decisions SET state='withdrawn',body=NULL,changed_at=clock_timestamp()
    WHERE project_id=OLD.project_id AND message_id=OLD.id AND state<>'withdrawn';
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER invalidate_decision_on_edit AFTER UPDATE OF version,body,deleted_at ON chat_messages
  FOR EACH ROW EXECUTE FUNCTION invalidate_chat_decision();
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS recovery_digest text;
