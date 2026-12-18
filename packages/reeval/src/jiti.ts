// jiti as reeval uses it, for the config and eval files.

import { readFileSync, realpathSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Jiti, JitiOptions } from 'jiti'
import { asOwnReads } from './own-reads.ts'
import { COMPILED, ownDir, ownFileURL, ownRequire, PACKAGE_NAMES, PREVIEW } from './root.ts'

type Transform = NonNullable<JitiOptions['transform']>

let babel: Transform | undefined

/** Every file jiti has transformed in this process: the TypeScript and ESM modules it loaded. */
export const transformedFiles = new Set<string>()

/** Nesting depth of active `trackLoad()` scopes; while > 0, native `import()` yields to jiti. */
export const loadTracking = { depth: 0 }

/** Whether Node can strip TypeScript natively via `import()`, skipping jiti and Babel. */
export function canNativeTypeScriptImport(): boolean {
  return (
    (process.features as { typescript?: unknown } | undefined)?.typescript === 'strip' &&
    !process.versions.bun &&
    !COMPILED &&
    !PREVIEW &&
    loadTracking.depth === 0
  )
}

const EXPLICIT_NATIVE_EXTS = new Set(['.mts', '.mjs', '.cjs'])
const PACKAGE_TYPED_EXTS = new Set(['.ts', '.js'])

/**
 * True when the nearest `package.json` above `file` (stopping before `node_modules`) declares
 * `"type": "module"`, so Node imports `.ts`/`.js` as ESM without emitting
 * `MODULE_TYPELESS_PACKAGE_JSON` or CommonJS-fallback warnings to stderr.
 */
function hasModulePackageType(file: string): boolean {
  return asOwnReads(() => {
    for (let dir = dirname(resolve(file)); basename(dir) !== 'node_modules'; dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
          type?: unknown
        }
        return pkg.type === 'module'
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
      }
      if (dirname(dir) === dir) return false
    }
    return false
  })
}

/**
 * Whether `file` can be imported directly by Node without warnings: explicit `.mts`/`.mjs`/`.cjs`,
 * or `.ts`/`.js` under a `"type": "module"` `package.json`. Typeless, `"type": "commonjs"`, and
 * `.cts` files go through jiti so Node never prints stderr warnings.
 */
export function canNativeImportFile(file: string): boolean {
  if (!canNativeTypeScriptImport()) return false
  const ext = extname(file).toLowerCase()
  if (EXPLICIT_NATIVE_EXTS.has(ext)) return true
  if (PACKAGE_TYPED_EXTS.has(ext)) return hasModulePackageType(file)
  return false
}

const PRE_EXEC_CODES = new Set([
  'ERR_INVALID_TYPESCRIPT_SYNTAX',
  'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_IMPORT_ATTRIBUTE_MISSING',
  'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
  'ERR_REQUIRE_ESM',
  'ERR_REQUIRE_ASYNC_MODULE',
])

const LINK_OR_COMPILE_FRAME =
  /(?:\b(?:ModuleJob\.(?:syncLink|link)|compileSourceTextModule|moduleStrategy)|#asyncInstantiate\b|wrapSafe \(node:internal\/modules\/cjs\/loader:)/

/**
 * True when a native `import()` failure happened while loading, parsing, or statically linking a
 * module (before top-level user code ran), so falling back to jiti never re-executes side effects.
 */
export function shouldFallbackToJiti(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { code, stack } = error as { code?: unknown; stack?: unknown }
  const text = typeof stack === 'string' ? stack : ''
  if (typeof code === 'string') {
    if (PRE_EXEC_CODES.has(code)) return true
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'ERR_UNSUPPORTED_DIR_IMPORT') {
      return LINK_OR_COMPILE_FRAME.test(text)
    }
    return false
  }
  return error instanceof SyntaxError && LINK_OR_COMPILE_FRAME.test(text)
}

/**
 * jiti's own Babel transform. jiti requires it lazily from beside its code, which a compiled reeval
 * doesn't have, so reeval requires the same file: from the jiti package on disk, or, compiled, from
 * the copy embedded in it (`vendor/jiti/babel.cjs`), copied out to disk.
 *
 * Babel replaces `Error.prepareStackTrace` for the whole process on its first transform, with a
 * hook that hands every stack to the one it replaced. Bun's own throws for an object that isn't
 * an Error, which `Error.captureStackTrace(this)` in a plain constructor passes (follow-redirects,
 * under `@daytona/sdk`), so each transform puts back the `Error.prepareStackTrace` it found.
 */
export const jitiTransform: Transform = (options) => {
  if (options.filename) transformedFiles.add(options.filename)
  if (!babel) {
    const file = COMPILED
      ? join(ownDir('vendor/jiti'), 'babel.cjs')
      : join(dirname(ownRequire.resolve('jiti/package.json')), 'dist/babel.cjs')
    babel = createRequire(file)(file) as Transform
  }
  const prepareStackTrace = Error.prepareStackTrace
  try {
    return babel(options)
  } finally {
    Error.prepareStackTrace = prepareStackTrace
  }
}

type CreateJiti = (
  id: string,
  options: JitiOptions,
  parent: {
    onError: (error: unknown) => never
    nativeImport: (id: string) => Promise<unknown>
    createRequire: typeof createRequire
  },
) => Jiti

let factory: CreateJiti | undefined

/**
 * jiti's factory, which its entry points wrap, from the jiti package on disk or, compiled, the
 * copy embedded in it (`vendor/jiti/jiti.cjs`), as {@link jitiTransform} finds Babel.
 */
function jitiFactory(): CreateJiti {
  if (!factory) {
    const file = COMPILED
      ? join(ownDir('vendor/jiti'), 'jiti.cjs')
      : join(dirname(ownRequire.resolve('jiti/package.json')), 'dist/jiti.cjs')
    factory = createRequire(file)(file) as CreateJiti
  }
  return factory
}

/**
 * How jiti imports a module it doesn't transform. A builtin is `require`'s object rather than its
 * ESM namespace, which Bun doesn't sync with it, so `trackLoad`'s wrapped `fs` sees a named
 * `node:fs` import's reads on Bun as on Node.
 */
const nativeImport = (id: string) => (isBuiltin(id) ? Promise.resolve(ownRequire(id)) : import(id))

/**
 * A jiti that imports from `id`. Compiled, or a preview build, a file's imports of reeval itself
 * get this reeval's own modules: a copy on disk would register evals, and hold state, this reeval
 * can't see, and a preview runs over a project whose lockfile installs a release. It
 * transforms every module on Bun as on Node (jiti's `tryNative` is on by default on Bun, which
 * would load some without `trackLoad` seeing them), so both runtimes record the same inputs.
 */
export async function reevalJiti(id: string, options: JitiOptions = {}): Promise<Jiti> {
  const virtualModules = COMPILED || PREVIEW ? await ownModules() : undefined
  return jitiFactory()(
    id,
    {
      transform: jitiTransform,
      tryNative: false,
      ...options,
      ...(virtualModules && { virtualModules }),
    },
    {
      onError: (error) => {
        throw error
      },
      nativeImport,
      createRequire,
    },
  )
}

let freshImports = 0

/**
 * Imports the TypeScript or JavaScript file at `path` as it is on disk now, not as an earlier
 * import cached it: natively where Node can (a cache-busting query, and CommonJS's cache entry
 * dropped), else through jiti with its module cache off.
 */
export async function importFresh(path: string): Promise<Record<string, unknown>> {
  const abs = resolve(path)
  if (canNativeImportFile(abs)) {
    delete ownRequire.cache[abs]
    try {
      delete ownRequire.cache[realpathSync(abs)]
    } catch {}
    const url = pathToFileURL(abs)
    url.searchParams.set('r', String(++freshImports))
    try {
      return (await import(url.href)) as Record<string, unknown>
    } catch (error) {
      if (!shouldFallbackToJiti(error)) throw error
    }
  }
  const jiti = await reevalJiti(ownFileURL('dist/cli.js').href, { moduleCache: false })
  return (await jiti.import(path)) as Record<string, unknown>
}

let resolver: Jiti | undefined

/**
 * The file `specifier` names when `parent` imports or requires it, resolved as jiti loads it
 * (extensionless and `.js`-for-`.ts` paths, `#` imports, packages by their real path); undefined
 * for a builtin or a module it can't find.
 */
export function resolveImport(specifier: string, parent: string): string | undefined {
  if (isBuiltin(specifier)) return undefined
  resolver ??= jitiFactory()(
    parent,
    { transform: jitiTransform, tryNative: false },
    {
      onError: (error) => {
        throw error
      },
      nativeImport,
      createRequire,
    },
  )
  try {
    const url = resolver.esmResolve(specifier, { parentURL: parent, try: true })
    return url?.startsWith('file:') ? fileURLToPath(url) : url
  } catch {
    return undefined
  }
}

/** Every module subpath in package.json's `exports`, which `test/manifest.test.ts` holds it to. */
export const OWN_EXPORTS: Record<string, () => Promise<unknown>> = {
  '': () => import('./index.ts'),
  '/agent': () => import('./agent.ts'),
  '/sandbox': () => import('./sandbox.ts'),
  '/provider/boat': () => import('./provider-boat.ts'),
  '/provider/daytona': () => import('./provider-daytona.ts'),
  '/provider/vercel': () => import('./provider-vercel.ts'),
  '/store/local': () => import('./store-local.ts'),
  '/store/s3': () => import('./store-s3.ts'),
  '/judge': () => import('./judge.ts'),
  '/graders': () => import('./graders.ts'),
  '/graders/match': () => import('./graders-match.ts'),
  '/sessions': () => import('./sessions-spec.ts'),
  '/internal/vm': () => import('./internal-vm.ts'),
  '/internal/vm-api': () => import('./internal-vm-api.ts'),
  '/internal/vm-api/boat': () => import('./internal-vm-api-boat.ts'),
  '/internal/vm-api/daytona': () => import('./internal-vm-api-daytona.ts'),
  '/gateway': () => import('./gateway.ts'),
  '/view': () => import('./view/index.ts'),
  '/view/report': () => import('./view/report/index.ts'),
  '/renderer/markdown': () => import('./renderer/markdown.ts'),
  '/renderer/ascii': () => import('./renderer/ascii.ts'),
  '/testing': () => import('./testing.ts'),
}

async function ownModules(): Promise<Record<string, unknown>> {
  const modules: Record<string, unknown> = {}
  for (const [subpath, load] of Object.entries(OWN_EXPORTS)) {
    const module = await load()
    for (const name of PACKAGE_NAMES) modules[name + subpath] = module
  }
  return modules
}
