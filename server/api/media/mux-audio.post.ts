import type { MuxAudioMode } from '#shared/types/media'
import {
  findFfmpegOk,
  muxAudioIntoVideo,
  NoAudioTrackError,
} from '../../utils/native-media'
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
} from '../../utils/stream-file'

const MAX_MUX_BYTES = 220 * 1024 * 1024
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv'])
const ALLOWED_AUDIO_SOURCE_EXTS = new Set([
  '.wav',
  '.mp3',
  '.m4a',
  '.ogg',
  '.flac',
  '.aac',
  '.opus',
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.mkv',
])

function jsonError(status: number, payload: Record<string, unknown>): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  applyApiSecurityHeaders(headers)
  return new Response(JSON.stringify(payload), { status, headers })
}

function safeExt(filename: string, allowed: Set<string>, fallback: string): string {
  const raw = filename.includes('.') ? `.${filename.split('.').pop()!.toLowerCase()}` : ''
  return allowed.has(raw) ? raw : fallback
}

function parseFiniteNum(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseFloat(raw.trim())
  return Number.isFinite(n) ? n : fallback
}

export default defineEventHandler(async (event) => {
  const csrfErr = assertSameOriginRequest(event)
  if (csrfErr) return csrfErr

  if (isCloudflareRuntime() || !(await findFfmpegOk())) {
    return jsonError(501, {
      error: '雲端 Worker 不支援原生 ffmpeg，請改用瀏覽器內建 FFmpeg.wasm 合音。',
      code: 'use_browser_transcode',
    })
  }

  const parsedLen = parseStrictContentLength(getHeader(event, 'content-length'))
  if (parsedLen.present) {
    if (!parsedLen.valid || parsedLen.bytes <= 0) {
      return jsonError(400, { error: '無效的 Content-Length 標頭。' })
    }
    if (parsedLen.bytes > MAX_MUX_BYTES) {
      return jsonError(413, { error: '上傳檔案總大小無效或超過 220 MiB 上限。' })
    }
  }

  const contentType = String(getHeader(event, 'content-type') || '')
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return jsonError(400, { error: '請使用 multipart/form-data 上傳影片同音源檔案。' })
  }

  const reqStream = getRequestWebStream(event)
  if (!reqStream) {
    return jsonError(400, { error: '未收到合音所需的影片同音源檔案。' })
  }

  let form: FormData
  try {
    form = await readBoundedFormData(reqStream, contentType, MAX_MUX_BYTES)
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return jsonError(413, { error: '上傳檔案總大小無效或超過 220 MiB 上限。' })
    }
    return jsonError(400, { error: '無效的 multipart 表單內容。' })
  }

  const videoEntry = form.get('video')
  const audioEntry = form.get('audio')
  if (!(videoEntry instanceof Blob) || videoEntry.size <= 0) {
    return jsonError(400, { error: '請提供目標影片檔案。' })
  }
  if (!(audioEntry instanceof Blob) || audioEntry.size <= 0) {
    return jsonError(400, { error: '請提供要合入的音訊或影片檔案。' })
  }

  const totalBytes = videoEntry.size + audioEntry.size
  if (totalBytes <= 0 || totalBytes > MAX_MUX_BYTES) {
    return jsonError(413, { error: '上傳檔案總大小無效或超過 220 MiB 上限。' })
  }

  const textField = (name: string): string | undefined => {
    const val = form.get(name)
    return typeof val === 'string' ? val.trim() : undefined
  }

  const modeRaw = textField('mode')?.toLowerCase()
  const mode: MuxAudioMode = modeRaw === 'mix' ? 'mix' : 'replace'
  const offsetSec = parseFiniteNum(textField('offsetSec'), 0)
  const audioGain = parseFiniteNum(textField('audioGain'), 1)
  const originalGain = parseFiniteNum(textField('originalGain'), 0.25)

  const [fsPromises, os, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])

  const videoFileName =
    typeof (videoEntry as File).name === 'string' && (videoEntry as File).name
      ? (videoEntry as File).name
      : 'video.mp4'
  const audioFileName =
    typeof (audioEntry as File).name === 'string' && (audioEntry as File).name
      ? (audioEntry as File).name
      : 'audio.m4a'

  const rawFilename = path.basename(textField('filename') || videoFileName)
  const parsedName = path.parse(rawFilename)
  const safeBase =
    parsedName.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'video'

  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mux_'))
  let streamOwnsCleanup = false

  try {
    const vName = path.basename(videoFileName)
    const aName = path.basename(audioFileName)
    const inVideo = path.join(tmpDir, `vin${safeExt(vName, ALLOWED_VIDEO_EXTS, '.mp4')}`)
    const inAudio = path.join(tmpDir, `ain${safeExt(aName, ALLOWED_AUDIO_SOURCE_EXTS, '.m4a')}`)
    const outPath = path.join(tmpDir, 'out_muxed.mp4')

    const [videoBuf, audioBuf] = await Promise.all([
      videoEntry.arrayBuffer(),
      audioEntry.arrayBuffer(),
    ])
    await Promise.all([
      fsPromises.writeFile(inVideo, new Uint8Array(videoBuf)),
      fsPromises.writeFile(inAudio, new Uint8Array(audioBuf)),
    ])

    const meta = await muxAudioIntoVideo(inVideo, inAudio, outPath, {
      mode,
      offsetSec,
      audioGain,
      originalGain,
    })

    const { stream, size } = await createFileCleanupStream(outPath, tmpDir)
    streamOwnsCleanup = true

    const headers = new Headers({
      'Content-Type': 'video/mp4',
      'Content-Length': String(size),
      'Content-Disposition': `attachment; filename="${safeBase}_muxed.mp4"`,
      'X-Media-Duration': String(meta.duration),
      'X-Media-Mux-Mode': meta.mode,
      'X-Media-Video-Copied': meta.videoCopied ? '1' : '0',
      'X-Transcode-Engine': 'native-ffmpeg',
    })
    applyApiSecurityHeaders(headers)

    return new Response(stream, { status: 200, headers })
  } catch (err) {
    if (err instanceof NoAudioTrackError) {
      return jsonError(422, { error: err.message, code: err.code })
    }
    const msg = err instanceof Error ? err.message : '無損合音失敗。'
    return jsonError(422, { error: msg })
  } finally {
    if (!streamOwnsCleanup) {
      await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }
})
