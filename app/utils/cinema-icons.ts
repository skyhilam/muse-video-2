/**
 * Crisp 1.5px-stroke monochrome inline SVG icon factory for MUSE VIDEO 2.0
 * Director Canvas (Apple / Linear / DaVinci Resolve precision aesthetic).
 */

export type CinemaIconName =
  | 'plus'
  | 'x'
  | 'chevronDown'
  | 'chevronUp'
  | 'sliders'
  | 'fileText'
  | 'shield'
  | 'sparkles'
  | 'film'
  | 'zap'
  | 'play'
  | 'image'
  | 'audio'
  | 'volumeOff'
  | 'rotateCcw'
  | 'link'
  | 'upload'
  | 'skipForward'
  | 'plug'
  | 'columns'
  | 'scissors'
  | 'mic'
  | 'edit'
  | 'expand'
  | 'arrowLeft'
  | 'check'
  | 'pause'
  | 'swap'

type IconShape =
  | { t: 'p'; d: string }
  | { t: 'r'; x: number; y: number; w: number; h: number; rx?: number }
  | { t: 'c'; cx: number; cy: number; r: number }
  | { t: 'l'; x1: number; y1: number; x2: number; y2: number }

const SHAPES: Record<CinemaIconName, readonly IconShape[]> = {
  plus: [
    { t: 'l', x1: 12, y1: 5, x2: 12, y2: 19 },
    { t: 'l', x1: 5, y1: 12, x2: 19, y2: 12 },
  ],
  x: [
    { t: 'l', x1: 18, y1: 6, x2: 6, y2: 18 },
    { t: 'l', x1: 6, y1: 6, x2: 18, y2: 18 },
  ],
  chevronDown: [{ t: 'p', d: 'M6 9l6 6 6-6' }],
  chevronUp: [{ t: 'p', d: 'M18 15l-6-6-6 6' }],
  sliders: [
    { t: 'l', x1: 4, y1: 7, x2: 20, y2: 7 },
    { t: 'c', cx: 9, cy: 7, r: 2 },
    { t: 'l', x1: 4, y1: 12, x2: 20, y2: 12 },
    { t: 'c', cx: 15, cy: 12, r: 2 },
    { t: 'l', x1: 4, y1: 17, x2: 20, y2: 17 },
    { t: 'c', cx: 10, cy: 17, r: 2 },
  ],
  fileText: [
    { t: 'p', d: 'M14 2.5H7a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L14 2.5z' },
    { t: 'p', d: 'M14 2.5V8.5h5' },
    { t: 'l', x1: 9, y1: 13, x2: 15, y2: 13 },
    { t: 'l', x1: 9, y1: 16.5, x2: 13.5, y2: 16.5 },
  ],
  shield: [
    { t: 'p', d: 'M12 3l7 3v5.2c0 4.3-2.9 8.1-7 9.8-4.1-1.7-7-5.5-7-9.8V6l7-3z' },
  ],
  sparkles: [
    { t: 'p', d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z' },
    { t: 'p', d: 'M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z' },
  ],
  film: [
    { t: 'r', x: 3, y: 4.5, w: 18, h: 15, rx: 2 },
    { t: 'l', x1: 7.5, y1: 4.5, x2: 7.5, y2: 19.5 },
    { t: 'l', x1: 16.5, y1: 4.5, x2: 16.5, y2: 19.5 },
    { t: 'l', x1: 3, y1: 9.5, x2: 7.5, y2: 9.5 },
    { t: 'l', x1: 3, y1: 14.5, x2: 7.5, y2: 14.5 },
    { t: 'l', x1: 16.5, y1: 9.5, x2: 21, y2: 9.5 },
    { t: 'l', x1: 16.5, y1: 14.5, x2: 21, y2: 14.5 },
  ],
  zap: [
    { t: 'p', d: 'M13 2.5L4.5 13.5H12l-1 8 8.5-11H12l1-8z' },
  ],
  play: [
    { t: 'p', d: 'M7 4.5l12 7.5-12 7.5v-15z' },
  ],
  image: [
    { t: 'r', x: 3, y: 3.5, w: 18, h: 17, rx: 2 },
    { t: 'c', cx: 8.5, cy: 8.8, r: 1.5 },
    { t: 'p', d: 'M21 15.5l-4.8-4.8a1.5 1.5 0 0 0-2.1 0L6 18.8' },
  ],
  audio: [
    { t: 'l', x1: 4, y1: 10, x2: 4, y2: 14 },
    { t: 'l', x1: 8, y1: 7, x2: 8, y2: 17 },
    { t: 'l', x1: 12, y1: 4.5, x2: 12, y2: 19.5 },
    { t: 'l', x1: 16, y1: 8, x2: 16, y2: 16 },
    { t: 'l', x1: 20, y1: 10.5, x2: 20, y2: 13.5 },
  ],
  volumeOff: [
    { t: 'p', d: 'M11 5.5L6.5 9H3v6h3.5L11 18.5v-13z' },
    { t: 'l', x1: 21, y1: 9.5, x2: 16, y2: 14.5 },
    { t: 'l', x1: 16, y1: 9.5, x2: 21, y2: 14.5 },
  ],
  rotateCcw: [
    { t: 'p', d: 'M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5' },
    { t: 'p', d: 'M3.5 4v4.5H8' },
  ],
  link: [
    { t: 'p', d: 'M10 13.5a4.5 4.5 0 0 0 6.4.4l2.2-2.2a4.5 4.5 0 0 0-6.4-6.4l-1.3 1.3' },
    { t: 'p', d: 'M14 10.5a4.5 4.5 0 0 0-6.4-.4l-2.2 2.2a4.5 4.5 0 0 0 6.4 6.4l1.3-1.3' },
  ],
  upload: [
    { t: 'p', d: 'M12 15.5V4.5' },
    { t: 'p', d: 'M7.5 9L12 4.5 16.5 9' },
    { t: 'p', d: 'M4 16.5v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' },
  ],
  skipForward: [
    { t: 'p', d: 'M5.5 5.5l9 6.5-9 6.5v-13z' },
    { t: 'l', x1: 18.5, y1: 5.5, x2: 18.5, y2: 18.5 },
  ],
  plug: [
    { t: 'l', x1: 9, y1: 3.5, x2: 9, y2: 8 },
    { t: 'l', x1: 15, y1: 3.5, x2: 15, y2: 8 },
    { t: 'p', d: 'M6.5 8h11v3a5.5 5.5 0 0 1-11 0V8z' },
    { t: 'l', x1: 12, y1: 16.5, x2: 12, y2: 20.5 },
  ],
  columns: [
    { t: 'r', x: 3.5, y: 4.5, w: 17, h: 15, rx: 2 },
    { t: 'l', x1: 12, y1: 4.5, x2: 12, y2: 19.5 },
  ],
  scissors: [
    { t: 'c', cx: 6.5, cy: 6.5, r: 2.5 },
    { t: 'c', cx: 6.5, cy: 17.5, r: 2.5 },
    { t: 'l', x1: 20, y1: 5, x2: 8.5, y2: 15.6 },
    { t: 'l', x1: 14.5, y1: 14.2, x2: 20, y2: 19 },
    { t: 'l', x1: 8.5, y1: 8.4, x2: 12, y2: 11.6 },
  ],
  mic: [
    { t: 'r', x: 9, y: 3, w: 6, h: 11, rx: 3 },
    { t: 'p', d: 'M5.5 11a6.5 6.5 0 0 0 13 0' },
    { t: 'l', x1: 12, y1: 17.5, x2: 12, y2: 21 },
    { t: 'l', x1: 8.5, y1: 21, x2: 15.5, y2: 21 },
  ],
  edit: [
    { t: 'p', d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4L16.5 3.5z' },
  ],
  expand: [
    { t: 'p', d: 'M15 3h6v6' },
    { t: 'p', d: 'M9 21H3v-6' },
    { t: 'l', x1: 21, y1: 3, x2: 14, y2: 10 },
    { t: 'l', x1: 3, y1: 21, x2: 10, y2: 14 },
  ],
  arrowLeft: [
    { t: 'l', x1: 19, y1: 12, x2: 5, y2: 12 },
    { t: 'p', d: 'M12 19l-7-7 7-7' },
  ],
  check: [
    { t: 'p', d: 'M5 12.5l4.5 4.5L19 7.5' },
  ],
  pause: [
    { t: 'r', x: 6, y: 4.5, w: 4, h: 15, rx: 1 },
    { t: 'r', x: 14, y: 4.5, w: 4, h: 15, rx: 1 },
  ],
  swap: [
    { t: 'p', d: 'M7 8l-4 4 4 4' },
    { t: 'l', x1: 3, y1: 12, x2: 21, y2: 12 },
    { t: 'p', d: 'M17 8l4 4-4 4' },
  ],
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * Create a crisp monochrome inline SVG element with 1.5px stroke.
 */
export function createCinemaIcon(name: CinemaIconName, extraClass = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', extraClass ? `ci-svg ${extraClass}` : 'ci-svg')

  for (const s of SHAPES[name]) {
    let node: SVGElement
    if (s.t === 'p') {
      node = document.createElementNS(SVG_NS, 'path')
      node.setAttribute('d', s.d)
    } else if (s.t === 'r') {
      node = document.createElementNS(SVG_NS, 'rect')
      node.setAttribute('x', String(s.x))
      node.setAttribute('y', String(s.y))
      node.setAttribute('width', String(s.w))
      node.setAttribute('height', String(s.h))
      if (s.rx != null) node.setAttribute('rx', String(s.rx))
    } else if (s.t === 'c') {
      node = document.createElementNS(SVG_NS, 'circle')
      node.setAttribute('cx', String(s.cx))
      node.setAttribute('cy', String(s.cy))
      node.setAttribute('r', String(s.r))
    } else {
      node = document.createElementNS(SVG_NS, 'line')
      node.setAttribute('x1', String(s.x1))
      node.setAttribute('y1', String(s.y1))
      node.setAttribute('x2', String(s.x2))
      node.setAttribute('y2', String(s.y2))
    }
    svg.appendChild(node)
  }

  return svg
}

/**
 * Strip leading emojis / decorative symbols from shared intent labels so UI buttons
 * pair clean text with monochrome inline SVG icons.
 */
export function stripLeadingSymbol(label: string): string {
  return String(label || '')
    .replace(/^(?:[\p{Extended_Pictographic}\u2600-\u27BF\uFE0F✦⚡🛡🎭📝🎬🎵⏭👗⚙🔌✨🔇🔗✂🎙✎])+\s*/gu, '')
    .trim()
}
