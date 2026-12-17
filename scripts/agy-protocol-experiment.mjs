/**
 * ACP update probe: runs one real AGY turn through `src/acp/runner.ts` and prints
 * what the session emits, so a protocol question can be answered from a dump
 * instead of a live debugging session.
 *
 * Gate: needs AGY_QUOTA_EXPERIMENT=ALLOW and --confirm-quota, and caps the turn
 * count at 2. Real requests cost quota, so nothing runs by accident.
 */
import process from 'node:process'

import { acpTurn } from '../lib/acp/runner.js'

function usage() {
  console.error('用法：$env:AGY_QUOTA_EXPERIMENT="ALLOW"; npm run agy:protocol -- --confirm-quota [--max-requests 1|2] [--prompt <text>]')
}

function parseOptions(argv) {
  const options = { confirmed: false, maxRequests: 1, prompt: 'reply with the single word: pong' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--confirm-quota') options.confirmed = true
    else if (arg === '--max-requests') options.maxRequests = Number(argv[index += 1])
    else if (arg === '--prompt') options.prompt = String(argv[index += 1])
  }
  return options
}

function textOf(update) {
  const content = update?.content
  if (Array.isArray(content)) return content.map(entry => entry?.text ?? '').join('')
  return typeof content?.text === 'string' ? content.text : ''
}

function summarize(update) {
  const kind = update?.sessionUpdate
  const summary = { kind }
  const text = textOf(update)
  if (text.length > 0) summary.characters = text.length
  if (typeof update?.used === 'number') summary.used = update.used
  if (typeof update?.size === 'number') summary.size = update.size
  for (const key of ['toolCallId', 'title', 'status', 'kind']) {
    if (typeof update?.[key] === 'string') summary[key] = update[key]
  }
  return summary
}

async function runSample(options) {
  const observations = []
  for (let request = 1; request <= options.maxRequests; request += 1) {
    const updates = []
    const startedAt = Date.now()
    const result = await acpTurn({
      prompt: options.prompt,
      cwd: process.cwd(),
      timeoutMs: 120_000,
      onUpdate: update => updates.push(summarize(update)),
    })
    observations.push({
      request,
      milliseconds: Date.now() - startedAt,
      sessionId: result.sessionId,
      created: result.created,
      stopReason: result.stopReason,
      updates,
      usageKeys: Object.keys(result.usage ?? {}).sort(),
    })
  }
  return observations
}

async function main() {
  const options = parseOptions(process.argv.slice(2))
  if (process.env.AGY_QUOTA_EXPERIMENT !== 'ALLOW' || !options.confirmed) {
    usage()
    process.exitCode = 1
    return
  }
  if (!Number.isInteger(options.maxRequests) || options.maxRequests < 1 || options.maxRequests > 2) {
    console.error('--max-requests 只能是 1 或 2')
    process.exitCode = 1
    return
  }
  const observations = await runSample(options)
  console.log(JSON.stringify({ node: process.version, platform: process.platform, observations }, null, 2))
}

await main()
