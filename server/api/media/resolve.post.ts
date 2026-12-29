import type { MediaKind } from '#shared/types/media'
import { inspectMediaUrl } from '#shared/utils/mp4-meta'
import {
  downloadUrlMedia,
  findFfmpegOk,
  findYtdlpCmd,
  MediaValidationError,
  normalizeAudioWav,
  normalizeVideoMp4,
} from '../../utils/native-media'
import {
  isCloudflareRuntime,
  loadNodeFsPromises,
  loadNodeOs,
  loadNodePath,
} from '../../utils/runtime'
import { applyApiSecurityHeaders, assertSameOriginRequest } from '../../utils/security'
import { validatePublicHttpsUrl } from '../../utils/ssrf'
import {
  BodyTooLargeError,
  createFileCleanupStream,
  parseStrictContentLength,
  readBoundedBytes,
} from '../../utils/stream-file'

const MAX_DIRECT_FETCH_BYTES = 150 * 1024 * 1024
const MAX_REDIRECTS = 3

interface ResolveBody {
  url?: unknown
  audioUrl?: unknown
  kind?: unknown
  ratio?: unknown
  maxSec?: unknown
  muteAudio?: unknown
}

function jsonResponse(status: number, payload: Record<string, unknown>): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  applyApiSecurityHeaders(headers)
  return new Response(JSON.stringify(payload), { status, headers })
}

function looksLikeHtmlChunk(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.byteLength, 64)
  let head = ''
  for (let i = 0; i < len; i += 1) {
    head += String.fromCharCode(bytes[i]!)
  }
  return /^\s*(?:<!doctype\s+html|<html|<head|<body|<\?xml)/i.test(head)
}

function sanitizeDirectFilename(urlStr: string, kind: MediaKind): string {
  try {
    const pathname = new URL(urlStr).pathname
    const base = pathname.split('/').pop() || ''
    const clean = base.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)
    if (clean && clean !== '.' && clean !== '..') return clean
  } catch {
    // ignore
  }
  return kind === 'audio' ? 'resolved.audio' : 'resolved.mp4'
}

async function fetchDirectPublicMedia(
  startUrl: string,
  kind: MediaKind,
): Promise<Response> {
  let currentUrl = startUrl
  let upstreamRes: Response | null = null

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
    })

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      await res.body?.cancel().catch(() => {})
      if (!loc) {
        return jsonResponse(422, { error: '遠端連結回傳無效的重導向標頭。' })
      }
      if (hop === MAX_REDIRECTS) {
        return jsonResponse(422, { error: '網址重導向次數過多（上限 3 次）。' })
      }
      let nextUrl: string
      try {
        nextUrl = new URL(loc, currentUrl).toString()
      } catch {
        return jsonResponse(400, { error: '安全攔截：重導向網址格式無效。' })
      }
      const nextCheck = await validatePublicHttpsUrl(nextUrl)
      if (!nextCheck.ok || !nextCheck.url) {
        return jsonResponse(400, {
          error: nextCheck.error || '安全攔截：拒絕重導向至非公開位址。',
        })
      }
      currentUrl = nextCheck.url
      continue
    }

    upstreamRes = res
    break
  }

  if (!upstreamRes) {
    return jsonResponse(422, { error: '無法取得遠端媒體內容。' })
  }

  if (!upstreamRes.ok) {
    await upstreamRes.body?.cancel().catch(() => {})
    return jsonResponse(422, {
      error: `遠端伺服器回傳錯誤（HTTP ${upstreamRes.status}）。`,
    })
  }

  const contentType = upstreamRes.headers.get('content-type') || ''
  if (/^\s*(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) {
    await upstreamRes.body?.cancel().catch(() => {})
    return jsonResponse(422, {
      error: '連結回傳 HTML 網頁而非媒體檔案，請先下載 .mp4 後改選本機檔案，或改用直接媒體連結。',
    })
  }

  const contentLengthRaw = upstreamRes.headers.get('content-length')
  const parsedUpstreamLen = parseStrictContentLength(contentLengthRaw)
  if (parsedUpstreamLen.present) {
    if (!parsedUpstreamLen.valid) {
      await upstreamRes.body?.cancel().catch(() => {})
      return jsonResponse(422, { error: '遠端伺服器回傳無效的檔案大小標頭。' })
    }
    if (parsedUpstreamLen.bytes > MAX_DIRECT_FETCH_BYTES) {
      await upstreamRes.body?.cancel().catch(() => {})
      return jsonResponse(413, { error: '遠端媒體檔案超過 150 MiB 安全上限。' })
    }
  }

  if (!upstreamRes.body) {
    return jsonResponse(422, { error: '遠端伺服器未回傳媒體內容。' })
  }

  // Peek first non-empty chunk to catch HTML disguised with non-HTML Content-Type
  const reader = upstreamRes.body.getReader()
  let firstChunk: Uint8Array | null = null
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        firstChunk = value
        break
      }
    }
  } catch {
    reader.releaseLock()
    return jsonResponse(422, { error: '讀取遠端媒體串流失敗。' })
  }

  if (!firstChunk) {
    reader.releaseLock()
    return jsonResponse(422, { error: '遠端伺服器回傳空檔案。' })
  }
  if (firstChunk.byteLength > MAX_DIRECT_FETCH_BYTES) {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
    return jsonResponse(413, { error: '遠端媒體檔案超過 150 MiB 安全上限。' })
  }
  if (looksLikeHtmlChunk(firstChunk)) {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
    return jsonResponse(422, {
      error: '連結內容為 HTML 網頁而非媒體檔案，請先下載 .mp4 後改選本機檔案。',
    })
  }

  let sentFirst = false
  let totalBytes = 0
  const boundedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!sentFirst) {
          sentFirst = true
          totalBytes += firstChunk!.byteLength
          controller.enqueue(firstChunk!)
          return
        }
        const { done, value } = await reader.read()
        if (done) {
          reader.releaseLock()
          controller.close()
          return
        }
        if (!value || value.byteLength === 0) return
        totalBytes += value.byteLength
        if (totalBytes > MAX_DIRECT_FETCH_BYTES) {
          await reader.cancel().catch(() => {})
          reader.releaseLock()
          controller.error(new Error('遠端媒體檔案超過 150 MiB 安全上限。'))
          return
        }
        controller.enqueue(value)
      } catch (err) {
        reader.releaseLock()
        controller.error(err)
      }
    },
    async cancel() {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    },
  })

  const outHeaders = new Headers({
    'Content-Type': contentType || (kind === 'audio' ? 'application/octet-stream' : 'video/mp4'),
    'Content-Disposition': `attachment; filename="${sanitizeDirectFilename(currentUrl, kind)}"`,
    'X-Media-Needs-Transcode': '1',
    'X-Transcode-Engine': 'direct-passthrough',
  })
  if (parsedUpstreamLen.present && parsedUpstreamLen.valid) {
    outHeaders.set('Content-Length', String(parsedUpstreamLen.bytes))
  }
  applyApiSecurityHeaders(outHeaders)

  return new Response(boundedStream, { status: 200, headers: outHeaders })
}

const MAX_RESOLVE_JSON_BYTES = 16 * 1024

export default defineEventHandler(async (event) => {
  const csrfErr = assertSameOriginRequest(event)
  if (csrfErr) return csrfErr

  const reqContentType = String(getHeader(event, 'content-type') || '').trim().toLowerCase()
  if (!reqContentType.startsWith('application/json')) {
    return jsonResponse(415, { error: '請以 Content-Type: application/json 傳送請求。' })
  }

  const parsedReqLen = parseStrictContentLength(getHeader(event, 'content-length'))
  if (parsedReqLen.present) {
    if (!parsedReqLen.valid || parsedReqLen.bytes <= 0) {
      return jsonResponse(400, { error: '無效的 Content-Length 標頭。' })
    }
    if (parsedReqLen.bytes > MAX_RESOLVE_JSON_BYTES) {
      return jsonResponse(413, { error: '請求內容過大。' })
    }
  }

  let body: ResolveBody | null = null
  try {
    const reqStream = getRequestWebStream(event)
    if (!reqStream) {
      return jsonResponse(400, { error: '無效嘅請求內容。' })
    }
    const rawBytes = await readBoundedBytes(reqStream, MAX_RESOLVE_JSON_BYTES)
    if (rawBytes.byteLength === 0) {
      return jsonResponse(400, { error: '無效嘅請求內容。' })
    }
    body = JSON.parse(new TextDecoder().decode(rawBytes)) as ResolveBody
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return jsonResponse(413, { error: '請求內容過大。' })
    }
    return jsonResponse(400, { error: '無效嘅請求內容。' })
  }

  if (!body || typeof body !== 'object') {
    return jsonResponse(400, { error: '無效嘅請求內容。' })
  }

  const rawUrl = String(body.url ?? '').trim()
  const rawAudioUrl = String(body.audioUrl ?? '').trim()
  const kind: MediaKind = body.kind === 'audio' ? 'audio' : 'video'
  const ratio = typeof body.ratio === 'string' && body.ratio ? body.ratio : 'auto'
  const maxSec = Number.parseInt(String(body.maxSec || '30'), 10) || 30
  const muteAudio = Boolean(
    body.muteAudio === true ||
      body.muteAudio === 1 ||
      (typeof body.muteAudio === 'string' &&
        ['1', 'true', 'yes'].includes(body.muteAudio.trim().toLowerCase())),
  )

  const urlCheck = await validatePublicHttpsUrl(rawUrl)
  if (!urlCheck.ok || !urlCheck.url) {
    return jsonResponse(400, { error: urlCheck.error || '無效的媒體連結。' })
  }

  let audioUrlCheck: { ok: true; url: string } | null = null
  if (rawAudioUrl) {
    if (kind !== 'video') {
      return jsonResponse(400, { error: '只有影片下載先可以附帶分開的音訊連結。' })
    }
    const checked = await validatePublicHttpsUrl(rawAudioUrl)
    if (!checked.ok || !checked.url) {
      return jsonResponse(400, { error: checked.error || '無效的音訊連結。' })
    }
    audioUrlCheck = { ok: true, url: checked.url }
  }

  const canNativeYtdlp =
    !isCloudflareRuntime() && Boolean(await findYtdlpCmd()) && (await findFfmpegOk())

  if (canNativeYtdlp) {
    const [fsPromises, os, path] = await Promise.all([
      loadNodeFsPromises(),
      loadNodeOs(),
      loadNodePath(),
    ])
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_hlp_'))
    let streamOwnsCleanup = false

    try {
      const srcPath = await downloadUrlMedia(urlCheck.url, tmpDir, kind)
      let companionAudioPath: string | null = null
      if (kind === 'video' && audioUrlCheck?.url) {
        const audioDir = path.join(tmpDir, 'dash_audio')
        await fsPromises.mkdir(audioDir, { recursive: true })
        companionAudioPath = await downloadUrlMedia(audioUrlCheck.url, audioDir, 'audio')
      }
      if (kind === 'audio') {
        const audioRes = await normalizeAudioWav(
          srcPath,
          path.join(tmpDir, 'out.wav'),
          path.join(tmpDir, 'out.mp3'),
        )
        const { stream, size } = await createFileCleanupStream(audioRes.path!, tmpDir)
        streamOwnsCleanup = true

        const headers = new Headers({
          'Content-Type': audioRes.mime,
          'Content-Length': String(size),
          'Content-Disposition': `attachment; filename="resolved${audioRes.ext}"`,
          'X-Media-Duration': String(audioRes.duration),
          'X-Media-Original-Duration': String(audioRes.duration),
          'X-Media-Trimmed': '0',
          'X-Media-Audio-Fixed': '0',
          'X-Transcode-Engine': 'native-ffmpeg',
        })
        applyApiSecurityHeaders(headers)
        return new Response(stream, { status: 200, headers })
      }

      const outVideo = path.join(tmpDir, 'out.mp4')
      const meta = await normalizeVideoMp4(
        srcPath,
        outVideo,
        ratio,
        maxSec,
        muteAudio ? undefined : companionAudioPath,
        muteAudio,
      )
      const { stream, size } = await createFileCleanupStream(outVideo, tmpDir)
      streamOwnsCleanup = true

      const outName = meta.audioMuted ? 'resolved_motion_24fps_720p.mp4' : 'resolved_24fps_720p.mp4'
      const headers = new Headers({
        'Content-Type': 'video/mp4',
        'Content-Length': String(size),
        'Content-Disposition': `attachment; filename="${outName}"`,
        'X-Media-Ratio': meta.ratio,
        'X-Media-Duration': String(meta.duration),
        'X-Media-Original-Duration': String(meta.origDuration),
        'X-Media-Trimmed': meta.trimmed ? '1' : '0',
        'X-Media-Audio-Fixed': meta.audioFixed ? '1' : '0',
        'X-Media-Audio-Merged': meta.audioMerged ? '1' : '0',
        'X-Media-Audio-Muted': meta.audioMuted ? '1' : '0',
        'X-Media-Source-Has-Audio': meta.sourceHasAudio ? '1' : '0',
        'X-Transcode-Engine': 'native-ffmpeg',
      })
      applyApiSecurityHeaders(headers)
      return new Response(stream, { status: 200, headers })
    } catch (err) {
      if (err instanceof MediaValidationError) {
        return jsonResponse(400, { error: err.message })
      }
      const msg = err instanceof Error ? err.message : '下載或轉檔失敗。'
      return jsonResponse(422, { error: msg })
    } finally {
      if (!streamOwnsCleanup) {
        await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  // Cloudflare Workers runtime or local environment without yt-dlp
  if (audioUrlCheck?.url) {
    return jsonResponse(501, {
      error:
        '雲端模式未能喺伺服器合併分開的畫面／聲音連結。請改為一次過揀本機畫面檔同音訊檔，瀏覽器會自動合併；或於本機執行 pnpm dev。',
      code: 'needs_local_dash_merge',
    })
  }
  const inspected = inspectMediaUrl(urlCheck.url, kind)
  if (!inspected.ok && inspected.resolvable) {
    return jsonResponse(501, {
      error:
        '雲端 Worker 無法直接執行 yt-dlp 抓取社群網頁連結，請先下載 .mp4 後改選本機檔案（瀏覽器將自動轉檔），或於本機執行 pnpm dev 使用原生下載。',
      code: 'needs_local_ytdlp',
    })
  }

  try {
    return await fetchDirectPublicMedia(urlCheck.url, kind)
  } catch {
    return jsonResponse(422, { error: '無法連線至遠端媒體連結，請檢查網址是否公開可達。' })
  }
})
