import type { SelectionAnchor } from './files.ts'
// The document controls every byte. Copy only the bounded fields of a rendered text selection.
export function readSelection(data: unknown): SelectionAnchor | undefined {
  if (!data || typeof data !== 'object') return
  const { type, quote, prefix, suffix, offset } = data as Partial<SelectionAnchor>
  if (
    type !== 'text' ||
    typeof quote !== 'string' ||
    quote.length > 1000 ||
    !quote.trim() ||
    typeof prefix !== 'string' ||
    prefix.length > 96 ||
    typeof suffix !== 'string' ||
    suffix.length > 96 ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 16 * 1024 * 1024
  )
    return
  return { type, quote, prefix, suffix, offset, view: 'read' }
}
