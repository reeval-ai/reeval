# Setup templates

Copy the one that fits, then change the task, the checks and the names. Each is a whole eval:
`evals/environments.ts` plus one `evals/*.eval.ts`. Rerun `npx reeval run --dry-run` after every
edit.

## A. Getting started with the product, on Sonnet and Opus

The project is `acme-queue`, a job queue published to npm, now at 3.2. Its README's quickstart
has a new user install it, create a queue, add a job and run a worker that handles it. The agent
starts where that user does: an empty Node project, without `acme-queue`'s repository. The same
task runs on Claude Sonnet and Claude Opus, four trials each.

```ts
// evals/environments.ts
import { defineEnvironment } from 'reeval'

/** What a new user starts with: an empty Node project, nothing of acme-queue's in it. */
export const newProject = defineEnvironment('new-project', {
  files: { 'package.json': '{ "type": "module" }\n', '.gitignore': 'node_modules/\n' },
})
```

```ts
// evals/getting-started.eval.ts
import { defineEval } from 'reeval'
import { claudeCode } from 'reeval/agent'
import { succeeded } from 'reeval/graders'
import { newProject } from './environments.ts'

export default defineEval({
  environment: newProject,
  agents: [
    claudeCode({ model: 'claude-sonnet-5-5' }),
    claudeCode({ model: 'claude-opus-5-5' }),
  ],
  trials: 4,
  graders: [
    succeeded('installs acme-queue 3'),
    succeeded('runs the first job', { required: true }),
  ],
  task: async (c) => {
    await c.send(
      'Set this project up with acme-queue and write first-job.js: it adds one job ' +
        'carrying { to: "ada@example.com" } and a worker prints "sent ada@example.com" ' +
        'when it handles it, then the script exits.',
    )
    // The version npm resolved, whatever range package.json spells.
    await c.exec(`grep -q '"version": "3\\.' node_modules/acme-queue/package.json`, {
      label: 'installs acme-queue 3',
    })
    await c.exec('timeout 60 node first-job.js | grep -x "sent ada@example.com"', {
      label: 'runs the first job',
    })
  },
})
```

Its canary and oracle, in `reeval.config.ts` (add `fakeAgent` to the harness import). A fake
agent's `script` runs real commands in the sandbox, so each answer is installed as an agent's
would be. The canary is the answer from memory, on the last major: it must fail the version
check. The oracle is a right answer written another way than the README's.

```ts
// … inside defineConfig({ … suites: [ …
    defineSuite('canary-getting-started', {
      evals: ['getting-started'],
      agents: fakeAgent({
        layout: 'claude-code',
        script: [
          [
            {
              write: {
                'package.json':
                  '{ "type": "module", "dependencies": { "acme-queue": "^2.0.0" } }\n',
                'first-job.js':
                  "import { Queue } from 'acme-queue'\n" +
                  "const q = new Queue('mail')\n" +
                  "q.process((job) => console.log('sent ' + job.data.to))\n" +
                  "await q.add({ to: 'ada@example.com' })\nawait q.close()\n",
              },
            },
            { exec: 'npm install --no-audit --no-fund' },
            { reply: 'Done.' },
          ],
        ],
      }),
    }),
    defineSuite('oracle-getting-started', {
      evals: ['getting-started'],
      agents: fakeAgent({
        layout: 'claude-code',
        script: [
          [
            {
              write: {
                'package.json':
                  '{ "type": "module", "dependencies": { "acme-queue": "latest" } }\n',
                'first-job.js':
                  "import { createQueue, createWorker } from 'acme-queue'\n" +
                  "const mail = createQueue('mail')\n" +
                  'const worker = createWorker(mail, async ({ payload }) => {\n' +
                  '  console.log(`sent ${payload.to}`)\n})\n' +
                  "await mail.add({ to: 'ada@example.com' })\nawait worker.drain()\n",
              },
            },
            { exec: 'npm install --no-audit --no-fund' },
            { reply: 'Done.' },
          ],
        ],
      }),
    }),
```

- The task is the quickstart's, not yours: read the README's install and usage sections or the
  docs' getting-started page, and ask for what they have a new user end up with. The prompt
  names the product and the outcome, never the quickstart's commands, options or function
  names: finding those is the task.
- The agent installs the product itself, from the registry, as a user would: the sandbox has
  network access, so it can read the public docs too. `installs acme-queue 3` catches the agent
  that writes `package.json` from memory with the major it was trained on; it reads the
  installed version, so `^3.2.0`, `latest` and `3` all pass. Update it when the product ships
  a new major. Don't seed the product's repository; its source and tests answer
  questions a user's agent can't look up. A product with no release yet goes in as a packed tarball:
  `files: { '~/acme-queue.tgz': file('../acme-queue.tgz') }`, and the prompt says to install
  from it.
- Check by running what the user would run (`node first-job.js`, `acme init && acme build`,
  `pytest`), as the one `required` grader, under `timeout 60` so a script that never exits
  fails instead of holding the trial. Add a `hasFile` check only for what the quickstart
  requires of every project (a config file), not for one way of writing the code.
- A quickstart that ends at a server (a web framework, a dev server) has no command that
  exits. Start it yourself and request it:
  `const app = await c.serve('npm run dev')`, then
  ``await c.exec(`curl -fsS http://localhost:${app.port}/ | grep -x "Hello Acme!"`, { label: 'answers the first request' })``.
  `c.serve` returns once the command listens, on the port it picked, and fails the trial when
  it exits or never listens. The prompt names the script (`npm run dev`) and the answer.
- A quickstart that starts with a scaffolder (`npm create acme@latest`) wants an empty
  directory: seed only the `.gitignore`, and ask for the app at the top level, not in a
  subfolder, so the check knows where to run.
- A quickstart step that needs an account, a real key or a hosted service stays out: keep the
  part that runs in the sandbox (a local mode, an emulator, a build, a dry run, a typecheck
  against the SDK's types) and say in the handover which step you left out.
- `agents` in the eval file replaces the config's agent for this eval only, so later evals
  still run once, on the config's agent. Both models need `ANTHROPIC_API_KEY`.
- A CLI, a Python package or a Dart package works the same way: the environment gets its
  toolchain (`sandbox: docker({ from: 'python:3.12-slim' })`, with `docker` from
  `reeval/sandbox` and a pinned tag), the prompt its outcome, the check its command. There the
  version check reads the lockfile (`pubspec.lock`, `uv.lock`), a first install can take
  minutes (`timeout 300`), and a tool the agent installed globally isn't on the check's `PATH`:
  run it through the project (`dart run melos`, `python -m acme`).

## B. A skill, with and without

Say the project has `skills/acme-billing/SKILL.md`, with two rules among others: "money is an
integer number of cents, in a column whose name ends in `_cents`" and "every money column has a
`currency char(3)` beside it". A capable agent without the skill writes `numeric(10,2)` and no
currency, so the rules tell the environments apart. The task asks for the table, not the rules.

```ts
// evals/environments.ts
import { defineEnvironment } from 'reeval'

/** An empty workspace: the agent writes the SQL from scratch. */
export const plain = defineEnvironment('plain', {
  files: { '.gitignore': 'node_modules/\n' },
})

/** The same, with this repo's billing skill. */
export const withSkill = plain.extend('with-billing-skill', ({ skill }) => ({
  skills: [skill.local('../skills/acme-billing')],
}))
```

```ts
// evals/invoice-amounts.eval.ts
import { defineEval } from 'reeval'
import { hasFile } from 'reeval/graders'
import { plain, withSkill } from './environments.ts'

const migration = 'migrations/001_invoices.sql'

export default defineEval({
  compare: { baseline: plain, variants: [withSkill] },
  graders: [
    hasFile(migration, /create table[^;]*invoices/i, {
      name: 'creates-invoices',
    }),
    hasFile(migration, /\btotal\w*_cents\s+(big)?int/i, {
      name: 'total-in-cents',
    }),
    hasFile(migration, /\bcurrency\w*\s+(char|varchar)\s*\(\s*3/i, {
      name: 'currency',
    }),
  ],
  task: async (c) => {
    await c.send(
      `Write ${migration}: a Postgres migration creating an invoices table ` +
        'with a customer id, an issue date and the invoice total.',
    )
  },
})
```

Read the skill you're evaluating and choose its own most specific rules that a file or a command
can check; the example's rules are only a shape. A rule every agent already follows shows no
lift (both environments `4 of 4`), which is a real answer but a dull first run.

The canary and the oracle: suites in `reeval.config.ts` whose fake agent writes a wrong and a
right answer. Write the oracle's answer differently from the one you had in mind (other column
names, another order, `bigint` for `integer`, `public.` before the table), so it catches a check
that wants one spelling.
Add `fakeAgent` to the harness import.

```ts
import { defineConfig, defineSuite } from 'reeval'
import { cursor, fakeAgent } from 'reeval/agent'
// … inside defineConfig({ … suites: [ …
    // A fake agent that stores the total as numeric: every eval must fail.
    defineSuite('canary', {
      agents: fakeAgent({
        files: {
          'migrations/001_invoices.sql':
            'create table invoices (id int, total numeric(10,2));\n',
        },
        text: 'Done.',
      }),
    }),
    // A fake agent with a right answer: every eval must pass.
    defineSuite('oracle', {
      agents: fakeAgent({
        files: {
          'migrations/001_invoices.sql':
            'CREATE TABLE public.invoices (\n  id bigserial PRIMARY KEY,\n' +
            '  currency_code varchar(3) NOT NULL,\n  total_amount_cents bigint NOT NULL\n);\n',
        },
        text: 'Done.',
      }),
    }),
```

`npx reeval run --suite canary invoice-amounts` and `--suite oracle` run them in the
real Docker sandbox with no keys (after `npx reeval image build`): the canary must score under
100% and the oracle 100%. Name the eval in full (or as a glob, `'invoice*'`; part of a name
matches nothing): the fake agent writes these files for every eval, so with a second eval,
give it its own `canary-<name>` and `oracle-<name>`. One of each per eval is plenty; a check
that runs the project's own tests needs neither. With Claude Code as the config's agent, give
each `fakeAgent` `layout: 'claude-code'`, or it runs on Cursor's image, a second build.

## C. A task in this repository

The agent works in a copy of the repo; the project's own tests, plus one hidden test placed
after the turn, decide.

```ts
// evals/environments.ts
import { defineEnvironment } from 'reeval'

/** This repository as committed, without keys, runs or the evals themselves. */
export const repo = defineEnvironment('repo', ({ directory }) => ({
  files: directory('..', { glob: ['!.env*', '!.reeval/', '!evals/', '!reeval.config.*'] }),
  setup: [{ run: 'npm ci --no-audit --no-fund', timeout: '5m' }],
}))
```

```ts
// evals/slugify.eval.ts
import { defineEval } from 'reeval'
import { succeeded } from 'reeval/graders'
import { repo } from './environments.ts'

export default defineEval({
  environment: repo,
  graders: [
    succeeded('hidden test', { required: true }),
    succeeded('npm test'),
  ],
  task: async (c) => {
    await c.send('Add slugify(text) to src/strings.ts and export it from src/index.ts.')
    await c.writeFile(
      'test/slugify.hidden.test.ts',
      "import { slugify } from '../src/index.ts'\n" +
        "import { test, expect } from 'vitest'\n" +
        "test('slugify', () => expect(slugify('Hello, World!')).toBe('hello-world'))\n",
    )
    await c.exec('npx vitest run test/slugify.hidden.test.ts', {
      label: 'hidden test',
    })
    await c.exec('npm test')
  },
})
```

- `directory()` skips `node_modules/`, `dist/` and caches but not `.env*` or `.reeval/`: keep the
  `!` patterns, so keys never reach the sandbox and the agent can't read the evals, or the
  oracle's answer in `reeval.config.ts`.
- Use the project's install and test commands (`pnpm install --frozen-lockfile`, `pytest`, …).
  A toolchain other than Node goes in `sandbox: docker({ from: 'python:3.12-slim' })` on the
  environment.
- Choose a task the size of a small PR. A task the repo's tests can't see needs a hidden test.
- A big repo's whole suite can take minutes a trial: check with its typecheck and the one
  spec the task touches.
- An install script that downloads a browser (puppeteer, Playwright) can fail in the sandbox.
  `npm ci --ignore-scripts` skips it, and the typecheck and most tests still run.

## D. A rules file, with and without

The repo has no skills, but it has agent rules (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`). The
baseline works in the repo without them; the variant gets the same file back as `rules`, which
reeval writes where its agent reads them. `acme-cli`'s `AGENTS.md` says that each user-facing
change adds a line to `CHANGELOG.md`, and that each module's test sits beside it as
`*.test.ts`. Neither shows in the code around a change.

```ts
// evals/environments.ts
import { defineEnvironment } from 'reeval'

/** This repository without its agent rules, keys, runs or the evals themselves. */
export const repo = defineEnvironment('repo', ({ directory }) => ({
  files: directory('..', {
    glob: ['!.env*', '!.reeval/', '!evals/', '!reeval.config.*', '!AGENTS.md'],
  }),
  setup: [{ run: 'npm ci --no-audit --no-fund --ignore-scripts', timeout: '10m' }],
}))

/** The same repository with its AGENTS.md. */
export const withRules = repo.extend('with-agents-md', ({ file }) => ({
  rules: file('../AGENTS.md'),
}))
```

```ts
// evals/deploy-region.eval.ts
import { defineEval } from 'reeval'
import { inDiff, succeeded } from 'reeval/graders'
import { repo, withRules } from './environments.ts'

export default defineEval({
  compare: { baseline: repo, variants: [withRules] },
  graders: [
    inDiff('CHANGELOG.md'),
    inDiff('src/**/*.test.ts'),
    succeeded('npx tsc --noEmit'),
  ],
  task: async (c) => {
    await c.send('`acme deploy` should stop with a clear error when no region is set.')
    await c.exec('npx tsc --noEmit')
  },
})
```

- Leave out every rules file the agent might read (`!AGENTS.md`, `!CLAUDE.md`, `!GEMINI.md`),
  and any doc that repeats the rules you check (`!CONTRIBUTING.md`): a baseline that still
  finds them isn't a baseline.
- A mature repo's conventions show in its code, so both environments often pass. That's the answer to
  "does the rules file change anything here?", and the eval stays useful as a regression check
  across models and harnesses.
- The prompt asks for the change, never for a changelog line or a test: that's what the rules
  file should add.
- `inDiff` reads the trial's diff, so it needs no oracle; a `succeeded('npx tsc --noEmit')` check
  needs none either.

## E. A subject you researched

The user wants to know whether agents use Zod 4 correctly. Research found that Zod 4 moved string
formats to the top level (`z.email()`, not `z.string().email()`). The variant gets a short skill
you wrote from that research; the baseline gets nothing.

```md
<!-- skills/zod-4/SKILL.md -->
---
name: zod-4
description: Zod 4 APIs. Use when writing or changing code that uses zod.
---

# Zod 4

- String formats are top-level: `z.email()`, `z.url()`, `z.uuid()`, not `z.string().email()`.
- Error customization is one `error` param: `z.string({ error: 'Required' })`.
```

```ts
// evals/environments.ts
import { defineEnvironment } from 'reeval'

export const zod = defineEnvironment('zod-4', {
  files: { 'package.json': '{ "type": "module" }\n', '.gitignore': 'node_modules/\n' },
  setup: [{ run: 'npm i zod@4.1.12 --no-audit --no-fund', timeout: '3m' }],
})

export const withZodSkill = zod.extend('with-zod-skill', ({ skill }) => ({
  skills: [skill.local('../skills/zod-4')],
}))
```

```ts
// evals/zod-email.eval.ts
import { defineEval } from 'reeval'
import { hasFile, succeeded } from 'reeval/graders'
import { withZodSkill, zod } from './environments.ts'

const accepts = `node -e "import('./user.js').then(({ User }) => {
  const ok = User.safeParse({ email: 'ada@example.com' }).success
  const bad = User.safeParse({ email: 'nope' }).success
  process.exit(ok && !bad ? 0 : 1)
})"`

export default defineEval({
  compare: { baseline: zod, variants: [withZodSkill] },
  graders: [
    succeeded('validates emails'),
    hasFile('user.js', /z\.email\(/, { name: 'uses-z-email' }),
  ],
  task: async (c) => {
    await c.send('Create user.js exporting a zod schema User with a required email field.')
    await c.exec(accepts, { label: 'validates emails' })
  },
})
```

- Pin the version you researched (`zod@4.1.12`), in the setup step and in what you tell the user.
- Write the facts down as a skill only if the user wants to know what docs or a skill would
  change. Otherwise drop the compare and keep `environment: zod`.
- Check behavior (`validates emails`) and the specific API (`uses z.email()`) as two labeled
  checks, so the result says which one an agent missed.
