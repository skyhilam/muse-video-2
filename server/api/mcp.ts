/**
 * Nitro Route: MCP 2025-03-26 Stateless Streamable HTTP Endpoint (`/api/mcp`).
 * Delegates directly to pure Web Request/Response `handleMcpHttpRequest`.
 */

import { handleMcpHttpRequest } from '../utils/mcp-http'

export default defineEventHandler(async (event) => {
  return await handleMcpHttpRequest(toWebRequest(event))
})
