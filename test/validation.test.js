import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyMaterial } from '../src/validation.js'

const route = { provider: 'mock', model: 'mock' }
const info = 'First source says blue. Second source says blue.'
const quotes = ['First source says blue.', 'Second source says blue.']
const response = (verdict, evidence = quotes) => ({
  async *stream(request) {
    assert.equal(request.tools, undefined)
    assert.equal(request.messages.length, 1)
    assert.ok(request.signal)
    yield { type: 'text-delta', text: JSON.stringify({ verdict, quotes: evidence }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
})

test('valid excerpts establish only consistency or conflict within supplied material', async () => {
  for (const [verdict, summary] of [['consistent', /内部一致/], ['conflict', /材料有冲突/]]) {
    const result = await verifyMaterial(response(verdict), info, [route])
    assert.equal(result.validated, false)
    assert.match(result.summary, summary)
    assert.ok(!result.summary.includes(quotes[0]))
  }
  assert.match((await verifyMaterial(response('insufficient'), info, [route])).summary, /材料不足/)
})

test('invented or repeated citations are rejected', async () => {
  for (const evidence of [[quotes[0], 'fabricated excerpt'], [quotes[0], quotes[0]]]) {
    const result = await verifyMaterial(response('consistent', evidence), info, [route])
    assert.equal(result.validated, false)
    assert.match(result.summary, /证据引用未通过核对/)
  }
})

test('deadline requests cleanup and prevents a retry or late success', { timeout: 2000 }, async () => {
  const late = Promise.withResolvers()
  let starts = 0, closes = 0, signal
  const keepAlive = setTimeout(() => {}, 1000)
  const llm = { stream(request) {
    signal = request.signal
    starts++
    return { [Symbol.asyncIterator]() { return {
      next: () => late.promise,
      return: async () => { closes++; return { done: true } },
    } } }
  } }
  try {
    const result = await verifyMaterial(llm, info, [route, { ...route, model: 'backup' }], undefined, 10)
    assert.equal(result.validated, false)
    assert.match(result.summary, /验证超时/)
    assert.ok(signal.aborted)
    assert.equal(starts, 1)
    assert.equal(closes, 1)
    late.resolve({ done: false, value: { type: 'finish', reason: { kind: 'stop' } } })
  } finally { clearTimeout(keepAlive) }
})

test('only transient transport failures permit sequential fallback after cleanup', async () => {
  const backup = { ...route, model: 'backup' }
  const calls = []
  const llm = { stream(request) {
    calls.push(request.model)
    if (request.model === 'backup') return response('consistent').stream(request)
    return { [Symbol.asyncIterator]() { return {
      next: async () => { throw Object.assign(new Error('private'), { code: 'ECONNRESET' }) },
      return: async () => { await Promise.resolve(); calls.push('closed'); return { done: true } },
    } } }
  } }
  assert.match((await verifyMaterial(llm, info, [route, route, backup])).summary, /内部一致/)
  assert.deepEqual(calls, ['mock', 'closed', 'backup'])
})

test('refusals, truncation, malformed streams and partial output never resend material', async () => {
  for (const kind of ['denied', 'max-tokens', 'incomplete', 'partial', 'unknown']) {
    let starts = 0
    const llm = { async *stream() {
      starts++
      if (kind === 'max-tokens') yield { type: 'finish', reason: { kind } }
      else if (kind === 'partial') {
        yield { type: 'text-delta', text: 'partial' }
        throw Object.assign(new Error('private'), { code: 'ECONNRESET' })
      } else if (kind !== 'incomplete') throw Object.assign(new Error('private'), { code: kind === 'denied' ? 'PERMISSION_DENIED' : 'OTHER' })
    } }
    const result = await verifyMaterial(llm, info, [route, { ...route, model: 'backup' }])
    assert.equal(starts, 1, kind)
    assert.equal(result.validated, false)
    assert.doesNotMatch(result.summary, /private/)
  }
})

test('caller cancellation during cleanup prevents a second provider call', async () => {
  const caller = new AbortController()
  let starts = 0
  const llm = { stream() {
    starts++
    return { [Symbol.asyncIterator]() { return {
      next: async () => { throw Object.assign(new Error(), { code: 'ETIMEDOUT' }) },
      return: async () => { await Promise.resolve(); caller.abort(); return { done: true } },
    } } }
  } }
  const result = await verifyMaterial(llm, info, [route, { ...route, model: 'backup' }], caller.signal)
  assert.match(result.summary, /已取消/)
  assert.equal(starts, 1)
})

for (const [kind, code, partial, expected, attempts] of [
  ['error', 'TRANSPORT', false, /内部一致/, 2],
  ['error', 'TRANSPORT', true, /传输失败/, 1],
  ['error', 'TIMEOUT', false, /超时/, 1],
  ['aborted', 'ABORTED', false, /已取消/, 1],
  ['error', 'MISSING_CREDENTIAL', false, /未正常完成/, 1],
  ['error', 'RATE_LIMIT', false, /未正常完成/, 1],
]) {
  test(`host terminal ${kind}/${code}, partial=${partial}`, async () => {
    const order = []
    const llm = { async *stream(request) {
      order.push(request.model)
      if (request.model === 'backup') { yield* response('consistent').stream(request); return }
      try {
        if (partial) yield { type: 'text-delta', text: 'partial' }
        yield { type: 'finish', reason: { kind, failure: { code, message: 'private-marker' } } }
      } finally { order.push('closed') }
    } }
    const result = await verifyMaterial(llm, info, [route, { ...route, model: 'backup' }])
    assert.match(result.summary, expected)
    assert.equal(result.validated, false)
    assert.doesNotMatch(result.summary, /private-marker/)
    assert.deepEqual(order, attempts === 2 ? ['mock', 'closed', 'backup'] : ['mock', 'closed'])
  })
}
