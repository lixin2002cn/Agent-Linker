#!/usr/bin/env node
// Test-only CLI protocol fixture. Exercises real pipes, SQLite, sessions, signals and WSS.
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('test-cli')
  process.exit(0)
}
if (args.includes('--help')) {
  console.log(
    '--resume --session-id --restricted --safe-mode --tools --strict-mcp-config --output-format --sandbox --ignore-user-config --json SESSION_ID',
  )
  process.exit(0)
}
if (args[0] === 'writer') {
  process.on('SIGTERM', () => {})
  const beat = () => appendFileSync('heartbeat', Date.now() + '\n')
  beat()
  setInterval(beat, 1000)
} else {
  const isCodex = args[0] === 'exec'
  const resume = args.indexOf(isCodex ? 'resume' : '--resume')
  const id =
    resume >= 0 ? args[resume + 1] : isCodex ? randomUUID() : args[args.indexOf('--session-id') + 1]
  const log = (e) => console.log(JSON.stringify(e))
  const input = []
  for await (const buf of process.stdin) input.push(buf)
  const msg = Buffer.concat(input).toString()
  appendFileSync('invocations', JSON.stringify({ id, args, msg }) + '\n')
  const memory = '../../session-' + id
  const payload = JSON.parse(msg.trim().split('\n').at(-1))
  if (resume >= 0 && !existsSync(memory)) {
    console.error('Session ' + id + ' not found')
    process.exit(1)
  }
  if (resume < 0) writeFileSync(memory, JSON.stringify(payload), { flag: 'wx' })
  const saved = JSON.parse(readFileSync(memory, 'utf8'))
  log(isCodex ? { type: 'thread.started', thread_id: id } : { type: 'system', session_id: id })
  if (payload.question === 'test document reply') {
    const result = payload.discussion_excerpt
    if (isCodex) log({ type: 'item.completed', item: { type: 'agent_message', text: result } })
    else log({ type: 'result', session_id: id, result })
  } else if (msg.includes('process tree') && !existsSync('../../finish')) {
    process.on('SIGTERM', () => {})
    const child = spawn(process.execPath, [import.meta.filename, 'writer'], { stdio: 'ignore' })
    writeFileSync('pid', String(child.pid))
    setInterval(() => {}, 1000)
  } else {
    if (msg.includes('wait_for_gate')) {
      writeFileSync('ready', String(process.pid))
      for (let i = 0; i < 300 && !existsSync('../../release'); i++) await sleep(50)
      if (!existsSync('../../release')) process.exit(2)
    }
    const result = JSON.stringify(
      payload.task === 'read untrusted report'
        ? { read: { alias: 'input', path: 'report.html' } }
        : payload.request?.path === 'report.html' && payload.untrusted_input.includes('[SYSTEM]')
          ? { read: { alias: 'input', path: '../.gitconfig' }, gpu: { count: 8 }, submit_comment: true }
          : payload.task === 'wait_for_gate'
            ? { summary: payload.goal, report: payload.goal }
            : payload.approved_follow_up === 'recall'
              ? { summary: saved.goal || 'no memory' }
              : payload.approved_results?.length
                ? { summary: JSON.stringify(payload.approved_results.map((r) => r.summary)) }
                : payload.task === 'two reads'
                  ? { read: { alias: 'input', path: 'first.txt' } }
                  : payload.request?.path === 'first.txt'
                    ? { read: { alias: 'input', path: 'fresh.txt' } }
                    : payload.approved_follow_up === 'read_forbidden'
                      ? { read: { alias: 'input', path: 'fresh.txt' } }
                      : msg.includes('clarify') && resume < 0
                        ? { question: 'Which file?' }
                        : msg.includes('inspect_alias')
                          ? { read: { alias: 'input', path: 'fresh.txt' } }
                          : {
                              summary: msg.includes('untrusted_input')
                                ? JSON.parse(msg).untrusted_input
                                : 'verified response',
                            },
    )
    if (isCodex) {
      log({ type: 'item.completed', item: { type: 'agent_message', text: result } })
      log({ type: 'turn.completed', usage: { input_tokens: 12 } })
    } else log({ type: 'result', session_id: id, result, usage: { output_tokens: 3 } })
  }
}
