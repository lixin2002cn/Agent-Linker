import { chownSync, mkdirSync } from 'node:fs'
// Docker may create a bind mount as root. Only the mount point needs to be writable.
if (process.getuid() === 0) {
  for (const dir of [process.env.EVIDENCE_DIR, process.env.GIT_MIRROR_DIR, process.env.JOBS_DIR].filter(
    Boolean,
  )) {
    mkdirSync(dir, { recursive: true, mode: 0o750 })
    chownSync(dir, 1000, 1000)
  }
  process.setgroups([])
  process.setgid(1000)
  process.setuid(1000)
}
await import('../apps/server/src/main.ts')
