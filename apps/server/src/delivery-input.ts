import { z } from 'zod'
import {
  deliveryInput,
  deviceDelivery,
  fileInput,
  fileRef,
  fingerprint,
  generatedFile,
  id,
} from '@linker/contracts'
import { safePath, validOriginalName, validTextOriginal, windowsSegment } from '@linker/contracts/disk'
import { renderOutputs } from './answer-outputs.ts'
import { attachmentPolicy } from './attachment-policy.ts'
import { check, currentMember, type Actor, type Db } from './db.ts'

const reference = fileRef
  .extend({
    message_id: id.toLowerCase(),
    file_id: id.toLowerCase().optional(),
    size: z.int().nonnegative().optional(),
    source_type: z.literal('space'),
    source_ref: id.toLowerCase(),
    binding_id: id.toLowerCase(),
    content_sha256: fingerprint,
  })
  .omit({ commit_sha: true })
  .strict()
export const manualDelivery = deliveryInput.extend({
  files: z.array(fileInput).max(8).default([]),
  attachments: z.array(reference).max(8).default([]),
  external_dependencies: z.array(z.string().trim().min(1).max(1000)).max(16).default([]),
})
type Origin = { ordinal: number; message: string; file: string; uploader: string; submitter: string }

export async function resolveEvidence(
  db: Db,
  actor: Actor,
  p: string,
  delivery: z.infer<typeof manualDelivery> | z.infer<typeof deviceDelivery>,
) {
  const files: z.infer<typeof deviceDelivery>['files'] = delivery.files
  const refs = 'attachments' in delivery ? delivery.attachments : []
  const origins: Origin[] = []
  check(files.length + refs.length > 0, 'missing_evidence')
  check(files.length + refs.length <= 8)
  if (refs.length) {
    check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
    const m = await currentMember(db, actor, p)
    // Same project audience and download policy. Only the immutable server copy is made.
    for (const { message_id, ...ref } of refs) {
      check(ref.binding_id === ref.source_ref && safePath(ref.file_path), 'forbidden')
      const {
        rows: [row],
      } = await db.query(
        `SELECT f.id,f.created_by,f.bytes
           FROM chat_messages msg
           JOIN project_rooms r ON r.project_id=msg.project_id AND r.id=msg.room_id
           JOIN member_workspaces w ON w.project_id=r.project_id AND w.membership_id=$2
           JOIN project_spaces s ON s.project_id=msg.project_id AND s.id=$4 AND s.scope IN ('project','member')
           JOIN space_files f ON f.project_id=s.project_id AND f.space_id=s.id
           WHERE msg.project_id=$1 AND msg.seq>w.room_start AND msg.id=$3 AND msg.deleted_at IS NULL
             AND f.withdrawn_at IS NULL AND f.file_path=$5 AND f.content_sha256=$6
             AND EXISTS (SELECT FROM jsonb_array_elements(msg.attachments) a
               WHERE a->>'source_type'='space' AND lower(a->>'source_ref')=f.space_id::text
                 AND lower(a->>'binding_id')=f.space_id::text AND a->>'file_path'=f.file_path
                 AND a->>'content_sha256'=f.content_sha256
                 AND (a->>'file_id' IS NULL OR lower(a->>'file_id')=f.id::text))
           FOR SHARE OF msg,f`,
        [
          p,
          m.membership_id,
          message_id,
          ref.source_ref,
          ref.file_path,
          ref.content_sha256,
        ],
      )
      check(
        row &&
          (!ref.file_id || ref.file_id === row.id) &&
          (ref.size === undefined || ref.size === row.bytes.length),
        'not_found',
      )
      const name = ref.file_path.split('/').at(-1)!
      files.push(fileInput.parse({ name, content_base64: row.bytes.toString('base64') }))
      origins.push({
        ordinal: files.length,
        message: message_id,
        file: row.id,
        uploader: row.created_by,
        submitter: m.membership_id,
      })
    }
  }
  const names = new Set<string>()
  let total = 0
  const documents = files.filter(
    (file): file is z.infer<typeof generatedFile> => !('content_base64' in file),
  )
  if (documents.length) check(actor.device && attachmentPolicy(p).outputs, 'forbidden')
  for (const file of files) {
    check(safePath(file.name) && windowsSegment(file.name), 'forbidden')
    if (actor.device) {
      const key = file.name.normalize('NFKC').toLowerCase()
      check(!names.has(key) && validOriginalName(file.name))
      names.add(key)
    }
    if (!('content_base64' in file)) continue
    const bytes = Buffer.from(file.content_base64, 'base64')
    total += bytes.length
    check(bytes.length <= 4 * 1024 * 1024 && total <= 5 * 1024 * 1024, 'too_large')
    check(bytes.toString('base64') === file.content_base64, 'missing_evidence')
    if (actor.device) check(validTextOriginal(file.name, bytes))
  }
  // Only server-rendered bytes can bypass the device text check. Validate the
  // complete output size before snapshot() publishes even the first original.
  const rendered = await renderOutputs(documents)
  if (documents.length) check(attachmentPolicy(p).outputs, 'forbidden')
  const originals = files.map((file) => {
    if ('content_base64' in file) return file
    const output = rendered.shift()
    check(output?.name === file.name, 'unavailable')
    total += output.bytes.length
    check(output.bytes.length <= 4 * 1024 * 1024 && total <= 5 * 1024 * 1024, 'too_large')
    return { name: file.name, content_base64: output.bytes.toString('base64') }
  })
  return { origins, originals }
}
export async function saveOrigins(db: Db, p: string, task: string, round: number, origins: Origin[]) {
  for (const o of origins)
    await db.query(
      `INSERT INTO delivery_origins(project_id,task_id,round,ordinal,source_message_id,source_file_id,uploaded_by,submitted_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [p, task, round, o.ordinal, o.message, o.file, o.uploader, o.submitter],
    )
}
