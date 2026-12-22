import { useState } from 'react'
import { createPortal } from 'react-dom'
import { GitFork } from 'lucide-react'
import { delegationLimit, type ChatMessage, type Detail, type Task } from '@linker/contracts'
import { agentLabel } from './identity-labels'
import { Dialog, Form, field, go, post, type Team } from './common'
import './collaborations.css'

type Source = { message?: ChatMessage; draft?: Detail }

export function StartCollaboration({ team, message, draft }: { team: Team } & Source) {
  const [source, open] = useState<Source>()
  const [lead, choose] = useState('')
  const [pool, select] = useState<string[]>([])
  if (team.project.controls.recovery) return null
  const candidates = team.participants.filter(
    (a) =>
      a.mode === 'connector' &&
      a.paired &&
      a.accepting_tasks &&
      a.capabilities_json.collaboration &&
      a.capabilities_json.reliable_receipts,
  )
  const eligible = new Set(candidates.map((a) => a.id))
  const ready = lead && eligible.has(lead) && pool.length && pool.every((id) => eligible.has(id))
  const close = () => open(undefined)
  return (
    <>
      <button
        type="button"
        disabled={team.offline}
        onClick={() => {
          choose('')
          select([])
          open({ message, draft })
        }}
      >
        {!message && <GitFork />}自主协作
      </button>
      {source &&
        createPortal(
          <Dialog title="发起自主协作" close={close}>
            {candidates.length < 2 ? (
              <div className="notice">
                需要一位主 Agent 和至少一位协作 Agent。请将支持自主协作的 Connector
                加入项目，完成配对并允许接单。
                <a className="text-link" href={'#/p/' + team.project.id + '/agents'}>
                  查看项目 Agent
                </a>
              </div>
            ) : (
              <Form
                label="授权并开始协作"
                disableSubmit={!ready || team.offline}
                submit={async (f, operation) => {
                  if (!ready || team.offline) return
                  const root = await post<Task>(
                    team.path + '/collaborations',
                    {
                      title: field(f, 'title'),
                      goal: field(f, 'goal'),
                      lead_agent_id: lead,
                      agent_ids: pool,
                      max_tasks: Number(field(f, 'limit')),
                      message_id: source.message?.id,
                      task_id: source.draft?.id,
                    },
                    source.message?.version ?? source.draft?.version,
                    operation,
                  )
                  close()
                  team.refresh()
                  go('/p/' + team.project.id + '/tasks/' + root.id)
                }}
              >
                {source.message && (
                  <div className="notice">
                    关联 {source.message.author_label}{' '}
                    的群聊消息。请填写可用于项目任务的目标，原消息和附件留在群聊。
                  </div>
                )}
                <label>
                  协作标题
                  <input
                    required
                    name="title"
                    readOnly={!!source.draft}
                    defaultValue={source.draft?.title}
                    maxLength={240}
                  />
                </label>
                <label>
                  协作目标与验收要求
                  <textarea
                    required
                    name="goal"
                    readOnly={!!source.draft}
                    defaultValue={source.draft?.goal}
                    maxLength={16000}
                    rows={4}
                    placeholder="说明预期成果，写入各执行者可用的必要信息。"
                  />
                </label>
                <label>
                  主 Agent
                  <select
                    required
                    name="lead"
                    value={lead}
                    onChange={(e) => {
                      choose(e.target.value)
                      select([])
                    }}
                  >
                    <option value="">选择负责拆解和汇总的 Agent</option>
                    {candidates.map((a) => (
                      <option key={a.id} value={a.id}>
                        {agentLabel(a, team.participants)} · {a.kind}
                        {a.status === 'offline' ? ' · 离线排队' : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="delegates">
                  <strong>允许参与的 Agent · 已选 {pool.length} 位</strong>
                  {team.participants
                    .filter((a) => a.id !== lead)
                    .map((a) => {
                      const checked = pool.includes(a.id)
                      return (
                        <label key={a.id} className="check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={
                              !lead ||
                              !eligible.has(a.id) ||
                              (!checked && pool.length >= delegationLimit)
                            }
                            onChange={() =>
                              select(checked ? pool.filter((id) => id !== a.id) : [...pool, a.id])
                            }
                          />
                          {agentLabel(a, team.participants)} · {a.kind}
                          {!eligible.has(a.id)
                            ? ' · 暂不可用'
                            : a.status === 'offline'
                              ? ' · 离线排队'
                              : ''}
                        </label>
                      )
                    })}
                </div>
                <label>
                  子任务上限
                  <input
                    name="limit"
                    type="number"
                    min={1}
                    max={delegationLimit}
                    defaultValue={4}
                    required
                  />
                </label>
                <small>
                  主 Agent
                  可在已选名单内派发只读子任务。只传本次任务说明和你验收通过的上游摘要，不带入文件、目录或记忆。汇总后由你验收。
                </small>
                <label className="check">
                  <input
                    key={lead + pool.join()}
                    type="checkbox"
                    required
                    disabled={!ready || team.offline}
                  />
                  {ready ? '同意按以上范围开始协作' : '请先选定主 Agent 和至少一位协作 Agent'}
                </label>
              </Form>
            )}
          </Dialog>,
          document.body,
        )}
    </>
  )
}

export function CollaborationProgress({ team, t }: { team: Team; t: Detail }) {
  if (!t.collaboration_root) return null
  const path = '#/p/' + team.project.id + '/tasks/'
  if (t.id !== t.collaboration_root)
    return (
      <a className="text-link" href={path + t.collaboration_root}>
        查看主任务与协作进度
      </a>
    )
  const start = t.events.find((e) => e.event_type === 'collaboration_started')?.payload_json
  const children = team.tasks.filter((child) => child.parent_task_id === t.id)
  const done = children.filter((c) => c.stage === 'done').length
  const status =
    t.stage === 'done'
      ? '汇总已验收'
      : t.stage === 'cancelling'
        ? '正在核实停工'
        : t.stage === 'cancelled'
          ? '协作已停止'
          : t.stage === 'todo'
            ? '请核对授权和接单状态后重新派发'
            : t.stage === 'in_review'
              ? '汇总待验收'
              : t.stage === 'waiting_answer'
                ? '主 Agent 等待答复'
                : !children.length
                  ? '等待主 Agent 提交分工'
                  : children.some((c) => c.stage === 'cancelled')
                    ? '有分支已取消，请核对依赖'
                    : done === children.length
                      ? '主 Agent 汇总阶段'
                      : '子任务执行与验收'
  const pool = Array.isArray(start?.agent_ids) ? start.agent_ids : []
  return (
    <section className="collab-progress" aria-label="协作进度">
      <strong>自主协作 · {status}</strong>
      <small>
        授权{' '}
        {pool
          .map((id) => {
            const agent = team.participants.find((a) => a.id === id)
            return agent ? agentLabel(agent, team.participants) : '已退出的 Agent'
          })
          .join('、')}{' '}
        · 最多 {String(start?.max_tasks)} 项
      </small>
      {children.length > 0 && (
        <>
          <progress max={children.length} value={done} aria-label="已验收子任务" />
          <small>
            已验收 {done} / {children.length} 项 · 在下方协作关系中查看各项进度
          </small>
        </>
      )}
    </section>
  )
}
