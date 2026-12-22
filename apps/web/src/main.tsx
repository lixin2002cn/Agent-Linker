import { GuidanceEditor } from './guidance'
import { useState, useEffect, useCallback, lazy, Suspense } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import {
  Home as HomeIcon,
  Bot,
  ChevronRight,
  Plus,
  Menu,
  LogOut,
  Search,
  ArrowRight,
  Moon,
  Sun,
  Link2,
  WifiOff,
  MessagesSquare,
  PanelLeft,
  Github,
  ChevronLeft,
} from 'lucide-react'
import type { Agent, Member, Me, Project, Task, Overview } from '@linker/contracts'
import { api, Avatar, ErrorLine, request, RequestError, session, sessionSignal, type Space } from './common'
import { signOut, watchSession } from './browser-session'
import { Home, InvitationPage, NewProject, People, ProjectAgents, ProjectSettings } from './workspace'
import { FileActivity } from './file-activity'
import { confirmAction } from './confirm'
import { canLeaveLocalPreview, hasLocalChanges } from './local-preview-guard'
import {
  Inbox,
  MemberHub,
  ProjectSwitcher,
  ProjectTree,
  projectURL,
  sections,
  useThreads,
  type Threads,
} from './inbox'
import { Conversation } from './conversation'
import { Room } from './room'
import { PrivateChat } from './private-chat'
import { Memories } from './memories'
import { ServiceAdmin } from './service'
import { DeviceConfirmation } from './agents'
import { Tasks } from './tasks'
import './style.css'
import './collaboration.css'
import './agents.css'
import './sessions.css'

const FileWorkspace = lazy(() => import('./files').then((m) => ({ default: m.FileWorkspace })))
const ModelSettings = lazy(() => import('./model-settings'))
function Brand() {
  return (
    <a className="brand" href="#/">
      <img src="/link.svg" alt="" width="29" height="29" />
      Agent Linker
    </a>
  )
}
function App() {
  const [me, set] = useState<Me | null>(),
    [error, fail] = useState('')
  useEffect(() => {
    if (me === null) return watchSession(me)
  }, [me])
  useEffect(() => {
    request<Me | null>('/auth/session')
      .then((m) => {
        if (!m) return set(null)
        session(m)
        const dest = sessionStorage.getItem('return')
        sessionStorage.removeItem('return')
        if (!location.hash && dest?.startsWith('#/')) history.replaceState(null, '', dest)
        set(m)
      })
      .catch((e) => {
        if (e instanceof RequestError && e.status === 401) set(null)
        else fail('暂时无法连接工作区。')
      })
  }, [])
  if (error)
    return (
      <main className="login">
        <ErrorLine message={error} />
        <button onClick={() => location.reload()}>重新加载</button>
      </main>
    )
  if (me === undefined) return <main className="login">正在加载工作区…</main>
  if (!me)
    return (
      <main className="login">
        <section>
          <Brand />
          <h1>登录工作区</h1>
          <a
            className="primary button"
            href={api + '/auth/github'}
            onClick={() => sessionStorage.setItem('return', location.hash)}
          >
            使用 GitHub 登录
            <ArrowRight />
          </a>
          {location.hash.startsWith('#/invite/') && <small>登录后可确认是否接受邀请。</small>}
          {location.hash.startsWith('#/connect/') && <small>登录后请核对终端显示的设备指纹。</small>}
        </section>
      </main>
    )
  return <Workspace me={me} />
}
function backLink(hash:string, previous?:string) {
  const [,page,p,tab,id]=hash.slice(1).split('/')
  if(page!=='p' || !p) return '#/'
  const project=projectURL(p)
  const session=tab==='sessions' && id
  const file=tab==='files' && id
  if(session || file){
    const origin=history.state?.linkerBack || previous
    if(origin && (origin==='#/sessions'||origin.startsWith('#/sessions/') ||
        (origin.startsWith(project+'/') && !origin.startsWith(project+'/'+tab+'/'+id) &&
        /^(tasks|files|canvas|team|sessions|memories)(\/|$)/.test(origin.slice(project.length+1))))) return origin
  }
  if(id && tab) return projectURL(p,tab)
  return tab && tab!=='tasks' ? project : '#/'
}
function Workspace({ me }: { me: Me }) {
  const preference = 'nav/' + me.id
  const [compact, collapse] = useState(localStorage.getItem(preference) === 'compact')
  const [hash, setHash] = useState(location.hash),
    [open, setOpen] = useState(false),
    [create, setCreate] = useState(false)
  const [query, search] = useState(''),
    [error, fail] = useState('')
  const [data, store] = useState<{
    agents: Agent[]
    projects: Project[]
    overview: Overview
    revision: number
    dirty?:string
  }>()
  const [{ revision, dirty, confirmed }, bump] = useState<{
    revision: number
    dirty?: string
    confirmed?: Project[]
  }>({ revision: 0 })
  const refresh = useCallback(() => bump(({revision}) => ({revision:revision+1})), [])
  const invalidate=useCallback((dirty:string)=>bump(({revision})=>({revision:revision+1,dirty})),[])
  const back=backLink(hash)
  const [offline, disconnect] = useState(!navigator.onLine)
  const themeKey = 'theme/' + me.id
  const [dark, theme] = useState(localStorage.getItem(themeKey) === 'dark')
  const [, page, pid, tab, tid, detailId, messageSeq] = hash.slice(1).split('/')
  useEffect(
    () =>
      watchSession(me, (confirmed) => {
        // Only replace the revoked membership, never reload another project's
        // in-memory files. A new membership id remounts its own ProjectView.
        flushSync(() => {
          store((old) => {
            if (!old) return old
            const memberships = new Map(confirmed.map((p) => [p.id, p.membership_id]))
            const retained = new Set(
              old.projects.filter((p) => memberships.get(p.id) === p.membership_id).map((p) => p.id),
            )
            return {
              ...old,
              projects: confirmed,
              overview: {
                pending: old.overview.pending.filter((t) => retained.has(t.project_id)),
                recent: old.overview.recent.filter((t) => retained.has(t.project_id)),
              },
            }
          })
          bump(({ revision }) => ({ revision: revision + 1, confirmed }))
        })
      }),
    [me],
  )
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    localStorage.setItem(themeKey, dark ? 'dark' : 'light')
  }, [dark, themeKey])
  useEffect(() => {
    let parent = backLink(location.hash)
    let committed = location.hash
    // A cancelled Back/Forward must traverse back to the current entry. Replacing
    // the destination URL erases the page the user wanted to visit next time.
    const entries = (window as Window & { navigation?: { currentEntry?: { index: number } } }).navigation
    let position: number = history.state?.linkerIndex ?? 0
    history.replaceState({ ...history.state, linkerIndex: position }, '')
    let entry = entries?.currentEntry
    let navigation = 0
    const changed = async (event: HashChangeEvent) => {
      if (new URL(event.newURL).hash !== location.hash) return
      const request = ++navigation
      const old = committed
      const next = location.hash
      // Use the browser's live indices if available (multi-step traversal,
      // replaced legacy file links), with a hash-history index for older clients.
      const destination: number =
        entry && entry.index >= 0 && entries?.currentEntry
          ? position + entries.currentEntry.index - entry.index
          : (history.state?.linkerIndex ?? position + 1)
      if (next === old) return
      if (hasLocalChanges()) {
        const leave = await canLeaveLocalPreview()
        if (request !== navigation || next !== location.hash || sessionSignal.aborted) return
        if (!leave) {
          if (position !== destination) history.go(position - destination)
          else {
            // go(0) reloads the document and would discard the draft.
            history.replaceState({ linkerBack: parent, linkerIndex: position }, '', old || location.pathname)
            entry = entries?.currentEntry
          }
          return
        }
      }
      committed = next
      position = destination
      // Following the parent link is an ascent, not a new entry from the
      // detail page. Otherwise a file and its conversation point at each other.
      parent = backLink(location.hash, location.hash === parent ? undefined : old)
      history.replaceState({ linkerBack: parent, linkerIndex: position }, '')
      entry = entries?.currentEntry
      setHash(location.hash)
      setOpen(false)
      if (old.split('/')[2] !== location.hash.split('/')[2]) search('')
    }
    window.addEventListener('hashchange', changed)
    const timer = setInterval(() => {
      if (navigator.onLine && !document.hidden) refresh()
    }, 30000)
    return () => {
      navigation++
      window.removeEventListener('hashchange', changed)
      clearInterval(timer)
    }
  }, [refresh])
  useEffect(() => {
    let active = true
    Promise.all([
      request<Agent[]>('/me/agents'),
      confirmed ?? request<Project[]>('/projects'),
      request<Overview>('/workspace'),
    ])
      .then(([agents, projects, overview]) => {
        if (active) {
          // Refresh project details only after this revision has confirmed membership.
          // A periodic refresh can race the access-revoked event.
          store({ agents, projects, overview, revision, dirty })
          fail('')
        }
      })
      .catch((e) => {
        if (active) fail(e.message)
      })
    return () => {
      active = false
    }
  }, [revision, dirty, confirmed])
  // On the device page an offline switch needs to settle promptly. Poll just
  // this account's agents, never the entire workspace for every open project.
  useEffect(()=>{
    if(page!=='agents')return
    let active=true, busy=false
    const timer=window.setInterval(async()=>{
      if(document.hidden || !navigator.onLine || busy) return
      busy=true
      try{
        const agents=await request<Agent[]>('/me/agents')
        if(active) store(old=>old && old.revision===revision ? {...old,agents} :old)
      }catch(e){
        if(active && !sessionSignal.aborted)fail(e instanceof Error?e.message:'无法刷新设备状态')
      } finally {busy=false}
    },8000)
    return ()=>{active=false;clearInterval(timer)}
  },[page,revision])
  const projects = data?.projects || []
  const project = page === 'p' ? projects.find((p) => p.id === pid) : undefined
  const scope = project?.id
  const threads = useThreads(data?.revision ?? -1, projects, data?.dirty)
  useEffect(() => {
    let stream: EventSource | undefined
    let timer: number | undefined
    let retry: number | undefined
    let cursor = '0'
    const pending=new Set<string>()
    let opened=false
    const connect = () => {
      if (sessionSignal.aborted) return
      clearTimeout(retry)
      stream?.close()
      stream = new EventSource(
        api + '/events?live=1&session_id=' + me.session_id + '&after_seq=' + cursor + (scope ? '&project_id=' + scope : ''),
      )
      stream.onopen = () => {
        disconnect(false)
        if(opened && !document.hidden) refresh()
        opened=true
      }
      stream.addEventListener('session-revoked', () => {
        window.dispatchEvent(new Event('linker-session-revoked'))
      })
      stream.addEventListener('access-revoked', () => {
        stream?.close()
        store((old) => old && { ...old, projects: old.projects.filter((p) => p.id !== scope) })
        refresh()
      })
      stream.onmessage = (event) => {
        cursor = event.lastEventId
        if(document.hidden) return
        const {project_id}=JSON.parse(event.data)
        pending.add(project_id)
        if (!timer)
          timer = window.setTimeout(() => {
            timer = undefined
            if(!document.hidden) {
              if(pending.size===1) invalidate(Array.from(pending)[0])
              else refresh()
            }
            pending.clear()
          }, 160)
      }
      stream.onerror = () => {
        disconnect(true)
        // A membership revoked while offline rejects the new HTTP request
        // before the stream can emit access-revoked or even open. Recheck
        // the workspace here, including tabs that are still in the background.
        if (stream?.readyState === EventSource.CLOSED && navigator.onLine && !sessionSignal.aborted) {
          refresh()
          retry = window.setTimeout(connect, 15000)
        }
      }
    }
    const down = () => {
      clearTimeout(retry)
      stream?.close()
      disconnect(true)
    }
    if (navigator.onLine) connect()
    else down()
    window.addEventListener('offline', down)
    sessionSignal.addEventListener('abort', down)
    window.addEventListener('online', connect)
    return () => {
      clearTimeout(timer)
      clearTimeout(retry)
      stream?.close()
      sessionSignal.removeEventListener('abort', down)
      window.removeEventListener('offline', down)
      window.removeEventListener('online', connect)
    }
  }, [scope, refresh, invalidate, me.session_id])
  const space = { me, agents: data?.agents || [], projects, refresh, offline, overview: data?.overview }
  const section = sections.find(([key]) => key === (tab || 'tasks'))?.[1] || '项目'
  const searchLabel = project ? '搜索本项目任务或会话' : '搜索项目、任务或会话'
  const personal = page === 'agents' || page === 'connect'
  const title = page==='service' ? '服务管理' : personal
    ? 'Agent 接入'
    : page === 'sessions'
      ? '我的会话'
      : page === 'account'
        ? '个人设置'
        : page === 'invite'
          ? '项目邀请'
          : project?.name || '首页'
  return (
    <div
      data-memberships={projects.map((p) => p.membership_id).join(',')}
      className={'layout ' + (open ? 'opened ' : '') + (compact ? 'compact' : '')}
    >
      {open && <button className="veil" aria-label="关闭导航" onClick={() => setOpen(false)} />}
      <aside>
        <Brand />
        <nav>
          <a className={!page ? 'selected' : ''} href="#/">
            <HomeIcon />
            首页
          </a>
          <a href="#/sessions" className={page === 'sessions' ? 'selected' : ''}>
            <MessagesSquare />
            我的会话
            {!!threads.unread && <small className="inbox-count">{threads.unread}</small>}
          </a>
          <a href="#/agents" className={personal ? 'selected' : ''}>
            <Bot />
            Agent 接入
          </a>
        </nav>
        <div className="row navtitle">
          我的项目
          <button className="icon" onClick={() => setCreate(true)} aria-label="新建项目">
            <Plus />
          </button>
        </div>
        <label className="search">
          <Search />
          <input
            type="search"
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <ProjectTree projects={projects} hash={hash} query={query} data={threads} />
        <div className="account">
          <Avatar value={me.github_login} />
          <a className="account-name" href="#/account" data-tip="个人设置">
            <strong>{me.display_name}</strong>
            <small>@{me.github_login}</small>
          </a>
          <button
            className="icon"
            aria-label="退出登录"
            onClick={async () => {
              try {
                if (!(await canLeaveLocalPreview())) return
                await signOut()
              } catch {
                fail('退出失败，请重试。')
              }
            }}
          >
            <LogOut />
          </button>
        </div>
      </aside>
      <div className="main">
        <header>
          <button
            className="icon mobile"
            title="打开导航"
            aria-label="打开导航"
            onClick={() => setOpen(true)}
          >
            <Menu />
          </button>
          <button
            className="icon desktop-nav"
            aria-label={compact ? '展开侧栏' : '收起侧栏'}
            aria-expanded={!compact}
            onClick={() => {
              collapse(!compact)
              localStorage.setItem(preference, compact ? 'full' : 'compact')
            }}
          >
            <PanelLeft />
          </button>
          {project && (
            <a className="icon" href={back} aria-label="返回上一级">
              <ChevronLeft />
            </a>
          )}
          <a href="#/" className="workspace-crumb" aria-label="工作区">
            <HomeIcon />
            <span>工作区</span>
          </a>
          <ChevronRight />
          {project ? (
            <>
              <a className="project-crumb" href={projectURL(project.id)}>
                <h1>{project.name}</h1>
              </a>
              <ChevronRight />
              <ProjectSwitcher
                key={project.id}
                project={project.id}
                tab={tab || 'tasks'}
                label={section}
              />
            </>
          ) : (
            <strong>{title}</strong>
          )}
          {project?.repo_full_name && (
            <a
              className="repo-out"
              href={'https://github.com/' + project.repo_full_name}
              target="_blank"
              rel="noreferrer"
              data-tip={'在 GitHub 打开 ' + project.repo_full_name}
            >
              <Github />
              <span>{project?.repo_full_name}</span>
            </a>
          )}
          <button className="icon" aria-label="切换主题" onClick={() => theme(!dark)}>
            {dark ? <Sun /> : <Moon />}
          </button>
        </header>
        <main aria-label={project ? section : title}>
          {offline && (
            <div className="warning" role="alert">
              <WifiOff />
              连接断开 · 同步延迟，正在重连
            </div>
          )}
          <ErrorLine message={error} />
          {error && <button onClick={refresh}>重试</button>}
          {!data ? (
            <p>正在读取项目…</p>
          ) : page === 'connect' ? (
            <DeviceConfirmation
              key={hash}
              space={space}
              agentId={pid}
              challenge={hash.split('/').length === 4 ? tab : ''}
            />
          ) : page === 'invite' && pid ? (
            <InvitationPage key={pid} token={pid} space={space} revision={revision} />
          ) : page === 'service' && me.service_admin ? (
            <ServiceAdmin space={space} />
          ) : page === 'account' ? (
            <Account space={space} />
          ) : page === 'sessions' ? (
            <Inbox key={pid || 'all'} space={space} data={threads} agent={pid} />
          ) : page === 'p' ? (
            project ? (
              <GuidanceEditor key={project.membership_id} blocked={offline || project.controls.recovery}>
                <ProjectView
                  key={project.membership_id}
                  space={space}
                  project={project}
                  tab={tab}
                  tid={tid}
                  detailId={detailId}
                  messageSeq={messageSeq}
                  back={back}
                  threads={threads}
                  revision={data.revision}
                />
              </GuidanceEditor>
            ) : (
              <div className="empty">
                <Link2 />
                此项目尚未加载或无权访问。<button onClick={refresh}>重新读取</button>
              </div>
            )
          ) : (
            <Home
              key={page}
              space={space}
              only={page === 'agents'}
              updates={
                <FileActivity key={projects.map((p) => p.membership_id).join(',')} revision={revision} />
              }
              threads={threads.tasks}
              create={() => setCreate(true)}
              revision={revision}
            />
          )}
        </main>
      </div>
      {create && <NewProject space={space} close={() => setCreate(false)} />}
      {data && page === 'agents' && pid && tab === 'model' && (
        <Suspense fallback={null}>
          <ModelSettings key={pid} id={pid} space={space} />
        </Suspense>
      )}
    </div>
  )
}

function Account({ space }: { space: Space }) {
  const [error, fail] = useState('')
  const { me, agents, projects } = space
  return (
    <>
      <h1>个人设置</h1>
      <div className="panel">
        <div className="line">
          <div className="inline">
            <Avatar value={me.github_login} />
            <div>
              <strong>{me.display_name}</strong>
              <p>GitHub · @{me.github_login}</p>
            </div>
          </div>
          <button onClick={() => signOut().catch(() => fail('退出失败，请重试。'))}>
            <LogOut />
            退出当前浏览器
          </button>
        </div>
        <div className="line wrap">
          <small>退出所有浏览器中的登录会话。已独立配对的 Connector 仍可运行。</small>
          <button
            className="danger"
            onClick={async () => {
              if (await confirmAction('退出所有设备上的浏览器会话？已独立配对的 Connector 不受影响。'))
                void signOut('all').catch(() => fail('退出失败，请重试。'))
            }}
          >
            退出所有设备
          </button>
        </div>
        {me.service_admin && (
          <a className="line" href="#/service">
            服务管理
            <ChevronRight />
          </a>
        )}
        <a className="line" href="#/agents">
          <span className="inline">
            <Bot />
            管理个人 Agent · {agents.length}
          </span>
          <ChevronRight />
        </a>
        <a className="line" href="#/sessions">
          <span className="inline">
            <MessagesSquare />
            我的会话
          </span>
          <ChevronRight />
        </a>
        <a className="line" href="#/">
          <span className="inline">
            <HomeIcon />
            项目与邀请 · {projects.length} 个项目
          </span>
          <ChevronRight />
        </a>
      </div>
      <ErrorLine message={error} />
    </>
  )
}
function ProjectView({
  space,
  project,
  tab,
  tid,
  detailId,
  messageSeq,
  back,
  threads,
  revision,
}: {
  space: Space
  project: Project
  tab?: string
  tid?: string
  detailId?: string
  messageSeq?: string
  back:string
  threads: Threads
  revision: number
}) {
  const path = '/projects/' + project.id
  const [data, store] = useState<{ tasks: Task[]; participants: Agent[]; members: Member[] }>()
  const [error, fail] = useState('')
  const { refresh, offline } = space
  useEffect(() => {
    let active = true
    Promise.all([
      request<Task[]>(path + '/tasks'),
      request<Agent[]>(path + '/agents'),
      request<Member[]>(path + '/members'),
    ])
      .then(([tasks, participants, members]) => {
        if (active) {
          store({ tasks, participants, members })
          fail('')
        }
      })
      .catch((e) => {
        if (active) {
          fail(e.message)
          if (e.status === 404 || e.status === 403) store(undefined)
        }
      })
    return () => {
      active = false
    }
  }, [path, revision])
  const team = data && { ...space, ...data, project, path, offline }
  const base = '#/p/' + project.id
  return (
    <>
      <ErrorLine message={error} />
      {error && <button onClick={refresh}>重试</button>}
      {team ? (
        tab === 'memories' ? (
          <Memories key={project.membership_id} team={team} revision={revision} />
        ) : tab === 'files' ? (
          <Suspense fallback={<p>正在打开文件工作区…</p>}>
            <FileWorkspace team={team} revision={revision} locationKey={tid} />
          </Suspense>
        ) : tab === 'agents' ? (
          <ProjectAgents
            key={tid}
            team={team}
            preset={tid}
            returnFile={
              tid === 'directory' ? base + '/files' + (detailId ? '/' + detailId : '') : undefined
            }
          />
        ) : tab === 'team' ? (
          tid && tid !== 'invite' ? (
            <MemberHub key={tid} team={team} member={tid} revision={revision} data={threads} />
          ) : (
            <People
              team={team}
              invite={tid === 'invite'}
              key={[tid, project.role, project.controls.recovery].join('/')}
            />
          )
        ) : tab === 'settings' ? (
          <ProjectSettings
            key={[project.membership_id, project.role, project.controls.recovery].join('/')}
            team={team}
          />
        ) : tab === 'sessions' ? (
          tid === 'private' ? (
            <PrivateChat
              key={detailId || 'new'}
              team={team}
              id={detailId}
              revision={revision}
              back={back}
              focus={messageSeq}
            />
          ) : tid === 'room' ? (
            project.project_type === 'collaborative' ? (
              <Room team={team} revision={revision} focus={detailId} back={back} />
            ) : (
              <p>个人项目没有项目群。</p>
            )
          ) : tid ? (
            <Conversation
              back={back}
              key={tid}
              team={team}
              taskId={tid}
              focus={detailId}
              revision={revision}
            />
          ) : (
            <Inbox space={space} data={threads} project={project} />
          )
        ) : (
          <Tasks team={team} tid={tid} preset={detailId} revision={revision} canvas={tab === 'canvas'} />
        )
      ) : (
        !error && <p>加载中…</p>
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
