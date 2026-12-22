// Offline Gemini stream and session fixture. No network, API key, or client installation required.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('gemini-fixture')
  process.exit(0)
}
if (args.includes('--help')) {
  console.log(
    '--prompt --policy --resume --session-id --output-format stream-json --extensions --allowed-mcp-server-names',
  )
  process.exit(0)
}
const arg = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
const id = arg('--resume') || arg('--session-id')
const home = process.env.GEMINI_CLI_HOME
assert.equal(basename(home), id)
assert.equal(process.env.HOME, home)
assert.equal(process.env.GEMINI_API_KEY, 'test-only')
assert.equal(process.env.OPENAI_API_KEY, undefined)
assert.equal(arg('--output-format'), 'stream-json')
assert.ok(arg('--prompt'))
assert.ok(!args.includes('--yolo'))
assert.match(readFileSync(arg('--policy'), 'utf8'), /toolName = "\*"\ndecision = "deny"/)
assert.equal(JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'))).hooksConfig.enabled, false)
let body = ''
for await (const chunk of process.stdin) body += chunk
assert.ok(!body.includes('@'))
const payload = JSON.parse(body.trim().split('\n').at(-1))
if (!arg('--resume')) writeFileSync('history', JSON.stringify(payload), { flag: 'wx' })
const history = JSON.parse(readFileSync('history'))
const emit = (event) => console.log(JSON.stringify(event))
emit({ type: 'init', session_id: payload.task === 'wrong-id' ? crypto.randomUUID() : id })
emit({ type: 'message', role: 'user', content: body })
if (payload.task === 'wait') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 500)'], { stdio: 'ignore' })
  writeFileSync('child', String(child.pid))
  setInterval(() => {}, 500)
}
const value =
  payload.task === 'read'
    ? { read: { alias: 'grant', path: 'metric.txt' } }
    : { summary: payload.untrusted_input || history.goal || payload.approved_follow_up }
const message = JSON.stringify(value)
for (const content of [message.slice(0, 3), message.slice(3)])
  emit({ type: 'message', role: 'assistant', content, delta: true })
if (payload.task === 'tool') emit({ type: 'tool_use', tool_name: 'read_file' })
if (payload.task !== 'partial')
  emit({
    type: 'result',
    status: payload.task === 'failure' ? 'error' : 'success',
    stats: { input_tokens: 8, output_tokens: 3, tool_calls: 0 },
  })
