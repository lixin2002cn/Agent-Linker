import { confirmAction } from './confirm'
import { useEffect, useRef, useState } from 'react'
import { GitBranch } from 'lucide-react'
import { RepositoryHistory } from './repository-history'
import type { GitHubChange, GitHubPlan, GitHubStatus, GitHubCollaborator } from '@linker/contracts'
import { Dialog, ErrorLine, localTime, post, request, useAction, type Team } from './common'
import './repository-settings.css'

export const collaboratorLabels = {
  pending: '等待 GitHub 接受',
  granted: '已授予写权限',
  external: '已有独立权限或邀请',
  revoked: '已撤回',
  failed: '同步失败',
  review: '待核对',
  none: '未同步',
}
const sites = { member: '已加入', invited: '站内待接受', removed: '已离开或站内邀请已结束' }
type Sync = { member: GitHubCollaborator; action: 'grant' | 'revoke' | 'refresh' | 'retain' }
export function RepositorySettings({ team }: { team: Team }) {
  const p = team.project,
    base = team.path + '/github'
  // ProjectSettings remounts on role, recovery or membership changes. A changed
  // settings version must also retire the previous binding before the next GET.
  const [snapshot, set] = useState<GitHubStatus>()
  const data = snapshot?.settings_version === p.settings_version ? snapshot : undefined
  const [refresh, reload] = useState(0)
  const [message, report] = useState('')
  const [failed, fail] = useState('')
  const [sync, select] = useState<Sync>()
  const [visibility, show] = useState(false)
  const [name, typeName] = useState('')
  const action = useAction()
  const section = useRef<HTMLElement>(null)
  const focused = location.hash.includes('/settings/github')
  const create = location.hash.includes('/settings/github-create')
  const [edit, open] = useState(focused)
  useEffect(() => {
    let live = true
    request<GitHubStatus>(base)
      .then((result) => {
        if (live) {
          select(undefined)
          show(false)
          typeName('')
          set(result)
          fail(
            result.settings_version === p.settings_version ? '' : '仓库设置已变化，请重新刷新授权状态。',
          )
        }
      })
      .catch((e) => {
        if (live) {
          set(undefined)
          fail(e.message)
        }
      })
    return () => {
      live = false
    }
  }, [base, p.settings_version, refresh])
  useEffect(() => {
    if (focused && data) section.current?.scrollIntoView({ block: 'start' })
  }, [focused, !!data])
  const current = data?.current
  const manager = p.role !== 'member' && !p.controls.recovery
  function done(text: string) {
    report(text)
    reload((n) => n + 1)
    team.refresh()
    select(undefined)
    show(false)
    typeName('')
    open(false)
  }
  function run(route: string, body: object, text: string) {
    if (!data) return
    void action.run(async () => {
      try {
        const result = await post<{ last_error?: string }>(
          base + '/' + route,
          body,
          data.settings_version,
        )
        done(result.last_error || text)
      } finally {
        reload((n) => n + 1)
      }
    })
  }
  const syncLabel = (s: Sync) =>
    s.action === 'grant'
      ? '邀请为写入协作者'
      : s.action === 'revoke'
        ? '撤回项目授予的访问'
        : s.action === 'retain'
          ? '保留独立权限'
          : '核对 GitHub 权限'
  return (
    <section className="repository-settings" ref={section}>
      <div className="row wrap">
        <h2>GitHub 仓库</h2>
        <div className="inline wrap">
          <RepositoryHistory team={team} />
          <button disabled={action.busy} onClick={() => reload((n) => n + 1)}>
            刷新授权状态
          </button>
          {manager && data && (
            <button onClick={() => open(!edit)}>
              {edit ? '收起配置' : current ? '管理绑定' : '连接 GitHub'}
            </button>
          )}
        </div>
      </div>
      <ErrorLine message={failed || action.error} />
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {data && (
        <div className="panel">
          <div className="line">
            <div>
              <strong>
                {current
                  ? current.full_name
                  : p.repo_full_name
                    ? '仅展示链接或由服务端登记'
                    : '尚未单独授权'}
              </strong>
              {current && (
                <p>
                  <a
                    href={
                      'https://github.com/' +
                      current.full_name +
                      (manager && data.can_manage ? '/settings/access' : '')
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-link"
                  >
                    在 GitHub 核对 ↗
                  </a>{' '}
                  {current.private ? '私有' : '公开'} · 仓库 ID {current.repo_id} · 第{' '}
                  {current.generation} 次绑定
                </p>
              )}
              <small>
                {current
                  ? (data.readable ? '已授权读取' : '本账号不可读') +
                    ' · 默认阅读分支 ' +
                    (p.default_branch || current.default_branch) +
                    ' · 上次同步 ' +
                    localTime(current.checked_at)
                  : '登录 GitHub 不会自动授予本项目读取私有仓库的权限。'}
              </small>
              {data.last_error && <p>{data.last_error}</p>}
            </div>
            {manager && current && (
              <div className="inline wrap">
                <button onClick={() => open(true)}>修复授权或换仓</button>
                {p.role === 'owner' && data.can_manage && (
                  <button onClick={() => show(true)}>更改可见性</button>
                )}
              </div>
            )}
          </div>
          {manager && edit && (
            <BindingEditor
              key={String(data.settings_version) + create}
              team={team}
              data={data}
              create={create}
              done={done}
              refresh={() => reload((n) => n + 1)}
            />
          )}
          {manager &&
            data.operations.map((op) => (
              <div className="line" key={op.id}>
                <span>
                  请在 GitHub 核对未决操作 · {op.operation} · {op.target} · {localTime(op.created_at)}
                  {op.account_id && ' · 账号 ID ' + op.account_id}
                  {op.invitation_id && ' · 邀请 ID ' + op.invitation_id}
                </span>
                <button
                  onClick={async () => {
                    if (
                      await confirmAction(
                        '将重新读取 GitHub 上的仓库、账号和邀请状态。此操作不会重发请求。',
                      )
                    )
                      run('review', { id: op.id, checked: true }, '已记录核对结果。')
                  }}
                >
                  读取并核对结果
                </button>
              </div>
            ))}
          {current && manager && (
            <>
              <div className="line">
                <div>
                  <strong>站内与 GitHub 协作者</strong>
                  <p>
                    在团队页邀请或移除成员时，可同时同步个人私库的写入协作者。独立权限保持原样，来源不明时需人工复核。
                  </p>
                </div>
              </div>
              {data.members.map((m) => (
                <div className="line" key={m.account_id}>
                  <div>
                    <strong>@{m.login}</strong> · {sites[m.site]}
                    <p>
                      GitHub ID {m.account_id} · {collaboratorLabels[m.status]}{' '}
                      {m.checked_at && localTime(m.checked_at)}
                    </p>
                    {m.last_error && <small>{m.last_error}</small>}
                  </div>
                  {data.can_manage &&
                    current.personal &&
                    m.account_id !== current.principal &&
                    !data.operations.length && (
                      <div className="inline wrap">
                        <button onClick={() => select({ member: m, action: 'refresh' })}>
                          核对权限
                        </button>
                        {m.status === 'review' ? (
                          m.review_hash && (
                            <button onClick={() => select({ member: m, action: 'retain' })}>
                              保留独立权限
                            </button>
                          )
                        ) : m.owned ? (
                          <button onClick={() => select({ member: m, action: 'revoke' })}>
                            撤回 GitHub 访问
                          </button>
                        ) : (
                          m.site !== 'removed' &&
                          m.status !== 'external' && (
                            <button onClick={() => select({ member: m, action: 'grant' })}>
                              {m.status === 'failed' ? '重试同步' : '邀请协作者'}
                            </button>
                          )
                        )}
                      </div>
                    )}
                </div>
              ))}
            </>
          )}
        </div>
      )}
      {manager && p.role === 'owner' && data?.can_manage && current && visibility && (
        <Dialog
          title="更改仓库可见性"
          close={() => {
            show(false)
            typeName('')
          }}
        >
          <p>
            {current.private
              ? '改为公开后，任何人都能访问仓库内容和历史提交。请先核对历史中的私密信息。'
              : '设为私有后，未授权的读者将失去访问。'}
            此操作会直接修改 GitHub 仓库。
          </p>
          <label>
            输入完整仓库名 {current.full_name}
            <input value={name} onChange={(e) => typeName(e.target.value)} />
          </label>
          <ErrorLine message={action.error} />
          <button
            className="danger"
            disabled={name !== current.full_name || action.busy}
            onClick={() =>
              run(
                'visibility',
                { binding_id: current.id, private: !current.private, confirm_name: name },
                '已更新仓库可见性。',
              )
            }
          >
            确认改为{current.private ? '公开' : '私有'}
          </button>
        </Dialog>
      )}
      {manager && data?.can_manage && current?.personal && sync && (
        <Dialog title={syncLabel(sync)} close={() => select(undefined)}>
          <p>
            {current.full_name} · @{sync.member.login} · GitHub ID {sync.member.account_id}
          </p>
          <p>
            {sync.action === 'grant'
              ? '对方接受后可直接向 GitHub 仓库写入。此操作不授权 Agent 代写。'
              : sync.action === 'revoke'
                ? '仅撤回本项目发出的邀请或授予的写权限。站内成员身份不受影响。'
                : sync.action === 'retain'
                  ? '请在 GitHub 确认这是独立授予的权限。确认后保留现有权限，并停止由本项目管理该授权。'
                  : '核对当前 GitHub 邀请和协作者权限。'}
          </p>
          {sync.action === 'retain' && (
            <p>
              原邀请 ID {sync.member.invitation_id || '无回执'} · 当前邀请 ID{' '}
              {sync.member.observed_invitation_id || '无'} · 当前权限 {sync.member.observed_access}
            </p>
          )}
          <ErrorLine message={action.error} />
          <button
            disabled={action.busy}
            onClick={() =>
              run(
                'collaborators',
                {
                  action: sync.action,
                  binding_id: current.id,
                  account_id: sync.member.account_id,
                  review_hash: sync.action === 'retain' ? sync.member.review_hash : undefined,
                },
                '已核对协作者状态。',
              )
            }
          >
            确认{syncLabel(sync)}
          </button>
        </Dialog>
      )}
    </section>
  )
}

function BindingEditor({
  team,
  data,
  create,
  done,
  refresh,
}: {
  team: Team
  data: GitHubStatus
  create: boolean
  done: (text: string) => void
  refresh: () => void
}) {
  const p = team.project,
    base = team.path + '/github'
  const [draft, set] = useState<GitHubChange>({
    action: create ? 'create' : 'connect',
    repository: create ? p.prefix.toLowerCase() : p.repo_full_name || '',
    branch: create ? undefined : p.default_branch || undefined,
  })
  const [plan, review] = useState<GitHubPlan>()
  const { run, error, busy } = useAction()
  const [confirmed, tick] = useState(false)
  const same = !!data.current && plan?.after.repo_id === data.current.repo_id
  const blocked =
    plan &&
    (!!plan.review ||
      plan.approvals.some((a) => a.status === 'used') ||
      (!same && plan.grants.some((a) => a.owned || a.status === 'review')))
  const change = (value: Partial<GitHubChange>) => {
    set({ ...draft, ...value })
    review(undefined)
    tick(false)
  }
  return (
    <fieldset className="repository-editor" disabled={busy}>
      <label>
        仓库操作
        <select
          value={draft.action}
          onChange={(e) => {
            const action = e.target.value as GitHubChange['action']
            set({
              action,
              repository:
                action === 'disconnect'
                  ? undefined
                  : action === 'create'
                    ? p.prefix.toLowerCase()
                    : p.repo_full_name || '',
            })
            review(undefined)
            tick(false)
          }}
        >
          <option value="connect">连接已有仓库或修复授权</option>
          <option value="create">新建私有仓库</option>
          {(data.current || p.git_source || p.repo_full_name) && (
            <option value="disconnect">解除绑定</option>
          )}
        </select>
      </label>
      {draft.action !== 'disconnect' ? (
        <>
          {draft.action === 'connect' ? (
            <>
              <label>
                仓库名或 GitHub 地址
                <input
                  list="github-allowed"
                  placeholder="owner/repository"
                  value={draft.repository}
                  onChange={(e) => change({ repository: e.target.value, branch: undefined })}
                />
              </label>
              <datalist id="github-allowed">
                {data.allowed.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <label>
                阅读分支
                <input
                  placeholder="使用仓库默认分支"
                  value={draft.branch || ''}
                  onChange={(e) => change({ branch: e.target.value || undefined })}
                />
              </label>
            </>
          ) : (
            <label>
              私有仓库名称
              <input value={draft.repository} onChange={(e) => change({ repository: e.target.value })} />
            </label>
          )}
          <small>
            访问需要部署端单独授权账号 @{team.me.github_login} 和项目 {p.id}。
            {draft.action === 'create' && !data.can_create ? '当前未授权新建仓库。' : ''}{' '}
            请勿在此填写令牌。
          </small>
          {!!p.controls.repositories.length && (
            <label>
              Agent 写入目标
              <select
                value={draft.write_repository || ''}
                onChange={(e) => change({ write_repository: e.target.value || undefined })}
              >
                <option value="">暂停写入</option>
                {p.controls.repositories.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
          )}
        </>
      ) : (
        <p>解除绑定会停用项目读取和 Agent 写入，保留 GitHub 仓库与历史记录。</p>
      )}
      {plan && (
        <div className="notice">
          <strong>
            读取 · {plan.before.read || '未绑定'} → {plan.after.read || '未绑定'}
          </strong>
          {plan.after.read && (
            <p>
              {plan.after.private ? '私有' : '公开'} · {plan.after.branch || '默认分支'}{' '}
              {plan.after.repo_id && ' · ID ' + plan.after.repo_id}
            </p>
          )}
          <p>
            写入 · {plan.before.write || '暂停'} → {plan.after.write || '暂停'}
          </p>
          <p>
            涉及 {plan.tasks.length} 个写入任务、{plan.approvals.length} 项审批与操作、
            {plan.invites.length} 份站内邀请，以及 {plan.grants.length} 项外部授权。
          </p>
          {plan.tasks.map((t) => (
            <p key={t.seq_no}>
              {p.prefix}-{t.seq_no} · {t.title} · {t.stage}
            </p>
          ))}
          {plan.approvals.map((a) => (
            <p key={a.id}>
              {a.repo} · {a.status} · {a.op_state}
            </p>
          ))}
          {plan.invites.map((i) => (
            <p key={i.id}>站内邀请 · @{i.login}</p>
          ))}
          {plan.grants.map((g) => (
            <p key={g.account_id}>
              GitHub · @{g.login} · {collaboratorLabels[g.status]}
            </p>
          ))}
          <p>未执行的写入审批将撤销。站内邀请不变，新仓库协作者需要另行确认。</p>
          {blocked && <p>先核对未决操作、等待执行结束，或撤回旧仓库中本项目授予的权限，再重新核对。</p>}
          {draft.write_repository && (
            <label className="check">
              <input type="checkbox" checked={confirmed} onChange={(e) => tick(e.target.checked)} />
              重新授权指定的写入目标，每次操作由项目管理者审批
            </label>
          )}
        </div>
      )}
      <ErrorLine message={error} />
      <div className="inline wrap">
        <button
          disabled={draft.action !== 'disconnect' && !draft.repository}
          onClick={() =>
            void run(async () => {
              review(await post<GitHubPlan>(base + '/preview', draft, data.settings_version))
            })
          }
        >
          <GitBranch />
          核对变更
        </button>
        {plan && (
          <button
            className="primary"
            disabled={!!blocked || (!!draft.write_repository && !confirmed)}
            onClick={() =>
              void run(async () => {
                try {
                  await post(
                    base + '/bind',
                    { ...draft, impact_hash: plan.impact_hash, confirm_write: confirmed },
                    data.settings_version,
                  )
                  done('仓库配置已更新，旧版本的讨论保留原始引用。')
                } finally {
                  review(undefined)
                  refresh()
                }
              })
            }
          >
            {draft.action === 'disconnect'
              ? '确认解除绑定'
              : draft.action === 'create'
                ? '确认新建私库并绑定'
                : '确认绑定'}
          </button>
        )}
      </div>
    </fieldset>
  )
}
