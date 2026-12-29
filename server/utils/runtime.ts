/**
 * Runtime detection and lazy Node-only module loaders.
 * Keeps `NITRO_PRESET=cloudflare_module` bundles clean on Cloudflare Workers
 * without top-level imports of unsupported Node built-ins (e.g. `node:child_process`).
 */

export function isCloudflareRuntime(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator
  if (nav?.userAgent === 'Cloudflare-Workers') {
    return true
  }
  if (typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined') {
    return true
  }
  return false
}

function assertNodeRuntime(moduleName: string): void {
  if (isCloudflareRuntime()) {
    throw new Error(`Node.js module "${moduleName}" is unavailable on Cloudflare Workers runtime.`)
  }
}

let childProcessPromise: Promise<typeof import('node:child_process')> | null = null
let fsPromisesPromise: Promise<typeof import('node:fs/promises')> | null = null
let fsPromise: Promise<typeof import('node:fs')> | null = null
let osPromise: Promise<typeof import('node:os')> | null = null
let pathPromise: Promise<typeof import('node:path')> | null = null
let dnsPromisesPromise: Promise<typeof import('node:dns/promises')> | null = null

export function loadNodeChildProcess(): Promise<typeof import('node:child_process')> {
  assertNodeRuntime('node:child_process')
  if (!childProcessPromise) {
    childProcessPromise = import('node:child_process')
  }
  return childProcessPromise
}

export function loadNodeFsPromises(): Promise<typeof import('node:fs/promises')> {
  assertNodeRuntime('node:fs/promises')
  if (!fsPromisesPromise) {
    fsPromisesPromise = import('node:fs/promises')
  }
  return fsPromisesPromise
}

export function loadNodeFs(): Promise<typeof import('node:fs')> {
  assertNodeRuntime('node:fs')
  if (!fsPromise) {
    fsPromise = import('node:fs')
  }
  return fsPromise
}

export function loadNodeOs(): Promise<typeof import('node:os')> {
  assertNodeRuntime('node:os')
  if (!osPromise) {
    osPromise = import('node:os')
  }
  return osPromise
}

export function loadNodePath(): Promise<typeof import('node:path')> {
  assertNodeRuntime('node:path')
  if (!pathPromise) {
    pathPromise = import('node:path')
  }
  return pathPromise
}

export function loadNodeDnsPromises(): Promise<typeof import('node:dns/promises')> {
  assertNodeRuntime('node:dns/promises')
  if (!dnsPromisesPromise) {
    dnsPromisesPromise = import('node:dns/promises')
  }
  return dnsPromisesPromise
}
