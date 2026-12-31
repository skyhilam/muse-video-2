export type RatioKey = '16:9' | '9:16' | '21:9' | '4:3' | '3:4' | '1:1'

export interface RatioSpec {
  readonly ratio: RatioKey
  readonly w: number
  readonly h: number
  readonly wireW: number
  readonly wireH: number
}

export type MediaKind = 'video' | 'audio'

export interface BlobSliceable {
  readonly size: number
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> }
}

export interface Mp4Meta {
  fps: number | null
  isVfr?: boolean | null
  videoCodec?: string | null
  videoStartGap?: number | null
  videoFrames: number | null
  videoDur: number | null
  rotated: boolean | null
  rotDeg: number | null
  hasFtyp: boolean
  majorBrand: string
  isFragmented: boolean
  detectedHtml: boolean
  badContainer: boolean
  hasVideo: boolean | null
  hasAudio: boolean | null
  audioIncomplete: boolean | null
  audioDur: number | null
  audioLeadGap: number | null
  audioTailGap: number | null
}

export interface VideoSpecInput {
  name?: string
  w?: number
  h?: number
  duration?: number | null
  fps?: number | null
  isVfr?: boolean | null
  videoCodec?: string | null
  videoStartGap?: number | null
  videoFrames?: number | null
  videoDur?: number | null
  rotated?: boolean | null
  rotDeg?: number | null
  detectedHtml?: boolean
  badContainer?: boolean
  isMov?: boolean
  unverifiedUrl?: boolean
  hasAudio?: boolean | null
  audioIncomplete?: boolean | null
  audioDur?: number | null
  audioLeadGap?: number | null
  audioTailGap?: number | null
}

export interface VideoSpecIssues {
  blockers: string[]
  warnings: string[]
}

export interface MediaHealthResponse {
  ok: boolean
  runtime: 'cloudflare' | 'node'
  ytdlp: boolean
  ffmpeg: boolean
  browserTranscode: boolean
  metaProxy: boolean
  cookiesBrowser?: string | null
  version: number
}

export interface TranscodeMeta {
  ratio: RatioKey
  width: number
  height: number
  duration: number
  origDuration: number
  trimmed: boolean
  audioFixed: boolean
  audioMerged?: boolean
  audioMuted?: boolean
  sourceHasAudio?: boolean
  engine?: 'native-ffmpeg' | 'browser-wasm'
}

export interface NormalizedAudioResult {
  path?: string
  blob?: Blob
  mime: 'audio/wav' | 'audio/mpeg'
  ext: '.wav' | '.mp3'
  duration: number
  size?: number
  engine?: 'native-ffmpeg' | 'browser-wasm'
}

export type MediaUrlValidation =
  | { ok: true; url: string }
  | { ok: false; reason: string }

export type MediaUrlInspection =
  | { ok: true; url: string; unverifiedUrl: boolean }
  | { ok: false; reason: string; resolvable?: boolean; url?: string }

export type RemoteIdValidation =
  | { ok: true; id: string }
  | { ok: false; reason: string }

export type MotionAudioMode = 'original_audio' | 'motion_only' | 'character_voice'

export type MotionSceneMode = 'keep_scene' | 'custom_scene'

export type MotionTransferMode = 'full_performance' | 'body_camera_only' | 'script_only_i2v'

export interface CastImageRef {
  id: string
  name: string
  type: string
  size: number
  dataUrl: string
  thumbUrl: string | null
  w: number
  h: number
}

export interface CastVoiceRef {
  name: string
  type: string
  size: number
  dataUrl: string
  duration: number | null
}

export interface CastCharacter {
  id: string
  name: string
  traits: string
  persona?: string
  images: CastImageRef[]
  voice: CastVoiceRef | null
  createdAt: number
  updatedAt: number
}

export interface MotionPromptInput {
  visualStyle?: import('../utils/visual-style').VisualStyle
  characterName: string
  characterTraits?: string
  characterPersona?: string
  storyNote?: string
  transferMode?: MotionTransferMode
  usingCustomOutfit?: boolean
  imageCount: number
  audioMode: MotionAudioMode
  hasExtractedAudio: boolean
  hasCharacterVoice: boolean
  sceneMode: MotionSceneMode
  customScene?: string
  durationSec?: number
  motionSummary?: string
}

export type MuxAudioMode = 'replace' | 'mix'

export interface MuxAudioMeta {
  duration: number
  mode: MuxAudioMode
  offsetSec: number
  videoCopied: boolean
  engine?: 'native-ffmpeg' | 'ffmpeg-wasm'
}

export type DirectorIntentKind =
  | 'motion_transfer'
  | 'iterate_edit'
  | 'iterate_continue'
  | 'direct_mux'
  | 'image_to_video'
  | 'text_to_video'

export interface DirectorIntentInput {
  text: string
  hasActiveCompletedTake: boolean
  activeTakeRatio?: RatioKey | null
  activeTakeDuration?: number | null
  castName?: string | null
  castHasImages?: boolean
  imageCount: number
  hasVideo: boolean
  videoRatio?: RatioKey | null
  videoDuration?: number | null
  preferredRatio?: RatioKey | null
  preferredDuration?: number | null
  transferMode?: MotionTransferMode
  hasExtractedAudio: boolean
  hasStandaloneAudio: boolean
  hasCastVoice: boolean
  autoMuxPreferred?: boolean
}

export interface DirectorIntentPlan {
  kind: DirectorIntentKind
  summaryLabel: string
  actionLabel: string
  ratio: RatioKey | null
  duration: number | null
  sceneOverride: string | null
  audioMode: MotionAudioMode
  useAutoMux: boolean
  shouldAiPolish: boolean
  transferMode?: MotionTransferMode
  omitReferenceVideo?: boolean
  needsOutfitImage?: boolean
}

export type ClipCompareRole = 'reference' | 'generated' | 'generated_b'

export interface ClipCompareAudioMetrics {
  mean_volume_db: number | null
  peak_volume_db: number | null
  clipping_samples: number
}

export interface ClipCompareEntry {
  role: ClipCompareRole
  label: string
  duration_sec: number
  fps: number
  resolution: string
  width: number
  height: number
  has_audio: boolean
  audio: ClipCompareAudioMetrics | null
}

export interface ClipComparePersonCount {
  automated: boolean
  method: string | null
  note: string
  per_clip?: Record<string, Array<{ t_sec: number; count: number }>>
}

export interface ClipCompareWebResult {
  tool: 'muse_compare_clips'
  engine: 'native-ffmpeg' | 'browser-canvas'
  interval_sec: number
  timestamps_sec: number[]
  contact_sheet_data_url: string
  clips: ClipCompareEntry[]
  person_count: ClipComparePersonCount
}
