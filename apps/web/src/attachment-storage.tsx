import { useEffect, useState } from 'react'
import { Database, Paperclip } from 'lucide-react'
import type { FileRef, FilePreview } from '@linker/contracts'
import { Dialog, ErrorLine, request, post, useAction, type Team } from './common'
import { fileLink } from './file-links'
import { byteSize as size } from './directory-references'

const categories = {
  space: '项目文件与个人空间（含私聊）',
  chat: '群聊附件',
  comment: '批注附件',
  task: '任务留言附件',
  draft: '未发送暂存',
}
type Amount = { bytes: number; items: number }
type Usage = {
  used: number
  items: number
  quota: number
  per_file: number
  reserve: number
  deliveries: number
  max_items: number
  categories?: Partial<Record<keyof typeof categories, Amount>>
  measured_at: string
  expired?: Amount & { prepared: number }
  evidence_bytes?: number
  base_quota?: number
  prepared?: number
  preparation_limit?: number
}
type Stored = FileRef & { id: string; label: string; scope: string; size: number; removable: boolean }
type List = { cache: number | null; items: Stored[]; usage: Usage }

export function Storage({ team, label }: { team: Team; label?: string }) {
  const [open, toggle] = useState(false)
  return (
    <>
      <button
        className={label ? 'text-link' : 'icon'}
        data-tip="附件与容量"
        aria-label={label ?? '附件与容量'}
        type="button"
        onClick={() => toggle(true)}
      >
        <Database />
        {label}
      </button>
      {open && <StorageDialog team={team} close={() => toggle(false)} />}
    </>
  )
}
function StorageDialog({ team, close }: { team: Team; close: () => void }) {
  const [list, update] = useState<List>()
  const usage = list?.usage
  const [cleaning, showCleanup] = useState(false)
  const [receipt, report] = useState<Amount>()
  const [confirm, select] = useState<Stored>()
  const [q, search] = useState('')
  const [error, fail] = useState('')
  const [revision, refresh] = useState(0)
  const action = useAction()
  useEffect(() => {
    let active = true
    request<List>(team.path + '/space-files')
      .then((files) => {
        if (active) {
          update(files)
          fail('')
        }
      })
      .catch((e) => {
        if (active) fail(e.message)
      })
    return () => {
      active = false
    }
  }, [team.path, revision])
  return (
    <Dialog title="附件与容量" close={close}>
      {usage && list && (
        <>
          <section className="storage-usage">
            <div className="row wrap">
              <strong>项目附件 · {usage.items} 个</strong>
              <span>
                {size(usage.used)} / {size(usage.quota)}
              </span>
            </div>
            <progress
              aria-label="已用附件空间"
              value={Math.min(usage.used, usage.quota)}
              max={usage.quota || 1}
            />
            <small>
              还可用 {size(Math.max(0, usage.quota - usage.used))} · 最多 {usage.max_items} 件 · 每件{' '}
              {size(usage.per_file)}
            </small>
            {usage.categories && (
              <div className="panel">
                {(Object.keys(categories) as (keyof typeof categories)[]).map((kind) => {
                  const group = usage.categories?.[kind]
                  return (
                    <div className="line" key={kind}>
                      <span>{categories[kind]}</span>
                      <span>
                        {group?.items ?? 0} 件 · {size(group?.bytes ?? 0)}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
            <small>大文件可从授权目录引用。原件由来源方保管，重复引用不增加附件用量。</small>
            <div className="panel">
              <div className="line">
                <strong>历轮交付</strong>
                <span>{size(usage.deliveries)}</span>
                {usage.evidence_bytes !== undefined && (
                  <small>按摘要去重后占 {size(usage.evidence_bytes)}</small>
                )}
              </div>
              {usage.prepared !== undefined && usage.preparation_limit && (
                <div className="line">
                  <strong>选区和材料缓存</strong>
                  <span>
                    {size(usage.prepared)} / {size(usage.preparation_limit)}
                  </span>
                </div>
              )}
              <div className="line">
                <strong>仓库镜像缓存</strong>
                <span>{list.cache === null ? '暂时无法统计' : size(list.cache)}</span>
              </div>
            </div>
            <small>
              {usage.base_quota && '附件基础额度 ' + size(usage.base_quota) + '。'}
              交付预留 {size(usage.reserve)}
              ，历轮清单合计超过预留后，超出部分会扣减附件额度。缓存单独计量。
            </small>
            {usage.expired && (
              <>
                <div className="row wrap">
                  <strong>已过期暂存 · {usage.expired.items} 件</strong>
                  <span>{size(usage.expired.bytes + usage.expired.prepared)}</span>
                </div>
                <small>
                  未发送的暂存 24 小时后过期，不再占用附件额度。系统每 10
                  分钟清理一次，含对应的材料缓存。
                </small>
                {!team.project.controls.recovery && usage.expired.items > 0 && (
                  <button
                    type="button"
                    disabled={team.offline || action.busy}
                    onClick={() => {
                      action.setError('')
                      showCleanup(true)
                    }}
                  >
                    清理过期暂存
                  </button>
                )}
                {receipt && (
                  <small role="status">
                    已清理 {receipt.items} 件过期暂存，共 {size(receipt.bytes)}（含缓存）。
                  </small>
                )}
              </>
            )}
          </section>
          <strong>我可见的空间文件</strong>
          <input
            aria-label="搜索项目附件"
            value={q}
            onChange={(e) => search(e.target.value)}
            placeholder="按文件名或成员搜索"
          />
          <div className="panel">
            {list.items
              .filter((f) =>
                (f.file_path + ' ' + f.label).toLowerCase().includes(q.trim().toLowerCase()),
              )
              .map((f) => (
                <div key={f.id} className="line wrap">
                  <a href={fileLink(team.project.id, f)} onClick={close}>
                    <strong>{f.file_path}</strong>
                    <small>
                      {f.label} · {size(f.size)} · {f.content_sha256?.slice(0, 8)}
                    </small>
                  </a>
                  {f.removable && !team.project.controls.recovery && (
                    <button onClick={() => select(f)}>撤回附件</button>
                  )}
                </div>
              ))}
          </div>
        </>
      )}
      <ErrorLine message={error} />
      {cleaning && usage?.expired && (
        <Dialog
          title="清理过期暂存"
          close={() => {
            if (!action.busy) showCleanup(false)
          }}
        >
          <strong>
            {usage.expired.items} 件 · 含缓存 {size(usage.expired.bytes + usage.expired.prepared)}
          </strong>
          <p>仅清理本项目统计时已过期且未发送的暂存。保留有效草稿、已发送附件、正式交付和目录原件。</p>
          <ErrorLine message={action.error} />
          <button
            type="button"
            className="danger"
            disabled={action.busy || team.offline}
            onClick={() =>
              void action.run(async () => {
                const result = await post<Amount>(team.path + '/space-files/cleanup', {
                  membership_id: team.project.membership_id,
                  until: usage.measured_at,
                })
                report(result)
                showCleanup(false)
                refresh((n) => n + 1)
              })
            }
          >
            确认清理过期暂存
          </button>
        </Dialog>
      )}
      {confirm && (
        <Dialog title="撤回附件" close={() => select(undefined)}>
          <strong>
            {confirm.file_path} · {confirm.content_sha256?.slice(0, 8)}
          </strong>
          <p>
            撤回后不能恢复，文件内容与批注不再可见，原消息引用失效，相关回答将停止。已分享、交付、下载或发往模型的副本仍会保留。
          </p>
          <ErrorLine message={action.error} />
          <button
            className="danger"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await request(team.path + '/space-files/' + confirm.id, 'DELETE', {
                  membership_id: team.project.membership_id,
                  content_sha256: confirm.content_sha256,
                })
                select(undefined)
                refresh((n) => n + 1)
                team.refresh()
              })
            }
          >
            确认撤回附件
          </button>
        </Dialog>
      )}
    </Dialog>
  )
}

export function ReferenceOriginal({
  team,
  file,
  source,
  menu,
}: {
  team: Team
  file: FilePreview
  source?: string
  menu?: boolean
}) {
  const [open, toggle] = useState(false)
  const [body, write] = useState('')
  const action = useAction()
  if (team.project.project_type === 'personal' || !file.binding_id) return null
  return (
    <>
      <button
        type="button"
        className={menu ? 'text-button' : 'icon'}
        aria-label="引用原文件到群聊"
        disabled={team.offline || team.project.controls.recovery}
        onClick={() => toggle(true)}
      >
        <Paperclip />
        {menu && '引用原文件到群聊'}
      </button>
      {open && (
        <Dialog title="引用原文件" close={() => toggle(false)}>
          <p>
            {source && source + ' · '}
            {file.file_path} · {size(file.size)} · {file.content_sha256.slice(0, 12)}
          </p>
          <small>
            {team.project.name} · Agent
            群聊全体成员可见。原件留在当前来源，打开时核对本人权限和版本。来源变更、离线或撤回后可能无法打开。无法核实全体成员访问权限时，请留在原讨论。
          </small>
          <label>
            群消息
            <textarea
              value={body}
              onChange={(e) => write(e.target.value)}
              maxLength={16000}
              placeholder="说明引用目的，不要填写私密信息"
            />
          </label>
          <ErrorLine message={action.error} />
          <button
            className="primary"
            disabled={action.busy || !body.trim()}
            onClick={() =>
              void action.run(async () => {
                const { source_type, source_ref, binding_id, file_path, commit_sha, content_sha256 } =
                  file
                const result = await post<{ seq: number }>(
                  team.path + '/room/messages',
                  {
                    membership_id: team.project.membership_id,
                    body,
                    attachments: [
                      { source_type, source_ref, binding_id, file_path, commit_sha, content_sha256 },
                    ],
                  },
                  undefined,
                  'send-file-reference',
                )
                team.refresh()
                location.hash = '#/p/' + team.project.id + '/sessions/room/' + result.seq
              })
            }
          >
            确认发送引用
          </button>
        </Dialog>
      )}
    </>
  )
}
