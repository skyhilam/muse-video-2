import { describe, expect, it } from 'vitest'
import { classifyDashMedia, pairDashMedia } from '#shared/utils/dash-pair'

describe('DASH split media pairing', () => {
  it('classifies muxed, video-only, and audio-only Instagram files', () => {
    expect(classifyDashMedia({ name: 'reel.mp4', hasVideo: true, hasAudio: true, width: 1080, height: 1920 })).toBe(
      'muxed-video',
    )
    expect(classifyDashMedia({ name: 'video.mp4', type: 'video/mp4', hasVideo: true, hasAudio: false })).toBe(
      'video-only',
    )
    expect(classifyDashMedia({ name: 'audio.mp4', type: 'video/mp4', hasVideo: false, hasAudio: true })).toBe(
      'audio-only',
    )
    expect(classifyDashMedia({ name: 'voice.m4a', type: 'audio/mp4' })).toBe('audio-only')
  })

  it('pairs one video-only file with one companion audio file', () => {
    const video = { name: 'dash-video.mp4' }
    const audio = { name: 'dash-audio.mp4' }
    const result = pairDashMedia([
      { item: video, role: 'video-only' },
      { item: audio, role: 'audio-only' },
    ])
    expect(result.pairs).toEqual([{ video, audio }])
    expect(result.leftoverAudio).toEqual([])
  })

  it('does not consume companion audio for already-muxed videos', () => {
    const video = { name: 'full.mp4' }
    const audio = { name: 'extra.m4a' }
    const result = pairDashMedia([
      { item: video, role: 'muxed-video' },
      { item: audio, role: 'audio-only' },
    ])
    expect(result.pairs).toEqual([{ video, audio: null }])
    expect(result.leftoverAudio).toEqual([audio])
  })
})
