import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveSessionWorkspaceRoot } from '../lib/index.js'

test('a throwing ctx.get is normalized to undefined', () => {
  const context = {
    get() {
      throw new Error('sessions service is not mounted')
    },
  }
  assert.equal(resolveSessionWorkspaceRoot(context, 'session-1'), undefined)
})

test('a throwing session store is normalized to undefined', () => {
  const context = {
    get(name) {
      assert.equal(name, 'sessions')
      return {
        get() {
          throw new Error('session store is unavailable')
        },
      }
    },
  }
  assert.equal(resolveSessionWorkspaceRoot(context, 'session-1'), undefined)
})

test('a usable session cwd is returned and a blank cwd is normalized', () => {
  const context = {
    get: () => ({
      get(id) {
        assert.equal(id, 'session-1')
        return { header: { cwd: '/tmp/work' } }
      },
    }),
  }
  assert.equal(resolveSessionWorkspaceRoot(context, 'session-1'), '/tmp/work')

  const blankContext = {
    get: () => ({ get: () => ({ header: { cwd: '   ' } }) }),
  }
  assert.equal(resolveSessionWorkspaceRoot(blankContext, 'session-1'), undefined)
})
