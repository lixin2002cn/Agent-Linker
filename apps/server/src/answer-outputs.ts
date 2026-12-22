import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mediaLimit, type AnswerFile } from '@linker/contracts'
import { validTextOriginal } from '@linker/contracts/disk'
import { ApiError, check } from './db.ts'

const renderer = fileURLToPath(new URL('./answer-renderer.ts', import.meta.url))
let rendering = 0

// One bounded child per batch. The worker receives data over stdin only, never
// server/CLI credentials, user-selected paths, executable code or templates.
// The gateway retries transient failures using the same durable message id.
async function binaries(files: AnswerFile[]) {
  check(rendering < 2, 'unavailable')
  rendering++
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const worker = execFile(
        process.execPath,
        ['--max-old-space-size=192', renderer],
        {
          cwd: fileURLToPath(new URL('.', import.meta.url)),
          env: { SystemRoot: process.env.SystemRoot, LANG: 'C.UTF-8', HOME: '/nonexistent' },
          timeout: 15000,
          killSignal: 'SIGKILL',
          windowsHide: true,
          maxBuffer: 12 * 1024 * 1024,
        },
        (error, stdout) => {
          if (!error) resolve(stdout)
          else if (error.code === 2) reject(new ApiError('invalid'))
          else if (
            error.code === 3 ||
            error.killed ||
            error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          )
            reject(new ApiError('too_large'))
          else reject(new ApiError('unavailable'))
        },
      )
      worker.stdin?.on('error', () => {}).end(JSON.stringify(files))
    })
    const data = JSON.parse(raw)
    check(Array.isArray(data) && data.length === files.length, 'unavailable')
    return data.map((encoded, index) => {
      const bytes = Buffer.from(encoded, 'base64')
      check(bytes.length && bytes.length <= mediaLimit, 'too_large')
      const name = files[index].name.toLowerCase()
      const magic = name.endsWith('.pdf')
        ? '255044462d'
        : name.endsWith('.png')
          ? '89504e470d0a1a0a'
          : '504b0304'
      check(bytes.toString('hex', 0, magic.length / 2) === magic)
      return bytes
    })
  } finally {
    rendering--
  }
}

export async function renderOutputs(files: AnswerFile[]) {
  const specs = files.filter((file) => !('content' in file))
  const buffers = specs.length ? await binaries(specs) : []
  return files.map((file) => {
    const { name } = file
    if (!('content' in file)) return { name, bytes: buffers.shift()! }
    const bytes = Buffer.from(file.content, 'utf8')
    check(validTextOriginal(name, bytes))
    return { name, bytes }
  })
}
