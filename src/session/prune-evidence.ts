/** 成对且自洽的裁剪证据；两侧要么同时出现，要么都不出现。 */
export interface PruneEvidence {
  readonly pruneProjectionHash: string
  readonly toolResultTextLength: number
}

/** 生产者是 sha256(hex) 的前 16 位小写十六进制。 */
export const PRUNE_EVIDENCE_HASH_PATTERN: RegExp = /^[0-9a-f]{16}$/

/**
 * 入口守卫：一条持久化记录里的裁剪证据只有在两侧都合格时才放行。
 * 返回 undefined 表示这条记录没有可用裁剪证据（不是记录无效），调用方照常保留绑定。
 */
export function admitPruneEvidence(entry: Record<string, unknown>): PruneEvidence | undefined {
  const hash = entry.pruneProjectionHash
  const length = entry.toolResultTextLength
  if (typeof hash !== 'string' || !PRUNE_EVIDENCE_HASH_PATTERN.test(hash)) return undefined
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return undefined
  return { pruneProjectionHash: hash, toolResultTextLength: length }
}
