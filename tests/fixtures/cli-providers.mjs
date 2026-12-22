// Emulate Pi's JSONL and agy's stream-json. No credential or network access.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const arg = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
const emit = (event) => console.log(JSON.stringify(event))
function checkPolicy() {
  const settings = JSON.parse(arg('--settings'))
  assert.equal(settings.toolPermission, 'strict')
  assert.equal(settings.modelProvider, 'gemini')
  for (const tool of [
    'read_file',
    'write_file',
    'read_url',
    'execute_url',
    'download_url',
    'command',
    'mcp',
  ])
    assert(settings.permissions.deny.includes(tool + '(*)'))
}

export async function simulate(kind) {
  const pi = kind === 'pi'
  if (args.includes('--version')) {
    console.log(kind + '-fixture')
    return
  }
  if (args.includes('--help') || args.includes('help')) {
    assert.equal(process.env.GEMINI_API_KEY, undefined)
    if (pi)
      console.log(
        '--mode json --print --no-tools --no-extensions --no-context-files --no-mcp --exclude-tools --session --session-id --session-dir --agent-dir --no-themes --no-skills --no-approve --no-prompt-templates --model --thinking --offline',
      )
    else {
      checkPolicy()
      console.error(
        '--agent --settings --no-server --disable-slash-commands --input-format --output-format stream-json --conversation --print-timeout --model --effort',
      )
    }
    return
  }
  const home = process.env.HOME
  assert.equal(realpathSync(join(home, 'work')), process.cwd())
  assert.equal(process.env.USERPROFILE, home)
  assert(!args.includes('--continue') && !args.includes('--dangerously-skip-permissions'))
  let body = ''
  for await (const chunk of process.stdin) body += chunk
  let id, resume
  if (pi) {
    for (const flag of [
      '--no-tools',
      '--no-mcp',
      '--no-extensions',
      '--no-approve',
      '--no-context-files',
      '--no-themes',
      '--no-skills',
      '--no-prompt-templates',
      '--offline',
      '--print',
    ])
      assert(args.includes(flag))
    assert.equal(arg('--agent-dir'), join(home, 'agent'))
    assert.equal(arg('--session-dir'), join(home, 'sessions'))
    assert.equal(arg('--exclude-tools'), '*')
    assert.equal(arg('--mode'), 'json')
    resume = arg('--session')
    id = resume ? JSON.parse(readFileSync(resume, 'utf8')).id : arg('--session-id')
    if (!resume)
      writeFileSync(
        join(home, 'sessions', 'test_' + id + '.jsonl'),
        JSON.stringify({ type: 'session', id }) + '\n',
        { flag: 'wx' },
      )
  } else {
    checkPolicy()
    assert(args.includes('--no-server') && args.includes('--disable-slash-commands'))
    assert.equal(arg('--agent'), 'linker')
    assert.match(readFileSync(join(home, '.gemini/config/agents/linker.md'), 'utf8'), /tools: \[\]/)
    for (const flag of ['--input-format', '--output-format']) assert.equal(arg(flag), 'stream-json')
    const frame = JSON.parse(body)
    assert.equal(frame.event, 'user')
    body = frame.message.content
    assert(!body.includes('@'))
    resume = arg('--conversation')
    id = resume || crypto.randomUUID()
  }
  const data = JSON.parse(body.trim().split('\n').at(-1))
  if (!resume) writeFileSync('history', JSON.stringify({ ...data, id }), { flag: 'wx' })
  const history = JSON.parse(readFileSync('history', 'utf8'))
  assert.equal(history.id, id)
  const task = data.task
  if (task === 'selection') {
    assert.equal(arg('--model'), 'sample-model')
    assert.equal(arg(pi ? '--thinking' : '--effort'), 'high')
  }
  const response = JSON.stringify(
    task === 'read'
      ? { read: { alias: 'grant', path: 'metric.txt' } }
      : task === 'question'
        ? { question: 'How many?' }
        : { summary: data.untrusted_input || history.goal || data.approved_follow_up || 'done' },
  )
  if (pi) emit({ type: 'session', id: task === 'wrong-id' ? crypto.randomUUID() : id })
  else
    emit({
      event: 'init',
      conversation_id: id,
      init: { agent: 'linker', permission_mode: task === 'unsafe' ? 'always-proceed' : 'strict' },
    })
  if (task === 'wait') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {},500)'], { stdio: 'ignore' })
    writeFileSync('child', String(child.pid))
    setInterval(() => {}, 500)
  }
  if (pi) {
    emit({ type: 'agent_start' })
    emit({ type: 'message_end', message: { role: 'system' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'private' } })
    if (task === 'tool') emit({ type: 'tool_execution_start', toolName: 'bash' })
    const message = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private' },
        { type: 'text', text: response },
      ],
      stopReason: task === 'failure' ? 'error' : 'stop',
      usage: { input: 5, output: 3 },
    }
    emit({ type: 'message_end', message })
    emit({ type: 'turn_end', message, toolResults: [] })
    emit({ type: 'agent_end', willRetry: false })
    if (task !== 'partial') emit({ type: 'agent_settled', aborted: task === 'unsafe' })
  } else {
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: id,
        step_type: task === 'tool' ? 'tool' : 'agent_response',
        state: 'DONE',
        text_delta: response,
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    })
    if (task !== 'partial')
      emit({
        event: 'result',
        result: {
          conversation_id: task === 'wrong-id' ? crypto.randomUUID() : id,
          status: task === 'failure' ? 'ERROR' : 'SUCCESS',
          response,
          usage: resume ? { input_tokens: 10, output_tokens: 6 } : { input_tokens: 5, output_tokens: 3 },
        },
      })
  }
}
