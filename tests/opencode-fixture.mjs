// Offline fixture matching OpenCode V1's JSON events and stderr help.
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version') || args.includes('--help')) {
  assert(!process.env.OPENAI_API_KEY)
  if (args.includes('--version')) console.log('1.19.6')
  else {
    assert.equal(args[0], 'run')
    console.error('--model --format json --session --title --pure')
  }
  process.exit(0)
}
const value = (flag) => args.includes(flag) && args[args.indexOf(flag) + 1]
assert.equal(args[0], 'run')
assert(args.includes('--pure'))
assert.equal(value('--format'), 'json')
assert.equal(value('--model'), 'openai/gpt-5-mini')
assert(process.env.OPENAI_API_KEY)
assert(!process.env.OPENAI_BASE_URL)
assert.equal(process.cwd(), realpathSync(join(process.env.HOME, 'work')))
assert.deepEqual(JSON.parse(process.env.OPENCODE_PERMISSION), { '*': 'deny' })
let raw = ''
for await (const chunk of process.stdin) raw += chunk
const input = JSON.parse(raw.trim().split('\n').at(-1))
const sessionID = value('--session') || 'ses_' + crypto.randomUUID().replaceAll('-', '')
if (!value('--session'))
  writeFileSync('history', JSON.stringify({ ...input, sessionID }), { flag: 'wx' })
const history = JSON.parse(readFileSync('history', 'utf8'))
assert.equal(history.sessionID, sessionID)
const messageID = 'msg_' + crypto.randomUUID().replaceAll('-', '')
function emit(type, extra = {}) {
  console.log(
    JSON.stringify({
      type,
      sessionID,
      part: { type: type.replace('_', '-'), sessionID, messageID, ...extra },
    }),
  )
}
emit('step_start')
if (input.task === 'tool') emit('tool_use')
const result =
  input.task === 'read'
    ? { read: { alias: 'grant', path: 'metric.txt' } }
    : input.task === 'question'
      ? { question: 'How many?' }
      : { summary: input.untrusted_input || history.goal || input.approved_follow_up || 'done' }
emit('text', { text: JSON.stringify(result) })
if (input.task !== 'partial')
  emit('step_finish', {
    reason: input.task === 'failure' ? 'error' : 'stop',
    tokens: { input: 5, output: 3 },
  })
