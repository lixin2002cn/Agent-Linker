import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { id } from '@linker/contracts'

const policy = '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n'
const profileSettings = {
  security: { auth: { selectedType: 'gemini-api-key' } },
  tools: { core: ['__linker_no_tools__'] },
  hooksConfig: { enabled: false },
  context: { fileName: '__linker_no_context__' },
  telemetry: { enabled: false },
  general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
}
// Usage statistics are independent of the telemetry exporter. On macOS they
// can also leave a system_profiler helper running after a short CLI turn.
const settings = JSON.stringify({ ...profileSettings, privacy: { usageStatisticsEnabled: false } })
export const requiredGeminiFlags = [
  '--prompt',
  '--output-format',
  'stream-json',
  '--policy',
  '--session-id',
  '--allowed-mcp-server-names',
  '--extensions',
]

export class MissingSession extends Error {}

// Gemini selects saved sessions by working directory. Give each conversation its
// own immutable policy and CLI home. Only a validated local resume can reopen it.
export function geminiSession(root: string, resume?: string, images = false) {
  if (resume && images) throw Error('Images require a new Gemini session')
  const session = resume ? id.parse(resume) : crypto.randomUUID()
  const parent = join(root, 'gemini')
  const home = join(parent, session)
  const config = join(home, '.gemini')
  const cwd = join(home, 'work')
  const rules = join(cwd, 'linker.toml')
  const prefs = join(config, 'settings.json')
  // Only our freshly created per-session work directory is trusted. Never
  // modify the user's Gemini settings or trust the mounted project directories.
  const trust = join(config, 'trustedFolders.json')
  const trustContent = () => JSON.stringify({ [realpathSync(cwd)]: 'TRUST_FOLDER' })
  if (resume) {
    for (const part of [parent, home, config, cwd]) {
      const stat = lstatSync(part, { throwIfNoEntry: false })
      if (!stat) throw new MissingSession()
      if (!stat.isDirectory()) throw Error('Unexpected Gemini profile')
    }
    for (const [file, content] of [
      [rules, policy],
      [prefs, settings],
      [trust, trustContent()],
    ]) {
      if (!lstatSync(file).isFile()) throw Error('Gemini policy changed')
      const actual = readFileSync(file, 'utf8')
      // Old sessions have the same restrictions but no privacy preference.
      if (actual !== content && !(file === prefs && actual === JSON.stringify(profileSettings)))
        throw Error('Gemini policy changed')
    }
  } else {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    if (!lstatSync(parent).isDirectory()) throw Error('Unexpected Gemini profile')
    for (const path of [home, config, cwd]) mkdirSync(path, { mode: 0o700 })
    writeFileSync(prefs, settings, { flag: 'wx', mode: 0o600 })
    writeFileSync(rules, policy, { flag: 'wx', mode: 0o600 })
    writeFileSync(trust, trustContent(), { flag: 'wx', mode: 0o600 })
  }
  const binding = join(home, 'native-session')
  const native = resume && lstatSync(binding, { throwIfNoEntry: false })
  if (native && !native.isFile()) throw Error('Invalid Gemini session binding')
  const expected = native ? id.parse(readFileSync(binding, 'utf8')) : session
  return {
    session,
    expected,
    cwd,
    env: { GEMINI_CLI_HOME: home, HOME: home, USERPROFILE: home },
    args: [
      ...(images
        ? ['--acp']
        : ['--prompt', 'Return the requested JSON only.', '--output-format', 'stream-json']),
      '--policy',
      'linker.toml',
      '--extensions',
      '__linker_none__',
      '--allowed-mcp-server-names',
      '__linker_none__',
      ...(images ? [] : [resume ? '--resume' : '--session-id', expected]),
    ],
  }
}

// Headless Gemini expands @file references before invoking the model. All
// dynamic input is JSON, so Unicode-escape @ without changing decoded values.
export function geminiInput(message: string) {
  return message.replaceAll('@', '\\u0040')
}

export class GeminiStream {
  private initialized = false
  done = false
  answer = ''
  readonly usage: Record<string, number> = {}
  constructor(
    readonly session: string,
    private expected = session,
  ) {}
  push(event: Record<string, unknown>) {
    if (this.done || !event) throw Error('Malformed Gemini stream')
    if (event.type === 'error' && event.severity === 'warning') return
    if (event.type === 'init' && !this.initialized && event.session_id === this.expected) {
      this.initialized = true
      return this.session
    }
    if (!this.initialized) throw Error('Unbound Gemini output')
    if (event.type === 'message') {
      if (event.role === 'user') return
      if (event.role !== 'assistant' || typeof event.content !== 'string')
        throw Error('Invalid Gemini message')
      this.answer += event.content
      if (this.answer.length > 2 * 1024 * 1024) throw Error('Gemini response too large')
      return
    }
    if (event.type === 'result' && event.status === 'success' && !event.error) {
      for (const [key, value] of Object.entries(event.stats ?? {})) {
        if (key === 'tool_calls' && value !== 0) throw Error('Unexpected Gemini tool')
        if (key.endsWith('_tokens') && typeof value === 'number' && Number.isFinite(value))
          this.usage[key] = value
      }
      this.done = true
      return
    }
    // Never deliver partial assistant text after an error or any tool event.
    throw Error('Unexpected Gemini event')
  }
}
