import { useState } from 'react'
import type { RoomPage, RoomSummary, ChatMessage } from '@linker/contracts'
import { ErrorLine, localTime, request, useAction, type Team } from './common'

export function DeliveryAttachments({ team }: { team: Team }) {
  const [messages, set] = useState<ChatMessage[]>([])
  const [spaces, setSpaces] = useState<Record<string, string>>({})
  const [emptyPage, noMatches] = useState(false)
  const [before, cursor] = useState<number>()
  const { busy, run, error } = useAction()
  if (team.project.project_type !== 'collaborative') return null
  function fetchPage() {
    void run(async () => {
      let end = before
      if (!end) {
        const rooms = await request<RoomSummary[]>('/me/rooms?project_id=' + team.project.id)
        end = (rooms[0]?.last_seq ?? 0) + 1
      }
      const page = await request<RoomPage>(team.path + '/room?before=' + end)
      const rows = page.messages
        .map((m) => ({ ...m, attachments: m.attachments.filter((f) => f.source_type === 'space') }))
        .filter((m) => !m.deleted_at && m.attachments.length)
        .reverse()
      set((old) => [...old, ...rows])
      setSpaces((old) => ({ ...old, ...page.space_labels }))
      noMatches(!rows.length)
      cursor(page.before ? page.messages[0]?.seq : 0)
    })
  }
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open && before === undefined && !busy) fetchPage()
      }}
    >
      <summary>选择群聊引用的共享文件</summary>
      <small>选中的原件按本轮交付留存，删除群消息不会移除交付。</small>
      <small>
        直接上传的附件、Agent
        回件和目录引用不可直接选择。有权限时可将原件另存至项目或成员共享区，引用到群聊后再选。
      </small>
      {messages.map((m) =>
        m.attachments.map((f, i) => (
          <label className="check" key={m.id + i}>
            <input
              type="checkbox"
              name="attachment"
              value={JSON.stringify({ message_id: m.id, ...f })}
            />
            <span>
              {spaces[f.source_ref] || '共享文件'} · {f.source_ref.slice(0, 8)} / {f.file_path} ·{' '}
              {m.author_label} · {localTime(m.created_at)} · {f.content_sha256.slice(0, 8)}
            </span>
          </label>
        )),
      )}
      {emptyPage && before !== undefined && (
        <small>
          {before
            ? '本页没有可用的共享引用，还可查看更早的消息。'
            : messages.length
              ? '没有更早的可用共享引用。'
              : '群聊中暂无可用的共享文件引用。'}
        </small>
      )}
      <ErrorLine message={error} />
      {(!!before || !!error) && (
        <button type="button" disabled={busy} onClick={fetchPage}>
          {error ? '重试' : '查看更早的消息'}
        </button>
      )}
    </details>
  )
}
