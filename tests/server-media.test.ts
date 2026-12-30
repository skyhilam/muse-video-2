import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AUDIO_SAMPLE_RATE, parseMp4Buffer, SAMPLES_PER_24FPS_FRAME } from '#shared/utils/mp4-meta'
import {
  buildMetaUpstreamUrl,
  extractMetaSubpath,
  isAllowedMetaMethod,
  isAllowedMetaPath,
  isValidBearerAuthorization,
} from '../server/utils/meta-proxy'
import {
  extractAudioFromVideo,
  findFfmpegOk,
  getCookiesBrowserConfig,
  muteVideoMp4,
  muxAudioIntoVideo,
  muxVideoAudioCopy,
  NoAudioTrackError,
  normalizeAudioWav,
  normalizeVideoMp4,
  probeMedia,
  translateYtdlpErr,
} from '../server/utils/native-media'
import { API_CSP, assertSameOriginRequest, DOCUMENT_CSP } from '../server/utils/security'
import { isPublicIpAddress, validatePublicHttpsUrl } from '../server/utils/ssrf'
import {
  BodyTooLargeError,
  parseStrictContentLength,
  readBoundedFormData,
} from '../server/utils/stream-file'

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-loglevel', 'error', '-y', ...args], { shell: false, timeout: 120_000 }, (err, _out, stderr) => {
      if (err) reject(new Error(`ffmpeg fixture failed: ${stderr || err.message}`))
      else resolve()
    })
  })
}

/** Decode output MP4 audio track to raw 48kHz stereo signed 16-bit LE PCM samples. */
function decodeStereoPcm48k(filePath: string): Promise<Int16Array> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-loglevel', 'error', '-i', filePath, '-vn', '-f', 's16le', '-acodec', 'pcm_s16le', '-ar', String(AUDIO_SAMPLE_RATE), '-ac', '2', 'pipe:1'],
      { shell: false, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`PCM decode failed: ${stderr?.toString() || err.message}`))
          return
        }
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
        const alignedBytes = buf.byteLength - (buf.byteLength % 2)
        const copy = new Uint8Array(alignedBytes)
        copy.set(buf.subarray(0, alignedBytes))
        resolve(new Int16Array(copy.buffer))
      },
    )
  })
}

/** Compute normalized RMS amplitude [0..1] in `[startSec, endSec]` of stereo 48kHz Int16 PCM. */
function windowRms(pcm: Int16Array, startSec: number, endSec: number): number {
  const startFrame = Math.max(0, Math.floor(startSec * AUDIO_SAMPLE_RATE))
  const endFrame = Math.min(Math.floor(pcm.length / 2), Math.floor(endSec * AUDIO_SAMPLE_RATE))
  if (endFrame <= startFrame) return 0
  let sumSq = 0
  let count = 0
  for (let f = startFrame; f < endFrame; f += 1) {
    const l = pcm[f * 2]! / 32768
    const r = pcm[f * 2 + 1]! / 32768
    sumSq += l * l + r * r
    count += 2
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0
}

/** Compute peak absolute PCM sample amplitude [0..32768]. */
function maxAbsPcmSample(pcm: Int16Array): number {
  let peak = 0
  for (let i = 0; i < pcm.length; i += 1) {
    const abs = Math.abs(pcm[i]!)
    if (abs > peak) peak = abs
  }
  return peak
}

/** Assert strict Meta `muse-video-2.0` compliance on any transcoded MP4. */
async function assertMetaCompliantMp4(outPath: string) {
  const probed = await probeMedia(outPath)
  expect(probed.rFrameRate).toBe('24/1')
  expect(probed.avgFrameRate).toBe('24/1')
  expect(probed.hasAudio).toBe(true)
  expect(probed.audioSampleRate).toBe(AUDIO_SAMPLE_RATE)
  expect(probed.audioChannels).toBe(2)
  expect(Math.abs(probed.videoStart)).toBeLessThan(0.002)
  expect(Math.abs(probed.audioStart)).toBeLessThan(0.002)
  expect(Math.abs(probed.audioDuration - probed.videoDuration)).toBeLessThan(0.002)

  // Verify exact decoded PCM sample count matches `videoFrames * 2000`
  const pcm = await decodeStereoPcm48k(outPath)
  const decodedFramesPerChannel = pcm.length / 2
  const expectedSamples = probed.videoFrames * SAMPLES_PER_24FPS_FRAME
  expect(expectedSamples).toBeGreaterThan(0)
  // Allow at most 1 AAC frame (1024 samples ~= 21ms) decoder padding variance if any,
  // while asserting exact-length sample coverage (never short!).
  expect(decodedFramesPerChannel).toBeGreaterThanOrEqual(expectedSamples - 2)
  expect(Math.abs(decodedFramesPerChannel - expectedSamples)).toBeLessThanOrEqual(1024)

  // Cross-verify against pure-TS ISO-BMFF parser used in browser pre-flight checks
  const rawBytes = new Uint8Array(await readFile(outPath))
  const isoMeta = parseMp4Buffer(rawBytes)
  expect(isoMeta.hasFtyp).toBe(true)
  expect(isoMeta.fps).toBe(24)
  expect(isoMeta.hasAudio).toBe(true)
  expect(isoMeta.audioIncomplete).toBe(false)
  expect(isoMeta.rotated).toBe(false)

  return { probed, pcm, isoMeta }
}

describe('SSRF URL validator (`server/utils/ssrf.ts`)', () => {
  const fakePublicLookup = async () => [{ address: '93.184.216.34', family: 4 }]

  it('blocks empty, non-HTTPS, malformed, and userinfo URLs', async () => {
    const invalid = [
      '',
      '   ',
      'http://example.com/video.mp4',
      'http://127.0.0.1:8787/',
      'ftp://example.com/video.mp4',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@example.com/video.mp4',
      'https://user@example.com/video.mp4',
      'https://@example.com/video.mp4',
      'https://example.com/a b.mp4',
    ]
    for (const u of invalid) {
      const res = await validatePublicHttpsUrl(u, { lookup: fakePublicLookup })
      expect(res.ok, `Expected "${u}" to be blocked`).toBe(false)
    }
  })

  it('blocks loopback, private, link-local, metadata, multicast, reserved, unspecified, and IPv4-mapped IP literals', async () => {
    const blockedUrls = [
      'https://127.0.0.1/clip.mp4',
      'https://127.255.255.254/clip.mp4',
      'https://2130706433/clip.mp4', // decimal 127.0.0.1
      'https://0x7f000001/clip.mp4', // hex 127.0.0.1
      'https://0.0.0.0/clip.mp4',
      'https://10.0.0.1/clip.mp4',
      'https://100.64.0.1/clip.mp4', // CGNAT
      'https://169.254.169.254/latest/meta-data/',
      'https://172.16.0.1/clip.mp4',
      'https://172.31.255.255/clip.mp4',
      'https://192.168.1.1/clip.mp4',
      'https://192.0.2.1/clip.mp4',
      'https://198.18.0.1/clip.mp4',
      'https://224.0.0.1/clip.mp4',
      'https://240.0.0.1/clip.mp4',
      'https://255.255.255.255/clip.mp4',
      'https://[::1]/clip.mp4',
      'https://[::]/clip.mp4',
      'https://[::ffff:127.0.0.1]/clip.mp4',
      'https://[::ffff:169.254.169.254]/clip.mp4',
      'https://[::ffff:10.0.0.1]/clip.mp4',
      'https://[::ffff:8.8.8.8]/clip.mp4',
      'https://[fe80::1]/clip.mp4',
      'https://[fc00::1]/clip.mp4',
      'https://[fd12:3456:789a::1]/clip.mp4',
      'https://[ff02::1]/clip.mp4',
      'https://[2001:db8::1]/clip.mp4',
      'https://[2002:0a00:0001::1]/clip.mp4',
    ]
    for (const u of blockedUrls) {
      const res = await validatePublicHttpsUrl(u, { lookup: fakePublicLookup })
      expect(res.ok, `Expected "${u}" to be blocked`).toBe(false)
    }
  })

  it('blocks localhost, *.local, *.internal, and single-label internal hostnames', async () => {
    const blockedHosts = [
      'https://localhost/clip.mp4',
      'https://LOCALHOST./clip.mp4',
      'https://sub.localhost/clip.mp4',
      'https://nas.local/clip.mp4',
      'https://service.internal/clip.mp4',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://intranet/clip.mp4',
    ]
    for (const u of blockedHosts) {
      const res = await validatePublicHttpsUrl(u, { lookup: fakePublicLookup })
      expect(res.ok, `Expected "${u}" to be blocked`).toBe(false)
    }
  })

  it('blocks hostnames whose DNS records resolve to any private/loopback/link-local IP', async () => {
    const badResolutions = [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '10.1.2.3', family: 4 }],
      [{ address: '::1', family: 6 }],
      [{ address: '::ffff:127.0.0.1', family: 6 }],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
      [],
    ]
    for (const recs of badResolutions) {
      const res = await validatePublicHttpsUrl('https://evil-rebind.example.com/a.mp4', {
        lookup: async () => recs,
      })
      expect(res.ok).toBe(false)
    }
  })

  it('accepts strictly public HTTPS URLs and public IPv4/IPv6 addresses', async () => {
    expect(isPublicIpAddress('93.184.216.34')).toBe(true)
    expect(isPublicIpAddress('2606:4700:4700::1111')).toBe(true)
    expect(isPublicIpAddress('127.0.0.1')).toBe(false)
    expect(isPublicIpAddress('::ffff:127.0.0.1')).toBe(false)

    const r1 = await validatePublicHttpsUrl('https://93.184.216.34:443/clip.mp4')
    expect(r1.ok).toBe(true)
    expect(r1.url).toBe('https://93.184.216.34/clip.mp4')

    const r2 = await validatePublicHttpsUrl('https://[2606:4700:4700::1111]/clip.mp4')
    expect(r2.ok).toBe(true)
    expect(r2.url).toBe('https://[2606:4700:4700::1111]/clip.mp4')

    const r3 = await validatePublicHttpsUrl('https://CDN.EXAMPLE.COM:443/clip.mp4', {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ],
    })
    expect(r3.ok).toBe(true)
    expect(r3.url).toBe('https://cdn.example.com/clip.mp4')
  })
})

describe('Same-origin CSRF guard & bounded multipart parser (`server/utils/security.ts`, `stream-file.ts`)', () => {
  it('enforces same-origin checks while permitting same-origin browsers and headerless CLI requests', () => {
    expect(
      assertSameOriginRequest({
        headers: { origin: 'https://app.example.com', 'sec-fetch-site': 'same-origin' },
        origin: 'https://app.example.com',
      }),
    ).toBeNull()

    // CLI / curl requests without Origin or Sec-Fetch-Site
    expect(assertSameOriginRequest({ headers: {}, origin: 'http://127.0.0.1:8787' })).toBeNull()

    const crossSiteRes = assertSameOriginRequest({
      headers: { 'sec-fetch-site': 'cross-site' },
      origin: 'http://127.0.0.1:8787',
    })
    expect(crossSiteRes?.status).toBe(403)
    expect(crossSiteRes?.headers.get('content-security-policy')).toBe(API_CSP)

    const nullOriginRes = assertSameOriginRequest({
      headers: { origin: 'null' },
      origin: 'http://127.0.0.1:8787',
    })
    expect(nullOriginRes?.status).toBe(403)

    const mismatchRes = assertSameOriginRequest({
      headers: { origin: 'https://evil.example' },
      origin: 'http://127.0.0.1:8787',
    })
    expect(mismatchRes?.status).toBe(403)

    const malformedOriginRes = assertSameOriginRequest({
      headers: { origin: 'not-a-valid-origin' },
      origin: 'http://127.0.0.1:8787',
    })
    expect(malformedOriginRes?.status).toBe(403)

    expect(DOCUMENT_CSP).toContain('https://127.0.0.1:*')
    expect(DOCUMENT_CSP).toContain('https://localhost:*')
  })

  it('strictly validates Content-Length headers and rejects bounded multipart overflow with BodyTooLargeError', async () => {
    expect(parseStrictContentLength(undefined)).toEqual({ present: false })
    expect(parseStrictContentLength('0')).toEqual({ present: true, valid: true, bytes: 0 })
    expect(parseStrictContentLength('4096')).toEqual({ present: true, valid: true, bytes: 4096 })
    for (const bad of ['-1', '12.5', '0x10', '1e4', '100bytes', 'NaN', ' 12 34 ']) {
      expect(parseStrictContentLength(bad), `Expected "${bad}" invalid`).toEqual({
        present: true,
        valid: false,
      })
    }

    const fd = new FormData()
    fd.append('mode', 'replace')
    fd.append('video', new Blob([new Uint8Array(512).fill(7)], { type: 'video/mp4' }), 'clip.mp4')
    const wire = new Response(fd)
    const ct = wire.headers.get('content-type')!
    const rawBuf = new Uint8Array(await wire.arrayBuffer())

    const makeStream = (buf: Uint8Array, chunkSize: number) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < buf.byteLength; i += chunkSize) {
            controller.enqueue(buf.subarray(i, Math.min(buf.byteLength, i + chunkSize)))
          }
          controller.close()
        },
      })

    // Within limit: parses cleanly
    const parsed = await readBoundedFormData(makeStream(rawBuf, 128), ct, rawBuf.byteLength + 64)
    expect(parsed.get('mode')).toBe('replace')
    const vid = parsed.get('video')
    expect(vid instanceof Blob && vid.size === 512).toBe(true)

    // Over limit: aborts immediately with BodyTooLargeError
    await expect(readBoundedFormData(makeStream(rawBuf, 128), ct, 256)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    )
  })
})

describe('Meta API proxy path whitelist & auth (`server/utils/meta-proxy.ts`)', () => {
  it('allows only whitelisted /v1/* endpoints', () => {
    const allowed = [
      '/v1/models',
      '/v1/chat/completions',
      '/v1/images/generations',
      '/v1/images/edits',
      '/v1/files',
      '/v1/files/file_abc123-XYZ',
      '/v1/videos',
      '/v1/videos/vid_001-test',
      '/v1/videos/vid_001-test/content',
    ]
    for (const p of allowed) {
      expect(isAllowedMetaPath(p), `Expected ${p} to be allowed`).toBe(true)
      expect(buildMetaUpstreamUrl(p)).toBe(`https://api.meta.ai${p}`)
    }
  })

  it('rejects non-whitelisted endpoints, traversal, encoded slashes, and extra segments', () => {
    const rejected = [
      '',
      '/',
      '/v1/forbidden-endpoint',
      '/v2/models',
      '/v1/models/',
      '/v1/models/gpt-4',
      '/v1/images/edits/extra',
      '/v1/files/abc/content',
      '/v1/files/abc/delete',
      '/v1/videos/abc/content/extra',
      '/v1/videos/../models',
      '/v1/videos/%2e%2e/models',
      '/v1/files/abc%2fdef',
      '/v1/videos/bad.id',
      '//evil.example.com/v1/models',
    ]
    for (const p of rejected) {
      expect(isAllowedMetaPath(p), `Expected ${p} to be rejected`).toBe(false)
      expect(() => buildMetaUpstreamUrl(p)).toThrow()
    }
  })

  it('extracts subpath cleanly while preserving query handling and validating method/Bearer auth', () => {
    expect(extractMetaSubpath('/api/meta/v1/videos/vid_1/content?variant=mp4')).toBe(
      '/v1/videos/vid_1/content',
    )
    expect(extractMetaSubpath('/api/other/v1/models')).toBe('')
    expect(buildMetaUpstreamUrl('/v1/videos/vid_1/content', '?variant=mp4')).toBe(
      'https://api.meta.ai/v1/videos/vid_1/content?variant=mp4',
    )

    expect(isAllowedMetaMethod('GET')).toBe(true)
    expect(isAllowedMetaMethod('POST')).toBe(true)
    expect(isAllowedMetaMethod('OPTIONS')).toBe(true)
    expect(isAllowedMetaMethod('DELETE')).toBe(false)
    expect(isAllowedMetaMethod('PUT')).toBe(false)
    expect(isAllowedMetaMethod('PATCH')).toBe(false)

    expect(isValidBearerAuthorization('Bearer sk-meta-test_123')).toBe(true)
    expect(isValidBearerAuthorization('')).toBe(false)
    expect(isValidBearerAuthorization(undefined)).toBe(false)
    expect(isValidBearerAuthorization('Basic abc123')).toBe(false)
    expect(isValidBearerAuthorization('Bearer ')).toBe(false)
    expect(isValidBearerAuthorization('Bearer token with spaces')).toBe(false)
    expect(isValidBearerAuthorization('Bearer token\r\nX-Inject: 1')).toBe(false)
  })
})

describe('yt-dlp browser cookies config & error translation (`server/utils/native-media.ts`)', () => {
  it('accepts allowlisted browsers and safe profile names in getCookiesBrowserConfig', () => {
    const validBrowsers = ['chrome', 'safari', 'firefox', 'edge', 'brave', 'chromium', 'opera', 'vivaldi']
    for (const b of validBrowsers) {
      expect(getCookiesBrowserConfig(b)).toBe(b)
      expect(getCookiesBrowserConfig(`  ${b.toUpperCase()}  `)).toBe(b)
    }
    expect(getCookiesBrowserConfig('chrome:Profile 1')).toBe('chrome:Profile 1')
    expect(getCookiesBrowserConfig('Chrome:Default')).toBe('chrome:Default')
    expect(getCookiesBrowserConfig('firefox:default-release')).toBe('firefox:default-release')
    expect(getCookiesBrowserConfig('brave:Profile_2+work.01')).toBe('brave:Profile_2+work.01')
  })

  it('rejects unknown browsers, shell metacharacters, path traversal, and invalid profiles', () => {
    const invalid = [
      '',
      '   ',
      'ie',
      'curl',
      'chrome:',
      'chrome:   ',
      'chrome:.',
      'chrome:..',
      'chrome:../etc/passwd',
      'chrome:foo..bar',
      'chrome:/etc/passwd',
      'chrome:\\windows',
      'chrome;rm -rf /',
      'chrome && whoami',
      'chrome|cat /etc/passwd',
      'chrome:$(id)',
      'chrome:`id`',
      'chrome:Profile 1;echo pwn',
      'chrome:Profile\n1',
      `chrome:${'a'.repeat(65)}`,
    ]
    for (const raw of invalid) {
      expect(getCookiesBrowserConfig(raw), `Expected "${raw}" to be rejected`).toBeNull()
    }
  })

  it('unconditionally returns null for getCookiesBrowserConfig on Cloudflare Workers runtime', () => {
    const g = globalThis as { WebSocketPair?: unknown }
    const hadKey = 'WebSocketPair' in g
    const prev = g.WebSocketPair
    try {
      g.WebSocketPair = function FakeWebSocketPair() {}
      expect(getCookiesBrowserConfig('chrome')).toBeNull()
      expect(getCookiesBrowserConfig('chrome:Profile 1')).toBeNull()
    } finally {
      if (hadKey) g.WebSocketPair = prev
      else delete g.WebSocketPair
    }
  })

  it('translates common yt-dlp failure patterns to HK Traditional Chinese with opt-in cookies hint', () => {
    const loginNoCookies = translateYtdlpErr('ERROR: Sign in to confirm you are not a bot', false)
    expect(loginNoCookies).toContain('登入')
    expect(loginNoCookies).toContain('MUSE_YTDLP_COOKIES_FROM_BROWSER=chrome pnpm dev')

    const loginWithCookies = translateYtdlpErr('ERROR: login required to view this reel', true)
    expect(loginWithCookies).toContain('登入')
    expect(loginWithCookies).not.toContain('MUSE_YTDLP_COOKIES_FROM_BROWSER=chrome pnpm dev')

    expect(translateYtdlpErr('ERROR: captcha challenge required')).toContain('驗證')
    expect(translateYtdlpErr('ERROR: This video is private or unavailable')).toContain('私密')
    expect(translateYtdlpErr('line1\nERROR: network reset')).toContain('network reset')
    expect(translateYtdlpErr('')).toContain('未知錯誤')
  })
})

describe('Native FFmpeg transcoder 10-case compliance suite (`server/utils/native-media.ts`)', () => {
  let workDir = ''
  let ffmpegReady = false

  beforeAll(async () => {
    ffmpegReady = await findFfmpegOk()
    workDir = await mkdtemp(join(tmpdir(), 'muse_vitest_'))
  })

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('Case 1: VFR 480/19 (~25.26 fps) + short audio -> strict 24/1 CFR + exact full-clip 48kHz audio', async () => {
    expect(ffmpegReady).toBe(true)
    const inFile = join(workDir, 'c1_vfr_480_19.mp4')
    const outFile = join(workDir, 'c1_out.mp4')

    // Build synthetic 480/19 fps (~25.263 fps) clip with 4s audio on a 6s video
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=854x480:rate=480/19:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '96k',
      inFile,
    ])
    const srcProbe = await probeMedia(inFile)
    expect(srcProbe.avgFrameRate).toBe('480/19')

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.ratio).toBe('16:9')
    expect(meta.width).toBe(1280)
    expect(meta.height).toBe(720)
    expect(meta.audioFixed).toBe(true)
    expect(meta.sourceHasAudio).toBe(true)
    expect(meta.trimmed).toBe(false)

    const { pcm } = await assertMetaCompliantMp4(outFile)
    // Tone present during [0.2s, 3.7s] (ffmpeg sine mono->stereo RMS ~0.0625), silent pad during [4.3s, 5.8s]
    expect(windowRms(pcm, 0.2, 3.7)).toBeGreaterThan(0.04)
    expect(windowRms(pcm, 4.3, 5.8)).toBeLessThan(0.01)
  }, 60_000)

  it('Case 2: Video with no audio track -> synthesizes exact-length silent 48kHz stereo AAC', async () => {
    const inFile = join(workDir, 'c2_no_audio.mp4')
    const outFile = join(workDir, 'c2_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=5',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.audioFixed).toBe(true)
    expect(meta.sourceHasAudio).toBe(false)
    expect(meta.width).toBe(1280)
    expect(meta.height).toBe(720)

    const { probed, pcm } = await assertMetaCompliantMp4(outFile)
    expect(probed.videoFrames).toBe(120)
    expect(windowRms(pcm, 0.1, 4.9)).toBeLessThan(0.005)
  }, 60_000)

  it('Case 3: Short audio (6s video + 2.5s audio) -> pads tail silence to exact video duration', async () => {
    const inFile = join(workDir, 'c3_short_audio.mp4')
    const outFile = join(workDir, 'c3_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=2.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.audioFixed).toBe(true)

    const { probed, pcm } = await assertMetaCompliantMp4(outFile)
    expect(probed.videoFrames).toBe(144)
    expect(windowRms(pcm, 0.2, 2.2)).toBeGreaterThan(0.04)
    expect(windowRms(pcm, 2.8, 5.8)).toBeLessThan(0.01)
  }, 60_000)

  it('Case 4: Delayed audio (+1.5s offset) -> preserves lip-sync with leading & trailing silence', async () => {
    const inFile = join(workDir, 'c4_delayed_audio.mp4')
    const outFile = join(workDir, 'c4_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=6',
      '-itsoffset', '1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=2.5',
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.audioFixed).toBe(true)

    const { pcm } = await assertMetaCompliantMp4(outFile)
    expect(windowRms(pcm, 0.1, 1.3)).toBeLessThan(0.01)
    expect(windowRms(pcm, 1.7, 3.8)).toBeGreaterThan(0.04)
    expect(windowRms(pcm, 4.3, 5.8)).toBeLessThan(0.01)
  }, 60_000)

  it('Case 5: Delayed video (+1.5s offset) -> skips leading audio so lip-sync aligns with video t=0', async () => {
    const inFile = join(workDir, 'c5_delayed_video.mp4')
    const outFile = join(workDir, 'c5_out.mp4')

    // Audio starts at t=0: [0..2.5s] silence, [2.5..4.5s] 660Hz tone, [4.5..7.5s] silence.
    // Video starts at t=1.5s for 5s -> relative to video start, tone must sit at [1.0s..3.0s].
    await runFfmpeg([
      '-itsoffset', '1.5',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,2.5\\,4.5)\\,0.5*sin(2*PI*660*t)\\,0):s=48000:d=7.5',
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.trimmed).toBe(false)

    const { pcm } = await assertMetaCompliantMp4(outFile)
    expect(windowRms(pcm, 0.1, 0.8)).toBeLessThan(0.01)
    expect(windowRms(pcm, 1.2, 2.8)).toBeGreaterThan(0.1)
    expect(windowRms(pcm, 3.2, 4.8)).toBeLessThan(0.01)
  }, 60_000)

  it('Case 6: MPEG-TS with 1000s PTS offset -> resets both tracks to 0s and preserves lip-sync', async () => {
    const inFile = join(workDir, 'c6_mpegts_1000s.ts')
    const outFile = join(workDir, 'c6_out.mp4')

    // Tone sits at [1.5s..3.5s] inside a 5s MPEG-TS shifted by +1000s PTS
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=5',
      '-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,1.5\\,3.5)\\,0.5*sin(2*PI*500*t)\\,0):s=48000:d=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      '-output_ts_offset', '1000',
      '-f', 'mpegts',
      inFile,
    ])
    const srcProbe = await probeMedia(inFile)
    expect(srcProbe.videoStart).toBeGreaterThan(999)

    await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    const { pcm } = await assertMetaCompliantMp4(outFile)
    expect(windowRms(pcm, 0.1, 1.2)).toBeLessThan(0.01)
    expect(windowRms(pcm, 1.7, 3.3)).toBeGreaterThan(0.1)
    expect(windowRms(pcm, 3.8, 4.8)).toBeLessThan(0.01)
  }, 60_000)

  it('Case 7: Fractional 6.03s duration @ 29.97fps -> exact 24/1 CFR and matching audio duration', async () => {
    const inFile = join(workDir, 'c7_frac_6_03s.mp4')
    const outFile = join(workDir, 'c7_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30000/1001:duration=6.03',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=6.03',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      inFile,
    ])

    await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    const { probed } = await assertMetaCompliantMp4(outFile)
    expect(probed.videoDuration).toBeGreaterThan(5.95)
    expect(probed.videoDuration).toBeLessThan(6.15)
  }, 60_000)

  it('Case 8: 35s clip trimmed to 30s -> trimmed=true, exact 720 frames @ 24/1 fps and 30.000s audio', async () => {
    const inFile = join(workDir, 'c8_35s.mp4')
    const outFile = join(workDir, 'c8_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x112233:size=320x180:rate=30:duration=35',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=35',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '96k',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.trimmed).toBe(true)
    expect(meta.origDuration).toBeGreaterThan(34.5)
    expect(meta.duration).toBeGreaterThanOrEqual(29.95)
    expect(meta.duration).toBeLessThanOrEqual(30.05)

    const { probed } = await assertMetaCompliantMp4(outFile)
    expect(probed.videoFrames).toBe(720)
  }, 90_000)

  it('Case 9: WebM container (portrait 9:16 VP8 + Opus) -> compliant 720x1280 24/1 MP4', async () => {
    const inFile = join(workDir, 'c9_portrait.webm')
    const outFile = join(workDir, 'c9_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'smptebars=size=360x640:rate=25:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
      '-c:v', 'libvpx', '-b:v', '250k', '-deadline', 'realtime', '-cpu-used', '16',
      '-c:a', 'libopus', '-b:a', '64k',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.ratio).toBe('9:16')
    expect(meta.width).toBe(720)
    expect(meta.height).toBe(1280)

    await assertMetaCompliantMp4(outFile)
  }, 60_000)

  it('Case 10: Longer audio (6s video + 8s audio) -> trims audio cleanly to exact 6.000s video duration', async () => {
    const inFile = join(workDir, 'c10_longer_6v_8a.mp4')
    const outFile = join(workDir, 'c10_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30)
    expect(meta.audioFixed).toBe(false)
    expect(meta.trimmed).toBe(false)

    const { probed } = await assertMetaCompliantMp4(outFile)
    expect(probed.videoFrames).toBe(144)
    expect(Math.abs(probed.videoDuration - 6)).toBeLessThan(0.05)
  }, 60_000)

  it('Case 11: DASH video-only + companion audio -> merged full-clip soundtrack', async () => {
    const videoFile = join(workDir, 'c11_dash_video.mp4')
    const audioFile = join(workDir, 'c11_dash_audio.m4a')
    const muxedFile = join(workDir, 'c11_muxed.mp4')
    const outFile = join(workDir, 'c11_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=6',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-an',
      videoFile,
    ])
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=6',
      '-c:a', 'aac', '-b:a', '128k',
      audioFile,
    ])

    const videoProbe = await probeMedia(videoFile)
    expect(videoProbe.hasAudio).toBe(false)
    const audioProbe = await probeMedia(audioFile)
    expect(audioProbe.hasAudio).toBe(true)
    expect(audioProbe.width).toBe(0)

    await muxVideoAudioCopy(videoFile, audioFile, muxedFile)
    const muxedProbe = await probeMedia(muxedFile)
    expect(muxedProbe.hasAudio).toBe(true)
    expect(muxedProbe.width).toBeGreaterThan(0)

    const meta = await normalizeVideoMp4(videoFile, outFile, 'auto', 30, audioFile)
    expect(meta.audioMerged).toBe(true)
    expect(meta.audioFixed).toBe(false)
    expect(meta.sourceHasAudio).toBe(true)
    await assertMetaCompliantMp4(outFile)
  }, 60_000)

  it('extractAudioFromVideo extracts valid 44.1kHz stereo WAV from audible MP4 and rejects silent MP4', async () => {
    const audibleFile = join(workDir, 'ex_audible.mp4')
    const silentFile = join(workDir, 'ex_silent.mp4')
    const outWav = join(workDir, 'ex_out.wav')
    const outMp3 = join(workDir, 'ex_out.mp3')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x102030:size=320x180:rate=24:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      audibleFile,
    ])
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x102030:size=320x180:rate=24:duration=4',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      silentFile,
    ])

    const extracted = await extractAudioFromVideo(audibleFile, outWav, outMp3)
    expect(extracted.mime).toBe('audio/wav')
    expect(extracted.ext).toBe('.wav')
    expect(extracted.duration).toBeGreaterThan(3.8)
    const wavProbe = await probeMedia(outWav)
    expect(wavProbe.hasAudio).toBe(true)
    expect(wavProbe.audioSampleRate).toBe(44100)
    expect(wavProbe.audioChannels).toBe(2)

    await expect(
      extractAudioFromVideo(silentFile, join(workDir, 'ex_fail.wav'), join(workDir, 'ex_fail.mp3')),
    ).rejects.toMatchObject({
      name: 'NoAudioTrackError',
      code: 'no_audio_track',
    })
    await expect(
      extractAudioFromVideo(silentFile, join(workDir, 'ex_fail2.wav'), join(workDir, 'ex_fail2.mp3')),
    ).rejects.toBeInstanceOf(NoAudioTrackError)
  }, 60_000)

  it('normalizeVideoMp4 with muteAudio=true replaces loud audio with 100% silent 48kHz stereo track', async () => {
    const inFile = join(workDir, 'mute_src_loud.mp4')
    const outFile = join(workDir, 'mute_out_norm.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=854x480:rate=30:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      inFile,
    ])

    const meta = await normalizeVideoMp4(inFile, outFile, 'auto', 30, undefined, true)
    expect(meta.audioMuted).toBe(true)
    expect(meta.audioFixed).toBe(true)
    expect(meta.audioMerged).toBe(false)
    expect(meta.sourceHasAudio).toBe(true)

    const { probed, pcm } = await assertMetaCompliantMp4(outFile)
    expect(probed.videoFrames).toBe(120)
    expect(maxAbsPcmSample(pcm)).toBeLessThan(10)
  }, 60_000)

  it('muteVideoMp4 performs fast lossless -c:v copy mute on already-compliant MP4 and falls back for non-compliant input', async () => {
    const rawLoud = join(workDir, 'mute_fast_raw.mp4')
    const compliantLoud = join(workDir, 'mute_fast_compliant.mp4')
    const fastMuted = join(workDir, 'mute_fast_out.mp4')
    const fallbackMuted = join(workDir, 'mute_fallback_out.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      rawLoud,
    ])

    // First create an already-compliant 24/1 CFR 720p loud MP4
    const normMeta = await normalizeVideoMp4(rawLoud, compliantLoud, 'auto', 30, undefined, false)
    expect(normMeta.audioMuted).toBe(false)
    expect(normMeta.sourceHasAudio).toBe(true)
    const loudPcm = await decodeStereoPcm48k(compliantLoud)
    expect(maxAbsPcmSample(loudPcm)).toBeGreaterThan(1000)

    // Fast -c:v copy mute on compliant MP4
    const fastMeta = await muteVideoMp4(compliantLoud, fastMuted, 'auto', 30)
    expect(fastMeta.audioMuted).toBe(true)
    expect(fastMeta.audioFixed).toBe(true)
    expect(fastMeta.sourceHasAudio).toBe(true)
    expect(fastMeta.trimmed).toBe(false)
    const { probed: fastProbe, pcm: fastPcm } = await assertMetaCompliantMp4(fastMuted)
    expect(fastProbe.videoFrames).toBe(120)
    expect(maxAbsPcmSample(fastPcm)).toBeLessThan(10)

    // Fallback full mute on non-compliant 30fps 640x360 MP4
    const fbMeta = await muteVideoMp4(rawLoud, fallbackMuted, 'auto', 30)
    expect(fbMeta.audioMuted).toBe(true)
    expect(fbMeta.audioFixed).toBe(true)
    expect(fbMeta.sourceHasAudio).toBe(true)
    const { pcm: fbPcm } = await assertMetaCompliantMp4(fallbackMuted)
    expect(maxAbsPcmSample(fbPcm)).toBeLessThan(10)
  }, 60_000)

  it('muxAudioIntoVideo supports lossless replace, offsetSec, MP4 audio source, mix mode, and silent rejection', async () => {
    const silentVid = join(workDir, 'mux_silent_vid.mp4')
    const toneAudio = join(workDir, 'mux_tone_440.wav')
    const mp4WithAudio = join(workDir, 'mux_reel_source.mp4')
    const earlyToneVid = join(workDir, 'mux_early_tone_vid.mp4')
    const lateToneAudio = join(workDir, 'mux_late_tone_audio.wav')

    // Build compliant 5s silent 24/1 720p video
    const silentRaw = join(workDir, 'mux_silent_raw.mp4')
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x112233:size=1280x720:rate=24:duration=5',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-video_track_timescale', '24000',
      silentRaw,
    ])
    await normalizeVideoMp4(silentRaw, silentVid, 'auto', 30, undefined, true)

    // 5s 440Hz WAV audio
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
      '-ar', '48000', '-ac', '2',
      toneAudio,
    ])

    // 1. Replace mode: silent video + 440Hz WAV -> lossless video copy + full-clip 440Hz audio
    const replaceOut = join(workDir, 'mux_out_replace.mp4')
    const replaceMeta = await muxAudioIntoVideo(silentVid, toneAudio, replaceOut, { mode: 'replace' })
    expect(replaceMeta.mode).toBe('replace')
    expect(replaceMeta.videoCopied).toBe(true)
    expect(replaceMeta.offsetSec).toBe(0)
    const { probed: rProbe, pcm: rPcm } = await assertMetaCompliantMp4(replaceOut)
    expect(rProbe.videoFrames).toBe(120)
    expect(windowRms(rPcm, 0.2, 4.8)).toBeGreaterThan(0.04)

    // 2. Replace mode with offsetSec = +1.0 -> silence [0.1..0.85s], tone [1.2..4.7s]
    const offsetPosOut = join(workDir, 'mux_out_offset_pos.mp4')
    const offsetPosMeta = await muxAudioIntoVideo(silentVid, toneAudio, offsetPosOut, {
      mode: 'replace',
      offsetSec: 1.0,
    })
    expect(offsetPosMeta.offsetSec).toBe(1)
    const { pcm: posPcm } = await assertMetaCompliantMp4(offsetPosOut)
    expect(windowRms(posPcm, 0.1, 0.85)).toBeLessThan(0.01)
    expect(windowRms(posPcm, 1.2, 4.7)).toBeGreaterThan(0.04)

    // 2b. Replace mode with negative offsetSec = -1.5 (audio has tone only at [2.0..4.0s] -> shifted to [0.5..2.5s])
    const negSrcAudio = join(workDir, 'mux_neg_src.wav')
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,2.0\\,4.0)\\,0.5*sin(2*PI*550*t)\\,0):s=48000:d=5',
      '-ar', '48000', '-ac', '2',
      negSrcAudio,
    ])
    const offsetNegOut = join(workDir, 'mux_out_offset_neg.mp4')
    const offsetNegMeta = await muxAudioIntoVideo(silentVid, negSrcAudio, offsetNegOut, {
      mode: 'replace',
      offsetSec: -1.5,
    })
    expect(offsetNegMeta.offsetSec).toBe(-1.5)
    const { pcm: negPcm } = await assertMetaCompliantMp4(offsetNegOut)
    expect(windowRms(negPcm, 0.05, 0.35)).toBeLessThan(0.01)
    expect(windowRms(negPcm, 0.7, 2.3)).toBeGreaterThan(0.1)
    expect(windowRms(negPcm, 2.8, 4.8)).toBeLessThan(0.01)

    // 3. Replace mode using another MP4 video as audioSourcePath -> extracts & muxes its audio cleanly
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x441122:size=320x180:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      mp4WithAudio,
    ])
    const mp4SrcOut = join(workDir, 'mux_out_from_mp4.mp4')
    const mp4SrcMeta = await muxAudioIntoVideo(silentVid, mp4WithAudio, mp4SrcOut, { mode: 'replace' })
    expect(mp4SrcMeta.mode).toBe('replace')
    expect(mp4SrcMeta.videoCopied).toBe(true)
    const { pcm: mp4SrcPcm } = await assertMetaCompliantMp4(mp4SrcOut)
    expect(windowRms(mp4SrcPcm, 0.2, 4.8)).toBeGreaterThan(0.04)

    // 4. Mix mode: original video has 440Hz tone in [0.4..2.0s], added audio has 880Hz tone in [3.0..4.6s]
    // Verify exact gain parity (alimiter level=disabled -> no 1.0526x makeup boost and no 0.5x amix drop!)
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x223344:size=1280x720:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,0.4\\,2.0)\\,0.4*sin(2*PI*440*t)\\,0):s=48000:d=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-video_track_timescale', '24000',
      '-c:a', 'aac', '-b:a', '128k',
      earlyToneVid,
    ])
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,3.0\\,4.6)\\,0.4*sin(2*PI*880*t)\\,0):s=48000:d=5',
      '-ar', '48000', '-ac', '2',
      lateToneAudio,
    ])
    const origBaselineRms = windowRms(await decodeStereoPcm48k(earlyToneVid), 0.6, 1.8)
    const mixOut = join(workDir, 'mux_out_mix.mp4')
    const mixMeta = await muxAudioIntoVideo(earlyToneVid, lateToneAudio, mixOut, {
      mode: 'mix',
      audioGain: 0.8,
      originalGain: 0.6,
    })
    expect(mixMeta.mode).toBe('mix')
    expect(mixMeta.videoCopied).toBe(true)
    const { pcm: mixPcm } = await assertMetaCompliantMp4(mixOut)
    const mixedOrigRms = windowRms(mixPcm, 0.6, 1.8)
    const mixedAddRms = windowRms(mixPcm, 3.2, 4.4)
    expect(Math.abs(mixedOrigRms / origBaselineRms - 0.6)).toBeLessThan(0.03)
    expect(windowRms(mixPcm, 2.2, 2.8)).toBeLessThan(0.01) // silent gap between tones
    expect(Math.abs(mixedAddRms / origBaselineRms - 0.8)).toBeLessThan(0.03)

    // 5. VP8 WebM video in muxAudioIntoVideo -> re-encodes cleanly to H.264 MP4 with videoCopied=false
    const vp8Webm = join(workDir, 'mux_vp8_src.webm')
    const vp8Out = join(workDir, 'mux_vp8_out.mp4')
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x112233:size=320x180:rate=24:duration=4',
      '-c:v', 'libvpx', '-b:v', '200k', '-deadline', 'realtime', '-cpu-used', '16', '-an',
      vp8Webm,
    ])
    const vp8Meta = await muxAudioIntoVideo(vp8Webm, toneAudio, vp8Out, { mode: 'replace' })
    expect(vp8Meta.videoCopied).toBe(false)
    expect(vp8Meta.mode).toBe('replace')
    const vp8Probe = await probeMedia(vp8Out)
    expect(vp8Probe.videoCodec).toBe('h264')
    expect(vp8Probe.hasAudio).toBe(true)
    expect(Math.abs(vp8Probe.audioDuration - vp8Probe.videoDuration)).toBeLessThan(0.005)
    expect(windowRms(await decodeStereoPcm48k(vp8Out), 0.2, 3.8)).toBeGreaterThan(0.04)

    // 6. Silent audioSourcePath (video with no audio stream) -> throws NoAudioTrackError
    await expect(
      muxAudioIntoVideo(silentVid, silentRaw, join(workDir, 'mux_fail.mp4')),
    ).rejects.toMatchObject({
      name: 'NoAudioTrackError',
      code: 'no_audio_track',
    })
  }, 90_000)

  it('handles rotated 90-degree portrait video and borderline 721-frame (30.042s) clips strictly <= 30.000s', async () => {
    // (a) Rotated 90° video: raw 1280x720 with MP4 Display Matrix rotation=90° -> upright 720x1280 (9:16), rotation=0
    const rotRaw = join(workDir, 'rot90_raw.mp4')
    const rotIn = join(workDir, 'rot90_in.mp4')
    const rotOut = join(workDir, 'rot90_out.mp4')
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      rotRaw,
    ])
    await runFfmpeg([
      '-display_rotation:v:0', '90',
      '-i', rotRaw,
      '-c', 'copy',
      rotIn,
    ])
    const rotSrcProbe = await probeMedia(rotIn)
    expect(rotSrcProbe.width).toBe(720)
    expect(rotSrcProbe.height).toBe(1280)
    expect(rotSrcProbe.rotation % 180).toBe(90)

    const rotMeta = await normalizeVideoMp4(rotIn, rotOut, 'auto', 30)
    expect(rotMeta.ratio).toBe('9:16')
    expect(rotMeta.width).toBe(720)
    expect(rotMeta.height).toBe(1280)
    const { probed: rotOutProbe } = await assertMetaCompliantMp4(rotOut)
    expect(rotOutProbe.width).toBe(720)
    expect(rotOutProbe.height).toBe(1280)
    expect(rotOutProbe.rotation).toBe(0)

    // (b) 721-frame (30.041667s) 24/1 CFR 720p MP4 -> BOTH normalizeVideoMp4 AND muteVideoMp4 clamp to 720 frames (<= 30.000s)
    const clip721 = join(workDir, 'clip_721f.mp4')
    const norm721Out = join(workDir, 'clip_721f_norm.mp4')
    const mute721Out = join(workDir, 'clip_721f_mute.mp4')
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0x102030:size=1280x720:rate=24:duration=31',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=31',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-r', '24', '-fps_mode', 'cfr', '-video_track_timescale', '24000',
      '-frames:v', '721',
      '-c:a', 'aac', '-b:a', '96k', '-shortest',
      clip721,
    ])
    const probe721 = await probeMedia(clip721)
    expect(probe721.videoFrames).toBe(721)
    expect(probe721.videoDuration).toBeGreaterThan(30.03)

    await normalizeVideoMp4(clip721, norm721Out, 'auto', 30)
    const { probed: norm721Probe } = await assertMetaCompliantMp4(norm721Out)
    expect(norm721Probe.videoFrames).toBe(720)
    expect(norm721Probe.videoDuration).toBeLessThanOrEqual(30.001)

    const mute721Meta = await muteVideoMp4(clip721, mute721Out, 'auto', 30)
    expect(mute721Meta.audioMuted).toBe(true)
    const { probed: mute721Probe, pcm: mute721Pcm } = await assertMetaCompliantMp4(mute721Out)
    expect(mute721Probe.videoFrames).toBe(720)
    expect(mute721Probe.videoDuration).toBeLessThanOrEqual(30.001)
    expect(maxAbsPcmSample(mute721Pcm)).toBeLessThan(10)
  }, 120_000)

  it('normalizes audio to 44.1kHz stereo WAV via normalizeAudioWav', async () => {
    const inFile = join(workDir, 'audio_src.m4a')
    const outWav = join(workDir, 'audio_out.wav')
    const outMp3 = join(workDir, 'audio_out.mp3')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
      '-c:a', 'aac', '-b:a', '128k',
      inFile,
    ])

    const res = await normalizeAudioWav(inFile, outWav, outMp3)
    expect(res.mime).toBe('audio/wav')
    expect(res.ext).toBe('.wav')
    expect(res.duration).toBeGreaterThan(2.9)
    const probed = await probeMedia(outWav)
    expect(probed.audioSampleRate).toBe(44100)
    expect(probed.audioChannels).toBe(2)
  }, 30_000)
})
