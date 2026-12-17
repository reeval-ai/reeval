import { defineEnvironment } from 'reeval'
import { docker } from 'reeval/sandbox'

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
 * acme with reeval stripped out, and this commit's package. `node evals/skill/scripts/vendor.mjs`
 * packs `reeval.tgz` and renders the docs into `evals/skill/vendor/`. The agent reaches the npm
 * registry and nothing else, so it can't read the docs site or the repository instead.
 */
const acme = defineEnvironment('acme', ({ file, git }) => ({
  workspace: git(ACME.repo, { ref: ACME.ref, token: ACME.token }),
  // Has acme's and reeval's packages in its pnpm store: downloading them took minutes a trial.
  sandbox: docker({ dockerfile: './image/Dockerfile', id: 'docker' }),
  files: {
    '~/reeval.tgz': file('../skill/vendor/reeval.tgz'),
    '~/strip.mjs': file('./scripts/strip.mjs'),
    '~/acme-lock.yaml': file('./image/acme/pnpm-lock.yaml'),
  },
  setup: [
    { run: 'node ~/strip.mjs ~/reeval.tgz' },
    // The stripped acme's own lockfile, so the install reads only the image's store.
    { run: 'cp ~/acme-lock.yaml pnpm-lock.yaml && pnpm install --frozen-lockfile --offline' },
    // The strip rewrites JSON files, and the agent's eval may run acme's lint.
    { run: 'pnpm format' },
  ],
  egress: { setup: 'proxy', agent: { allow: ['registry.npmjs.org'] } },
}))

/** The docs site's pages and no skill. The installed package still ships the skills. */
export const docs = acme.extend('docs', ({ directory }) => ({
  files: directory('../skill/vendor/docs', { into: 'reeval-docs' }),
}))

/** The published skills and no docs. */
export const skills = acme.extend('skills', ({ skill }) => ({
  skills: [
    skill.local('../../skills/reeval'),
    skill.local('../../skills/setup'),
    skill.local('../../skills/eval-rubric'),
  ],
}))
