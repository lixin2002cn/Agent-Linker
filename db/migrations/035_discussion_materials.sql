-- Store only the explicitly selected, current-turn material. No automatic reads of linked files.
CREATE TABLE IF NOT EXISTS discussion_preparations (
  file_id uuid PRIMARY KEY REFERENCES discussion_files(id) ON DELETE CASCADE,
  digest text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text','png','jpeg','webp')),
  extracted text,
  page integer CHECK (page BETWEEN 1 AND 500),
  rendered bytea,
  CHECK ((rendered IS NULL)=(page IS NULL)),
  CHECK (page IS NULL OR (kind='png' AND octet_length(rendered) BETWEEN 1 AND 4194304)),
  CHECK ((kind='text')=(extracted IS NOT NULL)),
  CHECK (length(extracted) BETWEEN 1 AND 12000)
);
CREATE TABLE IF NOT EXISTS discussion_file_runs (
  project_id uuid NOT NULL REFERENCES projects(id),
  run_id uuid NOT NULL,
  file_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text','png','jpeg','webp')),
  page integer,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 7),
  FOREIGN KEY(project_id,run_id) REFERENCES answer_runs(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY(project_id,file_id) REFERENCES discussion_files(project_id,id) ON DELETE CASCADE,
  PRIMARY KEY(run_id,file_id), UNIQUE(run_id,ordinal)
);
-- NULL is valid for a text extraction and for an original raster image.
-- Upgrade the draft constraint as well as newly initialized databases.
ALTER TABLE discussion_file_runs DROP CONSTRAINT IF EXISTS discussion_file_runs_check;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='discussion_file_runs'::regclass
    AND conname='discussion_input_page') THEN
    ALTER TABLE discussion_file_runs ADD CONSTRAINT discussion_input_page
      CHECK (page IS NULL OR (page BETWEEN 1 AND 500 AND kind='png'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS discussion_inputs_by_file ON discussion_file_runs(file_id);
CREATE OR REPLACE FUNCTION discard_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM discussion_preparations WHERE file_id=NEW.id;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER clean_withdrawn_material AFTER UPDATE OF withdrawn_at ON discussion_files
  FOR EACH ROW WHEN (NEW.withdrawn_at IS NOT NULL) EXECUTE FUNCTION discard_preparation();

CREATE OR REPLACE FUNCTION clean_finished_inputs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM discussion_preparations p
   WHERE p.file_id IN (SELECT file_id FROM discussion_file_runs WHERE run_id=NEW.id)
     AND NOT EXISTS(SELECT FROM discussion_file_runs x JOIN answer_runs r ON x.run_id=r.id
       WHERE x.file_id=p.file_id AND r.status IN ('queued','running'));
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER discard_finished_material AFTER UPDATE OF status ON answer_runs
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status NOT IN ('queued','running'))
  EXECUTE FUNCTION clean_finished_inputs();
