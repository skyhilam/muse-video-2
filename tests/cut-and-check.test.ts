import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  compareExpectedJapaneseLines,
  cutAndCheckVideo,
  PY_FASTER_WHISPER_SCRIPT,
} from '../server/utils/cut-and-check'
import { findFfmpegOk } from '../server/utils/native-media'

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
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveFn) => {
    execFile(
      bin,
      args,
      { shell: false, timeout: 30_000, encoding: 'utf8', env },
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

async function setupMockFasterWhisperLib(baseDir: string): Promise<{
  mockPyLib: string
  wrapperPath: string
  usedNumpyShim: boolean
}> {
  const mockPyLib = join(baseDir, 'mock_pylib')
  await mkdir(mockPyLib, { recursive: true })

  const numpyProbe = await execCmd('python3', ['-c', 'import numpy'])
  const usedNumpyShim = numpyProbe.code !== 0

  if (usedNumpyShim) {
    const numpyShim = [
      'import struct',
      '',
      'class float32(float):',
      '    pass',
      '',
      'class ndarray:',
      '    def __init__(self, values, dtype="float32"):',
      '        self._values = list(values)',
      '        self.dtype = "float32" if (dtype is float32 or dtype == "float32") else str(dtype)',
      '        self.ndim = 1',
      '        self.shape = (len(self._values),)',
      '',
      '    def __len__(self):',
      '        return len(self._values)',
      '',
      '    def __iter__(self):',
      '        return iter(self._values)',
      '',
      '    def __getitem__(self, idx):',
      '        return self._values[idx]',
      '',
      '    def astype(self, dt):',
      '        if dt is float32 or dt == "float32":',
      '            return ndarray([float(v) for v in self._values], "float32")',
      '        raise ValueError(f"Unsupported dtype in shim: {dt!r}")',
      '',
      '    def __truediv__(self, other):',
      '        denom = float(other)',
      '        return ndarray([v / denom for v in self._values], self.dtype)',
      '',
      '    def min(self):',
      '        return min(self._values)',
      '',
      '    def max(self):',
      '        return max(self._values)',
      '',
      '    def tolist(self):',
      '        return list(self._values)',
      '',
      'def frombuffer(raw, dtype="<i2"):',
      '    if dtype != "<i2":',
      '        raise ValueError(f"Unsupported dtype in shim: {dtype!r}")',
      '    if len(raw) % 2 != 0:',
      '        raise ValueError("buffer size must be a multiple of element size")',
      '    count = len(raw) // 2',
      '    values = struct.unpack(f"<{count}h", raw) if count else ()',
      '    return ndarray(values, "int16")',
      '',
    ].join('\n')
    await writeFile(join(mockPyLib, 'numpy.py'), numpyShim, 'utf8')
  }

  const fakeFasterWhisper = [
    'import json, os',
    'from types import SimpleNamespace',
    'import numpy as np',
    '',
    'class WhisperModel:',
    '    def __init__(self, model_name, device="cpu", compute_type="int8"):',
    '        self.model_name = model_name',
    '        self.device = device',
    '        self.compute_type = compute_type',
    '',
    '    def transcribe(self, audio, language=None, vad_filter=None):',
    '        assert not isinstance(audio, (str, bytes)), "must pass numpy array, not file path"',
    '        assert isinstance(audio, np.ndarray), f"expected numpy.ndarray, got {type(audio)}"',
    '        assert str(audio.dtype) == "float32", f"expected float32 dtype, got {audio.dtype}"',
    '        assert audio.ndim == 1, f"expected 1D array, got ndim={audio.ndim}"',
    '        assert isinstance(language, str) and bool(language), f"expected language string, got {language!r}"',
    '        assert vad_filter is False, f"expected vad_filter=False, got {vad_filter!r}"',
    '        inspect_path = os.environ.get("MOCK_ASR_INSPECT_PATH")',
    '        if inspect_path:',
    '            payload = {',
    '                "model_name": self.model_name,',
    '                "device": self.device,',
    '                "compute_type": self.compute_type,',
    '                "language": language,',
    '                "vad_filter": vad_filter,',
    '                "audio_is_str": isinstance(audio, str),',
    '                "audio_dtype": str(audio.dtype),',
    '                "audio_ndim": int(audio.ndim),',
    '                "audio_len": int(len(audio)),',
    '                "audio_min": float(audio.min()) if len(audio) > 0 else 0.0,',
    '                "audio_max": float(audio.max()) if len(audio) > 0 else 0.0,',
    '                "first_samples": [float(x) for x in audio[:4]],',
    '            }',
    '            with open(inspect_path, "w", encoding="utf-8") as fh:',
    '                json.dump(payload, fh)',
    '        segs = [',
    '            SimpleNamespace(start=0.0, end=1.8, text=" こんにちは、世界！ "),',
    '            SimpleNamespace(start=2.0, end=3.4, text=" また会いましょう "),',
    '        ]',
    '        return segs, {}',
    '',
  ].join('\n')
  await writeFile(join(mockPyLib, 'faster_whisper.py'), fakeFasterWhisper, 'utf8')

  const wrapperPath = join(baseDir, 'python_asr_wrapper.sh')
  const wrapper = [
    '#!/bin/sh',
    `PYTHONPATH=${shSingleQuote(mockPyLib)}\${PYTHONPATH:+:$PYTHONPATH} exec python3 "$@"`,
    '',
  ].join('\n')
  await writeFile(wrapperPath, wrapper, 'utf8')
  await chmod(wrapperPath, 0o755)

  return { mockPyLib, wrapperPath, usedNumpyShim }
}

function assertValidJpeg(buf: Buffer): void {
  expect(buf.length).toBeGreaterThan(100)
  expect(buf[0]).toBe(0xff)
  expect(buf[1]).toBe(0xd8)
  expect(buf[2]).toBe(0xff)
}

describe('cut-and-check (`cutAndCheckVideo`)', () => {
  let workDir = ''
  let src12s = ''
  let srcFadeout = ''

  beforeAll(async () => {
    const ffmpegOk = await findFfmpegOk()
    expect(ffmpegOk).toBe(true)

    workDir = await mkdtemp(join(tmpdir(), 'muse_cut_check_test_'))
    src12s = join(workDir, 'src_12s_24fps.mp4')
    srcFadeout = join(workDir, 'src_6s_fadeout.mp4')

    // 12s 24fps 480x640 (non-720p) clip with steady 440Hz sine audio
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=480x640:rate=24:duration=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
      '-af', 'volume=0.25',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      src12s,
    ])

    // 6s 24fps clip with video fade-out to pure black from 3.0s to 4.0s
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0xc0c0c0:size=480x640:rate=24:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
      '-vf', 'fade=t=out:st=3.0:d=1.0',
      '-af', 'volume=0.25',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      srcFadeout,
    ])
  }, 60_000)

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('performs default 10.8s hard cut preserving resolution/fps, extracts all frames + contact sheet, keeps visual checks unverified, and writes report', async () => {
    const srcBefore = await fileDigest(src12s)
    const outDir = join(workDir, 'default_cut_out')

    const result = await cutAndCheckVideo({
      inputPath: src12s,
      outputDir: outDir,
    })

    expect(result.tool).toBe('muse_cut_and_check')
    expect(result.input_path).toBe(src12s)
    expect(result.output_dir).toBe(outDir)
    expect(dirname(result.output_path)).toBe(outDir)
    expect(result.output_path.split('/').pop()).toMatch(/^tool-.*\.mp4$/)
    expect(result.requested_cut_end_sec).toBe(10.8)
    expect(result.fade_applied).toBe(false)
    expect(result.fade_note).toContain('fade')

    // Resolution and fps preserved (NOT normalized to 720p)
    expect(result.source_probe.width).toBe(480)
    expect(result.source_probe.height).toBe(640)
    expect(result.output_probe.width).toBe(480)
    expect(result.output_probe.height).toBe(640)
    expect(result.output_probe.rFrameRate).toBe('24/1')
    expect(result.output_probe.hasAudio).toBe(true)

    // Actual 24fps cut near 10.8s (259 or 260 frames)
    expect(result.video_duration_sec).toBeGreaterThanOrEqual(10.7)
    expect(result.video_duration_sec).toBeLessThanOrEqual(10.9)
    expect(result.audio_duration_sec).not.toBeNull()
    expect(result.audio_duration_sec!).toBeGreaterThanOrEqual(10.7)
    expect(result.audio_duration_sec!).toBeLessThanOrEqual(10.9)
    expect(result.frame_count).toBeGreaterThanOrEqual(258)
    expect(result.frame_count).toBeLessThanOrEqual(261)

    // Checks structure: visual checks MUST be unverified; quantitative check (c) passes
    const byId = new Map(result.checks.map(c => [c.id, c]))
    expect(byId.get('lace_peel_translucent')?.status).toBe('unverified')
    expect(byId.get('lace_peel_translucent')?.automated).toBe(false)
    expect(byId.get('butterfly_eye_mouth_occlusion')?.status).toBe('unverified')
    expect(byId.get('butterfly_eye_mouth_occlusion')?.automated).toBe(false)
    expect(byId.get('costume_continuity')?.status).toBe('unverified')
    expect(byId.get('costume_continuity')?.automated).toBe(false)

    const hardCutCheck = byId.get('hard_cut_no_fade_no_bgm')
    expect(hardCutCheck?.automated).toBe(true)
    expect(hardCutCheck?.status).toBe('pass')
    expect(hardCutCheck?.metrics).toBeDefined()
    expect(hardCutCheck?.timestamps.length).toBeGreaterThanOrEqual(2)
    expect(hardCutCheck?.evidence_paths).toContain(result.contact_sheet_path)

    expect(result.check_summary).toEqual({ pass: 1, fail: 0, unverified: 3 })

    // All required checkpoints + pre_cut + post_cut_source exist with timestamps in filenames
    const requiredCheckpoints = [0.0, 0.8, 1.5, 2.4, 2.8, 3.2, 5.0, 5.6, 6.5, 8.0, 8.2]
    for (const ts of requiredCheckpoints) {
      const hit = result.frames.find(f => f.tag === 'checkpoint' && Math.abs(f.timestamp_sec - ts) < 0.002)
      expect(hit, `Expected checkpoint frame at ${ts}s`).toBeDefined()
      expect(hit!.path).toContain(ts.toFixed(3).padStart(6, '0'))
      assertValidJpeg(await readFile(hit!.path))
    }
    const preCut = result.frames.find(f => f.tag === 'pre_cut')
    const postCut = result.frames.find(f => f.tag === 'post_cut_source')
    expect(preCut).toBeDefined()
    expect(postCut).toBeDefined()
    expect(preCut!.path).toContain('pre_cut')
    expect(postCut!.path).toContain('post_cut_src')
    assertValidJpeg(await readFile(preCut!.path))
    assertValidJpeg(await readFile(postCut!.path))

    // Contact sheet and JSON report match result
    assertValidJpeg(await readFile(result.contact_sheet_path))
    const reportRaw = await readFile(result.report_path, 'utf8')
    expect(JSON.parse(reportRaw)).toEqual(result)

    // No faster-whisper installed in test env -> unavailable (does NOT fail tool)
    expect(result.asr.status).toBe('unavailable')
    expect(result.asr.language).toBe('ja')

    // Source file strictly untouched
    const srcAfter = await fileDigest(src12s)
    expect(srcAfter).toEqual(srcBefore)
  }, 90_000)

  it('refuses overwriting input_path (direct & symlink) even when overwrite=true, and respects overwrite=false for existing outputs', async () => {
    const srcBefore = await fileDigest(src12s)
    const linkPath = join(workDir, 'src_symlink.mp4')
    await symlink(src12s, linkPath)

    // Direct input_path rejection (overwrite=true)
    await expect(
      cutAndCheckVideo({
        inputPath: src12s,
        outputPath: src12s,
        outputDir: join(workDir, 'guard_direct'),
        cutEndSec: 2,
        runAsr: false,
        overwrite: true,
      }),
    ).rejects.toThrow(/input_path/)

    // Symlink pointing to input_path rejection (overwrite=true)
    await expect(
      cutAndCheckVideo({
        inputPath: src12s,
        outputPath: linkPath,
        outputDir: join(workDir, 'guard_symlink'),
        cutEndSec: 2,
        runAsr: false,
        overwrite: true,
      }),
    ).rejects.toThrow(/input_path/)

    expect(await fileDigest(src12s)).toEqual(srcBefore)

    // Existing output_path refused when overwrite=false (default)
    const existingOut = join(workDir, 'existing_out.mp4')
    await writeFile(existingOut, 'sentinel-content', 'utf8')
    const existingBefore = await readFile(existingOut, 'utf8')

    await expect(
      cutAndCheckVideo({
        inputPath: src12s,
        outputPath: existingOut,
        outputDir: join(workDir, 'guard_existing'),
        cutEndSec: 2,
        runAsr: false,
      }),
    ).rejects.toThrow(/overwrite=false/)
    expect(await readFile(existingOut, 'utf8')).toBe(existingBefore)

    // Succeeds when overwrite=true and runAsr=false yields skipped
    const overwritten = await cutAndCheckVideo({
      inputPath: src12s,
      outputPath: existingOut,
      outputDir: join(workDir, 'guard_overwrite_ok'),
      cutEndSec: 2,
      runAsr: false,
      overwrite: true,
    })
    expect(overwritten.output_path).toBe(existingOut)
    expect(overwritten.asr.status).toBe('skipped')
    expect((await stat(existingOut)).size).toBeGreaterThan(1000)
  }, 60_000)

  it('flags hard_cut_no_fade_no_bgm as fail when tail video fades to black', async () => {
    const result = await cutAndCheckVideo({
      inputPath: srcFadeout,
      outputDir: join(workDir, 'fadeout_out'),
      cutEndSec: 4.0,
      runAsr: false,
    })

    const hardCutCheck = result.checks.find(c => c.id === 'hard_cut_no_fade_no_bgm')
    expect(hardCutCheck?.status).toBe('fail')
    expect(hardCutCheck?.metrics?.video_tail_status).toBe('fail')
    expect(result.checks.find(c => c.id === 'lace_peel_translucent')?.status).toBe('unverified')
    expect(result.checks.find(c => c.id === 'butterfly_eye_mouth_occlusion')?.status).toBe('unverified')
    expect(result.checks.find(c => c.id === 'costume_continuity')?.status).toBe('unverified')
  }, 60_000)

  it('compares expected Japanese lines accurately and supports MUSE_ASR_PYTHON shim', async () => {
    const unitMatches = compareExpectedJapaneseLines(
      ['こんにちは世界', '存在しない台詞'],
      [
        { start_sec: 0, end_sec: 1.5, text: 'こんにちは、世界！' },
        { start_sec: 1.6, end_sec: 3.0, text: 'また会いましょう' },
      ],
      'こんにちは、世界！ また会いましょう',
    )
    expect(unitMatches).toHaveLength(2)
    expect(unitMatches[0]!.matched).toBe(true)
    expect(unitMatches[0]!.similarity).toBe(1)
    expect(unitMatches[0]!.matched_segments).toHaveLength(1)
    expect(unitMatches[1]!.matched).toBe(false)

    const mockPyPath = join(workDir, 'mock_python_asr.sh')
    const mockScript = [
      '#!/bin/sh',
      'case "$2" in',
      '  *"import faster_whisper"*) echo "OK"; exit 0 ;;',
      '  *) printf \'%s\\n\' \'{"model":"mock-small","segments":[{"start_sec":0.0,"end_sec":1.8,"text":"こんにちは、世界！"},{"start_sec":2.0,"end_sec":3.4,"text":"また会いましょう"}]}\'; exit 0 ;;',
      'esac',
      '',
    ].join('\n')
    await writeFile(mockPyPath, mockScript, 'utf8')
    await chmod(mockPyPath, 0o755)

    const prevEnv = process.env.MUSE_ASR_PYTHON
    process.env.MUSE_ASR_PYTHON = mockPyPath
    try {
      const result = await cutAndCheckVideo({
        inputPath: src12s,
        outputDir: join(workDir, 'asr_mock_out'),
        cutEndSec: 2.5,
        runAsr: true,
        expectedLines: ['こんにちは世界', '全く違うセリフ'],
      })
      expect(result.asr.status).toBe('ok')
      expect(result.asr.language).toBe('ja')
      expect(result.asr.model).toBe('mock-small')
      expect(result.asr.segments).toHaveLength(2)
      expect(result.asr.expected_comparison).not.toBeNull()
      expect(result.asr.expected_comparison![0]!.matched).toBe(true)
      expect(result.asr.expected_comparison![1]!.matched).toBe(false)
    } finally {
      if (prevEnv === undefined) delete process.env.MUSE_ASR_PYTHON
      else process.env.MUSE_ASR_PYTHON = prevEnv
    }
  }, 60_000)

  it('decodes 16kHz mono PCM WAV with wave+numpy, passes float32 array to transcribe, and honors MUSE_FASTER_WHISPER_MODEL', async () => {
    const mockDir = join(workDir, 'mock_fw_e2e')
    const { wrapperPath } = await setupMockFasterWhisperLib(mockDir)
    const inspectPath = join(mockDir, 'inspect.json')

    const prevPy = process.env.MUSE_ASR_PYTHON
    const prevModel = process.env.MUSE_FASTER_WHISPER_MODEL
    const prevInspect = process.env.MOCK_ASR_INSPECT_PATH
    process.env.MUSE_ASR_PYTHON = wrapperPath
    process.env.MUSE_FASTER_WHISPER_MODEL = 'large-v3-turbo'
    process.env.MOCK_ASR_INSPECT_PATH = inspectPath

    try {
      const result = await cutAndCheckVideo({
        inputPath: src12s,
        outputDir: join(workDir, 'asr_py_array_out'),
        cutEndSec: 2.5,
        runAsr: true,
        expectedLines: ['こんにちは世界', '全く違うセリフ'],
      })

      expect(result.asr.status).toBe('ok')
      expect(result.asr.language).toBe('ja')
      expect(result.asr.model).toBe('large-v3-turbo')
      expect(result.asr.segments).toEqual([
        { start_sec: 0, end_sec: 1.8, text: 'こんにちは、世界！' },
        { start_sec: 2, end_sec: 3.4, text: 'また会いましょう' },
      ])
      expect(result.asr.expected_comparison).not.toBeNull()
      expect(result.asr.expected_comparison![0]!.matched).toBe(true)
      expect(result.asr.expected_comparison![1]!.matched).toBe(false)

      const inspect = JSON.parse(await readFile(inspectPath, 'utf8')) as {
        model_name: string
        device: string
        compute_type: string
        language: string
        vad_filter: boolean
        audio_is_str: boolean
        audio_dtype: string
        audio_ndim: number
        audio_len: number
        audio_min: number
        audio_max: number
      }
      expect(inspect.audio_is_str).toBe(false)
      expect(inspect.audio_dtype).toBe('float32')
      expect(inspect.audio_ndim).toBe(1)
      expect(inspect.audio_len).toBeGreaterThanOrEqual(32000)
      expect(inspect.audio_len).toBeLessThanOrEqual(48000)
      expect(inspect.audio_min).toBeGreaterThanOrEqual(-1.0)
      expect(inspect.audio_max).toBeLessThanOrEqual(1.0)
      expect(inspect.audio_max - inspect.audio_min).toBeGreaterThan(0.05)
      expect(inspect.language).toBe('ja')
      expect(inspect.vad_filter).toBe(false)
      expect(inspect.model_name).toBe('large-v3-turbo')
      expect(inspect.device).toBe('cpu')
      expect(inspect.compute_type).toBe('int8')
    } finally {
      if (prevPy === undefined) delete process.env.MUSE_ASR_PYTHON
      else process.env.MUSE_ASR_PYTHON = prevPy
      if (prevModel === undefined) delete process.env.MUSE_FASTER_WHISPER_MODEL
      else process.env.MUSE_FASTER_WHISPER_MODEL = prevModel
      if (prevInspect === undefined) delete process.env.MOCK_ASR_INSPECT_PATH
      else process.env.MOCK_ASR_INSPECT_PATH = prevInspect
    }
  }, 60_000)

  it('scales 16-bit PCM WAV samples to [-1, 1] and rejects non-16-bit PCM WAV formats clearly', async () => {
    const unitDir = join(workDir, 'mock_fw_unit')
    const { wrapperPath } = await setupMockFasterWhisperLib(unitDir)

    const wav16 = join(unitDir, 'pcm16.wav')
    const wav8 = join(unitDir, 'pcm8.wav')
    const wav24 = join(unitDir, 'pcm24.wav')
    const wavF32 = join(unitDir, 'pcm_f32.wav')

    const genRes = await execCmd('python3', [
      '-c',
      [
        'import struct, sys, wave',
        'p16, p8, p24 = sys.argv[1:4]',
        'with wave.open(p16, "wb") as wf:',
        '    wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(16000)',
        '    wf.writeframes(struct.pack("<4h", -32768, 0, 16384, 32767))',
        'with wave.open(p8, "wb") as wf:',
        '    wf.setnchannels(1); wf.setsampwidth(1); wf.setframerate(16000)',
        '    wf.writeframes(bytes([128, 128, 128, 128]))',
        'with wave.open(p24, "wb") as wf:',
        '    wf.setnchannels(1); wf.setsampwidth(3); wf.setframerate(16000)',
        '    wf.writeframes(b"\\x00\\x00\\x00" * 4)',
      ].join('\n'),
      wav16,
      wav8,
      wav24,
    ])
    expect(genRes.code).toBe(0)

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=0.2',
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_f32le', '-f', 'wav',
      wavF32,
    ])

    const okInspect = join(unitDir, 'inspect_16.json')
    const okRes = await execCmd(
      wrapperPath,
      ['-c', PY_FASTER_WHISPER_SCRIPT, wav16, 'ja', 'small'],
      { ...process.env, PYTHONIOENCODING: 'utf-8', MOCK_ASR_INSPECT_PATH: okInspect },
    )
    expect(okRes.code).toBe(0)
    const parsedOk = JSON.parse(okRes.stdout.trim()) as {
      model: string
      segments: Array<{ start_sec: number; end_sec: number; text: string }>
    }
    expect(parsedOk.model).toBe('small')
    expect(parsedOk.segments).toHaveLength(2)

    const inspect16 = JSON.parse(await readFile(okInspect, 'utf8')) as { first_samples: number[] }
    expect(inspect16.first_samples).toHaveLength(4)
    expect(inspect16.first_samples[0]).toBeCloseTo(-1.0, 5)
    expect(inspect16.first_samples[1]).toBeCloseTo(0.0, 5)
    expect(inspect16.first_samples[2]).toBeCloseTo(0.5, 5)
    expect(inspect16.first_samples[3]).toBeCloseTo(32767 / 32768, 5)

    const bad8Inspect = join(unitDir, 'inspect_8.json')
    const bad8Res = await execCmd(
      wrapperPath,
      ['-c', PY_FASTER_WHISPER_SCRIPT, wav8, 'ja', 'small'],
      { ...process.env, PYTHONIOENCODING: 'utf-8', MOCK_ASR_INSPECT_PATH: bad8Inspect },
    )
    expect(bad8Res.code).not.toBe(0)
    expect(bad8Res.stderr).toMatch(/16-bit PCM/i)
    expect(bad8Res.stderr).toMatch(/sampwidth=1/i)
    await expect(stat(bad8Inspect)).rejects.toThrow()

    const bad24Inspect = join(unitDir, 'inspect_24.json')
    const bad24Res = await execCmd(
      wrapperPath,
      ['-c', PY_FASTER_WHISPER_SCRIPT, wav24, 'ja', 'small'],
      { ...process.env, PYTHONIOENCODING: 'utf-8', MOCK_ASR_INSPECT_PATH: bad24Inspect },
    )
    expect(bad24Res.code).not.toBe(0)
    expect(bad24Res.stderr).toMatch(/16-bit PCM/i)
    expect(bad24Res.stderr).toMatch(/sampwidth=3/i)
    await expect(stat(bad24Inspect)).rejects.toThrow()

    const badF32Inspect = join(unitDir, 'inspect_f32.json')
    const badF32Res = await execCmd(
      wrapperPath,
      ['-c', PY_FASTER_WHISPER_SCRIPT, wavF32, 'ja', 'small'],
      { ...process.env, PYTHONIOENCODING: 'utf-8', MOCK_ASR_INSPECT_PATH: badF32Inspect },
    )
    expect(badF32Res.code).not.toBe(0)
    expect(badF32Res.stderr).toMatch(/16-bit PCM/i)
    await expect(stat(badF32Inspect)).rejects.toThrow()
  }, 60_000)

  it('retains longer ASR error notes up to 1200 chars and preserves traceback tail when truncated', async () => {
    const errPyPath = join(workDir, 'mock_python_asr_err.sh')
    const mockScript = [
      '#!/bin/sh',
      'case "$2" in',
      '  *"import faster_whisper"*) echo "OK"; exit 0 ;;',
      '  *)',
      '    if [ "$MOCK_ERR_MODE" = "long1800" ]; then',
      '      python3 -c \'import sys; sys.stderr.write("Traceback (most recent call last):\\n" + ("  File \\"x.py\\", line 1\\n" * 65) + "TypeError: ROOT_CAUSE_TAIL_MARKER\\n")\'',
      '    else',
      '      python3 -c \'import sys; sys.stderr.write("E" * 680 + " ERR700_END_MARKER")\'',
      '    fi',
      '    exit 1',
      '    ;;',
      'esac',
      '',
    ].join('\n')
    await writeFile(errPyPath, mockScript, 'utf8')
    await chmod(errPyPath, 0o755)

    const prevPy = process.env.MUSE_ASR_PYTHON
    const prevMode = process.env.MOCK_ERR_MODE
    process.env.MUSE_ASR_PYTHON = errPyPath

    try {
      process.env.MOCK_ERR_MODE = 'mid700'
      const res700 = await cutAndCheckVideo({
        inputPath: src12s,
        outputDir: join(workDir, 'asr_err_700'),
        cutEndSec: 1.5,
        runAsr: true,
      })
      expect(res700.asr.status).toBe('error')
      expect(res700.asr.note).toContain('ERR700_END_MARKER')
      expect(res700.asr.note).not.toContain('...[truncated]...')

      process.env.MOCK_ERR_MODE = 'long1800'
      const res1800 = await cutAndCheckVideo({
        inputPath: src12s,
        outputDir: join(workDir, 'asr_err_1800'),
        cutEndSec: 1.5,
        runAsr: true,
      })
      expect(res1800.asr.status).toBe('error')
      expect(res1800.asr.note).toContain('...[truncated]...')
      expect(res1800.asr.note).toContain('ROOT_CAUSE_TAIL_MARKER')
      const prefix = 'faster-whisper 執行失敗：'
      expect(res1800.asr.note.startsWith(prefix)).toBe(true)
      expect(res1800.asr.note.slice(prefix.length).length).toBeLessThanOrEqual(1200)
    } finally {
      if (prevPy === undefined) delete process.env.MUSE_ASR_PYTHON
      else process.env.MUSE_ASR_PYTHON = prevPy
      if (prevMode === undefined) delete process.env.MOCK_ERR_MODE
      else process.env.MOCK_ERR_MODE = prevMode
    }
  }, 60_000)
})
