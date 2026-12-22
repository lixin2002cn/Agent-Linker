-- Keep owner-only model information out of the capabilities shared with projects.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS catalog jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS inference jsonb;

-- offered_at distinguishes a frozen local default (NULL) from a job not yet offered.
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS inference jsonb;
