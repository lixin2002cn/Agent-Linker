import { sessionSignal } from './common'
import { confirmAction } from './confirm'

// A tab has a single local preview. Its files and annotations never leave memory.
let active: { message: string } | undefined
let attempt = 0

export function registerLocalPreview(message: string) {
  const batch = { message }
  active = batch
  const warn = (event: BeforeUnloadEvent) => {
    // Revoked sessions and membership rechecks must be able to clear the page.
    if (sessionSignal.aborted || document.documentElement.hasAttribute('data-session-locked')) return
    event.preventDefault()
    event.returnValue = true
  }
  if (message) window.addEventListener('beforeunload', warn)
  return () => {
    window.removeEventListener('beforeunload', warn)
    if (active === batch) active = undefined
  }
}

export async function canLeaveLocalPreview() {
  const batch = active
  const hash = location.hash
  const request = ++attempt
  if (batch?.message && !(await confirmAction(batch.message))) return false
  return !sessionSignal.aborted && active === batch && request === attempt && hash === location.hash
}

export const hasLocalChanges = () => !!active?.message
