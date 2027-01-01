import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BackendError } from '../src/errors.ts'
import { LocalControlSecret, LOCAL_TOKEN_HEADER } from '../src/local-control.ts'
import { isLoopbackRequest } from '../src/server/http.ts'
import { loadContract } from './contract.ts'
import {
  FakeBackend, defaultOptions, httpsRequest, pairClient, startTestServer,
  type FakeSessionOptions, type HttpResult, type TestServer, type TestServerOptions,
} from './helpers.ts'
import type { SessionEvent } from '../src/protocol.ts'

const contract = await loadContract()

function event(seq: number, type: SessionEvent['type'], ts: number, extra: Record<string, unknown>): SessionEvent {
  return { seq, type, ts, ...extra } as SessionEvent
}

function seedSessions(): FakeSessionOptions[] {
  const events: SessionEvent[] = [
    event(1, 'message', 2_100, { messageId: 'msg_u1', role: 'user', content: 'please check the README', status: 'complete', clientMessageId: 'c-12345678', turnId: 'turn_1' }),
    event(2, 'turn', 2_200, { turnId: 'turn_1', status: 'started' }),
    event(3, 'tool', 2_300, { toolId: 'tool_1', name: 'read_file', title: 'read_file', status: 'started', turnId: 'turn_1' }),
    event(4, 'tool', 2_400, { toolId: 'tool_1', name: 'read_file', title: 'read_file', status: 'completed', turnId: 'turn_1', summary: 'Completed' }),
    event(5, 'session', 2_500, { status: 'running', lastMessagePreview: 'checking' }),
  ]
  return [
    {
      summary: { id: 'ses_01', title: 'Alpha', workspaceId: 'ws_personal', workspaceName: 'Personal', status: 'running', createdAt: 1_000, updatedAt: 3_000, lastMessagePreview: 'checking' },
      settings: { modelId: 'model-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null }, events,
    },
    {
      summary: { id: 'ses_02', title: 'Beta', workspaceId: 'ws_work', workspaceName: 'Work', status: 'idle', createdAt: 1_000, updatedAt: 2_000 },
      settings: { modelId: 'model-beta', reasoning: null, teamEnabled: false, teamMaxParallel: null }, events: [],
    },
    {
      summary: { id: 'ses_03', title: 'Gamma', workspaceId: null, workspaceName: null, status: 'awaiting_action', createdAt: 900, updatedAt: 1_000 },
      settings: { modelId: 'model-alpha', reasoning: 'low', teamEnabled: false, teamMaxParallel: null }, events: [],
    },
  ]
}

async function withServer(options: TestServerOptions, fn: (server: TestServer) => Promise<void>): Promise<void> {
  const server = await startTestServer(options)
  try { await fn(server) } finally { await server.cleanup() }
}

function localReq(server: TestServer, method: string, requestPath: string, headers: Record<string, string> = {}) {
  return httpsRequest(server.port, method, requestPath, { headers: { 'X-DSH-Relay-Local-Token': server.localSecret.secret, ...headers } })
}

function assertValid(kind: 'rest' | 'ws', def: string, value: unknown): void {
  assert.ok(contract !== undefined, 'protocol/ schemas must be available for contract tests')
  const errors = contract.validate(kind, def, value)
  assert.deepEqual(errors, [], def + ' schema errors')
}

function assertError(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, result.text)
  assert.equal(result.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(result.json?.error?.code, code)
  assert.equal(typeof result.json?.error?.message, 'string')
  assert.ok(result.json.error.message.length > 0)
  assert.equal(Object.keys(result.json).length, 1)
  if (contract) assertValid('rest', 'ErrorResponse', result.json)
}

test('REST contract fixtures load from protocol/', () => {
  assert.ok(contract, 'protocol/schema/v1 must be present (rebased on main)')
  assert.ok(contract.hasFixture('info.json'))
  assert.ok(contract.hasFixture('snapshot.json'))
})

test('info is unauthenticated, version-gated and exposes only ServerInfo', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const missing = await httpsRequest(server.port, 'GET', '/v1/info', { protocolHeader: null })
    assertError(missing, 426, 'version_unsupported')
    assert.deepEqual(missing.json.error.details, { supported: [1] })

    const wrong = await httpsRequest(server.port, 'GET', '/v1/info', { protocolHeader: '2' })
    assertError(wrong, 426, 'version_unsupported')

    const duplicate = await httpsRequest(server.port, 'GET', '/v1/info', {
      rawHeaders: ['Host', '127.0.0.1:' + server.port, 'X-DSH-Relay-Protocol', '1', 'X-DSH-Relay-Protocol', '1'],
    })
    assertError(duplicate, 426, 'version_unsupported')

    const outside = await httpsRequest(server.port, 'GET', '/not-v1', { protocolHeader: null })
    assertError(outside, 404, 'not_found')

    const info = await httpsRequest(server.port, 'GET', '/v1/info')
    assert.equal(info.status, 200)
    assert.equal(info.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(info.headers['cache-control'], 'no-store')
    assert.deepEqual(Object.keys(info.json).sort(), ['capabilities', 'name', 'pairingEnabled', 'protocolVersion', 'serverVersion'])
    assert.deepEqual(info.json.capabilities, { models: true, reasoning: true, team: false, teamParallelLimit: false })
    assert.equal(info.json.pairingEnabled, true)
    assert.equal(info.json.protocolVersion, 1)
    assert.equal(info.json.name, 'Test Relay')
    assert.equal(info.json.serverVersion, '0.1.0')
    assertValid('rest', 'InfoResponse', info.json)
    assert.equal(info.text.includes('ses_01'), false)
    assert.equal(info.text.includes('ws_personal'), false)
  })
})

test('protected endpoints authenticate before routing and report 405 with Allow', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token }

    const unauth = await httpsRequest(server.port, 'GET', '/v1/me')
    assertError(unauth, 401, 'unauthorized')
    assert.equal(unauth.headers['www-authenticate'], 'Bearer')

    const basic = await httpsRequest(server.port, 'GET', '/v1/me', { headers: { Authorization: 'Basic abc' } })
    assertError(basic, 401, 'unauthorized')
    const short = await httpsRequest(server.port, 'GET', '/v1/me', { headers: { Authorization: 'Bearer dsr1_short' } })
    assertError(short, 401, 'unauthorized')
    const duplicateAuth = await httpsRequest(server.port, 'GET', '/v1/me', {
      rawHeaders: ['Host', '127.0.0.1:' + server.port, 'X-DSH-Relay-Protocol', '1', 'Authorization', 'Bearer ' + token, 'Authorization', 'Bearer ' + token],
    })
    assertError(duplicateAuth, 401, 'unauthorized')

    const unknownUnauth = await httpsRequest(server.port, 'GET', '/v1/does-not-exist')
    assertError(unknownUnauth, 401, 'unauthorized')
    const unknown = await httpsRequest(server.port, 'GET', '/v1/does-not-exist', { headers: auth })
    assertError(unknown, 404, 'not_found')

    // Query-string tokens are never accepted for REST authentication.
    const queryToken = await httpsRequest(server.port, 'GET', '/v1/me?token=' + encodeURIComponent(token))
    assertError(queryToken, 401, 'unauthorized')

    const wrongInfo = await httpsRequest(server.port, 'POST', '/v1/info', { headers: auth })
    assertError(wrongInfo, 405, 'method_not_allowed')
    assert.equal(wrongInfo.headers.allow, 'GET')
    const wrongInfoUnauth = await httpsRequest(server.port, 'POST', '/v1/info')
    assertError(wrongInfoUnauth, 401, 'unauthorized')
    const wrongSessions = await httpsRequest(server.port, 'DELETE', '/v1/sessions', { headers: auth })
    assertError(wrongSessions, 405, 'method_not_allowed')
    assert.equal(wrongSessions.headers.allow, 'GET')
    const wrongSettings = await httpsRequest(server.port, 'PUT', '/v1/sessions/ses_01/settings', { headers: auth })
    assertError(wrongSettings, 405, 'method_not_allowed')
    assert.equal(wrongSettings.headers.allow, 'GET, PATCH')
    const wrongEvents = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_01/events', { headers: auth })
    assertError(wrongEvents, 405, 'method_not_allowed')

    const me = await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth })
    assert.equal(me.status, 200)
    assertValid('rest', 'MeResponse', me.json)
    assert.equal(me.json.device.name, 'Test Phone')
    assert.equal(me.json.device.platform, 'android')
    assert.equal(me.text.includes('tokenHash'), false)
  })
})

test('pairing flow issues a device token once and consumes the code; local helpers manage devices', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const local = await localReq(server, 'GET', '/v1/local/pairing')
    assert.equal(local.status, 200, local.text)
    assert.equal(local.headers['cache-control'], 'no-store')
    assert.ok(local.json.pairingUri.startsWith('dshrelay://pair?'))
    const { pairingHostFromUri } = await import('../src/pairing.ts')
    const parsed = pairingHostFromUri(local.json.pairingUri)
    assert.equal(parsed.host, '127.0.0.1')
    assert.equal(parsed.port, server.port)
    assert.equal(parsed.fp, server.fingerprint)
    assert.equal(parsed.name, 'Test Relay')
    const code = /[?&]code=([^&]+)/.exec(local.json.pairingUri)![1]!
    assert.match(code, /^[A-Za-z0-9_-]{43}$/)

    const info = await httpsRequest(server.port, 'GET', '/v1/info')
    assert.equal(info.json.pairingEnabled, true)

    const wrong = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'A'.repeat(43), device: { name: 'X', platform: 'android' } }),
    })
    assertError(wrong, 403, 'pairing_failed')

    const pair = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, device: { name: 'Test Phone', platform: 'android', appVersion: '0.1.0', unknownField: true }, unknownTopLevel: 1 }),
    })
    assert.equal(pair.status, 200, pair.text)
    assertValid('rest', 'PairResponse', pair.json)
    assert.match(pair.json.token, /^dsr1_[A-Za-z0-9_-]{43}$/)
    assert.equal(pair.json.device.name, 'Test Phone')
    assert.equal(pair.json.server.name, 'Test Relay')
    const token = pair.json.token as string

    // Reusing the consumed code yields the exact same failure body as a wrong code.
    const reused = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, device: { name: 'Other', platform: 'android' } }),
    })
    assertError(reused, 403, 'pairing_failed')
    assert.deepEqual(reused.json, wrong.json)

    // Every loopback pairing request rotates the single active code.
    const first = await localReq(server, 'GET', '/v1/local/pairing')
    assert.equal(first.status, 200, first.text + ' | logs: ' + server.logger.text())
    const firstCode = /[?&]code=([^&]+)/.exec(first.json.pairingUri)![1]!
    const second = await localReq(server, 'GET', '/v1/local/pairing')
    const secondCode = /[?&]code=([^&]+)/.exec(second.json.pairingUri)![1]!
    assert.notEqual(firstCode, secondCode)
    const stale = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: firstCode, device: { name: 'Stale', platform: 'android' } }),
    })
    assertError(stale, 403, 'pairing_failed')
    const fresh = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: secondCode, device: { name: 'Second Phone', platform: 'ios' } }),
    })
    assert.equal(fresh.status, 200, fresh.text)

    const auth = { Authorization: 'Bearer ' + token }
    const devices = await localReq(server, 'GET', '/v1/local/devices')
    assert.equal(devices.status, 200)
    assert.equal(devices.json.items.length, 2)
    assert.equal(JSON.stringify(devices.json).includes('tokenHash'), false)
    assert.equal(JSON.stringify(devices.json).includes(token), false)

    // Local helper Host header must be a loopback name.
    const badHost = await localReq(server, 'GET', '/v1/local/devices', { Host: 'evil.example' })
    assertError(badHost, 403, 'forbidden')
    const localhostHost = await localReq(server, 'GET', '/v1/local/devices', { Host: 'localhost:' + server.port })
    assert.equal(localhostHost.status, 200)
    const noVersion = await httpsRequest(server.port, 'GET', '/v1/local/devices', { protocolHeader: null, headers: { 'X-DSH-Relay-Local-Token': server.localSecret.secret } })
    assertError(noVersion, 426, 'version_unsupported')

    const firstDeviceId = pair.json.device.id as string
    const revoke = await localReq(server, 'DELETE', '/v1/local/devices/' + firstDeviceId)
    assert.equal(revoke.status, 204)
    assert.equal(revoke.text, '')
    const afterRevoke = await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth })
    assertError(afterRevoke, 401, 'unauthorized')
    const revokeMissing = await localReq(server, 'DELETE', '/v1/local/devices/dev_missing')
    assertError(revokeMissing, 404, 'not_found')

    const deviceId = fresh.json.device.id as string
    assert.equal(server.devices.get(deviceId) !== undefined, true)

    // unpair revokes the current device and returns 204 with no body.
    const auth2 = { Authorization: 'Bearer ' + (fresh.json.token as string) }
    const unpair = await httpsRequest(server.port, 'POST', '/v1/unpair', { headers: auth2 })
    assert.equal(unpair.status, 204)
    assert.equal(unpair.text, '')
    const afterUnpair = await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth2 })
    assertError(afterUnpair, 401, 'unauthorized')
    const again = await httpsRequest(server.port, 'POST', '/v1/unpair', { headers: auth2 })
    assertError(again, 401, 'unauthorized')
    const unpairBody = await httpsRequest(server.port, 'POST', '/v1/unpair', { headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}' })
    assertError(unpairBody, 401, 'unauthorized') // auth was already revoked; test on a fresh token below

    server.clock.now += 61_000
    const third = await localReq(server, 'GET', '/v1/local/pairing')
    const thirdCode = /[?&]code=([^&]+)/.exec(third.json.pairingUri)![1]!
    const pair3 = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: thirdCode, device: { name: 'Third', platform: 'android' } }),
    })
    assert.equal(pair3.status, 200, pair3.text)
    const bodyOnUnpair = await httpsRequest(server.port, 'POST', '/v1/unpair', { headers: { Authorization: 'Bearer ' + pair3.json.token, 'Content-Type': 'application/json' }, body: '{}' })
    assertError(bodyOnUnpair, 400, 'invalid_request')

    const del = await localReq(server, 'DELETE', '/v1/local/pairing')
    assert.equal(del.status, 204)
    const rotateAfterDelete = await localReq(server, 'GET', '/v1/local/pairing')
    assert.equal(rotateAfterDelete.status, 200)
  })
})

test('pairing enforces schema, IP rate limit, failure invalidation and TTL with identical failure bodies', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    // Schema-invalid bodies are 400 and do not consume the IP rate limit.
    for (let i = 0; i < 6; i += 1) {
      const invalid = await httpsRequest(server.port, 'POST', '/v1/pair', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'short', device: { name: 'X', platform: 'android' } }),
      })
      assertError(invalid, 400, 'invalid_request')
    }
    const local = await localReq(server, 'GET', '/v1/local/pairing')
    const code = /[?&]code=([^&]+)/.exec(local.json.pairingUri)![1]!
    let failureBody: unknown
    for (let i = 0; i < 5; i += 1) {
      const res = await httpsRequest(server.port, 'POST', '/v1/pair', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'B'.repeat(43), device: { name: 'X', platform: 'android' } }),
      })
      assertError(res, 403, 'pairing_failed')
      failureBody ??= res.json
      assert.deepEqual(res.json, failureBody)
    }
    // Sixth attempt from the same IP is rate limited and does not consume the code.
    const limited = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, device: { name: 'X', platform: 'android' } }),
    })
    assertError(limited, 429, 'rate_limited')
    assert.ok(Number(limited.headers['retry-after']) >= 1)
    assert.equal(limited.json.error.details.retryAfterSeconds, Number(limited.headers['retry-after']))

    server.clock.now += 61_000
    // The 5 failures invalidated the code, so the previously valid code now fails.
    const invalidated = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, device: { name: 'X', platform: 'android' } }),
    })
    assertError(invalidated, 403, 'pairing_failed')
    assert.deepEqual(invalidated.json, failureBody)

    // TTL expiry behaves identically.
    const next = await localReq(server, 'GET', '/v1/local/pairing')
    assert.equal(next.status, 200, next.text)
    const nextCode = /[?&]code=([^&]+)/.exec(next.json.pairingUri)![1]!
    server.clock.now += 121_000
    const expired = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: nextCode, device: { name: 'X', platform: 'android' } }),
    })
    assertError(expired, 403, 'pairing_failed')
    assert.deepEqual(expired.json, failureBody)
    const info = await httpsRequest(server.port, 'GET', '/v1/info')
    assert.equal(info.json.pairingEnabled, true)

    // Media type is checked on pair requests.
    const wrongType = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ code: nextCode, device: { name: 'X', platform: 'android' } }),
    })
    assertError(wrongType, 415, 'unsupported_media_type')

    // Fresh clock window: request a new code and pair successfully.
    server.clock.now += 61_000
    const third = await localReq(server, 'GET', '/v1/local/pairing')
    const thirdCode = /[?&]code=([^&]+)/.exec(third.json.pairingUri)![1]!
    const ok = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: thirdCode, device: { name: 'Phone', platform: 'android' } }),
    })
    assert.equal(ok.status, 200, ok.text)
  })
})

test('loopback helpers can be disabled by configuration', async () => {
  await withServer({ sessions: seedSessions(), localControl: false }, async (server) => {
    const res = await localReq(server, 'GET', '/v1/local/pairing')
    assertError(res, 404, 'not_found')
  })
  await withServer({ sessions: seedSessions(), allowPairing: false }, async (server) => {
    const res = await localReq(server, 'GET', '/v1/local/pairing')
    assertError(res, 403, 'forbidden')
    const info = await httpsRequest(server.port, 'GET', '/v1/info')
    assert.equal(info.json.pairingEnabled, false)
    const pair = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'C'.repeat(43), device: { name: 'X', platform: 'android' } }),
    })
    assertError(pair, 403, 'pairing_failed')
  })
})

test('sessions list supports filters, opaque cursors and validation', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token }
    const get = (query: string) => httpsRequest(server.port, 'GET', '/v1/sessions' + query, { headers: auth })

    const all = await get('')
    assert.equal(all.status, 200)
    assertValid('rest', 'SessionsPage', all.json)
    assert.deepEqual(all.json.items.map((s: any) => s.id), ['ses_01', 'ses_02', 'ses_03'])
    assert.equal(all.json.nextCursor, null)
    for (const key of ['id', 'title', 'workspaceId', 'workspaceName', 'status', 'createdAt', 'updatedAt']) assert.ok(key in all.json.items[0], key)

    const first = await get('?limit=2')
    assert.deepEqual(first.json.items.map((s: any) => s.id), ['ses_01', 'ses_02'])
    assert.equal(typeof first.json.nextCursor, 'string')
    const second = await get('?limit=2&cursor=' + encodeURIComponent(first.json.nextCursor))
    assert.deepEqual(second.json.items.map((s: any) => s.id), ['ses_03'])
    assert.equal(second.json.nextCursor, null)

    const work = await get('?workspaceId=ws_work')
    assert.deepEqual(work.json.items.map((s: any) => s.id), ['ses_02'])
    const running = await get('?status=running')
    assert.deepEqual(running.json.items.map((s: any) => s.id), ['ses_01'])
    const none = await get('?workspaceId=missing')
    assert.deepEqual(none.json.items, [])
    assert.equal(none.json.nextCursor, null)

    for (const bad of ['?status=lost', '?limit=0', '?limit=101', '?limit=abc', '?limit=-1', '?limit=1&limit=2', '?cursor=not-a-cursor', '?cursor=' + encodeURIComponent('eyJ2IjoxfQ')]) {
      const res = await get(bad)
      assertError(res, 400, 'invalid_request')
    }
    // A cursor is bound to its filters.
    const mismatched = await get('?workspaceId=ws_work&cursor=' + encodeURIComponent(first.json.nextCursor))
    assertError(mismatched, 400, 'invalid_request')
  })
})

test('snapshot and events pages follow seq invariants', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token }
    const snapshot = (id: string, query = '') => httpsRequest(server.port, 'GET', '/v1/sessions/' + id + '/snapshot' + query, { headers: auth })
    const events = (id: string, query = '') => httpsRequest(server.port, 'GET', '/v1/sessions/' + id + '/events' + query, { headers: auth })

    const full = await snapshot('ses_01')
    assert.equal(full.status, 200, full.text)
    assertValid('rest', 'SnapshotResponse', full.json)
    assert.equal(full.json.latestSeq, 5)
    assert.equal(full.json.oldestSeq, 1)
    assert.equal(full.json.hasMoreBefore, false)
    assert.deepEqual(full.json.events.map((e: any) => e.seq), [1, 2, 3, 4, 5])
    assert.equal(full.json.session.id, 'ses_01')
    assert.deepEqual(full.json.settings, { modelId: 'model-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null })

    const tail = await snapshot('ses_01', '?limit=2')
    assertValid('rest', 'SnapshotResponse', tail.json)
    assert.deepEqual(tail.json.events.map((e: any) => e.seq), [4, 5])
    assert.equal(tail.json.oldestSeq, 4)
    assert.equal(tail.json.hasMoreBefore, true)
    assert.equal(tail.json.latestSeq, 5)

    const empty = await snapshot('ses_02')
    assertValid('rest', 'SnapshotResponse', empty.json)
    assert.equal(empty.json.latestSeq, 0)
    assert.equal(empty.json.oldestSeq, null)
    assert.equal(empty.json.hasMoreBefore, false)
    assert.deepEqual(empty.json.events, [])

    assertError(await snapshot('ses_missing'), 404, 'not_found')
    assertError(await snapshot('ses_01', '?limit=0'), 400, 'invalid_request')
    assertError(await snapshot('ses_01', '?limit=201'), 400, 'invalid_request')
    assertError(await snapshot('ses_01', '?limit=x'), 400, 'invalid_request')

    const page = await events('ses_01', '?afterSeq=0&limit=2')
    assert.equal(page.status, 200)
    assertValid('rest', 'EventsPage', page.json)
    assert.deepEqual(page.json.events.map((e: any) => e.seq), [1, 2])
    assert.equal(page.json.latestSeq, 5)
    assert.equal(page.json.hasMoreBefore, false)
    assert.equal(page.json.sessionId, 'ses_01')
    assert.deepEqual((await events('ses_01', '?afterSeq=2&limit=2')).json.events.map((e: any) => e.seq), [3, 4])
    assert.deepEqual((await events('ses_01', '?afterSeq=4')).json.events.map((e: any) => e.seq), [5])
    const ahead = await events('ses_01', '?afterSeq=99')
    assert.deepEqual(ahead.json.events, [])
    assert.equal(ahead.json.hasMoreBefore, false)
    const defaultAfter = await events('ses_01')
    assert.deepEqual(defaultAfter.json.events.map((e: any) => e.seq), [1, 2, 3, 4, 5])
    const before = await events('ses_01', '?beforeSeq=4&limit=2')
    assert.deepEqual(before.json.events.map((e: any) => e.seq), [2, 3])
    assert.equal(before.json.hasMoreBefore, true)
    const beforeClamped = await events('ses_01', '?beforeSeq=99&limit=2')
    assert.deepEqual(beforeClamped.json.events.map((e: any) => e.seq), [4, 5])
    const beforeFirst = await events('ses_01', '?beforeSeq=1')
    assert.deepEqual(beforeFirst.json.events, [])
    assert.equal(beforeFirst.json.hasMoreBefore, false)
    assert.deepEqual((await events('ses_02')).json.events, [])

    for (const bad of ['?afterSeq=-1', '?afterSeq=x', '?beforeSeq=0', '?beforeSeq=-2', '?afterSeq=1&beforeSeq=3', '?limit=0', '?limit=201', '?limit=1.5']) {
      const res = await events('ses_01', bad)
      assertError(res, 400, 'invalid_request')
    }
    assertError(await events('ses_missing'), 404, 'not_found')
  })
})

test('messages validate fields, enforce idempotency and map backend conflicts', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    const post = (id: string, body: unknown) => httpsRequest(server.port, 'POST', '/v1/sessions/' + id + '/messages', { headers: auth, body: JSON.stringify(body) })

    const clientMessageId = 'c-2d0e8f5a-77'
    const accepted = await post('ses_02', { clientMessageId, text: 'hello there', unknownField: 'ignored' })
    assert.equal(accepted.status, 202, accepted.text)
    assertValid('rest', 'MessageAccepted', accepted.json)
    assert.equal(accepted.json.accepted, true)
    assert.equal(accepted.json.clientMessageId, clientMessageId)
    assert.equal(accepted.json.messageId, 'u_' + clientMessageId)
    assert.equal(accepted.json.seq, 1)
    assert.equal(server.backend.sent.length, 1)
    assert.deepEqual(server.backend.sent[0], { sessionId: 'ses_02', clientMessageId, text: 'hello there' })

    const retry = await post('ses_02', { clientMessageId, text: 'hello there' })
    assert.equal(retry.status, 202)
    assert.deepEqual(retry.json, accepted.json)
    assert.equal(server.backend.sent.length, 1)

    const conflict = await post('ses_02', { clientMessageId, text: 'different text' })
    assertError(conflict, 409, 'conflict')
    assert.equal(server.backend.sent.length, 1)

    assertError(await post('ses_missing', { clientMessageId: 'c-12345678', text: 'hi' }), 404, 'not_found')
    assertError(await post('ses_missing', { clientMessageId: 'bad', text: 'hi' }), 400, 'invalid_request')
    assertError(await post('ses_02', { clientMessageId: 'short', text: 'hi' }), 400, 'invalid_request')
    assertError(await post('ses_02', { clientMessageId: 'c-12345678', text: '   ' }), 400, 'invalid_request')
    assertError(await post('ses_02', { clientMessageId: 'c-12345678', text: '' }), 400, 'invalid_request')
    assertError(await post('ses_02', { clientMessageId: 'c-12345678', text: 'a'.repeat(16385) }), 400, 'invalid_request')
    assertError(await post('ses_02', { clientMessageId: 'c-12345678', text: 42 }), 400, 'invalid_request')
    assertError(await post('ses_02', { clientMessageId: 'c-12345678' }), 400, 'invalid_request')

    const maxText = 'a'.repeat(16384)
    const maxAccepted = await post('ses_02', { clientMessageId: 'c-max-text-1', text: maxText })
    assert.equal(maxAccepted.status, 202, maxAccepted.text)
    const emoji = '😀'.repeat(16384)
    const emojiAccepted = await post('ses_02', { clientMessageId: 'c-max-emoji-1', text: emoji })
    assert.equal(emojiAccepted.status, 202, emojiAccepted.text)
    assert.equal(server.backend.sent.at(-1)?.text.length, 32768)

    const noType = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_02/messages', { headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ clientMessageId: 'c-12345678', text: 'hi' }) })
    assertError(noType, 415, 'unsupported_media_type')
    const plain = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_02/messages', { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'text/plain' }, body: '{"clientMessageId":"c-12345678","text":"hi"}' })
    assertError(plain, 415, 'unsupported_media_type')
    const charset = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_02/messages', { headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ clientMessageId: 'c-charset-1', text: 'charset ok' }) })
    assert.equal(charset.status, 202, charset.text)

    const badJson = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_02/messages', { headers: auth, body: '{not json' })
    assertError(badJson, 400, 'invalid_request')
    const arrayBody = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_02/messages', { headers: auth, body: '[]' })
    assertError(arrayBody, 400, 'invalid_request')
    const emptyBody = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_02/messages', { headers: auth, body: '' })
    assertError(emptyBody, 400, 'invalid_request')
    const huge = await httpsRequest(server.port, 'POST', '/v1/sessions/ses_02/messages', { headers: auth, body: JSON.stringify({ clientMessageId: 'c-12345678', text: 'x'.repeat(140_000) }) })
    assertError(huge, 413, 'payload_too_large')

    server.backend.addSession({ summary: { id: 'ses_conflict', title: 'Conflict', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 1000 }, sendError: new BackendError('conflict', 'The session did not accept the message.') })
    assertError(await post('ses_conflict', { clientMessageId: 'c-12345678', text: 'hi' }), 409, 'conflict')
  })
})

test('cancel reports whether a turn was running and rejects bodies', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token }
    const cancel = (id: string, headers: Record<string, string> = auth, body?: string) => httpsRequest(server.port, 'POST', '/v1/sessions/' + id + '/cancel', { headers, body })

    const running = await cancel('ses_01')
    assert.equal(running.status, 200)
    assertValid('rest', 'CancelResponse', running.json)
    assert.deepEqual(running.json, { sessionId: 'ses_01', cancelRequested: true })
    assert.deepEqual(server.backend.canceled, ['ses_01'])

    const idle = await cancel('ses_02')
    assert.deepEqual(idle.json, { sessionId: 'ses_02', cancelRequested: false })
    assertError(await cancel('ses_missing'), 404, 'not_found')
    const withBody = await cancel('ses_01', { ...auth, 'Content-Type': 'application/json' }, '{}')
    assertError(withBody, 400, 'invalid_request')
    const wrongType = await cancel('ses_01', { ...auth, 'Content-Type': 'text/plain' }, '')
    assert.equal(wrongType.status, 200)
  })
})

test('settings GET/PATCH follow protocol resolution and honest capability degradation', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    const get = (id: string) => httpsRequest(server.port, 'GET', '/v1/sessions/' + id + '/settings', { headers: auth })
    const patch = (id: string, body: unknown) => httpsRequest(server.port, 'PATCH', '/v1/sessions/' + id + '/settings', { headers: auth, body: JSON.stringify(body) })

    const initial = await get('ses_01')
    assert.equal(initial.status, 200)
    assertValid('rest', 'SettingsResponse', initial.json)
    assert.deepEqual(initial.json, { sessionId: 'ses_01', settings: { modelId: 'model-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null } })

    const beta = await patch('ses_01', { modelId: 'model-beta' })
    assert.equal(beta.status, 200, beta.text)
    assertValid('rest', 'SettingsResponse', beta.json)
    assert.deepEqual(beta.json.settings, { modelId: 'model-beta', reasoning: null, teamEnabled: false, teamMaxParallel: null })
    assert.deepEqual(server.backend.patched.at(-1), { modelId: 'model-beta' })

    const sameBeta = await patch('ses_01', { modelId: 'model-beta' })
    assert.equal(sameBeta.status, 200)
    assert.equal(sameBeta.json.settings.modelId, 'model-beta')
    assert.equal(sameBeta.json.settings.reasoning, null)

    const alphaHigh = await patch('ses_01', { modelId: 'model-alpha', reasoning: 'high' })
    assert.equal(alphaHigh.status, 200)
    assert.equal(alphaHigh.json.settings.reasoning, 'high')
    const sameAlpha = await patch('ses_01', { modelId: 'model-alpha' })
    assert.equal(sameAlpha.json.settings.reasoning, 'high')

    const resetReasoning = await patch('ses_01', { reasoning: null })
    assert.equal(resetReasoning.json.settings.reasoning, 'medium')
    assert.equal((await patch('ses_01', { reasoning: 'low' })).json.settings.reasoning, 'low')
    assert.equal((await patch('ses_01', { reasoning: 'high' })).json.settings.reasoning, 'high')
    assertError(await patch('ses_01', { reasoning: 'bogus' }), 400, 'invalid_request')
    assertError(await patch('ses_01', { reasoning: 'low', modelId: 'model-beta' }), 409, 'not_supported')

    assertError(await patch('ses_01', { teamEnabled: true }), 409, 'not_supported')
    assertError(await patch('ses_01', { teamMaxParallel: 2 }), 409, 'not_supported')
    const parallelNull = await patch('ses_01', { teamMaxParallel: null })
    assert.equal(parallelNull.status, 200)
    assert.equal(parallelNull.json.settings.teamMaxParallel, null)
    assert.equal((await patch('ses_01', { teamEnabled: false })).status, 200)
    assert.equal((await patch('ses_01', { unknownField: 1, teamEnabled: false })).status, 200)

    assertError(await patch('ses_01', { modelId: 'nope' }), 400, 'invalid_request')
    assertError(await patch('ses_01', {}), 400, 'invalid_request')
    assertError(await patch('ses_01', { unknownField: 1 }), 400, 'invalid_request')
    assertError(await patch('ses_01', { teamEnabled: 'yes' }), 400, 'invalid_request')
    assertError(await patch('ses_01', { teamMaxParallel: 0 }), 400, 'invalid_request')
    assertError(await patch('ses_01', { teamMaxParallel: 65 }), 400, 'invalid_request')
    assertError(await patch('ses_01', { teamMaxParallel: 1.5 }), 400, 'invalid_request')
    assertError(await patch('ses_01', { modelId: 123 }), 400, 'invalid_request')
    assertError(await patch('ses_01', { reasoning: '' }), 400, 'invalid_request')
    assertError(await patch('ses_missing', { teamEnabled: false }), 404, 'not_found')
    assertError(await get('ses_missing'), 404, 'not_found')

    const noType = await httpsRequest(server.port, 'PATCH', '/v1/sessions/ses_01/settings', { headers: { Authorization: 'Bearer ' + token }, body: '{}' })
    assertError(noType, 415, 'unsupported_media_type')

    const options = await httpsRequest(server.port, 'GET', '/v1/options', { headers: auth })
    assert.equal(options.status, 200)
    assertValid('rest', 'OptionsResponse', options.json)
    assert.equal(options.json.models.supported, true)
    assert.equal(options.json.models.defaultModelId, 'model-alpha')
    assert.deepEqual(options.json.models.options.map((m: any) => m.id), ['model-alpha', 'model-beta'])
    assert.deepEqual(options.json.team, { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } })

    const workspaces = await httpsRequest(server.port, 'GET', '/v1/workspaces', { headers: auth })
    assert.equal(workspaces.status, 200)
    assertValid('rest', 'WorkspacesResponse', workspaces.json)
    assert.deepEqual(workspaces.json, { items: [{ id: 'ws_personal', name: 'Personal' }, { id: 'ws_work', name: 'Work' }] })
  })
})

test('unsupported model/team options degrade cleanly', async () => {
  const backend = new FakeBackend({ sessions: seedSessions() })
  backend.options = {
    models: { supported: false, options: [], defaultModelId: null },
    team: { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } },
  }
  await withServer({ backend }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    const info = await httpsRequest(server.port, 'GET', '/v1/info')
    assert.deepEqual(info.json.capabilities, { models: false, reasoning: false, team: false, teamParallelLimit: false })
    assertValid('rest', 'InfoResponse', info.json)
    const options = await httpsRequest(server.port, 'GET', '/v1/options', { headers: auth })
    assertValid('rest', 'OptionsResponse', options.json)
    assert.deepEqual(options.json, {
      models: { supported: false, options: [], defaultModelId: null },
      team: { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } },
    })
    const snapshot = await httpsRequest(server.port, 'GET', '/v1/sessions/ses_01/snapshot', { headers: auth })
    assert.equal(snapshot.json.settings.modelId, 'model-alpha') // fake backend echoes its stored settings; capability degradation is tested against the real adapter in dsh-backend tests
    const unsupported = await httpsRequest(server.port, 'PATCH', '/v1/sessions/ses_01/settings', { headers: auth, body: JSON.stringify({ modelId: 'model-alpha' }) })
    assertError(unsupported, 409, 'not_supported')
  })
})

test('per-device rate limit returns 429 with Retry-After and recovers after the window', async () => {
  await withServer({ sessions: seedSessions(), rateLimitPerMinute: 10 }, async (server) => {
    const { token } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token }
    for (let i = 0; i < 10; i += 1) {
      const res = await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth })
      assert.equal(res.status, 200, 'request ' + i)
    }
    const limited = await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth })
    assertError(limited, 429, 'rate_limited')
    assert.ok(Number(limited.headers['retry-after']) >= 1)
    server.clock.now += 61_000
    const recovered = await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth })
    assert.equal(recovered.status, 200)
  })
})

test('sensitive pairing material, tokens and keys never reach logs, pairing.json or devices.json in plaintext', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const local = await localReq(server, 'GET', '/v1/local/pairing')
    const uri = local.json.pairingUri as string
    const code = /[?&]code=([^&]+)/.exec(uri)![1]!
    const pair = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, device: { name: 'Privacy Phone', platform: 'android' } }),
    })
    assert.equal(pair.status, 200)
    const token = pair.json.token as string
    await httpsRequest(server.port, 'GET', '/v1/me', { headers: { Authorization: 'Bearer ' + token } })
    await httpsRequest(server.port, 'GET', '/v1/sessions', { headers: { Authorization: 'Bearer ' + token } })
    const failed = await httpsRequest(server.port, 'POST', '/v1/pair', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'Q'.repeat(43), device: { name: 'Bad', platform: 'android' } }),
    })
    assert.equal(failed.status, 403)
    assert.equal(failed.text.includes('Q'.repeat(43)), false)

    const localControl = server.localSecret.secret
    assert.match(localControl, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(localControl, code)
    const logs = server.logger.text()
    for (const secret of [code, token, uri, localControl, 'dshrelay://', 'PRIVATE KEY', 'Authorization', 'Bearer ']) {
      assert.equal(logs.includes(secret), false, 'log leaked ' + secret)
    }
    const pairingFile = await readFile(path.join(server.dataDir, 'pairing.json'), 'utf8')
    for (const secret of [code, token, localControl, 'dshrelay://', 'PRIVATE KEY']) assert.equal(pairingFile.includes(secret), false, 'pairing.json leaked ' + secret)
    const localSecretFile = await readFile(path.join(server.dataDir, 'local-control.secret'), 'utf8')
    assert.equal(localSecretFile.trim(), localControl)
    if (process.platform !== 'win32') assert.equal((await stat(path.join(server.dataDir, 'local-control.secret'))).mode & 0o777, 0o600)
    for (const response of [await localReq(server, 'GET', '/v1/local/devices'), await httpsRequest(server.port, 'GET', '/v1/info'), await httpsRequest(server.port, 'GET', '/v1/me', { headers: { Authorization: 'Bearer ' + token } })]) {
      assert.equal(response.text.includes(localControl), false, 'response leaked local control secret')
    }
    const meAfter = await httpsRequest(server.port, 'GET', '/v1/me', { headers: { Authorization: 'Bearer ' + token } })
    assert.equal(meAfter.text.includes(localControl), false)
    const pairingMeta = JSON.parse(pairingFile)
    assert.equal(pairingMeta.fingerprint, server.fingerprint)
    assert.equal(pairingMeta.port, server.port)
    assert.equal(pairingMeta.host, '127.0.0.1')
    assert.equal(pairingMeta.pairingEnabled, true)
    assert.ok(pairingMeta.localPairingUrl.startsWith('https://127.0.0.1:'))
    if (process.platform !== 'win32') assert.equal((await stat(path.join(server.dataDir, 'pairing.json'))).mode & 0o777, 0o600)

    const devicesFile = await readFile(path.join(server.dataDir, 'devices.json'), 'utf8')
    assert.equal(devicesFile.includes(token), false)
    assert.equal(devicesFile.includes(code), false)
    const parsed = JSON.parse(devicesFile)
    assert.equal(parsed.devices.length, 1)
    assert.match(parsed.devices[0].tokenHash, /^[0-9a-f]{64}$/)
    assert.equal(parsed.devices[0].tokenHash.includes(token), false)
    if (process.platform !== 'win32') assert.equal((await stat(path.join(server.dataDir, 'devices.json'))).mode & 0o777, 0o600)

    const me = await httpsRequest(server.port, 'GET', '/v1/me', { headers: { Authorization: 'Bearer ' + token } })
    assert.equal(me.text.includes(token), false)
    assert.equal(me.text.includes('tokenHash'), false)
    const keyText = await readFile(path.join(server.dataDir, 'tls', 'key.pem'), 'utf8')
    assert.ok(keyText.includes('PRIVATE KEY'))
    assert.equal(JSON.stringify(pair.json).includes('PRIVATE KEY'), false)
  })
})

test('unexpected backend failures return a generic internal error without stack traces', async () => {
  const backend = new FakeBackend({ sessions: seedSessions() })
  const original = backend.listSessionSummaries.bind(backend)
  backend.listSessionSummaries = async () => { throw new Error('super secret internal detail at C:/private/path') }
  await withServer({ backend }, async (server) => {
    const { token } = await pairClient(server)
    const res = await httpsRequest(server.port, 'GET', '/v1/sessions', { headers: { Authorization: 'Bearer ' + token } })
    assertError(res, 500, 'internal')
    assert.equal(res.json.error.message, 'An internal error occurred.')
    assert.equal(res.text.includes('super secret'), false)
    assert.equal(res.text.includes('C:/private'), false)
    assert.equal(server.logger.text().includes(token), false)
    void original
  })
})


test('local control secret protects every /v1/local helper (missing/wrong token, loopback only, disable switch)', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const headers = { 'X-DSH-Relay-Local-Token': server.localSecret.secret }
    // Missing and wrong tokens are rejected with 403 before anything is generated or listed.
    for (const candidate of [undefined, 'A'.repeat(43), server.localSecret.secret.slice(0, 42), server.localSecret.secret + 'x']) {
      const res = await httpsRequest(server.port, 'GET', '/v1/local/pairing', candidate === undefined ? {} : { headers: { [LOCAL_TOKEN_HEADER]: candidate } })
      assertError(res, 403, 'forbidden')
      assert.equal(res.text.includes(server.localSecret.secret), false)
      assert.equal(server.pairing.active, false, 'no pairing code may be generated without the local token')
    }
    for (const request of [
      { method: 'POST', path: '/v1/local/pairing' },
      { method: 'DELETE', path: '/v1/local/pairing' },
      { method: 'GET', path: '/v1/local/devices' },
      { method: 'DELETE', path: '/v1/local/devices/dev_x' },
    ]) {
      const denied = await httpsRequest(server.port, request.method, request.path)
      assertError(denied, 403, 'forbidden')
    }
    // A non-loopback peer is rejected even when it presents the correct token and a loopback Host header.
    assert.equal(isLoopbackRequest({ remoteAddress: '192.168.1.50', hostHeader: '127.0.0.1:48765' }), false)
    assert.equal(isLoopbackRequest({ remoteAddress: '10.0.0.9', hostHeader: 'localhost:' + server.port }), false)

    // Correct token over loopback works for pairing, device listing and revocation.
    const pairing = await httpsRequest(server.port, 'GET', '/v1/local/pairing', { headers })
    assert.equal(pairing.status, 200, pairing.text)
    assert.ok(pairing.json.pairingUri.startsWith('dshrelay://pair?'))
    assert.equal(pairing.text.includes(server.localSecret.secret), false)
    const code = /[?&]code=([^&]+)/.exec(pairing.json.pairingUri)![1]!
    const pair = await httpsRequest(server.port, 'POST', '/v1/pair', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, device: { name: 'Local Phone', platform: 'android' } }) })
    assert.equal(pair.status, 200, pair.text)
    const devices = await httpsRequest(server.port, 'GET', '/v1/local/devices', { headers })
    assert.equal(devices.status, 200)
    assert.equal(devices.text.includes(server.localSecret.secret), false)
    assert.equal(devices.json.items.length, 1)
    const wrongTokenDelete = await httpsRequest(server.port, 'DELETE', '/v1/local/devices/' + pair.json.device.id)
    assertError(wrongTokenDelete, 403, 'forbidden')
    const revoke = await httpsRequest(server.port, 'DELETE', '/v1/local/devices/' + pair.json.device.id, { headers })
    assert.equal(revoke.status, 204)
    const me = await httpsRequest(server.port, 'GET', '/v1/me', { headers: { Authorization: 'Bearer ' + pair.json.token } })
    assertError(me, 401, 'unauthorized')
    const deletePairing = await httpsRequest(server.port, 'DELETE', '/v1/local/pairing', { headers })
    assert.equal(deletePairing.status, 204)
    // Protocol header stays mandatory for local endpoints even with the token.
    const noVersion = await httpsRequest(server.port, 'GET', '/v1/local/devices', { protocolHeader: null, headers })
    assertError(noVersion, 426, 'version_unsupported')
  })
  await withServer({ sessions: seedSessions(), localControl: false }, async (server) => {
    // With localControl disabled the helpers are not routed at all, even with the correct token.
    const res = await httpsRequest(server.port, 'GET', '/v1/local/pairing', { headers: { [LOCAL_TOKEN_HEADER]: server.localSecret.secret } })
    assertError(res, 404, 'not_found')
  })
})

test('local control secret is generated once, persisted, verified in constant time and repaired if malformed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relay-local-secret-'))
  try {
    const file = path.join(dir, 'local-control.secret')
    const first = new LocalControlSecret(file)
    await first.init()
    assert.match(first.secret, /^[A-Za-z0-9_-]{43}$/)
    assert.equal((await readFile(file, 'utf8')).trim(), first.secret)
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
    const second = new LocalControlSecret(file)
    await second.init()
    assert.equal(second.secret, first.secret)
    assert.equal(first.verify(first.secret), true)
    assert.equal(first.verify(undefined), false)
    assert.equal(first.verify(''), false)
    assert.equal(first.verify(first.secret.slice(0, 42)), false)
    assert.equal(first.verify('B'.repeat(43)), false)
    assert.equal(new LocalControlSecret(file).verify('x'), false) // uninitialised instance accepts nothing
    await writeFile(file, 'malformed\n')
    const repaired = new LocalControlSecret(file)
    await repaired.init()
    assert.match(repaired.secret, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(repaired.secret, first.secret)
    assert.equal((await readFile(file, 'utf8')).trim(), repaired.secret)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unpair and local device revocation fail closed when the device registry cannot be persisted', async () => {
  await withServer({ sessions: seedSessions() }, async (server) => {
    const { token, device } = await pairClient(server)
    const auth = { Authorization: 'Bearer ' + token }
    const devicesFile = path.join(server.dataDir, 'devices.json')
    const backup = devicesFile + '.bak'
    await rename(devicesFile, backup)
    await mkdir(devicesFile) // rename(tmp, devicesFile) now fails: target is a directory
    const failed = await httpsRequest(server.port, 'POST', '/v1/unpair', { headers: auth })
    assertError(failed, 500, 'internal')
    assert.equal(failed.json.error.message, 'An internal error occurred.')
    const stillValid = await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth })
    assert.equal(stillValid.status, 200, 'a failed revocation must not drop the in-memory device')
    const localFailed = await httpsRequest(server.port, 'DELETE', '/v1/local/devices/' + device.id, { headers: { 'X-DSH-Relay-Local-Token': server.localSecret.secret } })
    assertError(localFailed, 500, 'internal')
    assert.equal((await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth })).status, 200)
    await rm(devicesFile, { recursive: true, force: true })
    await rename(backup, devicesFile)
    const retried = await httpsRequest(server.port, 'POST', '/v1/unpair', { headers: auth })
    assert.equal(retried.status, 204)
    assertError(await httpsRequest(server.port, 'GET', '/v1/me', { headers: auth }), 401, 'unauthorized')
    // The persisted file no longer contains the revoked device after the successful retry.
    const persisted = JSON.parse(await readFile(devicesFile, 'utf8'))
    assert.equal(persisted.devices.length, 0)
  })
})

test('pairing URI, pairing.json and local pairing helper consistently use the resolved advertise host', async () => {
  await withServer({ sessions: seedSessions(), advertiseHost: '', resolveAdvertiseHost: async () => '172.20.10.8' }, async (server) => {
    assert.equal(server.server.advertiseHostAddress, '172.20.10.8')
    const local = await localReq(server, 'GET', '/v1/local/pairing')
    assert.equal(local.status, 200, local.text)
    const uri = new URL(local.json.pairingUri)
    assert.equal(uri.protocol, 'dshrelay:')
    assert.equal(uri.searchParams.get('host'), '172.20.10.8')
    assert.equal(Number(uri.searchParams.get('port')), server.port)
    assert.equal(uri.searchParams.get('fp'), server.fingerprint)
    assert.equal(local.json.host, '172.20.10.8')
    const pairingFile = JSON.parse(await readFile(path.join(server.dataDir, 'pairing.json'), 'utf8'))
    assert.equal(pairingFile.host, '172.20.10.8')
    assert.equal(pairingFile.port, server.port)
    // The one-time code from the advertised URI still pairs when the phone reaches this host on the LAN IP.
    const code = uri.searchParams.get('code')
    const pair = await httpsRequest(server.port, 'POST', '/v1/pair', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, device: { name: 'LAN Phone', platform: 'android' } }) })
    assert.equal(pair.status, 200, pair.text)
  })
  await withServer({ sessions: seedSessions(), advertiseHost: '', resolveAdvertiseHost: async () => { throw new Error('route probe unavailable') } }, async (server) => {
    const host = server.server.advertiseHostAddress
    assert.ok(host.length > 0)
    const local = await localReq(server, 'GET', '/v1/local/pairing')
    assert.equal(local.status, 200, local.text)
    assert.equal(new URL(local.json.pairingUri).searchParams.get('host'), host)
    const pairingFile = JSON.parse(await readFile(path.join(server.dataDir, 'pairing.json'), 'utf8'))
    assert.equal(pairingFile.host, host)
  })
})

const _unused = { defaultOptions }
void _unused
