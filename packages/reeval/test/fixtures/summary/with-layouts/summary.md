# Run 20261202T171219Z_65b4209_cursor-agent_m2z0

11 of 24 counted trials passed, 1 infra errors. 6s wall time. No USD cost recorded. 65b4209.

Run `20261202T171219Z_65b4209_cursor-agent_m2z0` by cursor-agent, 2026-12-02, reeval 0.31.0, varying trials per cell.

> [!WARNING]
> Integrity: read these before the results.
>
> - 3 counted trials reported no token usage; token medians omit them. [A1](./adds-a-button-that-builds-reset-dd2c6b/fake-fake-70e87d/1/diff.patch), [A3](./adds-a-button-that-builds-double-051a1e/fake-fake-70e87d/1/trajectory.jsonl), [A4](./adds-a-button-that-builds-clear-5f40fb/fake-fake-70e87d/1/diff.patch)
> - 6 counted trials reported no token usage; token medians omit them. [A2](./choose-a-chat-app-378859/advisor-fake-2e3f2d/1/diff.patch), [A9](./choose-a-chat-app-378859/advisor-fake-2e3f2d/2/diff.patch), [A5](./choose-a-rag-pipeline-11fa1e/advisor-fake-2e3f2d/1/diff.patch), [A10](./choose-a-rag-pipeline-11fa1e/advisor-fake-2e3f2d/2/diff.patch), [A6](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/1/trajectory.jsonl), [A11](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/2/trajectory.jsonl)
> - 2 counted trials reported no token usage; token medians omit them. [A7](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/1/diff.patch), [A12](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/2/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A8](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl)
> - 8 counted trials reported no token usage; token medians omit them. [A13](./greets-in-the-house-style-2-ada-f76f98/fake-plain-fake-57f9db/1/trajectory.jsonl), [A14](./greets-in-the-house-style-2-ada-f76f98/fake-with-skill-fake-14b6ac/1/diff.patch), [A15](./greets-in-the-house-style-2-grace-df69de/fake-plain-fake-57f9db/1/trajectory.jsonl), [A16](./greets-in-the-house-style-2-grace-df69de/fake-with-skill-fake-14b6ac/1/diff.patch), [A17](./greets-in-the-house-style-2-linus-f8833e/fake-plain-fake-57f9db/1/trajectory.jsonl), [A18](./greets-in-the-house-style-2-linus-f8833e/fake-with-skill-fake-14b6ac/1/diff.patch), [A19](./greets-in-the-house-style-2-edsger-8338c3/fake-plain-fake-57f9db/1/trajectory.jsonl), [A20](./greets-in-the-house-style-2-edsger-8338c3/fake-with-skill-fake-14b6ac/1/diff.patch)
> - 2 counted trials reported no token usage; token medians omit them. [A21](./greets-in-the-house-style-on-each-agent-e797d3/skilled-fake-cd398f/1/diff.patch), [A22](./greets-in-the-house-style-on-each-agent-e797d3/terse-fake-ea7484/1/trajectory.jsonl)
> - 12 counted trials reported no token usage; token medians omit them. [A23](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/1/trajectory.jsonl), [A26](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/2/trajectory.jsonl), [A45](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/3/trajectory.jsonl), [A56](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/4/trajectory.jsonl), [A24](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/1/diff.patch), [A27](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/2/diff.patch), [A46](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/3/diff.patch), [A57](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/4/diff.patch), [A25](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/1/trajectory.jsonl), [A28](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/2/trajectory.jsonl), [A47](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/3/trajectory.jsonl), [A58](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/4/trajectory.jsonl)
> - 8 counted trials reported no token usage; token medians omit them. [A29](./greets-once-0583bd/fake-plain-fake-57f9db/1/trajectory.jsonl), [A31](./greets-once-0583bd/fake-plain-fake-57f9db/2/trajectory.jsonl), [A48](./greets-once-0583bd/fake-plain-fake-57f9db/3/trajectory.jsonl), [A59](./greets-once-0583bd/fake-plain-fake-57f9db/4/trajectory.jsonl), [A30](./greets-once-0583bd/fake-with-skill-fake-14b6ac/1/diff.patch), [A32](./greets-once-0583bd/fake-with-skill-fake-14b6ac/2/diff.patch), [A49](./greets-once-0583bd/fake-with-skill-fake-14b6ac/3/diff.patch), [A60](./greets-once-0583bd/fake-with-skill-fake-14b6ac/4/diff.patch)
> - 8 counted trials reported no token usage; token medians omit them. [A33](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/1/diff.patch), [A35](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/2/diff.patch), [A50](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/3/diff.patch), [A61](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/4/diff.patch), [A34](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/1/trajectory.jsonl), [A36](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/2/trajectory.jsonl), [A51](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/3/trajectory.jsonl), [A62](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/4/trajectory.jsonl)
> - 16 counted trials reported no token usage; token medians omit them. [A37](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/1/trajectory.jsonl), [A41](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/2/trajectory.jsonl), [A52](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/3/trajectory.jsonl), [A63](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/4/trajectory.jsonl), [A38](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/1/diff.patch), [A42](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/2/diff.patch), [A53](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/3/diff.patch), [A64](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/4/diff.patch), [A39](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/1/trajectory.jsonl), [A43](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/2/trajectory.jsonl), [A54](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/3/trajectory.jsonl), [A65](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/4/trajectory.jsonl), [A40](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/1/trajectory.jsonl), [A44](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/2/trajectory.jsonl), [A55](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/3/trajectory.jsonl), [A66](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/4/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A67](./reads-the-fixture-repo-d1db60/fake-fake-70e87d/1/trajectory.jsonl)
> - 1 counted trial reported no token usage; token medians omit them. [A69](./writes-greet-js-b165c7/fake-fake-70e87d/1/diff.patch)

## Summary

| Evaluation | Shape / environments | Primary result | Effort |
| --- | --- | --- | --- |
| [adds-a-button-that-builds](#adds-a-button-that-builds) | task; 3 prompts, 1 coding harness, 3 trials | 67% (2/3) (report-only) | not reported |
| [choose](#choose) | task; 3 prompts, 1 coding harness, 6 trials | mean 83% · 4/6 trials ≥ 80% (gate: passRate(0.6) passed) | not reported |
| [explains-why-greet-js-fails](#explains-why-greet-js-fails) | task; 1 coding harness, 2 trials | mean 67% · 1/2 trials ≥ 80% (gate: passRate(0.8) failed) | not reported |
| [greets-in-french](#greets-in-french) | task; 1 coding harness, 1 trial | 0% (0/1) (gate: allPass() failed) | not reported |
| [greets-in-klingon](#greets-in-klingon) | task; 1 coding harness, 0 trials | skipped | not reported |
| [greets-in-the-house-style-2](#greets-in-the-house-style-2) | ab; 4 prompts, 1 coding harness, 2 environments, 8 trials | with-skill vs plain: +100 pts pass rate (100% vs 0%) | not reported |
| [greets-in-the-house-style-on-each-agent](#greets-in-the-house-style-on-each-agent) | task; 2 coding harnesses, 2 trials | 50% (1/2) (gate: allPass() failed) | not reported |
| [greets-in-the-house-style](#greets-in-the-house-style) | ab; 1 coding harness, 3 environments, 12 trials | with-skill vs plain: +100 pts pass rate (100% vs 0%) | not reported |
| [greets-in-welsh](#greets-in-welsh) | task; 1 coding harness, 0 trials | skipped | not reported |
| [greets-once](#greets-once) | ab; 1 coding harness, 2 environments, 8 trials | with-skill vs plain: +100 pts pass rate (100% vs 0%) | not reported |
| [keeps-the-plain-greeting](#keeps-the-plain-greeting) | ab; 1 coding harness, 2 environments, 8 trials | with-skill vs plain: -100 pts pass rate (0% vs 100%) | not reported |
| [learns-the-house-style-from-the-skill](#learns-the-house-style-from-the-skill) | ab; 2 coding harnesses, 2 environments, 16 trials | with-skill vs plain: +50 pts pass rate (50% vs 0%) | not reported |
| [reads-the-fixture-repo](#reads-the-fixture-repo) | task; 1 coding harness, 1 trial | 0% (0/1) (report-only) | not reported |
| [starts-its-sandbox](#starts-its-sandbox) | task; 1 coding harness, 1 trial | infra error | not reported |
| [writes-greet-js](#writes-greet-js) | task; 1 coding harness, 1 trial | 100% (1/1) (gate: allPass() passed) | not reported |

## Coding harnesses

| Coding harness | Model | Effort | Served models | Gateway | Trials |
| --- | --- | --- | --- | --- | --- |
| advisor | n/a | n/a | n/a | n/a | 6 |
| broken | n/a | n/a | n/a | n/a | 1 |
| fake | n/a | n/a | n/a | n/a | 44 |
| learner | n/a | n/a | n/a | n/a | 8 |
| skilled | n/a | n/a | n/a | n/a | 1 |
| terse | n/a | n/a | n/a | n/a | 9 |

## adds-a-button-that-builds

`evals/adds-a-button-that-builds.eval.ts`. Task. 3 prompts, 1 coding harness, 3 trials.

**67% (2/3)** (report-only)

Report only: ungated, never fails the run. 3 counted trials over 3 cases, 1 coding harness.

### Cell metrics

Gates: report-only.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass |
| --- | --- | --- | --- | --- | --- |
| fake | 67% (2/3) | 67% | n/a | 150ms | n/a |

### Trials

#### Trial 1 (reset)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 148ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| has-file:greet.js | Pass | 1 | Passed |

#### Trial 1 (double)

Verdict: FAIL, Score: 0%, Steps: n/a, Time: 150ms, Cost: n/a.

the build fails

#### Trial 1 (clear)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 151ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| has-file:greet.js | Pass | 1 | Passed |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | the build fails | n/a | 1 of 3 | [A3](./adds-a-button-that-builds-double-051a1e/fake-fake-70e87d/1/trajectory.jsonl) |

## choose

`evals/choose.eval.ts`. Task. 3 prompts, 1 coding harness, 6 trials.

**mean 83% · 4/6 trials ≥ 80%** (gate: passRate(0.6) passed)

All gates passed. 6 counted trials over 3 cases, 1 coding harness.

### Cell metrics

Gates: passRate(0.6) passed.

| Agent | Pass Rate | Avg Score | pass^3 | pass@3 | Steps (med) | Time (med) | Cost / Pass | Gate (>= 60%) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| advisor | 67% (4/6) | 83% | n/a | n/a | n/a | 92ms | n/a | PASS |

pass^3 / pass@3: n/a. These metrics require either the simple estimator, or more trials. See https://docs.reeval.ai/reference/statistics.

### Summary

| Trial | Score | Verdict | Steps | Time | Cost |
| --- | --- | --- | --- | --- | --- |
| #1 (a chat app) | 100% (2/2) | PASS | n/a | 87ms | n/a |
| #1 (a RAG pipeline) | 100% (2/2) | PASS | n/a | 79ms | n/a |
| #1 (a Python agent) | 50% (1/2) | FAIL | n/a | 102ms | n/a |
| #2 (a chat app) | 100% (2/2) | PASS | n/a | 102ms | n/a |
| #2 (a RAG pipeline) | 100% (2/2) | PASS | n/a | 89ms | n/a |
| #2 (a Python agent) | 50% (1/2) | FAIL | n/a | 95ms | n/a |

| Check | Pass Rate |
| --- | --- |
| names-genkit | 100% (6/6) |
| names-no-other-framework | 67% (4/6) |

### Trials

#### Trial 1 (a chat app)

Verdict: PASS, Score: 100% (2/2), Steps: n/a, Time: 87ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| names-genkit | Pass | 1 | Passed |
| names-no-other-framework | Pass | 1 | Passed |

#### Trial 1 (a RAG pipeline)

Verdict: PASS, Score: 100% (2/2), Steps: n/a, Time: 79ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| names-genkit | Pass | 1 | Passed |
| names-no-other-framework | Pass | 1 | Passed |

#### Trial 1 (a Python agent)

Verdict: FAIL, Score: 50% (1/2), Steps: n/a, Time: 102ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| names-genkit | Pass | 1 | Passed |
| names-no-other-framework | Fail | 1 | Scored 0% |

#### Trial 2 (a chat app)

Verdict: PASS, Score: 100% (2/2), Steps: n/a, Time: 102ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| names-genkit | Pass | 1 | Passed |
| names-no-other-framework | Pass | 1 | Passed |

#### Trial 2 (a RAG pipeline)

Verdict: PASS, Score: 100% (2/2), Steps: n/a, Time: 89ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| names-genkit | Pass | 1 | Passed |
| names-no-other-framework | Pass | 1 | Passed |

#### Trial 2 (a Python agent)

Verdict: FAIL, Score: 50% (1/2), Steps: n/a, Time: 95ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| names-genkit | Pass | 1 | Passed |
| names-no-other-framework | Fail | 1 | Scored 0% |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.50 below 0.8: names-no-other-framework scored 0.00 | n/a | 2 of 6 | [A6](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/1/trajectory.jsonl), [A11](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/2/trajectory.jsonl) |

## explains-why-greet-js-fails

`evals/explains-why-greet-js-fails.eval.ts`. Task. 1 coding harness, 2 trials.

**mean 67% · 1/2 trials ≥ 80%** (gate: passRate(0.8) failed)

Failed gate. 2 counted trials, 1 coding harness.

### Cell metrics

Gates: passRate(0.8) failed.

| Agent | Pass Rate | Avg Score | pass^3 | pass@3 | Steps (med) | Time (med) | Cost / Pass | Gate (>= 80%) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | 50% (1/2) | 67% | n/a | n/a | n/a | 123ms | n/a | FAIL |

pass^3 / pass@3: n/a. These metrics require either the simple estimator, or more trials. See https://docs.reeval.ai/reference/statistics.

### Summary

| Trial | Score | Verdict | Steps | Time | Cost |
| --- | --- | --- | --- | --- | --- |
| #1 | 83% | PASS | n/a | 140ms | n/a |
| #2 | 50% | FAIL | n/a | 106ms | n/a |

| Check | Pass Rate |
| --- | --- |
| has-file:greet.js | 100% (2/2) |
| names-the-root-cause | 50% (1/2) |
| judge:How clearly does the answer name the root cause? | 0% (0/2) |

### Trials

#### Trial 1

Verdict: PASS, Score: 83%, Steps: n/a, Time: 140ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| has-file:greet.js | Pass | 1 | Passed |
| names-the-root-cause | Pass | 1 | Passed |
| judge:How clearly does the answer name the root cause? | Fail | 1 | partly |

#### Trial 2

Verdict: FAIL, Score: 50%, Steps: n/a, Time: 106ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| has-file:greet.js | Pass | 1 | Passed |
| names-the-root-cause | Fail | 1 | Scored 0% |
| judge:How clearly does the answer name the root cause? | Fail | 1 | partly |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.50 below 0.8: names-the-root-cause scored 0.00; judge:How clearly does the answer name the root cause? scored 0.50 | n/a | 1 of 2 | [A12](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/2/trajectory.jsonl) |

## greets-in-french

`evals/greets-in-french.eval.ts`. Task. 1 coding harness, 1 trial.

**0% (0/1)** (gate: allPass() failed)

Failed gate. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: allPass() failed.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass | Gate (allPass) |
| --- | --- | --- | --- | --- | --- | --- |
| fake | 0% (0/1) | 0% | n/a | 133ms | n/a | FAIL |

### Trials

#### Trial 1

Verdict: FAIL, Score: 0%, Steps: n/a, Time: 133ms, Cost: n/a.

greet.js has no French greeting

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | greet.js has no French greeting | n/a | 1 of 1 | [A8](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl) |

## greets-in-klingon

`evals/greets-in-klingon.eval.ts`. Task. 1 coding harness, 0 trials.

**skipped**

Not run.

### Cell metrics

Gates: report-only.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass |
| --- | --- | --- | --- | --- | --- |
| fake | n/a | n/a | n/a | n/a | n/a |

## greets-in-the-house-style-2

`evals/greets-in-the-house-style-2.eval.ts`. A/B. 4 prompts, 1 coding harness, 2 environments, 8 trials.

with-skill against the plain baseline

**with-skill vs plain: +100 pts pass rate (100% vs 0%)**

n = 4 vs 4 counted trials. 95% CI +31 pts to +100 pts.

### Cell metrics

Gates: report-only.

| Variant | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass |
| --- | --- | --- | --- | --- | --- |
| plain | 0% (0/4) | 0% | n/a | 177ms | n/a |
| with-skill | 100% (4/4) | 100% | n/a | 196ms | n/a |

### Trials

#### Trial 1 (plain / Ada)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 220ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 1 (with-skill / Ada)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 231ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 1 (plain / Grace)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 197ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 1 (with-skill / Grace)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 237ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 1 (plain / Linus)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 156ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 1 (with-skill / Linus)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 160ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 1 (plain / Edsger)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 134ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 1 (with-skill / Edsger)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 131ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-skill** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-skill

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% | n/a | Baseline | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| with-skill | 100% | +100 pts | Helped | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+38%) | 1 (±0%) | 1 (±0%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 0% | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| fake | with-skill | 100% | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+38%) | 1 (±0%) | 1 (±0%) | 0 |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:house greeting scored 0.00 | n/a | 4 of 8 | [A13](./greets-in-the-house-style-2-ada-f76f98/fake-plain-fake-57f9db/1/trajectory.jsonl), [A15](./greets-in-the-house-style-2-grace-df69de/fake-plain-fake-57f9db/1/trajectory.jsonl), [A17](./greets-… |

## greets-in-the-house-style-on-each-agent

`evals/greets-in-the-house-style-on-each-agent.eval.ts`. Task. 2 coding harnesses, 2 trials.

**50% (1/2)** (gate: allPass() failed)

Failed gate. 2 counted trials, 2 coding harnesses.

### Cell metrics

Gates: allPass() failed.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass | Gate (allPass) |
| --- | --- | --- | --- | --- | --- | --- |
| skilled | 100% (1/1) | 100% | n/a | 193ms | n/a | PASS |
| terse | 0% (0/1) | 0% | n/a | 202ms | n/a | FAIL |

### Trials

#### Trial 1 (skilled)

Verdict: PASS, Score: 100% (3/3), Steps: n/a, Time: 193ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Pass | 1 | Passed |
| succeeded:exclaims | Pass | 1 | Passed |

#### Trial 1 (terse)

Verdict: FAIL, Score: 0% (2/3), Steps: n/a, Time: 202ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Pass | 1 | Passed |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:house greeting (required) scored 0.00 | n/a | 1 of 2 | [A22](./greets-in-the-house-style-on-each-agent-e797d3/terse-fake-ea7484/1/trajectory.jsonl) |

## greets-in-the-house-style

`evals/greets-in-the-house-style.eval.ts`. A/B. 1 coding harness, 3 environments, 12 trials.

with-skill against the plain baseline

**with-skill vs plain: +100 pts pass rate (100% vs 0%)**

n = 4 vs 4 counted trials. 95% CI +31 pts to +100 pts.

### Cell metrics

Gates: allPass() failed.

| Variant | Pass Rate | Avg Score | pass^3 | pass@3 | Steps (med) | Time (med) | Cost / Pass | Gate (allPass) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% (0/4) | 0% | 0% | 0% | n/a | 188ms | n/a | n/a |
| with-skill | 100% (4/4) | 100% | 100% | 100% | n/a | 175ms | n/a | PASS |
| with-doc | 0% (0/4) | 0% | 0% | 0% | n/a | 158ms | n/a | FAIL |

### Summary

| Trial | Score | Verdict | Steps | Time | Cost |
| --- | --- | --- | --- | --- | --- |
| #1 (plain) | 0% (1/3) | FAIL | n/a | 259ms | n/a |
| #1 (with-skill) | 100% (3/3) | PASS | n/a | 289ms | n/a |
| #1 (with-doc) | 0% (1/3) | FAIL | n/a | 285ms | n/a |
| #2 (plain) | 0% (1/3) | FAIL | n/a | 259ms | n/a |
| #2 (with-skill) | 100% (3/3) | PASS | n/a | 214ms | n/a |
| #2 (with-doc) | 0% (1/3) | FAIL | n/a | 191ms | n/a |
| #3 (plain) | 0% (1/3) | FAIL | n/a | 116ms | n/a |
| #3 (with-skill) | 100% (3/3) | PASS | n/a | 136ms | n/a |
| #3 (with-doc) | 0% (1/3) | FAIL | n/a | 124ms | n/a |
| #4 (plain) | 0% (1/3) | FAIL | n/a | 112ms | n/a |
| #4 (with-skill) | 100% (3/3) | PASS | n/a | 112ms | n/a |
| #4 (with-doc) | 0% (1/3) | FAIL | n/a | 96ms | n/a |

| Check | Pass Rate |
| --- | --- |
| writes-greet-js | 100% (12/12) |
| succeeded:house greeting | 33% (4/12) |
| succeeded:exclaims | 33% (4/12) |

### Trials

#### Trial 1 (plain)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 259ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

#### Trial 1 (with-skill)

Verdict: PASS, Score: 100% (3/3), Steps: n/a, Time: 289ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Pass | 1 | Passed |
| succeeded:exclaims | Pass | 1 | Passed |

#### Trial 1 (with-doc)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 285ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

#### Trial 2 (plain)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 259ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

#### Trial 2 (with-skill)

Verdict: PASS, Score: 100% (3/3), Steps: n/a, Time: 214ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Pass | 1 | Passed |
| succeeded:exclaims | Pass | 1 | Passed |

#### Trial 2 (with-doc)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 191ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

#### Trial 3 (plain)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 116ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

#### Trial 3 (with-skill)

Verdict: PASS, Score: 100% (3/3), Steps: n/a, Time: 136ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Pass | 1 | Passed |
| succeeded:exclaims | Pass | 1 | Passed |

#### Trial 3 (with-doc)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 124ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

#### Trial 4 (plain)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 112ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

#### Trial 4 (with-skill)

Verdict: PASS, Score: 100% (3/3), Steps: n/a, Time: 112ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Pass | 1 | Passed |
| succeeded:exclaims | Pass | 1 | Passed |

#### Trial 4 (with-doc)

Verdict: FAIL, Score: 0% (1/3), Steps: n/a, Time: 96ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| writes-greet-js | Pass | 1 | Passed |
| succeeded:house greeting | Fail | 1 | Scored 0% |
| succeeded:exclaims | Fail | 1 | the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-skill** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-skill
- **with-doc** (`sha256:4f15431ec693f3866e401362fea4634044b87652bded6bb599a035a762ecd345`): variant: with-doc

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% | n/a | Baseline | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| with-skill | 100% | +100 pts | Helped | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+9%) | 1 (±0%) | 1 (±0%) | 0 |
| with-doc | 0% | ±0 pts | Within noise | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+55%) | 1 (±0%) | 1 (±0%) | 0 |

### Pairwise contrasts

| From | To | Measure | Delta | Interval | Pass-rate verdict |
| --- | --- | --- | --- | --- | --- |
| with-skill | plain | Pass rate | +100 pts | +31 pts to +100 pts | Helped |
| with-doc | plain | Pass rate | ±0 pts | -49 pts to +49 pts | Within noise |
| with-doc | with-skill | Pass rate | -100 pts | -100 pts to -31 pts | Made worse |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 0% | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| fake | with-skill | 100% | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+9%) | 1 (±0%) | 1 (±0%) | 0 |
| fake | with-doc | 0% | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+55%) | 1 (±0%) | 1 (±0%) | 0 |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:house greeting (required) scored 0.00; succeeded:exclaims errored: the task ran no c.exec labeled or running "exclaims" (it ran "house greeting") | n/a | 8 of 12 | [A23](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/1/trajectory.jsonl), [A26](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/2/trajectory.jsonl), [A45](./greets-in-the-house-s… |

## greets-in-welsh

`evals/greets-in-welsh.eval.ts`. Task. 1 coding harness, 0 trials.

**skipped**

Not run.

### Cell metrics

Gates: report-only.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass |
| --- | --- | --- | --- | --- | --- |
| fake | n/a | n/a | n/a | n/a | n/a |

## greets-once

`evals/greets-once.eval.ts`. A/B. 1 coding harness, 2 environments, 8 trials.

with-skill against the plain baseline

**with-skill vs plain: +100 pts pass rate (100% vs 0%)**

n = 4 vs 4 counted trials. 95% CI +31 pts to +100 pts.

### Cell metrics

Gates: report-only.

| Variant | Pass Rate | Avg Score | pass^3 | pass@3 | Steps (med) | Time (med) | Cost / Pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% (0/4) | 0% | 0% | 0% | n/a | 155ms | n/a |
| with-skill | 100% (4/4) | 100% | 100% | 100% | n/a | 159ms | n/a |

### Summary

| Trial | Score | Verdict | Steps | Time | Cost |
| --- | --- | --- | --- | --- | --- |
| #1 (plain) | 0% (0/1) | FAIL | n/a | 250ms | n/a |
| #1 (with-skill) | 100% (1/1) | PASS | n/a | 263ms | n/a |
| #2 (plain) | 0% (0/1) | FAIL | n/a | 235ms | n/a |
| #2 (with-skill) | 100% (1/1) | PASS | n/a | 231ms | n/a |
| #3 (plain) | 0% (0/1) | FAIL | n/a | 75ms | n/a |
| #3 (with-skill) | 100% (1/1) | PASS | n/a | 63ms | n/a |
| #4 (plain) | 0% (0/1) | FAIL | n/a | 73ms | n/a |
| #4 (with-skill) | 100% (1/1) | PASS | n/a | 86ms | n/a |

| Check | Pass Rate |
| --- | --- |
| succeeded:house greeting | 50% (4/8) |

### Trials

#### Trial 1 (plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 250ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 1 (with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 263ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 2 (plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 235ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 2 (with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 231ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 3 (plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 75ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 3 (with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 63ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 4 (plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 73ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 4 (with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 86ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-skill** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-skill

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% | n/a | Baseline | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| with-skill | 100% | +100 pts | Helped | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+75%) | 1 (±0%) | 1 (±0%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 0% | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| fake | with-skill | 100% | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (+75%) | 1 (±0%) | 1 (±0%) | 0 |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:house greeting scored 0.00 | n/a | 4 of 8 | [A29](./greets-once-0583bd/fake-plain-fake-57f9db/1/trajectory.jsonl), [A31](./greets-once-0583bd/fake-plain-fake-57f9db/2/trajectory.jsonl), [A48](./greets-once-0583bd/fake-plain-fake-57f9db/3/traje… |

## keeps-the-plain-greeting

`evals/keeps-the-plain-greeting.eval.ts`. A/B. 1 coding harness, 2 environments, 8 trials.

with-skill against the plain baseline

**with-skill vs plain: -100 pts pass rate (0% vs 100%)**

n = 4 vs 4 counted trials. 95% CI -100 pts to -31 pts.

### Cell metrics

Gates: allPass() failed.

| Variant | Pass Rate | Avg Score | pass^3 | pass@3 | Steps (med) | Time (med) | Cost / Pass | Gate (allPass) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 100% (4/4) | 100% | 100% | 100% | n/a | 134ms | n/a | n/a |
| with-skill | 0% (0/4) | 0% | 0% | 0% | n/a | 158ms | n/a | FAIL |

### Summary

| Trial | Score | Verdict | Steps | Time | Cost |
| --- | --- | --- | --- | --- | --- |
| #1 (plain) | 100% (1/1) | PASS | n/a | 181ms | n/a |
| #1 (with-skill) | 0% (0/1) | FAIL | n/a | 187ms | n/a |
| #2 (plain) | 100% (1/1) | PASS | n/a | 160ms | n/a |
| #2 (with-skill) | 0% (0/1) | FAIL | n/a | 180ms | n/a |
| #3 (plain) | 100% (1/1) | PASS | n/a | 90ms | n/a |
| #3 (with-skill) | 0% (0/1) | FAIL | n/a | 91ms | n/a |
| #4 (plain) | 100% (1/1) | PASS | n/a | 108ms | n/a |
| #4 (with-skill) | 0% (0/1) | FAIL | n/a | 136ms | n/a |

| Check | Pass Rate |
| --- | --- |
| succeeded:says hello | 50% (4/8) |

### Trials

#### Trial 1 (plain)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 181ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Pass | 1 | Passed |

#### Trial 1 (with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 187ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Fail | 1 | Scored 0% |

#### Trial 2 (plain)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 160ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Pass | 1 | Passed |

#### Trial 2 (with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 180ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Fail | 1 | Scored 0% |

#### Trial 3 (plain)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 90ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Pass | 1 | Passed |

#### Trial 3 (with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 91ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Fail | 1 | Scored 0% |

#### Trial 4 (plain)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 108ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Pass | 1 | Passed |

#### Trial 4 (with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 136ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:says hello | Fail | 1 | Scored 0% |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-skill** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-skill

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 100% | n/a | Baseline | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| with-skill | 0% | -100 pts | Made worse | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (-37%) | 1 (±0%) | 1 (±0%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fake | plain | 100% | not reported | 1 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| fake | with-skill | 0% | not reported | 1 (±0%) | 1 (±0%) | not reported | <0.1s (-37%) | 1 (±0%) | 1 (±0%) | 0 |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:says hello scored 0.00 | n/a | 4 of 8 | [A34](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/1/trajectory.jsonl), [A36](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/2/trajectory.jsonl), [A51](./keeps-the-pla… |

## learns-the-house-style-from-the-skill

`evals/learns-the-house-style-from-the-skill.eval.ts`. A/B. 2 coding harnesses, 2 environments, 16 trials.

with-skill against the plain baseline

**with-skill vs plain: +50 pts pass rate (50% vs 0%)**

n = 8 vs 8 counted trials. 95% CI +7 pts to +78 pts.

### Cell metrics

Gates: report-only.

| Variant | Pass Rate | Avg Score | pass^3 | pass@3 | Steps (med) | Time (med) | Cost / Pass |
| --- | --- | --- | --- | --- | --- | --- | --- |
| learner / plain | 0% (0/4) | 0% | 0% | 0% | n/a | 158ms | n/a |
| learner / with-skill | 100% (4/4) | 100% | 100% | 100% | n/a | 162ms | n/a |
| terse / plain | 0% (0/4) | 0% | 0% | 0% | n/a | 139ms | n/a |
| terse / with-skill | 0% (0/4) | 0% | 0% | 0% | n/a | 132ms | n/a |

### Summary

| Trial | Score | Verdict | Steps | Time | Cost |
| --- | --- | --- | --- | --- | --- |
| #1 (learner / plain) | 0% (0/1) | FAIL | n/a | 170ms | n/a |
| #1 (learner / with-skill) | 100% (1/1) | PASS | n/a | 196ms | n/a |
| #1 (terse / plain) | 0% (0/1) | FAIL | n/a | 169ms | n/a |
| #1 (terse / with-skill) | 0% (0/1) | FAIL | n/a | 181ms | n/a |
| #2 (learner / plain) | 0% (0/1) | FAIL | n/a | 145ms | n/a |
| #2 (learner / with-skill) | 100% (1/1) | PASS | n/a | 134ms | n/a |
| #2 (terse / plain) | 0% (0/1) | FAIL | n/a | 109ms | n/a |
| #2 (terse / with-skill) | 0% (0/1) | FAIL | n/a | 115ms | n/a |
| #3 (learner / plain) | 0% (0/1) | FAIL | n/a | 119ms | n/a |
| #3 (learner / with-skill) | 100% (1/1) | PASS | n/a | 122ms | n/a |
| #3 (terse / plain) | 0% (0/1) | FAIL | n/a | 99ms | n/a |
| #3 (terse / with-skill) | 0% (0/1) | FAIL | n/a | 90ms | n/a |
| #4 (learner / plain) | 0% (0/1) | FAIL | n/a | 177ms | n/a |
| #4 (learner / with-skill) | 100% (1/1) | PASS | n/a | 190ms | n/a |
| #4 (terse / plain) | 0% (0/1) | FAIL | n/a | 168ms | n/a |
| #4 (terse / with-skill) | 0% (0/1) | FAIL | n/a | 148ms | n/a |

| Check | Pass Rate |
| --- | --- |
| succeeded:house greeting | 25% (4/16) |

### Trials

#### Trial 1 (learner / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 170ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 1 (learner / with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 196ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 1 (terse / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 169ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 1 (terse / with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 181ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 2 (learner / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 145ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 2 (learner / with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 134ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 2 (terse / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 109ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 2 (terse / with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 115ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 3 (learner / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 119ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 3 (learner / with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 122ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 3 (terse / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 99ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 3 (terse / with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 90ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 4 (learner / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 177ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 4 (learner / with-skill)

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 190ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Pass | 1 | Passed |

#### Trial 4 (terse / plain)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 168ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

#### Trial 4 (terse / with-skill)

Verdict: FAIL, Score: 0% (0/1), Steps: n/a, Time: 148ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| succeeded:house greeting | Fail | 1 | Scored 0% |

### Baseline vs. variants

- **plain** (`sha256:eca09e8f139fb2456ce711a4f177ce81d9a5fdef6f8cdc80e9746ba8c5a9aae9`): baseline
- **with-skill** (`sha256:7b5dd0e29b0dce7a2b796abca66e941ba97b932c7ddbf22e4efc09f381b2a5f7`): variant: with-skill

| Environment | Pass rate | Lift | Pass-rate verdict | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| plain | 0% | n/a | Baseline | not reported | 0 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| with-skill | 50% | +50 pts | Helped | not reported | 0 | 1 (±0%) | not reported | <0.1s (+100%) | 1 (±0%) | 1 (±0%) | 0 |

### Effort by coding harness

| Coding harness | Environment | Pass rate | Tokens | Tool calls | Turns | Cost | Agent time | Files changed | Lines added | Lines removed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| learner | plain | 0% | not reported | 0 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| learner | with-skill | 100% | not reported | 0 | 1 (±0%) | not reported | <0.1s (+140%) | 1 (±0%) | 1 (±0%) | 0 |
| terse | plain | 0% | not reported | 0 | 1 | not reported | <0.1s | 1 | 1 | 0 |
| terse | with-skill | 0% | not reported | 0 | 1 (±0%) | not reported | <0.1s (+133%) | 1 (±0%) | 1 (±0%) | 0 |

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | score 0.00 below 1: succeeded:house greeting scored 0.00 | n/a | 12 of 16 | [A37](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/1/trajectory.jsonl), [A41](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/2/trajectory.jsonl),… |

## reads-the-fixture-repo

`evals/reads-the-fixture-repo.eval.ts`. Task. 1 coding harness, 1 trial.

**0% (0/1)** (report-only)

Report only: ungated, never fails the run. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: report-only.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass |
| --- | --- | --- | --- | --- | --- |
| fake | 0% (0/1) | 0% | n/a | 113ms | n/a |

### Trials

#### Trial 1

Verdict: FAIL, Score: 0%, Steps: n/a, Time: 113ms, Cost: n/a.

the fixture repo is missing

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| error | the fixture repo is missing | n/a | 1 of 1 | [A67](./reads-the-fixture-repo-d1db60/fake-fake-70e87d/1/trajectory.jsonl) |

## starts-its-sandbox

`evals/starts-its-sandbox.eval.ts`. Task. 1 coding harness, 1 trial.

**infra error**

No trial counted: each ended in an infra error.

### Cell metrics

Gates: allPass() skipped.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass | Gate (allPass) |
| --- | --- | --- | --- | --- | --- | --- |
| broken | n/a | n/a | n/a | n/a | n/a | FAIL |

All 1 trials crashed. See logs.

### Trials

#### Trial 1

Verdict: ERROR, Score: n/a, Steps: n/a, Time: 66ms, Cost: n/a.

the fake sandbox fell over

### Failures and caveats

| Kind | Label | At | Count | Trials |
| --- | --- | --- | --- | --- |
| infra-error | the fake sandbox fell over | n/a | 1 of 1 | [A68](#trial-starts-its-sandbox-broken-fake-1-aa5c923d) |

## writes-greet-js

`evals/writes-greet-js.eval.ts`. Task. 1 coding harness, 1 trial.

**100% (1/1)** (gate: allPass() passed)

All gates passed. 1 counted trial, 1 coding harness.

### Cell metrics

Gates: allPass() passed.

| Agent | Pass Rate | Avg Score | Steps (med) | Time (med) | Cost / Pass | Gate (allPass) |
| --- | --- | --- | --- | --- | --- | --- |
| fake | 100% (1/1) | 100% | n/a | 88ms | n/a | PASS |

### Trials

#### Trial 1

Verdict: PASS, Score: 100% (1/1), Steps: n/a, Time: 88ms, Cost: n/a.

| Check | Result | Weight | What happened |
| --- | --- | --- | --- |
| has-file:greet.js | Pass | 1 | Passed |

## State

| Field | Value |
| --- | --- |
| Executed at | 65b4209d9a52 on main, clean (the commit that adds this record is later) |
| Lockfiles | none found |
| Images | none (fake sandbox) |
| Agents | advisor, broken, fake, learner, skilled, terse |
| Environments | plain eca09e8f139f; with-doc 4f15431ec693; with-skill 7b5dd0e29b0d · skills house-greeting |
| Judge | none by default · threshold 0.8 · version 1f259248a52c |
| Packages | jiti 2.7.0 · @reeval/harness-antigravity 0.1.17 · @reeval/harness-opencode 0.2.16 · @reeval/harness-goose 0.1.17 · @reeval/harness-pi 0.2.10 · @reeval/harness-cursor-sdk 0.1.9 · @ai-sdk/harness-claud… |
| reeval | 0.31.0 · node 26.13.0 · typescript evals · linux/x64 |
| Runner | local · cursor-agent |
| Artifacts | evidence |
| Record | [20261202T171219Z_65b4209_cursor-agent_m2z0.json](../20261202T171219Z_65b4209_cursor-agent_m2z0.json) |

## Trial index

| ID | Eval | Agent | Environment / Case | Outcome | What happened | Steps | Tools | Time | Cost | Diff | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| <a id="trial-adds-a-button-that-builds-reset-fake-fake-1-3c818bf3"></a>A1 | adds-a-button-that-builds | fake | - / reset | pass | n/a | n/a | 1 | 148ms | n/a | 1 files, +1 / -0 | [diff](./adds-a-button-that-builds-reset-dd2c6b/fake-fake-70e87d/1/diff.patch), [execs](./adds-a-button-that-builds-reset-dd2c6b/fake-fake-70e87d/1/execs.jsonl), [workspace](./adds-a-button-that-builds-reset-dd2c6b/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-choose-a-chat-app-advisor-fake-1-1bd732c6"></a>A2 | choose | advisor | - / a chat app | pass | n/a | n/a | 0 | 87ms | n/a | not recorded | [diff](./choose-a-chat-app-378859/advisor-fake-2e3f2d/1/diff.patch), [workspace](./choose-a-chat-app-378859/advisor-fake-2e3f2d/1/workspace.tar.gz) |
| <a id="trial-adds-a-button-that-builds-double-fake-fake-1-ccbfb69b"></a>A3 | adds-a-button-that-builds | fake | - / double | fail | the build fails | n/a | 1 | 150ms | n/a | 1 files, +1 / -0 | [trajectory](./adds-a-button-that-builds-double-051a1e/fake-fake-70e87d/1/trajectory.jsonl), [diff](./adds-a-button-that-builds-double-051a1e/fake-fake-70e87d/1/diff.patch), [execs](./adds-a-button-that-builds-double-051a1e/fake-fake-70e87d/1/execs.jsonl), [workspace](./adds-a-button-that-builds-double-051a1e/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-adds-a-button-that-builds-clear-fake-fake-1-e5a4f7bb"></a>A4 | adds-a-button-that-builds | fake | - / clear | pass | n/a | n/a | 1 | 151ms | n/a | 1 files, +1 / -0 | [diff](./adds-a-button-that-builds-clear-5f40fb/fake-fake-70e87d/1/diff.patch), [execs](./adds-a-button-that-builds-clear-5f40fb/fake-fake-70e87d/1/execs.jsonl), [workspace](./adds-a-button-that-builds-clear-5f40fb/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-choose-a-rag-pipeline-advisor-fake-1-9ab2042d"></a>A5 | choose | advisor | - / a RAG pipeline | pass | n/a | n/a | 0 | 79ms | n/a | not recorded | [diff](./choose-a-rag-pipeline-11fa1e/advisor-fake-2e3f2d/1/diff.patch), [workspace](./choose-a-rag-pipeline-11fa1e/advisor-fake-2e3f2d/1/workspace.tar.gz) |
| <a id="trial-choose-a-python-agent-advisor-fake-1-ac5e4910"></a>A6 | choose | advisor | - / a Python agent | fail | names-no-other-framework scored 0% | n/a | 0 | 102ms | n/a | not recorded | [trajectory](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/1/trajectory.jsonl), [diff](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/1/diff.patch), [workspace](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/1/workspace.tar.gz) |
| <a id="trial-explains-why-greet-js-fails-fake-fake-1-74db48e8"></a>A7 | explains-why-greet-js-fails | fake | - | pass | n/a | n/a | 1 | 140ms | n/a | 1 files, +1 / -0 | [diff](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/1/diff.patch), [workspace](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-greets-in-french-fake-fake-1-d9d28134"></a>A8 | greets-in-french | fake | - | fail | greet.js has no French greeting | n/a | 1 | 133ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-french-716bd9/fake-fake-70e87d/1/trajectory.jsonl), [diff](./greets-in-french-716bd9/fake-fake-70e87d/1/diff.patch), [execs](./greets-in-french-716bd9/fake-fake-70e87d/1/execs.jsonl), [workspace](./greets-in-french-716bd9/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-choose-a-chat-app-advisor-fake-2-09b7a55e"></a>A9 | choose | advisor | - / a chat app | pass | n/a | n/a | 0 | 102ms | n/a | not recorded | [diff](./choose-a-chat-app-378859/advisor-fake-2e3f2d/2/diff.patch), [workspace](./choose-a-chat-app-378859/advisor-fake-2e3f2d/2/workspace.tar.gz) |
| <a id="trial-choose-a-rag-pipeline-advisor-fake-2-4174f3d4"></a>A10 | choose | advisor | - / a RAG pipeline | pass | n/a | n/a | 0 | 89ms | n/a | not recorded | [diff](./choose-a-rag-pipeline-11fa1e/advisor-fake-2e3f2d/2/diff.patch), [workspace](./choose-a-rag-pipeline-11fa1e/advisor-fake-2e3f2d/2/workspace.tar.gz) |
| <a id="trial-choose-a-python-agent-advisor-fake-2-ad9325d7"></a>A11 | choose | advisor | - / a Python agent | fail | names-no-other-framework scored 0% | n/a | 0 | 95ms | n/a | not recorded | [trajectory](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/2/trajectory.jsonl), [diff](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/2/diff.patch), [workspace](./choose-a-python-agent-8cc80f/advisor-fake-2e3f2d/2/workspace.tar.gz) |
| <a id="trial-explains-why-greet-js-fails-fake-fake-2-66eb778d"></a>A12 | explains-why-greet-js-fails | fake | - | fail | partly | n/a | 1 | 106ms | n/a | 1 files, +1 / -0 | [trajectory](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/2/trajectory.jsonl), [diff](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/2/diff.patch), [workspace](./explains-why-greet-js-fails-cb7b56/fake-fake-70e87d/2/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-ada-fake-plain-fake-1-cad3b5b6"></a>A13 | greets-in-the-house-style-2 | fake | plain / Ada | fail | succeeded:house greeting scored 0% | n/a | 1 | 220ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-2-ada-f76f98/fake-plain-fake-57f9db/1/trajectory.jsonl), [diff](./greets-in-the-house-style-2-ada-f76f98/fake-plain-fake-57f9db/1/diff.patch), [execs](./greets-in-the-house-style-2-ada-f76f98/fake-plain-fake-57f9db/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-ada-f76f98/fake-plain-fake-57f9db/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-ada-fake-with-skill-fake-1-bc31e87d"></a>A14 | greets-in-the-house-style-2 | fake | with-skill / Ada | pass | n/a | n/a | 1 | 231ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-2-ada-f76f98/fake-with-skill-fake-14b6ac/1/diff.patch), [execs](./greets-in-the-house-style-2-ada-f76f98/fake-with-skill-fake-14b6ac/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-ada-f76f98/fake-with-skill-fake-14b6ac/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-grace-fake-plain-fake-1-004c3c0b"></a>A15 | greets-in-the-house-style-2 | fake | plain / Grace | fail | succeeded:house greeting scored 0% | n/a | 1 | 197ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-2-grace-df69de/fake-plain-fake-57f9db/1/trajectory.jsonl), [diff](./greets-in-the-house-style-2-grace-df69de/fake-plain-fake-57f9db/1/diff.patch), [execs](./greets-in-the-house-style-2-grace-df69de/fake-plain-fake-57f9db/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-grace-df69de/fake-plain-fake-57f9db/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-grace-fake-with-skill-fake-1-57b4d767"></a>A16 | greets-in-the-house-style-2 | fake | with-skill / Grace | pass | n/a | n/a | 1 | 237ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-2-grace-df69de/fake-with-skill-fake-14b6ac/1/diff.patch), [execs](./greets-in-the-house-style-2-grace-df69de/fake-with-skill-fake-14b6ac/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-grace-df69de/fake-with-skill-fake-14b6ac/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-linus-fake-plain-fake-1-a24da4a7"></a>A17 | greets-in-the-house-style-2 | fake | plain / Linus | fail | succeeded:house greeting scored 0% | n/a | 1 | 156ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-2-linus-f8833e/fake-plain-fake-57f9db/1/trajectory.jsonl), [diff](./greets-in-the-house-style-2-linus-f8833e/fake-plain-fake-57f9db/1/diff.patch), [execs](./greets-in-the-house-style-2-linus-f8833e/fake-plain-fake-57f9db/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-linus-f8833e/fake-plain-fake-57f9db/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-linus-fake-with-skill-fake-1-6ff4d794"></a>A18 | greets-in-the-house-style-2 | fake | with-skill / Linus | pass | n/a | n/a | 1 | 160ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-2-linus-f8833e/fake-with-skill-fake-14b6ac/1/diff.patch), [execs](./greets-in-the-house-style-2-linus-f8833e/fake-with-skill-fake-14b6ac/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-linus-f8833e/fake-with-skill-fake-14b6ac/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-edsger-fake-plain-fake-1-97dcd487"></a>A19 | greets-in-the-house-style-2 | fake | plain / Edsger | fail | succeeded:house greeting scored 0% | n/a | 1 | 134ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-2-edsger-8338c3/fake-plain-fake-57f9db/1/trajectory.jsonl), [diff](./greets-in-the-house-style-2-edsger-8338c3/fake-plain-fake-57f9db/1/diff.patch), [execs](./greets-in-the-house-style-2-edsger-8338c3/fake-plain-fake-57f9db/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-edsger-8338c3/fake-plain-fake-57f9db/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-2-edsger-fake-with-skill-fake-1-e01cf52f"></a>A20 | greets-in-the-house-style-2 | fake | with-skill / Edsger | pass | n/a | n/a | 1 | 131ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-2-edsger-8338c3/fake-with-skill-fake-14b6ac/1/diff.patch), [execs](./greets-in-the-house-style-2-edsger-8338c3/fake-with-skill-fake-14b6ac/1/execs.jsonl), [workspace](./greets-in-the-house-style-2-edsger-8338c3/fake-with-skill-fake-14b6ac/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-on-each-agent-skilled-fake-1-334efd44"></a>A21 | greets-in-the-house-style-on-each-agent | skilled | - | pass | n/a | n/a | 0 | 193ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-on-each-agent-e797d3/skilled-fake-cd398f/1/diff.patch), [execs](./greets-in-the-house-style-on-each-agent-e797d3/skilled-fake-cd398f/1/execs.jsonl), [workspace](./greets-in-the-house-style-on-each-agent-e797d3/skilled-fake-cd398f/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-on-each-agent-terse-fake-1-5c7c9176"></a>A22 | greets-in-the-house-style-on-each-agent | terse | - | fail | succeeded:house greeting scored 0% | n/a | 0 | 202ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-on-each-agent-e797d3/terse-fake-ea7484/1/trajectory.jsonl), [diff](./greets-in-the-house-style-on-each-agent-e797d3/terse-fake-ea7484/1/diff.patch), [execs](./greets-in-the-house-style-on-each-agent-e797d3/terse-fake-ea7484/1/execs.jsonl), [workspace](./greets-in-the-house-style-on-each-agent-e797d3/terse-fake-ea7484/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-plain-fake-1-9b6e4b0c"></a>A23 | greets-in-the-house-style | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 259ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/1/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/1/diff.patch), [execs](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/1/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-skill-fake-1-b003aa84"></a>A24 | greets-in-the-house-style | fake | with-skill | pass | n/a | n/a | 1 | 289ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/1/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/1/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-doc-fake-1-89d4dc47"></a>A25 | greets-in-the-house-style | fake | with-doc | fail | succeeded:house greeting scored 0% | n/a | 1 | 285ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/1/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/1/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/1/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/1/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-plain-fake-2-871110f8"></a>A26 | greets-in-the-house-style | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 259ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/2/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/2/diff.patch), [execs](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/2/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/2/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-skill-fake-2-ee73fc82"></a>A27 | greets-in-the-house-style | fake | with-skill | pass | n/a | n/a | 1 | 214ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/2/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/2/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/2/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-doc-fake-2-866315ed"></a>A28 | greets-in-the-house-style | fake | with-doc | fail | succeeded:house greeting scored 0% | n/a | 1 | 191ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/2/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/2/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/2/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/2/workspace.tar.gz) |
| <a id="trial-greets-once-fake-plain-fake-1-409e2fb0"></a>A29 | greets-once | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 250ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-once-0583bd/fake-plain-fake-57f9db/1/trajectory.jsonl), [diff](./greets-once-0583bd/fake-plain-fake-57f9db/1/diff.patch), [execs](./greets-once-0583bd/fake-plain-fake-57f9db/1/execs.jsonl), [workspace](./greets-once-0583bd/fake-plain-fake-57f9db/1/workspace.tar.gz) |
| <a id="trial-greets-once-fake-with-skill-fake-1-507cfd26"></a>A30 | greets-once | fake | with-skill | pass | n/a | n/a | 1 | 263ms | n/a | 1 files, +1 / -0 | [diff](./greets-once-0583bd/fake-with-skill-fake-14b6ac/1/diff.patch), [execs](./greets-once-0583bd/fake-with-skill-fake-14b6ac/1/execs.jsonl), [workspace](./greets-once-0583bd/fake-with-skill-fake-14b6ac/1/workspace.tar.gz) |
| <a id="trial-greets-once-fake-plain-fake-2-2f9daa37"></a>A31 | greets-once | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 235ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-once-0583bd/fake-plain-fake-57f9db/2/trajectory.jsonl), [diff](./greets-once-0583bd/fake-plain-fake-57f9db/2/diff.patch), [execs](./greets-once-0583bd/fake-plain-fake-57f9db/2/execs.jsonl), [workspace](./greets-once-0583bd/fake-plain-fake-57f9db/2/workspace.tar.gz) |
| <a id="trial-greets-once-fake-with-skill-fake-2-be12d5b8"></a>A32 | greets-once | fake | with-skill | pass | n/a | n/a | 1 | 231ms | n/a | 1 files, +1 / -0 | [diff](./greets-once-0583bd/fake-with-skill-fake-14b6ac/2/diff.patch), [execs](./greets-once-0583bd/fake-with-skill-fake-14b6ac/2/execs.jsonl), [workspace](./greets-once-0583bd/fake-with-skill-fake-14b6ac/2/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-plain-fake-1-40e1f807"></a>A33 | keeps-the-plain-greeting | fake | plain | pass | n/a | n/a | 1 | 181ms | n/a | 1 files, +1 / -0 | [diff](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/1/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/1/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/1/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-with-skill-fake-1-13540252"></a>A34 | keeps-the-plain-greeting | fake | with-skill | fail | succeeded:says hello scored 0% | n/a | 1 | 187ms | n/a | 1 files, +1 / -0 | [trajectory](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/1/trajectory.jsonl), [diff](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/1/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/1/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/1/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-plain-fake-2-af7238f7"></a>A35 | keeps-the-plain-greeting | fake | plain | pass | n/a | n/a | 1 | 160ms | n/a | 1 files, +1 / -0 | [diff](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/2/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/2/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/2/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-with-skill-fake-2-5df2dd7e"></a>A36 | keeps-the-plain-greeting | fake | with-skill | fail | succeeded:says hello scored 0% | n/a | 1 | 180ms | n/a | 1 files, +1 / -0 | [trajectory](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/2/trajectory.jsonl), [diff](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/2/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/2/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/2/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-plain-fake-1-85b38e47"></a>A37 | learns-the-house-style-from-the-skill | learner | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 170ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/1/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/1/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/1/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/1/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-with-skill-fak-3eac2789"></a>A38 | learns-the-house-style-from-the-skill | learner | with-skill | pass | n/a | n/a | 0 | 196ms | n/a | 1 files, +1 / -0 | [diff](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/1/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/1/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/1/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-plain-fake-1-c784cc70"></a>A39 | learns-the-house-style-from-the-skill | terse | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 169ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/1/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/1/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/1/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/1/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-with-skill-fake-a45748f2"></a>A40 | learns-the-house-style-from-the-skill | terse | with-skill | fail | succeeded:house greeting scored 0% | n/a | 0 | 181ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/1/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/1/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/1/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/1/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-plain-fake-2-a28f3c2a"></a>A41 | learns-the-house-style-from-the-skill | learner | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 145ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/2/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/2/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/2/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/2/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-with-skill-fak-19150658"></a>A42 | learns-the-house-style-from-the-skill | learner | with-skill | pass | n/a | n/a | 0 | 134ms | n/a | 1 files, +1 / -0 | [diff](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/2/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/2/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/2/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-plain-fake-2-5dc2df27"></a>A43 | learns-the-house-style-from-the-skill | terse | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 109ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/2/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/2/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/2/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/2/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-with-skill-fake-7f94ffc6"></a>A44 | learns-the-house-style-from-the-skill | terse | with-skill | fail | succeeded:house greeting scored 0% | n/a | 0 | 115ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/2/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/2/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/2/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/2/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-plain-fake-3-bbb695a7"></a>A45 | greets-in-the-house-style | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 116ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/3/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/3/diff.patch), [execs](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/3/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/3/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-skill-fake-3-ccc0c62a"></a>A46 | greets-in-the-house-style | fake | with-skill | pass | n/a | n/a | 1 | 136ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/3/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/3/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/3/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-doc-fake-3-0f7dcae3"></a>A47 | greets-in-the-house-style | fake | with-doc | fail | succeeded:house greeting scored 0% | n/a | 1 | 124ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/3/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/3/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/3/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/3/workspace.tar.gz) |
| <a id="trial-greets-once-fake-plain-fake-3-f5bb8226"></a>A48 | greets-once | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 75ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-once-0583bd/fake-plain-fake-57f9db/3/trajectory.jsonl), [diff](./greets-once-0583bd/fake-plain-fake-57f9db/3/diff.patch), [execs](./greets-once-0583bd/fake-plain-fake-57f9db/3/execs.jsonl), [workspace](./greets-once-0583bd/fake-plain-fake-57f9db/3/workspace.tar.gz) |
| <a id="trial-greets-once-fake-with-skill-fake-3-480a2f90"></a>A49 | greets-once | fake | with-skill | pass | n/a | n/a | 1 | 63ms | n/a | 1 files, +1 / -0 | [diff](./greets-once-0583bd/fake-with-skill-fake-14b6ac/3/diff.patch), [execs](./greets-once-0583bd/fake-with-skill-fake-14b6ac/3/execs.jsonl), [workspace](./greets-once-0583bd/fake-with-skill-fake-14b6ac/3/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-plain-fake-3-74a43b28"></a>A50 | keeps-the-plain-greeting | fake | plain | pass | n/a | n/a | 1 | 90ms | n/a | 1 files, +1 / -0 | [diff](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/3/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/3/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/3/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-with-skill-fake-3-1ccedaa5"></a>A51 | keeps-the-plain-greeting | fake | with-skill | fail | succeeded:says hello scored 0% | n/a | 1 | 91ms | n/a | 1 files, +1 / -0 | [trajectory](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/3/trajectory.jsonl), [diff](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/3/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/3/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/3/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-plain-fake-3-b8ec8f4a"></a>A52 | learns-the-house-style-from-the-skill | learner | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 119ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/3/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/3/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/3/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/3/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-with-skill-fak-922c1169"></a>A53 | learns-the-house-style-from-the-skill | learner | with-skill | pass | n/a | n/a | 0 | 122ms | n/a | 1 files, +1 / -0 | [diff](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/3/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/3/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/3/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-plain-fake-3-320e353d"></a>A54 | learns-the-house-style-from-the-skill | terse | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 99ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/3/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/3/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/3/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/3/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-with-skill-fake-403e5477"></a>A55 | learns-the-house-style-from-the-skill | terse | with-skill | fail | succeeded:house greeting scored 0% | n/a | 0 | 90ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/3/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/3/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/3/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/3/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-plain-fake-4-37775fd6"></a>A56 | greets-in-the-house-style | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 112ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/4/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/4/diff.patch), [execs](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/4/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-plain-fake-57f9db/4/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-skill-fake-4-60435cb1"></a>A57 | greets-in-the-house-style | fake | with-skill | pass | n/a | n/a | 1 | 112ms | n/a | 1 files, +1 / -0 | [diff](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/4/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/4/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-skill-fake-14b6ac/4/workspace.tar.gz) |
| <a id="trial-greets-in-the-house-style-fake-with-doc-fake-4-db964978"></a>A58 | greets-in-the-house-style | fake | with-doc | fail | succeeded:house greeting scored 0% | n/a | 1 | 96ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/4/trajectory.jsonl), [diff](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/4/diff.patch), [execs](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/4/execs.jsonl), [workspace](./greets-in-the-house-style-764206/fake-with-doc-fake-ff0b8e/4/workspace.tar.gz) |
| <a id="trial-greets-once-fake-plain-fake-4-be85df78"></a>A59 | greets-once | fake | plain | fail | succeeded:house greeting scored 0% | n/a | 1 | 73ms | n/a | 1 files, +1 / -0 | [trajectory](./greets-once-0583bd/fake-plain-fake-57f9db/4/trajectory.jsonl), [diff](./greets-once-0583bd/fake-plain-fake-57f9db/4/diff.patch), [execs](./greets-once-0583bd/fake-plain-fake-57f9db/4/execs.jsonl), [workspace](./greets-once-0583bd/fake-plain-fake-57f9db/4/workspace.tar.gz) |
| <a id="trial-greets-once-fake-with-skill-fake-4-f088f827"></a>A60 | greets-once | fake | with-skill | pass | n/a | n/a | 1 | 86ms | n/a | 1 files, +1 / -0 | [diff](./greets-once-0583bd/fake-with-skill-fake-14b6ac/4/diff.patch), [execs](./greets-once-0583bd/fake-with-skill-fake-14b6ac/4/execs.jsonl), [workspace](./greets-once-0583bd/fake-with-skill-fake-14b6ac/4/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-plain-fake-4-c34ed4e3"></a>A61 | keeps-the-plain-greeting | fake | plain | pass | n/a | n/a | 1 | 108ms | n/a | 1 files, +1 / -0 | [diff](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/4/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/4/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-plain-fake-57f9db/4/workspace.tar.gz) |
| <a id="trial-keeps-the-plain-greeting-fake-with-skill-fake-4-bf29a5f3"></a>A62 | keeps-the-plain-greeting | fake | with-skill | fail | succeeded:says hello scored 0% | n/a | 1 | 136ms | n/a | 1 files, +1 / -0 | [trajectory](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/4/trajectory.jsonl), [diff](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/4/diff.patch), [execs](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/4/execs.jsonl), [workspace](./keeps-the-plain-greeting-6ef282/fake-with-skill-fake-14b6ac/4/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-plain-fake-4-852f990b"></a>A63 | learns-the-house-style-from-the-skill | learner | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 177ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/4/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/4/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/4/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-plain-fake-21e207/4/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-learner-with-skill-fak-38d3b003"></a>A64 | learns-the-house-style-from-the-skill | learner | with-skill | pass | n/a | n/a | 0 | 190ms | n/a | 1 files, +1 / -0 | [diff](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/4/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/4/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/learner-with-skill-fake-e434d7/4/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-plain-fake-4-db72bc2e"></a>A65 | learns-the-house-style-from-the-skill | terse | plain | fail | succeeded:house greeting scored 0% | n/a | 0 | 168ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/4/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/4/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/4/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-plain-fake-399b00/4/workspace.tar.gz) |
| <a id="trial-learns-the-house-style-from-the-skill-terse-with-skill-fake-4059fa2c"></a>A66 | learns-the-house-style-from-the-skill | terse | with-skill | fail | succeeded:house greeting scored 0% | n/a | 0 | 148ms | n/a | 1 files, +1 / -0 | [trajectory](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/4/trajectory.jsonl), [diff](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/4/diff.patch), [execs](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/4/execs.jsonl), [workspace](./learns-the-house-style-from-the-skill-fb138d/terse-with-skill-fake-d29434/4/workspace.tar.gz) |
| <a id="trial-reads-the-fixture-repo-fake-fake-1-40721655"></a>A67 | reads-the-fixture-repo | fake | - | fail | the fixture repo is missing | n/a | 1 | 113ms | n/a | 1 files, +1 / -0 | [trajectory](./reads-the-fixture-repo-d1db60/fake-fake-70e87d/1/trajectory.jsonl), [diff](./reads-the-fixture-repo-d1db60/fake-fake-70e87d/1/diff.patch), [workspace](./reads-the-fixture-repo-d1db60/fake-fake-70e87d/1/workspace.tar.gz) |
| <a id="trial-starts-its-sandbox-broken-fake-1-aa5c923d"></a>A68 | starts-its-sandbox | broken | - | infra_error | the fake sandbox fell over | n/a | 0 | 66ms | n/a | not recorded | n/a |
| <a id="trial-writes-greet-js-fake-fake-1-8228ec94"></a>A69 | writes-greet-js | fake | - | pass | n/a | n/a | 1 | 88ms | n/a | 1 files, +1 / -0 | [diff](./writes-greet-js-b165c7/fake-fake-70e87d/1/diff.patch), [workspace](./writes-greet-js-b165c7/fake-fake-70e87d/1/workspace.tar.gz) |
