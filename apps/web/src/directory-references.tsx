import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileText, Folder, FolderSymlink, X } from 'lucide-react'
import type { FileIndex, FileRef, Source } from '@linker/contracts'
import { Dialog, ErrorLine, request, sessionSignal, useAction, type Team } from './common'
import { fileLink, fileQuery, sourceKey, sourceNames } from './file-links'
import './directory-references.css'

type Identity = FileRef & { size: number; content_sha256: string; binding_id: string }
type Version = Identity & { label: string }
function referenceLabel(s: Source) {
  return sourceNames[s.source_type] + ' · ' + s.label + ' · ' + s.binding_id?.slice(0, 8)
}
export type ReferenceCard = { id: string; parent_id: string; ordinal: number }
export function byteSize(n: number) {
  if (n < 1024) return n + ' 字节'
  const unit = Math.min(4, Math.floor(Math.log2(n) / 10))
  return (n / 1024 ** unit).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]
}

export function DirectoryPicker({
  team,
  choose,
  close,
  suggested,
  existing = [],
}: {
  team: Team
  choose?: (version: Version) => void
  close: () => void
  suggested?: string
  existing?: Version[]
}) {
  const [options, setOptions] = useState<Source[]>()
  const [source, select] = useState<Source>()
  const [path, enter] = useState('')
  const [query, search] = useState('')
  const [items, list] = useState<FileIndex['entries']>()
  const [version, preview] = useState<Version>()
  const [error, fail] = useState('')
  const [attempt, retry] = useState(0)
  const action = useAction()
  useEffect(() => {
    let active = true
    fail('')
    list(undefined)
    const url = source ? '/files?' + fileQuery({ ...source, file_path: path }) : '/files'
    request<FileIndex>(team.path + url)
      .then((index) => {
        if (!active) return
        if (source) list(index.entries ?? [])
        else {
          const dirs = index.sources.filter(
            (s) => s.binding_id && ['server_dir', 'agent_dir'].includes(s.source_type),
          )
          setOptions(dirs)
          select(dirs.length === 1 && dirs[0].online ? dirs[0] : undefined)
        }
      })
      .catch((e) => {
        if (active) fail(e.message)
      })
    return () => {
      active = false
    }
  }, [team.path, source, path, attempt])
  function navigate(next: string) {
    action.setError('')
    enter(next)
    list(undefined)
    search('')
    preview(undefined)
  }
  const duplicate = version && existing.some((v) => fileQuery(v) === fileQuery(version))
  const matches = items?.filter((e) => e.name.toLowerCase().includes(query.trim().toLowerCase()))
  return createPortal(
    <Dialog title="引用授权目录文件" close={close}>
      <div className="directory-picker">
        <small>
          原件保留在授权目录，不占项目附件空间。打开时会重新核对权限和版本。
          {choose && '引用不会把文件内容发给模型。'}
        </small>
        {suggested && <strong>请先将 {suggested} 放入已授权目录，再选择对应文件。</strong>}
        {!!options?.length && (
          <label>
            项目授权目录
            <select
              value={source ? sourceKey(source) : ''}
              disabled={action.busy}
              onChange={(e) => {
                const next = options.find((s) => sourceKey(s) === e.target.value)
                if (next !== source) {
                  select(next)
                  navigate('')
                }
              }}
            >
              {!source && (
                <option value="">
                  {options.some((s) => s.online) ? '请选择来源与所有者' : '暂无在线目录'}
                </option>
              )}
              {options.map((s) => (
                <option key={sourceKey(s)} value={sourceKey(s)} disabled={!s.online}>
                  {referenceLabel(s)}
                  {!s.online && ' · 离线'}
                </option>
              ))}
            </select>
          </label>
        )}
        {options && !options.some((s) => s.online) && (
          <p>暂无可用目录。可在项目 Agent 的目录设置中授权，或请负责人启用服务器目录。</p>
        )}
        {source && (
          <>
            <div className="row">
              <strong>/{path}</strong>
              {path && (
                <button
                  type="button"
                  disabled={action.busy}
                  onClick={() => navigate(path.split('/').slice(0, -1).join('/'))}
                >
                  上一级
                </button>
              )}
            </div>
            {items && (
              <input
                type="search"
                aria-label="筛选当前目录"
                placeholder="筛选当前目录"
                value={query}
                disabled={action.busy}
                onChange={(e) => search(e.target.value)}
              />
            )}
            {matches && (
              <div className="directory-entries panel">
                {matches.map((entry) => {
                  const file_path = path ? path + '/' + entry.name : entry.name
                  const folder = entry.kind === 'directory'
                  return (
                    <button
                      key={entry.name}
                      type="button"
                      disabled={action.busy}
                      aria-pressed={version?.file_path === file_path}
                      onClick={() => {
                        if (folder) return navigate(file_path)
                        preview(undefined)
                        void action.run(async () => {
                          const ref = await request<Identity>(
                            team.path + '/files/reference?' + fileQuery({ ...source, file_path }),
                          )
                          if (
                            ref.source_type !== source.source_type ||
                            ref.source_ref !== source.source_ref ||
                            ref.binding_id !== source.binding_id ||
                            ref.file_path !== file_path
                          )
                            throw new Error('来源已更换')
                          preview({ ...ref, label: referenceLabel(source) })
                        })
                      }}
                    >
                      {folder ? <Folder /> : <FileText />} {entry.name}
                    </button>
                  )
                })}
                {!matches.length && <small>{items?.length ? '未找到匹配项' : '当前目录为空'}</small>}
              </div>
            )}
          </>
        )}
        {(!options || (source && !items)) && !error && <small role="status">正在读取目录…</small>}
        {action.busy && <small role="status">正在核对文件版本，大文件可能需要一些时间…</small>}
        {version && (
          <>
            <small>{version.label}</small>
            <strong>
              {version.file_path} · {byteSize(version.size)}
            </strong>
            <small>SHA-256 {version.content_sha256}</small>
            <button
              type="button"
              className="primary"
              disabled={duplicate || team.offline || team.project.controls.recovery}
              onClick={() => {
                if (choose) choose(version)
                else location.hash = fileLink(team.project.id, version)
                close()
              }}
            >
              {duplicate ? '已添加这个版本' : choose ? '添加版本引用' : '在文件工作区打开此版本'}
            </button>
          </>
        )}
        <ErrorLine message={error || action.error} />
        <div className="row">
          <a
            className="text-link"
            href={'#/p/' + team.project.id + '/agents/directory/'}
            onClick={close}
          >
            管理授权目录
          </a>
          <button
            type="button"
            disabled={action.busy}
            onClick={() => {
              action.setError('')
              select(undefined)
              setOptions(undefined)
              navigate('')
              retry((n) => n + 1)
            }}
          >
            刷新目录
          </button>
        </div>
      </div>
    </Dialog>,
    document.body,
  )
}

const drafts = new Map<string, Version[]>()
sessionSignal.addEventListener('abort', () => drafts.clear())
export function useDirectoryReferences(team: Team, key: string, used: number, redraw: () => void) {
  const refs = drafts.get(key) ?? []
  const [picker, show] = useState<{ key: string; suggested?: string }>()
  function update(next: Version[]) {
    if (next.length) drafts.set(key, next)
    else drafts.delete(key)
    redraw()
  }
  const full = refs.length + used >= 8
  const open = (suggested?: string) => show({ key, suggested })
  return {
    count: refs.length,
    payload: refs.map(({ size: _, label: __, ...ref }) => ref),
    clear: () => update((drafts.get(key) ?? []).filter((r) => !refs.includes(r))),
    button: (busy: boolean) => (
      <button
        type="button"
        className="icon"
        aria-label="引用授权目录文件"
        disabled={busy || full || team.offline || team.project.controls.recovery}
        onClick={() => open()}
      >
        <FolderSymlink />
      </button>
    ),
    open,
    tray: (busy: boolean, added: () => void) => (
      <>
        {!!refs.length && (
          <div className="df-tray">
            {refs.map((v) => (
              <div className="df-pending" key={fileQuery(v)}>
                <a
                  className="df-primary"
                  data-tip={v.label + ' / ' + v.file_path}
                  href={fileLink(team.project.id, v)}
                >
                  <FolderSymlink />
                  <span>
                    <b>{v.file_path}</b>
                    <small>
                      {v.label} · {byteSize(v.size)} · {v.content_sha256.slice(0, 10)}
                    </small>
                  </span>
                </a>
                <button
                  className="icon"
                  aria-label={'移除引用 ' + v.label + ' / ' + v.file_path}
                  data-tip={'移除引用 ' + v.file_path}
                  type="button"
                  disabled={busy}
                  onClick={() => update(refs.filter((item) => item !== v))}
                >
                  <X />
                </button>
              </div>
            ))}
            <small>仅分享版本引用，不向模型发送原件。</small>
          </div>
        )}
        {picker?.key === key && !busy && !full && (
          <DirectoryPicker
            team={team}
            existing={refs}
            close={() => show(undefined)}
            suggested={picker.suggested}
            choose={(version) => {
              update([...refs, version])
              added()
            }}
          />
        )}
      </>
    ),
  }
}

export function OpenReference({ team, path, number }: { team: Team; path: string; number?: number }) {
  const action = useAction()
  const [details, show] = useState<{ ref: FileRef; label: string }>()
  return (
    <div className="reference-details">
      <button
        className="text-link inline"
        type="button"
        disabled={action.busy || team.offline}
        onClick={() =>
          void action.run(async () => {
            const start = location.hash
            const ref = await request<FileRef>(team.path + path)
            if (start === location.hash) location.hash = fileLink(team.project.id, ref)
          })
        }
      >
        <FolderSymlink />
        {action.busy ? '正在核验版本…' : '核验并打开原文件'}
        {number && ' · ' + number}
      </button>
      <button
        type="button"
        className="text-link inline"
        disabled={action.busy || team.offline}
        onClick={() =>
          void action.run(async () => {
            if (details) return show(undefined)
            // A transcript intentionally carries no path or digest. Reveal these
            // only after checking the exact grant and version on explicit request.
            const [index, ref] = await Promise.all([
              request<FileIndex>(team.path + '/files'),
              request<FileRef>(team.path + path),
            ])
            const source = index.sources.find(
              (s) =>
                s.source_ref === ref.source_ref &&
                s.source_type === ref.source_type &&
                s.binding_id === ref.binding_id,
            )
            if (!source || !source.online) return action.setError('该文件源已撤回或暂不可用。')
            show({ ref, label: referenceLabel(source) })
          })
        }
      >
        {details ? '收起来源' : '核验来源'}
      </button>
      {details && (
        <small>
          {details.label} · {details.ref.file_path} · {details.ref.content_sha256?.slice(0, 10)}
        </small>
      )}
      <ErrorLine message={action.error} />
    </div>
  )
}
