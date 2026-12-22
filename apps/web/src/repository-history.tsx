import { useEffect, useState } from 'react'
import { History } from 'lucide-react'
import type { HistoricalRepository, RepositoryNote, FilePreview } from '@linker/contracts'
import { Dialog, ErrorLine, localTime, request, type Team } from './common'
import { excerpt } from './file-links'
import { Reader } from './reader'
import './repository-history.css'

type List = { rows: RepositoryNote[]; next: boolean }
const ignore = () => {}
function useResource<T>(url: string) {
  const [result, set] = useState<{ url: string; value?: T; error?: string }>()
  useEffect(() => {
    let live = true
    request<T>(url)
      .then((value) => {
        if (live) set({ url, value })
      })
      .catch(() => {
        if (live) set({ url, error: '未能读取。请核对原库授权、提交和文件版本。' })
      })
    return () => {
      live = false
    }
  }, [url])
  return result?.url === url ? result : undefined
}

function Original({ team, path, note }: { team: Team; path: string; note: RepositoryNote }) {
  const a = note.anchor_json
  const [page, go] = useState(a && 'page' in a ? a.page : 1)
  const result = useResource<FilePreview>(path + '/' + note.id + '?page=' + page)
  if (!result) return <p>正在核对原提交与文件摘要…</p>
  if (!result.value) return <ErrorLine message={result.error || ''} />
  const preview = result.value
  return (
    <div className="archive-original">
      <Reader
        team={team}
        preview={preview}
        notes={[note]}
        focus={note.id}
        source={preview.format === 'code' || (a?.type === 'text' && a.view === 'source')}
        stale={ignore}
        page={go}
        selectionLocked
        pick={ignore}
      />
    </div>
  )
}

function NoteList({
  team,
  archive,
  comment,
}: {
  team: Team
  archive: HistoricalRepository
  comment?: string
}) {
  const [page, go] = useState(1)
  const [focus, select] = useState<string | undefined>(comment)
  const path = team.path + '/github/history/' + archive.binding_id
  const list = useResource<List>(
    path + '?page=' + page + (comment ? '&comment=' + encodeURIComponent(comment) : ''),
  )
  if (!list) return <p>正在核对批注访问权限…</p>
  if (!list.value) return <ErrorLine message={list.error || ''} />
  const { rows, next } = list.value
  return (
    <>
      <p className="meta">
        仓库 ID {archive.repo_id} · 第 {archive.generation} 次绑定 · {localTime(archive.retired_at)} 结束
        · {archive.comments} 条批注
      </p>
      {!rows.length && <p>这个绑定没有可查看的批注。</p>}
      {rows.map((note) => (
        <article key={note.id}>
          <div className="row wrap">
            <strong>{note.file_path}</strong>
            <a
              className="text-link"
              target="_blank"
              rel="noopener noreferrer"
              href={
                'https://github.com/' +
                archive.full_name +
                '/blob/' +
                note.commit_sha +
                '/' +
                note.file_path.split('/').map(encodeURIComponent).join('/')
              }
            >
              在 GitHub 查看提交 {note.commit_sha.slice(0, 10)} ↗
            </a>
          </div>
          <small>
            {note.parent_comment_id ? '回复' : '批注'} · @{note.author} {note.author_agent_name} ·{' '}
            {localTime(note.created_at)}
          </small>
          {note.anchor_json && <blockquote>{excerpt(note.anchor_json)}</blockquote>}
          <p>{note.body}</p>
          <div className="inline wrap">
            <button onClick={() => select(focus === note.id ? undefined : note.id)}>
              {focus === note.id ? '收起原文' : '查看原文'}
            </button>
            <details>
              <summary>核对版本</summary>
              <small>
                提交 {note.commit_sha}
                <br />
                文件摘要 {note.content_sha256}
                <br />
                批注 ID {note.id}
              </small>
            </details>
          </div>
          {focus === note.id && <Original team={team} path={path} note={note} />}
        </article>
      ))}
      {(page > 1 || next) && (
        <div className="row">
          <button disabled={page === 1} onClick={() => go(page - 1)}>
            上一页
          </button>
          第 {page} 页
          <button disabled={!next} onClick={() => go(page + 1)}>
            下一页
          </button>
        </div>
      )}
    </>
  )
}

function Archives({ team, binding, comment }: { team: Team; binding?: string; comment?: string }) {
  const params = new URLSearchParams()
  if (binding) params.set('binding', binding)
  if (comment) params.set('comment', comment)
  const list = useResource<HistoricalRepository[]>(team.path + '/github/history?' + params)
  const [selected, choose] = useState(binding)
  if (!list) return <p>正在核对历史仓库授权…</p>
  if (!list.value) return <ErrorLine message={list.error || ''} />
  const current = list.value.find((r) => r.binding_id === selected) ?? list.value[0]
  if (!current) return <p>没有可访问的历史绑定。需要保留原库授权，且当时和现在均为项目成员。</p>
  return (
    <>
      <p>历史批注只读。重新绑定同一仓库后，旧批注仍保留在原绑定。</p>
      <select
        aria-label="历史仓库绑定"
        value={current.binding_id}
        onChange={(e) => choose(e.target.value)}
      >
        {list.value.map((item) => (
          <option key={item.binding_id} value={item.binding_id}>
            {item.full_name} · 第 {item.generation} 次绑定
          </option>
        ))}
      </select>
      <NoteList key={current.binding_id} archive={current} team={team} comment={comment} />
    </>
  )
}

export function RepositoryHistory({
  team,
  icon,
  binding,
  comment,
}: {
  team: Team
  icon?: boolean
  binding?: string
  comment?: string
}) {
  const [open, show] = useState(false)
  const [all, showAll] = useState(false)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    if (!open) return
    const reload = () => refresh((n) => n + 1)
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [open])
  return (
    <>
      <button
        className={icon ? 'icon' : undefined}
        aria-label="历史绑定与批注"
        onClick={() => {
          showAll(false)
          show(true)
        }}
      >
        <History />
        {!icon && '历史绑定与批注'}
      </button>
      {open && (
        <Dialog title="历史绑定与批注" close={() => show(false)}>
          <div className="repository-archive">
            <button onClick={() => refresh((n) => n + 1)}>重新核对授权</button>
            {!all && (binding || comment) && (
              <button onClick={() => showAll(true)}>查看全部历史绑定</button>
            )}
            <Archives
              key={[team.project.membership_id, revision, all].join('/')}
              team={team}
              binding={all ? undefined : binding}
              comment={all ? undefined : comment}
            />
          </div>
        </Dialog>
      )}
    </>
  )
}
