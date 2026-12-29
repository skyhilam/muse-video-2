import { describe, expect, it } from 'vitest'
import {
  AUDIO_SAMPLE_RATE,
  RATIOS_720P,
  SAMPLES_PER_24FPS_FRAME,
  VALID_720P,
  buildFfmpegCmd,
  getVideoSpecIssues,
  inspectMediaUrl,
  mediaErrHint,
  parseMp4Buffer,
  parseMp4Meta,
  pick720pTarget,
  validateRemoteId,
} from '#shared/utils/mp4-meta'

// --- Minimal ISO-BMFF binary box builders for deterministic MP4 fixtures ---

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function ascii(s: string): Uint8Array {
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i) & 0xff
  return out
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const body = concatBytes(...payloads)
  const out = new Uint8Array(8 + body.byteLength)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, out.byteLength, false)
  out.set(ascii(type), 4)
  out.set(body, 8)
  return out
}

function ftypBox(brand = 'isom'): Uint8Array {
  const body = new Uint8Array(12)
  body.set(ascii(brand), 0)
  // minor_version = 512, compatible brand = isom
  new DataView(body.buffer).setUint32(4, 512, false)
  body.set(ascii('isom'), 8)
  return box('ftyp', body)
}

function mvhdBox(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(24)
  const dv = new DataView(body.buffer)
  dv.setUint8(0, 0) // version 0
  dv.setUint32(12, timescale, false)
  dv.setUint32(16, duration, false)
  return box('mvhd', body)
}

function tkhdBox(duration: number, rotDeg = 0): Uint8Array {
  const body = new Uint8Array(84)
  const dv = new DataView(body.buffer)
  dv.setUint8(0, 0) // version 0
  dv.setUint32(20, duration, false)
  // 3x3 transformation matrix starts at offset 40 (fixed-point 16.16)
  const rad = (rotDeg * Math.PI) / 180
  const cos = Math.round(Math.cos(rad) * 65536)
  const sin = Math.round(Math.sin(rad) * 65536)
  dv.setInt32(40, cos, false) // a
  dv.setInt32(44, sin, false) // b
  dv.setInt32(52, -sin, false) // c
  dv.setInt32(56, cos, false) // d
  dv.setInt32(72, 1 << 30, false) // w (2.30)
  return box('tkhd', body)
}

function hdlrBox(handler: 'vide' | 'soun'): Uint8Array {
  const body = new Uint8Array(24)
  body.set(ascii(handler), 8)
  return box('hdlr', body)
}

function mdhdBox(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(24)
  const dv = new DataView(body.buffer)
  dv.setUint8(0, 0)
  dv.setUint32(12, timescale, false)
  dv.setUint32(16, duration, false)
  return box('mdhd', body)
}

function sttsBox(entries: Array<[number, number]>): Uint8Array {
  const body = new Uint8Array(8 + entries.length * 8)
  const dv = new DataView(body.buffer)
  dv.setUint32(4, entries.length, false)
  entries.forEach(([count, delta], i) => {
    dv.setUint32(8 + i * 8, count, false)
    dv.setUint32(12 + i * 8, delta, false)
  })
  return box('stts', body)
}

function stsdBox(codec: string): Uint8Array {
  const body = new Uint8Array(16)
  const dv = new DataView(body.buffer)
  dv.setUint32(4, 1, false) // entry_count = 1
  dv.setUint32(8, 8, false) // entry_size = 8
  body.set(ascii(codec.slice(0, 4).padEnd(4, ' ')), 12)
  return box('stsd', body)
}

function elstBox(entries: Array<{ segDur: number; mediaTime: number; rateInt?: number; rateFrac?: number }>): Uint8Array {
  const body = new Uint8Array(8 + entries.length * 12)
  const dv = new DataView(body.buffer)
  dv.setUint8(0, 0)
  dv.setUint32(4, entries.length, false)
  entries.forEach((e, i) => {
    const p = 8 + i * 12
    dv.setUint32(p, e.segDur, false)
    dv.setInt32(p + 4, e.mediaTime, false)
    dv.setInt16(p + 8, e.rateInt ?? 1, false)
    dv.setInt16(p + 10, e.rateFrac ?? 0, false)
  })
  return box('edts', box('elst', body))
}

interface FixtureOpts {
  brand?: string
  mvhdTs?: number
  videoTs?: number
  videoCodec?: string
  videoSamples?: Array<[number, number]>
  videoTkhdDur?: number
  videoMdhdDur?: number
  videoRotDeg?: number
  videoElst?: Array<{ segDur: number; mediaTime: number }>
  includeVideo?: boolean
  includeAudio?: boolean
  audioTs?: number
  audioTkhdDur?: number
  audioMdhdDur?: number
  audioElst?: Array<{ segDur: number; mediaTime: number }>
  fragmented?: boolean
  moovAfterMdat?: boolean
}

function buildMp4Fixture(opts: FixtureOpts = {}): Uint8Array {
  const mvhdTs = opts.mvhdTs ?? 1000
  const videoTs = opts.videoTs ?? 24000
  const videoSamples = opts.videoSamples ?? [[120, 1000]] // 120 frames @ 24fps = 5.0s
  const totalVDelta = videoSamples.reduce((s, [c, d]) => s + c * d, 0)
  const videoMdhdDur = opts.videoMdhdDur ?? totalVDelta
  const videoSec = videoTs > 0 ? videoMdhdDur / videoTs : 0
  const videoTkhdDur = opts.videoTkhdDur ?? Math.round(videoSec * mvhdTs)

  const vStblChildren: Uint8Array[] = [sttsBox(videoSamples)]
  if (opts.videoCodec) vStblChildren.unshift(stsdBox(opts.videoCodec))
  const vTrakParts: Uint8Array[] = [tkhdBox(videoTkhdDur, opts.videoRotDeg ?? 0)]
  if (opts.videoElst) vTrakParts.push(elstBox(opts.videoElst))
  vTrakParts.push(
    box(
      'mdia',
      mdhdBox(videoTs, videoMdhdDur),
      hdlrBox('vide'),
      box('minf', box('stbl', ...vStblChildren)),
    ),
  )
  const vTrak = box('trak', ...vTrakParts)

  const moovChildren: Uint8Array[] = [mvhdBox(mvhdTs, videoTkhdDur)]
  if (opts.includeVideo !== false) moovChildren.push(vTrak)

  if (opts.includeAudio !== false) {
    const audioTs = opts.audioTs ?? AUDIO_SAMPLE_RATE
    const audioMdhdDur = opts.audioMdhdDur ?? Math.round(videoSec * audioTs)
    const audioTkhdDur = opts.audioTkhdDur ?? Math.round((audioMdhdDur / audioTs) * mvhdTs)
    const aParts: Uint8Array[] = [tkhdBox(audioTkhdDur, 0)]
    if (opts.audioElst) aParts.push(elstBox(opts.audioElst))
    aParts.push(
      box(
        'mdia',
        mdhdBox(audioTs, audioMdhdDur),
        hdlrBox('soun'),
        box('minf', box('stbl', sttsBox([[Math.max(1, Math.round(audioMdhdDur / 1024)), 1024]]))),
      ),
    )
    moovChildren.push(box('trak', ...aParts))
  }

  if (opts.fragmented) {
    moovChildren.push(box('mvex', new Uint8Array(8)))
  }

  const ftyp = ftypBox(opts.brand ?? 'isom')
  const moov = box('moov', ...moovChildren)
  const mdat = box('mdat', new Uint8Array(32))
  return opts.moovAfterMdat ? concatBytes(ftyp, mdat, moov) : concatBytes(ftyp, moov, mdat)
}

describe('constants & pick720pTarget', () => {
  it('exposes expected constants and 720p ratio specs', () => {
    expect(AUDIO_SAMPLE_RATE).toBe(48000)
    expect(SAMPLES_PER_24FPS_FRAME).toBe(2000)
    expect(VALID_720P.has('1280x720')).toBe(true)
    expect(VALID_720P.has('720x1280')).toBe(true)
    expect(RATIOS_720P['16:9']).toMatchObject({ ratio: '16:9', w: 1280, h: 720 })
  })

  it('picks explicit or nearest 720p target', () => {
    expect(pick720pTarget(1920, 1080)).toMatchObject({ ratio: '16:9', w: 1280, h: 720 })
    expect(pick720pTarget(1080, 1920)).toMatchObject({ ratio: '9:16', w: 720, h: 1280 })
    expect(pick720pTarget(2560, 1080)).toMatchObject({ ratio: '21:9', w: 1680, h: 720 })
    expect(pick720pTarget(1080, 1080)).toMatchObject({ ratio: '1:1', w: 720, h: 720 })
    expect(pick720pTarget(1920, 1080, '9:16')).toMatchObject({ ratio: '9:16', w: 720, h: 1280 })
    expect(pick720pTarget(0, 0)).toMatchObject({ ratio: '16:9', w: 1280, h: 720 })
  })
})

describe('parseMp4Buffer & parseMp4Meta', () => {
  it('parses compliant 24fps MP4 with exact videoFrames, videoDur, and full-clip audio', async () => {
    const bytes = buildMp4Fixture({ moovAfterMdat: true })
    const meta = parseMp4Buffer(bytes)
    expect(meta).toMatchObject({
      fps: 24,
      videoFrames: 120,
      videoDur: 5,
      rotated: false,
      rotDeg: 0,
      hasFtyp: true,
      majorBrand: 'isom',
      isFragmented: false,
      detectedHtml: false,
      badContainer: false,
      hasAudio: true,
      audioIncomplete: false,
      audioDur: 5,
      audioLeadGap: 0,
      audioTailGap: 0,
    })

    // Blob async parser and non-zero byteOffset subarray produce identical metadata
    const asyncMeta = await parseMp4Meta(new Blob([bytes]))
    expect(asyncMeta).toEqual(meta)

    const padded = new Uint8Array(bytes.byteLength + 20)
    padded.set(bytes, 13)
    expect(parseMp4Buffer(padded.subarray(13, 13 + bytes.byteLength))).toEqual(meta)

    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.blockers).toEqual([])
    expect(issues.warnings).toEqual([])
  })

  it('detects 480/19 (~25.26 fps) non-24fps video and emits warning', () => {
    const bytes = buildMp4Fixture({
      videoTs: 480000,
      videoSamples: [[120, 19000]], // exact 480/19 fps = 25.26315...
    })
    const meta = parseMp4Buffer(bytes)
    expect(meta.fps).toBe(25.26)
    expect(meta.videoFrames).toBe(120)

    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.blockers).toEqual([])
    expect(issues.warnings.some((w) => w.includes('25.26fps') && w.includes('24fps'))).toBe(true)
  })

  it('detects 23.976 (24000/1001) non-strict-24fps video', () => {
    const bytes = buildMp4Fixture({
      videoTs: 24000,
      videoSamples: [[120, 1001]],
    })
    const meta = parseMp4Buffer(bytes)
    expect(meta.fps).toBe(23.98)
    expect(meta.isVfr).toBe(false)
    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.warnings.some((w) => w.includes('23.98fps'))).toBe(true)
  })

  it('detects true VFR MP4 averaging 24.00 fps via multi-delta stts', () => {
    // 40 frames @ 20fps (delta 1200) + 56 frames @ ~28fps (delta 857) -> avg fps = 24.00
    const bytes = buildMp4Fixture({
      videoTs: 24000,
      videoSamples: [[40, 1200], [56, 857]],
    })
    const meta = parseMp4Buffer(bytes)
    expect(meta.fps).toBe(24)
    expect(meta.isVfr).toBe(true)
    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.warnings).toContain('影片為可變幀率（VFR），官方要求嚴格恆定 24fps')

    // Single-sample 1-tick rounding delta at end stays CFR
    const cfrTinyTail = parseMp4Buffer(buildMp4Fixture({
      videoTs: 24000,
      videoSamples: [[119, 1000], [1, 1001]],
    }))
    expect(cfrTinyTail.isVfr).toBe(false)
  })

  it('extracts stsd videoCodec (avc1 vs hvc1) and video elst videoStartGap', () => {
    const avc = parseMp4Buffer(buildMp4Fixture({ videoCodec: 'avc1' }))
    expect(avc.videoCodec).toBe('avc1')
    expect(avc.videoStartGap).toBe(0)
    expect(avc.isVfr).toBe(false)

    const hevcDelayed = parseMp4Buffer(buildMp4Fixture({
      mvhdTs: 1000,
      videoCodec: 'hvc1',
      videoSamples: [[108, 1000]], // 4.5s
      videoTkhdDur: 5000,
      videoElst: [
        { segDur: 500, mediaTime: -1 },
        { segDur: 4500, mediaTime: 0 },
      ],
    }))
    expect(hevcDelayed.videoCodec).toBe('hvc1')
    expect(hevcDelayed.videoStartGap).toBe(0.5)
    expect(hevcDelayed.videoDur).toBe(4.5)
  })

  it('detects missing audio track (hasAudio: false)', () => {
    const bytes = buildMp4Fixture({ includeAudio: false })
    const meta = parseMp4Buffer(bytes)
    expect(meta.videoFrames).toBe(120)
    expect(meta.videoDur).toBe(5)
    expect(meta.hasAudio).toBe(false)
    expect(meta.audioIncomplete).toBe(true)
    expect(meta.audioDur).toBe(0)

    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.warnings.some((w) => w.includes('缺少音軌'))).toBe(true)
  })

  it('detects short audio tail gap', () => {
    const bytes = buildMp4Fixture({
      videoSamples: [[120, 1000]], // 5.0s
      audioMdhdDur: Math.round(3.5 * AUDIO_SAMPLE_RATE), // 3.5s
    })
    const meta = parseMp4Buffer(bytes)
    expect(meta.hasAudio).toBe(true)
    expect(meta.audioIncomplete).toBe(true)
    expect(meta.audioDur).toBe(3.5)
    expect(meta.audioLeadGap).toBe(0)
    expect(meta.audioTailGap).toBe(1.5)

    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.warnings.some((w) => w.includes('尾段缺少 1.50s'))).toBe(true)
  })

  it('detects delayed audio start via elst empty edit', () => {
    const bytes = buildMp4Fixture({
      mvhdTs: 1000,
      videoSamples: [[120, 1000]], // 5.0s
      audioMdhdDur: Math.round(4.2 * AUDIO_SAMPLE_RATE),
      audioTkhdDur: 5000,
      audioElst: [
        { segDur: 800, mediaTime: -1 }, // 0.8s leading silence gap
        { segDur: 4200, mediaTime: 0 },
      ],
    })
    const meta = parseMp4Buffer(bytes)
    expect(meta.hasAudio).toBe(true)
    expect(meta.audioIncomplete).toBe(true)
    expect(meta.audioLeadGap).toBe(0.8)
    expect(meta.audioTailGap).toBe(0)

    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.warnings.some((w) => w.includes('開頭延遲 0.80s'))).toBe(true)
  })

  it('detects rotation metadata in tkhd', () => {
    const bytes = buildMp4Fixture({ videoRotDeg: 90 })
    const meta = parseMp4Buffer(bytes)
    expect(meta.rotated).toBe(true)
    expect(meta.rotDeg).toBe(90)
    const issues = getVideoSpecIssues({ ...meta, w: 1280, h: 720, duration: meta.videoDur })
    expect(issues.warnings.some((w) => w.includes('90°'))).toBe(true)
  })

  it('handles fragmented MP4 (mvex) without false audio/frame assertions', () => {
    const bytes = buildMp4Fixture({
      fragmented: true,
      videoSamples: [],
      videoMdhdDur: 0,
      videoTkhdDur: 0,
      audioMdhdDur: 0,
      audioTkhdDur: 0,
    })
    const meta = parseMp4Buffer(bytes)
    expect(meta.hasFtyp).toBe(true)
    expect(meta.isFragmented).toBe(true)
    expect(meta.hasVideo).toBe(true)
    expect(meta.videoFrames).toBeNull()
    expect(meta.videoDur).toBeNull()
    expect(meta.hasAudio).toBe(true)
    expect(meta.audioIncomplete).toBeNull()
  })

  it('detects DASH video-only and audio-only MP4 tracks', () => {
    const videoOnly = parseMp4Buffer(buildMp4Fixture({ includeAudio: false }))
    expect(videoOnly.hasVideo).toBe(true)
    expect(videoOnly.hasAudio).toBe(false)

    const audioOnly = parseMp4Buffer(buildMp4Fixture({ includeVideo: false }))
    expect(audioOnly.hasVideo).toBe(false)
    expect(audioOnly.hasAudio).toBe(true)
    expect(audioOnly.videoFrames).toBeNull()
  })

  it('flags HTML document masquerading as MP4', async () => {
    const html = new TextEncoder().encode('<!DOCTYPE html><html><body>Login required</body></html>')
    const meta = parseMp4Buffer(html)
    expect(meta.detectedHtml).toBe(true)
    expect(meta.badContainer).toBe(true)
    expect(meta.hasFtyp).toBe(false)

    const asyncMeta = await parseMp4Meta(new Blob([html]))
    expect(asyncMeta.detectedHtml).toBe(true)

    const issues = getVideoSpecIssues(meta)
    expect(issues.blockers.some((b) => b.includes('HTML'))).toBe(true)
  })
})

describe('buildFfmpegCmd', () => {
  it('enforces strict CFR 24/1 fps and exact 48kHz sample count for videos with audio', () => {
    const cmd = buildFfmpegCmd({
      name: "director's cut.mov",
      w: 1920,
      h: 1080,
      duration: 5,
      hasAudio: true,
    })
    expect(cmd).toContain('scale=1280:720:force_original_aspect_ratio=decrease')
    expect(cmd).toContain('fps=24:round=near,setsar=1,setpts=PTS-STARTPTS')
    expect(cmd).toContain('-r 24 -fps_mode cfr -video_track_timescale 24000')
    expect(cmd).toContain('aresample=48000:async=1:first_pts=0')
    expect(cmd).toContain('atrim=end_sample=240000,asetpts=PTS-STARTPTS') // 120 * 2000
    expect(cmd).toContain('-t 5 ')
    expect(cmd).toContain("-i 'director'\\''s cut.mov'")
    expect(cmd).toContain('-movflags +faststart')
  })

  it('caps frame count at 720 (30s) and uses anullsrc when hasAudio is false', () => {
    const cmd = buildFfmpegCmd({
      name: 'long_silent.mp4',
      w: 1080,
      h: 1920,
      duration: 42.5,
      hasAudio: false,
    })
    expect(cmd).toContain('scale=720:1280')
    expect(cmd).toContain('anullsrc=channel_layout=stereo:sample_rate=48000')
    expect(cmd).toContain('fps=24:round=near,setsar=1,setpts=PTS-STARTPTS')
    expect(cmd).toContain('-r 24 -fps_mode cfr -video_track_timescale 24000')
    expect(cmd).toContain('atrim=end_sample=1440000,asetpts=PTS-STARTPTS') // 720 * 2000
    expect(cmd).toContain('-t 30 ')
  })

  it('falls back to defaultRatio and -shortest when duration is unknown', () => {
    const cmd = buildFfmpegCmd({ name: 'clip.mp4' }, '21:9')
    expect(cmd).toContain('scale=1680:720')
    expect(cmd).toContain('-r 24 -fps_mode cfr -video_track_timescale 24000')
    expect(cmd).toContain('-shortest')
  })
})

describe('inspectMediaUrl & validateRemoteId', () => {
  it('accepts direct HTTPS MP4/audio URLs and marks unverified extensions', () => {
    expect(inspectMediaUrl('https://cdn.example.com/clip.mp4', 'video')).toEqual({
      ok: true,
      url: 'https://cdn.example.com/clip.mp4',
      unverifiedUrl: false,
    })
    expect(inspectMediaUrl('https://cdn.example.com/stream/12345', 'video')).toEqual({
      ok: true,
      url: 'https://cdn.example.com/stream/12345',
      unverifiedUrl: true,
    })
    expect(inspectMediaUrl('https://cdn.example.com/voice.wav', 'audio')).toEqual({
      ok: true,
      url: 'https://cdn.example.com/voice.wav',
      unverifiedUrl: false,
    })
    expect(inspectMediaUrl('https://www.dropbox.com/s/abc/clip.mp4?dl=1', 'video')).toMatchObject({
      ok: true,
      unverifiedUrl: false,
    })
  })

  it('marks social/share webpage URLs as resolvable', () => {
    for (const url of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://www.tiktok.com/@user/video/123456',
      'https://x.com/user/status/123456',
      'https://drive.google.com/file/d/abc123/view',
      'https://www.dropbox.com/s/abc/clip.mp4?dl=0',
      'https://github.com/org/repo/blob/main/demo.mp4',
      'https://example.com/watch.html',
      'https://www.meta.ai/share/abc123',
    ]) {
      const r = inspectMediaUrl(url, 'video')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.resolvable).toBe(true)
    }
  })

  it('rejects non-https, loopback, and credentialed URLs as non-resolvable', () => {
    for (const url of [
      'http://example.com/clip.mp4',
      'https://127.0.0.1/clip.mp4',
      'https://localhost/clip.mp4',
      'https://[::1]/clip.mp4',
      'https://user:pass@example.com/clip.mp4',
      'not-a-url',
    ]) {
      const r = inspectMediaUrl(url, 'video')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.resolvable).toBeUndefined()
    }
  })

  it('validates remote IDs', () => {
    expect(validateRemoteId('video_abc-123')).toEqual({ ok: true, id: 'video_abc-123' })
    expect(validateRemoteId('file_XYZ_99')).toEqual({ ok: true, id: 'file_XYZ_99' })
    expect(validateRemoteId('ab').ok).toBe(false)
    expect(validateRemoteId('bad/id').ok).toBe(false)
  })
})

describe('mediaErrHint', () => {
  it('explains 480/19 fps invalid_value errors', () => {
    const hint = mediaErrHint(
      'invalid_value',
      'The video at reference_videos[0] runs at 480/19 fps. Reference videos must be 24 fps.',
    )
    expect(hint).toContain('24fps')
    expect(hint).toContain('24/1')
    expect(hint).toContain('一鍵自動轉 MP4')
  })

  it('explains audio does not cover the whole clip errors', () => {
    const hint = mediaErrHint(
      'invalid_request',
      'The video at reference_videos[0] cannot be used: its audio does not cover the whole clip.',
    )
    expect(hint).toContain('音軌')
    expect(hint).toContain('48kHz')
    expect(hint).toContain('一鍵自動轉 MP4')
  })

  it('explains invalid_reference text/html and unsupported media type errors', () => {
    expect(mediaErrHint('invalid_reference', 'Got text/html instead of video/mp4')).toContain('HTML')
    expect(mediaErrHint('invalid_reference', 'unsupported media type: video/webm')).toContain('H.264 MP4')
    expect(mediaErrHint('rate_limit_exceeded', 'Slow down')).toBe('')
  })
})
