import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ClipCompareWebResult } from '#shared/types/media'
import { handleCompareClipsRequest, MAX_COMPARE_BYTES } from '../server/utils/compare-clips-http'
import { findFfmpegOk } from '../server/utils/native-media'
import { API_CSP } from '../server/utils/security'

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolveFn, rejectFn) => {
    execFile('ffmpeg', ['-loglevel', 'error', '-y', ...args], { shell: false, timeout: 60_000 }, (err, _out, stderr) => {
      if (err) rejectFn(new Error(`ffmpeg fixture failed: ${stderr || err.message}`))
      else resolveFn()
    })
  })
}

async function makeMultipartRequest(
  fd: FormData,
  extraHeaders: Record<string, string> = {},
): Promise<Request> {
  const wire = new Response(fd)
  const contentType = wire.headers.get('content-type')!
  const bodyBuf = new Uint8Array(await wire.arrayBuffer())
  const headers = new Headers({
    'content-type': contentType,
    ...extraHeaders,
  })
  return new Request('https://muse.example.com/api/media/compare-clips', {
    method: 'POST',
    headers,
    body: bodyBuf,
  })
}

describe('POST /api/media/compare-clips (`server/utils/compare-clips-http.ts`)', () => {
  let workDir = ''
  let ffmpegReady = false
  let refBytes: Uint8Array<ArrayBuffer>
  let genCleanBytes: Uint8Array<ArrayBuffer>
  let genClippedBytes: Uint8Array<ArrayBuffer>

  beforeAll(async () => {
    ffmpegReady = await findFfmpegOk()
    workDir = await mkdtemp(join(tmpdir(), 'muse_cmp_api_test_'))

    const refPath = join(workDir, 'ref.mp4')
    const genAPath = join(workDir, 'gen_a.mp4')
    const genBPath = join(workDir, 'gen_b_clipped.mp4')

    // REF: 3s 24fps 360x640 with clean -18dB sine audio (0 clipping)
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x1e3a8a:size=360x640:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-r', '24', '-fps_mode', 'cfr', '-video_track_timescale', '24000',
      '-c:a', 'aac', '-b:a', '128k',
      refPath,
    ])

    // GEN A: 2s 24fps 360x640 with clean sine audio (shorter than REF to exercise END tiles)
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x065f46:size=360x640:rate=24:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-r', '24', '-fps_mode', 'cfr', '-video_track_timescale', '24000',
      '-c:a', 'aac', '-b:a', '128k',
      genAPath,
    ])

    // GEN B: 3s 24fps 360x640 with intentionally clipped PCM/audio (hard-clipped square-like wave)
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x92400e:size=360x640:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'aevalsrc=clip(4*sin(2*PI*440*t)\\,-1\\,1):s=48000:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-r', '24', '-fps_mode', 'cfr', '-video_track_timescale', '24000',
      '-c:a', 'aac', '-b:a', '128k',
      genBPath,
    ])

    const toArrayBufCopy = (buf: Buffer): Uint8Array<ArrayBuffer> => {
      const out = new Uint8Array(new ArrayBuffer(buf.byteLength))
      out.set(buf)
      return out
    }
    refBytes = toArrayBufCopy(await readFile(refPath))
    genCleanBytes = toArrayBufCopy(await readFile(genAPath))
    genClippedBytes = toArrayBufCopy(await readFile(genBPath))
  }, 60_000)

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('rejects CSRF (403), Cloudflare fallback (501), non-multipart (400), missing fields (400), bad intervalSec (400), and oversized uploads (413)', async () => {
    // 1. CSRF rejections (403)
    for (const badHeaders of [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      const res = await handleCompareClipsRequest(
        new Request('https://muse.example.com/api/media/compare-clips', {
          method: 'POST',
          headers: badHeaders,
        }),
      )
      expect(res.status).toBe(403)
      expect(res.headers.get('content-security-policy')).toBe(API_CSP)
    }

    // 2. Cloudflare runtime -> 501 use_browser_compare
    const cfRes = await handleCompareClipsRequest(
      new Request('https://muse.example.com/api/media/compare-clips', {
        method: 'POST',
        headers: { origin: 'https://muse.example.com' },
      }),
      { forceCloudflare: true },
    )
    expect(cfRes.status).toBe(501)
    const cfJson = (await cfRes.json()) as { code: string }
    expect(cfJson.code).toBe('use_browser_compare')

    // 3. Non-multipart Content-Type -> 400
    const nonMpRes = await handleCompareClipsRequest(
      new Request('https://muse.example.com/api/media/compare-clips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    expect(nonMpRes.status).toBe(400)

    // 4. Oversized Content-Length -> 413
    const hugeLenRes = await handleCompareClipsRequest(
      new Request('https://muse.example.com/api/media/compare-clips', {
        method: 'POST',
        headers: {
          'content-type': 'multipart/form-data; boundary=abc',
          'content-length': String(MAX_COMPARE_BYTES + 1024),
        },
        body: '--abc--',
      }),
    )
    expect(hugeLenRes.status).toBe(413)

    // 5. Missing reference / generated (or string path LFI attempt) -> 400
    const missingRefFd = new FormData()
    missingRefFd.append('generated', new Blob([genCleanBytes], { type: 'video/mp4' }), 'gen.mp4')
    expect((await handleCompareClipsRequest(await makeMultipartRequest(missingRefFd))).status).toBe(400)

    const missingGenFd = new FormData()
    missingGenFd.append('reference', new Blob([refBytes], { type: 'video/mp4' }), 'ref.mp4')
    expect((await handleCompareClipsRequest(await makeMultipartRequest(missingGenFd))).status).toBe(400)

    const lfiPathFd = new FormData()
    lfiPathFd.append('reference', '/etc/passwd')
    lfiPathFd.append('generated', '/etc/passwd')
    expect((await handleCompareClipsRequest(await makeMultipartRequest(lfiPathFd))).status).toBe(400)

    // 6. Invalid intervalSec (0.05, 99, abc) -> 400
    for (const badInterval of ['0.05', '99', 'abc', '-1']) {
      const fd = new FormData()
      fd.append('reference', new Blob([refBytes], { type: 'video/mp4' }), 'ref.mp4')
      fd.append('generated', new Blob([genCleanBytes], { type: 'video/mp4' }), 'gen.mp4')
      fd.append('intervalSec', badInterval)
      const res = await handleCompareClipsRequest(await makeMultipartRequest(fd))
      expect(res.status, `Expected 400 for intervalSec=${badInterval}`).toBe(400)
    }

    // 7. Chunked overflow exceeding maxBytes -> 413
    const overFd = new FormData()
    overFd.append('reference', new Blob([refBytes], { type: 'video/mp4' }), 'ref.mp4')
    overFd.append('generated', new Blob([genCleanBytes], { type: 'video/mp4' }), 'gen.mp4')
    const overRes = await handleCompareClipsRequest(await makeMultipartRequest(overFd), {
      maxBytes: 1024,
    })
    expect(overRes.status).toBe(413)
  })

  it('performs real FFmpeg 2-clip and 3-clip comparisons with valid JPEG data URL, audio metrics, zero temp path leakage, and full tmpDir cleanup', async () => {
    expect(ffmpegReady).toBe(true)

    const beforeTmpDirs = new Set(
      (await readdir(tmpdir())).filter((d) => d.startsWith('muse_cmp_web_')),
    )

    // --- 2-clip comparison ---
    const fd2 = new FormData()
    fd2.append('reference', new Blob([refBytes], { type: 'video/mp4' }), 'orig_reel.mp4')
    fd2.append('generated', new Blob([genCleanBytes], { type: 'video/mp4' }), 'take_01.mp4')
    fd2.append('intervalSec', '1')
    fd2.append('referenceLabel', '原片 Reel')
    fd2.append('generatedLabel', '鏡 01 成片')

    const res2 = await handleCompareClipsRequest(
      await makeMultipartRequest(fd2, { origin: 'https://muse.example.com' }),
    )
    expect(res2.status).toBe(200)
    expect(res2.headers.get('content-security-policy')).toBe(API_CSP)
    expect(res2.headers.get('cache-control')).toBe('no-store')

    const rawText2 = await res2.text()
    // STRICT SECURITY: zero server temp path leakage!
    expect(rawText2).not.toContain('muse_cmp_web_')
    expect(rawText2).not.toContain(tmpdir())
    expect(rawText2).not.toContain('contact_sheet_path')
    expect(rawText2).not.toContain('report_path')

    const json2 = JSON.parse(rawText2) as ClipCompareWebResult
    expect(json2.tool).toBe('muse_compare_clips')
    expect(json2.engine).toBe('native-ffmpeg')
    expect(json2.interval_sec).toBe(1)
    expect(json2.timestamps_sec).toEqual([0, 1, 2])
    expect(json2.clips).toHaveLength(2)
    expect(json2.clips[0]!.role).toBe('reference')
    expect(json2.clips[0]!.label).toBe('原片 Reel')
    expect(json2.clips[0]!.fps).toBe(24)
    expect(json2.clips[0]!.resolution).toBe('360x640')
    expect(json2.clips[0]!.has_audio).toBe(true)
    expect(json2.clips[0]!.audio?.mean_volume_db).not.toBeNull()
    expect(json2.clips[0]!.audio?.clipping_samples).toBe(0)
    expect(json2.clips[1]!.role).toBe('generated')
    expect(json2.clips[1]!.label).toBe('鏡 01 成片')
    expect(json2.clips[1]!.duration_sec).toBeLessThan(2.2)

    // Verify valid JPEG magic bytes (FF D8 FF) inside contact_sheet_data_url
    expect(json2.contact_sheet_data_url.startsWith('data:image/jpeg;base64,')).toBe(true)
    const jpeg2 = Buffer.from(json2.contact_sheet_data_url.slice('data:image/jpeg;base64,'.length), 'base64')
    expect(jpeg2.byteLength).toBeGreaterThan(2000)
    expect(jpeg2[0]).toBe(0xff)
    expect(jpeg2[1]).toBe(0xd8)
    expect(jpeg2[2]).toBe(0xff)

    // --- 3-clip comparison (with clipped audio on GEN B) ---
    const fd3 = new FormData()
    fd3.append('reference', new Blob([refBytes], { type: 'video/mp4' }), 'orig_reel.mp4')
    fd3.append('generated', new Blob([genCleanBytes], { type: 'video/mp4' }), 'take_01.mp4')
    fd3.append('generatedB', new Blob([genClippedBytes], { type: 'video/mp4' }), 'take_02_loud.mp4')
    fd3.append('intervalSec', '1')
    fd3.append('generatedBLabel', '../../evil/take_02_loud.mp4')

    const res3 = await handleCompareClipsRequest(await makeMultipartRequest(fd3))
    expect(res3.status).toBe(200)
    const rawText3 = await res3.text()
    expect(rawText3).not.toContain('muse_cmp_web_')
    expect(rawText3).not.toContain(tmpdir())

    const json3 = JSON.parse(rawText3) as ClipCompareWebResult
    expect(json3.tool).toBe('muse_compare_clips')
    expect(json3.engine).toBe('native-ffmpeg')
    expect(json3.clips).toHaveLength(3)
    expect(json3.clips[2]!.role).toBe('generated_b')
    expect(json3.clips[2]!.label).not.toContain('..')
    expect(json3.clips[2]!.label).not.toContain('/')
    expect(json3.clips[2]!.audio?.clipping_samples).toBeGreaterThan(0)
    const jpeg3 = Buffer.from(json3.contact_sheet_data_url.slice('data:image/jpeg;base64,'.length), 'base64')
    expect(jpeg3[0]).toBe(0xff)
    expect(jpeg3[1]).toBe(0xd8)
    expect(jpeg3[2]).toBe(0xff)

    // Verify ZERO leaked temp directories
    const afterTmpDirs = (await readdir(tmpdir())).filter(
      (d) => d.startsWith('muse_cmp_web_') && !beforeTmpDirs.has(d),
    )
    expect(afterTmpDirs).toEqual([])
  }, 60_000)
})
