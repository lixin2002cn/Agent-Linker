-- The approval is the durable operation ledger. A batch is consumed in one transaction.
ALTER TABLE projects
 ADD COLUMN IF NOT EXISTS feishu_signing_secret text,
 ADD COLUMN IF NOT EXISTS feishu_enabled boolean NOT NULL DEFAULT false;
-- Publish only committed events. Delivery retries never touch the task or its version.
ALTER TABLE task_events ADD COLUMN IF NOT EXISTS notice_due timestamptz,
 ADD COLUMN IF NOT EXISTS notice_attempts integer NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS notice_sent_at timestamptz;
CREATE INDEX IF NOT EXISTS feishu_due ON task_events(notice_due) WHERE notice_due IS NOT NULL;
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS report_only boolean NOT NULL DEFAULT false;
ALTER TABLE approvals
 ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 ADD COLUMN IF NOT EXISTS used_at timestamptz,
 ADD COLUMN IF NOT EXISTS batch_id uuid,
 ADD COLUMN IF NOT EXISTS binding_hash text,
 ADD COLUMN IF NOT EXISTS op_state text CHECK(op_state IN ('reserved','submitting','running','uncertain','completed','failed','cancelled')),
 ADD COLUMN IF NOT EXISTS op_result_json jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(op_result_json)='object'),
 ADD COLUMN IF NOT EXISTS executor_kind text CHECK(executor_kind IN ('git','local','slurm')),
 ADD COLUMN IF NOT EXISTS external_job_id text,
 ADD COLUMN IF NOT EXISTS pgid integer CHECK(pgid>1),
 ADD COLUMN IF NOT EXISTS stop_requested_at timestamptz,
 ADD COLUMN IF NOT EXISTS stop_confirmed_at timestamptz,
 ADD COLUMN IF NOT EXISTS stop_proof_json jsonb;
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='approvals'::regclass AND conname='approval_receipt') THEN
  ALTER TABLE approvals ADD CONSTRAINT approval_receipt CHECK(
    generation>0 AND scope_hash ~ '^[0-9a-f]{64}$' AND jsonb_typeof(scope_json)='object'
    AND (status<>'denied' OR coalesce(length(trim(decision_reason)),0)>0)
    AND (status NOT IN ('approved','denied','used') OR (decided_at IS NOT NULL AND approver_id IS NOT NULL))
    AND ((status='used' AND num_nonnulls(used_at,external_op_id,batch_id,op_state,executor_kind)=5)
      OR (status<>'used' AND num_nonnulls(used_at,external_op_id,batch_id,op_state,executor_kind)=0))
    AND (stop_confirmed_at IS NULL)=(stop_proof_json IS NULL)
    AND (op_state IS NULL OR (op_state IN ('completed','failed','cancelled'))=(stop_confirmed_at IS NOT NULL))
    AND (stop_requested_at IS NULL OR status='used')
    AND (executor_kind IS NULL OR (kind='code_write')=(executor_kind='git'))
  );
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS approval_open ON approvals(task_id,generation,kind) WHERE status IN ('pending','approved');
CREATE UNIQUE INDEX IF NOT EXISTS approval_batch_kind ON approvals(batch_id,kind) WHERE batch_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS approval_live_job ON approvals(executor_kind,external_job_id)
 WHERE external_job_id IS NOT NULL AND stop_confirmed_at IS NULL;
CREATE INDEX IF NOT EXISTS unsettled_operations ON approvals(task_id) WHERE status='used' AND stop_confirmed_at IS NULL;
CREATE OR REPLACE FUNCTION guard_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR OLD.status IN ('revoked','expired','denied') OR OLD.stop_confirmed_at IS NOT NULL
 OR (NEW.id,NEW.project_id,NEW.task_id,NEW.generation,NEW.kind,NEW.scope_json,NEW.scope_hash,NEW.requester_id,
     NEW.created_at,NEW.expires_at,NEW.binding_hash) IS DISTINCT FROM
    (OLD.id,OLD.project_id,OLD.task_id,OLD.generation,OLD.kind,OLD.scope_json,OLD.scope_hash,OLD.requester_id,
     OLD.created_at,OLD.expires_at,OLD.binding_hash)
 OR (OLD.status='pending' AND NEW.status NOT IN ('approved','denied','revoked','expired'))
 OR (OLD.status='approved' AND NEW.status NOT IN ('used','revoked','expired'))
 OR (OLD.status<>'pending' AND (NEW.approver_id,NEW.decided_at,NEW.decision_reason)
      IS DISTINCT FROM (OLD.approver_id,OLD.decided_at,OLD.decision_reason))
 OR (OLD.status='used' AND (NEW.status,NEW.used_at,NEW.external_op_id,NEW.batch_id,NEW.executor_kind)
      IS DISTINCT FROM (OLD.status,OLD.used_at,OLD.external_op_id,OLD.batch_id,OLD.executor_kind))
 OR (OLD.external_job_id IS NOT NULL AND NEW.external_job_id IS DISTINCT FROM OLD.external_job_id)
 OR (OLD.stop_requested_at IS NOT NULL AND NEW.stop_requested_at IS DISTINCT FROM OLD.stop_requested_at)
 THEN RAISE EXCEPTION 'immutable approval' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER approval_once BEFORE UPDATE OR DELETE ON approvals FOR EACH ROW EXECUTE FUNCTION guard_approval();
CREATE OR REPLACE TRIGGER approvals_no_truncate BEFORE TRUNCATE ON approvals FOR EACH STATEMENT EXECUTE FUNCTION block_mutation();

CREATE OR REPLACE VIEW task_overview AS
 SELECT t.*,
   coalesce(d.edges,'[]'::jsonb) dependencies,
   coalesce(d.blockers,'{}'::uuid[]) blocked_by,
   (SELECT count(*)::int FROM deliveries WHERE task_id=t.id) round_count,
   (SELECT count(*)::int FROM attempts WHERE task_id=t.id AND status='stopping') + o.unsettled pending_stops,
   cardinality(o.pending) pending_approvals, o.pending pending_kinds, o.running active_operations
 FROM tasks t LEFT JOIN LATERAL (
   SELECT jsonb_agg(jsonb_build_object('id',e.id,'upstream_task_id',u.id,'downstream_task_id',t.id,'dep_type',e.dep_type) ORDER BY u.seq_no) edges,
    array_agg(u.id ORDER BY u.seq_no) FILTER(WHERE u.stage<>'done' AND
       (e.dep_type='serial' OR u.stage<>'cancelled' OR NOT EXISTS(
         SELECT 1 FROM task_dependencies j JOIN tasks b ON b.id=j.upstream_task_id
         WHERE j.downstream_task_id=t.id AND j.dep_type<>'serial' AND b.stage<>'cancelled'
       ))) blockers
   FROM task_dependencies e JOIN tasks u ON u.id=e.upstream_task_id WHERE e.downstream_task_id=t.id
 ) d ON true LEFT JOIN LATERAL (
   SELECT coalesce(array_agg(kind ORDER BY kind) FILTER(WHERE status='pending' AND generation=t.generation AND expires_at>now()),'{}'::text[]) pending,
     count(*) FILTER(WHERE status='used' AND stop_confirmed_at IS NULL AND (kind='gpu' OR stop_requested_at IS NOT NULL))::int unsettled,
     count(*) FILTER(WHERE status='used' AND stop_confirmed_at IS NULL AND stop_requested_at IS NULL)::int running
   FROM approvals WHERE task_id=t.id
 ) o ON true;
