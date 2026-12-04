export interface SessionIdentityOptions {
  readonly sessionId?: unknown
  readonly signal?: unknown
  readonly messages?: unknown
  readonly toolHistory?: unknown
}

const SESSION_HANDLE_PATTERN = /^h:session:[0-9a-f]{54}$/
const originalSessionIds = new WeakMap<object, { readonly originalSessionId: string }>()

function identityKeys(options: SessionIdentityOptions): object[] {
  const keys: object[] = []
  for (const candidate of [options.signal, options.messages, options.toolHistory]) {
    if (typeof candidate !== 'object' || candidate === null) continue
    if (!keys.includes(candidate)) keys.push(candidate)
  }
  return keys
}

export function captureOriginalSessionId(options: SessionIdentityOptions): void {
  const sessionId = options.sessionId
  if (typeof sessionId !== 'string' || SESSION_HANDLE_PATTERN.test(sessionId)) return
  const record = { originalSessionId: sessionId }
  for (const key of identityKeys(options)) originalSessionIds.set(key, record)
}

export function restoreOriginalSessionId(options: SessionIdentityOptions): string | undefined {
  for (const key of identityKeys(options)) {
    const record = originalSessionIds.get(key)
    if (record !== undefined) return record.originalSessionId
  }
  return typeof options.sessionId === 'string' ? options.sessionId : undefined
}
