import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import {
  NdjsonLineSplitter,
  createWorkerStreamParser,
  type WorkerStreamEvent,
} from './worker-stream-parser'

export const DEFAULT_WORKER_LOG_CHUNK_BYTES = 64 * 1024
export const DEFAULT_SESSION_ID_SCAN_MAX_BYTES = 512 * 1024

export interface WorkerLogTailerOptions {
  readonly logPath: string
  readonly agent: string
  readonly chunkBytes?: number
}

export interface WorkerLogTailPollResult {
  readonly events: readonly WorkerStreamEvent[]
  readonly rawLines: readonly string[]
  readonly sessionId?: string
  readonly bytesRead: number
  readonly byteOffset: number
  readonly truncated: boolean
}

export interface WorkerLogTailFlushResult {
  readonly events: readonly WorkerStreamEvent[]
  readonly rawLines: readonly string[]
  readonly sessionId?: string
}

export interface WorkerLogTailer {
  readonly logPath: string
  readonly agent: string
  readonly structured: boolean
  readonly byteOffset: number
  readonly sessionId: string | undefined
  readonly hasPendingPartialLine: boolean
  poll(): WorkerLogTailPollResult
  flush(): WorkerLogTailFlushResult
  reset(): void
}

export interface ReadWorkerLogEventsOptions {
  readonly flushPartial?: boolean
  readonly chunkBytes?: number
}

export interface ExtractWorkerSessionIdOptions {
  readonly maxBytes?: number
  readonly chunkBytes?: number
}

export function createWorkerLogTailer(options: WorkerLogTailerOptions): WorkerLogTailer {
  const { logPath, agent } = options
  const chunkBytes = Math.max(
    1024,
    Math.floor(options.chunkBytes ?? DEFAULT_WORKER_LOG_CHUNK_BYTES),
  )
  const parser = createWorkerStreamParser(agent)
  const splitter = new NdjsonLineSplitter()
  let byteOffset = 0

  const reset = (): void => {
    byteOffset = 0
    splitter.reset()
    parser.reset()
  }

  const poll = (): WorkerLogTailPollResult => {
    if (!logPath || !existsSync(logPath)) {
      return {
        events: [],
        rawLines: [],
        ...(parser.sessionId !== undefined ? { sessionId: parser.sessionId } : {}),
        bytesRead: 0,
        byteOffset,
        truncated: false,
      }
    }

    let fileSize: number
    try {
      fileSize = statSync(logPath).size
    } catch {
      return {
        events: [],
        rawLines: [],
        ...(parser.sessionId !== undefined ? { sessionId: parser.sessionId } : {}),
        bytesRead: 0,
        byteOffset,
        truncated: false,
      }
    }

    let truncated = false
    if (fileSize < byteOffset) {
      truncated = true
      reset()
    }

    if (fileSize <= byteOffset) {
      return {
        events: [],
        rawLines: [],
        ...(parser.sessionId !== undefined ? { sessionId: parser.sessionId } : {}),
        bytesRead: 0,
        byteOffset,
        truncated,
      }
    }

    const events: WorkerStreamEvent[] = []
    const rawLines: string[] = []
    let totalRead = 0
    let fd: number | undefined

    try {
      fd = openSync(logPath, 'r')
      const remaining = fileSize - byteOffset
      const readBuffer = Buffer.allocUnsafe(Math.min(chunkBytes, remaining))
      while (byteOffset < fileSize) {
        const toRead = Math.min(readBuffer.length, fileSize - byteOffset)
        const n = readSync(fd, readBuffer, 0, toRead, byteOffset)
        if (n <= 0) {
          break
        }
        byteOffset += n
        totalRead += n
        const slice = readBuffer.subarray(0, n)
        for (const line of splitter.push(slice)) {
          rawLines.push(line)
          events.push(...parser.parseLine(line))
        }
      }
    } catch {
      // Best-effort incremental read; preserve progress read so far
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close errors
        }
      }
    }

    return {
      events,
      rawLines,
      ...(parser.sessionId !== undefined ? { sessionId: parser.sessionId } : {}),
      bytesRead: totalRead,
      byteOffset,
      truncated,
    }
  }

  const flush = (): WorkerLogTailFlushResult => {
    const rawLines = splitter.flush()
    const events: WorkerStreamEvent[] = []
    for (const line of rawLines) {
      events.push(...parser.parseLine(line))
    }
    return {
      events,
      rawLines,
      ...(parser.sessionId !== undefined ? { sessionId: parser.sessionId } : {}),
    }
  }

  return {
    logPath,
    agent,
    structured: parser.structured,
    get byteOffset() {
      return byteOffset
    },
    get sessionId() {
      return parser.sessionId
    },
    get hasPendingPartialLine() {
      return splitter.hasPendingPartialLine
    },
    poll,
    flush,
    reset,
  }
}

export function readWorkerLogEvents(
  agent: string,
  logPath: string,
  options: ReadWorkerLogEventsOptions = {},
): WorkerLogTailPollResult {
  const tailer = createWorkerLogTailer({
    logPath,
    agent,
    ...(options.chunkBytes !== undefined ? { chunkBytes: options.chunkBytes } : {}),
  })
  const polled = tailer.poll()
  if (!options.flushPartial) {
    return polled
  }
  const flushed = tailer.flush()
  if (flushed.rawLines.length === 0 && flushed.events.length === 0) {
    return polled
  }
  const sessionId = flushed.sessionId ?? polled.sessionId
  return {
    events: [...polled.events, ...flushed.events],
    rawLines: [...polled.rawLines, ...flushed.rawLines],
    ...(sessionId !== undefined ? { sessionId } : {}),
    bytesRead: polled.bytesRead,
    byteOffset: polled.byteOffset,
    truncated: polled.truncated,
  }
}

export function extractWorkerSessionIdFromLog(
  agent: string,
  logPath: string | null | undefined,
  options: ExtractWorkerSessionIdOptions = {},
): string | undefined {
  if (!logPath || !existsSync(logPath)) {
    return undefined
  }
  const parser = createWorkerStreamParser(agent)
  if (!parser.structured) {
    return undefined
  }
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? DEFAULT_SESSION_ID_SCAN_MAX_BYTES))
  const chunkBytes = Math.max(
    1024,
    Math.min(maxBytes, Math.floor(options.chunkBytes ?? DEFAULT_WORKER_LOG_CHUNK_BYTES)),
  )

  let fileSize: number
  try {
    fileSize = statSync(logPath).size
  } catch {
    return undefined
  }
  if (fileSize <= 0) {
    return undefined
  }

  const scanLimit = Math.min(fileSize, maxBytes)
  const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, scanLimit))
  let offset = 0
  let fd: number | undefined

  try {
    fd = openSync(logPath, 'r')
    while (offset < scanLimit) {
      const toRead = Math.min(buffer.length, scanLimit - offset)
      const n = readSync(fd, buffer, 0, toRead, offset)
      if (n <= 0) {
        break
      }
      offset += n
      parser.pushChunk(buffer.subarray(0, n))
      if (parser.sessionId !== undefined) {
        return parser.sessionId
      }
    }
    if (offset >= fileSize) {
      parser.flush()
    }
    return parser.sessionId
  } catch {
    return parser.sessionId
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }
}
