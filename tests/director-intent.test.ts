import { describe, expect, it } from 'vitest'
import type { DirectorIntentInput } from '#shared/types/media'
import { buildIterationPrompt, inferDirectorIntent } from '#shared/utils/director-intent'

const NEGATIVE_PHRASES = [
  '避免',
  '不要',
  'avoid',
  'do not',
  'negative prompt',
]

function assertNoNegativePhrasing(prompt: string): void {
  const lower = prompt.toLowerCase()
  for (const phrase of NEGATIVE_PHRASES) {
    expect(lower, `prompt must not contain "${phrase}"`).not.toContain(phrase)
  }
}

function assertCleanTokenSpacing(prompt: string): void {
  const tokenRe = /@(?:Image|Video|Audio)\d+|the previous video/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(prompt)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (start > 0) {
      expect(/\s/.test(prompt[start - 1]!), `expected space before "${match[0]}" in "${prompt}"`).toBe(true)
    }
    if (end < prompt.length) {
      expect(/\s/.test(prompt[end]!), `expected space after "${match[0]}" in "${prompt}"`).toBe(true)
    }
  }
}

function makeInput(overrides: Partial<DirectorIntentInput> = {}): DirectorIntentInput {
  return {
    text: '',
    hasActiveCompletedTake: false,
    activeTakeRatio: null,
    activeTakeDuration: null,
    castName: null,
    imageCount: 0,
    hasVideo: false,
    videoRatio: null,
    videoDuration: null,
    hasExtractedAudio: false,
    hasStandaloneAudio: false,
    hasCastVoice: false,
    ...overrides,
  }
}

describe('inferDirectorIntent', () => {
  it('routes direct_mux when completed take + standalone audio exists', () => {
    const plan = inferDirectorIntent(makeInput({
      hasActiveCompletedTake: true,
      activeTakeRatio: '9:16',
      activeTakeDuration: 12,
      hasStandaloneAudio: true,
    }))
    expect(plan).toMatchObject({
      kind: 'direct_mux',
      actionLabel: '🎵 立即無損合音',
      summaryLabel: '無損合音（零 API 扣費）',
      ratio: '9:16',
      duration: 12,
      useAutoMux: false,
      shouldAiPolish: false,
    })
  })

  it('routes direct_mux from Cantonese/Chinese/English audio mux commands even when Cast is selected', () => {
    for (const phrase of ['合音', '換歌', '換聲', '貼返原片歌', '貼返首 BGM', '套用原片音樂', 'replace audio']) {
      const plan = inferDirectorIntent(makeInput({
        text: phrase,
        hasActiveCompletedTake: true,
        activeTakeRatio: '16:9',
        activeTakeDuration: 8.2,
        castName: 'Luna',
        imageCount: 2,
        hasVideo: false,
      }))
      expect(plan.kind, `expected direct_mux for "${phrase}"`).toBe('direct_mux')
      expect(plan.shouldAiPolish).toBe(false)
      expect(plan.duration).toBe(8)
    }
  })

  it('routes motion_transfer with default body_camera_only Persona Lock + Auto-Mux when extracted audio exists', () => {
    const plan = inferDirectorIntent(makeInput({
      castName: '小美',
      imageCount: 2,
      hasVideo: true,
      videoRatio: '9:16',
      videoDuration: 15.2,
      hasExtractedAudio: true,
    }))
    expect(plan).toMatchObject({
      kind: 'motion_transfer',
      actionLabel: '⚡ 立即驅動生成',
      ratio: '9:16',
      duration: 15,
      sceneOverride: null,
      audioMode: 'motion_only',
      useAutoMux: true,
      shouldAiPolish: false,
      transferMode: 'body_camera_only',
      omitReferenceVideo: false,
    })
    expect(plan.summaryLabel).toContain('鎖性格驅動「小美」')
    expect(plan.summaryLabel).toContain('9:16')
    expect(plan.summaryLabel).toContain('15s')
    expect(plan.summaryLabel).toContain('出片自動合回原片 BGM')
  })

  it('supports script_only_i2v and full_performance transferMode flags & labels', () => {
    const scriptOnly = inferDirectorIntent(makeInput({
      castName: 'Luna',
      imageCount: 1,
      hasVideo: true,
      videoRatio: '9:16',
      videoDuration: 19,
      preferredDuration: 15,
      transferMode: 'script_only_i2v',
      hasExtractedAudio: true,
    }))
    expect(scriptOnly).toMatchObject({
      kind: 'motion_transfer',
      actionLabel: '✦ 純圖驅動生成',
      ratio: '9:16',
      duration: 15,
      transferMode: 'script_only_i2v',
      omitReferenceVideo: true,
      useAutoMux: true,
    })
    expect(scriptOnly.summaryLabel).toContain('純圖驅動「Luna」')
    expect(scriptOnly.summaryLabel).toContain('15s')
    expect(scriptOnly.summaryLabel).toContain('不送原片零污染')
    expect(scriptOnly.summaryLabel).toContain('出片自動合回原片 BGM')

    const fullPerf = inferDirectorIntent(makeInput({
      castName: 'Luna',
      imageCount: 1,
      hasVideo: true,
      videoRatio: '9:16',
      videoDuration: 12,
      transferMode: 'full_performance',
      hasExtractedAudio: false,
    }))
    expect(fullPerf).toMatchObject({
      kind: 'motion_transfer',
      actionLabel: '⚡ 立即驅動生成',
      transferMode: 'full_performance',
      omitReferenceVideo: false,
    })
    expect(fullPerf.summaryLabel).toContain('全動作驅動「Luna」')
    expect(fullPerf.summaryLabel).not.toContain('不送原片零污染')
  })

  it('respects mute/no-bgm overrides and disables Auto-Mux without creating bogus sceneOverride', () => {
    for (const phrase of ['唔要原片歌', '純環境音', 'no bgm', '不要原片音樂']) {
      const plan = inferDirectorIntent(makeInput({
        text: phrase,
        castName: '小美',
        imageCount: 1,
        hasVideo: true,
        videoRatio: '9:16',
        videoDuration: 10,
        hasExtractedAudio: true,
      }))
      expect(plan.kind).toBe('motion_transfer')
      expect(plan.audioMode).toBe('motion_only')
      expect(plan.useAutoMux).toBe(false)
      expect(plan.sceneOverride).toBeNull()
    }
  })

  it('switches motion_transfer to character_voice when requested and hasCastVoice is true', () => {
    const plan = inferDirectorIntent(makeInput({
      text: '用佢把聲配音',
      castName: 'Luna',
      imageCount: 1,
      hasVideo: true,
      videoRatio: '9:16',
      videoDuration: 9.7,
      hasExtractedAudio: true,
      hasCastVoice: true,
    }))
    expect(plan.kind).toBe('motion_transfer')
    expect(plan.audioMode).toBe('character_voice')
    expect(plan.useAutoMux).toBe(false)
    expect(plan.sceneOverride).toBeNull()
    expect(plan.duration).toBe(10)

    // Without saved cast voice, falls back cleanly to Auto-Mux
    const noVoice = inferDirectorIntent(makeInput({
      text: '用角色聲線',
      castName: 'Luna',
      imageCount: 1,
      hasVideo: true,
      hasExtractedAudio: true,
      hasCastVoice: false,
    }))
    expect(noVoice.audioMode).toBe('motion_only')
    expect(noVoice.useAutoMux).toBe(true)
  })

  it('parses Cantonese, Chinese, and English scene overrides alongside audio directives', () => {
    const p1 = inferDirectorIntent(makeInput({
      text: '換去賽博龐克雨夜霓虹街頭',
      castName: '小美',
      imageCount: 1,
      hasVideo: true,
      hasExtractedAudio: true,
    }))
    expect(p1.sceneOverride).toBe('賽博龐克雨夜霓虹街頭')
    expect(p1.useAutoMux).toBe(true)
    expect(p1.shouldAiPolish).toBe(true)

    const p2 = inferDirectorIntent(makeInput({
      text: '背景換去東京涉谷十字路口，唔要原片歌',
      castName: '小美',
      imageCount: 1,
      hasVideo: true,
      hasExtractedAudio: true,
    }))
    expect(p2.sceneOverride).toBe('東京涉谷十字路口')
    expect(p2.audioMode).toBe('motion_only')
    expect(p2.useAutoMux).toBe(false)

    const p3 = inferDirectorIntent(makeInput({
      text: 'change scene to snowy Hokkaido rooftop',
      imageCount: 1,
      hasVideo: true,
      videoDuration: 42,
      hasExtractedAudio: false,
    }))
    expect(p3.sceneOverride).toBe('snowy Hokkaido rooftop')
    expect(p3.duration).toBe(30) // clamped to 30s

    const p4 = inferDirectorIntent(makeInput({
      text: '雨夜香港霓虹街頭，濕漉地面倒影',
      imageCount: 1,
      hasVideo: true,
      hasExtractedAudio: true,
    }))
    expect(p4.sceneOverride).toBe('雨夜香港霓虹街頭，濕漉地面倒影')
  })

  it('respects autoMuxPreferred: false on motion_transfer', () => {
    const plan = inferDirectorIntent(makeInput({
      castName: '小美',
      imageCount: 1,
      hasVideo: true,
      hasExtractedAudio: true,
      autoMuxPreferred: false,
    }))
    expect(plan.kind).toBe('motion_transfer')
    expect(plan.useAutoMux).toBe(false)
    expect(plan.audioMode).toBe('motion_only')
  })

  it('routes iterate_continue from Cantonese/Chinese/English continuation phrasing', () => {
    for (const phrase of ['續拍落去，推開門走出陽光街道', '下一鏡拉遠航拍', 'extend with a slow pan']) {
      const plan = inferDirectorIntent(makeInput({
        text: phrase,
        hasActiveCompletedTake: true,
        activeTakeRatio: '9:16',
        activeTakeDuration: 8,
      }))
      expect(plan.kind, `expected iterate_continue for "${phrase}"`).toBe('iterate_continue')
      expect(plan.actionLabel).toBe('⏭ 立即原生續拍')
      expect(plan.ratio).toBe('9:16')
      expect(plan.duration).toBe(8)
      expect(plan.shouldAiPolish).toBe(true)
    }
  })

  it('routes iterate_edit when user describes changes on an active completed take', () => {
    const plan = inferDirectorIntent(makeInput({
      text: '最後 3 秒改慢鏡，加雨夜霓虹反射',
      hasActiveCompletedTake: true,
      activeTakeRatio: '16:9',
      activeTakeDuration: 10.4,
    }))
    expect(plan).toMatchObject({
      kind: 'iterate_edit',
      actionLabel: '🎬 立即改呢鏡',
      ratio: '16:9',
      duration: 10,
      shouldAiPolish: true,
    })
  })

  it('routes image_to_video and text_to_video cleanly and respects shouldAiPolish rules', () => {
    const imgPlan = inferDirectorIntent(makeInput({
      text: '慢慢轉身微笑',
      castName: '小美',
      imageCount: 2,
    }))
    expect(imgPlan).toMatchObject({
      kind: 'image_to_video',
      actionLabel: '✦ 立即開拍',
      shouldAiPolish: true,
    })

    const txtBrief = inferDirectorIntent(makeInput({
      text: '雨夜香港霓虹街頭慢鏡',
    }))
    expect(txtBrief).toMatchObject({
      kind: 'text_to_video',
      actionLabel: '✦ 立即開拍',
      shouldAiPolish: true,
    })

    // Explicit @Tag or long detailed prompt (>= 36 chars) skips AI polish
    const withTag = inferDirectorIntent(makeInput({
      text: '@Image1 慢速回眸',
      imageCount: 1,
    }))
    expect(withTag.shouldAiPolish).toBe(false)

    const longText = inferDirectorIntent(makeInput({
      text: '清晨第一道金色陽光穿透層疊雲海，鏡頭由山谷低空航拍緩慢抬升，掠過覆滿薄霧嘅松林與蜿蜒石徑。',
    }))
    expect(longText.shouldAiPolish).toBe(false)
  })

  it('honors explicit preferredRatio and preferredDuration overrides across intents', () => {
    // Motion transfer: user picks 15s and 16:9 over a 19s 9:16 source video
    const mt = inferDirectorIntent(makeInput({
      castName: 'Luna',
      imageCount: 1,
      hasVideo: true,
      videoRatio: '9:16',
      videoDuration: 19,
      preferredRatio: '16:9',
      preferredDuration: 15,
      hasExtractedAudio: true,
    }))
    expect(mt.kind).toBe('motion_transfer')
    expect(mt.ratio).toBe('16:9')
    expect(mt.duration).toBe(15)
    expect(mt.summaryLabel).toContain('16:9')
    expect(mt.summaryLabel).toContain('15s')
    expect(mt.summaryLabel).not.toContain('19s')

    // Iterate edit & continue: user override wins over activeTakeRatio/activeTakeDuration
    const edit = inferDirectorIntent(makeInput({
      text: '換去雨夜霓虹',
      hasActiveCompletedTake: true,
      activeTakeRatio: '9:16',
      activeTakeDuration: 19,
      preferredRatio: '21:9',
      preferredDuration: 12,
    }))
    expect(edit.kind).toBe('iterate_edit')
    expect(edit.ratio).toBe('21:9')
    expect(edit.duration).toBe(12)
    expect(edit.summaryLabel).toContain('21:9')
    expect(edit.summaryLabel).toContain('12s')

    const cont = inferDirectorIntent(makeInput({
      text: '續拍落去',
      hasActiveCompletedTake: true,
      activeTakeRatio: '9:16',
      activeTakeDuration: 19,
      preferredDuration: 8,
    }))
    expect(cont.kind).toBe('iterate_continue')
    expect(cont.ratio).toBe('9:16')
    expect(cont.duration).toBe(8)
    expect(cont.summaryLabel).toContain('8s')

    // image_to_video & text_to_video honor preferredRatio / clamped preferredDuration
    const i2v = inferDirectorIntent(makeInput({
      castName: 'Luna',
      imageCount: 1,
      preferredRatio: '3:4',
      preferredDuration: 45,
    }))
    expect(i2v.kind).toBe('image_to_video')
    expect(i2v.ratio).toBe('3:4')
    expect(i2v.duration).toBe(30)
    expect(i2v.summaryLabel).toContain('3:4')
    expect(i2v.summaryLabel).toContain('30s')

    const t2v = inferDirectorIntent(makeInput({
      text: '雨夜電車',
      preferredRatio: '16:9',
      preferredDuration: 2,
    }))
    expect(t2v.kind).toBe('text_to_video')
    expect(t2v.ratio).toBe('16:9')
    expect(t2v.duration).toBe(4)
    expect(t2v.summaryLabel).toContain('16:9')
    expect(t2v.summaryLabel).toContain('4s')
  })

  it('handles persona-only Cast (castHasImages: false) awaiting per-shoot outfit image vs text-only vs uploaded outfit', () => {
    // 1. Persona-only Cast + motion video, no outfit image yet -> needsOutfitImage: true
    const withVideoOnly = inferDirectorIntent(makeInput({
      castName: 'Ada',
      castHasImages: false,
      imageCount: 0,
      hasVideo: true,
      videoRatio: '9:16',
      videoDuration: 15.2,
      hasExtractedAudio: true,
    }))
    expect(withVideoOnly).toMatchObject({
      kind: 'image_to_video',
      needsOutfitImage: true,
      actionLabel: '👗 請先上傳造型圖',
      ratio: '9:16',
      duration: 15,
      sceneOverride: null,
      audioMode: 'motion_only',
      useAutoMux: false,
      shouldAiPolish: false,
    })
    expect(withVideoOnly.summaryLabel).toContain('已套用人設「Ada」＋動作片 · 請上傳今次造型圖')

    // 2. Persona-only Cast alone (empty text, no video, no outfit image) -> needsOutfitImage: true
    const castAlone = inferDirectorIntent(makeInput({
      castName: 'Ada',
      castHasImages: false,
      imageCount: 0,
      hasVideo: false,
    }))
    expect(castAlone).toMatchObject({
      kind: 'image_to_video',
      needsOutfitImage: true,
      summaryLabel: '角色人設「Ada」· 請上傳今次造型圖與動作片',
      actionLabel: '👗 請先上傳造型圖',
      ratio: null,
      duration: null,
      sceneOverride: null,
      audioMode: 'motion_only',
      useAutoMux: false,
      shouldAiPolish: false,
    })

    // 3. Persona-only Cast + text prompt (no images, no video) -> text_to_video under persona
    const textOnly = inferDirectorIntent(makeInput({
      text: '雨夜中環霓虹街頭緩步行過',
      castName: 'Ada',
      castHasImages: false,
      imageCount: 0,
      hasVideo: false,
    }))
    expect(textOnly).toMatchObject({
      kind: 'text_to_video',
      needsOutfitImage: false,
      actionLabel: '✦ 立即開拍',
      shouldAiPolish: true,
    })
    expect(textOnly.summaryLabel.startsWith('角色人設「Ada」文生片')).toBe(true)

    // 4. Once today's outfit image is uploaded (imageCount: 1) + video -> full motion_transfer!
    const readyToShoot = inferDirectorIntent(makeInput({
      castName: 'Ada',
      castHasImages: false,
      imageCount: 1,
      hasVideo: true,
      videoRatio: '9:16',
      videoDuration: 15,
      hasExtractedAudio: true,
    }))
    expect(readyToShoot).toMatchObject({
      kind: 'motion_transfer',
      actionLabel: '⚡ 立即驅動生成',
      ratio: '9:16',
      duration: 15,
      useAutoMux: true,
      transferMode: 'body_camera_only',
    })
    expect(readyToShoot.needsOutfitImage).toBeFalsy()
    expect(readyToShoot.summaryLabel).toContain('鎖性格驅動「Ada」')
  })
})

describe('buildIterationPrompt', () => {
  it('builds strictly positive iterate_edit prompt with clean ASCII spacing around all tags', () => {
    const prompt = buildIterationPrompt('iterate_edit', '最後 3 秒改慢鏡，加強雨夜霓虹反光', {
      imageCount: 2,
      hasAudio: true,
    })
    expect(prompt).toContain('@Video1')
    expect(prompt).toContain('@Image1 @Image2')
    expect(prompt).toContain('@Audio1')
    expect(prompt).toContain('最後 3 秒改慢鏡，加強雨夜霓虹反光')
    assertCleanTokenSpacing(prompt)
    assertNoNegativePhrasing(prompt)
  })

  it('builds strictly positive iterate_continue prompt with spaced "the previous video" token', () => {
    const prompt = buildIterationPrompt('iterate_continue', '主角轉身推開木門步入晨光街道', {
      imageCount: 1,
      hasAudio: false,
    })
    expect(prompt).toContain('the previous video')
    expect(prompt).toContain('@Image1')
    expect(prompt).not.toContain('@Audio1')
    expect(prompt).toContain('主角轉身推開木門步入晨光街道')
    assertCleanTokenSpacing(prompt)
    assertNoNegativePhrasing(prompt)
  })

  it('normalizes glued tags inside userText and handles empty userText gracefully', () => {
    const glued = buildIterationPrompt('iterate_edit', '喺@Video1前景加入@Image1角色')
    assertCleanTokenSpacing(glued)
    assertNoNegativePhrasing(glued)

    const emptyEdit = buildIterationPrompt('iterate_edit', '   ')
    expect(emptyEdit).toContain('@Video1')
    assertCleanTokenSpacing(emptyEdit)
    assertNoNegativePhrasing(emptyEdit)

    const emptyCont = buildIterationPrompt('iterate_continue', '')
    expect(emptyCont).toContain('the previous video')
    assertCleanTokenSpacing(emptyCont)
    assertNoNegativePhrasing(emptyCont)
  })
})
