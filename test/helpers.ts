import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpsRequestRaw } from 'node:https'
import type { IncomingHttpHeaders } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import type { RelayBackend, SubscribeResult, SubscriptionListener } from '../src/backend.ts'
import { BackendError } from '../src/errors.ts'
import { DeviceStore } from '../src/store/device-store.ts'
import { PairingManager } from '../src/pairing.ts'
import { LocalControlSecret } from '../src/local-control.ts'
import { ensureTlsCertificate } from '../src/tls.ts'
import { RelayServer } from '../src/server/http.ts'
import { normalizeCurrentSettings, normalizeOptions, resolveSettingsPatch } from '../src/settings.ts'
import type {
  CancelResponse, Capabilities, EventsPage, MessageAccepted, ModelOption, OptionsResponse, SessionEvent,
  SessionEventDraft, SessionSettings, SessionSummary, SettingsPatch, SettingsResponse, SnapshotResponse,
  Workspace,
} from '../src/protocol.ts'
import type { LoggerLike } from '../src/util.ts'

export function tempDir(prefix = 'dsh-relay-test-'): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

export class MemoryLogger implements LoggerLike {
  lines: string[] = []
  info(message: string): void { this.lines.push('INFO ' + message) }
  warn(message: string): void { this.lines.push('WARN ' + message) }
  error(message: string): void { this.lines.push('ERROR ' + message) }
  debug(message: string): void { this.lines.push('DEBUG ' + message) }
  text(): string { return this.lines.join('\n') }
  clear(): void { this.lines = [] }
}

export function defaultOptions(): OptionsResponse {
  const alpha: ModelOption = {
    id: 'model-alpha', label: 'Model Alpha', description: 'Default test model',
    reasoning: { supported: true, options: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }], defaultOptionId: 'medium' },
  }
  const beta: ModelOption = { id: 'model-beta', label: 'Model Beta', reasoning: { supported: false, options: [], defaultOptionId: null } }
  return normalizeOptions({
    models: { supported: true, options: [alpha, beta], defaultModelId: 'model-alpha' },
    team: { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } },
  })
}

export interface FakeSessionOptions {
  summary: SessionSummary
  settings?: SessionSettings
  events?: SessionEvent[]
  cancelRequested?: boolean
  sendError?: BackendError
}

interface FakeSession {
  summary: SessionSummary
  settings: SessionSettings
  events: SessionEvent[]
  cancelRequested: boolean
  sendError?: BackendError
  subscriberOverride?: (afterSeq: number | undefined, maxReplay: number) => SubscribeResult | undefined
}

interface FakeSubscriber { listener: SubscriptionListener; active: boolean }

/** In-memory RelayBackend double used by the HTTPS/WS integration tests. */
export class FakeBackend implements RelayBackend {
  name = 'Test Relay'
  options: OptionsResponse = defaultOptions()
  workspaces: Workspace[] = [{ id: 'ws_personal', name: 'Personal' }, { id: 'ws_work', name: 'Work' }]
  readonly sessions = new Map<string, FakeSession>()
  readonly subscribers = new Map<string, Set<FakeSubscriber>>()
  readonly sent: { sessionId: string; clientMessageId: string; text: string }[] = []
  readonly patched: SettingsPatch[] = []
  readonly canceled: string[] = []
  readonly idempotency = new Map<string, MessageAccepted & { text: string }>()
  disposeCalls = 0
  private readonly clock: () => number

  constructor(options: { sessions?: FakeSessionOptions[]; clock?: () => number } = {}) {
    this.clock = options.clock ?? Date.now
    for (const item of options.sessions ?? []) {
      this.sessions.set(item.summary.id, {
        summary: structuredClone(item.summary),
        settings: item.settings ?? { modelId: 'model-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null },
        events: structuredClone(item.events ?? []),
        cancelRequested: item.cancelRequested ?? item.summary.status === 'running',
        sendError: item.sendError,
      })
    }
  }

  addSession(options: FakeSessionOptions): void {
    this.sessions.set(options.summary.id, {
      summary: structuredClone(options.summary),
      settings: options.settings ?? { modelId: 'model-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null },
      events: structuredClone(options.events ?? []),
      cancelRequested: options.cancelRequested ?? options.summary.status === 'running',
      sendError: options.sendError,
    })
  }

  getServerName(): string { return this.name }

  async getOptions(): Promise<OptionsResponse> { return structuredClone(this.options) }

  async getCapabilities(): Promise<Capabilities> {
    const o = this.options
    return {
      models: o.models.supported,
      reasoning: o.models.options.some(m => m.reasoning.supported),
      team: o.team.supported,
      teamParallelLimit: o.team.parallelLimit.supported,
    }
  }

  async listWorkspaces(): Promise<Workspace[]> { return structuredClone(this.workspaces) }

  async listSessionSummaries(): Promise<SessionSummary[]> {
    return [...this.sessions.values()].map(s => {
      const last = s.events[s.events.length - 1]
      const summary = structuredClone(s.summary)
      if (last !== undefined) summary.updatedAt = Math.max(summary.updatedAt, last.ts)
      return summary
    })
  }

  private require(sessionId: string): FakeSession {
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw new BackendError('not_found', 'Session does not exist.')
    return session
  }

  async getSnapshot(sessionId: string, limit: number): Promise<SnapshotResponse> {
    const s = this.require(sessionId)
    const events = s.events.slice(Math.max(0, s.events.length - limit))
    return {
      session: structuredClone(s.summary),
      settings: structuredClone(s.settings),
      latestSeq: s.events.length,
      oldestSeq: events.length > 0 ? events[0]!.seq : null,
      hasMoreBefore: events.length > 0 && events[0]!.seq > 1,
      events: structuredClone(events),
    }
  }

  async getSessionEvents(sessionId: string, query: { afterSeq?: number; beforeSeq?: number; limit: number }): Promise<EventsPage> {
    const s = this.require(sessionId)
    const latestSeq = s.events.length
    let events: SessionEvent[]
    if (query.beforeSeq !== undefined) {
      const end = Math.max(0, Math.min(s.events.length, Math.min(query.beforeSeq, latestSeq + 1) - 1))
      events = s.events.slice(Math.max(0, end - query.limit), end)
    } else {
      const start = Math.max(0, query.afterSeq ?? 0)
      events = s.events.slice(start, start + query.limit)
    }
    return { sessionId, events: structuredClone(events), latestSeq, hasMoreBefore: events.length > 0 && events[0]!.seq > 1 }
  }

  async getSessionSettings(sessionId: string): Promise<SettingsResponse> {
    const s = this.require(sessionId)
    return { sessionId, settings: structuredClone(s.settings) }
  }

  async patchSessionSettings(sessionId: string, patch: SettingsPatch): Promise<SettingsResponse> {
    this.patched.push(structuredClone(patch))
    const s = this.sessions.get(sessionId)
    if (s === undefined) throw new BackendError('not_found', 'Session does not exist.')
    const resolved = resolveSettingsPatch(normalizeOptions(this.options), normalizeCurrentSettings(normalizeOptions(this.options), s.settings), patch)
    s.settings = resolved.settings
    return { sessionId, settings: structuredClone(s.settings) }
  }

  async sendMessage(sessionId: string, clientMessageId: string, text: string): Promise<MessageAccepted> {
    const s = this.sessions.get(sessionId)
    if (s === undefined) throw new BackendError('not_found', 'Session does not exist.')
    const key = sessionId + '\u0000' + clientMessageId
    const existing = this.idempotency.get(key)
    if (existing !== undefined) {
      if (existing.text !== text) throw new BackendError('conflict', 'Same clientMessageId with different text.')
      return { accepted: true, sessionId, clientMessageId, messageId: existing.messageId, seq: existing.seq }
    }
    if (s.sendError !== undefined) throw s.sendError
    this.sent.push({ sessionId, clientMessageId, text })
    const event = this.emitEvent(sessionId, {
      type: 'message', ts: this.clock(), messageId: 'u_' + clientMessageId, role: 'user', content: text, status: 'complete', clientMessageId,
    }) as Extract<SessionEvent, { type: 'message' }>
    const accepted: MessageAccepted = { accepted: true, sessionId, clientMessageId, messageId: event.messageId, seq: event.seq }
    this.idempotency.set(key, { ...accepted, text })
    return accepted
  }

  async cancelSession(sessionId: string): Promise<CancelResponse> {
    const s = this.require(sessionId)
    this.canceled.push(sessionId)
    return { sessionId, cancelRequested: s.cancelRequested }
  }

  async subscribe(sessionId: string, afterSeq: number | undefined, listener: SubscriptionListener, maxReplay: number): Promise<SubscribeResult> {
    const s = this.require(sessionId)
    if (s.subscriberOverride !== undefined) {
      const override = s.subscriberOverride(afterSeq, maxReplay)
      if (override !== undefined && override.kind === 'resync') return override
    }
    const latest = s.events.length
    const from = afterSeq === undefined ? latest : afterSeq
    if (from > latest) return { kind: 'resync', reason: 'seq_ahead', afterSeq: from, latestSeq: latest }
    if (latest - from > maxReplay) return { kind: 'resync', reason: 'backlog_exceeded', afterSeq: from, latestSeq: latest }
    const replay = s.events.slice(from)
    const sub: FakeSubscriber = { listener, active: true }
    let set = this.subscribers.get(sessionId)
    if (set === undefined) { set = new Set(); this.subscribers.set(sessionId, set) }
    set.add(sub)
    return {
      kind: 'subscribed', afterSeq: from, latestSeq: latest, replay: structuredClone(replay),
      unsubscribe: () => { sub.active = false; this.subscribers.get(sessionId)?.delete(sub) },
    }
  }

  emitEvent(sessionId: string, draft: SessionEventDraft): SessionEvent {
    const s = this.require(sessionId)
    const event = { ...draft, seq: s.events.length + 1 } as SessionEvent
    s.events.push(event)
    const latest = s.events.length
    for (const sub of [...(this.subscribers.get(sessionId) ?? [])]) {
      if (!sub.active) continue
      sub.listener.onEvent(structuredClone(event), latest)
    }
    return event
  }

  emitDelta(sessionId: string, delta: { turnId: string; messageId: string; delta: string }): void {
    for (const sub of [...(this.subscribers.get(sessionId) ?? [])]) {
      if (sub.active) sub.listener.onDelta(delta)
    }
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId)
    for (const sub of [...(this.subscribers.get(sessionId) ?? [])]) {
      if (sub.active) { sub.active = false; sub.listener.onDeleted() }
    }
    this.subscribers.delete(sessionId)
  }

  dispose(): void { this.disposeCalls += 1 }
}

export interface TestServerOptions {
  backend?: FakeBackend
  sessions?: FakeSessionOptions[]
  allowPairing?: boolean
  pairingTtlSeconds?: number
  rateLimitPerMinute?: number
  maxConnections?: number
  localControl?: boolean
  advertiseHost?: string
  resolveAdvertiseHost?: (configured: string) => Promise<string>
  timings?: import('../src/server/connection.ts').ConnectionTimings
  clock?: () => number
  logger?: MemoryLogger
}

export interface TestServer {
  server: RelayServer
  backend: FakeBackend
  devices: DeviceStore
  pairing: PairingManager
  localSecret: LocalControlSecret
  port: number
  dataDir: string
  logger: MemoryLogger
  fingerprint: string
  cert: string
  key: string
  clock: { now: number }
  close(): Promise<void>
  cleanup(): Promise<void>
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const dataDir = await tempDir()
  const logger = options.logger ?? new MemoryLogger()
  const clockState = { now: options.clock ? options.clock() : Date.now() }
  const clock = options.clock ?? (() => clockState.now)
  const backend = options.backend ?? new FakeBackend({ sessions: options.sessions, clock })
  const devices = new DeviceStore(path.join(dataDir, 'devices.json'), logger, clock)
  await devices.init()
  const tls = await ensureTlsCertificate(dataDir, { extraHosts: ['127.0.0.1'] })
  const pairing = new PairingManager({ ttlSeconds: options.pairingTtlSeconds ?? 120, allowPairing: options.allowPairing ?? true, clock })
  const localSecret = new LocalControlSecret(path.join(dataDir, 'local-control.secret'), logger)
  await localSecret.init()
  const server = new RelayServer({
    backend, devices, pairing, localSecret,
    tls: { cert: tls.cert, key: tls.key },
    fingerprint: tls.fingerprint,
    bindHost: '127.0.0.1',
    port: 0,
    serverName: backend.name,
    advertiseHost: options.advertiseHost ?? '127.0.0.1',
    resolveAdvertiseHost: options.resolveAdvertiseHost,
    serverVersion: '0.1.0',
    dataDir,
    localControl: options.localControl ?? true,
    rateLimitPerMinute: options.rateLimitPerMinute ?? 300,
    maxConnections: options.maxConnections ?? 64,
    timings: options.timings,
    clock,
    logger,
  })
  await server.start()
  const port = server.actualPort()
  return {
    server, backend, devices, pairing, localSecret, port, dataDir, logger,
    fingerprint: tls.fingerprint, cert: tls.cert, key: tls.key, clock: clockState,
    async close() { await server.stop() },
    async cleanup() { await server.stop(); await rm(dataDir, { recursive: true, force: true }) },
  }
}

export interface HttpResult {
  status: number
  headers: IncomingHttpHeaders
  text: string
  json: any
}

export interface HttpOptions {
  headers?: Record<string, string | undefined>
  /** null omits the default X-DSH-Relay-Protocol: 1 header. */
  protocolHeader?: string | null
  /** Supply raw header name/value pairs (flat even/odd array) to test duplicates or spoofed Host headers. */
  rawHeaders?: string[]
  body?: string | Buffer
  timeoutMs?: number
}

export function httpsRequest(port: number, method: string, requestPath: string, options: HttpOptions = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { Host: '127.0.0.1:' + String(port) }
    if (options.protocolHeader !== null) headers['X-DSH-Relay-Protocol'] = options.protocolHeader ?? '1'
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      if (value === undefined) continue
      headers[key] = value
    }
    const finalHeaders: Record<string, string | number> | string[] = options.rawHeaders !== undefined ? options.rawHeaders : headers
    const req = httpsRequestRaw({
      host: '127.0.0.1', port, method, path: requestPath,
      rejectUnauthorized: false, agent: false, headers: finalHeaders as any,
      timeout: options.timeoutMs ?? 10_000,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json: any
        try { json = text.length > 0 ? JSON.parse(text) : undefined } catch { json = undefined }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json })
      })
      res.on('error', reject)
    })
    req.on('timeout', () => { req.destroy(new Error('request timeout')) })
    req.on('error', reject)
    if (options.body !== undefined) req.end(options.body)
    else req.end()
  })
}

export async function pairClient(server: TestServer, name = 'Test Phone', platform = 'android'): Promise<{ token: string; device: { id: string; name: string; platform: string; createdAt: number } }> {
  const code = server.pairing.generate()
  const res = await httpsRequest(server.port, 'POST', '/v1/pair', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, device: { name, platform, appVersion: '0.1.0' } }),
  })
  if (res.status !== 200) throw new Error('pairing failed: ' + res.status + ' ' + res.text)
  return { token: res.json.token, device: res.json.device }
}

export class TestWsClient {
  readonly ws: WebSocket
  frames: any[] = []
  private waiters: { predicate: (frame: any) => boolean; resolve: (frame: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }[] = []
  closed: { code: number; reason: string } | undefined
  private closeWaiters: ((info: { code: number; reason: string }) => void)[] = []

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (data: Buffer) => {
      let frame: any
      try { frame = JSON.parse(data.toString('utf8')) } catch { frame = { raw: data.toString('utf8') } }
      this.frames.push(frame)
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(frame)) {
          clearTimeout(waiter.timer)
          this.waiters.splice(this.waiters.indexOf(waiter), 1)
          waiter.resolve(frame)
        }
      }
    })
    ws.on('close', (code: number, reason: Buffer) => {
      this.closed = { code, reason: reason.toString('utf8') }
      for (const waiter of this.closeWaiters) waiter(this.closed)
      this.closeWaiters = []
    })
    ws.on('error', () => {})
  }

  static connect(port: number, options: { headers?: Record<string, string>; token?: string; protocolHeader?: string | null; path?: string } = {}): Promise<TestWsClient> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = {}
      if (options.protocolHeader !== null) headers['X-DSH-Relay-Protocol'] = options.protocolHeader ?? '1'
      if (options.token !== undefined) headers.Authorization = 'Bearer ' + options.token
      Object.assign(headers, options.headers ?? {})
      const ws = new WebSocket('wss://127.0.0.1:' + String(port) + (options.path ?? '/v1/ws'), { rejectUnauthorized: false, headers })
      const client = new TestWsClient(ws)
      let settled = false
      ws.once('open', () => { if (!settled) { settled = true; resolve(client) } })
      ws.once('unexpected-response', (_req, res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          if (!settled) {
            settled = true
            const error = new Error('upgrade rejected: ' + String(res.statusCode) + ' ' + Buffer.concat(chunks).toString('utf8')) as Error & { statusCode?: number; body?: string }
            error.statusCode = res.statusCode
            error.body = Buffer.concat(chunks).toString('utf8')
            reject(error)
          }
        })
      })
      ws.once('error', (error) => { if (!settled) { settled = true; reject(error) } })
    })
  }

  waitFor(predicate: (frame: any) => boolean, timeoutMs = 3000): Promise<any> {
    const existing = this.frames.find(predicate)
    if (existing !== undefined && !this.waiters.some(w => w.predicate === predicate)) {
      // Only auto-resolve frames that have not been consumed by a previous waitFor call.
      if (!this.consumed.has(existing)) { this.consumed.add(existing); return Promise.resolve(existing) }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w.timer !== timer)
        reject(new Error('timeout waiting for ws frame; received: ' + JSON.stringify(this.frames)))
      }, timeoutMs)
      this.waiters.push({
        predicate,
        resolve: (frame) => { this.consumed.add(frame); resolve(frame) },
        reject,
        timer,
      })
    })
  }

  private consumed = new Set<any>()

  waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    if (this.closed !== undefined) return Promise.resolve(this.closed)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for ws close')), timeoutMs)
      this.closeWaiters.push((info) => { clearTimeout(timer); resolve(info) })
    })
  }

  sendJson(value: unknown): void { this.ws.send(JSON.stringify(value)) }
  sendRaw(data: string | Buffer, binary = false): void { this.ws.send(data, { binary }) }
  async hello(protocolVersion = 1): Promise<void> {
    const pending = this.waitFor(f => f.type === 'pong', 5000)
    this.sendJson({ type: 'hello', protocolVersion, client: { name: 'test', version: '0.1.0' } })
    // The server does not answer hello; ping confirms the connection is usable.
    this.sendJson({ type: 'ping', id: 'hello-probe' })
    await pending
    this.frames = this.frames.filter(f => !(f.type === 'pong' && f.id === 'hello-probe'))
    this.consumed.clear()
  }
  close(code?: number, reason?: string): void { this.ws.close(code, reason) }
}
