#!/usr/bin/env node
/**
 * Report whether the installed agy binary still matches the pinned version.
 *
 * The probe runs `agy --version` through `runProcess`, so it is itself proof
 * that the auto-update lock reaches the child process: the lock is applied by
 * the single source in `lib/agy/child-env.js` on every agy spawn.
 *
 * Exit code: 0 when the installed version matches the pin, 1 when it drifted,
 * 2 when the version cannot be read at all (missing/broken binary) -- an
 * unreadable binary is never reported as "no drift". The version is pinned in
 * `src/agy/version-pin.ts`; upgrading agy means editing that constant.
 */
import { parseAgyVersion } from '../lib/agy/diagnostics.js'
import { resolveAgyExecutable, runProcess } from '../lib/agy/process.js'
import { checkAgyVersionPin } from '../lib/agy/version-pin.js'

const json = process.argv.slice(2).includes('--json')

async function readInstalledVersion() {
  const executable = resolveAgyExecutable()
  try {
    const result = await runProcess({
      executable,
      args: ['--version'],
      timeoutMs: 60_000,
    })
    if (result.termination !== 'completed' || result.exitCode !== 0) return undefined
    return parseAgyVersion(result.stdoutLines.join('\n'))
  } catch {
    return undefined
  }
}

const actual = await readInstalledVersion()
const pin = checkAgyVersionPin(actual)
const actualText = pin.actual ?? 'unknown'

if (json) {
  // Emit `actual` explicitly so an unreadable binary shows "unknown" instead
  // of dropping the field through JSON.stringify(undefined).
  console.log(JSON.stringify({ ...pin, actual: actualText }))
} else {
  console.log(`pinned=${pin.pinned}`)
  console.log(`actual=${actualText}`)
  console.log(`drift=${pin.drifted === null ? 'unknown' : pin.drifted ? 'yes' : 'no'}`)
}

process.exitCode = pin.drifted === null ? 2 : pin.drifted ? 1 : 0
