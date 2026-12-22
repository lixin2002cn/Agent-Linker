-- A crop is a derived PNG. Only PDF crops have a page number. Keep the
-- normalized rectangle on the grant as well as the disposable preparation.
ALTER TABLE discussion_preparations ADD COLUMN IF NOT EXISTS crop jsonb;
ALTER TABLE discussion_file_runs ADD COLUMN IF NOT EXISTS crop jsonb;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='discussion_preparations'::regclass
                 AND conname='discussion_rendered_selection') THEN
    ALTER TABLE discussion_preparations DROP CONSTRAINT IF EXISTS discussion_preparations_check;
    ALTER TABLE discussion_preparations ADD CONSTRAINT discussion_rendered_selection CHECK (
      (rendered IS NOT NULL) = (page IS NOT NULL OR crop IS NOT NULL)
      AND (rendered IS NULL OR (kind='png' AND octet_length(rendered) BETWEEN 1 AND 4194304))
      AND (crop IS NULL OR jsonb_typeof(crop)='object')
    );
  END IF;
END $$;

-- Workspace selections do not create uploads or duplicate the original.
-- Retain the consent record after completion but not the pixels/cell value.
CREATE TABLE IF NOT EXISTS discussion_selections (
  project_id uuid NOT NULL,
  run_id uuid PRIMARY KEY,
  FOREIGN KEY (project_id,run_id) REFERENCES answer_runs(project_id,id) ON DELETE CASCADE,
  anchor jsonb NOT NULL CHECK (jsonb_typeof(anchor)='object'),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('text','png')),
  payload bytea CHECK (octet_length(payload) BETWEEN 1 AND 4194304),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  CHECK (payload IS NULL OR encode(sha256(payload),'hex')=digest)
);
CREATE OR REPLACE FUNCTION clean_completed_selection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE discussion_selections SET payload=NULL WHERE run_id=NEW.id AND payload IS NOT NULL;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER release_selection AFTER UPDATE OF status ON answer_runs
  FOR EACH ROW WHEN (NEW.origin='file' AND OLD.status IS DISTINCT FROM NEW.status
    AND NEW.status NOT IN ('queued','running')) EXECUTE FUNCTION clean_completed_selection();
