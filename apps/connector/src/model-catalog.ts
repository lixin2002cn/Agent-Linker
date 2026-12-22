import { spawn } from 'node:child_process'
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { modelId, reasoningEffort, type Capabilities, type ModelCatalog } from '@linker/contracts'
import type { executableFor } from './executable.ts'
import type { Option } from './provider-catalog.ts'

type Model = Option
type Binary = ReturnType<typeof executableFor>
type Selection = { kind: Capabilities['kind']; model?: string; effort?: string }

// Only pick display metadata. Codex cache entries also contain internal prompts,
// account metadata and annotations which do not belong in a device handshake.
function options(rows: unknown, cache: boolean, reasoning: boolean): Model[] {
  const models = new Map<string, Model>()
  if (!Array.isArray(rows)) return []
  for (const row of rows.slice(0, 500)) {
    if (!row || (cache ? row.visibility !== 'list' : row.hidden !== false)) continue
    const id = modelId.safeParse(cache ? row.slug : row.model)
    if (!id.success || models.has(id.data) || /\/{2}|\.\.|\\/.test(id.data)) continue
    const label = cache ? row.display_name : row.displayName
    const levels = cache ? row.supported_reasoning_levels : row.supportedReasoningEfforts
    const preferred = cache ? row.default_reasoning_level : row.defaultReasoningEffort
    const efforts: string[] = []
    if (reasoning && Array.isArray(levels)) {
      for (const level of levels.slice(0, 64)) {
        const value = reasoningEffort.safeParse(cache ? level?.effort : level?.reasoningEffort)
        if (value.success && !efforts.includes(value.data)) efforts.push(value.data)
        if (efforts.length === 16) break
      }
    }
    const inputs = cache ? row.input_modalities : row.inputModalities
    models.set(id.data, {
      image: Array.isArray(inputs) && inputs.includes('image'),
      primary: (cache ? row.is_default : row.isDefault) === true,
      id: id.data,
      label:
        typeof label === 'string' && /^[\p{L}\p{N} ._():+-]{1,120}$/u.test(label) && label.trim()
          ? label.trim().slice(0, 120)
          : id.data.slice(0, 120),
      efforts,
      default_effort: efforts.includes(preferred) ? preferred : null,
    })
    if (models.size === 100) break
  }
  return [...models.values()]
}

function cachedModels(reasoning: boolean) {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  let fd
  try {
    fd = openSync(
      join(home, 'models_cache.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.size > 8 * 1024 * 1024 ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o022))
    )
      return
    const data = Buffer.alloc(stat.size)
    if (readSync(fd, data, 0, data.length, 0) !== data.length) return
    const { models } = JSON.parse(data.toString('utf8'))
    if (Array.isArray(models)) return options(models, true, reasoning)
  } catch {
    // First launch, interrupted cache replacement, or incompatible cache schema.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Query the installed CLI's built-in list only if the account cache is absent.
// An isolated home and allowlisted environment keep profiles, tools and keys out.
// This does not create a thread, submit a prompt or run the user's own CLI hooks.
async function builtInModels(binary: Binary, reasoning: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'linker-models-'))
  try {
    const child = spawn(binary.command, [...binary.prefix, 'app-server', '--listen', 'stdio://'], {
      cwd: home,
      env: {
        HOME: home,
        CODEX_HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
        TMP: home,
        TEMP: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
    })
    const timer = setTimeout(() => {
      child.stdout.destroy()
      child.stdin.destroy()
      child.kill('SIGKILL')
    }, 2000)
    const ended = new Promise<void>((resolve) => {
      child.once('close', () => resolve())
      child.once('error', () => resolve())
    })
    child.stdin.on('error', () => child.kill('SIGKILL'))
    const send = (request: object) => child.stdin.write(JSON.stringify(request) + '\n')
    let bytes = 0
    let pending = ''
    let id = 1
    const rows: unknown[] = []
    try {
      send({
        method: 'initialize',
        id,
        params: { clientInfo: { name: 'agent_linker', version: '1' }, capabilities: null },
      })
      child.stdout.setEncoding('utf8')
      for await (const chunk of child.stdout) {
        bytes += Buffer.byteLength(chunk)
        if (bytes > 1024 * 1024) break
        pending += chunk
        const lines = pending.split('\n')
        pending = lines.pop()!
        for (const line of lines) {
          if (!line.trim()) continue
          const reply = JSON.parse(line)
          if (reply.id !== id) continue
          if (!reply.result || reply.error) return []
          if (id === 1) send({ method: 'initialized', params: {} })
          else {
            if (!Array.isArray(reply.result.data)) return []
            rows.push(...reply.result.data.slice(0, 100 - rows.length))
            if (rows.length >= 100 || !reply.result.nextCursor || id > 5)
              return options(rows, false, reasoning)
          }
          send({
            method: 'model/list',
            id: ++id,
            params: { limit: 100, includeHidden: false, cursor: reply.result.nextCursor },
          })
        }
      }
      return []
    } finally {
      clearTimeout(timer)
      child.stdin.destroy()
      child.kill('SIGKILL')
      await ended
    }
  } finally {
    // On Windows the CLI wrapper can exit before its child releases the
    // temporary profile. A transient EPERM must not discard a valid model list.
    rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 })
  }
}

export async function discoverCatalog(
  config: Selection,
  binary: Binary,
  version: string,
  flags: { model: boolean; reasoning: boolean; images?: boolean; options?: Option[] },
): Promise<ModelCatalog> {
  const { kind } = config
  const local =
    config.model ?? (kind === 'opencode' ? process.env.AGENT_LINKER_OPENCODE_MODEL : undefined)
  const catalog: ModelCatalog = {
    models: [],
    custom: flags.model,
    local: { model: local ?? null, effort: config.effort ?? null },
  }
  let rows = flags.options ?? []
  if (kind === 'codex' && flags.model) {
    const cached = cachedModels(flags.reasoning)
    const official =
      /^codex-cli \d+\.\d+/.test(version) &&
      /^codex(?:\.js|\.exe)?$/i.test(basename(binary.prefix[0] ?? binary.command))
    // Never issue RPC or follow-up prompts to arbitrary custom adapters.
    const builtin =
      official && (!cached || (flags.images && !local && !cached.some((m) => m.primary)))
        ? await builtInModels(binary, flags.reasoning).catch(() => [])
        : []
    rows = cached ?? builtin
    if (cached && builtin.length) {
      const primary = builtin.find((m) => m.primary)
      for (const row of rows) row.primary = row.id === primary?.id
    }
  }
  catalog.models = rows.map(({ image, primary, ...model }) => model)
  if (flags.images !== undefined) {
    const selected = rows.find((m) => (local ? m.id === local : m.primary))
    catalog.image_inputs = {
      local:
        flags.images &&
        !!selected?.image &&
        (!config.effort || selected.efforts.includes(config.effort)),
      models: flags.images ? rows.filter((m) => m.image).map((m) => m.id) : [],
    }
  }
  return catalog
}
