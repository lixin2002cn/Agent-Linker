-- Project settings reference deployment-approved names only. No filesystem paths in HTTP or SQL.
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS git_source text,
  ADD COLUMN IF NOT EXISTS server_dirs_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(server_dirs_json) = 'array');
ALTER TABLE file_comments
  ADD COLUMN IF NOT EXISTS content_sha256 text CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS mentions_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(mentions_json) = 'array'),
  ADD COLUMN IF NOT EXISTS deleted_body_snapshot text,
  ADD COLUMN IF NOT EXISTS undo_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK (version>0);
CREATE INDEX IF NOT EXISTS expiring_comments ON file_comments(undo_expires_at) WHERE undo_expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS discussion_tasks ON file_comments(linked_task_id) WHERE linked_task_id IS NOT NULL;
-- Preserve comment_soft_delete and both composite RESTRICT keys from 001.
-- Keep previously shared aliases stable through subsequent permission-only edits.
UPDATE project_agents pa SET shared_dirs_json = (
  SELECT jsonb_agg(CASE WHEN mount ? 'share_id' THEN mount ELSE mount || jsonb_build_object('share_id',gen_random_uuid()) END ORDER BY pos)
  FROM jsonb_array_elements(pa.shared_dirs_json) WITH ORDINALITY AS x(mount,pos)
) WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(pa.shared_dirs_json) AS m WHERE NOT m ? 'share_id');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='comments_no_truncate' AND tgrelid='file_comments'::regclass) THEN
    CREATE TRIGGER comments_no_truncate BEFORE TRUNCATE ON file_comments FOR EACH STATEMENT EXECUTE FUNCTION block_mutation();
  END IF;
END $$;
