import assert from 'node:assert/strict'
import type { Source } from '@linker/contracts'
import type { Fixture, Session } from './harness.ts'

export const file_path = '分组记录.md'

export async function namesakes(f: Fixture) {
  const owner = await f.login('lab-a', 87710)
  const peer = await f.login('lab-b', 87711)
  await f.pool.query('UPDATE users SET display_name=$1 WHERE id=ANY($2)', [
    '陈晨',
    [owner.me.id, peer.me.id],
  ])
  const project = async (prefix: string) => {
    const { id } = await owner.post('/projects', { name: '复核组 ' + prefix, prefix })
    const path = '/projects/' + id
    const invite = () => owner.post(path + '/invitations', { target_github_login: peer.me.github_login })
    const accept = async () => {
      const { token } = await invite()
      await peer.post('/invitations/' + token + '/accept')
      return token
    }
    const spaces = async (user: Session) => {
      const { sources }: { sources: Source[] } = await user.get(path + '/files')
      const own = sources.find((s) => s.scope === 'member' && s.writable)
      const priv = sources.find((s) => s.scope === 'private')
      const shared = sources.find((s) => s.scope === 'project')
      assert(own && priv && shared)
      assert.equal(own.label, '陈晨 · @' + user.me.github_login)
      return { own, priv, shared }
    }
    const upload = (user: Session, src: Source, text: string, status?: number) =>
      user.post(
        path + '/space-files',
        {
          mode: 'upload',
          audience: src.scope === 'private' ? 'me' : 'project',
          space_id: src.source_ref,
          file_path,
          content_base64: Buffer.from(text).toString('base64'),
        },
        undefined,
        status,
      )
    const completed = async () => {
      const work = await owner.post(path + '/tasks', {
        title: '核对分组记录',
        goal: '汇总第一批数据',
        assignee_user_id: peer.me.id,
        dispatch: true,
      })
      const target = path + '/tasks/' + work.id
      const report = await peer.post(
        target + '/deliveries',
        {
          generation: work.generation,
          summary: '首批数据已归档',
          files: [{ name: file_path, content_base64: Buffer.from('首批数据 73').toString('base64') }],
        },
        work.version,
      )
      await owner.post(target + '/deliveries/1/review', { decision: 'approved' }, report.version)
      const detail = await owner.get(target)
      assert.equal(detail.stage, 'done')
      return detail
    }
    return { id, path, invite, accept, spaces, upload, completed }
  }
  return { owner, peer, a: await project('GONE'), b: await project('KEEP') }
}
