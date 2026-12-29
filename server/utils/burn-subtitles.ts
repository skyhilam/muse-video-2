/**
 * Bilingual subtitle burn-in tool (`muse_burn_subtitles`).
 * Renders Traditional Chinese (top) + English (bottom) PNG subtitle cards via ImageMagick
 * and burns them into local videos via ffmpeg `overlay` (no libass / drawtext required).
 *
 * Strictly Node-runtime only (lazy dynamic imports via `./runtime`); zero top-level `node:*` imports.
 * Never uses `shell: true`, never overwrites `input_path`, preserves original resolution/audio/duration,
 * and never silently guesses subtitle timing when cues lack timestamps and local ASR is unavailable.
 */

import { redactSecretText } from '#shared/mcp/protocol'
import {
  resolveRegularInputFile,
  roundTo,
  runFfmpegSpawn,
  runWithConcurrency,
} from './clip-compare'
import { findFfmpegOk, probeMedia, type ProbeMediaResult } from './native-media'
import {
  isCloudflareRuntime,
  loadNodeChildProcess,
  loadNodeFs,
  loadNodeFsPromises,
  loadNodeOs,
  loadNodePath,
} from './runtime'

export type SubtitlePosition = 'lower' | 'upper'
export type SubtitleTimingSource = 'explicit_cues' | 'local_asr'

export interface SubtitleCueInput {
  start_sec?: number
  end_sec?: number
  zh: string
  en: string
}

export interface SubtitleCueLayoutBox {
  x: number
  y: number
  width: number
  height: number
}

export interface BurnedSubtitleCue {
  index: number
  start_sec: number
  end_sec: number
  zh: string
  en: string
  card_box: SubtitleCueLayoutBox
  zh_box: SubtitleCueLayoutBox
  en_box: SubtitleCueLayoutBox
}

export interface SubtitleAsrSegment {
  start_sec: number
  end_sec: number
  text: string
}

export interface BurnSubtitlesOptions {
  inputPath: string
  outputPath?: string
  cues: SubtitleCueInput[]
  position?: SubtitlePosition
  fontPath?: string
  fontScale?: number
  asrLanguage?: string
  overwrite?: boolean
}

export interface BurnSubtitlesResult {
  tool: 'muse_burn_subtitles'
  input_path: string
  output_path: string
  timing_source: SubtitleTimingSource
  position: SubtitlePosition
  resolution: string
  width: number
  height: number
  aspect_ratio: string
  duration_sec: number
  preserved_original_audio: boolean
  audio_stream_copied: boolean
  audio_codec: string | null
  font_path: string
  magick_bin: string
  bottom_safe_margin_ratio: number
  cues: BurnedSubtitleCue[]
  asr_segments?: SubtitleAsrSegment[]
  source_probe: ProbeMediaResult
  output_probe: ProbeMediaResult
}

export interface SubtitleTypography {
  marginX: number
  maxCardWidth: number
  maxTextWidth: number
  padX: number
  padY: number
  zhPointSize: number
  enPointSize: number
  zhStrokeWidth: number
  enStrokeWidth: number
  lineGap: number
  cornerRadius: number
  bottomSafeMarginPx: number
  upperAnchorTopPx: number
}

export interface SubtitleCardPlacement {
  card_box: SubtitleCueLayoutBox
  zh_local: SubtitleCueLayoutBox
  en_local: SubtitleCueLayoutBox
  zh_box: SubtitleCueLayoutBox
  en_box: SubtitleCueLayoutBox
  bottom_safe_margin_ratio: number
  corner_radius: number
}

export interface ValidatedTimedCue {
  start_sec: number
  end_sec: number
  zh: string
  en: string
}

export interface ValidatedUntimedCue {
  zh: string
  en: string
}

export type ValidatedCuesResult =
  | { timingSource: 'explicit_cues'; cues: ValidatedTimedCue[] }
  | { timingSource: 'local_asr'; cues: ValidatedUntimedCue[] }

const MIN_FONT_SCALE = 0.7
const MAX_FONT_SCALE = 1.5
const MAX_CUES = 500
const MAX_CUE_TEXT_LEN = 500
const DEFAULT_BOTTOM_SAFE_RATIO = 0.20
const DEFAULT_UPPER_ANCHOR_RATIO = 0.14
const RENDER_CONCURRENCY = 4
const SAMPLE_RATE_ASR = 16_000
const MAGICK_TIMEOUT_MS = 30_000
const FFMPEG_BURN_TIMEOUT_MS = 300_000
const FFMPEG_SIGNAL_TIMEOUT_MS = 60_000
const ASR_PROBE_TIMEOUT_MS = 5_000
const ASR_RUN_TIMEOUT_MS = 180_000
const ASR_ERROR_NOTE_MAX_LEN = 1200

const WELL_KNOWN_MAGICK_BINS = [
  '/opt/homebrew/bin/magick',
  '/usr/local/bin/magick',
  '/usr/bin/magick',
] as const

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export const PY_SUBTITLE_ASR_SCRIPT = [
  'import json, sys, wave',
  'import numpy as np',
  'from faster_whisper import WhisperModel',
  'wav_path, lang, model_name = sys.argv[1], sys.argv[2], sys.argv[3]',
  'lang_opt = None if (not lang or lang == "auto") else lang',
  'try:',
  '    with wave.open(wav_path, "rb") as wf:',
  '        comptype = wf.getcomptype()',
  '        sampwidth = wf.getsampwidth()',
  '        nchannels = wf.getnchannels()',
  '        framerate = wf.getframerate()',
  '        if comptype != "NONE" or sampwidth != 2:',
  '            raise ValueError(',
  '                f"Unsupported WAV format: expected 16-bit PCM (comptype=\'NONE\', sampwidth=2), got comptype={comptype!r}, sampwidth={sampwidth} ({sampwidth * 8}-bit)"',
  '            )',
  '        if nchannels != 1:',
  '            raise ValueError(f"Unsupported WAV channels: expected mono (1 channel), got {nchannels}")',
  '        if framerate != 16000:',
  '            raise ValueError(f"Unsupported WAV sample rate: expected 16000 Hz, got {framerate} Hz")',
  '        raw_pcm = wf.readframes(wf.getnframes())',
  'except wave.Error as exc:',
  '    raise ValueError(f"Unsupported or invalid WAV file (expected 16-bit PCM WAV): {exc}") from exc',
  'audio_array = np.frombuffer(raw_pcm, dtype="<i2").astype(np.float32) / np.float32(32768.0)',
  'model = WhisperModel(model_name, device="cpu", compute_type="int8")',
  'segments, _info = model.transcribe(audio_array, language=lang_opt, vad_filter=False)',
  'out = []',
  'for seg in segments:',
  '    out.append({"start_sec": round(float(seg.start), 3), "end_sec": round(float(seg.end), 3), "text": (seg.text or "").strip()})',
  'print(json.dumps({"model": model_name, "segments": out}, ensure_ascii=False))',
].join('\n')

interface ExecTextResult {
  code: number
  stdout: string
  stderr: string
  errorMessage?: string
}

async function execBinText(
  bin: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<ExecTextResult> {
  const { execFile } = await loadNodeChildProcess()
  return await new Promise<ExecTextResult>((resolve) => {
    execFile(
      bin,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
        env,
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
          stderr: stderr ?? '',
          errorMessage: err.message,
        })
      },
    )
  })
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  const [fsPromises, fs] = await Promise.all([loadNodeFsPromises(), loadNodeFs()])
  try {
    await fsPromises.access(filePath, fs.constants.X_OK)
    const st = await fsPromises.stat(filePath)
    return st.isFile()
  } catch {
    return false
  }
}

async function isRegularFile(filePath: string): Promise<boolean> {
  const fsPromises = await loadNodeFsPromises()
  try {
    const st = await fsPromises.stat(filePath)
    return st.isFile()
  } catch {
    return false
  }
}

async function findExecutableOnPath(name: string): Promise<string | null> {
  if (isCloudflareRuntime()) return null
  const path = await loadNodePath()
  const envPath = process.env.PATH || ''
  const dirs = envPath.split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    if (await isExecutableFile(candidate)) return candidate
  }
  return null
}

/** Locate ImageMagick `magick` binary (env override, PATH, then well-known install paths). */
export async function findMagickBin(): Promise<string | null> {
  if (isCloudflareRuntime()) return null
  const envBin = process.env.MUSE_MAGICK_BIN?.trim()
  if (envBin && await isExecutableFile(envBin)) {
    return envBin
  }
  const onPath = await findExecutableOnPath('magick')
  if (onPath) return onPath
  for (const candidate of WELL_KNOWN_MAGICK_BINS) {
    if (await isExecutableFile(candidate)) return candidate
  }
  return null
}

/** Resolve the font file used to render Traditional Chinese + English subtitle text. */
export async function resolveSubtitleFontPath(explicitFontPath?: string): Promise<string> {
  const [os, path] = await Promise.all([loadNodeOs(), loadNodePath()])
  if (explicitFontPath !== undefined) {
    if (typeof explicitFontPath !== 'string' || !explicitFontPath.trim()) {
      throw new Error('font_path 若有提供，必須係非空字串。')
    }
    const resolved = path.resolve(explicitFontPath.trim())
    if (!(await isRegularFile(resolved))) {
      throw new Error(`找不到指定字型檔案：${resolved}`)
    }
    return resolved
  }

  const candidates = [
    process.env.MUSE_SUBTITLE_FONT?.trim() || '',
    path.join(os.homedir(), 'Library', 'Fonts', 'NotoSansTC-VariableFont_wght.ttf'),
    '/Library/Fonts/NotoSansTC-VariableFont_wght.ttf',
    path.join(os.homedir(), 'Library', 'Fonts', 'NotoSansTC-SemiBold.ttf'),
    path.join(os.homedir(), 'Library', 'Fonts', 'NotoSansTC-Medium.ttf'),
    path.join(os.homedir(), 'Library', 'Fonts', 'NotoSansTC-Regular.ttf'),
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/Supplemental/PingFang.ttc',
    '/System/Library/Fonts/STHeiti Medium.ttc',
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/System/Library/Fonts/STHeiti Light.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Medium.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansTC-Regular.ttf',
  ].filter(Boolean)

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate)
    if (await isRegularFile(resolved)) {
      return resolved
    }
  }
  throw new Error(
    '找不到可用嘅繁中/英文字型（請安裝 Noto Sans TC 或透過 font_path 指定字型檔路徑）。',
  )
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a))
  let y = Math.abs(Math.trunc(b))
  while (y !== 0) {
    const t = x % y
    x = y
    y = t
  }
  return x || 1
}

/** Simplify pixel dimensions into a clean aspect ratio label (e.g. `720x1280` -> `9:16`). */
export function formatAspectRatio(width: number, height: number): string {
  if (!(width > 0) || !(height > 0)) return 'unknown'
  const g = gcd(width, height)
  return `${Math.round(width / g)}:${Math.round(height / g)}`
}

/** Validate PNG header and read width/height from the IHDR chunk. */
export function readPngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('無效的 PNG 檔案標頭。')
  }
  if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw new Error('PNG 檔案缺少 IHDR 區塊。')
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (!(width > 0) || !(height > 0)) {
    throw new Error(`PNG 尺寸無效：${width}x${height}`)
  }
  return { width, height }
}

export function validateSubtitlePosition(raw: unknown): SubtitlePosition {
  if (raw === undefined || raw === null) return 'lower'
  if (raw === 'lower' || raw === 'upper') return raw
  throw new Error(`無效的 position：${String(raw)}（僅支援 lower 或 upper）。`)
}

export function validateFontScale(raw: unknown): number {
  if (raw === undefined || raw === null) return 1
  if (
    typeof raw !== 'number'
    || !Number.isFinite(raw)
    || raw < MIN_FONT_SCALE
    || raw > MAX_FONT_SCALE
  ) {
    throw new Error(`font_scale 必須係 ${MIN_FONT_SCALE} 至 ${MAX_FONT_SCALE} 之間嘅有效數字。`)
  }
  return raw
}

function validateAsrLanguage(raw: unknown): string {
  if (raw === undefined || raw === null) return 'auto'
  if (typeof raw !== 'string') {
    throw new Error('asr_language 必須係字串。')
  }
  const trimmed = raw.trim()
  if (!trimmed) return 'auto'
  if (trimmed.length > 20 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new Error(`無效的 asr_language：${trimmed}`)
  }
  return trimmed
}

function sanitizeCueText(raw: unknown, field: 'zh' | 'en', idx: number): string {
  if (typeof raw !== 'string') {
    throw new Error(`cues[${idx}].${field} 必須係字串。`)
  }
  const cleaned = raw.replace(/\0/g, '').replace(/\r\n?/g, '\n').trim()
  if (!cleaned) {
    throw new Error(`cues[${idx}].${field} 不能為空。`)
  }
  if (cleaned.length > MAX_CUE_TEXT_LEN) {
    throw new Error(`cues[${idx}].${field} 長度不可超過 ${MAX_CUE_TEXT_LEN} 字元。`)
  }
  return cleaned
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate bilingual subtitle cue array and ensure timing consistency (all timed or all untimed). */
export function validateSubtitleCuesInput(rawCues: unknown): ValidatedCuesResult {
  if (!Array.isArray(rawCues) || rawCues.length === 0) {
    throw new Error('cues 必須係至少包含 1 條字幕嘅陣列。')
  }
  if (rawCues.length > MAX_CUES) {
    throw new Error(`cues 數量不可超過 ${MAX_CUES} 條。`)
  }

  let timedCount = 0
  let untimedCount = 0
  const parsedTimed: ValidatedTimedCue[] = []
  const parsedUntimed: ValidatedUntimedCue[] = []

  for (let i = 0; i < rawCues.length; i += 1) {
    const entry = rawCues[i]
    if (!isPlainObject(entry)) {
      throw new Error(`cues[${i}] 必須係物件（包含 zh、en，以及可選嘅 start_sec、end_sec）。`)
    }
    const zh = sanitizeCueText(entry.zh, 'zh', i)
    const en = sanitizeCueText(entry.en, 'en', i)

    const hasStart = entry.start_sec !== undefined && entry.start_sec !== null
    const hasEnd = entry.end_sec !== undefined && entry.end_sec !== null

    if (hasStart !== hasEnd) {
      throw new Error(`cues[${i}] 必須同時提供 start_sec 同 end_sec，或者兩者同時省略以改用本機 ASR 時間軸。`)
    }

    if (hasStart && hasEnd) {
      const startSec = entry.start_sec
      const endSec = entry.end_sec
      if (typeof startSec !== 'number' || !Number.isFinite(startSec) || startSec < 0) {
        throw new Error(`cues[${i}].start_sec 必須係大於或等於 0 嘅有限數字。`)
      }
      if (typeof endSec !== 'number' || !Number.isFinite(endSec) || endSec <= startSec) {
        throw new Error(`cues[${i}].end_sec 必須係大於 start_sec 嘅有限數字。`)
      }
      timedCount += 1
      parsedTimed.push({
        start_sec: roundTo(startSec, 3),
        end_sec: roundTo(endSec, 3),
        zh,
        en,
      })
    } else {
      untimedCount += 1
      parsedUntimed.push({ zh, en })
    }
  }

  if (timedCount > 0 && untimedCount > 0) {
    throw new Error('cues 時間軸必須一致：請為全部 cues 提供 start_sec/end_sec，或全部省略以使用本機 ASR 時間軸。')
  }

  if (timedCount > 0) {
    for (let i = 0; i < parsedTimed.length; i += 1) {
      const cur = parsedTimed[i]!
      if (cur.end_sec <= cur.start_sec) {
        throw new Error(`cues[${i}].end_sec 必須大於 start_sec。`)
      }
      if (i > 0) {
        const prev = parsedTimed[i - 1]!
        if (cur.start_sec < prev.end_sec - 1e-4) {
          throw new Error(
            `cues[${i}] 時間軸重疊或亂序（start_sec=${cur.start_sec}s < 上一條 end_sec=${prev.end_sec}s）。`,
          )
        }
      }
    }
    return { timingSource: 'explicit_cues', cues: parsedTimed }
  }

  return { timingSource: 'local_asr', cues: parsedUntimed }
}

/** Validate explicit cue timestamps against the actual video duration (clamping end_sec cleanly). */
export function bindTimedCuesToDuration(
  cues: ValidatedTimedCue[],
  videoDurationSec: number,
): ValidatedTimedCue[] {
  if (!(Number.isFinite(videoDurationSec) && videoDurationSec > 0)) {
    throw new Error(`無效的影片長度：${videoDurationSec}`)
  }
  const bound: ValidatedTimedCue[] = []
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i]!
    if (cue.start_sec >= videoDurationSec - 0.001) {
      throw new Error(
        `cues[${i}].start_sec（${cue.start_sec}s）超出影片長度（${roundTo(videoDurationSec, 3)}s）。`,
      )
    }
    const clampedEnd = roundTo(Math.min(cue.end_sec, videoDurationSec), 3)
    const startSec = roundTo(cue.start_sec, 3)
    if (clampedEnd <= startSec) {
      throw new Error(
        `cues[${i}] 經影片長度裁切後時間長度無效（start=${startSec}s, end=${clampedEnd}s）。`,
      )
    }
    bound.push({
      start_sec: startSec,
      end_sec: clampedEnd,
      zh: cue.zh,
      en: cue.en,
    })
  }
  return bound
}

/** Align untimed bilingual cues to local ASR segment timestamps without guessing missing segments. */
export function alignCuesWithAsrSegments(
  untimedCues: ValidatedUntimedCue[],
  segments: SubtitleAsrSegment[],
  videoDurationSec: number,
): ValidatedTimedCue[] {
  if (!(Number.isFinite(videoDurationSec) && videoDurationSec > 0)) {
    throw new Error(`無效的影片長度：${videoDurationSec}`)
  }
  const validSegments = segments
    .filter(
      seg =>
        Number.isFinite(seg.start_sec)
        && Number.isFinite(seg.end_sec)
        && seg.end_sec > seg.start_sec
        && seg.start_sec < videoDurationSec - 0.001,
    )
    .map(seg => ({
      start_sec: roundTo(Math.max(0, seg.start_sec), 3),
      end_sec: roundTo(Math.min(videoDurationSec, seg.end_sec), 3),
      text: seg.text,
    }))
    .filter(seg => seg.end_sec > seg.start_sec)
    .sort((a, b) => a.start_sec - b.start_sec || a.end_sec - b.end_sec)

  if (validSegments.length === 0) {
    throw new Error('本機 ASR 未偵測到有效語音時間段，拒絕自行估算字幕時間；請提供明確 cues 時間軸。')
  }
  if (validSegments.length < untimedCues.length) {
    throw new Error(
      `本機 ASR 僅偵測到 ${validSegments.length} 個語音段，少於提供嘅 ${untimedCues.length} 條 cues；拒絕靜靜估時間，請提供明確 cues 時間軸。`,
    )
  }

  const cueCount = untimedCues.length
  const segCount = validSegments.length
  const aligned: ValidatedTimedCue[] = []

  for (let i = 0; i < cueCount; i += 1) {
    const startIdx = segCount === cueCount ? i : Math.floor((i * segCount) / cueCount)
    const endIdx = segCount === cueCount ? i : Math.floor(((i + 1) * segCount) / cueCount) - 1
    const firstSeg = validSegments[startIdx]!
    const lastSeg = validSegments[Math.max(startIdx, endIdx)]!
    let startSec = firstSeg.start_sec
    if (i > 0) {
      startSec = Math.max(startSec, aligned[i - 1]!.end_sec)
    }
    const endSec = roundTo(Math.min(videoDurationSec, lastSeg.end_sec), 3)
    startSec = roundTo(startSec, 3)
    if (endSec <= startSec) {
      throw new Error(
        `本機 ASR 第 ${i} 組語音段對齊後時間無效（start=${startSec}s, end=${endSec}s），請改提供明確 cues 時間軸。`,
      )
    }
    aligned.push({
      start_sec: startSec,
      end_sec: endSec,
      zh: untimedCues[i]!.zh,
      en: untimedCues[i]!.en,
    })
  }

  return aligned
}

/** Compute responsive subtitle typography and Reels-safe spacing for any frame size. */
export function computeSubtitleTypography(
  videoWidth: number,
  videoHeight: number,
  fontScale = 1,
): SubtitleTypography {
  const minDim = Math.min(videoWidth, videoHeight)
  const marginX = Math.max(20, Math.round(videoWidth * 0.08))
  const maxCardWidth = Math.max(120, videoWidth - marginX * 2)
  const padX = Math.max(12, Math.round(videoWidth * 0.03))
  const padY = Math.max(10, Math.round(minDim * 0.018))
  const zhPointSize = Math.max(16, Math.min(68, Math.round(minDim * 0.05 * fontScale)))
  const enPointSize = Math.max(12, Math.min(48, Math.round(zhPointSize * 0.68)))
  const zhStrokeWidth = Math.max(2, Math.round(zhPointSize * 0.12))
  const enStrokeWidth = Math.max(2, Math.round(enPointSize * 0.12))
  const lineGap = Math.max(6, Math.round(enPointSize * 0.36))
  const cornerRadius = Math.max(8, Math.round(padY * 0.9))
  const maxTextWidth = Math.max(80, maxCardWidth - padX * 2 - zhStrokeWidth * 2)
  const bottomSafeMarginPx = Math.round(videoHeight * DEFAULT_BOTTOM_SAFE_RATIO)
  const upperAnchorTopPx = Math.round(videoHeight * DEFAULT_UPPER_ANCHOR_RATIO)

  return {
    marginX,
    maxCardWidth,
    maxTextWidth,
    padX,
    padY,
    zhPointSize,
    enPointSize,
    zhStrokeWidth,
    enStrokeWidth,
    lineGap,
    cornerRadius,
    bottomSafeMarginPx,
    upperAnchorTopPx,
  }
}

/** Place Traditional Chinese line strictly above English line with Reels bottom-UI safe clearance. */
export function computeSubtitleCardPlacement(
  videoWidth: number,
  videoHeight: number,
  zhSize: { width: number; height: number },
  enSize: { width: number; height: number },
  position: SubtitlePosition,
  fontScale = 1,
): SubtitleCardPlacement {
  const typo = computeSubtitleTypography(videoWidth, videoHeight, fontScale)
  const contentWidth = Math.max(zhSize.width, enSize.width)
  const cardW = Math.min(videoWidth, Math.max(contentWidth + typo.padX * 2, 1))
  const cardH = Math.min(
    videoHeight,
    typo.padY + zhSize.height + typo.lineGap + enSize.height + typo.padY,
  )

  const zhLocalX = Math.max(0, Math.round((cardW - zhSize.width) / 2))
  const zhLocalY = typo.padY
  const enLocalX = Math.max(0, Math.round((cardW - enSize.width) / 2))
  const enLocalY = typo.padY + zhSize.height + typo.lineGap

  const overlayX = Math.max(0, Math.round((videoWidth - cardW) / 2))
  const maxAllowedBottomY = Math.max(0, videoHeight - typo.bottomSafeMarginPx - cardH)
  const overlayY =
    position === 'upper'
      ? Math.max(0, Math.min(typo.upperAnchorTopPx, maxAllowedBottomY))
      : maxAllowedBottomY

  const bottomSafeRatio =
    videoHeight > 0 ? roundTo((videoHeight - (overlayY + cardH)) / videoHeight, 4) : 0

  return {
    card_box: { x: overlayX, y: overlayY, width: cardW, height: cardH },
    zh_local: { x: zhLocalX, y: zhLocalY, width: zhSize.width, height: zhSize.height },
    en_local: { x: enLocalX, y: enLocalY, width: enSize.width, height: enSize.height },
    zh_box: {
      x: overlayX + zhLocalX,
      y: overlayY + zhLocalY,
      width: zhSize.width,
      height: zhSize.height,
    },
    en_box: {
      x: overlayX + enLocalX,
      y: overlayY + enLocalY,
      width: enSize.width,
      height: enSize.height,
    },
    bottom_safe_margin_ratio: bottomSafeRatio,
    corner_radius: Math.min(typo.cornerRadius, Math.floor(Math.min(cardW, cardH) / 2)),
  }
}

/** Build an ffmpeg overlay filter_complex graph using half-open `[start, end)` enable windows. */
export function buildSubtitleOverlayFilterGraph(
  entries: Array<{ x: number; y: number; start_sec: number; end_sec: number }>,
): string {
  if (entries.length === 0) {
    throw new Error('字幕疊圖濾鏡至少需要 1 個 cue。')
  }
  const chains: string[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    const inLabel = i === 0 ? '[0:v]' : `[v${i}]`
    const outLabel = i === entries.length - 1 ? '[vout]' : `[v${i + 1}]`
    const overlayInput = `[${i + 1}:v]`
    const s = entry.start_sec.toFixed(3)
    const e = entry.end_sec.toFixed(3)
    chains.push(
      `${inLabel}${overlayInput}overlay=x=${entry.x}:y=${entry.y}:eof_action=repeat:enable='gte(t,${s})*lt(t,${e})'${outLabel}`,
    )
  }
  return chains.join(';')
}

function sanitizeStem(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80)
  return clean || 'clip'
}

async function assertSafeOutputPath(
  inputPath: string,
  outputPath: string,
  overwrite: boolean,
): Promise<void> {
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const [realInput, inStat] = await Promise.all([
    fsPromises.realpath(inputPath),
    fsPromises.stat(inputPath),
  ])
  const outParentReal = await fsPromises
    .realpath(path.dirname(outputPath))
    .catch(() => path.dirname(outputPath))
  const resolvedViaRealParent = path.join(outParentReal, path.basename(outputPath))

  if (outputPath === inputPath || resolvedViaRealParent === realInput) {
    throw new Error('安全攔截：output_path 不可與 input_path 相同，絕不覆蓋源影片檔。')
  }

  let exists = false
  try {
    await fsPromises.lstat(outputPath)
    exists = true
  } catch {
    exists = false
  }
  if (!exists) return

  const realOut = await fsPromises.realpath(outputPath).catch(() => outputPath)
  const outStat = await fsPromises.stat(outputPath).catch(() => null)
  if (
    realOut === realInput
    || (outStat && outStat.dev === inStat.dev && outStat.ino === inStat.ino)
  ) {
    throw new Error('安全攔截：output_path 不可與 input_path 相同，絕不覆蓋源影片檔。')
  }
  if (outStat?.isDirectory()) {
    throw new Error(`output_path 不能為目錄：${outputPath}`)
  }
  if (!overwrite) {
    throw new Error(`輸出檔案已存在且 overwrite=false，拒絕覆蓋：${outputPath}`)
  }
}

async function probeAudioCodec(filePath: string): Promise<string | null> {
  const res = await execBinText(
    'ffprobe',
    [
      '-v', 'error',
      '-protocol_whitelist', 'file',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name',
      '-of', 'default=nw=1:nk=1',
      filePath,
    ],
    20_000,
  )
  if (res.code !== 0) return null
  const codec = res.stdout.trim().toLowerCase()
  return codec || null
}

async function detectPythonWithFasterWhisper(): Promise<string | null> {
  const path = await loadNodePath()
  const rawCandidates: Array<string | null | undefined> = [
    process.env.MUSE_ASR_PYTHON,
    process.env.FASTER_WHISPER_PYTHON,
    process.env.MUSE_PYTHON,
    process.env.VIRTUAL_ENV ? path.join(process.env.VIRTUAL_ENV, 'bin', 'python3') : null,
    process.env.VIRTUAL_ENV ? path.join(process.env.VIRTUAL_ENV, 'bin', 'python') : null,
    await findExecutableOnPath('python3'),
    await findExecutableOnPath('python'),
  ]
  const seen = new Set<string>()
  for (const raw of rawCandidates) {
    const candidate = raw?.trim()
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    const probe = await execBinText(
      candidate,
      ['-c', 'import faster_whisper; print("OK")'],
      ASR_PROBE_TIMEOUT_MS,
    )
    if (probe.code === 0 && probe.stdout.includes('OK')) {
      return candidate
    }
  }
  return null
}

function parseAsrSegments(rawSegments: unknown): SubtitleAsrSegment[] {
  if (!Array.isArray(rawSegments)) return []
  const segments: SubtitleAsrSegment[] = []
  for (const item of rawSegments) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const startRaw = Number(rec.start_sec ?? rec.start ?? 0)
    const endRaw = Number(rec.end_sec ?? rec.end ?? 0)
    const text = typeof rec.text === 'string' ? rec.text.trim() : ''
    if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw) || endRaw <= startRaw) continue
    segments.push({
      start_sec: roundTo(startRaw, 3),
      end_sec: roundTo(endRaw, 3),
      text,
    })
  }
  return segments
}

function truncateDetail(raw: string, maxLen = ASR_ERROR_NOTE_MAX_LEN): string {
  const trimmed = raw.trim()
  if (trimmed.length <= maxLen) return trimmed
  const marker = '\n...[truncated]...\n'
  const headLen = Math.min(300, Math.floor((maxLen - marker.length) / 3))
  const tailLen = Math.max(1, maxLen - marker.length - headLen)
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(-tailLen)}`
}

async function runLocalAsrSegments(
  inputPath: string,
  hasAudio: boolean,
  asrLanguage: string,
): Promise<SubtitleAsrSegment[]> {
  if (!hasAudio) {
    throw new Error('影片沒有音軌，無法使用本機 ASR 產生字幕時間軸，請提供明確 cues 時間軸。')
  }

  const pyBin = await detectPythonWithFasterWhisper()
  const cliBin = pyBin
    ? null
    : (process.env.MUSE_FASTER_WHISPER_BIN?.trim() || await findExecutableOnPath('faster-whisper'))

  if (!pyBin && !cliBin) {
    throw new Error(
      'cues 未提供時間軸，且本機未偵測到可用的 faster-whisper ASR（已檢查 MUSE_ASR_PYTHON / FASTER_WHISPER_PYTHON / MUSE_PYTHON / VIRTUAL_ENV / PATH）；拒絕靜靜估時間，請改提供明確 start_sec/end_sec 或安裝 faster-whisper。',
    )
  }

  const [fsPromises, os, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])
  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse-sub-asr-'))
  try {
    const wavPath = path.join(tmpDir, 'audio_16k.wav')
    const wavRes = await runFfmpegSpawn(
      [
        '-loglevel', 'error', '-y',
        '-protocol_whitelist', 'file',
        '-i', inputPath,
        '-vn', '-sn', '-dn',
        '-ac', '1',
        '-ar', String(SAMPLE_RATE_ASR),
        '-c:a', 'pcm_s16le',
        '-f', 'wav',
        wavPath,
      ],
      FFMPEG_SIGNAL_TIMEOUT_MS,
    )
    if (wavRes.timedOut || wavRes.code !== 0) {
      throw new Error(
        redactSecretText(`提取本機 ASR 音訊失敗：${truncateDetail(wavRes.stderr || 'unknown error')}`),
      )
    }

    if (pyBin) {
      const modelName = process.env.MUSE_FASTER_WHISPER_MODEL?.trim() || 'small'
      const asrRes = await execBinText(
        pyBin,
        ['-c', PY_SUBTITLE_ASR_SCRIPT, wavPath, asrLanguage, modelName],
        ASR_RUN_TIMEOUT_MS,
        { ...process.env, PYTHONIOENCODING: 'utf-8' },
      )
      if (asrRes.code !== 0) {
        throw new Error(
          redactSecretText(
            `faster-whisper ASR 執行失敗：${truncateDetail(asrRes.stderr || asrRes.errorMessage || 'unknown error')}`,
          ),
        )
      }
      const jsonLine = asrRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .pop()
      if (!jsonLine) {
        throw new Error('faster-whisper ASR 未回傳 JSON 輸出。')
      }
      const parsed = JSON.parse(jsonLine) as { segments?: unknown }
      return parseAsrSegments(parsed.segments)
    }

    const cliArgs: string[] = []
    if (asrLanguage !== 'auto') {
      cliArgs.push('--language', asrLanguage)
    }
    cliArgs.push('--output_format', 'json', '--output_dir', tmpDir, wavPath)
    const cliRes = await execBinText(
      cliBin!,
      cliArgs,
      ASR_RUN_TIMEOUT_MS,
      { ...process.env, PYTHONIOENCODING: 'utf-8' },
    )
    if (cliRes.code !== 0) {
      throw new Error(
        redactSecretText(
          `faster-whisper CLI 執行失敗：${truncateDetail(cliRes.stderr || cliRes.errorMessage || 'unknown error')}`,
        ),
      )
    }
    const files = await fsPromises.readdir(tmpDir)
    const jsonName = files.find(f => f.endsWith('.json'))
    if (!jsonName) {
      throw new Error('faster-whisper CLI 未產生 JSON 結果檔。')
    }
    const rawJson = await fsPromises.readFile(path.join(tmpDir, jsonName), 'utf8')
    const parsed = JSON.parse(rawJson) as { segments?: unknown }
    return parseAsrSegments(parsed.segments)
  } finally {
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function renderTextLayerPng(
  magickBin: string,
  fontPath: string,
  textFilePath: string,
  outPngPath: string,
  opts: {
    maxTextWidth: number
    pointSize: number
    fillColor: string
    strokeColor: string
    strokeWidth: number
  },
): Promise<{ width: number; height: number }> {
  const args = [
    '-background', 'none',
    '-size', `${opts.maxTextWidth}x`,
    '-font', fontPath,
    '-pointsize', String(opts.pointSize),
    '-gravity', 'center',
    '(',
    '-stroke', opts.strokeColor,
    '-strokewidth', String(opts.strokeWidth),
    '-fill', opts.strokeColor,
    `caption:@${textFilePath}`,
    ')',
    '(',
    '-stroke', 'none',
    '-fill', opts.fillColor,
    `caption:@${textFilePath}`,
    ')',
    '-compose', 'Over',
    '-composite',
    '-trim',
    '+repage',
    '-strip',
    `PNG32:${outPngPath}`,
  ]
  const res = await execBinText(magickBin, args, MAGICK_TIMEOUT_MS)
  if (res.code !== 0) {
    throw new Error(`ImageMagick 渲染字幕文字失敗：${truncateDetail(res.stderr || res.errorMessage || 'unknown error', 400)}`)
  }
  const fsPromises = await loadNodeFsPromises()
  const buf = await fsPromises.readFile(outPngPath)
  return readPngDimensions(buf)
}

async function renderBilingualCardPng(
  magickBin: string,
  fontPath: string,
  workDir: string,
  index: number,
  cue: ValidatedTimedCue,
  videoWidth: number,
  videoHeight: number,
  position: SubtitlePosition,
  fontScale: number,
): Promise<{ cardPath: string; burnedCue: BurnedSubtitleCue }> {
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const typo = computeSubtitleTypography(videoWidth, videoHeight, fontScale)

  const zhTxtPath = path.join(workDir, `zh_${index}.txt`)
  const enTxtPath = path.join(workDir, `en_${index}.txt`)
  const zhPngPath = path.join(workDir, `zh_${index}.png`)
  const enPngPath = path.join(workDir, `en_${index}.png`)
  const cardPath = path.join(workDir, `card_${index}.png`)

  await Promise.all([
    fsPromises.writeFile(zhTxtPath, cue.zh, 'utf8'),
    fsPromises.writeFile(enTxtPath, cue.en, 'utf8'),
  ])

  const [zhSize, enSize] = await Promise.all([
    renderTextLayerPng(magickBin, fontPath, zhTxtPath, zhPngPath, {
      maxTextWidth: typo.maxTextWidth,
      pointSize: typo.zhPointSize,
      fillColor: '#FFFFFF',
      strokeColor: 'rgba(0,0,0,0.92)',
      strokeWidth: typo.zhStrokeWidth,
    }),
    renderTextLayerPng(magickBin, fontPath, enTxtPath, enPngPath, {
      maxTextWidth: typo.maxTextWidth,
      pointSize: typo.enPointSize,
      fillColor: '#F1F5F9',
      strokeColor: 'rgba(0,0,0,0.90)',
      strokeWidth: typo.enStrokeWidth,
    }),
  ])

  const placement = computeSubtitleCardPlacement(
    videoWidth,
    videoHeight,
    zhSize,
    enSize,
    position,
    fontScale,
  )

  const { width: cardW, height: cardH } = placement.card_box
  const radius = placement.corner_radius
  const compArgs = [
    '-size', `${cardW}x${cardH}`,
    'xc:none',
    '-fill', 'rgba(10,12,16,0.62)',
    '-draw', `roundrectangle 0,0 ${Math.max(0, cardW - 1)},${Math.max(0, cardH - 1)} ${radius},${radius}`,
    zhPngPath,
    '-geometry', `+${placement.zh_local.x}+${placement.zh_local.y}`,
    '-composite',
    enPngPath,
    '-geometry', `+${placement.en_local.x}+${placement.en_local.y}`,
    '-composite',
    '-strip',
    `PNG32:${cardPath}`,
  ]
  const compRes = await execBinText(magickBin, compArgs, MAGICK_TIMEOUT_MS)
  if (compRes.code !== 0) {
    throw new Error(`ImageMagick 合成雙語字幕卡失敗：${truncateDetail(compRes.stderr || compRes.errorMessage || 'unknown error', 400)}`)
  }

  return {
    cardPath,
    burnedCue: {
      index,
      start_sec: cue.start_sec,
      end_sec: cue.end_sec,
      zh: cue.zh,
      en: cue.en,
      card_box: placement.card_box,
      zh_box: placement.zh_box,
      en_box: placement.en_box,
    },
  }
}

/** Burn Traditional Chinese (top) + English (bottom) subtitles into a local video without altering source/audio/resolution. */
export async function burnSubtitles(options: BurnSubtitlesOptions): Promise<BurnSubtitlesResult> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }
  const magickBin = await findMagickBin()
  if (!magickBin) {
    throw new Error('找不到 ImageMagick（magick），無法將繁中/英文字幕渲染為 PNG 疊圖（本機 ffmpeg 缺少 libass/drawtext）。')
  }

  const inputPath = await resolveRegularInputFile(options.inputPath, 'input_path')
  const position = validateSubtitlePosition(options.position)
  const fontScale = validateFontScale(options.fontScale)
  const asrLanguage = validateAsrLanguage(options.asrLanguage)
  const overwrite = options.overwrite === true
  const validatedCues = validateSubtitleCuesInput(options.cues)
  const fontPath = await resolveSubtitleFontPath(options.fontPath)

  const [fsPromises, os, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])

  let outputPath: string
  if (options.outputPath !== undefined) {
    if (typeof options.outputPath !== 'string' || !options.outputPath.trim()) {
      throw new Error('output_path 若有提供，不能為空字串。')
    }
    outputPath = path.resolve(options.outputPath.trim())
  } else {
    const outDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse-subtitles-'))
    outputPath = path.join(outDir, `${sanitizeStem(path.parse(inputPath).name)}-subtitled.mp4`)
  }

  await assertSafeOutputPath(inputPath, outputPath, overwrite)

  const srcProbe = await probeMedia(inputPath)
  const srcRawDur = srcProbe.videoDuration > 0 ? srcProbe.videoDuration : srcProbe.duration
  if (srcProbe.width <= 0 || srcProbe.height <= 0) {
    throw new Error(`找不到有效視訊軌道：${inputPath}`)
  }
  if (!Number.isFinite(srcRawDur) || srcRawDur <= 0) {
    throw new Error(`無法讀取源影片有效長度：${inputPath}`)
  }

  let timedCues: ValidatedTimedCue[]
  let asrSegments: SubtitleAsrSegment[] | undefined
  if (validatedCues.timingSource === 'explicit_cues') {
    // Strictly never probe or invoke ASR when caller provides explicit cue timestamps.
    timedCues = bindTimedCuesToDuration(validatedCues.cues, srcRawDur)
  } else {
    asrSegments = await runLocalAsrSegments(inputPath, srcProbe.hasAudio, asrLanguage)
    timedCues = alignCuesWithAsrSegments(validatedCues.cues, asrSegments, srcRawDur)
  }

  await fsPromises.mkdir(path.dirname(outputPath), { recursive: true })
  const workDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse-sub-work-'))

  try {
    const rendered: Array<{ cardPath: string; burnedCue: BurnedSubtitleCue }> = new Array(timedCues.length)
    await runWithConcurrency(timedCues.length, RENDER_CONCURRENCY, async (idx) => {
      rendered[idx] = await renderBilingualCardPng(
        magickBin,
        fontPath,
        workDir,
        idx,
        timedCues[idx]!,
        srcProbe.width,
        srcProbe.height,
        position,
        fontScale,
      )
    })

    const filterComplex = buildSubtitleOverlayFilterGraph(
      rendered.map(item => ({
        x: item.burnedCue.card_box.x,
        y: item.burnedCue.card_box.y,
        start_sec: item.burnedCue.start_sec,
        end_sec: item.burnedCue.end_sec,
      })),
    )

    const ffmpegArgs: string[] = [
      '-loglevel', 'error',
      overwrite ? '-y' : '-n',
      '-protocol_whitelist', 'file',
      '-i', inputPath,
    ]
    for (const item of rendered) {
      ffmpegArgs.push('-protocol_whitelist', 'file', '-i', item.cardPath)
    }
    ffmpegArgs.push('-filter_complex', filterComplex, '-map', '[vout]')
    if (srcProbe.hasAudio) {
      ffmpegArgs.push('-map', '0:a:0', '-c:a', 'copy')
    } else {
      ffmpegArgs.push('-an')
    }
    ffmpegArgs.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '18')
    if (!srcProbe.pixFmt || srcProbe.pixFmt === 'yuv420p' || srcProbe.pixFmt === 'yuvj420p') {
      ffmpegArgs.push('-pix_fmt', 'yuv420p')
    }
    ffmpegArgs.push('-movflags', '+faststart', outputPath)

    const burnRes = await runFfmpegSpawn(ffmpegArgs, FFMPEG_BURN_TIMEOUT_MS)
    if (burnRes.timedOut) {
      throw new Error('ffmpeg 燒錄字幕逾時。')
    }
    if (burnRes.code !== 0) {
      throw new Error(`ffmpeg 燒錄字幕失敗：${truncateDetail(burnRes.stderr || 'unknown error', 400)}`)
    }

    const outProbe = await probeMedia(outputPath)
    if (outProbe.width !== srcProbe.width || outProbe.height !== srcProbe.height) {
      throw new Error(
        `輸出解像度與源片不一致（src=${srcProbe.width}x${srcProbe.height}, out=${outProbe.width}x${outProbe.height}）。`,
      )
    }
    if (outProbe.hasAudio !== srcProbe.hasAudio) {
      throw new Error(
        `輸出音軌狀態與源片不一致（src_has_audio=${srcProbe.hasAudio}, out_has_audio=${outProbe.hasAudio}）。`,
      )
    }

    const audioCodec = outProbe.hasAudio ? await probeAudioCodec(outputPath) : null
    const outRawDur = outProbe.videoDuration > 0 ? outProbe.videoDuration : outProbe.duration
    const burnedCues = rendered.map(item => item.burnedCue)
    const minBottomSafeMarginRatio = roundTo(
      Math.min(
        ...burnedCues.map(c => (outProbe.height - (c.card_box.y + c.card_box.height)) / outProbe.height),
      ),
      4,
    )

    const result: BurnSubtitlesResult = {
      tool: 'muse_burn_subtitles',
      input_path: inputPath,
      output_path: outputPath,
      timing_source: validatedCues.timingSource,
      position,
      resolution: `${outProbe.width}x${outProbe.height}`,
      width: outProbe.width,
      height: outProbe.height,
      aspect_ratio: formatAspectRatio(outProbe.width, outProbe.height),
      duration_sec: roundTo(outRawDur, 3),
      preserved_original_audio: srcProbe.hasAudio && outProbe.hasAudio,
      audio_stream_copied: srcProbe.hasAudio && outProbe.hasAudio,
      audio_codec: audioCodec,
      font_path: fontPath,
      magick_bin: magickBin,
      bottom_safe_margin_ratio: minBottomSafeMarginRatio,
      cues: burnedCues,
      source_probe: srcProbe,
      output_probe: outProbe,
    }
    if (asrSegments !== undefined) {
      result.asr_segments = asrSegments
    }
    return result
  } finally {
    await fsPromises.rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}
