ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS slot_override integer CHECK (slot_override BETWEEN 1 AND 8),
  ADD COLUMN IF NOT EXISTS runtime_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS catalog_reported_at timestamptz;
-- An old connector declares a single fixed capacity. New connectors distinguish
-- a local default from the largest value their owner permits the web app to use.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS effective_slots integer GENERATED ALWAYS AS (
  CASE WHEN capabilities_json->>'slots' ~ '^[1-8]$' THEN
    least(coalesce(slot_override,(capabilities_json->>'slots')::int),
      CASE WHEN capabilities_json->>'slot_limit' ~ '^[1-8]$' THEN (capabilities_json->>'slot_limit')::int
           ELSE (capabilities_json->>'slots')::int END)
  END
) STORED;
CREATE OR REPLACE FUNCTION runtime_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.device_id IS DISTINCT FROM OLD.device_id THEN
    NEW.slot_override:=NULL;
    NEW.catalog_reported_at:=NULL;
  END IF;
  IF (NEW.device_id,NEW.slot_override,NEW.inference,NEW.catalog,NEW.capabilities_json)
     IS DISTINCT FROM (OLD.device_id,OLD.slot_override,OLD.inference,OLD.catalog,OLD.capabilities_json) THEN
    NEW.runtime_version:=OLD.runtime_version+1;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER runtime_revision BEFORE UPDATE OF device_id,slot_override,inference,catalog,capabilities_json
  ON agents FOR EACH ROW EXECUTE FUNCTION runtime_revision();
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS runtime_snapshot jsonb;
CREATE INDEX IF NOT EXISTS attempts_agent_load ON attempts(agent_id,status)
  WHERE status IN ('queued','running','stopping');
