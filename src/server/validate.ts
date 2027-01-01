import { ProtocolError } from '../errors.ts'
import {
  CLIENT_MESSAGE_ID_RE, MAX_TEXT_CODE_POINTS, PAIR_CODE_RE,
  type ClientFrame, type PairDevice, type PairRequest, type SettingsPatch,
} from '../protocol.ts'
import { codePointLength, isPlainObject } from '../util.ts'

export function parseRequestUrl(rawUrl: string | undefined): { pathname: string; segments: string[]; params: Map<string, string[]> } {
  const url = new URL(rawUrl ?? '/', 'https://relay.invalid')
  const params = new Map<string, string[]>()
  for (const [key, value] of url.searchParams) {
    const list = params.get(key)
    if (list === undefined) params.set(key, [value])
    else list.push(value)
  }
  let pathname: string
  try { pathname = decodeURIComponent(url.pathname) } catch { throw new ProtocolError('invalid_request', 'The request path is not valid percent-encoding.') }
  // Keep raw pathname for routing (percent-encoded slashes stay inside a segment), decode segments individually.
  const segments = url.pathname.split('/').slice(1).map((part) => {
    try { return decodeURIComponent(part) } catch { throw new ProtocolError('invalid_request', 'The request path is not valid percent-encoding.') }
  })
  void pathname
  return { pathname: url.pathname, segments, params }
}

export function queryValue(params: Map<string, string[]>, name: string): string | undefined {
  const list = params.get(name)
  if (list === undefined) return undefined
  if (list.length > 1) throw new ProtocolError('invalid_request', `Query parameter "${name}" must not be repeated.`)
  return list[0]
}

export function parseInteger(value: string, name: string, min: number, max: number): number {
  if (!/^[0-9]{1,16}$/.test(value)) throw new ProtocolError('invalid_request', `"${name}" must be a non-negative integer.`)
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ProtocolError('invalid_request', `"${name}" is out of range.`)
  return n
}

function requireString(value: unknown, name: string, min: number, max: number): string {
  if (typeof value !== 'string') throw new ProtocolError('invalid_request', `"${name}" must be a string.`)
  const length = codePointLength(value)
  if (length < min || length > max) throw new ProtocolError('invalid_request', `"${name}" has an invalid length.`)
  return value
}

export function validatePairRequest(body: unknown): PairRequest {
  if (!isPlainObject(body)) throw new ProtocolError('invalid_request', 'The request body must be a JSON object.')
  const code = body.code
  if (typeof code !== 'string' || !PAIR_CODE_RE.test(code)) throw new ProtocolError('invalid_request', 'The pairing request is invalid.')
  const deviceRaw = body.device
  if (!isPlainObject(deviceRaw)) throw new ProtocolError('invalid_request', 'The request body is invalid.')
  const device: PairDevice = {
    name: requireString(deviceRaw.name, 'device.name', 1, 64),
    platform: requireString(deviceRaw.platform, 'device.platform', 1, 32),
  }
  if (deviceRaw.appVersion !== undefined) device.appVersion = requireString(deviceRaw.appVersion, 'device.appVersion', 1, 32)
  return { code, device }
}

export function validateMessageRequest(body: unknown): { clientMessageId: string; text: string } {
  if (!isPlainObject(body)) throw new ProtocolError('invalid_request', 'The request body must be a JSON object.')
  const clientMessageId = body.clientMessageId
  if (typeof clientMessageId !== 'string' || !CLIENT_MESSAGE_ID_RE.test(clientMessageId)) throw new ProtocolError('invalid_request', '"clientMessageId" is invalid.')
  const text = body.text
  if (typeof text !== 'string') throw new ProtocolError('invalid_request', '"text" must be a string.')
  const length = codePointLength(text)
  if (length < 1 || length > MAX_TEXT_CODE_POINTS) throw new ProtocolError('invalid_request', '"text" has an invalid length.')
  if (text.trim().length === 0) throw new ProtocolError('invalid_request', '"text" must not be blank.')
  return { clientMessageId, text }
}

export function validateSettingsPatch(body: unknown): SettingsPatch {
  if (!isPlainObject(body)) throw new ProtocolError('invalid_request', 'The request body must be a JSON object.')
  const patch: SettingsPatch = {}
  let known = 0
  if (Object.prototype.hasOwnProperty.call(body, 'modelId') && body.modelId !== undefined) {
    known += 1
    patch.modelId = requireString(body.modelId, 'modelId', 1, 128)
  }
  if (Object.prototype.hasOwnProperty.call(body, 'reasoning')) {
    known += 1
    if (body.reasoning === null) patch.reasoning = null
    else patch.reasoning = requireString(body.reasoning, 'reasoning', 1, 64)
  }
  if (Object.prototype.hasOwnProperty.call(body, 'teamEnabled') && body.teamEnabled !== undefined) {
    known += 1
    if (typeof body.teamEnabled !== 'boolean') throw new ProtocolError('invalid_request', '"teamEnabled" must be a boolean.')
    patch.teamEnabled = body.teamEnabled
  }
  if (Object.prototype.hasOwnProperty.call(body, 'teamMaxParallel')) {
    known += 1
    const value = body.teamMaxParallel
    if (value === null) patch.teamMaxParallel = null
    else if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 64) patch.teamMaxParallel = value
    else throw new ProtocolError('invalid_request', '"teamMaxParallel" must be an integer between 1 and 64 or null.')
  }
  if (known === 0) throw new ProtocolError('invalid_request', 'The settings patch must contain at least one recognized field.')
  return patch
}

export interface CursorPayload {
  v: 1
  f: string
  u: number
  i: string
}

export function encodeCursor(filter: string, updatedAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, f: filter, u: updatedAt, i: id } satisfies CursorPayload), 'utf8').toString('base64url')
}

export function decodeCursor(cursor: string, filter: string): CursorPayload {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) throw new ProtocolError('invalid_request', 'The cursor is invalid.')
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { throw new ProtocolError('invalid_request', 'The cursor is invalid.') }
  if (!isPlainObject(parsed) || parsed.v !== 1 || parsed.f !== filter || typeof parsed.u !== 'number' || !Number.isFinite(parsed.u) || typeof parsed.i !== 'string' || parsed.i.length === 0) {
    throw new ProtocolError('invalid_request', 'The cursor is invalid for these filters.')
  }
  return { v: 1, f: filter, u: parsed.u, i: parsed.i }
}

export type FrameParse =
  | { ok: true; frame: ClientFrame }
  | { ok: false; errorCode: 'invalid_request' | 'version_unsupported'; message: string; requestType?: string; closeCode?: number }

export function parseClientFrame(value: unknown): FrameParse {
  if (!isPlainObject(value) || typeof value.type !== 'string') return { ok: false, errorCode: 'invalid_request', message: 'The frame must be a JSON object with a string "type".' }
  const type = value.type
  switch (type) {
    case 'hello': {
      if (typeof value.protocolVersion !== 'number' || !Number.isInteger(value.protocolVersion)) {
        return { ok: false, errorCode: 'invalid_request', message: '"protocolVersion" must be the integer 1.', requestType: 'hello', closeCode: 1008 }
      }
      if (value.protocolVersion !== 1) {
        return { ok: false, errorCode: 'version_unsupported', message: 'Unsupported protocol version.', requestType: 'hello' }
      }
      if (value.client !== undefined) {
        if (!isPlainObject(value.client)) return { ok: false, errorCode: 'invalid_request', message: '"client" must be an object.', requestType: 'hello', closeCode: 1008 }
        if (value.client.name !== undefined && (typeof value.client.name !== 'string' || codePointLength(value.client.name) < 1 || codePointLength(value.client.name) > 64)) {
          return { ok: false, errorCode: 'invalid_request', message: '"client.name" is invalid.', requestType: 'hello', closeCode: 1008 }
        }
        if (value.client.version !== undefined && (typeof value.client.version !== 'string' || codePointLength(value.client.version) < 1 || codePointLength(value.client.version) > 32)) {
          return { ok: false, errorCode: 'invalid_request', message: '"client.version" is invalid.', requestType: 'hello', closeCode: 1008 }
        }
      }
      const frame: ClientFrame = { type: 'hello', protocolVersion: 1 }
      if (value.client !== undefined) {
        const client: { name?: string; version?: string } = {}
        if (typeof value.client.name === 'string') client.name = value.client.name
        if (typeof value.client.version === 'string') client.version = value.client.version
        frame.client = client
      }
      return { ok: true, frame }
    }
    case 'subscribe': {
      if (typeof value.sessionId !== 'string' || codePointLength(value.sessionId) < 1 || codePointLength(value.sessionId) > 128) {
        return { ok: false, errorCode: 'invalid_request', message: '"sessionId" is invalid.', requestType: 'subscribe' }
      }
      const frame: ClientFrame = { type: 'subscribe', sessionId: value.sessionId }
      if (value.afterSeq !== undefined) {
        if (typeof value.afterSeq !== 'number' || !Number.isSafeInteger(value.afterSeq) || value.afterSeq < 0) {
          return { ok: false, errorCode: 'invalid_request', message: '"afterSeq" must be a non-negative integer.', requestType: 'subscribe' }
        }
        frame.afterSeq = value.afterSeq
      }
      return { ok: true, frame }
    }
    case 'unsubscribe': {
      if (typeof value.sessionId !== 'string' || codePointLength(value.sessionId) < 1 || codePointLength(value.sessionId) > 128) {
        return { ok: false, errorCode: 'invalid_request', message: '"sessionId" is invalid.', requestType: 'unsubscribe' }
      }
      return { ok: true, frame: { type: 'unsubscribe', sessionId: value.sessionId } }
    }
    case 'ping': {
      if (value.id !== undefined && (typeof value.id !== 'string' || codePointLength(value.id) < 1 || codePointLength(value.id) > 64)) {
        return { ok: false, errorCode: 'invalid_request', message: '"id" is invalid.', requestType: 'ping' }
      }
      const frame: ClientFrame = { type: 'ping' }
      if (typeof value.id === 'string') frame.id = value.id
      return { ok: true, frame }
    }
    default:
      return { ok: false, errorCode: 'invalid_request', message: 'Unknown frame type.', requestType: type.slice(0, 32) }
  }
}
