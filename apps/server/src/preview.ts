import { parse as parseDocument, type DefaultTreeAdapterTypes } from 'parse5'
import { execFile } from 'node:child_process'
import { extname, basename } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { parse } from 'csv-parse/sync'
import sanitize from 'sanitize-html'
import { z } from 'zod'
import {
  downloadLimit,
  fingerprint,
  mediaLimit,
  textLimit,
  type FilePreview,
  type FileRef,
  type OfficeAnchor,
} from '@linker/contracts'
import { ApiError, check, hash, member } from './db.ts'
import { generatedOutline, officePdf, sheetPreview, sheetText } from './office.ts'
import { safeImage, audioSignature, previewAudio } from './preview-media.ts'
import { P, projectId } from './projects.ts'
import { authorized, Files, queryRef, sources } from './sources.ts'

export { evictUpload } from './office.ts'

const formats: Record<string, [FilePreview['format'], string]> = {
  '.md': ['markdown', 'text/markdown'],
  '.markdown': ['markdown', 'text/markdown'],
  '.tex': ['latex', 'application/x-tex'],
  '.html': ['html', 'text/html'],
  '.htm': ['html', 'text/html'],
  '.csv': ['csv', 'text/csv'],
  '.tsv': ['csv', 'text/tab-separated-values'],
  '.pdf': ['pdf', 'application/pdf'],
  '.docx': ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  '.pptx': ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  '.xlsx': ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  '.doc': ['binary', 'application/msword'],
  '.xls': ['binary', 'application/vnd.ms-excel'],
  '.ppt': ['binary', 'application/vnd.ms-powerpoint'],
  '.wav': ['audio', 'audio/wav'],
  '.mp3': ['audio', 'audio/mpeg'],
  '.ogg': ['audio', 'audio/ogg'],
  '.opus': ['audio', 'audio/ogg'],
  '.m4a': ['audio', 'audio/mp4'],
  '.aac': ['audio', 'audio/aac'],
  '.flac': ['audio', 'audio/flac'],
  '.mp4': ['video', 'video/mp4'],
  '.m4v': ['video', 'video/mp4'],
  '.mov': ['video', 'video/quicktime'],
  '.webm': ['video', 'video/webm'],
  '.avi': ['video', 'video/x-msvideo'],
  '.mkv': ['video', 'video/x-matroska'],
  '.mpg': ['video', 'video/mpeg'],
  '.mpeg': ['video', 'video/mpeg'],
  '.svg': ['image', 'image/svg+xml'],
  '.jpg': ['image', 'image/jpeg'],
  '.jpeg': ['image', 'image/jpeg'],
  '.png': ['image', 'image/png'],
  '.webp': ['image', 'image/webp'],
  '.gif': ['image', 'image/gif'],
  '.json': ['code', 'application/json'],
  '.js': ['code', 'text/javascript'],
  '.css': ['code', 'text/css'],
  '.xml': ['code', 'application/xml'],
}
export function format(path: string): [FilePreview['format'], string] {
  return formats[extname(path).toLowerCase()] ?? ['code', 'text/plain']
}
function pdf(command: 'pdfinfo' | 'pdftoppm' | 'pdftotext', bytes: Buffer, args: string[]) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      command,
      [...args, '-', ...(command === 'pdftotext' ? ['-'] : [])],
      {
        timeout: 10000,
        killSignal: 'SIGKILL',
        maxBuffer: 12 * 1024 * 1024,
        encoding: 'buffer',
        env: { PATH: process.env.PATH, LC_ALL: 'C', HOME: '/nonexistent' },
      },
      (e, out) => {
        if (!e) resolve(out)
        else
          reject(
            new ApiError(e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too_large' : 'unavailable'),
          )
      },
    )
    child.stdin?.on('error', () => {}).end(bytes)
  })
}
async function checkPdfPage(bytes: Buffer, page: number) {
  const pages = Number((await pdf('pdfinfo', bytes, [])).toString().match(/^Pages:\s+(\d+)/m)?.[1])
  check(page > 0 && page <= pages)
  return pages
}

// A preview request can omit the revision or digest until the file is loaded.
// Canonicalize the resolved identity so annotating a page sees the same conversion.
export function filePreviewScope(project: string, ref: FileRef) {
  return JSON.stringify([
    project,
    ref.source_type,
    ref.source_ref,
    ref.binding_id,
    ref.commit_sha,
    ref.file_path,
    ref.content_sha256,
  ])
}

// Resolve a location against the same visible grid or converted pages used by
// the reader. Only the value of the selected cell may leave this helper.
export async function checkOfficeAnchor(
  path: string,
  bytes: Buffer | undefined,
  anchor: OfficeAnchor,
  scope: string,
): Promise<string | undefined> {
  check(format(path)[0] === anchor.type)
  check(bytes && bytes.length <= mediaLimit, 'too_large')
  const { page } = anchor
  if (anchor.type !== 'xlsx') {
    const pages = await checkPdfPage(await officePdf(anchor.type, bytes, scope), page)
    check(pages <= 500, 'too_large')
    return
  }
  const grid = await sheetPreview(bytes, page)
  check(grid.page === page && grid.sheets?.[page - 1] === anchor.sheet)
  const match = /^([A-Z]+)([0-9]+)$/.exec(anchor.cell)
  check(match)
  const row = (grid.row_numbers?.indexOf(Number(match[2])) ?? -1) + 1
  const column = (grid.column_letters?.indexOf(match[1]) ?? -1) + 1
  check(row > 0 && column > 0)
  for (const area of grid.merges ?? []) {
    if (
      row >= area.row &&
      row < area.row + area.rows &&
      column >= area.column &&
      column < area.column + area.columns
    )
      check(row === area.row && column === area.column)
  }
  return grid.uncached.includes(anchor.cell) ? undefined : grid.rows?.[row - 1]?.[column - 1]
}
export async function pdfPageText(bytes: Buffer, page: number) {
  const pages = await checkPdfPage(bytes, page)
  const raw = await pdf('pdftotext', bytes, [
    '-enc',
    'UTF-8',
    '-f',
    String(page),
    '-l',
    String(page),
    '-nopgbrk',
  ])
  return { pages, page, text: raw.toString('utf8') }
}
async function renderPage(bytes: Buffer, page: number, office = false, sheets?: number) {
  const pages = await checkPdfPage(bytes, page)
  if (office) check(pages <= 500, 'too_large')
  if (sheets !== undefined) check(pages === sheets)
  const image = await pdf('pdftoppm', bytes, [
    '-f',
    String(page),
    '-singlefile',
    '-scale-to',
    '1440',
    '-png',
  ])
  check(image.toString('hex', 0, 8) === '89504e470d0a1a0a')
  return { page, pages, image }
}

async function pageImage(bytes: Buffer, page: number, office = false, sheets?: number) {
  const rendered = await renderPage(bytes, page, office, sheets)
  return {
    page,
    pages: rendered.pages,
    image: 'data:image/png;base64,' + rendered.image.toString('base64'),
  }
}

function decodeText(bytes: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  check(!/[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/.test(text))
  return text
}

function officeFailure(error: unknown) {
  if (error instanceof ApiError && error.code === 'too_large')
    return '解压后的文件、页数或转换结果超过安全上限。'
  if (error instanceof ApiError && error.code === 'invalid')
    return '无法读取此页，请检查文件格式、加密、宏、外部引用或页码。'
  return '静态预览暂不可用，请重试或联系管理员检查 Python、LibreOffice、Poppler 与转换隔离环境。'
}

type PreviewRequest = {
  ref: FileRef
  generated?: boolean
  bytes?: Buffer
  size: number
  digest: string
  page: number
  allowDownload: boolean
  scope: string
} & ({ discussion: true; scripts?: never } | { discussion?: false; scripts: boolean })

async function preview(request: PreviewRequest): Promise<FilePreview> {
  const { ref, bytes, size, digest, page, allowDownload, scope, discussion, scripts } = request
  const [kind, mime] = format(ref.file_path)
  const sourceOnly = discussion && kind === 'html'
  const text = ['code', 'html', 'markdown', 'latex', 'csv'].includes(kind)
  const out: FilePreview = {
    ...ref,
    format: sourceOnly ? 'code' : kind,
    mime: sourceOnly ? 'text/plain' : mime,
    size,
    content_sha256: digest,
    allow_download: allowDownload && size <= downloadLimit,
    allow_html_scripts: scripts ?? false,
    too_large: !bytes || size > (text ? textLimit : mediaLimit),
  }
  if (out.too_large || !bytes || kind === 'video' || kind === 'binary') return out
  if (kind === 'audio') {
    if (!audioSignature(bytes, mime)) out.preview_error = '无法识别音频格式，请检查文件内容和扩展名。'
    else {
      try {
        out.audio = await previewAudio(bytes, mime, out.allow_download)
        if (!out.allow_download) out.preview_notice = '音频预览为单声道试听版。'
      } catch {
        out.preview_error = '无法生成试听版，请检查音频格式或联系管理员检查 FFmpeg。'
      }
    }
  } else if (kind === 'image') {
    try {
      out.image = await safeImage(bytes, mime, out.allow_download)
      if (!out.allow_download && ['image/gif', 'image/webp'].includes(mime))
        out.preview_notice = '当前为静态预览，动图仅显示首帧。'
    } catch {
      out.preview_error =
        mime === 'image/svg+xml'
          ? '无法生成 SVG 静态预览，请检查文件或联系管理员检查 rsvg-convert。'
          : out.allow_download
            ? '图片格式无效或解码尺寸过大。'
            : '无法生成图片预览，请检查图片格式、尺寸或联系管理员检查 FFmpeg。'
    }
  } else if (kind === 'pdf') {
    try {
      Object.assign(out, await pageImage(bytes, page))
    } catch {
      out.preview_error = '无法读取该 PDF 页，请核对页码、加密状态和服务器的 Poppler 安装。'
    }
  } else if (kind === 'docx' || kind === 'pptx') {
    try {
      Object.assign(out, await pageImage(await officePdf(kind, bytes, scope), page, true))
    } catch (error) {
      if (request.generated && error instanceof ApiError && error.code === 'unavailable') {
        const content = await generatedOutline(kind, bytes).catch(() => undefined)
        if (content) {
          out.content = content
          out.preview_notice = '当前显示原件正文。页面预览恢复后可按页批注。'
        }
      }
      if (!out.content) out.preview_error = officeFailure(error)
    }
  } else if (kind === 'xlsx') {
    try {
      const { graphics, uncached, ...sheet } = await sheetPreview(bytes, page)
      Object.assign(out, sheet)
      if (graphics) {
        try {
          const rendered = await officePdf(kind, bytes, scope)
          out.image = (await pageImage(rendered, page, true, sheet.pages)).image
        } catch {
          out.preview_notice = (out.preview_notice ?? '') + '此表含图片或图表，当前仅展示单元格。'
        }
      }
    } catch (error) {
      out.preview_error = officeFailure(error)
    }
  } else {
    try {
      out.content = decodeText(bytes)
    } catch {
      return { ...out, format: 'binary', mime: 'application/octet-stream' }
    }
    if (out.format === 'html') out.rendered_text = reportText(out.content)
    if (kind === 'csv') {
      try {
        let rows = 0
        let columns = 0
        out.rows = parse(out.content, {
          bom: true,
          delimiter: mime === 'text/tab-separated-values' ? '\t' : ',',
          relax_column_count: true,
          on_record: (row: string[]) => {
            columns = Math.max(columns, row.length)
            return ++rows <= 200 ? row.slice(0, 200) : null
          },
        })
        out.total_rows = rows
        out.total_columns = columns
        out.truncated = rows > 200 || columns > 200
      } catch {
        out.preview_error = 'CSV 格式错误，可切换至源码检查引号和分隔符。'
      }
    }
  }
  return out
}

// A discussion card is never an address in a project file source. The caller
// authorizes its parent object before reading bytes and rechecks after rendering.
export async function previewUpload(
  name: string,
  bytes: Buffer,
  sha256: string,
  page: number,
  allowDownload: boolean,
  attachmentId?: string,
): Promise<FilePreview> {
  check(Number.isSafeInteger(page) && page > 0)
  check(hash(bytes) === sha256, 'file_changed')
  return preview({
    ref: { source_type: 'space', source_ref: 'discussion', file_path: name },
    bytes,
    size: bytes.length,
    digest: sha256,
    page,
    allowDownload,
    scope: 'discussion:' + (attachmentId ?? crypto.randomUUID()),
    discussion: true,
  })
}

async function extractPages(bytes: Buffer) {
  const count = await checkPdfPage(bytes, 1)
  check(count <= 500, 'too_large')
  const raw = await pdf('pdftotext', bytes, ['-enc', 'UTF-8'])
  const pages = decodeText(raw).split('\f')
  if (pages.at(-1) === '') pages.pop()
  // A scan or a page without extractable text needs a separate visual grant.
  check(pages.length === count && pages.every((page) => page.trim()))
  return pages.map((page, i) => '〔第 ' + (i + 1) + ' 页〕\n' + page.trim()).join('\n\n')
}

// A visual grant is for one page, independent of the text-extraction path.
export async function extractUploadPage(name: string, bytes: Buffer, page: number): Promise<Buffer> {
  check(bytes.length <= mediaLimit, 'too_large')
  check(Number.isSafeInteger(page) && page > 0 && page <= 500)
  const [kind] = format(name)
  check(kind === 'pdf' || kind === 'docx' || kind === 'pptx')
  try {
    const document = kind === 'pdf' ? bytes : await officePdf(kind, bytes)
    const { image } = await renderPage(document, page, kind !== 'pdf')
    check(image.length <= mediaLimit, 'too_large')
    return image
  } catch (error) {
    if (error instanceof ApiError && error.code === 'too_large') throw error
    throw new ApiError('invalid')
  }
}

// Only the explicitly authorized model-input path may call this. Never send a
// preview grid, a first-page excerpt, or a successful empty extraction.
export async function extractUpload(name: string, bytes: Buffer): Promise<string> {
  check(bytes.length <= mediaLimit, 'too_large')
  const [kind] = format(name)
  try {
    let text: string
    if (kind === 'pdf') text = await extractPages(bytes)
    else if (kind === 'docx' || kind === 'pptx') text = await extractPages(await officePdf(kind, bytes))
    else if (kind === 'xlsx') text = await sheetText(bytes)
    else {
      check(['code', 'html', 'markdown', 'latex', 'csv'].includes(kind))
      text = decodeText(bytes)
    }
    check(text.trim())
    check(text.length <= 12000, 'too_large')
    return text
  } catch (error) {
    if (error instanceof ApiError && error.code === 'too_large') throw error
    throw new ApiError('invalid')
  }
}

// The parent creates a new port for each document. No credential or mutation channel.
const bridge = String.raw`<style>
::highlight(discussion){background:#ffe493;color:#30251c}
::highlight(discussion-green){background:#a7f3d0;color:#123627}
::highlight(discussion-blue){background:#bfdbfe;color:#172f48}
</style>
<script>
addEventListener('message',function start(e){
  if(e.source!==parent||e.data!=='selection'||e.ports.length!==1)return;
  removeEventListener('message',start);
  const port=e.ports[0];
  const text=()=>document.body.textContent;
  let previous, revision=0, snapshot, pending=false;
  function changed(){
    pending=false;
    const value=text();
    if(value===snapshot)return;
    snapshot=value;
    if(CSS.highlights)for(const name of ['discussion','discussion-blue','discussion-green'])CSS.highlights.delete(name);
    port.postMessage({type:'render',revision:++revision,text:value.length<=2097152?value:''});
  }
  const observer=new MutationObserver(()=>{
    if(!pending){pending=true;requestAnimationFrame(changed)}
  });
  observer.observe(document.documentElement,{childList:true,subtree:true,characterData:true});
  changed();
  port.onmessage=({data})=>{
    if(!CSS.highlights||!Array.isArray(data?.marks)||data.revision!==revision)return;
    if(text()!==snapshot){changed();return}
    const ranges={yellow:[],blue:[],green:[]};
    let selected;
    for(const {start,end,color,focus} of data.marks){
      const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
      const range=new Range();let at=0,found=false;
      while(walker.nextNode()){
        const node=walker.currentNode,next=at+node.length;
        if(!found&&start>=at&&start<next){range.setStart(node,start-at);found=true}
        if(found&&end<=next){
          range.setEnd(node,end-at);
          ranges[color==='green'||color==='blue'?color:'yellow'].push(range);
          if(focus){
            selected=start;
            if(previous!==start)range.startContainer.parentElement?.scrollIntoView({block:'nearest'});
          }
          break
        }
        at=next;
      }
    }
    previous=selected;
    CSS.highlights.set('discussion',new Highlight(...ranges.yellow));
    CSS.highlights.set('discussion-blue',new Highlight(...ranges.blue));
    CSS.highlights.set('discussion-green',new Highlight(...ranges.green));
  };
});
</script>`
const staticReport = (html: string) =>
  sanitize(html, {
    allowedTags: [
      ...sanitize.defaults.allowedTags,
      'html',
      'head',
      'body',
      'img',
      'style',
      'details',
      'summary',
      'button',
      'figure',
      'figcaption',
    ],
    allowVulnerableTags: true,
    allowedAttributes: {
      '*': ['id', 'class', 'style', 'title', 'lang', 'dir', 'colspan', 'rowspan', 'open'],
      img: ['src', 'alt', 'width', 'height'],
    },
    allowedSchemes: ['data'],
    allowProtocolRelative: false,
    transformTags: {
      img: (_, attrs) => ({
        tagName: 'img',
        attribs: { ...attrs, src: attrs.src?.startsWith('data:image/') ? attrs.src : '' },
      }),
    },
  })
// Use the same static text for annotations regardless of the interactive preview setting.
function reportText(html: string) {
  const doc = parseDocument(html)
  const root = doc.childNodes.find((node) => node.nodeName === 'html') as
    DefaultTreeAdapterTypes.Element | undefined
  const body = root?.childNodes.find((node) => node.nodeName === 'body')
  if (!body) return ''
  const queue: DefaultTreeAdapterTypes.Node[] = [body]
  const result: string[] = []
  while (queue.length) {
    const node = queue.pop()!
    if (['style', 'script', 'template', 'noscript'].includes(node.nodeName)) continue
    if (
      'attrs' in node &&
      node.attrs.some((a) => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value === 'true'))
    )
      continue
    if (/^(?:br|p|li|div|section|article|tr|h[1-6])$/.test(node.nodeName) && result.length)
      result.push('\n')
    if (/^(?:th|td)$/.test(node.nodeName)) result.push('\t')
    if ('value' in node && node.nodeName === '#text') result.push(node.value)
    if ('childNodes' in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--) queue.push(node.childNodes[i])
  }
  return result.join('')
}
export function previewRoutes(app: FastifyInstance, files: Files) {
  const { c } = files
  const frame = '/api/v1/preview/:projectId'
  for (const path of [P + '/files/content', P + '/files/download', frame]) {
    app.get(path, async (req, res) => {
      const p = projectId(req)
      await member(c.pool, req.actor, p)
      if (path === frame) check(req.headers['sec-fetch-dest'] !== 'document', 'forbidden')
      const ref = queryRef(req.query)
      const q = z
        .object({ page: z.coerce.number().int().positive().default(1), sha256: fingerprint.optional() })
        .parse(req.query)
      const download = path.endsWith('/download')
      const view = await files.load(p, req.actor, ref, download ? 'download' : 'read')
      const { result, index } = view
      const generatedName = view.ref.source_type === 'delivery' ? result.generatedName : undefined
      if (q.sha256) check(q.sha256 === result.content_sha256, 'file_changed')
      if (download) {
        check(result.bytes, 'too_large')
        const name = encodeURIComponent(generatedName ?? basename(ref.file_path)).replaceAll("'", '%27')
        return res
          .type('application/octet-stream')
          .header('Content-Disposition', "attachment; filename*=UTF-8''" + name)
          .header('Content-Security-Policy', "default-src 'none'; sandbox")
          .send(result.bytes)
      }
      if (path === frame) check(format(ref.file_path)[0] === 'html', 'forbidden')
      const out = await preview({
        ref: view.ref,
        generated: !!generatedName,
        bytes: result.bytes,
        size: result.size!,
        digest: result.content_sha256!,
        page: q.page,
        allowDownload: view.source.allow_download,
        scripts: index.allow_html_scripts,
        scope: filePreviewScope(p, view.ref),
      })
      if (['pdf', 'docx', 'pptx', 'xlsx', 'image', 'audio'].includes(out.format)) {
        // A response prepared with original-file access must be discarded if
        // that grant changed while the media or document was being rendered.
        const live = authorized(
          (await sources(c, c.pool, p, req.actor)).index,
          view.ref,
          out.allow_download,
        )
        check(live.online && live.auth_version === view.source.auth_version, 'forbidden')
        if (view.ref.source_type === 'space')
          check(
            (
              await c.pool.query(
                'SELECT FROM space_files WHERE project_id=$1 AND space_id=$2 AND file_path=$3 AND content_sha256=$4 AND withdrawn_at IS NULL',
                [p, view.ref.source_ref, view.ref.file_path, out.content_sha256],
              )
            ).rowCount,
            'not_found',
          )
      }
      if (path !== frame) return out
      check(out.format === 'html' && out.content !== undefined, 'forbidden')
      const scripts = index.allow_html_scripts
      const policy = [
        "default-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'self'",
        "form-action 'none'",
        "connect-src 'none'",
        "style-src 'unsafe-inline'",
        'img-src data:',
        "frame-src 'none'",
        "object-src 'none'",
        "worker-src 'none'",
        scripts ? "script-src 'unsafe-inline'" : "script-src 'none'",
        scripts ? 'sandbox allow-scripts' : 'sandbox',
      ].join('; ')
      const html = scripts ? bridge + out.content : staticReport(out.content)
      return res
        .type('text/html; charset=utf-8')
        .header('Content-Security-Policy', policy)
        .header('X-DNS-Prefetch-Control', 'off')
        .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
        .send(
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{overflow-wrap:anywhere}img{max-width:100%}</style>' +
            html,
        )
    })
  }
}
