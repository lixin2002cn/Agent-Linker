import {
  anchor,
  type Anchor,
  type FilePreview,
  type HighlightColor,
  type Mention,
} from '@linker/contracts'
import { fileQuery } from './file-links'
import type { Selection } from './selected-agents'

export type CommentDraft = {
  body: string
  tagged: Mention[]
  picks?: Selection[]
  color: HighlightColor
  anchor?: Anchor
}
export function draftScope(account: string, project: string, membership: string, file: FilePreview) {
  return 'draft/file/' + [account, project, membership, fileQuery(file)].join('/') + '/'
}
export function restoreDraft(key: string): CommentDraft | undefined {
  try {
    const d = JSON.parse(sessionStorage.getItem(key) || 'null')?.draft
    if (!d || typeof d.body !== 'string' || !Array.isArray(d.tagged)) return
    if (
      !d.tagged.every(
        (m: Mention) => m && typeof m.id === 'string' && (m.type === 'member' || m.type === 'agent'),
      )
    )
      return
    if (!['yellow', 'green', 'blue'].includes(d.color)) return
    if (
      d.picks &&
      (!Array.isArray(d.picks) ||
        !d.picks.every(
          (t: Selection) =>
            t && typeof t.id === 'string' && Number.isInteger(t.start) && Number.isInteger(t.end),
        ))
    )
      return
    if (d.anchor) d.anchor = anchor.parse(d.anchor)
    return d
  } catch {
    return
  }
}

export function saveDraft(key: string | undefined, draft: CommentDraft) {
  // Distinct edits with identical text must still have distinct acknowledgements.
  const token = crypto.randomUUID()
  if (key)
    try {
      if (draft.body || draft.anchor) sessionStorage.setItem(key, JSON.stringify({ token, draft }))
      else sessionStorage.removeItem(key)
    } catch {
      /* In-memory editing still works when tab storage is unavailable. */
    }
  return { key, token }
}
export function acknowledgeDraft({ key, token }: ReturnType<typeof saveDraft>) {
  if (key)
    try {
      if (JSON.parse(sessionStorage.getItem(key) || 'null')?.token === token)
        sessionStorage.removeItem(key)
    } catch {}
}
