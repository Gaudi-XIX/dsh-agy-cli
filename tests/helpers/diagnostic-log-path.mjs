// The diagnostic log path is a module constant resolved at import time, so every
// test file that reads it ends up on one shared file in tmpdir. Two test
// processes appending there break the "lines after my offset belong to me"
// assumption those tests were written around.
//
// Import order is part of the contract: this module must stay the FIRST import
// of a consuming test file, ahead of every ../lib/... import. ESM evaluates
// static imports in order, so the env assignment below lands before
// lib/agy/log.js is evaluated and before AGY_DIAGNOSTIC_LOG_PATH is computed.
// Moving this import further down silently restores the shared path.
//
// The lib import is dynamic on purpose: a static re-export would be hoisted and
// evaluated before the env assignment, which defeats the isolation.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-diag-'))
const logPath = join(dir, 'diagnostic.jsonl')

process.env.AGY_DIAGNOSTIC_LOG_PATH = logPath
// agy-provider.test.mjs reads the log without an ENOENT guard, so the file has
// to exist before the first read even when nothing was written yet.
writeFileSync(logPath, '', 'utf8')
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

const lib = await import('../../lib/agy/log.js')

export const AGY_DIAGNOSTIC_LOG_PATH = lib.AGY_DIAGNOSTIC_LOG_PATH
export const AGY_MCP_BRIDGE_UNREACHABLE_EVENT = lib.AGY_MCP_BRIDGE_UNREACHABLE_EVENT
export const AGY_MCP_REGISTRATION_EVENT = lib.AGY_MCP_REGISTRATION_EVENT
