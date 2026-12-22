import { useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import type { Agent, Grant } from '@linker/contracts'
import { Dialog, ErrorLine, RequestError, post, request, useAction, type Team } from './common'
import { agentLabel } from './identity-labels'
import './grant-form.css'

type State = Grant & { enabled: boolean; auth_version: number; grant_revision: string }
type Review = {
  change: 'join' | 'reauthorize' | 'unchanged' | 'downloads' | 'sources' | 'revoke'
  impact_hash: string
  tasks: { id: string; seq_no: number; title: string }[]
  approvals: { id: string }[]
  operations: { id: string }[]
  attempts: { id: string }[]
}
type Fields = Pick<Grant, 'work_dir_alias' | 'shared_dirs_json'>
type Draft = Fields & { base: State; conflict?: State }
type Mount = Grant['shared_dirs_json'][number]
const health = { unverified: '未验证', available: '可用', missing: '缺失', unreadable: '不可读' }
const blank = { work_dir_alias: null, shared_dirs_json: [] }

function summary(fields: Fields) {
  return (
    fields.shared_dirs_json
      .map(
        (d) =>
          (d.alias || '未填别名') +
          '（' +
          (d.key || '未填目录键') +
          '，' +
          (d.allow_download ? '允许下载' : '仅预览') +
          '）',
      )
      .join('、') || '无共享目录'
  )
}

function DirectoryCheck({
  endpoint,
  work,
  mount,
}: {
  endpoint: string
  work?: string | null
  mount: Mount
}) {
  const [status, set] = useState<keyof typeof health>('unverified')
  const { run, busy, error } = useAction()
  const [checked, attempted] = useState(false)
  return (
    <div>
      <div className="row">
        <small role="status">
          {mount.alias || '此目录'} · {busy ? '检测中…' : health[status]}
        </small>
        <button
          type="button"
          disabled={busy || !mount.alias || !mount.key}
          onClick={() =>
            void run(async () => {
              const res = await post<{ status: keyof typeof health }>(endpoint + '/directory-check', {
                mount,
                work_dir_alias: work || null,
              })
              set(res.status)
              attempted(true)
            })
          }
        >
          检测目录
        </button>
      </div>
      {checked && status === 'unverified' && (
        <small>请连接支持目录检测的新版 Connector，再次检测。</small>
      )}
      {(status === 'missing' || status === 'unreadable') && (
        <small>请在本机 Connector 的目录设置中检查「{mount.key}」的映射与读取权限，重连后再检测。</small>
      )}
      <ErrorLine message={error} />
    </div>
  )
}

export function GrantForm({
  team,
  agent,
  preset,
  close,
  saved,
  revoke,
}: {
  team: Team
  agent?: Agent
  preset?: string
  close: () => void
  saved: () => void
  revoke: boolean
}) {
  const [aid, select] = useState(agent?.id || preset || '')
  const [drafts, store] = useState<Record<string, Draft>>({})
  const draft = drafts[aid]
  const [review, show] = useState<Review>()
  const { busy, error, run, setError } = useAction()
  const base = team.path + '/agents'
  const endpoint = base + '/' + aid
  const available = team.agents.filter(
    (a) => a.id === aid || !team.participants.some((b) => b.id === a.id),
  )
  const active = available.find((a) => a.id === aid)
  const dirs = draft?.shared_dirs_json ?? []
  const conflict = draft?.conflict
  function update(next: Partial<Draft>) {
    store((prev) => ({ ...prev, [aid]: { ...prev[aid], ...next } }))
    show(undefined)
  }
  useEffect(() => {
    if (!aid || draft) return
    let cancelled = false
    request<State>(endpoint + '/grant')
      .then((state) => {
        if (cancelled) return
        store((prev) => ({
          ...prev,
          [aid]: {
            base: state,
            ...(agent && state.enabled ? state : blank),
            conflict: state.enabled !== !!agent ? state : undefined,
          },
        }))
      })
      .catch(() => {
        if (!cancelled) setError('无法核对授权，请重新打开目录设置。')
      })
    return () => {
      cancelled = true
    }
  }, [aid, endpoint, !!draft, !!agent, setError])
  const intent = revoke
    ? 'revoke'
    : draft?.base.enabled
      ? 'edit'
      : draft?.base.auth_version
        ? 'reauthorize'
        : 'join'
  const title = revoke ? '撤回授权' : agent ? '目录设置' : '加入我的 Agent'
  const label = revoke
    ? '确认撤回'
    : review
      ? '确认变更'
      : intent === 'edit'
        ? '更新授权'
        : intent === 'reauthorize'
          ? '重新授权'
          : '加入项目'
  const target = active ? agentLabel(active, team.agents) : ''
  async function submit() {
    if (!active || !draft || conflict) return
    const { grant_revision, auth_version } = draft.base
    const body = {
      agent_id: aid,
      intent,
      grant_revision,
      ...(revoke
        ? blank
        : {
            work_dir_alias: draft.work_dir_alias?.trim() || null,
            shared_dirs_json: dirs,
          }),
    }
    try {
      const impact = review ?? (await post<Review>(base + '/preview', body, auth_version))
      if (!review && (revoke || impact.tasks.length > 0)) {
        show(impact)
        return
      }
      await request(
        revoke ? endpoint : base,
        revoke ? 'DELETE' : 'POST',
        { ...body, impact_hash: impact.impact_hash },
        auth_version,
      )
      team.refresh()
      saved()
    } catch (e) {
      if (!(e instanceof RequestError) || e.status !== 412) throw e
      show(undefined)
      update({ conflict: await request<State>(endpoint + '/grant') })
    }
  }
  return (
    <Dialog title={title} close={close}>
      <form
        className="grant-editor"
        onSubmit={(event) => {
          event.preventDefault()
          void run(submit)
        }}
      >
        <fieldset disabled={busy}>
          <label>
            个人 Agent
            <select
              required
              value={aid}
              disabled={!!agent}
              onChange={(e) => {
                select(e.target.value)
                show(undefined)
                setError('')
              }}
            >
              <option value="">请选择</option>
              {available.map((a) => (
                <option key={a.id} value={a.id}>
                  {agentLabel(a, team.agents)}
                </option>
              ))}
            </select>
          </label>
          {!available.length && <a href="#/agents">前往登记新的 Agent</a>}
          {active && !draft && !error && <small>正在核对当前授权…</small>}
          {draft && active && (
            <>
              {!revoke && active.mode === 'connector' && (
                <>
                  <label>
                    工作目录别名（私有）
                    <input
                      name="work"
                      value={draft.work_dir_alias || ''}
                      placeholder="本机目录配置中的键，可留空"
                      onChange={(e) => update({ work_dir_alias: e.target.value })}
                    />
                  </label>
                  <details>
                    <summary>工作目录默认私有 · 如何映射</summary>
                    <small>在本机 Connector 选择目录或通过 --dirs 配置目录键，再填写对应别名。工作目录仅用来定位相对路径。</small>
                  </details>
                  <div className="row">
                    <strong>共享目录</strong>
                    <button
                      type="button"
                      disabled={dirs.length >= 16}
                      onClick={() =>
                        update({
                          shared_dirs_json: [...dirs, { key: '', alias: '', allow_download: false }],
                        })
                      }
                    >
                      <Plus />
                      添加目录
                    </button>
                  </div>
                  {dirs.map((d, i) => {
                    const change = (patch: Partial<Mount>) =>
                      update({
                        shared_dirs_json: dirs.map((entry, n) =>
                          n === i ? { ...entry, ...patch } : entry,
                        ),
                      })
                    return (
                      <div className="grant-mount" key={i}>
                        <div className="inline">
                          <input
                            required
                            aria-label="本机目录键"
                            placeholder="本机目录键"
                            value={d.key}
                            onChange={(e) => change({ key: e.target.value })}
                          />
                          <input
                            required
                            aria-label="共享别名"
                            placeholder="项目共享别名"
                            value={d.alias}
                            onChange={(e) => change({ alias: e.target.value })}
                          />
                          <button
                            type="button"
                            className="icon"
                            aria-label="移除目录"
                            onClick={() => update({ shared_dirs_json: dirs.filter((_, n) => n !== i) })}
                          >
                            <Trash2 />
                          </button>
                        </div>
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={d.allow_download}
                            onChange={(e) => change({ allow_download: e.target.checked })}
                          />
                          允许下载
                        </label>
                        <DirectoryCheck
                          key={JSON.stringify([aid, draft.work_dir_alias, d.key, d.alias])}
                          endpoint={endpoint}
                          work={draft.work_dir_alias}
                          mount={d}
                        />
                      </div>
                    )
                  })}
                  <small>
                    共享目录及子目录可被项目成员、自动任务和 MCP 读取。排除隐藏文件、符号链接、SSH
                    私钥名及 .key、.pem、.pfx、.p12 文件。下载还需项目允许。
                  </small>
                </>
              )}
              <div className="grant-summary">
                <strong>
                  {target} → {team.project.name}
                </strong>
                <p>
                  {revoke ? '将撤回' : '本次共享'} · {summary(draft)}
                </p>
                {intent === 'reauthorize' && (
                  <small>此前授权已撤回。请确认是否按以上清单重新授权。</small>
                )}
              </div>
              {conflict && (
                <div className="warning" role="alert">
                  <strong>授权或任务已变化，草稿已保留</strong>
                  <p>
                    当前设置 ·{' '}
                    {conflict.enabled
                      ? '工作目录 ' + (conflict.work_dir_alias || '未设置') + '，' + summary(conflict)
                      : '未授权，目录未共享'}
                  </p>
                  {(!revoke || conflict.enabled) && (
                    <button
                      type="button"
                      onClick={() => update({ base: conflict, conflict: undefined })}
                    >
                      核对后保留草稿
                    </button>
                  )}
                  {conflict.enabled && !revoke && (
                    <button
                      type="button"
                      onClick={() => update({ ...conflict, base: conflict, conflict: undefined })}
                    >
                      改用当前设置
                    </button>
                  )}
                </div>
              )}
              {review && (
                <div className="warning" role="status">
                  <strong>将影响 {review.tasks.length} 个任务</strong>
                  <p>
                    请求停止 {review.attempts.length} 次执行和 {review.operations.length}{' '}
                    项在途操作，撤销 {review.approvals.length} 项审批。
                  </p>
                  {review.tasks.map((t) => (
                    <div key={t.id}>
                      {team.project.prefix}-{t.seq_no} · {t.title}
                    </div>
                  ))}
                  {!!review.operations.length && (
                    <small>在途操作关联的任务将进入取消流程，等待停工回执。</small>
                  )}
                </div>
              )}
            </>
          )}
          <ErrorLine message={error} />
          <button
            type="submit"
            disabled={!active || !draft || !!conflict}
            className={revoke ? 'danger' : 'primary'}
          >
            {busy ? '核对中…' : revoke && !review ? '查看撤回影响' : label}
          </button>
        </fieldset>
      </form>
    </Dialog>
  )
}
