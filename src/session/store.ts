export interface SessionRecord {
  readonly sessionId: string
  /**
   * AGY session id issued by `session/new`, and the only value a later turn
   * may pass to `session/resume`. Records written before the ACP transport
   * carry no value here, which makes them unbound: their next turn creates a
   * fresh session and replays the full DSH history.
   */
  readonly agySessionId?: string
  /**
   * Read-only legacy field: the stream-json era conversation id. Nothing
   * writes it any more, and it never authorises a resume.
   */
  readonly conversationId?: string
  readonly updatedAt: number
  /**
   * Fingerprint of the DSH history this conversation already holds, as
   * `sha256(serialize(system + messages))` (first 16 hex chars), plus the
   * message count it covered. Design borrowed from dsh-agy-safe's history
   * chain: on a resumed turn the prefix is re-serialized locally and compared,
   * so an edited, compacted or truncated DSH history is detected before a
   * delta prompt lands on stale AGY context — the turn then falls back to the
   * full-history replay instead of answering from the wrong conversation.
   * Both fields are optional: records written before the chain existed simply
   * skip the check.
   */
  readonly chainHash?: string
  readonly messageCount?: number
  /** Digests of the last min(TAIL_ANCHOR_MESSAGES, messages.length) messages. */
  readonly tailHashes?: readonly string[]
  /**
   * Digest of the same window with every tool-result text reduced to a head and
   * a tail probe: `sha256(serialize(system + probed messages))` (first 16 hex),
   * plus the merged text length of those results in UTF-16 code units. The host
   * prunes an oversized tool result in place — it keeps the head and the tail,
   * swaps the middle, and leaves the tool call, the errors and the metadata
   * untouched — so this projection is equal before and after that rewrite while
   * `chainHash` is not. Both fields are optional: a record written before them
   * carries no evidence and falls back to bootstrapping.
   */
  readonly pruneProjectionHash?: string
  readonly toolResultTextLength?: number
  /** The previous turn was cancelled by the user; its output is incomplete. */
  readonly cancelled?: boolean
}

/** Optional fingerprint metadata carried alongside a conversation binding. */
export interface SessionFingerprint {
  readonly chainHash: string
  readonly messageCount: number
  /** Digests of the last min(TAIL_ANCHOR_MESSAGES, messages.length) messages. */
  readonly tailHashes?: readonly string[]
  /** Projection over the same window that survives an in-place tool-result prune. */
  readonly pruneProjectionHash?: string
  /** Merged UTF-16 code-unit length of the tool-result texts in that window. */
  readonly toolResultTextLength?: number
}

export interface SessionStore {
  get(sessionId: string): SessionRecord | undefined
  set(sessionId: string, agySessionId: string, fingerprint?: SessionFingerprint): SessionRecord
  /**
   * Flag an existing record as cancelled (previous turn aborted). Updates
   * only: a missing record is a no-op returning false, so a deliberately
   * deleted binding is never resurrected. The fingerprint, when provided,
   * is written back because any mid-turn `set` rebuilt the record.
   */
  markCancelled(sessionId: string, fingerprint?: SessionFingerprint): boolean
  delete(sessionId: string): boolean
  clear(): void
}

/** In-memory mapping; losing it on plugin restart falls back to full DSH history. */
export class InMemorySessionStore implements SessionStore {
  private readonly records = new Map<string, SessionRecord>()

  get(sessionId: string): SessionRecord | undefined {
    const record = this.records.get(sessionId)
    return record === undefined ? undefined : { ...record }
  }

  set(sessionId: string, agySessionId: string, fingerprint?: SessionFingerprint): SessionRecord {
    const record: SessionRecord = {
      sessionId,
      agySessionId,
      updatedAt: Date.now(),
      ...(fingerprint === undefined ? {} : { chainHash: fingerprint.chainHash, messageCount: fingerprint.messageCount, ...(fingerprint.tailHashes === undefined ? {} : { tailHashes: fingerprint.tailHashes }), ...(fingerprint.pruneProjectionHash === undefined ? {} : { pruneProjectionHash: fingerprint.pruneProjectionHash }), ...(fingerprint.toolResultTextLength === undefined ? {} : { toolResultTextLength: fingerprint.toolResultTextLength }) }),
    }
    this.records.set(sessionId, record)
    return { ...record }
  }

  markCancelled(sessionId: string, fingerprint?: SessionFingerprint): boolean {
    const existing = this.records.get(sessionId)
    if (existing === undefined) return false
    const effective = fingerprint ?? (existing.chainHash !== undefined && existing.messageCount !== undefined
      ? { chainHash: existing.chainHash, messageCount: existing.messageCount, ...(existing.tailHashes === undefined ? {} : { tailHashes: existing.tailHashes }), ...(existing.pruneProjectionHash === undefined ? {} : { pruneProjectionHash: existing.pruneProjectionHash }), ...(existing.toolResultTextLength === undefined ? {} : { toolResultTextLength: existing.toolResultTextLength }) }
      : undefined)
    const record: SessionRecord = {
      sessionId,
      ...(existing.agySessionId === undefined ? {} : { agySessionId: existing.agySessionId }),
      ...(existing.conversationId === undefined ? {} : { conversationId: existing.conversationId }),
      updatedAt: Date.now(),
      ...(effective === undefined ? {} : { chainHash: effective.chainHash, messageCount: effective.messageCount, ...(effective.tailHashes === undefined ? {} : { tailHashes: effective.tailHashes }), ...(effective.pruneProjectionHash === undefined ? {} : { pruneProjectionHash: effective.pruneProjectionHash }), ...(effective.toolResultTextLength === undefined ? {} : { toolResultTextLength: effective.toolResultTextLength }) }),
      cancelled: true,
    }
    this.records.set(sessionId, record)
    return true
  }

  delete(sessionId: string): boolean {
    return this.records.delete(sessionId)
  }

  clear(): void {
    this.records.clear()
  }
}

/** Serialize calls for one Session while allowing different Sessions to run concurrently. */
export class SessionRegistry implements SessionStore {
  private readonly store: SessionStore
  private readonly locks = new Map<string, Promise<void>>()

  constructor(store: SessionStore = new InMemorySessionStore()) {
    this.store = store
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.store.get(sessionId)
  }

  set(sessionId: string, agySessionId: string, fingerprint?: SessionFingerprint): SessionRecord {
    return this.store.set(sessionId, agySessionId, fingerprint)
  }

  markCancelled(sessionId: string, fingerprint?: SessionFingerprint): boolean {
    return this.store.markCancelled(sessionId, fingerprint)
  }

  delete(sessionId: string): boolean {
    return this.store.delete(sessionId)
  }

  clear(): void {
    this.store.clear()
  }

  async acquire(sessionId: string): Promise<() => void> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve()
    let releaseCurrent!: () => void
    const current = new Promise<void>(resolve => { releaseCurrent = resolve })
    const tail = previous.then(() => current)
    this.locks.set(sessionId, tail)
    await previous

    let released = false
    return () => {
      if (released) return
      released = true
      releaseCurrent()
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId)
    }
  }
}
