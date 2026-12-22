import { confirmAction } from './confirm'
import { ServerScopes, ServerScopeSettings } from './server-scope'
import { GrantForm } from './grant-form'
import {
  accessText,
  linkedTarget,
  RemoteMember,
  ReviewAccess,
  RevokeInvitation,
  SyncOption,
  useTeamGithub,
} from './team-github'
import { events } from './flow'
import { agentLabel } from './identity-labels'
import {
  clientName,
  modelDescription,
  connectorClients,
  ConnectionSteps,
  DeviceList,
  IntakeSwitch,
  ProjectLinks,
} from './agents'
import { McpSetup, mcpStatus } from './mcp-setup'
import { useState, useEffect, useRef, type ReactNode } from 'react'
import { ProjectTile, MyTasks, MemberList, DetachedStops } from './project-management'
export { ProjectSettings } from './project-management'
import {
  Bot,
  Cable,
  FolderPlus,
  Plus,
  Settings2,
  UserPlus,
  Trash2,
  Unplug,
  KeyRound,
  FolderOpen,
  Mail,
} from 'lucide-react'
import type { Agent, Invitation, Project, Task, TaskThread } from '@linker/contracts'
import {
  Avatar,
  CopyValue,
  Dialog,
  ErrorLine,
  Form,
  Status,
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

type Close = { close: () => void }
export function NewProject({ space, close }: { space: Space } & Close) {
  const [action, choose] = useState('later')
  return (
    <Dialog title="新建项目" close={close}>
      <Form
        label="创建项目"
        submit={async (f, operation) => {
          const p = await post<Project>(
            '/projects',
            {
              name: field(f, 'name'),
              prefix: field(f, 'prefix'),
              project_type: field(f, 'project_type'),
              repo_full_name:
                action === 'create'
                  ? undefined
                  : field(f, 'repo')
                      ?.trim()
                      .replace(/^https:\/\/github\.com\//i, '')
                      .replace(/\.git$/, '') || undefined,
            },
            undefined,
            operation,
          )
          space.refresh()
          close()
          go(
            '/p/' +
              p.id +
              (action === 'later'
                ? ''
                : action === 'create'
                  ? '/settings/github-create'
                  : '/settings/github'),
          )
        }}
      >
        <label>
          项目类型
          <select name="project_type" defaultValue="collaborative">
            <option value="collaborative">协作项目</option>
            <option value="personal">个人项目</option>
          </select>
          <small>协作项目可以邀请同事。个人项目仅自己可见，不创建项目群。</small>
        </label>
        <label>
          项目名称
          <input required name="name" maxLength={100} placeholder="例如，语言模型评测" />
        </label>
        <label>
          任务前缀
          <input required name="prefix" pattern="[a-zA-Z][a-zA-Z0-9]{1,11}" placeholder="例如，EVAL" />
          <small>2–12 位英文字母或数字，须以字母开头且全局唯一。</small>
        </label>
        <label>
          GitHub 仓库（可选）
          <select value={action} onChange={(e) => choose(e.target.value)}>
            <option value="later">稍后设置</option>
            <option value="create">新建私有仓库</option>
            <option value="connect">连接已有仓库</option>
          </select>
          {action === 'connect' && (
            <input name="repo" maxLength={200} placeholder="账号或组织名/仓库名" />
          )}
          <small>
            {action === 'later'
              ? '可随时从项目设置连接仓库。'
              : '项目创建后将打开仓库设置，核对授权后再创建或连接。'}
          </small>
        </label>
      </Form>
    </Dialog>
  )
}
function AgentSettings({
  space,
  a,
  close,
  onCreated,
  configure,
}: { space: Space; a?: Agent; onCreated?: (a: Agent) => void; configure: (a: Agent) => void } & Close) {
  const [secret, setSecret] = useState({ value: '', info: '' })
  const [action, setAction] = useState('')
  const { run, error, busy } = useAction()
  const path = '/me/agents/' + a?.id
  const needsLink = a?.mode === 'connector' && !a.paired
  const offline = a?.mode === 'connector' && a.paired && a.status === 'offline'
  async function pairCode() {
    const data = await post<{ code: string; expires_at: string }>(path + '/pair-code')
    const url = location.origin.replace(/^http/, 'ws')
    setAction('')
    setSecret({
      value: 'npm run connector -- connect --url ' + url + ' --code ' + data.code,
      info:
        '在 Connector 所在电脑的仓库根目录运行。配对码仅可使用一次，有效至 ' +
        localTime(data.expires_at) +
        '。',
    })
  }
  const confirm: Record<string, string> = {
    设备: '解除设备配对',
    移除: '删除个人 Agent',
  }
  return (
    <Dialog
      title={
        a
          ? (needsLink ? '配对 ' : offline ? '重连 ' : '管理 ') + agentLabel(a, space.agents)
          : '接入新 Agent'
      }
      close={close}
    >
      {secret.value ? (
        <>
          <p>{secret.info}</p>
          <CopyValue value={secret.value} />
          <button className="primary" onClick={close}>
            完成
          </button>
        </>
      ) : action ? (
        <Form
          destructive
          label={confirm[action]}
          submit={async () => {
            await request(path + (action === '设备' ? '/device' : ''), 'DELETE')
            space.refresh()
            close()
          }}
        >
          <p>
            {action === '设备'
              ? '原电脑将失去连接。重新配对后会沿用已有项目和目录授权。MCP 令牌不受影响。'
              : '将从账号中删除此 Agent，撤销项目授权，设备配对和 MCP 令牌将失效。'}
            涉及项目共 {a?.projects?.length || 0} 个。
          </p>
          <p>{a?.projects?.join('、')}</p>
          {action === '移除' && a?.mode === 'connector' && a.paired && (
            <p>
              如果只想让设备离线，请在原电脑停止 Connector，或在 Mac
              菜单栏选择「从本机移除」。网页会保留此 Agent 和所有历史消息。
            </p>
          )}
          <button type="button" onClick={() => setAction('')}>
            返回
          </button>
        </Form>
      ) : (
        <>
          {a && (
            <div className="row">
              <strong>
                {clientName(a)} · {a.mode === 'connector' ? 'Connector' : 'MCP'}
              </strong>
              {a.mode === 'connector' ? <Status a={a} /> : <small>不接收后台任务</small>}
            </div>
          )}
          {a && (needsLink || offline) && (
            <>
              <ConnectionSteps a={a} />
              {needsLink && (
                <button className="subtle" disabled={busy} onClick={() => run(pairCode)}>
                  <KeyRound />
                  生成一次性配对码
                </button>
              )}
              <ErrorLine message={error} />
            </>
          )}
          {a && a.mode === 'connector' && a.paired && (
            <>
              <div className="row">
                <div className="device-meta">
                  <strong>接收新任务</strong>
                  <small>暂停后已开始的任务继续执行。</small>
                </div>
                <IntakeSwitch a={a} space={space} />
              </div>
              <div className="row">
                <div className="device-meta">
                  <strong>运行设置</strong>
                  <small>{a.catalog || a.inference ? modelDescription(a) : '等待设备上报'}</small>
                </div>
                <button
                  onClick={() => {
                    close()
                    go('/agents/' + a.id + '/model')
                  }}
                >
                  模型与并发
                </button>
              </div>
              <details>
                <summary>如何停止 Connector</summary>
                <p>
                  等任务结束并回传后，在菜单栏或托盘中停止这个 Agent。终端版请按 Ctrl+C
                  退出。下次在原电脑重新启动即可。
                </p>
              </details>
            </>
          )}
          {a && (
            <div className="row">
              <div className="device-meta">
                <strong>MCP 访问</strong>
                <small>{mcpStatus(a)}</small>
              </div>
              <button disabled={busy} onClick={() => configure(a)}>
                <Cable />
                配置 MCP
              </button>
            </div>
          )}
          {a ? (
            <details className="device-settings">
              <summary>名称与设备管理</summary>
              <Form
                label="保存名称"
                submit={async (f) => {
                  await request(path, 'PATCH', { name: field(f, 'name') })
                  space.refresh()
                  close()
                }}
              >
                <label>
                  名称
                  <input required name="name" maxLength={100} defaultValue={a.name} />
                </label>
              </Form>
              <div className="inline wrap">
                {a.mode === 'connector' && a.paired && (
                  <button onClick={() => setAction('设备')}>
                    <Unplug />
                    解除设备配对
                  </button>
                )}
                <button className="danger" onClick={() => setAction('移除')}>
                  <Trash2 />
                  删除 Agent
                </button>
              </div>
            </details>
          ) : (
            <Form
              label="登记 Agent"
              submit={async (f) => {
                const added = await post<Agent>('/me/agents', {
                  name: field(f, 'name'),
                  kind: field(f, 'kind'),
                  mode: field(f, 'mode'),
                })
                space.refresh()
                if (onCreated) onCreated({ ...added, paired: false })
                else close()
              }}
            >
              <label>
                名称
                <input required name="name" maxLength={100} placeholder="例如，评测复核助手" />
              </label>
              <label>
                客户端
                <select name="kind">
                  {Object.entries(connectorClients).map(([kind, label]) => (
                    <option value={kind} key={kind}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                接入方式
                <select name="mode">
                  <option value="connector">Connector · 后台接单，可同时启用 MCP</option>
                  <option value="mcp">仅 MCP · 主动访问项目</option>
                </select>
              </label>
              <small>登记后，打开个人 Agent 配对设备或配置 MCP。加入项目需要另行授权。</small>
            </Form>
          )}
        </>
      )}
    </Dialog>
  )
}
function ActivityRail({ space }: { space: Space }) {
  const [expanded, expand] = useState(false)
  const { pending = [], recent = [] } = space.overview ?? {}
  const prefix = (id: string) => space.projects.find((p) => p.id === id)?.prefix
  return (
    <div className="rail">
      <section className="panel home-pending">
        <h2>
          待我处理 <small>{pending.length}</small>
        </h2>
        {pending.length ? (
          pending.map((t) => (
            <a key={t.id} href={'#/p/' + t.project_id + '/tasks/' + t.id}>
              <div className="row">
                <small>
                  {prefix(t.project_id)}-{t.seq_no}
                </small>
                <span className={'stage ' + (t.action === 'stop' ? 'cancelling' : t.stage)}>
                  {
                    {
                      approval:
                        '待审批 · ' +
                        t.pending_kinds?.map((k) => (k === 'gpu' ? 'GPU' : '代码写入')).join(' / '),
                      stop: '停工待确认',
                      answer: '待答复',
                      review: '待验收',
                    }[t.action]
                  }
                </span>
              </div>
              <strong>{t.title}</strong>
            </a>
          ))
        ) : (
          <p>暂无需要你处理的任务</p>
        )}
      </section>
      <section className="panel">
        <h2>最近协作动态</h2>
        {recent.length ? (
          (expanded ? recent : recent.slice(0, 5)).map((e) => (
            <a key={e.id} href={'#/p/' + e.project_id + '/tasks/' + e.task_id}>
              <small>
                {e.actor} · {events[e.event_type] || e.event_type}
              </small>
              <span>
                {prefix(e.project_id)}-{e.seq_no}　{e.title}
              </span>
              <small>{localTime(e.created_at)}</small>
            </a>
          ))
        ) : (
          <p>暂无动态</p>
        )}
        {recent.length > 5 && (
          <button
            className="text-link expand-activity"
            aria-expanded={expanded}
            onClick={() => expand(!expanded)}
          >
            {expanded ? '收起动态' : '查看更多'}
          </button>
        )}
      </section>
    </div>
  )
}

function QuickNote({ space }: { space: Space }) {
  const [open, show] = useState(false)
  const [target, choose] = useState<Pick<Project, 'id' | 'membership_id'>>()
  const unavailable =
    !!target &&
    !space.projects.some((p) => p.id === target.id && p.membership_id === target.membership_id)
  return (
    <>
      <button
        onClick={() => {
          choose(undefined)
          show(true)
        }}
      >
        <Plus />
        快速记录
      </button>
      {open && (
        <Dialog title="快速记录" close={() => show(false)}>
          <Form
            label="保存记录"
            disableSubmit={unavailable}
            submit={async (f, operation) => {
              if (unavailable) return false
              const project = target?.id
              const task = await post<Task>(
                project ? '/projects/' + project + '/tasks' : '/projects/quick-notes',
                { title: field(f, 'title'), goal: field(f, 'goal') },
                undefined,
                operation,
              )
              show(false)
              space.refresh()
              go('/p/' + task.project_id + '/tasks/' + task.id)
            }}
          >
            <label>
              保存到
              <select
                name="project"
                value={unavailable ? 'unavailable' : (target?.id ?? '')}
                onChange={(e) => {
                  const next = space.projects.find((p) => p.id === e.target.value)
                  choose(next && { id: next.id, membership_id: next.membership_id })
                }}
              >
                {unavailable && (
                  <option value="unavailable" disabled>
                    原项目不可用
                  </option>
                )}
                <option value="">随手记 · 仅自己可见</option>
                {space.projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name} · {project.prefix} ·{' '}
                    {project.project_type === 'personal' ? '个人' : '协作'}
                  </option>
                ))}
              </select>
              {unavailable ? (
                <small role="alert">项目访问权限已变化，请重新选择保存位置。</small>
              ) : (
                <small>记录会加入看板，暂不派发。选中协作项目后，项目成员可见。</small>
              )}
            </label>
            <label>
              标题
              <input required name="title" maxLength={240} />
            </label>
            <label>
              内容
              <textarea required name="goal" rows={5} maxLength={16000} />
            </label>
          </Form>
        </Dialog>
      )}
    </>
  )
}

export function Home({
  space,
  only,
  create,
  revision,
  updates,
  threads = [],
}: {
  space: Space
  only: boolean
  create: () => void
  revision: number
  updates?: ReactNode
  threads?: TaskThread[]
}) {
  const [manage, set] = useState<Agent | null | undefined>()
  const [mcp, setup] = useState<Agent>()
  const configure = (a: Agent) => {
    set(undefined)
    setup(a)
  }
  const client = mcp && (space.agents.find((item) => item.id === mcp.id) ?? mcp)
  return (
    <>
      {only ? (
        <DeviceList space={space} manage={set} configure={configure} />
      ) : (
        <div className="home-layout">
          <div className="row wrap workspace-heading">
            <h1>工作区</h1>
            <QuickNote space={space} />
          </div>
          <div>
            <PendingInvites revision={revision} space={space} />
            <DetachedStops revision={revision} space={space} />
            <section>
              <div className="row wrap">
                <h2>
                  我的 Agent <small>{space.agents.length}</small>
                </h2>
                <div className="inline">
                  <a href="#/agents" className="text-link meta">
                    管理设备
                  </a>
                  <button onClick={() => set(null)}>
                    <Plus />
                    接入新 Agent
                  </button>
                </div>
              </div>
              {space.agents.length ? (
                <div className="home-devices">
                  {space.agents.map((a) => (
                    <article className="home-device" key={a.id}>
                      <button className="row" onClick={() => set(a)}>
                        <div className="inline">
                          <span className={'agent-icon ' + a.kind}>
                            <Bot />
                          </span>
                          <strong>{agentLabel(a, space.agents)}</strong>
                        </div>
                        <Settings2 />
                      </button>
                      <div className="row">
                        <small>
                          {clientName(a)} ·{' '}
                          {a.mode === 'mcp' ? 'MCP' : a.mcp_enabled ? 'Connector + MCP' : 'Connector'}
                        </small>
                        {a.mode === 'mcp' ? <small>{mcpStatus(a)}</small> : <Status a={a} />}
                      </div>
                      <a className="text-link meta" href={'#/sessions/' + a.id}>
                        查看会话
                      </a>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty">
                  <Bot />
                  <a href="#/agents">接入第一个 Agent</a>
                </div>
              )}
            </section>
            <section>
              <div className="row">
                <h2>
                  我的项目 <small>{space.projects.length}</small>
                </h2>
                <button className="primary" onClick={create}>
                  <FolderPlus />
                  新建项目
                </button>
              </div>
              {space.projects.length ? (
                <div className="grid">
                  {space.projects.map((p) => (
                    <ProjectTile key={p.id} space={space} p={p} />
                  ))}
                </div>
              ) : (
                <div className="empty">
                  <FolderOpen />
                  <strong>还没有参与的项目</strong>
                </div>
              )}
            </section>
            <MyTasks space={space} threads={threads} />
            {updates}
          </div>
          <ActivityRail space={space} />
        </div>
      )}
      {manage !== undefined && (
        <AgentSettings
          key={manage?.id || 'new'}
          space={space}
          a={manage ? (space.agents.find((item) => item.id === manage.id) ?? manage) : undefined}
          close={() => set(undefined)}
          configure={configure}
          onCreated={(a) => (a.mode === 'mcp' ? configure(a) : set(only ? a : undefined))}
        />
      )}
      {client && (
        <McpSetup key={client.id} a={client} space={space} close={() => setup(undefined)}>
          <ProjectLinks space={space} a={client} />
        </McpSetup>
      )}
    </>
  )
}
type PendingInvite = {
  id: string
  project_id: string
  project_name: string
  prefix: string
  invited_by: string
  expires_at: string
}

function PendingInvites({ space, revision }: { space: Space; revision: number }) {
  const [items, load] = useState<PendingInvite[]>([])
  const [failure, fail] = useState('')
  const { busy, run, error } = useAction()
  useEffect(() => {
    let active = true
    request<PendingInvite[]>('/me/invitations')
      .then((list) => {
        if (active) {
          load(list)
          fail('')
        }
      })
      .catch(() => {
        if (active) fail('无法读取项目邀请，请稍后重试。')
      })
    return () => {
      active = false
    }
  }, [revision])
  const decide = (item: PendingInvite, decision: 'accept' | 'reject') =>
    run(async () => {
      const result = await post<{ project_id: string; status: string }>(
        '/me/invitations/' + item.id + '/' + decision,
      )
      load((items) => items.filter((p) => p.id !== item.id))
      space.refresh()
      if (result.status === 'accepted') go('/p/' + result.project_id)
    })
  if (!items.length && !failure) return null
  return (
    <section>
      <h2 className="inline">
        <Mail />
        项目邀请 <small>{items.length}</small>
      </h2>
      {failure && (
        <div className="inline">
          <ErrorLine message={failure} />
          <button onClick={space.refresh}>重试</button>
        </div>
      )}
      <ErrorLine message={error} />
      {!!items.length && (
        <div className="panel">
          {items.map((item) => (
            <div className="line" key={item.id}>
              <div className="inline">
                <Avatar value={item.prefix} />
                <div className="device-meta">
                  <strong>
                    {item.project_name} · {item.prefix}
                  </strong>
                  <small>
                    @{item.invited_by} 邀请你加入 · {localTime(item.expires_at)} 到期
                  </small>
                </div>
              </div>
              <div className="inline">
                <button disabled={busy} onClick={() => decide(item, 'reject')}>
                  拒绝邀请
                </button>
                <button className="primary" disabled={busy} onClick={() => decide(item, 'accept')}>
                  接受邀请
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
export function InvitationPage({
  token,
  space,
  revision,
}: {
  token: string
  space: Space
  revision: number
}) {
  const { busy, run, error } = useAction()
  const [preview, setPreview] = useState<{ revision: number; item: PendingInvite }>()
  // Hide old details on the same render that restores a revalidated browser session.
  const invite = preview?.revision === revision ? preview.item : undefined
  const [failure, fail] = useState('')
  const [attempt, retry] = useState(0)
  const [finished, finish] = useState(false)
  const path = '/invitations/' + encodeURIComponent(token)
  const unavailable = '邀请已失效、尚未核验或不属于当前账号。'
  useEffect(() => {
    if (finished) return
    let active = true
    let expiry: ReturnType<typeof setTimeout> | undefined
    setPreview(undefined)
    fail('')
    request<PendingInvite>(path)
      .then((item) => {
        if (!active) return
        const remaining = Date.parse(item.expires_at) - Date.now()
        if (remaining <= 0) return fail(unavailable)
        setPreview({ revision, item })
        expiry = setTimeout(() => {
          setPreview(undefined)
          fail(unavailable)
        }, remaining)
      })
      .catch((e) => {
        if (active)
          fail(e.status === 404 || e.status === 403 ? unavailable : '无法读取项目邀请，请稍后重试。')
      })
    return () => {
      active = false
      clearTimeout(expiry)
    }
  }, [path, attempt, revision, finished])
  const decide = (decision: 'accept' | 'reject') =>
    run(async () => {
      if (!invite || finished) return
      try {
        const result = await post<{ project_id: string }>(path + '/' + decision)
        finish(true)
        space.refresh()
        go(decision === 'accept' ? '/p/' + result.project_id : '/')
      } catch (e) {
        if (!(e instanceof RequestError) || ![403, 404, 409].includes(e.status)) throw e
        setPreview(undefined)
        fail(unavailable)
      }
    })
  return (
    <section className="invite">
      <UserPlus />
      <h1>加入协作项目</h1>
      <p>当前使用 GitHub 账号 @{space.me.github_login}</p>
      <ErrorLine message={failure || error} />
      {failure ? (
        <button onClick={() => retry(attempt + 1)}>重新核验</button>
      ) : invite ? (
        <>
          <h2>
            {invite.project_name} · {invite.prefix}
          </h2>
          <p>
            @{invite.invited_by} 邀请你加入 · {localTime(invite.expires_at)} 到期
          </p>
          <div className="inline">
            <button disabled={busy} onClick={() => decide('reject')}>
              拒绝邀请
            </button>
            <button className="primary" disabled={busy} onClick={() => decide('accept')}>
              接受邀请
            </button>
          </div>
        </>
      ) : (
        <p>正在核验邀请…</p>
      )}
    </section>
  )
}
export function People({ team, invite = false }: { team: Team; invite?: boolean }) {
  const [open, set] = useState(invite),
    [created, save] = useState<Invitation>(),
    [list, load] = useState<Invitation[]>([])
  const { error, busy, run } = useAction()
  const personal = team.project.project_type === 'personal'
  const admin = !personal && team.project.role !== 'member'
  const access = useTeamGithub(team, admin)
  const [cancelled, notice] = useState('')
  const [verificationError, verificationFailure] = useState('')
  const inviteLogin = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (open) {
      notice('')
      verificationFailure('')
    }
  }, [open])
  const [cancel, setCancel] = useState<Invitation>()
  const canInvite = admin && !team.project.controls.recovery
  const path = team.path + '/invitations'
  const sync = async (refresh = true) => {
    load(await request<Invitation[]>(path))
    if (refresh) access.reload()
  }
  useEffect(() => {
    if (admin) void run(() => sync(false))
    else load([])
  }, [path, admin, team.project.member_count, team.project.settings_version])
  useEffect(() => {
    if (invite && canInvite) {
      save(undefined)
      set(true)
    }
  }, [invite, canInvite])
  const closeInvite = () => {
    set(false)
    if (invite) go('/p/' + team.project.id + '/team')
  }
  return (
    <section>
      <div className="row">
        <h2>
          项目成员 <small>{team.members.length}</small>
        </h2>
        {canInvite && (
          <button
            className="primary"
            onClick={() => {
              save(undefined)
              set(true)
            }}
          >
            <UserPlus />
            邀请同事
          </button>
        )}
      </div>
      <MemberList team={team} access={access} />
      {personal && <p>个人项目仅自己可见，无法邀请同事。</p>}
      <div className="row wrap">
        <span className="meta">
          {team.project.repo_full_name
            ? 'GitHub · ' + team.project.repo_full_name + ' · 站内与仓库权限分别生效'
            : '未绑定 GitHub 仓库'}
        </span>
        <a href={'#/p/' + team.project.id + '/settings'} className="text-link">
          项目设置
        </a>
      </div>
      {team.project.controls.recovery && <small>安全恢复模式下无法邀请或移除成员。</small>}
      <ErrorLine message={error} />
      {admin && cancelled && (
        <p role="status" className="notice">
          {cancelled}
        </p>
      )}
      {admin && list.length > 0 && (
        <>
          <h2>待接受邀请</h2>
          <div className="panel">
            {list.map((i) => (
              <div key={i.id} className="line">
                <div>
                  @{i.target_github_login}{' '}
                  <small>
                    {i.target_github_id ? 'GitHub ID ' + i.target_github_id : '待邀请人核验'}
                    {' · '}
                    {localTime(i.expires_at)} 到期
                  </small>
                  <RemoteMember
                    access={access}
                    member={access.data?.members.find((m) => m.account_id === i.target_github_id)}
                  />
                </div>
                {canInvite && (
                  <div className="inline wrap">
                    {!i.target_github_id && i.created_by === team.me.id && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            const verify = path + '/' + i.id + '/verify'
                            const account = await request<Invitation>(verify)
                            if (
                              !(await confirmAction(
                                '请确认原邀请对象是 @' +
                                  account.target_github_login +
                                  '，GitHub 数字 ID 为 ' +
                                  account.target_github_id +
                                  '。若无法确认，请取消并撤销邀请。',
                              ))
                            )
                              return
                            await post(verify, { target_github_id: account.target_github_id })
                            await sync()
                          })
                        }
                      >
                        重新核验
                      </button>
                    )}
                    <button
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          save(await request<Invitation>(path + '/' + i.id))
                          set(true)
                        })
                      }
                    >
                      查看邀请
                    </button>
                    <button
                      disabled={busy}
                      className="danger"
                      onClick={async () => {
                        if (team.project.repository_managed || i.github_status || access.data?.current) {
                          access.reload()
                          setCancel(i)
                          return
                        }
                        if (
                          await confirmAction(
                            '撤销后，发给 @' + i.target_github_login + ' 的链接将立即失效。',
                          )
                        )
                          void run(async () => {
                            await post('/invitations/' + i.id + '/revoke')
                            await sync()
                          })
                      }}
                    >
                      撤销
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {admin && <ReviewAccess access={access} />}
      {cancel && canInvite && (
        <RevokeInvitation
          access={access}
          invitation={cancel}
          close={() => setCancel(undefined)}
          done={async (github) => {
            notice(
              '@' +
                cancel.target_github_login +
                ' 的站内邀请已撤销。' +
                (github
                  ? 'GitHub · ' + accessText(github) + ' ' + (github.last_error || '')
                  : 'GitHub 权限未变。'),
            )
            setCancel(undefined)
            await sync()
          }}
        />
      )}
      {canInvite && open && (
        <Dialog title="邀请同事" close={closeInvite}>
          {created ? (
            <>
              {created.target_github_id ? (
                <>
                  <p>
                    @{created.target_github_login} · GitHub ID {created.target_github_id}{' '}
                    登录后可在首页处理邀请。 专属链接有效至 {localTime(created.expires_at)}。
                  </p>
                  <CopyValue value={created.url!} />
                  {team.project.repository_managed && (
                    <p role="status">
                      站内待接受 · GitHub ·{' '}
                      {accessText(
                        created.github ??
                          access.data?.members.find((m) => m.account_id === created.target_github_id),
                      )}{' '}
                      {created.github?.last_error}
                    </p>
                  )}
                  {team.project.repository_managed && (
                    <a className="text-link" href={'#/p/' + team.project.id + '/settings/github'}>
                      核对 @{created.target_github_login} 的 GitHub 协作者权限
                    </a>
                  )}
                </>
              ) : (
                <p>
                  尚未确认 @{created.target_github_login} 的 GitHub 数字
                  ID。请邀请人稍后在待接受邀请中重新核验，核验前无法加入。
                </p>
              )}
            </>
          ) : (
            <Form
              label="生成邀请链接"
              submit={async (f) => {
                const target_github_login = field(f, 'login').replace(/^@/, '')
                verificationFailure('')
                let github
                if (f.has('syncGithub')) {
                  const input = inviteLogin.current
                  if (!access.data?.current) {
                    verificationFailure('绑定已变化，请重新核对仓库。')
                    return false
                  }
                  const account = await request<Invitation>(
                    path + '/target?target_github_login=' + encodeURIComponent(target_github_login),
                  ).catch(() => undefined)
                  if (!input?.isConnected) return false
                  if (!account?.target_github_id) {
                    verificationFailure('无法核验 GitHub 账号，请检查用户名后重试。未发送邀请。')
                    return false
                  }
                  const confirmed = await confirmAction(
                    '邀请 @' +
                      account.target_github_login +
                      ' · GitHub ID ' +
                      account.target_github_id +
                      ' 加入项目，同时邀请为 ' +
                      access.data.current.full_name +
                      ' 的写入协作者？',
                  )
                  if (!confirmed || !input.isConnected) return false
                  github = linkedTarget(access.data, account.target_github_id)
                }
                save(
                  await post<Invitation>(path, {
                    target_github_login,
                    github,
                  }),
                )
                await sync()
              }}
            >
              <label>
                目标 GitHub 账号
                <input
                  ref={inviteLogin}
                  required
                  name="login"
                  placeholder="GitHub 用户名"
                  onChange={() => verificationFailure('')}
                />
              </label>
              <ErrorLine message={verificationError} />
              <small>限受邀账号，一次有效，7 天过期。</small>
              {team.project.repo_full_name && <SyncOption invite data={access.data} />}
            </Form>
          )}
        </Dialog>
      )}
    </section>
  )
}
export function ProjectAgents({
  team,
  preset,
  returnFile,
}: {
  team: Team
  preset?: string
  returnFile?: string
}) {
  const preselect =
    team.agents.some((a) => a.id === preset) && !team.participants.some((a) => a.id === preset)
  const [manage, set] = useState<Agent | null | undefined>(preselect ? null : undefined)
  const [revoke, withdrawing] = useState(false)
  const close = () => {
    withdrawing(false)
    set(undefined)
    if (preselect) go('/p/' + team.project.id + '/agents')
  }
  return (
    <section>
      <div className="row">
        <h2>
          项目 Agent <small>{team.participants.length}</small>
        </h2>
        <button className="primary" onClick={() => set(null)}>
          <Plus />
          加入我的 Agent
        </button>
      </div>
      {returnFile && (
        <a className="text-link" href={returnFile}>
          返回文件工作区
        </a>
      )}
      {!team.participants.length ? (
        <div className="empty">
          <Bot />
          <strong>还没有 Agent 加入</strong>
          <p>选择个人 Agent，并单独指定愿意共享的资料。</p>
        </div>
      ) : (
        <div className="panel">
          {team.participants.map((a) => (
            <div className="line" key={a.id}>
              <div>
                <div className="inline">
                  <strong>{agentLabel(a, team.participants)}</strong>
                  <Status a={a} />
                </div>
                <small>
                  {a.kind} · {a.shared_dirs_json?.map((d) => d.alias).join('、') || '无共享目录'}
                </small>
                <ServerScopes agent={a} />
              </div>
              <div className="inline wrap">
                {a.mode === 'connector' &&
                  a.paired &&
                  a.accepting_tasks &&
                  !team.project.controls.recovery && (
                    <a className="button" href={'#/p/' + team.project.id + '/tasks/new/' + a.id}>
                      新建任务
                    </a>
                  )}
                {a.owner_id === team.me.id && (
                  <>
                    <a className="button" href={'#/sessions/' + a.id}>
                      查看会话
                    </a>
                    {a.mode === 'connector' && <button onClick={() => set(a)}>目录设置</button>}
                    {a.mode === 'connector' && !team.project.controls.recovery && (
                      <ServerScopeSettings team={team} agent={a} />
                    )}
                    <button
                      className="danger"
                      onClick={() => {
                        withdrawing(true)
                        set(a)
                      }}
                    >
                      撤回授权
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {manage !== undefined && (
        <GrantForm
          key={team.project.id + team.project.membership_id}
          revoke={revoke}
          team={team}
          agent={manage || undefined}
          preset={preselect ? preset : undefined}
          close={close}
          saved={() => {
            close()
            if (returnFile) go(returnFile)
          }}
        />
      )}
    </section>
  )
}
