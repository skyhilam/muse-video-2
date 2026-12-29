import type {
  ClipCompareEntry,
  ClipCompareRole,
  ClipCompareWebResult,
  MediaHealthResponse,
  MediaKind,
  MuxAudioMeta,
  MuxAudioMode,
  NormalizedAudioResult,
  RatioKey,
  TranscodeMeta,
} from '#shared/types/media'
import { isRatioKey, parseMp4Meta } from '#shared/utils/mp4-meta'
import {
  muteVideoInBrowser,
  muxAudioInBrowser,
  transcodeAudioInBrowser,
  transcodeVideoInBrowser,
  type TranscodeProgressCallback,
} from '~/utils/browser-transcode'

export type MediaLogCallback = (
  kind: 'req' | 'ok' | 'err' | 'poll',
  msg: string,
  payload?: unknown,
) => void

export interface ProcessVideoOptions {
  filename?: string
  ratio?: string
  maxSec?: number
  w?: number
  h?: number
  duration?: number | null
  hasAudio?: boolean | null
  audioFile?: File | Blob | null
  audioFilename?: string
  muteAudio?: boolean
  muteOnly?: boolean
  onProgress?: TranscodeProgressCallback
  onLog?: MediaLogCallback
}

export interface ProcessedVideoResult {
  file: File
  blob: Blob
  meta: TranscodeMeta
  sourceHasAudio: boolean
}

export interface ResolveMediaOptions {
  ratio?: string
  maxSec?: number
  audioUrl?: string
  muteAudio?: boolean
  onProgress?: TranscodeProgressCallback
  onLog?: MediaLogCallback
}

export type ResolvedMediaResult =
  | { kind: 'video'; file: File; blob: Blob; meta: TranscodeMeta; sourceHasAudio: boolean }
  | { kind: 'audio'; file: File; blob: Blob; audio: NormalizedAudioResult }

export interface ExtractAudioOptions {
  filename?: string
  onProgress?: TranscodeProgressCallback
  onLog?: MediaLogCallback
}

export interface ExtractedAudioResult {
  file: File
  duration: number
  engine: 'native-ffmpeg' | 'ffmpeg-wasm'
}

export interface MuxAudioOptions {
  filename?: string
  audioFilename?: string
  mode?: MuxAudioMode
  offsetSec?: number
  audioGain?: number
  originalGain?: number
  onProgress?: TranscodeProgressCallback
  onLog?: MediaLogCallback
}

export interface MuxedAudioResult {
  file: File
  blob: Blob
  meta: MuxAudioMeta
}

export interface CompareClipsMediaOptions {
  reference: Blob
  referenceName?: string
  referenceLabel?: string
  generated: Blob
  generatedName?: string
  generatedLabel?: string
  generatedB?: Blob | null
  generatedBName?: string
  generatedBLabel?: string
  intervalSec?: number
  onProgress?: TranscodeProgressCallback
  onLog?: MediaLogCallback
}

export class MediaProcessorError extends Error {
  code?: string
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'MediaProcessorError'
    this.code = code
  }
}

const DEFAULT_HEALTH: MediaHealthResponse = {
  ok: false,
  runtime: 'cloudflare',
  ytdlp: false,
  ffmpeg: false,
  browserTranscode: true,
  metaProxy: true,
  cookiesBrowser: null,
  version: 3,
}

let cachedHealth: MediaHealthResponse | null = null
let healthPromise: Promise<MediaHealthResponse> | null = null

function parseCdFilename(cd: string | null, fallback: string): string {
  const m = String(cd || '').match(/filename="?([^";]+)"?/i)
  return m?.[1] || fallback
}

async function safeReadJson(res: Response): Promise<Record<string, unknown>> {
  const txt = await res.text()
  try {
    const parsed = JSON.parse(txt)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { _raw: txt.slice(0, 600) }
  } catch {
    return { _raw: txt.slice(0, 600) }
  }
}

function parseRatioHeader(raw: string | null): RatioKey {
  return isRatioKey(raw) ? raw : '16:9'
}

export async function getMediaHealth(forceRefresh = false): Promise<MediaHealthResponse> {
  if (!forceRefresh && cachedHealth) return cachedHealth
  if (!forceRefresh && healthPromise) return healthPromise

  healthPromise = (async () => {
    try {
      const res = await fetch('/api/health', {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })
      if (!res.ok) return { ...DEFAULT_HEALTH }
      const data = (await res.json()) as Partial<MediaHealthResponse>
      const normalized: MediaHealthResponse = {
        ok: Boolean(data.ok),
        runtime: data.runtime === 'node' ? 'node' : 'cloudflare',
        ytdlp: Boolean(data.ytdlp),
        ffmpeg: Boolean(data.ffmpeg),
        browserTranscode: data.browserTranscode !== false,
        metaProxy: data.metaProxy !== false,
        cookiesBrowser:
          typeof data.cookiesBrowser === 'string' && data.cookiesBrowser.trim()
            ? data.cookiesBrowser.trim()
            : null,
        version: typeof data.version === 'number' ? data.version : 3,
      }
      cachedHealth = normalized
      return normalized
    } catch {
      return { ...DEFAULT_HEALTH }
    } finally {
      healthPromise = null
    }
  })()

  return healthPromise
}

export function useMediaProcessor() {
  const getHealth = (forceRefresh = false) => getMediaHealth(forceRefresh)

  const transcodeVideoFile = async (
    file: File,
    opts: ProcessVideoOptions = {},
  ): Promise<ProcessedVideoResult> => {
    const health = await getHealth()
    const filename = opts.filename || file.name || 'clip.mp4'
    const ratio = opts.ratio || 'auto'
    const maxSec = opts.maxSec ?? 30
    const muteOnly = Boolean(opts.muteOnly)
    const muteAudio = muteOnly || Boolean(opts.muteAudio)
    const companionAudio = muteAudio ? null : (opts.audioFile ?? null)

    if (health.ffmpeg) {
      opts.onProgress?.(
        muteOnly
          ? '本機原生 FFmpeg 快速去除原片聲音…'
          : muteAudio
            ? '本機原生 FFmpeg 轉檔純動作靜音 MP4…'
            : companionAudio
              ? '本機原生 FFmpeg 合併畫面同聲音…'
              : '本機原生 FFmpeg 轉檔中…',
      )
      const q =
        `?filename=${encodeURIComponent(filename)}`
        + `&ratio=${encodeURIComponent(ratio)}`
        + `&maxSec=${encodeURIComponent(String(maxSec))}`
        + (muteOnly ? '&muteOnly=1' : muteAudio ? '&muteAudio=1' : '')
      opts.onLog?.('req', `POST /api/media/transcode (${filename})`, {
        bytes: file.size,
        audioBytes: companionAudio ? companionAudio.size : 0,
        muteAudio,
        muteOnly,
        engine: 'native-ffmpeg',
      })

      try {
        let res: Response
        if (companionAudio) {
          const fd = new FormData()
          fd.append('video', file, filename)
          const audioName =
            opts.audioFilename
            || (companionAudio instanceof File ? companionAudio.name : 'audio.m4a')
          fd.append('audio', companionAudio, audioName)
          res = await fetch(`/api/media/transcode${q}`, {
            method: 'POST',
            body: fd,
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
          })
        } else {
          res = await fetch(`/api/media/transcode${q}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file,
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
          })
        }

        if (res.ok) {
          const blob = await res.blob()
          const outName = parseCdFilename(
            res.headers.get('Content-Disposition'),
            muteAudio ? 'clip_motion_24fps_720p.mp4' : 'clip_24fps_720p.mp4',
          )
          const outFile = new File([blob], outName, { type: 'video/mp4' })
          const srcAudioHdr = res.headers.get('X-Media-Source-Has-Audio')
          const sourceHasAudio =
            srcAudioHdr === '1'
              ? true
              : srcAudioHdr === '0'
                ? false
                : Boolean(opts.audioFile) || opts.hasAudio !== false
          const meta: TranscodeMeta = {
            ratio: parseRatioHeader(res.headers.get('X-Media-Ratio')),
            width: 0,
            height: 0,
            duration: Number(res.headers.get('X-Media-Duration') || 0) || 0,
            origDuration: Number(res.headers.get('X-Media-Original-Duration') || 0) || 0,
            trimmed: res.headers.get('X-Media-Trimmed') === '1',
            audioFixed: res.headers.get('X-Media-Audio-Fixed') === '1',
            audioMerged: res.headers.get('X-Media-Audio-Merged') === '1',
            audioMuted: res.headers.get('X-Media-Audio-Muted') === '1' || muteAudio,
            sourceHasAudio,
            engine: 'native-ffmpeg',
          }
          opts.onProgress?.(muteAudio ? '已去除原片聲音' : '轉檔完成', 100)
          opts.onLog?.('ok', `POST /api/media/transcode → 200 (${outName})`, {
            bytes: blob.size,
            ...meta,
          })
          return { file: outFile, blob, meta, sourceHasAudio }
        }

        const errBody = await safeReadJson(res)
        const errCode = typeof errBody.code === 'string' ? errBody.code : undefined
        const errMsg = typeof errBody.error === 'string' ? errBody.error : `HTTP ${res.status}`

        if (res.status === 501 || errCode === 'use_browser_transcode') {
          opts.onLog?.('poll', '原生 FFmpeg 不可用，自動切換瀏覽器 FFmpeg.wasm 轉檔')
        } else {
          opts.onLog?.('err', `POST /api/media/transcode → HTTP ${res.status}`, errBody)
          throw new MediaProcessorError(`自動轉檔失敗：${errMsg}`, errCode)
        }
      } catch (err) {
        if (err instanceof MediaProcessorError) throw err
        opts.onLog?.('poll', `原生轉檔連線失敗，自動切換瀏覽器 FFmpeg.wasm：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    opts.onLog?.('req', `FFmpeg.wasm 瀏覽器${muteOnly ? '靜音封裝' : muteAudio ? '去原聲轉檔' : '轉檔'} (${filename})`, {
      bytes: file.size,
      muteAudio,
      muteOnly,
      engine: 'browser-wasm',
    })
    const wasmRes = muteOnly
      ? await muteVideoInBrowser(file, {
          filename,
          ratio,
          maxSec,
          w: opts.w,
          h: opts.h,
          duration: opts.duration,
          hasAudio: opts.hasAudio,
          onProgress: opts.onProgress,
        })
      : await transcodeVideoInBrowser(file, {
          filename,
          ratio,
          maxSec,
          w: opts.w,
          h: opts.h,
          duration: opts.duration,
          hasAudio: opts.hasAudio,
          audioFile: companionAudio,
          audioFilename: opts.audioFilename,
          muteAudio,
          onProgress: opts.onProgress,
        })
    opts.onLog?.('ok', `FFmpeg.wasm 轉檔完成 (${wasmRes.file.name})`, {
      bytes: wasmRes.blob.size,
      ...wasmRes.meta,
    })
    const sourceHasAudio =
      typeof wasmRes.meta.sourceHasAudio === 'boolean'
        ? wasmRes.meta.sourceHasAudio
        : Boolean(opts.audioFile) || opts.hasAudio === true
    return { ...wasmRes, sourceHasAudio }
  }

  const muteVideoFile = async (
    file: File,
    opts: ProcessVideoOptions = {},
  ): Promise<ProcessedVideoResult> =>
    transcodeVideoFile(file, {
      ...opts,
      muteAudio: true,
      muteOnly: true,
    })

  const resolveMediaUrl = async (
    url: string,
    kind: MediaKind = 'video',
    opts: ResolveMediaOptions = {},
  ): Promise<ResolvedMediaResult> => {
    const ratio = opts.ratio || 'auto'
    const maxSec = opts.maxSec ?? 30
    const audioUrl = typeof opts.audioUrl === 'string' ? opts.audioUrl.trim() : ''
    opts.onProgress?.(audioUrl ? '正在下載分開的畫面同聲音…' : '正在下載媒體連結…')
    opts.onLog?.('req', `POST /api/media/resolve (${kind})`, { url, audioUrl: audioUrl || undefined })

    const health = await getHealth()
    if (kind === 'video' && audioUrl && !health.ytdlp) {
      const videoRaw = await resolveMediaUrl(url, 'video', { ...opts, audioUrl: undefined })
      if (videoRaw.kind !== 'video') {
        throw new MediaProcessorError('畫面連結並非有效影片')
      }
      opts.onProgress?.('正在下載分開的音訊…')
      const audioRaw = await resolveMediaUrl(audioUrl, 'audio', { ...opts, audioUrl: undefined })
      if (audioRaw.kind !== 'audio') {
        throw new MediaProcessorError('音訊連結並非有效音訊')
      }
      const merged = await transcodeVideoFile(videoRaw.file, {
        filename: videoRaw.file.name,
        ratio,
        maxSec,
        audioFile: audioRaw.file,
        audioFilename: audioRaw.file.name,
        onProgress: opts.onProgress,
        onLog: opts.onLog,
      })
      return {
        kind: 'video',
        file: merged.file,
        blob: merged.blob,
        meta: merged.meta,
        sourceHasAudio: merged.sourceHasAudio,
      }
    }

    const res = await fetch('/api/media/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        kind,
        ratio,
        maxSec,
        audioUrl: audioUrl || undefined,
        muteAudio: opts.muteAudio ? true : undefined,
      }),
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    })

    if (!res.ok) {
      const errBody = await safeReadJson(res)
      const errCode = typeof errBody.code === 'string' ? errBody.code : undefined
      const rawErr = typeof errBody.error === 'string' ? errBody.error : `HTTP ${res.status}`
      opts.onLog?.('err', `POST /api/media/resolve → HTTP ${res.status}`, errBody)

      if (res.status === 501 && errCode === 'needs_local_ytdlp') {
        throw new MediaProcessorError(
          '雲端模式不支援直接抓取 Instagram 等社群網頁。請一次過揀本機畫面檔同音訊檔（系統會自動合併），或於本機執行 pnpm dev 貼連結自動下載合併。',
          'needs_local_ytdlp',
        )
      }
      if (res.status === 501 && errCode === 'needs_local_dash_merge') {
        throw new MediaProcessorError(
          '雲端模式請改為一次過揀本機畫面檔同音訊檔，系統會自動合併成一段有聲影片。',
          'needs_local_dash_merge',
        )
      }
      throw new MediaProcessorError(`自動下載失敗：${rawErr}`, errCode)
    }

    const blob = await res.blob()
    const needsTranscode = res.headers.get('X-Media-Needs-Transcode') === '1'
    const isAud = kind === 'audio'
    const fallbackName = isAud ? 'resolved.wav' : 'resolved_24fps_720p.mp4'
    const name = parseCdFilename(res.headers.get('Content-Disposition'), fallbackName)

    if (needsTranscode) {
      opts.onLog?.('poll', `已下載遠端原始檔案（${name}），正以瀏覽器 FFmpeg.wasm 自動轉檔…`, { bytes: blob.size })
      if (isAud) {
        const rawFile = new File([blob], name, { type: blob.type || 'application/octet-stream' })
        const audRes = await transcodeAudioInBrowser(rawFile, {
          filename: name,
          onProgress: opts.onProgress,
        })
        opts.onLog?.('ok', `FFmpeg.wasm 音訊轉檔完成 (${audRes.file.name})`, audRes.result)
        return { kind: 'audio', file: audRes.file, blob: audRes.blob, audio: audRes.result }
      }
      const rawFile = new File([blob], name, { type: blob.type || 'video/mp4' })
      const rawMp4 = await parseMp4Meta(rawFile)
      const vidRes = await transcodeVideoInBrowser(rawFile, {
        filename: name,
        ratio,
        maxSec,
        hasAudio: rawMp4.hasAudio,
        muteAudio: opts.muteAudio,
        onProgress: opts.onProgress,
      })
      const sourceHasAudio =
        typeof vidRes.meta.sourceHasAudio === 'boolean'
          ? vidRes.meta.sourceHasAudio
          : rawMp4.hasAudio === true
      opts.onLog?.('ok', `FFmpeg.wasm 影片轉檔完成 (${vidRes.file.name})`, {
        bytes: vidRes.blob.size,
        ...vidRes.meta,
      })
      return { kind: 'video', file: vidRes.file, blob: vidRes.blob, meta: vidRes.meta, sourceHasAudio }
    }

    if (isAud) {
      const mime: 'audio/wav' | 'audio/mpeg' = blob.type === 'audio/mpeg' ? 'audio/mpeg' : 'audio/wav'
      const ext: '.wav' | '.mp3' = mime === 'audio/mpeg' ? '.mp3' : '.wav'
      const file = new File([blob], name, { type: mime })
      const duration = Number(res.headers.get('X-Media-Duration') || 0) || 0
      const audio: NormalizedAudioResult = {
        blob,
        mime,
        ext,
        duration,
        size: blob.size,
        engine: 'native-ffmpeg',
      }
      opts.onLog?.('ok', `POST /api/media/resolve → 200 (${name})`, { bytes: blob.size, ...audio })
      return { kind: 'audio', file, blob, audio }
    }

    const file = new File([blob], name, { type: blob.type || 'video/mp4' })
    const srcAudioHdr = res.headers.get('X-Media-Source-Has-Audio')
    const sourceHasAudio =
      srcAudioHdr === '1'
        ? true
        : srcAudioHdr === '0'
          ? false
          : res.headers.get('X-Media-Audio-Merged') === '1' || res.headers.get('X-Media-Audio-Fixed') !== '1'
    const meta: TranscodeMeta = {
      ratio: parseRatioHeader(res.headers.get('X-Media-Ratio')),
      width: 0,
      height: 0,
      duration: Number(res.headers.get('X-Media-Duration') || 0) || 0,
      origDuration: Number(res.headers.get('X-Media-Original-Duration') || 0) || 0,
      trimmed: res.headers.get('X-Media-Trimmed') === '1',
      audioFixed: res.headers.get('X-Media-Audio-Fixed') === '1',
      audioMerged: res.headers.get('X-Media-Audio-Merged') === '1',
      audioMuted: res.headers.get('X-Media-Audio-Muted') === '1' || Boolean(opts.muteAudio),
      sourceHasAudio,
      engine: 'native-ffmpeg',
    }
    opts.onLog?.('ok', `POST /api/media/resolve → 200 (${name})`, { bytes: blob.size, ...meta })
    return { kind: 'video', file, blob, meta, sourceHasAudio }
  }

  const extractAudioFromVideo = async (
    file: File,
    optsOrProgress?: TranscodeProgressCallback | ExtractAudioOptions,
  ): Promise<ExtractedAudioResult> => {
    const opts: ExtractAudioOptions =
      typeof optsOrProgress === 'function' ? { onProgress: optsOrProgress } : (optsOrProgress ?? {})
    const health = await getHealth()
    const filename = opts.filename || file.name || 'video.mp4'

    if (health.ffmpeg) {
      opts.onProgress?.('正在以原生 FFmpeg 分離原片音軌…')
      const q = `?filename=${encodeURIComponent(filename)}`
      opts.onLog?.('req', `POST /api/media/extract-audio (${filename})`, {
        bytes: file.size,
        engine: 'native-ffmpeg',
      })

      try {
        const res = await fetch(`/api/media/extract-audio${q}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
        })

        if (res.ok) {
          const blob = await res.blob()
          const fallbackExt = blob.type === 'audio/mpeg' ? '.mp3' : '.wav'
          const outName = parseCdFilename(
            res.headers.get('Content-Disposition'),
            `extracted_audio${fallbackExt}`,
          )
          const outFile = new File([blob], outName, { type: blob.type || 'audio/wav' })
          const duration = Number(res.headers.get('X-Media-Duration') || 0) || 0
          opts.onProgress?.('已分離原片音軌', 100)
          opts.onLog?.('ok', `POST /api/media/extract-audio → 200 (${outName})`, {
            bytes: blob.size,
            duration,
            engine: 'native-ffmpeg',
          })
          return { file: outFile, duration, engine: 'native-ffmpeg' }
        }

        const errBody = await safeReadJson(res)
        const errCode = typeof errBody.code === 'string' ? errBody.code : undefined
        const errMsg = typeof errBody.error === 'string' ? errBody.error : `HTTP ${res.status}`

        if (res.status === 422 || errCode === 'no_audio_track') {
          opts.onLog?.('poll', `POST /api/media/extract-audio → HTTP ${res.status} (${errMsg})`)
          throw new MediaProcessorError(errMsg || '呢段影片沒有音軌可供分離。', errCode || 'no_audio_track')
        }

        if (res.status === 501 || errCode === 'use_browser_transcode') {
          opts.onLog?.('poll', '原生 FFmpeg 不可用，自動切換瀏覽器 FFmpeg.wasm 分離音軌')
        } else {
          opts.onLog?.('err', `POST /api/media/extract-audio → HTTP ${res.status}`, errBody)
          throw new MediaProcessorError(`分離音軌失敗：${errMsg}`, errCode)
        }
      } catch (err) {
        if (err instanceof MediaProcessorError) throw err
        opts.onLog?.(
          'poll',
          `原生拆音連線失敗，自動切換瀏覽器 FFmpeg.wasm：${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    // Browser FFmpeg.wasm fallback
    const probed = await parseMp4Meta(file)
    if (probed.hasAudio === false) {
      throw new MediaProcessorError('呢段影片沒有音軌可供分離。', 'no_audio_track')
    }
    opts.onLog?.('req', `FFmpeg.wasm 瀏覽器分離音軌 (${filename})`, { bytes: file.size, engine: 'ffmpeg-wasm' })
    try {
      const wasmRes = await transcodeAudioInBrowser(file, {
        filename,
        onProgress: opts.onProgress,
      })
      opts.onLog?.('ok', `FFmpeg.wasm 音軌分離完成 (${wasmRes.file.name})`, {
        bytes: wasmRes.blob.size,
        duration: wasmRes.result.duration,
        engine: 'ffmpeg-wasm',
      })
      return {
        file: wasmRes.file,
        duration: wasmRes.result.duration,
        engine: 'ffmpeg-wasm',
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/沒有音軌/.test(msg)) {
        throw new MediaProcessorError(msg, 'no_audio_track')
      }
      throw err
    }
  }

  const muxAudioIntoVideo = async (
    videoFile: File | Blob,
    audioFile: File | Blob,
    opts: MuxAudioOptions = {},
  ): Promise<MuxedAudioResult> => {
    const health = await getHealth()
    const mode: MuxAudioMode = opts.mode === 'mix' ? 'mix' : 'replace'
    const offsetSec = Number.isFinite(opts.offsetSec) ? Number(opts.offsetSec) : 0
    const audioGain = Number.isFinite(opts.audioGain) ? Number(opts.audioGain) : 1
    const originalGain = Number.isFinite(opts.originalGain) ? Number(opts.originalGain) : 0.25
    const filename = opts.filename || (videoFile instanceof File ? videoFile.name : 'video.mp4')
    const audioFilename = opts.audioFilename || (audioFile instanceof File ? audioFile.name : 'audio.wav')

    if (health.ffmpeg) {
      opts.onProgress?.('本機原生 FFmpeg 無損合音中…')
      opts.onLog?.('req', `POST /api/media/mux-audio (${filename})`, {
        videoBytes: videoFile.size,
        audioBytes: audioFile.size,
        mode,
        offsetSec,
        audioGain,
        originalGain,
        engine: 'native-ffmpeg',
      })

      try {
        const fd = new FormData()
        fd.append('video', videoFile, filename)
        fd.append('audio', audioFile, audioFilename)
        fd.append('mode', mode)
        fd.append('offsetSec', String(offsetSec))
        fd.append('audioGain', String(audioGain))
        fd.append('originalGain', String(originalGain))
        fd.append('filename', filename)

        const res = await fetch('/api/media/mux-audio', {
          method: 'POST',
          body: fd,
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
        })

        if (res.ok) {
          const blob = await res.blob()
          const outName = parseCdFilename(res.headers.get('Content-Disposition'), 'video_muxed.mp4')
          const outFile = new File([blob], outName, { type: 'video/mp4' })
          const duration = Number(res.headers.get('X-Media-Duration') || 0) || 0
          const hdrMode = res.headers.get('X-Media-Mux-Mode') === 'mix' ? 'mix' : 'replace'
          const videoCopied = res.headers.get('X-Media-Video-Copied') !== '0'
          const meta: MuxAudioMeta = {
            duration,
            mode: hdrMode,
            offsetSec,
            videoCopied,
            engine: 'native-ffmpeg',
          }
          opts.onProgress?.('無損合音完成', 100)
          opts.onLog?.('ok', `POST /api/media/mux-audio → 200 (${outName})`, {
            bytes: blob.size,
            ...meta,
          })
          return { file: outFile, blob, meta }
        }

        const errBody = await safeReadJson(res)
        const errCode = typeof errBody.code === 'string' ? errBody.code : undefined
        const errMsg = typeof errBody.error === 'string' ? errBody.error : `HTTP ${res.status}`

        if (res.status === 422 || errCode === 'no_audio_track') {
          opts.onLog?.('err', `POST /api/media/mux-audio → HTTP ${res.status} (${errMsg})`)
          throw new MediaProcessorError(errMsg || '所選檔案沒有可用音軌。', errCode || 'no_audio_track')
        }

        if (res.status === 501 || errCode === 'use_browser_transcode') {
          opts.onLog?.('poll', '原生 FFmpeg 不可用，自動切換瀏覽器 FFmpeg.wasm 無損合音')
        } else {
          opts.onLog?.('err', `POST /api/media/mux-audio → HTTP ${res.status}`, errBody)
          throw new MediaProcessorError(`無損合音失敗：${errMsg}`, errCode)
        }
      } catch (err) {
        if (err instanceof MediaProcessorError) throw err
        opts.onLog?.(
          'poll',
          `原生合音連線失敗，自動切換瀏覽器 FFmpeg.wasm：${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    opts.onLog?.('req', `FFmpeg.wasm 瀏覽器無損合音 (${filename})`, {
      videoBytes: videoFile.size,
      audioBytes: audioFile.size,
      mode,
      offsetSec,
      audioGain,
      originalGain,
      engine: 'ffmpeg-wasm',
    })
    try {
      const wasmRes = await muxAudioInBrowser(videoFile, audioFile, {
        filename,
        audioFilename,
        mode,
        offsetSec,
        audioGain,
        originalGain,
        onProgress: opts.onProgress,
      })
      opts.onLog?.('ok', `FFmpeg.wasm 無損合音完成 (${wasmRes.file.name})`, {
        bytes: wasmRes.blob.size,
        ...wasmRes.meta,
      })
      return { file: wasmRes.file, blob: wasmRes.blob, meta: wasmRes.meta }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/沒有可用音軌/.test(msg)) {
        throw new MediaProcessorError(msg, 'no_audio_track')
      }
      throw err
    }
  }

  return {
    getHealth,
    transcodeVideoFile,
    muteVideoFile,
    resolveMediaUrl,
    extractAudioFromVideo,
    muxAudioIntoVideo,
    compareClipsMedia,
  }
}

const COMPARE_MAX_STAMPS = 30
const COMPARE_MAX_COLS_PER_BAND = 10

const ROLE_VISUAL: Record<ClipCompareRole, { tag: string; accent: string; badgeBg: string; text: string }> = {
  reference: { tag: 'REF', accent: '#3b82f6', badgeBg: '#1d3b6b', text: '#93c5fd' },
  generated: { tag: 'GEN A', accent: '#10b981', badgeBg: '#124234', text: '#6ee7b7' },
  generated_b: { tag: 'GEN B', accent: '#f59e0b', badgeBg: '#4c3210', text: '#fcd34d' },
}

function clampCompareInterval(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 1
  return Math.max(0.2, Math.min(60, Math.round(n * 100) / 100))
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) lo = mid
    else hi = mid - 1
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : '…'
}

async function waitForVideoMetadata(video: HTMLVideoElement, srcUrl: string, timeoutMs = 12000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const done = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      video.removeEventListener('loadeddata', onLoaded)
      video.removeEventListener('loadedmetadata', onMeta)
      video.removeEventListener('error', onErr)
      if (err) reject(err)
      else resolve()
    }
    const onLoaded = () => done()
    const onMeta = () => {
      if (video.readyState >= 2) done()
    }
    const onErr = () => done(new Error('瀏覽器無法解碼此影片檔案（請確認為有效 MP4 / WebM / MOV）。'))
    const timer = setTimeout(() => {
      if (video.readyState >= 1 && video.videoWidth > 0) done()
      else done(new Error('讀取影片中繼資料逾時，請確認檔案未損毀。'))
    }, timeoutMs)
    video.addEventListener('loadeddata', onLoaded, { once: true })
    video.addEventListener('loadedmetadata', onMeta, { once: true })
    video.addEventListener('error', onErr, { once: true })
    video.src = srcUrl
    video.load()
  })
}

async function seekVideoTo(video: HTMLVideoElement, targetSec: number, timeoutMs = 6000): Promise<void> {
  const clamped = Math.max(0, targetSec)
  if (Math.abs(video.currentTime - clamped) < 0.015 && video.readyState >= 2) return
  const seekVal = clamped === 0 && video.currentTime === 0 && video.readyState < 2 ? 0.001 : clamped
  await new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('loadeddata', onSeeked)
      video.removeEventListener('error', onErr)
      resolve()
    }
    const onSeeked = () => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => done())
      } else {
        done()
      }
    }
    const onErr = () => done()
    const timer = setTimeout(done, timeoutMs)
    video.addEventListener('seeked', onSeeked, { once: true })
    video.addEventListener('loadeddata', onSeeked, { once: true })
    video.addEventListener('error', onErr, { once: true })
    try {
      video.currentTime = seekVal
    } catch {
      done()
    }
  })
}

export async function compareClipsInBrowser(
  opts: CompareClipsMediaOptions,
): Promise<ClipCompareWebResult> {
  if (typeof document === 'undefined') {
    throw new MediaProcessorError('瀏覽器對比引擎僅可於用戶端瀏覽器執行。', 'browser_only')
  }
  if (!(opts.reference instanceof Blob) || opts.reference.size <= 0) {
    throw new MediaProcessorError('請先選擇參考原片（REF）。', 'missing_reference')
  }
  if (!(opts.generated instanceof Blob) || opts.generated.size <= 0) {
    throw new MediaProcessorError('請先選擇生成成片（GEN A）。', 'missing_generated')
  }

  const reqInterval = clampCompareInterval(opts.intervalSec ?? 1)
  const inputs: Array<{ role: ClipCompareRole; label: string; blob: Blob; name: string }> = [
    {
      role: 'reference',
      label: (opts.referenceLabel || opts.referenceName || 'REF').trim() || 'REF',
      blob: opts.reference,
      name: opts.referenceName || 'reference.mp4',
    },
    {
      role: 'generated',
      label: (opts.generatedLabel || opts.generatedName || 'GEN A').trim() || 'GEN A',
      blob: opts.generated,
      name: opts.generatedName || 'generated.mp4',
    },
  ]
  if (opts.generatedB instanceof Blob && opts.generatedB.size > 0) {
    inputs.push({
      role: 'generated_b',
      label: (opts.generatedBLabel || opts.generatedBName || 'GEN B').trim() || 'GEN B',
      blob: opts.generatedB,
      name: opts.generatedBName || 'generated_b.mp4',
    })
  }

  const createdUrls: string[] = []
  const createdVideos: HTMLVideoElement[] = []

  try {
    opts.onProgress?.('瀏覽器讀取影片中繼資料…', 8)

    const loaded = await Promise.all(
      inputs.map(async (item) => {
        let mp4Meta: Awaited<ReturnType<typeof parseMp4Meta>> | null = null
        try {
          mp4Meta = await parseMp4Meta(item.blob)
        } catch {
          mp4Meta = null
        }

        const url = URL.createObjectURL(item.blob)
        createdUrls.push(url)

        const video = document.createElement('video')
        video.muted = true
        video.playsInline = true
        video.preload = 'auto'
        createdVideos.push(video)

        await waitForVideoMetadata(video, url)

        const width = video.videoWidth || 0
        const height = video.videoHeight || 0
        const rawDur =
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : mp4Meta?.videoDur && mp4Meta.videoDur > 0
              ? mp4Meta.videoDur
              : 0
        const duration = round2(rawDur)
        const fps = mp4Meta?.fps && Number.isFinite(mp4Meta.fps) ? round2(mp4Meta.fps) : 0
        const hasAudio = typeof mp4Meta?.hasAudio === 'boolean' ? mp4Meta.hasAudio : true

        return {
          ...item,
          video,
          width,
          height,
          duration,
          fps,
          hasAudio,
        }
      }),
    )

    const maxDur = Math.max(...loaded.map((c) => c.duration), 0.1)
    let effectiveInterval = reqInterval
    const rawCount = Math.floor(Math.max(0, maxDur - 0.05) / effectiveInterval) + 1
    if (rawCount > COMPARE_MAX_STAMPS) {
      effectiveInterval = round2(Math.max(reqInterval, maxDur / COMPARE_MAX_STAMPS))
    }

    const timestamps: number[] = []
    for (let t = 0; t < maxDur - 0.05 && timestamps.length < COMPARE_MAX_STAMPS; t += effectiveInterval) {
      timestamps.push(round2(t))
    }
    if (!timestamps.length) timestamps.push(0)

    const refClip = loaded[0]!
    const aspect = refClip.width > 0 && refClip.height > 0 ? refClip.height / refClip.width : 9 / 16
    const isPortrait = aspect > 1.05
    const tileW = isPortrait ? 210 : 280
    const tileH = Math.max(120, Math.min(340, Math.round(tileW * Math.max(0.45, Math.min(1.85, aspect)))))

    const bands: number[][] = []
    for (let i = 0; i < timestamps.length; i += COMPARE_MAX_COLS_PER_BAND) {
      bands.push(timestamps.slice(i, i + COMPARE_MAX_COLS_PER_BAND))
    }

    const maxCols = Math.max(...bands.map((b) => b.length), 1)
    const pad = 16
    const leftLabelW = 164
    const topBannerH = 42
    const bandHeaderH = 30
    const rowGap = 6
    const colGap = 6
    const bandGap = 18
    const rowsPerBand = loaded.length

    const bandHeight = bandHeaderH + rowsPerBand * tileH + Math.max(0, rowsPerBand - 1) * rowGap
    const canvasW = pad * 2 + leftLabelW + maxCols * tileW + Math.max(0, maxCols - 1) * colGap
    const canvasH =
      pad * 2 + topBannerH + bands.length * bandHeight + Math.max(0, bands.length - 1) * bandGap

    const canvas = document.createElement('canvas')
    canvas.width = canvasW
    canvas.height = canvasH
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      throw new MediaProcessorError('無法初始化瀏覽器 Canvas 2D 繪圖環境。', 'canvas_unavailable')
    }

    // Dark obsidian slate background
    ctx.fillStyle = '#090b10'
    ctx.fillRect(0, 0, canvasW, canvasH)

    // Top title banner
    ctx.fillStyle = '#121622'
    ctx.fillRect(pad, pad, canvasW - pad * 2, topBannerH - 6)
    ctx.strokeStyle = '#ffffff1f'
    ctx.lineWidth = 1
    ctx.strokeRect(pad + 0.5, pad + 0.5, canvasW - pad * 2 - 1, topBannerH - 7)

    ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace'
    ctx.fillStyle = '#f8fafc'
    ctx.textBaseline = 'middle'
    ctx.fillText(
      `MUSE CLIP COMPARE · ${loaded.length} CLIPS · ${timestamps.length} FRAMES @ ${effectiveInterval}s (BROWSER CANVAS)`,
      pad + 12,
      pad + (topBannerH - 6) / 2,
    )

    const totalCaptures = loaded.length * timestamps.length
    let captured = 0

    for (let bIdx = 0; bIdx < bands.length; bIdx++) {
      const band = bands[bIdx]!
      const bandY = pad + topBannerH + bIdx * (bandHeight + bandGap)

      // Timestamp header row
      ctx.fillStyle = '#141926'
      ctx.fillRect(pad, bandY, leftLabelW - colGap, bandHeaderH - 4)
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
      ctx.fillStyle = '#94a3b8'
      ctx.textBaseline = 'middle'
      ctx.fillText(
        bands.length > 1 ? `STRIP ${bIdx + 1}/${bands.length}` : 'CLIP / TIME',
        pad + 10,
        bandY + (bandHeaderH - 4) / 2,
      )

      for (let cIdx = 0; cIdx < band.length; cIdx++) {
        const ts = band[cIdx]!
        const cellX = pad + leftLabelW + cIdx * (tileW + colGap)
        ctx.fillStyle = '#141926'
        ctx.fillRect(cellX, bandY, tileW, bandHeaderH - 4)
        ctx.font = '700 12px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.fillStyle = '#e2e8f0'
        ctx.fillText(`t = ${ts.toFixed(1)}s`, cellX + 8, bandY + (bandHeaderH - 4) / 2)
      }

      // Rows for each clip
      for (let rIdx = 0; rIdx < loaded.length; rIdx++) {
        const clip = loaded[rIdx]!
        const vis = ROLE_VISUAL[clip.role]
        const rowY = bandY + bandHeaderH + rIdx * (tileH + rowGap)

        // Left role label cell
        ctx.fillStyle = '#10141f'
        ctx.fillRect(pad, rowY, leftLabelW - colGap, tileH)
        ctx.fillStyle = vis.accent
        ctx.fillRect(pad, rowY, 4, tileH)

        // Role badge pill
        ctx.fillStyle = vis.badgeBg
        ctx.fillRect(pad + 12, rowY + 12, 56, 20)
        ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.fillStyle = vis.text
        ctx.textBaseline = 'middle'
        ctx.fillText(vis.tag, pad + 18, rowY + 22)

        // Clip label & specs
        ctx.font = '600 12px system-ui, -apple-system, sans-serif'
        ctx.fillStyle = '#f1f5f9'
        ctx.fillText(truncateText(ctx, clip.label, leftLabelW - 26), pad + 12, rowY + 50)

        ctx.font = '500 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.fillStyle = '#94a3b8'
        const resText = clip.width && clip.height ? `${clip.width}×${clip.height}` : '—'
        ctx.fillText(`${clip.duration.toFixed(2)}s`, pad + 12, rowY + 72)
        ctx.fillText(resText, pad + 12, rowY + 90)
        if (clip.fps > 0) {
          ctx.fillText(`${clip.fps} fps`, pad + 12, rowY + 108)
        }

        // Frame cells
        for (let cIdx = 0; cIdx < band.length; cIdx++) {
          const ts = band[cIdx]!
          const cellX = pad + leftLabelW + cIdx * (tileW + colGap)
          ctx.fillStyle = '#06070b'
          ctx.fillRect(cellX, rowY, tileW, tileH)

          if (clip.duration <= 0 || ts > clip.duration + 0.05) {
            ctx.fillStyle = '#11141e'
            ctx.fillRect(cellX, rowY, tileW, tileH)
            ctx.strokeStyle = '#ffffff14'
            ctx.strokeRect(cellX + 0.5, rowY + 0.5, tileW - 1, tileH - 1)
            ctx.font = '700 13px ui-monospace, SFMono-Regular, Menlo, monospace'
            ctx.fillStyle = '#64748b'
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText('END', cellX + tileW / 2, rowY + tileH / 2)
            ctx.textAlign = 'left'
          } else {
            const seekTarget = Math.min(ts, Math.max(0, clip.duration - 0.04))
            await seekVideoTo(clip.video, seekTarget)

            const vw = clip.video.videoWidth || clip.width || tileW
            const vh = clip.video.videoHeight || clip.height || tileH
            const scale = Math.min(tileW / vw, tileH / vh)
            const dw = Math.round(vw * scale)
            const dh = Math.round(vh * scale)
            const dx = cellX + Math.floor((tileW - dw) / 2)
            const dy = rowY + Math.floor((tileH - dh) / 2)
            try {
              ctx.drawImage(clip.video, dx, dy, dw, dh)
            } catch {
              ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
              ctx.fillStyle = '#94a3b8'
              ctx.fillText('FRAME N/A', cellX + 10, rowY + tileH / 2)
            }
            ctx.strokeStyle = `${vis.accent}55`
            ctx.lineWidth = 1
            ctx.strokeRect(cellX + 0.5, rowY + 0.5, tileW - 1, tileH - 1)
          }

          captured++
          const pct = Math.min(94, 14 + Math.round((captured / Math.max(1, totalCaptures)) * 80))
          opts.onProgress?.(`瀏覽器擷取對比影格 ${captured}/${totalCaptures}…`, pct)
        }
      }
    }

    opts.onProgress?.('輸出對比長圖 JPEG…', 96)
    const contactSheetDataUrl = canvas.toDataURL('image/jpeg', 0.88)

    const entries: ClipCompareEntry[] = loaded.map((clip) => ({
      role: clip.role,
      label: clip.label,
      duration_sec: clip.duration,
      fps: clip.fps,
      resolution: clip.width && clip.height ? `${clip.width}x${clip.height}` : 'unknown',
      width: clip.width,
      height: clip.height,
      has_audio: clip.hasAudio,
      audio: null,
    }))

    opts.onProgress?.('瀏覽器快速對比完成', 100)
    return {
      tool: 'muse_compare_clips',
      engine: 'browser-canvas',
      interval_sec: effectiveInterval,
      timestamps_sec: timestamps,
      contact_sheet_data_url: contactSheetDataUrl,
      clips: entries,
      person_count: {
        automated: false,
        method: null,
        note: '瀏覽器快速對比模式：已輸出多幀並排對比長圖及片長／解像度指標；平均與峰值音量 dB 及爆音統計僅於本機 pnpm dev 原生 FFmpeg 引擎提供。請直接目視長圖檢查每幀人數與角色一致度。',
      },
    }
  } finally {
    for (const v of createdVideos) {
      try {
        v.pause()
        v.removeAttribute('src')
        v.load()
      } catch {}
    }
    for (const url of createdUrls) {
      try {
        URL.revokeObjectURL(url)
      } catch {}
    }
  }
}

export async function compareClipsMedia(
  opts: CompareClipsMediaOptions,
): Promise<ClipCompareWebResult> {
  if (!(opts.reference instanceof Blob) || opts.reference.size <= 0) {
    throw new MediaProcessorError('請先選擇參考原片（REF）。', 'missing_reference')
  }
  if (!(opts.generated instanceof Blob) || opts.generated.size <= 0) {
    throw new MediaProcessorError('請先選擇生成成片（GEN A）。', 'missing_generated')
  }

  const intervalSec = clampCompareInterval(opts.intervalSec ?? 1)
  const health = await getMediaHealth()

  if (health.runtime === 'node' && health.ffmpeg) {
    opts.onProgress?.('本機原生 FFmpeg 生成對比長圖與音量指標…', 20)
    opts.onLog?.('req', 'POST /api/media/compare-clips', {
      clips: opts.generatedB ? 3 : 2,
      intervalSec,
      engine: 'native-ffmpeg',
    })

    try {
      const fd = new FormData()
      const refName = opts.referenceName || (opts.reference instanceof File ? opts.reference.name : 'reference.mp4')
      const genName = opts.generatedName || (opts.generated instanceof File ? opts.generated.name : 'generated.mp4')
      fd.append('reference', opts.reference, refName)
      fd.append('generated', opts.generated, genName)
      if (opts.generatedB instanceof Blob && opts.generatedB.size > 0) {
        const genBName =
          opts.generatedBName || (opts.generatedB instanceof File ? opts.generatedB.name : 'generated_b.mp4')
        fd.append('generatedB', opts.generatedB, genBName)
      }
      fd.append('intervalSec', String(intervalSec))
      if (opts.referenceLabel?.trim()) fd.append('referenceLabel', opts.referenceLabel.trim())
      if (opts.generatedLabel?.trim()) fd.append('generatedLabel', opts.generatedLabel.trim())
      if (opts.generatedB && opts.generatedBLabel?.trim()) {
        fd.append('generatedBLabel', opts.generatedBLabel.trim())
      }

      const res = await fetch('/api/media/compare-clips', {
        method: 'POST',
        body: fd,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })

      if (res.ok) {
        const data = (await res.json()) as ClipCompareWebResult
        if (!data || typeof data.contact_sheet_data_url !== 'string' || !data.contact_sheet_data_url.startsWith('data:image/')) {
          throw new MediaProcessorError('對比端點回傳格式異常（缺少對比長圖）。', 'invalid_compare_response')
        }
        opts.onProgress?.('原生 FFmpeg 對比完成', 100)
        opts.onLog?.('ok', `POST /api/media/compare-clips → 200 (${data.clips.length} 段 · ${data.timestamps_sec.length} 幀)`, {
          engine: data.engine,
          intervalSec: data.interval_sec,
        })
        return data
      }

      const errBody = await safeReadJson(res)
      const errCode = typeof errBody.code === 'string' ? errBody.code : undefined
      const errMsg = typeof errBody.error === 'string' ? errBody.error : `HTTP ${res.status}`

      if (res.status === 501 || errCode === 'use_browser_compare') {
        opts.onLog?.('poll', '雲端／無原生 FFmpeg，自動切換瀏覽器快速對比模式')
      } else {
        opts.onLog?.('err', `POST /api/media/compare-clips → HTTP ${res.status}`, errBody)
        throw new MediaProcessorError(`影片對比失敗：${errMsg}`, errCode)
      }
    } catch (err) {
      if (err instanceof MediaProcessorError) throw err
      opts.onLog?.(
        'poll',
        `原生對比連線失敗，自動切換瀏覽器快速對比：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  opts.onLog?.('req', '瀏覽器 Canvas 快速對比', {
    clips: opts.generatedB ? 3 : 2,
    intervalSec,
    engine: 'browser-canvas',
  })
  const fallbackRes = await compareClipsInBrowser({ ...opts, intervalSec })
  opts.onLog?.('ok', `瀏覽器快速對比完成 (${fallbackRes.clips.length} 段 · ${fallbackRes.timestamps_sec.length} 幀)`, {
    engine: fallbackRes.engine,
    intervalSec: fallbackRes.interval_sec,
  })
  return fallbackRes
}
