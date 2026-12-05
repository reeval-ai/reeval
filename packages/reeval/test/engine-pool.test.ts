// The main process's side of a worker (engine/pool.ts): forking, the handshake, finding the
// project's own worker entry, and running files a few at a time.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { loadConfig } from '../src/config.ts'
import {
  describeExit,
  eachLimited,
  forkWorker,
  handshake,
  inProcessWorker,
  isOwnWorkerEntry,
  isSamePath,
  workerEntry,
} from '../src/engine/pool.ts'
import { PROTOCOL } from '../src/engine/protocol.ts'
import { UsageError } from '../src/errors.ts'
import { DIST_DIR } from '../src/root.ts'
import { fakeConfig, pkgRoot, tempDir } from './helpers.ts'

function script(body: string): string {
  const file = join(tempDir('pool'), 'worker.mjs')
  writeFileSync(file, body)
  return file
}

describe('forkWorker and handshake', () => {
  test('a worker says hello in our protocol, talks both ways, writes output and exits', async () => {
    const entry = script(`
process.send({ t: 'hello', protocol: ${PROTOCOL} })
process.on('message', (m) => {
  console.log('stdout text')
  console.error('stderr text')
  process.send({ t: 'done', echo: m.t, argv: process.argv.slice(2) }, () => process.exit(0))
})
`)
    const worker = forkWorker(entry, tempDir('cwd'))
    const messages: unknown[] = []
    const output: string[] = []
    worker.onMessage((m) => messages.push(m))
    worker.onOutput((stream, text) => output.push(`${stream}:${text}`))
    await handshake(worker, entry)
    worker.send({ t: 'cancel' })
    assert.deepEqual(await worker.exited, { code: 0, signal: null })
    worker.send({ t: 'cancel' })
    assert.deepEqual(messages.at(-1), { t: 'done', echo: 'cancel', argv: ['__worker'] })
    assert.deepEqual(output.sort(), ['stderr:stderr text\n', 'stdout:stdout text\n'])
  })

  test("messages cross as JSON: what JSON can't carry arrives as JSON has it", async () => {
    const entry = script(`
process.send({ t: 'hello', protocol: ${PROTOCOL} })
process.on('message', (m) => {
  process.send({ t: 'echo', got: m, at: new Date(0), gone: undefined, n: NaN }, () => process.exit(0))
})
`)
    const worker = forkWorker(entry, tempDir('cwd'))
    const messages: unknown[] = []
    worker.onMessage((m) => messages.push(m))
    await handshake(worker, entry)
    worker.send({ t: 'grant', id: 'l1' })
    await worker.exited
    assert.deepEqual(messages.at(-1), {
      t: 'echo',
      got: { t: 'grant', id: 'l1' },
      at: '1970-01-01T00:00:00.000Z',
      n: null,
    })
  })

  test('after done the main process closes the channel; a worker that stays up is killed', async () => {
    const leaves = script(`
process.send({ t: 'hello', protocol: ${PROTOCOL} })
process.on('message', () => process.send({ t: 'result', index: 0 }, () => process.send({ t: 'done' })))
process.on('disconnect', () => process.exit(0))
`)
    const worker = forkWorker(leaves, tempDir('cwd'))
    const messages: string[] = []
    worker.onMessage((m) => messages.push(m.t))
    await handshake(worker, leaves)
    worker.send({ t: 'cancel' })
    assert.deepEqual(await worker.exited, { code: 0, signal: null })
    assert.deepEqual(messages, ['hello', 'result', 'done'])

    const stays = script(`
process.send({ t: 'hello', protocol: ${PROTOCOL} })
process.on('message', () => process.send({ t: 'done' }))
process.on('disconnect', () => {})
setInterval(() => {}, 1000)
`)
    const stuck = forkWorker(stays, tempDir('cwd'))
    await handshake(stuck, stays)
    stuck.send({ t: 'cancel' })
    assert.equal((await stuck.exited).signal, 'SIGKILL')
  })

  test('a worker in another protocol is refused and killed', async () => {
    const entry = script(
      `process.send({ t: 'hello', protocol: ${PROTOCOL + 1} }); setInterval(() => {}, 1000)`,
    )
    const worker = forkWorker(entry, tempDir('cwd'))
    await assert.rejects(handshake(worker, entry), (e: Error) => {
      assert.ok(e instanceof UsageError)
      assert.match(
        e.message,
        new RegExp(
          `engine protocol ${PROTOCOL + 1}, but this reeval speaks ${PROTOCOL}\\. Run the project's own reeval, e\\.g\\. npx reeval\\.`,
        ),
      )
      return true
    })
    assert.equal((await worker.exited).signal, 'SIGKILL')
  })

  test('a worker that dies before hello fails the handshake; other messages wait for hello', async () => {
    const entry = script(`process.send({ t: 'log', text: 'early' }, () => process.exit(7))`)
    const worker = forkWorker(entry, tempDir('cwd'))
    await assert.rejects(
      handshake(worker, entry),
      /the worker exited before it started \(exit code 7\)/,
    )
    assert.equal(describeExit({ code: null, signal: 'SIGTERM' }), 'signal SIGTERM')
  })
})

test("reeval __worker, which isn't a command, refuses to start without the engine", () => {
  const r = spawnSync(process.execPath, [join(DIST_DIR, 'cli.js'), '__worker'], {
    encoding: 'utf8',
  })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /reeval __worker is the process reeval starts for each eval file/)
})

describe('workerEntry', () => {
  test("the project's own copy of reeval, when it has a CLI; else this reeval's", () => {
    const root = tempDir('entry')
    const pkg = join(root, 'node_modules/reeval')
    mkdirSync(join(pkg, 'dist'), { recursive: true })
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: 'reeval', exports: { './package.json': './package.json' } }),
    )
    assert.equal(workerEntry(root, ['reeval', 'reeval']), join(DIST_DIR, 'cli.js'))
    writeFileSync(join(pkg, 'dist/cli.js'), '')
    assert.equal(workerEntry(root, ['reeval', 'reeval']), join(pkg, 'dist/cli.js'))
    assert.equal(workerEntry(tempDir('none'), ['reeval']), join(DIST_DIR, 'cli.js'))
  })

  test('isOwnWorkerEntry identifies this package through symlinks and rejects other copies or missing files', () => {
    const own = join(DIST_DIR, 'cli.js')
    assert.equal(isOwnWorkerEntry(own), true)

    const root = tempDir('own-entry')
    const linked = join(root, 'linked')
    try {
      symlinkSync(pkgRoot, linked)
    } catch {
      symlinkSync(pkgRoot, linked, 'junction')
    }
    assert.equal(isOwnWorkerEntry(join(linked, 'dist/cli.js')), true)

    const other = join(root, 'other-cli.js')
    writeFileSync(other, '')
    assert.equal(isOwnWorkerEntry(other), false)
    assert.equal(isOwnWorkerEntry(join(root, 'missing-cli.js')), false)
    assert.equal(isSamePath(root, root), true)
    const dirLink = join(tempDir('same-link'), 'link')
    try {
      symlinkSync(root, dirLink)
    } catch {
      symlinkSync(root, dirLink, 'junction')
    }
    assert.equal(isSamePath(dirLink, root), true)
    assert.equal(isSamePath(root, join(root, 'missing')), false)
  })
})

describe('inProcessWorker', () => {
  test('speaks the protocol in-process, resolves exited without exiting the host, and ignores late sends', async () => {
    const root = tempDir('in-proc')
    const entry = join(DIST_DIR, 'cli.js')
    const worker = inProcessWorker(entry, root)
    worker.onOutput(() => {})
    const messages: string[] = []
    worker.onMessage((m) => messages.push(m.t))
    await handshake(worker, entry)
    assert.deepEqual(messages, ['hello'])

    // Invalid file triggers load-error -> done -> disconnect -> exited({ code: 0, signal: null }).
    worker.send({
      t: 'init',
      file: join(root, 'missing.eval.ts'),
      select: null,
      run: {
        runId: 'ip-1',
        config: { root, include: ['evals/**/*.eval.ts'], history: { dir: join(root, '.h') } },
        stagingDir: join(root, '.reeval/staging/ip-1'),
        concurrency: 1,
        tags: [],
        suite: null,
      } as never,
    })
    assert.deepEqual(await worker.exited, { code: 0, signal: null })
    assert.deepEqual(messages, ['hello', 'load-error', 'done'])
    // Safe no-ops after exit.
    worker.send({ t: 'close' })
    worker.kill()
  })

  test('kill stops an in-process worker both before and after handshake', async () => {
    const root = tempDir('in-proc-kill')
    const entry = join(DIST_DIR, 'cli.js')
    // Kill immediately before dynamic import settles, with a queued send in the same turn.
    const early = inProcessWorker(entry, root)
    early.send({ t: 'cancel' })
    early.kill()
    assert.deepEqual(await early.exited, { code: null, signal: 'SIGKILL' })

    // Kill after handshake while init is in flight: late worker messages are dropped.
    const slowFile = join(root, 'slow.eval.ts')
    writeFileSync(
      slowFile,
      'await new Promise((r) => setTimeout(r, 20)); throw new Error("late")\n',
    )
    const late = inProcessWorker(entry, root)
    const afterKill: string[] = []
    await handshake(late, entry)
    late.onMessage((m) => void afterKill.push(m.t))
    late.send({
      t: 'init',
      file: slowFile,
      select: null,
      run: {
        runId: 'ip-kill',
        config: { root, include: ['evals/**/*.eval.ts'], history: { dir: join(root, '.h') } },
        stagingDir: join(root, '.reeval/staging/ip-kill'),
        concurrency: 1,
        tags: [],
        suite: null,
      } as never,
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    late.kill()
    assert.deepEqual(await late.exited, { code: null, signal: 'SIGKILL' })
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(afterKill, [])
  })

  test('captures unhandledRejection in-process as an unhandled message and restores host listeners on exit', async () => {
    const root = tempDir('in-proc-unhandled')
    mkdirSync(join(root, 'evals'), { recursive: true })
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    mkdirSync(join(root, 'sandboxes'), { recursive: true })
    try {
      symlinkSync(pkgRoot, join(root, 'node_modules/reeval'))
    } catch {
      symlinkSync(pkgRoot, join(root, 'node_modules/reeval'), 'junction')
    }
    const configPath = join(root, 'reeval.config.ts')
    writeFileSync(configPath, fakeConfig())
    const file = join(root, 'evals/rej.eval.ts')
    writeFileSync(
      file,
      `import { defineEval } from 'reeval'
export default defineEval({
  async task() {
    void Promise.reject(new Error('stray in-process rejection'))
    await new Promise((r) => setTimeout(r, 20))
  },
})
`,
    )
    const config = await loadConfig(configPath)
    const beforeRej = process.listeners('unhandledRejection')
    const beforeExc = process.listeners('uncaughtException')
    const entry = join(DIST_DIR, 'cli.js')
    const worker = inProcessWorker(entry, root)
    const unhandled: string[] = []
    worker.onMessage((m) => {
      if (m.t === 'request') worker.send({ t: 'grant', id: m.id })
      if (m.t === 'call') worker.send({ t: 'reply', id: m.id, body: {} })
      if (m.t === 'unhandled') unhandled.push(String(m.error.message))
    })
    await handshake(worker, entry)
    worker.send({
      t: 'init',
      file,
      select: [0],
      run: {
        runId: 'ip-rej',
        config,
        stagingDir: join(root, '.reeval/staging/ip-rej'),
        concurrency: 1,
        tags: [],
        suite: null,
      } as never,
    })
    assert.deepEqual(await worker.exited, { code: 0, signal: null })
    assert.deepEqual(unhandled, ['stray in-process rejection'])
    assert.deepEqual(process.listeners('unhandledRejection'), beforeRej)
    assert.deepEqual(process.listeners('uncaughtException'), beforeExc)
  })
})

describe('eachLimited', () => {
  test('runs at most the limit at once, in order, and stops when told', async () => {
    let running = 0
    let most = 0
    const seen: number[] = []
    await eachLimited([1, 2, 3, 4, 5], 2, async (n) => {
      running++
      most = Math.max(most, running)
      seen.push(n)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running--
    })
    assert.equal(most, 2)
    assert.deepEqual(seen, [1, 2, 3, 4, 5])
    const stopped: number[] = []
    await eachLimited(
      [1, 2, 3],
      1,
      async (n) => void stopped.push(n),
      () => stopped.length < 2,
    )
    assert.deepEqual(stopped, [1, 2])
    await eachLimited([], 4, async () => assert.fail('nothing to run'))
  })
})
