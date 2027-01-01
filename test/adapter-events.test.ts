import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyStoredEvent, assistantMessageIdOf, blocksToText, createMapperState, mapDshEvent, normalizePreview, turnIdOf } from '../src/relay/mapper.ts'
import { RelayEventStore } from '../src/relay/event-store.ts'
import type { DshWireEvent } from '../src/relay/dsh-types.ts'

function dsh(type: string, seq: number, data: unknown, time = 1_000_000 + seq): DshWireEvent {
  return { type, seq, time, data }
}

function texts(blocks: unknown): unknown {
  return blocks
}

test('user/message maps only human prompts with stable messageId, content and preview', () => {
  const state = createMapperState()
  const drafts = mapDshEvent(state, dsh('user/message', 0, {
    id: 'dsh_msg_1', role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }],
    source: { kind: 'user', rpcId: 'client-12345678' },
  }), 0)
  assert.equal(drafts.length, 2)
  assert.deepEqual(drafts[0], {
    type: 'message', ts: 1_000_000, messageId: 'dsh_msg_1', role: 'user', content: 'hello\nworld',
    status: 'complete', clientMessageId: 'client-12345678',
  })
  assert.deepEqual(drafts[1], { type: 'session', ts: 1_000_000, lastMessagePreview: 'hello world' })
  // Non-human user/message sources are injected context and never surface as chat messages.
  const injected = mapDshEvent(state, dsh('user/message', 1, { id: 'ctx', content: [{ type: 'text', text: 'x' }], source: { kind: 'runtime-context' } }), 0)
  assert.deepEqual(injected, [])
  // A short/invalid rpcId is not a clientMessageId.
  const other = createMapperState()
  const noClientId = mapDshEvent(other, dsh('user/message', 2, { id: 'm2', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user', rpcId: 'short' } }), 0)
  assert.equal((noClientId[0] as any).clientMessageId, undefined)
})

test('turn/start supplies turnId to following user and tool events', () => {
  const state = createMapperState()
  const turnStart = mapDshEvent(state, dsh('turn/start', 0, { turn: 1 }), 0)
  assert.deepEqual(turnStart, [
    { type: 'turn', ts: 1_000_000, turnId: 'turn_1', status: 'started' },
    { type: 'session', ts: 1_000_000, status: 'running' },
  ])
  const user = mapDshEvent(state, dsh('user/message', 1, { id: 'm1', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }), 0)
  assert.equal((user[0] as any).turnId, 'turn_1')
  const toolCall = mapDshEvent(state, dsh('tool/call', 2, { turn: 1, step: 1, callId: 'call_1', name: 'read_file', arguments: '{}' }), 0)
  assert.deepEqual(toolCall, [{ type: 'tool', ts: 1_000_002, toolId: 'call_1', name: 'read_file', title: 'read_file', status: 'started', turnId: 'turn_1' }])
})

test('assistant/message uses the deterministic turn/step messageId shared with stream deltas', () => {
  const state = createMapperState()
  const drafts = mapDshEvent(state, dsh('assistant/message', 5, {
    turn: 2, step: 1,
    message: { id: 'random-uuid-at-commit', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm-alpha' }, content: [{ type: 'reasoning', text: 'secret thoughts' }, { type: 'text', text: 'Hello' }] },
    stream: [],
  }), 0)
  assert.equal(assistantMessageIdOf(2, 1), 'a_2_1')
  assert.deepEqual(drafts, [
    { type: 'message', ts: 1_000_005, messageId: 'a_2_1', role: 'assistant', content: 'Hello', status: 'complete', turnId: 'turn_2', modelId: 'm-alpha' },
    { type: 'session', ts: 1_000_005, lastMessagePreview: 'Hello' },
  ])
  const interrupted = mapDshEvent(state, dsh('assistant/message', 6, {
    turn: 2, step: 2, interrupted: true,
    message: { id: 'x', content: [{ type: 'text', text: 'partial' }], source: { kind: 'model', provider: 'p', model: 'm-beta' } }, stream: [],
  }), 0)
  assert.equal((interrupted[0] as any).status, 'cancelled')
  assert.equal((interrupted[0] as any).modelId, 'm-beta')
})

test('assistant/attempt and unknown event types are consumed without emitting protocol events', () => {
  const state = createMapperState()
  assert.deepEqual(mapDshEvent(state, dsh('assistant/attempt', 0, { turn: 1, step: 1, stream: [] }), 0), [])
  assert.deepEqual(mapDshEvent(state, dsh('request/header', 1, { header: {} }), 0), [])
  assert.deepEqual(mapDshEvent(state, dsh('future/unknown-event', 2, { anything: true }), 0), [])
  assert.deepEqual(mapDshEvent(state, dsh('tool/call', 3, { turn: 1, callId: '', name: 'x' }), 0), [])
})

test('tool/result maps started tools to completed or failed with a non-sensitive summary', () => {
  const state = createMapperState()
  mapDshEvent(state, dsh('tool/call', 0, { turn: 1, step: 1, callId: 'call_1', name: 'read_file', arguments: '{"path":"secret"}' }), 0)
  const ok = mapDshEvent(state, dsh('tool/result', 1, { turn: 1, step: 1, message: { toolCallId: 'call_1', content: [{ type: 'text', text: 'sensitive file content' }] } }), 0)
  assert.deepEqual(ok, [{ type: 'tool', ts: 1_000_001, toolId: 'call_1', name: 'read_file', title: 'read_file', status: 'completed', turnId: 'turn_1' }])
  assert.equal(JSON.stringify(ok).includes('secret'), false)
  const failed = mapDshEvent(state, dsh('tool/result', 2, { turn: 1, step: 1, message: { toolCallId: 'call_1', isError: true, content: [] }, error: { name: 'ToolError', code: 'E_NOENT', reason: 'sensitive reason' } }), 0)
  assert.deepEqual(failed, [{ type: 'tool', ts: 1_000_002, toolId: 'call_1', name: 'read_file', title: 'read_file', status: 'failed', turnId: 'turn_1', summary: 'Failed: E_NOENT' }])
  const unknownCall = mapDshEvent(state, dsh('tool/result', 3, { turn: 1, message: { toolCallId: 'call_9', content: [] } }), 0)
  assert.equal((unknownCall[0] as any).name, 'tool')
  assert.equal((unknownCall[0] as any).title, 'Tool')
})

test('turn/end maps every DSH end reason to a protocol status and updates session status only on change', () => {
  const cases: [string, any, string, string | undefined, string][] = [
    ['completed', { kind: 'completed' }, 'completed', undefined, 'idle'],
    ['aborted', { kind: 'aborted', reason: { kind: 'user' } }, 'cancelled', undefined, 'idle'],
    ['error', { kind: 'error', error: { code: 'E_NET', message: 'boom' } }, 'failed', 'E_NET', 'error'],
    ['blocked', { kind: 'blocked' }, 'failed', 'blocked', 'error'],
    ['max-tokens', { kind: 'max-tokens' }, 'completed', undefined, 'idle'],
    ['interrupted', { kind: 'interrupted' }, 'failed', 'interrupted', 'error'],
    ['forked', { kind: 'forked' }, 'cancelled', undefined, 'idle'],
  ]
  for (const [kind, reason, status, errorCode, sessionStatus] of cases) {
    const state = createMapperState()
    mapDshEvent(state, dsh('turn/start', 0, { turn: 1 }), 0)
    const drafts = mapDshEvent(state, dsh('turn/end', 1, { turn: 1, reason }), 0)
    assert.equal(drafts.length, 2, kind)
    const turn = drafts[0] as any
    assert.equal(turn.type, 'turn')
    assert.equal(turn.status, status)
    assert.equal(turn.errorCode, errorCode)
    assert.deepEqual(drafts[1], { type: 'session', ts: 1_000_001, status: sessionStatus })
    // A second identical end status does not emit another session event.
    const again = mapDshEvent(state, dsh('turn/end', 2, { turn: 1, reason }), 0)
    assert.equal(again.length, 1)
    assert.equal((again[0] as any).type, 'turn')
  }
})

test('turn/end error without a code falls back to a generic errorCode', () => {
  const state = createMapperState()
  mapDshEvent(state, dsh('turn/start', 0, { turn: 1 }), 0)
  const drafts = mapDshEvent(state, dsh('turn/end', 1, { turn: 1, reason: { kind: 'error', error: {} } }), 0)
  assert.equal((drafts[0] as any).errorCode, 'error')
})

test('session/title and preview updates are emitted only when values change', () => {
  const state = createMapperState()
  const title = mapDshEvent(state, dsh('session/title', 0, { title: '  My session  ', messageSeqs: [], source: { kind: 'user' } }), 0)
  assert.deepEqual(title, [{ type: 'session', ts: 1_000_000, title: 'My session' }])
  assert.deepEqual(mapDshEvent(state, dsh('session/title', 1, { title: '' }), 0), [])
  const longTitle = mapDshEvent(state, dsh('session/title', 2, { title: 'x'.repeat(600) }), 0)
  assert.equal((longTitle[0] as any).title.length, 500)
  const user = mapDshEvent(state, dsh('user/message', 3, { id: 'u', content: [{ type: 'text', text: 'same' }], source: { kind: 'user' } }), 0)
  assert.equal(user.length, 2)
  const assistant = mapDshEvent(state, dsh('assistant/message', 4, { turn: 1, step: 1, message: { content: [{ type: 'text', text: '   ' }] }, stream: [] }), 0)
  // whitespace-only preview clears the previous preview with null
  assert.deepEqual(assistant[1], { type: 'session', ts: 1_000_004, lastMessagePreview: null })
})

test('own synthesized clientMessageId is skipped when the DSH user/message later arrives', () => {
  const state = createMapperState()
  state.ownClientMessageIds.add('client-12345678')
  const drafts = mapDshEvent(state, dsh('user/message', 0, { id: 'dsh_m', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user', rpcId: 'client-12345678' } }), 0)
  assert.deepEqual(drafts, [])
  const other = mapDshEvent(state, dsh('user/message', 1, { id: 'dsh_m2', content: [{ type: 'text', text: 'again' }], source: { kind: 'user', rpcId: 'client-87654321' } }), 0)
  assert.equal(other.length, 2)
})

test('applyStoredEvent rebuilds mapper state from persisted protocol events', () => {
  const state = createMapperState()
  applyStoredEvent(state, { seq: 1, type: 'message', ts: 1, messageId: 'u_c-12345678', role: 'user', content: 'hi', status: 'complete', clientMessageId: 'c-12345678' })
  applyStoredEvent(state, { seq: 2, type: 'session', ts: 1, lastMessagePreview: 'hi' })
  applyStoredEvent(state, { seq: 3, type: 'turn', ts: 1, turnId: 'turn_4', status: 'started' })
  applyStoredEvent(state, { seq: 4, type: 'tool', ts: 1, toolId: 'call_x', name: 'bash', title: 'bash', status: 'started' })
  applyStoredEvent(state, { seq: 5, type: 'session', ts: 1, status: 'running' })
  assert.equal(state.ownClientMessageIds.has('c-12345678'), true)
  assert.equal(state.lastPreview, 'hi')
  assert.equal(state.currentTurn, 4)
  assert.equal(state.lastTurnStatus, 'started')
  assert.equal(state.lastStatus, 'running')
  assert.equal(state.tools.get('call_x')?.name, 'bash')
  applyStoredEvent(state, { seq: 6, type: 'turn', ts: 1, turnId: 'turn_4', status: 'completed' })
  assert.equal(state.currentTurn, null)
  assert.equal(state.lastTurnStatus, 'completed')
  applyStoredEvent(state, { seq: 7, type: 'session', ts: 1, lastMessagePreview: null })
  assert.equal(state.lastPreview, null)
})

test('helpers normalize previews and blocks', () => {
  assert.equal(normalizePreview('  a\n\n b  '), 'a b')
  assert.equal(normalizePreview('   '), null)
  assert.equal(normalizePreview('x'.repeat(250))?.length, 200)
  assert.equal(blocksToText([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(blocksToText('nonsense'), '')
  assert.equal(turnIdOf(3), 'turn_3')
})

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relay-store-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

async function appendDsh(store: RelayEventStore, event: DshWireEvent): Promise<void> {
  await store.appendDrafts(mapDshEvent(store.state, event, 0), event.seq)
}

test('relay event store assigns contiguous seq from 1, persists wrappers and reloads identically', async () => {
  await withTemp(async (dir) => {
    const file = path.join(dir, 'events', 'session.jsonl')
    const store = new RelayEventStore(file, 'ses_01')
    await store.init()
    await appendDsh(store, dsh('turn/start', 0, { turn: 1 }))
    await appendDsh(store, dsh('user/message', 1, { id: 'm1', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
    await appendDsh(store, dsh('assistant/message', 2, { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'hi there' }], source: { model: 'm' } }, stream: [] }))
    await appendDsh(store, dsh('unknown/event', 3, {}))
    await appendDsh(store, dsh('turn/end', 4, { turn: 1, reason: { kind: 'completed' } }))
    assert.deepEqual(store.events.map(e => e.seq), [1, 2, 3, 4, 5, 6, 7, 8])
    assert.deepEqual(store.events.map(e => e.type), ['turn', 'session', 'message', 'session', 'message', 'session', 'turn', 'session'])
    assert.equal(store.lastDshSeq, 4)
    const kinds = store.events.map(e => e.type === 'session' ? (e as any).status ?? ((e as any).lastMessagePreview !== undefined ? 'preview' : 'title') : e.type)
    assert.deepEqual(kinds, ['turn', 'running', 'message', 'preview', 'message', 'preview', 'turn', 'idle'])
    assert.equal(store.events[0]!.seq, 1)

    const raw = await readFile(file, 'utf8')
    const lines = raw.trim().split('\n')
    assert.equal(JSON.parse(lines[0]!).format, 1)
    assert.equal(JSON.parse(lines[1]!).d, 0)
    assert.equal(JSON.parse(lines[2]!).d, 0)
    assert.equal(JSON.parse(lines[3]!).d, 1)

    const reloaded = new RelayEventStore(file, 'ses_01')
    await reloaded.init()
    assert.deepEqual(reloaded.events, store.events)
    assert.equal(reloaded.lastDshSeq, 4)
    assert.equal(reloaded.state.lastStatus, 'idle')
    assert.equal(reloaded.state.lastTurnStatus, 'completed')
    assert.equal(reloaded.state.lastPreview, 'hi there')
    assert.equal(reloaded.state.currentTurn, null)
    // New DSH events continue after the persisted cursor.
    await appendDsh(reloaded, dsh('turn/start', 5, { turn: 2 }))
    assert.equal(reloaded.latestSeq, 10)
    assert.equal(reloaded.lastDshSeq, 5)
  })
})

test('synthetic events (d=null) do not advance the DSH cursor and preserve protocol seq', async () => {
  await withTemp(async (dir) => {
    const store = new RelayEventStore(path.join(dir, 's.jsonl'), 'ses_02')
    await store.init()
    await appendDsh(store, dsh('turn/start', 7, { turn: 3 }))
    const synthetic = await store.appendDrafts([
      { type: 'message', ts: 5_000, messageId: 'u_client-12345678', role: 'user', content: 'queued', status: 'complete', clientMessageId: 'client-12345678' },
      { type: 'session', ts: 5_000, lastMessagePreview: 'queued' },
    ], null)
    assert.deepEqual(synthetic.map(e => e.seq), [3, 4])
    assert.equal(store.lastDshSeq, 7)
    assert.equal(store.state.ownClientMessageIds.has('client-12345678'), true)
    assert.equal(store.state.lastPreview, 'queued')
    // A late DSH user/message for the same prompt is skipped by the mapper.
    const late = mapDshEvent(store.state, dsh('user/message', 8, { id: 'm', content: [{ type: 'text', text: 'queued' }], source: { kind: 'user', rpcId: 'client-12345678' } }), 0)
    assert.deepEqual(late, [])
    assert.deepEqual(store.tail(2).map(e => e.seq), [3, 4])
    assert.deepEqual(store.after(2, 10).map(e => e.seq), [3, 4])
    assert.deepEqual(store.before(3, 10).map(e => e.seq), [1, 2])
    assert.deepEqual(store.before(99, 1).map(e => e.seq), [4])
    assert.equal(store.eventsAfter(3).length, 1)
  })
})

test('unmapped DSH events and empty drafts advance and persist the cursor marker', async () => {
  await withTemp(async (dir) => {
    const file = path.join(dir, 'cursor.jsonl')
    const store = new RelayEventStore(file, 'ses_cursor')
    await store.init()
    assert.equal(store.lastDshSeq, -1)
    // Unknown event at seq 0 emits nothing but consumes seq 0.
    assert.deepEqual(mapDshEvent(store.state, dsh('future/unknown', 0, {}), 0), [])
    const none = await store.appendDrafts([], 0)
    assert.deepEqual(none, [])
    assert.equal(store.lastDshSeq, 0)
    assert.equal(store.events.length, 0)
    const raw = await readFile(file, 'utf8')
    assert.deepEqual(JSON.parse(raw.trim().split('\n')[1]!).cursor, 0)
    // Appending the same cursor again is a no-op (no extra write).
    await store.appendDrafts([], 0)
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 2)

    const reloaded = new RelayEventStore(file, 'ses_cursor')
    await reloaded.init()
    assert.equal(reloaded.lastDshSeq, 0)
    assert.equal(reloaded.events.length, 0)
    assert.deepEqual(await reloaded.appendDrafts([], 1), [])
    assert.equal(reloaded.lastDshSeq, 1)
    // A mapped event after consumed unknown events gets protocol seq 1 and dshSeq 2.
    await appendDsh(reloaded, dsh('turn/start', 2, { turn: 1 }))
    assert.deepEqual(reloaded.events.map(e => e.seq), [1, 2])
    assert.equal(reloaded.lastDshSeq, 2)
    const third = new RelayEventStore(file, 'ses_cursor')
    await third.init()
    assert.equal(third.lastDshSeq, 2)
    assert.deepEqual(third.events, reloaded.events)
    // Cursor markers after the last mapped event survive a reload too.
    await third.appendDrafts([], 5)
    const fourth = new RelayEventStore(file, 'ses_cursor')
    await fourth.init()
    assert.equal(fourth.lastDshSeq, 5)
    assert.deepEqual(fourth.events, reloaded.events)
  })
})

test('corrupted relay log is moved aside and rebuilt from scratch', async () => {
  await withTemp(async (dir) => {
    const file = path.join(dir, 'c.jsonl')
    await writeFile(file, '{"format":1}\nnot json\n{"d":0,"e":{"seq":2,"type":"turn"}}\n')
    const store = new RelayEventStore(file, 'ses_x')
    await store.init()
    assert.equal(store.events.length, 0)
    assert.equal(store.lastDshSeq, -1)
    const files = await readFile(file, 'utf8').catch(() => '')
    assert.equal(files, '')
  })
})

test('a torn trailing line is tolerated and earlier events survive', async () => {
  await withTemp(async (dir) => {
    const file = path.join(dir, 't.jsonl')
    const first = new RelayEventStore(file, 'ses_t')
    await first.init()
    await appendDsh(first, dsh('turn/start', 0, { turn: 1 }))
    const raw = await readFile(file, 'utf8')
    await writeFile(file, raw + '{"d":1,"e":{"seq":3')
    const second = new RelayEventStore(file, 'ses_t')
    await second.init()
    assert.equal(second.events.length, 2)
    assert.equal(second.lastDshSeq, 0)
  })
})
