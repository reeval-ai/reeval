# reeval GitHub Action

Run your reeval evals in CI and see on every pull request whether the change made your agents better or worse.

- **One step.** The action runs `reeval run`, diffs the run against your base branch's last recorded run, and fails the job on a regression.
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

permissions:
  contents: read

jobs:
  evals:
    # Forks get no secrets, so their PRs can't run real agents.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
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
      - uses: actions/cache/restore@v6
        with:
          path: evals/.history
          key: reeval-history-${{ github.run_id }}
          restore-keys: reeval-history-
      - uses: reeval-ai/reeval/.github/actions/reeval@main
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          fail-on-gate: ${{ github.event_name != 'pull_request' }}
      - if: github.event_name == 'schedule'
        uses: actions/cache/save@v6
        with:
          path: evals/.history
          key: reeval-history-${{ github.run_id }}
```

`evals/.history` is the history folder when your evals live under `evals/`: it is `.history` in the folder your `include` patterns share.

Then create a `reeval` [Environment](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment) in the repository settings and add the keys your agents need, such as `ANTHROPIC_API_KEY`. List each one under `env:` on the action's step.

The nightly run records the baseline. Each PR diffs against the newest nightly run on a commit it descends from.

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
| `fail-on-gate` | `false` | Fail when the run fails its gate. Turn it on for scheduled runs: a failing run becomes the next baseline, so without it "still failing" passes |
| `comment-on-pr` | `true` | On `pull_request`, post or edit the comment |

## Exit codes

| `reeval run` exits | The action |
| --- | --- |
| 0, all gates passed | diffs, comments, uploads |
| 1, a gate failed | diffs and comments, so a regression decides; fails at the end only with `fail-on-gate` |
| 2 or more, a refusal or an error (such as a missing key) | comments that the run stopped, uploads, fails |

## Without the action

The same job by hand is about 60 lines: exit-code handling so a failing eval doesn't skip the diff, the diff written to the summary, the artifact upload, and no PR comment. See [`examples/with-github-pr-gate`](../../../examples/with-github-pr-gate).
