import { useUploads, useFileCards, readingAttachment, readableNow } from './discussion-files'
import {
  bindRecipient,
  matchesPick,
  sameRecipient,
  translatePicks,
  type Selection,
} from './selected-agents'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, Bell, BellOff, Bot, Reply, Send, Users, X } from 'lucide-react'
import type { ChatMention, ChatMessage, RoomAgent, RoomPage } from '@linker/contracts'
import { taskCode } from './flow'
import { StartCollaboration } from './collaborations'
import { materialFields, TransferExecutor } from './task-materials'
import { Dialog, Form, field, ErrorLine, localTime, post, request, type Team, useAction } from './common'
import './room.css'
import { RoomSummaryPanel } from './private-chat'
import { GuideRun, GuidanceHistory } from './guidance'
import { Remember } from './memories'
import { FolderOpen, Paperclip } from 'lucide-react'
import type { ChatAttachment } from '@linker/contracts'
import { fileLink } from './file-links'
import { OpenReference } from './directory-references'
import { useChatDraft } from './chat-drafts'
import { confirmAction } from './confirm'

type Props = { team: Team; focus?: string; revision: number; back: string }
type Candidate = { id: string; type: 'agent' | 'member'; name: string; detail: string }
type Draft = {
  body: string
  mentions: (ChatMention & Selection)[]
  reply?: string
  replySeq?: number
  attachments?: (ChatAttachment & { label?: string })[]
  onlyNote?: boolean
  reselect?: boolean
}
function sharedLabel(file: ChatAttachment, label?: string) {
  return (
    (label || '共享文件') +
    ' · ' +
    file.source_ref.slice(0, 8) +
    ' / ' +
    file.file_path +
    ' · ' +
    file.content_sha256.slice(0, 8)
  )
}
const empty: Draft = { body: '', mentions: [] }
const runLabels = {
  queued: '排队中',
  running: '正在回答',
  stopping: '正在停止',
  stopped: '已停止',
  failed: '回答失败',
  completed: '已回答',
}

export function Room(props: Props) {
  return <RoomView key={props.team.project.membership_id + '/' + props.focus} {...props} />
}
function RoomView({ team, focus, revision, back }: Props) {
  const base = team.path + '/room'
  const [page, setPage] = useState<RoomPage>()
  const [correct, guide] = useState<RoomPage['runs'][number]>()
  const [instruction, instruct] = useState('')
  const [manage, open] = useState(false)
  const [files, attach] = useState(false)
  const [query, paginate] = useState(focus ? '?around=' + encodeURIComponent(focus) : '')
  const [returns, remember] = useState<{ query: string; top: number }[]>([])
  const restoreTop = useRef<number | undefined>(undefined)
  const [error, fail] = useState('')
  const [tick, bump] = useState(0)
  const [convert, transfer] = useState<ChatMessage>()
  const [edit, editing] = useState<ChatMessage>()
  const [deleting, remove] = useState<ChatMessage>()
  const [editBody, editText] = useState('')
  const [at, point] = useState<{ start: number; end: number; text: string }>()
  const [cursor, move] = useState(0)
  const action = useAction()
  const pane = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const options = useRef<HTMLDivElement>(null)
  useEffect(() => {
    options.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [cursor, at, page?.agents])
  const init = useRef(true)
  const bottom = useRef(true)
  const draftKey = 'draft/room/' + team.project.membership_id
  const { draft, save, receipt } = useChatDraft(draftKey, empty)
  // A delayed animation frame could move the caret behind text already typed
  // after a mention. Position it during the same commit as the insertion.
  const pendingCaret = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    const caret = pendingCaret.current
    if (caret === undefined) return
    pendingCaret.current = undefined
    input.current?.focus()
    input.current?.setSelectionRange(caret, caret)
  }, [draft])
  const onlyNote = draft.onlyNote ?? false
  function navigate(next: string, top?: number) {
    restoreTop.current = top
    init.current = true
    bottom.current = false
    if (next === query) bump((n) => n + 1)
    else paginate(next)
  }
  function refresh() {
    bump((n) => n + 1)
    team.refresh()
  }
  const focusSeq = query.startsWith('?around=') ? Number(query.slice(8)) : undefined
  useEffect(() => {
    let run = true
    request<RoomPage>(base + query)
      .then((data) => {
        if (!run || data.membership_id !== team.project.membership_id) return
        fail('')
        setPage(data)
      })
      .catch((e) => {
        if (run) {
          setPage(undefined)
          fail(e.message)
        }
      })
    return () => {
      run = false
    }
  }, [base, team.project.membership_id, revision, tick, query])
  useEffect(() => {
    const view = pane.current
    if (!view || !page) return
    if (init.current) {
      init.current = false
      const seq = focusSeq ?? page.messages.find((m) => m.seq > page.read_seq)?.seq
      const target = view.querySelector<HTMLElement>('[data-seq="' + seq + '"]')
      if (restoreTop.current !== undefined) {
        view.scrollTop = restoreTop.current
        restoreTop.current = undefined
      } else if (target) target.scrollIntoView({ block: 'center' })
      else view.scrollTop = view.scrollHeight
    } else if (!readingAttachment() && bottom.current) view.scrollTop = view.scrollHeight
    let alive = true
    let sent = page.read_seq
    function seen() {
      if (!view || !page || !alive) return
      bottom.current = view.scrollHeight - view.scrollTop - view.clientHeight < 40
      if (!readableNow(view)) return
      const frame = view.getBoundingClientRect()
      const last = Array.from(view.querySelectorAll<HTMLElement>('[data-seq]'))
        .filter((el) => {
          const row = el.getBoundingClientRect()
          return (
            row.bottom <= Math.min(innerHeight, frame.bottom + 1) && row.bottom >= Math.max(0, frame.top)
          )
        })
        .at(-1)
      const through = Number(last?.dataset.seq)
      if (through > sent) {
        sent = through
        void post(base + '/read', { membership_id: page.membership_id, through })
          .then(() => {
            if (alive) team.refresh()
          })
          .catch(() => {
            sent = page.read_seq
          })
      }
    }
    const timer = setTimeout(seen, 200)
    view.addEventListener('scroll', seen)
    window.addEventListener('linker-reader-closed', seen)
    window.addEventListener('scroll', seen, true)
    window.addEventListener('resize', seen)
    window.addEventListener('focus', seen)
    return () => {
      alive = false
      clearTimeout(timer)
      view.removeEventListener('scroll', seen)
      window.removeEventListener('linker-reader-closed', seen)
      window.removeEventListener('scroll', seen, true)
      window.removeEventListener('resize', seen)
      window.removeEventListener('focus', seen)
    }
  }, [page])
  const uploads = useUploads(team, draftKey, draft.attachments?.length)
  const cards = useFileCards(
    team,
    'chat',
    page?.messages.filter((m) => !m.deleted_at).map((m) => m.id) ?? [],
    page,
  )
  if (!page) return error ? <ErrorLine message={error} /> : <p>正在打开群聊…</p>
  const data = page
  const joined = page.agents.filter((a) => a.joined)
  const people: Candidate[] = [
    ...joined.map((a) => ({
      type: 'agent' as const,
      id: a.id,
      name: a.name,
      detail: '@' + a.github_login + ' · ' + a.kind + (a.device_hint ? ' · ' + a.device_hint : ''),
    })),
    ...team.members.map((m) => ({
      type: 'member' as const,
      id: m.membership_id,
      name: m.github_login,
      detail: m.display_name,
    })),
  ]
  const matches = at
    ? people
        .filter((p) => (p.name + ' ' + p.detail).toLowerCase().includes(at.text.toLowerCase()))
        .slice(0, 8)
    : []
  const targets = [...new Set(draft.mentions.filter((m) => m.type === 'agent').map((m) => m.id))]
  const names = people.map((p) => p.name)
  const participant = (id: string) => team.participants.find((a) => a.id === id)
  function binding(id: string) {
    return bindRecipient(participant(id), joined.find((a) => a.id === id)?.revision)
  }
  const changed = draft.mentions.filter(
    (tag) =>
      tag.type === 'agent' &&
      !sameRecipient(tag, participant(tag.id), joined.find((a) => a.id === tag.id)?.revision),
  )
  const staleMentions = draft.mentions.some((tag) => {
    const candidate = people.find((p) => p.type === tag.type && p.id === tag.id)
    return !matchesPick(draft.body, tag, candidate?.name, names)
  })
  const referenced = data.messages.find((m) => m.id === draft.reply)
  const staleReply =
    !!draft.reply && (referenced ? !referenced.can_reply : (draft.replySeq ?? 0) <= data.audience_start)
  // A plain note only needs to satisfy the member boundary. Each requested
  // answer also requires the original to be newer than that Agent's grant.
  function agentCanRead(agent: RoomAgent | undefined, seq: number) {
    return agent?.reply_after != null && seq > Math.max(data.audience_start, agent.reply_after)
  }
  const replySeq = referenced?.seq ?? draft.replySeq ?? 0
  const restrictedReply =
    !!draft.reply &&
    !onlyNote &&
    targets.some(
      (id) =>
        !agentCanRead(
          joined.find((a) => a.id === id),
          replySeq,
        ),
    )
  function detachReply() {
    action.setError('')
    if (staleReply) {
      uploads.clear()
      save({ body: draft.body, mentions: [] })
    } else save({ ...draft, reply: undefined, replySeq: undefined })
    point(undefined)
    input.current?.focus()
  }
  function showOriginal(seq: number) {
    const view = pane.current
    if (!view || !data.messages.length) return
    // The implicit page changes with the read cursor. Pin its first row for the return trip.
    remember([
      ...returns,
      { query: query || '?after=' + (data.messages[0].seq - 1), top: view.scrollTop },
    ])
    navigate('?around=' + seq)
  }
  const canManage = team.project.role !== 'member'
  function updateAgent(a: RoomAgent, kind: string) {
    void action.run(async () => {
      await post(base + '/agents/' + a.id, { action: kind, revision: a.revision })
      refresh()
    })
  }
  function change(body: string, pos: number) {
    const match = body.slice(0, pos).match(/@([^@\s]*)$/)
    point(match ? { text: match[1], start: pos - match[0].length, end: pos } : undefined)
    move(0)
    const mentions = translatePicks(draft.body, body, draft.mentions, pos, names)
    save({ ...draft, body, mentions })
  }
  function choose(p: Candidate) {
    if (!at) return
    const label = '@' + p.name
    const next = {
      start: at.start,
      end: at.start + label.length,
      id: p.id,
      type: p.type,
      binding: p.type === 'agent' ? binding(p.id) : undefined,
    }
    const diff = next.end + 1 - at.end
    const mentions = draft.mentions.flatMap((m) =>
      m.end <= at.start
        ? [m]
        : m.start >= at.end
          ? [{ ...m, start: m.start + diff, end: m.end + diff }]
          : [],
    )
    pendingCaret.current = next.end + 1
    save({
      ...draft,
      onlyNote: p.type === 'agent' ? false : draft.onlyNote,
      body: draft.body.slice(0, at.start) + label + ' ' + draft.body.slice(at.end),
      mentions: [...mentions, next].sort((a, b) => a.start - b.start),
    })
    point(undefined)
  }
  function followUp(m: ChatMessage, a: RoomAgent) {
    const label = '@' + a.name
    const add = !targets.includes(a.id)
    const start = draft.body.length + (draft.body && !/\s$/.test(draft.body) ? 1 : 0)
    const body = add ? draft.body.padEnd(start) + label + ' ' : draft.body
    if (body.length > 16000 || action.busy) return
    pendingCaret.current = body.length
    save({
      ...draft,
      body,
      reply: m.id,
      replySeq: m.seq,
      onlyNote: false,
      mentions: add
        ? [
            ...draft.mentions,
            { type: 'agent', id: a.id, start, end: start + label.length, binding: binding(a.id) },
          ]
        : draft.mentions,
    })
    point(undefined)
  }
  async function reselect(m: ChatMessage, run: RoomPage['runs'][number]) {
    const agent = joined.find((a) => a.id === run.agent_id)
    if (!agent) return action.setError('原 Agent 已离开群聊，请核对后另发新消息。')
    if (uploads.has || draft.attachments?.length)
      return action.setError('请先处理草稿里的附件，再重新选择材料。')
    if (
      (draft.body || draft.reply) &&
      !(await confirmAction('用原问题替换当前草稿？需要重新选择并授权材料。'))
    )
      return
    const text = m.body ?? ''
    const mention = m.mentions.find((tag) => tag.type === 'agent' && tag.id === agent.id)
    const start = mention?.start ?? 0
    const tag = '@' + agent.name
    const body = mention ? text.slice(0, start) + tag + text.slice(mention.end) : tag + ' ' + text
    if (body.length > 16000) return action.setError('问题过长，请缩短后另发新消息。')
    action.setError('')
    save({
      body,
      mentions: [
        { type: 'agent', id: agent.id, start, end: start + tag.length, binding: binding(agent.id) },
      ],
      reselect: true,
    })
    point(undefined)
    input.current?.focus()
  }
  const cannotSend =
    staleReply ||
    restrictedReply ||
    staleMentions ||
    (!draft.body.trim() && !uploads.has) ||
    uploads.invalid ||
    action.busy ||
    team.offline ||
    (!onlyNote && (targets.length > 4 || !!changed.length))
  function send() {
    if (cannotSend) return
    const received = receipt()
    void action.run(async () => {
      await post(
        base + '/messages',
        {
          membership_id: data.membership_id,
          body: draft.body,
          mentions: draft.mentions.map(({ type, id, start, end }) => ({ type, id, start, end })),
          targets: onlyNote ? [] : targets,
          reply_to: draft.reply,
          attachments: draft.attachments?.map(({ label, ...file }) => file),
          ...(await uploads.payload(onlyNote ? [] : targets)),
        },
        undefined,
        'room/' + data.membership_id,
      )
      uploads.clear()
      if (received()) {
        point(undefined)
        bottom.current = true
        init.current = false
        paginate('')
        remember([])
      }
      refresh()
    })
  }
  const agentCount = joined.length
  return (
    <section className="chat-room" aria-label="Agent 群聊">
      <div className="row wrap room-head">
        <div className="inline">
          <a href={back} aria-label="返回会话" className="icon">
            <ArrowLeft />
          </a>
          <strong>Agent 群聊</strong>
          {returns.length > 0 && (
            <button
              className="subtle"
              onClick={() => {
                const last = returns.at(-1)!
                remember(returns.slice(0, -1))
                navigate(last.query, last.top)
              }}
            >
              返回引用处
            </button>
          )}
          <small>
            {team.members.length} 位成员 · {agentCount} 个 Agent
          </small>
        </div>
        <div className="inline">
          <button
            className="icon"
            aria-label={page.muted ? '打开提醒' : '静音'}
            onClick={() =>
              void action.run(async () => {
                await post(base + '/read', { membership_id: data.membership_id, muted: !data.muted })
                refresh()
              })
            }
          >
            {page.muted ? <BellOff /> : <Bell />}
          </button>
          <RoomSummaryPanel team={team} revision={revision} />
          <button onClick={() => open(true)}>
            <Users />
            添加 Agent
          </button>
        </div>
      </div>
      <div className="room-scroll" ref={pane} role="log" aria-label="项目消息">
        {page.before && (
          <button
            className="subtle"
            onClick={() => {
              init.current = true
              paginate('?before=' + page.messages[0].seq)
            }}
          >
            更早消息
          </button>
        )}
        {!page.messages.length && (
          <div className="empty">
            <Bot />
            <strong>和项目成员讨论</strong>
            <span>发一条消息，或添加项目 Agent。</span>
          </div>
        )}
        {page.messages.map((m) => {
          const mine = m.author_membership_id === page.membership_id && !m.author_agent_id
          const responder = joined.find((a) => a.id === m.author_agent_id)
          const parent = page.messages.find((x) => x.id === m.reply_to)
          return (
            <article key={m.id} data-seq={m.seq} className={focusSeq === m.seq ? 'room-focus' : ''}>
              <div className={'room-avatar ' + (m.author_agent_id ? 'bot' : '')}>
                {m.author_agent_id ? <Bot /> : m.author_label.slice(0, 1)}
              </div>
              <div>
                <div className="inline wrap">
                  <strong>{m.author_label}</strong>
                  <small>
                    {localTime(m.created_at)}
                    {m.edited_at && !m.deleted_at ? ' · 已编辑' : ''}
                  </small>
                </div>
                {(m.reply_to || m.quote) && !m.deleted_at && (
                  <blockquote>
                    {m.quote?.state === 'visible' ? (
                      <button
                        className="text-link room-quote"
                        onClick={() => {
                          if (m.quote?.state === 'visible') showOriginal(m.quote.seq)
                        }}
                      >
                        {parent?.body?.slice(0, 160) || '查看第 ' + m.quote.seq + ' 条原消息'}
                      </button>
                    ) : m.quote?.state === 'deleted' ? (
                      '原消息已删除'
                    ) : m.quote?.state === 'unavailable' ? (
                      '无权查看原消息'
                    ) : (
                      '原消息尚未加载'
                    )}
                  </blockquote>
                )}
                <p>{m.body ?? '已删除消息'}</p>
                {!m.deleted_at && cards(m.id)}
                {m.attachments.map((f, i) => (
                  <a key={i} href={fileLink(team.project.id, f)} className="text-link inline">
                    <Paperclip />
                    {sharedLabel(f, page.space_labels?.[f.source_ref])}
                  </a>
                ))}
                {!m.deleted_at &&
                  m.protected_attachments?.map((i) => (
                    <OpenReference
                      key={i}
                      team={team}
                      number={m.protected_attachments!.length > 1 ? i + 1 : undefined}
                      path={'/room/messages/' + m.id + '/attachments/' + i + '/open?format=json'}
                    />
                  ))}
                {!m.deleted_at && !!m.unavailable_attachments && (
                  <small>{m.unavailable_attachments} 个引用已不可用</small>
                )}
                {!m.deleted_at && (
                  <div className="room-actions">
                    {!m.can_reply && <small>成员范围已变化，无法引用这条历史消息</small>}
                    {m.can_reply &&
                      responder &&
                      agentCanRead(responder, m.seq) &&
                      !targets.some((id) => id !== responder.id) && (
                        <button
                          disabled={action.busy || staleReply}
                          onClick={() => followUp(m, responder)}
                        >
                          追问
                        </button>
                      )}
                    {m.can_reply && (
                      <button
                        disabled={action.busy || staleReply}
                        onClick={() => {
                          save({ ...draft, reply: m.id, replySeq: m.seq })
                          input.current?.focus()
                        }}
                      >
                        <Reply />
                        回复
                      </button>
                    )}
                    <RoomSummaryPanel team={team} revision={revision} message={m} />
                    <Remember key={m.version} team={team} scope="room" source={m} />
                    {m.linked_task_id ? (
                      <a
                        className="text-link"
                        href={'#/p/' + team.project.id + '/tasks/' + m.linked_task_id}
                      >
                        {team.tasks.find((t) => t.id === m.linked_task_id)
                          ? taskCode(
                              team,
                              team.tasks.find((t) => t.id === m.linked_task_id)!,
                            )
                          : '关联任务'}
                      </a>
                    ) : (
                      <>
                        <button onClick={() => transfer(m)}>转为任务</button>
                        <StartCollaboration team={team} message={m} />
                      </>
                    )}
                    {mine && (
                      <>
                        <button
                          onClick={() => {
                            editing(m)
                            editText(m.body || '')
                          }}
                        >
                          编辑
                        </button>
                        <button onClick={() => remove(m)}>删除</button>
                      </>
                    )}
                  </div>
                )}
                {data.runs
                  .filter(
                    (run) =>
                      run.message_id === m.id &&
                      (run.status !== 'completed' || run.guidance?.history.length),
                  )
                  .map((run) => (
                    <div key={run.id} className="room-run inline wrap">
                      <Bot />
                      {run.author_label} · {runLabels[run.status]}
                      {run.superseded && <small>已提交更正</small>}
                      {!run.superseded &&
                        run.mine &&
                        m.version === 1 &&
                        ['queued', 'running'].includes(run.status) &&
                        (run.guidance?.turn_key ? (
                          <GuideRun
                            team={team}
                            run={run.id}
                            label={run.author_label}
                            value={run.guidance}
                            scope="群内可见 · 其他 Agent 继续运行"
                            refresh={refresh}
                          />
                        ) : (
                          <button
                            onClick={() => {
                              guide(run)
                              instruct('')
                            }}
                          >
                            引导
                          </button>
                        ))}
                      {!run.superseded &&
                        run.mine &&
                        m.version === 1 &&
                        !['stopping', 'completed'].includes(run.status) &&
                        (!['failed', 'stopped'].includes(run.status) ||
                          (m.can_reply &&
                            agentCanRead(
                              joined.find((a) => a.id === run.agent_id),
                              m.quote ? (m.quote.state === 'visible' ? m.quote.seq : 0) : m.seq,
                            ))) &&
                        (['failed', 'stopped'].includes(run.status) && run.requires_materials ? (
                          <button
                            disabled={action.busy || staleReply}
                            onClick={() => void reselect(m, run)}
                          >
                            重新选择材料再问
                          </button>
                        ) : (
                          <button
                            onClick={() =>
                              void action.run(async () => {
                                await post(
                                  base +
                                    '/answers/' +
                                    run.id +
                                    (['failed', 'stopped'].includes(run.status) ? '/retry' : '/cancel'),
                                )
                                refresh()
                              })
                            }
                          >
                            {['failed', 'stopped'].includes(run.status) ? '重试' : '停止'}
                          </button>
                        ))}
                      <GuidanceHistory value={run.guidance} />
                    </div>
                  ))}
              </div>
            </article>
          )
        })}
        {page.after && (
          <button
            className="subtle"
            onClick={() => {
              init.current = true
              paginate('?after=' + page.messages.at(-1)!.seq)
            }}
          >
            后续消息
          </button>
        )}
      </div>
      <div className="room-input" {...(action.busy ? {} : uploads.drop)}>
        {uploads.tray(onlyNote || changed.length || staleMentions ? [] : targets, action.busy)}
        {draft.reselect && <small>已恢复原问题与本次接收者，请重新选择材料并核对授权。</small>}
        {draft.attachments?.map((f, i) => (
          <button
            key={i}
            className="subtle room-file-label"
            data-tip="移除共享引用"
            disabled={action.busy}
            onClick={() => save({ ...draft, attachments: draft.attachments?.filter((x) => x !== f) })}
          >
            {sharedLabel(f, f.label || page.space_labels?.[f.source_ref])}
            <X />
          </button>
        ))}
        {!!draft.attachments?.length && targets.length > 0 && !onlyNote && (
          <small>共享引用只发送版本链接。</small>
        )}
        {!!matches.length && (
          <div
            ref={options}
            className="room-options"
            id="room-options"
            role="listbox"
            aria-label="群聊提及"
          >
            {matches.map((p, i) => (
              <button
                key={p.type + p.id}
                role="option"
                id={'room-option-' + i}
                aria-selected={i === cursor}
                onClick={() => choose(p)}
              >
                {p.type === 'agent' ? <Bot /> : <Users />}
                {p.name}
                <small>{p.detail}</small>
              </button>
            ))}
          </div>
        )}
        {!!targets.length && (
          <small>
            {targets
              .map((id) => {
                const a = joined.find((x) => x.id === id)
                return a
                  ? a.name +
                      ' · @' +
                      a.github_login +
                      (joined.some(
                        (b) => b.id !== id && b.name === a.name && b.github_login === a.github_login,
                      )
                        ? ' · ' + a.device_hint
                        : '')
                  : '已移出群'
              })
              .join('、')}
          </small>
        )}
        {changed.length > 0 && !staleMentions && !onlyNote && (
          <div role="alert">
            无法确认原接收设备或授权。请重新选择 Agent，或切换为仅留言。
            <button
              disabled={action.busy}
              onClick={() =>
                save({ ...draft, mentions: draft.mentions.filter((m) => !changed.includes(m)) })
              }
            >
              清除待确认的提及
            </button>
          </div>
        )}
        {staleReply ? (
          <div className="row wrap">
            <small role="alert">
              原消息已删除或成员范围已变化。改发新消息会保留正文，清除引用、提及绑定及附件，请核对后再发送。
            </small>
            <button disabled={action.busy} onClick={detachReply}>
              改为新消息
            </button>
          </div>
        ) : (
          draft.reply && (
            <div className="row">
              <small>回复 · {referenced?.body?.slice(0, 100) || '已选消息'}</small>
              <button className="icon" aria-label="取消回复" onClick={detachReply}>
                <X />
              </button>
            </div>
          )
        )}
        <textarea
          ref={input}
          value={draft.body}
          disabled={action.busy}
          placeholder="发消息，输入 @ 选择成员或 Agent"
          aria-label="群聊消息"
          aria-controls={matches.length ? 'room-options' : undefined}
          aria-activedescendant={matches[cursor] ? 'room-option-' + cursor : undefined}
          rows={3}
          maxLength={16000}
          onChange={(e) => change(e.target.value, e.target.selectionStart)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Escape') {
              point(undefined)
              return
            }
            if (matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault()
              move((cursor + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
              return
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              if (matches[cursor]) choose(matches[cursor])
              else if (!targets.length || onlyNote) send()
            }
          }}
        />
        <ErrorLine
          message={
            staleMentions
              ? '提及对象已更名或离开，请删除原提及并重新选择。'
              : restrictedReply && !staleReply
                ? '所选 Agent 无权查看原消息。可切换为仅留言，或取消回复后再提问。'
                : targets.length > 4 && !onlyNote
                  ? '每次最多请 4 个 Agent 回答。'
                  : action.error
          }
        />
        <div className="row wrap">
          <div className="inline">
            {uploads.button(action.busy)}
            <button
              className="icon"
              aria-label="引用共享文件"
              onClick={() => attach(true)}
              disabled={(draft.attachments?.length ?? 0) + uploads.count >= 8 || action.busy}
            >
              <FolderOpen />
            </button>
            <small>{team.project.name} · 项目全体</small>
          </div>
          <div className="inline wrap">
            {targets.length > 0 && (
              <button className="subtle" onClick={() => save({ ...draft, onlyNote: !onlyNote })}>
                {onlyNote ? '请 Agent 回答' : '仅留言'}
              </button>
            )}
            <button className="primary" disabled={cannotSend} onClick={send}>
              <Send />
              {targets.length && !onlyNote ? '请 ' + targets.length + ' 个 Agent 回答' : '发送'}
            </button>
          </div>
        </div>
      </div>
      {files && (
        <AttachmentPicker
          base={base}
          close={() => attach(false)}
          choose={(file) => {
            save({ ...draft, attachments: [...(draft.attachments ?? []), file] })
            attach(false)
          }}
        />
      )}
      {manage && (
        <Dialog title="群聊 Agent" close={() => open(false)}>
          <div className="room-agents">
            {!page.agents.length && (
              <a className="text-link" href={'#/p/' + team.project.id + '/agents'}>
                先将 Agent 加入项目
              </a>
            )}
            {page.agents.map((a) => (
              <div key={a.id} className="row wrap">
                <div>
                  <strong>{a.name}</strong>
                  {a.device_hint && <small>设备 · {a.device_hint}</small>}
                  <small>
                    @{a.github_login} · {a.kind} · {a.online ? '在线' : '离线'} ·{' '}
                    {a.accepting_tasks ? '接单中' : '已暂停'}
                  </small>
                  <small>
                    {!a.paired
                      ? '未配对或仅发起'
                      : !a.capable
                        ? '需更新 Connector 才能回答'
                        : a.joined
                          ? '已在群内'
                          : !a.granted
                            ? '等待所有者授权'
                            : '已授权'}
                  </small>
                </div>
                <div className="inline wrap">
                  {a.mine && a.paired && (
                    <button
                      disabled={action.busy}
                      onClick={() => updateAgent(a, a.granted ? 'revoke' : 'allow')}
                    >
                      {a.granted ? '撤回授权' : '允许入群'}
                    </button>
                  )}
                  {!a.joined && a.granted && a.capable && (
                    <button disabled={action.busy} onClick={() => updateAgent(a, 'add')}>
                      添加到群
                    </button>
                  )}
                  {a.joined && (a.mine || canManage) && (
                    <button disabled={action.busy} onClick={() => updateAgent(a, 'remove')}>
                      移出群
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <ErrorLine message={action.error} />
        </Dialog>
      )}
      {convert && (
        <Dialog title="转为项目任务" close={() => transfer(undefined)}>
          <Form
            label="创建任务"
            submit={async (f, key) => {
              const [kind, id] = field(f, 'executor').split('/')
              await post(
                base + '/messages/' + convert.id + '/to-task',
                {
                  title: field(f, 'title'),
                  goal: field(f, 'goal'),
                  ...materialFields(f),
                  [kind === 'agent' ? 'assignee_agent_id' : 'assignee_user_id']: id,
                  dispatch: f.has('dispatch'),
                },
                convert.version,
                key,
              )
              transfer(undefined)
              refresh()
            }}
          >
            <div className="notice">
              <strong>{convert.author_label}</strong>
              <p>{convert.body?.slice(0, 200)}</p>
            </div>
            <small>项目成员可见标题、目标与交付结果。原消息与附件仍留在群里。模型材料需逐件授权。</small>
            <label>
              任务标题
              <input name="title" required maxLength={240} />
            </label>
            <label>
              目标与验收要求
              <textarea name="goal" required maxLength={16000} rows={4} />
            </label>
            <TransferExecutor team={team} origin="chat" message={convert.id} version={convert.version} />
            <label className="check">
              <input name="dispatch" type="checkbox" />
              创建后立即派发
            </label>
          </Form>
        </Dialog>
      )}
      {correct && (
        <Dialog title={'引导 ' + correct.author_label} close={() => guide(undefined)}>
          <p>当前客户端需要先停止，再按更正后的要求重新回答。其他 Agent 继续运行。</p>
          <textarea
            aria-label="更正要求"
            value={instruction}
            onChange={(e) => instruct(e.target.value)}
            rows={4}
            maxLength={12000}
            placeholder="说明需要改变的方向"
          />
          <ErrorLine message={action.error} />
          <div className="row wrap">
            <small>群内可见</small>
            <button
              className="primary"
              disabled={!instruction.trim() || action.busy || team.offline}
              onClick={() =>
                void action.run(async () => {
                  await post(
                    base + '/answers/' + correct.id + '/guide',
                    { instruction },
                    undefined,
                    'guide/' + correct.id,
                  )
                  guide(undefined)
                  bottom.current = true
                  paginate('')
                  refresh()
                })
              }
            >
              停止后重新回答
            </button>
          </div>
        </Dialog>
      )}
      {edit && (
        <Dialog title="编辑消息" close={() => editing(undefined)}>
          <textarea
            aria-label="编辑群消息"
            rows={4}
            value={editBody}
            onChange={(e) => editText(e.target.value)}
            maxLength={16000}
          />
          <small>编辑后，使用这条消息的回答会停止。</small>
          <ErrorLine message={action.error} />
          <button
            disabled={action.busy || !editBody.trim()}
            onClick={() =>
              void action.run(async () => {
                await request(base + '/messages/' + edit.id, 'PATCH', { body: editBody }, edit.version)
                editing(undefined)
                refresh()
              })
            }
          >
            保存修改
          </button>
        </Dialog>
      )}
      {deleting && (
        <Dialog title="删除这条消息？" close={() => remove(undefined)}>
          <p>保留回复，停止使用这条消息的回答。</p>
          <ErrorLine message={action.error} />
          <button
            className="danger"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await request(base + '/messages/' + deleting.id, 'DELETE', undefined, deleting.version)
                remove(undefined)
                refresh()
              })
            }
          >
            确认删除
          </button>
        </Dialog>
      )}
    </section>
  )
}

function AttachmentPicker({
  base,
  close,
  choose,
}: {
  base: string
  close: () => void
  choose: (f: ChatAttachment & { label: string }) => void
}) {
  const [items, list] = useState<(ChatAttachment & { size: number; label: string })[]>()
  const [q, search] = useState('')
  const [error, fail] = useState('')
  useEffect(() => {
    let active = true
    const timer = setTimeout(() => {
      request<(ChatAttachment & { size: number; label: string })[]>(
        base + '/attachments?q=' + encodeURIComponent(q),
      )
        .then((data) => {
          if (active) {
            list(data)
            fail('')
          }
        })
        .catch((e) => {
          if (active) fail(e.message)
        })
    }, 120)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [q, base])
  return (
    <Dialog title="引用共享文件" close={close}>
      <small>默认引用原文件的当前版本，接收人打开时重新核验权限。原件撤回后，引用不可用。</small>
      <a className="text-link" href={'#/p/' + base.split('/')[2] + '/files'}>
        去文件工作区另存共享副本，或引用授权目录里的大文件
      </a>
      <input
        value={q}
        placeholder="搜索共享文件"
        onChange={(e) => search(e.target.value)}
        maxLength={128}
      />
      <ErrorLine message={error} />
      {items?.map((f) => (
        <button
          className="row room-file-label"
          key={f.file_id || f.source_ref + '/' + f.file_path + '/' + f.content_sha256}
          onClick={() => choose(f)}
        >
          <span>{sharedLabel(f, f.label)}</span>
          <small>{f.size.toLocaleString()} 字节</small>
        </button>
      ))}
      {items?.length === 0 && <p>没有符合条件的共享文件。在文件工作区可将选中的文件另存为共享副本。</p>}
    </Dialog>
  )
}
