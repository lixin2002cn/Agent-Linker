import { useEffect, useState } from 'react'
import type { Approval, WriteReadiness, CodeProposal } from '@linker/contracts'
import { request, ErrorLine, type Team } from './common'
import './proposal-review.css'

export function useWriteReadiness(team: Team, check: boolean) {
  const [state, set] = useState<WriteReadiness>()
  const [attempt, retry] = useState(0)
  const url = team.path + '/write-readiness'
  useEffect(() => {
    if (!check) return
    let live = true
    set(undefined)
    request<WriteReadiness>(url)
      .then((r) => {
        if (live) set(r)
      })
      .catch(() => {
        if (live) set({ ready: false, reason: '暂时无法核对仓库状态。', repositories: [] })
      })
    return () => {
      live = false
    }
  }, [url, check, attempt, team.project.settings_version])
  const hint =
    check && !state?.ready ? (
      <div className="write-block">
        <small>{state?.reason || '正在核对写入仓库和身份…'}</small>
        <a href={'#/p/' + team.project.id + '/settings/github'} className="text-link">
          仓库设置
        </a>
        {state && (
          <button type="button" onClick={() => retry((n) => n + 1)}>
            重新检测
          </button>
        )}
      </div>
    ) : null
  return { state, hint }
}

export function ProposalReview({
  path,
  approval,
  reviewed,
}: {
  path: string
  approval: Approval
  reviewed: (hash: string) => void
}) {
  const [proposal, set] = useState<CodeProposal>()
  const [error, fail] = useState('')
  const hash = approval.proposal_sha256
  useEffect(() => {
    if (!hash) return
    let live = true
    request<CodeProposal>(path + '/approvals/' + approval.id + '/proposal')
      .then((r) => {
        if (!live) return
        if (r.proposal_sha256 !== hash) fail('提议已变化，请刷新后重新核对。')
        else set(r)
      })
      .catch((e) => {
        if (live) fail(e.message)
      })
    return () => {
      live = false
    }
  }, [path, approval.id, hash])
  if (!hash) return <small>旧申请没有锁定文件内容，请提交完整差异再执行。</small>
  if (!proposal) return error ? <ErrorLine message={error} /> : <small>正在读取待审差异…</small>
  return (
    <div className="proposal-diff">
      <strong>待审差异 · {proposal.patches.length} 个文件</strong>
      {proposal.patches.map((item) => (
        <details key={item.path} open>
          <summary>{item.path}</summary>
          <pre>
            {item.diff.split('\n').map((line, i) => (
              <span key={i} data-op={line[0]}>
                {line + '\n'}
              </span>
            ))}
          </pre>
        </details>
      ))}
      <small>内容与基线摘要 · {hash}</small>
      <label className="check">
        <input type="checkbox" onChange={(e) => reviewed(e.target.checked ? hash : '')} />
        已核对基线、文件差异和发布范围
      </label>
    </div>
  )
}
