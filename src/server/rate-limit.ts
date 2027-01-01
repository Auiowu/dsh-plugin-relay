/** Sliding-window rate limiter keyed by IP or device id. */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>()
  readonly limit: number
  readonly windowMs: number
  private readonly clock: () => number

  constructor(limit: number, windowMs: number, clock: () => number = Date.now) {
    this.limit = limit
    this.windowMs = windowMs
    this.clock = clock
  }

  /** Record one attempt. Denied attempts are not recorded. */
  consume(key: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = this.clock()
    const cutoff = now - this.windowMs
    let list = this.hits.get(key)
    if (list === undefined) { list = []; this.hits.set(key, list) }
    while (list.length > 0 && (list[0] as number) <= cutoff) list.shift()
    if (list.length >= this.limit) {
      const oldest = list[0] as number
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))
      return { allowed: false, retryAfterSeconds }
    }
    list.push(now)
    if (this.hits.size > 2048) {
      for (const [k, v] of this.hits) if (v.length === 0 || (v[v.length - 1] as number) <= cutoff) this.hits.delete(k)
    }
    return { allowed: true, retryAfterSeconds: 0 }
  }

  reset(key?: string): void {
    if (key === undefined) this.hits.clear()
    else this.hits.delete(key)
  }
}
