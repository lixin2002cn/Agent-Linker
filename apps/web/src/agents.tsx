import { useEffect, useState } from 'react'
import {
  ArrowRight,
  BookOpen,
  Bot,
  Cable,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Download,
  Fingerprint,
  FolderOpen,
  Laptop,
  Link2,
  MessagesSquare,
  Plus,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Terminal,
  Unplug,
} from 'lucide-react'
import type { Agent } from '@linker/contracts'
import {
  api,
  CopyValue,
  Dialog,
  ErrorLine,
  localTime,
  post,
  request,
  RequestError,
  useAction,
  type Space,
} from './common'
import { mcpStatus } from './mcp-setup'

export const connectorClients = {
  codex: 'Codex',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity CLI',
  pi: 'Pi',
  opencode: 'OpenCode',
} satisfies Record<Exclude<Agent['kind'], 'custom'>, string>

export function clientName(a: Agent) {
  return a.kind === 'custom' ? '自定义客户端' : connectorClients[a.kind]
}

export function modeLabel(effort: string) {
  return effort === 'xhigh' ? 'XHigh' : effort.charAt(0).toUpperCase() + effort.slice(1)
}

export function modelDescription(a: Agent) {
  const choice = a.inference ?? a.catalog?.local
  const label = a.catalog?.models.find((m) => m.id === choice?.model)?.label
  return (
    (label || choice?.model || '跟随本机') + (choice?.effort ? ' · ' + modeLabel(choice.effort) : '')
  )
}

function DeviceIcon({ a }: { a: Agent }) {
  return <span className={'device-icon ' + a.kind}>{a.mode === 'mcp' ? <Cable /> : <Laptop />}</span>
}

function ConnectionStatus({ a }: { a: Agent }) {
  if (a.mode === 'mcp')
    return (
      <span className="inline meta">
        <Cable />
        {mcpStatus(a)}
      </span>
    )
  if (!a.paired) return <span className="availability waiting_answer">待配对</span>
  const online = a.status === 'online'
  const heartbeat = a.last_heartbeat_at
  const diagnostic =
    a.runtime?.reason &&
    {
      cli_failed: '客户端启动失败',
      stalled: '任务长时间无进展',
      unverified: '待核实停工',
      pending_report: '回传待处理',
    }[a.runtime.reason]
  return (
    <div className="device-meta">
      <span className={'availability ' + (online ? 'green' : '')}>
        {online ? '在线' : '已配对 · 离线'}
      </span>
      <small>
        {heartbeat ? (
          <time dateTime={heartbeat} title={new Date(heartbeat).toLocaleString('zh-CN')}>
            最近心跳 {localTime(heartbeat)}
          </time>
        ) : (
          '等待首次心跳'
        )}
      </small>
      {diagnostic && <small className="model-warning">{diagnostic}</small>}
    </div>
  )
}

export function IntakeSwitch({ a, space }: { a: Agent; space: Space }) {
  const { run, busy, error } = useAction()
  return (
    <div className="device-meta">
      <button
        role="switch"
        aria-checked={a.accepting_tasks}
        aria-label={a.name + ' 接收新任务'}
        className="intake-switch"
        disabled={busy}
        data-tip="仅控制新任务，暂停后已开始的任务继续执行"
        onClick={() =>
          run(async () => {
            await request('/me/agents/' + a.id, 'PATCH', { accepting_tasks: !a.accepting_tasks })
            space.refresh()
          })
        }
      >
        <span />
        {a.accepting_tasks ? '允许接单' : '已暂停'}
      </button>
      <ErrorLine message={error} />
    </div>
  )
}

export function ProjectLinks({ a, space }: { a: Agent; space: Space }) {
  const [open, setOpen] = useState(false)
  const ids = a.project_ids
  const joined = space.projects.filter((p) => ids?.includes(p.id))
  const available = space.projects.filter((p) => !ids?.includes(p.id))
  return (
    <>
      <div className="device-projects">
        <FolderOpen />
        {joined.length
          ? joined.map((p) => (
              <a key={p.id} href={'#/p/' + p.id + '/agents'}>
                {p.name} · {p.prefix}
              </a>
            ))
          : !ids && a.projects?.length
            ? a.projects.join('、')
            : '未加入项目'}
        {!!available.length && (
          <button onClick={() => setOpen(true)}>
            <Plus />
            选择项目
          </button>
        )}
        {!space.projects.length && (
          <a className="text-link" href="#/">
            前往工作区
          </a>
        )}
      </div>
      {open && (
        <Dialog title={'将 ' + a.name + ' 加入项目'} close={() => setOpen(false)}>
          <nav className="device-picker">
            {available.map((p) => (
              <a key={p.id} href={'#/p/' + p.id + '/agents/' + a.id} className="row">
                <strong>{p.name}</strong>
                <span className="inline meta">
                  {p.prefix}
                  <ChevronRight />
                </span>
              </a>
            ))}
          </nav>
        </Dialog>
      )}
    </>
  )
}

export function ConnectionSteps({ a }: { a: Agent }) {
  const [platform, setPlatform] = useState(
    /Mac/.test(navigator.platform) ? 'Mac' : /Win/.test(navigator.platform) ? 'Windows' : '终端',
  )
  const [mac, setMac] = useState(false)
  useEffect(() => {
    let active = true
    request<{ mac: boolean }>('/connector/downloads').then(
      (files) => {
        if (active) setMac(files.mac)
      },
      () => {}, // Older servers only ship the portable CLI.
    )
    return () => {
      active = false
    }
  }, [])
  const command = 'node connector.mjs link --url ' + location.origin + ' --agent ' + a.id
  const download = (
    <div className="inline wrap">
      <a
        className={'button ' + (!a.paired ? 'primary' : '')}
        download="connector.mjs"
        href={api + '/connector/download'}
      >
        <Download />
        下载 Connector
      </a>
      {mac && (
        <a className="button" download="Agent-Linker-Mac.zip" href={api + '/connector/mac'}>
          <Download /> Mac 菜单栏版
        </a>
      )}
      <a className="button" download="Agent-Linker-Windows.zip" href={api + '/connector/windows'}>
        <Download /> Windows 托盘版
      </a>
    </div>
  )
  const desktopGuide = (
    <div className="connection-steps">
      <div className="inline" role="group" aria-label="使用平台">
        {['Mac', 'Windows', '终端'].map((option) => (
          <button
            key={option}
            className="subtle"
            aria-pressed={platform === option}
            onClick={() => setPlatform(option)}
          >
            {option}
          </button>
        ))}
      </div>
      {platform === 'Mac' ? (
        <p>菜单栏「＋」 → 粘贴配对命令 → 核对 8 位指纹。</p>
      ) : platform === 'Windows' ? (
        <p>解压后打开 Start.cmd，点「添加 Agent」，粘贴配对命令并核对 8 位指纹。</p>
      ) : (
        <p>在下载目录运行命令，打开链接核对 8 位指纹。连接时保留终端窗口。</p>
      )}
    </div>
  )
  if (a.paired)
    return (
      <div className="connection-steps">
        <p>
          在原电脑恢复网络或 SSH 隧道，按原来的方式启动 Connector。若之前指定了 --home 或
          --dirs，请保留原参数。
        </p>
        <details>
          <summary>使用下载版默认配置重连</summary>
          <div className="connection-steps">
            <p>在原下载目录运行以下命令。如果使用旧版配对码接入，请继续使用原启动命令。</p>
            <CopyValue value={command} />
            {download}
            {desktopGuide}
          </div>
        </details>
      </div>
    )
  return (
    <div className="connection-steps">
      <p>
        本机需要 Node.js 24+ 和 {clientName(a)}。
        {a.kind === 'gemini' || a.kind === 'antigravity'
          ? '后台接单使用独立会话，请在本机给 Connector 设置 GEMINI_API_KEY，密钥无需填入网页。'
          : a.kind === 'pi'
            ? '请为 Connector 设置模型提供方的 API 密钥，并在本机选择对应的模型。'
            : a.kind === 'opencode'
              ? '请在本机配置 OPENAI_API_KEY，模型填写 openai/模型名，或设置 AGENT_LINKER_OPENCODE_MODEL。'
              : '在本机登录客户端。'}
      </p>
      {download}
      <strong className="inline">
        <Terminal />
        配对命令
      </strong>
      <CopyValue value={command} />
      {desktopGuide}
    </div>
  )
}

function Guide({ close }: { close: () => void }) {
  return (
    <Dialog title="接入指南" close={close}>
      <div className="connection-steps">
        <strong className="inline">
          <Laptop />
          让电脑接收任务
        </strong>
        <p>
          选择 Connector，登记后在目标电脑配对。Mac 菜单栏、Windows 托盘和终端使用同一条配对命令。每个
          Agent 单独配对，同一台电脑可接入多个 Agent。
        </p>
        <strong className="inline">
          <FolderOpen />
          按项目授权
        </strong>
        <p>在设备下方选择项目并确认加入。个人工作目录与共享目录分别设置。Agent 写入代码需另行审批。</p>
        <strong className="inline">
          <Unplug />
          暂停或关闭
        </strong>
        <p>
          暂停接单会保留连接，已开始的任务继续执行。要退出
          Connector，建议先等任务结束，再在运行它的终端按 Ctrl+C。直接退出会中断执行。
        </p>
        <p>下次在原电脑运行同一条命令即可重连。关闭网页不会停止电脑上的 Connector。</p>
        <strong className="inline">
          <Cable />
          让本地客户端访问项目
        </strong>
        <p>
          点「配置 MCP」连接客户端，已有 Connector 的设备可直接使用。只需主动访问项目时，登记为「仅
          MCP」即可，后台接单需要 Connector。
        </p>
      </div>
    </Dialog>
  )
}

import { agentLabel } from './identity-labels'
export function DeviceList({
  space,
  manage,
  configure,
}: {
  space: Space
  manage: (a: Agent | null) => void
  configure: (a: Agent) => void
}) {
  const [help, setHelp] = useState(false)
  return (
    <section className="devices">
      <div className="row wrap device-heading">
        <h1>Agent 接入</h1>
        <div className="inline">
          <button className="subtle" onClick={() => setHelp(true)}>
            <BookOpen />
            接入指南
          </button>
          <button className="primary" onClick={() => manage(null)}>
            <Plus />
            接入新 Agent
          </button>
        </div>
      </div>
      <div className="row wrap">
        <h2>
          我的 Agent <small>{space.agents.length}</small>
        </h2>
      </div>
      {space.agents.length ? (
        <div className="panel">
          {space.agents.map((a) => (
            <article className="device-item" key={a.id}>
              <div className="device-summary">
                <div className="inline">
                  <DeviceIcon a={a} />
                  <div className="device-meta">
                    <strong>{agentLabel(a, space.agents)}</strong>
                    <small>
                      {clientName(a)} ·{' '}
                      {a.mode === 'mcp' ? 'MCP' : a.mcp_enabled ? 'Connector + MCP' : 'Connector'}
                    </small>
                  </div>
                </div>
                <ConnectionStatus a={a} />
                <div className="device-intake">
                  {a.mode === 'connector' && a.paired && <IntakeSwitch a={a} space={space} />}
                </div>
                {a.mode === 'connector' && !a.paired ? (
                  <button onClick={() => manage(a)}>
                    <Link2 />
                    配对设备
                  </button>
                ) : (
                  <button onClick={() => manage(a)}>
                    {a.mode === 'connector' && a.status === 'offline' ? (
                      <>
                        <RefreshCw />
                        重连说明
                      </>
                    ) : (
                      <>
                        <Settings2 />
                        管理
                      </>
                    )}
                  </button>
                )}
              </div>
              <div className="row wrap device-detail">
                <ProjectLinks a={a} space={space} />
                {a.mode === 'connector' && a.paired && (
                  <div className="device-runtime">
                    <a
                      className="inline"
                      href={'#/agents/' + a.id + '/model'}
                      aria-label={'运行设置 · ' + agentLabel(a, space.agents)}
                    >
                      <SlidersHorizontal />
                      {a.catalog || a.inference ? modelDescription(a) : '运行设置'}
                    </a>
                    <small>
                      {typeof a.capabilities_json.version === 'string' && a.capabilities_json.version}
                      {a.effective_slots && ' · 并发 ' + a.effective_slots}
                      {a.running ? ' · 运行 ' + a.running : ''}
                      {a.queued ? ' · 排队 ' + a.queued : ''}
                    </small>
                  </div>
                )}
                <div className="inline device-links">
                  <button className="subtle" onClick={() => configure(a)}>
                    <Cable />
                    配置 MCP
                  </button>
                  <a className="text-link inline" href={'#/sessions/' + a.id}>
                    <MessagesSquare />
                    查看会话
                  </a>
                </div>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <div className="empty">
          <Bot />
          <strong>接入你的第一个 Agent</strong>
        </div>
      )}
      {help && <Guide close={() => setHelp(false)} />}
    </section>
  )
}

type LinkState = { expires_at: string; approved: boolean }

export function DeviceConfirmation({
  space,
  agentId,
  challenge,
}: {
  space: Space
  agentId: string
  challenge: string
}) {
  const a = space.agents.find(
    (item) => item.id === agentId && item.owner_id === space.me.id && item.mode === 'connector',
  )
  const { refresh } = space
  const [ticket, setTicket] = useState<LinkState>()
  const [problem, setProblem] = useState('')
  const [retry, reload] = useState(0)
  const [now, setNow] = useState(Date.now)
  const { run, busy, error } = useAction()
  const path = '/me/agents/' + agentId
  const valid = /^[a-f0-9]{64}$/.test(challenge)
  const pending = valid && a?.paired === false
  const expiry = ticket ? Date.parse(ticket.expires_at) : 0
  const expired = !!ticket && now >= expiry
  const waiting = ticket?.approved && !expired && pending
  const seconds = Math.max(0, Math.ceil((expiry - now) / 1000))
  useEffect(() => {
    if (!pending) return
    let active = true
    setTicket(undefined)
    setProblem('')
    request<LinkState>(path + '/link/' + challenge)
      .then((data) => {
        if (active) {
          setNow(Date.now())
          setTicket(data)
        }
      })
      .catch((e) => {
        if (!active) return
        if (e instanceof RequestError && e.status === 409) refresh()
        setProblem(
          e instanceof RequestError && [404, 409, 422].includes(e.status)
            ? '配对请求已失效。请在目标电脑重新运行连接命令，打开新的链接。'
            : '暂时无法核对设备，请检查网络和当前账号后重试。',
        )
      })
    return () => {
      active = false
    }
  }, [pending, path, challenge, retry, refresh])
  useEffect(() => {
    if (!ticket || expired || (a?.paired && a.status === 'online')) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticket, a?.paired, a?.status, expired])
  useEffect(() => {
    if (!waiting && !(a?.paired && a.status !== 'online' && ticket?.approved && !expired)) return
    const timer = window.setInterval(refresh, 2500)
    return () => clearInterval(timer)
  }, [waiting, refresh, a?.paired, a?.status, ticket?.approved, expired])
  const approve = () =>
    run(async () => {
      if (!pending || !ticket || ticket.approved || Date.now() >= expiry) return
      const response = await post<{ expires_at: string }>(path + '/authorize-device', { challenge })
      setTicket({ ...response, approved: true })
      refresh()
    })
  return (
    <section className="device-check panel">
      {!valid || !a ? (
        <>
          <h1>无法确认此设备</h1>
          <p>
            {valid
              ? '当前账号 @' + space.me.github_login + ' 没有这个待配对的 Connector。请核对登录账号。'
              : '链接不完整，请重新打开终端给出的配对链接。'}
          </p>
          <a className="button" href="#/agents">
            查看我的 Agent
          </a>
        </>
      ) : a.paired ? (
        <>
          <h1 className="inline">
            <CheckCircle2 className="green" />
            设备已配对
          </h1>
          <div className="row wrap">
            <strong>{agentLabel(a, space.agents)}</strong>
            <ConnectionStatus a={a} />
          </div>
          {!ticket?.approved && <p>此 Agent 已有配对设备。</p>}
          {a.status === 'online' ? (
            <p>
              {a.accepting_tasks
                ? '已连接。可在授权的项目中接收新任务。'
                : '当前已暂停接单，可前往 Agent 接入页开启。'}
            </p>
          ) : a.last_heartbeat_at ? (
            <p>设备已离线，历史消息仍可查看。可在原电脑启动 Connector 重连。</p>
          ) : (
            <p>尚未收到在线信号。请保持原电脑上的 Connector 运行，并检查终端提示。</p>
          )}
          <ProjectLinks a={a} space={space} />
          <a className="button primary" href="#/agents">
            管理我的 Agent
            <ArrowRight />
          </a>
        </>
      ) : (
        <>
          <h1>{waiting ? '等待设备上线' : '核对设备指纹'}</h1>
          <div className="inline">
            <DeviceIcon a={a} />
            <div className="device-meta">
              <strong>{agentLabel(a, space.agents)}</strong>
              <small>
                {clientName(a)} · @{space.me.github_login}
              </small>
            </div>
          </div>
          {problem || expired ? (
            <>
              <ErrorLine message={problem || '本次请求已过期，请重新运行终端里的连接命令。'} />
              <div className="inline">
                <a className="button" href="#/agents">
                  返回接入页
                </a>
                {problem && <button onClick={() => reload((v) => v + 1)}>重新核对</button>}
              </div>
            </>
          ) : !ticket ? (
            <p>正在验证请求…</p>
          ) : (
            <>
              {waiting ? (
                <p role="status">已确认。请保持终端运行，设备配对后这里会自动更新。</p>
              ) : (
                <>
                  <p>仅在你刚刚发起连接，且下方 8 位指纹与目标电脑终端完全一致时确认。</p>
                  <div className="fingerprint">
                    <Fingerprint />
                    {challenge.slice(0, 8).toUpperCase()}
                  </div>
                  {a.projects?.length ? (
                    <p>此设备将沿用已有项目授权。涉及 {a.projects.join('、')}。</p>
                  ) : (
                    <p>配对后可选择加入项目。工作目录默认不共享。</p>
                  )}
                </>
              )}
              <small className="inline">
                <Clock3 />
                剩余 {Math.floor(seconds / 60)} 分 {seconds % 60} 秒
              </small>
              <ErrorLine message={error} />
              <div className="row wrap">
                <a className="text-link" href="#/agents">
                  返回接入页
                </a>
                {!waiting && (
                  <button className="primary" disabled={busy} onClick={approve}>
                    {busy ? '正在确认…' : '指纹一致，确认配对'}
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  )
}
