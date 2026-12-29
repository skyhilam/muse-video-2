/**
 * Pure Web Request/Response handler for MCP 2025-03-26 Stateless Streamable HTTP (`/api/mcp`).
 * Zero Nitro globals so it executes identically inside Nitro (Node / Cloudflare Workers) and Vitest.
 */

import {
  BUILTIN_MCP_PROMPTS,
  BUILTIN_MCP_RESOURCES,
  negotiateProtocolVersion,
} from '#shared/mcp/protocol'
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  JSON_RPC_ERROR_CODES,
  SUPPORTED_MCP_VERSIONS,
} from '#shared/mcp/types'
import type { JsonRpcResponse, McpDispatcher, McpRequestContext } from '#shared/mcp/types'
import { createMuseMcpDispatcher, listMuseMcpToolNames } from './mcp-tools'
import { isCloudflareRuntime } from './runtime'
import { applyApiSecurityHeaders, assertSameOriginRequest } from './security'
import {
  BodyTooLargeError,
  parseStrictContentLength,
  readBoundedBytes,
} from './stream-file'

export const MAX_MCP_BODY_BYTES = 32 * 1024 * 1024

let defaultHttpDispatcher: McpDispatcher | null = null

function getDefaultHttpDispatcher(): McpDispatcher {
  if (!defaultHttpDispatcher) {
    defaultHttpDispatcher = createMuseMcpDispatcher('http')
  }
  return defaultHttpDispatcher
}

function jsonResp(
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
  applyApiSecurityHeaders(headers)
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v)
    }
  }
  return new Response(JSON.stringify(payload), { status, headers })
}

function extractBearerToken(rawAuth: string | null): string | undefined {
  if (!rawAuth) return undefined
  const m = rawAuth.trim().match(/^Bearer\s+([^\s\r\n]+)$/i)
  return m?.[1]
}

function extractNegotiatedVersion(
  rpcResult: JsonRpcResponse | JsonRpcResponse[],
  reqHeaderVersion: string | null,
): string {
  if (!Array.isArray(rpcResult) && rpcResult.result && typeof rpcResult.result === 'object') {
    const pv = (rpcResult.result as { protocolVersion?: unknown }).protocolVersion
    if (typeof pv === 'string' && pv) return pv
  }
  return negotiateProtocolVersion(reqHeaderVersion ?? undefined) || DEFAULT_MCP_PROTOCOL_VERSION
}

export interface McpHttpHandlerOptions {
  dispatcher?: McpDispatcher
  maxBodyBytes?: number
}

export async function handleMcpHttpRequest(
  req: Request,
  opts: McpHttpHandlerOptions = {},
): Promise<Response> {
  const method = req.method.toUpperCase()
  const reqUrl = new URL(req.url)
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_MCP_BODY_BYTES
  const dispatcher = opts.dispatcher ?? getDefaultHttpDispatcher()

  if (method === 'OPTIONS') {
    const csrfErr = assertSameOriginRequest({ headers: req.headers, origin: reqUrl.origin })
    if (csrfErr) return csrfErr
    const headers = new Headers({ Allow: 'POST, OPTIONS' })
    applyApiSecurityHeaders(headers)
    return new Response(null, { status: 204, headers })
  }

  if (method === 'GET') {
    if (reqUrl.searchParams.get('info') === '1') {
      const tools = listMuseMcpToolNames('http')
      return jsonResp(200, {
        ok: true,
        name: 'muse-video-2',
        version: '2.0.0',
        transport: 'http',
        runtime: isCloudflareRuntime() ? 'cloudflare' : 'node',
        protocolVersions: [...SUPPORTED_MCP_VERSIONS],
        defaultProtocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
        toolCount: tools.length,
        tools,
        resources: [...BUILTIN_MCP_RESOURCES.map((r) => r.uri), 'muse://health'],
        prompts: BUILTIN_MCP_PROMPTS.map((p) => p.name),
        authHeaders: [
          'Authorization: Bearer <MUSE_API_KEY>',
          'X-Muse-Genie-Key: <OPTIONAL_PAYG_KEY>',
          'X-Muse-Genie-Base-Url: <OPTIONAL_HTTPS_BASE_URL>',
          'X-Muse-Genie-Model: <OPTIONAL_MODEL>',
        ],
      })
    }
    return jsonResp(
      405,
      {
        error:
          'MCP Streamable HTTP stateless endpoint accepts POST JSON-RPC 2.0 requests (or GET ?info=1).',
      },
      { Allow: 'POST, OPTIONS' },
    )
  }

  if (method !== 'POST') {
    return jsonResp(405, { error: '不支援的 HTTP 方法。' }, { Allow: 'POST, OPTIONS' })
  }

  const csrfErr = assertSameOriginRequest({ headers: req.headers, origin: reqUrl.origin })
  if (csrfErr) return csrfErr

  const contentType = String(req.headers.get('content-type') || '').trim().toLowerCase()
  if (!contentType.startsWith('application/json')) {
    return jsonResp(415, {
      error: '請以 Content-Type: application/json 傳送 MCP JSON-RPC 2.0 請求。',
    })
  }

  const parsedLen = parseStrictContentLength(req.headers.get('content-length'))
  if (parsedLen.present) {
    if (!parsedLen.valid || parsedLen.bytes <= 0) {
      return jsonResp(400, { error: '無效的 Content-Length 標頭。' })
    }
    if (parsedLen.bytes > maxBodyBytes) {
      return jsonResp(413, { error: 'MCP 請求內容超過 32 MiB 上限。' })
    }
  }

  if (!req.body) {
    return jsonResp(400, {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
        message: 'Parse error: empty request body',
      },
    })
  }

  let rawBytes: Uint8Array<ArrayBuffer>
  try {
    rawBytes = await readBoundedBytes(req.body, maxBodyBytes)
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return jsonResp(413, { error: 'MCP 請求內容超過 32 MiB 上限。' })
    }
    return jsonResp(400, {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
        message: 'Parse error: failed to read body',
      },
    })
  }

  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBytes))
  } catch {
    return jsonResp(400, {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
        message: 'Parse error: invalid JSON',
      },
    })
  }

  const reqProtocolVersion = req.headers.get('mcp-protocol-version')
  const ctx: McpRequestContext = {
    transport: 'http',
    apiKey: extractBearerToken(req.headers.get('authorization')),
    genieApiKey: req.headers.get('x-muse-genie-key')?.trim() || undefined,
    genieBaseUrl: req.headers.get('x-muse-genie-base-url')?.trim() || undefined,
    genieModel: req.headers.get('x-muse-genie-model')?.trim() || undefined,
    requestOrigin: reqUrl.origin,
  }

  const rpcResponse = await dispatcher.handleMessage(payload, ctx)
  if (rpcResponse === null) {
    const headers = new Headers({
      'MCP-Protocol-Version': negotiateProtocolVersion(reqProtocolVersion ?? undefined),
    })
    applyApiSecurityHeaders(headers)
    return new Response(null, { status: 202, headers })
  }

  const negotiated = extractNegotiatedVersion(rpcResponse, reqProtocolVersion)
  return jsonResp(200, rpcResponse, { 'MCP-Protocol-Version': negotiated })
}
