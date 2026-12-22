-- Stable identities. Directory names and GitHub handles are display labels only.
CREATE UNIQUE INDEX IF NOT EXISTS membership_in_project ON project_memberships(project_id,id);
CREATE TABLE IF NOT EXISTS project_rooms (
  project_id uuid PRIMARY KEY REFERENCES projects,
  id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq>=0)
);
CREATE TABLE IF NOT EXISTS project_spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  membership_id uuid,
  scope text NOT NULL CHECK (scope IN ('project','members','member','private')),
  CHECK ((scope IN ('project','members')) = (membership_id IS NULL)),
  FOREIGN KEY (project_id,membership_id) REFERENCES project_memberships(project_id,id),
  UNIQUE (project_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_shared_root ON project_spaces(project_id,scope)
  WHERE membership_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS one_personal_root ON project_spaces(membership_id,scope)
  WHERE membership_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS member_workspaces (
  membership_id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects,
  private_inbox uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  drafts jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(drafts)='object'),
  room_start bigint CHECK (room_start>=0),
  room_read bigint,
  CHECK ((room_read IS NULL)=(room_start IS NULL) AND room_read>=room_start),
  FOREIGN KEY(project_id,membership_id) REFERENCES project_memberships(project_id,id)
);

-- Rechecking the active identity is important for repairs requested before a rejoin.
CREATE OR REPLACE FUNCTION prepare_member_space(p uuid, m uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE is_team boolean; boundary bigint;
BEGIN
  SELECT project_type='collaborative' INTO is_team FROM projects
    WHERE id=p AND archived_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT EXISTS(SELECT FROM project_members pm
    JOIN project_memberships h ON h.project_id=p AND h.id=m AND h.user_id=pm.user_id
    WHERE pm.project_id=p AND pm.membership_id=m AND h.left_at IS NULL) THEN RETURN; END IF;
  IF is_team THEN
    INSERT INTO project_rooms(project_id) VALUES(p) ON CONFLICT(project_id) DO NOTHING;
    SELECT last_seq INTO STRICT boundary FROM project_rooms WHERE project_id=p FOR UPDATE;
    INSERT INTO project_spaces(project_id,scope) VALUES(p,'project'),(p,'members') ON CONFLICT DO NOTHING;
    INSERT INTO project_spaces(project_id,membership_id,scope) VALUES(p,m,'member') ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO project_spaces(project_id,membership_id,scope) VALUES(p,m,'private') ON CONFLICT DO NOTHING;
  INSERT INTO member_workspaces(project_id,membership_id,room_start,room_read)
    VALUES(p,m,boundary,boundary) ON CONFLICT(membership_id) DO NOTHING;
END $$;

CREATE OR REPLACE FUNCTION bootstrap_member_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM prepare_member_space(NEW.project_id,NEW.membership_id);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER workspace_on_join AFTER INSERT ON project_members
  FOR EACH ROW EXECUTE FUNCTION bootstrap_member_workspace();

-- No reassignment of old data on leave. Visibility joins the CURRENT membership_id.
-- Only repair missing entries. A restart must never reset a draft or move a cursor.
CREATE OR REPLACE VIEW workspace_gaps AS
  SELECT p.id AS project_id,m.membership_id,'missing_entry' AS reason
  FROM projects p JOIN project_members m ON m.project_id=p.id
  WHERE p.archived_at IS NULL AND (
    NOT EXISTS (SELECT FROM member_workspaces w WHERE w.membership_id=m.membership_id)
    OR NOT EXISTS (SELECT FROM project_spaces s WHERE s.membership_id=m.membership_id AND scope='private')
    OR (p.project_type='collaborative' AND (
      NOT EXISTS (SELECT FROM project_rooms r WHERE r.project_id=p.id)
      OR NOT EXISTS (SELECT FROM project_spaces s WHERE s.membership_id=m.membership_id AND scope='member')
      OR (SELECT count(*) FROM project_spaces s WHERE s.project_id=p.id AND membership_id IS NULL)<>2)))
  UNION ALL
  SELECT p.id,NULL,'missing_owner' FROM projects p WHERE p.archived_at IS NULL AND
    NOT EXISTS(SELECT FROM project_members m WHERE m.project_id=p.id AND m.user_id=p.owner_id AND m.role='owner')
  UNION ALL
  SELECT m.project_id,m.membership_id,'identity_mismatch' FROM project_members m
    WHERE NOT EXISTS(SELECT FROM project_memberships h WHERE h.project_id=m.project_id
      AND h.id=m.membership_id AND h.user_id=m.user_id AND h.left_at IS NULL);
SELECT prepare_member_space(project_id,membership_id) FROM workspace_gaps
  WHERE reason='missing_entry' ORDER BY project_id,membership_id;
