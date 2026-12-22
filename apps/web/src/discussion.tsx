import { confirmAction } from './confirm'
import { useUploads, useFileCards, readableNow } from './discussion-files'
import { containsMention } from '@linker/contracts'
import { DiscussionState } from './discussion-state'
import {
  changedRecipients,
  modelBindings,
  keptMentions,
  matchesPick,
  pickAgent,
  recipients,
  translatePicks,
  replyStatus,
  unavailableTarget,
  type Selection,
} from './selected-agents'
import { createPortal } from 'react-dom'
import { useRef, useEffect, useState, useLayoutEffect } from 'react'
import { ArrowUp, Bot, CheckCircle2, FileCheck2, MessageSquare, UserRound, X } from 'lucide-react'
import type {
  FileComment,
  Anchor,
  FilePreview,
  Mention,
  FileRef,
  HighlightColor,
} from '@linker/contracts'
import { Dialog, ErrorLine, Form, field, localTime, post, request, useAction, type Team } from './common'
import { labels, taskCode } from './flow'
import { materialFields, TransferExecutor } from './task-materials'
import { draftScope, restoreDraft, saveDraft, acknowledgeDraft } from './comment-drafts'
import { excerpt, fileLink, fileQuery, locationNote } from './file-links'
import './selection-grants.css'

function materialLabel(anchor: Anchor, preview: FilePreview) {
  switch (anchor.type) {
    case 'image':
      return /\.(png|jpe?g|webp)$/i.test(preview.file_path) ? '仅发送框选区域' : undefined
    case 'pdf':
      return anchor.rect ? `仅发送第 ${anchor.page} 页框选区域` : `发送 PDF 第 ${anchor.page} 页图片`
    case 'docx':
    case 'pptx':
      return `发送第 ${anchor.page} 页图片`
    case 'xlsx':
      return `仅发送 ${anchor.sheet} · ${anchor.cell} 的值和坐标`
    default:
      return undefined
  }
}

function Transfer({
  team,
  preview,
  note,
  close,
}: {
  team: Team
  preview: FilePreview
  note: FileComment
  close: () => void
}) {
  return (
    <Dialog title="转为只读任务" close={close}>
      <Form
        label="确认转为任务"
        submit={async (f, operation) => {
          const [kind, id] = field(f, 'executor').split('/')
          await post(
            team.path + '/comments/' + note.id + '/to-task',
            {
              title: field(f, 'title'),
              goal: field(f, 'goal'),
              ...materialFields(f),
              [kind === 'agent' ? 'assignee_agent_id' : 'assignee_user_id']: id,
              dispatch: f.has('dispatch'),
            },
            note.version,
            operation,
          )
          team.refresh()
          close()
        }}
      >
        <div className="notice">
          <strong>
            {preview.file_path}
            {preview.commit_sha ? ' · ' + preview.commit_sha.slice(0, 8) : ''}
          </strong>
          <p>{note.body || '文件高亮'}</p>
          <small>项目成员可见标题、摘要与交付结果。原文件和附件权限不变。模型材料需逐件授权。</small>
        </div>
        <label>
          任务标题
          <input required name="title" maxLength={240} defaultValue="复核文件批注" />
        </label>
        <label>
          公开摘要与验收要求
          <textarea
            required
            name="goal"
            maxLength={16000}
            rows={4}
            defaultValue="请核对批注涉及的内容，给出结论和依据。"
          />
        </label>
        <TransferExecutor team={team} origin="comment" message={note.id} version={note.version} />
        <small>验收人 · 你</small>
        <label className="check">
          <input type="checkbox" name="dispatch" />
          创建后立即派发
        </label>
      </Form>
    </Dialog>
  )
}
type Props = {
  focusRequest?: number
  personal?: boolean
  team: Team
  notes: FileComment[]
  preview: FilePreview
  draft?: Anchor
  pick: (a?: Anchor) => void
  stale: string[]
  focus?: string
  locate: (n: FileComment) => void
  composeAt: (n?: FileComment) => void
  read: () => void
  target?: string
}
type Mode = { type: 'reply' | 'edit' | 'move'; note: FileComment }
import { agentLabel, memberLabel } from './identity-labels'
type Candidate = Mention & { name: string; description: string }
export function Discussion({
  focusRequest,
  personal,
  team,
  notes,
  preview,
  draft,
  pick,
  stale,
  focus,
  locate,
  composeAt,
  read,
  target,
}: Props) {
  const path = team.path + '/comments',
    input = useRef<HTMLTextAreaElement>(null)
  const scope = draftScope(team.me.id, team.project.id, team.project.membership_id, preview)
  const editPrefix = scope + 'edit/'
  function keyFor(target?: Mode) {
    if (!target) return scope + 'root'
    if (target.type === 'reply') return scope + target.note.id
    if (target.type === 'edit') return editPrefix + target.note.id + '/' + target.note.version
  }
  const [initial] = useState(() => restoreDraft(scope + 'root'))
  const [mode, change] = useState<Mode>(),
    [link, transfer] = useState<FileComment>(),
    [body, set] = useState(initial?.body ?? '')
  const [tagged, tag] = useState<Mention[]>(initial?.tagged ?? [])
  const [chosen, selectAgents] = useState<Selection[]>(initial?.picks ?? [])
  useEffect(() => {
    if (focusRequest) input.current?.focus()
  }, [focusRequest])
  const [at, suggest] = useState<{ start: number; end: number; q: string }>(),
    [cursor, move] = useState(0)
  const action = useAction()
  const [status, filter] = useState<'all' | 'open' | 'resolved'>('all')
  const [color, tint] = useState<HighlightColor>(initial?.color ?? 'yellow')
  const editing = mode?.type === 'edit' ? mode.note : undefined
  const liveEdit = editing && notes.find((n) => n.id === editing.id)
  const outdated = !!editing && (!liveEdit || liveEdit.version !== editing.version)
  const modified =
    !!editing &&
    (body !== (editing.body ?? '') ||
      color !== editing.highlight_color ||
      JSON.stringify(tagged) !== JSON.stringify(editing.mentions_json))
  const currentDraft = useRef<ReturnType<typeof saveDraft> | undefined>(undefined)
  useLayoutEffect(() => {
    if (initial?.anchor) pick(initial.anchor)
  }, [])
  useLayoutEffect(() => {
    currentDraft.current = saveDraft(keyFor(mode), {
      body: editing && !modified ? '' : body,
      tagged,
      picks: chosen,
      color,
      // A highlight may have no text. Keep its color-only edit even then.
      anchor: !mode ? draft : editing && modified ? (editing.anchor_json ?? undefined) : undefined,
    })
  }, [scope, mode, body, tagged, chosen, color, draft, modified])
  const [copied, copiedLink] = useState('')
  const [copyError, manual] = useState('')
  const [now, clock] = useState(Date.now())
  const waiting = notes.some(
    (n) =>
      n.deleted_at &&
      n.undo_expires_at &&
      Date.parse(n.undo_expires_at) > Date.now() &&
      n.author_membership_id === team.project.membership_id,
  )
  useEffect(() => {
    if (!waiting) return
    const t = setInterval(() => clock(Date.now()), 500)
    return () => clearInterval(t)
  }, [waiting])
  useEffect(() => {
    if (target) filter('all')
  }, [target])
  useEffect(() => {
    if (target) document.getElementById('comment-' + target)?.scrollIntoView({ block: 'nearest' })
  }, [target, notes.length, status])
  const people: Candidate[] = personal
    ? []
    : [
        ...team.members.map((m) => ({
          type: 'member' as const,
          id: m.id,
          name: m.github_login,
          description: memberLabel(m),
        })),
        ...team.participants.map((a) => ({
          type: 'agent' as const,
          id: a.id,
          name: a.name,
          description: agentLabel(a, team.participants),
        })),
      ]
  const matches = at
    ? people.filter((p) => (p.name + ' ' + p.description).toLowerCase().includes(at.q))
    : []
  const url = (n: FileComment) => path + '/' + n.id
  const names = people.map((p) => p.name)
  const invalidPicks = tagged.filter((m) => {
    const person = people.find((p) => p.type === m.type && p.id === m.id)
    if (!person) return true
    const ranges = chosen.filter((t) => t.id === m.id)
    if (!ranges.length) return !mode?.note || mode.type !== 'edit'
    return !ranges.some((t) => matchesPick(body, t, person.name, names))
  })
  const agentPicks = chosen.filter(
    (t) =>
      tagged.some((m) => m.id === t.id && m.type === 'agent') &&
      matchesPick(body, t, people.find((p) => p.id === t.id)?.name, names),
  )
  const targets = recipients(body, agentPicks, tagged)
  const changed = changedRecipients(agentPicks, team.participants)
  const unsupported = unavailableTarget(targets, team.participants)
  const blocked = !!(unsupported || invalidPicks.length || changed.length)
  const canAttach = !mode || mode.type === 'reply'
  const rootNote = mode?.type === 'reply' ? locationNote(notes, mode.note) : undefined
  const selection = !mode
    ? draft
    : rootNote?.content_sha256 === preview.content_sha256
      ? rootNote.anchor_json
      : undefined
  const pageBeyondLimit =
    !!selection &&
    (selection.type === 'pdf' || selection.type === 'docx' || selection.type === 'pptx') &&
    selection.page > 500
  const material = selection && materialLabel(selection, preview)
  const audienceKey = JSON.stringify([
    scope,
    preview.content_sha256,
    mode?.note.id,
    selection,
    blocked,
    modelBindings(
      targets.map((t) => t.id),
      team.participants,
    ),
  ])
  const [grant, setGrant] = useState<{ key: string; ids: string[] }>()
  const selectedIds = grant?.key === audienceKey ? grant.ids : []
  useEffect(() => {
    setGrant((current) => (current?.key === audienceKey ? current : undefined))
  }, [audienceKey])
  const uploads = useUploads(team, (keyFor(mode) ?? scope + '/editing') + '/' + preview.content_sha256)
  const cards = useFileCards(
    team,
    'comment',
    notes.filter((n) => !n.deleted_at).map((n) => n.id),
    notes,
  )
  function begin(next?: Mode) {
    setGrant(undefined)
    const key = keyFor(next)
    const saved = key ? restoreDraft(key) : undefined
    selectAgents(saved?.picks ?? [])
    change(next)
    composeAt(next?.type === 'reply' || next?.type === 'edit' ? next.note : undefined)
    set(saved?.body ?? (next?.type === 'edit' ? (next.note.body ?? '') : ''))
    pick(next?.type === 'edit' ? undefined : saved?.anchor)
    suggest(undefined)
    tag(saved?.tagged ?? (next?.type === 'edit' ? next.note.mentions_json : []))
    tint(saved?.color ?? next?.note.highlight_color ?? 'yellow')
    if (next?.type === 'move') read()
    else if (next) input.current?.focus()
  }
  useLayoutEffect(() => {
    // A temporary history request failure also yields an empty list. Only a
    // positive deletion/ownership change is a reason to discard the edit.
    const removed = new Set(
      notes
        .filter(
          (n) =>
            n.deleted_at || n.author_membership_id !== team.project.membership_id || n.author_agent_id,
        )
        .map((n) => n.id),
    )
    if (!removed.size) return
    try {
      for (const key of Object.keys(sessionStorage))
        if (key.startsWith(editPrefix) && removed.has(key.slice(editPrefix.length).split('/')[0]))
          sessionStorage.removeItem(key)
    } catch {
      /* Tab storage can be disabled. */
    }
    if (editing && removed.has(editing.id)) begin()
  }, [editing, notes, editPrefix, team.project.membership_id])
  async function cancelMode() {
    if (!mode) return pick()
    const active = currentDraft.current
    if (modified && !(await confirmAction('放弃这条评论尚未保存的修改？'))) return
    if (active !== currentDraft.current) return
    if (editing && active) acknowledgeDraft(active)
    begin()
  }
  function check(text: string, end: number) {
    const m = text.slice(0, end).match(/@([^\s@]*)$/)
    suggest(m ? { start: end - m[0].length, end, q: m[1].toLowerCase() } : undefined)
    move(0)
  }
  const caret = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    if (caret.current === undefined) return
    input.current?.focus()
    input.current?.setSelectionRange(caret.current, caret.current)
    caret.current = undefined
  }, [body, chosen])
  function insert(person: Candidate) {
    if (!at || !person) return
    const before = body.slice(0, at.start) + '@' + person.name + ' '
    const next = before + body.slice(at.end)
    const ranges =
      person.type === 'agent'
        ? pickAgent(
            body,
            next,
            chosen,
            person.id,
            at.start,
            before.length - 1,
            team.participants.find((a) => a.id === person.id),
          )
        : [
            ...translatePicks(body, next, chosen, before.length),
            { id: person.id, start: at.start, end: before.length - 1 },
          ]
    selectAgents(ranges)
    set(next)
    tag([
      ...keptMentions(tagged, chosen, ranges).filter((p) => p.id !== person.id),
      { id: person.id, type: person.type },
    ])
    suggest(undefined)
    caret.current = before.length
  }
  const binding = Object.fromEntries(new URLSearchParams(fileQuery(preview))) as FileRef
  function send(ask?: Selection[]) {
    if (outdated) return
    if (action.busy || team.offline || invalidPicks.length || (ask && blocked)) return
    const sent = currentDraft.current
    const colorOnly =
      mode?.type === 'edit' && mode.note.anchor_json && body.trim() === (mode.note.body ?? '')
    if (
      !sent ||
      (canAttach && uploads.invalid) ||
      (mode?.type === 'move'
        ? !draft
        : !body.trim() && !colorOnly && !(canAttach && uploads.has) && (!draft || mode))
    )
      return
    void action.run(async () => {
      const mentions_json = tagged.filter((m) =>
        people.some((p) => p.id === m.id && p.type === m.type && containsMention(body, p.name)),
      )
      if (mode?.type === 'edit')
        await request(
          url(mode.note),
          'PATCH',
          colorOnly
            ? { highlight_color: color }
            : { body, mentions_json, highlight_color: mode.note.anchor_json ? color : undefined },
          mode.note.version,
        )
      else if (mode?.type === 'move')
        await request(
          url(mode.note),
          'PATCH',
          {
            content_sha256: preview.content_sha256,
            anchor_json: draft,
            mark_hidden: false,
            highlight_color: color,
          },
          mode.note.version,
        )
      else
        await post(path, {
          ...binding,
          content_sha256: preview.content_sha256,
          anchor_json: mode ? undefined : draft,
          highlight_color: !mode && draft ? color : undefined,
          body,
          mentions_json,
          ask,
          share_selection:
            ask && material && selectedIds.length
              ? { anchor: selection, recipients: selectedIds }
              : undefined,
          parent_comment_id: mode?.note.id,
          ...(await uploads.payload(ask?.map((t) => t.id))),
        })
      if (canAttach) uploads.clear()
      acknowledgeDraft(sent)
      if (currentDraft.current === sent) {
        if (!mode || mode.type === 'reply') filter('all')
        begin()
      }
      team.refresh()
    })
  }
  function mutate(n: FileComment, method: string, fields?: object) {
    void action.run(async () => {
      await request(url(n) + (method === 'POST' ? '/restore' : ''), method, fields, n.version)
      team.refresh()
    })
  }
  const roots = notes.filter((n) => !n.parent_comment_id)
  const activeRoots = new Set(
    notes.filter((n) => !n.deleted_at || n.linked_task_id).map((n) => n.root_comment_id ?? n.id),
  )
  const displayed = roots.filter(
    (n) => status === 'all' || (activeRoots.has(n.id) && n.resolved === (status === 'resolved')),
  )
  useEffect(() => {
    if (team.offline || team.project.controls.recovery || !notes.some((n) => n.unread_event)) return
    const observer = new IntersectionObserver((entries) => {
      if (document.hidden) return
      const events: string[] = []
      for (const entry of entries) {
        const event = entry.target.getAttribute('data-unread')
        if (!entry.isIntersecting || !event || !readableNow(entry.target)) continue
        observer.unobserve(entry.target)
        events.push(event)
        if (events.length === 100) break
      }
      if (events.length)
        void post(team.path + '/file-threads/read', {
          events,
          membership_id: team.project.membership_id,
        })
          .then(team.refresh)
          .catch(() => {
            // The next file refresh returns any unread changes for another attempt.
          })
    })
    const watch = () => {
      observer.disconnect()
      if (document.hidden) return
      for (const n of notes) {
        const heading =
          n.unread_event &&
          document.getElementById('comment-' + n.id)?.querySelector(':scope > [data-unread]')
        if (heading) observer.observe(heading)
      }
    }
    watch()
    document.addEventListener('visibilitychange', watch)
    window.addEventListener('focus', watch)
    window.addEventListener('linker-reader-closed', watch)
    return () => {
      window.removeEventListener('focus', watch)
      window.removeEventListener('linker-reader-closed', watch)
      document.removeEventListener('visibilitychange', watch)
      observer.disconnect()
    }
  }, [notes, status, team.path, team.offline, team.project.controls.recovery, team.refresh])
  async function copyLink(n: FileComment) {
    const href = new URL(fileLink(team.project.id, n, n.id), location.href).href
    manual('')
    try {
      await navigator.clipboard.writeText(href)
      copiedLink(n.id)
      setTimeout(() => copiedLink(''), 2000)
    } catch {
      manual(href)
    }
  }
  function note(n: FileComment, nested = false): React.ReactNode {
    const mine = n.author_membership_id === team.project.membership_id,
      child = notes.filter((m) => m.parent_comment_id === n.id)
    const root = locationNote(notes, n)
    const anchor = root?.anchor_json
    const office = !!anchor && ['xlsx', 'docx', 'pptx'].includes(anchor.type)
    const historical = office && n.content_sha256 !== preview.content_sha256
    const undo = mine && n.deleted_at && n.undo_expires_at && Date.parse(n.undo_expires_at) > now
    return (
      <div
        key={n.id}
        id={'comment-' + n.id}
        className={
          'discussion-note ' +
          (nested ? 'reply ' : '') +
          ((focus || target) === n.id ? 'highlighted' : '')
        }
      >
        <div className="row" data-unread={n.unread_event}>
          <strong>
            {n.author_display_name} · @{n.author}
            {n.author_agent_id && <small> · {n.author_agent_name} 代发</small>}
          </strong>
          {n.resolved && <small className="resolved">已解决</small>}
          <small>{localTime(n.created_at)}</small>
        </div>
        {root && anchor && (!nested || office) && (
          <button
            className="quote"
            data-mark={root.highlight_color}
            disabled={historical}
            onClick={() => locate(n)}
          >
            <span>{excerpt(anchor)}</span>
            {root.mark_hidden && <small>高亮已移除</small>}
            {historical ? (
              <small>此位置仅适用于原版本</small>
            ) : (
              stale.includes(root.id) && <small className="changed">原文已更新 · 请重新定位</small>
            )}
          </button>
        )}
        {n.deleted_at ? <p className="removed">原评论已删除</p> : <p>{n.body || '标记了此处'}</p>}
        {!n.deleted_at && n.selection_recipients?.length ? (
          <small className="selection-sent">本次选区授权 · {n.selection_recipients.join('、')}</small>
        ) : null}
        {!n.deleted_at && cards(n.id)}
        <DiscussionState team={team} runs={n.answers} />
        {n.task && (
          <a className="linked-task" href={'#/p/' + team.project.id + '/tasks/' + n.linked_task_id}>
            <strong>
              <CheckCircle2 />
              {taskCode(team, n.task)} · {labels[n.task.stage]}
            </strong>
            <span>{n.task.title}</span>
            {n.task.deliveries.map((d) => (
              <span key={d.round}>
                <FileCheck2 />第 {d.round} 轮 ·{' '}
                {{ pending: '待验收', approved: '已通过', rejected: '已打回' }[d.review_decision]}
                <br />
                {d.summary}
              </span>
            ))}
            <span>{n.task.deliveries.length ? '查看交付结果' : '查看任务'} ↗</span>
          </a>
        )}
        <div className="note-tools">
          {undo && <button onClick={() => mutate(n, 'POST', {})}>撤销删除</button>}
          {!nested && activeRoots.has(n.id) && (
            <button
              disabled={team.offline || action.busy}
              onClick={() =>
                void action.run(async () => {
                  await post(url(n) + '/resolution', { resolved: !n.resolved }, n.version)
                  team.refresh()
                })
              }
            >
              {n.resolved ? '重新打开' : '解决'}
            </button>
          )}
          {!n.deleted_at && (
            <>
              {n.content_sha256 === preview.content_sha256 && (
                <button onClick={() => begin({ type: 'reply', note: n })}>回复</button>
              )}
              {!personal && !n.task && <button onClick={() => transfer(n)}>转为任务</button>}
              {mine && (
                <>
                  {!n.author_agent_id && (
                    <button onClick={() => begin({ type: 'edit', note: n })}>编辑</button>
                  )}
                  {!n.author_agent_id && n.anchor_json && (
                    <button onClick={() => mutate(n, 'PATCH', { mark_hidden: !n.mark_hidden })}>
                      {n.mark_hidden ? '恢复高亮' : '移除高亮'}
                    </button>
                  )}
                  {!n.author_agent_id && n.anchor_json && !historical && stale.includes(n.id) && (
                    <button onClick={() => begin({ type: 'move', note: n })}>重新定位</button>
                  )}
                  <button
                    className="danger"
                    onClick={async () => {
                      if (
                        await confirmAction(
                          '删除这条评论及高亮？如只需移除标记，请用「移除高亮」。将保留 ' +
                            child.length +
                            ' 条直接回复及关联任务。30 秒内可撤销。',
                        )
                      )
                        mutate(n, 'DELETE')
                    }}
                  >
                    删除
                  </button>
                </>
              )}
            </>
          )}
          <button onClick={() => void copyLink(n)}>{copied === n.id ? '已复制' : '复制链接'}</button>
        </div>
        {child.map((m) => note(m, true))}
      </div>
    )
  }
  return (
    <div className="discussion">
      <h2>
        <MessageSquare /> 讨论 <small>{notes.length}</small>
        <select
          aria-label="筛选讨论"
          value={status}
          onChange={(e) => filter(e.target.value as typeof status)}
        >
          <option value="all">全部</option>
          <option value="open">
            未解决 · {roots.filter((n) => activeRoots.has(n.id) && !n.resolved).length}
          </option>
          <option value="resolved">
            已解决 · {roots.filter((n) => activeRoots.has(n.id) && n.resolved).length}
          </option>
        </select>
      </h2>
      {copyError && (
        <input readOnly aria-label="复制讨论链接" value={copyError} onFocus={(e) => e.target.select()} />
      )}
      <div className="note-list">
        {!notes.length && (
          <div className="file-hint">
            <p>
              {preview.format === 'xlsx'
                ? '选择评论工具后点击单元格'
                : preview.format === 'docx' || preview.format === 'pptx'
                  ? '选择评论工具后批注当前页'
                  : preview.format === 'image' || preview.format === 'pdf'
                    ? '选择评论工具后框选区域'
                    : '可评论整份文件或使用标注工具'}
            </p>
          </div>
        )}
        {!!notes.length && !displayed.length && <div className="file-hint">没有符合条件的讨论</div>}
        {displayed.filter((n) => n.content_sha256 === preview.content_sha256).map((n) => note(n))}
        {displayed.some((n) => n.content_sha256 !== preview.content_sha256) && <h3>历史版本的讨论</h3>}
        {displayed
          .filter((n) => n.content_sha256 !== preview.content_sha256)
          .map((n) => (
            <div key={n.id}>
              <small>SHA-256 {n.content_sha256.slice(0, 10)}</small>
              {note(n)}
            </div>
          ))}
      </div>
      <div className="compose" {...(canAttach ? uploads.drop : {})}>
        {canAttach && uploads.tray(blocked ? [] : targets.map((t) => t.id), action.busy)}
        <ErrorLine message={action.error} />
        {outdated && <small role="alert">原评论已更新或暂不可用，请复制修改内容后重新编辑。</small>}
        {invalidPicks.length > 0 && (
          <div role="alert">
            提及对象已变更，请清除失效提醒后重新选择。
            <button
              onClick={() => {
                tag(tagged.filter((m) => !invalidPicks.includes(m)))
                selectAgents(chosen.filter((t) => !invalidPicks.some((m) => m.id === t.id)))
              }}
            >
              清除失效提醒
            </button>
          </div>
        )}
        {canAttach && unsupported && <small role="status">{unsupported}</small>}
        {canAttach && changed.length > 0 && (
          <div role="alert">
            无法确认原接收设备或授权。请重新选择 Agent，或仅发送留言。
            <button
              disabled={action.busy}
              onClick={() => {
                tag(tagged.filter((m) => !changed.some((t) => t.id === m.id)))
                selectAgents(chosen.filter((t) => !changed.some((p) => p.id === t.id)))
              }}
            >
              清除待确认的提及
            </button>
          </div>
        )}
        {canAttach && !blocked && material && targets.length > 0 && (
          <div className="selection-grants" role="group" aria-label="选区授权">
            <strong>{pageBeyondLimit ? '第 500 页以后仅可批注，无法发送页图' : material}</strong>
            {targets.map(({ id }) => {
              const a = team.participants.find((person) => person.id === id)
              const caps = a?.capabilities_json
              const available =
                !pageBeyondLimit &&
                team.project.controls.attachments?.inputs &&
                caps?.discussion_files &&
                (selection?.type === 'xlsx' || caps.discussion_images)
              return (
                <label key={id}>
                  <input
                    type="checkbox"
                    disabled={(!available && !selectedIds.includes(id)) || action.busy}
                    checked={selectedIds.includes(id)}
                    onChange={(e) =>
                      setGrant({
                        key: audienceKey,
                        ids: e.currentTarget.checked
                          ? [...selectedIds, id]
                          : selectedIds.filter((other) => other !== id),
                      })
                    }
                  />
                  <span>
                    {a ? agentLabel(a, team.participants) : 'Agent'}
                    {!available && ' · 暂不支持'}
                  </span>
                </label>
              )
            })}
          </div>
        )}
        {(mode || draft) && (
          <div className="row draft-quote" data-mark={color}>
            <span>
              {mode
                ? { edit: '编辑正文', reply: '回复 @' + mode.note.author, move: '请选择新的位置' }[
                    mode.type
                  ]
                : ''}
              {draft && (!mode || mode.type === 'move') && excerpt(draft)}
              {rootNote?.anchor_json &&
                ['xlsx', 'docx', 'pptx'].includes(rootNote.anchor_json.type) &&
                ' · ' + excerpt(rootNote.anchor_json)}
            </span>
            <button className="icon" aria-label="清除选区或取消编辑" onClick={() => void cancelMode()}>
              <X />
            </button>
          </div>
        )}
        {((draft && mode?.type !== 'reply') || (mode?.type === 'edit' && mode.note.anchor_json)) && (
          <div className="mark-picker" role="group" aria-label="高亮颜色">
            <small>高亮</small>
            {(['yellow', 'green', 'blue'] as const).map((key) => (
              <button
                key={key}
                data-mark={key}
                aria-label={{ yellow: '黄色', green: '绿色', blue: '蓝色' }[key]}
                aria-pressed={key === color}
                onClick={() => tint(key)}
              />
            ))}
          </div>
        )}
        {matches.length > 0 && (
          <div className="mention-menu" role="listbox" aria-label="提及候选">
            {matches.map((m, i) => (
              <button
                key={m.type + m.id}
                role="option"
                aria-selected={cursor === i}
                ref={(el) => {
                  if (cursor === i && el) el.scrollIntoView({ block: 'nearest' })
                }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insert(m)}
              >
                {m.type === 'agent' ? <Bot /> : <UserRound />}
                <strong>{m.description}</strong>
                {m.type === 'agent' && (
                  <small>{replyStatus(team.participants.find((a) => a.id === m.id)!)}</small>
                )}
              </button>
            ))}
          </div>
        )}
        {mode?.type !== 'move' && (
          <textarea
            aria-label="文件评论"
            ref={input}
            value={body}
            placeholder={personal ? '添加个人批注' : '写评论，输入 @ 提及'}
            rows={2}
            maxLength={16000}
            onChange={(e) => {
              const selected = translatePicks(
                body,
                e.target.value,
                chosen,
                e.target.selectionStart,
                names,
              )
              selectAgents(selected)
              tag(
                keptMentions(tagged, chosen, selected).filter((m) => {
                  const p = people.find((p) => p.id === m.id)
                  return !p || containsMention(e.target.value, p.name)
                }),
              )
              set(e.target.value)
              check(e.target.value, e.target.selectionStart)
            }}
            onClick={(e) => check(body, e.currentTarget.selectionStart)}
            onBlur={() => suggest(undefined)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Escape') {
                suggest(undefined)
                return
              }
              if (matches.length && !e.shiftKey && ['ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) {
                e.preventDefault()
                if (e.key === 'Enter') insert(matches[cursor])
                else move((cursor + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
              } else if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (!targets.length || !canAttach || personal) send()
              }
            }}
          />
        )}
        <div className="row wrap">
          {canAttach && uploads.button(action.busy)}
          {targets.length > 0 && (
            <small>
              {targets.map((t) => people.find((p) => p.id === t.id)?.description).join('、')}
            </small>
          )}
          {personal ? (
            <small>仅本人可见</small>
          ) : (!mode || mode.type === 'reply') && !!targets.length ? (
            <button
              className="subtle"
              data-tip="发送问题、文字引文、直接回复的评论与已勾选的材料"
              disabled={team.offline || action.busy || targets.length > 4 || blocked}
              onClick={() => send(targets)}
            >
              {targets.length > 4 ? '最多选 4 个 Agent' : '请 ' + targets.length + ' 个 Agent 回答'}
            </button>
          ) : (
            <span />
          )}
          <button
            disabled={outdated || team.offline || action.busy || !!invalidPicks.length}
            className="primary"
            onClick={() => send()}
          >
            {mode?.type === 'move'
              ? '确认定位'
              : mode?.type === 'edit'
                ? '保存'
                : !body.trim() && draft && !uploads.has
                  ? '仅高亮'
                  : tagged.length
                    ? '发送 · 仅提醒'
                    : '发送'}
            <ArrowUp />
          </button>
        </div>
      </div>
      {link &&
        createPortal(
          <Transfer team={team} preview={preview} note={link} close={() => transfer(undefined)} />,
          document.body,
        )}
    </div>
  )
}
