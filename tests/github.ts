import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { graph, gitFile, repository } from '../apps/server/src/git.ts'
import type { Context } from '../apps/server/src/db.ts'
import assert from 'node:assert/strict'
const p = crypto.randomUUID()
const repo = 'octocat/Hello-World'
const mirrorDir = await mkdtemp(join(tmpdir(), 'linker-public-git-'))
try {
  const c = { mirrorDir, fileSources: { [p]: { github: [repo], server: {}, git: {} } } } as Context
  const dir = await repository(c, p, repo)
  assert.equal(await repository(c, p, repo, true), dir)
  const g = await graph(dir, 1, 10)
  assert(g.head && g.commits.length && g.branches.length)
  const tree = await gitFile(dir, g.head, '', 'list')
  const file = tree.entries!.find((e) => e.kind === 'file')!
  const result = await gitFile(dir, g.head, file.name, 'read')
  assert(result.bytes)
  console.log(
    JSON.stringify({
      utc: new Date(),
      repo,
      head: g.head,
      branches: g.branches,
      file: file.name,
      sha256: result.content_sha256,
      bytes: result.size,
    }),
  )
} finally {
  await rm(mirrorDir, { recursive: true, force: true })
}
