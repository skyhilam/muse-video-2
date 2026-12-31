import { describe, expect, it } from 'vitest'
import type {
  MotionAudioMode,
  MotionPromptInput,
  MotionSceneMode,
  MotionTransferMode,
} from '#shared/types/media'
import { buildMotionTransferPrompt, clampMotionDuration, formatPromptParagraphs } from '#shared/utils/motion-prompt'

const NEGATIVE_PHRASES = [
  '避免',
  '不要',
  'avoid',
  'do not',
  'negative prompt',
  '禁止',
  '切勿',
  '唔好',
]

const FORBIDDEN_LIVE_ACTION_TERMS = [
  '真人',
  '實拍',
  '攝影',
  '攝影機',
  '半寫實',
  '電影級',
  '寫實',
]

const REQUIRED_STYLE_ANCHORS = ['忠於參考圖本身嘅媒介', '細緻材質', '角色', '服裝', '背景', '近景特寫']

function assertNoNegativePhrasing(prompt: string): void {
  const lower = prompt.toLowerCase()
  for (const phrase of NEGATIVE_PHRASES) {
    expect(lower, `prompt should not contain negative phrase "${phrase}"`).not.toContain(phrase)
  }
}

function assertNoForbiddenLiveActionTerms(prompt: string): void {
  for (const term of FORBIDDEN_LIVE_ACTION_TERMS) {
    expect(prompt, `prompt should not contain forbidden live-action term "${term}"`).not.toContain(term)
  }
}

function assertReferenceStyleAnchors(prompt: string): void {
  for (const anchor of REQUIRED_STYLE_ANCHORS) {
    expect(prompt, `prompt should contain reference anchor "${anchor}"`).toContain(anchor)
  }
}

function assertCleanTagSpacing(prompt: string): void {
  const tagRe = /@(?:Image|Video|Audio)\d+/g
  let match: RegExpExecArray | null
  while ((match = tagRe.exec(prompt)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (start > 0) {
      expect(/\s/.test(prompt[start - 1]!), `expected space before ${match[0]} in "${prompt}"`).toBe(true)
    }
    if (end < prompt.length) {
      expect(/\s/.test(prompt[end]!), `expected space after ${match[0]} in "${prompt}"`).toBe(true)
    }
  }
}

describe('clampMotionDuration', () => {
  it('defaults to 10 for nullish, NaN, infinite, or non-positive values', () => {
    expect(clampMotionDuration(undefined)).toBe(10)
    expect(clampMotionDuration(null)).toBe(10)
    expect(clampMotionDuration(Number.NaN)).toBe(10)
    expect(clampMotionDuration(Number.POSITIVE_INFINITY)).toBe(10)
    expect(clampMotionDuration(Number.NEGATIVE_INFINITY)).toBe(10)
    expect(clampMotionDuration(0)).toBe(10)
    expect(clampMotionDuration(-5)).toBe(10)
  })

  it('rounds and clamps values into [4, 30]', () => {
    expect(clampMotionDuration(0.5)).toBe(4)
    expect(clampMotionDuration(3.4)).toBe(4)
    expect(clampMotionDuration(3.6)).toBe(4)
    expect(clampMotionDuration(4)).toBe(4)
    expect(clampMotionDuration(7.4)).toBe(7)
    expect(clampMotionDuration(7.5)).toBe(8)
    expect(clampMotionDuration(15)).toBe(15)
    expect(clampMotionDuration(30)).toBe(30)
    expect(clampMotionDuration(30.4)).toBe(30)
    expect(clampMotionDuration(45)).toBe(30)
  })
})

describe('buildMotionTransferPrompt', () => {
  const baseInput: MotionPromptInput = {
    characterName: 'Luna',
    characterTraits: '銀白短髮、黑色皮褸、紅框眼鏡',
    imageCount: 1,
    audioMode: 'original_audio',
    hasExtractedAudio: true,
    hasCharacterVoice: false,
    sceneMode: 'keep_scene',
  }

  it('defaults to body_camera_only (Persona Lock), locks @Image1 style & persona, and never copies @Video1 expressions', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      characterPersona: '高冷威嚴、眼神銳利淡漠、舉止從容',
    })
    expect(prompt).toContain('整體畫面全程鎖定 @Image1 嘅角色身份與造型；畫風：忠於參考圖本身嘅媒介、細緻材質、光影、色彩及輪廓，由 @Image1 嘅角色「Luna」（銀白短髮、黑色皮褸、紅框眼鏡）演出，角色面貌、髮型髮絲、服裝造型與配件細節全部準確完整保留。')
    expect(prompt).toContain('性格與神態定調為「高冷威嚴、眼神銳利淡漠、舉止從容」')
    expect(prompt).toContain('只借鑑 @Video1 嘅身體律動節拍、走位編排、姿態轉換與鏡頭推進節奏')
    expect(prompt).toContain('忠於 @Image1')
    expect(prompt).toContain('身份、髮型、服裝、背景、手持道具、文字及標誌均以 @Image1 或用戶明示設定為準')
    expect(prompt).toContain('雙手自然維持參考圖嘅道具配置')
    expect(prompt).toContain('表情與神態忠於角色本人')
    expect(prompt).not.toContain('神態起伏')
    expect(prompt).not.toContain('保留 @Video1 原有嘅背景場景')
    expect(prompt).not.toContain('取代')
    expect(prompt).not.toContain('@Image2')
    expect(prompt).toContain('@Video1')
    expect(prompt).toContain('@Audio1')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('isolates each explicit visual preset from motion and avoids forcing coarse outlines', () => {
    for (const transferMode of ['body_camera_only', 'script_only_i2v', 'full_performance'] as const) {
      for (const [visualStyle, anchor] of [
        ['preserve_reference', '忠於參考圖本身嘅媒介'],
        ['photoreal', '真人寫實攝影質感'],
        ['refined_2p5d', '精緻 2.5D 半寫實插畫'],
        ['clean_anime', '細緻動漫插畫'],
      ] as const) {
        const prompt = buildMotionTransferPrompt({ ...baseInput, transferMode, visualStyle })
        expect(prompt).toContain(anchor)
        expect(prompt).not.toMatch(/銳利深色手繪線稿|插畫平塗|2.5D 厚塗/)
        expect(prompt).toContain('角色身份與造型')
        if (transferMode === 'script_only_i2v') expect(prompt).not.toMatch(/@Video/)
      }
    }
  })

  it('falls back to original portrait demeanor when body_camera_only has no explicit persona', () => {
    const prompt = buildMotionTransferPrompt(baseInput)
    expect(prompt).toContain('全程維持 @Image1 原圖固有氣質、獨立神態與眼神情緒。')
    expect(prompt).not.toContain('神態起伏')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('generates script_only_i2v pure Image-to-Video prompt with ZERO @Video1 occurrences', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      transferMode: 'script_only_i2v',
      characterPersona: '冷靜克制、目光深邃',
      motionSummary: '緩慢抬手拂過衣領並微側身，動畫鏡頭平穩緩推',
      storyNote: '暗黑哥德古堡長廊獨行時刻',
      sceneMode: 'custom_scene',
      customScene: '燭光搖曳嘅哥德式石廊',
      durationSec: 15,
      audioMode: 'motion_only',
    })
    expect(prompt).not.toMatch(/@Video\d*/i)
    expect(prompt).not.toContain('@Audio1')
    expect(prompt).toContain('整體畫面全程鎖定 @Image1 嘅角色身份與造型')
    expect(prompt).toContain('性格與神態定調為「冷靜克制、目光深邃」')
    expect(prompt).toContain('於 15 秒內')
    expect(prompt).toContain('緩慢抬手拂過衣領並微側身，動畫鏡頭平穩緩推')
    expect(prompt).toContain('燭光搖曳嘅哥德式石廊')
    expect(prompt).toContain('暗黑哥德古堡長廊獨行時刻')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)

    // Even if user/summary text accidentally contains @Video1, script_only_i2v strips it
    const sanitized = buildMotionTransferPrompt({
      ...baseInput,
      transferMode: 'script_only_i2v',
      motionSummary: '跟住 @Video1 轉身揮手',
      audioMode: 'original_audio',
      hasExtractedAudio: false,
    })
    expect(sanitized).not.toMatch(/@Video\d*/i)
    assertCleanTagSpacing(sanitized)
    assertNoNegativePhrasing(sanitized)
    assertNoForbiddenLiveActionTerms(sanitized)
    assertReferenceStyleAnchors(sanitized)
  })

  it('supports full_performance mode keeping @Image1 master style lock with @Video1 full choreography & timing', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      transferMode: 'full_performance',
      motionSummary: '正面節拍擺手並微側頭',
    })
    expect(prompt).toContain('整體畫面全程鎖定 @Image1 嘅角色身份與造型')
    expect(prompt).toContain('只參考 @Video1 嘅全身肢體動作、舞步編排、手勢節奏、神態起伏與鏡頭推進節奏')
    expect(prompt).toContain('空間構圖參考 @Video1 嘅景別佈局，並將背景、服裝光影完全以 @Image1 嘅選定畫風與色彩基調重新統一繪製')
    expect(prompt).not.toContain('保留 @Video1 原有嘅背景場景')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('falls back to scene ambient sound synced to @Video1 motion when original_audio has no extracted audio', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      audioMode: 'original_audio',
      hasExtractedAudio: false,
    })
    expect(prompt).toContain('@Video1')
    expect(prompt).not.toContain('@Audio1')
    expect(prompt).not.toContain('原片聲音')
    expect(prompt).toContain('自然環境聲與細微動作音效')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('uses clean scene ambient audio without @Audio1 in motion_only mode', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      audioMode: 'motion_only',
      hasExtractedAudio: true,
      hasCharacterVoice: true,
    })
    expect(prompt).toContain('@Image1')
    expect(prompt).toContain('@Video1')
    expect(prompt).not.toContain('@Audio1')
    expect(prompt).toContain('純淨自然環境聲')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('binds @Audio1 in character_voice mode only when hasCharacterVoice is true', () => {
    const withVoice = buildMotionTransferPrompt({
      ...baseInput,
      audioMode: 'character_voice',
      hasExtractedAudio: false,
      hasCharacterVoice: true,
    })
    expect(withVoice).toContain('@Audio1')
    expect(withVoice).toContain('人聲聲線')
    assertCleanTagSpacing(withVoice)
    assertNoNegativePhrasing(withVoice)
    assertNoForbiddenLiveActionTerms(withVoice)
    assertReferenceStyleAnchors(withVoice)

    const withoutVoice = buildMotionTransferPrompt({
      ...baseInput,
      audioMode: 'character_voice',
      hasExtractedAudio: false,
      hasCharacterVoice: false,
    })
    expect(withoutVoice).not.toContain('@Audio1')
    expect(withoutVoice).toContain('自然人聲')
    assertCleanTagSpacing(withoutVoice)
    assertNoNegativePhrasing(withoutVoice)
    assertNoForbiddenLiveActionTerms(withoutVoice)
    assertReferenceStyleAnchors(withoutVoice)
  })

  it('places character into customScene in @Image1 master style while preserving @Video1 motion', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      sceneMode: 'custom_scene',
      customScene: '賽博龐克雨夜霓虹街頭，濕漉地面倒影',
    })
    expect(prompt).toContain('背景與空間層次以 @Image1 嘅選定畫風與色彩設定於「賽博龐克雨夜霓虹街頭，濕漉地面倒影」')
    expect(prompt).toContain('嚴格維持 @Video1 嘅身體走位與鏡頭推進節奏')
    expect(prompt).not.toContain('保留 @Video1 原有嘅背景場景')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('falls back gracefully to image-dominant world wording when custom_scene is blank', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      sceneMode: 'custom_scene',
      customScene: '   ',
    })
    expect(prompt).toContain('以 @Image1 嘅選定畫風與原圖環境獨立繪製')
    expect(prompt).not.toContain('保留 @Video1 原有嘅背景場景')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('binds multiple space-separated @Image tags when imageCount > 1', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      imageCount: 3,
    })
    expect(prompt).toContain('@Image1 @Image2 @Image3 多角度參考')
    expect(prompt).not.toContain('@Image4')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('weaves optional motionSummary and clamped durationSec seamlessly', () => {
    const prompt = buildMotionTransferPrompt({
      ...baseInput,
      durationSec: 38,
      motionSummary: '先原地轉身揮手，再慢速推進至特寫',
    })
    expect(prompt).toContain('於 30 秒內')
    expect(prompt).toContain('先原地轉身揮手，再慢速推進至特寫')
    assertCleanTagSpacing(prompt)
    assertNoNegativePhrasing(prompt)
    assertNoForbiddenLiveActionTerms(prompt)
    assertReferenceStyleAnchors(prompt)
  })

  it('locks reference visual fidelity including hair-flip and close-up across all 3 modes for Sky 10s dance scenario', () => {
    const modes: MotionTransferMode[] = ['body_camera_only', 'script_only_i2v', 'full_performance']
    for (const transferMode of modes) {
      const prompt = buildMotionTransferPrompt({
        characterName: 'Sky 角色',
        characterTraits: '長髮飄逸、多層次洋裝',
        characterPersona: '自信俐落、眼神專注',
        transferMode,
        imageCount: 1,
        audioMode: 'motion_only',
        hasExtractedAudio: false,
        hasCharacterVoice: false,
        sceneMode: 'keep_scene',
        durationSec: 10,
        motionSummary: '中景起舞轉身甩髮並平穩推進至近景特寫',
      })
      expect(prompt).toContain('於 10 秒內')
      expect(prompt).toContain('無論全身律動、轉身甩髮動態或近景特寫，均全程維持細緻材質、自然光影與連貫畫風')
      if (transferMode === 'script_only_i2v') {
        expect(prompt).not.toMatch(/@Video\d*/i)
      } else {
        expect(prompt).toContain('@Video1')
      }
      assertCleanTagSpacing(prompt)
      assertNoNegativePhrasing(prompt)
      assertNoForbiddenLiveActionTerms(prompt)
      assertReferenceStyleAnchors(prompt)
    }
  })

  it('omits legacy characterTraits and locks per-shoot outfit photo when usingCustomOutfit is true across all 3 modes', () => {
    const modes: MotionTransferMode[] = ['body_camera_only', 'script_only_i2v', 'full_performance']
    for (const transferMode of modes) {
      const prompt = buildMotionTransferPrompt({
        ...baseInput,
        characterName: 'Ada',
        characterTraits: '黑色蕾絲長裙、舊款紅框眼鏡',
        characterPersona: '高冷威嚴、眼神銳利淡漠',
        usingCustomOutfit: true,
        transferMode,
        imageCount: 1,
        audioMode: 'motion_only',
      })
      expect(prompt).toContain('整體畫面全程鎖定 @Image1 嘅角色身份與造型；畫風：忠於參考圖本身嘅媒介、細緻材質、光影、色彩及輪廓，由 @Image1 嘅角色「Ada」演出，角色面貌、髮型髮絲、本次上傳造型圖嘅服裝布料與配件細節全部準確完整呈現。')
      expect(prompt).toContain('高冷威嚴、眼神銳利淡漠')
      expect(prompt).not.toContain('黑色蕾絲長裙')
      expect(prompt).not.toContain('舊款紅框眼鏡')
      if (transferMode === 'script_only_i2v') {
        expect(prompt).not.toMatch(/@Video\d*/i)
      } else {
        expect(prompt).toContain('@Video1')
      }
      assertCleanTagSpacing(prompt)
      assertNoNegativePhrasing(prompt)
      assertNoForbiddenLiveActionTerms(prompt)
      assertReferenceStyleAnchors(prompt)
    }
  })

  it('maintains tag spacing and zero negative phrasing across all transferMode x audioMode x sceneMode combinations', () => {
    const transferModes: MotionTransferMode[] = ['body_camera_only', 'script_only_i2v', 'full_performance']
    const audioModes: MotionAudioMode[] = ['original_audio', 'motion_only', 'character_voice']
    const sceneModes: MotionSceneMode[] = ['keep_scene', 'custom_scene']

    for (const transferMode of transferModes) {
      for (const audioMode of audioModes) {
        for (const sceneMode of sceneModes) {
          const prompt = buildMotionTransferPrompt({
            characterName: '',
            characterTraits: '',
            characterPersona: '沉著冷靜',
            storyNote: '孤獨巡夜',
            transferMode,
            imageCount: 2,
            audioMode,
            hasExtractedAudio: audioMode === 'original_audio',
            hasCharacterVoice: audioMode === 'character_voice',
            sceneMode,
            customScene: sceneMode === 'custom_scene' ? '晨霧海邊木棧道' : undefined,
            durationSec: 8,
          })
          expect(prompt).toContain('@Image1 @Image2 多角度參考')
          expect(prompt).toContain('於 8 秒內')
          expect(prompt).not.toContain('取代')
          if (transferMode === 'script_only_i2v') {
            expect(prompt).not.toMatch(/@Video\d*/i)
          } else {
            expect(prompt).toContain('@Video1')
          }
          if (transferMode === 'body_camera_only') {
            expect(prompt).not.toContain('神態起伏')
          }
          if (audioMode === 'motion_only') {
            expect(prompt).not.toContain('@Audio1')
          } else {
            expect(prompt).toContain('@Audio1')
          }
          assertCleanTagSpacing(prompt)
          assertNoNegativePhrasing(prompt)
          assertNoForbiddenLiveActionTerms(prompt)
          assertReferenceStyleAnchors(prompt)
        }
      }
    }
  })

  it('formats all 3 transfer modes into 5 clear blank-line separated paragraphs without altering wording', () => {
    const modes: MotionTransferMode[] = ['body_camera_only', 'script_only_i2v', 'full_performance']
    for (const transferMode of modes) {
      const prompt = buildMotionTransferPrompt({
        ...baseInput,
        transferMode,
        characterPersona: '高冷威嚴、眼神銳利',
        durationSec: 10,
      })
      const paragraphs = prompt.split('\n\n')
      expect(paragraphs.length).toBe(5)
      expect(paragraphs[0]).toContain('整體畫面全程鎖定')
      expect(paragraphs[1]).toContain('於 10 秒內')
      expect(paragraphs[2]).toMatch(/場景|背景|空間構圖/)
      expect(paragraphs[3]).toContain('音效：')
      expect(paragraphs[4]).toContain('無論全身律動')
    }
  })
})

describe('formatPromptParagraphs', () => {
  it('only inserts blank lines between sentences and preserves every single character verbatim', () => {
    const dense =
      '整體畫面全程鎖定 @Image1 嘅 2.5D 厚塗插畫風格，由 @Image1 嘅角色「Luna」演出。性格與神態定調為「高冷威嚴」。於 10 秒內只借鑑 @Video1 嘅身體律動節拍與鏡頭推進節奏，畫風鎖定 @Image1 。背景環境完全以 @Image1 嘅 2.5D 厚塗插畫世界觀繪製。音效：搭配貼合場景嘅自然環境聲。無論全身律動或近景特寫，均全程保持畫面穩定清晰。'
    const formatted = formatPromptParagraphs(dense)
    expect(formatted).toContain('\n\n')
    expect(formatted.split('\n\n').length).toBeGreaterThanOrEqual(4)
    expect(formatted.replace(/\n+/g, '')).toBe(dense)
  })

  it('returns already-paragraphed or user-edited text completely unchanged', () => {
    const manual = '第一段自訂提示詞。\n\n第二段唔好改我嘅換行。第三句同段。'
    expect(formatPromptParagraphs(manual)).toBe(manual)
    const singleNewline = '第一行\n第二行'
    expect(formatPromptParagraphs(singleNewline)).toBe(singleNewline)
  })

  it('never splits inside quotes or parentheses', () => {
    const withQuote = '角色望向鏡頭說出對白：「好耐冇見。今日天氣唔錯。」並微笑點頭。音效：自然環境聲。'
    const formatted = formatPromptParagraphs(withQuote)
    expect(formatted).toContain('「好耐冇見。今日天氣唔錯。」')
    expect(formatted.replace(/\n+/g, '')).toBe(withQuote)
  })
})
