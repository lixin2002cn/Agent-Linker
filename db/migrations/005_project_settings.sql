ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS color text NOT NULL DEFAULT 'blue'
    CHECK(color IN ('blue','teal','violet','orange','rose','gray')),
  ADD COLUMN IF NOT EXISTS default_branch text,
  ADD COLUMN IF NOT EXISTS settings_version integer NOT NULL DEFAULT 1 CHECK(settings_version>0),
  ADD COLUMN IF NOT EXISTS code_policy text NOT NULL DEFAULT 'standard'
    CHECK(code_policy IN ('standard','managers','off')),
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS code_repository text;

-- Both the file workspace and project settings can change the selected repository.
-- An old branch selection must not accidentally apply to a different repository.
CREATE OR REPLACE FUNCTION project_settings_updated() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.repo_full_name, OLD.git_source) IS DISTINCT FROM (NEW.repo_full_name, NEW.git_source)
    AND OLD.default_branch IS NOT DISTINCT FROM NEW.default_branch
    AND current_setting('agent_linker.verified_branch',true) IS DISTINCT FROM
        jsonb_build_array(NEW.id,NEW.repo_full_name,NEW.default_branch)::text THEN
    NEW.default_branch := NULL;
  END IF;
  NEW.settings_version := OLD.settings_version + 1;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER project_settings_revision
  BEFORE UPDATE OF name, description, color, repo_full_name, git_source, default_branch,
    owner_id, code_policy, code_repository
  ON projects FOR EACH ROW EXECUTE FUNCTION project_settings_updated();

CREATE INDEX IF NOT EXISTS feishu_latest ON task_events(project_id, stream_seq DESC)
  WHERE event_type='feishu.test';
