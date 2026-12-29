/**
 * Classify and pair Instagram / DASH split media: video-only picture files
 * plus companion audio-only files (often both named `.mp4`).
 */

export type DashMediaRole = 'muxed-video' | 'video-only' | 'video-maybe' | 'audio-only' | 'unknown'

export interface DashClassifyInput {
  name?: string
  type?: string
  hasVideo?: boolean | null
  hasAudio?: boolean | null
  width?: number | null
  height?: number | null
  duration?: number | null
}

export interface DashPairItem<T> {
  item: T
  role: DashMediaRole
}

export interface DashPairResult<T> {
  pairs: Array<{ video: T; audio: T | null }>
  leftoverAudio: T[]
  leftoverUnknown: T[]
}

const AUDIO_EXT_RE = /\.(?:wav|mp3|ogg|flac|m4a|aac|opus)$/i
const VIDEO_EXT_RE = /\.(?:mp4|mov|m4v|webm|mkv)$/i

export function classifyDashMedia(input: DashClassifyInput): DashMediaRole {
  const name = String(input.name || '')
  const type = String(input.type || '').toLowerCase()
  const width = Number(input.width) || 0
  const height = Number(input.height) || 0
  const hasPicture = input.hasVideo === true || (width > 0 && height > 0)
  const audioHint =
    type.startsWith('audio/')
    || AUDIO_EXT_RE.test(name)
    || input.hasAudio === true
  const videoHint = type.startsWith('video/') || VIDEO_EXT_RE.test(name)

  if (hasPicture) {
    if (input.hasAudio === true) return 'muxed-video'
    if (input.hasAudio === false) return 'video-only'
    return 'video-maybe'
  }

  if (input.hasVideo === false && (input.hasAudio === true || audioHint || videoHint)) {
    return 'audio-only'
  }

  if (!hasPicture && (audioHint || (videoHint && (input.duration || 0) > 0 && input.hasAudio !== false))) {
    if (input.hasVideo === false || width <= 0 || height <= 0) return 'audio-only'
  }

  if (audioHint && !videoHint) return 'audio-only'
  if (videoHint) return hasPicture ? 'video-maybe' : 'unknown'
  return 'unknown'
}

export function pairDashMedia<T>(entries: Array<DashPairItem<T>>): DashPairResult<T> {
  const videos: Array<DashPairItem<T>> = []
  const audios: T[] = []
  const leftoverUnknown: T[] = []

  for (const entry of entries) {
    if (entry.role === 'audio-only') audios.push(entry.item)
    else if (
      entry.role === 'muxed-video'
      || entry.role === 'video-only'
      || entry.role === 'video-maybe'
    ) {
      videos.push(entry)
    } else {
      leftoverUnknown.push(entry.item)
    }
  }

  const pairs: Array<{ video: T; audio: T | null }> = []
  let audioIdx = 0

  for (const video of videos) {
    const wantsCompanion =
      video.role === 'video-only'
      || (video.role === 'video-maybe' && audioIdx < audios.length)
    if (wantsCompanion && audioIdx < audios.length) {
      pairs.push({ video: video.item, audio: audios[audioIdx]! })
      audioIdx += 1
    } else {
      pairs.push({ video: video.item, audio: null })
    }
  }

  return {
    pairs,
    leftoverAudio: audios.slice(audioIdx),
    leftoverUnknown,
  }
}
