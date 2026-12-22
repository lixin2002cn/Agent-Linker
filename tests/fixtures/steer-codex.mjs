import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { mkdirSync, writeFileSync, existsSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const home = process.env.CODEX_HOME
if (args.includes('--version')) console.log('codex-cli 0.179.0')
else if (args.includes('--help'))
  console.log('--sandbox --ignore-user-config --json --model --config SESSION_ID')
else if (args.includes('--print-startup-config')) process.exit(0)
else if (args.includes('generate-ts')) {
  const schema = args.at(-1)
  mkdirSync(join(schema, 'v2'))
  writeFileSync(join(schema, 'ClientRequest.ts'), '"turn/steer"')
  writeFileSync(
    join(schema, 'v2/TurnSteerParams.ts'),
    'expectedTurnId: string, clientUserMessageId?: string | null',
  )
  writeFileSync(join(schema, 'v2/TurnSteerResponse.ts'), 'turnId: string')
  writeFileSync(join(schema, 'v2/ThreadItem.ts'), 'clientId:')
} else {
  assert.equal(args[0], 'app-server')
  const send = (msg) => console.log(JSON.stringify(msg))
  let threadId = crypto.randomUUID()
  const turnId = crypto.randomUUID()
  let ephemeral, message
  const item = (value) => send({ method: 'item/completed', params: { threadId, turnId, item: value } })
  const finish = (value) => {
    item({ type: 'agentMessage', text: JSON.stringify(value), phase: 'final_answer' })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params: p } = JSON.parse(line)
    const reply = (result) => send({ id, result })
    if (method === 'initialize') reply({})
    if (method === 'model/list') reply({ data: [] })
    if (method === 'thread/start' || method === 'thread/resume') {
      for (const flag of [
        'plugins',
        'hooks',
        'apps',
        'shell_tool',
        'unified_exec',
        'memories',
        'multi_agent',
        'image_generation',
        'goals',
        'view_image',
      ])
        assert.equal(args[args.indexOf(flag) - 1], '--disable')
      assert(args.includes('web_search="disabled"'))
      assert.equal(p.cwd, process.cwd())
      assert.equal(p.sandbox, 'read-only')
      assert.equal(p.approvalPolicy, 'never')
      assert.equal(home, process.env.HOME)
      assert(!existsSync(join(home, 'config.toml')))
      ephemeral = p.ephemeral
      if (method === 'thread/resume') {
        threadId = p.threadId
        assert(existsSync(join(home, 'sessions', threadId)))
      } else if (!ephemeral) {
        mkdirSync(join(home, 'sessions'), { recursive: true })
        writeFileSync(join(home, 'sessions', threadId), 'bound')
      }
      reply({
        thread: { id: threadId },
        cwd: p.cwd,
        approvalPolicy: 'never',
        sandbox: { type: 'readOnly', networkAccess: false },
      })
    }
    if (method === 'turn/start') {
      assert.equal(p.threadId, threadId)
      message = p.input[0].text
      reply({ turn: { id: turnId, status: 'inProgress' } })
      if (message.includes('no_steer')) finish({ answer: '68.33%' })
      if (message.includes('unsafe')) item({ type: 'commandExecution' })
      if (message.includes('untrusted_input')) finish({ summary: 'resumed', report: 'evidence' })
    }
    if (method === 'turn/interrupt') {
      assert.equal(p.threadId, threadId)
      assert.equal(p.turnId, turnId)
      reply({})
      send({
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'interrupted' } },
      })
      break
    }
    if (method === 'turn/steer') {
      assert.equal(p.threadId, threadId)
      assert.equal(p.expectedTurnId, turnId)
      assert.equal(p.clientUserMessageId, id)
      const correction = JSON.parse(p.input[0].text.split('\n').at(-1)).correction
      if (correction === 'wrong') {
        reply({ turnId: crypto.randomUUID() })
        continue
      }
      if (correction === 'refused') {
        send({ id, error: { code: -32600, message: 'wrong turn' } })
        continue
      }
      reply({ turnId })
      if (correction === 'unconfirmed') {
        finish({ answer: 'old' })
        continue
      }
      if (correction === 'wait') {
        appendFileSync(join(import.meta.dirname, 'received'), id + '\n')
        while (!existsSync(join(import.meta.dirname, 'release')))
          await new Promise((r) => setTimeout(r, 35))
      }
      item({ type: 'userMessage', clientId: id })
      if (correction === 'interim') continue
      if (correction === 'read') finish({ read: { alias: 'notes', path: 'a.txt' } })
      else finish(ephemeral ? { answer: '60.00%' } : { summary: '60.00%', report: 'macro accuracy' })
    }
  }
}
