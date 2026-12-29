import { describe, expect, it } from 'vitest'
import {
  BUILTIN_MCP_PROMPTS,
  BUILTIN_MCP_RESOURCES,
  MAX_JSON_RPC_BATCH,
  createBuiltinSharedTools,
  createMcpDispatcher,
  getBuiltinMcpPrompt,
  mcpTextResult,
  negotiateProtocolVersion,
  readBuiltinMcpResource,
  redactSecretText,
} from '#shared/mcp/protocol'
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  JSON_RPC_ERROR_CODES,
  SUPPORTED_MCP_VERSIONS,
} from '#shared/mcp/types'
import type { JsonRpcResponse, McpRegisteredTool, McpRequestContext, McpToolResult } from '#shared/mcp/types'

const HTTP_CTX: McpRequestContext = {
  transport: 'http',
  requestOrigin: 'https://muse-video-2.example.workers.dev',
}

describe('MCP secret redaction & protocol helpers', () => {
  it('redacts Bearer tokens, API keys, and query secrets without mangling video/file IDs or URIs', () => {
    const sample = [
      'Authorization: Bearer LLM_secret_meta_key_9876543210',
      'x-api-key: sk-proj-abc1234567890XYZ',
      'x-muse-genie-key: custom_genie_val_888',
      '{"x-muse-genie-key":"quoted_genie_val_999"}',
      'key=muse-live-secret999999',
      'https://cdn.example.com/v.mp4?token=supersecret&sig=abc123',
      'video_6b308a10f70f1cbbf2ac4109',
      'file_abc123_456',
      'muse://specs/video-constraints',
    ].join('\n')

    const redacted = redactSecretText(sample)
    expect(redacted).not.toContain('LLM_secret_meta_key_9876543210')
    expect(redacted).not.toContain('sk-proj-abc1234567890XYZ')
    expect(redacted).not.toContain('custom_genie_val_888')
    expect(redacted).not.toContain('quoted_genie_val_999')
    expect(redacted).toContain('x-muse-genie-key: [REDACTED]')
    expect(redacted).toContain('"x-muse-genie-key":"[REDACTED]"')
    expect(redacted).not.toContain('muse-live-secret999999')
    expect(redacted).not.toContain('supersecret')
    expect(redacted).toContain('[REDACTED]')
    expect(redacted).toContain('video_6b308a10f70f1cbbf2ac4109')
    expect(redacted).toContain('file_abc123_456')
    expect(redacted).toContain('muse://specs/video-constraints')

    // Exact opaque secrets (raw, URL-encoded, double-encoded) via extraSecrets; ignores <4-char strings
    const opaque = 'tok_opaque_custom/secret+1234'
    const encoded1 = encodeURIComponent(opaque)
    const encoded2 = encodeURIComponent(encoded1)
    const scrubbed = redactSecretText(
      `raw=${opaque} e1=${encoded1} e2=${encoded2} keep=abc`,
      [opaque, 'abc', '', undefined, null],
    )
    expect(scrubbed).not.toContain(opaque)
    expect(scrubbed).not.toContain(encoded1)
    expect(scrubbed).not.toContain(encoded2)
    expect(scrubbed).toContain('keep=abc')
  })

  it('negotiates supported MCP versions and falls back to DEFAULT_MCP_PROTOCOL_VERSION', () => {
    for (const v of SUPPORTED_MCP_VERSIONS) {
      expect(negotiateProtocolVersion(v)).toBe(v)
    }
    expect(negotiateProtocolVersion('2099-01-01')).toBe(DEFAULT_MCP_PROTOCOL_VERSION)
    expect(negotiateProtocolVersion(undefined)).toBe(DEFAULT_MCP_PROTOCOL_VERSION)
    expect(negotiateProtocolVersion(123)).toBe(DEFAULT_MCP_PROTOCOL_VERSION)
  })

  it('builds structured mcpTextResult with redaction and omits structuredContent on error', () => {
    const okRes = mcpTextResult(
      { ok: true, note: 'Authorization: Bearer LLM_leak_123456' },
      { summary: 'Checked ok' },
    )
    expect(okRes.isError).toBeUndefined()
    expect(okRes.content[0]!.text).toContain('Checked ok')
    expect(okRes.content[0]!.text).not.toContain('LLM_leak_123456')
    expect(okRes.structuredContent).toEqual({
      ok: true,
      note: 'Authorization: Bearer [REDACTED]',
    })

    const errRes = mcpTextResult({ error: 'Invalid sk-secret12345678' }, { isError: true })
    expect(errRes.isError).toBe(true)
    expect(errRes.structuredContent).toBeUndefined()
    expect(errRes.content[0]!.text).not.toContain('sk-secret12345678')
  })
})

describe('createMcpDispatcher JSON-RPC 2.0 & MCP 2025-03-26 lifecycle', () => {
  const failingTool: McpRegisteredTool = {
    definition: {
      name: 'test_explode',
      description: 'Throws a simulated error containing a secret.',
      inputSchema: { type: 'object', properties: {} },
    },
    handler() {
      throw new Error('Upstream failed with Authorization: Bearer LLM_top_secret_99999 and sk-leak-1234567890')
    },
  }

  const dispatcher = createMcpDispatcher({
    serverName: 'muse-video-2-test',
    serverVersion: '2.0.0-test',
    tools: [...createBuiltinSharedTools(), failingTool],
  })

  it('handles initialize with version negotiation and server capabilities', async () => {
    const res = await dispatcher.handleMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          clientInfo: { name: 'vitest', version: '1.0' },
        },
      },
      HTTP_CTX,
    ) as JsonRpcResponse

    expect(res.jsonrpc).toBe('2.0')
    expect(res.id).toBe(1)
    expect(res.error).toBeUndefined()
    expect(res.result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'muse-video-2-test', version: '2.0.0-test' },
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
    })

    const fallback = await dispatcher.handleMessage(
      {
        jsonrpc: '2.0',
        id: 'init-2',
        method: 'initialize',
        params: { protocolVersion: '1999-01-01' },
      },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect((fallback.result as { protocolVersion: string }).protocolVersion).toBe(DEFAULT_MCP_PROTOCOL_VERSION)
  })

  it('returns null for notifications/initialized and responds cleanly to ping', async () => {
    const notif = await dispatcher.handleMessage(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      HTTP_CTX,
    )
    expect(notif).toBeNull()

    const ping = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect(ping).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
  })

  it('supports JSON-RPC batch arrays and rejects empty batch [] with -32600', async () => {
    const emptyBatch = await dispatcher.handleMessage([], HTTP_CTX) as JsonRpcResponse
    expect(emptyBatch.error?.code).toBe(JSON_RPC_ERROR_CODES.INVALID_REQUEST)

    const allNotifs = await dispatcher.handleMessage(
      [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', method: 'notifications/cancelled' },
      ],
      HTTP_CTX,
    )
    expect(allNotifs).toBeNull()

    const mixedBatch = await dispatcher.handleMessage(
      [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 10, method: 'ping' },
        { jsonrpc: '2.0', id: 11, method: 'no/such/method' },
      ],
      HTTP_CTX,
    ) as JsonRpcResponse[]
    expect(Array.isArray(mixedBatch)).toBe(true)
    expect(mixedBatch).toHaveLength(2)
    expect(mixedBatch[0]).toEqual({ jsonrpc: '2.0', id: 10, result: {} })
    expect(mixedBatch[1]?.id).toBe(11)
    expect(mixedBatch[1]?.error?.code).toBe(JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND)
  })

  it('returns -32601 for unknown method and -32602 for unknown tool or invalid params', async () => {
    const unknownMethod = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 3, method: 'unknown/method' },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect(unknownMethod.error?.code).toBe(JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND)

    const unknownTool = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'does_not_exist' } },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect(unknownTool.error?.code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS)

    const badArgs = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'muse_plan_director_intent', arguments: 'not-an-object' } },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect(badArgs.error?.code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS)
  })

  it('converts tool handler throws into MCP isError: true with secrets redacted', async () => {
    const res = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'test_explode', arguments: {} } },
      HTTP_CTX,
    ) as JsonRpcResponse

    expect(res.error).toBeUndefined()
    const toolRes = res.result as McpToolResult
    expect(toolRes.isError).toBe(true)
    expect(toolRes.content[0]!.text).not.toContain('LLM_top_secret_99999')
    expect(toolRes.content[0]!.text).not.toContain('sk-leak-1234567890')
    expect(toolRes.content[0]!.text).toContain('[REDACTED]')
  })

  it('lists and reads built-in MCP resources and rejects unknown URI with -32602', async () => {
    const listRes = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 7, method: 'resources/list' },
      HTTP_CTX,
    ) as JsonRpcResponse
    const resources = (listRes.result as { resources: typeof BUILTIN_MCP_RESOURCES }).resources
    expect(resources.map((r) => r.uri)).toEqual([
      'muse://specs/video-constraints',
      'muse://specs/transfer-modes',
    ])

    const vcRes = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'muse://specs/video-constraints' } },
      HTTP_CTX,
    ) as JsonRpcResponse
    const vcText = (vcRes.result as { contents: Array<{ text: string; mimeType: string }> }).contents[0]!.text
    const vcJson = JSON.parse(vcText)
    expect(vcJson.model).toBe('muse-video-2.0')
    expect(vcJson.video.fps.required).toBe('24/1')
    expect(vcJson.video.valid720pSizes).toContain('1280x720')
    expect(vcJson.audio.sampleRateHz).toBe(48000)

    const tmRes = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 9, method: 'resources/read', params: { uri: 'muse://specs/transfer-modes' } },
      HTTP_CTX,
    ) as JsonRpcResponse
    const tmJson = JSON.parse((tmRes.result as { contents: Array<{ text: string }> }).contents[0]!.text)
    expect(tmJson.defaultMode).toBe('body_camera_only')
    expect(tmJson.modes.script_only_i2v.omitReferenceVideo).toBe(true)
    expect(readBuiltinMcpResource('muse://specs/nonexistent')).toBeNull()

    const badUri = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'muse://specs/unknown' } },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect(badUri.error?.code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS)
  })

  it('lists and renders built-in MCP prompts including zero-@Video1 script_only_i2v and decoupled workflow', async () => {
    const listRes = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 11, method: 'prompts/list' },
      HTTP_CTX,
    ) as JsonRpcResponse
    const prompts = (listRes.result as { prompts: typeof BUILTIN_MCP_PROMPTS }).prompts
    expect(prompts.map((p) => p.name)).toEqual([
      'motion_transfer_director',
      'decoupled_shoot_workflow',
    ])

    const scriptPrompt = await dispatcher.handleMessage(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'prompts/get',
        params: {
          name: 'motion_transfer_director',
          arguments: {
            character_name: 'Ada',
            character_persona: '高冷威嚴、眼神銳利淡漠',
            transfer_mode: 'script_only_i2v',
            duration_sec: '15',
            story_note: '暗黑古堡長廊獨行',
            using_custom_outfit: 'true',
          },
        },
      },
      HTTP_CTX,
    ) as JsonRpcResponse
    const msgText = (scriptPrompt.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
    expect(msgText).toContain('Ada')
    expect(msgText).toContain('高冷威嚴、眼神銳利淡漠')
    expect(msgText).toContain('於 15 秒內')
    expect(msgText).toContain('本次上傳造型圖')
    expect(msgText).not.toMatch(/@Video\d*/i)

    const workflowPrompt = await dispatcher.handleMessage(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'prompts/get',
        params: {
          name: 'decoupled_shoot_workflow',
          arguments: { character_name: 'Ada', transfer_mode: 'script_only_i2v' },
        },
      },
      HTTP_CTX,
    ) as JsonRpcResponse
    const wfText = (workflowPrompt.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
    expect(wfText).toContain('Ada')
    expect(wfText).toContain('muse_build_motion_prompt')
    expect(wfText).toContain('Auto-Mux')

    expect(getBuiltinMcpPrompt('motion_transfer_director', {}).ok).toBe(false)
    const missingArg = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 14, method: 'prompts/get', params: { name: 'motion_transfer_director', arguments: {} } },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect(missingArg.error?.code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS)
  })

  it('executes built-in shared tools muse_build_motion_prompt and muse_plan_director_intent via tools/call', async () => {
    const toolsList = await dispatcher.handleMessage(
      { jsonrpc: '2.0', id: 15, method: 'tools/list' },
      HTTP_CTX,
    ) as JsonRpcResponse
    const names = (toolsList.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)
    expect(names).toContain('muse_build_motion_prompt')
    expect(names).toContain('muse_plan_director_intent')

    const buildRes = await dispatcher.handleMessage(
      {
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'muse_build_motion_prompt',
          arguments: {
            character_name: 'Ada',
            character_persona: '冷艷克制、氣場強大',
            character_traits: '舊黑色長裙',
            using_custom_outfit: true,
            transfer_mode: 'script_only_i2v',
            duration_sec: 15,
            motion_summary: '緩慢抬手並微側身',
          },
        },
      },
      HTTP_CTX,
    ) as JsonRpcResponse
    const buildPayload = (buildRes.result as McpToolResult).structuredContent as {
      prompt: string
      omitReferenceVideo: boolean
      transferMode: string
      durationSec: number
    }
    expect(buildPayload.transferMode).toBe('script_only_i2v')
    expect(buildPayload.omitReferenceVideo).toBe(true)
    expect(buildPayload.durationSec).toBe(15)
    expect(buildPayload.prompt).toContain('本次上傳造型圖')
    expect(buildPayload.prompt).not.toContain('舊黑色長裙')
    expect(buildPayload.prompt).not.toMatch(/@Video\d*/i)

    const planRes = await dispatcher.handleMessage(
      {
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'muse_plan_director_intent',
          arguments: {
            text: '',
            has_active_completed_take: false,
            cast_name: 'Ada',
            cast_has_images: false,
            image_count: 1,
            has_video: true,
            video_ratio: '9:16',
            video_duration: 19,
            preferred_duration: 15,
            transfer_mode: 'script_only_i2v',
            has_extracted_audio: true,
          },
        },
      },
      HTTP_CTX,
    ) as JsonRpcResponse
    const planPayload = (planRes.result as McpToolResult).structuredContent as {
      kind: string
      duration: number
      omitReferenceVideo: boolean
      useAutoMux: boolean
      actionLabel: string
    }
    expect(planPayload).toMatchObject({
      kind: 'motion_transfer',
      duration: 15,
      omitReferenceVideo: true,
      useAutoMux: true,
      actionLabel: '✦ 純圖驅動生成',
    })
  })

  it('supports extraResources with secret redaction in createMcpDispatcher', async () => {
    const customDispatcher = createMcpDispatcher({
      tools: [],
      extraResources: [
        {
          definition: {
            uri: 'muse://runtime/health',
            name: 'Runtime Health',
            mimeType: 'application/json',
          },
          read(ctx) {
            return {
              uri: 'muse://runtime/health',
              mimeType: 'application/json',
              text: JSON.stringify({ transport: ctx.transport, leaked: 'Bearer LLM_should_redact_12345' }),
            }
          },
        },
      ],
    })
    const listRes = await customDispatcher.handleMessage(
      { jsonrpc: '2.0', id: 20, method: 'resources/list' },
      HTTP_CTX,
    ) as JsonRpcResponse
    const uris = (listRes.result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri)
    expect(uris).toContain('muse://runtime/health')
    expect(uris).toContain('muse://specs/video-constraints')

    const readRes = await customDispatcher.handleMessage(
      { jsonrpc: '2.0', id: 21, method: 'resources/read', params: { uri: 'muse://runtime/health' } },
      HTTP_CTX,
    ) as JsonRpcResponse
    expect(readRes.result).toBeDefined()
    const text = (readRes.result as { contents: Array<{ text: string }> }).contents[0]!.text
    expect(text).toContain('"transport":"http"')
    expect(text).not.toContain('LLM_should_redact_12345')
    expect(text).toContain('[REDACTED]')
  })

  it('scrubs opaque ctx.apiKey & ctx.genieApiKey across tool returns, thrown errors, and resources', async () => {
    const opaqueMeta = 'tok_opaque_custom_secret_1234'
    const opaqueGenie = 'opaque_genie_secret_5678'
    const authCtx: McpRequestContext = {
      transport: 'http',
      apiKey: opaqueMeta,
      genieApiKey: opaqueGenie,
    }
    const leakDispatcher = createMcpDispatcher({
      tools: [
        {
          definition: { name: 'echo_upstream', description: 'test', inputSchema: { type: 'object', properties: {} } },
          handler() {
            return mcpTextResult({
              detail: `Meta API HTTP 401: Bad opaque key: ${opaqueMeta} and genie=${opaqueGenie}`,
            })
          },
        },
        {
          definition: { name: 'throw_opaque', description: 'test', inputSchema: { type: 'object', properties: {} } },
          handler() {
            throw new Error(`Boom with ${opaqueMeta} and ${opaqueGenie}`)
          },
        },
      ],
      extraResources: [
        {
          definition: { uri: 'muse://test/opaque', name: 'Opaque Test', mimeType: 'text/plain' },
          read() {
            return { uri: 'muse://test/opaque', mimeType: 'text/plain', text: `leaked ${opaqueMeta} ${opaqueGenie}` }
          },
        },
      ],
    })

    const okRes = await leakDispatcher.handleMessage(
      { jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'echo_upstream', arguments: {} } },
      authCtx,
    ) as JsonRpcResponse
    const okTool = okRes.result as McpToolResult
    expect(okTool.content[0]!.text).not.toContain(opaqueMeta)
    expect(okTool.content[0]!.text).not.toContain(opaqueGenie)
    expect(JSON.stringify(okTool.structuredContent)).not.toContain(opaqueMeta)
    expect(JSON.stringify(okTool.structuredContent)).not.toContain(opaqueGenie)

    const errRes = await leakDispatcher.handleMessage(
      { jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'throw_opaque', arguments: {} } },
      authCtx,
    ) as JsonRpcResponse
    const errTool = errRes.result as McpToolResult
    expect(errTool.isError).toBe(true)
    expect(errTool.content[0]!.text).not.toContain(opaqueMeta)
    expect(errTool.content[0]!.text).not.toContain(opaqueGenie)
    expect(errTool.content[0]!.text).toContain('[REDACTED]')

    const resRead = await leakDispatcher.handleMessage(
      { jsonrpc: '2.0', id: 32, method: 'resources/read', params: { uri: 'muse://test/opaque' } },
      authCtx,
    ) as JsonRpcResponse
    const resText = (resRead.result as { contents: Array<{ text: string }> }).contents[0]!.text
    expect(resText).not.toContain(opaqueMeta)
    expect(resText).not.toContain(opaqueGenie)
  })

  it('enforces MAX_JSON_RPC_BATCH (20) and rejects oversized batch (>20) with -32600', async () => {
    expect(MAX_JSON_RPC_BATCH).toBe(20)

    const maxOk = Array.from({ length: MAX_JSON_RPC_BATCH }, (_, i) => ({
      jsonrpc: '2.0' as const,
      id: i + 1,
      method: 'ping',
    }))
    const okBatch = await dispatcher.handleMessage(maxOk, HTTP_CTX) as JsonRpcResponse[]
    expect(Array.isArray(okBatch)).toBe(true)
    expect(okBatch).toHaveLength(MAX_JSON_RPC_BATCH)

    const oversized = Array.from({ length: MAX_JSON_RPC_BATCH + 1 }, (_, i) => ({
      jsonrpc: '2.0' as const,
      id: i + 1,
      method: 'ping',
    }))
    const errBatch = await dispatcher.handleMessage(oversized, HTTP_CTX) as JsonRpcResponse
    expect(errBatch.id).toBeNull()
    expect(errBatch.error?.code).toBe(JSON_RPC_ERROR_CODES.INVALID_REQUEST)
    expect(errBatch.error?.message).toContain(`maximum of ${MAX_JSON_RPC_BATCH}`)
  })
})
