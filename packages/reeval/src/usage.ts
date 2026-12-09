export { addUsage, promptTokens, sumUsage, tokenUsage, totalTokens } from '@reeval/agents/usage'

/** A token count as people read it: `9,512`, `430k`, `1,094k`. */
export const formatTokens = (n: number) =>
  n >= 10_000
    ? `${Math.round(n / 1000).toLocaleString('en-US')}k`
    : Math.round(n).toLocaleString('en-US')

/** Compact token count for CLI tables: `0`, `850`, `1.2k`, `49k`, `1.2M`, `12M`. */
export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  const r = Math.round(n)
  if (r < 1_000) return String(r)
  if (r < 9_950) return `${(r / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  if (r < 999_500) return `${Math.round(r / 1_000)}k`
  if (r < 9_950_000) return `${(r / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (r < 999_500_000) return `${Math.round(r / 1_000_000)}M`
  if (r < 9_950_000_000) return `${(r / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`
  return `${Math.round(r / 1_000_000_000)}B`
}
