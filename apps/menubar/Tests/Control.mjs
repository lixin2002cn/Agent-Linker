// A local stand-in for the bundled CLI. No network, model, device home or user files.
import { readFileSync, writeFileSync, existsSync, closeSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [verb, , origin, , id, ...tail] = process.argv.slice(2)
if (verb !== 'link' || !tail.includes('--control-stdin') || !process.env.FIXTURE) process.exit(2)
const base = join(process.env.FIXTURE, id)
writeFileSync(base + '.key', process.env.GEMINI_API_KEY === 'fixture_A+=' ? 'YES' : 'NO')
writeFileSync(base + '.args', JSON.stringify(tail))
const mode = () => (existsSync(base) ? readFileSync(base, 'utf8') : '')
const emit = () => {
  const state = mode()
  if (!state || state === 'refuse') return
  const frame = { online: true, active: +(state === 'busy'), pending: +(state === 'upload'), kind: state === 'busy' ? 'codex' : 'pi' }
  console.log('LINKER_STATUS ' + JSON.stringify(frame))
}
const input = createInterface({ input: process.stdin, terminal: false })
input.on('line', line => {
  if (line !== 'stop') process.exit(3)
  const state = mode()
  if (['busy', 'upload', 'refuse'].includes(state)) return console.log('LINKER_BUSY')
  if (state === 'stop-gate') {
    clearInterval(heartbeat)
    closeSync(1)
    closeSync(2)
    writeFileSync(base + '.closed', 'yes')
    setInterval(() => {
      if (mode() === 'release') process.exit(0)
    }, 10)
    return
  }
  if (state === 'stop-failure') {
    // Both frames are written immediately before exit, without another heartbeat.
    writeSync(1, 'LINKER_STATUS {"online":false,"active":0,"pending":1}\n')
    writeSync(2, 'Pi requires one provider\n')
    process.exit(1)
  }
  process.exit(0)
})
input.on('close', () => process.exit(0))
if (!mode()) {
  process.stdout.write(origin + '/#/connect/' + id + '/')
  setTimeout(() => console.log('ab10cdef'.repeat(8)), 15)
}
const heartbeat = setInterval(emit, 50)
setTimeout(() => process.exit(1), 30000).unref()
