/**
 * Pure Web Request/Response handler for `POST /api/media/compare-clips`.
 * Strictly zero top-level `node:*` imports so Cloudflare Workers (`cloudflare_module`)
 * bundles cleanly and returns HTTP 501 `{ code: 'use_browser_compare' }` without crashing.
 */

import type { ClipCompareEntry, ClipCompareWebResult } from '#shared/types/media'
import { compareClips } from './clip-compare'
import { findFfmpegOk } from './native-media'
import {
  isCloudflareRuntime,
  loadNodeFsPromises,
  loadNodeOs,
  loadNodePath,
} from './runtime'
import { applyApiSecurityHeaders, assertSameOriginRequest } from './security'
import {
  BodyTooLargeError,
  parseStrictContentLength,
  readBoundedFormData,
} from './stream-file'

export const MAX_COMPARE_BYTES = 300 * 1024 * 1024
const MIN_INTERVAL_SEC = 0.2
const MAX_INTERVAL_SEC = 60
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv'])

function jsonResponse(status: number, payload: unknown): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  applyApiSecurityHeaders(headers)
  return new Response(JSON.stringify(payload), { status, headers })
}

function safeExt(filename: string, allowed: Set<string>, fallback: string): string {
  const raw = filename.includes('.') ? `.${filename.split('.').pop()!.toLowerCase()}` : ''
  return allowed.has(raw) ? raw : fallback
}

function sanitizeClipLabel(
  explicitLabel: string | undefined,
  fileName: string | undefined,
  fallback: string,
): string {
  const raw = (explicitLabel && explicitLabel.trim()) || (fileName && fileName.trim()) || ''
  if (!raw) return fallback
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .replace(/\.\./g, '')
    .replace(/[/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return cleaned || fallback
}

function scrubTempPaths(message: string, tmpDir: string, osTmpDir: string): string {
  let out = message
  if (tmpDir) out = out.split(tmpDir).join('[upload]')
  if (osTmpDir) out = out.split(osTmpDir).join('[tmp]')
  return out
}

export interface CompareClipsHttpOptions {
  maxBytes?: number
  forceCloudflare?: boolean
}

export async function handleCompareClipsRequest(
  req: Request,
  opts: CompareClipsHttpOptions = {},
): Promise<Response> {
  const reqUrl = new URL(req.url)
  const csrfErr = assertSameOriginRequest({ headers: req.headers, origin: reqUrl.origin })
  if (csrfErr) return csrfErr

  const maxBytes = opts.maxBytes ?? MAX_COMPARE_BYTES

  if (opts.forceCloudflare || isCloudflareRuntime() || !(await findFfmpegOk())) {
    return jsonResponse(501, {
      error: '雲端 Worker 不支援原生 ffmpeg，將自動改用瀏覽器快速對比。',
      code: 'use_browser_compare',
    })
  }

  const parsedLen = parseStrictContentLength(req.headers.get('content-length'))
  if (parsedLen.present) {
    if (!parsedLen.valid || parsedLen.bytes <= 0) {
      return jsonResponse(400, { error: '無效的 Content-Length 標頭。' })
    }
    if (parsedLen.bytes > maxBytes) {
      return jsonResponse(413, { error: '上傳檔案總大小無效或超過 300 MiB 上限。' })
    }
  }

  const contentType = String(req.headers.get('content-type') || '')
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return jsonResponse(400, { error: '請使用 multipart/form-data 上傳對比影片檔案。' })
  }

  if (!req.body) {
    return jsonResponse(400, { error: '未收到對比影片檔案。' })
  }

  let form: FormData
  try {
    form = await readBoundedFormData(req.body, contentType, maxBytes)
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return jsonResponse(413, { error: '上傳檔案總大小無效或超過 300 MiB 上限。' })
    }
    return jsonResponse(400, { error: '無效的 multipart 表單內容。' })
  }

  const refEntry = form.get('reference')
  const genEntry = form.get('generated')
  const genBEntry = form.get('generatedB')

  if (!(refEntry instanceof Blob) || refEntry.size <= 0) {
    return jsonResponse(400, { error: '請提供參考原片檔案（reference）。' })
  }
  if (!(genEntry instanceof Blob) || genEntry.size <= 0) {
    return jsonResponse(400, { error: '請提供生成成片檔案（generated）。' })
  }
  if (typeof genBEntry === 'string' && genBEntry.trim().length > 0) {
    return jsonResponse(400, { error: 'generatedB 必須為上傳影片檔案，不接受本機路徑字串。' })
  }
  const genBBlob = genBEntry instanceof Blob && genBEntry.size > 0 ? genBEntry : null

  const totalBytes = refEntry.size + genEntry.size + (genBBlob?.size ?? 0)
  if (totalBytes <= 0 || totalBytes > maxBytes) {
    return jsonResponse(413, { error: '上傳檔案總大小無效或超過 300 MiB 上限。' })
  }

  const textField = (name: string): string | undefined => {
    const val = form.get(name)
    return typeof val === 'string' ? val.trim() : undefined
  }

  let intervalSec = 1
  const rawInterval = textField('intervalSec')
  if (rawInterval !== undefined && rawInterval !== '') {
    const parsedInterval = Number(rawInterval)
    if (
      !Number.isFinite(parsedInterval) ||
      parsedInterval < MIN_INTERVAL_SEC ||
      parsedInterval > MAX_INTERVAL_SEC
    ) {
      return jsonResponse(400, {
        error: `intervalSec 必須係 ${MIN_INTERVAL_SEC} 至 ${MAX_INTERVAL_SEC} 秒之間嘅有效數字。`,
      })
    }
    intervalSec = parsedInterval
  }

  const refFileName = typeof (refEntry as File).name === 'string' ? (refEntry as File).name : ''
  const genFileName = typeof (genEntry as File).name === 'string' ? (genEntry as File).name : ''
  const genBFileName =
    genBBlob && typeof (genBBlob as File).name === 'string' ? (genBBlob as File).name : ''

  const refLabel = sanitizeClipLabel(textField('referenceLabel'), refFileName, 'REF.mp4')
  const genLabel = sanitizeClipLabel(textField('generatedLabel'), genFileName, 'GEN_A.mp4')
  const genBLabel = sanitizeClipLabel(textField('generatedBLabel'), genBFileName, 'GEN_B.mp4')

  const [fsPromises, os, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])

  const osTmpDir = os.tmpdir()
  const tmpDir = await fsPromises.mkdtemp(path.join(osTmpDir, 'muse_cmp_web_'))

  try {
    const refIn = path.join(
      tmpDir,
      `ref${safeExt(path.basename(refFileName || 'ref.mp4'), ALLOWED_VIDEO_EXTS, '.mp4')}`,
    )
    const genIn = path.join(
      tmpDir,
      `gen${safeExt(path.basename(genFileName || 'gen.mp4'), ALLOWED_VIDEO_EXTS, '.mp4')}`,
    )
    const genBIn = genBBlob
      ? path.join(
          tmpDir,
          `genb${safeExt(path.basename(genBFileName || 'genb.mp4'), ALLOWED_VIDEO_EXTS, '.mp4')}`,
        )
      : undefined

    const writeTasks: Array<Promise<void>> = [
      refEntry.arrayBuffer().then((buf) => fsPromises.writeFile(refIn, new Uint8Array(buf))),
      genEntry.arrayBuffer().then((buf) => fsPromises.writeFile(genIn, new Uint8Array(buf))),
    ]
    if (genBBlob && genBIn) {
      writeTasks.push(
        genBBlob.arrayBuffer().then((buf) => fsPromises.writeFile(genBIn, new Uint8Array(buf))),
      )
    }
    await Promise.all(writeTasks)

    const result = await compareClips({
      referencePath: refIn,
      generatedPath: genIn,
      generatedBPath: genBIn,
      intervalSec,
      outputDir: path.join(tmpDir, 'out'),
    })

    const sheetBytes = await fsPromises.readFile(result.contact_sheet_path)
    const contactSheetDataUrl = `data:image/jpeg;base64,${Buffer.from(sheetBytes).toString('base64')}`

    const labelByRole: Record<ClipCompareEntry['role'], string> = {
      reference: refLabel,
      generated: genLabel,
      generated_b: genBLabel,
    }

    // Explicitly map safe fields only — NEVER expose tmpDir, contact_sheet_path, report_path, or clip.path!
    const clips: ClipCompareEntry[] = result.clips.map((c) => ({
      role: c.role,
      label: labelByRole[c.role],
      duration_sec: c.duration_sec,
      fps: c.fps,
      resolution: c.resolution,
      width: c.width,
      height: c.height,
      has_audio: c.has_audio,
      audio: c.audio,
    }))

    const payload: ClipCompareWebResult = {
      tool: 'muse_compare_clips',
      engine: 'native-ffmpeg',
      interval_sec: result.interval_sec,
      timestamps_sec: result.timestamps_sec,
      contact_sheet_data_url: contactSheetDataUrl,
      clips,
      person_count: result.person_count,
    }

    return jsonResponse(200, payload)
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : '影片對比失敗。'
    return jsonResponse(422, { error: scrubTempPaths(rawMsg, tmpDir, osTmpDir) })
  } finally {
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}
