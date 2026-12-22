import type { Anchor, FileComment, FileRef, Source, Evidence } from '@linker/contracts'

export function locationNote(notes: FileComment[], note?: FileComment) {
  if (!note || note.deleted_at) return
  // A reply editor can outlive a refresh, deletion or repositioning.
  const current = notes.find((m) => m.id === note.id)
  if (!current || current.deleted_at || current.content_sha256 !== note.content_sha256) return
  const root = current.root_comment_id ? notes.find((m) => m.id === current.root_comment_id) : current
  if (root && !root.deleted_at && root.content_sha256 === current.content_sha256) return root
}

export function excerpt(a: Anchor) {
  if (a.type === 'text') return a.quote
  if (a.type === 'xlsx') return a.sheet + ' · ' + a.cell
  if (a.type === 'docx' || a.type === 'pptx') return '第 ' + a.page + ' 页'
  const rect = a.rect
  return (
    (a.type === 'pdf' ? '第 ' + a.page + ' 页' : '图像') +
    (rect
      ? ' · 区域 ' + [rect.x, rect.y, rect.w, rect.h].map((n) => Math.round(n * 100) + '%').join(' / ')
      : '')
  )
}
export function fileQuery(ref: FileRef) {
  const params = new URLSearchParams({
    source_type: ref.source_type,
    source_ref: ref.source_ref,
    file_path: ref.file_path,
  })
  if (ref.binding_id) params.set('binding_id', ref.binding_id)
  if (ref.commit_sha) params.set('commit_sha', ref.commit_sha)
  if (ref.file_path && ref.content_sha256) params.set('content_sha256', ref.content_sha256)
  return params.toString()
}
export const fileLink = (project: string, ref: FileRef, comment?: string) =>
  '#/p/' + project + '/files/' + fileQuery(ref) + (comment ? '&comment=' + comment : '')
export const sourceKey = (s: Source) => s.source_type + ':' + s.source_ref
export const sourceNames = {
  space: '项目文件',
  github: 'Git 仓库',
  agent_dir: 'Agent 授权',
  server_dir: '服务器',
  delivery: '任务产出',
}

export const deliveryLink = (
  project: string,
  task: string,
  round: number,
  file: Evidence,
  index: number,
) =>
  fileLink(project, {
    source_type: 'delivery',
    source_ref: 'deliveries',
    binding_id: project,
    content_sha256: file.sha256,
    file_path: task + '/r' + round + '/' + (index + 1) + '-' + file.name,
  })
