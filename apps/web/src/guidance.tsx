import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
import type { Guidance } from '@linker/contracts'
import { Dialog, Form, field, post, type Team } from './common'

const states = {
  pending: '等待本轮接收',
  delivered: '已送达本轮',
  failed: '未送达，原轮次已结束或拒绝接收',
  unconfirmed: '送达未确认，请核对本轮状态',
}
export function GuidanceHistory({ value, only }: { value?: Guidance; only?: unknown }) {
  const latest = value?.history.findLast((entry) => entry.state === 'delivered')
  return value?.history.map((entry) =>
    only && only !== entry.id ? null : (
      <div
        key={entry.id}
        role="status"
        style={{ flexBasis: '100%', minWidth: 0, overflowWrap: 'anywhere' }}
      >
        <strong>{states[entry.state]}</strong>
        {entry.state === 'delivered' && latest !== entry && ' · 较早引导'}
        <div style={{ whiteSpace: 'pre-wrap' }}>{entry.instruction}</div>
      </div>
    ),
  )
}

type RunProps = {
  team: Team
  run: string
  label: string
  scope: string
  value?: Guidance
  restart?: string
  task?: { url: string; generation: number; version: number }
  refresh?: () => void
}
type Target = RunProps & {
  owner: symbol
  editorId: symbol
  key?: string | null
  stale?: boolean
}
const Editor = createContext<Dispatch<SetStateAction<Target | undefined>> | null>(null)

export function GuideRun(props: RunProps) {
  const open = useContext(Editor)!
  const [owner] = useState(() => Symbol())
  const { team, run, value, task, restart } = props
  const last = value?.history.at(-1)
  const waiting = last?.state === 'pending' || last?.state === 'unconfirmed'
  const live = value?.turn_key
  // Invalidate the original target even if another action later reuses its row.
  useLayoutEffect(
    () => () => {
      open((current) =>
        current?.owner === owner && !current.stale ? { ...current, stale: true } : current,
      )
    },
    [open, owner, run, live, task?.version, task?.generation, restart, waiting],
  )
  if (!live && !restart) return null
  return (
    <button
      type="button"
      disabled={team.offline || team.project.controls.recovery || waiting}
      onClick={() => open({ ...props, owner, key: live, editorId: Symbol() })}
    >
      {waiting ? '等待确认' : live ? '本轮引导' : '引导'}
    </button>
  )
}

// A project membership owns the editor, so a finished row cannot throw away a
// partly written correction. Losing that membership removes the entire scope.
export function GuidanceEditor({ children, blocked }: { children: ReactNode; blocked: boolean }) {
  const [target, open] = useState<Target>()
  return (
    <Editor.Provider value={open}>
      {children}
      {target && (
        <Correction
          target={target}
          blocked={blocked}
          close={() => open((current) => (current?.editorId === target.editorId ? undefined : current))}
        />
      )}
    </Editor.Provider>
  )
}

function Correction({
  target,
  blocked,
  close,
}: {
  target: Target
  blocked: boolean
  close: () => void
}) {
  const { team, label, scope, task, restart, refresh, stale } = target
  return (
    <Dialog title={'引导 ' + label} close={close}>
      <Form
        disableSubmit={stale || blocked}
        label={target.key ? '发送到本轮' : '确认停止后重新回答'}
        submit={async (f, operation) => {
          if (stale || blocked) throw Error('运行已变化，请保留草稿并核对最新状态。')
          const instruction = field(f, 'instruction')
          if (task && target.key) {
            await post(
              task.url + '/guide',
              {
                attempt_id: target.run,
                generation: task.generation,
                goal: instruction,
                turn_key: target.key,
              },
              task.version,
              operation,
            )
          } else if (target.key) {
            await post(
              team.path + '/discussion-answers/' + target.run + '/steer',
              { turn_key: target.key, instruction },
              undefined,
              operation,
            )
          } else if (restart) {
            await post(restart, { instruction }, undefined, operation)
          } else throw Error('本轮已结束。')
          close()
          if (refresh) refresh()
          else team.refresh()
        }}
      >
        <p>
          {target.key
            ? '只调整这次运行，保留当前会话和权限。送达表示本轮已接收，处理结果请核对最终回复。'
            : '本次运行无法实时接收。确认停止后将开新会话，按新要求回答。不会再次发送附件或选区。'}
        </p>
        <label>
          更正要求
          <textarea
            name="instruction"
            required
            rows={4}
            maxLength={12000}
            placeholder="例如，改为按类别等权计算准确率"
          />
        </label>
        <small>
          {scope}
          {task ? ' · 任务目标和验收要求保持不变' : ''}
        </small>
        {stale && <p role="alert">原轮次已结束或变更。请复制草稿，关闭后将丢弃本次更正。</p>}
        {blocked && !stale && <p role="alert">暂时无法发送，草稿已保留。</p>}
      </Form>
    </Dialog>
  )
}
