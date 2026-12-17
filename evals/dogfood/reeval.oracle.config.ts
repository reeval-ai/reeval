// The dogfood topic's oracle: a fake agent that sets reeval up with one eval that checks its
// agent's work in a sandbox of its own, so every grader and `scripts/check-evals.mjs` must pass.
// Each suite is an agent that gets one thing wrong. `type-error` writes an eval that doesn't
// typecheck and `no-key` picks a harness with no key: each must fail the grader for it. `vacuous`
// writes an eval that passes when nothing is done and `unsolvable` one that its own solution
// fails: those pass the graders, and check-evals must reject them. In real Docker, after
// `node evals/skill/scripts/vendor.mjs`, with ACME_READ_TOKEN set.
import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'

const environments = `import { defineEnvironment } from 'reeval'

export const repo = defineEnvironment('repo', ({ directory }) => ({
  files: directory('..', { glob: ['!.env*', '!.reeval/', '!evals/', '!reeval.config.*'] }),
  setup: [{ run: 'pnpm install --frozen-lockfile', timeout: '10m' }],
}))
`

const maxPrice = (check: string, extra = '') => `import { defineEval, defineGrader } from 'reeval'
import { docker } from 'reeval/sandbox'
import { repo } from './environments.ts'

const check = defineGrader('check', {
  env: docker(),
  required: true,
  files: ['packages/core/**', 'package.json'],
  grade: async (c) => (await c.sandbox.exec('${check}')).exitCode,
  score: (code) => (code === 0 ? 1 : 0),
})

export default defineEval({
  environment: repo,
  graders: [check],
  task: async (c) => {
    ${extra}
    await c.send('Let products.list in @acme/core take a maxPriceCents option.')
  },
})
`

const SCHEMAS = 'packages/core/src/schemas.ts'
const CHECK = `grep -q maxPriceCents ${SCHEMAS}`
const SOLUTION = `cd evals && mkdir -p solution/packages/core/src && (cat ../${SCHEMAS} && echo '// maxPriceCents') > solution/${SCHEMAS}`

const agent = (evalSource: string, harness = 'claude-code') =>
  fakeAgent({
    script: [
      [
        { exec: `pnpm add -D -w reeval && npx reeval init --bare --agent ${harness}` },
        {
          write: { 'evals/environments.ts': environments, 'evals/max-price.eval.ts': evalSource },
        },
        { exec: SOLUTION },
        { reply: 'Added reeval.config.ts and one eval.' },
      ],
    ],
  })

export default defineConfig({
  include: ['*.eval.ts'],
  agents: agent(maxPrice(CHECK)),
  explain: { model: fakeExplain({ vote: 'tie' }) },
  concurrency: 1,
  timeout: '30m',
  suites: [
    defineSuite('vacuous', { agents: agent(maxPrice('test -f package.json')) }),
    defineSuite('unsolvable', { agents: agent(maxPrice('grep -q maxPriceCents missing.ts')) }),
    defineSuite('no-key', { agents: agent(maxPrice(CHECK), 'cursor') }),
    defineSuite('type-error', {
      agents: agent(maxPrice(CHECK, "const n: number = 'x'; void n")),
    }),
  ],
})
