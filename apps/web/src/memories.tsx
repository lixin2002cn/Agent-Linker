import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookOpen, Bookmark, LockKeyhole, MessagesSquare, ListTodo, Plus } from 'lucide-react'
import { Dialog, ErrorLine, Form, localTime, post, request, useAction, type Team } from './common'
import { discussionURL, projectURL } from './inbox'
import './memories.css'

const scopes = {
  project: {
    name: '项目',
    icon: BookOpen,
    hint: '全体项目成员可见，供本项目的 Agent 问答和任务执行参考。',
  },
  room: {
    name: '项目群',
    icon: MessagesSquare,
    hint: '仅保存时有权阅读的群成员可见。全群都能阅读时，保存时已入群且授权未变的 Agent 可用于群聊回答。',
  },
  task: { name: '任务', icon: ListTodo, hint: '项目成员可见，仅用于所选任务的讨论和执行。' },
  private: {
    name: '仅本人',
    icon: LockKeyhole,
    hint: '仅自己可见，供本项目内你与自己 Agent 的私聊使用。',
  },
}
type Scope = keyof typeof scopes
type Entry = {
  id: string
  scope: Scope
  body: string
  enabled: boolean
  version: number
  task_id: string | null
  creator_name: string
  updated_at: string
  source_id: string | null
  source_version: number | null
  source_seq: number | null
  source_author: string | null
  source_preview: string | null
  room_id: string | null
  manageable: boolean
  shared_with_room: boolean | null
}
type Source = { id: string; version: number; body: string | null; seq: number }
const hint = (scope: Scope, sourced: boolean) =>
  scope === 'private' && sourced
    ? '仅自己可见，只在原私聊中使用。不会发送到项目群、其他私聊或任务。'
    : scopes[scope].hint
function taskName(team: Team, id: string) {
  const t = team.tasks.find((t) => t.id === id)
  return t ? team.project.prefix + '-' + t.seq_no + ' ' + t.title : '任务'
}
function editorScopes(team: Team) {
  return (Object.keys(scopes) as Scope[]).filter((s) => {
    if (s === 'room') return team.project.project_type === 'collaborative'
    if (s === 'project') return team.project.role === 'owner'
    if (s === 'task')
      return team.tasks.some((t) => t.owner_id === team.me.id || team.project.role === 'owner')
    return true
  })
}

function Editor({
  team,
  initial,
  source,
  task,
  entry,
  done,
  close,
}: {
  team: Team
  initial: Scope
  source?: Source
  task?: string
  entry?: Entry
  done: () => void
  close: () => void
}) {
  const [scope, setScope] = useState(initial)
  const [body, setBody] = useState(entry?.body ?? source?.body ?? '')
  const [selection, select] = useState('')
  const [enabled, enable] = useState(entry?.enabled ?? true)
  const [taskId, setTask] = useState(task ?? entry?.task_id ?? '')
  const sourced = !!(source || entry?.source_id)
  const options = editorScopes(team)
  const action = entry ? '保存修改' : '保存记忆'
  const { run, busy, error } = useAction()
  return (
    <Dialog title={entry ? '编辑记忆' : source ? '保存为记忆' : '新增记忆'} close={close}>
      <form
        className="memory-editor"
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            const path = team.path + '/memories'
            if (entry) await request(path + '/' + entry.id, 'PATCH', { body, enabled }, entry.version)
            else
              await post(path, {
                membership_id: team.project.membership_id,
                scope,
                body,
                enabled,
                ...(scope === 'task' && { task_id: taskId }),
                ...(source && { source: { id: source.id, version: source.version } }),
              })
            done()
            team.refresh()
          })
        }}
      >
        <fieldset disabled={busy}>
          {source || entry ? (
            <strong>
              {scopes[scope].name}
              {taskId ? ' · ' + taskName(team, taskId) : ''}
              {sourced ? ' · 原消息 #' + (source?.seq ?? entry?.source_seq) : ''}
            </strong>
          ) : (
            <label>
              作用范围
              <select value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
                {options.map((s) => (
                  <option key={s} value={s}>
                    {scopes[s].name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {scope === 'task' && !entry && !source && (
            <label>
              关联任务
              <select required value={taskId} onChange={(e) => setTask(e.target.value)}>
                <option value="">选择任务</option>
                {team.tasks
                  .filter((t) => team.project.role === 'owner' || t.owner_id === team.me.id)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {taskName(team, t.id)}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <p>{hint(scope, sourced)}</p>
          <label>
            记忆内容
            <textarea
              aria-label="记忆内容"
              value={body}
              onChange={(e) => {
                setBody(e.target.value)
                select('')
              }}
              onSelect={(e) => {
                const { selectionStart, selectionEnd, value } = e.currentTarget
                if (source) select(value.slice(selectionStart, selectionEnd))
              }}
              rows={6}
              required
              placeholder={source ? '保留需要的片段或改写成摘要' : '输入下次需要参考的内容'}
            />
          </label>
          {source && (
            <button
              type="button"
              disabled={!selection.trim()}
              onClick={() => {
                setBody(selection)
                select('')
              }}
            >
              仅保留选中的文字
            </button>
          )}
          <div className="row wrap">
            <small>{sourced ? '原消息编辑或删除后，记忆自动失效。' : '只保存文字。'}</small>
            <small className={body.length > 1500 ? 'danger' : ''}>{body.length} / 1500</small>
          </div>
          <label className="check">
            <input type="checkbox" checked={enabled} onChange={(e) => enable(e.target.checked)} />
            允许 Agent 在上述范围内自动参考
          </label>
          {entry?.enabled && <small>修改后，正在使用旧版本的执行将停止。</small>}
          <ErrorLine message={error} />
          <button className="primary" disabled={!body.trim() || body.length > 1500}>
            {busy ? '保存中…' : action}
          </button>
        </fieldset>
      </form>
    </Dialog>
  )
}

export function Remember({
  team,
  scope,
  source,
  task,
}: {
  team: Team
  scope: Exclude<Scope, 'project'>
  source: Source
  task?: string
}) {
  const [open, show] = useState(false)
  const [saved, mark] = useState(false)
  if (!source.body) return null
  return (
    <>
      <button type="button" onClick={() => show(true)}>
        <Bookmark size={14} />
        保存为记忆
      </button>
      {saved && (
        <a className="text-link" href={projectURL(team.project.id, 'memories')}>
          已保存 · 查看记忆
        </a>
      )}
      {open &&
        createPortal(
          <Editor
            team={team}
            source={source}
            initial={scope}
            task={task}
            close={() => show(false)}
            done={() => {
              show(false)
              mark(true)
            }}
          />,
          document.body,
        )}
    </>
  )
}

function sourceLink(team: Team, m: Entry) {
  if (m.scope === 'room') return discussionURL(team.project.id, 'room') + '/' + m.source_seq
  if (m.scope === 'private')
    return discussionURL(team.project.id, 'private') + '/' + m.room_id + '/' + m.source_seq
  return discussionURL(team.project.id, m.task_id!) + '/' + m.source_id
}

export function Memories({ team, revision }: { team: Team; revision: number }) {
  const [list, setList] = useState<Entry[]>()
  const [error, fail] = useState('')
  const [scope, filter] = useState<Scope | 'all'>('all')
  const [query, search] = useState('')
  const [editing, edit] = useState<Entry | 'new'>()
  const [removing, remove] = useState<Entry>()
  const path = team.path + '/memories'
  useEffect(() => {
    let active = true
    void request<Entry[]>(path)
      .then((rows) => {
        if (!active) return
        setList(rows)
        fail('')
        const live = (x: Entry) =>
          rows.some((r) => r.id === x.id && r.version === x.version && r.manageable)
        edit((e) => (e && e !== 'new' && !live(e) ? undefined : e))
        remove((e) => (e && !live(e) ? undefined : e))
      })
      .catch((e) => {
        if (active) {
          setList(undefined)
          edit(undefined)
          remove(undefined)
          fail(e.message)
        }
      })
    return () => {
      active = false
    }
  }, [path, revision])
  const available = editorScopes(team)
  const shown = list?.filter(
    (m) =>
      (scope === 'all' || m.scope === scope) &&
      [m.body, m.creator_name, m.task_id ? taskName(team, m.task_id) : '']
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  return (
    <section className="memories" aria-label="记忆管理">
      <div className="row wrap">
        <h2>记忆</h2>
        <button className="primary" onClick={() => edit('new')}>
          <Plus />
          新增记忆
        </button>
      </div>
      <p>
        Agent 先参考当前范围内最近更新的内容，再补充项目记忆。每次最多 8 条、4,096
        个字符。协作分工和限定材料的任务不自动引用记忆。
      </p>
      <div className="memory-filter">
        <select
          aria-label="筛选作用范围"
          value={scope}
          onChange={(e) => filter(e.target.value as Scope | 'all')}
        >
          <option value="all">全部范围</option>
          {(Object.keys(scopes) as Scope[])
            .filter((s) => s !== 'room' || team.project.project_type === 'collaborative')
            .map((s) => (
              <option value={s} key={s}>
                {scopes[s].name}
              </option>
            ))}
        </select>
        <input
          type="search"
          aria-label="搜索记忆"
          placeholder="搜索内容、任务或保存人"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      </div>
      <ErrorLine message={error} />
      {error && <button onClick={team.refresh}>重试</button>}
      {!list && !error && <p>加载中…</p>}
      {shown?.length === 0 && (
        <div className="empty">
          <Bookmark />
          <strong>{list?.length ? '没有匹配的记忆' : '还没有记忆'}</strong>
          <p>
            {list?.length
              ? '调整范围或关键词再试。'
              : '可手工新增，也可在群聊、私聊或任务会话中选择「保存为记忆」。'}
          </p>
        </div>
      )}
      {shown?.map((m) => {
        const { name, icon: Icon } = scopes[m.scope]
        return (
          <article key={m.id}>
            <div className="row wrap">
              <strong className="inline">
                <Icon />
                {name}
                {m.task_id && ' · ' + taskName(team, m.task_id)}
                {!m.enabled && <small>已暂停引用</small>}
              </strong>
              {m.manageable && (
                <div className="inline">
                  <button onClick={() => edit(m)}>编辑</button>
                  <button className="danger" onClick={() => remove(m)}>
                    删除
                  </button>
                </div>
              )}
            </div>
            <p>{m.body}</p>
            <small>
              {m.shared_with_room === false
                ? '有成员无法查看这段历史，群聊回答暂不使用。'
                : hint(m.scope, !!m.source_id)}
            </small>
            <div className="inline wrap">
              <small>
                {m.creator_name} 保存 · {localTime(m.updated_at)} · 第 {m.version} 版
              </small>
              {m.source_id ? (
                <a className="text-link" href={sourceLink(team, m)}>
                  查看原消息 #{m.source_seq} · 第 {m.source_version} 版
                </a>
              ) : (
                <small>手工新增</small>
              )}
            </div>
            {m.source_id && (
              <details>
                <summary>来源摘录 · {m.source_author}</summary>
                <blockquote>{m.source_preview}</blockquote>
              </details>
            )}
          </article>
        )
      })}
      {editing && (
        <Editor
          team={team}
          entry={editing === 'new' ? undefined : editing}
          initial={
            editing !== 'new'
              ? editing.scope
              : scope !== 'all' && available.includes(scope)
                ? scope
                : 'private'
          }
          close={() => edit(undefined)}
          done={() => {
            edit(undefined)
            filter('all')
            search('')
          }}
        />
      )}
      {removing && (
        <Dialog title="删除这条记忆？" close={() => remove(undefined)}>
          <p>{removing.body}</p>
          <Form
            label="确认删除"
            destructive
            submit={async () => {
              await request(path + '/' + removing.id, 'DELETE', undefined, removing.version)
              remove(undefined)
              team.refresh()
            }}
          >
            <small>原消息保留。正在使用这条记忆的执行将停止，已发送的内容无法收回。</small>
          </Form>
        </Dialog>
      )}
    </section>
  )
}
