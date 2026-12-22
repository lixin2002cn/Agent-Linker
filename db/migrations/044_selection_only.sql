-- Only the server can mint a detached selection. The flag travels with the
-- published PNG, including when the private copy moves into space_files.
ALTER TABLE discussion_files ADD COLUMN IF NOT EXISTS selection_only boolean NOT NULL DEFAULT false
  CHECK (NOT selection_only OR (answer_run_id IS NULL AND name LIKE 'selection-%.png'
    AND size>0 AND (bytes IS NULL OR substring(bytes FROM 1 FOR 8)=decode('89504e470d0a1a0a','hex'))));
CREATE OR REPLACE TRIGGER keep_selection_origin BEFORE UPDATE OF selection_only ON discussion_files
  FOR EACH ROW WHEN (OLD.selection_only IS DISTINCT FROM NEW.selection_only)
  EXECUTE FUNCTION block_mutation();
