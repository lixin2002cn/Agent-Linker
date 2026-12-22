ALTER TABLE member_workspaces ADD COLUMN IF NOT EXISTS room_muted boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  room_id uuid NOT NULL, seq bigint NOT NULL CHECK(seq>0),
  author_membership_id uuid NOT NULL, author_agent_id uuid REFERENCES agents,
  author_label text NOT NULL, body text,
  reply_to uuid, mentions jsonb NOT NULL DEFAULT '[]', attachments jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  edited_at timestamptz, deleted_at timestamptz,
  UNIQUE(project_id,room_id,seq), UNIQUE(project_id,room_id,id),
  FOREIGN KEY (project_id,author_membership_id) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY (project_id,room_id,reply_to) REFERENCES chat_messages(project_id,room_id,id),
  CHECK((body IS NULL)=(deleted_at IS NOT NULL)),
  CHECK(deleted_at IS NULL OR (mentions='[]' AND attachments='[]'))
);
CREATE INDEX IF NOT EXISTS chat_authors ON chat_messages(room_id,author_membership_id,seq DESC) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS room_agents (
  project_id uuid NOT NULL REFERENCES project_rooms(project_id),
  agent_id uuid NOT NULL, membership_id uuid NOT NULL, revision uuid NOT NULL DEFAULT gen_random_uuid(),
  device_id uuid NOT NULL, auth_version integer NOT NULL, granted_after bigint NOT NULL, joined_after bigint,
  PRIMARY KEY(project_id,agent_id),
  FOREIGN KEY(project_id,agent_id) REFERENCES project_agents(project_id,agent_id),
  FOREIGN KEY(project_id,membership_id) REFERENCES project_memberships(project_id,id),
  CHECK(joined_after>=granted_after)
);
-- Changing a project grant, device or owner's membership never moves group
-- authorisation to the new principal, even if labels happen to match.
CREATE OR REPLACE FUNCTION expire_room_agent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='project_members' THEN
    DELETE FROM room_agents WHERE membership_id=OLD.membership_id;
  ELSIF TG_TABLE_NAME='agents' THEN
    IF OLD.device_id IS DISTINCT FROM NEW.device_id OR NEW.deleted_at IS NOT NULL THEN
      DELETE FROM room_agents WHERE agent_id=OLD.id;
    END IF;
  ELSE
    IF NEW.auth_version<>OLD.auth_version OR NOT NEW.enabled THEN
      DELETE FROM room_agents WHERE project_id=OLD.project_id AND agent_id=OLD.agent_id;
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER revoke_member_chat AFTER DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION expire_room_agent();
CREATE OR REPLACE TRIGGER revoke_device_chat AFTER UPDATE OF device_id,deleted_at ON agents
  FOR EACH ROW EXECUTE FUNCTION expire_room_agent();
CREATE OR REPLACE TRIGGER revoke_project_chat AFTER UPDATE OF enabled,auth_version ON project_agents
  FOR EACH ROW EXECUTE FUNCTION expire_room_agent();
