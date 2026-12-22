-- A delegated comment keeps its human owner and the identity used when posting.
-- Existing comments remain human-authored, including after a repeat migration.
ALTER TABLE file_comments
  ADD COLUMN IF NOT EXISTS author_agent_id uuid REFERENCES agents,
  ADD COLUMN IF NOT EXISTS author_agent_name text;
