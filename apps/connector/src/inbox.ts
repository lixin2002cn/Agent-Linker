import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync, lstatSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  id,
  job,
  execution,
  type ConnectorRuntime,
  type Report,
  type ConnectorExecution,
  type StopProof,
} from '@linker/contracts'

export type Local = {
  attempt_id: string
  job_json: string | null
  generation: number
  state:
    | 'received'
    | 'confirming'
    | 'returning'
    | 'starting'
    | 'running'
    | 'finished'
    | 'stopping'
    | 'verify'
    | 'stopped'
    | 'failed'
  external_session_id: string | null
  pgid: number | null
  tmp_dir: string
  proof_json: string | null
  started_at: string | null
  start_id: string | null
  reason: string | null
  confirmed_at: number | null
  confirmed_id: string | null
  activity_at: number | null
  stop_local: number | null
  binding_json: string | null
}
type Binding = Pick<ConnectorExecution, 'agent_id' | 'auth_version' | 'kind' | 'generation'> & {
  task_id?: string
  project_id?: string
  answer?: boolean
}
function binding(j: ConnectorExecution): Binding {
  const { agent_id, auth_version, kind, generation } = j
  return {
    agent_id,
    auth_version,
    kind,
    generation,
    ...(j.type === 'answer_dispatch'
      ? { answer: true }
      : { project_id: j.project_id, task_id: j.task_id }),
  }
}
export class Inbox {
  readonly db: DatabaseSync
  constructor(readonly home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const path = join(home, 'inbox.sqlite')
    this.db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    this.db
      .exec(`PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA secure_delete=ON;
   CREATE TABLE IF NOT EXISTS inbox(attempt_id TEXT PRIMARY KEY,generation INTEGER NOT NULL,job_json TEXT,
   state TEXT NOT NULL,external_session_id TEXT,pgid INTEGER,tmp_dir TEXT NOT NULL,proof_json TEXT,started_at TEXT);
   CREATE TABLE IF NOT EXISTS outbox(message_id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS descendants(attempt_id TEXT,pid INTEGER,started_at TEXT,PRIMARY KEY(attempt_id,pid));
   CREATE TABLE IF NOT EXISTS owner_reports(message_id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL,reason TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS owner_exports(message_id TEXT PRIMARY KEY);`)
    // A legacy row without a pending report is not evidence of an accepted ack.
    this.transaction(() => {
      const columns = new Set(
        this.db
          .prepare('PRAGMA table_info(inbox)')
          .all()
          .map((r) => r.name),
      )
      for (const name of [
        'start_id',
        'reason',
        'binding_json',
        'confirmed_at',
        'confirmed_id',
        'activity_at',
        'stop_local',
      ])
        if (!columns.has(name))
          this.db.exec(
            'ALTER TABLE inbox ADD COLUMN ' +
              name +
              (['confirmed_at', 'activity_at', 'stop_local'].includes(name) ? ' INTEGER' : ' TEXT'),
          )
      // Previous builds could retain a rejected private reply as an exportable
      // task result. An answer has no owner-export path.
      this.db.exec("DELETE FROM owner_reports WHERE kind='answered'")
      for (const row of this.db
        .prepare(
          `SELECT attempt_id,state FROM inbox WHERE state IN ('finished','failed','stopped','stopping','verify')
         AND json_extract(CASE WHEN json_valid(job_json) THEN job_json END,'$.type')='answer_dispatch'`,
        )
        .all())
        this.clearAnswer(
          String(row.attempt_id),
          ['stopping', 'stopped', 'verify'].includes(String(row.state)),
        )
    })
  }
  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  close() {
    this.db.close()
  }
  get(a: string) {
    return this.db.prepare('SELECT * FROM inbox WHERE attempt_id=?').get(a) as Local | undefined
  }
  job(a: string) {
    return job.parse(this.execution(a))
  }
  execution(a: string) {
    return execution.parse(JSON.parse(this.get(a)!.job_json!))
  }
  binding(a: string): Binding {
    const row = this.get(a)!
    return row.binding_json ? JSON.parse(row.binding_json) : binding(this.execution(a))
  }
  receive(job: ConnectorExecution) {
    execution.parse(job)
    this.db
      .prepare(
        "INSERT OR IGNORE INTO inbox(attempt_id,generation,job_json,state,tmp_dir) VALUES(?,?,?,'received',?)",
      )
      .run(job.attempt_id, job.generation, JSON.stringify(job), join(this.home, 'tmp', job.attempt_id))
    const row = this.get(job.attempt_id)!
    if (
      row.generation !== job.generation ||
      (row.job_json !== null && row.job_json !== JSON.stringify(job))
    )
      throw Error('Attempt does not match inbox')
    return row
  }
  confirm(a: string, startId: string) {
    return !!this.db
      .prepare(
        "UPDATE inbox SET state='confirming',start_id=?,reason=NULL WHERE attempt_id=? AND state='received'",
      )
      .run(startId, a).changes
  }
  returning(a: string, reason: 'draining' | 'expired') {
    return !!this.db
      .prepare(
        "UPDATE inbox SET state='returning', reason=? WHERE attempt_id=? AND state IN ('received','confirming','returning')",
      )
      .run(reason, a).changes
  }
  release(a: string, generation: number) {
    this.db
      .prepare(
        `DELETE FROM inbox WHERE attempt_id=? AND generation=? AND state IN ('received','confirming','returning')
      AND pgid IS NULL AND external_session_id IS NULL AND NOT EXISTS (SELECT 1 FROM outbox WHERE attempt_id=inbox.attempt_id)
      AND NOT EXISTS (SELECT 1 FROM owner_reports WHERE attempt_id=inbox.attempt_id)`,
      )
      .run(a, generation)
  }
  begin(a: string) {
    return (
      this.db
        .prepare(
          "UPDATE inbox SET state='starting',activity_at=?,reason=NULL WHERE attempt_id=? AND state IN ('received','confirming')",
        )
        .run(Date.now(), a).changes === 1
    )
  }
  spawned(a: string, pid: number, stamp: string | null) {
    this.db
      .prepare(
        "UPDATE inbox SET state='running',pgid=?,started_at=? WHERE attempt_id=? AND state IN ('starting','running')",
      )
      .run(pid, stamp, a)
  }
  hasSession(sid: string) {
    return !!this.db.prepare('SELECT 1 FROM inbox WHERE external_session_id=? LIMIT 1').get(sid)
  }
  session(a: string, sid: string) {
    this.db.prepare('UPDATE inbox SET external_session_id=? WHERE attempt_id=?').run(sid, a)
  }
  touch(a: string) {
    this.db
      .prepare("UPDATE inbox SET activity_at=? WHERE attempt_id=? AND state='running'")
      .run(Date.now(), a)
  }
  requestStop(a: string, generation: number) {
    return !!this.db
      .prepare(
        "UPDATE inbox SET stop_local=1 WHERE attempt_id=? AND generation=? AND state IN ('starting','running')",
      )
      .run(a, generation).changes
  }
  stopRequests() {
    return this.db
      .prepare(
        "SELECT attempt_id,generation FROM inbox WHERE state IN ('starting','running') AND stop_local=1",
      )
      .all()
  }
  activities(now = Date.now()) {
    return this.db
      .prepare(
        "SELECT attempt_id,generation,state,activity_at FROM inbox WHERE state IN ('starting','running','stopping')",
      )
      .all()
      .map((r) => {
        const idle_seconds = Math.max(0, Math.floor((now - Number(r.activity_at ?? now)) / 1000))
        return {
          attempt_id: String(r.attempt_id),
          generation: Number(r.generation),
          stopping: r.state === 'stopping',
          idle_seconds,
          stalled: r.state !== 'stopping' && idle_seconds >= 300,
        }
      })
  }
  runtime(): ConnectorRuntime {
    const work = this.activities()
    const verify = this.unresolved().length
    const owner_reports = this.ownerReports().length
    const { pending } = this.counts()
    const stopping = work.filter((r) => r.stopping).length
    const stalled = work.filter((r) => r.stalled).length
    const failed =
      this.db.prepare('SELECT state FROM inbox ORDER BY rowid DESC LIMIT 1').get()?.state === 'failed'
    return {
      verify,
      owner_reports,
      pending,
      stalled,
      stopping,
      reason: verify
        ? 'unverified'
        : stalled
          ? 'stalled'
          : owner_reports || pending
            ? 'pending_report'
            : failed
              ? 'cli_failed'
              : null,
    }
  }
  verify(a: string, reason: string) {
    this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE inbox SET state='verify',reason=? WHERE attempt_id=? AND state IN ('starting','running','stopping','verify')`,
        )
        .run(reason, a)
      if (result.changes) this.clearAnswer(a, true)
    })
  }
  stopping(a: string, g: number) {
    this.transaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO inbox(attempt_id,generation,state,tmp_dir) VALUES(?,?,'stopping','')
   ON CONFLICT(attempt_id) DO UPDATE SET state='stopping',activity_at=?,stop_local=NULL,confirmed_at=NULL,confirmed_id=NULL,reason=NULL WHERE generation=excluded.generation AND state<>'stopped'`,
        )
        .run(a, g, Date.now())
      // A process needing manual verification must not retain a revoked reply.
      if (result.changes) this.clearAnswer(a, true)
    })
  }
  private clearAnswer(a: string, discard = false) {
    const row = this.get(a)
    if (!row || (!row.job_json && !row.binding_json)) return false
    const job = row.job_json ? JSON.parse(row.job_json) : undefined
    if (job && job.type !== 'answer_dispatch') return false
    const meta = job ? binding(job) : this.binding(a)
    if (!meta.answer) return false
    if (discard) this.db.prepare("DELETE FROM outbox WHERE attempt_id=? AND kind<>'stopped'").run(a)
    this.db.prepare("DELETE FROM owner_reports WHERE attempt_id=? AND kind<>'stopped'").run(a)
    this.db
      .prepare('UPDATE inbox SET job_json=NULL,binding_json=? WHERE attempt_id=?')
      .run(JSON.stringify(meta), a)
    if (['finished', 'failed', 'stopped'].includes(row.state) && row.tmp_dir) {
      const root = join(this.home, 'tmp'),
        path = join(root, a)
      try {
        const parent = lstatSync(root, { throwIfNoEntry: false })
        if (id.safeParse(a).success && row.tmp_dir === path && (!parent || parent.isDirectory())) {
          rmSync(path, { force: true, recursive: true })
          this.db.prepare("UPDATE inbox SET tmp_dir='' WHERE attempt_id=?").run(a)
        }
      } catch {
        /* Retry after the OS releases handles in cleanup(). */
      }
    }
    return true
  }
  invalidateAnswers() {
    const active: string[] = []
    this.transaction(() => {
      for (const row of this.db
        .prepare(
          `SELECT attempt_id,state FROM inbox WHERE
         json_extract(CASE WHEN json_valid(job_json) THEN job_json END,'$.type')='answer_dispatch' OR
          json_extract(binding_json,'$.answer')=1`,
        )
        .all()) {
        const a = String(row.attempt_id)
        this.clearAnswer(a, true)
        if (['received', 'confirming', 'returning'].includes(String(row.state)))
          this.db.prepare("UPDATE inbox SET state='failed' WHERE attempt_id=?").run(a)
        else if (['starting', 'running'].includes(String(row.state))) active.push(a)
      }
    })
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return active
  }
  private archive(a: string, reason: string) {
    if (!this.clearAnswer(a))
      this.db
        .prepare(
          `INSERT INTO owner_reports SELECT *,? FROM outbox WHERE attempt_id=? AND
          (kind IN ('delivery','question') OR (kind='progress' AND json_extract(body,'$.event')='failed'))`,
        )
        .run(reason, a)
    this.db.prepare("DELETE FROM outbox WHERE attempt_id=? AND kind<>'stopped'").run(a)
  }
  queue(report: Report) {
    this.transaction(() => {
      const a = report.attempt_id
      const row = this.get(a)
      if (!row || row.generation !== report.generation) throw Error('Wrong attempt')
      if (report.type === 'stopped') {
        this.db
          .prepare(
            "UPDATE inbox SET state='stopped',proof_json=?,confirmed_at=NULL,confirmed_id=NULL WHERE attempt_id=?",
          )
          .run(JSON.stringify(report.proof), a)
        this.archive(a, 'stopped')
      } else if (report.type !== 'progress' || report.event === 'failed') {
        this.db
          .prepare('UPDATE inbox SET state=?,confirmed_at=NULL,confirmed_id=NULL WHERE attempt_id=?')
          .run(report.type === 'progress' ? 'failed' : 'finished', a)
        if (report.type === 'answered' || report.type === 'progress') this.clearAnswer(a)
      }
      this.db
        .prepare('INSERT OR IGNORE INTO outbox VALUES(?,?,?,?)')
        .run(report.message_id, a, report.type, JSON.stringify(report))
    })
  }
  pending() {
    return this.db
      .prepare("SELECT body FROM outbox ORDER BY kind='stopped' DESC,rowid")
      .all()
      .map((r) => JSON.parse(String(r.body)) as Report)
  }
  report(id: string) {
    const row = this.db.prepare('SELECT body FROM outbox WHERE message_id=?').get(id)
    return row ? (JSON.parse(String(row.body)) as Report) : undefined
  }
  ack(id: string) {
    this.transaction(() => {
      const r = this.report(id)
      if (!r) return
      this.db.prepare('DELETE FROM outbox WHERE message_id=?').run(id)
      if (r.type !== 'progress' || r.event === 'failed')
        this.db
          .prepare('UPDATE inbox SET confirmed_at=?,confirmed_id=?,reason=NULL WHERE attempt_id=?')
          .run(Date.now(), id, r.attempt_id)
    })
  }
  refuse(id: string, reason: string, retry: boolean) {
    this.transaction(() => {
      const r = this.report(id)
      if (!r) return
      this.db.prepare('UPDATE inbox SET reason=? WHERE attempt_id=?').run(reason, r.attempt_id)
      if (retry) return
      if (r.type === 'stopped') {
        this.db
          .prepare('INSERT INTO owner_reports SELECT *,? FROM outbox WHERE message_id=?')
          .run(reason, id)
        this.db.prepare('DELETE FROM outbox WHERE message_id=?').run(id)
      } else this.archive(r.attempt_id, reason)
    })
    if (!retry) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }
  ownerReports() {
    return this.db
      .prepare(
        'SELECT message_id,attempt_id,generation,kind,owner_reports.reason, EXiSTS(SELECT 1 FROM owner_exports e WHERE e.message_id=owner_reports.message_id) exported FROM owner_reports JOIN inbox USING(attempt_id)',
      )
      .all()
  }
  ownerReport(message: string) {
    return this.db.prepare('SELECT body FROM owner_reports WHERE message_id=?').get(message)?.body as
      string | undefined
  }
  active() {
    return this.db
      .prepare(
        `SELECT attempt_id FROM inbox WHERE state IN ('starting','running','stopping') OR
           (state IN ('finished','failed') AND EXISTS(SELECT 1 FROM outbox WHERE attempt_id=inbox.attempt_id))`,
      )
      .all()
      .map((r) => String(r.attempt_id))
  }
  received() {
    return this.db
      .prepare("SELECT attempt_id FROM inbox WHERE state IN ('received','confirming','returning')")
      .all()
      .map((r) => this.execution(String(r.attempt_id)))
  }
  status() {
    return this.db
      .prepare(
        "SELECT attempt_id,generation,state,activity_at,external_session_id,pgid,tmp_dir FROM inbox WHERE state IN ('starting','running','stopping')",
      )
      .all()
  }
  unresolved() {
    return this.db
      .prepare("SELECT attempt_id,generation,pgid,state,reason FROM inbox WHERE state='verify'")
      .all()
  }
  receipts() {
    return this.db
      .prepare(
        `SELECT attempt_id,generation,state,reason FROM inbox WHERE state IN ('received','confirming','returning')
      OR EXISTS (SELECT 1 FROM outbox WHERE attempt_id=inbox.attempt_id)`,
      )
      .all()
  }
  counts() {
    return this.db
      .prepare(
        `SELECT (SELECT count(*) FROM inbox WHERE state NOT IN ('finished','failed','stopped','verify')) active,
                (SELECT count(*) FROM outbox) pending`,
      )
      .get() as { active: number; pending: number }
  }
  proof(a: string) {
    const s = this.get(a)?.proof_json
    return s ? (JSON.parse(s) as StopProof) : null
  }
  cleanup(now = Date.now()) {
    // Preserve the session binding for precise resume, never a prompt or CLI history.
    const root = join(this.home, 'tmp')
    let cleaned = false
    this.transaction(() => {
      for (const row of this.db
        .prepare(
          `SELECT attempt_id FROM inbox WHERE state IN ('finished','failed','stopped')
          AND tmp_dir<>'' AND json_extract(binding_json,'$.answer')=1`,
        )
        .all())
        cleaned = this.clearAnswer(String(row.attempt_id)) || cleaned
      const rows = this.db
        .prepare(
          `SELECT attempt_id,tmp_dir FROM inbox WHERE confirmed_at<=? AND job_json IS NOT NULL
        AND state IN ('finished','failed','stopped') AND NOT EXISTS (SELECT 1 FROM outbox WHERE attempt_id=inbox.attempt_id)
        AND NOT EXISTS (SELECT 1 FROM owner_reports WHERE attempt_id=inbox.attempt_id)`,
        )
        .all(now - 23 * 3600000)
      for (const row of rows) {
        const a = String(row.attempt_id)
        const path = join(root, a)
        if (!id.safeParse(a).success || path !== row.tmp_dir) continue
        const meta = this.binding(a)
        try {
          const parent = lstatSync(root, { throwIfNoEntry: false })
          if (parent && !parent.isDirectory()) continue
          rmSync(path, { force: true, recursive: true })
        } catch {
          continue
        }
        this.db
          .prepare(
            "UPDATE inbox SET job_json=NULL,tmp_dir='',start_id=NULL,binding_json=? WHERE attempt_id=?",
          )
          .run(JSON.stringify(meta), a)
        this.db.prepare('DELETE FROM descendants WHERE attempt_id=?').run(a)
        cleaned = true
      }
    })
    if (cleaned) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }
}
