// Node 24 standalone worker. Input is the validated, non-text subset of a
// single answer. Only primitives cross into the libraries' text/data APIs.
import { text } from 'node:stream/consumers'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mediaLimit } from '@linker/contracts/file-limits'
import type { AnswerFile } from '@linker/contracts'
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx'
import writeExcelFile, { type Cell } from 'write-excel-file/node'
import PptxGenJS from 'pptxgenjs'
import { createCanvas, GlobalFonts, PDFDocument } from '@napi-rs/canvas'

type Spec = Exclude<AnswerFile, { content: string }>
type Article = Extract<Spec, { sections: unknown }>
const ink = '18354B',
  accent = '08766C'
const font = 'Microsoft YaHei'
const face = 'Arial, "Liberation Sans", LinkerSC, "Noto Sans CJK SC", "Microsoft YaHei", sans-serif'

// Use identical glyphs and Unicode mappings for CJK text on every host.
// Fontsource ships one WOFF2 shard per Unicode range. This path is fixed by
// the dependency lock, never by the file/answer or an external font service.
function loadFonts() {
  const fonts = fileURLToPath(
    new URL('./files/', import.meta.resolve('@fontsource-variable/noto-sans-sc')),
  )
  for (const name of readdirSync(fonts)) {
    if (name.endsWith('.woff2') && !GlobalFonts.registerFromPath(join(fonts, name), 'LinkerSC'))
      throw Error('Missing bundled font')
  }
}

function word(article: Article) {
  function paragraph(text: string, kind: 'title' | 'heading' | 'body') {
    const body = kind === 'body',
      title = kind === 'title'
    return new Paragraph({
      heading: body ? undefined : title ? HeadingLevel.TITLE : HeadingLevel.HEADING_1,
      keepNext: !body,
      spacing: { before: kind === 'heading' ? 240 : 0, after: title ? 300 : 140, line: 340 },
      children: [
        new TextRun({
          text,
          font: { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: font },
          bold: !body,
          color: kind === 'heading' ? accent : ink,
          size: title ? 42 : body ? 22 : 29,
        }),
      ],
    })
  }
  const children = [paragraph(article.title, 'title')]
  for (const section of article.sections) {
    if (section.heading) children.push(paragraph(section.heading, 'heading'))
    const lines = section.text.split(/\r\n?|\n/)
    if (lines.length + children.length > 2000) throw new TooLarge()
    for (const part of lines) children.push(paragraph(part, 'body'))
  }
  return Packer.toBuffer(
    new Document({
      creator: 'Agent Linker',
      title: article.title,
      sections: [{ children }],
    }),
  )
}

// write-excel-file emits direct cell formats but no named style. Register the
// built-in Normal style around cellXfs in schema order, preserving its indices.
function withNormalStyle(xml: string) {
  if (xml.includes('<cellStyles')) return xml
  const base =
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  const named = '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  return xml
    .replace('<cellXfs', (xml.includes('<cellStyleXfs') ? '' : base) + '<cellXfs')
    .replace('</cellXfs>', '</cellXfs>' + named)
}

function excel({ sheets }: Extract<Spec, { sheets: unknown }>) {
  return writeExcelFile(
    sheets.map(({ name, rows }) => {
      const widths: number[] = []
      const data = rows.map((row, i) =>
        row.map((value, j): Cell => {
          const width = String(value ?? '').replace(/[^\x00-\xff]/g, 'xx').length
          widths[j] = Math.max(widths[j] ?? 12, Math.min(60, width + 4))
          if (value === null) return null
          const style =
            i === 0
              ? {
                  fontWeight: 'bold' as const,
                  textColor: '#FFFFFF',
                  backgroundColor: '#' + ink,
                  height: 24,
                }
              : { backgroundColor: i % 2 ? '#FFFFFF' : '#EFF6F6', textColor: '#' + ink }
          // Only a primitive string, number or boolean, never a formula or URL.
          if (typeof value === 'string') return { value, type: String, ...style, wrap: true }
          if (typeof value === 'number') return { value, type: Number, ...style }
          return { value, type: Boolean, ...style }
        }),
      )
      return { sheet: name, data, columns: widths.map((width) => ({ width })), stickyRowsCount: 1 }
    }),
    { features: [{ files: { transform: { 'xl/styles.xml': { transform: withNormalStyle } } } }] },
  ).toBuffer()
}

async function presentation({ slides }: Extract<Spec, { slides: unknown }>) {
  const ppt = new PptxGenJS()
  ppt.layout = 'LAYOUT_WIDE'
  ppt.author = 'Agent Linker'
  ppt.company = 'Agent Linker'
  ppt.theme = { headFontFace: font, bodyFontFace: font }
  const base = {
    fontFace: font,
    margin: 0,
    color: ink,
    lang: 'zh-CN',
    valign: 'middle' as const,
    fit: 'shrink' as const,
  }
  for (const [i, item] of slides.entries()) {
    const page = ppt.addSlide()
    page.background = { color: 'FAFCFD' }
    page.addShape(ppt.ShapeType.rect, {
      x: 0,
      y: 0,
      w: 0.18,
      h: 7.5,
      fill: { color: accent },
      line: { transparency: 100 },
    })
    page.addText(item.title, {
      ...base,
      x: 0.84,
      y: 0.36,
      w: 11.55,
      h: 1.15,
      fontSize: item.title.length > 50 ? 20 : 29,
      bold: true,
    })
    page.addShape(ppt.ShapeType.line, {
      x: 0.84,
      y: 1.68,
      w: 11.6,
      h: 0,
      line: { color: 'C7DAD8', width: 1 },
    })
    const step = Math.min(1.32, 4.9 / item.points.length)
    for (const [n, point] of item.points.entries()) {
      const y = 1.94 + n * step
      page.addText(String(n + 1).padStart(2, '0'), {
        ...base,
        x: 0.84,
        y,
        w: 0.6,
        h: step - 0.08,
        color: accent,
        bold: true,
        fontSize: 16,
      })
      const fontSize = Math.min(22, Math.floor(Math.sqrt((39000 * step) / point.length)))
      page.addText(point, { ...base, x: 1.57, y, w: 10.79, h: step - 0.08, fontSize })
    }
    page.addText(i + 1 + ' / ' + slides.length, {
      ...base,
      x: 10.4,
      y: 7.02,
      w: 2,
      h: 0.24,
      align: 'right',
      fontSize: 11,
      color: '607688',
    })
  }
  const data = await ppt.write({ outputType: 'nodebuffer', compression: true })
  if (!Buffer.isBuffer(data)) throw Error()
  return data
}

class TooLarge extends Error {}

function pdf(article: Article) {
  const doc = new PDFDocument({ title: article.title, creator: 'Agent Linker' })
  let pages = 0,
    y = 0
  function page() {
    if (++pages > 200) throw new TooLarge()
    const ctx = doc.beginPage(595, 842)
    ctx.fillStyle = '#' + accent
    ctx.fillRect(48, 38, 45, 4)
    ctx.font = '10px ' + face
    ctx.fillStyle = '#506777'
    ctx.fillText(String(pages), 522, 805)
    y = 70
    return ctx
  }
  let ctx = page()
  const widths = new Map<string, number>()
  function paragraph(text: string, size: number, color: string) {
    const font = size + 'px ' + face
    ctx.font = font
    const step = Math.ceil(size * 1.56)
    let line = '',
      width = 0
    const flush = () => {
      if (y + step + (size > 12 ? 20 : 0) > 778) {
        doc.endPage()
        ctx = page()
        ctx.font = font
      }
      ctx.fillStyle = '#' + color
      if (line) ctx.fillText(line, 48, y + size, 499)
      y += step
      line = ''
      width = 0
    }
    // Keep ordinary words together while allowing CJK and long identifiers
    // to wrap without truncation. Cache glyph widths for long reports.
    for (const token of text.replaceAll('\t', '    ').match(/[A-Za-z0-9_]{1,20}|./gu) ?? []) {
      const key = size + ':' + token
      let w = widths.get(key)
      if (w === undefined) {
        w = ctx.measureText(token).width
        widths.set(key, w)
      }
      if (width + w > 497) flush()
      width += w
      line += token
    }
    flush()
    y += size > 12 ? 10 : 5
  }
  paragraph(article.title, 22, ink)
  for (const { heading, text } of article.sections) {
    if (heading) {
      y += 10
      paragraph(heading, 15, accent)
    }
    for (const part of text.split(/\r\n?|\n/)) paragraph(part, 12, ink)
  }
  doc.endPage()
  return doc.close()
}

function drawing({ width, height, background, shapes }: Extract<Spec, { shapes: unknown }>) {
  const canvas = createCanvas(width, height),
    ctx = canvas.getContext('2d')
  ctx.fillStyle = background ?? '#FFFFFF'
  ctx.fillRect(0, 0, width, height)
  for (const s of shapes) {
    ctx.fillStyle = s.color
    if (s.type === 'rect') ctx.fillRect(s.x, s.y, s.width, s.height)
    if (s.type === 'circle') {
      ctx.beginPath()
      ctx.arc(s.x, s.y, s.radius, 0, 2 * Math.PI)
      ctx.fill()
    }
    if (s.type === 'line') {
      ctx.beginPath()
      ctx.strokeStyle = s.color
      ctx.lineWidth = s.width
      ctx.moveTo(s.x, s.y)
      ctx.lineTo(s.x2, s.y2)
      ctx.stroke()
    }
    if (s.type === 'text') {
      ctx.font = s.size + 'px ' + face
      ctx.textBaseline = 'top'
      ctx.fillText(s.text, s.x, s.y)
    }
  }
  return canvas.toBuffer('image/png')
}

function plot({ chart }: Extract<Spec, { chart: unknown }>) {
  const { labels, values, type, title, unit } = chart
  const width = Math.max(1200, labels.length * 100)
  const canvas = createCanvas(width, 720),
    ctx = canvas.getContext('2d')
  ctx.fillStyle = '#FFFFFF'
  ctx.fillRect(0, 0, width, 720)
  ctx.fillStyle = '#' + ink
  ctx.font = 'bold 36px ' + face
  ctx.fillText(title + (unit ? ' (' + unit + ')' : ''), 52, 67, width - 104)
  const rawMin = Math.min(...values, 0)
  const rawMax = Math.max(...values, 0)
  const stepSize = (rawMax - rawMin) / 4 || 1
  const magnitude = 10 ** Math.floor(Math.log10(stepSize)) || 1
  const tick = [1, 2, 2.5, 5, 10].map((n) => n * magnitude).find((n) => n >= stepSize) ?? stepSize
  const min = Math.floor(rawMin / tick) * tick
  const max = Math.ceil(rawMax / tick) * tick
  const range = max - min || 1
  const step = (width - 176) / labels.length
  const x = (i: number) => 126 + step * (i + 0.5)
  const y = (value: number) => 570 - ((value - min) / range) * 415
  ctx.font = '19px ' + face
  ctx.textAlign = 'right'
  const intervals = Math.round(range / tick)
  for (let i = 0; i <= intervals; i++) {
    const v = (Math.round(min / tick) + i) * tick
    ctx.fillStyle = '#E3ECEC'
    ctx.fillRect(126, y(v), width - 176, 1)
    ctx.fillStyle = '#526777'
    ctx.fillText(String(Number(v.toPrecision(4))), 108, y(v) + 6, 86)
  }
  ctx.fillStyle = '#8FA6B0'
  ctx.fillRect(126, y(0), width - 176, 2)
  if (type === 'line') {
    ctx.beginPath()
    ctx.strokeStyle = '#' + accent
    ctx.lineWidth = 4
    values.forEach((v, i) => ctx.lineTo(x(i), y(v)))
    ctx.stroke()
  }
  ctx.textAlign = 'center'
  for (const [i, v] of values.entries()) {
    ctx.fillStyle = '#' + accent
    if (type === 'bar') {
      const w = Math.min(step * 0.55, 142)
      ctx.fillRect(x(i) - w / 2, y(0), w, y(v) - y(0))
    } else {
      ctx.beginPath()
      ctx.arc(x(i), y(v), 7, 0, 2 * Math.PI)
      ctx.fill()
    }
    ctx.fillStyle = '#' + ink
    ctx.font = 'bold 21px ' + face
    ctx.fillText(String(v), x(i), y(v) + (v < 0 ? 34 : -18), step - 10)
    ctx.font = '20px ' + face
    ctx.fillText(labels[i], x(i), 654, step - 8)
  }
  return canvas.toBuffer('image/png')
}

async function render(file: Spec) {
  if ('sections' in file) return /\.pdf$/i.test(file.name) ? pdf(file) : word(file)
  if ('sheets' in file) return excel(file)
  if ('slides' in file) return presentation(file)
  if ('chart' in file) return plot(file)
  return drawing(file)
}

try {
  const files: Spec[] = JSON.parse(await text(process.stdin))
  if (files.some((f) => /\.(png|pdf)$/i.test(f.name))) loadFonts()
  const result: string[] = []
  let total = 0
  for (const file of files) {
    const bytes = await render(file)
    total += bytes.length
    if (bytes.length > mediaLimit || total > 2 * mediaLimit) throw new TooLarge()
    result.push(bytes.toString('base64'))
  }
  process.stdout.write(JSON.stringify(result))
} catch (e) {
  process.exitCode = e instanceof TooLarge ? 3 : 2
}
