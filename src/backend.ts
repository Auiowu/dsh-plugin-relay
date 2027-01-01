import type {
  CancelResponse, Capabilities, EventsPage, MessageAccepted, OptionsResponse, ResyncReason, SessionEvent,
  SessionSettings, SettingsPatch, SettingsResponse, SnapshotResponse, Workspace,
} from './protocol.ts'

/** Live subscription sink owned by the protocol server connection. */
export interface SubscriptionListener {
  /** Durable protocol event with the latest sequence after this event was appended. */
  onEvent(event: SessionEvent, latestSeq: number): void
  /** Transient assistant text delta (regenerated from the durable message on commit). */
  onDelta(delta: { turnId: string; messageId: string; delta: string }): void
  /** The subscribed session no longer exists; the subscription is removed. */
  onDeleted(): void
}

export type SubscribeResult =
  | { kind: 'subscribed'; afterSeq: number; latestSeq: number; replay: SessionEvent[]; unsubscribe(): void }
  | { kind: 'resync'; reason: ResyncReason; afterSeq: number; latestSeq: number }

export interface EventsQuery {
  afterSeq?: number
  beforeSeq?: number
  limit: number
}

/**
 * Protocol-facing backend. The HTTPS/WS server depends only on this interface, so tests use an
 * in-memory fake and the DSH adapter can change without touching protocol code.
 */
export interface RelayBackend {
  getServerName(): string
  getCapabilities(): Promise<Capabilities>
  getOptions(): Promise<OptionsResponse>
  listWorkspaces(): Promise<Workspace[]>
  /** All visible session summaries, unsorted (the server sorts/filters/paginates). */
  listSessionSummaries(): Promise<import('./protocol.ts').SessionSummary[]>
  getSnapshot(sessionId: string, limit: number): Promise<SnapshotResponse>
  getSessionEvents(sessionId: string, query: EventsQuery): Promise<EventsPage>
  getSessionSettings(sessionId: string): Promise<SettingsResponse>
  patchSessionSettings(sessionId: string, patch: SettingsPatch): Promise<SettingsResponse>
  sendMessage(sessionId: string, clientMessageId: string, text: string): Promise<MessageAccepted>
  cancelSession(sessionId: string): Promise<CancelResponse>
  subscribe(sessionId: string, afterSeq: number | undefined, listener: SubscriptionListener, maxReplay: number): Promise<SubscribeResult>
  dispose(): Promise<void> | void
}
