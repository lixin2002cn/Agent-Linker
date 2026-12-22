import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { fileInput, generatedFile } from '@linker/contracts'
import { validOriginalName, validTextOriginal } from '@linker/contracts/disk'
import { readAllowed } from './paths.ts'

export const documentFormat = [
  'The server creates the requested binaries from your data. Use the exact keys below, up to 64000 characters per item. No code, paths, links to files, base64 or raw XML. Replace all sample data.',
  'Word or PDF: {"name":"report.docx","title":"Title","sections":[{"heading":"Optional heading","text":"Paragraphs separated by \\n"}]}. For PDF use a .pdf name.',
  'Excel: {"name":"data.xlsx","sheets":[{"name":"Results","rows":[["Group","Score"],["A",92]]}]}. Use string, number, boolean or null cells. First row is the header. No formulas. Up to 16 sheets and 10000 cells total.',
  'PowerPoint: {"name":"talk.pptx","slides":[{"title":"Slide title","points":["Main point","Supporting evidence"]}]}. Up to 40 slides, titles up to 80 characters, 1-6 concise points per slide, up to 140 characters each.',
  'PNG data chart: {"name":"plot.png","chart":{"type":"bar","title":"Scores","labels":["A","B"],"values":[80,90],"unit":"%"}}. Use bar or line with 2-20 paired values. Unit optional.',
  'PNG illustration or diagram: {"name":"figure.png","width":960,"height":540,"background":"#FFFFFF","shapes":[{"type":"rect","x":40,"y":80,"width":200,"height":100,"color":"#194878"},{"type":"circle","x":600,"y":130,"radius":60,"color":"#218A88"},{"type":"line","x":240,"y":130,"x2":540,"y2":130,"width":4,"color":"#143857"},{"type":"text","text":"Start","x":100,"y":110,"size":28,"color":"#FFFFFF"}]}. Dimensions 64-2048 pixels. Up to 500 shapes in paint order, #RRGGBB colors. Text and rect use top-left, circle uses center.',
]

export function rejectPrivatePaths(answer: unknown, paths: string[]) {
  const serialized = JSON.stringify(answer).replaceAll('\\\\', '/').toLowerCase()
  if (
    /\b(?:file|sandbox):\/|(?:^|[\s"'(])(?:[a-z]:\/|\/(?:users|home|tmp|private\/var|mnt\/data)\/)/i.test(
      serialized,
    ) ||
    paths.some((path) => serialized.includes(path.replaceAll('\\', '/').toLowerCase()))
  )
    throw Error('Private path in answer')
}

const attachment = z.strictObject({
  name: fileInput.shape.name,
  content: z
    .string()
    .min(1)
    .refine((s) => !s.includes('\0') && Buffer.from(s).toString('utf8') === s),
})
const summary = z.string().trim().min(1).max(16000)
const output = z.union([
  z.object({ question: summary }),
  z.object({ read: z.object({ alias: z.string(), path: z.string() }) }),
  z.object({ summary, report: z.string().max(1000000).optional() }),
])
const original = z.union([attachment, generatedFile])
const bundle = z.strictObject({
  summary,
  report: z.string().optional(),
  files: z.array(original).min(1).max(8),
})

export function parseOutput(raw: string) {
  if (!raw) throw Error('No response')
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    if (/^\s*\{[\s\S]*?"files"\s*:/.test(raw)) throw Error('Incomplete attachment list')
  }
  // An explicit manifest is all-or-nothing, including on old plain-text fallbacks.
  if (value && typeof value === 'object' && 'files' in value) return bundle.parse(value)
  const parsed = output.safeParse(value)
  return parsed.success ? parsed.data : { summary: raw.slice(0, 16000), report: raw }
}

export function collectDelivery(
  dir: string,
  result: { summary: string; report?: string; files?: z.infer<typeof original>[] },
  documents = false,
  privatePaths: string[] = [],
) {
  const entries = [
    ...(!result.files || result.report
      ? [{ name: 'result.md', content: result.report || result.summary }]
      : []),
    ...(result.files ?? []),
  ]
  const seen = new Set<string>()
  let total = 0
  if (!entries.length || entries.length > 8) throw Error('Invalid file count')
  const validated = entries.map((entry) => original.parse(entry))
  if (validated.some((file) => !('content' in file))) rejectPrivatePaths(result, [dir, ...privatePaths])
  for (const file of validated) {
    const { name } = file
    const key = name.normalize('NFKC').toLowerCase()
    if (seen.has(key) || !validOriginalName(name)) throw Error('Invalid delivery')
    seen.add(key)
    if ('content' in file) {
      const bytes = Buffer.from(file.content)
      total += bytes.length
      if (!validTextOriginal(name, bytes) || total > 5 * 1024 * 1024) throw Error('Invalid delivery')
    } else if (!documents) throw Error('Task documents not negotiated')
  }
  return validated.map((file) => {
    // Structured outputs stay in the durable report. Never open a model path.
    if (!('content' in file)) return file
    const { name, content } = file
    writeFileSync(join(dir, name), content, { flag: 'wx', mode: 0o600 })
    const bytes = readAllowed(dir, name, 4 * 1024 * 1024)
    if (!bytes.equals(Buffer.from(content))) throw Error('Attachment changed')
    return { name, content_base64: bytes.toString('base64') }
  })
}
