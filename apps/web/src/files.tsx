import { useEffect, useState, useCallback, useLayoutEffect, useRef } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  File as FileGlyph,
  FileImage,
  FileText,
  Table,
  FileCode2,
  Settings2,
  RefreshCw,
  GitBranch,
  MessagesSquare,
  Download,
  Maximize2,
  FileAudio,
  FileVideo,
  Presentation,
  PanelLeft,
  ShieldCheck,
  Files as FilesIcon,
  ExternalLink,
  Bell,
  BellRing,
  FolderInput,
  Link2,
  Check,
} from 'lucide-react'
import type {
  Source,
  FileIndex,
  Entry,
  FilePreview,
  Anchor,
  FileComment,
  FileRef,
  FileStats,
} from '@linker/contracts'
import { api, Dialog, ErrorLine, field, Form, post, request, type Team, useAction } from './common'
import { excerpt, fileQuery, fileLink, locationNote, sourceKey, sourceNames } from './file-links'
import { GitHistory } from './history'
import { RepositoryHistory } from './repository-history'
import { Reader } from './reader'
import { FileActions } from './file-actions'
import { canLeaveLocalPreview } from './local-preview-guard'
import { MarkTools, useReaderTools, ViewMode } from './reader-tools'
import { FullReader, loadPreview, type Zoom } from './full-reader'
import { Discussion } from './discussion'
import { LocalFiles } from './local-files'
import { SaveFile } from './save-file'
import { ReferenceOriginal, Storage } from './attachment-storage'
import './files.css'

function directoryLink(team: Team) {
  const base = '#/p/' + team.project.id
  const suffix = location.hash.slice((base + '/files/').length)
  return base + '/agents/directory/' + suffix
}

function Settings({
  team,
  index: snapshot,
  close,
}: {
  team: Team
  index: FileIndex
  close: () => void
}) {
  const [index] = useState(snapshot)
  const opt = index.settings!
  return (
    <Dialog title="文件源与权限" close={close}>
      <Form
        label="保存设置"
        submit={async (f) => {
          await request(
            team.path,
            'PATCH',
            {
              server_dirs_json: f.getAll('directories'),
              allow_html_scripts: f.has('scripts'),
              allow_file_download: f.has('download'),
            },
            opt.settings_version,
          )
          team.refresh()
          close()
        }}
      >
        {opt.server.length > 0 && (
          <div className="file-options">
            <strong>服务器共享目录</strong>
            {opt.server.map((k) => (
              <label key={k} className="check">
                <input
                  name="directories"
                  type="checkbox"
                  value={k}
                  defaultChecked={opt.server_dirs_json.includes(k)}
                />
                {k}
              </label>
            ))}
          </div>
        )}
        <label className="check">
          <input type="checkbox" name="download" defaultChecked={index.allow_file_download} />
          允许成员下载原件
        </label>
        <label className="check">
          <input type="checkbox" name="scripts" defaultChecked={index.allow_html_scripts} />
          允许 HTML 在沙箱内运行交互脚本
        </label>
        <small>
          修改会影响全项目。关闭来源后，成员无法再打开对应文件和讨论，已公开的任务摘要继续保留。
        </small>
      </Form>
    </Dialog>
  )
}
function FileIcon({ name }: { name: string }) {
  return /\.(png|jpe?g|webp|gif|svg)$/i.test(name) ? (
    <FileImage />
  ) : /\.(csv|xlsx?)$/i.test(name) ? (
    <Table />
  ) : /\.pptx?$/i.test(name) ? (
    <Presentation />
  ) : /\.(mp3|m4a|ogg|wav|flac|aac)$/i.test(name) ? (
    <FileAudio />
  ) : /\.(mp4|mov|webm|mkv|avi)$/i.test(name) ? (
    <FileVideo />
  ) : /\.(md|tex|pdf|txt|docx?)$/i.test(name) ? (
    <FileText />
  ) : /\.(py|tsx?|jsx?|html)$/i.test(name) ? (
    <FileCode2 />
  ) : (
    <FileGlyph />
  )
}
type TreeProps = {
  revision?: number
  path: string
  file: FileRef
  open: (name: string) => void
  pending: Map<string, number>
}
function PendingCount({ count }: { count?: number }) {
  return count ? (
    <small className="pending-count" title={count + ' 条未解决讨论'}>
      {count}
    </small>
  ) : null
}
function FolderRow({
  path,
  file,
  open,
  name,
  label,
  pending,
  revision,
}: TreeProps & { name: string; label: string }) {
  const [expanded, show] = useState(file.file_path.startsWith(name + '/'))
  const [children, set] = useState<{ entries: Entry[]; revision?: number }>(),
    [error, fail] = useState('')
  const [delivery, info] = useState<FileIndex['delivery']>()
  useEffect(() => {
    if (file.file_path.startsWith(name + '/')) show(true)
  }, [file.file_path, name])
  const url = path + '/files?' + fileQuery({ ...file, file_path: name })
  useEffect(() => {
    if (!expanded) return
    let current = true
    fail('')
    request<FileIndex>(url)
      .then((index) => {
        if (current) {
          set({ entries: index.entries ?? [], revision })
          info(index.delivery)
        }
      })
      .catch((e) => {
        if (current) fail(e.message)
      })
    return () => {
      current = false
    }
  }, [url, expanded, revision])
  return (
    <>
      <button onClick={() => show(!expanded)} aria-expanded={expanded}>
        {expanded ? <ChevronDown /> : <ChevronRight />}
        {expanded ? <FolderOpen /> : <Folder />}
        <span title={label}>{label}</span>
        <PendingCount count={pending.get(name)} />
      </button>
      {expanded && (
        <div className="subfolder">
          {error ? (
            <small>{error}</small>
          ) : children ? (
            <>
              {delivery && (
                <details className="delivery-summary">
                  <summary>交付摘要</summary>
                  {delivery.summary}
                </details>
              )}
              <Tree
                path={path}
                open={open}
                file={file}
                entries={children.entries}
                parent={name + '/'}
                pending={pending}
                revision={children.revision}
              />
            </>
          ) : (
            <small>读取中…</small>
          )}
        </div>
      )}
    </>
  )
}
function Tree({
  path,
  file,
  open,
  entries,
  pending,
  revision,
  parent = '',
}: TreeProps & { entries: Entry[]; parent?: string }) {
  return (
    <>
      {!entries.length && <small>目录为空</small>}
      {entries.map((e) => {
        const name = parent + e.name
        return e.kind === 'directory' ? (
          <FolderRow
            key={name}
            path={path}
            file={file}
            name={name}
            label={e.label ?? e.name}
            open={open}
            pending={pending}
            revision={revision}
          />
        ) : (
          <button
            key={name}
            data-path={name}
            data-tip={name}
            className={'leaf ' + (name === file.file_path ? 'active' : '')}
            onClick={() => open(name)}
          >
            <FileIcon name={name} />
            <span>{e.label ?? e.name}</span>
            <PendingCount count={pending.get(name)} />
          </button>
        )
      })}
    </>
  )
}
type DiscussionHistory = { rows: FileComment[]; unresolved: number; withdrawn?: boolean }

function PreviousVersion({ team, file, target }: { team: Team; file: FileRef; target?: string }) {
  const [history, set] = useState<DiscussionHistory>()
  const [error, fail] = useState('')
  const query = fileQuery(file)
  useEffect(() => {
    let active = true
    request<DiscussionHistory>(team.path + '/comments/history?' + query)
      .then((data) => {
        if (active) set(data)
      })
      .catch((e) => {
        if (active) fail(e.message)
      })
    return () => {
      active = false
    }
  }, [team.path, query])
  return (
    <div className="file-hint">
      <strong>原文件版本无法定位</strong>
      <span>
        {file.file_path} · SHA-256 {file.content_sha256?.slice(0, 10)}
      </span>
      <p>当前文件已变化或不可用。此处只展示该版本的历史讨论。</p>
      <ErrorLine message={error} />
      {history?.rows.map((n) => (
        <article key={n.id} className={'discussion-note ' + (target === n.id ? 'highlighted' : '')}>
          <strong>
            {n.author_display_name} · @{n.author}
          </strong>
          {n.anchor_json && <blockquote>{excerpt(n.anchor_json)}</blockquote>}
          <p>{n.deleted_at ? '原评论已删除' : n.body}</p>
        </article>
      ))}
      <a href={fileLink(team.project.id, { ...file, content_sha256: undefined })}>查看当前文件</a>
    </div>
  )
}

function OpenFile({
  personal,
  sourceLabel,
  team,
  file,
  revision,
  showTalk,
  hideTalk,
  target,
  watching,
}: {
  team: Team
  file: FileRef
  revision: number
  showTalk: () => void
  hideTalk: () => void
  target?: string
  watching?: boolean
  personal: boolean
  sourceLabel: string
}) {
  const [preview, set] = useState<FilePreview>(),
    [error, fail] = useState('')
  const [unresolved, pendingReview] = useState(0)
  const [notes, store] = useState<FileComment[]>([]),
    [loadError, warn] = useState('')
  const [source, switchView] = useState(false),
    [page, turn] = useState(1),
    [bodyView, showBody] = useState(false)
  const [full, expand] = useState(false)
  const fullZoom = useRef<Zoom>(undefined)
  const [regionZoom, setRegionZoom] = useState(100)
  const [focusRequest, requestFocus] = useState(0)
  const [showPath, revealPath] = useState(false)
  const [withdrawn, revoke] = useState(false)
  const rawTools = useReaderTools()
  const saving = useAction()
  const [composing, compose] = useState<string>()
  const binding = useRef<string | undefined>(undefined)
  const [draft, pick] = useState<Anchor>(),
    [changed, stale] = useState<string[]>([]),
    [focus, highlight] = useState(target),
    [jump, revisit] = useState(0)
  const query = fileQuery(file)
  const path = team.path
  const watch = useAction()
  const [copied, copy] = useState(false)
  const [copyError, manual] = useState('')
  const lastTarget = useRef<string | undefined>(undefined)
  const goTo = (n: FileComment) => {
    const root = locationNote(notes, n)
    const a = root?.anchor_json
    if (a && 'page' in a && root?.content_sha256 === preview?.content_sha256) turn(a.page)
    if (a?.type === 'text') {
      switchView(a.view === 'source')
      showBody(a.view === 'read')
    }
    highlight(n.id)
    revisit((i) => i + 1)
  }
  useEffect(() => {
    if (!target) {
      lastTarget.current = undefined
      return
    }
    if (composing || lastTarget.current === target) return
    const n = notes.find((n) => n.id === target)
    if (!n) return
    lastTarget.current = target
    goTo(n)
    showTalk()
  }, [target, notes, composing])
  useEffect(() => {
    let current = true
    fail('')
    request<FilePreview>(path + '/files/content?' + (binding.current || query) + '&page=' + page)
      .then((data) => {
        if (current) {
          if (binding.current && binding.current !== fileQuery(data))
            throw new Error('文件版本已变化，请刷新文件。')
          binding.current = fileQuery(data)
          set(data)
          if (data.preview_error && data.content) switchView(true)
        }
      })
      .catch((e) => {
        if (current) {
          fail(e.message)
          set(undefined)
        }
      })
    return () => {
      current = false
    }
  }, [path, query, page])
  const digest = preview?.content_sha256
  const plainReport = preview?.format === 'html' && bodyView
  const version = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (version.current && digest && version.current !== digest) {
      pick(undefined)
      store([])
      lastTarget.current = undefined
    }
    version.current = digest
  }, [digest])
  useEffect(() => {
    if (!preview || !digest) return
    let current = true
    // Read one authorized set of threads for the binding and resolved commit.
    // The reader groups by the displayed digest. Reopening a live file here
    // would race a save between the preview and the comments request.
    const historyQuery = fileQuery({ ...preview, content_sha256: undefined })
    request<DiscussionHistory>(path + '/comments/history?' + historyQuery)
      .then((history) => {
        if (current) {
          if (history.withdrawn) {
            revoke(true)
            expand(false)
            set(undefined)
            store([])
            return
          }
          store(history.rows)
          pendingReview(history.unresolved)
          warn('')
        }
      })
      .catch((e) => {
        if (current) {
          store([])
          warn(e.message)
          if ([403, 404, 503].includes(e.status)) {
            set(undefined)
            fail(e.message)
          }
        }
      })
    return () => {
      current = false
    }
  }, [path, query, digest, preview?.binding_id, preview?.commit_sha, revision])
  if (withdrawn)
    return (
      <div className="file-hint missing" role="status">
        此文件已撤回，原链接已失效。
      </div>
    )
  if (error && file.content_sha256 && !file.commit_sha && file.source_type !== 'space')
    return <PreviousVersion team={team} file={file} target={target} />
  if (error)
    return (
      <div className="file-hint">
        <strong>{file.file_path}</strong>
        {error}
      </div>
    )
  if (!preview) return <div className="file-hint">读取 {file.file_path}…</div>
  const p = preview,
    canSwitch = ['html', 'markdown', 'csv', 'latex'].includes(p.format) && !p.too_large
  const download = p.allow_download
    ? api + path + '/files/download?' + fileQuery(p) + '&sha256=' + digest
    : undefined
  const taskCode = file.source_type === 'delivery' ? file.file_path.split('/')[0] : null
  const round = taskCode && file.file_path.split('/')[1]
  const task = taskCode && team.tasks.find((t) => team.project.prefix + '-' + t.seq_no === taskCode)
  const label = taskCode ? file.file_path.split('/').at(-1)!.replace(/^\d+-/, '') : file.file_path
  const delivery = taskCode && round ? taskCode + ' · 第 ' + round.slice(1) + ' 轮' : ''
  const tools = {
    ...rawTools,
    busy: saving.busy,
    error: saving.error,
    change: (next: typeof rawTools.mode) => {
      if (next !== 'pointer' && p.format === 'html' && !source) showBody(true)
      saving.setError('')
      rawTools.change(next)
    },
  }
  const focused = locationNote(
    notes,
    notes.find((n) => n.id === (composing ?? focus)),
  )
  const currentAnchor =
    (composing || !focused?.mark_hidden) && focused?.content_sha256 === digest
      ? focused?.anchor_json
      : undefined
  const select = (anchor?: Anchor) => {
    pick(anchor)
    saving.setError('')
    if (!anchor) return
    if ('page' in anchor) turn(anchor.page)
    if (anchor.type === 'text') {
      switchView(anchor.view === 'source')
      showBody(anchor.view === 'read')
    }
    highlight(undefined)
    revisit((i) => i + 1)
    showTalk()
  }
  const mark = (anchor: Anchor) => {
    if (composing || saving.busy || tools.mode === 'pointer') return
    if (tools.mode === 'highlight') {
      if (team.offline) {
        saving.setError('连接恢复后可保存高亮。')
        return
      }
      void saving.run(async () => {
        await post(
          path + '/comments',
          {
            ...Object.fromEntries(new URLSearchParams(fileQuery(p))),
            anchor_json: anchor,
            highlight_color: tools.color,
          },
          undefined,
          'file-highlight',
        )
        team.refresh()
      })
      return
    }
    // A comment can already have a recipient grant. Do not silently retarget it.
    if (!draft) select(anchor)
    else {
      showTalk()
      saving.setError('已保留原选区。请先清除选区再重新选择。')
    }
    expand(false)
    requestFocus((i) => i + 1)
  }
  const locate = (n: FileComment) => {
    goTo(notes.find((m) => m.id === composing) ?? n)
    hideTalk()
  }
  return (
    <>
      <div className="file-reader">
        <div className="file-bar">
          <div className="file-identity">
            <FileIcon name={file.file_path} />
            {delivery &&
              (task ? (
                <a
                  className="delivery-origin"
                  href={'#/p/' + team.project.id + '/tasks/' + task.id + '/' + round}
                  aria-label={delivery + '交付 · 查看来源任务'}
                >
                  {delivery}
                  <ExternalLink />
                </a>
              ) : (
                <span>{delivery}</span>
              ))}
            <button
              className="text-button file-path"
              data-tip={file.file_path}
              aria-label={'查看路径 · ' + label}
              aria-expanded={showPath}
              onClick={() => revealPath(!showPath)}
            >
              <strong>{label}</strong>
            </button>
          </div>
          {canSwitch && (
            <ViewMode
              source={source}
              change={(next) => {
                switchView(next)
                showBody(false)
                tools.change('pointer')
              }}
            />
          )}
          <MarkTools
            preview={p}
            tools={tools}
            source={source}
            staticBody={plainReport}
            locked={!!composing}
          />
          <div className="file-utilities">
            <button
              type="button"
              className="icon"
              aria-label="全屏阅读"
              disabled={!!p.page && p.page !== page}
              onClick={() => expand(true)}
            >
              <Maximize2 />
            </button>
            <button
              className="icon"
              aria-label={copied ? '已复制链接' : '复制文件链接'}
              onClick={async () => {
                const url = new URL(fileLink(team.project.id, p), location.href).href
                manual('')
                try {
                  await navigator.clipboard.writeText(url)
                  copy(true)
                  setTimeout(() => copy(false), 2000)
                } catch {
                  manual(url)
                }
              }}
            >
              {copied ? <Check /> : <Link2 />}
            </button>
            {p.allow_download && (
              <a className="icon" aria-label="下载原件" href={download}>
                <Download />
              </a>
            )}
            <FileActions label="更多文件操作">
              <button
                className="text-button"
                data-tip={watching ? '取消关注' : '关注文件动态'}
                aria-pressed={!!watching}
                disabled={watching === undefined || watch.busy || team.offline}
                onClick={() =>
                  void watch.run(async () => {
                    await post(path + '/file-watch', { ...file, watching: !watching })
                    team.refresh()
                  })
                }
              >
                {watching ? <BellRing /> : <Bell />}
                {watching ? '取消关注' : '关注文件动态'}
              </button>
              {!personal && <ReferenceOriginal team={team} file={p} source={sourceLabel} menu />}
              {p.allow_download && <SaveFile team={team} original={p} comments={notes} />}
            </FileActions>
          </div>
        </div>
        {showPath && (
          <small className="file-details">
            {sourceLabel} · {file.file_path} · {digest?.slice(0, 10)}
          </small>
        )}
        <ErrorLine message={watch.error} />
        <ErrorLine message={saving.error} />
        {copyError && (
          <input
            readOnly
            aria-label="复制文件链接"
            value={copyError}
            onFocus={(e) => e.target.select()}
          />
        )}
        {p.format === 'html' && !source && (
          <small className="isolation">
            <ShieldCheck />
            {p.allow_html_scripts && !bodyView
              ? '交互沙箱 · 批注将切换到静态正文'
              : '静态阅读 · 脚本已关闭'}
            <button
              type="button"
              onClick={() => {
                showBody(!bodyView)
                tools.change('pointer')
              }}
            >
              {bodyView ? '返回报告' : '正文批注'}
            </button>
          </small>
        )}
        {p.page && page !== p.page ? (
          <div className="file-hint" role="status">
            正在读取第 {page} 页…
          </div>
        ) : (
          <Reader
            team={team}
            preview={p}
            notes={notes}
            source={source}
            plainReport={plainReport}
            pauseAudio={full}
            draft={draft}
            pick={mark}
            mode={tools.busy ? 'pointer' : tools.mode}
            regionZoom={regionZoom}
            onRegionZoom={setRegionZoom}
            page={turn}
            stale={stale}
            focus={focused?.id}
            jump={jump}
            selectionLocked={!!composing}
          />
        )}
        <div className="file-foot">
          <details>
            <summary>版本 · {digest?.slice(0, 10)}</summary>
            <span>
              {p.mime} · {p.size.toLocaleString()} 字节 · SHA-256 {digest}
            </span>
          </details>
        </div>
      </div>
      {full && (
        <FullReader
          team={team}
          name={delivery ? delivery + ' · ' + label : label}
          zoomMemory={fullZoom}
          notes={notes}
          tools={tools}
          focus={focused?.id}
          expectedDigest={digest}
          initialPage={p.page}
          onReturnPage={turn}
          initialSource={source}
          initialAnchor={draft ?? currentAnchor ?? undefined}
          selectionLocked={!!composing}
          onAnnotate={
            composing
              ? undefined
              : (view, anchor) => {
                  if ('local' in view || fileQuery(view) !== fileQuery(p)) return
                  mark(anchor)
                }
          }
          workspaceReport={plainReport ? 'text' : 'sandbox'}
          close={() => expand(false)}
          onUnavailable={(reason) => {
            expand(false)
            set(undefined)
            fail(reason)
          }}
          load={(n, signal) =>
            loadPreview(path + '/files/content?' + fileQuery(p) + '&page=' + n, signal)
          }
          download={download}
          extras={!personal && <ReferenceOriginal team={team} file={p} source={sourceLabel} />}
        />
      )}
      <div className="notes-pane">
        <ErrorLine message={loadError} />
        {unresolved > 0 && <small>{unresolved} 条旧批注的来源或版本待核对，未标记到当前文件。</small>}
        <Discussion
          key={digest}
          focusRequest={focusRequest}
          personal={personal}
          team={team}
          preview={p}
          notes={notes}
          draft={draft}
          pick={select}
          stale={changed}
          locate={locate}
          composeAt={(n) => {
            compose(n?.id)
            if (n) tools.change('pointer')
            if (n && n.content_sha256 === digest) goTo(n)
          }}
          focus={focus}
          read={() => {
            tools.change('comment')
            hideTalk()
          }}
          target={target}
        />
      </div>
    </>
  )
}

function Browser({
  team,
  source,
  revision,
  route,
}: {
  team: Team
  source: Source
  revision: number
  route: URLSearchParams
}) {
  const git = source.source_type === 'github'
  const [showTree, tree] = useState(!matchMedia('(max-width: 1050px)').matches)
  const [showNotes, talk] = useState(!matchMedia('(max-width: 1050px)').matches || route.has('comment'))
  useEffect(() => {
    const media = matchMedia('(max-width: 1050px)')
    const resize = () => {
      tree(!media.matches)
      talk(!media.matches)
    }
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  const [history, graph] = useState(false),
    [refresh, reload] = useState(0)
  const [listing, record] = useState<{
      key: string
      index: FileIndex
      revision?: number
      automatic?: string
    }>(),
    [error, fail] = useState('')
  const [newHead, latest] = useState<string | null>(null)
  const [stats, putStats] = useState<FileStats>()
  const [statError, statFail] = useState('')
  const selected = git ? route.get('commit_sha') : null
  const root = {
    source_type: source.source_type,
    source_ref: source.source_ref,
    binding_id: source.binding_id,
    file_path: '',
    commit_sha: selected,
  }
  const rootPath = team.path + '/files?' + fileQuery(root)
  const listingKey = rootPath + '#' + (git && !selected ? (team.project.default_branch ?? '') : '')
  const statUrl = team.path + '/file-stats?' + fileQuery({ ...root, commit_sha: null })
  useEffect(() => {
    if (!source.online) return
    let current = true
    request<FileStats>(statUrl)
      .then((d) => {
        if (current) {
          putStats(d)
          statFail('')
        }
      })
      .catch((e) => {
        if (current) {
          putStats(undefined)
          statFail(e.message)
        }
      })
    return () => {
      current = false
    }
  }, [statUrl, revision, source.online])
  const index = listing?.key === listingKey ? listing.index : undefined
  const action = useAction()
  useEffect(() => {
    let current = true
    record((prev) => (prev?.key === listingKey && source.scope ? prev : undefined))
    fail('')
    if (!source.online) {
      fail('设备离线，暂时无法读取。上线后可重试。')
      return
    }
    request<FileIndex>(rootPath)
      .then((d) => {
        if (!current) return
        // Keep the file the reader already opened, even if a newly shared file
        // sorts before it. Only refresh descendants of folders still present.
        record((previous) => ({
          key: listingKey,
          index: d,
          revision: source.source_type === 'space' ? revision : undefined,
          automatic:
            (source.source_type === 'space' && previous?.key === listingKey && previous.automatic) ||
            d.entries?.find((e) => /^readme\.md$/i.test(e.name) && e.kind === 'file')?.name ||
            d.entries?.find((e) => e.kind === 'file')?.name,
        }))
      })
      .catch((e) => {
        if (current) fail(e.message)
      })
    return () => {
      current = false
    }
  }, [rootPath, listingKey, refresh, source.online, source.source_type === 'space' ? revision : 0])
  const entries = index?.entries || []
  const name = route.get('file_path') || (index && listing?.automatic) || ''
  const sha = selected || index?.commit_sha
  const file = {
    ...root,
    file_path: name,
    commit_sha: sha,
    content_sha256: route.get('content_sha256') ?? undefined,
  }
  const pending = new Map<string, number>()
  for (const item of stats?.counts ?? []) {
    if ((item.commit_sha ?? null) !== (sha ?? null) || !item.open) continue
    let key = ''
    for (const part of item.file_path.split('/')) {
      key = key ? key + '/' + part : part
      pending.set(key, (pending.get(key) || 0) + item.open)
    }
  }
  const missing =
    (git || source.source_type === 'space') &&
    !!name &&
    !name.includes('/') &&
    !entries.some((e) => e.kind === 'file' && e.name === name)
  const pick = (name: string, commit?: string | null) => {
    location.hash = fileLink(team.project.id, { ...root, file_path: name, commit_sha: commit })
  }
  const refreshFiles = () =>
    void action.run(async () => {
      if (git)
        await request(
          team.path +
            '/git/graph?limit=1&refresh=1&source_ref=' +
            encodeURIComponent(source.source_ref) +
            (source.binding_id ? '&binding_id=' + source.binding_id : ''),
        )
      reload((n) => n + 1)
      team.refresh()
    })
  const updateHead = useCallback((s: string | null) => latest(s), [])
  const narrow = () => matchMedia('(max-width: 1050px)').matches
  const read = () => {
    if (narrow()) {
      tree(false)
      talk(false)
    }
  }
  const comment = () => {
    talk(true)
    if (narrow()) tree(false)
  }
  return (
    <>
      <div className="file-controls">
        <button
          className="icon"
          aria-label="目录"
          aria-pressed={showTree}
          onClick={() => {
            tree(!showTree)
            if (narrow()) talk(false)
          }}
        >
          <PanelLeft />
        </button>
        {git && (
          <button className="text-button" aria-pressed={history} onClick={() => graph(!history)}>
            <GitBranch />
            Git 提交图
          </button>
        )}
        {git && sha && (
          <button className="head-ref" data-tip={sha} onClick={() => pick(name, null)}>
            {selected ? sha.slice(0, 7) : index?.default_branch || 'HEAD'}
            {selected && ' · 回到最新'}
          </button>
        )}
        <button
          className="icon"
          aria-label="刷新文件与历史"
          disabled={action.busy}
          onClick={refreshFiles}
        >
          <RefreshCw />
        </button>
        <button
          aria-label="讨论"
          aria-pressed={showNotes}
          className="icon"
          onClick={() => (showNotes ? talk(false) : comment())}
        >
          <MessagesSquare />
        </button>
      </div>
      {git && history && (
        <GitHistory
          path={team.path}
          file={name}
          source={source.source_ref}
          binding={source.binding_id}
          active={sha || newHead}
          latest={updateHead}
          refresh={refresh}
          counts={stats?.counts}
          onPick={(commit, path) => {
            pick(path || name, commit)
            read()
          }}
        />
      )}
      {statError && (
        <div className="file-stats-error">
          <ErrorLine message={'无法读取讨论统计。' + statError} />
        </div>
      )}
      <div
        className={
          'file-layout ' +
          (showTree ? 'tree-open ' : '') +
          (showNotes ? 'notes-open ' : '') +
          (name && !missing ? 'has-file ' : '') +
          (error ? 'failed' : '')
        }
      >
        {action.error && <ErrorLine message={action.error} />}
        {error ? (
          <div className="file-hint">
            <strong>{error}</strong>
            <button onClick={refreshFiles}>重试</button>
          </div>
        ) : !index ? (
          <div className="file-hint">正在读取目录…</div>
        ) : (
          <>
            <div className="file-tree">
              <h2>
                <FilesIcon />
                文件目录
              </h2>
              <Tree
                key={fileQuery(root) + sha + refresh}
                revision={listing?.revision}
                path={team.path}
                file={{ ...file, content_sha256: undefined }}
                pending={pending}
                open={(path) => {
                  pick(path, selected)
                  read()
                }}
                entries={entries}
              />
            </div>
            {!name ? (
              <div className="file-hint">
                {source.scope && !entries.length
                  ? source.scope === 'private'
                    ? '还没有文件 · 仅本人可见'
                    : '暂时没有共享文件'
                  : '打开目录，选择文件开始阅读'}
              </div>
            ) : missing ? (
              <div className="file-hint missing">
                <strong>{name}</strong>
                <span>{git ? '该提交下无此文件' : '此文件已撤回，原链接已失效。'}</span>
              </div>
            ) : (
              <OpenFile
                personal={source.scope === 'private'}
                sourceLabel={source.label}
                key={fileQuery(file) + refresh}
                team={team}
                file={file}
                revision={revision}
                showTalk={comment}
                hideTalk={read}
                target={route.get('comment') ?? undefined}
                watching={stats?.watching.includes(name)}
              />
            )}
          </>
        )}
      </div>
    </>
  )
}
export function FileWorkspace({
  team,
  revision,
  locationKey,
}: {
  team: Team
  revision: number
  locationKey?: string
}) {
  const [snapshot, set] = useState<{ index: FileIndex; revision: number }>(),
    [error, fail] = useState('')
  const [manage, settings] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const [local, openLocal] = useState<{ id: string; files: File[]; skipped: string[] }>()
  useLayoutEffect(() => {
    openLocal(undefined)
  }, [locationKey])
  const route = new URLSearchParams(locationKey || '')
  useEffect(() => {
    let current = true
    request<FileIndex>(team.path + '/files')
      .then((d) => {
        if (current) {
          set({ index: d, revision })
          fail('')
        }
      })
      .catch((e) => {
        if (current) {
          fail(e.message)
          set(undefined)
        }
      })
    return () => {
      current = false
    }
  }, [team.path, revision])
  const legacy = route.has('comment') && (!route.has('binding_id') || !route.has('content_sha256'))
  const [unresolved, mark] = useState<string>()
  useEffect(() => {
    if (!legacy) return
    let active = true
    const cid = route.get('comment')!
    request<{ status: string; ref?: FileRef }>(
      team.path + '/comments/' + encodeURIComponent(cid) + '/reference',
    )
      .then(({ ref }) => {
        if (!active) return
        if (!ref) mark(locationKey)
        else location.replace(fileLink(team.project.id, ref, cid))
      })
      .catch(() => {
        if (active) mark(locationKey)
      })
    return () => {
      active = false
    }
  }, [legacy, locationKey, team.path, team.project.id])
  if (legacy)
    return unresolved === locationKey ? (
      <div className="empty">
        <strong>原批注的来源或版本待核对</strong>
        <RepositoryHistory team={team} comment={route.get('comment') || undefined} />
        <a href={'#/p/' + team.project.id + '/files'}>查看当前文件源</a>
      </div>
    ) : (
      <p>正在核对原始版本…</p>
    )
  const index: FileIndex | undefined =
    snapshot?.index ??
    (local ? { sources: [], allow_file_download: false, allow_html_scripts: false } : undefined)
  if (!index) return error ? <ErrorLine message={error} /> : <p>正在读取文件源…</p>
  const candidate = route.has('source_ref')
    ? index.sources.find(
        (s) => s.source_type === route.get('source_type') && s.source_ref === route.get('source_ref'),
      )
    : index.sources[0]
  const mismatch = route.has('binding_id')
    ? route.get('binding_id') !== candidate?.binding_id
    : !!candidate?.reused && !!route.get('file_path')
  const source = mismatch ? undefined : candidate
  return (
    <div className="file-space">
      <div className="file-sources">
        <select
          aria-label="文件源"
          value={local ? 'local' : source ? sourceKey(source) : ''}
          onChange={async (e) => {
            const next = index.sources.find((s) => sourceKey(s) === e.target.value)
            if (!next) return
            const link = fileLink(team.project.id, { ...next, file_path: '' })
            // A changed hash is guarded by Workspace, including browser back/forward.
            if (link !== location.hash) location.hash = link
            else if (local && (await canLeaveLocalPreview())) openLocal(undefined)
          }}
        >
          {local && <option value="local">本地预览 · {local.files.length} 份文件</option>}
          {!source && !local && <option value="">选择文件源</option>}
          {index.sources
            .filter((s) => !s.scope)
            .map((s) => (
              <option key={sourceKey(s)} value={sourceKey(s)}>
                {sourceNames[s.source_type]} · {s.label}
                {s.online ? '' : ' · 离线'}
              </option>
            ))}
          {index.sources
            .filter((s) => s.scope && s.scope !== 'member')
            .map((s) => (
              <option key={sourceKey(s)} value={sourceKey(s)}>
                {s.label}
              </option>
            ))}
          {index.sources.some((s) => s.scope === 'member') && (
            <optgroup label="成员共享">
              {index.sources
                .filter((s) => s.scope === 'member')
                .map((s) => (
                  <option key={sourceKey(s)} value={sourceKey(s)}>
                    {s.label}
                  </option>
                ))}
            </optgroup>
          )}
        </select>
        <input
          ref={picker}
          type="file"
          hidden
          multiple
          onChange={async (e) => {
            const chosen = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (chosen.length && (await canLeaveLocalPreview()))
              openLocal({
                id: crypto.randomUUID(),
                files: chosen.slice(0, 10),
                skipped: chosen.slice(10).map((f) => f.name),
              })
          }}
        />
        <button className="icon" aria-label="打开本地文件" onClick={() => picker.current?.click()}>
          <FolderInput />
        </button>
        {!local && <SaveFile team={team} />}
        {!local && (
          <FileActions label="管理文件源">
            <RepositoryHistory
              team={team}
              binding={mismatch ? route.get('binding_id') || undefined : undefined}
              comment={mismatch ? route.get('comment') || undefined : undefined}
            />
            <Storage team={team} label="附件与容量" />
            {index.settings ? (
              <button data-tip="文件源与权限" onClick={() => settings(true)}>
                <Settings2 />
                文件源与权限
              </button>
            ) : (
              <a href={directoryLink(team)} data-tip="管理 Agent 授权目录">
                <Settings2 />
                管理 Agent 授权目录
              </a>
            )}
          </FileActions>
        )}
      </div>
      {local ? (
        <LocalFiles
          key={local.id}
          team={team}
          files={local.files}
          skipped={local.skipped}
          indexError={error}
          close={async () => {
            if (await canLeaveLocalPreview()) openLocal(undefined)
          }}
        />
      ) : source ? (
        <Browser
          team={team}
          key={[
            sourceKey(source),
            source.binding_id,
            source.online,
            source.auth_version,
            index.allow_html_scripts,
            source.allow_download,
          ].join('/')}
          source={source}
          route={route}
          revision={snapshot?.revision ?? revision}
        />
      ) : (
        <div className="empty">
          <FolderOpen />
          <strong>
            {mismatch && candidate
              ? '该来源已更换，原文件待核对'
              : route.has('source_ref')
                ? '该文件源已撤回'
                : '尚未共享文件'}
          </strong>
          <a href={directoryLink(team)}>
            去项目 Agent 授权目录 <ExternalLink />
          </a>
        </div>
      )}
      {manage && index.settings && <Settings team={team} index={index} close={() => settings(false)} />}
    </div>
  )
}
