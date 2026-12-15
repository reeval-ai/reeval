import { defineEnvironment } from 'reeval'

/**
 * acme, a private example app, at a pinned commit. The fetch runs on the host with
 * `ACME_READ_TOKEN`, a token that can read the repository.
 */
const ACME = {
  repo: 'https://github.com/reeval-ai/acme',
  ref: '605e626f3c8228aa597637ca3ad64674a84ecf8f',
  token: 'ACME_READ_TOKEN',
}

/**
 * acme with reeval stripped out, and only this commit's docs, skills and package to learn reeval
 * from. `node evals/skill/scripts/vendor.mjs` packs `reeval.tgz` and renders the docs into
 * `evals/skill/vendor/`. The agent reaches the npm registry and nothing else, so it can't read the
 * docs site or the repository instead.
 */
export const acme = defineEnvironment('acme-stripped', ({ directory, file, git, skill }) => ({
  workspace: git(ACME.repo, { ref: ACME.ref, token: ACME.token }),
  files: {
    '~/reeval.tgz': file('../skill/vendor/reeval.tgz'),
    '~/strip.mjs': file('./scripts/strip.mjs'),
    ...directory('../skill/vendor/docs', { into: 'reeval-docs' }),
  },
  skills: [
    skill.local('../../skills/reeval'),
    skill.local('../../skills/setup'),
    skill.local('../../skills/eval-rubric'),
  ],
  setup: [
    { run: 'node ~/strip.mjs ~/reeval.tgz' },
    { run: 'pnpm install --no-frozen-lockfile', timeout: '10m' },
  ],
  egress: { setup: 'proxy', agent: { allow: ['registry.npmjs.org'] } },
}))
