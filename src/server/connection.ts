import type { RelayBackend, SubscriptionListener } from '../backend.ts'
import { BackendError } from '../errors.ts'
import {
  CLOSE, MAX_REPLAY_EVENTS, MAX_WS_SUBSCRIPTIONS,
  type ErrorCode, type ResyncReason, type SessionEvent, type SubscribeFrame,
} from '../protocol.ts'
import { NOOP_LOGGER, errorName, type LoggerLike } from '../util.ts'
import { parseClientFrame } from './validate.ts'

/** Transport abstraction over a ws socket, so connection logic is deterministic in tests. */
export interface WsTransport {
  send(text: string): void
  bufferedAmount(): number
  close(code: number, reason?: string): void
  isOpen(): boolean
}

export interface ConnectionTimings {
  helloTimeoutMs: number
  idleTimeoutMs: number
  maxSubscriptions: number
  maxReplay: number
  outboundHighWaterBytes: number
  outboundHardLimitBytes: number
  maxPendingEvents: number
  maxInvalidFrames: number
  maxFramesPerWindow: number
  frameWindowMs: number
  /** Protocol revision moves the no-hello timeout to 4408; 4401 stays reserved for credential failures. */
  helloTimeoutCloseCode: number
}

export const DEFAULT_CONNECTION_TIMINGS: ConnectionTimings = {
  helloTimeoutMs: 5000,
  idleTimeoutMs: 45000,
  maxSubscriptions: MAX_WS_SUBSCRIPTIONS,
  maxReplay: MAX_REPLAY_EVENTS,
  outboundHighWaterBytes: 1024 * 1024,
  outboundHardLimitBytes: 4 * 1024 * 1024,
  maxPendingEvents: 64,
  maxInvalidFrames: 5,
  maxFramesPerWindow: 300,
  frameWindowMs: 10000,
  helloTimeoutCloseCode: 4408,
}

export interface ConnectionOptions {
  backend: RelayBackend
  transport: WsTransport
  deviceId: string
  timings?: Partial<ConnectionTimings>
  clock?: () => number
  logger?: LoggerLike
  onClosed?: (connection: RelayConnection) => void
}

interface SubscriptionToken {
  sessionId: string
  established: boolean
  removed: boolean
  overflowed: boolean
  lastSeq: number
  latestSeqHint: number
  unsubscribe: (() => void) | undefined
  pendingEvents: SessionEvent[]
  listener: SubscriptionListener
}

/** One authenticated WebSocket connection: hello, subscriptions, replay, deltas, heartbeats and backpressure. */
export class RelayConnection {
  private readonly backend: RelayBackend
  private readonly transport: WsTransport
  readonly deviceId: string
  private readonly timings: ConnectionTimings
  private readonly clock: () => number
  private readonly logger: LoggerLike
  private readonly onClosedCallback: ((connection: RelayConnection) => void) | undefined
  private readonly subscriptions = new Map<string, SubscriptionToken>()
  private readonly pendingTokens = new Set<SubscriptionToken>()
  private chain: Promise<void> = Promise.resolve()
  private helloDone = false
  private closed = false
  private helloTimer: ReturnType<typeof setTimeout> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private invalidFrames = 0
  private frameTimes: number[] = []

  constructor(options: ConnectionOptions) {
    this.backend = options.backend
    this.transport = options.transport
    this.deviceId = options.deviceId
    this.timings = { ...DEFAULT_CONNECTION_TIMINGS, ...(options.timings ?? {}) }
    this.clock = options.clock ?? Date.now
    this.logger = options.logger ?? NOOP_LOGGER
    this.onClosedCallback = options.onClosed
  }

  get isClosed(): boolean { return this.closed }
  get subscriptionCount(): number { return this.subscriptions.size }

  start(): void {
    if (this.closed) return
    this.helloTimer = setTimeout(() => {
      if (!this.helloDone && !this.closed) this.close(this.timings.helloTimeoutCloseCode, 'hello_timeout')
    }, this.timings.helloTimeoutMs)
    this.resetIdleTimer()
  }

  private resetIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (!this.closed) this.close(CLOSE.idleTimeout, 'idle_timeout')
    }, this.timings.idleTimeoutMs)
  }

  private clearTimers(): void {
    if (this.helloTimer !== undefined) { clearTimeout(this.helloTimer); this.helloTimer = undefined }
    if (this.idleTimer !== undefined) { clearTimeout(this.idleTimer); this.idleTimer = undefined }
  }

  /** Accept one raw message from the transport. Processing is serialized in arrival order. */
  handleMessage(data: unknown, isBinary: boolean): void {
    if (this.closed) return
    this.resetIdleTimer()
    const now = this.clock()
    this.frameTimes.push(now)
    const cutoff = now - this.timings.frameWindowMs
    while (this.frameTimes.length > 0 && (this.frameTimes[0] as number) <= cutoff) this.frameTimes.shift()
    if (this.frameTimes.length > this.timings.maxFramesPerWindow) {
      this.close(CLOSE.resourceLimit, 'frame_rate_exceeded')
      return
    }
    this.chain = this.chain.then(() => this.processMessage(data, isBinary)).catch((error) => {
      this.logger.warn('relay: ws message handling failed: ' + errorName(error))
    })
  }

  private async processMessage(data: unknown, isBinary: boolean): Promise<void> {
    if (this.closed) return
    if (isBinary) {
      this.handleViolation('Binary frames are not supported.', undefined, !this.helloDone)
      return
    }
    let text: string
    try {
      if (typeof data === 'string') text = data
      else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8')
      else if (ArrayBuffer.isView(data)) text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
      else if (Array.isArray(data)) text = Buffer.concat(data as Buffer[]).toString('utf8')
      else { this.handleViolation('Unsupported frame encoding.', undefined, !this.helloDone); return }
    } catch {
      this.handleViolation('Unsupported frame encoding.', undefined, !this.helloDone)
      return
    }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch {
      if (!this.helloDone) {
        this.sendErrorFrame('invalid_request', 'The hello frame is not valid JSON.')
        this.close(CLOSE.protocolError, 'invalid_hello')
      } else {
        this.handleViolation('The frame is not valid JSON.')
      }
      return
    }
    const result = parseClientFrame(parsed)
    if (!this.helloDone) {
      if (!result.ok) {
        if (result.errorCode === 'version_unsupported') {
          this.sendErrorFrame('version_unsupported', 'Unsupported protocol version.', undefined, undefined, 'hello')
          this.close(CLOSE.versionUnsupported, 'version_unsupported')
        } else {
          this.sendErrorFrame('invalid_request', result.message, undefined, undefined, 'hello')
          this.close(result.closeCode ?? CLOSE.protocolError, 'invalid_hello')
        }
        return
      }
      if (result.frame.type !== 'hello') {
        this.sendErrorFrame('invalid_request', 'The first frame must be hello.', undefined, undefined, result.frame.type)
        this.close(CLOSE.protocolError, 'hello_required')
        return
      }
      this.helloDone = true
      if (this.helloTimer !== undefined) { clearTimeout(this.helloTimer); this.helloTimer = undefined }
      return
    }
    if (!result.ok) {
      if (result.errorCode === 'version_unsupported') this.handleViolation('Unexpected hello frame.', 'hello')
      else this.handleViolation(result.message, result.requestType)
      return
    }
    const frame = result.frame
    switch (frame.type) {
      case 'hello':
        this.handleViolation('Unexpected hello frame.', 'hello')
        break
      case 'ping':
        this.sendFrame(frame.id === undefined ? { type: 'pong', serverTime: this.clock() } : { type: 'pong', id: frame.id, serverTime: this.clock() })
        break
      case 'unsubscribe': {
        const token = this.subscriptions.get(frame.sessionId)
        if (token !== undefined) {
          token.removed = true
          token.unsubscribe?.()
          this.subscriptions.delete(frame.sessionId)
        }
        break
      }
      case 'subscribe':
        await this.handleSubscribe(frame)
        break
    }
  }

  private handleViolation(message: string, requestType?: string, helloPhase = false): void {
    this.invalidFrames += 1
    this.sendErrorFrame('invalid_request', message, undefined, undefined, requestType)
    if (helloPhase || this.invalidFrames >= this.timings.maxInvalidFrames) {
      this.close(CLOSE.protocolError, 'protocol_error')
    }
  }

  private async handleSubscribe(frame: SubscribeFrame): Promise<void> {
    const { sessionId } = frame
    if (this.subscriptions.has(sessionId)) {
      const old = this.subscriptions.get(sessionId) as SubscriptionToken
      old.removed = true
      old.unsubscribe?.()
      this.subscriptions.delete(sessionId)
    } else if (this.subscriptions.size >= this.timings.maxSubscriptions) {
      this.sendErrorFrame('rate_limited', 'Too many subscriptions on this connection.', { reason: 'too_many_subscriptions', limit: this.timings.maxSubscriptions }, sessionId, 'subscribe')
      return
    }

    const token: SubscriptionToken = {
      sessionId, established: false, removed: false, overflowed: false, lastSeq: 0, latestSeqHint: 0, unsubscribe: undefined, pendingEvents: [],
      listener: {
        onEvent: (event, latestSeq) => {
          if (token.removed) return
          if (!token.established) {
            token.latestSeqHint = Math.max(token.latestSeqHint, latestSeq)
            if (token.pendingEvents.length >= this.timings.maxPendingEvents) { token.overflowed = true; token.pendingEvents.length = 0; return }
            token.pendingEvents.push(event)
            return
          }
          this.deliverEvent(token, event, latestSeq)
        },
        onDelta: (delta) => {
          if (token.removed || !token.established) return
          if (this.subscriptions.get(sessionId) !== token) return
          if (this.transport.bufferedAmount() > this.timings.outboundHighWaterBytes) return
          this.sendFrame({ type: 'delta', sessionId, turnId: delta.turnId, messageId: delta.messageId, delta: delta.delta })
        },
        onDeleted: () => {
          if (token.removed) return
          token.removed = true
          token.unsubscribe?.()
          if (this.subscriptions.get(sessionId) === token) this.subscriptions.delete(sessionId)
          this.sendFrame({ type: 'error', error: { code: 'not_found', message: 'Session no longer exists.' }, sessionId })
        },
      },
    }

    this.pendingTokens.add(token)
    let result
    try {
      result = await this.backend.subscribe(sessionId, frame.afterSeq, token.listener, this.timings.maxReplay)
    } catch (error) {
      this.pendingTokens.delete(token)
      if (this.closed || token.removed) return
      if (error instanceof BackendError && error.code === 'not_found') {
        this.sendErrorFrame('not_found', 'Session does not exist.', undefined, sessionId, 'subscribe')
        this.close(CLOSE.sessionNotFound, 'session_not_found')
        return
      }
      this.logger.warn('relay: subscribe failed: ' + errorName(error))
      this.sendErrorFrame('internal', 'Failed to subscribe to the session.', undefined, sessionId, 'subscribe')
      return
    }
    this.pendingTokens.delete(token)
    if (this.closed || token.removed) { try { if (result.kind === 'subscribed') result.unsubscribe() } catch {} return }
    if (result.kind === 'resync') {
      this.sendFrame({ type: 'resync_required', sessionId, reason: result.reason, afterSeq: result.afterSeq, latestSeq: result.latestSeq })
      return
    }
    token.established = true
    token.unsubscribe = result.unsubscribe
    token.lastSeq = result.afterSeq
    this.subscriptions.set(sessionId, token)
    this.sendFrame({ type: 'subscribed', sessionId, afterSeq: result.afterSeq, latestSeq: result.latestSeq })
    for (const event of result.replay) {
      if (token.removed) return
      if (event.seq !== token.lastSeq + 1) {
        this.terminateSubscription(token, 'gap_unavailable', result.latestSeq)
        return
      }
      if (this.transport.bufferedAmount() > this.timings.outboundHighWaterBytes) {
        this.terminateSubscription(token, 'slow_consumer', result.latestSeq)
        return
      }
      this.sendFrame({ type: 'event', sessionId, event })
      token.lastSeq = event.seq
    }
    if (token.overflowed) {
      this.terminateSubscription(token, 'slow_consumer', Math.max(result.latestSeq, token.latestSeqHint))
      return
    }
    const pending = token.pendingEvents
    token.pendingEvents = []
    for (const event of pending) {
      if (token.removed) return
      this.deliverEvent(token, event, result.latestSeq)
    }
  }

  private deliverEvent(token: SubscriptionToken, event: SessionEvent, latestSeq: number): void {
    if (token.removed) return
    if (this.subscriptions.get(token.sessionId) !== token) return
    if (event.seq <= token.lastSeq) return
    if (event.seq !== token.lastSeq + 1) {
      this.terminateSubscription(token, 'gap_unavailable', Math.max(latestSeq, event.seq))
      return
    }
    if (this.transport.bufferedAmount() > this.timings.outboundHighWaterBytes) {
      this.terminateSubscription(token, 'slow_consumer', Math.max(latestSeq, event.seq))
      return
    }
    this.sendFrame({ type: 'event', sessionId: token.sessionId, event })
    token.lastSeq = event.seq
  }

  private terminateSubscription(token: SubscriptionToken, reason: ResyncReason, latestSeq: number): void {
    if (token.removed) return
    token.removed = true
    token.unsubscribe?.()
    if (this.subscriptions.get(token.sessionId) === token) this.subscriptions.delete(token.sessionId)
    this.sendFrame({ type: 'resync_required', sessionId: token.sessionId, reason, afterSeq: token.lastSeq, latestSeq: Math.max(latestSeq, token.lastSeq) })
  }

  private sendFrame(frame: Record<string, unknown>): boolean {
    if (this.closed || !this.transport.isOpen()) return false
    const buffered = this.transport.bufferedAmount()
    if (buffered > this.timings.outboundHardLimitBytes) {
      this.close(CLOSE.resourceLimit, 'slow_consumer')
      return false
    }
    try {
      this.transport.send(JSON.stringify(frame))
      return true
    } catch (error) {
      this.logger.warn('relay: ws send failed: ' + errorName(error))
      this.close(CLOSE.internalError, 'send_failed')
      return false
    }
  }

  private sendErrorFrame(code: ErrorCode, message: string, details?: Record<string, unknown>, sessionId?: string, requestType?: string): void {
    const error: { code: ErrorCode; message: string; details?: Record<string, unknown> } = { code, message }
    if (details !== undefined) error.details = details
    const frame: Record<string, unknown> = { type: 'error', error }
    if (sessionId !== undefined) frame.sessionId = sessionId
    if (requestType !== undefined) frame.requestType = requestType
    this.sendFrame(frame)
  }

  /** Close the connection with a protocol close code and release every subscription. */
  close(code: number, reason = ''): void {
    if (this.closed) return
    this.closed = true
    this.clearTimers()
    for (const token of this.subscriptions.values()) {
      token.removed = true
      try { token.unsubscribe?.() } catch {}
    }
    this.subscriptions.clear()
    for (const token of this.pendingTokens) { token.removed = true; try { token.unsubscribe?.() } catch {} }
    this.pendingTokens.clear()
    try { this.transport.close(code, reason) } catch {}
    try { this.onClosedCallback?.(this) } catch {}
  }

  /** Transport closed underneath us (client went away): release state without a second close. */
  handleTransportClosed(): void {
    if (this.closed) return
    this.closed = true
    this.clearTimers()
    for (const token of this.subscriptions.values()) { token.removed = true; try { token.unsubscribe?.() } catch {} }
    this.subscriptions.clear()
    for (const token of this.pendingTokens) { token.removed = true; try { token.unsubscribe?.() } catch {} }
    this.pendingTokens.clear()
    try { this.onClosedCallback?.(this) } catch {}
  }

  /** Wait for the queued frame handlers (used by tests). */
  flush(): Promise<void> { return this.chain }
}
