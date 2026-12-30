import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { JsonRpcResponse, McpRequestContext, McpToolResult } from '#shared/mcp/types'
import {
  decodeGeneratedImageBase64,
  inspectImageBytes,
  mapAspectRatioToSize,
} from '../server/utils/generate-styling'
import { createMuseMcpDispatcher, listMuseMcpToolNames } from '../server/utils/mcp-tools'

function makePngBytes(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  // IHDR chunk length = 13
  buf.set([0x00, 0x00, 0x00, 0x0d], 8)
  buf.set([0x49, 0x48, 0x44, 0x52], 12) // "IHDR"
  const dv = new DataView(buf.buffer)
  dv.setUint32(16, width, false)
  dv.setUint32(20, height, false)
  return buf
}

function makeJpegBytes(width: number, height: number, sofMarker = 0xc0): Uint8Array {
  // SOI + APP0 (length 4) + SOF (length 11: len(2) + prec(1) + h(2) + w(2) + nf(1) + comp(3)) + EOI
  const buf = new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 dummy
    0xff, sofMarker, 0x00, 0x0b, 0x08, // SOF0/SOF2
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ])
  return buf
}

function makeWebpVp8Bytes(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30)
  buf.set(Buffer.from('RIFF', 'ascii'), 0)
  new DataView(buf.buffer).setUint32(4, 22, true)
  buf.set(Buffer.from('WEBP', 'ascii'), 8)
  buf.set(Buffer.from('VP8 ', 'ascii'), 12)
  new DataView(buf.buffer).setUint32(16, 10, true)
  buf.set([0x9d, 0x01, 0x2a], 23)
  new DataView(buf.buffer).setUint16(26, width & 0x3fff, true)
  new DataView(buf.buffer).setUint16(28, height & 0x3fff, true)
  return buf
}

function makeWebpVp8lBytes(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(25)
  buf.set(Buffer.from('RIFF', 'ascii'), 0)
  new DataView(buf.buffer).setUint32(4, 17, true)
  buf.set(Buffer.from('WEBP', 'ascii'), 8)
  buf.set(Buffer.from('VP8L', 'ascii'), 12)
  new DataView(buf.buffer).setUint32(16, 5, true)
  buf[20] = 0x2f
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0
  new DataView(buf.buffer).setUint32(21, bits, true)
  return buf
}

function makeWebpVp8xBytes(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30)
  buf.set(Buffer.from('RIFF', 'ascii'), 0)
  new DataView(buf.buffer).setUint32(4, 22, true)
  buf.set(Buffer.from('WEBP', 'ascii'), 8)
  buf.set(Buffer.from('VP8X', 'ascii'), 12)
  new DataView(buf.buffer).setUint32(16, 10, true)
  const wm = width - 1
  const hm = height - 1
  buf[24] = wm & 0xff
  buf[25] = (wm >> 8) & 0xff
  buf[26] = (wm >> 16) & 0xff
  buf[27] = hm & 0xff
  buf[28] = (hm >> 8) & 0xff
  buf[29] = (hm >> 16) & 0xff
  return buf
}

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`

async function callStyling(
  dispatcher: ReturnType<typeof createMuseMcpDispatcher>,
  args: Record<string, unknown>,
  ctx: Partial<McpRequestContext> = {},
): Promise<McpToolResult> {
  const rpc = (await dispatcher.handleMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'muse_generate_styling', arguments: args },
    },
    { transport: 'stdio', apiKey: 'LLM_test_styling_key', ...ctx },
  )) as JsonRpcResponse
  expect(rpc.error).toBeUndefined()
  return rpc.result as McpToolResult
}

describe('generate-styling pure helpers (`server/utils/generate-styling.ts`)', () => {
  it('maps supported aspect ratios to exact muse-image-2.0 pixel sizes and rejects invalid ones', () => {
    expect(mapAspectRatioToSize('9:16')).toEqual({
      aspectRatio: '9:16',
      size: '720x1280',
      width: 720,
      height: 1280,
    })
    expect(mapAspectRatioToSize('16:9')).toEqual({
      aspectRatio: '16:9',
      size: '1280x720',
      width: 1280,
      height: 720,
    })
    expect(mapAspectRatioToSize('1:1')).toEqual({
      aspectRatio: '1:1',
      size: '720x720',
      width: 720,
      height: 720,
    })
    expect(mapAspectRatioToSize('3:4')).toEqual({
      aspectRatio: '3:4',
      size: '720x960',
      width: 720,
      height: 960,
    })
    expect(mapAspectRatioToSize('4:3')).toEqual({
      aspectRatio: '4:3',
      size: '960x720',
      width: 960,
      height: 720,
    })
    expect(mapAspectRatioToSize('21:9')).toEqual({
      aspectRatio: '21:9',
      size: '1680x720',
      width: 1680,
      height: 720,
    })
    expect(() => mapAspectRatioToSize('5:2')).toThrow(/aspect_ratio/)
    expect(() => mapAspectRatioToSize('')).toThrow(/aspect_ratio/)
  })

  it('detects PNG, JPEG (SOF0 & SOF2), and WebP (VP8, VP8L, VP8X) formats and dimensions accurately', () => {
    expect(inspectImageBytes(makePngBytes(720, 1280))).toEqual({
      format: 'png',
      mimeType: 'image/png',
      width: 720,
      height: 1280,
    })
    expect(inspectImageBytes(makeJpegBytes(1080, 1920, 0xc0))).toEqual({
      format: 'jpeg',
      mimeType: 'image/jpeg',
      width: 1080,
      height: 1920,
    })
    expect(inspectImageBytes(makeJpegBytes(960, 720, 0xc2))).toEqual({
      format: 'jpeg',
      mimeType: 'image/jpeg',
      width: 960,
      height: 720,
    })
    expect(inspectImageBytes(makeWebpVp8Bytes(720, 1280))).toEqual({
      format: 'webp',
      mimeType: 'image/webp',
      width: 720,
      height: 1280,
    })
    expect(inspectImageBytes(makeWebpVp8lBytes(1280, 720))).toEqual({
      format: 'webp',
      mimeType: 'image/webp',
      width: 1280,
      height: 720,
    })
    expect(inspectImageBytes(makeWebpVp8xBytes(2048, 1152))).toEqual({
      format: 'webp',
      mimeType: 'image/webp',
      width: 2048,
      height: 1152,
    })

    expect(() => inspectImageBytes(new Uint8Array([1, 2, 3, 4]))).toThrow()
    expect(() => inspectImageBytes(Buffer.from('not an image', 'utf8'))).toThrow()
    expect(() => decodeGeneratedImageBase64('***not-base64***')).toThrow()
    expect(() => decodeGeneratedImageBase64('')).toThrow()
    expect(decodeGeneratedImageBase64(`data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`)).toEqual(
      new Uint8Array(TINY_PNG_BYTES),
    )
  })
})

describe('muse_generate_styling MCP tool (mocked fetch, zero real network/paid calls)', () => {
  let workDir = ''
  let styleFile = ''
  let faceFile = ''
  let txtFile = ''

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'muse_styling_test_'))
    styleFile = join(workDir, 'styling-ref.png')
    faceFile = join(workDir, 'face-baseline.jpg')
    txtFile = join(workDir, 'not-an-image.txt')
    await writeFile(styleFile, TINY_PNG_BYTES)
    await writeFile(faceFile, makeJpegBytes(64, 64))
    await writeFile(txtFile, 'plain text')
  })

  afterAll(async () => {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('registers in stdio tools/list with documented @Image1/@Image2/@Image3 order and stays absent on HTTP', async () => {
    expect(listMuseMcpToolNames('stdio')).toContain('muse_generate_styling')
    expect(listMuseMcpToolNames('http')).not.toContain('muse_generate_styling')

    const stdioDisp = createMuseMcpDispatcher('stdio')
    const stdioList = (await stdioDisp.handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { transport: 'stdio' },
    )) as JsonRpcResponse
    const stdioTools = (
      stdioList.result as {
        tools: Array<{
          name: string
          description: string
          inputSchema: {
            required: string[]
            additionalProperties: boolean
            properties: Record<string, unknown>
          }
        }>
      }
    ).tools
    const tool = stdioTools.find((t) => t.name === 'muse_generate_styling')
    expect(tool).toBeDefined()
    expect(tool!.description).toContain('/v1/images/edits')
    expect(tool!.description).toContain('/v1/images/generations')
    expect(tool!.description).toContain('@Image1')
    expect(tool!.description).toContain('@Image2')
    expect(tool!.description).toContain('@Image3')
    expect(tool!.inputSchema.required).toEqual([
      'prompt',
      'styling_reference_image',
      'output_path',
    ])
    expect(tool!.inputSchema.additionalProperties).toBe(false)
    expect(Object.keys(tool!.inputSchema.properties).sort()).toEqual([
      'aspect_ratio',
      'bust_baseline_image',
      'face_baseline_image',
      'model',
      'output_path',
      'overwrite',
      'prompt',
      'styling_reference_image',
    ])

    const httpDisp = createMuseMcpDispatcher('http')
    const httpList = (await httpDisp.handleMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { transport: 'http' },
    )) as JsonRpcResponse
    const httpNames = (httpList.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)
    expect(httpNames).toHaveLength(8)
    expect(httpNames).not.toContain('muse_generate_styling')
  })

  it('validates inputs strictly before making any fetch call', async () => {
    let fetchCount = 0
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1
      throw new Error('fetch must not be called on invalid input')
    }
    const disp = createMuseMcpDispatcher('stdio', { fetchFn: mockFetch })
    const outPath = join(workDir, 'invalid-should-not-exist.png')

    const badCases: Array<{ args: Record<string, unknown>; ctx?: Partial<McpRequestContext> }> = [
      { args: { prompt: '   ', styling_reference_image: styleFile, output_path: outPath } },
      { args: { prompt: 'test', styling_reference_image: '', output_path: outPath } },
      { args: { prompt: 'test', styling_reference_image: styleFile, output_path: '   ' } },
      {
        args: {
          prompt: 'test',
          styling_reference_image: styleFile,
          output_path: outPath,
          aspect_ratio: '5:2',
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: styleFile,
          output_path: outPath,
          overwrite: 'yes',
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: styleFile,
          output_path: outPath,
          model: '   ',
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: join(workDir, 'missing.png'),
          output_path: outPath,
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: txtFile,
          output_path: outPath,
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: 'data:text/plain;base64,aGVsbG8=',
          output_path: outPath,
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: 'http://127.0.0.1/ref.png',
          output_path: outPath,
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: 'https://169.254.169.254/latest/meta-data/ref.png',
          output_path: outPath,
        },
      },
      {
        args: {
          prompt: 'test',
          styling_reference_image: styleFile,
          output_path: outPath,
        },
        ctx: { apiKey: '' },
      },
    ]

    for (const c of badCases) {
      const res = await callStyling(disp, c.args, c.ctx)
      expect(res.isError, `Expected error for ${JSON.stringify(c.args)}`).toBe(true)
    }
    expect(fetchCount).toBe(0)
    await expect(stat(outPath)).rejects.toThrow()
  })

  it('sends POST /v1/images/edits with stable reference ordering, mixed input forms, and writes real WebP/PNG/JPEG bytes creating parent dirs', async () => {
    const captured: Array<{ url: string; method: string; auth: string | null; body: Record<string, unknown> }> = []
    const webpBytes = makeWebpVp8xBytes(720, 1280)
    const jpegBytes = makeJpegBytes(1280, 720)
    const pngBytes = makePngBytes(720, 720)
    let nextBytes: Uint8Array = webpBytes

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      captured.push({
        url,
        method: (init?.method || 'GET').toUpperCase(),
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      })
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(nextBytes).toString('base64') }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const disp = createMuseMcpDispatcher('stdio', { fetchFn: mockFetch })

    // Case 1: All 3 references (local file + data URL + public HTTPS IP literal), nested parent dir, .png filename but WebP response
    const out1 = join(workDir, 'nested', 'deep', 'styling-out.png')
    const res1 = await callStyling(disp, {
      prompt: 'Dress @Image2 with the outfit from @Image1 and body proportions of @Image3.',
      styling_reference_image: styleFile,
      face_baseline_image: TINY_PNG_DATA_URL,
      bust_baseline_image: 'https://93.184.216.34/bust.jpg',
      output_path: out1,
    })

    expect(res1.isError).toBeUndefined()
    expect(JSON.stringify(res1)).not.toContain('b64_json')
    expect(JSON.stringify(res1)).not.toContain(Buffer.from(webpBytes).toString('base64'))

    const call1 = captured[0]!
    expect(call1.url).toBe('https://api.meta.ai/v1/images/edits')
    expect(call1.method).toBe('POST')
    expect(call1.auth).toBe('Bearer LLM_test_styling_key')
    expect(call1.body).toEqual({
      model: 'muse-image-2.0',
      prompt: 'Dress @Image2 with the outfit from @Image1 and body proportions of @Image3.',
      images: [
        { image_url: TINY_PNG_DATA_URL },
        { image_url: TINY_PNG_DATA_URL },
        { image_url: 'https://93.184.216.34/bust.jpg' },
      ],
      size: '720x1280',
      n: 1,
      response_format: 'b64_json',
    })

    expect(new Uint8Array(await readFile(out1))).toEqual(webpBytes)
    expect(res1.structuredContent).toEqual({
      tool: 'muse_generate_styling',
      output_path: out1,
      bytes: webpBytes.byteLength,
      width: 720,
      height: 1280,
      format: 'webp',
      mime_type: 'image/webp',
      model: 'muse-image-2.0',
      aspect_ratio: '9:16',
      size: '720x1280',
      endpoint: '/v1/images/edits',
      used_genie_fallback: false,
      reference_images_supported: true,
      reference_inputs: {
        styling_reference_image: true,
        face_baseline_image: true,
        bust_baseline_image: true,
      },
      reference_image_order: [
        { index: 1, tag: '@Image1', role: 'styling_reference_image', source_type: 'local_file' },
        { index: 2, tag: '@Image2', role: 'face_baseline_image', source_type: 'data_url' },
        { index: 3, tag: '@Image3', role: 'bust_baseline_image', source_type: 'https_url' },
      ],
    })

    // Case 2: Styling + bust (no face) -> bust becomes @Image2, 16:9 JPEG + custom model
    nextBytes = jpegBytes
    const out2 = join(workDir, 'out-16x9.jpg')
    const res2 = await callStyling(disp, {
      prompt: 'Apply @Image1 onto @Image2.',
      styling_reference_image: styleFile,
      bust_baseline_image: faceFile,
      aspect_ratio: '16:9',
      model: 'muse-image-2.0-custom',
      output_path: out2,
    })
    expect(res2.isError).toBeUndefined()
    expect(captured[1]!.body.model).toBe('muse-image-2.0-custom')
    expect(captured[1]!.body.size).toBe('1280x720')
    expect((captured[1]!.body.images as unknown[])).toHaveLength(2)
    expect(res2.structuredContent).toMatchObject({
      format: 'jpeg',
      width: 1280,
      height: 720,
      model: 'muse-image-2.0-custom',
      aspect_ratio: '16:9',
      reference_inputs: {
        styling_reference_image: true,
        face_baseline_image: false,
        bust_baseline_image: true,
      },
      reference_image_order: [
        { index: 1, tag: '@Image1', role: 'styling_reference_image', source_type: 'local_file' },
        { index: 2, tag: '@Image2', role: 'bust_baseline_image', source_type: 'local_file' },
      ],
    })

    // Case 3: Styling only, PNG output, remaining ratios
    nextBytes = pngBytes
    const ratios: Array<[string, string]> = [
      ['1:1', '720x720'],
      ['3:4', '720x960'],
      ['4:3', '960x720'],
      ['21:9', '1680x720'],
    ]
    for (const [ratio, expectedSize] of ratios) {
      const idx = captured.length
      const outR = join(workDir, `out-${ratio.replace(':', 'x')}.png`)
      const resR = await callStyling(disp, {
        prompt: 'Single styling ref @Image1',
        styling_reference_image: TINY_PNG_DATA_URL,
        aspect_ratio: ratio,
        output_path: outR,
      })
      expect(resR.isError).toBeUndefined()
      expect(captured[idx]!.body.size).toBe(expectedSize)
      expect((captured[idx]!.body.images as unknown[])).toHaveLength(1)
      expect(resR.structuredContent).toMatchObject({
        format: 'png',
        width: 720,
        height: 720,
        aspect_ratio: ratio,
        reference_inputs: {
          styling_reference_image: true,
          face_baseline_image: false,
          bust_baseline_image: false,
        },
      })
    }
  })

  it('refuses to overwrite existing files by default, allows overwrite=true, and never overwrites local input images or directories', async () => {
    const existingOut = join(workDir, 'existing.png')
    const originalContent = Buffer.from('original-bytes', 'utf8')
    await writeFile(existingOut, originalContent)

    const replacementBytes = makePngBytes(720, 1280)
    let fetchCount = 0
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(replacementBytes).toString('base64') }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    const disp = createMuseMcpDispatcher('stdio', { fetchFn: mockFetch })

    // Default overwrite=false -> error, 0 fetch calls, original bytes intact
    const refusedDefault = await callStyling(disp, {
      prompt: 'test',
      styling_reference_image: styleFile,
      output_path: existingOut,
    })
    expect(refusedDefault.isError).toBe(true)
    expect(refusedDefault.content[0]!.text).toContain('overwrite')
    expect(fetchCount).toBe(0)
    expect(await readFile(existingOut)).toEqual(originalContent)

    // Explicit overwrite=false -> error, 0 fetch calls
    const refusedExplicit = await callStyling(disp, {
      prompt: 'test',
      styling_reference_image: styleFile,
      output_path: existingOut,
      overwrite: false,
    })
    expect(refusedExplicit.isError).toBe(true)
    expect(fetchCount).toBe(0)

    // Colliding with input reference image even with overwrite=true -> error, 0 fetch calls
    const refusedInput = await callStyling(disp, {
      prompt: 'test',
      styling_reference_image: styleFile,
      output_path: styleFile,
      overwrite: true,
    })
    expect(refusedInput.isError).toBe(true)
    expect(fetchCount).toBe(0)

    // Output path is a directory -> error, 0 fetch calls
    const refusedDir = await callStyling(disp, {
      prompt: 'test',
      styling_reference_image: styleFile,
      output_path: workDir,
      overwrite: true,
    })
    expect(refusedDir.isError).toBe(true)
    expect(fetchCount).toBe(0)

    // overwrite=true on non-input file -> succeeds and replaces bytes
    const allowed = await callStyling(disp, {
      prompt: 'test',
      styling_reference_image: styleFile,
      output_path: existingOut,
      overwrite: true,
    })
    expect(allowed.isError).toBeUndefined()
    expect(fetchCount).toBe(1)
    expect(new Uint8Array(await readFile(existingOut))).toEqual(replacementBytes)
  })

  it('retries with genieApiKey on 403 client_attestation_denied only when targeting official api.meta.ai', async () => {
    const pngBytes = makePngBytes(720, 1280)
    const authHeaders: Array<string | null> = []
    let mode: 'fallback-ok' | 'no-genie' | 'third-party-base' = 'fallback-ok'

    const mockFetch: typeof fetch = async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization')
      authHeaders.push(auth)
      if (mode === 'fallback-ok' && auth === 'Bearer payg_genie_key_ok') {
        return new Response(
          JSON.stringify({ data: [{ b64_json: Buffer.from(pngBytes).toString('base64') }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 'client_attestation_denied',
            message: 'Muse Code key denied on this endpoint',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const disp = createMuseMcpDispatcher('stdio', { fetchFn: mockFetch })

    // Fallback succeeds
    const outOk = join(workDir, 'fallback-ok.png')
    const okRes = await callStyling(
      disp,
      { prompt: 'test', styling_reference_image: styleFile, output_path: outOk },
      { apiKey: 'sub_key_primary', genieApiKey: 'payg_genie_key_ok' },
    )
    expect(okRes.isError).toBeUndefined()
    expect(okRes.structuredContent?.used_genie_fallback).toBe(true)
    expect(authHeaders).toEqual(['Bearer sub_key_primary', 'Bearer payg_genie_key_ok'])
    expect(new Uint8Array(await readFile(outOk))).toEqual(pngBytes)

    // No genie key -> propagates 403 without retry
    authHeaders.length = 0
    mode = 'no-genie'
    const outNoKey = join(workDir, 'fallback-nokey.png')
    const noKeyRes = await callStyling(
      disp,
      { prompt: 'test', styling_reference_image: styleFile, output_path: outNoKey },
      { apiKey: 'sub_key_primary' },
    )
    expect(noKeyRes.isError).toBe(true)
    expect(noKeyRes.content[0]!.text).toContain('client_attestation_denied')
    expect(authHeaders).toEqual(['Bearer sub_key_primary'])
    await expect(stat(outNoKey)).rejects.toThrow()

    // Non-Meta genieBaseUrl -> MUST NOT send third-party genieApiKey to api.meta.ai
    authHeaders.length = 0
    mode = 'third-party-base'
    const outThirdParty = join(workDir, 'fallback-thirdparty.png')
    const tpRes = await callStyling(
      disp,
      { prompt: 'test', styling_reference_image: styleFile, output_path: outThirdParty },
      {
        apiKey: 'sub_key_primary',
        genieApiKey: 'ollama_or_third_party_secret',
        genieBaseUrl: 'http://127.0.0.1:11434/v1',
      },
    )
    expect(tpRes.isError).toBe(true)
    expect(authHeaders).toEqual(['Bearer sub_key_primary'])
    await expect(stat(outThirdParty)).rejects.toThrow()
  })

  it('propagates API errors, aborts 3xx redirects, rejects missing/corrupt image payloads, and redacts echoed secrets', async () => {
    const opaquePrimary = 'tok_opaque_styling_primary_777'
    const opaqueGenie = 'tok_opaque_styling_genie_888'
    let scenario: 'http400' | 'http401-echo' | 'http500' | 'redirect' | 'missing-b64' | 'corrupt-bytes' = 'http400'

    const mockFetch: typeof fetch = async () => {
      if (scenario === 'http400') {
        return new Response(
          JSON.stringify({ error: { code: 'invalid_size', message: 'Bad size parameter' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (scenario === 'http401-echo') {
        return new Response(
          JSON.stringify({ error: { message: `Echo ${opaquePrimary} and ${opaqueGenie}` } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (scenario === 'http500') {
        return new Response('Internal error', { status: 500 })
      }
      if (scenario === 'redirect') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })
      }
      if (scenario === 'missing-b64') {
        return new Response(JSON.stringify({ data: [{}] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from('not-a-valid-image').toString('base64') }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const disp = createMuseMcpDispatcher('stdio', { fetchFn: mockFetch })
    const outPath = join(workDir, 'error-should-not-write.png')

    for (const s of ['http400', 'http401-echo', 'http500', 'redirect', 'missing-b64', 'corrupt-bytes'] as const) {
      scenario = s
      const res = await callStyling(
        disp,
        { prompt: 'test', styling_reference_image: styleFile, output_path: outPath },
        { apiKey: opaquePrimary, genieApiKey: opaqueGenie },
      )
      expect(res.isError, `Expected error for scenario ${s}`).toBe(true)
      expect(res.content[0]!.text).not.toContain(opaquePrimary)
      expect(res.content[0]!.text).not.toContain(opaqueGenie)
      if (s === 'http400') {
        expect(res.content[0]!.text).toContain('invalid_size')
      }
      if (s === 'http401-echo') {
        expect(res.content[0]!.text).toContain('[REDACTED]')
      }
    }

    await expect(stat(outPath)).rejects.toThrow()
  })
})
