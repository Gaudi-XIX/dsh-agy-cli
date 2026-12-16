import { StringDecoder } from 'node:string_decoder'

/**
 * Newline-delimited JSON framing for the ACP stdio channel.
 *
 * ACP carries one JSON-RPC message per line. Framing is deliberately separate
 * from the client so a framing failure can never take the channel down: a
 * malformed line is reported to the observer and dropped, and the next line is
 * read normally.
 */
export const ACP_DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024

export type AcpFrameErrorReason = 'invalid-json' | 'invalid-message' | 'frame-too-large'

export interface AcpFrameError {
  readonly reason: AcpFrameErrorReason
  readonly message: string
  readonly byteLength: number
  /** First characters of the rejected line, already truncated for logging. */
  readonly preview: string
}

export interface AcpFrameReaderOptions {
  readonly maxFrameBytes?: number
  readonly onError?: (error: AcpFrameError) => void
}

export interface AcpFrameReader {
  push(chunk: string | Uint8Array): void
  /** Flush the decoder and deliver a final line that arrived without a newline. */
  end(): void
}

const PREVIEW_LENGTH = 120

function previewOf(line: string): string {
  return line.length <= PREVIEW_LENGTH ? line : `${line.slice(0, PREVIEW_LENGTH)}…`
}

export function encodeFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

export function createFrameReader(
  onMessage: (value: Record<string, unknown>) => void,
  options: AcpFrameReaderOptions = {},
): AcpFrameReader {
  const maxFrameBytes = options.maxFrameBytes ?? ACP_DEFAULT_MAX_FRAME_BYTES
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let discarding = false

  const report = (error: AcpFrameError): void => {
    options.onError?.(error)
  }

  const deliver = (line: string): void => {
    const byteLength = Buffer.byteLength(line, 'utf8')
    if (byteLength > maxFrameBytes) {
      report({
        reason: 'frame-too-large',
        message: `ACP frame of ${byteLength} bytes exceeds the ${maxFrameBytes} byte limit`,
        byteLength,
        preview: previewOf(line),
      })
      return
    }
    if (line.trim().length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      report({
        reason: 'invalid-json',
        message: error instanceof Error ? error.message : 'invalid JSON frame',
        byteLength,
        preview: previewOf(line),
      })
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      report({
        reason: 'invalid-message',
        message: 'ACP frame must be a JSON object',
        byteLength,
        preview: previewOf(line),
      })
      return
    }
    onMessage(parsed as Record<string, unknown>)
  }

  const consume = (text: string): void => {
    pending += text
    for (;;) {
      const boundary = pending.indexOf('\n')
      if (boundary < 0) {
        if (!discarding && Buffer.byteLength(pending, 'utf8') > maxFrameBytes) {
          discarding = true
          report({
            reason: 'frame-too-large',
            message: `ACP frame exceeds the ${maxFrameBytes} byte limit before its line break`,
            byteLength: Buffer.byteLength(pending, 'utf8'),
            preview: previewOf(pending),
          })
        }
        return
      }
      const line = pending.slice(0, boundary)
      pending = pending.slice(boundary + 1)
      if (discarding) {
        discarding = false
        continue
      }
      deliver(line.endsWith('\r') ? line.slice(0, -1) : line)
    }
  }

  return {
    push(chunk: string | Uint8Array): void {
      consume(typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk)))
    },
    end(): void {
      const tail = decoder.end()
      if (tail.length > 0) pending += tail
      if (pending.length > 0 && !discarding) deliver(pending.endsWith('\r') ? pending.slice(0, -1) : pending)
      pending = ''
      discarding = false
    },
  }
}
