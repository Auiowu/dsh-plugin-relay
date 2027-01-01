import { createHash, randomBytes } from 'node:crypto'

export interface LoggerLike {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug?(message: string): void
}

export const NOOP_LOGGER: LoggerLike = { info() {}, warn() {}, error() {}, debug() {} }

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Serializes async sections in FIFO order. */
export class Mutex {
  private chain: Promise<void> = Promise.resolve()

  run<T>(task: () => Promise<T> | T): Promise<T> {
    const next = this.chain.then(task, task)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }
}

export function codePointLength(value: string): number {
  let count = 0
  for (const _ of value) count += 1
  return count
}

export function truncateCodePoints(value: string, max: number): string {
  if (value.length <= max) return value
  let count = 0
  let out = ''
  for (const ch of value) {
    if (count >= max) break
    out += ch
    count += 1
  }
  return out
}

export function base64url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function randomToken(bytes = 32): string {
  return base64url(randomBytes(bytes))
}

/** Timing-safe comparison of two strings (UTF-8). Returns false for length mismatch without early exit semantics beyond hashing. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest()
  const hb = createHash('sha256').update(b, 'utf8').digest()
  let diff = 0
  for (let i = 0; i < ha.length; i += 1) diff |= (ha[i] as number) ^ (hb[i] as number)
  return diff === 0 && a.length === b.length
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function errorName(error: unknown): string {
  if (error instanceof Error) return error.name + ':' + (error as { code?: unknown }).code
  return typeof error
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300)
  return String(error).slice(0, 300)
}
