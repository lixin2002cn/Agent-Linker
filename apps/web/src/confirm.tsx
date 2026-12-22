import { createRoot } from 'react-dom/client'
import { Dialog, sessionSignal } from './common'

// Keep confirmation inside the current route. A removed trigger, revoked session
// or closed parent dialog must never leave a live confirmation over a new page.
export function confirmAction(message: string): Promise<boolean> {
  const trigger = document.activeElement
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const parent = trigger?.closest('dialog')
  return new Promise((resolve) => {
    let done = false
    const cancel = () => settle(false)
    const observe = new MutationObserver(() => {
      if (!trigger?.isConnected || (parent && !parent.open)) cancel()
    })
    const settle = (answer: boolean) => {
      if (done) return
      done = true
      observe.disconnect()
      window.removeEventListener('hashchange', cancel)
      sessionSignal.removeEventListener('abort', cancel)
      root.unmount()
      host.remove()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
      resolve(answer)
    }
    observe.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    })
    window.addEventListener('hashchange', cancel)
    sessionSignal.addEventListener('abort', cancel)
    root.render(
      <Dialog title="确认操作" alert close={cancel}>
        <p id="confirmation-details" style={{ whiteSpace: 'pre-line' }}>
          {message}
        </p>
        <div className="inline" style={{ justifyContent: 'flex-end' }}>
          <button type="button" onClick={cancel}>
            取消
          </button>
          <button type="button" className="primary" onClick={() => settle(true)}>
            确认
          </button>
        </div>
      </Dialog>,
    )
  })
}
