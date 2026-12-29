/**
 * Standalone Local `stdio` MCP Server CLI for Muse Video 2.0.
 * Reads UTF-8 newline-delimited JSON-RPC 2.0 frames from `process.stdin`,
 * writes ONLY JSON-RPC 2.0 frames to `process.stdout`, and logs redacted
 * diagnostics exclusively to `process.stderr`.
 */

import { StringDecoder } from 'node:string_decoder'
import { redactSecretText } from '#shared/mcp/protocol'
import { JSON_RPC_ERROR_CODES } from '#shared/mcp/types'
import type { McpRequestContext } from '#shared/mcp/types'
import { createMuseMcpDispatcher } from '../server/utils/mcp-tools'

const dispatcher = createMuseMcpDispatcher('stdio')

function buildStdioContext(): McpRequestContext {
  return {
    transport: 'stdio',
    apiKey: process.env.MUSE_API_KEY?.trim() || undefined,
    genieApiKey: process.env.MUSE_GENIE_API_KEY?.trim() || undefined,
    genieBaseUrl: process.env.MUSE_GENIE_BASE_URL?.trim() || undefined,
    genieModel: process.env.MUSE_GENIE_MODEL?.trim() || undefined,
  }
}

function getEnvSecrets(): string[] {
  return [process.env.MUSE_API_KEY, process.env.MUSE_GENIE_API_KEY].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  )
}

function writeFrame(frame: unknown): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

function logDiag(msg: string): void {
  process.stderr.write(`[muse-mcp] ${redactSecretText(msg, getEnvSecrets())}\n`)
}

const decoder = new StringDecoder('utf8')
let buffer = ''
let chain: Promise<void> = Promise.resolve()

async function processLine(rawLine: string): Promise<void> {
  const line = rawLine.replace(/\r$/, '').trim()
  if (!line) return

  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    writeFrame({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
        message: 'Parse error: invalid JSON',
      },
    })
    return
  }

  try {
    const response = await dispatcher.handleMessage(parsed, buildStdioContext())
    if (response !== null) {
      writeFrame(response)
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logDiag(`Unhandled dispatch error: ${msg}`)
    writeFrame({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
        message: redactSecretText(msg || 'Internal server error', getEnvSecrets()),
      },
    })
  }
}

function enqueueLine(line: string): void {
  chain = chain.then(() => processLine(line)).catch((err: unknown) => {
    logDiag(`Queue error: ${err instanceof Error ? err.message : String(err)}`)
  })
}

process.stdin.on('data', (chunk: Buffer | string) => {
  const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
  buffer += text
  let idx = buffer.indexOf('\n')
  while (idx !== -1) {
    const line = buffer.slice(0, idx)
    buffer = buffer.slice(idx + 1)
    enqueueLine(line)
    idx = buffer.indexOf('\n')
  }
})

process.stdin.on('end', () => {
  const tail = buffer + decoder.end()
  buffer = ''
  if (tail.trim()) {
    enqueueLine(tail)
  }
  chain.finally(() => {
    process.exit(0)
  })
})

process.on('uncaughtException', (err) => {
  logDiag(`Uncaught exception: ${err.message}`)
})

process.on('unhandledRejection', (reason) => {
  logDiag(`Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`)
})
