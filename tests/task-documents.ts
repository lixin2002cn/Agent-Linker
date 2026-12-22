import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { AnswerFile } from '@linker/contracts'
import { Inbox } from '../apps/connector/src/inbox.ts'
import { Connector, pair } from '../apps/connector/src/client.ts'
import type { Fixture } from './harness.ts'

export function originals(value: number): AnswerFile[] {
  const title = '逐组复核'
  const sections = [{ heading: '结论', text: '得分为 ' + value }]
  return [
    { name: '结果.docx', title, sections },
    { name: '原文.md', content: '得分为 ' + value },
    {
      name: '数据.xlsx',
      sheets: [
        {
          name: '结果',
          rows: [
            ['分组', '得分'],
            ['A', value],
          ],
        },
      ],
    },
    { name: '汇报.pptx', slides: [{ title, points: ['得分为 ' + value] }] },
    { name: '小结.pdf', title, sections },
    { name: '对比.png', chart: { type: 'bar', title, labels: ['A', 'B'], values: [value, 20] } },
  ]
}

export async function setupDocumentTask(f: Fixture) {
  const owner = await f.login('reviewer', 83711)
  const peer = await f.login('operator', 83712)
  const { id } = await owner.post('/projects', { name: '校验文档', prefix: 'DOC' })
  const p = '/projects/' + id
  const { token } = await owner.post(p + '/invitations', { target_github_login: 'operator' })
  await peer.post('/invitations/' + token + '/accept')
  const agent = await peer.post('/me/agents', { name: '研究助理', kind: 'claude' })
  await peer.post(p + '/agents', { agent_id: agent.id })
  const cred = await pair(
    f.base.replace('http:', 'ws:'),
    (await peer.post('/me/agents/' + agent.id + '/pair-code')).code,
  )
  const create = () =>
    owner.post(p + '/tasks', {
      title: '交付报告',
      goal: '交付 Word、Excel、PowerPoint、PDF、PNG 和原文',
      assignee_agent_id: agent.id,
      dispatch: true,
    })
  const downloads = async (allow_file_download: boolean) =>
    owner.request('PATCH', p, { allow_file_download }, (await owner.get(p)).settings_version)
  return { owner, peer, id, p, agent, cred, create, downloads }
}

// Only the CLI model response is synthetic. Exercise real stdin, device
// capabilities, durable receipts, server rendering and the review workflow.
export async function runDocumentTask(f: Fixture) {
  const setup = await setupDocumentTask(f)
  const exe = join(f.root, 'document-cli')
  writeFileSync(
    exe,
    `#!/usr/bin/env node
const args=process.argv
if (args.includes('--version')) console.log('test-cli')
else if (args.includes('--help')) console.log('--resume --session-id --restricted --safe-mode --tools --strict-mcp-config --output-format --sandbox --ignore-user-config --json SESSION_ID')
else {
  const id=args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id')+1]
  let input=''
  process.stdin.on('data',x=>input+=x).on('end',()=>{
    if(!['.docx','.xlsx','.pptx','.pdf','.png'].every(ext=>input.includes(ext)))process.exit(3)
    const revised=input.includes('修订得分')
    const files=revised ? ${JSON.stringify(originals(92))} : ${JSON.stringify(originals(80))}
    if(input.includes('超限分段'))files[0].sections=[{text:'x\\n'.repeat(2100)}]
    const result=JSON.stringify({summary:revised?'已修订':'初次交付',files})
    console.log(JSON.stringify({type:'result',session_id:id,result}))
  })
}
`,
    { mode: 0o700 },
  )
  const inbox = new Inbox(join(f.root, 'document-connector'))
  const connector = new Connector(inbox, setup.cred, {
    kind: 'claude',
    slots: 1,
    dirs: {},
    executable: exe,
  })
  connector.connect()
  const stop = async () => {
    connector.disconnect()
    await delay(100)
    inbox.close()
  }
  return { ...setup, inbox, stop }
}
