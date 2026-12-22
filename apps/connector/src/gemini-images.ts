import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { Writable } from 'node:stream'
import { id } from '@linker/contracts'
import { geminiInput, type geminiSession } from './gemini.ts'

// Gemini 0.74 can silently drop images in @file prompts. Use its native ACP
// image blocks, gated on an explicit session and the selected model. This
// client implements no file access, terminal, approval or other agent requests.
export class GeminiImages {
  done = false
  answer = ''
  readonly usage: Record<string, number> = {}
  private pending = 0
  private native?: string
  private stdin?: Writable
  constructor(
    private entry: ReturnType<typeof geminiSession>,
    private model: string,
    private message: string,
    private paths: string[],
  ) {}
  private request(method: string, params: object) {
    this.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: ++this.pending, method, params }) + '\n')
  }
  start(stdin: Writable) {
    this.stdin = stdin
    this.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
  }
  push(e: Record<string, any>) {
    if (this.done || e.jsonrpc !== '2.0' || e.error) throw Error('Invalid Gemini ACP frame')
    if (e.method) {
      if (
        e.id != null ||
        e.method !== 'session/update' ||
        !this.native ||
        e.params?.sessionId !== this.native
      )
        throw Error('Unexpected Gemini ACP request')
      const u = e.params.update
      if (['available_commands_update', 'usage_update', 'agent_thought_chunk'].includes(u.sessionUpdate))
        return
      if (
        u.sessionUpdate !== 'agent_message_chunk' ||
        u.content?.type !== 'text' ||
        typeof u.content.text !== 'string'
      )
        throw Error('Unexpected Gemini ACP event')
      this.answer += u.content.text
      if (this.answer.length > 2 * 1024 * 1024) throw Error('Gemini response too large')
      return
    }
    if (e.id !== this.pending || !e.result) throw Error('Unbound Gemini ACP response')
    const r = e.result
    if (e.id === 1) {
      if (
        r.protocolVersion !== 1 ||
        r.agentInfo?.name !== 'gemini-cli' ||
        r.agentCapabilities?.promptCapabilities?.image !== true
      )
        throw Error('Gemini did not confirm image support')
      this.request('session/new', { cwd: realpathSync(this.entry.cwd), mcpServers: [] })
      return
    }
    if (e.id === 2) {
      if (r.modes?.currentModeId !== 'default' || r.models?.currentModelId !== this.model)
        throw Error('Gemini session refused model or permissions')
      const sessionId = (this.native = id.parse(r.sessionId))
      writeFileSync(join(this.entry.env.HOME, 'native-session'), sessionId, { flag: 'wx', mode: 0o600 })
      this.request('session/prompt', {
        sessionId,
        prompt: [
          { type: 'text', text: geminiInput(this.message) },
          ...this.paths.map((path) => ({
            type: 'image',
            mimeType: 'image/' + extname(path).slice(1),
            data: readFileSync(path).toString('base64'),
          })),
        ],
      })
      return this.entry.session
    }
    if (e.id !== 3 || r.stopReason !== 'end_turn' || !this.answer.trim())
      throw Error('Incomplete Gemini ACP turn')
    if (Number.isSafeInteger(r.usage?.inputTokens)) this.usage.input_tokens = r.usage.inputTokens
    if (Number.isSafeInteger(r.usage?.outputTokens)) this.usage.output_tokens = r.usage.outputTokens
    this.done = true
    this.stdin!.end()
  }
}
