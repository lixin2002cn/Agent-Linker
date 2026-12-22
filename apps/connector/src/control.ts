import { createInterface } from 'node:readline'
import type { Connector } from './client.ts'
import type { Inbox } from './inbox.ts'

// Opt-in, local pipe for a parent tray. Never expose a network control endpoint or
// include credentials, filesystem paths, messages or session identifiers in status.
export function control(inbox: Inbox) {
  const lines = createInterface({ input: process.stdin, terminal: false })
  const pairing = new AbortController()
  let client: Connector | undefined
  let closed = false
  let draining = false
  let deadline = 0
  const timer = setInterval(tick, 3000)

  function close() {
    if (closed) return
    closed = true
    clearInterval(timer)
    lines.close()
    // A paused Windows/named pipe may keep the event loop alive until the
    // parent also closes its end. Release our reader after an accepted stop.
    process.stdin.destroy()
  }
  function tick() {
    if (closed) return
    if (draining) return stop(true)
    console.log(
      'LINKER_STATUS ' +
        JSON.stringify({
          online: client?.online ?? false,
          ...inbox.counts(),
          kind: client?.credentials.kind,
          accepting: client?.accepting,
          invalid: client?.invalid,
          replaced: client?.replaced,
          ...inbox.runtime(),
          received: inbox.received().length,
          attempts: inbox.activities(),
        }),
    )
  }
  function stop(eof: boolean) {
    if (closed) return
    const { active, pending } = inbox.counts()
    if (client && (active || pending)) {
      if (!eof && (!inbox.received().length || inbox.status().length || pending)) {
        console.log('LINKER_BUSY')
        return
      }
      if (!draining) {
        draining = true
        deadline = performance.now() + 15000
        client.drain()
      }
      // A lost connection leaves durable returns and reports to reconcile next launch.
      if (inbox.status().length || performance.now() < deadline) return
    }
    close()
    if (!client) pairing.abort()
    else {
      client.disconnect()
      inbox.close()
    }
  }

  lines.on('line', (line) => {
    if (line.trim() === 'stop') stop(false)
    const match = /^interrupt ([a-f\d-]{36}) ([1-9]\d{0,8})$/i.exec(line.trim())
    if (match && client) inbox.requestStop(match[1].toLowerCase(), Number(match[2]))
  })
  lines.on('close', () => stop(true))
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
    stop(true)
  })
  return {
    signal: pairing.signal,
    attach(value: Connector) {
      client = value
      tick()
    },
    close,
  }
}
