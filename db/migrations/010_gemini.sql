-- Keep 001 intact for existing installations. The renamed check also marks this
-- upgrade complete, avoiding a table rewrite or a constraint swap on restart.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agents'::regclass AND conname = 'agents_kind_with_gemini'
  ) THEN
    ALTER TABLE agents ADD CONSTRAINT agents_kind_with_gemini
      CHECK (kind IN ('codex','claude','gemini','opencode','custom'));
    ALTER TABLE agents DROP CONSTRAINT IF EXISTS agents_kind_check;
  END IF;
END $$;
