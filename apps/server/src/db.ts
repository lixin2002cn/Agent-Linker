import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool, type PoolClient } from 'pg'
import { errorCodes, keySchema, type ErrorCode, type Catalog, type McpAccess } from '@linker/contracts'
import { ZodError } from 'zod'

export type Db = PoolClient
export type Context = {
  pool: Pool
  origin: string
  secret: string
  serviceAdminIds?: string[]
  serviceStatus?: () => import('@linker/contracts').ServiceSettings
  githubId: string
  githubSecret: string
  repositoryAccess?: import('./github.ts').RepositoryAccess
  resolveGithubLogin?: (login: string) => Promise<string | null>
  evidenceDir: string
  recovery: boolean
  fileSources?: Catalog
  mirrorDir?: string
  ops?: import('./controls.ts').OperationsConfig
}
export type Actor = {
  user: string
  agent?: string
  device?: string
  mcp?: { access: McpAccess; digest: string }
}
export class ApiError extends Error {
  constructor(
    public code: ErrorCode,
    public version?: number,
    public cycle?: number[],
  ) {
    super(code)
  }
  get status() {
    return errorCodes[this.code]
  }
}
export function check(value: unknown, code: ErrorCode = 'invalid', version?: number): asserts value {
  if (!value) throw new ApiError(code, version)
}
export function asError(e: unknown) {
  if (e instanceof ApiError) return e
  if (e instanceof ZodError) return new ApiError('invalid')
  if ((e as { code?: string }).code === '23505') return new ApiError('conflict')
  return null
}
export const token = () => randomBytes(32).toString('base64url')
export const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
export const derive = (c: Context, s: string) =>
  createHmac('sha256', c.secret).update(s).digest('base64url')
export async function tx<T>(pool: Pool, fn: (db: Db) => Promise<T>): Promise<T> {
  const db = await pool.connect()
  // A checked-out connection may drop between statements, outside query().
  let broken = false
  const disconnect = () => {
    broken = true
  }
  db.on('error', disconnect)
  try {
    await db.query('BEGIN')
    const value = await fn(db)
    await db.query('COMMIT')
    return value
  } catch (e) {
    if (!broken) await db.query('ROLLBACK').catch(disconnect)
    throw e
  } finally {
    db.off('error', disconnect)
    db.release(broken)
  }
}
export async function migrate(pool: Pool) {
  const sql = await readFile(
    new URL('../../../db/migrations/001_initial_schema.sql', import.meta.url),
    'utf8',
  )
  const collaboration = await readFile(
    new URL('../../../db/migrations/002_collaboration.sql', import.meta.url),
    'utf8',
  )
  const files = await readFile(
    new URL('../../../db/migrations/003_files_and_comments.sql', import.meta.url),
    'utf8',
  )
  const operations = await readFile(
    new URL('../../../db/migrations/004_approvals_and_ops.sql', import.meta.url),
    'utf8',
  )
  const workspace = await Promise.all(
    [
      '005_project_settings',
      '006_file_feedback',
      '007_sessions',
      '008_mcp_access',
      '009_discussion_agents',
      '010_gemini',
      '011_cli_clients',
      '012_model_settings',
      '013_memberships',
      '014_spaces',
      '015_space_files',
      '016_task_wakes',
      '017_connector_diagnostics',
      '018_file_bindings',
      '019_runtime_settings',
      '021_chat',
      '022_answer_runs',
      '023_answer_boundaries',
      '024_repository_access',
      '025_private_chat',
      '026_delivery_origins',
      '027_discussion_answers',
      '028_service_controls',
      '029_code_proposals',
      '030_agent_server_scopes',
      '031_attachment_lifecycle',
      '033_repository_receipts',
      '034_discussion_files',
      '035_discussion_materials',
      '036_selection_materials',
      '037_task_materials',
      '040_memories',
      '041_collaborations',
      '042_live_guidance',
      '043_directory_references',
      '044_selection_only',
    ].map((name) =>
      readFile(new URL('../../../db/migrations/' + name + '.sql', import.meta.url), 'utf8'),
    ),
  )
  await tx(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(114731001)')
    if (!(await db.query("SELECT to_regclass('public.users') name")).rows[0].name) await db.query(sql)
    // 002 defines the original view. Never narrow a view already extended by 004.
    if (!(await db.query("SELECT to_regclass('public.task_overview') name")).rows[0].name)
      await db.query(collaboration)
    await db.query(files)
    await db.query(operations)
    for (const sql of workspace) await db.query(sql)
    check((await db.query("SELECT to_regclass('public.audit_logs') name")).rows[0].name, 'unavailable')
  })
}
export async function member(db: Db | Pool, actor: Actor, p: string, lock = false) {
  return (await currentMember(db, actor, p, lock)).role
}
export async function currentMember(db: Db | Pool, actor: Actor, p: string, lock = false) {
  // Recheck membership in a fresh statement after a concurrent revocation commits.
  if (lock) await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [p])
  const m = (
    await db.query<{ role: string; membership_id: string; joined_at: Date }>(
      `SELECT m.role,m.membership_id,m.joined_at FROM project_members m
       JOIN project_memberships h ON h.id=m.membership_id AND h.project_id=m.project_id
         AND h.user_id=m.user_id AND h.left_at IS NULL
       WHERE m.project_id=$1 AND m.user_id=$2`,
      [p, actor.user],
    )
  ).rows[0]
  check(m, 'not_found')
  if (actor.agent && !actor.device)
    check(
      (
        await db.query(
          `SELECT 1 FROM project_agents pa JOIN agents a ON a.id=pa.agent_id
 WHERE pa.project_id=$1 AND pa.agent_id=$2 AND a.owner_id=$3 AND pa.enabled AND a.deleted_at IS NULL
   AND ($4::text IS NULL OR a.mcp_token_hash=$4)`,
          [p, actor.agent, actor.user, actor.mcp?.digest],
        )
      ).rowCount,
      'not_found',
    )
  return m
}
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}
export type Command = {
  actor: Actor
  project?: string
  key: string
  path: string
  body: unknown
  version?: number
  generationCheck?: { task: string; generation: number }
}
export async function command<T>(
  ctx: Context,
  cmd: Command,
  fn: (db: Db, role: string) => Promise<T>,
): Promise<T> {
  const { actor, project, key, path, body, version } = cmd
  return tx(ctx.pool, async (db) => {
    const membership = project ? await currentMember(db, actor, project, true) : undefined
    const role = membership?.role ?? ''
    keySchema.parse(key)
    const digest = hash(
      canonical({
        path,
        body,
        project,
        membership: membership?.membership_id,
        agent: actor.agent,
        device: actor.device,
        version,
      }),
    )
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [actor.user + '|' + key])
    // Old executors cannot even replay a cached write as a current receipt.
    if (cmd.generationCheck) {
      const { task, generation } = cmd.generationCheck
      const row = (
        await db.query('SELECT generation,version FROM tasks WHERE project_id=$1 AND id=$2', [
          project,
          task,
        ])
      ).rows[0]
      check(row, 'not_found')
      check(row.generation === generation, 'stale_generation', row.version)
    }
    const cached = (
      await db.query(
        'SELECT request_hash,response_json FROM task_events WHERE actor_user_id=$1 AND idempotency_key=$2',
        [actor.user, key],
      )
    ).rows[0]
    if (cached) {
      check(cached.request_hash === digest, 'conflict')
      check(cached.response_json !== null, 'receipt_unavailable')
      return cached.response_json as T
    }
    const out = await fn(db, role)
    if (project && out && typeof out === 'object' && 'stage' in out && 'id' in out) {
      const written = await db.query(
        `UPDATE task_events SET idempotency_key=$1,request_hash=$2,response_json=$3
    WHERE id=(SELECT id FROM task_events WHERE project_id=$4 AND task_id=$5 AND actor_user_id=$6 ORDER BY seq_no DESC LIMIT 1)
    AND idempotency_key IS NULL`,
        [key, digest, JSON.stringify(out), project, out.id, actor.user],
      )
      check(written.rowCount, 'conflict')
      return out
    }
    await db.query(
      `INSERT INTO task_events(actor_user_id,actor_agent_id,idempotency_key,request_hash,event_type,response_json)
  VALUES($1,$2,$3,$4,'command',$5)`,
      [actor.user, actor.agent, key, digest, JSON.stringify(out)],
    )
    return out
  })
}
export async function audit(
  db: Db,
  actor: Actor,
  project: string | undefined,
  action: string,
  type: string,
  target: string,
  version?: number,
) {
  await db.query(
    `INSERT INTO audit_logs(actor_user_id,actor_agent_id,project_id,action,target_type,target_id,before_version,after_version)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [actor.user, actor.agent, project, action, type, target, version ? version - 1 : null, version],
  )
}
