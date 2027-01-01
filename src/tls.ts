import { createPrivateKey, createHash, X509Certificate } from 'node:crypto'
import dgram from 'node:dgram'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import selfsigned from 'selfsigned'

export interface TlsMaterial {
  cert: string
  key: string
  fingerprint: string
  generated: boolean
  notAfter: number
  altNames: string[]
}

export const TLS_FILES = { cert: 'cert.pem', key: 'key.pem' } as const

export function certificateFingerprint(certPem: string): string {
  const x509 = new X509Certificate(certPem)
  return createHash('sha256').update(x509.raw).digest('hex')
}

/** Virtual / tunnel / container adapters that must never be advertised as the LAN address. */
const VIRTUAL_INTERFACE_NAME = /(vethernet|hyper-v|wsl|vmware|vmnet|virtualbox|vbox|host[- ]?only|docker|br-|virbr|tap\d|tap[- ]|\btap\b|tun\d|\btun\b|tailscale|zerotier|loopback|bluetooth|蓝牙|wireguard|^wg\d|utun|ipsec|teredo|isatap|tunnel|npcap|wintun)/i
/** Windows duplicate adapter names like "Ethernet 2" / "以太网 5" are often virtual host-only NICs. */
const NUMBERED_INTERFACE_NAME = /\s+\d+$/

export function isVirtualInterfaceName(name: string): boolean {
  return VIRTUAL_INTERFACE_NAME.test(name.trim())
}

/** An IPv4 address usable in a pairing URI (not loopback, link-local or unspecified). */
export function isUsableAdvertiseAddress(ip: string): boolean {
  if (net.isIPv4(ip) === false) return false
  if (ip.startsWith('127.') || ip === '0.0.0.0' || ip.startsWith('169.254.')) return false
  return true
}

/** Detected non-internal IPv4 addresses, private LAN ranges first. Used for certificate SANs (all addresses). */
export function localIPv4Addresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
  const found: string[] = []
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) found.push(entry.address)
    }
  }
  const rank = (ip: string): number => {
    if (ip.startsWith('192.168.')) return 0
    if (ip.startsWith('10.')) return 1
    if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(ip)) return 2
    if (ip.startsWith('169.254.')) return 5
    return 3
  }
  return [...new Set(found)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}

function normalizeHostLiteral(value: string | undefined): string | undefined {
  const clean = (value ?? '').trim().replace(/^\[|\]$/g, '')
  if (clean.length === 0) return undefined
  return net.isIP(clean) !== 0 ? clean : undefined
}

/**
 * Offline / probe-failure fallback: physical-looking non-internal IPv4 candidates, excluding virtual or tunnel
 * adapters by interface name and link-local addresses. Numbered duplicate adapter names ("以太网 5", "Ethernet 2")
 * are ranked last because on Windows they are commonly VirtualBox/Hyper-V host-only NICs.
 */
function fallbackIPv4Candidates(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>): { ip: string; name: string }[] {
  const found: { ip: string; name: string }[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    if (isVirtualInterfaceName(name)) continue
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (!isUsableAdvertiseAddress(entry.address)) continue
      found.push({ ip: entry.address, name })
    }
  }
  const seen = new Set<string>()
  const unique = found.filter((item) => { if (seen.has(item.ip)) return false; seen.add(item.ip); return true })
  const privateRank = (ip: string): number => {
    if (ip.startsWith('192.168.')) return 0
    if (ip.startsWith('10.')) return 1
    if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(ip)) return 2
    return 3
  }
  return unique.sort((a, b) => {
    const numbered = (NUMBERED_INTERFACE_NAME.test(a.name) ? 1 : 0) - (NUMBERED_INTERFACE_NAME.test(b.name) ? 1 : 0)
    return numbered || privateRank(a.ip) - privateRank(b.ip) || a.ip.localeCompare(b.ip)
  })
}

/**
 * Pick the IP literal to advertise in pairing URIs.
 * Priority: explicit configured literal > default-route address detected by UDP connect > filtered fallback.
 */
export function pickAdvertiseHost(configured: string | undefined, interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(), detected?: string): string {
  const explicit = normalizeHostLiteral(configured)
  if (explicit !== undefined) return explicit
  if (detected !== undefined) {
    const clean = normalizeHostLiteral(detected)
    if (clean !== undefined && net.isIPv4(clean) && isUsableAdvertiseAddress(clean) && localIPv4Addresses(interfaces).includes(clean)) return clean
  }
  return fallbackIPv4Candidates(interfaces)[0]?.ip ?? '127.0.0.1'
}

export interface UdpRouteProbeTarget {
  address: string
  port: number
}

/** Public resolvers used only with UDP connect() (which selects a route locally without sending packets). */
const DEFAULT_ROUTE_PROBE_TARGETS: readonly UdpRouteProbeTarget[] = [
  { address: '1.1.1.1', port: 53 },
  { address: '8.8.8.8', port: 53 },
]

function probeRouteLocalAddress(target: UdpRouteProbeTarget, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    let socket: dgram.Socket | undefined
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      try { socket?.close() } catch {}
      resolve(value)
    }
    timer = setTimeout(() => finish(undefined), timeoutMs)
    try {
      socket = dgram.createSocket('udp4')
      socket.once('error', () => finish(undefined))
      socket.connect(target.port, target.address, () => {
        try {
          const local = socket?.address().address
          finish(local !== undefined && isUsableAdvertiseAddress(local) ? local : undefined)
        } catch { finish(undefined) }
      })
    } catch { finish(undefined) }
  })
}

/**
 * Ask the OS which local IPv4 address would be used for an outbound route. dgram connect() performs no I/O;
 * each target has a short timeout so startup never blocks on an unreachable network.
 */
export async function detectDefaultRouteIPv4(targets: readonly UdpRouteProbeTarget[] = DEFAULT_ROUTE_PROBE_TARGETS, timeoutMs = 300): Promise<string | undefined> {
  for (const target of targets) {
    const address = await probeRouteLocalAddress(target, timeoutMs)
    if (address !== undefined) return address
  }
  return undefined
}

export interface ResolveAdvertiseHostOptions {
  /** Injected default-route probe (tests use a fake; production uses detectDefaultRouteIPv4). */
  probe?: () => Promise<string | undefined>
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>
}

/**
 * Resolve the address placed into pairing URIs: explicit advertiseHost config wins; otherwise probe the default
 * route; if that fails, fall back to filtered physical-looking interfaces; last resort 127.0.0.1. Never throws.
 */
export async function resolveAdvertiseHost(configured: string | undefined, options: ResolveAdvertiseHostOptions = {}): Promise<string> {
  const explicit = normalizeHostLiteral(configured)
  if (explicit !== undefined) return explicit
  const interfaces = options.interfaces ?? os.networkInterfaces()
  let detected: string | undefined
  try {
    detected = await (options.probe ?? (() => detectDefaultRouteIPv4()))()
  } catch {
    detected = undefined
  }
  return pickAdvertiseHost(configured, interfaces, detected)
}

export function buildAltNames(extraHosts: string[] = [], interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): { dns: string[]; ips: string[] } {
  const dns = new Set<string>(['localhost'])
  const hostname = os.hostname().trim()
  if (/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(hostname)) dns.add(hostname)
  const ips = new Set<string>(['127.0.0.1', '::1'])
  for (const ip of localIPv4Addresses(interfaces)) ips.add(ip)
  for (const host of extraHosts) {
    const clean = host.trim().replace(/^\[|\]$/g, '')
    if (net.isIP(clean) !== 0) ips.add(clean)
    else if (/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(clean)) dns.add(clean)
  }
  return { dns: [...dns], ips: [...ips] }
}

type AltNameEntry = { type: 2; value: string } | { type: 7; ip: string }

function altNameList(alt: { dns: string[]; ips: string[] }): AltNameEntry[] {
  return [
    ...alt.dns.map((value): AltNameEntry => ({ type: 2, value })),
    ...alt.ips.map((ip): AltNameEntry => ({ type: 7, ip })),
  ]
}

async function writeAtomic(file: string, content: string, mode: number): Promise<void> {
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
  await writeFile(tmp, content, { encoding: 'utf8', mode })
  try { await chmod(tmp, mode) } catch {}
  await rename(tmp, file)
  try { await chmod(file, mode) } catch {}
}

async function loadExisting(certFile: string, keyFile: string, now: number): Promise<TlsMaterial | undefined> {
  let cert: string
  let key: string
  try {
    cert = await readFile(certFile, 'utf8')
    key = await readFile(keyFile, 'utf8')
  } catch { return undefined }
  try {
    const x509 = new X509Certificate(cert)
    const privateKey = createPrivateKey(key)
    if (!x509.checkPrivateKey(privateKey)) return undefined
    const notAfter = Date.parse(x509.validTo)
    if (!Number.isFinite(notAfter) || notAfter < now + 24 * 60 * 60 * 1000) return undefined
    const fingerprint = createHash('sha256').update(x509.raw).digest('hex')
    const subjectAltName = x509.subjectAltName ?? ''
    const altNames = subjectAltName.split(',').map((part) => part.trim().replace(/^(DNS|IP Address):/, '')).filter(Boolean)
    return { cert, key, fingerprint, generated: false, notAfter, altNames }
  } catch {
    return undefined
  }
}

/**
 * Load the persisted self-signed certificate/key pair, or generate and persist a new one.
 * generated=true means the fingerprint changed: the caller must revoke every paired device.
 */
export async function ensureTlsCertificate(dataDir: string, options: { extraHosts?: string[]; now?: number; days?: number; interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]> } = {}): Promise<TlsMaterial> {
  const now = options.now ?? Date.now()
  const dir = path.join(dataDir, 'tls')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const certFile = path.join(dir, TLS_FILES.cert)
  const keyFile = path.join(dir, TLS_FILES.key)
  const existing = await loadExisting(certFile, keyFile, now)
  if (existing !== undefined) return existing

  const alt = buildAltNames(options.extraHosts ?? [], options.interfaces)
  const days = options.days ?? 3650
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'DSH Relay' }],
    {
      keyType: 'ec',
      curve: 'P-256',
      algorithm: 'sha256',
      notBeforeDate: new Date(now - 5 * 60 * 1000),
      notAfterDate: new Date(now + days * 24 * 60 * 60 * 1000),
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: altNameList(alt) },
      ],
    },
  ) as { private: string; cert: string }
  if (typeof pems.cert !== 'string' || typeof pems.private !== 'string') throw new Error('TLS certificate generation returned no material')
  const x509 = new X509Certificate(pems.cert)
  const privateKey = createPrivateKey(pems.private)
  if (!x509.checkPrivateKey(privateKey)) throw new Error('Generated TLS certificate does not match its key')
  const fingerprint = createHash('sha256').update(x509.raw).digest('hex')
  await writeAtomic(keyFile, pems.private, 0o600)
  await writeAtomic(certFile, pems.cert, 0o644)
  return {
    cert: pems.cert,
    key: pems.private,
    fingerprint,
    generated: true,
    notAfter: Date.parse(x509.validTo),
    altNames: [...alt.dns, ...alt.ips],
  }
}
