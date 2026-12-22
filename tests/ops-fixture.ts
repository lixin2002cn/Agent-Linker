import type { Fixture } from './harness.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile, symlink, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

export async function waitFor<T>(read: () => Promise<T>, matches: (value: T) => boolean, limit = 11000) {
  const end = Date.now() + limit
  for (;;) {
    const value = await read()
    if (matches(value)) return value
    assert(Date.now() < end, 'timed out ' + JSON.stringify(value).slice(-1800))
    await delay(80)
  }
}
export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
export async function lab(f: Fixture, p: string) {
  const bare = join(f.root, 'remote.git'),
    src = join(f.root, 'source')
  await mkdir(src)
  git(src, 'init', '-b', 'main')
  await writeFile(join(src, 'README.md'), 'base')
  await symlink('../', '' + join(src, 'escape'))
  git(src, 'add', '.')
  git(src, '-c', 'user.name=Lab', '-c', 'user.email=lab@localhost', 'commit', '-m', 'initial')
  git(src, 'clone', '--bare', src, bare)
  const sha = git(src, 'rev-parse', 'HEAD')
  const marker = join(f.root, 'heartbeat')
  const starts = join(f.root, 'starts')
  const quick = join(f.root, 'quick')
  const persistent = join(f.root, 'persistent')
  await writeFile(
    quick,
    '#!/bin/sh\nprintf "%s\\n" "$@"\necho "$LINKER_JOB_ID" >> ' + JSON.stringify(starts) + '\n',
    { mode: 0o700 },
  )
  await writeFile(
    persistent,
    `#!/bin/sh
trap '' TERM
echo "$LINKER_JOB_ID" >> ${JSON.stringify(starts)}
echo "training $1"
( trap '' TERM; while true; do date +%s >> ${JSON.stringify(marker)}; sleep 0.1; done ) &
echo $! > ${JSON.stringify(marker + '.pid')}
wait
`,
    { mode: 0o700 },
  )
  const slurm = join(f.root, 'slurm')
  await mkdir(slurm)
  f.ops.slurmBin = slurm
  for (const bin of ['squeue', 'sbatch', 'scancel', 'sacct'])
    await writeFile(
      join(slurm, bin),
      `#!${process.execPath}
const fs=require('node:fs')
const args=process.argv.slice(2)
const path=__dirname+'/'
const get=k=>fs.readFileSync(path+k,'utf8').trim()
const put=(k,v)=>fs.writeFileSync(path+k,v)
fs.appendFileSync(path+'calls',JSON.stringify(['${bin}',...args])+'\\n')
if('${bin}'==='sbatch'){
 put('name',args.find(x=>x.startsWith('--job-name=')).split('=')[1])
 put('state','PD')
 if(fs.existsSync(path+'lost'))process.exit(1)
 console.log('31415')
}else{
 const name=get('name'),state=get('state')
 if('${bin}'==='squeue'){
   if(!args.includes('--me')||state==='ERROR')process.exit(2)
   if(!state.startsWith('END'))console.log('31415|'+name+'|'+state)
 }else if('${bin}'==='scancel'){
   if(!args.includes('--me')||!args.includes('31415'))process.exit(2)
   put('state','CG')
 }else if('${bin}'==='sacct'){
   if(state==='END-WAIT')console.log('31415.batch|'+name+'|CANCELLED|0:15|2026-01-01T00:00:00')
   if(state==='END'){
     const now=new Date().toISOString()
     put('terminal',now)
     console.log('31415|'+name+'|CANCELLED by 8|0:15|'+now)
   }
 }
}
`,
      { mode: 0o700 },
    )
  const policy = { queues: ['lab'], gpu_types: ['A100'], max_gpus: 4, max_minutes: 120 }
  f.ops.projects[p] = {
    repositories: { paper: bare },
    scripts: {
      score: { ...policy, path: quick, executor: 'local' },
      train: { ...policy, path: persistent, executor: 'local' },
      cluster: { ...policy, path: quick, executor: 'slurm' },
    },
  }
  const calls = async () =>
    (await readFile(join(slurm, 'calls'), 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((x) => JSON.parse(x) as string[])
  const count = async () =>
    (await readFile(starts, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length
  const messages: any[] = []
  const http = { status: 200 }
  const receiver = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    messages.push(JSON.parse(body))
    if (!http.status) {
      res.destroy()
      return
    }
    res.writeHead(http.status, { 'Content-Type': 'application/json' })
    res.end('{"code":0}')
  })
  receiver.listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  const addr = receiver.address()
  assert(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port + '/private-hook-' + crypto.randomUUID()
  f.ops.feishuEndpoints.push(url)
  const close = () => {
    receiver.close()
    receiver.closeAllConnections()
  }
  return { sha, bare, marker, slurm, calls, count, http, url, messages, close }
}
