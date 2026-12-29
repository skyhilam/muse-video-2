import type { MediaHealthResponse } from '#shared/types/media'
import { findFfmpegOk, findYtdlpCmd, getCookiesBrowserConfig } from '../utils/native-media'
import { isCloudflareRuntime } from '../utils/runtime'

export default defineEventHandler(async (): Promise<MediaHealthResponse> => {
  const cf = isCloudflareRuntime()
  if (cf) {
    return {
      ok: true,
      runtime: 'cloudflare',
      ytdlp: false,
      ffmpeg: false,
      browserTranscode: true,
      metaProxy: true,
      cookiesBrowser: null,
      version: 3,
    }
  }

  const [ytdlpCmd, ffmpeg] = await Promise.all([findYtdlpCmd(), findFfmpegOk()])
  return {
    ok: true,
    runtime: 'node',
    ytdlp: Boolean(ytdlpCmd),
    ffmpeg,
    browserTranscode: true,
    metaProxy: true,
    cookiesBrowser: getCookiesBrowserConfig(),
    version: 3,
  }
})
