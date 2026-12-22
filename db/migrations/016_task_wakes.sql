-- A queued attempt is the durable continuation, including the original instruction,
-- generation, grant, and resume binding. Recovery mode may record a stop without
-- starting its successor. Never infer a second run from an expired lease.
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid='attempts'::regclass
      AND attname='awaiting_release' AND NOT attisdropped) THEN
    ALTER TABLE attempts ADD COLUMN awaiting_release boolean NOT NULL DEFAULT false;
    UPDATE attempts x SET awaiting_release=true FROM tasks t WHERE t.id=x.task_id
      AND x.generation=t.generation AND t.stage='queued' AND x.status='queued'
      AND x.offered_at IS NULL AND (x.agent_id IS NULL OR x.generation>1);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS deferred_task_wakes ON attempts(task_id,generation)
  WHERE awaiting_release;
-- Pre-migration rows may predate offered_at tracking. Require positive evidence
-- that this attempt was created under the current offer protocol.
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS tracks_offer boolean NOT NULL DEFAULT false;
ALTER TABLE attempts ALTER COLUMN tracks_offer SET DEFAULT true;
