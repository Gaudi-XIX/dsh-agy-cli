import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createFrameReader, encodeFrame } from '../lib/acp/ndjson.js'
import { AcpClient, AcpClientError } from '../lib/acp/client.js'
import { AcpSession } from '../lib/acp/session.js'

const fakeServer = fileURLToPath(new URL('./fixtures/acp-fake-server.mjs', import.meta.url))

function client(mode, options = {}) {
  return new AcpClient({
    executable: process.execPath,
    args: [fakeServer, mode],
    noConsole: false,
    requestTimeoutMs: 5_000,
    ...options,
  })
}

async function opened(mode, options) {
  const acp = client(mode, options)
  const session = new AcpSession(acp)
  await session.newSession({ cwd: process.cwd() })
  return { acp, session }
}

test('ndjson frames survive chunk boundaries, CRLF, and split UTF-8', () => {
  const received = []
  const reader = createFrameReader(value => received.push(value))
  const frame = encodeFrame({ jsonrpc: '2.0', id: 1, result: { text: '中文' } })
  assert.ok(frame.endsWith('\n'))

  const bytes = Buffer.from(`${encodeFrame({ id: 2 }).trimEnd().concat('\r\n')}${frame}`, 'utf8')
  const split = bytes.indexOf(Buffer.from('中', 'utf8')) + 1
  reader.push(bytes.subarray(0, split))
  reader.push(bytes.subarray(split))

  assert.deepEqual(received.map(value => value.id), [2, 1])
  assert.deepEqual(received[1].result, { text: '中文' })
})

test('ndjson reports unreadable and oversized frames without closing the channel', () => {
  const received = []
  const errors = []
  const reader = createFrameReader(
    value => received.push(value),
    { maxFrameBytes: 64, onError: error => errors.push(error.reason) },
  )
  reader.push('not json\n')
  reader.push(`${'x'.repeat(200)}\n`)
  reader.push('{"id":7}\n')
  reader.end()

  assert.deepEqual(errors, ['invalid-json', 'frame-too-large'])
  assert.deepEqual(received, [{ id: 7 }])
})

test('client correlates responses that arrive out of order', async () => {
  const acp = client('echo')
  try {
    const [first, second] = await Promise.all([
      acp.request('x/first', {}),
      acp.request('x/second', {}),
    ])
    assert.deepEqual(first, { order: 'first' })
    assert.deepEqual(second, { order: 'second' })
    assert.equal(acp.state, 'open')
  } finally {
    await acp.close()
  }
})

test('client rejects a request the agent never answers', async () => {
  const acp = client('hang')
  try {
    await assert.rejects(
      acp.request('session/new', {}),
      error => error instanceof AcpClientError
        && error.code === 'REQUEST_TIMEOUT'
        && error.detail.method === 'session/new',
    )
  } finally {
    await acp.close()
  }
})

test('client rejects pending work when the agent exits', async () => {
  const acp = client('crash')
  try {
    assert.equal((await acp.request('initialize', {})).protocolVersion, 1)
    await assert.rejects(
      acp.request('session/new', {}),
      error => error instanceof AcpClientError && error.code === 'PROCESS_EXITED',
    )
    await assert.rejects(
      acp.request('session/new', {}),
      error => error instanceof AcpClientError && error.code === 'CLOSED',
    )
  } finally {
    await acp.close()
  }
})

test('session streams updates and returns the prompt result', async () => {
  const { acp, session } = await opened('echo')
  try {
    const updates = []
    const result = await session.prompt(
      [{ type: 'text', text: 'hi' }],
      { onUpdate: update => updates.push(update), timeoutMs: 5_000 },
    )
    assert.equal(session.sessionId, 'fake-session-1')
    assert.deepEqual(
      updates.map(update => update.sessionUpdate),
      ['agent_message_chunk', 'agent_message_chunk', 'usage_update'],
    )
    assert.equal(updates[0].content.text, 'hello ')
    assert.equal(result.stopReason, 'end_turn')
    assert.deepEqual(result.usage, { inputTokens: 1, outputTokens: 2 })
  } finally {
    await acp.close()
  }
})

test('session/new carries the MCP servers the host handed over', async () => {
  const acp = client('echo-mcp')
  const session = new AcpSession(acp)
  const servers = [{
    name: 'dsh',
    type: 'http',
    url: 'http://127.0.0.1:4321/mcp',
    headers: { Authorization: 'Bearer fixture' },
  }]
  try {
    await session.newSession({ cwd: process.cwd(), mcpServers: servers })
    const texts = []
    await session.prompt([{ type: 'text', text: 'hi' }], {
      onUpdate: update => {
        if (typeof update.content?.text === 'string') texts.push(update.content.text)
      },
      timeoutMs: 5_000,
    })
    assert.deepEqual(JSON.parse(texts[0]), servers)
  } finally {
    await acp.close()
  }
})

test('session answers an agent-initiated permission request', async () => {
  const acp = client('echo')
  const seen = []
  acp.onServerRequest(request => {
    seen.push(request.method)
    assert.equal(request.params?.options.length, 2)
    return { outcome: { outcome: 'selected', optionId: 'allow' } }
  })
  const session = new AcpSession(acp)
  try {
    await session.newSession({ cwd: process.cwd() })
    const texts = []
    await session.prompt([{ type: 'text', text: 'ask please' }], {
      onUpdate: update => {
        if (typeof update.content?.text === 'string') texts.push(update.content.text)
      },
      timeoutMs: 5_000,
    })
    assert.deepEqual(seen, ['session/request_permission'])
    assert.deepEqual(texts, ['hello ', 'world permission=allow'])
  } finally {
    await acp.close()
  }
})

test('aborting a turn cancels it through session/cancel', async () => {
  const { acp, session } = await opened('echo')
  try {
    const controller = new AbortController()
    const turn = session.prompt([{ type: 'text', text: 'hi' }], {
      signal: controller.signal,
      timeoutMs: 5_000,
    })
    controller.abort()
    await assert.rejects(turn, error => error instanceof AcpClientError)
  } finally {
    await acp.close()
  }
})
