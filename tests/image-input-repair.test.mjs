import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AgyAdapter } from '../lib/provider/agy.js'
import { prepareHookGateSandboxSync } from '../lib/agy/hook-gate.js'

const sandbox = prepareHookGateSandboxSync()
const touched = []
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function gate(tool, path, allowed) {
  return spawnSync(process.execPath, [sandbox.gateScriptPath], {
    cwd: sandbox.sandboxDir,
    input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: tool, args: { Path: path } } }),
    encoding: 'utf8',
    env: { ...process.env, DSH_AGY_IMAGE_PATHS: JSON.stringify(allowed) },
  }).stdout
}

async function runTurn(messages, attachmentId) {
  let captured
  const store = { readImage: async ref => ({ ref: { ...ref, width: 1, height: 1 }, data: png }) }
  const adapter = new AgyAdapter(
    { imageInput: 'experimental', toolPolicy: 'dsh-owned', modelDiscovery: 'off' },
    {
      resolveAttachmentStore: () => store,
      runAgyProcess: async request => {
        captured = request
        request.onStdoutLine(JSON.stringify({ event: 'result', result: { conversation_id: attachmentId, status: 'SUCCESS', response: 'ok', usage: {} } }))
        return { termination: 'completed', exitCode: 0, stdoutLines: [], stderr: '', durationMs: 0 }
      },
    },
  )
  for await (const event of adapter.stream({ provider: 'agy', model: 'gemini-4-hydrogen', messages, tools: [] })) {
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  }
  return captured
}

test('image template and gate accept read_file Path only for exact staged images', async () => {
  const template = await readFile(new URL('../agents/dsh-agy-image-view.md', import.meta.url), 'utf8')
  assert.match(template, /^\s*-\s*read_file\s*$/m)
  assert.match(gate('read_file', 'C:/staged.png', ['C:/staged.png']), /"allow"/)
  assert.doesNotMatch(gate('read_file', 'C:/other.png', ['C:/staged.png']), /"allow"/)
})

test('current image uses image-view agent and receives its staged path', async () => {
  const captured = await runTurn([
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'current-image', mediaType: 'image/png', bytes: png.length } }] },
  ], 'current-image')
  assert.equal(captured.agent, 'dsh-agy-image-view')
  assert.equal(JSON.parse(captured.env.DSH_AGY_IMAGE_PATHS).length, 1)
})

test('history-only turn receives the cached image path', async () => {
  const captured = await runTurn([
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'history-image', mediaType: 'image/png', bytes: png.length } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
    { role: 'user', content: [{ type: 'text', text: 'inspect it now' }] },
  ], 'history-image')
  const allowed = JSON.parse(captured.env.DSH_AGY_IMAGE_PATHS)
  touched.push(...allowed)
  assert.ok(allowed.some(path => path.includes('history-image')))
})

test.after(async () => {
  for (const path of touched) await rm(path, { force: true }).catch(() => undefined)
})
