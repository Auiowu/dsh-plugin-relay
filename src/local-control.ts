import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { base64url, type LoggerLike } from './util.ts'

export const LOCAL_TOKEN_HEADER = 'X-DSH-Relay-Local-Token'
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/

/**
 * Local control secret protecting the loopback-only /v1/local/* helpers.
 * Generated once with 256 bits of CSPRNG entropy and persisted under the plugin data directory
 * (mode 0600 where the platform supports it; the default data directory lives under the user profile).
 * The secret is never logged, never returned by any endpoint and never written to pairing.json.
 */
export class LocalControlSecret {
  readonly file: string
  private readonly logger: LoggerLike
  private value = ''

  constructor(file: string, logger: LoggerLike = { info() {}, warn() {}, error() {} }) {
    this.file = file
    this.logger = logger
  }

  async init(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    try {
      const raw = (await readFile(this.file, 'utf8')).trim()
      if (SECRET_RE.test(raw)) { this.value = raw; return }
      this.logger.warn('relay: local-control.secret is malformed; generating a new local control secret')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const secret = base64url(randomBytes(32))
    const tmp = this.file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
    await writeFile(tmp, secret + '\n', { encoding: 'utf8', mode: 0o600 })
    try { await chmod(tmp, 0o600) } catch {}
    await rename(tmp, this.file)
    try { await chmod(this.file, 0o600) } catch {}
    this.value = secret
  }

  get secret(): string {
    if (this.value.length === 0) throw new Error('local control secret is not initialised')
    return this.value
  }

  /** Constant-time comparison of a presented local token against the persisted secret. */
  verify(candidate: string | undefined): boolean {
    if (this.value.length === 0 || typeof candidate !== 'string' || candidate.length !== this.value.length) return false
    const a = Buffer.from(candidate, 'utf8')
    const b = Buffer.from(this.value, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }
}
