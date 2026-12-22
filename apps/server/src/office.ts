import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mediaLimit, type FilePreview } from '@linker/contracts'
import { ApiError, check, hash } from './db.ts'

type Office = 'docx' | 'pptx' | 'xlsx'
type Action = 'sheet' | 'cells' | 'pdf' | 'agent-pdf' | 'outline'
export type Sheet = Pick<
  FilePreview,
  | 'sheets'
  | 'page'
  | 'pages'
  | 'rows'
  | 'merges'
  | 'row_numbers'
  | 'column_letters'
  | 'total_rows'
  | 'total_columns'
  | 'truncated'
  | 'preview_notice'
> & { graphics: boolean; uncached: string[] }

const worker = fileURLToPath(new URL('./office_worker.py', import.meta.url))
const slots = 2
let busy = 0
const waiting: (() => void)[] = []

// Keep the entire conversion tree in one process group. Even when the helper
// times out or its output overflows, clean up children before removing the profile.
function execute(dir: string, kind: Office, action: Action, input: Buffer, page: number) {
  const limit = action.endsWith('pdf') ? 24 * 1024 * 1024 : 3 * 1024 * 1024
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn('/usr/bin/python3', ['-I', '-B', worker, kind, action, String(page)], {
      cwd: dir,
      env: {
        HOME: dir,
        TMPDIR: dir,
        OSL_SOCKET_PATH: dir,
        PATH: '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        SAL_USE_VCLPLUGIN: 'svp',
        MAX_CONCURRENCY: '2',
      },
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let size = 0
    let stopped = false
    function stop() {
      if (stopped) return
      stopped = true
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // The whole process group may have already exited.
        }
      }
    }
    const timer = setTimeout(stop, action.endsWith('pdf') ? 25000 : 8000)
    child.stdin.on('error', () => {}).end(input)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) stop()
      else chunks.push(chunk)
    })
    child.stdout.on('error', stop)
    child.on('error', stop)
    child.on('close', (code) => {
      clearTimeout(timer)
      if (size > limit || code === 3) reject(new ApiError('too_large'))
      else if (code === 2) reject(new ApiError('invalid'))
      else if (code !== 0 || stopped || !size) reject(new ApiError('unavailable'))
      else resolve(Buffer.concat(chunks))
    })
  })
}

async function run(kind: Office, action: Action, bytes: Buffer, page = 1) {
  check(bytes.length <= mediaLimit, 'too_large')
  check(bytes.length >= 4 && bytes.readUInt16BE(0) === 0x504b)
  check(waiting.length < 6, 'unavailable')
  if (busy >= slots) await new Promise<void>((ready) => waiting.push(ready))
  else busy++
  try {
    const dir = await mkdtemp(join(tmpdir(), 'linker-office-'))
    try {
      return await execute(dir, kind, action, bytes, page)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  } finally {
    const next = waiting.shift()
    if (next) next()
    else busy--
  }
}

export async function sheetPreview(bytes: Buffer, page: number): Promise<Sheet> {
  return JSON.parse((await run('xlsx', 'sheet', bytes, page)).toString('utf8'))
}

export async function sheetText(bytes: Buffer): Promise<string> {
  return (await run('xlsx', 'cells', bytes)).toString('utf8')
}

// For server-generated originals only. This is a reading aid, not a page
// conversion: it cannot produce page anchors or supply material to a model.
export async function generatedOutline(kind: 'docx' | 'pptx', bytes: Buffer) {
  return (await run(kind, 'outline', bytes)).toString('utf8')
}

// One scope per parent object, never an authorization token. Callers must
// authorize before and after rendering, including cache hits. Agent extraction
// uses a stricter conversion and never reuses a browsing result.
const converted = new Map<string, { pdf: Promise<Buffer>; timer?: NodeJS.Timeout }>()
function forget(key: string) {
  clearTimeout(converted.get(key)?.timer)
  converted.delete(key)
}
export function evictUpload(sha256: string) {
  for (const key of converted.keys()) if (key.startsWith(sha256 + ':')) forget(key)
}

export function officePdf(kind: Office, bytes: Buffer, scope?: string) {
  if (!scope) return run(kind, 'agent-pdf', bytes)
  const key = hash(bytes) + ':' + kind + ':' + scope
  const current = converted.get(key)
  if (current) return current.pdf
  const pdf = run(kind, 'pdf', bytes)
  if (converted.size >= 2) forget(converted.keys().next().value!)
  converted.set(key, { pdf })
  const remove = () => {
    if (converted.get(key)?.pdf === pdf) forget(key)
  }
  void pdf.then(() => {
    const entry = converted.get(key)
    if (entry?.pdf === pdf) entry.timer = setTimeout(remove, 45000).unref()
  }, remove)
  return pdf
}
