import test from 'node:test'
import assert from 'node:assert/strict'
import { RelayConnection, type ConnectionTimings, type WsTransport } from '../src/server/connection.ts'
import type { SubscribeResult, SubscriptionListener } from '../src/backend.ts'
import { loadContract } from './contract.ts'
import { FakeBackend, MemoryLogger, tempDir } from './helpers.ts'
import { rm } from 'node:fs/promises'

const contract = await loadContract()

class FakeTransport implements WsTransport {
  sent: string[] = []
  closed: { code: number; reason: string | undefined } | undefined
  buffered = 0
  open = true

  send(text: string): void { this.sent.push(text) }
  bufferedAmount(): number { return this.buffered }
  close(code: number, reason?: string): void { this.closed = { code, reason }; this.open = false }
  isOpen(): boolean { return this.open }

  frames(): any[] { return this.sent.map((text) => JSON.parse(text)) }
  take(): any[] { const frames = this.frames(); this.sent = []; return frames }
}

function seed(n: number) {
  const events = Array.from({ length: n }, (_, index) => ({
    seq: index + 1, type: 'turn' as const, ts: 1000 + index, turnId: 'turn_' + String(index + 1), status: 'started' as const,
  }))
  return {
    backend: new FakeBackend({
      sessions: [{ summary: { id: 'ses_1', title: 'One', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 1000 + n }, events }],
    }),
    events,
  }
}

function make(backend: FakeBackend, overrides: Partial<ConnectionTimings> = {}, clock = () => 5000) {
  const transport = new FakeTransport()
  const logger = new MemoryLogger()
  const connection = new RelayConnection({ backend, transport, deviceId: 'dev_test', timings: overrides, clock, logger })
  return { transport, connection, logger }
}

async function send(connection: RelayConnection, frame: unknown): Promise<void> {
  connection.handleMessage(typeof frame === 'string' ? frame : JSON.stringify(frame), false)
  await connection.flush()
}

async function ready(backend: FakeBackend, overrides: Partial<ConnectionTimings> = {}, clock = () => 5000) {
  const made = make(backend, overrides, clock)
  made.connection.start()
  await send(made.connection, { type: 'hello', protocolVersion: 1, client: { name: 'unit', version: '1' }, unknownField: true })
  return made
}

function assertWs(def: string, frame: unknown): void {
  if (contract === undefined) return
  assert.deepEqual(contract.validate('ws', def, frame), [], def)
}

test('hello must be the first frame and controls ping/pong', async () => {
  const { backend } = seed(1)
  const { connection, transport } = make(backend)
  connection.start()
  await send(connection, { type: 'ping', id: 'early' })
  assert.deepEqual(transport.take(), [{ type: 'error', error: { code: 'invalid_request', message: 'The first frame must be hello.' }, requestType: 'ping' }])
  assert.equal(transport.closed?.code, 1008)

  const second = await ready(seed(1).backend)
  await send(second.connection, { type: 'ping', id: 'p-1', unknownField: true })
  const frames = second.transport.take()
  assert.deepEqual(frames, [{ type: 'pong', id: 'p-1', serverTime: 5000 }])
  assertWs('PongFrame', frames[0])
  await send(second.connection, { type: 'ping' })
  assert.deepEqual(second.transport.take(), [{ type: 'pong', serverTime: 5000 }])
  second.connection.close(1000)
  assert.equal(second.transport.closed?.code, 1000)
})

test('first-frame errors: invalid JSON, non-integer version and unsupported integer version', async () => {
  const { backend } = seed(0)
  const malformed = make(backend)
  malformed.connection.start()
  await send(malformed.connection, '{oops')
  assert.equal(malformed.transport.frames()[0].type, 'error')
  assert.equal(malformed.transport.frames()[0].error.code, 'invalid_request')
  assert.equal(malformed.transport.closed?.code, 1008)

  const version = make(backend)
  version.connection.start()
  await send(version.connection, { type: 'hello', protocolVersion: 2, client: { name: '' } })
  const versionFrames = version.transport.take()
  assert.equal(versionFrames.length, 1)
  assert.equal(versionFrames[0].type, 'error')
  assert.equal(versionFrames[0].error.code, 'version_unsupported')
  assert.equal(versionFrames[0].requestType, 'hello')
  assert.equal(version.transport.closed?.code, 4426)

  const fractional = make(backend)
  fractional.connection.start()
  await send(fractional.connection, { type: 'hello', protocolVersion: 1.5 })
  assert.equal(fractional.transport.frames()[0].error.code, 'invalid_request')
  assert.equal(fractional.transport.closed?.code, 1008)

  const missing = make(backend)
  missing.connection.start()
  await send(missing.connection, { type: 'hello' })
  assert.equal(missing.transport.frames()[0].error.code, 'invalid_request')
  assert.equal(missing.transport.closed?.code, 1008)

  const badClient = make(backend)
  badClient.connection.start()
  await send(badClient.connection, { type: 'hello', protocolVersion: 1, client: { name: 'x'.repeat(100) } })
  assert.equal(badClient.transport.frames()[0].error.code, 'invalid_request')
  assert.equal(badClient.transport.closed?.code, 1008)

  const unknownField = make(backend)
  unknownField.connection.start()
  await send(unknownField.connection, { type: 'hello', protocolVersion: 1, extra: { anything: true } })
  assert.equal(unknownField.transport.sent.length, 0)
  assert.equal(unknownField.transport.closed, undefined)
  unknownField.connection.close(1000)
})

test('subscribe replays afterSeq and then streams live events and deltas', async () => {
  const { backend } = seed(3)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_1', afterSeq: 1, futureField: 'ignored' })
  let frames = transport.take()
  assert.deepEqual(frames[0], { type: 'subscribed', sessionId: 'ses_1', afterSeq: 1, latestSeq: 3 })
  assert.deepEqual(frames.slice(1).map((f) => f.event.seq), [2, 3])
  assertWs('SubscribedFrame', frames[0])
  assertWs('EventFrame', frames[1])
  assert.equal(connection.subscriptionCount, 1)

  backend.emitEvent('ses_1', { type: 'turn', ts: 2000, turnId: 'turn_4', status: 'started' })
  frames = transport.take()
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0], { type: 'event', sessionId: 'ses_1', event: { seq: 4, type: 'turn', ts: 2000, turnId: 'turn_4', status: 'started' } })
  assertWs('EventFrame', frames[0])

  backend.emitDelta('ses_1', { turnId: 'turn_4', messageId: 'a_4_1', delta: 'hello' })
  frames = transport.take()
  assert.deepEqual(frames, [{ type: 'delta', sessionId: 'ses_1', turnId: 'turn_4', messageId: 'a_4_1', delta: 'hello' }])
  assertWs('DeltaFrame', frames[0])

  await send(connection, { type: 'unsubscribe', sessionId: 'ses_1' })
  assert.equal(connection.subscriptionCount, 0)
  backend.emitEvent('ses_1', { type: 'session', ts: 2001, status: 'idle' })
  assert.deepEqual(transport.take(), [])
  connection.close(1000)
})

test('subscribe without afterSeq starts at the current latest without replay', async () => {
  const { backend } = seed(2)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_1' })
  assert.deepEqual(transport.take(), [{ type: 'subscribed', sessionId: 'ses_1', afterSeq: 2, latestSeq: 2 }])
  backend.emitEvent('ses_1', { type: 'turn', ts: 3000, turnId: 'turn_3', status: 'started' })
  const frames = transport.take()
  assert.equal(frames.length, 1)
  assert.equal(frames[0].event.seq, 3)
  connection.close(1000)
})

test('subscribe resync rules: seq_ahead, backlog_exceeded and gap_unavailable', async () => {
  const { backend } = seed(3)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_1', afterSeq: 99 })
  let frames = transport.take()
  assert.deepEqual(frames, [{ type: 'resync_required', sessionId: 'ses_1', reason: 'seq_ahead', afterSeq: 99, latestSeq: 3 }])
  assertWs('ResyncRequiredFrame', frames[0])
  assert.equal(connection.subscriptionCount, 0)

  const big = new FakeBackend({
    sessions: [{ summary: { id: 'ses_big', title: 'Big', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 1000 + 520 }, events: Array.from({ length: 520 }, (_, i) => ({ seq: i + 1, type: 'turn' as const, ts: 1000 + i, turnId: 'turn_' + String(i + 1), status: 'started' as const })) }],
  })
  const backlog = await ready(big)
  await send(backlog.connection, { type: 'subscribe', sessionId: 'ses_big', afterSeq: 0 })
  frames = backlog.transport.take()
  assert.deepEqual(frames, [{ type: 'resync_required', sessionId: 'ses_big', reason: 'backlog_exceeded', afterSeq: 0, latestSeq: 520 }])
  assert.equal(backlog.connection.subscriptionCount, 0)
  backlog.connection.close(1000)

  // Exactly 500 events is still replayable.
  const boundary = new FakeBackend({
    sessions: [{ summary: { id: 'ses_b', title: 'B', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 1500 }, events: Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, type: 'turn' as const, ts: 1000 + i, turnId: 'turn_' + String(i + 1), status: 'started' as const })) }],
  })
  const edge = await ready(boundary)
  await send(edge.connection, { type: 'subscribe', sessionId: 'ses_b', afterSeq: 0 })
  assert.equal(edge.transport.frames()[0].type, 'subscribed')
  assert.equal(edge.transport.frames().length, 501)
  edge.connection.close(1000)

  backend.sessions.get('ses_1')!.subscriberOverride = () => ({ kind: 'resync', reason: 'gap_unavailable', afterSeq: 0, latestSeq: 3 })
  await send(connection, { type: 'subscribe', sessionId: 'ses_1', afterSeq: 0 })
  frames = transport.take()
  assert.deepEqual(frames, [{ type: 'resync_required', sessionId: 'ses_1', reason: 'gap_unavailable', afterSeq: 0, latestSeq: 3 }])
  connection.close(1000)
})

test('unknown session subscribe closes the whole connection with 4404 after an error frame', async () => {
  const { backend } = seed(0)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_missing' })
  const frames = transport.take()
  assert.equal(frames.length, 1)
  assert.equal(frames[0].type, 'error')
  assert.equal(frames[0].error.code, 'not_found')
  assert.equal(frames[0].sessionId, 'ses_missing')
  assert.equal(frames[0].requestType, 'subscribe')
  assertWs('ErrorFrame', frames[0])
  assert.equal(transport.closed?.code, 4404)
  assert.equal(connection.isClosed, true)
})

test('a connection allows 16 subscriptions and rejects the 17th without closing', async () => {
  const sessions = Array.from({ length: 17 }, (_, i) => ({
    summary: { id: 'ses_' + String(i), title: 'S' + String(i), workspaceId: null, workspaceName: null, status: 'idle' as const, createdAt: 1000, updatedAt: 1000 },
    events: [],
  }))
  const backend = new FakeBackend({ sessions })
  const { connection, transport } = await ready(backend)
  for (let i = 0; i < 16; i += 1) {
    await send(connection, { type: 'subscribe', sessionId: 'ses_' + String(i) })
    const frames = transport.take()
    assert.equal(frames[0].type, 'subscribed')
  }
  assert.equal(connection.subscriptionCount, 16)
  await send(connection, { type: 'subscribe', sessionId: 'ses_16' })
  const rejected = transport.take()
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].type, 'error')
  assert.equal(rejected[0].error.code, 'rate_limited')
  assert.deepEqual(rejected[0].error.details, { reason: 'too_many_subscriptions', limit: 16 })
  assert.equal(rejected[0].sessionId, 'ses_16')
  assert.equal(rejected[0].requestType, 'subscribe')
  assert.equal(connection.subscriptionCount, 16)
  assert.equal(connection.isClosed, false)
  await send(connection, { type: 'ping', id: 'still-alive' })
  assert.equal(transport.take()[0].type, 'pong')
  // Resubscribing an existing session does not count as a new subscription and replaces its cursor.
  await send(connection, { type: 'subscribe', sessionId: 'ses_0', afterSeq: 0 })
  assert.equal(transport.take()[0].type, 'subscribed')
  assert.equal(connection.subscriptionCount, 16)
  connection.close(1000)
})

test('slow consumer termination: pending event over high-water marks triggers resync_required(slow_consumer)', async () => {
  const { backend } = seed(2)
  const { connection, transport } = await ready(backend, { outboundHighWaterBytes: 100, outboundHardLimitBytes: 1000, maxPendingEvents: 8 })
  await send(connection, { type: 'subscribe', sessionId: 'ses_1', afterSeq: 0 })
  assert.equal(transport.take().length, 3) // subscribed + 2 replay
  transport.buffered = 500 // client is not reading: above high-water, below hard limit
  backend.emitEvent('ses_1', { type: 'turn', ts: 4000, turnId: 'turn_3', status: 'started' })
  const frames = transport.take()
  assert.equal(frames.length, 1)
  assert.equal(frames[0].type, 'resync_required')
  assert.equal(frames[0].reason, 'slow_consumer')
  assert.equal(frames[0].afterSeq, 2)
  assert.equal(frames[0].latestSeq, 3)
  assertWs('ResyncRequiredFrame', frames[0])
  assert.equal(connection.subscriptionCount, 0)
  // No further persistent frames are attempted for the terminated subscription.
  backend.emitEvent('ses_1', { type: 'turn', ts: 4001, turnId: 'turn_4', status: 'started' })
  assert.deepEqual(transport.take(), [])
  // The connection itself stays usable once the client drains.
  transport.buffered = 0
  await send(connection, { type: 'ping', id: 'ok' })
  assert.equal(transport.take()[0].type, 'pong')
  connection.close(1000)
})

test('outbound hard limit closes the connection with 4429', async () => {
  const { backend } = seed(1)
  const { connection, transport } = await ready(backend, { outboundHighWaterBytes: 100, outboundHardLimitBytes: 500 })
  await send(connection, { type: 'subscribe', sessionId: 'ses_1', afterSeq: 1 })
  transport.take()
  transport.buffered = 600
  backend.emitEvent('ses_1', { type: 'turn', ts: 4000, turnId: 'turn_2', status: 'started' })
  assert.equal(transport.closed?.code, 4429)
  assert.equal(connection.isClosed, true)
})

test('delta frames are dropped under congestion without disturbing persistent events', async () => {
  const { backend } = seed(1)
  const { connection, transport } = await ready(backend, { outboundHighWaterBytes: 100, outboundHardLimitBytes: 1000 })
  await send(connection, { type: 'subscribe', sessionId: 'ses_1', afterSeq: 1 })
  transport.take()
  transport.buffered = 500
  backend.emitDelta('ses_1', { turnId: 'turn_2', messageId: 'a_2_1', delta: 'dropped' })
  assert.deepEqual(transport.take(), [])
  transport.buffered = 0
  backend.emitDelta('ses_1', { turnId: 'turn_2', messageId: 'a_2_1', delta: 'kept' })
  assert.equal(transport.take()[0].delta, 'kept')
  connection.close(1000)
})

class GatedBackend extends FakeBackend {
  gate: Promise<void> = Promise.resolve()
  release!: () => void
  override async subscribe(sessionId: string, afterSeq: number | undefined, listener: SubscriptionListener, maxReplay: number): Promise<SubscribeResult> {
    this.gate = new Promise<void>((resolve) => { this.release = resolve })
    const result = await super.subscribe(sessionId, afterSeq, listener, maxReplay)
    await this.gate
    return result
  }
}

test('events arriving while subscribe is pending are queued bounded and overflow with slow_consumer', async () => {
  const backend = new GatedBackend({
    sessions: [{ summary: { id: 'ses_1', title: 'One', workspaceId: null, workspaceName: null, status: 'idle', createdAt: 1000, updatedAt: 1000 }, events: [
      { seq: 1, type: 'turn', ts: 1001, turnId: 'turn_1', status: 'started' },
      { seq: 2, type: 'turn', ts: 1002, turnId: 'turn_2', status: 'started' },
    ] }],
  })
  const { connection, transport } = await ready(backend, { maxPendingEvents: 4, outboundHighWaterBytes: 100_000 })
  connection.handleMessage(JSON.stringify({ type: 'subscribe', sessionId: 'ses_1', afterSeq: 0 }), false)
  await new Promise((resolve) => setTimeout(resolve, 5))
  for (let i = 0; i < 6; i += 1) backend.emitEvent('ses_1', { type: 'turn', ts: 5000 + i, turnId: 'turn_x_' + String(i), status: 'started' })
  assert.deepEqual(transport.take(), [])
  backend.release()
  await connection.flush()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await connection.flush()
  const frames = transport.take()
  assert.equal(frames[0].type, 'subscribed')
  assert.deepEqual(frames.slice(1, 3).map((f) => f.type), ['event', 'event'])
  const last = frames.at(-1)
  assert.equal(last.type, 'resync_required')
  assert.equal(last.reason, 'slow_consumer')
  assert.equal(last.afterSeq, 2)
  assert.equal(last.latestSeq, 8)
  assert.equal(connection.subscriptionCount, 0)
  connection.close(1000)
})

test('out-of-order live event terminates the subscription with gap_unavailable', async () => {
  const { backend } = seed(3)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_1', afterSeq: 3 })
  transport.take()
  const subscriber = [...(backend.subscribers.get('ses_1') ?? [])][0]!
  subscriber.listener.onEvent({ seq: 5, type: 'turn', ts: 9000, turnId: 'turn_5', status: 'started' }, 5)
  const frames = transport.take()
  assert.equal(frames.length, 1)
  assert.equal(frames[0].type, 'resync_required')
  assert.equal(frames[0].reason, 'gap_unavailable')
  assert.equal(frames[0].afterSeq, 3)
  assert.equal(frames[0].latestSeq, 5)
  assert.equal(connection.subscriptionCount, 0)
  connection.close(1000)
})

test('session deletion removes the subscription, sends error(not_found) and keeps the connection open', async () => {
  const { backend } = seed(1)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_1' })
  transport.take()
  backend.deleteSession('ses_1')
  const frames = transport.take()
  assert.equal(frames.length, 1)
  assert.equal(frames[0].type, 'error')
  assert.equal(frames[0].error.code, 'not_found')
  assert.equal(frames[0].sessionId, 'ses_1')
  assert.equal(frames[0].requestType, undefined)
  assert.equal(connection.subscriptionCount, 0)
  await send(connection, { type: 'ping', id: 'p' })
  assert.equal(transport.take()[0].type, 'pong')
  connection.close(1000)
})

test('invalid frames produce error(invalid_request) and five violations close 1008', async () => {
  const { backend } = seed(0)
  const { connection, transport } = await ready(backend)
  await send(connection, 'not-json')
  assert.equal(transport.take()[0].error.code, 'invalid_request')
  await send(connection, { type: 'unknown' })
  assert.equal(transport.take()[0].requestType, 'unknown')
  await send(connection, { type: 'subscribe', sessionId: '' })
  assert.equal(transport.take()[0].requestType, 'subscribe')
  await send(connection, { type: 'subscribe', sessionId: 'x', afterSeq: -1 })
  assert.equal(transport.take()[0].error.code, 'invalid_request')
  await send(connection, { type: 'ping', id: 5 })
  assert.equal(transport.take()[0].requestType, 'ping')
  assert.equal(transport.closed?.code, 1008)
})

test('binary frames and hello after hello are protocol violations', async () => {
  const { backend } = seed(0)
  const { connection, transport } = await ready(backend)
  connection.handleMessage(Buffer.from('{}'), true)
  await connection.flush()
  assert.equal(transport.take()[0].error.code, 'invalid_request')
  await send(connection, { type: 'hello', protocolVersion: 1 })
  assert.equal(transport.take()[0].error.code, 'invalid_request')
  assert.equal(transport.closed, undefined)
  connection.close(1000)
})

test('frame flood closes the connection with 4429', async () => {
  const { backend } = seed(0)
  const { connection, transport } = await ready(backend, { maxFramesPerWindow: 3, frameWindowMs: 10_000 })
  await send(connection, { type: 'ping', id: '1' })
  await send(connection, { type: 'ping', id: '2' })
  // hello + two pings = 3 frames; the next one exceeds the window.
  await send(connection, { type: 'ping', id: '3' })
  assert.equal(transport.closed?.code, 4429)
})

test('no first frame closes with 4408 (hello timeout) and idle connections close 4408', async () => {
  const { backend } = seed(0)
  const noHello = make(backend, { helloTimeoutMs: 30, idleTimeoutMs: 5000 })
  noHello.connection.start()
  await new Promise((resolve) => setTimeout(resolve, 70))
  assert.equal(noHello.transport.closed?.code, 4408)

  const idle = make(backend, { helloTimeoutMs: 5000, idleTimeoutMs: 40 })
  idle.connection.start()
  await send(idle.connection, { type: 'hello', protocolVersion: 1 })
  await new Promise((resolve) => setTimeout(resolve, 15))
  await send(idle.connection, { type: 'ping', id: 'keep' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(idle.transport.closed, undefined, 'activity must reset the idle timer')
  await new Promise((resolve) => setTimeout(resolve, 60))
  const finalClose = idle.transport.closed as { code?: number } | undefined
  assert.equal(finalClose?.code, 4408)
})

test('close releases subscriptions and ignores later frames', async () => {
  const { backend } = seed(1)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_1' })
  assert.equal(connection.subscriptionCount, 1)
  transport.take()
  connection.close(1001, 'server_stopping')
  assert.equal(connection.subscriptionCount, 0)
  assert.equal(transport.closed?.code, 1001)
  assert.equal(backend.subscribers.get('ses_1')?.size ?? 0, 0)
  await send(connection, { type: 'ping', id: 'late' })
  assert.deepEqual(transport.take(), [])
})

test('transport closed underneath releases subscriptions without another close', async () => {
  const { backend } = seed(1)
  const { connection, transport } = await ready(backend)
  await send(connection, { type: 'subscribe', sessionId: 'ses_1' })
  assert.equal(connection.subscriptionCount, 1)
  connection.handleTransportClosed()
  assert.equal(connection.isClosed, true)
  assert.equal(connection.subscriptionCount, 0)
  assert.equal(transport.closed, undefined)
  assert.equal(backend.subscribers.get('ses_1')?.size ?? 0, 0)
  void tempDir
  void rm
})
