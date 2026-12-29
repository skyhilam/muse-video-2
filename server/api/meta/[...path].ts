import {
  buildMetaUpstreamUrl,
  extractMetaSubpath,
  isAllowedMetaMethod,
  isAllowedMetaPath,
  isValidBearerAuthorization,
  META_PROXY_MAX_BODY_BYTES,
} from '../../utils/meta-proxy'
import { applyApiSecurityHeaders, assertSameOriginRequest } from '../../utils/security'
import { parseStrictContentLength } from '../../utils/stream-file'

function jsonResponse(status: number, payload: Record<string, unknown>): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  applyApiSecurityHeaders(headers)
  return new Response(JSON.stringify(payload), { status, headers })
}

function createBoundedStream(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
  onOverflow: () => void,
): ReadableStream<Uint8Array> {
  let received = 0
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > maxBytes) {
          onOverflow()
          controller.error(new Error('PAYLOAD_TOO_LARGE'))
          return
        }
        controller.enqueue(chunk)
      },
    }),
  )
}

export default defineEventHandler(async (event) => {
  const csrfErr = assertSameOriginRequest(event)
  if (csrfErr) return csrfErr

  const method = getMethod(event).toUpperCase()
  if (!isAllowedMetaMethod(method)) {
    return jsonResponse(405, { error: '不支援的 HTTP 方法。' })
  }

  const rawPath = event.path || getRequestURL(event).pathname
  const subPath = extractMetaSubpath(rawPath)
  if (!isAllowedMetaPath(subPath)) {
    return jsonResponse(403, { error: '禁止存取未列入白名單的 Meta API 路徑。' })
  }

  if (method === 'OPTIONS') {
    const headers = new Headers({ Allow: 'GET, POST, OPTIONS' })
    applyApiSecurityHeaders(headers)
    return new Response(null, { status: 204, headers })
  }

  const auth = getHeader(event, 'authorization')
  if (!isValidBearerAuthorization(auth)) {
    return jsonResponse(401, { error: '缺少或無效的 Authorization Bearer 金鑰。' })
  }

  const parsedContentLength = parseStrictContentLength(getHeader(event, 'content-length'))
  let validContentLength: string | null = null
  if (parsedContentLength.present) {
    if (!parsedContentLength.valid) {
      return jsonResponse(400, { error: '無效的 Content-Length 標頭。' })
    }
    if (parsedContentLength.bytes > META_PROXY_MAX_BODY_BYTES) {
      return jsonResponse(413, { error: '請求內容超過 160 MiB 代理上限。' })
    }
    validContentLength = String(parsedContentLength.bytes)
  }

  const url = getRequestURL(event)
  const upstreamUrl = buildMetaUpstreamUrl(subPath, url.search)

  const upstreamHeaders = new Headers()
  upstreamHeaders.set('Authorization', auth!.trim())
  const contentType = getHeader(event, 'content-type')
  if (contentType) {
    upstreamHeaders.set('Content-Type', contentType)
  }
  const accept = getHeader(event, 'accept')
  if (accept) {
    upstreamHeaders.set('Accept', accept)
  }
  if (method === 'POST' && validContentLength !== null) {
    upstreamHeaders.set('Content-Length', validContentLength)
  }

  let bodyTooLarge = false
  let upstreamBody: ReadableStream<Uint8Array> | undefined
  if (method === 'POST') {
    const reqStream = getRequestWebStream(event)
    if (reqStream) {
      upstreamBody = createBoundedStream(reqStream, META_PROXY_MAX_BODY_BYTES, () => {
        bodyTooLarge = true
      })
    }
  }

  try {
    const init: RequestInit & { duplex?: 'half' } = {
      method,
      headers: upstreamHeaders,
      redirect: 'manual',
    }
    if (upstreamBody) {
      init.body = upstreamBody
      init.duplex = 'half'
    }

    const upstreamRes = await fetch(upstreamUrl, init)

    // Never follow 3xx redirects so Authorization can never leak to another host
    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      await upstreamRes.body?.cancel().catch(() => {})
      return jsonResponse(502, {
        error: '上游 API 回傳重導向，為保護金鑰已中止轉發。',
      })
    }

    const outHeaders = new Headers()
    applyApiSecurityHeaders(outHeaders)
    const passthroughHeaders = [
      'content-type',
      'content-length',
      'content-disposition',
      'x-request-id',
      'retry-after',
    ]
    for (const hName of passthroughHeaders) {
      const val = upstreamRes.headers.get(hName)
      if (val !== null) {
        outHeaders.set(hName, val)
      }
    }

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: outHeaders,
    })
  } catch {
    if (bodyTooLarge) {
      return jsonResponse(413, { error: '請求內容超過 160 MiB 代理上限。' })
    }
    // Never log or expose Authorization headers on error
    return jsonResponse(502, { error: '連線至 Meta API 失敗，請稍後重試。' })
  }
})
