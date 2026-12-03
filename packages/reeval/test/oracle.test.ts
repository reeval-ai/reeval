import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { defineGrader } from '../src/grade/define.ts'
import { openHistoryDb } from '../src/history/db.ts'
import { pickBaseline } from '../src/history/views.ts'
import { defineOracle, oracleDef } from '../src/oracle/define.ts'
import { runHeader } from '../src/view/header.ts'
import { fakeConfig, project, readRun, runCli } from './helpers.ts'

const latestRecord = (dir: string) => readRun(dir).run

describe('defineOracle validation', () => {
  test('refuses invalid names, non-object/callback spec, missing onTurn, unknown keys, and bad expect', () => {
    assert.throws(() => defineOracle('', { onTurn: () => 'ok' }), /defineOracle name must be/)
    assert.throws(
      () => defineOracle('bad name', { onTurn: () => 'ok' }),
      /defineOracle name must be/,
    )
    assert.throws(
      () => defineOracle('bad:name', { onTurn: () => 'ok' }),
      /defineOracle name must be/,
    )

    assert.throws(
      // @ts-expect-error callback overload was removed
      () => defineOracle('cb', () => ({ onTurn: () => 'ok' })),
      /spec must be an object/i,
    )
    assert.throws(
      // @ts-expect-error onTurn is required
      () => defineOracle('empty-spec', {}),
      /onTurn in defineOracle\("empty-spec"\) must be a function/i,
    )
    assert.throws(
      // @ts-expect-error files root key was removed
      () => defineOracle('has-files', { files: {}, onTurn: () => 'ok' }),
      /Unknown key "files"/,
    )
    assert.throws(
      // @ts-expect-error solve key was removed
      () => defineOracle('has-solve', { solve: () => 'ok' }),
      /Unknown key "solve"/,
    )
    assert.throws(
      // @ts-expect-error respond key was removed
      () => defineOracle('has-respond', { respond: () => 'ok' }),
      /Unknown key "respond"/,
    )
    assert.throws(
      // @ts-expect-error reply key was removed
      () => defineOracle('has-reply', { onTurn: () => 'ok', reply: 'hi' }),
      /Unknown key "reply"/,
    )
    assert.throws(
      // @ts-expect-error unknown key
      () => defineOracle('extra', { onTurn: () => 'ok', bogus: true }),
      /Unknown key "bogus"/,
    )
    assert.throws(
      // @ts-expect-error invalid expect
      () => defineOracle('bad-expect', { onTurn: () => 'ok', expect: 'fail' }),
      /expect in defineOracle\("bad-expect"\)/,
    )
    assert.throws(
      () => defineOracle('empty-fail', { onTurn: () => 'ok', expect: { fail: [] } }),
      /non-empty list/,
    )

    const g = defineGrader('unit', { grade: () => true })
    const canary = defineOracle('noop', {
      expect: { fail: [g] },
      onTurn: () => 'Nothing to change.',
    })
    assert.equal(canary.name, 'noop')
    assert.deepEqual(canary.expect, { fail: ['unit'] })

    const refA = defineOracle('ref', { onTurn: () => 'ok' })
    const refB = defineOracle('ref', { onTurn: () => 'ok', timeout: '30s' })
    assert.notEqual(oracleDef(refA)?.digest, oracleDef(refB)?.digest)
  })
})

describe('reeval run --oracle', () => {
  test('c.writeFile with c.file, canary verification, and skipping evals without oracle', async () => {
    const p = await project('oracle-static', {
      'reeval.config.ts': fakeConfig(),
      'fixtures/good.txt': 'answer=42\n',
      'evals/with-oracles.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksAnswer = defineGrader('checks-answer', {
          files: ['out.txt'],
          async grade(c) {
            const text = await c.readFile('out.txt')
            return text?.trim() === 'answer=42'
          },
        })

        const checksReply = defineGrader('checks-reply', {
          grade(c) {
            return (c.turns.at(-1)?.text ?? '').includes('all set')
          },
        })

        export default defineEval({
          graders: [checksAnswer, checksReply],
          oracles: [
            defineOracle('reference', {
              async onTurn(c) {
                await c.writeFile('out.txt', c.file('../fixtures/good.txt'))
                return 'all set'
              },
            }),
            defineOracle('empty', {
              expect: { fail: [checksAnswer] },
              onTurn: () => 'did nothing',
            }),
            defineOracle('wrong-file', {
              expect: { fail: [checksAnswer] },
              async onTurn(c) {
                await c.writeFile('out.txt', 'answer=0\\n')
                return 'all set'
              },
            }),
          ],
          task: async (c) => {
            await c.send('Write out.txt with answer=42')
          },
        })
      `,
      'evals/empty-string-reply.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [
            defineGrader('empty-reply', {
              grade: (c) => c.turns[0]?.text === '',
            }),
          ],
          oracles: [defineOracle('silent', { onTurn: () => '' })],
          task: async (c) => { await c.send('go') },
        })
      `,
      'evals/no-oracle.eval.ts': `
        import { defineEval, defineGrader } from 'reeval'
        export default defineEval({
          graders: [defineGrader('ok', { grade: () => true })],
          task: async (c) => { await c.send('hello') },
        })
      `,
    })

    // Ordinary `reeval run` never runs oracles.
    const normal = await runCli(p.dir, ['run'])
    assert.equal(normal.code, 1, `fake agent fails normal run:\n${normal.stdout}\n${normal.stderr}`)
    const normalRec = latestRecord(p.dir)
    assert.equal(normalRec.oracle, undefined)
    assert.equal(
      normalRec.evals.flatMap((e) => e.cells).every((c) => !c.oracle),
      true,
    )

    // `--oracle` verifies all four oracles and skips the eval without an oracle.
    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /oracle:reference/)
    assert.match(res.stdout, /oracle:empty/)
    assert.match(res.stdout, /failed as expected, caught by checks-answer/)
    assert.match(res.stdout, /no oracle/)
    assert.match(res.stdout, /Oracles: 4 of 4 as expected/)

    const rec = latestRecord(p.dir)
    assert.equal(rec.oracle, true)
    assert.equal(rec.invocation?.oracle, true)

    const withOracles = rec.evals.find((e) => e.id === 'with-oracles')
    assert.ok(withOracles)
    assert.equal(withOracles.outcome, 'pass')
    assert.equal(withOracles.cells.length, 3)

    const refCell = withOracles.cells.find((c) => c.oracle?.name === 'reference')
    assert.ok(refCell)
    assert.equal(refCell.agent.harness, 'oracle')
    assert.equal(refCell.outcome, 'pass')
    assert.equal(refCell.oracle?.expect, 'pass')

    const refTrial = withOracles.trials.find((t) => t.cell === refCell.key)
    assert.equal(refTrial?.oracleCheck?.passed, true)
    assert.equal(refTrial?.oracleCheck?.expect, 'pass')

    const emptyCell = withOracles.cells.find((c) => c.oracle?.name === 'empty')
    assert.ok(emptyCell)
    assert.equal(emptyCell.outcome, 'pass')
    const emptyTrial = withOracles.trials.find((t) => t.cell === emptyCell.key)
    assert.equal(emptyTrial?.outcome, 'pass')
    assert.equal(emptyTrial?.oracleCheck?.passed, true)
    assert.deepEqual(emptyTrial?.oracleCheck?.caughtBy, ['checks-answer'])

    const silentEval = rec.evals.find((e) => e.id === 'empty-string-reply')
    assert.equal(silentEval?.outcome, 'pass')

    const noOracle = rec.evals.find((e) => e.id === 'no-oracle')
    assert.ok(noOracle)
    assert.equal(noOracle.outcome, 'skipped')
  })

  test('canary fails when trial passes or when a different grader catches it, even with gate: false', async () => {
    const p = await project('oracle-canary-fail', {
      'reeval.config.ts': fakeConfig(),
      'evals/uncaught.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksA = defineGrader('checks-a', {
          files: ['a.txt'],
          async grade(c) {
            return (await c.readFile('a.txt')) === 'ok'
          },
        })
        const checksB = defineGrader('checks-b', {
          files: ['b.txt'],
          async grade(c) {
            return (await c.readFile('b.txt')) === 'ok'
          },
        })

        export default defineEval({
          gate: false,
          graders: [checksA, checksB],
          oracles: [
            defineOracle('slipped-through', {
              expect: { fail: [checksA] },
              async onTurn(c) {
                await c.writeFiles({ 'a.txt': 'ok', 'b.txt': 'ok' })
                return 'wrote both'
              },
            }),
            defineOracle('wrong-grader', {
              expect: { fail: [checksA] },
              async onTurn(c) {
                await c.writeFile('a.txt', 'ok')
                return 'wrote only a'
              },
            }),
          ],
          task: async (c) => { await c.send('do it') },
        })
      `,
    })

    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 1, `expected exit 1:\n${res.stdout}\n${res.stderr}`)

    const rec = latestRecord(p.dir)
    const ev = rec.evals[0]!
    assert.equal(ev.outcome, 'fail')
    assert.equal(ev.gated, true)

    const slippedCell = ev.cells.find((c) => c.oracle?.name === 'slipped-through')!
    assert.equal(slippedCell.outcome, 'fail')
    const slippedTrial = ev.trials.find((t) => t.cell === slippedCell.key)!
    assert.equal(slippedTrial.oracleCheck?.passed, false)
    assert.match(slippedTrial.error?.message ?? '', /passed.*expected checks-a to catch it/i)

    const wrongCell = ev.cells.find((c) => c.oracle?.name === 'wrong-grader')!
    assert.equal(wrongCell.outcome, 'fail')
    const wrongTrial = ev.trials.find((t) => t.cell === wrongCell.key)!
    assert.equal(wrongTrial.oracleCheck?.passed, false)
    assert.deepEqual(wrongTrial.oracleCheck?.missedBy, ['checks-a'])
    assert.match(wrongTrial.error?.message ?? '', /checks-a passed/i)
  })

  test('multi-turn onTurn with c.writeFiles, cases, non-string return refusal, path refusal, and timeout', async () => {
    const p = await project('oracle-scripted', {
      'reeval.config.ts': fakeConfig(),
      'evals/multi-turn.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksFinal = defineGrader('checks-final', {
          files: ['result.txt'],
          async grade(c) {
            const text = await c.readFile('result.txt')
            return text === 'seed:turn1:turn2:alpha'
          },
        })

        export default defineEval({
          cases: [{ key: 'alpha', suffix: 'alpha' }],
          graders: [checksFinal],
          oracles: [
            defineOracle<{ suffix: string }>('multi-ref', {
              async onTurn(c) {
                if (c.turn === 1) {
                  await c.writeFiles({ 'seed.txt': 'seed', 'extra.txt': 'ok' })
                  const seed = await c.readFile('seed.txt')
                  await c.writeFile('seed.txt', 'modified-on-turn-1')
                  await c.writeFile('step.txt', \`\${seed}:turn1\`)
                  return \`step 1 (\${c.prompt})\`
                }
                const after = await c.readFile('seed.txt')
                if (after !== 'modified-on-turn-1') throw new Error(\`unexpected seed.txt: \${after}\`)
                const prev = await c.readFile('step.txt')
                const r = await c.exec('printf "%s" "turn2"')
                await c.writeFile('result.txt', \`\${prev}:\${r.stdout}:\${c.case.suffix}\`)
                return 'step 2 done'
              },
            }),
            defineOracle('non-string', {
              onTurn: (() => undefined) as unknown as () => string,
            }),
            defineOracle('bad-path', {
              async onTurn(c) {
                await c.writeFile('../escape.txt', 'nope')
                return 'escaped'
              },
            }),
            defineOracle('slow-oracle', {
              timeout: '100ms',
              async onTurn() {
                await new Promise((r) => setTimeout(r, 2000))
                return 'late'
              },
            }),
          ],
          task: async (c) => {
            await c.send('First turn')
            await c.send('Second turn')
          },
        })
      `,
    })

    // Run multi-ref only -> passes!
    const ok = await runCli(p.dir, ['run', '--oracle', 'multi-ref'])
    assert.equal(ok.code, 0, `expected exit 0:\n${ok.stdout}\n${ok.stderr}`)
    const okRec = latestRecord(p.dir)
    assert.deepEqual(okRec.invocation?.oracle, ['multi-ref'])
    assert.equal(okRec.evals[0]?.outcome, 'pass')
    assert.deepEqual(
      okRec.evals[0]?.trials[0]?.turns.map((t) => t.text),
      ['step 1 (First turn)', 'step 2 done'],
    )

    // Non-string return from untyped JS fails cleanly (non-infra error).
    const nonStr = await runCli(p.dir, ['run', '--oracle', 'non-string'])
    assert.equal(nonStr.code, 1, `expected exit 1:\n${nonStr.stdout}\n${nonStr.stderr}`)
    const nonStrTrial = latestRecord(p.dir).evals[0]!.trials[0]!
    assert.equal(nonStrTrial.outcome, 'fail')
    assert.notEqual(nonStrTrial.error?.kind, 'infra')
    assert.match(nonStrTrial.error?.message ?? '', /onTurn must return a string/i)

    // Escaping path in c.writeFile fails cleanly (non-infra error).
    const badPath = await runCli(p.dir, ['run', '--oracle', 'bad-path'])
    assert.equal(badPath.code, 1, `expected exit 1:\n${badPath.stdout}\n${badPath.stderr}`)
    const badPathTrial = latestRecord(p.dir).evals[0]!.trials[0]!
    assert.equal(badPathTrial.outcome, 'fail')
    assert.notEqual(badPathTrial.error?.kind, 'infra')
    assert.match(badPathTrial.error?.message ?? '', /relative to the workspace/i)

    // Timed-out oracle fails with timeout kind (not infra_error).
    const slow = await runCli(p.dir, ['run', '--oracle', 'slow-oracle'])
    assert.equal(slow.code, 1, `expected exit 1:\n${slow.stdout}\n${slow.stderr}`)
    const slowRec = latestRecord(p.dir)
    const slowTrial = slowRec.evals[0]!.trials[0]!
    assert.equal(slowTrial.outcome, 'fail')
    assert.equal(slowTrial.error?.kind, 'timeout')
    assert.match(slowTrial.error?.message ?? '', /timed out/i)
  })

  test('reference oracle passes below-1 minScore and warns when judge grader scores < 1', async () => {
    const p = await project('oracle-judge-warn', {
      'reeval.config.ts': fakeConfig({
        judge: "{ model: fakeJudge({ answer: 'good' }) }",
      }),
      'evals/rubric.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const quality = defineGrader('quality', {
          judge: {
            question: 'Is it good?',
            answers: ['great', 'good', 'bad'],
            inputs: { diff: true },
          },
          score: { great: 1, good: 0.85, bad: 0 },
        })

        export default defineEval({
          minScore: 0.8,
          graders: [quality],
          oracles: [
            defineOracle('reference', {
              async onTurn(c) {
                await c.writeFile('out.txt', 'great')
                return 'Wrote out.txt.'
              },
            }),
          ],
          task: async (c) => { await c.send('write out.txt') },
        })
      `,
    })

    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /judge grader "quality" scored 85%/)

    const rec = latestRecord(p.dir)
    const trial = rec.evals[0]!.trials[0]!
    assert.equal(trial.outcome, 'pass')
    assert.equal(trial.oracleCheck?.passed, true)
    assert.equal(trial.oracleCheck?.warnings?.length, 1)
    assert.match(trial.oracleCheck!.warnings![0]!, /quality.*85%/)
  })

  test('CLI flags (--oracle file.eval.ts, --trials, suite oracle) and compare/questions behavior', async () => {
    const p = await project('oracle-cli-compare', {
      'reeval.config.ts': `
        import { allPass, defineConfig, defineEnvironment, defineSuite } from 'reeval'
        import { fakeAgent } from 'reeval/agent'
        import { fakeSandbox } from 'reeval/sandbox'
        import { fakeJudge } from 'reeval/judge'
        const sandbox = fakeSandbox({ dir: new URL('./sandboxes', import.meta.url) })
        export default defineConfig({
          gate: allPass(),
          agents: fakeAgent({}),
          sandbox,
          environment: defineEnvironment('fake', {}),
          judge: { model: fakeJudge({ score: 0.9 }) },
          suites: [
            defineSuite('verify', { oracle: true }),
            defineSuite('onlyRef', { oracle: ['reference'] }),
          ],
        })
      `,
      'evals/compared.eval.ts': `
        import { defineEnvironment, defineEval, defineGrader, defineOracle } from 'reeval'

        const base = defineEnvironment('base', { files: { 'env.txt': 'base' } })
        const variant = defineEnvironment('variant', { files: { 'env.txt': 'variant' } })

        export default defineEval({
          compare: { baseline: base, variants: [variant] },
          trials: 5,
          questions: [
            'How did the agent approach the task?',
            { question: 'Which environment produced cleaner work?', pairwise: true },
          ],
          graders: [
            defineGrader('ok', {
              files: ['done.txt'],
              async grade(c) {
                return (await c.readFile('done.txt')) === 'yes'
              },
            }),
          ],
          oracles: [
            defineOracle('reference', {
              async onTurn(c) {
                await c.writeFile('done.txt', 'yes')
                return 'Done.'
              },
            }),
            defineOracle('empty', {
              expect: { fail: ['ok'] },
              onTurn: () => 'Skipped.',
            }),
          ],
          task: async (c) => { await c.send('do work') },
        })
      `,
      'evals/other.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('ok', { grade: () => true })],
          oracles: [defineOracle('reference', { onTurn: () => 'ok' })],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })

    // `--oracle evals/compared.eval.ts` treats the file path as a positional filter, not an oracle name!
    const fileArg = await runCli(p.dir, ['run', '--oracle', 'evals/compared.eval.ts'])
    assert.equal(fileArg.code, 0, `expected exit 0:\n${fileArg.stdout}\n${fileArg.stderr}`)
    const fileRec = latestRecord(p.dir)
    assert.equal(fileRec.evals.length, 1)
    assert.equal(fileRec.evals[0]!.id, 'compared')
    // 2 oracles × 2 environments (base + variant) = 4 cells, 1 trial each by default (not 5!), no compare variants.
    assert.equal(fileRec.evals[0]!.cells.length, 4)
    assert.equal(
      fileRec.evals[0]!.cells.every((c) => c.trials === 1 && c.role !== 'variant'),
      true,
    )
    assert.equal(fileRec.evals[0]!.questions, undefined)

    // `--trials 2` overrides the oracle default of 1.
    const multiTrial = await runCli(p.dir, [
      'run',
      '--oracle',
      'reference',
      '--trials',
      '2',
      'evals/other.eval.ts',
    ])
    assert.equal(multiTrial.code, 0, `expected exit 0:\n${multiTrial.stdout}\n${multiTrial.stderr}`)
    assert.equal(latestRecord(p.dir).evals[0]!.cells[0]!.trials, 2)

    // Suite with `oracle: ['reference']` activates oracle mode.
    const suiteRun = await runCli(p.dir, ['run', '--suite', 'onlyRef', 'evals/other.eval.ts'])
    assert.equal(suiteRun.code, 0, `expected exit 0:\n${suiteRun.stdout}\n${suiteRun.stderr}`)
    const suiteRec = latestRecord(p.dir)
    assert.equal(suiteRec.oracle, true)
    assert.deepEqual(suiteRec.invocation?.oracle, ['reference'])
  })

  test('adding or editing oracles does not change eval fingerprint, and oracle runs stay isolated in history', async () => {
    const baseEval = `
      import { defineEval, defineGrader } from 'reeval'
      export default defineEval({
        graders: [defineGrader('ok', { grade: () => true })],
        task: async (c) => { await c.send('hello') },
      })
    `
    const withOracleEval = `
      import { defineEval, defineGrader, defineOracle } from 'reeval'
      export default defineEval({
        graders: [defineGrader('ok', { grade: () => true })],
        oracles: [
          defineOracle('reference', {
            async onTurn(c) {
              await c.writeFile('a.txt', '1')
              return 'done'
            },
          }),
        ],
        task: async (c) => { await c.send('hello') },
      })
    `
    const p1 = await project('oracle-fp-1', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': baseEval,
    })
    const p2 = await project('oracle-fp-2', {
      'reeval.config.ts': fakeConfig(),
      'evals/a.eval.ts': withOracleEval,
    })

    assert.equal((await runCli(p1.dir, ['run'])).code, 0)
    assert.equal((await runCli(p2.dir, ['run'])).code, 0)
    const r1 = latestRecord(p1.dir)
    const r2 = latestRecord(p2.dir)
    assert.equal(
      r1.evals[0]!.fingerprint,
      r2.evals[0]!.fingerprint,
      'eval fingerprint must not change when adding oracles',
    )
    assert.equal(
      r1.evals[0]!.cells[0]!.fingerprint,
      r2.evals[0]!.cells[0]!.fingerprint,
      'agent cell fingerprint must not change when adding oracles',
    )

    // Run an oracle verification in p2 and verify history DB + baseline picking isolate it.
    assert.equal((await runCli(p2.dir, ['run', '--oracle'])).code, 0)
    const oracleRec = latestRecord(p2.dir)
    assert.equal(oracleRec.oracle, true)

    // Sync history DB and verify derived agent tables exclude the oracle run.
    const db = await openHistoryDb(p2.dir, join(p2.dir, 'evals/.history'))
    try {
      const runRows = db.query('SELECT run_id, oracle FROM runs ORDER BY run_id').rows as Array<{
        run_id: string
        oracle: number
      }>
      assert.equal(runRows.length, 2)
      assert.equal(runRows.find((r) => r.run_id === oracleRec.runId)?.oracle, 1)
      assert.equal(runRows.find((r) => r.run_id === r2.runId)?.oracle, 0)

      const effortRuns = db.query('SELECT DISTINCT run_id FROM effort_m').rows as Array<{
        run_id: string
      }>
      assert.equal(
        effortRuns.some((r) => r.run_id === oracleRec.runId),
        false,
        'oracle run must not appear in agent effort_m',
      )
    } finally {
      db.close()
    }

    // pickBaseline never picks an oracle run as a baseline for an agent run.
    const agentHead = runHeader(r2, false)
    const oracleEntry = runHeader(oracleRec, false)
    const futureAgent = { ...agentHead, runId: '99999999-999999-zzzzzz' }
    const picked = pickBaseline([agentHead, oracleEntry], futureAgent, null)
    assert.equal(picked?.runId, agentHead.runId)
  })

  test('refuses unknown grader name in canary expect.fail and duplicate oracle names', async () => {
    const p1 = await project('oracle-bad-grader', {
      'reeval.config.ts': fakeConfig(),
      'evals/bad.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('real', { grade: () => true })],
          oracles: [defineOracle('bad', { expect: { fail: ['typo'] }, onTurn: () => 'no' })],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })
    const res1 = await runCli(p1.dir, ['run', '--dry-run'])
    assert.equal(res1.code, 2)
    assert.match(res1.stderr + res1.stdout, /typo.*isn't one of this eval's graders/i)

    const p2 = await project('oracle-dup-name', {
      'reeval.config.ts': fakeConfig(),
      'evals/dup.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'
        export default defineEval({
          graders: [defineGrader('real', { grade: () => true })],
          oracles: [
            defineOracle('same', { onTurn: () => 'a' }),
            defineOracle('same', { onTurn: () => 'b' }),
          ],
          task: async (c) => { await c.send('hi') },
        })
      `,
    })
    const res2 = await runCli(p2.dir, ['run', '--dry-run'])
    assert.equal(res2.code, 2)
    assert.match(res2.stderr + res2.stdout, /declares "same" twice/i)
  })

  test('oracle mode needs no agent credentials and supports c.writeFiles(c.directory()) + shell patching', async () => {
    const p = await project('oracle-no-creds', {
      'reeval.config.ts': `
        import { allPass, defineConfig, defineEnvironment } from 'reeval'
        import { cursor } from 'reeval/agent'
        import { fakeSandbox } from 'reeval/sandbox'
        import { fakeJudge } from 'reeval/judge'
        const sandbox = fakeSandbox({ dir: new URL('./sandboxes', import.meta.url) })
        export default defineConfig({
          gate: allPass(),
          agents: cursor({ model: 'composer-2.5' }),
          sandbox,
          environment: defineEnvironment('base', { files: { 'src/app.ts': 'export const n = 1\\n' } }),
          judge: { model: fakeJudge({ score: 1 }) },
        })
      `,
      'solution/src/app.ts': 'export const n = 2\n',
      'evals/patch.eval.ts': `
        import { defineEval, defineGrader, defineOracle } from 'reeval'

        const checksApp = defineGrader('checks-app', {
          files: ['src/app.ts'],
          async grade(c) {
            return (await c.readFile('src/app.ts'))?.includes('n = 2') ?? false
          },
        })

        export default defineEval({
          graders: [checksApp],
          oracles: [
            defineOracle('from-dir', {
              async onTurn(c) {
                await c.writeFiles(c.directory('../solution'))
                return 'Copied solution directory.'
              },
            }),
            defineOracle('via-script', {
              async onTurn(c) {
                const r = await c.exec("sed -i.bak 's/n = 1/n = 2/' src/app.ts && rm -f src/app.ts.bak")
                if (r.exitCode !== 0) throw new Error(r.stderr)
                return 'Patched src/app.ts.'
              },
            }),
          ],
          task: async (c) => { await c.send('Update n to 2') },
        })
      `,
    })

    // No CURSOR_API_KEY in baseEnv: `--oracle` still runs and passes without agent credentials.
    const res = await runCli(p.dir, ['run', '--oracle'])
    assert.equal(res.code, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /oracle:from-dir · passed/)
    assert.match(res.stdout, /oracle:via-script · passed/)
    assert.match(res.stdout, /Oracles: 2 of 2 as expected/)

    // Naming an oracle this eval doesn't declare skips it cleanly.
    const missed = await runCli(p.dir, ['run', '--oracle', 'does-not-exist'])
    assert.equal(missed.code, 0, `expected exit 0:\n${missed.stdout}\n${missed.stderr}`)
    assert.equal(latestRecord(p.dir).evals[0]?.outcome, 'skipped')
  })
})
