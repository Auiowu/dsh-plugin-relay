import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { base64url, randomToken } from './util.ts'
import { codePointLength, truncateCodePoints } from './util.ts'

interface ActiveCode {
  salt: Buffer
  hash: Buffer
  createdAt: number
  expiresAt: number
  failures: number
}

export interface PairingManagerOptions {
  ttlSeconds: number
  allowPairing: boolean
  clock?: () => number
  onChange?: () => void
}

/**
 * One-time pairing code authority. Only a salted SHA-256 hash of the active code is kept in memory;
 * the plaintext code is returned once to the loopback caller that requested it. New codes invalidate
 * old ones; five failed attempts invalidate the code; successful pairing consumes it atomically.
 */
export class PairingManager {
  readonly ttlSeconds: number
  readonly allowPairing: boolean
  private readonly clock: () => number
  private record: ActiveCode | undefined
  private onChange: (() => void) | undefined

  constructor(options: PairingManagerOptions) {
    this.ttlSeconds = options.ttlSeconds
    this.allowPairing = options.allowPairing
    this.clock = options.clock ?? Date.now
    this.onChange = options.onChange
  }

  setOnChange(callback: (() => void) | undefined): void { this.onChange = callback }

  private hash(salt: Buffer, code: string): Buffer {
    return createHash('sha256').update(salt).update(Buffer.from(code, 'utf8')).digest()
  }

  get active(): boolean {
    return this.allowPairing && this.record !== undefined && this.record.expiresAt > this.clock()
  }

  get expiresAt(): number | null {
    return this.active ? (this.record as ActiveCode).expiresAt : null
  }

  /** Current active code hash presence only; never returns the plaintext. */
  hasActiveCode(): boolean { return this.active }

  /** Generate a new 256-bit code, invalidating any previous one. Returns the plaintext once. */
  generate(): string {
    if (!this.allowPairing) throw new Error('pairing is disabled')
    const now = this.clock()
    const code = randomToken(32)
    const salt = randomBytes(16)
    this.record = { salt, hash: this.hash(salt, code), createdAt: now, expiresAt: now + this.ttlSeconds * 1000, failures: 0 }
    this.onChange?.()
    return code
  }

  revoke(): void {
    if (this.record === undefined) return
    this.record = undefined
    this.onChange?.()
  }

  /** Constant-time verification; consumes the code on success. Never distinguishes failure reasons. */
  verifyAndConsume(code: string): boolean {
    const now = this.clock()
    const record = this.record
    if (!this.allowPairing || record === undefined || now >= record.expiresAt) {
      // Burn comparable time for absent/expired codes.
      this.hash(randomBytes(16), typeof code === 'string' ? code : '')
      if (record !== undefined && now >= record.expiresAt) {
        this.record = undefined
        this.onChange?.()
      }
      return false
    }
    const candidate = this.hash(record.salt, typeof code === 'string' ? code : '')
    const ok = candidate.length === record.hash.length && timingSafeEqual(candidate, record.hash)
    if (ok) {
      this.record = undefined
      this.onChange?.()
      return true
    }
    record.failures += 1
    if (record.failures >= 5) {
      this.record = undefined
      this.onChange?.()
    }
    return false
  }
}

export interface PairingUriInput {
  host: string
  port: number
  code: string
  fingerprint: string
  name?: string
}

/** dshrelay://pair?host=&port=&fp=&code=&v=1[&name=]. Contains the one-time code: never log it. */
export function buildPairingUri(input: PairingUriInput): string {
  const parts = [
    'host=' + encodeURIComponent(input.host),
    'port=' + String(input.port),
    'fp=' + encodeURIComponent(input.fingerprint),
    'code=' + encodeURIComponent(input.code),
    'v=1',
  ]
  if (input.name !== undefined && input.name.length > 0) parts.push('name=' + encodeURIComponent(truncateCodePoints(input.name, 64)))
  return 'dshrelay://pair?' + parts.join('&')
}

export function pairingHostFromUri(uri: string): { host: string; port: number; fp: string; name?: string } {
  const query = uri.split('?')[1] ?? ''
  const out: Record<string, string> = {}
  for (const part of query.split('&')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    out[part.slice(0, index)] = decodeURIComponent(part.slice(index + 1))
  }
  const host = out.host ?? ''
  const port = Number(out.port ?? '0')
  const fp = out.fp ?? ''
  const name = out.name !== undefined && codePointLength(out.name) > 0 ? out.name : undefined
  return name === undefined ? { host, port, fp } : { host, port, fp, name }
}

export { base64url }
