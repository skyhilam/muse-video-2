/**
 * Nitro Route: `POST /api/media/compare-clips`
 * Delegates to Cloudflare-safe Web Request/Response `handleCompareClipsRequest`.
 */

import { handleCompareClipsRequest } from '../../utils/compare-clips-http'

export default defineEventHandler(async (event) => {
  return await handleCompareClipsRequest(toWebRequest(event))
})
