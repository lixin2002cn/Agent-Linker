import { mediaLimit, type Rect } from '@linker/contracts'
import { check } from './db.ts'
import { rasterPng } from './preview-media.ts'
import { extractUploadPage, format } from './preview.ts'

export async function selectionImage(name: string, source: Buffer, page?: number, box?: Rect) {
  const [kind, type] = format(name)
  check(source.length <= mediaLimit, 'too_large')
  if (kind === 'pdf') {
    check(page !== undefined)
    return rasterPng(await extractUploadPage(name, source, page), 'image/png', box)
  }
  check(kind === 'image' && page === undefined)
  return rasterPng(source, type, box)
}
