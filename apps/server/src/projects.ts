import { readFile, stat } from 'node:fs/promises'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  agentEdit,
  agentInput,
  acceptsImages,
  connectorKind,
  id,
  isAllowedInference,
  projectInput,
  taskInput,
} from '@linker/contracts'
import { audit, check, command, derive, hash, member, type Actor, type Context, type Db } from './db.ts'
import { controls } from './controls.ts'
import { invitationRoutes } from './invitations.ts'
import { managementRoutes } from './project-management.ts'
import { addServerScopes } from './server-scope.ts'
import { grantRoutes } from './grants.ts'
import { cancelGrant, createTask } from './tasks.ts'
export const P = '/api/v1/projects/:projectId'
const M = '/api/v1/me/agents'
export const params = (req: FastifyRequest) => req.params as Record<string, string>
export const projectId = (req: FastifyRequest) => id.parse(params(req).projectId)
export function requestCommand(req: FastifyRequest, project?: string) {
  const match = req.headers['if-match']
  const value = typeof match === 'string' ? match.replace(/^"(\d+)"$/, '$1') : ''
  const version = /^[1-9]\d*$/.test(value) ? Number(value) : undefined
  return {
    actor: req.actor,
    project,
    key: String(req.headers['idempotency-key'] || ''),
    version,
    path: req.method + ' ' + req.url.split('?')[0],
    body: req.body ?? {},
  }
}
const fields = `a.id,a.name,a.kind,a.mode,a.owner_id,a.status,a.accepting_tasks,
  a.capabilities_json - 'catalog' - 'inference' AS capabilities_json,a.last_heartbeat_at`
const personalFields =
  fields + `,a.mcp_token_hash IS NOT NULL mcp_enabled,a.mcp_access,a.catalog,a.inference,a.runtime,
    a.slot_override,a.effective_slots,a.runtime_version,a.catalog_reported_at,
    (SELECT count(*)::int FROM attempts x WHERE x.agent_id=a.id AND x.status='running') +
      (SELECT count(*)::int FROM answer_runs x WHERE x.agent_id=a.id AND x.status='running') running,
    (SELECT count(*)::int FROM attempts x WHERE x.agent_id=a.id AND x.status='queued') +
      (SELECT count(*)::int FROM answer_runs x WHERE x.agent_id=a.id AND x.status='queued') queued`
const projectFields = `p.id,p.project_type,pm.membership_id,p.prefix,p.name,p.repo_full_name,pm.role,p.feishu_enabled,p.feishu_version,p.feishu_bot_version,p.feishu_events,p.feishu_webhook_url IS NOT NULL feishu_configured,p.feishu_signing_secret IS NOT NULL feishu_signed,
 p.description,p.color,p.default_branch,p.settings_version,p.git_source,p.code_policy,p.code_repository,
 EXISTS(SELECT FROM repository_bindings rb WHERE rb.project_id=p.id AND rb.retired_at IS NULL) repository_managed,
 (SELECT jsonb_build_object('created_at',e.created_at,'version',e.notice_version,'status',
     CASE WHEN e.notice_sent_at IS NOT NULL THEN 'sent' WHEN e.notice_due IS NOT NULL THEN 'queued'
       WHEN e.notice_attempts>=3 THEN 'failed' ELSE 'cancelled' END)
     FROM task_events e WHERE e.project_id=p.id AND e.event_type='feishu.test' AND e.notice_version=p.feishu_bot_version
     ORDER BY e.stream_seq DESC LIMIT 1) feishu_test,
 (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]') FROM (
    SELECT u.github_login,u.display_name FROM project_members m JOIN users u ON u.id=m.user_id
     WHERE m.project_id=p.id ORDER BY (m.role='owner') DESC,m.joined_at LIMIT 4
  ) x) member_preview,
 (SELECT count(*)::int FROM project_members WHERE project_id=p.id) member_count,
 EXISTS(SELECT FROM file_comments fc WHERE fc.project_id=p.id AND
   (fc.source_type<>'space' OR EXISTS(SELECT FROM project_spaces s WHERE s.project_id=p.id
      AND s.id::text=fc.source_ref AND (s.scope<>'private' OR s.membership_id=pm.membership_id)))) has_discussions,
 (SELECT count(*)::int FROM project_agents WHERE project_id=p.id AND enabled) agent_count`
// Drafts need to detect a replacement device even when the project
// grant stays enabled. This is a per-project comparison value, never a login.
export const pairingFingerprintSQL =
  "encode(sha256(uuid_send(pa.project_id) || uuid_send(a.device_id)), 'hex')"
export async function projectAgents(c: Context, actor: Actor, p: string) {
  await member(c.pool, actor, p)
  const { rows } = await c.pool.query(
    `SELECT ${fields},u.github_login,pa.auth_version,a.device_id IS NOT NULL paired,
 CASE WHEN $3::boolean THEN ${pairingFingerprintSQL} END pairing_fingerprint,
 CASE WHEN a.owner_id=$2 THEN pa.work_dir_alias END work_dir_alias,
 CASE WHEN a.owner_id=$2 AND $3::boolean THEN pa.shared_dirs_json ELSE
 COALESCE((SELECT jsonb_agg(x-'key') FROM jsonb_array_elements(pa.shared_dirs_json) x),'[]') END shared_dirs_json
 FROM project_agents pa JOIN agents a ON a.id=pa.agent_id JOIN users u ON u.id=a.owner_id
 JOIN project_members m ON m.project_id=pa.project_id AND m.user_id=a.owner_id
 WHERE pa.project_id=$1 AND pa.enabled AND a.deleted_at IS NULL ORDER BY a.name`,
    [p, actor.user, !actor.agent && !actor.device],
  )
  if(!actor.agent)await addServerScopes(c,p,rows)
  for (const row of rows) {
    if (actor.agent || row.owner_id !== actor.user) delete row.work_dir_alias
    if (!row.pairing_fingerprint) delete row.pairing_fingerprint
  }
  return rows
}
async function own(db: Db, uid: string, aid: string) {
  const a = (
    await db.query(
      'SELECT * FROM agents WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE',
      [aid, uid],
    )
  ).rows[0]
  check(a, 'forbidden')
  return a
}
async function idle(db: Db, aid: string) {
  check(
    !(
      await db.query(
        `SELECT 1 FROM attempts WHERE agent_id=$1 AND status IN ('running','queued','waiting','stopping')
         UNION ALL SELECT 1 FROM answer_runs WHERE agent_id=$1 AND status IN ('running','queued','stopping')`,
        [aid],
      )
    ).rowCount,
    'conflict',
  )
}
async function createProject(db: Db, actor: Actor, b: z.infer<typeof projectInput>, quick=false) {
  const {rows:[project]} = await db.query(
    `INSERT INTO projects(prefix,name,owner_id,repo_full_name,project_type,quick_notes)
     VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,prefix,owner_id,project_type,repo_full_name`,
    [b.prefix,b.name,actor.user,b.repo_full_name,b.project_type,quick],
  )
  const {rows:[membership]} = await db.query(
    "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner') RETURNING membership_id",
    [project.id,actor.user],
  )
  await audit(db,actor,project.id,'created','project',project.id)
  return {...project,...membership}
}
export function projects(app: FastifyInstance, c: Context) {
  managementRoutes(app, c)
  // Linux builds may have no Mac artifact. Serve only a package built with this CLI.
  const dist = new URL('../../connector/dist/', import.meta.url)
  async function macPackage() {
    const digest = hash(await readFile(new URL('connector.mjs', dist)))
    return new URL('Agent-Linker-Mac-' + digest + '.zip', dist)
  }
  app.get('/api/v1/connector/downloads', async () => ({
    mac: await macPackage()
      .then((file) => stat(file))
      .then(
        (info) => info.isFile(),
        () => false,
      ),
  }))
  for (const [route, name] of [
    ['download', 'connector.mjs'],
    ['windows', 'Agent-Linker-Windows.zip'],
    ['mac', 'Agent-Linker-Mac.zip'],
  ])
    app.get('/api/v1/connector/' + route, async (_req, reply) => {
      const file = await readFile(route === 'mac' ? await macPackage() : new URL(name, dist)).catch(
        (e) => {
          check(e.code !== 'ENOENT', 'unavailable')
          throw e
        },
      )
      return reply
        .type(route === 'download' ? 'application/octet-stream' : 'application/zip')
        .header('Content-Disposition', 'attachment; filename="' + name + '"')
        .send(file)
    })
  app.get('/api/v1/projects', async (req) =>
    (
      await c.pool.query(
        `SELECT ${projectFields} FROM projects p JOIN project_members pm ON pm.project_id=p.id WHERE pm.user_id=$1 ORDER BY p.created_at DESC`,
        [req.actor.user],
      )
    ).rows.map((row) => ({ ...row, controls: controls(c, row.id) })),
  )
  app.post('/api/v1/projects', async (req) =>
    command(c, requestCommand(req), (db) => createProject(db, req.actor, projectInput.parse(req.body))),
  )
  app.post('/api/v1/projects/quick-notes', async (req) =>
    command(c, requestCommand(req), async (db) => {
      const note = taskInput.pick({ title: true, goal: true }).strict().parse(req.body)
      // Serialize first saves from multiple tabs, independent of idempotency keys.
      await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [req.actor.user])
      const current = (await db.query(
        `SELECT p.id,p.name,p.prefix,p.owner_id,p.project_type,p.repo_full_name,m.membership_id
         FROM projects p JOIN project_members m ON m.project_id=p.id AND m.user_id=p.owner_id
         WHERE p.owner_id=$1 AND p.quick_notes AND p.archived_at IS NULL AND p.project_type='personal'`,
        [req.actor.user],
      )).rows[0]
      const project = current ?? await createProject(db,req.actor,{
        name:'随手记',prefix:'Q'+crypto.randomUUID().replaceAll('-','').slice(0,11).toUpperCase(),
        project_type:'personal',
      },true)
      const role = await member(db, req.actor, project.id, true)
      return createTask(db, req.actor, project.id, role, note)
    }),
  )
  app.get(P, async (req) => {
    const p = projectId(req)
    await member(c.pool, req.actor, p)
    const info = (
      await c.pool.query(
        `SELECT ${projectFields} FROM projects p JOIN project_members pm ON pm.project_id=p.id WHERE p.id=$1 AND pm.user_id=$2`,
        [p, req.actor.user],
      )
    ).rows[0]
    return { ...info, controls: controls(c, p) }
  })
  app.get(P + '/members', async (req) => {
    const p = projectId(req)
    await member(c.pool, req.actor, p)
    return (
      await c.pool.query(
        `SELECT u.id,u.display_name,u.github_login,m.role,m.membership_id FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=$1 ORDER BY joined_at`,
        [p],
      )
    ).rows
  })
  invitationRoutes(app, c)
  app.get(
    M,
    async (req) =>
      (
        await c.pool.query(
          `SELECT ${personalFields},a.device_id IS NOT NULL paired,
 memberships.projects, memberships.project_ids
 FROM agents a CROSS JOIN LATERAL (
   SELECT coalesce(array_agg(p.name ORDER BY p.id),'{}') projects,
          coalesce(array_agg(p.id ORDER BY p.id),'{}') project_ids
   FROM project_agents pa JOIN projects p ON p.id=pa.project_id
   JOIN project_members m ON m.project_id=p.id AND m.user_id=a.owner_id
   WHERE pa.enabled AND pa.agent_id=a.id
 ) memberships WHERE a.owner_id=$1 AND a.deleted_at IS NULL ORDER BY a.name`,
          [req.actor.user],
        )
      ).rows,
  )
  app.get(M + '/:id', async (req) => {
    const a = (
      await c.pool.query(
        `SELECT ${personalFields},a.device_id IS NOT NULL paired FROM agents a WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL`,
        [id.parse(params(req).id), req.actor.user],
      )
    ).rows[0]
    check(a, 'forbidden')
    return a
  })
  app.post(M, async (req) =>
    command(c, requestCommand(req), async (db) => {
      const b = agentInput.parse(req.body)
      check(b.mode === 'mcp' || connectorKind.safeParse(b.kind).success)
      const a = (
        await db.query(
          `INSERT INTO agents AS a(owner_id,name,kind,mode,accepting_tasks) VALUES($1,$2,$3,$4,$5) RETURNING ${fields}`,
          [
            req.actor.user,
            b.name,
            b.kind,
            b.mode,
            b.mode === 'connector' && (b.accepting_tasks ?? true),
          ],
        )
      ).rows[0]
      await audit(db, req.actor, undefined, 'registered', 'agent', a.id)
      return a
    }),
  )
  for (const [method, path] of [
    ['PATCH', ''],
    ['DELETE', ''],
    ['DELETE', '/device'],
    ['DELETE', '/mcp-token'],
    ['POST', '/pair-code'],
    ['POST', '/mcp-token'],
  ] as const) {
    app.route({
      method,
      url: M + '/:id' + path,
      handler: async (req) => {
        const aid = id.parse(params(req).id)
        check(
          (await c.pool.query('SELECT 1 FROM agents WHERE id=$1 AND owner_id=$2', [aid, req.actor.user]))
            .rowCount,
          'forbidden',
        )
        const cmd = requestCommand(req)
        const secret = derive(c, JSON.stringify([path, aid, cmd.key, req.actor.user]))
        const out = await command(c, cmd, async (db) => {
          // Device removal also withdraws server-side work bound to this executor.
          if (method === 'DELETE' && path !== '/mcp-token') {
            const { rows: grants } = await db.query(
              `SELECT p.id FROM projects p JOIN project_agents pa ON pa.project_id=p.id
              WHERE pa.agent_id=$1 AND pa.enabled ORDER BY p.id FOR UPDATE OF p`,
              [aid],
            )
            await idle(db, aid)
            for (const grant of grants) await cancelGrant(db, req.actor, grant.id, aid)
          }
          const a = await own(db, req.actor.user, aid)
          await audit(db, req.actor, undefined, method + path, 'agent', aid)
          if (method === 'PATCH') {
            const b = agentEdit.parse(req.body)
            const changeModel = b.inference !== undefined
            const changeSlots = b.slot_override !== undefined
            check(b.name !== undefined || b.accepting_tasks !== undefined || changeModel || changeSlots)
            if (changeSlots || (changeModel && req.headers['if-match'] !== undefined))
              check(cmd.version === a.runtime_version, 'stale_version', a.runtime_version)
            if (changeSlots) {
              check(a.mode === 'connector' && a.device_id)
              const limit = a.capabilities_json.slot_limit ?? a.capabilities_json.slots
              check(b.slot_override === null || (Number.isInteger(limit) && b.slot_override! <= limit))
            }
            check(a.mode === 'connector' || !b.accepting_tasks)
            if (changeModel) {
              check(a.mode === 'connector')
              if (b.inference)
                check(a.device_id && a.catalog && isAllowedInference(a.kind, a.catalog, b.inference))
            }
            return (
              await db.query(
                `UPDATE agents a SET name=coalesce($2,name),accepting_tasks=coalesce($3,accepting_tasks),
                 inference=CASE WHEN $4 THEN $5::jsonb ELSE inference END,
                 slot_override=CASE WHEN $6 THEN $7::int ELSE slot_override END,
                 capabilities_json=CASE WHEN $8::boolean IS NULL THEN capabilities_json
                   ELSE jsonb_set(capabilities_json,'{discussion_images}',to_jsonb($8::boolean)) END
                 WHERE id=$1 RETURNING ${fields},runtime_version,slot_override,effective_slots`,
                [
                  aid,
                  b.name,
                  b.accepting_tasks,
                  changeModel,
                  b.inference,
                  changeSlots,
                  b.slot_override,
                  changeModel && a.catalog?.image_inputs
                    ? acceptsImages(a.kind, a.catalog, b.inference, false)
                    : null,
                ],
              )
            ).rows[0]
          }
          if (path === '/mcp-token') {
            // Older clients request a task-only credential with an empty body.
            const { access } = z
              .strictObject({ access: z.enum(['read', 'collaborate']).optional() })
              .parse(cmd.body)
            await db.query('UPDATE agents SET mcp_token_hash=$2,mcp_access=$3 WHERE id=$1', [
              aid,
              method === 'DELETE' ? null : hash(secret),
              method === 'DELETE' ? 'legacy' : (access ?? 'legacy'),
            ])
          } else if (path === '/pair-code') {
            check(a.mode === 'connector' && !a.device_id, 'conflict')
            return (
              await db.query(
                `UPDATE agents SET pairing_code_hash=$2,pairing_expires_at=now()+interval '10 minutes' WHERE id=$1 RETURNING pairing_expires_at expires_at`,
                [aid, hash(secret)],
              )
            ).rows[0]
          } else {
            await idle(db, aid)
            await db.query(
              `UPDATE agents SET device_id=NULL,device_token_hash=NULL,pairing_code_hash=NULL,pairing_expires_at=NULL,
                capabilities_json='{}',catalog=NULL,inference=NULL,runtime=NULL,status='offline' WHERE id=$1`,
              [aid],
            )
            await db.query(
              "INSERT INTO task_events(project_id,event_type,actor_user_id) SELECT project_id,'files.changed',$2 FROM project_agents WHERE agent_id=$1 AND enabled",
              [aid, req.actor.user],
            )
            if (!path) {
              await db.query(
                'UPDATE agents SET deleted_at=now(),mcp_token_hash=NULL,accepting_tasks=false WHERE id=$1',
                [aid],
              )
              await db.query(
                "UPDATE project_agents SET enabled=false,auth_version=auth_version+1,work_dir_alias=NULL,shared_dirs_json='[]' WHERE agent_id=$1",
                [aid],
              )
            }
          }
          return { id: aid }
        })
        if (method !== 'POST') return out
        return path === '/pair-code' ? { ...out, code: secret } : { ...out, token: secret }
      },
    })
  }
  app.get(P + '/agents', async (req) => projectAgents(c, req.actor, projectId(req)))
  grantRoutes(app, c)
}
