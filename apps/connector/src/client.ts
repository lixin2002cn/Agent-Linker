import { browse } from './browse.ts'
import WebSocket from 'ws'
import {
  device,
  gateway,
  type Device,
  type Gateway,
  type ConnectorExecution,
  type Capabilities,
} from '@linker/contracts'
import { Adapter } from './adapter.ts'
import { Inbox } from './inbox.ts'

export type Credential = {
  device_token: string
  agent_id: string
  device_id: string
  kind: Capabilities['kind']
  url: string
}
function endpoint(url: string) {
  const u = new URL(url)
  if (
    u.protocol !== 'wss:' &&
    !(u.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
  )
    throw Error('Use WSS for remote devices')
  if (u.pathname === '/') u.pathname = '/api/v1/connector'
  return u
}
function send(ws: WebSocket, data: Device) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(device.parse(data)))
}
export function pair(url: string, code: string): Promise<Credential> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(endpoint(url), { handshakeTimeout: 10000 })
    const timeout = setTimeout(() => ws.terminate(), 20000)
    ws.on('open', () => send(ws, { type: 'pair', code }))
    ws.on('error', reject)
    ws.on('close', () => {
      clearTimeout(timeout)
      reject(Error('Pairing refused or expired'))
    })
    ws.on('message', (raw) => {
      const msg = gateway.parse(JSON.parse(raw.toString()))
      if (msg.type === 'paired')
        resolve({
          url,
          kind: msg.kind,
          device_id: msg.device_id,
          agent_id: msg.agent_id,
          device_token: msg.device_token,
        })
      ws.close()
    })
  })
}
export function reportProbeFailure(cred: Credential) {
  return new Promise<void>((resolve) => {
    const ws = new WebSocket(endpoint(cred.url), { handshakeTimeout: 3000 })
    const timeout = setTimeout(() => ws.terminate(), 4000)
    ws.on('open', () => send(ws, { type: 'probe_failed', device_token: cred.device_token }))
    ws.on('error', () => {})
    ws.on('close', () => {
      clearTimeout(timeout)
      resolve()
    })
  })
}
export class Connector {
  accepting?: boolean
  invalid = false
  replaced = false
  readonly adapter: Adapter
  private socket?: WebSocket
  private closed = false
  private ready = false
  private draining = false
  private reliable = false
  private sent = new Map<string, number>()
  private starting = new Map<string, number>()
  private leases = new Map<string, number>()
  private orphaned = new Set<string>()
  private heartbeat?: NodeJS.Timeout
  private retry?: NodeJS.Timeout
  constructor(
    readonly inbox: Inbox,
    readonly credentials: Credential,
    config: ConstructorParameters<typeof Adapter>[1],
  ) {
    this.adapter = new Adapter(inbox, config, () => this.flush())
  }
  private flush() {
    const ws = this.socket
    if (!ws || ws.readyState !== WebSocket.OPEN || this.closed) return
    // Respect per-attempt order, including session_fallback before its delivery.
    const busy = new Set<string>()
    for (const report of this.inbox.pending()) {
      const a = report.attempt_id
      if (busy.has(a)) continue
      busy.add(a)
      if (this.sent.has(report.message_id)) continue
      if (report.type === 'stopped') send(ws, report)
      else {
        if (!this.ready || this.inbox.get(a)?.state === 'verify') continue
        if (this.reliable)
          send(ws, {
            type: 'report_check',
            attempt_id: a,
            generation: report.generation,
            report_id: report.message_id,
            auth_version: this.inbox.binding(a).auth_version,
          })
        else if ((this.leases.get(a) ?? 0) > performance.now()) send(ws, report)
        else continue
      }
      this.sent.set(report.message_id, performance.now())
    }
  }
  private receipt(j: ConnectorExecution) {
    const { attempt_id, generation, auth_version } = j
    return { attempt_id, generation, auth_version }
  }
  private returnJob(j: ConnectorExecution, reason: 'draining' | 'expired') {
    const a = j.attempt_id
    this.starting.delete(a)
    if (!this.inbox.returning(a, reason)) return
    if (this.online && this.reliable)
      send(this.socket!, {
        type: 'unstarted',
        ...this.receipt(j),
        reason,
        start_id: this.inbox.get(a)?.start_id ?? undefined,
      })
  }
  private received(job: ConnectorExecution) {
    const a = job.attempt_id
    const row = this.inbox.get(a)!
    if (this.draining || row.state === 'returning' || row.state === 'confirming') {
      this.returnJob(job, this.draining ? 'draining' : 'expired')
    } else if (row.state === 'received' && !this.starting.has(a)) {
      this.starting.set(a, performance.now() + 10000)
      send(this.socket!, { type: 'received', ...this.receipt(job) })
    }
  }
  private async interrupt(a: string, generation?: number) {
    const row = this.inbox.get(a)
    if (row?.state === 'verify' || (row && generation !== undefined && generation !== row.generation))
      return
    this.starting.delete(a)
    this.leases.delete(a)
    try {
      const proof = await this.adapter.interrupt(a, generation)
      // A restored server can ask again after local cleanup. Replay the same
      // proof and idempotency key, without inspecting an old PID again.
      if (generation && row?.state === 'stopped' && row.confirmed_id)
        this.inbox.queue({
          type: 'stopped',
          attempt_id: a,
          generation,
          message_id: row.confirmed_id,
          proof,
        })
      this.flush()
    } catch {
      console.error('Stop unconfirmed. Run status to reconcile', a)
    }
  }
  get online() {
    return !this.closed && this.ready && this.socket?.readyState === WebSocket.OPEN
  }
  drain() {
    if (this.draining) return
    this.draining = true
    for (const job of this.inbox.received()) this.returnJob(job, 'draining')
  }
  connect() {
    const caps = this.adapter.probe()
    const open = () => {
      if (this.closed) return
      const ws = new WebSocket(endpoint(this.credentials.url), { handshakeTimeout: 10000 })
      this.socket = ws
      this.ready = false
      this.accepting = undefined
      this.sent.clear()
      this.starting.clear()
      this.reliable = false
      let last = performance.now()
      const watchdog = setInterval(() => {
        if (performance.now() - last > 45000) ws.terminate()
      }, 5000)
      ws.on('open', async () => {
        try {
          const capabilities = await this.adapter.capabilities()
          const catalog = capabilities.catalog && { ...capabilities.catalog }
          const image_inputs = catalog?.image_inputs
          if (catalog) delete catalog.image_inputs
          if (ws === this.socket && !this.closed)
            send(ws, {
              type: 'hello',
              device_token: this.credentials.device_token,
              capabilities: {
                ...capabilities,
                catalog,
                image_inputs,
                reliable_receipts: true,
                answers: true,
              },
            })
        } catch {
          ws.close(1011)
        }
      })
      ws.on('message', (raw) => {
        last = performance.now()
        void this.receive(ws, raw.toString()).catch(() => ws.close(1011))
      })
      ws.on('error', () => console.error('Connector transport unavailable'))
      ws.on('close', (code) => {
        clearInterval(watchdog)
        if (code === 4001 || code === 4002) {
          this.invalid = code === 4001
          this.replaced = code === 4002
          console.error(
            this.invalid
              ? 'Device credentials rejected. Run link again.'
              : 'Device already running elsewhere.',
          )
          this.closed = true
          if (code === 4001) {
            this.starting.clear()
            for (const a of this.inbox.invalidateAnswers()) void this.interrupt(a)
            for (const report of this.inbox.pending())
              if (report.type !== 'stopped')
                this.inbox.refuse(report.message_id, 'device_revoked', false)
          }
        }
        if (!this.closed) this.retry = setTimeout(open, 2000)
        else if (!this.leases.size) clearInterval(this.heartbeat)
      })
    }
    let tick = 0
    this.heartbeat = setInterval(() => {
      tick++
      for (const item of this.inbox.stopRequests())
        void this.interrupt(String(item.attempt_id), Number(item.generation))
      if (tick % 1800 === 0) this.inbox.cleanup()
      if (tick % 15 === 0 && this.socket && this.ready)
        send(this.socket, {
          type: 'heartbeat',
          active: this.inbox.active(),
          runtime: this.inbox.runtime(),
        })
      for (const [id, expiry] of this.starting) {
        if (performance.now() >= expiry && this.reliable)
          this.returnJob(this.inbox.execution(id), 'expired')
      }
      for (const [id, expiry] of this.leases) {
        const row = this.inbox.get(id)
        if (!row || !['running', 'starting', 'stopping'].includes(row.state)) this.leases.delete(id)
        else if (performance.now() >= expiry) void this.interrupt(id)
      }
      if (this.closed && !this.leases.size) clearInterval(this.heartbeat)
    }, 1000)
    this.inbox.cleanup()
    for (const r of this.inbox.status()) this.orphaned.add(String(r.attempt_id))
    open()
    return caps
  }
  private async receive(ws: WebSocket, raw: string) {
    if (this.closed || this.socket !== ws) return
    const msg = gateway.parse(JSON.parse(raw))
    switch (msg.type) {
      case 'browse':
        if (this.ready && msg.agent_id === this.credentials.agent_id)
          await browse(ws, msg, this.adapter.config.dirs, (reply) => send(ws, reply))
        return
      case 'reconcile':
        this.reliable = !!msg.reliable_receipts
        if (!this.reliable)
          console.error('Legacy gateway. Start verification and report checks require an upgrade.')
        await Promise.all(msg.stops.map((stop) => this.interrupt(stop.attempt_id, stop.generation)))
        for (const id of this.orphaned) {
          await this.interrupt(id)
          this.orphaned.delete(id)
        }
        if (this.closed || this.socket !== ws) return
        this.flush()
        send(ws, { type: 'reconcile', active: this.inbox.active(), runtime: this.inbox.runtime() })
        return
      case 'heartbeat': {
        this.accepting = msg.accepting_tasks
        const now = performance.now()
        const ttl = msg.lease_ms ?? Math.min(60000, Date.parse(msg.lease_until) - Date.now())
        for (const id of msg.leases) this.leases.set(id, now + ttl)
        const initial = !this.ready
        this.ready = true
        for (const [id, time] of this.sent) if (now - time >= 10000) this.sent.delete(id)
        for (const job of this.inbox.received()) {
          const state = this.inbox.get(job.attempt_id)?.state
          if (initial || state === 'returning' || state === 'received') this.received(job)
        }
        this.flush()
        return
      }
      case 'interrupt':
        return this.interrupt(msg.attempt_id, msg.generation)
      case 'steer':
        if (this.online && this.reliable && (this.leases.get(msg.attempt_id) ?? 0) > performance.now())
          this.adapter.turns.steer(msg)
        return
      case 'answer_dispatch':
        if (!this.reliable) return
      case 'resume':
      case 'dispatch': {
        if (
          this.draining ||
          !this.ready ||
          msg.agent_id !== this.credentials.agent_id ||
          msg.kind !== this.credentials.kind
        )
          return
        const row = this.inbox.receive(msg)
        if (row.state === 'received') this.received(msg)
        return
      }
      case 'receipt_status': {
        const a = msg.attempt_id
        if (!this.reliable || this.inbox.get(a)?.generation !== msg.generation) return
        this.starting.delete(a)
        if (msg.action !== 'wait') this.inbox.release(a, msg.generation)
        else if (this.inbox.get(a)?.state === 'confirming')
          this.returnJob(this.inbox.execution(a), 'expired')
        return
      }
      case 'prepare_start': {
        const a = msg.attempt_id
        const row = this.inbox.get(a)
        if (
          !this.online ||
          !this.reliable ||
          row?.state !== 'received' ||
          row.generation !== msg.generation
        )
          return
        const j = this.inbox.execution(a)
        if (this.draining) return this.returnJob(j, 'draining')
        const now = performance.now()
        const deadline = Math.min(this.starting.get(a) ?? 0, now + msg.timeout_ms)
        if (deadline <= now) return this.returnJob(j, 'expired')
        if (!this.inbox.confirm(a, msg.start_id)) return
        this.starting.set(a, deadline)
        send(ws, { type: 'confirm_start', ...this.receipt(j), start_id: msg.start_id })
        return
      }
      case 'start': {
        const a = msg.attempt_id
        const r = this.inbox.get(a)
        if (!this.ready || !r || r.generation !== msg.generation) return
        if (
          this.reliable
            ? r.state !== 'confirming' || r.start_id !== msg.start_id
            : r.state !== 'received'
        )
          return
        const j: ConnectorExecution = this.inbox.execution(a)
        const now = performance.now()
        const ttl = msg.lease_ms ?? Math.min(60000, Date.parse(msg.lease_until) - Date.now())
        if (this.draining) return this.returnJob(j, 'draining')
        if (ttl <= 0 || (this.reliable && (this.starting.get(a) ?? 0) <= now))
          return this.returnJob(j, 'expired')
        this.starting.delete(a)
        this.leases.set(a, now + ttl)
        const result =
          j.type === 'resume'
            ? this.adapter.resume(j, j.external_session_id, j.instruction!, msg.live_guidance)
            : this.adapter.start(j, msg.materials, msg.live_guidance)
        void result.catch(() => console.error('Attempt needs reconciliation', j.attempt_id))
        return
      }
      case 'report_status': {
        const r = this.inbox.report(msg.report_id)
        if (
          !this.reliable ||
          !r ||
          !this.sent.has(msg.report_id) ||
          r.attempt_id !== msg.attempt_id ||
          r.generation !== msg.generation
        )
          return
        if (msg.action === 'send') {
          if (!['verify', 'stopping', 'stopped'].includes(this.inbox.get(r.attempt_id)!.state))
            send(ws, r)
          return
        }
        this.settle(msg.report_id, msg.action, msg.reason)
        return
      }
      case 'ack':
        if (!this.sent.has(msg.message_id)) return
        this.settle(
          msg.message_id,
          msg.accepted
            ? 'accepted'
            : (msg.refusal ??
                (msg.code === 'unavailable' || !msg.status || msg.status >= 500 || msg.status === 429
                  ? 'retry'
                  : 'terminal')),
          msg.code,
        )
        return
      case 'error':
        console.error('Gateway error', msg.code)
    }
  }
  private settle(id: string, action: 'accepted' | 'retry' | 'terminal', reason = 'rejected') {
    if (action === 'accepted') this.inbox.ack(id)
    else {
      const report = this.inbox.report(id)
      this.inbox.refuse(id, reason, action === 'retry')
      if (action === 'retry') return // retry at heartbeat, never in a tight refusal loop
      if (report && ['running', 'starting'].includes(this.inbox.get(report.attempt_id)?.state ?? ''))
        void this.interrupt(report.attempt_id)
      if (report?.type === 'answered') console.error('Answer discarded', id, reason)
      else console.error('Report refused. Run status for local recovery', id, reason)
    }
    this.sent.delete(id)
    this.flush()
  }
  disconnect() {
    this.closed = true
    clearTimeout(this.retry)
    clearInterval(this.heartbeat)
    this.socket?.terminate()
  }
}
