import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { deny, within, readInput, browseDisk } from '@linker/contracts/disk'
import type { Job, BrowseRequest } from '@linker/contracts'
export { within, readAllowed } from '@linker/contracts/disk'

export class DirectoryError extends Error {
  readonly statusCode = 403
  constructor(
    readonly alias: string,
    readonly missing = false,
  ) {
    super('Cannot read shared directory: ' + alias)
  }
}

// Building an offer must never touch an unused mount. Re-resolve the requested
// key on each read, including any private base needed for a relative mount.
export class Inputs {
  private keys = new Map<string, string>()
  private work: string | null
  constructor(
    job: Pick<Job, 'work_dir_alias' | 'shared_dirs_json'>,
    private dirs: Record<string, string>,
  ) {
    this.work = job.work_dir_alias
    for (const mount of job.shared_dirs_json) {
      if (this.keys.has(mount.alias)) deny()
      this.keys.set(mount.alias, mount.key)
    }
  }
  private root(alias: string) {
    const key = this.keys.get(alias)
    if (!key) deny()
    const get = (k: string) => {
      if (!Object.hasOwn(this.dirs, k)) throw new DirectoryError(alias, true)
      return this.dirs[k]
    }
    try {
      const path = get(key)
      const root = isAbsolute(path)
        ? within(path, '')
        : this.work
          ? within(get(this.work), path)
          : deny()
      if (!statSync(root).isDirectory()) deny()
      accessSync(root, constants.R_OK | constants.X_OK)
      return root
    } catch (e) {
      if (e instanceof DirectoryError) throw e
      throw new DirectoryError(alias, (e as NodeJS.ErrnoException).code === 'ENOENT')
    }
  }
  list() {
    return [...this.keys.keys()]
  }
  read(alias: string, file: string) {
    const root = this.root(alias)
    try {
      return readInput(root, file)
    } catch {
      throw new DirectoryError(alias)
    }
  }
  browse(request: BrowseRequest) {
    if (request.operation === 'download' && !request.mount.allow_download) deny()
    const root = this.root(request.mount.alias)
    if (request.probe) {
      if (request.operation !== 'list' || request.file_path) deny()
      // Probe only the root. Never send directory contents or local paths.
      return Promise.resolve({ entries: [], bytes: undefined })
    }
    return browseDisk(root, request.file_path, request.operation)
  }
}
