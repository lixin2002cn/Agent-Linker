import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  Minus,
  PanelLeft,
  Plus,
  Presentation,
  Table,
  X,
} from 'lucide-react'
import type { Anchor, FilePreview } from '@linker/contracts'
import { request, RequestError, type Team } from './common'
import { excerpt, fileQuery } from './file-links'
import {
  selectedRect,
  KeyboardRegion,
  SelectionLayer,
  SelectionToolbar,
  type SelectionActions,
} from './reader-selection'
import {
  AudioPlayer,
  Reader,
  box,
  type Mark,
  DocumentContents,
  type LocalPreview,
  previewMessage,
  Report,
  tableSummary,
} from './reader'
import { MarkTools, type ReaderTools } from './reader-tools'
import './files.css'
import './full-reader.css'

type Preview = FilePreview | LocalPreview
type Props = SelectionActions & {
  team: Team
  name: string
  load: (page: number, signal: AbortSignal) => Promise<Preview>
  close: () => void
  download?: string
  extras?: ReactNode
  expectedDigest?: string
  onUnavailable?: (message: string) => void
  initialPage?: number
  onReturnPage?: (page: number) => void
  initialSource?: boolean
  selectionLocked?: boolean
  workspaceReport?: 'text' | 'sandbox'
  tools?: ReaderTools
  notes?: Mark[]
  focus?: string
  zoomMemory?: React.RefObject<Zoom | undefined>
}
type Entry = { preview?: Preview; error?: string }
type Book = Pick<Preview, 'format' | 'size' | 'mime' | 'pages' | 'sheets'> & { id: string }
type Size = { width: number; height: number }
export type Zoom = 'page' | 'width' | number

export function loadPreview(path: string, signal: AbortSignal, body?: { page: number }) {
  return request<FilePreview>(path, body ? 'POST' : 'GET', body, undefined, undefined, signal)
}

function bookInfo(p: Preview): Book {
  const { format, mime, size, pages, sheets } = p
  const id = 'local' in p ? p.file_path : fileQuery(p)
  return { format, mime, size, pages, sheets, id }
}

// Only the selected page and a bounded window of visible neighbours live in this
// dialog. Background pages use the same authorized loader as foreground reads.
function usePages(
  { load, expectedDigest, close, onUnavailable }: Props,
  page: number,
  visible: number[],
) {
  const [book, identify] = useState<Book>()
  const [entries, update] = useState(new Map<number, Entry>())
  const [fatal, stop] = useState('')
  const running = useRef(new Set<number>())
  const lifetime = useRef<AbortController>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => {
      controller.abort()
      running.current.clear()
    }
  }, [])
  const wanted = [...new Set([page, ...visible])].slice(0, 12)
  const receive = useEffectEvent((n: number, entry: Entry, revoked: boolean) => {
    if (fatal) return
    const p = entry.preview
    if (
      revoked ||
      (p &&
        ((expectedDigest && expectedDigest !== p.content_sha256) ||
          (!('local' in p) && !p.content_sha256) ||
          (book && book.id !== bookInfo(p).id) ||
          (p.page !== undefined && p.page !== n)))
    ) {
      lifetime.current?.abort()
      update(new Map())
      identify(undefined)
      const reason = entry.error || '文件版本已变化，请关闭后重新打开。'
      stop(reason)
      onUnavailable?.(reason)
      if (revoked && book) close()
      return
    }
    // Ignore stale results, including late sheet changes. Still release the slot.
    if (wanted.includes(n) && p && (!book || (!book.pages && p.pages))) identify(bookInfo(p))
    update((old) => {
      const next = new Map<number, Entry>()
      for (const key of wanted) {
        const item = key === n ? entry : old.get(key)
        if (item) next.set(key, item)
      }
      return next
    })
  })
  const start = useEffectEvent(async (n: number) => {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted) return
    const pending = running.current
    pending.add(n)
    let entry: Entry,
      revoked = false
    try {
      entry = { preview: await load(n, signal) }
    } catch (e) {
      revoked = e instanceof RequestError && [401, 403, 404, 409, 410].includes(e.status)
      entry = { error: e instanceof RequestError ? e.message : '读取失败，请重试。' }
    }
    if (signal.aborted) return
    pending.delete(n)
    receive(n, entry, revoked)
  })
  useEffect(() => {
    if (fatal) return
    for (const n of wanted) {
      if (running.current.size >= 2) break
      if (!entries.has(n) && !running.current.has(n)) void start(n)
    }
  }, [wanted.join(','), entries, fatal])
  const retry = (n: number) =>
    update((old) => {
      const next = new Map(old)
      next.delete(n)
      return next
    })
  return { book, entries, fatal, retry }
}

function useViewport(content?: Preview) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, set] = useState<Size>({ width: 0, height: 0 })
  // Page changes can add or remove a toolbar. Size the canvas before accepting
  // a drag, without waiting a frame for the next ResizeObserver notification.
  useLayoutEffect(() => {
    const node = ref.current!
    if (size.width !== node.clientWidth || size.height !== node.clientHeight)
      set({ width: node.clientWidth, height: node.clientHeight })
  }, [content])
  useLayoutEffect(() => {
    const node = ref.current!
    const resize = () => set({ width: node.clientWidth, height: node.clientHeight })
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return { ref, ...size }
}

function readerIcon(format?: Preview['format']) {
  switch (format) {
    case 'xlsx':
    case 'csv':
      return <Table />
    case 'pptx':
      return <Presentation />
    case 'audio':
      return <FileAudio />
    case 'video':
      return <FileVideo />
    case 'image':
      return <FileImage />
    default:
      return <FileText />
  }
}

function PageJump({ page, count, jump }: { page: number; count: number; jump: (n: number) => void }) {
  return (
    <div className="fr-pager">
      <button type="button" aria-label="上一页" disabled={page <= 1} onClick={() => jump(page - 1)}>
        <ChevronLeft />
      </button>
      <input
        key={page}
        aria-label="转到页码"
        defaultValue={page}
        inputMode="numeric"
        style={{ width: Math.max(2, String(count).length) + 1.5 + 'ch' }}
        onFocus={(e) => e.target.select()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            e.currentTarget.blur()
          }
        }}
        onBlur={(e) => {
          const n = Number(e.target.value)
          e.target.value = String(page)
          if (Number.isSafeInteger(n) && n >= 1 && n <= count) jump(n)
        }}
      />
      <span>/ {count}</span>
      <button type="button" aria-label="下一页" disabled={page >= count} onClick={() => jump(page + 1)}>
        <ChevronRight />
      </button>
    </div>
  )
}

function Thumbnails({
  page,
  count,
  wide,
  jump,
  entries,
  show,
}: {
  page: number
  count: number
  wide: boolean
  jump: (n: number) => void
  entries: Map<number, Entry>
  show: (items: number[]) => void
}) {
  const panel = useViewport()
  const height = wide ? 120 : 206
  const [first, set] = useState(1)
  const length = Math.min(9, Math.ceil(panel.height / height) + 1)
  const items = Array.from({ length }, (_, i) => first + i).filter((n) => n <= count)
  useLayoutEffect(() => {
    const el = panel.ref.current!
    const top = (page - 1) * height
    if (top < el.scrollTop || top + height > el.scrollTop + panel.height)
      el.scrollTop = top - (panel.height - height) / 2
    set(Math.max(1, Math.floor(el.scrollTop / height) + 1))
  }, [page, panel.height, height])
  useEffect(() => {
    show(items)
  }, [items.join(',')])
  return (
    <div
      className="fr-strip"
      aria-label="页面缩略图"
      ref={panel.ref}
      onScroll={(e) => set(Math.max(1, Math.floor(e.currentTarget.scrollTop / height) + 1))}
    >
      <div style={{ height: height * count }}>
        {items.map((n) => {
          const image = entries.get(n)?.preview?.image
          return (
            <button
              type="button"
              key={n}
              aria-label={'第 ' + n + ' 页'}
              aria-current={page === n ? 'page' : undefined}
              style={{ top: height * (n - 1), height }}
              onClick={() => jump(n)}
            >
              {image ? <img alt="" draggable={false} src={image} /> : <FileText />}
              <span>{n}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

const noop = () => {}
const countPages = (book?: Book) => Math.max(1, book?.pages ?? book?.sheets?.length ?? 1)
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))

function Session(props: Props) {
  const { team, name, close, download, extras } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const [page, turn] = useState(props.initialPage ?? 1)
  const [zoom, scale] = useState<Zoom | undefined>(props.zoomMemory?.current)
  const [staticBody, bodyView] = useState(props.workspaceReport === 'text')
  useEffect(() => {
    if (props.zoomMemory) props.zoomMemory.current = zoom
  }, [zoom, props.zoomMemory])
  const [source, toggleSource] = useState(!!props.initialSource)
  const [grid, showGrid] = useState(!!props.onAnnotate || !!props.selectionLocked)
  const [selection, select] = useState(props.initialAnchor)
  const anchor = props.selectionLocked ? props.initialAnchor : selection
  const [drawing, toggleDrawing] = useState(!!props.onCrop && !!props.initialDrawing)
  const [wide, resize] = useState(() => matchMedia('(min-width: 761px)').matches)
  const [open, toggle] = useState(() => matchMedia('(min-width: 1080px)').matches)
  const [pins, showPins] = useState<number[]>([])
  const [visible, showPages] = useState<number[]>([])
  const { book, entries, fatal, retry } = usePages(props, page, [
    ...visible,
    ...(open && wide ? pins : []),
  ])
  const entry = entries.get(page)
  const p = entry?.preview
  const count = countPages(book)
  const format = book?.format
  const sheet = format === 'xlsx'
  const outline = (format === 'docx' || format === 'pptx') && !!p?.content && !p.image
  const continuous = format === 'docx' && !outline
  const picture = continuous || (format === 'pptx' && !outline) || format === 'pdf' || format === 'image'
  const pinnedPage = props.selectionLocked && anchor?.type === 'pdf'
  const withRail = picture && count > 1 && !pinnedPage
  const message = fatal || entry?.error || (p && previewMessage(p))
  const useImage = picture || !!(sheet && p?.image && (!grid || !p.rows))
  const { tools, onAnnotate } = props
  const editing =
    tools && onAnnotate && !props.selectionLocked && !tools.busy && tools.mode !== 'pointer'
  const selected = selectedRect(anchor, page)
  const selectable = (format === 'image' || format === 'pdf') && (!!editing || !!selected || drawing)
  const report =
    !!props.workspaceReport && !staticBody && !source && p?.format === 'html' && !('local' in p)
  function mark(value: Anchor) {
    if (p && editing) onAnnotate?.(p, value)
  }
  const frame = useViewport(p)
  const [dimensions, measure] = useState(new Map<number, Size>())
  const [broken, fail] = useState(new Set<number>())
  const automatic: Size =
    format === 'pptx' ? { width: 1440, height: 810 } : { width: 1018, height: 1440 }
  const pad = frame.width > 760 ? 22 : 10
  const mode = zoom ?? (continuous ? 'width' : 'page')
  function imageScale(size: Size) {
    if (typeof mode === 'number') return mode
    const fit = Math.max(1, frame.width - pad * 2) / size.width
    if (mode === 'width') return zoom === undefined ? Math.min(fit, 920 / size.width) : fit
    return Math.min(
      fit,
      Math.max(1, frame.height - pad * 2) / size.height,
      format === 'image' ? 1.6 : Infinity,
    )
  }
  const ratio = useImage
    ? imageScale(dimensions.get(page) ?? automatic)
    : typeof zoom === 'number'
      ? zoom
      : 1
  const zoomable = !report && (!message || source) && (useImage || p?.content !== undefined || p?.rows)
  const minZoom = continuous ? 0.15 : 0.01
  const change = (value: number) => scale(clamp(value, minZoom, 5))
  const rows = useMemo(() => {
    let y = pad
    return Array.from({ length: continuous ? Math.min(500, count) : 1 }, (_, i) => {
      const n = continuous ? i + 1 : page
      const original = dimensions.get(n) ?? automatic
      const factor = imageScale(original)
      const width = Math.round(original.width * factor),
        height = Math.round(original.height * factor)
      const top = y
      y += height + pad
      return { n, top, width, height }
    })
  }, [frame.width, frame.height, continuous, count, dimensions, page, format, zoom])
  const current = rows[continuous ? page - 1 : 0] ?? rows[0]
  const canvasWidth = Math.max(frame.width, ...rows.map((r) => r.width + 2 * pad))
  const last = rows.at(-1)!
  const canvasHeight = Math.max(frame.height, last.top + last.height + pad)
  const previous = useRef<{
    top: number
    width: number
    height: number
    left: number
    frameWidth: number
  }>(undefined)
  const lastPage = useRef(page)
  const scrollPage = useRef(0)
  const ignoreScroll = useRef<number | undefined>(undefined)
  const jump = (n: number) => {
    if (pinnedPage || n < 1 || n > count || n === page) return
    scrollPage.current = 0
    retry(n)
    turn(n)
  }
  // Only an explicit dismissal carries the reading position back. Navigation,
  // revoked access and annotation have separate close paths.
  function dismiss() {
    if (
      !fatal &&
      !entry?.error &&
      !broken.has(page) &&
      !pinnedPage &&
      count > 1 &&
      page <= count &&
      page !== props.initialPage
    )
      props.onReturnPage?.(page)
    close()
  }
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    const media = matchMedia('(min-width: 761px)')
    const sync = () => resize(media.matches)
    media.addEventListener('change', sync)
    return () => {
      media.removeEventListener('change', sync)
      el.close()
      requestAnimationFrame(() => window.dispatchEvent(new Event('linker-reader-closed')))
    }
  }, [])
  useEffect(() => {
    window.addEventListener('hashchange', close)
    return () => window.removeEventListener('hashchange', close)
  }, [close])
  function updateVisible(el: HTMLDivElement) {
    if (!continuous) return
    const start = el.scrollTop,
      end = start + el.clientHeight
    const next = rows
      .filter((r) => r.top < end + 140 && r.top + r.height > start - 140)
      .map((r) => r.n)
      .slice(0, 10)
    showPages((old) => (old.join(',') === next.join(',') ? old : next))
  }
  useLayoutEffect(() => {
    const el = frame.ref.current!
    const before = previous.current
    const left = (canvasWidth - current.width) / 2
    if ((useImage && !before) || lastPage.current !== page) {
      if (scrollPage.current !== page) {
        el.scrollTop = continuous ? current.top - pad : 0
        el.scrollLeft = 0
      }
    } else if (useImage && before?.height && before.width) {
      const x = el.scrollLeft + before.frameWidth / 2 - before.left
      const y = el.scrollTop - before.top
      el.scrollTop = current.top + (y * current.height) / before.height
      el.scrollLeft = left + (x * current.width) / before.width - frame.width / 2
    }
    ignoreScroll.current = el.scrollTop
    lastPage.current = page
    previous.current = useImage ? { ...current, left, frameWidth: frame.width } : undefined
    updateVisible(el)
  }, [page, rows, useImage])
  function track(el: HTMLDivElement) {
    if (!continuous) return
    updateVisible(el)
    const expected = ignoreScroll.current
    ignoreScroll.current = undefined
    if (expected === el.scrollTop) return
    const line = el.scrollTop + el.clientHeight * 0.45
    const active = rows.find((r) => r.top + r.height >= line) ?? last
    if (active.n !== page) {
      scrollPage.current = active.n
      turn(active.n)
    }
  }
  const tabs = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    tabs.current
      ?.querySelector('[aria-pressed=true]')
      ?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [page, book?.sheets])
  function keys(e: React.KeyboardEvent) {
    e.stopPropagation()
    if (
      e.defaultPrevented ||
      e.ctrlKey ||
      e.altKey ||
      e.metaKey ||
      (e.target as Element).closest('input, textarea, select, audio, [contenteditable], [role="grid"]')
    )
      return
    if (count > 1 && (e.key === 'ArrowLeft' || (!continuous && e.key === 'PageUp'))) jump(page - 1)
    else if (count > 1 && (e.key === 'ArrowRight' || (!continuous && e.key === 'PageDown')))
      jump(page + 1)
    else if (zoomable && ['+', '='].includes(e.key)) change(ratio * 1.2)
    else if (zoomable && e.key === '-') change(ratio / 1.2)
    else if (zoomable && e.key === '0') change(1)
    else return
    e.preventDefault()
  }
  function retryPage(n: number) {
    fail((old) => {
      const next = new Set(old)
      next.delete(n)
      return next
    })
    retry(n)
  }
  function errorBox(n: number, text: string) {
    const item = entries.get(n)
    const retryable =
      item?.error || (item?.preview?.preview_error && !('local' in item.preview)) || broken.has(n)
    return (
      <div className="fr-status" role="status">
        <p>{text}</p>
        {!fatal && retryable && (
          <button type="button" onClick={() => retryPage(n)}>
            重新读取
          </button>
        )}
        {p && !('local' in p) && !p.allow_download && <small>原件下载不可用。</small>}
      </div>
    )
  }
  function pageImage(n: number) {
    const item = entries.get(n),
      file = item?.preview
    const error =
      item?.error ||
      (file && previewMessage(file)) ||
      (broken.has(n) && '图片无法解码，请核对原件格式。')
    if (error) return errorBox(n, error)
    if (!file?.image) return <div className="fr-status">正在读取第 {n} 页…</div>
    return (
      <img
        key={n}
        draggable={false}
        src={file.image}
        alt={count > 1 ? name + ' · 第 ' + n + ' 页' : name}
        onLoad={(e) => {
          const { naturalWidth: width, naturalHeight: height } = e.currentTarget
          if (width && height)
            measure((old) => {
              const prev = old.get(n)
              return prev?.width === width && prev.height === height
                ? old
                : new Map(old).set(n, { width, height })
            })
        }}
        onError={() => fail((old) => new Set(old).add(n))}
      />
    )
  }
  function content() {
    if (message && !(source && p?.content !== undefined) && !(continuous && count > 1))
      return errorBox(page, message)
    if (useImage)
      return (
        <div className="fr-canvas" style={{ width: canvasWidth, height: canvasHeight }}>
          {rows.map(({ n, top, width, height }) =>
            n === page || visible.includes(n) ? (
              <div
                className="fr-paper"
                key={n}
                style={{
                  width,
                  height,
                  top: rows.length > 1 ? top : (canvasHeight - height) / 2,
                  left: (canvasWidth - width) / 2,
                }}
              >
                {pageImage(n)}
                {props.notes?.map((note) => {
                  const a = note.anchor_json
                  if (
                    !a ||
                    note.mark_hidden ||
                    note.deleted_at ||
                    note.content_sha256 !== p?.content_sha256 ||
                    a.type !== format
                  )
                    return null
                  if ('page' in a && a.page !== n) return null
                  const rect = selectedRect(a, n)
                  if (!rect && !['docx', 'pdf', 'pptx'].includes(a.type)) return null
                  return (
                    <span
                      key={note.id}
                      className={rect ? 'fr-mark' : 'fr-page-mark'}
                      style={rect ? box(rect) : undefined}
                      data-mark={note.highlight_color}
                    />
                  )
                })}
                {selectable && p?.image && !broken.has(n) && dimensions.has(n) && (
                  <SelectionLayer
                    key={[width, height, canvasWidth, canvasHeight, tools?.mode, drawing].join('/')}
                    rect={selected}
                    choose={
                      drawing || editing
                        ? (rect) => {
                            if (!rect) return
                            const value: Anchor =
                              format === 'pdf' ? { type: 'pdf', page: n, rect } : { type: 'image', rect }
                            if (props.onCrop) select(value)
                            else mark(value)
                          }
                        : undefined
                    }
                  />
                )}
              </div>
            ) : null,
          )}
        </div>
      )
    if (!p)
      return (
        <div className="fr-status" role="status">
          正在读取文件…
        </div>
      )
    if (p.format === 'audio') return <AudioPlayer preview={p} />
    if (report && !('local' in p))
      return (
        <Report team={team} preview={p} stale={noop} notes={props.notes ?? []} focus={props.focus} />
      )
    return (
      <div
        key={String(source) + page}
        className={p.rows && !source ? 'fr-table' : 'fr-document document-scroll'}
        style={{ zoom: ratio }}
      >
        {tools ? (
          <Reader
            team={team}
            preview={p}
            embedded
            source={source}
            plainReport={staticBody}
            notes={props.notes ?? []}
            focus={props.focus}
            draft={anchor}
            mode={editing ? tools.mode : 'pointer'}
            pick={mark}
            page={jump}
            stale={noop}
            selectionLocked={props.selectionLocked}
          />
        ) : (
          <DocumentContents
            preview={p}
            source={source || (p.format === 'html' && !('local' in p) && !props.workspaceReport)}
            activeCell={anchor?.type === 'xlsx' && anchor.page === page ? anchor.cell : undefined}
          />
        )}
      </div>
    )
  }
  const switchable =
    p &&
    p.content !== undefined &&
    (['csv', 'markdown', 'latex'].includes(p.format) ||
      (p.format === 'html' && ('local' in p || props.workspaceReport)))
  const authorized = download && p?.allow_download
  const meta = book && [book.mime, book.size.toLocaleString() + ' 字节'].join(' · ')
  const type = name.match(/\.([a-z0-9]{1,12})$/i)?.[1] ?? format
  return (
    <dialog
      className="full-reader"
      aria-label={'阅读 ' + name}
      ref={dialog}
      onClick={(e) => e.stopPropagation()}
      onPaste={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        e.stopPropagation()
        e.preventDefault()
      }}
      onDrop={(e) => {
        e.stopPropagation()
        e.preventDefault()
      }}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        dismiss()
      }}
      onKeyDown={keys}
    >
      <div className="fr-bar">
        <div className="fr-title" data-kind={format}>
          {readerIcon(format)}
          <div>
            <strong title={name}>{name}</strong>
            {book && (
              <small title={meta}>
                {type?.toUpperCase()} · {book.size.toLocaleString()} 字节
              </small>
            )}
          </div>
        </div>
        <div className="fr-tools">
          {withRail && wide && (
            <button
              type="button"
              aria-label="页面缩略图"
              aria-pressed={open}
              onClick={() => toggle(!open)}
            >
              <PanelLeft />
            </button>
          )}
          {!pinnedPage &&
            !outline &&
            (withRail || format === 'pdf' || format === 'pptx' || continuous) && (
              <PageJump page={page} count={count} jump={jump} />
            )}
          {switchable && (
            <button
              type="button"
              aria-pressed={source}
              onClick={() => {
                if (source && p.format === 'html') {
                  bodyView(false)
                  tools?.change('pointer')
                }
                toggleSource(!source)
              }}
            >
              {source ? '阅读' : '源码'}
            </button>
          )}
          {sheet && p?.rows && p.image && (
            <button type="button" onClick={() => showGrid(!grid)}>
              {grid ? '整表图' : '数据'}
            </button>
          )}
          {zoomable && (
            <>
              <button
                type="button"
                aria-label="缩小"
                disabled={ratio <= minZoom}
                onClick={() => change(ratio / 1.2)}
              >
                <Minus />
              </button>
              <button
                type="button"
                className="fr-percent"
                aria-label="原始大小"
                onClick={() => change(1)}
              >
                {Math.round(ratio * 100)}%
              </button>
              <button
                type="button"
                aria-label="放大"
                disabled={ratio >= 5}
                onClick={() => change(ratio * 1.2)}
              >
                <Plus />
              </button>
              {useImage && (
                <>
                  <button
                    type="button"
                    data-tip="显示整页"
                    aria-pressed={mode === 'page'}
                    onClick={() => scale('page')}
                  >
                    整页
                  </button>
                  <button
                    type="button"
                    data-tip="适合宽度"
                    aria-pressed={mode === 'width' && zoom !== undefined}
                    onClick={() => scale('width')}
                  >
                    适宽
                  </button>
                </>
              )}
            </>
          )}
        </div>
        <div className="fr-actions">
          {!fatal && extras}
          {authorized && (
            <a className="button" aria-label="下载原件" download href={download}>
              <Download />
              <span>下载</span>
            </a>
          )}
          <button
            type="button"
            className="icon"
            aria-label="关闭阅读器"
            data-tip="关闭阅读器 (Esc)"
            onClick={dismiss}
          >
            <X />
          </button>
        </div>
      </div>
      {p?.preview_notice && <div className="reader-notice">{p.preview_notice}</div>}
      {p && tools && !broken.has(page) && !(sheet && useImage) && (
        <div className="fr-mark-tools">
          <MarkTools
            preview={p}
            tools={{
              ...tools,
              change: (next) => {
                if (next !== 'pointer' && report) bodyView(true)
                tools.change(next)
              },
            }}
            source={source}
            staticBody={staticBody}
            locked={props.selectionLocked}
          />
          {p.format === 'html' && !source && (
            <small>
              {report
                ? p.allow_html_scripts
                  ? '交互沙箱 · 批注将切换到静态正文'
                  : '静态阅读 · 脚本已关闭'
                : '静态正文 · 脚本已关闭'}
              {props.workspaceReport && (
                <button
                  type="button"
                  onClick={() => {
                    bodyView(!staticBody)
                    tools.change('pointer')
                  }}
                >
                  {staticBody ? '返回报告' : '正文批注'}
                </button>
              )}
            </small>
          )}
          {editing &&
            tools.mode === 'comment' &&
            p.image &&
            p.page &&
            ['pdf', 'docx', 'pptx'].includes(p.format) && (
              <button
                type="button"
                onClick={() => mark({ type: p.format as 'pdf' | 'docx' | 'pptx', page: p.page! })}
              >
                评论第 {p.page} 页
              </button>
            )}
          {editing && selectable && p.image && (
            <KeyboardRegion
              key={page}
              choose={(rect) =>
                mark(p.format === 'pdf' ? { type: 'pdf', page, rect } : { type: 'image', rect })
              }
            />
          )}
          {tools.error && <small role="alert">{tools.error}</small>}
        </div>
      )}
      {p?.rows && !source && !useImage && <small className="fr-meta">{tableSummary(p)}</small>}
      {props.selectionLocked && !message && (
        <small className="fr-meta">
          {anchor ? '原批注位置 · ' + excerpt(anchor) : '完成编辑后可新建批注'}
        </small>
      )}
      {!tools && !props.selectionLocked && p && !message && !broken.has(page) && (
        <SelectionToolbar
          preview={p}
          onCrop={props.onCrop}
          anchor={anchor}
          drawing={drawing}
          toggle={() => toggleDrawing(!drawing)}
          clear={() => select(undefined)}
          jump={jump}
          close={close}
        />
      )}
      <div className="fr-body">
        {withRail && open && wide && (
          <Thumbnails
            page={page}
            count={count}
            entries={entries}
            wide={format === 'pptx'}
            show={showPins}
            jump={jump}
          />
        )}
        <div
          className="fr-view"
          ref={frame.ref}
          tabIndex={0}
          aria-label="文件内容"
          onScroll={(e) => track(e.currentTarget)}
        >
          {content()}
        </div>
      </div>
      {book?.sheets && (
        <div className="fr-sheets" aria-label="工作表" ref={tabs}>
          {book.sheets.map((label, i) => (
            <button type="button" key={i} aria-pressed={page === i + 1} onClick={() => jump(i + 1)}>
              {label}
            </button>
          ))}
        </div>
      )}
    </dialog>
  )
}

// Scope all in-flight work and rendered bytes to one attachment and membership.
// The browser's modal top layer preserves the opener, underlying scroll and drafts.
export function FullReader(props: Props) {
  const { team, name, expectedDigest, download } = props
  const identity = JSON.stringify([
    team.project.id,
    team.project.membership_id,
    name,
    expectedDigest,
    download,
  ])
  return createPortal(<Session key={identity} {...props} />, document.body)
}
