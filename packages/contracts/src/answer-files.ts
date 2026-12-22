import { z } from 'zod'

// Replies carry data only. Never accept executable templates, binary blobs,
// filesystem/URL references or user-provided XML for a document.
const filename = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{N} ._-]*$/u)
export const textAnswerFile = z.strictObject({
  name: filename.regex(/\.(?:txt|md|json|csv|tsv|tex)$/i),
  content: z
    .string()
    .min(1)
    .max(64000)
    .refine((s) => !!s.trim() && !s.includes('\0')),
})

const clean = z.string().regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\p{Cs}\ufffe\uffff]*$/u)
const line = (max: number) =>
  clean
    .max(max)
    .regex(/^[^\r\n]+$/)
    .refine((s) => !!s.trim())
const document = z.strictObject({
  name: filename.regex(/\.(?:docx|pdf)$/i),
  title: line(160),
  sections: z
    .array(
      z.strictObject({
        heading: line(160).optional(),
        text: clean.max(64000).refine((s) => !!s.trim()),
      }),
    )
    .min(1)
    .max(100),
})
const cell = z.union([clean.max(4000), z.number(), z.boolean(), z.null()])
const sheet = z.strictObject({
  name: line(31).refine((name) => !/[\\/:*?\[\]]|^'|'$|^history$/i.test(name) && name === name.trim()),
  rows: z
    .array(z.array(cell).min(1).max(100))
    .min(1)
    .max(2000)
    .refine((rows) => rows.some((row) => row.some((v) => v !== null && String(v).trim()))),
})
const workbook = z.strictObject({
  name: filename.regex(/\.xlsx$/i),
  sheets: z
    .array(sheet)
    .min(1)
    .max(16)
    .refine(
      (sheets) => new Set(sheets.map((s) => s.name.normalize().toUpperCase())).size === sheets.length,
    )
    .refine(
      (sheets) => sheets.reduce((sum, s) => sum + s.rows.reduce((n, r) => n + r.length, 0), 0) <= 10000,
    ),
})
const deck = z.strictObject({
  name: filename.regex(/\.pptx$/i),
  slides: z
    .array(
      z.strictObject({
        title: line(80),
        points: z.array(line(140)).min(1).max(6),
      }),
    )
    .min(1)
    .max(40),
})

const position = z.number().min(0).max(2048)
const size = z.number().positive().max(2048)
const color = z.string().regex(/^#[\da-f]{6}$/i)
const point = { x: position, y: position, color }
const shape = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('rect'), ...point, width: size, height: size }),
  z.strictObject({ type: z.literal('circle'), ...point, radius: size }),
  z.strictObject({
    type: z.literal('line'),
    ...point,
    x2: position,
    y2: position,
    width: size.max(100),
  }),
  z.strictObject({ type: z.literal('text'), ...point, text: line(160), size: size.min(6).max(200) }),
])
const dimension = z.int().min(64).max(2048)
const drawing = z
  .strictObject({
    name: filename.regex(/\.png$/i),
    width: dimension,
    height: dimension,
    background: color.optional(),
    shapes: z.array(shape).min(1).max(500),
  })
  .refine(({ shapes, width, height }) =>
    shapes.every(
      (s) => s.x <= width && s.y <= height && (s.type !== 'line' || (s.x2 <= width && s.y2 <= height)),
    ),
  )
const chart = z.strictObject({
  name: filename.regex(/\.png$/i),
  chart: z
    .strictObject({
      type: z.enum(['bar', 'line']),
      title: line(80),
      labels: z.array(line(24)).min(2).max(20),
      values: z.array(z.number().min(-1e15).max(1e15)).min(2).max(20),
      unit: line(12).optional(),
    })
    .refine((c) => c.values.length === c.labels.length),
})
const generated = z.union([document, workbook, deck, chart, drawing])
// Bound each specification before validating its nested arrays. The wire's
// eight files still fit the existing 8 MiB WebSocket frame including escapes.
export const generatedFile = z
  .custom<z.input<typeof generated>>((s) => !!s && JSON.stringify(s).length <= 66000)
  .pipe(generated)
export const answerFile = z.union([textAnswerFile, generatedFile])
export type AnswerFile = z.infer<typeof answerFile>
