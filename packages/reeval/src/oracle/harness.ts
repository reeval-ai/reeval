import { existsSync, readFileSync, statSync } from 'node:fs'
import type { HarnessResult } from '@reeval/agents'
import { got } from '../contract/shared.ts'
import { helpersFor, isHostFile, toPath } from '../environment.ts'
import { TimeoutError } from '../errors.ts'
import type { Harness } from '../harness/types.ts'
import { isObjectLike } from '../object.ts'
import { formatDuration } from '../text.ts'
import { writeFiles } from '../trial/session.ts'
import type { Case, HostFile, TrajectoryEvent } from '../types.ts'
import { checkOraclePath, type OracleDef } from './define.ts'
import type { OracleContext } from './types.ts'

const lineCount = (text: string) =>
  text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0

type PreparedFile = {
  path: string
  content: string | Uint8Array
  executable?: true
}

function prepareFile(
  path: string,
  contents: unknown,
  baseDir: string,
  where: string,
): PreparedFile {
  checkOraclePath(path, where)
  if (typeof contents === 'string' || contents instanceof Uint8Array) {
    return { path, content: contents }
  }
  if (isHostFile(contents)) {
    const hostPath = toPath((contents as HostFile).path, baseDir)
    if (!existsSync(hostPath)) {
      throw new Error(
        `file ${JSON.stringify(path)} in ${where}: ${hostPath} doesn't exist. Paths are relative to the file that defines the oracle.`,
      )
    }
    const content = readFileSync(hostPath)
    const executable = (statSync(hostPath).mode & 0o100) !== 0 ? (true as const) : undefined
    return { path, content, ...(executable ? { executable } : {}) }
  }
  throw new Error(
    `file ${JSON.stringify(path)} in ${where} must be a string, Uint8Array or file() (got ${got(contents)})`,
  )
}

/**
 * Runs a `defineOracle()` definition inside the trial's sandbox as a `Harness`.
 * Calls `onTurn(ctx)` on every `c.send()` turn; `onTurn` must return a string reply.
 */
export function createOracleHarness(oracle: OracleDef, caseItem?: Case): Harness {
  const where = `oracle "${oracle.name}"`
  const { file, directory } = helpersFor(oracle.baseDir)
  return {
    async start(sandbox, _signal, _options, log) {
      let turn = 0
      let callSeq = 0
      log.log('env', `${where} ready`)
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
                  `${where} timed out after ${formatDuration(turnTimeoutMs)} on turn ${turn}`,
                ),
              )
            }, turnTimeoutMs)
            turnTimer.unref()
          }

          const writeBatch = async (entries: PreparedFile[]) => {
            if (!entries.length) return
            const start = Date.now()
            await writeFiles(sandbox, entries, turnSignal)
            const durationMs = Date.now() - start
            for (const f of entries) {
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
                durationMs,
              })
            }
          }

          try {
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
              async writeFile(path: string, contents: string | Uint8Array | HostFile) {
                await writeBatch([prepareFile(path, contents, oracle.baseDir, where)])
              },
              async writeFiles(files: Record<string, string | Uint8Array | HostFile>) {
                if (!isObjectLike(files) || Array.isArray(files)) {
                  throw new Error(
                    `writeFiles in ${where} must be an object mapping paths to strings, Uint8Arrays or file() values (got ${got(files)})`,
                  )
                }
                const entries = Object.entries(files)
                  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                  .map(([path, contents]) => prepareFile(path, contents, oracle.baseDir, where))
                await writeBatch(entries)
              },
              file,
              directory,
              ...(caseItem ? { case: caseItem } : { case: { key: '' } }),
            }

            const run = Promise.resolve().then(() => oracle.onTurn(ctx))
            const returned = ownAbort
              ? await Promise.race([
                  run,
                  new Promise<never>((_, reject) => {
                    if (ownAbort.signal.aborted) reject(ownAbort.signal.reason)
                    else {
                      ownAbort.signal.addEventListener(
                        'abort',
                        () => reject(ownAbort.signal.reason),
                        {
                          once: true,
                        },
                      )
                    }
                  }),
                ])
              : await run
            turnSignal.throwIfAborted()
            if (typeof returned !== 'string') {
              throw new Error(
                `${where} onTurn must return a string on turn ${turn} (got ${got(returned)})`,
              )
            }

            trajectory.push({ ...at(), type: 'text', text: returned, durationMs: 0 })
            return {
              text: returned,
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
                `${where} timed out after ${formatDuration(turnTimeoutMs as number)} on turn ${turn}`,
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
