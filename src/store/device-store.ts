import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { TOKEN_RE, type DeviceInfo, type PairDevice } from '../protocol.ts'
import { Mutex, base64url, randomToken, safeEqual, sha256Hex, type LoggerLike } from '../util.ts'

export interface DeviceRecord extends DeviceInfo {
  tokenHash: string
  appVersion?: string
}

interface DeviceFile {
  version: 1
  devices: DeviceRecord[]
}

/** Persistent device registry. Only SHA-256 hashes of tokens are stored, never the token itself. */
export class DeviceStore {
  private readonly file: string
  private readonly logger: LoggerLike
  private readonly clock: () => number
  private readonly mute = new Mutex()
  private readonly byHash = new Map<string, DeviceRecord>()
  private readonly byId = new Map<string, DeviceRecord>()

  constructor(file: string, logger: LoggerLike = { info() {}, warn() {}, error() {} }, clock: () => number = Date.now) {
    this.file = file
    this.logger = logger
    this.clock = clock
  }

  async init(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { throw new Error('devices.json is corrupt; refusing to start with a damaged device registry') }
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as DeviceFile).devices)) {
      throw new Error('devices.json has an unexpected shape')
    }
    for (const item of (parsed as DeviceFile).devices) {
      if (
        typeof item?.id !== 'string' || typeof item.name !== 'string' || typeof item.platform !== 'string' ||
        typeof item.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(item.tokenHash) || typeof item.createdAt !== 'number'
      ) continue
      const record: DeviceRecord = {
        id: item.id.slice(0, 128), name: item.name.slice(0, 64), platform: item.platform.slice(0, 32),
        tokenHash: item.tokenHash, createdAt: item.createdAt,
      }
      if (typeof item.appVersion === 'string') record.appVersion = item.appVersion.slice(0, 32)
      this.byHash.set(record.tokenHash, record)
      this.byId.set(record.id, record)
    }
  }

  private async persist(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const data: DeviceFile = { version: 1, devices: [...this.byId.values()] }
    const tmp = this.file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try { await chmod(tmp, 0o600) } catch {}
    await rename(tmp, this.file)
    try { await chmod(this.file, 0o600) } catch {}
  }

  size(): number { return this.byId.size }

  list(): DeviceInfo[] {
    return [...this.byId.values()].map(record => this.info(record))
  }

  info(record: DeviceRecord): DeviceInfo {
    return { id: record.id, name: record.name, platform: record.platform, createdAt: record.createdAt }
  }

  get(id: string): DeviceRecord | undefined {
    return this.byId.get(id)
  }

  /** Authenticate a bearer token. Only the hash is compared, and only to the stored hash. */
  authenticate(token: string): DeviceRecord | undefined {
    if (!TOKEN_RE.test(token)) return undefined
    const hash = sha256Hex(token)
    const record = this.byHash.get(hash)
    if (record === undefined) return undefined
    return safeEqual(hash, record.tokenHash) ? record : undefined
  }

  async addDevice(input: PairDevice): Promise<{ device: DeviceInfo; token: string; record: DeviceRecord }> {
    return this.mute.run(async () => {
      let id: string
      do { id = 'dev_' + base64url(randomBytes(9)) } while (this.byId.has(id))
      const token = 'dsr1_' + randomToken(32)
      const tokenHash = sha256Hex(token)
      const record: DeviceRecord = { id, name: input.name, platform: input.platform, tokenHash, createdAt: this.clock() }
      if (input.appVersion !== undefined) record.appVersion = input.appVersion
      this.byId.set(id, record)
      this.byHash.set(tokenHash, record)
      try {
        await this.persist()
      } catch (error) {
        this.byId.delete(id)
        this.byHash.delete(tokenHash)
        throw error
      }
      this.logger.info(`device paired: ${id} (${input.platform})`)
      return { device: this.info(record), token, record }
    })
  }

  async revokeById(id: string): Promise<DeviceRecord | undefined> {
    return this.mute.run(async () => {
      const record = this.byId.get(id)
      if (record === undefined) return undefined
      this.byId.delete(id)
      this.byHash.delete(record.tokenHash)
      try {
        await this.persist()
      } catch (error) {
        // Fail closed: the revocation must be durable before anyone is told it succeeded.
        this.byId.set(id, record)
        this.byHash.set(record.tokenHash, record)
        this.logger.error('failed to persist device revocation: ' + (error as Error).name)
        throw error
      }
      this.logger.info(`device revoked: ${id}`)
      return record
    })
  }

  async revokeByToken(token: string): Promise<DeviceRecord | undefined> {
    const record = this.authenticate(token)
    if (record === undefined) return undefined
    return this.revokeById(record.id)
  }

  async revokeAll(reason: string): Promise<number> {
    return this.mute.run(async () => {
      const count = this.byId.size
      if (count === 0) return 0
      const snapshot = [...this.byId.values()]
      this.byId.clear()
      this.byHash.clear()
      try {
        await this.persist()
      } catch (error) {
        for (const record of snapshot) {
          this.byId.set(record.id, record)
          this.byHash.set(record.tokenHash, record)
        }
        this.logger.error('failed to persist device revocation: ' + (error as Error).name)
        throw error
      }
      this.logger.info(`all devices revoked (${reason}, count=${count})`)
      return count
    })
  }
}
