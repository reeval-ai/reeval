// Checks that hold the hand-written docs and the shipped skill references to the code they
// describe. Each check reads the source of truth (cli-spec.ts, the config contract, the stats
// module, the action, the output goldens, the harness catalog) and fails on a fact the docs get
// wrong or a surface they miss that UNDOCUMENTED (docs-drift-map.mjs) does not name. Each
// UNDOCUMENTED entry's category is proved from the source.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import {
  HELP_DEFAULT_GAPS,
  OTHER_PROGRAMS_FLAGS,
  OUTPUT_FRAGMENTS,
  OUTPUT_PAGES,
  QUOTED_OUTPUT,
  SOURCE_MAP,
  UNDOCUMENTED,
  VARIABLE_FAMILIES,
} from './docs-drift-map.mjs'

const GLOBAL_FLAGS = ['config', 'help', 'version']

/** The text of a file split into lines, each with whether it sits inside a code fence. */
function scan(text) {
  let fence = null
  return text.split(/\r?\n/).map((line, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    const opens = marker && fence === null
    if (marker) fence = fence === null ? marker : marker[0] === fence[0] ? null : fence
    return { line, number: index + 1, code: !marker && fence !== null, fence: !!marker, opens }
  })
}

/** The cells of a Markdown table row, trimmed, or null for a line that isn't one. */
function cells(line) {
  if (!/^\s*\|/.test(line)) return null
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim())
}

/** The tables of a page: their header cells, the line of the header, and each row with its line. */
function tables(scanned, from = 0, to = scanned.length) {
  const out = []
  for (let i = from; i < to; i++) {
    if (scanned[i].code || !cells(scanned[i].line)) continue
    if (i > from && cells(scanned[i - 1].line) && !scanned[i - 1].code) continue
    const header = cells(scanned[i].line)
    const rows = []
    let j = i + 2
    for (; j < to && cells(scanned[j].line); j++) {
      rows.push({ cells: cells(scanned[j].line), number: scanned[j].number })
    }
    out.push({ header, number: scanned[i].number, rows })
    i = j
  }
  return out
}

/** The line range of the section under a heading matching `pattern`, up to the next heading of its level or higher. */
function section(scanned, pattern) {
  const start = scanned.findIndex((l) => !l.code && pattern.test(l.line))
  if (start === -1) return null
  const level = /^#+/.exec(scanned[start].line)[0].length
  let end = start + 1
  while (end < scanned.length) {
    const heading = /^(#+) /.exec(scanned[end].line)
    if (!scanned[end].code && heading && heading[1].length <= level) break
    end++
  }
  return { from: start, to: end, number: scanned[start].number }
}

/** The backticked identifier a table cell opens with: `` `name` `` or `` `name(options)` ``. */
const firstCode = (cell) => /^`([^`(]+)/.exec(cell ?? '')?.[1]?.trim()

/** A default as words to compare: no articles, `config's`, code marks or quotes. */
const plain = (text) =>
  text
    .replace(/\b(?:the|a|an)\b|config's/gi, '')
    .replace(/[`'"]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()

/** Whether two defaults agree; a documented default that opens with a code span is that value. */
const sameDefault = (documented, help) =>
  plain(
    /^`[^`]+`,/.test(documented) ? documented.slice(0, documented.indexOf(',')) : documented,
  ) === plain(help)

function walk(dir, test) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path, test)
    return test(entry.name) ? [path] : []
  })
}

/** `src/**` and `src/*.ts` style globs, matched against a repository-relative path. */
function globMatch(glob, path) {
  const quote = (text) => text.replace(/[.+^${}()|[\]\\?]/g, '\\$&')
  const pattern = glob
    .split('**')
    .map((part) => part.split('*').map(quote).join('[^/]*'))
    .join('.*')
  return new RegExp(`^${pattern}$`).test(path)
}

export function sourcesFor(path) {
  return SOURCE_MAP.filter((entry) => entry.sources.some((glob) => globMatch(glob, path)))
}

/** Loads every source the checks read. Imports TypeScript, so node runs with type stripping. */
async function loadSources(root) {
  const src = join(root, 'packages/reeval/src')
  const read = (path) => readFileSync(join(root, path), 'utf8')
  const cliSpec = await import(join(src, 'cli-spec.ts'))
  const { reevalConfigDataSchema } = await import(join(src, 'contract/config.ts'))
  const { EVAL_OPTION_KEYS, CASE_OPTION_KEYS } = await import(join(src, 'options.ts'))
  const stats = await import(join(src, 'stats.ts'))
  const { EFFORT_ALPHA } = await import(join(src, 'view/effort.ts'))
  const config = await import(join(src, 'config.ts'))
  const agents = await import(join(src, 'harness/agents.ts'))
  const types = read('packages/reeval/src/types.ts')
  const specBlock = types.slice(
    types.indexOf('type SpecFields ='),
    types.indexOf('/** What `defineEval` takes with `cases`'),
  )
  const suiteSource = read('packages/reeval/src/suite.ts')
  const suiteKeys = /const SUITE_SPEC_KEYS = new Set\(\[([^\]]*)\]/.exec(suiteSource)
  const exit = /const EXIT = \{([^}]*)\}/.exec(read('packages/reeval/src/cli.ts'))
  const legend = /const LEGEND = '([^'\n]+)'/.exec(read('packages/reeval/src/history/views.ts'))
  const configSource = read('packages/reeval/src/config.ts')
  return {
    cliSpec,
    configKeys: Object.keys(reevalConfigDataSchema.shape),
    evalKeys: [
      ...EVAL_OPTION_KEYS,
      ...CASE_OPTION_KEYS,
      ...[...specBlock.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]),
    ],
    suiteKeys: suiteKeys ? [...suiteKeys[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : null,
    exitCodes: exit ? [...exit[1].matchAll(/(\w+): (\d+)/g)].map((m) => Number(m[2])) : null,
    legend: legend?.[1],
    stats,
    EFFORT_ALPHA,
    config,
    timeoutDefault: /user\.timeout \?\? '([^']+)'/.exec(configSource)?.[1],
    recordDefault: /user\.record \?\? '([^']+)'/.exec(configSource)?.[1],
    agents,
    action: read('.github/actions/reeval/action.yml'),
  }
}

/** Every command path the CLI parses: `run`, `image build`, with its flags and whether it's hidden. */
function commandPaths({ COMMANDS, hiddenFlags }) {
  const out = new Map()
  for (const [name, command] of Object.entries(COMMANDS)) {
    const shown = (spec) => spec.flags.filter((flag) => !hiddenFlags(spec).includes(flag))
    if (!command.groupOnly) {
      out.set(name, {
        spec: command,
        shown: shown(command),
        parsed: command.flags,
        hidden: !!command.hidden,
      })
    }
    for (const [sub, spec] of Object.entries(command.sub ?? {})) {
      out.set(`${name} ${sub}`, {
        spec,
        shown: shown(spec),
        parsed: spec.flags,
        hidden: !!(command.hidden || spec.hidden),
      })
    }
  }
  return out
}

/** `reeval` where a line runs it: at the start, after `npx`, `pnpm exec` or `&&`, or from `.bin/`. */
const INVOCATION =
  /(?:^\s*(?:\$\s+)?|(?:npx|bunx|pnpm(?: exec| dlx)?)(?: --?[\w-]+)* |&& |\|\| |\.bin\/)reeval(?= |$)/g

/** The flags a `reeval …` command line shows that its command doesn't parse, or any command for an unknown one. */
function unparsedFlags(line, commands, allFlags, FLAGS) {
  const found = []
  for (const m of line.matchAll(INVOCATION)) {
    const rest = line
      .slice(m.index + m[0].length)
      .split(/\s(?:&&|\|\|?|;|#)(?:\s|$)|\s{3,}reeval\s/)[0]
    const [first, second] = rest.trim().split(/\s+/)
    const name = commands.has(`${first} ${second}`) ? `${first} ${second}` : first
    const command = commands.get(name)
    const allowed = command ? [...GLOBAL_FLAGS, ...command.parsed] : allFlags
    for (const flag of rest.matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)) {
      if (!allowed.includes(flag[1])) {
        found.push(command ? `--${flag[1]} with reeval ${name}` : `--${flag[1]}`)
      }
    }
    for (const short of rest.matchAll(/(?<![\w-])-([a-zA-Z]+)(?![\w-])/g)) {
      for (const c of new Set(short[1])) {
        if (!allowed.some((f) => FLAGS[f]?.short === c)) {
          found.push(command ? `-${c} with reeval ${name}` : `-${c}`)
        }
      }
    }
  }
  return found
}

const MAP = 'scripts/docs-drift-map.mjs'
const mapLines = readFileSync(new URL('./docs-drift-map.mjs', import.meta.url), 'utf8').split('\n')

/** `scripts/docs-drift-map.mjs:<line>` of the first line that holds `needle`. */
const mapAt = (needle) => `${MAP}:${mapLines.findIndex((line) => line.includes(needle)) + 1}`

/** Page text by root-relative path that replaces the file's, so tests can check a drifted page. */
let pageEdits = {}
/** The allowlist the checks use, which tests replace. */
let allowlist = UNDOCUMENTED

/** A page's or skill reference's text, or `''` when it doesn't exist. */
function readPage(root, path) {
  if (Object.hasOwn(pageEdits, path)) return pageEdits[path]
  const full = join(root, path)
  return existsSync(full) ? readFileSync(full, 'utf8') : ''
}

/** A page or skill reference: its path relative to the root and its scanned lines. */
function load(root, path) {
  const text = readPage(root, path)
  return { path, full: join(root, path), scanned: text ? scan(text) : [] }
}

function cliProblems(root, s, docs, skills) {
  const problems = []
  const commands = commandPaths(s.cliSpec)
  const allFlags = [
    ...new Set([...GLOBAL_FLAGS, ...[...commands.values()].flatMap((c) => c.parsed)]),
  ]
  const { FLAGS } = s.cliSpec
  const cli = load(root, 'docs/api-reference/cli.mdx')
  const at = (number, message) => problems.push(`${cli.path}:${number} ${message}`)
  const text = cli.scanned.map((l) => l.line).join('\n')

  const headings = new Set(
    cli.scanned.flatMap((l) =>
      l.code ? [] : (/^## `reeval ([^`]+)`$/.exec(l.line)?.slice(1) ?? []),
    ),
  )
  /** A command has its own section, or a subcommand is named in its parent's. */
  const documented = (path) => {
    if (headings.has(path)) return true
    const parent = path.split(' ').slice(0, -1).join(' ')
    const area =
      parent && headings.has(parent)
        ? section(cli.scanned, new RegExp(`^## \`reeval ${parent}\`$`))
        : null
    return (
      !!area &&
      cli.scanned
        .slice(area.from, area.to)
        .some((l) => !l.code && l.line.includes(`\`reeval ${path}`))
    )
  }
  for (const [path, command] of commands) {
    if (command.hidden) continue
    const omitted = allowlist.commands[path]
    if (!documented(path) && !omitted) {
      at(
        1,
        `command reeval ${path} has no section: document it or add it to UNDOCUMENTED.commands with a reason (${MAP})`,
      )
    }
    if (documented(path) && omitted) {
      at(
        1,
        `command reeval ${path} is documented and also in UNDOCUMENTED.commands: remove the entry`,
      )
    }
  }
  for (const path of Object.keys(allowlist.commands)) {
    if (!commands.get(path) || commands.get(path).hidden) {
      problems.push(
        `${mapAt(`'${path}'`)} UNDOCUMENTED.commands names reeval ${path}, which is not a public command`,
      )
    }
  }

  for (const [index, l] of cli.scanned.entries()) {
    const heading = /^## `reeval ([^`]+)`$/.exec(l.line)
    if (l.code || !heading) continue
    const path = heading[1]
    const command = commands.get(path)
    if (!command || command.hidden) {
      at(l.number, `heading reeval ${path} is not a public command in cli-spec.ts`)
      continue
    }
    const range = section(cli.scanned.slice(index), /^## /)
    const body = cli.scanned.slice(index, index + range.to)
    const bodyText = body.map((b) => b.line).join('\n')
    for (const flag of command.shown) {
      if (GLOBAL_FLAGS.includes(flag)) continue
      if (!new RegExp(`--${flag}(?![\\w-])`).test(bodyText)) {
        at(l.number, `reeval ${path} parses --${flag}, which its section does not list`)
      }
    }
    const help = command.spec.options ?? []
    for (const table of tables(body)) {
      if (table.header[0] !== 'Option') continue
      for (const row of table.rows) {
        for (const flag of row.cells[0].matchAll(/--([a-z][a-z0-9-]*)/g)) {
          if (!command.parsed.includes(flag[1]) && !GLOBAL_FLAGS.includes(flag[1])) {
            at(
              row.number,
              `--${flag[1]} is in the reeval ${path} table, but reeval ${path} does not parse it`,
            )
          }
          const documentedDefault = /Default: (.+?)\.(?:\s|$)/.exec(row.cells[1])?.[1]
          const helpRow = help.find((o) => new RegExp(`--${flag[1]}(?![\\w-])`).test(o.flags))
          const helpDefault = /\(default: ([^)]+)\)/.exec(helpRow?.help ?? '')?.[1]
          const gap = HELP_DEFAULT_GAPS[`${path} --${flag[1]}`]
          if (documentedDefault && helpDefault && !sameDefault(documentedDefault, helpDefault)) {
            if (!gap) {
              at(
                row.number,
                `--${flag[1]} defaults to "${documentedDefault}" here and "${helpDefault}" in reeval ${path} --help: fix one, or record the gap in HELP_DEFAULT_GAPS`,
              )
            }
          } else if (gap) {
            at(
              row.number,
              `HELP_DEFAULT_GAPS names reeval ${path} --${flag[1]}, whose defaults now agree: remove the entry`,
            )
          }
        }
        for (const short of row.cells[0].matchAll(/(?<![\w-])-([a-zA-Z]+)(?![\w-])/g)) {
          for (const c of new Set(short[1])) {
            if (!command.parsed.some((f) => FLAGS[f]?.short === c) && c !== 'h') {
              at(
                row.number,
                `-${c} is in the reeval ${path} table, but reeval ${path} has no -${c}`,
              )
            }
          }
        }
      }
    }
  }

  for (const page of [...docs, ...skills]) {
    for (const l of page.scanned) {
      if (l.fence) continue
      const parts = l.code ? [l.line] : [...l.line.matchAll(/`([^`\n]+)`/g)].map((m) => m[1])
      for (const part of parts) {
        if (QUOTED_OUTPUT[part]) continue
        const bare = /^--([a-z][a-z0-9-]*)(?:[ =]|$)/.exec(part)?.[1]
        if (bare && !/\breeval\b/.test(part)) {
          if (!allFlags.includes(bare) && !OTHER_PROGRAMS_FLAGS[bare]) {
            problems.push(
              `${page.path}:${l.number} names --${bare}, which no reeval command parses`,
            )
          }
          continue
        }
        for (const flag of unparsedFlags(part, commands, allFlags, FLAGS)) {
          problems.push(`${page.path}:${l.number} shows ${flag}, which reeval does not parse`)
        }
        for (const m of part.matchAll(INVOCATION)) {
          const name = /^ ([a-z][a-z-]*)/.exec(part.slice(m.index + m[0].length))?.[1]
          if (name && !s.cliSpec.COMMANDS[name]) {
            problems.push(`${page.path}:${l.number} shows reeval ${name}, which is not a command`)
          }
        }
      }
    }
  }

  const exitSection = section(cli.scanned, /^## Exit codes$/)
  if (!s.exitCodes)
    problems.push('scripts/docs-drift.mjs cannot find EXIT in packages/reeval/src/cli.ts')
  else if (!exitSection) at(1, 'has no "## Exit codes" section')
  else {
    const rows = tables(cli.scanned, exitSection.from, exitSection.to)[0]?.rows ?? []
    const shown = new Map(rows.map((r) => [Number(firstCode(r.cells[0])), r.number]))
    for (const code of s.exitCodes) {
      const omitted = allowlist.exitCodes[code]
      if (!shown.has(code) && !omitted) {
        at(
          exitSection.number,
          `exit code ${code} (EXIT in src/cli.ts) is missing: add a row or an UNDOCUMENTED.exitCodes entry`,
        )
      }
      if (shown.has(code) && omitted)
        at(shown.get(code), `exit code ${code} is documented and also in UNDOCUMENTED.exitCodes`)
    }
    for (const [code, number] of shown) {
      if (!s.exitCodes.includes(code)) at(number, `exit code ${code} is not in EXIT in src/cli.ts`)
    }
  }

  const inputs = actionInputs(s.action)
  const actionSection = section(cli.scanned, /^## GitHub action$/)
  const table = actionSection
    ? tables(cli.scanned, actionSection.from, actionSection.to).find((t) => t.header[0] === 'Input')
    : null
  if (!table)
    at(actionSection?.number ?? 1, 'has no Input table for .github/actions/reeval/action.yml')
  else {
    const named = new Set(table.rows.map((r) => firstCode(r.cells[0])))
    for (const name of inputs.keys()) {
      if (!named.has(name))
        at(table.number, `action input ${name} (.github/actions/reeval/action.yml) has no row`)
    }
  }
  for (const page of docs) {
    for (const t of tables(page.scanned)) {
      if (t.header[0] !== 'Input' || t.header[1] !== 'Default') continue
      for (const row of t.rows) {
        const name = firstCode(row.cells[0])
        const where = `${page.path}:${row.number}`
        if (!inputs.has(name)) {
          problems.push(`${where} ${name} is not an input of .github/actions/reeval/action.yml`)
          continue
        }
        const value = inputs.get(name)
        const cell = row.cells[1]
        const literal = /^`([^`]*)`$/.exec(cell)?.[1]
        if (value === '' && literal !== undefined) {
          problems.push(
            `${where} action input ${name} has no default in action.yml, but the table shows ${cell}`,
          )
        } else if (value !== '' && literal?.replace(/^'|'$/g, '') !== value) {
          problems.push(
            `${where} action input ${name} defaults to '${value}' in action.yml, but the table shows ${cell}`,
          )
        }
      }
    }
  }
  if (text.length === 0) problems.push(`${cli.path} is missing`)
  return problems
}

/** The inputs of a composite action and their defaults ('' when unset), read without a YAML parser. */
function actionInputs(yaml) {
  const out = new Map()
  const block = /^inputs:\n((?: {2}.*\n|\n)*)/m.exec(yaml)?.[1] ?? ''
  let current = null
  for (const line of block.split('\n')) {
    const name = /^ {2}([\w-]+):\s*$/.exec(line)?.[1]
    if (name) {
      current = name
      out.set(name, '')
      continue
    }
    const value = /^ {4}default:\s*(.*)$/.exec(line)?.[1]
    if (current && value !== undefined)
      out.set(current, value.trim().replace(/^(['"])(.*)\1$/, '$2'))
  }
  return out
}

/** A two-way check between a key list from the source and the first column of a docs table. */
function keyTableProblems({ page, keys, rows, tableNumber, omitted, omittedName, what }) {
  const problems = []
  const shown = new Map(rows.map((r) => [firstCode(r.cells[0]), r.number]))
  for (const key of keys) {
    if (!shown.has(key) && !omitted[key]) {
      problems.push(
        `${page}:${tableNumber} ${what} ${key} has no row: document it or add it to ${omittedName} with a reason (${MAP})`,
      )
    }
    if (shown.has(key) && omitted[key]) {
      problems.push(
        `${page}:${shown.get(key)} ${what} ${key} is documented and also in ${omittedName}: remove the entry`,
      )
    }
  }
  for (const [key, number] of shown) {
    if (!keys.includes(key))
      problems.push(`${page}:${number} ${key} is not a ${what} in the source`)
  }
  for (const key of Object.keys(omitted)) {
    if (!keys.includes(key))
      problems.push(`${mapAt(`${key}:`)} ${omittedName} names ${key}, which is not a ${what}`)
  }
  return problems
}

function optionProblems(root, s) {
  const problems = []
  const config = load(root, 'docs/api-reference/config.mdx')
  const options = section(config.scanned, /^## Options$/)
  const configTable = options && tables(config.scanned, options.from, options.to)[0]
  if (!configTable) problems.push(`${config.path}:1 has no Options table`)
  else {
    problems.push(
      ...keyTableProblems({
        page: config.path,
        keys: s.configKeys,
        rows: configTable.rows,
        tableNumber: configTable.number,
        omitted: allowlist.configKeys,
        omittedName: 'UNDOCUMENTED.configKeys',
        what: 'config key',
      }),
    )
  }

  const evalPage = load(root, 'docs/api-reference/define-eval.mdx')
  const evalTable = tables(evalPage.scanned).find(
    (t) => t.header.join('|') === 'Option|Type|Default|Description',
  )
  if (!evalTable) problems.push(`${evalPage.path}:1 has no defineEval options table`)
  else {
    problems.push(
      ...keyTableProblems({
        page: evalPage.path,
        keys: [...new Set(s.evalKeys)],
        rows: evalTable.rows,
        tableNumber: evalTable.number,
        omitted: allowlist.evalOptions,
        omittedName: 'UNDOCUMENTED.evalOptions',
        what: 'defineEval option',
      }),
    )
  }

  const suitePage = load(root, 'docs/api-reference/gates-and-suites.mdx')
  const suite = section(suitePage.scanned, /^## `defineSuite`$/)
  if (!s.suiteKeys)
    problems.push(
      'scripts/docs-drift.mjs cannot find SUITE_SPEC_KEYS in packages/reeval/src/suite.ts',
    )
  else if (!suite) problems.push(`${suitePage.path}:1 has no defineSuite section`)
  else {
    const rows = tables(suitePage.scanned, suite.from, suite.to)
      .filter((t) => t.header[0] === 'Option')
      .flatMap((t) => t.rows)
    problems.push(
      ...keyTableProblems({
        page: suitePage.path,
        keys: s.suiteKeys,
        rows,
        tableNumber: suite.number,
        omitted: {},
        omittedName: 'UNDOCUMENTED',
        what: 'defineSuite option',
      }),
    )
  }
  return problems
}

/** The TypeScript and Python sources of every package, as root-relative path and text. */
function sourceFiles(root) {
  return readdirSync(join(root, 'packages'))
    .map((name) => join(root, 'packages', name, 'src'))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) => walk(dir, (n) => /\.(tsx?|py)$/.test(n)))
    .map((file) => ({
      path: relative(root, file).replaceAll('\\', '/'),
      text: readFileSync(file, 'utf8'),
    }))
}

/**
 * The `REEVAL_*` variables a source reads or sets: an `env.NAME` access or a string literal that is
 * exactly the name. A name inside an identifier or a longer string doesn't count.
 */
const VARIABLE = /\benv(?:\?)?\.(REEVAL_[A-Z][A-Z0-9_]*)\b|(['"`])(REEVAL_[A-Z][A-Z0-9_]*)\2/g

export function variableNames(text) {
  return [...text.matchAll(VARIABLE)].map((m) => m[1] ?? m[3])
}

/** Every `REEVAL_*` variable in the sources, with the `file:line` that first names it. */
function sourceVariables(files) {
  const found = new Map()
  for (const { path, text } of files) {
    text.split('\n').forEach((line, i) => {
      for (const name of variableNames(line)) {
        if (!found.has(name)) found.set(name, `${path}:${i + 1}`)
      }
    })
  }
  return found
}

const family = (name) => Object.keys(VARIABLE_FAMILIES).find((prefix) => name.startsWith(prefix))

const omittedVariable = (name) =>
  Object.keys(allowlist.envVars).find((entry) =>
    entry.endsWith('*') ? name.startsWith(entry.slice(0, -1)) : entry === name,
  )

function variableProblems(docs, skills, files) {
  const problems = []
  const source = sourceVariables(files)
  const named = new Map()
  for (const page of [...docs, ...skills]) {
    for (const l of page.scanned) {
      for (const m of l.line.matchAll(/\bREEVAL_[A-Z][A-Z0-9_]*\b/g)) {
        if (!source.has(m[0]) && !family(m[0])) {
          problems.push(`${page.path}:${l.number} names ${m[0]}, which no source reads`)
        }
        if (docs.includes(page) && !named.has(m[0])) named.set(m[0], `${page.path}:${l.number}`)
      }
    }
  }
  for (const name of [...source.keys()].sort()) {
    const entry = omittedVariable(name)
    if (!named.has(name) && !entry) {
      problems.push(
        `${source.get(name)} reads ${name}, which docs/ never names: document it, or add it to UNDOCUMENTED.envVars only if users are not meant to set it (${MAP})`,
      )
    }
    if (named.has(name) && entry && !entry.endsWith('*')) {
      problems.push(
        `${named.get(name)} names ${name}, which UNDOCUMENTED.envVars also lists: remove the entry`,
      )
    }
  }
  for (const entry of Object.keys(allowlist.envVars)) {
    const prefix = entry.endsWith('*') ? entry.slice(0, -1) : null
    if (prefix ? ![...source.keys()].some((v) => v.startsWith(prefix)) : !source.has(entry)) {
      problems.push(
        `${mapAt(entry.replace(/\*$/, ''))} UNDOCUMENTED.envVars names ${entry}, which no source reads`,
      )
    }
  }
  for (const [prefix, { file, needle }] of Object.entries(VARIABLE_FAMILIES)) {
    if (!files.some((f) => f.path === file && f.text.includes(needle))) {
      problems.push(`${mapAt(prefix)} VARIABLE_FAMILIES: ${file} no longer has ${needle}`)
    }
    if (![...named.keys()].some((name) => name.startsWith(prefix))) {
      problems.push(`${mapAt(prefix)} docs/ never names the ${prefix}* variables`)
    }
  }
  return problems
}

/** The proofs each allowlist category accepts. */
const CATEGORIES = {
  internal: ['hiddenBy', 'internalTag', 'setBy', 'testOnly'],
  hosted: ['hiddenBy', 'internalTag', 'hostedOrigin'],
  experimental: ['experimentalTag'],
  removed: ['migration'],
  'separate-package': ['documentedIn'],
}
const PROOFS = new Set(Object.values(CATEGORIES).flat())

/** The hosted services reeval's source talks to, which a `hostedOrigin` proof may name. */
const HOSTED_ORIGINS = ['https://try.reeval.ai', 'https://cloud.reeval.ai']

/** Files a user reads, where a variable set only by tests must not appear. */
const USER_FACING = ['README.md', 'CHANGELOG.md', 'packages/reeval/README.md']
const USER_FACING_DIRS = ['docs', 'skills', 'examples']

/** Whether a source line carries `tag`; a comment that opens with `Internal` counts as `@internal`. */
const marks = (line, tag) =>
  line.includes(tag) || (tag === '@internal' && /^\s*(\/\*\*|\*|\/\/)\s*Internal\b/.test(line))

/** Whether the TSDoc or comment block that ends just above the first line holding `needle` has `tag`. */
function tagged(text, needle, tag) {
  const lines = text.split('\n')
  const at = lines.findIndex((line) => line.includes(needle))
  if (at < 0) return false
  if (marks(lines[at], tag)) return true
  for (let i = at - 1; i >= 0 && /^\s*(\/\*\*|\*|\/\/)/.test(lines[i]); i--) {
    if (marks(lines[i], tag)) return true
  }
  return false
}

/** Whether `cli.ts` runs `reeval <command>` by importing `module` (under `packages/reeval/src/`). */
function dispatches(cli, command, module) {
  const lines = cli.split('\n')
  const target = `import('./${module.replace(/^packages\/reeval\/src\//, '')}')`
  return lines.some(
    (line, i) =>
      line.includes(`command === '${command}'`) &&
      lines.slice(i, i + 4).some((l) => l.includes(target)),
  )
}

const asPattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether `text` sets `name` (or a constant holding it) as an environment variable. */
function setsVariable(text, name, aliases) {
  const names = [name, ...aliases].map(asPattern).join('|')
  return new RegExp(
    [
      `\\b${asPattern(name)}:`,
      `\\b${asPattern(name)}=`,
      `\\[\\s*(?:${names})\\s*\\]\\s*(?::|=(?!=))`,
      `\\$\\{(?:${names})\\}=`,
      `\\benv\\.${asPattern(name)}\\s*=(?!=)`,
    ].join('|'),
  ).test(text)
}

/** Every hidden surface `hiddenBy` may name: hidden commands, and flags hidden wherever parsed. */
function hiddenSurfaces(s) {
  const commands = commandPaths(s.cliSpec)
  const hidden = new Set()
  const flags = new Map()
  for (const [path, command] of commands) {
    if (command.hidden) hidden.add(path)
    for (const flag of command.parsed) {
      const shown = !command.hidden && command.shown.includes(flag)
      flags.set(flag, (flags.get(flag) ?? true) && !shown)
    }
  }
  for (const [flag, isHidden] of flags) if (isHidden) hidden.add(`--${flag}`)
  return { hidden, known: new Set([...commands.keys(), ...[...flags.keys()].map((f) => `--${f}`)]) }
}

function allowlistProblems(root, s, files) {
  const problems = []
  const { hidden, known } = hiddenSurfaces(s)
  const aliases = (name) =>
    files.flatMap(({ text }) =>
      [...text.matchAll(new RegExp(`\\bconst (\\w+) = ['"]${asPattern(name)}['"]`, 'g'))].map(
        (m) => m[1],
      ),
    )
  const read = (path) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null
  const userFacing = [
    ...USER_FACING.map(read).filter((text) => text !== null),
    ...USER_FACING_DIRS.flatMap((dir) =>
      walk(join(root, dir), (n) => /\.(mdx?|ts|js|json)$/.test(n)).map((f) =>
        readFileSync(f, 'utf8'),
      ),
    ),
  ]
  const testTexts = [
    ...readdirSync(join(root, 'packages')).flatMap((name) =>
      walk(join(root, 'packages', name, 'test'), (n) => /\.(tsx?|py|m?js)$/.test(n)),
    ),
    ...walk(join(root, 'scripts'), (n) => /\.m?[jt]s$/.test(n) && !n.startsWith('docs-drift')),
  ].map((f) => readFileSync(f, 'utf8'))

  for (const [group, entries] of Object.entries(allowlist)) {
    for (const [name, entry] of Object.entries(entries)) {
      const key = /^([A-Za-z_$][\w$]*|\d+)$/.test(name) ? name : `'${name}'`
      const where = `${mapAt(`${key}:`)} UNDOCUMENTED.${group}.${name}`
      const fail = (rule) => problems.push(`${where} ${rule}`)
      if (
        typeof entry !== 'object' ||
        !entry ||
        typeof entry.reason !== 'string' ||
        !entry.reason.trim()
      ) {
        fail('needs { category, reason }')
        continue
      }
      const accepted = CATEGORIES[entry.category]
      if (!accepted) {
        fail(
          `has category ${entry.category}, which is not one of ${Object.keys(CATEGORIES).join(', ')}: a surface users are meant to reach is documented, not allowlisted`,
        )
        continue
      }
      const proofs = Object.keys(entry).filter((key) => PROOFS.has(key))
      for (const proof of proofs) {
        if (!accepted.includes(proof))
          fail(`proves ${proof}, which does not show ${entry.category}`)
      }
      const named = entry.category === 'experimental' && /^experimental_/.test(name)
      if (!named && !proofs.some((proof) => accepted.includes(proof))) {
        fail(`is ${entry.category}, which needs one of: ${accepted.join(', ')}`)
      }
      const bare = name.replace(/\*$/, '')

      for (const surface of entry.hiddenBy ?? []) {
        if (!known.has(surface)) fail(`names ${surface}, which is not a command or flag`)
        else if (!hidden.has(surface)) fail(`is ${entry.category}, but ${surface} is not hidden`)
      }
      if (entry.hostedOrigin) {
        const { module, origin } = entry.hostedOrigin
        const text = read(module) ?? ''
        if (!HOSTED_ORIGINS.includes(origin)) {
          fail(`names ${origin}, which is not one of ${HOSTED_ORIGINS.join(', ')}`)
        } else if (!text.includes(`'${origin}'`) && !text.includes(`"${origin}"`)) {
          fail(`needs ${module} to target ${origin}`)
        }
        if (group === 'commands') {
          if (!dispatches(read('packages/reeval/src/cli.ts') ?? '', name, module)) {
            fail(`needs reeval ${name} to run ${module}`)
          }
        } else if (group === 'envVars') {
          if (!variableNames(text).includes(bare)) fail(`needs ${module} to read ${name}`)
        } else fail(`proves hostedOrigin, which applies only to commands and variables`)
      }
      for (const [proof, tag] of [
        ['internalTag', '@internal'],
        ['experimentalTag', '@experimental'],
      ]) {
        if (!entry[proof]) continue
        const { file, needle } = entry[proof]
        const text = read(file)
        if (text === null || !tagged(text, needle, tag)) {
          fail(`needs ${tag} above ${needle} in ${file}`)
        }
      }
      for (const file of entry.setBy ?? []) {
        const text = read(file)
        if (text === null || !setsVariable(text, bare, aliases(bare))) {
          fail(`says ${file} sets ${name}, which it does not`)
        }
      }
      if (entry.testOnly) {
        if (userFacing.some((text) => text.includes(bare))) {
          fail(`is test-only, but a user-facing file names ${name}`)
        }
        if (!testTexts.some((text) => text.includes(bare))) {
          fail(`is test-only, but no test or script sets ${name}`)
        }
      }
      if (entry.migration) {
        const lines = (read(entry.migration) ?? '').split('\n')
        const throws = lines.some(
          (line, i) =>
            line.includes(bare) &&
            /['"`]/.test(line) &&
            lines.slice(Math.max(0, i - 4), i + 1).some((l) => /\bthrow\b/.test(l)),
        )
        if (!throws) fail(`needs ${entry.migration} to throw a message naming ${name}`)
      }
      if (entry.documentedIn) {
        const file = entry.documentedIn
        if (!file.startsWith('packages/') || file.startsWith('packages/reeval/')) {
          fail(`names ${file}, which is not another package's file`)
        } else if (!(read(file) ?? '').includes(bare)) fail(`needs ${file} to name ${name}`)
      }
    }
  }
  return problems
}

const pct = (x) => `${Math.round(x * 100)}%`

/** The facts a page states that the source decides, each as the text the page must contain. */
function facts(s) {
  const { stats, config, EFFORT_ALPHA } = s
  const k = stats.DEFAULT_PASS_K
  const wilsonRow = (pass, n) => {
    const { low, high } = stats.wilson(pass, n)
    return `| ${n} | ${pass} | ${pct(pass / n)} | ${pct(low)} to ${pct(high)} |`
  }
  const lift = stats.liftInterval({ pass: 4, n: 4 }, { pass: 0, n: 4 })
  const signed = (x) => `${x < 0 ? '−' : '+'}${Math.abs(Math.round(x * 100))}`
  const capacity = (cpus, memoryBytes) => config.defaultConcurrency({ cpus, memoryBytes })
  const cap = capacity(1e6, 1e18)
  return [
    ['docs/architecture/statistics.mdx', wilsonRow(4, 4), 'wilson() in src/stats.ts'],
    ['docs/architecture/statistics.mdx', wilsonRow(3, 4), 'wilson() in src/stats.ts'],
    ['docs/architecture/statistics.mdx', wilsonRow(1, 4), 'wilson() in src/stats.ts'],
    ['docs/architecture/statistics.mdx', wilsonRow(0, 4), 'wilson() in src/stats.ts'],
    [
      'docs/architecture/statistics.mdx',
      `With no counted trials, the interval is the whole range, ${pct(stats.wilson(0, 0).low)} to ${pct(stats.wilson(0, 0).high)}.`,
      'wilson(0, 0) in src/stats.ts',
    ],
    [
      'docs/architecture/statistics.mdx',
      `defaults to \`${k}\` (\`DEFAULT_PASS_K\`)`,
      'DEFAULT_PASS_K',
    ],
    [
      'docs/architecture/statistics.mdx',
      `records \`k\` of ${stats.STANDARD_PASS_K.slice(0, -1).join(', ')}, and ${stats.STANDARD_PASS_K.at(-1)}`,
      'STANDARD_PASS_K',
    ],
    [
      'docs/architecture/statistics.mdx',
      `\`pass^${k} = ${pct(stats.unbiasedPassHatK(4, 3, k))}\` and \`pass@${k} = ${pct(stats.unbiasedPassAtK(4, 3, k))}\``,
      'unbiasedPassHatK and unbiasedPassAtK',
    ],
    [
      'docs/architecture/statistics.mdx',
      `gives ${pct(stats.simplePassHatK(4, 3, k))} and ${pct(stats.simplePassAtK(4, 3, k))}`,
      'simplePassHatK and simplePassAtK',
    ],
    [
      'docs/architecture/statistics.mdx',
      `at least ${stats.PAIRED_MIN} cases (\`PAIRED_MIN\`)`,
      'PAIRED_MIN',
    ],
    [
      'docs/architecture/statistics.mdx',
      `smallest two-sided p is ${stats.round3(stats.mcnemar(stats.PAIRED_MIN, 0))}`,
      'mcnemar(PAIRED_MIN, 0)',
    ],
    [
      'docs/architecture/statistics.mdx',
      `A p below ${EFFORT_ALPHA} (\`EFFORT_ALPHA\`)`,
      'EFFORT_ALPHA in src/view/effort.ts',
    ],
    [
      'docs/architecture/statistics.mdx',
      `fewer than ${stats.COMPARE_TRIALS} trials`,
      'COMPARE_TRIALS',
    ],
    [
      'docs/guides/comparing-variants.mdx',
      `fewer than ${stats.COMPARE_TRIALS} trials`,
      'COMPARE_TRIALS',
    ],
    [
      'docs/guides/comparing-variants.mdx',
      `difference ${signed(lift.points)} points, 95% interval ${signed(lift.low)}…${signed(lift.high)}`,
      'liftInterval(4/4, 0/4)',
    ],
    [
      'docs/api-reference/cli.mdx',
      `min(${cap}, cpus, floor(memoryBytes / 1e9))`,
      'defaultConcurrency in src/config.ts',
    ],
    [
      'docs/architecture/execution-model.mdx',
      `max(1, min(${cap}, cpus, floor(memory bytes / 1e9)))`,
      'defaultConcurrency in src/config.ts',
    ],
    [
      'docs/architecture/execution-model.mdx',
      `the smallest of ${cap},`,
      'defaultConcurrency in src/config.ts',
    ],
    [
      'docs/api-reference/config.mdx',
      `| \`agents\` | \`Agent \\| Agent[]\` | \`${s.agents.HARNESS_EXAMPLE}\` |`,
      'HARNESS_EXAMPLE in src/harness/agents.ts',
    ],
    [
      'docs/api-reference/config.mdx',
      `| \`timeout\` | \`Duration\` | \`'${s.timeoutDefault}'\` |`,
      'resolveConfig in src/config.ts',
    ],
    [
      'docs/api-reference/define-eval.mdx',
      `| \`timeout\` | \`Duration\` | \`'${s.timeoutDefault}'\` |`,
      'resolveConfig in src/config.ts',
    ],
    [
      'docs/api-reference/config.mdx',
      `| \`record\` | \`'manual' \\| 'ci' \\| 'always'\` | \`'${s.recordDefault}'\` |`,
      'resolveConfig in src/config.ts',
    ],
    [
      'docs/api-reference/config.mdx',
      `\`{ keep: ${config.DEBUG_DEFAULTS.keep}, traceBufferMb: ${config.DEBUG_DEFAULTS.traceBufferMb} }\``,
      'DEBUG_DEFAULTS',
    ],
    [
      'docs/api-reference/config.mdx',
      `| \`maxInputTokens\` | \`number\` | \`${config.EXPLAIN_DEFAULTS.maxInputTokens}\` |`,
      'EXPLAIN_DEFAULTS',
    ],
    [
      'docs/api-reference/config.mdx',
      `| \`maxOutputTokens\` | \`number\` | \`${config.EXPLAIN_DEFAULTS.maxOutputTokens}\` |`,
      'EXPLAIN_DEFAULTS',
    ],
    ['docs/api-reference/config.mdx', `runs ${stats.COMPARE_TRIALS} a side`, 'COMPARE_TRIALS'],
    [
      'docs/api-reference/define-eval.mdx',
      `\`${stats.COMPARE_TRIALS}\` per side`,
      'COMPARE_TRIALS',
    ],
    ['docs/api-reference/gates-and-suites.mdx', `(default \`${k}\`)`, 'DEFAULT_PASS_K'],
    [
      'docs/api-reference/gates-and-suites.mdx',
      `\`'${stats.DEFAULT_PASS_ESTIMATOR}'\` (default)`,
      'DEFAULT_PASS_ESTIMATOR',
    ],
  ]
}

/** Problems with the stated facts, plus the source claims that make a page's sentence true. */
function factProblems(root, s) {
  const problems = []
  const normalized = new Map()
  const text = (path) => {
    if (!normalized.has(path)) normalized.set(path, readPage(root, path).replace(/[ \t]+/g, ' '))
    return normalized.get(path)
  }
  for (const [page, expected, source] of facts(s)) {
    if (!text(page).includes(expected.replace(/[ \t]+/g, ' '))) {
      problems.push(
        `${page}:1 must say "${expected}" (from ${source}); the source and the page disagree`,
      )
    }
  }
  if (!(s.stats.mcnemar(s.stats.PAIRED_MIN - 1, 0) >= 0.05)) {
    problems.push(
      'docs/architecture/statistics.mdx:1 says PAIRED_MIN is the first count whose exact p falls below 0.05, but a smaller count already does (src/stats.ts)',
    )
  }
  const { defaultConcurrency } = s.config
  if (
    defaultConcurrency({ cpus: 2, memoryBytes: 1e12 }) !== 2 ||
    defaultConcurrency({ cpus: 64, memoryBytes: 3.5e9 }) !== 3 ||
    defaultConcurrency({ cpus: 64, memoryBytes: 1e8 }) !== 1
  ) {
    problems.push(
      'docs/api-reference/cli.mdx:1 states the concurrency default as min(cap, cpus, floor(memoryBytes / 1e9)), at least 1, which defaultConcurrency no longer computes',
    )
  }
  return problems
}

/** A line with its numbers, durations and run ids made generic, so docs and goldens compare by shape. */
const shape = (line) =>
  line
    .replace(/\d{8}T\d{6}Z_[\w-]+/g, '<run>')
    .replace(/[+−-]?\d+(?:\.\d+)?(?:ms|s|m|k|%)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()

function outputProblems(root, s) {
  const problems = []
  const goldenDir = join(root, 'packages/reeval/test/fixtures/output')
  const goldens = walk(goldenDir, (n) => n.endsWith('.txt')).flatMap((f) =>
    readFileSync(f, 'utf8').split('\n'),
  )
  const headers = new Set(
    goldens
      .filter((line) => /^\s*(agent|variant)\s{2,}pass rate/.test(line))
      .map((line) =>
        line
          .trim()
          .split(/\s{2,}/)
          .join(' | '),
      ),
  )
  const fragments = OUTPUT_FRAGMENTS.map((f) => ({
    ...f,
    golden: new Set(
      goldens.flatMap((line) =>
        [...line.matchAll(new RegExp(f.pattern, 'g'))].map((m) => shape(m[0])),
      ),
    ),
  }))
  for (const path of OUTPUT_PAGES) {
    const page = load(root, path)
    for (const l of page.scanned) {
      if (!l.code) continue
      if (/^\s*(agent|variant)\s{2,}pass rate/.test(l.line)) {
        const columns = l.line
          .trim()
          .split(/\s{2,}/)
          .join(' | ')
        const prefix = [...headers].some((h) => h === columns || h.startsWith(`${columns} | gate`))
        if (!prefix)
          problems.push(
            `${path}:${l.number} shows summary columns "${columns}", which no output golden prints`,
          )
      }
      if (l.line.startsWith('✓ pass') && s.legend && l.line.trimEnd() !== s.legend) {
        problems.push(
          `${path}:${l.number} shows a history legend that differs from src/history/views.ts: "${s.legend}"`,
        )
      }
      for (const f of fragments) {
        for (const m of l.line.matchAll(new RegExp(f.pattern, 'g'))) {
          if (!f.golden.has(shape(m[0]))) {
            problems.push(
              `${path}:${l.number} shows the ${f.name} "${m[0].trim()}", which no output golden prints`,
            )
          }
        }
      }
    }
  }
  return problems
}

async function harnessProblems(root, s) {
  const problems = []
  const { AGENTS, agentFor } = s.agents
  const { harnesses } = await import(join(root, 'packages/reeval/test/support/harnesses.ts'))
  const { runsAgent, suggestedSandbox } = await import(
    join(root, 'packages/reeval/src/sandbox/kinds.ts')
  )
  const { AgentError } = await import(
    createRequire(join(root, 'packages/reeval/src/index.ts')).resolve('@reeval/agents')
  )
  const stdioMcp = (agent) => {
    try {
      agent.mcpServers({ probe: { transport: 'stdio', command: 'probe', args: [], env: {} } })
      return true
    } catch (error) {
      if (!(error instanceof AgentError)) throw error
      return false
    }
  }
  const at = (message) => problems.push(`packages/reeval/test/support/harnesses.ts:1 ${message}`)
  for (const [kind, agent] of Object.entries(AGENTS)) {
    const row = harnesses.find((r) => r.id === kind)
    if (!row) {
      at(`harness ${kind} (src/harness/agents.ts) has no contract row`)
      continue
    }
    const resolved = agentFor({ harness: kind, model: row.model })
    if (row.key?.name !== resolved.credential) {
      at(
        `${kind}: the contract row's key is ${row.key?.name}, the catalog's ${resolved.credential}`,
      )
    }
    if (!!row.wireModel !== !!resolved.servedModel) {
      at(
        `${kind}: the contract row's wireModel and the catalog's servedModel disagree on whether its requests name the model`,
      )
    }
    if (!row.tokens && !row.tokensWhy)
      at(`${kind}: a contract row with tokens: false needs tokensWhy`)
    if ((row.mcp !== false) !== stdioMcp(agent)) {
      at(`${kind}: the contract row's mcp and the catalog disagree on stdio MCP servers`)
    }
    if (String(row.plugin?.parts ?? []) !== String(agent.pluginParts)) {
      at(
        `${kind}: the contract row's plugin.parts (${row.plugin?.parts ?? 'unset'}) and the catalog's pluginParts (${agent.pluginParts}) disagree`,
      )
    }
    if (!suggestedSandbox(runsAgent(agent.platforms))) {
      at(`${kind}: no sandbox kind runs it on ${agent.platforms.join(' or ')}`)
    }
  }
  for (const row of harnesses) {
    if (row.id !== 'fake' && !AGENTS[row.harness ?? row.id])
      at(`contract row ${row.id} isn't in AGENTS`)
    if (row.gateway === 'vertex') {
      if (row.key?.name !== 'GOOGLE_APPLICATION_CREDENTIALS') {
        at(`${row.id}: a Vertex row's key is GOOGLE_APPLICATION_CREDENTIALS`)
      }
    } else if (row.harness) {
      const credential = agentFor({
        harness: row.harness,
        model: row.model,
        ...(row.gateway ? { gateway: row.gateway } : {}),
      }).credential
      if (row.key?.name !== credential) {
        at(`${row.id}: the contract row's key is ${row.key?.name}, the catalog's ${credential}`)
      }
    }
  }

  const page = load(root, 'docs/api-reference/agents.mdx')
  const table = tables(page.scanned).find(
    (t) => t.header[0] === 'Factory' && t.header.includes('Harness'),
  )
  const factories = [
    ...readFileSync(join(root, 'packages/reeval/src/agent.ts'), 'utf8').matchAll(
      /^export const (\w+) = /gm,
    ),
  ].map((m) => m[1])
  if (!table) problems.push(`${page.path}:1 has no Factory | Harness table`)
  else {
    const rows = new Map(table.rows.map((r) => [firstCode(r.cells[0]), r]))
    for (const name of factories) {
      const kind = name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
      const row = rows.get(name)
      const heading = page.scanned.some((l) => !l.code && l.line === `## \`${name}\``)
      if (!row && !heading) {
        problems.push(
          `${page.path}:${table.number} the agent factory ${name}() (src/agent.ts) has no row or section`,
        )
      }
      if (!row) continue
      const contract = harnesses.find((r) => r.id === kind)
      const key = /^`([A-Z][A-Z0-9_]+)`$/.exec(row.cells.at(-1))?.[1]
      if (AGENTS[kind] && contract && key) {
        const credential = agentFor({ harness: kind, model: contract.model }).credential
        if (key !== credential) {
          problems.push(
            `${page.path}:${row.number} ${name}() needs ${credential} (src/harness/agents.ts), not ${key}`,
          )
        }
      }
    }
    for (const [name, row] of rows) {
      if (!factories.includes(name))
        problems.push(`${page.path}:${row.number} ${name}() is not exported from src/agent.ts`)
    }
  }
  return problems
}

function sourceMapProblems(root) {
  const problems = []
  const files = walk(join(root, 'packages/reeval/src'), () => true)
    .map((f) => relative(root, f).replaceAll('\\', '/'))
    .concat(['.github/actions/reeval/action.yml'].filter((f) => existsSync(join(root, f))))
  for (const entry of SOURCE_MAP) {
    for (const glob of entry.sources) {
      if (!files.some((f) => globMatch(glob, f))) {
        problems.push(`${mapAt(`'${glob}'`)} SOURCE_MAP source ${glob} matches no file`)
      }
    }
    for (const page of entry.pages) {
      if (!existsSync(join(root, page)))
        problems.push(`${mapAt(`'${page}'`)} SOURCE_MAP page ${page} does not exist`)
    }
  }
  return problems
}

/**
 * Every drift problem in `docs/` and `skills/`, as `file:line rule`. `edits` maps a root-relative
 * page path to text read in place of the file.
 */
export async function driftProblems(
  root,
  mdxFiles,
  { edits = {}, allowlist: list = UNDOCUMENTED } = {},
) {
  pageEdits = edits
  allowlist = list
  const s = await loadSources(root)
  const files = sourceFiles(root)
  const docs = mdxFiles.map((f) => load(root, relative(root, f).replaceAll('\\', '/')))
  const skills = walk(join(root, 'skills'), (n) => n.endsWith('.md')).map((f) =>
    load(root, relative(root, f).replaceAll('\\', '/')),
  )
  return [
    ...cliProblems(root, s, docs, skills),
    ...optionProblems(root, s),
    ...variableProblems(docs, skills, files),
    ...allowlistProblems(root, s, files),
    ...factProblems(root, s),
    ...outputProblems(root, s),
    ...(await harnessProblems(root, s)),
    ...sourceMapProblems(root),
  ]
}
