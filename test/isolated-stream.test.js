import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readIsolatedJSON } from '../src/isolated-stream.js'

const route = { provider: 'mock', model: 'mock' }
const signal = new AbortController().signal
const stream = (text, reason = 'stop') => ({
  async *stream(request) {
    assert.deepEqual(Object.keys(request).sort(), ['messages', 'model', 'provider', 'signal'])
    assert.equal(request.messages.length, 1)
    yield { type: 'text-delta', text }
    yield { type: 'finish', reason: { kind: reason } }
  },
})

test('isolated transport sends one message and accepts a complete JSON response', async () => {
  assert.deepEqual(await readIsolatedJSON(stream('{"keep":[]}'), route, 'input', { signal }), { keep: [] })
})

test('isolated transport rejects incomplete, oversized, and malformed responses', async () => {
  await assert.rejects(readIsolatedJSON(stream('{}', 'length'), route, 'input', { signal }), /INCOMPLETE/)
  await assert.rejects(readIsolatedJSON(stream('{}'), route, 'input', { signal, maxChars: 1 }), /TOO_LARGE/)
  await assert.rejects(readIsolatedJSON(stream('{'), route, 'input', { signal }), SyntaxError)
})

test('cancellation settles the read and requests iterator cleanup', async () => {
  const controller = new AbortController()
  const late = Promise.withResolvers()
  let closed = 0
  const llm = { stream: () => ({ [Symbol.asyncIterator]: () => ({
    next: () => late.promise,
    return: async () => { closed++; return { done: true } },
  }) }) }
  const read = readIsolatedJSON(llm, route, 'input', { signal: controller.signal })
  controller.abort()
  await assert.rejects(read, { name: 'AbortError' })
  assert.equal(closed, 1)
  late.resolve({ done: false, value: { type: 'finish', reason: { kind: 'stop' } } })
})

test('completed JSON is not released if cleanup fails or is cancelled', async () => {
  for (const action of ['fail', 'cancel', 'pending']) {
    const controller = new AbortController()
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const llm = { async *stream() {
      try {
        yield { type: 'text-delta', text: '{}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        started.resolve()
        if (action === 'fail') throw new Error('private adapter failure')
        if (action === 'cancel') controller.abort()
        await release.promise
      }
    } }
    const result = readIsolatedJSON(llm, route, 'input', { signal: controller.signal })
    await started.promise
    if (action === 'pending') controller.abort()
    try {
      await assert.rejects(result, action === 'fail' ? /ISOLATED_CLEANUP_FAILED/ : { name: 'AbortError' })
    } finally { release.resolve() }
  }
})
