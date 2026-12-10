// Zero-dependency lookup hooks so fingerprinting (`eval-source.ts`, `grade/digest.ts`) and trial
// stack recording (`trial/record.ts`) don't pull `engine/loader.ts` (and its source-map/tsconfig
// deps) into processes that haven't loaded any eval file.
type OriginalTextLookup = (text: string, file?: string) => string | undefined
type OriginalStackLookup = (stack: string) => string

let textLookup: OriginalTextLookup | undefined
let stackLookup: OriginalStackLookup | undefined

export function registerOriginalText(fn: OriginalTextLookup): void {
  textLookup = fn
}

export function lookupOriginalText(text: string, file?: string): string | undefined {
  return textLookup?.(text, file)
}

export function registerOriginalStack(fn: OriginalStackLookup): void {
  stackLookup = fn
}

export function lookupOriginalStack(stack: string): string | undefined {
  return stackLookup?.(stack)
}
