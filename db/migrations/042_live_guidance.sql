-- Opaque keys bind a correction to a single active local turn. Neither the
-- provider's turn ID nor the session ID is exposed to the browser.
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS turn_key uuid;
ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS turn_key uuid;
ALTER TABLE answer_runs ADD COLUMN IF NOT EXISTS correction text
  CHECK (correction IS NULL OR (origin IN ('task','file') AND length(correction) BETWEEN 1 AND 12000));
CREATE TABLE IF NOT EXISTS run_guidance (
  seq bigserial PRIMARY KEY,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  attempt_id uuid REFERENCES attempts(id) ON DELETE CASCADE,
  answer_id uuid REFERENCES answer_runs(id) ON DELETE CASCADE,
  CHECK (num_nonnulls(attempt_id, answer_id) = 1),
  turn_key uuid NOT NULL,
  sender uuid NOT NULL REFERENCES project_memberships(id),
  instruction text NOT NULL CHECK (length(instruction) BETWEEN 1 AND 12000),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','failed','unconfirmed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  offered_at timestamptz,
  received_at timestamptz,
  CHECK ((state='delivered') = (received_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS guidance_tasks ON run_guidance(attempt_id, seq);
CREATE INDEX IF NOT EXISTS guidance_answers ON run_guidance(answer_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS guidance_in_flight ON run_guidance(coalesce(attempt_id,answer_id))
  WHERE state='pending';

-- Stop paths include revocation, withdrawal, reassignment and device changes.
-- A lost receipt is not evidence of delivery or of non-delivery.
CREATE OR REPLACE FUNCTION close_run_guidance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE run_guidance SET state=CASE WHEN offered_at IS NULL THEN 'failed' ELSE 'unconfirmed' END
    WHERE coalesce(attempt_id,answer_id)=OLD.id AND state='pending';
  NEW.turn_key := NULL;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS end_task_guidance ON attempts;
CREATE TRIGGER end_task_guidance BEFORE UPDATE OF status ON attempts FOR EACH ROW
  WHEN (OLD.status='running' AND NEW.status<>'running') EXECUTE FUNCTION close_run_guidance();
DROP TRIGGER IF EXISTS end_answer_guidance ON answer_runs;
CREATE TRIGGER end_answer_guidance BEFORE UPDATE OF status ON answer_runs FOR EACH ROW
  WHEN (OLD.status='running' AND NEW.status<>'running') EXECUTE FUNCTION close_run_guidance();
