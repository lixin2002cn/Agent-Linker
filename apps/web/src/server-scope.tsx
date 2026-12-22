import { useEffect, useState } from 'react'
import type { Agent, ServerScope } from '@linker/contracts'
import { Dialog, ErrorLine, localTime, post, request, useAction, type Team } from './common'
import { agentLabel } from './identity-labels'

const labels = {
  available: '目录可读',
  missing: '目录缺失',
  unreadable: '无法读取',
  unverified: '未验证',
}
export function scopeSummary(s: ServerScope) {
  const fresh = s.checked_at && Date.now() - Date.parse(s.checked_at) < 600000
  return (
    s.alias +
    ' · ' +
    (s.allow_download ? '预览和下载' : '仅预览') +
    ' · ' +
    labels[fresh ? s.status : 'unverified']
  )
}

type State = {
  revision: string
  options: { share_id: string; alias: string; allow_download: boolean; declared: boolean }[]
}
export function ServerScopeSettings({ team, agent }: { team: Team; agent: Agent }) {
  const [open, show] = useState(false)
  const [state, set] = useState<State>()
  const [error, fail] = useState('')
  const [notice, report] = useState('')
  const { run, busy, error: warning, setError } = useAction()
  const url = team.path + '/agents/' + agent.id + '/server-scopes'
  useEffect(() => {
    if (!open) return
    let live = true
    request<State>(url)
      .then((r) => {
        if (live) set(r)
      })
      .catch((e) => {
        if (live) fail(e.message)
      })
    return () => {
      live = false
    }
  }, [open, url, agent.auth_version])
  function act(share_id: string, action: 'verify' | 'remove' | 'declare') {
    if (!state) return
    void run(async () => {
      report('')
      try {
        const result = await post<{ status: ServerScope['status'] }>(url, {
          share_id,
          revision: state.revision,
          action,
        })
        report(
          action === 'verify'
            ? '本次只读检测 · ' + labels[result.status]
            : action === 'remove'
              ? '已取消声明，原目录授权保持不变。'
              : '已声明服务器目录，尚未检测。',
        )
      } finally {
        set(await request<State>(url))
        team.refresh()
      }
    })
  }
  return (
    <>
      <button
        onClick={() => {
          show(true)
          fail('')
          setError('')
          report('')
          set(undefined)
        }}
      >
        服务器范围
      </button>
      {open && (
        <Dialog title={'服务器范围 · ' + agentLabel(agent, team.participants)} close={() => show(false)}>
          <p>
            从已共享目录中标记服务器挂载点。只读检测仅核对该目录能否列出，结果保留 10 分钟。此声明不授予
            SSH 权限，也不会启动远程操作。
          </p>
          {state && !state.options.length && <small>请先在目录设置中共享已获授权的服务器目录。</small>}
          {state?.options.map((o) => (
            <div key={o.share_id} className="line wrap">
              <div>
                <strong>{o.alias}</strong> · {o.allow_download ? '预览和下载' : '仅预览'} ·{' '}
                {o.declared ? '已声明' : '未声明'}
              </div>
              <div className="inline wrap">
                {o.declared && (
                  <button disabled={busy} onClick={() => act(o.share_id, 'verify')}>
                    只读检测
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={() => act(o.share_id, o.declared ? 'remove' : 'declare')}
                >
                  {o.declared ? '取消声明' : '声明服务器目录'}
                </button>
              </div>
            </div>
          ))}
          {notice && <p role="status">{notice}</p>}
          <ErrorLine message={error || warning} />
          <button disabled={busy} onClick={() => show(false)}>
            完成
          </button>
        </Dialog>
      )}
    </>
  )
}

export function ServerScopes({ agent }: { agent: Agent }) {
  if (agent.mode !== 'connector') return null
  return (
    <div>
      {agent.server_scopes?.length ? (
        agent.server_scopes.map((s) => (
          <div key={s.alias}>
            <small>
              服务器目录 · {scopeSummary(s)} {s.checked_at && ' · ' + localTime(s.checked_at)}
            </small>
            {s.status !== 'available' && <small> · 可在任务中改派其他执行者</small>}
          </div>
        ))
      ) : (
        <small>未声明服务器目录</small>
      )}
    </div>
  )
}
