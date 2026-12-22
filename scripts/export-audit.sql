-- Supply project_id via psql -v project_id=<uuid>. No task bodies, credentials or local paths.
SELECT jsonb_build_object(
 'utc', e.created_at AT TIME ZONE 'UTC', 'project', e.project_id, 'task', e.task_id, 'event', e.id,
 'comment', e.payload_json->'comment_id', 'seq', e.seq_no, 'stream_seq', e.stream_seq, 'type', e.event_type, 'user', e.actor_user_id,
 'agent', e.actor_agent_id, 'usage', e.payload_json->'usage', 'attempt', a.id, 'device', a.device_id,
 'generation', coalesce(a.generation,(e.payload_json->>'generation')::int), 'session', a.external_session_id,
 'tmp_dir', CASE WHEN a.agent_id IS NOT NULL THEN a.tmp_dir END, 'resume_from', a.resume_from,
 'join_key', coalesce(a.join_key,e.payload_json->>'join_key'), 'handoff_only', a.handoff_only,
 'inputs', (SELECT jsonb_agg(jsonb_build_object('task', x->'task_id','round',x->'round','type',x->'dep_type',
    'sha256', (SELECT jsonb_agg(f->'sha256') FROM jsonb_array_elements(x->'evidence') f)))
    FROM jsonb_array_elements(coalesce(e.payload_json->'inputs',a.handoff_json)) x),
 'rework_mode', coalesce(d.rework_mode,a.rework_mode), 'stop_requested', a.stop_requested_at,
 'stop_confirmed', a.stop_confirmed_at, 'proof', a.stop_proof_json-'note',
 'round', d.round, 'manifest', d.evidence_manifest_json, 'decision', d.review_decision)
FROM task_events e
LEFT JOIN attempts a ON a.task_id=e.task_id AND a.id=(e.payload_json->>'attempt_id')::uuid
LEFT JOIN deliveries d ON d.task_id=e.task_id AND d.round=(e.payload_json->>'round')::integer
WHERE e.project_id=:'project_id'::uuid AND (e.task_id IS NOT NULL OR e.event_type LIKE 'comment.%' OR e.event_type='files.changed')
ORDER BY e.stream_seq;
