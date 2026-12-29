/**
 * Read-only local reference-vs-generated clip comparator (`muse_compare_clips`).
 * Strictly Node-runtime only (lazy dynamic imports via `./runtime`); zero top-level `node:*` imports.
 * Never uses `shell: true` or ffmpeg `drawtext` (renders labels in pure TypeScript onto RGB24 buffers).
 */

import { findFfmpegOk, probeMedia, type ProbeMediaResult } from './native-media'
import {
  loadNodeChildProcess,
  loadNodeFsPromises,
  loadNodeOs,
  loadNodePath,
} from './runtime'

export interface CompareClipsOptions {
  referencePath: string
  generatedPath: string
  generatedBPath?: string
  intervalSec?: number
  outputDir?: string
}

export interface ClipAudioMetrics {
  mean_volume_db: number | null
  peak_volume_db: number | null
  clipping_samples: number
}

export interface ClipSummary {
  role: 'reference' | 'generated' | 'generated_b'
  path: string
  duration_sec: number
  fps: number
  resolution: string
  width: number
  height: number
  has_audio: boolean
  audio: ClipAudioMetrics | null
}

export interface PersonCountSummary {
  automated: boolean
  method: string | null
  note: string
  per_clip?: Record<string, Array<{ t_sec: number; count: number }>>
}

export interface CompareClipsResult {
  tool: 'muse_compare_clips'
  interval_sec: number
  timestamps_sec: number[]
  contact_sheet_path: string
  report_path: string
  clips: ClipSummary[]
  person_count: PersonCountSummary
}

interface InternalClipInfo {
  role: ClipSummary['role']
  rowLabel: string
  accentRgb: RgbColor
  path: string
  probe: ProbeMediaResult
  rawDuration: number
  fps: number
}

export type RgbColor = readonly [number, number, number]

const DEFAULT_INTERVAL_SEC = 1
const MIN_INTERVAL_SEC = 0.2
const MAX_INTERVAL_SEC = 60
const MAX_TIMESTAMPS = 120
const MAX_COLS_PER_BAND = 10
const FRAME_EXTRACT_CONCURRENCY = 4
const FFMPEG_FRAME_TIMEOUT_MS = 20_000
const FFMPEG_AUDIO_TIMEOUT_MS = 60_000
const FFMPEG_ENCODE_TIMEOUT_MS = 60_000
const MAX_CANVAS_BYTES = 96 * 1024 * 1024
const END_EPSILON_SEC = 0.001
const AUDIO_CLIP_THRESHOLD = 32767 / 32768

const CONTACT_SHEET_FILENAME = 'compare-sheet.jpg'
const REPORT_FILENAME = 'compare-report.json'

const COLOR_BG: RgbColor = [15, 17, 21]
const COLOR_BAND_HEADER_BG: RgbColor = [26, 30, 38]
const COLOR_BAND_DIVIDER: RgbColor = [58, 66, 80]
const COLOR_GUTTER_BG: RgbColor = [22, 25, 32]
const COLOR_LABEL_STRIP_BG: RgbColor = [34, 38, 46]
const COLOR_FRAME_PAD: RgbColor = [20, 20, 20]
const COLOR_END_BG: RgbColor = [16, 18, 22]
const COLOR_END_BORDER: RgbColor = [56, 63, 76]
const COLOR_TEXT_PRIMARY: RgbColor = [241, 245, 249]
const COLOR_TEXT_MUTED: RgbColor = [148, 163, 184]
const COLOR_TEXT_DIM: RgbColor = [100, 116, 139]
const COLOR_ACCENT_REF: RgbColor = [59, 130, 246]
const COLOR_ACCENT_GEN_A: RgbColor = [16, 185, 129]
const COLOR_ACCENT_GEN_B: RgbColor = [245, 158, 11]

// Pure TypeScript 5x7 bitmap font (5-bit rows, MSB = leftmost pixel).
const FONT_5X7: Readonly<Record<string, readonly number[]>> = {
  '0': [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  '3': [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
  A: [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  B: [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
  C: [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  D: [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
  E: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  F: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
  G: [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
  H: [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  I: [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  J: [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
  K: [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  L: [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
  M: [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  N: [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
  O: [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  P: [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
  Q: [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
  R: [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
  S: [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
  T: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
  U: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  V: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  W: [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
  X: [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
  Y: [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
  Z: [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
  s: [0b00000, 0b00000, 0b01111, 0b10000, 0b01110, 0b00001, 0b11110],
  '.': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
  ':': [0b00000, 0b01100, 0b01100, 0b00000, 0b01100, 0b01100, 0b00000],
  '-': [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
  '=': [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000],
  '/': [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
  '(': [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
  ')': [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
  '_': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
  '+': [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
  ' ': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
}

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

export function parseRationalFps(raw: string): number {
  const parts = raw.split('/')
  if (parts.length === 2) {
    const num = Number(parts[0])
    const den = Number(parts[1])
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return roundTo(num / den, 3)
    }
  }
  const single = Number(raw)
  return Number.isFinite(single) && single > 0 ? roundTo(single, 3) : 0
}

export function formatTimestampLabel(tSec: number): string {
  const rounded = roundTo(tSec, 2)
  if (Math.abs(rounded - Math.round(rounded)) < 1e-6) {
    return `${Math.round(rounded)}s`
  }
  const text = rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
  return `${text}s`
}

export function toEvenInt(value: number, minVal: number, maxVal: number): number {
  const clamped = Math.max(minVal, Math.min(maxVal, Math.round(value)))
  return clamped % 2 === 0 ? clamped : clamped + 1 <= maxVal ? clamped + 1 : clamped - 1
}

function chooseCellDimensions(
  refWidth: number,
  refHeight: number,
  rowCount: number,
  bandCount: number,
  colsPerBand: number,
): { cellW: number; cellH: number } {
  const aspect = refWidth > 0 && refHeight > 0 ? refWidth / refHeight : 9 / 16
  let cellW = aspect <= 1 ? 180 : 240
  let cellH = aspect <= 1
    ? toEvenInt(cellW / aspect, 120, 360)
    : toEvenInt(cellW / aspect, 100, 240)

  // Guard against excessive canvas allocations on very long multi-band comparisons.
  const estOverhead = 96 * bandCount * rowCount * colsPerBand
  const estPixels = bandCount * rowCount * colsPerBand * cellW * cellH + estOverhead
  const maxPixels = Math.floor(MAX_CANVAS_BYTES / 3)
  if (estPixels > maxPixels && estPixels > 0) {
    const scale = Math.sqrt(maxPixels / estPixels) * 0.92
    cellW = toEvenInt(cellW * scale, 64, cellW)
    cellH = toEvenInt(cellH * scale, 64, cellH)
  }

  return { cellW, cellH }
}

function computeTimestamps(
  maxDuration: number,
  requestedInterval: number,
): { intervalSec: number; timestamps: number[] } {
  let effectiveInterval = requestedInterval
  const rawCount = Math.max(1, Math.ceil((maxDuration - END_EPSILON_SEC) / effectiveInterval))
  if (rawCount > MAX_TIMESTAMPS) {
    effectiveInterval = roundTo(Math.ceil((maxDuration / MAX_TIMESTAMPS) * 10) / 10, 2)
    if (effectiveInterval < requestedInterval) {
      effectiveInterval = requestedInterval
    }
  }

  const timestamps: number[] = []
  for (let i = 0; i < MAX_TIMESTAMPS; i += 1) {
    const t = roundTo(i * effectiveInterval, 3)
    if (i > 0 && t >= maxDuration - END_EPSILON_SEC) {
      break
    }
    timestamps.push(t)
  }
  if (timestamps.length === 0) {
    timestamps.push(0)
  }

  return { intervalSec: effectiveInterval, timestamps }
}

function validateIntervalSec(raw: number | undefined): number {
  const interval = raw === undefined ? DEFAULT_INTERVAL_SEC : raw
  if (
    typeof interval !== 'number'
    || !Number.isFinite(interval)
    || interval < MIN_INTERVAL_SEC
    || interval > MAX_INTERVAL_SEC
  ) {
    throw new Error(
      `interval_sec 必須係 ${MIN_INTERVAL_SEC} 至 ${MAX_INTERVAL_SEC} 秒之間嘅有效數字。`,
    )
  }
  return interval
}

export async function resolveRegularInputFile(rawPath: string, label: string): Promise<string> {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`${label} 不能為空。`)
  }
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const resolved = path.resolve(rawPath.trim())
  let st: Awaited<ReturnType<typeof fsPromises.stat>>
  try {
    st = await fsPromises.stat(resolved)
  } catch {
    throw new Error(`找不到 ${label}：${resolved}`)
  }
  if (!st.isFile()) {
    throw new Error(`${label} 必須係一般檔案：${resolved}`)
  }
  return resolved
}

export async function ensureOutputDir(
  rawOutputDir: string | undefined,
  tmpPrefix = 'muse-compare-',
): Promise<string> {
  const [fsPromises, os, path] = await Promise.all([
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])
  if (rawOutputDir !== undefined) {
    if (typeof rawOutputDir !== 'string' || !rawOutputDir.trim()) {
      throw new Error('output_dir 若有提供，不能為空字串。')
    }
    const resolved = path.resolve(rawOutputDir.trim())
    await fsPromises.mkdir(resolved, { recursive: true })
    return resolved
  }
  return await fsPromises.mkdtemp(path.join(os.tmpdir(), tmpPrefix))
}

export async function runFfmpegSpawn(
  args: string[],
  timeoutMs: number,
  stdinBuffer?: Buffer,
): Promise<{ code: number; timedOut: boolean; stdout: Buffer; stderr: string }> {
  const { spawn } = await loadNodeChildProcess()
  return await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      shell: false,
      stdio: [stdinBuffer ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    const finish = (err: Error | null, code?: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        reject(err)
        return
      }
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        timedOut,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })
    child.on('error', (err: Error) => {
      finish(new Error(`無法執行 ffmpeg：${err.message}`))
    })
    child.on('close', (code: number | null) => {
      finish(null, code ?? 1)
    })

    if (stdinBuffer && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when ffmpeg exits early; close handler reports exit code & stderr.
      })
      child.stdin.end(stdinBuffer)
    }
  })
}

export async function extractFrameRgb24(
  filePath: string,
  tSec: number,
  cellW: number,
  cellH: number,
): Promise<Buffer | null> {
  const expectedBytes = cellW * cellH * 3
  const vf = [
    `scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease`,
    `pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:color=0x141414`,
  ].join(',')

  const args = [
    '-loglevel', 'error',
    '-nostats',
    '-protocol_whitelist', 'file',
    '-ss', String(tSec),
    '-i', filePath,
    '-frames:v', '1',
    '-an',
    '-sn',
    '-dn',
    '-vf', vf,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    'pipe:1',
  ]

  const res = await runFfmpegSpawn(args, FFMPEG_FRAME_TIMEOUT_MS)
  if (res.timedOut) {
    throw new Error(`ffmpeg 抽幀逾時（t=${tSec}s）。`)
  }
  if (res.code !== 0) {
    // Allow graceful END fallback only if ffmpeg simply decoded past EOF with empty stdout.
    if (res.stdout.length === 0 && !res.stderr.trim()) {
      return null
    }
    throw new Error(`ffmpeg 抽幀失敗（t=${tSec}s）：${res.stderr.trim().slice(0, 200)}`)
  }
  if (res.stdout.length < expectedBytes) {
    return null
  }
  return res.stdout.subarray(0, expectedBytes)
}

async function analyzeClipAudio(
  filePath: string,
  hasAudio: boolean,
): Promise<ClipAudioMetrics | null> {
  if (!hasAudio) return null
  const { spawn } = await loadNodeChildProcess()
  const args = [
    '-hide_banner',
    '-nostats',
    '-loglevel', 'error',
    '-protocol_whitelist', 'file',
    '-i', filePath,
    '-vn',
    '-sn',
    '-dn',
    '-f', 'f32le',
    'pipe:1',
  ]

  return await new Promise<ClipAudioMetrics>((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let remainder = Buffer.alloc(0)
    let sampleCount = 0
    let sumSq = 0
    let peak = 0
    let clippingSamples = 0
    const stderrChunks: Buffer[] = []
    let settled = false
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, FFMPEG_AUDIO_TIMEOUT_MS)

    const finish = (err: Error | null, code?: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        reject(err)
        return
      }
      if (timedOut) {
        reject(new Error('ffmpeg 音訊分析逾時。'))
        return
      }
      if ((code ?? 1) !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 200)
        reject(new Error(`ffmpeg 音訊分析失敗：${stderrText}`))
        return
      }
      const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0
      resolve({
        mean_volume_db: rms > 0 ? roundTo(20 * Math.log10(rms), 2) : null,
        peak_volume_db: peak > 0 ? roundTo(20 * Math.log10(peak), 2) : null,
        clipping_samples: clippingSamples,
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const data = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk
      const usableBytes = data.length - (data.length % 4)
      for (let offset = 0; offset < usableBytes; offset += 4) {
        const sample = data.readFloatLE(offset)
        if (!Number.isFinite(sample)) continue
        const abs = sample < 0 ? -sample : sample
        sumSq += sample * sample
        if (abs > peak) peak = abs
        if (abs >= AUDIO_CLIP_THRESHOLD) clippingSamples += 1
        sampleCount += 1
      }
      remainder = usableBytes < data.length ? Buffer.from(data.subarray(usableBytes)) : Buffer.alloc(0)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })
    child.on('error', (err: Error) => {
      finish(new Error(`無法執行 ffmpeg：${err.message}`))
    })
    child.on('close', (code: number | null) => {
      finish(null, code ?? 1)
    })
  })
}

function buildUnautomatedPersonCount(): PersonCountSummary {
  return {
    automated: false,
    method: null,
    note: '人數未自動偵測（本機無已安裝之跨平台 Python/CV 偵測庫；macOS Apple Vision 單一偵測器對背向動態模糊及風格化角色仍出現漏檢／誤檢（53/54、48/54、51/54），且需額外編譯／封裝 Swift 執行檔），請直接檢視並排抽幀圖逐格確認人數。',
  }
}

function getGlyphRows(ch: string): readonly number[] {
  if (Object.prototype.hasOwnProperty.call(FONT_5X7, ch)) {
    return FONT_5X7[ch]!
  }
  const upper = ch.toUpperCase()
  if (Object.prototype.hasOwnProperty.call(FONT_5X7, upper)) {
    return FONT_5X7[upper]!
  }
  return FONT_5X7[' ']!
}

export function measureBitmapTextWidth(text: string, scale: number): number {
  if (!text) return 0
  return text.length * 6 * scale - scale
}

export function fillRect(
  buf: Buffer,
  canvasW: number,
  canvasH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: RgbColor,
): void {
  const x0 = Math.max(0, Math.floor(x))
  const y0 = Math.max(0, Math.floor(y))
  const x1 = Math.min(canvasW, Math.floor(x + w))
  const y1 = Math.min(canvasH, Math.floor(y + h))
  const [r, g, b] = color
  for (let py = y0; py < y1; py += 1) {
    let idx = (py * canvasW + x0) * 3
    for (let px = x0; px < x1; px += 1) {
      buf[idx] = r
      buf[idx + 1] = g
      buf[idx + 2] = b
      idx += 3
    }
  }
}

export function strokeRectBorder(
  buf: Buffer,
  canvasW: number,
  canvasH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  color: RgbColor,
): void {
  fillRect(buf, canvasW, canvasH, x, y, w, thickness, color)
  fillRect(buf, canvasW, canvasH, x, y + h - thickness, w, thickness, color)
  fillRect(buf, canvasW, canvasH, x, y, thickness, h, color)
  fillRect(buf, canvasW, canvasH, x + w - thickness, y, thickness, h, color)
}

export function drawBitmapText(
  buf: Buffer,
  canvasW: number,
  canvasH: number,
  text: string,
  x: number,
  y: number,
  scale: number,
  color: RgbColor,
): void {
  let cursorX = Math.floor(x)
  const startY = Math.floor(y)
  const [r, g, b] = color

  for (let i = 0; i < text.length; i += 1) {
    const rows = getGlyphRows(text[i]!)
    for (let gy = 0; gy < 7; gy += 1) {
      const rowBits = rows[gy]!
      for (let gx = 0; gx < 5; gx += 1) {
        if ((rowBits & (1 << (4 - gx))) === 0) continue
        const px0 = cursorX + gx * scale
        const py0 = startY + gy * scale
        for (let sy = 0; sy < scale; sy += 1) {
          const py = py0 + sy
          if (py < 0 || py >= canvasH) continue
          for (let sx = 0; sx < scale; sx += 1) {
            const px = px0 + sx
            if (px < 0 || px >= canvasW) continue
            const idx = (py * canvasW + px) * 3
            buf[idx] = r
            buf[idx + 1] = g
            buf[idx + 2] = b
          }
        }
      }
    }
    cursorX += 6 * scale
  }
}

export function blitRgb24(
  dst: Buffer,
  dstW: number,
  dstH: number,
  src: Buffer,
  srcW: number,
  srcH: number,
  dstX: number,
  dstY: number,
): void {
  const rowBytes = srcW * 3
  for (let y = 0; y < srcH; y += 1) {
    const outY = dstY + y
    if (outY < 0 || outY >= dstH) continue
    const srcOffset = y * rowBytes
    const dstOffset = (outY * dstW + dstX) * 3
    src.copy(dst, dstOffset, srcOffset, srcOffset + rowBytes)
  }
}

function drawEndTile(
  buf: Buffer,
  canvasW: number,
  canvasH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  tsLabel: string,
): void {
  fillRect(buf, canvasW, canvasH, x, y, w, h, COLOR_END_BG)
  strokeRectBorder(buf, canvasW, canvasH, x, y, w, h, 2, COLOR_END_BORDER)
  const endScale = w >= 120 ? 3 : 2
  const endText = 'END'
  const endW = measureBitmapTextWidth(endText, endScale)
  const endY = y + Math.floor(h / 2) - Math.floor((7 * endScale) / 2) - 10
  drawBitmapText(
    buf,
    canvasW,
    canvasH,
    endText,
    x + Math.floor((w - endW) / 2),
    endY,
    endScale,
    COLOR_TEXT_MUTED,
  )

  const subScale = 1
  const subW = measureBitmapTextWidth(tsLabel, subScale)
  drawBitmapText(
    buf,
    canvasW,
    canvasH,
    tsLabel,
    x + Math.floor((w - subW) / 2),
    endY + 7 * endScale + 8,
    subScale,
    COLOR_TEXT_DIM,
  )
}

export async function runWithConcurrency<T>(
  count: number,
  limit: number,
  worker: (index: number) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(count)
  let nextIdx = 0
  const runners = Array.from({ length: Math.min(limit, count) }, async () => {
    while (true) {
      const idx = nextIdx
      nextIdx += 1
      if (idx >= count) return
      results[idx] = await worker(idx)
    }
  })
  await Promise.all(runners)
  return results
}

interface FrameTask {
  bandIdx: number
  colIdx: number
  rowIdx: number
  tSec: number
  clip: InternalClipInfo
}

export async function encodeCanvasToJpeg(
  canvas: Buffer,
  width: number,
  height: number,
  outPath: string,
): Promise<void> {
  const args = [
    '-loglevel', 'error',
    '-y',
    '-protocol_whitelist', 'pipe,file',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-s', `${width}x${height}`,
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-q:v', '3',
    outPath,
  ]
  const res = await runFfmpegSpawn(args, FFMPEG_ENCODE_TIMEOUT_MS, canvas)
  if (res.timedOut) {
    throw new Error('ffmpeg 輸出並排圖逾時。')
  }
  if (res.code !== 0) {
    throw new Error(`ffmpeg 輸出並排圖失敗：${res.stderr.trim().slice(0, 200)}`)
  }
}

async function renderContactSheet(
  clips: InternalClipInfo[],
  timestamps: number[],
  outPath: string,
): Promise<void> {
  const rowCount = clips.length
  const colsPerBand = Math.min(MAX_COLS_PER_BAND, timestamps.length)
  const bandCount = Math.ceil(timestamps.length / MAX_COLS_PER_BAND)
  const refClip = clips[0]!
  const { cellW, cellH } = chooseCellDimensions(
    refClip.probe.width,
    refClip.probe.height,
    rowCount,
    bandCount,
    colsPerBand,
  )

  const outerPad = 12
  const leftGutterW = 76
  const gutterGap = 6
  const cellGapX = 4
  const cellGapY = 4
  const labelStripH = 24
  const bandHeaderH = 26
  const bandGapY = 16
  const rowSlotH = labelStripH + cellH
  const bandH = bandHeaderH + rowCount * rowSlotH + (rowCount - 1) * cellGapY

  const canvasW = outerPad * 2 + leftGutterW + gutterGap + colsPerBand * cellW + (colsPerBand - 1) * cellGapX
  const canvasH = outerPad * 2 + bandCount * bandH + (bandCount - 1) * bandGapY

  const canvas = Buffer.alloc(canvasW * canvasH * 3)
  fillRect(canvas, canvasW, canvasH, 0, 0, canvasW, canvasH, COLOR_BG)

  const tasks: FrameTask[] = []

  for (let bandIdx = 0; bandIdx < bandCount; bandIdx += 1) {
    const bandStart = bandIdx * MAX_COLS_PER_BAND
    const bandEnd = Math.min(timestamps.length, bandStart + MAX_COLS_PER_BAND)
    const bandY = outerPad + bandIdx * (bandH + bandGapY)

    // Band header strip and divider.
    if (bandIdx > 0) {
      fillRect(
        canvas,
        canvasW,
        canvasH,
        outerPad,
        bandY - Math.floor(bandGapY / 2) - 1,
        canvasW - outerPad * 2,
        2,
        COLOR_BAND_DIVIDER,
      )
    }
    fillRect(canvas, canvasW, canvasH, outerPad, bandY, canvasW - outerPad * 2, bandHeaderH, COLOR_BAND_HEADER_BG)
    const rangeStartLabel = formatTimestampLabel(timestamps[bandStart]!)
    const rangeEndLabel = formatTimestampLabel(timestamps[bandEnd - 1]!)
    const bandTitle = bandCount > 1
      ? `BAND ${bandIdx + 1}/${bandCount}  ${rangeStartLabel} - ${rangeEndLabel}`
      : `COMPARE  ${rangeStartLabel} - ${rangeEndLabel}`
    const titleScale = measureBitmapTextWidth(bandTitle, 2) <= canvasW - outerPad * 2 - 20 ? 2 : 1
    const titleY = bandY + Math.floor((bandHeaderH - 7 * titleScale) / 2)
    drawBitmapText(canvas, canvasW, canvasH, bandTitle, outerPad + 10, titleY, titleScale, COLOR_TEXT_PRIMARY)

    const gridTopY = bandY + bandHeaderH + 2
    for (let rowIdx = 0; rowIdx < rowCount; rowIdx += 1) {
      const clip = clips[rowIdx]!
      const rowY = gridTopY + rowIdx * (rowSlotH + cellGapY)

      // Left row label gutter with color accent strip.
      fillRect(canvas, canvasW, canvasH, outerPad, rowY, leftGutterW, rowSlotH, COLOR_GUTTER_BG)
      fillRect(canvas, canvasW, canvasH, outerPad, rowY, 5, rowSlotH, clip.accentRgb)

      const labelScale = 2
      const labelW = measureBitmapTextWidth(clip.rowLabel, labelScale)
      const labelX = outerPad + 5 + Math.floor((leftGutterW - 5 - labelW) / 2)
      const labelY = rowY + Math.floor((rowSlotH - 7 * labelScale) / 2)
      drawBitmapText(canvas, canvasW, canvasH, clip.rowLabel, labelX, labelY, labelScale, COLOR_TEXT_PRIMARY)

      for (let colIdx = 0; colIdx < bandEnd - bandStart; colIdx += 1) {
        const tSec = timestamps[bandStart + colIdx]!
        const tsLabel = formatTimestampLabel(tSec)
        const cellX = outerPad + leftGutterW + gutterGap + colIdx * (cellW + cellGapX)

        // Dedicated top label strip ABOVE the frame (never covering dancers).
        fillRect(canvas, canvasW, canvasH, cellX, rowY, cellW, labelStripH, COLOR_LABEL_STRIP_BG)
        const tsScale = 2
        const tsW = measureBitmapTextWidth(tsLabel, tsScale)
        const tsX = cellX + Math.floor((cellW - tsW) / 2)
        const tsY = rowY + Math.floor((labelStripH - 7 * tsScale) / 2)
        drawBitmapText(canvas, canvasW, canvasH, tsLabel, tsX, tsY, tsScale, COLOR_TEXT_PRIMARY)

        const frameY = rowY + labelStripH
        if (tSec >= clip.rawDuration - END_EPSILON_SEC) {
          drawEndTile(canvas, canvasW, canvasH, cellX, frameY, cellW, cellH, tsLabel)
        } else {
          fillRect(canvas, canvasW, canvasH, cellX, frameY, cellW, cellH, COLOR_FRAME_PAD)
          tasks.push({ bandIdx, colIdx, rowIdx, tSec, clip })
        }
      }
    }
  }

  // Extract frames with bounded concurrency and blit straight onto the composite canvas.
  await runWithConcurrency(tasks.length, FRAME_EXTRACT_CONCURRENCY, async (idx) => {
    const task = tasks[idx]!
    const bandY = outerPad + task.bandIdx * (bandH + bandGapY)
    const gridTopY = bandY + bandHeaderH + 2
    const rowY = gridTopY + task.rowIdx * (rowSlotH + cellGapY)
    const cellX = outerPad + leftGutterW + gutterGap + task.colIdx * (cellW + cellGapX)
    const frameY = rowY + labelStripH

    const rgb = await extractFrameRgb24(task.clip.path, task.tSec, cellW, cellH)
    if (!rgb) {
      drawEndTile(
        canvas,
        canvasW,
        canvasH,
        cellX,
        frameY,
        cellW,
        cellH,
        formatTimestampLabel(task.tSec),
      )
      return
    }
    blitRgb24(canvas, canvasW, canvasH, rgb, cellW, cellH, cellX, frameY)
  })

  await encodeCanvasToJpeg(canvas, canvasW, canvasH, outPath)
}

export async function compareClips(options: CompareClipsOptions): Promise<CompareClipsResult> {
  if (!(await findFfmpegOk())) {
    throw new Error('找不到 ffmpeg / ffprobe。')
  }

  const requestedInterval = validateIntervalSec(options.intervalSec)
  const refPath = await resolveRegularInputFile(options.referencePath, 'reference_path')
  const genPath = await resolveRegularInputFile(options.generatedPath, 'generated_path')
  const genBPath = options.generatedBPath !== undefined
    ? await resolveRegularInputFile(options.generatedBPath, 'generated_b_path')
    : undefined

  const outputDir = await ensureOutputDir(options.outputDir)
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const contactSheetPath = path.join(outputDir, CONTACT_SHEET_FILENAME)
  const reportPath = path.join(outputDir, REPORT_FILENAME)

  const clipInputs: Array<{
    role: ClipSummary['role']
    rowLabel: string
    accentRgb: RgbColor
    path: string
  }> = [
    { role: 'reference', rowLabel: 'REF', accentRgb: COLOR_ACCENT_REF, path: refPath },
    {
      role: 'generated',
      rowLabel: genBPath ? 'GEN A' : 'GEN',
      accentRgb: COLOR_ACCENT_GEN_A,
      path: genPath,
    },
  ]
  if (genBPath) {
    clipInputs.push({
      role: 'generated_b',
      rowLabel: 'GEN B',
      accentRgb: COLOR_ACCENT_GEN_B,
      path: genBPath,
    })
  }

  const clips: InternalClipInfo[] = []
  for (const item of clipInputs) {
    const probe = await probeMedia(item.path)
    if (probe.width <= 0 || probe.height <= 0) {
      throw new Error(`找不到有效視訊軌道：${item.path}`)
    }
    const rawDuration = probe.videoDuration > 0 ? probe.videoDuration : probe.duration
    if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
      throw new Error(`無法讀取影片有效長度：${item.path}`)
    }
    const fps = parseRationalFps(probe.avgFrameRate) || parseRationalFps(probe.rFrameRate)
    clips.push({
      role: item.role,
      rowLabel: item.rowLabel,
      accentRgb: item.accentRgb,
      path: item.path,
      probe,
      rawDuration,
      fps,
    })
  }

  const maxDuration = Math.max(...clips.map(c => c.rawDuration))
  const { intervalSec, timestamps } = computeTimestamps(maxDuration, requestedInterval)

  const [audioResults] = await Promise.all([
    Promise.all(clips.map(c => analyzeClipAudio(c.path, c.probe.hasAudio))),
    renderContactSheet(clips, timestamps, contactSheetPath),
  ])

  const clipSummaries: ClipSummary[] = clips.map((clip, i) => ({
    role: clip.role,
    path: clip.path,
    duration_sec: roundTo(clip.rawDuration, 3),
    fps: clip.fps,
    resolution: `${clip.probe.width}x${clip.probe.height}`,
    width: clip.probe.width,
    height: clip.probe.height,
    has_audio: clip.probe.hasAudio,
    audio: audioResults[i] ?? null,
  }))

  const result: CompareClipsResult = {
    tool: 'muse_compare_clips',
    interval_sec: intervalSec,
    timestamps_sec: timestamps,
    contact_sheet_path: contactSheetPath,
    report_path: reportPath,
    clips: clipSummaries,
    person_count: buildUnautomatedPersonCount(),
  }

  await fsPromises.writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  return result
}
