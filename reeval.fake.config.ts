// The same evals with no key, Docker or model: a fake agent that changes nothing, so every check
// that reads the agent's work should fail. A topic's own fake configs hold its oracle.
import { defineConfig } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain, fakeJudge } from 'reeval/judge'
import { fakeSandbox } from 'reeval/sandbox'

export default defineConfig({
  // evals/dogfood fetches private acme and limits the agent's egress, so only its own config runs it.
  include: ['evals/*/*.eval.ts', '!evals/dogfood/**'],
  agents: fakeAgent({ text: 'I left the workspace as it was.' }),
  sandbox: fakeSandbox(),
  judge: { model: fakeJudge({ score: 0.9 }) },
  explain: { model: fakeExplain({ vote: 'tie' }) },
  timeout: '10m',
})
