import { useEffect, useState } from 'react'
import { CopyPlus, Upload } from 'lucide-react'
import type { FileIndex, FileRef, FilePreview, FileComment } from '@linker/contracts'
import { mediaLimit } from '@linker/contracts/file-limits'
import { Dialog, ErrorLine, post, request, type Team, useAction } from './common'
import { DirectoryPicker } from './directory-references'
import { excerpt, fileLink } from './file-links'

type Props = {
  team: Team
  local?: File
  original?: FilePreview
  comments?: FileComment[]
  onSaved?: (result: FileRef) => void
  stay?: boolean
}
type Capacity = { used: number; quota: number; items: number; max_items: number; per_file: number }
function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}
export function SaveFile(props: Props) {
  const [open, toggle] = useState(false)
  const name = props.local ? '保存到项目' : props.original ? '另存副本' : '上传文件'
  return (
    <>
      <button
        type="button"
        className={props.local || props.original ? 'text-button' : 'icon'}
        aria-label={name}
        disabled={props.team.offline}
        onClick={() => toggle(true)}
      >
        {props.original ? <CopyPlus /> : <Upload />}
        {(props.local || props.original) && name}
      </button>
      {open && <SaveDialog {...props} title={name} close={() => toggle(false)} />}
    </>
  )
}
function SaveDialog({
  team,
  local,
  original,
  comments = [],
  onSaved,
  stay,
  close,
  title,
}: Props & { title: string; close: () => void }) {
  const [file, choose] = useState(local)
  const [picker, browse] = useState(false)
  const [selected, include] = useState<string[]>([])
  const candidates = comments.filter(
    (n) =>
      n.author_membership_id === team.project.membership_id &&
      !n.author_agent_id &&
      !n.deleted_at &&
      n.content_sha256 === original?.content_sha256,
  )
  const notes = candidates.filter((n) => selected.includes(n.id))
  const [path, rename] = useState(local?.name || original?.file_path.split('/').at(-1) || '')
  const [places, set] = useState<FileIndex['sources']>([])
  const [id, select] = useState('')
  const [capacity, usage] = useState<Capacity>()
  const [message, tell] = useState('')
  const action = useAction()
  useEffect(() => {
    let active = true
    Promise.all([
      request<FileIndex>(team.path + '/files'),
      request<{ capacity: Capacity }>(team.path + '/my-workspace'),
    ])
      .then(([index, workspace]) => {
        if (!active) return
        const options = index.sources.filter((s) => s.writable)
        set(options)
        select(options.find((s) => s.scope === 'private')?.source_ref || '')
        usage(workspace.capacity)
      })
      .catch((e) => {
        if (active) tell(e.message)
      })
    return () => {
      active = false
    }
  }, [team.path])
  const place = places.find((s) => s.source_ref === id)
  const personal = place?.scope === 'private'
  const size = file?.size ?? original?.size ?? 0
  const problem =
    size > mediaLimit
      ? '单个附件上限 4 MiB。大文件请保留在项目已授权的目录中。'
      : capacity && (capacity.used + size > capacity.quota || capacity.items >= capacity.max_items)
        ? '附件空间已满。'
        : ''
  async function save() {
    if (!place || !path || problem || (!file && !original)) return
    const payload = original
      ? {
          mode: 'copy',
          comments: notes.map((n) => ({ id: n.id, version: n.version })),
          source: {
            source_type: original.source_type,
            source_ref: original.source_ref,
            binding_id: original.binding_id,
            file_path: original.file_path,
            commit_sha: original.commit_sha,
          },
          content_sha256: original.content_sha256,
        }
      : { mode: 'upload', content_base64: await encode(file!) }
    const result = await post<FileRef | { conflict: true; suggestion: string | null }>(
      team.path + '/space-files',
      {
        ...payload,
        file_path: path,
        space_id: id,
        audience: personal ? 'me' : 'project',
      },
    )
    if ('conflict' in result) {
      if (result.suggestion) rename(result.suggestion)
      tell(
        result.suggestion
          ? '已有同名文件或目录。已填入建议名称，确认后再保存。'
          : '已有同名文件或目录，请换一个名称。',
      )
      return
    }
    close()
    onSaved?.(result)
    team.refresh()
    if (!stay) location.hash = fileLink(team.project.id, result)
  }
  return (
    <Dialog
      title={title}
      close={() => {
        if (!action.busy) close()
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void action.run(save)
        }}
      >
        <fieldset disabled={action.busy}>
          <strong>{team.project.name}</strong>
          {!original && !local ? (
            <label>
              选择文件
              <input
                type="file"
                required
                onChange={(e) => {
                  const next = e.target.files?.[0]
                  choose(next)
                  rename(next?.name || '')
                  tell('')
                }}
              />
            </label>
          ) : (
            <small>
              {original?.file_path || local?.name} · {size.toLocaleString()} 字节
            </small>
          )}
          <label>
            保存位置
            <select
              required
              value={id}
              onChange={(e) => {
                select(e.target.value)
                tell('')
              }}
            >
              {places.map((s) => (
                <option key={s.source_ref} value={s.source_ref}>
                  {s.scope === 'member' ? '成员共享 / ' : ''}
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            文件名或相对路径
            <input
              required
              maxLength={512}
              placeholder="例如 评测/结果.csv"
              value={path}
              onChange={(e) => {
                rename(e.target.value)
                tell('')
              }}
            />
          </label>
          {!!candidates.length && (
            <details>
              <summary>选择要复制的本人批注 · 已选 {notes.length} 条</summary>
              {candidates.map((n) => (
                <label key={n.id} className="inline">
                  <input
                    type="checkbox"
                    checked={selected.includes(n.id)}
                    onChange={(e) =>
                      include(
                        e.target.checked ? [...selected, n.id] : selected.filter((x) => x !== n.id),
                      )
                    }
                  />
                  {n.body || (n.anchor_json ? excerpt(n.anchor_json) : '原文标记')}
                  {n.mark_hidden && ' · 高亮已移除'}
                </label>
              ))}
              <small>保存为独立批注，不转发提醒、任务和回复关系。</small>
            </details>
          )}
          {place && (
            <span>
              {personal ? '仅本人可见' : '全体项目成员可见 · 撤回原共享后副本仍保留'}
              {notes.length
                ? '，含所选 ' + notes.length + ' 条本人批注'
                : original || local
                  ? '，不含批注'
                  : ''}
            </span>
          )}
          {capacity && (
            <small>
              项目附件 {(capacity.used / 1048576).toFixed(1)} / {capacity.quota / 1048576} MiB ·
              单个文件最高 4 MiB
            </small>
          )}
          <ErrorLine message={problem || message || action.error} />
          {problem && (
            <button
              type="button"
              disabled={team.offline || team.project.controls.recovery}
              onClick={() => browse(true)}
            >
              从授权目录打开原件
            </button>
          )}
          <button
            disabled={!place || !!problem || (!file && !original) || !path || team.offline}
            type="submit"
            className="primary"
          >
            {action.busy ? '保存中…' : personal ? '保存到我的文件' : '确认共享副本'}
          </button>
        </fieldset>
      </form>
      {picker && <DirectoryPicker team={team} suggested={file?.name} close={() => browse(false)} />}
    </Dialog>
  )
}
