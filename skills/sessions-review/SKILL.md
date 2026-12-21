---
name: sessions-review
description: >
  Turns recorded `reeval sessions` data into fixes for a repository's agent setup (AGENTS.md,
  CLAUDE.md, rules, skills, scripts). Use when asked why agents are slow, stuck, failing or
  expensive in a repo, to review or improve agent sessions, or to act on the friction, thrash,
  long turns or token usage that `reeval sessions` shows.
---

# Review agent sessions

`reeval sessions` records metadata from Claude Code and Cursor sessions: tool calls, timings,
tokens, a scrubbed error template and a kind for each failure, and how the user reacted to each
turn. For flagged turns it also keeps a local copy of the prompt, the agent's last reply and the
failing calls' errors, clipped and with credentials masked; `reeval sessions evidence` prints it.
Every finding is a symptom. Your job is the diagnosis: read its evidence, confirm or dismiss it,
trace it to the context file, missing doc or slow command behind it, and propose the edit.

## 1. Pull the findings, then the report

```bash
npx reeval sessions optimize --json --since 14d > /tmp/findings.json
npx reeval sessions --json --since 14d > /tmp/sessions.json
```

No sessions? Try a longer `--since` (`30d`, `2w`) first. reeval reads Claude Code and Cursor
sessions from the transcripts they keep on disk, so if there are still none, nobody has run an agent
in this repository yet: come back after some real work.

`.findings[]` is your worklist, already ranked: `group` (`fix-now`, `habits`, `fyi`), then
`severity`, then cost. Each finding has a stable `id`, a `rule`, `title`, `detail`, `cost`
(`tokens`, `usd`, `timeMs`, and `basis`: `measured` or `estimated`), `files`, `commands`, and
`sessions` with the `turn` and the `transcriptPath`, and `evidence`: for each of those sessions,
the `command` that prints its evidence and whether a copy was `stored`. `fixKind: mechanical`
findings state the whole `fix`; confirm it against the repo and draft the edit. `fixKind: judgment`
findings carry an `agentPrompt`: follow it, reading the evidence of the named turns, to find the
cause.

The report holds the numbers behind the findings. It is large, so read the parts you need with
`jq`:

| Path | Holds |
|---|---|
| `.insights.friction[]` | A failure seen in 2+ sessions or 3+ times: `fingerprint` (the command with arguments as `<arg>`, or the tool name), `errorSig`, `failureKind` (`denied`, `not_found`, `shell_syntax`, `check_failed`, `timeout`, `tool_error`, `other`), `failures`, `sessions`, `days`, `sampleCommand`, `sessionIds`, `hint` |
| `.insights.thrash[]` | Loops: `retry_loop` (the exact same command rerun after failing), `edit_fail_cycle` (a file edited between failures), `reread` (the same part of an unchanged file read 3+ times); `target`, `sessions`, `occurrences`, `maxRepeats`, `sessionIds`, `hint` |
| `.insights.oneShot` | Share of checked edit turns where no file needed touching again after a check: `ratePct` (over `editTurns - uncheckedTurns`), `editTurns`, `uncheckedTurns` (no check after the edits, left out of the rate), `oneShotTurns`, `byModel` (`mixedModelTurns` left out), `byTaskType`, `sessions`, `retriedTurns` |
| `.insights.longTurns[]` | Turns past `.insights.thresholds.longTurnMs`: `activeMs`, `toolMs` vs `modelMs`, `slowest` call, `tokens` |
| `.insights.tokens` | `cacheHitPct`, `medianTurn1InputTokens`, `sessionsWithCompaction`, `byModel`, `topSessions`, `topTurns` |
| `.contextTokens` | `medianEagerClaude` / `medianEagerCursor`: the repo's own always-loaded context; lazy tokens available and read |
| `.deadAssets[]`, `.topReadDocs[]` | Context files no session read in the window, and the most read |
| `.sessions[]` | Per session: `title`, `turns`, `durationMs`, `costUsd`, `costSource` (`recorded` by the harness, or `estimated` from tokens at today's list prices each time sessions are read), `toolErrors` |

Every time (`durationMs`, `activeMs`, `toolMs`, `modelMs`, a call's `durationMs`) is active
time: it leaves out waits on the user (questions, plan approval, a rejected permission prompt)
and gaps over 10 minutes with nothing running. A long build or a running subagent still counts.
A `durationMs` of `null` is unknown, not zero.

`errorSig` keeps only error vocabulary; every literal value is a placeholder (`<path>`,
`<str>`, `<n>`, `<url>`, `<value>`). Read it as the error's shape; the original values are gone
by design.

## 2. Confirm, then diagnose each finding

Read the repo's agent context first: `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`,
`.claude/rules/`, skills in `.agents/skills`, `.claude/skills` and `.cursor/skills`, and the
scripts in `package.json` (or the build files).

Then go through every finding in `.findings[]`, and any friction or thrash item it doesn't
cover. The matching behind them is heuristic, so before diagnosing one, read the evidence of each
session it names, with the command in its `evidence[]`:

```bash
npx reeval sessions evidence <session-id>#<turn>
```

It prints the turn's prompt, the agent's last reply and the failing calls with their errors,
from the copy reeval kept or from the transcript while it exists. Open the raw transcript only
when that isn't enough. To see every call around it:

```bash
npx reeval sessions --json -v --since 14d \
  | jq --arg id "<session-id>" '.sessions[] | select(.sessionId == $id) | .events[]'
```

Dismiss what the evidence shows is normal work: different test files run one after another, a long
file read in pages, a search that legitimately came up empty. Merge items that share a command
or file (friction and a `retry_loop` on `pnpm test <arg>`) into one finding. Then find the cause:

| Finding | Look for | Typical fix |
|---|---|---|
| Friction, `command not found` / `ENOENT` | The tool isn't installed or isn't on PATH in agent shells | Setup step in AGENTS.md, or point at the binary (`./node_modules/.bin/x`) |
| Friction, wrong flags / usage | No doc shows the working invocation, so the agent guesses | One line in AGENTS.md with the exact command, or a script that wraps it |
| Friction, auth or permission denied | The agent can't authenticate or is sandboxed | Document the auth step, allowlist it, or name the command to use instead |
| Friction from tests, typecheck or lint | Usually the task itself: the agent fixing what it broke | Dismiss, unless the same `errorSig` recurs across unrelated sessions (a flaky test, a broken setup step) |
| Friction on one fingerprint, many sessions | A rule or skill sends agents down this path | Fix or remove that instruction |
| `retry_loop` | The agent can't tell why the command failed | Document what to check before rerunning (a log, a prerequisite) |
| `edit_fail_cycle` | Slow or unclear validation for that file | A narrower, faster check for the file's area, and where it lives |
| `reread` | A doc too long to keep in context, or one read for a single fact | Split it, or move the fact into a rule |
| Long turn, mostly `toolMs` | The `slowest` call: a full test suite or build | A targeted command, documented as the one to run mid-task |
| Long turn, mostly `modelMs` | Large context or vague instructions | Trim eager context; make the instruction for that task concrete |
| High `.contextTokens.medianEager*` | Big always-loaded rules, `CLAUDE.md` imports, `alwaysApply` rules | Move reference material behind a pointer the agent reads on demand |
| `deadAssets` | Nothing read it in this window. A rarely needed skill or doc is normal; one that should have been read wasn't reached | Reword the pointer that should reach it; delete it only if nothing ever should |

`medianTurn1InputTokens` is mostly the agent tool's own system prompt and tools, which the repo
doesn't control. Compare it across sessions, but judge the repo's share by `medianEager*`.

A finding is accounted for when it has a cause and a fix, or a reason it needs none.

## 3. Report

Keep the order of `.findings[]`, and cite each by its `id`. For each finding give:

- **Evidence**: the numbers and session ids from the findings, and what the calls showed.
- **Cause**: what in the repo produces it, with the file and line.
- **Fix**: the exact edit, as a diff.

Every finding appears, fixed or dismissed with its reason. Propose the smallest edit that would
have prevented it, and apply edits only after the user approves them.

## 4. Prove the fix

For a fix that matters, scaffold an eval from a session that hit the problem:

```bash
npx reeval sessions to-eval <session-id>
```

It writes a skeleton: the session's commit, the files it touched as `hasFile` checks, its
validation commands as `succeeded` checks, and a `TODO` prompt. Make it test the problem:

- Replace the `TODO` with the developer task from the session's `title`.
- Add a check for the finding itself, such as `withinLimits` for a slow or costly turn, or a
  trajectory grader (`ran`, `shellCommands`) for a command the agent kept getting wrong. See
  [../reeval/references/evals.md](../reeval/references/evals.md).
- Run it as a `compare`: the repo as it is against the repo with the fix. See
  [../reeval/references/compare.md](../reeval/references/compare.md).

After the fix ships, pull the report again with a `--since` window that starts after it and
check the finding is gone.
