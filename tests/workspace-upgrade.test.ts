import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { migrate } from '../apps/server/src/db.ts'
import { fixture } from './harness.ts'

test('005–012 preserve MCP access, nested threads, tasks and settings when upgrading Stage 4 and restarting', async () => {
  const f = await fixture()
  const db = new Pool({ ...f.pool.options, password: f.pool.options.password, database: 'upgrade_test' })
  try {
    await f.pool.query('CREATE DATABASE upgrade_test')
    for (const filename of [
      '001_initial_schema',
      '002_collaboration',
      '003_files_and_comments',
      '004_approvals_and_ops',
    ]) {
      await db.query(
        await readFile(new URL('../db/migrations/' + filename + '.sql', import.meta.url), 'utf8'),
      )
    }
    const user = crypto.randomUUID(),
      project = crypto.randomUUID(),
      task = crypto.randomUUID()
    await db.query(
      "INSERT INTO users(id,github_id,github_login,display_name) VALUES($1,1,'author','Author')",
      [user],
    )
    await db.query(
      "INSERT INTO agents(owner_id,name,kind,mode,mcp_token_hash) VALUES($1,'Existing','codex','mcp','existing-digest')",
      [user],
    )
    await db.query(
      "INSERT INTO projects(id,prefix,name,owner_id,git_source) VALUES($1,'NLP','评测',$2,'lab')",
      [project, user],
    )
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')", [
      project,
      user,
    ])
    await db.query(
      `INSERT INTO tasks(id,project_id,seq_no,creator_id,owner_id,assignee_user_id,title,goal)
      VALUES($1,$2,1,$3,$3,$3,'重测','比较模型')`,
      [task, project, user],
    )
    await db.query(
      `INSERT INTO task_events(project_id,task_id,seq_no,event_type,actor_user_id,payload_json)
      VALUES($1,$2,1,'message',$3,'{"message":"保留基线"}')`,
      [project, task, user],
    )
    const chain = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    for (const [i, id] of chain.entries()) {
      await db.query(
        `INSERT INTO file_comments(id,project_id,author_id,source_type,source_ref,file_path,body,parent_comment_id,linked_task_id)
       VALUES($1,$2,$3,'github','lab','报告.md',$4,$5,$6)`,
        [id, project, user, '讨论' + i, chain[i - 1] ?? null, i === 2 ? task : null],
      )
    }
    await migrate(db)
    assert.deepEqual(
      (await db.query('SELECT mcp_token_hash,mcp_access,catalog,inference FROM agents')).rows,
      [{ mcp_token_hash: 'existing-digest', mcp_access: 'legacy', catalog: null, inference: null }],
    )
    await db.query('SELECT inference FROM attempts LIMIT 0')
    await db.query("UPDATE agents SET mcp_access='read'")
    const {
      rows: [account],
    } = await db.query('SELECT thread_reads,file_watches FROM project_members')
    assert.deepEqual(account, { thread_reads: {}, file_watches: [] })
    await db.query("UPDATE file_comments SET resolved=true,highlight_color='green' WHERE id=$1", [
      chain[0],
    ])
    await db.query("UPDATE projects SET description='保留设置',default_branch='review'")
    await db.query('UPDATE project_members SET thread_reads=$1', [{ [task]: 1 }])
    await migrate(db)
    assert.equal((await db.query('SELECT mcp_access FROM agents')).rows[0].mcp_access, 'read')
    const clients = ['antigravity', 'gemini', 'opencode', 'pi']
    for (const kind of clients)
      await db.query("INSERT INTO agents(owner_id,name,kind,mode) VALUES($1,$2,$2,'connector')", [
        user,
        kind,
      ])
    await migrate(db)
    assert.deepEqual(
      (await db.query("SELECT kind FROM agents WHERE mode='connector' ORDER BY kind")).rows.map(
        (r) => r.kind,
      ),
      clients,
    )
    await assert.rejects(
      db.query("INSERT INTO agents(owner_id,name,kind,mode) VALUES($1,'未知','unknown','connector')", [
        user,
      ]),
      { code: '23514' },
    )
    const { rows } = await db.query('SELECT * FROM file_comments ORDER BY body')
    assert.ok(rows.every((r) => r.author_agent_id === null && r.author_agent_name === null))
    assert.deepEqual(
      rows.map((r) => r.root_comment_id),
      [null, chain[0], chain[0]],
    )
    assert.equal(rows[2].parent_comment_id, chain[1])
    assert.equal(rows[2].linked_task_id, task)
    assert.equal(rows[0].resolved, true)
    assert.equal(rows[0].highlight_color, 'green')
    assert.equal(
      (await db.query('SELECT payload_json FROM task_events')).rows[0].payload_json.message,
      '保留基线',
    )
    assert.deepEqual((await db.query('SELECT thread_reads FROM project_members')).rows[0].thread_reads, {
      [task]: 1,
    })
    const {
      rows: [updated],
    } = await db.query('SELECT description,git_source,default_branch,settings_version FROM projects')
    assert.deepEqual(updated, {
      description: '保留设置',
      git_source: 'lab',
      default_branch: 'review',
      settings_version: 2,
    })
  } finally {
    await db.end()
    await f.close()
  }
})
