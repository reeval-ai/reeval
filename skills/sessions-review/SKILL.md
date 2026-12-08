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
tokens, and a scrubbed error template for each failure. It never stores prompts, replies, file
contents or tool output, so every finding is a symptom. Your job is the diagnosis: trace each
symptom to the context file, missing doc or slow command behind it, and propose the edit.

## 1. Pull the report

```bash
npx reeval sessions --json --since 14d > /tmp/sessions.json
```

No sessions? Hooks aren't installed: `npx reeval sessions init`, then come back after some
real work. `--since` takes `7d`, `12h`, `2w`; a window after a fix shows whether it held.

The JSON is large. Read the parts you need, with `jq`:

| Path | Holds |
|---|---|
| `.insights.friction[]` | A failure recurring across sessions: `fingerprint` (the command with arguments as `<arg>`), `errorSig`, `failures`, `sessions`, `days`, `sampleCommand`, `sessionIds`, `hint` |
| `.insights.thrash[]` | Loops: `retry_loop` (same command rerun after failing), `edit_fail_cycle` (a file edited between failures), `reread` (an unchanged file read 3+ times); `target`, `sessions`, `maxRepeats` |
| `.insights.longTurns[]` | Turns past `.insights.thresholds.longTurnMs`: `toolMs` vs `modelMs`, `slowest` call, `tokens` |
| `.insights.tokens` | `cacheHitPct`, `medianTurn1InputTokens` (context every session starts with), `sessionsWithCompaction`, `byModel`, `topSessions`, `topTurns` |
| `.deadAssets[]`, `.topReadDocs[]`, `.contextTokens` | Context files never read, the most read, eager vs lazy tokens |
| `.sessions[]` | Per session: `title`, `turns`, `durationMs`, `costUsd`, `toolErrors` |

`errorSig` replaces every literal value with a placeholder (`<path>`, `<str>`, `<n>`, `<url>`).
Read it as the error's shape; the original values are gone by design.

## 2. Diagnose each finding

Read the repo's agent context first: `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`, skill folders,
and the scripts in `package.json` (or the build files). Then work through every friction and
thrash item, and the top long turns and token items, and find the cause in that context:

| Finding | Look for | Typical fix |
|---|---|---|
| Friction, `command not found` / `enoent` | The tool isn't installed or isn't on PATH in agent shells | Setup step in AGENTS.md, or point at the binary (`./node_modules/.bin/x`) |
| Friction, wrong flags / usage | No doc shows the working invocation, so the agent guesses | One line in AGENTS.md with the exact command, or a script that wraps it |
| Friction, auth or permission denied | The agent can't authenticate or is sandboxed | Document the auth step, allowlist it, or name the command to use instead |
| Friction on one fingerprint, many sessions | A rule or skill sends agents down this path | Fix or remove that instruction |
| `retry_loop` | The agent can't tell why the command failed | Document what to check before rerunning (a log, a prerequisite) |
| `edit_fail_cycle` | Slow or unclear validation for that file | A narrower, faster check for the file's area, and where it lives |
| `reread` | A doc too long to keep in context, or one read for a single fact | Split it, or move the fact into a rule |
| Long turn, mostly `toolMs` | The `slowest` call: a full test suite or build | A targeted command, documented as the one to run mid-task |
| Long turn, mostly `modelMs` | Large context or vague instructions | Trim eager context; make the instruction for that task concrete |
| High `medianTurn1InputTokens` | Big always-loaded rules, `CLAUDE.md` imports, `alwaysApply` rules | Move reference material behind a pointer the agent reads on demand |
| `deadAssets` | Never read: no pointer to it, or a pointer worded so nothing triggers it | Delete it, or reword the pointer that should reach it |

Open the sessions behind a finding with `npx reeval sessions --plain -v --since 14d` and find
them by `sessionIds` to see the timeline around the failure.

A finding is accounted for when it has a cause and a fix, or a reason it needs none (a one-off
outage, a failure that was the task itself).

## 3. Report

Rank by cost: sessions affected × repeats, then time (`activeMs`), then dollars. For each
finding give:

- **Evidence**: the numbers and session ids from the report.
- **Cause**: what in the repo produces it, with the file and line.
- **Fix**: the exact edit, as a diff.

Every friction and thrash item appears, fixed or dismissed with its reason. Apply edits only
when the user says to.

## 4. Prove the fix

For a fix that matters, scaffold an eval from a session that hit the problem, so the change is
measured instead of assumed:

```bash
npx reeval sessions to-eval <session-id>
```

Then run it with and without the fix (the reeval skill covers `compare`). After the fix ships,
pull the report again with a `--since` window that starts after it and check the finding is gone.
