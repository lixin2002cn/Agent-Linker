// Queries run against the freshly restored database, never against a running
// application when verifying a backup. Do not export bodies, tokens or paths.
import { isDeepStrictEqual } from 'node:util'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const rows = (sql) => `coalesce((SELECT jsonb_agg(to_jsonb(r)) FROM (${sql}) r),'[]'::jsonb)`
const tables = [
  'projects',
  'tasks',
  'attempts',
  'deliveries',
  'approvals',
  'task_events',
  'audit_logs',
  'project_members',
  'project_memberships',
  'project_agents',
  'project_spaces',
  'member_workspaces',
  'project_rooms',
  'space_files',
  'file_comments',
  'delivery_origins',
  'chat_messages',
  'room_agents',
  'project_decisions',
  'private_threads',
  'answer_runs',
  'code_proposals',
  'repository_bindings',
  'repository_operations',
  'file_source_bindings',
  'service_settings',
]
// A format-2 dump can predate 034, or include 034 without the 035 material
// tables. Never infer a missing half of a material ledger.
const discussionTables = ['discussion_files', 'discussion_file_runs', 'discussion_preparations']
const optionalTables = [
  ...discussionTables,
  'discussion_selections',
  'task_material_grants',
  'memories',
  'task_collaborations',
  'run_guidance',
  'directory_references',
]
export function catalogSql(existing, legacy = false) {
  const names = new Set(existing)
  if (!legacy) for (const name of tables) if (!names.has(name)) throw Error('incomplete schema: ' + name)
  const rendered = names.has('discussion_preparations.rendered')
  const crops = names.has('discussion_preparations.crop')
  if (
    rendered !== names.has('discussion_preparations.page') ||
    crops !== names.has('discussion_file_runs.crop') ||
    crops !== names.has('discussion_selections') ||
    (crops && (!rendered || !names.has('discussion_preparations'))) ||
    ((names.has('discussion_preparations') || names.has('discussion_file_runs')) &&
      !discussionTables.every((name) => names.has(name)))
  )
    throw Error('incomplete discussion material schema')
  const detached = names.has('discussion_files.selection_only')
  if (detached && (!crops || !optionalTables.every((name) => names.has(name))))
    throw Error('incomplete selection schema')
  const optional = (table, sql) => (names.has(table) ? rows(sql) : "'[]'::jsonb")
  const scope = names.has('delivery_origins')
  const privateRooms = names.has('private_threads')
  const lifecycle = names.has('space_files.withdrawn_at')
  const actor = names.has('space_files.restored_withdrawal_actor')
    ? 'coalesce(f.withdrawn_by,f.restored_withdrawal_actor)'
    : 'f.withdrawn_by'
  const original = (alias, field) =>
    lifecycle
      ? 'coalesce(' +
        alias +
        '.withdrawn_' +
        (field === 'size' ? 'size' : 'sha256') +
        ',' +
        alias +
        '.' +
        field +
        ')'
      : alias + '.' + field
  return `SELECT jsonb_build_object(
   'counts',jsonb_build_object(${[...tables, ...optionalTables]
     .filter((t) => names.has(t))
     .map((t) => `'${t}',(SELECT count(*) FROM ${t})`)
     .join(',')}),
   'rounds',${rows(`SELECT t.project_id,t.id task,d.round,d.attempt_id,d.evidence_manifest_json manifest,
      ${scope ? 'd.external_dependencies' : 'ARRAY[]::text[]'} external, t.owner_id
      FROM deliveries d JOIN tasks t ON t.id=d.task_id ORDER BY t.id,d.round`)},
   'receipts',${rows(`SELECT id,project_id,task_id,kind,scope_hash,external_op_id,external_job_id,executor_kind,
     pgid,op_state,op_result_json->>'diff_sha256' diff,stop_proof_json proof FROM approvals WHERE status='used'`)},
   'attachments',${optional(
     'space_files',
     `SELECT f.id, f.project_id, f.space_id, f.created_by, f.size, f.content_sha256,
      ${lifecycle ? `f.withdrawn_at, ${actor} withdrawn_by, f.withdrawn_sha256, f.withdrawn_size,` : ''}
      f.size=octet_length(f.bytes) AND f.content_sha256=encode(sha256(f.bytes),'hex')
      ${lifecycle ? `AND (f.withdrawn_at IS NULL OR (${actor} IS NOT NULL AND f.size=0 AND f.withdrawn_sha256~'^[0-9a-f]{64}$' AND f.withdrawn_size>=0))` : ''} valid
      FROM space_files f ORDER BY f.id`,
   )},
   'brokenDiscussionFiles',${optional(
     'discussion_files',
     `SELECT f.id FROM discussion_files f
      LEFT JOIN project_memberships h ON h.project_id=f.project_id AND h.id=f.created_by
      LEFT JOIN chat_messages c ON c.project_id=f.project_id AND c.room_id=f.room_id AND c.id=f.chat_id
      LEFT JOIN private_threads t ON t.project_id=f.project_id AND t.id=c.room_id
      LEFT JOIN file_comments a ON a.project_id=f.project_id AND a.id=f.comment_id
      LEFT JOIN task_events e ON e.project_id=f.project_id AND e.id=f.event_id
      LEFT JOIN answer_runs r ON r.project_id=f.project_id AND r.id=f.answer_run_id
      LEFT JOIN space_files s ON s.project_id=f.project_id AND s.id=f.space_file_id
      LEFT JOIN project_spaces p ON p.project_id=f.project_id AND p.id=s.space_id
      WHERE h.id IS NULL OR f.size NOT BETWEEN 0 AND 4194304 OR f.content_sha256 !~ '^[0-9a-f]{64}$'
        ${detached ? `OR (f.selection_only AND (f.ordinal IS NULL OR f.answer_run_id IS NOT NULL
          OR f.name !~ '^selection-[0-9a-f]{8}[.]png$' OR f.size<=0 OR (f.withdrawn_at IS NULL AND
             substring(coalesce(f.bytes,s.bytes) FROM 1 FOR 8) IS DISTINCT FROM decode('89504e470d0a1a0a','hex'))))` : ''}
        OR (f.withdrawn_at IS NOT NULL AND f.bytes IS NOT NULL)
        OR (f.withdrawn_at IS NULL AND f.space_file_id IS NULL AND
          (f.bytes IS NULL OR f.size<>octet_length(f.bytes) OR f.content_sha256<>encode(sha256(f.bytes),'hex')))
        OR num_nonnulls(f.chat_id,f.comment_id,f.event_id)<>num_nonnulls(f.ordinal)
        OR (f.expires_at IS NOT NULL)<>(f.ordinal IS NULL)
        OR (f.ordinal IS NULL AND (f.answer_run_id IS NOT NULL OR (h.left_at IS NOT NULL AND f.withdrawn_at IS NULL)))
        OR (f.ordinal IS NOT NULL AND coalesce(c.author_membership_id,a.author_membership_id,e.actor_membership_id)
            IS DISTINCT FROM f.created_by)
        OR (t.id IS NOT NULL)<>(f.space_file_id IS NOT NULL)
        OR (f.space_file_id IS NOT NULL AND (s.id IS NULL OR f.bytes IS NOT NULL OR p.scope IS DISTINCT FROM 'private'
          OR p.membership_id IS DISTINCT FROM f.created_by OR t.membership_id IS DISTINCT FROM f.created_by
          OR s.created_by<>f.created_by OR (s.withdrawn_at IS NULL)<>(f.withdrawn_at IS NULL)
          OR ${original('s', 'size')}<>f.size OR ${original('s', 'content_sha256')}<>f.content_sha256))
        OR (f.chat_id IS NOT NULL AND (c.id IS NULL OR (c.deleted_at IS NOT NULL AND f.withdrawn_at IS NULL)
          OR f.ordinal+jsonb_array_length(c.attachments)>=8))
        OR (f.comment_id IS NOT NULL AND (a.id IS NULL OR (f.withdrawn_at IS NULL AND
          ((a.deleted_at IS NOT NULL AND a.undo_expires_at IS NULL) OR a.binding_id IS DISTINCT FROM f.source_binding_id
           OR f.source_sha256 IS DISTINCT FROM coalesce(a.original_content_sha256,a.content_sha256)))))
        OR (f.event_id IS NOT NULL AND (e.id IS NULL OR e.task_id IS NULL OR e.event_type<>'message'
          OR (e.payload_json->>'deleted'='true' AND f.withdrawn_at IS NULL)))
        OR coalesce(c.author_agent_id,a.author_agent_id,e.actor_agent_id) IS DISTINCT FROM r.agent_id
        OR (f.answer_run_id IS NOT NULL AND (r.id IS NULL OR r.status<>'completed' OR r.owner_membership_id<>f.created_by
          OR r.room_id IS DISTINCT FROM coalesce(c.room_id,a.root_comment_id,e.task_id)
          OR (f.withdrawn_at IS NULL AND r.message_id::text IS DISTINCT FROM
            coalesce(c.reply_to::text,a.parent_comment_id::text,e.payload_json->>'reply_to'))))`,
   )},
   'brokenDiscussionMaterials',${optional(
     'discussion_file_runs',
     `SELECT i.file_id,i.run_id FROM discussion_file_runs i
      LEFT JOIN discussion_files f ON f.id=i.file_id AND f.project_id=i.project_id
      LEFT JOIN answer_runs r ON r.id=i.run_id AND r.project_id=i.project_id
      LEFT JOIN discussion_preparations p ON p.file_id=i.file_id
        AND p.kind=i.kind ${rendered ? 'AND p.page IS NOT DISTINCT FROM i.page' : ''}
        ${crops ? 'AND p.crop IS NOT DISTINCT FROM i.crop' : ''}
      WHERE f.id IS NULL OR r.id IS NULL OR f.created_by<>r.requester_membership_id OR f.answer_run_id IS NOT NULL
        ${detached ? "OR (f.selection_only AND (i.kind<>'png' OR i.crop IS NOT NULL OR i.page IS NOT NULL))" : ''}
        OR f.ordinal IS NULL OR (r.chat_source,r.file_source,r.task_source) IS DISTINCT FROM (f.chat_id,f.comment_id,f.event_id)
        OR (r.status IN ('running','queued') AND (f.withdrawn_at IS NOT NULL OR p.file_id IS NULL))
      UNION ALL
      SELECT p.file_id,NULL::uuid FROM discussion_preparations p
      LEFT JOIN discussion_files f ON f.id=p.file_id
      WHERE f.id IS NULL OR f.withdrawn_at IS NOT NULL OR p.digest<>f.content_sha256
        ${rendered ? `OR ((p.page IS NOT NULL ${crops ? 'OR p.crop IS NOT NULL' : ''}) AND (p.kind<>'png'
          OR (p.page IS NOT NULL AND p.page NOT BETWEEN 1 AND 500)
          OR octet_length(p.rendered) NOT BETWEEN 1 AND 4194304
          OR substring(p.rendered FROM 1 FOR 8) IS DISTINCT FROM decode('89504e470d0a1a0a','hex')))
        OR (p.page IS NULL ${crops ? 'AND p.crop IS NULL' : ''} AND p.rendered IS NOT NULL)` : ''}
        OR (f.ordinal IS NOT NULL AND NOT EXISTS (
          SELECT FROM discussion_file_runs i JOIN answer_runs r ON r.id=i.run_id
          WHERE i.file_id=f.id AND r.status IN ('running','queued')))`,
   )},
   'brokenDiscussionSelections',${optional(
     'discussion_selections',
     `SELECT s.run_id FROM discussion_selections s
      LEFT JOIN answer_runs r ON r.project_id=s.project_id AND r.id=s.run_id
      LEFT JOIN file_comments c ON c.project_id=r.project_id AND c.id=r.room_id
      WHERE r.id IS NULL OR r.origin<>'file' OR r.file_source IS NULL
        OR (s.payload IS NOT NULL) IS DISTINCT FROM (r.status IN ('queued','running'))
        OR (s.payload IS NOT NULL AND (c.id IS NULL OR c.deleted_at IS NOT NULL
          OR c.binding_id IS DISTINCT FROM r.access_revision OR c.anchor_json IS DISTINCT FROM s.anchor
          OR c.content_sha256 IS DISTINCT FROM s.source_sha256
          OR encode(sha256(s.payload),'hex') IS DISTINCT FROM s.digest
          OR (s.kind='png' AND substring(s.payload FROM 1 FOR 8) IS DISTINCT FROM decode('89504e470d0a1a0a','hex'))))`,
   )},
   'brokenTaskMaterials',${optional(
     'task_material_grants',
     `SELECT g.id FROM task_material_grants g
      LEFT JOIN attempts a ON a.id=g.attempt_id
      LEFT JOIN chat_messages c ON g.origin='chat' AND c.project_id=g.project_id AND c.id=g.message_id
      LEFT JOIN file_comments f ON g.origin='comment' AND f.project_id=g.project_id AND f.id=g.message_id
      WHERE coalesce(c.id,f.id) IS NULL OR (g.attempt_id IS NOT NULL AND
        (a.task_id,a.agent_id,a.generation,a.device_id,a.auth_version) IS DISTINCT FROM
        (g.task_id,g.agent_id,g.generation,g.device_id,g.auth_version))
        OR EXISTS (SELECT FROM jsonb_array_elements(g.items) i
          WHERE coalesce(i->>'key','') !~ '^[0-9a-f]{64}$' OR coalesce(i->>'sha256','') !~ '^[0-9a-f]{64}$'
            OR coalesce(i->>'digest','') !~ '^[0-9a-f]{64}$' OR jsonb_typeof(i->'image') IS DISTINCT FROM 'boolean')`,
   )},
   'brokenMemories',${optional(
     'memories',
     `SELECT m.id FROM memories m WHERE
      (m.chat_id IS NOT NULL AND NOT EXISTS (SELECT FROM chat_messages c
        WHERE c.id=m.chat_id AND c.project_id=m.project_id AND c.version=m.source_version AND c.deleted_at IS NULL
          AND ((m.scope='room' AND EXISTS (SELECT FROM project_rooms r
            WHERE r.project_id=c.project_id AND r.id=c.room_id))
          OR (m.scope='private' AND EXISTS (SELECT FROM private_threads t
            WHERE t.project_id=c.project_id AND t.id=c.room_id AND t.membership_id=m.creator)))))
      OR (m.event_id IS NOT NULL AND NOT EXISTS (SELECT FROM task_events e
        WHERE e.id=m.event_id AND e.project_id=m.project_id AND e.task_id=m.task_id
        AND e.event_type IN ('message','delivered') AND NOT (e.payload_json ? 'deleted')
        AND coalesce(e.payload_json->>'revision','1')=m.source_version::text))`,
   )},
   'brokenCollaborations',${optional(
     'task_collaborations',
     `SELECT c.root_task_id id FROM task_collaborations c
      WHERE EXISTS (SELECT FROM jsonb_array_elements(c.roster) r
        WHERE NOT EXISTS (SELECT FROM project_agents p JOIN agents a ON a.id=p.agent_id
          JOIN project_memberships h ON h.user_id=a.owner_id AND h.project_id=p.project_id
          WHERE p.project_id=c.project_id AND p.agent_id::text=r->>'id' AND h.id::text=r->>'membership_id'))
        OR (c.plan_attempt_id IS NOT NULL AND NOT EXISTS (SELECT FROM attempts x
          WHERE x.id=c.plan_attempt_id AND x.task_id=c.root_task_id AND x.status='completed'
            AND x.collaboration->>'phase'='plan'))`,
   )},
   'brokenGuidance',${optional(
     'run_guidance',
     `SELECT g.id FROM run_guidance g
      LEFT JOIN attempts a ON a.id=g.attempt_id LEFT JOIN tasks t ON t.id=a.task_id
      LEFT JOIN answer_runs r ON r.id=g.answer_id
      JOIN project_memberships h ON h.id=g.sender
      WHERE h.project_id IS DISTINCT FROM coalesce(t.project_id,r.project_id)
        OR (g.state='pending' AND (coalesce(a.status,r.status)<>'running'
          OR g.turn_key IS DISTINCT FROM coalesce(a.turn_key,r.turn_key)))`,
   )},
   'brokenDirectoryReferences',${optional(
     'directory_references',
     `SELECT d.id FROM directory_references d
      LEFT JOIN chat_messages c ON c.id=d.chat_id
      LEFT JOIN file_comments f ON f.id=d.comment_id
      LEFT JOIN task_events e ON e.id=d.event_id
      WHERE c.deleted_at IS NOT NULL OR (f.deleted_at IS NOT NULL AND f.undo_expires_at IS NULL)
        OR e.event_type<>'message' OR e.payload_json->>'deleted'='true'
        OR (d.source_type='server_dir' AND NOT EXISTS (SELECT FROM file_source_bindings b
          WHERE b.id=d.binding_id AND b.project_id=d.project_id AND b.source_type=d.source_type
            AND b.source_ref=d.source_ref))
        OR (d.source_type='agent_dir' AND (split_part(d.source_ref,':',3)<>d.binding_id::text
          OR NOT EXISTS (SELECT FROM project_agents p WHERE p.project_id=d.project_id
            AND p.agent_id::text=split_part(d.source_ref,':',1))))`,
   )},
   'brokenReferences',${optional(
     'chat_messages',
     `SELECT m.id, f.ordinality FROM chat_messages m
     CROSS JOIN LATERAL jsonb_array_elements(m.attachments) WITH ORDINALITY f
     WHERE m.deleted_at IS NOT NULL OR NOT coalesce(f.value->>'source_type' IN ('space','delivery','server_dir','github','agent_dir'),false)
       OR coalesce(f.value->>'content_sha256','') !~ '^[0-9a-f]{64}$'
       OR (f.value->>'source_type'='space' AND NOT EXISTS (SELECT FROM space_files b JOIN project_spaces s ON s.project_id=b.project_id AND s.id=b.space_id
         WHERE s.scope IN ('project','member') AND b.project_id=m.project_id
          AND s.id::text=lower(f.value->>'source_ref') AND s.id::text=lower(f.value->>'binding_id')
          AND b.file_path=f.value->>'file_path' AND ${original('b', 'content_sha256')}=f.value->>'content_sha256'
          AND (NOT(f.value ? 'file_id') OR b.id::text=lower(f.value->>'file_id'))
          AND (NOT(f.value ? 'size') OR ${original('b', 'size')}::text=f.value->>'size')))
       OR (f.value->>'source_type'='delivery' AND NOT EXISTS (
         SELECT FROM deliveries d JOIN tasks t ON t.id=d.task_id JOIN projects p ON p.id=t.project_id
         CROSS JOIN LATERAL jsonb_array_elements(d.evidence_manifest_json) WITH ORDINALITY x
         WHERE p.id=m.project_id AND f.value->>'source_ref'='deliveries'
           AND f.value->>'file_path'=concat(p.prefix,'-',t.seq_no,'/r',d.round,'/',x.ordinality,'-',x.value->>'name')
           AND x.value->>'sha256'=f.value->>'content_sha256'))`,
   )},
   'brokenMessages',${optional(
     'chat_messages',
     `SELECT m.id FROM chat_messages m
     WHERE NOT EXISTS(SELECT FROM project_rooms r WHERE r.id=m.room_id AND r.project_id=m.project_id AND r.last_seq>=m.seq)
     ${privateRooms ? `AND NOT EXISTS(SELECT FROM private_threads h WHERE h.project_id=m.project_id AND h.id=m.room_id AND h.last_seq>=m.seq)` : ''}`,
   )},
   'brokenDecisions',${optional(
     'project_decisions',
     `SELECT d.id FROM project_decisions d
     JOIN chat_messages m ON m.id=d.message_id WHERE d.state<>'withdrawn' AND
     (d.message_version<>m.version OR m.deleted_at IS NOT NULL)`,
   )},
   'brokenMemberships',${optional(
     'member_workspaces',
     `SELECT m.membership_id id FROM project_members m
      JOIN projects p ON p.id=m.project_id
      LEFT JOIN project_memberships h ON h.id=m.membership_id
      LEFT JOIN member_workspaces w ON w.membership_id=h.id
      LEFT JOIN project_rooms r ON r.project_id=m.project_id
      WHERE h.left_at IS NOT NULL OR (m.user_id,m.project_id,m.role) IS DISTINCT FROM (h.user_id,h.project_id,h.role)
       OR (p.archived_at IS NULL AND (w.membership_id IS NULL OR (p.project_type='collaborative'
       AND (r.id IS NULL OR w.room_start IS NULL OR w.room_read>r.last_seq))))`,
   )},
   'brokenOrigins',${optional(
     'delivery_origins',
     `SELECT o.task_id id,o.round,o.ordinal FROM delivery_origins o
     JOIN deliveries d USING(task_id,round)
     LEFT JOIN space_files f ON f.project_id=o.project_id AND f.id=o.source_file_id
     WHERE (d.evidence_manifest_json->(o.ordinal-1)) IS NULL OR (f.id IS NOT NULL AND
       (f.created_by<>o.uploaded_by OR ${original('f', 'content_sha256')} IS DISTINCT FROM d.evidence_manifest_json->(o.ordinal-1)->>'sha256'))`,
   )},
   'brokenProposals',${optional(
     'code_proposals',
     `SELECT a.id FROM approvals a FULL JOIN code_proposals x ON x.approval_id=a.id
     WHERE a.proposal_sha256 IS DISTINCT FROM x.proposal_sha256 OR (x.approval_id IS NOT NULL
       AND a.op_result_json ? 'diff_sha256' AND a.op_result_json->>'diff_sha256'<>x.diff_sha256)`,
   )},
   'external',${rows(`SELECT p.id project_id,p.owner_id custodian,'server_dir' kind,s.value source
       FROM projects p, jsonb_array_elements_text(p.server_dirs_json) s
     UNION ALL SELECT id,owner_id,'github',coalesce(git_source,repo_full_name) FROM projects
       WHERE coalesce(git_source,repo_full_name) IS NOT NULL
     UNION ALL SELECT pa.project_id,a.owner_id,'agent_dir',f->>'alias'
       FROM project_agents pa JOIN agents a ON a.id=pa.agent_id, jsonb_array_elements(pa.shared_dirs_json) f WHERE pa.enabled
     UNION ALL SELECT pa.project_id,a.owner_id,'work_dir',pa.work_dir_alias
       FROM project_agents pa JOIN agents a ON a.id=pa.agent_id WHERE pa.enabled AND pa.work_dir_alias IS NOT NULL
     UNION SELECT a.project_id,p.owner_id,'operation',a.executor_kind FROM approvals a JOIN projects p ON p.id=a.project_id
       WHERE a.status='used'`)}
  );`
}

const restoreInstructions = {
  server_dir: '由项目负责人核对独立目录备份，按项目与别名恢复 FILE_SOURCES_JSON 后重新绑定',
  github: '核对仓库及提交，按项目恢复 FILE_SOURCES_JSON 或 GITHUB_PROJECT_ACCESS_JSON 并重新授权',
  agent_dir: '由设备所有者恢复本地原件，重新配对并按项目授权此别名',
  work_dir: '由设备所有者复核本地备份并重新授权工作目录',
  operation: '独立核对 OPERATION_POLICIES_JSON、代码仓库或作业平台的原始回执后再启用',
  delivery: '由任务负责人核对外部原件及访问范围',
}
const sha = /^[a-f0-9]{64}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

export async function reconcile(root, catalog, files, dependencies = []) {
  const issues = [],
    review = [],
    evidence = new Set(),
    jobs = new Set()
  const requireFile = (path, expected, owner) => {
    const actual = files.get(path)
    if (!actual) issues.push({ kind: 'missing', path, ...owner })
    else if (
      expected &&
      (actual.sha256 !== expected.sha256 ||
        (expected.size !== undefined && actual.size !== expected.size))
    )
      issues.push({ kind: 'mismatch', path, ...owner, expected, actual })
    return !!actual
  }
  const requireEvidence = (item, owner) => {
    if (!sha.test(item.sha256)) {
      issues.push({ kind: 'invalid_digest', ...owner })
      return false
    }
    const path = 'evidence/' + item.sha256
    evidence.add(path)
    return requireFile(path, { sha256: item.sha256, size: item.size }, owner)
  }
  for (const [key, entries] of Object.entries(catalog))
    if (key.startsWith('broken')) for (const item of entries) issues.push({ kind: key, ...item })
  for (const item of catalog.attachments)
    if (!item.valid) issues.push({ kind: 'invalid_attachment', id: item.id })
  const receipts = new Map(catalog.receipts.map((r) => [r.id, r]))
  const json = async (path) => JSON.parse(await readFile(join(root, path), 'utf8'))
  const previous = new Map()
  const originals = []
  const sources = [...catalog.external]
  for (const d of catalog.rounds) {
    const owner = { project_id: d.project_id, task: d.task, round: d.round }
    if (d.round !== (previous.get(d.task) ?? 0) + 1) issues.push({ kind: 'round_gap', ...owner })
    previous.set(d.task, d.round)
    for (const source of d.external)
      sources.push({ ...owner, kind: 'delivery', custodian: d.owner_id, source })
    for (const [i, file] of d.manifest.entries()) {
      const at = { ...owner, ordinal: i + 1 }
      originals.push({ ...at, size: file.size, sha256: file.sha256 })
      if (!Number.isSafeInteger(file.size) || file.size <= 0 || !file.name)
        issues.push({ kind: 'invalid_entry', ...at })
      if (!requireEvidence(file, at)) continue
      if (file.source_ref?.startsWith('operations/')) {
        try {
          const items = await json('evidence/' + file.sha256)
          if (!Array.isArray(items) || !items.length) throw Error()
          for (const item of items) {
            const r = receipts.get(item.id)
            if (
              !r ||
              r.task_id !== d.task ||
              r.scope_hash !== item.scope_hash ||
              r.external_op_id !== item.external_op_id ||
              r.external_job_id !== item.external_job_id ||
              r.executor_kind !== item.executor_kind ||
              r.kind !== item.kind ||
              !isDeepStrictEqual(r.proof, item.stop_proof_json)
            )
              throw Error()
          }
        } catch {
          issues.push({ kind: 'invalid_operation_manifest', ...at })
        }
      }
      if (file.source_ref?.startsWith('operation/')) {
        const r = receipts.get(file.source_ref.slice('operation/'.length))
        if (!r || r.task_id !== d.task || file.sha256 !== r.diff)
          issues.push({ kind: 'invalid_patch_reference', ...at })
      }
    }
  }
  for (const r of receipts.values()) {
    const owner = { approval: r.id, project_id: r.project_id, task: r.task_id }
    if (r.diff) requireEvidence({ sha256: r.diff }, owner)
    if (!r.proof) review.push({ kind: 'in_flight_operation', ...owner })
    if (r.executor_kind !== 'local' || r.proof?.never_submitted) continue
    if (!uuid.test(r.external_op_id)) {
      issues.push({ kind: 'invalid_operation_id', ...owner })
      continue
    }
    const dir = 'jobs/' + r.external_op_id + '/'
    const checkJob = async (name, required) => {
      const key = dir + name
      if (!required && !files.has(key)) return
      jobs.add(key)
      if (!requireFile(key, null, owner)) return
      try {
        const record = await json(key)
        if (record.id !== r.external_op_id || (r.pgid && record.pgid !== r.pgid)) throw Error()
        if (name === 'identity.json' && !(Number.isInteger(record.pgid) && record.pgid > 1))
          throw Error()
        if (
          name === 'exit.json' &&
          (record.remaining !== 0 ||
            !['COMPLETED', 'FAILED', 'CANCELLED'].includes(record.state) ||
            (r.proof && !isDeepStrictEqual(record, r.proof)))
        )
          throw Error()
      } catch {
        issues.push({ kind: 'invalid_local_receipt', path: key, ...owner })
      }
    }
    await checkJob('identity.json', !!(r.pgid || r.proof?.pgid))
    await checkJob('exit.json', !!r.proof)
    if (files.has(dir + 'stop')) jobs.add(dir + 'stop')
  }
  const external = sources.map((s) => {
    const extra = dependencies.find(
      (x) => x.project_id === s.project_id && x.kind === s.kind && x.source === s.source,
    )
    if (
      extra &&
      (!extra.custodian || !extra.restore || !Number.isFinite(Date.parse(extra.last_verified_at)))
    )
      throw Error('Invalid external source record')
    return {
      ...s,
      custodian: extra?.custodian ?? s.custodian,
      restore: extra?.restore ?? restoreInstructions[s.kind],
      last_verified_at: extra?.last_verified_at ?? null,
    }
  })
  const unreferenced = [...files.keys()].filter(
    (path) => path.startsWith('evidence/') && !evidence.has(path),
  )
  return {
    issues,
    review,
    counts: catalog.counts,
    originals,
    attachments: catalog.attachments,
    external,
    unreferenced,
    required: [...evidence, ...jobs],
  }
}
