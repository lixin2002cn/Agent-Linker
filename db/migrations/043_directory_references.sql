-- Project-room references already live in chat_messages.attachments. Keep
-- references from private messages, task messages and file comments separate
-- from their text, feeds, notifications, answer contexts and audit receipts.
CREATE TABLE IF NOT EXISTS directory_references (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  room_id uuid, chat_id uuid, comment_id uuid, event_id uuid,
  ordinal smallint NOT NULL CHECK (ordinal BETWEEN 0 AND 7),
  source_type text NOT NULL CHECK (source_type IN ('server_dir','agent_dir')),
  source_ref text NOT NULL,
  binding_id uuid NOT NULL,
  file_path text NOT NULL,
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  size bigint NOT NULL CHECK (size >= 0),
  CHECK (num_nonnulls(chat_id,comment_id,event_id)=1),
  CHECK ((room_id IS NOT NULL)=(chat_id IS NOT NULL)),
  FOREIGN KEY(project_id,room_id,chat_id) REFERENCES chat_messages(project_id,room_id,id),
  FOREIGN KEY(project_id,comment_id) REFERENCES file_comments(project_id,id),
  FOREIGN KEY(project_id,event_id) REFERENCES task_events(project_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS directory_chat ON directory_references(chat_id,ordinal) WHERE chat_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS directory_event ON directory_references(event_id,ordinal) WHERE event_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS directory_comment ON directory_references(comment_id,ordinal) WHERE comment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION discard_directory_references() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='chat_messages' THEN
    DELETE FROM directory_references WHERE chat_id=NEW.id;
  ELSIF TG_TABLE_NAME='task_events' THEN
    DELETE FROM directory_references WHERE event_id=NEW.id;
  ELSE
    DELETE FROM directory_references WHERE comment_id=NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER forget_chat_references AFTER UPDATE OF deleted_at ON chat_messages
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION discard_directory_references();
CREATE OR REPLACE TRIGGER forget_event_references AFTER UPDATE OF payload_json ON task_events
  FOR EACH ROW WHEN (NEW.event_type='message' AND NEW.payload_json->>'deleted'='true')
  EXECUTE FUNCTION discard_directory_references();
CREATE OR REPLACE TRIGGER forget_comment_references AFTER UPDATE OF undo_expires_at,deleted_at,binding_id ON file_comments
  FOR EACH ROW WHEN ((NEW.deleted_at IS NOT NULL AND NEW.undo_expires_at IS NULL)
    OR (OLD.binding_id IS NOT NULL AND OLD.binding_id IS DISTINCT FROM NEW.binding_id))
  EXECUTE FUNCTION discard_directory_references();
