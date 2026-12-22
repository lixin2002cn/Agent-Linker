import type { Context } from './db.ts'
import { canAnswerDiscussion, replyDiscussion } from './discussion-answers.ts'
import { check, type Db } from './db.ts'

type Publisher = (db: Db, id: string, answer: string) => Promise<string>
let publishPrivate: Publisher | undefined
export function registerPrivatePublisher(publish: Publisher) {
  publishPrivate = publish
}

// The caller already holds the project row. Lock each intended recipient in ID
// order so a change in one participant aborts the complete send, never half of it.
async function enqueue(
  db: Db,
  p: string,
  room: string,
  message: string,
  aid: string,
  requester: string,
  personal: boolean,
  turn = 1,
) {
  const {
    rows: [a],
  } = await db.query(
    `SELECT a.id,a.device_id,g.auth_version,m.membership_id, w.room_start,
       a.name||' · @'||u.github_login AS label,rg.revision,rg.granted_after,rg.joined_after
     FROM agents a JOIN users u ON u.id=a.owner_id
     JOIN project_agents g ON g.agent_id=a.id AND g.project_id=$1 AND g.enabled
     JOIN project_members m ON m.project_id=g.project_id AND m.user_id=a.owner_id
     JOIN member_workspaces w ON w.membership_id=m.membership_id
     LEFT JOIN room_agents rg ON rg.project_id=g.project_id AND rg.agent_id=a.id
       AND rg.membership_id=m.membership_id AND rg.device_id=a.device_id AND rg.auth_version=g.auth_version
     WHERE a.id=$2 AND a.deleted_at IS NULL AND a.device_id IS NOT NULL AND a.mode='connector'
       AND a.capabilities_json->>'answers'='true' FOR UPDATE OF a`,
    [p, aid],
  )
  check(a, 'unavailable')
  check(personal ? a.membership_id === requester : a.joined_after != null, 'forbidden')
  const {
    rows: [q],
  } = await db.query(
    `SELECT seq::float8 seq,body,reply_to,mentions FROM chat_messages
     WHERE project_id=$1 AND room_id=$2 AND id=$3 AND author_membership_id=$4
       AND author_agent_id IS NULL AND deleted_at IS NULL`,
    [p, room, message, requester],
  )
  check(q, 'not_found')
  const floor = personal ? 0 : Math.max(+a.room_start, +a.granted_after, +a.joined_after)
  check(q.seq > floor, 'forbidden')
  if (!personal)
    check(
      q.mentions.some((m: { type: string; id: string }) => m.type === 'agent' && m.id === aid),
      'forbidden',
    )
  // Everyone who can see the public result must be able to see every input.
  // This includes a person who joined after the requester or the agent.
  const {
    rows: [audience],
  } = await db.query(
    `SELECT max(room_start)::float8 boundary,bool_or(m.membership_id=$2) present
      FROM member_workspaces w JOIN project_members m USING(project_id,membership_id) WHERE w.project_id=$1`,
    [p, requester],
  )
  check(audience.present, 'forbidden')
  const lower = personal ? 0 : Math.max(floor, audience.boundary)
  check(q.seq > lower, 'forbidden')
  // A direct quote can be older than the recent history window. Reserve its
  // budget first and label it separately so replies can identify the referent.
  let explicit = ''
  if (q.reply_to) {
    const parent = (
      await db.query(
        `SELECT author_label,body FROM chat_messages
      WHERE project_id=$1 AND room_id=$2 AND seq>$3 AND seq<$4 AND id=$5 AND deleted_at IS NULL`,
        [p, room, lower, q.seq, q.reply_to],
      )
    ).rows[0]
    check(parent, 'forbidden')
    explicit = JSON.stringify({ reply_to: { author: parent.author_label, message: parent.body } })
    check(explicit.length <= 63000)
  }
  const { rows: previous } = await db.query(
    `SELECT id,seq::float8 seq,author_label,body FROM chat_messages
      WHERE project_id=$1 AND room_id=$2 AND seq>$3 AND seq<$4 AND deleted_at IS NULL
        AND id IS DISTINCT FROM $5 ORDER BY seq DESC LIMIT 24`,
    [p, room, lower, q.seq, q.reply_to],
  )
  const chosen: string[] = explicit ? [explicit] : []
  let left = 48000 - explicit.length
  let earliest = q.seq
  for (const msg of previous) {
    const line = JSON.stringify({ author: msg.author_label, message: msg.body })
    if (line.length + 1 > left) break
    chosen.unshift(line)
    left -= line.length + 1
    earliest = msg.seq
  }
  await db.query(
    `INSERT INTO answer_runs(project_id,room_id,message_id,agent_id,requester_membership_id,owner_membership_id,
        device_id,auth_version,access_revision,cutoff,context_start,question,context,author_label,turn,quoted_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      p,
      room,
      message,
      aid,
      requester,
      a.membership_id,
      a.device_id,
      a.auth_version,
      personal ? requester : a.revision,
      q.seq,
      Math.max(earliest - 1, lower),
      q.body,
      chosen.join('\n'),
      a.label,
      turn,
      q.reply_to,
    ],
  )
}
export async function enqueuePrivateAnswer(
  db: Db,
  p: string,
  room: string,
  messageId: string,
  agentId: string,
  membershipId: string,
  turn = 1,
) {
  await enqueue(db, p, room, messageId, agentId, membershipId, true, turn)
}
export async function enqueueGroupAnswers(
  db: Db,
  p: string,
  room: string,
  messageId: string,
  targets: string[],
  membershipId: string,
  turn = 1,
) {
  check(new Set(targets).size === targets.length)
  for (const id of [...targets].sort())
    await enqueue(db, p, room, messageId, id, membershipId, false, turn)
}
export async function answerAllowed(db: Db, id: string, c?: Context) {
  const origin = (await db.query('SELECT origin FROM answer_runs WHERE id=$1', [id])).rows[0]?.origin
  if (origin !== 'chat') return canAnswerDiscussion(c, db, id)
  const {
    rows: [a],
  } = await db.query(
    `SELECT x.room_id,x.project_id,x.requester_membership_id,x.agent_id,x.access_revision,
      x.access_revision=x.requester_membership_id AND x.requester_membership_id=x.owner_membership_id personal,
      r.id IS NOT NULL AND g.revision IS NOT NULL AND g.joined_after IS NOT NULL AND
      greatest(g.joined_after,g.granted_after,w.room_start,mw.room_start)<=x.context_start
      AND NOT EXISTS (SELECT FROM member_workspaces w2 JOIN project_members pm USING(project_id,membership_id)
        WHERE w2.project_id=x.project_id AND w2.room_start>x.context_start) AS allowed
     FROM answer_runs x
     JOIN projects p ON p.id=x.project_id AND p.archived_at IS NULL
     JOIN agents a ON a.id=x.agent_id AND a.device_id=x.device_id AND a.deleted_at IS NULL
     JOIN project_agents pa ON pa.project_id=x.project_id AND pa.agent_id=a.id AND pa.auth_version=x.auth_version AND pa.enabled
     JOIN project_members m ON m.project_id=x.project_id AND m.membership_id=x.owner_membership_id AND m.user_id=a.owner_id
     JOIN member_workspaces w ON w.membership_id=m.membership_id
     JOIN project_members req ON req.project_id=x.project_id AND req.membership_id=x.requester_membership_id
     JOIN member_workspaces mw ON mw.membership_id=req.membership_id
     JOIN chat_messages msg ON msg.project_id=x.project_id AND msg.room_id=x.room_id AND msg.id=x.message_id
       AND msg.author_membership_id=req.membership_id AND msg.seq=x.cutoff AND msg.deleted_at IS NULL
     LEFT JOIN project_rooms r ON r.project_id=x.project_id AND r.id=x.room_id
     LEFT JOIN room_agents g ON g.agent_id=x.agent_id AND g.project_id=x.project_id AND g.revision=x.access_revision
       AND g.auth_version=x.auth_version AND g.device_id=x.device_id AND g.membership_id=x.owner_membership_id
     WHERE x.id=$1 AND x.status IN ('queued','running') AND x.stop_requested_at IS NULL AND x.cutoff>x.context_start`,
    [id],
  )
  if (!a) return false
  if (!a.personal) return !!a.allowed
  return (
    !!publishPrivate &&
    !!(
      await db.query(
        'SELECT FROM private_threads WHERE id=$1 AND project_id=$2 AND membership_id=$3 AND agent_id=$4',
        [a.room_id, a.project_id, a.requester_membership_id, a.agent_id],
      )
    ).rowCount
  )
}
export async function publishAnswer(db: Db, id: string, answer: string, c?: Context) {
  check(answer.trim() && answer.length <= 16000)
  check(await answerAllowed(db, id, c), 'forbidden')
  const {
    rows: [x],
  } = await db.query("SELECT * FROM answer_runs WHERE id=$1 AND status='running' FOR UPDATE", [id])
  check(x, 'conflict')
  if (x.origin !== 'chat') return replyDiscussion(db, x, answer)
  if (x.access_revision === x.requester_membership_id) {
    check(publishPrivate, 'unavailable')
    return publishPrivate(db, id, answer)
  }
  const message = await db.query(
    `WITH next AS (UPDATE project_rooms SET last_seq=last_seq+1 WHERE project_id=$1 AND id=$2 RETURNING last_seq)
      INSERT INTO chat_messages(project_id,room_id,seq,author_membership_id,author_agent_id,author_label,body,reply_to)
      SELECT $1,$2,last_seq,$3,$4,$5,$6,$7 FROM next RETURNING id`,
    [x.project_id, x.room_id, x.owner_membership_id, x.agent_id, x.author_label, answer, x.message_id],
  )
  check(message.rowCount, 'conflict')
  await db.query(
    "INSERT INTO task_events(project_id,event_type,actor_agent_id,actor_user_id) SELECT $1,'room.changed',id,owner_id FROM agents WHERE id=$2",
    [x.project_id, x.agent_id],
  )
  return message.rows[0].id as string
}
