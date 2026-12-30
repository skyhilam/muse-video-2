/**
 * Pure validation & policy helpers for the built-in BYOK Meta API proxy (`/api/meta/**`).
 */

export const META_UPSTREAM_ORIGIN = 'https://api.meta.ai'
export const META_PROXY_MAX_BODY_BYTES = 160 * 1024 * 1024

export const META_ALLOWED_METHODS = new Set(['GET', 'POST', 'OPTIONS'])

/**
 * Strict path whitelist for Meta AI OpenAI-compatible API endpoints:
 * - /v1/models
 * - /v1/chat/completions
 * - /v1/images/generations
 * - /v1/images/edits
 * - /v1/files, /v1/files/:id
 * - /v1/videos, /v1/videos/:id, /v1/videos/:id/content
 */
export const META_ALLOWED_PATH_RE =
  /^\/v1\/(?:models|chat\/completions|images\/(?:generations|edits)|files(?:\/[A-Za-z0-9_-]+)?|videos(?:\/[A-Za-z0-9_-]+(?:\/content)?)?)$/

const BEARER_AUTH_RE = /^Bearer\s+[^\s\r\n]+$/i

/** Extract the raw upstream subpath from a `/api/meta/...` request path (without query string). */
export function extractMetaSubpath(rawRequestPath: string): string {
  const noQuery = rawRequestPath.split('?', 1)[0] ?? ''
  if (!noQuery.startsWith('/api/meta')) return ''
  return noQuery.slice('/api/meta'.length)
}

/** Strictly verify that a Meta API subpath is whitelisted and free of traversal/encoding tricks. */
export function isAllowedMetaPath(subPath: string): boolean {
  if (!subPath || subPath.includes('%') || subPath.includes('..') || subPath.includes('\\')) {
    return false
  }
  return META_ALLOWED_PATH_RE.test(subPath)
}

/** Verify an allowed HTTP method for the Meta proxy. */
export function isAllowedMetaMethod(method: string): boolean {
  return META_ALLOWED_METHODS.has(method.toUpperCase())
}

/** Validate presence and format of a Bearer Authorization header without ever exposing its value. */
export function isValidBearerAuthorization(headerValue: string | undefined | null): boolean {
  if (!headerValue) return false
  return BEARER_AUTH_RE.test(headerValue.trim())
}

/** Build the upstream Meta URL while guaranteeing the origin cannot drift from `https://api.meta.ai`. */
export function buildMetaUpstreamUrl(subPath: string, search = ''): string {
  if (!isAllowedMetaPath(subPath)) {
    throw new Error('Forbidden Meta API path.')
  }
  const normalizedSearch = search && !search.startsWith('?') ? `?${search}` : search
  const url = new URL(`${subPath}${normalizedSearch}`, META_UPSTREAM_ORIGIN)
  if (url.origin !== META_UPSTREAM_ORIGIN) {
    throw new Error('Upstream origin mismatch.')
  }
  return url.toString()
}
