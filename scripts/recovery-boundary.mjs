// Capture only identities, roles and invalidations. No later message text or
// permissions may be imported into the restored copy.
const identity = `encode(sha256(convert_to(jsonb_build_array(f.project_id,f.created_by,f.content_sha256,
  f.size,f.ordinal,f.room_id,f.chat_id,f.comment_id,f.event_id,f.space_file_id,f.answer_run_id,
  f.source_binding_id,f.source_sha256)::text,'UTF8')),'hex')`

// An attempt queued in the dump may have started before cutover. Require
// positive evidence from both snapshots before recording non-delivery.
const unoffered = `x.agent_id IS NOT NULL AND x.status='queued' AND x.tracks_offer
  AND x.offered_at IS NULL AND x.lease_expires_at IS NULL AND x.external_session_id IS NULL
  AND x.external_job_id IS NULL AND x.stop_requested_at IS NULL AND x.stop_confirmed_at IS NULL
  AND NOT EXISTS (SELECT FROM approvals op WHERE op.task_id=x.task_id
    AND op.status='used' AND op.stop_confirmed_at IS NULL)`

export function captureSql(existing) {
  const names = new Set(existing)
  const actor = names.has('space_files.restored_withdrawal_actor')
    ? 'coalesce(withdrawn_by,restored_withdrawal_actor)' : 'withdrawn_by'
  const withdrawals = names.has('space_files.withdrawn_at')
    ? `coalesce((SELECT jsonb_object_agg(id,jsonb_build_object('at',withdrawn_at,'by',${actor},'sha',withdrawn_sha256))
        FROM space_files WHERE withdrawn_at IS NOT NULL),'{}'::jsonb)`
    : "'{}'::jsonb"
  return `SELECT jsonb_build_object(
 'captured_at',statement_timestamp(),
 'projects',coalesce((SELECT jsonb_object_agg(id,jsonb_build_object('archived',archived_at IS NOT NULL,
   'downloads',allow_file_download)) FROM projects),'{}'::jsonb),
 'members',coalesce((SELECT jsonb_object_agg(membership_id,role) FROM project_members),'{}'::jsonb),
 'withdrawals',${withdrawals},
 ${names.has('memories') ? `'memories',coalesce((SELECT jsonb_object_agg(id,version) FROM memories),'{}'::jsonb),` : ''}
 'room_floors',coalesce((SELECT jsonb_object_agg(membership_id,room_start::text)
   FROM member_workspaces WHERE room_start IS NOT NULL),'{}'::jsonb),
 ${names.has('discussion_files') ? `'discussion',coalesce((SELECT jsonb_object_agg(f.id,jsonb_build_object(
   'object',${identity},'at',f.withdrawn_at,'by',f.withdrawn_by
   ${names.has('discussion_files.selection_only') ? ",'selection_only',f.selection_only" : ''}))
   FROM discussion_files f WHERE f.ordinal IS NOT NULL),'{}'::jsonb),` : ''}
 'unoffered_attempts',ARRAY(SELECT x.id FROM attempts x WHERE ${unoffered}),
 'unoffered_answers',ARRAY(SELECT id FROM answer_runs WHERE offered_at IS NULL AND status IN ('queued','stopped')),
 'deleted_agents',ARRAY(SELECT id FROM agents WHERE deleted_at IS NOT NULL),
 'chat',coalesce((SELECT jsonb_object_agg(id,version) FROM chat_messages WHERE version>1 OR deleted_at IS NOT NULL),'{}'::jsonb),
 'comments',coalesce((SELECT jsonb_object_agg(id,encode(sha256(convert_to(jsonb_build_array(body,anchor_json,deleted_at)::text,'UTF8')),'hex'))
   FROM file_comments WHERE version>1 OR deleted_at IS NOT NULL),'{}'::jsonb),
 'messages',coalesce((SELECT jsonb_object_agg(id,payload_json->'revision') FROM task_events
   WHERE event_type='message' AND payload_json ? 'revision'),'{}'::jsonb),
 'withdrawn',ARRAY(SELECT id FROM project_decisions WHERE state='withdrawn'),
 'deleted_tasks',ARRAY(SELECT target_id FROM audit_logs WHERE action='draft_deleted')
 );`
}
const currentSchema = ['space_files.withdrawn_at','space_files.restored_withdrawal_actor',
  'discussion_files','discussion_files.selection_only','discussion_preparations','discussion_file_runs',
  'task_material_grants','memories','run_guidance']
export const boundarySql = captureSql(currentSchema)

function applyDiscussion(names) {
  if (!names.has('discussion_files')) return ''
  return `
  -- An old changes file cannot vouch for newer attachment records. Check the
  -- complete bound identity even if the parent has not been edited.
  DO $$ BEGIN
    IF EXISTS (SELECT FROM discussion_files f CROSS JOIN cut
      WHERE f.withdrawn_at IS NULL AND f.ordinal IS NOT NULL
        AND (b->'discussion'->f.id::text->>'object' IS DISTINCT FROM ${identity}
            OR coalesce((b->'discussion'->f.id::text->>'selection_only')::boolean,false)
               IS DISTINCT FROM ${names.has('discussion_files.selection_only') ? 'f.selection_only' : 'false'}
            OR NOT (b->'discussion'->f.id::text ? 'at')))
    THEN RAISE EXCEPTION 'Missing discussion file boundary'; END IF;
  END $$;
  UPDATE discussion_files SET withdrawn_at=clock_timestamp()
    WHERE withdrawn_at IS NULL AND ordinal IS NULL;
  ${names.has('discussion_preparations') ? 'DELETE FROM discussion_preparations;' : ''}
  UPDATE discussion_files f SET
    withdrawn_at=(b->'discussion'->f.id::text->>'at')::timestamptz,
    withdrawn_by=(b->'discussion'->f.id::text->>'by')::uuid
    FROM cut WHERE f.withdrawn_at IS NULL AND b->'discussion'->f.id::text->>'at' IS NOT NULL;
  `
}

function applyWithdrawals(names) {
  if (!names.has('space_files.withdrawn_at')) return `
    DO $$ BEGIN
      IF EXISTS (SELECT FROM space_files f CROSS JOIN cut WHERE b->'withdrawals' ? f.id::text)
      THEN RAISE EXCEPTION 'Backup predates required file withdrawals'; END IF;
    END $$;`
  return `
  WITH withdrawn AS (
    SELECT k::uuid file_id, (v->>'at')::timestamptz at_time,
      (v->>'by')::uuid actor, h.id known_id
    FROM cut CROSS JOIN LATERAL jsonb_each(b->'withdrawals') AS w(k,v)
      LEFT JOIN project_memberships h ON h.id=(v->>'by')::uuid
  )
  UPDATE space_files f SET withdrawn_at=w.at_time, withdrawn_by=w.known_id
    ${names.has('space_files.restored_withdrawal_actor')
      ? ',restored_withdrawal_actor=CASE WHEN w.known_id IS NULL THEN w.actor END' : ''}
    FROM withdrawn w WHERE f.id=w.file_id AND f.withdrawn_at IS NULL;`
}

export function restrictSql(boundary, existing = currentSchema) {
  const names = new Set(existing)
  // Hex encoding keeps all data out of psql's meta-command and SQL syntax.
  const data = Buffer.from(JSON.stringify(boundary)).toString('hex')
  return `BEGIN;
  CREATE TEMP TABLE cut ON COMMIT DROP AS
    SELECT convert_from(decode('${data}','hex'),'UTF8')::jsonb AS b;

  UPDATE service_settings SET pause_code=true,pause_notifications=true,recovery=true,version=version+1;
  -- Take project locks before runs and devices, as the dispatcher does.
  UPDATE projects SET repo_full_name=NULL,git_source=NULL,server_dirs_json='[]',allow_html_scripts=false,
    allow_file_download=allow_file_download AND coalesce((b->'projects'->id::text->>'downloads')::boolean,false),
    feishu_enabled=false,feishu_webhook_url=NULL,feishu_signing_secret=NULL,
    archived_at=CASE WHEN (b->'projects'->id::text->>'archived')::boolean
      THEN coalesce(archived_at,clock_timestamp()) ELSE archived_at END FROM cut;
  UPDATE users SET session_revoked_at=clock_timestamp();
  UPDATE invitations SET status='revoked' WHERE status='pending';
  -- Resolve offers first. Revoking the device or project grant fires triggers
  -- that only know the dump's older offer state.
  UPDATE answer_runs SET question='',context='',lease_expires_at=NULL,
    ${names.has('run_guidance') ? 'correction=NULL,turn_key=NULL,' : ''}
    status=CASE WHEN status='queued' AND offered_at IS NULL AND b->'unoffered_answers' ? id::text THEN 'stopped'
      WHEN status IN ('queued','running') THEN 'stopping' ELSE status END,
    stop_requested_at=CASE WHEN status IN ('queued','running','stopping')
      THEN coalesce(stop_requested_at,clock_timestamp()) ELSE stop_requested_at END
    FROM cut WHERE question<>'' OR context<>'' OR lease_expires_at IS NOT NULL OR status IN ('queued','running')
      ${names.has('run_guidance') ? 'OR correction IS NOT NULL OR turn_key IS NOT NULL' : ''};
  UPDATE agents SET status='offline',accepting_tasks=false,pairing_code_hash=NULL,pairing_expires_at=NULL,
    device_token_hash=NULL,device_id=NULL,mcp_token_hash=NULL,
    deleted_at=CASE WHEN b->'deleted_agents' ? id::text THEN coalesce(deleted_at,clock_timestamp()) ELSE deleted_at END FROM cut;
  UPDATE project_agents SET enabled=false,auth_version=auth_version+1,work_dir_alias=NULL,shared_dirs_json='[]';
  DELETE FROM room_agents;
  ${names.has('task_material_grants') ? 'UPDATE task_material_grants SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;' : ''}
  UPDATE attempts x SET status='stopped',stop_requested_at=clock_timestamp(),
    stop_confirmed_at=clock_timestamp(),stop_proof_json='{"source":"server","signal":"never_offered"}',
    awaiting_release=false FROM cut WHERE b->'unoffered_attempts' ? x.id::text AND ${unoffered};
  UPDATE attempts SET status='stopping',lease_expires_at=NULL,awaiting_release=false,
    stop_requested_at=coalesce(stop_requested_at,clock_timestamp())
    WHERE agent_id IS NOT NULL AND status IN ('queued','running','waiting','stopping');
  UPDATE attempts SET awaiting_release=false,lease_expires_at=NULL
    WHERE agent_id IS NOT NULL AND (awaiting_release OR lease_expires_at IS NOT NULL);
  UPDATE tasks SET stage='todo',version=version+1,updated_at=clock_timestamp()
    WHERE assignee_agent_id IS NOT NULL AND stage IN ('queued','in_progress','waiting_answer')
      AND NOT requires_gpu AND NOT requires_code_write;
  ${names.has('run_guidance') ? `UPDATE attempts SET turn_key=NULL WHERE turn_key IS NOT NULL;
  UPDATE run_guidance SET state=CASE WHEN offered_at IS NULL THEN 'failed' ELSE 'unconfirmed' END
    WHERE state='pending';` : ''}
  UPDATE approvals SET status='revoked' WHERE status IN ('pending','approved');
  UPDATE repository_bindings SET retired_at=clock_timestamp() WHERE retired_at IS NULL;
  UPDATE file_source_bindings SET retired_at=clock_timestamp() WHERE retired_at IS NULL;
  UPDATE task_events SET notice_due=NULL,response_json=NULL WHERE notice_due IS NOT NULL OR response_json IS NOT NULL;

  ${applyWithdrawals(names)}
  ${applyDiscussion(names)}
  ${names.has('memories') ? `DELETE FROM memories m USING cut
    WHERE b->'memories'->>m.id::text IS DISTINCT FROM m.version::text;` : ''}
  DELETE FROM project_members USING cut WHERE NOT (b->'members' ? membership_id::text);
  UPDATE member_workspaces w SET
    room_start=least(r.last_seq,(b->'room_floors'->>w.membership_id::text)::bigint),
    room_read=greatest(w.room_read,least(r.last_seq,(b->'room_floors'->>w.membership_id::text)::bigint))
    FROM cut,project_rooms r WHERE w.project_id=r.project_id
      AND (b->'room_floors'->>w.membership_id::text)::bigint>w.room_start;
  UPDATE project_members SET role=(b->'members'->>membership_id::text)
    FROM cut WHERE role='owner' AND b->'members'->>membership_id::text IN ('admin','member')
      OR role='admin' AND b->'members'->>membership_id::text='member';
  UPDATE chat_messages SET body=NULL,deleted_at=clock_timestamp(),version=version+1,mentions='[]',attachments='[]'
    FROM cut WHERE deleted_at IS NULL AND (b->'chat'->>id::text)::integer>version;
  UPDATE project_decisions SET body=NULL,state='withdrawn',changed_at=clock_timestamp()
    FROM cut WHERE b->'withdrawn' ? id::text AND state<>'withdrawn';
  UPDATE file_comments SET body=NULL,deleted_at=coalesce(deleted_at,clock_timestamp()),
    deleted_body_snapshot=NULL,undo_expires_at=NULL,anchor_json=NULL,original_anchor_json=NULL,
    mentions_json='[]',version=version+1 FROM cut WHERE deleted_at IS NOT NULL OR
      (b->'comments'->>id::text)<>encode(sha256(convert_to(jsonb_build_array(body,anchor_json,deleted_at)::text,'UTF8')),'hex');
  UPDATE task_events SET payload_json=jsonb_build_object('deleted',true,'revision',b->'messages'->id::text)
    FROM cut WHERE event_type='message' AND (b->'messages'->>id::text)::integer>coalesce((payload_json->>'revision')::integer,1);
  UPDATE task_events SET project_id=NULL,task_id=NULL,seq_no=NULL,event_type='command',payload_json='{}'
    FROM cut WHERE b->'deleted_tasks' ? task_id::text;
  DELETE FROM task_dependencies USING cut WHERE b->'deleted_tasks' ? upstream_task_id::text
    OR b->'deleted_tasks' ? downstream_task_id::text;
  UPDATE tasks SET parent_task_id=NULL FROM cut WHERE b->'deleted_tasks' ? parent_task_id::text;
  DELETE FROM tasks USING cut WHERE b->'deleted_tasks' ? id::text;

  SELECT jsonb_build_object('recovery',
    (SELECT recovery AND pause_code AND pause_notifications FROM service_settings WHERE singleton)
    AND NOT EXISTS (SELECT FROM attempts WHERE agent_id IS NOT NULL AND
      (status IN ('queued','running','waiting') OR awaiting_release OR lease_expires_at IS NOT NULL))
    AND NOT EXISTS (SELECT FROM answer_runs WHERE status IN ('queued','running') OR lease_expires_at IS NOT NULL)
    ${names.has('run_guidance') ? "AND NOT EXISTS (SELECT FROM run_guidance WHERE state='pending')" : ''}
    ${names.has('task_material_grants') ? 'AND NOT EXISTS (SELECT FROM task_material_grants WHERE revoked_at IS NULL)' : ''},
    'revocations_applied_at',clock_timestamp(),'members',(SELECT count(*) FROM project_members),
    'ownership_review',ARRAY(SELECT project_id FROM workspace_gaps WHERE reason='missing_owner' ORDER BY project_id),
    'pending_stops',(SELECT count(*) FROM attempts WHERE status IN ('running','waiting','stopping'))
      +(SELECT count(*) FROM answer_runs WHERE status IN ('running','stopping'))
      +(SELECT count(*) FROM approvals WHERE status='used' AND stop_confirmed_at IS NULL));
  COMMIT;`
}
