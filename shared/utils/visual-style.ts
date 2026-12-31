export const VISUAL_STYLES = {
  preserve_reference: { label: '跟參考圖（預設）', direction: '忠於參考圖本身嘅媒介、細緻材質、光影、色彩及輪廓' },
  photoreal: { label: '真人寫實', direction: '真人寫實攝影質感，自然皮膚紋理、布料細節、柔和光影與真實景深' },
  refined_2p5d: { label: '精緻 2.5D', direction: '精緻 2.5D 半寫實插畫，立體柔和光影、細膩材質、自然漸層與纖細輪廓' },
  clean_anime: { label: '細緻動漫', direction: '細緻動漫插畫，乾淨纖細線條、柔和色彩與層次清晰嘅光影' },
} as const
export type VisualStyle = keyof typeof VISUAL_STYLES

export function normalizeVisualStyle(value: unknown): VisualStyle {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VISUAL_STYLES, value)
    ? value as VisualStyle : 'preserve_reference'
}
export function visualStyleDirection(value: unknown): string {
  return VISUAL_STYLES[normalizeVisualStyle(value)].direction
}
