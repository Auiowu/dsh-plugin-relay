import { createPrivateKey, createHash, X509Certificate } from 'node:crypto'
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

/** Detected non-internal IPv4 addresses, private LAN ranges first. */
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

/** Pick the IP literal to advertise in pairing URIs. */
export function pickAdvertiseHost(configured: string | undefined, interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string {
  const value = (configured ?? '').trim().replace(/^\[|\]$/g, '')
  if (value.length > 0 && net.isIP(value) !== 0) return value
  return localIPv4Addresses(interfaces)[0] ?? '127.0.0.1'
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
