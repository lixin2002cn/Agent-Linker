import type { Me, Project } from '@linker/contracts'
import { api, post, request, sessionSignal, stopSession } from './common'
import './hints'
import { clearConversations } from './conversation'

// Public, non-authorizing digest. No account data, CSRF value or cookie crosses tabs.
const sessionKey = 'linker/session'
function clearPrivateState() {
  clearConversations()
  for (const key of Object.keys(sessionStorage))
    if (/^(board|inbox|thread|draft)\//.test(key) || key === 'return') sessionStorage.removeItem(key)
}

function reset() {
  if (sessionSignal.aborted) return
  document.body.hidden = true
  stopSession()
  clearPrivateState()
  history.replaceState(null, '', location.pathname)
  // Drop all component-local drafts, file previews and pending callbacks together.
  location.reload()
}

export async function signOut(scope: 'current' | 'all' = 'current') {
  await post('/auth/logout', { scope })
  localStorage.setItem(sessionKey, '')
  reset()
}

export function watchSession(me: null): () => void
export function watchSession(me: Me, restore: (projects: Project[]) => void): () => void
export function watchSession(me: Me | null, restore?: (projects: Project[]) => void) {
  const expected = me?.session_id ?? ''
  const previous = sessionStorage.getItem(sessionKey)
  if (previous !== null && previous !== expected) clearPrivateState()
  sessionStorage.setItem(sessionKey, expected)
  localStorage.setItem(sessionKey, expected)

  const changed = (event: StorageEvent) => {
    if (event.key === sessionKey && event.newValue !== expected) reset()
  }
  let pending: AbortController | undefined
  const lock = document.createElement('dialog')
  lock.className = 'session-lock'
  lock.setAttribute('aria-label', '连接中断')
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  const retry = document.createElement('button')
  retry.className = 'primary'
  retry.textContent = '重新连接'
  lock.append(status, retry)
  lock.oncancel = (event) => event.preventDefault()
  const unlock = () => {
    if (sessionSignal.aborted) return
    const masked = document.body.hidden || lock.open
    document.body.hidden = false
    if (lock.open) {
      delete document.documentElement.dataset.sessionLocked
      lock.close()
      lock.remove()
    }
    if (masked) window.dispatchEvent(new Event('linker-reader-closed'))
  }
  const recheck = async () => {
    if (pending || document.hidden || sessionSignal.aborted) return
    if (localStorage.getItem(sessionKey) !== expected) return reset()
    const check = new AbortController()
    pending = check
    retry.disabled = true
    const signal = AbortSignal.any([sessionSignal, check.signal, AbortSignal.timeout(6000)])
    try {
      const response = await fetch(api + '/auth/session', {
        cache: 'no-store',
        signal,
      })
      signal.throwIfAborted()
      if (response.status === 401) return reset()
      if (!response.ok) throw Error('Session check unavailable')
      const current: Me | null = await response.json()
      signal.throwIfAborted()
      if (current !== null && !current?.session_id) throw Error('Incomplete session response')
      if ((current?.session_id ?? '') !== expected || localStorage.getItem(sessionKey) !== expected)
        return reset()
      if ((lock.open || document.body.hidden) && restore) {
        const projects = await request<Project[]>(
          '/projects',
          'GET',
          undefined,
          undefined,
          undefined,
          signal,
        )
        if (!Array.isArray(projects) || projects.some((p) => !p?.id || !p.membership_id || !p.controls))
          throw Error('Incomplete membership response')
        if (localStorage.getItem(sessionKey) !== expected) return reset()
        // Commit revoked or replaced memberships before exposing any previous view.
        restore(projects)
      }
      unlock()
    } catch {
      if (sessionSignal.aborted || check.signal.aborted) return
      if (!me) return unlock()
      document.documentElement.dataset.sessionLocked = ''
      document.body.hidden = false
      status.textContent = '暂时无法核验登录状态。草稿已保留，连接恢复后可继续。'
      if (!lock.open) {
        document.body.append(lock)
        lock.showModal()
      }
    } finally {
      if (pending === check) {
        retry.disabled = false
        pending = undefined
      }
    }
  }
  const visibility = () => {
    // A check begun before the tab went into the background cannot vouch for
    // the membership when it comes back. Ignore its timeout and late response.
    pending?.abort()
    pending = undefined
    if (!document.hidden) {
      if (me && !lock.open) document.body.hidden = true
      void recheck()
    }
  }
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) visibility()
  }
  retry.onclick = recheck
  window.addEventListener('online', visibility)
  window.addEventListener('linker-session-revoked', reset)
  window.addEventListener('storage', changed)
  window.addEventListener('focus', recheck)
  window.addEventListener('pageshow', restored)
  document.addEventListener('visibilitychange', visibility)
  return () => {
    pending?.abort()
    unlock()
    window.removeEventListener('online', visibility)
    window.removeEventListener('linker-session-revoked', reset)
    window.removeEventListener('storage', changed)
    window.removeEventListener('focus', recheck)
    window.removeEventListener('pageshow', restored)
    document.removeEventListener('visibilitychange', visibility)
  }
}