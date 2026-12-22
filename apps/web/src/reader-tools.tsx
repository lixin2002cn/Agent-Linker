import { useState } from 'react'
import { Highlighter, MessageSquare, MousePointer2 } from 'lucide-react'
import type { FilePreview, HighlightColor } from '@linker/contracts'
import type { LocalPreview } from './reader'

type Preview = FilePreview | LocalPreview
export type ReaderMode = 'pointer' | 'highlight' | 'comment'
export type ReaderTools = {
  mode: ReaderMode
  change: (mode: ReaderMode) => void
  color: HighlightColor
  tint: (color: HighlightColor) => void
  busy?: boolean
  error?: string
}
export function useReaderTools(): ReaderTools {
  const [mode, change] = useState<ReaderMode>('pointer')
  const [color, tint] = useState<HighlightColor>('yellow')
  return { mode, change, color, tint }
}

export function ViewMode({ source, change }: { source: boolean; change: (source: boolean) => void }) {
  return (
    <div className="view-mode" role="group" aria-label="显示方式">
      {['阅读', '源码'].map((name, i) => (
        <button type="button" key={name} aria-pressed={source === !!i} onClick={() => change(!!i)}>
          {name}
        </button>
      ))}
    </div>
  )
}

export function MarkColors({ color, tint }: Pick<ReaderTools, 'color' | 'tint'>) {
  return (
    <div className="mark-picker" role="group" aria-label="高亮颜色">
      {(['yellow', 'green', 'blue'] as const).map((key) => {
        const label = { yellow: '黄色', green: '绿色', blue: '蓝色' }[key]
        return (
          <button
            key={key}
            type="button"
            aria-label={label}
            data-mark={key}
            aria-pressed={color === key}
            onClick={() => tint(key)}
          />
        )
      })}
    </div>
  )
}

export function MarkTools({
  tools,
  preview,
  source,
  locked,
  staticBody,
}: {
  tools: ReaderTools
  preview: Preview
  source: boolean
  locked?: boolean
  staticBody?: boolean
}) {
  const { format, image, page, sheets, rows } = preview
  const pageOnly = format === 'docx' || format === 'pptx'
  const supported =
    pageOnly || format === 'pdf'
      ? !!(page && image)
      : format === 'xlsx'
        ? !!(page && rows && sheets?.[page - 1])
        : format === 'image'
          ? !!image
          : !!(preview.content || rows)
  if (!supported || (preview.preview_error && !source)) return null
  const report = format === 'html' && !('local' in preview) && !source && !staticBody
  return (
    <div className="reader-tools" role="group" aria-label="标注工具">
      <div className="view-mode">
        {(['pointer', 'highlight', 'comment'] as const).map((value) => {
          if (pageOnly && value === 'highlight') return null
          const Icon = { pointer: MousePointer2, highlight: Highlighter, comment: MessageSquare }[value]
          const label = { pointer: '指针', highlight: '高亮', comment: '评论' }[value]
          const help = report && value !== 'pointer' ? label + '静态正文，切换后不保留脚本交互' : label
          return (
            <button
              key={value}
              type="button"
              data-tip={help}
              aria-label={label}
              disabled={value !== 'pointer' && (locked || tools.busy)}
              aria-pressed={(locked ? 'pointer' : tools.mode) === value}
              onClick={() => tools.change(value)}
            >
              <Icon />
              <span>{label}</span>
            </button>
          )
        })}
      </div>
      {!locked && tools.mode === 'highlight' && !pageOnly && <MarkColors {...tools} />}
      {tools.busy && <small role="status">保存中…</small>}
    </div>
  )
}
