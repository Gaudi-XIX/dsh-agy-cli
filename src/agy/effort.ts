export const AGY_EFFORT_TOKENS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export type AgyEffortToken = typeof AGY_EFFORT_TOKENS[number]

export interface SplitModelEffort {
  base: string
  effort?: AgyEffortToken
}

export function splitModelEffort(id: string): SplitModelEffort {
  const separator = id.lastIndexOf('-')
  if (separator <= 0) return { base: id }
  const token = id.slice(separator + 1).toLowerCase()
  if (!AGY_EFFORT_TOKENS.includes(token as AgyEffortToken)) return { base: id }
  return { base: id.slice(0, separator), effort: token as AgyEffortToken }
}
