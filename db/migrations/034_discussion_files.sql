-- One ID has exactly one lifetime: reserved by one membership, attached once
-- to one record, then retired. Private messages move their bytes to space_files.
CREATE UNIQUE INDEX IF NOT EXISTS project_event_id ON task_events(project_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS project_answer_id ON answer_runs(project_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS project_space_file_creator ON space_files(project_id,id,created_by);
CREATE TABLE IF NOT EXISTS discussion_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz DEFAULT clock_timestamp()+interval '24 hours',
  name text NOT NULL CHECK(octet_length(name) BETWEEN 1 AND 240),
  size integer NOT NULL CHECK(size BETWEEN 0 AND 4194304),
  content_sha256 text NOT NULL CHECK(content_sha256 ~ '^[0-9a-f]{64}$'),
  bytes bytea,
  ordinal smallint CHECK(ordinal BETWEEN 0 AND 7),
  room_id uuid, chat_id uuid, comment_id uuid, event_id uuid,
  source_binding_id uuid, source_sha256 text,
  space_file_id uuid UNIQUE,
  answer_run_id uuid,
  withdrawn_at timestamptz, withdrawn_by uuid,
  UNIQUE(project_id,id),
  FOREIGN KEY(project_id,created_by) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(project_id,withdrawn_by) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(project_id,room_id,chat_id) REFERENCES chat_messages(project_id,room_id,id),
  FOREIGN KEY(project_id,comment_id) REFERENCES file_comments(project_id,id),
  FOREIGN KEY(project_id,event_id) REFERENCES task_events(project_id,id),
  FOREIGN KEY(project_id,answer_run_id) REFERENCES answer_runs(project_id,id),
  FOREIGN KEY(project_id,space_file_id,created_by) REFERENCES space_files(project_id,id,created_by),
  CHECK((expires_at IS NOT NULL)=(ordinal IS NULL)),
  CHECK(num_nonnulls(chat_id,comment_id,event_id)=num_nonnulls(ordinal)),
  CHECK((room_id IS NOT NULL)=(chat_id IS NOT NULL)),
  CHECK((source_binding_id IS NOT NULL)=(comment_id IS NOT NULL)),
  CHECK((source_sha256 IS NOT NULL)=(comment_id IS NOT NULL)),
  CHECK(space_file_id IS NULL OR chat_id IS NOT NULL),
  CHECK(withdrawn_at IS NOT NULL OR withdrawn_by IS NULL),
  CHECK((bytes IS NULL)=(withdrawn_at IS NOT NULL OR space_file_id IS NOT NULL)),
  CHECK(bytes IS NULL OR (octet_length(bytes)=size AND encode(sha256(bytes),'hex')=content_sha256))
);
CREATE UNIQUE INDEX IF NOT EXISTS discussion_chat_ordinal ON discussion_files(chat_id,ordinal) WHERE chat_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS discussion_comment_ordinal ON discussion_files(comment_id,ordinal) WHERE comment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS discussion_event_ordinal ON discussion_files(event_id,ordinal) WHERE event_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS discussion_output_ordinal ON discussion_files(answer_run_id,ordinal) WHERE answer_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS discussion_reservations ON discussion_files(expires_at)
  WHERE expires_at IS NOT NULL AND withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS discussion_capacity ON discussion_files(project_id)
  WHERE withdrawn_at IS NULL AND space_file_id IS NULL;

CREATE OR REPLACE FUNCTION guard_discussion_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.withdrawn_at IS NOT NULL OR
    (OLD.id,OLD.project_id,OLD.created_at,OLD.created_by,OLD.name,OLD.size,OLD.content_sha256,OLD.answer_run_id)
    IS DISTINCT FROM
    (NEW.id,NEW.project_id,NEW.created_at,NEW.created_by,NEW.name,NEW.size,NEW.content_sha256,NEW.answer_run_id)
    THEN RAISE EXCEPTION 'immutable discussion file' USING ERRCODE='23514';
  END IF;
  IF NEW.withdrawn_at IS NOT NULL THEN
    IF (OLD.ordinal,OLD.room_id,OLD.chat_id,OLD.comment_id,OLD.event_id,OLD.source_binding_id,
        OLD.source_sha256,OLD.space_file_id,OLD.expires_at) IS DISTINCT FROM
       (NEW.ordinal,NEW.room_id,NEW.chat_id,NEW.comment_id,NEW.event_id,NEW.source_binding_id,
        NEW.source_sha256,NEW.space_file_id,NEW.expires_at)
      THEN RAISE EXCEPTION 'immutable discussion link' USING ERRCODE='23514';
    END IF;
    NEW.bytes=NULL;
    RETURN NEW;
  END IF;
  IF OLD.ordinal IS NOT NULL OR NEW.ordinal IS NULL OR OLD.expires_at<=statement_timestamp()
    THEN RAISE EXCEPTION 'invalid discussion reservation' USING ERRCODE='23514';
  END IF;
  IF NEW.space_file_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM space_files s JOIN project_spaces r ON r.id=s.space_id AND r.project_id=s.project_id
    JOIN private_threads h ON h.project_id=r.project_id AND h.membership_id=r.membership_id
    WHERE s.project_id=NEW.project_id AND s.id=NEW.space_file_id AND s.withdrawn_at IS NULL
      AND s.size=NEW.size AND s.content_sha256=NEW.content_sha256 AND r.scope='private'
      AND h.id=NEW.room_id AND h.membership_id=NEW.created_by)
    THEN RAISE EXCEPTION 'invalid private transfer' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER protect_discussion_file BEFORE UPDATE ON discussion_files
  FOR EACH ROW EXECUTE FUNCTION guard_discussion_file();
CREATE OR REPLACE TRIGGER retain_discussion_file BEFORE DELETE ON discussion_files
  FOR EACH ROW EXECUTE FUNCTION block_mutation();

-- Revocation closes a pending answer in the same transaction as the source.
-- An offered run still needs stop confirmation from its paired device.
CREATE OR REPLACE FUNCTION invalidate_discussion_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE answer_runs SET question='',context='',lease_expires_at=NULL,
    status=CASE WHEN offered_at IS NULL AND status='queued' THEN 'stopped' ELSE 'stopping' END,
    stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
    WHERE project_id=OLD.project_id AND status IN ('queued','running','stopping')
      AND (chat_source=OLD.chat_id OR file_source=OLD.comment_id OR task_source=OLD.event_id);
  IF OLD.chat_id IS NOT NULL THEN
    UPDATE project_decisions SET state='withdrawn',body=NULL,changed_at=clock_timestamp()
      WHERE project_id=OLD.project_id AND message_id=OLD.chat_id AND state<>'withdrawn';
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER invalidate_discussion_material AFTER UPDATE OF withdrawn_at ON discussion_files
  FOR EACH ROW WHEN (OLD.ordinal IS NOT NULL AND NEW.withdrawn_at IS NOT NULL)
  EXECUTE FUNCTION invalidate_discussion_file();

CREATE OR REPLACE FUNCTION retire_discussion_files() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='chat_messages' THEN
    UPDATE space_files s SET withdrawn_at=NEW.deleted_at,withdrawn_by=NEW.author_membership_id
      FROM discussion_files f WHERE f.chat_id=NEW.id AND f.space_file_id=s.id
        AND f.withdrawn_at IS NULL AND s.withdrawn_at IS NULL;
    UPDATE discussion_files SET withdrawn_at=NEW.deleted_at,withdrawn_by=NEW.author_membership_id
      WHERE chat_id=NEW.id AND withdrawn_at IS NULL;
  ELSIF TG_TABLE_NAME='space_files' THEN
    UPDATE discussion_files SET withdrawn_at=NEW.withdrawn_at,withdrawn_by=NEW.withdrawn_by
      WHERE space_file_id=NEW.id AND withdrawn_at IS NULL;
  ELSIF TG_TABLE_NAME='task_events' THEN
    UPDATE discussion_files SET withdrawn_at=clock_timestamp(),withdrawn_by=NEW.actor_membership_id
      WHERE event_id=NEW.id AND withdrawn_at IS NULL;
  ELSIF TG_TABLE_NAME='file_comments' THEN
    UPDATE discussion_files SET withdrawn_at=clock_timestamp(),
        withdrawn_by=CASE WHEN NEW.deleted_at IS NOT NULL THEN NEW.author_membership_id END
      WHERE comment_id=NEW.id AND withdrawn_at IS NULL;
  ELSIF TG_TABLE_NAME='project_members' THEN
    UPDATE discussion_files SET withdrawn_at=clock_timestamp()
      WHERE project_id=OLD.project_id AND created_by=OLD.membership_id AND ordinal IS NULL AND withdrawn_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER retire_chat_files AFTER UPDATE OF deleted_at ON chat_messages
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION retire_discussion_files();
CREATE OR REPLACE TRIGGER retire_private_files AFTER UPDATE OF withdrawn_at ON space_files
  FOR EACH ROW WHEN (NEW.withdrawn_at IS NOT NULL) EXECUTE FUNCTION retire_discussion_files();
CREATE OR REPLACE TRIGGER retire_event_files AFTER UPDATE OF payload_json ON task_events
  FOR EACH ROW WHEN (NEW.event_type='message' AND NEW.payload_json->>'deleted'='true')
  EXECUTE FUNCTION retire_discussion_files();
-- The existing comment cleanup clears undo_expires_at after the undo window.
-- Deleted comments are hidden immediately by the parent query, even before cleanup.
CREATE OR REPLACE TRIGGER retire_comment_files AFTER UPDATE OF undo_expires_at,deleted_at,binding_id ON file_comments
  FOR EACH ROW WHEN ((NEW.deleted_at IS NOT NULL AND NEW.undo_expires_at IS NULL)
    OR (OLD.binding_id IS NOT NULL AND OLD.binding_id IS DISTINCT FROM NEW.binding_id))
  EXECUTE FUNCTION retire_discussion_files();
CREATE OR REPLACE TRIGGER retire_member_reservations AFTER DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION retire_discussion_files();
