# reeval GitHub Action

Run your reeval evals in CI and see on every pull request whether the change made your agents better or worse.

- **One step.** The action runs `reeval run`, diffs the run against your base branch's last recorded run, and fails the job on a regression. It keeps the run history in the Actions cache and skips PRs from forks.
- **A PR comment that stays current.** Each push edits one comment with the pass rates, cost and what changed. A run that stops early replaces it, so a stale green comment never lingers.
- **No keys or agents in the action.** Your `reeval.config.ts` decides the agents, trials and gates. The action reads keys from the step's `env:`.

## Quick start

```yaml
# .github/workflows/evals.yml
name: evals
on:
  pull_request:
  schedule:
    - cron: '0 5 * * *'

jobs:
  evals:
    runs-on: ubuntu-24.04
    environment: reeval
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0 # reeval diff looks for its base among HEAD's ancestors
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: reeval-ai/reeval/.github/actions/reeval@main
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

Then create a `reeval` [Environment](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment) in the repository settings and add the keys your agents need, such as `ANTHROPIC_API_KEY`. List each one under `env:` on the action's step.

The nightly run records the baseline in the Actions cache. Each PR diffs against the newest nightly run on a commit it descends from. A PR from a fork gets no secrets, so the action skips it with a notice.

## History

By default the action keeps the run history in the Actions cache: it restores it before every run and saves it after runs on the default branch, never after a PR's. Set `history-path` when your evals don't live under `evals/`: the history folder is `.history` in the folder your config's `include` patterns share.

The cache is evicted after 7 days without a run and shares the repository's 10 GB. For a durable record, set `history.store` in your config (`s3()` works with any S3-compatible bucket) and `history: none` here.

## The PR comment

A real comment from the action's own smoke eval, trimmed:

```md
# smoke

1 of 1 counted trials passed. 11s wall time. 57k tokens (28k cache reads). agent $0.078.

**100% (1/1)** (gate: allPass() passed)

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| claude-code:claude-sonnet-5 | 100% (1/1) | 2 | 0 | 8s | $0.078 |
```

The same Markdown goes to the job summary. The run folder is uploaded as an artifact for 14 days, so you can open any trial with `reeval studio`.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `config` | nearest `reeval.config.ts` | The config to run |
| `suite` | none | A suite from the config |
| `args` | none | More `reeval run` arguments, split on whitespace, such as `--trials 3` |
| `command` | `npx reeval` | How to start reeval |
| `fail-on-regression` | `true` | Fail when the diff finds a regression |
| `fail-on-gate` | `auto` | Fail when the run fails its gate. `auto` is on except on PRs: a run off a PR becomes the next baseline, so without it "still failing" passes |
| `comment-on-pr` | `true` | On `pull_request`, post or edit the comment |
| `history` | `cache` | `cache`, or `none` to keep history yourself |
| `history-path` | `evals/.history` | The history folder to cache |

## Exit codes

| `reeval run` exits | The action |
| --- | --- |
| 0, all gates passed | diffs, comments, uploads |
| 1, a gate failed | diffs and comments, so a regression decides; fails at the end when `fail-on-gate` is on |
| 2 or more, a refusal or an error (such as a missing key) | comments that the run stopped, uploads, fails |

## Without the action

The same job by hand is about 60 lines: exit-code handling so a failing eval doesn't skip the diff, the diff written to the summary, the artifact upload, and no PR comment. See [`examples/with-github-pr-gate`](../../../examples/with-github-pr-gate).
