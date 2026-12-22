import { mediaLimit, type DiskResult, type Evidence, type FileIndex } from '@linker/contracts'
import { check, type Context } from './db.ts'
import { readSnapshot } from './evidence.ts'

export type FileResult = DiskResult & {
  delivery?: FileIndex['delivery']
  generatedName?: string
}

// Only names in an immutable delivery manifest can resolve to a snapshot. The URL
// uses the stable task number, round and entry ordinal, not a path on the host.
export async function deliveryFiles(
  c: Context,
  p: string,
  path: string,
  op: 'list' | 'read' | 'download',
): Promise<FileResult> {
  if (!path) {
    check(op === 'list')
    const { rows } = await c.pool.query(
      `SELECT p.prefix||'-'||t.seq_no AS name,t.title AS label FROM tasks t JOIN projects p ON p.id=t.project_id
       WHERE t.project_id=$1 AND EXISTS (SELECT FROM deliveries d WHERE d.task_id=t.id) ORDER BY t.updated_at DESC`,
      [p],
    )
    return {
      entries: rows.map(({ name, label }) => ({ name, label: name + ' · ' + label, kind: 'directory' })),
    }
  }
  const [task, round, filename, extra] = path.split('/')
  check(!extra && (op === 'list' ? !filename : filename), 'not_found')
  const { rows } = await c.pool.query(
    `SELECT t.id task_id,t.seq_no,t.title,d.round,d.review_decision,d.summary,d.evidence_manifest_json
     FROM tasks t JOIN projects p ON p.id=t.project_id JOIN deliveries d ON d.task_id=t.id
     WHERE t.project_id=$1 AND p.prefix||'-'||t.seq_no=$2
       AND ($3::text IS NULL OR 'r'||d.round=$3) ORDER BY d.round DESC`,
    [p, task, round],
  )
  check(rows.length, 'not_found')
  if (!round)
    return {
      entries: rows.map((row, i) => ({
        kind: 'directory',
        name: 'r' + row.round,
        label:
          '第 ' +
          row.round +
          ' 轮' +
          (i === 0 ? ' · 最新' : '') +
          (row.review_decision === 'approved'
            ? ' · 已验收'
            : row.review_decision === 'rejected'
              ? ' · 已打回'
              : ''),
      })),
    }
  const { task_id, seq_no, title, summary, evidence_manifest_json } = rows[0]
  const entries = (evidence_manifest_json as Evidence[]).map(({ name }, i) => ({
    kind: 'file' as const,
    name: i + 1 + '-' + name,
    label: name,
  }))
  if (!filename) return { entries, delivery: { task_id, seq_no, title, round: rows[0].round, summary } }
  const file: Evidence = evidence_manifest_json[entries.findIndex((e) => e.name === filename)]
  check(file, 'not_found')
  const bytes =
    op === 'download' || file.size <= mediaLimit
      ? await readSnapshot(c.evidenceDir, file.sha256)
      : undefined
  return {
    size: file.size,
    content_sha256: file.sha256,
    bytes,
    ...(file.generated && { generatedName: file.name }),
  }
}
