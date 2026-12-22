import { useEffect, useRef, useState } from 'react'
import {
  Bot,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  Columns3,
  FileText,
  Files,
  ListTodo,
  MessagesSquare,
  Network,
  Settings2,
  UsersRound,
} from 'lucide-react'
import type {
  FileRef,
  FileThread,
  Project,
  TaskThread,
  RoomSummary,
  PrivateSummary,
} from '@linker/contracts'
import { Avatar, ErrorLine, localTime, request, type Space, type Team } from './common'
import { fileLink } from './file-links'
import { events, labels } from './flow'
import { agentLabel, memberLabel } from './identity-labels'

export const sections = [
  ['tasks', '看板', Columns3],
  ['canvas', '协作画布', Network],
  ['files', '文件工作区', Files],
  ['agents', '项目 Agent', Bot],
  ['team', '团队与权限', UsersRound],
  ['sessions', '项目会话', MessagesSquare],
  ['memories', '记忆', Bookmark],
  ['settings', '项目设置', Settings2],
] as const
export const projectURL = (id: string, tab = 'tasks') => '#/p/' + id + (tab === 'tasks' ? '' : '/' + tab)
export const discussionURL = (p: string, id: string) => projectURL(p, 'sessions') + '/' + id
const titleFor = (p: Project, t: TaskThread) => p.prefix + '-' + t.seq_no + ' ' + t.title
const updateText = (t: TaskThread) =>
  t.preview ||
  ({ message_edited: '已编辑留言', message_deleted: '已删除留言' } as Record<string, string>)[
    t.event_type
  ] ||
  events[t.event_type] ||
  labels[t.stage]

export function useThreads(revision: number, projects: Project[], dirty?: string) {
  const [tasks, setTasks] = useState<TaskThread[]>([])
  const [privateThreads, setPrivate] = useState<PrivateSummary[]>([])
  const [rooms, setRooms] = useState<RoomSummary[]>([])
  const [files, setFiles] = useState<Record<string, FileThread[]>>({})
  const [error, fail] = useState('')
  const [loaded, ready] = useState(false)
  const synced = useRef('')
  const scope = projects.map((p) => [p.id, p.membership_id, +!!p.has_discussions].join('/')).join(',')
  useEffect(() => {
    let active = true
    if (revision < 0) return
    const only = scope === synced.current ? dirty : undefined
    const query = only ? '?project_id=' + only : ''
    const ids = projects.filter((p) => (!only || only === p.id) && p.has_discussions).map((p) => p.id)
    // A superseding event must also cover any project still awaiting a response.
    synced.current = ''
    void Promise.all([
      request<TaskThread[]>('/me/threads' + query),
      request<RoomSummary[]>('/me/rooms' + query),
      request<PrivateSummary[]>('/me/private-threads' + query),
      Promise.allSettled(
        ids.map((p) => request<FileThread[]>('/projects/' + p + '/file-threads?scope=project')),
      ),
    ])
      .then(([threads, groups, personal, discussions]) => {
        if (!active) return
        synced.current = scope
        setTasks((prev) => (only ? [...prev.filter((t) => t.project_id !== only), ...threads] : threads))
        setRooms((prev) => (only ? [...prev.filter((t) => t.project_id !== only), ...groups] : groups))
        setPrivate((prev) =>
          only ? [...prev.filter((t) => t.project_id !== only), ...personal] : personal,
        )
        setFiles((prev) => {
          const next = only ? { ...prev } : {}
          if (only) delete next[only]
          discussions.forEach((item, i) => {
            if (item.status === 'fulfilled') next[ids[i]] = item.value
          })
          return next
        })
        fail(discussions.some((x) => x.status === 'rejected') ? '部分文件讨论暂时无法读取。' : '')
        ready(true)
      })
      .catch((e) => {
        if (!active) return
        setTasks([])
        setRooms([])
        setPrivate([])
        setFiles({})
        fail(e.message)
        ready(true)
      })
    return () => {
      active = false
    }
  }, [revision, scope, dirty])
  const allowed = new Map(projects.map((p) => [p.id, p.membership_id]))
  const visible = tasks.filter((t) => allowed.get(t.project_id) === t.membership_id)
  const groups = rooms.filter((r) => allowed.get(r.project_id) === r.membership_id)
  const personal = privateThreads.filter((r) => allowed.get(r.project_id) === r.membership_id)
  const discussions: Record<string, FileThread[]> = {}
  for (const p of projects)
    discussions[p.id] = (files[p.id] ?? []).filter((f) => f.membership_id === p.membership_id)
  return {
    tasks: visible,
    rooms: groups,
    privateThreads: personal,
    files: discussions,
    error,
    loaded,
    unread:
      visible.filter((t) => t.mine && t.active && t.unread).length +
      personal.filter((r) => r.unread).length +
      groups.filter((r) => !r.muted && r.unread > 0).length +
      projects.reduce(
        (sum, p) => sum + discussions[p.id].filter((f) => f.mine && f.unread_comment).length,
        0,
      ),
  }
}
export type Threads = ReturnType<typeof useThreads>

export function ProjectSwitcher({
  project,
  tab,
  label,
}: {
  project: string
  tab: string
  label: string
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const close = () => {
    setOpen(false)
    trigger.current?.focus()
  }
  useEffect(() => {
    if (!open) return
    const list = menu.current
    const selected = list?.querySelector('a[aria-current]') ?? list?.querySelector('a')
    if (selected instanceof HTMLElement) selected.focus()
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])
  useEffect(() => {
    setOpen(false)
  }, [tab])
  return (
    <div
      className="project-switcher"
      ref={root}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault()
          close()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={'切换项目板块，当前为' + label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? 'project-sections' : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setOpen(true)
          }
        }}
      >
        {label}
        <ChevronDown />
      </button>
      {open && (
        <div
          ref={menu}
          id="project-sections"
          role="menu"
          aria-label="项目板块"
          onKeyDown={(e) => {
            const items = Array.from(e.currentTarget.querySelectorAll('a'))
            const i = items.indexOf(e.target as HTMLAnchorElement)
            if (e.key === ' ') {
              e.preventDefault()
              items[i]?.click()
              return
            }
            const next = {
              Home: 0,
              End: items.length - 1,
              ArrowDown: (i + 1) % items.length,
              ArrowUp: (i + items.length - 1) % items.length,
            }[e.key]
            if (next !== undefined) {
              e.preventDefault()
              items[next]?.focus()
            }
          }}
        >
          {sections.map(([key, name, Icon]) => (
            <a
              key={key}
              href={projectURL(project, key)}
              role="menuitem"
              tabIndex={-1}
              aria-current={tab === key ? 'page' : undefined}
              onClick={close}
            >
              <Icon />
              {name}
              {tab === key && <Check />}
            </a>
          ))}
        </div>
      )}
    </div>
  )
}

function Branch({
  name,
  children,
  start,
  caption,
}: {
  name: string
  children: React.ReactNode
  start: boolean
  caption: React.ReactNode
}) {
  const [open, toggle] = useState(start)
  useEffect(() => {
    if (start) toggle(true)
  }, [start])
  return (
    <div className="branch">
      <div className="branch-head">
        {caption}
        <button
          className="icon"
          aria-label={(open ? '收起' : '展开') + name}
          aria-expanded={open}
          onClick={() => toggle(!open)}
        >
          <ChevronRight />
        </button>
      </div>
      {open && <div className="twigs">{children}</div>}
    </div>
  )
}
function threadRows(p: Project, data: Threads, includeEmpty = true) {
  const tasks = data.tasks.filter((t) => t.project_id === p.id && t.active)
  const files = data.files[p.id] || []
  return [
    ...data.privateThreads
      .filter((r) => r.project_id === p.id)
      .map((r) => ({
        key: r.id,
        time: r.updated_at,
        title: '我的 AI 会话 · ' + r.agent_label,
        to: discussionURL(p.id, 'private') + '/' + r.id,
        ids: [r.agent_id],
        state: '仅本人',
        who: r.agent_label,
        participants: r.agent_label,
        summary: r.preview || '消息已删除',
        mine: true,
        received: false,
        unread: r.unread,
        done: false,
        file: false,
      })),
    ...data.rooms
      .filter((r) => r.project_id === p.id && (includeEmpty || r.updated_at))
      .map((r) => ({
        key: r.id,
        time: r.updated_at || '',
        title: 'Agent 群聊',
        to: discussionURL(p.id, 'room'),
        ids: r.authors.flatMap((a) => a.agent_ids ?? []),
        state: r.muted ? '已静音' : '项目群',
        who: '全体成员',
        participants: r.authors.flatMap((a) => a.labels ?? []).join(' '),
        summary: r.last_body || '还没有发言',
        mine: true,
        received: false,
        unread: !r.muted && r.unread > 0,
        done: false,
        file: false,
      })),
    ...tasks.map((t) => ({
      key: t.id,
      time: t.updated_at,
      title: titleFor(p, t),
      to: discussionURL(p.id, t.id),
      ids: t.agent_ids,
      state: labels[t.stage],
      who: t.creator + ' → ' + t.executor,
      participants: t.participants.join(' '),
      summary: updateText(t),
      mine: t.mine,
      received: t.received,
      unread: t.unread,
      done: ['done', 'cancelled'].includes(t.stage),
      file: false,
    })),
    ...files.map((f) => ({
      key: f.id,
      time: f.updated_at,
      title: f.file_path,
      to: fileLink(p.id, f, f.unread_comment ?? f.id),
      ids: f.agent_ids,
      state: f.resolved ? '已解决' : '文件讨论',
      who: f.author,
      participants: f.participants.join(' '),
      summary: f.body || '原文批注',
      mine: f.mine,
      received: false,
      unread: !!f.unread_comment,
      done: f.resolved,
      file: true,
    })),
  ].sort(
    (a, b) =>
      Number(b.to === discussionURL(p.id, 'room')) - Number(a.to === discussionURL(p.id, 'room')) ||
      (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0),
  )
}
export function ProjectTree({
  projects,
  hash,
  query,
  data,
}: {
  projects: Project[]
  hash: string
  query: string
  data: Threads
}) {
  const [, root, pid, tab = 'tasks', tid] = hash.slice(1).split('/')
  const q = query.trim().toLowerCase()
  return (
    <nav className="projectnav" aria-label="我的项目">
      {projects.map((p) => {
        const active = root === 'p' && pid === p.id
        if (q && root === 'p' && !active) return null
        const tasks = data.tasks.filter((t) => t.project_id === p.id)
        const rows = threadRows(p, data)
        const nameMatch = (p.name + ' ' + p.prefix).toLowerCase().includes(q)
        const matches = rows.filter((t) =>
          (t.title + ' ' + t.who + ' ' + t.summary + ' ' + t.participants).toLowerCase().includes(q),
        )
        const taskMatch = tasks.filter((t) => titleFor(p, t).toLowerCase().includes(q))
        if (!nameMatch && !matches.length && !taskMatch.length) return null
        const taskLink = (t: TaskThread) => (
          <a
            key={t.id}
            href={projectURL(p.id) + '/tasks/' + t.id}
            aria-label={'打开任务 ' + titleFor(p, t)}
            data-tip={titleFor(p, t)}
            className={active && tab === 'tasks' && tid === t.id ? 'selected' : ''}
          >
            <ListTodo />
            <span>{titleFor(p, t)}</span>
          </a>
        )
        const node = (t: TaskThread): React.ReactNode => {
          const kids = tasks.filter((x) => x.parent_task_id === t.id)
          return kids.length ? (
            <Branch
              key={t.id}
              name={t.title}
              caption={taskLink(t)}
              start={active && tab === 'tasks' && kids.some((x) => x.id === tid)}
            >
              {kids.map(node)}
            </Branch>
          ) : (
            taskLink(t)
          )
        }
        const list = rows.filter((t) => !q || nameMatch || matches.includes(t))
        const sessionLink = (t: (typeof rows)[number]) => (
          <a
            key={t.key}
            href={t.to}
            data-tip={t.title}
            aria-label={'会话 ' + t.title}
            className={hash === t.to ? 'selected' : ''}
          >
            {t.file ? <FileText /> : <MessagesSquare />}
            <span>{t.title}</span>
            {t.unread && t.mine && <i className="unread-dot" />}
          </a>
        )
        return (
          <Branch
            key={p.id}
            name={p.name}
            start={active || !!q}
            caption={
              <a href={projectURL(p.id)} data-tip={p.name} className={active ? 'selected' : ''}>
                <Avatar value={p.prefix} />
                <span>{p.name}</span>
              </a>
            }
          >
            {sections.map(([key, label, Icon]) => {
              const selected = active && tab === key
              const link = (
                <a
                  key={key}
                  href={projectURL(p.id, key)}
                  className={selected ? 'selected' : ''}
                  aria-label={p.name + ' · ' + label}
                  aria-current={selected ? 'page' : undefined}
                >
                  <Icon />
                  <span>{label}</span>
                </a>
              )
              if (key === 'tasks' && tasks.length)
                return (
                  <Branch
                    name={label}
                    key={key}
                    caption={link}
                    start={!!(selected && tid) || !!(q && taskMatch.length)}
                  >
                    {q && !nameMatch
                      ? taskMatch.map(taskLink)
                      : tasks.filter((t) => !t.parent_task_id).map(node)}
                  </Branch>
                )
              if (key === 'sessions' && (list.length || !q))
                return (
                  <Branch
                    name={label}
                    key={key}
                    caption={link}
                    start={selected || !!(q && matches.length)}
                  >
                    {list.filter((t) => t.to === discussionURL(p.id, 'room')).map(sessionLink)}
                    {!q && (
                      <a href={discussionURL(p.id, 'private')}>
                        <Bot />
                        我的 AI 会话
                      </a>
                    )}
                    {list.filter((t) => t.to !== discussionURL(p.id, 'room')).map(sessionLink)}
                  </Branch>
                )
              if (key === 'files' && data.files[p.id]?.length) {
                const files = new Map<string, FileThread[]>()
                for (const f of data.files[p.id]) {
                  const url = fileLink(p.id, f)
                  if (!files.has(url)) files.set(url, [])
                  files.get(url)!.push(f)
                }
                return (
                  <Branch name={label} key={key} caption={link} start={selected && !!tid}>
                    {Array.from(files, ([url, items]) => (
                      <Branch
                        name={items[0].file_path}
                        key={url}
                        start={hash.startsWith(url)}
                        caption={
                          <a href={url} data-tip={items[0].file_path}>
                            <FileText />
                            <span>{items[0].file_path}</span>
                          </a>
                        }
                      >
                        {items.map((f) => (
                          <a key={f.id} href={fileLink(p.id, f, f.id)}>
                            <span>{f.body || '原文批注'}</span>
                          </a>
                        ))}
                      </Branch>
                    ))}
                  </Branch>
                )
              }
              return link
            })}
          </Branch>
        )
      })}
    </nav>
  )
}

export function Inbox({
  space,
  data,
  project,
  agent,
}: {
  space: Space
  data: Threads
  project?: Project
  agent?: string
}) {
  const key = 'inbox/' + space.me.id + '/' + (project?.membership_id || 'all') + '/' + (agent || '')
  const [q, search] = useState(sessionStorage.getItem(key + '/q') || '')
  const [filter, change] = useState(sessionStorage.getItem(key + '/filter') || 'all')
  useEffect(() => {
    sessionStorage.setItem(key + '/filter', filter)
    sessionStorage.setItem(key + '/q', q)
  }, [key, q, filter])
  const projects = project ? [project] : space.projects
  const pending = new Set(space.overview?.pending.map((t) => t.id))
  const items = projects
    .map((p) => {
      const rows = threadRows(p, data, !!project).filter(
        (r) =>
          (project || r.mine || pending.has(r.key)) &&
          (!agent || r.ids.includes(agent)) &&
          (
            p.name +
            ' ' +
            p.prefix +
            ' ' +
            r.title +
            ' ' +
            r.who +
            ' ' +
            r.summary +
            ' ' +
            r.participants
          )
            .toLowerCase()
            .includes(q.trim().toLowerCase()) &&
          (filter === 'all' ||
            (filter === 'received' && r.received) ||
            (filter === 'done' && r.done) ||
            (filter === 'unread' && r.unread) ||
            (filter === 'pending' && pending.has(r.key))),
      )
      return { p, rows }
    })
    .filter((group) => group.rows.length)
  return (
    <div className="thread-index">
      {!project && <h1>我的会话{data.unread > 0 && <small> {data.unread} 未读</small>}</h1>}
      <div className="inbox-tools">
        <input
          type="search"
          aria-label="搜索会话"
          placeholder="搜索项目、任务、文件或参与者"
          value={q}
          onChange={(e) => search(e.target.value)}
        />
        {!project && (
          <select
            aria-label="筛选 Agent"
            value={agent || ''}
            onChange={(e) => {
              location.hash = '#/sessions' + (e.target.value ? '/' + e.target.value : '')
            }}
          >
            <option value="">全部 Agent</option>
            {space.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {agentLabel(a, space.agents)}
              </option>
            ))}
          </select>
        )}
        <select aria-label="筛选会话" value={filter} onChange={(e) => change(e.target.value)}>
          <option value="all">全部会话</option>
          <option value="unread">未读</option>
          <option value="received">交给我的</option>
          <option value="pending">等我处理</option>
          <option value="done">已结束</option>
        </select>
        {project && (
          <a href={discussionURL(project.id, 'private')} className="button new-private">
            <Bot />
            我的 AI 会话
          </a>
        )}
      </div>
      <ErrorLine message={data.error} />
      {data.error && <button onClick={space.refresh}>重新加载</button>}
      {items.map(({ p, rows }) => (
        <section key={p.id}>
          <h2>
            <a href={projectURL(p.id, 'sessions')}>
              {p.name} <small>{rows.length}</small>
            </a>
          </h2>
          <div className="panel">
            {rows.map((r) => (
              <a className={r.time ? 'thread-entry' : 'room-entry'} key={r.key} href={r.to}>
                {r.file ? <FileText /> : <MessagesSquare />}
                <div>
                  <strong>{r.title}</strong>
                  <small>
                    {r.who} · {r.summary}
                  </small>
                </div>
                <div>
                  <small>{r.time && localTime(r.time)}</small>
                  <small>{r.state}</small>
                </div>
                {r.unread && <i className="unread-dot" aria-label="未读" />}
              </a>
            ))}
          </div>
        </section>
      ))}
      {!items.length && !data.error && (
        <div className="empty">
          <MessagesSquare />
          {!data.loaded
            ? '正在读取会话…'
            : q || filter !== 'all' || agent
              ? '没有符合条件的会话'
              : '暂无会话'}
        </div>
      )}
    </div>
  )
}

export function MemberHub({
  team,
  data,
  member,
  revision,
}: {
  team: Team
  data: Threads
  member: string
  revision: number
}) {
  const p = team.project
  const person = team.members.find((m) => m.membership_id === member)
  const [shared, store] = useState<(FileRef & { id: string })[]>()
  const [error, fail] = useState('')
  useEffect(() => {
    if (!person) return
    let active = true
    request<(FileRef & { id: string })[]>(team.path + '/members/' + member + '/shared-files')
      .then((files) => {
        if (active) {
          store(files)
          fail('')
        }
      })
      .catch((e) => {
        if (active) {
          store([])
          fail(e.message)
        }
      })
    return () => {
      active = false
    }
  }, [team.path, member, revision, !!person])
  if (!person) return <div className="empty">这位成员已不在项目中。</div>
  const agents = team.participants.filter((a) => a.owner_id === person.id)
  const group = data.rooms.find((r) => r.project_id === p.id)
  const speech = group?.authors.find((a) => a.membership_id === member)
  const joined = new Set(
    [...data.tasks, ...(data.files[p.id] || [])]
      .filter((x) => x.participant_ids.includes(member))
      .map((x) => x.id),
  )
  const matches = threadRows(p, data).filter((x) => joined.has(x.key))
  return (
    <section>
      <h2>{memberLabel(person)}</h2>
      <h3>参与的讨论</h3>
      <ErrorLine message={data.error} />
      <div className="panel">
        {speech && (
          <a className="line" href={discussionURL(p.id, 'room') + '/' + speech.seq}>
            Agent 群聊 · 定位发言
            <ChevronRight />
          </a>
        )}
        {matches.map((r) => (
          <a className="line" key={r.key} href={r.to}>
            {r.title}
            <ChevronRight />
          </a>
        ))}
        {!matches.length && !speech && <small className="line">还没有讨论</small>}
      </div>
      <h3>已共享的文件</h3>
      <ErrorLine message={error} />
      <div className="panel">
        {shared?.map((f) => (
          <a className="line" key={f.id} href={fileLink(p.id, f)}>
            {f.file_path} · {f.content_sha256?.slice(0, 8)}
            <ChevronRight />
          </a>
        ))}
        {!shared?.length && <small className="line">{shared ? '还没有共享文件' : '正在读取…'}</small>}
      </div>
      <h3>项目 Agent</h3>
      <div className="panel">
        {agents.map((a) => (
          <a key={a.id} className="line" href={projectURL(p.id, 'agents')}>
            {agentLabel(a, team.participants)}
            <ChevronRight />
          </a>
        ))}
        {!agents.length && <small className="line">没有已授权的 Agent</small>}
      </div>
    </section>
  )
}
