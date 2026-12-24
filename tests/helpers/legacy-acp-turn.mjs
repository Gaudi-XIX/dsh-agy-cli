/**
 * Adapter for the pre-ACP provider tests.
 *
 * The old tests faked `runAgyProcess` and spoke AGY's stream-json events at it.
 * The provider now drives an ACP turn, so the fixtures stay as they are and this
 * turns their emitted events into `session/update` values: an `agent_response`
 * step becomes an `agent_message_chunk`, a tool step becomes a `tool_call`, and
 * the terminal `result` event settles the prompt.
 */

function resultFields(event) {
  const nested = event.result
  if (nested !== null && typeof nested === 'object') return nested
  return event
}

function eventUpdates(event) {
  if (event === null || typeof event !== 'object') return []
  if (event.event === 'step_update' && typeof event.step_update?.text_delta === 'string') {
    return [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: event.step_update.text_delta } }]
  }
  if (event.event === 'step_update') {
    const step = event.step ?? event.step_update ?? {}
    const stepType = step.step_type ?? step.stepType
    if (stepType === 'agent_response') {
      const text = typeof step.text === 'string' ? step.text : ''
      return text.length === 0 ? [] : [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }]
    }
    if (stepType === 'tool') {
      const info = step.tool_info ?? step.toolInfo ?? {}
      const name = typeof info.name === 'string' ? info.name : (step.tool_name ?? 'tool')
      const status = step.state ?? step.status
      const acpStatus = status === 'ACTIVE'
        ? 'in_progress'
        : status === 'DONE'
          ? 'completed'
          : status === 'ERROR' || status === 'FAILED'
            ? 'failed'
            : status
      return [{
        sessionUpdate: 'tool_call',
        toolCallId: `legacy-${step.step_index ?? event.step_index ?? event.stepIndex ?? 0}`,
        title: name,
        kind: 'other',
        rawInput: info.parameters ?? info.arguments ?? {},
        ...(typeof acpStatus === 'string' ? { status: acpStatus } : {}),
      }]
    }
    return []
  }
  return []
}

/**
 * Wraps a legacy fake runner (`request => ProcessResult`) as an ACP turn.
 * The fake keeps seeing the request fields it always read, including
 * `onStdoutLine`, so its bodies need no edit.
 */
export function legacyTurn(fake) {
  return async function turn(request) {
    const emitted = []
    let earlySessionId
    const legacyRequest = {
      // The pre-ACP seam handed the runner the prompt text and the runner built
      // the wire frame itself, so legacy assertions read the raw prompt.
      prompt: request.prompt,
      text: request.prompt,
      conversation: request.conversation,
      args: [],
      cwd: request.cwd,
      env: request.env,
      addDirs: request.addDirs,
      mcpServers: request.mcpServers,
      mcpAttempt: request.mcpAttempt,
      onMcpPreloadAttempt: request.onMcpPreloadAttempt,
      onPermissionDecision: request.onPermissionDecision,
      stdinMode: 'hold',
      model: request.model,
      mode: request.mode,
      reasoningEffort: request.reasoningEffort,
      timeoutMs: request.timeoutMs,
      idleTimeoutMs: request.idleTimeoutMs,
      signal: request.signal,
      onStdoutLine: line => {
        if (typeof line !== 'string') return
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch {
          return
        }
        emitted.push(parsed)
        // The pre-ACP seam announced its conversation with an `init` event mid
        // turn; ACP hands the id over from session/new, before the prompt. Both
        // arrive before the turn settles, so a fixture that emits `init` keeps
        // that conversation addressable even when the turn then fails.
        const announced = parsed.conversation_id ?? parsed.conversationId
        if (typeof announced === 'string' && announced.length > 0) {
          earlySessionId = announced
          request.onSession?.(announced)
        }
      },
      completed: (response, usage) => ({ exitCode: 0, response, usage }),
      failed: (response, usage) => ({ exitCode: 1, response, usage }),
      started: true,
    }
    const outcome = await fake(legacyRequest)
    if (outcome.termination === 'output-limit') {
      const limited = new Error('AGY output exceeded the configured byte limit')
      limited.code = 'OUTPUT_LIMIT'
      throw limited
    }
    if (outcome.termination === 'aborted') {
      const aborted = new Error('AGY request aborted by caller')
      aborted.name = 'AbortError'
      throw aborted
    }
    // The ACP runner raises a timeout as an LlmError; the legacy seam returned
    // a `termination` word, so the fixture translates it here.
    if (outcome.termination === 'timeout') {
      const { LlmError } = await import('@deepseek-ai/dsh-llm')
      throw new LlmError('AGY request exceeded the configured wall-clock timeout', 'TIMEOUT')
    }

    let text = ''
    let status
    let usage
    let sessionId = earlySessionId ?? request.conversation
    for (const event of emitted) {
      const topId = event.conversation_id ?? event.conversationId
      if (typeof topId === 'string' && topId.length > 0) sessionId = topId
      for (const update of eventUpdates(event)) {
        if (update.sessionUpdate === 'agent_message_chunk') text += update.content.text
        request.onUpdate?.(update)
      }
      if (event.event === 'result' || event.type === 'result') {
        const fields = resultFields(event)
        if (typeof fields.response === 'string') {
          const tail = fields.response.startsWith(text) ? fields.response.slice(text.length) : fields.response
          if (tail.length > 0) {
            request.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tail } })
          }
          text = text.length > fields.response.length ? text : text + tail
        }
        if (typeof fields.status === 'string') status = fields.status
        if (fields.usage !== undefined && fields.usage !== null) usage = fields.usage
        const id = fields.conversation_id ?? fields.conversationId
        if (typeof id === 'string' && id.length > 0) sessionId = id
      }
    }

    const exitCode = typeof outcome?.exitCode === 'number' ? outcome.exitCode : 0
    if (status === undefined && exitCode !== 0) status = 'ERROR'
    // AGY success statuses collapse onto the ACP stop reason; only real failures
    // keep their own word so the provider still classifies them as failures.
    if (typeof status === 'string' && /^(SUCCESS|COMPLETED|OK)$/i.test(status)) status = 'end_turn'
    if (usage === undefined && outcome?.usage !== undefined) usage = outcome.usage

    return {
      sessionId: sessionId ?? 'legacy-session',
      created: request.conversation === undefined,
      stopReason: status === undefined ? 'end_turn' : status,
      ...(usage === undefined ? {} : { usage }),
    }
  }
}
