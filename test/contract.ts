import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(here, '..')

export function protocolDir(): string | undefined {
  const candidates = [
    process.env.DSH_RELAY_PROTOCOL_DIR,
    path.join(REPO_ROOT, 'protocol'),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0)
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'schema', 'v1', 'rest.schema.json'))) return candidate
  }
  return undefined
}

export interface ContractValidator {
  validate(kind: 'rest' | 'ws' | 'common', def: string, value: unknown): string[]
  fixture(name: string): any
  hasFixture(name: string): boolean
}

/** Loads the protocol JSON Schemas with ajv (draft 2020-12). Returns undefined when protocol/ is not in the repo yet. */
export async function loadContract(): Promise<ContractValidator | undefined> {
  const dir = protocolDir()
  if (dir === undefined) return undefined
  const schemaDir = path.join(dir, 'schema', 'v1')
  const mod: any = await import('ajv/dist/2020.js')
  const Ajv2020 = mod.default?.default ?? mod.default ?? mod
  const ajv = new Ajv2020({ strict: false, allErrors: true })
  const ids = new Map<string, string>()
  for (const name of readdirSync(schemaDir).filter(n => n.endsWith('.schema.json')).sort()) {
    const schema = JSON.parse(readFileSync(path.join(schemaDir, name), 'utf8'))
    ajv.addSchema(schema)
    ids.set(name.replace('.schema.json', ''), schema.$id)
  }
  return {
    validate(kind, def, value) {
      const id = ids.get(kind)
      if (id === undefined) return ['missing schema ' + kind]
      const validate = ajv.compile({ $ref: id + '#/$defs/' + def })
      const ok = validate(value)
      if (ok) return []
      return (validate.errors ?? []).map((e: any) => (e.instancePath || '/') + ' ' + String(e.message))
    },
    fixture(name) {
      return JSON.parse(readFileSync(path.join(dir, 'fixtures', 'v1', name), 'utf8'))
    },
    hasFixture(name) {
      return existsSync(path.join(dir, 'fixtures', 'v1', name))
    },
  }
}
