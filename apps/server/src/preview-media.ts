import { execFile } from 'node:child_process'
import { ApiError, check } from './db.ts'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { mediaLimit, type Rect } from '@linker/contracts'

function matches(bytes: Buffer, marker: string, offset = 0) {
  return bytes.toString('latin1', offset, offset + marker.length) === marker
}

export function audioSignature(bytes: Buffer, mime: string) {
  if (mime === 'audio/wav') return matches(bytes, 'RIFF') && matches(bytes, 'WAVE', 8)
  if (mime === 'audio/ogg') return matches(bytes, 'OggS')
  if (mime === 'audio/mp4') return matches(bytes, 'ftyp', 4)
  if (mime === 'audio/flac') return matches(bytes, 'fLaC')
  if (mime === 'audio/aac' || mime === 'audio/mpeg')
    return matches(bytes, 'ID3') || (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0)
  return false
}

function dimensions(bytes: Buffer, mime: string) {
  if (mime === 'image/png' && matches(bytes, '\x89PNG\r\n\x1a\n') && matches(bytes, 'IHDR', 12))
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
  if (mime === 'image/gif' && (matches(bytes, 'GIF87a') || matches(bytes, 'GIF89a')))
    return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)]
  if (mime === 'image/webp' && matches(bytes, 'RIFF') && matches(bytes, 'WEBP', 8)) {
    if (matches(bytes, 'VP8X', 12)) return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)]
    if (matches(bytes, 'VP8L', 12)) {
      const packed = bytes.readUInt32LE(21)
      return [1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff)]
    }
    if (matches(bytes, 'VP8 ', 12))
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
  }
  if (mime === 'image/jpeg' && matches(bytes, '\xff\xd8')) {
    let at = 2
    while (at < bytes.length && bytes[at] === 0xff) {
      while (bytes[at] === 0xff) at++
      const marker = bytes[at++]
      if (marker === 0xda || marker === 0xd9) break
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return [bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3)]
      const length = bytes.readUInt16BE(at)
      check(length >= 2)
      at += length
    }
  }
  throw new Error('Invalid image header')
}

export function checkImageDimensions(bytes: Buffer, mime: string) {
  const [width, height] = dimensions(bytes, mime)
  check(width && height && width <= 32768 && height <= 32768 && width * height <= 40000000)
}

// Crop coordinates describe a single still frame. Animated files keep the
// existing read-only first-frame preview, with no implicit frame selection.
function still(bytes: Buffer, type: string) {
  if (type === 'image/webp') return !matches(bytes, 'VP8X', 12) || !(bytes[20] & 2)
  if (type === 'image/jpeg') return true
  if (type !== 'image/png') return false
  for (let at = 8; at + 12 <= bytes.length; at += 12 + bytes.readUInt32BE(at)) {
    if (matches(bytes, 'acTL', at + 4)) return false
    if (matches(bytes, 'IDAT', at + 4)) return true
  }
  return false
}

// The browser supplies coordinates only. Use one decoder and orientation
// for protected previews, the draft selector and the final selection.
let decoding = 0
export async function rasterPng(bytes: Buffer, type: string, box?: Rect, maxEdge = 2048) {
  check(decoding < 3, 'unavailable')
  decoding++
  try {
    checkImageDimensions(bytes, type)
    check(still(bytes, type))
    const image = await loadImage(bytes)
    const { width, height } = image
    check(width > 0 && height > 0 && width * height <= 40_000_000)
    // Round inward so that neither resampling nor partial edge pixels can
    // include a neighbouring label. Use a fresh opaque surface without EXIF.
    const x = box ? Math.ceil(box.x * width - 1e-8) : 0
    const y = box ? Math.ceil(box.y * height - 1e-8) : 0
    const right = box ? Math.min(width, Math.floor((box.x + box.w) * width + 1e-8)) : width
    const bottom = box ? Math.min(height, Math.floor((box.y + box.h) * height + 1e-8)) : height
    const w = right - x,
      h = bottom - y
    check(w > 0 && h > 0)
    const scale = Math.min(1, maxEdge / Math.max(w, h))
    const surface = createCanvas(Math.max(1, Math.floor(w * scale)), Math.max(1, Math.floor(h * scale)))
    const ctx = surface.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, surface.width, surface.height)
    ctx.imageSmoothingEnabled = !box
    ctx.drawImage(image, x, y, w, h, 0, 0, surface.width, surface.height)
    const png = await surface.encode('png')
    check(png.length <= (box ? mediaLimit : 16 * 1024 * 1024), 'too_large')
    return png
  } catch (err) {
    if (err instanceof ApiError) throw err
    throw new ApiError('invalid')
  } finally {
    decoding--
  }
}

const demuxers: Record<string, string> = {
  'image/png': 'png_pipe',
  'image/jpeg': 'jpeg_pipe',
  'image/gif': 'gif',
  'image/webp': 'webp_pipe',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'mov',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
}
let active = 0
const queue: (() => void)[] = []

async function convert(command: 'ffmpeg' | 'rsvg-convert', args: string[], input: Buffer) {
  check(queue.length < 6, 'unavailable')
  if (active >= 2) await new Promise<void>((ready) => queue.push(ready))
  else active++
  try {
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        command,
        args,
        {
          encoding: 'buffer',
          timeout: 10000,
          killSignal: 'SIGKILL',
          maxBuffer: 16 * 1024 * 1024,
          env: { PATH: process.env.PATH, HOME: '/nonexistent', LC_ALL: 'C' },
        },
        (error, data) => (error ? reject(error) : resolve(data)),
      )
      child.stdin?.on('error', () => {}).end(input)
    })
    check(output.length && !output.equals(input), 'unavailable')
    return output
  } finally {
    const next = queue.shift()
    if (next) next()
    else active--
  }
}

// No filesystem paths, auto-detected playlists, additional streams or external
// resources. Bind the demuxer to the checked media type and read a single pipe.
function transcode(bytes: Buffer, mime: string, options: string[]) {
  const demuxer = demuxers[mime]
  check(demuxer)
  return convert(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-xerror',
      '-max_alloc',
      '268435456',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-protocol_whitelist',
      'pipe',
      ...(mime.startsWith('image/') ? ['-max_pixels', '40000000'] : []),
      '-f',
      demuxer,
      '-i',
      'pipe:0',
      '-map_metadata',
      '-1',
      '-map_metadata:s',
      '-1',
      '-map_chapters',
      '-1',
      '-threads',
      '1',
      ...options,
      'pipe:1',
    ],
    bytes,
  )
}

function dataUrl(bytes: Buffer, mime: string) {
  return 'data:' + mime + ';base64,' + bytes.toString('base64')
}

export async function previewAudio(bytes: Buffer, mime: string, allowDownload: boolean) {
  if (allowDownload) return dataUrl(bytes, mime)
  const audio = await transcode(bytes, mime, [
    '-map',
    '0:a:0',
    '-vn',
    '-sn',
    '-dn',
    '-ac',
    '1',
    '-ar',
    '44100',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '96k',
    '-write_xing',
    '0',
    '-id3v2_version',
    '0',
    '-write_id3v1',
    '0',
    '-f',
    'mp3',
  ])
  check(audioSignature(audio, 'audio/mpeg') && !matches(audio, 'ID3'))
  return dataUrl(audio, 'audio/mpeg')
}

// Encoders can propagate ICC, EXIF or text chunks from the decoded frame.
// Keep only image-critical chunks of newly encoded RGB/RGBA PNGs.
function cleanPng(png: Buffer) {
  const [width, height] = dimensions(png, 'image/png')
  check(width && height && width <= 1800 && height <= 1800)
  check(png[25] === 2 || png[25] === 6)
  const chunks = [png.subarray(0, 8)]
  for (let at = 8; at + 12 <= png.length;) {
    const end = at + png.readUInt32BE(at) + 12
    check(end <= png.length)
    const tag = png.toString('latin1', at + 4, at + 8)
    if (['IHDR', 'IDAT', 'IEND'].includes(tag)) chunks.push(png.subarray(at, end))
    if (tag === 'IEND') return Buffer.concat(chunks)
    at = end
  }
  throw new Error('Incomplete PNG')
}

export async function safeImage(bytes: Buffer, mime: string, allowDownload: boolean) {
  let output: Buffer
  if (mime === 'image/svg+xml') {
    // Isolated renderer with stdin only and no base URI. Never return markup.
    output = await convert('rsvg-convert', ['-a', '-w', '1800', '-h', '1800'], bytes)
  } else {
    checkImageDimensions(bytes, mime)
    if (allowDownload) return dataUrl(bytes, mime)
    output = still(bytes, mime)
      ? await rasterPng(bytes, mime, undefined, 1800)
      : await transcode(bytes, mime, [
          '-map',
          '0:v:0',
          '-an',
          '-sn',
          '-dn',
          '-frames:v',
          '1',
          '-vf',
          "scale=w='min(iw,1800)':h='min(ih,1800)':force_original_aspect_ratio=decrease,setsar=1",
          '-pix_fmt',
          'rgba',
          '-c:v',
          'png',
          '-f',
          'image2pipe',
        ])
  }
  const image = cleanPng(output)
  check(!image.equals(bytes), 'unavailable')
  return dataUrl(image, 'image/png')
}
