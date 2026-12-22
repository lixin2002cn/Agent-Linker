import { constants } from 'node:fs'
import { link, mkdir, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { check, hash } from './db.ts'
import type { FileInput, Evidence } from '@linker/contracts'

export async function readSnapshot(dir: string, sha: string) {
  check(/^[0-9a-f]{64}$/.test(sha), 'not_found')
  const file = await open(join(dir, sha), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const bytes = await file.readFile()
    check(hash(bytes) === sha, 'unavailable')
    return bytes
  } finally {
    await file.close()
  }
}
export async function snapshot(dir: string, files: FileInput[], attempt: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const manifest: Evidence[] = []
  for (const file of files) {
    const bytes = Buffer.from(file.content_base64, 'base64')
    check(bytes.length && bytes.toString('base64') === file.content_base64, 'missing_evidence')
    const sha = hash(bytes),
      tmp = join(dir, '.' + crypto.randomUUID())
    // Publish a fully written inode without ever replacing an existing hash.
    const handle = await open(tmp, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(bytes)
        await handle.chmod(0o444)
        await handle.sync()
      } finally {
        await handle.close()
      }
      try {
        await link(tmp, join(dir, sha))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        await readSnapshot(dir, sha)
      }
    } finally {
      await unlink(tmp)
    }
    manifest.push({ name: file.name, sha256: sha, size: bytes.length, source_ref: 'attempt/' + attempt })
  }
  return manifest
}
