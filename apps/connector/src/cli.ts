import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import { alias, id, modelId } from '@linker/contracts'
import { Connector, pair, reportProbeFailure, type Credential } from './client.ts'
import { linkDevice } from './link.ts'
import { Inbox } from './inbox.ts'
import { Supervisor } from './process.ts'
import { Adapter } from './adapter.ts'
import { control } from './control.ts'
import { directory } from './directory.ts'

const root = process.env.AGENT_LINKER_HOME || join(homedir(), '.agent-linker')
// A menu refresh must never open the inbox, take a lock or start a Connector.
if (process.argv[2] === 'directory') {
  let result
  try {
    const { values } = parseArgs({ args: process.argv.slice(3), options: { home: { type: 'string' } } })
    result = await directory(root, values.home)
  } catch {
    result = { sources: [], revoked: [], unavailable: 1 }
    process.exitCode = 1
  }
  // The launcher reads from a pipe or file. Flush large directories before exit.
  await new Promise<void>((done) => process.stdout.write(JSON.stringify(result) + '\n', () => done()))
  process.exit()
}

const {
  values: v,
  positionals: [verb],
} = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: 'string' },
    agent: { type: 'string' },
    code: { type: 'string' },
    home: { type: 'string' },
    bin: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    dirs: { type: 'string' },
    slots: { type: 'string' },
    'slot-limit': { type: 'string' },
    attempt: { type: 'string' },
    generation: { type: 'string' },
    message: { type: 'string' },
    out: { type: 'string' },
    'control-stdin': { type: 'boolean' },
  },
})
if (
  !['link', 'pair', 'connect', 'status', 'probe', 'reconcile', 'export-report', 'stop-attempt'].includes(
    verb,
  )
)
  throw Error(
    'agent-linker directory [--home path] | link --url <origin> --agent <uuid> | pair | connect | status | stop-attempt --attempt <uuid> --generation <n> | reconcile --attempt <uuid> | export-report --message <uuid> --out <file> | probe [--home path] [--dirs file] [--bin executable] [--model id] [--effort low|medium|high]',
  )
// Validate local preferences before creating a device directory or exchanging a pairing code.
const model = modelId.optional().parse(v.model)
const effort = z.enum(['low', 'medium', 'high']).optional().parse(v.effort)
const agent = v.agent && id.parse(v.agent).toLowerCase()
const home = resolve(v.home || (agent ? join(root, 'devices', agent) : root))
const file = join(home, 'device.json')
const inbox = new Inbox(home)
// The same pairing can be launched from the terminal, menu bar or tray.
// An independent SQLite writer lock survives reconnects, releases on process
// exit (including crashes) and leaves the inbox readable by status tools.
if (verb === 'link' || verb === 'connect' || verb === 'pair' || verb === 'reconcile') {
  const lock = new DatabaseSync(join(home, 'runtime.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
  } catch (error) {
    lock.close()
    if ((error as { errcode?: number }).errcode === 5)
      throw Error('Connector already running for this Agent. Stop it before switching launchers.')
    throw error
  }
  process.once('exit', () => lock.close())
}
if (v['control-stdin'] && verb !== 'link' && verb !== 'connect')
  throw Error('Control requires link or connect')
const tray = v['control-stdin'] ? control(inbox) : undefined
function save(credential: Credential, replace = false) {
  const tmp = replace ? file + '.' + crypto.randomUUID() : file
  writeFileSync(tmp, JSON.stringify(credential), { mode: 0o600, flag: 'wx', flush: true })
  if (replace) renameSync(tmp, file)
  console.log('Paired', credential.agent_id, credential.device_id)
}
let linked: Credential | undefined
if (verb === 'link') {
  if (!v.url || !agent || v.code) throw Error('Use link --url <origin> --agent <uuid>')
  const existing: Credential | undefined = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : undefined
  try {
    linked = await linkDevice(v.url, agent, existing, tray?.signal, () => {
      for (const j of inbox.received()) inbox.release(j.attempt_id, j.generation)
      for (const r of inbox.pending()) inbox.refuse(r.message_id, 'device_revoked', false)
      if (
        inbox.status().length ||
        inbox.received().length ||
        inbox.unresolved().length ||
        inbox.ownerReports().some((r) => !r.exported)
      )
        throw Error(
          'Pending device recovery. Run status before pairing. Export local results and reconcile outstanding attempts.',
        )
    })
  } catch (error) {
    if (!tray?.signal.aborted) throw error
  }
  if (linked && linked !== existing) save(linked, !!existing)
  if (!tray) console.log('按 Ctrl+C 停止 Connector。下次运行同一命令即可重连。')
}
if (verb === 'pair' || (verb === 'connect' && v.code)) {
  if (!v.url || !v.code) throw Error('Pairing requires --url and --code')
  if (existsSync(file)) throw Error('Already paired. Use a separate --home for each device.')
  save(await pair(v.url, v.code))
}
if (verb === 'export-report') {
  const message = id.parse(v.message)
  const body = inbox.ownerReport(message)
  if (!body || !v.out) throw Error('Specify a local report and a new output file')
  writeFileSync(v.out, body, { flag: 'wx', mode: 0o600 })
  inbox.db.prepare('INSERT OR IGNORE INTO owner_exports VALUES(?)').run(message)
}
if (verb === 'stop-attempt') {
  if (!inbox.requestStop(id.parse(v.attempt), z.coerce.number().int().positive().parse(v.generation)))
    throw Error('No matching active attempt in this inbox')
  console.log('Stop requested. Check status for verified completion.')
}
if (verb === 'reconcile') {
  const a = id.parse(v.attempt)
  const row = inbox.get(a)
  if (!row || !['verify', 'starting', 'running', 'stopping'].includes(row.state))
    throw Error('Choose an attempt marked for verification in status')
  const kind = inbox.binding(a).kind
  const adapter = new Adapter(inbox, { kind, slots: 1, dirs: {}, executable: '' })
  await adapter.interrupt(a, row.generation)
  console.log('Verified stop saved. Connect to return the stop receipt.')
}
if (verb === 'status') {
  console.log(
    JSON.stringify(
      {
        paired: existsSync(file),
        attempts: new Supervisor(inbox).status(),
        activity: inbox
          .activities()
          .map((r) => ({
            ...r,
            action: 'stop-attempt --attempt ' + r.attempt_id + ' --generation ' + r.generation,
          })),
        receipts: inbox.receipts(),
        verify: inbox
          .unresolved()
          .map((row) => ({ ...row, action: 'reconcile --attempt ' + row.attempt_id })),
        owner_reports: inbox.ownerReports().map((row) => ({
          ...row,
          action: 'export-report --message ' + row.message_id + ' --out <file>',
        })),
        unacknowledged: inbox.pending().length,
      },
      null,
      2,
    ),
  )
}
if (tray?.signal.aborted) {
  tray.close()
  inbox.close()
} else if (verb === 'link' || verb === 'connect' || verb === 'probe') {
  const credentials: Credential = linked ?? JSON.parse(readFileSync(file, 'utf8'))
  const { kind } = credentials
  const dirs = v.dirs
    ? z
        .record(alias, z.string().min(1))
        .parse(JSON.parse(readFileSync(v.dirs, 'utf8').replace(/^\uFEFF/, '')))
    : {}
  const config = {
    kind,
    executable:
      v.bin ||
      process.env[kind.toUpperCase() + '_BIN'] ||
      (kind === 'antigravity' ? process.env.AGY_BIN || 'agy' : kind),
    model,
    effort,
    dirs,
    slotLimit: z.coerce
      .number()
      .int()
      .min(1)
      .max(8)
      .parse(v['slot-limit'] ?? 8),
    slots: z.coerce
      .number()
      .int()
      .min(1)
      .max(8)
      .parse(v.slots || 1),
  }
  if (verb === 'probe') console.log(new Adapter(inbox, config).probe())
  else {
    const client = new Connector(inbox, credentials, config)
    let caps
    try {
      caps = client.connect()
    } catch (error) {
      await reportProbeFailure(credentials).catch(() => {})
      throw error
    }
    if (tray) tray.attach(client)
    else console.log('Connecting', caps)
    let closing = false
    const shutdown = async () => {
      if (closing) return
      closing = true
      tray?.close()
      client.drain()
      await Promise.allSettled(inbox.status().map((r) => client.adapter.interrupt(String(r.attempt_id))))
      const until = performance.now() + 3000
      while (client.online && performance.now() < until && inbox.receipts().length) await delay(50)
      client.disconnect()
      inbox.close()
    }
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown)
  }
}
if (verb !== 'connect' && verb !== 'link') inbox.close()
