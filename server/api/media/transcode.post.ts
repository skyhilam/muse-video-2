import { findFfmpegOk, muteVideoMp4, normalizeVideoMp4 } from '../../utils/native-media'
import {
  isCloudflareRuntime,
  loadNodeFsPromises,
  loadNodeOs,
  loadNodePath,
} from '../../utils/runtime'
import { applyApiSecurityHeaders, assertSameOriginRequest } from '../../utils/security'
import {
  BodyTooLargeError,
  createFileCleanupStream,
  parseStrictContentLength,
  readBoundedFormData,
  writeWebStreamToFile,
} from '../../utils/stream-file'

const MAX_TRANSCODE_BYTES = 200 * 1024 * 1024
const ALLOWED_INPUT_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv'])
const ALLOWED_AUDIO_EXTS = new Set(['.mp4', '.m4a', '.aac', '.mp3', '.wav', '.ogg', '.flac', '.opus', '.webm'])

function jsonError(status: number, payload: Record<string, unknown>): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  applyApiSecurityHeaders(headers)
  return new Response(JSON.stringify(payload), { status, headers })
}

function safeExt(filename: string, allowed: Set<string>, fallback: string): string {
  const raw = filename.includes('.') ? `.${filename.split('.').pop()!.toLowerCase()}` : ''
  return allowed.has(raw) ? raw : fallback
}

function isTruthyFlag(val: unknown): boolean {
  if (val === true || val === 1) return true
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase()
    return low === '1' || low === 'true' || low === 'yes'
  }
  return false
}

export default defineEventHandler(async (event) => {
  const csrfErr = assertSameOriginRequest(event)
  if (csrfErr) return csrfErr

  if (isCloudflareRuntime() || !(await findFfmpegOk())) {
    return jsonError(501, {
      error: '雲端 Worker 不支援原生 ffmpeg，請改用瀏覽器內建 FFmpeg.wasm 轉檔。',
      code: 'use_browser_transcode',
    })
  }

  const contentType = String(getHeader(event, 'content-type') || '')
  const isMultipart = contentType.toLowerCase().includes('multipart/form-data')
  const parsedLen = parseStrictContentLength(getHeader(event, 'content-length'))
  if (parsedLen.present) {
    if (!parsedLen.valid || parsedLen.bytes <= 0) {
      return jsonError(400, { error: '無效的 Content-Length 標頭。' })
    }
    if (parsedLen.bytes > MAX_TRANSCODE_BYTES) {
      return jsonError(413, { error: '檔案大小無效或超過 200 MiB 上限。' })
    }
  }

  const reqStream = getRequestWebStream(event)
  if (!reqStream) {
    return jsonError(400, { error: '未收到影片檔案內容。' })
  }

  const query = getQuery(event)
  const [fsPromises, os, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])

  const rawFilename = path.basename(String(query.filename || 'input.mp4'))
  const parsedName = path.parse(rawFilename)
  const safeBase =
    parsedName.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'clip'
  const ratio = typeof query.ratio === 'string' && query.ratio ? query.ratio : 'auto'
  const maxSec = Number.parseInt(String(query.maxSec || '30'), 10) || 30
  let muteAudio = isTruthyFlag(query.muteAudio)
  let muteOnly = isTruthyFlag(query.muteOnly)

  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_tc_'))
  let streamOwnsCleanup = false

  try {
    let inPath = ''
    let audioPath: string | null = null

    if (isMultipart) {
      const form = await readBoundedFormData(reqStream, contentType, MAX_TRANSCODE_BYTES)
      const videoEntry = form.get('video')
      const audioEntry = form.get('audio')
      const muteAudioEntry = form.get('muteAudio')
      const muteOnlyEntry = form.get('muteOnly')
      if (typeof muteAudioEntry === 'string') {
        muteAudio = muteAudio || isTruthyFlag(muteAudioEntry)
      }
      if (typeof muteOnlyEntry === 'string') {
        muteOnly = muteOnly || isTruthyFlag(muteOnlyEntry)
      }
      if (!(videoEntry instanceof Blob) || videoEntry.size <= 0) {
        return jsonError(400, { error: '未收到影片檔案內容。' })
      }
      const audioBlob = audioEntry instanceof Blob && audioEntry.size > 0 ? audioEntry : null
      const totalBytes = videoEntry.size + (audioBlob?.size ?? 0)
      if (totalBytes <= 0 || totalBytes > MAX_TRANSCODE_BYTES) {
        return jsonError(413, { error: '檔案大小無效或超過 200 MiB 上限。' })
      }
      const rawVidName =
        typeof (videoEntry as File).name === 'string' && (videoEntry as File).name
          ? (videoEntry as File).name
          : rawFilename
      const videoName = path.basename(rawVidName || 'input.mp4')
      inPath = path.join(tmpDir, `in${safeExt(videoName, ALLOWED_INPUT_EXTS, '.mp4')}`)
      await fsPromises.writeFile(inPath, new Uint8Array(await videoEntry.arrayBuffer()))
      if (audioBlob && !muteAudio && !muteOnly) {
        const rawAudName =
          typeof (audioBlob as File).name === 'string' && (audioBlob as File).name
            ? (audioBlob as File).name
            : 'audio.m4a'
        const audioName = path.basename(rawAudName)
        audioPath = path.join(tmpDir, `ain${safeExt(audioName, ALLOWED_AUDIO_EXTS, '.m4a')}`)
        await fsPromises.writeFile(audioPath, new Uint8Array(await audioBlob.arrayBuffer()))
      }
    } else {
      const inExt = ALLOWED_INPUT_EXTS.has(parsedName.ext.toLowerCase())
        ? parsedName.ext.toLowerCase()
        : '.mp4'
      inPath = path.join(tmpDir, `in${inExt}`)
      const written = await writeWebStreamToFile(reqStream, inPath, MAX_TRANSCODE_BYTES)
      if (written <= 0) {
        return jsonError(400, { error: '檔案大小無效或超過 200 MiB 上限。' })
      }
    }

    const outPath = path.join(tmpDir, 'out.mp4')
    const meta = muteOnly
      ? await muteVideoMp4(inPath, outPath, ratio, maxSec)
      : muteAudio
        ? await normalizeVideoMp4(inPath, outPath, ratio, maxSec, undefined, true)
        : await normalizeVideoMp4(inPath, outPath, ratio, maxSec, audioPath, false)
    const { stream, size } = await createFileCleanupStream(outPath, tmpDir)
    streamOwnsCleanup = true

    const outSuffix = meta.audioMuted ? '_motion_24fps_720p.mp4' : '_24fps_720p.mp4'
    const headers = new Headers({
      'Content-Type': 'video/mp4',
      'Content-Length': String(size),
      'Content-Disposition': `attachment; filename="${safeBase}${outSuffix}"`,
      'X-Media-Ratio': meta.ratio,
      'X-Media-Duration': String(meta.duration),
      'X-Media-Original-Duration': String(meta.origDuration),
      'X-Media-Trimmed': meta.trimmed ? '1' : '0',
      'X-Media-Audio-Fixed': meta.audioFixed ? '1' : '0',
      'X-Media-Audio-Merged': meta.audioMerged ? '1' : '0',
      'X-Media-Audio-Muted': meta.audioMuted ? '1' : '0',
      'X-Media-Source-Has-Audio': meta.sourceHasAudio ? '1' : '0',
      'X-Transcode-Engine': 'native-ffmpeg',
    })
    applyApiSecurityHeaders(headers)

    return new Response(stream, { status: 200, headers })
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return jsonError(413, { error: '檔案大小無效或超過 200 MiB 上限。' })
    }
    const msg = err instanceof Error ? err.message : '轉檔失敗。'
    return jsonError(422, { error: msg })
  } finally {
    if (!streamOwnsCleanup) {
      await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }
})
