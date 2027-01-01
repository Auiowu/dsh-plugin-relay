import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendError } from '../src/errors.ts'
import { normalizeCurrentSettings, normalizeOptions, resolveSettingsPatch } from '../src/settings.ts'
import type { OptionsResponse, SessionSettings } from '../src/protocol.ts'

function fullOptions(): OptionsResponse {
  return normalizeOptions({
    models: {
      supported: true,
      defaultModelId: 'model-alpha',
      options: [
        { id: 'model-alpha', label: 'Alpha', reasoning: { supported: true, options: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }], defaultOptionId: 'medium' } },
        { id: 'model-beta', label: 'Beta', reasoning: { supported: false, options: [], defaultOptionId: null } },
      ],
    },
    team: { supported: true, defaultEnabled: false, parallelLimit: { supported: true, min: 1, max: 4, default: 2 } },
  })
}

function unsupportedTeam(options: OptionsResponse): OptionsResponse {
  return {
    models: options.models,
    team: { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } },
  }
}

const current: SessionSettings = { modelId: 'model-alpha', reasoning: 'high', teamEnabled: false, teamMaxParallel: null }

test('normalizeOptions repairs reasoning defaults and unsupported shapes', () => {
  const normalized = normalizeOptions({
    models: {
      supported: true, defaultModelId: 'missing',
      options: [
        { id: 'a', label: 'A', reasoning: { supported: true, options: [{ id: 'x', label: 'X' }], defaultOptionId: 'nope' } },
        { id: 'b', label: 'B', reasoning: { supported: false, options: [{ id: 'y', label: 'Y' }], defaultOptionId: 'y' } },
      ],
    },
    team: { supported: false, defaultEnabled: true, parallelLimit: { supported: true, min: 1, max: 2, default: 1 } },
  })
  assert.equal(normalized.models.defaultModelId, 'a')
  assert.equal(normalized.models.options[0]!.reasoning.defaultOptionId, 'x')
  assert.deepEqual(normalized.models.options[1]!.reasoning, { supported: false, options: [], defaultOptionId: null })
  assert.deepEqual(normalized.team, { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } })
  const empty = normalizeOptions({ models: { supported: true, options: [], defaultModelId: 'a' }, team: { supported: true, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } } })
  assert.equal(empty.models.supported, false)
  assert.equal(empty.models.defaultModelId, null)
})

test('changing modelId without reasoning resolves the new model default', () => {
  const options = fullOptions()
  const result = resolveSettingsPatch(options, current, { modelId: 'model-beta' })
  assert.deepEqual(result.settings, { modelId: 'model-beta', reasoning: null, teamEnabled: false, teamMaxParallel: null })
  assert.equal(result.modelChanged, true)
  assert.equal(result.needsModelApply, true)
  const back = resolveSettingsPatch(options, { ...current, modelId: 'model-beta', reasoning: null }, { modelId: 'model-alpha' })
  assert.deepEqual(back.settings, { modelId: 'model-alpha', reasoning: 'medium', teamEnabled: false, teamMaxParallel: null })
})

test('passing the same modelId keeps the current reasoning (treated as unchanged)', () => {
  const options = fullOptions()
  const result = resolveSettingsPatch(options, current, { modelId: 'model-alpha' })
  assert.deepEqual(result.settings, current)
  assert.equal(result.modelChanged, false)
  assert.equal(result.needsModelApply, false)
  const betaCurrent: SessionSettings = { modelId: 'model-beta', reasoning: null, teamEnabled: false, teamMaxParallel: null }
  const sameBeta = resolveSettingsPatch(options, betaCurrent, { modelId: 'model-beta' })
  assert.deepEqual(sameBeta.settings, betaCurrent)
  assert.equal(sameBeta.needsModelApply, false)
})

test('model change plus explicit reasoning validates against the final model', () => {
  const options = fullOptions()
  const ok = resolveSettingsPatch(options, current, { modelId: 'model-alpha', reasoning: 'low' })
  assert.equal(ok.settings.reasoning, 'low')
  assert.equal(ok.needsModelApply, true)
  assert.throws(() => resolveSettingsPatch(options, current, { modelId: 'model-alpha', reasoning: 'turbo' }), (error: unknown) => error instanceof BackendError && error.code === 'invalid_request')
  // Model beta does not support reasoning: a non-null value is not_supported, null resolves to null.
  assert.throws(() => resolveSettingsPatch(options, current, { modelId: 'model-beta', reasoning: 'low' }), (error: unknown) => error instanceof BackendError && error.code === 'not_supported')
  const betaNull = resolveSettingsPatch(options, current, { modelId: 'model-beta', reasoning: null })
  assert.equal(betaNull.settings.reasoning, null)
})

test('reasoning null resolves to the current model default; invalid reasoning is invalid_request', () => {
  const options = fullOptions()
  const reset = resolveSettingsPatch(options, current, { reasoning: null })
  assert.equal(reset.settings.reasoning, 'medium')
  assert.equal(reset.needsModelApply, true)
  assert.throws(() => resolveSettingsPatch(options, current, { reasoning: 'ultra' }), (error: unknown) => error instanceof BackendError && error.code === 'invalid_request')
  const same = resolveSettingsPatch(options, current, { reasoning: 'high' })
  assert.equal(same.needsModelApply, false)
})

test('unknown model ids are invalid_request; unsupported models are not_supported', () => {
  const options = fullOptions()
  assert.throws(() => resolveSettingsPatch(options, current, { modelId: 'missing' }), (error: unknown) => error instanceof BackendError && error.code === 'invalid_request')
  const noModels: OptionsResponse = normalizeOptions({
    models: { supported: false, options: [], defaultModelId: null },
    team: { supported: false, defaultEnabled: false, parallelLimit: { supported: false, min: null, max: null, default: null } },
  })
  assert.throws(() => resolveSettingsPatch(noModels, { modelId: null, reasoning: null, teamEnabled: false, teamMaxParallel: null }, { modelId: 'model-alpha' }), (error: unknown) => error instanceof BackendError && error.code === 'not_supported')
})


test('teamEnabled true requires support; false is always allowed', () => {
  const unsupported = unsupportedTeam(fullOptions())
  assert.throws(() => resolveSettingsPatch(unsupported, current, { teamEnabled: true }), (error: unknown) => error instanceof BackendError && error.code === 'not_supported')
  assert.equal(resolveSettingsPatch(unsupported, current, { teamEnabled: false }).settings.teamEnabled, false)
  const supported = fullOptions()
  assert.equal(resolveSettingsPatch(supported, current, { teamEnabled: true }).settings.teamEnabled, true)
})

test('teamMaxParallel validates support and range; null resolves to default', () => {
  const unsupported = unsupportedTeam(fullOptions())
  assert.throws(() => resolveSettingsPatch(unsupported, current, { teamMaxParallel: 2 }), (error: unknown) => error instanceof BackendError && error.code === 'not_supported')
  assert.equal(resolveSettingsPatch(unsupported, current, { teamMaxParallel: null }).settings.teamMaxParallel, null)
  const supported = fullOptions()
  assert.equal(resolveSettingsPatch(supported, current, { teamMaxParallel: 3 }).settings.teamMaxParallel, 3)
  assert.equal(resolveSettingsPatch(supported, current, { teamMaxParallel: null }).settings.teamMaxParallel, 2)
  assert.throws(() => resolveSettingsPatch(supported, current, { teamMaxParallel: 9 }), (error: unknown) => error instanceof BackendError && error.code === 'invalid_request')
})

test('normalizeCurrentSettings repairs unknown models, invalid reasoning and unsupported team', () => {
  const options = fullOptions()
  assert.deepEqual(normalizeCurrentSettings(options, { modelId: 'gone', reasoning: 'x', teamEnabled: true, teamMaxParallel: 3 }), { modelId: 'model-alpha', reasoning: 'medium', teamEnabled: true, teamMaxParallel: 3 })
  assert.deepEqual(normalizeCurrentSettings(options, { modelId: 'model-beta', reasoning: 'high', teamEnabled: false, teamMaxParallel: null }), { modelId: 'model-beta', reasoning: null, teamEnabled: false, teamMaxParallel: 2 })
  const unsupported = unsupportedTeam(options)
  assert.deepEqual(normalizeCurrentSettings(unsupported, { modelId: 'model-alpha', reasoning: 'high', teamEnabled: true, teamMaxParallel: 2 }), { modelId: 'model-alpha', reasoning: 'high', teamEnabled: false, teamMaxParallel: null })
})
