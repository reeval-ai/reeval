import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { UsageError } from '../src/errors.ts'
import type { Digest } from '../src/explain/digest.ts'
import { callAnalysisModel } from '../src/explain/model.ts'
import { decideWithModel } from '../src/judge/model.ts'
import { isTransient } from '../src/judge/retry.ts'
import {
  checkDirectDecisionModel,
  checkDirectLanguageModel,
  type DirectModelCapabilities,
  decisionModelCapabilityProblem,
  directModelCapabilities,
  languageModelCapabilityProblem,
  stateHasImage,
} from '../src/model-capabilities.ts'
import { runQuestion } from '../src/questions/runner.ts'
import type { EvalQuerySource } from '../src/questions/types.ts'
import { capturePage } from '../src/trial/capture.ts'
import { decider } from '../src/trial/decide.ts'
import type { Trial } from '../src/trial/state.ts'

describe('directModelCapabilities', () => {
  test('resolves known-good language models across OpenAI, Anthropic, and Google', async () => {
    for (const model of [
      'openai/gpt-5.4',
      'anthropic/claude-sonnet-5-5',
      'google/gemini-3.8-flash',
    ]) {
      const caps = await directModelCapabilities(model)
      assert.ok(caps, `expected capabilities for ${model}`)
      assert.ok(caps.language, `expected language endpoint for ${model}`)
      assert.equal(
        languageModelCapabilityProblem(
          model,
          caps,
          { objectGeneration: true, tools: true, image: true },
          'model',
        ),
        undefined,
      )
    }
  })

  test('treats Google preview models with only endpoints.interactions as language-capable', async () => {
    for (const model of [
      'google/gemini-2.5-flash-preview-09-2025',
      'google/gemini-2.5-flash-lite-preview-09-2025',
    ]) {
      const caps = await directModelCapabilities(model)
      assert.ok(caps, `expected capabilities for ${model}`)
      assert.ok(caps.language, `expected language endpoint for ${model}`)
      assert.equal(
        await checkDirectLanguageModel(
          model,
          { objectGeneration: true, tools: true, image: true },
          'The explain model',
        ),
        undefined,
      )
    }
  })

  test('strips trailing YYYY-MM-DD and YYYYMMDD date suffixes when exact ID is unlisted', async () => {
    const openai = await directModelCapabilities('openai/gpt-5.4-2026-03-05')
    assert.equal(openai?.provider, 'openai')
    assert.equal(openai?.modelId, 'gpt-5.4')
    assert.ok(openai?.language)

    const anthropic = await directModelCapabilities('anthropic/claude-sonnet-5-5-20260101')
    assert.equal(anthropic?.provider, 'anthropic')
    assert.equal(anthropic?.modelId, 'claude-sonnet-5-5')
    assert.ok(anthropic?.language)
    assert.ok(anthropic?.decision)
  })

  test('fails open for unknown, discontinued, non-direct, and malformed model strings', async () => {
    for (const model of [
      'openai/gpt-99-preview',
      'anthropic/claude-future-9',
      'google/gemini-99-flash',
      'typesafe-ai/jev-future',
      'mistral/large',
      'no-slash',
      '/leading-slash',
      'trailing-slash/',
    ]) {
      assert.equal(
        await directModelCapabilities(model),
        undefined,
        `expected undefined for ${model}`,
      )
      assert.equal(
        await checkDirectLanguageModel(
          model,
          { objectGeneration: true, tools: true, image: true },
          'model',
        ),
        undefined,
      )
      assert.equal(
        await checkDirectDecisionModel(model, { hasImage: true, questionTypes: ['box'] }),
        undefined,
      )
    }
  })

  test('identifies decision-only models and safe Anthropic / Google decision semantics', async () => {
    const jev = await directModelCapabilities('typesafe-ai/jev-1.14.0')
    assert.equal(jev?.language, undefined)
    assert.ok(jev?.decision)
    assert.match(
      languageModelCapabilityProblem(
        'typesafe-ai/jev-1.14.0',
        jev,
        { objectGeneration: true },
        'm',
      ) ?? '',
      /decision-only/,
    )
    assert.equal(
      decisionModelCapabilityProblem('typesafe-ai/jev-1.14.0', jev, {
        hasImage: true,
        questionTypes: ['boolean', 'choice', 'score', 'box'],
      }),
      undefined,
    )

    // gemini-decision-1 declares an empty capabilities object on endpoints.decision; must stay open.
    const geminiDecision = await directModelCapabilities('google/gemini-decision-1')
    assert.equal(geminiDecision?.language, undefined)
    assert.ok(geminiDecision?.decision)
    assert.equal(
      decisionModelCapabilityProblem('google/gemini-decision-1', geminiDecision, {
        hasImage: true,
        questionTypes: ['boolean', 'choice', 'score', 'box'],
      }),
      undefined,
    )
    assert.match(
      languageModelCapabilityProblem(
        'google/gemini-decision-1',
        geminiDecision,
        { objectGeneration: true },
        'The explain model',
      ) ?? '',
      /decision-only/,
    )

    // gpt-6-luna exposes both language and decision endpoints; supports boolean/choice/score +
    // images on decision, and explicitly rejects box questions.
    const luna = await directModelCapabilities('openai/gpt-6-luna')
    assert.ok(luna?.language)
    assert.ok(luna?.decision)
    assert.equal(
      decisionModelCapabilityProblem('openai/gpt-6-luna', luna, {
        hasImage: true,
        questionTypes: ['boolean', 'choice', 'score'],
      }),
      undefined,
    )
    assert.match(
      decisionModelCapabilityProblem('openai/gpt-6-luna', luna, {
        questionTypes: ['box'],
      }) ?? '',
      /doesn't support box decision questions/,
    )

    // Anthropic wraps Messages for decisionModel(); listed Messages models stay allowed.
    const claude = await directModelCapabilities('anthropic/claude-sonnet-5-5')
    assert.ok(claude?.decision)
    assert.equal(
      decisionModelCapabilityProblem('anthropic/claude-sonnet-5-5', claude, {
        hasImage: true,
        questionTypes: ['boolean', 'choice'],
      }),
      undefined,
    )
  })

  test('detects known-bad language models (chat-latest without tools/structured output, embedding models)', async () => {
    const chatLatest = await checkDirectLanguageModel(
      'openai/gpt-5-chat-latest',
      { objectGeneration: true },
      'The explain model',
    )
    assert.match(chatLatest ?? '', /structured output/)

    const chatLatestTools = await checkDirectLanguageModel(
      'openai/gpt-5-chat-latest',
      { tools: true },
      'The capture model',
    )
    assert.match(chatLatestTools ?? '', /tool calling/)

    const embedding = await checkDirectLanguageModel(
      'openai/text-embedding-3-large',
      { objectGeneration: true },
      'The explain model',
    )
    assert.match(embedding ?? '', /doesn't support language generation/)
  })
})

describe('fail-open and explicit-false capability rules', () => {
  test("never rejects 'unknown' or conditional capabilities", () => {
    const caps: DirectModelCapabilities = {
      provider: 'openai',
      modelId: 'gpt-custom',
      language: {
        objectGeneration: 'unknown',
        tools: { usage: { condition: 'requires beta header' } },
        inputs: { image: { condition: 'only low detail' } },
      },
      decision: {
        inputs: { image: 'unknown' },
        questionTypes: { box: { condition: 'only single object' } },
      },
    }
    assert.equal(
      languageModelCapabilityProblem(
        'openai/gpt-custom',
        caps,
        { objectGeneration: true, tools: true, image: true },
        'The model',
      ),
      undefined,
    )
    assert.equal(
      decisionModelCapabilityProblem('openai/gpt-custom', caps, {
        hasImage: true,
        questionTypes: ['box'],
      }),
      undefined,
    )
  })

  test('rejects explicit inputs.image === false for capture and decision models', () => {
    const textOnly: DirectModelCapabilities = {
      provider: 'openai',
      modelId: 'gpt-text-only',
      language: {
        objectGeneration: true,
        tools: { usage: true },
        inputs: { image: false },
      },
      decision: {
        inputs: { image: false },
        questionTypes: { boolean: true },
      },
    }
    assert.match(
      languageModelCapabilityProblem(
        'openai/gpt-text-only',
        textOnly,
        { image: true, tools: true },
        'The capture model',
      ) ?? '',
      /doesn't accept image inputs/,
    )
    assert.equal(
      decisionModelCapabilityProblem('openai/gpt-text-only', textOnly, { hasImage: false }),
      undefined,
    )
    assert.match(
      decisionModelCapabilityProblem('openai/gpt-text-only', textOnly, { hasImage: true }) ?? '',
      /doesn't accept image inputs/,
    )
  })

  test('stateHasImage detects image file parts case-insensitively and ignores non-image parts', () => {
    assert.equal(stateHasImage(undefined), false)
    assert.equal(stateHasImage([{ type: 'text', text: 'hello' }]), false)
    assert.equal(
      stateHasImage([{ type: 'file', mediaType: 'application/pdf', data: new Uint8Array() }]),
      false,
    )
    assert.equal(
      stateHasImage([{ type: 'file', mediaType: 'image/png', data: new Uint8Array() }]),
      true,
    )
    assert.equal(
      stateHasImage([{ type: 'file', mediaType: 'image', data: new Uint8Array() }]),
      true,
    )
    assert.equal(
      stateHasImage([{ type: 'file', mediaType: ' IMAGE/PNG ', data: new Uint8Array() }]),
      true,
    )
    assert.equal(
      stateHasImage([
        { type: 'text', text: 'screenshot' },
        { type: 'file', mediaType: 'IMAGE/WEBP', data: new Uint8Array() },
      ]),
      true,
    )
  })
})

describe('fail-fast direct() model wiring', () => {
  test('callAnalysisModel rejects known-bad direct() models before calling fetch', async () => {
    let fetches = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => {
      fetches += 1
      throw new Error('unexpected fetch')
    }
    try {
      await assert.rejects(
        callAnalysisModel(
          { name: 'openai/gpt-5-chat-latest', route: 'direct' },
          {} as Digest,
          'prompt',
          1024,
          'reeval.config.ts',
        ),
        (err: unknown) => err instanceof UsageError && /structured output/.test(err.message),
      )
      await assert.rejects(
        callAnalysisModel(
          { name: 'google/gemini-decision-1', route: 'direct' },
          {} as Digest,
          'prompt',
          1024,
          'reeval.config.ts',
        ),
        (err: unknown) => err instanceof UsageError && /decision-only/.test(err.message),
      )
      assert.equal(fetches, 0)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('runQuestion fails fast on known-bad direct() models without calling fetch', async () => {
    let fetches = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => {
      fetches += 1
      throw new Error('unexpected fetch')
    }
    const source: EvalQuerySource = {
      getContext: async () => ({
        eval: { id: 'e', description: null, prompt: null, compare: false },
        cells: [],
        trials: [],
      }),
      listTrials: async () => [],
      getDiff: async () => ({ diff: '', truncated: false }),
      getTranscript: async () => ({ steps: [], truncated: false }),
      getToolCalls: async () => [],
      getGraders: async () => [],
      getFile: async () => ({ content: null, truncated: false }),
      searchTrials: async () => [],
      aggregate: async () => ({ groups: [] }),
    }
    try {
      const { answer } = await runQuestion({
        evalEntry: {
          id: 'e',
          file: 'e.eval.ts',
          trials: [],
          cells: [],
        } as never,
        source,
        question: 'why did it fail?',
        model: 'openai/gpt-5-chat-latest',
        gateway: 'direct',
      })
      assert.match(answer.error ?? '', /structured output/)
      assert.equal(fetches, 0)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('decideWithModel fails fast on known non-decision direct() models and is non-transient', async () => {
    let fetches = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => {
      fetches += 1
      throw new Error('unexpected fetch')
    }
    try {
      await assert.rejects(
        decideWithModel(
          'openai/gpt-5.4-2026-03-05',
          'did it pass?',
          undefined,
          [{ type: 'text', text: 'output' }],
          undefined,
          new AbortController().signal,
          'direct',
        ),
        (err: unknown) =>
          err instanceof Error &&
          /isn't a decision model/.test(err.message) &&
          isTransient(err) === false,
      )
      assert.equal(fetches, 0)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('c.decide() rejects box questions on openai/gpt-6-luna before calling fetch', async () => {
    let fetches = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => {
      fetches += 1
      throw new Error('unexpected fetch')
    }
    const { useEngine } = await import('../src/engine/runtime.ts')
    const { resolveConfig } = await import('../src/config.ts')
    const config = resolveConfig({}, '/tmp')
    const trial = {
      spec: { judge: { model: 'openai/gpt-6-luna' } },
      record: {},
      turns: [],
      artifactBlobs: new Map(),
      signal: new AbortController().signal,
    } as unknown as Trial
    const ask = decider(trial)
    useEngine({ getRunContext: () => ({ config }) } as never)
    try {
      await assert.rejects(
        ask({
          model: 'openai/gpt-6-luna',
          state: [{ type: 'text', text: 'page' }],
          questions: {
            button: { type: 'box', instructions: 'locate the submit button' },
          },
        }),
        (err: unknown) =>
          err instanceof UsageError && /doesn't support box decision questions/.test(err.message),
      )
      assert.equal(fetches, 0)
    } finally {
      useEngine(undefined)
      globalThis.fetch = realFetch
    }
  })

  test('c.capture() fails fast on known-bad direct() capture models before launching a browser', async () => {
    const http = await import('node:http')
    const { useEngine } = await import('../src/engine/runtime.ts')
    const { resolveConfig } = await import('../src/config.ts')
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><body>hi</body></html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const box = {
      getPortEndpoint: async () => ({ url: `http://127.0.0.1:${port}` }),
    }
    const trial = {
      spec: {
        sandbox: { kind: 'fake' },
        judge: { model: 'google/gemini-3.8-flash' },
        capture: { model: 'openai/gpt-5-chat-latest' },
      },
      start: async () => [box],
      captureNames: new Set<string>(),
      record: {},
      artifactBlobs: new Map(),
      stepBlobs: new Map(),
      capturePages: new Map(),
      signal: new AbortController().signal,
      report: () => {},
    } as unknown as Trial
    try {
      await assert.rejects(
        capturePage(trial, port, { instructions: ['Click Sign in'] }),
        (err: unknown) => err instanceof UsageError && /tool calling/.test(err.message),
      )

      // When explain.model is a decision-only direct() model like google/gemini-decision-1,
      // c.capture() skips it and falls back to the language judge model.
      const config = resolveConfig({ explain: { model: 'google/gemini-decision-1' } }, '/tmp')
      const fallbackTrial = {
        ...trial,
        spec: {
          sandbox: { kind: 'fake' },
          judge: { model: 'google/gemini-3.8-flash' },
          capture: {},
        },
        captureNames: new Set<string>(),
        record: {},
        artifactBlobs: new Map(),
        stepBlobs: new Map(),
        capturePages: new Map(),
      } as unknown as Trial
      useEngine({ getRunContext: () => ({ config }) } as never)
      try {
        await capturePage(fallbackTrial, port, { instructions: ['Click Sign in'] })
      } finally {
        useEngine(undefined)
      }
      assert.deepEqual(fallbackTrial.record.artifacts?.[0]?.capture?.use, {
        model: 'google/gemini-3.8-flash',
        moves: 0,
      })
    } finally {
      server.close()
    }
  })
})
