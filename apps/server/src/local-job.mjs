// Detached guardian. Keeps the real exit record and enforces wall time across API restarts.
// No credentials or arbitrary command strings are inherited from the server.
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync, renameSync, openSync, closeSync } from 'node:fs'
const [id, script, scope] = process.argv.slice(2)
const params = JSON.parse(scope)
function save(name, data) {
  writeFileSync(name + '.tmp', JSON.stringify({ id, ...data }), { mode: 0o600, flush: true })
  renameSync(name + '.tmp', name)
}
const log = openSync('job.log', 'wx', 0o600)
const child = spawn(
  script,
  [
    params.code_ref,
    params.config_hash,
    params.queue,
    params.gpu_type,
    String(params.gpu_count),
    String(params.max_minutes),
  ],
  {
    detached: true,
    stdio: ['ignore', log, log],
    env: {
      PATH: process.env.PATH,
      LANG: 'C.UTF-8',
      LINKER_JOB_ID: id,
      CUDA_VISIBLE_DEVICES: Array.from({ length: params.gpu_count }, (_, n) => n).join(','),
    },
  },
)
closeSync(log)
const pgid = child.pid
let exit
child.once('error', () => {
  if (!pgid)
    save('exit.json', {
      pgid: null,
      state: 'FAILED',
      launch_failed: true,
      remaining: 0,
      checked_at: new Date().toISOString(),
    })
})
child.once('exit', (code, signal) => {
  exit = { code, signal }
})
if (pgid > 1) {
  save('identity.json', { pgid })
  const until = Date.now() + params.max_minutes * 60000
  let stop = 0
  let sent = null
  function signal(sig) {
    try {
      process.kill(-pgid, sig)
      return true
    } catch (e) {
      if (e.code === 'ESRCH') return false
      throw e
    }
  }
  function requestStop() {
    if (!stop) stop = Date.now()
  }
  process.on('SIGTERM', requestStop)
  process.on('SIGINT', requestStop)
  const tick = setInterval(() => {
    const now = Date.now()
    if (existsSync('stop') || now >= until) requestStop()
    if (exit && !signal(0)) {
      clearInterval(tick)
      save('exit.json', {
        pgid,
        ...exit,
        remaining: 0,
        stop_signal: sent,
        checked_at: new Date().toISOString(),
        state: stop ? 'CANCELLED' : exit.code === 0 ? 'COMPLETED' : 'FAILED',
      })
      return
    }
    if (stop) {
      const sig = now - stop >= 1800 ? 'SIGKILL' : 'SIGTERM'
      if (sent !== sig || sig === 'SIGKILL') {
        signal(sig)
        sent = sig
      }
    }
  }, 100)
}
