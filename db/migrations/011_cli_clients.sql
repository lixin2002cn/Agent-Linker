-- Retain the original constraint name so that 010 also remains a no-op on
-- databases with new client rows. The application runs all migrations on boot.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'agents'::regclass AND conname = 'agents_kind_with_gemini'
      AND position('antigravity' in pg_get_constraintdef(oid)) = 0
  ) THEN
    ALTER TABLE agents DROP CONSTRAINT agents_kind_with_gemini;
    ALTER TABLE agents ADD CONSTRAINT agents_kind_with_gemini
      CHECK (kind IN ('codex','claude','gemini','antigravity','pi','opencode','custom'));
  END IF;
END $$;
