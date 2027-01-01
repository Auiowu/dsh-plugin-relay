declare const __DSH_RELAY_VERSION__: string | undefined

export const SERVER_VERSION: string = typeof __DSH_RELAY_VERSION__ === 'string' ? __DSH_RELAY_VERSION__ : '0.1.0'
export const PLUGIN_ID = 'dsh-relay'
export const LOG_PREFIX = 'dsh-plugin-relay'
export const DATA_OWNER = 'dsh-plugin-relay'
