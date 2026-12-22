import { createElement, useRef, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { FileText, Maximize2, X } from 'lucide-react'
import type { Anchor, HighlightColor } from '@linker/contracts'
import { mediaLimit, textLimit } from '@linker/contracts/file-limits'
import { type Team } from './common'
import { SaveFile } from './save-file'
import { Reader, type Mark, type LocalPreview } from './reader'
import { FullReader, type Zoom } from './full-reader'
import { MarkColors, MarkTools, ViewMode, useReaderTools } from './reader-tools'
import { confirmAction } from './confirm'
import { registerLocalPreview } from './local-preview-guard'

// Parsing in an inert template avoids loading remote images. Reconstruct only
// text and structural elements, never original attributes, scripts or styles.
const structural = new Set(
  'p div section article span h1 h2 h3 h4 h5 h6 ol ul li strong b em i pre code blockquote sup sub details summary table caption thead tbody tr td th tfoot'.split(
    ' ',
  ),
)
const hidden = new Set(
  'script style template title noscript iframe object embed svg canvas audio video'.split(' '),
)
function localDocument(text: string) {
  const template = document.createElement('template')
  template.innerHTML = text
  let nodes = 0
  function render(el: Node, index: number, depth: number): ReactNode {
    if (++nodes > 20000 || depth > 64) throw new Error('HTML 结构过大')
    if (el.nodeType === Node.TEXT_NODE) return el.textContent
    if (el.nodeType !== Node.ELEMENT_NODE) return null
    const name = el.nodeName.toLowerCase()
    if (hidden.has(name)) return null
    if (name === 'br' || name === 'hr') return createElement(name, { key: index })
    const children = Array.from(el.childNodes, (n, i) => render(n, i, depth + 1))
    return structural.has(name) ? createElement(name, { key: index }, children) : children
  }
  return Array.from(template.content.childNodes, (n, i) => render(n, i, 0))
}
const imageTypes: Record<string, string> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  svg: 'svg+xml',
  webp: 'webp',
  gif: 'gif',
}
const audioTypes: Record<string, string> = {
  mp3: 'mpeg',
  wav: 'wav',
  ogg: 'ogg',
  m4a: 'mp4',
  aac: 'aac',
  flac: 'flac',
  opus: 'ogg',
}

function localInfo(file: File, message?: string): LocalPreview {
  return {
    local: true,
    file_path: file.name,
    content_sha256: '',
    size: file.size,
    format: 'binary',
    mime: file.type || 'application/octet-stream',
    allow_download: false,
    allow_html_scripts: false,
    too_large: false,
    preview_error: message,
  }
}

async function readLocal(file: File): Promise<LocalPreview> {
  const ext = file.name.split('.').at(-1)?.toLowerCase() || ''
  const image = Object.hasOwn(imageTypes, ext)
  const audio = Object.hasOwn(audioTypes, ext)
  if (/^(mp4|mov|avi|mkv|webm|m4v|mpeg|mpg|wmv)$/.test(ext) || file.type.startsWith('video/'))
    return { ...localInfo(file, '视频请使用本机播放器打开。'), format: 'video' }
  if (/^(doc[xm]?|ppt[xm]?|xls[xm]?|odt|ods|odp)$/.test(ext))
    return localInfo(file, '本地预览不会上传文件。请用本机办公软件打开这份文件。')
  if (ext === 'pdf') return localInfo(file, '请在浏览器中打开本地 PDF。')
  if (file.size > (image || audio ? mediaLimit : textLimit))
    return localInfo(file, '本地预览支持 1 MiB 以内的文本或 4 MiB 以内的图片和音频。')
  const data = await file.arrayBuffer()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  const p: LocalPreview = {
    ...localInfo(file),
    content_sha256: Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join(''),
    format: 'code',
  }
  if (image || audio) {
    p.format = image ? 'image' : 'audio'
    p.mime = image ? 'image/' + imageTypes[ext] : 'audio/' + audioTypes[ext]
    p[p.format] = await new Promise<string>((resolve, reject) => {
      const r = new FileReader()
      r.onerror = () => reject(new Error('读取文件失败。'))
      r.onload = () => resolve(String(r.result))
      r.readAsDataURL(new Blob([data], { type: p.mime }))
    })
  } else {
    p.content = new TextDecoder('utf-8', { fatal: true }).decode(data)
    if (p.content.includes('\0')) throw new Error('暂不支持此格式。')
    if (ext === 'md' || ext === 'markdown') p.format = 'markdown'
    if (ext === 'tex') p.format = 'latex'
    if (ext === 'csv') p.preview_notice = '本地预览显示 CSV 源码。'
    if (ext === 'htm' || ext === 'html') {
      try {
        p.document = localDocument(p.content)
        p.format = 'html'
      } catch {
        p.format = 'code'
      }
    }
  }
  return p
}

function LocalPdf({ file }: { file: File }) {
  const [link, set] = useState<{ file: File; url: string }>()
  useEffect(() => {
    let current = true,
      url = ''
    void file
      .slice(0, 1024)
      .text()
      .then((header) => {
        if (!current) return
        if (header.includes('%PDF-'))
          url = URL.createObjectURL(new Blob([file], { type: 'application/pdf' }))
        set({ file, url })
      })
      .catch(() => {
        if (current) set({ file, url: '' })
      })
    return () => {
      current = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [file])
  if (link?.file === file && !link.url) return <small>无法识别本地 PDF</small>
  return link?.file === file ? (
    <a className="button" href={link.url} target="_blank" rel="noopener noreferrer">
      在浏览器中打开本地 PDF
    </a>
  ) : null
}

export function LocalAttachmentReader({
  team,
  file,
  close,
}: {
  team: Team
  file: File
  close: () => void
}) {
  return (
    <FullReader
      team={team}
      name={file.name}
      close={close}
      load={() => readLocal(file).catch(() => localInfo(file, '无法读取此文件，请用本机软件打开。'))}
      extras={/\.pdf$/i.test(file.name) && <LocalPdf file={file} />}
    />
  )
}

type Annotation = Mark & { body: string; index: number }
type Draft = {
  anchor?: Anchor
  text: string
  color: HighlightColor
  source: boolean
  focus: string
  zoom: number
  fullZoom?: Zoom
}
export function LocalFiles({
  team,
  files,
  close,
  skipped,
  indexError,
}: {
  team: Team
  files: File[]
  close: () => void
  skipped: string[]
  indexError: string
}) {
  const [index, choose] = useState(0)
  const [doc, open] = useState<LocalPreview>()
  const [full, expand] = useState(false)
  const [error, fail] = useState('')
  const [source, showSource] = useState(false)
  const [marks, save] = useState<Annotation[]>([])
  const [draft, pick] = useState<Anchor>()
  const [body, write] = useState('')
  const tools = useReaderTools()
  const { color, tint } = tools
  const [regionZoom, zoom] = useState(100)
  const fullZoom = useRef<Zoom>(undefined)
  const [saved, tell] = useState('')
  const [warning, warn] = useState('')
  const drafts = useRef(new Map<number, Draft>())
  const comment = useRef<HTMLTextAreaElement>(null)
  const [focusRequest, focusInput] = useState(0)
  useEffect(() => {
    if (focusRequest) comment.current?.focus()
  }, [focusRequest])
  const [focus, jump] = useState('')
  const file = files[index]
  function switchFile(next: number) {
    drafts.current.set(index, {
      anchor: draft,
      text: body,
      color,
      source,
      focus,
      zoom: regionZoom,
      fullZoom: fullZoom.current,
    })
    const saved = drafts.current.get(next)
    drafts.current.delete(next)
    write(saved?.text ?? '')
    pick(saved?.anchor)
    showSource(saved?.source ?? false)
    tint(saved?.color ?? 'yellow')
    jump(saved?.focus ?? '')
    zoom(saved?.zoom ?? 100)
    fullZoom.current = saved?.fullZoom
    tools.change('pointer')
    warn('')
    tell('')
    choose(next)
  }
  useLayoutEffect(() => {
    const pending = [...drafts.current.values(), { anchor: draft, text: body }].filter(
      (d) => d.anchor || d.text,
    ).length
    return registerLocalPreview(
      marks.length || pending
        ? '关闭这批 ' +
            files.length +
            ' 份本地文件，将清除 ' +
            marks.length +
            ' 条临时批注和 ' +
            pending +
            ' 份草稿。已另存的文件不含本地批注。确认关闭？'
        : '',
    )
  }, [marks, body, draft, index, files.length])
  useLayoutEffect(() => {
    let current = true
    open(undefined)
    expand(false)
    fail('')
    if (/\.pdf$/i.test(file.name)) return
    readLocal(file)
      .then((p) => {
        if (current) open(p)
      })
      .catch(() => {
        if (current) fail('无法读取此文件，请用本机软件打开。')
      })
    return () => {
      current = false
    }
  }, [file])
  const notes = marks.filter((m) => m.index === index)
  function mark(anchor: Anchor) {
    if (tools.mode === 'highlight') {
      add(anchor)
      return
    }
    if (tools.mode !== 'comment') return
    if (!draft) {
      if (anchor.type === 'text') showSource(anchor.view === 'source')
      jump('')
      pick(anchor)
    } else warn('已保留原选区。清除后可重新选择。')
    expand(false)
    focusInput((i) => i + 1)
  }
  function add(direct?: Anchor) {
    if (!doc || (!body.trim() && !draft && !direct)) return
    const id = crypto.randomUUID()
    save((previous) => [
      ...previous,
      {
        id,
        index,
        anchor_json: direct ?? draft ?? null,
        highlight_color: color,
        content_sha256: doc.content_sha256,
        mark_hidden: false,
        deleted_at: null,
        body: direct ? '' : body.trim(),
      },
    ])
    if (direct) return
    write('')
    pick(undefined)
    warn('')
    jump(id)
  }
  return (
    <>
      <div className="file-controls">
        <SaveFile
          key={index}
          team={team}
          local={file}
          stay
          onSaved={(result) => tell('已保存 ' + result.file_path + '，不含本地批注。')}
        />
        <button onClick={close}>
          <X />
          关闭本地预览
        </button>
      </div>
      <div className="file-layout local-layout">
        <div className="file-reader">
          <div className="file-bar">
            <FileText />
            <select
              aria-label="本地文件"
              value={index}
              onChange={(e) => switchFile(Number(e.target.value))}
            >
              {files.map((f, i) => (
                <option value={i} key={i}>
                  {f.name}
                </option>
              ))}
            </select>
            {doc && (
              <button className="icon" type="button" aria-label="全屏阅读" onClick={() => expand(true)}>
                <Maximize2 />
              </button>
            )}
            {doc && ['markdown', 'latex', 'html'].includes(doc.format) && (
              <ViewMode source={source} change={showSource} />
            )}
            {doc && <MarkTools preview={doc} tools={tools} source={source} />}
          </div>
          {!!skipped.length && (
            <details className="file-details">
              <summary>最多预览 10 份，另有 {skipped.length} 份未打开</summary>
              {skipped.join('、')}
            </details>
          )}
          {indexError && <small role="status">项目文件源暂时不可用，本地预览已保留。</small>}
          {saved && <small role="status">{saved}</small>}
          <small className="isolation">
            仅本机可见，离开后批注清除。{doc?.format === 'html' && ' HTML 采用静态阅读。'}
          </small>
          {/\.pdf$/i.test(file.name) ? (
            <div className="file-hint">
              <LocalPdf file={file} />
            </div>
          ) : doc ? (
            <Reader
              team={team}
              preview={doc}
              notes={notes}
              draft={draft}
              pick={mark}
              mode={tools.mode}
              regionZoom={regionZoom}
              onRegionZoom={zoom}
              source={source}
              pauseAudio={full}
              page={ignore}
              stale={ignore}
              focus={focus}
            />
          ) : (
            <div className="file-hint">{error || '正在读取文件…'}</div>
          )}
        </div>
        {doc && full && (
          <FullReader
            team={team}
            name={file.name}
            close={() => expand(false)}
            load={async () => doc}
            initialSource={source}
            initialAnchor={draft}
            tools={tools}
            zoomMemory={fullZoom}
            notes={notes}
            focus={focus}
            onAnnotate={(_, anchor) => mark(anchor)}
          />
        )}
        {doc && (
          <div className="discussion local-discussion">
            <h2>
              本地批注 <small>{notes.length}</small>
            </h2>
            <div className="note-list">
              {notes.map((n) => (
                <div className="discussion-note" key={n.id}>
                  {n.anchor_json && (
                    <button
                      className="quote"
                      data-mark={n.highlight_color}
                      onClick={() => {
                        if (n.anchor_json?.type === 'text') showSource(n.anchor_json.view === 'source')
                        jump(n.id)
                      }}
                    >
                      <span>{excerpt(n.anchor_json)}</span>
                    </button>
                  )}
                  <p>{n.body}</p>
                  <div className="note-tools">
                    <button
                      className="danger"
                      onClick={async () => {
                        if (
                          await confirmAction('删除 ' + file.name + ' 的这条本地批注？删除后无法恢复。')
                        )
                          save((old) => old.filter((m) => m.id !== n.id))
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="compose">
              {draft && (
                <div className="row draft-quote" data-mark={color}>
                  <span>{excerpt(draft)}</span>
                  <button
                    className="icon"
                    aria-label="清除选区"
                    onClick={() => {
                      pick(undefined)
                      warn('')
                    }}
                  >
                    <X />
                  </button>
                </div>
              )}
              {warning && <small role="status">{warning}</small>}
              <textarea
                ref={comment}
                aria-label="本地批注"
                placeholder="写下批注…"
                value={body}
                onChange={(e) => write(e.target.value)}
              />
              <div className="row">
                {draft && <MarkColors {...tools} />}
                <button className="primary" disabled={!draft && !body.trim()} onClick={() => add()}>
                  {draft && !body.trim() ? '仅高亮' : '添加批注'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  )
}
function ignore() {}
const excerpt = (a: Anchor) => (a.type === 'text' ? a.quote : '图片选区')
