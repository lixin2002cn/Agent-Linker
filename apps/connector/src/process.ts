import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import type { StopProof } from '@linker/contracts'
import type { Inbox } from './inbox.ts'
import { stopWindowsTree, windowsProcesses, windowsTree } from './windows.ts'

export type Proc = { pid: number; ppid: number; pgid: number; state: string; stamp: string }
export function processes(): Proc[] {
  if (process.platform === 'win32') return windowsProcesses()
  const lines = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  })
    .trim()
    .split('\n')
  return lines.map((line) => {
    const [pid, ppid, pgid, state, ...start] = line.trim().split(/\s+/)
    if (![pid, ppid, pgid].every((value) => /^\d+$/.test(value)) || !start.length)
      throw Error('Cannot verify process list')
    return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), state, stamp: start.join(' ') }
  })
}
function signal(pid: number, sig: NodeJS.Signals | 0) {
  try {
    process.kill(pid, sig)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw e
  }
}
export class Supervisor {
  private sample?: { at: number; processes?: Proc[] }
  constructor(
    readonly inbox: Inbox,
    readonly graceMs = 5000,
  ) {}
  status() {
    return this.inbox.status().map((row) => {
      try {
        return { ...row, live_pids: this.observe(String(row.attempt_id), true).map((p) => p.pid) }
      } catch {
        return { ...row, live_pids: null, reason: 'process_identity_unverified' }
      }
    })
  }
  // Windows background watchers can share a CIM snapshot. Never reuse it for a stop.
  private background() {
    if (!this.sample || performance.now() - this.sample.at >= 2500) {
      this.sample = { at: performance.now() }
      try {
        this.sample.processes = processes()
      } finally {
        this.sample.at = performance.now()
      }
    }
    if (!this.sample.processes) throw Error('Windows process sampling unavailable')
    return this.sample.processes
  }
  observe(a: string, background = false) {
    const row = this.inbox.get(a)
    if (!row?.pgid) return []
    const all = background && process.platform === 'win32' ? this.background() : processes()
    const leader = all.find((p) => p.pid === row.pgid)
    if (!row.started_at && all.some((p) => p.pid === row.pgid || p.pgid === row.pgid))
      throw Error('Missing process identity')
    if (leader && row.started_at && leader.stamp !== row.started_at)
      throw Error('Process ID reused, stop needs reconciliation')
    const witnesses = new Map(
      this.inbox.db
        .prepare('SELECT pid,started_at FROM descendants WHERE attempt_id=?')
        .all(a)
        .map((r) => [Number(r.pid), String(r.started_at)]),
    )
    let live: Proc[]
    if (process.platform === 'win32') live = windowsTree(all, row.pgid, row.started_at, witnesses)
    else {
      if (all.some((p) => p.pid === process.pid && p.pgid === row.pgid))
        throw Error('Refusing to stop Connector group')
      if (
        !leader &&
        all.some((p) => p.pgid === row.pgid) &&
        !all.some((p) => p.pgid === row.pgid && witnesses.get(p.pid) === p.stamp)
      )
        throw Error('Unverified process group')
      const found = new Set<number>()
      for (const p of all) if (p.pgid === row.pgid || witnesses.get(p.pid) === p.stamp) found.add(p.pid)
      let size = -1
      while (size !== found.size) {
        size = found.size
        for (const p of all) if (found.has(p.ppid)) found.add(p.pid)
      }
      live = all.filter((p) => found.has(p.pid) && !p.state.startsWith('Z'))
    }
    for (const p of live)
      if (witnesses.get(p.pid) !== p.stamp)
        this.inbox.db.prepare('INSERT OR REPLACE INTO descendants VALUES(?,?,?)').run(a, p.pid, p.stamp)
    return live
  }
  async stop(a: string): Promise<StopProof> {
    const row = this.inbox.get(a)!
    const pgid = row.pgid
    const observed = new Set<number>()
    let sent: StopProof['signal'] = pgid ? 'already_exited' : 'never_started'
    if (pgid) {
      if (pgid <= 1 || pgid === process.pid) throw Error('Invalid process group')
      const start = performance.now()
      for (;;) {
        const live = this.observe(a)
        for (const p of live) observed.add(p.pid)
        if (process.platform === 'win32') {
          if (!live.length) break
          if (performance.now() - start > this.graceMs + 10000) throw Error('Stop not confirmed')
          stopWindowsTree(live)
          sent = 'SIGKILL'
          await delay(80)
          continue
        }
        // An independent signal-0 probe closes the race between ps and group exit.
        if (!live.length) {
          if (!signal(-pgid, 0)) break
          if (performance.now() - start > this.graceMs + 10000) throw Error('Stop not confirmed')
          await delay(80)
          continue
        }
        const elapsed = performance.now() - start
        if (elapsed > this.graceMs + 10000) throw Error('Stop not confirmed')
        const next: 'SIGKILL' | 'SIGTERM' =
          sent !== 'already_exited' && elapsed >= this.graceMs ? 'SIGKILL' : 'SIGTERM'
        if (next !== sent || next === 'SIGKILL') {
          if (live.some((p) => p.pgid === pgid)) signal(-pgid, next)
          for (const p of live) if (p.pgid !== pgid) signal(p.pid, next)
          sent = next
        }
        await delay(80)
      }
    }
    return {
      pgid,
      signal: sent,
      remaining: 0,
      checked_at: new Date().toISOString(),
      observed_pids: [...observed],
    }
  }
}
