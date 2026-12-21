<div align="center">

<a href="https://docs.reeval.ai/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/reeval-ai/reeval/main/docs/assets/reeval-lockup-teal.svg">
    <img alt="reeval" src="https://raw.githubusercontent.com/reeval-ai/reeval/main/docs/assets/reeval-lockup-teal-light.svg" width="280">
  </picture>
</a>

<h1>reeval</h1>

[![npm version](https://img.shields.io/npm/v/reeval?style=flat-square&color=040406)](https://www.npmjs.com/package/reeval)
[![License](https://img.shields.io/npm/l/reeval?style=flat-square&color=040406)](LICENSE)

[Docs](https://docs.reeval.ai/) · [Quickstart](https://docs.reeval.ai/getting-started/quickstart) · [Examples](examples) · [Changelog](CHANGELOG.md)

</div>

reeval is an evaluation harness for developer products.

Run the same coding agents against your SDK, CLI, MCP server, skill, or docs, and measure whether a change helps them ship working code. Each evaluation gives a **task** to the **Agents** you choose, starts them in the **environment** you define, and scores each attempt, called a trial, with **graders**. Read [Introducing reeval](https://reeval.ai/posts/introducing-reeval) for why it exists, and the [Overview](https://docs.reeval.ai/getting-started/overview) for how a run works.

## Installation

reeval needs Node.js 24 or later, Docker or Podman, and an API key for at least one coding agent. `npx reeval doctor` checks all three.

```bash
npm i -D reeval
```

Or have your coding agent install reeval and write your first evaluations with the setup skill:

```bash
npx skills add reeval-ai/reeval --skill setup
```

## Quick start

Create a config and a starter evaluation, then run it:

```bash
npx reeval init
npx reeval run
```

An evaluation is one TypeScript file. This one asks Cursor and Claude Code to add a Stripe checkout endpoint, with and without a skill, five trials each:

`evals/checkout.eval.ts`

```ts
import { defineEnvironment, defineEval } from 'reeval'
import { claudeCode, cursor } from 'reeval/agent'
import { hasFile, succeeded, usedSkill } from 'reeval/graders'

const base = defineEnvironment('baseline', ({ git }) => ({
  workspace: git('github:acme/billing-starter', { ref: 'v1.4.0' }),
}))

const withSkill = base.extend('with-skill', ({ skill }) => ({
  skills: [skill.local('../skills/acme-billing')],
}))

export default defineEval({
  agents: [cursor({ model: 'composer-2.5' }), claudeCode({ model: 'claude-sonnet-5-5' })],
  compare: { baseline: base, variants: [withSkill] },
  trials: 5,
  async task(c) {
    await c.send('Add a Stripe checkout endpoint and verify it with the test suite.')
    await c.exec('pnpm test')
  },
  graders: [hasFile('src/routes/checkout.ts'), succeeded('pnpm test'), usedSkill('acme-billing')],
})
```

`npx reeval run` reports each agent's pass rate in both environments and whether the skill helped. Follow the [Quickstart](https://docs.reeval.ai/getting-started/quickstart) for a first run, then [Eval-driven development](https://docs.reeval.ai/getting-started/workflow) for the full loop.

## Features

- **[Write evaluations](https://docs.reeval.ai/guides/writing-evaluations)**: one `*.eval.ts` file holds the task, the Agents, and the graders, and `cases` runs it over many inputs.
- **[Configure environments](https://docs.reeval.ai/guides/environments)**: `defineEnvironment` sets the repository, files, rules, skills, and MCP servers each trial starts with.
- **[Isolate trials and secrets](https://docs.reeval.ai/guides/sandboxes-and-secrets)**: every trial runs in a fresh sandbox, a container by default, and a secret with `hosts` stays on the host and reaches only those hosts.
- **[Grade trials](https://docs.reeval.ai/guides/grading-trials)**: built-in graders, your own functions, and `judge()` score each trial from 0 to 1.
- **[Inspect results](https://docs.reeval.ai/guides/inspecting-results)**: every trial keeps its trajectory and diff, and `npx reeval regrade` re-scores recorded trials, passing ones too, without another agent run.
- **[Compare variants](https://docs.reeval.ai/guides/comparing-variants)**: `compare` runs a baseline and its variants on the same task and reports the lift with a 95% confidence interval.
- **[Gate CI](https://docs.reeval.ai/guides/ci-and-gates)**: gates such as `passRate(0.6)` and the GitHub Action fail a pull request when agent success drops.

## For coding agents

Install the reeval skill so your agent writes evaluations against the current API:

```bash
npx skills add reeval-ai/reeval --skill reeval
```

`npx reeval --help` lists every command, and `npx reeval <command> --help` lists its options. `run`, `doctor`, `show`, `diff`, and `query` take `--json` for output an agent can parse.

## Documentation

Read the [docs](https://docs.reeval.ai/) for guides and architecture, and the [API Reference](https://docs.reeval.ai/api-reference/define-eval) for the TypeScript API, the config file, and the CLI.

## Examples

[`examples/`](examples) holds small projects that each show one idea. Most run on a fake agent with no API keys or Docker.

## Community and support

Report bugs and request features in [GitHub Issues](https://github.com/reeval-ai/reeval/issues). Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) to set up the repository and open a pull request.

## Security

Report vulnerabilities privately by following [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE). Copyright 2026 Invertase Limited.
