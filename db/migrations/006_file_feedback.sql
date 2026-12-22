-- A follow belongs to a membership, so leaving a project also removes its inbox.
-- Keep references and read cursors here, never a copy of a file or a comment.
ALTER TABLE project_members
  ADD COLUMN IF NOT EXISTS file_watches jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(file_watches) = 'array'),
  ADD COLUMN IF NOT EXISTS file_read_seq bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS file_seen uuid[] NOT NULL DEFAULT '{}';

ALTER TABLE file_comments
  ADD COLUMN IF NOT EXISTS root_comment_id uuid,
  ADD COLUMN IF NOT EXISTS resolved boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS highlight_color text NOT NULL DEFAULT 'yellow'
    CHECK (highlight_color IN ('yellow','blue','green'));
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='file_comments'::regclass AND conname='file_comments_thread_fk') THEN
    ALTER TABLE file_comments ADD CONSTRAINT file_comments_thread_fk
      FOREIGN KEY(project_id,root_comment_id) REFERENCES file_comments(project_id,id);
    ALTER TABLE file_comments DROP CONSTRAINT IF EXISTS file_comments_source_type_check;
    ALTER TABLE file_comments ADD CONSTRAINT file_comments_source_type_check
      CHECK(source_type IN ('github','server_dir','agent_dir','delivery'));
  END IF;
  IF EXISTS (SELECT FROM file_comments WHERE parent_comment_id IS NOT NULL AND root_comment_id IS NULL) THEN
    WITH RECURSIVE tree AS (
      SELECT id, id AS root_id FROM file_comments WHERE parent_comment_id IS NULL
      UNION ALL
      SELECT f.id,t.root_id FROM file_comments f JOIN tree t ON f.parent_comment_id=t.id
    )
    UPDATE file_comments f SET root_comment_id=t.root_id FROM tree t
      WHERE f.id=t.id AND f.parent_comment_id IS NOT NULL AND f.root_comment_id IS NULL;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS file_discussion_roots ON file_comments(root_comment_id) WHERE root_comment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS file_comment_notifications
  ON task_events(project_id,(payload_json->>'comment_id'),stream_seq DESC) WHERE event_type LIKE 'comment.%';
