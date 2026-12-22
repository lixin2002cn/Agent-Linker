import { fingerprint, id, type FileRef } from '@linker/contracts'
import { z } from 'zod'
import { check, currentMember, type Actor, type Db } from './db.ts'
import type { Files } from './sources.ts'

const directory = z.strictObject({
  source_type: z.enum(['server_dir', 'agent_dir']),
  source_ref: z.string().min(1).max(240),
  binding_id: id.toLowerCase(),
  file_path: z.string().min(1).max(2048),
  content_sha256: fingerprint,
})
export const directoryRefs = z
  .array(directory)
  .max(8)
  .default([])
  .refine((refs) => new Set(refs.map((r) => JSON.stringify(r))).size === refs.length)
type Parent = 'chat' | 'comment' | 'event'
export type BindReferences = (db: Db, type: Parent, parent: string, room?: string) => Promise<void>

// Read the immutable identity before taking the project lock. The sender
// supplies neither a size nor any bytes. Recheck the same grant at commit.
export async function prepareReferences(
  files: Files,
  p: string,
  actor: Actor,
  input: unknown,
): Promise<BindReferences | undefined> {
  const { directory_refs: refs } = z.object({ directory_refs: directoryRefs }).parse(input)
  if (!refs.length) return
  check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
  const { membership_id } = await currentMember(files.c.pool, actor, p)
  const items: ((typeof refs)[number] & { size?: number })[] = refs
  const { audienceAccess, verifyExternal } = await import('./attachments.ts')
  await verifyExternal(files, p, actor, items)
  return async (db, type, parent, room) => {
    check((await currentMember(db, actor, p)).membership_id === membership_id, 'forbidden')
    if (type === 'chat') {
      for (const item of items) check((await files.recheck(p, actor, db, item)).online, 'unavailable')
    } else await audienceAccess(files, db, p, items)
    for (const [i, item] of items.entries()) {
      await db.query(
        `INSERT INTO directory_references(project_id,${type}_id,room_id,ordinal,source_type,source_ref,binding_id,file_path,content_sha256,size)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          p,
          parent,
          room,
          i,
          item.source_type,
          item.source_ref,
          item.binding_id,
          item.file_path,
          item.content_sha256,
          item.size,
        ],
      )
    }
  }
}

export async function directoryIdentity(files: Files, p: string, actor: Actor, ref: FileRef) {
  check(!actor.agent && !actor.device && !actor.mcp, 'forbidden')
  check(
    (ref.source_type === 'server_dir' || ref.source_type === 'agent_dir') && ref.binding_id,
    'forbidden',
  )
  const loaded = await files.load(p, actor, ref)
  const { source_type, source_ref, binding_id, file_path, content_sha256 } = loaded.ref
  return {
    ...directory.parse({ source_type, source_ref, binding_id, file_path, content_sha256 }),
    size: loaded.result.size!,
  }
}
