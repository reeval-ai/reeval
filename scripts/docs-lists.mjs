// List checks for `pnpm docs:check`: the mechanical half of the writing guide's "Lists, steps,
// and tables" rules. Parallel structure and the choice between numbered, bullet, table and prose
// need judgment and stay with the guide and the review rubric.
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'

export const LIST_LIMITS = {
  /** Words in a bullet item, counting a code span or link as one word. */
  bulletWords: 25,
  /** Words in a numbered item, which may add one short sentence stating the result. */
  stepWords: 35,
  /** Sentences in a bullet item. */
  bulletSentences: 1,
  /** Sentences in a numbered item. */
  stepSentences: 2,
  /** Code spans plus links in one item. */
  codeAndLinks: 3,
  /** Items in one list. */
  items: 7,
  /** Nested list levels below the top level. */
  nesting: 1,
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const FENCE = /^\s*(`{3,}|~{3,})/

/** The item's text with each link and code span replaced by a single placeholder word. */
function measure(text) {
  let rest = text
  let tokens = 0
  rest = rest.replace(/!?\[(?:[^\]`]|`[^`]*`)*\]\([^)]*\)/g, () => {
    tokens++
    return ' X '
  })
  rest = rest.replace(/`[^`]+`/g, () => {
    tokens++
    return ' X '
  })
  const plain = rest.replace(/[*_]/g, '').trim()
  const words = plain.split(/\s+/).filter((w) => /[\w\d]/.test(w)).length
  const sentences = Math.max(
    1,
    (plain.match(/[.!?](?=\s+[A-Z(X"])/g) ?? []).length + (/[.!?]["')]?$/.test(plain) ? 1 : 0),
  )
  return { words, sentences, tokens, plain }
}

/** Problems with the lists in one page's MDX source, as `file:line rule` strings. */
export function pageListProblems(source, rel, limits = LIST_LIMITS) {
  const problems = []
  const lines = source.split(/\r?\n/)
  const items = []
  let fence = null
  let frontmatter = lines[0] === '---'
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (frontmatter) {
      if (i > 0 && line === '---') frontmatter = false
      continue
    }
    const marker = FENCE.exec(line)?.[1]
    if (marker) {
      fence = fence === null ? marker[0] : marker[0] === fence ? null : fence
      items.push(null)
      continue
    }
    if (fence !== null) continue
    const m = ITEM.exec(line)
    if (m) {
      items.push({ line: i + 1, indent: m[1].length, numbered: /\d/.test(m[2]), text: m[3] })
      continue
    }
    const last = items.at(-1)
    if (last && line.trim() !== '' && !/^\s*(#|\||>|<|\{)/.test(line)) {
      last.text += ` ${line.trim()}`
      continue
    }
    items.push(null)
  }

  // Each run of items between breaks is one list tree; depth comes from indentation.
  let run = []
  const flush = () => {
    if (!run.length) return
    const stack = []
    const counts = new Map()
    for (const item of run) {
      while (stack.length && stack.at(-1).indent >= item.indent) stack.pop()
      const parent = stack.at(-1) ?? null
      const depth = stack.length
      stack.push(item)
      const key = parent ? parent.line : 0
      const list = counts.get(key) ?? { first: item.line, n: 0 }
      list.n++
      counts.set(key, list)
      checkItem(item, depth)
    }
    for (const { first, n } of counts.values()) {
      if (n > limits.items) {
        problems.push(`${rel}:${first} list has ${n} items (max ${limits.items})`)
      }
    }
    run = []
  }
  const checkItem = (item, depth) => {
    const at = `${rel}:${item.line}`
    if (depth > limits.nesting) {
      problems.push(`${at} list is nested ${depth} levels deep (max ${limits.nesting})`)
    }
    const { words, sentences, tokens } = measure(item.text)
    const maxWords = item.numbered ? limits.stepWords : limits.bulletWords
    const maxSentences = item.numbered ? limits.stepSentences : limits.bulletSentences
    if (words > maxWords) {
      problems.push(
        `${at} ${item.numbered ? 'numbered' : 'bullet'} item has ${words} words (max ${maxWords})`,
      )
    }
    if (/^\*\*[^*]+\*\*/.test(item.text) && sentences > 1) {
      problems.push(
        `${at} bold lead-in item has ${sentences} sentences; use a term and one-sentence definition, or a heading and paragraph`,
      )
    } else if (sentences > maxSentences) {
      problems.push(
        `${at} ${item.numbered ? 'numbered' : 'bullet'} item has ${sentences} sentences (max ${maxSentences})`,
      )
    }
    if (tokens > limits.codeAndLinks) {
      problems.push(`${at} item has ${tokens} code spans and links (max ${limits.codeAndLinks})`)
    }
  }
  for (const item of items) {
    if (item) run.push(item)
    else flush()
  }
  flush()
  return problems
}

/** List problems across `mdxFiles`, with paths relative to `root`. */
export function listProblems(root, mdxFiles) {
  return mdxFiles.flatMap((file) =>
    pageListProblems(readFileSync(file, 'utf8'), relative(root, file)),
  )
}
