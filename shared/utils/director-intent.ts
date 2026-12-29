import type {
  DirectorIntentInput,
  DirectorIntentPlan,
  MotionAudioMode,
  MotionTransferMode,
} from '../types/media'
import { clampMotionDuration } from './motion-prompt'

const DIRECT_MUX_RE = /(?:合音|換歌|換聲|貼返.*?(?:歌|bgm|音)|套用.*?(?:音樂|bgm)|replace\s+audio|mux\s+audio)/i
const MUTE_AUDIO_RE = /(?:唔要原片|不要原片|唔用原片|不用原片|純環境|重配音|靜音|純動作|no\s*bgm|\bmute\b)/i
const CAST_VOICE_RE = /(?:角色聲|用佢把聲|用角色聲線|配音|聲線|character\s*voice)/i
const CONTINUE_RE = /(?:續拍|接落去|之後|下一鏡|延續|延長|繼續|continue|extend|next\s+shot)/i
const HAS_MEDIA_TAG_RE = /@(?:Image|Video|Audio)\d+/i

const PURE_AUDIO_CLAUSE_RE = /^(?:(?:唔要|不要|唔用|不用|保留|沿用|套用|改用|用)(?:原片|原本|角色)?(?:嘅)?\s*(?:bgm|背景音樂|音樂|音軌|歌|人聲|聲音|聲線|原聲)(?:配音)?|(?:純環境(?:音|聲)?|重配(?:環境)?音|靜音|純動作|(?:改?用|套用)?佢把聲(?:配音)?|角色聲線?(?:配音)?|角色配音|配音|no\s*bgm|mute(?:\s+audio)?|(?:use\s+)?character\s*voice|keep\s*(?:original\s*)?(?:audio|bgm)))$/i
const KEEP_SCENE_CLAUSE_RE = /^(?:(?:保留|沿用|維持)(?:原片|原本)?(?:嘅)?(?:場景|背景|光影|環境)|(?:唔換|不換)(?:場景|背景)|keep\s*(?:original\s*)?(?:scene|background))$/i

const SCENE_PREFIX_RE = /^(?:(?:將|把)?(?:背景|場景|環境|舞台)?(?:換去|換做|換成|換為|改去|改做|改成|改為|搬去|搬到|移去|移到|轉去|轉做|轉成|轉為|去到)|(?:背景|場景|環境|舞台)(?:換|改|變|係|是|為|[:：])\s*|(?:change|switch|move|set)\s+(?:the\s+)?(?:scene|background|setting)\s+(?:to\s+)?)/i
const INLINE_AUDIO_TAIL_RE = /\s+(?:(?:唔要|不要|唔用|不用|保留|用)(?:原片)?(?:bgm|背景音樂|音樂|音軌|歌|聲|角色聲線?)|純環境(?:音|聲)?|純動作|靜音|用佢把聲|no\s*bgm|mute(?:\s+audio)?|character\s*voice)$/i

function isPositiveFinite(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
}

function ensureTagSpacing(s: string): string {
  return s
    .replace(/(\S)(@(?:Image|Video|Audio)\d+)/g, '$1 $2')
    .replace(/(@(?:Image|Video|Audio)\d+)(\S)/g, '$1 $2')
}

function extractMotionSceneOverride(rawText: string): string | null {
  const trimmed = rawText.trim()
  if (!trimmed) return null

  const clauses = trimmed
    .split(/[，,。；;！？!\n]+/)
    .map((c) => c.trim())
    .filter(Boolean)

  const kept: string[] = []
  for (const clause of clauses) {
    if (PURE_AUDIO_CLAUSE_RE.test(clause) || KEEP_SCENE_CLAUSE_RE.test(clause)) {
      continue
    }
    let cleaned = clause.replace(INLINE_AUDIO_TAIL_RE, '').trim()
    cleaned = cleaned.replace(SCENE_PREFIX_RE, '').trim()
    cleaned = cleaned.replace(/^[「『"']+|[」』"']+$/g, '').trim()
    if (!cleaned || PURE_AUDIO_CLAUSE_RE.test(cleaned) || KEEP_SCENE_CLAUSE_RE.test(cleaned)) {
      continue
    }
    kept.push(cleaned)
  }

  return kept.length > 0 ? kept.join('，') : null
}

function computeShouldAiPolish(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.length > 0 && trimmed.length < 36 && !HAS_MEDIA_TAG_RE.test(trimmed)
}

/**
 * Deterministic, zero-latency AI Director Canvas intent router.
 */
export function inferDirectorIntent(input: DirectorIntentInput): DirectorIntentPlan {
  const trimmed = String(input.text || '').trim()
  const castName = String(input.castName || '').trim()
  const imageCount = Math.max(0, Math.floor(input.imageCount || 0))
  const hasVisualSubject = imageCount > 0 || (Boolean(castName) && input.castHasImages !== false)
  const shouldAiPolish = computeShouldAiPolish(trimmed)
  const prefRatio = input.preferredRatio ?? null
  const prefDuration = isPositiveFinite(input.preferredDuration)
    ? clampMotionDuration(input.preferredDuration)
    : null

  // 1. Direct lossless audio mux on active completed take (zero Meta API call)
  if (
    input.hasActiveCompletedTake
    && !input.hasVideo
    && (input.hasStandaloneAudio || DIRECT_MUX_RE.test(trimmed))
  ) {
    return {
      kind: 'direct_mux',
      summaryLabel: '無損合音（零 API 扣費）',
      actionLabel: '🎵 立即無損合音',
      ratio: input.activeTakeRatio ?? null,
      duration: isPositiveFinite(input.activeTakeDuration)
        ? clampMotionDuration(input.activeTakeDuration)
        : null,
      sceneOverride: null,
      audioMode: 'original_audio',
      useAutoMux: false,
      shouldAiPolish: false,
    }
  }

  // 2. Motion transfer: video + visual subject (uploaded outfit image or Cast with saved portraits)
  if (input.hasVideo && hasVisualSubject) {
    const transferMode: MotionTransferMode = input.transferMode ?? 'body_camera_only'
    const omitReferenceVideo = transferMode === 'script_only_i2v'
    let audioMode: MotionAudioMode
    let useAutoMux = false

    if (MUTE_AUDIO_RE.test(trimmed)) {
      audioMode = 'motion_only'
      useAutoMux = false
    } else if (CAST_VOICE_RE.test(trimmed) && input.hasCastVoice) {
      audioMode = 'character_voice'
      useAutoMux = false
    } else if (input.hasExtractedAudio && input.autoMuxPreferred !== false) {
      audioMode = 'motion_only'
      useAutoMux = true
    } else if (input.hasStandaloneAudio) {
      audioMode = 'original_audio'
      useAutoMux = false
    } else {
      audioMode = 'motion_only'
      useAutoMux = false
    }

    const ratio = prefRatio ?? input.videoRatio ?? null
    const duration = prefDuration ?? (
      isPositiveFinite(input.videoDuration)
        ? clampMotionDuration(input.videoDuration)
        : null
    )
    const sceneOverride = extractMotionSceneOverride(trimmed)

    const modeLead = transferMode === 'script_only_i2v'
      ? (castName ? `純圖驅動「${castName}」` : '純圖驅動')
      : transferMode === 'full_performance'
        ? (castName ? `全動作驅動「${castName}」` : '全動作驅動')
        : (castName ? `鎖性格驅動「${castName}」` : '鎖性格驅動')

    const summaryParts: string[] = [modeLead]
    if (ratio) summaryParts.push(ratio)
    if (duration !== null) summaryParts.push(`${duration}s`)
    if (omitReferenceVideo) summaryParts.push('不送原片零污染')
    if (useAutoMux) {
      summaryParts.push('出片自動合回原片 BGM')
    } else if (audioMode === 'character_voice') {
      summaryParts.push('角色聲線')
    } else if (audioMode === 'original_audio') {
      summaryParts.push('套用 @Audio1')
    } else {
      summaryParts.push('純動作重配環境聲')
    }
    if (sceneOverride) summaryParts.push('自訂場景')

    return {
      kind: 'motion_transfer',
      summaryLabel: summaryParts.join(' · '),
      actionLabel: omitReferenceVideo ? '✦ 純圖驅動生成' : '⚡ 立即驅動生成',
      ratio,
      duration,
      sceneOverride,
      audioMode,
      useAutoMux,
      shouldAiPolish,
      transferMode,
      omitReferenceVideo,
    }
  }

  // 3. Conversational continuation on active completed take
  if (input.hasActiveCompletedTake && !input.hasVideo && CONTINUE_RE.test(trimmed)) {
    const ratio = prefRatio ?? input.activeTakeRatio ?? null
    const duration = prefDuration ?? (
      isPositiveFinite(input.activeTakeDuration)
        ? clampMotionDuration(input.activeTakeDuration)
        : null
    )
    const summaryParts = ['原生尾幀續拍']
    if (ratio) summaryParts.push(ratio)
    if (duration !== null) summaryParts.push(`${duration}s`)

    return {
      kind: 'iterate_continue',
      summaryLabel: summaryParts.join(' · '),
      actionLabel: '⏭ 立即原生續拍',
      ratio,
      duration,
      sceneOverride: null,
      audioMode: 'motion_only',
      useAutoMux: false,
      shouldAiPolish,
    }
  }

  // 4. Conversational edit on active completed take
  if (input.hasActiveCompletedTake && !input.hasVideo && trimmed.length > 0) {
    const ratio = prefRatio ?? input.activeTakeRatio ?? null
    const duration = prefDuration ?? (
      isPositiveFinite(input.activeTakeDuration)
        ? clampMotionDuration(input.activeTakeDuration)
        : null
    )
    const summaryParts = ['對話改鏡 · @Video1 零上傳編輯']
    if (ratio) summaryParts.push(ratio)
    if (duration !== null) summaryParts.push(`${duration}s`)

    return {
      kind: 'iterate_edit',
      summaryLabel: summaryParts.join(' · '),
      actionLabel: '🎬 立即改呢鏡',
      ratio,
      duration,
      sceneOverride: null,
      audioMode: 'motion_only',
      useAutoMux: false,
      shouldAiPolish,
    }
  }

  // 5a. Persona-only Cast selected without an outfit image uploaded yet
  if (!hasVisualSubject && Boolean(castName)) {
    if (input.hasVideo) {
      const ratio = prefRatio ?? input.videoRatio ?? null
      const duration = prefDuration ?? (
        isPositiveFinite(input.videoDuration)
          ? clampMotionDuration(input.videoDuration)
          : null
      )
      const summaryParts = [`已套用人設「${castName}」＋動作片 · 請上傳今次造型圖`]
      if (ratio) summaryParts.push(ratio)
      if (duration !== null) summaryParts.push(`${duration}s`)

      return {
        kind: 'image_to_video',
        summaryLabel: summaryParts.join(' · '),
        actionLabel: '👗 請先上傳造型圖',
        ratio,
        duration,
        sceneOverride: null,
        audioMode: 'motion_only',
        useAutoMux: false,
        shouldAiPolish: false,
        needsOutfitImage: true,
      }
    }

    if (!trimmed) {
      const summaryParts = [`角色人設「${castName}」· 請上傳今次造型圖與動作片`]
      if (prefRatio) summaryParts.push(prefRatio)
      if (prefDuration !== null) summaryParts.push(`${prefDuration}s`)

      return {
        kind: 'image_to_video',
        summaryLabel: summaryParts.join(' · '),
        actionLabel: '👗 請先上傳造型圖',
        ratio: prefRatio,
        duration: prefDuration,
        sceneOverride: null,
        audioMode: input.hasStandaloneAudio ? 'original_audio' : 'motion_only',
        useAutoMux: false,
        shouldAiPolish: false,
        needsOutfitImage: true,
      }
    }
  }

  // 5b. Image-to-video (cast with saved portraits or uploaded outfit images, without motion video)
  if (hasVisualSubject) {
    const label = castName
      ? `角色「${castName}」生片`
      : `參考圖生片（${imageCount} 張）`
    const summaryParts = [label]
    if (prefRatio) summaryParts.push(prefRatio)
    if (prefDuration !== null) summaryParts.push(`${prefDuration}s`)
    if (input.hasStandaloneAudio) summaryParts.push('含 @Audio1')
    return {
      kind: 'image_to_video',
      summaryLabel: summaryParts.join(' · '),
      actionLabel: '✦ 立即開拍',
      ratio: prefRatio,
      duration: prefDuration,
      sceneOverride: null,
      audioMode: input.hasStandaloneAudio ? 'original_audio' : 'motion_only',
      useAutoMux: false,
      shouldAiPolish,
    }
  }

  // 6. Text-to-video (or standalone video edit without cast/images, or persona-only text prompt)
  const ratio = prefRatio ?? (input.hasVideo ? (input.videoRatio ?? null) : null)
  const duration = prefDuration ?? (
    input.hasVideo && isPositiveFinite(input.videoDuration)
      ? clampMotionDuration(input.videoDuration)
      : null
  )
  const baseLabel = input.hasVideo
    ? '影片編輯 · @Video1'
    : (castName ? `角色人設「${castName}」文生片` : '文生片')
  const summaryParts = [baseLabel]
  if (ratio) summaryParts.push(ratio)
  if (duration !== null) summaryParts.push(`${duration}s`)
  if (input.hasStandaloneAudio) summaryParts.push('含 @Audio1')

  return {
    kind: 'text_to_video',
    summaryLabel: summaryParts.join(' · '),
    actionLabel: '✦ 立即開拍',
    ratio,
    duration,
    sceneOverride: null,
    audioMode: input.hasStandaloneAudio ? 'original_audio' : 'motion_only',
    useAutoMux: false,
    shouldAiPolish,
    needsOutfitImage: false,
  }
}

/**
 * Build a strictly positive HK Traditional Chinese iteration prompt with clean
 * ASCII spacing around `@Video1`, `@Image1..N`, `@Audio1`, and `the previous video`.
 */
export function buildIterationPrompt(
  kind: 'iterate_edit' | 'iterate_continue',
  userText: string,
  opts?: { imageCount?: number; hasAudio?: boolean },
): string {
  const cleaned = ensureTagSpacing(String(userText || '').trim())
  const imgCount = Math.max(0, Math.min(20, Math.floor(opts?.imageCount || 0)))
  const imgTags = imgCount > 0
    ? Array.from({ length: imgCount }, (_, i) => `@Image${i + 1}`).join(' ')
    : ''
  const hasAudio = Boolean(opts?.hasAudio)

  if (kind === 'iterate_continue') {
    const requestText = cleaned || '順著最後一格動作自然延展下一個鏡頭'
    const imgClause = imgTags ? `保持 ${imgTags} 嘅外觀與服裝特徵一致，` : ''
    const audioLine = hasAudio
      ? '音效：以 @Audio1 作為主音軌，精準同步延展畫面嘅節奏與氛圍。'
      : '音效：延續自然連貫嘅環境聲與動作音效。'
    return `無縫承接 the previous video 嘅最後一格構圖、人物姿態與光影氛圍，${imgClause}自然延展後續畫面：${requestText}。動畫鏡頭推進平滑連貫，動作節奏自然銜接。${audioLine}畫面穩定清晰，全程保持 2.5D 厚塗插畫質感、手繪光暈與柔焦繪畫景深。`
  }

  const requestText = cleaned || '優化光影層次、色彩質感與運鏡穩定度'
  const imgClause = imgTags ? `結合 ${imgTags} 嘅主體與細節，` : ''
  const audioLine = hasAudio
    ? '音效：以 @Audio1 作為主音軌，精準同步畫面節奏與聲音氛圍。'
    : '音效：搭配貼合畫面氛圍嘅清晰自然環境聲。'
  return `基於 @Video1 嘅原本畫面、主角特徵與運鏡節奏，${imgClause}套用以下調整：${requestText}。完整保留其餘構圖連貫性與自然光影過渡。${audioLine}畫面穩定清晰，細節自然流暢。`
}
