import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { id } from '@linker/contracts'
import { MissingSession } from './gemini.ts'

export const requiredOpenCodeFlags = ['--pure', '--model', '--format', 'json', '--session', '--title']

// OpenCode v2 changes both the permissions schema and server lifecycle.
export function assertOpenCodeVersion(version: string) {
  if (!/^1\.(?:1[5-9]|[2-9]\d)\.\d+$/.test(version))
    throw Error('OpenCode requires a stable v1 CLI (1.15 or later)')
}

function settings(model = process.env.AGENT_LINKER_OPENCODE_MODEL) {
  if (!model || !/^openai\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(model))
    throw Error('Set --model openai/<model> or AGENT_LINKER_OPENCODE_MODEL')
  const key = process.env.OPENAI_API_KEY?.trim()
  if (!key) throw Error('OpenCode requires OPENAI_API_KEY. Personal profiles are not shared.')
  return { model, key }
}

const permission = { '*': 'deny' }
function environment(home: string) {
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'roaming'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_DATA_HOME: join(home, 'data'),
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    OPENCODE_PURE: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_AUTOCOMPACT: 'true',
    OPENCODE_PERMISSION: JSON.stringify(permission),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      enabled_providers: ['openai'],
      permission,
      agent: { title: { disable: true }, summary: { disable: true } },
      snapshot: false,
      share: 'disabled',
      autoupdate: false,
    }),
  }
}

export function openCodeProbe(tmp: string, model?: string) {
  settings(model)
  return environment(tmp)
}

const nativeId = /^ses_[A-Za-z0-9]{8,80}$/
// The platform only exchanges UUIDs. Keep the native ID and SQLite database
// local to this conversation. Never attach to a user's most recent session.
export function openCodeSession(root: string, resume?: string, model?: string) {
  const config = settings(model)
  const session = resume ? id.parse(resume) : crypto.randomUUID()
  const parent = join(root, 'opencode')
  const home = join(parent, session)
  const cwd = join(home, 'work')
  const binding = join(home, 'session')
  let expected: string | undefined
  if (resume) {
    for (const path of [parent, home, cwd, binding]) {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) throw new MissingSession()
      if (path === binding ? !stat.isFile() : !stat.isDirectory())
        throw Error('Unexpected OpenCode profile')
    }
    expected = readFileSync(binding, 'utf8')
    if (!nativeId.test(expected)) throw Error('Invalid OpenCode binding')
  } else {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    if (!lstatSync(parent).isDirectory()) throw Error('Unexpected OpenCode profile')
    for (const path of [home, cwd]) mkdirSync(path, { mode: 0o700 })
  }
  return {
    session,
    cwd,
    env: { ...environment(home), OPENAI_API_KEY: config.key },
    args: [
      'run',
      '--pure',
      '--format',
      'json',
      '--model',
      config.model,
      ...(expected ? ['--session', expected] : ['--title', 'Agent Linker']),
    ],
    stream: new OpenCodeStream(session, binding, expected),
  }
}

class OpenCodeStream {
  private message?: string
  done = false
  answer = ''
  readonly usage: Record<string, number> = {}
  constructor(
    readonly session: string,
    private binding: string,
    private native?: string,
  ) {}

  push(event: Record<string, unknown>) {
    const part = event.part as Record<string, unknown> | undefined
    const sid = event.sessionID
    if (
      this.done ||
      !part ||
      typeof sid !== 'string' ||
      !nativeId.test(sid) ||
      (this.native && sid !== this.native) ||
      part.sessionID !== sid ||
      typeof part.messageID !== 'string' ||
      !part.messageID.startsWith('msg_') ||
      (this.message && part.messageID !== this.message)
    )
      throw Error('Unbound OpenCode output')
    if (!this.message && event.type === 'step_start' && part.type === 'step-start') {
      if (!this.native) writeFileSync(this.binding, sid, { flag: 'wx', mode: 0o600 })
      this.native = sid
      this.message = part.messageID
      return this.session
    }
    if (!this.message) throw Error('Missing OpenCode step')
    // We never request --thinking. Discard any bound reasoning event without
    // copying its text into the answer, usage or session binding.
    if (event.type === 'reasoning' && part.type === 'reasoning') return
    if (event.type === 'text' && part.type === 'text' && typeof part.text === 'string') {
      this.answer += part.text
      if (this.answer.length > 2 * 1024 * 1024) throw Error('OpenCode response too large')
      return
    }
    if (
      event.type === 'step_finish' &&
      part.type === 'step-finish' &&
      part.reason === 'stop' &&
      this.answer.trim()
    ) {
      const tokens = part.tokens as Record<string, unknown> | undefined
      for (const name of ['input', 'output', 'reasoning', 'total']) {
        const value = tokens?.[name]
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
          this.usage[name + '_tokens'] = value
      }
      this.done = true
      return
    }
    throw Error('Unexpected OpenCode event')
  }
}
