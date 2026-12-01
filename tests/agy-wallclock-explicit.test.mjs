import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * The wall clock is operator backpressure, not a default: when a ceiling is
 * asked for explicitly it must still fire even while output keeps arriving,
 * and it must take the whole process tree down.
 */
test('an explicit wall clock fires on a chatty run and kills the tree', async () => {
  const { runProcess } = await import('../lib/agy/process.js')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const dir = mkdtempSync(join(tmpdir(), 'agy-wallclock-'))
  try {
    const pidFile = join(dir, 'grandchild.pid').replace(/\\/g, '/')
    const grandchildPath = join(dir, 'grandchild.mjs')
    writeFileSync(grandchildPath, 'setInterval(() => {}, 1000)\n')
    const childPath = join(dir, 'child.mjs')
    writeFileSync(childPath, `
      import { spawn } from 'node:child_process'
      import { writeFileSync } from 'node:fs'
      const gc = spawn(process.execPath, ['${grandchildPath.replace(/\\/g, '/')}'], { stdio: 'ignore' })
      writeFileSync('${pidFile}', String(gc.pid))
      gc.unref()
      process.stdin.resume()
      setInterval(() => process.stdout.write('{"event":"step_update"}\\n'), 50)
    `)

    const started = Date.now()
    const result = await runProcess({
      executable: process.execPath,
      args: [childPath],
      timeoutMs: 700,
      gracefulKillMs: 200,
    })
    assert.equal(result.termination, 'timeout')
    assert.ok(result.stdoutLines.length > 1, 'output was arriving while the clock expired')
    assert.ok(Date.now() - started < 30_000, 'the ladder must not hang the run')

    const { readFileSync, existsSync } = await import('node:fs')
    assert.ok(existsSync(pidFile), 'grandchild pid must have been written')
    const gcPid = Number(readFileSync(pidFile, 'utf8').trim())
    let alive = true
    for (let i = 0; i < 50 && alive; i += 1) {
      alive = isAlive(gcPid)
      if (alive) await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal(alive, false, 'the ceiling must sweep the whole tree')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
