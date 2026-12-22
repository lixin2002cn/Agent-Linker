import { useUploads, useFileCards, readingAttachment, readableNow } from './discussion-files'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, Bot, BookOpen, FileText, Send, X } from 'lucide-react'
import type { PrivatePage, ChatMessage, DecisionDigest } from '@linker/contracts'
import { Dialog, ErrorLine, localTime, post, request, useAction, type Team } from './common'
import { agentLabel } from './identity-labels'
import { confirmAction } from './confirm'
import { useChatDraft } from './chat-drafts'
import { discussionURL } from './inbox'
import { GuideRun, GuidanceHistory } from './guidance'
import { Remember } from './memories'
import './private-chat.css'

type Draft = {
  body: string
  agent?: string
  auth?: number
  pairing?: string
  reply?: string
  reselect?: boolean
}
const empty: Draft = { body: '' }
const labels = {
  queued: '排队中',
  running: '正在回答',
  stopping: '正在停止',
  stopped: '已停止',
  failed: '回答失败',
  completed: '已回答',
}

export function PrivateChat({
  team,
  id,
  focus,
  revision,
  back,
}: {
  team: Team
  id?: string
  focus?: string
  revision: number
  back: string
}) {
  const root = team.path + '/private-threads'
  const path = root + '/' + id
  const key = 'draft/private/' + team.project.membership_id + '/' + (id || 'new')
  const { draft, save, receipt } = useChatDraft(key, empty)
  const [page, store] = useState<PrivatePage>()
  const [error, fail] = useState('')
  const [sharing, share] = useState<ChatMessage>()
  const [editing, edit] = useState<ChatMessage>()
  const action = useAction()
  const pane = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<'initial' | 'bottom' | 'hold'>('initial')
  const read = useRef(0)
  const focused = useRef<string | undefined>(undefined)
  const agents = team.participants.filter(
    (a) =>
      a.owner_id === team.me.id &&
      a.mode === 'connector' &&
      a.paired &&
      !!a.pairing_fingerprint &&
      a.capabilities_json.answers === true,
  )
  const target = (a: (typeof agents)[number]) => ({
    agent: a.id,
    auth: a.auth_version,
    pairing: a.pairing_fingerprint,
  })
  const label = (a: (typeof agents)[number]) =>
    agentLabel(a, agents) + ' · 配对 ' + a.pairing_fingerprint?.slice(0, 8)
  const selected = id
    ? agents.find((a) => a.id === page?.agent_id)
    : draft.agent
      ? agents.find(
          (a) =>
            a.id === draft.agent &&
            a.auth_version === draft.auth &&
            a.pairing_fingerprint === draft.pairing,
        )
      : !draft.body && agents.length === 1
        ? agents[0]
        : undefined
  const needsTarget = !id && !selected && !!(draft.agent || draft.body)
  useEffect(() => {
    if (!id) return
    let current = true
    request<PrivatePage>(path)
      .then((data) => {
        if (!current || data.membership_id !== team.project.membership_id) return
        store(data)
        fail('')
      })
      .catch((e) => {
        if (current) {
          store(undefined)
          fail(e.message)
        }
      })
    return () => {
      current = false
    }
  }, [id, path, revision, team.project.membership_id])
  useLayoutEffect(() => {
    const el = pane.current
    if (!page || !el) return
    if (readingAttachment()) {
      scroll.current = 'hold'
      return
    }
    if (focus && focused.current !== focus && /^[1-9]\d*$/.test(focus)) {
      focused.current = focus
      el.querySelector('[data-seq="' + focus + '"]')?.scrollIntoView({ block: 'center' })
    } else if (scroll.current === 'initial' && page.unread) {
      el.querySelector('[data-seq="' + (page.read_seq + 1) + '"]')?.scrollIntoView({ block: 'start' })
    } else if (scroll.current !== 'hold') el.scrollTop = el.scrollHeight
    scroll.current = el.scrollHeight - el.clientHeight - el.scrollTop < 10 ? 'bottom' : 'hold'
  }, [page?.last_seq, focus])
  useEffect(() => {
    const el = pane.current
    if (!el || !page || team.project.controls.recovery) return
    read.current = Math.max(read.current, page.read_seq)
    let timer: number
    const seen = () => {
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (!readableNow(el) || !el.clientHeight) return
        const frame = el.getBoundingClientRect()
        const last = [...el.querySelectorAll<HTMLElement>('[data-seq]')].findLast((node) => {
          const rect = node.getBoundingClientRect()
          return (
            rect.top < Math.min(frame.bottom, window.innerHeight) && rect.bottom > Math.max(frame.top, 0)
          )
        })
        const seq = Number(last?.dataset.seq)
        if (!seq || seq <= read.current) return
        const previous = read.current
        read.current = seq
        void post(path + '/read', { seq, membership_id: page.membership_id })
          .then(team.refresh)
          .catch(() => {
            if (read.current === seq) read.current = previous
          })
      }, 150)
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
      resize.disconnect()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', seen)
      el.removeEventListener('scroll', seen)
      window.removeEventListener('linker-reader-closed', seen)
      window.removeEventListener('focus', seen)
      window.removeEventListener('scroll', seen)
    }
  }, [page, path, team.refresh, team.project.controls.recovery])
  const reply = page?.messages.find((m) => m.id === draft.reply && !m.deleted_at)
  const allowed =
    !!selected && (!id || !!page?.enabled) && !team.project.controls.recovery && !team.offline
  const uploads = useUploads(
    team,
    key +
      '/' +
      (selected ? [selected.id, selected.auth_version, selected.pairing_fingerprint].join('/') : ''),
  )
  useLayoutEffect(() => {
    if (!id && uploads.has && selected && !draft.agent) save({ ...draft, ...target(selected) })
  }, [id, uploads.has, selected?.id, selected?.pairing_fingerprint, draft.agent])
  const cards=useFileCards(team,'chat',page?.messages.filter(m=>!m.deleted_at).map(m=>m.id)??[],page)
  const enabled = allowed && !action.busy && !uploads.invalid && (!!draft.body.trim()||uploads.has) && (!draft.reply || !!reply)
  function send() {
    if (!enabled) return
    const received = receipt()
    void action.run(async () => {
      const b = { body: draft.body, reply_to: draft.reply, ...await uploads.payload([selected!.id]) }
      const result = await post<{ thread_id: string }>(
        id ? path + '/messages' : root,
        id
          ? b
          : {
              ...b,
              agent_id: selected!.id,
              auth_version: selected!.auth_version,
              pairing_fingerprint: selected!.pairing_fingerprint,
              membership_id: team.project.membership_id,
            },
        undefined,
        'private-message',
      )
      uploads.clear()
      if (received()) {
        scroll.current = 'bottom'
        if (!id) location.hash = discussionURL(team.project.id, 'private') + '/' + result.thread_id
      }
      team.refresh()
    })
  }
  if (id && !page) return error ? <ErrorLine message={error} /> : <p>正在读取私人会话…</p>
  const live = (item: ChatMessage) =>
    page?.messages.some((m) => m.id === item.id && m.version === item.version && !m.deleted_at)
  return (
    <section className="chat-room private-chat" aria-label="我的 AI 会话">
      <header className="row wrap">
        <div className="inline">
          <a href={back} aria-label="返回会话" className="icon">
            <ArrowLeft />
          </a>
          <strong>我的 AI 会话</strong>
          {page && <small>{page.agent_label}</small>}
        </div>
        {id && (
          <a className="button" href={discussionURL(team.project.id, 'private')}>
            新会话
          </a>
        )}
      </header>
      <div
        className="room-scroll"
        ref={pane}
        role="log"
        aria-label="私人会话"
        onScroll={(e) => {
          const el = e.currentTarget
          scroll.current = el.scrollHeight - el.scrollTop - el.clientHeight < 10 ? 'bottom' : 'hold'
        }}
      >
        {!id && (
          <div className="empty">
            <Bot />
            <strong>仅你和自己的 Agent 可见</strong>
            <span>可以先在这里推敲，再挑选内容发布到项目群。</span>
            {!agents.length ? (
              <a className="text-link" href={'#/p/' + team.project.id + '/agents'}>
                先授权已配对并支持问答的个人 Agent
              </a>
            ) : (
              <label>
                选择我的 Agent
                <select
                  value={selected?.id || ''}
                  disabled={action.busy}
                  onChange={async (e) => {
                    const next = agents.find((a) => a.id === e.target.value)
                    if (!next) return
                    if (
                      (draft.body || uploads.has || (draft.agent && !selected)) &&
                      !(await confirmAction(
                        '将当前正文交给 ' + label(next) + '？原设备的附件不会转移，请重新选择材料。',
                      ))
                    )
                      return
                    save({ ...draft, ...target(next) })
                  }}
                >
                  <option disabled value="">
                    请选择
                  </option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {label(a)}
                      {a.status === 'online' ? '' : ' · 离线'}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
        {page?.messages.map((m) => {
          const ref = page.messages.find((r) => r.id === m.reply_to)
          const run = page.runs.find((r) => r.message_id === m.id)
          const retry = run && ['failed', 'stopped'].includes(run.status)
          return (
            <article key={m.id} data-seq={m.seq} className={String(m.seq) === focus ? 'room-focus' : ''}>
              <div className="room-avatar">{m.author_agent_id ? <Bot /> : m.author_label[0]}</div>
              <div>
                <div className="inline wrap">
                  <strong>{m.author_label}</strong>
                  <small>
                    {localTime(m.created_at)}
                    {m.edited_at && !m.deleted_at ? ' · 已编辑' : ''}
                  </small>
                </div>
                {!!m.reply_to && !m.deleted_at && (
                  <blockquote>{ref?.body?.slice(0, 120) || '已删除消息'}</blockquote>
                )}
                <p>{m.body ?? '已删除消息'}</p>
                {!m.deleted_at && cards(m.id)}
                {!m.deleted_at && (
                  <div className="room-actions wrap">
                    {allowed && (
                      <button
                        onClick={() => {
                          save({ ...draft, reply: m.id })
                          input.current?.focus()
                        }}
                      >
                        回复
                      </button>
                    )}
                    {!m.author_agent_id && <button onClick={() => edit(m)}>编辑</button>}
                    <Remember key={m.version} team={team} scope="private" source={m} />
                    <button onClick={() => share(m)}>选择内容发布</button>
                    <button
                      onClick={async () => {
                        if (
                          await confirmAction(
                            '删除这条消息并停止相关回答？已发布、下载或发往模型的副本无法远程收回。',
                          )
                        )
                          void action.run(async () => {
                            await request(path + '/messages/' + m.id, 'DELETE', undefined, m.version)
                            team.refresh()
                          })
                      }}
                    >
                      删除
                    </button>
                  </div>
                )}
                {run && (run.status !== 'completed' || !!run.guidance?.history.length) && (
                  <div className="room-run inline wrap">
                    {labels[run.status]}
                    {allowed && m.version === 1 && ['queued', 'running'].includes(run.status) && (
                      <GuideRun
                        team={team}
                        run={run.id}
                        label={run.author_label}
                        value={run.guidance}
                        scope="仅本次私聊可见"
                        restart={path + '/answers/' + run.id + '/guide'}
                      />
                    )}
                    {!['stopping', 'completed'].includes(run.status) &&
                      !run.superseded &&
                      m.version === 1 &&
                      (!retry || allowed) &&
                      (retry && run.requires_materials ? (
                        <button
                          disabled={action.busy}
                          onClick={async () => {
                            if (uploads.has)
                              return action.setError('请先处理草稿里的附件，再重新选择材料。')
                            if (
                              (draft.body || draft.reply) &&
                              !(await confirmAction('用原问题替换当前草稿？需要重新选择并授权材料。'))
                            )
                              return
                            action.setError('')
                            save({ body: m.body ?? '', reselect: true })
                            input.current?.focus()
                          }}
                        >
                          重新选择材料再问
                        </button>
                      ) : (
                        <button
                          disabled={action.busy}
                          onClick={() =>
                            void action.run(async () => {
                              await post(path + '/answers/' + run.id + (retry ? '/retry' : '/cancel'))
                              team.refresh()
                            })
                          }
                        >
                          {retry ? '重试' : '停止'}
                        </button>
                      ))}
                    <GuidanceHistory value={run.guidance} />
                  </div>
                )}
              </div>
            </article>
          )
        })}
      </div>
      <div className="room-input" {...(allowed && !action.busy ? uploads.drop : {})}>
        {uploads.tray(selected ? [selected.id] : [], action.busy)}
        <ErrorLine message={action.error} />
        {needsTarget && (
          <small role="alert">
            草稿接收设备或授权已变更，请重新选择 Agent。正文已保留，原附件不会转移。
          </small>
        )}
        {draft.reselect && <small>已恢复原问题，请重新选择材料并核对授权。</small>}
        {page && !page.enabled && <small>设备或授权已变更。保留历史记录，请新建会话。</small>}
        {draft.reply && (
          <div className="inline">
            <small>回复 · {reply?.body?.slice(0, 96) || '原消息已删除'}</small>
            <button
              className="icon"
              aria-label="取消回复"
              onClick={() => save({ ...draft, reply: undefined })}
            >
              <X />
            </button>
          </div>
        )}
        <textarea
          ref={input}
          disabled={action.busy}
          maxLength={16000}
          value={draft.body}
          aria-label="私人消息"
          placeholder="在项目内私下推敲…"
          onChange={(e) =>
            save({ ...draft, body: e.target.value, ...(!id && selected ? target(selected) : {}) })
          }
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
        />
        <div className="row wrap">
          {uploads.button(!allowed || action.busy)}
          <small>
            {team.project.name} · 仅本人{selected ? '与 ' + agentLabel(selected, agents) : ''} 可见
          </small>
          {allowed && (
            <button className="primary" onClick={send} disabled={!enabled}>
              <Send />
              发送
            </button>
          )}
        </div>
      </div>
      {sharing && live(sharing) && (
        <Publish team={team} message={sharing} path={path} close={() => share(undefined)} />
      )}
      {editing && live(editing) && (
        <Dialog title="编辑私人消息" close={() => edit(undefined)}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const body = new FormData(e.currentTarget).get('body')
              void action.run(async () => {
                await request(path + '/messages/' + editing.id, 'PATCH', { body }, editing.version)
                edit(undefined)
                team.refresh()
              })
            }}
          >
            <textarea required name="body" defaultValue={editing.body || ''} maxLength={16000} />
            <small>修改会停止依赖原文的回答，已发送给模型的内容无法远程收回。</small>
            <ErrorLine message={action.error} />
            <button className="primary" disabled={action.busy}>
              保存
            </button>
          </form>
        </Dialog>
      )}
    </section>
  )
}

type PrivateFile = { id: string; file_path: string; content_sha256: string; size: number }
function Publish({
  team,
  path,
  message,
  close,
}: {
  team: Team
  path: string
  message: ChatMessage
  close: () => void
}) {
  const choices = team.projects.filter((p) => p.project_type === 'collaborative')
  const [dest, select] = useState(team.project.id)
  const target = choices.find((p) => p.id === dest)
  const [files, load] = useState<PrivateFile[]>([])
  const [chosen, choose] = useState<Record<string, string>>({})
  const [lines, mark] = useState<number[]>([])
  const [preview, show] = useState(false)
  const action = useAction()
  const parts = Array.from(message.body!.matchAll(/[^\r\n]+/gu), (m) => ({
    start: m.index!,
    end: m.index! + m[0].length,
    body: m[0],
  })).filter((x) => !!x.body.trim())
  const excerpts = parts.filter((x) => lines.includes(x.start))
  const selected = files.filter((f) => chosen[f.id] !== undefined)
  useEffect(() => {
    let active = true
    request<PrivateFile[]>(team.path + '/private-files')
      .then((list) => {
        if (active) load(list)
      })
      .catch((e) => {
        if (active) action.setError(e.message)
      })
    return () => {
      active = false
    }
  }, [team.path])
  return (
    <Dialog title={preview ? '确认发布范围' : '选择发布内容'} close={close}>
      {!preview ? (
        <div className="private-share">
          <label>
            发布到项目群
            <select value={target?.id || ''} onChange={(e) => select(e.target.value)}>
              <option value="">选择项目</option>
              {choices.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name} · {p.prefix}
                </option>
              ))}
            </select>
          </label>
          <strong>选中要发布的段落</strong>
          {parts.map((part) => (
            <label className="inline" key={part.start}>
              <input
                type="checkbox"
                checked={lines.includes(part.start)}
                onChange={(e) =>
                  mark(e.target.checked ? [...lines, part.start] : lines.filter((x) => x !== part.start))
                }
              />
              {part.body}
            </label>
          ))}
          {!!files.length && <strong>附上「我的文件」副本</strong>}
          {files.map((f) => (
            <div key={f.id}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={chosen[f.id] !== undefined}
                  onChange={(e) => {
                    const next = { ...chosen }
                    if (e.target.checked) next[f.id] = f.file_path.split('/').at(-1)!
                    else delete next[f.id]
                    choose(next)
                  }}
                />
                {f.file_path} · {f.content_sha256.slice(0, 8)}
              </label>
              {chosen[f.id] !== undefined && (
                <input
                  aria-label="副本文件名"
                  value={chosen[f.id]}
                  onChange={(e) => choose({ ...chosen, [f.id]: e.target.value })}
                />
              )}
            </div>
          ))}
          <button
            className="primary"
            disabled={!target || !excerpts.length || selected.some((f) => !chosen[f.id]?.trim())}
            onClick={() => show(true)}
          >
            预览发布
          </button>
        </div>
      ) : (
        target && (
          <div className="private-share">
            <strong>
              {target.name} · {target.prefix} · 全体项目成员可见
            </strong>
            <p>{excerpts.map((x) => x.body).join('\n\n')}</p>
            {selected.map((f) => (
              <span key={f.id}>
                <FileText />
                {chosen[f.id]} · {f.content_sha256.slice(0, 8)}
              </span>
            ))}
            <small>
              只发布以上片段和附件副本。私聊、提及和执行权限不会一起转发。已发布的副本留在目标项目。
            </small>
            <div className="row">
              <button onClick={() => show(false)}>重新选择</button>
              <button
                className="primary"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    const result = await post<{ seq: number }>(
                      path + '/publish',
                      {
                        audience: 'project',
                        destination_project_id: target.id,
                        destination_membership_id: target.membership_id,
                        message_id: message.id,
                        version: message.version,
                        excerpts: excerpts.map(({ start, end }) => ({ start, end })),
                        files: selected.map((f) => ({
                          id: f.id,
                          content_sha256: f.content_sha256,
                          name: chosen[f.id],
                        })),
                      },
                      undefined,
                      'publish-private',
                    )
                    close()
                    team.refresh()
                    location.hash = discussionURL(target.id, 'room') + '/' + result.seq
                  })
                }
              >
                确认发布
              </button>
            </div>
          </div>
        )
      )}
      <ErrorLine message={action.error} />
    </Dialog>
  )
}

export function RoomSummaryPanel({
  team,
  revision,
  message,
}: {
  team: Team
  revision: number
  message?: ChatMessage
}) {
  const [open, show] = useState(false)
  const [summary, store] = useState<DecisionDigest>()
  const action = useAction()
  const close = () => {
    show(false)
    store(undefined)
    action.setError('')
  }
  useEffect(() => {
    if (!open || message) return
    let active = true
    request<DecisionDigest>(team.path + '/room/summary')
      .then((r) => {
        if (active) store(r)
      })
      .catch((e) => {
        if (active) {
          store(undefined)
          action.setError(e.message)
        }
      })
    return () => {
      active = false
    }
  }, [open, revision, team.path, !!message])
  const title = message ? '提议项目决定' : '摘要与决定'
  const anchor = (seq: number) => discussionURL(team.project.id, 'room') + '/' + seq
  return (
    <>
      <button aria-label={title} onClick={() => show(true)}>
        {message ? (
          '提议决定'
        ) : (
          <>
            <BookOpen />
            <span>{title}</span>
          </>
        )}
      </button>
      {open && (
        <Dialog title={title} close={close}>
          <div className="private-share">
            {message ? (
              <form
                key={message.version}
                onSubmit={(e) => {
                  e.preventDefault()
                  const body = new FormData(e.currentTarget).get('decision')
                  void action.run(async () => {
                    await post(team.path + '/decisions', {
                      message_id: message.id,
                      version: message.version,
                      body,
                    })
                    team.refresh()
                    close()
                  })
                }}
              >
                <blockquote>
                  {message.author_label} · {message.body?.slice(0, 300)}
                </blockquote>
                <label>
                  拟议内容
                  <textarea
                    name="decision"
                    defaultValue={message.body?.slice(0, 1500)}
                    required
                    maxLength={1500}
                  />
                </label>
                <small>项目负责人确认后生效。原消息编辑或删除后，本条决定将自动撤销。</small>
                <button className="primary" disabled={action.busy}>
                  提交提议
                </button>
              </form>
            ) : (
              summary && (
                <>
                  <strong>项目决定</strong>
                  {!summary.decisions.length && (
                    <small>选择群消息下方的「提议决定」提交给项目负责人。</small>
                  )}
                  {summary.decisions.map((d) => (
                    <div key={d.id}>
                      <p>{d.body}</p>
                      <div className="inline wrap">
                        <a className="text-link" href={anchor(d.seq)} onClick={close}>
                          原消息 #{d.seq}
                        </a>
                        <small>{d.state === 'proposed' ? '待确认' : '已确认'}</small>
                        {(['confirm', 'withdraw'] as const).map((actionName) => {
                          const confirm = actionName === 'confirm'
                          const owner = team.project.role === 'owner'
                          if (
                            confirm
                              ? !owner || d.state !== 'proposed'
                              : !owner &&
                                (d.state !== 'proposed' || d.proposed_by !== team.project.membership_id)
                          )
                            return null
                          return (
                            <button
                              key={actionName}
                              disabled={action.busy}
                              onClick={() =>
                                void action.run(async () => {
                                  await post(team.path + '/decisions/' + d.id + '/' + actionName)
                                  team.refresh()
                                })
                              }
                            >
                              {confirm ? '确认决定' : '撤销'}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  <strong>近期群聊摘录</strong>
                  <small>
                    按当前可见范围从最近 24
                    条消息重新提取，点击查看原文。已下载或发往模型的内容无法远程收回。
                  </small>
                  {summary.sources.map((s) => (
                    <a href={anchor(s.seq)} key={s.id} onClick={close}>
                      <small>
                        #{s.seq} · {s.author_label} · 第 {s.version} 版
                      </small>
                      <p>{s.excerpt}</p>
                      {s.files.map((f) => (
                        <small key={f.file_path}>
                          {f.file_path} · {f.content_sha256.slice(0, 8)}
                        </small>
                      ))}
                    </a>
                  ))}
                </>
              )
            )}
            <ErrorLine message={action.error} />
          </div>
        </Dialog>
      )}
    </>
  )
}
