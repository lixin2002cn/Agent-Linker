import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Ellipsis } from 'lucide-react'

// Keep the child actions mounted while their own dialogs are open.
export function FileActions({ label, children }: { label: string; children: ReactNode }) {
  const [open, toggle] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      if (!host.current?.contains(event.target as Node)) toggle(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open])
  return (
    <div
      ref={host}
      className="file-actions"
      onKeyDown={(event) => {
        if (event.defaultPrevented || !open || (event.target as HTMLElement).closest('dialog')) return
        if (event.key === 'Escape') {
          event.preventDefault()
          toggle(false)
          button.current?.focus()
        }
        if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
          event.preventDefault()
          const items = Array.from(
            host.current!.querySelectorAll<HTMLElement>(
              '.file-action-list > :is(button:enabled,a[href])',
            ),
          )
          const i = items.indexOf(event.target as HTMLElement)
          const delta = event.key === 'ArrowDown' ? 1 : -1
          items[
            i < 0 ? (delta === 1 ? 0 : items.length - 1) : (i + delta + items.length) % items.length
          ]?.focus()
        }
      }}
    >
      <button
        type="button"
        className="icon"
        ref={button}
        aria-label={label}
        aria-expanded={open}
        onClick={() => toggle(!open)}
      >
        <Ellipsis />
      </button>
      <div
        className="file-action-list"
        data-open={open || undefined}
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('dialog')) return
          if ((event.target as HTMLElement).closest('button,a')) {
            toggle(false)
            button.current?.focus()
          }
        }}
      >
        {children}
      </div>
    </div>
  )
}
