import type { FFmpeg } from '@ffmpeg/ffmpeg'
import type { MuxAudioMeta, MuxAudioMode, NormalizedAudioResult, TranscodeMeta } from '#shared/types/media'
import {
  AUDIO_SAMPLE_RATE,
  MAX_IN_VID_SEC,
  SAMPLES_PER_24FPS_FRAME,
  VALID_720P,
  parseMp4Buffer,
  pick720pTarget,
} from '#shared/utils/mp4-meta'

export type TranscodeProgressCallback = (stage: string, pct?: number) => void

export interface BrowserTranscodeVideoOptions {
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
  onProgress?: TranscodeProgressCallback
}

export interface BrowserTranscodeVideoResult {
  file: File
  blob: Blob
  meta: TranscodeMeta
}

export interface BrowserTranscodeAudioOptions {
  filename?: string
  onProgress?: TranscodeProgressCallback
}

export interface BrowserTranscodeAudioResult {
  file: File
  blob: Blob
  result: NormalizedAudioResult
}

export interface BrowserMuxAudioOptions {
  filename?: string
  audioFilename?: string
  mode?: MuxAudioMode
  offsetSec?: number
  audioGain?: number
  originalGain?: number
  onProgress?: TranscodeProgressCallback
}

export interface BrowserMuxAudioResult {
  file: File
  blob: Blob
  duration: number
  mode: MuxAudioMode
  meta: MuxAudioMeta
}

const MAX_AUDIO_BYTES = 120 * 1024 * 1024
const CORE_VERSION = '0.13.0'
const CORE_CDN_BASES = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/umd`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/umd`,
] as const

let ffmpegInstance: FFmpeg | null = null
let loadPromise: Promise<FFmpeg> | null = null
let execQueue: Promise<unknown> = Promise.resolve()
let jobSeq = 0

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = execQueue.then(fn, fn)
  execQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

function safeExt(filename: string | undefined, fallback: string): string {
  const m = String(filename || '').match(/(\.[A-Za-z0-9]{1,6})$/)
  return m ? m[1]!.toLowerCase() : fallback
}

function baseStem(filename: string | undefined, fallback: string): string {
  const clean = String(filename || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return clean || fallback
}

function toUint8Array(data: Uint8Array | string): Uint8Array {
  if (data instanceof Uint8Array) return data
  return new TextEncoder().encode(data)
}

function toBlobPartBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes)
  return out
}

async function probeVideoBlobInDom(blob: Blob): Promise<{ w: number; h: number; duration: number | null }> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return { w: 0, h: 0, duration: null }
  }
  const url = URL.createObjectURL(blob)
  try {
    return await new Promise((resolve) => {
      const v = document.createElement('video')
      v.muted = true
      v.playsInline = true
      v.preload = 'metadata'
      v.src = url
      let done = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (res: { w: number; h: number; duration: number | null }) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        try {
          v.pause()
          v.removeAttribute('src')
          v.load()
        } catch {}
        resolve(res)
      }
      v.addEventListener(
        'loadedmetadata',
        () => {
          finish({
            w: v.videoWidth || 0,
            h: v.videoHeight || 0,
            duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null,
          })
        },
        { once: true },
      )
      v.addEventListener('error', () => finish({ w: 0, h: 0, duration: null }), { once: true })
      timer = setTimeout(() => finish({ w: 0, h: 0, duration: null }), 3500)
    })
  } finally {
    try {
      URL.revokeObjectURL(url)
    } catch {}
  }
}

async function probeAudioBlobDuration(blob: Blob): Promise<number> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return 0
  const url = URL.createObjectURL(blob)
  try {
    return await new Promise((resolve) => {
      const a = document.createElement('audio')
      a.preload = 'metadata'
      a.src = url
      let done = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (d: number) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        try {
          a.pause()
          a.removeAttribute('src')
          a.load()
        } catch {}
        resolve(d)
      }
      a.addEventListener(
        'loadedmetadata',
        () => finish(Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 0),
        { once: true },
      )
      a.addEventListener('error', () => finish(0), { once: true })
      timer = setTimeout(() => finish(0), 3000)
    })
  } finally {
    try {
      URL.revokeObjectURL(url)
    } catch {}
  }
}

async function loadFfmpegSingleton(onProgress?: TranscodeProgressCallback): Promise<FFmpeg> {
  if (typeof window === 'undefined') {
    throw new Error('FFmpeg.wasm 僅支援於瀏覽器環境執行。')
  }
  if (ffmpegInstance?.loaded) return ffmpegInstance
  if (loadPromise) {
    onProgress?.('等待 FFmpeg.wasm 載入…')
    return loadPromise
  }

  const pending = (async () => {
    onProgress?.('載入 FFmpeg.wasm…', 0)
    const [{ FFmpeg: FFmpegCtor }, { toBlobURL }] = await Promise.all([
      import('@ffmpeg/ffmpeg'),
      import('@ffmpeg/util'),
    ])

    const errors: string[] = []
    for (const base of CORE_CDN_BASES) {
      const ff = new FFmpegCtor()
      let coreURL = ''
      let wasmURL = ''
      try {
        coreURL = await toBlobURL(`${base}/ffmpeg-core.js`, 'text/javascript')
        wasmURL = await toBlobURL(
          `${base}/ffmpeg-core.wasm`,
          'application/wasm',
          true,
          (ev) => {
            if (ev.total > 0 && Number.isFinite(ev.received)) {
              const pct = Math.max(0, Math.min(100, Math.round((ev.received / ev.total) * 100)))
              onProgress?.('下載 FFmpeg.wasm 核心…', pct)
            } else if (ev.received > 0) {
              onProgress?.(`下載 FFmpeg.wasm 核心… (${(ev.received / (1024 * 1024)).toFixed(1)} MB)`)
            }
          },
        )
        onProgress?.('初始化 FFmpeg.wasm…', 99)
        await ff.load({ coreURL, wasmURL })
        ffmpegInstance = ff
        onProgress?.('FFmpeg.wasm 已就緒', 100)
        return ff
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        errors.push(`${base}: ${msg}`)
        try {
          ff.terminate()
        } catch {}
        if (coreURL) {
          try {
            URL.revokeObjectURL(coreURL)
          } catch {}
        }
        if (wasmURL) {
          try {
            URL.revokeObjectURL(wasmURL)
          } catch {}
        }
      }
    }

    throw new Error(`無法載入 FFmpeg.wasm 核心（已嘗試 jsDelivr 與 unpkg）：${errors[0] || '未知錯誤'}`)
  })()

  loadPromise = pending
  try {
    return await pending
  } finally {
    if (loadPromise === pending) loadPromise = null
  }
}

export async function transcodeVideoInBrowser(
  file: File | Blob,
  opts: BrowserTranscodeVideoOptions = {},
): Promise<BrowserTranscodeVideoResult> {
  return enqueue(async () => {
    const ff = await loadFfmpegSingleton(opts.onProgress)
    const { fetchFile } = await import('@ffmpeg/util')

    const limit = Math.max(4, Math.min(MAX_IN_VID_SEC, Math.floor(opts.maxSec ?? MAX_IN_VID_SEC)))
    const filename = opts.filename || (file instanceof File ? file.name : 'video.mp4')
    const ext = safeExt(filename, '.mp4')
    const muteAudio = Boolean(opts.muteAudio)
    const hasCompanionHint = Boolean(opts.audioFile)
    const id = ++jobSeq
    const inVfs = `in_${id}${ext}`
    const companion = muteAudio ? null : (opts.audioFile || null)
    const audioExt = safeExt(
      opts.audioFilename || (companion instanceof File ? companion.name : ''),
      '.m4a',
    )
    const ainVfs = companion ? `ain_${id}${audioExt}` : ''
    const vtmpVfs = `vtmp_${id}.mp4`
    const outVfs = `out_${id}.mp4`

    let w = opts.w ?? 0
    let h = opts.h ?? 0
    let origDuration = typeof opts.duration === 'number' && Number.isFinite(opts.duration) && opts.duration > 0
      ? opts.duration
      : 0

    if (!w || !h || !origDuration) {
      const dom = await probeVideoBlobInDom(file)
      if (!w && dom.w) w = dom.w
      if (!h && dom.h) h = dom.h
      if (!origDuration && dom.duration) origDuration = dom.duration
    }

    const inputBytes = await fetchFile(file)
    const inMeta = parseMp4Buffer(inputBytes)
    if (!origDuration && inMeta.videoDur && inMeta.videoDur > 0) {
      origDuration = inMeta.videoDur
    }

    const ro = pick720pTarget(w, h, opts.ratio)
    const trimmed = origDuration > limit + 0.05

    const logLines: string[] = []
    let currentStage = '轉檔 24fps 視訊…'
    let inStep1 = false
    let step1HasAudio = false
    const onLog = ({ message }: { type: string; message: string }) => {
      if (message) {
        if (inStep1 && /Stream #0:\d+[^\n]*Audio:/i.test(message)) {
          step1HasAudio = true
        }
        logLines.push(message)
        if (logLines.length > 80) logLines.shift()
      }
    }
    const onProg = ({ progress }: { progress: number; time: number }) => {
      if (typeof progress === 'number' && Number.isFinite(progress)) {
        const pct = Math.max(0, Math.min(100, Math.round(progress * 100)))
        opts.onProgress?.(currentStage, pct)
      }
    }

    ff.on('log', onLog)
    ff.on('progress', onProg)

    try {
      await ff.writeFile(inVfs, inputBytes)
      if (companion && ainVfs) {
        opts.onProgress?.('合併 Instagram 分開的畫面同聲音…')
        await ff.writeFile(ainVfs, await fetchFile(companion))
      }

      // Step 1: Strict CFR 24/1 fps video-only transcode
      currentStage = '轉檔 24fps 視訊…'
      opts.onProgress?.(currentStage, 0)
      const vf = `scale=${ro.w}:${ro.h}:force_original_aspect_ratio=decrease,`
        + `pad=${ro.w}:${ro.h}:(ow-iw)/2:(oh-ih)/2,fps=24:round=near,setsar=1,setpts=PTS-STARTPTS`

      const buildStep1Args = (cfrFlag: '-fps_mode' | '-vsync') => [
        '-i', inVfs,
        '-map', '0:v:0',
        '-an', '-sn', '-dn',
        '-vf', vf,
        '-r', '24',
        cfrFlag, 'cfr',
        '-video_track_timescale', '24000',
        '-metadata:s:v:0', 'rotate=0',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-preset', 'ultrafast',
        '-crf', '23',
        '-t', String(limit),
        '-frames:v', String(limit * 24),
        '-movflags', '+faststart',
        vtmpVfs,
      ]

      logLines.length = 0
      inStep1 = true
      step1HasAudio = false
      let rc1 = await ff.exec(buildStep1Args('-fps_mode'))
      if (rc1 !== 0 && logLines.some((l) => /unrecognized option.*fps_mode/i.test(l))) {
        logLines.length = 0
        step1HasAudio = false
        rc1 = await ff.exec(buildStep1Args('-vsync'))
      }
      inStep1 = false
      if (rc1 !== 0) {
        const tail = logLines.slice(-4).join(' | ').slice(0, 240)
        throw new Error(`FFmpeg.wasm 視訊轉檔失敗（code ${rc1}）${tail ? `：${tail}` : ''}`)
      }

      const vBytes = toUint8Array(await ff.readFile(vtmpVfs))
      if (!vBytes.byteLength) {
        throw new Error('FFmpeg.wasm 視訊轉檔輸出為空。')
      }
      const vMeta = parseMp4Buffer(vBytes)
      const videoFrames = vMeta.videoFrames ?? 0
      const videoDur = vMeta.videoDur && vMeta.videoDur > 0
        ? vMeta.videoDur
        : (videoFrames > 0 ? videoFrames / 24 : Math.min(origDuration || limit, limit))
      const nSamples = videoFrames > 0
        ? videoFrames * SAMPLES_PER_24FPS_FRAME
        : Math.max(1, Math.ceil((videoDur || limit) * AUDIO_SAMPLE_RATE))

      // Step 2: Sample-exact 48kHz stereo AAC audio alignment + -c:v copy
      currentStage = muteAudio
        ? '寫入純動作靜音軌…'
        : companion
          ? '合併畫面同聲音並補齊整段音軌…'
          : '補齊整段音軌…'
      opts.onProgress?.(currentStage, 0)

      const audioMapVfs = ainVfs || inVfs
      const trySrcAudio = !muteAudio && (companion
        ? true
        : opts.hasAudio !== false && inMeta.hasAudio !== false)
      const leadGap = !muteAudio && !companion && typeof inMeta.audioLeadGap === 'number' && inMeta.audioLeadGap > 0.001
        ? inMeta.audioLeadGap
        : 0

      let outBytes: Uint8Array | null = null
      let usedSilentFallback = false

      if (trySrcAudio) {
        const afParts = [
          `aresample=${AUDIO_SAMPLE_RATE}:async=1`,
          `aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo`,
          'asetpts=PTS-STARTPTS',
        ]
        if (leadGap > 0.001) {
          const delaySamps = Math.min(Math.round(leadGap * AUDIO_SAMPLE_RATE), nSamples)
          afParts.push(`adelay=${delaySamps}S:all=1`)
        }
        afParts.push('apad', `atrim=end_sample=${nSamples}`, 'asetpts=PTS-STARTPTS')

        logLines.length = 0
        const rc2 = await ff.exec([
          '-i', vtmpVfs,
          '-i', audioMapVfs,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-video_track_timescale', '24000',
          '-af', afParts.join(','),
          '-c:a', 'aac',
          '-b:a', '128k',
          '-movflags', '+faststart',
          outVfs,
        ])

        if (rc2 === 0) {
          try {
            const cand = toUint8Array(await ff.readFile(outVfs))
            const candMeta = parseMp4Buffer(cand)
            if (cand.byteLength > 0 && candMeta.hasAudio === true && candMeta.audioIncomplete === false) {
              outBytes = cand
            }
          } catch {
            outBytes = null
          }
        }
      }

      if (!outBytes) {
        usedSilentFallback = true
        currentStage = muteAudio ? '寫入純動作靜音軌…' : '補齊靜音音軌…'
        opts.onProgress?.(currentStage, 25)
        try {
          await ff.deleteFile(outVfs)
        } catch {}

        logLines.length = 0
        const rcS = await ff.exec([
          '-i', vtmpVfs,
          '-f', 'lavfi',
          '-i', `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-video_track_timescale', '24000',
          '-af', `atrim=end_sample=${nSamples},asetpts=PTS-STARTPTS`,
          '-c:a', 'aac',
          '-b:a', '128k',
          '-movflags', '+faststart',
          outVfs,
        ])
        if (rcS !== 0) {
          const tail = logLines.slice(-4).join(' | ').slice(0, 240)
          throw new Error(`FFmpeg.wasm 補齊靜音軌失敗（code ${rcS}）${tail ? `：${tail}` : ''}`)
        }
        outBytes = toUint8Array(await ff.readFile(outVfs))
        if (!outBytes.byteLength) {
          throw new Error('FFmpeg.wasm 音軌封裝輸出為空。')
        }
      }

      const finalMeta = parseMp4Buffer(outBytes)
      const finalDur = Number(
        (finalMeta.videoDur && finalMeta.videoDur > 0 ? finalMeta.videoDur : videoDur).toFixed(2),
      )
      const blob = new Blob([toBlobPartBytes(outBytes)], { type: 'video/mp4' })
      const outName = `${baseStem(filename, 'clip')}_${muteAudio ? 'motion_24fps_720p' : '24fps_720p'}.mp4`
      const outFile = new File([blob], outName, { type: 'video/mp4' })

      const audioMerged = Boolean(!muteAudio && companion && !usedSilentFallback)
      const sourceHasAudio = muteAudio
        ? Boolean(
            hasCompanionHint
            || step1HasAudio
            || inMeta.hasAudio === true
            || (inMeta.hasAudio === null && opts.hasAudio === true),
          )
        : Boolean(
            companion
              ? !usedSilentFallback
              : step1HasAudio || inMeta.hasAudio === true
                ? true
                : inMeta.hasAudio === false
                  ? false
                  : !usedSilentFallback,
          )
      const audioFixed = Boolean(
        muteAudio
        || usedSilentFallback
        || (!companion && inMeta.hasAudio !== true)
        || (!companion && inMeta.audioIncomplete === true)
        || leadGap > 0.02,
      )

      opts.onProgress?.('轉檔完成', 100)

      return {
        file: outFile,
        blob,
        meta: {
          ratio: ro.ratio,
          width: ro.w,
          height: ro.h,
          duration: finalDur,
          origDuration: Number((origDuration || finalDur).toFixed(2)),
          trimmed,
          audioFixed,
          audioMerged,
          audioMuted: muteAudio,
          sourceHasAudio,
          engine: 'browser-wasm',
        },
      }
    } finally {
      ff.off('log', onLog)
      ff.off('progress', onProg)
      for (const path of [inVfs, ainVfs, vtmpVfs, outVfs]) {
        if (!path) continue
        try {
          await ff.deleteFile(path)
        } catch {}
      }
    }
  })
}

export async function muteVideoInBrowser(
  file: File | Blob,
  optsOrProgress?: TranscodeProgressCallback | BrowserTranscodeVideoOptions,
): Promise<BrowserTranscodeVideoResult> {
  const opts: BrowserTranscodeVideoOptions =
    typeof optsOrProgress === 'function' ? { onProgress: optsOrProgress } : (optsOrProgress ?? {})

  const { fetchFile } = await import('@ffmpeg/util')
  const inputBytes = await fetchFile(file)
  const inMeta = parseMp4Buffer(inputBytes)

  let w = opts.w ?? 0
  let h = opts.h ?? 0
  let origDuration =
    typeof opts.duration === 'number' && Number.isFinite(opts.duration) && opts.duration > 0
      ? opts.duration
      : 0

  if (!w || !h || !origDuration) {
    const dom = await probeVideoBlobInDom(file)
    if (!w && dom.w) w = dom.w
    if (!h && dom.h) h = dom.h
    if (!origDuration && dom.duration) origDuration = dom.duration
  }
  if (!origDuration && inMeta.videoDur && inMeta.videoDur > 0) {
    origDuration = inMeta.videoDur
  }

  const limit = Math.max(4, Math.min(MAX_IN_VID_SEC, Math.floor(opts.maxSec ?? MAX_IN_VID_SEC)))
  const ro = pick720pTarget(w, h, opts.ratio)
  const videoFrames = inMeta.videoFrames ?? 0
  const videoDur =
    inMeta.videoDur && inMeta.videoDur > 0
      ? inMeta.videoDur
      : origDuration || (videoFrames > 0 ? videoFrames / 24 : 0)

  const canFastRemux = Boolean(
    VALID_720P.has(`${w}x${h}`)
    && w === ro.w
    && h === ro.h
    && inMeta.hasFtyp
    && inMeta.majorBrand !== 'qt  '
    && !inMeta.detectedHtml
    && !inMeta.badContainer
    && !inMeta.isFragmented
    && inMeta.isVfr === false
    && (!inMeta.videoCodec || inMeta.videoCodec === 'avc1' || inMeta.videoCodec === 'avc3')
    && (inMeta.videoStartGap ?? 0) < 0.01
    && videoFrames > 0
    && videoFrames <= limit * 24
    && typeof inMeta.fps === 'number'
    && Math.abs(inMeta.fps - 24) < 0.01
    && inMeta.rotated !== true
    && videoDur > 0
    && videoDur <= limit + 0.001,
  )

  if (!canFastRemux) {
    return transcodeVideoInBrowser(file, {
      ...opts,
      w: w || opts.w,
      h: h || opts.h,
      duration: origDuration || opts.duration,
      muteAudio: true,
    })
  }

  const filename = opts.filename || (file instanceof File ? file.name : 'video.mp4')
  const ext = safeExt(filename, '.mp4')
  const nSamples = videoFrames * SAMPLES_PER_24FPS_FRAME

  try {
    return await enqueue(async () => {
      const ff = await loadFfmpegSingleton(opts.onProgress)
      const id = ++jobSeq
      const inVfs = `min_${id}${ext}`
      const outVfs = `mout_${id}.mp4`
      const logLines: string[] = []
      const onLog = ({ message }: { type: string; message: string }) => {
        if (message) {
          logLines.push(message)
          if (logLines.length > 60) logLines.shift()
        }
      }
      const onProg = ({ progress }: { progress: number; time: number }) => {
        if (typeof progress === 'number' && Number.isFinite(progress)) {
          opts.onProgress?.('快速去除原片聲音（無損重封裝）…', Math.max(0, Math.min(100, Math.round(progress * 100))))
        }
      }

      ff.on('log', onLog)
      ff.on('progress', onProg)
      try {
        opts.onProgress?.('快速去除原片聲音（無損重封裝）…', 0)
        await ff.writeFile(inVfs, inputBytes)
        const rc = await ff.exec([
          '-i', inVfs,
          '-f', 'lavfi',
          '-i', `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-video_track_timescale', '24000',
          '-af', `atrim=end_sample=${nSamples},asetpts=PTS-STARTPTS`,
          '-c:a', 'aac',
          '-b:a', '128k',
          '-movflags', '+faststart',
          outVfs,
        ])
        if (rc !== 0) {
          const tail = logLines.slice(-4).join(' | ').slice(0, 240)
          throw new Error(`FFmpeg.wasm 無損靜音失敗（code ${rc}）${tail ? `：${tail}` : ''}`)
        }
        const outBytes = toUint8Array(await ff.readFile(outVfs))
        if (!outBytes.byteLength) {
          throw new Error('FFmpeg.wasm 靜音封裝輸出為空。')
        }
        const finalMeta = parseMp4Buffer(outBytes)
        if (finalMeta.hasAudio !== true || finalMeta.audioIncomplete === true) {
          throw new Error('FFmpeg.wasm 快速靜音結果未通過音軌完整度驗證。')
        }
        const finalDur = Number(
          (finalMeta.videoDur && finalMeta.videoDur > 0 ? finalMeta.videoDur : videoDur).toFixed(2),
        )
        const blob = new Blob([toBlobPartBytes(outBytes)], { type: 'video/mp4' })
        const outName = `${baseStem(filename, 'clip')}_motion_24fps_720p.mp4`
        const outFile = new File([blob], outName, { type: 'video/mp4' })
        opts.onProgress?.('已去除原片聲音', 100)
        return {
          file: outFile,
          blob,
          meta: {
            ratio: ro.ratio,
            width: ro.w,
            height: ro.h,
            duration: finalDur,
            origDuration: Number((origDuration || finalDur).toFixed(2)),
            trimmed: false,
            audioFixed: true,
            audioMerged: false,
            audioMuted: true,
            sourceHasAudio: inMeta.hasAudio === true || (inMeta.hasAudio === null && opts.hasAudio === true),
            engine: 'browser-wasm',
          },
        }
      } finally {
        ff.off('log', onLog)
        ff.off('progress', onProg)
        for (const path of [inVfs, outVfs]) {
          try {
            await ff.deleteFile(path)
          } catch {}
        }
      }
    })
  } catch {
    return transcodeVideoInBrowser(file, {
      ...opts,
      w: w || opts.w,
      h: h || opts.h,
      duration: origDuration || opts.duration,
      muteAudio: true,
    })
  }
}

export async function transcodeAudioInBrowser(
  file: File | Blob,
  opts: BrowserTranscodeAudioOptions = {},
): Promise<BrowserTranscodeAudioResult> {
  return enqueue(async () => {
    const ff = await loadFfmpegSingleton(opts.onProgress)
    const { fetchFile } = await import('@ffmpeg/util')

    const filename = opts.filename || (file instanceof File ? file.name : 'audio.bin')
    const ext = safeExt(filename, '.bin')
    const id = ++jobSeq
    const inVfs = `ain_${id}${ext}`
    const outWavVfs = `aout_${id}.wav`
    const outMp3Vfs = `aout_${id}.mp3`

    const logLines: string[] = []
    let currentStage = '轉檔 WAV 音訊…'
    const onLog = ({ message }: { type: string; message: string }) => {
      if (message) {
        logLines.push(message)
        if (logLines.length > 60) logLines.shift()
      }
    }
    const onProg = ({ progress }: { progress: number; time: number }) => {
      if (typeof progress === 'number' && Number.isFinite(progress)) {
        opts.onProgress?.(currentStage, Math.max(0, Math.min(100, Math.round(progress * 100))))
      }
    }

    ff.on('log', onLog)
    ff.on('progress', onProg)

    try {
      const inputBytes = await fetchFile(file)
      await ff.writeFile(inVfs, inputBytes)

      opts.onProgress?.(currentStage, 0)
      const rcWav = await ff.exec([
        '-i', inVfs,
        '-vn',
        '-ar', '44100',
        '-ac', '2',
        outWavVfs,
      ])
      if (rcWav !== 0) {
        const joined = logLines.join(' | ')
        if (/does not contain any stream|matches no streams|Output file does not contain/i.test(joined)) {
          throw new Error('呢段影片沒有音軌可供分離。')
        }
        const tail = logLines.slice(-4).join(' | ').slice(0, 240)
        throw new Error(`FFmpeg.wasm 音訊轉檔失敗（code ${rcWav}）${tail ? `：${tail}` : ''}`)
      }

      const wavBytes = toUint8Array(await ff.readFile(outWavVfs))
      const stem = baseStem(filename, 'audio')

      if (wavBytes.byteLength > 0 && wavBytes.byteLength <= MAX_AUDIO_BYTES) {
        const blob = new Blob([toBlobPartBytes(wavBytes)], { type: 'audio/wav' })
        const outFile = new File([blob], `${stem}.wav`, { type: 'audio/wav' })
        const duration = Number((await probeAudioBlobDuration(blob)).toFixed(2))
        opts.onProgress?.('音訊轉檔完成', 100)
        return {
          file: outFile,
          blob,
          result: {
            blob,
            mime: 'audio/wav',
            ext: '.wav',
            duration,
            size: blob.size,
            engine: 'browser-wasm',
          },
        }
      }

      currentStage = '音訊超過 120 MiB，改轉 192k MP3…'
      opts.onProgress?.(currentStage, 0)
      logLines.length = 0
      const rcMp3 = await ff.exec([
        '-i', inVfs,
        '-vn',
        '-c:a', 'libmp3lame',
        '-b:a', '192k',
        outMp3Vfs,
      ])
      if (rcMp3 !== 0) {
        const tail = logLines.slice(-4).join(' | ').slice(0, 240)
        throw new Error(`FFmpeg.wasm MP3 轉檔失敗（code ${rcMp3}）${tail ? `：${tail}` : ''}`)
      }

      const mp3Bytes = toUint8Array(await ff.readFile(outMp3Vfs))
      const blob = new Blob([toBlobPartBytes(mp3Bytes)], { type: 'audio/mpeg' })
      const outFile = new File([blob], `${stem}.mp3`, { type: 'audio/mpeg' })
      const duration = Number((await probeAudioBlobDuration(blob)).toFixed(2))
      opts.onProgress?.('音訊轉檔完成', 100)
      return {
        file: outFile,
        blob,
        result: {
          blob,
          mime: 'audio/mpeg',
          ext: '.mp3',
          duration,
          size: blob.size,
          engine: 'browser-wasm',
        },
      }
    } finally {
      ff.off('log', onLog)
      ff.off('progress', onProg)
      for (const path of [inVfs, outWavVfs, outMp3Vfs]) {
        try {
          await ff.deleteFile(path)
        } catch {}
      }
    }
  })
}

export async function muxAudioInBrowser(
  videoFile: File | Blob,
  audioFile: File | Blob,
  opts: BrowserMuxAudioOptions = {},
): Promise<BrowserMuxAudioResult> {
  return enqueue(async () => {
    const ff = await loadFfmpegSingleton(opts.onProgress)
    const { fetchFile } = await import('@ffmpeg/util')

    const vName = opts.filename || (videoFile instanceof File ? videoFile.name : 'video.mp4')
    const aName = opts.audioFilename || (audioFile instanceof File ? audioFile.name : 'audio.wav')
    const vExt = safeExt(vName, '.mp4')
    const aExt = safeExt(aName, '.wav')
    const id = ++jobSeq
    const vinVfs = `muxv_${id}${vExt}`
    const ainVfs = `muxa_${id}${aExt}`
    const outVfs = `muxo_${id}.mp4`
    const probeVfs = `muxp_${id}.txt`

    const reqMode: MuxAudioMode = opts.mode === 'mix' ? 'mix' : 'replace'
    const offsetSec = Math.max(-600, Math.min(600, Number.isFinite(opts.offsetSec) ? Number(opts.offsetSec) : 0))
    const audioGain = Math.max(0, Math.min(2, Number.isFinite(opts.audioGain) ? Number(opts.audioGain) : 1))
    const originalGain = Math.max(0, Math.min(2, Number.isFinite(opts.originalGain) ? Number(opts.originalGain) : 0.25))

    const videoBytes = await fetchFile(videoFile)
    const audioBytes = await fetchFile(audioFile)
    const vMeta = parseMp4Buffer(videoBytes)
    const aMeta = parseMp4Buffer(audioBytes)
    if (aMeta.hasFtyp && aMeta.hasAudio === false) {
      throw new Error('所選檔案沒有可用音軌。')
    }

    let videoDur = vMeta.videoDur && vMeta.videoDur > 0 ? vMeta.videoDur : 0
    if (!videoDur) {
      const dom = await probeVideoBlobInDom(videoFile)
      if (dom.duration && dom.duration > 0) videoDur = dom.duration
    }

    const logLines: string[] = []
    let currentStage = '無損合音封裝中…'
    let sawIn0Audio = false
    let sawIn1Audio = false
    let sawIn1Header = false
    const resetStreamFlags = () => {
      logLines.length = 0
      sawIn0Audio = false
      sawIn1Audio = false
      sawIn1Header = false
    }
    const onLog = ({ message }: { type: string; message: string }) => {
      if (message) {
        if (/Stream #0:\d+[^\n]*Audio:/i.test(message)) sawIn0Audio = true
        if (/Stream #1:\d+[^\n]*Audio:/i.test(message)) sawIn1Audio = true
        if (/Input #1,/i.test(message)) sawIn1Header = true
        logLines.push(message)
        if (logLines.length > 80) logLines.shift()
      }
    }
    const onProg = ({ progress }: { progress: number; time: number }) => {
      if (typeof progress === 'number' && Number.isFinite(progress)) {
        opts.onProgress?.(currentStage, Math.max(0, Math.min(100, Math.round(progress * 100))))
      }
    }

    ff.on('log', onLog)
    ff.on('progress', onProg)

    try {
      opts.onProgress?.(currentStage, 0)
      await ff.writeFile(vinVfs, videoBytes)
      await ff.writeFile(ainVfs, audioBytes)

      if (!videoDur) {
        try {
          const rcP = await ff.ffprobe([
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            vinVfs,
            '-o', probeVfs,
          ])
          if (rcP === 0) {
            const pBytes = toUint8Array(await ff.readFile(probeVfs))
            const parsed = Number.parseFloat(new TextDecoder().decode(pBytes).trim())
            if (Number.isFinite(parsed) && parsed > 0) {
              videoDur = parsed
            }
          }
        } catch {}
      }

      const videoFrames = vMeta.videoFrames ?? 0
      const isExact24 =
        videoFrames > 0
        && typeof vMeta.fps === 'number'
        && Math.abs(vMeta.fps - 24) < 0.01
        && vMeta.isVfr === false
      if (!isExact24 && (!Number.isFinite(videoDur) || videoDur <= 0)) {
        throw new Error('無法讀取目標影片長度，請先轉成標準 MP4。')
      }
      const targetSamples = isExact24
        ? videoFrames * SAMPLES_PER_24FPS_FRAME
        : Math.max(1, Math.round(videoDur * AUDIO_SAMPLE_RATE))

      const newChainParts = [
        `aresample=${AUDIO_SAMPLE_RATE}:async=1`,
        `aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo`,
        'asetpts=PTS-STARTPTS',
      ]
      if (offsetSec > 0.001) {
        const delaySamps = Math.min(Math.round(offsetSec * AUDIO_SAMPLE_RATE), targetSamples)
        newChainParts.push(`adelay=${delaySamps}S:all=1`, 'apad', `atrim=end_sample=${targetSamples}`, 'asetpts=PTS-STARTPTS')
      } else if (offsetSec < -0.001) {
        const skipSamps = Math.round(-offsetSec * AUDIO_SAMPLE_RATE)
        newChainParts.push('apad', `atrim=start_sample=${skipSamps}:end_sample=${skipSamps + targetSamples}`, 'asetpts=PTS-STARTPTS')
      } else {
        newChainParts.push('apad', `atrim=end_sample=${targetSamples}`, 'asetpts=PTS-STARTPTS')
      }
      if (Math.abs(audioGain - 1) > 0.001) {
        newChainParts.push(`volume=${audioGain.toFixed(3)}`)
      }
      const newChain = newChainParts.join(',')

      let effectiveMode: MuxAudioMode = reqMode === 'mix' && vMeta.hasAudio !== false ? 'mix' : 'replace'
      let videoCopied = true
      let rc = -1

      const buildMixArgs = (vCodecArgs: string[]) => {
        const fc =
          `[0:a:0]aresample=${AUDIO_SAMPLE_RATE}:async=1,aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo,`
          + `apad,atrim=end_sample=${targetSamples},asetpts=PTS-STARTPTS,volume=${originalGain.toFixed(3)}[orig];`
          + `[1:a:0]${newChain}[add];`
          + `[orig][add]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95:level=disabled[aout]`
        return [
          '-i', vinVfs,
          '-i', ainVfs,
          '-filter_complex', fc,
          '-map', '0:v:0',
          '-map', '[aout]',
          ...vCodecArgs,
          '-c:a', 'aac',
          '-b:a', '192k',
          '-movflags', '+faststart',
          outVfs,
        ]
      }

      const buildReplaceArgs = (vCodecArgs: string[]) => [
        '-i', vinVfs,
        '-i', ainVfs,
        '-map', '0:v:0',
        '-map', '1:a:0',
        ...vCodecArgs,
        '-af', newChain,
        '-c:a', 'aac',
        '-b:a', '192k',
        '-movflags', '+faststart',
        outVfs,
      ]

      const execWithCopyFallback = async (modeToRun: MuxAudioMode) => {
        resetStreamFlags()
        const copyArgs = modeToRun === 'mix' ? buildMixArgs(['-c:v', 'copy']) : buildReplaceArgs(['-c:v', 'copy'])
        let code = await ff.exec(copyArgs)
        if (code === 0) {
          videoCopied = true
          return code
        }
        const joinedCopy = logLines.join('\n')
        if (/could not find tag|not currently supported in container/i.test(joinedCopy)) {
          try {
            await ff.deleteFile(outVfs)
          } catch {}
          currentStage = '視訊格式需重新封裝 H.264 並合音…'
          opts.onProgress?.(currentStage, 10)
          resetStreamFlags()
          const reencArgs =
            modeToRun === 'mix'
              ? buildMixArgs(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-crf', '23'])
              : buildReplaceArgs(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-crf', '23'])
          code = await ff.exec(reencArgs)
          if (code === 0) {
            videoCopied = false
          }
        }
        return code
      }

      if (effectiveMode === 'mix') {
        rc = await execWithCopyFallback('mix')
        if (rc !== 0) {
          const joined = logLines.join('\n')
          const streamMissing = /matches no streams|does not contain any stream/i.test(joined)
          if (sawIn1Header && !sawIn1Audio && streamMissing) {
            throw new Error('所選檔案沒有可用音軌。')
          }
          // Only fall back to replace when the source video itself has no audio stream
          if (!sawIn0Audio && streamMissing) {
            effectiveMode = 'replace'
            try {
              await ff.deleteFile(outVfs)
            } catch {}
          }
        }
      }

      if (effectiveMode === 'replace') {
        rc = await execWithCopyFallback('replace')
      }

      if (rc !== 0) {
        const joined = logLines.join(' | ')
        if (
          (sawIn1Header && !sawIn1Audio)
          || /matches no streams|does not contain any stream|Output file does not contain/i.test(joined)
        ) {
          throw new Error('所選檔案沒有可用音軌。')
        }
        const tail = logLines.slice(-4).join(' | ').slice(0, 240)
        throw new Error(`FFmpeg.wasm 無損合音失敗（code ${rc}）${tail ? `：${tail}` : ''}`)
      }

      const outBytes = toUint8Array(await ff.readFile(outVfs))
      if (!outBytes.byteLength) {
        throw new Error('FFmpeg.wasm 無損合音輸出為空。')
      }
      const outMeta = parseMp4Buffer(outBytes)
      const finalDur = Number(
        (outMeta.videoDur && outMeta.videoDur > 0 ? outMeta.videoDur : targetSamples / AUDIO_SAMPLE_RATE).toFixed(2),
      )
      const blob = new Blob([toBlobPartBytes(outBytes)], { type: 'video/mp4' })
      const outName = `${baseStem(vName, 'video').replace(/_muxed$/, '')}_muxed.mp4`
      const outFile = new File([blob], outName, { type: 'video/mp4' })
      opts.onProgress?.('無損合音完成', 100)

      return {
        file: outFile,
        blob,
        duration: finalDur,
        mode: effectiveMode,
        meta: {
          duration: finalDur,
          mode: effectiveMode,
          offsetSec,
          videoCopied,
          engine: 'ffmpeg-wasm',
        },
      }
    } finally {
      ff.off('log', onLog)
      ff.off('progress', onProg)
      for (const path of [vinVfs, ainVfs, outVfs, probeVfs]) {
        try {
          await ff.deleteFile(path)
        } catch {}
      }
    }
  })
}
