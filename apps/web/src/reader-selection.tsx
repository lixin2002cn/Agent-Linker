import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { Scan } from 'lucide-react'
import type { Anchor, FilePreview, Rect } from '@linker/contracts'
import type { LocalPreview } from './reader'

type Preview = FilePreview | LocalPreview
export type SelectionActions = {
  initialAnchor?: Anchor
  onAnnotate?: (preview: Preview, anchor: Anchor) => void
  onCrop?: (rect: Rect, page?: number) => void
  initialDrawing?: boolean
}

export function selectedRect(anchor: Anchor | undefined, page: number) {
  if (anchor?.type === 'image' || (anchor?.type === 'pdf' && anchor.page === page)) return anchor.rect
}

function coords(e: PointerEvent) {
  const frame = e.currentTarget.getBoundingClientRect()
  const bound = (n: number) => Math.min(1, Math.max(0, n))
  return {
    x: bound((e.clientX - frame.left) / frame.width),
    y: bound((e.clientY - frame.top) / frame.height),
  }
}

export function validDrag(e: PointerEvent, rect: Rect) {
  const el = e.currentTarget
  const frame = el.getBoundingClientRect()
  return (
    rect.w > 0.005 &&
    rect.h > 0.005 &&
    rect.w * frame.width >= 4 &&
    rect.h * frame.height >= 4 &&
    el.contains(document.elementFromPoint(e.clientX, e.clientY))
  )
}

// Mouse selection doesn't emit pointercancel on Escape. Listen only while the
// primary button is held, even if focus or the pointer has left the reader.
export function useMarkGesture(cancel: () => void) {
  const active = useRef<AbortController>(undefined)
  const cancelled = useRef(false)
  useEffect(() => () => active.current?.abort(), [])
  function start({ button, isPrimary, pointerId }: PointerEvent) {
    if (button || !isPrimary) return
    active.current?.abort()
    const control = new AbortController()
    active.current = control
    cancelled.current = false
    const options = { signal: control.signal, capture: true }
    const end = (event: globalThis.PointerEvent) => {
      if (event.pointerId === pointerId) control.abort()
    }
    const stop = () => {
      control.abort()
      cancelled.current = true
      cancel()
    }
    window.addEventListener('pointerup', end, options)
    window.addEventListener('pointercancel', end, options)
    window.addEventListener('blur', stop, { signal: control.signal })
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        stop()
      },
      options,
    )
  }
  return { start, cancelled }
}

export function KeyboardRegion({ choose }: { choose: (rect: Rect) => void }) {
  const [area, edit] = useState({ x: 0, y: 0, w: 50, h: 50 })
  const valid =
    area.x >= 0 &&
    area.y >= 0 &&
    area.w > 0.5 &&
    area.h > 0.5 &&
    area.x + area.w <= 100 &&
    area.y + area.h <= 100
  return (
    <details className="region-fields">
      <summary>输入坐标</summary>
      <div>
        {(['x', 'y', 'w', 'h'] as const).map((key) => (
          <label key={key}>
            {{ x: '左', y: '上', w: '宽', h: '高' }[key]} %
            <input
              type="number"
              min={0}
              max={100}
              step="any"
              value={Number.isFinite(area[key]) ? area[key] : ''}
              onChange={(e) => edit({ ...area, [key]: e.currentTarget.valueAsNumber })}
            />
          </label>
        ))}
        <button
          type="button"
          disabled={!valid}
          onClick={() => choose({ x: area.x / 100, y: area.y / 100, w: area.w / 100, h: area.h / 100 })}
        >
          使用区域
        </button>
      </div>
    </details>
  )
}

export function SelectionLayer({ rect, choose }: { rect?: Rect; choose?: (rect?: Rect) => void }) {
  const start = useRef<{ x: number; y: number; pointer: number }>(undefined)
  const [draft, draw] = useState<Rect>()
  const [tiny, warn] = useState(false)
  function area(e: PointerEvent) {
    const a = start.current!
    const b = coords(e)
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(a.x - b.x),
      h: Math.abs(a.y - b.y),
    }
  }
  function reset() {
    start.current = undefined
    draw(undefined)
  }
  const gesture = useMarkGesture(reset)
  const r = draft ?? rect
  if (!choose && !r) return null
  return (
    <div
      className={'fr-selection' + (choose ? ' drawing' : '')}
      onPointerDown={(e) => {
        if (!choose || e.button || !e.isPrimary || start.current) return
        gesture.start(e)
        e.currentTarget.setPointerCapture(e.pointerId)
        start.current = { ...coords(e), pointer: e.pointerId }
        warn(false)
      }}
      onPointerMove={(e) => {
        if (start.current?.pointer === e.pointerId) draw(area(e))
      }}
      onLostPointerCapture={reset}
      onPointerCancel={reset}
      onPointerUp={(e) => {
        if (start.current?.pointer !== e.pointerId) return
        const next = area(e)
        reset()
        if (validDrag(e, next)) choose?.(next)
        else warn(true)
      }}
    >
      {r && (
        <span
          className="fr-rect"
          style={{
            left: r.x * 100 + '%',
            top: r.y * 100 + '%',
            width: r.w * 100 + '%',
            height: r.h * 100 + '%',
          }}
        />
      )}
      {tiny && choose && <small role="status">选区太小，请重新拖动。</small>}
    </div>
  )
}

export function SelectionToolbar({
  preview,
  anchor,
  onCrop,
  drawing,
  toggle,
  clear,
  jump,
  close,
}: SelectionActions & {
  preview: Preview
  anchor?: Anchor
  drawing: boolean
  toggle: () => void
  clear: () => void
  jump: (page: number) => void
  close: () => void
}) {
  const { format, page } = preview
  const rect = selectedRect(anchor, page ?? 1)
  const pdf = format === 'pdf'
  const canDraw = pdf || format === 'image'
  if (!onCrop) {
    if (!canDraw || !anchor) return null
    return (
      <div className="fr-selection-tools">
        <Scan />
        <span>
          Agent 授权范围 · {pdf && anchor.type === 'pdf' ? '第 ' + anchor.page + ' 页选区' : '图片选区'}
        </span>
        {!rect && anchor.type === 'pdf' && (
          <button type="button" onClick={() => jump(anchor.page)}>
            返回选区
          </button>
        )}
      </div>
    )
  }
  if (!canDraw || (pdf && !page)) return null
  const outside = !!page && page > 500
  return (
    <div className="fr-selection-tools">
      <button type="button" aria-pressed={drawing} onClick={toggle}>
        <Scan />
        框选区域
      </button>
      <span>
        {drawing ? '拖动框选，可重新绘制。' : '开启框选后拖动选择区域。'}
        {outside ? '仅支持前 500 页。' : '应用后可勾选「仅分享选区」，默认分享原件。'}
      </span>
      <button type="button" onClick={clear} disabled={!rect}>
        清除选区
      </button>
      <button
        type="button"
        className="primary"
        disabled={!rect || !!outside}
        onClick={() => {
          if (!rect || !anchor || outside) return
          onCrop(rect, pdf ? page : undefined)
          close()
        }}
      >
        应用选区
      </button>
    </div>
  )
}
