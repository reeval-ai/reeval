// The dogfood eval on Claude Code: `pnpm reeval run --config evals/dogfood/reeval.config.ts`, after
// `pnpm build` and `node evals/skill/scripts/vendor.mjs`, with ANTHROPIC_API_KEY and
// ACME_READ_TOKEN set.
import { defineConfig } from 'reeval'
import { claudeCode } from 'reeval/agent'

export default defineConfig({
  include: ['*.eval.ts'],
  agents: claudeCode({ model: 'claude-sonnet-5-5' }),
  // Answers the evals' question.
  explain: { model: 'anthropic/claude-sonnet-5-5' },
  trials: 3,
  // Side by side, one trial in four stalled for minutes on a request to the npm registry.
  concurrency: 1,
  timeout: '30m',
})
