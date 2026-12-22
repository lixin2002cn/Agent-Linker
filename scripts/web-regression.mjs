import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const scripts = readdirSync(new URL('../tests/', import.meta.url))
  .filter((n) => /^web(?:-[a-z0-9-]+)?\.ts$/.test(n))
  .sort()
if (!scripts.includes('web.ts')) throw Error('Missing baseline browser suite')
const failures = []
for (const script of scripts) {
  console.log('RUN', script)
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'tests/' + script], {
    cwd: root,
    stdio: 'inherit',
    timeout: 180000,
  })
  if (result.error || result.status !== 0) {
    console.error('FAIL', script, result.error?.message || result.signal || result.status)
    failures.push(script)
  } else console.log('PASS', script)
}
console.log(scripts.length - failures.length, '/', scripts.length, 'browser suites passed')
if (failures.length) process.exitCode = 1
