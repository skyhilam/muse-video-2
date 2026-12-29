/**
 * Hard-cut + post-cut self-check tool (`muse_cut_and_check`).
 * Strictly Node-runtime only (lazy dynamic imports via `./runtime`); zero top-level `node:*` imports.
 * Never uses `shell: true` or ffmpeg `drawtext` (reuses pure-TS RGB24 bitmap renderer from `./clip-compare`).
 * Never overwrites the source video file and never auto-installs Python/ASR packages.
 */

import { redactSecretText } from '#shared/mcp/protocol'
import {
  blitRgb24,
  drawBitmapText,
  encodeCanvasToJpeg,
  ensureOutputDir,
  extractFrameRgb24,
  fillRect,
  formatTimestampLabel,
  measureBitmapTextWidth,
  parseRationalFps,
  resolveRegularInputFile,
  roundTo,
  runFfmpegSpawn,
  runWithConcurrency,
  strokeRectBorder,
  toEvenInt,
  type RgbColor,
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

export type CheckStatus = 'pass' | 'fail' | 'unverified'

export interface CutAndCheckOptions {
  inputPath: string
  cutEndSec?: number
  outputPath?: string
  outputDir?: string
  runAsr?: boolean
  expectedLines?: string[]
  overwrite?: boolean
}

export interface CutCheckItem {
  id:
    | 'lace_peel_translucent'
    | 'butterfly_eye_mouth_occlusion'
    | 'hard_cut_no_fade_no_bgm'
    | 'costume_continuity'
  label: string
  category: 'sky_check' | 'continuity_check'
  status: CheckStatus
  automated: boolean
  timestamps: number[]
  evidence_paths: string[]
  method: string
  reason: string
  metrics?: Record<string, unknown>
}

export interface CutAndCheckFrame {
  timestamp_sec: number
  source: 'output' | 'source_post_cut'
  tag: 'checkpoint' | 'pre_cut' | 'post_cut_source'
  path: string
}

export interface AsrSegment {
  start_sec: number
  end_sec: number
  text: string
}

export interface ExpectedLineMatch {
  expected: string
  normalized_expected: string
  matched: boolean
  similarity: number
  matched_segments: AsrSegment[]
}

export interface CutAndCheckAsrResult {
  status: 'ok' | 'unavailable' | 'skipped' | 'error'
  language: 'ja'
  backend: string | null
  model: string | null
  segments: AsrSegment[]
  full_text: string
  expected_lines: string[]
  expected_comparison: ExpectedLineMatch[] | null
  note: string
}

export interface CutAndCheckResult {
  tool: 'muse_cut_and_check'
  input_path: string
  output_path: string
  output_dir: string
  report_path: string
  contact_sheet_path: string
  frames_dir: string
  requested_cut_end_sec: number
  video_duration_sec: number
  audio_duration_sec: number | null
  frame_count: number
  fade_applied: false
  fade_note: string
  source_probe: ProbeMediaResult
  output_probe: ProbeMediaResult
  checks: CutCheckItem[]
  check_summary: { pass: number; fail: number; unverified: number }
  frames: CutAndCheckFrame[]
  asr: CutAndCheckAsrResult
}

const DEFAULT_CUT_END_SEC = 10.8
const MIN_CUT_END_SEC = 0.1
const MAX_CUT_END_SEC = 3600
const BASE_CHECKPOINTS_SEC = [0.0, 0.8, 1.5, 2.4, 2.8, 3.2, 5.0, 5.6, 6.5, 8.0, 8.2] as const
const FRAME_EXTRACT_CONCURRENCY = 4
const FFMPEG_CUT_TIMEOUT_MS = 180_000
const FFMPEG_FRAME_TIMEOUT_MS = 20_000
const FFMPEG_SIGNAL_TIMEOUT_MS = 60_000
const ASR_PROBE_TIMEOUT_MS = 5_000
const ASR_RUN_TIMEOUT_MS = 180_000
const ASR_ERROR_NOTE_MAX_LEN = 1200
const MAX_SHEET_COLS = 5
const MAX_CANVAS_BYTES = 64 * 1024 * 1024
const SAMPLE_RATE_ASR = 16_000
const TAIL_LUMA_SIZE = 64
const REPORT_FILENAME = 'tool-check-report.json'
const CONTACT_SHEET_FILENAME = 'cut-check-sheet.jpg'
const FADE_NOTE =
  '硬切過程未使用任何視訊或音訊 fade/afade 濾鏡，亦未變更解析度或幀率，直接保留源片原聲並以 -t 硬切輸出。'

const COLOR_BG: RgbColor = [15, 17, 21]
const COLOR_HEADER_BG: RgbColor = [26, 30, 38]
const COLOR_LABEL_BG: RgbColor = [34, 38, 46]
const COLOR_FRAME_PAD: RgbColor = [20, 20, 20]
const COLOR_END_BG: RgbColor = [16, 18, 22]
const COLOR_END_BORDER: RgbColor = [56, 63, 76]
const COLOR_TEXT_PRIMARY: RgbColor = [241, 245, 249]
const COLOR_TEXT_MUTED: RgbColor = [148, 163, 184]
const COLOR_ACCENT_OUTPUT: RgbColor = [16, 185, 129]
const COLOR_ACCENT_PRE_CUT: RgbColor = [59, 130, 246]
const COLOR_ACCENT_POST_SRC: RgbColor = [245, 158, 11]

export const PY_FASTER_WHISPER_SCRIPT = [
  'import json, sys, wave',
  'import numpy as np',
  'from faster_whisper import WhisperModel',
  'wav_path, lang, model_name = sys.argv[1], sys.argv[2], sys.argv[3]',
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
  'segments, _info = model.transcribe(audio_array, language=lang, vad_filter=False)',
  'out = []',
  'for seg in segments:',
  '    out.append({"start_sec": round(float(seg.start), 3), "end_sec": round(float(seg.end), 3), "text": (seg.text or "").strip()})',
  'print(json.dumps({"model": model_name, "segments": out}, ensure_ascii=False))',
].join('\n')

interface FramePlanItem {
  timestampSec: number
  seekSec: number
  source: 'output' | 'source_post_cut'
  tag: 'checkpoint' | 'pre_cut' | 'post_cut_source'
  filePath: string
  inputPath: string
  isPreCut: boolean
}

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

async function findExecutableOnPath(name: string): Promise<string | null> {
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

function validateCutEndSec(raw: number | undefined): number {
  const value = raw === undefined ? DEFAULT_CUT_END_SEC : raw
  if (
    typeof value !== 'number'
    || !Number.isFinite(value)
    || value < MIN_CUT_END_SEC
    || value > MAX_CUT_END_SEC
  ) {
    throw new Error(
      `cut_end_sec 必須係 ${MIN_CUT_END_SEC} 至 ${MAX_CUT_END_SEC} 秒之間嘅有效數字。`,
    )
  }
  return value
}

function validateExpectedLines(raw: string[] | undefined): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new Error('expected_lines 必須係字串陣列。')
  }
  const cleaned: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error('expected_lines 內每個項目必須係字串。')
    }
    const trimmed = item.trim()
    if (trimmed) cleaned.push(trimmed)
  }
  return cleaned
}

function formatPaddedSec(tSec: number): string {
  const fixed = Math.max(0, tSec).toFixed(3)
  const [intPart, fracPart] = fixed.split('.')
  return `${(intPart ?? '0').padStart(2, '0')}.${fracPart ?? '000'}`
}

function formatFrameFilename(tSec: number, tag: FramePlanItem['tag']): string {
  const padded = formatPaddedSec(tSec)
  if (tag === 'pre_cut') return `frame_${padded}s_pre_cut.jpg`
  if (tag === 'post_cut_source') return `frame_${padded}s_post_cut_src.jpg`
  return `frame_${padded}s.jpg`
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

async function countVideoFramesFallback(filePath: string): Promise<number> {
  const res = await execBinText(
    'ffprobe',
    [
      '-v', 'error',
      '-protocol_whitelist', 'file',
      '-select_streams', 'v:0',
      '-count_packets',
      '-show_entries', 'stream=nb_read_packets',
      '-of', 'default=nw=1:nk=1',
      filePath,
    ],
    20_000,
  )
  if (res.code !== 0) return 0
  const parsed = Number.parseInt(res.stdout.trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

async function extractSingleJpeg(
  filePath: string,
  outJpgPath: string,
  seekSec: number,
  isPreCut: boolean,
): Promise<boolean> {
  const fsPromises = await loadNodeFsPromises()
  const attempts: string[][] = [
    [
      '-loglevel', 'error', '-y',
      '-protocol_whitelist', 'file',
      '-ss', Math.max(0, seekSec).toFixed(4),
      '-i', filePath,
      '-frames:v', '1',
      '-an', '-sn', '-dn',
      '-q:v', '2',
      outJpgPath,
    ],
  ]
  if (isPreCut) {
    attempts.push(
      [
        '-loglevel', 'error', '-y',
        '-protocol_whitelist', 'file',
        '-sseof', '-0.15',
        '-i', filePath,
        '-frames:v', '1',
        '-an', '-sn', '-dn',
        '-q:v', '2',
        outJpgPath,
      ],
      [
        '-loglevel', 'error', '-y',
        '-protocol_whitelist', 'file',
        '-ss', '0',
        '-i', filePath,
        '-frames:v', '1',
        '-an', '-sn', '-dn',
        '-q:v', '2',
        outJpgPath,
      ],
    )
  }

  for (const args of attempts) {
    const res = await runFfmpegSpawn(args, FFMPEG_FRAME_TIMEOUT_MS)
    if (res.timedOut) {
      throw new Error(`ffmpeg 抽幀逾時（t=${seekSec}s）。`)
    }
    if (res.code === 0) {
      const st = await fsPromises.stat(outJpgPath).catch(() => null)
      if (st && st.size > 0) return true
    }
  }
  return false
}

function chooseSheetCellDimensions(
  width: number,
  height: number,
  cols: number,
  rows: number,
): { cellW: number; cellH: number } {
  const aspect = width > 0 && height > 0 ? width / height : 9 / 16
  let cellW = aspect <= 1 ? 180 : 240
  let cellH = aspect <= 1
    ? toEvenInt(cellW / aspect, 120, 320)
    : toEvenInt(cellW / aspect, 100, 220)

  const estPixels = cols * rows * cellW * cellH + 96 * cols * rows
  const maxPixels = Math.floor(MAX_CANVAS_BYTES / 3)
  if (estPixels > maxPixels && estPixels > 0) {
    const scale = Math.sqrt(maxPixels / estPixels) * 0.92
    cellW = toEvenInt(cellW * scale, 64, cellW)
    cellH = toEvenInt(cellH * scale, 64, cellH)
  }
  return { cellW, cellH }
}

async function renderCutCheckContactSheet(
  plan: FramePlanItem[],
  refWidth: number,
  refHeight: number,
  cutEndSec: number,
  outDurSec: number,
  outPath: string,
): Promise<void> {
  if (plan.length === 0) {
    throw new Error('沒有可用審片幀以生成 contact sheet。')
  }
  const cols = Math.min(MAX_SHEET_COLS, plan.length)
  const rows = Math.ceil(plan.length / cols)
  const { cellW, cellH } = chooseSheetCellDimensions(refWidth, refHeight, cols, rows)

  const outerPad = 12
  const headerH = 28
  const labelStripH = 26
  const gapX = 6
  const gapY = 8
  const slotH = labelStripH + cellH

  const canvasW = outerPad * 2 + cols * cellW + (cols - 1) * gapX
  const canvasH = outerPad * 2 + headerH + 6 + rows * slotH + (rows - 1) * gapY
  const canvas = Buffer.alloc(canvasW * canvasH * 3)
  fillRect(canvas, canvasW, canvasH, 0, 0, canvasW, canvasH, COLOR_BG)

  fillRect(canvas, canvasW, canvasH, outerPad, outerPad, canvasW - outerPad * 2, headerH, COLOR_HEADER_BG)
  const title = `CUT CHECK  CUT=${formatTimestampLabel(cutEndSec)}  OUT=${formatTimestampLabel(outDurSec)}`
  const titleScale = measureBitmapTextWidth(title, 2) <= canvasW - outerPad * 2 - 16 ? 2 : 1
  drawBitmapText(
    canvas,
    canvasW,
    canvasH,
    title,
    outerPad + 8,
    outerPad + Math.floor((headerH - 7 * titleScale) / 2),
    titleScale,
    COLOR_TEXT_PRIMARY,
  )

  const gridTopY = outerPad + headerH + 6
  await runWithConcurrency(plan.length, FRAME_EXTRACT_CONCURRENCY, async (idx) => {
    const item = plan[idx]!
    const row = Math.floor(idx / cols)
    const col = idx % cols
    const x = outerPad + col * (cellW + gapX)
    const y = gridTopY + row * (slotH + gapY)
    const accent =
      item.tag === 'pre_cut'
        ? COLOR_ACCENT_PRE_CUT
        : item.tag === 'post_cut_source'
          ? COLOR_ACCENT_POST_SRC
          : COLOR_ACCENT_OUTPUT

    fillRect(canvas, canvasW, canvasH, x, y, cellW, labelStripH, COLOR_LABEL_BG)
    fillRect(canvas, canvasW, canvasH, x, y, cellW, 3, accent)

    const tsText = formatTimestampLabel(item.timestampSec)
    const cellLabel =
      item.tag === 'pre_cut'
        ? `${tsText} PRE`
        : item.tag === 'post_cut_source'
          ? `${tsText} POST`
          : tsText
    const labelScale = measureBitmapTextWidth(cellLabel, 2) <= cellW - 8 ? 2 : 1
    const labelW = measureBitmapTextWidth(cellLabel, labelScale)
    drawBitmapText(
      canvas,
      canvasW,
      canvasH,
      cellLabel,
      x + Math.floor((cellW - labelW) / 2),
      y + 3 + Math.floor((labelStripH - 3 - 7 * labelScale) / 2),
      labelScale,
      COLOR_TEXT_PRIMARY,
    )

    const frameY = y + labelStripH
    fillRect(canvas, canvasW, canvasH, x, frameY, cellW, cellH, COLOR_FRAME_PAD)
    let rgb = await extractFrameRgb24(item.inputPath, item.seekSec, cellW, cellH)
    if (!rgb && item.isPreCut) {
      rgb = await extractFrameRgb24(item.inputPath, Math.max(0, item.seekSec - 0.12), cellW, cellH)
    }
    if (!rgb) {
      fillRect(canvas, canvasW, canvasH, x, frameY, cellW, cellH, COLOR_END_BG)
      strokeRectBorder(canvas, canvasW, canvasH, x, frameY, cellW, cellH, 2, COLOR_END_BORDER)
      const missText = 'NO FRAME'
      const missW = measureBitmapTextWidth(missText, 1)
      drawBitmapText(
        canvas,
        canvasW,
        canvasH,
        missText,
        x + Math.floor((cellW - missW) / 2),
        frameY + Math.floor((cellH - 7) / 2),
        1,
        COLOR_TEXT_MUTED,
      )
      return
    }
    blitRgb24(canvas, canvasW, canvasH, rgb, cellW, cellH, x, frameY)
  })

  await encodeCanvasToJpeg(canvas, canvasW, canvasH, outPath)
}

async function decodeTailFrameLumasRgb24(
  filePath: string,
  startSec: number,
  windowSec: number,
): Promise<number[]> {
  const frameBytes = TAIL_LUMA_SIZE * TAIL_LUMA_SIZE * 3
  const args = [
    '-loglevel', 'error',
    '-nostats',
    '-protocol_whitelist', 'file',
    '-ss', Math.max(0, startSec).toFixed(4),
    '-i', filePath,
    '-t', Math.max(0.05, windowSec).toFixed(4),
    '-an', '-sn', '-dn',
    '-vf', `scale=${TAIL_LUMA_SIZE}:${TAIL_LUMA_SIZE}:flags=area`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ]
  const res = await runFfmpegSpawn(args, FFMPEG_SIGNAL_TIMEOUT_MS)
  if (res.timedOut || res.code !== 0) {
    return []
  }
  const frameCount = Math.floor(res.stdout.length / frameBytes)
  const pixelCount = TAIL_LUMA_SIZE * TAIL_LUMA_SIZE
  const lumas: number[] = []
  for (let f = 0; f < frameCount; f += 1) {
    const base = f * frameBytes
    let sum = 0
    for (let p = 0; p < pixelCount; p += 1) {
      const idx = base + p * 3
      const r = res.stdout[idx]!
      const g = res.stdout[idx + 1]!
      const b = res.stdout[idx + 2]!
      sum += 0.299 * r + 0.587 * g + 0.114 * b
    }
    lumas.push(sum / pixelCount)
  }
  return lumas
}

async function decodeMonoPcm16k(
  filePath: string,
  maxDurationSec?: number,
): Promise<Float32Array | null> {
  const args = [
    '-hide_banner',
    '-nostats',
    '-loglevel', 'error',
    '-protocol_whitelist', 'file',
    '-i', filePath,
    ...(maxDurationSec !== undefined ? ['-t', Math.max(0.1, maxDurationSec).toFixed(4)] : []),
    '-vn', '-sn', '-dn',
    '-ac', '1',
    '-ar', String(SAMPLE_RATE_ASR),
    '-f', 'f32le',
    'pipe:1',
  ]
  const res = await runFfmpegSpawn(args, FFMPEG_SIGNAL_TIMEOUT_MS)
  if (res.timedOut || res.code !== 0 || res.stdout.length < 4) {
    return null
  }
  const sampleCount = Math.floor(res.stdout.length / 4)
  const samples = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    const val = res.stdout.readFloatLE(i * 4)
    samples[i] = Number.isFinite(val) ? val : 0
  }
  return samples
}

function computeRms(buf: Float32Array, start = 0, end = buf.length): number {
  const s = Math.max(0, start)
  const e = Math.min(buf.length, end)
  const count = e - s
  if (count <= 0) return 0
  let sumSq = 0
  for (let i = s; i < e; i += 1) {
    const v = buf[i]!
    sumSq += v * v
  }
  return Math.sqrt(sumSq / count)
}

function pearsonAtLag(
  src: Float32Array,
  out: Float32Array,
  sliceStart: number,
  sliceEnd: number,
  lag: number,
  step = 1,
): number {
  const start = Math.max(sliceStart, lag)
  const end = Math.min(sliceEnd, src.length, out.length + lag)
  let count = 0
  let sumX = 0
  let sumY = 0
  let sumXX = 0
  let sumYY = 0
  let sumXY = 0
  for (let i = start; i < end; i += step) {
    const x = src[i]!
    const y = out[i - lag]!
    sumX += x
    sumY += y
    sumXX += x * x
    sumYY += y * y
    sumXY += x * y
    count += 1
  }
  if (count < 16) return 0
  const cov = count * sumXY - sumX * sumY
  const varX = count * sumXX - sumX * sumX
  const varY = count * sumYY - sumY * sumY
  const denom = Math.sqrt(Math.max(0, varX) * Math.max(0, varY))
  if (denom <= 1e-12) return 0
  return cov / denom
}

function findBestAudioLag(src: Float32Array, out: Float32Array): number {
  const overlap = Math.min(src.length, out.length)
  if (overlap < 256) return 0

  // Select loudest 3s window in source (handles clips with silent openings).
  const winLen = Math.min(overlap, SAMPLE_RATE_ASR * 3)
  const blockStep = Math.floor(SAMPLE_RATE_ASR * 0.5)
  let bestStart = 0
  let bestEnergy = -1
  if (overlap <= winLen) {
    bestStart = 0
  } else {
    for (let s = 0; s + winLen <= overlap; s += blockStep) {
      const rms = computeRms(src, s, s + winLen)
      if (rms > bestEnergy) {
        bestEnergy = rms
        bestStart = s
      }
    }
  }
  const sliceEnd = bestStart + winLen

  // Coarse search at 4kHz (step=4) across ±100ms (±1600 samples at 16kHz).
  const maxLag16k = Math.min(1600, Math.floor(overlap / 4))
  let coarseLag = 0
  let coarseBest = pearsonAtLag(src, out, bestStart, sliceEnd, 0, 4)
  for (let lag = -maxLag16k; lag <= maxLag16k; lag += 4) {
    if (lag === 0) continue
    const r = pearsonAtLag(src, out, bestStart, sliceEnd, lag, 4)
    if (
      r > coarseBest + 1e-4
      || (Math.abs(r - coarseBest) <= 1e-4 && Math.abs(lag) < Math.abs(coarseLag))
    ) {
      coarseBest = r
      coarseLag = lag
    }
  }

  // Fine search at 16kHz across ±8 samples around coarseLag (plus exact lag=0 check).
  let bestLag = coarseLag
  let bestR = pearsonAtLag(src, out, bestStart, sliceEnd, coarseLag, 1)
  const zeroR = pearsonAtLag(src, out, bestStart, sliceEnd, 0, 1)
  if (zeroR >= bestR - 1e-4) {
    bestR = zeroR
    bestLag = 0
  }
  for (let lag = coarseLag - 8; lag <= coarseLag + 8; lag += 1) {
    if (Math.abs(lag) > maxLag16k) continue
    const r = pearsonAtLag(src, out, bestStart, sliceEnd, lag, 1)
    if (
      r > bestR + 1e-4
      || (Math.abs(r - bestR) <= 1e-4 && Math.abs(lag) < Math.abs(bestLag))
    ) {
      bestR = r
      bestLag = lag
    }
  }
  return bestLag
}

interface AudioSignalAssessment {
  status: CheckStatus
  metrics: Record<string, unknown>
  reason: string
}

async function assessAudioHardCut(
  inputPath: string,
  outputPath: string,
  srcProbe: ProbeMediaResult,
  outProbe: ProbeMediaResult,
  outRawDur: number,
): Promise<AudioSignalAssessment> {
  if (!srcProbe.hasAudio && !outProbe.hasAudio) {
    return {
      status: 'pass',
      metrics: {
        source_has_audio: false,
        output_has_audio: false,
      },
      reason: '源片與輸出均無音軌，未加入背景音樂。',
    }
  }
  if (srcProbe.hasAudio !== outProbe.hasAudio) {
    return {
      status: 'fail',
      metrics: {
        source_has_audio: srcProbe.hasAudio,
        output_has_audio: outProbe.hasAudio,
      },
      reason: srcProbe.hasAudio
        ? '源片有音軌但硬切輸出遺失音軌。'
        : '源片無音軌但硬切輸出多出音軌。',
    }
  }

  const audioVideoDurationDiff = roundTo(outProbe.audioDuration - outRawDur, 4)
  if (Math.abs(audioVideoDurationDiff) > 0.15) {
    return {
      status: 'fail',
      metrics: {
        audio_duration_sec: roundTo(outProbe.audioDuration, 4),
        video_duration_sec: roundTo(outRawDur, 4),
        audio_video_duration_diff_sec: audioVideoDurationDiff,
      },
      reason: `輸出音軌與視訊時長差距過大（${audioVideoDurationDiff}s > 0.15s）。`,
    }
  }

  const [srcPcm, outPcm] = await Promise.all([
    decodeMonoPcm16k(inputPath, outProbe.audioDuration + 0.25),
    decodeMonoPcm16k(outputPath),
  ])
  if (!srcPcm || !outPcm) {
    return {
      status: 'unverified',
      metrics: {
        audio_video_duration_diff_sec: audioVideoDurationDiff,
        pcm_decode_ok: false,
      },
      reason: '無法解碼 16kHz 單聲道 PCM 以進行音軌波形對比。',
    }
  }

  const minLen = Math.min(srcPcm.length, outPcm.length)
  if (minLen < 160) {
    return {
      status: 'unverified',
      metrics: {
        audio_video_duration_diff_sec: audioVideoDurationDiff,
        overlap_samples: minLen,
      },
      reason: '音訊有效採樣點過少，無法可靠進行波形相關性判定。',
    }
  }

  const srcRmsRaw = computeRms(srcPcm, 0, minLen)
  const outRmsRaw = computeRms(outPcm, 0, minLen)
  if (srcRmsRaw < 1e-4) {
    const pass = outRmsRaw < 1e-3
    return {
      status: pass ? 'pass' : 'fail',
      metrics: {
        audio_video_duration_diff_sec: audioVideoDurationDiff,
        source_rms: roundTo(srcRmsRaw, 6),
        output_rms: roundTo(outRmsRaw, 6),
        source_silent: true,
      },
      reason: pass
        ? '源音軌為靜音，輸出亦保持靜音（未混入背景音樂）。'
        : `源音軌為靜音但輸出出現明顯訊號（output_rms=${roundTo(outRmsRaw, 6)}）。`,
    }
  }

  const bestLag = findBestAudioLag(srcPcm, outPcm)
  const iStart = Math.max(0, bestLag)
  const iEnd = Math.min(srcPcm.length, outPcm.length + bestLag)
  const overlap = iEnd - iStart
  if (overlap < 160) {
    return {
      status: 'unverified',
      metrics: {
        audio_video_duration_diff_sec: audioVideoDurationDiff,
        best_lag_samples: bestLag,
        overlap_samples: overlap,
      },
      reason: '對齊後音訊重疊樣本不足，無法判定。',
    }
  }

  let sumSqSrc = 0
  let sumSqOut = 0
  let sumSqDiff = 0
  for (let i = iStart; i < iEnd; i += 1) {
    const s = srcPcm[i]!
    const o = outPcm[i - bestLag]!
    const d = o - s
    sumSqSrc += s * s
    sumSqOut += o * o
    sumSqDiff += d * d
  }
  const srcRms = Math.sqrt(sumSqSrc / overlap)
  const outRms = Math.sqrt(sumSqOut / overlap)
  const residualRms = Math.sqrt(sumSqDiff / overlap)
  const pearsonR = pearsonAtLag(srcPcm, outPcm, iStart, iEnd, bestLag, 1)
  const rmsDiffDb = srcRms > 0 && outRms > 0 ? 20 * Math.log10(outRms / srcRms) : Number.NEGATIVE_INFINITY
  const residualRmsRatio = srcRms > 0 ? residualRms / srcRms : 0

  const tailLen = Math.min(8000, Math.floor(overlap / 2))
  const tailStart = iEnd - tailLen
  let tailSumSqSrc = 0
  let tailSumSqOut = 0
  for (let i = tailStart; i < iEnd; i += 1) {
    const s = srcPcm[i]!
    const o = outPcm[i - bestLag]!
    tailSumSqSrc += s * s
    tailSumSqOut += o * o
  }
  const tailSrcRms = Math.sqrt(tailSumSqSrc / tailLen)
  const tailOutRms = Math.sqrt(tailSumSqOut / tailLen)
  const tailAudioRmsRatio = tailSrcRms >= 1e-4 ? tailOutRms / tailSrcRms : null

  const metrics: Record<string, unknown> = {
    audio_video_duration_diff_sec: audioVideoDurationDiff,
    sample_rate_hz: SAMPLE_RATE_ASR,
    best_lag_samples: bestLag,
    overlap_samples: overlap,
    pearson_r: roundTo(pearsonR, 5),
    rms_diff_db: Number.isFinite(rmsDiffDb) ? roundTo(rmsDiffDb, 3) : null,
    residual_rms_ratio: roundTo(residualRmsRatio, 5),
    tail_audio_rms_ratio: tailAudioRmsRatio !== null ? roundTo(tailAudioRmsRatio, 4) : null,
  }

  const tailFail = tailAudioRmsRatio !== null && (tailAudioRmsRatio < 0.65 || tailAudioRmsRatio > 1.40)
  const tailPass = tailAudioRmsRatio === null || (tailAudioRmsRatio >= 0.80 && tailAudioRmsRatio <= 1.25)

  if (
    Math.abs(audioVideoDurationDiff) > 0.15
    || pearsonR < 0.80
    || !Number.isFinite(rmsDiffDb)
    || Math.abs(rmsDiffDb) > 2.5
    || tailFail
  ) {
    return {
      status: 'fail',
      metrics,
      reason: `音軌訊號與源音軌前段不一致（r=${roundTo(pearsonR, 4)}, rms_diff=${Number.isFinite(rmsDiffDb) ? roundTo(rmsDiffDb, 2) : 'inf'}dB, tail_ratio=${tailAudioRmsRatio !== null ? roundTo(tailAudioRmsRatio, 3) : 'n/a'}）。`,
    }
  }
  if (pearsonR >= 0.90 && Math.abs(rmsDiffDb) <= 1.5 && tailPass) {
    return {
      status: 'pass',
      metrics,
      reason: `輸出音軌與源音軌前段高度一致，無明顯淡出或額外配樂（r=${roundTo(pearsonR, 4)}, rms_diff=${roundTo(rmsDiffDb, 2)}dB, tail_ratio=${tailAudioRmsRatio !== null ? roundTo(tailAudioRmsRatio, 3) : 'n/a'}）。`,
    }
  }
  return {
    status: 'unverified',
    metrics,
    reason: `音軌訊號位於邊界區間，建議人工覆核（r=${roundTo(pearsonR, 4)}, rms_diff=${roundTo(rmsDiffDb, 2)}dB, tail_ratio=${tailAudioRmsRatio !== null ? roundTo(tailAudioRmsRatio, 3) : 'n/a'}）。`,
  }
}

interface VideoFadeAssessment {
  status: CheckStatus
  metrics: Record<string, unknown>
  reason: string
}

async function assessVideoTailFade(
  inputPath: string,
  outputPath: string,
  outRawDur: number,
): Promise<VideoFadeAssessment> {
  const tailWindowSec = Math.min(0.8, outRawDur)
  const tailStart = Math.max(0, outRawDur - tailWindowSec)
  const [outLumas, srcLumas] = await Promise.all([
    decodeTailFrameLumasRgb24(outputPath, tailStart, tailWindowSec),
    decodeTailFrameLumasRgb24(inputPath, tailStart, tailWindowSec),
  ])

  const k = Math.min(outLumas.length, 12)
  const tail = k > 0 ? outLumas.slice(outLumas.length - k) : []
  const srcTail = k > 0 && srcLumas.length > 0 ? srcLumas.slice(Math.max(0, srcLumas.length - Math.min(k, srcLumas.length))) : []

  if (tail.length < 3) {
    return {
      status: 'unverified',
      metrics: { tail_frames_analyzed: tail.length },
      reason: `尾段可解碼影格不足（${tail.length} 幀），無法可靠判斷是否有畫面淡出。`,
    }
  }

  const startLuma = (tail[0]! + tail[1]!) / 2
  const endLuma = tail[tail.length - 1]!
  const maxLuma = Math.max(...tail)
  const drop = startLuma - endLuma
  let nonIncreasing = 0
  let strictDecrease = 0
  for (let i = 1; i < tail.length; i += 1) {
    if (tail[i]! <= tail[i - 1]! + 0.5) nonIncreasing += 1
    if (tail[i]! < tail[i - 1]! - 0.5) strictDecrease += 1
  }
  const monotonicRatio = nonIncreasing / (tail.length - 1)
  const srcEndLuma = srcTail.length > 0 ? srcTail[srcTail.length - 1]! : null
  const endDiffVsSource = srcEndLuma !== null ? endLuma - srcEndLuma : null

  const metrics: Record<string, unknown> = {
    tail_window_sec: roundTo(tailWindowSec, 3),
    tail_frames_analyzed: tail.length,
    tail_start_luma: roundTo(startLuma, 2),
    tail_end_luma: roundTo(endLuma, 2),
    tail_luma_drop: roundTo(drop, 2),
    tail_monotonic_ratio: roundTo(monotonicRatio, 3),
    tail_strict_decrease_steps: strictDecrease,
    source_tail_end_luma: srcEndLuma !== null ? roundTo(srcEndLuma, 2) : null,
    end_luma_diff_vs_source: endDiffVsSource !== null ? roundTo(endDiffVsSource, 2) : null,
  }

  const monotonicFadeToBlack =
    endLuma <= 14
    && startLuma >= 28
    && drop >= 22
    && monotonicRatio >= 0.75
    && strictDecrease >= 2
  const darkerThanSource = endDiffVsSource !== null && endDiffVsSource <= -15

  if (monotonicFadeToBlack || darkerThanSource) {
    return {
      status: 'fail',
      metrics,
      reason: monotonicFadeToBlack
        ? `偵測到尾段畫面單調變暗至黑（${roundTo(startLuma, 1)} → ${roundTo(endLuma, 1)}，drop=${roundTo(drop, 1)}，monotonic=${roundTo(monotonicRatio, 2)}）。`
        : `輸出尾幀亮度明顯低於源片同時間點（diff=${roundTo(endDiffVsSource!, 1)}）。`,
    }
  }
  if (startLuma <= 14 && endLuma <= 14 && maxLuma <= 18) {
    return {
      status: 'unverified',
      metrics,
      reason: `尾段整體偏黑（max=${roundTo(maxLuma, 1)}），純亮度無法區分黑場與淡出，請人工檢視尾幀。`,
    }
  }
  if (endDiffVsSource !== null && Math.abs(endDiffVsSource) > 15) {
    return {
      status: 'unverified',
      metrics,
      reason: `輸出尾幀與源片同時間點亮度差異較大（diff=${roundTo(endDiffVsSource, 1)}），請人工覆核。`,
    }
  }
  return {
    status: 'pass',
    metrics,
    reason: `尾段未見單調暗場淡出，與源片同時間點亮度相符（${roundTo(startLuma, 1)} → ${roundTo(endLuma, 1)}，diff_vs_src=${endDiffVsSource !== null ? roundTo(endDiffVsSource, 1) : 'n/a'}）。`,
  }
}

function normalizeJaText(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

function buildBigrams(s: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (let i = 0; i < s.length - 1; i += 1) {
    const bg = s.slice(i, i + 2)
    counts.set(bg, (counts.get(bg) ?? 0) + 1)
  }
  return counts
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) {
    return a.includes(b) || b.includes(a) ? 1 : 0
  }
  const mapA = buildBigrams(a)
  const mapB = buildBigrams(b)
  let intersect = 0
  for (const [bg, countA] of mapA.entries()) {
    const countB = mapB.get(bg) ?? 0
    intersect += Math.min(countA, countB)
  }
  const total = (a.length - 1) + (b.length - 1)
  return total > 0 ? (2 * intersect) / total : 0
}

function bestWindowDice(needle: string, haystack: string): number {
  if (!needle || !haystack) return 0
  if (haystack.includes(needle)) return 1
  if (needle.length < 2 || haystack.length <= needle.length) {
    return diceSimilarity(needle, haystack)
  }
  let best = diceSimilarity(needle, haystack)
  const winLen = needle.length
  const maxStart = haystack.length - winLen
  for (let i = 0; i <= maxStart; i += 1) {
    const sim = diceSimilarity(needle, haystack.slice(i, i + winLen))
    if (sim > best) best = sim
  }
  return best
}

function hasSharedBigram(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a.length < 2 || b.length < 2) return b.includes(a) || a.includes(b)
  if (b.includes(a) || a.includes(b)) return true
  const setA = new Set<string>()
  for (let i = 0; i < a.length - 1; i += 1) setA.add(a.slice(i, i + 2))
  for (let i = 0; i < b.length - 1; i += 1) {
    if (setA.has(b.slice(i, i + 2))) return true
  }
  return false
}

export function compareExpectedJapaneseLines(
  expectedLines: string[],
  segments: AsrSegment[],
  fullText: string,
): ExpectedLineMatch[] {
  const normFull = normalizeJaText(fullText || segments.map(s => s.text).join(''))
  return expectedLines.map((expected) => {
    const normExp = normalizeJaText(expected)
    if (!normExp) {
      return {
        expected,
        normalized_expected: '',
        matched: false,
        similarity: 0,
        matched_segments: [],
      }
    }

    let bestSim = bestWindowDice(normExp, normFull)
    const exactInFull = normFull.includes(normExp)
    if (exactInFull) bestSim = 1

    const scoredSegs: Array<{ seg: AsrSegment; sim: number; overlap: boolean }> = []
    for (const seg of segments) {
      const normSeg = normalizeJaText(seg.text)
      if (!normSeg) continue
      const sim = normSeg.includes(normExp) ? 1 : bestWindowDice(normExp, normSeg)
      if (sim > bestSim) bestSim = sim
      const overlap = sim >= 0.4 || hasSharedBigram(normExp, normSeg)
      scoredSegs.push({ seg, sim, overlap })
    }

    const similarity = roundTo(Math.min(1, Math.max(0, bestSim)), 4)
    const matched = exactInFull || similarity >= 0.72
    let matchedSegments = scoredSegs.filter(s => s.overlap).map(s => s.seg)
    if (matchedSegments.length === 0 && matched && scoredSegs.length > 0) {
      scoredSegs.sort((a, b) => b.sim - a.sim)
      matchedSegments = [scoredSegs[0]!.seg]
    }

    return {
      expected,
      normalized_expected: normExp,
      matched,
      similarity,
      matched_segments: matchedSegments,
    }
  })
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

function parseAsrSegments(rawSegments: unknown): AsrSegment[] {
  if (!Array.isArray(rawSegments)) return []
  const segments: AsrSegment[] = []
  for (const item of rawSegments) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const startRaw = Number(rec.start_sec ?? rec.start ?? 0)
    const endRaw = Number(rec.end_sec ?? rec.end ?? 0)
    const text = typeof rec.text === 'string' ? rec.text.trim() : ''
    if (!text) continue
    segments.push({
      start_sec: Number.isFinite(startRaw) ? roundTo(startRaw, 3) : 0,
      end_sec: Number.isFinite(endRaw) ? roundTo(endRaw, 3) : 0,
      text,
    })
  }
  return segments
}

function truncateAsrErrorDetail(raw: string, maxLen = ASR_ERROR_NOTE_MAX_LEN): string {
  const trimmed = raw.trim()
  if (trimmed.length <= maxLen) return trimmed
  const marker = '\n...[truncated]...\n'
  const headLen = Math.min(300, Math.floor((maxLen - marker.length) / 3))
  const tailLen = Math.max(1, maxLen - marker.length - headLen)
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(-tailLen)}`
}

async function runJapaneseAsr(
  outputPath: string,
  hasAudio: boolean,
  runAsr: boolean,
  expectedLines: string[],
): Promise<CutAndCheckAsrResult> {
  if (!runAsr) {
    return {
      status: 'skipped',
      language: 'ja',
      backend: null,
      model: null,
      segments: [],
      full_text: '',
      expected_lines: expectedLines,
      expected_comparison: null,
      note: 'run_asr=false，已略過日文語音辨識。',
    }
  }
  if (!hasAudio) {
    return {
      status: 'unavailable',
      language: 'ja',
      backend: null,
      model: null,
      segments: [],
      full_text: '',
      expected_lines: expectedLines,
      expected_comparison: null,
      note: '輸出影片沒有音軌，無法執行日文語音辨識。',
    }
  }

  const pyBin = await detectPythonWithFasterWhisper()
  const cliBin = pyBin
    ? null
    : (process.env.MUSE_FASTER_WHISPER_BIN?.trim() || await findExecutableOnPath('faster-whisper'))

  if (!pyBin && !cliBin) {
    return {
      status: 'unavailable',
      language: 'ja',
      backend: null,
      model: null,
      segments: [],
      full_text: '',
      expected_lines: expectedLines,
      expected_comparison: null,
      note: '本機未偵測到 faster-whisper（已檢查 MUSE_ASR_PYTHON / FASTER_WHISPER_PYTHON / MUSE_PYTHON / VIRTUAL_ENV / PATH python3 / python / faster-whisper），未自動安裝套件；請自行安裝後再試。',
    }
  }

  const [fsPromises, os, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])
  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse-asr-'))
  try {
    const wavPath = path.join(tmpDir, 'audio_16k.wav')
    const wavRes = await runFfmpegSpawn(
      [
        '-loglevel', 'error', '-y',
        '-protocol_whitelist', 'file',
        '-i', outputPath,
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
      return {
        status: 'error',
        language: 'ja',
        backend: pyBin ?? cliBin,
        model: null,
        segments: [],
        full_text: '',
        expected_lines: expectedLines,
        expected_comparison: null,
        note: redactSecretText(`提取 ASR 臨時音訊失敗：${truncateAsrErrorDetail(wavRes.stderr || 'unknown error')}`),
      }
    }

    if (pyBin) {
      const modelName = process.env.MUSE_FASTER_WHISPER_MODEL?.trim() || 'small'
      const asrRes = await execBinText(
        pyBin,
        ['-c', PY_FASTER_WHISPER_SCRIPT, wavPath, 'ja', modelName],
        ASR_RUN_TIMEOUT_MS,
        { ...process.env, PYTHONIOENCODING: 'utf-8' },
      )
      if (asrRes.code !== 0) {
        return {
          status: 'error',
          language: 'ja',
          backend: `python:${pyBin}`,
          model: modelName,
          segments: [],
          full_text: '',
          expected_lines: expectedLines,
          expected_comparison: null,
          note: redactSecretText(
            `faster-whisper 執行失敗：${truncateAsrErrorDetail(asrRes.stderr || asrRes.errorMessage || 'unknown error')}`,
          ),
        }
      }

      const jsonLine = asrRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .pop()
      if (!jsonLine) {
        return {
          status: 'error',
          language: 'ja',
          backend: `python:${pyBin}`,
          model: modelName,
          segments: [],
          full_text: '',
          expected_lines: expectedLines,
          expected_comparison: null,
          note: 'faster-whisper 未回傳 JSON 輸出。',
        }
      }
      const parsed = JSON.parse(jsonLine) as { model?: string; segments?: unknown }
      const segments = parseAsrSegments(parsed.segments)
      const fullText = segments.map(s => s.text).join(' ').trim()
      const expectedComparison = expectedLines.length > 0
        ? compareExpectedJapaneseLines(expectedLines, segments, fullText)
        : null
      return {
        status: 'ok',
        language: 'ja',
        backend: `python:${pyBin}`,
        model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : modelName,
        segments,
        full_text: fullText,
        expected_lines: expectedLines,
        expected_comparison: expectedComparison,
        note: `已完成日文 ASR（共 ${segments.length} 段）。`,
      }
    }

    // CLI fallback: faster-whisper binary
    const cliRes = await execBinText(
      cliBin!,
      ['--language', 'ja', '--output_format', 'json', '--output_dir', tmpDir, wavPath],
      ASR_RUN_TIMEOUT_MS,
      { ...process.env, PYTHONIOENCODING: 'utf-8' },
    )
    if (cliRes.code !== 0) {
      return {
        status: 'error',
        language: 'ja',
        backend: `cli:${cliBin}`,
        model: null,
        segments: [],
        full_text: '',
        expected_lines: expectedLines,
        expected_comparison: null,
        note: redactSecretText(
          `faster-whisper CLI 執行失敗：${truncateAsrErrorDetail(cliRes.stderr || cliRes.errorMessage || 'unknown error')}`,
        ),
      }
    }
    const files = await fsPromises.readdir(tmpDir)
    const jsonName = files.find(f => f.endsWith('.json'))
    if (!jsonName) {
      return {
        status: 'error',
        language: 'ja',
        backend: `cli:${cliBin}`,
        model: null,
        segments: [],
        full_text: '',
        expected_lines: expectedLines,
        expected_comparison: null,
        note: 'faster-whisper CLI 未產生 JSON 結果檔。',
      }
    }
    const rawJson = await fsPromises.readFile(path.join(tmpDir, jsonName), 'utf8')
    const parsed = JSON.parse(rawJson) as { model?: string; segments?: unknown; text?: string }
    const segments = parseAsrSegments(parsed.segments)
    const fullText = (
      segments.map(s => s.text).join(' ').trim()
      || (typeof parsed.text === 'string' ? parsed.text.trim() : '')
    )
    const expectedComparison = expectedLines.length > 0
      ? compareExpectedJapaneseLines(expectedLines, segments, fullText)
      : null
    return {
      status: 'ok',
      language: 'ja',
      backend: `cli:${cliBin}`,
      model: typeof parsed.model === 'string' ? parsed.model : null,
      segments,
      full_text: fullText,
      expected_lines: expectedLines,
      expected_comparison: expectedComparison,
      note: `已完成日文 ASR（CLI，共 ${segments.length} 段）。`,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      status: 'error',
      language: 'ja',
      backend: pyBin ? `python:${pyBin}` : cliBin ? `cli:${cliBin}` : null,
      model: null,
      segments: [],
      full_text: '',
      expected_lines: expectedLines,
      expected_comparison: null,
      note: redactSecretText(`日文 ASR 發生錯誤：${truncateAsrErrorDetail(msg)}`),
    }
  } finally {
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

function selectFramesInRange(
  frames: CutAndCheckFrame[],
  minSec: number,
  maxSec: number,
  includeOutputOnly = true,
): { timestamps: number[]; evidencePaths: string[] } {
  const matched = frames.filter(
    f => (!includeOutputOnly || f.source === 'output')
      && f.timestamp_sec >= minSec - 0.001
      && f.timestamp_sec <= maxSec + 0.001,
  )
  return {
    timestamps: matched.map(f => f.timestamp_sec),
    evidencePaths: matched.map(f => f.path),
  }
}

export async function cutAndCheckVideo(options: CutAndCheckOptions): Promise<CutAndCheckResult> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }

  const inputPath = await resolveRegularInputFile(options.inputPath, 'input_path')
  const cutEndSec = validateCutEndSec(options.cutEndSec)
  const overwrite = options.overwrite === true
  const runAsr = options.runAsr !== false
  const expectedLines = validateExpectedLines(options.expectedLines)

  const srcProbe = await probeMedia(inputPath)
  const srcRawDur = srcProbe.videoDuration > 0 ? srcProbe.videoDuration : srcProbe.duration
  if (srcProbe.width <= 0 || srcProbe.height <= 0) {
    throw new Error(`找不到有效視訊軌道：${inputPath}`)
  }
  if (!Number.isFinite(srcRawDur) || srcRawDur <= 0) {
    throw new Error(`無法讀取源影片有效長度：${inputPath}`)
  }

  const outputDir = await ensureOutputDir(options.outputDir, 'muse-cut-check-')
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const outputPath =
    options.outputPath !== undefined && options.outputPath.trim()
      ? path.resolve(options.outputPath.trim())
      : path.join(outputDir, `tool-${sanitizeStem(path.parse(inputPath).name)}.mp4`)

  await assertSafeOutputPath(inputPath, outputPath, overwrite)

  const framesDir = path.join(outputDir, 'frames')
  const contactSheetPath = path.join(outputDir, CONTACT_SHEET_FILENAME)
  const reportPath = path.join(outputDir, REPORT_FILENAME)
  await fsPromises.mkdir(path.dirname(outputPath), { recursive: true })
  await fsPromises.mkdir(framesDir, { recursive: true })

  // Hard cut: preserve resolution & fps, keep original audio, ZERO fade / scale / bgm filters.
  const cutArgs: string[] = [
    '-loglevel', 'error',
    overwrite ? '-y' : '-n',
    '-protocol_whitelist', 'file',
    '-i', inputPath,
    '-map', '0:v:0',
  ]
  if (srcProbe.hasAudio) {
    cutArgs.push('-map', '0:a:0')
  }
  cutArgs.push(
    '-t', cutEndSec.toFixed(6),
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '18',
  )
  if (!srcProbe.pixFmt || srcProbe.pixFmt === 'yuv420p' || srcProbe.pixFmt === 'yuvj420p') {
    cutArgs.push('-pix_fmt', 'yuv420p')
  }
  if (srcProbe.hasAudio) {
    cutArgs.push('-c:a', 'aac', '-b:a', '192k')
  } else {
    cutArgs.push('-an')
  }
  cutArgs.push('-movflags', '+faststart', outputPath)

  const cutRes = await runFfmpegSpawn(cutArgs, FFMPEG_CUT_TIMEOUT_MS)
  if (cutRes.timedOut) {
    throw new Error('ffmpeg 硬切逾時。')
  }
  if (cutRes.code !== 0) {
    throw new Error(`ffmpeg 硬切失敗：${cutRes.stderr.trim().slice(0, 300)}`)
  }

  const outProbe = await probeMedia(outputPath)
  const outRawDur = outProbe.videoDuration > 0 ? outProbe.videoDuration : outProbe.duration
  const frameCount =
    outProbe.videoFrames > 0 ? outProbe.videoFrames : await countVideoFramesFallback(outputPath)
  const videoDurationSec = roundTo(outRawDur, 3)
  const audioDurationSec = outProbe.hasAudio ? roundTo(outProbe.audioDuration, 3) : null

  const outFps = parseRationalFps(outProbe.avgFrameRate) || parseRationalFps(outProbe.rFrameRate) || 24
  const frameDur = 1 / outFps

  // Build review frame plan.
  const plan: FramePlanItem[] = []
  for (const t of BASE_CHECKPOINTS_SEC) {
    if (t === 0 || t < outRawDur - 0.01) {
      plan.push({
        timestampSec: roundTo(t, 3),
        seekSec: t,
        source: 'output',
        tag: 'checkpoint',
        filePath: path.join(framesDir, formatFrameFilename(t, 'checkpoint')),
        inputPath: outputPath,
        isPreCut: false,
      })
    }
  }

  const preCutTs =
    frameCount > 1
      ? roundTo((frameCount - 1) / outFps, 3)
      : roundTo(Math.max(0, outRawDur - frameDur), 3)
  const preCutSeekSec = Math.max(0, outRawDur - frameDur * 0.6)
  const preCutPath = path.join(framesDir, formatFrameFilename(preCutTs, 'pre_cut'))
  plan.push({
    timestampSec: preCutTs,
    seekSec: preCutSeekSec,
    source: 'output',
    tag: 'pre_cut',
    filePath: preCutPath,
    inputPath: outputPath,
    isPreCut: true,
  })

  let postCutEntry: FramePlanItem | null = null
  if (srcRawDur > outRawDur + 0.02) {
    const anchor = Math.max(cutEndSec, outRawDur)
    const postCutTs =
      anchor + 0.04 < srcRawDur - 0.01
        ? roundTo(anchor + 0.04, 3)
        : roundTo(Math.max(outRawDur + 0.01, srcRawDur - Math.min(0.02, frameDur * 0.5)), 3)
    const postCutSeekSec = Math.min(postCutTs, Math.max(0, srcRawDur - frameDur * 0.5))
    postCutEntry = {
      timestampSec: postCutTs,
      seekSec: postCutSeekSec,
      source: 'source_post_cut',
      tag: 'post_cut_source',
      filePath: path.join(framesDir, formatFrameFilename(postCutTs, 'post_cut_source')),
      inputPath,
      isPreCut: false,
    }
    plan.push(postCutEntry)
  }

  plan.sort((a, b) => {
    if (a.timestampSec !== b.timestampSec) return a.timestampSec - b.timestampSec
    const order = { checkpoint: 0, pre_cut: 1, post_cut_source: 2 }
    return order[a.tag] - order[b.tag]
  })

  const extractedFlags = await runWithConcurrency(plan.length, FRAME_EXTRACT_CONCURRENCY, async (idx) => {
    const item = plan[idx]!
    return await extractSingleJpeg(item.inputPath, item.filePath, item.seekSec, item.isPreCut)
  })

  const validPlan: FramePlanItem[] = []
  const frames: CutAndCheckFrame[] = []
  for (let i = 0; i < plan.length; i += 1) {
    if (!extractedFlags[i]) continue
    const item = plan[i]!
    validPlan.push(item)
    frames.push({
      timestamp_sec: item.timestampSec,
      source: item.source,
      tag: item.tag,
      path: item.filePath,
    })
  }

  await renderCutCheckContactSheet(
    validPlan,
    outProbe.width,
    outProbe.height,
    cutEndSec,
    videoDurationSec,
    contactSheetPath,
  )

  // Quantitative check (c): cut timing + tail video fade-out + audio waveform/RMS truncation check.
  const expectedCutDur = Math.min(cutEndSec, srcRawDur)
  const durationDiffSec = roundTo(outRawDur - expectedCutDur, 4)
  const durationToleranceSec = roundTo(Math.max(1.5 / outFps, 0.08), 4)
  const cutTimingOk = Math.abs(durationDiffSec) <= durationToleranceSec

  const [videoFade, audioMatch, asr] = await Promise.all([
    assessVideoTailFade(inputPath, outputPath, outRawDur),
    assessAudioHardCut(inputPath, outputPath, srcProbe, outProbe, outRawDur),
    runJapaneseAsr(outputPath, outProbe.hasAudio, runAsr, expectedLines),
  ])

  let hardCutStatus: CheckStatus
  if (!cutTimingOk || videoFade.status === 'fail' || audioMatch.status === 'fail') {
    hardCutStatus = 'fail'
  } else if (cutTimingOk && videoFade.status === 'pass' && audioMatch.status === 'pass') {
    hardCutStatus = 'pass'
  } else {
    hardCutStatus = 'unverified'
  }

  const preCutFrame = frames.find(f => f.tag === 'pre_cut')
  const postCutFrame = frames.find(f => f.tag === 'post_cut_source')
  const hardCutTimestamps = [
    ...(preCutFrame ? [preCutFrame.timestamp_sec] : [preCutTs]),
    ...(postCutFrame ? [postCutFrame.timestamp_sec] : []),
  ]
  const hardCutEvidence = [
    ...(preCutFrame ? [preCutFrame.path] : []),
    ...(postCutFrame ? [postCutFrame.path] : []),
    contactSheetPath,
  ]

  const laceRange = selectFramesInRange(frames, 0.0, 1.5)
  const butterflyRange = selectFramesInRange(frames, 5.0, 8.2)
  const continuityRange = selectFramesInRange(frames, 2.4, 6.5)

  const checks: CutCheckItem[] = [
    {
      id: 'lace_peel_translucent',
      label: '0.0–1.5s 蕾絲由玻璃橫向剝離並變成半透明輕紗',
      category: 'sky_check',
      status: 'unverified',
      automated: false,
      timestamps: laceRange.timestamps,
      evidence_paths: [...laceRange.evidencePaths, contactSheetPath],
      method: 'manual_or_vlm_visual_review',
      reason: '純 ffmpeg 訊號無法可靠判斷「蕾絲橫向剝離」與「半透明輕紗質感」，必須由人工或視覺模型檢視 0.0–1.5s 證據幀覆核。',
    },
    {
      id: 'butterfly_eye_mouth_occlusion',
      label: '約 5–8s 前景蝴蝶不遮住眼睛或嘴',
      category: 'sky_check',
      status: 'unverified',
      automated: false,
      timestamps: butterflyRange.timestamps,
      evidence_paths: [...butterflyRange.evidencePaths, contactSheetPath],
      method: 'manual_or_vlm_visual_review',
      reason: '純 ffmpeg 訊號無法可靠判斷蝴蝶與眼嘴之遮擋關係，必須由人工或視覺模型檢視 5.0–8.2s 證據幀覆核。',
    },
    {
      id: 'hard_cut_no_fade_no_bgm',
      label: `約 ${formatTimestampLabel(cutEndSec)} 硬切、沒有淡出、沒有加背景音樂`,
      category: 'sky_check',
      status: hardCutStatus,
      automated: true,
      timestamps: hardCutTimestamps,
      evidence_paths: hardCutEvidence,
      method: 'ffmpeg_signal_check (duration_diff + tail_rgb24_luma + pcm16k_xcorr_rms)',
      reason: [
        `時長：out=${videoDurationSec}s vs target=${roundTo(expectedCutDur, 3)}s（diff=${durationDiffSec}s, tol=±${durationToleranceSec}s, ${cutTimingOk ? 'ok' : 'fail'}）`,
        `畫面尾段：${videoFade.status} — ${videoFade.reason}`,
        `音軌比對：${audioMatch.status} — ${audioMatch.reason}`,
      ].join(' | '),
      metrics: {
        cut_timing_ok: cutTimingOk,
        expected_cut_duration_sec: roundTo(expectedCutDur, 4),
        output_video_duration_sec: roundTo(outRawDur, 4),
        duration_diff_sec: durationDiffSec,
        duration_tolerance_sec: durationToleranceSec,
        fps: outFps,
        fade_applied: false,
        video_tail_status: videoFade.status,
        video_tail: videoFade.metrics,
        audio_match_status: audioMatch.status,
        audio_match: audioMatch.metrics,
      },
    },
    {
      id: 'costume_continuity',
      label: '服裝連續性（例：白色蕾絲披肩約 2.8–5.6s 消失、6.5s 左右返嚟）',
      category: 'continuity_check',
      status: 'unverified',
      automated: false,
      timestamps: continuityRange.timestamps,
      evidence_paths: [...continuityRange.evidencePaths, contactSheetPath],
      method: 'manual_or_vlm_visual_review',
      reason: '純 ffmpeg 訊號無法可靠判斷服裝配件（例如白色蕾絲披肩）是否消失或回復，必須由人工或視覺模型檢視 2.4–6.5s 證據幀覆核。',
    },
  ]

  const checkSummary = { pass: 0, fail: 0, unverified: 0 }
  for (const item of checks) {
    checkSummary[item.status] += 1
  }

  const result: CutAndCheckResult = {
    tool: 'muse_cut_and_check',
    input_path: inputPath,
    output_path: outputPath,
    output_dir: outputDir,
    report_path: reportPath,
    contact_sheet_path: contactSheetPath,
    frames_dir: framesDir,
    requested_cut_end_sec: cutEndSec,
    video_duration_sec: videoDurationSec,
    audio_duration_sec: audioDurationSec,
    frame_count: frameCount,
    fade_applied: false,
    fade_note: FADE_NOTE,
    source_probe: srcProbe,
    output_probe: outProbe,
    checks,
    check_summary: checkSummary,
    frames,
    asr,
  }

  await fsPromises.writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  return result
}
