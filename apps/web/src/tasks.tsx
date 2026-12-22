import { confirmAction } from './confirm'
import { useUploads, useFileCards } from './discussion-files'
import { RecoveryPreview } from './recovery-preview'
import { CollaborationProgress, StartCollaboration } from './collaborations'
import type { FileRef } from '@linker/contracts'
import { useWriteReadiness } from './proposal-review'
import { Operations } from './operations'
import { DeliveryAttachments } from './delivery-attachments'
import { TaskMaterials } from './task-materials'
import { deliveryLink, fileLink } from './file-links'
import { useState, useEffect, useRef } from 'react'
import {
  FileText,
  Plus,
  SendHorizontal,
  OctagonX,
  MessagesSquare,
  Pencil,
  Trash2,
  GitBranch,
  GitPullRequest,
} from 'lucide-react'
import { EditTask, TaskFields, taskFields } from './task-editor'
import type { Detail, Task, CancelPreview, Evidence } from '@linker/contracts'
import {
  api,
  sessionFetch,
  Dialog,
  ErrorLine,
  Form,
  field,
  go,
  localTime,
  post,
  request,
  RequestError,
  useAction,
  type Team,
} from './common'

import {
  labels,
  events,
  person,
  Executor,
  Board,
  Canvas,
  Relations,
  Reassign,
  HandOff,
  Blockers,
  taskCode,
  canManage,
} from './flow'
function NewTask({
  team,
  close,
  parent,
  base,
  preset,
}: {
  team: Team
  close: () => void
  parent?: Task
  base: string
  preset?: string
}) {
  const { state: repoReady, hint } = useWriteReadiness(team, true)
  const canWrite =
    !!repoReady?.ready &&
    team.project.controls.code_write &&
    team.project.code_policy !== 'off' &&
    !team.project.controls.recovery
  const [parentId, selectParent] = useState(parent?.id ?? '')
  const [write, requireWrite] = useState(false)
  // A live update must never turn a serial dispatch into an independent one.
  const [dependencies, selectDependencies] = useState<Task[]>([])
  const eligible = team.tasks.filter(
    (t) => !t.collaboration_root && t.id !== parentId && !['cancelled', 'cancelling'].includes(t.stage),
  )
  const unavailable = dependencies.filter((task) => !eligible.some((t) => t.id === task.id))
  function removeDependency(id: string) {
    selectDependencies((current) => current.filter((t) => t.id !== id))
  }
  const choices = team.tasks.filter((t) => canManage(team, t))
  const source = parent ?? choices.find((t) => t.id === parentId)
  return (
    <Dialog title={parent ? '新建子任务' : '新建任务'} close={close}>
      <Form
        label="创建任务"
        disableSubmit={unavailable.length > 0}
        submit={async (f, operation) => {
          if (unavailable.length) return false
          if (write && !canWrite) throw new RequestError(403, 'forbidden')
          const [type, id] = field(f, 'executor').split('/')
          const task = await post<Task>(
            team.path + '/tasks',
            {
              ...taskFields(f),
              [type === 'agent' ? 'assignee_agent_id' : 'assignee_user_id']: id,
              dispatch: f.has('dispatch'),
              requires_code_write: write,
              parent_task_id: parentId || undefined,
              depends_on: dependencies.map((task) => task.id),
            },
            undefined,
            operation,
          )
          close()
          team.refresh()
          go(base + '/' + task.id)
        }}
      >
        {parent && (
          <div className="notice">
            父任务　{taskCode(team, parent)} · {parent.title}
          </div>
        )}
        <TaskFields />
        <Executor team={team} preset={preset} />
        {!team.participants.some((a) => a.paired && a.accepting_tasks && a.mode === 'connector') && (
          <small>
            暂无可接单的 Agent。可先交给自己，或在新标签页
            <a href={'#/p/' + team.project.id + '/agents'} target="_blank" rel="noreferrer">
              加入我的 Agent
            </a>
            后返回选择。
          </small>
        )}
        {!parent && !!(choices.length || parentId) && (
          <label>
            上级任务
            <select value={parentId} onChange={(e) => selectParent(e.target.value)}>
              <option value="">独立任务</option>
              {parentId && !source && (
                <option value={parentId} disabled>
                  上级任务已变更，请重新选择
                </option>
              )}
              {choices.map((task) => (
                <option key={task.id} value={task.id}>
                  {taskCode(team, task)} · {task.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="op-require">
          <div className="inline wrap">
            <label className="check">
              <input
                type="checkbox"
                name="requires_code_write"
                disabled={!canWrite && !write}
                checked={write}
                onChange={(event) => requireWrite(event.target.checked)}
              />
              需要代码写入
            </label>
          </div>
          <small>
            {canWrite ? '勾选后需单独申请本次写入范围，批准后执行一次。' : ''}
            {write && !canWrite && ' 请取消勾选或等待权限恢复。'}
          </small>
          {hint}
        </div>
        {unavailable.map((task) => (
          <div key={task.id} className="row wrap" role="alert">
            <small>
              上游任务已不可用，请移除后再创建。{taskCode(team, task)} · {task.title}
            </small>
            <button type="button" onClick={() => removeDependency(task.id)}>
              移除依赖
            </button>
          </div>
        ))}
        {eligible.length > 0 && (
          <details>
            <summary>串行依赖（可选）</summary>
            <small className="dependency-hint">上游全部验收后开工。</small>
            <div className="choices">
              {eligible.map((t) => (
                <label key={t.id} className="check">
                  <input
                    name="upstream"
                    type="checkbox"
                    value={t.id}
                    checked={dependencies.some((task) => task.id === t.id)}
                    onChange={(e) =>
                      e.target.checked
                        ? selectDependencies((current) => [...current, t])
                        : removeDependency(t.id)
                    }
                  />
                  {taskCode(team, t)} · {t.title} · {labels[t.stage]}
                </label>
              ))}
            </div>
          </details>
        )}
        <small>
          {source
            ? '沿用上级任务负责人 ' + person(team, null, source.owner_id) + ' 验收。'
            : '由你负责并验收。'}
        </small>
        <label className="check">
          <input type="checkbox" name="dispatch" defaultChecked />
          创建后立即派发
        </label>
      </Form>
    </Dialog>
  )
}
export function Tasks({
  team,
  tid,
  revision,
  canvas,
  preset,
}: {
  team: Team
  tid?: string
  revision: number
  canvas: boolean
  preset?: string
}) {
  const [create, set] = useState<{ parent?: Task }>()
  const base = '/p/' + team.project.id + (canvas ? '/canvas' : '/tasks')
  const actions = { team, base, create: (parent?: Task) => set({ parent }) }
  return (
    <section>
      {canvas ? <Canvas {...actions} initial={tid} /> : <Board {...actions} />}
      {tid === 'new' ? (
        <NewTask key={preset} team={team} base={base} preset={preset} close={() => go(base)} />
      ) : (
        tid && (
          <Drawer
            key={tid}
            team={team}
            tid={tid}
            revision={revision}
            close={() => go(base)}
            base={base}
            create={actions.create}
          />
        )
      )}
      {create && <NewTask base={base} parent={create.parent} team={team} close={() => set(undefined)} />}
    </section>
  )
}
function Drawer({
  team,
  tid,
  revision,
  close,
  base,
  create,
}: {
  team: Team
  tid: string
  revision: number
  base: string
  create: (parent: Task) => void
  close: () => void
}) {
  const [refs, links] = useState<(FileRef & { id: string })[]>([])
  const [t, set] = useState<Detail>(),
    [loadError, fail] = useState('')
  const path = team.path + '/tasks/' + tid
  const reads = useRef<AbortController | null>(null)
  const deleting = useRef(false)
  async function deleteDraft(version: number) {
    // A refresh can see the committed deletion before DELETE returns or the hash changes.
    deleting.current = true
    reads.current?.abort()
    try {
      await request(path, 'DELETE', {}, version)
      close()
    } catch (error) {
      deleting.current = false
      throw error
    } finally {
      team.refresh()
    }
  }
  useEffect(() => {
    if (deleting.current) return
    const controller = new AbortController()
    reads.current = controller
    const read = <T,>(url: string) =>
      request<T>(url, 'GET', undefined, undefined, undefined, controller.signal)
    void read<(FileRef & { id: string })[]>(team.path + '/comments?task_id=' + tid)
      .then((r) => {
        if (!controller.signal.aborted) links(r)
      })
      .catch(() => {
        if (!controller.signal.aborted) links([])
      })
    void read<Detail>(path)
      .then((data) => {
        if (!controller.signal.aborted) {
          set(data)
          fail('')
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          if (e.status === 403 || e.status === 404) set(undefined)
          fail(e.message)
        }
      })
    return () => controller.abort()
  }, [revision, path])
  return (
    <Dialog drawer title={t ? team.project.prefix + '-' + t.seq_no : '任务详情'} close={close}>
      {team.offline && (
        <div className="warning" role="alert">
          连接断开 · 同步延迟，正在重连
        </div>
      )}
      {t ? (
        <>
          <ErrorLine message={loadError} />
          {refs.map((ref) => (
            <a key={ref.id} className="notice" href={fileLink(team.project.id, ref, ref.id)}>
              返回文件讨论 · {ref.file_path} · {ref.commit_sha?.slice(0, 8) || ref.content_sha256?.slice(0, 10)}
            </a>
          ))}
          {!t.collaboration_root && <TaskMaterials team={team} t={t} key={tid + t.version} />}
          <Body team={team} t={t} path={path} create={create} base={base} deleteDraft={deleteDraft} />
        </>
      ) : loadError ? (
        <>
          <ErrorLine message={loadError} />
          <button onClick={team.refresh}>重试</button>
        </>
      ) : (
        <p>正在读取任务…</p>
      )}
    </Dialog>
  )
}
async function upload(form: FormData) {
  const files = (form.getAll('files') as File[]).filter((f) => f.name)
  const count = files.length + form.getAll('attachment').length
  if (
    count === 0 ||
    count > 8 ||
    files.some((f) => !f.size || f.size > 4 * 1024 * 1024) ||
    files.reduce((s, f) => s + f.size, 0) > 5 * 1024 * 1024
  )
    throw new RequestError(422, 'invalid')
  return Promise.all(
    files.map(async (f) => ({
      name: f.name,
      content_base64: await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1])
        reader.onerror = reject
        reader.readAsDataURL(f)
      }),
    })),
  )
}
function Body({
  team,
  t,
  path,
  base,
  create,
  deleteDraft,
}: {
  team: Team
  t: Detail
  path: string
  base: string
  create: (parent: Task) => void
  deleteDraft: (version: number) => Promise<void>
}) {
  const requestedRound = Number(location.hash.match(/\/r(\d+)$/)?.[1])
  const [compare, contrast] = useState(false)
  const [reassign, setReassign] = useState<Detail>()
  const [edit, setEdit] = useState<Detail>()
  const [draft, removeDraft] = useState<Detail>()
  const uploads = useUploads(team, 'task-pane/' + t.id)
  const [oversized, setOversized] = useState<string>()
  const cards = useFileCards(
    team,
    'event',
    t.events.filter((e) => e.event_type === 'message' && !e.payload_json.deleted).map((e) => e.id),
    t.events,
  )
  const session = '#/p/' + team.project.id + '/sessions/' + t.id
  const latest = t.deliveries.length
  const delivered = new Map(
    t.events.filter((e) => e.event_type === 'delivered').map((e) => [e.payload_json.round, e]),
  )
  const selected = t.deliveries.find((d) => d.round === requestedRound)?.round ?? latest
  const editable = canManage(team, t)
  const blocked = !!(t.blocked_by?.length || t.pending_stops)

  const { run, error, busy } = useAction()
  const [preview, show] = useState<CancelPreview>(),
    [evidence, view] = useState<{ file: Evidence; body?: string }>()
  const owner = t.owner_id === team.me.id,
    executor = t.assignee_user_id === team.me.id
  const question = t.events.findLast((e) => e.event_type === 'question')
  const active = t.attempts.filter((a) => a.status === 'stopping')
  const assignee = person(team, t.assignee_agent_id, t.assignee_user_id)
  const send = async (suffix: string, body: unknown = {}, version = t.version) => {
    try {
      await post(path + suffix, body, version)
    } finally {
      team.refresh()
    }
  }
  async function inspect(file: Evidence, round: number) {
    const res = await sessionFetch(api + path + '/deliveries/' + round + '/evidence/' + file.sha256)
    if (!res.ok) throw new RequestError(res.status, 'not_found')
    view({ file, body: await res.text() })
  }
  return (
    <>
      <div className="heading">
        <span className={'stage ' + t.stage}>{labels[t.stage]}</span>
        <h1>{t.title}</h1>
        <p className="task-description">{t.description ?? t.goal}</p>
        {t.acceptance && (
          <>
            <strong>验收要求</strong>
            <p className="task-description">{t.acceptance}</p>
          </>
        )}
        <small>
          执行者　{assignee}　　 负责人　{person(team, null, t.owner_id)}
        </small>
        {(t.branch || t.pr_url) && (
          <div className="inline wrap task-references">
            {t.branch && (
              <span className="inline">
                <GitBranch />
                {t.branch}
              </span>
            )}
            {t.pr_url && (
              <a className="inline text-link" href={t.pr_url} rel="noreferrer" target="_blank">
                <GitPullRequest />
                {t.pr_url.slice('https://github.com/'.length)}
              </a>
            )}
          </div>
        )}
      </div>
      <ErrorLine message={error} />
      <CollaborationProgress team={team} t={t} />
      <Blockers team={team} t={t} />
      <div className="inline wrap task-actions">
        <HandOff team={team} t={t} />
        {t.can_delete && !t.requires_gpu && !t.requires_code_write && (
          <StartCollaboration team={team} draft={t} />
        )}
        <a className="button" href={session}>
          <MessagesSquare />
          打开会话
        </a>
        {editable && (
          <>
            <button onClick={() => setEdit(t)}>
              <Pencil />
              编辑任务
            </button>
            <button onClick={() => create(t)}>
              <Plus />
              新建子任务
            </button>
            <button onClick={() => setReassign(t)}>改派</button>
          </>
        )}
        <a
          className="text-link"
          href={'#/p/' + team.project.id + (base.endsWith('/canvas') ? '/tasks/' : '/canvas/') + t.id}
        >
          {base.endsWith('/canvas') ? '在看板查看' : '在画布查看'}
        </a>
      </div>
      {edit && <EditTask team={team} task={edit} close={() => setEdit(undefined)} />}
      {reassign && <Reassign team={team} t={reassign} close={() => setReassign(undefined)} />}
      <Operations team={team} t={t} path={path} />
      <Relations team={team} t={t} base={base} />
      {t.attempts
        .filter((x) => x.runtime_snapshot)
        .map((x) => {
          const cfg = x.runtime_snapshot!
          return (
            <small className="meta" key={x.id}>
              派发设置 · {cfg.choice?.model || '本机默认'}
              {cfg.choice?.effort ? ' · ' + cfg.choice.effort : ''}
              {' · 并发 ' + cfg.slots}
              {cfg.client ? ' · ' + cfg.client : ''}
            </small>
          )
        })}
      {owner && t.stage === 'todo' && !active.length && (
        <button className="primary" disabled={busy} onClick={() => run(() => send('/dispatch'))}>
          <SendHorizontal />
          派发任务
        </button>
      )}
      {t.attempts.at(-1)?.rework_mode &&
        ['queued', 'in_progress', 'waiting_answer'].includes(t.stage) && (
          <div className="notice">
            {t.attempts.at(-1)?.rework_mode === 'clarify_only'
              ? '本轮仅补充说明，请沿用现有证据。'
              : '本轮按验收意见重新核对。'}
          </div>
        )}
      {t.stage === 'waiting_answer' && question && (
        <div className="notice">
          <strong>{assignee} 请求澄清</strong>
          <p>{String(question.payload_json.question)}</p>
          {owner && (
            <Form
              label="回复并继续"
              submit={(f) =>
                send('/questions/' + question.id + '/answer', {
                  answer: field(f, 'answer'),
                  recovery_digest: field(f, 'recovery_digest') || undefined,
                })
              }
            >
              <textarea aria-label="回复问题" name="answer" required />
              {!t.collaboration_root && t.assignee_agent_id && !t.requires_gpu && !t.requires_code_write && (
                <RecoveryPreview key={question.id} path={path} />
              )}
            </Form>
          )}
        </div>
      )}
      {(t.stage === 'cancelling' || active.length > 0) && (
        <div className="warning">
          <strong>{t.stage === 'cancelling' ? '取消中 · 停工未确认' : '旧执行停工未确认'}</strong>
          {!active.length && <p>正在核对剩余任务与作业。</p>}
          {active.map((a) => (
            <div key={a.id}>
              <p>
                第 {a.generation} 代 · {person(team, a.agent_id, a.user_id)} · 等待停工证明
              </p>
              {a.user_id === team.me.id && (
                <Form
                  label="确认已停工"
                  submit={(f) => send('/stops/' + a.id + '/confirm-manual', { note: field(f, 'note') })}
                >
                  <textarea name="note" required placeholder="说明已经停止的工作与遗留产物" />
                </Form>
              )}
            </div>
          ))}
        </div>
      )}
      {executor && t.stage === 'in_progress' && !blocked && !t.active_operations && (
        <>
          <details>
            <summary>请求澄清</summary>
            <Form
              label="发送问题并暂停"
              submit={(f) =>
                send('/questions', { question: field(f, 'question'), generation: t.generation })
              }
            >
              <textarea required name="question" placeholder="请说明还缺什么信息" />
            </Form>
          </details>
          <details open>
            <summary>提交交付</summary>
            <Form
              label="提交验收"
              submit={async (f) =>
                send('/deliveries', {
                  summary: field(f, 'summary'),
                  generation: t.generation,
                  files: await upload(f),
                  attachments: f.getAll('attachment').map((value) => JSON.parse(String(value))),
                  external_dependencies: field(f, 'external')
                    .split('\n')
                    .map((line) => line.trim())
                    .filter(Boolean),
                })
              }
            >
              <textarea required name="summary" placeholder="结论和对应证据" />
              <label>
                证据文件
                <input type="file" multiple name="files" onChange={e => {
                  const large = Array.from(e.currentTarget.files ?? []).find(f => f.size > 4 * 1024 * 1024)
                  setOversized(large?.name)
                }}/>
                <small>至少 1 份原件，最多 8 个文件，单个不超过 4 MiB，合计不超过 5 MiB。</small>
              </label>
              {oversized && <div className="df-warning" role="alert">
                {oversized} 超过单件限制。可在任务留言引用授权目录版本，正式交付请另选符合限制的证据。
                <button type="button" disabled={uploads.count >= 8 || team.offline || team.project.controls.recovery}
                  onClick={() => {
                    document.getElementById('task-message-' + t.id)?.scrollIntoView({ block: 'center' })
                    uploads.reference(oversized)
                  }}>在任务留言引用</button>
              </div>}
              <DeliveryAttachments team={team} />
              <details>
                <summary>记录外部依赖</summary>
                <textarea name="external" placeholder="每行一项，仅记录说明或地址，不保存外部原件" />
              </details>
            </Form>
          </details>
        </>
      )}
      {latest > 1 && (
        <div className="row wrap">
          <select
            className="filter"
            aria-label="交付轮次"
            value={selected}
            onChange={(e) => {
              location.hash = '#' + base + '/' + t.id + '/r' + e.target.value
              contrast(false)
            }}
          >
            {[...t.deliveries].reverse().map((d) => (
              <option key={d.round} value={d.round}>
                第 {d.round} 轮{d.round === latest ? ' · 最新' : ''}
              </option>
            ))}
          </select>
          <label className="check">
            <input type="checkbox" checked={compare} onChange={(e) => contrast(e.target.checked)} />
            对照历史交付
          </label>
        </div>
      )}
      {[...t.deliveries]
        .reverse()
        .filter((d) => compare || selected === d.round)
        .map((d) => {
          const report = delivered.get(d.round)
          return (
            <section className="delivery" key={d.round}>
              <div className="row">
                <h2>第 {d.round} 轮交付</h2>
                <small>
                  {
                    {
                      pending: d.round === latest && t.stage === 'in_review' ? '待验收' : '已留档',
                      approved: '已通过',
                      rejected: '已打回',
                    }[d.review_decision]
                  }
                </small>
              </div>
              {report && (
                <div className="row wrap delivery-meta">
                  <small>
                    {report.actor_label ?? person(team, report.actor_agent_id, report.actor_user_id)} ·{' '}
                    {localTime(report.created_at)}
                  </small>
                  <a className="text-link" href={session + '/' + report.id}>
                    在会话中查看本轮交付
                  </a>
                </div>
              )}
              <p>{d.summary}</p>
              {d.external_dependencies?.map((value, i) => (
                <p key={i}>外部依赖 · {value}</p>
              ))}
              {d.evidence_manifest_json.map((file, n) =>
                /\.(docx|xlsx|pptx|pdf|png)$/i.test(file.name) ? (
                  <div key={n} className="delivery-file">
                    <a
                      className="button file"
                      aria-label={'在文件工作区打开 ' + file.name}
                      href={deliveryLink(team.project.id, taskCode(team, t), d.round, file, n)}
                    >
                      <FileText />
                      <span>{file.name}</span>
                      <small>预览 · {file.size.toLocaleString()} B</small>
                    </a>
                    <button
                      className="text-link"
                      aria-label={'查看校验值 ' + file.name}
                      onClick={() => view({ file })}
                    >
                      SHA-256
                    </button>
                  </div>
                ) : (
                  <div key={n} className="delivery-file">
                    <button className="file" onClick={() => run(() => inspect(file, d.round))}>
                      <FileText />
                      <span>{file.name}</span>
                      <small>只读 · {file.size} B</small>
                    </button>
                    <a
                      className="text-link"
                      aria-label={'在文件工作区打开 ' + file.name}
                      href={deliveryLink(team.project.id, taskCode(team, t), d.round, file, n)}
                    >
                      在工作区打开
                    </a>
                  </div>
                ),
              )}
              {d.review_comment && (
                <div className="notice">
                  验收意见　{d.review_comment}
                  {d.rework_mode && (
                    <small>
                      {d.rework_mode === 'rerun' ? '重跑核对' : '仅补充说明'} ·{' '}
                      {person(team, null, d.reviewer_id)}
                    </small>
                  )}
                </div>
              )}
              {owner &&
                !blocked &&
                d.round === latest &&
                t.stage === 'in_review' &&
                d.review_decision === 'pending' && (
                  <>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={async () => {
                        if (
                          await confirmAction(
                            '通过第 ' + d.round + ' 轮交付后，任务将标记为已完成，本轮决定不可更改。',
                          )
                        )
                          void run(() =>
                            send('/deliveries/' + d.round + '/review', { decision: 'approved' }),
                          )
                      }}
                    >
                      验收通过
                    </button>
                    <details>
                      <summary>打回重做</summary>
                      <Form
                        label="打回并重新派发"
                        submit={(f) =>
                          send('/deliveries/' + d.round + '/review', {
                            decision: 'rejected',
                            rework_mode: field(f, 'rework_mode'),
                            comment: field(f, 'comment'),
                            recovery_digest: field(f, 'recovery_digest') || undefined,
                          })
                        }
                      >
                        <label>
                          返工方式
                          <select name="rework_mode">
                            <option value="rerun">
                              {t.requires_gpu || t.requires_code_write
                                ? '重跑并重新审批'
                                : '重跑只读核对'}
                            </option>
                            <option value="clarify_only">仅补充说明</option>
                          </select>
                        </label>
                        <small>本轮证据将保留。仅补充说明时，执行端无法读取新文件。</small>
                        {!t.collaboration_root &&
                          t.assignee_agent_id &&
                          !t.requires_gpu &&
                          !t.requires_code_write && <RecoveryPreview path={path} />}
                        <textarea required name="comment" placeholder="写明缺项或修改要求" />
                      </Form>
                    </details>
                  </>
                )}
            </section>
          )
        })}
      <section>
        <h2>任务时间线</h2>
        <ol>
          {t.events.map((e) => (
            <li key={e.id}>
              <div className="row">
                <strong>
                  {e.actor_label ?? person(team, e.actor_agent_id, e.actor_user_id)} ·{' '}
                  {events[e.event_type] || e.event_type}
                </strong>
                <small>{localTime(e.created_at)}</small>
              </div>
              {e.event_type === 'session_fallback' && (
                <small>本机会话不可用。仅沿用本轮交接和获准的上游引用，缺少资料时请向负责人提问。</small>
              )}
              {e.event_type === 'failed' && typeof e.payload_json.directory_alias === 'string' && (
                <p>
                  共享目录「{e.payload_json.directory_alias}
                  」读取失败。请核对文件名和读取范围，或请设备所有者在
                  <a href={'#/p/' + team.project.id + '/agents'}>项目 Agent → 目录设置</a>中检测映射。
                </p>
              )}
              {e.event_type === 'failed' && typeof e.payload_json.delivery_error === 'string' && (
                <p>
                  {e.payload_json.delivery_error === 'too_large'
                    ? '交付超出大小限制。请精简内容后重新派发。'
                    : e.payload_json.delivery_error === 'forbidden'
                      ? '项目已暂停文档交付。恢复后可重新派发。'
                      : '交付文件未通过校验。请核对格式后重新派发。'}
                </p>
              )}
              {['reassigned', 'handed_off'].includes(e.event_type) && (
                <p>
                  {person(
                    team,
                    e.payload_json.previous_agent_id as string,
                    e.payload_json.previous_user_id as string,
                  )}{' '}
                  → {person(team, e.payload_json.agent_id as string, e.payload_json.user_id as string)}
                  {e.payload_json.signal === 'never_offered' && ' · 原执行尚未发出，已直接撤回'}
                </p>
              )}
              {e.event_type === 'edited' && Array.isArray(e.payload_json.fields) && (
                <>
                  <p>更新了{e.payload_json.fields.join('、')}</p>
                  {!!e.payload_json.owner_id && (
                    <p>
                      {person(team, null, e.payload_json.previous_owner_id as string)} →{' '}
                      {person(team, null, e.payload_json.owner_id as string)}
                    </p>
                  )}
                  {!!e.payload_json.reset_dispatch && (
                    <details>
                      <summary>已请求停工，查看原任务要求</summary>
                      <strong>{String(e.payload_json.previous_title)}</strong>
                      <p className="task-description">{String(e.payload_json.previous_goal)}</p>
                    </details>
                  )}
                </>
              )}
              {e.event_type === 'message' && !e.payload_json.deleted && cards(e.id)}
              {e.event_type === 'message' && e.payload_json.deleted ? (
                <p>留言已删除</p>
              ) : (
                ['question', 'answer', 'message', 'reason', 'note', 'comment'].map((k) =>
                  e.payload_json[k] ? <p key={k}>{String(e.payload_json[k])}</p> : null,
                )
              )}
              {e.event_type === 'message' &&
                !e.actor_agent_id &&
                e.actor_membership_id === team.project.membership_id &&
                !e.payload_json.deleted && (
                  <a className="text-link" href={session + '/' + e.id}>
                    在会话中编辑留言
                  </a>
                )}
            </li>
          ))}
        </ol>
        {!['cancelled', 'done', 'cancelling'].includes(t.stage) && (
          <Form
            label="发送留言"
            submit={async (f) => {
              await send('/messages', { message: field(f, 'message'), ...(await uploads.payload()) })
              uploads.clear()
            }}
          >
            <div id={'task-message-' + t.id} {...uploads.drop}>
              {uploads.tray()}
              <textarea rows={2} name="message" required={!uploads.has} placeholder="留言不会触发执行" />
              {uploads.button()}
            </div>
          </Form>
        )}
      </section>
      {t.can_delete ? (
        <button className="danger" disabled={busy} onClick={() => removeDraft(t)}>
          <Trash2 />
          删除草稿
        </button>
      ) : (
        (owner || t.creator_id === team.me.id || team.project.role === 'owner') &&
        !['cancelled', 'done', 'cancelling'].includes(t.stage) && (
          <button
            className="danger"
            disabled={busy}
            onClick={() => run(async () => show(await request<CancelPreview>(path + '/cancel-preview')))}
          >
            <OctagonX />
            {t.collaboration_root === t.id ? '停止协作' : '取消任务'}
          </button>
        )
      )}
      {draft && (
        <Dialog title="删除任务草稿" close={() => removeDraft(undefined)}>
          <Form label="确认删除" destructive submit={() => deleteDraft(draft.version)}>
            <strong>
              {taskCode(team, draft)} · {draft.title}
            </strong>
            <p>尚未派发且没有关联记录，删除后不可恢复。系统不会发送停工通知。</p>
          </Form>
        </Dialog>
      )}
      {preview && (
        <Dialog title="取消任务并通知执行者" close={() => show(undefined)}>
          <Form
            destructive
            label="确认取消"
            submit={async (f) => {
              await send(
                '/cancel',
                {
                  reason: field(f, 'reason'),
                  impact_hash: preview.impact_hash,
                  preserve_shared: f.has('preserve_shared'),
                },
                preview.version,
              )
              show(undefined)
            }}
          >
            <p>
              将通知 {assignee} 停工，涉及 {preview.tasks.length - 1} 个子任务、{preview.attempts.length}{' '}
              项执行、{preview.dependencies.length} 个依赖方。
            </p>
            {preview.tasks.slice(1).map((task) => (
              <div key={task.id}>{task.title}</div>
            ))}
            {preview.retained.length > 0 && (
              <label className="check">
                <input required type="checkbox" name="preserve_shared" />
                保留其他任务仍需的共享分支，由原负责人继续处理。
                {preview.retained.map((x) => taskCode(team, x) + ' · ' + x.title).join('、')}
              </label>
            )}
            {preview.dependencies.map((id) => (
              <small key={id}>受影响的依赖方　{team.tasks.find((x) => x.id === id)?.title}</small>
            ))}
            {preview.operations.map((op) => (
              <p key={op.id}>
                受控操作 ·{' '}
                {op.kind === 'gpu'
                  ? 'GPU 作业 ' + (op.external_job_id ?? '提交中')
                  : '代码分支（已推送的提交保留）'}
              </p>
            ))}
            {preview.attempts.map((a) => (
              <small key={a.id}>
                {person(team, a.agent_id, a.user_id)} · 第 {a.generation} 代 ·{' '}
                {
                  {
                    running: '运行中',
                    queued: '排队中',
                    waiting: '等待答复',
                    stopping: '等待停工',
                    failed: '失败',
                    completed: '已提交',
                    stopped: '已停工',
                  }[a.status]
                }{' '}
                {a.external_job_id}
              </small>
            ))}
            <p>保留 {preview.deliveries} 轮交付和历史记录。核实全部停工后才会结案。</p>
            <textarea name="reason" placeholder="取消原因（可选）" />
          </Form>
        </Dialog>
      )}
      {evidence && (
        <Dialog title={evidence.file.name} close={() => view(undefined)}>
          <small>只读快照 · SHA-256</small>
          <code>{evidence.file.sha256}</code>
          {evidence.body && <pre>{evidence.body}</pre>}
        </Dialog>
      )}
    </>
  )
}
