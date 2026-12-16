/**
 * Session updates captured from a real AGY ACP server (`agy 1.5.28`,
 * `Antigravity ACP Server`) answering the single prompt `ping` in a fresh
 * session, 2026-12-17. Session ids, timestamps and absolute paths were dropped;
 * everything else is verbatim.
 *
 * This is the wire contract the provider must survive. `tests/helpers/`
 * `legacy-acp-turn.mjs` only exists to replay old scenarios and is NOT allowed
 * to define shapes — when the two disagree, this file wins.
 */
export const REAL_TURN_UPDATES = [
  {
    sessionUpdate: 'available_commands_update',
    availableCommands: [],
  },
  {
    sessionUpdate: 'usage_update',
    size: 1048576,
    used: 11762,
  },
  {
    sessionUpdate: 'session_info_update',
    title: 'ping',
    updatedAt: null,
  },
  {
    sessionUpdate: 'agent_message_chunk',
    messageId: 'msg-1',
    content: { type: 'text', text: 'pong' },
  },
]

/** Prompt result captured from the same turn. */
export const REAL_PROMPT_RESULT = {
  stopReason: 'end_turn',
  usage: {
    inputTokens: 11762,
    outputTokens: 26,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 24,
    totalTokens: 11788,
  },
}

/** What the provider must yield for that turn, in order. */
export const REAL_EXPECTED_CHUNKS = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'pong' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'pong' } },
]
