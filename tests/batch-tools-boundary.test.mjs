import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyEdits,
  dispatchBatchTool,
  isOutsideCwdAllowed,
  ALLOW_OUTSIDE_CWD_ENV,
} from '../lib/mcp/batch-tools.js'

// Every temp directory this file creates, removed once the file's tests end.
const tempDirs = []

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

async function tempDir(prefix = 'batch-tools-boundary-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** A workspace root and an outside directory that are siblings, so ../ is real. */
async function workspacePair() {
  const parent = await tempDir()
  const root = join(parent, 'ws')
  const outside = join(parent, 'outside')
  await mkdir(root)
  await mkdir(outside)
  return { parent, root, outside }
}

/** The switch is process-wide; restore whatever the surrounding run had. */
async function withAllowOutsideCwd(value, body) {
  const previous = process.env[ALLOW_OUTSIDE_CWD_ENV]
  if (value === undefined) delete process.env[ALLOW_OUTSIDE_CWD_ENV]
  else process.env[ALLOW_OUTSIDE_CWD_ENV] = value
  try {
    return await body()
  } finally {
    if (previous === undefined) delete process.env[ALLOW_OUTSIDE_CWD_ENV]
    else process.env[ALLOW_OUTSIDE_CWD_ENV] = previous
  }
}

test('applyEdits rejects a ../ escape and writes nothing (AC1.1)', async () => {
  const { root, outside } = await workspacePair()
  const inside = join(root, 'inside.txt')
  const outsideFile = join(outside, 'secret.txt')
  await writeFile(inside, 'inside one\n', 'utf8')
  await writeFile(outsideFile, 'outside one\n', 'utf8')

  await assert.rejects(
    applyEdits({
      edits: [
        { file: inside, pattern: 'inside', replacement: 'INSIDE' },
        { file: '../outside/secret.txt', pattern: 'outside', replacement: 'OUTSIDE' },
      ],
    }, root),
    /apply_edits: path escapes the workspace: "\.\.\/outside\/secret\.txt"/,
  )
  // Nothing was written: the in-workspace edit of the same batch is rolled back too.
  assert.equal(await readFile(inside, 'utf8'), 'inside one\n')
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside one\n')
})

test('applyEdits rejects an absolute path outside the workspace (AC1.1)', async () => {
  const { root, outside } = await workspacePair()
  const outsideFile = join(outside, 'abs.txt')
  await writeFile(outsideFile, 'outside two\n', 'utf8')

  await assert.rejects(
    applyEdits({ edits: [{ file: outsideFile, pattern: 'outside', replacement: 'OUTSIDE' }] }, root),
    /apply_edits: path escapes the workspace/,
  )
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside two\n')
})

test('applyEdits rejects a directory symlink that escapes the workspace (AC1.1)', async t => {
  const { root, outside } = await workspacePair()
  const outsideFile = join(outside, 'linked.txt')
  await writeFile(outsideFile, 'outside three\n', 'utf8')
  const link = join(root, 'escape-link')
  try {
    await symlink(outside, link, 'junction')
  } catch (error) {
    t.skip(`cannot create a directory link on this host: ${error instanceof Error ? error.message : String(error)}`)
    return
  }

  await assert.rejects(
    applyEdits({ edits: [{ file: join(link, 'linked.txt'), pattern: 'outside', replacement: 'OUTSIDE' }] }, root),
    /apply_edits: path escapes the workspace/,
  )
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside three\n')
})

test('applyEdits allows a plain path inside the workspace (AC1.3)', async () => {
  const { root } = await workspacePair()
  const file = join(root, 'plain.txt')
  await writeFile(file, 'plain one\n', 'utf8')

  const result = await applyEdits({ edits: [{ file, pattern: 'plain', replacement: 'PLAIN' }] }, root)
  assert.equal(await readFile(file, 'utf8'), 'PLAIN one\n')
  assert.deepEqual(result.replacedCounts, { [file]: 1 })
})

test('applyEdits allows a symlink that points inside the workspace (AC1.3)', async t => {
  const { root } = await workspacePair()
  const real = join(root, 'real')
  await mkdir(real)
  const file = join(real, 'inner.txt')
  await writeFile(file, 'inner one\n', 'utf8')
  const link = join(root, 'inside-link')
  try {
    await symlink(real, link, 'junction')
  } catch (error) {
    t.skip(`cannot create a directory link on this host: ${error instanceof Error ? error.message : String(error)}`)
    return
  }

  await applyEdits({ edits: [{ file: join(link, 'inner.txt'), pattern: 'inner', replacement: 'INNER' }] }, root)
  assert.equal(await readFile(file, 'utf8'), 'INNER one\n')
})

test('applyEdits allows dot-prefixed file names inside the workspace (AC1.3)', async () => {
  const { root } = await workspacePair()
  const hiddenDir = join(root, '.config')
  await mkdir(hiddenDir)
  const file = join(hiddenDir, '.hidden.txt')
  await writeFile(file, 'hidden one\n', 'utf8')

  await applyEdits({ edits: [{ file, pattern: 'hidden', replacement: 'HIDDEN' }] }, root)
  assert.equal(await readFile(file, 'utf8'), 'HIDDEN one\n')
})

test('DSH_AGY_ALLOW_OUTSIDE_CWD=1 lets an outside edit through (AC1.4)', async () => {
  const { root, outside } = await workspacePair()
  const outsideFile = join(outside, 'switch.txt')
  await writeFile(outsideFile, 'switch one\n', 'utf8')

  await withAllowOutsideCwd('1', async () => {
    // With the switch on, relative paths are not rebased, so pass an absolute one.
    await applyEdits({ edits: [{ file: outsideFile, pattern: 'switch', replacement: 'SWITCH' }] }, root)
  })
  assert.equal(await readFile(outsideFile, 'utf8'), 'SWITCH one\n')
  assert.equal(isOutsideCwdAllowed(), false)
})

test('the escape hatch only honours the literal 1 (AC1.4)', async () => {
  const { root, outside } = await workspacePair()
  const outsideFile = join(outside, 'strict.txt')
  for (const value of ['0', 'true', '', undefined]) {
    await writeFile(outsideFile, 'strict one\n', 'utf8')
    await withAllowOutsideCwd(value, async () => {
      assert.equal(isOutsideCwdAllowed(), false)
      await assert.rejects(
        applyEdits({ edits: [{ file: '../outside/strict.txt', pattern: 'strict', replacement: 'STRICT' }] }, root),
        /apply_edits: path escapes the workspace/,
      )
    })
    assert.equal(await readFile(outsideFile, 'utf8'), 'strict one\n')
  }
})

test('applyEdits rejects a verify target outside the workspace (AC1.5)', async () => {
  const { root, outside } = await workspacePair()
  const inside = join(root, 'verify-inside.txt')
  const outsideFile = join(outside, 'verify-outside.txt')
  await writeFile(inside, 'inside four\n', 'utf8')
  await writeFile(outsideFile, 'outside four\n', 'utf8')

  await assert.rejects(
    applyEdits({
      edits: [{ file: inside, pattern: 'inside', replacement: 'INSIDE' }],
      verify: [{ file: '../outside/verify-outside.txt', mustContain: 'outside' }],
    }, root),
    /apply_edits: path escapes the workspace/,
  )
  assert.equal(await readFile(inside, 'utf8'), 'inside four\n')
})

test('dispatchBatchTool forwards the workspace root and refuses a relative one (AC2.2)', async () => {
  const { root, outside } = await workspacePair()
  const inside = join(root, 'dispatch.txt')
  const outsideFile = join(outside, 'dispatch-outside.txt')
  await writeFile(inside, 'dispatch one\n', 'utf8')
  await writeFile(outsideFile, 'dispatch two\n', 'utf8')

  await assert.rejects(
    dispatchBatchTool('apply_edits', { edits: [{ file: outsideFile, pattern: 'dispatch', replacement: 'DISPATCH' }] }, root),
    /apply_edits: path escapes the workspace/,
  )
  await assert.rejects(
    dispatchBatchTool('apply_edits', { edits: [{ file: inside, pattern: 'dispatch', replacement: 'DISPATCH' }] }, 'relative/root'),
    /apply_edits: workspace root is not absolute/,
  )
  assert.equal(await readFile(inside, 'utf8'), 'dispatch one\n')
  assert.equal(await readFile(outsideFile, 'utf8'), 'dispatch two\n')
})
