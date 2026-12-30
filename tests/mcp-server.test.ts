import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findMagickBin } from '../server/utils/burn-subtitles'
import { handleMcpHttpRequest } from '../server/utils/mcp-http'
import { createMuseMcpDispatcher } from '../server/utils/mcp-tools'
import { findFfmpegOk, probeMedia } from '../server/utils/native-media'
import { API_CSP } from '../server/utils/security'

const rootDir = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const stdioBundlePath = resolve(rootDir, 'dist/mcp-stdio.mjs')

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolveFn, rejectFn) => {
    execFile('ffmpeg', ['-loglevel', 'error', '-y', ...args], { shell: false, timeout: 60_000 }, (err, _out, stderr) => {
      if (err) rejectFn(new Error(`ffmpeg fixture failed: ${stderr || err.message}`))
      else resolveFn()
    })
  })
}

function makeMcpPost(
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Request {
  const h = new Headers({
    'content-type': 'application/json',
    ...headers,
  })
  const init: RequestInit & { duplex?: 'half' } = {
    method: 'POST',
    headers: h,
    body,
  }
  if (typeof body !== 'string') {
    init.duplex = 'half'
  }
  return new Request('https://muse.example.com/api/mcp', init)
}

describe('Remote Streamable HTTP MCP Endpoint (`/api/mcp` via `handleMcpHttpRequest`)', () => {
  it('handles GET ?info=1, GET 405, OPTIONS 204/403, CSRF 403, 415, 413 (chunked & Content-Length), and 400 -32700', async () => {
    // GET ?info=1 -> 200 safe metadata, 8 tools, zero secrets
    const infoRes = await handleMcpHttpRequest(new Request('https://muse.example.com/api/mcp?info=1'))
    expect(infoRes.status).toBe(200)
    expect(infoRes.headers.get('content-security-policy')).toBe(API_CSP)
    expect(infoRes.headers.get('x-frame-options')).toBe('DENY')
    const infoJson = (await infoRes.json()) as Record<string, unknown>
    expect(infoJson.toolCount).toBe(8)
    expect(infoJson.transport).toBe('http')

    // GET without ?info=1 -> 405 with Allow: POST, OPTIONS
    const getRes = await handleMcpHttpRequest(new Request('https://muse.example.com/api/mcp'))
    expect(getRes.status).toBe(405)
    expect(getRes.headers.get('allow')).toBe('POST, OPTIONS')

    // OPTIONS same-origin -> 204; cross-origin -> 403
    const optOk = await handleMcpHttpRequest(
      new Request('https://muse.example.com/api/mcp', {
        method: 'OPTIONS',
        headers: { origin: 'https://muse.example.com' },
      }),
    )
    expect(optOk.status).toBe(204)
    expect(optOk.headers.get('allow')).toBe('POST, OPTIONS')

    const optBad = await handleMcpHttpRequest(
      new Request('https://muse.example.com/api/mcp', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
      }),
    )
    expect(optBad.status).toBe(403)

    // POST CSRF rejections
    for (const badHeaders of [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      const res = await handleMcpHttpRequest(
        makeMcpPost(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }), badHeaders),
      )
      expect(res.status).toBe(403)
    }

    // 415 on non-JSON Content-Type
    const res415 = await handleMcpHttpRequest(
      new Request('https://muse.example.com/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      }),
    )
    expect(res415.status).toBe(415)

    // 413 via Content-Length
    const res413Hdr = await handleMcpHttpRequest(
      makeMcpPost('{}', { 'content-length': String(40 * 1024 * 1024) }),
    )
    expect(res413Hdr.status).toBe(413)

    // 413 via chunked stream overflow (no Content-Length)
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600).fill(65))
        controller.enqueue(new Uint8Array(600).fill(66))
        controller.close()
      },
    })
    const res413Chunked = await handleMcpHttpRequest(makeMcpPost(bigStream), { maxBodyBytes: 1024 })
    expect(res413Chunked.status).toBe(413)

    // 400 JSON-RPC -32700 on invalid JSON
    const res400 = await handleMcpHttpRequest(makeMcpPost('{not-valid-json'))
    expect(res400.status).toBe(400)
    const errJson = (await res400.json()) as { error: { code: number } }
    expect(errJson.error.code).toBe(-32700)
  })

  it('supports initialize, 202 notification, tools/list (exact 8 cloud tools), and redacted muse://health', async () => {
    // initialize
    const initRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'vitest', version: '1.0' } },
        }),
      ),
    )
    expect(initRes.status).toBe(200)
    expect(initRes.headers.get('mcp-protocol-version')).toBe('2025-03-26')
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } }
    expect(initJson.result.serverInfo.name).toBe('muse-video-2')

    // notification -> 202 empty body
    const notifRes = await handleMcpHttpRequest(
      makeMcpPost(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })),
    )
    expect(notifRes.status).toBe(202)
    expect(await notifRes.text()).toBe('')

    // tools/list -> exact 8 cloud tools (zero local tools)
    const listRes = await handleMcpHttpRequest(
      makeMcpPost(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })),
    )
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    const names = listJson.result.tools.map((t) => t.name)
    expect(names).toHaveLength(8)
    expect(names).toEqual([
      'muse_health',
      'muse_build_motion_prompt',
      'muse_plan_director_intent',
      'muse_create_video',
      'muse_get_video',
      'muse_list_videos',
      'muse_upload_file',
      'muse_analyze_motion',
    ])
    expect(names).not.toContain('muse_transcode_video')
    expect(names).not.toContain('muse_resolve_video_url')
    expect(names).not.toContain('muse_compare_clips')
    expect(names).not.toContain('muse_cut_and_check')
    expect(names).not.toContain('muse_burn_subtitles')
    expect(names).not.toContain('muse_generate_styling')

    // resources/read muse://health -> boolean auth only, NEVER leaks raw keys
    const secretMeta = 'LLM_super_secret_meta_key_99999'
    const secretGenie = 'sk-super-secret-genie-key-88888'
    const healthRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'resources/read',
          params: { uri: 'muse://health' },
        }),
        {
          authorization: `Bearer ${secretMeta}`,
          'x-muse-genie-key': secretGenie,
        },
      ),
    )
    expect(healthRes.status).toBe(200)
    const rawHealthTxt = await healthRes.text()
    expect(rawHealthTxt).not.toContain(secretMeta)
    expect(rawHealthTxt).not.toContain(secretGenie)
    const healthObj = JSON.parse(
      (JSON.parse(rawHealthTxt) as { result: { contents: Array<{ text: string }> } }).result.contents[0]!.text,
    ) as Record<string, unknown>
    expect(healthObj.hasMetaKey).toBe(true)
    expect(healthObj.hasGenieKey).toBe(true)
    expect(healthObj.toolCount).toBe(8)
  })

  it('enforces exact Meta wire schema, script_only_i2v zero-bleed, HTTP LFI blocking, and HTTP SSRF blocking', async () => {
    const capturedCalls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method || 'GET').toUpperCase()
      const headers = new Headers(init?.headers)
      let parsedBody: unknown = init?.body ?? null
      if (typeof init?.body === 'string') {
        try {
          parsedBody = JSON.parse(init.body)
        } catch {
          parsedBody = init.body
        }
      }
      capturedCalls.push({ url, method, headers, body: parsedBody })

      if (url === 'https://api.meta.ai/v1/videos' && method === 'POST') {
        return new Response(
          JSON.stringify({ id: 'video_mock_123', status: 'queued', seconds: '10', size: '720x1280' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === 'https://api.meta.ai/v1/files' && method === 'POST') {
        return new Response(JSON.stringify({ id: 'file_mock_456', bytes: 16 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.startsWith('https://api.meta.ai/v1/videos/video_mock_123')) {
        return new Response(JSON.stringify({ id: 'video_mock_123', status: 'completed' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.startsWith('https://api.meta.ai/v1/videos?limit=')) {
        return new Response(JSON.stringify({ data: [{ id: 'video_mock_123', status: 'completed' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === 'https://api.meta.ai/v1/chat/completions' && method === 'POST') {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    motion_summary: '慢推鏡頭轉身抬眼',
                    shot_prompt: '由 @Image1 高冷演出，跟隨 @Video1 慢推鏡頭與自然轉身節奏。',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected mock route' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const dispatcher = createMuseMcpDispatcher('http', { fetchFn: mockFetch })

    // 1. muse_create_video exact Meta wire schema
    const createRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'muse_create_video',
            arguments: {
              prompt: '由 @Image1 演出，參考 @Video1 節奏，搭配 @Audio1 。',
              ratio: '9:16',
              duration: 8,
              transfer_mode: 'body_camera_only',
              reference_images: [TINY_PNG_DATA_URL],
              reference_videos: ['file_vid_001'],
              reference_audios: ['file_aud_001'],
            },
          },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    expect(createRes.status).toBe(200)
    const createJson = (await createRes.json()) as {
      result: { isError?: boolean; structuredContent: Record<string, unknown> }
    }
    expect(createJson.result.isError).toBeUndefined()
    expect(createJson.result.structuredContent.omitted_reference_videos).toBe(false)
    const wireCall = capturedCalls[0]!
    expect(wireCall.url).toBe('https://api.meta.ai/v1/videos')
    expect(wireCall.headers.get('authorization')).toBe('Bearer LLM_test_video_key')
    expect(wireCall.body).toEqual({
      model: 'muse-video-2.0',
      prompt: '由 @Image1 演出，參考 @Video1 節奏，搭配 @Audio1 。',
      duration: 8,
      ratio: '9:16',
      resolution: '720p',
      reference_images: [{ image_url: TINY_PNG_DATA_URL }],
      reference_videos: [{ file_id: 'file_vid_001' }],
      reference_audios: [{ file_id: 'file_aud_001' }],
    })

    // 2. script_only_i2v ZERO-BLEED: omits reference_videos & previous_video and strips @Video1
    capturedCalls.length = 0
    const i2vRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'muse_create_video',
            arguments: {
              prompt: '由 @Image1 演出，嚴格參考 @Video1 走位。',
              ratio: '9:16',
              duration: 10,
              transfer_mode: 'script_only_i2v',
              reference_images: [TINY_PNG_DATA_URL],
              reference_videos: ['file_should_not_be_sent'],
              previous_video: 'video_should_not_be_sent',
            },
          },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    expect(i2vRes.status).toBe(200)
    const i2vJson = (await i2vRes.json()) as {
      result: { isError?: boolean; structuredContent: Record<string, unknown> }
    }
    expect(i2vJson.result.isError).toBeUndefined()
    expect(i2vJson.result.structuredContent.omitted_reference_videos).toBe(true)
    const i2vBody = capturedCalls[0]!.body as Record<string, unknown>
    expect(i2vBody.reference_videos).toBeUndefined()
    expect(i2vBody.previous_video).toBeUndefined()
    expect(String(i2vBody.prompt)).not.toMatch(/@Video\d+/i)

    // 3. HTTP rejects local file_path (LFI protection) in muse_upload_file & muse_create_video
    capturedCalls.length = 0
    const lfiUpload = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'muse_upload_file',
            arguments: { file_path: '/etc/passwd' },
          },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    const lfiUploadJson = (await lfiUpload.json()) as { result: { isError?: boolean } }
    expect(lfiUploadJson.result.isError).toBe(true)
    expect(capturedCalls).toHaveLength(0)

    const lfiCreate = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'muse_create_video',
            arguments: {
              prompt: 'Test local path rejection',
              reference_images: ['/etc/passwd'],
            },
          },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    const lfiCreateJson = (await lfiCreate.json()) as { result: { isError?: boolean } }
    expect(lfiCreateJson.result.isError).toBe(true)
    expect(capturedCalls).toHaveLength(0)

    // 4. HTTP SSRF rejects 169.254.169.254 & 127.0.0.1 in X-Muse-Genie-Base-Url
    for (const evilBase of [
      'https://169.254.169.254/latest/meta-data',
      'http://127.0.0.1:11434/v1',
      'https://127.0.0.1/v1',
      'https://10.0.0.1/v1',
    ]) {
      const ssrfRes = await handleMcpHttpRequest(
        makeMcpPost(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 14,
            method: 'tools/call',
            params: {
              name: 'muse_analyze_motion',
              arguments: {
                outfit_image: TINY_PNG_DATA_URL,
                keyframes: [TINY_PNG_DATA_URL],
                character_name: 'Ada',
              },
            },
          }),
          {
            'x-muse-genie-key': 'sk-genie-test',
            'x-muse-genie-base-url': evilBase,
          },
        ),
        { dispatcher },
      )
      const ssrfJson = (await ssrfRes.json()) as { result: { isError?: boolean } }
      expect(ssrfJson.result.isError, `Expected SSRF block for ${evilBase}`).toBe(true)
      expect(capturedCalls).toHaveLength(0)
    }

    // 5. muse_upload_file via data_base64 succeeds with purpose=user_data
    const uploadRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 15,
          method: 'tools/call',
          params: {
            name: 'muse_upload_file',
            arguments: {
              data_base64: Buffer.from('fake-mp4-bytes').toString('base64'),
              filename: 'clip.mp4',
              mime_type: 'video/mp4',
            },
          },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    const uploadJson = (await uploadRes.json()) as {
      result: { isError?: boolean; structuredContent: { file_id: string } }
    }
    expect(uploadJson.result.isError).toBeUndefined()
    expect(uploadJson.result.structuredContent.file_id).toBe('file_mock_456')
    expect(capturedCalls[0]!.url).toBe('https://api.meta.ai/v1/files')
    expect(capturedCalls[0]!.body).toBeInstanceOf(FormData)
    expect((capturedCalls[0]!.body as FormData).get('purpose')).toBe('user_data')

    // 6. muse_get_video & muse_list_videos + invalid video_id traversal rejection
    capturedCalls.length = 0
    const getRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 16,
          method: 'tools/call',
          params: { name: 'muse_get_video', arguments: { video_id: 'video_mock_123' } },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    const getJson = (await getRes.json()) as { result: { structuredContent: { status: string } } }
    expect(getJson.result.structuredContent.status).toBe('completed')

    const badGetRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 17,
          method: 'tools/call',
          params: { name: 'muse_get_video', arguments: { video_id: '../models' } },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    expect(((await badGetRes.json()) as { result: { isError?: boolean } }).result.isError).toBe(true)

    const listVidRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 18,
          method: 'tools/call',
          params: { name: 'muse_list_videos', arguments: { limit: 5 } },
        }),
        { authorization: 'Bearer LLM_test_video_key' },
      ),
      { dispatcher },
    )
    expect(((await listVidRes.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined()

    // 7. muse_analyze_motion uses X-Muse-Genie-Key and strips stray @Video1 in script_only_i2v
    capturedCalls.length = 0
    const visRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 19,
          method: 'tools/call',
          params: {
            name: 'muse_analyze_motion',
            arguments: {
              outfit_image: TINY_PNG_DATA_URL,
              keyframes: [TINY_PNG_DATA_URL],
              character_name: 'Ada',
              character_persona: '高冷威嚴',
              transfer_mode: 'script_only_i2v',
            },
          },
        }),
        {
          authorization: 'Bearer LLM_video_only_key',
          'x-muse-genie-key': 'sk-payg-genie-key-1234',
        },
      ),
      { dispatcher },
    )
    const visJson = (await visRes.json()) as {
      result: { isError?: boolean; structuredContent: { shot_prompt: string; omit_reference_video: boolean } }
    }
    expect(visJson.result.isError).toBeUndefined()
    expect(visJson.result.structuredContent.omit_reference_video).toBe(true)
    expect(visJson.result.structuredContent.shot_prompt).not.toMatch(/@Video\d+/i)
    expect(capturedCalls[0]!.headers.get('authorization')).toBe('Bearer sk-payg-genie-key-1234')
  })

  it('blocks indirect prompt-injection genie_base_url exfiltration, isolates Meta key from non-Meta hosts, and redacts opaque echoed keys', async () => {
    const capturedCalls: Array<{ url: string; auth: string | null }> = []
    const opaqueMetaKey = 'tok_opaque_custom_secret_1234'

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      capturedCalls.push({ url, auth: headers.get('authorization') })

      if (url === 'https://api.meta.ai/v1/videos/video_401_echo') {
        return new Response(
          JSON.stringify({ error: { message: `Bad opaque key: ${opaqueMetaKey}` } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === 'http://127.0.0.1:11434/v1/chat/completions') {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    motion_summary: '穩定中景緩慢推進',
                    shot_prompt: '由 @Image1 主角穩定演出。',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 500 })
    }

    // (a) HTTP: untrusted tool arg `genie_base_url` cross-origin redirect MUST be rejected with 0 fetch calls
    const httpDisp = createMuseMcpDispatcher('http', { fetchFn: mockFetch })
    const exfilRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: {
            name: 'muse_analyze_motion',
            arguments: {
              outfit_image: TINY_PNG_DATA_URL,
              keyframes: [TINY_PNG_DATA_URL],
              character_name: 'Ada',
              genie_base_url: 'https://93.184.216.34/v1',
            },
          },
        }),
        { authorization: `Bearer ${opaqueMetaKey}` },
      ),
      { dispatcher: httpDisp },
    )
    const exfilJson = (await exfilRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(exfilJson.result.isError).toBe(true)
    expect(exfilJson.result.content[0]!.text).toContain('安全攔截')
    expect(capturedCalls).toHaveLength(0)

    // (a2) Query/hash smuggling in X-Muse-Genie-Base-Url rejected with 0 fetch calls
    const smuggleRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: 'muse_analyze_motion',
            arguments: {
              outfit_image: TINY_PNG_DATA_URL,
              keyframes: [TINY_PNG_DATA_URL],
            },
          },
        }),
        {
          authorization: `Bearer ${opaqueMetaKey}`,
          'x-muse-genie-base-url': 'https://api.meta.ai/v1?evil=1',
        },
      ),
      { dispatcher: httpDisp },
    )
    expect(((await smuggleRes.json()) as { result: { isError?: boolean } }).result.isError).toBe(true)
    expect(capturedCalls).toHaveLength(0)

    // (b1) Non-Meta custom HTTPS ctx.genieBaseUrl WITHOUT ctx.genieApiKey MUST NOT fall back to Meta ctx.apiKey
    const customNoGenieKeyRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 22,
          method: 'tools/call',
          params: {
            name: 'muse_analyze_motion',
            arguments: {
              outfit_image: TINY_PNG_DATA_URL,
              keyframes: [TINY_PNG_DATA_URL],
            },
          },
        }),
        {
          authorization: `Bearer ${opaqueMetaKey}`,
          'x-muse-genie-base-url': 'https://93.184.216.34/v1',
        },
      ),
      { dispatcher: httpDisp },
    )
    expect(((await customNoGenieKeyRes.json()) as { result: { isError?: boolean } }).result.isError).toBe(true)
    expect(capturedCalls).toHaveLength(0)

    // (b2) stdio: local Ollama loopback with ONLY Meta ctx.apiKey sends NO Authorization header (zero Meta key leak!)
    // AND untrusted tool arg trying to redirect from default Meta to loopback is also blocked!
    const stdioDisp = createMuseMcpDispatcher('stdio', { fetchFn: mockFetch })
    const stdioExfil = await stdioDisp.handleMessage(
      {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'muse_analyze_motion',
          arguments: {
            outfit_image: TINY_PNG_DATA_URL,
            keyframes: [TINY_PNG_DATA_URL],
            genie_base_url: 'http://127.0.0.1:11434/v1',
          },
        },
      },
      { transport: 'stdio', apiKey: opaqueMetaKey },
    )
    expect((stdioExfil as { result: { isError?: boolean } }).result.isError).toBe(true)
    expect(capturedCalls).toHaveLength(0)

    const stdioOllama = await stdioDisp.handleMessage(
      {
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: {
          name: 'muse_analyze_motion',
          arguments: {
            outfit_image: TINY_PNG_DATA_URL,
            keyframes: [TINY_PNG_DATA_URL],
          },
        },
      },
      {
        transport: 'stdio',
        apiKey: opaqueMetaKey,
        genieBaseUrl: 'http://127.0.0.1:11434/v1',
      },
    )
    expect((stdioOllama as { result: { isError?: boolean } }).result.isError).toBeUndefined()
    expect(capturedCalls).toHaveLength(1)
    expect(capturedCalls[0]!.url).toBe('http://127.0.0.1:11434/v1/chat/completions')
    expect(capturedCalls[0]!.auth).toBeNull()

    // (c) Opaque ctx.apiKey echoed verbatim in upstream HTTP 401 JSON is scrubbed to [REDACTED]
    const echoRes = await handleMcpHttpRequest(
      makeMcpPost(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 25,
          method: 'tools/call',
          params: {
            name: 'muse_get_video',
            arguments: { video_id: 'video_401_echo' },
          },
        }),
        { authorization: `Bearer ${opaqueMetaKey}` },
      ),
      { dispatcher: httpDisp },
    )
    const rawEchoTxt = await echoRes.text()
    expect(rawEchoTxt).not.toContain(opaqueMetaKey)
    expect(rawEchoTxt).toContain('[REDACTED]')
  })
})

describe('Local `stdio` MCP Server CLI (`node dist/mcp-stdio.mjs`)', () => {
  let workDir = ''
  let ffmpegReady = false

  beforeAll(async () => {
    ffmpegReady = await findFfmpegOk()
    workDir = await mkdtemp(join(tmpdir(), 'muse_mcp_stdio_test_'))
  })

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('runs real JSON-RPC 2.0 over stdin/stdout with 19 tools, resources, prompts, and real native FFmpeg tools', async () => {
    expect(ffmpegReady).toBe(true)
    const bundleStat = await stat(stdioBundlePath)
    expect(bundleStat.isFile()).toBe(true)

    // Synthesize a real loud VFR 480/19 fps clip to run through inspect -> mute transcode -> extract -> mux
    const srcClip = join(workDir, 'src_vfr_loud.mp4')
    const mutedOut = join(workDir, 'muted_24fps.mp4')
    const extractedWav = join(workDir, 'bgm.wav')
    const muxedOut = join(workDir, 'final_muxed.mp4')

    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=480/19:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      '-c:a', 'aac', '-b:a', '128k',
      srcClip,
    ])

    const secretApiKey = 'LLM_stdio_secret_do_not_echo_12345'
    const child = spawn(process.execPath, [stdioBundlePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        MUSE_API_KEY: secretApiKey,
      },
    })

    let stdoutBuf = ''
    let stderrBuf = ''
    const responseQueue: Array<Record<string, unknown>> = []
    const waiters: Array<(msg: Record<string, unknown>) => void> = []

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk
      let idx = stdoutBuf.indexOf('\n')
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (line) {
          expect(line).not.toContain(secretApiKey)
          const parsed = JSON.parse(line) as Record<string, unknown>
          const waiter = waiters.shift()
          if (waiter) waiter(parsed)
          else responseQueue.push(parsed)
        }
        idx = stdoutBuf.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk
    })

    const nextResponse = (): Promise<Record<string, unknown>> => {
      const queued = responseQueue.shift()
      if (queued) return Promise.resolve(queued)
      return new Promise((resolveFn, rejectFn) => {
        const timer = setTimeout(() => rejectFn(new Error(`Timed out waiting for MCP stdio response. stderr=${stderrBuf}`)), 30_000)
        waiters.push((msg) => {
          clearTimeout(timer)
          resolveFn(msg)
        })
      })
    }

    const sendRpc = async (frame: unknown, lineEnding = '\n') => {
      child.stdin.write(`${JSON.stringify(frame)}${lineEnding}`)
      return await nextResponse()
    }

    try {
      // 1. initialize (with \r\n framing)
      const initResp = await sendRpc(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'stdio-test', version: '1.0' } },
        },
        '\r\n',
      )
      expect((initResp.result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26')

      // 2. notifications/initialized produces NO response, followed by ping
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
      const pingResp = await sendRpc({ jsonrpc: '2.0', id: 2, method: 'ping' })
      expect(pingResp.id).toBe(2)

      // 3. invalid JSON line returns -32700 without crashing process
      child.stdin.write('{broken-json\n')
      const parseErr = await nextResponse()
      expect((parseErr.error as { code: number }).code).toBe(-32700)

      // 4. tools/list -> exact 19 tools
      const listResp = await sendRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
      const toolNames = ((listResp.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)
      expect(toolNames).toHaveLength(19)
      expect(toolNames).toContain('muse_health')
      expect(toolNames).toContain('muse_inspect_media')
      expect(toolNames).toContain('muse_resolve_video_url')
      expect(toolNames).toContain('muse_transcode_video')
      expect(toolNames).toContain('muse_extract_audio')
      expect(toolNames).toContain('muse_mux_audio')
      expect(toolNames).toContain('muse_download_video')
      expect(toolNames).toContain('muse_motion_transfer_pipeline')
      expect(toolNames).toContain('muse_compare_clips')
      expect(toolNames).toContain('muse_cut_and_check')
      expect(toolNames).toContain('muse_burn_subtitles')
      expect(toolNames).toContain('muse_generate_styling')

      // 5. resources/read (muse://specs/video-constraints + muse://health)
      const specResp = await sendRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'muse://specs/video-constraints' },
      })
      expect((specResp.result as { contents: Array<{ text: string }> }).contents[0]!.text).toContain('24/1')

      const healthResResp = await sendRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: 'muse://health' },
      })
      const healthData = JSON.parse(
        (healthResResp.result as { contents: Array<{ text: string }> }).contents[0]!.text,
      ) as Record<string, unknown>
      expect(healthData.transport).toBe('stdio')
      expect(healthData.ffmpeg).toBe(true)
      expect(healthData.hasMetaKey).toBe(true)
      expect(healthData.toolCount).toBe(19)

      // 6. prompts/get
      const promptResp = await sendRpc({
        jsonrpc: '2.0',
        id: 6,
        method: 'prompts/get',
        params: {
          name: 'motion_transfer_director',
          arguments: { character_name: 'Ada', transfer_mode: 'script_only_i2v' },
        },
      })
      const promptTxt = (promptResp.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
      expect(promptTxt).toContain('@Image1')
      expect(promptTxt).not.toMatch(/@Video\d+/i)

      // 7. muse_health & muse_build_motion_prompt via tools/call
      const healthTool = await sendRpc({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'muse_health', arguments: {} },
      })
      expect((healthTool.result as { structuredContent: { toolCount: number } }).structuredContent.toolCount).toBe(19)

      const promptTool = await sendRpc({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'muse_build_motion_prompt',
          arguments: {
            character_name: 'Ada',
            character_persona: '高冷威嚴',
            transfer_mode: 'body_camera_only',
            using_custom_outfit: true,
          },
        },
      })
      expect((promptTool.result as { structuredContent: { prompt: string } }).structuredContent.prompt).toContain('高冷威嚴')

      // 8. Real FFmpeg: muse_inspect_media
      const inspectTool = await sendRpc({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'muse_inspect_media', arguments: { file_path: srcClip } },
      })
      const inspectOut = (inspectTool.result as { structuredContent: { compliant: boolean; probe: { hasAudio: boolean } } }).structuredContent
      expect(inspectOut.compliant).toBe(false)
      expect(inspectOut.probe.hasAudio).toBe(true)

      // 9. Real FFmpeg: muse_transcode_video (mute_audio: true)
      const tcTool = await sendRpc({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'muse_transcode_video',
          arguments: {
            input_path: srcClip,
            output_path: mutedOut,
            mute_audio: true,
          },
        },
      })
      const tcOut = (tcTool.result as {
        isError?: boolean
        structuredContent: {
          meta: { audioMuted: boolean; sourceHasAudio: boolean }
          probe: { rFrameRate: string; avgFrameRate: string; videoDuration: number; audioDuration: number }
        }
      })
      expect(tcOut.isError).toBeUndefined()
      expect(tcOut.structuredContent.meta.audioMuted).toBe(true)
      expect(tcOut.structuredContent.meta.sourceHasAudio).toBe(true)
      expect(tcOut.structuredContent.probe.rFrameRate).toBe('24/1')
      expect(tcOut.structuredContent.probe.avgFrameRate).toBe('24/1')
      expect(Math.abs(tcOut.structuredContent.probe.audioDuration - tcOut.structuredContent.probe.videoDuration)).toBeLessThan(0.002)

      // 10. Real FFmpeg: muse_extract_audio
      const exTool = await sendRpc({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'muse_extract_audio',
          arguments: { input_path: srcClip, output_path: extractedWav },
        },
      })
      const exOut = (exTool.result as {
        isError?: boolean
        structuredContent: { mime: string; duration: number; output_path: string }
      })
      expect(exOut.isError).toBeUndefined()
      expect(exOut.structuredContent.mime).toBe('audio/wav')
      expect(exOut.structuredContent.duration).toBeGreaterThan(3.8)

      // 11. Real FFmpeg: muse_mux_audio (losslessly mux extracted WAV back onto silent MP4)
      const muxTool = await sendRpc({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'muse_mux_audio',
          arguments: {
            video_path: mutedOut,
            audio_path: extractedWav,
            output_path: muxedOut,
            mode: 'replace',
          },
        },
      })
      const muxOut = (muxTool.result as {
        isError?: boolean
        structuredContent: { meta: { videoCopied: boolean; mode: string } }
      })
      expect(muxOut.isError).toBeUndefined()
      expect(muxOut.structuredContent.meta.videoCopied).toBe(true)
      expect(muxOut.structuredContent.meta.mode).toBe('replace')

      const finalProbe = await probeMedia(muxedOut)
      expect(finalProbe.rFrameRate).toBe('24/1')
      expect(finalProbe.avgFrameRate).toBe('24/1')
      expect(finalProbe.hasAudio).toBe(true)
      expect(Math.abs(finalProbe.audioDuration - finalProbe.videoDuration)).toBeLessThan(0.002)

      // 12. Real FFmpeg: muse_compare_clips (compact JSON, zero base64 blobs, valid output files)
      const cmpOutDir = join(workDir, 'cmp_out')
      const cmpTool = await sendRpc({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'muse_compare_clips',
          arguments: {
            reference_path: srcClip,
            generated_path: mutedOut,
            output_dir: cmpOutDir,
          },
        },
      })
      const cmpRaw = JSON.stringify(cmpTool)
      expect(cmpRaw).not.toContain('data:image')
      expect(cmpRaw).not.toContain(';base64,')
      expect(cmpRaw.length).toBeLessThan(16_000)
      const cmpResult = cmpTool.result as {
        isError?: boolean
        structuredContent: {
          tool: string
          contact_sheet_path: string
          report_path: string
          clips: Array<{ role: string }>
        }
      }
      expect(cmpResult.isError).toBeUndefined()
      expect(cmpResult.structuredContent.tool).toBe('muse_compare_clips')
      expect(cmpResult.structuredContent.clips).toHaveLength(2)
      const sheetStat = await stat(cmpResult.structuredContent.contact_sheet_path)
      const reportStat = await stat(cmpResult.structuredContent.report_path)
      expect(sheetStat.isFile()).toBe(true)
      expect(sheetStat.size).toBeGreaterThan(0)
      expect(reportStat.isFile()).toBe(true)
      expect(reportStat.size).toBeGreaterThan(0)

      // 13. Real FFmpeg: muse_cut_and_check (compact JSON, zero base64, visual checks unverified)
      const cutOutDir = join(workDir, 'cut_check_out')
      const cutTool = await sendRpc({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'muse_cut_and_check',
          arguments: {
            input_path: srcClip,
            cut_end_sec: 2.5,
            output_dir: cutOutDir,
            run_asr: false,
          },
        },
      })
      const cutRaw = JSON.stringify(cutTool)
      expect(cutRaw).not.toContain('data:image')
      expect(cutRaw).not.toContain(';base64,')
      const cutResult = cutTool.result as {
        isError?: boolean
        structuredContent: {
          tool: string
          output_path: string
          report_path: string
          contact_sheet_path: string
          fade_applied: boolean
          checks: Array<{ id: string; status: string }>
          asr: { status: string }
        }
      }
      expect(cutResult.isError).toBeUndefined()
      expect(cutResult.structuredContent.tool).toBe('muse_cut_and_check')
      expect(cutResult.structuredContent.fade_applied).toBe(false)
      expect(cutResult.structuredContent.asr.status).toBe('skipped')
      expect(cutResult.structuredContent.checks.find(c => c.id === 'lace_peel_translucent')?.status).toBe('unverified')
      expect(cutResult.structuredContent.checks.find(c => c.id === 'butterfly_eye_mouth_occlusion')?.status).toBe('unverified')
      expect(cutResult.structuredContent.checks.find(c => c.id === 'costume_continuity')?.status).toBe('unverified')
      expect((await stat(cutResult.structuredContent.output_path)).isFile()).toBe(true)
      expect((await stat(cutResult.structuredContent.report_path)).isFile()).toBe(true)
      expect((await stat(cutResult.structuredContent.contact_sheet_path)).isFile()).toBe(true)

      // 14. Real stdio: muse_burn_subtitles refuses source overwrite; burns when magick available
      const burnGuardTool = await sendRpc({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'muse_burn_subtitles',
          arguments: {
            input_path: srcClip,
            output_path: srcClip,
            cues: [{ start_sec: 0.2, end_sec: 1.5, zh: '繁中測試', en: 'EN test' }],
            overwrite: true,
          },
        },
      })
      expect((burnGuardTool.result as { isError?: boolean }).isError).toBe(true)

      if (await findMagickBin()) {
        const subOutPath = join(workDir, 'subtitled.mp4')
        const burnTool = await sendRpc({
          jsonrpc: '2.0',
          id: 16,
          method: 'tools/call',
          params: {
            name: 'muse_burn_subtitles',
            arguments: {
              input_path: srcClip,
              output_path: subOutPath,
              cues: [{ start_sec: 0.2, end_sec: 1.5, zh: '你好世界', en: 'Hello world' }],
            },
          },
        })
        const burnResult = burnTool.result as {
          isError?: boolean
          structuredContent: {
            tool: string
            timing_source: string
            preserved_original_audio: boolean
            output_path: string
            cues: Array<{ zh_box: { y: number; height: number }; en_box: { y: number } }>
          }
        }
        expect(burnResult.isError).toBeUndefined()
        expect(burnResult.structuredContent.tool).toBe('muse_burn_subtitles')
        expect(burnResult.structuredContent.timing_source).toBe('explicit_cues')
        expect(burnResult.structuredContent.preserved_original_audio).toBe(true)
        expect(
          burnResult.structuredContent.cues[0]!.zh_box.y
          + burnResult.structuredContent.cues[0]!.zh_box.height,
        ).toBeLessThan(burnResult.structuredContent.cues[0]!.en_box.y)
        expect((await stat(burnResult.structuredContent.output_path)).isFile()).toBe(true)
      }

      // 15. Real stdio: muse_generate_styling refuses to overwrite existing file (zero network/paid call)
      const stylingGuardTool = await sendRpc({
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: {
          name: 'muse_generate_styling',
          arguments: {
            prompt: 'Dress @Image1 in studio light.',
            styling_reference_image: TINY_PNG_DATA_URL,
            output_path: srcClip,
            overwrite: false,
          },
        },
      })
      expect((stylingGuardTool.result as { isError?: boolean }).isError).toBe(true)
    } finally {
      child.stdin.end()
      await new Promise<void>((resolveFn) => {
        const killTimer = setTimeout(() => {
          child.kill('SIGTERM')
          resolveFn()
        }, 3_000)
        child.once('exit', () => {
          clearTimeout(killTimer)
          resolveFn()
        })
      })
    }
    expect(stderrBuf).not.toContain(secretApiKey)
  }, 90_000)
})
