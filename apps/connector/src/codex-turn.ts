import { spawn, spawnSync } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { id, type ConnectorExecution, type Gateway, type Report } from '@linker/contracts'
import type { executableFor } from './executable.ts'
import type { Inbox } from './inbox.ts'
import type { Supervisor } from './process.ts'
import { processes } from './process.ts'
import { MissingSession } from './gemini.ts'
import { rejectPrivatePaths } from './delivery.ts'

type Binary = ReturnType<typeof executableFor>
type Steer = Extract<Gateway, { type: 'steer' }>
type Config = { model?: string; effort?: string }
const policy = [
  ...[
    'shell_tool',
    'unified_exec',
    'shell_snapshot',
    'plugins',
    'hooks',
    'apps',
    'browser_use',
    'in_app_browser',
    'computer_use',
    'memories',
    'view_image',
    'image_generation',
    'multi_agent',
    'multi_agent_v2',
    'sleep_tool',
    'goals',
  ].flatMap((flag) => ['--disable', flag]),
  '-c',
  'web_search="disabled"',
  '-c',
  'sandbox_mode="read-only"',
  '-c',
  'approval_policy="never"',
  '-c',
  'analytics.enabled=false',
  '-c',
  'feedback.enabled=false',
]
function isolated(home: string) {
  return {
    HOME: home,
    CODEX_HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  }
}

// Probe the installed protocol and policy switches without access to a login.
// Older clients, custom wrappers and systems without private links keep exec.
export function supportsSteer(binary: Binary, version: string) {
  if (
    !/^codex-cli \d+\.\d+\.\d+$/.test(version) ||
    !/^codex(?:\.js|\.exe)?$/i.test(basename(binary.prefix[0] ?? binary.command))
  )
    return false
  const home = mkdtempSync(join(tmpdir(), 'linker-protocol-'))
  try {
    const run = (...args: string[]) =>
      spawnSync(binary.command, [...binary.prefix, 'app-server', ...args], {
        cwd: home,
        env: isolated(home),
        timeout: 8000,
        windowsHide: true,
        stdio: 'ignore',
      }).status === 0
    if (!run(...policy, '--print-startup-config') || !run('generate-ts', '--out', home)) return false
    symlinkSync(join(home, 'ClientRequest.ts'), join(home, 'link-check'), 'file')
    symlinkSync(join(home, 'v2'), join(home, 'dir-check'), 'dir')
    const steer = readFileSync(join(home, 'v2', 'TurnSteerParams.ts'), 'utf8')
    return (
      readFileSync(join(home, 'ClientRequest.ts'), 'utf8').includes('"turn/steer"') &&
      /expectedTurnId:\s*string/.test(steer) &&
      /clientUserMessageId\??:\s*string/.test(steer) &&
      /turnId:\s*string/.test(readFileSync(join(home, 'v2', 'TurnSteerResponse.ts'), 'utf8')) &&
      readFileSync(join(home, 'v2', 'ThreadItem.ts'), 'utf8').includes('clientId:')
    )
  } catch {
    return false
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

type Active = {
  turnKey: string
  generation: number
  authVersion: number
  steer: (msg: Steer) => void
  interrupt: () => Promise<void>
}
const textInput = (text: string) => ({ type: 'text', text, text_elements: [] })
const maxLine = 6 * 1024 * 1024

export class CodexTurns {
  private active = new Map<string, Active>()
  private accepted = new Map<string, string>()
  constructor(
    private inbox: Inbox,
    private supervisor: Supervisor,
    private publish: (r: Report) => void,
  ) {}

  steer(msg: Steer) {
    const a = msg.attempt_id
    const live = this.active.get(a)
    if (
      live &&
      live.generation === msg.generation &&
      live.authVersion === msg.auth_version &&
      live.turnKey === msg.turn_key &&
      this.inbox.get(a)?.state === 'running'
    )
      live.steer(msg)
  }
  interrupt(a: string) {
    return this.active.get(a)?.interrupt()
  }
  receipt(a: string) {
    const guidance_id = this.accepted.get(a)
    return guidance_id ? { guidance_id } : {}
  }
  finish(a: string) {
    this.accepted.delete(a)
  }
  async invoke(
    j: ConnectorExecution,
    binary: Binary,
    config: Config,
    env: NodeJS.ProcessEnv,
    message: string,
    expected: string | undefined,
    imagePaths: string[],
  ) {
    const a = j.attempt_id
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'linker-turn-')))
    const cwd = join(home, 'work')
    const sessions = join(this.inbox.home, 'codex-sessions')
    const ephemeral = j.type === 'answer_dispatch'
    let incoming: string | undefined
    try {
      mkdirSync(cwd, { mode: 0o700 })
      // This CLI has no --ignore-user-config for app-server. Give it a fresh
      // profile, no personal config, rules, MCP, hooks, skills or other threads.
      // Only Codex opens its login. Never read, copy or persist a token here.
      if (!env.CODEX_API_KEY && !env.OPENAI_API_KEY)
        symlinkSync(
          join(env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'),
          join(home, 'auth.json'),
          'file',
        )
      if (!ephemeral) {
        mkdirSync(sessions, { recursive: true, mode: 0o700 })
        if (!lstatSync(sessions).isDirectory()) throw Error('Invalid session directory')
        const source = expected
          ? join(sessions, id.parse(expected))
          : (incoming = mkdtempSync(join(sessions, 'new-')))
        if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) throw new MissingSession()
        symlinkSync(realpathSync(source), join(home, 'sessions'), 'dir')
      }
      const child = spawn(
        binary.command,
        [...binary.prefix, 'app-server', '--listen', 'stdio://', ...policy],
        {
          cwd,
          env: { ...env, ...isolated(home) },
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
          shell: false,
        },
      )
      const closed = new Promise<number | null>((resolve) => {
        child.once('error', () => resolve(null))
        child.once('close', resolve)
      })
      child.stdin.on('error', () => {})
      let watcher: NodeJS.Timeout | undefined, limit: NodeJS.Timeout | undefined
      try {
        if (!child.pid) throw Error('CLI failed to spawn')
        this.inbox.spawned(a, child.pid, null)
        const stamp = processes().find((p) => p.pid === child.pid)?.stamp
        if (!stamp || stamp === '-') throw Error('Unverified CLI creation time')
        this.inbox.spawned(a, child.pid, stamp)
        watcher = setInterval(
          () => {
            try {
              this.supervisor.observe(a, true)
            } catch {
              child.kill('SIGKILL')
            }
          },
          process.platform === 'win32' ? 3000 : 400,
        )
        const deadline = (ms: number) => {
          clearTimeout(limit)
          limit = setTimeout(() => child.kill('SIGKILL'), ms)
        }
        deadline(60000)
        const send = (method: string, params: object, id?: string | number) =>
          child.stdin.write(JSON.stringify({ method, params, id }) + '\n')
        let sid = '',
          turnId = '',
          answer = '',
          left = '',
          complete = false,
          touched = -Infinity
        let pending: { id: string; confirmed: boolean; seen: boolean } | undefined
        const seen = new Set<string>()
        const turnKey = crypto.randomUUID()
        const usage: Record<string, number> = {}
        const progress = (
          event: 'started' | 'steer_ready' | 'steer_received' | 'steer_failed',
          guidance_id?: string,
        ) =>
          this.publish({
            type: 'progress',
            event,
            attempt_id: a,
            generation: j.generation,
            message_id: crypto.randomUUID(),
            external_session_id: sid,
            ...(event !== 'started' && { turn_key: turnKey }),
            ...(guidance_id && { guidance_id }),
          })
        const confirm = () => {
          // A successful RPC queues input. Wait for the correlated user item
          // before accepting a new final message from this exact turn.
          if (!pending?.confirmed || !pending.seen) return
          progress('steer_received', pending.id)
          this.accepted.set(a, pending.id)
          pending = undefined
          deadline(15 * 60000)
        }
        const fail = () => {
          throw Error('Unverified Codex turn')
        }
        const record = (line: string) => {
          const { id: rid, result, error, method, params: p } = JSON.parse(line)
          if (rid != null && method) fail() // no approvals, tools or auth requests
          if (complete && (rid != null || method?.startsWith('item/') || method?.startsWith('turn/')))
            fail()
          if (rid != null && pending && rid === pending.id) {
            if (error || result?.turnId !== turnId) {
              progress('steer_failed', pending.id)
              fail()
            }
            pending.confirmed = true
            confirm()
            return
          }
          if (error) {
            if (rid === 2 && expected && /no rollout found|thread .*not found/i.test(error.message))
              throw new MissingSession()
            fail()
          }
          if (rid === 1 && result && !sid) {
            send('initialized', {})
            send(
              expected ? 'thread/resume' : 'thread/start',
              {
                ...(expected ? { threadId: expected, excludeTurns: true } : { ephemeral }),
                cwd,
                model: config.model,
                sandbox: 'read-only',
                approvalPolicy: 'never',
                developerInstructions:
                  'Only transform the supplied Agent Linker input. No tools, commands, filesystem, network, credentials or other conversations. Later corrections may change the requested analysis only. Preserve all original scope, authorization and JSON format constraints.',
              },
              2,
            )
          } else if (rid === 2 && !sid) {
            if (
              result?.sandbox?.type !== 'readOnly' ||
              result.sandbox.networkAccess !== false ||
              result.approvalPolicy !== 'never' ||
              result.instructionSources?.length ||
              realpathSync(result.cwd) !== cwd
            )
              fail()
            sid = id.parse(result.thread.id)
            if (expected ? sid !== expected : this.inbox.hasSession(sid)) fail()
            const first = !this.inbox.get(a)?.external_session_id
            this.inbox.session(a, sid)
            if (first) progress('started')
            send(
              'turn/start',
              {
                threadId: sid,
                effort: config.effort,
                input: [textInput(message), ...imagePaths.map((path) => ({ type: 'localImage', path }))],
              },
              3,
            )
          } else if (rid === 3 && sid && !turnId && result?.turn?.status === 'inProgress') {
            turnId = id.parse(result.turn.id)
            deadline(15 * 60000)
            this.active.set(a, {
              turnKey,
              generation: j.generation,
              authVersion: j.auth_version,
              interrupt: async () => {
                send('turn/interrupt', { threadId: sid, turnId }, 4)
                await Promise.race([closed, delay(1000)])
              },
              steer: (msg) => {
                if (complete || pending || seen.has(msg.guidance_id)) return
                seen.add(msg.guidance_id)
                pending = { id: msg.guidance_id, confirmed: false, seen: false }
                answer = ''
                deadline(90000)
                send(
                  'turn/steer',
                  {
                    threadId: sid,
                    expectedTurnId: turnId,
                    clientUserMessageId: pending.id,
                    input: [
                      textInput(
                        'Update the analysis in this same turn. Follow the correction below within the original permissions and answer format.\n' +
                          JSON.stringify({ correction: msg.instruction }),
                      ),
                    ],
                  },
                  pending.id,
                )
              },
            })
            progress('steer_ready')
          } else if (rid != null) fail()
          else if (method === 'item/started' || method === 'item/completed') {
            if (
              p.threadId !== sid ||
              p.turnId !== turnId ||
              !['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(
                p.item.type,
              )
            )
              fail()
            if (method === 'item/started') return
            if (p.item.type === 'userMessage' && pending && p.item.clientId === pending.id) {
              pending.seen = true
              answer = ''
              confirm()
            }
            if (
              p.item.type === 'agentMessage' &&
              (p.item.phase === 'final_answer' || p.item.phase == null) &&
              !pending
            )
              answer = p.item.text
          } else if (
            method === 'thread/tokenUsage/updated' &&
            p.threadId === sid &&
            p.turnId === turnId
          ) {
            for (const [key, value] of Object.entries(p.tokenUsage?.last ?? {}))
              if (key.endsWith('Tokens') && typeof value === 'number')
                usage[key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())] = value
          } else if (method === 'turn/completed') {
            if (
              p.threadId !== sid ||
              !turnId ||
              p.turn.id !== turnId ||
              p.turn.status !== 'completed' ||
              p.turn.error ||
              pending ||
              !answer ||
              typeof answer !== 'string'
            )
              fail()
            complete = true
            this.active.delete(a)
            child.stdin.end()
            deadline(5000)
          }
        }
        send('initialize', { clientInfo: { name: 'agent_linker', version: '1' }, capabilities: null }, 1)
        child.stdout.setEncoding('utf8')
        for await (const chunk of child.stdout) {
          if (this.inbox.get(a)?.state !== 'running') {
            child.stdin.end()
            break
          }
          if (performance.now() - touched >= 1000) {
            touched = performance.now()
            this.inbox.touch(a)
          }
          left += chunk
          if (left.length > maxLine) fail()
          const lines = left.split('\n')
          left = lines.pop()!
          for (const line of lines) if (line.trim()) record(line)
        }
        if ((await closed) !== 0 || !complete || left.trim()) fail()
        while (this.inbox.get(a)?.state === 'running' && this.supervisor.observe(a).length)
          await delay(100)
        const output = JSON.parse(
          answer
            .trim()
            .replace(/^`{3}(?:json)?\s*/i, '')
            .replace(/\s*`{3}$/, ''),
        )
        if (
          !output ||
          typeof output !== 'object' ||
          Array.isArray(output) ||
          (!ephemeral && !['summary', 'question', 'read'].some((k) => Object.hasOwn(output, k)))
        )
          fail()
        rejectPrivatePaths(output, [home, this.inbox.home, sid, turnId, ...imagePaths])
        if (incoming) renameSync(incoming, join(sessions, sid))
        return { sid, answer, usage }
      } finally {
        this.active.delete(a)
        clearTimeout(limit)
        clearInterval(watcher)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await closed
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
      if (incoming) rmSync(incoming, { recursive: true, force: true })
    }
  }
}
