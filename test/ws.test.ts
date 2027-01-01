import test from 'node:test'
import assert from 'node:assert/strict'
import { loadContract } from './contract.ts'
import {
  FakeBackend, httpsRequest, pairClient, startTestServer, TestWsClient,
  type FakeSessionOptions, type TestServer, type TestServerOptions,
} from './helpers.ts'
import type { SessionEvent } from '../src/protocol.ts'

const contract = await loadContract()

function turnEvent(seq: number, turn = seq, ts = 1000 + seq): SessionEvent {
  return { seq, type: 'turn', ts, turnId: 'turn_' + String(turn), status: 'started' }
}

function seedSessions(): FakeSessionOptions[] {
  return [
    { summary: { id: 'ses_a', title: 'A', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 4000 }, events: [turnEvent(1), turnEvent(2), turnEvent(3)] },
    { summary: { id: 'ses_b', title: 'B', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 2000 }, events: [turnEvent(1)] },
  ]
}

async function withServer(options: TestServerOptions, fn: (server: TestServer, token: string) => Promise<void>): Promise<void> {
  const server = await startTestServer(options)
  try {
    const { token } = await pairClient(server)
    await fn(server, token)
  } finally {
    await server.cleanup()
  }
}

function assertWs(def: string, frame: unknown): void {
  assert.ok(contract !== undefined, 'protocol/ schemas must be available for contract tests')
  assert.deepEqual(contract.validate('ws', def, frame), [], def + ' schema errors')
}

function upgradeError(error: unknown): { status?: number; code?: string } {
  const e = error as { statusCode?: number; body?: string }
  let code: string | undefined
  try { code = JSON.parse(e.body ?? '{}').error?.code } catch {}
  return { status: e.statusCode, code }
}

test('upgrade rejects missing credentials, bad version and unknown paths with HTTP errors', async () => {
  await withServer({ sessions: seedSessions() }, async (server, token) => {
    for (const scenario of [
      { options: {}, status: 401, code: 'unauthorized' },
      { options: { token: 'dsr1_' + 'A'.repeat(43) }, status: 401, code: 'unauthorized' },
      { options: { token, protocolHeader: null }, status: 426, code: 'version_unsupported' },
      { options: { token, protocolHeader: '2' }, status: 426, code: 'version_unsupported' },
      { options: { path: '/v1/ws?token=' + encodeURIComponent(token), token: undefined }, status: 401, code: 'unauthorized' },
      { options: { token, path: '/v1/other' }, status: 404, code: 'not_found' },
    ]) {
      let failure: { status?: number; code?: string } | undefined
      try {
        await TestWsClient.connect(server.port, scenario.options as any)
        assert.fail('upgrade should have been rejected')
      } catch (error) { failure = upgradeError(error) }
      assert.equal(failure?.status, scenario.status, JSON.stringify(scenario.options))
      assert.equal(failure?.code, scenario.code)
    }
  })
})

test('hello is required first; version mismatch closes 4426 and invalid hello closes 1008', async () => {
  await withServer({ sessions: seedSessions() }, async (server, token) => {
    const wrongFirst = await TestWsClient.connect(server.port, { token })
    wrongFirst.sendJson({ type: 'ping', id: 'early' })
    const earlyError = await wrongFirst.waitFor((f) => f.type === 'error')
    assert.equal(earlyError.error.code, 'invalid_request')
    assert.equal(earlyError.requestType, 'ping')
    assert.equal((await wrongFirst.waitClose()).code, 1008)

    const version = await TestWsClient.connect(server.port, { token })
    version.sendJson({ type: 'hello', protocolVersion: 2, client: { name: '' } })
    const versionError = await version.waitFor((f) => f.type === 'error')
    assert.equal(versionError.error.code, 'version_unsupported')
    assertWs('ErrorFrame', versionError)
    assert.equal((await version.waitClose()).code, 4426)

    const fractional = await TestWsClient.connect(server.port, { token })
    fractional.sendJson({ type: 'hello', protocolVersion: 1.5 })
    assert.equal((await fractional.waitFor((f) => f.type === 'error')).error.code, 'invalid_request')
    assert.equal((await fractional.waitClose()).code, 1008)

    const malformed = await TestWsClient.connect(server.port, { token })
    malformed.sendRaw('{not-json')
    assert.equal((await malformed.waitFor((f) => f.type === 'error')).error.code, 'invalid_request')
    assert.equal((await malformed.waitClose()).code, 1008)

    const valid = await TestWsClient.connect(server.port, { token })
    await valid.hello()
    valid.sendJson({ type: 'ping', id: 'p-2', extra: 'ignored' })
    const pong = await valid.waitFor((f) => f.type === 'pong' && f.id === 'p-2')
    assert.equal(typeof pong.serverTime, 'number')
    assertWs('PongFrame', pong)
    valid.close()
  })
})

test('no first frame within the hello timeout closes 4408 without an error frame', async () => {
  await withServer({ sessions: seedSessions(), timings: { helloTimeoutMs: 150 } as any }, async (server, token) => {
    const ws = await TestWsClient.connect(server.port, { token })
    const closed = await ws.waitClose(3000)
    assert.equal(closed.code, 4408)
    assert.equal(ws.frames.filter((f) => f.type === 'error').length, 0)
  })
})

test('subscribe replays afterSeq, streams live events and deltas across multiple sessions', async () => {
  await withServer({ sessions: seedSessions() }, async (server, token) => {
    const ws = await TestWsClient.connect(server.port, { token })
    await ws.hello()

    ws.sendJson({ type: 'subscribe', sessionId: 'ses_a', afterSeq: 1, unknown: true })
    const subscribed = await ws.waitFor((f) => f.type === 'subscribed')
    assert.deepEqual(subscribed, { type: 'subscribed', sessionId: 'ses_a', afterSeq: 1, latestSeq: 3 })
    assertWs('SubscribedFrame', subscribed)
    const replay3 = await ws.waitFor((f) => f.type === 'event' && f.event.seq === 3)
    assert.equal(replay3.event.seq, 3)
    assertWs('EventFrame', replay3)
    const replayed = ws.frames.filter((f) => f.type === 'event').map((f) => f.event.seq)
    assert.deepEqual(replayed, [2, 3])

    const mark = ws.frames.length
    server.backend.emitEvent('ses_a', { type: 'turn', ts: 5000, turnId: 'turn_4', status: 'started' })
    const live = await ws.waitFor((f) => f.type === 'event' && f.event.seq === 4)
    assertWs('EventFrame', live)
    assert.deepEqual(ws.frames.slice(mark).map((f) => f.type), ['event'])

    ws.sendJson({ type: 'subscribe', sessionId: 'ses_b' })
    const subB = await ws.waitFor((f) => f.type === 'subscribed' && f.sessionId === 'ses_b')
    assert.deepEqual(subB, { type: 'subscribed', sessionId: 'ses_b', afterSeq: 1, latestSeq: 1 })
    server.backend.emitEvent('ses_b', { type: 'turn', ts: 5001, turnId: 'turn_2', status: 'started' })
    await ws.waitFor((f) => f.type === 'event' && f.sessionId === 'ses_b' && f.event.seq === 2)

    server.backend.emitDelta('ses_a', { turnId: 'turn_4', messageId: 'a_4_1', delta: 'partial text' })
    const delta = await ws.waitFor((f) => f.type === 'delta')
    assert.deepEqual(delta, { type: 'delta', sessionId: 'ses_a', turnId: 'turn_4', messageId: 'a_4_1', delta: 'partial text' })
    assertWs('DeltaFrame', delta)

    ws.sendJson({ type: 'unsubscribe', sessionId: 'ses_a' })
    ws.sendJson({ type: 'ping', id: 'barrier' })
    await ws.waitFor((f) => f.type === 'pong' && f.id === 'barrier')
    const afterUnsubscribe = ws.frames.length
    server.backend.emitEvent('ses_a', { type: 'turn', ts: 5002, turnId: 'turn_5', status: 'started' })
    server.backend.emitDelta('ses_a', { turnId: 'turn_5', messageId: 'a_5_1', delta: 'ignored' })
    ws.sendJson({ type: 'ping', id: 'barrier2' })
    await ws.waitFor((f) => f.type === 'pong' && f.id === 'barrier2')
    assert.deepEqual(ws.frames.slice(afterUnsubscribe).filter((f) => f.type === 'event' || f.type === 'delta'), [])
    ws.close()
  })
})

test('subscribe resync responses: seq_ahead, backlog_exceeded, gap_unavailable and session deletion', async () => {
  const bigEvents = Array.from({ length: 520 }, (_, i) => turnEvent(i + 1, i + 1, 1000 + i))
  await withServer({
    sessions: [
      { summary: { id: 'ses_a', title: 'A', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 4000 }, events: [turnEvent(1), turnEvent(2), turnEvent(3)] },
      { summary: { id: 'ses_big', title: 'Big', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 3000 }, events: bigEvents },
    ],
  }, async (server, token) => {
    const ws = await TestWsClient.connect(server.port, { token })
    await ws.hello()
    ws.sendJson({ type: 'subscribe', sessionId: 'ses_a', afterSeq: 99 })
    const ahead = await ws.waitFor((f) => f.type === 'resync_required')
    assert.deepEqual(ahead, { type: 'resync_required', sessionId: 'ses_a', reason: 'seq_ahead', afterSeq: 99, latestSeq: 3 })
    assertWs('ResyncRequiredFrame', ahead)
    ws.sendJson({ type: 'subscribe', sessionId: 'ses_big', afterSeq: 0 })
    const backlog = await ws.waitFor((f) => f.type === 'resync_required' && f.sessionId === 'ses_big')
    assert.deepEqual(backlog, { type: 'resync_required', sessionId: 'ses_big', reason: 'backlog_exceeded', afterSeq: 0, latestSeq: 520 })
    assertWs('ResyncRequiredFrame', backlog)

    server.backend.sessions.get('ses_a')!.subscriberOverride = () => ({ kind: 'resync', reason: 'gap_unavailable', afterSeq: 0, latestSeq: 3 })
    ws.sendJson({ type: 'subscribe', sessionId: 'ses_a', afterSeq: 0 })
    const gap = await ws.waitFor((f) => f.type === 'resync_required' && f.sessionId === 'ses_a')
    assert.equal(gap.reason, 'gap_unavailable')
    assert.equal(gap.afterSeq, 0)
    assert.equal(gap.latestSeq, 3)

    // A successful subscribe still works after resync responses (connection stays open).
    delete server.backend.sessions.get('ses_a')!.subscriberOverride
    ws.sendJson({ type: 'subscribe', sessionId: 'ses_a', afterSeq: 2 })
    await ws.waitFor((f) => f.type === 'subscribed' && f.sessionId === 'ses_a')
    server.backend.deleteSession('ses_a')
    const deleted = await ws.waitFor((f) => f.type === 'error' && f.sessionId === 'ses_a')
    assert.equal(deleted.error.code, 'not_found')
    assert.equal(deleted.requestType, undefined)
    assertWs('ErrorFrame', deleted)
    ws.sendJson({ type: 'ping', id: 'alive' })
    await ws.waitFor((f) => f.type === 'pong' && f.id === 'alive')
    ws.close()
  })
})

test('subscribing to a nonexistent session sends error(not_found) and closes 4404', async () => {
  await withServer({ sessions: seedSessions() }, async (server, token) => {
    const ws = await TestWsClient.connect(server.port, { token })
    await ws.hello()
    ws.sendJson({ type: 'subscribe', sessionId: 'ses_missing', afterSeq: 0 })
    const error = await ws.waitFor((f) => f.type === 'error')
    assert.equal(error.error.code, 'not_found')
    assert.equal(error.sessionId, 'ses_missing')
    assert.equal(error.requestType, 'subscribe')
    assertWs('ErrorFrame', error)
    assert.equal((await ws.waitClose()).code, 4404)
  })
})

test('invalid frames produce error responses and repeated violations close 1008', async () => {
  await withServer({ sessions: seedSessions() }, async (server, token) => {
    const ws = await TestWsClient.connect(server.port, { token })
    await ws.hello()
    ws.sendJson({ type: 'mystery', value: 1 })
    const first = await ws.waitFor((f) => f.type === 'error')
    assert.equal(first.error.code, 'invalid_request')
    assert.equal(first.requestType, 'mystery')
    assertWs('ErrorFrame', first)
    for (let i = 0; i < 4; i += 1) ws.sendRaw('not json ' + String(i))
    const closed = await ws.waitClose(3000)
    assert.equal(closed.code, 1008)
    assert.equal(ws.frames.filter((f) => f.type === 'error').length, 5)
  })
})

test('messages larger than 2 MiB close the connection with 1009', async () => {
  await withServer({ sessions: seedSessions() }, async (server, token) => {
    const ws = await TestWsClient.connect(server.port, { token })
    await ws.hello()
    ws.sendRaw('x'.repeat(2 * 1024 * 1024 + 32))
    const closed = await ws.waitClose(5000)
    assert.equal(closed.code, 1009)
  })
})

test('50 unpaired upgrade is rejected after device revocation; unpair closes live sockets with 4403', async () => {
  await withServer({ sessions: seedSessions() }, async (server, token) => {
    const live = await TestWsClient.connect(server.port, { token })
    await live.hello()
    const unpair = await httpsRequest(server.port, 'POST', '/v1/unpair', { headers: { Authorization: 'Bearer ' + token } })
    assert.equal(unpair.status, 204)
    const closed = await live.waitClose(3000)
    assert.equal(closed.code, 4403)
    await assert.rejects(TestWsClient.connect(server.port, { token }), (error: unknown) => upgradeError(error).status === 401)

    // Revoking a device from the local management endpoint behaves the same way.
    const local = await httpsRequest(server.port, 'GET', '/v1/local/pairing', { headers: { 'X-DSH-Relay-Local-Token': server.localSecret.secret } })
    const code = /[?&]code=([^&]+)/.exec(local.json.pairingUri)![1]!
    const pair = await httpsRequest(server.port, 'POST', '/v1/pair', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, device: { name: 'Phone 2', platform: 'android' } }) })
    const token2 = pair.json.token as string
    const second = await TestWsClient.connect(server.port, { token: token2 })
    await second.hello()
    const remove = await httpsRequest(server.port, 'DELETE', '/v1/local/devices/' + pair.json.device.id, { headers: { 'X-DSH-Relay-Local-Token': server.localSecret.secret } })
    assert.equal(remove.status, 204)
    assert.equal((await second.waitClose(3000)).code, 4403)
  })
})

test('idle connections close with 4408 unless frames keep arriving', async () => {
  await withServer({ sessions: seedSessions(), timings: { idleTimeoutMs: 250 } as any }, async (server, token) => {
    const idle = await TestWsClient.connect(server.port, { token })
    await idle.hello()
    const closed = await idle.waitClose(3000)
    assert.equal(closed.code, 4408)

    const active = await TestWsClient.connect(server.port, { token })
    await active.hello()
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 80))
      active.sendJson({ type: 'ping', id: 'keep-' + String(i) })
      await active.waitFor((f) => f.type === 'pong' && f.id === 'keep-' + String(i))
    }
    assert.equal(active.closed, undefined)
    active.close()
  })
})

test('control-frame flooding closes the connection with 4429', async () => {
  await withServer({ sessions: seedSessions(), timings: { maxFramesPerWindow: 6, frameWindowMs: 60000 } as any }, async (server, token) => {
    const ws = await TestWsClient.connect(server.port, { token })
    await ws.hello()
    for (let i = 0; i < 8; i += 1) ws.sendJson({ type: 'ping', id: 'flood-' + String(i) })
    const closed = await ws.waitClose(3000)
    assert.equal(closed.code, 4429)
  })
})

void FakeBackend
