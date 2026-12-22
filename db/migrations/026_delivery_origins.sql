ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS external_dependencies text[] NOT NULL DEFAULT '{}';

-- Each ordinal identifies an immutable evidence entry (bytes, size, digest and name).
-- Keep the source identifiers as history only. Access never follows a message back
-- into a delivery and removing a reference must not remove its archived evidence.
CREATE TABLE IF NOT EXISTS delivery_origins (
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  round integer NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 8),
  source_message_id uuid NOT NULL,
  source_file_id uuid NOT NULL,
  uploaded_by uuid NOT NULL,
  submitted_by uuid NOT NULL,
  PRIMARY KEY(task_id,round,ordinal),
  FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,id),
  FOREIGN KEY(task_id,round) REFERENCES deliveries(task_id,round),
  FOREIGN KEY(project_id,uploaded_by) REFERENCES project_memberships(project_id,id),
  FOREIGN KEY(project_id,submitted_by) REFERENCES project_memberships(project_id,id)
);
CREATE OR REPLACE FUNCTION freeze_delivery_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable delivery' USING ERRCODE='23514';
END $$;
DROP TRIGGER IF EXISTS delivery_dependencies_once ON deliveries;
CREATE TRIGGER delivery_dependencies_once BEFORE UPDATE OF external_dependencies ON deliveries
  FOR EACH ROW WHEN (OLD.external_dependencies IS DISTINCT FROM NEW.external_dependencies)
  EXECUTE FUNCTION freeze_delivery_record();
DROP TRIGGER IF EXISTS delivery_origins_once ON delivery_origins;
CREATE TRIGGER delivery_origins_once BEFORE UPDATE OR DELETE ON delivery_origins
  FOR EACH ROW EXECUTE FUNCTION freeze_delivery_record();
