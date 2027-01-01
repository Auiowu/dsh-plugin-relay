import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BackendError } from '../src/errors.ts'
import { IdempotencyStore } from '../src/store/idempotency-store.ts'
import { DshBackend, type DshAgent, type DshModelCatalog, type DshServices, type DshSessionSummary } from '../src/relay/dsh-backend.ts'
import type { DshModelSelection, DshSessionState, DshStreamFrame, DshWireEvent } from '../src/relay/dsh-types.ts'
import type { SubscriptionListener } from '../src/backend.ts'
import type { MessageEvent, SessionEvent, SnapshotResponse } from '../src/protocol.ts'
import { loadContract } from './contract.ts'
import { MemoryLogger } from './helpers.ts'

const contract = await loadContract()

class AsyncQueue<T> {
  private items: T[] = []
  private waiters: ((result: IteratorResult<T>) => void)[] = []
  private closed = false
  push(value: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value, done: false })
    else this.items.push(value)
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as unknown as T, done: true })
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length > 0) { yield this.items.shift() as T; continue }
      if (this.closed) return
      const next = await new Promise<IteratorResult<T>>((resolve) => { this.waiters.push(resolve) })
      if (next.done) return
      yield next.value
    }
  }
}

interface FakeSession {
  id: string
  summary: DshSessionSummary
  header: { id: string; createdAt: number }
  title?: string
  events: DshWireEvent[]
  state: DshSessionState
  selection?: DshModelSelection
  live: boolean
  selectCalls: DshModelSelection[]
  eventObservers: Set<AsyncQueue<{ type: 'ready' } | { type: 'event'; event: DshWireEvent }>>
  stateObservers: Set<AsyncQueue<DshSessionState>>
}

function dshEvent(type: string, data: unknown, time?: number): { type: string; data: unknown; time?: number } {
  return time === undefined ? { type, data } : { type, data, time }
}

/** Minimal fake DSH Host services; no real profile, Cordis or network is involved. */
class FakeDsh {
  readonly sessions = new Map<string, FakeSession>()
  readonly workspaces: { id: string; title: string; sessionIds: string[] }[] = []
  readonly prompts: { requestId: string; sessionId: string; mode: string; content: { type: string; text: string }[] }[] = []
  readonly cancels: string[] = []
  readonly resolveCalls: string[] = []
  readonly catalog: DshModelCatalog
  defaultSelection: DshModelSelection = { provider: 'prov', model: 'm-alpha', reasoningEffort: 'medium' }
  readonly services: DshServices
  private readonly logger = new MemoryLogger()

  constructor() {
    this.catalog = {
      default: { provider: 'prov', model: 'm-alpha', reasoningEffort: 'medium' },
      groups: [{
        id: 'prov', name: 'Provider',
        models: [
          { id: 'm-alpha', name: 'Alpha', description: 'Primary test model', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
          { id: 'm-beta', name: 'Beta' },
        ],
      }],
    }
    const self = this
    const notFound = (): never => { throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }) }
    const controller: any = {
      list: async () => ({ items: [...self.sessions.values()].map(s => structuredClone(s.summary)) }),
      observeEvent: (request: { address: { sessionId: string } }, signal: AbortSignal) => self.observeEvents(request.address.sessionId, signal),
      observeState: (request: { sessionId: string }, signal: AbortSignal) => self.observeState(request.sessionId, signal),
      state: async (request: { sessionId: string }) => structuredClone(self.require(request.sessionId).state),
      projections: async (request: { sessionId: string }) => {
        const s = self.sessions.get(request.sessionId)
        if (s === undefined) notFound()
        return { kind: 'sequenced', values: { modelSelection: { next: s!.selection ?? null, lastUsed: s!.selection ?? null } } }
      },
      prompt: async (request: { requestId: string; sessionId: string; mode: 'queue' | 'steer'; content: { type: 'text'; text: string }[] }, _signal: AbortSignal) => {
        if (!self.sessions.has(request.sessionId)) notFound()
        self.prompts.push({ requestId: request.requestId, sessionId: request.sessionId, mode: request.mode, content: structuredClone(request.content) })
        return { accepted: true as const }
      },
      cancel: (request: { sessionId: string }) => {
        if (!self.sessions.has(request.sessionId)) notFound()
        self.cancels.push(request.sessionId)
        return { accepted: true as const }
      },
      resolveAgent: async (sessionId: string) => {
        self.resolveCalls.push(sessionId)
        const s = self.sessions.get(sessionId)
        if (s === undefined) return { error: { code: 'session/not-found' } }
        s.live = true
        return { agent: self.agentFor(s) }
      },
      // These must never be called: selectModel would also save the user's global default.
      selectModel: async () => { throw new Error('sessionController.selectModel must not be called by the plugin') },
    }
    this.services = {
      sessionController: controller,
      sessionQuery: {
        readSession: async (sessionId: string) => {
          const s = self.sessions.get(sessionId)
          if (s === undefined) notFound()
          return { events: s!.events.map(e => structuredClone(e)) }
        },
        listSessions: async () => [...self.sessions.values()].map(s => ({ header: { id: s.header.id, createdAt: s.header.createdAt } })),
        readTitleSnapshots: async (ids: string[]) => ids.map((sessionId) => {
          const s = self.sessions.get(sessionId)
          let title = s?.title
          for (const event of s?.events ?? []) {
            if (event.type === 'session/title' && typeof (event.data as { title?: unknown })?.title === 'string') title = (event.data as { title: string }).title
          }
          if (title === undefined) return { sessionId, status: 'fulfilled' as const, value: {} }
          return { sessionId, status: 'fulfilled' as const, value: { title: { title } } }
        }),
      },
      workspaceRegistry: { list: () => self.workspaces.map(w => ({ id: w.id, title: w.title, sessionIds: [...w.sessionIds] })) },
      modelController: { catalog: async () => structuredClone(self.catalog) },
      agents: { get: (sessionId: string) => { const s = self.sessions.get(sessionId); return s !== undefined && s.live ? self.agentFor(s) : undefined } },
      agentDefaultModel: { currentSelection: () => ({ ...self.defaultSelection }) },
    }
  }

  private agentFor(s: FakeSession): DshAgent {
    return {
      id: s.id,
      model: {
        current: () => (s.selection === undefined ? undefined : { ...s.selection }),
        select: (selection: DshModelSelection) => {
          s.selectCalls.push({ ...selection })
          s.selection = { ...selection }
        },
      },
    }
  }

  require(id: string): FakeSession {
    const s = this.sessions.get(id)
    if (s === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    return s
  }

  addSession(input: { id: string; title?: string; createdAt?: number; updatedAt?: number; running?: boolean; origin?: string; workspaceId?: string; events?: { type: string; data: unknown; time?: number }[]; selection?: DshModelSelection; state?: Partial<DshSessionState> }): FakeSession {
    const createdAt = input.createdAt ?? 100_000
    const s: FakeSession = {
      id: input.id,
      summary: {
        sessionId: input.id, updatedAt: input.updatedAt ?? createdAt, running: input.running ?? false, blank: false,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
      },
      header: { id: input.id, createdAt },
      title: input.title,
      events: [],
      state: { cursor: 0, active: false, running: input.running ?? false, queue: null, pendingInput: [], ...(input.state ?? {}) },
      selection: input.selection,
      live: false,
      selectCalls: [],
      eventObservers: new Set(),
      stateObservers: new Set(),
    }
    this.sessions.set(input.id, s)
    for (const event of input.events ?? []) {
      const full = { ...event, seq: s.events.length, time: event.time ?? 1000 + s.events.length } as DshWireEvent
      s.events.push(full)
    }
    if (input.workspaceId !== undefined) {
      let workspace = this.workspaces.find(w => w.id === input.workspaceId)
      if (workspace === undefined) { workspace = { id: input.workspaceId, title: input.workspaceId === 'ws_work' ? 'Work' : 'Personal', sessionIds: [] }; this.workspaces.push(workspace) }
      workspace.sessionIds.push(input.id)
    }
    return s
  }

  push(sessionId: string, event: { type: string; data: unknown; time?: number }, notify = true): DshWireEvent {
    const s = this.require(sessionId)
    const full = { ...event, seq: s.events.length, time: event.time ?? 1000 + s.events.length } as DshWireEvent
    s.events.push(full)
    s.summary.updatedAt = Math.max(s.summary.updatedAt, full.time)
    if (notify) for (const queue of [...s.eventObservers]) queue.push({ type: 'event', event: structuredClone(full) })
    return full
  }

  setState(sessionId: string, patch: Partial<DshSessionState>): void {
    const s = this.require(sessionId)
    s.state = { ...s.state, ...patch }
    s.summary.running = s.state.running
    for (const queue of [...s.stateObservers]) queue.push(structuredClone(s.state))
  }

  private async *observeEvents(sessionId: string, signal: AbortSignal): AsyncIterable<{ type: 'ready' } | { type: 'event'; event: DshWireEvent }> {
    const s = this.sessions.get(sessionId)
    if (s === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    const queue = new AsyncQueue<{ type: 'ready' } | { type: 'event'; event: DshWireEvent }>()
    s.eventObservers.add(queue)
    const onAbort = (): void => { queue.close(); s.eventObservers.delete(queue) }
    signal.addEventListener('abort', onAbort, { once: true })
    yield { type: 'ready' }
    try { for await (const frame of queue) yield frame } finally { signal.removeEventListener('abort', onAbort); s.eventObservers.delete(queue); queue.close() }
  }

  private async *observeState(sessionId: string, signal: AbortSignal): AsyncIterable<DshSessionState> {
    const s = this.sessions.get(sessionId)
    if (s === undefined) throw Object.assign(new Error('session not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    const queue = new AsyncQueue<DshSessionState>()
    s.stateObservers.add(queue)
    const onAbort = (): void => { queue.close(); s.stateObservers.delete(queue) }
    signal.addEventListener('abort', onAbort, { once: true })
    queue.push(structuredClone(s.state))
    try { for await (const state of queue) yield state } finally { signal.removeEventListener('abort', onAbort); s.stateObservers.delete(queue); queue.close() }
  }

  observerCount(sessionId: string): number {
    const s = this.sessions.get(sessionId)
    return s === undefined ? 0 : s.eventObservers.size + s.stateObservers.size
  }
}

async function waitFor<T>(fn: () => Promise<T | undefined | false | null> | T | undefined | false | null, label = 'condition', timeoutMs = 3000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (value !== undefined && value !== false && value !== null) return value as T
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('timed out waiting for ' + label)
}

async function makeBackend(dir: string, dsh: FakeDsh, logger = new MemoryLogger()): Promise<{ backend: DshBackend; idempotency: IdempotencyStore }> {
  const idempotency = new IdempotencyStore(path.join(dir, 'idempotency.json'), logger)
  await idempotency.init()
  const backend = new DshBackend({ services: dsh.services, dataDir: dir, serverName: 'Fake Workstation', idempotency, logger })
  return { backend, idempotency }
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-relay-backend-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

function standardEvents(): { type: string; data: unknown; time?: number }[] {
  return [
    dshEvent('turn/start', { turn: 1 }, 1100),
    dshEvent('user/message', { id: 'dsh_user_1', role: 'user', content: [{ type: 'text', text: 'check the README' }], source: { kind: 'user' } }, 1101),
    dshEvent('assistant/message', { turn: 1, step: 1, message: { id: 'dsh_assistant_1', role: 'assistant', content: [{ type: 'text', text: 'Looking now' }], source: { kind: 'model', provider: 'prov', model: 'm-alpha' } }, stream: [] }, 1102),
    dshEvent('tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'read_file', arguments: '{"path":"README.md"}' }, 1103),
    dshEvent('tool/result', { turn: 1, step: 1, message: { toolCallId: 'call_1', content: [{ type: 'text', text: 'file body' }] } }, 1104),
    dshEvent('session/title', { title: 'Readme review', messageSeqs: [1], source: { kind: 'provider' } }, 1105),
    dshEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 1106),
  ]
}

test('fake DSH: list summarises sessions with createdAt, title, workspace and hides subagents', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_01', title: 'Readme review', createdAt: 50_000, updatedAt: 60_000, running: true, workspaceId: 'ws_work' })
    dsh.addSession({ id: 'ses_hidden', title: 'Child', createdAt: 51_000, updatedAt: 52_000, origin: 'subagent' })
    dsh.addSession({ id: 'ses_03', createdAt: 40_000, updatedAt: 45_000 })
    const { backend } = await makeBackend(dir, dsh)
    const summaries = await backend.listSessionSummaries()
    assert.deepEqual(summaries.map(s => s.id), ['ses_01', 'ses_03'])
    const first = summaries[0]!
    assert.equal(first.createdAt, 50_000)
    assert.equal(first.title, 'Readme review')
    assert.equal(first.workspaceId, 'ws_work')
    assert.equal(first.workspaceName, 'Work')
    assert.equal(first.status, 'running')
    const bare = summaries[1]!
    assert.equal(bare.workspaceId, null)
    assert.equal(bare.workspaceName, null)
    assert.equal(bare.status, 'idle')
    assert.equal(bare.title, '')
    assert.deepEqual(await backend.listWorkspaces(), [{ id: 'ws_work', name: 'Work' }])
    backend.dispose()
  })
})

test('fake DSH: snapshot maps the DSH log to contiguous protocol events and derives real options/settings', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_01', title: 'Initial', createdAt: 1000, updatedAt: 2000, workspaceId: 'ws_work', events: standardEvents(), selection: { provider: 'prov', model: 'm-alpha', reasoningEffort: 'medium' } })
    const { backend } = await makeBackend(dir, dsh)
    const snapshot = await backend.getSnapshot('ses_01', 50)
    if (contract) assert.deepEqual(contract.validate('rest', 'SnapshotResponse', snapshot), [])
    assert.equal(snapshot.session.id, 'ses_01')
    assert.equal(snapshot.session.title, 'Readme review')
    assert.equal(snapshot.session.status, 'idle')
    assert.equal(snapshot.session.createdAt, 1000)
    assert.equal(snapshot.session.workspaceId, 'ws_work')
    assert.equal(snapshot.latestSeq, snapshot.events.length)
    assert.equal(snapshot.oldestSeq, 1)
    assert.equal(snapshot.hasMoreBefore, false)
    assert.deepEqual(snapshot.events.map(e => e.seq), snapshot.events.map((_, i) => i + 1))
    assert.equal(snapshot.events.at(-1)!.seq, snapshot.latestSeq)
    const types = snapshot.events.map(e => e.type)
    assert.ok(types.includes('message') && types.includes('tool') && types.includes('turn') && types.includes('session'))
    const assistant = snapshot.events.find(e => e.type === 'message' && (e as MessageEvent).role === 'assistant') as MessageEvent
    assert.equal(assistant.messageId, 'a_1_1')
    assert.equal(assistant.content, 'Looking now')
    assert.equal(assistant.modelId, 'm-alpha')
    assert.deepEqual(snapshot.settings, { modelId: 'prov/m-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null })
    const tail = await backend.getSnapshot('ses_01', 2)
    assert.equal(tail.events.length, 2)
    assert.equal(tail.events.at(-1)!.seq, tail.latestSeq)
    assert.equal(tail.oldestSeq, tail.events[0]!.seq)
    assert.equal(tail.hasMoreBefore, true)

    const page = await backend.getSessionEvents('ses_01', { afterSeq: 2, limit: 2 })
    assert.deepEqual(page.events.map(e => e.seq), [3, 4])
    assert.equal(page.latestSeq, snapshot.latestSeq)
    assert.equal(page.hasMoreBefore, true)
    const before = await backend.getSessionEvents('ses_01', { beforeSeq: 3, limit: 10 })
    assert.deepEqual(before.events.map(e => e.seq), [1, 2])
    assert.equal(before.hasMoreBefore, false)
    const ahead = await backend.getSessionEvents('ses_01', { afterSeq: 999, limit: 10 })
    assert.deepEqual(ahead.events, [])
    assert.equal(ahead.hasMoreBefore, false)
    await assert.rejects(backend.getSnapshot('missing', 10), (error: unknown) => error instanceof BackendError && error.code === 'not_found')

    const options = await backend.getOptions()
    if (contract) assert.deepEqual(contract.validate('rest', 'OptionsResponse', options), [])
    assert.equal(options.models.supported, true)
    assert.equal(options.models.defaultModelId, 'prov/m-alpha')
    assert.deepEqual(options.models.options.map(m => m.id), ['prov/m-alpha', 'prov/m-beta'])
    assert.deepEqual(options.models.options[0]!.reasoning, { supported: true, options: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }], defaultOptionId: 'medium' })
    assert.deepEqual(options.models.options[1]!.reasoning, { supported: false, options: [], defaultOptionId: null })
    assert.deepEqual(options.team, { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } })
    assert.deepEqual(await backend.getCapabilities(), { models: true, reasoning: true, team: false, teamParallelLimit: false })
    backend.dispose()
  })
})

test('fake DSH: prompt uses requestId=clientMessageId, synthesizes the user message and stays idempotent across restarts', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_01', createdAt: 1000, updatedAt: 2000, events: [dshEvent('turn/start', { turn: 1 }, 1100), dshEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 1101)], selection: { provider: 'prov', model: 'm-alpha', reasoningEffort: 'medium' } })
    const first = await makeBackend(dir, dsh)
    const before = await first.backend.getSnapshot('ses_01', 50)
    const clientMessageId = 'c-2d0e8f5a-77'
    const accepted = await first.backend.sendMessage('ses_01', clientMessageId, 'hello agent')
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.messageId, 'u_' + clientMessageId)
    assert.equal(accepted.seq, before.latestSeq + 1)
    assert.equal(dsh.prompts.length, 1)
    assert.equal(dsh.prompts[0]!.requestId, clientMessageId)
    assert.equal(dsh.prompts[0]!.sessionId, 'ses_01')
    assert.equal(dsh.prompts[0]!.mode, 'queue')
    assert.deepEqual(dsh.prompts[0]!.content, [{ type: 'text', text: 'hello agent' }])

    // DSH later logs its own user/message with source.rpcId = the request id; it must not duplicate the message.
    dsh.push('ses_01', dshEvent('user/message', { id: 'dsh_user_x', role: 'user', content: [{ type: 'text', text: 'hello agent' }], source: { kind: 'user', rpcId: clientMessageId } }, 1200))
    await waitFor(async () => {
      const page = await first.backend.getSessionEvents('ses_01', { afterSeq: 0, limit: 200 })
      return page.events.some(e => e.type === 'message' && (e as MessageEvent).clientMessageId === clientMessageId)
    }, 'synthetic user message')
    await new Promise((resolve) => setTimeout(resolve, 30))
    const after = await first.backend.getSessionEvents('ses_01', { afterSeq: 0, limit: 200 })
    const userMessages = after.events.filter(e => e.type === 'message' && (e as MessageEvent).clientMessageId === clientMessageId)
    assert.equal(userMessages.length, 1)
    assert.equal((userMessages[0] as MessageEvent).messageId, 'u_' + clientMessageId)
    assert.equal(after.events.at(-1)!.seq, after.latestSeq)

    const retry = await first.backend.sendMessage('ses_01', clientMessageId, 'hello agent')
    assert.deepEqual(retry, accepted)
    assert.equal(dsh.prompts.length, 1)
    await assert.rejects(first.backend.sendMessage('ses_01', clientMessageId, 'different text'), (error: unknown) => error instanceof BackendError && error.code === 'conflict')
    assert.equal(dsh.prompts.length, 1)

    const snapshotBeforeRestart = await first.backend.getSnapshot('ses_01', 200)
    first.backend.dispose()
    const raw = await readFile(path.join(dir, 'idempotency.json'), 'utf8')
    assert.equal(raw.includes('hello agent'), true) // dedupe stores text to compare retries
    const second = await makeBackend(dir, dsh)
    const persistedRetry = await second.backend.sendMessage('ses_01', clientMessageId, 'hello agent')
    assert.deepEqual(persistedRetry, accepted)
    assert.equal(dsh.prompts.length, 1, 'prompt must not be sent again after restart')
    const snapshotAfterRestart = await second.backend.getSnapshot('ses_01', 200)
    assert.deepEqual(snapshotAfterRestart.events, snapshotBeforeRestart.events)
    assert.equal(snapshotAfterRestart.latestSeq, snapshotBeforeRestart.latestSeq)
    second.backend.dispose()
  })
})

test('fake DSH: approval-pending sessions report awaiting_action and reject sends until resolved', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_01', createdAt: 1000, updatedAt: 2000, state: { running: true, active: true } })
    const { backend } = await makeBackend(dir, dsh)
    await backend.getSnapshot('ses_01', 10)
    dsh.setState('ses_01', { running: true, pendingInput: ['approval'] })
    await waitFor(async () => (await backend.getSnapshot('ses_01', 10)).session.status === 'awaiting_action', 'awaiting_action status')
    await assert.rejects(backend.sendMessage('ses_01', 'c-approval-1', 'go on'), (error: unknown) => error instanceof BackendError && error.code === 'conflict')
    assert.equal(dsh.prompts.length, 0)
    const snap = await backend.getSnapshot('ses_01', 10)
    assert.equal(snap.session.status, 'awaiting_action')
    assert.ok(snap.events.some(e => e.type === 'session' && (e as any).status === 'awaiting_action'))
    dsh.setState('ses_01', { running: false, pendingInput: [] })
    await waitFor(async () => (await backend.getSnapshot('ses_01', 10)).session.status === 'idle', 'idle after approval')
    const accepted = await backend.sendMessage('ses_01', 'c-approval-1', 'go on')
    assert.equal(accepted.accepted, true)
    backend.dispose()
  })
})

test('fake DSH: cancel reports whether a turn was running', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_idle', createdAt: 1000, updatedAt: 2000 })
    dsh.addSession({ id: 'ses_run', createdAt: 1000, updatedAt: 2000, running: true, state: { running: true, active: true } })
    const { backend } = await makeBackend(dir, dsh)
    assert.deepEqual(await backend.cancelSession('ses_idle'), { sessionId: 'ses_idle', cancelRequested: false })
    assert.deepEqual(dsh.cancels, [])
    assert.deepEqual(await backend.cancelSession('ses_run'), { sessionId: 'ses_run', cancelRequested: true })
    assert.deepEqual(dsh.cancels, ['ses_run'])
    await assert.rejects(backend.cancelSession('missing'), (error: unknown) => error instanceof BackendError && error.code === 'not_found')
    backend.dispose()
  })
})

test('fake DSH: settings use agent.model.select (never selectModel/saveSelection) and degrade team to not_supported', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_01', createdAt: 1000, updatedAt: 2000, selection: { provider: 'prov', model: 'm-alpha', reasoningEffort: 'medium' } })
    const { backend } = await makeBackend(dir, dsh)
    const initial = await backend.getSessionSettings('ses_01')
    assert.deepEqual(initial.settings, { modelId: 'prov/m-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null })

    const beta = await backend.patchSessionSettings('ses_01', { modelId: 'prov/m-beta' })
    assert.deepEqual(beta.settings, { modelId: 'prov/m-beta', reasoning: null, teamEnabled: false, teamMaxParallel: null })
    assert.equal(dsh.resolveCalls.includes('ses_01'), true)
    const session = dsh.sessions.get('ses_01')!
    assert.deepEqual(session.selectCalls.at(-1), { provider: 'prov', model: 'm-beta' })
    assert.deepEqual(session.selection, { provider: 'prov', model: 'm-beta' })
    assert.equal(session.live, true)

    await assert.rejects(backend.patchSessionSettings('ses_01', { reasoning: 'high' }), (error: unknown) => error instanceof BackendError && error.code === 'not_supported')
    const alphaHigh = await backend.patchSessionSettings('ses_01', { modelId: 'prov/m-alpha', reasoning: 'high' })
    assert.deepEqual(alphaHigh.settings, { modelId: 'prov/m-alpha', reasoning: 'high', teamEnabled: false, teamMaxParallel: null })
    assert.deepEqual(session.selectCalls.at(-1), { provider: 'prov', model: 'm-alpha', reasoningEffort: 'high' })
    const countBefore = session.selectCalls.length
    const sameModel = await backend.patchSessionSettings('ses_01', { modelId: 'prov/m-alpha' })
    assert.equal(sameModel.settings.reasoning, 'high')
    assert.equal(session.selectCalls.length, countBefore, 'same modelId without reasoning must not re-apply the model')

    await assert.rejects(backend.patchSessionSettings('ses_01', { teamEnabled: true }), (error: unknown) => error instanceof BackendError && error.code === 'not_supported')
    await assert.rejects(backend.patchSessionSettings('ses_01', { teamMaxParallel: 2 }), (error: unknown) => error instanceof BackendError && error.code === 'not_supported')
    assert.equal((await backend.patchSessionSettings('ses_01', { teamMaxParallel: null })).settings.teamMaxParallel, null)
    assert.equal((await backend.patchSessionSettings('ses_01', { teamEnabled: false })).settings.teamEnabled, false)
    await assert.rejects(backend.patchSessionSettings('ses_01', { modelId: 'nope' }), (error: unknown) => error instanceof BackendError && error.code === 'invalid_request')
    await assert.rejects(backend.patchSessionSettings('ses_missing', { teamEnabled: false }), (error: unknown) => error instanceof BackendError && error.code === 'not_found')

    // A selection that vanished from the catalog is still surfaced as an extra option and stays consistent.
    session.selection = { provider: 'other', model: 'x-model' }
    session.live = true
    const settings = await backend.getSessionSettings('ses_01')
    assert.equal(settings.settings.modelId, 'other/x-model')
    assert.equal(settings.settings.reasoning, null)
    const options = await backend.getOptions()
    assert.ok(options.models.options.some(m => m.id === 'other/x-model'))
    const backToAlpha = await backend.patchSessionSettings('ses_01', { modelId: 'prov/m-alpha' })
    assert.equal(backToAlpha.settings.modelId, 'prov/m-alpha')
    assert.equal(backToAlpha.settings.reasoning, 'medium')
    // The global default selection object was never mutated by the plugin.
    assert.deepEqual(dsh.defaultSelection, { provider: 'prov', model: 'm-alpha', reasoningEffort: 'medium' })
    backend.dispose()
  })
})

test('fake DSH: stream deltas align with the durable assistant messageId and ignore stray attempts', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_01', createdAt: 1000, updatedAt: 2000, state: { running: true, active: true } })
    const { backend } = await makeBackend(dir, dsh)
    await backend.getSnapshot('ses_01', 10)
    const events: SessionEvent[] = []
    const deltas: { turnId: string; messageId: string; delta: string }[] = []
    const deleted: number[] = []
    const listener: SubscriptionListener = {
      onEvent: (event) => { events.push(event) },
      onDelta: (delta) => { deltas.push(delta) },
      onDeleted: () => { deleted.push(1) },
    }
    const sub = await backend.subscribe('ses_01', undefined, listener, 500)
    assert.equal(sub.kind, 'subscribed')
    const stream = (frame: DshStreamFrame): void => { backend.handleAssistantStream('ses_01', frame) }
    stream({ type: 'start', attemptId: 'ses_01:1', revision: 1, turn: 3, step: 1 })
    stream({ type: 'chunk', attemptId: 'ses_01:1', revision: 2, index: 0, time: 1, chunk: { type: 'text-delta', text: 'Hel' } })
    stream({ type: 'chunk', attemptId: 'ses_01:1', revision: 3, index: 1, time: 2, chunk: { type: 'reasoning-delta', text: 'hidden reasoning' } })
    stream({ type: 'chunk', attemptId: 'ses_01:other', revision: 4, index: 2, time: 3, chunk: { type: 'text-delta', text: 'wrong attempt' } })
    stream({ type: 'chunk', attemptId: 'ses_01:1', revision: 4, index: 3, time: 4, chunk: { type: 'text-delta', text: 'lo' } })
    stream({ type: 'end', attemptId: 'ses_01:1', revision: 5, index: 4, outcome: { kind: 'abandoned' } })
    stream({ type: 'chunk', attemptId: 'ses_01:1', revision: 6, index: 5, time: 5, chunk: { type: 'text-delta', text: 'after end' } })
    assert.deepEqual(deltas, [
      { turnId: 'turn_3', messageId: 'a_3_1', delta: 'Hel' },
      { turnId: 'turn_3', messageId: 'a_3_1', delta: 'lo' },
    ])
    dsh.push('ses_01', dshEvent('assistant/message', { turn: 3, step: 1, message: { id: 'dsh_commit_uuid', role: 'assistant', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'model', provider: 'prov', model: 'm-alpha' } }, stream: [] }, 3000))
    const message = await waitFor(() => events.find((e): e is MessageEvent => e.type === 'message' && e.role === 'assistant'), 'assistant message event')
    assert.equal(message.messageId, 'a_3_1')
    assert.equal(message.messageId, deltas[0]!.messageId)
    assert.equal(message.content, 'Hello')
    assert.equal(message.turnId, 'turn_3')
    for (let i = 1; i < events.length; i += 1) assert.equal(events[i]!.seq, events[i - 1]!.seq + 1)
    if (sub.kind === 'subscribed') sub.unsubscribe()
    dsh.push('ses_01', dshEvent('session/title', { title: 'After unsubscribe' }, 3100))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(events.some(e => e.type === 'session' && (e as any).title === 'After unsubscribe'), false)
    assert.equal(deleted.length, 0)
    backend.dispose()
  })
})

test('fake DSH: dispose releases observers and is idempotent', async () => {
  await withDir(async (dir) => {
    const dsh = new FakeDsh()
    dsh.addSession({ id: 'ses_01', createdAt: 1000, updatedAt: 2000 })
    const { backend } = await makeBackend(dir, dsh)
    await backend.getSnapshot('ses_01', 10)
    assert.ok(dsh.observerCount('ses_01') >= 2)
    backend.dispose()
    await waitFor(() => dsh.observerCount('ses_01') === 0, 'observers released')
    backend.dispose()
    assert.equal(dsh.observerCount('ses_01'), 0)
  })
})
