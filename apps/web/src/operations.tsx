import { confirmAction } from './confirm'
import {ProposalReview,useWriteReadiness} from './proposal-review'
import { useState } from 'react'
import { Cpu, GitBranch, ExternalLink, Trash2 } from 'lucide-react'
import type { Approval, Detail, Controls } from '@linker/contracts'
import { Dialog, Form, field, post, request, localTime, ErrorLine, useAction, type Team } from './common'
import { person } from './flow'
import './operations.css'

type Kind = Approval['kind']
const names = { code_write: '代码写入', gpu: 'GPU' }
const states = {
  pending: '待审批',
  approved: '已批准',
  denied: '已拒绝',
  revoked: '已撤销',
  expired: '已过期',
  used: '已使用',
}
const opStates: Record<string, string> = {
  reserved: '准备中',
  submitting: '提交中',
  running: '运行中',
  uncertain: '结果待核实',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已停止',
}
const stamp = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const current = (a: Approval) =>
  ['pending', 'approved'].includes(a.status) && Date.parse(a.expires_at) <= Date.now()
    ? 'expired'
    : a.status
function Scope({ a, team }: { a: Approval; team: Team }) {
  const s = a.scope_json
  const gpu = 'script_key' in s
  return (
    <div className="scope">
      <strong>
        {gpu ? s.gpu_type + ' × ' + s.gpu_count + ' · ' + s.max_minutes + ' 分钟' : s.summary}
      </strong>
      <dl>
        {gpu ? (
          <>
            <dt>脚本与队列</dt>
            <dd>
              {s.script_key} · {s.queue}
            </dd>
            <dt>代码引用</dt>
            <dd>{s.code_ref}</dd>
            <dt>配置哈希</dt>
            <dd>{s.config_hash}</dd>
          </>
        ) : (
          <>
            <dt>仓库</dt>
            <dd>{s.repo}</dd>
            <dt>基线 SHA</dt>
            <dd>{s.base_sha}</dd>
            <dt>任务分支</dt>
            <dd>{s.target_branch}</dd>
            <dt>允许路径</dt>
            <dd>{s.allowed_paths.join('、')}</dd>
            <dt>发布范围</dt>
            <dd>{s.allow_pr ? '推送并提 PR' : s.allow_push ? '仅推送任务分支' : '仅保存差异'}</dd>
          </>
        )}
        <dt>申请人</dt>
        <dd>
          {person(team, null, a.requester_id)} · {localTime(a.created_at)}
        </dd>
        {a.approver_id && (
          <>
            <dt>审批人</dt>
            <dd>
              {person(team, null, a.approver_id)} · {localTime(a.decided_at!)}
            </dd>
          </>
        )}
        <dt>有效期至</dt>
        <dd>{stamp(a.expires_at)}</dd>
      </dl>
      {a.decision_reason && (
        <p className="warning">
          {a.status === 'denied' ? '拒绝原因' : '审批备注'}　{a.decision_reason}
        </p>
      )}
      <details>
        <summary>范围指纹</summary>
        <small>SHA-256　{a.scope_hash}</small>
      </details>
    </div>
  )
}
function Result({
  a,
  path,
  canRead,
  send,
}: {
  a: Approval
  path: string
  canRead: boolean
  send?: Send
}) {
  const [closing, confirmClose] = useState(false)
  const [log, view] = useState<string>()
  const { busy, error, run } = useAction()
  const r = a.op_result_json
  const pending = a.kind === 'code_write' && a.op_state === 'uncertain'
  const mayClose =
    'allow_pr' in a.scope_json &&
    (!a.scope_json.allow_pr || (r.pr_checked && !r.pr_url)) &&
    r.observed_sha !== undefined &&
    (r.observed_sha !== r.commit_sha || a.scope_json.allow_pr)
  const resolve = (action: 'check' | 'close_incomplete') =>
    run(async () => {
      await send?.('/' + a.id + '/reconcile', {
        generation: a.generation,
        commit_sha: r.commit_sha,
        action,
        observed_sha: action === 'close_incomplete' ? r.observed_sha : undefined,
      })
      confirmClose(false)
    })
  return (
    <div className="result">
      <div className="inline wrap">
        <strong>
          {a.stop_requested_at && !a.stop_confirmed_at ? '正在停工' : opStates[a.op_state!]}
        </strong>
        <small>
          {a.executor_kind} · {r.state ?? '等待回执'}
        </small>
      </div>
      {a.external_job_id && (
        <p>
          Job ID　{a.external_job_id}
          {a.pgid ? ' · PGID ' + a.pgid : ''}
        </p>
      )}
      {r.commit_sha && (
        <>
          <p>
            {r.branch} ·{' '}
            {r.phase === 'no_write'
              ? r.reason === 'baseline_changed'
                ? '基线已变，未推送。请用新基线重新申请。'
                : r.reason === 'branch_exists'
                  ? '同名分支已存在，未推送'
                  : '未发起推送'
              : r.phase === 'incomplete'
                ? '已按未完成结束'
                : r.phase === 'pr_pending'
                  ? '已推送，PR 待核对'
                  : r.pushed
                    ? '已推送'
                    : 'allow_push' in a.scope_json && a.scope_json.allow_push
                      ? '未确认推送'
                      : '仅保存差异'}
          </p>
          <dl>
            <dt>提交 SHA</dt>
            <dd>{r.commit_sha}</dd>
            <dt>变更文件</dt>
            <dd>{r.changed_files?.join('、')}</dd>
            <dt>差异哈希</dt>
            <dd>{r.diff_sha256}</dd>
          </dl>
          {pending && (
            <>
              <p>核对只读取远端记录，不会重新推送或创建 PR。</p>
              {r.observed_sha !== undefined && <p>上次核对分支　{r.observed_sha ?? '未找到'}</p>}
              {'allow_pr' in a.scope_json && a.scope_json.allow_pr && (
                <p>PR　{r.pr_checked ? (r.pr_url ? '已找到' : '未找到') : '尚未核实'}</p>
              )}
              {send && (
                <div className="inline wrap">
                  <button disabled={busy} onClick={() => resolve('check')}>
                    核对发布结果
                  </button>
                  {mayClose && (
                    <button disabled={busy} className="danger" onClick={() => confirmClose(true)}>
                      按未完成结束
                    </button>
                  )}
                  {closing && (
                    <Dialog title="确认按未完成结束" close={() => confirmClose(false)}>
                      <p>
                        请先在仓库核对分支 {r.branch} 和提交 {r.commit_sha}
                        。系统将再次核对远端结果，保留现有分支与证据。后续写入须重新申请。
                      </p>
                      <p>上次核对分支　{r.observed_sha ?? '未找到'}。结束操作不会撤回已经发生的推送。</p>
                      <button
                        disabled={busy}
                        className="danger"
                        onClick={() => resolve('close_incomplete')}
                      >
                        确认结束本次操作
                      </button>
                      <ErrorLine message={error} />
                    </Dialog>
                  )}
                </div>
              )}
              <ErrorLine message={error} />
            </>
          )}
          {r.pr_url && (
            <a className="text-link" target="_blank" rel="noreferrer" href={r.pr_url}>
              查看 PR <ExternalLink />
            </a>
          )}
        </>
      )}
      {a.stop_requested_at && <small>请求停工　{stamp(a.stop_requested_at)}</small>}
      {a.stop_requested_at && !a.stop_confirmed_at && <strong className="op-wait">停工未确认</strong>}
      {a.stop_confirmed_at && <small>核实终态　{stamp(a.stop_confirmed_at)}</small>}
      {a.stop_proof_json && (
        <details>
          <summary>终态证明</summary>
          <pre>{JSON.stringify(a.stop_proof_json, null, 2)}</pre>
        </details>
      )}
      {canRead && a.kind === 'gpu' && (
        <>
          <button
            disabled={busy}
            onClick={() =>
              run(async () =>
                view((await request<{ text: string }>(path + '/operations/' + a.id + '/log')).text),
              )
            }
          >
            {log === undefined ? '读取作业日志' : '刷新日志'}
          </button>
          <ErrorLine message={error} />
          {log !== undefined && <pre>{log || '暂未写入日志'}</pre>}
        </>
      )}
    </div>
  )
}
function RequestForm({
  kind,
  c,
  send,
  close,
}: {
  kind: Kind
  c: Controls
  send: Send
  close: () => void
}) {
  const [script, select] = useState(c.scripts[0])
  const [repo, choose] = useState(c.repositories[0])
  const [paths, add] = useState([0])
  return (
    <Dialog title={'申请' + names[kind]} close={close}>
      <Form
        label="提交审批"
        submit={async (f) => {
          const minutes = +field(f, 'valid')
          const scope =
            kind === 'gpu'
              ? {
                  script_key: script.key,
                  code_ref: field(f, 'code_ref'),
                  config_hash: field(f, 'config_hash'),
                  queue: field(f, 'queue'),
                  gpu_type: field(f, 'gpu_type'),
                  gpu_count: +field(f, 'gpu_count'),
                  max_minutes: +field(f, 'max_minutes'),
                }
              : {
                  repo,
                  base_sha: field(f, 'base_sha'),
                  allowed_paths: field(f, 'allowed_paths')
                    .split('\n')
                    .map((x) => x.trim())
                    .filter(Boolean),
                  summary: field(f, 'summary'),
                  allow_push: field(f, 'publish') !== 'local',
                  allow_pr: field(f, 'publish') === 'pr',
                }
          const changes = kind==='code_write'
            ? paths.map((n) => ({
                path: field(f, 'path' + n),
                content: f.has('delete' + n) ? null : String(f.get('content' + n)),
              }))
            : undefined
          await send('', {
            kind,changes,
            scope: { ...scope, expires_at: new Date(Date.now() + minutes * 60000).toISOString() },
          })
          close()
        }}
      >
        {kind === 'gpu' ? (
          <>
            <label>
              白名单脚本
              <select
                name="script_key"
                onChange={(e) => select(c.scripts.find((s) => s.key === e.target.value)!)}
              >
                {c.scripts.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.key} · {s.executor}
                  </option>
                ))}
              </select>
            </label>
            <div className="op-grid" key={script.key}>
              <label>
                队列
                <select name="queue">
                  {script.queues.map((q) => (
                    <option key={q}>{q}</option>
                  ))}
                </select>
              </label>
              <label>
                GPU 型号
                <select name="gpu_type">
                  {script.gpu_types.map((g) => (
                    <option key={g}>{g}</option>
                  ))}
                </select>
              </label>
              <label>
                卡数
                <input
                  type="number"
                  name="gpu_count"
                  defaultValue={1}
                  min="1"
                  max={script.max_gpus}
                  required
                />
              </label>
              <label>
                最长分钟数
                <input
                  type="number"
                  name="max_minutes"
                  defaultValue={Math.min(script.max_minutes, 60)}
                  min="1"
                  max={script.max_minutes}
                  required
                />
              </label>
            </div>
            <label>
              代码引用
              <input
                name="code_ref"
                required
                placeholder="Git SHA 或 snapshot: 加 64 位哈希"
                pattern="[a-f0-9]{40}|(snapshot:)?[a-f0-9]{64}"
              />
            </label>
            <label>
              配置 SHA-256
              <input
                name="config_hash"
                required
                placeholder="64 位小写十六进制"
                pattern="[a-f0-9]{64}"
              />
            </label>
          </>
        ) : (
          <>
            <label>
              目标仓库
              <select name="repo" onChange={(e) => choose(e.target.value)}>
                {c.repositories.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <label>
              基线 SHA
              <input name="base_sha" required pattern="[a-f0-9]{40}|[a-f0-9]{64}" />
            </label>
            <label>
              允许路径
              <textarea name="allowed_paths" required placeholder="每行一个相对路径，目录以 / 结尾" />
            </label>
            <label>
              变更摘要
              <input name="summary" required maxLength={500} />
            </label>
            <label>
              发布范围
              <select name="publish" key={repo} defaultValue="local">
                <option value="local">仅保存差异</option>
                <option value="push">推送独立任务分支</option>
                {repo.includes('/') && <option value="pr">推送并创建 PR</option>}
              </select>
            </label>
            <small>任务分支由服务端分配。合并须在仓库中人工完成。</small>
          </>
        )}
        {kind==='code_write'&&(
          <>
            <small>逐个填写文件的完整新内容，删除文件请勾选。提交后由审批人核对差异。</small>
            {paths.map((n) => (
              <div className="op-file" key={n}>
                <label>
                  相对路径
                  <input name={'path' + n} required />
                </label>
                <label>
                  文件内容
                  <textarea name={'content' + n} rows={4} />
                </label>
                <div className="row">
                  <label className="check">
                    <input name={'delete' + n} type="checkbox" />
                    删除该文件
                  </label>
                  {paths.length > 1 && (
                    <button type="button" onClick={() => add(paths.filter((x) => x !== n))}>
                      移除变更
                    </button>
                  )}
                </div>
              </div>
            ))}
            <button type="button" onClick={() => add([...paths, paths.at(-1)! + 1])}>
              添加文件
            </button>
          </>
        )}
        <label>
          审批有效期（分钟）
          <input name="valid" type="number" min="1" defaultValue="60" required />
        </label>
      </Form>
    </Dialog>
  )
}

type Send = (suffix: string, body: Record<string, unknown>) => Promise<void>
function Execute({ batch, send, close }: { batch: Approval[]; send: Send; close: () => void }) {
  const code = batch.find((a) => a.kind === 'code_write')
  const [first, second] = batch
  return (
    <Dialog title="确认执行范围" close={close}>
      <Form
        label="确认并执行"
        submit={async (f) => {
          await send('/' + first.id + '/execute', {
            scope: first.scope_json,
            companion: second ? { approval_id: second.id, scope: second.scope_json } : undefined,
          })
          close()
        }}
      >
        <div className="warning">将一次性使用{batch.length}份审批。重跑或修改范围需要重新申请。</div>
        {batch.map((a) => {
          const s = a.scope_json
          return (
            <p key={a.id}>
              {'repo' in s
                ? s.repo +
                  ' · ' +
                  s.target_branch +
                  ' · ' +
                  (s.allow_pr ? '推送并提 PR' : s.allow_push ? '推送分支' : '保存差异')
                : s.script_key +
                  ' · ' +
                  s.queue +
                  ' · ' +
                  s.gpu_type +
                  ' × ' +
                  s.gpu_count +
                  ' · ' +
                  s.max_minutes +
                  ' 分钟'}
            </p>
          )
        })}
        {code&&<p style={{overflowWrap:'anywhere'}}>将执行已审核的变更 · {code.proposal_sha256}</p>}
      </Form>
    </Dialog>
  )
}
export function Operations({ team, t, path }: { team: Team; t: Detail; path: string }) {
  const [kind, open] = useState<Kind>()
  const [batch, execute] = useState<Approval[]>()
  const [deny, reject] = useState<Approval>()
  const { busy, run, error } = useAction()
  const [reviewed, review] = useState('')
  const { state: readiness, hint } = useWriteReadiness(
    team,
    t.requires_code_write && ['waiting_approval', 'todo'].includes(t.stage),
  )
  if (!t.requires_code_write && !t.requires_gpu) return null
  const { code_policy, code_repository, controls } = team.project
  const c = {
    ...controls,
    repositories: (readiness?.repositories ?? controls.repositories).filter(
      (r) => !code_repository || r === code_repository,
    ),
  }
  const manager =
    team.project.role !== 'member' ||
    (team.me.id === t.owner_id && (!t.requires_code_write || code_policy === 'standard'))
  const enabled =
    !c.recovery &&
    (!t.requires_code_write || (c.code_write && code_policy !== 'off' && readiness?.ready !== false)) &&
    (!t.requires_gpu || c.gpu)
  const kinds: Kind[] = []
  if (t.requires_code_write) kinds.push('code_write')
  if (t.requires_gpu) kinds.push('gpu')
  const send: Send = async (suffix, body) => {
    try {
      await post(
        path + '/approvals' + suffix,
        suffix.endsWith('decide') ? body : { generation: t.generation, ...body },
        t.version,
      )
    } finally {
      team.refresh()
    }
  }
  const active = t.approvals.filter((a) => a.generation === t.generation)
  const latest = kinds.map((k) => active.findLast((a) => a.kind === k))
  const ready = latest.every(
    (a) => a && current(a) === 'approved' && (a.kind !== 'code_write' || a.proposal_sha256),
  )
  const eligible =
    ['waiting_approval', 'todo'].includes(t.stage) && t.deliveries.at(-1)?.rework_mode !== 'clarify_only'
  const old = t.approvals.filter((a) => !latest.includes(a))
  return (
    <section className="operations">
      <h2>审批与受控操作</h2>
      {eligible && (
        <small>
          {kinds.length === 2 ? '两项分别批准后才能一起执行。' : '批准后可执行一次。'}{' '}
          范围变化须重新申请。
          {t.requires_code_write && code_policy === 'managers'
            ? '本项目须由项目负责人或管理员审批。'
            : ''}
        </small>
      )}
      {hint}
      {!enabled && !hint && (
        <p className="warning">
          {c.recovery
            ? '安全恢复模式，仅可查看与核实停工。'
            : t.requires_code_write && code_policy === 'off'
              ? '项目已暂停 Agent 写入。'
              : '服务端已暂停新执行。'}
        </p>
      )}
      {kinds.map((k, i) => {
        const a = latest[i],
          status = a ? current(a) : undefined
        const requestable =
          eligible &&
          enabled &&
          (!a ||
            (a.kind === 'code_write' &&
              !a.proposal_sha256 &&
              ['approved', 'pending'].includes(status!)) ||
            ['denied', 'expired', 'revoked'].includes(status!) ||
            a.op_state === 'failed' ||
            a.op_state === 'cancelled' ||
            (status === 'used' && t.stage === 'waiting_approval'))
        const configured = k === 'gpu' ? c.scripts.length : c.repositories.length
        return (
          <article key={k} data-kind={k}>
            <div className="row wrap">
              <strong className="inline">
                {k === 'gpu' ? <Cpu /> : <GitBranch />}
                {names[k]}
              </strong>
              <span className={'op-state ' + status}>{status ? states[status] : '未申请'}</span>
            </div>
            {a && (
              <>
                <Scope a={a} team={team} />
                {status === 'used' && (
                  <Result
                    a={a}
                    path={path}
                    send={manager && !c.recovery ? send : undefined}
                    canRead={manager || t.assignee_user_id === team.me.id}
                  />
                )}
                {manager && !c.recovery && k === 'code_write' && status === 'approved' && (
                  <button disabled={busy} onClick={() => run(() => send('/' + a.id + '/revoke', {}))}>
                    撤销本次批准
                  </button>
                )}
                {manager && enabled && status === 'pending' && k === 'code_write' && (
                  <ProposalReview key={a.id} approval={a} path={path} reviewed={review} />
                )}
                {manager && enabled && status === 'pending' && (
                  <div className="inline">
                    <button
                      className="primary"
                      disabled={
                        busy ||
                        (k === 'code_write' && (!a.proposal_sha256 || reviewed !== a.proposal_sha256))
                      }
                      onClick={() =>
                        run(() =>
                          send('/' + a.id + '/decide', {
                            decision: 'approved',
                            proposal_sha256: a.proposal_sha256 ?? undefined,
                          }),
                        )
                      }
                    >
                      批准{names[k]}
                    </button>
                    <button className="danger" onClick={() => reject(a)}>
                      拒绝
                    </button>
                  </div>
                )}
              </>
            )}
            {requestable &&
              (configured ? (
                <button onClick={() => open(k)}>
                  {a ? '重新申请' : '申请'}
                  {names[k]}
                </button>
              ) : (
                <small>请联系管理员配置{names[k]}白名单。</small>
              ))}
          </article>
        )
      })}
      {manager && eligible && enabled && ready && (
        <button
          className="primary"
          disabled={!!t.blocked_by?.length || !!t.pending_stops}
          onClick={() => execute(latest as Approval[])}
        >
          执行已批准操作
        </button>
      )}
      <ErrorLine message={error} />
      {old.length > 0 && (
        <details>
          <summary>历史审批 · {old.length}</summary>
          {old.map((a) => (
            <article key={a.id}>
              <strong>
                第 {a.generation} 代 · {names[a.kind]} · {states[current(a)]}
              </strong>
              <Scope a={a} team={team} />
              {a.used_at && (
                <Result
                  a={a}
                  path={path}
                  send={manager && !c.recovery ? send : undefined}
                  canRead={manager}
                />
              )}
            </article>
          ))}
        </details>
      )}
      {kind && <RequestForm kind={kind} c={c} send={send} close={() => open(undefined)} />}
      {batch && <Execute batch={batch} send={send} close={() => execute(undefined)} />}
      {deny && (
        <Dialog title={'拒绝' + names[deny.kind] + '申请'} close={() => reject(undefined)}>
          <Form
            destructive
            label="确认拒绝"
            submit={async (f) => {
              await send('/' + deny.id + '/decide', { decision: 'denied', reason: field(f, 'reason') })
              reject(undefined)
            }}
          >
            <label>
              拒绝原因
              <textarea
                name="reason"
                required
                maxLength={2000}
                placeholder="说明需要调整的范围，申请人可重新提交。"
              />
            </label>
          </Form>
        </Dialog>
      )}
    </section>
  )
}
export function Integrations({ team }: { team: Team }) {
  const p = team.project,
    c = p.controls
  const [edit, open]=useState<{version:number;eventsOnly:boolean}>()
  const events={approval:'待审批',delivery:'待验收',blocked:'任务阻塞',stop:'停工未确认'}
  const contacts=team.me.service_contacts?.map(u=>'@'+u).join('、')||'服务器部署负责人'
  const [notice, set] = useState('')
  const { run, busy, error } = useAction()
  const change = async (body: Record<string, unknown>) => {
    await request(team.path,'PATCH',{...body,feishu_expected_version:edit?.version ?? p.feishu_version})
    open(undefined)
    set('')
    team.refresh()
  }
  const items: [string, boolean][] = [
    ['代码写入', c.code_write && !c.recovery],
    ['飞书提醒', c.feishu && !c.recovery],
    ['安全恢复模式', c.recovery],
  ]
  return (
    <>
      <h2>服务端状态</h2>
      <div className="panel switches">
        {items.map(([k, v]) => (
          <div className="row" key={k}>
            {k}
            <strong className={v ? 'green' : ''}>{v ? '开启' : '关闭'}</strong>
          </div>
        ))}
      </div>
      <div className="inline wrap">
        {c.recovery && <small>安全恢复期间仅可查看及核实停工。</small>}
        {!c.recovery && !c.code_write && (
          <small>{c.service?.pause_code ? '服务管理员已暂停写入。' : '部署环境未开放写入。'}</small>
        )}
        {!c.recovery && !c.feishu && (
          <small>
            {c.service?.pause_notifications ? '服务管理员已暂停提醒。' : '部署环境未开放提醒。'}
          </small>
        )}
        <small>服务设置请联系 {contacts}。项目管理员管理机器人，设备所有者控制接单。</small>
        {team.me.service_admin && (
          <a className="text-link" href="#/service">
            服务管理
          </a>
        )}
      </div>
      <h2>飞书群机器人</h2>
      <div className="panel hooks">
        <div className="row wrap">
          <strong>
            {c.recovery
              ? '恢复模式中，群提醒暂停'
              : !c.feishu
                ? '服务端尚未开放飞书提醒'
                : p.feishu_enabled
                  ? '已开启群提醒'
                  : p.feishu_configured
                    ? '已暂停群提醒'
                    : '未配置 Webhook'}
          </strong>
          {p.feishu_signed && <small>已启用签名</small>}
        </div>
        {p.feishu_configured && (
          <small>
            机器人第 {p.feishu_bot_version} 版 · {p.feishu_events.map((k) => events[k]).join('、')}
            {!p.feishu_test ? ' · 待测试' : ''}
          </small>
        )}
        {p.role !== 'member' && !c.recovery && (
          <div className="inline wrap">
            {c.feishu && (
              <button onClick={() => open({ version: p.feishu_version, eventsOnly: false })}>
                {p.feishu_configured ? '更新 Webhook' : '配置 Webhook'}
              </button>
            )}
            {c.feishu && p.feishu_configured && (
              <button
                disabled={busy}
                onClick={() => run(() => change({ feishu_enabled: !p.feishu_enabled }))}
              >
                {p.feishu_enabled ? '暂停提醒' : '恢复提醒'}
              </button>
            )}
            {c.feishu && p.feishu_configured && (
              <button onClick={() => open({ version: p.feishu_version, eventsOnly: true })}>
                选择提醒事件
              </button>
            )}
            {p.feishu_enabled && c.feishu && (
              <button
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await post(team.path + '/feishu/test', {}, p.feishu_version)
                    set('测试通知已排队，请在群内核对。')
                    team.refresh()
                  })
                }
              >
                测试通知
              </button>
            )}
            {p.feishu_configured && (
              <button
                className="danger"
                disabled={busy}
                onClick={async () => {
                  if (await confirmAction('清除地址和密钥后，本项目将停止发送群提醒。'))
                    void run(() => change({ feishu_webhook_url: null }))
                }}
              >
                <Trash2 />
                清除配置
              </button>
            )}
          </div>
        )}
        {p.feishu_test && (
          <small role="status">
            上一次测试 · {localTime(p.feishu_test.created_at)} ·{' '}
            {
              {
                queued: '已排队，等待回执',
                sent: '飞书已接收',
                failed: '发送失败，请检查配置',
                cancelled: '已取消',
              }[p.feishu_test.status]
            }
          </small>
        )}
        {notice && !p.feishu_test && <small role="status">{notice}</small>}
        <ErrorLine message={error} />
      </div>
      {edit && (
        <Dialog
          title={edit.eventsOnly ? '选择提醒事件' : '配置飞书群机器人'}
          close={() => open(undefined)}
        >
          <Form
            label="保存配置"
            submit={(f) =>
              change({
                feishu_events: f.getAll('events'),
                ...(!edit.eventsOnly && {
                  feishu_webhook_url: field(f, 'url'),
                  feishu_signing_secret: field(f, 'secret') || null,
                }),
              })
            }
          >
            {!edit.eventsOnly && (
              <>
                <label>
                  Webhook 地址
                  <input type="password" autoComplete="off" name="url" required />
                </label>
                <label>
                  签名密钥（可选）
                  <input name="secret" type="password" autoComplete="new-password" />
                </label>
                <small>保存会替换地址和密钥，留空密钥将关闭签名。原机器人待发送的提醒将取消。</small>
              </>
            )}
            <fieldset>
              <legend>提醒事件 · 至少选择一项</legend>
              {(Object.keys(events) as (keyof typeof events)[]).map((k) => (
                <label key={k} className="inline">
                  <input
                    type="checkbox"
                    name="events"
                    value={k}
                    defaultChecked={p.feishu_events.includes(k)}
                  />
                  {events[k]}
                </label>
              ))}
            </fieldset>
            <strong>通知示例</strong>
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {[
                p.name,
                p.prefix + '-' + (team.tasks[0]?.seq_no || 1),
                '待验收',
                location.origin + '/#/p/' + p.id + '/tasks/' + (team.tasks[0]?.id || '示例任务'),
              ].join('\n')}
            </p>
            <small>审批与验收在网页完成。保存事件设置后，尚未发送的提醒将取消。</small>
            {edit.version !== p.feishu_version && (
              <small role="alert">配置已变更，请关闭后重新读取。</small>
            )}
          </Form>
        </Dialog>
      )}
    </>
  )
}
