import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectorKind } from '@linker/contracts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { Adapter } from '../apps/connector/src/adapter.ts'

const dir = mkdtempSync(join(tmpdir(), 'linker-probe-'))
const inbox = new Inbox(dir)
try {
  const requested = process.argv.slice(2)
  for (const client of requested.length ? requested : ['codex', 'claude']) {
    const kind = connectorKind.parse(client)
    const adapter = new Adapter(inbox, {
      kind,
      executable:
        process.env[kind.toUpperCase() + '_BIN'] ||
        (kind === 'antigravity' ? process.env.AGY_BIN || 'agy' : kind),
      slots: 1,
      dirs: {},
    })
    console.log(JSON.stringify(adapter.probe()))
  }
} finally {
  inbox.close()
  rmSync(dir, { recursive: true })
}
