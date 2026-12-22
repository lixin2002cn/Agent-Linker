import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { Pool } from 'pg'
import assert from 'node:assert/strict'
import { fixture } from './harness.ts'
import { nativeRecovery } from './recovery-fixture.ts'
import { lab, waitFor } from './ops-fixture.ts'
import { hash } from '../apps/server/src/db.ts'

const run = promisify(execFile)
const f = await fixture(false, true)
const owner = await f.login('operator', 100)
const pid = (await owner.post('/projects', { name: '恢复演练', prefix: 'OPS' })).id
const labEnv = await lab(f, pid)
const { db, env, backup } = nativeRecovery(f)
const restored = new Pool({ ...db, password: db.password, database: 'restored' })
const path = '/projects/' + pid + '/tasks'
try {
  const report = await owner.post(path, { title: '核对快照', goal: '文件', dispatch: true })
  const reportPath = path + '/' + report.id
  const bytes = Buffer.from(crypto.randomUUID())
  await owner.post(
    reportPath + '/deliveries',
    {
      summary: '复核',
      generation: 1,
      files: [{ name: 'r.txt', content_base64: bytes.toString('base64') }],
    },
    report.version,
  )
  const task = await owner.post(path, {
    title: '集群作业',
    goal: '恢复后只核对',
    requires_gpu: true,
    dispatch: true,
  })
  const t = path + '/' + task.id
  const post = async (url: string, body: unknown) =>
    owner.post(t + url, body, (await owner.get(t)).version)
  const a = await post('/approvals', {
    kind: 'gpu',
    generation: 1,
    scope: {
      script_key: 'cluster',
      code_ref: labEnv.sha,
      config_hash: hash('config'),
      queue: 'lab',
      gpu_type: 'A100',
      gpu_count: 1,
      max_minutes: 60,
      expires_at: new Date(Date.now() + 86400000).toISOString(),
    },
  })
  const action = '/approvals/' + a.id
  await post(action + '/decide', { decision: 'approved' })
  await post(action + '/execute', { scope: a.scope_json, generation: 1 })
  const job = (await owner.get(t + '/operations'))[0]
  assert.equal(job.external_job_id, '31415')
  const folder = await backup()
  const evidence = join(folder, 'evidence')
  assert.equal(hash(await readFile(join(evidence, hash(bytes)))), hash(bytes))
  assert.equal((await stat(join(evidence, hash(bytes)))).mode & 0o777, 0o444)
  await f.pool.query('CREATE DATABASE restored')
  await run(
    'pg_restore',
    [
      '--no-owner',
      '--exit-on-error',
      '--single-transaction',
      '--dbname=restored',
      join(folder, 'linker.dump'),
    ],
    { env },
  )
  await f.restart(true, restored, evidence)
  assert.equal((await owner.get(t + '/operations'))[0].external_op_id, job.external_op_id)
  assert.equal((await owner.get(reportPath)).deliveries[0].evidence_manifest_json[0].sha256, hash(bytes))
  await owner.post(t + action + '/execute', { scope: a.scope_json, generation: 1 }, task.version, 503)
  await post('/cancel', {})
  await waitFor(
    () => owner.get(t),
    (x) => x.approvals[0].op_result_json.state === 'CG',
  )
  assert.equal((await owner.get(t)).stage, 'cancelling')
  await writeFile(join(labEnv.slurm, 'state'), 'END')
  const result = await waitFor(
    () => owner.get(t),
    (x) => x.stage === 'cancelled',
  )
  assert.equal((await labEnv.calls()).filter((x) => x[0] === 'sbatch').length, 1)
  console.log(
    (await run('pg_dump', ['--version'])).stdout.trim(),
    (await run('pg_restore', ['--version'])).stdout.trim(),
  )
  console.log(
    'Native backup + empty DB restore + SAFE_RECOVERY_MODE, 0444 SHA-256',
    hash(bytes),
    'job',
    job.external_op_id,
    'submissions before/after restore 1/0',
    'terminal',
    result.approvals[0].stop_confirmed_at,
    'closed',
    result.updated_at,
  )
} finally {
  labEnv.close()
  await f.close()
  if (f.context.pool !== restored) await restored.end()
}
