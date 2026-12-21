import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyMaterial } from '../src/validation.js'

const route = { provider: 'mock', model: 'mock' }
const info = 'First source says blue. Second source says blue.'
const quotes = ['First source says blue.', 'Second source says blue.']
const rawResponse = (text, finish = { kind: 'stop' }) => ({
  async *stream(request) {
    assert.equal(request.tools, undefined)
    assert.equal(request.messages.length, 1)
    assert.ok(request.signal)
    yield { type: 'text-delta', text }
    yield { type: 'finish', reason: finish }
  },
})
const response = (verdict, evidence = quotes) => rawResponse(JSON.stringify({ verdict, quotes: evidence }))

function completed(result, verdict, summary) {
  assert.deepEqual(Object.keys(result).sort(), ['status', 'summary', 'validated', 'verdict'])
  assert.equal(result.validated, false)
  assert.equal(result.status, 'completed')
  assert.equal(result.verdict, verdict)
  assert.equal('code' in result, false)
  assert.equal(typeof result.summary, 'string')
  assert.match(result.summary, summary)
  return result
}

function failed(result, code, summary) {
  assert.deepEqual(Object.keys(result).sort(), ['code', 'status', 'summary', 'validated'])
  assert.equal(result.validated, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, code)
  assert.equal('verdict' in result, false)
  assert.equal(typeof result.summary, 'string')
  assert.match(result.summary, summary)
  return result
}

test('completed assessments distinguish verdicts while keeping external facts unverified', async () => {
  for (const [verdict, summary] of [['consistent', /内部一致/], ['conflict', /材料有冲突/]]) {
    const result = completed(await verifyMaterial(response(verdict), info, [route]), verdict, summary)
    assert.ok(!result.summary.includes(quotes[0]))
    assert.match(result.summary, /未独立确认|外部事实未验证/)
  }
  completed(await verifyMaterial(response('insufficient'), info, [route]), 'insufficient', /材料不足/)
  completed(await verifyMaterial(response('insufficient', []), info, [route]), 'insufficient', /材料不足/)
})

test('empty and oversized material fail with distinct stable codes before any model call', async () => {
  let calls = 0
  const llm = { stream() { calls++; throw new Error('must not be called') } }
  for (const input of ['', '   \n\t', null, undefined]) {
    failed(await verifyMaterial(llm, input, [route]), 'INPUT_EMPTY', /材料为空或过长/)
  }
  failed(await verifyMaterial(llm, 'x'.repeat(24001), [route]), 'INPUT_TOO_LONG', /材料为空或过长/)
  assert.equal(calls, 0)
})

test('material up to 24000 trimmed characters is accepted', async () => {
  const excerpt = 'Source says blue.'
  const material = excerpt + ' ' + 'x'.repeat(24000 - excerpt.length - 1)
  assert.equal(material.length, 24000)
  let received = ''
  const llm = { async *stream(request) {
    received = request.messages[0].content[0].text
    yield { type: 'text-delta', text: JSON.stringify({ verdict: 'consistent', quotes: [excerpt, 'xxxx'] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const result = await verifyMaterial(llm, `  ${material}  `, [route])
  completed(result, 'consistent', /内部一致/)
  assert.ok(received.includes(excerpt))
})

test('missing or unusable validation channel fails with NO_CHANNEL', async () => {
  failed(await verifyMaterial({}, info, [route]), 'NO_CHANNEL', /通道不可用/)
  failed(await verifyMaterial(null, info, [route]), 'NO_CHANNEL', /通道不可用/)
  failed(await verifyMaterial(response('consistent'), info, []), 'NO_CHANNEL', /没有可用的验证模型路由/)
  failed(await verifyMaterial(response('consistent'), info, [{}, { provider: 'mock' }, null]), 'NO_CHANNEL', /没有可用的验证模型路由/)
  let starts = 0
  const llm = { stream() { starts++; return response('consistent').stream({}) } }
  failed(await verifyMaterial(llm, info, undefined), 'NO_CHANNEL', /没有可用的验证模型路由/)
  assert.equal(starts, 0)
})

test('malformed responses and unknown verdicts fail as RESPONSE_INVALID', async () => {
  for (const text of [
    '', 'not json', 'null', '[]',
    JSON.stringify({ quotes }), JSON.stringify({ verdict: 'maybe', quotes }), JSON.stringify({ verdict: 1, quotes }),
  ]) {
    failed(await verifyMaterial(rawResponse(text), info, [route]), 'RESPONSE_INVALID', /验证回执格式无效/)
  }
})

test('oversized responses are stopped and cleaned and the 4096-character boundary is exact', async () => {
  const valid = JSON.stringify({ verdict: 'consistent', quotes })
  completed(await verifyMaterial(rawResponse(' '.repeat(4096 - valid.length) + valid), info, [route]), 'consistent', /内部一致/)
  let closed = 0, pulls = 0
  const llm = { stream(request) {
    assert.ok(request.signal)
    return { [Symbol.asyncIterator]() { return {
      next: async () => {
        pulls++
        if (pulls === 1) return { done: false, value: { type: 'text-delta', text: 'x'.repeat(4097) } }
        return { done: false, value: { type: 'text-delta', text: 'more' } }
      },
      return: async () => { closed++; return { done: true } },
    } } }
  } }
  failed(await verifyMaterial(llm, info, [route]), 'RESPONSE_TOO_LONG', /验证回执过长/)
  assert.equal(closed, 1)
  assert.equal(pulls, 1)
})

test('evidence anomalies fail as EVIDENCE_INVALID', async () => {
  for (const evidence of [
    [quotes[0], 'fabricated excerpt'],
    [quotes[0], quotes[0]],
    [quotes[0]],
    [quotes[0], quotes[1], quotes[0]],
    [quotes[0], '   '],
    [quotes[0], 'x'.repeat(241)],
    [quotes[0], 42],
    'not-an-array',
    null,
  ]) {
    failed(await verifyMaterial(response('consistent', evidence), info, [route]), 'EVIDENCE_INVALID', /证据引用未通过核对/)
  }
  for (const verdict of ['consistent', 'conflict']) {
    failed(await verifyMaterial(response(verdict, ['   ', quotes[1]]), info, [route]), 'EVIDENCE_INVALID', /证据引用未通过核对/)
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
    failed(result, 'TIMEOUT', /验证超时/)
    assert.equal(result.status, 'failed')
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
  completed(await verifyMaterial(llm, info, [route, route, backup]), 'consistent', /内部一致/)
  assert.deepEqual(calls, ['mock', 'closed', 'backup'])
})

test('exhausting transient transport failures reports TRANSPORT_FAILED without leaking details', async () => {
  let starts = 0, closes = 0
  const llm = { stream() {
    starts++
    return { [Symbol.asyncIterator]() { return {
      next: async () => { throw Object.assign(new Error('private'), { code: 'ECONNRESET' }) },
      return: async () => { closes++; return { done: true } },
    } } }
  } }
  const result = failed(await verifyMaterial(llm, info, [route, route, { ...route, model: 'backup' }]), 'TRANSPORT_FAILED', /验证传输失败/)
  assert.doesNotMatch(result.summary, /private/)
  assert.equal(starts, 2)
  assert.equal(closes, 2)
})

test('a stream that cannot be cleaned up fails as CHANNEL_CLEANUP_FAILED', async () => {
  const llm = { stream() {
    return { [Symbol.asyncIterator]() { return {
      next: async () => ({ done: false, value: { type: 'finish', reason: { kind: 'stop' } } }),
      return: async () => ({ done: false }),
    } } }
  } }
  failed(await verifyMaterial(llm, info, [route]), 'CHANNEL_CLEANUP_FAILED', /验证通道清理失败/)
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
    failed(result, 'CALL_INCOMPLETE', /验证调用未正常完成/)
    assert.equal(starts, 1, kind)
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
  failed(await verifyMaterial(llm, info, [route, { ...route, model: 'backup' }], caller.signal), 'CANCELLED', /已取消/)
  assert.equal(starts, 1)
})

test('an already cancelled caller never starts a provider call', async () => {
  const caller = new AbortController()
  caller.abort()
  let starts = 0
  const llm = { stream() { starts++; throw new Error('must not be called') } }
  failed(await verifyMaterial(llm, info, [route], caller.signal), 'CANCELLED', /已取消/)
  assert.equal(starts, 0)
})

for (const [kind, code, partial, outcome, verdictOrCode, expected, attempts] of [
  ['error', 'TRANSPORT', false, 'completed', 'consistent', /内部一致/, 2],
  ['error', 'TRANSPORT', true, 'failed', 'TRANSPORT_FAILED', /传输失败/, 1],
  ['error', 'TIMEOUT', false, 'failed', 'TIMEOUT', /超时/, 1],
  ['aborted', 'ABORTED', false, 'failed', 'CANCELLED', /已取消/, 1],
  ['error', 'MISSING_CREDENTIAL', false, 'failed', 'CALL_INCOMPLETE', /未正常完成/, 1],
  ['error', 'RATE_LIMIT', false, 'failed', 'CALL_INCOMPLETE', /未正常完成/, 1],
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
    if (outcome === 'completed') completed(result, verdictOrCode, expected)
    else failed(result, verdictOrCode, expected)
    assert.equal(result.validated, false)
    assert.doesNotMatch(result.summary, /private-marker/)
    assert.deepEqual(order, attempts === 2 ? ['mock', 'closed', 'backup'] : ['mock', 'closed'])
  })
}
