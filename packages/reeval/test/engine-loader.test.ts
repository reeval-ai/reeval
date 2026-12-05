// Finding eval files (engine/files.ts) and loading them (engine/loader.ts): TypeScript, ESM and
// CommonJS mixes through jiti, tsconfig checks, and stacks mapped back to the sources.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  filterFiles,
  findEvalFiles,
  isPathPart,
  matchesCell,
  matchesEvalId,
  matchesFilter,
} from '../src/engine/files.ts'
import {
  checkTsconfig,
  loadEvalFile,
  originalStack,
  originalText,
  stripJsonComments,
  syntaxError,
  TsconfigError,
} from '../src/engine/loader.ts'
import { tempDir } from './helpers.ts'

function tree(files: Record<string, string>): string {
  const root = tempDir('loader')
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

/** `path` as a pattern: frames of transformed files say C:/… on Windows, others C:\\…. */
const pathRe = (path: string) =>
  path
    .split(/[\\/]/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\\\/]')

describe('findEvalFiles and filterFiles', () => {
  test('globs include minus exclude, dotfiles included, sorted and absolute', async () => {
    const root = tree({
      'evals/b.eval.ts': '',
      'evals/a.eval.ts': '',
      'evals/.hidden/c.eval.ts': '',
      'evals/.history/old.eval.ts': '',
      'node_modules/x/evals/d.eval.ts': '',
      'other.ts': '',
    })
    const files = await findEvalFiles(
      root,
      ['**/*.eval.ts'],
      ['**/node_modules/**', 'evals/.history/**'],
    )
    assert.deepEqual(
      files.map((f) => relative(root, f).split(sep).join('/')),
      ['evals/.hidden/c.eval.ts', 'evals/a.eval.ts', 'evals/b.eval.ts'],
    )
  })

  test('a path part on disk picks the files under it; an eval file name matches at a segment boundary', () => {
    const root = realpathSync(tempDir('filter-files'))
    const rels = [
      'evals/Greet.eval.ts',
      'evals/skill/add.eval.ts',
      'evals/skills-old/old.eval.ts',
      'evals/sub/skill.eval.ts',
      'other/badd.eval.ts',
      'other/x.eval.ts',
    ]
    for (const rel of rels) {
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      writeFileSync(join(root, rel), '')
    }
    const files = rels.map((rel) => join(root, rel))
    const pick = (...filters: string[]) =>
      filterFiles(files, filters, root).map((file) => relative(root, file).split(sep).join('/'))
    const cwd = process.cwd()
    process.chdir(root)
    try {
      assert.deepEqual(pick(), rels)
      assert.deepEqual(pick('evals/skill'), ['evals/skill/add.eval.ts'])
      assert.deepEqual(pick('evals/sub/'), ['evals/sub/skill.eval.ts'])
      assert.deepEqual(pick(join(root, 'evals/sub')), ['evals/sub/skill.eval.ts'])
      assert.deepEqual(pick(join(root, 'evals/skill/add.eval')), ['evals/skill/add.eval.ts'])
      assert.deepEqual(pick(join(root, 'nowhere')), [])
      assert.deepEqual(pick('add.eval'), ['evals/skill/add.eval.ts'])
      assert.deepEqual(pick('skill/add.eval.ts'), ['evals/skill/add.eval.ts'])
      assert.deepEqual(pick('evals\\skill\\add.eval.ts'), ['evals/skill/add.eval.ts'])
      assert.deepEqual(pick('greet.eval'), ['evals/Greet.eval.ts'])
      assert.deepEqual(pick('nope', 'x.eval'), ['other/x.eval.ts'])
      assert.deepEqual(pick('skill'), [])
      process.chdir(join(root, 'evals'))
      assert.deepEqual(pick('sub'), ['evals/sub/skill.eval.ts'])
      assert.deepEqual(pick('evals/sub'), [])
    } finally {
      process.chdir(cwd)
    }
    assert.equal(isPathPart('add.eval'), true)
    assert.equal(isPathPart('a/b.eval.py'), true)
    assert.equal(isPathPart('no-such-dir'), false)
  })

  test('a name filter matches an eval id by exact match, segment prefix, glob or #case', () => {
    assert.equal(matchesEvalId('foo/bar', 'foo/bar'), true)
    assert.equal(matchesEvalId('foo/bar/baz', 'foo/bar'), true)
    assert.equal(matchesEvalId('foo/bar/baz', 'foo/bar/'), true)
    assert.equal(matchesEvalId('good/child', 'good/'), true)
    assert.equal(matchesEvalId('good/child', 'good'), true)
    assert.equal(matchesEvalId('foo/bigger', 'foo/big'), false)
    assert.equal(matchesEvalId('slow/bigger', 'slow/big'), false)
    assert.equal(matchesEvalId('rated#b', 'rated'), true)
    assert.equal(matchesEvalId('rated#api/v1', 'rated'), true)
    assert.equal(matchesEvalId('skill/add#x', 'skill/add'), true)
    assert.equal(matchesEvalId('skill/add#x', 'skill'), true)
    assert.equal(matchesEvalId('rated-other', 'rated'), false)
    assert.equal(matchesEvalId('rated-other#b', 'rated'), false)
    assert.equal(matchesEvalId('skill/add-other#x', 'skill/add'), false)
    assert.equal(matchesEvalId('rated#b', 'rated#b'), true)
    assert.equal(matchesEvalId('rated#b', 'rated#c'), false)
    assert.equal(matchesEvalId('rated#b/sub', 'rated#b'), false)
    assert.equal(matchesEvalId('rated#b/sub', 'rated#b/sub'), true)
    assert.equal(matchesEvalId('skill/add#x', 'skill/add#xy'), false)
    assert.equal(matchesEvalId('rated#b', 'rated*'), true)
    assert.equal(matchesEvalId('rated#api/v1', 'rated*'), true)
    assert.equal(matchesEvalId('rated#b', '*#b'), true)
    assert.equal(matchesEvalId('rated#b', '*#c'), false)
    assert.equal(matchesEvalId('rated#alpha', 'rated#a*'), true)
    assert.equal(matchesEvalId('rated#beta', 'rated#a*'), false)
    assert.equal(matchesEvalId('skill/add#api/v1', 'skill/*'), true)
    assert.equal(matchesEvalId('rated#b', '{rated,other}'), true)
    assert.equal(matchesEvalId('rated-other#b', '{rated,other}'), false)
    assert.equal(matchesEvalId('rated#a', '!rated'), false)
    assert.equal(matchesEvalId('other#a', '!rated'), true)
    assert.equal(matchesEvalId('rated#api/v1', '!rated*'), false)
    assert.equal(matchesEvalId('rated#a', '!(rated)'), false)
    assert.equal(matchesEvalId('dir/rated#a', 'dir/!(rated)'), false)
    assert.equal(matchesEvalId('dir/other#a', 'dir/!(rated)'), true)
    assert.equal(matchesEvalId('rated#other', 'rated*other'), false)
    assert.equal(matchesEvalId('rated-other#a', 'rated*other'), true)
    assert.equal(matchesEvalId('rated#1', 'rated?1'), false)
    assert.equal(matchesEvalId('a#b', 'a??'), false)
    assert.equal(matchesEvalId('other', 'rated*'), false)
    assert.equal(matchesEvalId('evals/a.eval.ts › rated [b]', 'rated'), true)
    assert.equal(matchesEvalId('evals/a.eval.ts › rated [b]', 'rated/'), true)
    assert.equal(matchesEvalId('evals/tree.eval.ts › good › child', 'good/'), true)
    assert.equal(matchesEvalId('skill', 'skills-old/old'), false)
    assert.equal(matchesEvalId('skill/add', 'skill/ad'), false)
    assert.equal(matchesEvalId('slow/big', 'slow/big*'), true)
    assert.equal(matchesFilter({ id: 'foo/bar' }, 'foo'), true)
    assert.equal(matchesFilter({ id: 'x' }, 'h/skill/s'), false, 'a cell key is not an id')
  })

  test('--cell matches a cell key or cell#n exactly', () => {
    const trial = { cell: { key: 'fake/-/fake' }, n: 2 }
    assert.equal(matchesCell(trial, 'fake/-/fake'), true)
    assert.equal(matchesCell(trial, 'fake/-/fake#2'), true)
    assert.equal(matchesCell(trial, 'fake#2'), false)
    assert.equal(matchesCell(undefined, 'fake'), false)
  })
})

describe('loadEvalFile', () => {
  test('TypeScript, ESM, CommonJS, JSON, .mts and .cts, extensionless and circular imports, top-level await', async () => {
    const root = tree({
      'evals/main.eval.ts': `import { a, fromB } from './circ-a'
import cjs, { named } from './lib.cjs'
import data from './data.json'
import { m } from './mod.mts'
import c from './cmod.cts'
import { createRequire } from 'node:module'
enum Color { Red = 1 }
const req = createRequire(import.meta.url)
const waited = await new Promise((r) => setTimeout(() => r('tla'), 5))
export const out = { a, fromB: fromB(), cjs, named, data, m, c, waited, req: req('./lib.cjs').named, color: Color.Red, url: import.meta.url.startsWith('file:') }
`,
      'evals/circ-a.ts':
        "import { b } from './circ-b'\nexport const a = 'A'\nexport function fromB() { return b() }\n",
      'evals/circ-b.ts':
        "import { a } from './circ-a'\nexport function b() { return 'B sees ' + a }\n",
      'evals/lib.cjs': "module.exports = { named: 'N', kind: 'cjs' }\n",
      'evals/data.json': '{ "k": 1 }\n',
      'evals/mod.mts': "export const m: string = 'mts'\n",
      'evals/cmod.cts':
        "const sync: string = require('./required.ts').value\nexport = 'cts' + sync.length\n",
      'evals/required.ts': "export const value: string = ''\n",
    })
    const loaded = (await loadEvalFile(join(root, 'evals/main.eval.ts'), root)) as { out: unknown }
    assert.deepEqual(loaded.out, {
      a: 'A',
      fromB: 'B sees A',
      cjs: { named: 'N', kind: 'cjs' },
      named: 'N',
      data: { k: 1 },
      m: 'mts',
      c: 'cts0',
      waited: 'tla',
      req: 'N',
      color: 1,
      url: true,
    })
  })

  test('reloading the same file re-executes the file and its local helpers without stale cache', async () => {
    for (const pkg of [undefined, '{"type":"module"}\n']) {
      const root = tree({
        ...(pkg ? { 'package.json': pkg } : {}),
        'evals/helper.ts': 'export const value: number = 1\n',
        'evals/reload.eval.ts': `import { value } from './helper.ts'
;(globalThis as { __reloadCount?: number }).__reloadCount =
  ((globalThis as { __reloadCount?: number }).__reloadCount ?? 0) + 1
export const out = { value, count: (globalThis as { __reloadCount?: number }).__reloadCount }
`,
      })
      const file = join(root, 'evals/reload.eval.ts')
      ;(globalThis as { __reloadCount?: number }).__reloadCount = 0
      try {
        const first = (await loadEvalFile(file, root)) as { out: { value: number; count: number } }
        writeFileSync(join(root, 'evals/helper.ts'), 'export const value: number = 2\n')
        const second = (await loadEvalFile(file, root)) as { out: { value: number; count: number } }
        assert.deepEqual(first.out, { value: 1, count: 1 })
        assert.deepEqual(second.out, { value: 2, count: 2 })
      } finally {
        delete (globalThis as { __reloadCount?: number }).__reloadCount
      }
    }
  })

  test("tsconfig paths don't resolve, as under Vite: the import fails loudly", async () => {
    const root = tree({
      'tsconfig.json':
        '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["src/*"] } } }',
      'src/lib.ts': 'export const lib = 1\n',
      'evals/p.eval.ts': "import { lib } from '@lib/lib'\nexport { lib }\n",
    })
    await assert.rejects(loadEvalFile(join(root, 'evals/p.eval.ts'), root), /@lib\/lib/)
  })

  test('a syntax error names the file and position, with a code frame', async () => {
    const root = tree({ 'evals/bad.eval.ts': "const x = 1\nevaluate('f' async () => {})\n" })
    await assert.rejects(loadEvalFile(join(root, 'evals/bad.eval.ts'), root), (error: Error) => {
      assert.equal(error.name, 'SyntaxError')
      assert.match(
        error.message,
        /^Unexpected token, expected "," \(evals\/bad\.eval\.ts:2:14\)\n {2}1\| const x = 1\n/,
      )
      return true
    })
    // Anything else passes through unchanged.
    await assert.rejects(
      loadEvalFile(join(root, 'evals/missing.eval.ts'), root),
      (e: Error) => e.name !== 'SyntaxError',
    )
  })

  test("a missing import reads as Vite's did: which module, imported from where", async () => {
    const root = tree({
      'evals/m.eval.ts': "import './nope.ts'\n",
      'evals/throws.eval.ts':
        "throw Object.assign(new Error('odd'), { code: 'MODULE_NOT_FOUND' })\n",
    })
    await assert.rejects(
      loadEvalFile(join(root, 'evals/m.eval.ts'), root),
      (e: Error) =>
        e.message ===
        `Cannot find module './nope.ts' imported from ${join(root, 'evals/m.eval.ts')}`,
    )
    await assert.rejects(loadEvalFile(join(root, 'evals/throws.eval.ts'), root), /^Error: odd$/)
    const other = tree({
      'evals/nothing.eval.ts': 'throw undefined\n',
      'evals/nothing-jiti.eval.ts': 'enum _ { A }\nthrow undefined\n',
    })
    await assert.rejects(
      loadEvalFile(join(other, 'evals/nothing.eval.ts'), other),
      (e) => e === undefined,
    )
    await assert.rejects(
      loadEvalFile(join(other, 'evals/nothing-jiti.eval.ts'), other),
      (e) => e === undefined,
    )
  })

  test("loading leaves Error.prepareStackTrace as it was: Babel's hook breaks Bun's", () => {
    // Babel installs its hook once per process, so this needs a process where nothing has loaded.
    // `enum` triggers the jiti/Babel fallback so Babel's hook actually runs.
    const root = tree({ 'evals/x.eval.ts': 'enum E { A = 1 }\nexport const x: number = E.A\n' })
    const loader = pathToFileURL(join(import.meta.dirname, '../src/engine/loader.ts')).href
    const script = `import { loadEvalFile } from ${JSON.stringify(loader)}
const own = () => 'own'
Error.prepareStackTrace = own
await loadEvalFile(${JSON.stringify(join(root, 'evals/x.eval.ts'))}, ${JSON.stringify(root)})
process.stdout.write(String(Error.prepareStackTrace === own))`
    const r = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
      { encoding: 'utf8', timeout: 60_000 },
    )
    assert.equal(r.stderr, '')
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'true')
  })

  test('erasable TypeScript loads natively in ESM packages and .mts without stderr warnings, falling back on typeless/CJS', () => {
    const esmRoot = tree({
      'package.json': '{"type":"module"}\n',
      'evals/plain.eval.ts': 'export const add = (a: number, b: number): number => a + b\n',
    })
    const mtsRoot = tree({
      'evals/explicit.eval.mts': 'export const add = (a: number, b: number): number => a + b\n',
    })
    const typelessRoot = tree({
      'package.json': '{}\n',
      'evals/typeless.eval.ts': 'export const add = (a: number, b: number): number => a + b\n',
    })
    const cjsRoot = tree({
      'package.json': '{"type":"commonjs"}\n',
      'evals/cjs.eval.ts': 'export const add = (a: number, b: number): number => a + b\n',
    })
    const loader = pathToFileURL(join(import.meta.dirname, '../src/engine/loader.ts')).href
    const jitiMod = pathToFileURL(join(import.meta.dirname, '../src/jiti.ts')).href
    const script = `import { loadEvalFile, originalText } from ${JSON.stringify(loader)}
import { transformedFiles } from ${JSON.stringify(jitiMod)}
const esmFile = ${JSON.stringify(join(esmRoot, 'evals/plain.eval.ts'))}
const esm = await loadEvalFile(esmFile, ${JSON.stringify(esmRoot)})
const orig = originalText(String(esm.add), esmFile)
const afterEsm = transformedFiles.size
const mts = await loadEvalFile(${JSON.stringify(join(mtsRoot, 'evals/explicit.eval.mts'))}, ${JSON.stringify(mtsRoot)})
const afterMts = transformedFiles.size
const typeless = await loadEvalFile(${JSON.stringify(join(typelessRoot, 'evals/typeless.eval.ts'))}, ${JSON.stringify(typelessRoot)})
const afterTypeless = transformedFiles.size
const cjs = await loadEvalFile(${JSON.stringify(join(cjsRoot, 'evals/cjs.eval.ts'))}, ${JSON.stringify(cjsRoot)})
const afterCjs = transformedFiles.size
process.stdout.write(JSON.stringify({
  sums: [esm.add(2, 3), mts.add(2, 3), typeless.add(2, 3), cjs.add(2, 3)],
  orig,
  afterEsm,
  afterMts,
  afterTypeless,
  afterCjs,
}))`
    // Run without --no-warnings to verify zero MODULE_TYPELESS_PACKAGE_JSON, CJS, or stripTypeScriptTypes warnings.
    const r = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      { encoding: 'utf8', timeout: 60_000 },
    )
    assert.equal(r.stderr, '')
    assert.equal(r.status, 0)
    const out = JSON.parse(r.stdout) as {
      sums: number[]
      orig: string
      afterEsm: number
      afterMts: number
      afterTypeless: number
      afterCjs: number
    }
    assert.deepEqual(out.sums, [5, 5, 5, 5])
    assert.equal(out.orig, '(a: number, b: number): number => a + b')
    assert.equal(out.afterEsm, 0)
    assert.equal(out.afterMts, 0)
    assert.ok(out.afterTypeless > 0)
    assert.ok(out.afterCjs > out.afterTypeless)
  })

  test('runtime SyntaxError and dynamic ERR_MODULE_NOT_FOUND do not fall back or re-run side effects', async () => {
    const root = tree({ 'package.json': '{"type":"module"}\n', 'evals/.keep': '' })
    const syntaxLog = join(root, 'syntax.log')
    const dynLog = join(root, 'dyn.log')
    writeFileSync(
      join(root, 'evals/runtime-syntax.eval.ts'),
      `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(syntaxLog)}, 'ran\\n')\nJSON.parse('{')\n`,
    )
    writeFileSync(
      join(root, 'evals/runtime-dyn.eval.ts'),
      `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(dynLog)}, 'ran\\n')\nawait import('./does-not-exist.ts')\n`,
    )
    await assert.rejects(
      loadEvalFile(join(root, 'evals/runtime-syntax.eval.ts'), root),
      SyntaxError,
    )
    await assert.rejects(loadEvalFile(join(root, 'evals/runtime-dyn.eval.ts'), root), {
      code: 'ERR_MODULE_NOT_FOUND',
    })
    assert.equal(readFileSync(syntaxLog, 'utf8'), 'ran\n')
    assert.equal(readFileSync(dynLog, 'utf8'), 'ran\n')
  })

  test('non-type interface imports, .cts export default, and .cjs syntax errors fall back to jiti cleanly', async () => {
    const root = tree({
      'package.json': '{"type":"module"}\n',
      'evals/types.ts': 'export interface Foo { n: number }\nexport const real = 42\n',
      'evals/iface.eval.ts':
        "import { Foo, real } from './types.ts'\nconst v: Foo = { n: real }\nexport const out = v.n\n",
      'evals/cts.eval.cts': 'const n: number = 7\nexport default n\n',
      'evals/bad.eval.cjs': 'const x = (\n',
    })
    const iface = (await loadEvalFile(join(root, 'evals/iface.eval.ts'), root)) as { out: number }
    assert.equal(iface.out, 42)
    const cts = (await loadEvalFile(join(root, 'evals/cts.eval.cts'), root)) as { default: number }
    assert.equal(cts.default, 7)
    await assert.rejects(loadEvalFile(join(root, 'evals/bad.eval.cjs'), root), (error: Error) => {
      assert.equal(error.name, 'SyntaxError')
      assert.match(error.message, /\(evals\/bad\.eval\.cjs:/)
      return true
    })
  })

  test('loadConfig loads ESM TypeScript configs natively with zero warnings, falls back for enums/typeless/.cts, and reloads symlinked CJS', () => {
    const root = tree({
      'package.json': '{"type":"module"}\n',
      'reeval.config.ts': 'const n: number = 2\nexport default { trials: n }\n',
      'enum.config.ts': 'enum T { N = 3 }\nexport default { trials: T.N }\n',
      'cts.config.cts': 'const n: number = 7\nexport default { trials: n }\n',
      'real/reeval.config.cjs': 'module.exports = { trials: 5 }\n',
    })
    symlinkSync(join(root, 'real'), join(root, 'link'))
    const typelessRoot = tree({
      'package.json': '{}\n',
      'reeval.config.ts': 'const n: number = 4\nexport default { trials: n }\n',
    })
    const configMod = pathToFileURL(join(import.meta.dirname, '../src/config.ts')).href
    const jitiMod = pathToFileURL(join(import.meta.dirname, '../src/jiti.ts')).href
    const linkCfg = join(root, 'link/reeval.config.cjs')
    const realCfg = join(root, 'real/reeval.config.cjs')
    const script = `import { writeFileSync } from 'node:fs'
import { loadConfig } from ${JSON.stringify(configMod)}
import { transformedFiles } from ${JSON.stringify(jitiMod)}
const a = await loadConfig(${JSON.stringify(join(root, 'reeval.config.ts'))}, ${JSON.stringify(root)})
const afterPlain = transformedFiles.size
const b = await loadConfig(${JSON.stringify(join(root, 'enum.config.ts'))}, ${JSON.stringify(root)})
const afterEnum = transformedFiles.size
const c = await loadConfig(${JSON.stringify(typelessRoot + '/reeval.config.ts')}, ${JSON.stringify(typelessRoot)})
const cts = await loadConfig(${JSON.stringify(join(root, 'cts.config.cts'))}, ${JSON.stringify(root)})
const d1 = await loadConfig(${JSON.stringify(linkCfg)}, ${JSON.stringify(join(root, 'link'))})
writeFileSync(${JSON.stringify(realCfg)}, 'module.exports = { trials: 6 }\\n')
const d2 = await loadConfig(${JSON.stringify(linkCfg)}, ${JSON.stringify(join(root, 'link'))})
process.stdout.write(JSON.stringify({ a: a.trials, afterPlain, b: b.trials, afterEnum, c: c.trials, cts: cts.trials, d1: d1.trials, d2: d2.trials }))`
    const r = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', script],
      { encoding: 'utf8', timeout: 60_000 },
    )
    assert.equal(r.stderr, '')
    assert.equal(r.status, 0)
    const out = JSON.parse(r.stdout) as {
      a: number
      afterPlain: number
      b: number
      afterEnum: number
      c: number
      cts: number
      d1: number
      d2: number
    }
    assert.equal(out.a, 2)
    assert.equal(out.afterPlain, 0)
    assert.equal(out.b, 3)
    assert.ok(out.afterEnum > 0)
    assert.equal(out.c, 4)
    assert.equal(out.cts, 7)
    assert.equal(out.d1, 5)
    assert.equal(out.d2, 6)
  })

  test('syntaxError reads only jiti parse errors, and still reports one whose file is gone', () => {
    assert.equal(syntaxError(new Error('other'), '/'), undefined)
    assert.equal(syntaxError(undefined, '/'), undefined)
    const gone = syntaxError(new Error('ParseError: Bad  \n /nowhere/x.ts:3:0'), '/nowhere')
    assert.equal(gone?.message, 'Bad (x.ts:3:1)')
  })
})

describe('checkTsconfig', () => {
  test('no tsconfig, or valid JSON with comments and trailing commas, passes', () => {
    checkTsconfig(tree({ 'a/x.ts': '' }), '/')
    const root = tree({
      'tsconfig.json':
        '{\n  // strict\n  "compilerOptions": { "strict": true, /* on */ },\n  "include": ["**/*.ts",],\n}\n',
    })
    checkTsconfig(root, root)
  })

  test('a tsconfig saved with a UTF-8 BOM passes, as tsc reads it', () => {
    const root = tree({
      'tsconfig.json': '\uFEFF{ "extends": "./base.json" }',
      'base.json': '\uFEFF{ "compilerOptions": { "strict": true } }',
    })
    checkTsconfig(root, root)
  })

  test('a tsconfig that extends a missing file fails, naming it', () => {
    const root = tree({ 'tsconfig.json': '{ "extends": "../../tsconfig.base.json" }' })
    assert.throws(
      () => checkTsconfig(root, root),
      (e: Error) =>
        e instanceof TsconfigError &&
        e.message === "Failed to load tsconfig '../../tsconfig.base.json': Tsconfig not found",
    )
  })

  test("a tsconfig that isn't JSON fails, naming it and why", () => {
    const root = tree({ 'tsconfig.json': '{ bad json' })
    assert.throws(
      () => checkTsconfig(join(root), root),
      /^TsconfigError: Failed to load tsconfig 'tsconfig\.json': Expected property name/,
    )
  })

  test('any other tsconfig error fails too', () => {
    const root = tree({ 'tsconfig.json': '{ "extends": 5 }' })
    assert.throws(() => checkTsconfig(root, root), /^TsconfigError: Failed to load tsconfig: /)
  })

  test('stripJsonComments leaves strings alone', () => {
    const text = String.raw`{ "a": "x // y", "b": "q\"/*" /* c */, "c": [1,], } // end`
    assert.deepEqual(JSON.parse(stripJsonComments(text)), { a: 'x // y', b: 'q"/*', c: [1] })
    assert.equal(stripJsonComments('1 /* open'), '1  ')
    assert.equal(stripJsonComments('"unterminated'), '"unterminated')
  })
})

describe('originalStack', () => {
  test("frames in files jiti transformed point at the source, calls at the callee's name", async () => {
    const root = tree({
      'evals/helper.ts':
        'type T = { a: number }\nexport function boom(): never {\n  throw new Error("boom")\n}\n',
      'evals/main.ts': `import { boom } from './helper'
export function run(): void {
  const t: { n: number } = { n: 1 }
  void t
  boom()
}
`,
    })
    const { run } = (await loadEvalFile(join(root, 'evals/main.ts'), root)) as { run: () => void }
    let stack = ''
    try {
      run()
    } catch (error) {
      stack = originalStack((error as Error).stack ?? '')
    }
    assert.match(stack, new RegExp(`at boom \\(${pathRe(join(root, 'evals/helper.ts'))}:3:9\\)`))
    assert.match(stack, new RegExp(`at run \\(${pathRe(join(root, 'evals/main.ts'))}:5:3\\)`))
    // Edited since it loaded, down to one line: the position is kept as mapped.
    writeFileSync(join(root, 'evals/helper.ts'), '// gone\n')
    let again = ''
    try {
      run()
    } catch (error) {
      again = originalStack((error as Error).stack ?? '')
    }
    assert.match(again, new RegExp(`at boom \\(${pathRe(join(root, 'evals/helper.ts'))}:3:9\\)`))
  })

  test('other frames, unmapped positions and line 1 are handled', async () => {
    const root = tree({
      'evals/one.ts': 'export const f = () => { throw new Error("x") }; enum _ { A }\n',
    })
    const file = join(root, 'evals/one.ts')
    const { f } = (await loadEvalFile(file, root)) as { f: () => void }
    let raw = ''
    try {
      f()
    } catch (error) {
      raw = (error as Error).stack ?? ''
    }
    assert.match(originalStack(raw), new RegExp(`${pathRe(file)}:1:32`))
    assert.equal(originalStack('    at x (/elsewhere.js:1:1)'), '    at x (/elsewhere.js:1:1)')
    assert.equal(originalStack(`    at ${file}:999:1`), `    at ${file}:999:1`)
    assert.equal(originalStack(`    at ${file}:1:3`), `    at ${file}:1:3`, "in jiti's wrapper")
    rmSync(file)
    writeFileSync(file, '')
    assert.match(
      originalStack(raw),
      new RegExp(`${pathRe(file)}:1:`),
      'a file edited since it loaded',
    )
    rmSync(file)
    assert.throws(() => originalStack(raw), /ENOENT/)
  })

  test('native ESM frames strip file:// URLs (including async frames) and ignore malformed URLs', async () => {
    const root = tree({
      'package.json': '{"type":"module"}\n',
      'evals/native.ts': 'export const boom = (): never => {\n  throw new Error("native")\n}\n',
    })
    const file = join(root, 'evals/native.ts')
    const { boom } = (await loadEvalFile(file, root)) as { boom: () => void }
    let raw = ''
    try {
      boom()
    } catch (error) {
      raw = (error as Error).stack ?? ''
    }
    assert.match(raw, /file:\/\//)
    const mapped = originalStack(raw)
    assert.match(mapped, new RegExp(`at boom \\(${pathRe(file)}:2:9\\)`))
    assert.doesNotMatch(mapped, /file:\/\//)
    const asyncFrame = `    at async ${pathToFileURL(file).href}:2:9`
    assert.equal(originalStack(asyncFrame), `    at async ${file}:2:9`)
    const badUrl = '    at file://%bad/path.ts:1:1'
    assert.equal(originalStack(badUrl), badUrl)
  })
})

describe('originalText', () => {
  test("a function's text is its file's, whatever the transform renamed", async () => {
    const body = `async (c: { send(s: string): void }) => {
    c.send(prompt)
  }`
    const multiline = `(
  x: number
): {
  a: string
} => ({ a: String(x) })`
    const emoji = '(x: "🚀"): number => x.length'
    const root = tree({
      'evals/helpers.ts': "export const prompt = 'go'\n",
      'x/helpers.ts': "export const other = 'x'\nexport const pick = (n: number) => n * 2\n",
      'evals/main.ts': `import { other } from '../x/helpers'
import { prompt } from './helpers'
export const fns = {
  other: () => other,
  body: ${body},
  word: (n: number) => n,
  text: () => 'a string',
}
`,
      'esm/package.json': '{"type":"module"}\n',
      'esm/plain.mjs': 'export const plainJs = () => 99\n',
      'esm/helper.ts': `// import './ghost.ts'
export const emojiFn = ${emoji}
export const multiFn = ${multiline}
export const helperFn = (n: number): number => n * 3
`,
      'esm/main.ts': `import { emojiFn, helperFn, multiFn } from './helper.ts'
import { plainJs } from './plain.mjs'
export const load = () => import('./helper.ts')
export { emojiFn, helperFn, multiFn, plainJs }
export const nativeMain = (v: string): string => v
`,
    })
    const file = join(root, 'evals/main.ts')
    const helpersFile = join(root, 'x/helpers.ts')
    const esmMain = join(root, 'esm/main.ts')
    const { fns } = (await loadEvalFile(file, root)) as { fns: Record<string, () => void> }
    const { pick } = (await loadEvalFile(helpersFile, root)) as { pick: () => void }
    const native = (await loadEvalFile(esmMain, root)) as {
      emojiFn: () => void
      helperFn: () => void
      multiFn: () => void
      plainJs: () => void
      nativeMain: () => void
    }
    assert.match(String(fns.body), /_helpers2\.prompt/, 'the transform renamed the import')
    assert.equal(originalText(String(fns.body), file), body)
    assert.equal(originalText(String(fns.word), file), '(n: number) => n')
    assert.equal(originalText(String(fns.text)), "() => 'a string'")
    assert.equal(originalText(String(pick), file), '(n: number) => n * 2', 'found in another file')
    assert.equal(originalText(String(native.nativeMain), esmMain), '(v: string): string => v')
    assert.equal(originalText(String(native.helperFn), esmMain), '(n: number): number => n * 3')
    assert.equal(originalText(String(native.emojiFn), esmMain), emoji)
    assert.equal(originalText(String(native.multiFn), esmMain), multiline)
    assert.equal(originalText(String(native.plainJs), esmMain), '() => 99')
    assert.equal(originalText(String(native.nativeMain)), '(v: string): string => v')
    assert.equal(originalText('() => "nowhere"', file), undefined)
    assert.equal(originalText(String(pick), join(root, 'not-loaded.ts')), '(n: number) => n * 2')
  })
})
