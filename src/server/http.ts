import { createServer, type Server as HttpsServer } from 'node:https'
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import type { RelayBackend } from '../backend.ts'
import { BackendError, ProtocolError, toProtocolError } from '../errors.ts'
import {
  MAX_REST_BODY_BYTES, MAX_TEXT_CODE_POINTS, PAIR_CODE_RE, PROTOCOL_HEADER, PROTOCOL_VERSION,
  type ErrorDetail, type ServerInfo,
} from '../protocol.ts'
import { buildPairingUri, type PairingManager } from '../pairing.ts'
import { LOCAL_TOKEN_HEADER, type LocalControlSecret } from '../local-control.ts'
import type { DeviceRecord, DeviceStore } from '../store/device-store.ts'
import { NOOP_LOGGER, errorMessage, errorName, isPlainObject, sha256Hex, truncateCodePoints, type LoggerLike } from '../util.ts'
import { pickAdvertiseHost, resolveAdvertiseHost } from '../tls.ts'
import { RelayConnection, type ConnectionTimings, type WsTransport } from './connection.ts'
import { SlidingWindowLimiter } from './rate-limit.ts'
import {
  decodeCursor, encodeCursor, parseInteger, parseRequestUrl, queryValue, validateMessageRequest,
  validatePairRequest, validateSettingsPatch,
} from './validate.ts'

export interface RelayServerOptions {
  backend: RelayBackend
  devices: DeviceStore
  pairing: PairingManager
  localSecret: LocalControlSecret
  tls: { cert: string; key: string }
  fingerprint: string
  bindHost: string
  port: number
  serverName: string
  advertiseHost: string
  /** Optional async resolver override (defaults to resolveAdvertiseHost: explicit config > default-route probe > fallback). */
  resolveAdvertiseHost?: (configured: string) => Promise<string>
  serverVersion: string
  dataDir: string
  localControl: boolean
  rateLimitPerMinute: number
  maxConnections: number
  timings?: Partial<ConnectionTimings>
  clock?: () => number
  logger?: LoggerLike
}

interface RouteMatch {
  name: string
  sessionId?: string
  allow: string
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** Loopback-only helper guard: socket peer must be loopback and Host must be localhost/127.0.0.1/[::1]. */
export function isLoopbackRequest(input: { remoteAddress?: string | undefined; hostHeader?: string | undefined }): boolean {
  if (input.remoteAddress === undefined || !LOOPBACK_ADDRESSES.has(input.remoteAddress)) return false
  const host = (input.hostHeader ?? '').trim().toLowerCase()
  if (host.length === 0) return false
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end < 0) return false
    const literal = host.slice(0, end + 1)
    const rest = host.slice(end + 1)
    if (rest.length > 0 && !/^:[0-9]{1,5}$/.test(rest)) return false
    return literal === '[::1]'
  }
  const colon = host.indexOf(':')
  const name = colon >= 0 ? host.slice(0, colon) : host
  if (colon >= 0 && !/^:[0-9]{1,5}$/.test(host.slice(colon))) return false
  return name === 'localhost' || name === '127.0.0.1'
}

function rawHeaderValues(req: IncomingMessage, name: string): string[] {
  const out: string[] = []
  const lower = name.toLowerCase()
  const raw = req.rawHeaders ?? []
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if ((raw[i] as string).toLowerCase() === lower) out.push(raw[i + 1] as string)
  }
  return out
}

function clientIp(req: IncomingMessage): string {
  const address = req.socket.remoteAddress ?? 'unknown'
  return address.startsWith('::ffff:') ? address.slice(7) : address
}

export class RelayServer {
  private readonly options: RelayServerOptions
  private readonly backend: RelayBackend
  private readonly devices: DeviceStore
  private readonly pairing: PairingManager
  private readonly localSecret: LocalControlSecret
  private readonly logger: LoggerLike
  private readonly clock: () => number
  private readonly pairingLimiter: SlidingWindowLimiter
  private readonly deviceLimiter: SlidingWindowLimiter
  private readonly connections = new Set<RelayConnection>()
  private advertiseHost = '127.0.0.1'
  private httpServer: HttpsServer | undefined
  private wss: WebSocketServer | undefined
  private listening = false
  private pairingFileTimer: ReturnType<typeof setTimeout> | undefined
  private pairingInfoChain: Promise<void> = Promise.resolve()

  constructor(options: RelayServerOptions) {
    this.options = options
    this.backend = options.backend
    this.devices = options.devices
    this.pairing = options.pairing
    this.localSecret = options.localSecret
    this.logger = options.logger ?? NOOP_LOGGER
    this.clock = options.clock ?? Date.now
    this.pairingLimiter = new SlidingWindowLimiter(5, 60_000, this.clock)
    this.deviceLimiter = new SlidingWindowLimiter(options.rateLimitPerMinute, 60_000, this.clock)
  }

  /** Resolved IP literal used in pairing URIs and pairing.json (available after start()). */
  get advertiseHostAddress(): string { return this.advertiseHost }

  get connectionCount(): number { return this.connections.size }
  get isListening(): boolean { return this.listening }
  get fingerprint(): string { return this.options.fingerprint }

  actualPort(): number {
    const address = this.httpServer?.address()
    if (address !== null && typeof address === 'object') return address.port
    return this.options.port
  }

  /** Start TLS listener and WS upgrade handler. */
  async start(): Promise<void> {
    if (this.listening) return
    // Resolve once, before anything exposes pairing info, so pairing URIs, pairing.json and local helpers agree.
    let resolvedHost = pickAdvertiseHost(this.options.advertiseHost)
    try {
      const resolver = this.options.resolveAdvertiseHost ?? ((configured: string) => resolveAdvertiseHost(configured))
      const candidate = (await resolver(this.options.advertiseHost)).trim()
      if (candidate.length > 0) resolvedHost = candidate
    } catch {
      // Fall back to configured literal or filtered interface selection; never block startup on address resolution.
      this.logger.warn('relay: advertise host resolution failed; using fallback address')
    }
    this.advertiseHost = resolvedHost
    const server = createServer({
      key: this.options.tls.key,
      cert: this.options.tls.cert,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      handshakeTimeout: 10_000,
      maxHeaderSize: 16 * 1024,
    }, (req, res) => {
      void this.handleRequest(req, res).catch((error: unknown) => { this.sendError(res, error) })
    })
    server.headersTimeout = 10_000
    server.requestTimeout = 15_000
    server.keepAliveTimeout = 5_000
    server.on('clientError', (error, socket) => {
      this.logger.debug?.('relay: http client error: ' + errorName(error))
      if (!socket.writable) { socket.destroy(); return }
      const body = JSON.stringify({ error: { code: 'invalid_request', message: 'Malformed HTTP request.' } satisfies ErrorDetail })
      socket.end('HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n' + body)
    })
    server.on('tlsClientError', (error) => { this.logger.debug?.('relay: tls client error: ' + errorName(error)) })
    server.on('upgrade', (req, socket, head) => { this.handleUpgrade(req, socket, head) })
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false, clientTracking: true })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { server.off('listening', onListening); reject(error) }
      const onListening = (): void => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.options.port, this.options.bindHost)
    })
    this.httpServer = server
    this.listening = true
    server.on('error', (error) => { this.logger.error('relay: http server error: ' + errorName(error)) })
    this.pairing.setOnChange(() => { this.schedulePairingInfoWrite() })
    await this.writePairingInfo()
  }

  /** Gracefully close WS connections and the listener; safe to call repeatedly. */
  async stop(): Promise<void> {
    if (!this.listening) return
    this.listening = false
    if (this.pairingFileTimer !== undefined) { clearTimeout(this.pairingFileTimer); this.pairingFileTimer = undefined }
    for (const connection of [...this.connections]) {
      try { connection.close(1001, 'server_stopping') } catch {}
    }
    this.connections.clear()
    for (const client of this.wss?.clients ?? []) {
      try { client.close(1001, 'server_stopping') } catch {}
    }
    const server = this.httpServer
    this.httpServer = undefined
    const wss = this.wss
    this.wss = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try { server.closeAllConnections() } catch {}
          try { for (const client of wss?.clients ?? []) client.terminate() } catch {}
          resolve()
        }, 1000)
        server.close(() => { clearTimeout(timer); resolve() })
      })
    }
    try { wss?.close() } catch {}
    try { await this.writePairingInfo() } catch {}
  }

  private schedulePairingInfoWrite(): void {
    if (this.pairingFileTimer !== undefined) return
    this.pairingFileTimer = setTimeout(() => {
      this.pairingFileTimer = undefined
      void this.writePairingInfo().catch(() => {})
    }, 10)
  }

  /** Serialised pairing metadata writer: concurrent timer/handler writes must not race on rename. */
  private writePairingInfo(): Promise<void> {
    const run = this.pairingInfoChain.then(() => this.writePairingInfoNow(), () => this.writePairingInfoNow())
    this.pairingInfoChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** Write non-secret pairing metadata; never contains a pairing code, URI or token. */
  private async writePairingInfoNow(): Promise<void> {
    const file = path.join(this.options.dataDir, 'pairing.json')
    await mkdir(this.options.dataDir, { recursive: true, mode: 0o700 })
    const payload = {
      version: 1,
      protocolVersion: PROTOCOL_VERSION,
      serverVersion: this.options.serverVersion,
      running: this.listening,
      name: this.options.serverName,
      host: this.advertiseHost,
      port: this.actualPort(),
      fingerprint: this.options.fingerprint,
      localControl: this.options.localControl,
      localPairingUrl: this.options.localControl ? 'https://127.0.0.1:' + String(this.actualPort()) + '/v1/local/pairing' : null,
      pairingEnabled: this.pairing.allowPairing && this.listening,
      expiresAt: this.pairing.expiresAt,
      updatedAt: this.clock(),
      note: 'No pairing code or token is stored here. A loopback caller can request a fresh pairing URI from localPairingUrl.',
    }
    const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
    await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try { await chmod(tmp, 0o600) } catch {}
    await rename(tmp, file)
    try { await chmod(file, 0o600) } catch {}
  }

  // ---------- HTTP pipeline ----------

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = parseRequestUrl(req.url)
      if (url.pathname !== '/v1' && !url.pathname.startsWith('/v1/')) throw new ProtocolError('not_found', 'Not found.')
      this.requireProtocolHeader(req)
      const segments = url.segments
      if (segments[0] !== 'v1') throw new ProtocolError('not_found', 'Not found.')
      if (segments[1] === 'local') { await this.handleLocal(req, res, segments, url.params); return }
      const method = (req.method ?? 'GET').toUpperCase()
      const isPublic = (method === 'GET' && url.pathname === '/v1/info') || (method === 'POST' && url.pathname === '/v1/pair')
      let device: DeviceRecord | undefined
      if (!isPublic) {
        device = this.authenticateRequest(req)
        const limit = this.deviceLimiter.consume(device.id)
        if (!limit.allowed) {
          throw new ProtocolError('rate_limited', 'Too many requests for this device.', { retryAfterSeconds: limit.retryAfterSeconds, details: { retryAfterSeconds: limit.retryAfterSeconds } })
        }
      }
      const route = this.matchRoute(segments, method)
      await this.dispatch(req, res, route, url.params, device, method)
    } catch (error) {
      this.sendError(res, error)
    }
  }

  private requireProtocolHeader(req: IncomingMessage): void {
    const values = rawHeaderValues(req, PROTOCOL_HEADER)
    if (values.length !== 1 || (values[0] as string).trim() !== '1') {
      throw new ProtocolError('version_unsupported', 'The protocol version header is missing or unsupported.', { details: { supported: [PROTOCOL_VERSION] } })
    }
  }

  private authenticateRequest(req: IncomingMessage): DeviceRecord {
    const values = rawHeaderValues(req, 'authorization')
    if (values.length !== 1) throw new ProtocolError('unauthorized', 'Authentication is required.')
    const match = /^Bearer[ ]+([^\s]+)$/i.exec((values[0] as string).trim())
    if (match === null) throw new ProtocolError('unauthorized', 'Authentication is required.')
    const record = this.devices.authenticate(match[1] as string)
    if (record === undefined) throw new ProtocolError('unauthorized', 'Authentication is required.')
    return record
  }

  private matchRoute(segments: string[], method: string): RouteMatch {
    const s = segments.slice(1)
    const route = (name: string, allow: string, sessionId?: string): RouteMatch => {
      if (!allow.split(', ').includes(method)) {
        throw new ProtocolError('method_not_allowed', 'The method is not allowed for this path.', { headers: { Allow: allow } })
      }
      const match: RouteMatch = { name, allow }
      if (sessionId !== undefined) match.sessionId = sessionId
      return match
    }
    if (s.length === 1) {
      switch (s[0]) {
        case 'info': return route('info', 'GET')
        case 'pair': return route('pair', 'POST')
        case 'me': return route('me', 'GET')
        case 'unpair': return route('unpair', 'POST')
        case 'options': return route('options', 'GET')
        case 'workspaces': return route('workspaces', 'GET')
        case 'sessions': return route('sessions', 'GET')
        default: throw new ProtocolError('not_found', 'Not found.')
      }
    }
    if (s.length === 3 && s[0] === 'sessions') {
      const rawId = s[1] as string
      if (rawId.length < 1 || Array.from(rawId).length > 128) throw new ProtocolError('invalid_request', 'The session id is invalid.')
      switch (s[2]) {
        case 'snapshot': return route('snapshot', 'GET', rawId)
        case 'events': return route('events', 'GET', rawId)
        case 'messages': return route('messages', 'POST', rawId)
        case 'cancel': return route('cancel', 'POST', rawId)
        case 'settings': return route('settings', 'GET, PATCH', rawId)
        default: throw new ProtocolError('not_found', 'Not found.')
      }
    }
    throw new ProtocolError('not_found', 'Not found.')
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, route: RouteMatch, params: Map<string, string[]>, device: DeviceRecord | undefined, method: string): Promise<void> {
    switch (route.name) {
      case 'info': {
        this.sendJson(res, 200, await this.buildServerInfo())
        return
      }
      case 'pair': {
        this.requireJsonContentType(req)
        const body = await this.readJsonBody(req)
        const request = validatePairRequest(body)
        const limit = this.pairingLimiter.consume(clientIp(req))
        if (!limit.allowed) {
          throw new ProtocolError('rate_limited', 'Too many pairing attempts. Retry later.', { retryAfterSeconds: limit.retryAfterSeconds, details: { retryAfterSeconds: limit.retryAfterSeconds } })
        }
        const ok = this.pairing.verifyAndConsume(request.code)
        if (!ok) throw new ProtocolError('pairing_failed', 'Pairing failed. Request a new pairing code and try again.')
        let added
        try {
          added = await this.devices.addDevice(request.device)
        } catch (error) {
          this.logger.error('relay: failed to persist device: ' + errorName(error))
          throw new ProtocolError('internal', 'An internal error occurred.')
        }
        const response = { token: added.token, device: added.device, server: await this.buildServerInfo() }
        this.sendJson(res, 200, response)
        return
      }
      case 'me': {
        const record = device as DeviceRecord
        this.sendJson(res, 200, { device: this.devices.info(record), server: await this.buildServerInfo() })
        return
      }
      case 'unpair': {
        const record = device as DeviceRecord
        await this.requireEmptyBody(req)
        try {
          await this.devices.revokeById(record.id)
        } catch (error) {
          this.logger.error('relay: failed to persist device revocation: ' + errorName(error))
          throw new ProtocolError('internal', 'An internal error occurred.')
        }
        this.closeConnectionsForDevice(record.id)
        this.sendEmpty(res, 204)
        return
      }
      case 'options': {
        this.sendJson(res, 200, await this.backend.getOptions())
        return
      }
      case 'workspaces': {
        this.sendJson(res, 200, { items: await this.backend.listWorkspaces() })
        return
      }
      case 'sessions': {
        this.sendJson(res, 200, await this.handleSessions(params))
        return
      }
      case 'snapshot': {
        const limit = this.optionalInteger(params, 'limit', 50, 1, 200)
        this.sendJson(res, 200, await this.backend.getSnapshot(route.sessionId as string, limit))
        return
      }
      case 'events': {
        const afterRaw = queryValue(params, 'afterSeq')
        const beforeRaw = queryValue(params, 'beforeSeq')
        if (afterRaw !== undefined && beforeRaw !== undefined) throw new ProtocolError('invalid_request', 'afterSeq and beforeSeq are mutually exclusive.')
        const limit = this.optionalInteger(params, 'limit', 50, 1, 200)
        const query: { afterSeq?: number; beforeSeq?: number; limit: number } = { limit }
        if (afterRaw !== undefined) query.afterSeq = parseInteger(afterRaw, 'afterSeq', 0, Number.MAX_SAFE_INTEGER)
        if (beforeRaw !== undefined) query.beforeSeq = parseInteger(beforeRaw, 'beforeSeq', 1, Number.MAX_SAFE_INTEGER)
        this.sendJson(res, 200, await this.backend.getSessionEvents(route.sessionId as string, query))
        return
      }
      case 'messages': {
        this.requireJsonContentType(req)
        const body = await this.readJsonBody(req)
        const request = validateMessageRequest(body)
        const accepted = await this.backend.sendMessage(route.sessionId as string, request.clientMessageId, request.text)
        this.sendJson(res, 202, accepted)
        return
      }
      case 'cancel': {
        await this.requireEmptyBody(req)
        this.sendJson(res, 200, await this.backend.cancelSession(route.sessionId as string))
        return
      }
      case 'settings': {
        if (method === 'PATCH') {
          this.requireJsonContentType(req)
          const body = await this.readJsonBody(req)
          const patch = validateSettingsPatch(body)
          this.sendJson(res, 200, await this.backend.patchSessionSettings(route.sessionId as string, patch))
          return
        }
        this.sendJson(res, 200, await this.backend.getSessionSettings(route.sessionId as string))
        return
      }
      default:
        throw new ProtocolError('not_found', 'Not found.')
    }
  }

  private optionalInteger(params: Map<string, string[]>, name: string, fallback: number, min: number, max: number): number {
    const raw = queryValue(params, name)
    if (raw === undefined) return fallback
    return parseInteger(raw, name, min, max)
  }

  private async handleSessions(params: Map<string, string[]>): Promise<{ items: unknown[]; nextCursor: string | null }> {
    const limit = this.optionalInteger(params, 'limit', 30, 1, 100)
    const workspaceIdRaw = queryValue(params, 'workspaceId')
    const workspaceId = workspaceIdRaw === undefined || workspaceIdRaw.length === 0 ? null : truncateCodePoints(workspaceIdRaw, 128)
    const statusRaw = queryValue(params, 'status')
    if (statusRaw !== undefined && !['idle', 'running', 'awaiting_action', 'error'].includes(statusRaw)) {
      throw new ProtocolError('invalid_request', '"status" is not a valid session status.')
    }
    const status = statusRaw ?? null
    const cursorRaw = queryValue(params, 'cursor')
    const filter = sha256Hex(JSON.stringify([workspaceId, status])).slice(0, 16)
    const cursor = cursorRaw === undefined ? undefined : decodeCursor(cursorRaw, filter)
    const summaries = await this.backend.listSessionSummaries()
    const sorted = [...summaries].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    const filtered = sorted.filter((item) => {
      if (workspaceId !== null && item.workspaceId !== workspaceId) return false
      if (status !== null && item.status !== status) return false
      if (cursor !== undefined) {
        if (item.updatedAt > cursor.u) return false
        if (item.updatedAt === cursor.u && item.id >= cursor.i) return false
      }
      return true
    })
    const items = filtered.slice(0, limit)
    const last = items[items.length - 1]
    const nextCursor = filtered.length > limit && last !== undefined ? encodeCursor(filter, last.updatedAt, last.id) : null
    return { items, nextCursor }
  }

  // ---------- local (loopback-only) helpers ----------

  private async handleLocal(req: IncomingMessage, res: ServerResponse, segments: string[], _params: Map<string, string[]>): Promise<void> {
    if (!this.options.localControl) throw new ProtocolError('not_found', 'Not found.')
    const hostValues = rawHeaderValues(req, 'host')
    if (!isLoopbackRequest({ remoteAddress: req.socket.remoteAddress, hostHeader: hostValues.length === 1 ? hostValues[0] : undefined })) {
      throw new ProtocolError('forbidden', 'Local helper endpoints are available only from loopback with a loopback Host header.')
    }
    // Local helpers additionally require the persisted local control secret (constant-time check).
    const tokenValues = rawHeaderValues(req, LOCAL_TOKEN_HEADER)
    if (tokenValues.length !== 1 || !this.localSecret.verify((tokenValues[0] as string).trim())) {
      throw new ProtocolError('forbidden', 'Local helper endpoints require the local control token.')
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const s = segments.slice(2)
    if (s.length === 1 && s[0] === 'pairing') {
      if (method === 'GET' || method === 'POST') {
        if (!this.pairing.allowPairing) throw new ProtocolError('forbidden', 'Pairing is disabled by the plugin configuration.')
        const code = this.pairing.generate()
        const port = this.actualPort()
        const serverName = this.backend.getServerName()
        const pairingUri = buildPairingUri({ host: this.advertiseHost, port, fingerprint: this.options.fingerprint, code, name: serverName })
        await this.writePairingInfo()
        // The response contains the one-time code and is marked no-store; it is never logged.
        this.sendJson(res, 200, {
          pairingUri, expiresAt: this.pairing.expiresAt, host: this.advertiseHost, port,
          fingerprint: this.options.fingerprint, serverName,
        })
        return
      }
      if (method === 'DELETE') {
        this.pairing.revoke()
        await this.writePairingInfo()
        this.sendEmpty(res, 204)
        return
      }
      throw new ProtocolError('method_not_allowed', 'The method is not allowed for this path.', { headers: { Allow: 'GET, POST, DELETE' } })
    }
    if (s.length === 1 && s[0] === 'devices') {
      if (method !== 'GET') throw new ProtocolError('method_not_allowed', 'The method is not allowed for this path.', { headers: { Allow: 'GET' } })
      this.sendJson(res, 200, { items: this.devices.list() })
      return
    }
    if (s.length === 2 && s[0] === 'devices') {
      if (method !== 'DELETE') throw new ProtocolError('method_not_allowed', 'The method is not allowed for this path.', { headers: { Allow: 'DELETE' } })
      const id = s[1] as string
      if (id.length < 1 || id.length > 128) throw new ProtocolError('invalid_request', 'The device id is invalid.')
      let removed
      try {
        removed = await this.devices.revokeById(id)
      } catch (error) {
        this.logger.error('relay: failed to persist device revocation: ' + errorName(error))
        throw new ProtocolError('internal', 'An internal error occurred.')
      }
      if (removed === undefined) throw new ProtocolError('not_found', 'Device not found.')
      this.closeConnectionsForDevice(id)
      this.sendEmpty(res, 204)
      return
    }
    throw new ProtocolError('not_found', 'Not found.')
  }

  private closeConnectionsForDevice(deviceId: string): void {
    for (const connection of [...this.connections]) {
      if (connection.deviceId === deviceId) connection.close(4403, 'device_revoked')
    }
  }

  private async buildServerInfo(): Promise<ServerInfo> {
    return {
      name: truncateCodePoints(this.backend.getServerName() || 'DSH Relay', 64),
      protocolVersion: 1,
      serverVersion: truncateCodePoints(this.options.serverVersion, 64),
      pairingEnabled: this.pairing.allowPairing,
      capabilities: await this.backend.getCapabilities(),
    }
  }

  // ---------- body handling ----------

  private requireJsonContentType(req: IncomingMessage): void {
    const values = rawHeaderValues(req, 'content-type')
    if (values.length !== 1) throw new ProtocolError('unsupported_media_type', 'Content-Type must be application/json.')
    const media = (values[0] as string).split(';')[0]?.trim().toLowerCase()
    if (media !== 'application/json') throw new ProtocolError('unsupported_media_type', 'Content-Type must be application/json.')
  }

  private async readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
    const lengthValues = rawHeaderValues(req, 'content-length')
    if (lengthValues.length > 1) throw new ProtocolError('invalid_request', 'Multiple Content-Length headers are not allowed.')
    if (lengthValues.length === 1) {
      const raw = (lengthValues[0] as string).trim()
      if (!/^[0-9]{1,16}$/.test(raw)) throw new ProtocolError('invalid_request', 'Content-Length is invalid.')
      const declared = Number(raw)
      if (declared > limit) throw new ProtocolError('payload_too_large', 'The request body is too large.')
    }
    const chunks: Buffer[] = []
    let total = 0
    const timer = setTimeout(() => { req.destroy() }, 10_000)
    try {
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        total += buffer.length
        if (total > limit) throw new ProtocolError('payload_too_large', 'The request body is too large.')
        chunks.push(buffer)
      }
    } catch (error) {
      if (error instanceof ProtocolError) throw error
      throw new ProtocolError('invalid_request', 'The request body could not be read.')
    } finally {
      clearTimeout(timer)
    }
    return Buffer.concat(chunks)
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    if (Buffer.byteLength('') > MAX_REST_BODY_BYTES) throw new ProtocolError('payload_too_large', 'The request body is too large.')
    const body = await this.readBody(req, MAX_REST_BODY_BYTES)
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(body) } catch { throw new ProtocolError('invalid_request', 'The request body must be valid UTF-8.') }
    if (text.length === 0) throw new ProtocolError('invalid_request', 'The request body must be a JSON object.')
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { throw new ProtocolError('invalid_request', 'The request body is not valid JSON.') }
    if (!isPlainObject(parsed)) throw new ProtocolError('invalid_request', 'The request body must be a JSON object.')
    return parsed
  }

  /** Endpoints defined without a request body accept an empty body only. */
  private async requireEmptyBody(req: IncomingMessage): Promise<void> {
    const body = await this.readBody(req, MAX_REST_BODY_BYTES)
    if (body.length > 0) throw new ProtocolError('invalid_request', 'This endpoint does not accept a request body.')
  }

  // ---------- responses ----------

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    if (res.headersSent || res.writableEnded) return
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(text)),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    })
    res.end(text)
  }

  private sendEmpty(res: ServerResponse, status: number): void {
    if (res.headersSent || res.writableEnded) return
    res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end()
  }

  private sendError(res: ServerResponse, error: unknown): void {
    if (res.headersSent || res.writableEnded) return
    let protocolError: ProtocolError
    if (error instanceof ProtocolError) protocolError = error
    else if (error instanceof BackendError) protocolError = toProtocolError(error)
    else {
      this.logger.error('relay: request failed: ' + errorName(error) + ' ' + errorMessage(error))
      protocolError = new ProtocolError('internal', 'An internal error occurred.')
    }
    const headers: Record<string, string> = { ...(protocolError.headers ?? {}) }
    if (protocolError.status === 401) headers['WWW-Authenticate'] = 'Bearer'
    if (protocolError.retryAfterSeconds !== undefined) headers['Retry-After'] = String(protocolError.retryAfterSeconds)
    if (protocolError.status === 413) headers.Connection = 'close'
    const body = { error: protocolError.toDetail() }
    this.sendJson(res, protocolError.status, body, headers)
    if (protocolError.status === 413) {
      res.once('finish', () => { try { res.destroy() } catch {} })
    }
  }

  // ---------- WebSocket upgrade ----------

  private handleUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    try {
      const url = parseRequestUrl(req.url)
      if (url.pathname !== '/v1/ws') throw new ProtocolError('not_found', 'Not found.')
      this.requireProtocolHeader(req)
      const record = this.authenticateRequest(req)
      if (this.connections.size >= this.options.maxConnections) {
        throw new ProtocolError('rate_limited', 'Too many WebSocket connections.', { retryAfterSeconds: 1 })
      }
      const wss = this.wss
      if (wss === undefined) throw new ProtocolError('internal', 'Server is not ready.')
      wss.handleUpgrade(req, socket as import('node:net').Socket, head, (ws) => { this.onWebSocket(ws, record) })
    } catch (error) {
      this.writeRawError(socket, error)
    }
  }

  private writeRawError(socket: import('node:stream').Duplex, error: unknown): void {
    let protocolError: ProtocolError
    if (error instanceof ProtocolError) protocolError = error
    else {
      this.logger.error('relay: upgrade failed: ' + errorName(error))
      protocolError = new ProtocolError('internal', 'An internal error occurred.')
    }
    const status = protocolError.status
    const body = JSON.stringify({ error: protocolError.toDetail() })
    const headers = [
      'HTTP/1.1 ' + String(status) + ' ' + (STATUS_CODES[status] ?? 'Error'),
      'Content-Type: application/json; charset=utf-8',
      'Content-Length: ' + String(Buffer.byteLength(body)),
      'Cache-Control: no-store',
      'X-Content-Type-Options: nosniff',
      'Connection: close',
    ]
    if (status === 401) headers.push('WWW-Authenticate: Bearer')
    if (protocolError.retryAfterSeconds !== undefined) headers.push('Retry-After: ' + String(protocolError.retryAfterSeconds))
    const raw = headers.join('\r\n') + '\r\n\r\n' + body
    try { socket.end(raw) } catch { try { socket.destroy() } catch {} }
  }

  private onWebSocket(ws: WebSocket, record: DeviceRecord): void {
    const transport: WsTransport = {
      send: (text: string) => { ws.send(text) },
      bufferedAmount: () => ws.bufferedAmount,
      close: (code: number, reason?: string) => {
        try { if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason) } catch {}
      },
      isOpen: () => ws.readyState === 1,
    }
    const connection = new RelayConnection({
      backend: this.backend,
      transport,
      deviceId: record.id,
      timings: this.options.timings,
      clock: this.clock,
      logger: this.logger,
      onClosed: (closed) => { this.connections.delete(closed) },
    })
    this.connections.add(connection)
    ws.on('message', (data, isBinary) => { connection.handleMessage(data, isBinary) })
    ws.on('close', () => { connection.handleTransportClosed() })
    ws.on('error', (error) => {
      this.logger.debug?.('relay: ws socket error: ' + errorName(error))
      // Oversized frames are closed by ws itself with 1009; terminating here would reset the socket.
      const message = error instanceof Error ? error.message : ''
      if (!message.includes('Max payload')) { try { ws.terminate() } catch {} }
    })
    connection.start()
  }
}
