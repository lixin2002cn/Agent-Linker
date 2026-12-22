import { useEffect, useState, type ReactNode } from 'react'
import { BookOpen, Check, Copy, Eye, EyeOff, KeyRound, RefreshCw } from 'lucide-react'
import type { Agent, McpAccess } from '@linker/contracts'
import { api, Dialog, ErrorLine, post, request, useAction, type Space } from './common'
import './mcp-setup.css'

const endpoint = location.origin + api + '/mcp'
const permissions = { read: '仅查阅', collaborate: '项目协作', legacy: '仅原任务工具' }
export function mcpStatus(a: Agent) {
  return a.mcp_enabled ? '已签发 · ' + permissions[a.mcp_access ?? 'legacy'] : '未生成令牌'
}

// Example snippets are static apart from this site's origin. They never receive a credential.
const templates = {
  'T3 Code': {
    help: '将下方请求复制给这台电脑上的 T3 助手，只在安全输入框中填写令牌。',
    snippet:
      '请为当前项目添加名为 agent_linker 的 HTTP MCP 服务，地址是 ' +
      endpoint +
      '。请用安全输入框收取令牌，以密钥引用配置 Authorization 请求头，前缀为 Bearer 和一个空格。不要在聊天或命令中显示令牌。',
  },
  Codex: {
    help: '将以下内容合并到 ~/.codex/config.toml。启动 Codex 前，将令牌保存到客户端可读取的环境变量 AGENT_LINKER_TOKEN。',
    snippet:
      '[mcp_servers.agent_linker]\nurl = "' +
      endpoint +
      '"\nbearer_token_env_var = "AGENT_LINKER_TOKEN"',
    doc: 'https://learn.chatgpt.com/docs/extend/mcp?surface=cli',
  },
  'Gemini CLI': {
    help: '合并到 ~/.gemini/settings.json。启动 Gemini CLI 前，在本机设置环境变量 AGENT_LINKER_TOKEN。保留下方的占位符。',
    snippet: JSON.stringify(
      {
        mcpServers: {
          agent_linker: {
            httpUrl: endpoint,
            headers: { Authorization: 'Bearer ${AGENT_LINKER_TOKEN}' },
          },
        },
      },
      null,
      2,
    ),
    doc: 'https://geminicli.com/docs/tools/mcp-server/',
  },
  Antigravity: {
    help: '合并到本机 ~/.gemini/config/mcp_config.json。只在个人配置文件中将 YOUR_API_TOKEN 替换为本次令牌，避免提交到项目仓库。',
    snippet: JSON.stringify(
      {
        mcpServers: {
          agent_linker: {
            serverUrl: endpoint,
            headers: { Authorization: 'Bearer YOUR_API_TOKEN' },
          },
        },
      },
      null,
      2,
    ),
    doc: 'https://antigravity.google/docs/mcp/?tab=cli',
  },
  Pi: {
    help: '使用支持 MCP 的 Pi 版本，将以下内容合并到 ~/.pi/agent/mcp.json。启动前设置环境变量 AGENT_LINKER_TOKEN。',
    snippet: JSON.stringify(
      {
        mcpServers: {
          agent_linker: {
            url: endpoint,
            headers: { Authorization: 'Bearer ${AGENT_LINKER_TOKEN}' },
          },
        },
      },
      null,
      2,
    ),
    doc: 'https://docs.pi.dev/latest/mcp',
  },
  OpenCode: {
    help: '合并到 opencode.json。启动 OpenCode 前设置环境变量 AGENT_LINKER_TOKEN，保留占位符。',
    snippet: JSON.stringify(
      {
        mcp: {
          agent_linker: {
            type: 'remote',
            url: endpoint,
            oauth: false,
            headers: { Authorization: 'Bearer {env:AGENT_LINKER_TOKEN}' },
          },
        },
      },
      null,
      2,
    ),
    doc: 'https://opencode.ai/docs/mcp-servers/',
  },
  'Claude Code': {
    help: '将下方服务合并到项目的 .mcp.json。启动 Claude Code 前，在本机设置 AGENT_LINKER_TOKEN 环境变量。保留配置中的变量占位符。',
    snippet: JSON.stringify(
      {
        mcpServers: {
          agent_linker: {
            type: 'http',
            url: endpoint,
            headers: { Authorization: 'Bearer ${AGENT_LINKER_TOKEN}' },
          },
        },
      },
      null,
      2,
    ),
    doc: 'https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson',
  },
}

function CopyLine({ value, label, secret = false }: { value: string; label: string; secret?: boolean }) {
  const [visible, show] = useState(false)
  const [state, update] = useState<'ready' | 'copied' | 'failed'>('ready')
  useEffect(() => {
    if (state !== 'copied') return
    const timer = window.setTimeout(() => update('ready'), 2000)
    return () => clearTimeout(timer)
  }, [state])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      update('copied')
    } catch {
      update('failed')
    }
  }
  return (
    <div>
      <div className="copy mcp-copy">
        <code>{secret && !visible ? '••••••••••••••••' : value}</code>
        {secret && (
          <button
            className="icon"
            aria-label={visible ? '隐藏令牌' : '显示令牌'}
            onClick={() => show(!visible)}
          >
            {visible ? <EyeOff /> : <Eye />}
          </button>
        )}
        <button className="icon" aria-label={label} onClick={copy}>
          {state === 'copied' ? <Check className="green" /> : <Copy />}
        </button>
      </div>
      <span role="status" className="mcp-feedback">
        {state === 'copied' && '已复制'}
      </span>
      {state === 'failed' && (
        <small role="alert">
          无法访问剪贴板。
          {secret && !visible ? '请先点「显示令牌」，再手动复制。' : '请选中文字手动复制。'}
        </small>
      )}
    </div>
  )
}

function ClientGuide({ legacy }: { legacy: boolean }) {
  const [client, choose] = useState<keyof typeof templates>('T3 Code')
  const template = templates[client]
  return (
    <details className="mcp-guide">
      <summary>
        <span className="inline">
          <BookOpen />
          客户端配置指南
        </span>
      </summary>
      <div className="mcp-block">
        <div className="mcp-clients" role="group" aria-label="选择客户端">
          {(Object.keys(templates) as Array<keyof typeof templates>).map((name) => (
            <button key={name} aria-pressed={name === client} onClick={() => choose(name)}>
              {name}
            </button>
          ))}
        </div>
        <p>
          {template.help}
          {'doc' in template && (
            <>
              {' '}
              <a href={template.doc} target="_blank" rel="noreferrer" className="text-link">
                官方文档 ↗
              </a>
            </>
          )}
        </p>
        <CopyLine
          key={client}
          value={template.snippet}
          label={client === 'T3 Code' ? '复制接入请求' : '复制配置示例'}
        />
        <small>
          如果通过 SSH 隧道访问，请在运行客户端的电脑上保持隧道连接。
          {legacy
            ? '要查阅文件与会话，请先更新令牌。'
            : '连接后让客户端调用 list_projects，核对这里的授权项目。'}
        </small>
      </div>
    </details>
  )
}

type Access = Exclude<McpAccess, 'legacy'>
export function McpSetup({
  a,
  space,
  close,
  children,
}: {
  a: Agent
  space: Space
  close: () => void
  children: ReactNode
}) {
  const { busy, run, error, setError } = useAction()
  const [access, select] = useState<Access>(
    a.mcp_enabled && a.mcp_access === 'collaborate' ? 'collaborate' : 'read',
  )
  const [mode, setMode] = useState<'summary' | 'rotate' | 'revoke'>('summary')
  const [token, show] = useState('')
  const [revoked, setRevoked] = useState(false)
  const path = '/me/agents/' + a.id + '/mcp-token'
  const enabled = !!a.mcp_enabled
  const legacy = enabled && a.mcp_access === 'legacy' && !token
  const disabled = busy || space.offline
  const issue = () =>
    run(async () => {
      const data = await post<{ token: string }>(path, { access })
      setRevoked(false)
      show(data.token)
      setMode('summary')
      space.refresh()
    })
  const revoke = () =>
    run(async () => {
      await request(path, 'DELETE')
      show('')
      setRevoked(true)
      select('read')
      setMode('summary')
      space.refresh()
    })
  return (
    <Dialog
      title={'MCP 接入 · ' + a.name}
      close={() => {
        if (!busy) close()
      }}
    >
      <div className="mcp-setup">
        <div className="mcp-block">
          <div className="row wrap">
            <strong>MCP 服务地址</strong>
            <small>Streamable HTTP</small>
          </div>
          <CopyLine label="复制 MCP 地址" value={endpoint} />
        </div>
        <div className="mcp-block">
          <strong>授权项目</strong>
          {children}
          <small>
            {a.project_ids?.length
              ? '令牌的访问范围随该 Agent 加入或退出项目而变化。'
              : '该 Agent 加入项目后才能读取其中的资料。'}
          </small>
        </div>
        {token ? (
          <div className="mcp-block">
            <strong className="inline">
              <Check className="green" />
              已生成令牌 · {permissions[access]}
            </strong>
            <p>请立即复制并妥善保存。关闭后无法再次查看，请勿粘贴到聊天、命令或项目文件中。</p>
            <CopyLine secret value={token} label="复制 MCP 令牌" />
            <div className="mcp-actions">
              <button className="primary" onClick={() => show('')}>
                已保存，隐藏令牌
              </button>
            </div>
          </div>
        ) : (
          <div className="mcp-block">
            <div className="row wrap">
              <strong className="inline">
                <KeyRound />
                MCP 令牌
              </strong>
              <small className={enabled ? 'green' : ''}>{mcpStatus(a)}</small>
            </div>
            {revoked && !enabled && <small role="status">令牌已撤销，项目授权保持不变。</small>}
            {mode === 'revoke' ? (
              <>
                <p>所有使用此令牌的客户端将失去 MCP 访问权限。项目授权与 Connector 接单不受影响。</p>
                <div className="mcp-actions">
                  <button
                    disabled={busy}
                    onClick={() => {
                      setMode('summary')
                      setError('')
                    }}
                  >
                    返回
                  </button>
                  <button disabled={disabled} className="danger fill" onClick={revoke}>
                    确认撤销
                  </button>
                </div>
              </>
            ) : enabled && mode === 'summary' ? (
              <>
                <p>
                  {legacy
                    ? '仅原任务工具，更新令牌可使用工作区。'
                    : a.mcp_access === 'collaborate'
                      ? '可查阅项目资料、发表评论、委派任务和提交交付。Agent 写入代码仍需审批。'
                      : '可查阅已授权的项目资料、任务、Git 历史与会话。更新令牌可调整权限。'}
                </p>
                <div className="row wrap">
                  <button className="danger" disabled={disabled} onClick={() => setMode('revoke')}>
                    撤销 MCP 令牌
                  </button>
                  <button
                    disabled={disabled}
                    onClick={() => {
                      select(a.mcp_access === 'collaborate' ? 'collaborate' : 'read')
                      setMode('rotate')
                    }}
                  >
                    <RefreshCw />
                    更新令牌
                  </button>
                </div>
              </>
            ) : (
              <>
                <fieldset className="mcp-permissions" aria-label="MCP 访问权限" disabled={busy}>
                  {(['read', 'collaborate'] as const).map((value) => (
                    <label key={value}>
                      <input
                        type="radio"
                        name="access"
                        checked={access === value}
                        value={value}
                        onChange={() => select(value)}
                      />
                      <span>
                        <strong>{permissions[value]}</strong>
                        <small>
                          {value === 'read'
                            ? '阅读授权文件、Git 历史、任务、交付与会话。'
                            : '另可发表评论、委派与撤回任务、提交交付。Agent 写入代码仍需审批。'}
                        </small>
                      </span>
                    </label>
                  ))}
                </fieldset>
                {enabled && <p className="warning">更新后旧令牌立即失效，请同步更新使用它的客户端。</p>}
                <div className="mcp-actions">
                  {enabled && (
                    <button
                      disabled={busy}
                      onClick={() => {
                        setMode('summary')
                        setError('')
                      }}
                    >
                      返回
                    </button>
                  )}
                  <button disabled={disabled} className="primary" onClick={issue}>
                    <KeyRound />
                    {enabled ? '确认更新令牌' : '生成 MCP 令牌'}
                  </button>
                </div>
              </>
            )}
            <ErrorLine message={error} />
          </div>
        )}
        <ClientGuide legacy={legacy} />
      </div>
    </Dialog>
  )
}
