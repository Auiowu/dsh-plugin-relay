import z from '@deepseek-ai/schemastery'

/** Resolved plugin configuration accepted by apply(ctx, config). */
export interface RelayConfig {
  port: number
  bindHost: string
  serverName: string
  advertiseHost: string
  pairingTtlSeconds: number
  allowPairing: boolean
  localControl: boolean
  dataDir: string
  rateLimitPerMinute: number
  maxConnections: number
}

export const Config = z.object({
  port: z.natural().min(1).max(65535).default(48765).description('LAN listener port shared by HTTPS and WSS.'),
  bindHost: z.string().default('0.0.0.0').description('IPv4/IPv6 literal of the interface to bind (0.0.0.0 = all interfaces).'),
  serverName: z.string().default('').description('Display name sent to paired devices; defaults to the computer hostname.'),
  advertiseHost: z.string().default('').description('IP literal placed in pairing URIs; when empty, the default-route LAN IPv4 is probed and virtual adapters are skipped (fallback 127.0.0.1).'),
  pairingTtlSeconds: z.natural().min(60).max(300).default(120).description('Lifetime of a one-time pairing code in seconds (60-300).'),
  allowPairing: z.boolean().default(true).description('Whether loopback users may generate pairing codes.'),
  localControl: z.boolean().default(true).description('Enable loopback-only pairing and device management helpers under /v1/local/.'),
  dataDir: z.string().default('').description('Plugin data directory; defaults to $DSH_HOME/data/dsh-plugin-relay.'),
  rateLimitPerMinute: z.natural().min(10).max(100000).default(300).description('Authenticated REST requests allowed per device per minute.'),
  maxConnections: z.natural().min(1).max(1024).default(64).description('Maximum concurrent WebSocket connections.'),
})

export function resolveConfig(input: Partial<RelayConfig> | undefined): RelayConfig {
  const c = Config(input ?? {}) as RelayConfig
  return c
}
