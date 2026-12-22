import { useEffect, useState } from 'react'
import type {
  Task,
  TaskMaterialCatalog,
  TaskMaterialChoice,
  TaskMaterialConsent,
  TaskMaterialOrigin,
  TaskMaterialState,
} from '@linker/contracts'
import { ErrorLine, field, post, request, useAction, type Team } from './common'
import { Executor, person } from './flow'
import './task-materials.css'

type Source = { team: Team; origin: TaskMaterialOrigin; message: string; version: number }
function scope(item: TaskMaterialChoice) {
  const a = item.selection
  if (!a) return item.detached ? '仅已发布的裁剪图' : item.image ? '整张图片' : '提取全文'
  if (a.type === 'xlsx') return '仅 ' + a.sheet + ' · ' + a.cell + ' 的值和坐标'
  if (a.type === 'text')
    return '仅选文「' + a.quote.slice(0, 60) + (a.quote.length > 60 ? '…' : '') + '」'
  if (a.type === 'image' || (a.type === 'pdf' && a.rect)) {
    const { x, y, w, h } = a.rect!
    const pct = (v: number) => Number((100 * v).toFixed(1)) + '%'
    const page = a.type === 'pdf' ? '第 ' + a.page + ' 页' : ''
    return `仅${page}框选区域 · 横向 ${pct(x)}–${pct(x + w)}，纵向 ${pct(y)}–${pct(y + h)}`
  }
  return '仅第 ' + a.page + ' 页图片'
}
function useCatalog({ team, origin, message, version }: Source) {
  const [catalog, set] = useState<TaskMaterialCatalog>()
  const [error, fail] = useState('')
  useEffect(() => {
    let current = true
    set(undefined)
    fail('')
    void request<TaskMaterialCatalog>(team.path + '/task-materials/' + origin + '/' + message)
      .then((data) => {
        if (!current) return
        if (data.version !== version) fail('原讨论已更新，请重新打开后再授权。')
        else set(data)
      })
      .catch((e) => {
        if (current) fail(e.message)
      })
    return () => {
      current = false
    }
  }, [team.path, team.project.membership_id, origin, message, version])
  return { catalog, error }
}

function Picker({
  team,
  origin,
  catalog,
  agent,
  change,
}: {
  team: Team
  origin: TaskMaterialOrigin
  catalog: TaskMaterialCatalog
  agent?: string
  change?: (value?: TaskMaterialConsent) => void
}) {
  const [selected, set] = useState<string[]>([])
  const recipient = catalog.recipients.find((r) => r.agent_id === agent)
  if (!catalog.items.length) return null
  const consent = (keys: string[]) =>
    recipient && keys.length
      ? {
          agent_id: recipient.agent_id,
          recipient_binding: recipient.recipient_binding,
          keys,
          version: catalog.version,
        }
      : undefined
  return (
    <section className="task-materials" aria-label="任务模型材料">
      <strong>模型材料 · 已选 {selected.length} 件</strong>
      <small>
        {agent
          ? '本次执行者 · ' + person(team, agent)
          : '选择项目 Agent 后可逐件授权。指派给成员时不发送模型材料。'}
      </small>
      {agent && !recipient && (
        <small className="warning">
          {origin === 'chat' ? '需使用发消息前已入群的 Agent，原消息须对当前成员可见。' : ''}请确认
          Connector 已升级。
        </small>
      )}
      <div className="task-material-list">
        {catalog.items.map((item) => {
          const checked = selected.includes(item.key)
          const disabled =
            item.disabled ||
            (item.image && recipient && !recipient.images ? '当前模型不支持图片' : undefined)
          return (
            <label key={item.key}>
              <input
                type="checkbox"
                checked={checked}
                disabled={!recipient || !!disabled || (!checked && selected.length === 8)}
                onChange={(e) => {
                  const keys = selected.filter(
                    (k) => !catalog.items.some((i) => i.key === k && i.source === item.source),
                  )
                  if (e.target.checked) keys.push(item.key)
                  set(keys)
                  change?.(consent(keys))
                }}
              />
              <span>
                {scope(item)}
                <small title={item.sha256}>
                  {item.name} · {item.sha256.slice(0, 10)}
                  {disabled ? ' · ' + disabled : ''}
                </small>
              </span>
            </label>
          )
        })}
      </div>
      {consent(selected) && (
        <input type="hidden" name="task_materials" value={JSON.stringify(consent(selected))} />
      )}
      <small>
        {selected.length
          ? '执行者仅收到任务要求和勾选内容。此次授权限下一轮，改派、重跑和恢复需重新授权。'
          : '未勾选时，不把讨论附件或选区交给模型。'}
      </small>
    </section>
  )
}
export function materialFields(form: FormData) {
  const value = field(form, 'task_materials')
  return value ? { task_materials: JSON.parse(value) as TaskMaterialConsent } : {}
}
export function TransferExecutor(source: Source) {
  const [agent, change] = useState<string>()
  const { catalog, error } = useCatalog(source)
  return (
    <>
      <Executor team={source.team} onAgentChange={change} />
      <ErrorLine message={error} />
      {catalog && (
        <Picker
          key={agent ?? 'member'}
          catalog={catalog}
          agent={agent}
          team={source.team}
          origin={source.origin}
        />
      )}
    </>
  )
}

function Grant({ source, t, state }: { source: Source; t: Task; state: TaskMaterialState }) {
  const { catalog, error } = useCatalog(source)
  const { team } = source
  const { grant } = state
  const action = useAction()
  const [consent, select] = useState<TaskMaterialConsent>()
  const path = team.path + '/tasks/' + t.id + '/materials'
  const save = (body: unknown) =>
    void action.run(async () => {
      await post(path, body, t.version)
      team.refresh()
    })
  const upcoming =
    !t.requires_gpu &&
    !t.requires_code_write &&
    ['todo', 'waiting_answer', 'in_review'].includes(t.stage)
  if (!grant && (!upcoming || !t.assignee_agent_id || !catalog?.items.length)) return null
  return (
    <div className="task-materials">
      {grant && (
        <>
          <strong>
            模型材料 · {person(team, grant.agent_id)} · {grant.count} 件
          </strong>
          <small>
            {grant.active
              ? grant.sent
                ? '执行设备已确认启动。撤销将请求停工，已发送的内容无法收回。'
                : '仅限本轮授权。'
              : '此前授权已结束，下轮不会沿用。'}
          </small>
          {grant.active && upcoming && t.stage !== 'todo' && (
            <small>
              本次答复或打回重跑会新开会话，仅发送本轮指令和已选材料。仅澄清或使用恢复摘要前请先撤销授权。
            </small>
          )}
          {catalog?.items
            .filter((i) => grant.keys.includes(i.key))
            .map((i) => (
              <small key={i.key}>
                {scope(i)} · {i.name} · {i.sha256.slice(0, 10)}
              </small>
            ))}
          {grant.active && (
            <button type="button" disabled={action.busy} onClick={() => save({ revoke: true })}>
              {upcoming ? '撤销材料授权' : '撤销材料并停工'}
            </button>
          )}
        </>
      )}
      {!grant?.active && upcoming && t.assignee_agent_id && catalog && catalog.items.length > 0 && (
        <details>
          <summary>为下次派发选择材料</summary>
          <Picker
            catalog={catalog}
            agent={t.assignee_agent_id}
            team={team}
            origin={source.origin}
            change={select}
          />
          <button
            type="button"
            disabled={action.busy || !consent}
            onClick={() =>
              save({
                origin: source.origin,
                message_id: source.message,
                assignee_agent_id: t.assignee_agent_id,
                task_materials: consent,
              })
            }
          >
            确认材料授权
          </button>
        </details>
      )}
      <ErrorLine message={error || action.error} />
    </div>
  )
}

export function TaskMaterials({ team, t }: { team: Team; t: Task }) {
  const [state, set] = useState<TaskMaterialState>()
  const action = useAction()
  const path = team.path + '/tasks/' + t.id + '/materials'
  useEffect(() => {
    let active = true
    void request<TaskMaterialState>(path)
      .then((data) => {
        if (active) set(data)
      })
      .catch(() => {
        if (active) set(undefined)
      })
    return () => {
      active = false
    }
  }, [path, t.version, team.project.membership_id])
  if (!state) return null
  const { origin, message_id, version, seq, original, grant } = state
  return (
    <>
      {seq && (
        <a className="notice" href={'#/p/' + team.project.id + '/sessions/room/' + seq}>
          返回群聊原消息 · #{seq} · 第 {original ?? version} 版
          {original && version !== original ? '（原消息已修改）' : ''}
        </a>
      )}
      {t.owner_id === team.me.id && origin && message_id && version ? (
        <Grant
          key={t.version}
          source={{ team, origin, message: message_id, version }}
          t={t}
          state={state}
        />
      ) : (
        grant?.active && (
          <div className="task-materials">
            <small>原讨论已不可用。</small>
            <button
              type="button"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await post(path, { revoke: true }, t.version)
                  team.refresh()
                })
              }
            >
              撤销材料授权
            </button>
            <ErrorLine message={action.error} />
          </div>
        )
      )}
    </>
  )
}
