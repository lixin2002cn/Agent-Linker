import { memo, useState, useEffect, useLayoutEffect, useRef, useMemo } from 'react'
import { ArrowLeft, ArrowRight, Scan } from 'lucide-react'
import type { ReaderMode } from './reader-tools'
import { KeyboardRegion, useMarkGesture, validDrag } from './reader-selection'
import type {
  Anchor,
  CellAnchor,
  FileComment,
  FilePreview,
  HighlightColor,
  Rect,
  SelectionAnchor,
} from '@linker/contracts'
import { api, type Team } from './common'
import { fileQuery } from './file-links'
import { markdown } from './markdown'

export function locate(text: string, a: SelectionAnchor, unchanged: boolean) {
  const match = a.prefix + a.quote + a.suffix
  const index = text.indexOf(match)
  if (index >= 0 && text.indexOf(match, index + 1) < 0) return index + a.prefix.length
  if (
    unchanged &&
    a.offset !== undefined &&
    a.offset >= a.prefix.length &&
    text.startsWith(match, a.offset - a.prefix.length)
  )
    return a.offset
  const first = text.indexOf(a.quote)
  return first >= 0 && text.indexOf(a.quote, first + 1) < 0 ? first : -1
}
function rangeFor(node: HTMLElement, start: number, end: number) {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
  const r = new Range()
  let cursor = 0,
    found = false
  while (walker.nextNode()) {
    const current = walker.currentNode,
      next = cursor + (current.nodeValue?.length || 0)
    if (!found && start >= cursor && start < next) {
      r.setStart(current, start - cursor)
      found = true
    }
    if (found && end <= next) {
      r.setEnd(current, end - cursor)
      return r
    }
    cursor = next
  }
}
export type LocalPreview = Omit<FilePreview, 'source_ref' | 'source_type'> & {
  local: true
  document?: React.ReactNode
}
export type Mark = Pick<
  FileComment,
  'id' | 'anchor_json' | 'content_sha256' | 'mark_hidden' | 'highlight_color' | 'deleted_at'
>
type Props = {
  team: Team
  preview: FilePreview | LocalPreview
  notes: Mark[]
  draft?: Anchor
  pick: (anchor: Anchor) => void
  source: boolean
  plainReport?: boolean
  pauseAudio?: boolean
  page: (n: number) => void
  stale: (ids: string[]) => void
  focus?: string
  jump?: number
  selectionLocked?: boolean
  mode?: ReaderMode
  regionZoom?: number
  onRegionZoom?: (value: number) => void
  embedded?: boolean
}
export function Report({
  team,
  preview,
  notes,
  focus,
  stale,
}: Pick<Props, 'team' | 'notes' | 'focus' | 'stale'> & { preview: FilePreview }) {
  const frame = useRef<HTMLIFrameElement>(null),
    port = useRef<MessagePort | null>(null)
  const active = preview.allow_html_scripts
  const [render, update] = useState<{ revision: number; text: string }>()
  useEffect(() => {
    if (!active || !render) return
    const changed: string[] = []
    const marks = notes.flatMap((n) => {
      const a = n.anchor_json
      if (n.mark_hidden || n.deleted_at || a?.type !== 'text') return []
      const read = a.view === 'read'
      // A dynamic page can change without any change to the file's hash.
      const start = locate(
        read ? render.text : (preview.content ?? ''),
        a,
        !read && n.content_sha256 === preview.content_sha256,
      )
      if (start < 0) changed.push(n.id)
      return start >= 0 && read
        ? [{ start, end: start + a.quote.length, color: n.highlight_color, focus: n.id === focus }]
        : []
    })
    stale(changed)
    port.current?.postMessage({ revision: render.revision, marks })
  }, [active, render, notes, focus, preview, stale])
  useEffect(() => () => port.current?.close(), [])
  return (
    <iframe
      ref={frame}
      title="HTML 报告"
      sandbox={active ? 'allow-scripts' : ''}
      referrerPolicy="no-referrer"
      src={
        api +
        '/preview/' +
        team.project.id +
        '?' +
        fileQuery(preview) +
        '&sha256=' +
        preview.content_sha256
      }
      onLoad={() => {
        port.current?.close()
        const win = frame.current?.contentWindow
        if (!active || !win) return
        update(undefined)
        const { port1, port2 } = new MessageChannel()
        port.current = port1
        port1.onmessage = (event) => {
          if (frame.current?.contentWindow !== win || port.current !== port1) return
          const d = event.data
          if (
            d?.type === 'render' &&
            Number.isSafeInteger(d.revision) &&
            typeof d.text === 'string' &&
            d.text.length <= 2097152
          ) {
            update({ revision: d.revision, text: d.text })
            return
          }
          // Interactive HTML may report geometry for existing marks, but it
          // cannot create a draft or a saved highlight from script-generated text.
        }
        win.postMessage('selection', '*', [port2])
      }}
    />
  )
}

type Preview = FilePreview | LocalPreview

export function previewMessage(p: Preview) {
  if (p.preview_error) return p.preview_error
  if (p.format === 'video') return '视频仅提供原件，不在网页中播放。'
  if (p.too_large) return '文件超出预览上限'
  if (p.format === 'binary') return '此文件格式暂不支持预览。'
  if (p.format === 'audio' && !p.audio) return '无法读取这段音频。'
  if ((p.format === 'docx' || p.format === 'pptx') && p.content) return
  if (['image', 'docx', 'pdf', 'pptx'].includes(p.format) && !p.image) return '未能读取页面图像。'
  if (p.format === 'xlsx' && !p.rows && !p.image) return '未能读取工作表。'
}

export function AudioPlayer({ preview: p, pause }: { preview: Preview; pause?: boolean }) {
  const [broken, fail] = useState(false)
  const audio = useRef<HTMLAudioElement>(null)
  useLayoutEffect(() => {
    const player = audio.current
    if (pause) player?.pause()
    return () => player?.pause()
  }, [pause, p.audio])
  return (
    <div className="file-hint">
      {broken ? (
        <p>
          浏览器无法播放此音频。
          {'local' in p
            ? '请使用本机播放器打开。'
            : p.allow_download
              ? '可下载原件后播放。'
              : '原件下载不可用。'}
        </p>
      ) : (
        <audio
          ref={audio}
          aria-label={p.file_path}
          controls
          controlsList="nodownload"
          preload="metadata"
          src={p.audio}
          onError={() => fail(true)}
        />
      )}
    </div>
  )
}

function columnName(i: number) {
  let name = ''
  for (let n = i + 1; n; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}

export function tableSummary(p: Preview) {
  const shown = p.rows?.length ?? 0
  const width = p.column_letters?.length ?? p.rows?.reduce((n, r) => Math.max(n, r.length), 0) ?? 0
  const cols = p.total_columns === undefined ? '' : ' × ' + p.total_columns + ' 列'
  const truncated = p.truncated || (p.total_rows ?? 0) > shown || (p.total_columns ?? 0) > width
  return (
    '共 ' +
    (p.total_rows ?? shown) +
    ' 行' +
    cols +
    (truncated ? ' · 预览已截断，显示 ' + shown + ' 行 × ' + width + ' 列' : '')
  )
}

type SheetProps = {
  preview: Preview
  onCell?: (anchor: CellAnchor) => void
  activeCell?: string
  cellMarks?: Map<string, HighlightColor>
}

// Keep coordinates outside textContent so existing CSV highlights retain their offsets.
const Sheet = memo(function Sheet({ preview: p, onCell, activeCell, cellMarks }: SheetProps) {
  const table = useRef<HTMLTableElement>(null)
  const gesture = useMarkGesture(() => getSelection()?.removeAllRanges())
  const lastClick = useRef<HTMLElement>(undefined)
  useLayoutEffect(() => {
    if (activeCell)
      table.current
        ?.querySelector('[aria-selected="true"]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeCell, p])
  const rows = p.rows ?? []
  const width = p.column_letters?.length ?? rows.reduce((n, row) => Math.max(n, row.length), 0)
  if (!rows.length || !width) return <p className="file-hint">没有可显示的数据。</p>
  const labels = p.column_letters ?? Array.from({ length: width }, (_, i) => columnName(i))
  const spans = new Map<number, { row: number; column: number; rows: number; columns: number }>()
  for (const area of p.merges ?? []) {
    const r = area.row - 1,
      c = area.column - 1
    if (r < 0 || c < 0 || r >= rows.length || c >= width || spans.has(r * width + c)) continue
    const height = Math.min(area.rows, rows.length - r),
      size = Math.min(area.columns, width - c)
    const region = { row: r, column: c, rows: height, columns: size }
    for (let i = 0; i < height; i++)
      for (let j = 0; j < size; j++) spans.set((r + i) * width + c + j, region)
  }
  const page = p.page
  const sheet = p.format === 'xlsx' && page ? p.sheets?.[page - 1] : undefined
  const selectable = !!(sheet && page)
  const choose = (el: HTMLElement) => {
    const cell = el.dataset.cell
    if (cell && page && sheet && onCell) onCell({ type: 'xlsx', page, sheet, cell })
  }
  const navigate = (event: React.KeyboardEvent<HTMLTableElement>) => {
    const td = event.target as HTMLTableCellElement
    if (!td.dataset.cell) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (event.repeat) return
      choose(td)
      return
    }
    // DOM cellIndex skips merged cells. Move along the visible axes instead.
    let row = (td.parentElement as HTMLTableRowElement).sectionRowIndex
    let column = labels.indexOf(td.dataset.cell.replace(/\d+$/, ''))
    if (event.key === 'ArrowRight') column += td.colSpan
    else if (event.key === 'ArrowLeft') column--
    else if (event.key === 'ArrowDown') row += td.rowSpan
    else if (event.key === 'ArrowUp') row--
    else return
    event.preventDefault()
    if (row < 0 || row >= rows.length || column < 0 || column >= width) return
    const area = spans.get(row * width + column)
    const y = area?.row ?? row
    const cell = labels[area?.column ?? column] + (p.row_numbers?.[y] ?? y + 1)
    table.current?.querySelector<HTMLElement>('[data-cell="' + cell + '"]')?.focus()
  }
  return (
    <table
      className="sheet-grid"
      ref={table}
      role={selectable ? 'grid' : undefined}
      data-drawing={!!onCell || undefined}
      onCopy={
        selectable && !onCell
          ? (e) => {
              const td = e.target as HTMLElement
              if (!td.dataset.cell || !window.getSelection()?.isCollapsed) return
              e.clipboardData.setData('text/plain', td.textContent ?? '')
              e.preventDefault()
            }
          : undefined
      }
      aria-label={sheet}
      onPointerDown={onCell ? gesture.start : undefined}
      onClick={
        onCell
          ? (event) => {
              const cell = event.target as HTMLElement
              if (event.detail && gesture.cancelled.current) return
              // Chrome emits a second click even if the first save has already completed.
              if (event.detail > 1 && lastClick.current === cell) return
              lastClick.current = cell
              choose(cell)
            }
          : undefined
      }
      onKeyDown={selectable ? navigate : undefined}
    >
      <thead>
        <tr>
          <th />
          {labels.map((label, j) => (
            <th scope="col" key={j} aria-label={label} data-axis={label} />
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => {
          const number = String(p.row_numbers?.[i] ?? i + 1)
          return (
            <tr key={i}>
              <th scope="row" aria-label={number} data-axis={number} />
              {labels.map((label, j) => {
                const span = spans.get(i * width + j)
                const cell = sheet ? label + number : undefined
                const selected = cell ? cell === activeCell : undefined
                return span && (span.row !== i || span.column !== j) ? null : (
                  <td
                    key={j}
                    rowSpan={span?.rows}
                    colSpan={span?.columns}
                    data-cell={cell}
                    data-mark={cell && cellMarks?.get(cell)}
                    aria-selected={selected}
                    title={cell}
                    tabIndex={selectable ? (selected || (!activeCell && !i && !j) ? 0 : -1) : undefined}
                  >
                    {row[j] ?? ''}
                  </td>
                )
              })}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
})

export function DocumentContents({ preview: p, source, ...sheet }: SheetProps & { source: boolean }) {
  const rendered = useMemo(
    () =>
      p.content && ['markdown', 'latex'].includes(p.format)
        ? markdown(p.content, p.format === 'latex')
        : '',
    [p.content, p.format],
  )
  if (!source) {
    if ((p.format === 'docx' || p.format === 'pptx') && p.content)
      return (
        <article className="markdown" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {p.content}
        </article>
      )
    if ('local' in p && p.document) return <article className="markdown">{p.document}</article>
    if (p.format === 'html' && p.rendered_text !== undefined)
      return <pre className="source-code">{p.rendered_text}</pre>
    if (rendered) return <article className="markdown" dangerouslySetInnerHTML={{ __html: rendered }} />
    if (p.rows) return <Sheet preview={p} {...sheet} />
  }
  return <pre className="source-code">{p.content}</pre>
}
export function box(rect: Rect) {
  return {
    left: rect.x * 100 + '%',
    top: rect.y * 100 + '%',
    width: rect.w * 100 + '%',
    height: rect.h * 100 + '%',
  }
}
function Region({
  preview: p,
  notes,
  pick,
  draft,
  page,
  focus,
  selectionLocked,
  jump,
  mode,
  regionZoom,
  onRegionZoom,
}: Props) {
  const drawing = !selectionLocked && (mode === 'comment' || mode === 'highlight')
  const start = useRef<{ x: number; y: number; pointer: number } | undefined>(undefined)
  const [rect, set] = useState<Rect>(),
    [broken, fail] = useState(false)
  const pdf = p.format === 'pdf'
  const focused = notes.find(
    (n) => n.id === focus && !n.deleted_at && n.content_sha256 === p.content_sha256,
  )
  const anchor = focused?.anchor_json
  const pinnedPage = selectionLocked && anchor?.type === 'pdf'
  const [localZoom, localScale] = useState(100)
  const zoom = regionZoom ?? localZoom
  const scale = onRegionZoom ?? localScale
  function reset() {
    start.current = undefined
    set(undefined)
  }
  const gesture = useMarkGesture(reset)
  useLayoutEffect(reset, [mode, selectionLocked, zoom])
  const chosen = useRef<HTMLSpanElement>(null)
  const reveal = () => {
    chosen.current?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }
  useLayoutEffect(reveal, [focus, jump, selectionLocked])
  const coords = (e: React.PointerEvent) => {
    const bounds = e.currentTarget.getBoundingClientRect()
    const clamp = (x: number) => Math.max(0, Math.min(1, x))
    return {
      x: clamp((e.clientX - bounds.left) / bounds.width),
      y: clamp((e.clientY - bounds.top) / bounds.height),
    }
  }
  const region = (e: React.PointerEvent) => {
    const a = start.current!,
      b = coords(e)
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(a.x - b.x),
      h: Math.abs(a.y - b.y),
    }
  }
  const show = (a?: Anchor | null) =>
    a?.type === 'image' || (a?.type === 'pdf' && a.page === p.page) ? a.rect : undefined
  const drag = !selectionLocked && (rect || show(draft))
  return (
    <div className="media-reader">
      {pdf && (
        <div className="pager">
          <button
            className="icon"
            aria-label="上一页"
            disabled={pinnedPage || p.page === 1}
            onClick={() => page(p.page! - 1)}
          >
            <ArrowLeft />
          </button>
          第 {p.page} / {p.pages} 页
          <button
            className="icon"
            aria-label="下一页"
            disabled={pinnedPage || p.page === p.pages}
            onClick={() => page(p.page! + 1)}
          >
            <ArrowRight />
          </button>
          {drawing && mode === 'comment' && (
            <button onClick={() => pick({ type: 'pdf', page: p.page! })}>评论第 {p.page} 页</button>
          )}
        </div>
      )}
      <small className="region-tools">
        {drawing && <Scan />}
        {selectionLocked
          ? anchor
            ? '已锁定原批注位置'
            : '完成编辑后可新建选区'
          : drawing && '拖动框选'}
        {drawing && !broken && (
          <KeyboardRegion
            choose={(rect) => pick(pdf ? { type: 'pdf', rect, page: p.page! } : { type: 'image', rect })}
          />
        )}
        <select aria-label="缩放比例" value={zoom} onChange={(e) => scale(Number(e.target.value))}>
          {[50, 75, 100, 125, 150, 200, 300].map((value) => (
            <option key={value} value={value}>
              {value === 100 ? '适应宽度' : value + '%'}
            </option>
          ))}
        </select>
      </small>
      {broken ? (
        <div className="file-hint">图片无法解码，请核对原件格式。</div>
      ) : (
        <div
          className="region"
          style={{
            width: zoom + '%',
            maxWidth: 'none',
            cursor: drawing ? 'crosshair' : 'default',
            touchAction: drawing ? 'none' : 'auto',
          }}
          onPointerDown={(e) => {
            if (!drawing || e.button || !e.isPrimary || start.current) return
            gesture.start(e)
            e.currentTarget.setPointerCapture(e.pointerId)
            start.current = { ...coords(e), pointer: e.pointerId }
          }}
          onPointerMove={(e) => {
            if (start.current?.pointer === e.pointerId) set(region(e))
          }}
          onPointerCancel={reset}
          onLostPointerCapture={reset}
          onPointerUp={(e) => {
            if (!drawing || start.current?.pointer !== e.pointerId) return
            const rect = region(e)
            reset()
            if (validDrag(e, rect))
              pick(pdf ? { type: 'pdf', page: p.page!, rect } : { type: 'image', rect })
          }}
        >
          <img
            src={p.image}
            alt={p.file_path}
            draggable={false}
            onLoad={reveal}
            onError={() => fail(true)}
          />
          {notes.map((n) => {
            const r = show(n.anchor_json)
            const visible = selectionLocked ? n.id === focus : !n.mark_hidden
            return visible && !n.deleted_at && r && n.content_sha256 === p.content_sha256 ? (
              <span
                className={n.id === focus ? 'chosen' : ''}
                ref={n.id === focus ? chosen : undefined}
                key={n.id}
                data-mark={n.highlight_color}
                style={box(r)}
              />
            ) : null
          })}
          {drag && <span className="pending-box" style={box(drag)} />}
        </div>
      )}
    </div>
  )
}

// Tab-local and bounded. Never retain a preview or a local file. Another
// membership, a remapped directory or a changed version starts at the top.
const offsets = new Map<string, [number, number]>()
export function Reader(props: Props) {
  const { preview: p, source, notes, pick, stale, focus } = props
  const node = useRef<HTMLDivElement>(null)
  const [hint, setHint] = useState('')
  const [sheetImage, showImage] = useState(false)
  const view = source ? 'source' : 'read'
  const html = !source && p.format === 'html' && !('local' in p)
  const isReport = html && !props.plainReport
  const scroll = useRef<HTMLDivElement>(null)
  const position =
    props.embedded || 'local' in p || isReport || !p.content_sha256
      ? undefined
      : JSON.stringify([
          props.team.project.id,
          props.team.project.membership_id,
          fileQuery(p),
          view,
          p.page,
        ])
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el || !position) return
    const [left, top] = offsets.get(position) ?? [0, 0]
    el.scrollTo(left, top)
    return () => {
      offsets.delete(position)
      offsets.set(position, [el.scrollLeft, el.scrollTop])
      if (offsets.size > 80) offsets.delete(offsets.keys().next().value!)
    }
  }, [position])
  const office = p.format === 'docx' || p.format === 'pptx' || p.format === 'xlsx'
  const drawing = !props.selectionLocked && (props.mode === 'comment' || props.mode === 'highlight')
  const [touchSelection, showSelection] = useState(false)
  const gesture = useMarkGesture(() => getSelection()?.removeAllRanges())
  // Long-press and selection handles can complete without a pointerup on the
  // text. Keep a touch action outside the text node so offsets never change.
  useEffect(() => {
    if (!drawing || office || !node.current || !navigator.maxTouchPoints) {
      showSelection(false)
      return
    }
    const sync = () => {
      const selection = getSelection()
      showSelection(
        !!(
          selection &&
          !selection.isCollapsed &&
          selection.rangeCount &&
          node.current?.contains(selection.getRangeAt(0).commonAncestorContainer)
        ),
      )
    }
    sync()
    document.addEventListener('selectionchange', sync)
    return () => document.removeEventListener('selectionchange', sync)
  }, [office, drawing, p, source, isReport])
  const { cellMarks, pageMark, selected, hidden } = useMemo(() => {
    const cellMarks = new Map<string, HighlightColor>()
    let pageMark: HighlightColor | undefined
    let selected: Anchor | undefined
    let hidden = false
    const here = (a?: Anchor | null) =>
      a &&
      'page' in a &&
      a.type === p.format &&
      a.page === p.page &&
      (a.type !== 'xlsx' || p.sheets?.[a.page - 1] === a.sheet)
    if (office) {
      for (const note of notes) {
        const a = note.anchor_json
        if (!a || !here(a) || note.deleted_at || note.content_sha256 !== p.content_sha256) continue
        if (note.id === focus) {
          selected = a
          hidden = note.mark_hidden
        }
        if (note.mark_hidden) continue
        if (a.type === 'xlsx') cellMarks.set(a.cell, note.highlight_color)
        else pageMark = note.highlight_color
      }
      if (!selected && here(props.draft)) selected = props.draft
    }
    return { cellMarks, pageMark, selected, hidden }
  }, [notes, p, office, focus, props.draft])
  const selectedCell = selected?.type === 'xlsx' ? selected.cell : undefined
  useLayoutEffect(() => {
    if (selectedCell) showImage(false)
    else if (office && selected) scroll.current?.scrollTo(0, 0)
  }, [props.jump, selectedCell, selected?.type, office])
  useLayoutEffect(() => {
    if (!selectedCell || sheetImage) return
    const cell = node.current?.querySelector('[data-cell="' + CSS.escape(selectedCell) + '"]')
    if (!cell) return
    const reveal = () => cell.scrollIntoView({ block: focus ? 'center' : 'nearest', inline: 'nearest' })
    if (cell.getClientRects().length) {
      reveal()
      return
    }
    // On narrow screens the discussion can temporarily replace the reader.
    const observer = new ResizeObserver(() => {
      if (!cell.getClientRects().length) return
      observer.disconnect()
      reveal()
    })
    observer.observe(cell)
    return () => observer.disconnect()
  }, [props.jump, selectedCell, sheetImage, p, focus])
  const prior = useRef('')
  useLayoutEffect(() => {
    if (isReport && p.allow_html_scripts) return
    const root = node.current
    const text = office ? '' : (root?.textContent ?? '')
    const changed: string[] = [],
      ranges: Record<'yellow' | 'green' | 'blue', Range[]> = { yellow: [], green: [], blue: [] },
      chosen: Range[] = []
    for (const n of notes) {
      const a = n.anchor_json
      if (!a || n.mark_hidden || n.deleted_at) continue
      const same = n.content_sha256 === p.content_sha256
      if (a.type !== 'text' || a.view !== view || isReport || !root) {
        const candidate = a.type === 'text' && a.view === 'source' ? p.content : p.rendered_text
        if (
          (!same || (isReport && a.type === 'text' && a.view === 'read')) &&
          (a.type !== 'text' || !candidate || locate(candidate, a, same) < 0)
        )
          changed.push(n.id)
        continue
      }
      const at = locate(text, a, same)
      if (at < 0) {
        changed.push(n.id)
        continue
      }
      const range = rangeFor(root, at, at + a.quote.length)
      if (range) {
        ranges[n.highlight_color ?? 'yellow'].push(range)
        if (n.id === focus) {
          chosen.push(range)
          if (prior.current !== focus)
            range.startContainer.parentElement?.scrollIntoView({ block: 'nearest' })
        }
      }
    }
    prior.current = chosen.length ? focus || '' : ''
    stale(changed)
    if (!CSS.highlights) return
    const draft = props.draft
    const pending: Range[] = []
    if (root && !focus && !props.selectionLocked && draft?.type === 'text' && draft.view === view) {
      const at = locate(text, draft, true)
      const range = at >= 0 && rangeFor(root, at, at + draft.quote.length)
      if (range) pending.push(range)
    }
    // The registry belongs to the document, including historical and full
    // readers. Add and remove only ranges created by this reader instance.
    const own = Object.entries({
      notes: ranges.yellow,
      'notes-green': ranges.green,
      'notes-blue': ranges.blue,
      'selected-note': chosen,
      'pending-note': pending,
    })
    for (const [name, marks] of own) {
      const group = CSS.highlights.get(name) ?? new Highlight()
      for (const mark of marks) group.add(mark)
      if (!CSS.highlights.has(name)) CSS.highlights.set(name, group)
    }
    return () => {
      for (const [name, marks] of own) {
        const group = CSS.highlights.get(name)
        if (!group) continue
        for (const mark of marks) group.delete(mark)
        if (!group.size) CSS.highlights.delete(name)
      }
    }
  }, [notes, p, view, isReport, stale, focus, office, props.draft, props.selectionLocked])
  function select() {
    const s = getSelection(),
      root = node.current
    if (!s?.rangeCount || s.isCollapsed || !root) return
    const range = s.getRangeAt(0)
    if (!root.contains(range.commonAncestorContainer)) return
    const quote = range.toString()
    if (!quote.trim()) return
    if (quote.length > 1000) {
      setHint('请选择 1000 字以内的摘录。')
      return
    }
    setHint('')
    const before = new Range()
    before.selectNodeContents(root)
    before.setEnd(range.startContainer, range.startOffset)
    const at = before.toString().length,
      text = root.textContent ?? '',
      end = at + quote.length
    s.removeAllRanges()
    pick({
      type: 'text',
      view,
      offset: at,
      quote,
      prefix: text.slice(Math.max(0, at - 40), at),
      suffix: text.slice(end, end + 40),
    })
  }
  const message = previewMessage(p)
  if (message && !(source && p.content !== undefined))
    return (
      <div className="file-hint">
        {message}
        <p>
          {p.mime} · {p.size.toLocaleString()} 字节
        </p>
        {p.content_sha256 && <code>SHA-256 {p.content_sha256}</code>}
        {!('local' in p) && <p>{p.allow_download ? '可下载原件后查看。' : '原件下载不可用。'}</p>}
      </div>
    )
  if (p.format === 'audio') return <AudioPlayer preview={p} pause={props.pauseAudio} />
  if (p.format === 'image' || p.format === 'pdf') return <Region key={p.page} {...props} />
  if (isReport)
    return <Report key={p.content_sha256 + String(p.allow_html_scripts)} {...props} preview={p} />
  const image = p.image && (!p.rows || sheetImage)
  const selectText = office || !drawing ? undefined : select
  return (
    <>
      {office && !props.embedded && p.page && p.pages && (
        <div className="pager office-pages">
          <button
            className="icon"
            aria-label="上一页"
            disabled={p.page <= 1}
            onClick={() => props.page(p.page! - 1)}
          >
            <ArrowLeft />
          </button>
          {p.sheets ? (
            <select
              aria-label="工作表"
              value={p.page}
              onChange={(e) => props.page(Number(e.target.value))}
            >
              {p.sheets.map((name, i) => (
                <option key={i} value={i + 1}>
                  {name}
                </option>
              ))}
            </select>
          ) : (
            <>
              第
              <input
                key={p.page}
                aria-label="转到页码"
                defaultValue={p.page}
                inputMode="numeric"
                onFocus={(e) => e.target.select()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
                onBlur={(e) => {
                  const n = Number(e.target.value)
                  e.target.value = String(p.page)
                  if (Number.isSafeInteger(n) && n >= 1 && n <= p.pages!) props.page(n)
                }}
              />
              / {p.pages} 页
            </>
          )}
          <button
            className="icon"
            aria-label="下一页"
            disabled={p.page >= p.pages}
            onClick={() => props.page(p.page! + 1)}
          >
            <ArrowRight />
          </button>
          {p.rows && p.image && (
            <button onClick={() => showImage(!sheetImage)}>{image ? '查看数据' : '查看整表图'}</button>
          )}
          {drawing &&
            props.mode === 'comment' &&
            !!p.image &&
            (p.format === 'docx' || p.format === 'pptx') && (
              <button
                disabled={props.selectionLocked}
                onClick={() => pick({ type: p.format as 'docx' | 'pptx', page: p.page! })}
              >
                评论第 {p.page} 页
              </button>
            )}
        </div>
      )}
      {!props.embedded && p.preview_notice && (
        <small className="reader-notice">{p.preview_notice}</small>
      )}
      <div
        className={
          image
            ? 'media-reader'
            : p.format === 'xlsx'
              ? 'document-scroll sheet-reader'
              : 'document-scroll'
        }
        ref={scroll}
      >
        {selectText && touchSelection && (
          <div className="touch-selection">
            <button type="button" onPointerDown={(e) => e.preventDefault()} onClick={selectText}>
              {props.mode === 'comment' ? '评论所选文字' : '高亮所选文字'}
            </button>
          </div>
        )}
        {hint && <div className="warning">{hint}</div>}
        {!props.embedded && !source && !image && p.rows && (
          <small>
            {tableSummary(p)}
            {p.format === 'xlsx' &&
              (props.selectionLocked
                ? ' · 完成编辑后可另选单元格'
                : drawing
                  ? ' · 点击单元格' + (props.mode === 'comment' ? '评论' : '高亮')
                  : '')}
          </small>
        )}
        <div
          ref={node}
          tabIndex={selectText ? 0 : undefined}
          onPointerDown={selectText ? gesture.start : undefined}
          onPointerUp={(e) => {
            if (!selectText || e.button !== 0) return
            if (gesture.cancelled.current) {
              getSelection()?.removeAllRanges()
              return
            }
            // Synthetic accessibility events may have no pointer coordinates.
            if (
              e.isTrusted &&
              !e.currentTarget.contains(document.elementFromPoint(e.clientX, e.clientY))
            )
              return
            selectText()
          }}
          onKeyDown={(e) => {
            if (!selectText || e.key !== 'Escape' || !e.shiftKey) return
            const selection = getSelection()
            if (selection && !selection.isCollapsed && e.currentTarget.contains(selection.anchorNode)) {
              e.preventDefault()
              selection.removeAllRanges()
            }
          }}
          onKeyUp={(e) => {
            if (e.key === 'Shift') selectText?.()
          }}
        >
          {image ? (
            <img
              className="office-page"
              src={p.image}
              data-mark={pageMark}
              data-active={(!!selected && !hidden && !selectedCell) || undefined}
              alt={p.file_path + ' · 第 ' + p.page + ' 页'}
            />
          ) : (
            <DocumentContents
              preview={p}
              source={source}
              onCell={p.format === 'xlsx' && drawing ? pick : undefined}
              activeCell={hidden ? undefined : selectedCell}
              cellMarks={cellMarks}
            />
          )}
        </div>
      </div>
    </>
  )
}
