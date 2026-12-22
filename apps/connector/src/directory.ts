import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { agentStatus, connectorKind, id, kind, mode, name } from '@linker/contracts'
import { z } from 'zod'

const credential = z.object({
  agent_id: id,
  device_id: id,
  device_token: z.string().regex(/^[\w-]{32,100}$/),
  kind: connectorKind,
  url: z.string().max(2048),
})
const responseSchema = z.object({
  device_agent_id: id,
  agents: z.array(z.object({ id, name, kind, mode, paired: z.boolean(), status: agentStatus })),
})
type Device = { origin: string; local_id: string; legacy: boolean }
type Source = Device & { agents: z.infer<typeof responseSchema>['agents'] }
type Candidate = { home: string; expected?: string }

function checkDirectory(path: string) {
  const dir = lstatSync(path)
  if (
    !dir.isDirectory() ||
    (process.platform !== 'win32' && (dir.uid !== process.getuid?.() || dir.mode & 0o022))
  )
    throw Error()
}

function readDevice({ home, expected }: Candidate) {
  checkDirectory(home)
  if (!lstatSync(join(home, 'device.json')).isFile()) throw Error()
  const fd = openSync(
    join(home, 'device.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const file = fstatSync(fd)
    if (
      !file.isFile() ||
      (process.platform !== 'win32' && (file.uid !== process.getuid?.() || file.mode & 0o077)) ||
      file.nlink !== 1 ||
      file.size > 8192
    )
      throw Error()
    const device = credential.parse(JSON.parse(readFileSync(fd, 'utf8')))
    if (expected && expected !== device.agent_id) throw Error()
    return device
  } finally {
    closeSync(fd)
  }
}

function service(value: string) {
  // Reject userinfo, queries and non-Connector paths before URL normalizes them.
  if (!/^wss?:\/\/(?:[\w.-]+|\[[a-fA-F0-9:.]+\])(?::\d+)?(?:\/(?:api\/v1\/connector)?)?$/.test(value))
    throw Error()
  const url = new URL(value)
  if (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw Error()
  url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:'
  return url.origin
}

// Bound the decoded bytes, including chunked or compressed responses.
async function readJson(response: Response, limit: number, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw Error()
  signal.throwIfAborted()
  const reader = response.body.getReader()
  // After fetch resolves the request can be collected while its body is
  // still streaming. Cancel the reader directly on the same deadline.
  const cancel = () => void reader.cancel(signal.reason).catch(() => {})
  signal.addEventListener('abort', cancel, { once: true })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      // Cancellation can produce done=true even for a partial response.
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        cancel()
        throw Error()
      }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

const directoryPath = '/api/v1/connector/directory'

// After the SSH tunnel closes, a different local app can occupy its port.
// Check the unauthenticated directory response before sending any device token.
async function probeLoopback(origin: string, deadline: AbortSignal) {
  const stop = new AbortController()
  const signal = AbortSignal.any([deadline, stop.signal])
  try {
    const response = await fetch(origin + directoryPath, { redirect: 'error', signal })
    if (
      response.status !== 401 ||
      !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') ||
      response.headers.get('cache-control') !== 'no-store'
    )
      throw Error()
    z.strictObject({ error: z.literal('unauthorized') }).parse(await readJson(response, 1024, signal))
  } finally {
    stop.abort()
  }
}

async function lookup(
  candidate: Candidate,
  deadline: AbortSignal,
  probes: Map<string, Promise<void>>,
): Promise<Source | Device> {
  const saved = readDevice(candidate)
  return lookupDevice(saved, !candidate.expected, deadline, probes)
}
export async function lookupDevice(
  saved: z.infer<typeof credential>,
  legacy: boolean,
  deadline: AbortSignal,
  probes = new Map<string, Promise<void>>(),
): Promise<Source | Device> {
  credential.parse(saved)
  const origin = service(saved.url)
  if (origin.startsWith('http:')) {
    if (!probes.has(origin)) probes.set(origin, probeLoopback(origin, deadline))
    await probes.get(origin)
  }
  const device = { origin, local_id: saved.agent_id, legacy }
  const stop = new AbortController()
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(2400), stop.signal])
  try {
    const response = await fetch(origin + directoryPath, {
      headers: { Authorization: 'Bearer ' + saved.device_token },
      redirect: 'error',
      signal,
    })
    if (response.status === 401 || response.status === 403) return device
    if (response.status !== 200) throw Error()
    const data = responseSchema.parse(await readJson(response, 256 * 1024, signal))
    if (
      data.device_agent_id !== saved.agent_id ||
      data.agents.some((a) => a.name.includes(saved.device_token))
    )
      throw Error()
    return { ...device, agents: data.agents }
  } finally {
    stop.abort()
  }
}

export async function directory(root: string, legacyHome?: string) {
  const deadline = AbortSignal.timeout(3000)
  const sources: Source[] = []
  const revoked: Device[] = []
  let unavailable = 0
  const legacy = legacyHome && resolve(legacyHome)
  const candidates: Candidate[] = legacy ? [{ home: legacy }] : []
  const devices = resolve(root, 'devices')
  try {
    checkDirectory(resolve(root))
    checkDirectory(devices)
    for (const entry of readdirSync(devices).sort()) {
      if (!id.safeParse(entry).success) continue
      const home = join(devices, entry)
      if (home !== legacy) candidates.push({ home, expected: entry.toLowerCase() })
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unavailable++
  }

  const probes = new Map<string, Promise<void>>()
  const results: (Source | Device)[] = []
  const queue = candidates.entries()
  async function worker() {
    for (const [index, candidate] of queue) {
      try {
        deadline.throwIfAborted()
        results[index] = await lookup(candidate, deadline, probes)
      } catch (error) {
        // Launchers may have created an inbox before a pairing was completed.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unavailable++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker))

  // Keep complete sources only, within the launcher's 512 KiB read limit.
  let remaining = 480 * 1024
  for (const result of results) {
    if (!result) continue
    const size = Buffer.byteLength(JSON.stringify(result)) + 1
    if (size > remaining) {
      unavailable++
      continue
    }
    remaining -= size
    if ('agents' in result) sources.push(result)
    else revoked.push(result)
  }
  return { sources, revoked, unavailable }
}
