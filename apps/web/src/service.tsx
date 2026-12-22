import { useEffect, useState } from 'react'
import type { ServiceFlags, ServiceSettings, ServicePreview } from '@linker/contracts'
import { Dialog, ErrorLine, request, post, useAction, type Space } from './common'

const names = {
  pause_code: '暂停代码写入',
  pause_notifications: '暂停飞书提醒',
  recovery: '安全恢复模式',
}
export function ServiceAdmin({ space }: { space: Space }) {
  const [saved, store] = useState<ServiceSettings>()
  const [draft, set] = useState<ServiceFlags>()
  const [impact, show] = useState<ServicePreview>()
  const [notice, tell] = useState('')
  const action = useAction()
  const load = async () => {
    const data = await request<ServiceSettings>('/service')
    store(data)
    set({
      pause_code: data.pause_code,
      pause_notifications: data.pause_notifications,
      recovery: data.recovery,
    })
  }
  useEffect(() => {
    void action.run(load)
  }, [])
  const keys = Object.keys(names) as (keyof ServiceFlags)[]
  const changes = keys.filter((k) => draft?.[k] !== saved?.[k])
  return (
    <section>
      <h1>服务管理</h1>
      <small>作用于所有项目。部署环境决定可启用的范围，项目权限和设备所有者的接单设置仍单独生效。</small>
      {saved && draft && (
        <>
          <strong>当前配置 · 第 {saved.version} 版</strong>
          <div className="panel">
            {keys.map((key) => {
              const fixed =
                key === 'recovery'
                  ? saved.limits.recovery
                  : key === 'pause_code'
                    ? !saved.limits.code
                    : !saved.limits.feishu
              return (
                <div className="line wrap" key={key}>
                  <label className="inline">
                    <input
                      type="checkbox"
                      disabled={fixed || action.busy}
                      checked={fixed || draft[key]}
                      onChange={(e) => {
                        set({ ...draft, [key]: e.target.checked })
                        tell('')
                      }}
                    />
                    {names[key]}
                  </label>
                  <small>
                    {fixed
                      ? '部署环境已锁定，需要修改服务配置并重启'
                      : saved[key]
                        ? '当前已开启'
                        : '当前已关闭'}
                  </small>
                </div>
              )
            })}
          </div>
          <div className="inline">
            <button
              className="primary"
              disabled={!changes.length || action.busy}
              onClick={() =>
                void action.run(async () => {
                  show(await post<ServicePreview>('/service/preview', draft, saved.version))
                })
              }
            >
              预览服务变更
            </button>
            <button onClick={() => void action.run(load)}>重新读取配置</button>
          </div>
          {impact && (
            <Dialog title="确认服务变更" close={() => show(undefined)}>
              {changes.map((k) => (
                <p key={k}>
                  {names[k]} · {draft[k] ? '开启' : '关闭'}
                </p>
              ))}
              <p>
                影响 {impact.projects} 个项目，包含 {impact.tasks} 个排队或运行中的任务与回答。
              </p>
              <p>
                有 {impact.approvals} 项待处理写入审批，{impact.active} 项运行中的操作和 {impact.notices}{' '}
                条待投递提醒。
              </p>
              {changes.includes('recovery') && (
                <small>
                  {draft.recovery
                    ? '恢复模式会暂停新执行、项目更改和提醒，保留核对与停工。'
                    : '退出恢复模式后，符合授权的排队工作和提醒会继续。'}
                </small>
              )}
              {changes.includes('pause_code') && (
                <small>开关只决定能否开始写入。已发出的操作仍需单独核实停工。</small>
              )}
              {changes.includes('pause_notifications') && (
                <small>通知恢复后，当前机器人仍有效的待投递提醒会继续发送。</small>
              )}
              <ErrorLine message={action.error} />
              <button
                disabled={action.busy}
                className="primary"
                onClick={() =>
                  void action.run(async () => {
                    await post(
                      '/service/apply',
                      { ...draft, impact_hash: impact.impact_hash },
                      saved.version,
                    )
                    show(undefined)
                    await load()
                    tell('服务设置已更新。')
                    space.refresh()
                  })
                }
              >
                确认服务变更
              </button>
            </Dialog>
          )}
        </>
      )}
      {notice && <p role="status">{notice}</p>}
      {!impact && <ErrorLine message={action.error} />}
    </section>
  )
}
