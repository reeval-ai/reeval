---
name: setup
description: >
  Read this first, before the reeval skill, whenever you're asked to set up, install, add,
  try or get started with reeval (the eval runner for coding agents), in a project or an empty
  directory, or to audit, review or check what a project's agent skills, rules files (AGENTS.md,
  CLAUDE.md, GEMINI.md, .cursor/rules) or docs change for a coding agent: "set up reeval here",
  "add evals", "how are my skills doing", "does our AGENTS.md do anything". For a setup it
  detects what's set up, asks what to evaluate, installs reeval, writes a getting-started eval
  for the user's product that runs on Claude Sonnet and Claude Opus, then one compare (a skill
  or rules file, with and without) when the project has one, runs `reeval doctor` for keys and
  Docker, and explains the results. For an audit it checks the guidance against the project,
  reports what that proves with the edits, then measures the likeliest three.
---

# Set up reeval

**Asked about the project's skills, rules files or docs** ("how are my skills doing", "audit
my skills", "does our AGENTS.md do anything") rather than for a first setup: stop reading here
and follow [references/audit.md](references/audit.md) from its start. It checks the names and
links first and sends that as a first message about two minutes in, reports in full before
anything is installed, and comes back to steps 3 to 5 here once the user picks what to measure.

**Asked to set reeval up:** the rest of this file.

Your job is the user's first good run: the getting-started task of their own product, run on
Claude Sonnet and Claude Opus (or, in a project with no product to install, one of its skills
with and without), that passes `--dry-run`, the keys and Docker sorted, and a short explanation
of what the result shows. Small and readable beats complete. On the way, tell the user what you
learn about their project that they may not know: a quickstart step that fails as written is
worth more to them than the setup.
For the authoring API in depth, the reeval skill has it; this file has everything a first setup
needs. The reeval skill ships in the package: once reeval is installed it is at
`node_modules/reeval/skills/reeval/SKILL.md` (and in github.com/reeval-ai/reeval).

Rules that hold throughout:

- **Never overwrite or re-initialize.** Don't run `reeval init` where a `reeval.config.*` or
  `reeval.yaml` exists, never pass `--force`, never edit or delete an existing eval, and add new
  files beside the user's.
- **Never write, print or ask for a key's value.** Name the variable and the file it goes in.
- **Ask before you build,** then stop and wait (step 2): always, even when reeval is half set
  up or the right eval looks obvious. Only a message that already says what to evaluate
  ("add an eval for the postgres skill") skips the question. An audit asks it at the end of
  its report.

## 1. Look before you touch anything

```bash
ls -a; node -v                                    # reeval needs Node 24 or later
find . -maxdepth 1 \( -name 'reeval.config.*' -o -name reeval.yaml -o -name evals \)
grep -n '"reeval"' package.json 2>/dev/null
ls pnpm-lock.yaml yarn.lock bun.lock package-lock.json 2>/dev/null   # the package manager
find . -name SKILL.md -not -path '*/node_modules/*' | head -20       # the project's skills
ls AGENTS.md CLAUDE.md GEMINI.md .cursor/rules .github/copilot-instructions.md 2>/dev/null  # rules
ls CONTRIBUTING.md .mcp.json .cursor/mcp.json docs examples 2>/dev/null
grep -n -i -E '^#+ .*(getting started|quick ?start|install|usage)' README.md  # the quickstart
grep -o '^[A-Z_]*=' .env.local .env 2>/dev/null                      # key names only
```

| You find | State | Then |
|---|---|---|
| A `reeval.config.*` or `reeval.yaml` | Set up | No init. Read the config and the evals and run `npx reeval run --dry-run`; after step 2, add evals beside them |
| `reeval` in `package.json`, no config | Installed | `npx reeval init --bare --agent <h>` |
| Neither | New | Install, then `init --bare` (step 3) |

The directory is a **project** if it has code, docs or skills (`package.json`, `src/`,
`README.md`, `skills/`, a `.git` with commits); it's **empty** if there's nothing but dotfiles.

This skill, and any other the user installed for their own agent (untracked, under `.claude/`,
`.agents/` and the like), isn't one of the project's skills.

In a project, find the **product** and its **quickstart** now: the product is what the project
gives its users to install or call (a package, a CLI, an API, a framework), and the quickstart
is what its README or its docs' getting-started page has a new user do first. Read it through,
on the docs site if the README only links there. Note the product's current version from the
repo's manifest or its registry (`npm view <pkg> version`), not from memory, and read the
quickstart as its new user would: a step that can't work in the order given, a command that no
longer exists and a version it still names are findings for the proposal.

When the project has skills or rules files, run the first pass of
[references/audit.md](references/audit.md) on them now (every name and link they spell, about
two minutes): a flag the tool no longer has or a link that fails goes in the proposal with its
`file:line`.

## 2. Agree what to evaluate

"Set up reeval" says to set reeval up, not what to evaluate, so it doesn't answer this step,
however clear the choice looks from the repo. Your first reply is the proposal and the
question, with nothing installed or written yet: end your turn there and wait for the answer.

**In a project,** say in a short paragraph what you found and what you propose, then ask and
stop. Name the product and the getting-started task in its own terms, the steps its quickstart
has a new user take, and the one thing the run could show that the user can't guess: mostly
that an agent sets the product up from memory, on the major before the current one. For example:
"This repo is `acme-queue`, now at 3.2. Its README has a new user install it, create a queue,
add a job and run a worker. I'd set up reeval with one eval that asks a coding agent to do that
in an empty project, on Claude Sonnet and Claude Opus, to show whether each gets a new user to
a first working job on `acme-queue` 3 rather than the 2 most code online still uses, and what
it costs. It adds `reeval` as a dev dependency, a `reeval.config.ts` and an `evals/` folder.
Shall I set up evals for this project?" Put anything you found wrong in the quickstart before
the question: it costs the user nothing and it's theirs to fix either way. A quickstart with
several paths (runtimes, templates): say which one you'd take. When the project has skills or
agent rules, add one sentence on the second eval: one skill or the rules file, with and
without, naming the rule you'd test; with several skills, name one or two others you could
start with instead, so the user can choose. A project with no product for others to install (a
repo of skills, an app, an internal service) starts from that second eval, or from a task in
its code: say so, since there is no Sonnet and Opus comparison then. When the user asks what
their skills or rules change across the project, rather than for a first setup,
[references/audit.md](references/audit.md) replaces this step: its report ends with the
question.

**In an empty directory, or when the user says no,** ask what they want to evaluate (an SDK, an
API, a library, docs or a skill they're writing, a kind of task) and stop. When they answer,
research it before you write a line: read its docs, changelog and README (search the web, fetch
the pages), note the current version and what its getting-started page has a new user do: that
is your first eval. Then find a few things a coding agent gets wrong without help (a renamed
API, a new default, a required option, a convention) for the checks and for a second eval.

## 3. Install and initialize

Use the project's package manager (its lockfile). The getting-started eval runs on Claude Sonnet
and Claude Opus, so the harness is Claude Code unless the user names another:

| Harness | `--agent` | Key |
|---|---|---|
| Claude Code (default) | `claude-code` | `ANTHROPIC_API_KEY`, or a Claude subscription's `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) |
| Cursor | `cursor` | `CURSOR_API_KEY` |
| Codex | `codex` | `OPENAI_API_KEY` |
| Antigravity | `antigravity` | `GEMINI_API_KEY` |
| OpenCode, Goose, pi | `opencode`, `goose`, `pi` | The model's provider's key, e.g. `GOOGLE_GENERATIVE_AI_API_KEY` for `google/…` |
| fx | `fx` | `OPENAI_API_KEY` (or `AI_GATEWAY_API_KEY` / `OPENROUTER_API_KEY` with a gateway) |
| Grok Build | `grok-build` | `XAI_API_KEY` |

```bash
npm init -y                                  # only if there's no package.json
npm i -D reeval       # pnpm add -D reeval (-w at a workspace root) · yarn add -D reeval
npx reeval init --bare --agent claude-code # pnpm reeval init … · yarn reeval init …
```

With `AI_GATEWAY_API_KEY` and no Anthropic key, add `gateway: [vercel()]` (from `reeval/gateway`)
to the config: Claude Code then runs both models on that one key. With only another harness's
key, say that the Sonnet and Opus run needs one of those two keys and ask which the user wants:
to add the key, or to run the task on that harness's own models instead.

`--bare` writes only `reeval.config.ts`, the `.gitignore` entries (`.reeval/`, `.env*`) and the
`eval` script; it merges into existing files and skips the rest. It exits 2 if reeval is set up
already: that's your cue to stop initializing, not to `--force`. The config sets
`explain.model` for `reeval explain` (needs `GOOGLE_GENERATIVE_AI_API_KEY`) and `pr` and `nightly`
suites. Leave them. Change one thing: set the config's `agents` model to the Sonnet id the
getting-started eval names (`claude-sonnet-5-5`), so a second eval runs on the same Sonnet.

In a project that isn't a Node one (Dart, Python, Go), `npm init -y` fills `package.json` from
the README and the folder. Write it yourself instead, `{ "name": "<project>-evals", "private":
true }`, before the install, add `node_modules/` to `.gitignore` if nothing ignores it, and say
in the proposal that reeval adds a `package.json` (and its lockfile) to the repo.

## 4. Write the first eval, and one compare

The first eval is the getting-started one. After it, add the first of 2 to 4 that fits, if one
does:

1. **Getting started with the product, on Sonnet and Opus.** The happy path: what the
   quickstart has a new user do in their first minutes (install it, the least configuration,
   one first call or command, see it work), asked of an agent that starts in an empty project.
   The same task runs on Claude Sonnet and Claude Opus, four trials each, so the result
   compares the two. In an empty directory, the product is the subject the user named. Template
   A in [references/templates.md](references/templates.md).
2. **The project has skills:** a compare of one skill, with and without. The baseline is an empty
   workspace, the variant the same plus the skill; the task is one the skill's own rules decide.
   This is the eval that shows lift. Among several skills, take the one whose rules are tied to
   a version and that a file or a command can check with no account or hosted service.
   Template B.
3. **No skills, but agent rules** (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursor/rules`): a
   compare of the rules file, with and without, on a small task in the real repo. Template D.
4. **An empty directory:** a compare of a short skill or doc you write from the research
   (`skills/<subject>/SKILL.md`) against none, when the user wants to know what docs or a skill
   would change. Template E.

A project with no product for others to install (a repo of skills, an app, an internal service)
has no quickstart: it starts at 2 or 3, or with no skills or rules either, at a small task in
the real repo, checked by its typecheck, its tests or a hidden test (Template C). After an
audit, the evals are the measurements the user agreed to, not the getting-started one:
"Write, check and price" in [references/audit.md](references/audit.md) says what they add.

The getting-started eval:

- **The task is the quickstart's, not one you invent.** Ask for what the README's install and
  usage sections, or the docs' getting-started page, have a new user end up with. No quickstart
  to be found is worth saying in the proposal; use the README's first example then.
- **Happy path only.** No migration, no edge case, no trap: the question is whether a new
  user's agent reaches a first working result, and at what cost. Hard cases are later evals.
- **Start where a new user does:** an empty project with the toolchain, not the product's
  repository, whose source and tests a user's agent doesn't have. The agent installs the
  product itself, from the registry, and reads its public docs if it chooses to: the sandbox
  has network access, and both are part of getting started. Seed no docs and no skill. A
  product a user adds to code they already have (a monorepo tool, a linter, a plugin) starts
  from the least such code: two plain packages of one source file each, written by you with
  nothing of the product in them. A quickstart that begins with a scaffolder (`npm create
  acme`) wants an empty directory: seed no `package.json`. One with several paths (runtimes,
  templates) gets the path that runs in the sandbox with no account, named in the prompt.
- **The prompt names the product and the outcome,** and what your check will call (a file name,
  a script name, the text it prints), never the quickstart's commands, options or function
  names: finding those is the task.
- **Check it by running it:** the command a new user would run, as the one `required` grader,
  and beside it that the project is on the product's current major version: an agent that
  writes the manifest from memory pins the release it was trained on, and an old major often
  still runs. Read the version where the ecosystem resolves it (the lockfile, the tool's
  `--version`, `node_modules/<pkg>/package.json`), not from one spelling of a constraint. A
  tool the agent installed globally isn't on the `PATH` of your check: call it through the
  project (`npx acme`, `dart run melos`, `python -m acme`). When the quickstart ends at a
  server that never exits, start it with `c.serve` and request it (Template A). `required:
  true` fails the trial on that check whatever the others score. Leave out a step that
  needs an account, a real key or a hosted service; keep what runs in the sandbox and say in
  the handover what you left out.
- **Sonnet and Opus, named in the eval file:**
  `agents: [claudeCode({ model: 'claude-sonnet-5-5' }), claudeCode({ model: 'claude-opus-5-5' })]`
  with `trials: 4`. That's 2 cells and 8 trials, and later evals still run on the config's one
  agent. Use the newest Sonnet and Opus ids the harness accepts. Don't add Fable, or the model
  you're running on yourself, unless the user asks: the result should speak for the two models
  most agents run on, at a price a first run can carry.

For a compare about this repository (its rules file, a house skill), work in the user's code,
not a copy you make up: seed the repo with `directory('..')` rather than stub files, which hand
the agent the convention you meant to test. A skill about the product the project ships is the
other case: its user works outside this repo, so the workspace is empty or a small project of
that user's, as in Template B. Don't write a skill or rules from what you already know to compare against: your checks
would restate what you wrote, so the compare measures nothing. Write one only from research
(step 2, Template E).

Each eval:

- **In a compare, check rules only the skill teaches.** Read the skill (or rules file) and pick two or three
  of its most specific rules that one task touches: a house convention, a helper or file it
  names, a version-specific API, a non-obvious default. Ask of each: would a strong agent do
  this unprompted? If yes (index a foreign key, deny public access, validate input), both environments
  pass it; pick another. In a real repo, the agent copies what the code around the change
  already shows (the error class, the logger), so prefer rules the code can't show: a changelog
  entry, where tests go, a file to register in. Grep the repo for each rule: one that
  `CONTRIBUTING.md` or the docs repeat reaches the baseline too, so leave those files out of
  the baseline as well, or pick another rule. Check that the task triggers each rule: a rule for
  user-facing changes needs a user-facing task. One labeled check per rule, so the check
  table shows which ones the skill changed.
- **One task, one prompt, that doesn't name the answer.** Ask for the outcome in the user's
  words ("an invoices table with its total"), never the rule the check looks for ("store the
  total in cents"), and not in the rule's terms either ("a user-visible fix" hints at the
  changelog). Reread the prompt: if it restates the rule, the baseline passes too. Name the
  file the task is about (`src/projectId.ts`) so a check can read it, but not the files a rule
  decides (where the test goes): check those with a glob or the one path the rule allows.
- **Deterministic checks first:** a file's content, a command's exit code, a script that imports
  the agent's code. Make each requirement its own grader in `graders` (`hasFile`, `succeeded`, …
  from `reeval/graders`); a failed one is recorded and the others still run. A search of the
  whole workspace finds the skill's own text in the variant, where skills sit in a dot-folder:
  search the source folders, or run `grep -r --exclude-dir='.*'`. For what the agent tells the user,
  read its last message: `const turn = await c.send(…)`, then `c.exec('printf %s "$ANSWER" |
  grep -q "…"', { env: { ANSWER: turn.text } })`. Add a `judge()` grader
  only for what no check can see, with the inputs its question reads
  (`{ inputs: { diff: true } }`, `{ inputs: { output: true } }`), and then add `judge:` to the config.
- **A file name that states the question:** the eval's name is its file's, so
  `invoice-totals-in-cents.eval.ts`, not `billing.eval.ts`; the first one is
  `getting-started.eval.ts`. The results and `reeval explain` read in its terms, and a filter
  takes the whole name or a glob (`npx reeval run 'invoice*'`), not a part of it.
- **Small:** outside the getting-started eval, leave `trials` unset: a compare runs 4 a cell
  (8 trials), the fewest for a lift verdict, and anything else once. Seed only the files the task
  needs. If it needs the repo, seed it with `directory('..', { glob: ['!.env*', '!.reeval/',
  '!evals/', '!reeval.config.*'] })`: `directory()` doesn't skip `.env*`, keys must not reach
  the sandbox, and the agent must not read your checks or the oracle's answer in the config.
- **Eval files go in `evals/*.eval.ts`,** environments in `evals/environments.ts`. Paths in
  `skill.local()`, `file()` and `directory()` are relative to the file that calls them. If
  `evals/environments.ts` exists, append your environments below what's there and leave its
  lines, comments included, as they are.

When a check is a regex or a script you wrote, add two fake-agent suites (Templates A and B
show both): a **canary** that does the task wrong must fail each check on what it got wrong and
score under 100%, so the checks check; an
**oracle** that does it right, written another way than you'd expect (another helper name,
another order, schema-qualified `public.notes`), must pass, so the checks don't demand one
spelling: a regex that wants `on notes (` fails the agent that writes `on public.notes (`. A
check that runs a build or the project's tests needs no oracle. With two evals, each gets its
own pair, scoped with `evals: ['<eval-name>']`.

## 5. Check it plans, then the machine

```bash
npx reeval run --dry-run        # exit 0; the evals, cells and trials you meant
npx reeval doctor               # Docker, image, keys; exit 1 names each fix
```

- Rerun `--dry-run` after every edit. Exit 2 is a config or eval mistake with a precise
  message; fix it, don't work around it. Check the counts: the getting-started eval is 2 cells
  and 8 trials, with both models on the `Agents` line; a compare is 2 cells.
- `doctor` lists each missing key as `fix: add NAME=... to .env.local`. Tell the user exactly
  those lines, and that `.env.local` goes next to `reeval.config.ts` (it's gitignored). The
  analysis key is a warning only: runs pass or fail the same without it.
- No Docker, or `doctor` says the image isn't built: the user installs or starts Docker, then
  runs `npx reeval image build` once (minutes, cached).
- With Docker: `npx reeval run --suite canary <eval-name>` must score under 100%, failing
  each check on what its answer got wrong, and `--suite oracle` must pass them all. Name the
  eval in full: a fake agent writes the
  same files for every eval, so it answers only the one it was written for. Needs no keys,
  seconds each. A canary that passes means a check isn't checking; an oracle that fails means a
  check is too narrow. Fix the check.
- Without Docker, when the product's toolchain is on this machine, run your check commands
  yourself on the two answers: write each fake agent's files into a throwaway directory
  outside the project (`npm`, `dart run` and the like resolve upward into the repo around
  them), run its install, then each check. It isn't the sandbox, so say in the handover that
  the checks passed and failed as meant here and are unproven there. What breaks while you do
  this as the quickstart says (a step out of order, a command that errors) is a finding about
  the product's docs: keep it for the handover.

When `doctor` exits 0, offer the real run with its price: `--dry-run` prints the scope,
`Est. Time` and a `cost` line, so quote those three and ask whether to run it. Only start a
real `npx reeval run` if the user asked for it or agrees: it runs a real agent on their key,
and an Opus trial costs more than a Sonnet one. Eight trials are several minutes. With two
evals, offer the getting-started one first (`npx reeval run getting-started`). When they
agree, run it and hand over with the result (step 6), not with the command. When `doctor`
exits 1, the handover still quotes those three, and says that the canary and the oracle
haven't run, so the checks are unproven until they do.

## 6. Hand over

End with a short message, not a report. Anything you found wrong in the product's quickstart
or its skills while setting up comes first, with the file and the line: it's the one result the
user has before any run. If a real run finished, its first line is the result in
the project's words, with the run's own counts, one model beside the other ("Sonnet got a new
project to its first `acme-queue` job in 4 of 4 trials at $0.06 a pass, Opus in 4 of 4 at
$0.21"; for a compare, "Without `acme-billing`, 0 of 4 trials stored the total in cents; with
it, 4 of 4"), then the points below. Before a run, say instead what its first line will tell
them, in those words ("Sonnet and Opus, N of 4 each, on `acme-queue` 3"). Close with what
keeps the answer true: `npx reeval diff --fail-on-regression` in CI, and a rerun when the model
or the skill changes. The `pr` suite runs a compare without its variants, so a skill's answer
is kept by `npx reeval run --suite nightly`.

1. What you added, one line per file, and what each eval asks.
2. Each key the config needs by name (`ANTHROPIC_API_KEY`, the analysis key) and whether `doctor`
   found it; then what's missing, as commands: the `.env.local` lines, `npx reeval image
   build`, Docker.
3. The command to run: `npx reeval run` (or `npx reeval run <eval-name>` for one).
4. How to read the output, in a few lines. `npx reeval run` prints a line per eval and a sentence
   for each way one failed; `npx reeval show` prints its per-cell rollup table and trial breakdowns.
   The getting-started eval prints one row per model, `claude-code:claude-sonnet-5-5` and
   `claude-code:claude-opus-5-5`, under `agent`, with the columns below and no `vs baseline`:
   read the two pass rates first, then `time (med)`, `tokens (med)` and `cost / pass`.
   A real Cursor run of Template B (`evals/invoice-amounts.eval.ts`), from `npx reeval show`:

```text
· invoice-amounts
  variant             pass rate   avg score  pass^3  pass@3  steps (med)  time (med)  tokens (med)  cost / pass  vs baseline
  plain               0% (0/4)    33%        0%      0%      –            42.1s       48k           –
    error  score 0.33 below 1: total-in-cents scored 0.00; currency scored 0.00 (4 trials)
  with-billing-skill  100% (4/4)  100%       100%    100%    –            18.4s       22k           $0.04        +100 pts · helped

1 eval
```

- Each row's `pass rate` shows passing trials out of valid trials (`0% (0/4)`, `100% (4/4)`),
  alongside `avg score`, `pass^3` and `pass@3` (shown whenever any cell plans more than 1 trial;
  `n/a` when valid trials drop below `k` under the default `unbiased` estimator or to 1 or fewer
  under `simple`), all-trial `steps (med)`, `time (med)`, and `tokens (med)`, `cost / pass`, `gate` when gated, and
  `vs baseline`. The variant's effect
  against the baseline is `helped`, `made it worse`, or `same`; on a small sample (below 4 trials a
  side, or a `same` at 2/4 against 2/4) a `too-few-trials` remark says it doesn't hold yet and
  names the `trials`. When both environments pass every trial, or both fail every trial, at 4
  trials a side or more, a `cant-tell-apart` remark says more trials won't help: make the task
  harder, or check the eval. When both pass but another measure differs, the line under the variant
  names it (`Same pass rate · 5× faster.`), and a measure that only leans gets a `too-few-trials`
  remark with the trials that would confirm it. Failing rows list which graders missed.
- `Worth knowing:` under an eval in `reeval run`'s list names what about it needs work, with the line to fix. Remarks never
  change a verdict.
- Both models passing the getting-started eval is the good answer, not a dull one: an agent
  gets a new user to a working start on either, and the rows say which does it for less. One
  model failing is the finding: name the grader it missed, open one of its trials'
  `diff.patch`, and say what in the quickstart it tripped on. Both failing the same grader is
  the quickstart or the check before it's the models: read a `diff.patch` first.
- Say where each model looked the product up, since that's what its docs are for:
  `npx reeval query "SELECT cell_key, class, calls, example FROM context_use WHERE run_id =
  :run" --run last` has each trial's `web` and `dependency` calls. A model that passed with
  neither knew the product; one that fetched a page or read the installed package shows where
  agents learn it.
- The happy path is the floor. For what agents get wrong beyond it (a renamed option, a new
  feature they don't reach for), an audit ([references/audit.md](references/audit.md)) is the
  next step.
- Both environments passing is a result, not a broken eval: the agent already does this without the
  skill. Say so, and suggest a harder task or a more specific rule from the skill next.
- A check that fails every trial on both environments is more often a broken check than a hard task.
  Open one trial's `diff.patch` before you say the agent can't do it.
- Exit 0 means no eval missed a gate (evals are report-only by default); only the
  variant is gated in a compare.
- Details: `.reeval/runs/<run>/summary.md`, each trial's `trajectory.jsonl` and `diff.patch`;
  `npx reeval query effort` compares tools, time and tokens.
