import { useState, useLayoutEffect, useRef, useEffect, type ReactNode } from 'react'
import {
  Bot,
  UserRound,
  GitBranch,
  GitMerge,
  ArrowRightLeft,
  Plus,
  Minus,
  Scan,
  Link2,
  Unlink,
  ChevronRight,
  Search,
  Columns3,
  List,
} from 'lucide-react'
import type { Stage, Task, Dependency, Detail } from '@linker/contracts'
import { scopeSummary } from './server-scope'
import { StartCollaboration } from './collaborations'
import { agentLabel, memberLabel } from './identity-labels'
import { confirmAction } from './confirm'
import {
  Dialog,
  ErrorLine,
  Form,
  field,
  post,
  request,
  RequestError,
  useAction,
  localTime,
  type Team,
} from './common'
export const labels: Record<Stage, string> = {
  todo: '待派发',
  queued: '已发送 · 等待接单',
  in_progress: '进行中',
  waiting_answer: '待答复',
  waiting_approval: '待审批',
  in_review: '待验收',
  done: '已完成',
  cancelling: '取消中 · 停工未确认',
  cancelled: '已取消',
}
export const events: Record<string, string> = {
  collaboration_started: '已授权主 Agent 拆解任务',
  collaboration_planned: '子任务已派发，等待验收后自动汇总',
  collaboration_refused: '未派发分工，请核对授权和接单状态',
  guided: '已更正任务要求',
  steer_requested: '引导本轮执行',
  steer_ready: '可引导本轮',
  steer_received: '本轮已接收引导',
  steer_failed: '本轮未接收引导',
  approval_expired: '审批已过期',
  approval_requested: '发起审批',
  approval_approved: '批准范围',
  approval_denied: '拒绝申请',
  approval_revoked:'撤销批准',
  operation_reserved: '一次性审批已使用',
  operation_status: '更新作业状态',
  operation_terminal: '已核实操作终态',
  operation_failed: '受控操作未完成，需重新审批',
  report_ready: '可以提交报告',
  report_paused: '等待派发报告任务',
  created: '创建任务',
  edited: '编辑任务',
  dispatched: '已发送',
  received: '已送达并接单',
  started: '会话已启动',
  question: '请求澄清',
  answer: '回复问题',
  message: '留言',
  message_edited: '编辑留言',
  message_deleted: '删除留言',
  member_handoff: '交接成员任务',
  resumed: '继续执行',
  delivered: '提交交付',
  rejected: '打回重做',
  approved: '验收通过',
  cancel_requested: '已请求停工',
  stopped: '已核实停工',
  cancelled: '已取消',
  failed: '执行失败，可检查设备后重新派发',
  grant_revoked: '项目授权已变更，停止原执行并退回待办',
  materials_revoked: '已撤销材料授权',
  materials_authorized: '已为下次派发授权材料',
  session_fallback: '原会话不可用，使用授权交接记录新开会话',
  unblocked: '已解除阻塞',
  join_ready: '分支结果已汇合',
  join_resumed: '主任务已排队继续汇总',
  join_paused: '汇合待处理，请核对授权后重新派发',
  dependency_added: '建立依赖',
  dependency_removed: '解除依赖',
  parent_changed: '调整父任务',
  reassigned: '改派任务',
  handed_off: '交给自己的 Agent',
}
export function person(team: Team, agent?: string | null, user?: string | null) {
  if (agent) {
    const item = team.participants.find((a) => a.id === agent)
    return item ? agentLabel(item, team.participants) : '已撤回的 Agent'
  }
  const item = team.members.find((m) => m.id === user)
  return item ? memberLabel(item) : '项目成员'
}

export function Executor({ team, current, preset, onAgentChange }: { team: Team; current?: Task; preset?: string; onAgentChange?: (id?: string) => void }) {
  const [chosen, choose] = useState(current ? '' : preset ? 'agent/' + preset : 'user/' + team.me.id)
  const device = team.participants.find((a) => chosen === 'agent/' + a.id)
  const available = chosen.startsWith('agent/')
    ? team.participants.some(
        (a) => chosen === 'agent/' + a.id && a.accepting_tasks && a.mode === 'connector' && a.paired,
      )
    : team.members.some((m) => chosen === 'user/' + m.id)
  return (
    <label>
      执行者
      <select
        name="executor"
        required
        value={available ? chosen : ''}
        onChange={(e) => {
          choose(e.target.value)
          onAgentChange?.(e.target.value.startsWith('agent/') ? e.target.value.slice(6) : undefined)
        }}
      >
        {!available && (
          <option disabled value="">
            {chosen ? '执行者暂不可用，请重新选择' : '选择新的执行者'}
          </option>
        )}
        <optgroup label="项目 Agent">
          {team.participants.map((a) => (
            <option
              key={a.id}
              value={'agent/' + a.id}
              disabled={
                current?.assignee_agent_id === a.id ||
                !a.accepting_tasks ||
                a.mode === 'mcp' ||
                !a.paired
              }
            >
              {agentLabel(a, team.participants)}
              {a.server_scopes?.length?' · 服务器目录 '+a.server_scopes.map(scopeSummary).join('、'):''}
              {a.mode === 'mcp'
                ? ' · 不接单'
                : !a.accepting_tasks
                  ? ' · 已暂停'
                  : !a.paired
                    ? ' · 待配对'
                    : a.status === 'offline'
                      ? ' · 离线'
                      : ''}
            </option>
          ))}
        </optgroup>
        <optgroup label="人工处理">
          {team.members.map((m) => (
            <option disabled={current?.assignee_user_id === m.id} key={m.id} value={'user/' + m.id}>
              {memberLabel(m)}
            </option>
          ))}
        </optgroup>
      </select>
      {available && device && (
        <small>
          {!team.project.controls.attachments?.outputs
            ? '项目仅开放文本交付。'
            : device.capabilities_json.task_documents === true
              ? '可要求交付 Word、Excel、PPT、PDF、PNG 和文本，合计最多 8 个文件。'
              : '当前设备仅支持文本交付。更新 Connector 并重连后可交付文档和图表。'}
        </small>
      )}
    </label>
  )
}
export const taskCode = (team: Team, t: Pick<Task, 'seq_no'>) => team.project.prefix + '-' + t.seq_no
const assignee = (team: Team, t: Task) => person(team, t.assignee_agent_id, t.assignee_user_id)
const editable = (t: Task) => !['cancelling', 'cancelled', 'done'].includes(t.stage)
export const canManage = (team: Team, t: Task) =>
  !t.collaboration_root && editable(t) && (team.me.id === t.owner_id || team.project.role === 'owner')
const lookup = (team: Team, id?: string | null) => team.tasks.find((x) => x.id === id)
const to = (base: string, t: Task) => '#' + base + '/' + t.id
type View = { team: Team; base: string; create: (parent?: Task) => void }
type Item = { team: Team; t: Task }
const relations = { serial: '串行', parallel: '并行汇合', parent_child: '子任务回传' }
const columns = [
  { name: '待办', style: 'todo' },
  { name: '进行中', style: 'in_progress' },
  { name: '待验收', style: 'in_review' },
  { name: '已完成', style: 'done' },
  { name: '已取消', style: 'cancelled' },
]
function column(t: Task) {
  if (t.stage === 'cancelled') return 4
  if (t.stage === 'done') return 3
  if (t.stage === 'in_review' && !t.blocked_by?.length) return 2
  if (['todo', 'queued', 'waiting_approval'].includes(t.stage) && !t.round_count) return 0
  return 1
}
export function Blockers({ team, t }: Item) {
  if (!editable(t)) return null
  const waiting = t.blocked_by?.map((id) => lookup(team, id)).filter((x) => !!x)
  const agent = team.participants.find((a) => a.id === t.assignee_agent_id)
  const reasons = t.wait_reasons ?? []
  const offline = reasons.includes('offline') || (t.stage === 'queued' && agent?.status === 'offline')
  const stops = Math.max(0, (t.pending_stops ?? 0) - (t.active_operations ?? 0))
  if (!waiting?.length && !stops && !offline && !reasons.length) return null
  return (
    <span className="blocking">
      {reasons.includes('answer') && <span>等待负责人答复</span>}
      {reasons.includes('approval') && <span>等待审批</span>}
      {reasons.includes('paused') && <span>已记录，等待恢复接单</span>}
      {reasons.includes('recovery') && <span>等待恢复正常运行</span>}
      {reasons.includes('capacity') && <span>并发已满</span>}
      {reasons.includes('model') && <span>模型需要更新</span>}
      {reasons.includes('dependency') && !waiting?.length && <span>等待依赖</span>}
      {!!stops && <span>停工未确认 · {stops} 项</span>}
      {!!waiting?.length && (
        <span>
          等待{' '}
          {waiting
            .map((x) => taskCode(team, x) + (x.stage === 'cancelled' ? '（已取消）' : ''))
            .join('、')}
        </span>
      )}
      {offline && <span>设备离线 · 已排队</span>}
    </span>
  )
}
function Kind({ team, t }: Item) {
  const parent = lookup(team, t.parent_task_id)
  const branches = t.dependencies?.filter((e) => e.dep_type !== 'serial').length
  return (
    <small>
      {parent
        ? '子任务 · ' + taskCode(team, parent)
        : branches
          ? '主任务 · ' + branches + ' 分支'
          : '独立任务'}
      {!!t.round_count && ' · 第 ' + t.round_count + ' 轮'}
    </small>
  )
}
function Status({ t }: { t: Task }) {
  const waiting = !!t.blocked_by?.length && editable(t)
  const text =
    waiting && ['queued', 'in_review'].includes(t.stage)
      ? '等待上游'
      : t.stage === 'queued' && t.pending_stops
        ? '等待停工'
        : labels[t.stage]
  return <span className={'stage ' + (waiting ? 'waiting_answer' : t.stage)}>{text}</span>
}
function Card({ team, t, base }: { base: string } & Item) {
  return (
    <a data-node={t.id} className="work-card" href={to(base, t)}>
      <div className="row wrap">
        <small>{taskCode(team, t)}</small>
        {(t.stage==='todo'||t.stage==='queued'||!!t.blocked_by?.length||!!t.pending_stops) && <Status t={t} />}
      </div>
      <strong>{t.title}</strong>
      <Kind team={team} t={t} />
      <Blockers team={team} t={t} />
      <div className="inline byline">
        {t.assignee_agent_id ? <Bot /> : <UserRound />}
        {assignee(team, t)}
      </div>
    </a>
  )
}
function EmptyProjectLinks({ team }: { team: Team }) {
  const { project } = team
  return (
    <div className="inline wrap">
      <a href={'#/p/' + project.id + '/agents'}>加入我的 Agent</a>
      {project.project_type === 'collaborative' &&
        project.role !== 'member' &&
        !project.controls.recovery && <a href={'#/p/' + project.id + '/team/invite'}>邀请同事</a>}
    </div>
  )
}
export function Board({ team, base, create }: View) {
  const key = 'board/' + team.me.id + '/' + team.project.membership_id
  const [list, view] = useState(sessionStorage.getItem(key) === 'list')
  const [filter, select] = useState(sessionStorage.getItem(key + '/stage') || 'open')
  const [executor, assign] = useState(sessionStorage.getItem(key + '/who') || '')
  const [query, search] = useState(sessionStorage.getItem(key + '/q') || '')
  useEffect(() => {
    for (const [name, value] of [
      ['', list ? 'list' : 'board'],
      ['/stage', filter],
      ['/who', executor],
      ['/q', query],
    ])
      sessionStorage.setItem(key + name, value)
  }, [key, list, filter, executor, query])
  const people = new Map(
    team.tasks.map((t) => [t.assignee_agent_id || t.assignee_user_id!, assignee(team, t)]),
  )
  const cancelledOnly =
    filter === 'open' &&
    !query.trim() &&
    !executor &&
    team.tasks.length > 0 &&
    team.tasks.every((t) => t.stage === 'cancelled')
  const items = team.tasks.filter(
    (t) =>
      (filter === 'open' ? t.stage !== 'cancelled' : filter === 'all' || t.stage === filter) &&
      (!executor ||
        executor === t.assignee_agent_id ||
        executor === t.assignee_user_id ||
        (executor === 'owner' && t.owner_id === team.me.id) ||
        (executor === 'agents' && !!t.assignee_agent_id) ||
        (executor === 'mine' && team.agents.some((a) => a.id === t.assignee_agent_id))) &&
      (taskCode(team, t) + ' ' + t.title + ' ' + t.goal + ' ' + assignee(team, t) + ' ' + person(team, null, t.owner_id))
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  return (
    <>
      <div className="toolbar">
        <div className="segment" aria-label="任务视图">
          <button aria-pressed={!list} onClick={() => view(false)}>
            <Columns3 />
            看板
          </button>
          <button aria-pressed={list} onClick={() => view(true)}>
            <List />
            列表
          </button>
        </div>
        <label className="search">
          <Search />
          <input
            type="search"
            placeholder="搜索编号、标题或目标"
            aria-label="搜索任务"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <select aria-label="筛选执行者" value={executor} onChange={(e) => assign(e.target.value)}>
          <option value="">全部执行者</option>
          <option value="owner">我负责的</option>
          <option value="agents">Agent 执行</option>
          <option value="mine">我的 Agent 执行</option>
          {!!executor && !['owner', 'agents', 'mine'].includes(executor) && !people.has(executor) && (
            <option value={executor}>原执行者</option>
          )}
          {Array.from(people).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <select aria-label="筛选任务" value={filter} onChange={(e) => select(e.target.value)}>
          <option value="open">常规阶段</option>
          <option value="all">所有阶段</option>
          {Object.entries(labels).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <StartCollaboration team={team} />
        <button className="primary" onClick={() => create()}>
          <Plus />
          新建任务
        </button>
      </div>
      {!items.length ? (
        <div className="empty">
          <GitBranch />
          <strong>
            {cancelledOnly ? '全部任务已取消' : team.tasks.length ? '没有符合条件的任务' : '暂无任务'}
          </strong>
          {cancelledOnly ? (
            <button onClick={() => select('cancelled')}>查看已取消（{team.tasks.length}）</button>
          ) : team.tasks.length ? (
            <button
              onClick={() => {
                search('')
                assign('')
                select('open')
              }}
            >
              重置筛选
            </button>
          ) : (
            <EmptyProjectLinks team={team} />
          )}
        </div>
      ) : list ? (
        <div className="panel tasklist">
          <div className="task-row table-head">
            <span>编号</span>
            <span>任务与依赖</span>
            <span>执行者</span>
            <span>状态</span>
            <span>更新时间</span>
          </div>
          {items.map((t) => (
            <a key={t.id} href={to(base, t)} className="task-row">
              <small>{taskCode(team, t)}</small>
              <strong>
                {t.title}
                <Kind team={team} t={t} />
                <Blockers team={team} t={t} />
              </strong>
              <span>{assignee(team, t)}</span>
              <Status t={t} />
              <small>{localTime(t.updated_at)}</small>
              <ChevronRight />
            </a>
          ))}
        </div>
      ) : (
        <div className="board">
          {columns.map(({ name, style }, n) => {
            const group = items.filter((t) => column(t) === n)
            if (!group.length && (n === 4 || !['open', 'all'].includes(filter))) return null
            return (
              <div className="lane" key={name}>
                <h2>
                  <span className={'stage ' + style}>{name}</span>
                  <small>{group.length}</small>
                </h2>
                {group.length ? (
                  group.map((t) => <Card key={t.id} t={t} team={team} base={base} />)
                ) : (
                  <div className="lane-empty">暂无任务</div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}

export function Reassign({ team, t, close }: { t: Detail; team: Team; close: () => void }) {
  return (
    <Dialog title={'改派 ' + taskCode(team, t)} close={close}>
      <Form
        label="确认改派"
        submit={async (f) => {
          const [type, id] = field(f, 'executor').split('/')
          try {
            await post(
              team.path + '/tasks/' + t.id + '/reassign',
              {
                [type === 'agent' ? 'assignee_agent_id' : 'assignee_user_id']: id,
                reason: field(f, 'reason'),
                dispatch: f.has('dispatch'),
              },
              t.version,
            )
            close()
          } finally {
            team.refresh()
          }
        }}
      >
        <p>{t.title}</p>
        <div className="warning">
          <ArrowRightLeft />
          原执行者 {assignee(team, t)} 将失去提交权。尚未发出的任务可直接改派，已发出的任务需先核实停工。
          保留已有 {t.deliveries.length} 轮交付。
        </div>
        <Executor team={team} current={t} />
        <label>
          改派原因
          <textarea name="reason" maxLength={2000} placeholder="说明需要接手的工作（可选）" />
        </label>
        <small>新执行者将收到目标和已验收的依赖结果。旧会话和材料授权不会转交。需要材料时，请先取消下方派发，再在任务详情重新授权。</small>
        <label className="check">
          <input type="checkbox" name="dispatch" defaultChecked />
          改派后派发，设备离线时排队
        </label>
      </Form>
    </Dialog>
  )
}
export function HandOff({team, t}: {team:Team; t:Detail}) {
  const [open, show] = useState(false)
  if (team.me.id !== t.assignee_user_id || team.project.controls.recovery ||
    !['todo','queued','in_progress'].includes(t.stage) || t.active_operations) return null
  const agents = team.participants.filter(a =>
    a.owner_id === team.me.id && a.mode === 'connector' && a.paired && a.accepting_tasks)
  return <>
    <button onClick={()=>show(true)}>交给我的 Agent</button>
    {open && (
      <Dialog title="交给我的 Agent" close={()=>show(false)}>
        <p>任务仍由 {person(team,null,t.owner_id)} 负责和验收。Agent 只会收到任务要求和已验收的依赖结果。</p>
        {!agents.length ? (
          <p>尚无可接单的个人 Agent。请在<a href={'#/p/'+team.project.id+'/agents'}>项目 Agent</a> 中授权或恢复接单。</p>
        ) : (
          <Form label="确认交接" submit={async (f)=>{
            try {
              await post(team.path+'/tasks/'+t.id+'/handoff',{
                agent_id:field(f,'agent'),
                stop_note:field(f,'stop_note') || undefined,
              },t.version)
              show(false)
            } finally {
              team.refresh()
            }
          }}>
            <label>
              已授权的个人 Agent
              <select required name="agent" defaultValue="">
                <option value="" disabled>选择接手的 Agent</option>
                {agents.map(a=><option key={a.id} value={a.id}>
                  {agentLabel(a,team.participants)}{a.status==='offline'?' · 离线，等待上线':''}
                </option>)}
              </select>
            </label>
            {t.stage==='in_progress' && <label>
              确认本人已停止执行
              <textarea required name="stop_note" maxLength={16000} placeholder="说明已停止的工作及遗留事项" />
            </label>}
          </Form>
        )}
      </Dialog>
    )}
  </>
}
const acceptsSerial = (task: Task) => ['todo', 'queued'].includes(task.stage)
function LinkForm({ team, t, close }: { team: Team; t: Task; close: () => void }) {
  const [target, choose] = useState(t.id),
    [source, setSource] = useState('')
  const [relation, setRelation] = useState<Dependency['dep_type']>(
    acceptsSerial(t) ? 'serial' : 'parallel',
  )
  const [preview, show] = useState<Detail>(),
    [error, fail] = useState('')
  const targets = team.tasks.filter((x) => canManage(team, x))
  const consumer = targets.find((x) => x.id === target)
  const fixed = !consumer || !acceptsSerial(consumer)
  const candidates = team.tasks.filter(
    (x) =>
      !x.collaboration_root &&
      x.id !== target &&
      !['cancelled', 'cancelling'].includes(x.stage) &&
      !consumer?.dependencies?.some((e) => e.upstream_task_id === x.id),
  )
  const upstream = lookup(team, source)
  const cannotAdopt = !!upstream && (!!upstream.parent_task_id || !canManage(team, upstream))
  const invalidRelation =
    (relation === 'serial' && fixed) || (relation === 'parent_child' && cannotAdopt)
  const unavailable =
    !!source &&
    (!candidates.some((x) => x.id === source) ||
      (preview?.id === source && ['cancelled', 'cancelling'].includes(preview.stage)))
  const blocked =
    !consumer || invalidRelation || unavailable || !!error || !source || preview?.id !== source
  useEffect(() => {
    let active = true
    show(undefined)
    fail('')
    if (source)
      request<Detail>(team.path + '/tasks/' + source)
        .then((data) => {
          if (active) show(data)
        })
        .catch((e) => {
          if (active) fail(e.message)
        })
    return () => {
      active = false
    }
  }, [source, team.path, upstream?.version])
  const approved =
    preview?.id === source ? preview.deliveries.find((d) => d.review_decision === 'approved') : null
  return (
    <Dialog title="建立依赖" close={close}>
      <Form
        label="确认建立"
        disableSubmit={blocked}
        submit={async () => {
          if (blocked) throw new RequestError(409, 'stale_version')
          try {
            await post(
              team.path + '/tasks/' + target + '/dependencies',
              { upstream_task_id: source, dep_type: relation },
              consumer.version,
            )
            close()
          } finally {
            team.refresh()
          }
        }}
      >
        <label>
          接收结果的任务
          <select
            name="target"
            value={target}
            onChange={(e) => {
              const next = targets.find((x) => x.id === e.target.value)
              if (!next) return
              choose(next.id)
              setRelation(acceptsSerial(next) ? 'serial' : 'parallel')
              setSource('')
            }}
          >
            {!consumer && (
              <option value={target} disabled>
                原接收任务已不可用，请重新选择
              </option>
            )}
            {targets.map((x) => (
              <option value={x.id} key={x.id}>
                {taskCode(team, x)} · {x.title}
              </option>
            ))}
          </select>
        </label>
        <label>
          上游任务
          <select
            name="source"
            disabled={!consumer}
            required
            value={source}
            onChange={(e) => setSource(e.target.value)}
          >
            <option disabled value="">
              {candidates.length ? '选择提供结果的任务' : '暂无可关联任务'}
            </option>
            {unavailable && (
              <option value={source} disabled>
                原上游已不可用，请重新选择
              </option>
            )}
            {candidates
              .filter((x) => !unavailable || x.id !== source)
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {taskCode(team, x)} · {x.title} · {labels[x.stage]}
                </option>
              ))}
          </select>
        </label>
        <label>
          依赖类型
          <select
            name="dep_type"
            disabled={!consumer}
            value={relation}
            onChange={(e) => setRelation(e.target.value as Dependency['dep_type'])}
          >
            <option value="serial" disabled={fixed}>
              串行 · 等上游通过后开工
            </option>
            <option value="parallel">并行 · 通过后汇合</option>
            <option value="parent_child" disabled={cannotAdopt}>
              父子 · 将上游设为专属子任务
            </option>
          </select>
        </label>
        <div className="notice">
          {consumer && <strong>交接给 {assignee(team, consumer)}</strong>}
          <p>仅传已验收摘要与对应轮次的证据索引。会话、留言和目录权限不随依赖转移。</p>
          {!consumer ? (
            <small role="alert">原接收任务已不可用，请重新选择接收结果的任务。</small>
          ) : unavailable ? (
            <small role="alert">原上游已取消或不可用，请更换任务。</small>
          ) : invalidRelation ? (
            <small role="alert">当前任务不再支持这种依赖，请重新选择依赖类型。</small>
          ) : approved ? (
            <>
              <small>
                第 {approved.round} 轮 · {approved.summary}
              </small>
              {approved.evidence_manifest_json.map((file, i) => (
                <small key={i}>
                  {file.name} · SHA-256 {file.sha256.slice(0, 12)}
                </small>
              ))}
            </>
          ) : (
            source && <small>{preview ? '尚无通过验收的成果，将等待回传。' : '正在核对上游交付…'}</small>
          )}
        </div>
        <ErrorLine message={error} />
      </Form>
    </Dialog>
  )
}

export function Relations({ team, t, base }: { team: Team; t: Detail; base: string }) {
  const [editing, set] = useState(false)
  const { run, error, busy } = useAction()
  const edges = [...(t.dependencies ?? []), ...t.downstream]
  return (
    <section className="relations">
      <div className="row">
        <h2>
          协作关系 <small>{edges.length}</small>
        </h2>
        {canManage(team, t) && team.tasks.length > 1 && (
          <button onClick={() => set(true)}>
            <Link2 />
            建立依赖
          </button>
        )}
      </div>
      {!edges.length && <small>还没有关联任务</small>}
      {edges.map((edge) => {
        const incoming = edge.downstream_task_id === t.id
        const other = lookup(team, incoming ? edge.upstream_task_id : edge.downstream_task_id)
        if (!other) return null
        const label =
          edge.dep_type === 'parent_child'
            ? incoming
              ? '子任务'
              : '父任务'
            : (incoming ? '上游 · ' : '下游 · ') + relations[edge.dep_type]
        return (
          <div className="inline" key={edge.id}>
            <a href={to(base, other)}>
              <small>
                {label}　{taskCode(team, other)}
              </small>
              <strong>{other.title}</strong>
              <Status t={other} />
            </a>
            {canManage(team, t) &&
              incoming &&
              (edge.dep_type !== 'serial' || ['todo', 'queued'].includes(t.stage)) && (
                <button
                  className="icon"
                  aria-label={'解除依赖 ' + taskCode(team, other)}
                  disabled={busy}
                  onClick={async () => {
                    if (
                      await confirmAction(
                        '解除 ' +
                          taskCode(team, other) +
                          ' 后，本任务将不再等待这份结果，可能立即开工。保留两项任务与历史交付。',
                      )
                    )
                      void run(async () => {
                        try {
                          await request(
                            team.path + '/tasks/' + t.id + '/dependencies',
                            'DELETE',
                            { upstream_task_id: other.id, dep_type: edge.dep_type },
                            t.version,
                          )
                        } finally {
                          team.refresh()
                        }
                      })
                  }}
                >
                  <Unlink />
                </button>
              )}
          </div>
        )
      })}
      {t.handoff.length > 0 && (
        <details>
          <summary>已验收的交接结果 · {t.handoff.length}</summary>
          {t.handoff.map((input) => (
            <div className="handoff" key={input.task_id}>
              <a className="text-link" href={'#' + base + '/' + input.task_id}>
                {taskCode(team, input)} · 第 {input.round} 轮
              </a>
              <p>{input.summary}</p>
              {input.evidence.map((file, i) => (
                <small key={i}>
                  {file.name} · {file.sha256.slice(0, 12)}
                </small>
              ))}
            </div>
          ))}
        </details>
      )}
      <ErrorLine message={error} />
      {editing && <LinkForm team={team} t={t} close={() => set(false)} />}
    </section>
  )
}

// Rank the connected component by result flow. Disconnected tasks stay selectable.
function layout(tasks: Task[], focus: Task) {
  const edges = tasks.flatMap((t) => t.dependencies ?? [])
  const ids = new Set([focus.id])
  for (const node of ids)
    for (const e of edges) {
      if (node === e.downstream_task_id) ids.add(e.upstream_task_id)
      if (node === e.upstream_task_id) ids.add(e.downstream_task_id)
    }
  const remaining = tasks.filter((t) => ids.has(t.id)).reverse()
  const layers: Task[][] = []
  const done = new Set<string>()
  while (remaining.length) {
    const layer = remaining.filter((t) => !t.dependencies?.some((e) => !done.has(e.upstream_task_id)))
    if (!layer.length) break
    layers.push(layer)
    for (const node of layer) {
      done.add(node.id)
      remaining.splice(remaining.indexOf(node), 1)
    }
  }
  return { layers, links: edges.filter((e) => ids.has(e.downstream_task_id)) }
}

function CanvasViewport({ children }: { children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const extent = useRef<HTMLDivElement>(null)
  const [size, measure] = useState({ width: 0, height: 0, available: 0 })
  const [zoom, setZoom] = useState<number | 'fit'>(1)
  const fit = size.height ? Math.min(1, size.available / size.height) : 1
  const scale = zoom === 'fit' ? fit : zoom
  const origin = useRef<{ x: number; y: number; left: number; top: number } | undefined>(undefined)
  const gestureScale = useRef(1)
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | undefined>(
    undefined,
  )
  useLayoutEffect(() => {
    const frame = viewport.current!,
      paper = stage.current!
    const read = () => {
      const width = frame.clientWidth,
        height = paper.offsetHeight,
        available = frame.clientHeight
      measure((old) =>
        old.width === width && old.height === height && old.available === available
          ? old
          : { width, height, available },
      )
    }
    const resize = new ResizeObserver(read)
    resize.observe(frame)
    resize.observe(paper)
    read()
    return () => resize.disconnect()
  }, [])

  function zoomAt(factor: number, clientX?: number, clientY?: number) {
    const frame = viewport.current!,
      bounds = frame.getBoundingClientRect()
    const left = clientX === undefined ? frame.clientWidth / 2 : clientX - bounds.left
    const top = clientY === undefined ? frame.clientHeight / 2 : clientY - bounds.top
    const paper = stage.current!.getBoundingClientRect()
    origin.current = {
      x: (left + bounds.left - paper.left) / scale,
      y: (top + bounds.top - paper.top) / scale,
      left,
      top,
    }
    setZoom(Math.max(Math.min(fit, 0.25), Math.min(3, scale * factor)))
  }
  useLayoutEffect(() => {
    const frame = viewport.current!
    const anchor = origin.current
    if (anchor) {
      const paper = stage.current!.getBoundingClientRect()
      const bounds = frame.getBoundingClientRect()
      frame.scrollLeft += paper.left - bounds.left + anchor.x * scale - anchor.left
      frame.scrollTop += paper.top - bounds.top + anchor.y * scale - anchor.top
      origin.current = undefined
    }
  }, [scale])
  useLayoutEffect(() => {
    const frame = viewport.current!
    function wheel(event: WheelEvent) {
      // Trackpad pinch arrives as Ctrl+wheel in Chromium. Plain wheel keeps native scrolling.
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 16)
      zoomAt(Math.exp(-Math.max(-80, Math.min(80, delta)) * 0.006), event.clientX, event.clientY)
    }
    // WebKit emits cumulative gesture scales instead.
    const begin = (e: Event) => {
      e.preventDefault()
      gestureScale.current = 1
    }
    const pinch = (e: Event) => {
      e.preventDefault()
      const gesture = e as MouseEvent & { scale: number }
      if (gesture.scale > 0) {
        zoomAt(gesture.scale / gestureScale.current, gesture.clientX, gesture.clientY)
        gestureScale.current = gesture.scale
      }
    }
    frame.addEventListener('wheel', wheel, { passive: false })
    frame.addEventListener('gesturestart', begin)
    frame.addEventListener('gesturechange', pinch)
    return () => {
      frame.removeEventListener('wheel', wheel)
      frame.removeEventListener('gesturestart', begin)
      frame.removeEventListener('gesturechange', pinch)
    }
  }, [scale, fit])
  function reset(value: 'fit' | 1) {
    origin.current = undefined
    extent.current!.style.padding = ''
    viewport.current?.scrollTo(0, 0)
    setZoom(value)
  }
  return (
    <>
      <div className="legend">
        {Object.entries(relations).map(([key, name]) => (
          <span key={key}>
            <i className={key} />
            {name}
          </span>
        ))}
        <div className="canvas-zoom inline" role="group" aria-label="缩放画布">
          <button
            aria-label="缩小画布"
            disabled={scale <= Math.min(fit, 0.25)}
            onClick={() => zoomAt(1 / 1.2)}
          >
            <Minus />
          </button>
          <button aria-label="还原到 100%" onClick={() => reset(1)}>
            {Math.round(scale * 100) || '<1'}%
          </button>
          <button aria-label="放大画布" disabled={scale >= 3} onClick={() => zoomAt(1.2)}>
            <Plus />
          </button>
          <button aria-pressed={zoom === 'fit'} onClick={() => reset('fit')}>
            <Scan />
            适应画布
          </button>
        </div>
      </div>
      <div
        className="canvas-viewport"
        ref={viewport}
        role="region"
        aria-label="任务关系图"
        tabIndex={0}
        onPointerDown={(e) => {
          if (
            e.button !== 0 ||
            e.pointerType === 'touch' ||
            (e.target as Element).closest('a,button,input,select')
          )
            return
          const v = e.currentTarget,
            bounds = v.getBoundingClientRect()
          if (e.clientX >= bounds.left + v.clientWidth || e.clientY >= bounds.top + v.clientHeight)
            return
          e.preventDefault()
          v.setPointerCapture(e.pointerId)
          drag.current = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            left: v.scrollLeft,
            top: v.scrollTop,
          }
        }}
        onPointerMove={(e) => {
          const p = drag.current
          if (p?.id !== e.pointerId) return
          const v = e.currentTarget,
            box = extent.current!
          if (!box.style.padding && (p.x !== e.clientX || p.y !== e.clientY)) {
            // Reserve travel only after a real drag, even for a graph smaller
            // than the viewport. Until then a small graph never traps scrolling.
            const before = stage.current!.getBoundingClientRect()
            const x = v.clientWidth / 3 + Math.max(0, v.clientWidth - before.width) / 2
            const y = v.clientHeight / 3
            box.style.padding =
              y + 'px ' + x + 'px ' + (y + Math.max(0, v.clientHeight - before.height)) + 'px'
            const after = stage.current!.getBoundingClientRect()
            p.left += after.left - before.left
            p.top += after.top - before.top
            setZoom(scale)
          }
          v.scrollTo(p.left + p.x - e.clientX, p.top + p.y - e.clientY)
        }}
        onLostPointerCapture={() => {
          drag.current = undefined
        }}
      >
        <div
          className="canvas-extent"
          ref={extent}
          style={{ width: size.width * scale, height: size.height * scale }}
        >
          <div
            ref={stage}
            style={{
              width: size.width || '100%',
              transformOrigin: '0 0',
              transform: 'scale(' + scale + ')',
            }}
          >
            {children}
          </div>
        </div>
      </div>
    </>
  )
}

function Diagram({ team, focus, base }: { team: Team; focus: Task; base: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const { layers, links } = layout(team.tasks, focus)
  const [paths, draw] = useState<{ edge: Dependency; d: string }[]>([])
  useLayoutEffect(() => {
    const root = ref.current!
    const redraw = () => {
      const nodes = new Map(
        Array.from(root.querySelectorAll<HTMLElement>('[data-node]')).map((el) => [
          el.dataset.node!,
          el,
        ]),
      )
      // The diagram is the positioned ancestor. Offsets stay in unscaled SVG units.
      const width = root.offsetWidth
      const lines = links.flatMap((edge, i) => {
        const a = nodes.get(edge.upstream_task_id),
          b = nodes.get(edge.downstream_task_id)
        if (!a || !b) return []
        const x = a.offsetLeft + a.offsetWidth / 2,
          y = a.offsetTop + a.offsetHeight,
          end = b.offsetLeft + b.offsetWidth / 2,
          bottom = b.offsetTop - 6
        const mid = (bottom + y) / 2
        // Routes that skip a rank run through the gutters instead of through
        // another card. Separate the outgoing and incoming ports on fan-in.
        const left = width < 480 ? edge.dep_type === 'serial' : x < width / 2
        const rail = left ? 9 + (i % 3) * 5 : width - 9 - (i % 3) * 5
        const port = left ? -1 : 1
        const path =
          bottom - y > 110
            ? 'M ' +
              (x + port * 26) +
              ' ' +
              y +
              ' v 11 H ' +
              rail +
              ' V ' +
              (bottom - 9) +
              ' H ' +
              (end + port * (30 + 9 * (i % 3))) +
              ' V ' +
              bottom
            : 'M ' +
              x +
              ' ' +
              y +
              ' C ' +
              x +
              ' ' +
              mid +
              ' ' +
              end +
              ' ' +
              mid +
              ' ' +
              end +
              ' ' +
              bottom
        return [{ edge, d: path }]
      })
      draw(lines)
    }
    const observer = new ResizeObserver(redraw)
    observer.observe(root)
    root.querySelectorAll('[data-node]').forEach((node) => observer.observe(node))
    redraw()
    return () => observer.disconnect()
  }, [team.tasks, focus.id])
  return (
    <div ref={ref} className="diagram">
      <svg className="wires" aria-label="结果回传方向">
        <defs>
          {Object.keys(relations).map((k) => (
            <marker
              id={'arrow-' + k}
              key={k}
              markerWidth="7"
              markerHeight="7"
              refX="4"
              refY="3.5"
              orient="auto"
            >
              <path className={k} d="M0 0 L5 3.5 L0 7 Z" />
            </marker>
          ))}
        </defs>
        {paths.map(({ edge, d }) => (
          <path
            key={edge.id}
            data-edge={edge.dep_type}
            className={edge.dep_type}
            d={d}
            markerEnd={'url(#arrow-' + edge.dep_type + ')'}
          />
        ))}
      </svg>
      {layers.map((layer) => (
        <div className="layer" key={layer[0].id}>
          {layer.map((node) => (
            <div className={node.id === focus.id ? 'focus' : ''} key={node.id}>
              <Card base={base} t={node} team={team} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
export function Canvas({ team, base, create, initial }: View & { initial?: string }) {
  const [id, select] = useState(initial ?? '')
  const [editing, set] = useState(false)
  const focus =
    lookup(team, id) ??
    [...team.tasks].sort((a, b) => (b.dependencies?.length || 0) - (a.dependencies?.length || 0))[0]
  if (!focus)
    return (
      <div className="empty">
        <GitBranch />
        <strong>从第一项任务开始协作</strong>
        <StartCollaboration team={team} />
        <button className="primary" onClick={() => create()}>
          新建任务
        </button>
        <EmptyProjectLinks team={team} />
      </div>
    )
  const inputs = focus.dependencies ?? []
  const complete = inputs.filter((e) => lookup(team, e.upstream_task_id)?.stage === 'done').length
  const target = canManage(team, focus) ? focus : team.tasks.find((t) => canManage(team, t))
  return (
    <>
      <div className="toolbar canvas-tools">
        <select aria-label="画布任务" value={focus.id} onChange={(e) => select(e.target.value)}>
          {team.tasks.map((t) => (
            <option key={t.id} value={t.id}>
              {taskCode(team, t)} · {t.title}
            </option>
          ))}
        </select>
        {target && team.tasks.length > 1 && (
          <button onClick={() => set(true)}>
            <Link2 />
            建立依赖
          </button>
        )}
        {canManage(team, focus) && (
          <button onClick={() => create(focus)}>
            <Plus />
            新建子任务
          </button>
        )}
        <StartCollaboration team={team} />
        <button className="primary" onClick={() => create()}>
          <Plus />
          新建任务
        </button>
      </div>
      <div className="flow-panel panel">
        <CanvasViewport key={team.project.membership_id + '/' + focus.id}>
          <Diagram team={team} base={base} focus={focus} />
        </CanvasViewport>
        <div className="join-state">
          <GitMerge />
          <div>
            <strong>
              {taskCode(team, focus)} ·{' '}
              {inputs.length ? complete + ' / ' + inputs.length + ' 项上游已验收' : '尚无上游'}
            </strong>
            <Blockers team={team} t={focus} />
            {inputs.map((edge) => {
              const source = lookup(team, edge.upstream_task_id)
              return (
                source && (
                  <a key={edge.id} href={to(base, source)}>
                    {relations[edge.dep_type]}　{taskCode(team, source)} · {source.title} ·{' '}
                    {labels[source.stage]}
                  </a>
                )
              )
            })}
          </div>
        </div>
      </div>
      {editing && target && <LinkForm team={team} t={target} close={() => set(false)} />}
    </>
  )
}
