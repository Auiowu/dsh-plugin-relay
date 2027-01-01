import path from 'node:path'
import { BackendError } from '../errors.ts'
import type { SubscribeResult, SubscriptionListener } from '../backend.ts'
import type {
  CancelResponse, Capabilities, EventsPage, MessageAccepted, MessageEvent, ModelOption, ModelsOptions, OptionsResponse,
  SessionSettings, SessionSummary, SettingsPatch, SettingsResponse, SnapshotResponse, Workspace,
} from '../protocol.ts'
import { normalizeOptions, normalizeCurrentSettings, resolveSettingsPatch, type ModelRoute } from '../settings.ts'
import { NOOP_LOGGER, Mutex, errorMessage, errorName, sha256Hex, truncateCodePoints, type LoggerLike } from '../util.ts'
import type { IdempotencyStore } from '../store/idempotency-store.ts'
import type { DshHost } from './hub.ts'
import { SessionHub, isNotFoundError } from './hub.ts'
import type { DshModelSelection, DshSessionState, DshStreamFrame, DshWireEvent } from './dsh-types.ts'

export interface DshSessionSummary {
  sessionId: string
  updatedAt: number
  running: boolean
  blank?: boolean
  origin?: string
  parentSessionId?: string
  cwd?: string
  projections?: { values?: { title?: unknown } }
}

export interface DshAgent {
  id?: string
  model?: {
    current?(): DshModelSelection | undefined
    select?(selection: DshModelSelection): void
  }
}

export interface DshModelCatalog {
  default?: { provider?: string; model?: string; reasoningEffort?: string }
  groups?: {
    id?: string
    name?: string
    models?: {
      id?: string
      name?: string
      description?: string
      reasoning?: { efforts?: { id?: string; name?: string; description?: string }[]; defaultEffort?: string }
    }[]
  }[]
}

export interface DshServices {
  sessionController: {
    list(request: Record<string, never>, signal: AbortSignal): Promise<{ items: DshSessionSummary[] }>
    observeEvent(request: { address: { kind: 'session'; sessionId: string } }, signal: AbortSignal): AsyncIterable<{ type: 'ready' } | { type: 'event'; event: DshWireEvent }>
    observeState(request: { sessionId: string }, signal: AbortSignal): AsyncIterable<DshSessionState>
    state(request: { sessionId: string }, signal: AbortSignal): Promise<DshSessionState>
    projections?(request: { sessionId: string }, signal: AbortSignal): Promise<{ kind?: string; values?: Record<string, unknown> } | null>
    prompt(request: { requestId: string; sessionId: string; mode: 'queue' | 'steer'; content: { type: 'text'; text: string }[] }, signal: AbortSignal): Promise<{ accepted: boolean; admitted?: boolean }>
    cancel(request: { sessionId: string }): { accepted: boolean }
    resolveAgent(sessionId: string): Promise<{ agent?: DshAgent; error?: unknown }>
  }
  sessionQuery?: {
    readSession(sessionId: string): Promise<{ events: DshWireEvent[] }>
    listSessions(signal?: AbortSignal): Promise<{ header?: { id?: string; createdAt?: number } }[]>
    readTitleSnapshots?(sessionIds: string[], signal?: AbortSignal): Promise<{ sessionId: string; status: 'fulfilled' | 'rejected'; value?: { title?: { title?: string } } }[]>
  }
  workspaceRegistry?: {
    list(): { id: string; title?: string; name?: string; sessionIds?: string[] }[]
  }
  modelController?: {
    catalog(): Promise<DshModelCatalog>
  }
  agents?: {
    get(sessionId: string): DshAgent | undefined
  }
  agentDefaultModel?: {
    currentSelection(): DshModelSelection | undefined
  }
}

export interface DshBackendOptions {
  services: DshServices
  dataDir: string
  serverName: string
  idempotency: IdempotencyStore
  now?: () => number
  logger?: LoggerLike
}

function modelOptionId(provider: string, model: string): string {
  const raw = provider + '/' + model
  return raw.length <= 128 ? raw : 'm_' + sha256Hex(provider + '\u0000' + model).slice(0, 32)
}

function selectionFrom(value: unknown): DshModelSelection | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as Record<string, unknown>
  if (typeof v.provider !== 'string' || v.provider.length === 0 || typeof v.model !== 'string' || v.model.length === 0) return undefined
  const selection: DshModelSelection = { provider: v.provider, model: v.model }
  if (typeof v.reasoningEffort === 'string' && v.reasoningEffort.length > 0) selection.reasoningEffort = v.reasoningEffort
  return selection
}

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, done: () => clearTimeout(timer) }
}

/**
 * DSH adapter implementing the protocol backend on top of the verified DSH 0.4.1-alpha.1 Host services:
 * sessionController (list/prompt/cancel/state/observeEvent/observeState/projections/resolveAgent),
 * sessionQuery (readSession/listSessions/readTitleSnapshots), workspaceRegistry, modelController,
 * agents (live agent model select) and optionally agentDefaultModel.
 */
export class DshBackend {
  readonly services: DshServices
  readonly logger: LoggerLike
  private readonly dataDir: string
  private readonly eventsDir: string
  private readonly serverName: string
  private readonly idempotency: IdempotencyStore
  private readonly now: () => number
  private readonly host: DshHost
  private readonly hubs = new Map<string, Promise<SessionHub>>()
  private readonly hubBySession = new Map<string, SessionHub>()
  private readonly inflight = new Map<string, { text: string; promise: Promise<MessageAccepted> }>()
  private readonly extraModels = new Map<string, { provider: string; model: string }>()
  private readonly writeMutex = new Mutex()
  private closed = false

  constructor(options: DshBackendOptions) {
    this.services = options.services
    this.logger = options.logger ?? NOOP_LOGGER
    this.dataDir = options.dataDir
    this.eventsDir = path.join(options.dataDir, 'events')
    this.serverName = options.serverName
    this.idempotency = options.idempotency
    this.now = options.now ?? Date.now
    const services = this.services
    this.host = {
      readLog: async (sessionId, signal) => {
        if (services.sessionQuery === undefined) throw new BackendError('internal', 'Session history is unavailable.')
        const snapshot = await services.sessionQuery.readSession(sessionId)
        if (signal?.aborted) throw new Error('aborted')
        return Array.isArray(snapshot?.events) ? snapshot.events : []
      },
      observeEvents: (sessionId, signal) => {
        const controller = services.sessionController
        return (async function* () {
          for await (const frame of controller.observeEvent({ address: { kind: 'session', sessionId } }, signal)) {
            if (frame.type === 'ready') yield { type: 'ready' as const }
            else if (frame.type === 'event') yield { type: 'event' as const, event: frame.event }
          }
        })()
      },
      observeState: (sessionId, signal) => services.sessionController.observeState({ sessionId }, signal),
      stateOnce: async (sessionId) => {
        const { signal, done } = withTimeout(10_000)
        try { return await services.sessionController.state({ sessionId }, signal) } finally { done() }
      },
      now: () => this.now(),
      logger: this.logger,
    }
  }

  getServerName(): string { return this.serverName }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const hub of this.hubBySession.values()) hub.close()
    this.hubBySession.clear()
    this.hubs.clear()
    this.inflight.clear()
  }

  /** Route one Cordis agent/assistant-stream frame to the session hub. */
  handleAssistantStream(sessionId: string, frame: DshStreamFrame): void {
    try { this.hubBySession.get(sessionId)?.handleStream(frame) } catch (error) {
      this.logger.warn('relay: assistant stream handling failed: ' + errorName(error))
    }
  }

  private async ensureHub(sessionId: string): Promise<SessionHub> {
    const existing = this.hubs.get(sessionId)
    if (existing !== undefined) return existing
    const hub = new SessionHub(sessionId, path.join(this.eventsDir, sha256Hex(sessionId).slice(0, 32) + '.jsonl'), this.host)
    hub.onDeleted = () => {
      this.hubs.delete(sessionId)
      this.hubBySession.delete(sessionId)
    }
    this.hubBySession.set(sessionId, hub)
    const promise = hub.ensureStarted().then(() => {
      if (hub.deleted) throw new BackendError('not_found', 'Session does not exist.')
      return hub
    })
    this.hubs.set(sessionId, promise)
    try {
      return await promise
    } catch (error) {
      this.hubs.delete(sessionId)
      this.hubBySession.delete(sessionId)
      hub.close()
      if (error instanceof BackendError) throw error
      if (isNotFoundError(error)) throw new BackendError('not_found', 'Session does not exist.')
      this.logger.warn('relay: session hub failed to start: ' + errorName(error))
      throw new BackendError('internal', 'Failed to open the session.')
    }
  }

  private async openSession(sessionId: string): Promise<{ hub: SessionHub; raw: DshSessionSummary }> {
    const raw = await this.findRawSession(sessionId)
    if (raw === undefined) throw new BackendError('not_found', 'Session does not exist.')
    const hub = await this.ensureHub(sessionId)
    try {
      await hub.sync()
    } catch (error) {
      if (isNotFoundError(error)) throw new BackendError('not_found', 'Session does not exist.')
      throw error
    }
    return { hub, raw }
  }

  private async listRawSessions(): Promise<DshSessionSummary[]> {
    const { signal, done } = withTimeout(15_000)
    try {
      const value = await this.services.sessionController.list({}, signal)
      return (value?.items ?? []).filter((item) =>
        typeof item?.sessionId === 'string' && item.sessionId.length > 0 && typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) && item.origin !== 'subagent')
    } finally {
      done()
    }
  }

  private async findRawSession(sessionId: string): Promise<DshSessionSummary | undefined> {
    if (sessionId.length === 0 || sessionId.length > 128) return undefined
    return (await this.listRawSessions()).find(item => item.sessionId === sessionId)
  }

  private async collectSummaryContext(sessionIds: string[]): Promise<{
    headers: Map<string, { createdAt?: number }>
    titles: Map<string, string>
    workspaces: Map<string, { id: string; name: string }>
  }> {
    const headers = new Map<string, { createdAt?: number }>()
    const titles = new Map<string, string>()
    const workspaces = new Map<string, { id: string; name: string }>()
    const query = this.services.sessionQuery
    const registry = this.services.workspaceRegistry
    try {
      for (const workspace of registry?.list() ?? []) {
        if (typeof workspace?.id !== 'string') continue
        const name = truncateCodePoints((typeof workspace.title === 'string' && workspace.title.length > 0 ? workspace.title : (typeof workspace.name === 'string' ? workspace.name : workspace.id)), 256)
        for (const sessionId of workspace.sessionIds ?? []) workspaces.set(sessionId, { id: truncateCodePoints(workspace.id, 128), name })
      }
    } catch (error) { this.logger.warn('relay: workspace listing failed: ' + errorName(error)) }
    const { signal, done } = withTimeout(10_000)
    try {
      if (query?.listSessions !== undefined) {
        try {
          for (const record of await query.listSessions(signal)) {
            const id = record?.header?.id
            if (typeof id === 'string' && id.length > 0) headers.set(id, { createdAt: record.header?.createdAt })
          }
        } catch (error) { this.logger.warn('relay: session header listing failed: ' + errorName(error)) }
      }
      if (query?.readTitleSnapshots !== undefined && sessionIds.length > 0) {
        try {
          const results = await query.readTitleSnapshots(sessionIds, signal)
          for (const result of results ?? []) {
            if (result?.status === 'fulfilled' && typeof result.sessionId === 'string' && typeof result.value?.title?.title === 'string') {
              titles.set(result.sessionId, truncateCodePoints(result.value.title.title, 500))
            }
          }
        } catch (error) { this.logger.warn('relay: title listing failed: ' + errorName(error)) }
      }
    } finally { done() }
    return { headers, titles, workspaces }
  }

  private buildSummary(item: DshSessionSummary, ctx: { headers: Map<string, { createdAt?: number }>; titles: Map<string, string>; workspaces: Map<string, { id: string; name: string }> }): SessionSummary {
    const id = item.sessionId
    const header = ctx.headers.get(id)
    const createdAt = typeof header?.createdAt === 'number' && Number.isSafeInteger(header.createdAt) && header.createdAt >= 0 ? header.createdAt : Math.max(0, Math.trunc(item.updatedAt))
    let updatedAt = Math.max(Math.trunc(item.updatedAt), createdAt)
    const hub = this.hubBySession.get(id)
    if (hub !== undefined) {
      const newer = hub.currentEventsLastTs()
      if (newer !== undefined) updatedAt = Math.max(updatedAt, newer)
    }
    const workspace = ctx.workspaces.get(id)
    const projectionTitle = item.projections?.values?.title
    const rawTitle = ctx.titles.get(id) ?? (typeof projectionTitle === 'string' ? projectionTitle : '')
    const summary: SessionSummary = {
      id,
      title: truncateCodePoints(rawTitle, 500),
      workspaceId: workspace?.id ?? null,
      workspaceName: workspace?.name ?? null,
      status: hub !== undefined ? hub.currentStatus(item.running === true) : (item.running === true ? 'running' : 'idle'),
      createdAt,
      updatedAt,
    }
    const preview = hub?.store.state.lastPreview
    if (typeof preview === 'string' && preview.length > 0) summary.lastMessagePreview = truncateCodePoints(preview, 200)
    return summary
  }

  async listSessionSummaries(): Promise<SessionSummary[]> {
    const items = await this.listRawSessions()
    const ctx = await this.collectSummaryContext(items.map(i => i.sessionId))
    return items.map(item => this.buildSummary(item, ctx))
  }

  async listWorkspaces(): Promise<Workspace[]> {
    try {
      return (this.services.workspaceRegistry?.list() ?? [])
        .filter(w => typeof w?.id === 'string' && w.id.length > 0)
        .map((w) => {
          const title = typeof w.title === 'string' && w.title.length > 0 ? w.title : (typeof w.name === 'string' && w.name.length > 0 ? w.name : w.id)
          return { id: truncateCodePoints(w.id, 128), name: truncateCodePoints(title, 256) }
        })
    } catch (error) {
      this.logger.warn('relay: workspace listing failed: ' + errorName(error))
      throw new BackendError('internal', 'Failed to list workspaces.')
    }
  }

  // ---------- options / models / settings ----------

  private async buildOptions(): Promise<{ options: OptionsResponse; index: Map<string, ModelRoute> }> {
    const index = new Map<string, ModelRoute>()
    const models: ModelOption[] = []
    let defaultModelId: string | null = null
    try {
      const catalog = await this.services.modelController?.catalog()
      for (const group of catalog?.groups ?? []) {
        const provider = typeof group?.id === 'string' ? group.id : ''
        if (provider.length === 0) continue
        for (const model of group.models ?? []) {
          if (typeof model?.id !== 'string' || model.id.length === 0) continue
          const id = modelOptionId(provider, model.id)
          if (index.has(id)) continue
          const efforts: { id: string; label: string }[] = []
          const seen = new Set<string>()
          let defaultOptionId: string | null = null
          const sourceEfforts = model.reasoning?.efforts ?? []
          for (const effort of sourceEfforts) {
            if (typeof effort?.id !== 'string' || effort.id.length === 0) continue
            const effortId = truncateCodePoints(effort.id, 64)
            if (seen.has(effortId)) continue
            seen.add(effortId)
            efforts.push({ id: effortId, label: truncateCodePoints(typeof effort.name === 'string' && effort.name.length > 0 ? effort.name : effortId, 128) })
            if (effort.id === model.reasoning?.defaultEffort) defaultOptionId = effortId
          }
          if (efforts.length > 0 && defaultOptionId === null) defaultOptionId = efforts[0]?.id ?? null
          const option: ModelOption = {
            id,
            label: truncateCodePoints(typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id, 128),
            reasoning: { supported: efforts.length > 0, options: efforts, defaultOptionId: efforts.length > 0 ? defaultOptionId : null },
          }
          if (typeof model.description === 'string' && model.description.length > 0) option.description = truncateCodePoints(model.description, 512)
          models.push(option)
          index.set(id, { provider, model: model.id, reasoning: option.reasoning })
        }
      }
      const dflt = catalog?.default
      if (typeof dflt?.provider === 'string' && typeof dflt?.model === 'string') {
        const candidate = modelOptionId(dflt.provider, dflt.model)
        if (index.has(candidate)) defaultModelId = candidate
      }
    } catch (error) {
      this.logger.warn('relay: model catalog read failed: ' + errorName(error))
      models.length = 0
      index.clear()
    }
    if (models.length > 0) {
      for (const [id, route] of this.extraModels) {
        if (index.has(id)) continue
        const extra: ModelOption = { id, label: truncateCodePoints(route.model, 128), reasoning: { supported: false, options: [], defaultOptionId: null } }
        models.push(extra)
        index.set(id, { provider: route.provider, model: route.model, reasoning: extra.reasoning })
      }
    }
    if (defaultModelId === null && models.length > 0) defaultModelId = models[0]?.id ?? null
    const options: OptionsResponse = normalizeOptions({
      models: { supported: models.length > 0, options: models, defaultModelId: models.length > 0 ? defaultModelId : null },
      team: { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } },
    })
    // Rebuild the route index after normalization (same ids unless empty).
    if (!options.models.supported) index.clear()
    return { options, index }
  }

  private async currentSelection(sessionId: string): Promise<DshModelSelection | undefined> {
    try {
      const live = selectionFrom(this.services.agents?.get(sessionId)?.model?.current?.())
      if (live !== undefined) return live
    } catch (error) { this.logger.warn('relay: live model selection read failed: ' + errorName(error)) }
    try {
      const projections = this.services.sessionController.projections
      if (projections !== undefined) {
        const { signal, done } = withTimeout(10_000)
        try {
          const value = await projections.call(this.services.sessionController, { sessionId }, signal)
          const values = value?.values as Record<string, unknown> | undefined
          const modelSelection = values?.modelSelection as { next?: unknown; lastUsed?: unknown } | undefined
          const selected = selectionFrom(modelSelection?.next) ?? selectionFrom(modelSelection?.lastUsed)
          if (selected !== undefined) return selected
        } finally { done() }
      }
    } catch (error) { this.logger.warn('relay: projection model selection read failed: ' + errorName(error)) }
    try {
      return selectionFrom(this.services.agentDefaultModel?.currentSelection?.())
    } catch { return undefined }
  }

  private async settingsContext(sessionId: string): Promise<{ options: OptionsResponse; index: Map<string, ModelRoute>; settings: SessionSettings }> {
    const built = await this.buildOptions()
    const options = built.options
    const index = built.index
    let settings: SessionSettings = { modelId: null, reasoning: null, teamEnabled: false, teamMaxParallel: null }
    if (options.models.supported) {
      const selection = await this.currentSelection(sessionId)
      let modelId = options.models.defaultModelId
      if (selection !== undefined) {
        const id = modelOptionId(selection.provider, selection.model)
        if (!index.has(id)) {
          // A session may still use a model that has vanished from the catalog (provider failure):
          // keep it visible as an extra option so settings stay schema-valid and truthful.
          const extra: ModelOption = {
            id, label: truncateCodePoints(selection.model, 128),
            reasoning: { supported: false, options: [], defaultOptionId: null },
          }
          options.models.options.push(extra)
          index.set(id, { provider: selection.provider, model: selection.model, reasoning: extra.reasoning })
          this.extraModels.set(id, { provider: selection.provider, model: selection.model })
        }
        modelId = id
      }
      const option = options.models.options.find(m => m.id === modelId)
      let reasoning: string | null = null
      if (option?.reasoning.supported) {
        const explicit = selection?.reasoningEffort
        reasoning = explicit !== undefined && option.reasoning.options.some(o => o.id === explicit) ? explicit : option.reasoning.defaultOptionId
      }
      settings = { modelId, reasoning, teamEnabled: false, teamMaxParallel: null }
    }
    return { options, index, settings }
  }

  async getOptions(): Promise<OptionsResponse> {
    const { options } = await this.buildOptions()
    return normalizeOptions(options)
  }

  async getCapabilities(): Promise<Capabilities> {
    const options = await this.getOptions()
    return {
      models: options.models.supported,
      reasoning: options.models.options.some(m => m.reasoning.supported),
      team: options.team.supported,
      teamParallelLimit: options.team.parallelLimit.supported,
    }
  }

  async getSessionSettings(sessionId: string): Promise<SettingsResponse> {
    await this.openSession(sessionId)
    const { options, settings } = await this.settingsContext(sessionId)
    return { sessionId, settings: normalizeCurrentSettings(normalizeOptions(options), settings) }
  }

  async patchSessionSettings(sessionId: string, patch: SettingsPatch): Promise<SettingsResponse> {
    const before = await this.settingsContext(sessionId)
    const normalized = normalizeOptions(before.options)
    const current = normalizeCurrentSettings(normalized, before.settings)
    const resolved = resolveSettingsPatch(normalized, current, patch)
    await this.openSession(sessionId)
    if (resolved.needsModelApply && resolved.settings.modelId !== null) {
      const route = before.index.get(resolved.settings.modelId)
      if (route === undefined) throw new BackendError('invalid_request', 'The requested model is not available in options.models.')
      const selection: DshModelSelection = { provider: route.provider, model: route.model }
      if (resolved.settings.reasoning !== null && route.reasoning?.supported === true) selection.reasoningEffort = resolved.settings.reasoning
      await this.applyModelSelection(sessionId, selection)
      const after = await this.settingsContext(sessionId)
      return { sessionId, settings: normalizeCurrentSettings(normalizeOptions(after.options), after.settings) }
    }
    return { sessionId, settings: resolved.settings }
  }

  private async applyModelSelection(sessionId: string, selection: DshModelSelection): Promise<void> {
    return this.writeMutex.run(async () => {
      let agent = this.services.agents?.get(sessionId)
      if (agent === undefined) {
        let result: { agent?: DshAgent; error?: unknown }
        try { result = await this.services.sessionController.resolveAgent(sessionId) } catch (error) {
          if (isNotFoundError(error)) throw new BackendError('not_found', 'Session does not exist.')
          throw new BackendError('conflict', 'The session could not be resumed for this change.')
        }
        if (result.error !== undefined) {
          if (isNotFoundError(result.error)) throw new BackendError('not_found', 'Session does not exist.')
          throw new BackendError('conflict', 'The session could not be resumed for this change.')
        }
        agent = this.services.agents?.get(sessionId) ?? result.agent
      }
      if (agent?.model?.select === undefined) throw new BackendError('not_supported', 'Changing the model is not supported by this host.')
      try {
        agent.model.select(selection)
      } catch (error) {
        this.logger.warn('relay: model selection rejected: ' + errorName(error))
        throw new BackendError('conflict', 'The host rejected the model selection.')
      }
      const hub = this.hubBySession.get(sessionId)
      if (hub !== undefined) { try { await hub.sync() } catch {} }
    })
  }

  // ---------- events / snapshot ----------

  async getSnapshot(sessionId: string, limit: number): Promise<SnapshotResponse> {
    const { hub } = await this.openSession(sessionId)
    const items = await this.listRawSessions()
    const item = items.find(i => i.sessionId === sessionId)
    if (item === undefined) throw new BackendError('not_found', 'Session does not exist.')
    const ctx = await this.collectSummaryContext([sessionId])
    const summary = this.buildSummary(item, ctx)
    const { options, settings } = await this.settingsContext(sessionId)
    const events = hub.store.tail(limit)
    return {
      session: summary,
      settings: normalizeCurrentSettings(normalizeOptions(options), settings),
      latestSeq: hub.store.latestSeq,
      oldestSeq: events.length > 0 ? events[0]!.seq : null,
      hasMoreBefore: events.length > 0 ? events[0]!.seq > 1 : false,
      events,
    }
  }

  async getSessionEvents(sessionId: string, query: { afterSeq?: number; beforeSeq?: number; limit: number }): Promise<EventsPage> {
    const { hub } = await this.openSession(sessionId)
    const latestSeq = hub.store.latestSeq
    let events
    if (query.beforeSeq !== undefined) {
      const before = Math.min(query.beforeSeq, latestSeq + 1)
      events = hub.store.before(before, query.limit)
    } else {
      events = hub.store.after(query.afterSeq ?? 0, query.limit)
    }
    return { sessionId, events, latestSeq, hasMoreBefore: events.length > 0 && events[0]!.seq > 1 }
  }

  // ---------- send / cancel / subscribe ----------

  async sendMessage(sessionId: string, clientMessageId: string, text: string): Promise<MessageAccepted> {
    const existing = this.idempotency.lookup(sessionId, clientMessageId)
    if (existing !== undefined) {
      if (existing.text !== text) throw new BackendError('conflict', 'The same clientMessageId was already accepted with different text.')
      return { accepted: true, sessionId, clientMessageId, messageId: existing.messageId, seq: existing.seq }
    }
    const key = sessionId + '\u0000' + clientMessageId
    const flight = this.inflight.get(key)
    if (flight !== undefined) {
      if (flight.text !== text) throw new BackendError('conflict', 'The same clientMessageId is being accepted with different text.')
      return flight.promise
    }
    const promise = this.acceptMessage(sessionId, clientMessageId, text)
    this.inflight.set(key, { text, promise })
    try { return await promise } finally { this.inflight.delete(key) }
  }

  private async acceptMessage(sessionId: string, clientMessageId: string, text: string): Promise<MessageAccepted> {
    const { hub } = await this.openSession(sessionId)
    if (hub.hasBlockingPendingInput()) throw new BackendError('conflict', 'The session is waiting for an action on the desktop.')
    // Reserve BEFORE prompt: DSH may push/log its native user/message (source.rpcId = requestId) before prompt()
    // resolves. The mapper skips a native message whose rpcId is reserved, so only our single synthetic event remains.
    hub.reserveClientMessageId(clientMessageId)
    let accepted = false
    let promptFailure: BackendError | undefined
    const { signal, done } = withTimeout(10_000)
    try {
      const receipt = await this.services.sessionController.prompt({
        requestId: clientMessageId, sessionId, mode: 'queue', content: [{ type: 'text', text }],
      }, signal)
      accepted = receipt?.accepted === true
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
      if (isNotFoundError(error) || code === 'session/not-found') promptFailure = new BackendError('not_found', 'Session does not exist.')
      else {
        this.logger.warn('relay: prompt rejected: ' + errorName(error))
        promptFailure = new BackendError('conflict', 'The session did not accept the message.')
      }
    } finally {
      done()
    }
    if (promptFailure !== undefined) {
      hub.releaseClientMessageId(clientMessageId)
      throw promptFailure
    }
    if (!accepted) {
      hub.releaseClientMessageId(clientMessageId)
      throw new BackendError('conflict', 'The session did not accept the message.')
    }
    let message: MessageEvent
    try {
      message = await hub.appendSyntheticUserMessage({ messageId: 'u_' + clientMessageId, content: text, clientMessageId })
    } catch (error) {
      hub.releaseClientMessageId(clientMessageId)
      if (error instanceof BackendError) throw error
      this.logger.error('relay: failed to record accepted message: ' + errorName(error))
      throw new BackendError('internal', 'Failed to record the accepted message.')
    }
    await this.idempotency.remember({ sessionId, clientMessageId, text, messageId: message.messageId, seq: message.seq, createdAt: this.now() })
    return { accepted: true, sessionId, clientMessageId, messageId: message.messageId, seq: message.seq }
  }

  async cancelSession(sessionId: string): Promise<CancelResponse> {
    const raw = await this.findRawSession(sessionId)
    if (raw === undefined) throw new BackendError('not_found', 'Session does not exist.')
    let running = raw.running === true
    const { signal, done } = withTimeout(10_000)
    try {
      const state = await this.services.sessionController.state({ sessionId }, signal)
      running = state?.running === true
    } catch (error) {
      if (isNotFoundError(error)) throw new BackendError('not_found', 'Session does not exist.')
    } finally { done() }
    if (!running) return { sessionId, cancelRequested: false }
    try {
      const receipt = this.services.sessionController.cancel({ sessionId })
      return { sessionId, cancelRequested: receipt?.accepted === true }
    } catch (error) {
      if (isNotFoundError(error)) throw new BackendError('not_found', 'Session does not exist.')
      this.logger.warn('relay: cancel rejected: ' + errorName(error))
      throw new BackendError('conflict', 'The cancellation could not be requested.')
    }
  }

  async subscribe(sessionId: string, afterSeq: number | undefined, listener: SubscriptionListener, maxReplay: number): Promise<SubscribeResult> {
    const { hub } = await this.openSession(sessionId)
    return hub.subscribe(afterSeq, listener, maxReplay)
  }
}

