# reeval GitHub Action

Runs your reeval evals in a GitHub Actions job, compares the run with your default branch's last recorded run, and reports the result in the job summary and a PR comment. The job fails when an eval regresses.

## Requirements

- reeval 0.33.0 or later in the project's lockfile, for `reeval diff`.
- A committed lockfile: `package-lock.json`, `yarn.lock`, or `pnpm-lock.yaml` with `"packageManager": "pnpm@<version>"` in `package.json`.

## Set it up

1. Add the workflow:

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
         - uses: reeval-ai/reeval/.github/actions/reeval@main
           env:
             ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
   ```

   > **TODO:** when the action is published, the `uses:` line becomes `reeval-ai/reeval-action@v1`. The Marketplace needs the action at a repository's root.

2. In the repository settings, create an [Environment](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment) named `reeval` and add the keys your agents need as secrets.
3. List each key under `env:` on the action's step. Your `reeval.config.ts` decides the agents, trials and gates; the action only passes the keys on.
4. Run the workflow once from the Actions tab, or wait for the schedule. That run records the baseline the PRs compare against.

## What it does

In order:

1. **Skips a PR from a fork** with a notice. Forks get no secrets.
2. **Sets up the project** (`setup`): checks out with full history, which `reeval diff` needs to find its base, sets up Node, and installs with the package manager your lockfile names (npm, pnpm or Yarn).
3. **Restores the run history** from the Actions cache (`history`).
4. **Runs `reeval run`** with the `reeval` your lockfile pins.
5. **Diffs the run** with `reeval diff` against the newest recorded run on a commit HEAD descends from, and writes the result to the job summary and, on a PR, to a comment. Each push edits the same comment; another workflow, job or project gets its own.
6. **Uploads the recorded run** from the history folder as an artifact for 14 days. The recorded copy has passed reeval's secret scan. Download it and open it with `reeval studio`.
7. **Saves the run history** after runs on the default branch that finished, passed or failed. A PR's run never becomes a baseline, and neither does a run that stopped on an error.
8. **Fails the job** on a regression, or when a run off a PR fails its gate (`fail-on-gate`).

The PR comment and the job summary are the `reeval diff --md` output. From the action's own smoke eval, trimmed:

```md
# smoke

1 of 1 counted trials passed. 11s wall time. 57k tokens (28k cache reads). agent $0.078.

**100% (1/1)** (gate: allPass() passed)

| Agent | Pass rate | Steps | Tools | Time | Cost / pass |
| --- | --- | --- | --- | --- | --- |
| claude-code:claude-sonnet-5 | 100% (1/1) | 2 | 0 | 8s | $0.078 |
```

## Common changes

A project below the repository root:

```yaml
- uses: reeval-ai/reeval/.github/actions/reeval@main
  with:
    working-directory: packages/sdk
```

Your own checkout or toolchain (submodules, LFS, another runtime):

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
    submodules: true
    persist-credentials: false
- run: ./scripts/setup.sh
- uses: reeval-ai/reeval/.github/actions/reeval@main
  with:
    setup: false
```

Evals that aren't under `evals/`: set `history-path` to `.history` in the folder your config's `include` patterns share.

History in your own store: the Actions cache is evicted after 7 days without a run and shares the repository's 10 GB. For a durable record, set `history.store` in your config (`s3()` works with any S3-compatible bucket) and `history: none` here.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `setup` | `true` | Check out with full history, set up Node and install the project. `false` if the job already did |
| `node-version` | `24` | The Node version `setup` installs |
| `working-directory` | `.` | The project folder, with its lockfile and reeval config |
| `config` | nearest `reeval.config.ts` | The config to run |
| `suite` | none | A suite from the config |
| `args` | none | More `reeval run` arguments, split on whitespace and newlines, such as `--trials 3` |
| `command` | `npx --no-install reeval` | How to start reeval |
| `fail-on-regression` | `true` | Fail when the diff finds a regression |
| `fail-on-gate` | `auto` | Fail when the run fails its gate. `auto` is on except on PRs: a run off a PR becomes the next baseline, so without it a gate that stays failing passes |
| `comment-on-pr` | `true` | On `pull_request`, post or edit the comment. Needs `pull-requests: write`; without it the action warns and carries on |
| `history` | `cache` | `cache`, or `none` to keep history yourself |
| `history-path` | `evals/.history` | The history folder to cache, relative to `working-directory` |

## Exit codes

| `reeval run` exits | The action |
| --- | --- |
| 0, all gates passed | diffs, comments, uploads |
| 1, a gate failed | diffs and comments, so a regression decides; fails at the end when `fail-on-gate` is on |
| 2 or more, a refusal or an error (such as a missing key) | comments that the run stopped, fails; no upload and no history save |
