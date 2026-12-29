/**
 * Strict public HTTPS URL validator with SSRF protection.
 * Blocks non-HTTPS schemes, embedded credentials, private/loopback/link-local/
 * multicast/reserved/unspecified/IPv4-mapped IP literals, internal hostnames,
 * and (on Node runtime) any hostname whose DNS records resolve to non-public IPs.
 */

import { isCloudflareRuntime, loadNodeDnsPromises } from './runtime'

export interface SsrfValidationResult {
  ok: boolean
  url?: string
  error?: string
}

export interface DnsRecordLike {
  address: string
  family?: number
}

export interface ValidateUrlOptions {
  /** Optional DNS lookup override (useful for deterministic unit tests). */
  lookup?: (hostname: string) => Promise<DnsRecordLike[]>
}

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.lan',
]

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
  'metadata',
  'metadata.google.internal',
])

/** Parse strict dotted-quad IPv4 into 4 octets, or null if not an IPv4 literal. */
export function parseIpv4(input: string): [number, number, number, number] | null {
  const parts = input.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    if (part.length > 1 && part.startsWith('0')) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

/** Return true ONLY if the IPv4 address is strictly publicly routable global unicast. */
export function isPublicIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets
  if (a === 0) return false // 0.0.0.0/8 unspecified / "this network"
  if (a === 10) return false // 10.0.0.0/8 RFC 1918 private
  if (a === 100 && b >= 64 && b <= 127) return false // 100.64.0.0/10 CGNAT / shared
  if (a === 127) return false // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false // 172.16.0.0/12 RFC 1918 private
  if (a === 192 && b === 0 && c === 0) return false // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return false // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false // 192.88.99.0/24 deprecated 6to4 relay
  if (a === 192 && b === 168) return false // 192.168.0.0/16 RFC 1918 private
  if (a === 198 && (b === 18 || b === 19)) return false // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return true
}

/** Parse IPv6 literal (with optional brackets or zone ID) into 8 16-bit groups, or null. */
export function parseIpv6(raw: string): number[] | null {
  let s = raw.trim()
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1)
  }
  const zoneIdx = s.indexOf('%')
  if (zoneIdx !== -1) {
    s = s.slice(0, zoneIdx)
  }
  if (!s.includes(':')) return null

  const doubleColonParts = s.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSide = (side: string, allowEmbeddedV4: boolean): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (!tok) return null
      if (allowEmbeddedV4 && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = parseIpv4(tok)
        if (!v4) return null
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!, false)
    const right = parseSide(doubleColonParts[1]!, true)
    if (!left || !right) return null
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    return [...left, ...new Array<number>(missing).fill(0), ...right]
  }

  const full = parseSide(s, true)
  if (!full || full.length !== 8) return null
  return full
}

/**
 * Return true ONLY if the IPv6 address is strictly global unicast.
 * Blocks unspecified (::), loopback (::1), IPv4-mapped (::ffff:0:0/96),
 * link-local (fe80::/10), ULA/private (fc00::/7), multicast (ff00::/8),
 * NAT64, 6to4, Teredo, documentation, and all other reserved ranges.
 */
export function isPublicIpv6(groups: number[]): boolean {
  if (groups.length !== 8) return false
  const h0 = groups[0]!
  const h1 = groups[1]!

  // Explicitly block IPv4-mapped ::ffff:0:0/96 and IPv4-translated ranges
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return false
  }

  // Only global unicast 2000::/3 is eligible for public routing
  if ((h0 & 0xe000) !== 0x2000) {
    return false
  }

  // Exclude special-purpose allocations inside 2000::/3
  if (h0 === 0x2001 && (h1 & 0xfe00) === 0x0000) return false // 2001::/23 (Teredo, ORCHID, benchmarking, etc.)
  if (h0 === 0x2001 && h1 === 0x0db8) return false // 2001:db8::/32 documentation
  if (h0 === 0x2002) return false // 2002::/16 6to4
  if (h0 === 0x3fff && (h1 & 0xf000) === 0x0000) return false // 3fff::/20 RFC 9637 documentation

  return true
}

/** Check whether an IPv4 or IPv6 address string is strictly public global. */
export function isPublicIpAddress(ip: string): boolean {
  const trimmed = ip.trim()
  const v4 = parseIpv4(trimmed)
  if (v4) return isPublicIpv4(v4)
  const v6 = parseIpv6(trimmed)
  if (v6) return isPublicIpv6(v6)
  return false
}

function isBlockedHostname(host: string): boolean {
  const clean = host.toLowerCase().replace(/\.+$/, '')
  if (!clean) return true
  if (BLOCKED_EXACT_HOSTS.has(clean)) return true
  if (BLOCKED_HOST_SUFFIXES.some(suffix => clean.endsWith(suffix))) return true
  return false
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://')
  if (schemeEnd === -1) return false
  const rest = rawUrl.slice(schemeEnd + 3)
  const authEnd = rest.search(/[/?#]/)
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd)
  return authority.includes('@')
}

/**
 * Validate that `raw` is a strictly public `https://` URL.
 * On Node runtime (or when `opts.lookup` is provided), performs DNS lookup
 * and verifies every resolved IPv4/IPv6 record is strictly public global.
 */
export async function validatePublicHttpsUrl(
  raw: unknown,
  opts?: ValidateUrlOptions,
): Promise<SsrfValidationResult> {
  const s = String(raw ?? '').trim()
  if (!s) {
    return { ok: false, error: '請提供公開 https:// 影片或音訊連結。' }
  }
  if (/[\x00-\x1f\x7f\s]/.test(s)) {
    return { ok: false, error: '僅接受公開 https:// 網址。' }
  }

  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { ok: false, error: '僅接受公開 https:// 網址。' }
  }

  if (u.protocol !== 'https:' || !u.hostname) {
    return { ok: false, error: '僅接受公開 https:// 網址。' }
  }
  if (u.username || u.password || hasAuthorityAtSign(s)) {
    return { ok: false, error: '網址唔准夾帶帳號或密碼。' }
  }

  const rawHost = u.hostname.toLowerCase()
  const unwrappedHost =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  const normalizedHost = unwrappedHost.replace(/\.+$/, '')

  if (isBlockedHostname(normalizedHost)) {
    return { ok: false, error: '安全攔截：拒絕存取本機或內網位址。' }
  }

  // Check IP literal directly (WHATWG URL already canonicalizes octal/hex/decimal IPv4)
  const v4 = parseIpv4(normalizedHost)
  if (v4) {
    if (!isPublicIpv4(v4)) {
      return { ok: false, error: '安全攔截：拒絕存取本機或內網位址。' }
    }
    return { ok: true, url: u.href }
  }

  const v6 = parseIpv6(unwrappedHost)
  if (v6) {
    if (!isPublicIpv6(v6)) {
      return { ok: false, error: '安全攔截：拒絕存取本機或內網位址。' }
    }
    return { ok: true, url: u.href }
  }

  // Reject single-label non-FQDN hostnames (e.g. intranet / container names)
  if (!normalizedHost.includes('.')) {
    return { ok: false, error: '安全攔截：拒絕存取本機或內網位址。' }
  }

  // On Node runtime (or with custom lookup), verify every resolved IP via DNS
  if (opts?.lookup || !isCloudflareRuntime()) {
    let records: DnsRecordLike[]
    try {
      if (opts?.lookup) {
        records = await opts.lookup(normalizedHost)
      } else {
        const dns = await loadNodeDnsPromises()
        records = await dns.lookup(normalizedHost, { all: true, verbatim: true })
      }
    } catch {
      return { ok: false, error: `無法解析主機：${normalizedHost}` }
    }
    if (!records || records.length === 0) {
      return { ok: false, error: `無法解析主機：${normalizedHost}` }
    }
    for (const rec of records) {
      if (!isPublicIpAddress(rec.address)) {
        return { ok: false, error: '安全攔截：拒絕存取本機或內網位址。' }
      }
    }
  }

  return { ok: true, url: u.href }
}
