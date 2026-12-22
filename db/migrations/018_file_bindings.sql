-- Only an opaque digest of the deployment mapping is retained. The public
-- alias may be reused, but a retired binding can never become active again.
CREATE TABLE IF NOT EXISTS file_source_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects,
  source_type text NOT NULL CHECK(source_type IN ('github','server_dir')),
  source_ref text NOT NULL,
  origin_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS live_file_binding
  ON file_source_bindings(project_id,source_type,source_ref) WHERE retired_at IS NULL;

CREATE OR REPLACE FUNCTION retire_file_sources() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE file_source_bindings SET retired_at=clock_timestamp()
   WHERE project_id=NEW.id AND retired_at IS NULL AND
   ((source_type='github' AND (OLD.git_source,OLD.repo_full_name) IS DISTINCT FROM (NEW.git_source,NEW.repo_full_name))
    OR (source_type='server_dir' AND NOT NEW.server_dirs_json ? source_ref));
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER project_file_sources AFTER UPDATE OF repo_full_name,git_source,server_dirs_json
  ON projects FOR EACH ROW EXECUTE FUNCTION retire_file_sources();

CREATE OR REPLACE FUNCTION resolve_file_binding(p uuid,kind text,ref text,digest text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE binding uuid;
BEGIN
  SELECT id INTO binding FROM file_source_bindings WHERE project_id=p AND source_type=kind
    AND source_ref=ref AND retired_at IS NULL AND origin_digest=digest;
  IF FOUND THEN RETURN binding; END IF;
  -- Serialize initial discovery/rebinding with settings, including concurrent readers.
  PERFORM 1 FROM projects WHERE id=p AND
      ((kind='github' AND COALESCE(git_source,repo_full_name)=ref) OR
       (kind='server_dir' AND server_dirs_json ? ref)) FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE file_source_bindings SET retired_at=clock_timestamp() WHERE project_id=p AND source_type=kind
    AND source_ref=ref AND retired_at IS NULL AND origin_digest<>digest;
  INSERT INTO file_source_bindings(project_id,source_type,source_ref,origin_digest)
    VALUES(p,kind,ref,digest) ON CONFLICT DO NOTHING;
  SELECT id INTO binding FROM file_source_bindings WHERE project_id=p AND source_type=kind
    AND source_ref=ref AND retired_at IS NULL AND origin_digest=digest;
  RETURN binding;
END $$;

ALTER TABLE file_comments ADD COLUMN IF NOT EXISTS binding_id uuid,
 ADD COLUMN IF NOT EXISTS original_content_sha256 text,
 ADD COLUMN IF NOT EXISTS original_anchor_json jsonb;
CREATE INDEX IF NOT EXISTS file_comment_binding ON file_comments(project_id,binding_id,commit_sha,content_sha256);
-- Stable IDs alone can be mapped without guessing. Unversioned or alias-only
-- legacy records stay unbound for review, even when the new path is identical.
UPDATE file_comments f SET binding_id=CASE
  WHEN source_type='delivery' THEN project_id
  WHEN source_type='space' THEN source_ref::uuid
  ELSE split_part(source_ref,':',3)::uuid END
WHERE binding_id IS NULL AND content_sha256 IS NOT NULL AND (
  (source_type='delivery' AND source_ref='deliveries') OR
  (source_type='space' AND EXISTS (SELECT FROM project_spaces s WHERE s.id::text=f.source_ref AND s.project_id=f.project_id)) OR
  (source_type='agent_dir' AND EXISTS (SELECT FROM project_agents pa, jsonb_array_elements(pa.shared_dirs_json) d
    WHERE pa.project_id=f.project_id AND pa.enabled AND d ? 'share_id' AND
    f.source_ref=pa.agent_id::text||':'||(d->>'alias')||':'||(d->>'share_id'))));
