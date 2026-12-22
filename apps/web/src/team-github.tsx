import { confirmAction } from './confirm'
import { useEffect, useState } from 'react'
import type { GitHubCollaborator, GitHubStatus, GithubSyncResult, Invitation } from '@linker/contracts'
import { Dialog, Form, ErrorLine, localTime, post, request, useAction, type Team } from './common'
import { collaboratorLabels } from './repository-settings'

export function useTeamGithub(team: Team, enabled: boolean) {
  const [result, set] = useState<{ key: string; data?: GitHubStatus; error?: string }>()
  const [epoch, bump] = useState(0)
  const path = team.path + '/github'
  const reload = () => bump((v) => v + 1)
  const { settings_version, member_count, repository_managed } = team.project
  // Invalidate immediately, including the render before the next request starts.
  // A previous snapshot may predate a just-issued invitation for the same user.
  const key = JSON.stringify([path, settings_version, member_count, enabled, repository_managed, epoch])
  const latest = result?.key === key ? result : undefined
  const loading = !!(enabled && repository_managed && !latest)
  useEffect(() => {
    let live = true
    if (enabled && repository_managed) {
      request<GitHubStatus>(path)
        .then((value) => {
          if (live)
            set(
              value.settings_version === settings_version
                ? { key, data: value }
                : { key, error: '仓库设置已变化，请刷新后核对。' },
            )
        })
        .catch(() => {
          if (live) set({ key, error: '未能核对仓库授权。可先处理站内成员，再刷新 GitHub。' })
        })
    } else {
      set(undefined)
    }
    return () => {
      live = false
    }
  }, [key, path, settings_version, repository_managed, enabled])
  return {
    data: latest?.data,
    loading,
    reload,
    error: latest?.error,
    path,
  }
}
export type RosterAccess = ReturnType<typeof useTeamGithub>

export const accessText = (item?: GithubSyncResult) => {
  if (!item) return '未同步'
  const actual: Record<string, string> = {
    write: '可读写',
    read: '只读',
    admin: '可管理',
    pending: '待接受',
    none: '无访问',
  }
  const show = !!item.observed_access && ['external', 'review'].includes(item.status)
  return (
    (item.status === 'review' ? '待复核' : collaboratorLabels[item.status]) +
    (show ? ' · ' + actual[item.observed_access!] : '')
  )
}
export function linkedTarget(data: GitHubStatus, account_id: string, invitation_id?: string | null) {
  return {
    binding_id: data.current!.id,
    settings_version: data.settings_version,
    account_id,
    invitation_id: invitation_id || undefined,
  }
}

export function RevokeInvitation({
  access,
  invitation,
  close,
  done,
}: {
  access: RosterAccess
  invitation: Invitation
  close: () => void
  done: (result?: GithubSyncResult) => Promise<void>
}) {
  const [selection, choose] = useState('')
  const { data, loading, error, reload } = access
  const member = data?.members.find(
    (m) => m.account_id === invitation.target_github_id && m.site === 'invited',
  )
  const target =
    data?.current && data.can_sync && !data.operations.length && member?.owned && member.invitation_id
      ? linkedTarget(data, member.account_id, member.invitation_id)
      : undefined
  const linked = target && JSON.stringify(target)
  const chosen = selection === 'site' || (!!linked && selection === linked)
  return (
    <Dialog title="撤销邀请" close={close}>
      <Form
        label="确认撤销邀请"
        destructive
        disableSubmit={!chosen}
        submit={async () => {
          if (!chosen) return
          const outcome = await post<Pick<Invitation, 'github'>>(
            '/invitations/' + invitation.id + '/revoke',
            selection === 'site' ? {} : { github: target },
          )
          await done(outcome.github)
        }}
      >
        <p>@{invitation.target_github_login} 的站内邀请链接将立即失效。</p>
        {loading ? (
          <p role="status">正在核对 GitHub 邀请。请等待联动选项，或选择仅撤销站内邀请。</p>
        ) : linked ? (
          <>
            <label className="check github-choice">
              <input
                type="radio"
                name="scope"
                checked={selection === linked}
                onChange={() => choose(linked)}
              />
              同时撤回本项目授予的 GitHub 访问
            </label>
            <small>
              {data?.current?.full_name} · 邀请 ID {member?.invitation_id}
              。仅撤回本项目独立授予且来源匹配的访问。
            </small>
          </>
        ) : (
          <>
            <p role="status">
              {error ||
                data?.last_error ||
                (!member
                  ? '尚未核对到对应的 GitHub 邀请。'
                  : data?.operations.length
                    ? 'GitHub 有未决操作，请先在团队页复核。'
                    : !member.owned
                      ? 'GitHub · ' +
                        accessText(member) +
                        '。' +
                        (member.last_error || '没有可确认由本项目撤回的邀请。')
                      : '尚未确认 GitHub 邀请回执或仓库管理权限。')}
            </p>
            <button type="button" onClick={reload}>
              重新核对 GitHub 邀请
            </button>
          </>
        )}
        <label className="check github-choice">
          <input
            type="radio"
            name="scope"
            checked={selection === 'site'}
            onChange={() => choose('site')}
          />
          仅撤销站内邀请
        </label>
        <small>仅撤销站内邀请时，GitHub 邀请或已有访问仍可能有效。</small>
      </Form>
    </Dialog>
  )
}

export function SyncOption({
  data,
  member,
  invite = false,
}: {
  data?: GitHubStatus
  member?: GitHubCollaborator
  invite?: boolean
}) {
  const repo = data?.current
  if (!repo || (!invite && !member))
    return <small>GitHub 状态尚未核对。此时提交仅处理站内成员，GitHub 邀请和权限保持不变。</small>
  const reason = !data.can_manage
    ? '需要绑定账号的仓库管理权限'
    : !repo.personal || !repo.private
      ? '仅支持个人私库'
      : data.operations.length
        ? '请先核对未决操作'
        : undefined
  if (!invite && !member?.owned)
    return (
      <small>
        GitHub · {accessText(member)}。
        {member?.status === 'review' ? '来源待复核，请在 GitHub 核对。' : '保留独立权限与邀请。'}
      </small>
    )
  if (!data.can_sync || reason) return <small>仅处理站内成员。{reason || '当前无法同步 GitHub'}。</small>
  return (
    <>
      <label className="check">
        <input
          type="checkbox"
          name="syncGithub"
          key={[repo.id, data.settings_version, member?.invitation_id].join('/')}
        />
        {invite ? '同时邀请为 GitHub 写入协作者' : '同时撤回本项目授予的 GitHub 访问'}
      </label>
      <small>
        {repo.full_name} · 仓库 ID {repo.repo_id} ·{' '}
        {invite
          ? '站内和 GitHub 分别接受，不授予 Agent 写入权限。'
          : '仅撤回来源匹配的邀请或写权限，其他项目共用或来源不明时保留。'}
      </small>
    </>
  )
}

export function RemoteMember({
  access,
  member: m,
}: {
  access: RosterAccess
  member?: GitHubCollaborator
}) {
  const { data } = access
  const action = useAction()
  const repo = data?.current
  if (!data || !repo || !m) return null
  if (m.account_id === repo.principal) return <small>GitHub · 仓库授权账号</small>
  const run = (kind: 'grant' | 'revoke' | 'refresh' | 'retain') =>
    void action.run(async () => {
      const prompt = {
        grant: '向该账号发出写权限邀请，已有独立权限保留。',
        revoke: '仅撤回来源匹配且未共用的邀请或写权限。',
        refresh: '',
        retain: '请先在 GitHub 核实授权来源。确认保留此独立权限或邀请，此后项目不会撤回。',
      }[kind]
      if (
        prompt &&
        !(await confirmAction(
          repo.full_name + ' · @' + m.login + ' · GitHub ID ' + m.account_id + '\n' + prompt,
        ))
      )
        return
      try {
        await post(
          access.path + '/collaborators',
          {
            action: kind,
            account_id: m.account_id,
            binding_id: repo.id,
            review_hash: kind === 'retain' ? m.review_hash : undefined,
          },
          data.settings_version,
        )
      } finally {
        access.reload()
      }
    })
  const disabled = action.busy
  return (
    <div className="remote-member">
      <div className="inline wrap">
        <small>
          GitHub · {accessText(m)}
          {m.checked_at ? ' · ' + localTime(m.checked_at) : ''}
        </small>
        {data.can_sync && !data.operations.length && (
          <>
            <button disabled={disabled} onClick={() => run('refresh')}>
              重新核对
            </button>
            {m.status === 'review' && m.review_hash && (
              <button disabled={disabled} onClick={() => run('retain')}>
                保留独立权限
              </button>
            )}
            {m.owned && m.site === 'removed' && (
              <button disabled={disabled} onClick={() => run('revoke')}>
                {m.status === 'failed' ? '重试撤权' : '撤回 GitHub 访问'}
              </button>
            )}
            {m.site !== 'removed' && !m.owned && ['failed', 'none', 'revoked'].includes(m.status) && (
              <button disabled={disabled} onClick={() => run('grant')}>
                {m.status === 'failed' ? '重试同步' : '邀请协作者'}
              </button>
            )}
          </>
        )}
      </div>
      {m.status === 'review' && (
        <small>
          原邀请 ID {m.invitation_id || '无回执'} · 当前邀请 ID {m.observed_invitation_id || '无'} ·
          GitHub ID {m.account_id}
        </small>
      )}
      {m.last_error && <p role="status">{m.last_error}</p>}
      <ErrorLine message={action.error} />
    </div>
  )
}

export function ReviewAccess({ access }: { access: RosterAccess }) {
  const { data, reload, error, path } = access
  const action = useAction()
  const repo = data?.current
  if (!data || !repo)
    return error ? (
      <div>
        <ErrorLine message={error} />
        <button onClick={reload}>刷新 GitHub</button>
      </div>
    ) : null
  const ended = data.members.filter((m) => m.site === 'removed' && m.status !== 'revoked')
  return (
    <section className="repository-settings">
      <div className="row wrap">
        <a
          className="text-link"
          href={'https://github.com/' + repo.full_name + (data.can_manage ? '/settings/access' : '')}
          target="_blank"
          rel="noopener noreferrer"
        >
          在 GitHub 核对 {repo.full_name} ↗
        </a>
        <button onClick={reload}>刷新授权记录</button>
      </div>
      <ErrorLine message={action.error || data.last_error || ''} />
      {data.operations.map((op) => (
        <div key={op.id} className="line">
          <strong>
            待复核 · {op.operation} · {op.target} {op.invitation_id && ' · 邀请 ID ' + op.invitation_id}
          </strong>
          {data.can_sync && ['invite', 'revoke'].includes(op.operation) && (
            <button
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await post(path + '/review', { id: op.id, checked: true }, data.settings_version)
                  reload()
                })
              }
            >
              读取并核对结果
            </button>
          )}
        </div>
      ))}
      {!!ended.length && (
        <div className="panel">
          {ended.map((m) => (
            <div key={m.account_id} className="line">
              <strong>@{m.login} · 已离开或站内邀请已结束</strong>
              <RemoteMember access={access} member={m} />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
