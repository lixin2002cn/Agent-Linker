import { useState } from 'react'
import { Check, CircleAlert, ListOrdered, RotateCcw } from 'lucide-react'
import { acceptsImages, isAllowedInference, type Agent, type Inference } from '@linker/contracts'
import { Dialog, ErrorLine, go, request, RequestError, Status, type Space } from './common'
import { clientName, modeLabel, modelDescription } from './agents'

const manual = '$manual'
function equal(a?: Inference | null, b?: Inference | null) {
  return a?.model === b?.model && a?.effort === b?.effort
}

function RunCapabilities({ a, choice }: { a: Agent; choice: Inference | null }) {
  const caps = a.capabilities_json
  const catalog = a.catalog
  const legacy = !catalog?.image_inputs
  const supported = !choice || (catalog && isAllowedInference(a.kind, catalog, choice))
  const files = caps.discussion_files === true && caps.answers === true
  const tasks = caps.task_materials === true && caps.reliable_receipts === true
  const images =
    (files || tasks) && acceptsImages(a.kind, catalog, choice, caps.discussion_images === true)
  const documents = '文本、Word、Excel、PPT、PDF、PNG'
  const custom = choice && !catalog?.models.some((m) => m.id === choice.model)
  const input = (enabled: boolean) => (enabled ? (images ? '文本和图片' : '文本') : '未开放')
  return (
    <section className="model-capabilities" aria-label="运行能力" aria-live="polite">
      <strong>运行能力</strong>
      {supported ? (
        <>
          <dl>
            <dt>附件输入</dt>
            <dd>
              讨论 · {input(files)}　任务 · {input(tasks)}
            </dd>
            <dt>讨论回件</dt>
            <dd>{!files ? '未开放' : caps.discussion_documents === true ? documents : '文本'}</dd>
            <dt>任务回件</dt>
            <dd>{caps.task_documents === true ? documents : '文本'}</dd>
            <dt>会话续接</dt>
            <dd>{caps.resume === true ? '可续接原任务会话' : '未报告支持'}</dd>
          </dl>
          {legacy ? (
            <small>旧版设备仅报告整体能力，未按模型区分。</small>
          ) : a.kind === 'antigravity' && !images ? (
            <small>当前后台通道只接收文本，避免图片被转发给生成会话标题的模型。</small>
          ) : custom || (!images && !choice && !catalog?.local.model) ? (
            <small>设备尚未确认此模型可接收图片。</small>
          ) : null}
        </>
      ) : (
        <small>请选择设备支持的模型和推理模式。</small>
      )}
    </section>
  )
}

function Editor({ a, space, close }: { a: Agent; space: Space; close: () => void }) {
  const catalog = a.catalog
  const [initial, setInitial] = useState(a.inference)
  const [version, setVersion] = useState(a.runtime_version)
  const [override, overrideSlots] = useState(a.slot_override ?? null)
  const [model, setModel] = useState(initial?.model ?? '')
  const [effort, setEffort] = useState(initial?.effort ?? null)
  const [manualInput, setManual] = useState(
    Boolean(initial && !catalog?.models.some((m) => m.id === initial.model)),
  )
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const selected = catalog?.models.find((m) => m.id === model)
  const choice = manualInput || model ? { model, effort } : null
  const modelChanged = !equal(initial, choice)
  const slotsChanged = override !== (a.slot_override ?? null)
  const changed = modelChanged || slotsChanged
  const slots = a.capabilities_json.slots
  const limit = Number(a.capabilities_json.slot_limit ?? slots ?? 0)
  const valid =
    (!modelChanged || !choice || (catalog && isAllowedInference(a.kind, catalog, choice))) &&
    (!slotsChanged || override === null || override <= limit)
  const stale = version !== a.runtime_version || !equal(initial, a.inference)
  const unavailable = a.inference && (!catalog || !isAllowedInference(a.kind, catalog, a.inference))
  const failed = a.status === 'offline' && a.runtime?.reason === 'cli_failed'
  function choose(id: string, custom = false) {
    setManual(custom)
    setModel(id)
    setEffort(null)
    setError('')
  }
  async function save() {
    if (saving || !changed || !valid || stale) return
    setSaving(true)
    setError('')
    try {
      await request(
        '/me/agents/' + a.id,
        'PATCH',
        {
          ...(modelChanged ? { inference: choice } : {}),
          ...(slotsChanged ? { slot_override: override } : {}),
        },
        version,
      )
      space.refresh()
      close()
    } catch (e) {
      setError(
        e instanceof RequestError && e.status === 422
          ? '设备不支持这组设置，请重新选择。'
          : e instanceof RequestError
            ? e.message
            : '暂时无法确认保存结果，请刷新后查看。',
      )
      space.refresh()
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <div className="row model-owner">
        <div className="device-meta">
          <strong>{a.name}</strong>
          <small>
            {clientName(a)} · {modelDescription(a)}
          </small>
        </div>
        <Status a={a} />
      </div>
      {failed ? (
        <p className="model-warning">
          <CircleAlert />
          {clientName(a)} 启动失败，当前无法接单。请在原电脑检查安装、启动路径和本机配置，再连接
          Connector。
        </p>
      ) : (
        unavailable && (
          <p className="model-warning">
            <CircleAlert />
            设备当前无法使用已保存的配置。请选择其他模型，或恢复本机设置后继续接单。
          </p>
        )
      )}
      {!catalog && !failed && <p>此设备尚未上报模型信息。请在原电脑启动或更新 Connector。</p>}
      {catalog && a.status === 'offline' && <small>离线 · 上次上报，重连后校验。</small>}
      <form
        className="model-editor"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <fieldset disabled={saving}>
          {catalog && (
            <>
              <small>
                {catalog.models.length
                  ? '设备上报的模型选项，账号访问权限以调用结果为准'
                  : catalog.custom
                    ? '手动输入模型 ID'
                    : '使用本机默认'}
                {a.catalog_reported_at &&
                  ' · ' + new Date(a.catalog_reported_at).toLocaleString('zh-CN')}
              </small>
              <label>
                模型
                <select
                  aria-label="模型"
                  value={manualInput ? manual : model}
                  onChange={(e) =>
                    choose(e.target.value === manual ? '' : e.target.value, e.target.value === manual)
                  }
                >
                  <option value="">
                    跟随本机设置{catalog.local.model ? ' · ' + catalog.local.model : ''}
                  </option>
                  {catalog.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                      {catalog.image_inputs?.models.includes(m.id) ? ' · 支持图片' : ''}
                    </option>
                  ))}
                  {(catalog.custom || manualInput) && <option value={manual}>手动输入模型 ID</option>}
                </select>
              </label>
              {manualInput ? (
                <label>
                  模型 ID
                  <input
                    required
                    aria-label="模型 ID"
                    value={model}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={a.kind === 'opencode' ? 'openai/模型名' : '填写客户端支持的模型 ID'}
                    maxLength={128}
                    onChange={(e) => choose(e.target.value.trim(), true)}
                  />
                </label>
              ) : (
                selected &&
                selected.label !== selected.id && <small className="model-id">{selected.id}</small>
              )}
              {selected &&
              selected.efforts.length > 0 &&
              ['codex', 'pi', 'antigravity', 'opencode'].includes(a.kind) ? (
                <div className="mode-options">
                  <strong id="reasoning-title">推理模式</strong>
                  <div role="radiogroup" aria-labelledby="reasoning-title">
                    {[null, ...selected.efforts].map((value) => (
                      <label key={value ?? ''} className={value === effort ? 'chosen' : ''}>
                        <input
                          type="radio"
                          name="effort"
                          value={value ?? ''}
                          checked={value === effort}
                          onChange={() => {
                            setEffort(value)
                            setError('')
                          }}
                        />
                        {value === effort && <Check aria-hidden="true" />}
                        {value ? modeLabel(value) : '默认'}
                      </label>
                    ))}
                  </div>
                  {selected.default_effort && (
                    <small>该模型默认使用 {modeLabel(selected.default_effort)}。</small>
                  )}
                </div>
              ) : (
                <small className="model-note">
                  {!choice
                    ? '模型与推理模式沿用这台设备的启动设置。'
                    : manualInput && !selected
                      ? '手动指定的模型由客户端校验，推理模式使用模型默认值。'
                      : '模型默认'}
                </small>
              )}
              {!valid && model && (
                <ErrorLine
                  message={
                    a.kind === 'opencode'
                      ? '请输入 openai/模型名。'
                      : '此设备不支持这个模型与模式的组合，请重新选择。'
                  }
                />
              )}
            </>
          )}
          {typeof slots === 'number' && <RunCapabilities a={a} choice={choice} />}
          {typeof slots === 'number' && (
            <div className="model-slots">
              <strong className="inline">
                <ListOrdered />
                并发数
              </strong>
              <select
                aria-label="并发数"
                value={override ?? ''}
                onChange={(e) => {
                  overrideSlots(e.target.value ? Number(e.target.value) : null)
                  setError('')
                }}
              >
                <option value="">跟随本机 · {slots}</option>
                {override && override > limit && (
                  <option value={override} disabled>
                    {override} · 超出设备上限
                  </option>
                )}
                {Array.from({ length: limit }, (_, i) => (
                  <option value={i + 1} key={i}>
                    {i + 1}
                  </option>
                ))}
              </select>
              <small>
                {a.status === 'online' ? '当前生效' : '上次生效'} {a.effective_slots ?? slots} · 设备上限{' '}
                {limit} · 跨项目共用，超额排队
              </small>
              <small>
                运行中 {a.running ?? 0} · 排队 {a.queued ?? 0}
              </small>
              {!a.capabilities_json.slot_limit && (
                <small>旧版 Connector 仅支持下调，升级后可提高上限。</small>
              )}
              {slotsChanged && <small>已开工的任务继续执行，空出名额后再接新任务。</small>}
            </div>
          )}
          {modelChanged && <small>模型从下轮派发生效。</small>}
          {stale && (
            <div className="row wrap">
              <small>其他页面已更新这项设置。</small>
              <button
                type="button"
                onClick={() => {
                  setInitial(a.inference)
                  setVersion(a.runtime_version)
                  overrideSlots(a.slot_override ?? null)
                  choose(
                    a.inference?.model ?? '',
                    Boolean(a.inference && !catalog?.models.some((m) => m.id === a.inference?.model)),
                  )
                  setEffort(a.inference?.effort ?? null)
                }}
              >
                载入新设置
              </button>
            </div>
          )}
          <ErrorLine message={error} />
          <div className="model-actions">
            {(choice || initial || override || a.slot_override) && (
              <button
                className="subtle"
                type="button"
                onClick={() => {
                  choose('')
                  overrideSlots(null)
                }}
                disabled={!choice && !override}
              >
                <RotateCcw />
                恢复本机设置
              </button>
            )}
            <button type="button" onClick={close}>
              取消
            </button>
            {(catalog || initial || typeof slots === 'number') && (
              <button type="submit" className="primary" disabled={!valid || !changed || stale}>
                {saving ? '保存中…' : '保存设置'}
              </button>
            )}
          </div>
        </fieldset>
      </form>
    </>
  )
}

export default function ModelSettings({ space, id }: { space: Space; id: string }) {
  const a = space.agents.find((agent) => agent.id === id)
  const close = () => go('/agents')
  return (
    <Dialog title="运行设置" close={close}>
      {a?.mode === 'connector' && a.paired ? (
        <Editor key={id} a={a} space={space} close={close} />
      ) : (
        <p>当前账号找不到这个已配对的 Agent。请核对登录账号和设备配对状态。</p>
      )}
    </Dialog>
  )
}
