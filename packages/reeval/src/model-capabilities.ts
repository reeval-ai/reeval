// Static capability lookups for `direct()` provider models, backed by each AI SDK provider
// package's catalog. Every check fails open: unlisted models, `'unknown'` values and conditional
// capabilities (`{ condition }`) are treated as supported so newer or custom IDs are never blocked.
import type { ModelCapability } from '@ai-sdk/provider'

export type DirectCapabilityProvider = 'anthropic' | 'google' | 'openai' | 'typesafe-ai'

export type DirectLanguageCapabilities = {
  readonly inputs?: { readonly image?: ModelCapability; readonly audio?: ModelCapability }
  readonly objectGeneration?: ModelCapability
  readonly tools?: { readonly usage?: ModelCapability; readonly streaming?: ModelCapability }
}

export type DirectDecisionQuestionType = 'boolean' | 'choice' | 'score' | 'box'

export type DirectDecisionCapabilities = {
  readonly inputs?: { readonly image?: ModelCapability }
  readonly questionTypes?: Partial<Record<DirectDecisionQuestionType, ModelCapability>>
}

export type DirectModelCapabilities = {
  readonly provider: DirectCapabilityProvider
  readonly modelId: string
  readonly language?: DirectLanguageCapabilities
  readonly decision?: DirectDecisionCapabilities
}

export type LanguageCapabilityNeeds = {
  readonly objectGeneration?: boolean
  readonly tools?: boolean
  readonly image?: boolean
}

export type DecisionCapabilityNeeds = {
  readonly hasImage?: boolean
  readonly questionTypes?: readonly DirectDecisionQuestionType[]
}

const DATE_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/

const DECISION_SUGGESTIONS: Partial<
  Record<DirectCapabilityProvider, { model: string; label: string }>
> = {
  openai: { model: 'openai/gpt-6-luna', label: "OpenAI's Decisions API" },
  google: { model: 'google/gemini-decision-1', label: "Google's Decisions API" },
}

function lookupWithDateFallback<T>(
  id: string,
  lookup: (modelId: string) => T | undefined,
): T | undefined {
  const exact = lookup(id)
  if (exact !== undefined) return exact
  const undated = id.replace(DATE_SUFFIX, '')
  return undated !== id ? lookup(undated) : undefined
}

/**
 * Looks up static capabilities for a `direct()` `<provider>/<id>` model, lazily importing only
 * that provider's package. Returns `undefined` for non-direct providers and unlisted model IDs.
 */
export async function directModelCapabilities(
  model: string,
): Promise<DirectModelCapabilities | undefined> {
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return undefined
  const provider = model.slice(0, slash)
  const id = model.slice(slash + 1)
  switch (provider) {
    case 'openai': {
      const { openaiModelCapabilities } = await import('@ai-sdk/openai')
      const entry = lookupWithDateFallback(id, openaiModelCapabilities)
      if (!entry) return undefined
      const language = entry.endpoints.responses?.capabilities ?? entry.endpoints.chat?.capabilities
      const decision = entry.endpoints.decision?.capabilities
      return {
        provider: 'openai',
        modelId: entry.modelId,
        ...(language ? { language } : {}),
        ...(decision ? { decision } : {}),
      }
    }
    case 'anthropic': {
      const { anthropicModelCapabilities } = await import('@ai-sdk/anthropic')
      const entry = lookupWithDateFallback(id, anthropicModelCapabilities)
      if (!entry) return undefined
      const language = entry.endpoints.messages?.capabilities
      if (!language) return undefined
      // Anthropic's decisionModel() wraps Messages, so every listed Messages model supports decisions.
      return {
        provider: 'anthropic',
        modelId: entry.modelId,
        language,
        decision: { inputs: { image: language.inputs?.image } },
      }
    }
    case 'google': {
      const { googleModelCapabilities } = await import('@ai-sdk/google')
      const entry = lookupWithDateFallback(id, googleModelCapabilities)
      if (!entry) return undefined
      const language =
        entry.endpoints.generateContent?.capabilities ??
        (entry.endpoints.interactions?.operation === 'language' ? {} : undefined)
      const decision = entry.endpoints.decision?.capabilities
      return {
        provider: 'google',
        modelId: entry.modelId,
        ...(language ? { language } : {}),
        ...(decision ? { decision } : {}),
      }
    }
    case 'typesafe-ai': {
      const { typeSafeAiModelCapabilities } = await import('@ai-sdk/typesafe-ai')
      const entry = lookupWithDateFallback(id, typeSafeAiModelCapabilities)
      if (!entry) return undefined
      const decision = entry.endpoints.decision?.capabilities
      return {
        provider: 'typesafe-ai',
        modelId: entry.modelId,
        ...(decision ? { decision } : {}),
      }
    }
    default:
      return undefined
  }
}

/** True only when the catalog explicitly declares the capability unsupported. */
export const isExplicitlyUnsupported = (capability: ModelCapability | undefined): boolean =>
  capability === false

/** True when a decision state array carries at least one image file part. */
export function stateHasImage(state: unknown): boolean {
  if (!Array.isArray(state)) return false
  return state.some((part) => {
    if (typeof part !== 'object' || part === null) return false
    const { type, mediaType } = part as { type?: unknown; mediaType?: unknown }
    if (type !== 'file' || typeof mediaType !== 'string') return false
    const mt = mediaType.trim().toLowerCase()
    return mt === 'image' || mt.startsWith('image/')
  })
}

/**
 * Pure check for a `direct()` language model against required capabilities. Fails open when `caps`
 * is `undefined` or a capability is `'unknown'` / conditional.
 */
export function languageModelCapabilityProblem(
  model: string,
  caps: DirectModelCapabilities | undefined,
  needs: LanguageCapabilityNeeds,
  what: string,
): string | undefined {
  if (!caps) return undefined
  if (!caps.language) {
    if (caps.decision) {
      return `${what} "${model}" is a decision-only model and can't run language generation. Use a language model, e.g. 'google/gemini-3.8-flash'.`
    }
    return `${what} "${model}" doesn't support language generation. Use a language model, e.g. 'google/gemini-3.8-flash'.`
  }
  if (needs.objectGeneration && isExplicitlyUnsupported(caps.language.objectGeneration)) {
    return `${what} "${model}" doesn't support structured output. Use a language model that supports structured output, e.g. 'google/gemini-3.8-flash'.`
  }
  if (needs.tools && isExplicitlyUnsupported(caps.language.tools?.usage)) {
    return `${what} "${model}" doesn't support tool calling. Use a language model that supports tools, e.g. 'google/gemini-3.8-flash'.`
  }
  if (needs.image && isExplicitlyUnsupported(caps.language.inputs?.image)) {
    return `${what} "${model}" doesn't accept image inputs. Use a language model that accepts images, e.g. 'google/gemini-3.8-flash'.`
  }
  return undefined
}

/**
 * Pure check for a `direct()` decision model against required endpoints, image inputs and question
 * types. Fails open when `caps` is `undefined` or a capability is `'unknown'` / conditional.
 */
export function decisionModelCapabilityProblem(
  model: string,
  caps: DirectModelCapabilities | undefined,
  needs: DecisionCapabilityNeeds = {},
  what = 'the judge model',
): string | undefined {
  if (!caps) return undefined
  if (!caps.decision) {
    const suggestion = DECISION_SUGGESTIONS[caps.provider]
    if (suggestion) {
      return `${what} "${model}" isn't a decision model: ${caps.provider}/* decision calls use ${suggestion.label}. Use a decision model such as '${suggestion.model}'.`
    }
    return `${what} "${model}" isn't a decision model. Use a decision model such as 'typesafe-ai/jev-1.14.0'.`
  }
  if (needs.hasImage && isExplicitlyUnsupported(caps.decision.inputs?.image)) {
    return `${what} "${model}" doesn't accept image inputs. Drop image artifacts or use a vision-capable model.`
  }
  if (needs.questionTypes) {
    for (const type of needs.questionTypes) {
      if (isExplicitlyUnsupported(caps.decision.questionTypes?.[type])) {
        return `${what} "${model}" doesn't support ${type} decision questions.`
      }
    }
  }
  return undefined
}

export async function checkDirectLanguageModel(
  model: string,
  needs: LanguageCapabilityNeeds,
  what: string,
): Promise<string | undefined> {
  return languageModelCapabilityProblem(model, await directModelCapabilities(model), needs, what)
}

export async function checkDirectDecisionModel(
  model: string,
  needs: DecisionCapabilityNeeds = {},
  what = 'the judge model',
): Promise<string | undefined> {
  return decisionModelCapabilityProblem(model, await directModelCapabilities(model), needs, what)
}
