import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Capabilities } from '@linker/contracts'

const packages = {
  codex: '@openai/codex',
  claude: '@anthropic-ai/claude-code',
  gemini: '@google/gemini-cli',
  pi: '@earendil-works/pi-coding-agent',
  opencode: 'opencode-ai',
}
type Kind = Capabilities['kind']
function file(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isFile()
}
function direct(path: string) {
  return /\.[cm]?js$/i.test(path)
    ? { command: process.execPath, prefix: [resolve(path)] }
    : { command: path, prefix: [] as string[] }
}

// Resolve npm shims from package metadata. Never pass the .cmd file, task
// content, or a concatenated command line to cmd.exe or PowerShell.
export function npmEntry(kind: Kind, shim: string) {
  if (kind === 'antigravity') throw Error('Use the native agy.exe for Antigravity.')
  const dir = dirname(shim)
  const modules = basename(dir) === '.bin' ? dirname(dir) : join(dir, 'node_modules')
  const pkg = join(modules, packages[kind])
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[kind]
  if (manifest.name === packages[kind] && typeof bin === 'string') {
    const target = resolve(pkg, bin)
    const rel = relative(pkg, target)
    if (
      !isAbsolute(rel) &&
      !rel.startsWith('..' + sep) &&
      /\.(?:exe|[cm]?js)$/i.test(target) &&
      file(target)
    )
      return direct(target)
  }
  throw Error('Unsupported npm CLI. Specify an absolute .exe or JavaScript entry with --bin.')
}

export function executableFor(kind: Kind, executable: string, windows = process.platform === 'win32') {
  if (!windows) return direct(executable)
  const dirs = (process.env.PATH || '')
    .split(';')
    .map((path) => path.replace(/^"|"$/g, ''))
    .filter(isAbsolute)
  if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm'))
  if (process.env.USERPROFILE) dirs.push(join(process.env.USERPROFILE, '.local', 'bin'))
  const paths =
    isAbsolute(executable) || /[\\/]/.test(executable)
      ? [resolve(executable)]
      : dirs.map((dir) => join(dir, executable))
  for (const path of paths) {
    for (const candidate of extname(path) ? [path] : [path + '.exe', path + '.cmd']) {
      if (!file(candidate)) continue
      if (/\.cmd$/i.test(candidate)) return npmEntry(kind, candidate)
      if (/\.(?:exe|[cm]?js)$/i.test(candidate)) return direct(candidate)
    }
  }
  throw Error('CLI not found on Windows. Use --bin with an .exe, official npm .cmd or JavaScript file.')
}
