// TEMPORARY: delete with the CI action prototype.
import { allPass, defineConfig } from 'reeval'
import { claudeCode } from 'reeval/agent'

export default defineConfig({
  include: ['fixtures/*.eval.ts'],
  agents: claudeCode({ model: 'claude-sonnet-5' }),
  trials: 1,
  gate: allPass(),
  timeout: '10m',
})
