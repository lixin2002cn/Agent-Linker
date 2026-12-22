import { execFile, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { constants } from 'node:fs'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import type { Approval, GpuScope } from '@linker/contracts'
import { check, type Context } from './db.ts'
import { template, stillAllowed } from './controls.ts'

const call = promisify(execFile)
type Job = Approval & { binding_hash: string }
export type Observation = {
  state: string
  job?: string
  pgid?: number
  proof?: Record<string, unknown>
}
const directory = (c: Context, a: Approval) => join(c.ops!.jobsDir, z.uuid().parse(a.external_op_id))
const name = (a: Approval) => 'al-' + a.external_op_id!.replaceAll('-', '')
const env = { PATH: process.env.PATH, LC_ALL: 'C', SLURM_CONF: process.env.SLURM_CONF }
async function slurm(c: Context, bin: 'sbatch' | 'sacct' | 'scancel' | 'squeue', args: string[]) {
  const command = c.ops?.slurmBin ? join(c.ops.slurmBin, bin) : bin
  const { stdout } = await call(command, args, {
    env,
    timeout: 10000,
    killSignal: 'SIGKILL',
    maxBuffer: 512 * 1024,
  })
  return stdout.trim()
}
export async function launch(c: Context, a: Job): Promise<Observation> {
  const s = a.scope_json as GpuScope
  const script = await template(c, a.project_id, s)
  check(script.binding === a.binding_hash && script.executor === a.executor_kind, 'forbidden')
  const dir = directory(c, a)
  await mkdir(c.ops!.jobsDir, { recursive: true, mode: 0o700 })
  await mkdir(dir, { mode: 0o700 })
  if (!c.ops!.gpu || !(await stillAllowed(c, a.id)))
    return { state: 'CANCELLED', proof: { never_submitted: true } }
  if (a.executor_kind === 'local') {
    const guard = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('./local-job.mjs', import.meta.url)),
        a.external_op_id!,
        script.path,
        JSON.stringify(s),
      ],
      { detached: true, stdio: 'ignore', env: { PATH: process.env.PATH }, cwd: dir },
    )
    await once(guard, 'spawn')
    guard.unref()
    return { state: 'STARTING', job: a.external_op_id! }
  }
  const response = await slurm(c, 'sbatch', [
    '--parsable',
    '--export=NONE',
    '--no-requeue',
    '--job-name=' + name(a),
    '--partition=' + s.queue,
    '--gres=gpu:' + s.gpu_type + ':' + s.gpu_count,
    '--time=' + s.max_minutes,
    '--chdir=' + dir,
    '--output=' + join(dir, 'job.log'),
    script.path,
    s.code_ref,
    s.config_hash,
    s.queue,
    s.gpu_type,
    String(s.gpu_count),
    String(s.max_minutes),
  ])
  const job = response.match(/^([1-9]\d*)(?:;[^;\s]+)?$/)?.[1]
  check(job, 'unavailable')
  return { state: 'SUBMITTED', job }
}
const live = z.object({ id: z.uuid(), pgid: z.number().int().min(2) })
const exited = z.looseObject({
  id: z.uuid(),
  pgid: z.number().int().min(2).nullable(),
  remaining: z.literal(0),
  state: z.enum(['COMPLETED', 'FAILED', 'CANCELLED']),
  checked_at: z.iso.datetime(),
})
async function read(dir: string, file: string) {
  try {
    return JSON.parse(await readFile(join(dir, file), 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}
async function local(c: Context, a: Job, retries = 2): Promise<Observation> {
  const dir = directory(c, a)
  if (a.stop_requested_at)
    await writeFile(join(dir, 'stop'), '', { mode: 0o600, flag: 'wx' }).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
  const receipt = await read(dir, 'exit.json')
  if (receipt) {
    const proof = exited.parse(receipt)
    check(proof.id === a.external_op_id && (!a.pgid || a.pgid === proof.pgid), 'conflict')
    if (proof.pgid) {
      check(Number.isInteger(proof.code) || typeof proof.signal === 'string', 'unavailable')
      try {
        process.kill(-proof.pgid, 0)
        return { state: 'STOPPING' }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
      }
    } else check(proof.launch_failed, 'unavailable')
    return { state: proof.state, job: proof.id, pgid: proof.pgid ?? undefined, proof }
  }
  const identity = await read(dir, 'identity.json')
  if (!identity && retries) {
    await delay(150)
    return local(c, a, retries - 1)
  }
  const info = live.parse(identity)
  check(info.id === a.external_op_id && (!a.pgid || info.pgid === a.pgid), 'conflict')
  // A fast script can exit between the guardian's identity and exit renames.
  // Wait for the signed-off exit file, never promote a missing process to a stop proof.
  try {
    process.kill(-info.pgid, 0)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH' || !retries) throw e
    await delay(150)
    return local(c, a, retries - 1)
  }
  return { state: a.stop_requested_at ? 'STOPPING' : 'RUNNING', job: info.id, pgid: info.pgid }
}
export async function poll(c: Context, a: Job): Promise<Observation> {
  if (a.executor_kind === 'local') return local(c, a)
  const label = name(a)
  // Search by the unique submission name even if sbatch timed out before returning its ID.
  const queue = await slurm(c, 'squeue', ['--noheader', '--me', '--format=%i|%j|%t'])
  const lines = queue ? queue.split('\n').map((x) => x.trim().split('|')) : []
  check(
    lines.every((cols) => cols.length === 3),
    'unavailable',
  )
  const rows = lines.filter(([job, n]) => n === label || job === a.external_job_id)
  if (rows.length) {
    check(rows.length === 1, 'conflict')
    const [job, n, state] = rows[0]
    check(
      /^[1-9]\d*$/.test(job) &&
        n === label &&
        (!a.external_job_id || a.external_job_id === job) &&
        /^[A-Z]+$/.test(state),
      'conflict',
    )
    if (a.stop_requested_at && !['CG', 'COMPLETING'].includes(state))
      await slurm(c, 'scancel', ['--me', job])
    return { state, job }
  }
  const filter = a.external_job_id ? ['--jobs=' + a.external_job_id] : []
  const started = new Date(new Date(a.used_at!).getTime() - 86400000).toISOString().slice(0, 10)
  const output = await slurm(c, 'sacct', [
    '--allocations',
    '--noheader',
    '--parsable2',
    ...filter,
    '--starttime=' + started,
    '--format=JobIDRaw,JobName%64,State%64,ExitCode,End',
  ])
  const accounting = output
    .split('\n')
    .map((x) => x.trim().split('|'))
    .filter(
      ([job, n]) =>
        /^[1-9]\d*$/.test(job) && n === label && (!a.external_job_id || job === a.external_job_id),
    )
  check(accounting.length === 1, 'unavailable')
  const [job, , status, exit_code, end] = accounting[0]
  const state = status.split(' ')[0]
  if (
    ![
      'COMPLETED',
      'FAILED',
      'CANCELLED',
      'TIMEOUT',
      'OUT_OF_MEMORY',
      'NODE_FAIL',
      'PREEMPTED',
      'BOOT_FAIL',
      'DEADLINE',
    ].includes(state)
  )
    return { job, state }
  check(/^\d+:\d+$/.test(exit_code) && end && end !== 'Unknown', 'unavailable')
  return {
    job,
    state,
    proof: {
      source: 'sacct',
      job_id: job,
      job_name: label,
      state,
      exit_code,
      end,
      checked_at: new Date().toISOString(),
    },
  }
}
export async function logTail(c: Context, a: Approval) {
  const file = await open(
    join(directory(c, a), 'job.log'),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => null)
  if (!file) return ''
  try {
    const stats = await file.stat()
    check(stats.isFile(), 'forbidden')
    const bytes = Buffer.alloc(Math.min(32768, stats.size))
    const { bytesRead } = await file.read(bytes, 0, bytes.length, stats.size - bytes.length)
    return bytes.subarray(0, bytesRead).toString('utf8')
  } finally {
    await file.close()
  }
}
