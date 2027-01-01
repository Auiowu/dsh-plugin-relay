import { BackendError } from './errors.ts'
import type {
  ModelOption, ModelsOptions, OptionsResponse, SessionSettings, SettingsPatch, TeamOptions,
} from './protocol.ts'

export interface ModelRoute {
  provider: string
  model: string
  reasoning?: ModelOption['reasoning']
}

/** Pure PATCH resolution per protocol v1 section 4.1. Never touches DSH. */
export interface ResolvedSettingsPatch {
  modelId?: string
  reasoning?: string | null
  teamEnabled?: boolean
  teamMaxParallel?: number | null
}

export function resolveSettingsPatch(options: OptionsResponse, current: SessionSettings, patch: SettingsPatch): { settings: SessionSettings; modelChanged: boolean; needsModelApply: boolean } {
  const models = options.models
  const team = options.team
  let modelId = current.modelId
  let reasoning = current.reasoning
  let modelChanged = false
  let reasoningChanged = false
  let modelOption: ModelOption | undefined = current.modelId === null ? undefined : models.options.find(m => m.id === current.modelId)

  const hasModel = Object.prototype.hasOwnProperty.call(patch, 'modelId') && patch.modelId !== undefined
  const hasReasoning = Object.prototype.hasOwnProperty.call(patch, 'reasoning')
  const hasTeamEnabled = Object.prototype.hasOwnProperty.call(patch, 'teamEnabled') && patch.teamEnabled !== undefined
  const hasParallel = Object.prototype.hasOwnProperty.call(patch, 'teamMaxParallel')

  if (hasModel) {
    const requested = patch.modelId as string
    if (!models.supported) throw new BackendError('not_supported', 'Changing the model is not supported by this host.')
    const found = models.options.find(m => m.id === requested)
    if (found === undefined) throw new BackendError('invalid_request', 'The requested model is not available in options.models.')
    modelId = found.id
    modelOption = found
    modelChanged = modelId !== current.modelId
    if (!hasReasoning && modelChanged) {
      reasoning = found.reasoning.supported ? found.reasoning.defaultOptionId : null
      reasoningChanged = reasoning !== current.reasoning
    }
  }

  if (hasReasoning) {
    const requested = patch.reasoning
    const finalModel = modelOption
    if (finalModel === undefined || !finalModel.reasoning.supported) {
      if (requested === null) {
        reasoning = null
      } else {
        throw new BackendError('not_supported', 'Reasoning effort is not supported for the selected model.')
      }
    } else if (requested === null) {
      reasoning = finalModel.reasoning.defaultOptionId
    } else {
      if (!finalModel.reasoning.options.some(o => o.id === requested)) {
        throw new BackendError('invalid_request', 'The requested reasoning option is not supported by the selected model.')
      }
      reasoning = requested as string
    }
    reasoningChanged = reasoning !== current.reasoning
  }

  // Normalize reasoning against the final model when the patch did not touch it.
  if (!hasReasoning) {
    if (modelOption === undefined || !modelOption.reasoning.supported) reasoning = null
    else if (reasoning === null || !modelOption.reasoning.options.some(o => o.id === reasoning)) {
      reasoning = modelOption.reasoning.defaultOptionId
    }
  }

  let teamEnabled = current.teamEnabled
  if (hasTeamEnabled) {
    const requested = patch.teamEnabled as boolean
    if (requested) {
      if (!team.supported) throw new BackendError('not_supported', 'Enabling the agent team is not supported by this host.')
      teamEnabled = true
    } else {
      teamEnabled = false
    }
  }
  if (!team.supported) teamEnabled = false

  let teamMaxParallel = current.teamMaxParallel
  const limit = team.parallelLimit
  if (hasParallel) {
    const requested = patch.teamMaxParallel
    if (requested === null || requested === undefined) {
      teamMaxParallel = limit.supported ? limit.default : null
    } else {
      if (!limit.supported) throw new BackendError('not_supported', 'The team parallel limit is not supported by this host.')
      if (!Number.isInteger(requested) || limit.min === null || limit.max === null || requested < limit.min || requested > limit.max) {
        throw new BackendError('invalid_request', 'teamMaxParallel is outside the supported range.')
      }
      teamMaxParallel = requested
    }
  }
  if (!limit.supported) teamMaxParallel = null

  return {
    settings: { modelId, reasoning, teamEnabled, teamMaxParallel },
    modelChanged,
    needsModelApply: modelChanged || reasoningChanged,
  }
}

/** Find the ModelOption for a current settings value; falls back to the declared default. */
export function normalizeCurrentSettings(options: OptionsResponse, current: SessionSettings): SessionSettings {
  const models: ModelsOptions = options.models
  if (!models.supported) {
    return { modelId: null, reasoning: null, teamEnabled: false, teamMaxParallel: null }
  }
  let option = current.modelId === null ? undefined : models.options.find(m => m.id === current.modelId)
  if (option === undefined) option = models.options.find(m => m.id === models.defaultModelId) ?? models.options[0]
  if (option === undefined) return { modelId: null, reasoning: null, teamEnabled: false, teamMaxParallel: null }
  let reasoning: string | null = null
  if (option.reasoning.supported) {
    reasoning = current.reasoning !== null && option.reasoning.options.some(o => o.id === current.reasoning) ? current.reasoning : option.reasoning.defaultOptionId
  }
  const team: TeamOptions = options.team
  let teamMaxParallel: number | null = null
  if (team.supported && team.parallelLimit.supported) {
    const value = current.teamMaxParallel
    teamMaxParallel = value !== null && team.parallelLimit.min !== null && team.parallelLimit.max !== null && value >= team.parallelLimit.min && value <= team.parallelLimit.max
      ? value : team.parallelLimit.default
  }
  return {
    modelId: option.id,
    reasoning,
    teamEnabled: team.supported ? current.teamEnabled : false,
    teamMaxParallel,
  }
}

export function normalizeOptions(options: OptionsResponse): OptionsResponse {
  const models = options.models
  const modelList: ModelOption[] = models.supported ? models.options.map((model) => {
    if (model.reasoning.supported) {
      const optionsList = model.reasoning.options
      const def = model.reasoning.defaultOptionId !== null && optionsList.some(o => o.id === model.reasoning.defaultOptionId)
        ? model.reasoning.defaultOptionId : (optionsList[0]?.id ?? null)
      return { ...model, reasoning: { supported: optionsList.length > 0, options: optionsList, defaultOptionId: optionsList.length > 0 ? def : null } }
    }
    return { ...model, reasoning: { supported: false, options: [], defaultOptionId: null } }
  }) : []
  const defaultModelId = modelList.some(m => m.id === models.defaultModelId) ? models.defaultModelId : (modelList[0]?.id ?? null)
  const supported = modelList.length > 0
  const team = options.team
  const parallelSupported = team.supported && team.parallelLimit.supported && team.parallelLimit.min !== null && team.parallelLimit.max !== null && team.parallelLimit.default !== null
  return {
    models: { supported, options: supported ? modelList : [], defaultModelId: supported ? defaultModelId : null },
    team: {
      supported: team.supported,
      defaultEnabled: team.supported ? team.defaultEnabled : false,
      parallelLimit: parallelSupported
        ? { supported: true, min: team.parallelLimit.min, max: team.parallelLimit.max, default: team.parallelLimit.default }
        : { supported: false, min: null, max: null, default: null },
    },
  }
}
