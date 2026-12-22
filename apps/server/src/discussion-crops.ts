import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { id, rect } from '@linker/contracts'
import { check, currentMember, type Actor, type Db } from './db.ts'

// Keep the boundary inside the ordered upload list. An older server that
// accepts only UUIDs must reject the send instead of publishing the original.
export const pageNumber = z.int().min(1).max(500)
const cropUpload = z.strictObject({
  id: id.toLowerCase(),
  selection_only: z.literal(true),
  crop: rect,
  page: pageNumber.optional(),
})
export const uploadList = z
  .array(z.union([id.toLowerCase(), cropUpload]))
  .max(8)
  .default([])
type Upload = z.infer<typeof uploadList>[number]
export const draftId = (entry: Upload) => (typeof entry === 'string' ? entry : entry.id)

// Inside the message transaction, consume the exact author-only preparation.
// Withdrawal clears both draft bytes and the preparation. Binding then checks
// the final project quota for the whole batch before moving any private copy.
export async function publishCrops(db: Db, project: string, actor: Actor, uploads: Upload[]) {
  const replacements = new Map<string, string>()
  const crops = uploads.filter((item) => typeof item !== 'string')
  if (!crops.length) return replacements
  const { membership_id } = await currentMember(db, actor, project, true)
  for (const item of crops) {
    const { rows } = await db.query<{ id: string }>(
      `WITH consumed AS (
         UPDATE discussion_files f SET withdrawn_at=clock_timestamp(),withdrawn_by=$2
         FROM discussion_preparations t
         WHERE f.project_id=$1 AND f.created_by=$2 AND f.id=$3 AND f.ordinal IS NULL
           AND f.withdrawn_at IS NULL AND f.expires_at>clock_timestamp() AND f.answer_run_id IS NULL
           AND t.file_id=f.id AND t.digest=f.content_sha256 AND t.kind='png'
           AND t.crop=$4::jsonb AND t.page IS NOT DISTINCT FROM $5::integer
         RETURNING t.rendered AS png
       )
       INSERT INTO discussion_files(project_id,created_by,name,bytes,size,content_sha256,selection_only)
         SELECT $1,$2,$6,png,octet_length(png),encode(sha256(png),'hex'),true FROM consumed
       RETURNING id`,
      [
        project,
        membership_id,
        item.id,
        item.crop,
        item.page,
        'selection-' + randomUUID().slice(0, 8) + '.png',
      ],
    )
    check(rows.length === 1, 'file_changed')
    replacements.set(item.id, rows[0].id)
  }
  return replacements
}
