/**
 * Dual-Transport Muse Video 2.0 MCP tool registry & dispatcher factory.
 *
 * CRITICAL: ZERO top-level `node:*` imports so `NITRO_PRESET=cloudflare_module`
 * bundles and runs cleanly on Cloudflare Workers with zero `workerd` crashes.
 * Local native media tools (11 tools) are registered ONLY on `stdio` + Node runtime
 * and lazily import `./native-media`, `./clip-compare`, `./cut-and-check`, `./burn-subtitles`, `./generate-styling`, and Node built-ins via `./runtime`.
 */

import {
  createBuiltinSharedTools,
  createMcpDispatcher,
  mcpTextResult,
  redactSecretText,
} from '#shared/mcp/protocol'
import type {
  McpDispatcher,
  McpRegisteredResource,
  McpRegisteredTool,
  McpRequestContext,
  McpToolResult,
  McpTransportMode,
} from '#shared/mcp/types'
import type {
  BlobSliceable,
  MotionAudioMode,
  MotionSceneMode,
  MotionTransferMode,
  MuxAudioMode,
  RatioKey,
} from '#shared/types/media'
import { buildMotionTransferPrompt, clampMotionDuration } from '#shared/utils/motion-prompt'
import {
  buildFfmpegCmd,
  getVideoSpecIssues,
  isRatioKey,
  parseMp4Meta,
  validateRemoteId,
} from '#shared/utils/mp4-meta'
import { buildMetaUpstreamUrl, isAllowedMetaPath, META_PROXY_MAX_BODY_BYTES } from './meta-proxy'
import {
  isCloudflareRuntime,
  loadNodeChildProcess,
  loadNodeFsPromises,
  loadNodeOs,
  loadNodePath,
} from './runtime'
import { validatePublicHttpsUrl } from './ssrf'

const META_VIDEO_MODEL = 'muse-video-2.0'
const DEFAULT_GENIE_MODEL = 'muse-ember-1.1'
const DEFAULT_GENIE_BASE_URL = 'https://api.meta.ai/v1'
const MAX_BASE64_UPLOAD_BYTES = 24 * 1024 * 1024
const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024

const RATIO_KEYS: readonly RatioKey[] = ['16:9', '9:16', '21:9', '4:3', '3:4', '1:1']
const TRANSFER_MODES: readonly MotionTransferMode[] = [
  'body_camera_only',
  'script_only_i2v',
  'full_performance',
]
const AUDIO_MODES: readonly MotionAudioMode[] = [
  'original_audio',
  'motion_only',
  'character_voice',
]
const SCENE_MODES: readonly MotionSceneMode[] = ['keep_scene', 'custom_scene']

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  ...IMAGE_MIME_BY_EXT,
}

const MT_VISION_SYS =
  'You are an expert cinema director for Meta muse-video-2.0 Motion Transfer. ' +
  'You are shown a target character reference portrait (@Image1) followed by chronological keyframes sampled from a SILENT motion-only choreography/camera reference video (@Video1 — original audio has been stripped from @Video1; sound comes ONLY from @Audio1 when specified, or newly generated ambient sound). ' +
  'Return ONLY valid JSON matching the schema. ' +
  'CRITICAL STYLE & PERSONA LOCK: Inspect @Image1 carefully for its exact art style, rendering medium, texture, lighting aesthetic, and color palette, and LOCK @Image1 as the SOLE MASTER VISUAL STYLE of the entire generated video. Completely ignore @Video1\'s art style, rendering medium, color palette, lighting, and character appearance. ' +
  'STRICTLY HONOR THE REQUESTED TRANSFER MODE: ' +
  '(1) body_camera_only (default Persona Lock): extract ONLY body rhythm, choreography pacing, posture shifts, and camera movement from @Video1 keyframes; COMPLETELY DISCARD @Video1\'s facial expressions, winks, pouts, cute gestures, and story — craft facial expressions, gaze, and demeanor strictly from @Image1 + Character Persona + user story note; NEVER describe copying @Video1\'s facial expressions or 神態起伏. ' +
  '(2) script_only_i2v (Pure Image-to-Video Zero Bleed): distill ONLY abstract pacing, camera trajectory, and body rhythm from the keyframes into a pure @Image1 -ONLY Image-to-Video shot-list 100% faithful to @Image1\'s art style, Character Persona, expression, and story — MUST NOT include @Video1 anywhere in shot_prompt! ' +
  '(3) full_performance: lock @Image1 master visual style while transferring full body choreography, gestures, expression timing, and camera trajectory from @Video1. ' +
  'Summarize the observed motion/camera rhythm in motion_summary (15-35 chars, Traditional Chinese HK). ' +
  'Write shot_prompt in natural Traditional Chinese (HK tone) as a crisp 50-90 word POSITIVE director shot-list: ALWAYS leave an ASCII space before and after every tag (@Image1 , @Image2 , @Image3 , @Video1 , @Audio1 — NEVER glue tags onto words). ' +
  'Open shot_prompt by locking @Image1\'s art style, identity, and Character Persona; conclude with positive visual stability cues. NEVER use negative words or lists (避免/不要/avoid/do not/negative prompt).'

const MT_VISION_RESPONSE_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'motion_transfer_prompt',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['motion_summary', 'shot_prompt'],
      properties: {
        motion_summary: { type: 'string' },
        shot_prompt: { type: 'string' },
      },
    },
  },
}

export interface MuseMcpOptions {
  fetchFn?: typeof fetch
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function stripVideoTags(raw: string): string {
  return raw
    .replace(/@Video\d+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function isDataImageUrl(s: string): boolean {
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(s.trim())
}

function httpLocalPathError(): string {
  return '安全攔截：遠端 HTTP MCP 模式禁止存取伺服器本機檔案路徑，請改傳 data: URL、file_id 或公開 https:// 連結，或改用本機 stdio CLI。'
}

function requireMetaApiKey(ctx: McpRequestContext): string {
  const key = String(ctx.apiKey ?? '').trim()
  if (!key) {
    throw new Error(
      ctx.transport === 'http'
        ? '缺少 Meta API Key：請於 HTTP 請求標頭傳入 Authorization: Bearer <MUSE_API_KEY>。'
        : '缺少 Meta API Key：請設定環境變數 MUSE_API_KEY。',
    )
  }
  return key
}

function decodeBase64Payload(raw: string, maxBytes: number): { bytes: Uint8Array<ArrayBuffer>; mimeFromDataUrl?: string } {
  let cleaned = raw.trim()
  let mimeFromDataUrl: string | undefined
  const dataMatch = cleaned.match(/^data:([^;,\s]+);base64,(.*)$/is)
  if (dataMatch) {
    mimeFromDataUrl = dataMatch[1]!.toLowerCase()
    cleaned = dataMatch[2]!
  }
  cleaned = cleaned.replace(/\s+/g, '')
  if (!cleaned || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new Error('data_base64 格式無效。')
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  const estimatedBytes = (cleaned.length * 3) / 4 - padding
  if (estimatedBytes <= 0 || estimatedBytes > maxBytes) {
    throw new Error(`base64 檔案大小無效或超過 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限。`)
  }
  const binary = atob(cleaned)
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return { bytes: out, mimeFromDataUrl }
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.byteLength, i + chunk)))
  }
  return btoa(bin)
}

function sanitizeSafeFilename(raw: string, fallback: string): string {
  const leaf = raw.replace(/\\/g, '/').split('/').pop() || ''
  const clean = leaf.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 96)
  if (!clean || clean === '.' || clean === '..') return fallback
  return clean
}

async function metaApiFetch(
  subPath: string,
  search: string,
  init: RequestInit,
  apiKey: string,
  fetchFn: typeof fetch,
): Promise<Response> {
  if (!isAllowedMetaPath(subPath)) {
    throw new Error(`不允許的 Meta API 路徑：${subPath}`)
  }
  const url = buildMetaUpstreamUrl(subPath, search)
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${apiKey}`)
  const res = await fetchFn(url, {
    ...init,
    headers,
    redirect: 'manual',
  })
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {})
    throw new Error('上游 Meta API 回傳重導向，為保護金鑰已中止轉發。')
  }
  return res
}

async function readJsonOrText(res: Response): Promise<Record<string, unknown>> {
  const txt = await res.text()
  try {
    const parsed = JSON.parse(txt)
    if (isPlainObject(parsed)) return parsed
    return { data: parsed }
  } catch {
    return { _raw: txt.slice(0, 600) }
  }
}

function extractApiError(status: number, body: Record<string, unknown>): string {
  const errObj = isPlainObject(body.error) ? body.error : null
  const msg =
    (typeof errObj?.message === 'string' && errObj.message) ||
    (typeof body.error === 'string' && body.error) ||
    (typeof body.message === 'string' && body.message) ||
    (typeof body._raw === 'string' && body._raw) ||
    `HTTP ${status}`
  const code = typeof errObj?.code === 'string' ? ` (${errObj.code})` : ''
  return redactSecretText(`Meta API HTTP ${status}${code}: ${msg}`)
}

async function validateGenieChatUrl(
  rawBaseUrl: string | undefined,
  transport: McpTransportMode,
): Promise<{ ok: true; chatUrl: string; baseUrl: string } | { ok: false; error: string }> {
  const trimmed = String(rawBaseUrl ?? '').trim().replace(/\/+$/, '')
  const effectiveBase = trimmed || DEFAULT_GENIE_BASE_URL

  let parsedRaw: URL
  try {
    parsedRaw = new URL(effectiveBase)
  } catch {
    return { ok: false, error: '無效的 Genie Base URL 格式。' }
  }
  if (parsedRaw.search || parsedRaw.hash) {
    return { ok: false, error: 'Genie Base URL 唔准包含查詢參數或錨點（? / #）。' }
  }

  if (transport === 'http') {
    const check = await validatePublicHttpsUrl(effectiveBase)
    if (!check.ok || !check.url) {
      return { ok: false, error: check.error || '無效的 Genie Base URL。' }
    }
    const cleanBase = check.url.replace(/\/+$/, '')
    const chatUrl = cleanBase.endsWith('/chat/completions')
      ? cleanBase
      : `${cleanBase}/chat/completions`
    return { ok: true, chatUrl, baseUrl: cleanBase }
  }

  // stdio transport: allow local Ollama loopback http://127.0.0.1:* / http://localhost:* OR public https://
  if (parsedRaw.username || parsedRaw.password) {
    return { ok: false, error: 'Genie Base URL 唔准夾帶帳號或密碼。' }
  }
  const host = parsedRaw.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost'
  if (parsedRaw.protocol === 'http:' && isLoopback) {
    const cleanBase = parsedRaw.href.replace(/\/+$/, '')
    const chatUrl = cleanBase.endsWith('/chat/completions')
      ? cleanBase
      : `${cleanBase}/chat/completions`
    return { ok: true, chatUrl, baseUrl: cleanBase }
  }
  const check = await validatePublicHttpsUrl(effectiveBase)
  if (!check.ok || !check.url) {
    return { ok: false, error: check.error || '無效的 Genie Base URL。' }
  }
  const cleanBase = check.url.replace(/\/+$/, '')
  const chatUrl = cleanBase.endsWith('/chat/completions')
    ? cleanBase
    : `${cleanBase}/chat/completions`
  return { ok: true, chatUrl, baseUrl: cleanBase }
}

async function readLocalImageAsDataUrl(filePath: string): Promise<string> {
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const absPath = path.resolve(filePath)
  const st = await fsPromises.stat(absPath)
  if (!st.isFile()) throw new Error(`找不到圖片檔案：${filePath}`)
  if (st.size <= 0 || st.size > MAX_LOCAL_IMAGE_BYTES) {
    throw new Error('圖片檔案大小無效或超過 20 MiB 上限。')
  }
  const ext = path.extname(absPath).toLowerCase()
  const mime = IMAGE_MIME_BY_EXT[ext]
  if (!mime) {
    throw new Error(`不支援的圖片格式（${ext || 'unknown'}），請使用 PNG/JPEG/WebP/GIF。`)
  }
  const buf = await fsPromises.readFile(absPath)
  return `data:${mime};base64,${bytesToBase64(buf)}`
}

async function uploadBufferToMetaFiles(
  bytes: Uint8Array<ArrayBuffer>,
  filename: string,
  mimeType: string,
  apiKey: string,
  fetchFn: typeof fetch,
): Promise<{ id: string; raw: Record<string, unknown> }> {
  const safeName = sanitizeSafeFilename(filename, 'upload.bin')
  const fd = new FormData()
  fd.append('purpose', 'user_data')
  fd.append('file', new Blob([bytes], { type: mimeType || 'application/octet-stream' }), safeName)

  const res = await metaApiFetch('/v1/files', '', { method: 'POST', body: fd }, apiKey, fetchFn)
  const body = await readJsonOrText(res)
  if (!res.ok) {
    throw new Error(extractApiError(res.status, body))
  }
  const id = typeof body.id === 'string' ? body.id : ''
  if (!id) {
    throw new Error('上傳成功但 Meta /v1/files 回應缺少 file id。')
  }
  return { id, raw: body }
}

async function uploadLocalFileToMetaFiles(
  filePath: string,
  apiKey: string,
  fetchFn: typeof fetch,
  explicitMime?: string,
): Promise<{ id: string; raw: Record<string, unknown>; filename: string; bytes: number }> {
  const [fsPromises, path] = await Promise.all([loadNodeFsPromises(), loadNodePath()])
  const absPath = path.resolve(filePath)
  const st = await fsPromises.stat(absPath)
  if (!st.isFile()) throw new Error(`找不到本機檔案：${filePath}`)
  if (st.size <= 0 || st.size > META_PROXY_MAX_BODY_BYTES) {
    throw new Error('檔案大小無效或超過 Meta 160 MiB 上限。')
  }
  const filename = path.basename(absPath)
  const ext = path.extname(filename).toLowerCase()
  const mime = explicitMime || MEDIA_MIME_BY_EXT[ext] || 'application/octet-stream'
  const nodeBuf = await fsPromises.readFile(absPath)
  const copy = new Uint8Array(new ArrayBuffer(nodeBuf.byteLength))
  copy.set(nodeBuf)
  const uploaded = await uploadBufferToMetaFiles(copy, filename, mime, apiKey, fetchFn)
  return { ...uploaded, filename, bytes: st.size }
}

async function resolveReferenceImage(
  entry: unknown,
  ctx: McpRequestContext,
): Promise<{ image_url: string }> {
  const raw =
    typeof entry === 'string'
      ? entry.trim()
      : isPlainObject(entry) && typeof entry.image_url === 'string'
        ? entry.image_url.trim()
        : isPlainObject(entry) && typeof entry.file_path === 'string'
          ? entry.file_path.trim()
          : ''
  if (!raw) throw new Error('reference_images 包含無效或空白項目。')

  if (raw.startsWith('data:')) {
    if (!isDataImageUrl(raw)) {
      throw new Error('reference_images data URL 必須為有效 base64 圖片（png/jpeg/webp/gif）。')
    }
    return { image_url: raw }
  }
  if (raw.startsWith('https://') || raw.startsWith('http://')) {
    const check = await validatePublicHttpsUrl(raw)
    if (!check.ok || !check.url) {
      throw new Error(check.error || 'reference_images 網址必須為公開 https://。')
    }
    return { image_url: check.url }
  }
  if (ctx.transport === 'http' || isCloudflareRuntime()) {
    throw new Error(httpLocalPathError())
  }
  const dataUrl = await readLocalImageAsDataUrl(raw)
  return { image_url: dataUrl }
}

type VideoRefPayload = { file_id: string } | { video_id: string } | { video_url: string }
type AudioRefPayload = { file_id: string } | { audio_url: string }

async function resolveReferenceVideo(
  entry: unknown,
  ctx: McpRequestContext,
  opts: {
    apiKey: string
    fetchFn: typeof fetch
    ratio: string
    maxSec: number
    autoTranscode: boolean
    muteAudio: boolean
  },
): Promise<VideoRefPayload> {
  if (isPlainObject(entry)) {
    if (typeof entry.file_id === 'string' && entry.file_id.trim()) {
      const v = validateRemoteId(entry.file_id.trim())
      if (!v.ok) throw new Error(v.reason)
      return { file_id: v.id }
    }
    if (typeof entry.video_id === 'string' && entry.video_id.trim()) {
      const v = validateRemoteId(entry.video_id.trim())
      if (!v.ok) throw new Error(v.reason)
      return { video_id: v.id }
    }
    if (typeof entry.video_url === 'string' && entry.video_url.trim()) {
      const check = await validatePublicHttpsUrl(entry.video_url.trim())
      if (!check.ok || !check.url) throw new Error(check.error || '無效的 video_url。')
      return { video_url: check.url }
    }
    if (typeof entry.file_path === 'string' && entry.file_path.trim()) {
      if (ctx.transport === 'http' || isCloudflareRuntime()) {
        throw new Error(httpLocalPathError())
      }
      return await prepareAndUploadLocalVideo(entry.file_path.trim(), opts)
    }
    throw new Error('reference_videos 物件缺少 file_id / video_id / video_url / file_path。')
  }

  if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error('reference_videos 包含無效項目。')
  }
  const s = entry.trim()
  if (s.startsWith('https://') || s.startsWith('http://')) {
    const check = await validatePublicHttpsUrl(s)
    if (!check.ok || !check.url) throw new Error(check.error || '無效的影片連結。')
    return { video_url: check.url }
  }
  if (/^video_[A-Za-z0-9_-]{3,160}$/.test(s)) {
    return { video_id: s }
  }
  if (/^file_[A-Za-z0-9_-]{3,160}$/.test(s)) {
    return { file_id: s }
  }
  if (ctx.transport === 'http' || isCloudflareRuntime()) {
    throw new Error(httpLocalPathError())
  }
  return await prepareAndUploadLocalVideo(s, opts)
}

async function prepareAndUploadLocalVideo(
  filePath: string,
  opts: {
    apiKey: string
    fetchFn: typeof fetch
    ratio: string
    maxSec: number
    autoTranscode: boolean
    muteAudio: boolean
  },
): Promise<{ file_id: string }> {
  const [native, fsPromises, os, path] = await Promise.all([
    import('./native-media'),
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])
  const absInPath = path.resolve(filePath)
  if (!opts.autoTranscode) {
    const up = await uploadLocalFileToMetaFiles(absInPath, opts.apiKey, opts.fetchFn, 'video/mp4')
    return { file_id: up.id }
  }

  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_vid_'))
  try {
    const outPath = path.join(
      tmpDir,
      opts.muteAudio ? 'ref_motion_24fps_720p.mp4' : 'ref_24fps_720p.mp4',
    )
    if (opts.muteAudio) {
      await native.muteVideoMp4(absInPath, outPath, opts.ratio, opts.maxSec)
    } else {
      await native.normalizeVideoMp4(absInPath, outPath, opts.ratio, opts.maxSec, undefined, false)
    }
    const up = await uploadLocalFileToMetaFiles(outPath, opts.apiKey, opts.fetchFn, 'video/mp4')
    return { file_id: up.id }
  } finally {
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function resolveReferenceAudio(
  entry: unknown,
  ctx: McpRequestContext,
  opts: { apiKey: string; fetchFn: typeof fetch },
): Promise<AudioRefPayload> {
  if (isPlainObject(entry)) {
    if (typeof entry.file_id === 'string' && entry.file_id.trim()) {
      const v = validateRemoteId(entry.file_id.trim())
      if (!v.ok) throw new Error(v.reason)
      return { file_id: v.id }
    }
    if (typeof entry.audio_url === 'string' && entry.audio_url.trim()) {
      const check = await validatePublicHttpsUrl(entry.audio_url.trim())
      if (!check.ok || !check.url) throw new Error(check.error || '無效的 audio_url。')
      return { audio_url: check.url }
    }
    if (typeof entry.file_path === 'string' && entry.file_path.trim()) {
      if (ctx.transport === 'http' || isCloudflareRuntime()) {
        throw new Error(httpLocalPathError())
      }
      const up = await uploadLocalFileToMetaFiles(entry.file_path.trim(), opts.apiKey, opts.fetchFn)
      return { file_id: up.id }
    }
    throw new Error('reference_audios 物件缺少 file_id / audio_url / file_path。')
  }

  if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error('reference_audios 包含無效項目。')
  }
  const s = entry.trim()
  if (s.startsWith('https://') || s.startsWith('http://')) {
    const check = await validatePublicHttpsUrl(s)
    if (!check.ok || !check.url) throw new Error(check.error || '無效的音訊連結。')
    return { audio_url: check.url }
  }
  if (/^file_[A-Za-z0-9_-]{3,160}$/.test(s)) {
    return { file_id: s }
  }
  if (ctx.transport === 'http' || isCloudflareRuntime()) {
    throw new Error(httpLocalPathError())
  }
  const up = await uploadLocalFileToMetaFiles(s, opts.apiKey, opts.fetchFn)
  return { file_id: up.id }
}

async function pollMetaVideoUntilDone(
  videoId: string,
  apiKey: string,
  fetchFn: typeof fetch,
  timeoutSec: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + Math.max(10, Math.min(900, timeoutSec)) * 1000
  let lastBody: Record<string, unknown> = { id: videoId, status: 'queued' }
  while (Date.now() < deadline) {
    const res = await metaApiFetch(`/v1/videos/${videoId}`, '', { method: 'GET' }, apiKey, fetchFn)
    const body = await readJsonOrText(res)
    if (!res.ok) {
      throw new Error(extractApiError(res.status, body))
    }
    lastBody = body
    const st = String(body.status ?? '').toLowerCase()
    if (st === 'completed' || st === 'succeeded' || st === 'failed' || st === 'cancelled') {
      return body
    }
    await new Promise((r) => setTimeout(r, 4_000))
  }
  return { ...lastBody, poll_timed_out: true }
}

async function extractKeyframesFromLocalVideo(videoPath: string, count = 4): Promise<string[]> {
  const [native, childProcess, fsPromises, os, path] = await Promise.all([
    import('./native-media'),
    loadNodeChildProcess(),
    loadNodeFsPromises(),
    loadNodeOs(),
    loadNodePath(),
  ])
  const absVideoPath = path.resolve(videoPath)
  const probed = await native.probeMedia(absVideoPath)
  const dur = probed.videoDuration || probed.duration
  if (!(dur > 0)) {
    throw new Error('無法讀取影片長度以擷取關鍵影格。')
  }
  const fractions = count === 4 ? [0.12, 0.38, 0.64, 0.88] : Array.from({ length: count }, (_, i) => (i + 0.5) / count)
  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_kf_'))
  try {
    const urls: string[] = []
    for (let i = 0; i < fractions.length; i += 1) {
      const ts = Math.max(0, Math.min(Math.max(0, dur - 0.05), dur * fractions[i]!))
      const outJpg = path.join(tmpDir, `kf_${i}.jpg`)
      await new Promise<void>((resolve, reject) => {
        childProcess.execFile(
          'ffmpeg',
          [
            '-loglevel',
            'error',
            '-y',
            '-ss',
            ts.toFixed(3),
            '-protocol_whitelist',
            'file',
            '-i',
            absVideoPath,
            '-frames:v',
            '1',
            '-vf',
            'scale=min(480\\,iw):-2',
            '-q:v',
            '5',
            outJpg,
          ],
          { shell: false, timeout: 30_000 },
          (err, _out, stderr) => {
            if (err) reject(new Error(`擷取關鍵影格失敗：${stderr || err.message}`))
            else resolve()
          },
        )
      })
      const buf = await fsPromises.readFile(outJpg)
      urls.push(`data:image/jpeg;base64,${bytesToBase64(buf)}`)
    }
    return urls
  } finally {
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function runGenieMotionVision(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
  fetchFn: typeof fetch,
): Promise<{
  motion_summary: string
  shot_prompt: string
  transfer_mode: MotionTransferMode
  omit_reference_video: boolean
  model: string
}> {
  // Strictly anchor trusted origin on server env / HTTP header (`ctx.genieBaseUrl`),
  // NEVER allowing untrusted LLM tool arg `args.genie_base_url` to redirect credentials cross-origin!
  const configuredCheck = await validateGenieChatUrl(ctx.genieBaseUrl, ctx.transport)
  if (!configuredCheck.ok) {
    throw new Error(configuredCheck.error)
  }

  let urlCheck = configuredCheck
  const argBaseUrl =
    typeof args.genie_base_url === 'string' && args.genie_base_url.trim()
      ? args.genie_base_url.trim()
      : ''
  if (argBaseUrl) {
    const argCheck = await validateGenieChatUrl(argBaseUrl, ctx.transport)
    if (!argCheck.ok) {
      throw new Error(argCheck.error)
    }
    if (new URL(argCheck.baseUrl).origin !== new URL(configuredCheck.baseUrl).origin) {
      throw new Error(
        '安全攔截：禁止透過工具參數將憑證重導向至未設定的外部主機，請改由伺服器環境變數或 X-Muse-Genie-Base-Url 標頭設定。',
      )
    }
    urlCheck = argCheck
  }

  // Never fall back to Meta video `ctx.apiKey` when targeting a non-Meta host!
  const targetOrigin = new URL(urlCheck.baseUrl).origin
  const isOfficialMetaGenie = targetOrigin === 'https://api.meta.ai'
  const isLoopbackHttp =
    urlCheck.chatUrl.startsWith('http://127.0.0.1') || urlCheck.chatUrl.startsWith('http://localhost')
  const genieKey = isOfficialMetaGenie
    ? String(ctx.genieApiKey || ctx.apiKey || '').trim()
    : String(ctx.genieApiKey || '').trim()

  if (!genieKey && !isLoopbackHttp) {
    throw new Error(
      !isOfficialMetaGenie
        ? '安全攔截：使用非官方 Genie Base URL 時必須另行提供 Genie API Key（X-Muse-Genie-Key 或 MUSE_GENIE_API_KEY），禁止將 Meta 影片金鑰傳送至第三方主機。'
        : ctx.transport === 'http'
          ? '缺少 Genie Vision API Key：請傳入 X-Muse-Genie-Key（推薦 PAYG Key）或 Authorization: Bearer。'
          : '缺少 Genie Vision API Key：請設定 MUSE_GENIE_API_KEY 或 MUSE_API_KEY。',
    )
  }

  const outfitRaw = args.outfit_image
  if (typeof outfitRaw !== 'string' || !outfitRaw.trim()) {
    throw new Error('必須提供 outfit_image（@Image1 角色／造型參考圖）。')
  }
  const outfitImg = await resolveReferenceImage(outfitRaw, ctx)

  const keyframeUrls: string[] = []
  if (Array.isArray(args.keyframes)) {
    for (const kf of args.keyframes.slice(0, 6)) {
      const resolved = await resolveReferenceImage(kf, ctx)
      keyframeUrls.push(resolved.image_url)
    }
  }
  if (typeof args.video_path === 'string' && args.video_path.trim()) {
    if (ctx.transport === 'http' || isCloudflareRuntime()) {
      throw new Error(httpLocalPathError())
    }
    if (keyframeUrls.length === 0) {
      const extracted = await extractKeyframesFromLocalVideo(args.video_path.trim(), 4)
      keyframeUrls.push(...extracted)
    }
  }
  if (keyframeUrls.length === 0) {
    throw new Error(
      ctx.transport === 'http'
        ? '必須提供至少 1 張 keyframes（data: URL 或公開 https:// 圖片連結）。'
        : '必須提供 keyframes 或本機 video_path 以進行視覺動作分析。',
    )
  }

  const rawTransferMode = String(args.transfer_mode ?? 'body_camera_only')
  const transferMode: MotionTransferMode = (TRANSFER_MODES as readonly string[]).includes(rawTransferMode)
    ? (rawTransferMode as MotionTransferMode)
    : 'body_camera_only'
  const usingCustomOutfit = args.using_custom_outfit !== false
  const characterName = String(args.character_name ?? '').trim() || '主角'
  const characterPersona = String(args.character_persona ?? '').trim()
  const characterTraits = usingCustomOutfit ? '' : String(args.character_traits ?? '').trim()
  const durationSec = clampMotionDuration(typeof args.duration_sec === 'number' ? args.duration_sec : 10)
  const storyNote = String(args.story_note ?? '').trim()
  const rawSceneMode = String(args.scene_mode ?? 'keep_scene')
  const sceneMode: MotionSceneMode = (SCENE_MODES as readonly string[]).includes(rawSceneMode)
    ? (rawSceneMode as MotionSceneMode)
    : 'keep_scene'
  const customScene = String(args.custom_scene ?? '').trim()
  const rawAudioMode = String(args.audio_mode ?? 'motion_only')
  const audioMode: MotionAudioMode = (AUDIO_MODES as readonly string[]).includes(rawAudioMode)
    ? (rawAudioMode as MotionAudioMode)
    : 'motion_only'

  const sceneDirective =
    sceneMode === 'custom_scene' && customScene
      ? `Place the character into custom scene "${customScene}" rendered strictly in @Image1 art style and lighting.`
      : 'Render environment and lighting strictly in @Image1 master visual style and palette.'

  const audioDirective =
    audioMode === 'original_audio' && args.has_extracted_audio
      ? 'Bind @Audio1 as primary soundtrack synchronized to rhythm.'
      : audioMode === 'character_voice' && args.has_character_voice
        ? 'Bind @Audio1 as character voice timbre synchronized to performance rhythm.'
        : 'Clean natural ambient sound matching the scene.'

  const modeRule =
    transferMode === 'script_only_i2v'
      ? 'Transfer mode: script_only_i2v (PURE IMAGE-TO-VIDEO — ZERO @Video1). Distill ONLY abstract pacing, posture flow, and camera trajectory from the keyframes into a pure @Image1-ONLY shot_prompt faithful to @Image1 art style, Character Persona, and story. MUST NOT emit @Video1 anywhere in shot_prompt!'
      : transferMode === 'full_performance'
        ? 'Transfer mode: full_performance. Lock @Image1 as sole master visual style while transferring full body choreography, hand gestures, expression timing, and camera trajectory from @Video1.'
        : 'Transfer mode: body_camera_only (PERSONA LOCK). Extract ONLY body rhythm, choreography pacing, posture shifts, and camera trajectory from @Video1. COMPLETELY DISCARD @Video1 facial expressions, winks, pouts, cute gestures, and story; drive all facial expressions, gaze, and demeanor strictly from @Image1 and Character Persona.'

  const userLines = [
    `Target character: ${characterName}${characterTraits ? ` (${characterTraits})` : ''}`,
    `Character persona & demeanor lock: ${characterPersona || "Maintain @Image1 portrait's intrinsic poise, independent facial expressions, and gaze."}`,
    'Character portrait tag(s): @Image1 (first image attached below is @Image1 — SOLE MASTER VISUAL STYLE).',
    usingCustomOutfit
      ? 'Per-shoot outfit rule: Strictly preserve the exact outfit, hair, and accessories visible in @Image1.'
      : '',
    `Driving motion reference: ${transferMode === 'script_only_i2v' ? 'Silent choreography/camera study clip (for text distillation ONLY — DO NOT mention @Video1 in shot_prompt!)' : '@Video1 (silent motion-only choreography/camera clip)'}, target duration: ${durationSec}s; next ${keyframeUrls.length} images are chronological keyframes.`,
    modeRule,
    storyNote ? `User story / scene note: "${storyNote}"` : '',
    `Scene directive: ${sceneDirective}`,
    `Audio directive: ${audioDirective}`,
    'Output motion_summary (15-35 chars HK Traditional Chinese) and a crisp 50-90 word positive HK Traditional Chinese shot_prompt with ASCII spaces around every tag and zero negative words.',
  ].filter(Boolean)

  const model =
    (typeof args.genie_model === 'string' && args.genie_model.trim()) ||
    ctx.genieModel ||
    DEFAULT_GENIE_MODEL

  const contentParts: Array<Record<string, unknown>> = [
    { type: 'text', text: userLines.join('\n') },
    { type: 'image_url', image_url: { url: outfitImg.image_url } },
    ...keyframeUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
  ]

  const callVision = async (responseFormat: Record<string, unknown>) => {
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (genieKey) headers.set('Authorization', `Bearer ${genieKey}`)
    const res = await fetchFn(urlCheck.chatUrl, {
      method: 'POST',
      headers,
      redirect: 'manual',
      body: JSON.stringify({
        model,
        temperature: 0.4,
        response_format: responseFormat,
        messages: [
          { role: 'system', content: MT_VISION_SYS },
          { role: 'user', content: contentParts },
        ],
      }),
    })
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {})
      throw new Error('Genie Vision 上游回傳重導向，為保護金鑰已中止。')
    }
    return res
  }

  let res = await callVision(MT_VISION_RESPONSE_SCHEMA)
  if (!res.ok && (res.status === 400 || res.status === 422)) {
    await res.body?.cancel().catch(() => {})
    res = await callVision({ type: 'json_object' })
  }
  const body = await readJsonOrText(res)
  if (!res.ok) {
    throw new Error(extractApiError(res.status, body))
  }

  const choices = Array.isArray(body.choices) ? body.choices : []
  const firstMsg = isPlainObject(choices[0]) && isPlainObject(choices[0].message) ? choices[0].message : null
  const rawContent = typeof firstMsg?.content === 'string' ? firstMsg.content.trim() : ''
  if (!rawContent) {
    throw new Error('Genie Vision 回應缺少有效內容。')
  }

  const jsonCandidate = rawContent.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  let parsed: Record<string, unknown>
  try {
    const obj = JSON.parse(jsonCandidate)
    if (!isPlainObject(obj)) throw new Error('not object')
    parsed = obj
  } catch {
    throw new Error('Genie Vision 未回傳有效 JSON（motion_summary / shot_prompt）。')
  }

  let motionSummary = String(parsed.motion_summary ?? '').trim()
  let shotPrompt = String(parsed.shot_prompt ?? '').trim()
  if (transferMode === 'script_only_i2v') {
    motionSummary = stripVideoTags(motionSummary)
    shotPrompt = stripVideoTags(shotPrompt)
  }
  if (!shotPrompt) {
    shotPrompt = buildMotionTransferPrompt({
      characterName,
      characterPersona,
      characterTraits,
      usingCustomOutfit,
      transferMode,
      imageCount: 1,
      audioMode,
      hasExtractedAudio: Boolean(args.has_extracted_audio),
      hasCharacterVoice: Boolean(args.has_character_voice),
      sceneMode,
      customScene,
      storyNote,
      durationSec,
      motionSummary,
    })
  }

  return {
    motion_summary: motionSummary,
    shot_prompt: shotPrompt,
    transfer_mode: transferMode,
    omit_reference_video: transferMode === 'script_only_i2v',
    model,
  }
}

async function createLocalFileBlobSliceable(filePath: string): Promise<BlobSliceable & { close: () => Promise<void> }> {
  const fsPromises = await loadNodeFsPromises()
  const st = await fsPromises.stat(filePath)
  const handle = await fsPromises.open(filePath, 'r')
  return {
    size: st.size,
    slice(start = 0, end = st.size) {
      const s = Math.max(0, Math.min(st.size, start))
      const e = Math.max(s, Math.min(st.size, end))
      const len = e - s
      return {
        async arrayBuffer() {
          const buf = new Uint8Array(new ArrayBuffer(len))
          if (len > 0) {
            await handle.read(buf, 0, len, s)
          }
          return buf.buffer
        },
      }
    },
    async close() {
      await handle.close().catch(() => {})
    },
  }
}

/**
 * Create the full Muse Video 2.0 MCP dispatcher.
 * - `http` (Cloudflare Workers or Node HTTP): 8 cloud-safe tools + 3 resources + 2 prompts.
 * - `stdio` (Local Node CLI): all 19 tools (8 cloud + 11 local stdio tools) + 3 resources + 2 prompts.
 */
export function createMuseMcpDispatcher(
  transport: McpTransportMode,
  opts: MuseMcpOptions = {},
): McpDispatcher {
  const fetchFn: typeof fetch = opts.fetchFn ?? fetch
  const enableLocalTools = transport === 'stdio' && !isCloudflareRuntime()

  const tools: McpRegisteredTool[] = []

  const getHealthPayload = async (ctx: McpRequestContext) => {
    const cf = isCloudflareRuntime()
    let ffmpeg = false
    let ytdlp = false
    let cookiesBrowser: string | null = null
    if (!cf) {
      const native = await import('./native-media')
      const [ff, yt] = await Promise.all([native.findFfmpegOk(), native.findYtdlpCmd()])
      ffmpeg = ff
      ytdlp = Boolean(yt)
      cookiesBrowser = native.getCookiesBrowserConfig()
    }
    return {
      ok: true,
      runtime: cf ? 'cloudflare' : 'node',
      transport: ctx.transport,
      ffmpeg,
      ytdlp,
      cookiesBrowser,
      hasMetaKey: Boolean(String(ctx.apiKey ?? '').trim()),
      hasGenieKey: Boolean(String(ctx.genieApiKey ?? '').trim()),
      genieModel: ctx.genieModel || DEFAULT_GENIE_MODEL,
      toolCount: tools.length,
      tools: tools.map((t) => t.definition.name),
    }
  }

  // --- Tool 1: muse_health ---
  tools.push({
    definition: {
      name: 'muse_health',
      description: 'Inspect live Muse Video 2.0 runtime capabilities (node/cloudflare, transport, ffmpeg/yt-dlp availability, boolean auth readiness, and available MCP tools). Never exposes raw secrets.',
      annotations: {
        title: 'Muse Health & Capabilities',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    async handler(_args, ctx) {
      const payload = await getHealthPayload(ctx)
      return mcpTextResult(payload)
    },
  })

  // --- Tools 2 & 3: shared pure-TS tools (muse_build_motion_prompt, muse_plan_director_intent) ---
  tools.push(...createBuiltinSharedTools())

  // --- Tool 4: muse_create_video ---
  tools.push({
    definition: {
      name: 'muse_create_video',
      description: 'Create a Meta muse-video-2.0 video generation job (POST /v1/videos) using exact Meta wire schema. Enforces script_only_i2v zero-bleed (strictly omits reference_videos & previous_video and strips @Video tags). On HTTP rejects local file paths; on stdio supports local file auto-transcode/upload and optional polling.',
      annotations: {
        title: 'Create Meta muse-video-2.0 Job',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Positive director shot-list prompt.' },
          ratio: { type: 'string', enum: [...RATIO_KEYS], description: 'Target 720p aspect ratio (default 16:9).' },
          duration: { type: 'integer', minimum: 4, maximum: 30, description: 'Integer seconds [4..30] (default 10).' },
          transfer_mode: {
            type: 'string',
            enum: [...TRANSFER_MODES],
            description: 'When script_only_i2v, strictly omits reference_videos & previous_video and strips @Video tags.',
          },
          reference_images: {
            type: 'array',
            maxItems: 20,
            description: 'Up to 20 reference images (data: URL, public https:// URL, or local path on stdio; string or { image_url }).',
            items: { oneOf: [{ type: 'string' }, { type: 'object' }] },
          },
          reference_videos: {
            type: 'array',
            maxItems: 5,
            description: 'Up to 5 reference videos (file_id, video_id, public https:// URL, or local path on stdio). Ignored when transfer_mode=script_only_i2v.',
            items: { oneOf: [{ type: 'string' }, { type: 'object' }] },
          },
          reference_audios: {
            type: 'array',
            maxItems: 5,
            description: 'Up to 5 reference audios (file_id, public https:// URL, or local path on stdio).',
            items: { oneOf: [{ type: 'string' }, { type: 'object' }] },
          },
          previous_video: {
            description: 'Optional continuation video (video_id, file_id, public https:// URL, or local path on stdio). Ignored when transfer_mode=script_only_i2v.',
            oneOf: [{ type: 'string' }, { type: 'object' }],
          },
          auto_transcode: { type: 'boolean', description: 'stdio only: auto-transcode local reference videos to strict 24/1 CFR 720p before upload (default true).' },
          mute_audio: { type: 'boolean', description: 'stdio only: replace local reference video audio with pure 48kHz silence during auto-transcode (default false).' },
          wait: { type: 'boolean', description: 'stdio only: poll until job completes or fails (default false).' },
          poll_timeout_sec: { type: 'number', minimum: 10, maximum: 900, description: 'stdio only: max poll seconds when wait=true (default 300).' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    async handler(args, ctx) {
      const apiKey = requireMetaApiKey(ctx)
      let prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) {
        return mcpTextResult({ error: 'prompt 為必填非空字串。' }, { isError: true })
      }
      const rawRatio = typeof args.ratio === 'string' ? args.ratio.trim() : '16:9'
      if (!isRatioKey(rawRatio)) {
        return mcpTextResult({ error: `無效的 ratio：${rawRatio}（支援 ${RATIO_KEYS.join(', ')}）` }, { isError: true })
      }
      const duration = clampMotionDuration(typeof args.duration === 'number' ? args.duration : 10)
      const rawTransferMode = args.transfer_mode
      let transferMode: MotionTransferMode | undefined
      if (rawTransferMode !== undefined && rawTransferMode !== '') {
        if (typeof rawTransferMode !== 'string' || !(TRANSFER_MODES as readonly string[]).includes(rawTransferMode)) {
          return mcpTextResult({ error: `無效的 transfer_mode：${String(rawTransferMode)}` }, { isError: true })
        }
        transferMode = rawTransferMode as MotionTransferMode
      }

      const omitVideos = transferMode === 'script_only_i2v'
      if (omitVideos) {
        prompt = stripVideoTags(prompt)
      }

      const refImages: Array<{ image_url: string }> = []
      if (Array.isArray(args.reference_images)) {
        for (const img of args.reference_images.slice(0, 20)) {
          refImages.push(await resolveReferenceImage(img, ctx))
        }
      }

      const autoTranscode = args.auto_transcode !== false
      const muteAudio = args.mute_audio === true
      const refVideos: VideoRefPayload[] = []
      let prevVideoPayload: VideoRefPayload | undefined

      if (!omitVideos) {
        if (Array.isArray(args.reference_videos)) {
          for (const vid of args.reference_videos.slice(0, 5)) {
            refVideos.push(
              await resolveReferenceVideo(vid, ctx, {
                apiKey,
                fetchFn,
                ratio: rawRatio,
                maxSec: duration,
                autoTranscode,
                muteAudio,
              }),
            )
          }
        }
        if (args.previous_video !== undefined && args.previous_video !== null && args.previous_video !== '') {
          prevVideoPayload = await resolveReferenceVideo(args.previous_video, ctx, {
            apiKey,
            fetchFn,
            ratio: rawRatio,
            maxSec: duration,
            autoTranscode,
            muteAudio,
          })
        }
      }

      const refAudios: AudioRefPayload[] = []
      if (Array.isArray(args.reference_audios)) {
        for (const aud of args.reference_audios.slice(0, 5)) {
          refAudios.push(await resolveReferenceAudio(aud, ctx, { apiKey, fetchFn }))
        }
      }

      const wireBody: Record<string, unknown> = {
        model: META_VIDEO_MODEL,
        prompt,
        duration,
        ratio: rawRatio,
        resolution: '720p',
      }
      if (refImages.length > 0) wireBody.reference_images = refImages
      if (refVideos.length > 0) wireBody.reference_videos = refVideos
      if (refAudios.length > 0) wireBody.reference_audios = refAudios
      if (prevVideoPayload) wireBody.previous_video = prevVideoPayload

      const res = await metaApiFetch(
        '/v1/videos',
        '',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(wireBody),
        },
        apiKey,
        fetchFn,
      )
      const job = await readJsonOrText(res)
      if (!res.ok) {
        return mcpTextResult({ error: extractApiError(res.status, job), status: res.status }, { isError: true })
      }

      let finalJob = job
      if (args.wait === true && ctx.transport === 'stdio' && typeof job.id === 'string' && job.id) {
        const timeoutSec = typeof args.poll_timeout_sec === 'number' ? args.poll_timeout_sec : 300
        finalJob = await pollMetaVideoUntilDone(job.id, apiKey, fetchFn, timeoutSec)
      }

      return mcpTextResult({
        job: finalJob,
        request_summary: {
          model: META_VIDEO_MODEL,
          ratio: rawRatio,
          duration,
          resolution: '720p',
          transfer_mode: transferMode ?? null,
          omitted_reference_videos: omitVideos,
          reference_image_count: refImages.length,
          reference_video_count: refVideos.length,
          reference_audio_count: refAudios.length,
          has_previous_video: Boolean(prevVideoPayload),
        },
        omitted_reference_videos: omitVideos,
      })
    },
  })

  // --- Tool 5: muse_get_video ---
  tools.push({
    definition: {
      name: 'muse_get_video',
      description: 'Fetch status and metadata for a Meta muse-video-2.0 job (GET /v1/videos/:id).',
      annotations: {
        title: 'Get Video Job Status',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'Meta video job ID (e.g. video_...).' },
        },
        required: ['video_id'],
        additionalProperties: false,
      },
    },
    async handler(args, ctx) {
      const apiKey = requireMetaApiKey(ctx)
      const videoId = String(args.video_id ?? '').trim()
      const valid = validateRemoteId(videoId)
      const subPath = `/v1/videos/${videoId}`
      if (!valid.ok || !isAllowedMetaPath(subPath)) {
        return mcpTextResult({ error: '無效的 video_id 格式。' }, { isError: true })
      }
      const res = await metaApiFetch(subPath, '', { method: 'GET' }, apiKey, fetchFn)
      const body = await readJsonOrText(res)
      if (!res.ok) {
        return mcpTextResult({ error: extractApiError(res.status, body), status: res.status }, { isError: true })
      }
      return mcpTextResult(body)
    },
  })

  // --- Tool 6: muse_list_videos ---
  tools.push({
    definition: {
      name: 'muse_list_videos',
      description: 'List recent Meta muse-video-2.0 jobs (GET /v1/videos) with optional pagination.',
      annotations: {
        title: 'List Video Jobs',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max jobs to return (1..50, default 20).' },
          after: { type: 'string', description: 'Pagination cursor video ID.' },
        },
        additionalProperties: false,
      },
    },
    async handler(args, ctx) {
      const apiKey = requireMetaApiKey(ctx)
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20
      const limit = Math.max(1, Math.min(50, rawLimit))
      const qs = new URLSearchParams({ limit: String(limit) })
      if (typeof args.after === 'string' && args.after.trim()) {
        const v = validateRemoteId(args.after.trim())
        if (!v.ok) return mcpTextResult({ error: `無效的 after 游標：${v.reason}` }, { isError: true })
        qs.set('after', v.id)
      }
      const res = await metaApiFetch('/v1/videos', `?${qs.toString()}`, { method: 'GET' }, apiKey, fetchFn)
      const body = await readJsonOrText(res)
      if (!res.ok) {
        return mcpTextResult({ error: extractApiError(res.status, body), status: res.status }, { isError: true })
      }
      return mcpTextResult(body)
    },
  })

  // --- Tool 7: muse_upload_file ---
  tools.push({
    definition: {
      name: 'muse_upload_file',
      description: 'Upload a reference video or audio file to Meta Files API (POST /v1/files, purpose=user_data) to obtain a reusable file_id. HTTP accepts only data_base64 (<= 24 MiB); stdio accepts file_path or data_base64.',
      annotations: {
        title: 'Upload Reference File',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'stdio only: local file path (rejected on HTTP).' },
          data_base64: { type: 'string', description: 'Base64 string or data:<mime>;base64,... payload (<= 24 MiB).' },
          filename: { type: 'string', description: 'Filename (e.g. motion.mp4 or bgm.wav).' },
          mime_type: { type: 'string', description: 'MIME type (e.g. video/mp4, audio/wav, audio/mpeg).' },
        },
        additionalProperties: false,
      },
    },
    async handler(args, ctx) {
      const apiKey = requireMetaApiKey(ctx)
      const filePath = typeof args.file_path === 'string' ? args.file_path.trim() : ''
      const dataBase64 = typeof args.data_base64 === 'string' ? args.data_base64.trim() : ''

      if (filePath) {
        if (ctx.transport === 'http' || isCloudflareRuntime()) {
          return mcpTextResult({ error: httpLocalPathError() }, { isError: true })
        }
        const uploaded = await uploadLocalFileToMetaFiles(
          filePath,
          apiKey,
          fetchFn,
          typeof args.mime_type === 'string' ? args.mime_type.trim() || undefined : undefined,
        )
        return mcpTextResult({
          file_id: uploaded.id,
          filename: uploaded.filename,
          bytes: uploaded.bytes,
          purpose: 'user_data',
          raw: uploaded.raw,
        })
      }

      if (!dataBase64) {
        return mcpTextResult({ error: '請提供 data_base64（或於本機 stdio 提供 file_path）。' }, { isError: true })
      }
      const decoded = decodeBase64Payload(dataBase64, MAX_BASE64_UPLOAD_BYTES)
      const filename = sanitizeSafeFilename(String(args.filename ?? ''), 'upload.mp4')
      const mimeType =
        (typeof args.mime_type === 'string' && args.mime_type.trim()) ||
        decoded.mimeFromDataUrl ||
        'application/octet-stream'
      const uploaded = await uploadBufferToMetaFiles(decoded.bytes, filename, mimeType, apiKey, fetchFn)
      return mcpTextResult({
        file_id: uploaded.id,
        filename,
        bytes: decoded.bytes.byteLength,
        mime_type: mimeType,
        purpose: 'user_data',
        raw: uploaded.raw,
      })
    },
  })

  // --- Tool 8: muse_analyze_motion ---
  tools.push({
    definition: {
      name: 'muse_analyze_motion',
      description: 'Run Dual-Key Genie Vision analysis on an @Image1 outfit portrait + motion keyframes (or local video_path on stdio) to generate a @Image1-First, Persona-Locked Motion Transfer shot_prompt and motion_summary. Strips @Video tags in script_only_i2v.',
      annotations: {
        title: 'Analyze Motion with Genie Vision',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: 'object',
        properties: {
          outfit_image: { type: 'string', description: '@Image1 character/outfit image (data: URL, public https:// URL, or local path on stdio).' },
          keyframes: {
            type: 'array',
            maxItems: 6,
            description: 'Chronological keyframe images (data: URL, public https:// URL, or local paths on stdio).',
            items: { type: 'string' },
          },
          video_path: { type: 'string', description: 'stdio only: local motion video path to auto-extract 4 keyframes via ffmpeg (rejected on HTTP).' },
          character_name: { type: 'string' },
          character_persona: { type: 'string' },
          character_traits: { type: 'string' },
          using_custom_outfit: { type: 'boolean', description: 'Default true (prevents legacy traits clashing with today\'s outfit).' },
          transfer_mode: { type: 'string', enum: [...TRANSFER_MODES] },
          duration_sec: { type: 'number', minimum: 4, maximum: 30 },
          audio_mode: { type: 'string', enum: [...AUDIO_MODES] },
          has_extracted_audio: { type: 'boolean' },
          has_character_voice: { type: 'boolean' },
          scene_mode: { type: 'string', enum: [...SCENE_MODES] },
          custom_scene: { type: 'string' },
          story_note: { type: 'string' },
          genie_base_url: { type: 'string', description: 'Optional override base URL (strictly SSRF-validated public https:// on HTTP; allows loopback Ollama on stdio).' },
          genie_model: { type: 'string', description: 'Optional model override (default muse-ember-1.1).' },
        },
        required: ['outfit_image'],
        additionalProperties: false,
      },
    },
    async handler(args, ctx) {
      const result = await runGenieMotionVision(args, ctx, fetchFn)
      return mcpTextResult(result)
    },
  })

  // --- Local-only Native Media & Local-Write Tools (9..19): registered ONLY on stdio + Node ---
  if (enableLocalTools) {
    // --- Tool 9: muse_inspect_media ---
    tools.push({
      definition: {
        name: 'muse_inspect_media',
        description: 'Inspect a local video/audio file with native ffprobe + pure-TS ISO-BMFF parser + Meta muse-video-2.0 spec compliance checker.',
        annotations: {
          title: 'Inspect Local Media File',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Local path to video or audio file.' },
          },
          required: ['file_path'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const filePath = String(args.file_path ?? '').trim()
        if (!filePath) return mcpTextResult({ error: 'file_path 為必填。' }, { isError: true })
        const [native, path] = await Promise.all([import('./native-media'), loadNodePath()])
        const absFilePath = path.resolve(filePath)
        const probe = await native.probeMedia(absFilePath)
        const sliceable = await createLocalFileBlobSliceable(absFilePath)
        let mp4Meta
        try {
          mp4Meta = await parseMp4Meta(sliceable)
        } finally {
          await sliceable.close()
        }
        const specInput = {
          name: path.basename(absFilePath),
          w: probe.width,
          h: probe.height,
          duration: probe.videoDuration || probe.duration,
          fps: mp4Meta.fps,
          videoFrames: probe.videoFrames || mp4Meta.videoFrames,
          videoDur: probe.videoDuration || mp4Meta.videoDur,
          isVfr: mp4Meta.isVfr,
          videoCodec: probe.videoCodec || mp4Meta.videoCodec,
          videoStartGap: mp4Meta.videoStartGap,
          rotated: probe.rotation !== 0 ? true : mp4Meta.rotated,
          rotDeg: probe.rotation || mp4Meta.rotDeg,
          detectedHtml: mp4Meta.detectedHtml,
          badContainer: mp4Meta.badContainer,
          isMov: mp4Meta.majorBrand === 'qt  ',
          hasAudio: probe.hasAudio,
          audioIncomplete: mp4Meta.audioIncomplete,
          audioDur: probe.audioDuration || mp4Meta.audioDur,
          audioLeadGap: mp4Meta.audioLeadGap,
          audioTailGap: mp4Meta.audioTailGap,
        }
        const issues = getVideoSpecIssues(specInput)
        const compliant =
          issues.blockers.length === 0 &&
          issues.warnings.length === 0 &&
          probe.rFrameRate === '24/1' &&
          probe.avgFrameRate === '24/1' &&
          probe.hasAudio &&
          Math.abs(probe.audioDuration - (probe.videoDuration || probe.duration)) < 0.01
        return mcpTextResult({
          file_path: filePath,
          probe,
          mp4_meta: mp4Meta,
          issues,
          compliant,
          recommended_ffmpeg_cmd: buildFfmpegCmd(specInput),
        })
      },
    })

    // --- Tool 10: muse_resolve_video_url ---
    tools.push({
      definition: {
        name: 'muse_resolve_video_url',
        description: 'Download a public HTTPS social/media URL via SSRF-safe yt-dlp, normalize to strict 24/1 CFR 720p MP4 (default pure-silent @Video1), and optionally extract clean BGM audio for Auto-Mux.',
        annotations: {
          title: 'Resolve & Normalize Media URL',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public https:// video or audio URL (IG Reel, TikTok, YouTube, direct MP4).' },
            kind: { type: 'string', enum: ['video', 'audio'], description: 'Default video.' },
            ratio: { type: 'string', description: 'auto (default) or explicit 720p ratio.' },
            max_sec: { type: 'integer', minimum: 4, maximum: 30, description: 'Max clip seconds (default 30).' },
            mute_audio: { type: 'boolean', description: 'Replace normalized video audio with pure 48kHz silence (default true).' },
            extract_audio: { type: 'boolean', description: 'Extract clean BGM WAV/MP3 before muting (default true for video).' },
            output_dir: { type: 'string', description: 'Optional output directory (defaults to a newly created temp dir).' },
          },
          required: ['url'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const url = String(args.url ?? '').trim()
        if (!url) return mcpTextResult({ error: 'url 為必填。' }, { isError: true })
        const kind = args.kind === 'audio' ? 'audio' : 'video'
        const ratio = typeof args.ratio === 'string' && args.ratio.trim() ? args.ratio.trim() : 'auto'
        const maxSec = clampMotionDuration(typeof args.max_sec === 'number' ? args.max_sec : 30)
        const muteAudio = args.mute_audio !== false
        const extractAudio = args.extract_audio !== false

        const [native, fsPromises, os, path] = await Promise.all([
          import('./native-media'),
          loadNodeFsPromises(),
          loadNodeOs(),
          loadNodePath(),
        ])
        const outDir =
          typeof args.output_dir === 'string' && args.output_dir.trim()
            ? args.output_dir.trim()
            : await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_res_'))
        await fsPromises.mkdir(outDir, { recursive: true })
        const dlDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_dl_'))

        try {
          const srcPath = await native.downloadUrlMedia(url, dlDir, kind)
          if (kind === 'audio') {
            const audioRes = await native.normalizeAudioWav(
              srcPath,
              path.join(outDir, 'resolved_audio.wav'),
              path.join(outDir, 'resolved_audio.mp3'),
            )
            return mcpTextResult({
              kind: 'audio',
              audio_path: audioRes.path,
              mime: audioRes.mime,
              duration: audioRes.duration,
              size: audioRes.size,
            })
          }

          let extractedAudioPath: string | null = null
          let extractedAudioDuration: number | null = null
          if (extractAudio) {
            try {
              const ex = await native.extractAudioFromVideo(
                srcPath,
                path.join(outDir, 'extracted_bgm.wav'),
                path.join(outDir, 'extracted_bgm.mp3'),
              )
              extractedAudioPath = ex.path ?? null
              extractedAudioDuration = ex.duration
            } catch (err) {
              if (!(err instanceof native.NoAudioTrackError)) throw err
            }
          }

          const outVideoPath = path.join(
            outDir,
            muteAudio ? 'resolved_motion_24fps_720p.mp4' : 'resolved_24fps_720p.mp4',
          )
          const meta = await native.normalizeVideoMp4(srcPath, outVideoPath, ratio, maxSec, undefined, muteAudio)
          return mcpTextResult({
            kind: 'video',
            video_path: outVideoPath,
            extracted_audio_path: extractedAudioPath,
            extracted_audio_duration: extractedAudioDuration,
            meta,
          })
        } finally {
          await fsPromises.rm(dlDir, { recursive: true, force: true }).catch(() => {})
        }
      },
    })

    // --- Tool 11: muse_transcode_video ---
    tools.push({
      definition: {
        name: 'muse_transcode_video',
        description: 'Transcode a local video into a strict Meta muse-video-2.0 compliant 24/1 CFR 720p H.264 MP4 with full-clip 48kHz stereo AAC (supports mute_audio / fast lossless mute_only and optional companion DASH audio merge).',
        annotations: {
          title: 'Transcode Video to 24/1 CFR 720p',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: 'object',
          properties: {
            input_path: { type: 'string', description: 'Local input video path.' },
            output_path: { type: 'string', description: 'Optional output MP4 path (defaults to temp dir).' },
            ratio: { type: 'string', description: 'auto (default) or explicit 720p ratio.' },
            max_sec: { type: 'integer', minimum: 4, maximum: 30, description: 'Max clip seconds (default 30).' },
            mute_audio: { type: 'boolean', description: 'Replace audio with exact-length 48kHz stereo silence (default false).' },
            mute_only: { type: 'boolean', description: 'Use fast lossless -c:v copy mute if already compliant 24/1 CFR 720p (default false).' },
            companion_audio_path: { type: 'string', description: 'Optional companion DASH audio path to merge (ignored if mute_audio/mute_only).' },
          },
          required: ['input_path'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const inputPath = String(args.input_path ?? '').trim()
        if (!inputPath) return mcpTextResult({ error: 'input_path 為必填。' }, { isError: true })
        const ratio = typeof args.ratio === 'string' && args.ratio.trim() ? args.ratio.trim() : 'auto'
        const maxSec = clampMotionDuration(typeof args.max_sec === 'number' ? args.max_sec : 30)
        const muteOnly = args.mute_only === true
        const muteAudio = muteOnly || args.mute_audio === true
        const companionAudio = !muteAudio && typeof args.companion_audio_path === 'string' && args.companion_audio_path.trim()
          ? args.companion_audio_path.trim()
          : undefined

        const [native, fsPromises, os, path] = await Promise.all([
          import('./native-media'),
          loadNodeFsPromises(),
          loadNodeOs(),
          loadNodePath(),
        ])
        const absInputPath = path.resolve(inputPath)
        const absCompanionAudio = companionAudio ? path.resolve(companionAudio) : undefined
        let outPath = typeof args.output_path === 'string' ? args.output_path.trim() : ''
        if (!outPath) {
          const outDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_tc_'))
          outPath = path.join(outDir, muteAudio ? 'out_motion_24fps_720p.mp4' : 'out_24fps_720p.mp4')
        } else {
          outPath = path.resolve(outPath)
          await fsPromises.mkdir(path.dirname(outPath), { recursive: true })
        }

        const meta = muteOnly
          ? await native.muteVideoMp4(absInputPath, outPath, ratio, maxSec)
          : await native.normalizeVideoMp4(absInputPath, outPath, ratio, maxSec, absCompanionAudio, muteAudio)
        const probe = await native.probeMedia(outPath)
        return mcpTextResult({ output_path: outPath, meta, probe })
      },
    })

    // --- Tool 12: muse_extract_audio ---
    tools.push({
      definition: {
        name: 'muse_extract_audio',
        description: 'Extract the audio track from a local video into 44.1kHz stereo WAV (or 192k MP3 if > 120 MiB).',
        annotations: {
          title: 'Extract Audio from Local Video',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: 'object',
          properties: {
            input_path: { type: 'string', description: 'Local video/audio file path.' },
            output_path: { type: 'string', description: 'Optional output WAV path (MP3 fallback written alongside if > 120 MiB).' },
          },
          required: ['input_path'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const inputPath = String(args.input_path ?? '').trim()
        if (!inputPath) return mcpTextResult({ error: 'input_path 為必填。' }, { isError: true })
        const [native, fsPromises, os, path] = await Promise.all([
          import('./native-media'),
          loadNodeFsPromises(),
          loadNodeOs(),
          loadNodePath(),
        ])
        const absInputPath = path.resolve(inputPath)
        let outWav = typeof args.output_path === 'string' ? args.output_path.trim() : ''
        let outMp3: string
        if (!outWav) {
          const outDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_exa_'))
          outWav = path.join(outDir, 'extracted.wav')
          outMp3 = path.join(outDir, 'extracted.mp3')
        } else {
          outWav = path.resolve(outWav)
          await fsPromises.mkdir(path.dirname(outWav), { recursive: true })
          const parsed = path.parse(outWav)
          outMp3 = path.join(parsed.dir, `${parsed.name}.mp3`)
        }
        const res = await native.extractAudioFromVideo(absInputPath, outWav, outMp3)
        return mcpTextResult({
          output_path: res.path,
          mime: res.mime,
          ext: res.ext,
          duration: res.duration,
          size: res.size,
        })
      },
    })

    // --- Tool 13: muse_mux_audio ---
    tools.push({
      definition: {
        name: 'muse_mux_audio',
        description: 'Losslessly mux an audio track (or audio extracted from another video) onto a local video using -c:v copy (with automatic H.264 fallback for non-MP4 codecs like VP8). Supports replace and mix modes with offset_sec and gain controls.',
        annotations: {
          title: 'Lossless Audio Mux into Video',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: 'object',
          properties: {
            video_path: { type: 'string', description: 'Target video path.' },
            audio_path: { type: 'string', description: 'Audio file OR video file whose audio track will be muxed.' },
            output_path: { type: 'string', description: 'Optional output MP4 path.' },
            mode: { type: 'string', enum: ['replace', 'mix'], description: 'Default replace.' },
            offset_sec: { type: 'number', minimum: -600, maximum: 600, description: 'Positive delays audio; negative trims start.' },
            audio_gain: { type: 'number', minimum: 0, maximum: 2, description: 'Gain for new audio (default 1.0).' },
            original_gain: { type: 'number', minimum: 0, maximum: 2, description: 'Gain for original video audio in mix mode (default 0.25).' },
          },
          required: ['video_path', 'audio_path'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const videoPath = String(args.video_path ?? '').trim()
        const audioPath = String(args.audio_path ?? '').trim()
        if (!videoPath || !audioPath) {
          return mcpTextResult({ error: 'video_path 與 audio_path 均為必填。' }, { isError: true })
        }
        const mode: MuxAudioMode = args.mode === 'mix' ? 'mix' : 'replace'
        const [native, fsPromises, os, path] = await Promise.all([
          import('./native-media'),
          loadNodeFsPromises(),
          loadNodeOs(),
          loadNodePath(),
        ])
        const absVideoPath = path.resolve(videoPath)
        const absAudioPath = path.resolve(audioPath)
        let outPath = typeof args.output_path === 'string' ? args.output_path.trim() : ''
        if (!outPath) {
          const outDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_mux_'))
          outPath = path.join(outDir, 'muxed.mp4')
        } else {
          outPath = path.resolve(outPath)
          await fsPromises.mkdir(path.dirname(outPath), { recursive: true })
        }
        const meta = await native.muxAudioIntoVideo(absVideoPath, absAudioPath, outPath, {
          mode,
          offsetSec: typeof args.offset_sec === 'number' ? args.offset_sec : 0,
          audioGain: typeof args.audio_gain === 'number' ? args.audio_gain : 1,
          originalGain: typeof args.original_gain === 'number' ? args.original_gain : 0.25,
        })
        const probe = await native.probeMedia(outPath)
        return mcpTextResult({ output_path: outPath, meta, probe })
      },
    })

    // --- Tool 14: muse_download_video ---
    tools.push({
      definition: {
        name: 'muse_download_video',
        description: 'Download a completed Meta muse-video-2.0 video (GET /v1/videos/:id/content) to a local MP4 path, optionally running lossless audio muxing in one shot when mux_audio_path is supplied.',
        annotations: {
          title: 'Download Generated Video (+ Optional Mux)',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: 'object',
          properties: {
            video_id: { type: 'string', description: 'Completed Meta video job ID.' },
            output_path: { type: 'string', description: 'Optional local destination MP4 path.' },
            mux_audio_path: { type: 'string', description: 'Optional audio/video file to losslessly mux onto the downloaded MP4.' },
            mux_mode: { type: 'string', enum: ['replace', 'mix'], description: 'Default replace.' },
            offset_sec: { type: 'number', minimum: -600, maximum: 600 },
            audio_gain: { type: 'number', minimum: 0, maximum: 2 },
            original_gain: { type: 'number', minimum: 0, maximum: 2 },
          },
          required: ['video_id'],
          additionalProperties: false,
        },
      },
      async handler(args, ctx) {
        const apiKey = requireMetaApiKey(ctx)
        const videoId = String(args.video_id ?? '').trim()
        const valid = validateRemoteId(videoId)
        const subPath = `/v1/videos/${videoId}/content`
        if (!valid.ok || !isAllowedMetaPath(subPath)) {
          return mcpTextResult({ error: '無效的 video_id 格式。' }, { isError: true })
        }

        const [native, fsPromises, os, path] = await Promise.all([
          import('./native-media'),
          loadNodeFsPromises(),
          loadNodeOs(),
          loadNodePath(),
        ])
        let outPath = typeof args.output_path === 'string' ? args.output_path.trim() : ''
        if (!outPath) {
          const outDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_dlv_'))
          outPath = path.join(outDir, `${videoId}.mp4`)
        } else {
          await fsPromises.mkdir(path.dirname(outPath), { recursive: true })
        }

        const res = await metaApiFetch(subPath, '', { method: 'GET' }, apiKey, fetchFn)
        if (!res.ok) {
          const body = await readJsonOrText(res)
          return mcpTextResult({ error: extractApiError(res.status, body), status: res.status }, { isError: true })
        }
        const bytes = new Uint8Array(await res.arrayBuffer())
        const muxAudioPath = typeof args.mux_audio_path === 'string' ? args.mux_audio_path.trim() : ''
        if (!muxAudioPath) {
          await fsPromises.writeFile(outPath, bytes)
          return mcpTextResult({
            video_id: videoId,
            output_path: outPath,
            bytes: bytes.byteLength,
            muxed: false,
          })
        }

        const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_dlm_'))
        try {
          const rawPath = path.join(tmpDir, 'raw.mp4')
          await fsPromises.writeFile(rawPath, bytes)
          const absMuxAudio = path.resolve(muxAudioPath)
          const absOutPath = path.resolve(outPath)
          const muxMeta = await native.muxAudioIntoVideo(rawPath, absMuxAudio, absOutPath, {
            mode: args.mux_mode === 'mix' ? 'mix' : 'replace',
            offsetSec: typeof args.offset_sec === 'number' ? args.offset_sec : 0,
            audioGain: typeof args.audio_gain === 'number' ? args.audio_gain : 1,
            originalGain: typeof args.original_gain === 'number' ? args.original_gain : 0.25,
          })
          const finalStat = await fsPromises.stat(absOutPath)
          return mcpTextResult({
            video_id: videoId,
            output_path: absOutPath,
            bytes: finalStat.size,
            muxed: true,
            mux_meta: muxMeta,
          })
        } finally {
          await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
        }
      },
    })

    // --- Tool 15: muse_motion_transfer_pipeline ---
    tools.push({
      definition: {
        name: 'muse_motion_transfer_pipeline',
        description: 'All-in-one Decoupled Motion Transfer orchestrator: resolves/normalizes motion video (strict 24/1 CFR 720p pure-silent @Video1), extracts clean BGM, builds or Vision-analyzes a @Image1-First Persona-Lock prompt, submits to Meta muse-video-2.0 (omitting reference_videos in script_only_i2v), and optionally polls, downloads, and losslessly Auto-Muxes the BGM.',
        annotations: {
          title: 'All-in-One Motion Transfer Pipeline',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: 'object',
          properties: {
            outfit_image_path: { type: 'string', description: 'Local path to today\'s outfit/character portrait (@Image1).' },
            outfit_image_url: { type: 'string', description: 'data: URL or public https:// URL for @Image1.' },
            motion_video_path: { type: 'string', description: 'Local path to driving motion clip.' },
            motion_video_url: { type: 'string', description: 'Public https:// URL (IG/TikTok/YT/MP4) for driving motion clip.' },
            character_name: { type: 'string', description: 'Character name.' },
            character_persona: { type: 'string', description: 'Personality & demeanor lock.' },
            character_traits: { type: 'string', description: 'Optional appearance traits (omitted when using_custom_outfit=true).' },
            using_custom_outfit: { type: 'boolean', description: 'Default true.' },
            transfer_mode: { type: 'string', enum: [...TRANSFER_MODES], description: 'Default body_camera_only.' },
            ratio: { type: 'string', description: 'auto (default from driving video) or explicit 720p ratio.' },
            duration: { type: 'integer', minimum: 4, maximum: 30 },
            auto_mux_bgm: { type: 'boolean', description: 'Extract original BGM and losslessly Auto-Mux after download (default true).' },
            custom_scene: { type: 'string' },
            story_note: { type: 'string' },
            prompt_override: { type: 'string', description: 'Explicit shot prompt override.' },
            use_vision: { type: 'boolean', description: 'Use Dual-Key Genie Vision to analyze 4 keyframes + @Image1 (default false).' },
            wait_and_download_to: { type: 'string', description: 'Optional local output MP4 path: polls until completed, downloads, and Auto-Muxes BGM.' },
            poll_timeout_sec: { type: 'number', minimum: 10, maximum: 900, description: 'Default 300.' },
          },
          required: ['character_name'],
          additionalProperties: false,
        },
      },
      async handler(args, ctx) {
        const apiKey = requireMetaApiKey(ctx)
        const characterName = String(args.character_name ?? '').trim()
        if (!characterName) {
          return mcpTextResult({ error: 'character_name 為必填。' }, { isError: true })
        }

        const outfitSource =
          (typeof args.outfit_image_path === 'string' && args.outfit_image_path.trim()) ||
          (typeof args.outfit_image_url === 'string' && args.outfit_image_url.trim())
        if (!outfitSource) {
          return mcpTextResult({ error: '必須提供 outfit_image_path 或 outfit_image_url。' }, { isError: true })
        }

        const motionPathArg = typeof args.motion_video_path === 'string' ? args.motion_video_path.trim() : ''
        const motionUrlArg = typeof args.motion_video_url === 'string' ? args.motion_video_url.trim() : ''
        if (!motionPathArg && !motionUrlArg) {
          return mcpTextResult({ error: '必須提供 motion_video_path 或 motion_video_url。' }, { isError: true })
        }

        const rawTransferMode = String(args.transfer_mode ?? 'body_camera_only')
        if (!(TRANSFER_MODES as readonly string[]).includes(rawTransferMode)) {
          return mcpTextResult({ error: `無效的 transfer_mode：${rawTransferMode}` }, { isError: true })
        }
        const transferMode = rawTransferMode as MotionTransferMode
        const omitVideos = transferMode === 'script_only_i2v'
        const autoMuxBgm = args.auto_mux_bgm !== false
        const usingCustomOutfit = args.using_custom_outfit !== false
        const reqRatio = typeof args.ratio === 'string' && args.ratio.trim() ? args.ratio.trim() : 'auto'

        const [native, fsPromises, os, path] = await Promise.all([
          import('./native-media'),
          loadNodeFsPromises(),
          loadNodeOs(),
          loadNodePath(),
        ])

        const outfitImg = await resolveReferenceImage(outfitSource, ctx)
        const workDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'muse_mcp_pipe_'))

        try {
          let sourceVideoPath = motionPathArg ? path.resolve(motionPathArg) : ''
          if (!sourceVideoPath) {
            const dlDir = path.join(workDir, 'dl')
            await fsPromises.mkdir(dlDir, { recursive: true })
            sourceVideoPath = await native.downloadUrlMedia(motionUrlArg, dlDir, 'video')
          }

          const srcProbe = await native.probeMedia(sourceVideoPath)
          const duration = clampMotionDuration(
            typeof args.duration === 'number' && args.duration > 0
              ? args.duration
              : srcProbe.videoDuration || srcProbe.duration || 10,
          )

          let extractedAudioPath: string | null = null
          if (autoMuxBgm) {
            try {
              const ex = await native.extractAudioFromVideo(
                sourceVideoPath,
                path.join(workDir, 'extracted_bgm.wav'),
                path.join(workDir, 'extracted_bgm.mp3'),
              )
              extractedAudioPath = ex.path ?? null
            } catch (err) {
              if (!(err instanceof native.NoAudioTrackError)) throw err
            }
          }

          let silentVideoPath: string | null = null
          let targetRatio: RatioKey = isRatioKey(reqRatio) ? reqRatio : '16:9'
          if (!omitVideos) {
            silentVideoPath = path.join(workDir, 'motion_silent_24fps_720p.mp4')
            const tcMeta = await native.normalizeVideoMp4(
              sourceVideoPath,
              silentVideoPath,
              reqRatio,
              duration,
              undefined,
              true,
            )
            targetRatio = tcMeta.ratio
          } else if (!isRatioKey(reqRatio) && srcProbe.width > 0 && srcProbe.height > 0) {
            const { pick720pTarget } = await import('#shared/utils/mp4-meta')
            targetRatio = pick720pTarget(srcProbe.width, srcProbe.height).ratio
          }

          let prompt = typeof args.prompt_override === 'string' ? args.prompt_override.trim() : ''
          let motionSummary = ''
          if (!prompt && args.use_vision === true) {
            const visionRes = await runGenieMotionVision(
              {
                outfit_image: outfitImg.image_url,
                video_path: silentVideoPath || sourceVideoPath,
                character_name: characterName,
                character_persona: args.character_persona,
                character_traits: args.character_traits,
                using_custom_outfit: usingCustomOutfit,
                transfer_mode: transferMode,
                duration_sec: duration,
                audio_mode: 'motion_only',
                scene_mode: args.custom_scene ? 'custom_scene' : 'keep_scene',
                custom_scene: args.custom_scene,
                story_note: args.story_note,
              },
              ctx,
              fetchFn,
            )
            prompt = visionRes.shot_prompt
            motionSummary = visionRes.motion_summary
          }
          if (!prompt) {
            prompt = buildMotionTransferPrompt({
              characterName,
              characterPersona: typeof args.character_persona === 'string' ? args.character_persona : undefined,
              characterTraits: typeof args.character_traits === 'string' ? args.character_traits : undefined,
              usingCustomOutfit,
              transferMode,
              imageCount: 1,
              audioMode: 'motion_only',
              hasExtractedAudio: false,
              hasCharacterVoice: false,
              sceneMode: args.custom_scene ? 'custom_scene' : 'keep_scene',
              customScene: typeof args.custom_scene === 'string' ? args.custom_scene : undefined,
              storyNote: typeof args.story_note === 'string' ? args.story_note : undefined,
              durationSec: duration,
              motionSummary,
            })
          }
          if (omitVideos) {
            prompt = stripVideoTags(prompt)
          }

          const refVideos: VideoRefPayload[] = []
          if (!omitVideos && silentVideoPath) {
            const up = await uploadLocalFileToMetaFiles(silentVideoPath, apiKey, fetchFn, 'video/mp4')
            refVideos.push({ file_id: up.id })
          }

          const wireBody: Record<string, unknown> = {
            model: META_VIDEO_MODEL,
            prompt,
            duration,
            ratio: targetRatio,
            resolution: '720p',
            reference_images: [outfitImg],
            ...(refVideos.length > 0 ? { reference_videos: refVideos } : {}),
          }

          const createRes = await metaApiFetch(
            '/v1/videos',
            '',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(wireBody),
            },
            apiKey,
            fetchFn,
          )
          const createdJob = await readJsonOrText(createRes)
          if (!createRes.ok) {
            await fsPromises.rm(workDir, { recursive: true, force: true }).catch(() => {})
            return mcpTextResult(
              { error: extractApiError(createRes.status, createdJob), status: createRes.status },
              { isError: true },
            )
          }

          let finalJob = createdJob
          let downloadedPath: string | null = null
          let autoMuxedBgm = false
          const waitDestRaw =
            typeof args.wait_and_download_to === 'string' ? args.wait_and_download_to.trim() : ''

          if (waitDestRaw && typeof createdJob.id === 'string' && createdJob.id) {
            const validJobId = validateRemoteId(createdJob.id)
            const contentPath = `/v1/videos/${createdJob.id}/content`
            if (!validJobId.ok || !isAllowedMetaPath(contentPath)) {
              throw new Error('Meta API 回傳無效的 video id。')
            }
            const waitDest = path.resolve(waitDestRaw)
            const timeoutSec = typeof args.poll_timeout_sec === 'number' ? args.poll_timeout_sec : 300
            finalJob = await pollMetaVideoUntilDone(validJobId.id, apiKey, fetchFn, timeoutSec)
            const st = String(finalJob.status ?? '').toLowerCase()
            if (st === 'completed' || st === 'succeeded') {
              const dlRes = await metaApiFetch(contentPath, '', { method: 'GET' }, apiKey, fetchFn)
              if (!dlRes.ok) {
                const dlErr = await readJsonOrText(dlRes)
                throw new Error(extractApiError(dlRes.status, dlErr))
              }
              const rawBytes = new Uint8Array(await dlRes.arrayBuffer())
              await fsPromises.mkdir(path.dirname(waitDest), { recursive: true })
              if (autoMuxBgm && extractedAudioPath) {
                const rawOut = path.join(workDir, 'generated_raw.mp4')
                await fsPromises.writeFile(rawOut, rawBytes)
                await native.muxAudioIntoVideo(rawOut, extractedAudioPath, waitDest, {
                  mode: 'replace',
                })
                autoMuxedBgm = true
              } else {
                await fsPromises.writeFile(waitDest, rawBytes)
              }
              downloadedPath = waitDest
            }
          }

          return mcpTextResult({
            job: finalJob,
            prompt,
            motion_summary: motionSummary || null,
            transfer_mode: transferMode,
            omitted_reference_videos: omitVideos,
            ratio: targetRatio,
            duration,
            work_dir: workDir,
            silent_video_path: silentVideoPath,
            extracted_audio_path: extractedAudioPath,
            downloaded_path: downloadedPath,
            auto_muxed_bgm: autoMuxedBgm,
          })
        } catch (err) {
          await fsPromises.rm(workDir, { recursive: true, force: true }).catch(() => {})
          throw err
        }
      },
    })

    // --- Tool 16: muse_compare_clips ---
    tools.push({
      definition: {
        name: 'muse_compare_clips',
        description: 'Read-only comparison of a reference clip against a generated clip (and optional second generated clip) using ffmpeg. Writes a compact JSON report and stacked side-by-side contact sheet JPEG to disk and returns file paths and metrics (no base64 blobs).',
        annotations: {
          title: 'Compare Reference & Generated Clips',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          type: 'object',
          properties: {
            reference_path: { type: 'string', description: 'Local path to unmodified reference video.' },
            generated_path: { type: 'string', description: 'Local path to generated video.' },
            generated_b_path: { type: 'string', description: 'Optional local path to second generated video.' },
            interval_sec: { type: 'number', minimum: 0.2, maximum: 60, description: 'Frame sampling interval in seconds (default 1).' },
            output_dir: { type: 'string', description: 'Optional output directory for compare-sheet.jpg and compare-report.json.' },
          },
          required: ['reference_path', 'generated_path'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const referencePath = typeof args.reference_path === 'string' ? args.reference_path.trim() : ''
        const generatedPath = typeof args.generated_path === 'string' ? args.generated_path.trim() : ''
        if (!referencePath || !generatedPath) {
          return mcpTextResult({ error: 'reference_path 與 generated_path 均為必填非空字串。' }, { isError: true })
        }
        if (args.generated_b_path !== undefined && args.generated_b_path !== null && typeof args.generated_b_path !== 'string') {
          return mcpTextResult({ error: 'generated_b_path 必須為字串。' }, { isError: true })
        }
        if (args.output_dir !== undefined && args.output_dir !== null && typeof args.output_dir !== 'string') {
          return mcpTextResult({ error: 'output_dir 必須為字串。' }, { isError: true })
        }
        if (args.interval_sec !== undefined && args.interval_sec !== null && typeof args.interval_sec !== 'number') {
          return mcpTextResult({ error: 'interval_sec 必須為數字。' }, { isError: true })
        }
        const generatedBPath =
          typeof args.generated_b_path === 'string' && args.generated_b_path.trim()
            ? args.generated_b_path.trim()
            : undefined
        const outputDir =
          typeof args.output_dir === 'string' && args.output_dir.trim()
            ? args.output_dir.trim()
            : undefined
        const intervalSec = typeof args.interval_sec === 'number' ? args.interval_sec : undefined
        const { compareClips } = await import('./clip-compare')
        const result = await compareClips({
          referencePath,
          generatedPath,
          generatedBPath,
          intervalSec,
          outputDir,
        })
        return mcpTextResult(result)
      },
    })

    // --- Tool 17: muse_cut_and_check ---
    tools.push({
      definition: {
        name: 'muse_cut_and_check',
        description: 'Hard-cut a local video at cut_end_sec (default 10.8s) preserving resolution, fps, and original audio with zero fade or BGM; extract timestamped review frames and contact sheet; run quantitative cut/fade/audio checks while keeping visual checks strictly unverified; optionally run local Japanese faster-whisper ASR; and write tool-check-report.json.',
        annotations: {
          title: 'Hard-Cut Video & Self-Check Report',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: 'object',
          properties: {
            input_path: { type: 'string', description: 'Local path to source video file.' },
            cut_end_sec: { type: 'number', minimum: 0.1, maximum: 3600, description: 'Hard-cut end timestamp in seconds (default 10.8).' },
            output_path: { type: 'string', description: 'Optional output MP4 path (defaults to output_dir/tool-<name>.mp4; never overwrites input_path).' },
            output_dir: { type: 'string', description: 'Optional directory for JSON report, extracted frames, contact sheet, and default cut MP4.' },
            run_asr: { type: 'boolean', description: 'Attempt local Japanese ASR via faster-whisper if installed (default true).' },
            expected_lines: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional expected Japanese dialogue lines to compare against ASR output.',
            },
            overwrite: { type: 'boolean', description: 'Allow overwriting an existing output_path (never allowed if equal to input_path; default false).' },
          },
          required: ['input_path'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const inputPath = typeof args.input_path === 'string' ? args.input_path.trim() : ''
        if (!inputPath) {
          return mcpTextResult({ error: 'input_path 為必填非空字串。' }, { isError: true })
        }
        if (args.cut_end_sec !== undefined && args.cut_end_sec !== null && typeof args.cut_end_sec !== 'number') {
          return mcpTextResult({ error: 'cut_end_sec 必須為數字。' }, { isError: true })
        }
        if (args.output_path !== undefined && args.output_path !== null && typeof args.output_path !== 'string') {
          return mcpTextResult({ error: 'output_path 必須為字串。' }, { isError: true })
        }
        if (args.output_dir !== undefined && args.output_dir !== null && typeof args.output_dir !== 'string') {
          return mcpTextResult({ error: 'output_dir 必須為字串。' }, { isError: true })
        }
        if (args.run_asr !== undefined && args.run_asr !== null && typeof args.run_asr !== 'boolean') {
          return mcpTextResult({ error: 'run_asr 必須為布林值。' }, { isError: true })
        }
        if (args.overwrite !== undefined && args.overwrite !== null && typeof args.overwrite !== 'boolean') {
          return mcpTextResult({ error: 'overwrite 必須為布林值。' }, { isError: true })
        }
        let expectedLines: string[] | undefined
        if (args.expected_lines !== undefined && args.expected_lines !== null) {
          if (!Array.isArray(args.expected_lines) || args.expected_lines.some(v => typeof v !== 'string')) {
            return mcpTextResult({ error: 'expected_lines 必須為字串陣列。' }, { isError: true })
          }
          expectedLines = args.expected_lines as string[]
        }

        const { cutAndCheckVideo } = await import('./cut-and-check')
        const result = await cutAndCheckVideo({
          inputPath,
          cutEndSec: typeof args.cut_end_sec === 'number' ? args.cut_end_sec : undefined,
          outputPath: typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path.trim() : undefined,
          outputDir: typeof args.output_dir === 'string' && args.output_dir.trim() ? args.output_dir.trim() : undefined,
          runAsr: typeof args.run_asr === 'boolean' ? args.run_asr : undefined,
          expectedLines,
          overwrite: typeof args.overwrite === 'boolean' ? args.overwrite : undefined,
        })
        return mcpTextResult(result)
      },
    })

    // --- Tool 18: muse_burn_subtitles ---
    tools.push({
      definition: {
        name: 'muse_burn_subtitles',
        description: 'Burn bilingual subtitles (Traditional Chinese on top, English below) onto a local video using ImageMagick PNG rendering + ffmpeg overlay (works without libass/drawtext). Preserves original resolution, aspect ratio, duration, and copies original audio losslessly. Prefers explicit cue timestamps (never invokes ASR when timestamps are provided); optionally falls back to local faster-whisper ASR when all cues omit timestamps and refuses to guess timing if unavailable. Never overwrites input_path.',
        annotations: {
          title: 'Burn Bilingual Subtitles (ZH/EN)',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: 'object',
          properties: {
            input_path: { type: 'string', description: 'Local path to source video file.' },
            output_path: { type: 'string', description: 'Optional output MP4 path (must differ from input_path; refuses existing file unless overwrite=true).' },
            cues: {
              type: 'array',
              minItems: 1,
              maxItems: 500,
              description: 'Ordered bilingual subtitle cues (Traditional Chinese above English). Provide start_sec & end_sec on all cues for explicit timing, or omit on all cues to use local faster-whisper ASR.',
              items: {
                type: 'object',
                properties: {
                  start_sec: { type: 'number', minimum: 0 },
                  end_sec: { type: 'number', exclusiveMinimum: 0 },
                  zh: { type: 'string' },
                  en: { type: 'string' },
                },
                required: ['zh', 'en'],
                additionalProperties: false,
              },
            },
            position: {
              type: 'string',
              enum: ['lower', 'upper'],
              description: 'Subtitle vertical placement (default lower: upper part of lower third, keeping >=18% Reels bottom UI safe margin).',
            },
            font_path: { type: 'string', description: 'Optional explicit font file path (defaults to Noto Sans TC / installed CJK font).' },
            font_scale: { type: 'number', minimum: 0.7, maximum: 1.5, description: 'Optional font size multiplier (default 1.0).' },
            asr_language: { type: 'string', description: 'Optional language hint when untimed cues use local faster-whisper ASR (default auto).' },
            overwrite: { type: 'boolean', description: 'Allow overwriting an existing output_path (never allowed if equal to input_path; default false).' },
          },
          required: ['input_path', 'cues'],
          additionalProperties: false,
        },
      },
      async handler(args) {
        const inputPath = typeof args.input_path === 'string' ? args.input_path.trim() : ''
        if (!inputPath) {
          return mcpTextResult({ error: 'input_path 為必填非空字串。' }, { isError: true })
        }
        if (!Array.isArray(args.cues)) {
          return mcpTextResult({ error: 'cues 必須係字幕物件陣列。' }, { isError: true })
        }
        if (args.output_path !== undefined && args.output_path !== null && typeof args.output_path !== 'string') {
          return mcpTextResult({ error: 'output_path 必須為字串。' }, { isError: true })
        }
        if (args.position !== undefined && args.position !== null && args.position !== 'lower' && args.position !== 'upper') {
          return mcpTextResult({ error: 'position 僅支援 lower 或 upper。' }, { isError: true })
        }
        if (args.font_path !== undefined && args.font_path !== null && typeof args.font_path !== 'string') {
          return mcpTextResult({ error: 'font_path 必須為字串。' }, { isError: true })
        }
        if (args.font_scale !== undefined && args.font_scale !== null && typeof args.font_scale !== 'number') {
          return mcpTextResult({ error: 'font_scale 必須為數字。' }, { isError: true })
        }
        if (args.asr_language !== undefined && args.asr_language !== null && typeof args.asr_language !== 'string') {
          return mcpTextResult({ error: 'asr_language 必須為字串。' }, { isError: true })
        }
        if (args.overwrite !== undefined && args.overwrite !== null && typeof args.overwrite !== 'boolean') {
          return mcpTextResult({ error: 'overwrite 必須為布林值。' }, { isError: true })
        }

        const { burnSubtitles } = await import('./burn-subtitles')
        const result = await burnSubtitles({
          inputPath,
          outputPath: typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path.trim() : undefined,
          cues: args.cues as Array<{ start_sec?: number; end_sec?: number; zh: string; en: string }>,
          position: args.position === 'upper' || args.position === 'lower' ? args.position : undefined,
          fontPath: typeof args.font_path === 'string' && args.font_path.trim() ? args.font_path.trim() : undefined,
          fontScale: typeof args.font_scale === 'number' ? args.font_scale : undefined,
          asrLanguage: typeof args.asr_language === 'string' && args.asr_language.trim() ? args.asr_language.trim() : undefined,
          overwrite: typeof args.overwrite === 'boolean' ? args.overwrite : undefined,
        })
        return mcpTextResult(result)
      },
    })

    // --- Tool 19: muse_generate_styling ---
    tools.push({
      definition: {
        name: 'muse_generate_styling',
        description:
          'Generate ONE styling still image using Meta muse-image-2.0 via POST /v1/images/edits (note: POST /v1/images/generations is text-to-image only and does not accept reference images). ' +
          'Reference images are sent in exact stable order so prompts can refer to Image 1 / @Image1, Image 2 / @Image2, Image 3 / @Image3: ' +
          '@Image1 (Image 1) = styling_reference_image (required clothing/styling reference); ' +
          '@Image2 (Image 2) = face_baseline_image (optional face/character baseline); ' +
          '@Image3 (Image 3) = bust_baseline_image (optional bust/body baseline; if face_baseline_image is omitted and bust_baseline_image is supplied, bust_baseline_image is sent as @Image2). ' +
          'Accepts local file paths (stdio), data:image/... URLs, or public https:// URLs; defaults to aspect_ratio "9:16" (720x1280) and model "muse-image-2.0". ' +
          'Retries once with MUSE_GENIE_API_KEY on 403 client_attestation_denied when configured for api.meta.ai. ' +
          'Detects real output format (png/jpeg/webp) and dimensions from image bytes, creates parent directories, and never overwrites an existing file unless overwrite=true (never overwrites a supplied local input reference image).',
        annotations: {
          title: 'Generate Styling Still Image',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description:
                'Styling prompt. Refer to supplied reference images in order as @Image1 (styling_reference_image), @Image2 (face_baseline_image, or bust_baseline_image if face_baseline_image is omitted), @Image3 (bust_baseline_image when both baselines are supplied).',
            },
            styling_reference_image: {
              type: 'string',
              description:
                'Required clothing/styling reference image (@Image1): local file path (stdio), data:image/... URL, or public https:// URL.',
            },
            face_baseline_image: {
              type: 'string',
              description:
                'Optional character face baseline image (@Image2 when supplied): local file path (stdio), data:image/... URL, or public https:// URL.',
            },
            bust_baseline_image: {
              type: 'string',
              description:
                'Optional character bust/body baseline image (@Image3 when face_baseline_image is also supplied, otherwise @Image2): local file path (stdio), data:image/... URL, or public https:// URL.',
            },
            aspect_ratio: {
              type: 'string',
              enum: ['9:16', '16:9', '1:1', '3:4', '4:3', '21:9'],
              description: 'Target aspect ratio (default "9:16" -> 720x1280). Maps to muse-image-2.0 compatible pixel sizes.',
            },
            output_path: {
              type: 'string',
              description: 'Required local path to write the generated image. Parent directories are created automatically. Fails if file already exists unless overwrite=true.',
            },
            overwrite: {
              type: 'boolean',
              description: 'Allow overwriting an existing output_path (default false; never allows overwriting a supplied local reference image).',
            },
            model: {
              type: 'string',
              description: 'Image generation model ID (default "muse-image-2.0").',
            },
          },
          required: ['prompt', 'styling_reference_image', 'output_path'],
          additionalProperties: false,
        },
      },
      async handler(args, ctx) {
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (!prompt) {
          return mcpTextResult({ error: 'prompt 為必填非空字串。' }, { isError: true })
        }

        const stylingRefRaw =
          typeof args.styling_reference_image === 'string' ? args.styling_reference_image.trim() : ''
        if (!stylingRefRaw) {
          return mcpTextResult({ error: 'styling_reference_image 為必填非空字串。' }, { isError: true })
        }

        const outputPathRaw = typeof args.output_path === 'string' ? args.output_path.trim() : ''
        if (!outputPathRaw) {
          return mcpTextResult({ error: 'output_path 為必填非空字串。' }, { isError: true })
        }

        if (
          args.face_baseline_image !== undefined &&
          args.face_baseline_image !== null &&
          typeof args.face_baseline_image !== 'string'
        ) {
          return mcpTextResult({ error: 'face_baseline_image 必須為字串。' }, { isError: true })
        }
        const faceBaselineRaw =
          typeof args.face_baseline_image === 'string' ? args.face_baseline_image.trim() : ''

        if (
          args.bust_baseline_image !== undefined &&
          args.bust_baseline_image !== null &&
          typeof args.bust_baseline_image !== 'string'
        ) {
          return mcpTextResult({ error: 'bust_baseline_image 必須為字串。' }, { isError: true })
        }
        const bustBaselineRaw =
          typeof args.bust_baseline_image === 'string' ? args.bust_baseline_image.trim() : ''

        if (
          args.aspect_ratio !== undefined &&
          args.aspect_ratio !== null &&
          typeof args.aspect_ratio !== 'string'
        ) {
          return mcpTextResult({ error: 'aspect_ratio 必須為字串。' }, { isError: true })
        }

        if (
          args.overwrite !== undefined &&
          args.overwrite !== null &&
          typeof args.overwrite !== 'boolean'
        ) {
          return mcpTextResult({ error: 'overwrite 必須為布林值。' }, { isError: true })
        }
        const overwrite = args.overwrite === true

        const {
          DEFAULT_STYLING_ASPECT_RATIO,
          DEFAULT_STYLING_IMAGE_MODEL,
          decodeGeneratedImageBase64,
          inspectImageBytes,
          mapAspectRatioToSize,
          preflightOutputPath,
          writeGeneratedImageFile,
        } = await import('./generate-styling')

        const aspectRatioRaw =
          typeof args.aspect_ratio === 'string' && args.aspect_ratio.trim()
            ? args.aspect_ratio.trim()
            : DEFAULT_STYLING_ASPECT_RATIO
        const sizeSpec = mapAspectRatioToSize(aspectRatioRaw)

        if (args.model !== undefined && args.model !== null && typeof args.model !== 'string') {
          return mcpTextResult({ error: 'model 必須為非空字串。' }, { isError: true })
        }
        const model =
          args.model === undefined || args.model === null
            ? DEFAULT_STYLING_IMAGE_MODEL
            : args.model.trim()
        // eslint-disable-next-line no-control-regex
        if (!model || /[\x00-\x1f\x7f]/.test(model)) {
          return mcpTextResult({ error: 'model 必須為有效非空字串。' }, { isError: true })
        }

        const apiKey = requireMetaApiKey(ctx)

        const orderedRefs: Array<{
          role: 'styling_reference_image' | 'face_baseline_image' | 'bust_baseline_image'
          raw: string
        }> = [{ role: 'styling_reference_image', raw: stylingRefRaw }]
        if (faceBaselineRaw) {
          orderedRefs.push({ role: 'face_baseline_image', raw: faceBaselineRaw })
        }
        if (bustBaselineRaw) {
          orderedRefs.push({ role: 'bust_baseline_image', raw: bustBaselineRaw })
        }

        const resolvedImages: Array<{ image_url: string }> = []
        const localInputPaths: string[] = []
        const orderEntries: Array<{
          index: number
          tag: string
          role: 'styling_reference_image' | 'face_baseline_image' | 'bust_baseline_image'
          source_type: 'data_url' | 'https_url' | 'local_file'
        }> = []

        for (let i = 0; i < orderedRefs.length; i += 1) {
          const item = orderedRefs[i]!
          const sourceType: 'data_url' | 'https_url' | 'local_file' = item.raw.startsWith('data:')
            ? 'data_url'
            : item.raw.startsWith('https://') || item.raw.startsWith('http://')
              ? 'https_url'
              : 'local_file'
          const resolved = await resolveReferenceImage(item.raw, ctx)
          resolvedImages.push(resolved)
          if (sourceType === 'local_file') {
            localInputPaths.push(item.raw)
          }
          orderEntries.push({
            index: i + 1,
            tag: `@Image${i + 1}`,
            role: item.role,
            source_type: sourceType,
          })
        }

        // Pre-flight output path checks BEFORE making any paid Meta API request.
        const absOutPath = await preflightOutputPath(outputPathRaw, overwrite, localInputPaths)

        const wireBody = {
          model,
          prompt,
          images: resolvedImages.map((img) => ({ image_url: img.image_url })),
          size: sizeSpec.size,
          n: 1,
          response_format: 'b64_json',
        }
        const serializedBody = JSON.stringify(wireBody)

        let res = await metaApiFetch(
          '/v1/images/edits',
          '',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: serializedBody,
          },
          apiKey,
          fetchFn,
        )
        let body = await readJsonOrText(res)
        let usedGenieFallback = false

        const errObj = isPlainObject(body.error) ? body.error : null
        const genieKey = String(ctx.genieApiKey ?? '').trim()
        const rawGenieBase = String(ctx.genieBaseUrl ?? '').trim()
        let genieTargetsOfficialMeta = !rawGenieBase
        if (rawGenieBase) {
          try {
            genieTargetsOfficialMeta = new URL(rawGenieBase).origin === 'https://api.meta.ai'
          } catch {
            genieTargetsOfficialMeta = false
          }
        }

        if (
          !res.ok &&
          res.status === 403 &&
          errObj?.code === 'client_attestation_denied' &&
          genieKey &&
          genieKey !== apiKey &&
          genieTargetsOfficialMeta
        ) {
          res = await metaApiFetch(
            '/v1/images/edits',
            '',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: serializedBody,
            },
            genieKey,
            fetchFn,
          )
          body = await readJsonOrText(res)
          usedGenieFallback = true
        }

        if (!res.ok) {
          return mcpTextResult(
            { error: extractApiError(res.status, body), status: res.status },
            { isError: true },
          )
        }

        const dataArr = Array.isArray(body.data) ? body.data : []
        const firstItem = isPlainObject(dataArr[0]) ? dataArr[0] : null
        const b64 = typeof firstItem?.b64_json === 'string' ? firstItem.b64_json.trim() : ''
        if (!b64) {
          return mcpTextResult(
            { error: 'Meta API 回應缺少 data[0].b64_json 圖片資料。' },
            { isError: true },
          )
        }

        const imageBytes = decodeGeneratedImageBase64(b64)
        const detected = inspectImageBytes(imageBytes)
        await writeGeneratedImageFile(absOutPath, imageBytes, overwrite)

        return mcpTextResult({
          tool: 'muse_generate_styling',
          output_path: absOutPath,
          bytes: imageBytes.byteLength,
          width: detected.width,
          height: detected.height,
          format: detected.format,
          mime_type: detected.mimeType,
          model,
          aspect_ratio: sizeSpec.aspectRatio,
          size: sizeSpec.size,
          endpoint: '/v1/images/edits',
          used_genie_fallback: usedGenieFallback,
          reference_images_supported: true,
          reference_inputs: {
            styling_reference_image: true,
            face_baseline_image: Boolean(faceBaselineRaw),
            bust_baseline_image: Boolean(bustBaselineRaw),
          },
          reference_image_order: orderEntries,
        })
      },
    })
  }

  // Dynamic MCP Resource: muse://health
  const healthResource: McpRegisteredResource = {
    definition: {
      uri: 'muse://health',
      name: 'Muse Video 2.0 Live Health & Tool Inventory',
      description: 'Live runtime, transport, native ffmpeg/yt-dlp readiness, boolean auth flags (never raw secrets), and registered MCP tools.',
      mimeType: 'application/json',
    },
    async read(ctx) {
      const payload = await getHealthPayload(ctx)
      return {
        uri: 'muse://health',
        mimeType: 'application/json',
        text: JSON.stringify(payload, null, 2),
      }
    },
  }

  return createMcpDispatcher({
    serverName: 'muse-video-2',
    serverVersion: '2.0.0',
    tools,
    extraResources: [healthResource],
  })
}

export function listMuseMcpToolNames(transport: McpTransportMode): string[] {
  const cloudTools = [
    'muse_health',
    'muse_build_motion_prompt',
    'muse_plan_director_intent',
    'muse_create_video',
    'muse_get_video',
    'muse_list_videos',
    'muse_upload_file',
    'muse_analyze_motion',
  ]
  if (transport === 'stdio' && !isCloudflareRuntime()) {
    return [
      ...cloudTools,
      'muse_inspect_media',
      'muse_resolve_video_url',
      'muse_transcode_video',
      'muse_extract_audio',
      'muse_mux_audio',
      'muse_download_video',
      'muse_motion_transfer_pipeline',
      'muse_compare_clips',
      'muse_cut_and_check',
      'muse_burn_subtitles',
      'muse_generate_styling',
    ]
  }
  return cloudTools
}

export type { McpToolResult }
