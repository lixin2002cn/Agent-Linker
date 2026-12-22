-- Runs under the migration advisory lock, including on existing Stage 1 databases.
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users,
 ADD COLUMN IF NOT EXISTS tmp_dir text GENERATED ALWAYS AS ('tmp/' || id::text) STORED,
 ADD COLUMN IF NOT EXISTS handoff_json jsonb NOT NULL DEFAULT '[]',
 ADD COLUMN IF NOT EXISTS join_key text,
 ADD COLUMN IF NOT EXISTS handoff_only boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS offered_at timestamptz,
 ADD COLUMN IF NOT EXISTS rework_mode text CHECK(rework_mode IN ('rerun','clarify_only'));
UPDATE attempts a SET user_id=t.assignee_user_id FROM tasks t
 WHERE a.task_id=t.id AND a.agent_id IS NULL AND a.user_id IS NULL AND a.generation=t.generation;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS rework_mode text CHECK(rework_mode IN ('rerun','clarify_only'));
CREATE UNIQUE INDEX IF NOT EXISTS join_once ON task_events(task_id,(payload_json->>'join_key'))
 WHERE event_type='join_ready';
CREATE UNIQUE INDEX IF NOT EXISTS join_resume_once ON task_events(task_id,(payload_json->>'join_key'))
 WHERE event_type='join_resumed';
CREATE UNIQUE INDEX IF NOT EXISTS one_parent ON task_dependencies(upstream_task_id) WHERE dep_type='parent_child';
CREATE INDEX IF NOT EXISTS task_attempts ON attempts(task_id,created_at);
CREATE INDEX IF NOT EXISTS session_binding ON attempts(agent_id,external_session_id) WHERE external_session_id IS NOT NULL;
-- All edges point from result producer to consumer. A cancelled serial input
-- stays missing. A join excludes cancelled branches but needs a real result.
CREATE OR REPLACE VIEW task_overview AS
 SELECT t.*,
   coalesce(d.edges,'[]'::jsonb) dependencies,
   coalesce(d.blockers,'{}'::uuid[]) blocked_by,
   (SELECT count(*)::int FROM deliveries WHERE task_id=t.id) round_count,
   (SELECT count(*)::int FROM attempts WHERE task_id=t.id AND status='stopping') pending_stops
 FROM tasks t LEFT JOIN LATERAL (
   SELECT jsonb_agg(jsonb_build_object('id',e.id,'upstream_task_id',u.id,'downstream_task_id',t.id,'dep_type',e.dep_type) ORDER BY u.seq_no) edges,
    array_agg(u.id ORDER BY u.seq_no) FILTER(WHERE u.stage<>'done' AND
       (e.dep_type='serial' OR u.stage<>'cancelled' OR NOT EXISTS(
         SELECT 1 FROM task_dependencies j JOIN tasks b ON b.id=j.upstream_task_id
         WHERE j.downstream_task_id=t.id AND j.dep_type<>'serial' AND b.stage<>'cancelled'
       ))) blockers
   FROM task_dependencies e JOIN tasks u ON u.id=e.upstream_task_id WHERE e.downstream_task_id=t.id
 ) d ON true;
