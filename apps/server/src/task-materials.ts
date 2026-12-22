import { z } from 'zod'
import {
  anchor,
  answerMaterial,
  fileRef,
  mediaLimit,
  taskMaterialConsent,
  type AnswerMaterial,
  type Capabilities,
  type FileRef,
  type Task,
  type TaskMaterialChoice,
  type TaskMaterialConsent,
  type TaskMaterialOrigin,
} from '@linker/contracts'
import {
  asError,
  check,
  hash,
  canonical,
  currentMember,
  type Actor,
  type Db,
  type Context,
} from './db.ts'
import { attachmentPolicy } from './attachment-policy.ts'
import { attachment, requireVerifiableSource } from './attachments.ts'
import { authorized, sources, type Files } from './sources.ts'
import { readBoundUpload } from './discussion-files.ts'
import { extractUpload, format } from './preview.ts'
import { prepareSelection } from './selection-material.ts'
import { selectionImage } from './selection-image.ts'

type Query = Db | Context['pool']
export const consentField = { task_materials: taskMaterialConsent.optional() }
type Origin = TaskMaterialOrigin
type Choice = TaskMaterialChoice & { ref?: FileRef; upload?: string; restricted?: boolean }
type Pin = { key: string; sha256: string; image: boolean; digest: string; mode: string }
const digest = (x: unknown) => hash(canonical(x))
const browser = (actor: Actor) => check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')

// Rebuild the choices from the parent. Never accept a path, file ID, anchor,
// extracted value or earlier answer recipient from the converting client.
async function choices(
  c: Context,
  db: Query,
  p: string,
  actor: Actor,
  origin: Origin,
  message: string,
  lock = false,
  recipient?: string,
) {
  browser(actor)
  const { membership_id: issuer } = await currentMember(db, actor, p)
  const {
    rows: [parent],
  } = await db.query(
    origin === 'chat'
      ? `SELECT m.version,m.seq::float8 seq,m.attachments,m.linked_task_id
     FROM chat_messages m JOIN project_rooms r ON r.project_id=m.project_id AND r.id=m.room_id
     JOIN member_workspaces w ON w.project_id=m.project_id AND w.membership_id=$3
     WHERE m.project_id=$1 AND m.id=$2 AND m.seq>w.room_start AND m.deleted_at IS NULL`
      : `SELECT m.version,m.source_type,m.source_ref,m.binding_id,m.file_path,m.content_sha256,m.commit_sha,m.linked_task_id,
       CASE WHEN root.deleted_at IS NULL AND root.binding_id=m.binding_id AND root.file_path=m.file_path
         AND root.source_type=m.source_type AND root.source_ref=m.source_ref
         AND root.commit_sha IS NOT DISTINCT FROM m.commit_sha AND root.content_sha256=m.content_sha256
         THEN root.anchor_json END selection
     FROM file_comments m JOIN file_comments root ON root.id=coalesce(m.root_comment_id,m.id) AND root.project_id=m.project_id
     WHERE m.project_id=$1 AND m.id=$2 AND m.deleted_at IS NULL AND m.binding_id IS NOT NULL
       AND m.content_sha256 IS NOT NULL AND (m.task_source_sha256 IS NULL OR m.task_source_sha256=m.content_sha256)`,
    origin === 'chat' ? [p, message, issuer] : [p, message],
  )
  check(parent, 'not_found')
  const {
    rows: [project],
  } = await db.query('SELECT allow_file_download FROM projects WHERE id=$1 AND archived_at IS NULL', [p])
  check(project, 'not_found')
  const items: Choice[] = []
  const index =
    origin === 'comment' || parent.attachments?.length
      ? (await sources(c, db, p, actor)).index
      : undefined
  let parentRef: FileRef | undefined
  let canDownload = project.allow_file_download
  function add(
    name: string,
    sha256: string,
    download: boolean,
    options: Pick<Choice, 'ref' | 'upload' | 'selection' | 'detached' | 'restricted'>,
  ) {
    const { ref, upload, selection, detached = false, restricted = false } = options
    const kind = format(name)[0]
    const image = selection ? !['xlsx', 'text'].includes(selection.type) : kind === 'image'
    const source = digest([p, issuer, origin, message, ref, upload, sha256, name])
    const key = digest([source, selection])
    if (items.some((i) => i.key === key)) return
    const disabled = restricted
      ? '仅原上传者可授权'
      : !attachmentPolicy(p).inputs
        ? '项目已暂停模型材料'
        : !selection && image && !download
          ? '未开放原图下载'
          : !selection && ['binary', 'audio', 'video'].includes(kind)
            ? '暂不支持这种格式'
            : undefined
    items.push({
      source,
      key,
      name,
      sha256,
      selection,
      image,
      disabled,
      ref,
      upload,
      detached,
      restricted,
    })
  }
  async function readable(ref: FileRef, fileId?: string) {
    const live = authorized(index!, ref)
    check(live.online && live.scope !== 'private' && ref.binding_id && ref.content_sha256, 'forbidden')
    if (ref.source_type === 'space')
      check(
        (
          await db.query(
            `SELECT FROM space_files f JOIN project_spaces s ON s.id=f.space_id AND s.project_id=f.project_id
       WHERE f.project_id=$1 AND f.space_id=$2 AND f.file_path=$3 AND f.content_sha256=$4
       AND ($5::uuid IS NULL OR f.id=$5) AND f.withdrawn_at IS NULL AND s.scope IN ('project','member')`,
            [p, ref.binding_id, ref.file_path, ref.content_sha256, fileId],
          )
        ).rowCount,
        'file_changed',
      )
    return live.allow_download
  }
  if (origin === 'comment') {
    parentRef = fileRef.parse(parent)
    canDownload = await readable(parentRef)
    if (parent.selection)
      add(parent.file_path, parent.content_sha256, canDownload, {
        ref: parentRef,
        selection: anchor.parse(parent.selection),
      })
    add(parent.file_path, parent.content_sha256, canDownload, { ref: parentRef })
    const { rows: directories } = await db.query(
      'SELECT source_type,source_ref,binding_id,file_path,content_sha256 FROM directory_references WHERE project_id=$1 AND comment_id=$2 ORDER BY ordinal',
      [p, message],
    )
    for (const entry of directories) {
      try {
        const ref = fileRef.parse(entry)
        add(entry.file_path, entry.content_sha256, await readable(ref), { ref })
      } catch (e) {
        if (!asError(e)) throw e
      }
    }
  } else {
    for (const raw of parent.attachments) {
      try {
        const f = attachment.parse(raw)
        await requireVerifiableSource(db, p, f)
        add(f.file_path, f.content_sha256, await readable(f, f.file_id), { ref: f })
      } catch (e) {
        if (!asError(e)) throw e
      }
    }
  }
  // Only the uploader may re-authorize a discussion upload. Finished answers
  // keep the exact crop/page metadata even after their byte cache is purged.
  const { rows: uploads } = await db.query(
    `SELECT f.id,f.name,f.content_sha256,f.selection_only,f.created_by=$3 AND f.answer_run_id IS NULL AS mine,i.crop,i.page
     FROM discussion_files f LEFT JOIN LATERAL (
       SELECT crop,page FROM discussion_file_runs x WHERE x.file_id=f.id AND x.project_id=f.project_id
       AND (x.page IS NOT NULL OR x.crop IS NOT NULL) ORDER BY x.run_id LIMIT 1) i ON true
     WHERE f.project_id=$1 AND f.${origin}_id=$2
       AND f.withdrawn_at IS NULL AND f.bytes IS NOT NULL
       AND ($4::uuid IS NULL OR (f.source_binding_id=$4 AND f.source_sha256=$5)) ORDER BY f.ordinal`,
    [p, message, issuer, parentRef?.binding_id, parentRef?.content_sha256],
  )
  for (const f of uploads) {
    if (f.mine && (f.crop || f.page)) {
      const selection = anchor.parse(
        f.page
          ? { type: format(f.name)[0], page: f.page, ...(f.crop && { rect: f.crop }) }
          : { type: 'image', rect: f.crop },
      )
      add(f.name, f.content_sha256, canDownload, { upload: f.id, selection })
    }
    add(f.name, f.content_sha256, canDownload || f.selection_only, {
      upload: f.id,
      detached: f.selection_only,
      restricted: !f.mine,
    })
  }
  // Group history must also be readable by the receiving device and every
  // current reader of a resulting project delivery.
  const { rows: agents } = await db.query(
    `SELECT a.id agent_id,a.owner_id,a.device_id,g.auth_version,m.membership_id,
       CASE WHEN $2::bigint IS NOT NULL THEN rg.revision END revision,a.capabilities_json caps
     FROM project_agents g JOIN agents a ON a.id=g.agent_id
     JOIN project_members m ON m.project_id=g.project_id AND m.user_id=a.owner_id
     LEFT JOIN room_agents rg ON rg.project_id=g.project_id AND rg.agent_id=a.id
       AND rg.membership_id=m.membership_id AND rg.device_id=a.device_id AND rg.auth_version=g.auth_version
     WHERE g.project_id=$1 AND ($3::uuid IS NULL OR a.id=$3) AND g.enabled AND a.deleted_at IS NULL AND a.device_id IS NOT NULL AND a.mode='connector'
       AND ($2::bigint IS NULL OR (rg.joined_after IS NOT NULL AND $2>greatest(rg.joined_after,rg.granted_after)
         AND $2>(SELECT max(w.room_start) FROM member_workspaces w JOIN project_members pm USING(project_id,membership_id)
                 WHERE w.project_id=$1)))
     ORDER BY a.id ${lock ? 'FOR UPDATE OF a' : ''}`,
    [p, parent.seq, recipient],
  )
  const recipients = agents.map(({ caps, ...a }) => ({
    ...a,
    capable: !!(caps?.task_materials && caps.reliable_receipts),
    images: !!caps?.discussion_images,
    recipient_binding: digest([p, issuer, origin, message, a]),
  }))
  return {
    items,
    issuer,
    parentRef,
    version: parent.version as number,
    linked: parent.linked_task_id as string | null,
    recipients,
  }
}

export async function taskChoices(c: Context, p: string, actor: Actor, origin: Origin, id: string) {
  const list = await choices(c, c.pool, p, actor, origin, id)
  check((await currentMember(c.pool, actor, p)).membership_id === list.issuer, 'forbidden')
  return {
    version: list.version,
    items: list.items.map(({ ref, upload, restricted, ...item }) => item),
    recipients: list.recipients
      .filter((a) => a.capable)
      .map(({ agent_id, recipient_binding, images }) => ({ agent_id, recipient_binding, images })),
  }
}

async function authorize(
  c: Context,
  db: Query,
  p: string,
  actor: Actor,
  origin: Origin,
  message: string,
  b: TaskMaterialConsent,
  lock = false,
) {
  check(attachmentPolicy(p).inputs, 'unavailable')
  const list = await choices(c, db, p, actor, origin, message, lock, b.agent_id)
  const receiver = list.recipients.find((a) => a.agent_id === b.agent_id)
  check(receiver && receiver.recipient_binding === b.recipient_binding, 'forbidden')
  check(receiver.capable, 'material_unsupported')
  const selected = b.keys.map((key) => {
    const item = list.items.find((o) => o.key === key)
    check(item, 'file_changed')
    check(!item.disabled, item.restricted ? 'forbidden' : 'material_download')
    check(!item.image || receiver.images, 'material_unsupported')
    return item
  })
  check(new Set(selected.map((i) => i.source)).size === selected.length)
  const refs = new Map<string, FileRef>()
  for (const ref of [list.parentRef, ...selected.map((i) => i.ref)]) if (ref) refs.set(digest(ref), ref)
  if (refs.size) {
    const { index } = await sources(c, db, p, { user: receiver.owner_id, agent: receiver.agent_id })
    for (const ref of refs.values()) {
      const target = authorized(index, ref)
      check(target.online && target.scope !== 'private', 'forbidden')
    }
  }
  return { ...list, receiver, selected, refs }
}

async function render(item: Choice, bytes: Buffer, p: string, agent: string, ordinal: number) {
  check(bytes.length <= mediaLimit, 'too_large')
  check(hash(bytes) === item.sha256, 'file_changed')
  const a = item.selection
  if (a) {
    if (a.type === 'text')
      return answerMaterial.parse({ kind: 'text', name: 'selection.txt', text: a.quote })
    const ref = item.ref ?? {
      source_type: 'space',
      source_ref: 'discussion',
      file_path: item.name,
      content_sha256: item.sha256,
    }
    const selection = await prepareSelection(
      { share_selection: { anchor: a, recipients: [agent] } },
      p,
      ref,
      bytes,
      false,
    )
    check(selection, 'file_changed')
    if (selection.kind === 'text')
      return answerMaterial.parse({
        kind: 'text',
        name: 'cell.json',
        text: selection.payload.toString(),
      })
    return answerMaterial.parse({
      kind: 'png',
      name:
        (a.type === 'image' || (a.type === 'pdf' && a.rect) ? 'selection-' : 'page-') + ordinal + '.png',
      page: 'page' in a ? a.page : undefined,
      base64: selection.payload.toString('base64'),
      sha256: hash(selection.payload),
    })
  }
  const name = item.name.split('/').at(-1)!
  if (!item.image)
    return answerMaterial.parse({ name, kind: 'text', text: await extractUpload(name, bytes) })
  const png = await selectionImage(name, bytes)
  return answerMaterial.parse({
    kind: 'png',
    name: 'image-' + ordinal + '.png',
    base64: png.toString('base64'),
    sha256: hash(png),
  })
}

// Resolve and render outside the project lock. The locked path compares the
// exact source identities again. This never creates a second persistent copy.
async function prepare(
  files: Files,
  p: string,
  actor: Actor,
  origin: Origin,
  message: string,
  b: TaskMaterialConsent,
  list: Awaited<ReturnType<typeof authorize>>,
  renderBytes = true,
) {
  const c = files.c
  const loaded = new Map<string, Buffer | undefined>()
  for (const [key, ref] of list.refs) {
    if (!renderBytes && ref.source_type === 'space') continue
    const { result } = await files.load(p, actor, ref)
    loaded.set(key, result.bytes)
  }
  const payload: AnswerMaterial[] = []
  const items: Pin[] = []
  let chars = 0,
    images = 0
  if (renderBytes)
    for (const item of list.selected) {
      const bytes = item.upload
        ? (await readBoundUpload(c.pool, p, actor, origin, message, item.upload)).bytes
        : loaded.get(digest(item.ref))
      check(bytes, 'too_large')
      const data = await render(item, bytes, p, b.agent_id, payload.length + 1)
      if (data.kind === 'text') chars += data.text.length
      else images += Buffer.byteLength(data.base64, 'base64')
      check(chars <= 32000 && images <= mediaLimit, 'too_large')
      const mode = item.selection?.type ?? (item.detached ? 'detached' : item.image ? 'image' : 'text')
      items.push({
        key: item.key,
        sha256: item.sha256,
        image: item.image,
        mode,
        digest: data.kind === 'text' ? hash(data.text) : data.sha256,
      })
      payload.push(data)
    }
  return { items, payload }
}
export async function prepareTransfer(
  files: Files,
  p: string,
  actor: Actor,
  origin: Origin,
  message: string,
  input: unknown,
) {
  const { task_materials: b, assignee_agent_id } = z
    .object({ ...consentField, assignee_agent_id: z.uuid().optional() })
    .parse(input)
  if (!b) return
  check(b.agent_id === assignee_agent_id, 'forbidden')
  const list = await authorize(files.c, files.c.pool, p, actor, origin, message, b)
  const { items } = await prepare(files, p, actor, origin, message, b, list)
  return { origin, message, b, items }
}
export async function saveTransfer(
  c: Context,
  db: Db,
  actor: Actor,
  t: Task,
  grant: Awaited<ReturnType<typeof prepareTransfer>>,
  converted = true,
) {
  if (!grant) return
  const { origin, message, b, items } = grant
  const p = t.project_id
  check(t.owner_id === actor.user && t.assignee_agent_id === b.agent_id, 'forbidden')
  const { issuer, receiver, version, linked } = await authorize(
    c,
    db,
    p,
    actor,
    origin,
    message,
    b,
    true,
  )
  check(
    linked === t.id && version === b.version + Number(converted && origin === 'comment'),
    'file_changed',
  )
  const {
    rows: [saved],
  } = await db.query(
    `INSERT INTO task_material_grants(project_id,task_id,generation,issuer,agent_id,device_id,auth_version,
      recipient_binding,origin,message_id,message_version,items,attempt_id)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,x.id FROM tasks t LEFT JOIN attempts x
       ON x.task_id=t.id AND x.generation=t.generation AND x.status='queued' AND x.agent_id=$5 AND x.device_id=$6 AND x.auth_version=$7
     WHERE t.project_id=$1 AND t.id=$2 AND t.generation=$3 AND NOT t.requires_gpu AND NOT t.requires_code_write
       AND (t.stage IN ('todo','waiting_answer','in_review') OR (t.stage='queued' AND x.id IS NOT NULL))
     RETURNING id`,
    [
      p,
      t.id,
      t.generation,
      issuer,
      b.agent_id,
      receiver.device_id,
      receiver.auth_version,
      b.recipient_binding,
      origin,
      message,
      version,
      JSON.stringify(items),
    ],
  )
  check(saved, 'conflict')
}

export async function pendingTaskMaterials(db: Db, t: Task, actor: Actor) {
  const {
    rows: [g],
  } = await db.query(
    `SELECT * FROM task_material_grants WHERE task_id=$1 AND attempt_id IS NULL AND revoked_at IS NULL`,
    [t.id],
  )
  if (!g) return
  browser(actor)
  check(
    t.owner_id === actor.user &&
      (await currentMember(db, actor, t.project_id)).membership_id === g.issuer,
    'forbidden',
  )
  return async (attempt: string) => {
    const result = await db.query(
      `UPDATE task_material_grants g SET attempt_id=x.id FROM attempts x
    WHERE g.id=$1 AND x.id=$2 AND g.generation=x.generation AND g.agent_id=x.agent_id
      AND g.auth_version=x.auth_version AND g.device_id=x.device_id AND x.resume_from IS NULL`,
      [g.id, attempt],
    )
    check(result.rowCount, 'material_retry')
  }
}

async function scope(c: Context, db: Query, attempt: string, caps?: Capabilities) {
  const {
    rows: [g],
  } = await db.query(
    `SELECT g.*,m.user_id,t.owner_id,t.generation AS current_generation,t.assignee_agent_id,
       x.agent_id= g.agent_id AND x.device_id=g.device_id AND x.generation=g.generation
       AND x.auth_version=g.auth_version AND x.resume_from IS NULL AND x.status IN ('queued','running') AND x.collaboration IS NULL AS bound
     FROM task_material_grants g JOIN tasks t ON t.id=g.task_id JOIN attempts x ON x.id=g.attempt_id
     LEFT JOIN project_members m ON m.project_id=g.project_id AND m.membership_id=g.issuer
     WHERE g.attempt_id=$1`,
    [attempt],
  )
  if (!g) return
  check(
    !g.revoked_at &&
      g.bound &&
      g.owner_id === g.user_id &&
      g.current_generation === g.generation &&
      g.assignee_agent_id === g.agent_id,
    'forbidden',
  )
  const items: Pin[] = g.items
  if (caps)
    check(
      caps.task_materials &&
        caps.reliable_receipts &&
        (caps.discussion_images || !items.some((i) => i.image)),
      'material_unsupported',
    )
  const actor = { user: g.user_id }
  const b = taskMaterialConsent.parse({
    agent_id: g.agent_id,
    recipient_binding: g.recipient_binding,
    version: g.message_version,
    keys: items.map((i) => i.key),
  })
  const result = await authorize(c, db, g.project_id, actor, g.origin, g.message_id, b)
  check(result.version === b.version && result.linked === g.task_id, 'file_changed')
  return { g, b, actor, items, list: result }
}
export async function validTaskMaterials(c: Context, db: Query, attempt: string, caps?: Capabilities) {
  try {
    const found = await scope(c, db, attempt, caps)
    return found ? 'bound' : 'none'
  } catch (e) {
    if (!asError(e)) throw e
    return 'invalid'
  }
}

export async function loadTaskMaterials(
  files: Files,
  attempt: string,
  caps?: Capabilities,
  renderBytes = true,
) {
  try {
    const c = files.c
    const grant = await scope(c, c.pool, attempt, caps)
    if (!grant) return []
    const { g, actor, b, items } = grant
    const result = await prepare(
      files,
      g.project_id,
      actor,
      g.origin,
      g.message_id,
      b,
      grant.list,
      renderBytes,
    )
    if (renderBytes) check(canonical(items) === canonical(result.items), 'file_changed')
    return result.payload
  } catch (e) {
    if (!asError(e)) throw e
    return null
  }
}
