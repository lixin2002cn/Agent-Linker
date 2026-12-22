import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { Paperclip, Download, FileText, X, RotateCcw, Scan } from 'lucide-react'
import type { Anchor, Rect } from '@linker/contracts'
import { mediaLimit } from '@linker/contracts/file-limits'
import { api, post, request, RequestError, sessionSignal, type Team } from './common'
import { agentLabel } from './identity-labels'
import { modelBindings } from './selected-agents'
import { FullReader, loadPreview } from './full-reader'
import { LocalAttachmentReader } from './local-files'
import { useDirectoryReferences, OpenReference, type ReferenceCard } from './directory-references'
import './discussion-files.css'

type Pending = {
  key: string
  file: File
  upload?: string
  stagedAt?: number
  noSpace?: boolean
  digest?: string
  consent?: string
  receivers?: string[]
  prepared?: string
  page?: number
  crop?: Rect
  selectionOnly?: boolean
  state?: string
}
type Upload = string | { id: string; selection_only: true; crop: Rect; page?: number }
type Stored = {
  id: string
  parent_id: string
  name: string
  size: number
  content_sha256: string
  removable: boolean
  allow_download: boolean
  selection_only?: boolean
  inputs?: { label: string; kind: string; page: number | null; crop?: Rect }[]
}
const drafts = new Map<string, Pending[]>()
const subscribers = new EventTarget()
sessionSignal.addEventListener('abort', () => drafts.clear())
const size = (n: number) =>
  n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'
function mode(name: string) {
  if (/\.(png|webp|jpe?g)$/i.test(name)) return '原图'
  if (
    /\.(pdf|docx|pptx|xlsx|txt|csv|tsv|md|markdown|tex|jsonl?|xml|ya?ml|py|ts|js|jsx|tsx|log|html?|css|rst|diff|patch|sql|sh|c|cpp|java|go|rs)$/i.test(
      name,
    )
  )
    return '提取文字'
  return ''
}
function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('无法读取本地文件'))
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(file)
  })
}
function cropAnchor({ crop, page }: { crop?: Rect; page?: number | null }): Anchor | undefined {
  if (crop) return page ? { type: 'pdf', page, rect: crop } : { type: 'image', rect: crop }
}
function cropLabel(page?: number | null) {
  return page ? '第 ' + page + ' 页选区' : '图片选区'
}
function sameCrop(a?: Rect, b?: Rect) {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h)
}
function uncheck(item: Pending) {
  item.receivers = undefined
  item.consent = undefined
}
// Switching the set of addressees invalidates earlier checks even if the user
// later returns to the same set. Keep the selected area with its file.
function Audience({
  items,
  selected,
  dismiss,
}: {
  items: Pending[]
  selected: string
  dismiss?: () => void
}) {
  useLayoutEffect(() => {
    for (const item of items) if (item.consent !== selected) uncheck(item)
    dismiss?.()
  }, [items, selected, dismiss])
  return null
}

export function useUploads(team: Team, draftKey: string, used = 0) {
  const enabled = !!team.project.controls.attachments?.uploads
  const key = JSON.stringify([team.me.id, team.project.membership_id, draftKey])
  const [, render] = useState(0)
  const redraw = () => render((n) => n + 1)
  const items = drafts.get(key) ?? []
  // A restored draft keeps its files but never a previous approval to share
  // model inputs. A late receipt can arrive in an unmounted instance.
  useLayoutEffect(() => {
    const saved = drafts.get(key)
    if (saved?.some((item) => item.consent)) {
      saved.forEach(uncheck)
      redraw()
    }
    subscribers.addEventListener(key, redraw)
    return () => subscribers.removeEventListener(key, redraw)
  }, [key])
  const refs = useDirectoryReferences(team, key, used + items.length, redraw)
  const count = items.length + refs.count
  const [error, warn] = useState<{ key: string; text: string; large?: string }>({ key: '', text: '' })
  const [opened, open] = useState<Pending>()
  const [editor, edit] = useState<{ item: Pending; audience: string; receivers: string[] }>()
  const [pending, setPending] = useState(false)
  const locked = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  function update(next: Pending[]) {
    if (next.length) drafts.set(key, next)
    else drafts.delete(key)
    redraw()
  }
  function add(files: FileList) {
    if (!enabled || locked.current || team.offline || team.project.controls.recovery) return
    const next = [...items]
    let text = ''
    let large: string | undefined
    for (const file of files) {
      if (next.length + refs.count + used >= 8) {
        text = '每条消息最多 8 个文件。'
        break
      }
      if (file.size > mediaLimit) {
        large = file.name
        text = file.name + ' 超过 4 MiB，未上传。'
        continue
      }
      if (
        !file.name ||
        file.name.startsWith('.') ||
        /[\\/\x00-\x1f]|\.(?:pem|key|p12|pfx|exe|dll|cmd|bat|msi|com|scr)$/i.test(file.name)
      ) {
        text = '请移除敏感文件或可执行文件。'
        continue
      }
      next.push({ key: crypto.randomUUID(), file })
    }
    warn({ key, text, large })
    update(next)
  }
  function remove(item: Pending) {
    if (locked.current) return
    if (item.upload)
      void request(team.path + '/attachments/' + item.upload + '?draft=1', 'DELETE').catch(() => {})
    update(items.filter((f) => f !== item))
  }
  const drop = {
    onDragOver: (e: DragEvent) => {
      if (e.dataTransfer.types.includes('Files')) e.preventDefault()
    },
    onDrop: (e: DragEvent) => {
      if (e.dataTransfer.files.length) {
        e.preventDefault()
        e.stopPropagation()
        add(e.dataTransfer.files)
      }
    },
    onPaste: (e: ClipboardEvent) => {
      if (e.clipboardData.files.length) {
        e.preventDefault()
        e.stopPropagation()
        add(e.clipboardData.files)
      }
    },
  }
  const audience = (targets: string[]) =>
    targets.length ? JSON.stringify(modelBindings(targets, team.participants)) : ''
  function blocked(targets: string[], images: boolean) {
    return (
      !team.project.controls.attachments?.inputs ||
      targets.some((id) => {
        const caps = team.participants.find((a) => a.id === id)?.capabilities_json
        return !caps?.discussion_files || (images && !caps.discussion_images)
      })
    )
  }
  async function stage(item: Pending) {
    if (item.upload && item.stagedAt && Date.now() - item.stagedAt >= 24 * 60 * 60 * 1000)
      throw new RequestError(410, 'unavailable')
    if (item.upload) return item.upload
    item.noSpace = false
    item.state = '上传中'
    redraw()
    const data = await post<{ id: string }>(
      team.path + '/attachment-uploads',
      { name: item.file.name, base64: await encode(item.file) },
      undefined,
      'upload/' + item.key,
    ).catch((e) => {
      item.noSpace = e instanceof RequestError && e.status === 413
      throw e
    })
    item.upload = data.id
    item.stagedAt = Date.now()
    item.state = '已暂存'
    return data.id
  }
  async function chooseCrop(item: Pending, selected: string, receivers: string[]) {
    if (locked.current) return
    locked.current = true
    setPending(true)
    // Cancelling a new crop, or failing to load its preview, must never
    // silently fall back to sharing an original, an entire page or all text.
    if (!item.crop) uncheck(item)
    try {
      if (!item.digest) {
        const hash = await crypto.subtle.digest('SHA-256', await item.file.arrayBuffer())
        item.digest = Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('')
      }
      await stage(item)
      edit({ item, audience: selected, receivers })
    } catch (err) {
      item.state =
        err instanceof RequestError && err.status === 410
          ? '暂存已过期，请移除后重新添加'
          : '暂存失败，可重新框选'
    } finally {
      locked.current = false
      setPending(false)
    }
  }
  async function payload(targets: string[] = []) {
    if (error.key === key && error.text) throw new RequestError(400, 'invalid')
    if (locked.current || count + used > 8) throw new RequestError(409, 'conflict')
    const bindings = modelBindings(targets, team.participants)
    if (bindings.some((b) => !b.auth_version || !b.pairing_fingerprint))
      throw new RequestError(409, 'recipient_changed')
    const versions = {
      ...(refs.count ? { directory_refs: refs.payload } : {}),
      ...(bindings.length ? { model_bindings: bindings } : {}),
    }
    if (!items.length) return versions
    if (!enabled) throw new RequestError(503, 'unavailable')
    const selected = audience(targets)
    locked.current = true
    setPending(true)
    const upload_ids: Upload[] = [],
      model_uploads: string[] = [],
      model_pages: Record<string, number> = {},
      model_crops: Record<string, Rect> = {},
      model_recipients: Record<string, string[]> = {}
    // An earlier upload can still be awaiting its receipt when this draft is
    // reopened. Freeze every sharing choice before the first network request.
    const plan = items.map((item) => ({
      item,
      selectionOnly: item.selectionOnly,
      page: item.page,
      crop: item.crop && { ...item.crop },
      recipients: selected && item.consent === selected ? item.receivers?.slice() : undefined,
    }))
    try {
      for (const { item, selectionOnly, page, crop, recipients } of plan) {
        try {
          const id = await stage(item)
          if (selectionOnly) {
            if (!crop) throw new RequestError(422, 'invalid')
            upload_ids.push({ id, selection_only: true, crop, page })
          } else upload_ids.push(id)
          if (recipients?.length) {
            if (blocked(recipients, page !== undefined || mode(item.file.name) === '原图'))
              throw new RequestError(422, 'material_unsupported')
            model_recipients[id] = recipients
            model_uploads.push(id)
          }
          if (selectionOnly || recipients?.length) {
            if (page !== undefined) {
              if (!Number.isInteger(page) || page < 1 || page > 500)
                throw new RequestError(422, 'invalid')
              if (!selectionOnly) model_pages[id] = page
            }
            if (crop) {
              if (/\.pdf$/i.test(item.file.name) !== (page !== undefined))
                throw new RequestError(422, 'invalid')
              if (!selectionOnly) model_crops[id] = crop
            }
            const selection = { page, crop }
            const signature = JSON.stringify(selection)
            if (item.prepared !== signature) {
              item.prepared = undefined
              item.state = '读取材料'
              redraw()
              const receipt = await post<{ id: string; page?: number; crop?: Rect }>(
                team.path + '/attachment-uploads/' + id + '/prepare',
                selection,
                undefined,
                'prepare/' + item.key,
              )
              if (receipt.id !== id || receipt.page !== page || !sameCrop(receipt.crop, crop))
                throw new RequestError(409, 'file_changed')
              item.prepared = signature
            }
          }
          item.state = '已暂存'
        } catch (e) {
          item.state =
            e instanceof RequestError && [404, 410].includes(e.status) && item.upload
              ? '暂存已失效，请移除后重新添加'
              : item.upload
                ? item.crop
                  ? '无法读取选区，请重试或重新框选'
                  : item.page !== undefined
                    ? '无法读取这页，请检查页码或换一份文件'
                    : /\.(pdf|docx|pptx)$/i.test(item.file.name)
                      ? '无法提取，请切换为单页图片或取消勾选'
                      : '无法处理，请更换文件或取消勾选'
                : '上传失败，重新发送可重试'
          throw e
        } finally {
          redraw()
        }
      }
      return { ...versions, upload_ids, model_uploads, model_pages, model_recipients, model_crops }
    } finally {
      locked.current = false
      setPending(false)
    }
  }
  function clear() {
    refs.clear()
    const remaining = drafts.get(key)?.filter((i) => !items.includes(i))
    if (remaining) update(remaining)
    subscribers.dispatchEvent(new Event(key))
    warn({ key, text: '' })
  }
  function button(busy = false) {
    const reference = refs.button(busy || pending)
    if (!enabled) return reference
    return (
      <>
        {reference}
        <button
          type="button"
          className="icon"
          aria-label="从电脑添加附件"
          disabled={
            busy || pending || team.offline || team.project.controls.recovery || count + used >= 8
          }
          onClick={() => input.current?.click()}
        >
          <Paperclip />
        </button>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          className="df-choose"
          onChange={(e) => {
            if (e.target.files) add(e.target.files)
            e.target.value = ''
          }}
        />
      </>
    )
  }
  function tray(targets: string[] = [], busy = false) {
    const selected = audience(targets)
    const editable = enabled && !busy && !pending && !team.offline && !team.project.controls.recovery
    const active =
      editable && editor?.audience === selected && items.includes(editor.item) ? editor.item : undefined
    const checked = !!selected && items.some((i) => i.consent === selected)
    return (
      <>
        <Audience
          items={items}
          selected={selected}
          dismiss={editor && !active ? () => edit(undefined) : undefined}
        />
        {items.length > 0 && !enabled && <small>上传已暂停，可移除附件后发送文字。</small>}
        {items.length > 0 && (
          <div className="df-tray">
            {items.map((item) => {
              const label = mode(item.file.name)
              const recipients = selected === item.consent ? (item.receivers ?? []) : []
              const checked = !!recipients.length
              const paged = /\.(pdf|docx|pptx)$/i.test(item.file.name)
              const canCrop = label === '原图' || /\.pdf$/i.test(item.file.name)
              const choices = [...new Set(targets)].map((id) => {
                const unavailable = blocked([id], label === '原图' || item.page !== undefined)
                const agent = team.participants.find((a) => a.id === id)
                const name = agent ? agentLabel(agent, team.participants) : 'Agent'
                const picked = recipients.includes(id)
                return (
                  <label key={id} title={name}>
                    <input
                      type="checkbox"
                      disabled={busy || pending || (unavailable && !picked)}
                      checked={picked}
                      onChange={() => {
                        item.receivers = picked
                          ? recipients.filter((r) => r !== id)
                          : [...recipients, id]
                        item.consent = item.receivers.length ? selected : undefined
                        item.state = item.upload ? '已暂存' : ''
                        redraw()
                      }}
                    />
                    给 {targets.length === 1 ? 'Agent' : name}
                    {unavailable
                      ? ' · 不支持'
                      : item.crop
                        ? ' · 仅选区'
                        : !checked || !paged
                          ? ' · ' + (item.page === undefined ? label : '单页图片')
                          : ''}
                  </label>
                )
              })
              const changePage = (page?: number) => {
                if (item.crop) uncheck(item)
                item.crop = undefined
                item.page = page
                item.state = item.upload ? '已暂存' : ''
                redraw()
              }
              return (
                <div key={item.key} className="df-pending">
                  <button
                    type="button"
                    className="df-primary"
                    onClick={() => open(item)}
                    data-tip={item.file.name}
                  >
                    <FileText />
                    <span>
                      <b>{item.file.name}</b>
                      <small>
                        {size(item.file.size)}
                        {item.noSpace ? ' · 附件额度不足' : item.state ? ' · ' + item.state : ''}
                      </small>
                    </span>
                  </button>
                  {item.noSpace && (
                    <button
                      type="button"
                      disabled={!editable}
                      onClick={() => {
                        remove(item)
                        refs.open(item.file.name)
                      }}
                    >
                      移除并改用目录引用
                    </button>
                  )}
                  {(selected || canCrop) &&
                    (label ? (
                      <>
                        {choices}
                        {checked && paged && !item.crop && (
                          <span className="df-page">
                            <select
                              aria-label={item.file.name + ' 的处理方式'}
                              disabled={busy || pending}
                              value={item.page === undefined ? 'text' : 'page'}
                              onChange={(e) => changePage(e.target.value === 'page' ? 1 : undefined)}
                            >
                              <option value="text">提取文字</option>
                              <option value="page" disabled={blocked(recipients, true)}>
                                {blocked(recipients, true) ? '单页图片（设备不支持）' : '单页图片'}
                              </option>
                            </select>
                            {item.page !== undefined && (
                              <label>
                                第
                                <input
                                  aria-label={item.file.name + ' 页码'}
                                  type="number"
                                  disabled={busy || pending}
                                  min="1"
                                  max="500"
                                  value={item.page || ''}
                                  onChange={(e) => changePage(Number(e.target.value))}
                                />
                                页
                              </label>
                            )}
                          </span>
                        )}
                        {canCrop && (
                          <span className="df-crop">
                            <button
                              type="button"
                              disabled={!editable}
                              data-tip="原件暂存至服务器，仅本人可见。框选后可选择仅分享选区。"
                              onClick={() => void chooseCrop(item, selected, recipients)}
                            >
                              <Scan />
                              {item.crop
                                ? cropLabel(item.page) + ' · 调整'
                                : item.upload
                                  ? '框选区域'
                                  : '暂存并框选'}
                            </button>
                            {item.crop && (
                              <button
                                type="button"
                                aria-label={'清除 ' + item.file.name + ' 的选区'}
                                data-tip={
                                  item.selectionOnly ? '请先取消「仅分享选区」' : '清除选区并取消勾选'
                                }
                                disabled={busy || pending || item.selectionOnly}
                                onClick={() => changePage()}
                              >
                                清除
                              </button>
                            )}
                          </span>
                        )}
                      </>
                    ) : (
                      <small>仅供查看</small>
                    ))}
                  <button
                    className="icon"
                    aria-label={'移除 ' + item.file.name}
                    type="button"
                    disabled={busy || pending}
                    onClick={() => remove(item)}
                  >
                    <X />
                  </button>
                  {item.crop && (
                    <div className="df-share">
                      <label>
                        <input
                          type="checkbox"
                          checked={!!item.selectionOnly}
                          disabled={!editable}
                          onChange={(e) => {
                            item.selectionOnly = e.target.checked
                            redraw()
                          }}
                        />
                        仅分享选区
                      </label>
                      <small>
                        {item.selectionOnly
                          ? '消息只附裁剪图，隐藏原件和原文件名。'
                          : '消息读者可查看原件。'}
                        {selected && '勾选的 Agent 只收到选区。'}
                      </small>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {checked && items.some((i) => i.consent === selected && !i.crop) && (
          <small className="df-hint">
            仅勾选的 Agent 会收到对应材料。
            {checked &&
              items.some(
                (i) =>
                  i.consent === selected && mode(i.file.name) === '提取文字' && i.page === undefined,
              ) &&
              '提取文字不含图片。'}
          </small>
        )}
        {refs.tray(busy || pending, () => {
          if (error.key === key && error.large) warn({ key, text: '' })
        })}
        {error.key === key && error.text && (
          <div className="df-warning" role="alert">
            {error.text}
            {error.large && (
              <button
                type="button"
                disabled={!editable || count + used >= 8}
                onClick={() => refs.open(error.large)}
              >
                从授权目录引用
              </button>
            )}
            <button type="button" onClick={() => warn({ key, text: '' })}>
              知道了
            </button>
          </div>
        )}
        {opened && items.includes(opened) && (
          <LocalAttachmentReader
            key={opened.key}
            file={opened.file}
            team={team}
            close={() => open(undefined)}
          />
        )}
        {active && editor && (
          <FullReader
            key={active.key}
            team={team}
            name={active.file.name}
            expectedDigest={active.digest}
            initialPage={
              active.page && active.page <= 500 && active.page > 0 && Number.isInteger(active.page)
                ? active.page
                : 1
            }
            initialAnchor={cropAnchor(active)}
            initialDrawing
            load={(page, signal) =>
              loadPreview(team.path + '/attachment-uploads/' + active.upload + '/preview', signal, {
                page,
              })
            }
            close={() => edit(undefined)}
            onCrop={(crop, page) => {
              active.crop = crop
              active.page = page
              active.state = '已暂存'
              const supported = editor.receivers.filter((id) => !blocked([id], true))
              if (supported.length) {
                active.receivers = supported
                active.consent = selected
              } else uncheck(active)
            }}
          />
        )}
      </>
    )
  }
  return {
    button,
    tray,
    drop,
    payload,
    clear,
    has: count > 0,
    count,
    reference: refs.open,
    invalid: pending || !!(error.key === key && error.text),
  }
}

export function readingAttachment() {
  return !!document.querySelector('dialog.full-reader[open]')
}

export function readableNow(node: Element) {
  return (
    node.isConnected &&
    !document.hidden &&
    document.hasFocus() &&
    !document.body.hidden &&
    !document.documentElement.hasAttribute('data-session-locked') &&
    !node.closest('[inert]') &&
    !document.querySelector('dialog[open]')
  )
}

// Fetch authorized metadata in batches, never bytes for unopened cards.
export function useFileCards(
  team: Team,
  kind: 'chat' | 'comment' | 'event',
  ids: string[],
  revision: unknown,
) {
  const [result, set] = useState<{ scope: string; items: Stored[]; references?: ReferenceCard[]; error?: boolean }>()
  const [version, refresh] = useState(0)
  const available = !!team.project.controls.attachments
  // A new message changes the batch, not the identity of an open reader.
  const scope = [team.me.id, team.project.id, team.project.membership_id, kind].join('/')
  const batch = ids.join(',')
  const [open, show] = useState<string>()
  const [confirm, choose] = useState<string>()
  const [error, warn] = useState('')
  useEffect(() => {
    if (!available || !ids.length) {
      set(undefined)
      show(undefined)
      return
    }
    let current = true
    const load = async () => {
      const items: Stored[] = []
      const references: ReferenceCard[] = []
      for (let i = 0; i < ids.length; i += 100) {
        const next = await request<{ items: Stored[]; references?: ReferenceCard[] }>(
          team.path + '/attachments?parent_type=' + kind + '&ids=' + ids.slice(i, i + 100).join(','),
        )
        if (!current) return
        items.push(...next.items)
        references.push(...(next.references ?? []))
      }
      if (current) {
        set({ scope, items, references })
        show((id) => (items.some((item) => item.id === id) ? id : undefined))
      }
    }
    load().catch(() => {
      if (current) {
        set({ scope, items: [], error: true })
        show(undefined)
      }
    })
    return () => {
      current = false
    }
  }, [team.path, scope, batch, revision, version, available])
  const visible = new Set(ids)
  const files =
    available && result?.scope === scope ? result.items.filter((f) => visible.has(f.parent_id)) : []
  const prefix = team.path + '/attachments/'
  async function withdraw(f: Stored) {
    try {
      await request(prefix + f.id, 'DELETE')
      set({ scope, references: result?.references, items: files.filter((other) => other.id !== f.id) })
      choose(undefined)
      refresh((n) => n + 1)
      team.refresh()
    } catch (e) {
      warn(e instanceof Error ? e.message : '撤回失败')
    }
  }
  return (parent: string) => {
    if (result?.scope === scope && result.error && parent === ids[0])
      return (
        <button className="df-warning" type="button" onClick={() => refresh((v) => v + 1)}>
          <RotateCcw />
          附件加载失败，重试
        </button>
      )
    const list = files.filter((f) => f.parent_id === parent)
    const refs = available && result?.scope === scope && visible.has(parent)
      ? result.references?.filter((r) => r.parent_id === parent) ?? [] : []
    if (!list.length && !refs.length) return null
    return (
      <div className="df-cards">
        {refs.map(r => <OpenReference key={r.id} team={team} number={refs.length > 1 ? r.ordinal + 1 : undefined}
          path={'/attachments/references/' + kind + '/' + parent + '/' + r.id} />)}
        {list.map((f) => {
          const url = prefix + f.id
          const download = f.allow_download ? api + url + '/download' : undefined
          const selection = f.inputs?.find((input) => input.crop)
          return (
            <div key={f.id} className="df-card">
              <button type="button" className="df-primary" data-tip={f.name} onClick={() => show(f.id)}>
                <FileText />
                <span>
                  <b>{f.name}</b>
                  <small>
                    {f.selection_only && '仅选区 · '}
                    {size(f.size)}
                  </small>
                </span>
              </button>
              {download && (
                <a className="icon" aria-label={'下载 ' + f.name} href={download} download={f.name}>
                  <Download />
                </a>
              )}
              {f.removable && !team.offline && !team.project.controls.recovery && (
                <button
                  type="button"
                  className="icon"
                  aria-label={'撤回 ' + f.name}
                  onClick={() => {
                    choose(f.id)
                    warn('')
                  }}
                >
                  <X />
                </button>
              )}
              {f.inputs?.length ? (
                <small className="df-scope">
                  授权给{' '}
                  {f.inputs
                    .map(
                      (i) =>
                        i.label +
                        '（' +
                        (f.selection_only
                          ? '仅选区'
                          : i.crop
                            ? cropLabel(i.page)
                            : i.page
                              ? '第 ' + i.page + ' 页图'
                              : i.kind === 'text'
                                ? '文字'
                                : '原图') +
                        '）',
                    )
                    .join('、')}
                </small>
              ) : null}
              {confirm === f.id && (
                <div className="df-warning">
                  撤回此附件？
                  <button type="button" onClick={() => choose(undefined)}>
                    取消
                  </button>
                  <button type="button" onClick={() => void withdraw(f)}>
                    确认撤回
                  </button>
                  {error}
                </div>
              )}
              {open === f.id && (
                <FullReader
                  key={f.id}
                  team={team}
                  name={f.name}
                  close={() => show(undefined)}
                  expectedDigest={f.content_sha256}
                  initialPage={selection?.page ?? undefined}
                  initialAnchor={selection && cropAnchor(selection)}
                  download={download}
                  load={(page, signal) => loadPreview(url + '/preview?page=' + page, signal)}
                />
              )}
            </div>
          )
        })}
      </div>
    )
  }
}
