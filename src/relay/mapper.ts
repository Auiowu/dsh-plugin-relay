import { CLIENT_MESSAGE_ID_RE, type SessionEvent, type SessionEventDraft, type SessionStatus, type TurnEvent } from '../protocol.ts'
import { truncateCodePoints } from '../util.ts'
import type { DshWireEvent } from './dsh-types.ts'

export interface MapperState {
  /** Turn number currently open in the DSH log, if any. */
  currentTurn: number | null
  lastTurnStatus: TurnEvent['status'] | null
  lastStatus: SessionStatus | null
  /** Last lastMessagePreview value pushed through a protocol session event (null = cleared/unknown). */
  lastPreview: string | null
  tools: Map<string, { name: string; title: string }>
  /** clientMessageIds of user messages synthesized when the plugin accepted a prompt. */
  ownClientMessageIds: Set<string>
  /** In-flight prompt reservations (runtime only, never persisted): native user/message with these rpcIds is skipped. */
  pendingClientMessageIds: Set<string>
}

export function createMapperState(): MapperState {
  return { currentTurn: null, lastTurnStatus: null, lastStatus: null, lastPreview: null, tools: new Map(), ownClientMessageIds: new Set(), pendingClientMessageIds: new Set() }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function turnIdOf(turn: number): string {
  return 'turn_' + String(turn)
}

/** Deterministic protocol identity for one assistant step; shared by deltas and the durable message. */
export function assistantMessageIdOf(turn: number, step: number): string {
  return 'a_' + String(turn) + '_' + String(step)
}

function parseTurnId(turnId: string): number | null {
  if (!turnId.startsWith('turn_')) return null
  const n = Number(turnId.slice(5))
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

export function normalizePreview(text: string): string | null {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return null
  return truncateCodePoints(flat, 200)
}

/** Plain visible text from DSH ContentBlocks (text blocks only, joined with newlines). */
export function blocksToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return truncateCodePoints(parts.join('\n'), 131072)
}

function str(value: unknown, max: number, fallback = ''): string {
  return typeof value === 'string' && value.length > 0 ? truncateCodePoints(value, max) : fallback
}

function int(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function pushPreview(drafts: SessionEventDraft[], state: MapperState, text: string, ts: number): void {
  const preview = normalizePreview(text)
  if (preview === state.lastPreview) return
  state.lastPreview = preview
  drafts.push({ type: 'session', ts, lastMessagePreview: preview })
}

/** Rebuild mapper state from already-persisted protocol events (used when loading a relay log). */
export function applyStoredEvent(state: MapperState, event: SessionEvent): void {
  switch (event.type) {
    case 'message':
      if (event.role === 'user' && typeof event.clientMessageId === 'string') state.ownClientMessageIds.add(event.clientMessageId)
      break
    case 'tool':
      state.tools.set(event.toolId, { name: event.name, title: event.title })
      break
    case 'turn': {
      const turn = parseTurnId(event.turnId)
      if (event.status === 'started') {
        if (turn !== null) state.currentTurn = turn
        state.lastTurnStatus = 'started'
      } else {
        if (turn !== null && state.currentTurn === turn) state.currentTurn = null
        state.lastTurnStatus = event.status
      }
      break
    }
    case 'session':
      if (event.status !== undefined) state.lastStatus = event.status
      if (event.lastMessagePreview !== undefined) state.lastPreview = event.lastMessagePreview
      break
  }
}

const TURN_TERMINAL: Record<string, { status: TurnEvent['status']; errorCode?: string }> = {
  completed: { status: 'completed' },
  aborted: { status: 'cancelled' },
  error: { status: 'failed' },
  blocked: { status: 'failed', errorCode: 'blocked' },
  'max-tokens': { status: 'completed' },
  interrupted: { status: 'failed', errorCode: 'interrupted' },
  forked: { status: 'cancelled' },
}

/**
 * Translate one durable DSH session event into zero or more protocol events.
 * Unknown event types are consumed (the DSH cursor still advances) and emit nothing.
 * The caller must persist all emitted drafts with the same DSH sequence cursor.
 */
export function mapDshEvent(state: MapperState, event: DshWireEvent, now: number): SessionEventDraft[] {
  const data = isRecord(event.data) ? event.data : {}
  const ts = Number.isSafeInteger(event.time) && event.time >= 0 ? event.time : now
  const drafts: SessionEventDraft[] = []

  switch (event.type) {
    case 'user/message': {
      const source = isRecord(data.source) ? data.source : {}
      const kind = source.kind
      if (kind !== 'user' && kind !== 'retry') break
      const rpcId = typeof source.rpcId === 'string' ? source.rpcId : undefined
      if (rpcId !== undefined && (state.ownClientMessageIds.has(rpcId) || state.pendingClientMessageIds.has(rpcId))) break
      const messageId = str(data.id, 128, 'u_' + String(event.seq))
      const content = blocksToText(data.content)
      const draft: SessionEventDraft = { type: 'message', ts, messageId, role: 'user', content, status: 'complete' }
      if (rpcId !== undefined && CLIENT_MESSAGE_ID_RE.test(rpcId)) draft.clientMessageId = rpcId
      if (state.currentTurn !== null) draft.turnId = turnIdOf(state.currentTurn)
      drafts.push(draft)
      pushPreview(drafts, state, content, ts)
      break
    }
    case 'assistant/message': {
      const turn = int(data.turn)
      const step = int(data.step)
      if (turn === null || step === null) break
      const message = isRecord(data.message) ? data.message : {}
      const content = blocksToText(message.content)
      const source = isRecord(message.source) ? message.source : {}
      const draft: SessionEventDraft = {
        type: 'message', ts, messageId: assistantMessageIdOf(turn, step), role: 'assistant', content,
        status: data.interrupted === true ? 'cancelled' : 'complete', turnId: turnIdOf(turn),
      }
      if (typeof source.model === 'string' && source.model.length > 0) draft.modelId = truncateCodePoints(source.model, 128)
      drafts.push(draft)
      pushPreview(drafts, state, content, ts)
      break
    }
    case 'tool/call': {
      const callId = str(data.callId, 128)
      if (callId.length === 0) break
      const name = str(data.name, 128, 'tool')
      const turn = int(data.turn)
      state.tools.set(callId, { name, title: name })
      const draft: SessionEventDraft = { type: 'tool', ts, toolId: callId, name, title: name, status: 'started' }
      if (turn !== null) draft.turnId = turnIdOf(turn)
      drafts.push(draft)
      break
    }
    case 'tool/result': {
      const message = isRecord(data.message) ? data.message : {}
      const callId = str(message.toolCallId, 128, isRecord(message.source) ? str(message.source.callId, 128) : '')
      if (callId.length === 0) break
      const known = state.tools.get(callId) ?? { name: 'tool', title: 'Tool' }
      const failed = message.isError === true
      const error = isRecord(data.error) ? data.error : {}
      const draft: SessionEventDraft = {
        type: 'tool', ts, toolId: callId, name: known.name, title: known.title,
        status: failed ? 'failed' : 'completed',
      }
      const turn = int(data.turn)
      if (turn !== null) draft.turnId = turnIdOf(turn)
      if (failed) {
        const code = typeof error.code === 'string' ? truncateCodePoints(error.code, 40) : ''
        draft.summary = code.length > 0 ? 'Failed: ' + code : 'Failed'
      }
      drafts.push(draft)
      break
    }
    case 'turn/start': {
      const turn = int(data.turn)
      if (turn === null) break
      state.currentTurn = turn
      state.lastTurnStatus = 'started'
      drafts.push({ type: 'turn', ts, turnId: turnIdOf(turn), status: 'started' })
      if (state.lastStatus !== 'running') {
        state.lastStatus = 'running'
        drafts.push({ type: 'session', ts, status: 'running' })
      }
      break
    }
    case 'turn/end': {
      const turn = int(data.turn)
      if (turn === null) break
      const reason = isRecord(data.reason) ? data.reason : {}
      const kind = typeof reason.kind === 'string' ? reason.kind : 'unknown'
      const terminal = TURN_TERMINAL[kind] ?? { status: 'failed' as const, errorCode: 'unknown' }
      const turnEvent: SessionEventDraft = { type: 'turn', ts, turnId: turnIdOf(turn), status: terminal.status }
      if (terminal.errorCode !== undefined) turnEvent.errorCode = terminal.errorCode
      else if (terminal.status === 'failed' && kind === 'error') {
        const err = isRecord(reason.error) ? reason.error : {}
        const code = typeof err.code === 'string' && err.code.length > 0 ? truncateCodePoints(err.code, 64) : 'error'
        turnEvent.errorCode = code
      }
      drafts.push(turnEvent)
      if (state.currentTurn === turn) state.currentTurn = null
      state.lastTurnStatus = terminal.status
      const nextStatus: SessionStatus = terminal.status === 'failed' ? 'error' : 'idle'
      if (state.lastStatus !== nextStatus) {
        state.lastStatus = nextStatus
        drafts.push({ type: 'session', ts, status: nextStatus })
      }
      break
    }
    case 'session/title': {
      const title = typeof data.title === 'string' ? truncateCodePoints(data.title.trim(), 500) : ''
      if (title.length === 0) break
      drafts.push({ type: 'session', ts, title })
      break
    }
    default:
      break
  }
  return drafts
}
