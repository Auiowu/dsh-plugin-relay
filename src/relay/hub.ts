import { BackendError } from '../errors.ts'
import type { MessageEvent, SessionEvent, SessionEventDraft, SessionStatus } from '../protocol.ts'
import { Mutex, errorName, sleep, type LoggerLike } from '../util.ts'
import type { SubscribeResult, SubscriptionListener } from '../backend.ts'
import type { DshSessionState, DshStreamFrame, DshWireEvent } from './dsh-types.ts'
import { RelayEventStore } from './event-store.ts'
import { assistantMessageIdOf, mapDshEvent, normalizePreview, turnIdOf } from './mapper.ts'

/** DSH-facing data source used by one SessionHub. */
export interface DshHost {
  readLog(sessionId: string, signal?: AbortSignal): Promise<DshWireEvent[]>
  observeEvents(sessionId: string, signal: AbortSignal): AsyncIterable<{ type: 'ready' } | { type: 'event'; event: DshWireEvent }>
  observeState(sessionId: string, signal: AbortSignal): AsyncIterable<DshSessionState>
  stateOnce(sessionId: string, signal?: AbortSignal): Promise<DshSessionState>
  now(): number
  logger: LoggerLike
}

export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found' || code === 'not_found' || code === 404
}

export function computeStatus(running: boolean, pendingInput: readonly string[], lastTurnStatus: string | null): SessionStatus {
  if (pendingInput.includes('approval') || pendingInput.includes('question')) return 'awaiting_action'
  if (running) return 'running'
  if (lastTurnStatus === 'failed') return 'error'
  return 'idle'
}

interface Subscriber {
  listener: SubscriptionListener
  active: boolean
}

interface ActiveStream {
  attemptId: string
  turnId: string
  messageId: string
  revision?: number
}

/**
 * Runtime hub for one session: imports the DSH log into the persistent relay event log,
 * observes live durable events/state, fans events out to subscribers, and relays transient deltas.
 */
export class SessionHub {
  readonly sessionId: string
  readonly store: RelayEventStore
  private readonly host: DshHost
  private readonly mutex = new Mutex()
  private readonly subscribers = new Set<Subscriber>()
  private readonly aborters = new Set<AbortController>()
  private readyResolve: (() => void) | undefined
  private startPromise: Promise<void> | undefined
  private closed = false
  private deletedFlag = false
  private lastState: { running: boolean; pendingInput: string[] } | undefined
  private activeStream: ActiveStream | undefined
  private onDeletedCallback: (() => void) | undefined

  constructor(sessionId: string, file: string, host: DshHost) {
    this.sessionId = sessionId
    this.host = host
    this.store = new RelayEventStore(file, sessionId)
  }

  get deleted(): boolean { return this.deletedFlag }
  get latestSeq(): number { return this.store.latestSeq }

  set onDeleted(callback: () => void) { this.onDeletedCallback = callback }

  ensureStarted(): Promise<void> {
    if (this.startPromise === undefined) this.startPromise = this.start()
    return this.startPromise
  }

  private async start(): Promise<void> {
    await this.store.init()
    const ready = new Promise<void>((resolve) => { this.readyResolve = resolve })
    void this.eventLoop()
    await Promise.race([ready, sleep(5000)])
    await this.sync()
    void this.stateLoop()
    try {
      const state = await this.host.stateOnce(this.sessionId)
      await this.updateState(state)
    } catch (error) {
      if (isNotFoundError(error)) this.markDeleted()
      else this.host.logger.warn('relay: initial state read failed: ' + errorName(error))
    }
  }

  private async eventLoop(): Promise<void> {
    let first = true
    while (!this.closed) {
      const ac = new AbortController()
      this.aborters.add(ac)
      try {
        for await (const frame of this.host.observeEvents(this.sessionId, ac.signal)) {
          if (this.closed) break
          if (frame.type === 'ready') {
            if (first) { first = false; this.readyResolve?.() }
            continue
          }
          if (first) { first = false; this.readyResolve?.() }
          try {
            await this.ingestLive(frame.event)
          } catch (error) {
            if (isNotFoundError(error)) { this.markDeleted(); this.aborters.delete(ac); return }
            this.host.logger.warn('relay: live event ingestion failed: ' + errorName(error))
          }
        }
      } catch (error) {
        if (!this.closed) {
          if (isNotFoundError(error)) { this.markDeleted(); this.aborters.delete(ac); return }
          this.host.logger.debug?.('relay: event observer ended: ' + errorName(error))
        }
      } finally {
        this.aborters.delete(ac)
      }
      if (this.closed) break
      await sleep(500)
      if (this.closed) break
      try { await this.sync() } catch (error) {
        if (isNotFoundError(error)) { this.markDeleted(); return }
        this.host.logger.warn('relay: resync after observer reconnect failed: ' + errorName(error))
      }
    }
  }

  private async stateLoop(): Promise<void> {
    while (!this.closed) {
      const ac = new AbortController()
      this.aborters.add(ac)
      try {
        for await (const state of this.host.observeState(this.sessionId, ac.signal)) {
          if (this.closed) break
          await this.updateState(state)
        }
      } catch (error) {
        if (!this.closed) {
          if (isNotFoundError(error)) { this.markDeleted(); this.aborters.delete(ac); return }
          this.host.logger.debug?.('relay: state observer ended: ' + errorName(error))
        }
      } finally {
        this.aborters.delete(ac)
      }
      if (this.closed) break
      await sleep(1000)
      if (this.closed) break
      try {
        const state = await this.host.stateOnce(this.sessionId)
        await this.updateState(state)
      } catch (error) {
        if (isNotFoundError(error)) { this.markDeleted(); return }
      }
    }
  }

  /** Import any DSH log events not yet consumed into the relay log. */
  sync(): Promise<void> {
    return this.mutex.run(async () => {
      if (this.deletedFlag || this.closed) return
      const events = await this.host.readLog(this.sessionId)
      await this.importLocked(events)
    })
  }

  private async importLocked(events: readonly DshWireEvent[]): Promise<void> {
    const sorted = [...events].filter(e => e && typeof e.seq === 'number' && Number.isSafeInteger(e.seq) && e.seq >= 0).sort((a, b) => a.seq - b.seq)
    for (const event of sorted) {
      if (event.seq <= this.store.lastDshSeq) continue
      const drafts = this.mapEvent(event)
      const appended = await this.store.appendDrafts(drafts, event.seq)
      this.notifyEvents(appended)
    }
  }

  private mapEvent(event: DshWireEvent): SessionEventDraft[] {
    // Imported lazily to keep the mapper pure and the store the only stateful object.
    return mapDshEvent(this.store.state, event, this.host.now())
  }

  private ingestLive(event: DshWireEvent): Promise<void> {
    return this.mutex.run(async () => {
      if (this.deletedFlag || this.closed) return
      if (event.seq <= this.store.lastDshSeq) return
      if (event.seq > this.store.lastDshSeq + 1) {
        const log = await this.host.readLog(this.sessionId)
        await this.importLocked(log)
      }
      if (event.seq > this.store.lastDshSeq) {
        const drafts = this.mapEvent(event)
        const appended = await this.store.appendDrafts(drafts, event.seq)
        this.notifyEvents(appended)
      }
    })
  }

  updateState(state: DshSessionState): Promise<void> {
    return this.mutex.run(async () => {
      if (this.deletedFlag || this.closed) return
      this.lastState = {
        running: state.running === true,
        pendingInput: Array.isArray(state.pendingInput) ? state.pendingInput.filter((x): x is string => typeof x === 'string') : [],
      }
      const status = computeStatus(this.lastState.running, this.lastState.pendingInput, this.store.state.lastTurnStatus)
      if (status !== this.store.state.lastStatus) {
        const appended = await this.store.appendDrafts([{ type: 'session', ts: this.host.now(), status }], null)
        this.notifyEvents(appended)
      }
    })
  }

  private notifyEvents(appended: readonly SessionEvent[]): void {
    if (appended.length === 0) return
    const latest = this.store.latestSeq
    for (const sub of [...this.subscribers]) {
      if (!sub.active) continue
      for (const event of appended) {
        try { sub.listener.onEvent(event, latest) } catch (error) {
          this.host.logger.warn('relay: subscriber callback failed: ' + errorName(error))
        }
      }
    }
  }

  /** Mark a clientMessageId as in-flight before calling prompt, so a native user/message cannot be imported twice. */
  reserveClientMessageId(clientMessageId: string): void {
    this.store.state.pendingClientMessageIds.add(clientMessageId)
  }

  /** Drop an in-flight reservation (prompt failed or the synthetic message already landed). */
  releaseClientMessageId(clientMessageId: string): void {
    this.store.state.pendingClientMessageIds.delete(clientMessageId)
  }

  /**
   * Append a protocol user message at prompt-acceptance time, before DSH logs its own user/message.
   * If a message for this clientMessageId is already present (e.g. the native event was imported first),
   * that existing event is reused so exactly one user message exists and 202 matches the event stream.
   */
  appendSyntheticUserMessage(input: { messageId: string; content: string; clientMessageId: string; ts?: number }): Promise<MessageEvent> {
    return this.mutex.run(async () => {
      if (this.deletedFlag || this.closed) throw new BackendError('not_found', 'Session does not exist.')
      try {
        const existing = this.store.events.find((event): event is MessageEvent =>
          event.type === 'message' && event.role === 'user' && event.clientMessageId === input.clientMessageId)
        if (existing !== undefined) {
          this.store.state.ownClientMessageIds.add(input.clientMessageId)
          return existing
        }
        const ts = input.ts ?? this.host.now()
        const drafts: SessionEventDraft[] = [{
          type: 'message', ts, messageId: input.messageId, role: 'user', content: input.content,
          status: 'complete', clientMessageId: input.clientMessageId,
        }]
        const preview = normalizePreview(input.content)
        if (preview !== this.store.state.lastPreview) {
          drafts.push({ type: 'session', ts, lastMessagePreview: preview })
        }
        const appended = await this.store.appendDrafts(drafts, null)
        this.notifyEvents(appended)
        return appended[0] as MessageEvent
      } finally {
        this.store.state.pendingClientMessageIds.delete(input.clientMessageId)
      }
    })
  }

  subscribe(afterSeq: number | undefined, listener: SubscriptionListener, maxReplay: number): Promise<SubscribeResult> {
    return this.mutex.run(async (): Promise<SubscribeResult> => {
      if (this.deletedFlag) throw new BackendError('not_found', 'Session does not exist.')
      const latest = this.store.latestSeq
      const from = afterSeq === undefined ? latest : afterSeq
      if (from > latest) return { kind: 'resync', reason: 'seq_ahead', afterSeq: from, latestSeq: latest }
      if (latest - from > maxReplay) return { kind: 'resync', reason: 'backlog_exceeded', afterSeq: from, latestSeq: latest }
      const replay = this.store.eventsAfter(from)
      if (replay.length !== latest - from) return { kind: 'resync', reason: 'gap_unavailable', afterSeq: from, latestSeq: latest }
      const sub: Subscriber = { listener, active: true }
      this.subscribers.add(sub)
      const unsubscribe = (): void => {
        if (!sub.active) return
        sub.active = false
        this.subscribers.delete(sub)
      }
      return { kind: 'subscribed', afterSeq: from, latestSeq: latest, replay, unsubscribe }
    })
  }

  /** Forward one Cordis agent/assistant-stream frame as a transient protocol delta. */
  handleStream(frame: DshStreamFrame): void {
    if (this.closed || this.deletedFlag) return
    if (frame.type === 'start') {
      if (typeof frame.turn !== 'number' || typeof frame.step !== 'number' || !Number.isSafeInteger(frame.turn) || !Number.isSafeInteger(frame.step)) return
      this.activeStream = {
        attemptId: frame.attemptId,
        turnId: turnIdOf(frame.turn),
        messageId: assistantMessageIdOf(frame.turn, frame.step),
        revision: typeof frame.revision === 'number' ? frame.revision : undefined,
      }
      return
    }
    if (frame.type === 'chunk') {
      const active = this.activeStream
      if (active === undefined || active.attemptId !== frame.attemptId) return
      if (typeof frame.revision === 'number' && active.revision !== undefined && frame.revision < active.revision) return
      const chunk = frame.chunk
      if (chunk === undefined || chunk === null || typeof chunk !== 'object' || chunk.type !== 'text-delta' || typeof chunk.text !== 'string') return
      const delta = Array.from(chunk.text).slice(0, 131072).join('')
      if (delta.length === 0) return
      for (const sub of [...this.subscribers]) {
        if (!sub.active) continue
        try { sub.listener.onDelta({ turnId: active.turnId, messageId: active.messageId, delta }) } catch {}
      }
      return
    }
    if (frame.type === 'end') {
      if (this.activeStream !== undefined && this.activeStream.attemptId === frame.attemptId) this.activeStream = undefined
    }
  }

  /** Timestamp of the newest protocol event, used to keep summary.updatedAt >= last event ts. */
  currentEventsLastTs(): number | undefined {
    const last = this.store.events[this.store.events.length - 1]
    return last === undefined ? undefined : last.ts
  }

  currentStatus(fallbackRunning = false): SessionStatus {
    if (this.store.state.lastStatus !== null) return this.store.state.lastStatus
    return computeStatus(this.lastState?.running ?? fallbackRunning, this.lastState?.pendingInput ?? [], this.store.state.lastTurnStatus)
  }

  hasBlockingPendingInput(): boolean {
    const pending = this.lastState?.pendingInput ?? []
    return pending.includes('approval') || pending.includes('question')
  }

  markDeleted(): void {
    if (this.deletedFlag) return
    this.deletedFlag = true
    const subs = [...this.subscribers]
    this.subscribers.clear()
    for (const sub of subs) {
      sub.active = false
      try { sub.listener.onDeleted() } catch {}
    }
    for (const ac of this.aborters) ac.abort()
    this.aborters.clear()
    try { this.onDeletedCallback?.() } catch {}
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const ac of this.aborters) ac.abort()
    this.aborters.clear()
    for (const sub of this.subscribers) sub.active = false
    this.subscribers.clear()
    this.readyResolve?.()
  }
}

