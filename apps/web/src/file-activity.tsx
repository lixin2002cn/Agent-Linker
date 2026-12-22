import { useEffect, useState } from 'react'
import type { FileFeed } from '@linker/contracts'
import { ErrorLine, localTime, post, request, useAction } from './common'
import { fileLink } from './file-links'
import './file-activity.css'

const activityUrl = '/me/file-activity'
const eventNames: Record<string, string> = {
  'comment.created': '发表了评论',
  'comment.resolved': '解决了讨论',
  'comment.reopened': '重开了讨论',
  'comment.linked': '将讨论转为任务',
  'comment.updated': '更新了批注',
  'comment.deleted': '删除了正文',
  'comment.restored': '恢复了正文',
  delivered: '提交了交付',
  rejected: '打回了交付',
  approved: '通过了验收',
}

export function FileActivity({ revision }: { revision: number }) {
  const [feed, set] = useState<FileFeed>()
  const [reload, refresh] = useState(0)
  const [limit, more] = useState(5)
  const [error, fail] = useState('')
  const action = useAction()
  useEffect(() => {
    let active = true
    request<FileFeed>(activityUrl)
      .then((data) => {
        if (active) {
          set(data)
          fail('')
        }
      })
      .catch((e) => {
        if (active) {
          set(undefined)
          fail(e.message)
        }
      })
    return () => {
      active = false
    }
  }, [revision, reload])
  if (!feed?.watching && !error) return null
  const mark = (event?: string) =>
    action.run(async () => {
      await post(activityUrl + '/read', event ? { event_id: event } : { all: true })
      refresh((n) => n + 1)
    })
  return (
    <section className="panel file-activity">
      <div className="row">
        <h2>
          关注的文件动态 <small>{feed?.watching} 份</small> <small>{feed?.unread ? feed.unread + ' 条未读' : ''}</small>
        </h2>
        {!!feed?.unread && (
          <button disabled={action.busy} onClick={() => void mark()}>
            全部已读
          </button>
        )}
      </div>
      <ErrorLine message={error || action.error} />
      {feed && !feed.items.length && <p>暂无新动态。</p>}
      {feed?.items.slice(0, limit).map((n) => (
        <a
          key={n.event_id}
          href={fileLink(n.project_id, n, n.comment_id)}
          onClick={() => {
            if (!n.seen) void mark(n.event_id)
          }}
        >
          <small>
            {n.prefix} · {localTime(n.created_at)}
            {!n.seen && <b>未读</b>}
          </small>
          <strong>
            {n.file_path}
            {n.commit_sha && ' · ' + n.commit_sha.slice(0, 7)}
          </strong>
          <small>
            {n.author} {eventNames[n.event_type] || '更新了讨论'}
          </small>
        </a>
      ))}
      {feed && limit < feed.items.length && (
        <button onClick={() => more((n) => n + 10)}>查看更多</button>
      )}
    </section>
  )
}
