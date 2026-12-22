import { confirmAction } from './confirm'
import { useUploads, useFileCards, readingAttachment, readableNow } from './discussion-files'
import { RecoveryPreview } from './recovery-preview'
import { DiscussionState } from './discussion-state'
import { containsMention } from '@linker/contracts'
import {
  changedRecipients,
  keptMentions,
  matchesPick,
  pickAgent,
  recipients,
  translatePicks,
  replyStatus,
  unavailableTarget,
  type Selection,
} from './selected-agents'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  AtSign,
  Bot,
  ChevronLeft,
  CornerDownRight,
  FileText,
  ListTodo,
  PanelRight,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import type { Detail, FileRef, SessionMention } from '@linker/contracts'
import {
  Dialog,
  Form,
  field,
  Avatar,
  ErrorLine,
  localTime,
  post,
  request,
  useAction,
  type Team,
} from './common'
import { canManage, Blockers, HandOff, events, labels, person, taskCode } from './flow'
import { GuideRun, GuidanceHistory } from './guidance'
import { discussionURL, projectURL } from './inbox'
import { Remember } from './memories'
import { agentLabel, memberLabel } from './identity-labels'
import { deliveryLink, fileLink } from './file-links'

type Item = Detail['events'][number]
type Draft = {
  message: string
  picks?: Selection[]
  mentions: SessionMention[]
  reply_to?: string
  reference?: string
  delivery_round?: number
  source_comment_id?: string
  edit?: string
  version?: number
  answer?: string
}
type Source = FileRef & { id: string }
const blank: Draft = { message: '', mentions: [] }
const eventLabel = (e: Item) => events[e.event_type] || e.event_type
function body(e: Item) {
  if (e.payload_json.deleted) return '原留言已删除'
  return ['message', 'question', 'answer', 'reason', 'note', 'comment']
    .map((k) => e.payload_json[k])
    .filter((v) => typeof v === 'string')
    .join('\n')
}
const author = (team: Team, e: Item) =>
  e.actor_label ??
  (e.actor_agent_id
    ? person(team, e.actor_agent_id) + ' · ' + person(team, null, e.actor_user_id)
    : e.actor_user_id
      ? person(team, null, e.actor_user_id)
      : '系统')
const own = (team: Team, e: Item) =>
  e.actor_membership_id === team.project.membership_id && !e.actor_agent_id
const positions = new Map<string, number>()
const drafts = new Map<string, Draft>()
export function clearConversations() {
  positions.clear()
  drafts.clear()
}
const byTask = (team: Team, tid: string) => projectURL(team.project.id) + '/tasks/' + tid
export function Conversation({
  team,
  taskId,
  back,
  revision,
  focus,
}: {
  team: Team
  taskId: string
  back: string
  revision: number
  focus?: string
}) {
  const [t, set] = useState<Detail>()
  const [sources, link] = useState<Source[]>([])
  const [error, fail] = useState('')
  const url = team.path + '/tasks/' + encodeURIComponent(taskId)
  useEffect(() => {
    let active = true
    void request<Detail>(url)
      .then((result) => {
        if (active) {
          set(result)
          fail('')
        }
      })
      .catch((e) => {
        if (!active) return
        if (e.status === 403 || e.status === 404) {
          set(undefined)
          link([])
        }
        fail(e.message)
      })
    void request<Source[]>(team.path + '/comments?task_id=' + encodeURIComponent(taskId))
      .then((result) => {
        if (active) link(result)
      })
      .catch(() => {
        if (active) link([])
      })
    return () => {
      active = false
    }
  }, [url, revision, team.path, taskId])
  return (
    <>
      <ErrorLine message={error} />
      {error && <button onClick={team.refresh}>重试</button>}
      {t ? (
        <Transcript back={back} task={t} team={team} focus={focus} sources={sources} url={url} />
      ) : (
        !error && <small>正在读取会话…</small>
      )}
    </>
  )
}

function Transcript({
  task: t,
  back,
  team,
  focus,
  sources,
  url,
}: {
  task: Detail
  back: string
  team: Team
  focus?: string
  sources: Source[]
  url: string
}) {
  const [info, show] = useState(false)
  const { busy, error, run } = useAction()
  const feed = useRef<HTMLDivElement>(null)
  const key = team.me.id + '/' + team.project.membership_id + '/' + t.id
  const [draft, setDraft] = useState<Draft>(() => {
    if (!drafts.has(key)) {
      try {
        const saved = sessionStorage.getItem('draft/' + key)
        if (saved) drafts.set(key, JSON.parse(saved))
      } catch {}
    }
    return drafts.get(key) || blank
  })
  const uploads = useUploads(team, 'session/' + key)
  const cards = useFileCards(
    team,
    'event',
    t.events.filter((e) => e.event_type === 'message' && !e.payload_json.deleted).map((e) => e.id),
    t.events,
  )
  const [latest, mark] = useState(false)
  const read = useRef(t.read_seq ?? 0)
  const input = useRef<HTMLTextAreaElement>(null)
  const last = t.events.at(-1)?.seq_no || 0
  const question =
    t.stage === 'waiting_answer' && team.me.id === t.owner_id
      ? t.events.findLast((e) => e.event_type === 'question')
      : undefined
  const taskURL = byTask(team, t.id)
  const topic = discussionURL(team.project.id, t.id)
  const pending = team.overview?.pending.find((p) => p.id === t.id)
  const latestSeen = useRef(0)
  function update(d: Draft) {
    if (d === blank) drafts.delete(key)
    else drafts.set(key, d)
    try {
      if (d === blank) sessionStorage.removeItem('draft/' + key)
      else sessionStorage.setItem('draft/' + key, JSON.stringify(d))
    } catch {}
    setDraft(d)
  }
  const current = (id?: unknown) => t.events.find((e) => e.id === id)
  const reveal = (target: string) =>
    document.getElementById('message-' + target)?.scrollIntoView({ block: 'center' })
  const checkEnd = () => {
    const el = feed.current
    if (!el) return
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 32
    positions.set(key, atEnd ? -1 : el.scrollTop)
    mark(atEnd)
  }
  useLayoutEffect(() => {
    const el = feed.current
    if (!el) return
    if (readingAttachment()) {
      checkEnd()
      return
    }
    const pos = positions.get(key)
    const first = t.events.find(
      (e) =>
        e.seq_no > (t.read_seq || 0) &&
        !own(team, e) &&
        el.querySelector('[data-seq="' + e.seq_no + '"]'),
    )
    if (!latestSeen.current && first && !focus) {
      document.getElementById('message-' + first.id)?.scrollIntoView({ block: 'start' })
    } else if (pos === undefined || pos === -1) el.scrollTop = el.scrollHeight
    else if (latestSeen.current === 0) el.scrollTop = pos
    latestSeen.current = last
    checkEnd()
  }, [last, key])
  useLayoutEffect(() => {
    if (focus) {
      reveal(focus)
      checkEnd()
    }
  }, [focus])
  useEffect(() => {
    const el = feed.current
    if (!el || !last || team.project.controls.recovery) return
    read.current = Math.max(read.current, t.read_seq || 0)
    let timer: number | undefined
    function seen() {
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (!el || !readableNow(el) || el.clientHeight === 0) return
        const frame = el.getBoundingClientRect()
        const bottom = Math.min(frame.bottom, window.innerHeight)
        const top = Math.max(frame.top, 0)
        let seq = 0
        for (const article of el.querySelectorAll<HTMLElement>('[data-seq]')) {
          const box = article.getBoundingClientRect()
          if (box.top >= bottom) break
          if (box.bottom > top) seq = Number(article.dataset.seq)
        }
        if (
          seq &&
          frame.bottom <= window.innerHeight &&
          el.scrollHeight - el.scrollTop - el.clientHeight < 2
        )
          seq = last
        if (!seq || seq <= read.current) return
        const previous = read.current
        read.current = seq
        void post(url + '/session/read', { seq, membership_id: team.project.membership_id })
          .then(() => team.refresh())
          .catch(() => {
            if (read.current === seq) read.current = previous
          })
      }, 140)
    }
    const resize = new ResizeObserver(seen)
    resize.observe(el)
    seen()
    document.addEventListener('visibilitychange', seen)
    el.addEventListener('scroll', seen)
    window.addEventListener('linker-reader-closed', seen)
    window.addEventListener('focus', seen)
    window.addEventListener('scroll', seen)
    return () => {
      clearTimeout(timer)
      resize.disconnect()
      document.removeEventListener('visibilitychange', seen)
      el.removeEventListener('scroll', seen)
      window.removeEventListener('linker-reader-closed', seen)
      window.removeEventListener('focus', seen)
      window.removeEventListener('scroll', seen)
    }
  }, [last, t.read_seq, team.project.membership_id, team.project.controls.recovery, team.refresh, url])
  async function compose(d: Draft) {
    if (
      draft.message.trim() &&
      draft.message !== d.message &&
      d.edit &&
      !(await confirmAction('将当前草稿替换为要编辑的留言？'))
    )
      return
    update(d)
    input.current?.focus()
  }
  async function remove(e: Item) {
    if (!(await confirmAction('删除这条留言的正文？其他人的回复和任务记录将保留。'))) return
    void run(async () => {
      await request(
        url + '/session/messages/' + e.id,
        'DELETE',
        undefined,
        Number(e.payload_json.revision || 1),
      )
      if (draft.edit === e.id) update(blank)
      team.refresh()
    })
  }
  const approvedRecovery = useRef<HTMLInputElement>(null)
  function send(ask?: Selection[]) {
    if ((!draft.message.trim() && (draft.answer || draft.edit || !uploads.has)) || busy) return
    void run(async () => {
      if (draft.answer) {
        if (draft.answer !== question?.id) return
        await post(
          url + '/questions/' + draft.answer + '/answer',
          {
            answer: draft.message,
            recovery_digest: approvedRecovery.current?.checked
              ? approvedRecovery.current.value
              : undefined,
          },
          t.version,
        )
      } else {
        const { edit, version, picks: _, ...payload } = draft
        await request(
          url + '/session/messages' + (edit ? '/' + edit : ''),
          edit ? 'PATCH' : 'POST',
          { ...payload, ask, ...(!edit ? await uploads.payload(ask?.map((t) => t.id)) : {}) },
          version,
        )
      }
      if (!draft.edit && !draft.answer) uploads.clear()
      if (drafts.get(key) === draft) update(blank)
      positions.set(key, -1)
      team.refresh()
      input.current?.focus()
    })
  }
  const steps = t.events.filter((e) =>
    [
      'dispatched',
      'received',
      'started',
      'steer_ready',
      'steer_received',
      'steer_failed',
      'session_fallback',
      'resumed',
      'join_resumed',
      'unblocked',
      'message_edited',
      'message_deleted',
    ].includes(e.event_type),
  )
  const task = (id?: unknown) => team.tasks.find((x) => x.id === id)
  const ref = task(draft.reference)
  const reply = current(draft.reply_to || draft.answer)
  const related = team.tasks.filter(
    (other) => other.id === t.parent_task_id || other.parent_task_id === t.id,
  )
  return (
    <div className="chat-panel">
      <div className="chat-head">
        <a
          className="icon"
          aria-label={
            back.startsWith('#/sessions')
              ? '返回我的会话'
              : back.includes('/tasks/')
                ? '返回任务详情'
                : back.endsWith('/sessions')
                  ? '返回项目会话'
                  : '返回来源页面'
          }
          href={back}
        >
          <ChevronLeft />
        </a>
        <div>
          <strong>{t.title}</strong>
          <small>
            {person(team, null, t.owner_id)} → {person(team, t.assignee_agent_id, t.assignee_user_id)} ·{' '}
            {labels[t.stage]}
          </small>
          <Blockers team={team} t={t} />
        </div>
        <TaskGuide team={team} t={t} url={url} />
        <a className="button" href={taskURL}>
          <ListTodo />
          {taskCode(team, t)}
        </a>
        <button className="icon" aria-label="会话详情" aria-expanded={info} onClick={() => show(!info)}>
          <PanelRight />
        </button>
      </div>
      <div className="chat-split">
        <div className="chat-main">
          <div className="chat-feed" ref={feed} onScroll={checkEnd} role="log" aria-label="任务会话">
            {t.events
              .filter((e) => !steps.includes(e))
              .map((e) => {
                const delivery =
                  e.event_type === 'delivered'
                    ? t.deliveries.find((d) => d.round === e.payload_json.round)
                    : undefined
                const mine = own(team, e),
                  content = body(e)
                const p = e.payload_json
                const linked = task(p.reference)
                const source = p.source as { binding_id: string; content_sha256: string } | undefined
                const file = sources.find(
                  (f) =>
                    f.id === p.source_comment_id &&
                    f.binding_id === source?.binding_id &&
                    f.content_sha256 === source?.content_sha256,
                )
                const round =
                  !!p.delivery_round &&
                  t.events.find(
                    (d) => d.event_type === 'delivered' && d.payload_json.round === p.delivery_round,
                  )
                const quoted = current(p.reply_to || p.question_id)
                const canEdit = mine && e.event_type === 'message' && !p.deleted
                const intro = e.event_type === 'created'
                const detail = delivery?.summary || (intro ? t.goal : content)
                const self = mine && e.event_type === 'message'
                return (
                  <article
                    data-seq={e.seq_no}
                    id={'message-' + e.id}
                    key={e.id}
                    className={'chat-event' + (self ? ' self' : '') + (focus === e.id ? ' focused' : '')}
                  >
                    <div className="event-title">
                      {e.actor_agent_id ? <Bot /> : <Avatar value={author(team, e)} />}
                      <strong>{author(team, e)}</strong>
                      <small>
                        {eventLabel(e)}
                        {p.edited ? ' · 已编辑' : ''}
                      </small>
                      <a href={topic + '/' + e.id} data-tip="定位消息">
                        <small>{localTime(e.created_at)}</small>
                      </a>
                    </div>
                    {quoted && (
                      <button className="chat-quote" onClick={() => reveal(quoted.id)}>
                        <CornerDownRight />
                        {author(team, quoted)} · {(body(quoted) || eventLabel(quoted)).slice(0, 110)}
                      </button>
                    )}
                    {linked && (
                      <a className="chat-quote" href={byTask(team, linked.id)}>
                        <ListTodo />
                        {taskCode(team, linked)} · {linked.title}
                      </a>
                    )}
                    {round && (
                      <button className="chat-quote" onClick={() => reveal(round.id)}>
                        第 {String(p.delivery_round)} 轮交付
                      </button>
                    )}
                    {!!p.source_comment_id &&
                      (file ? (
                        <a className="chat-quote" href={fileLink(team.project.id, file, file.id)}>
                          <FileText />
                          {file.file_path} · {file.content_sha256?.slice(0, 8)}
                        </a>
                      ) : (
                        <small>引用文件已不可用</small>
                      ))}
                    {detail && <p>{detail}</p>}
                    {e.event_type === 'steer_requested' && (
                      <GuidanceHistory
                        value={t.attempts.find((x) => x.id === p.attempt_id)?.guidance}
                        only={p.guidance_id}
                      />
                    )}
                    {p.guidance_error === true && (
                      <small>未能核对本轮引导，旧结果未交付。请核对要求后重新派发。</small>
                    )}
                    {e.event_type === 'message' && !p.deleted && cards(e.id)}
                    <DiscussionState team={team} runs={e.answers} />
                    {intro && steps.length > 0 && (
                      <details className="chat-steps">
                        <summary>处理步骤 · {steps.length}</summary>
                        {steps.map((step) => (
                          <div key={step.id} id={'message-' + step.id}>
                            <small>
                              {localTime(step.created_at)} · {author(team, step)} · {eventLabel(step)}
                            </small>
                          </div>
                        ))}
                      </details>
                    )}
                    {delivery && (
                      <div className="chat-proof">
                        <a href={taskURL + '/r' + delivery.round}>
                          第 {delivery.round} 轮交付 ·{' '}
                          {
                            { pending: '待验收', rejected: '已打回', approved: '已通过' }[
                              delivery.review_decision
                            ]
                          }
                        </a>
                        {delivery.evidence_manifest_json.map((f, n) => (
                          <a
                            key={n}
                            data-tip="在文件工作区打开本轮证据"
                            href={deliveryLink(team.project.id, taskCode(team, t), delivery.round, f, n)}
                          >
                            <FileText />
                            {f.name}
                          </a>
                        ))}
                      </div>
                    )}
                    {!p.deleted && (detail || delivery) && (
                      <div className="chat-actions">
                        <button
                          disabled={busy}
                          onClick={() =>
                            compose({
                              ...draft,
                              edit: undefined,
                              version: undefined,
                              answer: undefined,
                              reply_to: e.id,
                            })
                          }
                        >
                          回复
                        </button>
                        {(e.event_type === 'message' || delivery) &&
                          (team.project.role === 'owner' || t.owner_id === team.me.id) && (
                            <Remember
                              key={Number(p.revision || 1)}
                              team={team}
                              scope="task"
                              task={t.id}
                              source={{
                                id: e.id,
                                seq: e.seq_no,
                                body: detail,
                                version: Number(p.revision || 1),
                              }}
                            />
                          )}
                        {canEdit && (
                          <>
                            <button
                              disabled={busy}
                              onClick={() =>
                                compose({
                                  message: content,
                                  edit: e.id,
                                  version: Number(p.revision || 1),
                                  mentions: (p.mentions as SessionMention[]) || [],
                                  reference: p.reference as string | undefined,
                                  delivery_round: p.delivery_round as number | undefined,
                                  source_comment_id: p.source_comment_id as string | undefined,
                                  reply_to: p.reply_to as string | undefined,
                                })
                              }
                            >
                              <Pencil />
                              编辑
                            </button>
                            <button disabled={busy} className="danger" onClick={() => remove(e)}>
                              <Trash2 />
                              删除
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}
          </div>
          {!latest && (
            <button
              className="chat-jump"
              onClick={() => {
                const el = feed.current!
                el.scrollTop = el.scrollHeight
                checkEnd()
              }}
            >
              回到最新
            </button>
          )}
          <div className="composer-wrap">
            {pending && (
              <div className="chat-todo">
                {question ? (
                  <button
                    onClick={() =>
                      compose({
                        ...draft,
                        edit: undefined,
                        reply_to: undefined,
                        answer: question.id,
                        reference: undefined,
                        source_comment_id: undefined,
                        delivery_round: undefined,
                        mentions: [],
                      })
                    }
                  >
                    回复问题并继续
                  </button>
                ) : (
                  <a href={taskURL}>
                    {
                      {
                        review: '验收或打回',
                        approval: '处理审批',
                        stop: '核对停工',
                        answer: '处理提问',
                      }[pending.action]
                    }{' '}
                    →
                  </a>
                )}
              </div>
            )}
            <ErrorLine message={error} />
            {(draft.edit ||
              reply ||
              draft.answer ||
              draft.reference ||
              draft.delivery_round ||
              draft.source_comment_id) && (
              <div className="chat-context">
                <small>
                  {draft.edit
                    ? '编辑留言'
                    : draft.answer
                      ? '答复后继续执行'
                      : reply
                        ? '回复 ' + author(team, reply)
                        : draft.source_comment_id
                          ? '引用文件 · ' +
                            (sources.find((f) => f.id === draft.source_comment_id)?.file_path ||
                              '文件已不可用')
                          : draft.delivery_round
                            ? '引用第 ' + draft.delivery_round + ' 轮交付'
                            : '引用任务'}
                  {reply ? ' · ' + (body(reply) || eventLabel(reply)).slice(0, 84) : ''}
                  {ref ? ' · ' + taskCode(team, ref) : draft.reference ? ' · 所引任务不可用' : ''}
                </small>
                <button
                  className="icon"
                  aria-label="移除引用或取消编辑"
                  onClick={() =>
                    update(
                      draft.edit
                        ? blank
                        : { message: draft.message, mentions: draft.mentions, picks: draft.picks },
                    )
                  }
                >
                  <X />
                </button>
              </div>
            )}
            {draft.answer &&
              draft.answer === question?.id &&
              t.assignee_agent_id &&
              !t.requires_gpu &&
              !t.requires_code_write && (
                <RecoveryPreview key={draft.answer} path={url} consent={approvedRecovery} />
              )}
            <Composer
              uploads={uploads}
              team={team}
              input={input}
              sources={sources}
              rounds={t.deliveries}
              draft={draft}
              update={update}
              send={send}
              busy={busy}
              blocked={!!((draft.answer && draft.answer !== question?.id) || (draft.reference && !ref))}
            />
          </div>
        </div>
        {info && (
          <div className="chat-info">
            <div className="row">
              <h2>会话详情</h2>
              <button className="icon" aria-label="关闭详情" onClick={() => show(false)}>
                <X />
              </button>
            </div>
            <small>项目成员可见 · {team.project.name}</small>
            <HandOff team={team} t={t} />
            <a href={taskURL}>
              <ListTodo />
              {taskCode(team, t)} · {t.title}
            </a>
            {related.map((x) => (
              <a key={x.id} href={byTask(team, x.id)}>
                {x.id === t.parent_task_id ? '上级' : '子任务'} · {taskCode(team, x)} {x.title}
              </a>
            ))}
            {sources.map((f) => (
              <a key={f.id} href={fileLink(team.project.id, f, f.id)}>
                <FileText />
                {f.file_path} {f.commit_sha?.slice(0, 8)}
              </a>
            ))}
            {t.deliveries.map((d) => (
              <div key={d.round}>
                <a href={taskURL + '/r' + d.round}>
                  第 {d.round} 轮 · {d.summary.slice(0, 70)}
                </a>
                {d.evidence_manifest_json.map((f, n) => (
                  <a key={n} href={deliveryLink(team.project.id, taskCode(team, t), d.round, f, n)}>
                    <FileText />
                    {f.name}
                  </a>
                ))}
              </div>
            ))}
            <a href={projectURL(team.project.id, 'canvas') + '/' + t.id}>查看协作画布</a>
          </div>
        )}
      </div>
    </div>
  )
}

type Candidate = SessionMention & { hint: string }
function Composer({
  uploads,
  team,
  input,
  draft,
  update,
  send,
  busy,
  blocked,
  sources,
  rounds,
}: {
  team: Team
  input: React.RefObject<HTMLTextAreaElement | null>
  draft: Draft
  update: (value: Draft) => void
  uploads: ReturnType<typeof useUploads>
  send: (ask?: Selection[]) => void
  busy: boolean
  blocked: boolean
  sources: Source[]
  rounds: Detail['deliveries']
}) {
  const [menu, popup] = useState<{ from: number; end: number; q: string } | null>(null)
  const [attach, show] = useState(false)
  const quote = (value: Partial<Draft>) => {
    update({
      ...draft,
      reference: undefined,
      delivery_round: undefined,
      source_comment_id: undefined,
      ...value,
    })
    show(false)
    input.current?.focus()
  }
  const [index, select] = useState(0)
  const all: Candidate[] = [
    ...team.members.map((m) => ({
      kind: 'member' as const,
      id: m.id,
      label: m.github_login,
      hint: memberLabel(m),
    })),
    ...team.participants.map((a) => ({
      kind: 'agent' as const,
      id: a.id,
      label: a.name,
      hint: agentLabel(a, team.participants),
    })),
  ]
  const candidates = menu
    ? all
        .filter((r) => (r.label + ' ' + r.hint).toLowerCase().includes(menu.q.toLowerCase()))
        .slice(0, 8)
    : []
  const names = all.map((a) => a.label)
  const valid = draft.mentions.every(
    (m) =>
      all.some((a) => a.id === m.id && a.label === m.label && a.kind === m.kind) &&
      containsMention(draft.message, m.label) &&
      (draft.edit ||
        m.kind !== 'agent' ||
        draft.picks?.some((p) => p.id === m.id && matchesPick(draft.message, p, m.label, names))),
  )
  const canAttach = !draft.edit && !draft.answer
  const disabled =
    busy ||
    blocked ||
    !valid ||
    (canAttach && uploads.invalid) ||
    (!draft.message.trim() && !(canAttach && uploads.has)) ||
    team.project.controls.recovery
  function check(text: string, caret: number) {
    const at = text.slice(0, caret).match(/@([^\s@]*)$/)
    popup(at && !draft.answer ? { from: caret - at[0].length, end: caret, q: at[1] } : null)
    select(0)
    show(false)
  }
  const agents = draft.mentions.filter((m) => m.kind === 'agent')
  const picks = (draft.picks ?? []).filter((p) => agents.some((m) => m.id === p.id))
  const targets = recipients(draft.message, picks, agents)
  const changed = changedRecipients(picks, team.participants)
  const unsupported = unavailableTarget(targets, team.participants)
  function change(message: string, caret: number) {
    const picks = translatePicks(draft.message, message, draft.picks ?? [], caret, names)
    update({
      ...draft,
      message,
      picks,
      mentions: keptMentions(draft.mentions, draft.picks ?? [], picks).filter((m) =>
        containsMention(message, m.label),
      ),
    })
    check(message, caret)
  }
  // Apply the selection with the React commit. A frame callback can run after
  // subsequent keystrokes and move the caret back into an already typed reply.
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    const caret = pendingCaret.current
    if (caret === null) return
    pendingCaret.current = null
    input.current?.focus()
    input.current?.setSelectionRange(caret, caret)
  }, [draft, input])
  function pick(c: Candidate) {
    if (!menu || !c) return
    const start = draft.message.slice(0, menu.from) + '@' + c.label + ' '
    const message = start + draft.message.slice(menu.end)
    const mentions = draft.mentions.filter((m) => m.id !== c.id && containsMention(message, m.label))
    const picks =
      c.kind === 'agent'
        ? pickAgent(
            draft.message,
            message,
            draft.picks ?? [],
            c.id,
            menu.from,
            start.length - 1,
            team.participants.find((a) => a.id === c.id),
          )
        : [
            ...translatePicks(draft.message, message, draft.picks ?? [], start.length),
            { id: c.id, start: menu.from, end: start.length - 1 },
          ]
    update({
      ...draft,
      message,
      picks,
      mentions: [
        ...keptMentions(mentions, draft.picks ?? [], picks),
        { kind: c.kind, id: c.id, label: c.label },
      ],
    })
    popup(null)
    pendingCaret.current = start.length
  }
  return (
    <div className="chat-box" {...(canAttach ? uploads.drop : {})}>
      {canAttach &&
        uploads.tray(unsupported || !valid || changed.length ? [] : targets.map((t) => t.id), busy)}
      {attach && (
        <div className="chat-menu">
          {sources
            .filter((f) => f.content_sha256 && f.binding_id)
            .map((f) => (
              <button key={f.id} onClick={() => quote({ source_comment_id: f.id })}>
                <FileText />
                {f.file_path} · {f.content_sha256?.slice(0, 8)}
              </button>
            ))}
          {rounds.map((d) => (
            <button key={d.round} onClick={() => quote({ delivery_round: d.round })}>
              第 {d.round} 轮交付 · {d.summary.slice(0, 40)}
            </button>
          ))}
          <strong>引用项目任务</strong>
          {team.tasks.map((t) => (
            <button
              key={t.id}
              onClick={() => {
                quote({ reference: t.id })
              }}
            >
              <ListTodo />
              {taskCode(team, t)} · {t.title}
            </button>
          ))}
        </div>
      )}
      {menu && !!candidates.length && (
        <div className="chat-menu" role="listbox" aria-label="提及成员或 Agent">
          {candidates.map((c, i) => (
            <button
              key={c.kind + c.id}
              role="option"
              aria-selected={i === index}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(c)}
            >
              {c.kind === 'agent' ? <Bot /> : <AtSign />}
              {c.hint}
              {c.kind === 'agent' && (
                <small>{replyStatus(team.participants.find((a) => a.id === c.id)!)}</small>
              )}
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={input}
        rows={2}
        maxLength={16000}
        value={draft.message}
        disabled={busy}
        placeholder={draft.answer ? '补充所需信息，回复后继续执行…' : '写留言，@ 提及'}
        aria-label="会话输入框"
        onBlur={() => popup(null)}
        onClick={(e) => check(e.currentTarget.value, e.currentTarget.selectionStart)}
        onChange={(e) => change(e.currentTarget.value, e.currentTarget.selectionStart)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Escape') {
            popup(null)
            show(false)
            return
          }
          if (candidates.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              const next =
                (index + candidates.length + (e.key === 'ArrowDown' ? 1 : -1)) % candidates.length
              select(next)
              e.currentTarget.parentElement
                ?.querySelectorAll('[role=option]')
                [next]?.scrollIntoView({ block: 'nearest' })
              return
            }
            if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
              e.preventDefault()
              pick(candidates[index])
              return
            }
          }
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) popup(null)
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            if (!disabled && (!targets.length || draft.edit || draft.answer)) send()
          }
        }}
      />
      {!!draft.mentions.length && (
        <div className="chat-tags">
          {draft.mentions.map((m) => (
            <button
              key={m.id}
              data-tip="取消提醒"
              onClick={() =>
                update({
                  ...draft,
                  picks: draft.picks?.filter((x) => x.id !== m.id),
                  mentions: draft.mentions.filter((x) => x.id !== m.id),
                })
              }
            >
              @{m.label}
              {m.kind === 'agent' && team.participants.filter((a) => a.name === m.label).length > 1
                ? ' · @' + team.participants.find((a) => a.id === m.id)?.github_login
                : ''}
              <X />
            </button>
          ))}
        </div>
      )}
      {(!valid || blocked || team.project.controls.recovery) && (
        <small role="alert">
          {team.project.controls.recovery
            ? '恢复模式下暂时不能发言。'
            : !valid
              ? '收件人已变更，请移除后重新选择。'
              : '问题或引用已失效，请取消后重试。'}
        </small>
      )}
      {canAttach && valid && unsupported && <small role="status">{unsupported}</small>}
      {canAttach && valid && changed.length > 0 && (
        <small role="alert">
          无法确认原接收设备或授权。请取消{' '}
          {agents
            .filter((m) => changed.some((p) => p.id === m.id))
            .map((m) => '@' + m.label)
            .join('、')}{' '}
          的提醒并重新选择，或仅发送留言。
        </small>
      )}
      <div className="chat-controls">
        {canAttach && uploads.button(busy)}
        {!draft.answer && (
          <>
            <button
              className="icon"
              aria-label="引用项目任务"
              onClick={() => {
                show(!attach)
                popup(null)
              }}
            >
              <Plus />
            </button>
            <button
              className="icon"
              aria-label="提及项目成员或 Agent"
              onClick={() => {
                const el = input.current!
                const pos = el.selectionStart
                change(draft.message.slice(0, pos) + '@' + draft.message.slice(el.selectionEnd), pos + 1)
                pendingCaret.current = pos + 1
              }}
            >
              <AtSign />
            </button>
          </>
        )}
        {draft.answer ? (
          <small>执行者将收到答复</small>
        ) : !draft.edit && !!targets.length ? (
          <button
            className="subtle"
            data-tip="发送问题、引用的原留言与勾选材料"
            disabled={disabled || targets.length > 4 || !!unsupported || !!changed.length}
            onClick={() => send(targets)}
          >
            {targets.length > 4 ? '最多选 4 个 Agent' : '请 ' + targets.length + ' 个 Agent 回答'}
          </button>
        ) : draft.mentions.length ? (
          <small>仅提醒相关成员</small>
        ) : null}
        <button className="primary" disabled={disabled} onClick={() => send()}>
          {busy ? '发送中…' : draft.edit ? '保存' : draft.answer ? '回复并继续' : '发送'}
          <ArrowUp />
        </button>
      </div>
    </div>
  )
}

function TaskGuide({ t, team, url }: { t: Detail; team: Team; url: string }) {
  const [selected, select] = useState<{
    id: string
    version: number
    generation: number
    description: string
  }>()
  const active = t.attempts.find(
    (x) =>
      x.generation === t.generation &&
      ['queued', 'running'].includes(x.status) &&
      x.agent_id &&
      !x.rework_mode,
  )
  const available =
    !!active &&
    canManage(team, t) &&
    !t.deliveries.length &&
    !t.pending_stops &&
    !t.requires_code_write &&
    !t.requires_gpu &&
    ['queued', 'in_progress'].includes(t.stage)
  return (
    <>
      {available && active.guidance?.turn_key && (
        <GuideRun
          team={team}
          run={active.id}
          value={active.guidance}
          label={person(team, active.agent_id, null)}
          scope="项目成员可见"
          task={{ url, generation: t.generation, version: t.version }}
        />
      )}
      {available && (
        <button
          className="subtle"
          disabled={team.offline}
          onClick={() =>
            select({
              id: active.id,
              version: t.version,
              generation: t.generation,
              description: t.description || t.goal,
            })
          }
        >
          {active.guidance?.turn_key ? '停止并重开' : '引导'}
        </button>
      )}
      {selected && (
        <Dialog title="更正本次执行" close={() => select(undefined)}>
          <Form
            label="停止后按新要求执行"
            submit={async (f, operation) => {
              await post(
                url + '/guide',
                { attempt_id: selected.id, generation: selected.generation, goal: field(f, 'goal') },
                selected.version,
                operation,
              )
              select(undefined)
              team.refresh()
            }}
          >
            <label>
              替换任务说明
              <textarea
                name="goal"
                rows={6}
                required
                maxLength={16000}
                defaultValue={selected.description}
              />
            </label>
            <small>保留验收要求，等旧执行确认停止后开启新会话。项目成员可见更正记录。</small>
            {t.version !== selected.version && <p role="alert">任务状态已变更，请关闭后重新核对。</p>}
          </Form>
        </Dialog>
      )}
    </>
  )
}
