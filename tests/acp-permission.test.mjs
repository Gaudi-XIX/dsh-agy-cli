import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

// The responder records every decision through the AGY diagnostic log, and the
// dsh-owned turn needs a resolved data root; both are process-wide, so point
// them at a disposable directory before anything imports the provider.
const ROOT = mkdtempSync(join(tmpdir(), 'acp-permission-'))
process.env.DSH_HOME = join(ROOT, 'dsh-home')
process.env.AGY_DIAGNOSTIC_LOG_PATH = join(ROOT, 'diagnostic.jsonl')
// AGY keeps its MCP schema cache under its own settings root; give the gate a
// disposable one so the path assertions do not depend on this machine's agy.
const AGY_SETTINGS_ROOT = join(ROOT, 'agy-settings')
const AGY_CONFIG_ROOT = join(ROOT, 'agy-config')
process.env.DSH_AGY_SETTINGS_ROOT = AGY_SETTINGS_ROOT
process.env.DSH_AGY_CONFIG_ROOT = AGY_CONFIG_ROOT

const {
  AGY_PERMISSION_REQUEST_METHOD,
  agyDataRoots,
  agyPermissionResponse,
  decideAgyPermission,
  isAgyMcpCachePath,
} = await import('../lib/acp/permission.js')
const { AcpClient } = await import('../lib/acp/client.js')
const { AcpSession } = await import('../lib/acp/session.js')
const { AgyAdapter } = await import('../lib/provider/agy.js')

test.after(() => rmSync(ROOT, { recursive: true, force: true }))

/**
 * The two payloads below are copies of what agy 1.5.28 actually sent in a real
 * ACP session (2026-12-17), including `args`/`rawInput` duplication.
 */
const CALL_MCP_TOOL = {
  sessionUpdate: 'tool_call',
  toolCallId: 'call_1',
  name: 'call_mcp_tool',
  args: { ServerName: 'dsh', ToolName: 'read', Arguments: { path: 'README.md' } },
  status: 'pending',
  kind: 'read',
  rawInput: { ServerName: 'dsh', ToolName: 'read', Arguments: { path: 'README.md' } },
}

const READ_FILE = {
  sessionUpdate: 'tool_call',
  toolCallId: 'call_2',
  name: 'read_file',
  args: { Path: join(AGY_SETTINGS_ROOT, 'mcp', 'dsh', 'read.json') },
  status: 'pending',
  kind: 'read',
  title: 'File mcp/dsh/read.json',
  rawInput: { Path: join(AGY_SETTINGS_ROOT, 'mcp', 'dsh', 'read.json') },
  locations: [{ path: join(AGY_SETTINGS_ROOT, 'mcp', 'dsh', 'read.json') }],
}

test('allow: call_mcp_tool reaches a DSH MCP server', () => {
  const decision = decideAgyPermission({ sessionId: 's', toolCall: CALL_MCP_TOOL })
  assert.equal(decision.decision, 'allow')
  assert.equal(decision.tool, 'call_mcp_tool')
})

test('allow: call_mcp_tool accepts the per-session dsh_<id> namespace', () => {
  const decision = decideAgyPermission({
    toolCall: { ...CALL_MCP_TOOL, rawInput: { ...CALL_MCP_TOOL.rawInput, ServerName: 'dsh_e29bbd06' } },
  })
  assert.equal(decision.decision, 'allow')
})

test('deny: call_mcp_tool against a foreign MCP server', () => {
  const decision = decideAgyPermission({
    toolCall: { ...CALL_MCP_TOOL, rawInput: { ...CALL_MCP_TOOL.rawInput, ServerName: 'probe' } },
  })
  assert.equal(decision.decision, 'deny')
  assert.match(decision.reason, /not a DSH server/)
})

test('allow: read_file inside the schema cache of either agy data root', () => {
  const decision = decideAgyPermission({ toolCall: READ_FILE })
  assert.equal(decision.decision, 'allow')
  const other = {
    ...READ_FILE,
    rawInput: { Path: join(AGY_CONFIG_ROOT, 'mcp', 'dsh', 'read_slices.json') },
    locations: [{ path: join(AGY_CONFIG_ROOT, 'mcp', 'dsh', 'read_slices.json') }],
  }
  assert.equal(decideAgyPermission({ toolCall: other }).decision, 'allow')
})

test('deny: read_file outside every schema cache directory', () => {
  const outside = {
    ...READ_FILE,
    rawInput: { Path: join(AGY_SETTINGS_ROOT, 'settings.json') },
    locations: [{ path: join(AGY_SETTINGS_ROOT, 'settings.json') }],
  }
  const decision = decideAgyPermission({ toolCall: outside })
  assert.equal(decision.decision, 'deny')
  assert.match(decision.reason, /outside the agy mcp schema cache/)
})

test('deny: a read whose rawInput path leaves the cache denies even with an inside location', () => {
  const mixed = {
    ...READ_FILE,
    rawInput: { Path: join(ROOT, 'outside.txt') },
    locations: [{ path: join(AGY_SETTINGS_ROOT, 'mcp', 'dsh', 'read.json') }],
  }
  assert.equal(decideAgyPermission({ toolCall: mixed }).decision, 'deny')
})

test('deny: read_file without any path', () => {
  const decision = decideAgyPermission({ toolCall: { name: 'read_file', rawInput: {} } })
  assert.equal(decision.decision, 'deny')
  assert.match(decision.reason, /without a path/)
})

// Experimental image input stages attachments into a directory the session
// advertises through `additionalDirectories`; the agent's own reader has to
// reach that directory, and only that directory.
const STAGED_DIR = join(ROOT, 'agy-images')

test('allow: read_file inside a session additional directory', () => {
  const decision = decideAgyPermission(
    { toolCall: { name: 'read_file', rawInput: { Path: join(STAGED_DIR, 'shot.png') } } },
    { dataRoots: [], readableRoots: [STAGED_DIR] },
  )
  assert.equal(decision.decision, 'allow')
  assert.match(decision.reason, /additional directory/)
})

test('deny: read_file outside the session additional directories', () => {
  const decision = decideAgyPermission(
    { toolCall: { name: 'read_file', rawInput: { Path: join(STAGED_DIR, '..', 'secret.png') } } },
    { dataRoots: [], readableRoots: [STAGED_DIR] },
  )
  assert.equal(decision.decision, 'deny')
})

test('allow: a first-class mcp_dsh_<tool> name is a DSH tool', () => {
  const decision = decideAgyPermission({ toolCall: { name: 'mcp_dsh_shell', kind: 'execute' } })
  assert.equal(decision.decision, 'allow')
  assert.equal(decision.tool, 'mcp_dsh_shell')
})

test('allow: view_file inside a session additional directory', () => {
  const decision = decideAgyPermission(
    { toolCall: { name: 'view_file', rawInput: { Path: join(STAGED_DIR, 'shot.png') } } },
    { dataRoots: [], readableRoots: [STAGED_DIR] },
  )
  assert.equal(decision.decision, 'allow')
  assert.match(decision.reason, /additional directory/)
})

test('deny: view_file outside every allowed directory', () => {
  const decision = decideAgyPermission(
    { toolCall: { name: 'view_file', rawInput: { Path: join(STAGED_DIR, '..', 'secret.png') } } },
    { dataRoots: [], readableRoots: [STAGED_DIR] },
  )
  assert.equal(decision.decision, 'deny')
})

test('deny: a built-in tool that is not a first-class mcp_dsh_ name', () => {
  const decision = decideAgyPermission({ toolCall: { name: 'grep_search', kind: 'search', rawInput: {} } })
  assert.equal(decision.decision, 'deny')
  assert.match(decision.reason, /built-in tools are disabled/)
})

test('deny: every built-in tool, and an unnamed tool call', () => {
  const shell = decideAgyPermission({
    toolCall: {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'echo hi', WaitMsBeforeAsync: 5000, toolSummary: 'echo' },
    },
  })
  assert.equal(shell.decision, 'deny')
  assert.match(shell.reason, /built-in tools are disabled/)
  assert.equal(decideAgyPermission({ toolCall: {} }).decision, 'deny')
  assert.equal(decideAgyPermission({}).decision, 'deny')
})

test('the mcp cache test resolves through agy symlinks', () => {
  assert.equal(isAgyMcpCachePath(join(AGY_SETTINGS_ROOT, 'mcp', 'dsh', 'a.json')), true)
  assert.equal(isAgyMcpCachePath(join(AGY_SETTINGS_ROOT, 'mcp')), false, 'the cache root itself is not a file')
  assert.equal(isAgyMcpCachePath(join(AGY_SETTINGS_ROOT, 'mcp', '..', 'settings.json')), false)
  // Every configured root is present, resolved or not.
  const roots = agyDataRoots()
  assert.equal(roots.includes(resolve(AGY_SETTINGS_ROOT)), true)
  assert.equal(roots.includes(resolve(AGY_CONFIG_ROOT)), true)
})

test('the response selects the option the agent actually offered', () => {
  const offered = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]
  assert.deepEqual(agyPermissionResponse({ decision: 'allow', tool: 'call_mcp_tool', kind: 'read', reason: '' }, offered), {
    outcome: { outcome: 'selected', optionId: 'allow' },
  })
  assert.deepEqual(agyPermissionResponse({ decision: 'deny', tool: 'run_command', kind: 'execute', reason: '' }, offered), {
    outcome: { outcome: 'selected', optionId: 'deny' },
  })
  // A release that renames the ids still maps by kind instead of guessing.
  const renamed = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }]
  assert.deepEqual(agyPermissionResponse({ decision: 'deny', tool: 'x', kind: undefined, reason: '' }, renamed), {
    outcome: { outcome: 'selected', optionId: 'no' },
  })
})

test('the responder never offers an always-allow tier', () => {
  const source = readFileSync(new URL('../src/acp/permission.ts', import.meta.url), 'utf8')
  assert.equal(source.includes('allow_always'), false)
  assert.equal(AGY_PERMISSION_REQUEST_METHOD, 'session/request_permission')
})

/**
 * End-to-end: a real AcpClient + AcpSession against a stub agent that asks for
 * permission with the payload the caller supplies, then echoes DSH's answer.
 */
const STUB_AGENT = `
import { createInterface } from 'node:readline'
const SESSION_ID = 'stub-session'
const pending = new Map()
const write = value => process.stdout.write(JSON.stringify(value) + '\\n')
createInterface({ input: process.stdin }).on('line', line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (typeof message.id === 'number' && pending.has(message.id)) {
    const settle = pending.get(message.id)
    pending.delete(message.id)
    settle(message.result ?? message.error)
    return
  }
  if (typeof message.method !== 'string') return
  const { id, method, params } = message
  if (method === 'initialize') return write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  if (method === 'session/new') return write({ jsonrpc: '2.0', id, result: { sessionId: SESSION_ID } })
  if (method === 'session/prompt') {
    const text = (params.prompt ?? []).map(block => block?.text ?? '').join('')
    const spec = JSON.parse(text.slice(text.indexOf('PERMIT_SPEC=') + 'PERMIT_SPEC='.length))
    const requestId = 900
    const answer = new Promise(settle => pending.set(requestId, settle))
    write({
      jsonrpc: '2.0',
      id: requestId,
      method: 'session/request_permission',
      params: {
        sessionId: SESSION_ID,
        toolCall: spec,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    })
    void answer.then(result => {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer=' + JSON.stringify(result) } } } })
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    })
    return
  }
  if (method === 'session/cancel') return
  if (typeof id === 'number') write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported ' + method } })
})
`

async function answerFor(toolCall) {
  const script = join(ROOT, 'stub-agent.mjs')
  writeFileSync(script, STUB_AGENT, 'utf8')
  const client = new AcpClient({ executable: process.execPath, args: [script] })
  const session = new AcpSession(client)
  try {
    await session.newSession({ cwd: ROOT })
    const texts = []
    await session.prompt(
      [{ type: 'text', text: `PERMIT_SPEC=${JSON.stringify(toolCall)}` }],
      {
        onUpdate: update => {
          if (typeof update.content?.text === 'string') texts.push(update.content.text)
        },
        timeoutMs: 10_000,
      },
    )
    const answer = texts.join('').slice('answer='.length)
    return answer.length === 0 ? undefined : JSON.parse(answer)
  } finally {
    await client.close()
  }
}

test('session answers an allowed MCP tool call with the offered allow option', async () => {
  assert.deepEqual(await answerFor(CALL_MCP_TOOL), {
    outcome: { outcome: 'selected', optionId: 'allow' },
  })
})

test('session answers a built-in tool with the offered reject option', async () => {
  assert.deepEqual(await answerFor({ name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'echo hi' } }), {
    outcome: { outcome: 'selected', optionId: 'deny' },
  })
})

test('every decision reaches the AGY diagnostic log', () => {
  const rows = readFileSync(process.env.AGY_DIAGNOSTIC_LOG_PATH, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .filter(row => row.event === 'acp.permission')
  assert.equal(rows.length >= 2, true)
  assert.equal(rows.some(row => row.decision === 'deny' && row.tool === 'run_command'), true)
  assert.equal(rows.some(row => row.decision === 'allow' && row.tool === 'call_mcp_tool'), true)
})

/**
 * The adapter's side of the contract: what the ACP turn actually receives.
 */
async function turnRequestFrom(config, dependencies) {
  let captured
  const acpTurn = async request => {
    captured = request
    request.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } })
    return { sessionId: 'turn-session', created: true, stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
  }
  const adapter = new AgyAdapter(config, { ...dependencies, acpTurn })
  for await (const chunk of adapter.stream({
    provider: 'agy-test',
    model: 'gemini-test',
    system: 'system',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  })) {
    assert.equal(typeof chunk, 'object')
  }
  return captured
}

test('a dsh-owned turn runs away from the workspace, in the DSH scratch cwd', async () => {
  const request = await turnRequestFrom({ toolPolicy: 'dsh-owned' }, {})
  assert.equal(request?.cwd, join(resolve(process.env.DSH_HOME), 'agy-cli', 'session-cwd'))
  assert.equal(Object.hasOwn(request ?? {}, 'addDirs'), false)
})

test('an agy-owned turn keeps the caller workspace and forwards the preset mode', async () => {
  const workspaceRoot = join(ROOT, 'workspace')
  mkdirSync(workspaceRoot, { recursive: true })
  const request = await turnRequestFrom(
    { toolPolicy: 'agy-owned', agentPreset: 'workspace-write', workspaceRoot },
    {},
  )
  assert.equal(request?.cwd, resolve(workspaceRoot))
  assert.equal(request?.mode, 'accept-edits')
})
