-- Keep project_members as the active roster, including the old (project_id,user_id)
-- primary key. A separate, durable row owns each stay and all of its private state.
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS project_type text NOT NULL DEFAULT 'collaborative'
    CHECK (project_type IN ('personal','collaborative')),
  ADD COLUMN IF NOT EXISTS quick_notes boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS one_quick_notes ON projects(owner_id)
  WHERE quick_notes AND archived_at IS NULL;
CREATE TABLE IF NOT EXISTS project_memberships (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects,
  user_id uuid NOT NULL REFERENCES users,
  role text NOT NULL CHECK (role IN ('owner','admin','member')),
  joined_at timestamptz NOT NULL,
  left_at timestamptz,
  display_name text NOT NULL,
  github_login text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current_membership
  ON project_memberships(project_id,user_id) WHERE left_at IS NULL;
ALTER TABLE project_members ADD COLUMN IF NOT EXISTS membership_id uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS current_membership_id ON project_members(membership_id);
INSERT INTO project_memberships(id,project_id,user_id,role,joined_at,display_name,github_login)
  SELECT m.membership_id,m.project_id,m.user_id,m.role,m.joined_at,u.display_name,u.github_login
  FROM project_members m JOIN users u ON u.id=m.user_id
  ON CONFLICT(id) DO NOTHING;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='project_members'::regclass
      AND conname='roster_membership') THEN
    ALTER TABLE project_members ADD CONSTRAINT roster_membership
      FOREIGN KEY(membership_id) REFERENCES project_memberships(id);
  END IF;
END $$;
CREATE OR REPLACE FUNCTION record_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE project_memberships h SET left_at=clock_timestamp(),display_name=u.display_name,
        github_login=u.github_login
      FROM users u WHERE h.id=OLD.membership_id AND u.id=OLD.user_id AND h.left_at IS NULL;
    RETURN OLD;
  END IF;
  IF EXISTS(SELECT FROM projects p WHERE p.id=NEW.project_id AND p.project_type='personal'
      AND (p.owner_id<>NEW.user_id OR NEW.role<>'owner')) THEN
    RAISE EXCEPTION 'personal project' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    INSERT INTO project_memberships(id,project_id,user_id,role,joined_at,display_name,github_login)
      SELECT NEW.membership_id,NEW.project_id,NEW.user_id,NEW.role,NEW.joined_at,display_name,github_login
      FROM users WHERE id=NEW.user_id;
  ELSE
    IF (OLD.membership_id,OLD.project_id,OLD.user_id,OLD.joined_at)
        IS DISTINCT FROM (NEW.membership_id,NEW.project_id,NEW.user_id,NEW.joined_at) THEN
      RAISE EXCEPTION 'immutable membership identity' USING ERRCODE='23514';
    END IF;
    UPDATE project_memberships SET role=NEW.role WHERE id=NEW.membership_id AND left_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER membership_history
  BEFORE INSERT OR DELETE OR UPDATE OF role,project_id,user_id,joined_at,membership_id ON project_members
  FOR EACH ROW EXECUTE FUNCTION record_membership();

-- Never infer a legacy invitation's target from today's spelling of a login.
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS target_github_id bigint CHECK(target_github_id>0);
CREATE UNIQUE INDEX IF NOT EXISTS pending_invite_identity ON invitations(project_id,target_github_id)
  WHERE status='pending' AND target_github_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS revoked_sessions (
  digest text PRIMARY KEY, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS revoked_session_expiry ON revoked_sessions(expires_at);

-- Preserve the published signature even after a user or an Agent is renamed.
-- Do not infer an old author's membership if the current stay started later.
ALTER TABLE task_events
  ADD COLUMN IF NOT EXISTS actor_membership_id uuid REFERENCES project_memberships,
  ADD COLUMN IF NOT EXISTS actor_label text,
  ADD COLUMN IF NOT EXISTS actor_login text,
  ADD COLUMN IF NOT EXISTS actor_agent_name text;
ALTER TABLE file_comments
  ADD COLUMN IF NOT EXISTS author_membership_id uuid REFERENCES project_memberships,
  ADD COLUMN IF NOT EXISTS author_login text,
  ADD COLUMN IF NOT EXISTS author_display_name text;
UPDATE task_events e SET actor_login=u.github_login,
    actor_agent_name=(SELECT a.name FROM agents a WHERE a.id=e.actor_agent_id),
    actor_label=concat(
    (SELECT a.name||' · ' FROM agents a WHERE a.id=e.actor_agent_id),u.display_name,' · @',u.github_login),
    actor_membership_id=(SELECT m.membership_id FROM project_members m WHERE m.project_id=e.project_id
      AND m.user_id=u.id AND m.joined_at<=e.created_at)
  FROM users u WHERE u.id=e.actor_user_id AND e.project_id IS NOT NULL AND e.actor_label IS NULL;
UPDATE file_comments f SET author_login=u.github_login,author_display_name=u.display_name,
    author_membership_id=(SELECT m.membership_id FROM project_members m WHERE m.project_id=f.project_id
      AND m.user_id=u.id AND m.joined_at<=f.created_at)
  FROM users u WHERE u.id=f.author_id AND f.author_login IS NULL;
CREATE OR REPLACE FUNCTION record_byline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.project_id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='task_events' THEN
    SELECT m.membership_id,u.github_login,a.name,concat(a.name||' · ',u.display_name,' · @',u.github_login)
      INTO NEW.actor_membership_id,NEW.actor_login,NEW.actor_agent_name,NEW.actor_label
      FROM users u LEFT JOIN agents a ON a.id=NEW.actor_agent_id
      LEFT JOIN project_members m ON m.project_id=NEW.project_id AND m.user_id=u.id
      WHERE u.id=NEW.actor_user_id;
  ELSE
    SELECT m.membership_id,u.github_login,u.display_name
      INTO NEW.author_membership_id,NEW.author_login,NEW.author_display_name
      FROM users u LEFT JOIN project_members m ON m.project_id=NEW.project_id AND m.user_id=u.id
      WHERE u.id=NEW.author_id;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER event_byline BEFORE INSERT ON task_events
  FOR EACH ROW EXECUTE FUNCTION record_byline();
CREATE OR REPLACE TRIGGER comment_byline BEFORE INSERT ON file_comments
  FOR EACH ROW EXECUTE FUNCTION record_byline();
