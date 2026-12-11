// Prices a session from its tokens when its harness recorded no cost. A recorded cost always wins;
// an estimate is marked `estimated` wherever it's shown. Sessions are priced when they're read, in
// the reader's environment, never when a hook records them, so a price change reaches every
// session at once. The prices are reeval's own (prices.ts): a `REEVAL_PRICES` file first, then
// models.dev's as last cached on this machine, then the bundled table below. `reeval sessions`
// refreshes models.dev's copy unless `REEVAL_SESSIONS_NO_PRICE_FETCH=1`; hooks never fetch.
import { priceFor, priceKey } from '../cost.ts'
import { cachedModelsDevPrices, loadPrices, ownPricesSync, type Price } from '../prices.ts'
import type { ModelUsage, SessionCostSource, SessionRecord } from './types.ts'

/** Set to `1` to keep `reeval sessions` from fetching prices: it prices from the cache and bundle. */
export const SESSIONS_NO_PRICE_FETCH_ENV = 'REEVAL_SESSIONS_NO_PRICE_FETCH'

/** A model's price in USD per million tokens, or null when it has none. */
export type SessionPricer = (model: string) => Price | null

/**
 * List prices for the models sessions record most, in USD per million tokens (input, cache read,
 * cache write, output), used when no listed price covers a model: on a machine that has never
 * fetched prices, or for Cursor's own models, which no public list carries. A model whose maker
 * publishes no cache-write rate (Cursor's, OpenAI's before GPT-5.6) has its input rate in that
 * slot, as `prices.ts` gives a models.dev row without one. Cursor records its Fast variant of
 * Composer 2.5 as plain `composer-2.5`, so those sessions are priced at the standard rate.
 */
export const BUNDLED_PRICES: Readonly<Record<string, Price>> = {
  'claude-fable-5-2': [8, 0.2, 10, 40],
  'claude-fable-5-2-fast': [16, 0.4, 20, 80],
  'claude-fable-5-1': [10, 0.25, 12.5, 50],
  'claude-fable-5': [10, 1, 12.5, 50],
  'claude-opus-5-5': [4, 0.2, 5, 20],
  'claude-opus-5-5-fast': [8, 0.4, 10, 40],
  'claude-opus-5': [5, 0.5, 6.25, 25],
  'claude-opus-5-fast': [10, 1, 12.5, 50],
  'claude-opus-4-8': [5, 0.5, 6.25, 25],
  'claude-opus-4-7': [5, 0.5, 6.25, 25],
  'claude-opus-4-6': [5, 0.5, 6.25, 25],
  'claude-opus-4-5': [5, 0.5, 6.25, 25],
  'claude-opus-4-1': [15, 1.5, 18.75, 75],
  'claude-opus-4': [15, 1.5, 18.75, 75],
  'claude-sonnet-5-5': [2, 0.1, 2.5, 10],
  'claude-sonnet-5': [2, 0.2, 2.5, 10],
  'claude-sonnet-4-6': [3, 0.3, 3.75, 15],
  'claude-sonnet-4-5': [3, 0.3, 3.75, 15],
  'claude-sonnet-4': [3, 0.3, 3.75, 15],
  'claude-haiku-5-5': [0.1, 0.01, 0.125, 0.5],
  'claude-haiku-4-5': [1, 0.1, 1.25, 5],
  'gpt-5': [1.25, 0.125, 1.25, 10],
  'gpt-5-codex': [1.25, 0.125, 1.25, 10],
  'gpt-5-mini': [0.25, 0.025, 0.25, 2],
  'gpt-5-nano': [0.05, 0.005, 0.05, 0.4],
  'gpt-5.1': [1.25, 0.125, 1.25, 10],
  'gpt-5.1-codex': [1.25, 0.125, 1.25, 10],
  'gpt-5.1-codex-max': [1.25, 0.125, 1.25, 10],
  'gpt-5.1-codex-mini': [0.25, 0.025, 0.25, 2],
  'gpt-5.2': [1.75, 0.175, 1.75, 14],
  'gpt-5.2-codex': [1.75, 0.175, 1.75, 14],
  'gpt-5.3-codex': [1.75, 0.175, 1.75, 14],
  'gpt-5.4': [2.5, 0.25, 2.5, 15],
  'gpt-5.4-mini': [0.75, 0.075, 0.75, 4.5],
  'gpt-5.4-nano': [0.2, 0.02, 0.2, 1.25],
  'gpt-5.5': [5, 0.5, 5, 30],
  'gpt-5.6': [5, 0.5, 6.25, 30],
  'gpt-5.6-codex': [5, 0.5, 6.25, 30],
  'composer-2.5': [0.5, 0.2, 0.5, 2.5],
  'composer-2': [0.5, 0.2, 0.5, 2.5],
  'composer-1.5': [3.5, 0.35, 3.5, 17.5],
  'composer-1': [1.25, 0.125, 1.25, 10],
}

/**
 * A model id as the price lists write it: Bedrock's `us.anthropic.claude-…-v1:0` and Vertex's
 * `claude-…@20251001` as the first-party id they serve.
 */
export function pricingModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/@.*$/, '')
}

const hasTokens = (u: ModelUsage) => u.input + u.output + u.cacheRead + u.cacheWrite > 0

/** A token count to bill: a negative or non-finite one bills nothing. */
const billable = (tokens: number) => (Number.isFinite(tokens) ? Math.max(0, tokens) : 0)

/** What `usage` costs at `price`, with 1-hour cache writes at twice the input rate. */
export function usageCostUsd(
  usage: ModelUsage,
  [input, cacheRead, cacheWrite, output]: Price,
): number {
  const lines: ReadonlyArray<readonly [tokens: number, usdPerMillion: number]> = [
    [usage.input, input],
    [usage.output, output],
    [usage.cacheRead, cacheRead],
    [usage.cacheWrite - usage.cacheWrite1h, cacheWrite],
    [Math.min(usage.cacheWrite1h, usage.cacheWrite), input * 2],
  ]
  return lines.reduce((usd, [tokens, rate]) => usd + billable(tokens) * rate, 0) / 1e6
}

/** The model's price, at its fast speed's own price where it lists one. */
function priceOfUsage(usage: ModelUsage, pricer: SessionPricer): Price | null {
  if (usage.model === null) return null
  const id = pricingModelId(usage.model)
  return (usage.fast ? pricer(`${id}-fast`) : null) ?? pricer(id)
}

/**
 * The session's cost priced from its tokens, rounded to a millionth of a dollar; null when it has
 * no tokens or any of them is on a model with no price, since a partial sum would undercount.
 */
export function estimateCostUsd(
  usages: readonly ModelUsage[],
  pricer: SessionPricer,
): number | null {
  let total = 0
  let priced = false
  for (const usage of usages) {
    if (!hasTokens(usage)) continue
    const price = priceOfUsage(usage, pricer)
    if (!price) return null
    total += usageCostUsd(usage, price)
    priced = true
  }
  return priced ? Math.round(total * 1e6) / 1e6 : null
}

/**
 * The session's cost estimated from its tokens by model where it has them, or else from its totals
 * at its model's price with every cache write at the 5-minute rate; null as for
 * {@link estimateCostUsd}.
 */
export function estimateSessionCostUsd(
  session: SessionRecord,
  pricer: SessionPricer,
): number | null {
  const usages: readonly ModelUsage[] = session.modelUsage?.length
    ? session.modelUsage
    : [
        {
          model: session.model,
          fast: false,
          input: session.inputTokens,
          output: session.outputTokens,
          cacheRead: session.cacheReadTokens,
          cacheWrite: session.cacheWriteTokens,
          cacheWrite1h: 0,
        },
      ]
  return estimateCostUsd(usages, pricer)
}

/** Adds one call's tokens to the usage of its model and speed. */
export function addModelUsage(
  usages: ModelUsage[],
  call: Omit<ModelUsage, 'cacheWrite1h'> & { cacheWrite1h?: number },
): void {
  const found = usages.find((u) => u.model === call.model && u.fast === call.fast)
  const target =
    found ??
    (() => {
      const fresh: ModelUsage = {
        model: call.model,
        fast: call.fast,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
      }
      usages.push(fresh)
      return fresh
    })()
  target.input += call.input
  target.output += call.output
  target.cacheRead += call.cacheRead
  target.cacheWrite += call.cacheWrite
  target.cacheWrite1h += call.cacheWrite1h ?? 0
}

/** Where a total's cost comes from: `mixed` when it adds recorded costs to estimated ones. */
export type CostTotalSource = SessionCostSource | 'mixed'

/** The source of a sum over costs from `sources`; null when none of them has a cost. */
export function totalCostSource(
  sources: Iterable<SessionCostSource | null | undefined>,
): CostTotalSource | null {
  let seen: SessionCostSource | null = null
  for (const source of sources) {
    if (!source) continue
    if (seen !== null && seen !== source) return 'mixed'
    seen = source
  }
  return seen
}

/** `$0.123`, with a `~` in front of an estimate. */
export function formatCostUsd(
  usd: number,
  source: CostTotalSource | null | undefined,
  digits = 3,
): string {
  return `${source === 'estimated' ? '~' : ''}$${usd.toFixed(digits)}`
}

/** What a total's cost leaves to estimates, for a note beside it; null when nothing. */
export function costSourceNote(source: CostTotalSource | null | undefined): string | null {
  if (source === 'estimated') return 'estimated from tokens'
  if (source === 'mixed') return 'part estimated from tokens'
  return null
}

/** `$1.234`, `~$1.234 (estimated from tokens)` or `$1.234 (part estimated from tokens)`. */
export function costWithNote(usd: number, source: CostTotalSource | null): string {
  const note = costSourceNote(source)
  return `${formatCostUsd(usd, source)}${note ? ` (${note})` : ''}`
}

/**
 * The prices sessions are estimated at, read from disk only: a `REEVAL_PRICES` file's, then
 * models.dev's cached copy, then {@link BUNDLED_PRICES}. `REEVAL_PRICES=none` prices nothing. A
 * file that can't be read or parsed is skipped, so the sessions still show; `reeval run` is where
 * it's refused.
 */
export function loadSessionPricer(env: NodeJS.ProcessEnv = process.env): SessionPricer {
  const setting = env.REEVAL_PRICES?.trim()
  if (setting === 'none') return () => null
  let own: Record<string, Price> | null = null
  if (setting) {
    try {
      own = ownPricesSync(setting)
    } catch {}
  }
  const listed = cachedModelsDevPrices()
  return (model) => {
    const fromOwn = own && priceFor(model, own)
    if (fromOwn) return fromOwn
    const key = listed && priceKey(model, listed)
    if (key) return listed[key] as Price
    return priceFor(model, BUNDLED_PRICES as Record<string, Price>)
  }
}

/**
 * Refreshes models.dev's cached prices when they're a day old (at most a 2s wait, and not again
 * for an hour after a failure). Never throws; does nothing with `REEVAL_SESSIONS_NO_PRICE_FETCH=1`
 * or `REEVAL_PRICES=none`.
 */
export async function refreshSessionPrices(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env[SESSIONS_NO_PRICE_FETCH_ENV]?.trim() === '1') return
  if (env.REEVAL_PRICES?.trim() === 'none') return
  try {
    await loadPrices(env)
  } catch {}
}
