// reeval evaluating agents that use reeval. Each topic is a folder of evals; see evals/README.md.
// These run real agents and cost money: nothing in `pnpm test` or CI runs them.
import { defineConfig } from 'reeval'
import { cursor } from 'reeval/agent'

export default defineConfig({
  // evals/dogfood fetches private acme and limits the agent's egress, so only its own config runs it.
  include: ['evals/*/*.eval.ts', '!evals/dogfood/**'],
  agents: cursor({ model: 'composer-2.5', params: { fast: 'false' } }),
  judge: { model: 'google/gemini-3.8-flash' },
  minScore: 0.8,
  timeout: '15m',
})
