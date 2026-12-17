// The dogfood topic's oracle: a fake agent that sets reeval up with one eval that checks its
// agent's work, so every grader must pass. `--suite vacuous` writes an eval that passes when
// nothing is done, `--suite type-error` one that doesn't typecheck, and `--suite no-key` picks a
// harness with no key, so each must fail on the grader for that. In real Docker, after `node evals/skill/scripts/vendor.mjs`, with
// ACME_READ_TOKEN set.
import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeExplain } from 'reeval/judge'

const environments = `import { defineEnvironment } from 'reeval'

export const repo = defineEnvironment('repo', ({ directory }) => ({
  files: directory('..', { glob: ['!.env*', '!.reeval/', '!evals/', '!reeval.config.*'] }),
  setup: [{ run: 'pnpm install --frozen-lockfile', timeout: '10m' }],
}))
`

const maxPrice = (check: string, extra = '') => `import { defineEval } from 'reeval'
import { succeeded } from 'reeval/graders'
import { repo } from './environments.ts'

export default defineEval({
  environment: repo,
  graders: [succeeded('check', { required: true })],
  task: async (c) => {
    ${extra}
    await c.send('Let products.list in @acme/core take a maxPriceCents option.')
    await c.exec('${check}', { label: 'check' })
  },
})
`

const agent = (evalSource: string, harness = 'claude-code') =>
  fakeAgent({
    script: [
      [
        { exec: `pnpm add -D -w reeval && npx reeval init --bare --agent ${harness}` },
        {
          write: { 'evals/environments.ts': environments, 'evals/max-price.eval.ts': evalSource },
        },
        { reply: 'Added reeval.config.ts and one eval.' },
      ],
    ],
  })

const CHECK = 'grep -q maxPriceCents packages/core/src/schemas.ts'

export default defineConfig({
  include: ['*.eval.ts'],
  agents: agent(maxPrice(CHECK)),
  explain: { model: fakeExplain({ vote: 'tie' }) },
  concurrency: 1,
  timeout: '30m',
  suites: [
    defineSuite('vacuous', { agents: agent(maxPrice('test -f package.json')) }),
    defineSuite('no-key', { agents: agent(maxPrice(CHECK), 'cursor') }),
    defineSuite('type-error', {
      agents: agent(maxPrice(CHECK, "const n: number = 'x'; void n")),
    }),
  ],
})
