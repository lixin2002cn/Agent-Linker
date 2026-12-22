import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { id } from '@linker/contracts'
import { MissingSession } from './gemini.ts'

// The CLI never runs in a shared directory or under the user's CLI profile.
export function privateProfile(root: string, kind: 'pi' | 'antigravity', resume?: string) {
  const key = resume ? id.parse(resume) : crypto.randomUUID()
  const parent = join(root, kind)
  const home = join(parent, key)
  const cwd = join(home, 'work')
  const appData = join(home, 'appdata')
  const localAppData = join(home, 'localappdata')
  if (!resume) mkdirSync(parent, { recursive: true, mode: 0o700 })
  for (const dir of [parent, home, cwd, appData, localAppData]) {
    if (!resume && dir !== parent) mkdirSync(dir, { mode: 0o700 })
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) throw new MissingSession()
    if (!stat.isDirectory()) throw Error('Invalid CLI profile')
  }
  return {
    key,
    home,
    cwd,
    env: {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      XDG_CONFIG_HOME: appData,
      XDG_DATA_HOME: localAppData,
    },
  }
}
