/** Minimal structural views of the DSH 0.4.1-alpha.1 values the adapter consumes. */

export interface DshWireEvent {
  type: string
  seq: number
  time: number
  data: unknown
  ignorable?: true
}

export interface DshSessionState {
  cursor?: number
  active?: boolean
  running: boolean
  queue?: unknown
  pendingInput?: string[]
}

export interface DshModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface DshStreamFrame {
  type: 'start' | 'chunk' | 'end'
  attemptId: string
  revision?: number
  turn?: number
  step?: number
  index?: number
  time?: number
  chunk?: { type?: string; text?: unknown }
  outcome?: { kind: 'committed' | 'abandoned'; eventType?: string; seq?: number }
}
