/**
 * Helpers for the `muse_generate_styling` MCP tool.
 *
 * CRITICAL: ZERO top-level `node:*` imports so `NITRO_PRESET=cloudflare_module`
 * bundles cleanly on Cloudflare Workers. Filesystem operations load Node built-ins
 * lazily via `./runtime`.
 */

import type { RatioKey } from '#shared/types/media'
import { RATIOS_720P, isRatioKey } from '#shared/utils/mp4-meta'
import { loadNodeFsPromises, loadNodePath } from './runtime'

export const DEFAULT_STYLING_IMAGE_MODEL = 'muse-image-2.0'
export const DEFAULT_STYLING_ASPECT_RATIO: RatioKey = '9:16'
export const STYLING_ASPECT_RATIOS: readonly RatioKey[] = [
  '9:16',
  '16:9',
  '1:1',
  '3:4',
  '4:3',
  '21:9',
]
export const MAX_GENERATED_IMAGE_BYTES = 50 * 1024 * 1024

export type DetectedImageFormat = 'png' | 'jpeg' | 'webp'

export interface DetectedImageInfo {
  format: DetectedImageFormat
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  width: number
  height: number
}

export interface StylingSizeSpec {
  aspectRatio: RatioKey
  size: string
  width: number
  height: number
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
])

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8)
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    (bytes[offset + 1]! << 16) +
    (bytes[offset + 2]! << 8) +
    bytes[offset + 3]!
  )
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! +
    (bytes[offset + 1]! << 8) +
    (bytes[offset + 2]! << 16) +
    ((bytes[offset + 3]! << 24) >>> 0)
  )
}

function matchAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false
  }
  return true
}

function isErrnoWithCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code
}

/**
 * Map a supported aspect ratio string to a `muse-image-2.0`-compatible `WxH` pixel size.
 * Reuses `RATIOS_720P` (multiples of 16, within 262,144..4,608,000 px and 1:4..4:1 ratio).
 */
export function mapAspectRatioToSize(aspectRatio: string): StylingSizeSpec {
  const normalized = String(aspectRatio ?? '').trim()
  if (!isRatioKey(normalized)) {
    throw new Error(
      `無效的 aspect_ratio：${normalized || '(empty)'}（支援 ${STYLING_ASPECT_RATIOS.join(', ')}）。`,
    )
  }
  const spec = RATIOS_720P[normalized]
  return {
    aspectRatio: spec.ratio,
    size: `${spec.w}x${spec.h}`,
    width: spec.w,
    height: spec.h,
  }
}

/**
 * Strictly decode a base64 image string (or `data:image/...;base64,...` URL) into raw bytes.
 */
export function decodeGeneratedImageBase64(raw: string): Uint8Array {
  let cleaned = String(raw ?? '').trim()
  const dataMatch = cleaned.match(/^data:image\/[A-Za-z0-9.+-]+;base64,(.*)$/is)
  if (dataMatch) {
    cleaned = dataMatch[1]!
  }
  cleaned = cleaned.replace(/\s+/g, '')
  if (!cleaned || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new Error('上游回傳的圖片 base64 資料格式無效。')
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  const estimatedBytes = (cleaned.length * 3) / 4 - padding
  if (estimatedBytes <= 0 || estimatedBytes > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(
      `上游回傳的圖片大小無效或超過 ${Math.round(MAX_GENERATED_IMAGE_BYTES / (1024 * 1024))} MiB 上限。`,
    )
  }

  let out: Uint8Array
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(cleaned, 'base64')
    out = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  } else {
    const binary = atob(cleaned)
    out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i)
    }
  }
  if (out.byteLength <= 0 || out.byteLength > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(
      `上游回傳的圖片大小無效或超過 ${Math.round(MAX_GENERATED_IMAGE_BYTES / (1024 * 1024))} MiB 上限。`,
    )
  }
  return out
}

function parsePngHeader(bytes: Uint8Array): DetectedImageInfo | null {
  if (bytes.length < PNG_SIG.length) return null
  for (let i = 0; i < PNG_SIG.length; i += 1) {
    if (bytes[i] !== PNG_SIG[i]) return null
  }
  if (bytes.length < 24 || !matchAscii(bytes, 12, 'IHDR')) {
    throw new Error('PNG 圖片檔頭損毀（缺少有效 IHDR 區塊）。')
  }
  const width = readU32BE(bytes, 16)
  const height = readU32BE(bytes, 20)
  if (!(width > 0 && height > 0)) {
    throw new Error('PNG 圖片尺寸無效。')
  }
  return { format: 'png', mimeType: 'image/png', width, height }
}

function parseJpegHeader(bytes: Uint8Array): DetectedImageInfo | null {
  if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new Error('JPEG 圖片標記結構無效。')
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1
    }
    if (offset >= bytes.length) break
    const marker = bytes[offset]!
    offset += 1

    // Standalone markers without length field (stuffed byte, TEM, RST0..RST7, SOI)
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue
    }
    // EOI / SOS reached before any SOF header
    if (marker === 0xd9 || marker === 0xda) {
      break
    }
    if (offset + 2 > bytes.length) {
      throw new Error('JPEG 圖片區塊長度截斷。')
    }
    const segLen = readU16BE(bytes, offset)
    if (segLen < 2 || offset + segLen > bytes.length) {
      throw new Error('JPEG 圖片區塊長度無效。')
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 7 || offset + 7 > bytes.length) {
        throw new Error('JPEG SOF 標頭長度無效。')
      }
      const height = readU16BE(bytes, offset + 3)
      const width = readU16BE(bytes, offset + 5)
      if (!(width > 0 && height > 0)) {
        throw new Error('JPEG 圖片尺寸無效。')
      }
      return { format: 'jpeg', mimeType: 'image/jpeg', width, height }
    }
    offset += segLen
  }
  throw new Error('無法從 JPEG 圖片標頭解析寬高尺寸。')
}

function parseWebpHeader(bytes: Uint8Array): DetectedImageInfo | null {
  if (bytes.length < 12 || !matchAscii(bytes, 0, 'RIFF') || !matchAscii(bytes, 8, 'WEBP')) {
    return null
  }
  if (bytes.length < 20) {
    throw new Error('WebP 圖片檔頭過短。')
  }
  if (matchAscii(bytes, 12, 'VP8 ')) {
    if (
      bytes.length < 30 ||
      bytes[23] !== 0x9d ||
      bytes[24] !== 0x01 ||
      bytes[25] !== 0x2a
    ) {
      throw new Error('WebP VP8 圖片檔頭無效。')
    }
    const width = readU16LE(bytes, 26) & 0x3fff
    const height = readU16LE(bytes, 28) & 0x3fff
    if (!(width > 0 && height > 0)) {
      throw new Error('WebP VP8 圖片尺寸無效。')
    }
    return { format: 'webp', mimeType: 'image/webp', width, height }
  }
  if (matchAscii(bytes, 12, 'VP8L')) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) {
      throw new Error('WebP VP8L 圖片檔頭無效。')
    }
    const bits = readU32LE(bytes, 21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >>> 14) & 0x3fff) + 1
    if (!(width > 0 && height > 0)) {
      throw new Error('WebP VP8L 圖片尺寸無效。')
    }
    return { format: 'webp', mimeType: 'image/webp', width, height }
  }
  if (matchAscii(bytes, 12, 'VP8X')) {
    if (bytes.length < 30) {
      throw new Error('WebP VP8X 圖片檔頭無效。')
    }
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1
    if (!(width > 0 && height > 0)) {
      throw new Error('WebP VP8X 圖片尺寸無效。')
    }
    return { format: 'webp', mimeType: 'image/webp', width, height }
  }
  throw new Error('不支援或損毀的 WebP 區塊格式。')
}

/**
 * Detect actual image format (`png`, `jpeg`, or `webp`) and pixel dimensions from magic bytes & headers.
 */
export function inspectImageBytes(bytes: Uint8Array): DetectedImageInfo {
  const png = parsePngHeader(bytes)
  if (png) return png
  const jpeg = parseJpegHeader(bytes)
  if (jpeg) return jpeg
  const webp = parseWebpHeader(bytes)
  if (webp) return webp
  throw new Error('無法辨識圖片格式（僅支援有效的 PNG、JPEG 或 WebP）。')
}

/**
 * Pre-flight validation of `output_path` BEFORE issuing any paid API request:
 * - Resolves absolute path.
 * - Refuses to collide with any supplied local reference image (even if `overwrite=true`).
 * - Refuses directories.
 * - Refuses existing files unless `overwrite=true`.
 */
export async function preflightOutputPath(
  outputPath: string,
  overwrite: boolean,
  localInputPaths: string[],
): Promise<string> {
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const absOut = path.resolve(outputPath)

  const resolvedOutCandidates = new Set<string>([absOut])
  try {
    resolvedOutCandidates.add(await fsPromises.realpath(absOut))
  } catch (err) {
    if (!isErrnoWithCode(err, 'ENOENT')) {
      // Directory may not exist yet (ENOTDIR handled below by lstat if applicable)
      if (!isErrnoWithCode(err, 'ENOTDIR')) throw err
    }
  }

  for (const rawInput of localInputPaths) {
    const absInput = path.resolve(rawInput)
    if (resolvedOutCandidates.has(absInput)) {
      throw new Error(`安全攔截：output_path 唔可以覆蓋輸入參考圖片（${rawInput}）。`)
    }
    try {
      const realInput = await fsPromises.realpath(absInput)
      if (resolvedOutCandidates.has(realInput)) {
        throw new Error(`安全攔截：output_path 唔可以覆蓋輸入參考圖片（${rawInput}）。`)
      }
    } catch (err) {
      if (!isErrnoWithCode(err, 'ENOENT')) throw err
    }
  }

  try {
    const st = await fsPromises.lstat(absOut)
    if (st.isDirectory()) {
      throw new Error(`output_path 係一個資料夾，請指定圖片檔案路徑：${absOut}`)
    }
    if (!overwrite) {
      throw new Error(`輸出檔案已存在，拒絕覆蓋：${absOut}（如需覆蓋請傳入 overwrite: true）。`)
    }
  } catch (err) {
    if (!isErrnoWithCode(err, 'ENOENT')) {
      throw err
    }
  }

  return absOut
}

/**
 * Create parent directories and write decoded image bytes to `absOutPath`.
 * Uses atomic exclusive creation (`flag: 'wx'`) when `overwrite` is false.
 */
export async function writeGeneratedImageFile(
  absOutPath: string,
  bytes: Uint8Array,
  overwrite: boolean,
): Promise<void> {
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  await fsPromises.mkdir(path.dirname(absOutPath), { recursive: true })
  if (!overwrite) {
    try {
      await fsPromises.writeFile(absOutPath, bytes, { flag: 'wx' })
    } catch (err) {
      if (isErrnoWithCode(err, 'EEXIST')) {
        throw new Error(`輸出檔案已存在，拒絕覆蓋：${absOutPath}（如需覆蓋請傳入 overwrite: true）。`)
      }
      throw err
    }
    return
  }
  await fsPromises.writeFile(absOutPath, bytes)
}
