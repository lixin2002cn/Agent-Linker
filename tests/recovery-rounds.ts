import assert from 'node:assert/strict'
import { nativeRecovery } from './recovery-fixture.ts'
import { join } from 'node:path'
import { readFile, readdir, writeFile, mkdir, unlink } from 'node:fs/promises'
import { Pool } from 'pg'
import { fixture } from './harness.ts'
import { hash, migrate } from '../apps/server/src/db.ts'

const f = await fixture(false, true)
try {
  const a = await f.login('local', 1030),
    b = await f.login('peer', 1031)
  const { id } = await a.post('/projects', { name: '隔离恢复', prefix: 'SAFE' })
  const p = '/projects/' + id
  const invite = await a.post(p + '/invitations', { target_github_login: 'peer' })
  await b.post('/invitations/' + invite.token + '/accept')
  const t = await a.post(p + '/tasks', { title: '交付', goal: '核对', dispatch: true })
  const path = p + '/tasks/' + t.id
  const source = (await a.get(p + '/files')).sources.find(
    (s: { scope: string }) => s.scope === 'project',
  )
  const upload = await a.post(p + '/space-files', {
    mode: 'upload',
    space_id: source.source_ref,
    audience: 'project',
    file_path: 'report.md',
    content_base64: Buffer.from('first').toString('base64'),
  })
  const attachment = {
    source_type: 'space',
    source_ref: source.source_ref,
    binding_id: source.source_ref,
    file_path: upload.file_path,
    content_sha256: upload.content_sha256,
  }
  const msg = await a.post(p + '/room/messages', { body: '原件', attachments: [attachment] })
  await a.post(p + '/decisions', { message_id: msg.id, version: msg.version, body: '结论' })
  const first = await a.post(
    path + '/deliveries',
    {
      generation: t.generation,
      summary: '第一轮',
      attachments: [{ message_id: msg.id, ...attachment }],
      external_dependencies: ['data-set'],
    },
    t.version,
  )
  const redo = await a.post(
    path + '/deliveries/1/review',
    { decision: 'rejected', rework_mode: 'rerun', comment: '再验' },
    first.version,
  )
  await a.post(
    path + '/deliveries',
    {
      generation: redo.generation,
      summary: '第二轮',
      files: [{ name: 'report.md', content_base64: Buffer.from('second').toString('base64') }],
    },
    redo.version,
  )
  const operation = crypto.randomUUID()
  const jobDir = join(f.ops.jobsDir, operation)
  await mkdir(jobDir, { recursive: true })
  const proof = {
    id: operation,
    pgid: 2076,
    state: 'COMPLETED',
    remaining: 0,
    checked_at: new Date().toISOString(),
    code: 0,
    signal: null,
  }
  await writeFile(join(jobDir, 'identity.json'), JSON.stringify({ id: operation, pgid: proof.pgid }))
  await writeFile(join(jobDir, 'exit.json'), JSON.stringify(proof))
  await f.pool.query(
    `INSERT INTO approvals(project_id,task_id,generation,kind,scope_json,scope_hash,status,requester_id,approver_id,
     decided_at,expires_at,used_at,batch_id,external_op_id,external_job_id,executor_kind,pgid,op_state,stop_confirmed_at,stop_proof_json)
    VALUES($1,$2,1,'gpu','{}',$3,'used',$4,$4,now(),now(),now(),gen_random_uuid(),$5,$5::text,'local',2076,'completed',now(),$6)`,
    [id, t.id, hash('scope'), a.me.id, operation, proof],
  )
  const deps = join(f.root, 'sources.json')
  await writeFile(
    deps,
    JSON.stringify([
      {
        kind: 'delivery',
        project_id: id,
        source: 'data-set',
        custodian: 'operator',
        restore: 'mount validated archive',
        last_verified_at: new Date().toISOString(),
      },
    ]),
  )
  const { db, root, backup, verify } = nativeRecovery(f, deps)
  const draft = await a.post(p + '/tasks', { title: '草稿', goal: '备份后删除' })
  const dependent = await a.post(p + '/tasks', { title: '下游', goal: '保留', depends_on: [draft.id] })
  const folder = await backup()
  const check = await verify(true, '--backup', folder)
  assert.equal(check.state, 'restore_verified')
  assert.equal(check.generated.state, 'generated')
  assert.equal(check.generated.retention_days, 45)
  assert.equal(check.counts.chat_messages, 1)
  assert.equal(check.counts.project_decisions, 1)
  assert.equal(check.counts.space_files, 1)
  assert.equal(check.counts.delivery_origins, 1)
  assert.equal(check.originals.length, 2)
  assert(check.external.some((x: { custodian: string }) => x.custodian === 'operator'))
  await a.request(
    'DELETE',
    p + '/tasks/' + dependent.id + '/dependencies',
    { upstream_task_id: draft.id, dep_type: 'serial' },
    dependent.version,
  )
  await a.request('DELETE', p + '/tasks/' + draft.id, {}, draft.version)
  await a.request('DELETE', p + '/room/messages/' + msg.id, undefined, msg.version)
  // A later admin can revoke the file without becoming a member of the restored project.
  const admin = await f.login('lateradmin', 1032)
  const next = await a.post(p + '/invitations', { target_github_login: 'lateradmin' })
  await admin.post('/invitations/' + next.token + '/accept')
  const adminPath = p + '/members/' + admin.me.id
  await a.post(adminPath + '/change', {
    action: 'admin',
    impact: (await a.get(adminPath + '/impact')).impact,
  })
  const adminId = (
    await f.pool.query('SELECT membership_id FROM project_members WHERE project_id=$1 AND user_id=$2', [
      id,
      admin.me.id,
    ])
  ).rows[0].membership_id
  await admin.request('DELETE', p + '/space-files/' + upload.id, {
    membership_id: adminId,
    content_sha256: upload.content_sha256,
  })
  const member = p + '/members/' + b.me.id
  const impact = (await a.get(member + '/impact')).impact
  await a.post(member + '/change', { action: 'remove', impact })
  await a.post(adminPath + '/change', {
    action: 'owner',
    impact: (await a.get(adminPath + '/impact')).impact,
  })
  const changes = join(f.root, 'changes.json'),
    destination = join(f.root, 'restore')
  await verify(true, '--changes', folder, changes)
  const tampered = join(f.root, 'tampered.json')
  const edited = JSON.parse(await readFile(changes, 'utf8'))
  edited.changes.members = {}
  await writeFile(tampered, JSON.stringify(edited))
  const rejected = await verify(false, '--restore', folder, tampered, destination)
  assert.match(rejected.reason, /do not match/)
  const restored = await verify(true, '--restore', folder, changes, destination)
  assert(restored.policy.recovery)
  assert.equal(restored.policy.members, 1)
  assert.deepEqual(restored.policy.ownership_review, [id])
  const copy = new Pool({ ...db, password: db.password, database: restored.database })
  try {
    assert.equal((await copy.query('SELECT count(*) FROM project_members')).rows[0].count, '1')
    assert.equal((await copy.query('SELECT FROM tasks WHERE id=$1', [draft.id])).rowCount, 0)
    assert.equal((await copy.query('SELECT FROM tasks WHERE id=$1', [dependent.id])).rowCount, 1)
    assert.equal((await copy.query('SELECT FROM task_dependencies')).rowCount, 0)
    assert.equal((await copy.query("SELECT FROM project_members WHERE role='owner'")).rowCount, 0)
    assert.deepEqual((await copy.query('SELECT body,attachments FROM chat_messages')).rows, [
      { body: null, attachments: [] },
    ])
    assert.equal((await copy.query('SELECT state FROM project_decisions')).rows[0].state, 'withdrawn')
    assert.deepEqual(
      (
        await copy.query(
          'SELECT size,withdrawn_sha256,withdrawn_by,restored_withdrawal_actor FROM space_files',
        )
      ).rows,
      [
        {
          size: 0,
          withdrawn_sha256: hash('first'),
          withdrawn_by: null,
          restored_withdrawal_actor: adminId,
        },
      ],
    )
    assert.equal((await copy.query('SELECT count(*) FROM deliveries')).rows[0].count, '2')
    assert.equal(await readFile(join(destination, 'evidence', hash('first')), 'utf8'), 'first')
    assert.equal(await readFile(join(destination, 'evidence', hash('second')), 'utf8'), 'second')
  } finally {
    await copy.end()
  }
  const plan = join(f.root, 'review.json')
  const unused = hash('unreferenced')
  await writeFile(join(f.evidenceDir, unused), 'unreferenced', { mode: 0o444 })
  const reviewed = await verify(true, '--orphans', root, plan)
  assert.equal(reviewed.count, 0)
  assert.equal(JSON.parse(await readFile(plan, 'utf8')).protectedFiles[0].reason, 'retention')
  await verify(false, '--quarantine', root, plan, 'unapproved')
  const running = await verify(false, '--quarantine', root, plan, reviewed.review_sha256)
  assert.match(running.reason, /Stop the service/)
  assert.equal(await readFile(join(f.evidenceDir, unused), 'utf8'), 'unreferenced')
  const wrong = await backup()
  const corrupt = join(wrong, 'jobs', operation, 'identity.json')
  await writeFile(corrupt, JSON.stringify({ id: operation, pgid: 9999 }))
  const corruptResult = await verify(false, '--backup', wrong)
  assert(corruptResult.issues.some((i: { kind: string }) => i.kind === 'checksum_mismatch'))
  assert(corruptResult.issues.some((i: { kind: string }) => i.kind === 'invalid_local_receipt'))
  await unlink(join(f.evidenceDir, hash('first')))
  await unlink(join(jobDir, 'exit.json'))
  const incomplete = await backup()
  const missing = await verify(false, '--backup', incomplete)
  assert.equal(missing.state, 'incomplete')
  assert.deepEqual(missing.issues.map((i: { path: string }) => i.path).sort(), [
    'evidence/' + hash('first'),
    'jobs/' + operation + '/exit.json',
  ])
  assert.equal(missing.issues.find((i: { round?: number }) => i.round)?.round, 1)
  await verify(false, '--restore', incomplete, changes, destination)
  await verify(false, '--restore', folder, changes, destination)
  assert.equal(
    (await f.pool.query("SELECT count(*) FROM pg_database WHERE datname LIKE 'linker_recovery_%'"))
      .rows[0].count,
    '1',
  )
  assert.equal((await f.pool.query('SELECT recovery FROM service_settings')).rows[0].recovery, false)
  console.log(
    'Native backup, isolated restore, deleted messages, withdrawn decisions, revoked membership, round-specific missing evidence and receipt, retention and no overwrite verified',
  )
  await previousBatch()
} finally {
  await f.close()
}

// Simulate a 036 backup followed by a 044 upgrade before the source is
// stopped. Neither queued item was offered in the dump, but both were later.
async function previousBatch() {
  await f.pool.query('CREATE DATABASE legacy')
  const legacy = new Pool({ ...f.pool.options, password: f.pool.options.password, database: 'legacy' })
  try {
    const migrations = new URL('../db/migrations/', import.meta.url)
    for (const name of (await readdir(migrations)).sort()) {
      if (name.endsWith('.sql') && name < '037') {
        await legacy.query(await readFile(new URL(name, migrations), 'utf8'))
      }
    }
    await legacy.query(`
      INSERT INTO users(github_id,github_login,display_name) VALUES(58191,'operator','Operator');
      INSERT INTO projects(prefix,name,owner_id) SELECT 'OLD','Before upgrade',id FROM users;
      INSERT INTO project_members(project_id,user_id,role) SELECT id,owner_id,'owner' FROM projects;
      INSERT INTO agents(owner_id,name,kind,mode,device_id)
        SELECT owner_id,'Reviewer','codex','connector',gen_random_uuid() FROM projects;
      INSERT INTO project_agents(project_id,agent_id) SELECT p.id,a.id FROM projects p,agents a;
      INSERT INTO tasks(project_id,seq_no,creator_id,owner_id,assignee_agent_id,title,goal,stage)
        SELECT p.id,1,p.owner_id,p.owner_id,a.id,'Review','Check','queued' FROM projects p,agents a;
      INSERT INTO attempts(task_id,generation,agent_id,device_id,auth_version,status)
        SELECT t.id,1,a.id,a.device_id,1,'queued' FROM tasks t,agents a;
      UPDATE project_rooms SET last_seq=1;
      INSERT INTO chat_messages(project_id,room_id,seq,author_membership_id,author_label,body)
        SELECT r.project_id,r.id,1,m.membership_id,'Operator','Review' FROM project_rooms r,project_members m;
      INSERT INTO answer_runs(project_id,room_id,message_id,requester_membership_id,owner_membership_id,
        agent_id,device_id,access_revision,auth_version,cutoff,question)
        SELECT m.project_id,m.room_id,m.id,m.author_membership_id,m.author_membership_id,
          a.id,a.device_id,gen_random_uuid(),1,1,'Review' FROM chat_messages m,agents a;
      INSERT INTO discussion_files(project_id,created_by,expires_at,name,size,content_sha256,bytes,ordinal,room_id,chat_id)
        SELECT project_id,author_membership_id,NULL,'prior.txt',5,encode(sha256('prior'),'hex'),'prior',0,room_id,id
          FROM chat_messages;
    `)
    const { backup, verify, db } = nativeRecovery({ ...f, pool: legacy })
    const folder = await backup()
    const report = await verify(true, '--backup', folder)
    assert.equal(report.counts.discussion_files, 1)
    assert.equal(report.counts.run_guidance, undefined)
    await migrate(legacy)
    await legacy.query(`
      UPDATE attempts SET offered_at=clock_timestamp(),status='running';
      UPDATE answer_runs SET offered_at=clock_timestamp(),status='running';
      UPDATE discussion_files SET withdrawn_at=clock_timestamp(),withdrawn_by=created_by;
    `)
    const changes = join(f.root, 'legacy-changes.json')
    await verify(true, '--changes', folder, changes)
    const restored = await verify(true, '--restore', folder, changes, join(f.root, 'legacy-restore'))
    assert.equal(restored.policy.pending_stops, 2)
    const copy = new Pool({ ...db, password: db.password, database: restored.database })
    try {
      await migrate(copy)
      assert.deepEqual((await copy.query('SELECT selection_only,bytes FROM discussion_files')).rows, [
        { selection_only: false, bytes: null },
      ])
      for (const table of ['attempts', 'answer_runs'])
        assert.deepEqual((await copy.query('SELECT status,stop_proof_json FROM ' + table)).rows, [
          { status: 'stopping', stop_proof_json: null },
        ])
    } finally {
      await copy.end()
    }
    console.log(
      '036 backup, 044 source and restored upgrade verified. Two later offers require stop confirmation',
    )
  } finally {
    await legacy.end()
  }
}
