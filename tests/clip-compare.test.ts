import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compareClips } from '../server/utils/clip-compare'
import { findFfmpegOk } from '../server/utils/native-media'

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolveFn, rejectFn) => {
    execFile('ffmpeg', ['-loglevel', 'error', '-y', ...args], { shell: false, timeout: 60_000 }, (err, _out, stderr) => {
      if (err) rejectFn(new Error(`ffmpeg fixture failed: ${stderr || err.message}`))
      else resolveFn()
    })
  })
}

async function fileDigest(path: string): Promise<{ sha256: string; size: number }> {
  const [buf, st] = await Promise.all([readFile(path), stat(path)])
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    size: st.size,
  }
}

function assertValidJpeg(buf: Buffer): void {
  expect(buf.length).toBeGreaterThan(100)
  expect(buf[0]).toBe(0xff)
  expect(buf[1]).toBe(0xd8)
  expect(buf[2]).toBe(0xff)
}

describe('clip-compare (`compareClips`)', () => {
  let workDir = ''
  let clip5sNormal = ''
  let clip3sClipped = ''
  let clip2sSilent = ''
  let defaultOutDirs: string[] = []

  beforeAll(async () => {
    const ffmpegOk = await findFfmpegOk()
    expect(ffmpegOk).toBe(true)

    workDir = await mkdtemp(join(tmpdir(), 'muse_clip_compare_test_'))
    clip5sNormal = join(workDir, 'ref_5s_normal.mp4')
    clip3sClipped = join(workDir, 'gen_3s_clipped.mp4')
    clip2sSilent = join(workDir, 'gen_b_2s_no_audio.mp4')

    // 5s portrait clip with normal non-clipping sine audio (-12 dBFS peak)
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x2d5a88:size=360x640:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
      '-af', 'volume=0.25',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      clip5sNormal,
    ])

    // 3s portrait clip with heavily clipped audio (hard-pushed past 0 dBFS into pcm/aac)
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x88442d:size=360x640:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
      '-af', 'volume=8.0,aformat=sample_fmts=s16',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      clip3sClipped,
    ])

    // 2s portrait video-only clip (no audio stream)
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x2d884e:size=360x640:rate=24:duration=2',
      '-an',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      clip2sSilent,
    ])
  }, 60_000)

  afterAll(async () => {
    for (const dir of defaultOutDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('compares 2 clips with default output dir and returns compact JSON with no base64 blobs', async () => {
    const result = await compareClips({
      referencePath: clip5sNormal,
      generatedPath: clip3sClipped,
    })
    defaultOutDirs.push(dirname(result.contact_sheet_path))

    expect(result.tool).toBe('muse_compare_clips')
    expect(result.interval_sec).toBe(1)
    expect(result.clips).toHaveLength(2)
    expect(result.clips.map((c) => c.role)).toEqual(['reference', 'generated'])
    expect(result.timestamps_sec[0]).toBe(0)
    expect(result.timestamps_sec.slice(0, 5)).toEqual([0, 1, 2, 3, 4])
    expect(result.timestamps_sec.length).toBeGreaterThanOrEqual(5)
    expect(result.timestamps_sec.length).toBeLessThanOrEqual(6)

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('data:image')
    expect(serialized).not.toContain(';base64,')

    const [sheetBuf, reportRaw] = await Promise.all([
      readFile(result.contact_sheet_path),
      readFile(result.report_path, 'utf8'),
    ])
    assertValidJpeg(sheetBuf)
    expect(JSON.parse(reportRaw)).toEqual(result)
    expect(typeof result.person_count.automated).toBe('boolean')
    expect(result.person_count.note.length).toBeGreaterThan(0)
  }, 60_000)

  it('compares 3 clips with differing durations, custom interval_sec & output_dir, accurate audio metrics, and leaves inputs untouched', async () => {
    const before = await Promise.all([
      fileDigest(clip5sNormal),
      fileDigest(clip3sClipped),
      fileDigest(clip2sSilent),
    ])

    const customOutDir = join(workDir, 'custom_out_3clip')
    const result = await compareClips({
      referencePath: clip5sNormal,
      generatedPath: clip3sClipped,
      generatedBPath: clip2sSilent,
      intervalSec: 0.5,
      outputDir: customOutDir,
    })

    expect(dirname(result.contact_sheet_path)).toBe(customOutDir)
    expect(dirname(result.report_path)).toBe(customOutDir)
    expect(result.interval_sec).toBe(0.5)
    expect(result.timestamps_sec[0]).toBe(0)
    for (let i = 1; i < result.timestamps_sec.length; i += 1) {
      expect(result.timestamps_sec[i]! - result.timestamps_sec[i - 1]!).toBeCloseTo(0.5, 5)
    }
    expect(result.timestamps_sec.length).toBeGreaterThanOrEqual(10)
    expect(result.timestamps_sec.length).toBeLessThanOrEqual(11)

    expect(result.clips).toHaveLength(3)
    const [ref, genA, genB] = result.clips
    expect(ref!.role).toBe('reference')
    expect(genA!.role).toBe('generated')
    expect(genB!.role).toBe('generated_b')

    expect(ref!.duration_sec).toBeCloseTo(5, 0)
    expect(genA!.duration_sec).toBeCloseTo(3, 0)
    expect(genB!.duration_sec).toBeCloseTo(2, 0)
    for (const clip of result.clips) {
      expect(clip.width).toBe(360)
      expect(clip.height).toBe(640)
      expect(clip.resolution).toBe('360x640')
      expect(clip.fps).toBeCloseTo(24, 0)
    }

    // Normal audio: finite dB values and zero clipping
    expect(ref!.has_audio).toBe(true)
    expect(ref!.audio).not.toBeNull()
    expect(Number.isFinite(ref!.audio!.mean_volume_db)).toBe(true)
    expect(Number.isFinite(ref!.audio!.peak_volume_db)).toBe(true)
    expect(ref!.audio!.clipping_samples).toBe(0)

    // Clipped audio: finite dB values and positive clipping_samples
    expect(genA!.has_audio).toBe(true)
    expect(genA!.audio).not.toBeNull()
    expect(Number.isFinite(genA!.audio!.mean_volume_db)).toBe(true)
    expect(Number.isFinite(genA!.audio!.peak_volume_db)).toBe(true)
    expect(genA!.audio!.clipping_samples).toBeGreaterThan(0)

    // Video-only clip: no audio
    expect(genB!.has_audio).toBe(false)
    expect(genB!.audio).toBeNull()

    const [sheetBuf, reportRaw] = await Promise.all([
      readFile(result.contact_sheet_path),
      readFile(result.report_path, 'utf8'),
    ])
    assertValidJpeg(sheetBuf)
    expect(JSON.parse(reportRaw)).toEqual(result)
    expect(JSON.stringify(result)).not.toContain('data:image')
    expect(JSON.stringify(result)).not.toContain(';base64,')

    const after = await Promise.all([
      fileDigest(clip5sNormal),
      fileDigest(clip3sClipped),
      fileDigest(clip2sSilent),
    ])
    expect(after).toEqual(before)
  }, 60_000)

  it('rejects missing/nonexistent input paths and invalid interval_sec values', async () => {
    const missing = join(workDir, 'does_not_exist.mp4')
    await expect(
      compareClips({ referencePath: missing, generatedPath: clip3sClipped }),
    ).rejects.toThrow()
    await expect(
      compareClips({ referencePath: clip5sNormal, generatedPath: missing }),
    ).rejects.toThrow()
    await expect(
      compareClips({
        referencePath: clip5sNormal,
        generatedPath: clip3sClipped,
        generatedBPath: missing,
      }),
    ).rejects.toThrow()
    await expect(
      compareClips({ referencePath: '', generatedPath: clip3sClipped }),
    ).rejects.toThrow()

    for (const badInterval of [0.05, 100, Number.NaN]) {
      await expect(
        compareClips({
          referencePath: clip5sNormal,
          generatedPath: clip3sClipped,
          intervalSec: badInterval,
        }),
      ).rejects.toThrow()
    }
  })
})
