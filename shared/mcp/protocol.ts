import type {
  DirectorIntentInput,
  MotionAudioMode,
  MotionPromptInput,
  MotionSceneMode,
  MotionTransferMode,
  RatioKey,
} from '../types/media'
import { inferDirectorIntent } from '../utils/director-intent'
import { buildMotionTransferPrompt, clampMotionDuration } from '../utils/motion-prompt'
import {
  AUDIO_SAMPLE_RATE,
  MAX_IN_VID_SEC,
  MIN_VID_SEC,
  RATIOS_720P,
  SAMPLES_PER_24FPS_FRAME,
  VALID_720P,
  isRatioKey,
} from '../utils/mp4-meta'
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  JSON_RPC_ERROR_CODES,
  SUPPORTED_MCP_VERSIONS,
} from './types'
import type {
  JsonRpcId,
  JsonRpcResponse,
  McpDispatcher,
  McpDispatcherConfig,
  McpPromptDefinition,
  McpPromptResult,
  McpRegisteredResource,
  McpRegisteredTool,
  McpRequestContext,
  McpResourceContents,
  McpResourceDefinition,
  McpToolResult,
} from './types'

const DEFAULT_SERVER_NAME = 'muse-video-2'
const DEFAULT_SERVER_VERSION = '2.0.0'
export const MAX_JSON_RPC_BATCH = 20
const DEFAULT_SERVER_INSTRUCTIONS = [
  'Muse Video 2.0 MCP Server for Meta muse-video-2.0 video generation, decoupled Persona Cast + Per-Shoot Outfit + Motion Transfer, and lossless 24/1 CFR + 48kHz audio processing.',
  'Read muse://specs/video-constraints and muse://specs/transfer-modes for exact Meta API constraints and recommended zero-bleed workflows.',
].join(' ')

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

const RATIO_KEYS: readonly RatioKey[] = ['16:9', '9:16', '21:9', '4:3', '3:4', '1:1']

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isValidJsonRpcId(v: unknown): v is JsonRpcId {
  return v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
}

function makeRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
  extraSecrets?: ReadonlyArray<string | undefined | null>,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message: redactSecretText(message, extraSecrets),
      ...(data !== undefined ? { data } : {}),
    },
  }
}

function makeRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  }
}

/**
 * Redacts explicit caller secrets (raw, URL-encoded, double-encoded), Bearer/Basic credentials,
 * API keys (LLM_, sk-, muse-, AWS, GitHub, JWT), key-value credential pairs, and standalone
 * high-entropy secret tokens.
 */
export function redactSecretText(
  input: string,
  extraSecrets?: ReadonlyArray<string | undefined | null>,
): string {
  let s = String(input ?? '')
  if (!s) return ''
  if (extraSecrets && extraSecrets.length > 0) {
    for (const raw of extraSecrets) {
      const t = typeof raw === 'string' ? raw.trim() : ''
      if (t.length < 4) continue
      s = s.split(t).join('[REDACTED]')
      try {
        const e1 = encodeURIComponent(t)
        if (e1 && e1 !== t) s = s.split(e1).join('[REDACTED]')
        const e2 = encodeURIComponent(e1)
        if (e2 && e2 !== e1) s = s.split(e2).join('[REDACTED]')
      } catch {
        // ignore encoding errors
      }
    }
  }
  return s
    .replace(/(Bearer(?:\s|%20|\+|\\u0020)+)[^\s"'\\&,}]+/gi, '$1[REDACTED]')
    .replace(/(Basic(?:\s|%20|\+|\\u0020)+)[A-Za-z0-9+/=_-]{6,}/gi, '$1[REDACTED]')
    .replace(
      /((\\*["'])(?:authorization|x-api-key|x-meta-api-key|x-genie-api-key|x-muse-genie-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|cookie)\2\s*[:=]\s*(\\*["']))(?!(?:Bearer|Basic)(?:\s|%20|\+|\\u0020)+\[REDACTED\]|\[REDACTED\])(?:\\(?!["'])|[^"'\\])+(?=\3)/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(\b(?:authorization|x-api-key|x-meta-api-key|x-genie-api-key|x-muse-genie-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|cookie)\s*[:=]\s*)(?!(?:Bearer|Basic)(?:\s|%20|\+|\\u0020)+\[REDACTED\]|\[REDACTED\])[^\s"',\\}&;]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /((?:[?&]|%3F|%26|%253F|%2526|\\u0026|\\u003f)(?:token|sig|signature|key|api_key|access_token|Key-Pair-Id|policy|X-Amz-[A-Za-z0-9-]+|X-Goog-[A-Za-z0-9-]+)(?:=|%3D|%253D|\\u003d))(?:(?!%26|%2526|\\u0026)[^&\s"'\\])+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(?:LLM|ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_.-]+/g, '[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{8,}|muse-(?!(?:video|image|ember|spark|genie|stdio|mcp)(?:-|$))[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]+)\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/(^|[\s"'=:(])(?!(?:video|file|job|task|cast|muse)_[A-Za-z0-9_-]+)(?=[A-Za-z0-9_+/=-]{40,}(?=$|[\s"',;)}\]]))(?:(?=[A-Za-z0-9_+/=-]*[A-Za-z])(?=[A-Za-z0-9_+/=-]*\d)[A-Za-z0-9_+/=-]{40,})/g, '$1[REDACTED]')
}

function redactStructuredValue(
  value: unknown,
  depth = 0,
  extraSecrets?: ReadonlyArray<string | undefined | null>,
): unknown {
  if (depth > 8) return value
  if (typeof value === 'string') return redactSecretText(value, extraSecrets)
  if (Array.isArray(value)) return value.map((item) => redactStructuredValue(item, depth + 1, extraSecrets))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactStructuredValue(v, depth + 1, extraSecrets)
    }
    return out
  }
  return value
}

export function negotiateProtocolVersion(requested?: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_MCP_VERSIONS as readonly string[]).includes(requested)) {
    return requested
  }
  return DEFAULT_MCP_PROTOCOL_VERSION
}

export function mcpTextResult(
  data: unknown,
  opts?: { summary?: string; isError?: boolean; extraSecrets?: ReadonlyArray<string | undefined | null> },
): McpToolResult {
  const isError = opts?.isError === true
  const summary = opts?.summary ? String(opts.summary).trim() : ''
  let rawText: string
  if (typeof data === 'string') {
    rawText = summary ? `${summary}\n${data}` : data
  } else {
    let serialized = ''
    try {
      serialized = JSON.stringify(data, null, 2) ?? String(data)
    } catch {
      serialized = String(data)
    }
    rawText = summary ? `${summary}\n\n${serialized}` : serialized
  }

  const result: McpToolResult = {
    content: [{ type: 'text', text: redactSecretText(rawText, opts?.extraSecrets) }],
  }
  if (!isError && isPlainObject(data)) {
    result.structuredContent = redactStructuredValue(data, 0, opts?.extraSecrets) as Record<string, unknown>
  }
  if (isError) {
    result.isError = true
  }
  return result
}

export const BUILTIN_MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: 'muse://specs/video-constraints',
    name: 'Meta muse-video-2.0 Media & API Constraints',
    description: 'Authoritative Meta muse-video-2.0 video/audio compliance rules (strict 24/1 CFR, exact 720p dimensions, 4-30s duration, 48kHz full-clip stereo audio, silent @Video1 + lossless BGM Auto-Mux, dual-key split).',
    mimeType: 'application/json',
  },
  {
    uri: 'muse://specs/transfer-modes',
    name: 'Motion Transfer Modes & Decoupled Cast Workflow',
    description: 'Guide to body_camera_only (Persona Lock), script_only_i2v (Pure Image Zero-Bleed), full_performance, and Decoupled Persona Cast x Per-Shoot Outfit x Motion Video workflow.',
    mimeType: 'application/json',
  },
]

const VIDEO_CONSTRAINTS_PAYLOAD = {
  model: 'muse-video-2.0',
  video: {
    codec: 'h264',
    pixelFormat: 'yuv420p',
    fps: {
      required: '24/1',
      mode: 'strict_cfr',
      trackTimescale: 24000,
      ffmpegFilter: 'fps=24:round=near,setsar=1,setpts=PTS-STARTPTS',
      ffmpegFlags: ['-r', '24', '-fps_mode', 'cfr', '-video_track_timescale', '24000'],
      avoidsError: 'invalid_value · The video at reference_videos[0] runs at 480/19 fps. Reference videos must be 24 fps.',
    },
    rotationMetadata: 'must be baked into upright pixels with rotate=0',
    valid720pSizes: Array.from(VALID_720P),
    ratios: RATIOS_720P,
    durationSeconds: {
      min: MIN_VID_SEC,
      max: MAX_IN_VID_SEC,
      integerOnly: true,
      max24fpsFrames: MAX_IN_VID_SEC * 24,
    },
  },
  audio: {
    codec: 'aac',
    sampleRateHz: AUDIO_SAMPLE_RATE,
    channels: 2,
    samplesPer24fpsFrame: SAMPLES_PER_24FPS_FRAME,
    fullClipCoverageRequired: true,
    exactSampleCountFormula: 'video_frames * 2000',
    avoidsError: 'invalid_request · The video at reference_videos[0] cannot be used: its audio does not cover the whole clip.',
  },
  motionTransferAudioArchitecture: {
    referenceVideoAudio: 'Pure 48kHz stereo silence (anullsrc) covering [0, video_duration] so source Reel music/vocals never clash with generation.',
    postGenBgmAutoMux: 'Lossless -c:v copy muxing (POST /api/media/mux-audio on Node or FFmpeg.wasm in browser) re-attaches extracted original BGM after generation completes.',
  },
  dualKeySplit: {
    videoGenerationKey: 'Recommended: Muse Code subscription API key for /v1/videos and /v1/files (preserves PAYG credits).',
    genieVisionKey: 'Optional: Pay-as-you-go API key (or local Ollama) for /v1/chat/completions and /v1/models to avoid Muse Code client_attestation_denied.',
  },
}

const TRANSFER_MODES_PAYLOAD = {
  defaultMode: 'body_camera_only',
  modes: {
    body_camera_only: {
      label: '鎖性格・借動作 (Persona Lock)',
      sendsReferenceVideo: true,
      styleAuthority: '@Image1..N strictly locks art style, texture, lighting, palette, face, hair, outfit, and character persona/expressions.',
      videoRole: '@Video1 provides ONLY silent body rhythm, choreography pacing, posture shifts, and camera movement (zero expression or color bleed).',
      recommendedFor: 'Preserving character identity & personality while keeping tight choreography sync to a reference clip.',
    },
    script_only_i2v: {
      label: '純圖零污染 (Pure Image Zero-Bleed)',
      sendsReferenceVideo: false,
      omitReferenceVideo: true,
      styleAuthority: '100% pure Image-to-Video anchored exclusively on @Image1..N — zero @Video1 tag in prompt and reference_videos omitted from POST /v1/videos.',
      videoRole: 'Reference video is used ONLY locally/off-model to extract a text motion script (and optional BGM for lossless post-gen Auto-Mux), saving reference-video input billing.',
      recommendedFor: 'Maximum art style, persona, and story fidelity (e.g. gothic/anime/cinematic OCs driven by unrelated dance Reels) + lower cost.',
    },
    full_performance: {
      label: '全跟原片 (Full Performance)',
      sendsReferenceVideo: true,
      styleAuthority: '@Image1..N locks master art style, texture, lighting, and character appearance.',
      videoRole: '@Video1 drives full body choreography, gestures, facial expression timing, and camera trajectory.',
      recommendedFor: 'Matching both body motion and expressive timing of a reference performance.',
    },
  },
  decoupledWorkflow: {
    layers: [
      '1. Persona Cast: reusable character name + personality/demeanor prompt (persona) + optional voice sample (0 images required).',
      '2. Per-Shoot Outfit (@Image1): freshly generated/uploaded outfit photo for this shoot; pass using_custom_outfit=true so legacy stored traits never conflict with today\'s outfit.',
      '3. Motion Source (@Video1 or script source): normalized to strict 24/1 CFR 720p pure-silent MP4 while extracting clean BGM for post-gen lossless Auto-Mux.',
    ],
  },
}

export function readBuiltinMcpResource(uri: string): McpResourceContents | null {
  if (uri === 'muse://specs/video-constraints') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(VIDEO_CONSTRAINTS_PAYLOAD, null, 2),
    }
  }
  if (uri === 'muse://specs/transfer-modes') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(TRANSFER_MODES_PAYLOAD, null, 2),
    }
  }
  return null
}

export const BUILTIN_MCP_PROMPTS: readonly McpPromptDefinition[] = [
  {
    name: 'motion_transfer_director',
    description: 'Generate a Meta muse-video-2.0 positive HK Traditional Chinese Motion Transfer shot-list with @Image1-First style lock and Persona Lock.',
    arguments: [
      {
        name: 'character_name',
        description: 'Character name (e.g. Ada, Luna).',
        required: true,
      },
      {
        name: 'character_persona',
        description: 'Personality & demeanor lock (e.g. 高冷威嚴、眼神銳利淡漠).',
        required: false,
      },
      {
        name: 'transfer_mode',
        description: 'body_camera_only (default) | script_only_i2v | full_performance',
        required: false,
      },
      {
        name: 'duration_sec',
        description: 'Target clip duration in seconds (4-30, default 10).',
        required: false,
      },
      {
        name: 'story_note',
        description: 'Optional scene/story atmosphere note.',
        required: false,
      },
      {
        name: 'using_custom_outfit',
        description: '"true" (default, per-shoot outfit photo) or "false".',
        required: false,
      },
    ],
  },
  {
    name: 'decoupled_shoot_workflow',
    description: 'Step-by-step agent playbook for running Decoupled Persona Cast + Per-Shoot Outfit + Motion Transfer + Lossless BGM Auto-Mux via muse-video-2 MCP tools.',
    arguments: [
      {
        name: 'character_name',
        description: 'Optional character name to customize the playbook.',
        required: false,
      },
      {
        name: 'transfer_mode',
        description: 'Preferred transfer mode: body_camera_only | script_only_i2v | full_performance.',
        required: false,
      },
    ],
  },
]

function parseTransferMode(raw: unknown): MotionTransferMode | null {
  if (raw === undefined || raw === null || raw === '') return 'body_camera_only'
  if (typeof raw === 'string' && (TRANSFER_MODES as readonly string[]).includes(raw)) {
    return raw as MotionTransferMode
  }
  return null
}

function parseAudioMode(raw: unknown): MotionAudioMode | null {
  if (raw === undefined || raw === null || raw === '') return 'motion_only'
  if (typeof raw === 'string' && (AUDIO_MODES as readonly string[]).includes(raw)) {
    return raw as MotionAudioMode
  }
  return null
}

function parseSceneMode(raw: unknown): MotionSceneMode | null {
  if (raw === undefined || raw === null || raw === '') return 'keep_scene'
  if (typeof raw === 'string' && (SCENE_MODES as readonly string[]).includes(raw)) {
    return raw as MotionSceneMode
  }
  return null
}

function parseOptionalRatio(raw: unknown): RatioKey | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'string' && isRatioKey(raw)) return raw
  return undefined
}

export function getBuiltinMcpPrompt(
  name: string,
  args?: Record<string, string>,
): { ok: true; result: McpPromptResult } | { ok: false; error: string } {
  const safeArgs = args ?? {}

  if (name === 'motion_transfer_director') {
    const characterName = String(safeArgs.character_name ?? '').trim()
    if (!characterName) {
      return { ok: false, error: 'Missing required argument: character_name' }
    }
    const transferMode = parseTransferMode(safeArgs.transfer_mode)
    if (!transferMode) {
      return {
        ok: false,
        error: `Invalid transfer_mode "${safeArgs.transfer_mode}". Expected one of: ${TRANSFER_MODES.join(', ')}`,
      }
    }
    const rawDur = safeArgs.duration_sec !== undefined && safeArgs.duration_sec !== ''
      ? Number(safeArgs.duration_sec)
      : 10
    const durationSec = clampMotionDuration(rawDur)
    const usingCustomOutfit = safeArgs.using_custom_outfit !== undefined
      ? safeArgs.using_custom_outfit.toLowerCase() !== 'false'
      : true

    const promptText = buildMotionTransferPrompt({
      characterName,
      characterPersona: safeArgs.character_persona,
      transferMode,
      usingCustomOutfit,
      storyNote: safeArgs.story_note,
      durationSec,
      imageCount: 1,
      audioMode: 'motion_only',
      hasExtractedAudio: false,
      hasCharacterVoice: false,
      sceneMode: 'keep_scene',
    })

    return {
      ok: true,
      result: {
        description: `Meta muse-video-2.0 Motion Transfer prompt (${transferMode}, ${durationSec}s) for ${characterName}.`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: promptText,
            },
          },
        ],
      },
    }
  }

  if (name === 'decoupled_shoot_workflow') {
    const characterName = String(safeArgs.character_name ?? '').trim() || 'your Cast character'
    const transferMode = parseTransferMode(safeArgs.transfer_mode) ?? 'body_camera_only'
    const omitNote = transferMode === 'script_only_i2v'
      ? 'Omit reference_videos completely (pure Image-to-Video zero-bleed + saves reference-video seconds billing) and keep ZERO @Video1 tags in prompt.'
      : 'Normalize the motion clip to strict 24/1 CFR 720p pure-silent MP4 (48kHz stereo silent AAC covering [0, duration]) so original Reel audio never clashes.'

    const playbook = [
      `# Decoupled Persona Cast Shoot Playbook (${characterName} · ${transferMode})`,
      '',
      '1. **Check Constraints**: Read `muse://specs/video-constraints` and `muse://specs/transfer-modes`.',
      '2. **Decouple the 3 Layers**:',
      '   - **Persona Cast**: Supply `character_name` + `character_persona` (and optional voice sample).',
      '   - **Per-Shoot Outfit (`@Image1`)**: Upload today\'s freshly generated outfit image and set `using_custom_outfit: true` so legacy traits never conflict.',
      `   - **Motion Source**: ${omitNote}`,
      '3. **Extract Clean BGM (Optional)**: If the reference video has music/audio you want on the final clip, extract it before muting `@Video1`.',
      '4. **Plan & Build Prompt**: Call `muse_plan_director_intent` to confirm mode/ratio/duration, then `muse_build_motion_prompt` to produce a strictly positive HK Traditional Chinese `@Image1`-First shot-list.',
      '5. **Generate & Losslessly Auto-Mux BGM**: Submit to Meta `muse-video-2.0`, poll until completed, download the MP4, and losslessly mux (`-c:v copy`) the extracted BGM back onto the finished clip.',
    ].join('\n')

    return {
      ok: true,
      result: {
        description: 'End-to-end Persona Lock + Per-Shoot Outfit + Motion Transfer + Lossless BGM Auto-Mux workflow playbook.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: playbook,
            },
          },
        ],
      },
    }
  }

  return { ok: false, error: `Unknown prompt: ${name}` }
}

function readArg<T>(args: Record<string, unknown>, snakeKey: string, camelKey?: string): T | undefined {
  if (args[snakeKey] !== undefined) return args[snakeKey] as T
  if (camelKey && args[camelKey] !== undefined) return args[camelKey] as T
  return undefined
}

export function createBuiltinSharedTools(): McpRegisteredTool[] {
  const buildMotionPromptTool: McpRegisteredTool = {
    definition: {
      name: 'muse_build_motion_prompt',
      description: 'Build a strictly positive Meta muse-video-2.0 Motion Transfer prompt with @Image1-First master style lock, Persona Lock (body_camera_only / script_only_i2v / full_performance), and per-shoot custom outfit support.',
      annotations: {
        title: 'Build Motion Transfer Prompt',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: {
          character_name: { type: 'string', description: 'Character name (e.g. Ada, Luna).' },
          character_persona: { type: 'string', description: 'Personality, gaze, and expression lock prompt.' },
          character_traits: { type: 'string', description: 'Optional appearance traits (omitted automatically when using_custom_outfit is true).' },
          using_custom_outfit: { type: 'boolean', description: 'True when uploading a fresh per-shoot outfit image (@Image1) instead of a saved Cast portrait.' },
          transfer_mode: {
            type: 'string',
            enum: [...TRANSFER_MODES],
            description: 'body_camera_only (default Persona Lock) | script_only_i2v (zero @Video1 pure I2V) | full_performance.',
          },
          image_count: { type: 'integer', minimum: 1, maximum: 20, description: 'Number of reference portrait/outfit images (default 1).' },
          audio_mode: {
            type: 'string',
            enum: [...AUDIO_MODES],
            description: 'motion_only (default, pairs with post-gen BGM Auto-Mux) | original_audio | character_voice.',
          },
          has_extracted_audio: { type: 'boolean', description: 'Whether an extracted audio file is attached as @Audio1.' },
          has_character_voice: { type: 'boolean', description: 'Whether a Cast voice sample is attached as @Audio1.' },
          scene_mode: {
            type: 'string',
            enum: [...SCENE_MODES],
            description: 'keep_scene (default, rendered in @Image1 style) | custom_scene.',
          },
          custom_scene: { type: 'string', description: 'Custom scene description when scene_mode is custom_scene.' },
          story_note: { type: 'string', description: 'Optional story/mood direction.' },
          duration_sec: { type: 'number', minimum: 4, maximum: 30, description: 'Target clip duration in seconds (clamped to [4, 30]).' },
          motion_summary: { type: 'string', description: 'Optional distilled motion/camera choreography summary.' },
        },
        required: ['character_name'],
        additionalProperties: false,
      },
    },
    handler(args) {
      const characterName = readArg<string>(args, 'character_name', 'characterName')
      if (typeof characterName !== 'string') {
        return mcpTextResult({ error: 'character_name must be a string' }, { isError: true })
      }
      const transferMode = parseTransferMode(readArg(args, 'transfer_mode', 'transferMode'))
      if (!transferMode) {
        return mcpTextResult(
          { error: `Invalid transfer_mode. Allowed: ${TRANSFER_MODES.join(', ')}` },
          { isError: true },
        )
      }
      const audioMode = parseAudioMode(readArg(args, 'audio_mode', 'audioMode'))
      if (!audioMode) {
        return mcpTextResult(
          { error: `Invalid audio_mode. Allowed: ${AUDIO_MODES.join(', ')}` },
          { isError: true },
        )
      }
      const sceneMode = parseSceneMode(readArg(args, 'scene_mode', 'sceneMode'))
      if (!sceneMode) {
        return mcpTextResult(
          { error: `Invalid scene_mode. Allowed: ${SCENE_MODES.join(', ')}` },
          { isError: true },
        )
      }

      const rawDur = readArg<number>(args, 'duration_sec', 'durationSec')
      const durationSec = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0
        ? clampMotionDuration(rawDur)
        : undefined
      const rawImgCount = readArg<number>(args, 'image_count', 'imageCount')
      const imageCount = typeof rawImgCount === 'number' && Number.isFinite(rawImgCount)
        ? Math.max(1, Math.min(20, Math.floor(rawImgCount)))
        : 1

      const promptInput: MotionPromptInput = {
        characterName,
        characterPersona: readArg<string>(args, 'character_persona', 'characterPersona'),
        characterTraits: readArg<string>(args, 'character_traits', 'characterTraits'),
        usingCustomOutfit: Boolean(readArg<boolean>(args, 'using_custom_outfit', 'usingCustomOutfit')),
        transferMode,
        imageCount,
        audioMode,
        hasExtractedAudio: Boolean(readArg<boolean>(args, 'has_extracted_audio', 'hasExtractedAudio')),
        hasCharacterVoice: Boolean(readArg<boolean>(args, 'has_character_voice', 'hasCharacterVoice')),
        sceneMode,
        customScene: readArg<string>(args, 'custom_scene', 'customScene'),
        storyNote: readArg<string>(args, 'story_note', 'storyNote'),
        durationSec,
        motionSummary: readArg<string>(args, 'motion_summary', 'motionSummary'),
      }

      const prompt = buildMotionTransferPrompt(promptInput)
      return mcpTextResult({
        prompt,
        transferMode,
        omitReferenceVideo: transferMode === 'script_only_i2v',
        usingCustomOutfit: Boolean(promptInput.usingCustomOutfit),
        durationSec: durationSec ?? null,
      })
    },
  }

  const planDirectorIntentTool: McpRegisteredTool = {
    definition: {
      name: 'muse_plan_director_intent',
      description: 'Deterministically route a Director Canvas state + natural-language instruction into an actionable plan (motion_transfer, iterate_edit, iterate_continue, direct_mux, image_to_video, text_to_video) with ratio/duration overrides, transferMode, and needsOutfitImage checks.',
      annotations: {
        title: 'Plan Director Intent',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'User instruction in Cantonese, Chinese, or English.' },
          has_active_completed_take: { type: 'boolean', description: 'Whether a completed video take is currently open in the Screening Player.' },
          active_take_ratio: { type: 'string', enum: [...RATIO_KEYS] },
          active_take_duration: { type: 'number' },
          cast_name: { type: 'string', description: 'Selected Cast character name.' },
          cast_has_images: { type: 'boolean', description: 'False for persona-only Cast without stored portraits.' },
          image_count: { type: 'integer', minimum: 0, maximum: 20, description: 'Number of staged outfit/reference images.' },
          has_video: { type: 'boolean', description: 'Whether a driving/reference video is staged.' },
          video_ratio: { type: 'string', enum: [...RATIO_KEYS] },
          video_duration: { type: 'number' },
          preferred_ratio: { type: 'string', enum: [...RATIO_KEYS], description: 'Explicit user ratio override.' },
          preferred_duration: { type: 'number', minimum: 4, maximum: 30, description: 'Explicit user duration override.' },
          transfer_mode: { type: 'string', enum: [...TRANSFER_MODES] },
          has_extracted_audio: { type: 'boolean' },
          has_standalone_audio: { type: 'boolean' },
          has_cast_voice: { type: 'boolean' },
          auto_mux_preferred: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    handler(args) {
      const transferMode = parseTransferMode(readArg(args, 'transfer_mode', 'transferMode'))
      if (!transferMode) {
        return mcpTextResult(
          { error: `Invalid transfer_mode. Allowed: ${TRANSFER_MODES.join(', ')}` },
          { isError: true },
        )
      }
      const activeTakeRatio = parseOptionalRatio(readArg(args, 'active_take_ratio', 'activeTakeRatio'))
      const videoRatio = parseOptionalRatio(readArg(args, 'video_ratio', 'videoRatio'))
      const preferredRatio = parseOptionalRatio(readArg(args, 'preferred_ratio', 'preferredRatio'))
      if (activeTakeRatio === undefined || videoRatio === undefined || preferredRatio === undefined) {
        return mcpTextResult(
          { error: `Invalid ratio. Allowed: ${RATIO_KEYS.join(', ')}` },
          { isError: true },
        )
      }

      const rawCastHasImages = readArg<boolean>(args, 'cast_has_images', 'castHasImages')
      const rawAutoMux = readArg<boolean>(args, 'auto_mux_preferred', 'autoMuxPreferred')
      const rawImgCount = readArg<number>(args, 'image_count', 'imageCount')

      const intentInput: DirectorIntentInput = {
        text: String(readArg<string>(args, 'text') ?? ''),
        hasActiveCompletedTake: Boolean(readArg<boolean>(args, 'has_active_completed_take', 'hasActiveCompletedTake')),
        activeTakeRatio,
        activeTakeDuration: readArg<number>(args, 'active_take_duration', 'activeTakeDuration') ?? null,
        castName: readArg<string>(args, 'cast_name', 'castName') ?? null,
        castHasImages: rawCastHasImages === undefined ? undefined : Boolean(rawCastHasImages),
        imageCount: typeof rawImgCount === 'number' && Number.isFinite(rawImgCount) ? Math.max(0, Math.floor(rawImgCount)) : 0,
        hasVideo: Boolean(readArg<boolean>(args, 'has_video', 'hasVideo')),
        videoRatio,
        videoDuration: readArg<number>(args, 'video_duration', 'videoDuration') ?? null,
        preferredRatio,
        preferredDuration: readArg<number>(args, 'preferred_duration', 'preferredDuration') ?? null,
        transferMode,
        hasExtractedAudio: Boolean(readArg<boolean>(args, 'has_extracted_audio', 'hasExtractedAudio')),
        hasStandaloneAudio: Boolean(readArg<boolean>(args, 'has_standalone_audio', 'hasStandaloneAudio')),
        hasCastVoice: Boolean(readArg<boolean>(args, 'has_cast_voice', 'hasCastVoice')),
        autoMuxPreferred: rawAutoMux === undefined ? undefined : Boolean(rawAutoMux),
      }

      const plan = inferDirectorIntent(intentInput)
      return mcpTextResult(plan)
    },
  }

  return [buildMotionPromptTool, planDirectorIntentTool]
}

function sanitizeToolResult(
  res: McpToolResult,
  extraSecrets?: ReadonlyArray<string | undefined | null>,
): McpToolResult {
  const sanitized: McpToolResult = {
    content: (res.content ?? []).map((block) => ({
      type: 'text',
      text: redactSecretText(block.text, extraSecrets),
    })),
  }
  if (res.structuredContent !== undefined && !res.isError) {
    sanitized.structuredContent = redactStructuredValue(res.structuredContent, 0, extraSecrets) as Record<string, unknown>
  }
  if (res.isError) {
    sanitized.isError = true
  }
  return sanitized
}

export function createMcpDispatcher(config: McpDispatcherConfig): McpDispatcher {
  const serverName = config.serverName || DEFAULT_SERVER_NAME
  const serverVersion = config.serverVersion || DEFAULT_SERVER_VERSION
  const instructions = config.instructions ?? DEFAULT_SERVER_INSTRUCTIONS

  const toolMap = new Map<string, McpRegisteredTool>()
  for (const tool of config.tools) {
    toolMap.set(tool.definition.name, tool)
  }

  const extraResourceMap = new Map<string, McpRegisteredResource>()
  for (const res of config.extraResources ?? []) {
    extraResourceMap.set(res.definition.uri, res)
  }

  function listResources(): McpResourceDefinition[] {
    const seen = new Set<string>()
    const defs: McpResourceDefinition[] = []
    for (const builtin of BUILTIN_MCP_RESOURCES) {
      if (!extraResourceMap.has(builtin.uri)) {
        defs.push(builtin)
        seen.add(builtin.uri)
      }
    }
    for (const extra of extraResourceMap.values()) {
      if (!seen.has(extra.definition.uri)) {
        defs.push(extra.definition)
        seen.add(extra.definition.uri)
      }
    }
    return defs
  }

  async function handleSingle(
    raw: unknown,
    ctx: McpRequestContext,
  ): Promise<JsonRpcResponse | null> {
    const ctxSecrets = [ctx.apiKey, ctx.genieApiKey]

    if (!isPlainObject(raw)) {
      return makeRpcError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: expected JSON object', undefined, ctxSecrets)
    }

    const hasId = Object.prototype.hasOwnProperty.call(raw, 'id') && raw.id !== undefined
    if (hasId && !isValidJsonRpcId(raw.id)) {
      return makeRpcError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: id must be string, number, or null', undefined, ctxSecrets)
    }
    const id: JsonRpcId = hasId ? (raw.id as JsonRpcId) : null
    const isNotification = !hasId

    if (raw.jsonrpc !== '2.0' || typeof raw.method !== 'string' || raw.method.length === 0) {
      return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: missing jsonrpc "2.0" or method', undefined, ctxSecrets)
    }

    const method = raw.method
    const rawParams = raw.params
    if (rawParams !== undefined && !isPlainObject(rawParams)) {
      return isNotification
        ? null
        : makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params: expected object', undefined, ctxSecrets)
    }
    const params: Record<string, unknown> = rawParams ?? {}

    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'notifications/roots/list_changed') {
      return isNotification ? null : makeRpcResult(id, {})
    }

    if (method === 'ping') {
      return isNotification ? null : makeRpcResult(id, {})
    }

    if (method === 'initialize') {
      if (isNotification) return null
      const protocolVersion = negotiateProtocolVersion(params.protocolVersion)
      return makeRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: {
          name: serverName,
          version: serverVersion,
        },
        ...(instructions ? { instructions } : {}),
      })
    }

    if (method === 'tools/list') {
      if (isNotification) return null
      return makeRpcResult(id, {
        tools: Array.from(toolMap.values(), (t) => t.definition),
      })
    }

    if (method === 'tools/call') {
      if (isNotification) return null
      const toolName = params.name
      if (typeof toolName !== 'string' || !toolName.trim()) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params: "name" must be a non-empty string', undefined, ctxSecrets)
      }
      const registered = toolMap.get(toolName)
      if (!registered) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, `Unknown tool: ${toolName}`, undefined, ctxSecrets)
      }
      const rawArgs = params.arguments
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params: "arguments" must be an object', undefined, ctxSecrets)
      }
      const toolArgs: Record<string, unknown> = rawArgs ?? {}
      try {
        const result = await registered.handler(toolArgs, ctx)
        return makeRpcResult(id, sanitizeToolResult(result, ctxSecrets))
      } catch (err: unknown) {
        const rawErr = err instanceof Error ? err.message : String(err)
        return makeRpcResult(id, {
          content: [{ type: 'text', text: redactSecretText(rawErr || 'Tool execution failed', ctxSecrets) }],
          isError: true,
        } satisfies McpToolResult)
      }
    }

    if (method === 'resources/list') {
      if (isNotification) return null
      return makeRpcResult(id, { resources: listResources() })
    }

    if (method === 'resources/read') {
      if (isNotification) return null
      const uri = params.uri
      if (typeof uri !== 'string' || !uri.trim()) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params: "uri" must be a non-empty string', undefined, ctxSecrets)
      }
      const extra = extraResourceMap.get(uri)
      if (extra) {
        try {
          const content = await extra.read(ctx)
          return makeRpcResult(id, {
            contents: [{ ...content, text: redactSecretText(content.text, ctxSecrets) }],
          })
        } catch (err: unknown) {
          const rawErr = err instanceof Error ? err.message : String(err)
          return makeRpcError(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, rawErr || 'Resource read failed', undefined, ctxSecrets)
        }
      }
      const builtin = readBuiltinMcpResource(uri)
      if (!builtin) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, `Unknown resource URI: ${uri}`, undefined, ctxSecrets)
      }
      return makeRpcResult(id, {
        contents: [{ ...builtin, text: redactSecretText(builtin.text, ctxSecrets) }],
      })
    }

    if (method === 'prompts/list') {
      if (isNotification) return null
      return makeRpcResult(id, { prompts: BUILTIN_MCP_PROMPTS })
    }

    if (method === 'prompts/get') {
      if (isNotification) return null
      const promptName = params.name
      if (typeof promptName !== 'string' || !promptName.trim()) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params: "name" must be a non-empty string', undefined, ctxSecrets)
      }
      const rawArgs = params.arguments
      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'Invalid params: "arguments" must be an object', undefined, ctxSecrets)
      }
      const strArgs: Record<string, string> = {}
      if (rawArgs) {
        for (const [k, v] of Object.entries(rawArgs)) {
          if (v !== undefined && v !== null) strArgs[k] = String(v)
        }
      }
      const promptOut = getBuiltinMcpPrompt(promptName, strArgs)
      if (!promptOut.ok) {
        return makeRpcError(id, JSON_RPC_ERROR_CODES.INVALID_PARAMS, promptOut.error, undefined, ctxSecrets)
      }
      return makeRpcResult(id, promptOut.result)
    }

    if (isNotification) return null
    return makeRpcError(id, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`, undefined, ctxSecrets)
  }

  return {
    async handleMessage(payload: unknown, ctx: McpRequestContext) {
      if (Array.isArray(payload)) {
        if (payload.length === 0) {
          return makeRpcError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: empty JSON-RPC batch')
        }
        if (payload.length > MAX_JSON_RPC_BATCH) {
          return makeRpcError(
            null,
            JSON_RPC_ERROR_CODES.INVALID_REQUEST,
            `Invalid Request: batch size exceeds maximum of ${MAX_JSON_RPC_BATCH}`,
          )
        }
        const responses: JsonRpcResponse[] = []
        for (const item of payload) {
          const res = await handleSingle(item, ctx)
          if (res !== null) responses.push(res)
        }
        return responses.length > 0 ? responses : null
      }
      return handleSingle(payload, ctx)
    },
  }
}
