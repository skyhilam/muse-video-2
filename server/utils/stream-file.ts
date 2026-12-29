/**
 * Streaming upload/download helpers with strict byte limits and deterministic temp-dir cleanup.
 */

import { loadNodeFsPromises } from './runtime'

const STREAM_CHUNK_BYTES = 65536
const STRICT_CONTENT_LENGTH_RE = /^\d+$/

export class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BodyTooLargeError'
  }
}

export type ParsedContentLength =
  | { present: false }
  | { present: true; valid: true; bytes: number }
  | { present: true; valid: false }

/**
 * Strictly parse an HTTP `Content-Length` header using `/^\d+$/`.
 * Rejects negative numbers, decimals, hex, scientific notation, and trailing junk.
 */
export function parseStrictContentLength(
  raw: string | undefined | null,
): ParsedContentLength {
  if (raw === undefined || raw === null || raw === '') {
    return { present: false }
  }
  const trimmed = raw.trim()
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) {
    return { present: true, valid: false }
  }
  const bytes = Number(trimmed)
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    return { present: true, valid: false }
  }
  return { present: true, valid: true, bytes }
}

/**
 * Read a Web `ReadableStream<Uint8Array>` into a contiguous `Uint8Array` while
 * enforcing a strict cumulative byte ceiling (protects chunked uploads from RAM DoS).
 */
export async function readBoundedBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new BodyTooLargeError('上傳檔案大小超過安全上限。')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

/**
 * Bounded `multipart/form-data` parser that enforces `maxBytes` BEFORE buffering
 * and parsing via Web `Response.formData()` (eliminating unbounded chunked upload DoS).
 */
export async function readBoundedFormData(
  stream: ReadableStream<Uint8Array>,
  contentType: string,
  maxBytes: number,
): Promise<FormData> {
  const bytes = await readBoundedBytes(stream, maxBytes)
  if (bytes.byteLength <= 0) {
    throw new Error('未收到表單上傳內容。')
  }
  const res = new Response(bytes, {
    headers: { 'content-type': contentType },
  })
  return await res.formData()
}

/**
 * Stream a Web `ReadableStream` to a local file while enforcing a strict byte ceiling.
 * Returns total bytes written.
 */
export async function writeWebStreamToFile(
  stream: ReadableStream<Uint8Array>,
  destPath: string,
  maxBytes: number,
): Promise<number> {
  const fsPromises = await loadNodeFsPromises()
  const handle = await fsPromises.open(destPath, 'w')
  const reader = stream.getReader()
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new BodyTooLargeError('檔案大小超過安全上限。')
      }
      await handle.write(value)
    }
    return total
  } finally {
    reader.releaseLock()
    await handle.close().catch(() => {})
  }
}

/**
 * Open `filePath` and wrap it in a Web `ReadableStream<Uint8Array>` that automatically
 * closes the handle and removes `cleanupDir` once reading completes, errors, or cancels.
 */
export async function createFileCleanupStream(
  filePath: string,
  cleanupDir: string,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number }> {
  const fsPromises = await loadNodeFsPromises()
  const st = await fsPromises.stat(filePath)
  const handle = await fsPromises.open(filePath, 'r')

  let offset = 0
  let cleaned = false

  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    await handle.close().catch(() => {})
    await fsPromises.rm(cleanupDir, { recursive: true, force: true }).catch(() => {})
  }

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const buf = new Uint8Array(STREAM_CHUNK_BYTES)
        const { bytesRead } = await handle.read(buf, 0, buf.byteLength, offset)
        if (bytesRead === 0) {
          await cleanup()
          controller.close()
          return
        }
        offset += bytesRead
        controller.enqueue(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead))
      } catch (err) {
        await cleanup()
        controller.error(err)
      }
    },
    async cancel() {
      await cleanup()
    },
  })

  return { stream, size: st.size }
}
