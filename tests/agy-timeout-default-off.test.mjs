import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * The wall clock is opt-in: a caller that omits `timeoutMs` (or passes 0) gets
 * no total-duration ceiling at all, so a silent-but-healthy run is only ever
 * reaped by the inactivity budget. These cases would have been killed by the
 * old 180s fallback, which is why they are the negative guard for that
 * regression.
 */

// Anything at or above this is a wall clock (>1 minute), never an inactivity
// budget in these cases. Real runs would wait minutes for it; scaling it down
// keeps the suite fast while still proving whether such a timer was armed.
const LONG_TIMER_FLOOR_MS = 60_000
const SCALED_DELAY_MS = 40
const realSetTimeout = globalThis.setTimeout
let longTimersArmed = 0

function installTimerScale() {
  longTimersArmed = 0
  globalThis.setTimeout = (callback, delay, ...rest) => {
    if (typeof delay === 'number' && delay >= LONG_TIMER_FLOOR_MS) {
      longTimersArmed += 1
      return realSetTimeout(callback, SCALED_DELAY_MS, ...rest)
    }
    return realSetTimeout(callback, delay, ...rest)
  }
  return () => {
    globalThis.setTimeout = realSetTimeout
  }
}

const silentThenExit = delayMs => `setTimeout(() => process.exit(0), ${delayMs})`

test('a run without timeoutMs arms no wall clock and completes', async () => {
  const restore = installTimerScale()
  try {
    const { runProcess } = await import('../lib/agy/process.js')
    const result = await runProcess({
      executable: process.execPath,
      args: ['-e', silentThenExit(300)],
    })
    assert.equal(result.termination, 'completed')
    assert.equal(longTimersArmed, 0, 'no wall-clock timer may be armed without an explicit timeoutMs')
  } finally {
    restore()
  }
})

test('timeoutMs: 0 is the same as omitting it', async () => {
  const restore = installTimerScale()
  try {
    const { runProcess } = await import('../lib/agy/process.js')
    const result = await runProcess({
      executable: process.execPath,
      args: ['-e', silentThenExit(300)],
      timeoutMs: 0,
    })
    assert.equal(result.termination, 'completed')
    assert.equal(longTimersArmed, 0, '0 means no ceiling, not a 0ms ceiling')
  } finally {
    restore()
  }
})

test('an explicit timeoutMs still arms the wall clock', async () => {
  const { runProcess } = await import('../lib/agy/process.js')
  const started = Date.now()
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    timeoutMs: 600,
    gracefulKillMs: 200,
  })
  assert.equal(result.termination, 'timeout')
  assert.ok(Date.now() - started < 30_000, 'the ladder must not hang the run')
})
