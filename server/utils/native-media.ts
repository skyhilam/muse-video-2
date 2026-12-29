/**
 * Pure TypeScript port of legacy `scripts/media_tools.py` and `scripts/media_fetch.py`.
 * Strictly Node-runtime only (lazy dynamic imports via `./runtime`); never uses shell interpolation.
 */

import type {
  MuxAudioMeta,
  MuxAudioMode,
  NormalizedAudioResult,
  TranscodeMeta,
} from '#shared/types/media'
import {
  AUDIO_SAMPLE_RATE,
  pick720pTarget,
  SAMPLES_PER_24FPS_FRAME,
  VALID_720P,
} from '#shared/utils/mp4-meta'
import {
  isCloudflareRuntime,
  loadNodeChildProcess,
  loadNodeFs,
  loadNodeFsPromises,
  loadNodePath,
} from './runtime'
import { validatePublicHttpsUrl } from './ssrf'

export const MAX_AUDIO_BYTES = 120 * 1024 * 1024
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024

const ALLOWED_COOKIE_BROWSERS = new Set([
  'chrome',
  'safari',
  'firefox',
  'edge',
  'brave',
  'chromium',
  'opera',
  'vivaldi',
])

const COOKIES_BROWSER_RE = /^[a-z]+(?::[A-Za-z0-9 ._+-]{1,64})?$/i

export class MediaValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MediaValidationError'
  }
}

export class NoAudioTrackError extends Error {
  readonly code = 'no_audio_track'
  constructor(message = '呢段影片沒有音軌可供分離。') {
    super(message)
    this.name = 'NoAudioTrackError'
  }
}

/**
 * Local opt-in `yt-dlp --cookies-from-browser` allowlist validator.
 * Unconditionally returns `null` on Cloudflare Workers and rejects unknown browsers,
 * shell metacharacters, path separators, and `..` traversal sequences.
 */
export function getCookiesBrowserConfig(rawEnv?: string): string | null {
  if (isCloudflareRuntime()) return null
  const raw = rawEnv !== undefined ? rawEnv : process.env.MUSE_YTDLP_COOKIES_FROM_BROWSER
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  if (!COOKIES_BROWSER_RE.test(trimmed)) return null

  const colonIdx = trimmed.indexOf(':')
  const browser = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).toLowerCase()
  if (!ALLOWED_COOKIE_BROWSERS.has(browser)) return null

  if (colonIdx !== -1) {
    const profile = trimmed.slice(colonIdx + 1)
    if (!profile.trim() || profile.trim() === '.' || profile.includes('..')) {
      return null
    }
    return `${browser}:${profile}`
  }

  return browser
}

export interface ProbeMediaResult {
  width: number
  height: number
  duration: number
  videoStart: number
  videoDuration: number
  videoFrames: number
  rFrameRate: string
  avgFrameRate: string
  rotation: number
  videoCodec: string
  pixFmt: string
  hasAudio: boolean
  audioStart: number
  audioDuration: number
  audioSampleRate: number
  audioChannels: number
}

interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

async function execBin(
  bin: string,
  args: string[],
  timeoutMs: number,
): Promise<ExecResult> {
  const { execFile } = await loadNodeChildProcess()
  return await new Promise<ExecResult>((resolve) => {
    execFile(
      bin,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const rawCode = (err as { code?: number | string }).code
        const exitCode = typeof rawCode === 'number' ? rawCode : 1
        resolve({
          code: exitCode,
          stdout: stdout ?? '',
          stderr: stderr || err.message || '',
        })
      },
    )
  })
}

async function whichBinary(name: string): Promise<string | null> {
  if (isCloudflareRuntime()) return null
  const [fsPromises, fs, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeFs(),
    loadNodePath(),
  ])
  const envPath = process.env.PATH || ''
  const dirs = envPath.split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    try {
      await fsPromises.access(candidate, fs.constants.X_OK)
      const st = await fsPromises.stat(candidate)
      if (st.isFile()) return candidate
    } catch {
      // continue scanning PATH
    }
  }
  return null
}

/** Check whether both `ffmpeg` and `ffprobe` are available on PATH (Node runtime only). */
export async function findFfmpegOk(): Promise<boolean> {
  if (isCloudflareRuntime()) return false
  const [ff, fp] = await Promise.all([whichBinary('ffmpeg'), whichBinary('ffprobe')])
  return Boolean(ff && fp)
}

/** Detect local `yt-dlp` or `uvx yt-dlp` command (Node runtime only). */
export async function findYtdlpCmd(): Promise<string[] | null> {
  if (isCloudflareRuntime()) return null
  if (await whichBinary('yt-dlp')) return ['yt-dlp']
  if (await whichBinary('uvx')) return ['uvx', 'yt-dlp']
  return null
}

/** Translate yt-dlp stderr into concise HK Traditional Chinese guidance. */
export function translateYtdlpErr(
  stderr: string | undefined | null,
  hasCookies = false,
): string {
  const raw = stderr ?? ''
  const low = raw.toLowerCase()
  if (['login', 'cookies', 'sign in', 'rate-limit', 'empty media'].some(k => low.includes(k))) {
    if (hasCookies) {
      return '平台要求登入或受存取限制（已啟用本機瀏覽器 cookies 仍未能存取），請先於瀏覽器下載 .mp4 再撳「選本機 MP4」。'
    }
    return '平台要求登入或受存取限制，請先於瀏覽器下載 .mp4 再撳「選本機 MP4」；本機開發亦可選擇執行 MUSE_YTDLP_COOKIES_FROM_BROWSER=chrome pnpm dev 以啟用本機瀏覽器 cookies。'
  }
  if (['captcha', 'challenge', 'not a bot'].some(k => low.includes(k))) {
    return '平台啟用了驗證／反自動化攔截，請手動下載成 .mp4 後上傳。'
  }
  if (['private', 'unavailable', 'not found', 'removed'].some(k => low.includes(k))) {
    return '呢條影片係私密、已刪除或目前不可用。'
  }
  const lines = raw
    .split(/\r?\n/)
    .map(ln => ln.trim())
    .filter(Boolean)
  return lines.length > 0 ? `下載失敗：${lines[lines.length - 1]!.slice(0, 200)}` : '下載失敗（未知錯誤）。'
}

interface FfprobeStream {
  codec_type?: string
  codec_name?: string
  pix_fmt?: string
  disposition?: { attached_pic?: number }
  width?: number
  height?: number
  tags?: { rotate?: string | number }
  side_data_list?: Array<{ rotation?: string | number }>
  start_time?: string | number
  duration?: string | number
  nb_frames?: string | number
  r_frame_rate?: string
  avg_frame_rate?: string
  sample_rate?: string | number
  channels?: number
}

interface FfprobeOutput {
  streams?: FfprobeStream[]
  format?: { duration?: string | number }
}

/** Read display dimensions (with rotation swap), duration, frame rates, and A/V track coverage. */
export async function probeMedia(filePath: string): Promise<ProbeMediaResult> {
  const res = await execBin(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ],
    20_000,
  )
  if (res.code !== 0) {
    throw new Error('ffprobe 無法解析媒體檔案。')
  }

  let data: FfprobeOutput
  try {
    data = JSON.parse(res.stdout || '{}') as FfprobeOutput
  } catch {
    throw new Error('ffprobe 無法解析媒體檔案。')
  }

  let w = 0
  let h = 0
  let rot = 0
  let videoStart = 0
  let videoDuration = 0
  let videoFrames = 0
  let rFrameRate = '0/0'
  let avgFrameRate = '0/0'
  let videoCodec = ''
  let pixFmt = ''
  let hasAudio = false
  let audioStart = 0
  let audioDuration = 0
  let audioSampleRate = 0
  let audioChannels = 0

  for (const st of data.streams ?? []) {
    const ctype = st.codec_type
    const isPic = Boolean(st.disposition?.attached_pic)
    if (ctype === 'video' && !isPic && !w) {
      w = Number.parseInt(String(st.width ?? 0), 10) || 0
      h = Number.parseInt(String(st.height ?? 0), 10) || 0
      rot = Math.trunc(Number(st.tags?.rotate ?? 0) || 0)
      for (const sd of st.side_data_list ?? []) {
        if (sd && sd.rotation !== undefined) {
          rot = Math.trunc(Number(sd.rotation) || 0)
        }
      }
      videoStart = Number(st.start_time ?? 0) || 0
      videoDuration = Number(st.duration ?? 0) || 0
      const parsedFrames = Number.parseInt(String(st.nb_frames ?? 0), 10)
      videoFrames = Number.isFinite(parsedFrames) && parsedFrames > 0 ? parsedFrames : 0
      rFrameRate = String(st.r_frame_rate ?? '0/0')
      avgFrameRate = String(st.avg_frame_rate ?? '0/0')
      videoCodec = String(st.codec_name ?? '').toLowerCase()
      pixFmt = String(st.pix_fmt ?? '').toLowerCase()
    } else if (ctype === 'audio' && !hasAudio) {
      hasAudio = true
      audioStart = Number(st.start_time ?? 0) || 0
      audioDuration = Number(st.duration ?? 0) || 0
      audioSampleRate = Number.parseInt(String(st.sample_rate ?? 0), 10) || 0
      audioChannels = Number.parseInt(String(st.channels ?? 0), 10) || 0
    }
  }

  const fmtDur = Number(data.format?.duration ?? 0) || 0
  const duration = videoDuration > 0 ? videoDuration : fmtDur
  const normalizedRot = ((rot % 360) + 360) % 360
  if (Math.abs(rot) % 180 === 90) {
    const tmp = w
    w = h
    h = tmp
  }

  return {
    width: w,
    height: h,
    duration,
    videoStart,
    videoDuration: videoDuration > 0 ? videoDuration : (w > 0 ? fmtDur : 0),
    videoFrames,
    rFrameRate,
    avgFrameRate,
    rotation: normalizedRot,
    videoCodec,
    pixFmt,
    hasAudio,
    audioStart,
    audioDuration,
    audioSampleRate,
    audioChannels,
  }
}

/**
 * Lightweight HEAD redirect preflight (up to 3 hops, 5s timeout) before spawning `yt-dlp`.
 * Blocks redirects targeting private/loopback/non-HTTPS endpoints while tolerating
 * social sites that disallow HEAD requests.
 */
async function preflightPublicRedirects(startUrl: string): Promise<string> {
  let currentUrl = startUrl
  for (let hop = 0; hop < 3; hop += 1) {
    let res: Response
    try {
      res = await fetch(currentUrl, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      })
    } catch {
      return currentUrl
    }
    await res.body?.cancel().catch(() => {})
    if (res.status < 300 || res.status >= 400) {
      return currentUrl
    }
    const loc = res.headers.get('location')
    if (!loc) return currentUrl
    let nextUrl: string
    try {
      nextUrl = new URL(loc, currentUrl).toString()
    } catch {
      throw new MediaValidationError('安全攔截：重導向網址格式無效。')
    }
    const nextCheck = await validatePublicHttpsUrl(nextUrl)
    if (!nextCheck.ok || !nextCheck.url) {
      throw new MediaValidationError(
        nextCheck.error || '安全攔截：拒絕重導向至非公開位址。',
      )
    }
    currentUrl = nextCheck.url
  }
  return currentUrl
}

/**
 * Download a public HTTPS video or audio URL via local `yt-dlp` into `tmpDir`.
 * Strictly enforces SSRF checks via `validatePublicHttpsUrl`, redirect preflight, and 200 MiB ceiling.
 */
export async function downloadUrlMedia(
  url: string,
  tmpDir: string,
  kind: 'video' | 'audio' = 'video',
): Promise<string> {
  const check = await validatePublicHttpsUrl(url)
  if (!check.ok || !check.url) {
    throw new MediaValidationError(check.error || '無效的媒體連結。')
  }
  const safeUrl = await preflightPublicRedirects(check.url)

  const baseCmd = await findYtdlpCmd()
  if (!baseCmd || baseCmd.length === 0) {
    throw new Error('找不到 yt-dlp（可執行 brew install yt-dlp 或安裝 uv）。')
  }

  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const fmt =
    kind === 'audio'
      ? 'ba/b'
      : 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b'

  const cookiesBrowser = getCookiesBrowserConfig()
  const args = [
    ...baseCmd.slice(1),
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--max-filesize',
    '200M',
    '-f',
    fmt,
  ]
  if (cookiesBrowser) {
    args.push('--cookies-from-browser', cookiesBrowser)
  }
  if (kind !== 'audio') {
    args.push('--merge-output-format', 'mp4')
  }
  args.push('-o', path.join(tmpDir, 'src.%(ext)s'), '--', safeUrl)

  const proc = await execBin(baseCmd[0]!, args, 120_000)
  if (proc.code !== 0) {
    throw new Error(translateYtdlpErr(proc.stderr, Boolean(cookiesBrowser)))
  }

  const entries = await fsPromises.readdir(tmpDir)
  const files = entries.filter(
    f => f.startsWith('src.') && !f.endsWith('.part') && !f.endsWith('.ytdl'),
  )
  if (files.length === 0) {
    throw new Error('yt-dlp 未產生輸出檔案。')
  }

  const downloaded = files.map(f => path.join(tmpDir, f))
  if (kind === 'audio') {
    const filePath = downloaded[0]!
    const st = await fsPromises.stat(filePath)
    if (st.size > MAX_DOWNLOAD_BYTES) {
      throw new Error('下載檔案超過 200 MiB 安全上限。')
    }
    return filePath
  }

  const mergedPath = await ensureDashMergedVideo(safeUrl, tmpDir, downloaded)
  const st = await fsPromises.stat(mergedPath)
  if (st.size > MAX_DOWNLOAD_BYTES) {
    throw new Error('下載檔案超過 200 MiB 安全上限。')
  }
  return mergedPath
}

async function listYtDlpOutputs(tmpDir: string, prefix: string): Promise<string[]> {
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const entries = await fsPromises.readdir(tmpDir)
  return entries
    .filter(f => f.startsWith(prefix) && !f.endsWith('.part') && !f.endsWith('.ytdl'))
    .map(f => path.join(tmpDir, f))
}

async function classifyDownloadedFiles(paths: string[]): Promise<{
  muxed: string | null
  videoOnly: string | null
  audioOnly: string | null
}> {
  let muxed: string | null = null
  let videoOnly: string | null = null
  let audioOnly: string | null = null
  for (const filePath of paths) {
    try {
      const meta = await probeMedia(filePath)
      if (meta.width > 0 && meta.height > 0 && meta.hasAudio) muxed = muxed || filePath
      else if (meta.width > 0 && meta.height > 0) videoOnly = videoOnly || filePath
      else if (meta.hasAudio) audioOnly = audioOnly || filePath
    } catch {
      // skip unreadable sidecar files
    }
  }
  return { muxed, videoOnly, audioOnly }
}

/** Mux a DASH video-only file with a companion audio file into one MP4. */
export async function muxVideoAudioCopy(
  videoPath: string,
  audioPath: string,
  outPath: string,
): Promise<void> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }

  const copyProc = await execBin(
    'ffmpeg',
    [
      '-loglevel', 'error', '-y',
      '-protocol_whitelist', 'file', '-i', videoPath,
      '-protocol_whitelist', 'file', '-i', audioPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c', 'copy',
      '-movflags', '+faststart',
      outPath,
    ],
    120_000,
  )
  if (copyProc.code === 0) return

  const aacProc = await execBin(
    'ffmpeg',
    [
      '-loglevel', 'error', '-y',
      '-protocol_whitelist', 'file', '-i', videoPath,
      '-protocol_whitelist', 'file', '-i', audioPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      outPath,
    ],
    120_000,
  )
  if (aacProc.code !== 0) {
    throw new Error(`合併畫面同聲音失敗：${(aacProc.stderr || copyProc.stderr).slice(0, 200)}`)
  }
}

async function downloadCompanionAudio(url: string, tmpDir: string): Promise<string | null> {
  const baseCmd = await findYtdlpCmd()
  if (!baseCmd || baseCmd.length === 0) return null
  const path = await loadNodePath()
  const cookiesBrowser = getCookiesBrowserConfig()
  const args = [
    ...baseCmd.slice(1),
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--max-filesize',
    '200M',
    '-f',
    'ba/bestaudio/b',
  ]
  if (cookiesBrowser) {
    args.push('--cookies-from-browser', cookiesBrowser)
  }
  args.push('-o', path.join(tmpDir, 'companion.%(ext)s'), '--', url)
  const proc = await execBin(baseCmd[0]!, args, 120_000)
  if (proc.code !== 0) return null
  const files = await listYtDlpOutputs(tmpDir, 'companion.')
  return files[0] || null
}

async function ensureDashMergedVideo(
  url: string,
  tmpDir: string,
  downloaded: string[],
): Promise<string> {
  const path = await loadNodePath()
  const classified = await classifyDownloadedFiles(downloaded)
  if (classified.muxed) return classified.muxed

  let videoPath = classified.videoOnly
  let audioPath = classified.audioOnly

  if (!videoPath && downloaded[0]) {
    const meta = await probeMedia(downloaded[0]).catch(() => null)
    if (meta && meta.width > 0 && meta.height > 0) videoPath = downloaded[0]
  }

  if (videoPath && !audioPath) {
    audioPath = await downloadCompanionAudio(url, tmpDir)
  }

  if (videoPath && audioPath) {
    const muxedPath = path.join(tmpDir, 'src.muxed.mp4')
    await muxVideoAudioCopy(videoPath, audioPath, muxedPath)
    return muxedPath
  }

  if (videoPath) return videoPath
  if (downloaded[0]) return downloaded[0]
  throw new Error('yt-dlp 未產生輸出檔案。')
}

/**
 * Two-step Meta `muse-video-2.0` compliant video transcoder:
 * - Step 1: Strict CFR 24/1 fps (`fps=24:round=near` + `-r 24 -fps_mode cfr -video_track_timescale 24000`),
 *   official 720p aspect ratio, rotation baked out, H.264 yuv420p, <= `maxSec`.
 * - Step 2: `-c:v copy` + exact 48kHz stereo AAC audio aligned to `[0, nbFrames * 2000]` samples
 *   with automatic `anullsrc` silent stereo fallback when audio is missing, non-overlapping, or corrupt.
 */
export async function normalizeVideoMp4(
  inPath: string,
  outPath: string,
  reqRatio = 'auto',
  maxSec = 30,
  audioPath?: string | null,
  muteAudio = false,
): Promise<TranscodeMeta> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }

  const fsPromises = await loadNodeFsPromises()
  const parsedMax = Number.parseInt(String(maxSec || 30), 10)
  const limit = Math.max(4, Math.min(30, Number.isFinite(parsedMax) ? parsedMax : 30))

  const meta = await probeMedia(inPath)
  if (meta.width <= 0 || meta.height <= 0) {
    throw new Error('找不到有效視訊軌道。')
  }

  const companionAudio = !muteAudio && typeof audioPath === 'string' && audioPath ? audioPath : ''
  const audioMeta = companionAudio ? await probeMedia(companionAudio) : meta
  if (companionAudio && !audioMeta.hasAudio) {
    throw new Error('分開下載的音訊檔沒有有效音軌。')
  }
  const audioSourcePath = companionAudio || inPath
  const audioProbe = companionAudio ? audioMeta : meta
  const sourceHasAudio = Boolean(audioPath) || meta.hasAudio

  const target = pick720pTarget(meta.width, meta.height, reqRatio)
  const tw = target.w
  const th = target.h
  const trimmed = Boolean(meta.duration && meta.duration > limit + 0.05)

  const vf = [
    `scale=${tw}:${th}:force_original_aspect_ratio=decrease`,
    `pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2`,
    'fps=24:round=near',
    'setsar=1',
    'setpts=PTS-STARTPTS',
  ].join(',')

  const tmpV = `${outPath}.vtmp.mp4`
  let vDur = 0
  let rel = 0
  let srcAudioOk = false
  let usedSilentFallback = false
  let outMeta: ProbeMediaResult | null = null

  try {
    // Step 1: video-only strict CFR 24/1 encode
    const procV = await execBin(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-y',
        '-protocol_whitelist',
        'file',
        '-i',
        inPath,
        '-map',
        '0:v:0',
        '-an',
        '-vf',
        vf,
        '-r',
        '24',
        '-fps_mode',
        'cfr',
        '-video_track_timescale',
        '24000',
        '-metadata:s:v:0',
        'rotate=0',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'fast',
        '-crf',
        '20',
        '-frames:v',
        String(limit * 24),
        '-t',
        String(limit),
        tmpV,
      ],
      180_000,
    )
    if (procV.code !== 0) {
      throw new Error(`ffmpeg 視訊轉檔失敗：${procV.stderr.slice(0, 200)}`)
    }

    const vMeta = await probeMedia(tmpV)
    const nbFrames = vMeta.videoFrames
    vDur = vMeta.videoDuration || vMeta.duration
    const nSamples =
      nbFrames > 0
        ? nbFrames * SAMPLES_PER_24FPS_FRAME
        : Math.max(1, Math.ceil(vDur * AUDIO_SAMPLE_RATE))

    rel = audioProbe.audioStart - meta.videoStart
    srcAudioOk =
      audioProbe.hasAudio &&
      rel < vDur - 0.001 &&
      rel > -120.0 &&
      (audioProbe.audioDuration <= 0 ||
        audioProbe.audioStart + audioProbe.audioDuration > meta.videoStart + 0.001)

    // Step 2a: preserve & align source audio to exact `[0, nSamples]` (skipped when muteAudio is enabled)
    if (!muteAudio && srcAudioOk) {
      const afParts = [
        `aresample=${AUDIO_SAMPLE_RATE}:async=1`,
        `aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo`,
        'asetpts=PTS-STARTPTS',
      ]
      let skipSamps = 0
      if (rel > 0.001) {
        const delaySamps = Math.min(Math.round(rel * AUDIO_SAMPLE_RATE), nSamples)
        afParts.push(`adelay=${delaySamps}S:all=1`)
      } else if (rel < -0.001) {
        skipSamps = Math.round(-rel * AUDIO_SAMPLE_RATE)
      }
      afParts.push(
        'apad',
        `atrim=start_sample=${skipSamps}:end_sample=${skipSamps + nSamples}`,
        'asetpts=PTS-STARTPTS',
      )

      const procA = await execBin(
        'ffmpeg',
        [
          '-loglevel',
          'error',
          '-y',
          '-protocol_whitelist',
          'file',
          '-i',
          tmpV,
          '-protocol_whitelist',
          'file',
          '-i',
          audioSourcePath,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-video_track_timescale',
          '24000',
          '-af',
          afParts.join(','),
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outPath,
        ],
        180_000,
      )

      if (procA.code === 0) {
        try {
          const cand = await probeMedia(outPath)
          const candVDur = cand.videoDuration || cand.duration
          if (cand.hasAudio && cand.audioDuration >= candVDur - 0.05) {
            outMeta = cand
          }
        } catch {
          // Fall back to silent audio synthesis
        }
      }
    }

    // Step 2b: silent stereo fallback if source audio missing / non-overlapping / corrupt
    if (!outMeta) {
      usedSilentFallback = true
      const afSilent = `atrim=end_sample=${nSamples},asetpts=PTS-STARTPTS`
      const procS = await execBin(
        'ffmpeg',
        [
          '-loglevel',
          'error',
          '-y',
          '-protocol_whitelist',
          'file',
          '-i',
          tmpV,
          '-f',
          'lavfi',
          '-i',
          `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-video_track_timescale',
          '24000',
          '-af',
          afSilent,
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outPath,
        ],
        180_000,
      )
      if (procS.code !== 0) {
        throw new Error(`ffmpeg 補齊靜音軌失敗：${procS.stderr.slice(0, 200)}`)
      }
      outMeta = await probeMedia(outPath)
    }
  } finally {
    await fsPromises.rm(tmpV, { force: true }).catch(() => {})
  }

  const srcVEff = Math.min(meta.videoDuration || meta.duration || vDur, limit)
  const audioMerged = Boolean(!muteAudio && companionAudio && !usedSilentFallback && srcAudioOk)
  const audioFixed = Boolean(
    muteAudio ||
      usedSilentFallback ||
      (!companionAudio && !meta.hasAudio) ||
      rel > 0.02 ||
      (audioProbe.audioDuration > 0 &&
        audioProbe.audioStart + audioProbe.audioDuration < meta.videoStart + srcVEff - 0.02) ||
      !srcAudioOk,
  )

  return {
    ratio: target.ratio,
    width: tw,
    height: th,
    duration: Math.round(outMeta.duration * 100) / 100,
    origDuration: Math.round(meta.duration * 100) / 100,
    trimmed,
    audioFixed,
    audioMerged,
    audioMuted: Boolean(muteAudio),
    sourceHasAudio,
    engine: 'native-ffmpeg',
  }
}

/**
 * Fast lossless silent-track replacement for already Meta-compliant 24/1 CFR 720p H.264 MP4s.
 * Uses `-c:v copy` + exact `videoFrames * 2000` sample 48kHz stereo silent AAC (`anullsrc`).
 * Automatically falls back to full `normalizeVideoMp4(..., muteAudio = true)` if the source
 * is not yet compliant or if requested ratio differs from source dimensions.
 */
export async function muteVideoMp4(
  inPath: string,
  outPath: string,
  reqRatio = 'auto',
  maxSec = 30,
): Promise<TranscodeMeta> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }

  const parsedMax = Number.parseInt(String(maxSec || 30), 10)
  const limit = Math.max(4, Math.min(30, Number.isFinite(parsedMax) ? parsedMax : 30))

  const meta = await probeMedia(inPath)
  if (meta.width <= 0 || meta.height <= 0) {
    throw new Error('找不到有效視訊軌道。')
  }

  const target = pick720pTarget(meta.width, meta.height, reqRatio)
  const fastPathEligible =
    VALID_720P.has(`${meta.width}x${meta.height}`) &&
    target.w === meta.width &&
    target.h === meta.height &&
    meta.videoFrames > 0 &&
    meta.videoFrames <= limit * 24 &&
    meta.rFrameRate === '24/1' &&
    meta.avgFrameRate === '24/1' &&
    meta.videoDuration > 0 &&
    meta.videoDuration <= limit + 0.001 &&
    Math.abs(meta.videoStart) < 0.01 &&
    meta.rotation === 0 &&
    meta.videoCodec === 'h264' &&
    (!meta.pixFmt || meta.pixFmt === 'yuv420p')

  if (fastPathEligible) {
    const nSamples = meta.videoFrames * SAMPLES_PER_24FPS_FRAME
    const afSilent = `atrim=end_sample=${nSamples},asetpts=PTS-STARTPTS`
    const proc = await execBin(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-y',
        '-protocol_whitelist',
        'file',
        '-i',
        inPath,
        '-f',
        'lavfi',
        '-i',
        `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-video_track_timescale',
        '24000',
        '-metadata:s:v:0',
        'rotate=0',
        '-af',
        afSilent,
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        outPath,
      ],
      120_000,
    )

    if (proc.code === 0) {
      try {
        const outMeta = await probeMedia(outPath)
        const outVDur = outMeta.videoDuration || outMeta.duration
        if (
          outMeta.rFrameRate === '24/1' &&
          outMeta.avgFrameRate === '24/1' &&
          outMeta.hasAudio &&
          Math.abs(outMeta.videoStart) < 0.01 &&
          Math.abs(outMeta.audioStart) < 0.01 &&
          Math.abs(outMeta.audioDuration - outVDur) < 0.005
        ) {
          return {
            ratio: target.ratio,
            width: meta.width,
            height: meta.height,
            duration: Math.round(outMeta.duration * 100) / 100,
            origDuration: Math.round(meta.duration * 100) / 100,
            trimmed: false,
            audioFixed: true,
            audioMerged: false,
            audioMuted: true,
            sourceHasAudio: meta.hasAudio,
            engine: 'native-ffmpeg',
          }
        }
      } catch {
        // Fall back to full muted normalize below
      }
    }
  }

  return await normalizeVideoMp4(inPath, outPath, reqRatio, maxSec, undefined, true)
}

/**
 * Extract the audio track from a video file into 44.1kHz stereo WAV (or 192k MP3 if > 120 MiB).
 * Throws `NoAudioTrackError` (`code: 'no_audio_track'`) if the video has no audio stream.
 */
export async function extractAudioFromVideo(
  inPath: string,
  outWav: string,
  outMp3: string,
): Promise<NormalizedAudioResult> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }
  const meta = await probeMedia(inPath)
  if (!meta.hasAudio) {
    throw new NoAudioTrackError('呢段影片沒有音軌可供分離。')
  }
  return await normalizeAudioWav(inPath, outWav, outMp3)
}

export interface MuxAudioOptions {
  mode?: MuxAudioMode
  offsetSec?: number
  audioGain?: number
  originalGain?: number
}

/**
 * Losslessly mux an audio track (or audio extracted from another video file) onto a target video
 * using `-c:v copy` (zero video quality loss) and 48kHz stereo 192k AAC matched to exact video length.
 * Supports `replace` (default) and `mix` modes with timing offset (`offsetSec`) and gain controls.
 */
export async function muxAudioIntoVideo(
  videoPath: string,
  audioSourcePath: string,
  outPath: string,
  opts: MuxAudioOptions = {},
): Promise<MuxAudioMeta> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }

  const [vMeta, aMeta] = await Promise.all([probeMedia(videoPath), probeMedia(audioSourcePath)])
  if (vMeta.width <= 0 || vMeta.height <= 0) {
    throw new Error('找不到有效視訊軌道。')
  }
  if (!aMeta.hasAudio) {
    throw new NoAudioTrackError('所選檔案沒有可用音軌。')
  }

  const vDur = vMeta.videoDuration || vMeta.duration
  if (!(vDur > 0) && vMeta.videoFrames <= 0) {
    throw new Error('無法讀取影片長度。')
  }

  const targetSamples =
    vMeta.rFrameRate === '24/1' && vMeta.avgFrameRate === '24/1' && vMeta.videoFrames > 0
      ? vMeta.videoFrames * SAMPLES_PER_24FPS_FRAME
      : Math.max(1, Math.round(vDur * AUDIO_SAMPLE_RATE))

  const requestedMode: MuxAudioMode = opts.mode === 'mix' ? 'mix' : 'replace'
  const rawOffset = Number(opts.offsetSec ?? 0)
  const offsetSec = Number.isFinite(rawOffset)
    ? Math.max(-600, Math.min(600, rawOffset))
    : 0
  const rawAudioGain = Number(opts.audioGain ?? 1)
  const audioGain = Number.isFinite(rawAudioGain)
    ? Math.max(0, Math.min(2, rawAudioGain))
    : 1
  const rawOrigGain = Number(opts.originalGain ?? 0.25)
  const originalGain = Number.isFinite(rawOrigGain)
    ? Math.max(0, Math.min(2, rawOrigGain))
    : 0.25

  const addedAudioExhausted =
    (offsetSec > 0.001 && offsetSec >= vDur - 0.001) ||
    (offsetSec < -0.001 && aMeta.audioDuration > 0 && -offsetSec >= aMeta.audioDuration - 0.001)

  const addParts = [
    `aresample=${AUDIO_SAMPLE_RATE}:async=1`,
    `aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo`,
    'asetpts=PTS-STARTPTS',
  ]
  if (offsetSec > 0.001) {
    const delaySamps = Math.min(Math.round(offsetSec * AUDIO_SAMPLE_RATE), targetSamples)
    addParts.push(`adelay=${delaySamps}S:all=1`)
    addParts.push('apad', `atrim=end_sample=${targetSamples}`, 'asetpts=PTS-STARTPTS')
  } else if (offsetSec < -0.001) {
    const skipSamps = Math.round(-offsetSec * AUDIO_SAMPLE_RATE)
    addParts.push(
      'apad',
      `atrim=start_sample=${skipSamps}:end_sample=${skipSamps + targetSamples}`,
      'asetpts=PTS-STARTPTS',
    )
  } else {
    addParts.push('apad', `atrim=end_sample=${targetSamples}`, 'asetpts=PTS-STARTPTS')
  }
  if (Math.abs(audioGain - 1) > 0.0005) {
    addParts.push(`volume=${audioGain.toFixed(3)}`)
  }

  const effectiveMode: MuxAudioMode =
    requestedMode === 'mix' && vMeta.hasAudio ? 'mix' : 'replace'

  const MP4_COPYABLE_VIDEO_CODECS = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg4'])
  const canCopyVideo = MP4_COPYABLE_VIDEO_CODECS.has(vMeta.videoCodec)

  const buildMuxArgs = (copyVideo: boolean): string[] => {
    const vCodecArgs = copyVideo
      ? ['-c:v', 'copy']
      : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-crf', '20']

    if (effectiveMode === 'mix') {
      const origChain = [
        `aresample=${AUDIO_SAMPLE_RATE}:async=1`,
        `aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo`,
        'apad',
        `atrim=end_sample=${targetSamples}`,
        'asetpts=PTS-STARTPTS',
        `volume=${originalGain.toFixed(3)}`,
      ].join(',')
      if (addedAudioExhausted) {
        return [
          '-loglevel',
          'error',
          '-y',
          '-protocol_whitelist',
          'file',
          '-i',
          videoPath,
          '-map',
          '0:v:0',
          '-map',
          '0:a:0',
          ...vCodecArgs,
          '-af',
          `${origChain},alimiter=limit=0.95:level=disabled`,
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          outPath,
        ]
      }
      const filterComplex =
        `[0:a:0]${origChain}[orig];` +
        `[1:a:0]${addParts.join(',')}[add];` +
        '[orig][add]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95:level=disabled[aout]'
      return [
        '-loglevel',
        'error',
        '-y',
        '-protocol_whitelist',
        'file',
        '-i',
        videoPath,
        '-protocol_whitelist',
        'file',
        '-i',
        audioSourcePath,
        '-filter_complex',
        filterComplex,
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
        ...vCodecArgs,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        outPath,
      ]
    }

    if (addedAudioExhausted) {
      const afSilent = `atrim=end_sample=${targetSamples},asetpts=PTS-STARTPTS`
      return [
        '-loglevel',
        'error',
        '-y',
        '-protocol_whitelist',
        'file',
        '-i',
        videoPath,
        '-f',
        'lavfi',
        '-i',
        `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...vCodecArgs,
        '-af',
        afSilent,
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        outPath,
      ]
    }

    return [
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'file',
      '-i',
      videoPath,
      '-protocol_whitelist',
      'file',
      '-i',
      audioSourcePath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      ...vCodecArgs,
      '-af',
      addParts.join(','),
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      outPath,
    ]
  }

  let videoCopied = canCopyVideo
  let proc = await execBin('ffmpeg', buildMuxArgs(videoCopied), 120_000)
  if (proc.code !== 0 && videoCopied) {
    // Fallback to H.264 re-encode when source video stream cannot be copied cleanly into MP4
    videoCopied = false
    proc = await execBin('ffmpeg', buildMuxArgs(false), 180_000)
  }
  if (proc.code !== 0) {
    throw new Error(`無損合音失敗：${proc.stderr.slice(0, 200)}`)
  }

  const outMeta = await probeMedia(outPath)
  return {
    duration: Math.round((outMeta.videoDuration || outMeta.duration) * 100) / 100,
    mode: effectiveMode,
    offsetSec: Math.round(offsetSec * 1000) / 1000,
    videoCopied,
    engine: 'native-ffmpeg',
  }
}

/**
 * Normalize audio to 44.1kHz stereo WAV; if larger than 120 MiB, fall back to 192k MP3.
 */
export async function normalizeAudioWav(
  inPath: string,
  outWav: string,
  outMp3: string,
): Promise<NormalizedAudioResult> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }
  const fsPromises = await loadNodeFsPromises()

  const proc = await execBin(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'file',
      '-i',
      inPath,
      '-vn',
      '-ar',
      '44100',
      '-ac',
      '2',
      outWav,
    ],
    120_000,
  )
  if (proc.code !== 0) {
    throw new Error(`音訊轉檔失敗：${proc.stderr.slice(0, 200)}`)
  }

  const wavStat = await fsPromises.stat(outWav)
  if (wavStat.size <= MAX_AUDIO_BYTES) {
    const probed = await probeMedia(outWav)
    return {
      path: outWav,
      mime: 'audio/wav',
      ext: '.wav',
      duration: Math.round(probed.duration * 100) / 100,
      size: wavStat.size,
      engine: 'native-ffmpeg',
    }
  }

  const proc2 = await execBin(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'file',
      '-i',
      inPath,
      '-vn',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '192k',
      outMp3,
    ],
    120_000,
  )
  if (proc2.code !== 0) {
    throw new Error(`MP3 轉檔失敗：${proc2.stderr.slice(0, 200)}`)
  }

  const mp3Stat = await fsPromises.stat(outMp3)
  const probed = await probeMedia(outMp3)
  return {
    path: outMp3,
    mime: 'audio/mpeg',
    ext: '.mp3',
    duration: Math.round(probed.duration * 100) / 100,
    size: mp3Stat.size,
    engine: 'native-ffmpeg',
  }
}
