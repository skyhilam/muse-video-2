/**
 * Centralized HTTP security header definitions and same-origin CSRF guards
 * shared by Nitro middleware and API endpoints returning raw Web `Response` streams.
 */

export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}

export const API_CSP = "default-src 'none'; frame-ancestors 'none'"

export const DOCUMENT_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://cdn.jsdelivr.net https://unpkg.com",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://meta.ai https://*.meta.ai https://fbcdn.net https://*.fbcdn.net https://fbsbx.com https://*.fbsbx.com",
  "media-src 'self' blob:",
  "connect-src 'self' blob: https://api.meta.ai https://*.meta.ai https://cdn.jsdelivr.net https://unpkg.com http://127.0.0.1:* https://127.0.0.1:* http://localhost:* https://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ') + ';'

export function applyApiSecurityHeaders(headers: Headers): void {
  for (const [k, v] of Object.entries(BASE_SECURITY_HEADERS)) {
    headers.set(k, v)
  }
  headers.set('Cache-Control', 'no-store')
  headers.set('Content-Security-Policy', API_CSP)
}

export interface SameOriginEventLike {
  headers?: Headers | Record<string, string | string[] | undefined>
  node?: { req?: { headers?: Record<string, string | string[] | undefined>; url?: string } }
  web?: { request?: { headers?: Headers; url?: string } }
  origin?: string
}

function readHeaderFromBag(
  bag: Headers | Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!bag) return undefined
  if (typeof (bag as Headers).get === 'function') {
    const val = (bag as Headers).get(name)
    return val === null ? undefined : val
  }
  const rec = bag as Record<string, string | string[] | undefined>
  const low = name.toLowerCase()
  const raw = rec[name] ?? rec[low]
  if (raw !== undefined) {
    return Array.isArray(raw) ? raw[0] : raw
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === low) {
      return Array.isArray(v) ? v[0] : v
    }
  }
  return undefined
}

function readEventHeader(event: SameOriginEventLike, name: string): string | undefined {
  const fromWeb = readHeaderFromBag(event.web?.request?.headers, name)
  if (fromWeb !== undefined) return fromWeb
  const fromHeaders = readHeaderFromBag(event.headers, name)
  if (fromHeaders !== undefined) return fromHeaders
  const fromNode = readHeaderFromBag(event.node?.req?.headers, name)
  if (fromNode !== undefined) return fromNode
  if (typeof getHeader === 'function') {
    try {
      return getHeader(event as never, name)
    } catch {
      return undefined
    }
  }
  return undefined
}

function resolveEventOrigin(event: SameOriginEventLike, explicitOrigin?: string): string | null {
  if (explicitOrigin) return explicitOrigin
  if (event.origin) return event.origin
  if (event.web?.request?.url) {
    try {
      return new URL(event.web.request.url).origin
    } catch {
      // fall through
    }
  }
  if (typeof getRequestURL === 'function') {
    try {
      return getRequestURL(event as never).origin
    } catch {
      return null
    }
  }
  return null
}

function forbiddenCsrfResponse(error: string): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  applyApiSecurityHeaders(headers)
  return new Response(JSON.stringify({ error }), { status: 403, headers })
}

/**
 * Enforce strict same-origin policy against cross-site browser CSRF requests.
 * Rejects with HTTP `403` when `Sec-Fetch-Site: cross-site`, `Origin: null`,
 * or `Origin` does not match the request's own origin. Requests lacking browser
 * `Origin`/`Sec-Fetch-Site` headers (e.g. CLI/curl/server tests) pass cleanly.
 */
export function assertSameOriginRequest(
  event: SameOriginEventLike,
  explicitOrigin?: string,
): Response | null {
  const secFetchSite = readEventHeader(event, 'sec-fetch-site')
  if (secFetchSite && secFetchSite.trim().toLowerCase() === 'cross-site') {
    return forbiddenCsrfResponse('安全攔截：拒絕跨站請求（Sec-Fetch-Site: cross-site）。')
  }

  const originHeader = readEventHeader(event, 'origin')
  if (originHeader !== undefined && originHeader.trim() !== '') {
    const trimmed = originHeader.trim()
    if (trimmed.toLowerCase() === 'null') {
      return forbiddenCsrfResponse('安全攔截：拒絕來源不明的跨站請求（Origin: null）。')
    }
    const reqOrigin = resolveEventOrigin(event, explicitOrigin)
    if (!reqOrigin) {
      return forbiddenCsrfResponse('安全攔截：無法驗證請求來源（Origin）。')
    }
    let parsedOrigin: string
    let parsedReqOrigin: string
    try {
      parsedOrigin = new URL(trimmed).origin
      parsedReqOrigin = new URL(reqOrigin).origin
    } catch {
      return forbiddenCsrfResponse('安全攔截：無效的 Origin 標頭。')
    }
    if (parsedOrigin !== parsedReqOrigin) {
      return forbiddenCsrfResponse('安全攔截：拒絕跨站來源請求（Origin 不符）。')
    }
  }

  return null
}
