import { useLayoutEffect, useRef, useState } from 'react'

// A response may arrive after the user has left and reopened the same composer.
// Each edit has its own token, even when its text matches a previous version.
export function useChatDraft<T extends { body: string }>(key: string, empty: T) {
  const [draft, set] = useState<T & { token?: string }>(() => {
    try {
      const value = JSON.parse(sessionStorage.getItem(key) ?? 'null')
      if (typeof value?.body === 'string' && (!('mentions' in empty) || Array.isArray(value.mentions)))
        return value
    } catch {}
    return empty
  })
  const active = useRef(false)
  const latest = useRef(draft.token)
  useLayoutEffect(() => {
    active.current = true
    function received(event: Event) {
      const sent = (event as CustomEvent).detail
      if (sent.key === key && sent.token === latest.current) {
        latest.current = undefined
        set(empty)
      }
    }
    window.addEventListener('linker-chat-received', received)
    return () => {
      active.current = false
      window.removeEventListener('linker-chat-received', received)
    }
  }, [key, empty])

  function save(value: T) {
    const next = { ...value, token: crypto.randomUUID() }
    latest.current = next.token
    set(next)
    try {
      sessionStorage.setItem(key, JSON.stringify(next))
    } catch {}
  }

  function receipt() {
    // Also give attachment-only sends and restored legacy drafts a unique token.
    if (!draft.token) save(draft)
    const token = latest.current
    const route = location.hash
    return () => {
      if (latest.current !== token) return false
      try {
        const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null')
        if (stored && stored.token !== token) return false
        sessionStorage.removeItem(key)
      } catch {}
      window.dispatchEvent(new CustomEvent('linker-chat-received', { detail: { key, token } }))
      return active.current && location.hash === route
    }
  }
  return { draft, save, receipt }
}
