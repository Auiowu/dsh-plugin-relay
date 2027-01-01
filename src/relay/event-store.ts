import { appendFile, chmod, mkdir, readFile, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import type { SessionEvent, SessionEventDraft } from '../protocol.ts'
import { applyStoredEvent, createMapperState, type MapperState } from './mapper.ts'

interface StoredWrapper {
  d: number | null
  e: SessionEvent
}

/**
 * Per-session durable protocol event log (JSONL).
 * DSH durable source events are expanded into protocol events; synthetic summary events are appended
 * with d=null. Protocol seq is the 1-based position in this log, so it is contiguous, stable across
 * restarts and fully replayable. A corrupted log is discarded and rebuilt from the DSH log.
 */
export class RelayEventStore {
  readonly sessionId: string
  readonly file: string
  readonly events: SessionEvent[] = []
  readonly state: MapperState = createMapperState()
  /** Highest DSH log sequence already consumed (-1 before the first). */
  lastDshSeq = -1
  private initialized = false

  constructor(file: string, sessionId: string) {
    this.file = file
    this.sessionId = sessionId
  }

  get latestSeq(): number {
    return this.events.length
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const lines = raw.split('\n')
    let ok = lines.length > 0 && lines[0].trim().startsWith('{')
    const loaded: { d: number | null; e: SessionEvent }[] = []
    let maxD = -1
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]?.trim()
      if (!line) continue
      try {
        const wrapper = JSON.parse(line) as StoredWrapper & { cursor?: unknown }
        if (wrapper.e === undefined && typeof wrapper.cursor === 'number' && Number.isSafeInteger(wrapper.cursor) && wrapper.cursor >= 0) {
          // A persisted DSH cursor marker: trailing unmapped events were consumed without emitting protocol events.
          maxD = Math.max(maxD, wrapper.cursor)
          continue
        }
        const event = wrapper.e
        if (typeof event?.seq !== 'number' || event.seq !== loaded.length + 1 || typeof event.type !== 'string') { ok = false; break }
        const d = typeof wrapper.d === 'number' && Number.isSafeInteger(wrapper.d) ? wrapper.d : null
        if (d !== null) maxD = Math.max(maxD, d)
        loaded.push({ d, e: event })
      } catch {
        // A torn trailing line from a crash is tolerated; anything earlier is corruption.
        if (i === lines.length - 1) break
        ok = false
        break
      }
    }
    if (!ok) {
      this.events.length = 0
      try { await rename(this.file, this.file + '.corrupt-' + Date.now()) } catch {}
      return
    }
    for (const wrapper of loaded) {
      this.events.push(wrapper.e)
      applyStoredEvent(this.state, wrapper.e)
    }
    this.lastDshSeq = maxD
  }

  async appendDrafts(drafts: SessionEventDraft[], dshSeq: number | null): Promise<SessionEvent[]> {
    const appended: SessionEvent[] = []
    const lines: string[] = []
    const advancesCursor = dshSeq !== null && dshSeq > this.lastDshSeq
    // Unmapped DSH events emit no protocol event, but their sequence must still be consumed and persisted
    // (as a cursor marker) so later live events do not trigger repeated full-log rescans.
    if (drafts.length === 0 && !advancesCursor) return appended
    if (!(await this.fileExists())) {
      lines.push(JSON.stringify({ format: 1, sessionId: this.sessionId }) + '\n')
    }
    for (const draft of drafts) {
      const event = { ...draft, seq: this.events.length + 1 } as SessionEvent
      this.events.push(event)
      applyStoredEvent(this.state, event)
      appended.push(event)
      lines.push(JSON.stringify({ d: dshSeq, e: event }) + '\n')
    }
    if (dshSeq !== null) this.lastDshSeq = Math.max(this.lastDshSeq, dshSeq)
    if (drafts.length === 0 && advancesCursor) {
      lines.push(JSON.stringify({ cursor: dshSeq }) + '\n')
    }
    await appendFile(this.file, lines.join(''), { encoding: 'utf8', mode: 0o600 })
    try { await chmod(this.file, 0o600) } catch {}
    return appended
  }

  private async fileExists(): Promise<boolean> {
    try { return (await stat(this.file)).isFile() } catch { return false }
  }

  eventsAfter(afterSeq: number): SessionEvent[] {
    return this.events.slice(Math.max(0, afterSeq))
  }

  tail(limit: number): SessionEvent[] {
    return this.events.slice(Math.max(0, this.events.length - limit))
  }

  before(beforeSeq: number, limit: number): SessionEvent[] {
    const end = Math.max(0, Math.min(this.events.length, beforeSeq - 1))
    return this.events.slice(Math.max(0, end - limit), end)
  }

  after(afterSeq: number, limit: number): SessionEvent[] {
    return this.events.slice(Math.max(0, afterSeq), Math.max(0, afterSeq) + limit)
  }
}
