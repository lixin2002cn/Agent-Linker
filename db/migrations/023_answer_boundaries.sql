ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS quoted_id uuid;
ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS context_start bigint NOT NULL DEFAULT 0;
ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS author_label text;
CREATE INDEX IF NOT EXISTS answer_by_source ON answer_runs(project_id,room_id,cutoff);
CREATE OR REPLACE FUNCTION invalidate_chat_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Never let a summary for an edited or revoked source reach a fresh session.
  -- Work already sent requires confirmation of actual stop from its device.
  IF TG_TABLE_NAME='room_agents' THEN
    UPDATE answer_runs SET question='',context='',
       status=CASE WHEN offered_at IS NULL AND status='queued' THEN 'stopped' ELSE 'stopping' END,
       stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
      WHERE project_id=OLD.project_id AND access_revision=OLD.revision AND agent_id=OLD.agent_id
        AND status IN ('queued','running','stopping');
  ELSIF TG_TABLE_NAME='project_members' THEN
    UPDATE answer_runs SET question='',context='',
       status=CASE WHEN offered_at IS NULL AND status='queued' THEN 'stopped' ELSE 'stopping' END,
       stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
      WHERE project_id=OLD.project_id AND OLD.membership_id IN (requester_membership_id,owner_membership_id)
        AND status IN ('queued','running','stopping');
  ELSIF TG_TABLE_NAME='project_agents' THEN
    IF NOT NEW.enabled OR NEW.auth_version<>OLD.auth_version THEN
      UPDATE answer_runs SET question='',context='',
        status=CASE WHEN offered_at IS NULL AND status='queued' THEN 'stopped' ELSE 'stopping' END,
        stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
      WHERE project_id=OLD.project_id AND agent_id=OLD.agent_id AND auth_version=OLD.auth_version
        AND status IN ('queued','running','stopping');
    END IF;
  ELSE
    UPDATE answer_runs SET question='',context='',
       status=CASE WHEN offered_at IS NULL AND status='queued' THEN 'stopped' ELSE 'stopping' END,
       stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
      WHERE project_id=OLD.project_id AND room_id=OLD.room_id AND ((OLD.seq>context_start AND OLD.seq<=cutoff) OR quoted_id=OLD.id)
        AND status IN ('queued','running','stopping');
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER invalidate_chat_on_edit AFTER UPDATE OF version,body,deleted_at ON chat_messages
  FOR EACH ROW EXECUTE FUNCTION invalidate_chat_context();
CREATE OR REPLACE TRIGGER invalidate_on_leave AFTER DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION invalidate_chat_context();
CREATE OR REPLACE TRIGGER invalidate_on_grant AFTER UPDATE OF enabled,auth_version ON project_agents
  FOR EACH ROW EXECUTE FUNCTION invalidate_chat_context();
CREATE OR REPLACE TRIGGER invalidate_on_remove AFTER UPDATE OF revision OR DELETE ON room_agents
  FOR EACH ROW EXECUTE FUNCTION invalidate_chat_context();
