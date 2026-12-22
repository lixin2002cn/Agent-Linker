-- Keep a tombstone in the original namespace. Paths referenced by legacy
-- messages without a file_id must never name a later upload.
ALTER TABLE space_files ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz,
  ADD COLUMN IF NOT EXISTS withdrawn_by uuid REFERENCES project_memberships(id),
  -- A withdrawal made after the backup may refer to a membership that did
  -- not exist then. Retain its identity without granting access in the copy.
  ADD COLUMN IF NOT EXISTS restored_withdrawal_actor uuid,
  ADD COLUMN IF NOT EXISTS withdrawn_sha256 text,
  ADD COLUMN IF NOT EXISTS withdrawn_size integer;
CREATE INDEX IF NOT EXISTS active_space_files ON space_files(project_id,space_id,file_path) WHERE withdrawn_at IS NULL;

CREATE OR REPLACE FUNCTION retire_attachment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL
    OR num_nonnulls(NEW.withdrawn_by, NEW.restored_withdrawal_actor) <> 1
    OR (NEW.restored_withdrawal_actor IS NOT NULL AND NOT EXISTS (
      SELECT FROM service_settings WHERE singleton AND recovery AND pause_code AND pause_notifications))
    OR (NEW.project_id,NEW.id,NEW.space_id,NEW.file_path,NEW.name_key,NEW.created_by)
      IS DISTINCT FROM (OLD.project_id,OLD.id,OLD.space_id,OLD.file_path,OLD.name_key,OLD.created_by)
    THEN RAISE EXCEPTION 'immutable attachment' USING ERRCODE='23514';
  END IF;
  NEW.withdrawn_sha256=OLD.content_sha256;
  NEW.withdrawn_size=OLD.size;
  NEW.bytes=''::bytea;
  UPDATE answer_runs x SET question='',context='',
      status=CASE WHEN offered_at IS NULL AND status='queued' THEN 'stopped' ELSE 'stopping' END,
      stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
    WHERE x.project_id=OLD.project_id AND x.status IN ('queued','running','stopping')
      AND ((x.origin='file' AND EXISTS(SELECT FROM file_comments f
        WHERE f.project_id=x.project_id AND f.id=x.message_id AND f.source_type='space'
          AND f.binding_id=OLD.space_id AND f.file_path=OLD.file_path))
      OR (x.origin='chat' AND EXISTS(SELECT FROM chat_messages m WHERE m.project_id=x.project_id AND m.room_id=x.room_id
        AND ((m.seq>x.context_start AND m.seq<=x.cutoff) OR m.id=x.quoted_id)
        AND EXISTS(SELECT FROM jsonb_array_elements(m.attachments) a
          WHERE lower(a->>'binding_id')=OLD.space_id::text AND a->>'file_path'=OLD.file_path))));
  -- The original join and version are still auditable by file ID, but retired
  -- comments no longer match a live space grant, notification or task link.
  UPDATE file_comments SET binding_id=OLD.id
    WHERE project_id=OLD.project_id AND source_type='space' AND binding_id=OLD.space_id AND file_path=OLD.file_path;
  UPDATE project_decisions d SET state='withdrawn',body=NULL,changed_at=clock_timestamp()
    FROM chat_messages m WHERE m.project_id=OLD.project_id AND d.project_id=m.project_id AND d.message_id=m.id
      AND d.state<>'withdrawn' AND EXISTS(SELECT FROM jsonb_array_elements(m.attachments) a
        WHERE lower(a->>'binding_id')=OLD.space_id::text AND a->>'file_path'=OLD.file_path);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER withdraw_attachment BEFORE UPDATE ON space_files
  FOR EACH ROW EXECUTE FUNCTION retire_attachment();
