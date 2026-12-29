const MAX_FRAME_WIDTH = 480
const JPEG_QUALITY = 0.72
const METADATA_TIMEOUT_MS = 6000
const SEEK_TIMEOUT_MS = 3000

function computeFractions(count: number): number[] {
  const n = Math.max(1, Math.min(8, Math.floor(count || 4)))
  if (n === 1) return [0.25]
  if (n === 4) return [0.12, 0.38, 0.64, 0.88]
  const out: number[] = []
  for (let i = 0; i < n; i += 1) {
    out.push(0.12 + (0.76 * i) / (n - 1))
  }
  return out
}

function waitForEvent(
  target: EventTarget,
  okEvent: string,
  errEvent: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      target.removeEventListener(okEvent, onOk)
      target.removeEventListener(errEvent, onErr)
    }
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(ok)
    }
    const onOk = () => done(true)
    const onErr = () => done(false)
    target.addEventListener(okEvent, onOk, { once: true })
    target.addEventListener(errEvent, onErr, { once: true })
    timer = setTimeout(() => done(false), timeoutMs)
  })
}

export async function extractVideoKeyframes(
  source: File | Blob | string,
  count = 4,
): Promise<string[]> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return []
  }

  let tempUrl: string | null = null
  const srcUrl =
    typeof source === 'string'
      ? source
      : ((tempUrl = URL.createObjectURL(source)), tempUrl)

  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  if (typeof source === 'string' && !source.startsWith('blob:') && !source.startsWith('data:')) {
    video.crossOrigin = 'anonymous'
  }

  try {
    const metaPromise = waitForEvent(video, 'loadedmetadata', 'error', METADATA_TIMEOUT_MS)
    video.src = srcUrl
    video.load()
    const metaOk = await metaPromise
    if (!metaOk || !video.videoWidth || !video.videoHeight) {
      return []
    }

    const duration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
    const scale = Math.min(1, MAX_FRAME_WIDTH / Math.max(1, video.videoWidth))
    const cw = Math.max(1, Math.round(video.videoWidth * scale))
    const ch = Math.max(1, Math.round(video.videoHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const ctx = canvas.getContext('2d')
    if (!ctx) return []

    const timestamps =
      duration > 0
        ? computeFractions(count).map((frac) => {
            const raw = duration * frac
            const maxT = Math.max(0, duration - 0.08)
            return Math.max(0, Math.min(maxT, Number(raw.toFixed(3))))
          })
        : [0]

    const frames: string[] = []
    for (const ts of timestamps) {
      const seekPromise = waitForEvent(video, 'seeked', 'error', SEEK_TIMEOUT_MS)
      try {
        video.currentTime = ts
      } catch {
        continue
      }
      const seekOk = await seekPromise
      if (!seekOk && video.readyState < 2) continue
      try {
        ctx.drawImage(video, 0, 0, cw, ch)
        const du = canvas.toDataURL('image/jpeg', JPEG_QUALITY)
        if (du && du.startsWith('data:image/')) {
          frames.push(du)
        }
      } catch {
        // Ignore tainted canvas or transient draw failures
      }
    }
    return frames
  } finally {
    try {
      video.pause()
      video.removeAttribute('src')
      video.load()
    } catch {}
    if (tempUrl) {
      try {
        URL.revokeObjectURL(tempUrl)
      } catch {}
    }
  }
}
