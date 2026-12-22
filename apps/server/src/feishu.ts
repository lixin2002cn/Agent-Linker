import { createCipheriv, createDecipheriv, randomBytes, createHmac } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { z } from 'zod'
import type { fileSettings } from '@linker/contracts'
import { check, command, tx, derive, audit, type Context, type Db } from './db.ts'
import { P, projectId, requestCommand } from './projects.ts'

// Bind each ciphertext to one project and field; the encryption key stays outside PostgreSQL.
function key(c: Context) {
  return Buffer.from(derive(c, 'project-feishu-v1'), 'base64url')
}
function seal(c: Context, field: string, value: string) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(c), nonce)
  cipher.setAAD(Buffer.from(field))
  return (
    'v1.' +
    Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString(
      'base64url',
    )
  )
}
function reveal(c: Context, field: string, value: string) {
  check(value.startsWith('v1.'), 'unavailable')
  const bytes = Buffer.from(value.slice(3), 'base64url')
  const cipher = createDecipheriv('aes-256-gcm', key(c), bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(field))
  cipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString()
}
function verified(c: Context, url: string) {
  check(URL.canParse(url), 'forbidden')
  const address = new URL(url)
  check(
    !address.username &&
      !address.password &&
      !address.hash &&
      ['http:', 'https:'].includes(address.protocol) &&
      (/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9_-]+$/.test(url) ||
        c.ops?.feishuEndpoints.includes(url)),
    'forbidden',
  )
  return url
}
export async function configureFeishu(
  c: Context,
  db: Db,
  p: string,
  input: z.infer<typeof fileSettings>,
) {
  const { feishu_webhook_url: url, feishu_signing_secret: secret, feishu_enabled: enabled } = input
  const events=input.feishu_events
  if (url === undefined && secret === undefined && enabled === undefined && !events) return
  if(events) check(new Set(events).size===events.length)
  check(c.ops?.feishu || (url === null && !secret && !enabled), 'forbidden')
  const {
    rows: [old],
  } = await db.query(
    'SELECT feishu_version,feishu_webhook_url,feishu_signing_secret,feishu_enabled FROM projects WHERE id=$1',
    [p],
  )
  if(input.feishu_expected_version!==undefined) check(old.feishu_version===input.feishu_expected_version,'stale_version',old.feishu_version)
  const endpoint =
    url === undefined ? old.feishu_webhook_url : url ? seal(c, p + '/url', verified(c, url)) : null
  const signature = secret
    ? seal(c, p + '/secret', secret)
    : secret === undefined && url === undefined
      ? old.feishu_signing_secret
      : null
  const on = enabled ?? (url === undefined ? old.feishu_enabled : !!endpoint)
  check(endpoint || (!on && !signature))
  await db.query(
    `UPDATE projects SET feishu_webhook_url=$2,feishu_signing_secret=$3,feishu_enabled=$4,
      feishu_events=coalesce($5::text[],feishu_events),feishu_version=feishu_version+1,
      feishu_bot_version=feishu_bot_version+$6 WHERE id=$1`,
    [p, endpoint, signature, on,events,url!==undefined||secret!==undefined?1:0],
  )
  await db.query(
    'UPDATE task_events SET notice_due=NULL WHERE project_id=$1 AND notice_due IS NOT NULL',
    [p],
  )
}
async function deliver(c: Context, row: Record<string, any>) {
  const p = row.project_id
  const url = verified(c, reveal(c, p + '/url', row.feishu_webhook_url))
  const label =
    row.event_type === 'approval_requested'
      ? row.kind === 'gpu'
        ? '待审批 · GPU'
        : '待审批 · 代码写入'
      : row.event_type === 'delivered'
        ? '待验收'
        : row.event_type === 'cancel_requested'
          ? '停工未确认'
          : row.event_type === 'feishu.test'
            ? '测试通知'
            : '任务阻塞'
  const link = c.origin + '/#/p/' + p + (row.task_id ? '/tasks/' + row.task_id : '/team')
  const text = [row.name, row.task_id ? row.prefix + '-' + row.seq_no : null, label, link]
    .filter(Boolean)
    .join('\n')
  const body: Record<string, unknown> = { msg_type: 'text', content: { text } }
  if (row.feishu_signing_secret) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const secret = reveal(c, p + '/secret', row.feishu_signing_secret)
    body.timestamp = timestamp
    body.sign = createHmac('sha256', timestamp + '\n' + secret).digest('base64')
  }
  const reply = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(3500),
  })
  check(reply.ok, 'unavailable')
  const data = (await reply.json()) as { code?: number; StatusCode?: number }
  check((data.code ?? data.StatusCode) === 0, 'unavailable')
}
async function drain(c: Context, app: FastifyInstance) {
  if (c.recovery || !c.ops?.feishu) return
  const { rows } = await c.pool.query(
    'WITH due AS (SELECT id FROM task_events WHERE notice_due<=clock_timestamp() ORDER BY notice_due LIMIT 8 FOR UPDATE SKIP LOCKED), ' +
      "claimed AS (UPDATE task_events e SET notice_due=clock_timestamp()+interval '30 seconds',notice_attempts=notice_attempts+1 FROM due WHERE e.id=due.id RETURNING e.*) " +
      "SELECT e.id,e.project_id,e.task_id,e.event_type,e.payload_json->>'kind' kind,e.notice_attempts,t.seq_no,e.notice_version " +
      'FROM claimed e JOIN projects p ON p.id=e.project_id AND p.feishu_enabled AND e.notice_version=p.feishu_bot_version LEFT JOIN tasks t ON t.id=e.task_id',
  )
  await Promise.all(
    rows.map(async (row) => {
      try {
        // Serialize the last version check with a concurrent bot change. Keep
        // the transaction bounded by the same timeout used for the HTTP call.
        await tx(c.pool,async db=>{
          const {rows:[target]}=await db.query(
            `SELECT p.name,p.prefix,p.feishu_webhook_url,p.feishu_signing_secret FROM projects p
              JOIN task_events e ON e.project_id=p.id AND e.id=$2 AND e.notice_due IS NOT NULL
              WHERE p.id=$1 AND p.feishu_enabled AND p.feishu_bot_version=$3 AND p.archived_at IS NULL
              FOR SHARE OF p`,[row.project_id,row.id,row.notice_version])
          if(!target || c.recovery || !c.ops?.feishu) return
          await deliver(c,{...row,...target})
          await db.query('UPDATE task_events SET notice_due=NULL,notice_sent_at=clock_timestamp() WHERE id=$1',[row.id])
          if(row.event_type==='feishu.test') await db.query("INSERT INTO task_events(project_id,event_type) VALUES($1,'files.changed')",[row.project_id])
        })
      } catch {
        app.log.warn({ event: row.id, attempt: row.notice_attempts }, 'Feishu delivery failed')
        await c.pool.query(
          "UPDATE task_events SET notice_due=CASE WHEN notice_attempts<3 THEN clock_timestamp()+notice_attempts*interval '5 seconds' END WHERE id=$1 AND notice_due IS NOT NULL",
          [row.id],
        )
      }
    }),
  )
}
export function feishuRoutes(app: FastifyInstance, c: Context) {
  app.post(P + '/feishu/test', (req) => {
    const p = projectId(req)
    return command(c, requestCommand(req, p), async (db, role) => {
      check(c.ops?.feishu && ['owner', 'admin'].includes(role), 'forbidden')
      const {rows:[configured]}=await db.query(
        'SELECT feishu_version,feishu_bot_version FROM projects WHERE id=$1 AND feishu_enabled AND feishu_webhook_url IS NOT NULL',
        [p])
      check(configured,'conflict')
      if(req.headers['if-match']!==undefined) check(requestCommand(req).version===configured.feishu_version,'stale_version',configured.feishu_version)
      await db.query(
        "INSERT INTO task_events(project_id,actor_user_id,event_type,notice_version,notice_due) VALUES($1,$2,'feishu.test',$3,clock_timestamp())",
        [p, req.actor.user,configured.feishu_bot_version],
      )
      await audit(db, req.actor, p, 'feishu.test', 'project', p)
      return { queued: true }
    })
  })
  let busy: Promise<void> | undefined
  const tick = setInterval(() => {
    if (!busy)
      busy = drain(c, app)
        .catch(() => app.log.warn('Feishu queue delayed'))
        .finally(() => {
          busy = undefined
        })
  }, 400)
  app.addHook('preClose', async () => {
    clearInterval(tick)
    await busy
  })
}
