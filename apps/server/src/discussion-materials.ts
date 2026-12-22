import { directoryRefs } from './directory-references.ts'
import { attachmentPolicy } from './attachment-policy.ts'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import {
  id,
  rect,
  positive,
  fingerprint,
  type AnswerMaterial,
  type Capabilities,
} from '@linker/contracts'
import { hash, check, command, currentMember, type Context, type Actor, type Db } from './db.ts'
import { P, params, projectId, requestCommand, pairingFingerprintSQL } from './projects.ts'
import { bindUploads, readBoundUpload, authorizedInputs } from './discussion-files.ts'
import { draftId, pageNumber, publishCrops, uploadList } from './discussion-crops.ts'
import { checkImageDimensions } from './preview-media.ts'
import { extractUpload, extractUploadPage, format, previewUpload } from './preview.ts'
import { selectionImage } from './selection-image.ts'
import { canDeliverSelection, selectionMaterial, checkCacheBudget } from './selection-material.ts'

const list = z.array(id.toLowerCase()).max(8).default([])
export const uploadFields = {
  model_bindings: z
    .array(
      z.strictObject({
        id,
        auth_version: positive,
        pairing_fingerprint: fingerprint,
      }),
    )
    .min(1)
    .max(4)
    .optional(),
  upload_ids: uploadList,
  directory_refs: directoryRefs,
  model_uploads: list,
  model_pages: z.record(id, pageNumber).default({}),
  model_crops: z.record(id, rect).default({}),
  model_recipients: z.record(id, z.array(id.toLowerCase()).min(1).max(4)).default({}),
}
const selection = z.object(uploadFields)
type Parent = 'chat' | 'comment' | 'event'
const origins = { chat: 'chat', comment: 'file', event: 'task' }
export function uploadsOf(input: unknown) {
  const selectionData = selection.parse(input)
  const { upload_ids, model_uploads: selected } = selectionData
  const files = upload_ids.map(draftId)
  check(
    selectionData.directory_refs.length + files.length <= 8 &&
      new Set(files).size === files.length &&
      new Set(selected).size === selected.length &&
      selected.every((x) => files.includes(x)),
  )
  check(Object.keys(selectionData.model_pages).every((x) => selected.includes(x)))
  check(Object.keys(selectionData.model_crops).every((x) => selected.includes(x)))
  check(Object.keys(selectionData.model_recipients).every((x) => selected.includes(x)))
  for (const entry of upload_ids) {
    // A detached PNG is already the entire share. No competing page or
    // rectangle may be specified for its recipients.
    if (typeof entry !== 'string')
      check(!selectionData.model_pages[entry.id] && !selectionData.model_crops[entry.id])
  }
  for (const fid of selected) {
    const recipients = selectionData.model_recipients[fid]
    check(recipients && new Set(recipients).size === recipients.length)
  }
  return selectionData
}
export function fileBody(body: string | undefined, input: unknown) {
  const { upload_ids, model_uploads, directory_refs } = uploadsOf(input)
  if (body?.trim()) return body
  if (!upload_ids.length && directory_refs.length) return '分享了文件版本'
  check(upload_ids.length)
  return model_uploads.length ? '请先查看所附材料，向我确认希望处理的问题。' : '分享了附件'
}
function imageKind(bytes: Buffer, name: string) {
  if (/\.png$/i.test(name) && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png'
  if (/\.jpe?g$/i.test(name) && bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpeg'
  if (
    /\.webp$/i.test(name) &&
    bytes.subarray(0, 4).toString() === 'RIFF' &&
    bytes.subarray(8, 12).toString() === 'WEBP'
  )
    return 'webp'
  return null
}
// The crop editor is available to the current uploader only. It does not
// grant a download link or an address that can be reused after binding.
export function materialRoutes(app: FastifyInstance, c: Context) {
  app.post(P + '/attachment-uploads/:id/preview', async (req, res) => {
    check(!req.actor.device && !req.actor.agent && !req.actor.mcp, 'forbidden')
    const p = projectId(req),
      fid = id.parse(params(req).id)
    const { page } = z.strictObject({ page: pageNumber.default(1) }).parse(req.body ?? {})
    const { membership_id } = await currentMember(c.pool, req.actor, p)
    const read = async () => {
      check(attachmentPolicy(p).uploads, 'unavailable')
      const item = (
        await c.pool.query(
          `SELECT f.name,f.bytes,f.content_sha256 FROM discussion_files f
         JOIN project_members m ON m.project_id=f.project_id AND m.membership_id=f.created_by
         JOIN projects t ON t.id=f.project_id AND t.archived_at IS NULL
         WHERE f.project_id=$1 AND f.id=$2 AND m.membership_id=$3 AND m.user_id=$4
           AND f.ordinal IS NULL AND f.withdrawn_at IS NULL AND f.expires_at>clock_timestamp()`,
          [p, fid, membership_id, req.actor.user],
        )
      ).rows[0]
      check(item?.bytes, 'not_found')
      return item
    }
    const { name, bytes, content_sha256 } = await read()
    const [kind, mime] = format(name)
    check(kind === 'pdf' || (kind === 'image' && page === 1))
    const preview =
      kind === 'pdf'
        ? await previewUpload(name, bytes, content_sha256, page, false, fid)
        : {
            source_type: 'space',
            source_ref: 'discussion',
            file_path: name,
            content_sha256,
            size: bytes.length,
            format: kind,
            mime,
            allow_download: false,
            allow_html_scripts: false,
            too_large: false,
            image: 'data:image/png;base64,' + (await selectionImage(name, bytes)).toString('base64'),
          }
    check((await read()).content_sha256 === content_sha256, 'file_changed')
    res.header('Cache-Control', 'private, no-store')
    return preview
  })
  app.post(P + '/attachment-uploads/:id/prepare', async (req) => {
    check(!req.actor.device && !req.actor.agent && !req.actor.mcp, 'forbidden')
    const p = projectId(req),
      fid = id.parse(params(req).id),
      m = await currentMember(c.pool, req.actor, p)
    const { page, crop } = z
      .strictObject({ page: pageNumber.optional(), crop: rect.optional() })
      .parse(req.body ?? {})
    const flags = attachmentPolicy(p)
    check(flags.inputs || (crop && flags.uploads), 'unavailable')
    const query = `FROM discussion_files f WHERE f.project_id=$1 AND f.id=$2 AND f.created_by=$3 AND f.withdrawn_at IS NULL
       AND f.chat_id IS NULL AND f.event_id IS NULL AND f.comment_id IS NULL AND f.expires_at>clock_timestamp()`
    const args = [p, fid, m.membership_id]
    const item = (await c.pool.query('SELECT f.name,f.bytes,f.content_sha256 ' + query, args)).rows[0]
    check(item?.bytes, 'not_found')
    const rendered = crop
      ? await selectionImage(item.name, item.bytes, page, crop)
      : page
        ? await extractUploadPage(item.name, item.bytes, page)
        : null
    const kind = rendered ? 'png' : (imageKind(item.bytes, item.name) ?? 'text')
    if (kind !== 'text' && !rendered) {
      try {
        checkImageDimensions(item.bytes, 'image/' + kind)
      } catch {
        check(false, 'invalid')
      }
    }
    const extracted = kind === 'text' ? await extractUpload(item.name, item.bytes) : null
    check(
      extracted === null || (extracted.trim() && !extracted.includes('\0') && extracted.length <= 12000),
      'invalid',
    )
    return command(c, requestCommand(req, p), async (db) => {
      const row = (await db.query('SELECT f.content_sha256 ' + query + ' FOR UPDATE', args)).rows[0]
      check(row && row.content_sha256 === item.content_sha256, 'file_changed')
      // The command already holds the project lock. Generated pages have their own
      // ceiling so small inputs cannot reserve unbounded temporary raster data.
      const projected = rendered?.length ?? Buffer.byteLength(extracted ?? '')
      if (projected) await checkCacheBudget(db, p, projected, fid)
      await db.query(
        `INSERT INTO discussion_preparations(file_id,digest,kind,extracted,page,rendered,crop) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(file_id) DO UPDATE SET kind=excluded.kind,extracted=excluded.extracted,digest=excluded.digest,page=excluded.page,rendered=excluded.rendered,crop=excluded.crop`,
        [fid, row.content_sha256, kind, extracted, page ?? null, rendered, crop ?? null],
      )
      return {
        id: fid,
        page,
        crop,
        mode: kind === 'text' ? 'text' : 'image',
        characters: extracted?.length,
      }
    })
  })
}
export async function linkDiscussionFiles(
  db: Db,
  p: string,
  actor: Actor,
  parent: Parent,
  parentId: string,
  input: unknown,
) {
  const { upload_ids, model_uploads, model_pages, model_recipients, model_crops, model_bindings } =
    uploadsOf(input)
  // Match the actual queued runs in the same transaction, including a selection
  // with no uploaded files. The client may have staged materials before a re-pair.
  if (model_bindings) {
    const { rows } = await db.query(
      `SELECT a.agent_id, a.auth_version, ${pairingFingerprintSQL} pairing_fingerprint
       FROM answer_runs a JOIN project_agents pa ON pa.agent_id=a.agent_id AND pa.project_id=a.project_id
       WHERE a.project_id=$1 AND a.origin=$2 AND a.message_id=$3 AND a.turn=1 AND a.status='queued'`,
      [p, origins[parent], parentId],
    )
    check(
      rows.length === model_bindings.length &&
        rows.every((row) =>
          model_bindings.some(
            (binding) =>
              binding.id === row.agent_id &&
              binding.auth_version === row.auth_version &&
              binding.pairing_fingerprint === row.pairing_fingerprint,
          ),
        ),
      'recipient_changed',
    )
  }
  if (!upload_ids.length) return
  const flags = attachmentPolicy(p)
  check(flags.uploads && (!model_uploads.length || flags.inputs), 'unavailable')
  check(!actor.device && !actor.agent && !actor.mcp, 'forbidden')
  const replacements = await publishCrops(db, p, actor, upload_ids)
  const published = (id: string) => replacements.get(id) ?? id
  const files = upload_ids.map((entry) => published(draftId(entry)))
  await bindUploads(db, p, actor, parent, parentId, files)
  await db.query(
    'DELETE FROM discussion_preparations WHERE file_id=ANY($1::uuid[]) AND NOT(file_id=ANY($2::uuid[]))',
    [files, model_uploads.map(published)],
  )
  if (!model_uploads.length) return
  const { rows: runs } = await db.query(
    `SELECT r.id,r.agent_id,a.capabilities_json caps FROM answer_runs r JOIN agents a ON a.id=r.agent_id
    WHERE r.project_id=$1 AND r.origin=$2 AND r.message_id=$3 AND r.turn=1 AND r.status='queued'`,
    [p, origins[parent], parentId],
  )
  check(runs.length > 0, 'invalid')
  const limits = new Map<string, { images: number; chars: number }>()
  for (const [ordinal, draft] of model_uploads.entries()) {
    const fid = published(draft)
    const file = await readBoundUpload(db, p, actor, parent, parentId, fid)
    // The only stored image is now the crop. Bind its digest to every grant
    // without keeping a duplicate rendering or the source coordinates.
    if (file.selection_only)
      await db.query(
        "INSERT INTO discussion_preparations(file_id,digest,kind) VALUES($1,$2,'png')",
        [fid, file.content_sha256],
      )
    const row = (
      await db.query(
        'SELECT kind,page,crop,octet_length(rendered) size,extracted FROM discussion_preparations WHERE file_id=$1 AND digest=$2 AND crop IS NOT DISTINCT FROM $3::jsonb',
        [fid, file.content_sha256, model_crops[draft] ?? null],
      )
    ).rows[0]
    check(row && row.page === (model_pages[draft] ?? null), 'file_changed')
    if (row.kind !== 'text' && !row.page && !row.crop)
      check(file.selection_only || file.allow_download, 'material_download')
    const receivers = model_recipients[draft]
    const selectedRuns = runs.filter((run) => receivers.includes(run.agent_id))
    check(selectedRuns.length === receivers.length, 'forbidden')
    for (const run of selectedRuns) {
      const size = limits.get(run.id) ?? { images: 0, chars: 0 }
      if (row.kind === 'text') size.chars += row.extracted.length
      else size.images += row.size ?? file.bytes.length
      check(size.images <= 4 * 1024 * 1024 && size.chars <= 32000, 'too_large')
      limits.set(run.id, size)
      check(
        run.caps?.discussion_files === true &&
          (row.kind === 'text' || run.caps.discussion_images === true),
        'material_unsupported',
      )
      await db.query(
        'INSERT INTO discussion_file_runs(project_id,run_id,file_id,ordinal,kind,page,crop) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [p, run.id, fid, ordinal, row.kind, row.page, row.crop],
      )
    }
  }
}
export async function canDeliverMaterials(db: Db, id: string, caps: Capabilities) {
  if (!(await canDeliverSelection(db, id, caps))) return false
  const { rows } = await db.query(
    `SELECT i.file_id,i.kind,i.page,i.crop,p.digest,r.project_id,r.requester_membership_id,r.origin,r.message_id
   FROM discussion_file_runs i JOIN answer_runs r ON r.id=i.run_id AND r.project_id=i.project_id
   LEFT JOIN discussion_preparations p ON p.file_id=i.file_id AND p.kind=i.kind AND p.page IS NOT DISTINCT FROM i.page AND p.crop IS NOT DISTINCT FROM i.crop WHERE i.run_id=$1`,
    [id],
  )
  if (!rows.length) return true
  if (
    !attachmentPolicy(rows[0].project_id).inputs ||
    !caps.discussion_files ||
    rows.some((x) => !x.digest || (x.kind !== 'text' && !caps.discussion_images))
  )
    return false
  const r = rows[0]
  return authorizedInputs(
    db,
    r.project_id,
    r.requester_membership_id,
    r.origin === 'chat' ? 'chat' : r.origin === 'task' ? 'event' : 'comment',
    r.message_id,
    rows,
  )
}
// Called inside the confirmed start transaction, after device, grant, generation and parent checks.
export async function answerMaterials(
  db: Db,
  runId: string,
  caps: Capabilities,
): Promise<AnswerMaterial[]> {
  const { rows } = await db.query(
    `SELECT i.file_id,r.project_id,r.message_id,r.origin,m.user_id,p.kind,p.digest,p.extracted,p.page,p.rendered,p.crop
    FROM discussion_file_runs i JOIN answer_runs r ON r.id=i.run_id AND r.project_id=i.project_id
    LEFT JOIN project_members m ON m.project_id=r.project_id AND m.membership_id=r.requester_membership_id
    LEFT JOIN discussion_preparations p ON p.file_id=i.file_id AND p.kind=i.kind AND p.page IS NOT DISTINCT FROM i.page AND p.crop IS NOT DISTINCT FROM i.crop WHERE i.run_id=$1 ORDER BY i.ordinal`,
    [runId],
  )
  const result: AnswerMaterial[] = await selectionMaterial(db, runId)
  for (const item of rows) {
    check(item.user_id && item.kind && caps.discussion_files, 'forbidden')
    const type = item.origin === 'chat' ? 'chat' : item.origin === 'task' ? 'event' : 'comment'
    const f = await readBoundUpload(
      db,
      item.project_id,
      { user: item.user_id },
      type,
      item.message_id,
      item.file_id,
    )
    check(item.digest === f.content_sha256, 'file_changed')
    if (item.kind === 'text') result.push({ name: f.name, kind: 'text', text: item.extracted })
    else if (item.page || item.crop) {
      check(caps.discussion_images && item.rendered && item.kind === 'png', 'forbidden')
      result.push({
        name: item.crop ? 'selection-' + (result.length + 1) + '.png' : f.name,
        kind: 'png',
        ...(item.page && { page: item.page }),
        base64: item.rendered.toString('base64'),
        sha256: hash(item.rendered),
      })
    } else {
      check(
        (f.selection_only || f.allow_download) &&
          caps.discussion_images &&
          imageKind(f.bytes, f.name) === item.kind,
        'forbidden',
      )
      result.push({
        name: f.name,
        kind: item.kind,
        base64: f.bytes.toString('base64'),
        sha256: item.digest,
      })
    }
  }
  return result
}
// The answer history and the retry command must use the same material boundary.
function hasRetryFiles(run: 'x.id' | '$1') {
  return `EXISTS(SELECT FROM discussion_file_runs WHERE run_id=${run}
           UNION ALL SELECT FROM discussion_selections WHERE run_id=${run})`
}
export const retryMaterialField = hasRetryFiles('x.id') + ' AS requires_materials'
export async function checkRetryFiles(db: Db, id: string) {
  check(!(await db.query('SELECT 1 WHERE ' + hasRetryFiles('$1'), [id])).rowCount, 'material_retry')
}
