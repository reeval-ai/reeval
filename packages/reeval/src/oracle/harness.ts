import type { HarnessResult } from '@reeval/agents'
import { TimeoutError } from '../errors.ts'
import type { Harness } from '../harness/types.ts'
import { formatDuration } from '../text.ts'
import { writeFiles } from '../trial/session.ts'
import type { Case, TrajectoryEvent } from '../types.ts'
import { type OracleDef, readOracleFiles } from './define.ts'
import type { OracleContext } from './types.ts'

const DEFAULT_REPLY = 'Done.'

const lineCount = (text: string) =>
  text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0

/**
 * Runs a `defineOracle()` definition inside the trial's sandbox as a `Harness`.
 *
 * - When `files` is set, writes them into the trial's sandbox on turn 1 (before `respond` if both
 *   are provided).
 * - With only `files` (no `respond`), answers turn 1 with `'Done.'` and throws a non-infra error on
 *   turn 2+.
 * - With neither `files` nor `respond` (a no-op canary), leaves the workspace untouched and answers
 *   every turn with `'Done.'`.
 * - With `respond`, runs `respond(ctx)` on every `c.send()` turn (sync or async), returning its
 *   string reply or `'Done.'` when it returns `void`.
 */
export function createOracleHarness(oracle: OracleDef, caseItem?: Case): Harness {
  const mode =
    oracle.files && oracle.respond
      ? 'files+respond'
      : oracle.respond
        ? 'respond'
        : oracle.files
          ? 'files'
          : 'noop'
  return {
    async start(sandbox, _signal, _options, log) {
      let turn = 0
      let callSeq = 0
      log.log('env', `oracle "${oracle.name}" (${mode}) ready`)
      return {
        async send(prompt, signal): Promise<HarnessResult> {
          turn++
          const startedAt = Date.now()
          const at = () => {
            const ms = Date.now() - startedAt
            return { ts: new Date(startedAt + ms).toISOString(), atMs: ms }
          }
          const trajectory: TrajectoryEvent[] = []
          const turnTimeoutMs = oracle.timeoutMs
          let turnTimer: NodeJS.Timeout | undefined
          const ownAbort = turnTimeoutMs !== undefined ? new AbortController() : undefined
          const turnSignal = ownAbort ? AbortSignal.any([signal, ownAbort.signal]) : signal
          const timedOut = () => !!ownAbort?.signal.aborted && !signal.aborted
          if (ownAbort && turnTimeoutMs !== undefined) {
            turnTimer = setTimeout(() => {
              ownAbort.abort(
                new TimeoutError(
                  `oracle "${oracle.name}" timed out after ${formatDuration(turnTimeoutMs)} on turn ${turn}`,
                ),
              )
            }, turnTimeoutMs)
            turnTimer.unref()
          }
          try {
            if (oracle.files && !oracle.respond && turn > 1) {
              throw new Error(
                `oracle "${oracle.name}" has only files and answers one turn; this task sent turn ${turn}. Add respond for a multi-turn task.`,
              )
            }

            if (turn === 1 && oracle.files) {
              const files = readOracleFiles(oracle.files)
              if (files.length) {
                const writeStart = Date.now()
                await writeFiles(sandbox, files, turnSignal)
                const writeMs = Date.now() - writeStart
                for (const f of files) {
                  if (f.executable) {
                    const target = f.path.startsWith('~/')
                      ? `"$HOME"/${JSON.stringify(f.path.slice(2))}`
                      : JSON.stringify(f.path)
                    await sandbox.exec(`chmod +x ${target}`, { signal: turnSignal })
                  }
                  const lines =
                    typeof f.content === 'string'
                      ? lineCount(f.content)
                      : lineCount(Buffer.from(f.content).toString('utf8'))
                  trajectory.push({
                    ...at(),
                    type: 'file-edit',
                    toolCallId: `oracle-${++callSeq}`,
                    path: f.path,
                    kind: 'write',
                    added: lines,
                    removed: 0,
                    durationMs: writeMs,
                  })
                }
              }
            }

            let reply = DEFAULT_REPLY
            if (oracle.respond) {
              const respond = oracle.respond
              const ctx: OracleContext<unknown> = {
                prompt,
                turn,
                async exec(command: string) {
                  const start = Date.now()
                  const result = await sandbox.exec(command, {
                    signal: turnSignal,
                  })
                  trajectory.push({
                    ...at(),
                    type: 'tool',
                    toolCallId: `oracle-${++callSeq}`,
                    tool: 'exec',
                    input: { command },
                    output: result.stdout || result.stderr,
                    ok: result.exitCode === 0,
                    durationMs: Date.now() - start,
                  })
                  return result
                },
                async readFile(path: string) {
                  const start = Date.now()
                  const content = await sandbox.readFile(path)
                  trajectory.push({
                    ...at(),
                    type: 'tool',
                    toolCallId: `oracle-${++callSeq}`,
                    tool: 'readFile',
                    input: { path },
                    output: content,
                    ok: content !== null,
                    durationMs: Date.now() - start,
                  })
                  return content
                },
                async writeFile(path: string, contents: string | Uint8Array) {
                  const start = Date.now()
                  await sandbox.writeFile(path, contents)
                  const lines =
                    typeof contents === 'string'
                      ? lineCount(contents)
                      : lineCount(Buffer.from(contents).toString('utf8'))
                  trajectory.push({
                    ...at(),
                    type: 'file-edit',
                    toolCallId: `oracle-${++callSeq}`,
                    path,
                    kind: 'write',
                    added: lines,
                    removed: 0,
                    durationMs: Date.now() - start,
                  })
                },
                ...(caseItem ? { case: caseItem } : { case: { key: '' } }),
              }

              const run = Promise.resolve().then(() => respond(ctx))
              const returned = ownAbort
                ? await Promise.race([
                    run,
                    new Promise<never>((_, reject) => {
                      if (ownAbort.signal.aborted) reject(ownAbort.signal.reason)
                      else {
                        ownAbort.signal.addEventListener(
                          'abort',
                          () => reject(ownAbort.signal.reason),
                          { once: true },
                        )
                      }
                    }),
                  ])
                : await run
              turnSignal.throwIfAborted()
              if (typeof returned === 'string') reply = returned
            }

            trajectory.push({ ...at(), type: 'text', text: reply, durationMs: 0 })
            return {
              text: reply,
              status: 'completed',
              startedAt: new Date(startedAt).toISOString(),
              durationMs: Date.now() - startedAt,
              trajectory,
              usage: null,
              model: null,
              unreported: [],
            }
          } catch (error) {
            if (timedOut()) {
              throw new TimeoutError(
                `oracle "${oracle.name}" timed out after ${formatDuration(turnTimeoutMs as number)} on turn ${turn}`,
              )
            }
            throw error
          } finally {
            clearTimeout(turnTimer)
          }
        },
        async close() {},
      }
    },
  }
}
