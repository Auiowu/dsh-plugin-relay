import os from 'node:os'
import path from 'node:path'

/** Default plugin data directory: $DSH_HOME/data/dsh-plugin-relay (same layout as @deepseek-ai/dsh-home-paths). */
export function resolveDataDir(configured: string | undefined, env: NodeJS.ProcessEnv = process.env, homedir: string = os.homedir()): string {
  const value = (configured ?? '').trim()
  if (value.length > 0) return path.resolve(value)
  const dshHome = (env.DSH_HOME ?? '').trim()
  const base = dshHome.length > 0 ? path.resolve(dshHome) : path.join(homedir, '.dsh')
  return path.join(base, 'data', 'dsh-plugin-relay')
}

export function resolveServerName(configured: string | undefined, hostname: string = os.hostname()): string {
  const value = (configured ?? '').trim()
  const fallback = hostname.trim() || 'DSH Relay'
  return Array.from(value.length > 0 ? value : fallback).slice(0, 64).join('')
}
