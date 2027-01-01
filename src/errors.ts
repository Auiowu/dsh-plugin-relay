import { ERROR_HTTP_STATUS, type ErrorCode, type ErrorDetail } from './protocol.ts'

/** An error whose code and HTTP status are fixed by protocol v1. */
export class ProtocolError extends Error {
  code: ErrorCode
  details?: Record<string, unknown>
  retryAfterSeconds?: number
  headers?: Record<string, string>

  constructor(code: ErrorCode, message: string, options: {
    details?: Record<string, unknown>
    retryAfterSeconds?: number
    headers?: Record<string, string>
  } = {}) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
    this.details = options.details
    this.retryAfterSeconds = options.retryAfterSeconds
    this.headers = options.headers
  }

  get status(): number {
    return ERROR_HTTP_STATUS[this.code]
  }

  toDetail(): ErrorDetail {
    const detail: ErrorDetail = { code: this.code, message: this.message.slice(0, 1024) || 'Request failed.' }
    if (this.details !== undefined) detail.details = this.details
    return detail
  }
}

/** Stable failures a backend may report to the protocol layer. */
export type BackendErrorCode = 'not_found' | 'conflict' | 'not_supported' | 'invalid_request' | 'internal'

export class BackendError extends Error {
  code: BackendErrorCode
  details?: Record<string, unknown>

  constructor(code: BackendErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'BackendError'
    this.code = code
    this.details = details
  }
}

export function toProtocolError(error: BackendError): ProtocolError {
  switch (error.code) {
    case 'not_found':
      return new ProtocolError('not_found', error.message || 'The requested resource was not found.', error.details ? { details: error.details } : {})
    case 'conflict':
      return new ProtocolError('conflict', error.message || 'The request conflicts with the current state.', error.details ? { details: error.details } : {})
    case 'not_supported':
      return new ProtocolError('not_supported', error.message || 'This capability is not supported.', error.details ? { details: error.details } : {})
    case 'invalid_request':
      return new ProtocolError('invalid_request', error.message || 'The request is invalid.', error.details ? { details: error.details } : {})
    case 'internal':
    default:
      return new ProtocolError('internal', 'An internal error occurred.')
  }
}
