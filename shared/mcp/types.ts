export type McpTransportMode = 'stdio' | 'http'

export const SUPPORTED_MCP_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const

export type SupportedMcpVersion = (typeof SUPPORTED_MCP_VERSIONS)[number]

export const DEFAULT_MCP_PROTOCOL_VERSION: SupportedMcpVersion = '2025-03-26'

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const

export type JsonRpcId = string | number | null

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: JsonRpcId
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: JsonRpcError
}

export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: McpToolAnnotations
}

export interface McpContentBlock {
  type: 'text'
  text: string
}

export interface McpToolResult {
  content: McpContentBlock[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export interface McpResourceDefinition {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export interface McpResourceContents {
  uri: string
  mimeType?: string
  text: string
}

export interface McpRegisteredResource {
  definition: McpResourceDefinition
  read: (ctx: McpRequestContext) => Promise<McpResourceContents> | McpResourceContents
}

export interface McpPromptArgument {
  name: string
  description?: string
  required?: boolean
}

export interface McpPromptDefinition {
  name: string
  description?: string
  arguments?: McpPromptArgument[]
}

export interface McpPromptMessage {
  role: 'user' | 'assistant'
  content: McpContentBlock
}

export interface McpPromptResult {
  description?: string
  messages: McpPromptMessage[]
}

export interface McpRequestContext {
  transport: McpTransportMode
  apiKey?: string
  genieApiKey?: string
  genieBaseUrl?: string
  genieModel?: string
  requestOrigin?: string
}

export interface McpRegisteredTool {
  definition: McpToolDefinition
  handler: (
    args: Record<string, unknown>,
    ctx: McpRequestContext,
  ) => Promise<McpToolResult> | McpToolResult
}

export interface McpDispatcherConfig {
  serverName?: string
  serverVersion?: string
  instructions?: string
  tools: McpRegisteredTool[]
  extraResources?: McpRegisteredResource[]
}

export interface McpDispatcher {
  handleMessage: (
    payload: unknown,
    ctx: McpRequestContext,
  ) => Promise<JsonRpcResponse | JsonRpcResponse[] | null>
}
