/**
 * Tool-activity gate: the single channel that pauses a running request's idle
 * watchdog while the host executes a tool on its behalf.
 *
 * AGY produces no output at all while it waits for a tool result, so a tool
 * window is indistinguishable from a hang to an inactivity watchdog. The MCP
 * bridge emits `start` before the host runs a tool and `end` once it settles,
 * once per session key: the AGY request's own `_meta.sessionId` and the
 * transport handle the adapter pointed at the DSH session. The gate maps each
 * key onto the sinks of the requests registered for it, so the pause does not
 * depend on those two keys being the same value and the request waiting on the
 * tool is the one whose clock stops.
 */
export type ToolActivityPhase = 'start' | 'end'

/** Idle-control handles a running request hands to the gate. */
export interface IdleControlSink {
  readonly pause: () => void
  readonly resume: () => void
}

/**
 * Binds one request's sink to the gate and returns the unbind function. The
 * request owner calls it when the request settles, so a finished request can
 * never be paused by a later tool call on the same session.
 */
export type IdleControlBinding = (sink: IdleControlSink) => () => void

export class ToolActivityGate {
  private readonly sinks = new Map<string, Set<IdleControlSink>>()
  private readonly depths = new Map<string, number>()

  register(sessionHandle: string, sink: IdleControlSink): () => void {
    let registered = this.sinks.get(sessionHandle)
    if (registered === undefined) {
      registered = new Set<IdleControlSink>()
      this.sinks.set(sessionHandle, registered)
    }
    registered.add(sink)
    // A tool may already be running by the time the request registers (the
    // bridge saw `start` first): pause it now instead of waiting for an `end`
    // that would only resume a clock that never stopped.
    if ((this.depths.get(sessionHandle) ?? 0) > 0) sink.pause()
    return () => {
      const set = this.sinks.get(sessionHandle)
      if (set === undefined) return
      set.delete(sink)
      if (set.size === 0) this.sinks.delete(sessionHandle)
    }
  }

  emit(phase: ToolActivityPhase, sessionHandle: string): void {
    if (phase === 'start') {
      this.depths.set(sessionHandle, (this.depths.get(sessionHandle) ?? 0) + 1)
      for (const sink of this.sinks.get(sessionHandle) ?? []) sink.pause()
      return
    }
    const depth = Math.max(0, (this.depths.get(sessionHandle) ?? 0) - 1)
    if (depth > 0) {
      this.depths.set(sessionHandle, depth)
      return
    }
    this.depths.delete(sessionHandle)
    for (const sink of this.sinks.get(sessionHandle) ?? []) sink.resume()
  }

  depthOf(sessionHandle: string): number {
    return this.depths.get(sessionHandle) ?? 0
  }
}

export function createToolActivityGate(): ToolActivityGate {
  return new ToolActivityGate()
}
