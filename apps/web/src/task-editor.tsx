import { useState } from 'react'
import type { Detail } from '@linker/contracts'
import { Dialog, Form, field, request, type Team } from './common'
import { taskCode } from './flow'

export function taskFields(form: FormData) {
  return {
    title: field(form, 'title'),
    goal: field(form, 'goal'),
    acceptance: field(form, 'acceptance'),
    branch: field(form, 'branch'),
    pr_url: field(form, 'pr_url'),
  }
}

export function TaskFields({ task }: { task?: Detail }) {
  const [title, setTitle] = useState(task?.title ?? '')
  const [goal, setGoal] = useState(task?.description ?? task?.goal ?? '')
  const [acceptance, setAcceptance] = useState(task?.acceptance ?? '')
  const locked = !!(task?.deliveries.length || task?.active_operations || task?.pending_stops)
  const revised =
    task &&
    (title.trim() !== task.title ||
      goal.trim() !== (task.description ?? task.goal) ||
      acceptance.trim() !== (task.acceptance ?? ''))
  const limit = 16000 - (acceptance ? '\n\n验收要求\n'.length : 0)
  return (
    <>
      <label>
        任务标题
        <input
          name="title"
          required
          maxLength={240}
          placeholder="需要核对什么？"
          readOnly={locked}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <label>
        任务说明与授权输入
        <textarea
          name="goal"
          rows={4}
          required
          maxLength={Math.max(1, limit - acceptance.length)}
          placeholder="写明目标、共享目录别名和需要核对的文件。"
          readOnly={locked}
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
        />
      </label>
      <label>
        验收要求
        <textarea
          name="acceptance"
          rows={2}
          maxLength={Math.max(0, 16000 - goal.length - '\n\n验收要求\n'.length)}
          placeholder="例如，提交逐题结果和可复核的计算过程。"
          readOnly={locked}
          value={acceptance}
          onChange={(e) => setAcceptance(e.target.value)}
        />
      </label>
      {locked && (
        <small>
          {task?.deliveries.length
            ? '交付后保留原任务要求。需要补充或重做时，请在待验收的交付中说明。'
            : '请等待受控操作结束或确认停工后再调整任务要求。'}
        </small>
      )}
      {revised && task.stage !== 'todo' && (
        <label className="check task-reset">
          <input type="checkbox" name="reset_dispatch" required />
          确认停止原执行并撤销未用审批。任务回到待派发，确认停工后可按新要求重新派发。
        </label>
      )}
      <details className="task-reference-fields" open={!!(task?.branch || task?.pr_url)}>
        <summary>关联 GitHub 分支或 PR</summary>
        <label>
          关联分支
          <input
            name="branch"
            maxLength={255}
            defaultValue={task?.branch}
            placeholder="feat/eval-report"
          />
        </label>
        <label>
          PR 链接
          <input
            name="pr_url"
            type="url"
            maxLength={512}
            defaultValue={task?.pr_url}
            placeholder="https://github.com/owner/repo/pull/118"
            pattern="https://github\.com/[\w\-]+/[\w.\-]+/pull/[1-9]\d*/?"
            title="请填写 GitHub PR 完整链接"
          />
        </label>
        <small>仅用于查阅。代码写入的目标分支由审批流程单独确定。</small>
      </details>
    </>
  )
}

export function EditTask({ team, task, close }: { team: Team; task: Detail; close: () => void }) {
  const [owner, select] = useState(task.owner_id)
  const present = team.members.some((m) => m.id === owner)
  return (
    <Dialog title={'编辑 ' + taskCode(team, task)} close={close}>
      <Form
        label="保存修改"
        submit={async (f) => {
          const fields = taskFields(f)
          if (
            owner === task.owner_id &&
            fields.title === task.title &&
            fields.goal === (task.description ?? task.goal) &&
            fields.acceptance === (task.acceptance ?? '') &&
            fields.branch === (task.branch ?? '') &&
            fields.pr_url === (task.pr_url ?? '')
          )
            return close()
          try {
            await request(
              team.path + '/tasks/' + task.id,
              'PATCH',
              {
                ...fields,
                owner_id: owner,
                reset_dispatch: f.has('reset_dispatch'),
              },
              task.version,
            )
            close()
          } finally {
            team.refresh()
          }
        }}
      >
        <TaskFields task={task} />
        <label>
          人类负责人
          <select
            value={present ? owner : ''}
            onChange={(e) => select(e.target.value)}
            required
            disabled={!!(task.active_operations || task.pending_stops)}
          >
            {!present && (
              <option disabled value="">
                成员已退出，请重新选择
              </option>
            )}
            {team.members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name} · @{m.github_login}
              </option>
            ))}
          </select>
        </label>
        {owner !== task.owner_id && (
          <small>由新负责人处理澄清和验收。原执行者保持不变，未使用的审批将撤销。</small>
        )}
      </Form>
    </Dialog>
  )
}
