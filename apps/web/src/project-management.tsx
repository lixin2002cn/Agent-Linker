import { useEffect, useState } from 'react'
import { ChevronRight, Settings2, UserPlus, Bot, Github, ExternalLink } from 'lucide-react'
import type { FileIndex, Member, Project, TaskThread, GithubSyncResult } from '@linker/contracts'
import { accessText, linkedTarget, RemoteMember, SyncOption, type RosterAccess } from './team-github'
import {
  Avatar,
  Dialog,
  ErrorLine,
  Form,
  field,
  go,
  localTime,
  post,
  request,
  RequestError,
  useAction,
  type Space,
  type Team,
} from './common'
import { Storage } from './attachment-storage'
import { RepositorySettings } from './repository-settings'
import { Integrations } from './operations'
import { labels } from './flow'
import { agentLabel, memberLabel } from './identity-labels'
import './project-management.css'

const colors = { blue: '蓝色', teal: '青色', violet: '紫色', orange: '橙色', rose: '玫红', gray: '灰色' }
const policies = {
  standard: '任务负责人或项目管理者逐次审批',
  managers: '仅项目负责人或管理员逐次审批',
  off: '暂停 Agent 写入',
}
const roleLabel = { owner: '负责人', admin: '管理员', member: '成员' }
export function ProjectTile({ p, space }: { p: Project; space: Space }) {
  const root = '#/p/' + p.id
  const pending = space.overview?.pending.filter((t) => t.project_id === p.id) ?? []
  return (
    <article className="tile project-tile project-summary">
      <div className="row">
        <a className="row project-title" href={root}>
          <i className="project-color" data-color={p.color} />
          <strong>{p.name}</strong>
          <small>{p.prefix}</small>
        </a>
        <a
          className="icon"
          href={root + '/settings'}
          data-tip="项目设置"
          aria-label={p.name + ' 项目设置'}
        >
          <Settings2 />
        </a>
      </div>
      {p.description && <p>{p.description}</p>}
      <div className="row meta wrap">
        {p.repo_full_name ? (
          <a
            className="inline"
            href={'https://github.com/' + p.repo_full_name}
            target="_blank"
            rel="noreferrer"
          >
            <Github />
            {p.repo_full_name}
          </a>
        ) : (
          <a href={root + '/settings'}>
            {p.git_source || (p.role === 'member' || p.controls.recovery ? '未绑定仓库' : '连接仓库')}
          </a>
        )}
        <a href={root + '/agents'} className="inline">
          <Bot />
          {p.agent_count} 个 Agent
        </a>
      </div>
      <div className="row wrap">
        <a className="inline" aria-label="查看团队" href={root + '/team'}>
          <span className="member-thumbs">
            {p.member_preview.map((m) => (
              <span title={memberLabel(m)} key={m.github_login}>
                <Avatar value={m.github_login} />
              </span>
            ))}
          </span>
          <small>
            {p.project_type === 'personal' ? '个人项目' : '协作项目 · ' + p.member_count + ' 位成员'}
          </small>
        </a>
        {p.project_type === 'collaborative' && p.role !== 'member' && !p.controls.recovery && (
          <a className="text-link inline meta" href={root + '/team/invite'}>
            <UserPlus />
            邀请
          </a>
        )}
      </div>
      <div className="row tile-actions wrap">
        {pending.length > 0 && (
          <a className="project-pending" href={root + '/tasks/' + pending[0].id}>
            {pending.length} 项待处理
          </a>
        )}
        <div className="inline wrap">
          <a href={root}>看板</a>
          <a href={root + '/canvas'}>协作画布</a>
          <a href={root + '/files'}>文件</a>
        </div>
      </div>
    </article>
  )
}

export function MyTasks({ space, threads }: { space: Space; threads: TaskThread[] }) {
  const items = threads.filter(
    (t) =>
      t.mine &&
      !['done', 'cancelled'].includes(t.stage) &&
      space.projects.some((p) => p.id === t.project_id),
  )
  const [all, expand] = useState(false)
  if (!items.length) return null
  const pending = new Set(space.overview?.pending.map((task) => task.id))
  items.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.id.localeCompare(b.id))
  const recent = items.filter((t) => !pending.has(t.id)).slice(0, 5)
  return (
    <section className="home-tasks">
      <div className="row">
        <h2>
          我参与的任务 <small>{items.length}</small>
        </h2>
        {items.length > recent.length && (
          <button aria-expanded={all} onClick={() => expand(!all)}>
            {all ? '收起' : '查看全部'}
          </button>
        )}
      </div>
      <div className="panel my-active-work">
        {!all && !recent.length && <p className="line meta">已全部列在“待我处理”中</p>}
        {(all ? items : recent).map((t) => {
          const p = space.projects.find((p) => p.id === t.project_id)!
          return (
            <a className="line" key={t.id} href={'#/p/' + p.id + '/tasks/' + t.id}>
              <div>
                <strong>{t.title}</strong>
                <div className="meta">
                  {p.prefix}-{t.seq_no} · {p.name} · {t.executor}
                </div>
              </div>
              <span className="inline meta">
                {labels[t.stage]}
                <ChevronRight />
              </span>
            </a>
          )
        })}
      </div>
    </section>
  )
}

export function DetachedStops({ space, revision }: { space: Space; revision: number }) {
  const [stops, load] = useState<
    { id: string; prefix: string; seq_no: number; stop_requested_at: string }[]
  >([])
  const [error, fail] = useState('')
  useEffect(() => {
    let active = true
    request<typeof stops>('/me/stops')
      .then((rows) => {
        if (active) {
          load(rows)
          fail('')
        }
      })
      .catch((e) => {
        if (active) fail(e.message)
      })
    return () => {
      active = false
    }
  }, [revision])
  if (error) return <ErrorLine message={'离组停工提醒未能读取。' + error} />
  if (!stops.length) return null
  return (
    <section>
      <h2>离组后待确认停工</h2>
      {stops.map((s) => (
        <div key={s.id} className="panel project-form">
          <Form
            label="确认已停工"
            submit={async (f) => {
              await post('/me/stops/' + s.id + '/confirm-manual', { note: field(f, 'note') })
              load((rows) => rows.filter((x) => x.id !== s.id))
              space.refresh()
            }}
          >
            <label>
              {s.prefix}-{s.seq_no} · {localTime(s.stop_requested_at)}
              <textarea
                name="note"
                required
                maxLength={16000}
                placeholder="请核实已经停工，说明已完成的部分和遗留产物。"
              />
            </label>
            <small>你已离开该项目，回执将发给原项目成员。该操作不会恢复项目访问。</small>
          </Form>
        </div>
      ))}
    </section>
  )
}

type Impact = {
  impact: string
  owner_id: string
  agents: { id: string; name: string; directories: number }[]
  tasks: {
    id: string
    seq_no: number
    title: string
    stage: keyof typeof labels
    responsible: boolean
    executing: boolean
  }[]
  invites: number
  approvals: number
  person: Member
}
const actions = {
  remove: '移除成员',
  leave: '退出项目',
  owner: '移交项目',
  admin: '设为管理员',
  member: '取消管理员',
}
type Action = keyof typeof actions
export function MemberList({ team, access }: { team: Team; access: RosterAccess }) {
  const p = team.project
  const [change, set] = useState<{ m: Member; action: Action }>()
  const [notice, notify] = useState('')
  return (
    <>
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      <div className="panel roster-members">
        {team.members.map((m) => {
          const self = m.id === team.me.id
          const owner = p.role === 'owner'
          const remove = owner || (p.role === 'admin' && m.role === 'member')
          return (
            <div key={m.membership_id} className="line">
              <div className="inline wrap">
                <Avatar value={m.github_login} />
                <div>
                  <a href={'#/p/' + p.id + '/team/' + m.membership_id}>
                    <strong>{memberLabel(m)}</strong>
                  </a>
                  <RemoteMember
                    access={access}
                    member={access.data?.members.find((r) => r.user_id === m.id)}
                  />
                </div>
              </div>
              <div className="inline wrap">
                <span className="meta">
                  {roleLabel[m.role]}
                  {self ? ' · 本人' : ''}
                </span>
                {!p.controls.recovery && m.role !== 'owner' && (
                  <>
                    {owner && (
                      <>
                        <button
                          onClick={() => set({ m, action: m.role === 'admin' ? 'member' : 'admin' })}
                        >
                          {m.role === 'admin' ? '取消管理员' : '设为管理员'}
                        </button>
                        <button onClick={() => set({ m, action: 'owner' })}>移交项目</button>
                      </>
                    )}
                    {(self || remove) && (
                      <button
                        className="danger"
                        onClick={() => set({ m, action: self ? 'leave' : 'remove' })}
                      >
                        {self ? '退出项目' : '移除成员'}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {change && (
        <ChangeMember
          team={team}
          access={access}
          {...change}
          close={() => set(undefined)}
          notify={notify}
        />
      )}
    </>
  )
}
function ChangeMember({
  team,
  access,
  m,
  action,
  close,
  notify,
}: {
  team: Team
  access: RosterAccess
  m: Member
  action: Action
  close: () => void
  notify: (s: string) => void
}) {
  const path = team.path + '/members/' + m.id
  const [info, set] = useState<Impact>()
  const [version, refresh] = useState(0)
  const [error, fail] = useState('')
  const removing = action === 'leave' || action === 'remove'
  const remote = access.data?.members.find((r) => r.user_id === m.id)
  const owner = team.members.find((x) => x.id === info?.owner_id)
  const label = actions[action]
  useEffect(() => {
    let active = true
    fail('')
    set(undefined)
    request<Impact>(path + '/impact')
      .then((data) => {
        if (active && data.person.membership_id === m.membership_id) set(data)
        else if (active) fail('成员已重新加入，请关闭窗口并刷新。')
      })
      .catch((e) => {
        if (active) fail(e.message)
      })
    return () => {
      active = false
    }
  }, [path, version])
  return (
    <Dialog title={label} close={close}>
      <ErrorLine message={error} />
      {!info && !error && <p>正在核对任务和授权…</p>}
      {info && (
        <Form
          destructive={removing}
          label={'确认' + label}
          submit={async (f) => {
            const result = await post<{ github?: GithubSyncResult }>(path + '/change', {
              action,
              impact: info.impact,
              replacement: field(f, 'replacement') || undefined,
              github:
                f.has('syncGithub') && access.data && remote
                  ? linkedTarget(access.data, remote.account_id, remote.invitation_id)
                  : undefined,
            })
            access.reload()
            team.refresh()
            close()
            if (action === 'leave') return go('/')
            notify(
              action === 'remove'
                ? '@' +
                    m.github_login +
                    ' 已移出项目。' +
                    (result.github
                      ? 'GitHub · ' + accessText(result.github) + ' ' + (result.github.last_error || '')
                      : team.project.repo_full_name
                        ? 'GitHub 权限未变。'
                        : '')
                : '已更新 @' + m.github_login + ' 的项目角色。',
            )
          }}
        >
          <div>
            <strong>{team.project.name}</strong>
            <p>
              {memberLabel(info.person)} · {roleLabel[info.person.role]}
            </p>
          </div>
          {removing ? (
            <>
              <strong>
                撤回 {info.agents.length} 个 Agent 授权、
                {info.agents.reduce((n, a) => n + a.directories, 0)} 个共享目录
              </strong>
              <small>
                关闭本项目访问，冻结个人会话及文件。已发布副本保留，其他项目和个人设备不受影响。
              </small>
              {info.agents.length > 0 && (
                <div className="change-summary">
                  {info.agents.map((a) => (
                    <div key={a.id}>
                      {agentLabel(
                        { ...a, owner_id: m.id, github_login: m.github_login },
                        team.participants,
                      )}{' '}
                      · {a.directories} 个共享目录
                    </div>
                  ))}
                </div>
              )}
              <div>
                <strong>{info.tasks.length} 项未完成任务</strong>
                {info.tasks.length > 0 && (
                  <div className="change-summary">
                    {info.tasks.map((t) => (
                      <div key={t.id}>
                        <strong>
                          {team.project.prefix}-{t.seq_no} · {t.title}
                        </strong>
                        <div className="meta">
                          {labels[t.stage]} ·{' '}
                          {[t.responsible ? '负责人' : '', t.executing ? '执行者' : '']
                            .filter(Boolean)
                            .join('、')}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {info.tasks.length > 0 && (
                <>
                  <label>
                    任务接手人
                    <select name="replacement" required defaultValue={info.owner_id}>
                      {team.members
                        .filter((x) => x.id !== m.id && (action !== 'leave' || x === owner))
                        .map((x) => (
                          <option key={x.id} value={x.id}>
                            {memberLabel(x)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <small>
                    原执行者收到停工请求，相关执行任务回到待办。已提交的交付保留原轮次并继续等待验收。
                  </small>
                </>
              )}
              <p>
                同时撤回 {info.approvals} 项未使用审批和 {info.invites} 份由该成员发起的站内邀请。
              </p>
              {team.project.repo_full_name &&
                (action === 'remove' ? (
                  <SyncOption data={access.data} member={remote} />
                ) : (
                  <small>退出项目后，请联系管理员核对 GitHub 协作者权限。</small>
                ))}
            </>
          ) : (
            <p>
              {action === 'owner'
                ? '对方将接管本项目的成员与权限管理，你将保留管理员身份。现有任务负责人和 GitHub 仓库归属不变。'
                : action === 'admin'
                  ? '对方可以管理项目设置、审批写入、邀请或移除普通成员。'
                  : '对方将回到普通成员角色，其发出的待接受邀请及已批准但未执行的许可将撤回。'}
            </p>
          )}
        </Form>
      )}
      <button onClick={() => refresh((n) => n + 1)}>重新核对影响</button>
    </Dialog>
  )
}

export function ProjectSettings({ team }: { team: Team }) {
  const p = team.project
  const [notice, setNotice] = useState('')
  const [editing, set] = useState<Project>()
  const manager = p.role !== 'member' && !p.controls.recovery
  const base = '#/p/' + p.id
  return (
    <section className="project-settings">
      <div className="row">
        <h2>项目信息</h2>
        {manager && (
          <button
            className="primary"
            onClick={() => {
              set(p)
              setNotice('')
            }}
          >
            编辑项目
          </button>
        )}
      </div>
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      <div className="panel">
        <div className="line">
          <span className="inline">
            <i className="project-color" data-color={p.color} />
            <strong>{p.name}</strong>
            <small>{p.prefix}</small>
          </span>
          <a className="text-link" href={base + '/team'}>
            {p.project_type === 'personal' ? '个人项目 · 仅本人可见' : '管理团队与权限'}
          </a>
        </div>
        {p.description && (
          <div className="line">
            <p>{p.description}</p>
          </div>
        )}
        <div className="line">
          <span>项目仓库</span>
          {p.repo_full_name ? (
            <a
              className="inline text-link"
              href={'https://github.com/' + p.repo_full_name}
              target="_blank"
              rel="noreferrer"
            >
              {p.repo_full_name}
              <ExternalLink />
            </a>
          ) : (
            <span className="meta">{p.git_source || '暂未绑定'}</span>
          )}
        </div>
        <div className="line">
          <span>默认阅读分支</span>
          <a href={base + '/files'} className="text-link">
            {p.default_branch || '仓库 HEAD'} · 文件工作区
          </a>
        </div>
        {p.role !== 'member' && (
          <div className="line">
            <span>项目存储</span>
            <Storage team={team} label="查看用量与限制" />
          </div>
        )}
      </div>
      <RepositorySettings key={p.membership_id} team={team}/>
      <div className="row">
        <h2>执行与审批</h2>
        {manager && (
          <button
            onClick={() => {
              set(p)
              setNotice('')
            }}
          >
            修改规则
          </button>
        )}
      </div>
      <div className="panel">
        <div className="line">
          <span>已授权资料分析</span>
          <small>由设备接单开关控制</small>
        </div>
        <div className="line">
          <span>Agent 代码写入</span>
          <strong>{policies[p.code_policy]}</strong>
        </div>
        <div className="line">
          <span>允许写入的仓库</span>
          <small>{p.code_repository || '服务端登记的全部仓库'}</small>
        </div>
        <div className="line">
          <p>
            {p.controls.recovery
              ? '安全恢复期间仅支持查看及核实停工。'
              : !p.controls.code_write
                ? '服务端未开放代码写入。'
                : p.code_policy === 'off'
                  ? '本项目已暂停新的写入申请与执行。'
                  : !p.controls.repositories.length ||
                      (p.code_repository && !p.controls.repositories.includes(p.code_repository))
                    ? '请联系服务管理员登记可写入仓库。'
                    : '每次写入均需单独批准。成员本人的 GitHub 权限不受影响。'}
          </p>
        </div>
      </div>
      <Integrations team={team} />
      {manager && p.role === 'owner' && !team.tasks.length && <EmptyProjectRemoval team={team} />}
      {editing && manager && (
        <EditProject
          initial={editing}
          team={team}
          close={() => set(undefined)}
          done={() => {
            setNotice('项目设置已保存。')
            team.refresh()
            set(undefined)
          }}
        />
      )}
    </section>
  )
}

function EmptyProjectRemoval({ team }: { team: Team }) {
  const [confirming, set] = useState(false)
  const p = team.project
  if (p.member_count > 1 || p.agent_count || p.feishu_configured) return null
  return (
    <>
      <div className="row wrap">
        <small>空项目可从工作区移除，保留操作记录。</small>
        <button className="danger" onClick={() => set(true)}>
          删除空项目
        </button>
      </div>
      {confirming && (
        <Dialog title="删除空项目" close={() => set(false)}>
          <Form
            destructive
            label="确认删除空项目"
            submit={async (f) => {
              try {
                await request(team.path, 'DELETE', { prefix: field(f, 'prefix') }, p.settings_version)
              } catch (e) {
                if (e instanceof RequestError && e.status === 409)
                  e.message = '项目状态已变化，或仍有待接受邀请、文件讨论等记录。请先核对。'
                throw e
              }
              go('/')
              team.refresh()
            }}
          >
            <p>将归档「{p.name}」并释放任务前缀。GitHub 仓库、共享文件和设备不受影响。</p>
            <label>
              输入 {p.prefix} 确认
              <input name="prefix" required pattern={p.prefix} autoComplete="off" />
            </label>
          </Form>
        </Dialog>
      )}
    </>
  )
}

function EditProject({
  initial: p,
  team,
  close,
  done,
}: {
  initial: Project
  team: Team
  close: () => void
  done: () => void
}) {
  const [catalog, load] = useState<FileIndex['settings']>()
  const [error, fail] = useState('')
  const previous = p.git_source || p.repo_full_name || ''
  const [repository, choose] = useState(previous)
  const [policy, select] = useState(p.code_policy)
  const [repo, restrict] = useState(p.code_repository || '')
  const { busy, run, error: submitError } = useAction()
  useEffect(() => {
    let active = true
    request<FileIndex>(team.path + '/files')
      .then((data) => {
        if (active) load(data.settings)
      })
      .catch((e) => {
        if (active) fail(e.message)
      })
    return () => {
      active = false
    }
  }, [team.path])
  const options = [...(catalog?.git ?? []), ...(catalog?.github ?? [])]
  const changed = repository !== previous
  const changedRules = policy !== p.code_policy || repo !== (p.code_repository || '')
  const stale = p.settings_version !== team.project.settings_version
  return (
    <Dialog title="编辑项目" close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          void run(async () => {
            try {
              await request(
                team.path + '/settings',
                'PATCH',
                {
                  name: field(f, 'name'),
                  description: field(f, 'description'),
                  color: field(f, 'color'),
                  repository: repository || null,
                  default_branch:p.repository_managed?p.default_branch:changed ? null : field(f, 'branch') || null,
                  code_policy: policy,
                  code_repository: repo || null,
                },
                p.settings_version,
              )
              done()
            } finally {
              team.refresh()
            }
          })
        }}
      >
        <fieldset disabled={busy}>
          <label>
            项目名称
            <input required maxLength={100} name="name" defaultValue={p.name} />
          </label>
          <label>
            标识颜色
            <select name="color" defaultValue={p.color}>
              {Object.entries(colors).map(([v, n]) => (
                <option key={v} value={v}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label>
            项目说明
            <textarea name="description" maxLength={1500} defaultValue={p.description} />
          </label>
          <label>
            项目仓库
            <select disabled={p.repository_managed} value={repository} onChange={(e) => choose(e.target.value)}>
              <option value="">暂不绑定</option>
              {previous && !options.includes(previous) && (
                <option value={previous}>
                  {previous} · {catalog ? '暂未登记' : '当前仓库'}
                </option>
              )}
              {options.map((k) => (
                <option key={k} value={k}>
                  {k} · {k.includes('/') ? 'GitHub' : '本地 Git'}
                </option>
              ))}
            </select>
          </label>
          <small>
            {p.repository_managed?'请在 GitHub 仓库中修改绑定、阅读分支和写入目标。':changed
              ? '保存后文件工作区将同步切换来源，默认阅读分支重置为 HEAD。原仓库、协作者和批注不受影响。'
              : '仅可选用服务端为本项目登记的仓库。项目仓库与 Agent 写入授权独立管理。'}
          </small>
          <ErrorLine message={error} />
          {!p.repository_managed&&!changed && repository && (
            <label>
              默认阅读分支
              <input
                name="branch"
                maxLength={128}
                defaultValue={p.default_branch || ''}
                placeholder="留空使用仓库 HEAD"
              />
            </label>
          )}
          <label>
            Agent 写入审批
            <select disabled={p.repository_managed && !p.code_repository} value={policy} onChange={(e) => select(e.target.value as Project['code_policy'])}>
              {Object.entries(policies).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            允许写入的仓库
            <select disabled={p.repository_managed} value={repo} onChange={(e) => restrict(e.target.value)}>
              <option value="">服务端为本项目登记的全部仓库</option>
              {p.code_repository && !p.controls.repositories.includes(p.code_repository) && (
                <option value={p.code_repository}>{p.code_repository} · 已停用</option>
              )}
              {p.controls.repositories.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          {changedRules && (
            <p className="notice">规则变更会撤回未执行的代码写入申请和许可。已启动的操作继续执行。</p>
          )}
          {stale && (
            <p className="warning">
              其他人已修改项目配置。当前输入仍保留，请复制修改内容后重新打开并核对。
            </p>
          )}
          <ErrorLine message={submitError} />
          <button type="submit" className="primary" disabled={stale}>
            {busy ? '正在保存…' : '保存设置'}
          </button>
        </fieldset>
      </form>
    </Dialog>
  )
}
