// Blinding adapter over `EvalQuerySource` for one `(baseline, variant)` trial pair.
// Exposes only `Candidate A` and `Candidate B`, strips all variant/env/baseline/cell-slug
// identifiers from `getContext()` and every tool response, and rejects raw trialIds or variant filters.

import type { EvalEntry, TrialRecord } from '../history/types.ts'
import { evalSlug } from '../ids.ts'
import type {
  AggregateTrialsQuery,
  AggregateTrialsResult,
  EvalQuerySource,
  EvalQuestionContext,
  GraderResultRow,
  GraderResultsQuery,
  SearchTrialMatch,
  SearchTrialsQuery,
  ToolCallRow,
  ToolCallsQuery,
  TrialDiffQuery,
  TrialDiffResult,
  TrialFileQuery,
  TrialFileResult,
  TrialTranscriptQuery,
  TrialTranscriptResult,
} from './types.ts'

export type CandidateSlot = 'A' | 'B'

export type BlindedPairConfig = {
  evalEntry: EvalEntry
  slotA: TrialRecord
  slotB: TrialRecord
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function candidateLabel(slot: CandidateSlot): string {
  return `Candidate ${slot}`
}

function parseCandidate(input: string): CandidateSlot | null {
  const trimmed = input.trim()
  if (trimmed === 'A' || trimmed === 'Candidate A') return 'A'
  if (trimmed === 'B' || trimmed === 'Candidate B') return 'B'
  return null
}

/**
 * Wraps an `EvalQuerySource` for one pair of trials so the model sees only `Candidate A` and
 * `Candidate B`, with no variant, environment, baseline/variant role, cell key, or cell slug leaks.
 */
export class BlindedPairQuerySource implements EvalQuerySource {
  readonly #inner: EvalQuerySource
  readonly #slotA: TrialRecord
  readonly #slotB: TrialRecord
  readonly #idToLabel: Map<string, string>
  readonly #replacements: Array<{ re: RegExp; to: string }>

  constructor(inner: EvalQuerySource, config: BlindedPairConfig) {
    this.#inner = inner
    this.#slotA = config.slotA
    this.#slotB = config.slotB
    this.#idToLabel = new Map([
      [config.slotA.id, 'Candidate A'],
      [config.slotB.id, 'Candidate B'],
    ])

    const rules: Array<{ pattern: string; to: string; boundary?: boolean }> = []
    const add = (pattern: string | null | undefined, to: string, boundary = false) => {
      if (!pattern || !pattern.trim()) return
      rules.push({ pattern, to, boundary })
    }

    const cellA = config.evalEntry.cells.find((c) => c.key === config.slotA.cell)
    const cellB = config.evalEntry.cells.find((c) => c.key === config.slotB.cell)

    // Exact trial ids, cell keys, and artifact path prefixes first (longest wins).
    add(config.slotA.id, 'Candidate A')
    add(config.slotB.id, 'Candidate B')
    add(config.slotA.key, 'Candidate A')
    add(config.slotB.key, 'Candidate B')
    add(config.slotA.cell, 'Candidate A')
    add(config.slotB.cell, 'Candidate B')
    add(evalSlug(config.slotA.cell), 'candidate-a')
    add(evalSlug(config.slotB.cell), 'candidate-b')

    // Strip all environment / variant names from the eval so neither side's name leaks.
    const envA = cellA?.environment ?? cellA?.variant
    const envB = cellB?.environment ?? cellB?.variant
    if (envA) add(envA, 'Candidate A', true)
    if (envB) add(envB, 'Candidate B', true)
    if (config.evalEntry.compare?.baseline) {
      const base = config.evalEntry.compare.baseline
      if (base !== envA && base !== envB) add(base, '[redacted-env]', true)
    }
    for (const c of config.evalEntry.cells) {
      if (c.key !== config.slotA.cell && c.key !== config.slotB.cell) {
        add(c.key, '[redacted-cell]')
        add(evalSlug(c.key), '[redacted-cell]')
      }
      const env = c.environment ?? c.variant
      if (env && env !== envA && env !== envB) add(env, '[redacted-env]', true)
    }

    // Sort longest patterns first so prefixes don't partially match before full identifiers.
    rules.sort((x, y) => y.pattern.length - x.pattern.length)
    const seen = new Set<string>()
    this.#replacements = []
    for (const r of rules) {
      const key = `${r.boundary ? 'b' : 'x'}:${r.pattern}`
      if (seen.has(key)) continue
      seen.add(key)
      const escaped = escapeRegExp(r.pattern)
      const re = r.boundary
        ? new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'g')
        : new RegExp(escaped, 'g')
      this.#replacements.push({ re, to: r.to })
    }
  }

  #resolveCandidate(input: string): { slot: CandidateSlot; trial: TrialRecord } {
    const slot = parseCandidate(input)
    if (!slot) {
      throw new Error(
        `Invalid candidate "${input}": only Candidate A ("A") and Candidate B ("B") are accessible in blinded pairwise mode`,
      )
    }
    return { slot, trial: slot === 'A' ? this.#slotA : this.#slotB }
  }

  #labelOf(trialId: string): string {
    return this.#idToLabel.get(trialId) ?? 'Candidate'
  }

  #scrub(text: string): string {
    let out = text
    for (const { re, to } of this.#replacements) {
      out = out.replace(re, to)
    }
    return out
  }

  #scrubNullable(text: string | null): string | null {
    return text === null ? null : this.#scrub(text)
  }

  async getContext(): Promise<EvalQuestionContext> {
    const raw = await this.#inner.getContext()
    const trialA = raw.trials.find((t) => t.trialId === this.#slotA.id)
    const trialB = raw.trials.find((t) => t.trialId === this.#slotB.id)
    const blindTrial = (t: (typeof raw.trials)[number] | undefined, slot: CandidateSlot) => {
      const label = candidateLabel(slot)
      if (!t) {
        return {
          trialId: label,
          agent: 'agent',
          variant: label,
          outcome: 'pass' as const,
          score: null,
          tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null },
          steps: null,
          toolCalls: 0,
          costUsd: null,
          durationMs: 0,
          failingGraders: [],
        }
      }
      return {
        ...t,
        trialId: label,
        agent: 'agent',
        variant: label,
        failingGraders: t.failingGraders.map((g) => ({
          grader: this.#scrub(g.grader),
          reason: this.#scrub(g.reason),
        })),
      }
    }
    const trials = [blindTrial(trialA, 'A'), blindTrial(trialB, 'B')]
    return {
      evalName: this.#scrub(raw.evalName),
      taskPrompts: raw.taskPrompts.map((p) => this.#scrub(p)),
      compare: null,
      graders: raw.graders.map((g) => ({ ...g, name: this.#scrub(g.name) })),
      minScore: raw.minScore,
      cells: trials.map((t) => ({
        cellKey: t.trialId,
        agent: 'agent',
        variant: t.trialId,
        role: 'standalone',
        passRate: t.outcome === 'pass' ? 1 : t.outcome === 'fail' ? 0 : null,
        passAtK: {},
        passHatK: t.outcome === 'pass' ? 1 : t.outcome === 'fail' ? 0 : null,
        steps: t.steps,
        passingSteps: t.outcome === 'pass' ? t.steps : null,
        toolCalls: t.toolCalls,
        passingToolCalls: t.outcome === 'pass' ? t.toolCalls : null,
        durationMs: t.durationMs,
        passingDurationMs: t.outcome === 'pass' ? t.durationMs : null,
        costUsd: t.costUsd,
        costPerSuccess: t.outcome === 'pass' ? t.costUsd : null,
      })),
      trials,
    }
  }

  async listGraderResults(query: GraderResultsQuery = {}): Promise<GraderResultRow[]> {
    if (query.variant !== undefined || query.agent !== undefined) {
      throw new Error('Variant and agent filters are not allowed in blinded pairwise mode')
    }
    const targets =
      query.trialId !== undefined
        ? [this.#resolveCandidate(query.trialId).trial.id]
        : [this.#slotA.id, this.#slotB.id]
    const results: GraderResultRow[] = []
    for (const id of targets) {
      const rows = await this.#inner.listGraderResults({
        trialId: id,
        ...(query.grader !== undefined ? { grader: query.grader } : {}),
        ...(query.passed !== undefined ? { passed: query.passed } : {}),
      })
      for (const r of rows) {
        const label = this.#labelOf(r.trialId)
        results.push({
          ...r,
          trialId: label,
          agent: 'agent',
          variant: label,
          grader: this.#scrub(r.grader),
          reason: this.#scrubNullable(r.reason),
          answer: this.#scrubNullable(r.answer),
          error: this.#scrubNullable(r.error),
        })
      }
    }
    return results
  }

  async listToolCalls(query: ToolCallsQuery = {}): Promise<ToolCallRow[]> {
    const targets =
      query.trialId !== undefined
        ? [this.#resolveCandidate(query.trialId).trial.id]
        : [this.#slotA.id, this.#slotB.id]
    const all: ToolCallRow[] = []
    for (const id of targets) {
      const rows = await this.#inner.listToolCalls({
        trialId: id,
        ...(query.toolName !== undefined ? { toolName: query.toolName } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        limit: 200,
      })
      for (const r of rows) {
        all.push({
          ...r,
          trialId: this.#labelOf(r.trialId),
          argsSummary: this.#scrub(r.argsSummary),
          error: this.#scrubNullable(r.error),
        })
      }
    }
    const offset = Math.max(0, query.offset ?? 0)
    const limit = Math.max(1, query.limit ?? 50)
    return all.slice(offset, offset + limit)
  }

  async getTrialDiff(query: TrialDiffQuery): Promise<TrialDiffResult> {
    const { slot, trial } = this.#resolveCandidate(query.trialId)
    const res = await this.#inner.getTrialDiff({ ...query, trialId: trial.id })
    return {
      ...res,
      trialId: candidateLabel(slot),
      files: res.files.map((f) => ({ status: f.status, path: this.#scrub(f.path) })),
      diff: this.#scrubNullable(res.diff),
    }
  }

  async getTrialTranscript(query: TrialTranscriptQuery): Promise<TrialTranscriptResult> {
    const { slot, trial } = this.#resolveCandidate(query.trialId)
    const res = await this.#inner.getTrialTranscript({ ...query, trialId: trial.id })
    return {
      ...res,
      trialId: candidateLabel(slot),
      ...(res.outline
        ? {
            outline: res.outline.map((s) => ({
              ...s,
              summary: this.#scrub(s.summary),
            })),
          }
        : {}),
      ...(res.entries
        ? {
            entries: res.entries.map((e) => ({
              ...e,
              ...(e.text !== undefined ? { text: this.#scrub(e.text) } : {}),
              ...(e.input !== undefined ? { input: this.#scrub(e.input) } : {}),
              ...(e.output !== undefined ? { output: this.#scrub(e.output) } : {}),
            })),
          }
        : {}),
    }
  }

  async searchTrials(query: SearchTrialsQuery): Promise<SearchTrialMatch[]> {
    if (query.variant !== undefined) {
      throw new Error('Variant filter is not allowed in blinded pairwise mode')
    }
    const trialIds = query.trialIds
      ? query.trialIds.map((id) => this.#resolveCandidate(id).trial.id)
      : [this.#slotA.id, this.#slotB.id]
    const raw = await this.#inner.searchTrials({
      pattern: query.pattern,
      scope: query.scope,
      trialIds,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    })
    return raw.map((m) => ({
      ...m,
      trialId: this.#labelOf(m.trialId),
      location: this.#scrub(m.location),
      snippet: this.#scrub(m.snippet),
    }))
  }

  async getTrialFile(query: TrialFileQuery): Promise<TrialFileResult> {
    const { slot, trial } = this.#resolveCandidate(query.trialId)
    const res = await this.#inner.getTrialFile({ ...query, trialId: trial.id })
    return {
      ...res,
      trialId: candidateLabel(slot),
      path: this.#scrub(res.path),
      content: this.#scrubNullable(res.content),
      ...(res.note !== undefined ? { note: this.#scrub(res.note) } : {}),
    }
  }

  async aggregateTrials(query: AggregateTrialsQuery): Promise<AggregateTrialsResult> {
    if (query.filters?.variant !== undefined || query.filters?.agent !== undefined) {
      throw new Error('Variant and agent filters are not allowed in blinded pairwise mode')
    }
    const ctx = await this.getContext()
    const metrics = new Set(query.metrics)

    const trialValue = (
      t: EvalQuestionContext['trials'][number],
      field: AggregateTrialsQuery['field'],
    ): number | null => {
      switch (field) {
        case 'inputTokens':
          return t.tokens.input
        case 'outputTokens':
          return t.tokens.output
        case 'cacheReadTokens':
          return t.tokens.cacheRead
        case 'cacheWriteTokens':
          return t.tokens.cacheWrite
        case 'reasoningTokens':
          return t.tokens.reasoning
        case 'steps':
          return t.steps
        case 'toolCalls':
          return t.toolCalls
        case 'costUsd':
          return t.costUsd
        case 'durationMs':
          return t.durationMs
        case 'score':
          return t.score
        default:
          return null
      }
    }

    const trials = ctx.trials.filter(
      (t) => query.filters?.outcome === undefined || t.outcome === query.filters.outcome,
    )

    const calc = (
      group: string,
      items: Array<{
        passed: boolean
        counted: boolean
        value: number | null
        choice?: string | null
      }>,
    ) => {
      const nums = items
        .map((x) => x.value)
        .filter((v): v is number => v !== null && Number.isFinite(v))
        .sort((a, b) => a - b)
      const row: AggregateTrialsResult['groups'][number] = { group, count: items.length }
      if (metrics.has('passRate')) {
        const counted = items.filter((x) => x.counted)
        row.passRate = counted.length
          ? counted.filter((x) => x.passed).length / counted.length
          : null
      }
      if (metrics.has('sum')) row.sum = nums.length ? nums.reduce((a, b) => a + b, 0) : null
      if (metrics.has('mean')) {
        row.mean = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null
      }
      if (metrics.has('median')) {
        row.median = nums.length
          ? (nums[Math.floor((nums.length - 1) / 2)]! + nums[Math.ceil((nums.length - 1) / 2)]!) / 2
          : null
      }
      if (metrics.has('p95')) {
        row.p95 = nums.length
          ? nums[Math.min(nums.length - 1, Math.floor((nums.length - 1) * 0.95))]!
          : null
      }
      const choices: Record<string, number> = {}
      let hasChoices = false
      for (const x of items) {
        if (x.choice) {
          choices[x.choice] = (choices[x.choice] ?? 0) + 1
          hasChoices = true
        }
      }
      if (hasChoices) row.choices = choices
      return row
    }

    if (query.groupBy === 'grader') {
      const rows = await this.listGraderResults({
        ...(query.filters?.grader !== undefined ? { grader: query.filters.grader } : {}),
      })
      const buckets = new Map<
        string,
        Array<{ passed: boolean; counted: boolean; value: number | null; choice: string | null }>
      >()
      for (const r of rows) {
        const list = buckets.get(r.grader) ?? []
        list.push({
          passed: r.passed,
          counted: r.score !== null || r.error !== null,
          value: r.score,
          choice: r.answer,
        })
        buckets.set(r.grader, list)
      }
      return {
        groupBy: query.groupBy,
        field: query.field ?? 'score',
        groups: [...buckets.entries()].map(([group, items]) => calc(group, items)),
      }
    }

    const buckets = new Map<
      string,
      Array<{ passed: boolean; counted: boolean; value: number | null }>
    >()
    for (const t of trials) {
      const key =
        query.groupBy === 'variant' ? t.trialId : query.groupBy === 'agent' ? 'agent' : t.outcome
      const list = buckets.get(key) ?? []
      list.push({
        passed: t.outcome === 'pass',
        counted: t.outcome === 'pass' || t.outcome === 'fail',
        value: trialValue(t, query.field),
      })
      buckets.set(key, list)
    }
    return {
      groupBy: query.groupBy,
      field: query.field ?? null,
      groups: [...buckets.entries()].map(([group, items]) => calc(group, items)),
    }
  }
}
