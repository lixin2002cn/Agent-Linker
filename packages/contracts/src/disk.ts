import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { downloadLimit, mediaLimit, entry, type DiskResult, type Entry, type FileRef } from './files.ts'

export function deny(): never {
  throw Object.assign(new Error('Directory access denied'), { statusCode: 403 })
}
// Win32 resolves device names even with extensions, strips trailing dots/spaces
// and interprets ':' as an NTFS alternate stream. Never map these to a share.
export function windowsSegment(part: string) {
  return (
    !/[<>:"|?*\\/\x00-\x1f]|[. ]$/.test(part) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part)
  )
}
// Apply the same exclusions to every segment, including tracked Git history.
// Dotfiles are private on disk. Git may publish e.g. .github and .gitignore.
const privateName =
  /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.git-credentials|\.pgpass|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:key|pem|pfx|p12))$/i
export function safePath(path: string, git = false) {
  if (path.length > 2048 || isAbsolute(path) || /^[A-Za-z]:|[\\\x00-\x1f]/.test(path)) return false
  return (
    !path ||
    path
      .split('/')
      .every(
        (part) =>
          part &&
          part !== '.' &&
          part !== '..' &&
          !privateName.test(part) &&
          (git || process.platform !== 'win32' || windowsSegment(part)) &&
          (git ? !part.startsWith('-') : !part.startsWith('.')),
      )
  )
}
export function validOriginalName(name: string) {
  return (
    !!name &&
    name.trim() === name &&
    !name.includes('/') &&
    safePath(name) &&
    windowsSegment(name) &&
    Buffer.byteLength(name) <= 240
  )
}
// A device can supply original bytes only for UTF-8 text. Document binaries
// are rendered by the server from validated structured data.
export function validTextOriginal(name: string, bytes: Buffer) {
  if (
    !validOriginalName(name) ||
    !/\.(?:md|txt|csv|tsv|json|jsonl|html?|xml|ya?ml|log|diff|patch|tex|rst)$/i.test(name) ||
    !bytes.length ||
    bytes.length > 4 * 1024 * 1024 ||
    bytes.includes(0)
  )
    return false
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (/\.json$/i.test(name)) JSON.parse(text)
    if (/\.jsonl$/i.test(name)) {
      for (const line of text.trimEnd().split('\n')) JSON.parse(line)
    }
    return true
  } catch {
    return false
  }
}
export function permitted(ref: Pick<FileRef, 'source_type' | 'file_path'>) {
  if (!safePath(ref.file_path, ref.source_type === 'github')) return false
  if (ref.source_type !== 'delivery') return true
  // Historical names are prefixed with the original manifest ordinal.
  const parts = ref.file_path.split('/')
  if (parts.length < 3) return true
  const name = parts[2].replace(/^\d+-/, '')
  return parts.length === 3 && !!name && safePath(name)
}
export function within(root: string, file: string) {
  if (file === '.') file = ''
  if (!isAbsolute(root) || !safePath(file)) deny()
  try {
    if (lstatSync(root).isSymbolicLink()) deny()
    const canonical = realpathSync(root)
    let path = canonical
    for (const part of file.split('/').filter(Boolean)) {
      path = join(path, part)
      if (lstatSync(path).isSymbolicLink()) deny()
    }
    path = realpathSync(resolve(canonical, file))
    const rel = relative(canonical, path)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) deny()
    return path
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      throw Object.assign(new Error('Directory access denied'), { statusCode: 403, code: 'ENOENT' })
    return deny()
  }
}
function opened(root: string, file: string) {
  const path = within(root, file)
  // Windows cannot open directories with O_RDONLY. Validate the listing against
  // the same directory identity before and after enumeration. Keep file reads fd-bound.
  const winDir = process.platform === 'win32' && lstatSync(path).isDirectory()
  const fd = winDir
    ? null
    : openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fd === null ? lstatSync(path) : fstatSync(fd)
    if (fd === null && !s.isDirectory()) deny()
    const verify = () => {
      const check = statSync(within(root, file))
      if (
        s.ino !== check.ino ||
        s.dev !== check.dev ||
        s.size !== check.size ||
        s.ctimeMs !== check.ctimeMs
      )
        deny()
    }
    verify()
    if (!s.isFile() && !s.isDirectory()) deny()
    return { fd, path, s, verify }
  } catch (e) {
    if (fd !== null) closeSync(fd)
    throw e
  }
}
function entries(file: ReturnType<typeof opened>): Entry[] {
  if (!file.s.isDirectory()) deny()
  const items: Entry[] = []
  const path = process.platform === 'linux' ? '/proc/self/fd/' + file.fd : file.path
  for (const e of readdirSync(path, { withFileTypes: true })) {
    if (
      !safePath(e.name) ||
      (!e.isDirectory() && !e.isFile()) ||
      !entry.shape.name.safeParse(e.name).success
    )
      continue
    items.push({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file' })
    if (items.length > 5000) throw Object.assign(new Error('Directory limit'), { statusCode: 413 })
  }
  file.verify()
  return items
}
export function readAllowed(root: string, file: string, limit = 128 * 1024) {
  const handle = opened(root, file)
  try {
    if (handle.fd === null || !handle.s.isFile() || handle.s.size > limit) deny()
    const bytes = readFileSync(handle.fd)
    handle.verify()
    return bytes
  } finally {
    if (handle.fd !== null) closeSync(handle.fd)
  }
}
export function readInput(root: string, file: string) {
  const handle = opened(root, file)
  try {
    if (handle.s.isDirectory())
      return entries(handle)
        .slice(0, 500)
        .map((e) => posix.join(file, e.name) + (e.kind === 'directory' ? '/' : ''))
  } finally {
    if (handle.fd !== null) closeSync(handle.fd)
  }
  return readAllowed(root, file).toString('utf8')
}
export async function browseDisk(
  root: string,
  path: string,
  op: 'read' | 'list' | 'download',
): Promise<DiskResult> {
  if (!safePath(path)) deny()
  const handle = opened(root, path)
  try {
    if (op === 'list') return { entries: entries(handle) }
    if (handle.fd === null || !handle.s.isFile()) deny()
    const size = handle.s.size
    if (op === 'download' && size > downloadLimit)
      throw Object.assign(new Error('Download limit'), { statusCode: 413 })
    const keep = op === 'download' || size <= mediaLimit
    const digest = createHash('sha256')
    const chunks: Buffer[] = []
    let read = 0
    if (size)
      for await (const part of createReadStream(handle.path, {
        fd: handle.fd,
        autoClose: false,
        end: size - 1,
      })) {
        digest.update(part)
        read += part.length
        if (keep) chunks.push(part)
      }
    handle.verify()
    if (read !== size) deny()
    return {
      size,
      content_sha256: digest.digest('hex'),
      bytes: keep ? Buffer.concat(chunks) : undefined,
    }
  } finally {
    if (handle.fd !== null) closeSync(handle.fd)
  }
}
