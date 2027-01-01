/** DSH Relay protocol v1 wire types and constants. Contract authority: protocol/v1.md + schema/v1. */

export const PROTOCOL_VERSION = 1 as const;
export const PROTOCOL_HEADER = 'X-DSH-Relay-Protocol';
export const MAX_REST_BODY_BYTES = 128 * 1024;
export const MAX_HEADER_BYTES = 16 * 1024;
export const MAX_WS_MESSAGE_BYTES = 2 * 1024 * 1024;
export const MAX_WS_SUBSCRIPTIONS = 16;
export const MAX_REPLAY_EVENTS = 500;
export const MAX_TEXT_CODE_POINTS = 16384;

export type ErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'method_not_allowed'
  | 'unsupported_media_type'
  | 'version_unsupported'
  | 'pairing_failed'
  | 'pairing_expired'
  | 'rate_limited'
  | 'conflict'
  | 'not_supported'
  | 'payload_too_large'
  | 'internal';

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  unsupported_media_type: 415,
  version_unsupported: 426,
  pairing_failed: 403,
  pairing_expired: 403,
  rate_limited: 429,
  conflict: 409,
  not_supported: 409,
  payload_too_large: 413,
  internal: 500,
};

export interface ErrorDetail {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ErrorBody {
  error: ErrorDetail;
}

export interface Capabilities {
  models: boolean;
  reasoning: boolean;
  team: boolean;
  teamParallelLimit: boolean;
}

export interface ServerInfo {
  name: string;
  protocolVersion: 1;
  serverVersion: string;
  pairingEnabled: boolean;
  capabilities: Capabilities;
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
}

export interface Workspace {
  id: string;
  name: string;
}

export interface ReasoningOption {
  id: string;
  label: string;
}

export interface ReasoningOptions {
  supported: boolean;
  options: ReasoningOption[];
  defaultOptionId: string | null;
}

export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  reasoning: ReasoningOptions;
}

export interface ModelsOptions {
  supported: boolean;
  options: ModelOption[];
  defaultModelId: string | null;
}

export interface ParallelLimitOptions {
  supported: boolean;
  min: number | null;
  max: number | null;
  default: number | null;
}

export interface TeamOptions {
  supported: boolean;
  defaultEnabled: boolean;
  parallelLimit: ParallelLimitOptions;
}

export interface OptionsResponse {
  models: ModelsOptions;
  team: TeamOptions;
}

export type SessionStatus = 'idle' | 'running' | 'awaiting_action' | 'error';

export interface SessionSummary {
  id: string;
  title: string;
  workspaceId: string | null;
  workspaceName: string | null;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  lastMessagePreview?: string;
}

export interface SessionSettings {
  modelId: string | null;
  reasoning: string | null;
  teamEnabled: boolean;
  teamMaxParallel: number | null;
}

export interface SettingsPatch {
  modelId?: string;
  reasoning?: string | null;
  teamEnabled?: boolean;
  teamMaxParallel?: number | null;
}

export interface MessageEvent {
  seq: number;
  type: 'message';
  ts: number;
  messageId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  status: 'complete' | 'failed' | 'cancelled';
  clientMessageId?: string;
  turnId?: string;
  modelId?: string;
}

export interface ToolEvent {
  seq: number;
  type: 'tool';
  ts: number;
  toolId: string;
  name: string;
  title: string;
  status: 'started' | 'completed' | 'failed';
  turnId?: string;
  summary?: string;
}

export interface TurnEvent {
  seq: number;
  type: 'turn';
  ts: number;
  turnId: string;
  status: 'started' | 'completed' | 'failed' | 'cancelled';
  errorCode?: string;
}

export interface SessionSummaryEvent {
  seq: number;
  type: 'session';
  ts: number;
  status?: SessionStatus;
  title?: string;
  lastMessagePreview?: string | null;
}

export type SessionEvent = MessageEvent | ToolEvent | TurnEvent | SessionSummaryEvent;
export type SessionEventDraft =
  | Omit<MessageEvent, 'seq'>
  | Omit<ToolEvent, 'seq'>
  | Omit<TurnEvent, 'seq'>
  | Omit<SessionSummaryEvent, 'seq'>;

export interface PairDevice {
  name: string;
  platform: string;
  appVersion?: string;
}

export interface PairRequest {
  code: string;
  device: PairDevice;
}

export interface PairResponse {
  token: string;
  device: DeviceInfo;
  server: ServerInfo;
}

export interface MeResponse {
  device: DeviceInfo;
  server: ServerInfo;
}

export interface WorkspacesResponse {
  items: Workspace[];
}

export interface SessionsPage {
  items: SessionSummary[];
  nextCursor: string | null;
}

export interface SnapshotResponse {
  session: SessionSummary;
  settings: SessionSettings;
  latestSeq: number;
  oldestSeq: number | null;
  hasMoreBefore: boolean;
  events: SessionEvent[];
}

export interface EventsPage {
  sessionId: string;
  events: SessionEvent[];
  latestSeq: number;
  hasMoreBefore: boolean;
}

export interface MessageAccepted {
  accepted: true;
  sessionId: string;
  clientMessageId: string;
  messageId: string;
  seq: number;
}

export interface CancelResponse {
  sessionId: string;
  cancelRequested: boolean;
}

export interface SettingsResponse {
  sessionId: string;
  settings: SessionSettings;
}

export type ResyncReason = 'backlog_exceeded' | 'gap_unavailable' | 'seq_ahead' | 'slow_consumer';

export interface HelloFrame {
  type: 'hello';
  protocolVersion: number;
  client?: { name?: string; version?: string };
}

export interface SubscribeFrame {
  type: 'subscribe';
  sessionId: string;
  afterSeq?: number;
}

export interface UnsubscribeFrame {
  type: 'unsubscribe';
  sessionId: string;
}

export interface PingFrame {
  type: 'ping';
  id?: string;
}

export type ClientFrame = HelloFrame | SubscribeFrame | UnsubscribeFrame | PingFrame;

export interface SubscribedFrame {
  type: 'subscribed';
  sessionId: string;
  afterSeq: number;
  latestSeq: number;
}

export interface EventFrame {
  type: 'event';
  sessionId: string;
  event: SessionEvent;
}

export interface DeltaFrame {
  type: 'delta';
  sessionId: string;
  turnId: string;
  messageId: string;
  delta: string;
}

export interface ResyncRequiredFrame {
  type: 'resync_required';
  sessionId: string;
  reason: ResyncReason;
  afterSeq: number;
  latestSeq: number;
}

export interface PongFrame {
  type: 'pong';
  id?: string;
  serverTime: number;
}

export interface ErrorFrame {
  type: 'error';
  error: ErrorDetail;
  sessionId?: string;
  requestType?: string;
}

export type ServerFrame =
  | SubscribedFrame
  | EventFrame
  | DeltaFrame
  | ResyncRequiredFrame
  | PongFrame
  | ErrorFrame;

/** Close codes defined by protocol v1 section 7.3. */
export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1008,
  messageTooBig: 1009,
  internalError: 1011,
  unauthenticated: 4401,
  deviceRevoked: 4403,
  sessionNotFound: 4404,
  idleTimeout: 4408,
  versionUnsupported: 4426,
  resourceLimit: 4429,
} as const;

export const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
export const PAIR_CODE_RE = /^[A-Za-z0-9._~-]{16,128}$/;
export const TOKEN_RE = /^dsr1_[A-Za-z0-9_-]{43}$/;
