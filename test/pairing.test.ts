import test from 'node:test'
import assert from 'node:assert/strict'
import { PairingManager, buildPairingUri, pairingHostFromUri } from '../src/pairing.ts'
import { SlidingWindowLimiter } from '../src/server/rate-limit.ts'
import { isLoopbackRequest } from '../src/server/http.ts'

function manager(options: { ttlSeconds?: number; allowPairing?: boolean } = {}) {
  const state = { now: 1_000_000 }
  const pairing = new PairingManager({ ttlSeconds: options.ttlSeconds ?? 120, allowPairing: options.allowPairing ?? true, clock: () => state.now })
  return { pairing, state }
}

test('pairing code is 256-bit base64url and active with TTL', () => {
  const { pairing, state } = manager()
  assert.equal(pairing.active, false)
  const code = pairing.generate()
  assert.match(code, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(pairing.active, true)
  assert.equal(pairing.expiresAt, state.now + 120_000)
  assert.equal(pairing.hasActiveCode(), true)
  // The manager never exposes the plaintext code through its status getters.
  assert.equal(JSON.stringify(pairing.expiresAt).includes(code), false)
})

test('pairing succeeds once, then the code is consumed', () => {
  const { pairing } = manager()
  const code = pairing.generate()
  assert.equal(pairing.verifyAndConsume(code), true)
  assert.equal(pairing.active, false)
  assert.equal(pairing.verifyAndConsume(code), false)
})

test('wrong code fails and five failures invalidate the active code', () => {
  const { pairing } = manager()
  const code = pairing.generate()
  const wrong = 'A'.repeat(43)
  for (let i = 0; i < 4; i += 1) assert.equal(pairing.verifyAndConsume(wrong), false)
  assert.equal(pairing.active, true)
  assert.equal(pairing.verifyAndConsume(wrong), false)
  assert.equal(pairing.active, false)
  assert.equal(pairing.verifyAndConsume(code), false)
})

test('four wrong attempts still allow the correct code', () => {
  const { pairing } = manager()
  const code = pairing.generate()
  const wrong = 'B'.repeat(43)
  for (let i = 0; i < 4; i += 1) assert.equal(pairing.verifyAndConsume(wrong), false)
  assert.equal(pairing.verifyAndConsume(code), true)
})

test('expired code is rejected; active reflects TTL', () => {
  const { pairing, state } = manager({ ttlSeconds: 60 })
  const code = pairing.generate()
  state.now += 60_000
  assert.equal(pairing.active, false)
  assert.equal(pairing.expiresAt, null)
  assert.equal(pairing.verifyAndConsume(code), false)
})

test('generating a new code invalidates the previous one and revoke clears it', () => {
  const { pairing } = manager()
  const first = pairing.generate()
  const second = pairing.generate()
  assert.notEqual(first, second)
  assert.equal(pairing.verifyAndConsume(first), false)
  assert.equal(pairing.verifyAndConsume(second), true)
  pairing.generate()
  pairing.revoke()
  assert.equal(pairing.active, false)
  assert.equal(pairing.expiresAt, null)
})

test('disabled pairing refuses generation and verification', () => {
  const { pairing } = manager({ allowPairing: false })
  assert.throws(() => pairing.generate())
  assert.equal(pairing.active, false)
  assert.equal(pairing.verifyAndConsume('A'.repeat(43)), false)
})

test('change callback fires on generate, consume, revoke and failure invalidation', () => {
  const state = { now: 5_000 }
  let changes = 0
  const pairing = new PairingManager({ ttlSeconds: 120, allowPairing: true, clock: () => state.now, onChange: () => { changes += 1 } })
  const code = pairing.generate()
  assert.equal(changes, 1)
  pairing.revoke()
  assert.equal(changes, 2)
  const second = pairing.generate()
  assert.equal(pairing.verifyAndConsume(second), true)
  assert.equal(changes, 4)
  pairing.generate()
  for (let i = 0; i < 5; i += 1) pairing.verifyAndConsume('C'.repeat(43))
  assert.equal(changes, 6)
  void code
})

test('pairing URI round-trips host, port, fingerprint, code and name', () => {
  const fp = 'a'.repeat(64)
  const uri = buildPairingUri({ host: '192.168.1.20', port: 48765, code: 'Code_123-xyz.abcd', fingerprint: fp, name: '我的 工作站' })
  assert.ok(uri.startsWith('dshrelay://pair?'))
  assert.ok(uri.includes('v=1'))
  assert.ok(uri.includes('name=' + encodeURIComponent('我的 工作站')))
  const parsed = pairingHostFromUri(uri)
  assert.deepEqual(parsed, { host: '192.168.1.20', port: 48765, fp, name: '我的 工作站' })
})

test('pairing URI omits name when absent and supports IPv6 host literals', () => {
  const uri = buildPairingUri({ host: 'fe80::1', port: 1, code: 'x'.repeat(16), fingerprint: '0'.repeat(64) })
  const parsed = pairingHostFromUri(uri)
  assert.deepEqual(parsed, { host: 'fe80::1', port: 1, fp: '0'.repeat(64) })
  assert.equal(uri.includes('name='), false)
})

test('sliding window limiter allows limit attempts then returns Retry-After seconds', () => {
  const state = { now: 0 }
  const limiter = new SlidingWindowLimiter(5, 60_000, () => state.now)
  for (let i = 0; i < 5; i += 1) assert.equal(limiter.consume('ip').allowed, true)
  const denied = limiter.consume('ip')
  assert.equal(denied.allowed, false)
  assert.ok(denied.retryAfterSeconds >= 1 && denied.retryAfterSeconds <= 60)
  assert.equal(limiter.consume('other').allowed, true)
  state.now += 60_001
  assert.equal(limiter.consume('ip').allowed, true)
})

test('DeviceStore stores only token hashes and fails closed when revocation cannot be persisted', async () => {
  const { mkdtemp, readFile, rm, mkdir, stat } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { DeviceStore } = await import('../src/store/device-store.ts')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relay-devices-'))
  try {
    const file = path.join(dir, 'devices.json')
    const store = new DeviceStore(file)
    await store.init()
    const added = await store.addDevice({ name: 'Phone', platform: 'android', appVersion: '0.1.0' })
    assert.match(added.token, /^dsr1_[A-Za-z0-9_-]{43}$/)
    assert.match(added.device.id, /^dev_[A-Za-z0-9_-]{12}$/)
    assert.equal(store.authenticate(added.token)?.id, added.device.id)
    assert.equal(store.authenticate('dsr1_' + 'A'.repeat(43)), undefined)
    assert.equal(store.authenticate('not-a-token'), undefined)
    const raw = await readFile(file, 'utf8')
    assert.equal(raw.includes(added.token), false)
    assert.equal(JSON.parse(raw).devices[0].tokenHash, (await import('../src/util.ts')).sha256Hex(added.token))
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)

    // Persisted registry reloads with the same device and hash.
    const reloaded = new DeviceStore(file)
    await reloaded.init()
    assert.equal(reloaded.authenticate(added.token)?.name, 'Phone')
    assert.equal(reloaded.size(), 1)

    // Break persistence: replace devices.json with a directory so atomic rename must fail.
    await rm(file)
    await mkdir(file)
    await assert.rejects(reloaded.revokeById(added.device.id))
    assert.equal(reloaded.authenticate(added.token)?.id, added.device.id, 'a failed revocation must keep the device active')
    assert.equal(reloaded.size(), 1)
    await assert.rejects(reloaded.revokeAll('test'))
    assert.equal(reloaded.authenticate(added.token)?.id, added.device.id, 'a failed revokeAll must restore every device')
    await rm(file, { recursive: true, force: true })
    const removed = await reloaded.revokeById(added.device.id)
    assert.equal(removed?.id, added.device.id)
    assert.equal(reloaded.authenticate(added.token), undefined)
    const final = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(final.devices.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('loopback helper guard requires loopback peer and loopback Host header', () => {
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', hostHeader: '127.0.0.1:48765' }), true)
  assert.equal(isLoopbackRequest({ remoteAddress: '::1', hostHeader: '[::1]:48765' }), true)
  assert.equal(isLoopbackRequest({ remoteAddress: '::ffff:127.0.0.1', hostHeader: 'localhost:48765' }), true)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', hostHeader: 'localhost' }), true)
  assert.equal(isLoopbackRequest({ remoteAddress: '192.168.1.50', hostHeader: '127.0.0.1:48765' }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', hostHeader: 'evil.example' }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', hostHeader: 'localhost.evil.example' }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', hostHeader: '127.0.0.1.evil.example' }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', hostHeader: undefined }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', hostHeader: '[::2]:48765' }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: undefined, hostHeader: 'localhost' }), false)
})
