import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { MissingSession } from './gemini.ts'
import { privateProfile } from './provider-home.ts'

export const piKeys = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'MISTRAL_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
]
const switches = [
  '--print',
  '--offline',
  '--no-tools',
  '--no-mcp',
  '--no-extensions',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-context-files',
  '--no-approve',
]
export const requiredPiFlags = [
  ...switches,
  '--mode',
  '--exclude-tools',
  '--session-dir',
  '--session-id',
  '--session ',
  '--agent-dir',
]

// --session-id creates a fresh session if unavailable. Resume only by a checked,
// exact filename, so a removed transcript is never mistaken for existing memory.
function transcript(dir: string, key: string) {
  const files = readdirSync(dir).filter((name) => name.endsWith('_' + key + '.jsonl'))
  if (!files.length) throw new MissingSession()
  const path = join(dir, files[0])
  if (files.length !== 1 || !lstatSync(path).isFile()) throw Error('Invalid Pi session file')
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(16384)
    const n = readSync(fd, buf, 0, buf.length, 0)
    const header = JSON.parse(buf.toString('utf8', 0, n).split('\n')[0])
    if (header.type !== 'session' || header.id !== key) throw Error('Pi session mismatch')
  } finally {
    closeSync(fd)
  }
  return path
}

export function piSession(root: string, resume?: string) {
  const { key, home, cwd, env } = privateProfile(root, 'pi', resume)
  const agent = join(home, 'agent')
  const sessions = join(home, 'sessions')
  for (const dir of [agent, sessions]) {
    if (!resume) mkdirSync(dir, { mode: 0o700 })
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) throw new MissingSession()
    if (!stat.isDirectory()) throw Error('Invalid Pi profile')
  }
  return {
    session: key,
    cwd,
    env,
    args: [
      ...switches,
      '--mode',
      'json',
      '--exclude-tools',
      '*',
      '--agent-dir',
      agent,
      '--session-dir',
      sessions,
      ...(resume ? ['--session', transcript(sessions, key)] : ['--session-id', key]),
    ],
  }
}

const assistant = z.object({
  role: z.literal('assistant'),
  stopReason: z.literal('stop'),
  content: z.array(
    z.union([
      z.object({ type: z.literal('text'), text: z.string() }),
      z.object({ type: z.literal('thinking') }),
    ]),
  ),
  usage: z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }).optional(),
})

export class PiStream {
  private initialized = false
  private ended = false
  done = false
  answer = ''
  readonly usage: Record<string, number> = {}
  constructor(readonly session: string) {}
  push(e: Record<string, unknown>) {
    if (this.done || !e) throw Error('Malformed Pi stream')
    if (!this.initialized) {
      if (e.type !== 'session' || e.id !== this.session) throw Error('Pi session mismatch')
      this.initialized = true
      return this.session
    }
    switch (e.type) {
      case 'agent_start':
      case 'turn_start':
      case 'message_start':
        return
      case 'message_update': {
        const event = z.object({ type: z.string() }).parse(e.assistantMessageEvent)
        if (!/^(text_|thinking_|start$|done$)/.test(event.type)) throw Error('Unexpected Pi event')
        return
      }
      case 'message_end': {
        const { role } = z.object({ role: z.string() }).parse(e.message)
        if (role === 'system' || role === 'user') return
        const m = assistant.parse(e.message)
        if (this.answer) throw Error('Multiple Pi responses')
        this.answer = m.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
        if (m.usage) {
          this.usage.input_tokens = m.usage.input
          this.usage.output_tokens = m.usage.output
        }
        return
      }
      case 'turn_end':
        if (!Array.isArray(e.toolResults) || e.toolResults.length) throw Error('Unexpected Pi tool')
        return
      case 'agent_end':
        if (!this.answer || e.willRetry) throw Error('Unfinished Pi response')
        this.ended = true
        return
      case 'agent_settled':
        if (!this.ended || e.aborted !== false) throw Error('Pi aborted')
        this.done = true
        return
      default:
        throw Error('Unexpected Pi event')
    }
  }
}
