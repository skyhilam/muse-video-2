import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  alignCuesWithAsrSegments,
  bindTimedCuesToDuration,
  buildSubtitleOverlayFilterGraph,
  burnSubtitles,
  computeSubtitleCardPlacement,
  computeSubtitleTypography,
  findMagickBin,
  formatAspectRatio,
  readPngDimensions,
  validateFontScale,
  validateSubtitleCuesInput,
  validateSubtitlePosition,
  type SubtitleCueLayoutBox,
} from '../server/utils/burn-subtitles'
import { runFfmpegSpawn } from '../server/utils/clip-compare'
import { findFfmpegOk, probeMedia } from '../server/utils/native-media'

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolveFn, rejectFn) => {
    execFile(
      'ffmpeg',
      ['-loglevel', 'error', '-y', ...args],
      { shell: false, timeout: 60_000 },
      (err, _out, stderr) => {
        if (err) rejectFn(new Error(`ffmpeg fixture failed: ${stderr || err.message}`))
        else resolveFn()
      },
    )
  })
}

async function fileDigest(path: string): Promise<{ sha256: string; size: number }> {
  const [buf, st] = await Promise.all([readFile(path), stat(path)])
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    size: st.size,
  }
}

function execCmd(
  bin: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveFn) => {
    execFile(
      bin,
      args,
      { shell: false, timeout: 30_000, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) {
          resolveFn({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const rawCode = (err as { code?: number | string }).code
        resolveFn({
          code: typeof rawCode === 'number' ? rawCode : 1,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        })
      },
    )
  })
}

function shSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`
}

async function setupMockFasterWhisperWrapper(baseDir: string): Promise<string> {
  const mockPyLib = join(baseDir, 'mock_pylib')
  await mkdir(mockPyLib, { recursive: true })

  const numpyProbe = await execCmd('python3', ['-c', 'import numpy'])
  if (numpyProbe.code !== 0) {
    const numpyShim = [
      'import struct',
      'class float32(float): pass',
      'class ndarray:',
      '    def __init__(self, values, dtype="float32"):',
      '        self._values = list(values)',
      '        self.dtype = "float32" if (dtype is float32 or dtype == "float32") else str(dtype)',
      '        self.ndim = 1',
      '        self.shape = (len(self._values),)',
      '    def __len__(self): return len(self._values)',
      '    def astype(self, dt):',
      '        if dt is float32 or dt == "float32": return ndarray([float(v) for v in self._values], "float32")',
      '        raise ValueError(dt)',
      '    def __truediv__(self, other):',
      '        denom = float(other)',
      '        return ndarray([v / denom for v in self._values], self.dtype)',
      'def frombuffer(raw, dtype="<i2"):',
      '    count = len(raw) // 2',
      '    return ndarray(struct.unpack(f"<{count}h", raw) if count else (), "int16")',
      '',
    ].join('\n')
    await writeFile(join(mockPyLib, 'numpy.py'), numpyShim, 'utf8')
  }

  const fakeFasterWhisper = [
    'from types import SimpleNamespace',
    'class WhisperModel:',
    '    def __init__(self, model_name, device="cpu", compute_type="int8"):',
    '        self.model_name = model_name',
    '    def transcribe(self, audio, language=None, vad_filter=False):',
    '        return [',
    '            SimpleNamespace(start=0.25, end=1.25, text="first line"),',
    '            SimpleNamespace(start=1.5, end=2.6, text="second line"),',
    '        ], {}',
    '',
  ].join('\n')
  await writeFile(join(mockPyLib, 'faster_whisper.py'), fakeFasterWhisper, 'utf8')

  const wrapperPath = join(baseDir, 'python_asr_wrapper.sh')
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nPYTHONPATH=${shSingleQuote(mockPyLib)}\${PYTHONPATH:+:$PYTHONPATH} exec python3 "$@"\n`,
    'utf8',
  )
  await chmod(wrapperPath, 0o755)
  return wrapperPath
}

async function extractFrameRgb24Full(filePath: string, timestampSec: number): Promise<Buffer> {
  const res = await runFfmpegSpawn(
    [
      '-loglevel', 'error',
      '-protocol_whitelist', 'file',
      '-ss', timestampSec.toFixed(3),
      '-i', filePath,
      '-frames:v', '1',
      '-an', '-sn', '-dn',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ],
    20_000,
  )
  expect(res.code).toBe(0)
  return res.stdout
}

function countChangedPixelsInBox(
  before: Buffer,
  after: Buffer,
  frameWidth: number,
  frameHeight: number,
  box: SubtitleCueLayoutBox,
  threshold = 24,
): number {
  const x0 = Math.max(0, box.x)
  const y0 = Math.max(0, box.y)
  const x1 = Math.min(frameWidth, box.x + box.width)
  const y1 = Math.min(frameHeight, box.y + box.height)
  let changed = 0
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * frameWidth + x) * 3
      const dr = Math.abs(after[idx]! - before[idx]!)
      const dg = Math.abs(after[idx + 1]! - before[idx + 1]!)
      const db = Math.abs(after[idx + 2]! - before[idx + 2]!)
      if (dr + dg + db > threshold) {
        changed += 1
      }
    }
  }
  return changed
}

describe('burn-subtitles unit validation & layout', () => {
  it('validates position, font_scale, aspect ratio, and PNG dimensions', () => {
    expect(validateSubtitlePosition(undefined)).toBe('lower')
    expect(validateSubtitlePosition('lower')).toBe('lower')
    expect(validateSubtitlePosition('upper')).toBe('upper')
    expect(() => validateSubtitlePosition('center')).toThrow(/position/)

    expect(validateFontScale(undefined)).toBe(1)
    expect(validateFontScale(0.7)).toBe(0.7)
    expect(validateFontScale(1.5)).toBe(1.5)
    expect(() => validateFontScale(0.5)).toThrow(/font_scale/)
    expect(() => validateFontScale(2.0)).toThrow(/font_scale/)
    expect(() => validateFontScale(Number.NaN)).toThrow(/font_scale/)

    expect(formatAspectRatio(720, 1280)).toBe('9:16')
    expect(formatAspectRatio(540, 960)).toBe('9:16')
    expect(formatAspectRatio(1280, 720)).toBe('16:9')
    expect(formatAspectRatio(0, 100)).toBe('unknown')

    const validPngHdr = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(validPngHdr, 0)
    validPngHdr.write('IHDR', 12, 'ascii')
    validPngHdr.writeUInt32BE(320, 16)
    validPngHdr.writeUInt32BE(64, 20)
    expect(readPngDimensions(validPngHdr)).toEqual({ width: 320, height: 64 })
    expect(() => readPngDimensions(Buffer.from('not-a-png'))).toThrow(/PNG/)
  })

  it('validates explicit cues, untimed cues, and rejects malformed/overlapping/mixed cues', () => {
    const timed = validateSubtitleCuesInput([
      { start_sec: 0.2, end_sec: 1.5, zh: ' 你好世界 ', en: ' Hello world ' },
      { start_sec: 1.5, end_sec: 3.0, zh: '第二句', en: 'Second line' },
    ])
    expect(timed.timingSource).toBe('explicit_cues')
    expect(timed.cues).toHaveLength(2)

    const untimed = validateSubtitleCuesInput([
      { zh: '第一句', en: 'First line' },
      { zh: '第二句', en: 'Second line' },
    ])
    expect(untimed.timingSource).toBe('local_asr')
    expect(untimed.cues).toHaveLength(2)

    // Empty / invalid container
    expect(() => validateSubtitleCuesInput([])).toThrow(/cues/)
    expect(() => validateSubtitleCuesInput('bad')).toThrow(/cues/)
    expect(() => validateSubtitleCuesInput([null])).toThrow(/物件/)

    // Empty zh or en
    expect(() => validateSubtitleCuesInput([{ start_sec: 0, end_sec: 1, zh: '  ', en: 'Hi' }])).toThrow(/zh/)
    expect(() => validateSubtitleCuesInput([{ start_sec: 0, end_sec: 1, zh: '你好', en: '' }])).toThrow(/en/)

    // Negative / inverted / non-finite times
    expect(() => validateSubtitleCuesInput([{ start_sec: -0.1, end_sec: 1, zh: '甲', en: 'A' }])).toThrow(/start_sec/)
    expect(() => validateSubtitleCuesInput([{ start_sec: 1, end_sec: 1, zh: '甲', en: 'A' }])).toThrow(/end_sec/)
    expect(() => validateSubtitleCuesInput([{ start_sec: 2, end_sec: 1, zh: '甲', en: 'A' }])).toThrow(/end_sec/)
    expect(() => validateSubtitleCuesInput([{ start_sec: Number.POSITIVE_INFINITY, end_sec: 2, zh: '甲', en: 'A' }])).toThrow(/start_sec/)

    // Partial timestamp or mixed timed/untimed
    expect(() => validateSubtitleCuesInput([{ start_sec: 0, zh: '甲', en: 'A' }])).toThrow(/同時提供/)
    expect(() => validateSubtitleCuesInput([
      { start_sec: 0, end_sec: 1, zh: '甲', en: 'A' },
      { zh: '乙', en: 'B' },
    ])).toThrow(/必須一致/)

    // Overlapping or out-of-order cues
    expect(() => validateSubtitleCuesInput([
      { start_sec: 0, end_sec: 2.0, zh: '甲', en: 'A' },
      { start_sec: 1.5, end_sec: 3.0, zh: '乙', en: 'B' },
    ])).toThrow(/重疊|亂序/)

    // Duration binding: clamps minor overshoot, rejects cue starting past end
    const bound = bindTimedCuesToDuration(
      [{ start_sec: 0.5, end_sec: 3.4, zh: '甲', en: 'A' }],
      3.0,
    )
    expect(bound[0]).toEqual({ start_sec: 0.5, end_sec: 3.0, zh: '甲', en: 'A' })
    expect(() =>
      bindTimedCuesToDuration([{ start_sec: 3.5, end_sec: 4.5, zh: '甲', en: 'A' }], 3.0),
    ).toThrow(/超出影片長度/)
  })

  it('lays out Traditional Chinese strictly above English inside Reels safe zones and builds half-open overlay graph', () => {
    const sizes: Array<[number, number]> = [
      [720, 1280],
      [1080, 1920],
      [1280, 720],
    ]
    for (const [w, h] of sizes) {
      const typo = computeSubtitleTypography(w, h, 1)
      const zhSize = { width: Math.round(typo.maxTextWidth * 0.7), height: Math.round(typo.zhPointSize * 1.2) }
      const enSize = { width: Math.round(typo.maxTextWidth * 0.75), height: Math.round(typo.enPointSize * 1.2) }

      const lower = computeSubtitleCardPlacement(w, h, zhSize, enSize, 'lower', 1)
      const upper = computeSubtitleCardPlacement(w, h, zhSize, enSize, 'upper', 1)

      // Chinese strictly above English in both positions
      expect(lower.zh_box.y + lower.zh_box.height).toBeLessThan(lower.en_box.y)
      expect(upper.zh_box.y + upper.zh_box.height).toBeLessThan(upper.en_box.y)

      // Left/right margins preserved
      expect(lower.card_box.x).toBeGreaterThanOrEqual(typo.marginX)
      expect(w - (lower.card_box.x + lower.card_box.width)).toBeGreaterThanOrEqual(typo.marginX)

      // Reels bottom safe margin >= 18% (targets 20%) and sits below mid-frame face zone
      expect(lower.bottom_safe_margin_ratio).toBeGreaterThanOrEqual(0.18)
      expect(lower.card_box.y).toBeGreaterThan(h * 0.5)

      // Upper sits strictly higher than lower
      expect(upper.card_box.y).toBeLessThan(lower.card_box.y)
    }

    const graph = buildSubtitleOverlayFilterGraph([
      { x: 40, y: 800, start_sec: 0.2, end_sec: 1.5 },
      { x: 40, y: 800, start_sec: 1.5, end_sec: 2.8 },
    ])
    expect(graph).toBe(
      "[0:v][1:v]overlay=x=40:y=800:eof_action=repeat:enable='gte(t,0.200)*lt(t,1.500)'[v1];"
      + "[v1][2:v]overlay=x=40:y=800:eof_action=repeat:enable='gte(t,1.500)*lt(t,2.800)'[vout]",
    )
  })

  it('aligns untimed cues with ASR segments cleanly and never guesses when segments are missing', () => {
    const exact = alignCuesWithAsrSegments(
      [
        { zh: '第一句', en: 'First' },
        { zh: '第二句', en: 'Second' },
      ],
      [
        { start_sec: 0.1, end_sec: 1.2, text: 'a' },
        { start_sec: 1.4, end_sec: 2.5, text: 'b' },
      ],
      3.0,
    )
    expect(exact).toEqual([
      { start_sec: 0.1, end_sec: 1.2, zh: '第一句', en: 'First' },
      { start_sec: 1.4, end_sec: 2.5, zh: '第二句', en: 'Second' },
    ])

    const grouped = alignCuesWithAsrSegments(
      [
        { zh: '第一句', en: 'First' },
        { zh: '第二句', en: 'Second' },
      ],
      [
        { start_sec: 0.1, end_sec: 0.6, text: 'a' },
        { start_sec: 0.7, end_sec: 1.2, text: 'b' },
        { start_sec: 1.3, end_sec: 1.9, text: 'c' },
        { start_sec: 2.0, end_sec: 2.8, text: 'd' },
      ],
      3.0,
    )
    expect(grouped).toEqual([
      { start_sec: 0.1, end_sec: 1.2, zh: '第一句', en: 'First' },
      { start_sec: 1.3, end_sec: 2.8, zh: '第二句', en: 'Second' },
    ])

    expect(() =>
      alignCuesWithAsrSegments([{ zh: '第一句', en: 'First' }], [], 3.0),
    ).toThrow(/拒絕/)

    expect(() =>
      alignCuesWithAsrSegments(
        [
          { zh: '第一句', en: 'First' },
          { zh: '第二句', en: 'Second' },
        ],
        [{ start_sec: 0.1, end_sec: 1.2, text: 'only one' }],
        3.0,
      ),
    ).toThrow(/拒絕/)
  })
})

describe('burn-subtitles ffmpeg + ImageMagick integration', () => {
  let workDir = ''
  let srcVertical = ''
  let ffmpegReady = false
  let magickBin: string | null = null

  beforeAll(async () => {
    const [ff, mg] = await Promise.all([findFfmpegOk(), findMagickBin()])
    ffmpegReady = ff
    magickBin = mg
    if (!ffmpegReady || !magickBin) return

    workDir = await mkdtemp(join(tmpdir(), 'muse_burn_sub_test_'))
    srcVertical = join(workDir, 'src_9x16_3s.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x1e3a5f:size=540x960:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
      '-af', 'volume=0.25',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      srcVertical,
    ])
  }, 60_000)

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('burns bilingual subtitles onto 9:16 video preserving resolution/audio/source hash without invoking ASR', async (ctx) => {
    if (!ffmpegReady || !magickBin) {
      ctx.skip()
      return
    }
    const srcBefore = await fileDigest(srcVertical)
    const outPath = join(workDir, 'burned_lower.mp4')

    const prevAsrPy = process.env.MUSE_ASR_PYTHON
    process.env.MUSE_ASR_PYTHON = '/nonexistent/should-never-be-invoked-asr'
    try {
      const result = await burnSubtitles({
        inputPath: srcVertical,
        outputPath: outPath,
        cues: [
          { start_sec: 0.3, end_sec: 1.5, zh: '繁體中文 100% 測試！', en: 'Traditional Chinese 100% test!' },
          { start_sec: 1.5, end_sec: 2.7, zh: '中文在上、英文在下', en: 'Chinese above, English below' },
        ],
      })

      expect(result.tool).toBe('muse_burn_subtitles')
      expect(result.timing_source).toBe('explicit_cues')
      expect(result.position).toBe('lower')
      expect(result.resolution).toBe('540x960')
      expect(result.width).toBe(540)
      expect(result.height).toBe(960)
      expect(result.aspect_ratio).toBe('9:16')
      expect(result.preserved_original_audio).toBe(true)
      expect(result.audio_stream_copied).toBe(true)
      expect(result.audio_codec).toBe('aac')
      expect(result.bottom_safe_margin_ratio).toBeGreaterThanOrEqual(0.18)
      expect((await stat(result.font_path)).isFile()).toBe(true)
      expect(result.cues).toHaveLength(2)
      expect(result.asr_segments).toBeUndefined()

      for (const cue of result.cues) {
        expect(cue.zh_box.y + cue.zh_box.height).toBeLessThan(cue.en_box.y)
      }

      const outProbe = await probeMedia(outPath)
      expect(outProbe.width).toBe(540)
      expect(outProbe.height).toBe(960)
      expect(outProbe.hasAudio).toBe(true)
      expect(Math.abs(outProbe.videoDuration - result.source_probe.videoDuration)).toBeLessThan(0.05)
      expect(Math.abs(outProbe.audioDuration - result.source_probe.audioDuration)).toBeLessThan(0.05)

      // Verify BOTH top Chinese line and bottom English line rendered visibly inside their boxes
      const frameBefore = await extractFrameRgb24Full(outPath, 0.05)
      const frameDuring = await extractFrameRgb24Full(outPath, 0.80)
      const changedZh = countChangedPixelsInBox(frameBefore, frameDuring, 540, 960, result.cues[0]!.zh_box)
      const changedEn = countChangedPixelsInBox(frameBefore, frameDuring, 540, 960, result.cues[0]!.en_box)
      expect(changedZh).toBeGreaterThan(200)
      expect(changedEn).toBeGreaterThan(200)

      // Source video strictly untouched
      expect(await fileDigest(srcVertical)).toEqual(srcBefore)
    } finally {
      if (prevAsrPy === undefined) delete process.env.MUSE_ASR_PYTHON
      else process.env.MUSE_ASR_PYTHON = prevAsrPy
    }
  }, 60_000)

  it('refuses overwriting input_path (direct & symlink), guards existing output unless overwrite=true, and supports upper position', async (ctx) => {
    if (!ffmpegReady || !magickBin) {
      ctx.skip()
      return
    }
    const srcBefore = await fileDigest(srcVertical)
    const linkPath = join(workDir, 'src_link.mp4')
    await symlink(srcVertical, linkPath)

    await expect(
      burnSubtitles({
        inputPath: srcVertical,
        outputPath: srcVertical,
        cues: [{ start_sec: 0.2, end_sec: 1.2, zh: '測試', en: 'Test' }],
        overwrite: true,
      }),
    ).rejects.toThrow(/input_path/)

    await expect(
      burnSubtitles({
        inputPath: srcVertical,
        outputPath: linkPath,
        cues: [{ start_sec: 0.2, end_sec: 1.2, zh: '測試', en: 'Test' }],
        overwrite: true,
      }),
    ).rejects.toThrow(/input_path/)

    expect(await fileDigest(srcVertical)).toEqual(srcBefore)

    const existingOut = join(workDir, 'existing_sub.mp4')
    await writeFile(existingOut, 'keep-me', 'utf8')
    await expect(
      burnSubtitles({
        inputPath: srcVertical,
        outputPath: existingOut,
        cues: [{ start_sec: 0.2, end_sec: 1.2, zh: '測試', en: 'Test' }],
      }),
    ).rejects.toThrow(/overwrite=false/)
    expect(await readFile(existingOut, 'utf8')).toBe('keep-me')

    const lowerOut = join(workDir, 'pos_lower.mp4')
    const lowerRes = await burnSubtitles({
      inputPath: srcVertical,
      outputPath: lowerOut,
      cues: [{ start_sec: 0.2, end_sec: 1.2, zh: '下面位置', en: 'Lower position' }],
      position: 'lower',
    })
    const upperRes = await burnSubtitles({
      inputPath: srcVertical,
      outputPath: existingOut,
      cues: [{ start_sec: 0.2, end_sec: 1.2, zh: '上面位置', en: 'Upper position' }],
      position: 'upper',
      overwrite: true,
    })
    expect(upperRes.position).toBe('upper')
    expect(upperRes.cues[0]!.card_box.y).toBeLessThan(lowerRes.cues[0]!.card_box.y)
    expect((await stat(existingOut)).size).toBeGreaterThan(1000)
  }, 60_000)

  it('errors clearly on untimed cues when local ASR is unavailable, and succeeds with mock faster-whisper ASR', async (ctx) => {
    if (!ffmpegReady || !magickBin) {
      ctx.skip()
      return
    }
    const prevPy = process.env.MUSE_ASR_PYTHON
    const prevFwPy = process.env.FASTER_WHISPER_PYTHON
    const prevMusePy = process.env.MUSE_PYTHON
    const prevBin = process.env.MUSE_FASTER_WHISPER_BIN
    const prevPath = process.env.PATH

    process.env.MUSE_ASR_PYTHON = '/nonexistent/python'
    process.env.FASTER_WHISPER_PYTHON = '/nonexistent/python'
    process.env.MUSE_PYTHON = '/nonexistent/python'
    process.env.MUSE_FASTER_WHISPER_BIN = '/nonexistent/faster-whisper'
    try {
      await expect(
        burnSubtitles({
          inputPath: srcVertical,
          outputPath: join(workDir, 'asr_missing.mp4'),
          cues: [{ zh: '無時間軸', en: 'No timestamp' }],
        }),
      ).rejects.toThrow(/faster-whisper|靜靜估時間/)

      const wrapperPath = await setupMockFasterWhisperWrapper(join(workDir, 'mock_asr'))
      process.env.MUSE_ASR_PYTHON = wrapperPath
      const asrRes = await burnSubtitles({
        inputPath: srcVertical,
        outputPath: join(workDir, 'asr_ok.mp4'),
        cues: [
          { zh: '第一句對白', en: 'First dialogue' },
          { zh: '第二句對白', en: 'Second dialogue' },
        ],
        asrLanguage: 'ja',
      })
      expect(asrRes.timing_source).toBe('local_asr')
      expect(asrRes.asr_segments).toHaveLength(2)
      expect(asrRes.cues[0]!.start_sec).toBe(0.25)
      expect(asrRes.cues[0]!.end_sec).toBe(1.25)
      expect(asrRes.cues[1]!.start_sec).toBe(1.5)
      expect(asrRes.cues[1]!.end_sec).toBe(2.6)
      expect(asrRes.preserved_original_audio).toBe(true)
    } finally {
      if (prevPy === undefined) delete process.env.MUSE_ASR_PYTHON
      else process.env.MUSE_ASR_PYTHON = prevPy
      if (prevFwPy === undefined) delete process.env.FASTER_WHISPER_PYTHON
      else process.env.FASTER_WHISPER_PYTHON = prevFwPy
      if (prevMusePy === undefined) delete process.env.MUSE_PYTHON
      else process.env.MUSE_PYTHON = prevMusePy
      if (prevBin === undefined) delete process.env.MUSE_FASTER_WHISPER_BIN
      else process.env.MUSE_FASTER_WHISPER_BIN = prevBin
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  }, 60_000)
})
