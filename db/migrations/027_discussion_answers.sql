-- Keep each answer tied to its original record. A discussion has no mirror in a room.
ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'chat'
  CHECK (origin IN ('chat','file','task'));
ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS predecessor uuid REFERENCES answer_runs(id);
CREATE UNIQUE INDEX IF NOT EXISTS one_correction ON answer_runs(predecessor) WHERE predecessor IS NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid='answer_runs'::regclass AND conname='answer_chat_source') THEN
    ALTER TABLE answer_runs
      DROP CONSTRAINT answer_runs_project_id_room_id_message_id_fkey,
      ADD COLUMN chat_source uuid GENERATED ALWAYS AS (CASE WHEN origin='chat' THEN message_id END) STORED,
      ADD COLUMN file_source uuid GENERATED ALWAYS AS (CASE WHEN origin='file' THEN message_id END) STORED,
      ADD COLUMN task_source uuid GENERATED ALWAYS AS (CASE WHEN origin='task' THEN message_id END) STORED,
      ADD CONSTRAINT answer_chat_source FOREIGN KEY(project_id,room_id,chat_source)
        REFERENCES chat_messages(project_id,room_id,id),
      ADD CONSTRAINT answer_file_source FOREIGN KEY(project_id,file_source) REFERENCES file_comments(project_id,id),
      ADD CONSTRAINT answer_task_source FOREIGN KEY(task_source) REFERENCES task_events(id);
  END IF;
END $$;
CREATE OR REPLACE FUNCTION invalidate_discussion_answer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE answer_runs SET question='',context='',
    status=CASE WHEN offered_at IS NULL AND status='queued' THEN 'stopped' ELSE 'stopping' END,
    stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
  WHERE project_id=OLD.project_id AND origin=TG_ARGV[0]
    AND (OLD.id IN (message_id,quoted_id) OR (origin='file' AND room_id=OLD.id))
    AND status IN ('queued','running');
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER invalidate_on_task_message AFTER UPDATE OF payload_json ON task_events
  FOR EACH ROW WHEN (OLD.event_type='message' AND OLD.payload_json IS DISTINCT FROM NEW.payload_json)
  EXECUTE FUNCTION invalidate_discussion_answer('task');
CREATE OR REPLACE TRIGGER invalidate_on_file_comment AFTER UPDATE OF body,anchor_json,deleted_at,content_sha256,binding_id ON file_comments
  FOR EACH ROW WHEN (OLD.body IS DISTINCT FROM NEW.body OR OLD.anchor_json IS DISTINCT FROM NEW.anchor_json
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.content_sha256 IS DISTINCT FROM NEW.content_sha256
    OR OLD.binding_id IS DISTINCT FROM NEW.binding_id)
  EXECUTE FUNCTION invalidate_discussion_answer('file');

ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS linked_task_id uuid;
DO $$
BEGIN
 IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='chat_messages'::regclass AND conname='room_task') THEN
   ALTER TABLE chat_messages ADD CONSTRAINT room_task FOREIGN KEY(project_id,linked_task_id)
     REFERENCES tasks(project_id,id) ON DELETE SET NULL (linked_task_id);
 END IF;
END $$;

-- No pending answer composed for the old group can be posted to a new audience.
CREATE OR REPLACE FUNCTION protect_group_cutoff() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE answer_runs x SET question='',context='',stop_requested_at=clock_timestamp(),
    status=CASE WHEN x.status='queued' AND x.offered_at IS NULL THEN 'stopped' ELSE 'stopping' END
  FROM project_rooms r WHERE x.project_id=NEW.project_id AND x.project_id=r.project_id
    AND x.room_id=r.id AND x.origin='chat' AND x.context_start<NEW.room_start
    AND x.status IN ('queued','running');
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER protect_new_reader AFTER INSERT OR UPDATE OF room_start ON member_workspaces
 FOR EACH ROW WHEN (NEW.room_start IS NOT NULL) EXECUTE FUNCTION protect_group_cutoff();
