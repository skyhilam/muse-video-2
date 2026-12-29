import type { MotionPromptInput, MotionTransferMode } from '../types/media'

const MIN_MOTION_DURATION = 4
const MAX_MOTION_DURATION = 30
const DEFAULT_MOTION_DURATION = 10

/**
 * Clamp a duration in seconds into Meta muse-video-2.0's valid [4, 30] integer range.
 * Defaults to 10 when input is missing, non-finite, or non-positive.
 */
export function clampMotionDuration(durSec?: number | null): number {
  if (typeof durSec !== 'number' || !Number.isFinite(durSec) || durSec <= 0) {
    return DEFAULT_MOTION_DURATION
  }
  return Math.min(MAX_MOTION_DURATION, Math.max(MIN_MOTION_DURATION, Math.round(durSec)))
}

function stripVideoTags(raw: string): string {
  return raw
    .replace(/@Video\d+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * Build a concise, strictly positive Traditional Chinese (HK) Motion Transfer
 * director shot-list prompt tailored for Meta `muse-video-2.0`, positively
 * locking character, outfit, background, hair-flip motion, and close-ups to
 * 2.5D thick-paint illustration anchors with anime lens terminology.
 *
 * Supports 3 transfer modes:
 * - `'body_camera_only'` (default): Persona Lock — locks `@Image1..N` 2.5D thick-paint
 *   style, personality, and facial expressions while borrowing ONLY body rhythm/posture/anime lens pacing from `@Video1`.
 * - `'script_only_i2v'`: Pure Image-to-Video driven by AI-distilled motion script — ZERO `@Video1`
 *   references anywhere so source video pixels never contaminate style, persona, or story.
 * - `'full_performance'`: Locks `@Image1..N` 2.5D thick-paint master visual style while referencing `@Video1`
 *   full body choreography, gestures, expression timing, and anime lens pacing.
 */
export function buildMotionTransferPrompt(input: MotionPromptInput): string {
  const mode: MotionTransferMode = input.transferMode ?? 'body_camera_only'
  const count = Math.max(1, Math.min(20, Math.floor(input.imageCount || 1)))
  const imgTags = Array.from({ length: count }, (_, idx) => `@Image${idx + 1}`).join(' ')
  const imgSubjectRef = count > 1 ? `${imgTags} 多角度參考` : `${imgTags} `

  const name = String(input.characterName || '').trim()
  const traits = String(input.characterTraits || '').trim()
  const persona = String(input.characterPersona || '').trim()
  const usingCustomOutfit = input.usingCustomOutfit === true
  const subjectLabel = name ? `角色「${name}」` : '主角'
  const traitsClause = !usingCustomOutfit && traits ? `（${traits}）` : ''
  const buildIdentityLine = (personaClause: string): string => (
    usingCustomOutfit
      ? `整體畫面全程鎖定 ${imgTags} 嘅 2.5D 厚塗插畫風格，呈現銳利深色手繪線稿、插畫平塗、柔焦繪畫陰影與細膩手繪筆觸，由 ${imgSubjectRef}嘅${subjectLabel}演出，角色面貌、髮型髮絲、本次上傳造型圖嘅服裝布料與配件細節全部以 2.5D 厚塗插畫質感完整呈現。${personaClause}`
      : `整體畫面全程鎖定 ${imgTags} 嘅 2.5D 厚塗插畫風格，呈現銳利深色手繪線稿、插畫平塗、柔焦繪畫陰影與細膩手繪筆觸，由 ${imgSubjectRef}嘅${subjectLabel}${traitsClause}演出，角色面貌、髮型髮絲、服裝造型與配件細節全部以 2.5D 厚塗插畫質感完整保留原圖畫風。${personaClause}`
  )

  const hasDur = typeof input.durationSec === 'number'
    && Number.isFinite(input.durationSec)
    && input.durationSec > 0
  const durPrefix = hasDur ? `於 ${clampMotionDuration(input.durationSec)} 秒內` : ''
  const rawSummary = String(input.motionSummary || '').trim()
  const customScene = String(input.customScene || '').trim()
  const rawStory = String(input.storyNote || '').trim()

  const qualityLine = '無論全身律動、轉身甩髮動態或近景特寫，均全程鎖定 2.5D 厚塗插畫質感、銳利深色手繪線稿、柔焦繪畫陰影與手繪筆觸，搭配柔焦繪畫景深與手繪光暈，畫面穩定清晰，人物特徵連貫一致，肢體過渡自然流暢。'

  // --- Mode 1: Pure Script-Only Image-to-Video (ZERO @Video1) ---
  if (mode === 'script_only_i2v') {
    const cleanPersona = stripVideoTags(persona)
    const cleanSummary = stripVideoTags(rawSummary)
    const cleanScene = stripVideoTags(customScene)
    const cleanStory = stripVideoTags(rawStory)

    const personaClause = cleanPersona
      ? `性格與神態定調為「${cleanPersona}」，眼神、微表情與舉止全程忠於角色本身氣質。`
      : `全程維持 ${imgTags} 原圖固有氣質、獨立神態與眼神情緒。`

    const identityLine = buildIdentityLine(personaClause)

    const motionLine = cleanSummary
      ? `${durPrefix}以流暢動畫鏡頭推進節奏展開角色表演，動作與節奏編排為：${cleanSummary}，所有姿態與微表情完全由 ${imgTags} 嘅性格氣質自然驅動。`
      : `${durPrefix}以流暢動畫鏡頭推進節奏與柔焦繪畫景深展開角色自然肢體律動與節奏表演，所有姿態、眼神與微表情完全由 ${imgTags} 嘅性格氣質自然驅動。`

    let sceneLine: string
    if (input.sceneMode === 'custom_scene' && cleanScene) {
      sceneLine = cleanStory && cleanStory !== cleanScene
        ? `場景與背景層次以 ${imgTags} 嘅 2.5D 厚塗插畫筆觸、插畫平塗色塊與手繪光暈設定於「${cleanScene}」，呈現柔焦繪畫景深與劇情氛圍「${cleanStory}」，整體背景與角色風格百分百忠於 ${imgTags} 。`
        : `場景與背景層次以 ${imgTags} 嘅 2.5D 厚塗插畫筆觸、插畫平塗色塊與手繪光暈設定於「${cleanScene}」，呈現柔焦繪畫景深，整體背景與色彩百分百忠於 ${imgTags} 。`
    } else if (cleanStory) {
      sceneLine = `場景背景、空間層次與手繪光暈完全以 ${imgTags} 嘅 2.5D 厚塗插畫世界觀展開，呈現柔焦繪畫景深與劇情氛圍「${cleanStory}」，整體風格百分百忠於 ${imgTags} 。`
    } else {
      sceneLine = `場景背景、空間層次、柔焦繪畫景深與手繪光暈完全以 ${imgTags} 嘅 2.5D 厚塗插畫世界觀與主導畫風統一繪製，整體風格百分百忠於 ${imgTags} 。`
    }

    let audioLine: string
    if (input.audioMode === 'original_audio') {
      audioLine = input.hasExtractedAudio
        ? '音效：以 @Audio1 作為主音軌，精準同步背景音樂、節拍卡點與原聲對白節奏。'
        : '音效：搭配貼合當下場景氛圍嘅純淨自然環境聲與細微動作音效。'
    } else if (input.audioMode === 'character_voice') {
      audioLine = input.hasCharacterVoice
        ? '音效：採用 @Audio1 嘅專屬人聲聲線與語氣質感，聲畫節奏與角色表演自然同步。'
        : '音效：搭配貼合角色氣質嘅清晰自然人聲與柔和環境聲。'
    } else {
      audioLine = '音效：搭配貼合當下場景氛圍嘅純淨自然環境聲同細微動作音效。'
    }

    return [identityLine, motionLine, sceneLine, audioLine, qualityLine]
      .filter(Boolean)
      .join('\n\n')
  }

  // --- Mode 2: Full Performance (@Image1 style lock + @Video1 full choreography/expression) ---
  if (mode === 'full_performance') {
    const personaClause = persona ? `角色氣質參考「${persona}」。` : ''
    const identityLine = buildIdentityLine(personaClause)

    const summaryClause = rawSummary ? `（動作重點：${rawSummary}）` : ''
    const motionLine = `${durPrefix}只參考 @Video1 嘅全身肢體動作、舞步編排、手勢節奏、神態起伏與動畫鏡頭推進節奏${summaryClause}，角色、服裝與近景特寫畫風始終鎖定 ${imgTags} 嘅 2.5D 厚塗插畫質感。`

    const sceneLine = input.sceneMode === 'custom_scene' && customScene
      ? `背景與空間層次以 ${imgTags} 嘅 2.5D 厚塗插畫、插畫平塗與手繪光暈設定於「${customScene}」，搭配柔焦繪畫景深，嚴格維持 @Video1 嘅動作走位同動畫鏡頭推進節奏。`
      : `空間構圖參考 @Video1 嘅景別佈局，並將背景、服裝光影、柔焦繪畫景深與手繪光暈完全以 ${imgTags} 嘅 2.5D 厚塗插畫畫風、柔焦繪畫陰影與色彩基調重新統一繪製，令整體風格百分百忠於 ${imgTags} 。`

    let audioLine: string
    if (input.audioMode === 'original_audio') {
      audioLine = input.hasExtractedAudio
        ? '音效：以 @Audio1 作為主音軌，精準同步背景音樂、節拍卡點與原聲對白節奏。'
        : '音效：沿用 @Video1 嘅動作與剪接節奏，搭配貼合當下場景嘅自然環境聲與細微動作音效。'
    } else if (input.audioMode === 'character_voice') {
      audioLine = input.hasCharacterVoice
        ? '音效：採用 @Audio1 嘅專屬人聲聲線與語氣質感，聲畫節奏緊貼 @Video1 嘅神態與動作起伏。'
        : '音效：搭配貼合角色氣質嘅清晰自然人聲與柔和環境聲，節奏緊貼 @Video1 嘅動作起伏。'
    } else {
      audioLine = '音效：沿用 @Video1 嘅動作與剪接節奏，搭配貼合當下場景嘅純淨自然環境聲同細微動作音效。'
    }

    return [identityLine, motionLine, sceneLine, audioLine, qualityLine]
      .filter(Boolean)
      .join('\n\n')
  }

  // --- Mode 3 (Default): Body & Camera Only (Persona Lock — zero expression bleed from @Video1) ---
  const personaClause = persona
    ? `性格與神態定調為「${persona}」，眼神與面部表情全程獨立忠於角色原有人設氣質。`
    : `全程維持 ${imgTags} 原圖固有氣質、獨立神態與眼神情緒。`

  const identityLine = buildIdentityLine(personaClause)

  const summaryClause = rawSummary ? `（肢體與鏡頭重點：${rawSummary}）` : ''
  const motionLine = `${durPrefix}只借鑑 @Video1 嘅身體律動節拍、走位編排、姿態轉換與動畫鏡頭推進節奏${summaryClause}，角色、服裝與近景特寫畫風始終鎖定 ${imgTags} 嘅 2.5D 厚塗插畫質感。`

  let sceneLine: string
  if (input.sceneMode === 'custom_scene' && customScene) {
    const storyTail = rawStory && rawStory !== customScene ? `，並融入故事氛圍「${rawStory}」` : ''
    sceneLine = `背景與空間層次以 ${imgTags} 嘅 2.5D 厚塗插畫、插畫平塗與手繪光暈設定於「${customScene}」${storyTail}，搭配柔焦繪畫景深，嚴格維持 @Video1 嘅身體走位與動畫鏡頭推進節奏。`
  } else if (rawStory) {
    sceneLine = `背景與環境完全以 ${imgTags} 嘅 2.5D 厚塗插畫世界觀、柔焦繪畫陰影、柔焦繪畫景深與手繪光暈營造故事氛圍「${rawStory}」，只借鑑 @Video1 嘅動畫鏡頭推進節奏與景別變化，整體風格百分百忠於 ${imgTags} 。`
  } else {
    sceneLine = `背景環境、空間層次與故事氛圍完全以 ${imgTags} 嘅 2.5D 厚塗插畫世界觀、插畫平塗、柔焦繪畫景深與手繪光暈獨立繪製，僅配合 @Video1 嘅動畫鏡頭推進節奏與景別變化，令整體風格百分百忠於 ${imgTags} 。`
  }

  let audioLine: string
  if (input.audioMode === 'original_audio') {
    audioLine = input.hasExtractedAudio
      ? '音效：以 @Audio1 作為主音軌，精準同步背景音樂、節拍卡點與原聲對白節奏。'
      : '音效：沿用 @Video1 嘅身體律動與剪接拍點，搭配貼合當下場景嘅自然環境聲與細微動作音效。'
  } else if (input.audioMode === 'character_voice') {
    audioLine = input.hasCharacterVoice
      ? '音效：採用 @Audio1 嘅專屬人聲聲線與語氣質感，聲畫節奏緊貼 @Video1 嘅動作拍點。'
      : '音效：搭配貼合角色氣質嘅清晰自然人聲與柔和環境聲，節奏緊貼 @Video1 嘅動作拍點。'
  } else {
    audioLine = '音效：沿用 @Video1 嘅身體律動與剪接節奏，搭配貼合當下場景嘅純淨自然環境聲同細微動作音效。'
  }

  return [identityLine, motionLine, sceneLine, audioLine, qualityLine]
    .filter(Boolean)
    .join('\n\n')
}

const SECTION_START_RE = /^(?:音效[:：]|背景|場景|空間|無論|畫面穩定|整體風格|於\s*\d+\s*秒|以流暢動畫|只借鑑|只參考|沿用|動作)/

/**
 * Strictly non-destructive paragraph formatter for dense single-block prompts
 * (e.g. AI Vision shot-lists). Only inserts `\n\n` at top-level sentence
 * boundaries (`。`) — NEVER deletes, alters, or rewrites any word or character.
 * Already-paragraphed text (containing any `\n`) is returned verbatim.
 */
export function formatPromptParagraphs(raw: string): string {
  if (!raw || raw.includes('\n')) return raw

  const sentences: string[] = []
  let start = 0
  let quoteDepth = 0
  let parenDepth = 0

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (ch === '「' || ch === '『') quoteDepth += 1
    else if (ch === '」' || ch === '』') quoteDepth = Math.max(0, quoteDepth - 1)
    else if (ch === '（' || ch === '(') parenDepth += 1
    else if (ch === '）' || ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '。' && quoteDepth === 0 && parenDepth === 0) {
      sentences.push(raw.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < raw.length) {
    sentences.push(raw.slice(start))
  }

  if (sentences.length <= 1) return raw

  const paragraphs: string[] = []
  let cur = sentences[0]!
  for (let i = 1; i < sentences.length; i += 1) {
    const next = sentences[i]!
    const nextTrim = next.trimStart()
    const shouldBreak =
      SECTION_START_RE.test(nextTrim)
      || cur.length >= 70
      || (cur.length >= 36 && next.length >= 36)
    if (shouldBreak) {
      paragraphs.push(cur)
      cur = next
    } else {
      cur += next
    }
  }
  if (cur) paragraphs.push(cur)

  return paragraphs.length > 1 ? paragraphs.join('\n\n') : raw
}
