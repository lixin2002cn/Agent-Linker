import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { id } from '@linker/contracts'
import { z } from 'zod'
import { geminiInput, MissingSession } from './gemini.ts'
import { privateProfile } from './provider-home.ts'

// Plan mode alone leaves tools available. The isolated agent supplies no tool
// grants, and strict, explicit denials apply even if the CLI adds new defaults.
const agent = `---
name: linker
description: Return JSON to Agent Linker from supplied context.
mainAgent: true
subagent: false
tools: []
commandExecutionPolicy: off
---
Return one JSON object. Use only the supplied data.
`
export const agySettings = JSON.stringify({
  modelProvider: 'gemini',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: {
    deny: [
      'command(*)',
      'read_file(*)',
      'write_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
      'mcp(*)',
    ],
  },
})
export const requiredAgyFlags = [
  '--agent',
  '--settings',
  '--no-server',
  '--disable-slash-commands',
  '--input-format',
  '--output-format',
  'stream-json',
  '--conversation',
  '--print-timeout',
]

export function agyInput(message: string) {
  return JSON.stringify({ event: 'user', message: { content: geminiInput(message) } })
}

function binding(root: string, conversation: string) {
  return join(root, 'antigravity', id.parse(conversation) + '.binding')
}

function lookup(root: string, conversation: string) {
  const path = binding(root, conversation)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) throw new MissingSession()
  if (!stat.isFile()) throw Error('Unexpected Antigravity binding')
  return id.parse(readFileSync(path, 'utf8'))
}

export function agySession(root: string, resume?: string) {
  const profile = privateProfile(root, 'antigravity', resume ? lookup(root, resume) : undefined)
  const path = join(profile.home, '.gemini', 'config', 'agents')
  const file = join(path, 'linker.md')
  if (!resume) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    writeFileSync(file, agent, { flag: 'wx', mode: 0o600 })
  } else if (!lstatSync(file).isFile() || readFileSync(file, 'utf8') !== agent)
    throw Error('Antigravity policy changed')
  return {
    cwd: profile.cwd,
    env: profile.env,
    args: [
      '--no-server',
      '--disable-slash-commands',
      '--agent',
      'linker',
      '--settings',
      agySettings,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '10m',
      ...(resume ? ['--conversation', resume] : []),
    ],
    stream: new AgyStream((sid) => {
      // agy assigns conversation IDs. Bind exactly once to this private home.
      if (!resume) writeFileSync(binding(root, sid), profile.key, { flag: 'wx', mode: 0o600 })
    }),
  }
}

const tokens = z.record(z.string(), z.number().nonnegative()).optional()
const step = z.object({
  conversation_id: id,
  step_type: z.enum(['user_input', 'agent_response', 'checkpoint', 'system_message']),
  state: z.enum(['ACTIVE', 'DONE']),
  tool_name: z.undefined().optional(),
  tool_info: z.undefined().optional(),
  subagent_info: z.undefined().optional(),
  usage: tokens,
})
class AgyStream {
  private session?: string
  done = false
  answer = ''
  readonly usage: Record<string, number> = {}
  constructor(private bind: (sid: string) => void) {}
  push(e: Record<string, unknown>) {
    if (this.done || !e) throw Error('Malformed Antigravity stream')
    if (!this.session) {
      if (e.event !== 'init') throw Error('Missing Antigravity init')
      z.object({ agent: z.literal('linker'), permission_mode: z.literal('strict') }).parse(e.init)
      this.session = id.parse(e.conversation_id)
      this.bind(this.session)
      return this.session
    }
    if (e.event === 'step_update') {
      const current = step.parse(e.step_update)
      if (current.conversation_id !== this.session) throw Error('Antigravity step mismatch')
      // On resume agy's terminal totals include earlier turns in this conversation.
      if (current.step_type === 'agent_response' && current.state === 'DONE')
        for (const [key, n] of Object.entries(current.usage ?? {}))
          if (key.endsWith('_tokens')) this.usage[key] = (this.usage[key] || 0) + n
      return
    }
    if (e.event !== 'result') throw Error('Unexpected Antigravity event')
    const result = z
      .object({
        conversation_id: z.literal(this.session),
        status: z.literal('SUCCESS'),
        response: z.string().min(1),
        error: z.undefined().optional(),
        usage: tokens,
      })
      .parse(e.result)
    this.answer = result.response
    if (!Object.keys(this.usage).length)
      for (const [key, value] of Object.entries(result.usage ?? {}))
        if (key.endsWith('_tokens')) this.usage[key] = value
    this.done = true
  }
}
