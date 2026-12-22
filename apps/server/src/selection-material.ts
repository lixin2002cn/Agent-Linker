import { z } from 'zod'
import {
  anchor,
  id,
  mediaLimit,
  type AnswerMaterial,
  type Capabilities,
  type FileRef,
} from '@linker/contracts'
import { check, hash, type Db } from './db.ts'
import { preparationLimit } from './project-storage.ts'
import { attachmentPolicy } from './attachment-policy.ts'
import { selectionImage } from './selection-image.ts'
import { checkOfficeAnchor, extractUploadPage, filePreviewScope } from './preview.ts'

const grant = z.strictObject({ anchor, recipients: z.array(id).min(1).max(4) })
const fields = z.object({ share_selection: grant.optional() })

// Preparation happens before taking a project lock. The anchor is checked
// again against the stored root on commit, including when replying to a note.
export async function prepareSelection(
  input: unknown,
  project: string,
  ref: FileRef,
  bytes: Buffer | undefined,
  root: boolean,
  cellValue?: string,
) {
  const { share_selection: selection } = fields.parse(input)
  if (!selection) return
  check(attachmentPolicy(project).inputs, 'unavailable')
  const { anchor: a, recipients } = selection
  check(new Set(recipients).size === recipients.length && a.type !== 'text')
  check(bytes && bytes.length <= mediaLimit, 'too_large')
  const digest = hash(bytes)
  check(ref.content_sha256 === digest, 'file_changed')
  let payload: Buffer
  if (a.type === 'xlsx') {
    const value = root
      ? cellValue
      : await checkOfficeAnchor(ref.file_path, bytes, a, filePreviewScope(project, ref))
    check(value !== undefined, 'cell_unavailable')
    const text = JSON.stringify({ sheet: a.sheet, cell: a.cell, value })
    check(text.length <= 12000, 'too_large')
    payload = Buffer.from(text)
  } else if (a.type === 'image' || (a.type === 'pdf' && a.rect)) {
    payload = await selectionImage(ref.file_path, bytes, a.type === 'pdf' ? a.page : undefined, a.rect)
  } else {
    check(a.page <= 500)
    payload = await extractUploadPage(ref.file_path, bytes, a.page)
  }
  return { anchor: a, recipients, payload, digest, kind: a.type === 'xlsx' ? 'text' : 'png' }
}
type Prepared = Awaited<ReturnType<typeof prepareSelection>>

// Both paths hold the same project lock. A replacement releases its own
// old reservation; workspace grants count once per receiving run.
export async function checkCacheBudget(db: Db, project: string, extra: number, replace?: string) {
  const {
    rows: [cache],
  } = await db.query(
    `SELECT coalesce((SELECT sum(coalesce(octet_length(t.rendered),octet_length(t.extracted)))
      FROM discussion_preparations t JOIN discussion_files f ON f.id=t.file_id
      WHERE f.project_id=$1 AND f.id IS DISTINCT FROM $2::uuid),0)
      +coalesce((SELECT sum(octet_length(payload)) FROM discussion_selections
      WHERE project_id=$1 AND payload IS NOT NULL),0) AS used`,
    [project, replace],
  )
  check(Number(cache.used) + extra <= preparationLimit, 'too_large')
}

export async function bindSelection(db: Db, project: string, message: string, prepared: Prepared) {
  if (!prepared) return
  check(attachmentPolicy(project).inputs, 'unavailable')
  const { anchor, recipients, payload, kind, digest } = prepared
  const { rows } = await db.query(
    `SELECT r.id,a.capabilities_json caps
     FROM answer_runs r JOIN agents a ON a.id=r.agent_id
     JOIN file_comments root ON root.id=r.room_id AND root.project_id=r.project_id
     WHERE r.project_id=$1 AND r.file_source=$2 AND r.status='queued'
       AND r.agent_id=ANY($3::uuid[]) AND root.deleted_at IS NULL AND root.binding_id=r.access_revision
       AND root.content_sha256=$4 AND root.anchor_json=$5::jsonb`,
    [project, message, recipients, digest, anchor],
  )
  check(rows.length === recipients.length, 'file_changed')
  await checkCacheBudget(db, project, payload.length * rows.length)
  for (const r of rows) {
    check(
      r.caps?.discussion_files && (kind === 'text' || r.caps.discussion_images),
      'material_unsupported',
    )
    const { rows: uploaded } = await db.query(
      `SELECT p.extracted,coalesce(octet_length(p.rendered),f.size) bytes
       FROM discussion_file_runs i JOIN discussion_preparations p USING(file_id)
       JOIN discussion_files f ON f.id=i.file_id WHERE i.run_id=$1`,
      [r.id],
    )
    let chars = kind === 'text' ? payload.toString().length : 0
    let images = kind === 'png' ? payload.length : 0
    for (const item of uploaded) {
      if (item.extracted !== null) chars += item.extracted.length
      else images += Number(item.bytes)
    }
    check(uploaded.length < 8 && chars <= 32000 && images <= mediaLimit, 'too_large')
    await db.query(
      `INSERT INTO discussion_selections(project_id,run_id,anchor,source_sha256,kind,payload,digest)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [project, r.id, anchor, digest, kind, payload, hash(payload)],
    )
  }
}

// Recheck the pinned source, never fetch a replacement with the same name.
// The gateway separately checks the sender, recipient, binding and device.
export async function canDeliverSelection(db: Db, run: string, caps: Capabilities) {
  const {
    rows: [s],
  } = await db.query(
    `SELECT s.project_id,s.kind,s.payload IS NOT NULL AND root.anchor_json=s.anchor
       AND root.content_sha256=s.source_sha256 AND root.deleted_at IS NULL
       AND root.binding_id=r.access_revision AND (root.source_type<>'space' OR EXISTS(
         SELECT FROM space_files f WHERE f.space_id=root.binding_id AND f.project_id=root.project_id
         AND f.file_path=root.file_path AND f.content_sha256=s.source_sha256 AND f.withdrawn_at IS NULL
       )) AS valid
     FROM discussion_selections s JOIN answer_runs r ON r.id=s.run_id
     LEFT JOIN file_comments root ON root.project_id=r.project_id AND r.room_id=root.id
     WHERE s.run_id=$1`,
    [run],
  )
  return (
    !s ||
    !!(
      s.valid &&
      attachmentPolicy(s.project_id).inputs &&
      caps.discussion_files &&
      (s.kind === 'text' || caps.discussion_images)
    )
  )
}

export async function selectionMaterial(db: Db, run: string): Promise<AnswerMaterial[]> {
  const {
    rows: [item],
  } = await db.query('SELECT anchor,kind,payload,digest FROM discussion_selections WHERE run_id=$1', [
    run,
  ])
  if (!item) return []
  check(item.payload && hash(item.payload) === item.digest, 'file_changed')
  if (item.kind === 'text') return [{ kind: 'text', name: 'cell.json', text: item.payload.toString() }]
  return [
    {
      kind: 'png',
      name: item.anchor.rect ? 'selection.png' : 'page.png',
      page: item.anchor.page,
      sha256: item.digest,
      base64: item.payload.toString('base64'),
    },
  ]
}
