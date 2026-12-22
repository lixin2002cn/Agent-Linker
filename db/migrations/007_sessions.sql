-- The task itself identifies its thread, including already dispatched tasks.
-- Membership owns the cursor so removal and rejoining cannot recover old preferences.
ALTER TABLE project_members ADD COLUMN IF NOT EXISTS thread_reads jsonb
  NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(thread_reads) = 'object');
CREATE INDEX IF NOT EXISTS task_messages ON task_events(task_id, seq_no)
  WHERE event_type = 'message';
