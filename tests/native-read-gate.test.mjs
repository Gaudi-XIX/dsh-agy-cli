import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AgyAdapter } from '../lib/provider/agy.js'
import {
  NATIVE_READ_GATE_DENY_REASON,
  NATIVE_READ_GATE_ENV,
  NATIVE_READ_GATE_HOOKS_TIMEOUT_SECONDS,
  NATIVE_READ_GATE_WATCHDOG_MS,
  nativeReadGateEnv,
  prepareNativeReadGate,
} from '../lib/provider/native-read-gate.js'
import { legacyTurn } from './helpers/legacy-acp-turn.mjs'

// A disposable DSH_HOME keeps the scratch cwd (and its hook assets) under tmp.
const HOME_DIR = mkdtempSync(join(tmpdir(), 'native-read-gate-home-'))
process.env.DSH_HOME = HOME_DIR
const ROOTS_DIR = mkdtempSync(join(tmpdir(), 'native-read-gate-roots-'))
const SETTINGS_ROOT = join(ROOTS_DIR, 'settings')
const CONFIG_ROOT = join(ROOTS_DIR, 'config')
process.env.DSH_AGY_SETTINGS_ROOT = SETTINGS_ROOT
process.env.DSH_AGY_CONFIG_ROOT = CONFIG_ROOT
test.after(() => {
  rmSync(HOME_DIR, { recursive: true, force: true })
  rmSync(ROOTS_DIR, { recursive: true, force: true })
})

const scriptPathOf = dir => prepareNativeReadGate(dir).scriptPath

/** Minimal DSH context so a dsh-owned turn can resolve its workspace. */
function trustedDshContext() {
  const cwd = process.cwd()
  const session = { id: 'session-1', header: { id: 'session-1', cwd }, events: [] }
  const services = {
    sessions: { get: id => (id === session.id ? session : undefined) },
    workspaceRegistry: {
      resolveByPath: async path => ({ path, sessionIds: [session.id], status: async () => 'ok' }),
    },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) },
    permissionPresets: { current: () => 'workspace-write' },
    approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
  }
  return { get: name => services[name] }
}

/** Spawn the generated .mjs exactly as the hook wrapper would, and parse its one JSON line. */
function runGate(dir, payload, roots) {
  const scriptPath = scriptPathOf(dir)
  const env = { ...process.env, [NATIVE_READ_GATE_ENV]: JSON.stringify(roots) }
  const input = typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload)
  const result = spawnSync(process.execPath, [scriptPath], { input, encoding: 'utf8', env })
  const stdout = result.stdout ?? ''
  const lines = stdout.split(/\r?\n/).filter(line => line.trim().length > 0)
  return { status: result.status, lines, stdout }
}

function decisionOf(dir, payload, roots) {
  const outcome = runGate(dir, payload, roots)
  assert.equal(outcome.status, 0, `hook must exit 0, got ${outcome.status}: ${outcome.stdout}`)
  assert.equal(outcome.lines.length, 1, `hook must print exactly one JSON line, got: ${outcome.stdout}`)
  const parsed = JSON.parse(outcome.lines[0])
  assert.ok(['deny', 'force_ask'].includes(parsed.decision), `unexpected decision ${parsed.decision}`)
  return parsed.decision
}

test('prepareNativeReadGate lands hooks.json, the decision script and the win32 wrapper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-read-gate-assets-'))
  try {
    const assets = prepareNativeReadGate(dir)
    assert.ok(existsSync(assets.hooksJsonPath), 'hooks.json must exist')
    assert.ok(existsSync(assets.scriptPath), 'decision script must exist')
    const doc = JSON.parse(readFileSync(assets.hooksJsonPath, 'utf8'))
    const entry = doc.hooks.PreToolUse[0]
    assert.equal(entry.matcher, 'read_file|view_file')
    assert.equal(entry.hooks.length, 1)
    assert.equal(entry.hooks[0].type, 'command')
    assert.equal(entry.hooks[0].timeout, NATIVE_READ_GATE_HOOKS_TIMEOUT_SECONDS)
    assert.equal(NATIVE_READ_GATE_HOOKS_TIMEOUT_SECONDS, 15)
    if (process.platform === 'win32') {
      assert.equal(assets.cmdPath === undefined, false, 'win32 must produce a .cmd wrapper')
      assert.equal(entry.hooks[0].command, `"${assets.cmdPath}"`)
      const wrapper = readFileSync(assets.cmdPath, 'utf8')
      assert.match(wrapper, /@ECHO OFF/)
      assert.match(wrapper, /ELECTRON_RUN_AS_NODE=1/)
      assert.match(wrapper, /native-read-gate\.mjs/)
      assert.ok(wrapper.includes(process.execPath), 'wrapper must run the current Node executable')
    } else {
      assert.equal(assets.cmdPath, undefined)
      assert.equal(entry.hooks[0].command, `"${process.execPath}" "${assets.scriptPath}"`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('prepareNativeReadGate is idempotent: a second call rewrites nothing and keeps mtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-read-gate-idem-'))
  try {
    const first = prepareNativeReadGate(dir)
    const hooksMtime = statSync(first.hooksJsonPath).mtimeMs
    const scriptMtime = statSync(first.scriptPath).mtimeMs
    await new Promise(resolve => setTimeout(resolve, 25))
    const second = prepareNativeReadGate(dir)
    assert.deepEqual(second, first)
    assert.equal(statSync(second.hooksJsonPath).mtimeMs, hooksMtime)
    assert.equal(statSync(second.scriptPath).mtimeMs, scriptMtime)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nativeReadGateEnv serialises deduped non-empty roots as a JSON array', () => {
  const env = nativeReadGateEnv(['C:\\agy\\mcp', 'c:\\AGY\\mcp', '   ', 'D:\\staging'])
  assert.deepEqual(Object.keys(env), [NATIVE_READ_GATE_ENV])
  assert.deepEqual(JSON.parse(env[NATIVE_READ_GATE_ENV]), ['C:\\agy\\mcp', 'D:\\staging'])
})

test('the gate denies every non-allowed shape and force_asks the allowed ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-read-gate-matrix-'))
  try {
    const mcpRoot = join(dir, 'mcp')
    const imageRoot = join(dir, 'image-staging')
    const roots = [mcpRoot, imageRoot]
    const cases = [
      // Allowed roots: the ACP permission responder gets the final say.
      ['mcp cache read', { toolCall: { name: 'read_file', args: { path: join(mcpRoot, 'server', 'tool.json') } } }, 'force_ask'],
      ['mcp cache as file:// url', { toolCall: { name: 'read_file', args: { path: 'file:///' + join(mcpRoot, 'x.json').replace(/\\/g, '/') } } }, 'force_ask'],
      ['staged image view_file', { toolCall: { name: 'view_file', args: { path: join(imageRoot, 'shot.png') } } }, 'force_ask'],
      ['dots that stay inside a root', { toolCall: { name: 'view_file', args: { path: join(mcpRoot, 'a', '..', 'b.json') } } }, 'force_ask'],
      ['multiple candidates all inside', { toolCall: { name: 'read_file', args: { a: join(mcpRoot, '1.json'), b: join(imageRoot, '2.png') } } }, 'force_ask'],
      // Outside every root: in-band denial.
      ['workspace doc', { toolCall: { name: 'read_file', args: { path: 'D:\\DSBOT\\docs\\ops-dispatch.md' } } }, 'deny'],
      ['brain output.txt', { toolCall: { name: 'read_file', args: { path: 'C:\\Users\\toast\\.gemini\\antigravity-cli\\brain\\id\\.system_generated\\steps\\3\\output.txt' } } }, 'deny'],
      ['relative path', { toolCall: { name: 'read_file', args: { path: '../../../../../Project/PRODUCT.md' } } }, 'deny'],
      ['dots that escape the root', { toolCall: { name: 'read_file', args: { path: join(mcpRoot, '..', '..', 'escape.txt') } } }, 'deny'],
      ['multiple candidates one outside', { toolCall: { name: 'read_file', args: { a: join(mcpRoot, '1.json'), b: 'D:\\x\\y.txt' } } }, 'deny'],
      ['unc file url', { toolCall: { name: 'read_file', args: { path: 'file://host/share/x' } } }, 'deny'],
      // Undecidable shapes: force_ask, never a hard deny on something unreadable.
      ['control character', { toolCall: { name: 'read_file', args: { path: 'C:\\a\u0001b' } } }, 'deny'],
      ['no path candidates', { toolCall: { name: 'read_file', args: {} } }, 'force_ask'],
      ['no tool name', { foo: 1 }, 'force_ask'],
      ['unmatched tool name', { toolCall: { name: 'run_command', args: { cmd: 'x' } } }, 'force_ask'],
      ['rawInput subtree', { toolCall: { name: 'read_file', rawInput: { file_path: join(mcpRoot, 'z.json') } } }, 'force_ask'],
    ]
    for (const [label, payload, expected] of cases) {
      assert.equal(decisionOf(dir, payload, roots), expected, label)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bad env and unknown payloads force_ask instead of crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-read-gate-badenv-'))
  try {
    const scriptPath = scriptPathOf(dir)
    const payload = JSON.stringify({ toolCall: { name: 'read_file', args: { path: 'C:\\a' } } })
    for (const bad of ['', 'not json', '{}', 'null', '[]']) {
      const env = { ...process.env, [NATIVE_READ_GATE_ENV]: bad }
      const result = spawnSync(process.execPath, [scriptPath], { input: payload, encoding: 'utf8', env })
      assert.equal(result.status, 0, `bad env ${JSON.stringify(bad)} must exit 0`)
      const line = (result.stdout ?? '').trim()
      assert.equal(JSON.parse(line).decision, 'force_ask', `bad env ${JSON.stringify(bad)} must force_ask`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('empty, non-JSON, binary and oversized stdin never crash and print one JSON object', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-read-gate-stdin-'))
  try {
    const roots = [join(dir, 'mcp')]
    const oversized = 'x'.repeat(5 * 1024 * 1024 + 16)
    const inputs = [
      ['empty', ''],
      ['whitespace', '   \n  '],
      ['non-json', 'not-json at all'],
      ['binary junk', Buffer.from([0, 1, 2, 255, 254, 0])],
      ['oversized', oversized],
    ]
    for (const [label, input] of inputs) {
      const outcome = runGate(dir, input, roots)
      assert.equal(outcome.status, 0, `${label} must exit 0`)
      assert.equal(outcome.lines.length, 1, `${label} must print exactly one JSON line`)
      assert.equal(JSON.parse(outcome.lines[0]).decision, 'force_ask', label)
      assert.equal(/"allow"/.test(outcome.stdout), false, `${label} must never emit allow`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the watchdog fires well before the 15s AGY hook timeout and the script never says allow', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-read-gate-watchdog-'))
  try {
    const script = readFileSync(scriptPathOf(dir), 'utf8')
    assert.equal(NATIVE_READ_GATE_WATCHDOG_MS, 5000)
    assert.match(script, /const WATCHDOG_MS = 5000/)
    assert.ok(NATIVE_READ_GATE_WATCHDOG_MS < NATIVE_READ_GATE_HOOKS_TIMEOUT_SECONDS * 1000, 'watchdog must be under the 15s hook timeout')
    assert.equal(/decision: 'allow'|"decision":"allow"/.test(script), false, 'the script must never be able to emit allow')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the watchdog answers force_ask and exits 0 when stdin never closes', { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-read-gate-open-stdin-'))
  try {
    const scriptPath = scriptPathOf(dir)
    const env = { ...process.env, [NATIVE_READ_GATE_ENV]: JSON.stringify([join(dir, 'mcp')]) }
    const startedAt = Date.now()
    const child = spawn(process.execPath, [scriptPath], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    // Keep stdin open: write a partial frame and never end() it, so only the
    // in-script watchdog can settle the call. AGY itself never closes stdin
    // before a decision, and the hook must not hang to its 15s timeout.
    child.stdin.write('{"toolCall":{"name":"read_file","args":')
    const outcome = await new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => resolve({ code, stdout, stderr, elapsedMs: Date.now() - startedAt }))
    })
    const lines = outcome.stdout.split(/\r?\n/).filter(line => line.trim().length > 0)
    assert.equal(outcome.code, 0, `hook must exit 0, got ${outcome.code}: ${outcome.stderr}`)
    assert.equal(lines.length, 1, `hook must print exactly one JSON line, got: ${outcome.stdout}`)
    assert.equal(JSON.parse(lines[0]).decision, 'force_ask')
    assert.ok(outcome.elapsedMs >= 4000, `watchdog must wait roughly its 5s budget, fired after ${outcome.elapsedMs}ms`)
    assert.ok(outcome.elapsedMs < 10000, `watchdog must fire well under the 10s test timeout, took ${outcome.elapsedMs}ms`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a dsh-owned turn carries the allow roots and lands the hook in its scratch cwd', async () => {
  const captured = []
  const fakeRunner = events => async request => {
    captured.push(request)
    for (const event of events) {
      await new Promise(resolve => setTimeout(resolve, 1))
      request.onStdoutLine?.(JSON.stringify(event))
    }
    return { exitCode: 0, signal: null, termination: 'completed', stdoutLines: [], stderr: '', durationMs: 1 }
  }
  const request = {
    provider: 'agy-test',
    model: 'gemini-test',
    system: 'system prompt',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'reply 123' }] }],
  }
  const readFileTool = {
    name: 'read_file',
    description: 'Read one text file.',
    parameters: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string', minLength: 1 } } },
  }
  const adapter = new AgyAdapter({ model: 'gemini-test', toolPolicy: 'dsh-owned' }, {
    dshContext: trustedDshContext(),
    acpTurn: legacyTurn(fakeRunner([
      { event: 'step_update', step_update: { text_delta: '{"kind":"tool_call","name":"read_file","arguments":{"path":"fixture.txt"}}' } },
      { event: 'result', result: { status: 'SUCCESS', response: '{"kind":"tool_call","name":"read_file","arguments":{"path":"fixture.txt"}}', usage: { total_tokens: 5 } } },
    ])),
  })
  for await (const _chunk of adapter.stream({ ...request, model: 'claude-sonnet-4-6', sessionId: 'session-1', tools: [readFileTool] })) { /* drain */ }

  const turn = captured[0]
  assert.ok(turn.env, 'the dsh-owned turn must carry an env')
  assert.equal(turn.env.PATH, process.env.PATH, 'PATH must survive the env merge')
  const rawRoots = turn.env[NATIVE_READ_GATE_ENV]
  assert.equal(typeof rawRoots, 'string')
  const roots = JSON.parse(rawRoots)
  assert.ok(Array.isArray(roots) && roots.length > 0)
  const expectedMcp = join(resolve(SETTINGS_ROOT), 'mcp').toLowerCase()
  assert.ok(roots.some(root => root.toLowerCase() === expectedMcp), `roots must include ${expectedMcp}: ${rawRoots}`)
  assert.ok(existsSync(join(turn.cwd, '.agents', 'hooks.json')), 'the scratch cwd must hold the gate hooks.json')
})

test('the deny reason is the fixed tool-contract message', () => {
  assert.equal(NATIVE_READ_GATE_DENY_REASON, 'Native read_file/view_file is disabled in DSH; use mcp_dsh_* tools.')
})
