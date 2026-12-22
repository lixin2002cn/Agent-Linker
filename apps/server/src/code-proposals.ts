import { codeScope, codeChanges, type CodeScope, type Execution } from '@linker/contracts'
import {
  canonical,
  check,
  currentMember,
  hash,
  member,
  type Db,
  type Command,
  type Context,
} from './db.ts'
import { prepare } from './write.ts'
import { writeTarget } from './write-target.ts'
import { checkWritePolicy } from './project-management.ts'
import { overview } from './graph.ts'

export const receiptExists = async (c: Context, cmd: Command) =>
  !!(
    await c.pool.query('SELECT FROM task_events WHERE actor_user_id=$1 AND idempotency_key=$2', [
      cmd.actor.user,
      cmd.key,
    ])
  ).rowCount

function fingerprint(scope: CodeScope, binding: string, changes: Execution['changes'], diff: string) {
  return hash(canonical({ scope, binding, changes, diff }))
}

export type Suggestion = Awaited<ReturnType<typeof propose>>
export async function propose(
  c: Context,
  cmd: Command,
  tid: string,
  scope: CodeScope,
  changes: NonNullable<Execution['changes']>,
) {
  const p = cmd.project!
  const { membership_id } = await currentMember(c.pool, cmd.actor, p)
  const t = await overview(c.pool, p, tid)
  check(t.requires_code_write && ['todo', 'waiting_approval'].includes(t.stage), 'forbidden')
  check(t.version === cmd.version, 'stale_version', t.version)
  check(c.ops?.code && !c.recovery, 'forbidden')
  check(Date.parse(scope.expires_at) > Date.now(), 'forbidden')
  await checkWritePolicy(c.pool, p, scope.repo)
  const binding = await writeTarget(c, c.pool, p, scope.repo, true)
  const prepared = await prepare(c, p, scope, changes, true)
  try {
    const diff = prepared.result.diff_sha256
    return {
      binding,
      changes,
      diff,
      patches: prepared.patches,
      membership_id,
      sha: fingerprint(scope, binding, changes, diff),
    }
  } finally {
    await prepared.clean()
  }
}

export async function saveSuggestion(db: Db, cmd: Command, id: string, s: Suggestion) {
  check(
    (await currentMember(db, cmd.actor, cmd.project!)).membership_id === s.membership_id,
    'forbidden',
  )
  await db.query(
    `INSERT INTO code_proposals(approval_id,proposal_sha256,diff_sha256,changes,patches,requester_membership_id,requester_agent_id,agent_auth_version)
    VALUES($1,$2,$3,$4,$5,$6,$7,(SELECT auth_version FROM project_agents WHERE project_id=$8 AND agent_id=$7 AND enabled))`,
    [
      id,
      s.sha,
      s.diff,
      JSON.stringify(s.changes),
      JSON.stringify(s.patches),
      s.membership_id,
      cmd.actor.agent,
      cmd.project,
    ],
  )
}

// Do not hold a project lock across ls-remote, fetch, checkout or diff.
// The reservation transaction checks the same approval and identity again.
export async function prepareApproved(c: Context, cmd: Command, tid: string, aid: string, b: Execution) {
  const p = cmd.project!
  const role = await member(c.pool, cmd.actor, p)
  const t = await overview(c.pool, p, tid)
  if (!t.requires_code_write || (await receiptExists(c, cmd))) return
  check(
    !cmd.actor.agent && !cmd.actor.device && (role !== 'member' || t.owner_id === cmd.actor.user),
    'forbidden',
  )
  check(c.ops?.code && !c.recovery, 'forbidden')
  const {
    rows: [a],
  } = await c.pool.query(
    `SELECT a.id,a.scope_json,a.binding_hash,a.proposal_sha256,x.diff_sha256,x.changes FROM approvals a
     JOIN code_proposals x ON x.approval_id=a.id AND x.proposal_sha256=a.proposal_sha256
     WHERE a.project_id=$1 AND a.task_id=$2 AND a.generation=$3 AND a.kind='code_write'
       AND a.status='approved' AND a.expires_at>clock_timestamp() AND a.id IN ($4,$5)`,
    [p, tid, b.generation, aid, b.companion?.approval_id],
  )
  if (!a) return
  const scope = codeScope.parse(a.scope_json),
    supplied = a.id === aid ? b.scope : b.companion?.scope
  check(canonical(scope) === canonical(supplied), 'forbidden')
  await checkWritePolicy(c.pool, p, scope.repo, role)
  const changes = codeChanges.parse(a.changes)
  check(!b.changes || canonical(b.changes) === canonical(changes), 'forbidden')
  const target = await writeTarget(c, c.pool, p, scope.repo, true)
  check(
    a.binding_hash === target &&
      fingerprint(scope, target, changes, a.diff_sha256) === a.proposal_sha256,
    'forbidden',
  )
  const prepared = await prepare(c, p, scope, changes)
  if (prepared.result.diff_sha256 !== a.diff_sha256) {
    await prepared.clean()
    check(false, 'conflict')
  }
  return { ...prepared, approval: a.id, proposal: a.proposal_sha256 }
}

export async function verifyAuthors(db: Db, p: string, approval: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM code_proposals x
      JOIN project_members m ON m.membership_id=x.requester_membership_id AND m.project_id=$1
      WHERE x.approval_id=$2 AND (x.requester_agent_id IS NULL OR EXISTS(
        SELECT FROM project_agents g JOIN agents a ON a.id=g.agent_id WHERE g.agent_id=x.requester_agent_id
          AND g.project_id=$1 AND g.enabled AND g.auth_version=x.agent_auth_version AND a.owner_id=m.user_id AND a.deleted_at IS NULL))`,
    [p, approval],
  )
  check(rowCount, 'forbidden')
}
