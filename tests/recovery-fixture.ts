import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Fixture } from './harness.ts'

const run = promisify(execFile)

export function nativeRecovery(f: Fixture, sources?: string) {
  const db = f.pool.options
  assert.equal(db.host, '127.0.0.1')
  assert(db.port && db.password && db.database)
  // Don't inherit PGHOSTADDR, PGSERVICE or any production backup settings.
  const env = {
    PATH: process.env.PATH,
    TMPDIR: f.root,
    BACKUP_MODE: 'native',
    PGDATABASE: db.database,
    PGHOST: db.host,
    PGPORT: String(db.port),
    PGUSER: 'postgres',
    PGPASSWORD: String(db.password),
    JOBS_DIR: f.ops.jobsDir,
    EVIDENCE_DIR: f.evidenceDir,
    BACKUP_RETENTION_DAYS: '45',
    BACKUP_SOURCES_FILE: sources,
  }
  const root = join(f.root, 'offline')
  const backup = async () => (await run('sh', ['scripts/backup.sh', root], { env })).stdout.trim()
  const verify = async (ok: boolean, ...args: string[]) => {
    const result = await run('sh', ['scripts/verify.sh', ...args], { env }).then(
      (x) => ({ success: true, ...x }),
      (e) => ({ success: false, stdout: e.stdout as string, stderr: e.stderr as string }),
    )
    assert.equal(result.success, ok, result.stdout + result.stderr)
    return JSON.parse(result.stdout)
  }
  return { db, env, root, backup, verify }
}
