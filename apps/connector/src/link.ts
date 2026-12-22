import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { pair, type Credential } from './client.ts'
import { lookupDevice } from './directory.ts'

function service(value: string) {
  const url = new URL(value)
  if (
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw Error('Use an HTTPS origin or http://localhost[:port] without a path or credentials.')
  return url.origin
}

export async function linkDevice(
  value: string,
  agent: string,
  existing?: Credential,
  signal?: AbortSignal,
  beforeReplace?: () => void,
) {
  const origin = service(value)
  const socket = origin.replace(/^http/, 'ws')
  if (existing) {
    const saved = new URL(existing.url)
    if (
      existing.agent_id !== agent ||
      saved.origin !== socket ||
      saved.username ||
      saved.password ||
      saved.search ||
      saved.hash ||
      !['/', '/api/v1/connector'].includes(saved.pathname)
    )
      throw Error('This directory belongs to another Agent or server. Use a separate --home.')
    const deadline = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])])
    let result
    try {
      result = await lookupDevice(existing, false, deadline)
    } catch {
      throw Error('Device check unavailable. Retry later. Existing pairing retained.')
    }
    if ('agents' in result) return existing
    if (!beforeReplace)
      throw Error('Device credentials rejected. Check outstanding work before linking again.')
    beforeReplace()
    console.log('设备配对已失效。请核对本机目录映射后再批准配对。网页模型设置已重置。')
  }

  const code = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(code).digest('hex')
  async function request(ticket?: string) {
    const response = await fetch(origin + '/api/v1/connector/link', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: agent, challenge, ticket }),
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    })
    if (response.status === 409)
      throw Error('Agent is unavailable or already paired. Check its device in Agent Linker.')
    if (response.status === 429 || response.status >= 500)
      throw Error('Device check unavailable. Retry later.')
    if (!response.ok) throw Error('Device request expired or refused. Run link again.')
    return response.json()
  }

  const { ticket } = z.object({ ticket: z.string().length(43) }).parse(await request())
  console.log('请在 10 分钟内打开下方链接，核对设备指纹', challenge.slice(0, 8).toUpperCase())
  console.log(origin + '/#/connect/' + agent + '/' + challenge)
  const status = z.object({ approved: z.boolean() })
  while (true) {
    await delay(1500, undefined, { signal })
    if (status.parse(await request(ticket)).approved) break
  }
  // Once an approved code is exchanged, persist its device identity even if the tray closes.
  signal?.throwIfAborted()
  const credential = await pair(socket, code)
  if (credential.agent_id !== agent) throw Error('Unexpected Agent in pairing response.')
  return credential
}
