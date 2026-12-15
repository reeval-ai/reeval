// Checks the eval itself, with no keys or Docker: the oracle fixes every fixture and must score
// 100%, `--suite canary` skips the failing eval instead and must score under it, and
// `--suite mcp` also calls reeval mcp from the variant (only the `with-mcp` cells: the baseline
// has no server to call).
import { join } from 'node:path'
import { defineConfig, defineSuite } from 'reeval'
import { fakeAgent } from 'reeval/agent'
import { fakeSandbox } from 'reeval/sandbox'

const oracle = `node ${JSON.stringify(join(import.meta.dirname, 'scripts/oracle.mjs'))}`

export default defineConfig({
  include: ['*.eval.ts'],
  agents: fakeAgent({ script: [[{ exec: oracle }]], text: 'Fixed it.' }),
  sandbox: fakeSandbox(),
  suites: [
    defineSuite('canary', {
      agents: fakeAgent({ script: [[{ exec: `${oracle} --cheat` }]] }),
    }),
    defineSuite('mcp', {
      agents: fakeAgent({
        script: [[{ mcp: 'reeval/failures' }, { exec: oracle }]],
      }),
    }),
  ],
})
