import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { AnswerMaterial, Capabilities } from '@linker/contracts'
import { agyInput } from './antigravity.ts'
import { geminiInput } from './gemini.ts'

type Image = Exclude<AnswerMaterial, { kind: 'text' }>

// Never derive paths, CLI arguments or @ references from a supplied filename.
export function stageImage(dir: string, item: Image) {
  const bytes = Buffer.from(item.base64, 'base64')
  const valid = {
    png: bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
    jpeg: bytes.subarray(0, 3).toString('hex') === 'ffd8ff',
    webp: bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP',
  }
  if (
    !valid[item.kind] ||
    bytes.toString('base64') !== item.base64 ||
    createHash('sha256').update(bytes).digest('hex') !== item.sha256
  )
    throw Error('Invalid image material')
  const path = join(dir, 'input-' + randomUUID() + '.' + item.kind)
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' })
  return path
}

export function nativeInput(
  kind: Capabilities['kind'],
  args: string[],
  message: string,
  paths: string[],
) {
  let input =
    kind === 'gemini' ? geminiInput(message) : kind === 'antigravity' ? agyInput(message) : message
  if (paths.length) {
    switch (kind) {
      case 'codex':
        args.splice(args.length - 1, 0, ...paths.flatMap((path) => ['--image', path]), '--')
        break
      case 'claude':
        args.push('--input-format', 'stream-json')
        input = JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              ...paths.map((path) => ({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/' + extname(path).slice(1),
                  data: readFileSync(path).toString('base64'),
                },
              })),
              { type: 'text', text: message },
            ],
          },
        })
        break
      case 'pi':
        args.push('--', ...paths.map((path) => '@' + path))
        break
      case 'opencode':
        args.push(...paths.flatMap((path) => ['--file', path]))
        break
      default:
        throw Error('Image input unavailable')
    }
  }
  return input
}
