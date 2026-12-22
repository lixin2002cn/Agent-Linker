import { useState, useMemo, useEffect } from 'react'
import { GitBranch, GitMerge, ChevronDown, ChevronRight, Check, MessageSquare } from 'lucide-react'
import type { Commit, HistoryGraph, FileStats } from '@linker/contracts'
import { ErrorLine, localTime, request } from './common'

// Reserve one rail for each pending parent. Continue the first parent on its
// child's rail, and release a rail as soon as its ancestry rejoins another.
function tracks(list: Commit[]) {
  const rails: (string | undefined)[] = []
  const free = () => {
    const n = rails.findIndex((v) => !v)
    return n < 0 ? rails.length : n
  }
  return list.map((c) => {
    const known = rails.indexOf(c.sha)
    const col = known >= 0 ? known : free()
    rails[col] = undefined
    for (const [i, parent] of c.parents.entries()) {
      if (!rails.includes(parent)) rails[i === 0 ? col : free()] = parent
    }
    return col
  })
}
const rowHeight = 44
const colors = ['var(--blue)', 'var(--green)', '#9b67cf', '#d38630', '#1889ab']
const color = (col: number) => colors[col % colors.length]
export function GitHistory({
  path,
  source,
  binding,
  file,
  active,
  onPick,
  latest,
  refresh,
  counts,
}: {
  path: string
  source: string
  binding?: string
  file: string
  active?: string | null
  onPick: (sha: string, file?: string) => void
  latest: (s: string | null) => void
  refresh: number
  counts?: FileStats['counts']
}) {
  const [data, set] = useState<HistoryGraph>(),
    [error, fail] = useState(''),
    [more, load] = useState(false)
  const [single, filter] = useState(false),
    [details, expand] = useState('')
  const filterPath = single ? file : ''
  const query =
    path +
    '/git/graph?' +
    new URLSearchParams({
      source_ref: source,
      ...(binding ? { binding_id: binding } : {}),
      ...(filterPath ? { file_path: filterPath } : {}),
    })
  useEffect(() => {
    let current = true
    set(undefined)
    fail('')
    load(false)
    request<HistoryGraph>(query)
      .then((d) => {
        if (current) {
          set(d)
          latest(d.head)
        }
      })
      .catch((e) => {
        if (current) fail(e.message)
      })
    return () => {
      current = false
    }
  }, [query, refresh, latest])
  const commits = data?.commits ?? []
  const cols = useMemo(() => tracks(commits), [commits])
  const indexes = new Map(commits.map((c, i) => [c.sha, i]))
  const width = Math.max(50, Math.max(0, ...cols) * 16 + 32)
  const x = (i: number) => 16 + cols[i] * 16,
    y = (i: number) => rowHeight * i + rowHeight / 2
  const selected = commits.find((c) => c.sha === details)
  const threads = new Map<string, number>()
  for (const item of counts ?? []) {
    if (item.commit_sha && (!filterPath || filterPath === item.file_path))
      threads.set(item.commit_sha, (threads.get(item.commit_sha) ?? 0) + item.threads)
  }
  return (
    <div className="history-panel">
      <div className="row history-title">
        <strong>
          <GitBranch /> 提交历史
        </strong>
        <select
          aria-label="分支指针"
          value=""
          onChange={(e) => {
            if (e.target.value) onPick(e.target.value)
          }}
        >
          <option value="">{data?.branches.length ?? 0} 个分支</option>
          {data?.head && <option value={data.head}>HEAD · {data.head.slice(0, 7)}</option>}
          {data?.branches.map((b) => (
            <option key={b.name} value={b.sha}>
              {b.name} · {b.sha.slice(0, 7)}
            </option>
          ))}
        </select>
        {file && (
          <label className="check">
            <input
              type="checkbox"
              checked={single}
              onChange={(e) => {
                filter(e.target.checked)
                expand('')
              }}
            />
            仅此文件
          </label>
        )}
      </div>
      <ErrorLine message={error} />
      {!data && !error && <div className="file-hint">正在读取提交…</div>}
      {data && !commits.length && <div className="file-hint">没有对应的提交记录</div>}
      {!!commits.length && (
        <div className="history-scroll">
          <div className="history-rows" style={{ '--tracks': width + 'px' } as React.CSSProperties}>
            <svg
              className="git-svg"
              width={width}
              height={rowHeight * commits.length}
              viewBox={'0 0 ' + width + ' ' + rowHeight * commits.length}
              aria-label="提交拓扑"
            >
              {commits.map((c, i) =>
                c.parents.map((parent) => {
                  const j = indexes.get(parent)
                  if (j === undefined) return null
                  const bend = Math.min(24, (y(j) - y(i)) / 2)
                  return (
                    <path
                      key={c.sha + parent}
                      d={`M${x(i)},${y(i)} C${x(i)},${y(i) + bend} ${x(j)},${y(j) - bend} ${x(j)},${y(j)}`}
                      stroke={color(Math.max(cols[i], cols[j]))}
                      fill="none"
                      opacity=".78"
                    />
                  )
                }),
              )}
              {commits.map((c, i) => (
                <circle
                  key={c.sha}
                  data-sha={c.sha}
                  cx={x(i)}
                  cy={y(i)}
                  r={active === c.sha ? 6 : 4.5}
                  stroke={color(cols[i])}
                  fill={active === c.sha ? color(cols[i]) : 'var(--paper)'}
                  onClick={() => onPick(c.sha)}
                >
                  <title>{c.subject}</title>
                </circle>
              ))}
            </svg>
            {commits.map((c) => (
              <div className={'history-line ' + (active === c.sha ? 'current' : '')} key={c.sha}>
                <button
                  type="button"
                  data-commit={c.sha}
                  onClick={() => onPick(c.sha)}
                  data-tip={c.sha + ' · ' + c.subject + ' · ' + c.author + ' · ' + c.date}
                >
                  <code>{c.sha.slice(0, 7)}</code>
                  {c.parents.length > 1 && <GitMerge />}
                  <span className="history-message">{c.subject}</span>
                  {threads.has(c.sha) && (
                    <span className="commit-threads" title="此提交上的讨论">
                      <MessageSquare />
                      {threads.get(c.sha)}
                    </span>
                  )}
                  <span className="git-refs">
                    {data!.branches
                      .filter((b) => b.sha === c.sha)
                      .map((b) => b.name)
                      .join(' · ')}
                    {c.sha === data!.head && <span className="head-label"> · HEAD</span>}
                  </span>
                  <small>
                    {c.author} · {localTime(c.date)}
                  </small>
                  {active === c.sha && <Check />}
                </button>
                <button data-tip="变更文件" onClick={() => expand(details === c.sha ? '' : c.sha)}>
                  {c.changed_files.length} 项{details === c.sha ? <ChevronDown /> : <ChevronRight />}
                </button>
              </div>
            ))}
          </div>
          {data?.next_page && (
            <button
              className="text-button"
              disabled={more}
              onClick={async () => {
                load(true)
                try {
                  const next = await request<HistoryGraph>(query + '&page=' + data.next_page)
                  set((previous) =>
                    previous !== data
                      ? previous
                      : {
                          ...next,
                          commits: [...commits, ...next.commits.filter((c) => !indexes.has(c.sha))],
                        },
                  )
                } catch (e) {
                  fail((e as Error).message)
                } finally {
                  load(false)
                }
              }}
            >
              {more ? '正在读取…' : '加载更多提交'}
            </button>
          )}
        </div>
      )}
      {selected && (
        <div className="diff-paths">
          <small>
            {selected.sha.slice(0, 7)} · {selected.author} · {localTime(selected.date)}
          </small>
          {selected.changed_files.map((path) => (
            <button key={path} onClick={() => onPick(selected.sha, path)}>
              {path}
            </button>
          ))}
          {!selected.changed_files.length && <small>相对第一父提交无变更</small>}
        </div>
      )}
    </div>
  )
}
