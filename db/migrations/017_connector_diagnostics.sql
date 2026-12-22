-- Owner-only, allowlisted summaries. No paths, command output or task data.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS runtime jsonb;
