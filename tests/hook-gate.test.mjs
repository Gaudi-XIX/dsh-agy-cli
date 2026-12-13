import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGY_HOOK_GATE_FAILED,
  AgyHookGateError,
  prepareHookGateSandboxSync,
  preflightHookGate,
  verifyHooksJsonParse,
} from '../lib/agy/hook-gate.js'

async function makeSandbox(dirName) {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-hook-gate-'))
  const sandboxDir = join(parent, dirName)
  return { parent, sandbox: prepareHookGateSandboxSync(sandboxDir) }
}

async function rmSandbox(parent) {
  await rm(parent, { recursive: true, force: true })
}

test('hook gate sandbox writes the five assets with the quoted .cmd wrapper', async () => {
  const { parent, sandbox } = await makeSandbox('plain-ws')
  try {
    const hooksJson = JSON.parse(await readFile(sandbox.hooksJsonPath, 'utf8'))
    const handler = hooksJson.hooks.PreToolUse[0]
    assert.equal(handler.matcher, '*')
    assert.equal(handler.hooks[0].type, 'command')
    assert.equal(handler.hooks[0].timeout, 20)
    // Windows wrapper: quoted absolute .cmd path inside the command string.
    assert.equal(handler.hooks[0].command, `"${sandbox.gateCmdPath}"`)
    assert.match(handler.hooks[0].command, /^".*tool-gate\.cmd"$/)

    const cmd = await readFile(sandbox.gateCmdPath, 'utf8')
    assert.match(cmd, /^@ECHO OFF\r?\n/)
    assert.match(cmd, /set "ELECTRON_RUN_AS_NODE=1"/)
    assert.match(cmd, /"[^"]+" "%~dp0tool-gate\.mjs"/)

    const gate = await readFile(sandbox.gateScriptPath, 'utf8')
    assert.match(gate, /const MCP_TOOL_PREFIX = "mcp_dsh_"/)
    assert.match(gate, /decision/)
    // Negative guard: the retired 1.5.19 wrapper name must not survive in the gate.
    assert.equal(gate.includes('call_mcp_tool'), false)

    const skills = JSON.parse(await readFile(sandbox.skillsJsonPath, 'utf8'))
    assert.deepEqual(skills, { entries: [] })

    const agentsMd = await readFile(sandbox.agentsMdPath, 'utf8')
    assert.match(agentsMd, /mcp_dsh_/)
    assert.ok(agentsMd.includes('DSH MCP server'))
    // Negative guard: the bridge notice must not point at a name 1.5.28 no longer exposes.
    assert.equal(agentsMd.includes('call_mcp_tool'), false)

    // Idempotent: re-preparing leaves all assets untouched (same mtime size is
    // not enough — compare against a marker written between the two calls).
    await writeFile(sandbox.gateScriptPath, await readFile(sandbox.gateScriptPath, 'utf8'))
    const before = (await stat(sandbox.gateCmdPath)).mtimeMs
    await new Promise(resolve => setTimeout(resolve, 20))
    prepareHookGateSandboxSync(sandbox.sandboxDir)
    const after = (await stat(sandbox.gateCmdPath)).mtimeMs
    assert.equal(before, after)
  } finally {
    await rmSandbox(parent)
  }
})

test('gate probes: deny built-ins, allow the DSH MCP bridge, fail closed on malformed input', { skip: process.platform !== 'win32' && 'win32-only real .cmd chain' }, async () => {
  const { parent, sandbox } = await makeSandbox('probe-ws')
  try {
    const outcome = await preflightHookGate(sandbox)
    assert.equal(outcome.ok, true)

    // Direct chain probes (not via preflightHookGate) for explicit coverage.
    const result = spawnSync('cmd.exe', ['/c', `"${sandbox.gateCmdPath}"`], {
      cwd: sandbox.sandboxDir,
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'echo x' } },
      }),
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      shell: false,
    })
    assert.equal(JSON.parse(result.stdout).decision, 'deny')
  } finally {
    await rmSandbox(parent)
  }
})

test('fail-closed: corrupt hooks.json makes preflight and parse check throw AGY_HOOK_GATE_FAILED', async () => {
  const { parent, sandbox } = await makeSandbox('failclosed-ws')
  try {
    await writeFile(sandbox.hooksJsonPath, '{ hooks: truncated', 'utf8')
    assert.throws(() => verifyHooksJsonParse(sandbox), error => {
      assert.ok(error instanceof AgyHookGateError)
      assert.equal(error.code, AGY_HOOK_GATE_FAILED)
      return true
    })
    await assert.rejects(() => preflightHookGate(sandbox), error => {
      assert.ok(error instanceof AgyHookGateError)
      assert.equal(error.code, AGY_HOOK_GATE_FAILED)
      return true
    })
    // Restore: preflight passes again.
    await writeFile(
      sandbox.hooksJsonPath,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${sandbox.gateCmdPath}"`, timeout: 20 }] }] } }),
      'utf8',
    )
    const outcome = await preflightHookGate(sandbox)
    assert.equal(outcome.ok, true)
  } finally {
    await rmSandbox(parent)
  }
})

test('gate narrow allowance: staged view_file allowed, other built-ins denied', { skip: process.platform !== 'win32' && 'win32-only real .cmd chain' }, async () => {
  const { parent, sandbox } = await makeSandbox('view-file-ws')
  try {
    const decide = (name, args) => JSON.parse(spawnSync('cmd.exe', ['/c', '"' + sandbox.gateCmdPath + '"'], {
      cwd: sandbox.sandboxDir,
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { id: 't1', name, args } }),
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      shell: false,
    }).stdout).decision

    const stagedPath = join(sandbox.sandboxDir, 'dsh-agy-image-probe', 'sample.png')
    assert.equal(decide('view_file', { AbsolutePath: stagedPath }), 'allow')
    // Same tool, a path outside the staged image set: still denied.
    assert.equal(decide('view_file', { AbsolutePath: 'C:\\Windows\\system.ini' }), 'deny')
    // Every other built-in tool stays denied, and so does a pathless view_file.
    assert.equal(decide('run_command', { CommandLine: 'echo x' }), 'deny')
    assert.equal(decide('view_file', {}), 'deny')
  } finally {
    await rmSandbox(parent)
  }
})

test('quoted .cmd wrapper works with a space-containing sandbox path', async () => {
  const { parent, sandbox } = await makeSandbox('space path ws')
  try {
    assert.ok(sandbox.sandboxDir.includes(' '), 'fixture must contain a space')
    const outcome = await preflightHookGate(sandbox)
    assert.equal(outcome.ok, true)
    assert.equal(JSON.parse(outcome.probes.allow.stdout).decision, 'allow')
    assert.equal(JSON.parse(outcome.probes.deny.stdout).decision, 'deny')
    assert.notEqual(outcome.probes.malformed.status, 0)
  } finally {
    await rmSandbox(parent)
  }
})

test('gate probe retries once on a transient empty-stdout failure (flaky probe)', { skip: process.platform !== 'win32' && 'win32-only real .cmd chain' }, async () => {
  const { parent, sandbox } = await makeSandbox('flaky-probe-ws')
  try {
    await writeFile(
      sandbox.gateScriptPath,
      [
        "import { existsSync, readFileSync, writeFileSync } from 'node:fs'",
        "import { dirname, join } from 'node:path'",
        "import { fileURLToPath } from 'node:url'",
        '',
        "const marker = join(dirname(fileURLToPath(import.meta.url)), 'flaky-first-call.marker')",
        "const payload = readFileSync(0, 'utf8')",
        "if (!existsSync(marker)) {",
        "  writeFileSync(marker, '1', 'utf8')",
        "  process.exit(1)",
        "}",
        "try {",
        "  const id = JSON.parse(payload).toolCall.id",
        "  const decision = id === 'probe-allow' || id === 'probe-view-file-allow' ? 'allow' : 'deny'",
        "  console.log(JSON.stringify({ decision }))",
        "} catch {",
        "  process.exit(1)",
        "}",
      ].join('\n'),
      'utf8',
    )
    const outcome = await preflightHookGate(sandbox)
    assert.equal(outcome.ok, true)
  } finally {
    await rmSandbox(parent)
  }
})

// The staged-image exception is a path SHAPE rule. Every input below names the
// staged marker; ten of the eleven would have been allowed by the old two checks
// (the `file url` form was already denied, it does not look like an absolute
// path), so each of those ten is one lexical rejection the gate must now make,
// and the eleventh is one the old checks must keep denying.
test('lexical deny: staged-image lookalikes with an illegal shape are denied', { skip: process.platform !== 'win32' && 'win32-only real .cmd chain' }, async () => {
  const { parent, sandbox } = await makeSandbox('lexical-deny-ws')
  const BS = String.fromCharCode(92)
  try {
    const decide = (name, args) => JSON.parse(spawnSync('cmd.exe', ['/c', '"' + sandbox.gateCmdPath + '"'], {
      cwd: sandbox.sandboxDir,
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { id: 't1', name, args } }),
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      shell: false,
    }).stdout).decision

    const base = 'C:' + BS + 'Users' + BS + 'toast' + BS + 'AppData' + BS + 'Local' + BS + 'Temp'
    const denied = [
      ['dotdot traversal', base + BS + 'dsh-agy-image-1' + BS + '..' + BS + '..' + BS + 'Windows' + BS + 'system.ini'],
      ['dot segment', base + BS + 'dsh-agy-image-1' + BS + '.' + BS + 'a.png'],
      ['device question prefix', BS + BS + '?' + BS + 'C:' + BS + 'tmp' + BS + 'dsh-agy-image-1' + BS + 'a.png'],
      ['device dot prefix', BS + BS + '.' + BS + 'C:' + BS + 'tmp' + BS + 'dsh-agy-image-1' + BS + 'a.png'],
      ['unc share', BS + BS + 'server' + BS + 'share' + BS + 'dsh-agy-image-1' + BS + 'a.png'],
      ['alternate data stream', 'C:' + BS + 'x' + BS + 'dsh-agy-image-1:stream'],
      ['stream on the last segment', base + BS + 'dsh-agy-image-1' + BS + 'a.png:stream'],
      ['trailing dot segment', base + BS + 'dsh-agy-image-1.' + BS + 'a.png'],
      ['trailing space segment', base + BS + 'dsh-agy-image-1 ' + BS + 'a.png'],
      ['file url', 'file:///C:/tmp/dsh-agy-image-1/a.png'],
      ['control character', base + BS + 'dsh-agy-image-1' + BS + 'a' + String.fromCharCode(7) + '.png'],
    ]
    for (const [label, candidate] of denied) {
      assert.equal(decide('view_file', { AbsolutePath: candidate }), 'deny', label)
    }
  } finally {
    await rmSandbox(parent)
  }
})

// The rejection list must not touch the shapes the provider actually stages.
test('legal staged paths stay allowed under the lexical list', { skip: process.platform !== 'win32' && 'win32-only real .cmd chain' }, async () => {
  const { parent, sandbox } = await makeSandbox('legal-staged-ws')
  const BS = String.fromCharCode(92)
  try {
    const decide = (name, args) => JSON.parse(spawnSync('cmd.exe', ['/c', '"' + sandbox.gateCmdPath + '"'], {
      cwd: sandbox.sandboxDir,
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { id: 't1', name, args } }),
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      shell: false,
    }).stdout).decision

    const base = 'C:' + BS + 'Users' + BS + 'toast' + BS + 'AppData' + BS + 'Local' + BS + 'Temp'
    const allowed = [
      base + BS + 'dsh-agy-image-AbC123' + BS + 'sample.png',
      'C:/tmp/dsh-agy-image-AbC123/sample.png',
      'C:' + BS + 'Program Files' + BS + 'dsh-agy-image-x' + BS + 'a.png',
    ]
    for (const candidate of allowed) {
      assert.equal(decide('view_file', { AbsolutePath: candidate }), 'allow', candidate)
    }
  } finally {
    await rmSandbox(parent)
  }
})

// AGY 1.5.28 injects every bridged MCP tool as a first-class `mcp_<server>_<tool>`
// name and the payload carries no server field any more. The gate therefore keys
// off the name prefix alone; these are the shapes that decision must separate.
test('gate allows the injected mcp_dsh_ tool names and denies the near-miss shapes', { skip: process.platform !== 'win32' && 'win32-only real .cmd chain' }, async () => {
  const { parent, sandbox } = await makeSandbox('mcp-tool-names-ws')
  try {
    const decide = (name, args = {}) => JSON.parse(spawnSync('cmd.exe', ['/c', '"' + sandbox.gateCmdPath + '"'], {
      cwd: sandbox.sandboxDir,
      input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { id: 't1', name, args } }),
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      shell: false,
    }).stdout).decision

    assert.equal(decide('mcp_dsh_glob', { pattern: '**/*.md' }), 'allow')
    assert.equal(decide('mcp_dsh_ops_bash', { command: 'echo x' }), 'allow')
    assert.equal(decide('run_command', { CommandLine: 'echo x' }), 'deny')
    assert.equal(decide('view_file', { AbsolutePath: 'C:' + String.fromCharCode(92) + 'Windows' + String.fromCharCode(92) + 'system.ini' }), 'deny')
    // The exempted server field's negative guards: a bare prefix and a name that
    // only looks like this bridge (`mcp_dshfoo_`) are not this server's tools.
    assert.equal(decide('mcp_dsh_'), 'deny')
    assert.equal(decide('mcp_dshfoo_read'), 'deny')
    // The 1.5.19 wrapper entrypoint is gone from 1.5.28; it must not ride along.
    assert.equal(decide('call_mcp_tool', { ServerName: 'dsh', ToolName: 'read', Arguments: {} }), 'deny')
  } finally {
    await rmSandbox(parent)
  }
})
