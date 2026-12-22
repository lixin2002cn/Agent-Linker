// Local Claude stream fixture. It sees only the actual CLI input delivered by the Connector.
import { appendFileSync, existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('collaboration-cli')
  process.exit()
}
if (args.includes('--help')) {
  console.log(
    '--resume --session-id --restricted --safe-mode --tools --strict-mcp-config --output-format',
  )
  process.exit()
}
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
const send = (event) => console.log(JSON.stringify({ ...event, session_id: sid }))
const chunks = []
for await (const data of process.stdin) chunks.push(data)
const msg = Buffer.concat(chunks).toString()
const payload = JSON.parse(msg.trim().split('\n').at(-1))
send({ type: 'system' })
appendFileSync('../../calls.jsonl', JSON.stringify({ sid, payload }) + '\n')
let result
if (payload.phase === 'plan') {
  result = {
    tasks: [
      { worker: 1, title: '核算样本', goal: '核算 ' + payload.goal.slice(0, 12), depends_on: [] },
      {
        worker: payload.workers.length,
        title: '独立复核',
        goal: '另算 ' + payload.goal.slice(0, 12),
        depends_on: [],
      },
      { worker: 1, title: '交叉检查', goal: '只核验获准结论', depends_on: [1, 2] },
    ],
  }
} else {
  if (payload.goal?.includes('hold-work') && !payload.approved_results.length)
    while (!existsSync('../../release-work')) await delay(50)
  const upstream = payload.approved_results.map((i) => i.summary).sort()
  const summary = upstream.length
    ? (msg.includes('final synthesis') ? '汇总 ' : '核验 ') + upstream.join('，')
    : (payload.approved_follow_up ?? payload.task)
  result = { summary, files: [{ name: 'evidence-only.md', content: 'private-evidence-body' }] }
}
send({ type: 'result', result: JSON.stringify(result) })
