import type {
  CastCharacter,
  CastImageRef,
  CastVoiceRef,
  ClipCompareEntry,
  ClipCompareRole,
  ClipCompareWebResult,
  DirectorIntentPlan,
  MediaHealthResponse,
  MediaKind,
  MotionAudioMode,
  MotionSceneMode,
  MotionTransferMode,
  MuxAudioMode,
  RatioKey,
  RatioSpec,
} from '#shared/types/media'
import {
  MAX_IN_VID_SEC,
  MIN_VID_SEC,
  RATIOS_LIST,
  VID_TOL_MAX,
  VID_TOL_MIN,
  buildFfmpegCmd,
  getVideoSpecIssues,
  inspectMediaUrl,
  isLoopbackHost,
  mediaErrHint,
  parseMp4Meta,
  pick720pTarget,
  validateRemoteId,
} from '#shared/utils/mp4-meta'
import { buildMotionTransferPrompt, clampMotionDuration, formatPromptParagraphs } from '#shared/utils/motion-prompt'
import { VISUAL_STYLES, normalizeVisualStyle, visualStyleDirection, type VisualStyle } from '#shared/utils/visual-style'
import { buildIterationPrompt, inferDirectorIntent } from '#shared/utils/director-intent'
import { classifyDashMedia, pairDashMedia } from '#shared/utils/dash-pair'
import { MediaProcessorError, useMediaProcessor } from '~/composables/useMediaProcessor'
import {
  MAX_CAST_IMAGES,
  dataUrlToFile,
  deleteCharacter,
  fileToCastImage,
  fileToCastVoice,
  listCharacters,
  makeCharacterId,
  saveCharacter,
} from '~/utils/cast-store'
import { extractVideoKeyframes } from '~/utils/video-keyframes'
import { type CinemaIconName, createCinemaIcon as ci, stripLeadingSymbol } from '~/utils/cinema-icons'

export type BaseUrlValidation =
  | { ok: false; reason: string }
  | {
      ok: true
      url: string
      origin: string
      host: string
      isOfficial: boolean
      isBuiltinProxy: boolean
      isLoopback: boolean
      isHttpLoopback: boolean
      requiresAck: boolean
    }

interface RefImage {
  id: number
  name: string
  type: string
  size: number
  dataUrl: string
  thumbUrl: string | null
  w: number
  h: number
  poolB?: number
}

interface RefVideo {
  id: number
  source: 'file' | 'video_id' | 'file_id' | 'url'
  file: File | null
  blobUrl: string | null
  ownsBlobUrl: boolean
  name: string
  size: number
  type: string
  videoId: string
  fileId: string
  fileOrigin: string
  url: string
  w: number
  h: number
  duration: number | null
  fps: number | null
  isVfr?: boolean | null
  videoCodec?: string | null
  videoStartGap?: number | null
  rotated: boolean | null
  rotDeg: number | null
  hasAudio: boolean | null
  audioIncomplete: boolean | null
  audioDur: number | null
  audioLeadGap: number | null
  audioTailGap: number | null
  audioMuted?: boolean
  detectedHtml?: boolean
  badContainer?: boolean
  isMov?: boolean
  unverifiedUrl?: boolean
  thumbUrl: string | null
  uploading: boolean
}

interface RefAudio {
  id: number
  source: 'file' | 'file_id' | 'url'
  file: File | null
  blobUrl: string | null
  ownsBlobUrl: boolean
  name: string
  size: number
  type: string
  fileId: string
  fileOrigin: string
  url: string
  duration: number | null
  unverifiedUrl?: boolean
  uploading: boolean
}

interface TakeRefSummary {
  name: string
  thumbUrl: string | null
  poolKey: string | null
}

interface AutoMuxSpec {
  file: File
  name: string
  duration: number
  mode: MuxAudioMode
}

interface TakeItem {
  localId: string
  num: number
  jobId: string | null
  status: string
  phaseStep: number
  uploadStatus?: string
  prompt: string
  ratio: RatioKey
  duration: number
  size: string
  refs: TakeRefSummary[]
  vidRefs?: RefVideo[]
  audRefs?: RefAudio[]
  prevVideo?: RefVideo | null
  modeLabel?: string
  error: string | null
  createdAt: number
  pollStartedAt: number
  elapsedMs: number
  blobUrl: string | null
  blob: Blob | null
  origBlob?: Blob | null
  autoMuxAudio?: AutoMuxSpec | null
  autoMuxDone?: boolean
  _healing?: boolean
  posterUrl: string | null
  controller: AbortController | null
  stopRequested: boolean
  pollEpoch: number
  _polling: boolean
  actualW?: number
  actualH?: number
  actualDur?: number
  fpsChecked?: boolean
  detectedFps?: number
}

interface LibraryJob {
  id: string
  status?: string
  size?: string
  seconds?: number | string
  prompt?: string
  created_at?: number
  expires_at?: number
  thumbnail_url?: string
  data?: { url?: string }
  error?: { message?: string; code?: string }
}

interface LogEntry {
  id: number
  t: string
  k: string
  m: string
  p: string
}

interface UndoEntry {
  id: number
  lbl: string
  prompt: string
  ratio: RatioKey
  duration: number
  images: RefImage[] | null
  b: number
  videos: RefVideo[]
  audios: RefAudio[]
  prevVideo: RefVideo | null
}

interface PendingPromptAction {
  label: string
  text: string
  ratio?: RatioKey | null
  duration?: number | null
  restoreRefs?: (() => void) | null
}

interface GenieProposal {
  kind: 'aligned' | 'wildcard'
  title: string
  rationale: string
  ratio: RatioKey
  duration: number
  shot_prompt: string
  keyframe_prompt: string
  sound_note: string
  kfDU: string | null
  kfMime: string
  kfSz: number
  kfStat: string
}

interface TastePick {
  ts: number
  kind: string
  title: string
  ratio: RatioKey
  duration: number
}

interface PendingResolve {
  url: string
  kind: MediaKind
  target: 'ref' | 'prev'
  audioUrl?: string
}

interface PendingDashMerge {
  file: File
  target: 'ref' | 'prev'
  replaceId?: number
}

interface AtOption {
  tag: string
  name: string
  thumbUrl: string | null
  badge: string
}

type ChipCategory = 'camera' | 'light' | 'audio' | 'pacing' | 'short' | 'edit'
type RefTabKey = 'image' | 'video' | 'audio' | 'prev'

const BUILTIN_PROXY_PATH = '/api/meta/v1'
const OFFICIAL_BASE_URL = 'https://api.meta.ai/v1'
const DEFAULT_BASE_URL = BUILTIN_PROXY_PATH
const OFFICIAL_ORIGIN = 'https://api.meta.ai'
const ALLOWED_EXTERNAL_HOSTS = ['meta.ai', 'fbcdn.net', 'fbsbx.com']

const MODEL = 'muse-video-2.0'
const MAX_IMG = 20
const MAX_IMG_B = 5e7
const MAX_TOT_B = 1.2e8
const POOL_B = 2e8
const UNDO_B = 6e7
const MAX_VID = 5
const MAX_AUD = 5
const MAX_AUD_TOT_B = 128 * 1024 * 1024

const VID_MIME_OK = ['video/mp4', 'video/quicktime']
const VID_EXT_RE = /\.(?:mp4|mov)$/i
const DASH_AUDIO_EXT_RE = /\.(?:wav|mp3|ogg|flac|m4a|aac|mp4)$/i
const VID_PICK_ACCEPT =
  'video/mp4,video/quicktime,audio/mp4,audio/x-m4a,audio/aac,audio/mpeg,audio/wav,.mp4,.mov,.m4a,.aac,.mp3,.wav'
const AUD_MIME_OK = [
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/ogg',
  'audio/flac',
  'audio/x-flac',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
]
const AUD_EXT_RE = /\.(?:wav|mp3|ogg|flac|m4a)$/i

const MAX_LEN = 32000
const MAX_LOGS = 350
const MAX_LOG_PAY = 12000
const POLL_MS = 15000
const MAX_WAIT = 12e5
const RET_DAYS = 30

const AT_RE = /@([^\s，。；：、！？]*)$/
const DEL_RE = /@(?:Image|Video|Audio)_已刪除_\d+(?:_\d+)?/
const TAG_SPLIT = /(@(?:Image|Video|Audio)_已刪除_\d+(?:_\d+)?|@(?:Image|Video|Audio)\d+)/g
const MIME_OK = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]
const STATUS_OK = new Set(['completed', 'queued', 'in_progress', 'failed', 'submitting', 'downloading', 'detached'])
const RATES = [0.25, 0.5, 1, 1.5, 2, 4] as const
const PRESETS = [5, 8, 10, 12, 15, 30] as const

const K = {
  tok: 'muse_video_api_token',
  base: 'muse_video_base_url',
  genieTok: 'muse_video_genie_token',
  genieBase: 'muse_video_genie_base',
  verified: 'muse_video_verified',
  prefs: 'muse_video_prefs',
  draft: 'muse_video_draft',
  chips: 'muse_video_custom_chips',
  meta: 'muse_video_lib_meta',
  taste: 'muse_video_taste',
  sysPrompts: 'muse_video_sys_prompts',
  visualStyle: 'muse_video_visual_style',
} as const
const VERIFIED_TTL_MS = 7 * 24 * 60 * 60 * 1000

const CAT_LBL: Record<ChipCategory, string> = {
  camera: '運鏡',
  light: '光影',
  audio: '音效',
  pacing: '節奏',
  short: '短片/正向',
  edit: '剪輯/參考',
}

const CHIPS: Record<ChipCategory, string[]> = {
  camera: '低角度慢速推進 (slow push-in)|360° 環繞運鏡 (orbit)|手持微晃紀實 (handheld)|一鏡到底跟拍 (oner)|航拍俯衝轉平視 (drone reveal)|希區柯克變焦 (dolly zoom)'.split('|'),
  light: '黃昏金色逆光 (rim light)|雨夜霓虹反射 (neon rain)|柔光窗邊側照|高反差電影暗調|薄霧體積光束|35mm 菲林微粒'.split('|'),
  audio: '細雨敲打玻璃聲|低沉環境嗡鳴|清脆腳步回音|遠處城市車流聲|微風吹過樹葉聲|克制大提琴長音'.split('|'),
  pacing: '120fps 慢動作細節|緩慢呼吸感節奏|突然靜止定格感|緊湊快速剪接感|自然實時速度'.split('|'),
  short: '[0-3s] 強視覺勾子開場|[3-8s] 中景情緒推進|[8-15s] 高潮轉折收尾|[15-30s] 慢速遠景留白|畫面穩定清晰，自然肢體細節|純環境音，無配樂無螢幕字幕|主角對白：「……」'.split('|'),
  edit: [
    '@Video1 係輸入影片，保留原本運鏡與節奏',
    '將 @Video1 整體轉換為指定視覺風格',
    '喺 @Video1 加入 @Image1 嘅主體，保持光影自然融合',
    '移除 @Video1 畫面中指定雜物，保留背景結構完整',
    '無縫承接 the previous video 嘅最後一格動作與光影',
    '使用 @Audio1 嘅人聲聲線朗讀對白',
    '沿用 @Audio1 嘅配樂旋律與節奏氛圍',
  ],
}

const TEMPLATES: ReadonlyArray<[string, string, RatioKey, number, string]> = [
  ['霓虹雨夜角色回眸', '16:9 · 10 秒 · 適合 @Image1', '16:9', 10, '@Image1 嘅角色企喺潮濕嘅香港霓虹街角，慢慢轉身望向鏡頭，低角度慢速推進，地面水窪倒映琥珀同青藍色招牌燈光。35mm 菲林質感，淺景深。音效：細雨持續落下、遠處電車駛過嘅低沉聲響。'],
  ['直式爆款 Hook 短片', '9:16 · 8 秒 · Reels / TikTok', '9:16', 8, '[0-3s] @Image1 喺暗色磨砂桌面突然被暖金光束掃亮，微距急速拉近；[3-8s] 鏡頭平穩環繞 180 度展示細節質感，底部預留字幕安全空間。音效：清脆金屬輕響同乾淨室內環境聲。'],
  ['晨霧山脊史詩航拍', '21:9 · 15 秒 · 超寬景', '21:9', 15, '清晨第一道金色陽光穿透層疊雲海，鏡頭由山谷低空航拍緩慢抬升，掠過覆滿薄霧嘅松林與蜿蜒石徑。體積光束灑落，大氣通透。音效：高空微風呼嘯、遠處偶有鳥鳴與克制嘅低音大提琴長音。'],
  ['雙角咖啡店對話鏡', '16:9 · 12 秒 · 雙圖 @Image1 @Image2', '16:9', 12, '黃昏斜照嘅木質咖啡店內，@Image1 同 @Image2 坐喺窗邊對視微笑，熱咖啡蒸氣緩慢上升，鏡頭由側面中景輕微橫移推近。柔光窗邊側照，自然手持呼吸感。音效：輕柔杯碟碰撞聲、低音量爵士環境音樂與窗外細微車流。'],
  [
    '影片編輯：場景重塑 (@Video1)',
    '16:9 · 10 秒 · 需配對 @Video1',
    '16:9',
    10,
    '@Video1 係輸入影片。保留原本嘅運鏡軌跡、人物位置同動作節奏，將整個場景環境重塑為雨夜霓虹港式街道，水面與玻璃自然反射招牌燈光。35mm 菲林質感。音效：保留自然環境聲並加入細雨聲。',
  ],
  [
    '影片編輯：物件加入與合成 (@Video1 + @Image1)',
    '16:9 · 10 秒 · 需配對 @Video1 @Image1',
    '16:9',
    10,
    '基於 @Video1 嘅原本畫面同運鏡，喺前景自然加入 @Image1 嘅主體，光影方向、景深同地面投影與原片完全融合，原本其餘人物與背景保持連貫。畫面穩定清晰。音效：同步環境音。',
  ],
  [
    '影片編輯：視覺風格轉譯 (@Video1)',
    '16:9 · 8 秒 · 需配對 @Video1',
    '16:9',
    8,
    '將 @Video1 整體轉譯為手繪水彩與 2.5D 厚塗插畫動畫風格，保留每一下動畫鏡頭推進與角色神態動作，手繪筆觸細膩通透，紙紋光影與手繪光暈自然流動，呈現柔焦繪畫景深。畫面穩定清晰。音效：沿用自然環境氛圍音。',
  ],
  [
    '原生續拍：無縫承接下鏡 (Prev)',
    '16:9 · 8 秒 · 需設定 previous_video',
    '16:9',
    8,
    '無縫承接 the previous video 嘅最後一格構圖、2.5D 厚塗插畫畫風與光影，主角順著原本動作轉身推開木門步入晨光街道，動畫鏡頭平穩跟拍拉遠，呈現柔焦繪畫景深與溫暖手繪光暈。畫面穩定清晰，動作連貫自然。音效：門軸輕響與柔和戶外晨風。',
  ],
  [
    '參考生片：角色＋人聲鎖定 (@Image1 + @Audio1)',
    '9:16 · 10 秒 · 需配對 @Image1 @Audio1',
    '9:16',
    10,
    '@Image1 嘅角色喺柔光窗邊中景望向鏡頭，以 @Audio1 嘅人聲聲線同語氣自然說出對白：「好耐冇見，最近點呀？」鏡頭極緩慢推進，表情細膩自然，底部預留字幕安全空間。音效：清晰人聲與柔和室內環境音。',
  ],
]

const LIB_FILTERS: ReadonlyArray<[string, string]> = [
  ['completed', '可下載'],
  ['all', '全部'],
  ['expiring', '快到期 ≤7日'],
  ['expired', '已過期'],
  ['starred', '收藏 ★'],
  ['active', '進行中'],
  ['failed', '失敗'],
]

const KBDS: ReadonlyArray<[string, string[], string?]> = [
  ['開拍生成影片', ['⌘', 'Ctrl'], 'Enter'],
  ['復原劇本／參考圖改動', ['⌘', 'Ctrl'], 'Z'],
  ['播放 / 暫停', ['Space', 'K']],
  ['快退 / 快進 2 秒', ['←', '→']],
  ['逐格後退 / 前進（精細步進）', ['Shift'], '← / →'],
  ['收合 / 展開左分鏡欄・右角色欄', ['[', ']']],
  ['NLE 穿梭（減速 / 暫停 / 加速）', ['J', 'K', 'L']],
  ['設定 A / B 區間起點／終點（Pro）', ['I', 'O']],
  ['靜音 / 連播控全螢幕', ['M', 'F']],
  ['貼上剪貼簿圖片', ['⌘', 'Ctrl'], 'V'],
  ['開啟快捷鍵與 MCP 指南', ['?']],
  ['關閉視窗 / 抽屜', ['Esc']],
]

const IC: Record<string, string> = {
  cam: 'r2,5,15,14,2|pM17 9.5l5-3v11l-5-3',
  reel: 'r3,4,18,16,2|pM7 4v16M17 4v16M3 10h4M3 14h4M17 10h4M17 14h4',
  panelL: 'r3,4,18,16,2|pM9 4v16',
  panelR: 'r3,4,18,16,2|pM15 4v16',
  term: 'pM4 17l6-6-6-6M12 19h8',
  up: 'pM12 16V4M7 9l5-5 5 5M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2',
  copy: 'r9,9,12,12,2|pM5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1',
  prev: 'pM19 20L9 12l10-8v16zM5 5v14',
  play: 'fM7 4l13 8-13 8V4z',
  pause: 'q6,4,4,16|q14,4,4,16',
  next: 'pM5 4l10 8-10 8V4zM19 5v14',
  vol: 'pM11 5L6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 010 7M19 5a10 10 0 010 14',
  mute: 'pM11 5L6 9H2v6h4l5 4V5zM23 9l-6 6M17 9l6 6',
  fs: 'pM8 3H5a2 2 0 00-2 2v3m18 0V5a2 2 0 00-2-2h-3m0 18h3a2 2 0 002-2v-3M3 16v3a2 2 0 002 2h3',
  fsx: 'pM8 3v3a2 2 0 01-2 2H3m18 0h-3a2 2 0 01-2-2V3m0 18v-3a2 2 0 012-2h3M3 16h3a2 2 0 012 2v3',
  snap: 'pM23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z|c12,13,4',
  img: 'r3,3,18,18,2|c8.5,8.5,1.5|pM21 15l-5-5L5 21',
  dl: 'pM12 3v12M7 10l5 5 5-5M4 19h16',
  ref: 'pM23 4v6h-6M1 20v-6h6M3.5 9a9 9 0 0114.8-3.4L23 10M1 14l4.7 4.4A9 9 0 0020.5 15',
  vid: 'r2,4,20,16,2|fM10 9l5 3-5 3V9z',
  aud: 'pM4 10v4M8 7v10M12 4v16M16 8v8M20 11v2',
  cont: 'pM5 12h12M13 7l5 5-5 5M4 6v12',
}

const G_DIR_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'genie_directions',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['proposals'],
      properties: {
        proposals: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'title', 'rationale', 'ratio', 'duration', 'shot_prompt', 'keyframe_prompt', 'sound_note'],
            properties: {
              kind: { type: 'string', enum: ['aligned', 'wildcard'] },
              title: { type: 'string' },
              rationale: { type: 'string' },
              ratio: { type: 'string', enum: ['16:9', '9:16', '21:9', '4:3', '3:4', '1:1'] },
              duration: { type: 'integer' },
              shot_prompt: { type: 'string' },
              keyframe_prompt: { type: 'string' },
              sound_note: { type: 'string' },
            },
          },
        },
      },
    },
  },
}

const G_PATCH_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'genie_patch',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['rationale', 'ratio', 'duration', 'shot_prompt', 'keyframe_prompt', 'sound_note'],
      properties: {
        rationale: { type: 'string' },
        ratio: { type: 'string', enum: ['16:9', '9:16', '21:9', '4:3', '3:4', '1:1'] },
        duration: { type: 'integer' },
        shot_prompt: { type: 'string' },
        keyframe_prompt: { type: 'string' },
        sound_note: { type: 'string' },
      },
    },
  },
}

const HEAL_POLICY_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'policy_safe_rewrite',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['safe_prompt', 'change_summary'],
      properties: {
        safe_prompt: { type: 'string' },
        change_summary: { type: 'string' },
      },
    },
  },
}

const HEAL_POLICY_SYS = 'You are an expert Meta muse-video-2.0 script editor specializing in policy-compliant creative rewrites. Rewrite the user\'s failed video prompt into a safe, artistic, policy-compliant 50-90 word POSITIVE shot-list in natural HK Traditional Chinese. Remove any harsh face-swap phrasing, identity impersonation cues, violence, nudity, copyrighted trademarks, or unsafe triggers indicated by the error, replacing them with clean cinematic choreography/performance phrasing (e.g. "由 @Image1 嘅原創角色自然演出，跟隨 @Video1 嘅動作節拍與運鏡"). STRICTLY preserve every existing @ImageN, @VideoN, @AudioN, and "the previous video" tag with ASCII spaces before and after each tag. NEVER use negative words (避免/不要/avoid/do not). Return ONLY valid JSON matching the schema with safe_prompt and a concise HK Chinese change_summary (10-30 chars).'

const OMNI_POLISH_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'director_prompt_polish',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['polished_prompt'],
      properties: {
        polished_prompt: { type: 'string' },
      },
    },
  },
}

const OMNI_POLISH_SYS = 'You are an expert cinema director for Meta muse-video-2.0. Expand the user\'s brief natural-language instruction into a crisp 50-90 word POSITIVE director shot-list in natural HK Traditional Chinese ([Setting/Lighting] + [Subject & Action] + [Camera Movement] + [Sound Cues] + visual stability). Preserve explicit visual rendering directions and reference identity; never impose an unrelated rendering medium. STRICTLY preserve every required tag (@Image1..N, @Video1, @Audio1, or "the previous video") verbatim with ASCII spaces before and after each tag. NEVER use negative words (避免/不要/avoid/do not). Return ONLY valid JSON matching the schema.'

const G_SYS = 'You are a concise cinema director for Meta muse-video-2.0. Return ONLY valid JSON matching the schema. Write shot_prompt in Traditional Chinese (HK natural tone) as a 50-90 word POSITIVE director shot-list: [Setting/Lighting] + [Characters & Actions] + ["Dialogue" if any] + [Camera movement] + [Sound cues]. NEVER include negative-prompt lists or words like 避免/不要/avoid/do not/negative prompt; describe clean stability positively (e.g., 畫面穩定清晰、純環境音、無配樂無螢幕文字). Keep keyframe_prompt as a concise English visual still prompt leaving room for motion, zero text overlays. When reference images exist, bind characters as Name from @Image1 etc. When reference videos exist, keep exact @Video1/@Video2 tags and specify what to edit vs preserve. When reference audios exist, keep exact @Audio1/@Audio2 tags for voice or music. When previous_video is set, refer to it explicitly as "the previous video" and describe only what happens next. Produce exactly 3 proposals: #1 kind=\'aligned\', #2 kind=\'aligned\' (distinct mood/lens), #3 kind=\'wildcard\' (unexpected counter-intuitive yet cinematic twist).'

export function safeExternalHttpsUrl(raw: unknown): string | null {
  if (!raw || typeof raw !== 'string') return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password) return null
    const host = u.hostname.toLowerCase()
    return ALLOWED_EXTERNAL_HOSTS.some((d) => host === d || host.endsWith('.' + d)) ? u.href : null
  } catch {
    return null
  }
}

export function validateBaseUrl(raw?: string | null): BaseUrlValidation {
  const s = String(raw || DEFAULT_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_BASE_URL
  if (/[?#]/.test(s)) {
    return { ok: false, reason: 'API 網址唔准包含 query（?）或 hash（#）。' }
  }

  const pageOrigin = typeof window !== 'undefined' ? window.location.origin : ''
  const pageHost = typeof window !== 'undefined' ? window.location.host : 'same-origin'

  if (s === BUILTIN_PROXY_PATH) {
    return {
      ok: true,
      url: BUILTIN_PROXY_PATH,
      origin: pageOrigin || BUILTIN_PROXY_PATH,
      host: pageHost,
      isOfficial: false,
      isBuiltinProxy: true,
      isLoopback: false,
      isHttpLoopback: false,
      requiresAck: false,
    }
  }

  let u: URL
  try {
    u = new URL(s)
  } catch {
    return {
      ok: false,
      reason: 'API 網址格式唔啱，請輸入 /api/meta/v1 或完整網址（例如 https://api.meta.ai/v1）。',
    }
  }

  if (u.username || u.password) {
    return { ok: false, reason: '網址唔准夾帶帳號或密碼。' }
  }

  if (pageOrigin && u.origin === pageOrigin && u.pathname.replace(/\/+$/, '') === BUILTIN_PROXY_PATH) {
    return {
      ok: true,
      url: BUILTIN_PROXY_PATH,
      origin: pageOrigin,
      host: pageHost,
      isOfficial: false,
      isBuiltinProxy: true,
      isLoopback: false,
      isHttpLoopback: false,
      requiresAck: false,
    }
  }

  if (u.hostname === '::1' || u.hostname === '[::1]') {
    return { ok: false, reason: '受瀏覽器 CSP 限制，本機代理請改用 http://127.0.0.1 或 http://localhost。' }
  }

  const isOfficial = u.origin === OFFICIAL_ORIGIN
  if (isOfficial && u.pathname.replace(/\/+$/, '') !== '/v1') {
    return { ok: false, reason: '官方網址路徑必須係 /v1（https://api.meta.ai/v1）。' }
  }

  const isLoopback = isLoopbackHost(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback)) {
    return { ok: false, reason: '基於資安考量，非本機位址必須使用 https://（拒絕明文 http://）。' }
  }

  return {
    ok: true,
    url: s,
    origin: u.origin,
    host: u.host,
    isOfficial,
    isBuiltinProxy: false,
    isLoopback,
    isHttpLoopback: u.protocol === 'http:' && isLoopback,
    requiresAck: !isOfficial,
  }
}

export function mountCinemaConsole(container: HTMLElement): () => void {
  const processor = useMediaProcessor()
  const cleanups: Array<() => void> = []
  const E: Record<string, any> = {}

  const qa = (s: string, r: ParentNode = container): HTMLElement[] =>
    [...r.querySelectorAll<HTMLElement>(s)]

  const on = (
    el: EventTarget | null | undefined,
    ev: string,
    fn: EventListenerOrEventListenerObject,
    o?: AddEventListenerOptions | boolean,
  ) => {
    el?.addEventListener(ev, fn, o)
  }

  const onGlobal = (
    el: EventTarget | null | undefined,
    ev: string,
    fn: EventListenerOrEventListenerObject,
    o?: AddEventListenerOptions | boolean,
  ) => {
    if (!el) return
    el.addEventListener(ev, fn, o)
    cleanups.push(() => el.removeEventListener(ev, fn, o))
  }

  const PMAP: Record<string, string> = {
    al: 'aria-label',
    ap: 'aria-pressed',
    ah: 'aria-hidden',
    t: 'title',
  }

  function h<KTag extends keyof HTMLElementTagNameMap>(
    tag: KTag,
    p?: string | Record<string, any> | null,
    ...k: any[]
  ): HTMLElementTagNameMap[KTag] {
    const el = document.createElement(tag) as any
    let dv: any
    if (typeof p === 'string') {
      el.className = p
    } else if (p) {
      if (p.type) el.type = p.type
      for (const [key, v] of Object.entries(p)) {
        if (v == null || v === false || key === 'type') continue
        if (key === 'c') el.className = v
        else if (key === 'id') {
          el.id = v
          E[v] = el
        } else if (key === 'r') E[v] = el
        else if (key === 'd') Object.assign(el.dataset, v)
        else if (key === 's') {
          for (const [sk, sv2] of Object.entries(v)) {
            if (sv2 == null) continue
            if (sk.startsWith('--')) el.style.setProperty(sk, String(sv2))
            else el.style[sk] = sv2
          }
        }
        else if (key === 'value') dv = v
        else if (key.startsWith('on')) on(el, key.slice(2), v)
        else {
          const ak = PMAP[key] || key
          if (ak in el && !ak.startsWith('aria-')) el[ak] = v
          else el.setAttribute(ak, v === true ? '' : String(v))
        }
      }
    }
    for (const c of k.flat(3)) {
      if (c != null && c !== false) el.append(c)
    }
    if (dv !== undefined) el.value = dv
    return el
  }

  function sv(tag: string, p?: Record<string, any> | null, ...k: any[]): SVGElement {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
    if (p) {
      for (const [key, v] of Object.entries(p)) {
        if (key === 'id') E[v] = el
        el.setAttribute(key === 'c' ? 'class' : key, String(v))
      }
    }
    for (const c of k.flat(2)) {
      if (c) el.append(c)
    }
    return el
  }

  const icNodes = (n: string) =>
    (IC[n] || '').split('|').map((s) => {
      const t = s[0]
      const a = s.slice(1).split(',')
      return t === 'p'
        ? sv('path', { d: s.slice(1) })
        : t === 'f'
          ? sv('path', { d: s.slice(1), fill: 'currentColor', stroke: 'none' })
          : t === 'q'
            ? sv('rect', { x: a[0], y: a[1], width: a[2], height: a[3], fill: 'currentColor', stroke: 'none' })
            : t === 'r'
              ? sv('rect', { x: a[0], y: a[1], width: a[2], height: a[3], rx: a[4] })
              : sv('circle', { cx: a[0], cy: a[1], r: a[2] })
    })

  const I = (n: string, cls = 'ic is') =>
    sv('svg', { c: cls, viewBox: '0 0 24 24', 'aria-hidden': 'true' }, icNodes(n))

  const setIc = (el: HTMLElement, n: string) => el.replaceChildren(I(n))
  const D = (c?: string | Record<string, any> | null, ...k: any[]) => h('div', c, ...k)
  const SP = (c?: string | Record<string, any> | null, ...k: any[]) => h('span', c, ...k)
  const B = (c: string, kids: any, fn?: (e: any) => void, p?: Record<string, any>) =>
    h(
      'button',
      {
        type: 'button',
        c: c[0] === '!' ? c.slice(1) : c ? 'btn ' + c : 'btn',
        onclick: fn,
        ...p,
      },
      kids,
    )
  const L = (forId: string, txt: string) => h('label', { htmlFor: forId, c: 'sr' }, txt)

  const M = (
    id: string,
    tid: string,
    title: any,
    body: any,
    foot: any,
    mc = '',
  ) =>
    D(
      {
        id,
        c: 'bdp f fa fj',
        hidden: true,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': tid,
        onclick: (e: MouseEvent) =>
          e.target === E[id] && (id === 'confirmModal' ? finishConfirm(false) : closeDlg(E[id])),
      },
      D(
        { c: `md b1 f fc ov w1 ${mc}`.trim() },
        D(
          { c: 'mh b2 f fa fb fs0' },
          h(
            'h2',
            { id: tid, c: mc === 'mlg' && id === 'lightboxModal' ? 'mono' : '' },
            ...(Array.isArray(title) ? title : [title]),
          ),
          B(
            'bg bis f',
            '×',
            () => (id === 'confirmModal' ? finishConfirm(false) : closeDlg(E[id])),
            { al: id === 'confirmModal' ? '取消' : '關閉視窗' },
          ),
        ),
        D({ c: 'mb f fc f1 g12' }, body),
        D({ c: 'mf b0 f fa fb fw g8 fs0' }, foot),
      ),
    )

  const setP = (el: HTMLElement | undefined, v: boolean) =>
    el?.setAttribute('aria-pressed', v ? 'true' : 'false')

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')

  const S = {
    visualStyle: 'preserve_reference' as VisualStyle,
    view: 'studio' as 'studio' | 'library',
    token: '',
    remember: false,
    verified: false,
    verifySig: null as string | null,
    baseUrl: DEFAULT_BASE_URL,
    ack: false,
    lastOrigin: typeof window !== 'undefined' ? window.location.origin : OFFICIAL_ORIGIN,
    lastUrl: DEFAULT_BASE_URL,
    ratio: '16:9' as RatioKey,
    duration: 10,
    fps: 24,
    volume: 100,
    muted: false,
    stay: false,
    refGrid: false,
    syncTags: true,
    ambient: false,
    guides: { thirds: false, safe: false, social: false, cross: false },
    images: [] as RefImage[],
    refVer: 0,
    delSeq: 0,
    chipCat: 'camera' as ChipCategory,
    refTab: 'image' as RefTabKey,
    videos: [] as RefVideo[],
    audios: [] as RefAudio[],
    prevVideo: null as RefVideo | null,
    lbKind: 'image' as 'image' | 'video' | 'audio' | 'prev',
    mediaBusy: false,
    pendingResolve: null as PendingResolve | null,
    pendingDash: null as PendingDashMerge | null,
    health: null as MediaHealthResponse | null,
    vidAddOpen: false,
    audAddOpen: false,
    prevAddOpen: false,
    vidPickOpen: false,
    prevPickOpen: false,
    chips: Object.fromEntries(Object.keys(CAT_LBL).map((k) => [k, [] as string[]])) as Record<ChipCategory, string[]>,
    undo: [] as UndoEntry[],
    pending: null as PendingPromptAction | null,
    takes: [] as TakeItem[],
    activeId: null as string | null,
    takeSeq: 0,
    submitting: false,
    submitSeq: 0,
    loop: true,
    rateIdx: 2,
    abIn: null as number | null,
    abOut: null as number | null,
    lib: [] as LibraryJob[],
    libFilter: 'completed',
    libView: 'grid' as 'list' | 'grid',
    libCursor: null as string | null,
    libMore: false,
    libLoaded: false,
    libCtrl: null as AbortController | null,
    libBusy: false,
    loadCancel: false,
    libSel: {} as Record<string, boolean>,
    failedBatch: [] as Array<{ id: string; rs: string }>,
    meta: {
      stars: {} as Record<string, boolean>,
      notes: {} as Record<string, string>,
      downloaded: {} as Record<string, boolean>,
    },
    posters: {} as Record<string, string>,
    batchCtrl: null as AbortController | null,
    logs: [] as LogEntry[],
    logTrunc: false,
    logDirty: false,
    logErrOnly: false,
    logExp: false,
    unreadErr: false,
    lbIdx: -1,
    atTa: null as HTMLTextAreaElement | null,
    atIdx: 0,
    atList: [] as AtOption[],
    atQ: '',
    taste: { picks: [] as TastePick[], notes: [] as string[] },
    genieModel: 'muse-ember-1.1',
    genieImgModel: 'muse-image-2.0',
    genieProps: [] as GenieProposal[],
    genieSel: 0,
    genieBusy: false,
    genieToken: '',
    genieBase: '',
    genieVerified: false,
    genieVerifySig: null as string | null,
    genieAckOrigin: '',
    lastExtractedAudio: null as { file: File; name: string; duration: number; blobUrl: string } | null,
    pendingAutoMux: null as AutoMuxSpec | null,
    dismissedIntentKey: '',
    proMode: false,
    railLeftCollapsed: false,
    railRightCollapsed: false,
    autoRollOnDrop: false,
    aiPolishOn: true,
    customMtVisionSys: '',
    customOmniPolishSys: '',
  }

  const RAIL_BP = 1120
  let railsNarrow = typeof window !== 'undefined' ? window.innerWidth < RAIL_BP : false
  let narrowRailOpen: 'left' | 'right' | null = null

  function redact(s: unknown): string {
    let out = String(s ?? '')
    for (const raw of [S.token, S.genieToken, E.tokenInput?.value, E.authGenieKeyInput?.value, E.genieKeyInput?.value]) {
      const t = String(raw || '').trim()
      if (t.length < 4) continue
      out = out.split(t).join('[REDACTED]')
      try {
        const e1 = encodeURIComponent(t)
        out = out.split(e1).join('[REDACTED]').split(encodeURIComponent(e1)).join('[REDACTED]')
      } catch {}
    }
    return out
      .replace(/\b(?:LLM|ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_\-.]+/g, '[REDACTED]')
      .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
      .replace(/\b(?:sk-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{25,}|xox[baprs]-[A-Za-z0-9-]+)\b/g, '[REDACTED]')
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
      .replace(/(Bearer(?:\s|%20|\+|\\u0020)+)[^\s"'\\&,}]+/gi, '$1[REDACTED]')
      .replace(/(Basic(?:\s|%20|\+|\\u0020)+)[A-Za-z0-9+/=_-]{6,}/gi, '$1[REDACTED]')
      .replace(
        /((\\*["'])(?:authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|cookie)\2\s*[:=]\s*(\\*["']))(?!(?:Bearer|Basic)(?:\s|%20|\+|\\u0020)+\[REDACTED\]|\[REDACTED\])(?:\\(?!["'])|[^"'\\])+(?=\3)/gi,
        '$1[REDACTED]',
      )
      .replace(
        /(\b(?:authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|cookie)\s*[:=]\s*)(?!(?:Bearer|Basic)(?:\s|%20|\+|\\u0020)+\[REDACTED\]|\[REDACTED\])[^\s"',\\}&;]+/gi,
        '$1[REDACTED]',
      )
      .replace(
        /((?:[?&]|%3F|%26|%253F|%2526|\\u0026|\\u003f)(?:token|sig|signature|key|access_token|Key-Pair-Id|policy|se|sp|sv|sr|st|ss|srt|ske|skv|skoid|sktid|X-Amz-[A-Za-z0-9-]+|X-Goog-[A-Za-z0-9-]+)(?:=|%3D|%253D|\\u003d))(?:(?!%26|%2526|\\u0026)[^&\s"'\\])+/gi,
        '$1[REDACTED]',
      )
  }

  const refPool = new Map<string, RefImage>()
  let poolB = 0
  let idbWarn = false
  let idbP: IDBDatabase | null = null
  let idbD: IDBDatabase | null = null
  let ambTimer: ReturnType<typeof setInterval> | null = null
  let tickTimer: ReturnType<typeof setInterval> | null = null
  let rafScrub: number | null = null
  let vfc: number | null = null
  let layoutRaf = 0
  let revTimer: ReturnType<typeof setTimeout> | null = null
  let revGenieTimer: ReturnType<typeof setTimeout> | null = null
  let pasteVerifyTimer: ReturnType<typeof setTimeout> | null = null
  let lastAutoTestedTok = ''
  let lastAutoTestedDual = ''
  let draftTimer: ReturnType<typeof setTimeout> | null = null
  let logTimer: ReturnType<typeof setTimeout> | null = null
  let dlg: HTMLElement | null = null
  let retFoc: Element | null = null
  let cfRes: ((v: boolean) => void) | null = null
  let imgSeq = 0
  let undoSeq = 0
  let logSeq = 0
  let vidSeq = 0
  let audSeq = 0
  let audPlayer: HTMLAudioElement | null = null
  let audPlayId: number | null = null
  let verifyCtrl: AbortController | null = null
  let authEpoch = 0
  const dlMap = new Map<string, { promise: Promise<Blob>; ctrl: AbortController; n: number }>()
  const mm = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  let redMotion = !!mm?.matches

  const poolPut = (im: RefImage | null | undefined): string | null => {
    if (!im?.dataUrl) return null
    const key = 'rp_' + im.id
    if (refPool.has(key)) {
      const p = refPool.get(key)!
      refPool.delete(key)
      refPool.set(key, p)
      return key
    }
    const sz = im.size || Math.round(im.dataUrl.length * 0.75)
    while (poolB + sz > POOL_B && refPool.size) {
      const k = refPool.keys().next().value as string
      poolB -= refPool.get(k)?.poolB || 0
      refPool.delete(k)
    }
    if (sz > POOL_B) return null
    refPool.set(key, { ...im, poolB: sz })
    poolB += sz
    return key
  }

  const openIdb = (name: string, st: string): Promise<IDBDatabase | null> =>
    new Promise((r) => {
      if (!window.indexedDB) return r(null)
      try {
        const q = indexedDB.open(name, 1)
        q.onupgradeneeded = () => {
          if (!q.result.objectStoreNames.contains(st)) q.result.createObjectStore(st)
        }
        q.onsuccess = () => r(q.result)
        q.onerror = () => r(null)
      } catch {
        r(null)
      }
    })

  const idb = (
    db: IDBDatabase | null,
    st: string,
    op: 'put' | 'get' | 'all' | 'clr',
    k?: string,
    v?: any,
  ): Promise<any> =>
    new Promise((r) => {
      if (!db) return r(op === 'all' ? {} : op === 'clr' ? false : null)
      const w = () => {
        if (!idbWarn) {
          idbWarn = true
          toast('本機快取寫入失敗（空間可能已滿），草稿／縮圖未必會保留', 'warn')
        }
      }
      try {
        const tx = db.transaction(st, op === 'get' || op === 'all' ? 'readonly' : 'readwrite')
        const os = tx.objectStore(st)
        if (op === 'put') {
          os.put(v, k)
          tx.onerror = tx.onabort = w
          return r(undefined)
        }
        if (op === 'all') {
          const o: Record<string, any> = {}
          const c = os.openCursor()
          c.onsuccess = () => {
            const cur = c.result
            if (cur) {
              o[String(cur.key)] = cur.value
              cur.continue()
            } else {
              r(o)
            }
          }
          c.onerror = () => r(o)
          return
        }
        const q = op === 'get' ? os.get(k!) : os.clear()
        q.onsuccess = () => r(op === 'clr' ? true : q.result || null)
        q.onerror = () => r(op === 'clr' ? false : null)
      } catch {
        if (op === 'put') w()
        r(op === 'all' ? {} : op === 'clr' ? false : null)
      }
    })

  const ls = {
    g: (k: string): string | null => {
      try {
        return localStorage.getItem(k)
      } catch {
        return null
      }
    },
    j: (k: string): any => {
      try {
        return JSON.parse(ls.g(k) || 'null')
      } catch {
        return null
      }
    },
    s: (k: string, v: string): { ok: boolean; reason?: string } => {
      try {
        localStorage.setItem(k, v)
        return { ok: true }
      } catch (e: any) {
        return { ok: false, reason: e?.name || 'storage_error' }
      }
    },
    d: (k: string): { ok: boolean; reason?: string } => {
      try {
        localStorage.removeItem(k)
        return { ok: true }
      } catch (e: any) {
        return { ok: false, reason: e?.name || 'storage_error' }
      }
    },
  }

  const sDur = (v: unknown, fb = 10): number =>
    Number.isFinite(Number(v)) && Number(v) > 0 ? Math.min(600, Math.max(1, Math.round(Number(v)))) : fb
  const sSt = (st: unknown): string => (typeof st === 'string' && STATUS_OK.has(st) ? st : 'detached')
  const getR = (v?: string | null): RatioSpec =>
    RATIOS_LIST.find((r) => r.ratio === v) || RATIOS_LIST[0]!
  const fmtSz = (s?: string): string => String(s || '').replace(/(\d+)\s*x\s*(\d+)/gi, '$1×$2')

  const rFromSz = (sz?: string | null): RatioKey | null => {
    if (!sz) return null
    const n = String(sz).replace(/×/g, 'x')
    const ex = RATIOS_LIST.find((r) => n === `${r.w}x${r.h}`)
    if (ex) return ex.ratio
    const m = n.match(/(\d+)\s*x\s*(\d+)/i)
    if (!m) return null
    return pick720pTarget(Number(m[1]), Number(m[2])).ratio
  }

  const p2 = (n: number): string => String(Math.floor(n)).padStart(2, '0')
  const fmtEl = (ms: number): string => {
    const t = Math.max(0, Math.floor(ms / 1000))
    return `${p2(t / 3600)}:${p2((t % 3600) / 60)}:${p2(t % 60)}`
  }
  const fmtTC = (sec: number, fps = S.fps || 24): string => {
    const tf = Math.floor((Number.isFinite(sec) && sec > 0 ? sec : 0) * fps + 1e-4)
    return `${p2(tf / fps / 3600)}:${p2((tf / fps / 60) % 60)}:${p2((tf / fps) % 60)}:${p2(tf % fps)}`
  }
  const fmtB = (b: number): string =>
    !b ? '0 B' : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(2)} MB`
  const nTs = (ts: unknown): number => {
    const n = Number(ts)
    return Number.isFinite(n) && n > 0 ? (n > 1e12 ? n : n * 1000) : 0
  }
  const fmtD = (ts: unknown): string => {
    const ms = nTs(ts)
    if (!ms) return ''
    const d = new Date(ms)
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
  }
  const expMs = (j: LibraryJob | null | undefined): number =>
    j?.expires_at ? nTs(j.expires_at) : nTs(j?.created_at) ? nTs(j?.created_at) + RET_DAYS * 864e5 : 0
  const ttl = (j: LibraryJob): { l: string; c: string } | null => {
    const e = expMs(j)
    if (!e) return null
    const diff = e - Date.now()
    const hrs = diff / 36e5
    if (diff <= 0) return { l: '已過期', c: 'expired' }
    if (diff < 36e5) return { l: `剩餘 ${Math.max(1, Math.floor(diff / 6e4))} 分鐘`, c: 'soon' }
    if (hrs < 24) return { l: `剩餘 ${Math.floor(hrs)} 小時`, c: 'soon' }
    const d = Math.ceil(hrs / 24)
    return { l: `剩餘 ${d} 日`, c: d <= 7 ? 'soon' : '' }
  }

  const sleep = (ms: number, sig?: AbortSignal): Promise<void> =>
    new Promise((res, rej) => {
      if (sig?.aborted) return rej(new DOMException('Aborted', 'AbortError'))
      const onA = () => {
        clearTimeout(t)
        rej(new DOMException('Aborted', 'AbortError'))
      }
      const t = setTimeout(() => {
        sig?.removeEventListener('abort', onA)
        res()
      }, ms)
      sig?.addEventListener('abort', onA, { once: true })
    })

  const totB = () => S.images.reduce((s, i) => s + (i.size || 0), 0)
  const allInVideos = (): RefVideo[] => [...S.videos, ...(S.prevVideo ? [S.prevVideo] : [])]
  const sumAudB = () => S.audios.reduce((s, a) => s + (a.size || 0), 0)
  const sumVidSec = () =>
    allInVideos().reduce(
      (s, v) => s + (typeof v.duration === 'number' && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0),
      0,
    )

  const getModeLabel = () => {
    const hv = S.videos.length > 0
    const hp = !!S.prevVideo
    const hi = S.images.length > 0
    const ha = S.audios.length > 0
    if (hp && hv) return { text: '續拍＋編輯', cls: '' }
    if (hp) return { text: '原生續拍', cls: 'prv' }
    if (hv) return { text: '影片編輯', cls: '' }
    if (hi || ha) return { text: '參考生片', cls: 'ref' }
    return { text: '文生片', cls: 'ref' }
  }

  const isBlobInUse = (url?: string | null): boolean => {
    if (!url) return false
    if (S.prevVideo?.blobUrl === url) return true
    if (S.videos.some((v) => v.blobUrl === url)) return true
    if (S.audios.some((a) => a.blobUrl === url)) return true
    if (S.lastExtractedAudio?.blobUrl === url) return true
    if (typeof MT !== 'undefined' && (MT.video?.blobUrl === url || MT.extractedAudio?.blobUrl === url)) {
      return true
    }
    if (
      S.takes.some(
        (t) =>
          t.blobUrl === url
          || t.prevVideo?.blobUrl === url
          || t.vidRefs?.some((v) => v.blobUrl === url)
          || t.audRefs?.some((a) => a.blobUrl === url),
      )
    ) {
      return true
    }
    return S.undo.some(
      (u) =>
        u.prevVideo?.blobUrl === url
        || u.videos?.some((v) => v.blobUrl === url)
        || u.audios?.some((a) => a.blobUrl === url),
    )
  }

  const stopAudPrev = () => {
    if (audPlayer) {
      try {
        audPlayer.pause()
        audPlayer.removeAttribute('src')
        audPlayer.load()
      } catch {}
    }
    audPlayId = null
  }

  const maybeRevokeBlob = (item?: { ownsBlobUrl?: boolean; blobUrl?: string | null } | null) => {
    if (!item?.ownsBlobUrl || !item.blobUrl || isBlobInUse(item.blobUrl)) return
    if (audPlayer && audPlayer.src === item.blobUrl) stopAudPrev()
    try {
      URL.revokeObjectURL(item.blobUrl)
    } catch {}
  }

  const togAudPrev = (a: RefAudio) => {
    if (!a?.blobUrl) {
      toast('只支援預聽本機音訊檔案（外部連結受安全政策限制）。', 'warn')
      return
    }
    if (!audPlayer) {
      audPlayer = new Audio()
      on(audPlayer, 'ended', () => {
        audPlayId = null
        rAuds()
      })
      on(audPlayer, 'error', () => {
        audPlayId = null
        rAuds()
        toast('音訊預聽失敗，檔案格式可能不受瀏覽器支援。', 'err')
      })
    }
    if (audPlayId === a.id && !audPlayer.paused) {
      stopAudPrev()
      rAuds()
      return
    }
    stopAudPrev()
    audPlayer.src = a.blobUrl
    audPlayId = a.id
    audPlayer.play().catch?.(() => {
      audPlayId = null
      rAuds()
      toast('無法播放此音訊檔案', 'err')
    })
    rAuds()
  }

  const probeVideoFile = async (file: File) => {
    const blobUrl = URL.createObjectURL(file)
    const mp4 = await parseMp4Meta(file)
    if (mp4.detectedHtml) {
      return {
        blobUrl,
        w: 0,
        h: 0,
        duration: null as number | null,
        thumbUrl: null as string | null,
        ...mp4,
        isMov: false,
        badContainer: true,
      }
    }
    const domMeta = await new Promise<{ w: number; h: number; duration: number | null; thumbUrl: string | null }>(
      (res) => {
        const v = h('video', { muted: true, playsInline: true, preload: 'auto', src: blobUrl })
        let done = false
        let w = 0
        let hh = 0
        let duration: number | null = null
        let thumbUrl: string | null = null
        let tm: ReturnType<typeof setTimeout> | null = null
        const finish = () => {
          if (done) return
          done = true
          if (tm) clearTimeout(tm)
          try {
            v.pause()
            v.removeAttribute('src')
            v.load()
          } catch {}
          res({ w, h: hh, duration, thumbUrl })
        }
        const grab = () => {
          if (v.videoWidth > 0 && v.videoHeight > 0) {
            try {
              const cw = v.videoWidth >= v.videoHeight ? 480 : 360
              const ch = Math.max(90, Math.round(cw * (v.videoHeight / v.videoWidth)))
              const c = h('canvas', { width: cw, height: ch })
              c.getContext('2d')?.drawImage(v, 0, 0, cw, ch)
              thumbUrl = c.toDataURL('image/jpeg', 0.82)
            } catch {}
          }
          finish()
        }
        on(
          v,
          'loadedmetadata',
          () => {
            w = v.videoWidth || 0
            hh = v.videoHeight || 0
            duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null
            try {
              v.currentTime = Math.min(0.2, (duration || 1) * 0.1)
            } catch {
              grab()
            }
          },
          { once: true },
        )
        on(v, 'seeked', grab, { once: true })
        on(v, 'error', finish, { once: true })
        tm = setTimeout(grab, 3500)
      },
    )
    const isMov =
      mp4.majorBrand === 'qt  ' || /\.mov$/i.test(file.name || '') || file.type === 'video/quicktime'
    const badContainer = !mp4.hasFtyp && (!domMeta.w || !domMeta.h)
    return { blobUrl, ...domMeta, ...mp4, isMov, badContainer }
  }

  const probeAudioFile = async (file: File) => {
    const blobUrl = URL.createObjectURL(file)
    const duration = await new Promise<number | null>((res) => {
      const a = h('audio', { preload: 'metadata', src: blobUrl })
      let done = false
      let tm: ReturnType<typeof setTimeout> | null = null
      const finish = (d: number | null) => {
        if (done) return
        done = true
        if (tm) clearTimeout(tm)
        try {
          a.pause()
          a.removeAttribute('src')
          a.load()
        } catch {}
        res(d)
      }
      on(
        a,
        'loadedmetadata',
        () => {
          finish(Number.isFinite(a.duration) && a.duration > 0 ? a.duration : null)
        },
        { once: true },
      )
      on(a, 'error', () => finish(null), { once: true })
      tm = setTimeout(() => finish(null), 3000)
    })
    return { blobUrl, duration }
  }

  const serializeVidDraft = (v: RefVideo | null) => {
    if (!v) return null
    const isOkFile = v.source === 'file' && v.fileId && v.fileOrigin === S.baseUrl
    if (v.source === 'file' && !isOkFile) return null
    return {
      source: v.source === 'file' ? 'file_id' : v.source,
      name: v.name || '',
      videoId: v.videoId || '',
      fileId: v.fileId || '',
      fileOrigin: v.fileOrigin || S.baseUrl,
      url: v.url || '',
      w: v.w || 0,
      h: v.h || 0,
      duration: typeof v.duration === 'number' ? v.duration : null,
      fps: typeof v.fps === 'number' ? v.fps : null,
      rotated: typeof v.rotated === 'boolean' ? v.rotated : null,
      rotDeg: typeof v.rotDeg === 'number' ? v.rotDeg : null,
      hasAudio: typeof v.hasAudio === 'boolean' ? v.hasAudio : null,
      audioIncomplete: typeof v.audioIncomplete === 'boolean' ? v.audioIncomplete : null,
      audioDur: typeof v.audioDur === 'number' ? v.audioDur : null,
      audioLeadGap: typeof v.audioLeadGap === 'number' ? v.audioLeadGap : null,
      audioTailGap: typeof v.audioTailGap === 'number' ? v.audioTailGap : null,
      isMov: !!v.isMov,
      unverifiedUrl: !!v.unverifiedUrl,
      thumbUrl: v.thumbUrl || null,
    }
  }

  const serializeAudDraft = (a: RefAudio | null) => {
    if (!a) return null
    const isOkFile = a.source === 'file' && a.fileId && a.fileOrigin === S.baseUrl
    if (a.source === 'file' && !isOkFile) return null
    return {
      source: a.source === 'file' ? 'file_id' : a.source,
      name: a.name || '',
      fileId: a.fileId || '',
      fileOrigin: a.fileOrigin || S.baseUrl,
      url: a.url || '',
      size: a.size || 0,
      type: a.type || '',
      unverifiedUrl: !!a.unverifiedUrl,
      duration: typeof a.duration === 'number' ? a.duration : null,
    }
  }

  const toVidPayload = (v: RefVideo) =>
    v.source === 'video_id'
      ? { video_id: v.videoId }
      : v.source === 'url'
        ? { video_url: v.url }
        : { file_id: v.fileId }

  const toAudPayload = (a: RefAudio) =>
    a.source === 'url' ? { audio_url: a.url } : { file_id: a.fileId }

  const cloneVidItem = (v: RefVideo | null): RefVideo | null =>
    v ? { ...v, ownsBlobUrl: false, uploading: false } : null
  const cloneAudItem = (a: RefAudio): RefAudio => ({ ...a, ownsBlobUrl: false, uploading: false })

  const isRun = (t: TakeItem) => ['submitting', 'queued', 'in_progress', 'downloading'].includes(t.status)
  const runCnt = () => S.takes.filter(isRun).length
  const actT = (): TakeItem | null => S.takes.find((t) => t.localId === S.activeId) || null
  const findT = (id: string): TakeItem | null => S.takes.find((t) => t.jobId === id) || null
  const curR = (): RatioKey => actT()?.ratio || S.ratio

  const hTag = (v: Extract<BaseUrlValidation, { ok: true }>): string =>
    v.isBuiltinProxy
      ? '[內建代理] '
      : v.isHttpLoopback
        ? `[HTTP明文:${v.host}] `
        : !v.isOfficial
          ? `[非官方:${v.host}] `
          : ''

  const mkTake = (id: string, o: Partial<TakeItem>): TakeItem => {
    const num = ++S.takeSeq
    const now = Date.now()
    return {
      localId: `${id}_${now}_${num}`,
      num,
      jobId: null,
      status: 'queued',
      phaseStep: 1,
      prompt: '',
      ratio: S.ratio,
      duration: S.duration,
      size: '',
      refs: [],
      error: null,
      createdAt: Math.floor(now / 1000),
      pollStartedAt: now,
      elapsedMs: 0,
      blobUrl: null,
      blob: null,
      posterUrl: null,
      controller: null,
      stopRequested: false,
      pollEpoch: 0,
      _polling: false,
      ...o,
    }
  }

  const authOk = (quiet?: boolean): Extract<BaseUrlValidation, { ok: true }> | null => {
    if (!S.token.trim()) {
      if (!quiet) toast('請先設定 API Key', 'warn')
      openAuth()
      return null
    }
    const v = validateBaseUrl(S.baseUrl)
    if (!v.ok || (v.requiresAck && !S.ack)) {
      if (!quiet) toast(v.ok ? '請先打開連線設定確認自訂代理風險' : v.reason, v.ok ? 'warn' : 'err')
      openAuth()
      return null
    }
    return v
  }

  const savePrefs = () => {
    if (
      !ls.s(
        K.prefs,
        JSON.stringify({
          ratio: S.ratio,
          duration: S.duration,
          fps: S.fps,
          volume: S.volume,
          muted: S.muted,
          stayOnCompose: S.stay,
          refGridMode: S.refGrid,
          autoSyncTags: S.syncTags,
          ambientOn: S.ambient,
          guides: S.guides,
          proMode: S.proMode,
          railLeftCollapsed: S.railLeftCollapsed,
          railRightCollapsed: S.railRightCollapsed,
          autoRollOnDrop: S.autoRollOnDrop,
          aiPolishOn: S.aiPolishOn,
        }),
      ).ok
    ) {
      toast('偏好設定未能保存至本機（僅限今次分頁）', 'warn')
    }
  }

  const flushDraft = () => {
    if (draftTimer) {
      clearTimeout(draftTimer)
      draftTimer = null
    }
    const videos = S.videos.map(serializeVidDraft).filter(Boolean)
    const audios = S.audios.map(serializeAudDraft).filter(Boolean)
    const prevVideo = serializeVidDraft(S.prevVideo)
    const r = ls.s(
      K.draft,
      JSON.stringify({
        prompt: E.prompt.value,
        ratio: S.ratio,
        duration: S.duration,
        videos,
        audios,
        prevVideo,
        ts: Date.now(),
      }),
    )
    if (idbD) {
      idb(
        idbD,
        'refs',
        'put',
        'current',
        S.images.map(({ name, type, size, dataUrl, thumbUrl, w, h: ih }) => ({
          name,
          type,
          size,
          dataUrl,
          thumbUrl,
          w,
          h: ih,
        })),
      )
    }
    return r
  }

  const saveDraft = () => {
    if (draftTimer) clearTimeout(draftTimer)
    draftTimer = setTimeout(() => {
      const r = flushDraft()
      if (!r.ok) toast(`草稿自動保存失敗（${r.reason}）`, 'warn')
    }, 350)
  }

  const saveMeta = () => {
    if (!ls.s(K.meta, JSON.stringify(S.meta)).ok) toast('收藏／備註未能保存（僅限今次分頁）', 'warn')
  }

  const fallbackDigest = (input: string): string => {
    const bytes = new TextEncoder().encode(input)
    let h1 = 0x811c9dc5
    let h2 = 0x9e3779b1
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i]!
      h1 = Math.imul(h1 ^ b, 0x01000193)
      h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b)
    h2 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35)
    return `fb:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
  }

  const computeVerifyHash = async (token: string, baseUrl: string): Promise<string> => {
    const payload = `muse-video-v1|${token.trim()}|${baseUrl}`
    if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
      try {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
        const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
        return `s256:${hex}`
      } catch {}
    }
    return fallbackDigest(payload)
  }

  const clearVerifiedCache = () => {
    ls.d(K.verified)
  }

  const persistVerifiedCache = async (token: string, baseUrl: string, epoch: number) => {
    const tk = token.trim()
    if (!S.remember || !tk) {
      clearVerifiedCache()
      return
    }
    const hash = await computeVerifyHash(tk, baseUrl)
    if (epoch !== authEpoch || !S.remember || S.token.trim() !== tk || S.baseUrl !== baseUrl || !S.verified) {
      return
    }
    ls.s(K.verified, JSON.stringify({ hash, baseUrl, ts: Date.now() }))
  }

  const saveAuth = () => {
    const v = validateBaseUrl(S.baseUrl)
    const w: string[] = []
    const tk = S.token.trim()
    const gtk = S.genieToken.trim()
    const gBase = S.genieBase.trim()
    const r1 = S.remember && tk ? ls.s(K.tok, tk) : ls.d(K.tok)
    if (!r1.ok) w.push(S.remember && tk ? `未能保存影片 API Key（${r1.reason}）` : '未能清除已存影片 API Key')
    const r2 = S.remember && v.ok && v.url !== DEFAULT_BASE_URL ? ls.s(K.base, v.url) : ls.d(K.base)
    if (!r2.ok) w.push(S.remember && v.ok && v.url !== DEFAULT_BASE_URL ? '未能保存自訂網址' : '未能清除已存自訂網址')
    const r3 = S.remember && gtk ? ls.s(K.genieTok, gtk) : ls.d(K.genieTok)
    if (!r3.ok) w.push(S.remember && gtk ? `未能保存神燈 PAYG Key（${r3.reason}）` : '未能清除已存神燈 PAYG Key')
    const r4 = S.remember && gBase ? ls.s(K.genieBase, gBase) : ls.d(K.genieBase)
    if (!r4.ok) w.push(S.remember && gBase ? '未能保存獨立推理網址' : '未能清除已存獨立推理網址')
    if (S.remember && tk && S.verified && v.ok) {
      void persistVerifiedCache(tk, v.url, authEpoch)
    } else {
      clearVerifiedCache()
    }
    return { ok: !w.length, w }
  }

  const loadStored = () => {
    const tok = ls.g(K.tok)
    if (tok) {
      S.token = tok
      S.remember = true
    }
    const gTok = ls.g(K.genieTok)
    if (gTok) {
      S.genieToken = gTok
      S.remember = true
    }
    const gBase = ls.g(K.genieBase)
    if (gBase) {
      const gbv = validateBaseUrl(gBase)
      if (gbv.ok) {
        S.genieBase = gbv.url
      } else {
        ls.d(K.genieBase)
      }
    }
    if (E.genieKeyInput) E.genieKeyInput.value = S.genieToken
    if (E.genieBaseInput) E.genieBaseInput.value = S.genieBase
    if (E.authGenieKeyInput) E.authGenieKeyInput.value = S.genieToken
    const base = ls.g(K.base)
    if (base) {
      const bv = validateBaseUrl(base)
      if (bv.ok) {
        S.baseUrl = S.lastUrl = bv.url
        S.lastOrigin = bv.origin
        S.ack = !bv.requiresAck
      } else {
        ls.d(K.base)
      }
    }
    S.visualStyle = normalizeVisualStyle(ls.g(K.visualStyle))
    const p = ls.j(K.prefs)
    if (p && typeof p === 'object') {
      if (p.ratio) S.ratio = getR(p.ratio).ratio
      if (p.duration) S.duration = Math.min(30, Math.max(4, parseInt(p.duration, 10) || 10))
      if ([24, 25, 30].includes(p.fps)) S.fps = p.fps
      if (typeof p.volume === 'number') S.volume = Math.max(0, Math.min(100, Math.round(p.volume)))
      S.muted = !!p.muted
      S.stay = !!p.stayOnCompose
      S.refGrid = !!p.refGridMode
      S.ambient = !!p.ambientOn
      if (typeof p.autoSyncTags === 'boolean') S.syncTags = p.autoSyncTags
      if (typeof p.proMode === 'boolean') S.proMode = p.proMode
      if (typeof p.railLeftCollapsed === 'boolean') S.railLeftCollapsed = p.railLeftCollapsed
      if (typeof p.railRightCollapsed === 'boolean') S.railRightCollapsed = p.railRightCollapsed
      if (typeof p.autoRollOnDrop === 'boolean') S.autoRollOnDrop = p.autoRollOnDrop
      if (typeof p.aiPolishOn === 'boolean') S.aiPolishOn = p.aiPolishOn
      if (p.guides && typeof p.guides === 'object') {
        ;(['thirds', 'safe', 'social', 'cross'] as const).forEach((k) => {
          S.guides[k] = !!p.guides[k]
        })
      }
    }
    const cc = ls.j(K.chips)
    const sp = ls.j(K.sysPrompts)
    if (sp && typeof sp === 'object') {
      if (typeof sp.mtVision === 'string') S.customMtVisionSys = sp.mtVision.trim()
      if (typeof sp.omniPolish === 'string') S.customOmniPolishSys = sp.omniPolish.trim()
    }
    const cl = (a: unknown[]) => a.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 40)
    if (Array.isArray(cc)) {
      S.chips.short = cl(cc)
    } else if (cc && typeof cc === 'object') {
      ;(Object.keys(S.chips) as ChipCategory[]).forEach((k) => {
        if (Array.isArray(cc[k])) S.chips[k] = cl(cc[k])
      })
    }
    const lm = ls.j(K.meta)
    const ob = (x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {})
    if (lm && typeof lm === 'object') {
      S.meta = {
        stars: ob(lm.stars) as Record<string, boolean>,
        notes: ob(lm.notes) as Record<string, string>,
        downloaded: ob(lm.downloaded) as Record<string, boolean>,
      }
    }
    const ts = ls.j(K.taste)
    if (ts && typeof ts === 'object') {
      S.taste = {
        picks: Array.isArray(ts.picks) ? ts.picks.slice(0, 12) : [],
        notes: Array.isArray(ts.notes) ? ts.notes.slice(0, 12) : [],
      }
    }

    const restoreVid = (d: any): RefVideo | null => {
      if (!d || typeof d !== 'object') return null
      const audMeta = {
        hasAudio: typeof d.hasAudio === 'boolean' ? d.hasAudio : null,
        audioIncomplete: typeof d.audioIncomplete === 'boolean' ? d.audioIncomplete : null,
        audioDur: typeof d.audioDur === 'number' ? d.audioDur : null,
        audioLeadGap: typeof d.audioLeadGap === 'number' ? d.audioLeadGap : null,
        audioTailGap: typeof d.audioTailGap === 'number' ? d.audioTailGap : null,
      }
      if (d.source === 'video_id' && validateRemoteId(d.videoId).ok) {
        return {
          id: ++vidSeq,
          source: 'video_id',
          videoId: String(d.videoId).trim(),
          fileId: '',
          fileOrigin: '',
          url: '',
          file: null,
          blobUrl: null,
          ownsBlobUrl: false,
          name: d.name || String(d.videoId).trim(),
          size: 0,
          type: '',
          w: d.w || 0,
          h: d.h || 0,
          duration: typeof d.duration === 'number' ? d.duration : null,
          fps: typeof d.fps === 'number' ? d.fps : null,
          rotated: typeof d.rotated === 'boolean' ? d.rotated : null,
          rotDeg: typeof d.rotDeg === 'number' ? d.rotDeg : null,
          ...audMeta,
          thumbUrl: d.thumbUrl || null,
          uploading: false,
        }
      }
      if (d.source === 'file_id' && validateRemoteId(d.fileId).ok) {
        return {
          id: ++vidSeq,
          source: 'file_id',
          videoId: '',
          fileId: String(d.fileId).trim(),
          fileOrigin: d.fileOrigin || S.baseUrl,
          url: '',
          file: null,
          blobUrl: null,
          ownsBlobUrl: false,
          name: d.name || String(d.fileId).trim(),
          size: 0,
          type: '',
          w: d.w || 0,
          h: d.h || 0,
          duration: typeof d.duration === 'number' ? d.duration : null,
          fps: typeof d.fps === 'number' ? d.fps : null,
          rotated: typeof d.rotated === 'boolean' ? d.rotated : null,
          rotDeg: typeof d.rotDeg === 'number' ? d.rotDeg : null,
          ...audMeta,
          thumbUrl: d.thumbUrl || null,
          uploading: false,
        }
      }
      if (d.source === 'url') {
        const uv = inspectMediaUrl(d.url, 'video')
        if (!uv.ok) return null
        return {
          id: ++vidSeq,
          source: 'url',
          videoId: '',
          fileId: '',
          fileOrigin: '',
          url: uv.url,
          file: null,
          blobUrl: null,
          ownsBlobUrl: false,
          name: d.name || '外部影片連結',
          size: 0,
          type: '',
          w: d.w || 0,
          h: d.h || 0,
          duration: typeof d.duration === 'number' ? d.duration : null,
          fps: typeof d.fps === 'number' ? d.fps : null,
          rotated: typeof d.rotated === 'boolean' ? d.rotated : null,
          rotDeg: typeof d.rotDeg === 'number' ? d.rotDeg : null,
          ...audMeta,
          isMov: !!d.isMov,
          unverifiedUrl: !!uv.unverifiedUrl,
          thumbUrl: d.thumbUrl || null,
          uploading: false,
        }
      }
      return null
    }

    const restoreAud = (d: any): RefAudio | null => {
      if (!d || typeof d !== 'object') return null
      if (d.source === 'file_id' && validateRemoteId(d.fileId).ok) {
        return {
          id: ++audSeq,
          source: 'file_id',
          fileId: String(d.fileId).trim(),
          fileOrigin: d.fileOrigin || S.baseUrl,
          url: '',
          file: null,
          blobUrl: null,
          ownsBlobUrl: false,
          name: d.name || String(d.fileId).trim(),
          size: d.size || 0,
          type: d.type || '',
          duration: typeof d.duration === 'number' ? d.duration : null,
          uploading: false,
        }
      }
      if (d.source === 'url') {
        const uv = inspectMediaUrl(d.url, 'audio')
        if (!uv.ok) return null
        return {
          id: ++audSeq,
          source: 'url',
          fileId: '',
          fileOrigin: '',
          url: uv.url,
          file: null,
          blobUrl: null,
          ownsBlobUrl: false,
          name: d.name || '外部音訊連結',
          size: d.size || 0,
          type: d.type || '',
          unverifiedUrl: !!uv.unverifiedUrl,
          duration: typeof d.duration === 'number' ? d.duration : null,
          uploading: false,
        }
      }
      return null
    }

    const d = ls.j(K.draft)
    if (d && typeof d === 'object') {
      if (typeof d.prompt === 'string' && d.prompt.trim()) E.prompt.value = d.prompt
      if (d.ratio) S.ratio = getR(d.ratio).ratio
      if (d.duration) S.duration = Math.min(30, Math.max(4, parseInt(d.duration, 10) || 10))
      if (Array.isArray(d.videos)) S.videos = d.videos.map(restoreVid).filter((x: RefVideo | null): x is RefVideo => !!x).slice(0, MAX_VID)
      if (Array.isArray(d.audios)) S.audios = d.audios.map(restoreAud).filter((x: RefAudio | null): x is RefAudio => !!x).slice(0, MAX_AUD)
      if (d.prevVideo) S.prevVideo = restoreVid(d.prevVideo)
    }
  }

  function toast(
    msg: string,
    kind = '',
    o: { actionLabel?: string; onAction?: () => void; duration?: number } = {},
  ) {
    const safeMsg = redact(msg)
    while (E.toastStack.children.length >= 2) {
      let v = E.toastStack.firstElementChild as HTMLElement
      if (v.dataset.sticky === '1' && E.toastStack.children.length > 1) {
        v = E.toastStack.children[1] as HTMLElement
      }
      v.remove()
    }
    const el = D(
      { c: `tt b3 bd2 r2 if fa g8 s12 ${kind}`.trim(), d: o.onAction ? { sticky: '1' } : null },
      SP(null, safeMsg),
      o.actionLabel && o.onAction
        ? B('bxs ba f', o.actionLabel, () => {
            el.remove()
            o.onAction!()
          })
        : null,
      B('!toast-x r1 i2 if fa fj fs0', '×', () => el.remove(), { al: '關閉通知' }),
    )
    E.toastStack.append(el)
    if (kind === 'err') {
      E.srAlert.textContent = ''
      requestAnimationFrame(() => {
        E.srAlert.textContent = safeMsg
      })
    }
    setTimeout(() => el.remove(), o.duration || (kind === 'err' ? 4500 : o.onAction ? 6500 : 2800))
  }

  const askConfirm = (ti: string, bd: string, yes = '確認'): Promise<boolean> =>
    new Promise((r) => {
      cfRes = r
      E.confirmTitle.textContent = ti
      E.confirmBody.textContent = bd
      E.confirmYesBtn.textContent = yes
      openDlg(E.confirmModal, E.confirmYesBtn)
    })

  const finishConfirm = (v: boolean) => {
    const f = cfRes
    cfRes = null
    closeDlg(E.confirmModal)
    f?.(v)
  }

  const copyTxt = (txt: string, lbl?: string, done?: () => void) => {
    const ok = () => (done ? done() : toast(`已複製${lbl ? ' ' + lbl : ''}`, 'ok'))
    const fb = () => {
      const ta = h('textarea', { value: txt, s: { position: 'fixed', opacity: '0' } })
      document.body.append(ta)
      ta.select()
      try {
        document.execCommand('copy')
        ok()
      } catch {
        toast('複製失敗', 'err')
      }
      ta.remove()
    }
    navigator.clipboard?.writeText ? navigator.clipboard.writeText(txt).then(ok, fb) : fb()
  }

  const triggerDl = (b: Blob, nm: string) => {
    const u = URL.createObjectURL(b)
    const a = h('a', { href: u, download: nm })
    document.body.append(a)
    a.click()
    setTimeout(() => {
      a.remove()
      URL.revokeObjectURL(u)
    }, 4000)
  }

  const focList = (c: ParentNode) =>
    qa(
      'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])',
      c,
    ).filter((el) => el.offsetParent !== null || el === document.activeElement)

  function openDlg(el: HTMLElement, init?: HTMLElement | null) {
    if (dlg && dlg !== el) closeDlg(dlg, true)
    retFoc = document.activeElement
    dlg = el
    el.hidden = false
    E.appRoot.setAttribute('inert', '')
    E.appRoot.setAttribute('aria-hidden', 'true')
    try {
      ;(init || focList(el)[0])?.focus()
    } catch {}
  }

  function closeDlg(el: HTMLElement | null, skip?: boolean) {
    if (!el || el.hidden) return
    el.hidden = true
    if (el === E.authModal) {
      resetRev()
      if (pasteVerifyTimer) {
        clearTimeout(pasteVerifyTimer)
        pasteVerifyTimer = null
      }
    }
    if (el === E.lightboxModal) resetLbMedia()
    if (el === E.motionModal) {
      E.motionModal.classList.remove('cast-only')
      MT.castOnlyReturn = false
      if (E.mtPreviewVideo) {
        try {
          E.mtPreviewVideo.pause()
        } catch {}
      }
      if (E.mtAudioPreview) {
        try {
          E.mtAudioPreview.pause()
        } catch {}
      }
      if (E.mtFormVoicePreview) {
        try {
          E.mtFormVoicePreview.pause()
        } catch {}
      }
    }
    if (el === E.muxModal) {
      if (E.muxAudioPreview) {
        try {
          E.muxAudioPreview.pause()
          E.muxAudioPreview.removeAttribute('src')
          E.muxAudioPreview.load()
        } catch {}
      }
      if (!MUX.busy) {
        revokeMuxSources(false)
      }
    }
    if (el === E.consoleBackdrop) E.consoleBtn.setAttribute('aria-expanded', 'false')
    if (dlg === el) dlg = null
    if (!dlg) {
      E.appRoot.removeAttribute('inert')
      E.appRoot.removeAttribute('aria-hidden')
      if (!skip && retFoc && document.contains(retFoc)) {
        try {
          ;(retFoc as HTMLElement).focus()
        } catch {}
      }
      retFoc = null
    }
  }

  onGlobal(document, 'keydown', (ev) => {
    const e = ev as KeyboardEvent
    if (!dlg || e.key !== 'Tab') return
    const ls2 = focList(dlg)
    if (!ls2.length) {
      e.preventDefault()
      return
    }
    const a = ls2[0]!
    const z = ls2[ls2.length - 1]!
    if (e.shiftKey && (document.activeElement === a || !dlg.contains(document.activeElement))) {
      e.preventDefault()
      z.focus()
    } else if (!e.shiftKey && (document.activeElement === z || !dlg.contains(document.activeElement))) {
      e.preventDefault()
      a.focus()
    }
  })

  const syncHost = () => {
    const v = validateBaseUrl(S.baseUrl)
    const b = E.consoleHostBanner
    if (!v.ok) {
      b.hidden = false
      b.className = 'hbn danger'
      b.textContent = `網址無效：${v.reason}`
    } else if (v.isHttpLoopback) {
      b.hidden = false
      b.className = 'hbn danger'
      b.textContent = `非加密明文 HTTP 本機代理：${v.origin}`
    } else if (!v.isOfficial && !v.isBuiltinProxy) {
      b.hidden = false
      b.className = 'hbn'
      b.textContent = `自訂非官方代理：${v.origin}`
    } else {
      b.hidden = true
    }
  }

  const logOk = (l: LogEntry) =>
    (!S.logErrOnly || l.k === 'err')
    && (!E.logSearchInput.value.trim()
      || `${l.m} ${l.p}`.toLowerCase().includes(E.logSearchInput.value.trim().toLowerCase()))

  const logEl = (l: LogEntry) =>
    D(
      { c: `le bd0 r1 ${l.k}`, d: { lid: String(l.id) } },
      D(
        { c: 'lhd f g8' },
        SP({ c: 'i3 fs0 s11' }, l.t),
        SP(
          null,
          l.m.split(/(video_[A-Za-z0-9_-]+)/g).map((s) =>
            /^video_[A-Za-z0-9_-]+$/.test(s)
              ? B('!lvl fm', s, () => {
                  closeDlg(E.consoleBackdrop)
                  E.videoIdInput.value = s
                  setView('library')
                  fetchOne(false)
                })
              : s,
          ),
        ),
      ),
      l.p
        ? h(
            'details',
            { c: 'ldt', open: S.logExp || l.k === 'err' },
            h('summary', 'i2 s11', `回應內容 (${l.p.length} 字)`),
            h('pre', 'lpy s11', l.p),
          )
        : null,
    )

  const uLogMeta = () => {
    const n = S.logs.filter(logOk).length
    E.logCountMeta.textContent = `${n} 條${S.logTrunc ? '（已截斷舊紀錄）' : ''}`
    E.copyLogBtn.disabled = !n
  }

  function addLog(k: string, m: string, obj?: unknown) {
    let p = ''
    if (obj !== undefined) {
      try {
        p = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)
      } catch {
        p = String(obj)
      }
      p = redact(p).slice(0, MAX_LOG_PAY)
    }
    const en: LogEntry = {
      id: ++logSeq,
      t: new Date().toLocaleTimeString('zh-HK', { hour12: false }),
      k: k || 'info',
      m: redact(m),
      p,
    }
    S.logs.push(en)
    if (S.logs.length > MAX_LOGS) {
      const ev = S.logs.shift()
      S.logTrunc = true
      if (!E.consoleBackdrop.hidden && E.logBody.firstElementChild?.dataset.lid === String(ev?.id)) {
        E.logBody.firstElementChild.remove()
      }
    }
    if (en.k === 'err' && E.consoleBackdrop.hidden) {
      S.unreadErr = true
      E.consoleErrDot.hidden = false
    }
    if (E.consoleBackdrop.hidden) {
      S.logDirty = true
      return
    }
    if (logOk(en)) {
      const nr = E.logBody.scrollHeight - E.logBody.scrollTop - E.logBody.clientHeight < 60
      E.logBody.querySelector('.lem2')?.remove()
      E.logBody.append(logEl(en))
      if (nr) E.logBody.scrollTop = E.logBody.scrollHeight
    }
    uLogMeta()
  }

  const rLogs = (scr: boolean) => {
    S.logDirty = false
    const it = S.logs.filter(logOk)
    E.logBody.replaceChildren(
      ...(it.length ? it.map(logEl) : [D('lem2 tac i2', S.logErrOnly ? '（冇錯誤紀錄）' : '（未有符合嘅訊號紀錄）')]),
    )
    if (scr && it.length) E.logBody.scrollTop = E.logBody.scrollHeight
    uLogMeta()
  }

  const openConsole = () => {
    S.unreadErr = false
    E.consoleErrDot.hidden = true
    E.consoleBtn.setAttribute('aria-expanded', 'true')
    syncHost()
    if (S.logDirty || !E.logBody.children.length) rLogs(true)
    openDlg(E.consoleBackdrop, E.closeConsoleBtn)
  }

  async function api(
    path: string,
    o: {
      token?: string
      baseUrl?: string
      ack?: boolean
      method?: string
      body?: any
      formData?: FormData
      signal?: AbortSignal
      skipAuthSync?: boolean
    } = {},
  ): Promise<Response> {
    const tok = (o.token ?? S.token).trim()
    const v = validateBaseUrl(o.baseUrl ?? S.baseUrl)
    if (!v.ok) throw new Error(v.reason)
    if (v.requiresAck && !(o.ack ?? S.ack)) {
      throw new Error(`尚未確認傳送 API Key 到非官方／本機代理（${v.origin}），請打開連線設定確認。`)
    }
    const isForm = o.formData instanceof FormData
    const headers: Record<string, string> = {
      Authorization: `Bearer ${tok}`,
      ...(o.body && !isForm ? { 'Content-Type': 'application/json' } : {}),
    }
    const body = isForm ? o.formData : o.body ? JSON.stringify(o.body) : undefined
    const reqEpoch = authEpoch
    const isActiveCreds = !o.skipAuthSync && !!tok && tok === S.token.trim() && v.url === S.baseUrl
    try {
      const res = await fetch(v.url + path, {
        method: o.method || 'GET',
        headers,
        body,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        ...(o.signal ? { signal: o.signal } : {}),
      })
      if (isActiveCreds && reqEpoch === authEpoch && tok === S.token.trim() && v.url === S.baseUrl) {
        if (res.ok && !S.verified) {
          S.verified = true
          S.verifySig = `${tok}|${v.url}`
          if (S.remember) void persistVerifiedCache(tok, v.url, reqEpoch)
          uAuth()
        } else if (res.status === 401) {
          clearVerifiedCache()
          if (S.verified || S.verifySig === `${tok}|${v.url}`) {
            S.verified = false
            if (S.verifySig === `${tok}|${v.url}`) S.verifySig = null
            uAuth()
          }
        }
      }
      return res
    } catch (e: any) {
      if (e?.name === 'AbortError') throw e
      const corsTip = v.isOfficial
        ? '（提示：若瀏覽器阻擋直連 CORS，請喺連線設定勾選「使用內建同源代理 /api/meta/v1」）'
        : ''
      const er: any = new Error(`網絡錯誤或被瀏覽器擋住：${e?.message || e}${corsTip}`)
      er.network = true
      throw er
    }
  }

  const rJson = async (r: Response): Promise<any> => {
    const t = await r.text()
    try {
      return JSON.parse(t)
    } catch {
      return { _raw: redact(t).slice(0, 1200) }
    }
  }

  const fmtErr = (st: number, b: any): string => {
    const e = b?.error
    const p = [`HTTP ${st}`]
    if (e) {
      if (e.code) p.push(String(e.code))
      if (e.message) p.push(String(e.message))
      if (e.param) p.push(`欄位：${e.param}`)
    } else if (b?._raw) {
      p.push(String(b._raw).slice(0, 300))
    }
    if (st === 401) p.push('（API Key 無效或已過期）')
    if (st === 429) p.push('（請求過頻，請稍後再試）')
    if (st === 403 && e?.code === 'client_attestation_denied') {
      p.push(
        '（呢條係 Muse Code 訂閱 Key，Meta 限制只可喺官方 Muse Code 用戶端使用；請到 dev.meta.ai 建立 Pay-as-you-go API Key，或喺「✦ 神燈」的「推理大腦設定」改填獨立 PAYG Key／本機 Ollama。）',
      )
    }
    const mh = mediaErrHint(e?.code, e?.message)
    if (mh) p.push(mh)
    return redact(p.join(' · '))
  }

  const uploadMediaFile = async (
    item: RefVideo | RefAudio | null,
    signal: AbortSignal | undefined,
    bv: Extract<BaseUrlValidation, { ok: true }>,
  ): Promise<string | null> => {
    if (!item || item.source !== 'file') return item?.fileId || null
    if (item.fileId && item.fileOrigin === bv.url) return item.fileId
    if (!item.file) throw new Error(`找不到本機檔案：${item.name}（請重新選檔）`)
    const fd = new FormData()
    const isGenericMime = !item.file.type || item.file.type === 'application/octet-stream'
    const safeMime = item.type && item.type !== 'application/octet-stream' ? item.type : ''
    const uploadPayload = isGenericMime && safeMime ? new Blob([item.file], { type: safeMime }) : item.file
    fd.append('purpose', 'user_data')
    fd.append('file', uploadPayload, item.name)
    const tg = hTag(bv)
    addLog('req', `${tg}POST /files 上傳 ${item.name}`, {
      filename: item.name,
      bytes: item.size,
      type: item.type,
      purpose: 'user_data',
    })
    let r: Response
    try {
      r = await api('/files', { method: 'POST', formData: fd, signal })
    } catch (e: any) {
      if (e?.name === 'AbortError') throw e
      const hint =
        bv.isOfficial || bv.isBuiltinProxy
          ? ''
          : '（若使用自訂第三方代理，請確認白名單已開放 /v1/files，或改用內建代理 /api/meta/v1）'
      throw new Error(`上傳失敗：${e?.message || e}${hint}`)
    }
    const j = await rJson(r)
    addLog(r.ok ? 'ok' : 'err', `${tg}POST /files → HTTP ${r.status}`, j)
    if (!r.ok) {
      const hint =
        !bv.isOfficial && !bv.isBuiltinProxy && (r.status === 403 || r.status === 404)
          ? '（請檢查自訂代理白名單是否已包含 /v1/files，或改用內建代理 /api/meta/v1）'
          : ''
      throw new Error(`上傳檔案失敗（${item.name}）：${fmtErr(r.status, j)}${hint}`)
    }
    if (!j?.id) throw new Error(`上傳成功但回應缺少 file id（${item.name}）`)
    item.fileId = String(j.id)
    item.fileOrigin = bv.url
    saveDraft()
    return item.fileId
  }

  function dlBlob(id: string, sig?: AbortSignal): Promise<Blob> {
    if (sig?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
    let en = dlMap.get(id)
    if (!en) {
      const ctrl = new AbortController()
      const v = validateBaseUrl(S.baseUrl)
      const tg = v.ok ? hTag(v) : ''
      const promise = (async () => {
        try {
          const r = await api(`/videos/${encodeURIComponent(id)}/content`, { signal: ctrl.signal })
          addLog(
            r.ok ? 'ok' : 'err',
            `${tg}GET /videos/${id}/content → HTTP ${r.status} ${r.headers.get('content-type') || ''}`,
          )
          if (!r.ok) {
            const b = await rJson(r)
            addLog('err', `${tg}下載失敗回應`, b)
            throw new Error(`下載影片失敗：${fmtErr(r.status, b)}`)
          }
          return await r.blob()
        } finally {
          if (dlMap.get(id) === en) dlMap.delete(id)
        }
      })()
      en = { promise, ctrl, n: 0 }
      dlMap.set(id, en)
    }
    en.n++
    const current = en
    return new Promise((res, rej) => {
      let done = false
      const onA = () => {
        if (done) return
        done = true
        if (--current.n <= 0) {
          if (dlMap.get(id) === current) dlMap.delete(id)
          current.ctrl.abort()
        }
        rej(new DOMException('Aborted', 'AbortError'))
      }
      sig?.addEventListener('abort', onA, { once: true })
      current.promise.then(
        (b) => {
          sig?.removeEventListener('abort', onA)
          if (!done) {
            done = true
            current.n--
            res(b)
          }
        },
        (e) => {
          sig?.removeEventListener('abort', onA)
          if (!done) {
            done = true
            current.n--
            rej(e)
          }
        },
      )
    })
  }

  const resetRev = () => {
    if (revTimer) clearTimeout(revTimer)
    revTimer = null
    if (revGenieTimer) clearTimeout(revGenieTimer)
    revGenieTimer = null
    E.tokenInput.type = 'password'
    E.toggleTokenBtn.textContent = '顯示'
    if (E.authGenieKeyInput) E.authGenieKeyInput.type = 'password'
    if (E.toggleGenieTokenBtn) E.toggleGenieTokenBtn.textContent = '顯示'
  }

  const syncBW = () => {
    const v = validateBaseUrl(E.baseInput.value)
    if (E.useBuiltinProxyCheck) {
      E.useBuiltinProxyCheck.checked = v.ok && v.isBuiltinProxy
    }
    if (v.ok && v.requiresAck) {
      E.advBaseDetails.open = true
      E.customHostAckRow.hidden = false
      if (v.url !== S.lastUrl) {
        E.customHostAck.checked = false
        S.lastOrigin = v.origin
        S.lastUrl = v.url
      }
    } else {
      E.customHostAckRow.hidden = true
      if (v.ok) {
        S.lastOrigin = v.origin
        S.lastUrl = v.url
      }
    }
  }

  const showPing = (c: string, t: string) => {
    E.pingResult.hidden = false
    E.pingResult.className = `pr bd r1 ${c}`.trim()
    E.pingResult.textContent = redact(t)
  }

  function uAuth() {
    const t = S.token.trim()
    const gt = S.genieToken.trim()
    const hasDual = Boolean(t && gt && gt !== t)
    const v = validateBaseUrl(S.baseUrl)
    E.authBtn.className = 'ap b2 bd2 if fa g6 nw'
    E.authBtn.title = hasDual
      ? '影片 Key + ✦ 神燈 PAYG Key 分流使用（點擊管理連線設定）'
      : '設定 API Key 同連線位址'
    if (!t) {
      E.authLed.className = 'led'
      E.authText.textContent = '設定 API Key'
      E.authTextShort.textContent = 'Key'
      E.rollBtn.classList.add('nk')
      E.rollBtnLabel.textContent = '先設定 API Key'
    } else {
      E.rollBtn.classList.remove('nk')
      E.rollBtnLabel.textContent = '開拍生成影片'
      const tail = t.length > 4 ? t.slice(-4) : t
      const [c, ld, fl, sh] = !v.ok
        ? ['bad', 'err', '網址無效', '錯址']
        : v.isBuiltinProxy
          ? S.verified
            ? ['ready', 'ok', `${hasDual ? '雙 Key 就緒' : '代理就緒'} · …${tail}`, hasDual ? '雙Key' : '就緒']
            : !/^LLM_/.test(t)
              ? ['bad', 'am', '格式疑誤', '疑誤']
              : ['', '', hasDual ? '雙 Key · 未驗證' : '內建代理 · 未驗證', '未驗']
          : !v.isOfficial
            ? ['proxy', 'am', `${hasDual ? '雙 Key 代理' : '代理'} · ${v.host}`, '代理']
            : S.verified
              ? ['ready', 'ok', `${hasDual ? '雙 Key 就緒' : '已驗證'} · …${tail}`, hasDual ? '雙Key' : '就緒']
              : !/^LLM_/.test(t)
                ? ['bad', 'am', '格式疑誤', '疑誤']
                : ['', '', hasDual ? '雙 Key · 未驗證' : '已填 · 未驗證', '未驗']
      if (c) E.authBtn.classList.add(c)
      E.authLed.className = `led ${ld}`.trim()
      E.authText.textContent = fl
      E.authTextShort.textContent = sh
    }
    syncHost()
    rStby()
    uRoll()
  }

  const openAuth = () => {
    resetRev()
    S.verifySig = S.verified && S.token.trim() ? `${S.token.trim()}|${S.baseUrl}` : null
    const effGenieBase = S.genieBase.trim() || S.baseUrl
    S.genieVerifySig = S.genieVerified && S.genieToken.trim() ? `${S.genieToken.trim()}|${effGenieBase}` : null
    E.tokenInput.value = S.token
    E.authGenieKeyInput.value = S.genieToken
    E.rememberCheck.checked = S.remember
    E.baseInput.value = S.baseUrl || DEFAULT_BASE_URL
    E.customHostAck.checked = S.ack
    E.pingResult.hidden = true
    const v = validateBaseUrl(E.baseInput.value)
    S.lastOrigin = v.ok ? v.origin : ''
    S.lastUrl = v.ok ? v.url : ''
    E.useBuiltinProxyCheck.checked = v.ok && v.isBuiltinProxy
    E.advBaseDetails.open = !(v.ok && (v.isOfficial || v.isBuiltinProxy))
    E.customHostAckRow.hidden = !(v.ok && v.requiresAck)
    openDlg(E.authModal, E.tokenInput)
  }

  const saveAuthM = () => {
    const v = validateBaseUrl(E.baseInput.value)
    if (!v.ok) {
      showPing('err', v.reason)
      E.advBaseDetails.open = true
      return
    }
    if (v.requiresAck && !E.customHostAck.checked) {
      showPing('warn', '用非官方／本機代理前，請先勾選確認風險。')
      E.advBaseDetails.open = true
      return
    }
    authEpoch += 1
    try {
      verifyCtrl?.abort()
    } catch {}
    verifyCtrl = null
    const tk = E.tokenInput.value.trim()
    const gtk = E.authGenieKeyInput.value.trim()
    const effGenieBase = S.genieBase.trim() || v.url
    const urlChanged = v.url !== S.baseUrl
    S.verified = !!tk && S.verifySig === `${tk}|${v.url}`
    S.genieVerified = !!gtk && S.genieVerifySig === `${gtk}|${effGenieBase}`
    S.token = tk
    S.genieToken = gtk
    E.genieKeyInput.value = gtk
    S.remember = E.rememberCheck.checked
    S.baseUrl = v.url
    S.ack = v.requiresAck ? E.customHostAck.checked : true
    const sv2 = saveAuth()
    uAuth()
    if (urlChanged) {
      rVids()
      rAuds()
      rPrev()
    }
    closeDlg(E.authModal)
    const hasDual = Boolean(S.token && S.genieToken && S.genieToken !== S.token)
    toast(
      !sv2.ok
        ? `已套用，但未能寫入瀏覽器儲存：${sv2.w.join('；')}`
        : !S.token
          ? '已清除 API Key'
          : !S.verified
            ? '已套用 API Key（未驗證連線）'
            : hasDual
              ? '雙 Key API 設定已儲存（影片＋神燈分流）'
              : 'API 設定已儲存',
      !sv2.ok || (S.token && !S.verified) ? 'warn' : S.token ? 'ok' : '',
    )
  }

  async function testConn() {
    if (E.testConnBtn.getAttribute('aria-busy') === 'true') return
    const tk = E.tokenInput.value.trim()
    const gtk = E.authGenieKeyInput.value.trim()
    const v = validateBaseUrl(E.baseInput.value)
    if (!tk) {
      showPing('err', '請先輸入影片生成 API Key。')
      E.tokenInput.focus()
      return
    }
    if (!v.ok) {
      showPing('err', v.reason)
      return
    }
    if (v.requiresAck && !E.customHostAck.checked) {
      showPing('warn', '請先勾選確認風險。')
      E.advBaseDetails.open = true
      return
    }
    const testDual = Boolean(gtk && gtk !== tk)
    const gBaseRaw = S.genieBase.trim() || v.url
    const gv = testDual ? validateBaseUrl(gBaseRaw) : null

    E.testConnBtn.setAttribute('aria-busy', 'true')
    E.testConnBtn.textContent = '驗證中…'
    showPing(
      '',
      testDual
        ? `正在驗證影片 Key 與神燈推理 PAYG Key（${v.isBuiltinProxy ? '/api/meta/v1' : v.origin}）…`
        : `正在連線 ${v.isBuiltinProxy ? '/api/meta/v1 → api.meta.ai' : v.origin} …`,
    )
    const testEpoch = authEpoch

    let vidOk = false
    let vidStatus = 0
    let vidMs = 0
    let vidCnt = 0
    let vidErr = ''

    const t0 = performance.now()
    try {
      const r = await api('/videos?limit=1', {
        token: tk,
        baseUrl: v.url,
        ack: E.customHostAck.checked,
        skipAuthSync: true,
      })
      vidMs = Math.round(performance.now() - t0)
      vidStatus = r.status
      const b = await rJson(r)
      addLog(r.ok ? 'ok' : 'err', `${hTag(v)}驗證影片 Key GET /videos?limit=1 → HTTP ${r.status} (${vidMs}ms)`, b)
      if (!r.ok) {
        if (r.status === 401 && testEpoch === authEpoch && tk === S.token.trim() && v.url === S.baseUrl) {
          S.verified = false
          S.verifySig = null
          clearVerifiedCache()
          uAuth()
        }
        vidErr = fmtErr(r.status, b)
      } else {
        vidOk = true
        vidCnt = Array.isArray(b?.data) ? b.data.length : 0
        S.verifySig = `${tk}|${v.url}`
      }
    } catch (e: any) {
      S.verifySig = null
      vidErr = e?.message || String(e)
    }

    let genieOk = false
    let genieStatus = 0
    let genieMs = 0
    let genieCnt = 0
    let genieErr = ''

    if (testDual) {
      if (!gv || !gv.ok) {
        S.genieVerifySig = null
        genieErr = gv && !gv.ok ? gv.reason : '推理大腦網址無效'
      } else {
        const gAck =
          !gv.requiresAck
          || (gv.url === v.url && E.customHostAck.checked)
          || S.genieAckOrigin === gv.origin
        const t1 = performance.now()
        try {
          const r2 = await api('/models', {
            token: gtk,
            baseUrl: gv.url,
            ack: gAck,
            skipAuthSync: true,
          })
          genieMs = Math.round(performance.now() - t1)
          genieStatus = r2.status
          const b2 = await rJson(r2)
          addLog(r2.ok ? 'ok' : 'err', `${hTag(gv)}驗證神燈 PAYG Key GET /models → HTTP ${r2.status} (${genieMs}ms)`, {
            count: Array.isArray(b2?.data) ? b2.data.length : 0,
            ...(r2.ok ? {} : { error: b2?.error }),
          })
          if (!r2.ok) {
            S.genieVerifySig = null
            if (r2.status === 401 && testEpoch === authEpoch && gtk === S.genieToken.trim()) {
              S.genieVerified = false
            }
            genieErr = fmtErr(r2.status, b2)
          } else {
            genieOk = true
            genieCnt = Array.isArray(b2?.data) ? b2.data.length : 0
            S.genieVerifySig = `${gtk}|${gv.url}`
          }
        } catch (e: any) {
          S.genieVerifySig = null
          genieErr = e?.message || String(e)
        }
      }
    }

    try {
      const matchesActive =
        testEpoch === authEpoch
        && tk === S.token.trim()
        && v.url === S.baseUrl
        && (!v.requiresAck || S.ack)
      const matchesActiveGenie =
        testEpoch === authEpoch
        && gtk === S.genieToken.trim()
      if (vidOk && matchesActive) {
        S.verified = true
        if (S.remember) void persistVerifiedCache(tk, v.url, testEpoch)
      }
      if (testDual && genieOk && matchesActiveGenie) {
        S.genieVerified = true
      }
      if (matchesActive || matchesActiveGenie) {
        uAuth()
      }

      const unsavedChanges =
        !matchesActive
        || !matchesActiveGenie
        || E.rememberCheck.checked !== S.remember
      const tailNote = unsavedChanges ? '請撳「儲存並關閉」生效' : '已同步為就緒狀態'

      if (!testDual) {
        if (!vidOk) {
          showPing('err', `驗證失敗：${vidErr}`)
        } else {
          showPing(
            v.isOfficial || v.isBuiltinProxy ? 'ok' : 'warn',
            v.isBuiltinProxy
              ? `內建同源代理連線成功（/api/meta/v1 → api.meta.ai）· HTTP ${vidStatus} · ${vidMs} ms（${vidCnt} 筆）· ${tailNote}`
              : v.isOfficial
                ? `官方連線成功 · HTTP ${vidStatus} · ${vidMs} ms（${vidCnt} 筆）· ${tailNote}`
                : `${v.isHttpLoopback ? '非加密本機代理連線' : '自訂第三方代理連線'}（${v.origin}）· HTTP ${vidStatus} · ${vidMs} ms · ${tailNote}`,
          )
        }
      } else {
        const vidPart = vidOk
          ? `影片 Key ✓ (HTTP ${vidStatus} · ${vidMs}ms)`
          : `影片 Key 失敗（${vidErr}）`
        const geniePart = genieOk
          ? `✦ 神燈推理 PAYG Key ✓ (HTTP ${genieStatus} · ${genieMs}ms · ${genieCnt} 模型)`
          : `✦ 神燈推理 PAYG Key 失敗（${genieErr}）`
        const cls = vidOk && genieOk
          ? (v.isOfficial || v.isBuiltinProxy ? 'ok' : 'warn')
          : vidOk
            ? 'warn'
            : 'err'
        showPing(cls, `${vidPart}｜${geniePart}${vidOk || genieOk ? ` · ${tailNote}` : ''}`)
      }
    } finally {
      E.testConnBtn.removeAttribute('aria-busy')
      E.testConnBtn.textContent = '驗證連線'
    }
  }

  async function autoVerifyAuth() {
    const tk = S.token.trim()
    if (!tk) return
    const v = validateBaseUrl(S.baseUrl)
    if (!v.ok || v.requiresAck) return
    const baseUrl = v.url
    const sig = `${tk}|${baseUrl}`
    const epoch = authEpoch

    const cached = ls.j(K.verified)
    if (
      cached
      && typeof cached === 'object'
      && typeof cached.hash === 'string'
      && cached.baseUrl === baseUrl
      && typeof cached.ts === 'number'
      && Date.now() - cached.ts >= 0
      && Date.now() - cached.ts <= VERIFIED_TTL_MS
    ) {
      const expectedHash = await computeVerifyHash(tk, baseUrl)
      if (epoch !== authEpoch || S.token.trim() !== tk || S.baseUrl !== baseUrl) return
      if (cached.hash === expectedHash) {
        S.verified = true
        S.verifySig = sig
        uAuth()
      }
    }

    try {
      verifyCtrl?.abort()
    } catch {}
    const ctrl = new AbortController()
    verifyCtrl = ctrl
    const t0 = performance.now()
    try {
      const r = await api('/videos?limit=1', {
        token: tk,
        baseUrl,
        ack: true,
        signal: ctrl.signal,
        skipAuthSync: true,
      })
      if (ctrl.signal.aborted || epoch !== authEpoch || S.token.trim() !== tk || S.baseUrl !== baseUrl) return
      const ms = Math.round(performance.now() - t0)
      const b = await rJson(r)
      if (ctrl.signal.aborted || epoch !== authEpoch || S.token.trim() !== tk || S.baseUrl !== baseUrl) return
      addLog(
        r.ok ? 'ok' : r.status === 401 ? 'err' : 'poll',
        `${hTag(v)}自動驗證 GET /videos?limit=1 → HTTP ${r.status} (${ms}ms)`,
        r.ok ? { count: Array.isArray(b?.data) ? b.data.length : 0 } : b,
      )
      if (r.ok) {
        S.verified = true
        S.verifySig = sig
        if (S.remember) void persistVerifiedCache(tk, baseUrl, epoch)
        uAuth()
      } else if (r.status === 401) {
        S.verified = false
        S.verifySig = null
        clearVerifiedCache()
        uAuth()
        toast('已儲存的 API Key 無效或已過期，請重新設定', 'warn')
      }
    } catch (e: any) {
      if (ctrl.signal.aborted || e?.name === 'AbortError') return
      if (epoch !== authEpoch || S.token.trim() !== tk || S.baseUrl !== baseUrl) return
      addLog('poll', `${hTag(v)}自動驗證暫時未能連線（保留快取狀態）：${e?.message || e}`)
    } finally {
      if (verifyCtrl === ctrl) verifyCtrl = null
    }
  }

  function setView(vw: 'studio' | 'library') {
    S.view = vw
    const isS = vw === 'studio'
    E.viewStudio.hidden = !isS
    E.viewLibrary.hidden = isS
    E.appRoot?.classList.toggle('library-open', !isS)
    E.railLibraryExpandBtn?.setAttribute('aria-expanded', String(!isS))
    E.toastStack.classList.toggle('in-library', !isS)
    if (isS) {
      const t = actT()
      const cmpActive = typeof CMP !== 'undefined' && CMP.open
      E.toastStack.classList.toggle('player-active', !cmpActive && !!(t?.status === 'completed' && t.blobUrl))
      schedLay()
    } else {
      if (railsNarrow && narrowRailOpen !== null) closeNarrowRails()
      E.toastStack.classList.remove('player-active')
      pauseQ()
      stopAmb()
      if (typeof pauseComparePreviews === 'function') pauseComparePreviews()
      if (typeof rLibSession === 'function') rLibSession()
      rLib()
      if (S.token.trim() && !S.libLoaded && !S.libBusy) {
        const v = validateBaseUrl(S.baseUrl)
        if (v.ok && (!v.requiresAck || S.ack)) fetchLib(true)
      }
    }
  }

  const schedLay = () => {
    if (!layoutRaf) {
      layoutRaf = requestAnimationFrame(() => {
        layoutRaf = 0
        layoutStage()
      })
    }
  }

  const fitG = () => {
    const v = E.playerVideo as HTMLVideoElement
    const t = actT()
    if (!t || t.status !== 'completed' || !v.videoWidth || !v.videoHeight) {
      Object.assign(E.guidesLayer.style, { inset: '0', left: '0', top: '0', width: '100%', height: '100%' })
      return
    }
    const fw = E.stageFrame.clientWidth || 1
    const fh = E.stageFrame.clientHeight || 1
    const fa = fw / fh
    const va = v.videoWidth / v.videoHeight
    const [w, hh] = va > fa ? [fw, fw / va] : [fh * va, fh]
    Object.assign(E.guidesLayer.style, {
      left: `${Math.round((fw - w) / 2)}px`,
      top: `${Math.round((fh - hh) / 2)}px`,
      width: `${Math.round(w)}px`,
      height: `${Math.round(hh)}px`,
    })
  }

  const getStandbyMediaAspects = (): number[] => {
    const ars: number[] = []
    const clampAr = (w: number, h: number) =>
      w > 0 && h > 0 ? Math.max(0.42, Math.min(2.4, w / h)) : 4 / 3
    for (const im of S.images) ars.push(clampAr(im.w, im.h))
    for (const vd of S.videos) ars.push(clampAr(vd.w, vd.h))
    for (let i = 0; i < S.audios.length; i += 1) ars.push(4 / 3)
    if (S.prevVideo) ars.push(clampAr(S.prevVideo.w, S.prevVideo.h))
    return ars.slice(0, 8)
  }

  const layoutStage = () => {
    if (S.view !== 'studio') return
    if (typeof CMP !== 'undefined' && CMP.open) return
    const vw = E.stageViewport.clientWidth
    const vh = E.stageViewport.clientHeight
    if (vw <= 0) return
    const ro = getR(curR())
    const mob = window.innerWidth <= 1039
    const padX = mob ? 12 : 24
    const padY = mob ? 8 : 14
    const maxW = Math.max(160, vw - padX)
    const inMonitor = !E.modeMonitor.hidden
    const inStandby = !E.modeStandby.hidden
    const inPlayer = !E.modePlayer.hidden

    let ar = ro.w / ro.h
    if (inPlayer) {
      const pv = E.playerVideo as HTMLVideoElement | undefined
      const t = actT()
      if (pv?.videoWidth && pv.videoHeight) {
        ar = pv.videoWidth / pv.videoHeight
      } else if (t?.actualW && t.actualH) {
        ar = t.actualW / t.actualH
      }
    }

    const topH = (E.appRoot?.querySelector('header.top') as HTMLElement | null)?.offsetHeight || 44
    const shdH = (E.appRoot?.querySelector('.shd') as HTMLElement | null)?.offsetHeight || 38
    const pbH = !E.playerBar.hidden ? E.playerBar.offsetHeight || 0 : 0
    const dirDockH = !S.proMode && E.directorDock && !E.directorDock.hidden ? E.directorDock.offsetHeight || 0 : 0
    const availViewportH = Math.max(140, window.innerHeight - topH - shdH - pbH - dirDockH - padY)
    const mh =
      mob && S.proMode
        ? Math.max(
            180,
            Math.min(
              vh > 140 ? vh - padY : 440,
              Math.round(window.innerHeight * (inPlayer ? 0.42 : inMonitor ? 0.46 : 0.36)),
            ),
          )
        : !S.proMode
          ? vh > 120
            ? Math.max(140, Math.min(vh - padY, availViewportH))
            : availViewportH
          : vh > 140
            ? Math.max(160, vh - padY)
            : availViewportH

    let w = maxW
    let hh = w / ar
    if (hh > mh) {
      hh = mh
      w = hh * ar
    }

    let hasMediaAttr = false
    let orientAttr: 'portrait' | 'landscape' | 'square' = ar < 0.9 ? 'portrait' : ar > 1.1 ? 'landscape' : 'square'
    let mediaLayoutAttr = 'empty'

    if (inMonitor) {
      // Spacious cinema monitor card: never crush 9:16 generating/failed state into a narrow strip
      const targetMonW = mob
        ? Math.min(maxW, 440)
        : Math.min(maxW, Math.max(460, Math.min(720, Math.round(maxW * 0.72))))
      const targetMonH = mob
        ? Math.min(mh, Math.max(320, Math.min(460, Math.round(mh * 0.8))))
        : Math.min(mh, Math.max(360, Math.min(540, Math.round(mh * 0.84))))
      w = Math.min(maxW, Math.max(w, targetMonW))
      hh = Math.min(mh, targetMonH)
      mediaLayoutAttr = 'monitor'
    } else if (!S.proMode && inStandby) {
      const ars = getStandbyMediaAspects()
      hasMediaAttr = ars.length > 0
      if (!ars.length) {
        w = Math.min(maxW, mob ? Math.min(maxW, 640) : Math.max(460, Math.min(1080, Math.round(maxW * 0.88))))
        hh = Math.min(mh, mob ? Math.max(240, Math.min(420, Math.round(mh * 0.78))) : Math.max(280, Math.min(520, Math.round(mh * 0.82))))
        orientAttr = 'landscape'
        mediaLayoutAttr = 'empty'
      } else if (ars.length === 1 && ars[0]! < 0.9) {
        // Single 9:16 / portrait preview: fill full stage height cleanly with minimal side breathing room
        const itemAr = ars[0]!
        hh = mh
        const innerH = Math.max(120, hh - 24)
        w = Math.min(maxW, Math.max(200, Math.round(innerH * itemAr + 24)))
        orientAttr = 'portrait'
        mediaLayoutAttr = 'single-portrait'
      } else if (ars.length === 2 && ars[0]! < 0.9 && ars[1]! < 0.9) {
        // Drive mode dual 9:16 portraits: centered tight pair filling available stage height
        const gap = mob ? 10 : 12
        const framePad = 24
        const sumAr = ars[0]! + ars[1]!
        const innerH = Math.max(120, mh - 24)
        const desiredW = Math.round(innerH * sumAr + gap + framePad)
        if (desiredW <= maxW) {
          w = Math.max(280, desiredW)
          hh = mh
        } else {
          w = maxW
          const availInnerW = Math.max(140, maxW - gap - framePad)
          hh = Math.min(mh, Math.max(180, Math.round(availInnerW / sumAr + 24)))
        }
        orientAttr = 'portrait'
        mediaLayoutAttr = 'dual-portrait'
      } else {
        // General mounted media (landscape or 3+ items): use full available stage height cleanly
        hh = mh
        if (ars.length === 1) {
          const itemAr = ars[0]!
          const innerH = Math.max(120, hh - 24)
          w = Math.min(maxW, Math.max(280, Math.round(innerH * itemAr + 24)))
          orientAttr = itemAr > 1.1 ? 'landscape' : 'square'
        } else {
          w = Math.min(maxW, mob ? maxW : Math.max(520, Math.min(1160, Math.round(maxW * 0.92))))
          orientAttr = 'landscape'
        }
        mediaLayoutAttr = 'media'
      }
    } else if (inPlayer) {
      hasMediaAttr = true
      mediaLayoutAttr = ar < 0.9 ? 'player-portrait' : 'player-landscape'
    }

    w = Math.max(120, Math.min(maxW, w))
    hh = Math.max(120, Math.min(mh, hh))
    if (inPlayer) {
      if (w / hh > ar + 0.01) w = hh * ar
      else if (hh * ar > maxW + 0.5) hh = maxW / ar
    }

    E.stageFrame.style.width = `${Math.round(w)}px`
    E.stageFrame.style.height = `${Math.round(hh)}px`
    E.stageFrame.dataset.hasMedia = String(hasMediaAttr)
    E.stageFrame.dataset.orient = orientAttr
    E.stageFrame.dataset.mediaLayout = mediaLayoutAttr
    E.stageFrame.classList.toggle('icp', !inMonitor && hh < 210)
    E.toastStack.classList.toggle('sp', S.proMode && ar < 0.9)
    fitG()
  }

  const isLeftRailCollapsed = () => (railsNarrow ? narrowRailOpen !== 'left' : S.railLeftCollapsed)
  const isRightRailCollapsed = () => (railsNarrow ? narrowRailOpen !== 'right' : S.railRightCollapsed)

  const syncRails = () => {
    if (!E.appRoot) return
    const narrow = typeof window !== 'undefined' ? window.innerWidth < RAIL_BP : false
    if (narrow !== railsNarrow) {
      railsNarrow = narrow
      narrowRailOpen = null
    }
    const dirMode = !S.proMode
    const lCol = dirMode ? isLeftRailCollapsed() : false
    const rCol = dirMode ? isRightRailCollapsed() : true
    E.appRoot.classList.toggle('rails-narrow', railsNarrow)
    E.appRoot.classList.toggle('rail-l-collapsed', dirMode && lCol)
    E.appRoot.classList.toggle('rail-r-collapsed', dirMode && rCol)
    if (E.leftRailToggleBtn) {
      E.leftRailToggleBtn.setAttribute('aria-expanded', String(!lCol))
      E.leftRailToggleBtn.classList.toggle('active', !lCol)
    }
    if (E.rightRailToggleBtn) {
      E.rightRailToggleBtn.setAttribute('aria-expanded', String(!rCol))
      E.rightRailToggleBtn.classList.toggle('active', !rCol)
    }
    if (E.filmstripDock) {
      const hideL = dirMode && lCol
      E.filmstripDock.setAttribute('aria-hidden', String(hideL))
      ;(E.filmstripDock as any).inert = hideL
    }
    if (E.rightRail) {
      const hideR = !dirMode || rCol
      E.rightRail.setAttribute('aria-hidden', String(hideR))
      ;(E.rightRail as any).inert = hideR
    }
    if (E.railBackdrop) {
      E.railBackdrop.hidden = !(dirMode && railsNarrow && narrowRailOpen !== null)
    }
    schedLay()
  }

  const toggleLeftRail = (forceOpen?: boolean) => {
    if (S.proMode) return
    if (railsNarrow) {
      const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : narrowRailOpen !== 'left'
      narrowRailOpen = nextOpen ? 'left' : null
    } else {
      S.railLeftCollapsed = typeof forceOpen === 'boolean' ? !forceOpen : !S.railLeftCollapsed
      savePrefs()
    }
    syncRails()
  }

  const toggleRightRail = (forceOpen?: boolean) => {
    if (S.proMode) return
    if (railsNarrow) {
      const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : narrowRailOpen !== 'right'
      narrowRailOpen = nextOpen ? 'right' : null
    } else {
      S.railRightCollapsed = typeof forceOpen === 'boolean' ? !forceOpen : !S.railRightCollapsed
      savePrefs()
    }
    syncRails()
  }

  const closeNarrowRails = () => {
    if (railsNarrow && narrowRailOpen !== null) {
      narrowRailOpen = null
      syncRails()
    }
  }

  let ambCtx: CanvasRenderingContext2D | null = null
  const drawAmb = () => {
    if (
      !S.ambient
      || redMotion
      || S.view !== 'studio'
      || document.hidden
      || E.playerVideo.readyState < 2
      || !E.playerVideo.videoWidth
    ) {
      return
    }
    try {
      ambCtx?.drawImage(E.playerVideo, 0, 0, 24, 14)
      E.ambientCanvas.classList.add('on')
    } catch {}
  }

  const startAmb = () => {
    if (S.ambient && !redMotion && !ambTimer && !document.hidden) {
      drawAmb()
      ambTimer = setInterval(drawAmb, 240)
    }
  }
  const stopAmb = () => {
    if (ambTimer) clearInterval(ambTimer)
    ambTimer = null
  }
  const clearAmb = () => {
    stopAmb()
    E.ambientCanvas.classList.remove('on')
    try {
      ambCtx?.clearRect(0, 0, 24, 14)
    } catch {}
  }

  const syncG = () => {
    ;(
      [
        ['thirds', E.guideThirdsBtn, E.guideThirds],
        ['safe', E.guideSafeBtn, E.guideSafe],
        ['social', E.guideSocialBtn, E.guideSocial],
      ] as const
    ).forEach(([k, b, g]) => {
      setP(b, S.guides[k])
      g.classList.toggle('goff', !S.guides[k])
    })
    E.socialLabels.hidden = !S.guides.social
    E.socialRatioWarn.hidden = !(S.guides.social && curR() !== '9:16')
    setP(E.guideCrossBtn, S.guides.cross)
    E.guideCross.hidden = !S.guides.cross || !E.modeMonitor.hidden
    setP(E.ambientBtn, S.ambient)
  }

  const syncUndo = () => {
    const n = S.undo.length
    E.undoBtn.disabled = !n
    E.undoBtn.textContent = n ? `↶ 復原 (${n})` : '↶ 復原'
  }

  const revokeUndoEntry = (u?: UndoEntry | null) => {
    if (!u) return
    ;(u.videos || []).forEach(maybeRevokeBlob)
    ;(u.audios || []).forEach(maybeRevokeBlob)
    if (u.prevVideo) maybeRevokeBlob(u.prevVideo)
  }

  const pushUndo = (lbl: string) => {
    const b = totB()
    const imgs = b <= UNDO_B ? S.images.slice() : null
    S.undo.push({
      id: ++undoSeq,
      lbl,
      prompt: E.prompt.value,
      ratio: S.ratio,
      duration: S.duration,
      images: imgs,
      b: imgs ? b : 0,
      videos: S.videos.map((v) => ({ ...v, uploading: false })),
      audios: S.audios.map((a) => ({ ...a, uploading: false })),
      prevVideo: S.prevVideo ? { ...S.prevVideo, uploading: false } : null,
    })
    while (S.undo.length > 1 && (S.undo.length > 20 || S.undo.reduce((s, u) => s + u.b, 0) > UNDO_B)) {
      revokeUndoEntry(S.undo.shift())
    }
    syncUndo()
  }

  const restoreUndo = () => {
    const s = S.undo.pop()
    if (!s) return
    qa('[data-sticky="1"]', E.toastStack).forEach((n) => n.remove())
    const oldV = S.videos.slice()
    const oldA = S.audios.slice()
    const oldP = S.prevVideo
    E.prompt.value = s.prompt
    if (s.images) S.images = s.images.slice()
    S.videos = (s.videos || []).map((v) => ({ ...v, uploading: false }))
    S.audios = (s.audios || []).map((a) => ({ ...a, uploading: false }))
    S.prevVideo = s.prevVideo ? { ...s.prevVideo, uploading: false } : null
    oldV.forEach(maybeRevokeBlob)
    oldA.forEach(maybeRevokeBlob)
    if (oldP) maybeRevokeBlob(oldP)
    setRatio(s.ratio, true)
    setDur(s.duration, true)
    syncAllMedia()
    onPrIn()
    syncUndo()
    toast(
      s.images ? `已復原：${s.lbl}` : `已復原：${s.lbl}（參考圖超 60 MB 預算，僅復原劇本、影音與規格）`,
      s.images ? 'ok' : 'warn',
    )
  }

  const remapTags = (t: string, prefix: 'Image' | 'Video' | 'Audio', fn: (n: number) => number | string) => {
    let ch = 0
    const re = new RegExp(`@${prefix}(\\d+)`, 'g')
    const text = String(t || '').replace(re, (m, d) => {
      const r = fn(+d)
      if (typeof r === 'string') {
        if (r !== m) ch += 1
        return r
      }
      if (typeof r === 'number' && r !== +d) {
        ch += 1
        return `@${prefix}${r}`
      }
      return m
    })
    return { text, ch }
  }

  const tagNodes = (
    txt: string,
    cMap: { img: string; vid: string; aud: string; bad: string },
    tag: 'span' | 'mark' = 'span',
  ) =>
    String(txt || '')
      .split(TAG_SPLIT)
      .map((p) => {
        if (DEL_RE.test(p)) return h(tag, cMap.bad, p)
        const m = p.match(/^@(Image|Video|Audio)(\d+)$/)
        if (!m) return p
        const n = Number(m[2])
        if (m[1] === 'Image') return h(tag, n >= 1 && n <= S.images.length ? cMap.img : cMap.bad, p)
        if (m[1] === 'Video') return h(tag, n >= 1 && n <= S.videos.length ? cMap.vid : cMap.bad, p)
        return h(tag, n >= 1 && n <= S.audios.length ? cMap.aud : cMap.bad, p)
      })

  const extTags = (txt: string) => {
    const sn = new Set<string>()
    const out: Array<{ tg: string; kind: string; n: number; br: boolean }> = []
    const push = (tg: string, kind: string, n: number, br: boolean) => {
      if (!sn.has(tg)) {
        sn.add(tg)
        out.push({ tg, kind, n, br })
      }
    }
    const s = String(txt || '')
    ;(s.match(new RegExp(DEL_RE.source, 'g')) || []).forEach((t) => push(t, 'del', -1, true))
    const re = /@(Image|Video|Audio)(\d+)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(s)) !== null) push(m[0], m[1]!.toLowerCase(), Number(m[2]), false)
    return out
  }

  const readDU = (f: File): Promise<string> =>
    new Promise((r, j) => {
      const fr = new FileReader()
      fr.onload = () => r(String(fr.result))
      fr.onerror = () => j(new Error(`讀取失敗：${f.name}`))
      fr.readAsDataURL(f)
    })

  const mkThumb = (u: string): Promise<{ w: number; h: number; thumbUrl: string | null }> =>
    new Promise((res) => {
      const im = new Image()
      im.onload = () => {
        const w = im.naturalWidth || 0
        const hh = im.naturalHeight || 0
        let tu: string | null = null
        if (w > 0 && hh > 0) {
          try {
            const sc = Math.min(1, 280 / Math.max(w, hh))
            const c = h('canvas', { width: Math.max(1, Math.round(w * sc)), height: Math.max(1, Math.round(hh * sc)) })
            c.getContext('2d')?.drawImage(im, 0, 0, c.width, c.height)
            tu = c.toDataURL('image/jpeg', 0.78)
          } catch {}
        }
        res({ w, h: hh, thumbUrl: tu })
      }
      im.onerror = () => res({ w: 0, h: 0, thumbUrl: null })
      im.src = u
    })

  const syncRef = () => {
    rRefs()
    syncRefTabs()
    rTagBar()
    rHl()
    rStby()
    uRoll()
    if (typeof rDirectorCanvas === 'function') rDirectorCanvas()
    saveDraft()
  }

  const isHashFilename = (raw: string): boolean => {
    const stem = String(raw || '')
      .replace(/\.[^./\\]+$/, '')
      .replace(/(?:_muted|_24fps|_cfr|_720p|_audio|_bgm|_extracted|-muxed)+$/gi, '')
      .trim()
    if (!stem) return true
    if (/[0-9a-f]{12,}/i.test(stem)) return true
    if (/^[0-9a-f_-]{10,}$/i.test(stem)) return true
    if (stem.length > 20) {
      const hexOrDigit = (stem.match(/[0-9a-f]/gi) || []).length
      if (hexOrDigit / stem.length >= 0.72) return true
    }
    return false
  }

  const prettyClipLabel = (
    rawName: string,
    ratio?: string | null,
    dur?: number | null,
    fallback = '動作影片',
  ): string => {
    const stem = String(rawName || '')
      .replace(/\.[^./\\]+$/, '')
      .replace(/(?:_muted|_24fps|_cfr|_720p)+$/gi, '')
      .trim()
    const base = isHashFilename(rawName)
      ? fallback
      : stem.length > 18
        ? `${stem.slice(0, 17)}…`
        : stem
    const meta = [ratio || '', dur ? `${Math.round(dur)}s` : ''].filter(Boolean).join(' · ')
    return meta ? `${base} · ${meta}` : base
  }

  const prettyAudioLabel = (rawName: string, dur?: number | null, fallback = '原片 BGM'): string => {
    const stem = String(rawName || '')
      .replace(/\.[^./\\]+$/, '')
      .replace(/(?:_audio|_bgm|_extracted)+$/gi, '')
      .trim()
    const base = isHashFilename(rawName)
      ? fallback
      : stem.length > 18
        ? `${stem.slice(0, 17)}…`
        : stem
    return dur ? `${base} · ${Math.round(dur)}s` : base
  }

  const uAutoMuxPill = () => {
    if (!E.autoMuxPill) return
    const spec = S.pendingAutoMux
    E.autoMuxPill.hidden = !spec
    if (spec) {
      const pretty = prettyAudioLabel(spec.name, spec.duration)
      const txt = redact(`✨ 出片自動無損合音：${pretty}`)
      E.autoMuxLabel.textContent = txt
      E.autoMuxPill.title = redact(`✨ 出片自動無損合音：${spec.name}`)
    }
  }

  let castWarmPromise: Promise<void> | null = null
  let currentIntentKey = ''
  let currentIntentAction: { preloadFromConsole: boolean; castId?: string } | null = null

  const evaluateSmartIntent = () => {
    if (!E.smartIntentBar) return
    if (!S.proMode) {
      E.smartIntentBar.hidden = true
      currentIntentKey = ''
      currentIntentAction = null
      return
    }
    const hasPrompt = Boolean(E.prompt?.value?.trim())
    const vid = S.videos.find((v) => v.source === 'file' && !!v.file && !v.detectedHtml)
    if (hasPrompt || !vid) {
      E.smartIntentBar.hidden = true
      currentIntentKey = ''
      currentIntentAction = null
      return
    }
    if (typeof MT !== 'undefined' && !MT.castLoaded && !castWarmPromise) {
      castWarmPromise = listCharacters()
        .then((list) => {
          MT.cast = list
          MT.castLoaded = true
          evaluateSmartIntent()
        })
        .catch(() => {})
        .finally(() => {
          castWarmPromise = null
        })
    }

    if (S.images.length >= 1 && S.images.length <= 3) {
      const key = `imgvid:${S.images.map((i) => i.id).join(',')}:${vid.id}`
      if (S.dismissedIntentKey === key) {
        E.smartIntentBar.hidden = true
        return
      }
      currentIntentKey = key
      currentIntentAction = { preloadFromConsole: true }
      E.intentText.textContent = redact(`⚡ 偵測到角色圖＋動作影片（${vid.name}）— 直接做角色驅動？`)
      E.intentMotionBtn.textContent = '⚡ 直接角色驅動'
      E.intentGenieBtn.hidden = false
      E.smartIntentBar.hidden = false
      return
    }

    if (S.images.length === 0 && typeof MT !== 'undefined' && MT.cast.length > 0) {
      const ch = MT.cast[0]!
      const key = `castvid:${ch.id}:${vid.id}`
      if (S.dismissedIntentKey === key) {
        E.smartIntentBar.hidden = true
        return
      }
      currentIntentKey = key
      currentIntentAction = { preloadFromConsole: true, castId: ch.id }
      E.intentText.textContent = redact(`⚡ 偵測到影片（${vid.name}）— 用角色庫「${ch.name}」直接驅動？`)
      E.intentMotionBtn.textContent = redact(`⚡ 用「${ch.name}」驅動`)
      E.intentGenieBtn.hidden = true
      E.smartIntentBar.hidden = false
      return
    }

    E.smartIntentBar.hidden = true
    currentIntentKey = ''
    currentIntentAction = null
  }

  const syncAllMedia = () => {
    rRefs()
    rVids()
    rAuds()
    rPrev()
    syncRefTabs()
    rTagBar()
    rHl()
    rStby()
    uAutoMuxPill()
    uRoll()
    if (typeof rFilm === 'function') rFilm()
    if (typeof rDirectorCanvas === 'function') rDirectorCanvas()
    saveDraft()
  }

  const syncRefTabs = () => {
    const specs: Array<[RefTabKey, string, string, boolean]> = [
      ['image', '圖', `${S.images.length}/${MAX_IMG}`, S.images.length > 0],
      ['video', '片', `${S.videos.length}/${MAX_VID}`, S.videos.length > 0],
      ['audio', '音', `${S.audios.length}/${MAX_AUD}`, S.audios.length > 0],
      ['prev', '續拍', `${S.prevVideo ? 1 : 0}/1`, !!S.prevVideo],
    ]
    specs.forEach(([k, lbl, cnt, has]) => {
      const bt = E[`refTab-${k}`]
      if (!bt) return
      bt.classList.toggle('active', S.refTab === k)
      bt.classList.toggle('has', has)
      bt.setAttribute('aria-selected', String(S.refTab === k))
      bt.replaceChildren(SP(null, lbl), SP('mtk', cnt))
    })
    E.refPaneImage.hidden = S.refTab !== 'image'
    E.refPaneVideo.hidden = S.refTab !== 'video'
    E.refPaneAudio.hidden = S.refTab !== 'audio'
    E.refPanePrev.hidden = S.refTab !== 'prev'
    const curCnt =
      S.refTab === 'image'
        ? `${S.images.length} / ${MAX_IMG}`
        : S.refTab === 'video'
          ? `${S.videos.length} / ${MAX_VID}`
          : S.refTab === 'audio'
            ? `${S.audios.length} / ${MAX_AUD}`
            : `${S.prevVideo ? 1 : 0} / 1`
    E.refCount.textContent = curCnt
    E.clearRefsBtn.hidden =
      S.refTab === 'image'
        ? !S.images.length
        : S.refTab === 'video'
          ? !S.videos.length
          : S.refTab === 'audio'
            ? !S.audios.length
            : !S.prevVideo
    E.refLayoutBtn.hidden = S.refTab !== 'image' || S.images.length <= 3
  }

  const setRefTab = (tab: RefTabKey) => {
    S.refTab = tab
    syncRefTabs()
  }

  const fmtVidSpec = (v: RefVideo): string => {
    const parts: string[] = []
    if (v.w && v.h) parts.push(`${v.w}×${v.h}`)
    if (typeof v.duration === 'number' && Number.isFinite(v.duration) && v.duration > 0) {
      parts.push(`${v.duration.toFixed(1)}s`)
    }
    if (typeof v.fps === 'number') parts.push(`${v.fps}fps`)
    if (v.rotated === true) parts.push(`旋轉 ${v.rotDeg}°`)
    if (v.hasAudio === false) parts.push('無音軌')
    else if (v.audioIncomplete === true) parts.push('音軌不完整')
    return parts.length ? parts.join(' · ') : '遠端影片（未檢視本地規格）'
  }

  const lookupJobMeta = (id: string) => {
    const tk = findT(id)
    if (tk) {
      const r = getR(tk.ratio || S.ratio)
      return {
        w: tk.actualW || r.w,
        h: tk.actualH || r.h,
        duration:
          typeof tk.actualDur === 'number' && tk.actualDur > 0
            ? tk.actualDur
            : sDur(tk.duration, 0) || null,
        thumbUrl: tk.posterUrl || S.posters[id] || null,
      }
    }
    const lb = S.lib.find((j) => String(j.id) === String(id))
    if (!lb) return { w: 0, h: 0, duration: null as number | null, thumbUrl: S.posters[id] || null }
    const sz = String(lb.size || '').match(/(\d+)\s*[x×]\s*(\d+)/i)
    return {
      w: sz ? Number(sz[1]) : 0,
      h: sz ? Number(sz[2]) : 0,
      duration: lb.seconds ? sDur(lb.seconds, 0) || null : null,
      thumbUrl: S.posters[id] || safeExternalHttpsUrl(lb.thumbnail_url) || null,
    }
  }

  const mkUploadBadge = (item: RefVideo | RefAudio, kind: 'video' | 'audio' | 'prev') => {
    if ('videoId' in item && item.source === 'video_id') return SP('upb ok', 'video_id ✓')
    if (item.source === 'url') return SP('upb ok', 'HTTPS 連結')
    if (item.uploading) return SP('upb busy', '上傳中…')
    if (item.fileId && (item.source === 'file_id' || item.fileOrigin === S.baseUrl)) {
      return SP('upb ok', '已上傳 · 可重用')
    }
    return B(
      'bxs',
      item.fileId ? '重傳' : '先上傳',
      (e: MouseEvent) => {
        e.stopPropagation()
        uploadSingleItem(item, kind)
      },
      { t: '立即呼叫 POST /v1/files 預先上傳換取 file_id' },
    )
  }

  const uploadSingleItem = async (item: RefVideo | RefAudio, kind: 'video' | 'audio' | 'prev') => {
    if (!item || item.uploading || item.source !== 'file') return
    const bv = authOk()
    if (!bv) return
    item.uploading = true
    if (kind === 'audio') rAuds()
    else if (kind === 'prev') rPrev()
    else rVids()
    rDirectorCanvas()
    try {
      const id = await uploadMediaFile(item, undefined, bv)
      toast(`已上傳 ${item.name}（${id}）`, 'ok')
    } catch (e: any) {
      toast(e?.message || String(e), 'err')
    } finally {
      item.uploading = false
      if (kind === 'audio') rAuds()
      else if (kind === 'prev') rPrev()
      else rVids()
      rDirectorCanvas()
    }
  }

  const addImageFiles = async (fs: File[], opts?: { replaceAll?: boolean }) => {
    if (!fs.length) return
    const ver = S.refVer
    const hasActiveCast = typeof OMNI !== 'undefined' && Boolean(OMNI.castId)
    const replacing = Boolean(opts?.replaceAll || (hasActiveCast && OMNI.castLoadedImages && S.images.length > 0))
    const hadEmpty = S.images.length === 0
    const parsed: RefImage[] = []
    let bytesUsed = replacing ? 0 : totB()
    const maxAllowed = replacing ? MAX_IMG : MAX_IMG - S.images.length

    for (const f of fs) {
      if (parsed.length >= maxAllowed) {
        toast(`已達 ${MAX_IMG} 張參考圖上限`, 'warn')
        break
      }
      const tp = f.type || (/\.ico$/i.test(f.name) ? 'image/x-icon' : '')
      if (!MIME_OK.includes(tp)) {
        toast(`唔支援格式：${f.name || '檔案'}`, 'err')
        continue
      }
      if (f.size > MAX_IMG_B) {
        toast(`圖片太大：${f.name}（上限 50 MB）`, 'err')
        continue
      }
      if (bytesUsed + f.size > MAX_TOT_B) {
        toast('總圖片體積超過 120 MB 安全上限，請壓縮後再加入', 'err')
        break
      }
      try {
        let du = await readDU(f)
        if (!du.startsWith(`data:${tp}`)) du = `data:${tp}${du.slice(du.indexOf(';'))}`
        const m = await mkThumb(du)
        if (ver !== S.refVer) return
        if (parsed.length >= maxAllowed || bytesUsed + f.size > MAX_TOT_B) break
        parsed.push({ id: ++imgSeq, name: f.name || `image-${imgSeq}.png`, type: tp, size: f.size, dataUrl: du, ...m })
        bytesUsed += f.size
      } catch (e: any) {
        toast(e?.message || '加入圖片失敗', 'err')
      }
    }
    if (parsed.length) {
      const had = document.activeElement === E.refEmpty
      if (replacing) {
        S.images = parsed.slice(0, MAX_IMG)
        if (typeof OMNI !== 'undefined') {
          OMNI.castLoadedImages = false
          OMNI.visionPrompt = ''
          OMNI.visionDuration = null
          OMNI.visionMode = null
          OMNI.promptManual = false
        }
      } else {
        S.images.push(...parsed)
        if (typeof OMNI !== 'undefined') {
          OMNI.castLoadedImages = false
          if (hadEmpty) {
            OMNI.visionPrompt = ''
            OMNI.visionDuration = null
            OMNI.visionMode = null
            OMNI.promptManual = false
            if (OMNI.pipeVisible && !OMNI.pipeBusy && S.videos.length > 0) {
              OMNI.pipeSteps = ['done', 'done', 'done', 'done']
              OMNI.pipeVisible = false
              OMNI.pipeNote = ''
              if (typeof rOmniPipe === 'function') rOmniPipe()
            }
          }
        }
      }
      syncRef()
      if (had) E.refStrip.querySelector('.rib')?.focus()
      if (replacing) {
        const cast = typeof getActiveCanvasCast === 'function' ? getActiveCanvasCast() : null
        toast(`已換上${cast ? `「${cast.name}」` : ''}今次新造型圖（保留角色性格定調）`, 'ok')
      } else {
        toast(`已加入 ${parsed.length} 張參考圖`, 'ok')
      }
    }
  }

  const classifyPickedFile = async (f: File) => {
    const mp4 = await parseMp4Meta(f)
    let width = 0
    let height = 0
    let duration: number | null = mp4.videoDur
    if (mp4.hasVideo !== true) {
      const probed = await probeVideoFile(f)
      width = probed.w || 0
      height = probed.h || 0
      duration = probed.duration
      try {
        URL.revokeObjectURL(probed.blobUrl)
      } catch {}
    }
    return classifyDashMedia({
      name: f.name,
      type: f.type,
      hasVideo: mp4.hasVideo,
      hasAudio: mp4.hasAudio,
      width,
      height,
      duration,
    })
  }

  const pushProbedVideo = async (f: File, target: 'ref' | 'prev') => {
    const tp = f.type || (/\.mov$/i.test(f.name || '') ? 'video/quicktime' : 'video/mp4')
    const meta = await probeVideoFile(f)
    const item: RefVideo = {
      id: ++vidSeq,
      source: 'file',
      file: f,
      blobUrl: meta.blobUrl,
      ownsBlobUrl: true,
      name: f.name || `video-${vidSeq}.mp4`,
      size: f.size || 0,
      type: tp,
      videoId: '',
      fileId: '',
      fileOrigin: '',
      url: '',
      w: meta.w,
      h: meta.h,
      duration: meta.duration,
      fps: meta.fps,
      isVfr: meta.isVfr ?? null,
      videoCodec: meta.videoCodec ?? null,
      videoStartGap: meta.videoStartGap ?? null,
      rotated: meta.rotated,
      rotDeg: meta.rotDeg,
      hasAudio: meta.hasAudio,
      audioIncomplete: meta.audioIncomplete,
      audioDur: meta.audioDur,
      audioLeadGap: meta.audioLeadGap,
      audioTailGap: meta.audioTailGap,
      detectedHtml: !!meta.detectedHtml,
      badContainer: !!meta.badContainer,
      isMov: !!meta.isMov,
      unverifiedUrl: false,
      thumbUrl: meta.thumbUrl,
      uploading: false,
    }
    const iss = getVideoSpecIssues(item)
    if (target === 'prev') {
      pushUndo('設定續拍影片')
      const old = S.prevVideo
      S.prevVideo = item
      if (old) maybeRevokeBlob(old)
      if (iss.blockers.length) toast(`續拍影片阻擋警告：${iss.blockers.join('；')}`, 'err')
      else if (iss.warnings.length) toast(`續拍影片規格提醒：${iss.warnings.join('；')}`, 'warn')
      return item
    }
    if (S.videos.length >= MAX_VID) {
      maybeRevokeBlob(item)
      return null
    }
    S.videos.push(item)
    if (iss.blockers.length) toast(`@Video${S.videos.length}：${iss.blockers.join('；')}`, 'err')
    else if (iss.warnings.length) toast(`@Video${S.videos.length} 提醒：${iss.warnings.join('；')}`, 'warn')
    return item
  }

  const mergeDashAndAdd = async (
    videoFile: File,
    audioFile: File,
    target: 'ref' | 'prev',
    replaceId?: number,
  ) => {
    if (S.mediaBusy) return false
    setMediaBusy(true, '合併中…')
    showMediaHint('正在合併 Instagram 分開的畫面同聲音…', null, false)
    try {
      const res = await processor.transcodeVideoFile(videoFile, {
        filename: videoFile.name || 'clip.mp4',
        ratio: 'auto',
        maxSec: 30,
        audioFile,
        audioFilename: audioFile.name || 'audio.m4a',
        onProgress: (stage, pct) => {
          const txt = formatProgress(stage, pct)
          E.mediaHintMsg.textContent = txt
          setMediaBusy(true, txt)
        },
        onLog: addLog,
      })
      hideMediaHint()
      S.pendingDash = null
      if (replaceId) {
        const probed = await probeVideoFile(res.file)
        const nextItem: RefVideo = {
          id: ++vidSeq,
          source: 'file',
          file: res.file,
          blobUrl: probed.blobUrl,
          ownsBlobUrl: true,
          name: res.file.name,
          size: res.file.size,
          type: 'video/mp4',
          videoId: '',
          fileId: '',
          fileOrigin: '',
          url: '',
          w: probed.w,
          h: probed.h,
          duration: probed.duration,
          fps: probed.fps,
          isVfr: probed.isVfr ?? null,
          videoCodec: probed.videoCodec ?? null,
          videoStartGap: probed.videoStartGap ?? null,
          rotated: probed.rotated,
          rotDeg: probed.rotDeg,
          hasAudio: probed.hasAudio,
          audioIncomplete: probed.audioIncomplete,
          audioDur: probed.audioDur,
          audioLeadGap: probed.audioLeadGap,
          audioTailGap: probed.audioTailGap,
          detectedHtml: !!probed.detectedHtml,
          badContainer: !!probed.badContainer,
          isMov: !!probed.isMov,
          unverifiedUrl: false,
          thumbUrl: probed.thumbUrl,
          uploading: false,
        }
        if (target === 'prev' && S.prevVideo?.id === replaceId) {
          const old = S.prevVideo
          S.prevVideo = nextItem
          maybeRevokeBlob(old)
        } else {
          const idx = S.videos.findIndex((v) => v.id === replaceId)
          if (idx >= 0) {
            const old = S.videos[idx]!
            S.videos[idx] = nextItem
            maybeRevokeBlob(old)
          } else {
            S.videos.push(nextItem)
          }
        }
        syncAllMedia()
      } else {
        await pushProbedVideo(res.file, target)
        syncAllMedia()
      }
      toast('已合併畫面同聲音，並轉成 24fps 720p 有聲 MP4', 'ok')
      return true
    } catch (e: any) {
      const msg = e?.message || String(e)
      showMediaHint(msg, null, false)
      toast(msg, 'err')
      return false
    } finally {
      setMediaBusy(false)
    }
  }

  const addVideoFiles = async (fs: File[], target: 'ref' | 'prev' = 'ref') => {
    if (!fs.length) return
    const classified = []
    for (const f of fs) {
      const role = await classifyPickedFile(f)
      classified.push({ item: f, role })
    }
    const paired = pairDashMedia(classified)
    if (!paired.pairs.length) {
      if (paired.leftoverAudio.length) {
        toast('呢啲係分開的音訊檔。請同時揀畫面檔，系統會自動合併；或者去「音」分頁加入參考音訊。', 'warn')
      } else {
        toast('只支援 MP4 / MOV 影片，或 Instagram 分開下載的畫面＋音訊檔', 'err')
      }
      return
    }

    let add = 0
    let pendingVideoOnly: File | null = null
    for (const pair of paired.pairs) {
      if (target === 'ref' && S.videos.length >= MAX_VID) {
        toast(`已達 ${MAX_VID} 段參考影片上限`, 'warn')
        break
      }
      if (pair.audio) {
        const ok = await mergeDashAndAdd(pair.video, pair.audio, target)
        if (ok) add += 1
        if (target === 'prev') break
        continue
      }
      const okType =
        VID_MIME_OK.includes(pair.video.type)
        || VID_EXT_RE.test(pair.video.name || '')
        || pair.video.type.startsWith('video/')
      if (!okType) {
        toast(`只支援 MP4 / MOV 影片：${pair.video.name || '檔案'}`, 'err')
        continue
      }
      const item = await pushProbedVideo(pair.video, target)
      if (!item) break
      add += 1
      if (item.hasAudio === false) pendingVideoOnly = pair.video
      if (target === 'prev') break
    }

    if (paired.leftoverAudio.length) {
      toast('多出的音訊檔未合併。如要做參考音訊，請去「音」分頁加入。', 'warn')
    }
    if (paired.leftoverUnknown.length) {
      toast(`未能辨識：${paired.leftoverUnknown.map((f) => f.name || '檔案').join('、')}`, 'err')
    }
    if (add) {
      if (target === 'ref' && typeof OMNI !== 'undefined') {
        OMNI.userPickedRatio = false
        OMNI.userPickedDur = false
        OMNI.promptManual = false
        OMNI.promptCollapsed = true
        const v0 = S.videos[0]
        if (S.videos.length === 1 && v0) {
          if (v0.w && v0.h) {
            const vr = rFromSz(`${v0.w}x${v0.h}`)
            if (vr) setRatio(vr)
          }
          if (Number.isFinite(v0.duration) && (v0.duration as number) > 0) {
            setDur(clampMotionDuration(v0.duration as number))
          }
        }
      }
      syncAllMedia()
      toast(target === 'prev' ? '已設定續拍影片' : `已加入 ${add} 段參考影片`, 'ok')
    }
    if (pendingVideoOnly) {
      S.pendingDash = { file: pendingVideoOnly, target }
      showMediaHint(
        '呢段片冇音軌。Instagram 高畫質片會把畫面同聲音分開下載，請再揀埋對應音訊檔，系統會自動合併。',
        null,
        false,
      )
      E.mediaPickDashAudioBtn.hidden = false
    }
  }

  const addAudioFiles = async (fs: File[]) => {
    if (!fs.length) return
    let add = 0
    for (const f of fs) {
      if (S.audios.length >= MAX_AUD) {
        toast(`已達 ${MAX_AUD} 段參考音訊上限`, 'warn')
        break
      }
      const okType = AUD_MIME_OK.includes(f.type) || AUD_EXT_RE.test(f.name || '')
      if (!okType) {
        toast(`唔支援音訊格式：${f.name || '檔案'}`, 'err')
        continue
      }
      if (sumAudB() + (f.size || 0) > MAX_AUD_TOT_B) {
        toast('參考音訊總大小超過 128 MiB 上限，請壓縮後再加入', 'err')
        break
      }
      const meta = await probeAudioFile(f)
      S.audios.push({
        id: ++audSeq,
        source: 'file',
        file: f,
        blobUrl: meta.blobUrl,
        ownsBlobUrl: true,
        name: f.name || `audio-${audSeq}.wav`,
        size: f.size || 0,
        type: f.type || 'audio/wav',
        fileId: '',
        fileOrigin: '',
        url: '',
        duration: meta.duration,
        uploading: false,
      })
      add += 1
    }
    if (add) {
      syncAllMedia()
      toast(`已加入 ${add} 段參考音訊`, 'ok')
    }
  }

  const formatProgress = (stage: string, pct?: number) =>
    typeof pct === 'number' && Number.isFinite(pct) && pct > 0 && pct < 100
      ? `${stage} ${pct}%`
      : stage

  const setMediaBusy = (busy: boolean, statusText?: string) => {
    S.mediaBusy = busy
    ;[
      [E.vidAddSubmitBtn, '加入'],
      [E.vidResolveBtn, '下載並轉檔'],
      [E.audAddSubmitBtn, '加入'],
      [E.audResolveBtn, '下載並轉檔'],
      [E.prevAddSubmitBtn, '設定'],
      [E.prevResolveBtn, '下載並轉檔'],
      [E.mediaRetryBtn, '重試下載'],
    ].forEach(([bt, lbl]) => {
      if (!bt) return
      bt.disabled = busy
      if (lbl === '加入' || lbl === '設定' || lbl === '重試下載') {
        bt.textContent = busy ? statusText || '處理中…' : lbl
      }
    })
  }

  const showMediaHint = (msg: string, pending: PendingResolve | null = null, showLocalPick = false) => {
    S.pendingResolve = pending
    E.mediaHintMsg.textContent = redact(msg)
    E.mediaRetryBtn.hidden = !pending
    E.mediaPickLocalBtn.hidden = !showLocalPick
    if (E.mediaPickDashAudioBtn) E.mediaPickDashAudioBtn.hidden = !S.pendingDash
    E.mediaHintBox.hidden = false
  }

  const hideMediaHint = () => {
    S.pendingResolve = null
    S.pendingDash = null
    if (E.mediaPickDashAudioBtn) E.mediaPickDashAudioBtn.hidden = true
    E.mediaHintBox.hidden = true
  }

  const resolveUrlViaProcessor = async (
    url: string,
    kind: MediaKind = 'video',
    target: 'ref' | 'prev' = 'ref',
    audioUrl = '',
  ) => {
    if (S.mediaBusy) return
    setMediaBusy(true, '處理中…')
    showMediaHint(audioUrl ? '正在下載並合併分開的畫面同聲音…' : '正在下載媒體並準備轉檔…', null, false)
    try {
      const res = await processor.resolveMediaUrl(url, kind, {
        ratio: 'auto',
        maxSec: 30,
        audioUrl: audioUrl || undefined,
        onProgress: (stage, pct) => {
          const txt = formatProgress(stage, pct)
          E.mediaHintMsg.textContent = txt
          setMediaBusy(true, txt)
        },
        onLog: addLog,
      })

      hideMediaHint()

      if (res.kind === 'audio') {
        await addAudioFiles([res.file])
        S.audAddOpen = false
        E.audAddInput.value = ''
        rAuds()
        const engineLbl = res.audio.engine === 'browser-wasm' ? 'FFmpeg.wasm' : '原生 FFmpeg'
        toast(`已下載並轉成 ${res.audio.ext.slice(1).toUpperCase()}（${engineLbl}）`, 'ok')
      } else {
        await addVideoFiles([res.file], target)
        if (target === 'prev') {
          S.prevAddOpen = false
          E.prevAddInput.value = ''
          rPrev()
        } else {
          S.vidAddOpen = false
          E.vidAddInput.value = ''
          rVids()
        }
        const m = res.meta
        const extra = [
          m.ratio ? `已轉 ${m.ratio} 720p 24fps MP4` : '已轉 24fps 720p MP4',
          m.audioMerged ? '已合併分開的畫面同聲音' : '',
          m.audioFixed ? '已補齊整段音軌' : '',
          m.trimmed ? `原長 ${m.origDuration}s 已自動截前 30s` : '',
          m.engine === 'browser-wasm' ? 'FFmpeg.wasm' : '原生 FFmpeg',
        ]
          .filter(Boolean)
          .join(' · ')
        toast(extra, 'ok')
      }
    } catch (e: any) {
      const msg = e?.message || String(e)
      const isYtdlpMissing = e instanceof MediaProcessorError && e.code === 'needs_local_ytdlp'
      showMediaHint(msg, isYtdlpMissing ? null : { url, kind, target, audioUrl: audioUrl || undefined }, isYtdlpMissing)
      toast(msg, isYtdlpMissing ? 'warn' : 'err')
    } finally {
      setMediaBusy(false)
    }
  }

  const transcodeLightboxVideo = async (muteAudio = false) => {
    if (S.mediaBusy) return
    const isPrev = S.lbKind === 'prev'
    const idx = S.lbIdx
    const item = isPrev ? S.prevVideo : S.lbKind === 'video' ? S.videos[idx] : null
    if (!item) return

    const bt = muteAudio ? E.muteTranscodeBtn : E.autoTranscodeBtn
    const setProg = (stage: string, pct?: number) => {
      const txt = formatProgress(stage, pct)
      E.lightboxProg.hidden = false
      E.lightboxProg.textContent = txt
      bt.textContent = txt
    }

    E.autoTranscodeBtn.disabled = true
    if (E.muteTranscodeBtn) E.muteTranscodeBtn.disabled = true
    if (E.lbMuxAudioBtn) E.lbMuxAudioBtn.disabled = true
    if (E.mergeDashAudioBtn) E.mergeDashAudioBtn.disabled = true
    S.mediaBusy = true
    try {
      let outFile: File
      let meta: { trimmed: boolean; audioFixed: boolean; audioMuted?: boolean; engine?: string }

      if (item.source === 'file' && item.file) {
        setProg(muteAudio ? '準備去原聲並封裝純動作 MP4…' : '準備轉檔…')
        const transcodeOpts = {
          filename: item.name,
          ratio: 'auto',
          maxSec: 30,
          w: item.w,
          h: item.h,
          duration: item.duration,
          hasAudio: item.hasAudio,
          onProgress: setProg,
          onLog: addLog,
        }
        const res = muteAudio
          ? await processor.muteVideoFile(item.file, transcodeOpts)
          : await processor.transcodeVideoFile(item.file, transcodeOpts)
        outFile = res.file
        meta = res.meta
      } else if (!muteAudio && item.source === 'url' && item.url) {
        setProg('下載遠端影片中…')
        const res = await processor.resolveMediaUrl(item.url, 'video', {
          ratio: 'auto',
          maxSec: 30,
          onProgress: setProg,
          onLog: addLog,
        })
        if (res.kind !== 'video') throw new Error('遠端連結並非有效影片')
        outFile = res.file
        meta = res.meta
      } else {
        toast(
          muteAudio ? '去原聲純動作轉換僅支援本機影片檔案' : '僅支援轉檔本機檔案或公開 HTTPS 影片連結',
          'warn',
        )
        return
      }

      hideMediaHint()
      const probed = await probeVideoFile(outFile)
      const nextItem: RefVideo = {
        id: ++vidSeq,
        source: 'file',
        file: outFile,
        blobUrl: probed.blobUrl,
        ownsBlobUrl: true,
        name: outFile.name,
        size: outFile.size,
        type: 'video/mp4',
        videoId: '',
        fileId: '',
        fileOrigin: '',
        url: '',
        w: probed.w,
        h: probed.h,
        duration: probed.duration,
        fps: probed.fps,
        isVfr: probed.isVfr ?? null,
        videoCodec: probed.videoCodec ?? null,
        videoStartGap: probed.videoStartGap ?? null,
        rotated: probed.rotated,
        rotDeg: probed.rotDeg,
        hasAudio: probed.hasAudio,
        audioIncomplete: probed.audioIncomplete,
        audioDur: probed.audioDur,
        audioLeadGap: probed.audioLeadGap,
        audioTailGap: probed.audioTailGap,
        detectedHtml: !!probed.detectedHtml,
        badContainer: !!probed.badContainer,
        isMov: !!probed.isMov,
        unverifiedUrl: false,
        thumbUrl: probed.thumbUrl,
        uploading: false,
      }
      pushUndo(muteAudio ? '去原聲轉為純動作 24fps 720p MP4' : '自動轉檔為 24fps 720p MP4')
      const old = item
      if (isPrev) S.prevVideo = nextItem
      else S.videos[idx] = nextItem
      maybeRevokeBlob(old)
      syncAllMedia()
      openVidLB(idx, S.lbKind === 'prev' ? 'prev' : 'video')
      const notes = [
        muteAudio || meta.audioMuted
          ? '已去原聲並轉成純動作 24fps 720p 靜音軌 MP4'
          : '已轉成嚴格 24fps 720p 合規 MP4',
        !(muteAudio || meta.audioMuted) && meta.audioFixed ? '已補齊整段音軌' : '',
        meta.trimmed ? '已截前 30s' : '',
        meta.engine === 'browser-wasm' ? 'FFmpeg.wasm' : '原生 FFmpeg',
      ]
        .filter(Boolean)
        .join(' · ')
      toast(notes, 'ok', { actionLabel: '復原', onAction: restoreUndo })
    } catch (e: any) {
      const msg = e?.message || String(e)
      addLog('err', `自動轉檔失敗：${msg}`)
      toast(msg, 'err')
    } finally {
      S.mediaBusy = false
      E.autoTranscodeBtn.disabled = false
      E.autoTranscodeBtn.textContent = item.source === 'url' ? '⚡ 下載並一鍵轉 MP4' : '⚡ 一鍵自動轉 MP4'
      if (E.muteTranscodeBtn) {
        E.muteTranscodeBtn.disabled = false
        E.muteTranscodeBtn.textContent = '🔇 去原聲轉純動作 MP4'
      }
      if (E.lbMuxAudioBtn) E.lbMuxAudioBtn.disabled = false
      if (E.mergeDashAudioBtn) E.mergeDashAudioBtn.disabled = false
      E.lightboxProg.hidden = true
    }
  }

  const addVideoByInput = (
    raw: string,
    mode = 'auto',
    target: 'ref' | 'prev' = 'ref',
    forceResolve = false,
    audioUrl = '',
  ): boolean => {
    const s = String(raw || '').trim()
    if (!s) {
      toast('請輸入 video_id、file_id 或公開 https:// 影片網址', 'warn')
      return false
    }
    if (target === 'ref' && S.videos.length >= MAX_VID) {
      toast(`已達 ${MAX_VID} 段參考影片上限`, 'warn')
      return false
    }
    let src = mode
    if (src === 'auto') {
      src = /^https?:\/\//i.test(s) ? 'url' : /^file[-_]/i.test(s) ? 'file_id' : 'video_id'
    }
    let item: RefVideo | null = null
    if (src === 'url') {
      const v = inspectMediaUrl(s, 'video')
      if (!v.ok) {
        if (v.resolvable && v.url) {
          resolveUrlViaProcessor(v.url, 'video', target, audioUrl)
          return false
        }
        toast(v.reason, 'err')
        return false
      }
      if (forceResolve || audioUrl) {
        resolveUrlViaProcessor(v.url, 'video', target, audioUrl)
        return false
      }
      const nm = v.url.split('/').pop()?.split('?')[0] || '外部影片連結'
      item = {
        id: ++vidSeq,
        source: 'url',
        url: v.url,
        videoId: '',
        fileId: '',
        fileOrigin: '',
        file: null,
        blobUrl: null,
        ownsBlobUrl: false,
        name: nm,
        size: 0,
        type: '',
        w: 0,
        h: 0,
        duration: null,
        fps: null,
        rotated: null,
        rotDeg: null,
        hasAudio: null,
        audioIncomplete: null,
        audioDur: null,
        audioLeadGap: null,
        audioTailGap: null,
        detectedHtml: false,
        badContainer: false,
        isMov: false,
        unverifiedUrl: !!v.unverifiedUrl,
        thumbUrl: null,
        uploading: false,
      }
      if (v.unverifiedUrl) {
        toast('提醒：連結未見 .mp4 副檔名，如非 MP4 直連可撳「下載並轉檔」自動處理', 'warn')
      }
    } else {
      if (forceResolve) {
        toast('「下載並轉檔」只適用於 https:// 媒體連結', 'warn')
        return false
      }
      const v = validateRemoteId(s)
      if (!v.ok) {
        toast(v.reason, 'err')
        return false
      }
      const meta = src === 'video_id' ? lookupJobMeta(v.id) : { w: 0, h: 0, duration: null, thumbUrl: null }
      item = {
        id: ++vidSeq,
        source: src as 'video_id' | 'file_id',
        videoId: src === 'video_id' ? v.id : '',
        fileId: src === 'file_id' ? v.id : '',
        fileOrigin: src === 'file_id' ? S.baseUrl : '',
        url: '',
        file: null,
        blobUrl: null,
        ownsBlobUrl: false,
        name: v.id,
        size: 0,
        type: '',
        w: meta.w,
        h: meta.h,
        duration: meta.duration,
        fps: null,
        rotated: null,
        rotDeg: null,
        hasAudio: null,
        audioIncomplete: null,
        audioDur: null,
        audioLeadGap: null,
        audioTailGap: null,
        thumbUrl: meta.thumbUrl,
        uploading: false,
      }
    }
    if (target === 'prev') {
      pushUndo('設定續拍影片')
      const old = S.prevVideo
      S.prevVideo = item
      if (old) maybeRevokeBlob(old)
      S.prevAddOpen = false
      syncAllMedia()
      toast('已設定續拍影片', 'ok')
      return true
    }
    S.videos.push(item)
    S.vidAddOpen = false
    if (typeof OMNI !== 'undefined') {
      OMNI.userPickedRatio = false
      OMNI.userPickedDur = false
    }
    syncAllMedia()
    toast(`已加入 @Video${S.videos.length}`, 'ok')
    return true
  }

  const addAudioByInput = (raw: string, mode = 'auto', forceResolve = false): boolean => {
    const s = String(raw || '').trim()
    if (!s) {
      toast('請輸入 file_id 或公開 https:// 音訊網址', 'warn')
      return false
    }
    if (S.audios.length >= MAX_AUD) {
      toast(`已達 ${MAX_AUD} 段參考音訊上限`, 'warn')
      return false
    }
    const src = mode === 'auto' ? (/^https?:\/\//i.test(s) ? 'url' : 'file_id') : mode
    let item: RefAudio | null = null
    if (src === 'url') {
      const v = inspectMediaUrl(s, 'audio')
      if (!v.ok) {
        if (v.resolvable && v.url) {
          resolveUrlViaProcessor(v.url, 'audio', 'ref')
          return false
        }
        toast(v.reason, 'err')
        return false
      }
      if (forceResolve) {
        resolveUrlViaProcessor(v.url, 'audio', 'ref')
        return false
      }
      const nm = v.url.split('/').pop()?.split('?')[0] || '外部音訊連結'
      item = {
        id: ++audSeq,
        source: 'url',
        url: v.url,
        fileId: '',
        fileOrigin: '',
        file: null,
        blobUrl: null,
        ownsBlobUrl: false,
        name: nm,
        size: 0,
        type: '',
        duration: null,
        unverifiedUrl: !!v.unverifiedUrl,
        uploading: false,
      }
      if (v.unverifiedUrl) {
        toast('提醒：連結未見常見音訊副檔名，如須自動轉 WAV 可撳「下載並轉檔」', 'warn')
      }
    } else {
      if (forceResolve) {
        toast('「下載並轉檔」只適用於 https:// 音訊連結', 'warn')
        return false
      }
      const v = validateRemoteId(s)
      if (!v.ok) {
        toast(v.reason, 'err')
        return false
      }
      item = {
        id: ++audSeq,
        source: 'file_id',
        fileId: v.id,
        fileOrigin: S.baseUrl,
        url: '',
        file: null,
        blobUrl: null,
        ownsBlobUrl: false,
        name: v.id,
        size: 0,
        type: '',
        duration: null,
        uploading: false,
      }
    }
    S.audios.push(item)
    S.audAddOpen = false
    syncAllMedia()
    toast(`已加入 @Audio${S.audios.length}`, 'ok')
    return true
  }

  const addVideoByJob = (j: any, target: 'ref' | 'prev' = 'ref', quiet = false): boolean => {
    const jid = String(j?.jobId || j?.id || '').trim()
    if (!validateRemoteId(jid).ok) {
      toast('無效嘅影片 ID', 'err')
      return false
    }
    if (target === 'ref' && S.videos.length >= MAX_VID) {
      toast(`已達 ${MAX_VID} 段參考影片上限`, 'warn')
      return false
    }
    const meta = lookupJobMeta(jid)
    const sz = String(j?.size || '').match(/(\d+)\s*[x×]\s*(\d+)/i)
    const item: RefVideo = {
      id: ++vidSeq,
      source: 'video_id',
      videoId: jid,
      fileId: '',
      fileOrigin: '',
      url: '',
      file: null,
      blobUrl: null,
      ownsBlobUrl: false,
      name: jid,
      size: 0,
      type: '',
      w: meta.w || (sz ? Number(sz[1]) : 0),
      h: meta.h || (sz ? Number(sz[2]) : 0),
      duration: meta.duration ?? (j?.seconds ? sDur(j.seconds, 0) || null : null),
      fps: 24,
      rotated: false,
      rotDeg: 0,
      hasAudio: true,
      audioIncomplete: false,
      audioDur: null,
      audioLeadGap: null,
      audioTailGap: null,
      thumbUrl: meta.thumbUrl,
      uploading: false,
    }
    if (target === 'prev') {
      pushUndo('設定續拍影片')
      const old = S.prevVideo
      S.prevVideo = item
      if (old) maybeRevokeBlob(old)
      S.prevPickOpen = false
      syncAllMedia()
      if (!quiet) toast(`已設為原生續拍（${jid}）`, 'ok')
      return true
    }
    S.videos.push(item)
    S.vidPickOpen = false
    if (typeof OMNI !== 'undefined') {
      OMNI.userPickedRatio = false
      OMNI.userPickedDur = false
    }
    syncAllMedia()
    if (!quiet) toast(`已加入 @Video${S.videos.length}（${jid}）`, 'ok')
    return true
  }

  const useTakeAsPrev = (t: TakeItem | null) => {
    if (!t) return
    if (t.jobId) {
      addVideoByJob(t, 'prev', true)
    } else if (t.blob) {
      const f = new File([t.blob], `take-${p2(t.num)}.mp4`, { type: t.blob.type || 'video/mp4' })
      addVideoFiles([f], 'prev')
    } else {
      toast('此鏡頭未有可用影片或 ID', 'warn')
      return
    }
    setView('studio')
    selTake(null)
    setRefTab('prev')
    if (!/previous\s+video/i.test(E.prompt.value)) {
      insAt(E.prompt, '無縫承接 the previous video 嘅最後一格動作與光影，', false)
    }
    toast('已設為原生續拍（previous_video）', 'ok')
  }

  const useTakeAsEdit = (t: TakeItem | null) => {
    if (!t) return
    if (S.videos.length >= MAX_VID) {
      toast(`已達 ${MAX_VID} 段參考影片上限`, 'warn')
      return
    }
    if (t.jobId) {
      addVideoByJob(t, 'ref', true)
    } else if (t.blob) {
      const f = new File([t.blob], `take-${p2(t.num)}.mp4`, { type: t.blob.type || 'video/mp4' })
      addVideoFiles([f], 'ref')
    } else {
      toast('此鏡頭未有可用影片或 ID', 'warn')
      return
    }
    setView('studio')
    selTake(null)
    setRefTab('video')
    const tag = `@Video${S.videos.length || 1}`
    if (!E.prompt.value.includes(tag)) insAt(E.prompt, tag, true)
    toast(`已帶入編輯 ${tag}`, 'ok')
  }

  const listSelectableJobs = () => {
    const seen = new Set<string>()
    const out: Array<{ id: string; label: string; seconds?: number | string; size?: string }> = []
    S.takes.forEach((t) => {
      if (t.status === 'completed' && t.jobId && !seen.has(t.jobId)) {
        seen.add(t.jobId)
        out.push({ id: t.jobId, label: `鏡 ${p2(t.num)} · ${t.jobId}`, seconds: t.duration, size: t.size })
      }
    })
    S.lib.forEach((j) => {
      if (j.status === 'completed' && j.id && ttl(j)?.c !== 'expired' && !seen.has(j.id)) {
        seen.add(j.id)
        out.push({ id: j.id, label: `片庫 · ${j.id}`, seconds: j.seconds, size: j.size })
      }
    })
    return out
  }

  const buildJobPicker = (target: 'ref' | 'prev') => {
    const items = listSelectableJobs()
    if (!items.length) {
      return D('s11 i3 tac', '未有可選嘅已完成鏡頭或片庫影片（可先去片庫載入或直接貼 ID）。')
    }
    return items.map((it) =>
      B(
        '!mpki f fa fb g6 s11',
        [
          SP('el mono', it.label),
          SP('fm i3 fs0', [it.size && fmtSz(it.size), it.seconds && `${sDur(it.seconds)}s`].filter(Boolean).join(' · ')),
        ],
        () => {
          addVideoByJob(it, target)
        },
      ),
    )
  }

  async function addFiles(list: FileList | File[]) {
    const fs = [...(list || [])]
    if (!fs.length) return
    const imgs: File[] = []
    const vids: File[] = []
    const auds: File[] = []
    fs.forEach((f) => {
      const tp = String(f.type || '').toLowerCase()
      const nm = String(f.name || '')
      if (tp.startsWith('image/') || /\.ico$/i.test(nm)) imgs.push(f)
      else if (tp.startsWith('audio/') || /\.(?:wav|mp3|ogg|flac|m4a|aac)$/i.test(nm)) auds.push(f)
      else if (tp.startsWith('video/') || VID_EXT_RE.test(nm) || DASH_AUDIO_EXT_RE.test(nm)) vids.push(f)
      else toast(`唔支援格式：${nm || '檔案'}`, 'err')
    })
    if (imgs.length) await addImageFiles(imgs)
    const videoTarget = S.refTab === 'prev' ? 'prev' : 'ref'
    if (!S.proMode && vids.length > 0 && S.activeId !== null) {
      selTake(null)
    }
    if (
      !S.proMode
      && videoTarget !== 'prev'
      && vids.length > 0
      && (S.images.length > 0 || OMNI.castId)
      && !OMNI.pipeBusy
    ) {
      const cast = MT.cast.find((c) => c.id === OMNI.castId) || null
      await runZeroModalMotionPipeline([...vids, ...auds], cast)
      return
    }
    if (vids.length && auds.length && S.refTab !== 'audio') {
      await addVideoFiles([...vids, ...auds], videoTarget)
    } else {
      if (vids.length) await addVideoFiles(vids, videoTarget)
      if (auds.length) await addAudioFiles(auds)
    }
    if (!imgs.length && (vids.length || (auds.length && S.refTab !== 'audio')) && S.refTab !== 'prev') setRefTab('video')
    else if (!imgs.length && !vids.length && auds.length) setRefTab('audio')
  }

  function moveRef(from: number, to: number, silent?: boolean) {
    const len = S.images.length
    if (from === to || from < 0 || to < 0 || from >= len || to >= len) return
    pushUndo('重排參考圖')
    const ord = S.images.map((_, i) => i + 1)
    ord.splice(to, 0, ord.splice(from, 1)[0]!)
    const mp = Object.fromEntries(ord.map((o, i) => [o, i + 1]))
    S.images.splice(to, 0, S.images.splice(from, 1)[0]!)
    let ch = 0
    if (S.syncTags) {
      const rw = remapTags(E.prompt.value, 'Image', (n) => mp[n] || n)
      if (rw.ch) {
        E.prompt.value = rw.text
        ch = rw.ch
        onPrIn()
      }
    }
    syncRef()
    if (!silent) {
      toast(ch ? `已同步更新 ${ch} 個 @Image 引用` : '已調整圖片順序', 'ok', {
        actionLabel: '復原',
        onAction: restoreUndo,
      })
    }
  }

  function removeRef(idx: number) {
    if (idx < 0 || idx >= S.images.length) return
    const rn = idx + 1
    pushUndo(`移除 @Image${rn}`)
    S.images.splice(idx, 1)
    if (!S.images.length && typeof OMNI !== 'undefined') {
      OMNI.castLoadedImages = false
    }
    let ch = 0
    if (S.syncTags) {
      let mk = `@Image_已刪除_${rn}`
      if (E.prompt.value.includes(mk)) mk = `${mk}_${++S.delSeq}`
      const rw = remapTags(E.prompt.value, 'Image', (n) => (n === rn ? mk : n > rn ? n - 1 : n))
      if (rw.ch) {
        E.prompt.value = rw.text
        ch = rw.ch
        onPrIn()
      }
    } else if ((E.prompt.value.match(/@Image(\d+)/g) || []).some((t: string) => +t.slice(6) >= rn)) {
      toast('已關「連動 @」：其餘圖片編號會順移，請自行核對劇本引用', 'warn')
    }
    syncRef()
    if (!S.images.length) E.refEmpty.focus()
    else {
      const cs = qa('.rib', E.refStrip)
      cs[Math.min(idx, cs.length - 1)]?.focus()
    }
    toast(`已移除 @Image${rn}${ch ? `（已更新 ${ch} 處引用）` : ''}`, '', {
      actionLabel: '復原',
      onAction: restoreUndo,
    })
  }

  const moveVid = (from: number, to: number, silent?: boolean) => {
    const len = S.videos.length
    if (from === to || from < 0 || to < 0 || from >= len || to >= len) return
    pushUndo('重排參考影片')
    const ord = S.videos.map((_, i) => i + 1)
    ord.splice(to, 0, ord.splice(from, 1)[0]!)
    const mp = Object.fromEntries(ord.map((o, i) => [o, i + 1]))
    S.videos.splice(to, 0, S.videos.splice(from, 1)[0]!)
    let ch = 0
    if (S.syncTags) {
      const rw = remapTags(E.prompt.value, 'Video', (n) => mp[n] || n)
      if (rw.ch) {
        E.prompt.value = rw.text
        ch = rw.ch
        onPrIn()
      }
    }
    syncAllMedia()
    if (!silent) {
      toast(ch ? `已同步更新 ${ch} 個 @Video 引用` : '已調整影片順序', 'ok', {
        actionLabel: '復原',
        onAction: restoreUndo,
      })
    }
  }

  const removeVid = (idx: number) => {
    if (idx < 0 || idx >= S.videos.length) return
    const rn = idx + 1
    pushUndo(`移除 @Video${rn}`)
    const [rem] = S.videos.splice(idx, 1)
    maybeRevokeBlob(rem)
    if (!S.videos.length) S.pendingAutoMux = null
    let ch = 0
    if (S.syncTags) {
      let mk = `@Video_已刪除_${rn}`
      if (E.prompt.value.includes(mk)) mk = `${mk}_${++S.delSeq}`
      const rw = remapTags(E.prompt.value, 'Video', (n) => (n === rn ? mk : n > rn ? n - 1 : n))
      if (rw.ch) {
        E.prompt.value = rw.text
        ch = rw.ch
        onPrIn()
      }
    } else if ((E.prompt.value.match(/@Video(\d+)/g) || []).some((t: string) => +t.slice(6) >= rn)) {
      toast('已關「連動 @」：其餘影片編號會順移，請自行核對劇本引用', 'warn')
    }
    syncAllMedia()
    toast(`已移除 @Video${rn}${ch ? `（已更新 ${ch} 處引用）` : ''}`, '', {
      actionLabel: '復原',
      onAction: restoreUndo,
    })
  }

  const moveAud = (from: number, to: number, silent?: boolean) => {
    const len = S.audios.length
    if (from === to || from < 0 || to < 0 || from >= len || to >= len) return
    pushUndo('重排參考音訊')
    const ord = S.audios.map((_, i) => i + 1)
    ord.splice(to, 0, ord.splice(from, 1)[0]!)
    const mp = Object.fromEntries(ord.map((o, i) => [o, i + 1]))
    S.audios.splice(to, 0, S.audios.splice(from, 1)[0]!)
    let ch = 0
    if (S.syncTags) {
      const rw = remapTags(E.prompt.value, 'Audio', (n) => mp[n] || n)
      if (rw.ch) {
        E.prompt.value = rw.text
        ch = rw.ch
        onPrIn()
      }
    }
    syncAllMedia()
    if (!silent) {
      toast(ch ? `已同步更新 ${ch} 個 @Audio 引用` : '已調整音訊順序', 'ok', {
        actionLabel: '復原',
        onAction: restoreUndo,
      })
    }
  }

  const removeAud = (idx: number) => {
    if (idx < 0 || idx >= S.audios.length) return
    const rn = idx + 1
    pushUndo(`移除 @Audio${rn}`)
    const [rem] = S.audios.splice(idx, 1)
    maybeRevokeBlob(rem)
    let ch = 0
    if (S.syncTags) {
      let mk = `@Audio_已刪除_${rn}`
      if (E.prompt.value.includes(mk)) mk = `${mk}_${++S.delSeq}`
      const rw = remapTags(E.prompt.value, 'Audio', (n) => (n === rn ? mk : n > rn ? n - 1 : n))
      if (rw.ch) {
        E.prompt.value = rw.text
        ch = rw.ch
        onPrIn()
      }
    } else if ((E.prompt.value.match(/@Audio(\d+)/g) || []).some((t: string) => +t.slice(6) >= rn)) {
      toast('已關「連動 @」：其餘音訊編號會順移，請自行核對劇本引用', 'warn')
    }
    syncAllMedia()
    toast(`已移除 @Audio${rn}${ch ? `（已更新 ${ch} 處引用）` : ''}`, '', {
      actionLabel: '復原',
      onAction: restoreUndo,
    })
  }

  const clearPrevVideo = () => {
    if (!S.prevVideo) return
    pushUndo('清除續拍影片')
    const old = S.prevVideo
    S.prevVideo = null
    maybeRevokeBlob(old)
    syncAllMedia()
    toast('已清除續拍影片', '', { actionLabel: '復原', onAction: restoreUndo })
  }

  function rRefs() {
    const n = S.images.length
    const tb = totB()
    E.refCount.textContent = `${n} / ${MAX_IMG}`
    E.clearRefsBtn.hidden = !n
    E.refLayoutBtn.hidden = n <= 3
    E.refEmpty.hidden = !!n
    E.refStrip.hidden = !n
    E.refStrip.classList.toggle('gm', S.refGrid)
    setP(E.refLayoutBtn, S.refGrid)
    E.refLayoutBtn.textContent = S.refGrid ? '橫排' : '網格'
    E.refTotalNote.hidden = !n
    if (n) {
      E.refTotalNote.classList.toggle('warn', tb > MAX_TOT_B * 0.75)
      E.refTotalNote.textContent = `總大小 ${fmtB(tb)} / 120 MB`
    }
    E.refStrip.replaceChildren(
      ...S.images.map((im, i) => {
        let pr: ReturnType<typeof setTimeout> | null = null
        let dr = false
        let jst = false
        let hv = -1
        let sx = 0
        let sy = 0
        const clr = () => qa('.dtg', E.refStrip).forEach((c) => c.classList.remove('dtg'))
        const end = (ev: PointerEvent) => {
          if (pr) clearTimeout(pr)
          pr = null
          if (!dr) return
          dr = false
          jst = true
          setTimeout(() => {
            jst = false
          }, 80)
          card.classList.remove('pdg')
          clr()
          try {
            card.releasePointerCapture(ev.pointerId)
          } catch {}
          if (hv >= 0 && hv !== i) moveRef(i, hv, false)
          hv = -1
        }
        const bd = (d: number) => d && (d < 16 || d > 16384)
        const aff = (E.prompt.value.match(/@Image(\d+)/g) || []).filter((t: string) => +t.slice(6) >= i + 1).length
        const rl = aff && S.syncTags ? `移除 @Image${i + 1}（將同步更新 ${aff} 處引用）` : `移除 @Image${i + 1}`
        const card = D(
          {
            c: 'ref-card bd b0 r1 ov rel f fc fs0',
            d: { refIdx: String(i) },
            onpointerdown: (ev: PointerEvent) => {
              const targetEl = ev.target as HTMLElement | null
              if ((ev.button !== 0 && ev.pointerType === 'mouse') || targetEl?.closest('button.ref-rm,button.rmb,button.rtb')) {
                return
              }
              sx = ev.clientX
              sy = ev.clientY
              pr = setTimeout(() => {
                pr = null
                dr = true
                card.classList.add('pdg')
                try {
                  card.setPointerCapture(ev.pointerId)
                } catch {}
              }, 240)
            },
            onpointermove: (ev: PointerEvent) => {
              if (!dr) {
                if (pr && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 8) {
                  clearTimeout(pr)
                  pr = null
                }
                return
              }
              ev.preventDefault()
              const rc = document
                .elementsFromPoint(ev.clientX, ev.clientY)
                .find((e) => e.closest?.('.ref-card'))
                ?.closest<HTMLElement>('.ref-card')
              const fd = rc?.dataset.refIdx != null ? Number(rc.dataset.refIdx) : -1
              if (fd !== hv) {
                clr()
                hv = fd
                if (hv >= 0 && hv !== i) {
                  E.refStrip.querySelector(`.ref-card[data-ref-idx="${hv}"]`)?.classList.add('dtg')
                }
              }
            },
            onpointerup: end,
            onpointercancel: end,
          },
          B(
            '!rib w1 rel dbk',
            [
              im.thumbUrl ? h('img', { src: im.thumbUrl, alt: im.name }) : SP('f fa fj w1 fm i3 b1', '無縮圖'),
              bd(im.w) || bd(im.h) ? SP('rwd abs r1 fm', '尺寸!') : null,
            ],
            () => {
              if (!dr && !jst) openLB(i)
            },
            { al: `放大檢視 @Image${i + 1} ${im.name}` },
          ),
          B(
            '!ref-rm abs r1 f fa fj',
            '×',
            (e: MouseEvent) => {
              e.stopPropagation()
              removeRef(i)
            },
            { t: rl, al: rl },
          ),
          B('!rtb w1 b2 fm tac', `@Image${i + 1}`, () => insAt(E.prompt, `@Image${i + 1}`, true)),
          D(
            'rmr f',
            B('!rmb f1 b1 i2', '←', () => moveRef(i, i - 1, true), { disabled: i === 0, al: `向左移 @Image${i + 1}` }),
            B('!rmb f1 b1 i2', '→', () => moveRef(i, i + 1, true), {
              disabled: i === n - 1,
              al: `向右移 @Image${i + 1}`,
            }),
          ),
        )
        return card
      }),
    )
  }

  function rVids() {
    const n = S.videos.length
    E.vidEmpty.hidden = !!n
    E.vidStrip.hidden = !n
    E.vidAddBox.hidden = !S.vidAddOpen
    E.vidPicker.hidden = !S.vidPickOpen
    if (S.vidPickOpen) E.vidPicker.replaceChildren(...[buildJobPicker('ref')].flat())
    const tot = sumVidSec()
    E.vidTotalNote.hidden = !n && !S.prevVideo
    if (!E.vidTotalNote.hidden) {
      E.vidTotalNote.classList.toggle('warn', tot > VID_TOL_MAX)
      E.vidTotalNote.textContent = `輸入影片合計 ${tot.toFixed(1)}s / ${MAX_IN_VID_SEC}s（含續拍；輸入秒數同樣計費）`
    }
    E.vidStrip.replaceChildren(
      ...S.videos.map((v, i) => {
        const iss = getVideoSpecIssues(v)
        const spCls = iss.blockers.length ? 'err' : iss.warnings.length ? 'warn' : v.w ? 'ok' : ''
        const onlyUnver = iss.warnings.length === 1 && v.unverifiedUrl
        const spLbl = iss.blockers.length
          ? v.detectedHtml
            ? 'HTML假檔'
            : '不合規'
          : iss.warnings.length
            ? onlyUnver
              ? '須確認直連 MP4'
              : '需轉檔'
            : fmtVidSpec(v)
        return D(
          'bd b0 r1 ov rel f fc fs0 vcard',
          B(
            '!mcard-hd rel dbk',
            [
              v.thumbUrl
                ? h('img', { src: v.thumbUrl, alt: v.name })
                : D(
                    { c: 'f fc fa fj w1 fm i3 b1', s: { height: '100%' } },
                    I('vid', 'ic'),
                    SP('s11', v.source === 'video_id' ? 'ID' : v.source === 'url' ? 'URL' : 'MP4'),
                  ),
              iss.blockers.length || iss.warnings.length
                ? SP('rwd abs r1 fm', iss.blockers.length ? '阻擋!' : '警示!')
                : null,
            ],
            () => openVidLB(i, 'video'),
            { al: `檢視 @Video${i + 1} ${v.name}` },
          ),
          B(
            '!ref-rm abs r1 f fa fj',
            '×',
            (e: MouseEvent) => {
              e.stopPropagation()
              removeVid(i)
            },
            { al: `移除 @Video${i + 1}` },
          ),
          D(
            'mcard-nm f fc g4',
            SP('el mono', v.name),
            D('f fa g4 fw', SP(`spb ${spCls}`, spLbl), mkUploadBadge(v, 'video')),
          ),
          B('!rtb vid w1 b2 fm tac', `@Video${i + 1}`, () => insAt(E.prompt, `@Video${i + 1}`, true)),
          D(
            'rmr f',
            B('!rmb f1 b1 i2', '←', () => moveVid(i, i - 1, true), { disabled: i === 0, al: `向左移 @Video${i + 1}` }),
            B('!rmb f1 b1 i2', '→', () => moveVid(i, i + 1, true), {
              disabled: i === n - 1,
              al: `向右移 @Video${i + 1}`,
            }),
          ),
        )
      }),
    )
  }

  function rAuds() {
    const n = S.audios.length
    const tb = sumAudB()
    E.audEmpty.hidden = !!n
    E.audStrip.hidden = !n
    E.audAddBox.hidden = !S.audAddOpen
    E.audTotalNote.hidden = !n
    if (n) {
      E.audTotalNote.classList.toggle('warn', tb > MAX_AUD_TOT_B * 0.75)
      E.audTotalNote.textContent = `總大小 ${fmtB(tb)} / 128 MiB（上限 ${MAX_AUD} 段）`
    }
    E.audStrip.replaceChildren(
      ...S.audios.map((a, i) => {
        const playing = audPlayId === a.id && audPlayer && !audPlayer.paused
        const dur = typeof a.duration === 'number' && Number.isFinite(a.duration) ? `${a.duration.toFixed(1)}s` : ''
        const meta = [dur, a.size ? fmtB(a.size) : ''].filter(Boolean).join(' · ') || '遠端音訊'
        return D(
          'bd b0 r1 ov rel f fc fs0 acard',
          D(
            { c: 'f fa g4', s: { padding: '6px 36px 2px 6px' } },
            B(
              '!aplay f fa fj fs0',
              playing ? '⏸' : '▶',
              (e: MouseEvent) => {
                e.stopPropagation()
                togAudPrev(a)
              },
              { ap: String(!!playing), disabled: !a.blobUrl, al: `${playing ? '暫停' : '試聽'} @Audio${i + 1}` },
            ),
            B('!bg f1 m0 el s11 i2', SP('el dbk', a.name), () => openAudLB(i), {
              t: '檢視音訊詳情',
              s: { textAlign: 'left', padding: '2px' },
            }),
          ),
          B(
            '!ref-rm abs r1 f fa fj',
            '×',
            (e: MouseEvent) => {
              e.stopPropagation()
              removeAud(i)
            },
            { al: `移除 @Audio${i + 1}` },
          ),
          D(
            'mcard-nm f fa g4 fw',
            SP('spb', meta),
            a.unverifiedUrl ? SP('spb warn', '須確認直連音訊') : null,
            mkUploadBadge(a, 'audio'),
          ),
          B('!rtb aud w1 b2 fm tac', `@Audio${i + 1}`, () => insAt(E.prompt, `@Audio${i + 1}`, true)),
          D(
            'rmr f',
            B('!rmb f1 b1 i2', '←', () => moveAud(i, i - 1, true), { disabled: i === 0, al: `向左移 @Audio${i + 1}` }),
            B('!rmb f1 b1 i2', '→', () => moveAud(i, i + 1, true), {
              disabled: i === n - 1,
              al: `向右移 @Audio${i + 1}`,
            }),
          ),
        )
      }),
    )
  }

  function rPrev() {
    const p = S.prevVideo
    E.prevEmpty.hidden = !!p
    E.prevSlot.hidden = !p
    E.prevAddBox.hidden = !S.prevAddOpen
    E.prevPicker.hidden = !S.prevPickOpen
    if (S.prevPickOpen) E.prevPicker.replaceChildren(...[buildJobPicker('prev')].flat())
    if (!p) {
      E.prevSlot.replaceChildren()
      return
    }
    const iss = getVideoSpecIssues(p)
    const spCls = iss.blockers.length ? 'err' : iss.warnings.length ? 'warn' : p.w ? 'ok' : ''
    const onlyUnver = iss.warnings.length === 1 && p.unverifiedUrl
    const spLbl = iss.blockers.length
      ? p.detectedHtml
        ? 'HTML假檔'
        : '不合規'
      : iss.warnings.length
        ? onlyUnver
          ? '須確認直連 MP4'
          : '需轉檔'
        : fmtVidSpec(p)
    E.prevSlot.replaceChildren(
      D(
        'bd b0 r1 ov rel f fc pcard',
        D(
          { c: 'f fa g8', s: { padding: '6px 36px 6px 6px' } },
          B(
            '!rib r1 ov bd0 fs0',
            [
              p.thumbUrl
                ? h('img', { src: p.thumbUrl, alt: p.name })
                : SP({ c: 'f fa fj w1 fm i3 b1', s: { height: '100%' } }, 'PREV'),
            ],
            () => openVidLB(-1, 'prev'),
            { s: { width: '92px', height: '52px' }, al: '檢視續拍影片' },
          ),
          D(
            'f fc g4 m0 f1',
            SP('s12 bold el mono', p.name),
            D('f fa g4 fw', SP(`spb ${spCls}`, spLbl), mkUploadBadge(p, 'prev')),
          ),
        ),
        B(
          '!ref-rm abs r1 f fa fj',
          '×',
          (e: MouseEvent) => {
            e.stopPropagation()
            clearPrevVideo()
          },
          { al: '清除續拍影片' },
        ),
        B('!rtb prv w1 b2 fm tac', '+ 插入 the previous video', () => insAt(E.prompt, 'the previous video', true)),
      ),
    )
  }

  const resetLbMedia = () => {
    E.lightboxVideo.hidden = true
    try {
      E.lightboxVideo.pause()
      E.lightboxVideo.removeAttribute('src')
      E.lightboxVideo.load()
    } catch {}
    E.lightboxAudio.hidden = true
    try {
      E.lightboxAudio.pause()
      E.lightboxAudio.removeAttribute('src')
      E.lightboxAudio.load()
    } catch {}
    E.lightboxImg.hidden = true
    E.lightboxImg.removeAttribute('src')
    E.lightboxNote.hidden = true
    E.lightboxFfBox.hidden = true
    E.lightboxProg.hidden = true
  }

  const openLB = (i: number) => {
    const im = S.images[i]
    if (!im) return
    S.lbIdx = i
    S.lbKind = 'image'
    resetLbMedia()
    E.lightboxTitle.textContent = `@Image${i + 1} · ${im.name}`
    E.lightboxImg.hidden = false
    E.lightboxImg.src = im.dataUrl
    E.lightboxImg.alt = im.name
    E.lightboxInsertBtn.textContent = '插入標籤到劇本'
    E.lightboxRmBtn.textContent = '移除此圖片'
    const bad = (im.w && (im.w < 16 || im.w > 16384)) || (im.h && (im.h < 16 || im.h > 16384))
    E.lightboxMeta.replaceChildren(
      ...[
        SP(null, `尺寸：${im.w && im.h ? `${im.w}×${im.h}` : '未知'}`),
        SP(null, `大小：${fmtB(im.size)}`),
        SP(null, `格式：${im.type || '未知'}`),
        bad ? SP('warn', '警示：邊長超出 16–16384px') : null,
      ].filter(Boolean),
    )
    openDlg(E.lightboxModal, E.lightboxInsertBtn)
  }

  const openVidLB = (i: number, kind: 'video' | 'prev' = 'video') => {
    const v = kind === 'prev' ? S.prevVideo : S.videos[i]
    if (!v) return
    S.lbIdx = i
    S.lbKind = kind
    resetLbMedia()
    const tag = kind === 'prev' ? 'previous_video' : `@Video${i + 1}`
    E.lightboxTitle.textContent = `${tag} · ${v.name}`
    E.lightboxInsertBtn.textContent = kind === 'prev' ? '插入 the previous video' : `插入 ${tag}`
    E.lightboxRmBtn.textContent = kind === 'prev' ? '清除續拍影片' : '移除此影片'
    if (v.blobUrl) {
      E.lightboxVideo.hidden = false
      E.lightboxVideo.src = v.blobUrl
    } else {
      E.lightboxNote.hidden = false
      E.lightboxNote.textContent = '遠端影片受安全政策（media-src blob:）限制，唔會直接於燈箱串流播放。'
    }
    const iss = getVideoSpecIssues(v)
    const srcTxt =
      v.source === 'video_id'
        ? `video_id: ${v.videoId}`
        : v.source === 'file_id'
          ? `file_id: ${v.fileId}`
          : v.source === 'url'
            ? `URL: ${redact(v.url)}`
            : `本機檔案${v.fileId ? `（${v.fileId}）` : '（待上傳）'}`
    E.lightboxMeta.replaceChildren(
      ...[
        SP(null, `來源：${srcTxt}`),
        SP(null, `規格：${fmtVidSpec(v)}`),
        v.size ? SP(null, `大小：${fmtB(v.size)}`) : null,
        ...iss.blockers.map((x) => SP('warn', `阻擋：${x}`)),
        ...iss.warnings.map((x) => SP('warn', `提醒：${x}`)),
      ].filter(Boolean),
    )
    const canTranscode = (v.source === 'file' && !!v.file && !v.detectedHtml) || (v.source === 'url' && !!v.url)
    const hasIssues = iss.blockers.length > 0 || iss.warnings.length > 0
    if (hasIssues || canTranscode) {
      E.lightboxFfBox.hidden = false
      const engineHint = S.health?.ffmpeg ? '原生 FFmpeg' : '瀏覽器 FFmpeg.wasm'
      E.lightboxFfTitle.textContent = hasIssues
        ? `建議轉檔（嚴格 24fps CFR · 720p · 無旋轉 · 補齊整段 48kHz 音軌 · ${engineHint}）`
        : `重新標準化 MP4（如遇非 24fps 或音軌未覆蓋錯誤可按此重轉 · ${engineHint}）`
      E.lightboxFfCmd.textContent = buildFfmpegCmd(v, S.ratio)
      E.autoTranscodeBtn.hidden = !canTranscode
      E.autoTranscodeBtn.textContent = v.source === 'url' ? '⚡ 下載並一鍵轉 MP4' : '⚡ 一鍵自動轉 MP4'
      if (E.muteTranscodeBtn) {
        E.muteTranscodeBtn.hidden = !(v.source === 'file' && !!v.file && !v.detectedHtml)
      }
      if (E.lbMuxAudioBtn) {
        E.lbMuxAudioBtn.hidden = !(v.source === 'file' && !!v.file && !v.detectedHtml)
      }
      if (E.mergeDashAudioBtn) {
        E.mergeDashAudioBtn.hidden = !(v.source === 'file' && v.file && v.hasAudio === false)
      }
    }
    openDlg(E.lightboxModal, E.lightboxInsertBtn)
  }

  const openAudLB = (i: number) => {
    const a = S.audios[i]
    if (!a) return
    S.lbIdx = i
    S.lbKind = 'audio'
    resetLbMedia()
    E.lightboxTitle.textContent = `@Audio${i + 1} · ${a.name}`
    E.lightboxInsertBtn.textContent = `插入 @Audio${i + 1}`
    E.lightboxRmBtn.textContent = '移除此音訊'
    if (a.blobUrl) {
      E.lightboxAudio.hidden = false
      E.lightboxAudio.src = a.blobUrl
    } else {
      E.lightboxNote.hidden = false
      E.lightboxNote.textContent = '遠端音訊受安全政策（media-src blob:）限制，唔會直接於燈箱串流播放。'
    }
    const srcTxt =
      a.source === 'file_id'
        ? `file_id: ${a.fileId}`
        : a.source === 'url'
          ? `URL: ${redact(a.url)}`
          : `本機檔案${a.fileId ? `（${a.fileId}）` : '（待上傳）'}`
    E.lightboxMeta.replaceChildren(
      ...[
        SP(null, `來源：${srcTxt}`),
        typeof a.duration === 'number' ? SP(null, `片長：${a.duration.toFixed(1)}s`) : null,
        a.size ? SP(null, `大小：${fmtB(a.size)}`) : null,
        a.type ? SP(null, `格式：${a.type}`) : null,
        a.unverifiedUrl
          ? SP('warn', '提醒：外部連結未見常見音訊副檔名，請確認直接回傳音訊而非 HTML 網頁')
          : null,
      ].filter(Boolean),
    )
    openDlg(E.lightboxModal, E.lightboxInsertBtn)
  }

  const rMir = (el: HTMLElement, t: string) =>
    el.replaceChildren(...tagNodes(t, { img: 'ho', vid: 'hv', aud: 'ha', bad: 'hb' }, 'mark'), '\n')

  const rHl = () => {
    rMir(E.promptBackdrop, E.prompt.value)
    E.promptBackdrop.scrollTop = E.prompt.scrollTop
    if (!E.promptExpandModal.hidden) {
      rMir(E.expandBackdrop, E.promptExpandTa.value)
      E.expandBackdrop.scrollTop = E.promptExpandTa.scrollTop
    }
  }

  const insAt = (ta: HTMLTextAreaElement, txt: string, pad?: boolean) => {
    const s = ta.selectionStart ?? ta.value.length
    const e = ta.selectionEnd ?? ta.value.length
    const b = ta.value.slice(0, s)
    const a = ta.value.slice(e)
    const ins = `${pad && b && !/[\s，。；、：！？(（\n]$/.test(b) ? ' ' : ''}${txt}${
      pad && a && !/^[\s，。；、：！？)）\n]/.test(a) ? ' ' : ''
    }`
    if (b.length + ins.length + a.length > MAX_LEN) toast(`已達 ${MAX_LEN} 字上限，無法完整插入`, 'warn')
    ta.value = (b + ins + a).slice(0, MAX_LEN)
    const p = Math.min(MAX_LEN, s + ins.length)
    ta.focus()
    try {
      ta.setSelectionRange(p, p)
    } catch {}
    if (ta === E.promptExpandTa) E.prompt.value = ta.value
    onPrIn()
  }

  const fillTB = (el: HTMLElement, txt: string) => {
    const activeTa = () => (!E.promptExpandModal.hidden ? E.promptExpandTa : E.prompt)
    const usedI = new Set<number>()
    const usedV = new Set<number>()
    const usedA = new Set<number>()
    const ns: HTMLElement[] = extTags(txt).map((t) => {
      if (t.br) return SP('tgc if fa g4 r1 bd fm mi', `${t.tg}（原檔已刪）`)
      if (t.kind === 'image') {
        usedI.add(t.n)
        const ok = t.n >= 1 && t.n <= S.images.length
        return SP(`tgc if fa g4 r1 bd fm ${ok ? 'ok' : 'mi'}`, ok ? `${t.tg} ✓` : `${t.tg} 缺少圖片`)
      }
      if (t.kind === 'video') {
        usedV.add(t.n)
        const ok = t.n >= 1 && t.n <= S.videos.length
        return SP(`tgc if fa g4 r1 bd fm ${ok ? 'okv' : 'mi'}`, ok ? `${t.tg} ✓` : `${t.tg} 缺少影片`)
      }
      usedA.add(t.n)
      const ok = t.n >= 1 && t.n <= S.audios.length
      return SP(`tgc if fa g4 r1 bd fm ${ok ? 'oka' : 'mi'}`, ok ? `${t.tg} ✓` : `${t.tg} 缺少音訊`)
    })
    for (let i = 1; i <= S.images.length; i += 1) {
      if (!usedI.has(i)) ns.push(B('!tgc in if fa g4 r1 bd fm b0 i2', `+ @Image${i}`, () => insAt(activeTa(), `@Image${i}`, true)))
    }
    for (let i = 1; i <= S.videos.length; i += 1) {
      if (!usedV.has(i)) ns.push(B('!tgc in if fa g4 r1 bd fm b0 i2', `+ @Video${i}`, () => insAt(activeTa(), `@Video${i}`, true)))
    }
    for (let i = 1; i <= S.audios.length; i += 1) {
      if (!usedA.has(i)) ns.push(B('!tgc in if fa g4 r1 bd fm b0 i2', `+ @Audio${i}`, () => insAt(activeTa(), `@Audio${i}`, true)))
    }
    if (S.prevVideo) {
      if (/previous\s+video/i.test(txt)) ns.push(SP('tgc if fa g4 r1 bd fm okp', 'the previous video ✓'))
      else ns.push(B('!tgc in if fa g4 r1 bd fm b0 i2', '+ the previous video', () => insAt(activeTa(), 'the previous video', true)))
    }
    el.hidden = !ns.length
    el.replaceChildren(...ns)
  }

  const rTagBar = () => {
    fillTB(E.tagBar, E.prompt.value)
    if (!E.promptExpandModal.hidden) fillTB(E.expandTagBar, E.promptExpandTa.value)
  }

  const closeAt = () => {
    S.atTa?.setAttribute('aria-expanded', 'false')
    S.atTa?.removeAttribute('aria-activedescendant')
    E.atPopup.hidden = true
    S.atList = []
    S.atTa = null
    S.atIdx = 0
    S.atQ = ''
  }

  const acceptAt = (k: number) => {
    const m = S.atList[k]
    const ta = S.atTa
    if (!m || !ta) return
    const p = ta.selectionStart ?? ta.value.length
    const mt = ta.value.slice(0, p).match(AT_RE)
    const st = p - (mt ? mt[0].length : 0)
    const tg = `${m.tag} `
    if (st + tg.length + (ta.value.length - p) > MAX_LEN) toast('已達 32,000 字上限', 'warn')
    ta.value = (ta.value.slice(0, st) + tg + ta.value.slice(p)).slice(0, MAX_LEN)
    if (ta === E.promptExpandTa) E.prompt.value = ta.value
    closeAt()
    ta.focus()
    try {
      ta.setSelectionRange(st + tg.length, st + tg.length)
    } catch {}
    onPrIn()
  }

  const uAt = (ta: HTMLTextAreaElement, keep?: boolean) => {
    const p = ta.selectionStart
    if (p == null || (!S.images.length && !S.videos.length && !S.audios.length)) return closeAt()
    const mt = ta.value.slice(0, p).match(AT_RE)
    if (!mt) return closeAt()
    const q = mt[1]!.toLowerCase()
    if (!keep && q !== S.atQ) {
      S.atIdx = 0
      S.atQ = q
    }
    const all: AtOption[] = [
      ...S.images.map((im, i) => ({ tag: `@Image${i + 1}`, name: im.name, thumbUrl: im.thumbUrl, badge: 'IMG' })),
      ...S.videos.map((v, i) => ({ tag: `@Video${i + 1}`, name: v.name, thumbUrl: v.thumbUrl, badge: 'VID' })),
      ...S.audios.map((a, i) => ({ tag: `@Audio${i + 1}`, name: a.name, thumbUrl: null, badge: 'AUD' })),
    ]
    S.atList = all.filter((x) => !q || x.tag.slice(1).toLowerCase().includes(q) || x.name.toLowerCase().includes(q))
    if (!S.atList.length) return closeAt()
    S.atTa = ta
    S.atIdx = Math.max(0, Math.min(S.atIdx, S.atList.length - 1))
    E.atPopup.replaceChildren(
      ...S.atList.map((x, k) =>
        h(
          'button',
          {
            type: 'button',
            id: `atOpt-${k}`,
            c: `ato w1 f fa g8 r1 s12${k === S.atIdx ? ' active' : ''}`,
            role: 'option',
            'aria-selected': String(k === S.atIdx),
            onmousedown: (e: MouseEvent) => {
              e.preventDefault()
              acceptAt(k)
            },
          },
          x.thumbUrl ? h('img', { src: x.thumbUrl, alt: '', c: 'r1 bd' }) : SP('fm i3 s11', x.badge),
          SP('el', `${x.tag} · ${x.name}`),
        ),
      ),
    )
    ta.setAttribute('aria-expanded', 'true')
    ta.setAttribute('aria-activedescendant', `atOpt-${S.atIdx}`)
    const r = ta.getBoundingClientRect()
    Object.assign(E.atPopup.style, {
      left: `${Math.max(8, Math.min(window.innerWidth - 290, r.left + 8))}px`,
      top: `${r.top > 220 ? r.top - Math.min(200, S.atList.length * 36 + 10) - 4 : r.bottom + 4}px`,
    })
    E.atPopup.hidden = false
  }

  const onPrIn = () => {
    const l = E.prompt.value.length
    ;[E.promptCount, E.expandCount].forEach((e) => {
      e.textContent = `${l} / ${MAX_LEN}`
      e.classList.toggle('warn', l >= MAX_LEN)
    })
    if (!E.promptExpandModal.hidden && E.promptExpandTa.value !== E.prompt.value) {
      E.promptExpandTa.value = E.prompt.value
    }
    rTagBar()
    rHl()
    rChips()
    rSub()
    evaluateSmartIntent()
    uRoll()
    saveDraft()
  }

  const bindTa = (ta: HTMLTextAreaElement, bd: HTMLElement) => {
    on(ta, 'input', () => {
      if (ta === E.promptExpandTa) E.prompt.value = ta.value
      onPrIn()
      uAt(ta)
    })
    on(ta, 'scroll', () => {
      bd.scrollTop = ta.scrollTop
    })
    on(ta, 'keydown', (ev) => {
      const e = ev as KeyboardEvent
      if (E.atPopup.hidden) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        S.atIdx = (S.atIdx + (e.key === 'ArrowDown' ? 1 : -1) + S.atList.length) % S.atList.length
        uAt(ta, true)
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        acceptAt(S.atIdx)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeAt()
      }
    })
    on(ta, 'keyup', (ev) => {
      const e = ev as KeyboardEvent
      if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab'].includes(e.key)) uAt(ta)
    })
    on(ta, 'blur', () => setTimeout(closeAt, 120))
    on(ta, 'paste', (ev) => {
      const e = ev as ClipboardEvent
      const t = e.clipboardData?.getData('text') || ''
      const sl = (ta.selectionEnd || 0) - (ta.selectionStart || 0)
      if (ta.value.length - sl + t.length > MAX_LEN) toast('貼上文字超出 32,000 字上限，尾段會截斷', 'warn')
    })
  }

  const rChips = () => {
    const cur = E.prompt.value
    const mk = (ph: string, cu: boolean, ci: number) => {
      const core = ph.split(' (')[0]!
      const used = cur.includes(core)
      const bt = B('!dc i2 s11', `${used ? '✓ ' : '+ '}${ph}`, () => {
        const p = E.prompt.selectionStart ?? E.prompt.value.length
        const bf = E.prompt.value.slice(0, p)
        let sep = bf && !/[\s，。；、：！？\n]$/.test(bf) ? '，' : ''
        if (S.chipCat === 'audio' && !/音效[：:]/.test(bf.slice(-30))) sep = bf ? '。音效：' : '音效：'
        insAt(E.prompt, sep + core, false)
      })
      const wr = D(`dcw if fa r1 bd b0 ov${used ? ' used' : ''}`, bt)
      if (cu) {
        const ed = B(
          '!dir-chip-edit',
          '✎',
          () => {
            let dn = false
            const cm = () => {
              if (dn) return
              dn = true
              const nv = ip.value.trim()
              if (nv && nv !== ph) {
                S.chips[S.chipCat][ci] = nv
                const r = ls.s(K.chips, JSON.stringify(S.chips))
                toast(r.ok ? '已更新自訂詞' : '未能同步儲存修改', r.ok ? 'ok' : 'warn')
              }
              rChips()
            }
            const ip = h('input', {
              type: 'text',
              c: 'dir-chip-edit-input b2',
              maxLength: 160,
              value: ph,
              al: '修改自訂詞',
              onblur: cm,
              onkeydown: (ev: KeyboardEvent) => {
                if (ev.key === 'Enter') {
                  ev.preventDefault()
                  cm()
                } else if (ev.key === 'Escape') {
                  ev.preventDefault()
                  dn = true
                  rChips()
                }
              },
            })
            wr.replaceChild(ip, bt)
            ed.hidden = true
            ip.focus()
            ip.select()
          },
          { t: '編輯自訂詞', al: `編輯自訂詞 ${ph}` },
        )
        wr.append(
          ed,
          B(
            '!dir-chip-del',
            '×',
            () => {
              S.chips[S.chipCat].splice(ci, 1)
              if (!ls.s(K.chips, JSON.stringify(S.chips)).ok) toast('未能同步刪除至本機儲存', 'warn')
              rChips()
            },
            { al: `刪除自訂詞 ${ph}` },
          ),
        )
      }
      return wr
    }
    E.chipRow.replaceChildren(
      ...(CHIPS[S.chipCat] || []).map((p) => mk(p, false, -1)),
      ...(S.chips[S.chipCat] || []).map((p, i) => mk(p, true, i)),
    )
  }

  const addChip = () => {
    const v = E.customChipInput.value.trim()
    if (!v) return
    const b = (S.chips[S.chipCat] ??= [])
    if (!b.includes(v)) {
      b.unshift(v)
      S.chips[S.chipCat] = b.slice(0, 40)
    }
    const r = ls.s(K.chips, JSON.stringify(S.chips))
    E.customChipInput.value = ''
    rChips()
    toast(
      r.ok ? `已存入「${CAT_LBL[S.chipCat] || S.chipCat}」詞庫` : `已暫存於今次分頁，未能寫入本機儲存（${r.reason}）`,
      r.ok ? 'ok' : 'warn',
    )
  }

  const reqAct = (a: PendingPromptAction) => {
    if (!E.prompt.value.trim()) return execAct(a, 'replace')
    S.pending = a
    E.promptConfirmMsg.textContent = `劇本已有內容，套用${a.label}：`
    E.promptConfirm.hidden = false
    E.confirmReplaceBtn.focus()
  }

  const execAct = (a: PendingPromptAction, mode: 'replace' | 'append') => {
    pushUndo(`套用${a.label}`)
    if (mode === 'append') {
      const m = `${E.prompt.value.trim() ? E.prompt.value.trim() + '\n' : ''}${a.text}`
      if (m.length > MAX_LEN) toast('追加後超過 32,000 字，已截斷尾段', 'warn')
      E.prompt.value = m.slice(0, MAX_LEN)
      if (a.restoreRefs) toast('尾段追加模式保留現有參考圖與規格', '')
    } else {
      const rw = String(a.text || '')
      if (rw.length > MAX_LEN) toast('內容超過 32,000 字，已截斷尾段', 'warn')
      E.prompt.value = rw.slice(0, MAX_LEN)
      if (a.ratio) setRatio(a.ratio)
      if (a.duration) setDur(a.duration)
      a.restoreRefs?.()
    }
    E.promptConfirm.hidden = true
    S.pending = null
    onPrIn()
    toast(`已套用${a.label}`, 'ok', { actionLabel: '復原', onAction: restoreUndo })
  }

  const setRatio = (v: string, sil?: boolean) => {
    S.ratio = getR(v).ratio
    ;[...E.ratioGrid.children].forEach((b: HTMLElement) => {
      const a = b.dataset.ratio === S.ratio
      b.classList.toggle('active', a)
      b.setAttribute('aria-checked', String(a))
      b.tabIndex = a ? 0 : -1
    })
    const ro = getR(S.ratio)
    E.ratioMeta.textContent = `${ro.w}×${ro.h}`
    if (E.omniSpecRatios) {
      ;[...E.omniSpecRatios.children].forEach((b: HTMLElement) => {
        b.classList.toggle('active', b.dataset.ratio === S.ratio)
      })
    }
    if (!sil) {
      savePrefs()
      saveDraft()
    }
    syncG()
    uHud()
    uRoll()
    if (typeof rDirectorCanvas === 'function') rDirectorCanvas()
    schedLay()
  }

  const uDurUI = () => {
    const pct = `${(((S.duration - 4) / 26) * 100).toFixed(1)}%`
    E.durVal.textContent = String(S.duration)
    E.durationRange.style.setProperty('--pct', pct)
    ;[...E.durPresets.children].forEach((b: HTMLElement) =>
      b.classList.toggle('active', Number(b.dataset.sec) === S.duration),
    )
    if (E.omniDurRange) {
      E.omniDurRange.value = String(S.duration)
      E.omniDurRange.style.setProperty('--pct', pct)
    }
    if (E.omniDurVal) E.omniDurVal.textContent = `${S.duration}s`
    if (E.omniSpecDurs) {
      ;[...E.omniSpecDurs.children].forEach((b: HTMLElement) =>
        b.classList.toggle('active', Number(b.dataset.sec) === S.duration),
      )
    }
    E.costNote.classList.toggle('hi', S.duration >= 20)
    E.costNote.lastElementChild.textContent =
      S.duration >= 20 ? '長片（≥20s）額度消耗較高' : '片長愈長，額度消耗愈高'
  }

  const setDur = (s: number | string, sil?: boolean) => {
    S.duration = Math.min(30, Math.max(4, parseInt(String(s), 10) || 10))
    E.durationRange.value = String(S.duration)
    uDurUI()
    if (!sil) {
      savePrefs()
      saveDraft()
    }
    uHud()
    uRoll()
    if (typeof rDirectorCanvas === 'function') rDirectorCanvas()
  }

  const valRoll = (opts?: { omitVideos?: boolean }): string | null => {
    const omitVideos = Boolean(opts?.omitVideos)
    if (!E.prompt.value.trim()) return '請先輸入鏡頭劇本'
    if (totB() > MAX_TOT_B) return '參考圖總體積超過 120 MB 上限'
    if (!omitVideos && S.videos.length > MAX_VID) return `參考影片超過 ${MAX_VID} 段上限`
    if (S.audios.length > MAX_AUD) return `參考音訊超過 ${MAX_AUD} 段上限`
    if (sumAudB() > MAX_AUD_TOT_B) return '參考音訊總大小超過 128 MiB 上限'
    if (!omitVideos) {
      for (const v of allInVideos()) {
        const iss = getVideoSpecIssues(v)
        if (iss.blockers.length) return `${v.name}：${iss.blockers[0]}`
      }
      const totSec = sumVidSec()
      if (totSec > VID_TOL_MAX) {
        return `輸入影片總長 ${totSec.toFixed(1)}s 超過官方上限 ${MAX_IN_VID_SEC}s（含續拍）`
      }
    }
    for (const t of extTags(E.prompt.value)) {
      if (t.br) return `劇本含已刪除參考素材：${t.tg}`
      if (t.kind === 'image' && (t.n < 1 || t.n > S.images.length)) {
        return `${t.tg} 冇對應參考圖（現有 ${S.images.length} 張）`
      }
      if (t.kind === 'video') {
        if (omitVideos) return '純圖零污染模式（不送原片）下劇本不可包含 @Video 標籤'
        if (t.n < 1 || t.n > S.videos.length) {
          return `${t.tg} 冇對應參考影片（現有 ${S.videos.length} 段）`
        }
      }
      if (t.kind === 'audio' && (t.n < 1 || t.n > S.audios.length)) {
        return `${t.tg} 冇對應參考音訊（現有 ${S.audios.length} 段）`
      }
    }
    return null
  }

  const shouldOmitVideosForProRoll = (): boolean =>
    typeof OMNI !== 'undefined'
    && OMNI.transferMode === 'script_only_i2v'
    && S.images.length > 0
    && S.videos.length > 0
    && !/@Video\d+/i.test(E.prompt?.value || '')

  const uRoll = () => {
    const ac = runCnt()
    const pr = E.prompt.value.trim() ? valRoll({ omitVideos: shouldOmitVideosForProRoll() }) : null
    const v = validateBaseUrl(S.baseUrl)
    const mode = getModeLabel()
    const cnts =
      [
        S.images.length ? `圖${S.images.length}` : '',
        S.videos.length ? `片${S.videos.length}` : '',
        S.audios.length ? `音${S.audios.length}` : '',
        S.prevVideo ? '續1' : '',
      ]
        .filter(Boolean)
        .join(' ') || '0 素材'
    const totSec = sumVidSec()
    const inNote = allInVideos().length ? ` · 入片${totSec > 0 ? `${totSec.toFixed(0)}s` : '?'}(計費)` : ''
    E.rollMeta.classList.toggle('err', !!pr)
    E.rollSpec.textContent =
      pr
      || `${mode.text} · ${S.ratio} · ${S.duration}s · ${cnts}${inNote}${ac ? ` · ${ac} 進行中` : ''}${
        S.duration >= 20 ? ' · 長片較耗額度' : ''
      }`
    E.globalLed.className = ac
      ? 'led rc'
      : S.token.trim() && !v.ok
        ? 'led err'
        : v.ok && (v.isOfficial || v.isBuiltinProxy) && S.verified
          ? 'led ok'
          : S.token.trim()
            ? 'led am'
            : 'led'
  }

  function uHud() {
    const t = actT()
    const ro = getR(t?.ratio || S.ratio)
    const sec = sDur(t?.actualDur || t?.duration || S.duration, S.duration)
    const shotTitle = t ? `鏡 ${p2(t.num)}` : '新鏡頭'
    const fpsPart =
      t?.status === 'completed' && t.detectedFps && t.detectedFps !== S.fps ? ` · ~${t.detectedFps}fps` : ''
    E.hudTelemetry.textContent = `${shotTitle} · ${ro.ratio} · ${sec}s · ${ro.w}×${ro.h}${fpsPart}`
    E.backToStandbyBtn.hidden = !t
    const w: string[] = []
    if (t?.status === 'completed') {
      if (t.actualW && t.actualH && (Math.abs(t.actualW - ro.w) > 16 || Math.abs(t.actualH - ro.h) > 16)) {
        w.push(`${t.actualW}×${t.actualH}`)
      }
      if (typeof t.actualDur === 'number' && Number.isFinite(t.actualDur) && t.actualDur > 0 && Math.abs(t.actualDur - sec) > 0.5) {
        w.push(`${t.actualDur.toFixed(1)}s ≠ ${sec}s`)
      }
    }
    E.hudMismatchWarn.hidden = !w.length
    if (w.length) E.hudMismatchWarn.textContent = `實解 ${w.join(' · ')}`
    const [c, ld, tx] = !t
      ? ['stby', '', '待命']
      : t.status === 'queued' || t.status === 'submitting'
        ? ['queue', 'ap2', '排隊中']
        : isRun(t)
          ? ['rec', 'rc', t.status === 'downloading' ? '下載中' : '算圖中']
          : t.status === 'completed'
            ? ['play', 'ok', '放映中']
            : t.status === 'failed'
              ? ['err', 'err', '失敗']
              : ['', '', '已暫停']
    E.tallyChip.className = `tly if fa g6 r1 bd b2 i2 fs0 fm ${c}`.trim()
    E.tallyLed.className = `led ${ld}`.trim()
    E.tallyText.textContent = tx
  }

  const rSub = () => {
    const tx = E.prompt.value.trim()
    E.standbySubtitle.classList.toggle('htx', !!tx)
    if (!tx) E.standbySubtitle.textContent = '劇本預覽會喺度即時顯示…'
    else E.standbySubtitle.replaceChildren(...tagNodes(tx, { img: 'htg', vid: 'htgv', aud: 'htga', bad: 'hmi' }))
  }

  function rStby() {
    E.slateTake.textContent = p2(S.takeSeq + 1)
    const mode = getModeLabel()
    E.standbyModeBadge.className = `mdbd ${mode.cls}`.trim()
    E.standbyModeBadge.textContent = mode.text
    E.standbyRefMeta.textContent =
      `圖 ${S.images.length} · 片 ${S.videos.length} · 音 ${S.audios.length}` + (S.prevVideo ? ' · 續' : '')
    const tk = S.token.trim()
    const v = validateBaseUrl(S.baseUrl)
    const isDrivePair = S.images.length > 0 && S.videos.length > 0
    const allItems = [
      ...S.images.map((im, i) => ({
        tag: isDrivePair && i === 0 ? '參考圖 · @Image1' : `@Image${i + 1}`,
        cls: '',
        name: im.name,
        thumbUrl: im.dataUrl || im.thumbUrl,
        w: im.w,
        h: im.h,
        fallback: '無預覽縮圖',
        onOpen: () => openLB(i),
      })),
      ...S.videos.map((vd, i) => ({
        tag: isDrivePair && i === 0 ? '動作影片 · @Video1' : `@Video${i + 1}`,
        cls: 'vid',
        name: vd.name,
        thumbUrl: vd.thumbUrl,
        w: vd.w,
        h: vd.h,
        fallback: vd.source === 'video_id' ? 'ID' : 'VIDEO',
        onOpen: () => openVidLB(i, 'video'),
      })),
      ...S.audios.map((au, i) => ({
        tag: `@Audio${i + 1}`,
        cls: 'aud',
        name: au.name,
        thumbUrl: null as string | null,
        w: 4,
        h: 3,
        fallback: 'AUDIO',
        onOpen: () => openAudLB(i),
      })),
      ...(S.prevVideo
        ? [
            {
              tag: 'Prev',
              cls: 'prv',
              name: S.prevVideo.name,
              thumbUrl: S.prevVideo.thumbUrl,
              w: S.prevVideo.w,
              h: S.prevVideo.h,
              fallback: 'PREV',
              onOpen: () => openVidLB(-1, 'prev'),
            },
          ]
        : []),
    ]
    if (!allItems.length) {
      E.standbyEmpty.hidden = false
      E.standbyCollage.hidden = true
      E.standbyCollage.dataset.layout = 'empty'
      E.standbyCollage.replaceChildren()
      const trusted = v.ok && (v.isOfficial || v.isBuiltinProxy)
      const activePersonaCast = typeof getActiveCanvasCast === 'function' ? getActiveCanvasCast() : null
      const [mk, tt, sh] =
        !tk || !v.ok
          ? ['步驟 1 / 2 · 未連線', '先設定 API Key 即可開拍', true]
          : !S.verified && !trusted
            ? ['步驟 2 / 2 · 代理未驗證', '建議先驗證自訂代理再開拍', true]
            : !S.verified && trusted && !/^LLM_/.test(tk)
              ? ['步驟 1 / 2 · 格式有誤', 'API Key 格式似有誤，請驗證', true]
              : !S.verified && trusted
                ? ['步驟 2 / 2 · 尚未驗證連線', '建議先驗證 API Key 再開拍', true]
                : !S.proMode && activePersonaCast
                  ? [`✦ 已套用角色人設「${activePersonaCast.name}」`, '拖入今次新造型圖與動作影片即可開拍', false]
                  : !S.proMode
                    ? ['✦ AI 導演畫布就緒', '拖片落角色頭像即拍，或喺下方講一句', false]
                    : ['步驟 2 / 2 · 觀景窗就緒', '輸入劇本，隨時開拍', false]
      E.standbyMark.textContent = mk
      E.standbyTitle.textContent = tt
      E.standbyAuthCta.hidden = !sh
      if (E.standbyAuthDesc) E.standbyAuthDesc.hidden = !sh
    } else {
      const cap = Math.min(8, allItems.length)
      const shown = allItems.slice(0, cap)
      const itemArs = shown.map((it) =>
        it.w > 0 && it.h > 0 ? Math.max(0.42, Math.min(2.4, it.w / it.h)) : 4 / 3,
      )
      const collageLayout =
        cap === 1 && itemArs[0]! < 0.9
          ? 'single-portrait'
          : cap === 2 && itemArs[0]! < 0.9 && itemArs[1]! < 0.9
            ? 'dual-portrait'
            : cap === 2
              ? 'pair'
              : 'grid'
      E.standbyEmpty.hidden = true
      E.standbyCollage.hidden = false
      E.standbyCollage.className = `mcol w1 g8 c${Math.min(4, cap)}`
      E.standbyCollage.dataset.layout = collageLayout
      E.standbyCollage.replaceChildren(
        ...shown.map((it, i) => {
          const ar = itemArs[i]!
          const orient = ar < 0.9 ? 'portrait' : ar > 1.1 ? 'landscape' : 'square'
          return B(
            '!cit rel w1 bd2 r1 ov',
            [
              it.thumbUrl ? h('img', { src: it.thumbUrl, alt: it.name }) : SP('f fa fj w1 fm i3 b1', it.fallback),
              SP(`ctg abs bd2 r1 fm ${it.cls}`.trim(), it.tag),
              i === cap - 1 && allItems.length > cap ? D('cmr ins f fa fj', `+${allItems.length - cap}`) : null,
            ],
            it.onOpen,
            {
              al: `檢視 ${it.tag}`,
              d: { orient },
              s: { '--item-ar': ar.toFixed(4) },
            },
          )
        }),
      )
    }
    rSub()
    schedLay()
    evaluateSmartIntent()
  }

  const classifyTakeFailure = (t: TakeItem): 'media_spec' | 'policy' | 'transient' | null => {
    const err = t.error || ''
    if (!err) return null
    const hasLocalVid = Boolean(
      t.vidRefs?.some((v) => v.source === 'file' && !!v.file && !v.detectedHtml)
      || (t.prevVideo && t.prevVideo.source === 'file' && !!t.prevVideo.file && !t.prevVideo.detectedHtml),
    )
    if (
      hasLocalVid
      && /24\s*fps|480\/19|runs at|audio does not cover|unsupported media type|invalid_reference|\bmov\b|rotation|旋轉|vfr|可變幀率/i.test(
        err,
      )
    ) {
      return 'media_spec'
    }
    if (/content_policy|moderation|real_person|safety|block_reasons|violat|policy|nsfw|unsafe/i.test(err)) {
      return 'policy'
    }
    if (/429|500|502|503|504|可重試|timeout|network|overloaded|rate.?limit/i.test(err)) {
      return 'transient'
    }
    return null
  }

  const rMon = (t: TakeItem) => {
    const er = t.status === 'failed'
    const dt = t.status === 'detached'
    const st = t.phaseStep ?? 0
    const lb: Record<string, string> = {
      submitting: t.uploadStatus || '提交請求中…',
      queued: '伺服器排隊中…',
      in_progress: 'AI 算圖生成中…',
      downloading: t.uploadStatus || '下載成片中…',
      failed: '生成失敗',
      detached: '已停止輪詢',
    }
    E.modeMonitor.classList.toggle('ie', er)
    E.modeMonitor.classList.toggle('id', dt)
    E.monPhaseLabel.textContent = lb[t.status] || '處理中'
    E.monKicker.className = `mmk if fa${er ? ' err' : dt ? ' dt' : ''}`
    E.monLed.className = `led ${er ? 'err' : dt ? '' : t.status === 'queued' ? 'ap2' : 'rc'}`.trim()
    E.monTc.textContent = fmtEl(t.elapsedMs || Date.now() - t.pollStartedAt)
    ;[...E.monPhases.children].forEach((e: HTMLElement, i: number) => {
      e.className = `pst f fc g4${er && i === st ? ' err' : i < st ? ' done' : i === st && isRun(t) ? ' active' : ''}`
    })
    E.monJobIdBtn.hidden = !t.jobId
    if (t.jobId) E.monJobIdText.textContent = t.jobId
    E.monMsg.hidden = !((er && t.error) || dt)
    if (!E.monMsg.hidden) {
      E.monMsg.className = `mmg i2${er ? ' err' : ''}`
      E.monMsg.textContent = er
        ? t.error
        : t.error || '已停止本頁查詢。伺服器仍可能繼續生成及扣費，可隨時重新輪詢。'
    }
    const mItems = [
      ...(t.refs || []).map((r, i) => ({ cls: '', tag: `@${i + 1}`, thumbUrl: r.thumbUrl })),
      ...(t.vidRefs || []).map((r, i) => ({ cls: 'vid', tag: `V${i + 1}`, thumbUrl: r.thumbUrl })),
      ...(t.audRefs || []).map((_, i) => ({ cls: 'aud', tag: `A${i + 1}`, thumbUrl: null as string | null })),
      ...(t.prevVideo ? [{ cls: 'prv', tag: 'PREV', thumbUrl: t.prevVideo.thumbUrl }] : []),
    ]
    E.monRefs.hidden = !mItems.length
    if (mItems.length) {
      const cap = Math.min(8, mItems.length)
      E.monRefs.replaceChildren(
        ...[
          ...mItems
            .slice(0, cap)
            .map((r) =>
              D(
                `mri rel r1 ov bd2 b2 f fa fj ${r.cls}`.trim(),
                r.thumbUrl ? h('img', { src: r.thumbUrl, alt: r.tag }) : null,
                SP(null, r.tag),
              ),
            ),
          mItems.length > cap ? SP('mrm fm i2 r1 bd b2', `+${mItems.length - cap}`) : null,
        ].filter(Boolean),
      )
    }
    const failKind = er ? classifyTakeFailure(t) : null
    const healBtn =
      failKind === 'media_spec'
        ? B('bsm auth-cta', t._healing ? '修復影片規格中…' : '⚡ 一鍵修復影片規格並重拍', () => void healSpecFailedTake(t), {
            id: 'monHealSpecBtn',
            disabled: Boolean(t._healing || S.submitting),
          })
        : failKind === 'policy'
          ? B('bsm auth-cta', t._healing ? 'AI 改寫鏡頭單中…' : '✦ AI 改寫合規鏡頭單重試', () => void healPolicyFailedTake(t), {
              id: 'monHealPolicyBtn',
              disabled: Boolean(t._healing),
            })
          : failKind === 'transient'
            ? B('bsm auth-cta', '↻ 一鍵直接重拍', () => quickRetryFailedTake(t), {
                id: 'monQuickRetryBtn',
                disabled: Boolean(t._healing || S.submitting),
              })
            : null
    const ac = isRun(t)
      ? [B('bdn bsm', '停止輪詢', () => stopPoll(t))]
      : dt && t.jobId
        ? [B('bsm auth-cta', '重新輪詢', () => resumePoll(t)), B('bsm', '查看日誌', openConsole)]
        : [
            healBtn,
            B(healBtn ? 'bsm' : 'bsm auth-cta', healBtn ? '重用設定微調' : '重用設定重試', () => {
              applyTake(t)
              selTake(null)
            }),
            t.jobId ? B('bsm', '再查狀態', () => resumePoll(t)) : null,
            B('bsm bg', '查看日誌', openConsole),
          ]
    E.monActions.replaceChildren(...ac.filter(Boolean))
    E.monNote.textContent = isRun(t)
      ? '一般要等 1–4 分鐘。停止輪詢唔會取消伺服器生成或扣費。'
      : dt && t.jobId
        ? '工作 ID 已保留喺片場膠卷；停止期間伺服器仍可能繼續生成及扣費。'
        : '錯誤詳情已記錄於 API 請求日誌。'
  }

  const pauseQ = () => {
    try {
      if (!E.playerVideo.paused) E.playerVideo.pause()
    } catch {}
    stopFS()
  }

  function rStage() {
    const t = actT()
    uHud()
    const ip = !!(t?.status === 'completed' && t.blobUrl)
    if (!t) {
      pauseQ()
      clearAmb()
      E.playerVideo.removeAttribute('src')
      E.playerVideo.load()
    } else if (!ip) {
      pauseQ()
      clearAmb()
    }
    E.toastStack.classList.toggle('player-active', ip)
    E.guidesLayer.style.display = !t || ip ? '' : 'none'
    ;[E.guideThirdsBtn, E.guideSafeBtn, E.guideSocialBtn, E.guideCrossBtn, E.ambientBtn].forEach((b) => {
      b.disabled = !!t && !ip
    })
    if (!t || ip) syncG()
    if (!ip) E.stageFrame.classList.remove('ip')
    E.modeStandby.hidden = !!t
    E.modeMonitor.hidden = !t || ip
    E.modePlayer.hidden = !ip
    E.playerBar.hidden = !ip
    if (typeof rOmniPipe === 'function') rOmniPipe()
    if (typeof rDirectorCanvas === 'function') rDirectorCanvas()
    schedLay()
    if (!t) return rStby()
    if (!ip) return rMon(t)
    if (E.muxAudioBtn) E.muxAudioBtn.disabled = !t.blob
    if (E.revertAudioBtn) E.revertAudioBtn.hidden = !t.origBlob
    if (E.playerVideo.src !== t.blobUrl) {
      S.abIn = S.abOut = null
      uAb()
      Object.assign(E.playerVideo, {
        src: t.blobUrl,
        loop: S.loop,
        playbackRate: RATES[S.rateIdx],
        volume: S.volume / 100,
        muted: S.muted,
        currentTime: 0,
      })
      uTrans()
      E.playerVideo.play().catch?.(() => {})
    }
    fitG()
  }

  const selTake = (id: string | null) => {
    if (id !== S.activeId && typeof OMNI !== 'undefined') {
      OMNI.userPickedRatio = false
      OMNI.userPickedDur = false
      OMNI.promptManual = false
      OMNI.promptCollapsed = true
    }
    S.activeId = id
    rFilm()
    rStage()
  }

  const importLocalClipsToRail = async (files: FileList | File[]) => {
    const arr = [...(files || [])].filter(
      (f) => f && f.size > 0 && (/^video\//i.test(f.type) || /\.(?:mp4|mov|m4v|webm|mkv)$/i.test(f.name)),
    )
    if (!arr.length) {
      toast('請選取有效影片檔（MP4 / MOV / WebM）', 'warn')
      return
    }
    const imported: TakeItem[] = []
    for (const f of arr) {
      try {
        const probed = await probeVideoFile(f)
        if (probed.detectedHtml) {
          toast(`檔案無效（非影片）：${f.name}`, 'err')
          try {
            URL.revokeObjectURL(probed.blobUrl)
          } catch {}
          continue
        }
        const detectedRatio = probed.w && probed.h ? rFromSz(`${probed.w}x${probed.h}`) : null
        const t = mkTake('local', {
          status: 'completed',
          phaseStep: 4,
          prompt: '',
          ratio: detectedRatio || S.ratio,
          duration: probed.duration ? clampMotionDuration(probed.duration) : S.duration,
          actualW: probed.w || undefined,
          actualH: probed.h || undefined,
          actualDur: probed.duration || undefined,
          size: probed.w && probed.h ? `${probed.w}x${probed.h}` : '',
          modeLabel: f.name,
          blobUrl: probed.blobUrl,
          blob: f,
          posterUrl: probed.thumbUrl,
        })
        S.takes.unshift(t)
        imported.push(t)
      } catch (e: any) {
        toast(`匯入失敗（${f.name}）：${e?.message || e}`, 'err')
      }
    }
    if (!imported.length) return
    rFilm()
    if (typeof rLibSession === 'function') rLibSession()
    if (!actT() && !(typeof CMP !== 'undefined' && CMP.open)) {
      selTake(imported[0]!.localId)
    }
    toast(`已匯入 ${imported.length} 段本機片段至分鏡欄（可勾選 2 段並排對比）`, 'ok')
  }

  function rFilm() {
    if (typeof pruneCompareSelection === 'function') pruneCompareSelection()
    const localRefVids = S.videos.filter((v) => v.source === 'file' && !!v.file && !v.detectedHtml)
    const totalClips = S.takes.length + localRefVids.length
    if (E.filmstripDock) E.filmstripDock.classList.toggle('has-takes', totalClips > 0)
    E.reelCountMeta.textContent = String(totalClips)
    if (E.leftRailTogBadge) {
      E.leftRailTogBadge.textContent = String(totalClips)
      E.leftRailTogBadge.hidden = totalClips === 0
    }
    if (E.filmstripEmpty) E.filmstripEmpty.hidden = totalClips > 0
    E.newTakeWrap.classList.toggle('active', S.activeId === null && !(typeof CMP !== 'undefined' && CMP.open))
    qa('.tkc:not(.inw), .rail-sub-hd', E.filmstripList).forEach((n) => n.remove())

    const selectedIds: string[] = typeof CMP !== 'undefined' ? CMP.selectedIds : []

    const mkSelectChk = (clipId: string, label: string, selIdx: number) =>
      B(
        `!tkc-chk fs0 f fa fj${selIdx >= 0 ? ' checked' : ''}`,
        selIdx >= 0 ? ci('check', 'ci-12') : null,
        (ev: MouseEvent) => {
          ev.stopPropagation()
          toggleCompareSelect(clipId)
        },
        {
          role: 'checkbox',
          'aria-checked': String(selIdx >= 0),
          ap: String(selIdx >= 0),
          al: `選取 ${label} 作並排對比`,
          t: selIdx >= 0 ? '取消選取對比' : '勾選作並排對比（或 ⌘/Ctrl 點擊，最多 2 段）',
        },
      )

    S.takes.forEach((t) => {
      const clipId = t.status === 'completed' && t.blob ? `take:${t.localId}` : ''
      const selIdx = clipId ? selectedIds.indexOf(clipId) : -1
      const isLocalClip = t.localId.startsWith('local_') && Boolean(t.modeLabel)
      const shortTitle = isLocalClip
        ? formatChipStem(t.modeLabel || '', `片段 ${p2(t.num)}`, 14)
        : `鏡 ${p2(t.num)}`
      E.filmstripList.append(
        D(
          {
            c: `tkc rel fs0 r1 bd b1 f fa ov${S.activeId === t.localId ? ' active' : ''}${selIdx >= 0 ? ' cmp-sel' : ''}`,
            d: clipId ? { clipId } : undefined,
          },
          clipId ? mkSelectChk(clipId, shortTitle, selIdx) : null,
          B(
            '!tkm f1 m0 f fa g8',
            [
              D(
                'tkt r1 fs0 b0 bd f fa fj ov',
                t.posterUrl
                  ? h('img', { src: t.posterUrl, alt: '' })
                  : SP(
                      `led ${
                        isRun(t)
                          ? t.status === 'queued'
                            ? 'ap2'
                            : 'rc'
                          : t.status === 'completed'
                            ? 'ok'
                            : t.status === 'failed'
                              ? 'err'
                              : ''
                      }`.trim(),
                    ),
              ),
              D(
                'm0 f1 f fc',
                D(
                  'fm bold nw if fa g4',
                  SP('el', shortTitle),
                  t.origBlob ? SP('bgm-pip', '🎵') : null,
                  selIdx >= 0 ? SP('tkc-slot fm', selIdx === 0 ? 'A' : 'B') : null,
                ),
                D(
                  { c: 'fm i3 el', d: { tcFor: t.localId } },
                  isRun(t)
                    ? fmtEl(Date.now() - t.pollStartedAt).slice(3)
                    : t.status === 'completed'
                      ? `${sDur(t.actualDur || t.duration)}s${t.ratio ? ` · ${t.ratio}` : ''}`
                      : t.status === 'failed'
                        ? '失敗'
                        : '已暫停',
                ),
              ),
            ],
            (ev: MouseEvent) => {
              if ((ev.metaKey || ev.ctrlKey) && clipId) {
                ev.preventDefault()
                toggleCompareSelect(clipId)
                return
              }
              if (typeof CMP !== 'undefined' && CMP.open) {
                closeStageCompare({ clearSelection: false, restoreFocus: false })
              }
              selTake(t.localId)
              if (ev.detail > 0) (ev.currentTarget as HTMLElement | null)?.blur?.()
              if (railsNarrow) closeNarrowRails()
            },
            { al: `切換至 ${shortTitle}（⌘/Ctrl 點擊可多選對比）` },
          ),
          !isRun(t)
            ? B(
                '!trm fs0 i2 f fa fj',
                '×',
                () => {
                  const i = S.takes.findIndex((x) => x.localId === t.localId)
                  if (i < 0) return
                  if (t.blobUrl && E.playerVideo.src === t.blobUrl) {
                    pauseQ()
                    E.playerVideo.removeAttribute('src')
                    E.playerVideo.load()
                  }
                  if (t.blobUrl) {
                    try {
                      URL.revokeObjectURL(t.blobUrl)
                    } catch {}
                  }
                  S.takes.splice(i, 1)
                  if (S.activeId === t.localId) {
                    S.activeId = S.takes[Math.min(i, S.takes.length - 1)]?.localId || null
                  }
                  rFilm()
                  rStage()
                  if (typeof rLibSession === 'function') rLibSession()
                },
                { al: `移除 ${shortTitle}` },
              )
            : null,
        ),
      )
    })

    if (localRefVids.length) {
      E.filmstripList.append(D('rail-sub-hd fm i3 dir-only', '參考影片'))
      localRefVids.forEach((vd, vIdx) => {
        const clipId = `vid:${vd.id}`
        const selIdx = selectedIds.indexOf(clipId)
        const vLabel = formatChipStem(vd.name, `參考片 ${vIdx + 1}`, 14)
        const durTxt = vd.duration && Number.isFinite(vd.duration) ? `${Math.round(vd.duration)}s` : '本機'
        const vRatio = vd.w && vd.h ? rFromSz(`${vd.w}x${vd.h}`) : null
        E.filmstripList.append(
          D(
            {
              c: `tkc tkc-ref rel fs0 r1 bd b1 f fa ov${selIdx >= 0 ? ' cmp-sel' : ''}`,
              d: { clipId },
            },
            mkSelectChk(clipId, vLabel, selIdx),
            B(
              '!tkm f1 m0 f fa g8',
              [
                D(
                  'tkt r1 fs0 b0 bd f fa fj ov',
                  vd.thumbUrl ? h('img', { src: vd.thumbUrl, alt: '' }) : SP('fm i3', 'VID'),
                ),
                D(
                  'm0 f1 f fc',
                  D(
                    'fm bold nw if fa g4',
                    SP('el', vLabel),
                    selIdx >= 0 ? SP('tkc-slot fm', selIdx === 0 ? 'A' : 'B') : null,
                  ),
                  D('fm i3 el', `@Video${vIdx + 1} · ${durTxt}${vRatio ? ` · ${vRatio}` : ''}`),
                ),
              ],
              (ev: MouseEvent) => {
                if (ev.metaKey || ev.ctrlKey) {
                  ev.preventDefault()
                  toggleCompareSelect(clipId)
                  return
                }
                const origIdx = S.videos.findIndex((x) => x.id === vd.id)
                if (origIdx >= 0) openVidLB(origIdx, 'video')
              },
              { al: `檢視參考影片 ${vLabel}（⌘/Ctrl 點擊可多選對比）` },
            ),
          ),
        )
      })
    }

    if (typeof updateCompareCtaBars === 'function') updateCompareCtaBars()
  }

  const capPoster = (blob: Blob | null, jid?: string | null, done?: (u: string) => void) => {
    if (!blob) return
    const u = URL.createObjectURL(blob)
    const v = h('video', { muted: true, playsInline: true, preload: 'auto', src: u })
    let ok = false
    let tm: ReturnType<typeof setTimeout> | null = null
    const cl = () => {
      if (tm) clearTimeout(tm)
      try {
        v.pause()
        v.removeAttribute('src')
        v.load()
        URL.revokeObjectURL(u)
      } catch {}
    }
    const fn = () => {
      if (ok) return
      ok = true
      try {
        if (v.videoWidth > 0 && v.videoHeight > 0) {
          const c = h('canvas', { width: 240, height: Math.max(90, Math.round(240 * (v.videoHeight / v.videoWidth))) })
          c.getContext('2d')?.drawImage(v, 0, 0, c.width, c.height)
          const d = c.toDataURL('image/jpeg', 0.74)
          if (jid) {
            S.posters[jid] = d
            idb(idbP, 'posters', 'put', jid, d)
          }
          done?.(d)
        }
      } catch {}
      cl()
    }
    on(
      v,
      'loadeddata',
      () => {
        try {
          v.currentTime = Math.min(0.25, (v.duration || 1) * 0.1)
        } catch {
          fn()
        }
      },
      { once: true },
    )
    on(v, 'seeked', fn, { once: true })
    on(
      v,
      'error',
      () => {
        if (!ok) {
          ok = true
          cl()
        }
      },
      { once: true },
    )
    tm = setTimeout(fn, 3000)
  }

  const capTP = (t: TakeItem) => {
    if (t?.blob && !t.posterUrl) {
      capPoster(t.blob, t.jobId, (u) => {
        if (S.takes.includes(t)) {
          t.posterUrl = u
          rFilm()
          if (S.view === 'library') rLib()
        }
      })
    }
  }

  const ensureTick = () => {
    if (tickTimer || document.hidden) return
    tickTimer = setInterval(() => {
      let any = false
      S.takes.forEach((t) => {
        if (!isRun(t)) return
        any = true
        t.elapsedMs = Date.now() - t.pollStartedAt
        const s = E.filmstripList.querySelector(`[data-tc-for="${t.localId}"]`)
        if (s) s.textContent = fmtEl(t.elapsedMs).slice(3)
        if (S.activeId === t.localId && !E.modeMonitor.hidden) E.monTc.textContent = fmtEl(t.elapsedMs)
      })
      if (!any) {
        if (tickTimer) clearInterval(tickTimer)
        tickTimer = null
        uRoll()
      }
    }, 1000)
  }

  const endSub = (sid: number) => {
    if (S.submitSeq === sid) {
      S.submitting = false
      E.rollBtn.disabled = false
      uAuth()
    }
  }

  const syncLiveFileCache = (kind: 'video' | 'audio' | 'prev', id: number, fileId: string, fileOrigin: string) => {
    const target =
      kind === 'prev'
        ? S.prevVideo?.id === id
          ? S.prevVideo
          : null
        : (kind === 'audio' ? S.audios : S.videos).find((x) => x.id === id)
    if (target) {
      target.fileId = fileId
      target.fileOrigin = fileOrigin
    }
    if (kind === 'audio') rAuds()
    else if (kind === 'prev') rPrev()
    else rVids()
  }

  async function startGen(opts?: { omitVideos?: boolean }) {
    if (S.submitting) return
    const omitVideos = Boolean(opts?.omitVideos)
    const bv = authOk()
    if (!bv) return
    const pr = valRoll({ omitVideos })
    if (pr) {
      toast(pr, 'err')
      E.prompt.focus()
      return
    }
    const warnedVids = omitVideos ? [] : allInVideos().filter((v) => getVideoSpecIssues(v).warnings.length > 0)
    const warnLines = warnedVids.flatMap((v) => getVideoSpecIssues(v).warnings.map((w) => `${v.name}：${w}`))
    if (warnLines.length) {
      const allWarnedLocal = warnedVids.every((v) => v.source === 'file' && !!v.file && !v.detectedHtml)
      if (allWarnedLocal) {
        const ok = await askConfirm(
          '影片規格警示 · 可自動修復',
          `偵測到以下與官方規格不符項目，伺服器可能會拒絕：\n${warnLines.join('\n')}\n\n按「⚡ 自動修好並開拍」會即場自動轉成嚴格 24fps CFR 720p ＋ 48kHz 整段音軌 MP4 並直接提交，免開燈箱。`,
          '⚡ 自動修好並開拍',
        )
        if (!ok) return
        S.submitting = true
        E.rollBtn.disabled = true
        E.rollBtnLabel.textContent = '自動修復影片規格中…'
        const createdUrls: string[] = []
        try {
          const nextVideos = S.videos.slice()
          let nextPrev = S.prevVideo
          for (let i = 0; i < nextVideos.length; i += 1) {
            const v = nextVideos[i]!
            if (!getVideoSpecIssues(v).warnings.length || v.source !== 'file' || !v.file) continue
            const isMutedMotion = /_motion_/i.test(v.name)
            const res = await processor.transcodeVideoFile(v.file, {
              filename: v.name,
              ratio: 'auto',
              maxSec: 30,
              w: v.w,
              h: v.h,
              duration: v.duration,
              hasAudio: v.hasAudio,
              muteAudio: isMutedMotion,
              onProgress: (st, pct) => {
                E.rollBtnLabel.textContent = formatProgress(st, pct)
              },
              onLog: addLog,
            })
            const probed = await probeVideoFile(res.file)
            createdUrls.push(probed.blobUrl)
            nextVideos[i] = {
              id: ++vidSeq,
              source: 'file',
              file: res.file,
              blobUrl: probed.blobUrl,
              ownsBlobUrl: true,
              name: res.file.name,
              size: res.file.size,
              type: 'video/mp4',
              videoId: '',
              fileId: '',
              fileOrigin: '',
              url: '',
              w: probed.w,
              h: probed.h,
              duration: probed.duration,
              fps: probed.fps,
              isVfr: probed.isVfr ?? null,
              videoCodec: probed.videoCodec ?? null,
              videoStartGap: probed.videoStartGap ?? null,
              rotated: probed.rotated,
              rotDeg: probed.rotDeg,
              hasAudio: probed.hasAudio,
              audioIncomplete: probed.audioIncomplete,
              audioDur: probed.audioDur,
              audioLeadGap: probed.audioLeadGap,
              audioTailGap: probed.audioTailGap,
              detectedHtml: !!probed.detectedHtml,
              badContainer: !!probed.badContainer,
              isMov: !!probed.isMov,
              unverifiedUrl: false,
              thumbUrl: probed.thumbUrl,
              uploading: false,
            }
          }
          if (nextPrev && getVideoSpecIssues(nextPrev).warnings.length && nextPrev.source === 'file' && nextPrev.file) {
            const isMutedMotion = /_motion_/i.test(nextPrev.name)
            const res = await processor.transcodeVideoFile(nextPrev.file, {
              filename: nextPrev.name,
              ratio: 'auto',
              maxSec: 30,
              w: nextPrev.w,
              h: nextPrev.h,
              duration: nextPrev.duration,
              hasAudio: nextPrev.hasAudio,
              muteAudio: isMutedMotion,
              onProgress: (st, pct) => {
                E.rollBtnLabel.textContent = formatProgress(st, pct)
              },
              onLog: addLog,
            })
            const probed = await probeVideoFile(res.file)
            createdUrls.push(probed.blobUrl)
            nextPrev = {
              id: ++vidSeq,
              source: 'file',
              file: res.file,
              blobUrl: probed.blobUrl,
              ownsBlobUrl: true,
              name: res.file.name,
              size: res.file.size,
              type: 'video/mp4',
              videoId: '',
              fileId: '',
              fileOrigin: '',
              url: '',
              w: probed.w,
              h: probed.h,
              duration: probed.duration,
              fps: probed.fps,
              isVfr: probed.isVfr ?? null,
              videoCodec: probed.videoCodec ?? null,
              videoStartGap: probed.videoStartGap ?? null,
              rotated: probed.rotated,
              rotDeg: probed.rotDeg,
              hasAudio: probed.hasAudio,
              audioIncomplete: probed.audioIncomplete,
              audioDur: probed.audioDur,
              audioLeadGap: probed.audioLeadGap,
              audioTailGap: probed.audioTailGap,
              detectedHtml: !!probed.detectedHtml,
              badContainer: !!probed.badContainer,
              isMov: !!probed.isMov,
              unverifiedUrl: false,
              thumbUrl: probed.thumbUrl,
              uploading: false,
            }
          }
          pushUndo('開拍前自動修復影片規格')
          const oldV = S.videos.slice()
          const oldP = S.prevVideo
          S.videos = nextVideos
          S.prevVideo = nextPrev
          oldV.forEach(maybeRevokeBlob)
          if (oldP) maybeRevokeBlob(oldP)
          syncAllMedia()
          toast('⚡ 已自動修復影片規格，正準備開拍…', 'ok')
        } catch (err: any) {
          createdUrls.forEach((u) => {
            if (!isBlobInUse(u)) {
              try {
                URL.revokeObjectURL(u)
              } catch {}
            }
          })
          S.submitting = false
          E.rollBtn.disabled = false
          uAuth()
          toast(`自動修復失敗：${err?.message || err}`, 'err')
          return
        }
        S.submitting = false
      } else {
        const ok = await askConfirm(
          '影片規格警示',
          `偵測到以下與官方規格不符項目，伺服器可能會拒絕：\n${warnLines.join('\n')}\n\n建議先點開影片燈箱按「⚡ 一鍵自動轉 MP4」（24fps CFR、720p、無旋轉、48kHz 整段音軌）。是否仍要提交？`,
          '仍要提交',
        )
        if (!ok) return
      }
    }
    const refs = S.images.slice()
    const snapVids = omitVideos ? [] : S.videos.map((v) => cloneVidItem(v)!).filter(Boolean)
    const snapAuds = S.audios.map(cloneAudItem)
    const snapPrev = omitVideos ? null : cloneVidItem(S.prevVideo)
    const autoMuxSnap = S.pendingAutoMux ? { ...S.pendingAutoMux } : null
    if (!S.stay && S.pendingAutoMux) {
      S.pendingAutoMux = null
      uAutoMuxPill()
    }
    const promptTxt = E.prompt.value.trim()
    const t = mkTake('take', {
      status: 'submitting',
      phaseStep: 0,
      uploadStatus: '',
      prompt: promptTxt,
      ratio: S.ratio,
      duration: S.duration,
      size: `${getR(S.ratio).w}x${getR(S.ratio).h}`,
      refs: refs.map((r) => ({ name: r.name, thumbUrl: r.thumbUrl, poolKey: poolPut(r) })),
      vidRefs: snapVids,
      audRefs: snapAuds,
      prevVideo: snapPrev,
      autoMuxAudio: autoMuxSnap,
      autoMuxDone: false,
      modeLabel: omitVideos ? '✦ 純圖零污染（不送原片）' : getModeLabel().text,
      controller: new AbortController(),
      pollEpoch: 1,
      _polling: true,
    })
    const ep = t.pollEpoch
    const sid = ++S.submitSeq
    S.takes.unshift(t)
    S.submitting = true
    if (typeof OMNI !== 'undefined' && OMNI.pipeVisible && !OMNI.pipeBusy) {
      OMNI.pipeVisible = false
      rOmniPipe()
    }
    E.rollBtn.disabled = true
    E.rollBtnLabel.textContent = '提交鏡頭中…'
    if (!S.stay) selTake(t.localId)
    else {
      rFilm()
      rStby()
    }
    ensureTick()
    uRoll()
    try {
      for (let i = 0; i < snapVids.length; i += 1) {
        const sv2 = snapVids[i]!
        if (sv2.source !== 'file' || (sv2.fileId && sv2.fileOrigin === bv.url)) continue
        t.uploadStatus = `上傳參考影片 ${i + 1}/${snapVids.length}…`
        if (S.activeId === t.localId) rMon(t)
        const fid = await uploadMediaFile(sv2, t.controller?.signal, bv)
        if (fid) syncLiveFileCache('video', sv2.id, fid, bv.url)
        if (t.stopRequested || t.pollEpoch !== ep) return
      }
      if (snapPrev && snapPrev.source === 'file' && !(snapPrev.fileId && snapPrev.fileOrigin === bv.url)) {
        t.uploadStatus = '上傳續拍影片…'
        if (S.activeId === t.localId) rMon(t)
        const fid = await uploadMediaFile(snapPrev, t.controller?.signal, bv)
        if (fid) syncLiveFileCache('prev', snapPrev.id, fid, bv.url)
        if (t.stopRequested || t.pollEpoch !== ep) return
      }
      for (let i = 0; i < snapAuds.length; i += 1) {
        const sa = snapAuds[i]!
        if (sa.source !== 'file' || (sa.fileId && sa.fileOrigin === bv.url)) continue
        t.uploadStatus = `上傳參考音訊 ${i + 1}/${snapAuds.length}…`
        if (S.activeId === t.localId) rMon(t)
        const fid = await uploadMediaFile(sa, t.controller?.signal, bv)
        if (fid) syncLiveFileCache('audio', sa.id, fid, bv.url)
        if (t.stopRequested || t.pollEpoch !== ep) return
      }
      t.uploadStatus = '提交請求中…'
      if (S.activeId === t.localId) rMon(t)
      const body = {
        model: MODEL,
        prompt: promptTxt,
        duration: t.duration,
        ratio: t.ratio,
        resolution: '720p',
        ...(refs.length ? { reference_images: refs.map((i) => ({ image_url: i.dataUrl })) } : {}),
        ...(snapVids.length ? { reference_videos: snapVids.map(toVidPayload) } : {}),
        ...(snapAuds.length ? { reference_audios: snapAuds.map(toAudPayload) } : {}),
        ...(snapPrev ? { previous_video: toVidPayload(snapPrev) } : {}),
      }
      const logBody = {
        ...body,
        ...(refs.length
          ? { reference_images: refs.map((r) => ({ image_url: `[base64 · ${r.name} · ${r.size} bytes]` })) }
          : {}),
      }
      addLog('req', `${hTag(bv)}POST /videos 請求`, logBody)
      const r = await api('/videos', { method: 'POST', body, signal: t.controller?.signal })
      const j = await rJson(r)
      addLog(r.ok ? 'ok' : 'err', `${hTag(bv)}POST /videos → HTTP ${r.status}`, j)
      if (t.stopRequested || t.pollEpoch !== ep) {
        if (j?.id) t.jobId = String(j.id)
        t._polling = false
        t.status = 'detached'
        endSub(sid)
        rFilm()
        if (S.activeId === t.localId) rStage()
        return
      }
      if (!r.ok) throw new Error(`建立工作失敗：${fmtErr(r.status, j)}`)
      if (!j.id) throw new Error('回應冇影片 ID')
      Object.assign(t, {
        jobId: String(j.id),
        status: sSt(j.status || 'queued'),
        phaseStep: j.status === 'in_progress' ? 2 : 1,
        uploadStatus: '',
        ...(j.size ? { size: String(j.size) } : {}),
        ...(j.seconds ? { duration: sDur(j.seconds, t.duration) } : {}),
        ...(j.created_at ? { createdAt: j.created_at } : {}),
      })
      endSub(sid)
      rFilm()
      if (S.activeId === t.localId) rStage()
      toast(`鏡 ${p2(t.num)} 已提交（${t.jobId}）`, 'ok')
      await pollLoop(t, j, ep)
    } catch (e: any) {
      endSub(sid)
      if (t.pollEpoch !== ep && !t.stopRequested) return
      t._polling = false
      if (t.stopRequested || e?.name === 'AbortError') {
        t.status = 'detached'
        t.error = '已手動停止輪詢。伺服器仍可能繼續生成及扣費。'
      } else {
        t.status = 'failed'
        t.error = redact(e?.message || String(e))
        addLog('err', `${hTag(bv)}鏡 ${p2(t.num)} 錯誤：${t.error}`)
        toast(t.error!, 'err')
      }
      rFilm()
      if (S.activeId === t.localId) rStage()
      uRoll()
    }
  }

  async function pollLoop(t: TakeItem, j: any, ep: number) {
    t._polling = true
    let er = 0
    const bv = validateBaseUrl(S.baseUrl)
    const tg = bv.ok ? hTag(bv) : ''
    try {
      while (j.status === 'queued' || j.status === 'in_progress') {
        if (t.stopRequested || t.pollEpoch !== ep) return
        if (Date.now() - t.pollStartedAt > MAX_WAIT) {
          throw new Error(`等候超過 20 分鐘，已停止輪詢。ID：${t.jobId}`)
        }
        t.status = sSt(j.status)
        t.phaseStep = t.status === 'in_progress' ? 2 : 1
        if (S.activeId === t.localId) {
          rMon(t)
          uHud()
        }
        rFilm()
        await sleep(er ? Math.min(45000, POLL_MS * 1.4 ** er) : POLL_MS, t.controller?.signal)
        if (t.stopRequested || t.pollEpoch !== ep) return
        let pr: Response
        try {
          pr = await api(`/videos/${encodeURIComponent(t.jobId!)}`, { signal: t.controller?.signal })
        } catch (e: any) {
          if (t.stopRequested || t.pollEpoch !== ep || e?.name === 'AbortError') return
          er++
          addLog('poll', `${tg}輪詢網絡錯誤（第 ${er} 次）· ${t.jobId}`, e.message)
          if (er >= 5) throw e
          continue
        }
        if (t.stopRequested || t.pollEpoch !== ep) return
        const pj = await rJson(pr)
        if (t.stopRequested || t.pollEpoch !== ep) return
        addLog(pr.ok ? 'poll' : 'err', `${tg}GET /videos/${t.jobId} → HTTP ${pr.status} status=${pj?.status}`, pj)
        if (!pr.ok) {
          if (pr.status >= 500 || pr.status === 429) {
            er++
            if (er < 5) continue
          }
          throw new Error(`查詢失敗：${fmtErr(pr.status, pj)}`)
        }
        er = 0
        j = pj
      }
      if (t.pollEpoch !== ep) return
      if (j.status === 'failed') {
        const fe = j.error || {}
        const mh = mediaErrHint(fe.code, fe.message)
        throw new Error(
          `生成失敗：${[fe.code, fe.message].filter(Boolean).join(' · ')}${fe.retryable === true ? '（可重試）' : ''}${
            fe.block_reasons?.length
              ? ' · 原因：' + fe.block_reasons.map((b: any) => `${b.rule}/${b.content_type}`).join(', ')
              : ''
          }${mh ? ` ${mh}` : ''}`,
        )
      }
      if (j.status !== 'completed') throw new Error(`未知狀態：${j.status}`)
      Object.assign(t, {
        status: 'downloading',
        phaseStep: 3,
        uploadStatus: '',
        ...(j.size ? { size: String(j.size) } : {}),
        ...(j.seconds ? { duration: sDur(j.seconds, t.duration) } : {}),
        ...(j.prompt ? { prompt: String(j.prompt) } : {}),
        ...(j.created_at ? { createdAt: j.created_at } : {}),
      })
      t.ratio = rFromSz(t.size) || t.ratio
      if (S.activeId === t.localId) {
        rMon(t)
        uHud()
      }
      const b = await dlBlob(t.jobId!, t.controller?.signal)
      if (t.pollEpoch !== ep || t.stopRequested) return

      let finalBlob: Blob = b
      let origBlob: Blob | null = null
      let autoMuxDone = false
      let autoMuxFailed = false

      if (t.autoMuxAudio) {
        t.uploadStatus = '✨ 自動無損合回原片 BGM 中…'
        if (S.activeId === t.localId) rMon(t)
        try {
          const muxed = await processor.muxAudioIntoVideo(b, t.autoMuxAudio.file, {
            filename: `${t.jobId || `take-${p2(t.num)}`}.mp4`,
            audioFilename: t.autoMuxAudio.name,
            mode: t.autoMuxAudio.mode || 'replace',
            offsetSec: 0,
            audioGain: 1,
            originalGain: 0,
            onLog: addLog,
          })
          if (t.pollEpoch !== ep || t.stopRequested) return
          origBlob = b
          finalBlob = muxed.blob
          autoMuxDone = true
        } catch (muxErr: any) {
          if (t.pollEpoch !== ep || t.stopRequested) return
          autoMuxFailed = true
          addLog('poll', `鏡 ${p2(t.num)} 自動無損合音略過（保留原 AI 成片）：${muxErr?.message || muxErr}`)
        }
      }

      const oldUrl = t.blobUrl
      const nextUrl = URL.createObjectURL(finalBlob)
      Object.assign(t, {
        blob: finalBlob,
        origBlob,
        blobUrl: nextUrl,
        autoMuxDone,
        uploadStatus: '',
        status: 'completed',
        phaseStep: 4,
        elapsedMs: Date.now() - t.pollStartedAt,
        error: null,
      })
      if (oldUrl && oldUrl !== nextUrl && !isBlobInUse(oldUrl)) {
        try {
          URL.revokeObjectURL(oldUrl)
        } catch {}
      }
      capTP(t)
      rFilm()
      if (S.activeId === t.localId) rStage()
      uRoll()
      if (autoMuxDone) {
        toast(`✨ 鏡 ${p2(t.num)} 完成並已自動無損合回原片 BGM（可隨時「↩ 還原 AI 原聲」）`, 'ok')
      } else if (autoMuxFailed) {
        toast('成片已完成，自動合音略過（可按「🎵 合音」手動重試）', 'warn')
      } else {
        toast(`鏡 ${p2(t.num)} 完成（用時 ${fmtEl(t.elapsedMs)}）`, 'ok')
      }
    } finally {
      if (t.pollEpoch === ep) t._polling = false
    }
  }

  async function stopPoll(t: TakeItem) {
    if (
      !(await askConfirm(
        '停止輪詢',
        `確定停止輪詢 ${t.jobId || '此鏡頭'}？只會停本頁查詢，伺服器仍會繼續生成及可能扣費。`,
        '停止輪詢',
      ))
      || !isRun(t)
    ) {
      return
    }
    t.stopRequested = true
    t.pollEpoch++
    t._polling = false
    try {
      t.controller?.abort()
    } catch {}
    t.status = 'detached'
    t.error = '已手動停止輪詢。伺服器仍可能繼續生成及可能扣費。'
    rFilm()
    if (S.activeId === t.localId) rStage()
    uRoll()
  }

  async function resumePoll(t: TakeItem) {
    if (!S.token.trim()) return openAuth()
    if (!t.jobId || t._polling) return
    const ep = ++t.pollEpoch
    t._polling = true
    t.stopRequested = false
    try {
      t.controller?.abort()
    } catch {}
    Object.assign(t, {
      controller: new AbortController(),
      pollStartedAt: Date.now(),
      status: 'queued',
      phaseStep: 1,
      error: null,
    })
    rFilm()
    rStage()
    ensureTick()
    uRoll()
    const bv = validateBaseUrl(S.baseUrl)
    const tg = bv.ok ? hTag(bv) : ''
    try {
      const r = await api(`/videos/${encodeURIComponent(t.jobId)}`, { signal: t.controller?.signal })
      const j = await rJson(r)
      if (t.pollEpoch !== ep || t.stopRequested) return
      addLog(r.ok ? 'poll' : 'err', `${tg}GET /videos/${t.jobId} → HTTP ${r.status}`, j)
      if (!r.ok) throw new Error(`查詢失敗：${fmtErr(r.status, j)}`)
      await pollLoop(t, j, ep)
    } catch (e: any) {
      if (t.pollEpoch !== ep) return
      t._polling = false
      if (t.stopRequested || e?.name === 'AbortError') t.status = 'detached'
      else {
        t.status = 'failed'
        t.error = redact(e?.message || String(e))
        toast(t.error!, 'err')
      }
      rFilm()
      if (S.activeId === t.localId) rStage()
      uRoll()
    }
  }

  const applyTake = (t: TakeItem) => {
    let rr: (() => void) | null = null
    let ok = 0
    let ms = 0
    const rb: RefImage[] = []
    if (t.refs?.length) {
      t.refs.forEach((r) => {
        const p = r.poolKey ? refPool.get(r.poolKey) : null
        if (p) {
          rb.push({
            id: ++imgSeq,
            name: p.name,
            type: p.type,
            size: p.size,
            dataUrl: p.dataUrl,
            thumbUrl: p.thumbUrl,
            w: p.w,
            h: p.h,
          })
          ok += 1
        } else {
          ms += 1
        }
      })
    }
    const hasMedia = rb.length || t.vidRefs?.length || t.audRefs?.length || t.prevVideo
    if (hasMedia || ms) {
      rr = () => {
        const oldV = S.videos.slice()
        const oldA = S.audios.slice()
        const oldP = S.prevVideo
        if (rb.length) {
          S.refVer += 1
          S.images = rb
        }
        if (t.vidRefs) S.videos = t.vidRefs.map((v) => cloneVidItem(v)!).filter(Boolean)
        if (t.audRefs) S.audios = t.audRefs.map(cloneAudItem)
        if (t.prevVideo !== undefined) S.prevVideo = cloneVidItem(t.prevVideo)
        S.pendingAutoMux = t.autoMuxAudio ? { ...t.autoMuxAudio } : null
        oldV.forEach(maybeRevokeBlob)
        oldA.forEach(maybeRevokeBlob)
        if (oldP) maybeRevokeBlob(oldP)
        syncAllMedia()
        if (ms && rb.length) toast(`已還原 ${ok} 張參考圖（${ms} 張已由記憶體釋放）`, 'warn')
        else if (ms && !rb.length) toast('注意：此鏡頭原參考圖已釋放，僅還原劇本與規格', 'warn')
      }
    }
    reqAct({ label: `鏡 ${p2(t.num)}`, text: t.prompt || '', ratio: t.ratio, duration: t.duration, restoreRefs: rr })
  }

  const restoreTakeDirect = (
    t: TakeItem,
    opts: {
      undoLabel: string
      promptOverride?: string
      vidRefsOverride?: RefVideo[]
      prevVideoOverride?: RefVideo | null
    },
  ) => {
    pushUndo(opts.undoLabel)
    const oldV = S.videos.slice()
    const oldA = S.audios.slice()
    const oldP = S.prevVideo

    const rb: RefImage[] = []
    if (t.refs?.length) {
      t.refs.forEach((r) => {
        const p = r.poolKey ? refPool.get(r.poolKey) : null
        if (p) {
          rb.push({
            id: ++imgSeq,
            name: p.name,
            type: p.type,
            size: p.size,
            dataUrl: p.dataUrl,
            thumbUrl: p.thumbUrl,
            w: p.w,
            h: p.h,
          })
        }
      })
    }
    if (rb.length) {
      S.refVer += 1
      S.images = rb
    }
    if (opts.vidRefsOverride) S.videos = opts.vidRefsOverride
    else if (t.vidRefs) S.videos = t.vidRefs.map((v) => cloneVidItem(v)!).filter(Boolean)
    if (t.audRefs) S.audios = t.audRefs.map(cloneAudItem)
    if (opts.prevVideoOverride !== undefined) S.prevVideo = opts.prevVideoOverride
    else if (t.prevVideo !== undefined) S.prevVideo = cloneVidItem(t.prevVideo)
    S.pendingAutoMux = t.autoMuxAudio ? { ...t.autoMuxAudio } : null

    oldV.forEach(maybeRevokeBlob)
    oldA.forEach(maybeRevokeBlob)
    if (oldP) maybeRevokeBlob(oldP)

    setRatio(t.ratio)
    setDur(t.duration)
    E.prompt.value = String(opts.promptOverride ?? t.prompt ?? '').slice(0, MAX_LEN)
    setView('studio')
    selTake(null)
    syncAllMedia()
    onPrIn()
  }

  const quickRetryFailedTake = (t: TakeItem) => {
    if (t._healing || S.submitting) return
    const omitVideos = Boolean(!t.vidRefs?.length && t.autoMuxAudio)
    restoreTakeDirect(t, { undoLabel: `一鍵重拍鏡 ${p2(t.num)}` })
    toast(`↻ 已還原鏡 ${p2(t.num)} 設定並立即重拍…`, 'ok')
    void startGen({ omitVideos })
  }

  const healSpecFailedTake = async (t: TakeItem) => {
    if (t._healing || S.submitting) return
    t._healing = true
    if (S.activeId === t.localId && !E.modeMonitor.hidden) rMon(t)
    const createdUrls: string[] = []
    try {
      const fixOne = async (v: RefVideo): Promise<RefVideo> => {
        if (v.source !== 'file' || !v.file || v.detectedHtml) return cloneVidItem(v)!
        const isMutedMotion = /_motion_/i.test(v.name)
        const res = await processor.transcodeVideoFile(v.file, {
          filename: v.name,
          ratio: 'auto',
          maxSec: 30,
          w: v.w,
          h: v.h,
          duration: v.duration,
          hasAudio: v.hasAudio,
          muteAudio: isMutedMotion,
          onLog: addLog,
        })
        const probed = await probeVideoFile(res.file)
        createdUrls.push(probed.blobUrl)
        return {
          id: ++vidSeq,
          source: 'file',
          file: res.file,
          blobUrl: probed.blobUrl,
          ownsBlobUrl: true,
          name: res.file.name,
          size: res.file.size,
          type: 'video/mp4',
          videoId: '',
          fileId: '',
          fileOrigin: '',
          url: '',
          w: probed.w,
          h: probed.h,
          duration: probed.duration,
          fps: probed.fps,
          isVfr: probed.isVfr ?? null,
          videoCodec: probed.videoCodec ?? null,
          videoStartGap: probed.videoStartGap ?? null,
          rotated: probed.rotated,
          rotDeg: probed.rotDeg,
          hasAudio: probed.hasAudio,
          audioIncomplete: probed.audioIncomplete,
          audioDur: probed.audioDur,
          audioLeadGap: probed.audioLeadGap,
          audioTailGap: probed.audioTailGap,
          detectedHtml: !!probed.detectedHtml,
          badContainer: !!probed.badContainer,
          isMov: !!probed.isMov,
          unverifiedUrl: false,
          thumbUrl: probed.thumbUrl,
          uploading: false,
        }
      }
      const fixedVids = t.vidRefs ? await Promise.all(t.vidRefs.map(fixOne)) : []
      const fixedPrev = t.prevVideo ? await fixOne(t.prevVideo) : null
      restoreTakeDirect(t, {
        undoLabel: `一鍵修復鏡 ${p2(t.num)} 影片規格並重拍`,
        vidRefsOverride: fixedVids,
        prevVideoOverride: fixedPrev,
      })
      toast('⚡ 已自動修復影片為 24fps 720p 合規 MP4，立即重拍…', 'ok')
      void startGen()
    } catch (e: any) {
      createdUrls.forEach((u) => {
        if (!isBlobInUse(u)) {
          try {
            URL.revokeObjectURL(u)
          } catch {}
        }
      })
      toast(`一鍵修復失敗：${e?.message || e}`, 'err')
    } finally {
      t._healing = false
      if (S.activeId === t.localId && !E.modeMonitor.hidden) rMon(t)
    }
  }

  const healPolicyFailedTake = async (t: TakeItem) => {
    if (t._healing) return
    t._healing = true
    if (S.activeId === t.localId && !E.modeMonitor.hidden) rMon(t)
    try {
      const tags = extTags(t.prompt || '')
        .filter((x) => !x.br)
        .map((x) => x.tg)
      const hasPrevTag = /the previous video/i.test(t.prompt || '')
      const model = E.genieModelSel?.value || S.genieModel
      const body = {
        model,
        messages: [
          { role: 'system', content: HEAL_POLICY_SYS },
          {
            role: 'user',
            content: [
              `Original failed prompt:\n${t.prompt}`,
              `Failure reason:\n${redact(t.error || 'content_policy_violation')}`,
              tags.length || hasPrevTag
                ? `Required tags to preserve verbatim with ASCII spaces: ${[...new Set([...tags, ...(hasPrevTag ? ['the previous video'] : [])])].join(', ')}`
                : 'No reference tags required.',
            ].join('\n\n'),
          },
        ],
        response_format: HEAL_POLICY_SCHEMA,
      }
      addLog('req', `POST /chat/completions（AI 合規改寫 · ${model}）`, { model, take: t.num })
      const b = await postGenieChat(body, 'POST /chat/completions (policy-heal)', { returnModal: null })
      const parsed = parseJsonTxt(b?.choices?.[0]?.message?.content)
      const safePrompt = String(parsed?.safe_prompt || '').trim()
      const summary = String(parsed?.change_summary || '').trim()
      if (!safePrompt) throw new Error('AI 未回傳有效合規劇本。')
      const omitVideos = Boolean(!t.vidRefs?.length && t.autoMuxAudio)
      restoreTakeDirect(t, {
        undoLabel: `AI 合規改寫鏡 ${p2(t.num)}`,
        promptOverride: safePrompt,
      })
      toast(`✦ 已合規改寫：${summary || '已調整鏡頭描述方式'}`, 'ok', {
        actionLabel: '⚡ 立即開拍',
        onAction: () => void startGen({ omitVideos }),
        duration: 9000,
      })
    } catch (e: any) {
      toast(`AI 合規改寫失敗：${e?.message || e}`, 'err')
    } finally {
      t._healing = false
      if (S.activeId === t.localId && !E.modeMonitor.hidden) rMon(t)
    }
  }

  const uAb = () => {
    const v = E.playerVideo as HTMLVideoElement
    const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
    const hi = S.abIn !== null && d > 0
    const ho = S.abOut !== null && d > 0
    E.scrubPinIn.hidden = !hi
    E.scrubPinOut.hidden = !ho
    if (hi) E.scrubPinIn.style.left = `${((S.abIn! / d) * 100).toFixed(2)}%`
    if (ho) E.scrubPinOut.style.left = `${((S.abOut! / d) * 100).toFixed(2)}%`
    E.scrubAb.hidden = !(hi && ho && S.abOut! > S.abIn!)
    if (!E.scrubAb.hidden) {
      Object.assign(E.scrubAb.style, {
        left: `${((S.abIn! / d) * 100).toFixed(2)}%`,
        width: `${(((S.abOut! - S.abIn!) / d) * 100).toFixed(2)}%`,
      })
    }
    E.clearAbBtn.hidden = S.abIn === null && S.abOut === null
    E.setInBtn.textContent = S.abIn !== null ? `A ${fmtTC(S.abIn).slice(3)}` : '起點'
    E.setOutBtn.textContent = S.abOut !== null ? `B ${fmtTC(S.abOut).slice(3)}` : '終點'
  }

  const uMute = () => {
    const off = E.playerVideo.muted || E.playerVideo.volume === 0
    setP(E.muteBtn, off)
    E.volPct.textContent = off ? '靜音' : `${Math.round(E.playerVideo.volume * 100)}%`
    setIc(E.muteIc, off ? 'mute' : 'vol')
  }

  const uTrans = (mt?: number) => {
    const v = E.playerVideo as HTMLVideoElement
    const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
    let c = typeof mt === 'number' ? mt : Number.isFinite(v.currentTime) ? v.currentTime : 0
    if (!v.paused && S.abIn !== null && S.abOut !== null && S.abOut > S.abIn && c >= S.abOut) {
      v.currentTime = S.abIn
      c = S.abIn
    }
    const pc = d > 0 ? (c / d) * 100 : 0
    E.scrubFill.style.width = E.scrubThumb.style.left = `${pc.toFixed(2)}%`
    E.scrubRange.value = String(Math.round(pc * 10))
    E.scrubTc.textContent = `${fmtTC(c)} / ${fmtTC(d)}`
    E.playPauseTxt.textContent = v.paused ? '播放' : '暫停'
    setIc(E.playIc, v.paused ? 'play' : 'pause')
  }

  const stopFS = () => {
    if (vfc !== null) {
      try {
        ;(E.playerVideo as any).cancelVideoFrameCallback?.(vfc)
      } catch {}
      vfc = null
    }
    if (rafScrub !== null) {
      cancelAnimationFrame(rafScrub)
      rafScrub = null
    }
  }

  const startFS = () => {
    stopFS()
    const v = E.playerVideo as any
    if (v.requestVideoFrameCallback) {
      let pm: number | null = null
      let pf: number | null = null
      const ds: number[] = []
      const cb = (_: number, m: any) => {
        const mt = typeof m?.mediaTime === 'number' ? m.mediaTime : undefined
        const t = actT()
        if (t && !t.fpsChecked && mt !== undefined && v.playbackRate === 1 && typeof m?.presentedFrames === 'number') {
          if (pm !== null && m.presentedFrames === (pf ?? -1) + 1) {
            const dt = mt - pm
            if (dt > 0.005 && dt < 0.1 && ds.push(dt) >= 12) {
              t.fpsChecked = true
              const est = ds.length / ds.reduce((a, b) => a + b, 0)
              const nr = [24, 25, 30, 50, 60].reduce((b, c) => (Math.abs(c - est) < Math.abs(b - est) ? c : b), 24)
              if (Math.abs(nr - est) <= 2.5) {
                t.detectedFps = nr
                uHud()
              }
            }
          }
          pm = mt
          pf = m.presentedFrames
        }
        uTrans(mt)
        if (!v.paused && !v.ended) vfc = v.requestVideoFrameCallback(cb)
      }
      vfc = v.requestVideoFrameCallback(cb)
    } else {
      const tk = () => {
        uTrans()
        if (!v.paused && !v.ended) rafScrub = requestAnimationFrame(tk)
      }
      rafScrub = requestAnimationFrame(tk)
    }
  }

  const togPlay = () => {
    const v = E.playerVideo as HTMLVideoElement
    if (v.src) v.paused ? v.play().catch?.(() => {}) : v.pause()
  }

  const seekBy = (deltaSec: number) => {
    const v = E.playerVideo as HTMLVideoElement
    if (!v.src) return
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 9999
    v.currentTime = Math.max(0, Math.min(dur, (v.currentTime || 0) + deltaSec))
    uTrans()
  }

  const stepF = (d: number) => {
    const v = E.playerVideo as HTMLVideoElement
    if (!v.src) return
    if (!v.paused) v.pause()
    v.currentTime = Math.max(
      0,
      Math.min(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 9999, (v.currentTime || 0) + d / (S.fps || 24)),
    )
    uTrans()
  }

  const setRate = (i: number) => {
    S.rateIdx = Math.max(0, Math.min(RATES.length - 1, i))
    E.playerVideo.playbackRate = RATES[S.rateIdx]
    E.rateBtn.textContent = `${RATES[S.rateIdx]}×`
  }

  const togFs = () =>
    (document.fullscreenElement ? document.exitFullscreen?.() : E.stageScreenWrap.requestFullscreen?.())?.catch?.(() => {})

  const capFrame = (mode: 'png' | 'ref' | 'next') => {
    const v = E.playerVideo as HTMLVideoElement
    const t = actT()
    if (!v.src || v.readyState < 2 || !v.videoWidth || !v.videoHeight) {
      toast('影片畫面未就緒', 'warn')
      return
    }
    try {
      const c = h('canvas', { width: v.videoWidth, height: v.videoHeight })
      c.getContext('2d')?.drawImage(v, 0, 0, c.width, c.height)
      const lb = `${t?.jobId || 'muse-frame'}_f${String(Math.floor((v.currentTime || 0) * (S.fps || 24) + 1e-4)).padStart(4, '0')}.png`
      if (mode === 'png') {
        c.toBlob(
          (b) => (b ? (triggerDl(b, lb), toast(`已下載定格 ${lb}`, 'ok')) : toast('匯出 PNG 失敗', 'err')),
          'image/png',
        )
        return
      }
      if (S.images.length >= MAX_IMG) {
        toast(`參考圖已滿 ${MAX_IMG} 張`, 'err')
        return
      }
      const ver = S.refVer
      const du = c.toDataURL('image/png')
      const ax = Math.round((du.length * 3) / 4)
      if (ax > MAX_IMG_B) {
        toast('擷取影格超過 50 MB', 'err')
        return
      }
      if (totB() + ax > MAX_TOT_B) {
        toast('總圖片體積超過 120 MB 上限', 'err')
        return
      }
      mkThumb(du).then((m) => {
        if (ver !== S.refVer || S.images.length >= MAX_IMG || totB() + ax > MAX_TOT_B) return
        S.images.push({
          id: ++imgSeq,
          name: lb,
          type: 'image/png',
          size: ax,
          dataUrl: du,
          thumbUrl: m.thumbUrl,
          w: c.width,
          h: c.height,
        })
        syncRef()
        if (mode === 'next') {
          if (t?.ratio) setRatio(t.ratio)
          selTake(null)
          insAt(E.prompt, `@Image${S.images.length}`, true)
          toast(`已帶入 @Image${S.images.length}，繼續拍下一鏡`, 'ok')
        } else {
          toast(`已擷取為 @Image${S.images.length}`, 'ok')
        }
      })
    } catch (e: any) {
      toast(`擷取影格失敗：${e?.message || e}`, 'err')
    }
  }

  const setLS = (tx: string, er?: boolean) => {
    E.libStatusText.textContent = tx ? redact(tx) : ''
    E.libStatus.classList.toggle('err', !!er)
  }

  const fLib = () => {
    const q = E.libSearch.value.trim().toLowerCase()
    const ls2 = S.lib.filter((j) => {
      const ti = ttl(j)
      const ex = ti?.c === 'expired'
      const f = S.libFilter
      if (
        (f === 'completed' && !(j.status === 'completed' && !ex))
        || (f === 'expiring' && !(j.status === 'completed' && ti?.c === 'soon'))
        || (f === 'expired' && !(j.status === 'completed' && ex))
        || (f === 'starred' && !S.meta.stars[j.id])
        || (f === 'active' && j.status !== 'queued' && j.status !== 'in_progress')
        || (f === 'failed' && j.status !== 'failed')
      ) {
        return false
      }
      return !q || `${j.id || ''} ${j.prompt || ''} ${j.size || ''} ${S.meta.notes[j.id] || ''}`.toLowerCase().includes(q)
    })
    if (E.libOrder.value === 'expiring') {
      ls2.sort(
        (a, b) =>
          (a.status === 'completed' && (expMs(a) || Infinity) >= Date.now() ? expMs(a) || Infinity : Infinity)
          - (b.status === 'completed' && (expMs(b) || Infinity) >= Date.now() ? expMs(b) || Infinity : Infinity),
      )
    }
    return ls2
  }

  const uBatch = () => {
    const ids = Object.keys(S.libSel).filter((k) => S.libSel[k])
    const bz = !!S.batchCtrl
    E.batchBar.hidden = !S.libLoaded || !S.lib.length
    E.batchMeta.textContent = `已選 ${ids.length} 筆`
    E.batchDlBtn.disabled = !ids.length || bz
    E.batchCancelBtn.hidden = !bz
    ;[
      E.selVisibleBtn,
      E.selExpiringBtn,
      E.selClearBtn,
      E.loadLibBtn,
      E.libOrder,
      E.libLimit,
      E.loadMoreBtn,
      E.loadAllPagesBtn,
      E.retryFailedBatchBtn,
    ].forEach((b) => {
      if (b) b.disabled = bz
    })
    qa('.reel-chk', E.reelGrid).forEach((c) => {
      ;(c as HTMLInputElement).disabled = bz
    })
  }

  function rLibSession() {
    if (!E.libSessionSec || !E.libSessionGrid) return
    const localRefVids = S.videos.filter((v) => v.source === 'file' && !!v.file && !v.detectedHtml)
    const hasAny = S.takes.length > 0 || localRefVids.length > 0
    E.libSessionSec.hidden = !hasAny
    if (!hasAny) {
      E.libSessionGrid.replaceChildren()
      return
    }
    const selectedIds: string[] = typeof CMP !== 'undefined' ? CMP.selectedIds : []
    const cards: HTMLElement[] = []

    S.takes.forEach((t) => {
      const clipId = t.status === 'completed' && t.blob ? `take:${t.localId}` : ''
      const selIdx = clipId ? selectedIds.indexOf(clipId) : -1
      const isLocalClip = t.localId.startsWith('local_') && Boolean(t.modeLabel)
      const title = isLocalClip ? formatChipStem(t.modeLabel || '', `片段 ${p2(t.num)}`, 22) : `鏡 ${p2(t.num)}`
      cards.push(
        h(
          'article',
          `reel-card lib-local-card f fc b1 bd r2${selIdx >= 0 ? ' selected cmp-sel' : ''}`,
          D(
            `rp rel w1 r1 ov b0 bd0 f fa fj${t.posterUrl ? '' : ' nt'}`,
            t.posterUrl
              ? h('img', { src: t.posterUrl, alt: `${title} 縮圖` })
              : SP('fm i3', t.status === 'completed' ? '無縮圖' : t.status),
            selIdx >= 0 ? SP('tkc-slot abs fm', selIdx === 0 ? 'A' : 'B') : null,
          ),
          D(
            'rb f fc m0',
            D(
              'f fa fb g6',
              SP('s12 bold el', title),
              SP('fm s11 i3', `${sDur(t.actualDur || t.duration)}s${t.ratio ? ` · ${t.ratio}` : ''}`),
            ),
            t.prompt ? D('rpm s12 i2 ov', redact(t.prompt)) : null,
          ),
          D(
            'rac f fa g6 fw',
            B('bxs', '回畫布預覽', () => {
              setView('studio')
              selTake(t.localId)
            }),
            clipId
              ? B(
                  `bxs${selIdx >= 0 ? ' ba' : ' bg'}`,
                  selIdx >= 0 ? `✓ 已選對比 (${selIdx === 0 ? 'A' : 'B'})` : '選取對比',
                  () => toggleCompareSelect(clipId),
                )
              : null,
          ),
        ),
      )
    })

    localRefVids.forEach((vd, idx) => {
      const clipId = `vid:${vd.id}`
      const selIdx = selectedIds.indexOf(clipId)
      const title = formatChipStem(vd.name, `參考片 ${idx + 1}`, 22)
      cards.push(
        h(
          'article',
          `reel-card lib-local-card f fc b1 bd r2${selIdx >= 0 ? ' selected cmp-sel' : ''}`,
          D(
            `rp rel w1 r1 ov b0 bd0 f fa fj${vd.thumbUrl ? '' : ' nt'}`,
            vd.thumbUrl ? h('img', { src: vd.thumbUrl, alt: `${title} 縮圖` }) : SP('fm i3', 'VIDEO'),
            selIdx >= 0 ? SP('tkc-slot abs fm', selIdx === 0 ? 'A' : 'B') : null,
          ),
          D(
            'rb f fc m0',
            D(
              'f fa fb g6',
              SP('s12 bold el', title),
              SP('fm s11 i3', `@Video${idx + 1}${vd.duration ? ` · ${Math.round(vd.duration)}s` : ''}`),
            ),
          ),
          D(
            'rac f fa g6 fw',
            B('bxs', '檢視原片', () => {
              const origIdx = S.videos.findIndex((x) => x.id === vd.id)
              if (origIdx >= 0) openVidLB(origIdx, 'video')
            }),
            B(
              `bxs${selIdx >= 0 ? ' ba' : ' bg'}`,
              selIdx >= 0 ? `✓ 已選對比 (${selIdx === 0 ? 'A' : 'B'})` : '選取對比',
              () => toggleCompareSelect(clipId),
            ),
          ),
        ),
      )
    })

    E.libSessionGrid.replaceChildren(...cards)
  }

  function rLib() {
    const items = fLib()
    if (E.libBadge) {
      E.libBadge.hidden = !S.libLoaded
      E.libBadge.textContent = String(S.lib.length)
    }
    E.libMetaCount.textContent = S.libLoaded
      ? `顯示 ${items.length} / 已載入 ${S.lib.length} 筆${S.libMore ? '（只搜已載入）' : ''}`
      : ''
    E.loadMoreBtn.hidden = !S.libMore
    E.loadAllPagesBtn.hidden = !S.libMore || S.libBusy
    E.reelGrid.classList.toggle('list-view', S.libView === 'list')
    uBatch()
    rLibSession()
    if (typeof updateCompareCtaBars === 'function') updateCompareCtaBars()
    if (!items.length) {
      E.reelGrid.replaceChildren()
      E.libEmpty.hidden = false
      E.libEmpty.replaceChildren(
        ...[
          h('strong', null, S.libLoaded ? `已載入 ${S.lib.length} 筆入面冇符合條件` : '未載入片庫'),
          SP(
            null,
            !S.libLoaded
              ? S.token.trim()
                ? '撳「重新載入」讀取專案影片。'
                : '請先設定 API Key。'
              : S.libMore
                ? '仲有下一頁未拉取。'
                : '試下轉「全部」篩選或清除搜尋。',
          ),
          S.libLoaded && S.libMore ? B('bsm ba', '繼續掃描下一頁', () => fetchLib(false)) : null,
        ].filter(Boolean),
      )
      return
    }
    E.libEmpty.hidden = true
    E.reelGrid.replaceChildren(
      ...items.map((j) => {
        const st = sSt(j.status)
        const ti = ttl(j)
        const ca = S.posters[j.id] || safeExternalHttpsUrl(j.thumbnail_url)
        const rO = getR(rFromSz(j.size) || '16:9')
        const rv = rFromSz(j.size)
        const ro = rv && getR(rv)
        const sr = !!S.meta.stars[j.id]
        const cdn = safeExternalHttpsUrl(j.data?.url)
        const pos = D(
          `rp rel w1 r1 ov b0 bd0 f fa fj${ca ? '' : ' nt'}`,
          ca
            ? h('img', {
                src: ca,
                alt: `${j.id} 縮圖`,
                referrerPolicy: 'no-referrer',
                onerror: () => {
                  pos.className = 'rp nt rel w1 r1 ov b0 bd0 f fa fj'
                  pos.replaceChildren(SP('if fa g6', '無預覽縮圖'))
                },
              })
            : SP(
                'if fa g6',
                SP({
                  c: 'rpw fs0',
                  s: { width: `${Math.round(rO.wireW * 0.65)}px`, height: `${Math.round(rO.wireH * 0.65)}px` },
                }),
                S.meta.downloaded[j.id] ? '已下載' : '待預覽',
              ),
          ca && S.meta.downloaded[j.id] ? SP('rdf r1 fm', '已下載') : null,
        )
        const card = h(
          'article',
          `reel-card f fc b1 bd r2${S.libSel[j.id] ? ' selected' : ''}`,
          pos,
          D(
            'rb f fc m0',
            D(
              'f fa fb g6',
              D(
                'f fa g6',
                j.status === 'completed'
                  ? h('input', {
                      type: 'checkbox',
                      c: 'reel-chk fs0',
                      checked: !!S.libSel[j.id],
                      disabled: !!S.batchCtrl,
                      al: `選取 ${j.id}`,
                      onchange: (e: Event) => {
                        const checked = (e.target as HTMLInputElement).checked
                        checked ? (S.libSel[j.id] = true) : delete S.libSel[j.id]
                        card.classList.toggle('selected', checked)
                        uBatch()
                      },
                    })
                  : null,
                SP(
                  `stb if fa g4 r1 bd b0 i2 fm ${st}`,
                  SP(`led ${st === 'completed' ? 'ok' : st === 'failed' ? 'err' : 'ap2'}`),
                  st === 'completed'
                    ? ti?.c === 'expired'
                      ? '已過期'
                      : '可下載'
                    : st === 'queued'
                      ? '排隊中'
                      : st === 'in_progress'
                        ? '算圖中'
                        : st === 'failed'
                          ? '失敗'
                          : st,
                ),
              ),
              D(
                'f fa g6',
                j.status === 'completed' && ti ? SP(`ttl fm i2 bd r1 nw ${ti.c}`.trim(), ti.l) : null,
                B(
                  `sbt r1 i3${sr ? ' sr2' : ''}`,
                  sr ? '★' : '☆',
                  () => {
                    sr ? delete S.meta.stars[j.id] : (S.meta.stars[j.id] = true)
                    saveMeta()
                    rLib()
                  },
                  { ap: String(sr), al: `${sr ? '取消收藏 ' : '收藏 '}${j.id}` },
                ),
              ),
            ),
            B('!rid f fa fb g8 w1 r1 b0 bd0', SP(null, String(j.id || '')), () => copyTxt(String(j.id || ''), 'ID'), {
              t: '複製影片 ID',
            }),
            D(
              'rsp f fc fm i2',
              D(
                'f fa g8 el',
                ro
                  ? SP(
                      'rrc if fa r1 bd b0',
                      SP({
                        c: 'rrw fs0',
                        s: {
                          width: `${Math.max(8, Math.round(ro.wireW * 0.46))}px`,
                          height: `${Math.max(6, Math.round(ro.wireH * 0.46))}px`,
                        },
                      }),
                      rv,
                    )
                  : null,
                [j.size && fmtSz(j.size), j.seconds && `${sDur(j.seconds)}s`].filter(Boolean).join(' · ') || null,
              ),
              D('fm i3 el', j.created_at ? fmtD(j.created_at) : '—'),
            ),
            D('rpm s12 i2 ov', j.prompt || '（無劇本資訊）'),
            D(
              'f g6 fa',
              h('input', {
                type: 'text',
                c: 'fld rni f1',
                placeholder: '本機標籤／備註…',
                al: `${j.id} 備註`,
                value: S.meta.notes[j.id] || '',
                onchange: (e: Event) => {
                  const v = (e.target as HTMLInputElement).value.trim()
                  v ? (S.meta.notes[j.id] = v) : delete S.meta.notes[j.id]
                  saveMeta()
                },
              }),
            ),
            j.status === 'failed' && j.error?.message ? D('rer s11 bd', `失敗：${redact(j.error.message)}`) : null,
          ),
          D(
            'rac f fa g6 fw',
            j.status === 'completed'
              ? [
                  B('bxs', '預覽', (e: MouseEvent) => prevLib(j, e.currentTarget as HTMLButtonElement)),
                  B('bxs', '下載 MP4', (e: MouseEvent) => dlLib(j, e.currentTarget as HTMLButtonElement)),
                  ti?.c !== 'expired'
                    ? (() => {
                        const libClipId = `lib:${j.id}`
                        const selIdx = typeof CMP !== 'undefined' ? CMP.selectedIds.indexOf(libClipId) : -1
                        return B(
                          `bxs${selIdx >= 0 ? ' ba' : ' bg'}`,
                          selIdx >= 0 ? `✓ 對比 (${selIdx === 0 ? 'A' : 'B'})` : '選取對比',
                          () => toggleCompareSelect(libClipId),
                        )
                      })()
                    : null,
                  ti?.c !== 'expired'
                    ? B(
                        'bxs',
                        '編輯 @Video',
                        () => {
                          if (!addVideoByJob(j, 'ref', true)) return
                          setView('studio')
                          selTake(null)
                          setRefTab('video')
                          const tg = `@Video${S.videos.length}`
                          if (!E.prompt.value.includes(tg)) insAt(E.prompt, tg, true)
                          toast(`已帶入編輯 ${tg}（${j.id}）`, 'ok')
                        },
                        { t: '以 video_id 零上傳加入參考影片編輯' },
                      )
                    : null,
                  ti?.c !== 'expired'
                    ? B(
                        'bxs',
                        '原生續拍',
                        () => {
                          if (!addVideoByJob(j, 'prev', true)) return
                          setView('studio')
                          selTake(null)
                          setRefTab('prev')
                          if (!/previous\s+video/i.test(E.prompt.value)) {
                            insAt(E.prompt, '無縫承接 the previous video 嘅最後一格動作與光影，', false)
                          }
                          toast(`已設為原生續拍（${j.id}）`, 'ok')
                        },
                        { t: '以 video_id 零上傳設為 previous_video 續拍' },
                      )
                    : null,
                ]
              : j.status === 'queued' || j.status === 'in_progress'
                ? B('bxs', '上台追蹤', () => mountTr(j))
                : null,
            j.prompt
              ? B('bxs bg', '重用', () => {
                  setView('studio')
                  selTake(null)
                  reqAct({
                    label: `片庫 ${j.id}`,
                    text: String(j.prompt),
                    ratio: rFromSz(j.size),
                    duration: j.seconds ? sDur(j.seconds) : null,
                  })
                })
              : null,
            cdn
              ? h('a', { c: 'rcd i2', href: cdn, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' }, '官方連結 ↗')
              : null,
          ),
        )
        return card
      }),
    )
  }

  async function fetchLib(reset: boolean, o: { keep?: boolean } = {}) {
    if (!S.token.trim()) {
      setLS('請先設定 API Key', true)
      openAuth()
      return { ok: false }
    }
    const bv = validateBaseUrl(S.baseUrl)
    if (!bv.ok || (bv.requiresAck && !S.ack)) {
      setLS('請先喺連線設定確認代理主機', true)
      return { ok: false }
    }
    try {
      S.libCtrl?.abort()
    } catch {}
    S.libCtrl = new AbortController()
    if (reset) {
      S.lib = []
      S.libCursor = null
      S.libMore = false
      S.libSel = {}
      E.libFailBox.hidden = true
    }
    S.libBusy = true
    E.loadLibBtn.disabled = E.loadMoreBtn.disabled = true
    if (!o.keep) setLS('載入片庫中…', false)
    try {
      const q = `?limit=${encodeURIComponent(E.libLimit.value)}&order=${encodeURIComponent(
        E.libOrder.value === 'asc' ? 'asc' : 'desc',
      )}${!reset && S.libCursor ? `&cursor=${encodeURIComponent(S.libCursor)}` : ''}`
      const r = await api(`/videos${q}`, { signal: S.libCtrl.signal })
      const b = await rJson(r)
      addLog(r.ok ? 'ok' : 'err', `${hTag(bv)}GET /videos${q} → HTTP ${r.status}`, b)
      if (!r.ok) throw new Error(`查詢失敗：${fmtErr(r.status, b)}`)
      S.lib = reset ? (Array.isArray(b?.data) ? b.data : []) : S.lib.concat(Array.isArray(b?.data) ? b.data : [])
      S.libCursor = b?.cursor ?? null
      S.libMore = !!b?.has_more
      S.libLoaded = true
      S.libBusy = false
      E.loadLibBtn.disabled = E.loadMoreBtn.disabled = false
      rLib()
      if (!o.keep) setLS(`已載入 ${S.lib.length} 筆${S.libMore ? '，尚有下一頁。' : '。'}`, false)
      return { ok: true }
    } catch (e: any) {
      if (e?.name === 'AbortError') return { ok: false }
      const m = e?.message || String(e)
      setLS(m, true)
      toast(m, 'err')
      return { ok: false }
    } finally {
      S.libBusy = false
      E.loadLibBtn.disabled = E.loadMoreBtn.disabled = !!S.batchCtrl
      E.loadAllPagesBtn.hidden = !S.libMore || S.libBusy
    }
  }

  async function loadAll() {
    if (S.libBusy || !S.libMore || S.batchCtrl) return
    S.loadCancel = false
    E.loadAllPagesBtn.disabled = true
    E.cancelLoadAllBtn.hidden = false
    let pg = 0
    while (S.libMore && !S.loadCancel && pg < 50) {
      pg++
      setLS(`正在掃描第 ${pg} 頁…（已載入 ${S.lib.length} 筆）`, false)
      if (!(await fetchLib(false, { keep: true })).ok) break
    }
    E.loadAllPagesBtn.disabled = !!S.batchCtrl
    E.cancelLoadAllBtn.hidden = true
    E.loadAllPagesBtn.hidden = !S.libMore || S.libBusy
    if (S.loadCancel) setLS(`已停止掃描（已載入 ${S.lib.length} 筆）`, false)
    else if (S.libMore && pg >= 50) {
      setLS(`已達單次 50 頁上限（共 ${S.lib.length} 筆），可再撳「載入全部」繼續。`, false)
      toast('尚有更多分頁未載入', 'warn')
    } else if (!S.libMore) {
      setLS(`已載入全部 ${S.lib.length} 筆。`, false)
    }
  }

  async function runBatch(oids?: string[]) {
    if (S.batchCtrl) return
    const ids = oids || Object.keys(S.libSel).filter((k) => S.libSel[k])
    if (!ids.length) return
    if (ids.length > 10) toast('提醒：連續下載超過 10 條片，瀏覽器可能會要求你允許「多次下載」。', 'warn')
    const bv = validateBaseUrl(S.baseUrl)
    const tg = bv.ok ? hTag(bv) : ''
    S.batchCtrl = new AbortController()
    S.failedBatch = []
    E.libFailBox.hidden = true
    E.libFailDetails.replaceChildren()
    uBatch()
    let dn = 0
    for (let i = 0; i < ids.length; i++) {
      if (S.batchCtrl.signal.aborted) break
      const id = ids[i]!
      setLS(`批量下載中 (${i + 1}/${ids.length})：${id}`, false)
      try {
        const b = await dlBlob(id, S.batchCtrl.signal)
        triggerDl(b, `${id}.mp4`)
        capPoster(b, id)
        S.meta.downloaded[id] = true
        saveMeta()
        dn++
      } catch (e: any) {
        if (S.batchCtrl.signal.aborted) break
        const rs = e?.message || String(e)
        S.failedBatch.push({ id, rs })
        addLog('err', `${tg}批量下載失敗 ${id}：${rs}`)
      }
      if (i < ids.length - 1) {
        try {
          await sleep(260, S.batchCtrl.signal)
        } catch {
          break
        }
      }
    }
    const ca = S.batchCtrl.signal.aborted
    S.batchCtrl = null
    rLib()
    if (S.failedBatch.length) {
      E.libFailBox.hidden = false
      E.libFailText.textContent = `以下 ${S.failedBatch.length} 筆下載失敗：`
      const ul = h('ul', 'lfl', S.failedBatch.map((x) => h('li', null, `${x.id} — ${x.rs}`)))
      E.libFailDetails.replaceChildren(
        S.failedBatch.length > 4
          ? h('details', 'lfd', h('summary', null, `展開全部 ${S.failedBatch.length} 筆失敗原因`), ul)
          : ul,
      )
    }
    setLS(`${ca ? '已停止 · ' : '批量完成 · '}成功 ${dn} / 失敗 ${S.failedBatch.length}`, !!S.failedBatch.length)
    toast(
      `批量下載：成功 ${dn} 筆${S.failedBatch.length ? `，失敗 ${S.failedBatch.length}` : ''}`,
      S.failedBatch.length ? 'warn' : 'ok',
    )
  }

  const withBtn = async (bt: HTMLButtonElement | null, txt: string, fn: () => Promise<void>) => {
    const old = bt?.textContent
    if (bt) {
      bt.disabled = true
      bt.textContent = txt
    }
    try {
      await fn()
    } catch (e: any) {
      const m = e?.message || String(e)
      setLS(m, true)
      toast(m, 'err')
    } finally {
      if (bt) {
        bt.disabled = false
        bt.textContent = old || ''
      }
    }
  }

  const prevLib = (j: LibraryJob, bt: HTMLButtonElement | null) => {
    if (!S.token.trim()) return openAuth()
    const ex = findT(j.id)
    if (ex?.blobUrl) {
      setView('studio')
      selTake(ex.localId)
      return
    }
    withBtn(bt, '載入中…', async () => {
      const b = await dlBlob(j.id)
      const dp = findT(j.id)
      if (dp?.blobUrl) {
        setView('studio')
        selTake(dp.localId)
        return
      }
      const t = mkTake('lib', {
        jobId: String(j.id),
        status: 'completed',
        phaseStep: 4,
        prompt: String(j.prompt || ''),
        ratio: rFromSz(j.size) || S.ratio,
        duration: sDur(j.seconds, S.duration),
        size: String(j.size || ''),
        createdAt: j.created_at || 0,
        blobUrl: URL.createObjectURL(b),
        blob: b,
        posterUrl: S.posters[j.id] || null,
      })
      S.takes.unshift(t)
      capTP(t)
      setView('studio')
      selTake(t.localId)
    })
  }

  const dlLib = (j: LibraryJob, bt: HTMLButtonElement | null) => {
    if (!S.token.trim()) return openAuth()
    withBtn(bt, '下載中…', async () => {
      const b = await dlBlob(j.id)
      triggerDl(b, `${j.id}.mp4`)
      capPoster(b, j.id, () => {
        if (S.view === 'library') rLib()
      })
      S.meta.downloaded[j.id] = true
      saveMeta()
      rLib()
      toast(`已開始下載 ${j.id}.mp4`, 'ok')
    })
  }

  const mountTr = (j: LibraryJob) => {
    const ex = findT(j.id)
    if (ex) {
      setView('studio')
      selTake(ex.localId)
      if (!isRun(ex) && !ex._polling) resumePoll(ex)
      return
    }
    const t = mkTake('track', {
      jobId: String(j.id),
      status: sSt(j.status || 'queued'),
      phaseStep: j.status === 'in_progress' ? 2 : 1,
      prompt: String(j.prompt || ''),
      ratio: rFromSz(j.size) || S.ratio,
      duration: sDur(j.seconds, S.duration),
      size: String(j.size || ''),
      createdAt: j.created_at || 0,
    })
    S.takes.unshift(t)
    setView('studio')
    selTake(t.localId)
    resumePoll(t)
  }

  const fetchOne = (dl: boolean) => {
    const id = E.videoIdInput.value.trim()
    if (!id) {
      setLS('請輸入影片 ID', true)
      E.videoIdInput.focus()
      return
    }
    if (!S.token.trim()) return openAuth()
    withBtn(dl ? E.downloadOneBtn : E.fetchOneBtn, '查詢中…', async () => {
      const bv = validateBaseUrl(S.baseUrl)
      const r = await api(`/videos/${encodeURIComponent(id)}`)
      const j = await rJson(r)
      addLog(r.ok ? 'ok' : 'err', `${bv.ok ? hTag(bv) : ''}GET /videos/${id} → HTTP ${r.status}`, j)
      if (!r.ok) throw new Error(`查詢失敗：${fmtErr(r.status, j)}`)
      if (j.status === 'completed') {
        await (dl ? dlLib(j, null) : prevLib(j, null))
        setLS(`已取得 ${id}`, false)
      } else if (j.status === 'queued' || j.status === 'in_progress') {
        dl ? setLS(`${id} 目前係 ${j.status}，未可下載。`, true) : mountTr(j)
      } else {
        setLS(`${id} 狀態：${j.status}${j.error?.message ? ` · ${j.error.message}` : ''}`, true)
      }
    })
  }

  const setSeg = (onB: HTMLElement, offB: HTMLElement) => {
    onB.classList.add('active')
    setP(onB, true)
    offB.classList.remove('active')
    setP(offB, false)
  }

  const bindDrop = (el: HTMLElement, cls: string, ov?: HTMLElement) => {
    const hf = (e: DragEvent) => [...(e.dataTransfer?.types || [])].includes('Files')
    on(el, 'dragover', (ev) => {
      const e = ev as DragEvent
      if (!hf(e)) return
      e.preventDefault()
      el.classList.add(cls)
      if (ov) ov.hidden = false
    })
    on(el, 'dragleave', (ev) => {
      const e = ev as DragEvent
      if (!el.contains(e.relatedTarget as Node | null)) {
        el.classList.remove(cls)
        if (ov) ov.hidden = true
      }
    })
    on(el, 'drop', (ev) => {
      const e = ev as DragEvent
      if (!hf(e)) return
      e.preventDefault()
      e.stopPropagation()
      el.classList.remove(cls)
      if (ov) ov.hidden = true
      if (e.dataTransfer?.files) addFiles(e.dataTransfer.files)
    })
  }

  const gBtn = (id: string, k: keyof typeof S.guides, txt: string, ti: string) =>
    B(
      '!ht r1 bd0 nw',
      txt,
      () => {
        S.guides[k] = !S.guides[k]
        savePrefs()
        syncG()
        if (k === 'social' && S.guides.social && curR() !== '9:16') {
          toast('提示：短片遮擋區係按 9:16 直度設計，目前畫幅僅供參考', 'warn')
        }
      },
      { id, ap: 'false', t: ti },
    )

  const opt = (v: string, tx: string, sel?: boolean) => h('option', { value: v, selected: sel }, tx)

  // Genie 3-engine helpers
  const sniffMime = (b64: string) =>
    b64.startsWith('iVBOR')
      ? 'image/png'
      : b64.startsWith('/9j/')
        ? 'image/jpeg'
        : b64.startsWith('R0lGOD')
          ? 'image/gif'
          : 'image/webp'

  const parseJsonTxt = (raw: unknown) =>
    JSON.parse(String(raw || '{}').trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))

  const setGStat = (tx: string, cls = '') => {
    E.genieStat.hidden = !tx
    E.genieStat.className = `gns ${cls}`.trim()
    E.genieStat.textContent = tx ? redact(tx) : ''
  }

  const uGenieTaste = () => {
    const n = S.taste.picks.length
    E.genieTasteMeta.textContent = `本地品味記憶：${n} 筆`
    E.genieClearTasteBtn.hidden = !n
  }

  const uGenieCtx = () => {
    const parts: string[] = []
    if (S.images.length) parts.push(`@Image1–${S.images.length}`)
    if (S.videos.length) parts.push(`@Video1–${S.videos.length}`)
    if (S.audios.length) parts.push(`@Audio1–${S.audios.length}`)
    if (S.prevVideo) parts.push('previous_video')
    E.genieMediaCtx.hidden = !parts.length
    if (parts.length) {
      E.genieMediaCtx.textContent =
        `已偵測素材：${parts.join(' · ')}` + (allInVideos().length ? '（輸入影片秒數同樣計費）' : '')
    }
  }

  const openGenie = () => {
    uGenieTaste()
    uGenieCtx()
    E.genieModelSel.value = S.genieModel
    rGenieCards()
    openDlg(E.genieModal, E.genieIdea)
  }

  const genieApi = async (
    path: string,
    o: { method?: string; body?: any; returnModal?: HTMLElement | null; returnFocus?: HTMLElement } = {},
  ) => {
    const customB = E.genieBaseInput.value.trim() || S.genieBase.trim()
    const rawB = customB || S.baseUrl
    const v = validateBaseUrl(rawB)
    if (!v.ok) throw new Error(v.reason)
    const tok = (E.genieKeyInput.value.trim() || S.genieToken.trim()) || (customB ? '' : S.token.trim())
    if (!tok && !v.isLoopback) throw new Error('請輸入 Pay-as-you-go API Key（非本機位址唔容許空 Key）。')
    if (v.requiresAck && tok && !((v.url === S.baseUrl && S.ack) || S.genieAckOrigin === v.origin)) {
      const prevFoc = retFoc
      const ok = await askConfirm('確認傳送推理 Key', `即將將 API Key 傳送到非官方／本機位址：${v.origin}。確定繼續？`, '確認傳送')
      if (o.returnModal !== null) {
        openDlg(o.returnModal || E.genieModal, o.returnFocus || E.genieBrainBtn)
        retFoc = prevFoc
      }
      if (!ok) throw new Error('已取消連線')
      S.genieAckOrigin = v.origin
    }
    const headers: Record<string, string> = {
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      ...(o.body ? { 'Content-Type': 'application/json' } : {}),
    }
    const res = await fetch(v.url + path, {
      method: o.method || 'GET',
      headers,
      body: o.body ? JSON.stringify(o.body) : undefined,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    })
    return { res, v }
  }

  const postGenieChat = async (
    body: any,
    label: string,
    opts: { returnModal?: HTMLElement | null; returnFocus?: HTMLElement } = {},
  ) => {
    let { res, v } = await genieApi('/chat/completions', { method: 'POST', body, ...opts })
    let b = await rJson(res)
    if (!res.ok && (res.status === 400 || res.status === 422) && body.response_format?.type === 'json_schema' && v.isLoopback) {
      addLog('poll', `${hTag(v)}${label}：本機伺服器唔支援 json_schema，改試 json_object`)
      ;({ res, v } = await genieApi('/chat/completions', {
        method: 'POST',
        body: { ...body, response_format: { type: 'json_object' } },
        ...opts,
      }))
      b = await rJson(res)
    }
    addLog(res.ok ? 'ok' : 'err', `${hTag(v)}${label} → HTTP ${res.status}`, b)
    if (!res.ok) throw new Error(fmtErr(res.status, b))
    return b
  }

  // Motion Transfer Studio (⚡ 角色驅動) + Cast Library (角色庫)
  const MT_VISION_SCHEMA = {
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

  const MT_VISION_SYS = "You are a cinema motion-transfer director for Meta muse-video-2.0. Inspect the target reference portrait for identity, outfit, rendering medium, facial proportions, fine material detail, lighting and palette. Keep its visual medium by default; an explicitly selected visual style changes rendering only while preserving identity and wardrobe. Use the silent motion keyframes only for pacing, posture, choreography, and camera trajectory. Body camera only: expressions, gaze, demeanor, hair, clothing, background, hands and props, text and logos come from the character reference or explicit user direction; the motion clip supplies body movement and camera only. Audio is independent and comes from the requested audio directive. Script only: never emit @Video1 in shot_prompt. Full performance: borrow gesture and expression timing as well, keeping target identity. Follow the requested scene and audio directives. Write a positive HK Traditional Chinese director shot-list with ASCII spaces around each reference tag and stable natural transitions. Return only matching JSON: motion_summary and shot_prompt."

  const buildMotionVisionUserText = (opts: {
    characterName: string
    characterTraits: string
    characterPersona: string
    imgTags: string
    keyframeCount: number
    durationSec: number
    transferMode: MotionTransferMode
    sceneDirective: string
    audioDirective: string
    storyNote?: string
    visualStyle?: VisualStyle
  }): string => {
    const modeRule =
      opts.transferMode === 'script_only_i2v'
        ? 'Transfer mode: script_only_i2v (PURE IMAGE-TO-VIDEO — ZERO @Video1). Distill ONLY abstract pacing, posture flow, and camera trajectory from the keyframes into a pure @Image1-ONLY shot_prompt faithful to @Image1 identity and requested visual medium, Character Persona, and story. MUST NOT emit @Video1 anywhere in shot_prompt!'
        : opts.transferMode === 'full_performance'
          ? 'Transfer mode: full_performance. Lock @Image1 identity and the selected rendering medium while transferring full body choreography, hand gestures, expression timing, and camera trajectory from @Video1.'
          : 'Transfer mode: body_camera_only (PERSONA LOCK). Extract ONLY body rhythm, choreography pacing, posture shifts, and camera trajectory from @Video1. COMPLETELY DISCARD @Video1 identity, hairstyle, clothing, background, handheld objects, text, logos, audio, facial expressions, and story; preserve @Image1 prop configuration, facial expressions, gaze, and demeanor unless explicitly directed by the user.'
    const lines = [
      `Target character: ${opts.characterName || '主角'}${opts.characterTraits ? ` (${opts.characterTraits})` : ''}`,
      `Character persona & demeanor lock: ${opts.characterPersona.trim() || 'Maintain @Image1 portrait\'s intrinsic poise, independent facial expressions, and gaze.'}`,
      `Character portrait tag(s): ${opts.imgTags} (first image attached below is @Image1 — identity and original visual medium by default).`,
      `Driving motion reference: ${opts.transferMode === 'script_only_i2v' ? 'Silent choreography and camera study clip (for text distillation ONLY — DO NOT mention @Video1 in shot_prompt!)' : '@Video1 (silent motion-only choreography and camera clip)'}, target duration: ${opts.durationSec}s; next ${opts.keyframeCount} images are chronological keyframes.`,
      `Visual rendering direction (explicitly selected): ${visualStyleDirection(opts.visualStyle || S.visualStyle)}. Preserve identity and outfit; this overrides any conflicting medium suggested by the motion clip.`,
      modeRule,
      opts.storyNote?.trim() ? `User story / scene note: "${opts.storyNote.trim()}"` : '',
      `Scene directive: ${opts.sceneDirective}`,
      `Audio directive: ${opts.audioDirective}`,
      'Output motion_summary (15-35 chars HK Traditional Chinese) and a crisp 50-90 word positive HK Traditional Chinese shot_prompt anchored in the selected visual medium and natural camera wording, with ASCII spaces around every tag and zero negative words.',
    ]
    return lines.filter(Boolean).join('\n')
  }

  const getMtVisionSys = (): string => S.customMtVisionSys.trim() || MT_VISION_SYS
  const getOmniPolishSys = (): string => S.customOmniPolishSys.trim() || OMNI_POLISH_SYS

  const saveSysPrompts = () => {
    const mv = S.customMtVisionSys.trim()
    const op = S.customOmniPolishSys.trim()
    if (!mv && !op) {
      ls.d(K.sysPrompts)
    } else {
      ls.s(K.sysPrompts, JSON.stringify({ mtVision: mv, omniPolish: op }))
    }
  }

  const openSysPromptModal = () => {
    if (E.omniSpecPop && !E.omniSpecPop.hidden) {
      E.omniSpecPop.hidden = true
      E.omniSpecBtn?.setAttribute('aria-expanded', 'false')
    }
    if (E.sysMtVisionTa) E.sysMtVisionTa.value = getMtVisionSys()
    if (E.sysOmniPolishTa) E.sysOmniPolishTa.value = getOmniPolishSys()
    if (E.sysMtVisionBadge) {
      const cust = Boolean(S.customMtVisionSys.trim())
      E.sysMtVisionBadge.textContent = cust ? '已自訂' : '內建預設'
      E.sysMtVisionBadge.className = `omni-sys-bdg${cust ? ' manual' : ''}`
    }
    if (E.sysOmniPolishBadge) {
      const cust = Boolean(S.customOmniPolishSys.trim())
      E.sysOmniPolishBadge.textContent = cust ? '已自訂' : '內建預設'
      E.sysOmniPolishBadge.className = `omni-sys-bdg${cust ? ' manual' : ''}`
    }
    openDlg(E.sysPromptModal, E.sysMtVisionTa)
    if (E.sysMtVisionTa) {
      E.sysMtVisionTa.scrollTop = 0
      try {
        E.sysMtVisionTa.setSelectionRange(0, 0)
      } catch {}
    }
  }

  interface MotionVideoAsset {
    file: File
    blobUrl: string
    name: string
    w: number
    h: number
    ratio: RatioKey
    duration: number | null
    fps: number | null
    isVfr?: boolean | null
    videoCodec?: string | null
    videoStartGap?: number | null
    rotated: boolean | null
    rotDeg: number | null
    hasAudio: boolean | null
    audioIncomplete: boolean | null
    audioDur: number | null
    audioLeadGap: number | null
    audioTailGap: number | null
    sourceHasAudio: boolean
    audioMuted: boolean
    thumbUrl: string | null
    engine: string
  }

  interface MotionExtractedAudio {
    file: File
    blobUrl: string
    duration: number
    engine: 'native-ffmpeg' | 'ffmpeg-wasm'
  }

  const MT = {
    cast: [] as CastCharacter[],
    castLoaded: false,
    selCastId: '',
    tempImage: null as CastImageRef | null,
    editingId: null as string | null,
    formOpen: false,
    formName: '',
    formTraits: '',
    formPersona: '',
    formImages: [] as CastImageRef[],
    formVoice: null as CastVoiceRef | null,
    formVoicePreviewUrl: null as string | null,
    formVoicePreviewSource: null as string | null,
    castFileBusy: 0,
    castOnlyReturn: false,
    video: null as MotionVideoAsset | null,
    extractedAudio: null as MotionExtractedAudio | null,
    autoMuxOriginal: false,
    transferMode: 'body_camera_only' as MotionTransferMode,
    audioMode: 'original_audio' as MotionAudioMode,
    sceneMode: 'keep_scene' as MotionSceneMode,
    customScene: '',
    promptDirty: false,
    motionSummary: '',
    busy: false,
    aiBusy: false,
  }

  const setMtStat = (tx: string, cls: '' | 'ok' | 'warn' | 'err' = '') => {
    E.mtStatus.hidden = !tx
    E.mtStatus.className = `gns ${cls}`.trim()
    E.mtStatus.textContent = tx ? redact(tx) : ''
  }

  const castMonogram = (name: string): string => {
    const ch = Array.from(String(name || '').trim())[0]
    return ch ? ch.toUpperCase() : '✦'
  }

  const getActiveCastSelection = (): {
    name: string
    traits: string
    persona: string
    images: CastImageRef[]
    voice: CastVoiceRef | null
  } | null => {
    if (MT.selCastId === '__temp__') {
      if (!MT.tempImage) return null
      return { name: '主角', traits: '', persona: '', images: [MT.tempImage], voice: null }
    }
    const ch = MT.cast.find((c) => c.id === MT.selCastId)
    if (!ch) return null
    return {
      name: ch.name,
      traits: ch.traits,
      persona: ch.persona || '',
      images: Array.isArray(ch.images) ? ch.images : [],
      voice: ch.voice,
    }
  }

  const getEffectiveMtImages = (sel: ReturnType<typeof getActiveCastSelection>) => {
    if (!sel) return [] as Array<{ name: string; type: string; size: number; dataUrl: string; thumbUrl: string | null; w: number; h: number }>
    if (sel.images.length > 0) return sel.images
    return S.images.slice(0, MAX_CAST_IMAGES)
  }

  const reconcileMotionModes = () => {
    const sel = getActiveCastSelection()
    const canOrigAudio = !MT.video || (MT.video.sourceHasAudio && !!MT.extractedAudio)
    const canCharVoice = !!sel?.voice
    if (MT.autoMuxOriginal && !canOrigAudio) {
      MT.autoMuxOriginal = false
    }
    if (MT.audioMode === 'original_audio' && !canOrigAudio) {
      MT.audioMode = canCharVoice ? 'character_voice' : 'motion_only'
    } else if (MT.audioMode === 'character_voice' && !canCharVoice) {
      MT.audioMode = canOrigAudio ? 'original_audio' : 'motion_only'
    }
  }

  const buildCurrentMotionPrompt = (): string => {
    const sel = getActiveCastSelection()
    const effImgs = getEffectiveMtImages(sel)
    const usingCustomOutfit = Boolean(sel && sel.images.length === 0 && S.images.length > 0)
    return buildMotionTransferPrompt({
      visualStyle: S.visualStyle,
      characterName: sel?.name || '',
      characterTraits: usingCustomOutfit ? '' : (sel?.traits || ''),
      characterPersona: sel?.persona || '',
      usingCustomOutfit,
      imageCount: Math.max(1, effImgs.length),
      transferMode: MT.transferMode,
      audioMode: MT.autoMuxOriginal ? 'motion_only' : MT.audioMode,
      hasExtractedAudio: Boolean(MT.video?.sourceHasAudio && MT.extractedAudio),
      hasCharacterVoice: Boolean(sel?.voice),
      sceneMode: MT.sceneMode,
      customScene: MT.customScene,
      durationSec: MT.video?.duration ?? undefined,
      motionSummary: MT.motionSummary || undefined,
    })
  }

  const reconcileDirtyMtPrompt = () => {
    if (!E.mtPromptTa || !MT.promptDirty) return
    const sel = getActiveCastSelection()
    const imgCount = Math.max(1, getEffectiveMtImages(sel).length)
    const willHaveAudio =
      !MT.autoMuxOriginal
      && ((MT.audioMode === 'original_audio' && Boolean(MT.video?.sourceHasAudio && MT.extractedAudio))
        || (MT.audioMode === 'character_voice' && Boolean(sel?.voice)))
    const txt = E.mtPromptTa.value
    const hasBadAudio = !willHaveAudio && /@Audio\d+/i.test(txt)
    const hasBadVideo = MT.transferMode === 'script_only_i2v' && /@Video\d+/i.test(txt)
    const hasBadImg = [...txt.matchAll(/@Image(\d+)/gi)].some((m) => Number(m[1]) > imgCount)
    if (hasBadAudio || hasBadVideo || hasBadImg) {
      E.mtPromptTa.value = buildCurrentMotionPrompt()
      MT.promptDirty = false
      setMtStat('已依新驅動／聲音／角色策略更新提示詞（保留 AI 動作分析）', 'warn')
    }
  }

  const syncMtPrompt = (force = false) => {
    if (!E.mtPromptTa) return
    if (force || !MT.promptDirty) {
      E.mtPromptTa.value = buildCurrentMotionPrompt()
      if (force) MT.promptDirty = false
    } else {
      reconcileDirtyMtPrompt()
    }
  }

  const rMtCookiesTip = () => {
    if (!E.mtCookiesTip) return
    const h0 = S.health
    if (h0?.cookiesBrowser) {
      E.mtCookiesTip.className = 'spb ok'
      E.mtCookiesTip.textContent = `✓ 已啟用本機 ${h0.cookiesBrowser} cookies`
    } else if (h0?.runtime === 'node') {
      E.mtCookiesTip.className = 's11 i3'
      E.mtCookiesTip.textContent = '本機提示：若社群連結需登入，可改用 MUSE_YTDLP_COOKIES_FROM_BROWSER=chrome pnpm dev，或直接拖入 .mp4 原片。'
    } else {
      E.mtCookiesTip.className = 's11 i3'
      E.mtCookiesTip.textContent = '雲端提示：拖入 .mp4 / .mov 會由瀏覽器 FFmpeg.wasm 自動轉 24fps＋拆音；亦支援公開直連 MP4 網址。'
    }
  }

  const clearMtFormVoicePreview = () => {
    if (E.mtFormVoicePreview) {
      E.mtFormVoicePreview.hidden = true
      try {
        E.mtFormVoicePreview.pause()
        E.mtFormVoicePreview.removeAttribute('src')
        E.mtFormVoicePreview.load()
      } catch {}
    }
    if (MT.formVoicePreviewUrl) {
      try {
        URL.revokeObjectURL(MT.formVoicePreviewUrl)
      } catch {}
      MT.formVoicePreviewUrl = null
      MT.formVoicePreviewSource = null
    }
  }

  const rMtCastForm = () => {
    E.mtCastForm.hidden = !MT.formOpen
    if (!MT.formOpen) {
      clearMtFormVoicePreview()
      return
    }
    const busy = MT.castFileBusy > 0
    E.mtFormTitle.textContent = MT.editingId && MT.editingId !== '__new__' ? '編輯角色資料' : '新增自家角色到角色庫'
    if (E.mtFormName.value !== MT.formName) E.mtFormName.value = MT.formName
    if (E.mtFormTraits.value !== MT.formTraits) E.mtFormTraits.value = MT.formTraits
    if (E.mtFormPersona && E.mtFormPersona.value !== MT.formPersona) E.mtFormPersona.value = MT.formPersona
    E.mtFormImgCount.textContent = `${MT.formImages.length} / ${MAX_CAST_IMAGES} 張`
    E.mtFormAddImgBtn.disabled = busy || MT.formImages.length >= MAX_CAST_IMAGES
    E.mtFormVoiceBtn.disabled = busy
    E.mtFormSaveBtn.disabled = busy
    E.mtFormSaveBtn.textContent = busy ? '讀取檔案中…' : '儲存角色'
    E.mtFormImgList.replaceChildren(
      ...(MT.formImages.length
        ? MT.formImages.map((im, idx) =>
            D(
              'cast-im',
              h('img', { src: im.thumbUrl || im.dataUrl, alt: im.name }),
              B(
                '!cast-im-rm f fa fj',
                '×',
                () => {
                  MT.formImages.splice(idx, 1)
                  rMtCastForm()
                },
                { al: `移除角色圖 ${idx + 1}` },
              ),
            ),
          )
        : [SP('s11 i3', '可留空 — 每次開拍直接上傳新造型圖作為 @Image1，角色卡專注保存性格提示詞與聲線')]),
    )
    E.mtFormVoiceMeta.textContent = MT.formVoice
      ? `🎙 ${MT.formVoice.name}${MT.formVoice.duration ? ` (${MT.formVoice.duration.toFixed(1)}s)` : ''} · ${fmtB(MT.formVoice.size)}`
      : '未上傳專屬聲線（選填，≤ 15 MiB）'
    E.mtFormClearVoiceBtn.hidden = !MT.formVoice
    if (MT.formVoice) {
      if (MT.formVoicePreviewSource !== MT.formVoice.dataUrl || !MT.formVoicePreviewUrl) {
        clearMtFormVoicePreview()
        try {
          const vf = dataUrlToFile(MT.formVoice.dataUrl, MT.formVoice.name, MT.formVoice.type || 'audio/wav')
          MT.formVoicePreviewUrl = URL.createObjectURL(vf)
          MT.formVoicePreviewSource = MT.formVoice.dataUrl
        } catch {}
      }
      if (E.mtFormVoicePreview && MT.formVoicePreviewUrl) {
        E.mtFormVoicePreview.hidden = false
        if (E.mtFormVoicePreview.src !== MT.formVoicePreviewUrl) {
          E.mtFormVoicePreview.src = MT.formVoicePreviewUrl
        }
      }
    } else {
      clearMtFormVoicePreview()
    }
  }

  const openMtCastForm = (ch?: CastCharacter | null, focusField: 'name' | 'persona' = 'name') => {
    MT.formOpen = true
    if (ch) {
      MT.editingId = ch.id
      MT.formName = ch.name
      MT.formTraits = ch.traits
      MT.formPersona = ch.persona || ''
      MT.formImages = ch.images.map((im) => ({ ...im }))
      MT.formVoice = ch.voice ? { ...ch.voice } : null
    } else {
      MT.editingId = '__new__'
      MT.formName = ''
      MT.formTraits = ''
      MT.formPersona = ''
      MT.formImages = []
      MT.formVoice = null
    }
    rMtCastForm()
    if (focusField === 'persona' && E.mtFormPersona) E.mtFormPersona.focus()
    else E.mtFormName.focus()
  }

  const addCastFormImages = async (files: FileList | File[]) => {
    const fs = [...(files || [])]
    if (!fs.length) return
    MT.castFileBusy += 1
    rMtCastForm()
    try {
      for (const f of fs) {
        if (MT.formImages.length >= MAX_CAST_IMAGES) {
          toast(`每個角色最多 ${MAX_CAST_IMAGES} 張參考圖`, 'warn')
          break
        }
        try {
          const im = await fileToCastImage(f)
          MT.formImages.push(im)
        } catch (e: any) {
          toast(e?.message || String(e), 'err')
        }
      }
    } finally {
      MT.castFileBusy = Math.max(0, MT.castFileBusy - 1)
      rMtCastForm()
    }
  }

  const saveMtCastForm = async () => {
    if (MT.castFileBusy > 0) return
    const name = E.mtFormName.value.trim()
    const traits = E.mtFormTraits.value.trim()
    const persona = (E.mtFormPersona?.value || '').trim()
    MT.formName = name
    MT.formTraits = traits
    MT.formPersona = persona
    const existing = MT.editingId && MT.editingId !== '__new__'
      ? MT.cast.find((c) => c.id === MT.editingId)
      : null
    const id = existing?.id || makeCharacterId()
    try {
      await saveCharacter({
        id,
        name,
        traits,
        persona,
        images: MT.formImages,
        voice: MT.formVoice,
        createdAt: existing?.createdAt || Date.now(),
        updatedAt: Date.now(),
      })
      MT.cast = await listCharacters()
      MT.castLoaded = true
      MT.selCastId = id
      MT.formOpen = false
      MT.editingId = null
      const shouldReturnToCanvas = MT.castOnlyReturn
      reconcileMotionModes()
      rMtCast()
      rMtStrategy()
      syncMtPrompt()
      rMtFooter()
      if (typeof rCanvasCast === 'function') rCanvasCast()
      if (shouldReturnToCanvas || OMNI.castId === id) {
        selectCanvasCast(id, true)
        if (shouldReturnToCanvas) closeDlg(E.motionModal)
      }
      toast(`已儲存角色「${name}」`, 'ok')
    } catch (e: any) {
      toast(e?.message || String(e), 'err')
    }
  }

  const rMtCast = () => {
    const cards: HTMLElement[] = MT.cast.map((ch) => {
      const sel = MT.selCastId === ch.id
      const cover = ch.images[0]?.thumbUrl || ch.images[0]?.dataUrl || ''
      return D(
        {
          c: `cast-card rel f fc fs0${sel ? ' sel' : ''}`,
          role: 'button',
          tabIndex: 0,
          onclick: () => {
            MT.selCastId = ch.id
            reconcileMotionModes()
            rMtCast()
            rMtStrategy()
            syncMtPrompt()
            rMtFooter()
          },
          onkeydown: (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              MT.selCastId = ch.id
              reconcileMotionModes()
              rMtCast()
              rMtStrategy()
              syncMtPrompt()
              rMtFooter()
            }
          },
        },
        D(
          'cast-th rel w1 f fa fj',
          cover ? h('img', { src: cover, alt: ch.name }) : SP('cast-av-mono lg', castMonogram(ch.name)),
          D(
            'cast-act abs f fa',
            B(
              '!cast-icb',
              '✎',
              (e: MouseEvent) => {
                e.stopPropagation()
                openMtCastForm(ch)
              },
              { al: `編輯角色 ${ch.name}`, t: '編輯角色' },
            ),
            B(
              '!cast-icb del',
              '×',
              async (e: MouseEvent) => {
                e.stopPropagation()
                const prevFoc = retFoc
                const ok = await askConfirm('刪除角色', `確定從本機角色庫刪除「${ch.name}」？`, '刪除')
                openDlg(E.motionModal, E.mtAddCastBtn)
                retFoc = prevFoc
                if (!ok) return
                try {
                  await deleteCharacter(ch.id)
                  MT.cast = await listCharacters()
                  if (MT.selCastId === ch.id) {
                    MT.selCastId = MT.cast[0]?.id || (MT.tempImage ? '__temp__' : '')
                  }
                  if (OMNI.castId === ch.id) {
                    OMNI.castId = ''
                    if (OMNI.castLoadedImages) {
                      S.refVer += 1
                      S.images = []
                      OMNI.castLoadedImages = false
                      syncRef()
                    }
                  }
                  reconcileMotionModes()
                  rMtCast()
                  rMtStrategy()
                  syncMtPrompt()
                  rMtFooter()
                  if (typeof rCanvasCast === 'function') rCanvasCast()
                  toast(`已刪除角色「${ch.name}」`)
                } catch (err: any) {
                  toast(err?.message || String(err), 'err')
                }
              },
              { al: `刪除角色 ${ch.name}`, t: '刪除角色' },
            ),
          ),
        ),
        SP('s12 bold el', ch.name),
        D(
          'f fa g4 fw',
          ch.images.length ? SP('spb', `圖 ${ch.images.length}`) : SP('spb ok', '✨ 純人設卡'),
          ch.persona ? SP('spb ok', '🛡 性格') : null,
          ch.voice ? SP('spb ok', '🎙 聲線') : null,
        ),
        ch.persona ? SP('s11 i2 el', ch.persona) : ch.traits ? SP('s11 i3 el', ch.traits) : null,
      )
    })

    // Quick 1-image temporary card (no DB save required)
    const tempSel = MT.selCastId === '__temp__' && !!MT.tempImage
    cards.push(
      D(
        {
          c: `cast-card rel f fc fs0${tempSel ? ' sel' : ''}`,
          role: 'button',
          tabIndex: 0,
          onclick: () => {
            if (MT.tempImage) {
              MT.selCastId = '__temp__'
              reconcileMotionModes()
              rMtCast()
              rMtStrategy()
              syncMtPrompt()
              rMtFooter()
            } else {
              E.mtTempImgInput.click()
            }
          },
          onkeydown: (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              if (MT.tempImage) {
                MT.selCastId = '__temp__'
                reconcileMotionModes()
                rMtCast()
                rMtStrategy()
                syncMtPrompt()
                rMtFooter()
              } else {
                E.mtTempImgInput.click()
              }
            }
          },
        },
        D(
          'cast-th rel w1 f fa fj',
          MT.tempImage
            ? h('img', { src: MT.tempImage.thumbUrl || MT.tempImage.dataUrl, alt: MT.tempImage.name })
            : SP('s11 i3 tac', '+ 臨時揀 1 張圖'),
          MT.tempImage
            ? D(
                'cast-act abs f fa',
                B(
                  '!cast-icb',
                  '↻',
                  (e: MouseEvent) => {
                    e.stopPropagation()
                    E.mtTempImgInput.click()
                  },
                  { al: '更換臨時角色圖', t: '更換圖片' },
                ),
              )
            : null,
        ),
        SP('s12 bold el', MT.tempImage ? '臨時角色圖' : '免存庫即試'),
        SP('s11 i3 el', MT.tempImage ? MT.tempImage.name : '揀 1 張相直接驅動'),
      ),
    )

    E.mtCastStrip.replaceChildren(...cards)
    rMtCastForm()
  }

  const rMtVideo = () => {
    const v = MT.video
    E.mtVideoPreviewBox.hidden = !v
    if (!v) {
      try {
        E.mtPreviewVideo.pause()
        E.mtPreviewVideo.removeAttribute('src')
        E.mtPreviewVideo.load()
      } catch {}
      E.mtVideoSpecRow.replaceChildren()
      if (E.mtAudioPreviewBox) E.mtAudioPreviewBox.hidden = true
      if (E.mtAudioPreview) {
        try {
          E.mtAudioPreview.pause()
          E.mtAudioPreview.removeAttribute('src')
          E.mtAudioPreview.load()
        } catch {}
      }
      return
    }
    if (E.mtPreviewVideo.src !== v.blobUrl) {
      E.mtPreviewVideo.src = v.blobUrl
    }
    E.mtVideoName.textContent = v.name
    const durStr = v.duration ? `${v.duration.toFixed(1)}s` : `${clampMotionDuration(v.duration)}s`
    const pills: HTMLElement[] = [
      SP('spb ok', `${v.ratio} · ${v.w || getR(v.ratio).w}×${v.h || getR(v.ratio).h}`),
      SP('spb ok', `${v.fps ? `${v.fps}fps` : '24fps'} · ${durStr}`),
      v.audioMuted ? SP('spb ok', '✓ 影片已去原聲（純動作靜音軌）') : SP('spb warn', '影片保留原聲'),
      MT.extractedAudio
        ? SP('spb ok', '✓ 已分離音軌 @Audio1')
        : v.sourceHasAudio
          ? SP('spb warn', '原片有聲（拆音略過）')
          : SP('spb', '原片無音軌'),
      SP('spb', v.engine === 'browser-wasm' ? 'FFmpeg.wasm' : '原生 FFmpeg'),
    ]
    E.mtVideoSpecRow.replaceChildren(...pills)

    const aud = MT.extractedAudio
    if (E.mtAudioPreviewBox && E.mtAudioPreview) {
      E.mtAudioPreviewBox.hidden = !aud
      if (aud) {
        if (E.mtAudioPreview.src !== aud.blobUrl) {
          E.mtAudioPreview.src = aud.blobUrl
        }
      } else {
        try {
          E.mtAudioPreview.pause()
          E.mtAudioPreview.removeAttribute('src')
          E.mtAudioPreview.load()
        } catch {}
      }
    }
  }

  const rMtStrategy = () => {
    const sel = getActiveCastSelection()
    const noSourceAudio = Boolean(MT.video && (!MT.video.sourceHasAudio || !MT.extractedAudio))
    const noCharVoice = !sel?.voice

    if (E.mtAudAutoMuxBtn) {
      const autoActive = MT.autoMuxOriginal && !noSourceAudio
      E.mtAudAutoMuxBtn.classList.toggle('active', autoActive)
      E.mtAudAutoMuxBtn.setAttribute('aria-checked', String(autoActive))
      E.mtAudAutoMuxBtn.disabled = noSourceAudio
      E.mtAudAutoMuxBtn.title = noSourceAudio
        ? '原片沒有音軌可供自動合回'
        : '推薦：以純靜音動作影片生成，出片完成後自動背景無損合回原片 BGM（零雜音互撞）'
    }

    const origActive = !MT.autoMuxOriginal && MT.audioMode === 'original_audio'
    E.mtAudOrigBtn.classList.toggle('active', origActive)
    E.mtAudOrigBtn.setAttribute('aria-checked', String(origActive))
    E.mtAudOrigBtn.disabled = noSourceAudio
    E.mtAudOrigBtn.title = noSourceAudio ? '原片沒有音軌可供分離' : '將原片音軌以 @Audio1 交由 Meta 同步節拍與對白'

    const motionActive = !MT.autoMuxOriginal && MT.audioMode === 'motion_only'
    E.mtAudMotionBtn.classList.toggle('active', motionActive)
    E.mtAudMotionBtn.setAttribute('aria-checked', String(motionActive))

    const voiceActive = !MT.autoMuxOriginal && MT.audioMode === 'character_voice'
    E.mtAudVoiceBtn.classList.toggle('active', voiceActive)
    E.mtAudVoiceBtn.setAttribute('aria-checked', String(voiceActive))
    E.mtAudVoiceBtn.disabled = noCharVoice
    E.mtAudVoiceBtn.title = noCharVoice ? '請先於角色庫為所選角色上傳聲線樣本' : '使用角色庫專屬聲線作為 @Audio1'

    if (E.mtModeBodyBtn && E.mtModeScriptBtn && E.mtModeFullBtn) {
      ;(
        [
          [E.mtModeBodyBtn, 'body_camera_only'],
          [E.mtModeScriptBtn, 'script_only_i2v'],
          [E.mtModeFullBtn, 'full_performance'],
        ] as const
      ).forEach(([btn, mode]) => {
        const active = MT.transferMode === mode
        btn.classList.toggle('active', active)
        btn.setAttribute('aria-checked', String(active))
      })
    }

    E.mtSceneKeepBtn.classList.toggle('active', MT.sceneMode === 'keep_scene')
    E.mtSceneKeepBtn.setAttribute('aria-checked', String(MT.sceneMode === 'keep_scene'))
    E.mtSceneCustomBtn.classList.toggle('active', MT.sceneMode === 'custom_scene')
    E.mtSceneCustomBtn.setAttribute('aria-checked', String(MT.sceneMode === 'custom_scene'))
    E.mtCustomSceneInput.hidden = MT.sceneMode !== 'custom_scene'
  }

  const rMtFooter = () => {
    const sel = getActiveCastSelection()
    const hasChar = Boolean(sel)
    const hasImgs = Boolean(sel && getEffectiveMtImages(sel).length > 0)
    const hasVid = Boolean(MT.video)
    const busy = MT.busy || MT.aiBusy
    const noImgTip = hasChar && !hasImgs ? '此純人設角色未設預設圖，請先於控制台上傳今次造型圖或揀「臨時揀 1 張圖」' : ''
    E.mtResolveBtn.disabled = busy
    E.mtPickVidBtn.disabled = busy
    E.mtAiRefineBtn.disabled = busy || !hasVid || !hasImgs
    E.mtAiRefineBtn.title = noImgTip || '由 AI 視覺分析 4 張關鍵幀自動精寫提示詞'
    E.mtApplyBtn.disabled = busy || !hasChar || !hasImgs || !hasVid
    E.mtApplyBtn.title = noImgTip
    E.mtApplyRollBtn.disabled = busy || !hasChar || !hasImgs || !hasVid
    E.mtApplyRollBtn.title = noImgTip
  }

  const setMtVideoAsset = async (
    file: File,
    sourceHasAudio: boolean,
    ratioHint: RatioKey | undefined,
    engine: string,
    extractedAudio: MotionExtractedAudio | null,
    audioMuted = true,
  ) => {
    const probed = await probeVideoFile(file)
    const oldUrl = MT.video?.blobUrl
    const oldAudUrl = MT.extractedAudio?.blobUrl
    const ratio = (probed.w && probed.h ? rFromSz(`${probed.w}x${probed.h}`) : null) || ratioHint || '16:9'
    const nextVid: MotionVideoAsset = {
      file,
      blobUrl: probed.blobUrl,
      name: file.name,
      w: probed.w,
      h: probed.h,
      ratio,
      duration: probed.duration,
      fps: probed.fps,
      isVfr: probed.isVfr ?? null,
      videoCodec: probed.videoCodec ?? null,
      videoStartGap: probed.videoStartGap ?? null,
      rotated: probed.rotated,
      rotDeg: probed.rotDeg,
      hasAudio: probed.hasAudio,
      audioIncomplete: probed.audioIncomplete,
      audioDur: probed.audioDur,
      audioLeadGap: probed.audioLeadGap,
      audioTailGap: probed.audioTailGap,
      sourceHasAudio,
      audioMuted,
      thumbUrl: probed.thumbUrl,
      engine,
    }
    MT.video = nextVid
    MT.extractedAudio = extractedAudio
    MT.motionSummary = ''
    if (oldUrl && oldUrl !== probed.blobUrl && !isBlobInUse(oldUrl)) {
      try {
        URL.revokeObjectURL(oldUrl)
      } catch {}
    }
    if (oldAudUrl && oldAudUrl !== extractedAudio?.blobUrl && !isBlobInUse(oldAudUrl)) {
      try {
        URL.revokeObjectURL(oldAudUrl)
      } catch {}
    }
    if (extractedAudio) {
      MT.autoMuxOriginal = true
      MT.audioMode = 'motion_only'
      setLastExtractedAudio(extractedAudio)
    } else {
      MT.autoMuxOriginal = false
    }

    reconcileMotionModes()
    rMtVideo()
    rMtStrategy()
    syncMtPrompt(true)
    rMtFooter()
  }

  const processMotionUrl = async () => {
    if (MT.busy) return
    const raw = E.mtUrlInput.value.trim()
    if (!raw) {
      setMtStat('請先貼上 IG Reel / TikTok / YouTube 或公開 MP4 連結。', 'warn')
      E.mtUrlInput.focus()
      return
    }
    MT.busy = true
    rMtFooter()
    setMtStat('正在抓取並轉檔動作來源影片（24fps 720p）…')
    let extractedAudio: MotionExtractedAudio | null = null
    try {
      const res = await processor.resolveMediaUrl(raw, 'video', {
        ratio: 'auto',
        maxSec: 30,
        onProgress: (stage, pct) => setMtStat(formatProgress(stage, pct)),
        onLog: addLog,
      })
      if (res.kind !== 'video') throw new Error('連結並非有效影片檔案。')

      let detectedSourceAudio = res.sourceHasAudio
      if (detectedSourceAudio) {
        setMtStat('正在分離原片乾淨音軌（@Audio1）…')
        try {
          const extAud = await processor.extractAudioFromVideo(res.file, {
            filename: res.file.name,
            onProgress: (stage, pct) => setMtStat(formatProgress(stage, pct)),
            onLog: addLog,
          })
          extractedAudio = { ...extAud, blobUrl: URL.createObjectURL(extAud.file) }
        } catch (e: any) {
          if (e instanceof MediaProcessorError && e.code === 'no_audio_track') {
            detectedSourceAudio = false
          } else {
            addLog('poll', `自動拆音略過（仍會將影片轉為純動作靜音軌）：${e?.message || e}`)
          }
        }
      }

      setMtStat('正在去除影片原聲並封裝純動作靜音軌（@Video1）…')
      const mutedRes = await processor.muteVideoFile(res.file, {
        filename: res.file.name,
        ratio: res.meta.ratio,
        maxSec: 30,
        hasAudio: detectedSourceAudio,
        onProgress: (stage, pct) => setMtStat(formatProgress(stage, pct)),
        onLog: addLog,
      })

      const finalExtracted = extractedAudio
      extractedAudio = null
      await setMtVideoAsset(
        mutedRes.file,
        detectedSourceAudio,
        mutedRes.meta.ratio || res.meta.ratio,
        mutedRes.meta.engine || res.meta.engine || 'native-ffmpeg',
        finalExtracted,
        true,
      )
      setMtStat(
        `✓ 影片已去原聲（純動作靜音軌 · ${MT.video?.ratio} · ${MT.video?.duration ? `${MT.video.duration.toFixed(1)}s` : '≤30s'}${
          MT.extractedAudio ? ' · 已分離音軌 @Audio1' : ' · 原片無音軌'
        }）`,
        'ok',
      )
    } catch (e: any) {
      if (extractedAudio?.blobUrl) {
        try {
          URL.revokeObjectURL(extractedAudio.blobUrl)
        } catch {}
      }
      setMtStat(e?.message || String(e), e instanceof MediaProcessorError && e.code === 'needs_local_ytdlp' ? 'warn' : 'err')
    } finally {
      MT.busy = false
      rMtFooter()
    }
  }

  const processMotionFiles = async (files: FileList | File[]) => {
    if (MT.busy) return
    const list = [...(files || [])]
    if (!list.length) return
    MT.busy = true
    rMtFooter()
    setMtStat('正在分析並轉檔純動作靜音影片（24fps 720p）…')
    let extractedAudio: MotionExtractedAudio | null = null
    try {
      const classified = await Promise.all(
        list.map(async (f) => {
          const isMp4OrMov = VID_MIME_OK.includes(f.type) || VID_EXT_RE.test(f.name || '')
          const mp4 = isMp4OrMov ? await parseMp4Meta(f) : null
          const role = classifyDashMedia({
            name: f.name,
            type: f.type,
            hasVideo: mp4?.hasVideo ?? null,
            hasAudio: mp4?.hasAudio ?? null,
            duration: mp4?.videoDur ?? null,
          })
          return { item: { file: f, mp4 }, role }
        }),
      )
      const paired = pairDashMedia(classified)
      let videoEntry = paired.pairs[0]?.video || null
      const companionAudio = paired.pairs[0]?.audio?.file || null
      if (!videoEntry) {
        const fallbackVid = classified.find(
          (c) =>
            String(c.item.file.type || '').startsWith('video/')
            || /\.(?:mp4|mov|webm|mkv)$/i.test(c.item.file.name || ''),
        )
        if (!fallbackVid) throw new Error('請選取有效影片檔（.mp4 / .mov / .webm）。')
        videoEntry = fallbackVid.item
      }

      // Step 1: ALWAYS transcode @Video1 with muteAudio: true (pure silent motion-only track)
      const res = await processor.transcodeVideoFile(videoEntry.file, {
        filename: videoEntry.file.name,
        ratio: 'auto',
        maxSec: 30,
        hasAudio: companionAudio ? true : videoEntry.mp4?.hasAudio ?? null,
        muteAudio: true,
        onProgress: (stage, pct) => setMtStat(formatProgress(stage, pct)),
        onLog: addLog,
      })

      // Step 2: Extract clean @Audio1 directly from the ORIGINAL unmuted source (companionAudio or videoEntry.file)
      let detectedSourceAudio = Boolean(
        companionAudio || res.sourceHasAudio || videoEntry.mp4?.hasAudio === true,
      )
      if (detectedSourceAudio) {
        const audioSource = companionAudio || videoEntry.file
        setMtStat('正在從原片分離乾淨音軌（@Audio1）…')
        try {
          const extAud = await processor.extractAudioFromVideo(audioSource, {
            filename: audioSource.name,
            onProgress: (stage, pct) => setMtStat(formatProgress(stage, pct)),
            onLog: addLog,
          })
          extractedAudio = { ...extAud, blobUrl: URL.createObjectURL(extAud.file) }
        } catch (e: any) {
          if (e instanceof MediaProcessorError && e.code === 'no_audio_track') {
            detectedSourceAudio = false
          } else {
            addLog('poll', `自動拆音略過（仍可繼續驅動純動作影片）：${e?.message || e}`)
          }
        }
      }

      const finalExtracted = extractedAudio
      extractedAudio = null
      await setMtVideoAsset(
        res.file,
        detectedSourceAudio,
        res.meta.ratio,
        res.meta.engine || 'browser-wasm',
        finalExtracted,
        true,
      )
      setMtStat(
        `✓ 影片已去原聲（純動作靜音軌 · ${MT.video?.ratio} · ${MT.video?.duration ? `${MT.video.duration.toFixed(1)}s` : '≤30s'}${
          MT.extractedAudio ? ' · 已分離音軌 @Audio1' : ' · 原片無音軌'
        }）`,
        'ok',
      )
    } catch (e: any) {
      if (extractedAudio?.blobUrl) {
        try {
          URL.revokeObjectURL(extractedAudio.blobUrl)
        } catch {}
      }
      setMtStat(`處理影片失敗：${e?.message || e}`, 'err')
    } finally {
      MT.busy = false
      rMtFooter()
    }
  }

  const runMtAiVisionPrompt = async () => {
    if (MT.aiBusy || MT.busy) return
    if (!MT.video) {
      setMtStat('請先於步驟 2 載入動作來源影片。', 'warn')
      return
    }
    const sel = getActiveCastSelection()
    if (!sel) {
      setMtStat('請先於步驟 1 揀選自家角色或臨時角色圖。', 'warn')
      return
    }
    const effImgs = getEffectiveMtImages(sel)
    const refImg = effImgs[0]
    if (!refImg) {
      setMtStat('此純人設角色未設預設圖，請先上傳今次造型圖（或用「臨時揀 1 張圖」）再執行 AI 睇片精寫。', 'warn')
      return
    }
    const usingCustomOutfit = sel.images.length === 0 && S.images.length > 0
    MT.aiBusy = true
    rMtFooter()
    setMtStat('正在截取影片 4 張關鍵幀並請 AI 睇片精寫提示詞…')
    try {
      const keyframes = await extractVideoKeyframes(MT.video.file, 4)
      if (!keyframes.length) {
        throw new Error('無法從影片擷取關鍵幀畫面，請確認影片可正常播放。')
      }
      const imgTags = effImgs.map((_, i) => `@Image${i + 1}`).join(' ')
      const audioDesc =
        MT.autoMuxOriginal && MT.extractedAudio
          ? 'Silent motion-only @Video1: original BGM will be losslessly muxed after generation. Write clean natural ambient motion cues and DO NOT emit any @Audio1 tag.'
          : MT.audioMode === 'original_audio' && MT.extractedAudio
            ? 'Keep original audio via @Audio1 (exact music/beat/speech sync).'
            : MT.audioMode === 'character_voice' && sel.voice
              ? 'Use character voice timbre via @Audio1 synced to @Video1 expressions/rhythm.'
              : 'Motion only: clean natural ambient sound matching the scene.'
      const sceneDesc =
        MT.sceneMode === 'custom_scene' && MT.customScene.trim()
          ? `Render the custom scene "${MT.customScene.trim()}" in the selected visual medium, preserving @Image1 identity, wardrobe and palette.`
          : 'Anchor environment and atmosphere to @Image1\'s palette and world in the selected visual medium (never @Video1\'s lighting/story).'

      const uParts: any[] = [
        {
          type: 'text',
          text: buildMotionVisionUserText({
            characterName: sel.name,
            characterTraits: usingCustomOutfit ? '' : sel.traits,
            characterPersona: sel.persona,
            imgTags,
            keyframeCount: keyframes.length,
            durationSec: clampMotionDuration(MT.video.duration),
            transferMode: MT.transferMode,
            sceneDirective: sceneDesc,
            audioDirective: audioDesc,
            storyNote: MT.sceneMode === 'custom_scene' ? MT.customScene : '',
          }),
        },
        { type: 'image_url', image_url: { url: refImg.thumbUrl || refImg.dataUrl } },
        ...keyframes.map((kf) => ({ type: 'image_url', image_url: { url: kf } })),
      ]

      const model = E.genieModelSel?.value || S.genieModel
      const body = {
        model,
        messages: [
          { role: 'system', content: getMtVisionSys() },
          { role: 'user', content: uParts },
        ],
        response_format: MT_VISION_SCHEMA,
      }
      addLog('req', `POST /chat/completions（AI 睇片精寫 · ${model} · ${keyframes.length} 關鍵幀）`, {
        model,
        keyframes: keyframes.length,
        audioMode: MT.audioMode,
        sceneMode: MT.sceneMode,
      })
      const b = await postGenieChat(body, 'POST /chat/completions (motion-vision)', {
        returnModal: E.motionModal,
        returnFocus: E.mtAiRefineBtn,
      })
      const parsed = parseJsonTxt(b?.choices?.[0]?.message?.content)
      let shot = String(parsed?.shot_prompt || '').trim()
      const summary = String(parsed?.motion_summary || '').trim()
      if (!shot) throw new Error('AI 未回傳有效提示詞。')
      if (MT.transferMode === 'script_only_i2v') {
        shot = shot.replace(/\s*@Video\d+\b/gi, '').replace(/[ \t]{2,}/g, ' ').trim()
      }
      MT.motionSummary = summary
      MT.promptDirty = true
      E.mtPromptTa.value = shot.slice(0, MAX_LEN)
      setMtStat(`✦ AI 睇片精寫完成（已分析 ${keyframes.length} 張關鍵幀${summary ? ` · ${summary}` : ''}）`, 'ok')
    } catch (e: any) {
      setMtStat(`AI 睇片精寫失敗：${e?.message || e}`, 'err')
    } finally {
      MT.aiBusy = false
      rMtFooter()
    }
  }

  const applyMotionToConsole = async (andRoll = false) => {
    if (MT.busy || MT.aiBusy) return
    const sel = getActiveCastSelection()
    if (!sel) {
      setMtStat('請先於步驟 1 揀選角色或臨時角色圖。', 'warn')
      return
    }
    const effImgs = getEffectiveMtImages(sel)
    if (!effImgs.length) {
      setMtStat('此純人設角色未設預設圖，請先上傳今次造型圖（或用「臨時揀 1 張圖」）再套用。', 'warn')
      return
    }
    if (!MT.video) {
      setMtStat('請先於步驟 2 載入動作來源影片。', 'warn')
      return
    }
    reconcileMotionModes()
    pushUndo('套用一鍵角色驅動')

    const oldV = S.videos.slice()
    const oldA = S.audios.slice()
    const oldP = S.prevVideo

    // 1. Character portrait images -> @Image1..N (preserve custom uploaded S.images for 0-image persona Cast)
    if (sel.images.length > 0) {
      S.refVer += 1
      S.images = sel.images.slice(0, MAX_IMG).map((im) => ({
        id: ++imgSeq,
        name: im.name,
        type: im.type,
        size: im.size,
        dataUrl: im.dataUrl,
        thumbUrl: im.thumbUrl,
        w: im.w,
        h: im.h,
      }))
      OMNI.castLoadedImages = MT.selCastId !== '__temp__'
    } else {
      OMNI.castLoadedImages = false
    }
    OMNI.castId = MT.selCastId === '__temp__' ? '' : MT.selCastId

    // 2. Normalized motion video -> @Video1
    const v = MT.video
    const vidBlobUrl = URL.createObjectURL(v.file)
    S.videos = [
      {
        id: ++vidSeq,
        source: 'file',
        file: v.file,
        blobUrl: vidBlobUrl,
        ownsBlobUrl: true,
        name: v.name,
        size: v.file.size,
        type: 'video/mp4',
        videoId: '',
        fileId: '',
        fileOrigin: '',
        url: '',
        w: v.w,
        h: v.h,
        duration: v.duration,
        fps: v.fps,
        isVfr: v.isVfr ?? null,
        videoCodec: v.videoCodec ?? null,
        videoStartGap: v.videoStartGap ?? null,
        rotated: v.rotated,
        rotDeg: v.rotDeg,
        hasAudio: v.hasAudio,
        audioIncomplete: v.audioIncomplete,
        audioDur: v.audioDur,
        audioLeadGap: v.audioLeadGap,
        audioTailGap: v.audioTailGap,
        detectedHtml: false,
        badContainer: false,
        isMov: false,
        unverifiedUrl: false,
        thumbUrl: v.thumbUrl,
        uploading: false,
      },
    ]

    // 3. Audio track per audioMode -> @Audio1 or [] (+ auto-mux arming)
    if (MT.autoMuxOriginal && MT.extractedAudio) {
      S.audios = []
      S.pendingAutoMux = {
        file: MT.extractedAudio.file,
        name: MT.extractedAudio.file.name,
        duration: MT.extractedAudio.duration,
        mode: 'replace',
      }
    } else if (MT.audioMode === 'original_audio' && MT.extractedAudio) {
      S.pendingAutoMux = null
      const af = MT.extractedAudio.file
      const audMeta = await probeAudioFile(af)
      S.audios = [
        {
          id: ++audSeq,
          source: 'file',
          file: af,
          blobUrl: audMeta.blobUrl,
          ownsBlobUrl: true,
          name: af.name,
          size: af.size,
          type: af.type || 'audio/wav',
          fileId: '',
          fileOrigin: '',
          url: '',
          duration: audMeta.duration ?? (MT.extractedAudio.duration || null),
          uploading: false,
        },
      ]
    } else if (MT.audioMode === 'character_voice' && sel.voice) {
      S.pendingAutoMux = null
      const af = dataUrlToFile(sel.voice.dataUrl, sel.voice.name, sel.voice.type || 'audio/wav')
      const audMeta = await probeAudioFile(af)
      S.audios = [
        {
          id: ++audSeq,
          source: 'file',
          file: af,
          blobUrl: audMeta.blobUrl,
          ownsBlobUrl: true,
          name: af.name,
          size: af.size,
          type: af.type || sel.voice.type || 'audio/wav',
          fileId: '',
          fileOrigin: '',
          url: '',
          duration: audMeta.duration ?? sel.voice.duration,
          uploading: false,
        },
      ]
    } else {
      S.pendingAutoMux = null
      S.audios = []
    }

    // 4. Clear previous_video, set ratio + duration + prompt
    S.prevVideo = null
    oldV.forEach(maybeRevokeBlob)
    oldA.forEach(maybeRevokeBlob)
    if (oldP) maybeRevokeBlob(oldP)

    setRatio(v.ratio)
    setDur(clampMotionDuration(v.duration))
    let safePrompt: string = String(E.mtPromptTa.value || '').trim() || buildCurrentMotionPrompt()
    const omitVideos = MT.transferMode === 'script_only_i2v'
    if (omitVideos) {
      safePrompt = safePrompt
        .replace(/\s*@Video\d+\b/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim()
    }
    if (S.audios.length === 0) {
      safePrompt = safePrompt
        .replace(/\s*@Audio\d+\b/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim()
    }
    safePrompt = safePrompt.replace(/@Image(\d+)\b/gi, (m: string, numStr: string) => {
      const n = Number(numStr)
      return n >= 1 && n <= S.images.length ? m : '@Image1'
    })
    const finalPrompt = safePrompt.slice(0, MAX_LEN)
    E.prompt.value = finalPrompt
    OMNI.transferMode = MT.transferMode

    setView('studio')
    selTake(null)
    syncAllMedia()
    onPrIn()
    closeDlg(E.motionModal)

    toast(
      andRoll ? '已填入角色驅動設定，準備開拍…' : '已填入角色驅動素材與劇本（可再微調或開拍）',
      'ok',
      { actionLabel: '復原', onAction: restoreUndo },
    )
    if (andRoll) {
      void startGen({ omitVideos })
    }
  }

  const openMotionStudio = async (opts?: {
    preloadFromConsole?: boolean
    castId?: string
    openCastForm?: boolean
    editCastId?: string
  }) => {
    const isCastSheet = Boolean((opts?.openCastForm || opts?.editCastId) && !S.proMode)
    MT.castOnlyReturn = isCastSheet
    MT.transferMode = OMNI.transferMode
    E.motionModal.classList.toggle('cast-only', MT.castOnlyReturn)
    openDlg(E.motionModal, opts?.editCastId ? E.mtFormPersona : opts?.openCastForm ? E.mtFormName : E.mtUrlInput)
    if (!MT.castLoaded) {
      MT.cast = await listCharacters()
      MT.castLoaded = true
    }
    const seedTempFromConsole = () => {
      const im = S.images[0]
      if (!im) return false
      MT.tempImage = {
        id: String(im.id),
        name: im.name,
        type: im.type,
        size: im.size,
        dataUrl: im.dataUrl,
        thumbUrl: im.thumbUrl,
        w: im.w,
        h: im.h,
      }
      MT.selCastId = '__temp__'
      return true
    }
    if (opts?.editCastId && MT.cast.some((c) => c.id === opts.editCastId)) {
      MT.selCastId = opts.editCastId
    } else if (opts?.castId && MT.cast.some((c) => c.id === opts.castId)) {
      MT.selCastId = opts.castId
    } else if (opts?.preloadFromConsole && S.images.length > 0) {
      seedTempFromConsole()
    } else if (!MT.selCastId && !MT.tempImage && S.images.length > 0) {
      seedTempFromConsole()
    } else if (!MT.selCastId && MT.cast[0]) {
      MT.selCastId = MT.cast[0].id
    }
    if (!S.health) {
      try {
        S.health = await processor.getHealth()
      } catch {}
    }
    reconcileMotionModes()
    rMtCookiesTip()
    rMtCast()
    rMtVideo()
    rMtStrategy()
    syncMtPrompt()
    rMtFooter()
    if (opts?.editCastId) {
      const targetCh = MT.cast.find((c) => c.id === opts.editCastId) || null
      openMtCastForm(targetCh, 'persona')
    } else if (opts?.openCastForm) {
      openMtCastForm(null, 'name')
    }
    const firstConsoleVid = S.videos.find((v) => v.source === 'file' && !!v.file && !v.detectedHtml)
    if (opts?.preloadFromConsole && firstConsoleVid?.file && !MT.busy) {
      void processMotionFiles([firstConsoleVid.file])
    }
  }

  const setLastExtractedAudio = (ext: { file: File; duration: number }) => {
    const oldUrl = S.lastExtractedAudio?.blobUrl
    const nextUrl = URL.createObjectURL(ext.file)
    S.lastExtractedAudio = {
      file: ext.file,
      name: ext.file.name,
      duration: ext.duration,
      blobUrl: nextUrl,
    }
    if (oldUrl && oldUrl !== nextUrl && !isBlobInUse(oldUrl)) {
      try {
        URL.revokeObjectURL(oldUrl)
      } catch {}
    }
  }

  type MuxTarget =
    | { kind: 'take'; takeId: string; name: string; duration: number | null }
    | { kind: 'video'; idx: number; id: number; name: string; duration: number | null }
    | { kind: 'prev'; id: number; name: string; duration: number | null }

  interface MuxAudioSource {
    key: string
    label: string
    file: File
    name: string
    duration: number | null
    previewUrl: string
    ownsPreviewUrl: boolean
  }

  const MUX = {
    target: null as MuxTarget | null,
    sources: [] as MuxAudioSource[],
    selKey: '',
    customSource: null as MuxAudioSource | null,
    mode: 'replace' as MuxAudioMode,
    offsetSec: 0,
    audioGain: 100,
    originalGain: 25,
    busy: false,
  }

  const revokeMuxSources = (includeCustom = false) => {
    for (const s of MUX.sources) {
      if (s.ownsPreviewUrl && s.previewUrl) {
        try {
          URL.revokeObjectURL(s.previewUrl)
        } catch {}
      }
    }
    MUX.sources = []
    if (includeCustom && MUX.customSource?.ownsPreviewUrl && MUX.customSource.previewUrl) {
      try {
        URL.revokeObjectURL(MUX.customSource.previewUrl)
      } catch {}
      MUX.customSource = null
    }
  }

  const getSelectedMuxSource = (): MuxAudioSource | null => {
    if (MUX.selKey === '__custom__') return MUX.customSource
    return MUX.sources.find((s) => s.key === MUX.selKey) || null
  }

  const setMuxStat = (tx: string, cls: '' | 'ok' | 'warn' | 'err' = '') => {
    E.muxStatus.hidden = !tx
    E.muxStatus.className = `gns ${cls}`.trim()
    E.muxStatus.textContent = tx ? redact(tx) : ''
  }

  const rMuxUI = () => {
    const t = MUX.target
    E.muxTargetInfo.textContent = t
      ? `目標影片：${t.name}${t.duration ? `（${t.duration.toFixed(1)}s）` : ''}`
      : ''

    const chips: HTMLElement[] = MUX.sources.map((src) =>
      B(
        `!mt-pill mux-chip${MUX.selKey === src.key ? ' active' : ''}`,
        SP('el', src.label),
        () => {
          MUX.selKey = src.key
          setMuxStat('')
          rMuxUI()
        },
        { t: src.label },
      ),
    )
    if (MUX.customSource) {
      chips.push(
        B(
          `!mt-pill mux-chip${MUX.selKey === '__custom__' ? ' active' : ''}`,
          SP('el', `📎 ${MUX.customSource.name}`),
          () => {
            MUX.selKey = '__custom__'
            setMuxStat('')
            rMuxUI()
          },
          { t: `📎 ${MUX.customSource.name}` },
        ),
      )
    }
    if (!chips.length) {
      chips.push(SP('s11 i3', '未有已載入音軌，請由下方揀取或拖入音訊／影片檔'))
    }
    E.muxSourceChips.replaceChildren(...chips)

    const sel = getSelectedMuxSource()
    E.muxAudioPreviewBox.hidden = !sel
    if (sel) {
      E.muxAudioPreviewLabel.textContent = `已選音源：${sel.name}${sel.duration ? `（${sel.duration.toFixed(1)}s）` : ''}`
      if (E.muxAudioPreview.src !== sel.previewUrl) {
        E.muxAudioPreview.src = sel.previewUrl
      }
    } else {
      try {
        E.muxAudioPreview.pause()
        E.muxAudioPreview.removeAttribute('src')
        E.muxAudioPreview.load()
      } catch {}
    }

    E.muxModeReplaceBtn.classList.toggle('active', MUX.mode === 'replace')
    E.muxModeReplaceBtn.setAttribute('aria-checked', String(MUX.mode === 'replace'))
    E.muxModeMixBtn.classList.toggle('active', MUX.mode === 'mix')
    E.muxModeMixBtn.setAttribute('aria-checked', String(MUX.mode === 'mix'))
    E.muxMixRow.hidden = MUX.mode !== 'mix'
    E.muxAudioGainRange.value = String(MUX.audioGain)
    E.muxAudioGainPct.textContent = `${MUX.audioGain}%`
    E.muxOrigGainRange.value = String(MUX.originalGain)
    E.muxOrigGainPct.textContent = `${MUX.originalGain}%`
    if (document.activeElement !== E.muxOffsetInput) {
      E.muxOffsetInput.value = String(MUX.offsetSec)
    }

    const canRun = !MUX.busy && Boolean(t) && Boolean(sel)
    E.muxApplyBtn.disabled = !canRun
    E.muxApplyDlBtn.disabled = !canRun
    E.muxPickFileBtn.disabled = MUX.busy
  }

  const pickMuxCustomFile = (file: File | null | undefined) => {
    if (!file) return
    if (MUX.customSource?.ownsPreviewUrl && MUX.customSource.previewUrl) {
      try {
        URL.revokeObjectURL(MUX.customSource.previewUrl)
      } catch {}
    }
    const previewUrl = URL.createObjectURL(file)
    MUX.customSource = {
      key: '__custom__',
      label: `📎 ${file.name}`,
      file,
      name: file.name,
      duration: null,
      previewUrl,
      ownsPreviewUrl: true,
    }
    MUX.selKey = '__custom__'
    setMuxStat('')
    rMuxUI()
  }

  const openMuxModal = async (target: MuxTarget, triggerEl?: HTMLElement | null) => {
    MUX.target = target
    MUX.busy = false
    setMuxStat('')

    if (!MT.castLoaded) {
      try {
        MT.cast = await listCharacters()
        MT.castLoaded = true
      } catch {}
    }

    revokeMuxSources(false)
    const list: MuxAudioSource[] = []

    if (S.lastExtractedAudio) {
      const durTag = S.lastExtractedAudio.duration ? ` (${S.lastExtractedAudio.duration.toFixed(1)}s)` : ''
      list.push({
        key: 'extracted',
        label: `🎬 拆出原聲 · ${S.lastExtractedAudio.name}${durTag}`,
        file: S.lastExtractedAudio.file,
        name: S.lastExtractedAudio.name,
        duration: S.lastExtractedAudio.duration || null,
        previewUrl: S.lastExtractedAudio.blobUrl,
        ownsPreviewUrl: false,
      })
    }

    S.audios.forEach((a, idx) => {
      if (a.source === 'file' && a.file) {
        const hasUrl = Boolean(a.blobUrl)
        list.push({
          key: `aud_${a.id}`,
          label: `@Audio${idx + 1} · ${a.name}`,
          file: a.file,
          name: a.name,
          duration: a.duration,
          previewUrl: a.blobUrl || URL.createObjectURL(a.file),
          ownsPreviewUrl: !hasUrl,
        })
      }
    })

    MT.cast.forEach((ch) => {
      if (ch.voice) {
        const f = dataUrlToFile(ch.voice.dataUrl, ch.voice.name, ch.voice.type || 'audio/wav')
        list.push({
          key: `cast_${ch.id}`,
          label: `🎙 ${ch.name} 聲線`,
          file: f,
          name: ch.voice.name,
          duration: ch.voice.duration,
          previewUrl: URL.createObjectURL(f),
          ownsPreviewUrl: true,
        })
      }
    })

    MUX.sources = list
    if (list[0]) {
      MUX.selKey = list[0].key
    } else if (MUX.customSource) {
      MUX.selKey = '__custom__'
    } else {
      MUX.selKey = ''
    }

    openDlg(E.muxModal, E.muxPickFileBtn)
    if (triggerEl) retFoc = triggerEl
    rMuxUI()
  }

  const openMuxForActiveTake = async () => {
    const t = actT()
    if (!t?.blob) {
      toast('請先等待影片下載完成再合音', 'warn')
      return
    }
    await openMuxModal(
      {
        kind: 'take',
        takeId: t.localId,
        name: `鏡 ${p2(t.num)}${t.jobId ? ` · ${t.jobId}` : ''}`,
        duration: t.actualDur || t.duration || null,
      },
      E.muxAudioBtn,
    )
  }

  const openMuxForLightboxVideo = async () => {
    const isPrev = S.lbKind === 'prev'
    const idx = S.lbIdx
    const item = isPrev ? S.prevVideo : S.lbKind === 'video' ? S.videos[idx] : null
    if (!item || item.source !== 'file' || !item.file || item.detectedHtml) {
      toast('僅支援對本機 MP4 影片進行無損合音', 'warn')
      return
    }
    const prevFoc = retFoc
    closeDlg(E.lightboxModal, true)
    await openMuxModal(
      isPrev
        ? { kind: 'prev', id: item.id, name: `previous_video · ${item.name}`, duration: item.duration }
        : { kind: 'video', idx, id: item.id, name: `@Video${idx + 1} · ${item.name}`, duration: item.duration },
      prevFoc as HTMLElement | null,
    )
  }

  const revertActiveTakeAudio = () => {
    const t = actT()
    if (!t?.origBlob) return
    const oldUrl = t.blobUrl
    t.blob = t.origBlob
    t.origBlob = null
    t.blobUrl = URL.createObjectURL(t.blob)
    if (oldUrl && oldUrl !== t.blobUrl && !isBlobInUse(oldUrl)) {
      try {
        URL.revokeObjectURL(oldUrl)
      } catch {}
    }
    rStage()
    toast('已還原成片原本由 AI 生成嘅音軌', 'ok')
  }

  const runMuxAudio = async (andDownload = false) => {
    if (MUX.busy) return
    const target = MUX.target
    const src = getSelectedMuxSource()
    if (!target || !src) {
      setMuxStat('請先揀選或拖入音源檔案。', 'warn')
      return
    }

    let videoBlob: Blob | File | null = null
    let baseName = 'muse-video.mp4'

    if (target.kind === 'take') {
      const t = S.takes.find((x) => x.localId === target.takeId)
      if (!t?.blob) {
        setMuxStat('目標鏡頭已移除或尚未就緒。', 'err')
        return
      }
      // Always mux cleanly onto original take blob so re-tuning offset/gain never stacks previous muxes
      videoBlob = t.origBlob || t.blob
      baseName = `${t.jobId || `take-${p2(t.num)}`}.mp4`
    } else if (target.kind === 'prev') {
      if (!S.prevVideo?.file || S.prevVideo.id !== target.id) {
        setMuxStat('續拍參考影片已變更，請重新開啟合音視窗。', 'err')
        return
      }
      videoBlob = S.prevVideo.file
      baseName = S.prevVideo.name
    } else {
      const item = S.videos[target.idx]
      if (!item?.file || item.id !== target.id) {
        setMuxStat('參考影片已變更，請重新開啟合音視窗。', 'err')
        return
      }
      videoBlob = item.file
      baseName = item.name
    }

    const parsedOffset = Number(E.muxOffsetInput.value)
    MUX.offsetSec = Number.isFinite(parsedOffset) ? Math.max(-600, Math.min(600, parsedOffset)) : 0
    MUX.busy = true
    rMuxUI()
    setMuxStat('正在無損合音封裝（-c:v copy · 畫質零損耗）…')

    try {
      const res = await processor.muxAudioIntoVideo(videoBlob, src.file, {
        filename: baseName,
        audioFilename: src.name,
        mode: MUX.mode,
        offsetSec: MUX.offsetSec,
        audioGain: MUX.audioGain / 100,
        originalGain: MUX.originalGain / 100,
        onProgress: (stage, pct) => setMuxStat(formatProgress(stage, pct)),
        onLog: addLog,
      })

      const engineTag = res.meta.engine === 'ffmpeg-wasm' ? 'FFmpeg.wasm' : '原生 FFmpeg'
      const modeTag = res.meta.mode === 'mix' ? '混音' : '取代原聲'

      if (target.kind === 'take') {
        const t = S.takes.find((x) => x.localId === target.takeId)
        if (!t) {
          if (andDownload) triggerDl(res.blob, res.file.name)
          closeDlg(E.muxModal)
          return
        }
        if (!t.origBlob && t.blob) t.origBlob = t.blob
        const oldUrl = t.blobUrl
        t.blob = res.blob
        t.blobUrl = URL.createObjectURL(res.blob)
        if (oldUrl && oldUrl !== t.blobUrl && !isBlobInUse(oldUrl)) {
          try {
            URL.revokeObjectURL(oldUrl)
          } catch {}
        }
        closeDlg(E.muxModal)
        if (S.activeId === t.localId) {
          rStage()
        }
        if (andDownload) {
          const dlName = `${t.jobId || `take-${p2(t.num)}`}_muxed.mp4`
          triggerDl(res.blob, dlName)
          if (t.jobId) {
            S.meta.downloaded[t.jobId] = true
            saveMeta()
          }
        }
        toast(`🎵 無損合音完成（${modeTag} · ${engineTag}）${andDownload ? '，已開始下載 MP4' : ''}`, 'ok')
      } else {
        const probed = await probeVideoFile(res.file)
        const nextItem: RefVideo = {
          id: ++vidSeq,
          source: 'file',
          file: res.file,
          blobUrl: probed.blobUrl,
          ownsBlobUrl: true,
          name: res.file.name,
          size: res.file.size,
          type: 'video/mp4',
          videoId: '',
          fileId: '',
          fileOrigin: '',
          url: '',
          w: probed.w,
          h: probed.h,
          duration: probed.duration,
          fps: probed.fps,
          isVfr: probed.isVfr ?? null,
          videoCodec: probed.videoCodec ?? null,
          videoStartGap: probed.videoStartGap ?? null,
          rotated: probed.rotated,
          rotDeg: probed.rotDeg,
          hasAudio: probed.hasAudio,
          audioIncomplete: probed.audioIncomplete,
          audioDur: probed.audioDur,
          audioLeadGap: probed.audioLeadGap,
          audioTailGap: probed.audioTailGap,
          detectedHtml: !!probed.detectedHtml,
          badContainer: !!probed.badContainer,
          isMov: !!probed.isMov,
          unverifiedUrl: false,
          thumbUrl: probed.thumbUrl,
          uploading: false,
        }
        pushUndo('無損合入音訊')
        if (target.kind === 'prev') {
          const old = S.prevVideo
          S.prevVideo = nextItem
          maybeRevokeBlob(old)
        } else {
          const old = S.videos[target.idx]
          S.videos[target.idx] = nextItem
          maybeRevokeBlob(old)
        }
        syncAllMedia()
        closeDlg(E.muxModal)
        if (andDownload) {
          triggerDl(res.blob, res.file.name)
        } else {
          openVidLB(target.kind === 'prev' ? -1 : target.idx, target.kind)
        }
        toast(`🎵 無損合音完成（${modeTag} · ${engineTag}）`, 'ok', { actionLabel: '復原', onAction: restoreUndo })
      }
    } catch (e: any) {
      setMuxStat(e?.message || String(e), 'err')
    } finally {
      MUX.busy = false
      if (E.muxModal.hidden) {
        revokeMuxSources(false)
      }
      rMuxUI()
    }
  }

  // Side-by-side Clip Comparison Workbench (`muse_compare_clips`)
  type CompareSlotKey = 'ref' | 'genA' | 'genB'

  interface CompareSlotState {
    sourceKey: string
    blob: Blob | null
    label: string
    filename: string
    previewUrl: string | null
    posterUrl: string | null
    ownsPreviewUrl: boolean
    w: number
    h: number
    duration: number | null
  }

  interface CompareSourceOption {
    key: string
    label: string
    filename: string
    blob: Blob
    posterUrl?: string | null
    w?: number
    h?: number
    duration?: number | null
  }

  const mkEmptyCompareSlot = (): CompareSlotState => ({
    sourceKey: '',
    blob: null,
    label: '',
    filename: '',
    previewUrl: null,
    posterUrl: null,
    ownsPreviewUrl: false,
    w: 0,
    h: 0,
    duration: null,
  })

  const CMP: {
    open: boolean
    selectedIds: string[]
    thirdVisible: boolean
    reportOpen: boolean
    syncPlaying: boolean
    syncRaf: number
    unmutedSlot: CompareSlotKey | null
    returnFocus: Element | null
    slots: Record<CompareSlotKey, CompareSlotState>
    intervalSec: number
    busy: boolean
    statusMsg: string
    error: string
    result: ClipCompareWebResult | null
    zoomed: boolean
  } = {
    open: false,
    selectedIds: [],
    thirdVisible: false,
    reportOpen: false,
    syncPlaying: false,
    syncRaf: 0,
    unmutedSlot: null,
    returnFocus: null,
    slots: {
      ref: mkEmptyCompareSlot(),
      genA: mkEmptyCompareSlot(),
      genB: mkEmptyCompareSlot(),
    },
    intervalSec: 1,
    busy: false,
    statusMsg: '',
    error: '',
    result: null,
    zoomed: false,
  }

  function getSelectableRailClipIds(): Set<string> {
    const valid = new Set<string>()
    for (const t of S.takes) {
      if (t.status === 'completed' && t.blob) valid.add(`take:${t.localId}`)
    }
    for (const v of S.videos) {
      if (v.source === 'file' && v.file && !v.detectedHtml) valid.add(`vid:${v.id}`)
    }
    for (const j of S.lib) {
      if (j.status === 'completed' && ttl(j)?.c !== 'expired') valid.add(`lib:${j.id}`)
    }
    return valid
  }

  function updateCompareCtaBars() {
    const ready = CMP.selectedIds.length === 2
    if (E.railCompareBar) {
      E.railCompareBar.hidden = !ready
    }
    if (E.railCompareMeta) {
      E.railCompareMeta.textContent = ready ? '已選 2 段' : `已選 ${CMP.selectedIds.length} / 2 段`
    }
    if (E.libCompareBar) {
      E.libCompareBar.hidden = !ready
    }
    if (E.libCompareMeta) {
      E.libCompareMeta.textContent = ready ? '已選 2 段 · 可並排對比' : ''
    }
  }

  function pruneCompareSelection() {
    if (!CMP.selectedIds.length) {
      updateCompareCtaBars()
      return
    }
    const valid = getSelectableRailClipIds()
    const next = CMP.selectedIds.filter((id) => valid.has(id)).slice(0, 2)
    if (next.length !== CMP.selectedIds.length) {
      CMP.selectedIds = next
    }
    updateCompareCtaBars()
  }

  function toggleCompareSelect(clipId: string) {
    if (!clipId) return
    const idx = CMP.selectedIds.indexOf(clipId)
    if (idx >= 0) {
      CMP.selectedIds.splice(idx, 1)
    } else if (CMP.selectedIds.length < 2) {
      CMP.selectedIds.push(clipId)
    } else {
      CMP.selectedIds = [CMP.selectedIds[1]!, clipId]
      toast('對比最多可選 2 段片段，已替換最早選取項目', '')
    }
    rFilm()
    if (S.view === 'library') {
      rLibSession()
      rLib()
    }
    updateCompareCtaBars()
  }

  const getActiveCompareVideos = (): HTMLVideoElement[] => {
    const keys: CompareSlotKey[] = CMP.thirdVisible ? ['ref', 'genA', 'genB'] : ['ref', 'genA']
    const vids: HTMLVideoElement[] = []
    for (const k of keys) {
      const v = E[CMP_SLOT_IDS[k].vid] as HTMLVideoElement | undefined
      if (v && !v.hidden && v.getAttribute('src')) vids.push(v)
    }
    return vids
  }

  const fmtCmpTime = (sec: number): string => {
    const s = Math.max(0, Number.isFinite(sec) ? sec : 0)
    const m = Math.floor(s / 60)
    const rem = s - m * 60
    return `${String(m).padStart(2, '0')}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`
  }

  const syncCompareTimecode = () => {
    const vids = getActiveCompareVideos()
    const master = vids[0]
    const maxDur = vids.reduce((mx, v) => (Number.isFinite(v.duration) && v.duration > mx ? v.duration : mx), 0)
    const cur = master && Number.isFinite(master.currentTime) ? master.currentTime : 0
    if (E.cmpSyncRange && maxDur > 0) {
      E.cmpSyncRange.value = String(Math.min(1000, Math.max(0, Math.round((cur / maxDur) * 1000))))
    }
    if (E.cmpSyncTc) {
      E.cmpSyncTc.textContent = `${fmtCmpTime(cur)} / ${fmtCmpTime(maxDur)}`
    }
  }

  const updateCompareSyncPlayBtn = () => {
    if (!E.cmpSyncPlayBtn) return
    E.cmpSyncPlayBtn.replaceChildren(
      ci(CMP.syncPlaying ? 'pause' : 'play', 'ci-13'),
      SP(null, CMP.syncPlaying ? '暫停' : '同步播放'),
    )
    setP(E.cmpSyncPlayBtn, CMP.syncPlaying)
  }

  const stopCompareSyncLoop = () => {
    if (CMP.syncRaf) {
      cancelAnimationFrame(CMP.syncRaf)
      CMP.syncRaf = 0
    }
    CMP.syncPlaying = false
    updateCompareSyncPlayBtn()
  }

  const startCompareSyncLoop = () => {
    if (CMP.syncRaf) cancelAnimationFrame(CMP.syncRaf)
    const tick = () => {
      if (!CMP.open || !CMP.syncPlaying) {
        CMP.syncRaf = 0
        return
      }
      const vids = getActiveCompareVideos()
      if (!vids.length) {
        stopCompareSyncLoop()
        return
      }
      const master = vids[0]!
      const anyPlaying = vids.some((v) => !v.paused && !v.ended)
      if (!anyPlaying) {
        stopCompareSyncLoop()
        syncCompareTimecode()
        return
      }
      for (let i = 1; i < vids.length; i += 1) {
        const slave = vids[i]!
        if (!slave.ended && Number.isFinite(slave.duration) && master.currentTime < slave.duration) {
          if (Math.abs(slave.currentTime - master.currentTime) > 0.14) {
            try {
              slave.currentTime = Math.min(master.currentTime, Math.max(0, slave.duration - 0.05))
            } catch {}
          }
        }
      }
      syncCompareTimecode()
      CMP.syncRaf = requestAnimationFrame(tick)
    }
    CMP.syncRaf = requestAnimationFrame(tick)
  }

  const toggleCompareSyncPlay = () => {
    const vids = getActiveCompareVideos()
    if (!vids.length) return
    if (CMP.syncPlaying) {
      vids.forEach((v) => {
        try {
          v.pause()
        } catch {}
      })
      stopCompareSyncLoop()
      syncCompareTimecode()
      return
    }
    const allAtEnd = vids.every((v) => v.ended || (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= v.duration - 0.08))
    if (allAtEnd) {
      vids.forEach((v) => {
        try {
          v.currentTime = 0
        } catch {}
      })
    }
    CMP.syncPlaying = true
    updateCompareSyncPlayBtn()
    vids.forEach((v) => {
      v.play().catch?.(() => {})
    })
    startCompareSyncLoop()
  }

  const restartCompareSync = () => {
    const vids = getActiveCompareVideos()
    vids.forEach((v) => {
      try {
        v.currentTime = 0
      } catch {}
    })
    syncCompareTimecode()
  }

  const seekCompareSync = (norm01: number) => {
    const vids = getActiveCompareVideos()
    const maxDur = vids.reduce((mx, v) => (Number.isFinite(v.duration) && v.duration > mx ? v.duration : mx), 0)
    if (maxDur <= 0) return
    const targetSec = Math.max(0, Math.min(maxDur, norm01 * maxDur))
    vids.forEach((v) => {
      try {
        const cap = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : targetSec
        v.currentTime = Math.min(targetSec, cap)
      } catch {}
    })
    syncCompareTimecode()
  }

  const syncCompareMuteState = () => {
    ;(['ref', 'genA', 'genB'] as CompareSlotKey[]).forEach((k) => {
      const vid = E[CMP_SLOT_IDS[k].vid] as HTMLVideoElement | undefined
      const unmuted = CMP.unmutedSlot === k
      if (vid) vid.muted = !unmuted
      const btn = E[`cmpMute${k === 'ref' ? 'Ref' : k === 'genA' ? 'GenA' : 'GenB'}`] as HTMLButtonElement | undefined
      if (btn) {
        setP(btn, unmuted)
        btn.classList.toggle('active', unmuted)
        btn.replaceChildren(ci(unmuted ? 'audio' : 'volumeOff', 'ci-12'), SP(null, unmuted ? '出聲' : '靜音'))
      }
    })
  }

  const toggleCompareSlotMute = (slotKey: CompareSlotKey) => {
    CMP.unmutedSlot = CMP.unmutedSlot === slotKey ? null : slotKey
    syncCompareMuteState()
  }

  const swapCompareAB = () => {
    const a = CMP.slots.ref
    const b = CMP.slots.genA
    CMP.slots.ref = b
    CMP.slots.genA = a
    CMP.result = null
    if (CMP.selectedIds.length === 2) {
      CMP.selectedIds = [CMP.selectedIds[1]!, CMP.selectedIds[0]!]
      rFilm()
    }
    rCompareUI()
  }

  const CMP_SLOT_IDS: Record<
    CompareSlotKey,
    {
      sel: string
      vid: string
      empty: string
      meta: string
      clear: string
      file: string
      card: string
      pick: string
      roleTag: string
      defaultLabel: string
    }
  > = {
    ref: {
      sel: 'cmpSelRef',
      vid: 'cmpVidRef',
      empty: 'cmpEmptyRef',
      meta: 'cmpMetaRef',
      clear: 'cmpClearRef',
      file: 'cmpFileRef',
      card: 'cmpSlotRef',
      pick: 'cmpPickRefBtn',
      roleTag: 'REF',
      defaultLabel: 'REF.mp4',
    },
    genA: {
      sel: 'cmpSelGenA',
      vid: 'cmpVidGenA',
      empty: 'cmpEmptyGenA',
      meta: 'cmpMetaGenA',
      clear: 'cmpClearGenA',
      file: 'cmpFileGenA',
      card: 'cmpSlotGenA',
      pick: 'cmpPickGenABtn',
      roleTag: 'GEN A',
      defaultLabel: 'GEN_A.mp4',
    },
    genB: {
      sel: 'cmpSelGenB',
      vid: 'cmpVidGenB',
      empty: 'cmpEmptyGenB',
      meta: 'cmpMetaGenB',
      clear: 'cmpClearGenB',
      file: 'cmpFileGenB',
      card: 'cmpSlotGenB',
      pick: 'cmpPickGenBBtn',
      roleTag: 'GEN B',
      defaultLabel: 'GEN_B.mp4',
    },
  }

  const getCompareSourceOptions = (): CompareSourceOption[] => {
    const out: CompareSourceOption[] = []
    const seenBlobs = new Set<Blob>()

    S.videos.forEach((v, idx) => {
      if (v.source === 'file' && v.file && !v.detectedHtml) {
        seenBlobs.add(v.file)
        out.push({
          key: `vid:${v.id}`,
          label: `@Video${idx + 1} · ${v.name}`,
          filename: v.name || `video${idx + 1}.mp4`,
          blob: v.file,
          posterUrl: v.thumbUrl,
          w: v.w,
          h: v.h,
          duration: v.duration,
        })
      }
    })

    if (MT.video?.file && !seenBlobs.has(MT.video.file)) {
      seenBlobs.add(MT.video.file)
      out.push({
        key: 'mt:video',
        label: `角色驅動原片 · ${MT.video.name}`,
        filename: MT.video.name || 'motion-ref.mp4',
        blob: MT.video.file,
        posterUrl: MT.video.thumbUrl,
        w: MT.video.w,
        h: MT.video.h,
        duration: MT.video.duration,
      })
    }

    if (S.prevVideo?.source === 'file' && S.prevVideo.file && !S.prevVideo.detectedHtml && !seenBlobs.has(S.prevVideo.file)) {
      seenBlobs.add(S.prevVideo.file)
      out.push({
        key: `prev:${S.prevVideo.id}`,
        label: `previous_video · ${S.prevVideo.name}`,
        filename: S.prevVideo.name || 'previous.mp4',
        blob: S.prevVideo.file,
        posterUrl: S.prevVideo.thumbUrl,
        w: S.prevVideo.w,
        h: S.prevVideo.h,
        duration: S.prevVideo.duration,
      })
    }

    const orderedTakes = [...S.takes].reverse()
    for (const t of orderedTakes) {
      if (t.blob && !seenBlobs.has(t.blob)) {
        seenBlobs.add(t.blob)
        const tag = t.origBlob ? '（已合音）' : ''
        const jSuffix = t.jobId ? ` · ${t.jobId.slice(-8)}` : ''
        out.push({
          key: `take:${t.localId}`,
          label: `鏡 ${p2(t.num)}${tag}${jSuffix}`,
          filename: `${t.jobId || `take-${p2(t.num)}`}${t.origBlob ? '_muxed' : ''}.mp4`,
          blob: t.blob,
          posterUrl: t.posterUrl,
          w: t.actualW,
          h: t.actualH,
          duration: t.actualDur || t.duration || null,
        })
      }
      if (t.origBlob && !seenBlobs.has(t.origBlob)) {
        seenBlobs.add(t.origBlob)
        const jSuffix = t.jobId ? ` · ${t.jobId.slice(-8)}` : ''
        out.push({
          key: `take_orig:${t.localId}`,
          label: `鏡 ${p2(t.num)}（AI 原聲）${jSuffix}`,
          filename: `${t.jobId || `take-${p2(t.num)}`}_ai.mp4`,
          blob: t.origBlob,
          posterUrl: t.posterUrl,
          w: t.actualW,
          h: t.actualH,
          duration: t.actualDur || t.duration || null,
        })
      }
    }

    return out
  }

  const pauseComparePreviews = () => {
    ;(['ref', 'genA', 'genB'] as CompareSlotKey[]).forEach((k) => {
      const vid = E[CMP_SLOT_IDS[k].vid] as HTMLVideoElement | undefined
      if (vid) {
        try {
          vid.pause()
        } catch {}
      }
    })
  }

  const revokeCompareSlot = (slotKey: CompareSlotKey, resetPreviewEl = true) => {
    const slot = CMP.slots[slotKey]
    if (resetPreviewEl) {
      const vid = E[CMP_SLOT_IDS[slotKey].vid] as HTMLVideoElement | undefined
      if (vid) {
        try {
          vid.pause()
          vid.removeAttribute('src')
          vid.removeAttribute('poster')
          vid.load()
        } catch {}
      }
    }
    if (slot.ownsPreviewUrl && slot.previewUrl) {
      try {
        URL.revokeObjectURL(slot.previewUrl)
      } catch {}
    }
    CMP.slots[slotKey] = mkEmptyCompareSlot()
  }

  const cleanupAllCompareSlots = () => {
    revokeCompareSlot('ref', true)
    revokeCompareSlot('genA', true)
    revokeCompareSlot('genB', true)
  }

  const setCompareSlotBlob = (
    slotKey: CompareSlotKey,
    opts: {
      sourceKey: string
      blob: Blob
      label: string
      filename: string
      posterUrl?: string | null
      w?: number
      h?: number
      duration?: number | null
    },
  ) => {
    revokeCompareSlot(slotKey, false)
    const previewUrl = URL.createObjectURL(opts.blob)
    CMP.slots[slotKey] = {
      sourceKey: opts.sourceKey,
      blob: opts.blob,
      label: opts.label.trim() || opts.filename || CMP_SLOT_IDS[slotKey].defaultLabel,
      filename: opts.filename || CMP_SLOT_IDS[slotKey].defaultLabel,
      previewUrl,
      posterUrl: opts.posterUrl ?? null,
      ownsPreviewUrl: true,
      w: opts.w || 0,
      h: opts.h || 0,
      duration: opts.duration ?? null,
    }
    CMP.error = ''
    rCompareUI()

    if (opts.duration == null) {
      void parseMp4Meta(opts.blob)
        .then((meta) => {
          const cur = CMP.slots[slotKey]
          if (!meta || cur.previewUrl !== previewUrl) return
          if (cur.duration == null && meta.videoDur) {
            cur.duration = meta.videoDur
            rCompareUI()
          }
        })
        .catch(() => {})
    }
  }

  const pickCompareSlotFile = (slotKey: CompareSlotKey, file: File | null | undefined) => {
    if (!file || file.size <= 0) return
    if (!/^video\//i.test(file.type) && !/\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name)) {
      toast('請選擇有效影片檔案（MP4 / MOV / WebM / MKV）', 'warn')
      return
    }
    setCompareSlotBlob(slotKey, {
      sourceKey: 'custom',
      blob: file,
      label: file.name,
      filename: file.name,
    })
  }

  const dataUrlToBlob = (dataUrl: string): Blob | null => {
    const comma = dataUrl.indexOf(',')
    if (comma < 0) return null
    const header = dataUrl.slice(0, comma)
    const b64 = dataUrl.slice(comma + 1)
    const mimeMatch = header.match(/^data:([^;]+);base64$/i)
    if (!mimeMatch) return null
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new Blob([bytes], { type: mimeMatch[1] || 'image/jpeg' })
  }

  const roleDisplayTag = (role: ClipCompareRole): { code: string; cls: string } =>
    role === 'reference'
      ? { code: 'REF', cls: 'ref' }
      : role === 'generated'
        ? { code: 'GEN A', cls: 'genA' }
        : { code: 'GEN B', cls: 'genB' }

  const buildCompareSummaryText = (res: ClipCompareWebResult): string => {
    const refEntry = res.clips.find((c) => c.role === 'reference') || res.clips[0]
    const refDur = refEntry?.duration_sec ?? 0
    const lines: string[] = [
      `MUSE 成片並排對比報告 (${res.engine === 'native-ffmpeg' ? '原生 FFmpeg · muse_compare_clips' : '瀏覽器快速對比'})`,
      `抽幀間隔：${res.interval_sec}s · 總影格數：${res.timestamps_sec.length} 幀 (${res.timestamps_sec[0]?.toFixed(1) ?? '0.0'}s – ${res.timestamps_sec[res.timestamps_sec.length - 1]?.toFixed(1) ?? '0.0'}s)`,
      '',
    ]
    for (const c of res.clips) {
      const tag = roleDisplayTag(c.role).code
      const delta = c.role !== 'reference' && refDur > 0 ? c.duration_sec - refDur : null
      const deltaTxt = delta != null ? ` (${delta >= 0 ? '+' : ''}${delta.toFixed(2)}s)` : ''
      const fpsTxt = c.fps > 0 ? `${c.fps.toFixed(2)} fps` : '—'
      const resTxt = c.width && c.height ? `${c.width}×${c.height}` : c.resolution
      const audTxt = c.audio
        ? `平均 ${c.audio.mean_volume_db != null ? `${c.audio.mean_volume_db.toFixed(1)} dB` : '—'} / 峰值 ${c.audio.peak_volume_db != null ? `${c.audio.peak_volume_db.toFixed(1)} dB` : '—'} / 爆音 ${c.audio.clipping_samples}`
        : res.engine === 'browser-canvas'
          ? '音量指標僅本機 FFmpeg'
          : c.has_audio
            ? '—'
            : '無音軌'
      lines.push(`[${tag}] ${c.label} | ${c.duration_sec.toFixed(2)}s${deltaTxt} | ${fpsTxt} | ${resTxt} | ${audTxt}`)
    }
    if (res.person_count?.note) {
      lines.push('', `備註：${res.person_count.note}`)
    }
    return lines.join('\n')
  }

  const rCompareStatus = () => {
    if (E.cmpStatusBox) {
      E.cmpStatusBox.hidden = !CMP.statusMsg
      E.cmpStatusBox.textContent = CMP.statusMsg
    }
    if (E.cmpErrorBox) {
      E.cmpErrorBox.hidden = !CMP.error
      E.cmpErrorBox.textContent = CMP.error
    }
  }

  const rCompareResult = () => {
    if (!E.cmpResultWrap) return
    const res = CMP.result
    E.cmpResultWrap.hidden = !res
    if (!res) return

    if (E.cmpEngineBadge) {
      const isNative = res.engine === 'native-ffmpeg'
      E.cmpEngineBadge.className = isNative ? 'spb ok' : 'spb warn'
      E.cmpEngineBadge.textContent = isNative ? '⚙ 原生 FFmpeg (muse_compare_clips)' : '🌐 瀏覽器快速對比'
    }

    if (E.cmpStampMeta) {
      const firstTs = res.timestamps_sec[0] ?? 0
      const lastTs = res.timestamps_sec[res.timestamps_sec.length - 1] ?? 0
      E.cmpStampMeta.textContent = `${res.clips.length} 段影片 · ${res.timestamps_sec.length} 幀 · 每 ${res.interval_sec}s（${firstTs.toFixed(1)}s – ${lastTs.toFixed(1)}s）`
    }

    if (E.cmpSheetImg) {
      if (res.contact_sheet_data_url.startsWith('data:image/')) {
        if (E.cmpSheetImg.getAttribute('src') !== res.contact_sheet_data_url) {
          E.cmpSheetImg.src = res.contact_sheet_data_url
        }
      }
      E.cmpSheetImg.classList.toggle('zoomed', CMP.zoomed)
    }

    if (E.cmpZoomBtn) {
      E.cmpZoomBtn.textContent = CMP.zoomed ? '🔎 適應視窗' : '🔍 100% 原尺寸'
    }

    if (E.cmpMetricsBody) {
      const refEntry = res.clips.find((c) => c.role === 'reference') || res.clips[0]
      const refDur = refEntry?.duration_sec ?? 0
      const isBrowser = res.engine === 'browser-canvas'

      const rows = res.clips.map((clip: ClipCompareEntry) => {
        const rv = roleDisplayTag(clip.role)
        const durKids: any[] = [SP('mono', `${clip.duration_sec.toFixed(2)}s`)]
        if (clip.role !== 'reference' && refDur > 0) {
          const delta = clip.duration_sec - refDur
          const absD = Math.abs(delta)
          const dCls = absD <= 0.15 ? 'spb ok' : absD <= 0.5 ? 'spb warn' : 'spb err'
          durKids.push(SP(dCls, `${delta >= 0 ? '+' : ''}${delta.toFixed(2)}s`))
        }

        const fpsKids: any[] = []
        if (clip.fps > 0) {
          fpsKids.push(SP('mono', clip.fps.toFixed(2)))
          if (Math.abs(clip.fps - 24) <= 0.08) {
            fpsKids.push(SP('spb ok', '24'))
          } else {
            fpsKids.push(SP('spb warn', '非 24fps'))
          }
        } else {
          fpsKids.push(SP('i3', '—'))
        }

        const resTxt = clip.width && clip.height ? `${clip.width}×${clip.height}` : clip.resolution || '—'
        const meanTxt =
          clip.audio?.mean_volume_db != null
            ? `${clip.audio.mean_volume_db.toFixed(1)} dB`
            : isBrowser
              ? '僅本機 FFmpeg'
              : clip.has_audio
                ? '—'
                : '無音軌'
        const peakTxt =
          clip.audio?.peak_volume_db != null
            ? `${clip.audio.peak_volume_db.toFixed(1)} dB`
            : isBrowser
              ? '—'
              : clip.has_audio
                ? '—'
                : '無音軌'

        const clipCell = clip.audio
          ? clip.audio.clipping_samples > 0
            ? SP('spb err', `⚠ ${clip.audio.clipping_samples} 爆音`)
            : SP('spb ok', '0 爆音')
          : isBrowser
            ? SP('spb', '本機 FFmpeg')
            : !clip.has_audio
              ? SP('spb warn', '無音軌')
              : SP('i3', '—')

        return h(
          'tr',
          null,
          h(
            'td',
            null,
            D('f fa g6', SP(`cmp-role ${rv.cls}`, rv.code), SP({ c: 'nw', t: clip.label }, clip.label.slice(0, 34))),
          ),
          h('td', null, D('f fa g6', ...durKids)),
          h('td', null, D('f fa g6', ...fpsKids)),
          h('td', 'mono', resTxt),
          h('td', isBrowser ? 'i3 s11' : 'mono', meanTxt),
          h('td', isBrowser ? 'i3 s11' : 'mono', peakTxt),
          h('td', null, clipCell),
        )
      })
      E.cmpMetricsBody.replaceChildren(...rows)
    }

    if (E.cmpNoteBox) {
      const note = res.person_count?.note || ''
      E.cmpNoteBox.hidden = !note
      E.cmpNoteBox.textContent = note
    }
  }

  const rCompareUI = () => {
    if (!E.stageCompare) return
    const opts = getCompareSourceOptions()

    ;(['ref', 'genA', 'genB'] as CompareSlotKey[]).forEach((slotKey) => {
      const ids = CMP_SLOT_IDS[slotKey]
      const slot = CMP.slots[slotKey]
      const sel = E[ids.sel] as HTMLSelectElement | undefined
      const vid = E[ids.vid] as HTMLVideoElement | undefined
      const empty = E[ids.empty] as HTMLElement | undefined
      const metaEl = E[ids.meta] as HTMLElement | undefined
      const clearBtn = E[ids.clear] as HTMLButtonElement | undefined
      const pickBtn = E[ids.pick] as HTMLButtonElement | undefined
      const card = E[ids.card] as HTMLElement | undefined

      if (card) {
        if (slotKey === 'genB') card.hidden = !CMP.thirdVisible
        const slotAr = slot.w > 0 && slot.h > 0 ? Math.max(0.42, Math.min(2.4, slot.w / slot.h)) : 16 / 9
        card.style.setProperty('--pane-ar', slotAr.toFixed(4))
        card.dataset.orient = slotAr < 0.9 ? 'portrait' : slotAr > 1.1 ? 'landscape' : 'square'
      }

      if (sel) {
        const optionNodes: HTMLElement[] = [
          opt('', slotKey === 'genB' ? '（選填 · 不加入第 3 段）' : '從目前工作階段影片揀選…', !slot.sourceKey),
        ]
        for (const o of opts) {
          optionNodes.push(opt(o.key, o.label, slot.sourceKey === o.key))
        }
        if (slot.sourceKey === 'custom' && slot.blob) {
          optionNodes.push(opt('custom', `本機檔案 · ${slot.label}`, true))
        }
        sel.replaceChildren(...optionNodes)
        sel.value = slot.sourceKey && optionNodes.some((n) => (n as HTMLOptionElement).value === slot.sourceKey) ? slot.sourceKey : ''
        sel.disabled = CMP.busy
      }

      if (vid && empty) {
        if (slot.previewUrl) {
          if (slot.posterUrl) {
            if (vid.getAttribute('poster') !== slot.posterUrl) {
              vid.poster = slot.posterUrl
            }
          } else {
            vid.removeAttribute('poster')
          }
          if (vid.getAttribute('src') !== slot.previewUrl) {
            vid.preload = 'auto'
            vid.src = slot.previewUrl
            try {
              vid.load()
            } catch {}
          }
          vid.hidden = false
          empty.hidden = true
        } else {
          if (vid.hasAttribute('src')) {
            try {
              vid.pause()
              vid.removeAttribute('src')
              vid.removeAttribute('poster')
              vid.load()
            } catch {}
          }
          vid.hidden = true
          empty.hidden = false
        }
      }

      if (metaEl) {
        if (slot.blob) {
          const parts: string[] = [slot.label]
          if (slot.duration != null && slot.duration > 0) parts.push(`${slot.duration.toFixed(1)}s`)
          if (slot.w && slot.h) parts.push(`${slot.w}×${slot.h}`)
          parts.push(fmtB(slot.blob.size))
          metaEl.textContent = parts.join(' · ')
        } else {
          metaEl.textContent = slotKey === 'genB' ? '選填：加入第 2 版成片作 3 欄對比' : '支援揀選片段、選檔或拖放 MP4'
        }
      }

      if (clearBtn) {
        clearBtn.hidden = !slot.blob
        clearBtn.disabled = CMP.busy
      }
      if (pickBtn) {
        pickBtn.disabled = CMP.busy
      }
    })

    const activeSlots = (CMP.thirdVisible ? ['ref', 'genA', 'genB'] : ['ref', 'genA']).map((k) => CMP.slots[k as CompareSlotKey])
    const portraitCount = activeSlots.filter((s) => s.w > 0 && s.h > 0 && s.w / s.h < 0.9).length
    const loadedDimCount = activeSlots.filter((s) => s.w > 0 && s.h > 0).length
    if (E.stageCompareGrid) {
      E.stageCompareGrid.dataset.cols = CMP.thirdVisible ? '3' : '2'
      E.stageCompareGrid.dataset.orient =
        loadedDimCount > 0 && portraitCount === loadedDimCount
          ? 'portrait'
          : portraitCount > 0
            ? 'mixed'
            : 'landscape'
    }

    if (E.stageCompareMeta) {
      const aLbl = CMP.slots.ref.label ? formatChipStem(CMP.slots.ref.label, 'A', 18) : '未選擇 A'
      const bLbl = CMP.slots.genA.label ? formatChipStem(CMP.slots.genA.label, 'B', 18) : '未選擇 B'
      E.stageCompareMeta.textContent = `${aLbl}  vs  ${bLbl}`
    }

    if (E.stageCompareDiffStrip) {
      const a = CMP.slots.ref
      const b = CMP.slots.genA
      const diffs: string[] = []
      if (a.duration != null && b.duration != null && a.duration > 0 && b.duration > 0) {
        const delta = b.duration - a.duration
        diffs.push(`時長差 ${delta >= 0 ? '+' : ''}${delta.toFixed(2)}s`)
      }
      if (a.w && a.h && b.w && b.h) {
        diffs.push(a.w === b.w && a.h === b.h ? `同解像度 ${a.w}×${a.h}` : `${a.w}×${a.h} vs ${b.w}×${b.h}`)
      }
      E.stageCompareDiffStrip.textContent = diffs.join(' · ')
      E.stageCompareDiffStrip.hidden = diffs.length === 0
    }

    if (E.cmpToggleThirdBtn) {
      E.cmpToggleThirdBtn.textContent = CMP.thirdVisible ? '隱藏第 3 段' : '+ 第 3 段'
      setP(E.cmpToggleThirdBtn, CMP.thirdVisible)
    }

    if (E.stageCompareReport) {
      E.stageCompareReport.hidden = !(CMP.reportOpen || Boolean(CMP.result) || CMP.busy || Boolean(CMP.error))
    }
    if (E.stageCompareMetricsBtn) {
      const repVisible = Boolean(E.stageCompareReport && !E.stageCompareReport.hidden)
      setP(E.stageCompareMetricsBtn, repVisible)
      E.stageCompareMetricsBtn.classList.toggle('active', repVisible)
    }

    if (E.cmpIntervalInput && document.activeElement !== E.cmpIntervalInput) {
      E.cmpIntervalInput.value = String(CMP.intervalSec)
    }
    if (E.cmpIntervalInput) {
      E.cmpIntervalInput.disabled = CMP.busy
    }

    const pillPairs: Array<[string, number]> = [
      ['cmpInt05Btn', 0.5],
      ['cmpInt1Btn', 1],
      ['cmpInt2Btn', 2],
      ['cmpInt5Btn', 5],
    ]
    for (const [btnId, val] of pillPairs) {
      const b = E[btnId] as HTMLButtonElement | undefined
      if (b) {
        b.classList.toggle('ba', Math.abs(CMP.intervalSec - val) < 0.01)
        b.disabled = CMP.busy
      }
    }

    const canRun = Boolean(CMP.slots.ref.blob && CMP.slots.genA.blob) && !CMP.busy
    if (E.cmpRunBtn) {
      E.cmpRunBtn.disabled = !canRun
      E.cmpRunBtn.textContent = CMP.busy ? '⏳ 生成對比長圖中…' : '⚡ 生成多幀對比長圖'
    }

    syncCompareMuteState()
    updateCompareSyncPlayBtn()
    syncCompareTimecode()
    rCompareStatus()
    rCompareResult()
  }

  const autoPrefillCompareSlots = (preferTake?: TakeItem | null) => {
    const opts = getCompareSourceOptions()
    if (!CMP.slots.ref.blob) {
      const refOpt = opts.find((o) => o.key.startsWith('vid:') || o.key === 'mt:video' || o.key.startsWith('prev:'))
      if (refOpt) {
        setCompareSlotBlob('ref', {
          sourceKey: refOpt.key,
          blob: refOpt.blob,
          label: refOpt.label,
          filename: refOpt.filename,
          posterUrl: refOpt.posterUrl,
          w: refOpt.w,
          h: refOpt.h,
          duration: refOpt.duration,
        })
      }
    }

    if (preferTake?.blob) {
      const takeKey = `take:${preferTake.localId}`
      const match = opts.find((o) => o.key === takeKey)
      setCompareSlotBlob('genA', {
        sourceKey: match ? match.key : 'custom',
        blob: preferTake.blob,
        label: match?.label || `鏡 ${p2(preferTake.num)}${preferTake.jobId ? ` · ${preferTake.jobId.slice(-8)}` : ''}`,
        filename: match?.filename || `${preferTake.jobId || `take-${p2(preferTake.num)}`}.mp4`,
        posterUrl: match?.posterUrl ?? preferTake.posterUrl,
        w: preferTake.actualW,
        h: preferTake.actualH,
        duration: preferTake.actualDur || preferTake.duration || null,
      })
    } else if (!CMP.slots.genA.blob) {
      const active = actT()
      const genOpt =
        (active?.blob && opts.find((o) => o.key === `take:${active.localId}`))
        || opts.find((o) => o.key.startsWith('take:'))
      if (genOpt) {
        setCompareSlotBlob('genA', {
          sourceKey: genOpt.key,
          blob: genOpt.blob,
          label: genOpt.label,
          filename: genOpt.filename,
          posterUrl: genOpt.posterUrl,
          w: genOpt.w,
          h: genOpt.h,
          duration: genOpt.duration,
        })
      }
    }
  }

  const resolveClipIdToComparePayload = async (
    clipId: string,
  ): Promise<{
    sourceKey: string
    blob: Blob
    label: string
    filename: string
    posterUrl?: string | null
    w?: number
    h?: number
    duration?: number | null
  } | null> => {
    if (clipId.startsWith('take:')) {
      const lid = clipId.slice(5)
      const t = S.takes.find((x) => x.localId === lid)
      if (!t?.blob) return null
      const isLocal = t.localId.startsWith('local_') && Boolean(t.modeLabel)
      const lbl = isLocal
        ? formatChipStem(t.modeLabel || '', `片段 ${p2(t.num)}`, 24)
        : `鏡 ${p2(t.num)}${t.jobId ? ` · ${t.jobId.slice(-8)}` : ''}`
      return {
        sourceKey: clipId,
        blob: t.blob,
        label: lbl,
        filename: isLocal ? (t.modeLabel || `clip-${p2(t.num)}.mp4`) : `${t.jobId || `take-${p2(t.num)}`}.mp4`,
        posterUrl: t.posterUrl,
        w: t.actualW,
        h: t.actualH,
        duration: t.actualDur || t.duration || null,
      }
    }
    if (clipId.startsWith('vid:')) {
      const vid = Number(clipId.slice(4))
      const vIdx = S.videos.findIndex((x) => x.id === vid)
      const v = vIdx >= 0 ? S.videos[vIdx] : null
      if (!v?.file || v.detectedHtml) return null
      return {
        sourceKey: clipId,
        blob: v.file,
        label: `@Video${vIdx + 1} · ${v.name}`,
        filename: v.name || `video${vIdx + 1}.mp4`,
        posterUrl: v.thumbUrl,
        w: v.w,
        h: v.h,
        duration: v.duration,
      }
    }
    if (clipId.startsWith('lib:')) {
      const jid = clipId.slice(4)
      const cached = findT(jid)
      if (cached?.blob) {
        return {
          sourceKey: `take:${cached.localId}`,
          blob: cached.blob,
          label: `鏡 ${p2(cached.num)} · ${jid.slice(-8)}`,
          filename: `${jid}.mp4`,
          posterUrl: cached.posterUrl,
          w: cached.actualW,
          h: cached.actualH,
          duration: cached.actualDur || cached.duration || null,
        }
      }
      const j = S.lib.find((x) => x.id === jid)
      if (!j || !S.token.trim()) return null
      const blob = await dlBlob(jid)
      const sz = String(j.size || '').match(/(\d+)\s*[x×]\s*(\d+)/i)
      return {
        sourceKey: 'custom',
        blob,
        label: `片庫 · ${jid.slice(-10)}`,
        filename: `${jid}.mp4`,
        posterUrl: S.posters[jid] || safeExternalHttpsUrl(j.thumbnail_url) || null,
        w: sz ? Number(sz[1]) : undefined,
        h: sz ? Number(sz[2]) : undefined,
        duration: j.seconds ? sDur(j.seconds) : null,
      }
    }
    return null
  }

  function closeStageCompare(opts?: { clearSelection?: boolean; restoreFocus?: boolean }) {
    if (!CMP.open) return
    stopCompareSyncLoop()
    pauseComparePreviews()
    cleanupAllCompareSlots()
    CMP.open = false
    CMP.thirdVisible = false
    CMP.reportOpen = false
    CMP.result = null
    CMP.error = ''
    CMP.statusMsg = ''
    CMP.unmutedSlot = null
    if (E.stageCompare) E.stageCompare.hidden = true
    if (E.stageCompareReport) E.stageCompareReport.hidden = true
    if (E.stageScreenWrap) E.stageScreenWrap.hidden = false
    if (E.directorDock) E.directorDock.hidden = false
    E.appRoot?.classList.remove('compare-open')
    if (opts?.clearSelection !== false) {
      CMP.selectedIds = []
      rFilm()
      if (S.view === 'library') rLibSession()
    } else {
      updateCompareCtaBars()
    }
    rStage()
    schedLay()
    if (opts?.restoreFocus && CMP.returnFocus && document.contains(CMP.returnFocus)) {
      try {
        ;(CMP.returnFocus as HTMLElement).focus()
      } catch {}
    }
    CMP.returnFocus = null
  }

  const openStageCompare = async (opts?: {
    preferTake?: TakeItem | null
    slotIds?: [string, string]
    triggerEl?: HTMLElement | null
  }) => {
    if (S.view !== 'studio') setView('studio')
    if (railsNarrow && narrowRailOpen !== null) closeNarrowRails()
    pauseQ()
    stopAmb()
    stopCompareSyncLoop()

    CMP.returnFocus = opts?.triggerEl || document.activeElement
    CMP.open = true
    CMP.error = ''
    CMP.statusMsg = ''
    CMP.result = null
    CMP.reportOpen = false
    CMP.thirdVisible = false
    CMP.unmutedSlot = null
    revokeCompareSlot('genB', true)

    if (E.stageScreenWrap) E.stageScreenWrap.hidden = true
    if (E.directorDock) E.directorDock.hidden = true
    if (E.stageCompare) E.stageCompare.hidden = false
    E.appRoot?.classList.add('compare-open')
    E.toastStack.classList.remove('player-active')

    if (opts?.slotIds) {
      CMP.statusMsg = '載入所選片段中…'
      rCompareUI()
      try {
        const [pA, pB] = await Promise.all([
          resolveClipIdToComparePayload(opts.slotIds[0]),
          resolveClipIdToComparePayload(opts.slotIds[1]),
        ])
        CMP.statusMsg = ''
        if (pA) setCompareSlotBlob('ref', pA)
        if (pB) setCompareSlotBlob('genA', pB)
        if (!pA || !pB) {
          CMP.error = '部分已選片段無法載入，可從下拉選單或本機重新選取。'
        }
      } catch (e: any) {
        CMP.statusMsg = ''
        CMP.error = redact(e?.message || String(e))
      }
    } else {
      autoPrefillCompareSlots(opts?.preferTake ?? null)
    }

    rCompareUI()
    E.stageCompareExitBtn?.focus?.({ preventScroll: true })
  }

  const openStageCompareFromSelection = async (triggerEl?: HTMLElement | null) => {
    pruneCompareSelection()
    if (CMP.selectedIds.length !== 2) {
      toast('請先選取 2 段片段再進行並排對比', 'warn')
      return
    }
    await openStageCompare({
      slotIds: [CMP.selectedIds[0]!, CMP.selectedIds[1]!],
      triggerEl: triggerEl || E.railCompareBtn,
    })
  }

  const openCompareModal = async (triggerEl?: HTMLElement | null) => {
    await openStageCompare({ triggerEl: triggerEl || null })
  }

  const openCompareForActiveTake = async () => {
    const t = actT()
    if (!t?.blob) {
      toast('目前鏡頭尚未下載完成，可直接揀選本機影片進行對比', 'warn')
      await openStageCompare({ triggerEl: E.compareTakeBtn })
      return
    }
    await openStageCompare({ preferTake: t, triggerEl: E.compareTakeBtn })
  }

  const runCompareClips = async () => {
    if (CMP.busy) return
    const refSlot = CMP.slots.ref
    const genASlot = CMP.slots.genA
    const genBSlot = CMP.slots.genB
    if (!refSlot.blob || !genASlot.blob) {
      CMP.error = '請先選擇「參考原片 (REF)」與「成片 A (GEN A)」。'
      CMP.reportOpen = true
      rCompareUI()
      return
    }

    const rawInt = Number(E.cmpIntervalInput?.value ?? CMP.intervalSec)
    if (!Number.isFinite(rawInt) || rawInt < 0.2 || rawInt > 60) {
      CMP.error = '抽幀間隔必須係 0.2 至 60 秒之間嘅有效數字。'
      CMP.reportOpen = true
      rCompareUI()
      return
    }
    CMP.intervalSec = Math.round(rawInt * 100) / 100
    CMP.busy = true
    CMP.reportOpen = true
    CMP.error = ''
    CMP.statusMsg = '準備生成多幀並排對比長圖…'
    rCompareUI()

    try {
      const res = await processor.compareClipsMedia({
        reference: refSlot.blob,
        referenceName: refSlot.filename,
        referenceLabel: refSlot.label,
        generated: genASlot.blob,
        generatedName: genASlot.filename,
        generatedLabel: genASlot.label,
        generatedB: genBSlot.blob,
        generatedBName: genBSlot.filename || undefined,
        generatedBLabel: genBSlot.blob ? genBSlot.label : undefined,
        intervalSec: CMP.intervalSec,
        onProgress: (stage, pct) => {
          CMP.statusMsg = pct != null ? `${stage} (${pct}%)` : stage
          rCompareStatus()
        },
        onLog: addLog,
      })
      CMP.result = res
      CMP.zoomed = false
      CMP.statusMsg = ''
      CMP.error = ''
      toast(
        res.engine === 'native-ffmpeg'
          ? `✓ 原生 FFmpeg 對比長圖已生成（${res.timestamps_sec.length} 幀）`
          : `✓ 瀏覽器快速對比長圖已生成（${res.timestamps_sec.length} 幀）`,
        'ok',
      )
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      CMP.error = redact(rawMsg)
      CMP.statusMsg = ''
    } finally {
      CMP.busy = false
      rCompareUI()
    }
  }

  // AI-Native Director Canvas (v2) state & autonomous zero-modal pipeline
  const OMNI = {
    castId: '',
    castLoadedImages: false,
    replaceOutfitNext: false,
    autoMuxPref: true,
    userPickedRatio: false,
    userPickedDur: false,
    promptManual: false,
    promptCollapsed: true,
    busy: false,
    pipeBusy: false,
    pipeVisible: false,
    pipeSteps: ['idle', 'idle', 'idle', 'idle'] as Array<'idle' | 'active' | 'done' | 'err'>,
    pipeNote: '',
    visionPrompt: '',
    visionDuration: null as number | null,
    visionMode: null as MotionTransferMode | null,
    visionStyle: null as VisualStyle | null,
    transferMode: 'body_camera_only' as MotionTransferMode,
    motionSummary: '',
    dismissedUrl: '',
  }

  const getActiveCanvasCast = (): CastCharacter | null =>
    MT.cast.find((c) => c.id === OMNI.castId) || null

  const hasGenieBrainReady = (): boolean => {
    const customB = (E.genieBaseInput?.value || S.genieBase || '').trim()
    const bv = validateBaseUrl(customB || S.baseUrl)
    if (!bv.ok) return false
    if (bv.isLoopback) return true
    const gTok = (E.genieKeyInput?.value || S.genieToken || '').trim()
    return Boolean(gTok || (!customB && S.token.trim()))
  }

  const setProMode = (on: boolean, skipSave = false) => {
    S.proMode = Boolean(on)
    if (E.appRoot) E.appRoot.classList.toggle('pro-open', S.proMode)
    if (E.proModeBtn) {
      setP(E.proModeBtn, S.proMode)
      E.proModeBtn.classList.toggle('active', S.proMode)
      E.proModeBtn.replaceChildren(SP(null, 'Pro'), ci(S.proMode ? 'chevronUp' : 'chevronDown', 'ci-12'))
    }
    if (E.playerProBtn) {
      setP(E.playerProBtn, S.proMode)
      if (S.proMode) E.playerProBtn.textContent = '收起 Pro'
      else E.playerProBtn.replaceChildren(ci('scissors', 'ci-13'), SP(null, '逐格'))
    }
    if (!skipSave) savePrefs()
    syncRails()
    rStby()
    rDirectorCanvas()
    schedLay()
  }

  const openOutfitPicker = (replaceAll = false) => {
    OMNI.replaceOutfitNext = replaceAll
    E.omniOutfitInput?.click()
  }

  const selectCanvasCast = (castId: string, forceSelect = false) => {
    const ch = MT.cast.find((c) => c.id === castId) || null
    const hasCustomOutfit = S.images.length > 0 && !OMNI.castLoadedImages
    if (!ch || (!forceSelect && OMNI.castId === ch.id)) {
      OMNI.castId = ''
      OMNI.visionPrompt = ''
      OMNI.visionDuration = null
      OMNI.visionMode = null
      OMNI.promptManual = false
      if (OMNI.castLoadedImages) {
        S.refVer += 1
        S.images = []
        OMNI.castLoadedImages = false
      }
    } else {
      const prevCastId = OMNI.castId
      OMNI.castId = ch.id
      OMNI.visionPrompt = ''
      OMNI.visionDuration = null
      OMNI.visionMode = null
      OMNI.promptManual = false
      if (hasCustomOutfit) {
        OMNI.castLoadedImages = false
        if (!forceSelect && prevCastId !== ch.id) {
          toast(`已套用角色人設「${ch.name}」（保留已上傳造型圖 @Image1）`, 'ok')
        }
      } else if (ch.images.length > 0) {
        S.refVer += 1
        S.images = ch.images.slice(0, MAX_IMG).map((im) => ({
          id: ++imgSeq,
          name: im.name,
          type: im.type,
          size: im.size,
          dataUrl: im.dataUrl,
          thumbUrl: im.thumbUrl,
          w: im.w,
          h: im.h,
        }))
        OMNI.castLoadedImages = true
      } else {
        if (OMNI.castLoadedImages) {
          S.refVer += 1
          S.images = []
          OMNI.castLoadedImages = false
        }
        if (!forceSelect) {
          toast(`已套用角色人設「${ch.name}」，請上傳今次造型圖與動作片`, 'ok')
        }
      }
    }
    syncAllMedia()
    rCanvasCast()
    rDirectorCanvas()
  }

  const setOmniPromptOpen = (
    open: boolean,
    opts?: { focusInput?: boolean; restoreFocus?: boolean },
  ) => {
    OMNI.promptCollapsed = !open
    if (open && E.omniSpecPop && !E.omniSpecPop.hidden) {
      E.omniSpecPop.hidden = true
      E.omniSpecBtn?.setAttribute('aria-expanded', 'false')
    }
    rDirectorCanvas()
    schedLay()
    if (open && E.omniSysPromptTa) {
      E.omniSysPromptTa.scrollTop = 0
      requestAnimationFrame(() => {
        schedLay()
        if (!E.omniSysPromptTa) return
        E.omniSysPromptTa.scrollTop = 0
        if (opts?.focusInput) {
          E.omniSysPromptTa.focus({ preventScroll: true })
          try {
            E.omniSysPromptTa.setSelectionRange(0, 0)
          } catch {}
        }
      })
    } else if (!open && opts?.restoreFocus) {
      E.omniPromptToggleBtn?.focus()
    }
  }

  const setOmniTransferMode = (mode: MotionTransferMode) => {
    if (OMNI.transferMode === mode) return
    OMNI.transferMode = mode
    MT.transferMode = mode
    if (OMNI.promptManual && mode === 'script_only_i2v' && /@Video\d+/i.test(E.omniSysPromptTa?.value || '')) {
      OMNI.promptManual = false
      toast('已切換為「純圖零污染」（不送 @Video1），已自動重組純圖提示詞', 'warn')
    }
    rDirectorCanvas()
    if (E.omniSysPromptTa && !OMNI.promptCollapsed) {
      E.omniSysPromptTa.scrollTop = 0
    }
    if (E.motionModal && !E.motionModal.hidden) {
      rMtStrategy()
      syncMtPrompt()
    }
  }

  const rOmniPipe = () => {
    if (!E.omniPipeBar) return
    const show = OMNI.pipeVisible && (OMNI.pipeBusy || S.activeId === null)
    E.omniPipeBar.hidden = !show
    if (!show) return
    const labels = [
      '① 去原聲轉檔',
      '② 分離 BGM（出片自動合回）',
      '③ AI 睇片寫鏡頭單',
      '④ 準備開拍',
    ]
    E.omniPipeSteps.replaceChildren(
      ...labels.map((lbl, idx) => {
        const st = OMNI.pipeSteps[idx] || 'idle'
        const suffix = st === 'done' ? ' ✓' : st === 'active' ? ' …' : st === 'err' ? ' !' : ''
        return SP(`omni-step ${st === 'idle' ? '' : st}`.trim(), `${lbl}${suffix}`)
      }),
    )
    E.omniPipeNote.textContent = OMNI.pipeNote ? redact(OMNI.pipeNote) : ''
    E.omniPipeNote.hidden = !OMNI.pipeNote
    E.omniPipeCloseBtn.hidden = OMNI.pipeBusy
  }

  const runZeroModalMotionPipeline = async (
    files: FileList | File[],
    targetCast?: CastCharacter | null,
    opts?: { preserveUserSpec?: boolean },
  ) => {
    if (OMNI.pipeBusy) {
      toast('影片處理中，請稍候完成', 'warn')
      return
    }
    const list = [...(files || [])]
    if (!list.length) return

    if (targetCast && OMNI.castId !== targetCast.id) {
      selectCanvasCast(targetCast.id)
    }
    if (S.activeId !== null) {
      selTake(null)
    }
    if (!opts?.preserveUserSpec) {
      OMNI.userPickedRatio = false
      OMNI.userPickedDur = false
      OMNI.promptManual = false
      OMNI.promptCollapsed = true
    }

    OMNI.pipeBusy = true
    OMNI.pipeVisible = true
    OMNI.pipeSteps = ['active', 'idle', 'idle', 'idle']
    OMNI.pipeNote = '正在將動作來源影片去原聲並轉成 24fps 720p 純動作靜音軌…'
    OMNI.visionPrompt = ''
    OMNI.visionDuration = null
    OMNI.visionMode = null
    OMNI.motionSummary = ''
    rOmniPipe()
    rDirectorCanvas()

    try {
      const classified = await Promise.all(
        list.map(async (f) => {
          const isMp4OrMov = VID_MIME_OK.includes(f.type) || VID_EXT_RE.test(f.name || '')
          const mp4 = isMp4OrMov ? await parseMp4Meta(f) : null
          const role = classifyDashMedia({
            name: f.name,
            type: f.type,
            hasVideo: mp4?.hasVideo ?? null,
            hasAudio: mp4?.hasAudio ?? null,
            duration: mp4?.videoDur ?? null,
          })
          return { item: { file: f, mp4 }, role }
        }),
      )
      const paired = pairDashMedia(classified)
      let videoEntry = paired.pairs[0]?.video || null
      const companionAudio = paired.pairs[0]?.audio?.file || null
      if (!videoEntry) {
        const fallbackVid = classified.find(
          (c) =>
            String(c.item.file.type || '').startsWith('video/')
            || /\.(?:mp4|mov|webm|mkv)$/i.test(c.item.file.name || ''),
        )
        if (!fallbackVid) throw new Error('請拖入有效影片檔（.mp4 / .mov / .webm）。')
        videoEntry = fallbackVid.item
      }

      // Step 1: Pure-silent 24/1 CFR 720p motion-only @Video1
      const res = await processor.transcodeVideoFile(videoEntry.file, {
        filename: videoEntry.file.name,
        ratio: 'auto',
        maxSec: 30,
        hasAudio: companionAudio ? true : videoEntry.mp4?.hasAudio ?? null,
        muteAudio: true,
        onProgress: (stage, pct) => {
          OMNI.pipeNote = formatProgress(stage, pct)
          rOmniPipe()
        },
        onLog: addLog,
      })

      const probed = await probeVideoFile(res.file)
      const nextRatio = (probed.w && probed.h ? rFromSz(`${probed.w}x${probed.h}`) : null) || res.meta.ratio || S.ratio
      const nextDur = clampMotionDuration(probed.duration ?? res.meta.duration)
      const oldV = S.videos.slice()
      S.videos = [
        {
          id: ++vidSeq,
          source: 'file',
          file: res.file,
          blobUrl: probed.blobUrl,
          ownsBlobUrl: true,
          name: res.file.name,
          size: res.file.size,
          type: 'video/mp4',
          videoId: '',
          fileId: '',
          fileOrigin: '',
          url: '',
          w: probed.w,
          h: probed.h,
          duration: probed.duration,
          fps: probed.fps,
          isVfr: probed.isVfr ?? null,
          videoCodec: probed.videoCodec ?? null,
          videoStartGap: probed.videoStartGap ?? null,
          rotated: probed.rotated,
          rotDeg: probed.rotDeg,
          hasAudio: probed.hasAudio,
          audioIncomplete: probed.audioIncomplete,
          audioDur: probed.audioDur,
          audioLeadGap: probed.audioLeadGap,
          audioTailGap: probed.audioTailGap,
          audioMuted: true,
          detectedHtml: false,
          badContainer: false,
          isMov: false,
          unverifiedUrl: false,
          thumbUrl: probed.thumbUrl,
          uploading: false,
        },
      ]
      oldV.forEach(maybeRevokeBlob)
      if (!OMNI.userPickedRatio) setRatio(nextRatio)
      if (!OMNI.userPickedDur) setDur(nextDur)
      OMNI.pipeSteps[0] = 'done'

      // Step 2: Extract BGM from original unmuted source & arm Auto-Mux
      OMNI.pipeSteps[1] = 'active'
      const hasSourceAudio = Boolean(
        companionAudio || res.sourceHasAudio || videoEntry.mp4?.hasAudio === true,
      )
      if (hasSourceAudio) {
        OMNI.pipeNote = '正在從原片分離 BGM 並設定出片自動無損合回…'
        rOmniPipe()
        try {
          const audioSrc = companionAudio || videoEntry.file
          const extAud = await processor.extractAudioFromVideo(audioSrc, {
            filename: audioSrc.name,
            onProgress: (stage, pct) => {
              OMNI.pipeNote = formatProgress(stage, pct)
              rOmniPipe()
            },
            onLog: addLog,
          })
          setLastExtractedAudio(extAud)
          if (OMNI.autoMuxPref) {
            S.pendingAutoMux = {
              file: extAud.file,
              name: extAud.file.name,
              duration: extAud.duration,
              mode: 'replace',
            }
          }
          OMNI.pipeSteps[1] = 'done'
        } catch (audErr: any) {
          OMNI.pipeSteps[1] = 'done'
          if (!(audErr instanceof MediaProcessorError && audErr.code === 'no_audio_track')) {
            addLog('poll', `畫布自動拆音略過（仍可繼續驅動）：${audErr?.message || audErr}`)
          }
        }
      } else {
        S.pendingAutoMux = null
        OMNI.pipeSteps[1] = 'done'
      }

      syncAllMedia()

      // Step 3: Optional AI Vision keyframe analysis (when portrait + Genie/PAYG key or Ollama ready)
      const activeCast = getActiveCanvasCast()
      const refPortrait = S.images[0] || activeCast?.images[0] || null
      const usingCustomOutfit = Boolean(activeCast && S.images.length > 0 && !OMNI.castLoadedImages)
      if (!refPortrait) {
        // Persona-only Cast with video dropped first: skip AI Vision & wait for per-shoot outfit photo
        OMNI.pipeSteps = ['done', 'done', 'idle', 'idle']
        OMNI.pipeNote = '✓ 動作影片已就緒（去原聲＋分離 BGM）· 請上傳今次造型圖即可開拍'
        rOmniPipe()
        rDirectorCanvas()
        return
      }
      OMNI.pipeSteps[2] = 'active'
      if (hasGenieBrainReady()) {
        OMNI.pipeNote = '正在以 AI 視覺分析 4 張關鍵幀動作與運鏡…'
        rOmniPipe()
        try {
          const keyframes = await extractVideoKeyframes(res.file, 4)
          if (keyframes.length) {
            const imgCount = Math.max(1, S.images.length)
            const imgTags = Array.from({ length: imgCount }, (_, i) => `@Image${i + 1}`).join(' ')
            const visionDur = OMNI.userPickedDur ? S.duration : nextDur
            const visionMode = OMNI.transferMode
            const visionStyle = S.visualStyle
            const storyTxt = (E.omniInput?.value || '').trim()
            const uParts: any[] = [
              {
                type: 'text',
                text: buildMotionVisionUserText({
                  characterName: activeCast?.name || '主角',
                  characterTraits: usingCustomOutfit ? '' : (activeCast?.traits || ''),
                  characterPersona: activeCast?.persona || '',
                  imgTags,
                  keyframeCount: keyframes.length,
                  durationSec: visionDur,
                  transferMode: visionMode,
                  visualStyle: visionStyle,
                  sceneDirective: storyTxt
                    ? `Render the requested story/scene in the selected visual medium, preserving @Image1 identity, wardrobe and palette.`
                    : 'Anchor environment and atmosphere to @Image1\'s palette and world in the selected visual medium (never @Video1\'s lighting/story).',
                  audioDirective:
                    'Silent motion-only driving clip: original BGM will be losslessly muxed after generation. Write clean natural ambient motion cues and DO NOT emit any @Audio1 tag.',
                  storyNote: storyTxt,
                }),
              },
              { type: 'image_url', image_url: { url: refPortrait.thumbUrl || refPortrait.dataUrl } },
              ...keyframes.map((kf) => ({ type: 'image_url', image_url: { url: kf } })),
            ]
            const model = E.genieModelSel?.value || S.genieModel
            const b = await postGenieChat(
              {
                model,
                messages: [
                  { role: 'system', content: getMtVisionSys() },
                  { role: 'user', content: uParts },
                ],
                response_format: MT_VISION_SCHEMA,
              },
              'POST /chat/completions (canvas-vision)',
              { returnModal: null },
            )
            const parsed = parseJsonTxt(b?.choices?.[0]?.message?.content)
            let shot = String(parsed?.shot_prompt || '').trim()
            const summary = String(parsed?.motion_summary || '').trim()
            if (shot) {
              if (visionMode === 'script_only_i2v') {
                shot = shot.replace(/\s*@Video\d+\b/gi, '').replace(/[ \t]{2,}/g, ' ').trim()
              }
              OMNI.visionPrompt = shot.slice(0, MAX_LEN)
              OMNI.visionDuration = visionDur
              OMNI.visionMode = visionMode
              OMNI.visionStyle = visionStyle
              OMNI.motionSummary = summary
              if (!opts?.preserveUserSpec) {
                OMNI.promptManual = false
              }
            }
          }
        } catch (visErr: any) {
          addLog('poll', `畫布 AI 睇片略過，改用即時結構鏡頭單：${visErr?.message || visErr}`)
        }
      }
      OMNI.pipeSteps[2] = 'done'

      // Step 4: Ready to roll! Auto-hide pipeline progress bar once finished so bottom composer stays cleanly 2-layer.
      OMNI.pipeSteps[3] = 'done'
      OMNI.pipeVisible = false
      OMNI.pipeNote = ''
      rOmniPipe()
      rDirectorCanvas()

      if (S.autoRollOnDrop && !S.submitting) {
        OMNI.pipeBusy = false
        rOmniPipe()
        void executeOmniIntent()
        return
      }
      toast(
        S.pendingAutoMux
          ? '動作影片已就緒（已去原聲並設定出片自動合回 BGM）'
          : '動作影片已就緒（已轉成純動作靜音軌）',
        'ok',
      )
    } catch (e: any) {
      const failIdx = OMNI.pipeSteps.findIndex((x) => x === 'active')
      if (failIdx >= 0) OMNI.pipeSteps[failIdx] = 'err'
      OMNI.pipeNote = `處理失敗：${e?.message || e}`
      toast(OMNI.pipeNote, 'err')
    } finally {
      OMNI.pipeBusy = false
      rOmniPipe()
      rDirectorCanvas()
    }
  }

  const resolveUrlIntoCanvas = async (rawUrl: string, kind: 'video' | 'audio' = 'video') => {
    const clean = rawUrl.trim()
    if (!clean || OMNI.pipeBusy) return
    const vCheck = inspectMediaUrl(clean, kind)
    if (!vCheck.ok && !vCheck.resolvable) {
      toast(vCheck.reason, 'err')
      return
    }
    if (kind === 'video' && S.activeId !== null) {
      selTake(null)
    }
    OMNI.pipeBusy = true
    OMNI.pipeVisible = true
    OMNI.pipeSteps = ['active', 'idle', 'idle', 'idle']
    OMNI.pipeNote = kind === 'audio' ? '正在抓取並標準化音訊連結…' : '正在抓取並處理動作影片連結…'
    rOmniPipe()
    rDirectorCanvas()
    try {
      const res = await processor.resolveMediaUrl(clean, kind, {
        ratio: 'auto',
        maxSec: 30,
        onProgress: (stage, pct) => {
          OMNI.pipeNote = formatProgress(stage, pct)
          rOmniPipe()
        },
        onLog: addLog,
      })
      if (res.kind === 'audio') {
        await addAudioFiles([res.file])
        OMNI.pipeSteps = ['done', 'done', 'done', 'done']
        OMNI.pipeVisible = false
        OMNI.pipeNote = ''
        if (E.omniInput.value.trim() === clean) E.omniInput.value = ''
        rOmniPipe()
        rDirectorCanvas()
        toast(`已載入音訊：${res.file.name}`, 'ok')
        return
      }

      // Video URL: extract BGM if audible, then fast-mute into pure silent @Video1 when Cast/images present
      let extractedOk = false
      OMNI.pipeSteps[0] = 'done'
      OMNI.pipeSteps[1] = 'active'
      if (res.sourceHasAudio) {
        OMNI.pipeNote = '正在分離原片 BGM（出片自動無損合回）…'
        rOmniPipe()
        try {
          const extAud = await processor.extractAudioFromVideo(res.file, {
            filename: res.file.name,
            onProgress: (stage, pct) => {
              OMNI.pipeNote = formatProgress(stage, pct)
              rOmniPipe()
            },
            onLog: addLog,
          })
          setLastExtractedAudio(extAud)
          extractedOk = true
          if (OMNI.autoMuxPref) {
            S.pendingAutoMux = {
              file: extAud.file,
              name: extAud.file.name,
              duration: extAud.duration,
              mode: 'replace',
            }
          }
        } catch {}
      }

      let finalFile = res.file
      let isMuted = false
      if (S.images.length > 0 || OMNI.castId || extractedOk) {
        OMNI.pipeNote = '正在封裝純動作靜音軌（@Video1）…'
        rOmniPipe()
        const muted = await processor.muteVideoFile(res.file, {
          filename: res.file.name,
          ratio: res.meta.ratio,
          maxSec: 30,
          hasAudio: res.sourceHasAudio,
          onLog: addLog,
        })
        finalFile = muted.file
        isMuted = true
      }

      const probed = await probeVideoFile(finalFile)
      const nextRatio = (probed.w && probed.h ? rFromSz(`${probed.w}x${probed.h}`) : null) || res.meta.ratio || S.ratio
      const nextDur = clampMotionDuration(probed.duration ?? res.meta.duration)
      const oldV = S.videos.slice()
      S.videos = [
        {
          id: ++vidSeq,
          source: 'file',
          file: finalFile,
          blobUrl: probed.blobUrl,
          ownsBlobUrl: true,
          name: finalFile.name,
          size: finalFile.size,
          type: 'video/mp4',
          videoId: '',
          fileId: '',
          fileOrigin: '',
          url: '',
          w: probed.w,
          h: probed.h,
          duration: probed.duration,
          fps: probed.fps,
          isVfr: probed.isVfr ?? null,
          videoCodec: probed.videoCodec ?? null,
          videoStartGap: probed.videoStartGap ?? null,
          rotated: probed.rotated,
          rotDeg: probed.rotDeg,
          hasAudio: probed.hasAudio,
          audioIncomplete: probed.audioIncomplete,
          audioDur: probed.audioDur,
          audioLeadGap: probed.audioLeadGap,
          audioTailGap: probed.audioTailGap,
          audioMuted: isMuted,
          detectedHtml: false,
          badContainer: false,
          isMov: false,
          unverifiedUrl: false,
          thumbUrl: probed.thumbUrl,
          uploading: false,
        },
      ]
      oldV.forEach(maybeRevokeBlob)
      OMNI.userPickedRatio = false
      OMNI.userPickedDur = false
      OMNI.promptManual = false
      OMNI.promptCollapsed = true
      setRatio(nextRatio)
      setDur(nextDur)
      if (E.omniInput.value.trim() === clean) E.omniInput.value = ''
      OMNI.pipeSteps = ['done', 'done', 'done', 'done']
      OMNI.pipeVisible = false
      OMNI.pipeNote = ''
      syncAllMedia()
      rOmniPipe()
      rDirectorCanvas()
      toast(
        S.pendingAutoMux
          ? '連結影片已就緒（已去原聲並設定出片自動合回 BGM）'
          : isMuted
            ? '連結影片已就緒（已轉成純動作靜音軌）'
            : '連結影片已載入就緒',
        'ok',
      )
    } catch (e: any) {
      OMNI.pipeSteps[0] = 'err'
      OMNI.pipeNote = `連結抓取失敗：${e?.message || e}`
      toast(OMNI.pipeNote, e instanceof MediaProcessorError && e.code === 'needs_local_ytdlp' ? 'warn' : 'err')
    } finally {
      OMNI.pipeBusy = false
      rOmniPipe()
      rDirectorCanvas()
    }
  }

  const reAnalyzeOmniMotion = async () => {
    if (OMNI.busy || OMNI.pipeBusy) return
    const v0 = S.videos[0]
    if (!v0 || v0.source !== 'file' || !v0.file) {
      toast('請先載入本機動作影片以進行 AI 睇片重寫', 'warn')
      return
    }
    const activeCast = getActiveCanvasCast()
    const refPortrait = S.images[0] || activeCast?.images[0] || null
    if (!refPortrait) {
      toast('請先上傳今次造型圖（@Image1）再執行 AI 睇片重寫', 'warn')
      return
    }
    const usingCustomOutfit = Boolean(activeCast && S.images.length > 0 && !OMNI.castLoadedImages)
    if (!hasGenieBrainReady()) {
      toast('請先設定支援對話推理嘅 API Key（或本機 Ollama）再執行 AI 睇片重寫', 'warn')
      openAuth()
      return
    }
    OMNI.busy = true
    rDirectorCanvas()
    try {
      const keyframes = await extractVideoKeyframes(v0.file, 4)
      if (!keyframes.length) throw new Error('無法從影片擷取關鍵幀畫面')
      const plan = getCurrentDirectorIntent()
      const visionDur = plan.duration || S.duration
      const visionMode = OMNI.transferMode
      const visionStyle = S.visualStyle
      const storyTxt = (E.omniInput?.value || '').trim()
      const imgCount = Math.max(1, S.images.length)
      const imgTags = Array.from({ length: imgCount }, (_, i) => `@Image${i + 1}`).join(' ')
      const willHaveAudio =
        !plan.useAutoMux
        && ((plan.audioMode === 'character_voice' && Boolean(activeCast?.voice))
          || (plan.audioMode === 'original_audio' && Boolean(S.audios[0] || S.lastExtractedAudio)))
      const audioDirective = willHaveAudio
        ? 'Sync rhythm/vocal cues via @Audio1.'
        : 'Original BGM will be losslessly muxed after generation (or clean scene ambient sound). DO NOT emit any @Audio1 tag.'
      const uParts: any[] = [
        {
          type: 'text',
          text: buildMotionVisionUserText({
            characterName: activeCast?.name || '主角',
            characterTraits: usingCustomOutfit ? '' : (activeCast?.traits || ''),
            characterPersona: activeCast?.persona || '',
            imgTags,
            keyframeCount: keyframes.length,
            durationSec: visionDur,
            transferMode: visionMode,
            visualStyle: visionStyle,
            sceneDirective: storyTxt
              ? `Render the requested story/scene in the selected visual medium, preserving @Image1 identity, wardrobe and palette.`
              : 'Anchor environment and atmosphere to @Image1\'s palette and world in the selected visual medium (never @Video1\'s lighting/story).',
            audioDirective,
            storyNote: storyTxt,
          }),
        },
        { type: 'image_url', image_url: { url: refPortrait.thumbUrl || refPortrait.dataUrl } },
        ...keyframes.map((kf) => ({ type: 'image_url', image_url: { url: kf } })),
      ]
      const model = E.genieModelSel?.value || S.genieModel
      const b = await postGenieChat(
        {
          model,
          messages: [
            { role: 'system', content: getMtVisionSys() },
            { role: 'user', content: uParts },
          ],
          response_format: MT_VISION_SCHEMA,
        },
        `POST /chat/completions (canvas-vision-${visionMode})`,
        { returnModal: null },
      )
      const parsed = parseJsonTxt(b?.choices?.[0]?.message?.content)
      let shot = String(parsed?.shot_prompt || '').trim()
      const summary = String(parsed?.motion_summary || '').trim()
      if (!shot) throw new Error('AI 未回傳有效提示詞')
      if (visionMode === 'script_only_i2v') {
        shot = shot.replace(/\s*@Video\d+\b/gi, '').replace(/[ \t]{2,}/g, ' ').trim()
      }
      OMNI.visionPrompt = shot.slice(0, MAX_LEN)
      OMNI.visionDuration = visionDur
      OMNI.visionMode = visionMode
      OMNI.visionStyle = visionStyle
      OMNI.motionSummary = summary
      OMNI.promptManual = false
      OMNI.promptCollapsed = false
      toast(`已依「${visionMode === 'script_only_i2v' ? '純圖零污染' : visionMode === 'full_performance' ? '全跟原片' : '鎖性格 · 借動作'}」重寫提示詞`, 'ok')
    } catch (e: any) {
      toast(`AI 重寫失敗：${e?.message || e}`, 'err')
    } finally {
      OMNI.busy = false
      rDirectorCanvas()
    }
  }

  const rRailShotPanel = () => {
    if (!E.railShotPanel) return
    const active = actT()
    const hasCompletedTake = Boolean(active?.status === 'completed' && active.blobUrl)
    const cast = getActiveCanvasCast()

    if (hasCompletedTake && active) {
      const promptTxt = (active.prompt || '').trim()
      const panelKids: Array<HTMLElement | null> = [
        D(
          'rail-sec-hd f fa fb g6',
          SP('rail-sec-title', '成片工作台'),
          SP('fm s11 i3 if fa g4', active.origBlob ? [ci('audio', 'ci-12'), '已換聲'] : 'AI 原聲'),
        ),
        promptTxt ? h('p', 'rail-sec-copy', redact(promptTxt)) : null,
        D(
          'rail-sec-acts f fc g6',
          B(
            'bsm w1',
            '重用設定微調',
            () => {
              applyTake(active)
              selTake(null)
              if (railsNarrow) closeNarrowRails()
            },
            { t: '載入此鏡頭劇本、畫幅、片長同參考圖回新鏡頭' },
          ),
          D(
            'f g6',
            B(
              'bsm bg f1',
              [I('cont'), SP(null, '續拍')],
              () => {
                useTakeAsPrev(active)
                if (railsNarrow) closeNarrowRails()
              },
              { t: '以目前成片設為原生尾幀續拍' },
            ),
            B(
              'bsm bg f1',
              [I('vid'), SP(null, '編輯')],
              () => {
                useTakeAsEdit(active)
                if (railsNarrow) closeNarrowRails()
              },
              { t: '以目前成片作為 @Video1 改鏡編輯' },
            ),
          ),
        ),
      ]
      E.railShotPanel.replaceChildren(...panelKids.filter((node): node is HTMLElement => Boolean(node)))
      return
    }

    if (active) {
      const isFailed = active.status === 'failed'
      E.railShotPanel.replaceChildren(
        D('rail-sec-hd f fa fb g6', SP('rail-sec-title', isFailed ? '生成異常' : '算圖進行中')),
        h(
          'p',
          'rail-sec-copy',
          isFailed ? '可於舞台直接重試，或開啟請求日誌檢視完整回應。' : '完成後會自動放映，並可零損耗換聲或並排對比。',
        ),
        B('bsm bg w1', [I('term'), SP(null, '查看請求日誌')], openConsole),
      )
      return
    }

    if (cast) {
      E.railShotPanel.replaceChildren(
        D('rail-sec-hd f fa fb g6', SP('rail-sec-title', `人設 · ${cast.name}`)),
        h(
          'p',
          'rail-sec-copy',
          cast.persona?.trim() || cast.traits?.trim() || '未填寫性格定調，點擊編輯可鎖定神態與聲線。',
        ),
        D(
          'f g6',
          B('bsm bg f1', '編輯角色', () => void openMotionStudio({ editCastId: cast.id })),
          B('bsm f1', [ci('zap', 'ci-13'), SP(null, '驅動')], () => void openMotionStudio({ preloadFromConsole: true }), {
            t: '開啟完整角色驅動工作室',
          }),
        ),
      )
      return
    }

    E.railShotPanel.replaceChildren(
      D('rail-sec-hd f fa fb g6', SP('rail-sec-title', '快捷工具')),
      h('p', 'rail-sec-copy', '拖放影片到角色頭像即可一鍵驅動，或直接喺下方輸入指令。'),
      D(
        'rail-sec-acts f fc g6',
        B('bsm bg w1', [ci('zap', 'ci-14'), SP(null, '角色驅動工作室')], () => void openMotionStudio(), {
          t: '管理自家角色庫並執行多步驟動作遷移',
        }),
        B('bsm bg w1', [ci('sliders', 'ci-14'), SP(null, 'AI 系統指令')], openSysPromptModal, {
          t: '檢視及自訂 AI 睇片與 AI 潤色系統指令',
        }),
        B('bsm bg w1', [ci('plug', 'ci-14'), SP(null, '快捷鍵 / MCP 接入')], () => openMcpGuide(false), {
          t: '鍵盤快捷鍵與 MCP Agent 接入指南 (?)',
        }),
      ),
    )
  }

  const rCanvasCast = () => {
    if (!E.canvasCastBar) return
    if (E.castCountMeta) E.castCountMeta.textContent = String(MT.cast.length)
    if (E.rightRailTogBadge) {
      E.rightRailTogBadge.textContent = String(MT.cast.length)
      E.rightRailTogBadge.hidden = MT.cast.length === 0
    }
    const items: HTMLElement[] = MT.cast.map((ch) => {
      const sel = OMNI.castId === ch.id
      const cover = ch.images[0]?.thumbUrl || ch.images[0]?.dataUrl || ''
      const chip = D(
        {
          c: `cast-chip${sel ? ' active' : ''}`,
          d: { castId: ch.id },
        },
        B(
          '!cast-chip-btn',
          [
            cover ? h('img', { src: cover, alt: ch.name }) : SP('cast-av-mono', castMonogram(ch.name)),
            D(
              'cast-chip-meta f fc m0 f1',
              SP('cast-chip-name el', ch.name),
              ch.persona ? SP('cast-chip-sub s11 i3 el', ch.persona) : null,
            ),
            ch.voice ? SP('s11 fs0 if fa fj i3', ci('mic', 'ci-12')) : null,
          ],
          () => {
            selectCanvasCast(ch.id)
            if (railsNarrow) closeNarrowRails()
          },
          {
            t: `點擊選用「${ch.name}」${ch.persona ? `（性格：${ch.persona}）` : ''}，或直接將動作影片拖到頭像上零彈窗驅動！`,
            ap: String(sel),
          },
        ),
        B(
          '!cast-chip-edit',
          ci('edit', 'ci-12'),
          (e: MouseEvent) => {
            e.stopPropagation()
            void openMotionStudio({ editCastId: ch.id })
          },
          {
            t: '編輯角色外觀／性格／聲線',
            al: `編輯角色 ${ch.name}`,
          },
        ),
      )
      on(chip, 'dragover', (ev) => {
        const e = ev as DragEvent
        if (![...(e.dataTransfer?.types || [])].includes('Files')) return
        e.preventDefault()
        e.stopPropagation()
        chip.classList.add('drop-hot')
      })
      on(chip, 'dragleave', (ev) => {
        const e = ev as DragEvent
        if (!chip.contains(e.relatedTarget as Node | null)) {
          chip.classList.remove('drop-hot')
        }
      })
      on(chip, 'drop', (ev) => {
        const e = ev as DragEvent
        if (![...(e.dataTransfer?.types || [])].includes('Files')) return
        e.preventDefault()
        e.stopPropagation()
        chip.classList.remove('drop-hot')
        if (e.dataTransfer?.files?.length) {
          void runZeroModalMotionPipeline(e.dataTransfer.files, ch)
        }
      })
      return chip
    })

    if (!MT.cast.length) {
      items.push(
        D(
          { id: 'castRailEmpty', c: 'rail-empty' },
          '尚無自家角色。新增角色後，拖片至頭像即可鎖定畫風一鍵驅動。',
        ),
      )
    }

    items.push(
      B(
        '!cast-chip-add',
        '+ 新角色',
        () => void openMotionStudio({ openCastForm: true }),
        { id: 'canvasAddCastBtn', t: '新增自家角色到角色庫（支援 1–3 張圖、性格定調與專屬聲線）' },
      ),
    )

    E.canvasCastBar.replaceChildren(...items)
    rRailShotPanel()
  }

  const getSourceClipDuration = (): number | null => {
    const active = actT()
    if (active?.status === 'completed' && active.blobUrl) {
      const d = active.actualDur || active.duration
      return Number.isFinite(d) && d > 0 ? clampMotionDuration(d) : null
    }
    const v0 = S.videos[0]
    if (v0 && Number.isFinite(v0.duration) && (v0.duration as number) > 0) {
      return clampMotionDuration(v0.duration as number)
    }
    return null
  }

  const getCurrentDirectorIntent = (): DirectorIntentPlan => {
    const active = actT()
    const hasCompletedTake = Boolean(active?.status === 'completed' && active.blobUrl)
    const cast = getActiveCanvasCast()
    const firstVid = hasCompletedTake ? null : (S.videos[0] || null)
    const vidRatio = firstVid && firstVid.w && firstVid.h ? rFromSz(`${firstVid.w}x${firstVid.h}`) : null
    return inferDirectorIntent({
      text: E.omniInput?.value || '',
      hasActiveCompletedTake: hasCompletedTake,
      activeTakeRatio: hasCompletedTake ? active!.ratio : null,
      activeTakeDuration: hasCompletedTake ? (active!.actualDur || active!.duration) : null,
      castName: cast?.name || null,
      castHasImages: Boolean(cast?.images?.length && OMNI.castLoadedImages),
      imageCount: S.images.length,
      hasVideo: hasCompletedTake ? false : S.videos.length > 0,
      videoRatio: vidRatio,
      videoDuration: firstVid?.duration ?? null,
      hasExtractedAudio: Boolean(S.lastExtractedAudio),
      hasStandaloneAudio: S.audios.length > 0,
      hasCastVoice: Boolean(cast?.voice),
      autoMuxPreferred: OMNI.autoMuxPref,
      preferredRatio: OMNI.userPickedRatio ? getR(S.ratio).ratio : null,
      preferredDuration: OMNI.userPickedDur ? S.duration : null,
      transferMode: OMNI.transferMode,
    })
  }

  const computeEffectiveOmniPrompt = (
    planInput?: DirectorIntentPlan,
  ): { prompt: string; source: 'vision' | 'template' | 'direct' | 'none'; hasAutoPrompt: boolean } => {
    const plan = planInput || getCurrentDirectorIntent()
    const rawText = (E.omniInput?.value || '').trim()
    const active = actT()
    const hasCompletedTake = Boolean(active?.status === 'completed' && active.blobUrl)
    const cast = getActiveCanvasCast()
    const effDur = plan.duration || S.duration

    if (plan.kind === 'direct_mux' || plan.needsOutfitImage) {
      return { prompt: '', source: 'none', hasAutoPrompt: false }
    }

    const usingCustomOutfit = Boolean(cast && S.images.length > 0 && !OMNI.castLoadedImages)

    if (plan.kind === 'motion_transfer') {
      const willHaveAudio =
        !plan.useAutoMux
        && ((plan.audioMode === 'character_voice' && Boolean(cast?.voice))
          || (plan.audioMode === 'original_audio' && Boolean(S.audios[0] || S.lastExtractedAudio)))
      const srcClampedDur = S.videos[0]?.duration ? clampMotionDuration(S.videos[0].duration) : null
      const durChangedFromVision = Boolean(
        (OMNI.visionDuration !== null && effDur !== OMNI.visionDuration)
        || (OMNI.userPickedDur && srcClampedDur !== null && effDur !== srcClampedDur),
      )
      const modeMatchesVision = OMNI.visionMode === OMNI.transferMode
      const useVision =
        Boolean(OMNI.visionPrompt)
        && !plan.sceneOverride
        && !durChangedFromVision
        && modeMatchesVision
        && OMNI.visionStyle === S.visualStyle
        && (willHaveAudio || !/@Audio\d+/i.test(OMNI.visionPrompt))

      let out = useVision
        ? formatPromptParagraphs(OMNI.visionPrompt)
        : buildMotionTransferPrompt({
            visualStyle: S.visualStyle,
            characterName: cast?.name || '',
            characterTraits: usingCustomOutfit ? '' : (cast?.traits || ''),
            characterPersona: cast?.persona || '',
            usingCustomOutfit,
            imageCount: Math.max(1, S.images.length),
            transferMode: OMNI.transferMode,
            audioMode: plan.useAutoMux ? 'motion_only' : plan.audioMode,
            hasExtractedAudio: Boolean(S.lastExtractedAudio),
            hasCharacterVoice: Boolean(cast?.voice),
            sceneMode: plan.sceneOverride ? 'custom_scene' : 'keep_scene',
            customScene: plan.sceneOverride || '',
            storyNote: rawText,
            durationSec: effDur,
            motionSummary: OMNI.motionSummary || undefined,
          })

      if (OMNI.transferMode === 'script_only_i2v') {
        out = out.replace(/\s*@Video\d+\b/gi, '').replace(/[ \t]{2,}/g, ' ').trim()
      }
      if (!willHaveAudio) {
        out = out.replace(/\s*@Audio\d+\b/gi, '').replace(/[ \t]{2,}/g, ' ').trim()
      }
      out = out.replace(/@Image(\d+)\b/gi, (m: string, nStr: string) => {
        const n = Number(nStr)
        return n >= 1 && n <= Math.max(1, S.images.length) ? m : '@Image1'
      })
      return {
        prompt: out.slice(0, MAX_LEN),
        source: useVision ? 'vision' : 'template',
        hasAutoPrompt: true,
      }
    }

    if (plan.kind === 'iterate_edit' || plan.kind === 'iterate_continue') {
      const out = buildIterationPrompt(plan.kind, rawText, {
        imageCount: S.images.length,
        hasAudio: S.audios.length > 0,
      })
      return {
        prompt: out.slice(0, MAX_LEN),
        source: 'template',
        hasAutoPrompt: true,
      }
    }

    if (!rawText && plan.kind === 'image_to_video' && S.images.length) {
      const tags = S.images.map((_, i) => `@Image${i + 1}`).join(' ')
      return { prompt: `以 ${tags} 為主角，完整保留身份、髮型與造型。畫風：${visualStyleDirection(S.visualStyle)}。自然微表情、流暢肢體動作與平穩運鏡，畫面清晰連貫。`, source: 'template', hasAutoPrompt: true }
    }
    if (!rawText) {
      if (OMNI.visionPrompt && OMNI.visionStyle === S.visualStyle && !hasCompletedTake) {
        return { prompt: formatPromptParagraphs(OMNI.visionPrompt).slice(0, MAX_LEN), source: 'vision', hasAutoPrompt: true }
      }
      return { prompt: '', source: 'none', hasAutoPrompt: false }
    }

    let out = rawText
    let injected = false
    const castPersona = (cast?.persona || '').trim()
    const personaClause = castPersona ? `（性格與神態定調：${castPersona}）` : ''
    if (S.images.length > 0 && !/@Image\d+/i.test(out)) {
      const prefix = cast
        ? `由 @Image1 嘅角色「${cast.name}」${personaClause}演出：`
        : '以 @Image1 為視覺主角：'
      out = `${prefix}${out}`
      injected = true
    } else if (S.images.length === 0 && cast && castPersona && !out.includes(castPersona)) {
      out = `主角「${cast.name}」${personaClause}：${out}`
      injected = true
    }
    if (!hasCompletedTake && S.videos.length > 0 && !/@Video\d+/i.test(out)) {
      out = `基於 @Video1 嘅畫面與節奏：${out}`
      injected = true
    }
    if (S.images.length > 0) {
      out = `${out}。畫風：${visualStyleDirection(S.visualStyle)}；角色身份與造型保持一致。`
      injected = true
    }
    if (S.audios.length > 0 && !/@Audio\d+/i.test(out)) {
      out = `${out}。音效：配合 @Audio1 嘅節奏與聲音氛圍。`
      injected = true
    }
    return {
      prompt: out.slice(0, MAX_LEN),
      source: injected ? 'template' : 'direct',
      hasAutoPrompt: injected,
    }
  }

  const formatChipStem = (rawName: string, fallback: string, maxLen = 12): string => {
    const stem = String(rawName || '')
      .replace(/\.[^./\\]+$/, '')
      .replace(/(?:_muted|_24fps|_cfr|_720p|_audio|_bgm|_extracted|-muxed)+$/gi, '')
      .trim()
    if (!stem || isHashFilename(rawName)) return fallback
    return stem.length > maxLen ? `${stem.slice(0, maxLen - 1)}…` : stem
  }

  const rDirectorCanvas = () => {
    if (!E.directorOmnibox) return
    const plan = getCurrentDirectorIntent()
    const active = actT()
    const hasCompletedTake = Boolean(active?.status === 'completed' && active.blobUrl)
    const cast = getActiveCanvasCast()
    const isViewingRunningTake = Boolean(active && !hasCompletedTake)
    const isDriveMode = plan.kind === 'motion_transfer' && !isViewingRunningTake

    const effRatio = plan.ratio || S.ratio
    const effDur = plan.duration || S.duration

    // Primary spec button: keep clean "規格" label unless user explicitly overrode ratio/duration
    const customSpec = OMNI.userPickedRatio || OMNI.userPickedDur
    if (E.omniSpecTxt) {
      E.omniSpecTxt.textContent = customSpec ? `${effRatio} · ${effDur}s` : '規格'
    }
    E.omniSpecBtn.title = `設定畫幅、片長、音訊模式與 AI 導演選項（目前 ${effRatio} · ${effDur}s）`

    // Primary CTA button: crisp monochrome inline SVG + clean emoji-free text
    const goIconName: CinemaIconName = plan.needsOutfitImage
      ? 'upload'
      : plan.kind === 'motion_transfer'
        ? plan.omitReferenceVideo
          ? 'sparkles'
          : 'zap'
        : plan.kind === 'direct_mux'
          ? 'audio'
          : plan.kind === 'iterate_continue'
            ? 'skipForward'
            : plan.kind === 'iterate_edit'
              ? 'film'
              : 'sparkles'
    const goLabel = OMNI.busy ? '處理中…' : stripLeadingSymbol(plan.actionLabel)
    if (E.omniGoIc) E.omniGoIc.replaceChildren(ci(goIconName, 'ci-14'))
    if (E.omniGoTxt) E.omniGoTxt.textContent = goLabel
    else E.omniGoBtn.textContent = goLabel
    E.omniGoBtn.disabled = OMNI.busy || OMNI.pipeBusy || S.submitting
    if (E.omniStyleSelect) {
      E.omniStyleSelect.value = S.visualStyle
      E.omniStyleSelect.disabled = OMNI.busy || OMNI.pipeBusy || S.submitting
    }

    // Audio mode controls & status preserved cleanly inside the Specs popover
    const showAutoMuxTog = !hasCompletedTake && S.videos.length > 0 && Boolean(S.lastExtractedAudio)
    if (E.omniAudioModeStatus) {
      E.omniAudioModeStatus.textContent = plan.useAutoMux
        ? '自動合回原片 BGM'
        : plan.audioMode === 'character_voice'
          ? '角色聲線'
          : plan.audioMode === 'original_audio'
            ? '套用 @Audio1'
            : '純動作重配環境聲'
    }
    if (E.omniSpecAudioSec) {
      E.omniSpecAudioSec.hidden = plan.kind !== 'motion_transfer' && !showAutoMuxTog && !S.audios.length
    }
    if (E.omniAutoMuxBtn) {
      E.omniAutoMuxBtn.hidden = !showAutoMuxTog
      if (showAutoMuxTog) {
        setP(E.omniAutoMuxBtn, OMNI.autoMuxPref)
        if (E.omniAutoMuxIc) E.omniAutoMuxIc.replaceChildren(ci(OMNI.autoMuxPref ? 'audio' : 'volumeOff', 'ci-13'))
        if (E.omniAutoMuxTxt) {
          E.omniAutoMuxTxt.textContent = OMNI.autoMuxPref ? '自動合回原片 BGM' : '純動作重配環境聲'
        }
      }
    }
    setP(E.omniAiPolishBtn, S.aiPolishOn)
    setP(E.omniAutoRollBtn, S.autoRollOnDrop)

    // Sync spec popover active buttons, slider & match-source button against effective spec
    if (E.omniSpecRatios) {
      ;[...E.omniSpecRatios.children].forEach((b: HTMLElement) => {
        b.classList.toggle('active', b.dataset.ratio === effRatio)
      })
    }
    if (E.omniSpecDurs) {
      ;[...E.omniSpecDurs.children].forEach((b: HTMLElement) => {
        b.classList.toggle('active', Number(b.dataset.sec) === effDur)
      })
    }
    if (E.omniDurRange) {
      E.omniDurRange.value = String(effDur)
      E.omniDurRange.style.setProperty('--pct', `${(((effDur - 4) / 26) * 100).toFixed(1)}%`)
    }
    if (E.omniDurVal) E.omniDurVal.textContent = `${effDur}s`
    if (E.omniDurMatchBtn) {
      const srcDur = getSourceClipDuration()
      const showMatch = srcDur !== null && effDur !== srcDur
      E.omniDurMatchBtn.hidden = !showMatch
      if (showMatch) E.omniDurMatchBtn.textContent = `跟原片 (${srcDur}s)`
    }

    // Build compact attached media chips: Persona Cast, Reference Images, Motion Video (carrying 9:16 · 17s), Audio
    const chips: HTMLElement[] = []
    if (cast) {
      const castAvatar = cast.images[0]?.thumbUrl || cast.images[0]?.dataUrl || ''
      chips.push(
        D(
          { c: 'omni-chip cast-persona', d: { kind: 'cast' } },
          B(
            '!oc-open',
            [
              castAvatar
                ? h('img', { src: castAvatar, alt: '', c: 'oc-th round' })
                : SP('oc-th mono', castMonogram(cast.name)),
              SP('oc-name el', cast.name),
              SP('oc-tag', '人設'),
            ],
            () => void openMotionStudio({ editCastId: cast.id }),
            { t: `點擊編輯「${cast.name}」性格提示詞／聲線${cast.persona ? `（${cast.persona}）` : ''}` },
          ),
          B('!oc-x', ci('x', 'ci-12'), () => selectCanvasCast(cast.id), {
            al: `取消套用角色人設 ${cast.name}`,
            t: '移除角色人設（會保留已上傳造型圖）',
          }),
        ),
      )
    }
    if (!hasCompletedTake) {
      if (S.images.length > 0) {
        S.images.forEach((im, idx) => {
          const outfitLabel = cast
            ? OMNI.castLoadedImages
              ? idx === 0
                ? '預設造型'
                : `預設造型 ${idx + 1}`
              : S.images.length === 1
                ? '造型圖'
                : `造型 ${idx + 1}`
            : formatChipStem(im.name, S.images.length === 1 ? '參考圖' : `參考圖 ${idx + 1}`, 12)
          chips.push(
            D(
              { c: 'omni-chip outfit', d: { kind: 'image' } },
              B(
                '!oc-open',
                [
                  im.thumbUrl ? h('img', { src: im.thumbUrl, alt: '', c: 'oc-th' }) : ci('image', 'ci-14 oc-ic'),
                  SP('oc-name el', outfitLabel),
                ],
                () => openLB(idx),
                { t: im.name },
              ),
              idx === 0 && cast
                ? B(
                    '!oc-swap',
                    '換造型',
                    (e: MouseEvent) => {
                      e.stopPropagation()
                      openOutfitPicker(true)
                    },
                    { t: '換上今次新造型圖（自動取代 @Image1 並保留角色性格定調）' },
                  )
                : null,
              B('!oc-x', ci('x', 'ci-12'), () => removeRef(idx), { al: `移除 @Image${idx + 1}` }),
            ),
          )
        })
      } else if (cast) {
        chips.push(
          B(
            '!omni-chip upload-outfit',
            [ci('plus', 'ci-13'), SP(null, '上傳今次造型圖')],
            () => openOutfitPicker(false),
            { id: 'omniUploadOutfitBtn', t: '上傳本次拍攝嘅新造型圖作為 @Image1' },
          ),
        )
      }
    }
    if (!hasCompletedTake) {
      const isScriptOnly = plan.kind === 'motion_transfer' && OMNI.transferMode === 'script_only_i2v'
      S.videos.forEach((v, idx) => {
        const vRatio = v.w && v.h ? rFromSz(`${v.w}x${v.h}`) : null
        const vDur = Number.isFinite(v.duration) && (v.duration as number) > 0
          ? Math.round(v.duration as number)
          : null
        const vStatus = isScriptOnly ? '' : v.uploading ? '上傳中…' : (v.source === 'file_id' || (v.fileId && v.fileOrigin === S.baseUrl)) ? '已上傳' : v.source === 'file' ? '待上傳' : ''
        const vMeta = [vRatio || '', vDur ? `${vDur}s` : '', vStatus].filter(Boolean).join(' · ')
        const vName = isScriptOnly ? '劇本藍本' : formatChipStem(v.name, '動作影片', 12)
        chips.push(
          D(
            {
              c: isScriptOnly ? 'omni-chip script-src' : 'omni-chip vid',
              d: { kind: 'video', scriptOnly: String(isScriptOnly) },
            },
            B(
              '!oc-open',
              [
                v.thumbUrl
                  ? h('img', { src: v.thumbUrl, alt: '', c: 'oc-th' })
                  : ci(isScriptOnly ? 'sparkles' : 'film', 'ci-14 oc-ic'),
                SP('oc-name el', vName),
                vMeta ? SP('oc-meta mono', vMeta) : null,
              ],
              () => openVidLB(idx, 'video'),
              { t: isScriptOnly ? `${v.name}（純圖零污染模式：只作文字動作藍本，不送出 @Video1 像素）` : v.name },
            ),
            B('!oc-x', ci('x', 'ci-12'), () => {
              OMNI.visionPrompt = ''
              OMNI.visionDuration = null
              OMNI.visionMode = null
              OMNI.motionSummary = ''
              OMNI.promptManual = false
              removeVid(idx)
            }, { al: `移除 @Video${idx + 1}` }),
          ),
        )
      })
    }
    S.audios.forEach((a, idx) => {
      const cleanAud = prettyAudioLabel(a.name, a.duration, `音訊 ${idx + 1}`)
      chips.push(
        D(
          { c: 'omni-chip aud', d: { kind: 'audio' } },
          B('!oc-open', [ci('audio', 'ci-13 oc-ic'), SP('oc-name el', cleanAud)], () => openAudLB(idx), { t: a.name }),
          B('!oc-x', ci('x', 'ci-12'), () => removeAud(idx), { al: `移除 @Audio${idx + 1}` }),
        ),
      )
    })
    E.omniChips.hidden = !chips.length
    E.omniChips.replaceChildren(...chips)

    // Compact context label: strictly hidden in Drive Mode or when media chips already describe context
    const showCtxPill = !isDriveMode && !chips.length
    if (E.omniIntentPill) {
      E.omniIntentPill.hidden = !showCtxPill
      if (showCtxPill) {
        const isIdleScreening =
          hasCompletedTake
          && Boolean(active)
          && !E.omniInput.value.trim()
          && (plan.kind === 'image_to_video' || plan.kind === 'text_to_video')
        const ctxIcon: CinemaIconName = isIdleScreening || plan.kind === 'iterate_edit'
          ? 'film'
          : plan.kind === 'iterate_continue'
            ? 'skipForward'
            : plan.kind === 'direct_mux'
              ? 'audio'
              : 'sparkles'
        const ctxText = isIdleScreening && active
          ? '基於目前成片 · 可改鏡／續拍／換聲'
          : redact(stripLeadingSymbol(plan.summaryLabel))
        E.omniIntentPill.replaceChildren(ci(ctxIcon, 'ci-13'), SP('el', ctxText))
      }
    }

    // 3-mode transfer segmented control (visible ONLY in Drive Mode)
    const showTransferBar = isDriveMode
    if (E.omniTransferBar) {
      E.omniTransferBar.hidden = !showTransferBar
      if (showTransferBar) {
        ;(
          [
            [E.omniModeBodyBtn, 'body_camera_only'],
            [E.omniModeScriptBtn, 'script_only_i2v'],
            [E.omniModeFullBtn, 'full_performance'],
          ] as const
        ).forEach(([btn, mode]) => {
          if (!btn) return
          const onMode = OMNI.transferMode === mode
          btn.classList.toggle('active', onMode)
          btn.setAttribute('aria-checked', String(onMode))
        })
      }
    }

    // Independent floating Full Prompt Sheet (default collapsed; never nests inside .omni-box)
    const effPrompt = computeEffectiveOmniPrompt(plan)
    const hasPromptContent = Boolean(effPrompt.hasAutoPrompt || OMNI.promptManual)
    const showSysWrap =
      hasPromptContent
      && !OMNI.promptCollapsed
      && (!isViewingRunningTake || OMNI.promptManual)
    const promptSource: 'manual' | 'vision' | 'template' = OMNI.promptManual
      ? 'manual'
      : effPrompt.source === 'vision'
        ? 'vision'
        : 'template'

    E.directorOmnibox.dataset.mode = isDriveMode ? 'drive' : hasCompletedTake ? 'screen' : 'compose'
    E.directorOmnibox.dataset.promptOpen = String(showSysWrap)

    if (E.omniSysPromptWrap) {
      const wasHidden = E.omniSysPromptWrap.hidden
      E.omniSysPromptWrap.hidden = !showSysWrap
      E.omniSysPromptWrap.dataset.state = showSysWrap ? 'open' : 'collapsed'
      if (wasHidden !== !showSysWrap) schedLay()
      if (showSysWrap && wasHidden && E.omniSysPromptTa) {
        E.omniSysPromptTa.scrollTop = 0
      }
    }
    if (E.omniReAnalyzeBtn) {
      const hasLocalVid = Boolean(S.videos[0]?.source === 'file' && S.videos[0]?.file)
      E.omniReAnalyzeBtn.hidden = !(plan.kind === 'motion_transfer' && hasLocalVid)
      E.omniReAnalyzeBtn.disabled = OMNI.busy || OMNI.pipeBusy
      if (E.omniReAnalyzeTxt) {
        E.omniReAnalyzeTxt.textContent = OMNI.busy ? '分析中…' : 'AI 重寫'
      }
    }
    if (E.omniPromptToggleBtn) {
      const showToggle = hasPromptContent && (!isViewingRunningTake || OMNI.promptManual)
      E.omniPromptToggleBtn.hidden = !showToggle
      E.omniPromptToggleBtn.setAttribute('aria-expanded', String(showSysWrap))
      E.omniPromptToggleBtn.dataset.state = showSysWrap ? 'open' : 'collapsed'
      E.omniPromptToggleBtn.dataset.modified = String(OMNI.promptManual)
      if (E.omniPromptStatusDot) {
        E.omniPromptStatusDot.dataset.source = promptSource
      }
    }
    if (E.omniSysPromptTa && !OMNI.promptManual) {
      const nextVal = redact(effPrompt.prompt)
      if (E.omniSysPromptTa.value !== nextVal) {
        E.omniSysPromptTa.value = nextVal
        E.omniSysPromptTa.scrollTop = 0
      }
    }
    if (E.omniSysPromptBadge) {
      const badgeTxt = promptSource === 'manual'
        ? '已自訂'
        : promptSource === 'vision'
          ? 'AI 睇片'
          : '自動範本'
      E.omniSysPromptBadge.textContent = badgeTxt
      E.omniSysPromptBadge.dataset.source = promptSource
      E.omniSysPromptBadge.className = `omni-sheet-badge${
        promptSource === 'manual' ? ' manual' : promptSource === 'vision' ? ' vision' : ''
      }`
    }
    if (E.omniSysPromptResetBtn) {
      E.omniSysPromptResetBtn.disabled = !OMNI.promptManual
    }

    // Detect pasted HTTPS URL inside #omniInput
    const rawIn = E.omniInput.value.trim()
    const urlMatch = rawIn.match(/https:\/\/[^\s"'<>]+/i)
    const detectedUrl = urlMatch ? urlMatch[0] : ''
    const showUrlBar = Boolean(detectedUrl && detectedUrl !== OMNI.dismissedUrl && !OMNI.pipeBusy)
    E.omniUrlBar.hidden = !showUrlBar
    if (showUrlBar) {
      E.omniUrlText.replaceChildren(
        ci('link', 'ci-12'),
        SP('el', redact(`偵測到連結：${detectedUrl.slice(0, 52)}${detectedUrl.length > 52 ? '…' : ''}`)),
      )
    }

    // Adaptive placeholder (concise <=14 chars so it fits cleanly on 1 line at 390px mobile)
    if (plan.needsOutfitImage) {
      E.omniInput.placeholder = '請先上傳或拖入今次造型圖…'
    } else if (hasCompletedTake) {
      E.omniInput.placeholder = '改慢鏡、換場景、續拍或換聲…'
    } else if (S.videos.length > 0 && (cast || S.images.length > 0)) {
      E.omniInput.placeholder = '微調場景或聲音，或直接生成…'
    } else {
      E.omniInput.placeholder = '講一句你想拍乜，或拖入素材…'
    }
    rRailShotPanel()
  }

  const polishOmniPrompt = async (draftPrompt: string, requiredTags: string[]): Promise<string> => {
    if (!S.aiPolishOn || !hasGenieBrainReady()) return draftPrompt
    try {
      const model = E.genieModelSel?.value || S.genieModel
      const b = await postGenieChat(
        {
          model,
          messages: [
            { role: 'system', content: getOmniPolishSys() },
            {
              role: 'user',
              content: [
                `User brief instruction:\n${draftPrompt}`,
                requiredTags.length
                  ? `Required tags to preserve verbatim with ASCII spaces: ${requiredTags.join(', ')}`
                  : 'No reference tags required.',
              ].join('\n\n'),
            },
          ],
          response_format: OMNI_POLISH_SCHEMA,
        },
        'POST /chat/completions (omni-polish)',
        { returnModal: null },
      )
      const parsed = parseJsonTxt(b?.choices?.[0]?.message?.content)
      const out = String(parsed?.polished_prompt || '').trim()
      if (!out) return draftPrompt
      // Verify every required tag survived verbatim
      const allKept = requiredTags.every((tg) => out.toLowerCase().includes(tg.toLowerCase()))
      return allKept ? out.slice(0, MAX_LEN) : draftPrompt
    } catch {
      return draftPrompt
    }
  }

  const executeOmniIntent = async () => {
    if (OMNI.busy || OMNI.pipeBusy || S.submitting) return
    const rawText = E.omniInput.value.trim()

    // Bare HTTPS URL -> resolve directly into canvas
    if (/^https:\/\/\S+$/i.test(rawText)) {
      await resolveUrlIntoCanvas(rawText, 'video')
      return
    }

    const plan = getCurrentDirectorIntent()
    if (plan.needsOutfitImage) {
      const cast = getActiveCanvasCast()
      toast(`已套用角色人設「${cast?.name || '角色'}」，請先上傳今次造型圖作為 @Image1`, 'warn')
      openOutfitPicker(false)
      return
    }
    OMNI.busy = true
    rDirectorCanvas()

    try {
      if (plan.kind === 'direct_mux') {
        const t = actT()
        if (!t?.blob) {
          toast('目前未有已完成鏡頭可合音', 'warn')
          return
        }
        const cast = getActiveCanvasCast()
        const consumedStandalone = Boolean(S.audios[0]?.file)
        let audFile: File | null = S.audios[0]?.file || S.lastExtractedAudio?.file || null
        if (!audFile && cast?.voice) {
          audFile = dataUrlToFile(cast.voice.dataUrl, cast.voice.name, cast.voice.type || 'audio/wav')
        }
        if (!audFile) {
          OMNI.busy = false
          rDirectorCanvas()
          await openMuxForActiveTake()
          return
        }
        const res = await processor.muxAudioIntoVideo(t.origBlob || t.blob, audFile, {
          filename: `${t.jobId || `take-${p2(t.num)}`}.mp4`,
          audioFilename: audFile.name,
          mode: 'replace',
          offsetSec: 0,
          audioGain: 1,
          originalGain: 0,
          onLog: addLog,
        })
        if (!t.origBlob && t.blob) t.origBlob = t.blob
        const oldUrl = t.blobUrl
        t.blob = res.blob
        t.blobUrl = URL.createObjectURL(res.blob)
        if (oldUrl && oldUrl !== t.blobUrl && !isBlobInUse(oldUrl)) {
          try {
            URL.revokeObjectURL(oldUrl)
          } catch {}
        }
        if (consumedStandalone) {
          const oldA = S.audios.slice()
          S.audios = []
          oldA.forEach(maybeRevokeBlob)
          syncAllMedia()
        }
        E.omniInput.value = ''
        E.omniInput.style.height = ''
        rFilm()
        rStage()
        toast('🎵 無損合音完成（零 API 扣費，可隨時「↩ 還原 AI 原聲」）', 'ok')
        return
      }

      if (!authOk()) {
        return
      }

      if (plan.kind === 'motion_transfer') {
        const cast = getActiveCanvasCast()
        // Ensure first local video is muted motion-only if user dropped it raw before selecting cast
        const v0 = S.videos[0]
        if (v0 && v0.source === 'file' && v0.file && !v0.audioMuted) {
          OMNI.busy = false
          await runZeroModalMotionPipeline([v0.file], cast, { preserveUserSpec: true })
          if (!S.videos[0]?.audioMuted) return
          OMNI.busy = true
          rDirectorCanvas()
        }
        const curPlan = getCurrentDirectorIntent()
        const effRatio = curPlan.ratio || S.ratio
        const effDur = curPlan.duration || S.duration
        setRatio(effRatio)
        setDur(effDur)

        if (curPlan.useAutoMux && S.lastExtractedAudio) {
          S.audios = []
          S.pendingAutoMux = {
            file: S.lastExtractedAudio.file,
            name: S.lastExtractedAudio.name,
            duration: S.lastExtractedAudio.duration,
            mode: 'replace',
          }
        } else if (curPlan.audioMode === 'character_voice' && cast?.voice) {
          S.pendingAutoMux = null
          const af = dataUrlToFile(cast.voice.dataUrl, cast.voice.name, cast.voice.type || 'audio/wav')
          const audMeta = await probeAudioFile(af)
          const oldA = S.audios.slice()
          S.audios = [
            {
              id: ++audSeq,
              source: 'file',
              file: af,
              blobUrl: audMeta.blobUrl,
              ownsBlobUrl: true,
              name: af.name,
              size: af.size,
              type: af.type || cast.voice.type || 'audio/wav',
              fileId: '',
              fileOrigin: '',
              url: '',
              duration: audMeta.duration ?? cast.voice.duration,
              uploading: false,
            },
          ]
          oldA.forEach(maybeRevokeBlob)
        } else if (curPlan.audioMode === 'original_audio' && (S.audios[0] || S.lastExtractedAudio)) {
          S.pendingAutoMux = null
          if (!S.audios.length && S.lastExtractedAudio) {
            const af = S.lastExtractedAudio.file
            const audMeta = await probeAudioFile(af)
            S.audios = [
              {
                id: ++audSeq,
                source: 'file',
                file: af,
                blobUrl: audMeta.blobUrl,
                ownsBlobUrl: true,
                name: af.name,
                size: af.size,
                type: af.type || 'audio/wav',
                fileId: '',
                fileOrigin: '',
                url: '',
                duration: audMeta.duration ?? (S.lastExtractedAudio.duration || null),
                uploading: false,
              },
            ]
          }
        } else {
          S.pendingAutoMux = null
          const oldA = S.audios.slice()
          S.audios = []
          oldA.forEach(maybeRevokeBlob)
        }

        const omitVideos = Boolean(curPlan.omitReferenceVideo)
        const manualPrompt = OMNI.promptManual ? (E.omniSysPromptTa?.value || '').trim() : ''
        let finalPrompt = manualPrompt || computeEffectiveOmniPrompt(curPlan).prompt

        if (omitVideos) {
          finalPrompt = finalPrompt.replace(/\s*@Video\d+\b/gi, '').replace(/[ \t]{2,}/g, ' ').trim()
        }
        if (!manualPrompt) {
          if (S.audios.length === 0) {
            finalPrompt = finalPrompt.replace(/\s*@Audio\d+\b/gi, '').replace(/[ \t]{2,}/g, ' ').trim()
          }
          finalPrompt = finalPrompt.replace(/@Image(\d+)\b/gi, (m: string, nStr: string) => {
            const n = Number(nStr)
            return n >= 1 && n <= S.images.length ? m : '@Image1'
          })
        }

        S.prevVideo = null
        E.prompt.value = finalPrompt.slice(0, MAX_LEN)
        E.omniInput.value = ''
        E.omniInput.style.height = ''
        OMNI.promptManual = false
        OMNI.promptCollapsed = true
        syncAllMedia()
        onPrIn()
        selTake(null)
        OMNI.busy = false
        rDirectorCanvas()
        void startGen({ omitVideos })
        return
      }

      if (plan.kind === 'iterate_edit') {
        const t = actT()
        if (!t) return
        pushUndo('對話改鏡')
        const oldV = S.videos.slice()
        const oldP = S.prevVideo
        S.prevVideo = null
        if (t.jobId) {
          S.videos = [
            {
              id: ++vidSeq,
              source: 'video_id',
              videoId: t.jobId,
              fileId: '',
              fileOrigin: '',
              url: '',
              file: null,
              blobUrl: null,
              ownsBlobUrl: false,
              name: `鏡 ${p2(t.num)} · ${t.jobId}`,
              size: 0,
              type: 'video/mp4',
              w: t.actualW || getR(t.ratio).w,
              h: t.actualH || getR(t.ratio).h,
              duration: t.actualDur || t.duration,
              fps: 24,
              rotated: false,
              rotDeg: 0,
              hasAudio: true,
              audioIncomplete: false,
              audioDur: t.actualDur || t.duration,
              audioLeadGap: 0,
              audioTailGap: 0,
              thumbUrl: t.posterUrl,
              uploading: false,
            },
          ]
        } else if (t.origBlob || t.blob) {
          const srcBlob = t.origBlob || t.blob!
          const f = new File([srcBlob], `take-${p2(t.num)}.mp4`, { type: 'video/mp4' })
          const probed = await probeVideoFile(f)
          S.videos = [
            {
              id: ++vidSeq,
              source: 'file',
              file: f,
              blobUrl: probed.blobUrl,
              ownsBlobUrl: true,
              name: f.name,
              size: f.size,
              type: 'video/mp4',
              videoId: '',
              fileId: '',
              fileOrigin: '',
              url: '',
              w: probed.w,
              h: probed.h,
              duration: probed.duration,
              fps: probed.fps,
              isVfr: probed.isVfr ?? null,
              videoCodec: probed.videoCodec ?? null,
              videoStartGap: probed.videoStartGap ?? null,
              rotated: probed.rotated,
              rotDeg: probed.rotDeg,
              hasAudio: probed.hasAudio,
              audioIncomplete: probed.audioIncomplete,
              audioDur: probed.audioDur,
              audioLeadGap: probed.audioLeadGap,
              audioTailGap: probed.audioTailGap,
              thumbUrl: probed.thumbUrl,
              uploading: false,
            },
          ]
        }
        oldV.forEach(maybeRevokeBlob)
        if (oldP) maybeRevokeBlob(oldP)

        const dropBgm = /(?:唔要原片|不要原片|純環境|靜音|no\s*bgm|\bmute\b)/i.test(rawText)
        if (!dropBgm && t.autoMuxAudio) {
          S.pendingAutoMux = { ...t.autoMuxAudio }
        } else if (dropBgm) {
          S.pendingAutoMux = null
        }

        if (plan.ratio) setRatio(plan.ratio)
        if (plan.duration) setDur(plan.duration)
        const manualEditPrompt = OMNI.promptManual ? (E.omniSysPromptTa?.value || '').trim() : ''
        let iterPrompt =
          manualEditPrompt
          || buildIterationPrompt('iterate_edit', rawText, {
            imageCount: S.images.length,
            hasAudio: S.audios.length > 0,
          })
        if (!manualEditPrompt && plan.shouldAiPolish) {
          const reqTags = ['@Video1', ...S.images.map((_, i) => `@Image${i + 1}`), ...(S.audios.length ? ['@Audio1'] : [])]
          iterPrompt = await polishOmniPrompt(iterPrompt, reqTags)
        }
        E.prompt.value = iterPrompt.slice(0, MAX_LEN)
        E.omniInput.value = ''
        E.omniInput.style.height = ''
        OMNI.promptManual = false
        OMNI.promptCollapsed = true
        syncAllMedia()
        onPrIn()
        selTake(null)
        OMNI.busy = false
        rDirectorCanvas()
        void startGen()
        return
      }

      if (plan.kind === 'iterate_continue') {
        const t = actT()
        if (!t) return
        pushUndo('對話續拍')
        const oldV = S.videos.slice()
        const oldP = S.prevVideo
        S.videos = []
        S.pendingAutoMux = null
        if (t.jobId) {
          S.prevVideo = {
            id: ++vidSeq,
            source: 'video_id',
            videoId: t.jobId,
            fileId: '',
            fileOrigin: '',
            url: '',
            file: null,
            blobUrl: null,
            ownsBlobUrl: false,
            name: `鏡 ${p2(t.num)} · ${t.jobId}`,
            size: 0,
            type: 'video/mp4',
            w: t.actualW || getR(t.ratio).w,
            h: t.actualH || getR(t.ratio).h,
            duration: t.actualDur || t.duration,
            fps: 24,
            rotated: false,
            rotDeg: 0,
            hasAudio: true,
            audioIncomplete: false,
            audioDur: t.actualDur || t.duration,
            audioLeadGap: 0,
            audioTailGap: 0,
            thumbUrl: t.posterUrl,
            uploading: false,
          }
        } else if (t.blob) {
          const f = new File([t.blob], `take-${p2(t.num)}.mp4`, { type: 'video/mp4' })
          const probed = await probeVideoFile(f)
          S.prevVideo = {
            id: ++vidSeq,
            source: 'file',
            file: f,
            blobUrl: probed.blobUrl,
            ownsBlobUrl: true,
            name: f.name,
            size: f.size,
            type: 'video/mp4',
            videoId: '',
            fileId: '',
            fileOrigin: '',
            url: '',
            w: probed.w,
            h: probed.h,
            duration: probed.duration,
            fps: probed.fps,
            isVfr: probed.isVfr ?? null,
            videoCodec: probed.videoCodec ?? null,
            videoStartGap: probed.videoStartGap ?? null,
            rotated: probed.rotated,
            rotDeg: probed.rotDeg,
            hasAudio: probed.hasAudio,
            audioIncomplete: probed.audioIncomplete,
            audioDur: probed.audioDur,
            audioLeadGap: probed.audioLeadGap,
            audioTailGap: probed.audioTailGap,
            thumbUrl: probed.thumbUrl,
            uploading: false,
          }
        }
        oldV.forEach(maybeRevokeBlob)
        if (oldP) maybeRevokeBlob(oldP)

        if (plan.ratio) setRatio(plan.ratio)
        if (plan.duration) setDur(plan.duration)
        const manualContPrompt = OMNI.promptManual ? (E.omniSysPromptTa?.value || '').trim() : ''
        let contPrompt =
          manualContPrompt
          || buildIterationPrompt('iterate_continue', rawText, {
            imageCount: S.images.length,
            hasAudio: S.audios.length > 0,
          })
        if (!manualContPrompt && plan.shouldAiPolish) {
          const reqTags = ['the previous video', ...S.images.map((_, i) => `@Image${i + 1}`), ...(S.audios.length ? ['@Audio1'] : [])]
          contPrompt = await polishOmniPrompt(contPrompt, reqTags)
        }
        E.prompt.value = contPrompt.slice(0, MAX_LEN)
        E.omniInput.value = ''
        E.omniInput.style.height = ''
        OMNI.promptManual = false
        OMNI.promptCollapsed = true
        syncAllMedia()
        onPrIn()
        selTake(null)
        OMNI.busy = false
        rDirectorCanvas()
        void startGen()
        return
      }

      // image_to_video / text_to_video
      const manualDirectPrompt = OMNI.promptManual ? (E.omniSysPromptTa?.value || '').trim() : ''
      let finalPrompt = manualDirectPrompt || computeEffectiveOmniPrompt(plan).prompt || E.prompt.value.trim()
      if (!finalPrompt) {
        toast('請輸入一句你想拍嘅畫面描述，或拖入素材開始', 'warn')
        E.omniInput.focus()
        return
      }
      if (!manualDirectPrompt && plan.shouldAiPolish) {
        const reqTags = [
          ...S.images.slice(0, 3).map((_, i) => `@Image${i + 1}`),
          ...(S.videos.length ? ['@Video1'] : []),
          ...(S.audios.length ? ['@Audio1'] : []),
        ]
        finalPrompt = await polishOmniPrompt(finalPrompt, reqTags)
      }
      if (plan.ratio) setRatio(plan.ratio)
      if (plan.duration) setDur(plan.duration)
      E.prompt.value = finalPrompt.slice(0, MAX_LEN)
      E.omniInput.value = ''
      E.omniInput.style.height = ''
      OMNI.promptManual = false
      OMNI.promptCollapsed = true
      onPrIn()
      selTake(null)
      OMNI.busy = false
      rDirectorCanvas()
      void startGen()
    } catch (e: any) {
      toast(`執行失敗：${e?.message || e}`, 'err')
    } finally {
      OMNI.busy = false
      rDirectorCanvas()
    }
  }

  const probeGenieModels = async () => {
    setGStat('偵測模型中（GET /v1/models，零費用）…')
    E.genieProbeBtn.disabled = true
    try {
      const { res: r, v } = await genieApi('/models')
      const b = await rJson(r)
      addLog(r.ok ? 'ok' : 'err', `${hTag(v)}GET /models → HTTP ${r.status}`, {
        count: Array.isArray(b?.data) ? b.data.length : 0,
      })
      if (!r.ok) throw new Error(fmtErr(r.status, b))
      const ids: string[] = (Array.isArray(b?.data) ? b.data : [])
        .map((m: any) => String(m.id || m.name || ''))
        .filter(Boolean)
      const vid = ids.filter((x) => /video/i.test(x))
      const img = ids.filter((x) => /image/i.test(x))
      const chat = ids.filter((x) => !/video|image/i.test(x))
      if (img.length) S.genieImgModel = img[0]!
      if (chat.length) {
        const cur = E.genieModelSel.value
        const opts = [...new Set(['muse-ember-1.1', 'muse-spark-1.3', ...chat])].filter(
          (x) => chat.includes(x) || !chat.length,
        )
        E.genieModelSel.replaceChildren(...opts.map((m) => opt(m, m, m === cur)))
        S.genieModel = E.genieModelSel.value = opts.includes(cur) ? cur : opts[0]!
      }
      setGStat(
        `共 ${ids.length} 模型｜影片 ${vid.length}｜生圖 ${img.length}（${S.genieImgModel}）｜推理 ${chat.length}（${S.genieModel}）`,
        vid.length && img.length && chat.length ? 'ok' : chat.length ? 'warn' : 'err',
      )
    } catch (e: any) {
      setGStat(`偵測失敗：${e?.message || e}`, 'err')
    } finally {
      E.genieProbeBtn.disabled = false
    }
  }

  const runGenieBrain = async () => {
    if (S.genieBusy) return
    const idea = E.genieIdea.value.trim()
    const facts = E.genieFacts.value.trim().slice(0, 8000)
    const hasAnyMedia = S.images.length || S.videos.length || S.audios.length || S.prevVideo
    if (!idea && !facts && !hasAnyMedia) {
      setGStat('請先輸入一句模糊感覺、硬事實小卡，或加入圖片／影片／音訊／續拍素材。', 'warn')
      return
    }
    const tasteSum = S.taste.picks
      .slice(0, 6)
      .map((x) => `${x.kind}:${x.ratio}/${x.duration}s ${x.title}`)
      .join(' | ')
    const mediaLines = [
      `Current ref images: ${S.images.length}`,
      S.videos.length
        ? `Reference videos (@Video1..@Video${S.videos.length}): ${S.videos
            .map((v, i) => `@Video${i + 1}=${v.name} (${fmtVidSpec(v)})`)
            .join('; ')}`
        : '',
      S.audios.length
        ? `Reference audios (@Audio1..@Audio${S.audios.length}): ${S.audios
            .map((a, i) => `@Audio${i + 1}=${a.name}`)
            .join('; ')}`
        : '',
      S.prevVideo
        ? `previous_video is SET (${S.prevVideo.name}); refer to it as "the previous video" and describe only what happens next.`
        : '',
    ]
      .filter(Boolean)
      .join('\n')
    const uParts: any[] = [
      {
        type: 'text',
        text: `User fuzzy idea: ${idea || '(infer purely from attached reference media)'}\nHard facts card (optional): ${
          facts || '(none)'
        }\n${mediaLines}\nRecent local taste picks (avoid blindly repeating): ${
          tasteSum || '(none)'
        }\nReturn 3 proposals: 2 aligned + 1 wildcard.`,
      },
    ]
    const refs = S.images.slice(0, 4)
    refs.forEach((im) => uParts.push({ type: 'image_url', image_url: { url: im.thumbUrl || im.dataUrl } }))
    const model = E.genieModelSel.value || S.genieModel
    S.genieModel = model
    const body = {
      model,
      messages: [
        { role: 'system', content: G_SYS },
        { role: 'user', content: uParts },
      ],
      response_format: G_DIR_SCHEMA,
    }
    addLog('req', `POST /chat/completions（${model} · ${refs.length} 張參考圖）`, {
      model,
      refs: refs.length,
      ideaLen: idea.length,
      factsLen: facts.length,
      schema: 'genie_directions',
    })
    S.genieBusy = true
    E.genieBrainBtn.disabled = true
    setGStat(`讀心推理中（${model}）…`)
    try {
      const b = await postGenieChat(body, 'POST /chat/completions')
      const parsed = parseJsonTxt(b?.choices?.[0]?.message?.content)
      const props = Array.isArray(parsed?.proposals) ? parsed.proposals.slice(0, 3) : []
      if (!props.length) throw new Error('模型未回傳提案陣列')
      S.genieProps = props.map((p: any, i: number) => ({
        kind: i === 2 ? 'wildcard' : p.kind === 'wildcard' ? 'wildcard' : 'aligned',
        title: String(p.title || `方向 ${i + 1}`),
        rationale: String(p.rationale || ''),
        ratio: getR(p.ratio).ratio,
        duration: Math.min(30, Math.max(4, parseInt(p.duration, 10) || 10)),
        shot_prompt: String(p.shot_prompt || ''),
        keyframe_prompt: String(p.keyframe_prompt || ''),
        sound_note: String(p.sound_note || ''),
        kfDU: null,
        kfMime: '',
        kfSz: 0,
        kfStat: '',
      }))
      S.genieSel = 0
      rGenieCards()
      setGStat('已生成 3 個方向（2 穩陣 + 1 叛逆野卡）。可先生首幀（~$0.01/張）肉眼揀選，或直接採用入台。', 'ok')
    } catch (e: any) {
      setGStat(`讀心失敗：${e?.message || e}`, 'err')
    } finally {
      S.genieBusy = false
      E.genieBrainBtn.disabled = false
    }
  }

  const directGenieKf = () => {
    if (S.genieBusy) return
    const idea = E.genieIdea.value.trim()
    const facts = E.genieFacts.value.trim().slice(0, 8000)
    if (!idea && !facts) {
      setGStat('免推理直生首幀需要至少輸入一句畫面描述。', 'warn')
      return
    }
    S.genieProps = [
      {
        kind: 'aligned',
        title: '直出首幀預覽',
        rationale: '跳過 chat/completions，直呼 muse-image-2.0（~$0.01）',
        ratio: S.ratio,
        duration: S.duration,
        shot_prompt: idea || facts,
        keyframe_prompt: idea || facts,
        sound_note: '',
        kfDU: null,
        kfMime: '',
        kfSz: 0,
        kfStat: '',
      },
    ]
    S.genieSel = 0
    rGenieCards()
    genGenieKf([0])
  }

  const genGenieKf = async (idxs: number[], confirmed?: boolean) => {
    if (!idxs.length || S.genieBusy) return
    const bv = authOk()
    if (!bv) return
    if (!confirmed) {
      const prevFoc = retFoc
      const ok = await askConfirm(
        '生成關鍵幀首幀',
        `將呼叫 ${idxs.length} 次 POST /images/generations（${S.genieImgModel}，約 $${(idxs.length * 0.01).toFixed(2)} USD）。確定繼續？`,
        `生成 ${idxs.length} 張`,
      )
      openDlg(E.genieModal, E.genieGenAllImgsBtn)
      retFoc = prevFoc
      if (!ok) return
    }
    S.genieBusy = true
    E.genieGenAllImgsBtn.disabled = true
    setGStat(`生成首幀關鍵幀中（${idxs.length} 張 · ${S.genieImgModel}）…`)
    await Promise.all(
      idxs.map(async (i) => {
        const p = S.genieProps[i]
        if (!p) return
        const ro = getR(p.ratio)
        p.kfStat = '生圖中…'
        rGenieCards()
        try {
          const body = {
            model: S.genieImgModel,
            prompt: p.keyframe_prompt || p.shot_prompt,
            size: `${ro.w}x${ro.h}`,
            n: 1,
            response_format: 'b64_json',
          }
          let r = await api('/images/generations', { method: 'POST', body })
          let b = await rJson(r)
          const gTok = (E.genieKeyInput.value.trim() || S.genieToken.trim())
          const customGB = E.genieBaseInput.value.trim() || S.genieBase.trim()
          const gbv = customGB ? validateBaseUrl(customGB) : null
          const genieTargetMatches =
            !customGB
            || (!!gbv?.ok
              && (gbv.url === bv.url
                || (gbv.isOfficial && bv.isBuiltinProxy)
                || (gbv.isBuiltinProxy && bv.isOfficial)))
          const hostTrustedForGenie = bv.isBuiltinProxy || bv.isOfficial || S.ack
          if (
            !r.ok
            && r.status === 403
            && b?.error?.code === 'client_attestation_denied'
            && gTok
            && gTok !== S.token.trim()
            && genieTargetMatches
            && hostTrustedForGenie
          ) {
            addLog('poll', `${hTag(bv)}POST /images/generations 遇 Muse Code 訂閱限制，自動改用神燈 PAYG Key 重試`)
            r = await api('/images/generations', { method: 'POST', body, token: gTok, skipAuthSync: true })
            b = await rJson(r)
          }
          const b64 = String(b?.data?.[0]?.b64_json || '')
          addLog(r.ok ? 'ok' : 'err', `${hTag(bv)}POST /images/generations (${ro.w}×${ro.h}) → HTTP ${r.status}`, {
            model: S.genieImgModel,
            b64Len: b64.length,
            error: b?.error,
          })
          if (!r.ok) throw new Error(fmtErr(r.status, b))
          if (!b64) throw new Error('回應缺少 b64_json')
          const mime = sniffMime(b64)
          p.kfDU = `data:${mime};base64,${b64}`
          p.kfMime = mime
          p.kfSz = Math.floor(b64.length * 0.75)
          p.kfStat = '就緒'
        } catch (e: any) {
          p.kfStat = `失敗：${redact(e?.message || e)}`
        }
        rGenieCards()
      }),
    )
    S.genieBusy = false
    E.genieGenAllImgsBtn.disabled = false
    setGStat('首幀生成完成，點選心水方向並「採用入台」。', 'ok')
  }

  const patchGenieSel = async () => {
    const p = S.genieProps[S.genieSel]
    const note = E.geniePatchInput.value.trim()
    if (!p || !note || S.genieBusy) return
    const body = {
      model: E.genieModelSel.value || S.genieModel,
      messages: [
        {
          role: 'system',
          content:
            "You patch a single muse-video-2.0 director proposal JSON. Modify ONLY fields relevant to the user's tweak; preserve unchanged elements. Return ONLY valid JSON matching the schema, positive phrasing only (no 避免/不要/avoid/do not).",
        },
        {
          role: 'user',
          content: `Current proposal JSON:\n${JSON.stringify({
            rationale: p.rationale,
            ratio: p.ratio,
            duration: p.duration,
            shot_prompt: p.shot_prompt,
            keyframe_prompt: p.keyframe_prompt,
            sound_note: p.sound_note,
          })}\nUser tweak: ${note}`,
        },
      ],
      response_format: G_PATCH_SCHEMA,
    }
    S.genieBusy = true
    E.geniePatchBtn.disabled = true
    setGStat(`局部微調方向 ${['A', 'B', 'C'][S.genieSel]} 中…`)
    try {
      const b = await postGenieChat(body, 'POST /chat/completions (patch)')
      const np = parseJsonTxt(b?.choices?.[0]?.message?.content)
      Object.assign(p, {
        rationale: String(np.rationale || p.rationale),
        ratio: getR(np.ratio || p.ratio).ratio,
        duration: Math.min(30, Math.max(4, parseInt(np.duration, 10) || p.duration)),
        shot_prompt: String(np.shot_prompt || p.shot_prompt),
        keyframe_prompt: String(np.keyframe_prompt || p.keyframe_prompt),
        sound_note: String(np.sound_note || p.sound_note),
      })
      E.geniePatchInput.value = ''
      rGenieCards()
      setGStat(`已局部微調方向 ${['A', 'B', 'C'][S.genieSel]}，可按「採用入台」。`, 'ok')
    } catch (e: any) {
      setGStat(`微調失敗：${e?.message || e}`, 'err')
    } finally {
      S.genieBusy = false
      E.geniePatchBtn.disabled = false
    }
  }

  const applyGenieProp = async (i: number) => {
    const p = S.genieProps[i]
    if (!p) return
    pushUndo(`套用神燈「${p.title}」`)
    let shot = String(p.shot_prompt || '').slice(0, MAX_LEN)
    if (p.kfDU) {
      if (S.images.length >= MAX_IMG || totB() + p.kfSz > MAX_TOT_B) {
        toast('參考圖已滿或超過 120 MB，僅套用劇本與規格', 'warn')
      } else {
        const ext = p.kfMime.split('/')[1] || 'webp'
        const m = await mkThumb(p.kfDU)
        S.images.push({
          id: ++imgSeq,
          name: `genie-${['A', 'B', 'C'][i]}.${ext}`,
          type: p.kfMime,
          size: p.kfSz,
          dataUrl: p.kfDU,
          ...m,
        })
        const tag = `@Image${S.images.length}`
        if (!shot.includes(tag)) shot = `以 ${tag} 為首幀起始畫面。${shot}`.slice(0, MAX_LEN)
      }
    }
    E.prompt.value = shot
    setRatio(p.ratio)
    setDur(p.duration)
    syncRef()
    onPrIn()
    S.taste.picks = [
      { ts: Date.now(), kind: p.kind, title: p.title, ratio: p.ratio, duration: p.duration },
      ...S.taste.picks,
    ].slice(0, 12)
    ls.s(K.taste, JSON.stringify(S.taste))
    uGenieTaste()
    closeDlg(E.genieModal)
    toast(`已採用神燈「${p.title}」（按「開拍生成影片」先會扣算圖額度）`, 'ok', {
      actionLabel: '復原',
      onAction: restoreUndo,
    })
  }

  function rGenieCards() {
    const has = S.genieProps.length > 0
    E.genieGenAllImgsBtn.hidden = !has
    E.geniePatchRow.hidden = !has
    E.genieCards.replaceChildren(
      ...(has
        ? S.genieProps.map((p, i) =>
            D(
              {
                c: `gnc${S.genieSel === i ? ' sel' : ''}${p.kind === 'wildcard' ? ' wc' : ''}`,
                onclick: () => {
                  S.genieSel = i
                  qa('.gnc', E.genieCards).forEach((el, k) => el.classList.toggle('sel', k === i))
                },
              },
              D(
                'f fa fb g6',
                SP(
                  `gbd${p.kind === 'wildcard' ? ' wc' : ''}`,
                  p.kind === 'wildcard' ? `⚡ 野卡 ${['A', 'B', 'C'][i]}` : `穩陣 ${['A', 'B', 'C'][i]}`,
                ),
                SP('fm i3', `${p.ratio} · ${p.duration}s`),
              ),
              h('strong', 's12', p.title),
              SP('s11 i2', p.rationale),
              D(
                'gnp f fa fj',
                p.kfDU ? h('img', { src: p.kfDU, alt: p.title }) : SP('fm i3 tac', p.kfStat || '尚未生首幀（~$0.01）'),
              ),
              h('p', 'gnt', p.shot_prompt),
              D(
                'f g6 fw',
                B('bxs', p.kfDU ? '重生首幀 (~$0.01)' : '生首幀 (~$0.01)', (e: MouseEvent) => {
                  e.stopPropagation()
                  genGenieKf([i])
                }),
                B('bxs ba', '採用入台', (e: MouseEvent) => {
                  e.stopPropagation()
                  applyGenieProp(i)
                }),
              ),
            ),
          )
        : [
            D(
              { c: 'lem tac r2 b1 i2 f fc fa g8', s: { gridColumn: '1/-1', padding: '22px 14px' } },
              h('strong', null, '未產生導演提案'),
              SP(null, '講一句感覺或直接讀取參考圖，一次睇齊 2 穩陣 + 1 叛逆野卡方向（正向 50–90 字鏡頭單，零負向詞地雷）。'),
            ),
          ]),
    )
  }

  const mkCompareSlotCard = (
    slotKey: CompareSlotKey,
    roleCls: string,
    roleCode: string,
    title: string,
    required: boolean,
  ) => {
    const ids = CMP_SLOT_IDS[slotKey]
    const paneCls = slotKey === 'ref' ? 'pane-a' : slotKey === 'genA' ? 'pane-b' : 'pane-c'
    const muteId = `cmpMute${slotKey === 'ref' ? 'Ref' : slotKey === 'genA' ? 'GenA' : 'GenB'}`
    return D(
      {
        id: ids.card,
        c: `stage-cmp-pane ${paneCls} cmp-slot ${roleCls} f fc`,
        hidden: slotKey === 'genB',
        ondragover: (e: DragEvent) => {
          if (![...(e.dataTransfer?.types || [])].includes('Files')) return
          e.preventDefault()
          E[ids.card]?.classList.add('do')
        },
        ondragleave: (e: DragEvent) => {
          if (!E[ids.card]?.contains(e.relatedTarget as Node | null)) {
            E[ids.card]?.classList.remove('do')
          }
        },
        ondrop: (e: DragEvent) => {
          if (![...(e.dataTransfer?.types || [])].includes('Files')) return
          e.preventDefault()
          E[ids.card]?.classList.remove('do')
          pickCompareSlotFile(slotKey, e.dataTransfer?.files?.[0])
        },
      },
      D(
        'stage-cmp-pane-hd f fa fb g6 fs0',
        D('f fa g6 m0', SP(`stage-cmp-badge cmp-role ${roleCls}`, roleCode)),
        D(
          'stage-cmp-pane-ctrls f fa g4 f1 m0',
          L(ids.sel, `${title}來源`),
          h('select', {
            id: ids.sel,
            c: 'fld f1 m0',
            onchange: (e: Event) => {
              const val = (e.target as HTMLSelectElement).value
              if (!val) {
                revokeCompareSlot(slotKey, true)
                rCompareUI()
                return
              }
              if (val === 'custom') return
              const match = getCompareSourceOptions().find((o) => o.key === val)
              if (match) {
                setCompareSlotBlob(slotKey, {
                  sourceKey: match.key,
                  blob: match.blob,
                  label: match.label,
                  filename: match.filename,
                  posterUrl: match.posterUrl,
                  w: match.w,
                  h: match.h,
                  duration: match.duration,
                })
              }
            },
          }),
          B('bxs', '選檔', () => E[ids.file]?.click(), { id: ids.pick, t: `由本機選取 ${title}` }),
          B(
            'bxs bg',
            '清除',
            () => {
              revokeCompareSlot(slotKey, true)
              rCompareUI()
            },
            { id: ids.clear, hidden: true, al: `清除 ${title}` },
          ),
          h('input', {
            id: ids.file,
            type: 'file',
            accept: 'video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm,.mkv',
            hidden: true,
            onchange: (e: Event) => {
              const inp = e.target as HTMLInputElement
              pickCompareSlotFile(slotKey, inp.files?.[0])
              inp.value = ''
            },
          }),
        ),
      ),
      D(
        { id: `cmpPrev${slotKey === 'ref' ? 'Ref' : slotKey === 'genA' ? 'GenA' : 'GenB'}`, c: 'stage-cmp-media f1 mh0 f fa fj rel ov' },
        h('video', {
          id: ids.vid,
          c: 'stage-cmp-vid',
          muted: true,
          playsInline: true,
          preload: 'auto',
          hidden: true,
          onclick: () => toggleCompareSyncPlay(),
          onloadedmetadata: (e: Event) => {
            const v = e.currentTarget as HTMLVideoElement
            const cur = CMP.slots[slotKey]
            if (!cur.blob) return
            let changed = false
            if (!cur.w && v.videoWidth) {
              cur.w = v.videoWidth
              changed = true
            }
            if (!cur.h && v.videoHeight) {
              cur.h = v.videoHeight
              changed = true
            }
            if (cur.duration == null && Number.isFinite(v.duration) && v.duration > 0) {
              cur.duration = v.duration
              changed = true
            }
            if (changed) {
              rCompareUI()
            } else {
              syncCompareTimecode()
            }
          },
          onloadeddata: () => syncCompareTimecode(),
          onseeked: () => syncCompareTimecode(),
          onended: () => {
            const vids = getActiveCompareVideos()
            if (vids.every((v) => v.paused || v.ended)) {
              stopCompareSyncLoop()
              syncCompareTimecode()
            }
          },
        }),
        SP({ id: ids.empty, c: 's11 i3 tac' }, required ? '拖放 MP4 / MOV 或由上方揀選片段' : '選填：拖放或揀選第 3 段對比'),
      ),
      D(
        'stage-cmp-pane-ft f fa fb g6 fs0',
        SP({ id: ids.meta, c: 's11 i2 nw ov f1 m0', s: { textOverflow: 'ellipsis' } }, ''),
        B(
          'bxs bg stage-cmp-mute',
          [ci('volumeOff', 'ci-12'), SP(null, '靜音')],
          () => toggleCompareSlotMute(slotKey),
          { id: muteId, ap: 'false', t: `切換 ${title} 音訊輸出` },
        ),
      ),
    )
  }

  // Build full DOM tree
  const root = D(
    { id: 'appRoot', c: 'app f fc b0' },
    h(
      'header',
      'top f fa g12 b1 fs0',
      D(
        'brd f fa g8 m0',
        SP({ id: 'globalLed', c: 'led', ah: 'true' }),
        SP('brn nw', 'MUSE 2.0'),
        SP('brs pro-only fm i3 bd b0 r1 nw', '720P · 有聲'),
      ),
      D(
        { c: 'top-acts f fa g6 m0', s: { justifyContent: 'flex-end' } },
        B('bsm mt-topbtn nw pro-only', [ci('zap', 'ci-13'), SP(null, '角色驅動')], () => void openMotionStudio(), {
          id: 'motionTopBtn',
          t: '開啟自家角色庫＋一鍵角色驅動工作室',
          'aria-haspopup': 'dialog',
        }),
        B('bsm pro-toggle nw', [SP(null, 'Pro'), ci('chevronDown', 'ci-12')], () => setProMode(!S.proMode), {
          id: 'proModeBtn',
          ap: 'false',
          t: '展開／收起 Pro 專業控制台（四分頁素材塢、SMPTE 構圖線與逐格剪輯）',
        }),
        B(
          '!ap b2 bd2 if fa g6 nw',
          [
            SP({ id: 'authLed', c: 'led', ah: 'true' }),
            SP({ id: 'authText', c: 'atf' }, '設定 API Key'),
            SP({ id: 'authTextShort', c: 'ats' }, 'Key'),
          ],
          openAuth,
          { id: 'authBtn', t: '設定 API Key 同連線位址', 'aria-haspopup': 'dialog' },
        ),
        B('bg bi tip-down', SP('mono bold', '?'), () => openMcpGuide(false), {
          id: 'shortcutsBtn',
          d: { tip: '鍵盤快捷鍵與 MCP 指南 (?)' },
          al: '鍵盤快捷鍵與 MCP Agent 接入指南',
          'aria-haspopup': 'dialog',
        }),
        B(
          'bg bsm rel',
          [I('term'), SP('blh', '日誌'), SP({ id: 'consoleErrDot', c: 'edt abs', hidden: true })],
          () => (E.consoleBackdrop.hidden ? openConsole() : closeDlg(E.consoleBackdrop)),
          {
            id: 'consoleBtn',
            t: '開關 API 請求日誌',
            al: 'API 請求日誌',
            'aria-expanded': 'false',
            'aria-controls': 'consoleBackdrop',
          },
        ),
      ),
    ),
    h(
      'main',
      { id: 'viewStudio', c: 'vs f1 f fc mh0' },
      h(
        'section',
        { c: 'sc f fc m0 mh0', al: '影片監看舞台' },
        D(
          'shd f fa fb g8 b0 fs0',
          D(
            'f fa g8 m0 ov',
            B(
              'bsm bg rail-tog dir-only tip-down',
              [I('panelL'), SP('rail-tog-lbl', '分鏡'), SP({ id: 'leftRailTogBadge', c: 'rail-cnt fm', hidden: true }, '0')],
              () => toggleLeftRail(),
              {
                id: 'leftRailToggleBtn',
                'aria-expanded': 'true',
                'aria-controls': 'filmstripDock',
                d: { tip: '收合／展開分鏡欄 ([)' },
                al: '收合或展開分鏡鏡頭欄',
              },
            ),
            SP(
              { id: 'tallyChip', c: 'tly stby if fa g6 r1 bd b2 i2 fs0 fm', role: 'status', 'aria-live': 'polite' },
              SP({ id: 'tallyLed', c: 'led', ah: 'true' }),
              SP({ id: 'tallyText' }, '待命'),
            ),
            SP({ id: 'hudTelemetry', c: 'htl fm i2 el' }),
            SP({ id: 'hudMismatchWarn', c: 'hw fm r1 fs0', hidden: true }),
          ),
          D(
            'hdr f fa g4 fs0',
            D(
              'pro-only f fa g4',
              gBtn('guideThirdsBtn', 'thirds', '三分線', '三分構圖線'),
              gBtn('guideSafeBtn', 'safe', '安全框', '標題安全框'),
              gBtn('guideSocialBtn', 'social', '短片區', '9:16 短片介面遮擋區'),
              gBtn('guideCrossBtn', 'cross', '準星', '正方十字準星'),
              B(
                '!ht r1 bd0 nw',
                '環境光',
                () => {
                  S.ambient = !S.ambient
                  savePrefs()
                  syncG()
                  S.ambient && !E.playerVideo.paused ? startAmb() : clearAmb()
                },
                { id: 'ambientBtn', ap: 'false', t: '中性 D65 環境微光（預設關閉）' },
              ),
            ),
            B('bsm bg', '返回構圖', () => selTake(null), { id: 'backToStandbyBtn', hidden: true }),
            B(
              'bsm bg rail-tog dir-only tip-down',
              [SP('rail-tog-lbl', '角色'), SP({ id: 'rightRailTogBadge', c: 'rail-cnt fm', hidden: true }, '0'), I('panelR')],
              () => toggleRightRail(),
              {
                id: 'rightRailToggleBtn',
                'aria-expanded': 'true',
                'aria-controls': 'rightRail',
                d: { tip: '收合／展開角色欄 (])' },
                al: '收合或展開角色與工作室欄',
              },
            ),
          ),
        ),
        D(
          { id: 'studioBody', c: 'studio-body f1 f m0 mh0 rel' },
          D({ id: 'railBackdrop', c: 'rail-bdp dir-only', hidden: true, onclick: closeNarrowRails }),
          h(
            'aside',
            {
              id: 'filmstripDock',
              c: 'fdk rail rail-left b0 f fc fs0',
              al: '片場膠卷',
              ondragover: (e: DragEvent) => {
                if (![...(e.dataTransfer?.types || [])].includes('Files')) return
                e.preventDefault()
                E.filmstripDock?.classList.add('do')
              },
              ondragleave: (e: DragEvent) => {
                if (!E.filmstripDock?.contains(e.relatedTarget as Node | null)) {
                  E.filmstripDock?.classList.remove('do')
                }
              },
              ondrop: (e: DragEvent) => {
                if (![...(e.dataTransfer?.types || [])].includes('Files')) return
                e.preventDefault()
                e.stopPropagation()
                E.filmstripDock?.classList.remove('do')
                if (e.dataTransfer?.files?.length) {
                  void importLocalClipsToRail(e.dataTransfer.files)
                }
              },
            },
            D(
              'fdh rail-hd f fa fb g6 fs0',
              D('f fa g6 m0', SP('rail-title', '分鏡'), SP({ id: 'reelCountMeta', c: 'rail-cnt fm i3' }, '0')),
              D(
                'rail-hd-acts f fa g4 fs0',
                B(
                  'bis bg rail-x rail-exp-btn tip-down',
                  ci('expand', 'ci-13'),
                  () => setView('library'),
                  {
                    id: 'railLibraryExpandBtn',
                    d: { tip: '展開全屏片庫檢視' },
                    al: '展開全屏片庫',
                    'aria-expanded': 'false',
                    'aria-controls': 'viewLibrary',
                  },
                ),
                B('bis bg rail-x dir-only tip-down', '‹', () => toggleLeftRail(false), {
                  id: 'leftRailCloseBtn',
                  d: { tip: '收合分鏡欄 ([)' },
                  al: '收合分鏡欄',
                }),
              ),
            ),
            D(
              { id: 'filmstripList', c: 'fdl f1 f fa g8' },
              D(
                { id: 'newTakeWrap', c: 'tkc inw rel fs0 r1 bd b1 f fa ov active' },
                B(
                  '!tkm f1 m0 f fa g8',
                  '+ 新鏡頭',
                  () => {
                    if (CMP.open) closeStageCompare({ clearSelection: false, restoreFocus: false })
                    selTake(null)
                    if (railsNarrow) closeNarrowRails()
                  },
                  { id: 'newTakeBtn' },
                ),
              ),
              B(
                'bsm bg rail-import-btn dir-only',
                [ci('upload', 'ci-12'), SP(null, '匯入片段')],
                () => E.railImportInput?.click(),
                { id: 'railImportBtn', t: '匯入本機 MP4 / MOV 片段至分鏡欄（支援預覽與 2 片並排對比）' },
              ),
              h('input', {
                id: 'railImportInput',
                type: 'file',
                accept: 'video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm,.mkv',
                multiple: true,
                hidden: true,
                onchange: (e: Event) => {
                  const inp = e.target as HTMLInputElement
                  if (inp.files?.length) void importLocalClipsToRail(inp.files)
                  inp.value = ''
                },
              }),
              D({ id: 'filmstripEmpty', c: 'rail-empty dir-only' }, '尚無片段。拖放影片至此或於下方輸入指令即可開始。'),
            ),
            D(
              { id: 'railCompareBar', c: 'rail-cmp-bar f fa fb g6 fs0', hidden: true },
              SP({ id: 'railCompareMeta', c: 'rail-cmp-meta fm i2' }, '已選 2 段'),
              D(
                'f fa g4 fs0',
                B(
                  'ba bsm rail-cmp-btn',
                  [ci('columns', 'ci-13'), SP(null, '對比')],
                  () => void openStageCompareFromSelection(E.railCompareBtn),
                  { id: 'railCompareBtn', t: '於中央舞台並排對比所選 2 段片段' },
                ),
                B(
                  'bg bis rail-cmp-clear',
                  '×',
                  () => {
                    CMP.selectedIds = []
                    rFilm()
                    if (S.view === 'library') rLibSession()
                  },
                  { id: 'railCompareClearBtn', al: '清除對比選取', t: '清除選取' },
                ),
              ),
            ),
          ),
          D(
            { id: 'stageCenter', c: 'stage-center f1 f fc m0 mh0' },
            D(
              { id: 'stageScreenWrap', c: 'ssw f1 f fc m0 mh0' },
          D(
            { id: 'stageViewport', c: 'sv f1 f fa fj rel ov' },
            h('canvas', { id: 'ambientCanvas', c: 'abs pe0', width: 24, height: 14, ah: 'true' }),
            D(
              { id: 'stageFrame', c: 'sf rel bd2 r1 ov' },
              ['tl', 'tr', 'bl', 'br'].map((d) => D({ c: `brk abs pe0 ${d}`, ah: 'true' })),
              D(
                { id: 'guidesLayer', c: 'ins pe0' },
                sv(
                  'svg',
                  { id: 'guidesSvg', c: 'gsvg ins pe0', viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
                  sv(
                    'g',
                    { id: 'guideThirds', c: 'goff' },
                    [
                      [33.33, 0, 33.33, 100],
                      [66.67, 0, 66.67, 100],
                      [0, 33.33, 100, 33.33],
                      [0, 66.67, 100, 66.67],
                    ].map(([x1, y1, x2, y2]) => sv('line', { c: 'gln', x1, y1, x2, y2 })),
                  ),
                  sv(
                    'g',
                    { id: 'guideSafe', c: 'goff' },
                    [
                      [5, 5, 90, 90],
                      [10, 10, 80, 80],
                    ].map(([x, y, width, height]) => sv('rect', { c: 'gsf', x, y, width, height })),
                  ),
                  sv(
                    'g',
                    { id: 'guideSocial', c: 'goff' },
                    [
                      [0, 0, 100, 12],
                      [0, 76, 100, 24],
                      [80, 34, 20, 42],
                    ].map(([x, y, width, height]) => sv('rect', { c: 'gso', x, y, width, height })),
                  ),
                ),
                D(
                  { id: 'socialLabels', c: 'slb ins pe0 fm', hidden: true, ah: 'true' },
                  SP('sl t abs r1 nw', '頂欄區'),
                  SP({ id: 'socialRatioWarn', c: 'srw abs r1 s11 nw', hidden: true }, '僅供 9:16 參考（目前非直度）'),
                  SP('sl b abs r1 nw', '文案 / 音訊區'),
                  SP('sl side abs r1 nw', '互動區'),
                ),
                D({ id: 'guideCross', c: 'xh abs pe0', hidden: true, ah: 'true' }),
              ),
              D({ id: 'stageDropOverlay', c: 'sdo ins f fc fa fj g8 pe0', hidden: true }, I('up', 'ic il'), SP(null, '放開即可加入分鏡參考素材')),
              D(
                { id: 'modeStandby', c: 'ms ins f fc fb' },
                D(
                  'mstp f fa fb g8 rel',
                  SP(
                    'osd if fa r1 bd fm i2',
                    L('slateSceneInput', '場號'),
                    SP(null, '場'),
                    h('input', { id: 'slateSceneInput', c: 'sle r1 fm tac', type: 'text', value: '01', maxLength: 4, t: '修改場號' }),
                    SP(null, '·'),
                    SP(null, '鏡'),
                    h('strong', { id: 'slateTake' }, '01'),
                  ),
                  D(
                    'f fa g6',
                    SP({ id: 'standbyModeBadge', c: 'mdbd ref' }, '文生片'),
                    SP({ id: 'standbyRefMeta', c: 'osd if fa r1 bd fm i2' }, '圖 0 · 片 0 · 音 0'),
                  ),
                ),
                D(
                  'msc f1 mh0 f fc fa fj g10 rel',
                  D(
                    { id: 'standbyEmpty', c: 'mse f fc fa g8 tac' },
                    D({ id: 'standbyMark', c: 'msm fm i3' }, '步驟 1 / 2 · 未連線'),
                    h('h2', { id: 'standbyTitle', c: 'mst' }, '先設定 API Key 即可開拍'),
                    h(
                      'p',
                      { id: 'standbyAuthDesc', c: 'msb i2' },
                      '前往 ',
                      h('a', { href: 'https://dev.meta.ai', target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' }, 'dev.meta.ai'),
                      ' 建立 LLM_ 開頭嘅 API Key，填妥驗證後就生成到 720p 有聲影片。',
                    ),
                    B('auth-cta', '前往設定 API Key', openAuth, { id: 'standbyAuthCta' }),
                  ),
                  D({ id: 'standbyCollage', c: 'mcol w1 g8', hidden: true }),
                ),
                D(
                  { id: 'smartIntentBar', c: 'intent-bar rel f fa fb g8 fw', hidden: true, role: 'status' },
                  SP({ id: 'intentText', c: 's11 el m0 f1' }),
                  D(
                    'f fa g6 fs0',
                    B(
                      'bxs',
                      '⚡ 直接角色驅動',
                      () => {
                        const act = currentIntentAction || { preloadFromConsole: true }
                        S.dismissedIntentKey = currentIntentKey
                        evaluateSmartIntent()
                        void openMotionStudio(act)
                      },
                      { id: 'intentMotionBtn' },
                    ),
                    B(
                      'bxs',
                      '✦ 神燈寫劇本',
                      () => {
                        S.dismissedIntentKey = currentIntentKey
                        evaluateSmartIntent()
                        openGenie()
                      },
                      { id: 'intentGenieBtn', hidden: true },
                    ),
                    B(
                      '!toast-x r1 i2 if fa fj fs0',
                      '×',
                      () => {
                        S.dismissedIntentKey = currentIntentKey
                        evaluateSmartIntent()
                      },
                      { id: 'intentDismissBtn', al: '收起建議' },
                    ),
                  ),
                ),
                D(
                  {
                    id: 'standbySubtitle',
                    c: 'ssub rel bd r1 i3 tac ov',
                    role: 'button',
                    tabIndex: 0,
                    t: '撳一下直接編輯劇本',
                    onclick: () => E.prompt.focus(),
                    onkeydown: (e: KeyboardEvent) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        E.prompt.focus()
                      }
                    },
                  },
                  '劇本預覽會喺度即時顯示…',
                ),
              ),
              D(
                { id: 'modeMonitor', c: 'mm ins f fc fa fj g10 ov', hidden: true },
                D({ c: 'scb abs pe0', ah: 'true' }),
                D(
                  'mmc rel f fc fa w1 tac',
                  D({ id: 'monKicker', c: 'mmk if fa' }, SP({ id: 'monLed', c: 'led ap2', ah: 'true' }), SP({ id: 'monPhaseLabel' }, '算圖中')),
                  D('fm i3', '已等待時間'),
                  D({ id: 'monTc', c: 'mtc tn' }, '00:00:00'),
                  D({ id: 'monPhases', c: 'mps w1 g6' }),
                  B(
                    '!mjid if fa g6 r1 bd i2',
                    [SP({ id: 'monJobIdText', c: 'el m0' }), I('copy')],
                    () => {
                      const t = actT()
                      if (t?.jobId) copyTxt(t.jobId, 'ID')
                    },
                    { id: 'monJobIdBtn', hidden: true, t: '複製影片 ID' },
                  ),
                  D({ id: 'monMsg', c: 'mmg i2', hidden: true }),
                  D({ id: 'monRefs', c: 'f fa fj fw g6', hidden: true }),
                  D({ id: 'monActions', c: 'f fa fj fw g8' }),
                  D({ id: 'monNote', c: 's11 i3' }, '一般要等 1–4 分鐘。停止輪詢只停本頁查詢，伺服器唔會取消生成或扣費。'),
                ),
              ),
              D(
                { id: 'modePlayer', c: 'mp ins f fa fj', hidden: true },
                h('video', {
                  id: 'playerVideo',
                  c: 'dbk',
                  tabIndex: -1,
                  playsInline: true,
                  preload: 'metadata',
                  onclick: () => {
                    E.playerVideo?.focus?.({ preventScroll: true })
                    togPlay()
                  },
                }),
              ),
            ),
          ),
          D(
            { id: 'playerBar', c: 'pb b1 f fc fs0', hidden: true },
            D(
              'scr f fa g10',
              D(
                {
                  id: 'scrubTrack',
                  c: 'stk rel f1 f fa r1',
                  onmousemove: (e: MouseEvent) => {
                    const d = E.playerVideo.duration
                    if (!Number.isFinite(d) || d <= 0) return
                    const r = E.scrubTrack.getBoundingClientRect()
                    const pc = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)))
                    E.scrubHoverTip.hidden = false
                    E.scrubHoverTip.style.left = `${(pc * 100).toFixed(1)}%`
                    E.scrubHoverTip.textContent = fmtTC(pc * d)
                  },
                  onmouseleave: () => {
                    E.scrubHoverTip.hidden = true
                  },
                },
                D(
                  'srl w1 rel',
                  D({ id: 'scrubAb', c: 'sab abs pe0', hidden: true }),
                  D({ id: 'scrubPinIn', c: 'spn abs pe0', hidden: true }),
                  D({ id: 'scrubPinOut', c: 'spn abs pe0', hidden: true }),
                  D({ id: 'scrubFill', c: 'sfl' }),
                  D({ id: 'scrubThumb', c: 'sth abs pe0' }),
                ),
                D({ id: 'scrubHoverTip', c: 'sht abs r1 b3 bd2 fm pe0 nw', hidden: true }, '00:00:00:00'),
                h('input', {
                  id: 'scrubRange',
                  c: 'ins w1',
                  type: 'range',
                  min: 0,
                  max: 1000,
                  value: 0,
                  al: '播放時間軸',
                  oninput: (e: Event) => {
                    const d = E.playerVideo.duration
                    if (Number.isFinite(d) && d > 0) {
                      E.playerVideo.currentTime = (Number((e.target as HTMLInputElement).value) / 1000) * d
                      uTrans()
                    }
                  },
                }),
              ),
              SP({ id: 'scrubTc', c: 'stc tn i2 nw' }, '00:00:00:00 / 00:00:00:00'),
              L('fpsSelect', '時間碼幀率'),
              h(
                'select',
                {
                  id: 'fpsSelect',
                  c: 'fps pro-only r1 bd b0 i2 fm',
                  t: '時間碼同逐格步進幀率',
                  onchange: (e: Event) => {
                    S.fps = parseInt((e.target as HTMLSelectElement).value, 10) || 24
                    savePrefs()
                    uHud()
                    uTrans()
                    uAb()
                  },
                },
                opt('24', '24fps', true),
                opt('25', '25fps'),
                opt('30', '30fps'),
              ),
            ),
            D(
              'f fa fb g8 fw',
              D(
                'f fa g4 fw',
                B('bsm bis pro-only', I('prev'), () => stepF(-1), { id: 'stepBackBtn', t: '後退 1 格 (Shift+←)', al: '後退 1 格' }),
                B(
                  'bsm',
                  [SP({ r: 'playIc', c: 'if' }, I('play')), SP({ id: 'playPauseTxt' }, '播放'), h('kbd', 'kh', 'Space')],
                  togPlay,
                  {
                    id: 'playPauseBtn',
                    t: '播放 / 暫停 (Space / K) · 快退／快進 2s (← / →)',
                  },
                ),
                B('bsm bis pro-only', I('next'), () => stepF(1), { id: 'stepFwdBtn', t: '前進 1 格 (Shift+→)', al: '前進 1 格' }),
                B(
                  'bsm bg pro-only',
                  '循環',
                  () => {
                    S.loop = !S.loop
                    E.playerVideo.loop = S.loop
                    setP(E.loopBtn, S.loop)
                  },
                  { id: 'loopBtn', ap: 'true', t: '循環播放' },
                ),
                (
                  [
                    ['setInBtn', 'abIn', '起點', '設定區間起點 A (I)'],
                    ['setOutBtn', 'abOut', '終點', '設定區間終點 B (O)'],
                  ] as const
                ).map(([id, k, tx, ti]) =>
                  B(
                    'bxs bg mono pro-only',
                    tx,
                    () => {
                      S[k] = E.playerVideo.currentTime || 0
                      if (S.abIn !== null && S.abOut !== null && S.abOut <= S.abIn) {
                        ;[S.abIn, S.abOut] = [S.abOut, S.abIn]
                        toast('已自動對調 A / B 區間', '')
                      }
                      uAb()
                    },
                    { id, t: ti },
                  ),
                ),
                B(
                  'bxs bg pro-only',
                  '清區間',
                  () => {
                    S.abIn = S.abOut = null
                    uAb()
                  },
                  { id: 'clearAbBtn', hidden: true, t: '清除 A/B 區間' },
                ),
                B('bsm bg mono pro-only', '1×', () => setRate((S.rateIdx + 1) % RATES.length), { id: 'rateBtn', t: '倍速 (J/L)' }),
                B(
                  'bsm bis bg',
                  SP({ r: 'muteIc', c: 'if' }, I('vol')),
                  () => {
                    S.muted = !S.muted
                    E.playerVideo.muted = S.muted
                    uMute()
                    savePrefs()
                  },
                  { id: 'muteBtn', ap: 'false', t: '靜音 (M)', al: '靜音切換' },
                ),
                D(
                  'vlw pro-only if fa',
                  L('volRange', '音量'),
                  h('input', {
                    id: 'volRange',
                    type: 'range',
                    min: 0,
                    max: 100,
                    value: 100,
                    al: '音量',
                    oninput: (e: Event) => {
                      S.volume = Number((e.target as HTMLInputElement).value)
                      S.muted = !S.volume
                      E.playerVideo.volume = S.volume / 100
                      E.playerVideo.muted = S.muted
                      uMute()
                      savePrefs()
                    },
                  }),
                  SP({ id: 'volPct', c: 'vlp fm i2' }, '100%'),
                ),
                B('bsm bis bg pro-only', SP({ r: 'fsIc', c: 'if' }, I('fs')), togFs, {
                  id: 'fullscreenBtn',
                  ap: 'false',
                  t: '連播控全螢幕 (F)',
                  al: '全螢幕放映',
                }),
              ),
              D(
                'f fa g4 fw',
                B('bsm pro-only', [I('snap'), SP(null, '擷取圖')], () => capFrame('ref'), { id: 'grabRefBtn', t: '擷取目前影格加做參考圖' }),
                B('bsm pro-only', '定格續拍', () => capFrame('next'), { id: 'grabNextBtn', t: '擷取單張 PNG 影格作為參考圖續拍下一鏡' }),
                B('bsm pro-only', [I('cont'), SP(null, '原生續拍')], () => useTakeAsPrev(actT()), {
                  id: 'nativeContBtn',
                  t: '以目前影片設為 previous_video 原生尾幀續拍',
                }),
                B('bsm pro-only', [I('vid'), SP(null, '編輯 @Video')], () => useTakeAsEdit(actT()), {
                  id: 'editVidBtn',
                  t: '將目前影片加入 reference_videos 進行編輯',
                }),
                B('bsm', [I('img'), SP(null, '定格')], () => capFrame('png'), {
                  id: 'grabPngBtn',
                  t: '下載目前影格 PNG 定格',
                  al: '下載定格 PNG',
                }),
                B(
                  'bsm',
                  [I('aud'), SP(null, '換聲')],
                  () => void openMuxForActiveTake(),
                  { id: 'muxAudioBtn', t: '無損合入原片 BGM、@Audio 或本機音訊（-c:v copy 畫質零損耗）' },
                ),
                B(
                  'bsm',
                  [ci('columns', 'ci-13'), SP(null, '對比')],
                  () => void openCompareForActiveTake(),
                  {
                    id: 'compareTakeBtn',
                    t: '將目前成片同原片並排對比（生成多幀對比長圖及音量／爆音報告）',
                    'aria-haspopup': 'dialog',
                  },
                ),
                B(
                  'bsm bg',
                  '↩ 還原 AI 原聲',
                  revertActiveTakeAudio,
                  { id: 'revertAudioBtn', hidden: true, t: '還原成片原本由 AI 生成嘅音軌' },
                ),
                B(
                  'bsm pro-only',
                  '重用',
                  () => {
                    const t = actT()
                    if (t) applyTake(t)
                  },
                  { id: 'reuseTakeBtn', t: '載入此鏡頭劇本、畫幅、片長同參考圖' },
                ),
                B(
                  'bsm',
                  [I('dl'), SP(null, '下載 MP4')],
                  () => {
                    const t = actT()
                    if (!t?.blob) return
                    const suffix = t.origBlob ? '_muxed.mp4' : '.mp4'
                    triggerDl(t.blob, `${t.jobId || 'muse-video'}${suffix}`)
                    if (t.jobId) {
                      S.meta.downloaded[t.jobId] = true
                      saveMeta()
                    }
                    toast('已開始下載 MP4', 'ok')
                  },
                  { id: 'downloadTakeBtn' },
                ),
                B('bsm bg dir-only', [ci('scissors', 'ci-13'), SP(null, '逐格')], () => setProMode(!S.proMode), {
                  id: 'playerProBtn',
                  ap: 'false',
                  t: '展開 Pro 逐格剪輯與完整控制台',
                }),
              ),
            ),
          ),
        ),
        h(
          'section',
          { id: 'stageCompare', c: 'stage-cmp f1 f fc mh0', hidden: true, al: '並排對比舞台' },
          D(
            'stage-cmp-hd f fa fb g8 fs0 fw',
            D(
              'stage-cmp-title-group f fa g8 m0',
              ci('columns', 'ci-14'),
              SP('stage-cmp-title', '並排對比'),
              SP({ id: 'stageCompareMeta', c: 'stage-cmp-meta fm i2 el' }, ''),
            ),
            D(
              'stage-cmp-hd-acts f fa g6 fs0 fw',
              B('bsm bg', [ci('swap', 'ci-13'), SP(null, '對調')], swapCompareAB, {
                id: 'cmpSwapBtn',
                t: '對調左側 A 與右側 B 片段',
              }),
              B(
                'bsm bg',
                '+ 第 3 段',
                () => {
                  CMP.thirdVisible = !CMP.thirdVisible
                  rCompareUI()
                },
                { id: 'cmpToggleThirdBtn', ap: 'false', t: '顯示或隱藏第 3 段對比槽位 (GEN B)' },
              ),
              B(
                'bsm',
                [ci('sliders', 'ci-13'), SP(null, '多幀指標')],
                () => {
                  CMP.reportOpen = !CMP.reportOpen
                  rCompareUI()
                },
                { id: 'stageCompareMetricsBtn', ap: 'false', t: '展開或收合 muse_compare_clips 多幀長圖與音量／爆音分析' },
              ),
              B(
                'bsm cmp-exit-btn',
                [ci('x', 'ci-13'), SP(null, '退出對比'), h('kbd', 'kh', 'Esc')],
                () => closeStageCompare({ restoreFocus: true }),
                { id: 'stageCompareExitBtn', t: '退出並排對比，返回單片預覽 (Esc)' },
              ),
            ),
          ),
          D(
            { id: 'stageCompareGrid', c: 'stage-cmp-grid f1 mh0', d: { orient: 'landscape', cols: '2' } },
            mkCompareSlotCard('ref', 'ref', 'A · REF', '片段 A', true),
            mkCompareSlotCard('genA', 'genA', 'B · GEN', '片段 B', true),
            mkCompareSlotCard('genB', 'genB', 'C · GEN B', '片段 C', false),
          ),
          D(
            'stage-cmp-bar f fa fb g10 fs0 fw',
            D(
              'stage-cmp-sync f fa g8 f1 m0',
              B('bsm', [ci('play', 'ci-13'), SP(null, '同步播放')], toggleCompareSyncPlay, {
                id: 'cmpSyncPlayBtn',
                ap: 'false',
                t: '同時播放／暫停兩側片段 (Space)',
              }),
              B('bsm bis bg', ci('rotateCcw', 'ci-13'), restartCompareSync, {
                id: 'cmpSyncRestartBtn',
                al: '重置至開頭',
                t: '兩側同步回到 00:00',
              }),
              L('cmpSyncRange', '同步時間軸'),
              h('input', {
                id: 'cmpSyncRange',
                c: 'stage-cmp-scrub f1 m0',
                type: 'range',
                min: 0,
                max: 1000,
                value: 0,
                oninput: (e: Event) => {
                  seekCompareSync(Number((e.target as HTMLInputElement).value) / 1000)
                },
              }),
              SP({ id: 'cmpSyncTc', c: 'fm i2 nw s11' }, '00:00.0 / 00:00.0'),
            ),
            SP({ id: 'stageCompareDiffStrip', c: 'stage-cmp-diff fm i2 s11 nw', hidden: true }, ''),
          ),
          D(
            { id: 'stageCompareReport', c: 'stage-cmp-report f fc g10 fs0', hidden: true },
            D(
              'cmp-ctrl f fa fb g8 fw',
              D(
                'f fa g6 fw',
                SP('s12 bold i2', '多幀抽幀間隔'),
                D(
                  { id: 'cmpIntervalPills', c: 'f fa g4' },
                  ...(
                    [
                      ['cmpInt05Btn', 0.5, '0.5s'],
                      ['cmpInt1Btn', 1, '1s'],
                      ['cmpInt2Btn', 2, '2s'],
                      ['cmpInt5Btn', 5, '5s'],
                    ] as Array<[string, number, string]>
                  ).map(([id, val, lbl]) =>
                    B(
                      'bxs',
                      lbl,
                      () => {
                        CMP.intervalSec = val
                        if (E.cmpIntervalInput) E.cmpIntervalInput.value = String(val)
                        rCompareUI()
                      },
                      { id },
                    ),
                  ),
                ),
                L('cmpIntervalInput', '自訂抽幀間隔（秒）'),
                h('input', {
                  id: 'cmpIntervalInput',
                  c: 'fld mono',
                  type: 'number',
                  min: 0.2,
                  max: 60,
                  step: 0.1,
                  value: '1',
                  s: { width: '78px' },
                  oninput: (e: Event) => {
                    const n = Number((e.target as HTMLInputElement).value)
                    if (Number.isFinite(n) && n >= 0.2 && n <= 60) {
                      CMP.intervalSec = Math.round(n * 100) / 100
                    }
                  },
                }),
                SP('s11 i3', '秒（0.2–60）'),
              ),
              B('ba bsm', '⚡ 生成多幀對比長圖', () => void runCompareClips(), { id: 'cmpRunBtn', disabled: true }),
            ),
            D({ id: 'cmpStatusBox', c: 'gns warn', hidden: true, role: 'status' }),
            D({ id: 'cmpErrorBox', c: 'gns err', hidden: true, role: 'alert' }),
            D(
              { id: 'cmpResultWrap', c: 'cmp-res f fc', hidden: true },
              D(
                'f fa fb g8 fw',
                D(
                  'f fa g8 fw',
                  SP({ id: 'cmpEngineBadge', c: 'spb ok' }, ''),
                  SP({ id: 'cmpStampMeta', c: 's11 i2 mono' }, ''),
                ),
                D(
                  'f fa g6 fw',
                  B(
                    'bxs',
                    '🔍 100% 原尺寸',
                    () => {
                      CMP.zoomed = !CMP.zoomed
                      rCompareResult()
                    },
                    { id: 'cmpZoomBtn' },
                  ),
                  B(
                    'bxs',
                    '⬇ 下載長圖 JPG',
                    () => {
                      if (!CMP.result?.contact_sheet_data_url) return
                      const blob = dataUrlToBlob(CMP.result.contact_sheet_data_url)
                      if (!blob) {
                        toast('長圖資料無效，無法下載', 'err')
                        return
                      }
                      triggerDl(blob, `muse-compare-${Date.now()}.jpg`)
                      toast('已下載對比長圖 JPG', 'ok')
                    },
                    { id: 'cmpDlSheetBtn' },
                  ),
                  B(
                    'bxs',
                    '⬇ 下載報告 JSON',
                    () => {
                      if (!CMP.result) return
                      const { contact_sheet_data_url: _omit, ...safeReport } = CMP.result
                      const blob = new Blob([JSON.stringify(safeReport, null, 2)], { type: 'application/json;charset=utf-8' })
                      triggerDl(blob, `muse-compare-report-${Date.now()}.json`)
                      toast('已下載對比報告 JSON', 'ok')
                    },
                    { id: 'cmpDlReportBtn' },
                  ),
                  B(
                    'bxs ba',
                    '📋 複製指標摘要',
                    () => {
                      if (!CMP.result) return
                      copyTxt(buildCompareSummaryText(CMP.result), '對比指標摘要')
                    },
                    { id: 'cmpCopySummaryBtn' },
                  ),
                ),
              ),
              D(
                'cmp-sheet-box',
                h('img', {
                  id: 'cmpSheetImg',
                  c: 'cmp-sheet-img',
                  alt: '原片與成片多幀並排對比長圖',
                  onclick: () => {
                    CMP.zoomed = !CMP.zoomed
                    rCompareResult()
                  },
                }),
              ),
              D(
                'cmp-tbl-wrap',
                h(
                  'table',
                  { id: 'cmpMetricsTable', c: 'cmp-tbl' },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', null, '角色 / 影片'),
                      h('th', null, '片長（差值）'),
                      h('th', null, 'FPS'),
                      h('th', null, '解像度'),
                      h('th', null, '平均音量'),
                      h('th', null, '峰值音量'),
                      h('th', null, '爆音樣本'),
                    ),
                  ),
                  h('tbody', { id: 'cmpMetricsBody' }),
                ),
              ),
              D({ id: 'cmpNoteBox', c: 'gns s11 i2', hidden: true }),
            ),
          ),
        ),
        D(
          { id: 'directorDock', c: 'dir-dock dir-only f fc fa fs0' },
          D(
            'dir-wrap f fc',
            D(
              { id: 'omniPipeBar', c: 'omni-pipe f fc', hidden: true, role: 'status' },
              D(
                'f fa fb g6',
                D({ id: 'omniPipeSteps', c: 'omni-pipe-steps' }),
                B(
                  '!toast-x r1 i2 if fa fj fs0',
                  '×',
                  () => {
                    OMNI.pipeVisible = false
                    rOmniPipe()
                  },
                  { id: 'omniPipeCloseBtn', al: '收起管線進度' },
                ),
              ),
              SP({ id: 'omniPipeNote', c: 's11 i2' }),
            ),
            D(
              'omni-shell rel w1',
              h(
                'section',
                {
                  id: 'omniSysPromptWrap',
                  c: 'omni-prompt-sheet',
                  hidden: true,
                  role: 'region',
                  al: '完整提示詞',
                  d: { state: 'collapsed' },
                },
                h(
                  'header',
                  'omni-sheet-hd',
                  D(
                    'omni-sheet-title-group',
                    SP('omni-sheet-title', '完整提示詞'),
                    SP({ id: 'omniSysPromptBadge', c: 'omni-sheet-badge', d: { source: 'template' } }, '自動範本'),
                  ),
                  D(
                    'omni-sheet-actions',
                    B(
                      '!omni-sheet-btn',
                      [ci('sparkles', 'ci-13'), SP({ id: 'omniReAnalyzeTxt' }, 'AI 重寫')],
                      () => void reAnalyzeOmniMotion(),
                      { id: 'omniReAnalyzeBtn', hidden: true, t: '依目前驅動模式與角色性格重新由 AI 睇片撰寫提示詞' },
                    ),
                    B(
                      '!omni-sheet-btn',
                      [ci('rotateCcw', 'ci-13'), SP(null, '重設')],
                      () => {
                        OMNI.promptManual = false
                        rDirectorCanvas()
                        if (E.omniSysPromptTa) E.omniSysPromptTa.scrollTop = 0
                      },
                      { id: 'omniSysPromptResetBtn', disabled: true, t: '還原為系統即時自動生成嘅提示詞' },
                    ),
                    B(
                      '!omni-sheet-btn',
                      [ci('sliders', 'ci-13'), SP(null, 'AI 系統指令')],
                      openSysPromptModal,
                      { id: 'omniSysInstrBtn', t: '檢視及修改 AI 睇片與 AI 潤色嘅 System Prompt' },
                    ),
                    B(
                      '!omni-sheet-btn omni-sheet-close',
                      [SP(null, '收合'), ci('chevronDown', 'ci-13')],
                      () => setOmniPromptOpen(false, { restoreFocus: true }),
                      { id: 'omniSysPromptCollapseBtn', t: '收合完整提示詞面板 (Esc)' },
                    ),
                  ),
                ),
                L('omniSysPromptTa', '完整提示詞'),
                h('textarea', {
                  id: 'omniSysPromptTa',
                  c: 'omni-sheet-ta',
                  rows: 9,
                  maxLength: MAX_LEN,
                  placeholder: '系統自動生成嘅完整提示詞會喺度即時顯示，可直接修改…',
                  oninput: () => {
                    OMNI.promptManual = true
                    if (E.omniSysPromptBadge) {
                      E.omniSysPromptBadge.textContent = '已自訂'
                      E.omniSysPromptBadge.dataset.source = 'manual'
                      E.omniSysPromptBadge.className = 'omni-sheet-badge manual'
                    }
                    if (E.omniPromptToggleBtn) {
                      E.omniPromptToggleBtn.dataset.modified = 'true'
                    }
                    if (E.omniPromptStatusDot) {
                      E.omniPromptStatusDot.dataset.source = 'manual'
                    }
                    if (E.omniSysPromptResetBtn) E.omniSysPromptResetBtn.disabled = false
                  },
                }),
              ),
              D(
                { id: 'directorOmnibox', c: 'omni-box rel f fc', d: { mode: 'compose', promptOpen: 'false' } },
                D(
                  { id: 'omniToolbar', c: 'omni-toolbar' },
                  D(
                    'omni-toolbar-left',
                    SP({ id: 'omniIntentPill', c: 'omni-ctx-pill el' }, [ci('sparkles', 'ci-13'), SP('el', '文生片')]),
                    D({ id: 'omniChips', c: 'omni-chips', hidden: true }),
                    D(
                      {
                        id: 'omniTransferBar',
                        c: 'omni-seg',
                        hidden: true,
                        role: 'radiogroup',
                        al: '角色驅動模式',
                        onkeydown: (e: KeyboardEvent) => {
                          const modes: MotionTransferMode[] = ['body_camera_only', 'script_only_i2v', 'full_performance']
                          const btns = [E.omniModeBodyBtn, E.omniModeScriptBtn, E.omniModeFullBtn]
                          const cur = modes.indexOf(OMNI.transferMode)
                          const next =
                            e.key === 'ArrowRight' || e.key === 'ArrowDown'
                              ? (cur + 1) % modes.length
                              : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
                                ? (cur - 1 + modes.length) % modes.length
                                : e.key === 'Home'
                                  ? 0
                                  : e.key === 'End'
                                    ? modes.length - 1
                                    : -1
                          if (next >= 0 && modes[next]) {
                            e.preventDefault()
                            setOmniTransferMode(modes[next]!)
                            btns[next]?.focus()
                          }
                        },
                      },
                      B(
                        '!omni-seg-btn active',
                        [ci('shield', 'ci-13 omni-seg-ic'), SP(null, '鎖性格 · 借動作')],
                        () => setOmniTransferMode('body_camera_only'),
                        {
                          id: 'omniModeBodyBtn',
                          role: 'radio',
                          'aria-checked': 'true',
                          d: { mode: 'body_camera_only' },
                          t: '預設推薦：100% 鎖定 @Image1 畫風與角色性格神態，只借用 @Video1 身體律動與運鏡節奏',
                        },
                      ),
                      B(
                        '!omni-seg-btn script-pill',
                        [ci('sparkles', 'ci-13 omni-seg-ic'), SP(null, '純圖零污染')],
                        () => setOmniTransferMode('script_only_i2v'),
                        {
                          id: 'omniModeScriptBtn',
                          role: 'radio',
                          'aria-checked': 'false',
                          d: { mode: 'script_only_i2v' },
                          t: 'AI 睇完原片轉成文字劇本，只送 @Image1 不送 @Video1，100% 鎖定畫風／性格／故事＋慳原片秒數計費，出片照樣自動合回 BGM',
                        },
                      ),
                      B(
                        '!omni-seg-btn',
                        [ci('film', 'ci-13 omni-seg-ic'), SP(null, '全跟原片')],
                        () => setOmniTransferMode('full_performance'),
                        {
                          id: 'omniModeFullBtn',
                          role: 'radio',
                          'aria-checked': 'false',
                          d: { mode: 'full_performance' },
                          t: '鎖定 @Image1 主導畫風，同時跟隨 @Video1 全身動作與表情神態節奏',
                        },
                      ),
                    ),
                  ),
                  D(
                    'omni-toolbar-right rel',
                    B(
                      '!omni-tool-btn omni-prompt-btn',
                      [
                        ci('fileText', 'ci-14'),
                        SP('omni-tool-lbl', '完整提示詞'),
                        SP({ id: 'omniPromptStatusDot', c: 'omni-status-dot', d: { source: 'template' }, ah: 'true' }),
                        ci('chevronUp', 'ci-12 omni-chev'),
                      ],
                      () => setOmniPromptOpen(OMNI.promptCollapsed),
                      {
                        id: 'omniPromptToggleBtn',
                        hidden: true,
                        'aria-expanded': 'false',
                        'aria-controls': 'omniSysPromptWrap',
                        d: { state: 'collapsed', modified: 'false' },
                        t: '展開或收合完整提示詞（可直接編輯）',
                      },
                    ),
                    B(
                      '!omni-tool-btn omni-spec-btn',
                      [SP({ id: 'omniSpecTxt' }, '規格'), ci('chevronDown', 'ci-12 omni-chev')],
                      () => {
                        const nextOpen = E.omniSpecPop.hidden
                        E.omniSpecPop.hidden = !nextOpen
                        E.omniSpecBtn.setAttribute('aria-expanded', String(nextOpen))
                      },
                      {
                        id: 'omniSpecBtn',
                        t: '設定畫幅、片長、音訊模式與 AI 導演選項',
                        'aria-expanded': 'false',
                        'aria-controls': 'omniSpecPop',
                      },
                    ),
                    D(
                      { id: 'omniSpecPop', c: 'omni-spec-pop f fc', hidden: true, role: 'dialog', al: '影片規格與進階設定' },
                      SP('s12 i2 bold', '畫幅（720p）'),
                      D(
                        { id: 'omniSpecRatios', c: 'f fa g6 fw' },
                        ...RATIOS_LIST.map((r) =>
                          B(
                            'bsm',
                            r.ratio,
                            () => {
                              OMNI.userPickedRatio = true
                              setRatio(r.ratio)
                            },
                            { d: { ratio: r.ratio } },
                          ),
                        ),
                      ),
                      D(
                        'f fa fb g6',
                        D('f fa g6', SP('s12 i2 bold', '片長'), SP({ id: 'omniDurVal', c: 'fm bold i2' }, '10s')),
                        B(
                          'bxs omni-match-btn',
                          '跟原片',
                          () => {
                            const src = getSourceClipDuration()
                            OMNI.userPickedDur = false
                            if (src !== null) setDur(src)
                            else rDirectorCanvas()
                          },
                          { id: 'omniDurMatchBtn', hidden: true, t: '回復跟隨原片片長' },
                        ),
                      ),
                      D(
                        { id: 'omniSpecDurs', c: 'f fa g6 fw' },
                        ...PRESETS.map((s) =>
                          B(
                            'bsm',
                            `${s}s`,
                            () => {
                              OMNI.userPickedDur = true
                              setDur(s)
                            },
                            { d: { sec: String(s) } },
                          ),
                        ),
                      ),
                      D(
                        'omni-dur-slider f fa g8',
                        SP('fm i3', '4s'),
                        L('omniDurRange', '精準秒數'),
                        h('input', {
                          id: 'omniDurRange',
                          c: 'f1',
                          type: 'range',
                          min: 4,
                          max: 30,
                          step: 1,
                          value: 10,
                          oninput: (e: Event) => {
                            OMNI.userPickedDur = true
                            setDur((e.target as HTMLInputElement).value)
                          },
                        }),
                        SP('fm i3', '30s'),
                      ),
                      D(
                        { id: 'omniSpecAudioSec', c: 'omni-spec-sec f fc g6', hidden: true },
                        D(
                          'f fa fb g6',
                          SP('s12 i2 bold', '音訊模式'),
                          SP({ id: 'omniAudioModeStatus', c: 'omni-spec-meta' }, '純動作重配環境聲'),
                        ),
                        B(
                          '!omni-tog',
                          [
                            SP({ id: 'omniAutoMuxIc', c: 'if fa fj', ah: 'true' }, ci('audio', 'ci-13')),
                            SP({ id: 'omniAutoMuxTxt' }, '自動合回原片 BGM'),
                          ],
                          () => {
                            OMNI.autoMuxPref = !OMNI.autoMuxPref
                            if (OMNI.autoMuxPref && S.lastExtractedAudio && S.videos.length > 0) {
                              S.pendingAutoMux = {
                                file: S.lastExtractedAudio.file,
                                name: S.lastExtractedAudio.name,
                                duration: S.lastExtractedAudio.duration,
                                mode: 'replace',
                              }
                            } else {
                              S.pendingAutoMux = null
                            }
                            uAutoMuxPill()
                            rDirectorCanvas()
                          },
                          { id: 'omniAutoMuxBtn', hidden: true, ap: 'true', t: '靜音驅動生成，出片自動無損合回原片 BGM' },
                        ),
                      ),
                      SP('s12 i2 bold', 'AI 導演設定'),
                      D(
                        'f fa g6 fw',
                        B(
                          '!omni-tog',
                          [ci('sparkles', 'ci-13'), SP(null, 'AI 潤色')],
                          () => {
                            S.aiPolishOn = !S.aiPolishOn
                            savePrefs()
                            rDirectorCanvas()
                          },
                          { id: 'omniAiPolishBtn', ap: 'true', t: '短句自動由 AI 潤色為 50–90 字正向電影鏡頭單' },
                        ),
                        B(
                          '!omni-tog',
                          [ci('zap', 'ci-13'), SP(null, '拖完直拍')],
                          () => {
                            S.autoRollOnDrop = !S.autoRollOnDrop
                            savePrefs()
                            rDirectorCanvas()
                          },
                          { id: 'omniAutoRollBtn', ap: 'false', t: '開啟後將影片拖到角色頭像會零點擊自動開拍' },
                        ),
                        B(
                          '!omni-tog',
                          [ci('sliders', 'ci-13'), SP(null, 'AI 系統指令')],
                          openSysPromptModal,
                          { id: 'omniSpecSysInstrBtn', t: '檢視及修改 AI 睇片與 AI 潤色系統指令（System Prompts）' },
                        ),
                      ),
                    ),
                  ),
                ),
                D(
                  { id: 'omniUrlBar', c: 'omni-url-bar f fa fb fw', hidden: true },
                  SP({ id: 'omniUrlText', c: 's11 el m0 f1 mono if fa g6' }),
                  D(
                    'f fa g4 fs0',
                    B(
                      'bxs',
                      '抓取影片',
                      () => {
                        const m = E.omniInput.value.match(/https:\/\/[^\s"'<>]+/i)
                        if (m?.[0]) void resolveUrlIntoCanvas(m[0], 'video')
                      },
                      { id: 'omniResolveVidBtn' },
                    ),
                    B(
                      'bxs',
                      '抓取音訊',
                      () => {
                        const m = E.omniInput.value.match(/https:\/\/[^\s"'<>]+/i)
                        if (m?.[0]) void resolveUrlIntoCanvas(m[0], 'audio')
                      },
                      { id: 'omniResolveAudBtn' },
                    ),
                    B(
                      '!toast-x r1 i2 if fa fj fs0',
                      ci('x', 'ci-12'),
                      () => {
                        const m = E.omniInput.value.match(/https:\/\/[^\s"'<>]+/i)
                        if (m?.[0]) OMNI.dismissedUrl = m[0]
                        rDirectorCanvas()
                      },
                      { id: 'omniDismissUrlBtn', al: '忽略連結偵測' },
                    ),
                  ),
                ),
                D(
                  'omni-import',
                  B('!omni-import-btn', '＋ 參考圖', () => openOutfitPicker(false), { al: '上傳參考圖片' }),
                  B('!omni-import-btn', '＋ 動作片', () => E.omniMotionInput.click(), { al: '上傳動作影片' }),
                  h('input', {
                    id: 'omniMotionInput', type: 'file', accept: VID_PICK_ACCEPT, hidden: true,
                    onchange: (e: Event) => {
                      const inp = e.target as HTMLInputElement
                      if (inp.files?.length) void addFiles(inp.files)
                      inp.value = ''
                    },
                  }),
                  h('label', { c: 'omni-style-label', for: 'omniStyleSelect' }, '風格'),
                  h('select', {
                    id: 'omniStyleSelect', c: 'omni-style-select',
                    onchange: (e: Event) => {
                      S.visualStyle = normalizeVisualStyle((e.target as HTMLSelectElement).value)
                      ls.s(K.visualStyle, S.visualStyle)
                      OMNI.visionPrompt = ''
                      OMNI.visionStyle = null
                      if (OMNI.promptManual) toast('已保留手動提示詞；按重設先套用新風格', 'info')
                      rDirectorCanvas()
                    },
                  }, ...Object.entries(VISUAL_STYLES).map(([value, style]) => h('option', { value }, style.label))),
                ),
                D(
                  'omni-row f',
                  B('!omni-attach fs0 f fa fj', ci('plus', 'ci-16'), () => E.omniFileInput.click(), {
                    id: 'omniAttachBtn',
                    t: '選取圖片、影片或音訊檔案（亦支援直接拖放至畫布）',
                    al: '加入媒體檔案',
                  }),
                  h('input', {
                    id: 'omniFileInput',
                    type: 'file',
                    accept: `${MIME_OK.join(',')},${VID_PICK_ACCEPT},audio/*,.wav,.mp3,.m4a,.ogg,.flac,.aac,.ico`,
                    multiple: true,
                    hidden: true,
                    onchange: (e: Event) => {
                      const inp = e.target as HTMLInputElement
                      if (inp.files?.length) void addFiles(inp.files)
                      inp.value = ''
                    },
                  }),
                  h('input', {
                    id: 'omniOutfitInput',
                    type: 'file',
                    accept: `${MIME_OK.join(',')},.ico`,
                    multiple: true,
                    hidden: true,
                    onchange: (e: Event) => {
                      const inp = e.target as HTMLInputElement
                      const replaceAll = OMNI.replaceOutfitNext
                      OMNI.replaceOutfitNext = false
                      if (inp.files?.length) void addImageFiles([...inp.files], { replaceAll })
                      inp.value = ''
                    },
                  }),
                  L('omniInput', '導演指令輸入框'),
                  h('textarea', {
                    id: 'omniInput',
                    c: 'omni-ta',
                    rows: 1,
                    maxLength: MAX_LEN,
                    placeholder: '講一句你想拍乜，或拖入素材…',
                    oninput: (e: Event) => {
                      const ta = e.target as HTMLTextAreaElement
                      ta.style.height = 'auto'
                      ta.style.height = `${Math.min(128, ta.scrollHeight)}px`
                      rDirectorCanvas()
                    },
                    onkeydown: (e: KeyboardEvent) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                        e.preventDefault()
                        void executeOmniIntent()
                      }
                    },
                  }),
                  B(
                    'ba omni-go nw fs0',
                    [
                      SP({ id: 'omniGoIc', c: 'omni-go-ic if fa fj', ah: 'true' }, ci('sparkles', 'ci-14')),
                      SP({ id: 'omniGoTxt' }, '立即開拍'),
                      h('kbd', { id: 'omniGoKbd', c: 'kh kh-a' }, '⌘↵'),
                    ],
                    () => void executeOmniIntent(),
                    { id: 'omniGoBtn', t: isMac ? '立即開拍 (⌘↵)' : '立即開拍 (Ctrl+↵)' },
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
      h(
        'aside',
        { id: 'rightRail', c: 'rail rail-right dir-only b0 f fc fs0', al: '角色與工作室' },
        D(
          'rail-hd f fa fb g6 fs0',
          D('f fa g6 m0', SP('rail-title', '角色庫'), SP({ id: 'castCountMeta', c: 'rail-cnt fm i3' }, '0')),
          B('bis bg rail-x tip-down', '›', () => toggleRightRail(false), {
            id: 'rightRailCloseBtn',
            d: { tip: '收合角色欄 (])' },
            al: '收合角色欄',
          }),
        ),
        D(
          'rail-body f1 f fc mh0',
          D({ id: 'canvasCastBar', c: 'dir-cast-bar f fc g6', al: '自家角色頭像列' }),
          h('section', { id: 'railShotPanel', c: 'rail-sec f fc g8 fs0', al: '目前鏡頭與快捷工具' }),
        ),
      ),
    ),
  ),
      h(
        'aside',
        { c: 'dk b1 f fc mh0', al: '導演控制台' },
        D(
          'dks f1 f fc',
          h(
            'section',
            { id: 'refSection', c: 'dsec f fc' },
            D(
              'f fa fb g6 fw',
              D('stt i2 f fa g6', SP(null, '多模態素材'), SP({ id: 'refCount', c: 'sct fm tn i3' }, '0 / 20')),
              D(
                'f fa g4',
                h(
                  'label',
                  { c: 'ckl i2 if fa g4', t: '拖曳或刪檔時同步更新劇本入面嘅 @Image / @Video / @Audio 編號' },
                  h('input', {
                    id: 'autoSyncTagsCheck',
                    type: 'checkbox',
                    checked: true,
                    onchange: (e: Event) => {
                      S.syncTags = (e.target as HTMLInputElement).checked
                      savePrefs()
                    },
                  }),
                  SP(null, '連動 @'),
                ),
                B(
                  'bxs bg',
                  '網格',
                  () => {
                    S.refGrid = !S.refGrid
                    savePrefs()
                    rRefs()
                  },
                  { id: 'refLayoutBtn', hidden: true, ap: 'false' },
                ),
                B(
                  'bxs bg',
                  '清空',
                  async () => {
                    if (S.refTab === 'image') {
                      if (
                        !S.images.length
                        || (S.images.length > 1
                          && !(await askConfirm('清空參考圖', `確定清空全部 ${S.images.length} 張參考圖？（可隨時按「復原」）`, '清空')))
                      ) {
                        return
                      }
                      pushUndo('清空參考圖')
                      S.refVer += 1
                      S.images = []
                      syncAllMedia()
                      E.refEmpty.focus()
                      toast('已清空全部參考圖', '', { actionLabel: '復原', onAction: restoreUndo })
                    } else if (S.refTab === 'video') {
                      if (
                        !S.videos.length
                        || (S.videos.length > 1
                          && !(await askConfirm('清空參考影片', `確定清空全部 ${S.videos.length} 段參考影片？（可隨時按「復原」）`, '清空')))
                      ) {
                        return
                      }
                      pushUndo('清空參考影片')
                      const old = S.videos.slice()
                      S.videos = []
                      old.forEach(maybeRevokeBlob)
                      syncAllMedia()
                      toast('已清空全部參考影片', '', { actionLabel: '復原', onAction: restoreUndo })
                    } else if (S.refTab === 'audio') {
                      if (
                        !S.audios.length
                        || (S.audios.length > 1
                          && !(await askConfirm('清空參考音訊', `確定清空全部 ${S.audios.length} 段參考音訊？（可隨時按「復原」）`, '清空')))
                      ) {
                        return
                      }
                      pushUndo('清空參考音訊')
                      const old = S.audios.slice()
                      S.audios = []
                      old.forEach(maybeRevokeBlob)
                      syncAllMedia()
                      toast('已清空全部參考音訊', '', { actionLabel: '復原', onAction: restoreUndo })
                    } else {
                      clearPrevVideo()
                    }
                  },
                  { id: 'clearRefsBtn', hidden: true },
                ),
                B(
                  'bxs ba',
                  '⚡ 角色驅動',
                  () => void openMotionStudio(),
                  { id: 'motionDockBtn', t: '揀自家角色＋貼 IG/TikTok/YT 或原片一鍵驅動', 'aria-haspopup': 'dialog' },
                ),
                B(
                  'bxs',
                  '+ 新增',
                  () => {
                    if (S.refTab === 'video') E.vidFileInput.click()
                    else if (S.refTab === 'audio') E.audFileInput.click()
                    else if (S.refTab === 'prev') E.prevFileInput.click()
                    else E.fileInput.click()
                  },
                  { id: 'addRefBtn' },
                ),
              ),
            ),
            D(
              { id: 'refTabBar', c: 'mtb b0 bd r1', role: 'tablist', al: '素材類型分頁' },
              (
                [
                  ['image', '圖', `0/${MAX_IMG}`],
                  ['video', '片', `0/${MAX_VID}`],
                  ['audio', '音', `0/${MAX_AUD}`],
                  ['prev', '續拍', '0/1'],
                ] as const
              ).map(([k, lb, cnt], idx) =>
                B(`!mt if fa fj${idx === 0 ? ' active' : ''}`, [SP(null, lb), SP('mtk', cnt)], () => setRefTab(k), {
                  id: `refTab-${k}`,
                  role: 'tab',
                  'aria-selected': String(idx === 0),
                }),
              ),
            ),
            D(
              { id: 'mediaHintBox', c: 'ffbox f fc', hidden: true, role: 'status' },
              SP({ id: 'mediaHintMsg', c: 's11' }),
              D(
                'f fa g6 fw',
                B(
                  'bxs ba',
                  '選本機檔案（瀏覽器自動轉檔）',
                  () => {
                    hideMediaHint()
                    if (S.refTab === 'audio') E.audFileInput.click()
                    else if (S.refTab === 'prev') E.prevFileInput.click()
                    else E.vidFileInput.click()
                  },
                  { id: 'mediaPickLocalBtn', hidden: true },
                ),
                B(
                  'bxs ba',
                  '揀埋音訊檔合併',
                  () => {
                    E.vidDashAudioInput.click()
                  },
                  { id: 'mediaPickDashAudioBtn', hidden: true },
                ),
                B(
                  'bxs ba',
                  '重試下載',
                  () => {
                    if (S.pendingResolve) {
                      const pr = S.pendingResolve
                      resolveUrlViaProcessor(pr.url, pr.kind, pr.target, pr.audioUrl || '')
                    }
                  },
                  { id: 'mediaRetryBtn', hidden: true },
                ),
                B('bxs bg', '關閉', hideMediaHint),
              ),
            ),
            h('input', {
              id: 'fileInput',
              type: 'file',
              accept: MIME_OK.join(',') + ',.ico',
              multiple: true,
              hidden: true,
              onchange: () => {
                addImageFiles([...E.fileInput.files])
                E.fileInput.value = ''
              },
            }),
            h('input', {
              id: 'vidFileInput',
              type: 'file',
              accept: VID_PICK_ACCEPT,
              multiple: true,
              hidden: true,
              onchange: () => {
                addVideoFiles([...E.vidFileInput.files], 'ref')
                E.vidFileInput.value = ''
              },
            }),
            h('input', {
              id: 'vidDashAudioInput',
              type: 'file',
              accept: 'audio/*,video/mp4,.m4a,.aac,.mp3,.wav,.mp4',
              hidden: true,
              onchange: async () => {
                const audio = E.vidDashAudioInput.files?.[0]
                E.vidDashAudioInput.value = ''
                const pending = S.pendingDash
                if (!audio || !pending) return
                await mergeDashAndAdd(pending.file, audio, pending.target, pending.replaceId)
              },
            }),
            h('input', {
              id: 'audFileInput',
              type: 'file',
              accept: 'audio/wav,audio/mpeg,audio/ogg,audio/flac,audio/mp4,audio/x-m4a,.wav,.mp3,.ogg,.flac,.m4a',
              multiple: true,
              hidden: true,
              onchange: () => {
                addAudioFiles([...E.audFileInput.files])
                E.audFileInput.value = ''
              },
            }),
            h('input', {
              id: 'prevFileInput',
              type: 'file',
              accept: VID_PICK_ACCEPT,
              multiple: true,
              hidden: true,
              onchange: () => {
                addVideoFiles([...E.prevFileInput.files], 'prev')
                E.prevFileInput.value = ''
              },
            }),
            D(
              { id: 'refPaneImage', c: 'f fc g6' },
              B(
                '!rem w1 r1 b0 i2 tac',
                [
                  '撳呢度選圖或拖放入嚟',
                  SP({ id: 'pasteHintKey' }, '（支援 ⌘V 貼上）'),
                  h('br'),
                  SP('s11 i3', '加圖後用 ', h('code', null, '@Image1'), ' 指定角色 · 每張 ≤ 50 MB'),
                ],
                () => E.fileInput.click(),
                { id: 'refEmpty' },
              ),
              D({ id: 'refStrip', c: 'rst f g8', hidden: true }),
              D({ id: 'refTotalNote', c: 'rtn fm i3', hidden: true, 'aria-live': 'polite' }),
            ),
            D(
              { id: 'refPaneVideo', c: 'f fc g6', hidden: true },
              D(
                'mct f fa',
                B('bxs', '選本機片／分開音訊', () => E.vidFileInput.click(), { id: 'addVidFileBtn' }),
                B(
                  'bxs',
                  '從鏡頭/片庫選',
                  () => {
                    S.vidPickOpen = !S.vidPickOpen
                    S.vidAddOpen = false
                    rVids()
                  },
                  { id: 'toggleVidPickBtn' },
                ),
                B(
                  'bxs',
                  '貼 ID / URL',
                  () => {
                    S.vidAddOpen = !S.vidAddOpen
                    S.vidPickOpen = false
                    rVids()
                  },
                  { id: 'toggleVidAddBtn' },
                ),
              ),
              D({ id: 'vidPicker', c: 'mpk f fc', hidden: true }),
              D(
                { id: 'vidAddBox', c: 'madd f fc', hidden: true },
                D(
                  'madd-row f fa',
                  L('vidAddMode', '來源類型'),
                  h(
                    'select',
                    { id: 'vidAddMode', c: 'fld' },
                    opt('auto', '自動辨識', true),
                    opt('video_id', 'video_id'),
                    opt('file_id', 'file_id'),
                    opt('url', 'https:// URL'),
                  ),
                  L('vidAddInput', '輸入影片來源'),
                  h('input', {
                    id: 'vidAddInput',
                    c: 'fld f1 mono',
                    type: 'text',
                    placeholder: 'Instagram 連結 / video_... / https://...mp4',
                    autocomplete: 'off',
                    spellcheck: false,
                    onkeydown: (e: KeyboardEvent) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (addVideoByInput(E.vidAddInput.value, E.vidAddMode.value, 'ref', false, E.vidAddAudioInput.value)) {
                          E.vidAddInput.value = ''
                          E.vidAddAudioInput.value = ''
                        }
                      }
                    },
                  }),
                  B(
                    'bxs ba',
                    '加入',
                    () => {
                      if (addVideoByInput(E.vidAddInput.value, E.vidAddMode.value, 'ref', false, E.vidAddAudioInput.value)) {
                        E.vidAddInput.value = ''
                        E.vidAddAudioInput.value = ''
                      }
                    },
                    { id: 'vidAddSubmitBtn' },
                  ),
                  B(
                    'bxs',
                    '下載並轉檔',
                    () => {
                      addVideoByInput(E.vidAddInput.value, 'url', 'ref', true, E.vidAddAudioInput.value)
                    },
                    { id: 'vidResolveBtn', t: '抓取連結並自動合併 DASH 畫面／聲音，轉成嚴格 24fps 720p + 整段音軌 MP4' },
                  ),
                ),
                h('input', {
                  id: 'vidAddAudioInput',
                  c: 'fld f1 mono',
                  type: 'text',
                  placeholder: '可選：分開的音訊直連 https://...（DASH）',
                  autocomplete: 'off',
                  spellcheck: false,
                }),
                SP('s11 i3', '貼 Instagram 連結會自動合併畫面同聲音。若下載器拆成兩個檔，可一次過揀畫面＋音訊；或喺下面補音訊直連。'),
              ),
              B(
                '!rem w1 r1 b0 i2 tac',
                [
                  '加入參考影片作編輯／運鏡轉譯（',
                  h('code', null, '@Video1'),
                  '）',
                  h('br'),
                  SP('s11 i3', '可一次揀畫面＋音訊兩個檔 · MP4（嚴格 24fps · 720p · 無旋轉 · 4–30s · 最多 5 段）'),
                ],
                () => E.vidFileInput.click(),
                { id: 'vidEmpty' },
              ),
              D({ id: 'vidStrip', c: 'rst f g8', hidden: true }),
              D({ id: 'vidTotalNote', c: 'rtn fm i3', hidden: true, 'aria-live': 'polite' }),
            ),
            D(
              { id: 'refPaneAudio', c: 'f fc g6', hidden: true },
              D(
                'mct f fa',
                B('bxs', '選本機音訊', () => E.audFileInput.click(), { id: 'addAudFileBtn' }),
                B(
                  'bxs',
                  '貼 file_id / URL',
                  () => {
                    S.audAddOpen = !S.audAddOpen
                    rAuds()
                  },
                  { id: 'toggleAudAddBtn' },
                ),
              ),
              D(
                { id: 'audAddBox', c: 'madd f fc', hidden: true },
                D(
                  'madd-row f fa',
                  L('audAddMode', '來源類型'),
                  h(
                    'select',
                    { id: 'audAddMode', c: 'fld' },
                    opt('auto', '自動辨識', true),
                    opt('file_id', 'file_id'),
                    opt('url', 'https:// URL'),
                  ),
                  L('audAddInput', '輸入音訊來源'),
                  h('input', {
                    id: 'audAddInput',
                    c: 'fld f1 mono',
                    type: 'text',
                    placeholder: 'file-... / https://...wav',
                    autocomplete: 'off',
                    spellcheck: false,
                    onkeydown: (e: KeyboardEvent) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (addAudioByInput(E.audAddInput.value, E.audAddMode.value)) E.audAddInput.value = ''
                      }
                    },
                  }),
                  B(
                    'bxs ba',
                    '加入',
                    () => {
                      if (addAudioByInput(E.audAddInput.value, E.audAddMode.value)) E.audAddInput.value = ''
                    },
                    { id: 'audAddSubmitBtn' },
                  ),
                  B(
                    'bxs',
                    '下載並轉檔',
                    () => {
                      addAudioByInput(E.audAddInput.value, 'url', true)
                    },
                    { id: 'audResolveBtn', t: '下載遠端音訊並自動轉為 44.1kHz 立體聲 WAV' },
                  ),
                ),
                SP('s11 i3', '支援公開直連音訊檔（或撳「下載並轉檔」自動轉 WAV）；本機檔請直接撳「選本機音訊」。'),
              ),
              B(
                '!rem w1 r1 b0 i2 tac',
                [
                  '加入參考人聲／配樂（',
                  h('code', null, '@Audio1'),
                  '）',
                  h('br'),
                  SP('s11 i3', '建議 WAV / MP3（支援 OGG / FLAC / M4A）· ≤ 5 段 · 總計 ≤ 128 MiB'),
                ],
                () => E.audFileInput.click(),
                { id: 'audEmpty' },
              ),
              D({ id: 'audStrip', c: 'rst f g8', hidden: true }),
              D({ id: 'audTotalNote', c: 'rtn fm i3', hidden: true, 'aria-live': 'polite' }),
            ),
            D(
              { id: 'refPanePrev', c: 'f fc g6', hidden: true },
              D(
                'mct f fa',
                B(
                  'bxs',
                  '從鏡頭/片庫選',
                  () => {
                    S.prevPickOpen = !S.prevPickOpen
                    S.prevAddOpen = false
                    rPrev()
                  },
                  { id: 'togglePrevPickBtn' },
                ),
                B('bxs', '選本機片／分開音訊', () => E.prevFileInput.click(), { id: 'addPrevFileBtn' }),
                B(
                  'bxs',
                  '貼 ID / URL',
                  () => {
                    S.prevAddOpen = !S.prevAddOpen
                    S.prevPickOpen = false
                    rPrev()
                  },
                  { id: 'togglePrevAddBtn' },
                ),
              ),
              D({ id: 'prevPicker', c: 'mpk f fc', hidden: true }),
              D(
                { id: 'prevAddBox', c: 'madd f fc', hidden: true },
                D(
                  'madd-row f fa',
                  L('prevAddMode', '來源類型'),
                  h(
                    'select',
                    { id: 'prevAddMode', c: 'fld' },
                    opt('auto', '自動辨識', true),
                    opt('video_id', 'video_id'),
                    opt('file_id', 'file_id'),
                    opt('url', 'https:// URL'),
                  ),
                  L('prevAddInput', '輸入續拍影片來源'),
                  h('input', {
                    id: 'prevAddInput',
                    c: 'fld f1 mono',
                    type: 'text',
                    placeholder: 'video_... / file-... / https://...mp4',
                    autocomplete: 'off',
                    spellcheck: false,
                    onkeydown: (e: KeyboardEvent) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (addVideoByInput(E.prevAddInput.value, E.prevAddMode.value, 'prev')) E.prevAddInput.value = ''
                      }
                    },
                  }),
                  B(
                    'bxs ba',
                    '設定',
                    () => {
                      if (addVideoByInput(E.prevAddInput.value, E.prevAddMode.value, 'prev')) E.prevAddInput.value = ''
                    },
                    { id: 'prevAddSubmitBtn' },
                  ),
                  B(
                    'bxs',
                    '下載並轉檔',
                    () => {
                      addVideoByInput(E.prevAddInput.value, 'url', 'prev', true)
                    },
                    { id: 'prevResolveBtn', t: '抓取遠端影片並自動轉成 24fps 720p MP4' },
                  ),
                ),
                SP('s11 i3', '支援公開直連 HTTPS 影片（可撳「下載並轉檔」自動標準化）；本機 pnpm dev 亦支援社群連結抓取。'),
              ),
              B(
                '!rem w1 r1 b0 i2 tac',
                [
                  '設定原生續拍影片（',
                  h('code', null, 'previous_video'),
                  '）',
                  h('br'),
                  SP('s11 i3', '由尾幀無縫續拍 · 劇本請寫 the previous video'),
                ],
                () => {
                  S.prevPickOpen = true
                  rPrev()
                },
                { id: 'prevEmpty' },
              ),
              D({ id: 'prevSlot', hidden: true }),
              SP('s11 i3', '提示：與 @VideoN 合計上限 30s；輸入影片秒數同樣計費。'),
            ),
          ),
          h(
            'section',
            'dsec f fc',
            D(
              'f fa fb g6 fw',
              D('stt i2 f fa g6', h('label', { htmlFor: 'prompt' }, '鏡頭劇本'), SP({ id: 'promptCount', c: 'sct fm tn i3' }, '0 / 32000')),
              D(
                'f fa g4',
                B('bxs bg', '↶ 復原', restoreUndo, { id: 'undoBtn', disabled: true, t: '復原上一步劇本／參考圖改動' }),
                B(
                  'bxs bg',
                  '⤢ 展開',
                  () => {
                    E.promptExpandTa.value = E.prompt.value
                    E.expandCount.textContent = `${E.prompt.value.length} / ${MAX_LEN}`
                    E.expandCount.classList.toggle('warn', E.prompt.value.length >= MAX_LEN)
                    fillTB(E.expandTagBar, E.promptExpandTa.value)
                    rMir(E.expandBackdrop, E.promptExpandTa.value)
                    openDlg(E.promptExpandModal, E.promptExpandTa)
                  },
                  { id: 'expandPromptBtn', 'aria-haspopup': 'dialog', t: '展開大編輯器' },
                ),
                B('bxs', '✦ 神燈', () => openGenie(), {
                  id: 'genieBtn',
                  'aria-haspopup': 'dialog',
                  t: '只掟圖或模糊一句，讀心出 3 方向＋$0.01 首幀關鍵幀',
                }),
                D(
                  'rel',
                  B(
                    'bxs',
                    '靈感範本 ▾',
                    (e: MouseEvent) => {
                      e.stopPropagation()
                      const o = E.templateMenu.hidden
                      E.templateMenu.hidden = !o
                      E.templateBtn.setAttribute('aria-expanded', String(o))
                      if (o) E.templateMenu.querySelector('button')?.focus()
                    },
                    { id: 'templateBtn', 'aria-expanded': 'false', 'aria-controls': 'templateMenu', 'aria-haspopup': 'menu' },
                  ),
                  D({
                    id: 'templateMenu',
                    c: 'tmn abs b2 bd2 r2',
                    role: 'menu',
                    hidden: true,
                    onkeydown: (e: KeyboardEvent) => {
                      const it = qa('button[role="menuitem"]', E.templateMenu)
                      const i = it.indexOf(document.activeElement as HTMLElement)
                      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) && it.length) {
                        e.preventDefault()
                        it[
                          e.key === 'Home'
                            ? 0
                            : e.key === 'End'
                              ? it.length - 1
                              : (i + (e.key === 'ArrowDown' ? 1 : -1) + it.length) % it.length
                        ]?.focus()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        E.templateMenu.hidden = true
                        E.templateBtn.setAttribute('aria-expanded', 'false')
                        E.templateBtn.focus()
                      }
                    },
                  }),
                ),
              ),
            ),
            D(
              { id: 'promptConfirm', c: 'pcf r1 f fa fb g6 fw s12', hidden: true },
              SP({ id: 'promptConfirmMsg' }, '劇本已有內容，點處理？'),
              D(
                'f g4',
                B('bxs auth-cta', '取代並備份', () => S.pending && execAct(S.pending, 'replace'), { id: 'confirmReplaceBtn' }),
                B('bxs', '尾段追加', () => S.pending && execAct(S.pending, 'append'), { id: 'confirmAppendBtn' }),
                B(
                  'bxs bg',
                  '取消',
                  () => {
                    E.promptConfirm.hidden = true
                    S.pending = null
                  },
                  { id: 'confirmCancelBtn' },
                ),
              ),
            ),
            D(
              'pes rel r1 bd b0 ov',
              D({ id: 'promptBackdrop', c: 'pbd ins ov pe0', ah: 'true' }),
              h('textarea', {
                id: 'prompt',
                c: 'rel dbk',
                maxLength: 32000,
                'aria-controls': 'atPopup',
                'aria-expanded': 'false',
                placeholder: '描繪畫面、運鏡、光影同聲音。加圖後打 @ 可彈出參考素材清單。',
              }),
            ),
            D({ id: 'tagBar', c: 'tgb f fw g4 fa', hidden: true, 'aria-live': 'polite' }),
            D({ id: 'chipTabs', c: 'ctb f fw', role: 'tablist', al: '導演詞庫分類' }),
            D({ id: 'chipRow', c: 'f fw g4', role: 'tabpanel', 'aria-labelledby': 'tabCat-camera' }),
            D(
              'ccr f',
              L('customChipInput', '新增自訂常用詞'),
              h('input', {
                id: 'customChipInput',
                c: 'fld',
                type: 'text',
                maxLength: 160,
                placeholder: '存入目前分類嘅自訂詞…',
                onkeydown: (e: KeyboardEvent) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addChip()
                  }
                },
              }),
              B('bxs', '+ 存詞', addChip, { id: 'addCustomChipBtn' }),
            ),
          ),
          h(
            'section',
            'dsec f fc',
            D('f fa fb g6 fw', D('stt i2 f fa g6', '畫幅比例'), SP({ id: 'ratioMeta', c: 'sct fm tn i3' }, '1280×720')),
            D({ id: 'ratioGrid', c: 'rg', role: 'radiogroup', al: '影片畫幅比例' }),
            D(
              'dgh f fa fb g6 fw',
              D('stt i2 f fa g6', h('label', { htmlFor: 'durationRange' }, '鏡頭片長')),
              D(null, SP({ id: 'durVal', c: 'dv tn' }, '10'), SP('fm i3', '秒')),
            ),
            D(
              'f fa g8',
              SP('fm i3', '4'),
              h('input', {
                id: 'durationRange',
                c: 'f1',
                type: 'range',
                min: 4,
                max: 30,
                step: 1,
                value: 10,
                oninput: (e: Event) => {
                  OMNI.userPickedDur = true
                  setDur((e.target as HTMLInputElement).value)
                },
              }),
              SP('fm i3', '30'),
            ),
            D({ id: 'durPresets', c: 'dps g4' }),
            D({ id: 'costNote', c: 'cns f fb g6 s11 i3' }, SP(null, 'muse-video-2.0 · 720p · 原生音效'), SP(null, '片長愈長，額度消耗愈高')),
          ),
        ),
        D(
          'rd b2 fs0 f fc fj g6',
          D(
            { id: 'autoMuxPill', c: 'automux-pill f fa fb g6 r1 fm', hidden: true },
            SP({ id: 'autoMuxLabel', c: 'el' }, '✨ 出片自動無損合音'),
            B(
              '!toast-x r1 i2 if fa fj fs0',
              '×',
              () => {
                S.pendingAutoMux = null
                uAutoMuxPill()
              },
              { id: 'clearAutoMuxBtn', al: '取消出片自動合音', t: '取消自動合音' },
            ),
          ),
          B(
            '!nk r1 w1 f fa fb',
            [SP({ id: 'rollBtnLabel' }, '先設定 API Key'), SP({ id: 'rollKbd', c: 'rkd fm r1' }, '⌘↵')],
            () => void startGen({ omitVideos: shouldOmitVideosForProRoll() }),
            { id: 'rollBtn' },
          ),
          D(
            { id: 'rollMeta', c: 'rmt f fa fb g8 fm i2 m0', 'aria-live': 'polite' },
            SP({ id: 'rollSpec', c: 'rstxt el' }, '16:9 · 10s · 0 素材'),
            h(
              'label',
              { c: 'ckl i2 if fa g4 fs0', t: '提交後留喺構圖頁繼續排下一鏡' },
              h('input', {
                id: 'stayOnComposeCheck',
                type: 'checkbox',
                onchange: (e: Event) => {
                  S.stay = (e.target as HTMLInputElement).checked
                  savePrefs()
                },
              }),
              SP(null, '留台連拍'),
            ),
          ),
        ),
      ),
    ),
    h(
      'section',
      { id: 'viewLibrary', c: 'vl full-grid f1 b0', hidden: true, al: '片庫膠卷' },
      D(
        'li f fc',
        D(
          'lh f fb g12 fw',
          D(
            'f fa g12 fw',
            B(
              'bsm lib-back-btn',
              [ci('arrowLeft', 'ci-14'), SP(null, '返回畫布'), h('kbd', 'kh', 'Esc')],
              () => {
                setView('studio')
                E.railLibraryExpandBtn?.focus?.()
              },
              { id: 'libBackToCanvasBtn', t: '關閉全屏片庫，返回導演畫布 (Esc)' },
            ),
            D(
              null,
              h('h1', 'lt', '片庫膠卷'),
              h('p', 'lsb s12 i2', '本機鏡頭與雲端 ', h('code', null, 'GET /videos'), ' 全屏瀏覽；完成片保留 30 日，支援勾選 2 段並排對比與批量下載。'),
            ),
          ),
          D(
            'f g8 fa fw',
            D(
              { c: 'seg b0 bd r2 if fa', role: 'group', al: '檢視模式' },
              B(
                '!sgb r1 if fa i2 nw',
                '列表',
                () => {
                  S.libView = 'list'
                  setSeg(E.libViewList, E.libViewGrid)
                  rLib()
                },
                { id: 'libViewList', ap: 'false' },
              ),
              B(
                '!sgb r1 if fa i2 nw active',
                '卡片',
                () => {
                  S.libView = 'grid'
                  setSeg(E.libViewGrid, E.libViewList)
                  rLib()
                },
                { id: 'libViewGrid', ap: 'true' },
              ),
            ),
            B('bsm bg', [ci('upload', 'ci-13'), SP(null, '匯入片段')], () => E.railImportInput?.click(), {
              id: 'libImportClipBtn',
              t: '匯入本機 MP4 / MOV 片段',
            }),
            B('', [I('ref'), SP(null, '重新載入')], () => fetchLib(true), { id: 'loadLibBtn' }),
          ),
        ),
        D(
          { id: 'libSessionSec', c: 'lib-session-sec f fc g10', hidden: true },
          D(
            'lib-sec-hd f fa fb g8',
            SP('s12 bold', '目前工作階段鏡頭與本機片段'),
            SP('s11 i3', '可勾選 2 段片段直接並排對比'),
          ),
          D({ id: 'libSessionGrid', c: 'rgd lib-session-grid g12' }),
        ),
        D(
          'ltb f fc g10 r2 b1 bd',
          D(
            'f fa g8 fw',
            D({ id: 'libFilterPills', c: 'fpl if fw r1 b0 bd', role: 'group', al: '狀態篩選' }),
            L('libOrder', '排序方式'),
            h(
              'select',
              {
                id: 'libOrder',
                c: 'fld',
                onchange: (e: Event) => {
                  if ((e.target as HTMLSelectElement).value === 'expiring') {
                    if (S.libMore) toast('目前只排已載入影片，建議撳「載入全部」以免漏掉快到期舊片。', 'warn')
                    rLib()
                  } else if (S.libLoaded) fetchLib(true)
                },
              },
              opt('desc', '最新建立', true),
              opt('asc', '最舊建立'),
              opt('expiring', '最快到期優先'),
            ),
            L('libLimit', '每頁筆數'),
            h(
              'select',
              { id: 'libLimit', c: 'fld', onchange: () => S.libLoaded && fetchLib(true) },
              opt('10', '每頁 10 筆'),
              opt('20', '每頁 20 筆', true),
              opt('50', '每頁 50 筆'),
            ),
          ),
          D(
            'f fa g8 fw',
            L('libSearch', '搜尋已載入影片'),
            h('input', {
              id: 'libSearch',
              c: 'fld fgr f1',
              type: 'text',
              placeholder: '搜尋已載入影片劇本、ID 或備註…',
              autocomplete: 'off',
              spellcheck: false,
              oninput: rLib,
            }),
            B('bsm', '載入全部', loadAll, { id: 'loadAllPagesBtn', hidden: true }),
            B(
              'bsm bdn',
              '停止掃描',
              () => {
                S.loadCancel = true
                try {
                  S.libCtrl?.abort()
                } catch {}
              },
              { id: 'cancelLoadAllBtn', hidden: true },
            ),
            L('videoIdInput', '直接輸入影片 ID'),
            h('input', {
              id: 'videoIdInput',
              c: 'fld fgr f1 mono',
              type: 'text',
              placeholder: '或輸入影片 ID 直查（例如 video_abc123）',
              autocomplete: 'off',
              spellcheck: false,
              onkeydown: (e: KeyboardEvent) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  fetchOne(false)
                }
              },
            }),
            B('bsm', '查詢 / 上台', () => fetchOne(false), { id: 'fetchOneBtn' }),
            B('bsm', '直接下載', () => fetchOne(true), { id: 'downloadOneBtn' }),
          ),
        ),
        D(
          { id: 'batchBar', c: 'bb f fa fb g8 fw r1 b2 bd2 s12', hidden: true },
          SP({ id: 'batchMeta', c: 'mono' }, '已選 0 筆'),
          D(
            'f g6 fw fa',
            B(
              'bxs',
              '全選可下載',
              () => {
                fLib().forEach((j) => {
                  if (j.status === 'completed' && ttl(j)?.c !== 'expired') S.libSel[j.id] = true
                })
                rLib()
              },
              { id: 'selVisibleBtn' },
            ),
            B(
              'bxs',
              '選快到期',
              () => {
                S.lib.forEach((j) => {
                  if (j.status === 'completed' && ttl(j)?.c === 'soon') S.libSel[j.id] = true
                })
                rLib()
              },
              { id: 'selExpiringBtn' },
            ),
            B(
              'bxs bg',
              '取消全選',
              () => {
                S.libSel = {}
                rLib()
              },
              { id: 'selClearBtn' },
            ),
            B('bxs ba', '批量下載 MP4', () => runBatch(), { id: 'batchDlBtn', disabled: true }),
            B('bxs bdn', '停止下載', () => S.batchCtrl?.abort(), { id: 'batchCancelBtn', hidden: true }),
          ),
        ),
        D(
          { id: 'libFailBox', c: 'lfb r1 bd s12 f fb g10 fw', hidden: true, role: 'alert' },
          D('lfy f1 f fc g4', SP({ id: 'libFailText' }), D({ id: 'libFailDetails' })),
          B('bxs', '重試失敗項目', () => runBatch(S.failedBatch.map((x) => x.id)), { id: 'retryFailedBatchBtn' }),
        ),
        D(
          { id: 'libStatus', c: 'lst i2 f fa fb g10 fw', 'aria-live': 'polite' },
          SP({ id: 'libStatusText' }, '撳「重新載入」讀取片庫。'),
          SP({ id: 'libMetaCount' }),
        ),
        D({ id: 'reelGrid', c: 'rgd g12' }),
        D(
          { id: 'libEmpty', c: 'lem tac r2 b1 i2 f fc fa g8' },
          h('strong', null, '未載入片庫'),
          SP(null, '請先設定 API Key，再撳「重新載入」。'),
        ),
        D('lmw f fj g8', B('', '載入更多', () => fetchLib(false), { id: 'loadMoreBtn', hidden: true })),
        D(
          { id: 'libCompareBar', c: 'lib-cmp-bar f fa fb g10', hidden: true },
          SP({ id: 'libCompareMeta', c: 'fm s12' }, '已選 2 段 · 可並排對比'),
          D(
            'f fa g6',
            B(
              'ba bsm',
              [ci('columns', 'ci-13'), SP(null, '對比')],
              () => void openStageCompareFromSelection(E.libCompareBtn),
              { id: 'libCompareBtn' },
            ),
            B(
              'bsm bg',
              '清除選取',
              () => {
                CMP.selectedIds = []
                rFilm()
                rLibSession()
                rLib()
              },
              { id: 'libCompareClearBtn' },
            ),
          ),
        ),
      ),
    ),
  )

  const authM = M(
    'authModal',
    'authModalTitle',
    'API 連線設定',
    [
      h(
        'ol',
        'spl s12 i2',
        h(
          'li',
          null,
          '打開 ',
          h('a', { href: 'https://dev.meta.ai', target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' }, 'dev.meta.ai'),
          ' 登入並進入 ',
          h('strong', null, 'Model API → API keys'),
        ),
        h(
          'li',
          null,
          h('strong', null, '影片生成（muse-video-2.0）'),
          '：推薦填 ',
          h('strong', null, 'Muse Code 訂閱 Key'),
          '（唔使燒 PAYG 額度）；',
          h('strong', null, '「✦ 神燈」推理大腦／AI 睇片精寫'),
          '：可另填 ',
          h('strong', null, 'Pay-as-you-go API Key'),
          '（避開 Muse Code ',
          h('code', null, 'client_attestation_denied'),
          ' 限制；留空則沿用上方影片 Key）。收費與額度請以 ',
          h('strong', null, 'dev.meta.ai 帳戶 Billing 頁面'),
          ' 顯示為準。',
        ),
        h(
          'li',
          null,
          '貼入下方 ',
          h('code', null, 'LLM_'),
          ' Key 即會自動背景驗證，通過後撳「',
          h('strong', null, '儲存並關閉'),
          '」即可',
        ),
      ),
      D(
        null,
        h('label', { htmlFor: 'tokenInput', c: 'flb dbk s12' }, '影片生成 API Key（推薦填 Muse Code Key）'),
        D(
          'frw f g6 fa',
          h('input', {
            id: 'tokenInput',
            c: 'fld f1',
            type: 'password',
            placeholder: 'LLM_…',
            autocomplete: 'off',
            spellcheck: false,
            oninput: () => {
              if (pasteVerifyTimer) {
                clearTimeout(pasteVerifyTimer)
                pasteVerifyTimer = null
              }
              const val = E.tokenInput.value.trim()
              if (!/^LLM_[A-Za-z0-9_.-]{10,}$/.test(val) || val === lastAutoTestedTok) return
              const bv = validateBaseUrl(E.baseInput.value)
              if (!bv.ok || (!bv.isBuiltinProxy && !bv.isOfficial)) return
              pasteVerifyTimer = setTimeout(() => {
                pasteVerifyTimer = null
                const cur = E.tokenInput.value.trim()
                if (
                  E.authModal.hidden
                  || cur !== val
                  || E.testConnBtn.hasAttribute('aria-busy')
                ) {
                  return
                }
                lastAutoTestedTok = cur
                void testConn()
              }, 450)
            },
          }),
          B(
            '',
            '顯示',
            () => {
              const s = E.tokenInput.type === 'password'
              E.tokenInput.type = s ? 'text' : 'password'
              E.toggleTokenBtn.textContent = s ? '隱藏' : '顯示'
              if (revTimer) clearTimeout(revTimer)
              if (s) revTimer = setTimeout(resetRev, 15000)
            },
            { id: 'toggleTokenBtn' },
          ),
        ),
        h('label', { htmlFor: 'authGenieKeyInput', c: 'flb dbk s12', s: { marginTop: '10px' } }, '✦ 神燈／AI 睇片 推理大腦 API Key（Pay-as-you-go，可選）'),
        D(
          'frw f g6 fa',
          h('input', {
            id: 'authGenieKeyInput',
            c: 'fld f1',
            type: 'password',
            placeholder: 'LLM_…（留空則沿用上方影片 Key）',
            autocomplete: 'off',
            spellcheck: false,
            oninput: () => {
              if (pasteVerifyTimer) {
                clearTimeout(pasteVerifyTimer)
                pasteVerifyTimer = null
              }
              const prim = E.tokenInput.value.trim()
              const gVal = E.authGenieKeyInput.value.trim()
              const keyRe = /^LLM_[A-Za-z0-9_.-]{10,}$/
              if (!keyRe.test(prim) || !keyRe.test(gVal) || gVal === prim) return
              const sig = `${prim}|${gVal}`
              if (sig === lastAutoTestedDual) return
              const bv = validateBaseUrl(E.baseInput.value)
              if (!bv.ok || (!bv.isBuiltinProxy && !bv.isOfficial)) return
              pasteVerifyTimer = setTimeout(() => {
                pasteVerifyTimer = null
                if (
                  E.authModal.hidden
                  || E.tokenInput.value.trim() !== prim
                  || E.authGenieKeyInput.value.trim() !== gVal
                  || E.testConnBtn.hasAttribute('aria-busy')
                ) {
                  return
                }
                lastAutoTestedTok = prim
                lastAutoTestedDual = sig
                void testConn()
              }, 450)
            },
          }),
          B(
            '',
            '顯示',
            () => {
              const s = E.authGenieKeyInput.type === 'password'
              E.authGenieKeyInput.type = s ? 'text' : 'password'
              E.toggleGenieTokenBtn.textContent = s ? '隱藏' : '顯示'
              if (revGenieTimer) clearTimeout(revGenieTimer)
              if (s) revGenieTimer = setTimeout(resetRev, 15000)
            },
            { id: 'toggleGenieTokenBtn' },
          ),
        ),
        h('label', 'ckr ckg if fa s12 i2', h('input', { id: 'rememberCheck', type: 'checkbox' }), ' 喺呢部瀏覽器記住（共用電腦唔好勾）'),
        h('p', 'fht fhtp s12 i2', '唔勾「記住」時只暫存於今次分頁記憶體；預設經內建同源代理安全直轉 api.meta.ai，絕不儲存你的 Key。'),
      ),
      h(
        'details',
        { id: 'advBaseDetails', c: 'adv bd r1 b0' },
        h('summary', null, '進階設定：連線方式與自訂 API 網址（預設免 CORS 代理）'),
        h(
          'label',
          'ckr if fa s12 i2',
          h('input', {
            id: 'useBuiltinProxyCheck',
            type: 'checkbox',
            checked: true,
            onchange: (e: Event) => {
              const checked = (e.target as HTMLInputElement).checked
              E.baseInput.value = checked ? BUILTIN_PROXY_PATH : OFFICIAL_BASE_URL
              E.customHostAck.checked = false
              syncBW()
            },
          }),
          ' 使用內建同源代理（',
          h('code', null, '/api/meta/v1'),
          '，免 CORS · BYOK 直轉 api.meta.ai）',
        ),
        D(
          'adh f fa fb fw g6',
          h('label', { htmlFor: 'baseInput', c: 'flb dbk s12', s: { margin: 0 } }, 'API 網址'),
          D(
            'f g4 fw',
            B(
              'bxs bg',
              '內建代理 (/api/meta/v1)',
              () => {
                E.baseInput.value = BUILTIN_PROXY_PATH
                E.customHostAck.checked = false
                syncBW()
              },
              { id: 'useBuiltinBaseBtn' },
            ),
            B(
              'bxs bg',
              '官方直連',
              () => {
                E.baseInput.value = OFFICIAL_BASE_URL
                E.customHostAck.checked = false
                syncBW()
              },
              { id: 'resetBaseBtn' },
            ),
          ),
        ),
        h('input', { id: 'baseInput', c: 'fld adu w1 mono', type: 'text', value: DEFAULT_BASE_URL, spellcheck: false, oninput: syncBW }),
        h(
          'p',
          'fht fhtp s12 i2',
          '內建同源代理：',
          h('code', null, BUILTIN_PROXY_PATH),
          '；官方直連：',
          h('code', null, OFFICIAL_BASE_URL),
          '。唔准夾帶 query / hash，非本機明文 ',
          h('code', null, 'http://'),
          ' 會被攔截。',
        ),
        h(
          'label',
          { id: 'customHostAckRow', c: 'ckr ckw if fa s12', hidden: true },
          h('input', { id: 'customHostAck', type: 'checkbox' }),
          ' 我明白 API Key 會直接傳送到上述非官方／本機代理主機',
        ),
      ),
      D({ id: 'pingResult', c: 'pr bd r1 b0 i2', hidden: true, role: 'status' }),
    ],
    [
      B(
        'bdn bsm',
        '清除並忘記 Key',
        async () => {
          if (!(await askConfirm('清除並忘記 API Key', '確定清除 API Key、自訂代理位址、片庫暫存同日誌紀錄？', '徹底清除'))) return
          authEpoch += 1
          try {
            verifyCtrl?.abort()
          } catch {}
          verifyCtrl = null
          Object.assign(S, {
            token: '',
            remember: false,
            verified: false,
            verifySig: null,
            baseUrl: DEFAULT_BASE_URL,
            ack: false,
            lib: [],
            libLoaded: false,
            libCursor: null,
            libMore: false,
            libSel: {},
            posters: {},
            logs: [],
            logTrunc: false,
            logDirty: true,
            taste: { picks: [], notes: [] },
            genieProps: [],
            genieSel: 0,
            genieToken: '',
            genieBase: '',
            genieVerified: false,
            genieVerifySig: null,
            genieAckOrigin: '',
            pendingAutoMux: null,
          })
          const oldV = S.videos.slice()
          const oldA = S.audios.slice()
          const oldP = S.prevVideo
          S.videos = []
          S.audios = []
          S.prevVideo = null
          S.refTab = 'image'
          oldV.forEach(maybeRevokeBlob)
          oldA.forEach(maybeRevokeBlob)
          if (oldP) maybeRevokeBlob(oldP)
          E.tokenInput.value = ''
          E.authGenieKeyInput.value = ''
          E.rememberCheck.checked = false
          E.baseInput.value = DEFAULT_BASE_URL
          E.useBuiltinProxyCheck.checked = true
          E.genieBaseInput.value = ''
          E.genieKeyInput.value = ''
          if (draftTimer) {
            clearTimeout(draftTimer)
            draftTimer = null
          }
          const [r1, r2, r3, r4, r5, r6, r7] = [
            ls.d(K.tok),
            ls.d(K.base),
            ls.d(K.draft),
            ls.d(K.taste),
            ls.d(K.verified),
            ls.d(K.genieTok),
            ls.d(K.genieBase),
          ]
          await Promise.all([idb(idbD, 'refs', 'clr'), idb(idbP, 'posters', 'clr')])
          uAuth()
          OMNI.castId = ''
          OMNI.castLoadedImages = false
          OMNI.visionPrompt = ''
          OMNI.motionSummary = ''
          OMNI.pipeVisible = false
          lastAutoTestedTok = ''
          lastAutoTestedDual = ''
          syncAllMedia()
          rCanvasCast()
          rOmniPipe()
          rDirectorCanvas()
          rLib()
          uGenieTaste()
          closeDlg(E.authModal)
          const bad = !r1.ok || !r2.ok || !r3.ok || !r4.ok || !r5.ok || !r6.ok || !r7.ok
          toast(bad ? '記憶體已清，但瀏覽器阻擋清除本地儲存' : '已徹底清除 API Key 同暫存', bad ? 'warn' : 'ok')
        },
        { id: 'forgetTokenBtn' },
      ),
      B(
        'bsm bg',
        '🔌 連接 MCP Agent',
        () => {
          closeDlg(E.authModal, true)
          openMcpGuide(true)
        },
        { id: 'authOpenMcpBtn', t: '檢視本機 stdio 與遠端 HTTP (/api/mcp) AI Agent 接入設定' },
      ),
      D('mfr f g8', B('', '驗證連線', testConn, { id: 'testConnBtn' }), B('ba', '儲存並關閉', saveAuthM, { id: 'saveAuthBtn' })),
    ],
  )

  const confM = M(
    'confirmModal',
    'confirmTitle',
    '請確認操作',
    h('p', { id: 'confirmBody', c: 'fht s12 i2' }),
    D('mfr f g8', B('', '取消', () => finishConfirm(false), { id: 'confirmNoBtn' }), B('ba', '確認', () => finishConfirm(true), { id: 'confirmYesBtn' })),
    'ms2',
  )

  const lbM = M(
    'lightboxModal',
    'lightboxTitle',
    '@Image1',
    [
      D(
        'lbs bd r1 f fa fj ov',
        h('img', { id: 'lightboxImg', alt: '' }),
        h('video', { id: 'lightboxVideo', controls: true, playsInline: true, preload: 'metadata', hidden: true }),
        h('audio', { id: 'lightboxAudio', controls: true, preload: 'metadata', hidden: true }),
        SP({ id: 'lightboxNote', c: 's12 i2 tac', hidden: true, s: { padding: '24px' } }),
      ),
      D({ id: 'lightboxMeta', c: 'lbm f fw g12 i2' }),
      D(
        { id: 'lightboxFfBox', c: 'ffbox f fc', hidden: true },
        D(
          'f fa fb g6 fw',
          SP({ id: 'lightboxFfTitle', c: 's11 bold' }, '建議轉檔（嚴格 24fps CFR · 720p · 無旋轉 · 補齊整段 48kHz 音軌）'),
          D(
            'f fa g4 fw',
            B('bxs ba', '⚡ 一鍵自動轉 MP4', () => void transcodeLightboxVideo(false), { id: 'autoTranscodeBtn', hidden: true }),
            B('bxs', '🔇 去原聲轉純動作 MP4', () => void transcodeLightboxVideo(true), { id: 'muteTranscodeBtn', hidden: true }),
            B('bxs', '🎵 合入音訊', () => void openMuxForLightboxVideo(), { id: 'lbMuxAudioBtn', hidden: true }),
            B(
              'bxs',
              '合併分開音訊',
              () => {
                const isPrev = S.lbKind === 'prev'
                const item = isPrev ? S.prevVideo : S.videos[S.lbIdx]
                if (!item?.file) {
                  toast('請先加入本機畫面檔，再揀對應音訊合併', 'warn')
                  return
                }
                S.pendingDash = {
                  file: item.file,
                  target: isPrev ? 'prev' : 'ref',
                  replaceId: item.id,
                }
                E.vidDashAudioInput.click()
              },
              { id: 'mergeDashAudioBtn', hidden: true },
            ),
            B('bxs', '複製轉檔指令', () => copyTxt(E.lightboxFfCmd.textContent, 'ffmpeg 指令'), { id: 'copyFfmpegBtn' }),
          ),
        ),
        D({ id: 'lightboxProg', c: 'ffprog', hidden: true, role: 'status' }),
        h('pre', { id: 'lightboxFfCmd', c: 'ffcmd' }),
      ),
    ],
    [
      B(
        'bdn',
        '移除此圖片',
        () => {
          const i = S.lbIdx
          const k = S.lbKind
          closeDlg(E.lightboxModal, true)
          if (k === 'prev') clearPrevVideo()
          else if (k === 'video' && i >= 0) removeVid(i)
          else if (k === 'audio' && i >= 0) removeAud(i)
          else if (i >= 0) removeRef(i)
        },
        { id: 'lightboxRmBtn' },
      ),
      D(
        'mfr f g8',
        B(
          'ba',
          '插入標籤到劇本',
          () => {
            const i = S.lbIdx
            const k = S.lbKind
            closeDlg(E.lightboxModal)
            if (k === 'prev') insAt(E.prompt, 'the previous video', true)
            else if (k === 'video' && i >= 0) insAt(E.prompt, `@Video${i + 1}`, true)
            else if (k === 'audio' && i >= 0) insAt(E.prompt, `@Audio${i + 1}`, true)
            else if (i >= 0) insAt(E.prompt, `@Image${i + 1}`, true)
          },
          { id: 'lightboxInsertBtn' },
        ),
      ),
    ],
    'mlg',
  )

  const expM = M(
    'promptExpandModal',
    'promptExpandTitle',
    ['展開劇本編輯器 · ', SP({ id: 'expandCount', c: 'ecl mono i2' }, '0 / 32000')],
    [
      D(
        'pes exs rel r1 bd b0 ov',
        D({ id: 'expandBackdrop', c: 'pbd ins ov pe0', ah: 'true' }),
        L('promptExpandTa', '展開劇本內容'),
        h('textarea', {
          id: 'promptExpandTa',
          c: 'rel dbk',
          maxLength: 32000,
          'aria-controls': 'atPopup',
          'aria-expanded': 'false',
          placeholder: '喺度暢快撰寫長篇分鏡、時間碼段落同音效描述…',
        }),
      ),
      D({ id: 'expandTagBar', c: 'tgb f fw g4 fa', 'aria-live': 'polite' }),
    ],
    [SP('fht s12 i2', '改動即時同步到控制台並自動存草稿；打 @ 可選參考素材。'), D('mfr f g8', B('ba', '完成返回', () => closeDlg(E.promptExpandModal)))],
    'mlg',
  )

  let mcpTab: 'http' | 'stdio' = 'http'

  const getMcpConfigText = (mode: 'http' | 'stdio'): string => {
    const origin =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : 'https://your-worker.workers.dev'
    if (mode === 'stdio') {
      return JSON.stringify(
        {
          mcpServers: {
            'muse-video-2': {
              command: 'node',
              args: ['/path/to/muse-video-2/dist/mcp-stdio.mjs'],
              env: {
                MUSE_API_KEY: '<YOUR_MUSE_CODE_API_KEY>',
                MUSE_GENIE_API_KEY: '<OPTIONAL_PAYG_GENIE_KEY>',
              },
            },
          },
        },
        null,
        2,
      )
    }
    return JSON.stringify(
      {
        mcpServers: {
          'muse-video-2': {
            type: 'http',
            url: `${origin}/api/mcp`,
            headers: {
              Authorization: 'Bearer <YOUR_MUSE_CODE_API_KEY>',
              'X-Muse-Genie-Key': '<OPTIONAL_PAYG_GENIE_KEY>',
            },
          },
        },
      },
      null,
      2,
    )
  }

  const rMcpGuide = () => {
    if (!E.mcpConfigPre) return
    const isHttp = mcpTab === 'http'
    const origin =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : 'https://your-worker.workers.dev'
    if (E.mcpTabHttpBtn) {
      E.mcpTabHttpBtn.classList.toggle('active', isHttp)
      E.mcpTabHttpBtn.setAttribute('aria-selected', String(isHttp))
    }
    if (E.mcpTabStdioBtn) {
      E.mcpTabStdioBtn.classList.toggle('active', !isHttp)
      E.mcpTabStdioBtn.setAttribute('aria-selected', String(!isHttp))
    }
    if (E.mcpModeDesc) {
      E.mcpModeDesc.textContent = isHttp
        ? `遠端 Streamable HTTP 端點：${origin}/api/mcp（支援 Cloudflare Workers 與本機 Node；採 BYOK 標頭 Authorization: Bearer 與選填 X-Muse-Genie-Key，內建 8 個雲端安全工具，拒絕本機路徑）。`
        : '本機極速 stdio CLI：先於專案目錄執行 pnpm build:mcp 建置 dist/mcp-stdio.mjs，再以 node <repo>/dist/mcp-stdio.mjs 接入（完整 16 個工具：含本機 ffmpeg 24fps 靜音轉檔、yt-dlp 抓 IG/TikTok/YT 連結、無損合音、muse_compare_clips 成片並排對比、muse_download_video 與一條龍 muse_motion_transfer_pipeline）。'
    }
    if (E.mcpCfgLabel) {
      E.mcpCfgLabel.textContent = isHttp
        ? 'MCP 客戶端設定（遠端 HTTP · 安全佔位符，絕不嵌入你嘅真實金鑰）'
        : 'MCP 客戶端設定（本機 stdio CLI · 安全佔位符，請替換本機路徑與金鑰）'
    }
    E.mcpConfigPre.textContent = getMcpConfigText(mcpTab)
  }

  const openMcpGuide = (scrollToMcp = false) => {
    rMcpGuide()
    openDlg(E.shortcutsModal, scrollToMcp ? E.mcpTabHttpBtn : null)
    if (scrollToMcp && E.helpMcpSec) {
      requestAnimationFrame(() => {
        E.helpMcpSec?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
    }
  }

  const MCP_CLOUD_TOOLS: Array<[string, string]> = [
    ['muse_health', '查運行環境、工具清單與授權狀態'],
    ['muse_build_motion_prompt', '3 模式正向鏡頭單（支援純人設＋換造型）'],
    ['muse_plan_director_intent', '6 意圖自動路由規劃'],
    ['muse_create_video', '建立 720p 影片（script_only_i2v 省原片秒數）'],
    ['muse_get_video', '查詢單一影片生成進度與結果'],
    ['muse_list_videos', '列出帳戶片庫記錄'],
    ['muse_upload_file', '上傳媒體至 Meta Files API'],
    ['muse_analyze_motion', '雙 Key AI 睇片關鍵幀分析'],
  ]

  const MCP_LOCAL_TOOLS: Array<[string, string]> = [
    ['muse_inspect_media', '檢測 FPS / 720p / 旋轉 / 音軌覆蓋'],
    ['muse_resolve_video_url', 'yt-dlp 抓社群連結＋24fps 靜音轉檔與拆音'],
    ['muse_transcode_video', '兩段式嚴格 24/1 CFR 720p MP4（可靜音）'],
    ['muse_extract_audio', '分離原片 BGM（44.1kHz WAV / MP3）'],
    ['muse_mux_audio', '-c:v copy 無損取代或混音合入音訊'],
    ['muse_download_video', '下載成片 MP4（可一併無損合回 BGM）'],
    ['muse_motion_transfer_pipeline', '一條龍角色驅動＋輪詢＋下載＋自動合音'],
    ['muse_compare_clips', '原片 vs 成片多幀並排對比長圖＋音量／爆音指標報告'],
  ]

  const kbdM = M(
    'shortcutsModal',
    'shortcutsTitle',
    '鍵盤快捷鍵與 🔌 MCP Agent 接入',
    [
      D({ id: 'kbdList', c: 'f fc g6' }),
      h(
        'section',
        { id: 'helpMcpSec', c: 'mcp-sec f fc g10' },
        D(
          'f fa fb g8 fw',
          D('f fa g6', SP('s13 bold', '🔌 MCP Agent 接入'), SP('spb ok', 'MCP 2025-03-26')),
          D(
            { c: 'mcp-tabs f fa g4', role: 'tablist', al: 'MCP 傳輸模式' },
            B(
              '!mcp-tab active',
              '☁ 遠端 HTTP (/api/mcp)',
              () => {
                mcpTab = 'http'
                rMcpGuide()
              },
              { id: 'mcpTabHttpBtn', role: 'tab', 'aria-selected': 'true' },
            ),
            B(
              '!mcp-tab',
              '💻 本機 stdio CLI',
              () => {
                mcpTab = 'stdio'
                rMcpGuide()
              },
              { id: 'mcpTabStdioBtn', role: 'tab', 'aria-selected': 'false' },
            ),
          ),
        ),
        h('p', { id: 'mcpModeDesc', c: 'fht s12 i2' }),
        D(
          'mcp-cfg-box f fc g6',
          D(
            'f fa fb g8 fw',
            SP({ id: 'mcpCfgLabel', c: 's11 i2 bold' }, 'MCP 客戶端設定'),
            B(
              'bxs ba',
              '複製設定 JSON',
              () => copyTxt(E.mcpConfigPre?.textContent || '', 'MCP 設定 JSON'),
              { id: 'mcpCopyCfgBtn' },
            ),
          ),
          h('pre', { id: 'mcpConfigPre', c: 'mcp-pre mono' }),
        ),
        D(
          'mcp-grid',
          D(
            'mcp-col f fc g6',
            SP('s12 bold i2', '☁ 8 個雲端安全工具（HTTP + stdio）'),
            ...MCP_CLOUD_TOOLS.map(([nm, desc]) =>
              D('mcp-trow f fc', SP('mono s11 mcp-tnm', nm), SP('s11 i3', desc)),
            ),
          ),
          D(
            'mcp-col f fc g6',
            D(
              'f fa fb g6 fw',
              SP('s12 bold i2', '💻 8 個本機原生媒體工具（僅 stdio）'),
              B(
                'bxs ba',
                '🆚 打開成片對比',
                () => {
                  closeDlg(E.shortcutsModal, true)
                  void openCompareModal(E.shortcutsBtn)
                },
                { id: 'mcpOpenCompareBtn', t: '直接於中央舞台使用 muse_compare_clips 成片並排對比' },
              ),
            ),
            ...MCP_LOCAL_TOOLS.map(([nm, desc]) =>
              D('mcp-trow f fc', SP('mono s11 mcp-tnm', nm), SP('s11 i3', desc)),
            ),
          ),
        ),
        D(
          'mcp-meta f fc g4 s11 i3',
          D(
            'f fa g6 fw',
            SP('bold i2', 'Resources（3）：'),
            SP('mono', 'muse://specs/video-constraints'),
            SP('mono', 'muse://specs/transfer-modes'),
            SP('mono', 'muse://health'),
          ),
          D(
            'f fa g6 fw',
            SP('bold i2', 'Prompts（2）：'),
            SP('mono', 'motion_transfer_director'),
            SP('mono', 'decoupled_shoot_workflow'),
          ),
        ),
      ),
    ],
    D('mfr f g8', B('ba', '明白', () => closeDlg(E.shortcutsModal))),
    'mlg',
  )

  const genieM = M(
    'genieModal',
    'genieModalTitle',
    '✦ 神燈直覺導演（單一 Key 三引擎）',
    [
      D(
        'f fa fb g8 fw',
        D(
          'f fa g6 fw',
          L('genieModelSel', '推理模型'),
          h(
            'select',
            { id: 'genieModelSel', c: 'fld', onchange: (e: Event) => (S.genieModel = (e.target as HTMLSelectElement).value) },
            opt('muse-ember-1.1', 'muse-ember-1.1', true),
            opt('muse-spark-1.3', 'muse-spark-1.3'),
          ),
          B('bxs', '偵測模型（零費用）', probeGenieModels, { id: 'genieProbeBtn' }),
        ),
        D(
          'f fa g6',
          SP({ id: 'genieTasteMeta', c: 'fm i3' }, '本地品味記憶：0 筆'),
          B(
            'bxs bg',
            '清除記憶',
            () => {
              S.taste = { picks: [], notes: [] }
              ls.d(K.taste)
              uGenieTaste()
              toast('已清除本地品味記憶')
            },
            { id: 'genieClearTasteBtn', hidden: true },
          ),
        ),
      ),
      D({ id: 'genieMediaCtx', c: 'mctx', hidden: true }),
      h('textarea', {
        id: 'genieIdea',
        c: 'fld gnm w1',
        maxLength: 2000,
        placeholder: '隨口講一句感覺（例如：凌晨三點旺角落完雨，孤獨但最後有少少希望），或留空直接讀取現有分鏡參考圖…',
      }),
      h(
        'details',
        'adv bd r1 b0',
        h('summary', null, '推理大腦設定（選填：預設沿用上方 Meta Key；若遇 Muse Code 訂閱限制可改填獨立 PAYG Key 或本機 Ollama）'),
        D(
          'f fc g6',
          L('genieBaseInput', '獨立推理 API 網址'),
          h('input', {
            id: 'genieBaseInput',
            c: 'fld mono w1',
            type: 'text',
            placeholder: '留空沿用主設定，或填 http://127.0.0.1:11434/v1 (Ollama)',
            spellcheck: false,
            oninput: (e: Event) => {
              const val = (e.target as HTMLInputElement).value.trim()
              S.genieBase = val
              S.genieVerified = false
              S.genieVerifySig = null
            },
            onchange: (e: Event) => {
              const val = (e.target as HTMLInputElement).value.trim()
              S.genieBase = val
              if (S.remember) {
                if (!val) ls.d(K.genieBase)
                else if (validateBaseUrl(val).ok) ls.s(K.genieBase, val)
              }
            },
          }),
          L('genieKeyInput', '獨立推理 API Key'),
          h('input', {
            id: 'genieKeyInput',
            c: 'fld mono w1',
            type: 'password',
            placeholder: '選填：獨立 PAYG Key（與連線設定同步；本機 Ollama 可留空）',
            autocomplete: 'off',
            spellcheck: false,
            oninput: (e: Event) => {
              const val = (e.target as HTMLInputElement).value.trim()
              S.genieToken = val
              S.genieVerified = false
              S.genieVerifySig = null
              if (E.authGenieKeyInput && E.authGenieKeyInput.value !== val) {
                E.authGenieKeyInput.value = val
              }
              uAuth()
            },
            onchange: (e: Event) => {
              const val = (e.target as HTMLInputElement).value.trim()
              S.genieToken = val
              if (E.authGenieKeyInput && E.authGenieKeyInput.value !== val) {
                E.authGenieKeyInput.value = val
              }
              if (S.remember) {
                if (val) ls.s(K.genieTok, val)
                else ls.d(K.genieTok)
              }
              uAuth()
            },
          }),
        ),
      ),
      h(
        'details',
        'adv bd r1 b0',
        h('summary', null, '硬事實小卡（選填：角色名 / 服裝 / 對白 / 連戲，或載入 .md）'),
        D(
          'f fc g6',
          D(
            'f fa fb g6 fw',
            SP('s11 i3', '只放硬事實（免接 Notion OAuth / CORS），視覺風格交俾分鏡參考圖。'),
            h(
              'label',
              'btn bxs fs0',
              '載入 .md/.txt',
              h('input', {
                id: 'genieMdFile',
                type: 'file',
                accept: '.md,.txt,text/markdown,text/plain',
                hidden: true,
                onchange: (e: Event) => {
                  const input = e.target as HTMLInputElement
                  const f = input.files?.[0]
                  if (!f) return
                  const fr = new FileReader()
                  fr.onload = () => {
                    E.genieFacts.value = String(fr.result || '').slice(0, 8000)
                    toast(`已載入 ${f.name}`, 'ok')
                  }
                  fr.readAsText(f)
                  input.value = ''
                },
              }),
            ),
          ),
          h('textarea', {
            id: 'genieFacts',
            c: 'fld gnm w1',
            maxLength: 8000,
            placeholder: '例如：主角叫 Mina（綁定 @Image1），軍綠色乾濕褸；對白：「好耐冇見。」',
          }),
        ),
      ),
      D(
        'f fa g8 fw',
        B('ba', '✦ 讀心出 3 方向（2 穩陣 + 1 野卡）', runGenieBrain, { id: 'genieBrainBtn' }),
        B('bsm', '免推理直生首幀 (~$0.01)', directGenieKf, { id: 'genieDirectKfBtn' }),
        B('bsm', '一次生 3 張首幀 (~$0.03)', () => genGenieKf([0, 1, 2]), { id: 'genieGenAllImgsBtn', hidden: true }),
      ),
      D({ id: 'genieStat', c: 'gns', hidden: true, role: 'status' }),
      D({ id: 'genieCards', c: 'gng' }),
      D(
        { id: 'geniePatchRow', c: 'f g6 fw', hidden: true },
        L('geniePatchInput', '局部微調'),
        h('input', {
          id: 'geniePatchInput',
          c: 'fld f1 fgr',
          type: 'text',
          maxLength: 300,
          placeholder: '唔啱 feel？講一句局部微調已選中方向（例如：再慢少少、轉 9:16、加多啲雨聲）',
          onkeydown: (e: KeyboardEvent) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              patchGenieSel()
            }
          },
        }),
        B('bsm', '微調選定方向', patchGenieSel, { id: 'geniePatchBtn' }),
      ),
    ],
    [
      SP('fht s12 i2', '提示：推理與生圖用同一把 LLM_ Key；「採用入台」只填入劇本與首幀，唔會自動扣影片算圖額度。'),
      D('mfr f g8', B('', '關閉', () => closeDlg(E.genieModal))),
    ],
    'mlg',
  )

  const motionM = M(
    'motionModal',
    'motionModalTitle',
    '⚡ 一鍵角色驅動 · 角色庫工作室',
    [
      // Step 1: Cast Library
      D(
        'mt-sec f fc',
        D(
          'f fa fb g8 fw',
          D('mt-shd f fa', SP('mt-num', '1'), SP(null, '揀自家角色（角色庫 · 本機永久儲存）')),
          D(
            'f fa g6',
            B('bxs', '+ 新增角色', () => openMtCastForm(null), { id: 'mtAddCastBtn' }),
            B('bxs bg', '臨時揀 1 張圖', () => E.mtTempImgInput.click(), { id: 'mtQuickTempBtn' }),
          ),
        ),
        h('input', {
          id: 'mtTempImgInput',
          type: 'file',
          accept: MIME_OK.join(',') + ',.ico',
          hidden: true,
          onchange: async (e: Event) => {
            const inp = e.target as HTMLInputElement
            const f = inp.files?.[0]
            inp.value = ''
            if (!f) return
            try {
              MT.tempImage = await fileToCastImage(f)
              MT.selCastId = '__temp__'
              reconcileMotionModes()
              rMtCast()
              rMtStrategy()
              syncMtPrompt()
              rMtFooter()
              toast(`已載入臨時角色圖：${f.name}`, 'ok')
            } catch (err: any) {
              toast(err?.message || String(err), 'err')
            }
          },
        }),
        D({ id: 'mtCastStrip', c: 'cast-strip' }),
        D(
          {
            id: 'mtCastForm',
            c: 'cast-form f fc',
            hidden: true,
            ondragover: (e: DragEvent) => {
              if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault()
            },
            ondrop: (e: DragEvent) => {
              if (![...(e.dataTransfer?.types || [])].includes('Files')) return
              e.preventDefault()
              if (e.dataTransfer?.files) void addCastFormImages(e.dataTransfer.files)
            },
          },
          D(
            'f fa fb g6',
            SP({ id: 'mtFormTitle', c: 's12 bold' }, '新增自家角色到角色庫'),
            B(
              'bxs bg',
              '取消',
              () => {
                const closeSheet = MT.castOnlyReturn
                MT.formOpen = false
                MT.editingId = null
                rMtCastForm()
                if (closeSheet) closeDlg(E.motionModal)
              },
            ),
          ),
          D(
            'f fc g4',
            h('label', { htmlFor: 'mtFormName', c: 's11 i2' }, '角色名稱 *'),
            h('input', {
              id: 'mtFormName',
              c: 'fld w1',
              type: 'text',
              maxLength: 60,
              placeholder: '例：Ada / Mina / 阿星',
              oninput: (e: Event) => {
                MT.formName = (e.target as HTMLInputElement).value
              },
            }),
          ),
          D(
            'f fc g4',
            h('label', { htmlFor: 'mtFormPersona', c: 's11 i2 bold' }, '角色性格與神態提示詞（鎖定表情、眼神與氣質）'),
            h('input', {
              id: 'mtFormPersona',
              c: 'fld w1',
              type: 'text',
              maxLength: 400,
              placeholder: '例：高冷威嚴、眼神銳利淡漠、嘴角克制微揚，舉止從容',
              oninput: (e: Event) => {
                MT.formPersona = (e.target as HTMLInputElement).value
              },
            }),
          ),
          D(
            'f fc g4',
            h('label', { htmlFor: 'mtFormTraits', c: 's11 i2' }, '預設圖外觀備註（選填；上傳新造型圖時會自動以新圖為準）'),
            h('input', {
              id: 'mtFormTraits',
              c: 'fld w1',
              type: 'text',
              maxLength: 400,
              placeholder: '例：黑色齊肩短髮、銀色耳環（可留空，每次按新造型圖為準）',
              oninput: (e: Event) => {
                MT.formTraits = (e.target as HTMLInputElement).value
              },
            }),
          ),
          D(
            'f fc g6',
            D(
              'f fa fb g6 fw',
              D('f fa g6', SP('s11 i2', '預設頭像／定裝圖（選填，可留空）'), SP({ id: 'mtFormImgCount', c: 'fm i3' }, '0 / 3 張')),
              B('bxs', '+ 選預設圖', () => E.mtCastImgInput.click(), { id: 'mtFormAddImgBtn' }),
            ),
            h('input', {
              id: 'mtCastImgInput',
              type: 'file',
              accept: MIME_OK.join(',') + ',.ico',
              multiple: true,
              hidden: true,
              onchange: (e: Event) => {
                const inp = e.target as HTMLInputElement
                if (inp.files) void addCastFormImages(inp.files)
                inp.value = ''
              },
            }),
            D({ id: 'mtFormImgList', c: 'cast-imgs' }),
          ),
          D(
            'f fa fb g6 fw',
            SP({ id: 'mtFormVoiceMeta', c: 's11 i2' }, '未上傳專屬聲線（選填，≤ 15 MiB）'),
            D(
              'f fa g4',
              B('bxs', '🎙 上傳聲線', () => E.mtCastVoiceInput.click(), { id: 'mtFormVoiceBtn' }),
              B(
                'bxs bg',
                '移除聲線',
                () => {
                  MT.formVoice = null
                  rMtCastForm()
                },
                { id: 'mtFormClearVoiceBtn', hidden: true },
              ),
            ),
            h('input', {
              id: 'mtCastVoiceInput',
              type: 'file',
              accept: 'audio/wav,audio/mpeg,audio/ogg,audio/flac,audio/mp4,audio/x-m4a,.wav,.mp3,.ogg,.flac,.m4a',
              hidden: true,
              onchange: async (e: Event) => {
                const inp = e.target as HTMLInputElement
                const f = inp.files?.[0]
                inp.value = ''
                if (!f) return
                MT.castFileBusy += 1
                rMtCastForm()
                try {
                  MT.formVoice = await fileToCastVoice(f)
                  toast(`已載入角色聲線：${f.name}`, 'ok')
                } catch (err: any) {
                  toast(err?.message || String(err), 'err')
                } finally {
                  MT.castFileBusy = Math.max(0, MT.castFileBusy - 1)
                  rMtCastForm()
                }
              },
            }),
          ),
          h('audio', { id: 'mtFormVoicePreview', c: 'cast-vprev', controls: true, preload: 'metadata', hidden: true }),
          D(
            { c: 'f fa g6', s: { justifyContent: 'flex-end' } },
            B('bsm ba', '儲存角色', () => void saveMtCastForm(), { id: 'mtFormSaveBtn' }),
          ),
        ),
      ),

      // Step 2: Driving Motion Video
      D(
        'mt-sec f fc',
        D(
          'f fa fb g8 fw',
          D('mt-shd f fa', SP('mt-num', '2'), SP(null, '動作來源影片（IG Reel / TikTok / YouTube 連結或原片）')),
          SP({ id: 'mtCookiesTip', c: 's11 i3' }),
        ),
        D(
          'f fa g6 fw',
          L('mtUrlInput', '動作來源影片連結'),
          h('input', {
            id: 'mtUrlInput',
            c: 'fld f1 fgr mono',
            type: 'text',
            placeholder: '貼上 IG Reel / TikTok / YouTube / 公開 MP4 連結…',
            autocomplete: 'off',
            spellcheck: false,
            onkeydown: (e: KeyboardEvent) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void processMotionUrl()
              }
            },
          }),
          B('bsm ba', '自動抓取並處理', () => void processMotionUrl(), { id: 'mtResolveBtn' }),
        ),
        D(
          {
            id: 'mtDropZone',
            c: 'mt-drop f fa fb g8 fw',
            ondragover: (e: DragEvent) => {
              if (![...(e.dataTransfer?.types || [])].includes('Files')) return
              e.preventDefault()
              E.mtDropZone.classList.add('do')
            },
            ondragleave: (e: DragEvent) => {
              if (!E.mtDropZone.contains(e.relatedTarget as Node | null)) {
                E.mtDropZone.classList.remove('do')
              }
            },
            ondrop: (e: DragEvent) => {
              if (![...(e.dataTransfer?.types || [])].includes('Files')) return
              e.preventDefault()
              E.mtDropZone.classList.remove('do')
              if (MT.busy) {
                toast('影片處理中，請稍候完成再拖入新片', 'warn')
                return
              }
              if (e.dataTransfer?.files) void processMotionFiles(e.dataTransfer.files)
            },
          },
          SP('s11 i2', '或直接拖入本機原片（.mp4 / .mov，支援同時拖入分離的畫面＋音訊檔），自動轉成去原聲 24fps 720p 純動作影片並獨立分離音軌'),
          B('bxs', '選取原片檔案', () => E.mtVidFileInput.click(), { id: 'mtPickVidBtn' }),
          h('input', {
            id: 'mtVidFileInput',
            type: 'file',
            accept: 'video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,audio/mp4,audio/x-m4a,.m4a,.wav,.mp3',
            multiple: true,
            hidden: true,
            onchange: (e: Event) => {
              const inp = e.target as HTMLInputElement
              if (inp.files) void processMotionFiles(inp.files)
              inp.value = ''
            },
          }),
        ),
        D({ id: 'mtStatus', c: 'gns', hidden: true, role: 'status' }),
        D(
          { id: 'mtVideoPreviewBox', c: 'mt-vprev', hidden: true },
          h('video', { id: 'mtPreviewVideo', controls: true, playsInline: true, preload: 'metadata' }),
          D(
            'f fc g6 m0',
            SP({ id: 'mtVideoName', c: 's12 bold el mono' }),
            D({ id: 'mtVideoSpecRow', c: 'f fa g4 fw' }),
          ),
        ),
        D(
          { id: 'mtAudioPreviewBox', c: 'mt-aprev f fc g4', hidden: true },
          SP('s11 i2', '已分離原片音軌（@Audio1 試聽）'),
          h('audio', { id: 'mtAudioPreview', controls: true, preload: 'metadata' }),
        ),
      ),

      // Step 3: Audio & Scene Strategy
      D(
        'mt-sec f fc',
        D('mt-shd f fa', SP('mt-num', '3'), SP(null, '聲音與場景策略（免打字切換）')),
        D(
          'f fc g6',
          D(
            'f fa g6 fw',
            SP('s11 i2 nw', '驅動：'),
            D(
              { c: 'mt-pills', role: 'radiogroup', al: '角色驅動模式' },
              B(
                '!mt-pill active',
                '🛡 鎖性格・借動作',
                () => {
                  MT.transferMode = 'body_camera_only'
                  OMNI.transferMode = 'body_camera_only'
                  rMtStrategy()
                  syncMtPrompt()
                  rDirectorCanvas()
                },
                { id: 'mtModeBodyBtn', role: 'radio', 'aria-checked': 'true' },
              ),
              B(
                '!mt-pill',
                '✦ 純圖零污染（不送原片）',
                () => {
                  MT.transferMode = 'script_only_i2v'
                  OMNI.transferMode = 'script_only_i2v'
                  rMtStrategy()
                  syncMtPrompt()
                  rDirectorCanvas()
                },
                { id: 'mtModeScriptBtn', role: 'radio', 'aria-checked': 'false' },
              ),
              B(
                '!mt-pill',
                '🎭 全跟原片',
                () => {
                  MT.transferMode = 'full_performance'
                  OMNI.transferMode = 'full_performance'
                  rMtStrategy()
                  syncMtPrompt()
                  rDirectorCanvas()
                },
                { id: 'mtModeFullBtn', role: 'radio', 'aria-checked': 'false' },
              ),
            ),
          ),
          D(
            'f fa g6 fw',
            SP('s11 i2 nw', '聲音：'),
            D(
              { c: 'mt-pills', role: 'radiogroup', al: '聲音策略' },
              B(
                '!mt-pill',
                '✨ 保留原片 BGM（靜音驅動 → 出片自動無損合回）',
                () => {
                  MT.autoMuxOriginal = true
                  MT.audioMode = 'motion_only'
                  rMtStrategy()
                  syncMtPrompt()
                },
                { id: 'mtAudAutoMuxBtn', role: 'radio', 'aria-checked': 'false' },
              ),
              B(
                '!mt-pill active',
                '保留原片音軌 (@Audio1)',
                () => {
                  MT.autoMuxOriginal = false
                  MT.audioMode = 'original_audio'
                  rMtStrategy()
                  syncMtPrompt()
                },
                { id: 'mtAudOrigBtn', role: 'radio', 'aria-checked': 'true' },
              ),
              B(
                '!mt-pill',
                '只取動作・重配環境音',
                () => {
                  MT.autoMuxOriginal = false
                  MT.audioMode = 'motion_only'
                  rMtStrategy()
                  syncMtPrompt()
                },
                { id: 'mtAudMotionBtn', role: 'radio', 'aria-checked': 'false' },
              ),
              B(
                '!mt-pill',
                '套用角色聲線 (@Audio1)',
                () => {
                  MT.autoMuxOriginal = false
                  MT.audioMode = 'character_voice'
                  rMtStrategy()
                  syncMtPrompt()
                },
                { id: 'mtAudVoiceBtn', role: 'radio', 'aria-checked': 'false' },
              ),
            ),
          ),
          D(
            'f fa g6 fw',
            SP('s11 i2 nw', '場景：'),
            D(
              { c: 'mt-pills', role: 'radiogroup', al: '場景策略' },
              B(
                '!mt-pill active',
                '沿用構圖・以圖畫風重繪',
                () => {
                  MT.sceneMode = 'keep_scene'
                  rMtStrategy()
                  syncMtPrompt()
                },
                { id: 'mtSceneKeepBtn', role: 'radio', 'aria-checked': 'true' },
              ),
              B(
                '!mt-pill',
                '換新場景',
                () => {
                  MT.sceneMode = 'custom_scene'
                  rMtStrategy()
                  syncMtPrompt()
                  E.mtCustomSceneInput.focus()
                },
                { id: 'mtSceneCustomBtn', role: 'radio', 'aria-checked': 'false' },
              ),
            ),
          ),
          h('input', {
            id: 'mtCustomSceneInput',
            c: 'fld w1',
            type: 'text',
            maxLength: 200,
            hidden: true,
            placeholder: '例：賽博龐克雨夜霓虹街頭，濕漉地面倒影',
            oninput: (e: Event) => {
              MT.customScene = (e.target as HTMLInputElement).value
              syncMtPrompt()
            },
          }),
        ),
      ),

      // Step 4: Zero-typing Prompt Preview + AI Vision Refiner
      D(
        'mt-sec f fc',
        D(
          'f fa fb g8 fw',
          D('mt-shd f fa', SP('mt-num', '4'), SP(null, '零打字提示詞預覽（即時生成 · 可直接微調）')),
          D(
            'f fa g6',
            B(
              'bxs bg',
              '重設範本',
              () => {
                MT.motionSummary = ''
                syncMtPrompt(true)
              },
              { id: 'mtResetPromptBtn' },
            ),
            B('bxs ba', '✦ AI 睇片精寫提示詞', () => void runMtAiVisionPrompt(), {
              id: 'mtAiRefineBtn',
              t: '自動截取動作原片 4 張關鍵幀交由 AI 視覺精寫動作細節',
            }),
          ),
        ),
        L('mtPromptTa', '角色驅動提示詞'),
        h('textarea', {
          id: 'mtPromptTa',
          c: 'fld mt-prompt w1',
          maxLength: MAX_LEN,
          placeholder: '揀好角色同動作原片後會自動組裝正向鏡頭單…',
          oninput: () => {
            MT.promptDirty = true
          },
        }),
      ),
    ],
    [
      SP('fht s11 i2', '自動綁定 @Image1..N ＋ @Video1 ＋ @Audio1，同步 720p 畫幅與片長。'),
      D(
        'mfr f g8 fw',
        B('', '填入控制台微調', () => void applyMotionToConsole(false), { id: 'mtApplyBtn', disabled: true }),
        B('ba', '⚡ 一鍵填入並開拍', () => void applyMotionToConsole(true), { id: 'mtApplyRollBtn', disabled: true }),
      ),
    ],
    'mlg',
  )

  const muxM = M(
    'muxModal',
    'muxModalTitle',
    '🎵 一鍵無損合音（-c:v copy · 畫質零損耗）',
    [
      SP({ id: 'muxTargetInfo', c: 's11 i2 mono' }),
      D(
        'mt-sec f fc',
        D('mt-shd f fa', SP('mt-num', '1'), SP(null, '選擇音源（1 撳即選，唔使再開其他 App）')),
        D({ id: 'muxSourceChips', c: 'mt-pills' }),
        D(
          {
            id: 'muxDropZone',
            c: 'mt-drop f fa fb g8 fw',
            ondragover: (e: DragEvent) => {
              if (![...(e.dataTransfer?.types || [])].includes('Files')) return
              e.preventDefault()
              E.muxDropZone.classList.add('do')
            },
            ondragleave: (e: DragEvent) => {
              if (!E.muxDropZone.contains(e.relatedTarget as Node | null)) {
                E.muxDropZone.classList.remove('do')
              }
            },
            ondrop: (e: DragEvent) => {
              if (![...(e.dataTransfer?.types || [])].includes('Files')) return
              e.preventDefault()
              E.muxDropZone.classList.remove('do')
              pickMuxCustomFile(e.dataTransfer?.files?.[0])
            },
          },
          SP('s11 i2', '選取或拖入本機音訊／影片檔（WAV / MP3 / M4A / OGG / FLAC / 直接拖原片 MP4 抽聲）'),
          B('bxs', '選取音訊／影片檔', () => E.muxAudioFileInput.click(), { id: 'muxPickFileBtn' }),
          h('input', {
            id: 'muxAudioFileInput',
            type: 'file',
            accept: 'audio/*,video/mp4,video/quicktime,video/webm,.wav,.mp3,.m4a,.ogg,.flac,.aac,.mp4,.mov,.webm',
            hidden: true,
            onchange: (e: Event) => {
              const inp = e.target as HTMLInputElement
              pickMuxCustomFile(inp.files?.[0])
              inp.value = ''
            },
          }),
        ),
        D(
          { id: 'muxAudioPreviewBox', c: 'mt-aprev f fc g4', hidden: true },
          SP({ id: 'muxAudioPreviewLabel', c: 's11 i2 el' }, '已選音源'),
          h('audio', { id: 'muxAudioPreview', controls: true, preload: 'metadata' }),
        ),
      ),
      D(
        'mt-sec f fc',
        D('mt-shd f fa', SP('mt-num', '2'), SP(null, '混音設定')),
        D(
          'f fa g6 fw',
          SP('s11 i2 nw', '模式：'),
          D(
            { c: 'mt-pills', role: 'radiogroup', al: '合音模式' },
            B(
              '!mt-pill active',
              '取代原聲（推薦 · 最乾淨）',
              () => {
                MUX.mode = 'replace'
                rMuxUI()
              },
              { id: 'muxModeReplaceBtn', role: 'radio', 'aria-checked': 'true' },
            ),
            B(
              '!mt-pill',
              '混音保留成片原聲',
              () => {
                MUX.mode = 'mix'
                rMuxUI()
              },
              { id: 'muxModeMixBtn', role: 'radio', 'aria-checked': 'false' },
            ),
          ),
        ),
        D(
          { id: 'muxMixRow', c: 'mux-gains', hidden: true },
          D(
            'f fc g4',
            D(
              'f fa fb g6',
              h('label', { htmlFor: 'muxAudioGainRange', c: 's11 i2' }, '新音源音量'),
              SP({ id: 'muxAudioGainPct', c: 'fm i2' }, '100%'),
            ),
            h('input', {
              id: 'muxAudioGainRange',
              type: 'range',
              min: 0,
              max: 200,
              step: 5,
              value: 100,
              oninput: (e: Event) => {
                MUX.audioGain = Number((e.target as HTMLInputElement).value) || 0
                E.muxAudioGainPct.textContent = `${MUX.audioGain}%`
              },
            }),
          ),
          D(
            'f fc g4',
            D(
              'f fa fb g6',
              h('label', { htmlFor: 'muxOrigGainRange', c: 's11 i2' }, '成片原聲音量'),
              SP({ id: 'muxOrigGainPct', c: 'fm i2' }, '25%'),
            ),
            h('input', {
              id: 'muxOrigGainRange',
              type: 'range',
              min: 0,
              max: 200,
              step: 5,
              value: 25,
              oninput: (e: Event) => {
                MUX.originalGain = Number((e.target as HTMLInputElement).value) || 0
                E.muxOrigGainPct.textContent = `${MUX.originalGain}%`
              },
            }),
          ),
          SP({ c: 's11 i3', s: { gridColumn: '1 / -1' } }, '若成片無原聲軌會自動轉為取代模式封裝'),
        ),
        D(
          'f fa g8 fw',
          h('label', { htmlFor: 'muxOffsetInput', c: 's11 i2 nw' }, '音訊起點偏移（秒）'),
          h('input', {
            id: 'muxOffsetInput',
            c: 'fld mono',
            type: 'number',
            step: '0.1',
            min: '-600',
            max: '600',
            value: '0',
            s: { width: '96px' },
            oninput: (e: Event) => {
              const n = Number((e.target as HTMLInputElement).value)
              if (Number.isFinite(n)) MUX.offsetSec = Math.max(-600, Math.min(600, n))
            },
          }),
          B(
            'bxs bg',
            '歸零',
            () => {
              MUX.offsetSec = 0
              E.muxOffsetInput.value = '0'
            },
            { id: 'muxOffsetResetBtn', t: '將音訊偏移重設為 0 秒' },
          ),
          SP('s11 i3', '正數延後音樂、負數裁走音樂開頭以對齊節拍'),
        ),
      ),
      D({ id: 'muxStatus', c: 'gns', hidden: true, role: 'status' }),
    ],
    [
      B('', '關閉', () => closeDlg(E.muxModal)),
      D(
        'mfr f g8 fw',
        B('', '🎵 合成並套用預覽', () => void runMuxAudio(false), { id: 'muxApplyBtn', disabled: true }),
        B('ba', '🎵 合成並直接下載 MP4', () => void runMuxAudio(true), { id: 'muxApplyDlBtn', disabled: true }),
      ),
    ],
    'mlg',
  )

  const sysPromptM = M(
    'sysPromptModal',
    'sysPromptTitle',
    '⚙ AI 系統指令（System Prompts）',
    [
      h(
        'p',
        'fht s12 i2',
        '所有 AI 睇片與 AI 潤色均使用以下系統指令（完全透明、無黑盒）。修改後會自動儲存於本機瀏覽器並即時套用；留空或按「還原預設」即恢復內建指令。',
      ),
      D(
        'f fc g6',
        D(
          'f fa fb g6 fw',
          h('label', { htmlFor: 'sysMtVisionTa', c: 'flb s12', s: { marginBottom: '0' } }, '角色驅動 · AI 睇片系統指令（System Prompt）'),
          SP({ id: 'sysMtVisionBadge', c: 'omni-sys-bdg' }, '內建預設'),
        ),
        h('textarea', {
          id: 'sysMtVisionTa',
          c: 'fld sys-prompt-ta',
          rows: 7,
          placeholder: '留空即使用內建 AI 睇片系統指令…',
        }),
      ),
      D(
        'f fc g6',
        D(
          'f fa fb g6 fw',
          h('label', { htmlFor: 'sysOmniPolishTa', c: 'flb s12', s: { marginBottom: '0' } }, '導演畫布 · AI 潤色系統指令（System Prompt）'),
          SP({ id: 'sysOmniPolishBadge', c: 'omni-sys-bdg' }, '內建預設'),
        ),
        h('textarea', {
          id: 'sysOmniPolishTa',
          c: 'fld sys-prompt-ta',
          rows: 5,
          placeholder: '留空即使用內建 AI 潤色系統指令…',
        }),
      ),
    ],
    [
      B(
        'bsm bg',
        '還原預設',
        () => {
          S.customMtVisionSys = ''
          S.customOmniPolishSys = ''
          saveSysPrompts()
          if (E.sysMtVisionTa) E.sysMtVisionTa.value = MT_VISION_SYS
          if (E.sysOmniPolishTa) E.sysOmniPolishTa.value = OMNI_POLISH_SYS
          if (E.sysMtVisionBadge) {
            E.sysMtVisionBadge.textContent = '內建預設'
            E.sysMtVisionBadge.className = 'omni-sys-bdg'
          }
          if (E.sysOmniPolishBadge) {
            E.sysOmniPolishBadge.textContent = '內建預設'
            E.sysOmniPolishBadge.className = 'omni-sys-bdg'
          }
          toast('已還原內建 AI 系統指令', 'ok')
        },
        { id: 'sysPromptResetBtn' },
      ),
      D(
        'mfr f g8',
        B('', '取消', () => closeDlg(E.sysPromptModal)),
        B(
          'ba',
          '儲存套用',
          () => {
            const mv = (E.sysMtVisionTa?.value || '').trim()
            const op = (E.sysOmniPolishTa?.value || '').trim()
            S.customMtVisionSys = !mv || mv === MT_VISION_SYS ? '' : mv
            S.customOmniPolishSys = !op || op === OMNI_POLISH_SYS ? '' : op
            saveSysPrompts()
            closeDlg(E.sysPromptModal)
            toast('✓ 已儲存 AI 系統指令並即時套用', 'ok')
          },
          { id: 'sysPromptSaveBtn' },
        ),
      ),
    ],
    'mlg',
  )

  const conD = D(
    { id: 'consoleBackdrop', c: 'db f', hidden: true, onclick: (e: MouseEvent) => e.target === E.consoleBackdrop && closeDlg(E.consoleBackdrop) },
    h(
      'aside',
      { c: 'dr b1 f fc', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'consoleTitle' },
      D(
        'dh b2 f fa fb g8',
        D('dt f fa', SP({ r: 'consoleLed', c: 'led', ah: 'true' }), SP({ id: 'consoleTitle' }, 'API 請求日誌 · 已脫敏')),
        B('bg bis f', '×', () => closeDlg(E.consoleBackdrop), { id: 'closeConsoleBtn', al: '關閉日誌抽屜' }),
      ),
      D({ id: 'consoleHostBanner', c: 'hbn', hidden: true }),
      D(
        'dto f fc',
        D(
          'f fa fb g6 fw',
          D(
            'fpl if fw r1 b0 bd',
            B(
              '!fp r1 i2 active',
              '全部',
              () => {
                S.logErrOnly = false
                setSeg(E.logFilterAll, E.logFilterErr)
                rLogs(true)
              },
              { id: 'logFilterAll', ap: 'true' },
            ),
            B(
              '!fp r1 i2',
              '僅錯誤',
              () => {
                S.logErrOnly = true
                setSeg(E.logFilterErr, E.logFilterAll)
                rLogs(true)
              },
              { id: 'logFilterErr', ap: 'false' },
            ),
          ),
          SP({ id: 'logCountMeta', c: 'sct fm tn i3' }, '0 條'),
          D(
            'f g4',
            B(
              'bxs',
              '展開 JSON',
              () => {
                S.logExp = !S.logExp
                E.toggleLogExpandBtn.textContent = S.logExp ? '收合 JSON' : '展開 JSON'
                rLogs(false)
              },
              { id: 'toggleLogExpandBtn' },
            ),
            B(
              'bxs',
              '複製',
              async () => {
                const ls2 = S.logs.filter(logOk)
                if (
                  !ls2.length
                  || !(await askConfirm(
                    '複製脫敏日誌',
                    `雖然已自動遮蔽憑證同簽名參數，但內容可能包含你嘅劇本文字、影片 ID 同回應片段。確定複製 ${ls2.length} 條？`,
                    '確認複製',
                  ))
                ) {
                  return
                }
                copyTxt(redact(ls2.map((l) => `[${l.t}] ${l.m}${l.p ? `\n${l.p}` : ''}`).join('\n\n')), '', () => {
                  const o = E.copyLogBtn.textContent
                  E.copyLogBtn.textContent = '已複製 ✓'
                  setTimeout(() => {
                    E.copyLogBtn.textContent = o
                  }, 1600)
                })
              },
              { id: 'copyLogBtn', disabled: true },
            ),
            B(
              'bxs bg',
              '清除',
              () => {
                S.logs = []
                S.logTrunc = S.unreadErr = false
                E.consoleErrDot.hidden = true
                rLogs(true)
              },
              { id: 'clearLogBtn' },
            ),
          ),
        ),
        D(
          'f fa fb g6 fw',
          L('logSearchInput', '搜尋日誌'),
          h('input', {
            id: 'logSearchInput',
            c: 'fld dsr w1',
            type: 'text',
            placeholder: '搜尋端點、狀態碼或影片 ID…',
            oninput: () => {
              if (logTimer) clearTimeout(logTimer)
              logTimer = setTimeout(() => rLogs(false), 150)
            },
          }),
        ),
      ),
      D({ id: 'logBody', c: 'dby f1 f fc g6' }, D('lem2 tac i2', '（未有訊號紀錄 · 憑證與簽名參數會自動遮蔽）')),
    ),
  )

  container.replaceChildren(
    root,
    D({ id: 'srAlert', c: 'sr', role: 'alert', 'aria-live': 'assertive' }),
    D({ id: 'atPopup', c: 'atp b2 bd2 r1', hidden: true, role: 'listbox', al: '參考素材快速插入' }),
    authM,
    confM,
    lbM,
    expM,
    kbdM,
    genieM,
    motionM,
    muxM,
    sysPromptM,
    conD,
    D({ id: 'toastStack', c: 'ts f fc fa pe0', 'aria-live': 'polite' }),
  )

  ambCtx = (E.ambientCanvas as HTMLCanvasElement).getContext('2d')

  let roObs: ResizeObserver | null = null
  if (typeof ResizeObserver !== 'undefined') {
    roObs = new ResizeObserver(schedLay)
    roObs.observe(E.stageViewport)
    if (E.directorDock) roObs.observe(E.directorDock)
    if (E.playerBar) roObs.observe(E.playerBar)
  }

  onGlobal(window, 'resize', () => syncRails())
  ;[E.filmstripDock, E.rightRail].forEach((railEl) => {
    on(railEl, 'transitionend', (ev) => {
      const te = ev as TransitionEvent
      if (te.target === railEl && ['width', 'flex-basis', 'max-width', 'transform'].includes(te.propertyName)) {
        schedLay()
      }
    })
  })

  const onMotionChange = (e: MediaQueryListEvent) => {
    redMotion = e.matches
    if (redMotion) clearAmb()
  }
  mm?.addEventListener?.('change', onMotionChange)

  onGlobal(document, 'visibilitychange', () => {
    if (document.hidden) {
      stopAmb()
      if (tickTimer) clearInterval(tickTimer)
      tickTimer = null
    } else {
      if (!E.playerVideo.paused && S.ambient) startAmb()
      if (runCnt()) ensureTick()
    }
  })

  onGlobal(document, 'fullscreenchange', () => {
    const fs = !!document.fullscreenElement
    setP(E.fullscreenBtn, fs)
    setIc(E.fsIc, fs ? 'fsx' : 'fs')
    schedLay()
  })

  onGlobal(document, 'click', (ev) => {
    const e = ev as MouseEvent
    if (!E.templateMenu.hidden && !E.templateMenu.contains(e.target as Node) && e.target !== E.templateBtn) {
      E.templateMenu.hidden = true
      E.templateBtn.setAttribute('aria-expanded', 'false')
    }
    if (
      E.omniSpecPop
      && !E.omniSpecPop.hidden
      && !E.omniSpecPop.contains(e.target as Node)
      && !E.omniSpecBtn?.contains(e.target as Node)
    ) {
      E.omniSpecPop.hidden = true
      E.omniSpecBtn.setAttribute('aria-expanded', 'false')
    }
  })

  bindDrop(E.stageViewport, 'do', E.stageDropOverlay)
  bindDrop(E.directorOmnibox, 'do')
  bindDrop(E.refSection, 'ido')

  onGlobal(window, 'dragover', (ev) => {
    const e = ev as DragEvent
    if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault()
  })

  onGlobal(window, 'drop', (ev) => {
    const e = ev as DragEvent
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return
    e.preventDefault()
    E.stageFrame.classList.remove('do')
    E.stageViewport.classList.remove('do')
    E.directorOmnibox.classList.remove('do')
    E.stageDropOverlay.hidden = true
    E.refSection.classList.remove('ido')
  })

  onGlobal(window, 'paste', (ev) => {
    const e = ev as ClipboardEvent
    const ims = [...(e.clipboardData?.items || [])]
      .filter((i) => i.kind === 'file' && /^image\//.test(i.type))
      .map((i) => i.getAsFile())
      .filter((f): f is File => !!f)
    if (ims.length) addFiles(ims)
  })

  onGlobal(window, 'beforeunload', (ev) => {
    const e = ev as BeforeUnloadEvent
    flushDraft()
    if (runCnt()) {
      e.preventDefault()
      e.returnValue = ''
    }
  })

  bindTa(E.prompt, E.promptBackdrop)
  bindTa(E.promptExpandTa, E.expandBackdrop)

  on(E.playerVideo, 'play', () => {
    E.stageFrame.classList.add('ip')
    uTrans()
    startFS()
    startAmb()
  })
  ;['pause', 'ended'].forEach((ev) =>
    on(E.playerVideo, ev, () => {
      E.stageFrame.classList.remove('ip')
      uTrans()
      stopFS()
      stopAmb()
    }),
  )
  on(E.playerVideo, 'seeked', () => {
    uTrans()
    if (S.ambient) drawAmb()
  })
  on(E.playerVideo, 'loadedmetadata', () => {
    const t = actT()
    if (t) {
      Object.assign(t, {
        actualW: E.playerVideo.videoWidth,
        actualH: E.playerVideo.videoHeight,
        actualDur: E.playerVideo.duration,
      })
    }
    uHud()
    schedLay()
    fitG()
    uAb()
    uTrans()
    if (S.ambient) drawAmb()
  })
  on(E.playerVideo, 'timeupdate', () => uTrans())

  const isEditableTarget = (el: HTMLElement | null): boolean => {
    if (!el) return false
    const tag = el.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    if (el.isContentEditable) return true
    return Boolean(
      el.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"]'),
    )
  }

  const hasOpenModal = (): boolean => {
    if (dlg) return true
    return Boolean(container.querySelector('.bdp:not([hidden]), .db:not([hidden])'))
  }

  onGlobal(window, 'keydown', (ev) => {
    const e = ev as KeyboardEvent
    const target = e.target as HTMLElement | null
    if (e.key === 'Escape') {
      if (!E.atPopup.hidden) {
        closeAt()
        e.preventDefault()
        return
      }
      if (!E.templateMenu.hidden) {
        E.templateMenu.hidden = true
        E.templateBtn.setAttribute('aria-expanded', 'false')
        E.templateBtn.focus()
        e.preventDefault()
        return
      }
      if (E.omniSpecPop && !E.omniSpecPop.hidden) {
        E.omniSpecPop.hidden = true
        E.omniSpecBtn.setAttribute('aria-expanded', 'false')
        E.omniSpecBtn.focus()
        e.preventDefault()
        return
      }
      if (E.omniSysPromptWrap && !E.omniSysPromptWrap.hidden) {
        setOmniPromptOpen(false, { restoreFocus: true })
        e.preventDefault()
        return
      }
      if (dlg === E.confirmModal) {
        finishConfirm(false)
        e.preventDefault()
        return
      }
      if (dlg) {
        e.preventDefault()
        closeDlg(dlg)
        return
      }
      if (railsNarrow && narrowRailOpen !== null) {
        e.preventDefault()
        closeNarrowRails()
        return
      }
      if (S.view === 'library') {
        e.preventDefault()
        setView('studio')
        E.railLibraryExpandBtn?.focus?.()
        return
      }
      if (CMP.open) {
        e.preventDefault()
        closeStageCompare({ restoreFocus: true })
        return
      }
      return
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !hasOpenModal()) {
      e.preventDefault()
      if (!S.proMode && S.view === 'studio') void executeOmniIntent()
      else void startGen({ omitVideos: shouldOmitVideosForProRoll() })
      return
    }
    if (
      (e.metaKey || e.ctrlKey)
      && e.key.toLowerCase() === 'z'
      && !e.shiftKey
      && !hasOpenModal()
      && !isEditableTarget(target)
      && S.undo.length
    ) {
      e.preventDefault()
      restoreUndo()
      return
    }
    if (
      e.metaKey
      || e.ctrlKey
      || e.altKey
      || e.isComposing
      || hasOpenModal()
      || isEditableTarget(target)
      || Boolean(target?.closest?.('[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"]'))
    ) {
      return
    }
    if (!e.shiftKey && S.view === 'studio' && !S.proMode) {
      if (e.key === '[') {
        e.preventDefault()
        toggleLeftRail()
        return
      }
      if (e.key === ']') {
        e.preventDefault()
        toggleRightRail()
        return
      }
    }
    if (e.key === '?') {
      e.preventDefault()
      openMcpGuide(false)
      return
    }
    if (S.view === 'studio' && CMP.open) {
      if (e.code === 'Space' || e.key === ' ') {
        if (['BUTTON', 'A'].includes(target?.tagName || '') || target?.getAttribute?.('role') === 'button') return
        e.preventDefault()
        toggleCompareSyncPlay()
      }
      return
    }
    if (S.view !== 'studio' || E.playerBar.hidden) {
      return
    }
    const isSpace = e.code === 'Space' || e.key === ' '
    if (isSpace) {
      if (
        ['BUTTON', 'A'].includes(target?.tagName || '')
        || target?.getAttribute?.('role') === 'button'
      ) {
        return
      }
      e.preventDefault()
      togPlay()
      return
    }
    const keyLower = e.key.toLowerCase()
    if (keyLower === 'arrowleft' || keyLower === 'arrowright') {
      if (target?.closest?.('[role="tab"], [role="radio"], [role="slider"], [role="menuitem"]')) {
        return
      }
      e.preventDefault()
      if (keyLower === 'arrowleft') {
        if (e.shiftKey) stepF(-1)
        else seekBy(-2)
      } else {
        if (e.shiftKey) stepF(1)
        else seekBy(2)
      }
      return
    }
    if (e.shiftKey) return
    const mp: Record<string, () => void> = {
      k: togPlay,
      l: () => (E.playerVideo.paused ? (setRate(2), E.playerVideo.play().catch?.(() => {})) : setRate(S.rateIdx + 1)),
      j: () => (E.playerVideo.paused || !S.rateIdx ? stepF(-4) : setRate(S.rateIdx - 1)),
      i: () => E.setInBtn.click(),
      o: () => E.setOutBtn.click(),
      m: () => E.muteBtn.click(),
      f: togFs,
    }
    const fn = mp[keyLower]
    if (fn) {
      e.preventDefault()
      fn()
    }
  })

  E.pasteHintKey.textContent = isMac ? '（支援 ⌘V 貼上）' : '（支援 Ctrl+V 貼上）'
  E.rollKbd.textContent = isMac ? '⌘↵' : 'Ctrl+↵'
  if (E.omniGoKbd) E.omniGoKbd.textContent = isMac ? '⌘↵' : 'Ctrl+↵'

  loadStored()

  E.monPhases.replaceChildren(
    ...['01 提交', '02 排隊', '03 算圖', '04 下載'].map((lb, i) =>
      D({ c: 'pst f fc g4', d: { step: String(i) } }, D('pbr'), SP('plb fm i3 nw', lb)),
    ),
  )

  E.kbdList.replaceChildren(
    ...KBDS.map(([lb, ks, tl]) =>
      D(
        'kbi f fa fb r1 b0 bd0 s12 i2',
        SP(null, lb),
        SP(
          null,
          ...ks.flatMap((k, i) => [i ? (tl ? ' / ' : ' ') : '', h('kbd', null, k)]),
          tl ? [' + ', h('kbd', null, tl)] : '',
        ),
      ),
    ),
  )
  rMcpGuide()

  const selTab = (tb: HTMLElement) => {
    S.chipCat = (tb.dataset.cat as ChipCategory) || 'camera'
    E.chipRow.setAttribute('aria-labelledby', tb.id)
    qa('.ct', E.chipTabs).forEach((t) => {
      const a = t === tb
      t.classList.toggle('active', a)
      t.setAttribute('aria-selected', String(a))
      t.tabIndex = a ? 0 : -1
    })
    rChips()
  }

  E.chipTabs.replaceChildren(
    ...(Object.entries(CAT_LBL) as Array<[ChipCategory, string]>).map(([cat, lb], i) =>
      B(`ct r1 i2${i ? '' : ' active'}`, lb, (e: MouseEvent) => selTab(e.currentTarget as HTMLElement), {
        role: 'tab',
        id: `tabCat-${cat}`,
        d: { cat },
        'aria-selected': String(!i),
        'aria-controls': 'chipRow',
        tabIndex: i ? -1 : 0,
        onkeydown: (e: KeyboardEvent) => {
          const ts = qa('.ct', E.chipTabs)
          const i2 = ts.indexOf(e.currentTarget as HTMLElement)
          const t =
            e.key === 'ArrowRight'
              ? ts[(i2 + 1) % ts.length]
              : e.key === 'ArrowLeft'
                ? ts[(i2 - 1 + ts.length) % ts.length]
                : e.key === 'Home'
                  ? ts[0]
                  : e.key === 'End'
                    ? ts[ts.length - 1]
                    : null
          if (t) {
            e.preventDefault()
            selTab(t)
            t.focus()
          }
        },
      }),
    ),
  )

  E.libFilterPills.replaceChildren(
    ...LIB_FILTERS.map(([f, lb]) =>
      B(
        `fp r1 i2${f === 'completed' ? ' active' : ''}`,
        lb,
        (e: MouseEvent) => {
          S.libFilter = f
          qa('.fp', E.libFilterPills).forEach((p) => {
            const a = p === e.currentTarget
            p.classList.toggle('active', a)
            setP(p, a)
          })
          rLib()
        },
        { d: { filter: f }, ap: String(f === 'completed') },
      ),
    ),
  )

  E.ratioGrid.replaceChildren(
    ...RATIOS_LIST.map((r) =>
      B(
        `ratio-btn f fc fa fj r1 bd b0 i2${r.ratio === S.ratio ? ' active' : ''}`,
        [
          D('rwb f fa fj', D({ c: 'rw', s: { width: `${r.wireW}px`, height: `${r.wireH}px` } })),
          SP('rlb', r.ratio),
          SP('rpx fm i3', `${r.w}×${r.h}`),
        ],
        () => {
          OMNI.userPickedRatio = true
          setRatio(r.ratio)
        },
        {
          role: 'radio',
          'aria-checked': String(r.ratio === S.ratio),
          tabIndex: r.ratio === S.ratio ? 0 : -1,
          d: { ratio: r.ratio },
          onkeydown: (e: KeyboardEvent) => {
            const bs = [...E.ratioGrid.children] as HTMLElement[]
            const i = bs.indexOf(e.currentTarget as HTMLElement)
            const n =
              e.key === 'ArrowRight' || e.key === 'ArrowDown'
                ? (i + 1) % bs.length
                : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
                  ? (i - 1 + bs.length) % bs.length
                  : -1
            if (n >= 0 && bs[n]) {
              e.preventDefault()
              OMNI.userPickedRatio = true
              setRatio(bs[n]!.dataset.ratio || '16:9')
              bs[n]!.focus()
            }
          },
        },
      ),
    ),
  )

  E.durPresets.replaceChildren(
    ...PRESETS.map((s) =>
      B(
        `dur-preset r1 bd b0 i2 fm${s === S.duration ? ' active' : ''}`,
        `${s}s`,
        () => {
          OMNI.userPickedDur = true
          setDur(s)
        },
        {
          d: { sec: String(s) },
        },
      ),
    ),
  )

  E.templateMenu.replaceChildren(
    ...TEMPLATES.map(([tt, sb, r, d, tx]) =>
      B(
        '!tmi w1 r1 f fc',
        [h('strong', 's12', tt), SP('s11 i2', sb)],
        () => {
          E.templateMenu.hidden = true
          E.templateBtn.setAttribute('aria-expanded', 'false')
          reqAct({ label: `範本「${tt}」`, text: tx, ratio: r, duration: d })
        },
        { role: 'menuitem' },
      ),
    ),
  )

  E.fpsSelect.value = String(S.fps)
  E.volRange.value = String(S.volume)
  E.playerVideo.volume = S.volume / 100
  E.playerVideo.muted = S.muted
  E.stayOnComposeCheck.checked = S.stay
  E.autoSyncTagsCheck.checked = S.syncTags
  E.durationRange.value = String(S.duration)
  E.ratioMeta.textContent = `${getR(S.ratio).w}×${getR(S.ratio).h}`

  uDurUI()
  uMute()
  syncG()
  uAuth()
  onPrIn()
  syncAllMedia()
  rFilm()
  rStage()
  syncUndo()
  setProMode(S.proMode, true)
  syncRails()
  rCanvasCast()
  rDirectorCanvas()

  // Warm Cast Library immediately so Director Canvas avatar dock populates on first paint
  listCharacters()
    .then((list) => {
      MT.cast = list
      MT.castLoaded = true
      rCanvasCast()
      rDirectorCanvas()
      evaluateSmartIntent()
    })
    .catch(() => {})

  // Silent background verification for remembered API key (with optimistic hash match)
  void autoVerifyAuth()

  // Warm /api/health cache in background
  processor
    .getHealth()
    .then((health) => {
      S.health = health
    })
    .catch(() => {})

  openIdb('muse_video_posters_db', 'posters').then(async (db) => {
    idbP = db
    const all = (await idb(db, 'posters', 'all')) as Record<string, string>
    Object.entries(all).forEach(([k, v]) => {
      S.posters[k] ||= v
    })
    if (S.view === 'library' && S.libLoaded) rLib()
  })

  openIdb('muse_video_draft_db', 'refs').then(async (db) => {
    idbD = db
    const sv2 = await idb(db, 'refs', 'get', 'current')
    if (!Array.isArray(sv2) || !sv2.length || S.images.length) return
    sv2.forEach((r: any) => {
      const sz = r?.size || (r?.dataUrl ? Math.round(r.dataUrl.length * 0.75) : 0)
      if (r?.dataUrl && S.images.length < MAX_IMG && totB() + sz <= MAX_TOT_B) {
        S.images.push({ id: ++imgSeq, ...r, size: sz, thumbUrl: r.thumbUrl || null })
      }
    })
    syncRef()
  })

  return () => {
    cleanups.forEach((fn) => fn())
    mm?.removeEventListener?.('change', onMotionChange)
    roObs?.disconnect()
    stopAmb()
    stopFS()
    stopAudPrev()
    if (tickTimer) clearInterval(tickTimer)
    if (revTimer) clearTimeout(revTimer)
    if (revGenieTimer) clearTimeout(revGenieTimer)
    if (pasteVerifyTimer) clearTimeout(pasteVerifyTimer)
    if (draftTimer) clearTimeout(draftTimer)
    if (logTimer) clearTimeout(logTimer)
    if (layoutRaf) cancelAnimationFrame(layoutRaf)
    try {
      verifyCtrl?.abort()
    } catch {}
    verifyCtrl = null
    S.libCtrl?.abort()
    S.batchCtrl?.abort()
    S.takes.forEach((t) => {
      try {
        t.controller?.abort()
      } catch {}
      if (t.blobUrl) {
        try {
          URL.revokeObjectURL(t.blobUrl)
        } catch {}
      }
    })
    S.videos.forEach((v) => {
      if (v.ownsBlobUrl && v.blobUrl) {
        try {
          URL.revokeObjectURL(v.blobUrl)
        } catch {}
      }
    })
    S.audios.forEach((a) => {
      if (a.ownsBlobUrl && a.blobUrl) {
        try {
          URL.revokeObjectURL(a.blobUrl)
        } catch {}
      }
    })
    if (S.prevVideo?.ownsBlobUrl && S.prevVideo.blobUrl) {
      try {
        URL.revokeObjectURL(S.prevVideo.blobUrl)
      } catch {}
    }
    if (MT.video?.blobUrl) {
      try {
        URL.revokeObjectURL(MT.video.blobUrl)
      } catch {}
    }
    MT.video = null
    if (MT.extractedAudio?.blobUrl) {
      try {
        URL.revokeObjectURL(MT.extractedAudio.blobUrl)
      } catch {}
    }
    MT.extractedAudio = null
    clearMtFormVoicePreview()
    if (E.mtAudioPreview) {
      try {
        E.mtAudioPreview.pause()
        E.mtAudioPreview.removeAttribute('src')
        E.mtAudioPreview.load()
      } catch {}
    }
    if (S.lastExtractedAudio?.blobUrl) {
      try {
        URL.revokeObjectURL(S.lastExtractedAudio.blobUrl)
      } catch {}
    }
    S.lastExtractedAudio = null
    revokeMuxSources(true)
    stopCompareSyncLoop()
    cleanupAllCompareSlots()
    if (E.muxAudioPreview) {
      try {
        E.muxAudioPreview.pause()
        E.muxAudioPreview.removeAttribute('src')
        E.muxAudioPreview.load()
      } catch {}
    }
    container.replaceChildren()
  }
}
