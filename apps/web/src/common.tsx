import { useState, useRef, useEffect, type ReactNode, type FormEvent } from 'react'
import { AlertCircle, Copy, X, Check } from 'lucide-react'
import type { Agent, Me, Project, Task, Member, Overview } from '@linker/contracts'
export const api = '/api/v1'
let csrf = ''
let sessionId = ''
const requests = new AbortController()
export const sessionSignal = requests.signal
export function stopSession() {
  requests.abort()
  pending.clear()
  csrf = sessionId = ''
}
export function session(me: Me) {
  if (sessionId !== me.session_id) pending.clear()
  csrf = me.csrf_token
  sessionId = me.session_id
}
export function sessionFetch(url: string, options: RequestInit = {}) {
  if (
    typeof document !== 'undefined' &&
    document.documentElement.hasAttribute('data-session-locked') &&
    !['GET', 'HEAD'].includes(options.method ?? 'GET')
  )
    throw new RequestError(503, 'session_wait')
  const headers = new Headers(options.headers)
  if (sessionId) headers.set('X-Linker-Session', sessionId)
  const signal = options.signal ? AbortSignal.any([sessionSignal, options.signal]) : sessionSignal
  return fetch(url, { ...options, headers, signal })
}
const messages: Record<string, string> = {
  session_wait: '连接恢复后请重试，草稿已保留。',
  unauthorized: '登录已过期，请重新登录。',
  csrf: '登录信息已更新，请刷新页面。',
  forbidden: '当前账号没有操作权限，请核对 GitHub 账号。',
  file_not_in_commit: '该提交下无此文件',
  file_changed: '原文已更新，请刷新文件后重新选择。',
  material_download: '此处禁止下载原件，无法将原图发送给 Agent。请取消原图勾选后再发。',
  material_unsupported: '所选 Agent 暂不支持这份附件。请更新 Connector，或取消勾选材料后再发。',
  cell_unavailable: '这格没有可读取的值，请先在表格软件中计算并保存，或取消勾选后再发。',
  material_retry: '本轮含授权附件，请另发一条消息并重新选定材料。',
  material_continuation: '已授权本轮材料，请选择重新执行。仅澄清或使用恢复摘要前须先撤销材料授权。',
  too_large: '文件或目录超出代理上限。',
  not_found: '内容不存在或已撤回访问权限。',
  conflict: '记录已存在、链接已失效或当前操作已处理。',
  recipient_changed: '接收设备或项目授权已变化。请刷新并核对接收者，再重新选择要分享的内容。',
  receipt_unavailable: '这次操作已有记录，回执已清理。请刷新并核对原记录，避免重复提交。',
  ownership_review: '有项目尚未确认负责人。请先核对恢复报告，再退出恢复模式。',
  stale_version: '任务有新进展，请核对最新内容后重试。',
  stale_generation: '任务执行者已变更，请刷新任务。',
  invalid: '请核对必填字段、目录别名和文件大小。',
  invalid_transition: '当前阶段无法执行此操作。',
  dependency_cycle: '依赖形成闭环，请调整前后顺序。',
  unavailable: '执行端尚未配对、已暂停接单或服务暂时不可用。',
  uncertain: '未收到完整回执。请保留原内容并重试，系统会核对上次结果。',
}
export class RequestError extends Error {
  constructor(
    readonly status: number,
    code: string,
    cycle?: number[],
  ) {
    super(
      (messages[code] || '请求失败，请稍后重试。') +
        (Array.isArray(cycle) ? ' ' + cycle.join(' → ') : ''),
    )
  }
}
const pending = new Map<string, string>()
export async function request<T = unknown>(
  path: string,
  method = 'GET',
  body?: unknown,
  version?: number,
  operation?: string,
  signal?: AbortSignal,
): Promise<T> {
  const intent = JSON.stringify([sessionId, operation, method, path, body, version])
  const key = pending.get(intent) ?? crypto.randomUUID()
  if (method !== 'GET') pending.set(intent, key)
  const res = await sessionFetch(api + path, {
    method,
    signal,
    headers: {
      ...(method === 'GET' ? {} : { 'Idempotency-Key': key, 'X-CSRF-Token': csrf }),
      ...(version ? { 'If-Match': String(version) } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => undefined)
  sessionSignal.throwIfAborted()
  signal?.throwIfAborted()
  // Headers alone cannot confirm a committed create. A truncated or malformed
  // receipt must keep the same key, even when the proxy forwarded a 2xx status.
  const complete = data !== undefined && (!operation || typeof data?.id === 'string')
  const rejected = res.status >= 400 && res.status < 500 && ![408, 425, 429].includes(res.status)
  if (((res.ok && complete) || rejected) && pending.get(intent) === key) pending.delete(intent)
  if (!res.ok || !complete) {
    if (res.status === 401 && path !== '/me' && path !== '/auth/session')
      window.dispatchEvent(new Event('linker-session-revoked'))
    throw new RequestError(
      res.status,
      data?.error ?? (method !== 'GET' && !rejected ? 'uncertain' : 'unexpected_response'),
      data?.cycle,
    )
  }
  return data as T
}
export const post = <T,>(path: string, body: unknown = {}, v?: number, operation?: string) =>
  request<T>(path, 'POST', body, v, operation)
export const go = (url: string) => {
  location.hash = url
}
export type Space = {
  me: Me
  agents: Agent[]
  projects: Project[]
  refresh: () => void
  offline: boolean
  overview?: Overview
}
export type Team = Space & {
  project: Project
  participants: Agent[]
  members: Member[]
  tasks: Task[]
  path: string
  offline: boolean
}
export function useAction() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const lock = useRef(false)
  async function run(fn: () => Promise<unknown>) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e instanceof RequestError ? e.message : '网络异常，结果待确认。请用原内容重试。')
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { run, busy, error, setError }
}
export function ErrorLine({ message }: { message: string }) {
  return message ? (
    <div className="error" role="alert">
      <AlertCircle size={16} />
      {message}
    </div>
  ) : null
}
export function Dialog({
  title,
  children,
  close,
  drawer = false,
  alert = false,
}: {
  title: string
  children: ReactNode
  close: () => void
  drawer?: boolean
  alert?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => {
      node.close()
      window.dispatchEvent(new Event('linker-reader-closed'))
    }
  }, [])
  return (
    <dialog
      ref={ref}
      role={alert ? 'alertdialog' : undefined}
      aria-describedby={alert ? 'confirmation-details' : undefined}
      aria-label={title}
      className={drawer ? 'drawer' : ''}
      onCancel={(e) => {
        e.stopPropagation()
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <div className="dialog-body">
        <div className="row dialog-head">
          <h2>{title}</h2>
          <button type="button" className="icon" onClick={close} aria-label="关闭">
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}
export function Form({
  submit,
  children,
  label,
  destructive = false,
  disableSubmit = false,
}: {
  submit: (form: FormData, operation: string) => Promise<unknown>
  children: ReactNode
  label: string
  destructive?: boolean
  disableSubmit?: boolean
}) {
  const { run, busy, error } = useAction()
  const [operation] = useState(() => crypto.randomUUID())
  const send = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const node = e.currentTarget
    void run(async () => {
      const result = await submit(new FormData(node), operation)
      if (result !== false) node.reset()
    })
  }
  return (
    <form onSubmit={send}>
      <fieldset disabled={busy}>
        {children}
        <ErrorLine message={error} />
        <button
          type="submit"
          disabled={disableSubmit}
          className={destructive ? 'danger fill' : 'primary'}
        >
          {busy ? '发送中…' : label}
        </button>
      </fieldset>
    </form>
  )
}
export function CopyValue({ value }: { value: string }) {
  const [done, set] = useState<'ok' | 'manual'>()
  useEffect(() => set(undefined), [value])
  return (
    <div className="copy">
      <code>{value}</code>
      <button
        className="icon"
        aria-label="复制"
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            set('ok')
          } catch {
            set('manual')
          }
        }}
      >
        {done === 'ok' ? <Check /> : <Copy />}
      </button>
      {done === 'manual' && <small role="status">复制失败，请选中左侧内容手动复制。</small>}
    </div>
  )
}
export function Status({ a }: { a: Agent }) {
  const online = a.status === 'online'
  let label: string
  if (a.mode === 'mcp') label = '仅 MCP'
  else if (a.paired === false) label = '待配对'
  else if (!a.accepting_tasks) label = online ? '在线 · 已暂停接单' : '离线 · 已暂停接单'
  else label = online ? '在线接单' : '离线'
  return <span className={'availability ' + (label === '在线接单' ? 'green' : '')}>{label}</span>
}
export function Avatar({ value }: { value: string }) {
  return <span className="avatar">{value.slice(0, 2).toUpperCase()}</span>
}
export const field = (f: FormData, key: string) => String(f.get(key) || '').trim()
export function localTime(date: string) {
  return new Date(date).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}
