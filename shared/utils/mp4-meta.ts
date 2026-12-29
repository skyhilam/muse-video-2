import type {
  BlobSliceable,
  MediaKind,
  MediaUrlInspection,
  MediaUrlValidation,
  Mp4Meta,
  RatioKey,
  RatioSpec,
  RemoteIdValidation,
  VideoSpecInput,
  VideoSpecIssues,
} from '../types/media'

export const AUDIO_SAMPLE_RATE = 48000
export const SAMPLES_PER_24FPS_FRAME = 2000

export const MIN_VID_SEC = 4
export const MAX_IN_VID_SEC = 30
export const VID_TOL_MIN = 3.9
export const VID_TOL_MAX = 30.5
export const MAX_MOOV_BYTES = 16 * 1024 * 1024
export const REMOTE_ID_RE = /^[A-Za-z0-9_-]{3,160}$/

export const RATIOS_720P: Readonly<Record<RatioKey, RatioSpec>> = {
  '16:9': { ratio: '16:9', w: 1280, h: 720, wireW: 28, wireH: 16 },
  '9:16': { ratio: '9:16', w: 720, h: 1280, wireW: 12, wireH: 21 },
  '21:9': { ratio: '21:9', w: 1680, h: 720, wireW: 34, wireH: 14 },
  '4:3': { ratio: '4:3', w: 960, h: 720, wireW: 22, wireH: 17 },
  '3:4': { ratio: '3:4', w: 720, h: 960, wireW: 16, wireH: 21 },
  '1:1': { ratio: '1:1', w: 720, h: 720, wireW: 18, wireH: 18 },
}

export const RATIOS_LIST: readonly RatioSpec[] = [
  RATIOS_720P['16:9'],
  RATIOS_720P['9:16'],
  RATIOS_720P['21:9'],
  RATIOS_720P['4:3'],
  RATIOS_720P['3:4'],
  RATIOS_720P['1:1'],
]

export const VALID_720P: ReadonlySet<string> = new Set([
  '1280x720',
  '720x1280',
  '1680x720',
  '960x720',
  '720x960',
  '720x720',
])

export function isRatioKey(v: string | undefined | null): v is RatioKey {
  return !!v && Object.prototype.hasOwnProperty.call(RATIOS_720P, v)
}

export function pick720pTarget(w: number, h: number, reqRatio?: string): RatioSpec {
  if (isRatioKey(reqRatio)) return RATIOS_720P[reqRatio]
  if (w > 0 && h > 0) {
    const ar = w / h
    let best = RATIOS_LIST[0]!
    let bestDiff = Math.abs(best.w / best.h - ar)
    for (let i = 1; i < RATIOS_LIST.length; i += 1) {
      const cand = RATIOS_LIST[i]!
      const diff = Math.abs(cand.w / cand.h - ar)
      if (diff < bestDiff) {
        best = cand
        bestDiff = diff
      }
    }
    return best
  }
  return RATIOS_720P['16:9']
}

export function shellQuote(s: string): string {
  return `'${String(s || '').replace(/'/g, "'\\''")}'`
}

export function isLoopbackHost(host: string): boolean {
  const h = String(host || '').toLowerCase()
  return h === 'localhost' || h === '127.0.0.1'
}

export function validateRemoteId(raw: string): RemoteIdValidation {
  const s = String(raw || '').trim()
  return REMOTE_ID_RE.test(s)
    ? { ok: true, id: s }
    : { ok: false, reason: 'ID 格式須為 3–160 個英數字、底線或連字號。' }
}

export function validateMediaUrl(raw: string): MediaUrlValidation {
  const s = String(raw || '').trim()
  if (!s) return { ok: false, reason: '請輸入公開 https:// 媒體網址。' }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { ok: false, reason: '媒體網址格式唔啱，請輸入完整 https:// 網址。' }
  }
  if (u.protocol !== 'https:') {
    return { ok: false, reason: '媒體網址必須使用 https://（拒絕 http:// 或其他協定）。' }
  }
  if (u.username || u.password) {
    return { ok: false, reason: '媒體網址唔准夾帶帳號或密碼。' }
  }
  const host = u.hostname.toLowerCase()
  if (isLoopbackHost(host) || host === '::1' || host === '[::1]') {
    return { ok: false, reason: 'Meta 伺服器無法存取本機網址（localhost / 127.0.0.1 / ::1）。' }
  }
  return { ok: true, url: u.href }
}

const PAGE_HOSTS: readonly string[] = [
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'instagram.com',
  'facebook.com',
  'fb.watch',
  'x.com',
  'twitter.com',
  'vimeo.com',
  'bilibili.com',
  'loom.com',
  'streamable.com',
  'icloud.com',
  'onedrive.live.com',
  '1drv.ms',
]

export function inspectMediaUrl(raw: string, kind: MediaKind = 'video'): MediaUrlInspection {
  const base = validateMediaUrl(raw)
  if (!base.ok) return base
  const u = new URL(base.url)
  const host = u.hostname.toLowerCase()
  const path = u.pathname.toLowerCase()
  const matchDomain = (d: string) => host === d || host.endsWith('.' + d)
  const isAud = kind === 'audio'
  const isTargetExt = isAud
    ? /\.(?:wav|mp3|ogg|flac|m4a)$/i.test(path)
    : /\.mp4$/i.test(path)
  const pageMsg = isAud
    ? '呢條係網頁／分享頁連結（會回傳 text/html），本機開發模式可自動抓取，或請先下載成音訊檔再撳「選本機音訊」。'
    : '呢條係網頁／分享頁連結（會回傳 text/html），正嘗試透過伺服器自動下載並轉成 MP4。'
  const asResolvable = (): MediaUrlInspection => ({
    ok: false,
    resolvable: true,
    url: base.url,
    reason: pageMsg,
  })
  if (/\.(?:html?|php|aspx?|jsp)$/i.test(path)) return asResolvable()
  if (PAGE_HOSTS.some(matchDomain)) return asResolvable()
  if (matchDomain('meta.ai') && !isTargetExt) return asResolvable()
  if (matchDomain('drive.google.com') && /^\/(?:file\/d\/|drive\/|open)/i.test(path)) {
    return asResolvable()
  }
  if (matchDomain('dropbox.com')) {
    const dl = u.searchParams.get('dl')
    const rw = u.searchParams.get('raw')
    if (dl !== '1' && rw !== '1') return asResolvable()
  }
  if (matchDomain('github.com') && path.includes('/blob/')) {
    return asResolvable()
  }
  return { ok: true, url: base.url, unverifiedUrl: !isTargetExt }
}

interface ElstEntry {
  segDur: number
  mediaTime: number
  rateOne: boolean
}

interface ParsedTrack {
  handler: string
  codec: string | null
  rotDeg: number
  hasTkhd: boolean
  tkhdDur: number
  timescale: number
  mdhdDur: number
  totalSamples: number
  totalDelta: number
  isVfr: boolean | null
  elst: ElstEntry[]
}

interface TrackSpan {
  startSec: number
  endSec: number
  midGap: boolean
}

interface BoxHeader {
  size: number
  hdr: number
  type: string
}

function emptyMp4Meta(): Mp4Meta {
  return {
    fps: null,
    isVfr: null,
    videoCodec: null,
    videoStartGap: null,
    videoFrames: null,
    videoDur: null,
    rotated: null,
    rotDeg: null,
    hasFtyp: false,
    majorBrand: '',
    isFragmented: false,
    detectedHtml: false,
    badContainer: false,
    hasVideo: null,
    hasAudio: null,
    audioIncomplete: null,
    audioDur: null,
    audioLeadGap: null,
    audioTailGap: null,
  }
}

function hasHtmlHeadPrefix(headBytes: Uint8Array): boolean {
  const len = Math.min(headBytes.byteLength, 64)
  if (len <= 0) return false
  let txt = ''
  for (let i = 0; i < len; i += 1) {
    txt += String.fromCharCode(headBytes[i]!)
  }
  return /^\s*(?:<!doctype\s+html|<html|<head|<body|<\?xml)/i.test(txt)
}

function readFourCC(dv: DataView, offset: number): string {
  return String.fromCharCode(
    dv.getUint8(offset),
    dv.getUint8(offset + 1),
    dv.getUint8(offset + 2),
    dv.getUint8(offset + 3),
  )
}

function readBoxHeaderFromView(dv: DataView, off: number, totalSize: number): BoxHeader | null {
  if (off + 8 > totalSize) return null
  let size = dv.getUint32(off, false)
  const type = readFourCC(dv, off + 4)
  let hdr = 8
  if (size === 1) {
    if (off + 16 > totalSize) return null
    size = Number(dv.getBigUint64(off + 8, false))
    hdr = 16
  } else if (size === 0) {
    size = totalSize - off
  }
  if (!Number.isFinite(size) || size < hdr) return null
  return { size, hdr, type }
}

async function readBoxHeaderFromBlob(file: BlobSliceable, off: number): Promise<BoxHeader | null> {
  if (off + 8 > file.size) return null
  const buf = await file.slice(off, Math.min(file.size, off + 16)).arrayBuffer()
  const dv = new DataView(buf)
  let size = dv.getUint32(0, false)
  const type = readFourCC(dv, 4)
  let hdr = 8
  if (size === 1) {
    if (buf.byteLength < 16) return null
    size = Number(dv.getBigUint64(8, false))
    hdr = 16
  } else if (size === 0) {
    size = file.size - off
  }
  if (!Number.isFinite(size) || size < hdr) return null
  return { size, hdr, type }
}

function walkIsoBoxes(
  dv: DataView,
  start: number,
  end: number,
  fn: (type: string, payloadStart: number, boxEnd: number) => void,
): void {
  let pos = start
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos, false)
    const type = readFourCC(dv, pos + 4)
    let hdr = 8
    if (size === 1) {
      if (pos + 16 > end) break
      size = Number(dv.getBigUint64(pos + 8, false))
      hdr = 16
    } else if (size === 0) {
      size = end - pos
    }
    if (!Number.isFinite(size) || size < hdr || pos + size > end) break
    fn(type, pos + hdr, pos + size)
    pos += size
  }
}

function calcTrackSpan(tr: ParsedTrack, mvhdTs: number): TrackSpan {
  const mediaSec = tr.timescale > 0
    ? (tr.mdhdDur > 0
        ? tr.mdhdDur / tr.timescale
        : (tr.totalDelta > 0 ? tr.totalDelta / tr.timescale : 0))
    : 0
  const tkhdSec = mvhdTs > 0 && tr.tkhdDur > 0 ? tr.tkhdDur / mvhdTs : 0
  if (tr.elst.length > 0 && mvhdTs > 0) {
    let cur = 0
    let seenMedia = false
    let leadEmpty = 0
    let lastMediaEnd = 0
    let midGap = false
    for (const en of tr.elst) {
      const dSec = en.segDur > 0 ? en.segDur / mvhdTs : mediaSec
      if (en.mediaTime === -1) {
        if (!seenMedia) leadEmpty += dSec
        else if (dSec > 0.03) midGap = true
      } else {
        seenMedia = true
        const effDur = en.rateOne && mediaSec > 0 && tr.timescale > 0
          ? Math.min(dSec, Math.max(0, mediaSec - Math.max(0, en.mediaTime) / tr.timescale) + 0.025)
          : dSec
        lastMediaEnd = cur + effDur
      }
      cur += dSec
    }
    return { startSec: leadEmpty, endSec: seenMedia ? lastMediaEnd : 0, midGap }
  }
  return {
    startSec: 0,
    endSec: tkhdSec > 0 && mediaSec > 0 ? Math.min(tkhdSec, mediaSec) : (tkhdSec || mediaSec),
    midGap: false,
  }
}

interface ParsedMoov {
  isFragmented: boolean
  mvhdTs: number
  videTrak: ParsedTrack | null
  sounTrak: ParsedTrack | null
}

function parseMoovPayload(dv: DataView, start: number, end: number): ParsedMoov {
  let isFragmented = false
  let mvhdTs = 0
  let videTrak: ParsedTrack | null = null
  let sounTrak: ParsedTrack | null = null

  walkIsoBoxes(dv, start, end, (t1, s1, e1) => {
    if (t1 === 'mvhd') {
      if (e1 - s1 >= 1) {
        const ver = dv.getUint8(s1)
        if (ver === 0 && e1 - s1 >= 20) mvhdTs = dv.getUint32(s1 + 12, false)
        else if (ver === 1 && e1 - s1 >= 32) mvhdTs = dv.getUint32(s1 + 20, false)
      }
      return
    }
    if (t1 === 'mvex') {
      isFragmented = true
      return
    }
    if (t1 !== 'trak') return

    let handler = ''
    let codec: string | null = null
    let rotDeg = 0
    let hasTkhd = false
    let tkhdDur = 0
    let timescale = 0
    let mdhdDur = 0
    let totalSamples = 0
    let totalDelta = 0
    let minPosDelta = Number.POSITIVE_INFINITY
    let maxPosDelta = 0
    let manyDistinctDeltas = false
    const deltaSampleCounts = new Map<number, number>()
    const elst: ElstEntry[] = []

    walkIsoBoxes(dv, s1, e1, (t2, s2, e2) => {
      if (t2 === 'tkhd' && e2 - s2 >= 24) {
        const ver = dv.getUint8(s2)
        if (ver === 0) {
          const raw = dv.getUint32(s2 + 20, false)
          if (raw !== 0xffffffff) tkhdDur = raw
        } else if (ver === 1 && e2 - s2 >= 36) {
          const raw = Number(dv.getBigUint64(s2 + 28, false))
          if (Number.isFinite(raw) && raw < 0xffffffffffff) tkhdDur = raw
        }
        const mOff = s2 + (ver === 1 ? 52 : 40)
        if (e2 - s2 >= 60 && mOff + 20 <= e2) {
          hasTkhd = true
          const a = dv.getInt32(mOff, false) / 65536
          const b = dv.getInt32(mOff + 4, false) / 65536
          if (a !== 0 || b !== 0) {
            const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI)
            rotDeg = ((deg % 360) + 360) % 360
          }
        }
      } else if (t2 === 'edts') {
        walkIsoBoxes(dv, s2, e2, (t3, s3, e3) => {
          if (t3 !== 'elst' || e3 - s3 < 8) return
          const ver = dv.getUint8(s3)
          const stride = ver === 1 ? 20 : 12
          const cnt = Math.min(
            dv.getUint32(s3 + 4, false),
            Math.floor((e3 - s3 - 8) / stride),
            1024,
          )
          for (let i = 0; i < cnt; i += 1) {
            const p = s3 + 8 + i * stride
            if (ver === 0) {
              const sd = dv.getUint32(p, false)
              const mt = dv.getInt32(p + 4, false)
              const ri = dv.getInt16(p + 8, false)
              const rf = dv.getInt16(p + 10, false)
              elst.push({
                segDur: sd === 0xffffffff ? 0 : sd,
                mediaTime: mt,
                rateOne: ri === 1 && rf === 0,
              })
            } else {
              const sd = Number(dv.getBigUint64(p, false))
              const mt = Number(dv.getBigInt64(p + 8, false))
              const ri = dv.getInt16(p + 16, false)
              const rf = dv.getInt16(p + 18, false)
              elst.push({
                segDur: Number.isFinite(sd) && sd < 0xffffffffffff ? sd : 0,
                mediaTime: mt,
                rateOne: ri === 1 && rf === 0,
              })
            }
          }
        })
      } else if (t2 === 'mdia') {
        walkIsoBoxes(dv, s2, e2, (t3, s3, e3) => {
          if (t3 === 'hdlr' && e3 - s3 >= 12) {
            handler = readFourCC(dv, s3 + 8)
          } else if (t3 === 'mdhd' && e3 - s3 >= 16) {
            const ver = dv.getUint8(s3)
            if (ver === 0) {
              timescale = dv.getUint32(s3 + 12, false)
              if (e3 - s3 >= 20) {
                const rd = dv.getUint32(s3 + 16, false)
                if (rd !== 0xffffffff) mdhdDur = rd
              }
            } else if (ver === 1 && e3 - s3 >= 32) {
              timescale = dv.getUint32(s3 + 20, false)
              const rd = Number(dv.getBigUint64(s3 + 24, false))
              if (Number.isFinite(rd) && rd < 0xffffffffffff) mdhdDur = rd
            }
          } else if (t3 === 'minf') {
            walkIsoBoxes(dv, s3, e3, (t4, s4, e4) => {
              if (t4 !== 'stbl') return
              walkIsoBoxes(dv, s4, e4, (t5, s5, e5) => {
                if (t5 === 'stsd' && !codec && e5 - s5 >= 16) {
                  const entryCount = dv.getUint32(s5 + 4, false)
                  const entrySize = dv.getUint32(s5 + 8, false)
                  if (entryCount >= 1 && entrySize >= 8) {
                    codec = readFourCC(dv, s5 + 12)
                  }
                  return
                }
                if (t5 !== 'stts' || e5 - s5 < 8) return
                const cnt = Math.min(
                  dv.getUint32(s5 + 4, false),
                  Math.floor((e5 - s5 - 8) / 8),
                )
                for (let i = 0; i < cnt; i += 1) {
                  const sc = dv.getUint32(s5 + 8 + i * 8, false)
                  const sd = dv.getUint32(s5 + 12 + i * 8, false)
                  totalSamples += sc
                  totalDelta += sc * sd
                  if (sc > 0 && sd > 0) {
                    if (sd < minPosDelta) minPosDelta = sd
                    if (sd > maxPosDelta) maxPosDelta = sd
                    const prev = deltaSampleCounts.get(sd)
                    if (prev !== undefined) {
                      deltaSampleCounts.set(sd, prev + sc)
                    } else if (deltaSampleCounts.size < 16) {
                      deltaSampleCounts.set(sd, sc)
                    } else {
                      manyDistinctDeltas = true
                    }
                  }
                }
              })
            })
          }
        })
      }
    })

    let isVfr: boolean | null = null
    if (totalSamples > 0 && totalDelta > 0) {
      if (manyDistinctDeltas) {
        isVfr = true
      } else if (deltaSampleCounts.size <= 1) {
        isVfr = false
      } else {
        const nominalDelta = totalDelta / totalSamples
        const spreadRatio = nominalDelta > 0 ? (maxPosDelta - minPosDelta) / nominalDelta : 0
        let dominantSamples = 0
        for (const c of deltaSampleCounts.values()) {
          if (c > dominantSamples) dominantSamples = c
        }
        const minoritySamples = totalSamples - dominantSamples
        isVfr = spreadRatio > 0.02 || minoritySamples >= 2
      }
    }

    const tr: ParsedTrack = {
      handler,
      codec,
      rotDeg,
      hasTkhd,
      tkhdDur,
      timescale,
      mdhdDur,
      totalSamples,
      totalDelta,
      isVfr,
      elst,
    }
    if (handler === 'vide' && !videTrak) videTrak = tr
    else if (handler === 'soun' && !sounTrak) sounTrak = tr
  })

  return { isFragmented, mvhdTs, videTrak, sounTrak }
}

function finalizeMp4Meta(
  hasFtyp: boolean,
  majorBrand: string,
  moov: ParsedMoov | null,
): Mp4Meta {
  const videTrak = moov?.videTrak ?? null
  const sounTrak = moov?.sounTrak ?? null
  const isFragmented = moov?.isFragmented ?? false
  const mvhdTs = moov?.mvhdTs ?? 0

  const fps = videTrak && videTrak.timescale > 0
    && videTrak.totalSamples > 0 && videTrak.totalDelta > 0
    ? Math.round(((videTrak.timescale * videTrak.totalSamples) / videTrak.totalDelta) * 100) / 100
    : null

  const videoFrames = videTrak && !isFragmented && videTrak.totalSamples > 0
    ? videTrak.totalSamples
    : null
  const isVfr = videTrak && !isFragmented ? videTrak.isVfr : null
  const videoCodec = videTrak?.codec ?? null

  let videoDur: number | null = null
  let videoStartGap: number | null = null
  const hasVideo: boolean | null = moov ? !!videTrak : null
  let hasAudio: boolean | null = moov ? !!sounTrak : null
  let audioIncomplete: boolean | null = null
  let audioDur: number | null = null
  let audioLeadGap: number | null = null
  let audioTailGap: number | null = null

  if (moov && !isFragmented && videTrak) {
    const vSpan = calcTrackSpan(videTrak, mvhdTs)
    if (vSpan.endSec > 0) {
      videoStartGap = Math.round(vSpan.startSec * 1000) / 1000
      videoDur = Math.max(0, vSpan.endSec - vSpan.startSec)
      if (sounTrak) {
        const aSpan = calcTrackSpan(sounTrak, mvhdTs)
        const leadGap = Math.max(0, aSpan.startSec - vSpan.startSec)
        const tailGap = Math.max(0, vSpan.endSec - aSpan.endSec)
        audioIncomplete = aSpan.endSec <= 0 || leadGap > 0.05 || tailGap > 0.03 || aSpan.midGap
        audioDur = Math.max(0, Math.round((aSpan.endSec - aSpan.startSec) * 100) / 100)
        audioLeadGap = Math.round(leadGap * 100) / 100
        audioTailGap = Math.round(tailGap * 100) / 100
      } else {
        audioIncomplete = true
        audioDur = 0
        audioLeadGap = 0
        audioTailGap = 0
      }
    }
  }

  return {
    fps,
    isVfr,
    videoCodec,
    videoStartGap,
    videoFrames,
    videoDur,
    rotated: videTrak?.hasTkhd ? videTrak.rotDeg !== 0 : null,
    rotDeg: videTrak?.hasTkhd ? videTrak.rotDeg : null,
    hasFtyp,
    majorBrand,
    isFragmented,
    detectedHtml: false,
    badContainer: false,
    hasVideo,
    hasAudio,
    audioIncomplete,
    audioDur,
    audioLeadGap,
    audioTailGap,
  }
}

export function parseMp4Buffer(bytes: Uint8Array): Mp4Meta {
  const empty = emptyMp4Meta()
  try {
    if (!bytes || bytes.byteLength === 0) return empty
    if (hasHtmlHeadPrefix(bytes)) {
      return { ...empty, detectedHtml: true, badContainer: true }
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const totalSize = bytes.byteLength
    let off = 0
    let steps = 0
    let hasFtyp = false
    let majorBrand = ''
    let moov: ParsedMoov | null = null

    while (off + 8 <= totalSize && steps < 512) {
      steps += 1
      const box = readBoxHeaderFromView(dv, off, totalSize)
      if (!box) break
      if (box.type === 'ftyp' && box.size - box.hdr >= 4 && off + box.hdr + 4 <= totalSize) {
        hasFtyp = true
        majorBrand = readFourCC(dv, off + box.hdr)
      } else if (box.type === 'moov' && !moov) {
        const paySz = box.size - box.hdr
        if (paySz <= 0 || paySz > MAX_MOOV_BYTES || off + box.size > totalSize) break
        moov = parseMoovPayload(dv, off + box.hdr, off + box.size)
      }
      if (hasFtyp && moov) break
      off += box.size
    }

    return finalizeMp4Meta(hasFtyp, majorBrand, moov)
  } catch {
    return empty
  }
}

export async function parseMp4Meta(file: Blob | BlobSliceable): Promise<Mp4Meta> {
  const empty = emptyMp4Meta()
  try {
    const headLen = Math.min(file.size, 64)
    if (headLen > 0) {
      const hBuf = await file.slice(0, headLen).arrayBuffer()
      if (hasHtmlHeadPrefix(new Uint8Array(hBuf))) {
        return { ...empty, detectedHtml: true, badContainer: true }
      }
    }
    let off = 0
    let steps = 0
    let hasFtyp = false
    let majorBrand = ''
    let moov: ParsedMoov | null = null

    while (off + 8 <= file.size && steps < 512) {
      steps += 1
      const box = await readBoxHeaderFromBlob(file, off)
      if (!box) break
      if (box.type === 'ftyp' && box.size - box.hdr >= 4) {
        hasFtyp = true
        const bBuf = await file.slice(off + box.hdr, off + box.hdr + 4).arrayBuffer()
        majorBrand = readFourCC(new DataView(bBuf), 0)
      } else if (box.type === 'moov' && !moov) {
        const paySz = box.size - box.hdr
        if (paySz <= 0 || paySz > MAX_MOOV_BYTES || off + box.size > file.size) break
        const buf = await file.slice(off + box.hdr, off + box.size).arrayBuffer()
        moov = parseMoovPayload(new DataView(buf), 0, buf.byteLength)
      }
      if (hasFtyp && moov) break
      off += box.size
    }

    return finalizeMp4Meta(hasFtyp, majorBrand, moov)
  } catch {
    return empty
  }
}

export function getVideoSpecIssues(v: VideoSpecInput): VideoSpecIssues {
  const blockers: string[] = []
  const warnings: string[] = []

  if (v.detectedHtml) {
    blockers.push('檔案內容係 HTML 網頁而非 MP4 影片（請確認有冇下載錯網頁）')
  } else if (v.badContainer) {
    blockers.push('檔案唔係有效 MP4 影片容器（缺少 ftyp 標頭），Meta API 只支援標準 MP4')
  }

  const dur = typeof v.duration === 'number' && Number.isFinite(v.duration) && v.duration > 0
    ? v.duration
    : (typeof v.videoDur === 'number' && Number.isFinite(v.videoDur) && v.videoDur > 0 ? v.videoDur : null)

  if (dur !== null) {
    if (dur < VID_TOL_MIN) {
      blockers.push(`片長 ${dur.toFixed(1)}s 短於官方下限 ${MIN_VID_SEC}s`)
    } else if (dur > VID_TOL_MAX) {
      blockers.push(`片長 ${dur.toFixed(1)}s 超過官方上限 ${MAX_IN_VID_SEC}s`)
    }
  }

  if (v.isMov) {
    warnings.push('MOV 容器可能被拒（官方實測只支援 MP4），建議先用燈箱「⚡ 一鍵自動轉 MP4」或 ffmpeg 指令轉為 MP4')
  }
  if (v.unverifiedUrl) {
    warnings.push('外部連結未見 .mp4 副檔名，請確認直接回傳 video/mp4 而非 HTML 網頁')
  }
  if (v.w && v.h && !VALID_720P.has(`${v.w}x${v.h}`)) {
    warnings.push(`尺寸 ${v.w}×${v.h} 非官方 720p 規格`)
  }
  if (typeof v.fps === 'number' && Math.abs(v.fps - 24) > 0.01) {
    warnings.push(`幀率 ${v.fps}fps（官方要求嚴格 24fps）`)
  }
  if (v.isVfr === true) {
    warnings.push('影片為可變幀率（VFR），官方要求嚴格恆定 24fps')
  }
  if (v.rotated === true) {
    warnings.push(`含旋轉中繼資料（${v.rotDeg}°），須烘焙入像素`)
  }

  if (v.hasAudio === false) {
    warnings.push('影片缺少音軌（Meta 參考影片要求音軌覆蓋整段片長）。Instagram 高畫質片常把畫面同聲音分開，可一次揀兩個檔自動合併，或用燈箱「⚡ 一鍵自動轉 MP4」補齊靜音軌')
  } else if (v.audioIncomplete === true) {
    const reasons: string[] = []
    if (typeof v.audioLeadGap === 'number' && v.audioLeadGap > 0.05) {
      reasons.push(`開頭延遲 ${v.audioLeadGap.toFixed(2)}s`)
    }
    if (typeof v.audioTailGap === 'number' && v.audioTailGap > 0.03) {
      reasons.push(`尾段缺少 ${v.audioTailGap.toFixed(2)}s`)
    } else if (
      !reasons.length
      && typeof v.audioDur === 'number'
      && dur !== null
      && v.audioDur < dur - 0.01
    ) {
      reasons.push(`音軌 ${v.audioDur.toFixed(2)}s < 影片 ${dur.toFixed(2)}s`)
    }
    const det = reasons.length ? `（${reasons.join('、')}）` : '（未覆蓋整段片長）'
    warnings.push(`影片音軌不完整${det}，請用燈箱「⚡ 一鍵自動轉 MP4」或複製轉檔指令補齊整段音軌`)
  }

  return { blockers, warnings }
}

export function buildFfmpegCmd(v: VideoSpecInput, defaultRatio: RatioKey = '16:9'): string {
  const ro = v.w && v.h
    ? pick720pTarget(v.w, v.h)
    : pick720pTarget(0, 0, defaultRatio)
  const inName = v.name || 'input.mp4'
  const outName = `${inName.replace(/\.[^.]+$/, '') || 'output'}_24fps_720p.mp4`
  const vf = `scale=${ro.w}:${ro.h}:force_original_aspect_ratio=decrease,`
    + `pad=${ro.w}:${ro.h}:(ow-iw)/2:(oh-ih)/2,fps=24:round=near,setsar=1,setpts=PTS-STARTPTS`
  const cfrFlags = '-r 24 -fps_mode cfr -video_track_timescale 24000'
  const dur = typeof v.duration === 'number' && Number.isFinite(v.duration) && v.duration > 0
    ? v.duration
    : (typeof v.videoDur === 'number' && Number.isFinite(v.videoDur) && v.videoDur > 0 ? v.videoDur : null)

  if (dur !== null) {
    let frames = Math.min(720, Math.floor(dur * 24))
    if (frames < 1) frames = Math.min(720, Math.max(1, Math.round(dur * 24)))
    const tStr = (frames / 24).toFixed(6).replace(/\.?0+$/, '')
    const nSamp = frames * SAMPLES_PER_24FPS_FRAME
    if (v.hasAudio === false) {
      const af = `atrim=end_sample=${nSamp},asetpts=PTS-STARTPTS`
      return `ffmpeg -i ${shellQuote(inName)} -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`
        + ` -map 0:v:0 -map 1:a:0 -vf ${shellQuote(vf)} ${cfrFlags} -af ${shellQuote(af)}`
        + ` -metadata:s:v:0 rotate=0 -c:v libx264 -pix_fmt yuv420p`
        + ` -c:a aac -b:a 128k -t ${tStr} -movflags +faststart ${shellQuote(outName)}`
    }
    const af = `aresample=${AUDIO_SAMPLE_RATE}:async=1:first_pts=0,`
      + `aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo,`
      + `apad,atrim=end_sample=${nSamp},asetpts=PTS-STARTPTS`
    return `ffmpeg -i ${shellQuote(inName)} -vf ${shellQuote(vf)} ${cfrFlags} -af ${shellQuote(af)}`
      + ` -metadata:s:v:0 rotate=0 -c:v libx264 -pix_fmt yuv420p`
      + ` -c:a aac -b:a 128k -t ${tStr} -movflags +faststart ${shellQuote(outName)}`
  }

  if (v.hasAudio === false) {
    return `ffmpeg -i ${shellQuote(inName)} -f lavfi -i anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE}`
      + ` -map 0:v:0 -map 1:a:0 -vf ${shellQuote(vf)} ${cfrFlags}`
      + ` -metadata:s:v:0 rotate=0 -c:v libx264 -pix_fmt yuv420p`
      + ` -c:a aac -b:a 128k -shortest -movflags +faststart ${shellQuote(outName)}`
  }

  const af = `aresample=${AUDIO_SAMPLE_RATE}:async=1:first_pts=0,`
    + `aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo,apad`
  return `ffmpeg -i ${shellQuote(inName)} -vf ${shellQuote(vf)} ${cfrFlags} -af ${shellQuote(af)}`
    + ` -metadata:s:v:0 rotate=0 -c:v libx264 -pix_fmt yuv420p`
    + ` -c:a aac -b:a 128k -shortest -movflags +faststart ${shellQuote(outName)}`
}

export function mediaErrHint(code?: string | null, msg?: string | null): string {
  const em = String(msg || '')
  if (/audio does not cover the whole clip/i.test(em)) {
    return '（參考影片缺少音軌，或音軌起止長度未完全覆蓋整段影片；請點開該段影片燈箱撳「⚡ 一鍵自動轉 MP4」或複製轉檔指令自動補齊整段 48kHz AAC 音軌再重試。）'
  }
  if (/must be 24\s*fps|runs at\s+[\d./]+\s*fps/i.test(em)) {
    return '（參考影片幀率非嚴格恆定 24fps（常見於可變幀率 VFR 或非整數時基，例如 480/19 fps）；請點開該段影片燈箱撳「⚡ 一鍵自動轉 MP4」自動轉成嚴格 CFR 24/1 fps MP4 再重試。）'
  }
  if (code === 'invalid_reference') {
    if (/text\/html/i.test(em)) {
      return '（你提供嘅連結或檔案係網頁 HTML 而非 MP4 直連，例如雲端分享頁／社群網頁／需登入連結；'
        + '請先下載做本機 .mp4 再撳「選本機 MP4」自動上傳，或改用直接回傳 video/mp4 嘅公開 HTTPS 網址。）'
    }
    if (/unsupported media type/i.test(em)) {
      return '（Meta 實測只支援標準 H.264 MP4；請點開影片燈箱撳「⚡ 一鍵自動轉 MP4」或複製 ffmpeg 指令轉成 24fps 720p MP4 再試。）'
    }
  }
  return ''
}
