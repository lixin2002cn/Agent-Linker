import { join } from 'node:path'
import { writeFileSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { Connector, pair } from '../apps/connector/src/client.ts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import type { Fixture, Session } from './harness.ts'
import assert from 'node:assert/strict'

// Real launcher, model capability discovery, stdin, image files and receipts.
// The local executable records exactly what a model CLI can read.
export async function materialDevice(f: Fixture, user: Session, p: string) {
  const { id } = await user.post('/me/agents', { name: 'Reader', kind: 'codex' })
  await user.post(p + '/agents', { agent_id: id })
  const { code } = await user.post('/me/agents/' + id + '/pair-code')
  const cred = await pair(f.base.replace('http:', 'ws:'), code)
  const executable = join(f.root, 'material-cli.mjs')
  const inspection = join(f.root, 'material-cli.json')
  const prior = process.env.CODEX_HOME
  process.env.CODEX_HOME = f.root
  writeFileSync(
    join(f.root, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: 'reader', visibility: 'list', is_default: true, input_modalities: ['text', 'image'] },
      ],
    }),
    { mode: 0o600 },
  )
  writeFileSync(
    executable,
    `#!/usr/bin/env node
import {writeFileSync,readFileSync} from 'node:fs'
const args=process.argv
if(args.includes('--version')) console.log('material-cli 1')
else if(args.includes('--help')) console.log('--sandbox --ignore-user-config --json --model --image SESSION_ID')
else {
 let input=''
 for await (const chunk of process.stdin) input+=chunk
 const paths=args.flatMap((v,i)=>v==='--image'?[args[i+1]]:[])
 const images=paths.map(path=>readFileSync(path).toString('base64'))
 writeFileSync(${JSON.stringify(inspection)},JSON.stringify({input,paths,images}))
 const send=obj=>console.log(JSON.stringify(obj))
 send({type:'thread.started',thread_id:crypto.randomUUID()})
 send({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({summary:'核对完成',report:'已复核'})}})
 send({type:'turn.completed'})
}
`,
    { mode: 0o700 },
  )
  const inbox = new Inbox(join(f.root, 'material-inbox'))
  const connector = new Connector(inbox, cred, {
    kind: 'codex',
    executable,
    slots: 1,
    dirs: {},
    model: 'reader',
  })
  connector.connect()
  for (let i = 0; i < 100 && !connector.online; i++) await delay(50)
  assert(connector.online)
  for (const action of ['allow', 'add']) {
    const { revision } = (await user.get(p + '/room')).agents.find((a: { id: string }) => a.id === id)
    await user.post(p + '/room/agents/' + id, { action, revision })
  }
  return {
    id,
    inbox,
    inspect: () =>
      JSON.parse(readFileSync(inspection, 'utf8')) as {
        input: string
        images: string[]
        paths: string[]
      },
    stop: async () => {
      connector.disconnect()
      await delay(100)
      inbox.close()
      if (prior) process.env.CODEX_HOME = prior
      else delete process.env.CODEX_HOME
    },
  }
}
