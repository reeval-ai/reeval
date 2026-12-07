// TEMPORARY: delete with the CI action prototype. A project outside the monorepo, on published reeval.
import { allPass, defineConfig } from 'reeval'
import { claudeCode } from 'reeval/agent'

export default defineConfig({
  include: ['evals/*.eval.ts'],
  agents: claudeCode({ model: 'claude-sonnet-5' }),
  trials: 1,
  gate: allPass(),
  timeout: '10m',
})
