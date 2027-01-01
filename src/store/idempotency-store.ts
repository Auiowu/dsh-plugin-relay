import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Mutex, sha256Hex, type LoggerLike } from '../util.ts'

export interface IdempotencyRecord {
  sessionId: string
  clientMessageId: string
  text: string
  messageId: string
  seq: number
  createdAt: number
}

interface IdempotencyFile {
  version: 1
  records: Record<string, IdempotencyRecord>
}

/** Persistent (sessionId, clientMessageId) -> accepted message mapping. Retained seven days (>= protocol 24h). */
export class IdempotencyStore {
  static readonly RETENTION_MS = 7 * 24 * 60 * 60 * 1000
  private readonly file: string
  private readonly logger: LoggerLike
  private readonly clock: () => number
  private readonly mute = new Mutex()
  private readonly records = new Map<string, IdempotencyRecord>()

  constructor(file: string, logger: LoggerLike = { info() {}, warn() {}, error() {} }, clock: () => number = Date.now) {
    this.file = file
    this.logger = logger
    this.clock = clock
  }

  private key(sessionId: string, clientMessageId: string): string {
    return sha256Hex(sessionId + '\u0000' + clientMessageId)
  }

  async init(): Promise<void> {
    let raw: string
    try { raw = await readFile(this.file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as IdempotencyFile
      const cutoff = this.clock() - IdempotencyStore.RETENTION_MS
      for (const [key, record] of Object.entries(parsed.records ?? {})) {
        if (
          typeof record?.sessionId !== 'string' || typeof record.clientMessageId !== 'string' ||
          typeof record.text !== 'string' || typeof record.messageId !== 'string' ||
          typeof record.seq !== 'number' || typeof record.createdAt !== 'number' || record.createdAt < cutoff
        ) continue
        this.records.set(key, record)
      }
    } catch {
      this.logger.warn('idempotency.json is unreadable; starting with an empty deduplication window')
      this.records.clear()
    }
  }

  lookup(sessionId: string, clientMessageId: string): IdempotencyRecord | undefined {
    const record = this.records.get(this.key(sessionId, clientMessageId))
    if (record === undefined) return undefined
    if (record.createdAt < this.clock() - IdempotencyStore.RETENTION_MS) {
      this.records.delete(this.key(sessionId, clientMessageId))
      return undefined
    }
    return record
  }

  /** Remember an accepted message and persist. Persistence failures are logged, memory still deduplicates. */
  async remember(record: IdempotencyRecord): Promise<void> {
    const key = this.key(record.sessionId, record.clientMessageId)
    this.records.set(key, record)
    const cutoff = this.clock() - IdempotencyStore.RETENTION_MS
    for (const [k, value] of this.records) if (value.createdAt < cutoff) this.records.delete(k)
    await this.mute.run(async () => {
      try {
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
        const data: IdempotencyFile = { version: 1, records: Object.fromEntries(this.records) }
        const tmp = this.file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
        await writeFile(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 })
        try { await chmod(tmp, 0o600) } catch {}
        await rename(tmp, this.file)
        try { await chmod(this.file, 0o600) } catch {}
      } catch (error) {
        this.logger.warn('failed to persist idempotency store: ' + (error as Error).name)
      }
    })
  }
}
