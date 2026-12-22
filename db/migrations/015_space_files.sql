-- Small, explicitly stored copies live inside the same transaction and backup as
-- their access records. External data sets and local previews do not pass here.
CREATE TABLE IF NOT EXISTS space_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  space_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  file_path text NOT NULL CHECK (octet_length(file_path) BETWEEN 1 AND 1024),
  name_key text NOT NULL CHECK (octet_length(name_key) BETWEEN 1 AND 1024),
  bytes bytea NOT NULL CHECK (octet_length(bytes)<=4194304),
  size integer GENERATED ALWAYS AS (octet_length(bytes)) STORED,
  content_sha256 text GENERATED ALWAYS AS (encode(sha256(bytes),'hex')) STORED,
  UNIQUE(space_id,name_key),
  FOREIGN KEY(project_id,space_id) REFERENCES project_spaces(project_id,id),
  FOREIGN KEY(project_id,created_by) REFERENCES project_memberships(project_id,id)
);
CREATE INDEX IF NOT EXISTS space_capacity ON space_files(project_id);
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid='file_comments'::regclass AND conname='file_comments_support_spaces') THEN
    ALTER TABLE file_comments DROP CONSTRAINT IF EXISTS file_comments_source_type_check;
    ALTER TABLE file_comments ADD CONSTRAINT file_comments_support_spaces
      CHECK(source_type IN ('github','server_dir','agent_dir','delivery','space'));
  END IF;
END $$;
