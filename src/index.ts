import path from 'node:path'
import { Config, resolveConfig, type RelayConfig } from './config.ts'
import { DATA_OWNER, LOG_PREFIX, PLUGIN_ID, SERVER_VERSION } from './version.ts'
import { resolveDataDir, resolveServerName } from './data-dir.ts'
import { DeviceStore } from './store/device-store.ts'
import { IdempotencyStore } from './store/idempotency-store.ts'
import { PairingManager } from './pairing.ts'
import { LocalControlSecret } from './local-control.ts'
import { ensureTlsCertificate } from './tls.ts'
import { DshBackend, type DshServices } from './relay/dsh-backend.ts'
import { RelayServer } from './server/http.ts'
import { errorMessage, errorName, type LoggerLike } from './util.ts'

/** Minimal structural view of the Cordis context used by apply(); keeps the bundle free of Cordis runtime imports. */
interface PluginLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug?(...args: unknown[]): void
}

interface PluginContext {
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): void
  on(event: string, listener: (...args: any[]) => void): void
  logger(name: string): PluginLogger
  get(name: string): any
  [key: string]: any
}

export const name = PLUGIN_ID
export const inject = ['sessionController', 'sessionQuery', 'workspaceRegistry', 'modelController']
export { Config, DATA_OWNER, LOG_PREFIX }

function adaptLogger(logger: PluginLogger | undefined): LoggerLike {
  if (logger === undefined) return { info() {}, warn() {}, error() {}, debug() {} }
  const format = (args: unknown[]): string => args.map(a => typeof a === 'string' ? a : String(a)).join(' ')
  return {
    info: (message) => { try { logger.info(message) } catch {} },
    warn: (message) => { try { logger.warn(message) } catch {} },
    error: (message) => { try { logger.error(message) } catch {} },
    debug: (message) => { try { logger.debug?.(message) } catch {} },
  }
  void format
}

/**
 * Host plugin entry for DSH (DeepSeek Harness). Every external resource (HTTPS/WSS listener, WS connections,
 * hub observers, timers) is owned by the ctx.effect below and released on plugin unload/disable.
 */
export function apply(ctx: PluginContext, config: RelayConfig): void {
  const logger = adaptLogger(ctx.logger(LOG_PREFIX))
  const resolved = resolveConfig(config)
  const serverName = resolveServerName(resolved.serverName)
  const dataDir = resolveDataDir(resolved.dataDir)
  let backend: DshBackend | undefined
  let server: RelayServer | undefined

  ctx.on('agent/assistant-stream', (payload: { agent?: { id?: unknown }; frame?: unknown } | undefined) => {
    try {
      const agentId = payload?.agent?.id
      const frame = payload?.frame as { type?: unknown } | undefined
      if (typeof agentId !== 'string' || agentId.length === 0 || frame === undefined || typeof frame !== 'object') return
      backend?.handleAssistantStream(agentId, frame as never)
    } catch (error) {
      logger.warn('relay: assistant-stream listener failed: ' + errorName(error))
    }
  })

  ctx.effect(() => {
    let stopped = false
    const start = async (): Promise<void> => {
      try {
        const devices = new DeviceStore(path.join(dataDir, 'devices.json'), logger)
        await devices.init()
        const idempotency = new IdempotencyStore(path.join(dataDir, 'idempotency.json'), logger)
        await idempotency.init()
        const hostHints = resolved.advertiseHost.trim().length > 0 ? [resolved.advertiseHost.trim()] : []
        const tls = await ensureTlsCertificate(dataDir, { extraHosts: hostHints })
        if (stopped) return
        if (tls.generated && devices.size() > 0) await devices.revokeAll('tls_certificate_rotated')
        const pairing = new PairingManager({ ttlSeconds: resolved.pairingTtlSeconds, allowPairing: resolved.allowPairing })
        const localSecret = new LocalControlSecret(path.join(dataDir, 'local-control.secret'), logger)
        await localSecret.init()
        const get = (service: string): any => {
          try { return ctx.get(service) ?? ctx[service] } catch { return ctx[service] }
        }
        const services: DshServices = {
          sessionController: get('sessionController'),
          sessionQuery: get('sessionQuery') ?? undefined,
          workspaceRegistry: get('workspaceRegistry') ?? undefined,
          modelController: get('modelController') ?? undefined,
          agents: get('agents') ?? undefined,
          agentDefaultModel: get('agentDefaultModel') ?? undefined,
        }
        if (services.sessionController === undefined) throw new Error('sessionController service is unavailable')
        backend = new DshBackend({ services, dataDir, serverName, idempotency, logger })
        server = new RelayServer({
          backend, devices, pairing, localSecret,
          tls: { cert: tls.cert, key: tls.key },
          fingerprint: tls.fingerprint,
          bindHost: resolved.bindHost,
          port: resolved.port,
          serverName,
          advertiseHost: resolved.advertiseHost,
          serverVersion: SERVER_VERSION,
          dataDir,
          localControl: resolved.localControl,
          rateLimitPerMinute: resolved.rateLimitPerMinute,
          maxConnections: resolved.maxConnections,
          logger,
        })
        await server.start()
        if (stopped) { await server.stop(); return }
        const port = server.actualPort()
        logger.info('DSH Relay listening on https://' + resolved.bindHost + ':' + String(port) + ' (advertise host ' + server.advertiseHostAddress + ', protocol v1, TLS fingerprint ' + tls.fingerprint + ')')
        logger.info('Pairing info: read the local control token from ' + path.join(dataDir, 'local-control.secret') + ' and call loopback GET https://127.0.0.1:' + String(port) + '/v1/local/pairing with X-DSH-Relay-Protocol: 1 and X-DSH-Relay-Local-Token (see ' + path.join(dataDir, 'pairing.json') + '; the local token, pairing code and URI are never logged or written to pairing.json)')
      } catch (error) {
        logger.error('DSH Relay failed to start: ' + errorName(error) + ' ' + errorMessage(error))
      }
    }
    void start()
    return async () => {
      stopped = true
      const currentServer = server
      server = undefined
      if (currentServer !== undefined) {
        try { await currentServer.stop() } catch (error) { logger.warn('DSH Relay stop failed: ' + errorName(error)) }
      }
      const currentBackend = backend
      backend = undefined
      if (currentBackend !== undefined) {
        try { currentBackend.dispose() } catch {}
      }
    }
  }, 'dsh-relay: LAN HTTPS/WSS listener')
}
