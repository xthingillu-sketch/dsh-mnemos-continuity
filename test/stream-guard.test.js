import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installStreamGuard } from '../src/stream-guard.js'
import { guardPrepared, guardRunCode, whitespaceGuard } from './stream-guard-prototype.js'
const start = { type: 'block-start', blockType: 'tool-call', index: 0 }
const delta = argumentsDelta => ({ type: 'tool-call-delta', name: 'run_code', index: 0, id: 'a', argumentsDelta })
const stuck = [start, delta('{'+ ' '.repeat(4095)), delta(' ')]
const clock = () => { let t = 0; return () => t += 10000 }
test('no false alarm in escaped JSON strings or on short whitespace bursts', () => {
  const check = whitespaceGuard()
  assert.equal(check(JSON.stringify('quote"').slice(0,-1), 0), false)
  assert.equal(check(' '.repeat(6000), 20000), false)
  assert.equal(check('"' + ' '.repeat(6000), 20001), false)
  assert.equal(check(', ', 40000), false)
})
test('retry starts after abort and cleanup, forwarding only the replacement', async () => {
  const order = []
  async function* open(signal) {
    if (order.length) { order.push('retry'); yield* [start,delta('{}')]; return }
    try { yield* stuck } finally { order.push(signal.aborted ? 'closed' : 'not aborted') }
  }
  assert.deepEqual(await Array.fromAsync(guardRunCode(open, undefined, clock())), [start,delta('{}')])
  assert.deepEqual(order, ['closed','retry'])
})
test('persistent repetition stops after one retry', async () => {
  let n = 0
  await assert.rejects(Array.fromAsync(guardRunCode(async function* () { n++; yield* stuck }, undefined, clock())), /WHITESPACE_LIMIT/)
  assert.equal(n, 2)
})
test('visible output or a prior call prevents replay', async () => {
  for (const prefix of [{type:'text-delta',text:'a'}, {type:'block-end'}]) {
    const input = [prefix,...stuck]
    assert.deepEqual(await Array.fromAsync(guardRunCode(() => input, undefined, clock())),input)
  }
})
test('caller cancellation during cleanup wins over retry', async () => {
  const c = new AbortController(); let calls = 0
  async function* open() { calls++; try { yield* stuck } finally { c.abort() } }
  await assert.rejects(Array.fromAsync(guardRunCode(open, c.signal, clock())), { name:'AbortError' })
  assert.equal(calls,1)
})

test('an unfinished iterator return cannot authorize a retry', async () => {
  let calls = 0
  const open = () => {
    calls++
    const iter = stuck.values()
    iter.return = () => ({ done: false })
    return iter
  }
  await assert.rejects(Array.fromAsync(guardRunCode(open, undefined, clock())), /CLEANUP/)
  assert.equal(calls, 1)
})
test('abrupt cleanup failure never starts the replacement', async () => {
  let calls = 0
  async function* open() {
    calls++
    try { yield* stuck } finally { throw new Error('cleanup failure') }
  }
  await assert.rejects(Array.fromAsync(guardRunCode(open, undefined, clock())), /cleanup failure|CLEANUP/)
  assert.equal(calls, 1)
})

test('fresh single-use prepared call and signal per attempt', async () => {
  const calls = [], parent = new AbortController()
  const options = Object.freeze({ signal: parent.signal, model: 'fixture' })
  const prepare = async request => {
    calls.push(request.signal)
    let used = false
    return { async *stream(input) {
      assert.equal(used, false); used = true
      assert.equal(input, request)
      if (calls.length === 1) yield* stuck
      else yield* [start, delta('{}')]
    } }
  }
  assert.deepEqual(await Array.fromAsync(guardPrepared(prepare, options, clock())), [start, delta('{}')])
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0], calls[1])
  assert.equal(calls[0].aborted, true)
  assert.equal(parent.signal.aborted, false)
})
test('hung cleanup fails closed without retry', async () => {
  let starts = 0
  const open = () => {
    starts++
    const it = stuck.values()
    it.return = () => new Promise(() => {})
    return it
  }
  await assert.rejects(Array.fromAsync(guardRunCode(open, undefined, clock(), 15)), /CLEANUP_TIMEOUT/)
  assert.equal(starts, 1)
})

function hooks() {
  const handlers = {}
  installStreamGuard({ on: (key, fn) => { handlers[key] = fn } }, clock(), 15)
  const ctrl = new AbortController()
  const opts = Object.freeze({ sessionId: 'fixture', signal: ctrl.signal, tools: [{ name: 'run_code' }] })
  const stream = (source, options = opts) => handlers['llm/stream'](options, () => source)
  const decide = (failure, step = 1, signal = ctrl.signal) => handlers['agent/request-error']({ signal, failure, turn: 1, step }, () => 'other')
  return { stream, decide, ctrl }
}
test('agent waterfall requests one new attempt per step only after confirmed close', async () => {
  const { stream, decide, ctrl } = hooks()
  let closed = 0
  async function* bad() { try { yield* stuck; assert.fail('read past cutoff') } finally { closed++ } }
  for (const step of [1, 1, 2]) {
    const before = closed
    const result = await Array.fromAsync(stream(bad()))
    const end = result.at(-1)
    assert.equal(end.type, 'finish')
    assert.equal(end.reason.kind, 'error')
    assert.equal(closed, before + 1)
    const { failure } = end.reason
    const snapshot = JSON.parse(JSON.stringify(failure))
    assert.equal(decide({ ...snapshot, message: 'TOOL_ARGUMENT_WHITESPACE_LIMIT' }, step), 'other')
    assert.equal(decide({ ...snapshot, code: 'OTHER' }, step), 'other')
    assert.equal(decide(failure, step, new AbortController().signal), 'other')
    assert.equal(decide(snapshot, step)?.kind, before === 1 ? undefined : 'retry')
    assert.equal(decide(failure, step), 'other')
  }
  assert.equal(ctrl.signal.aborted, false)
})
test('agent stream leaves other tools and prior visible output untouched', async () => {
  const { stream } = hooks()
  const other = [{type:'text-delta',text:'hello'}, ...stuck]
  async function* input() { yield* other }
  assert.deepEqual(await Array.fromAsync(stream(input())), other)
  const raw = input()
  assert.equal(stream(raw, { tools: [] }), raw)
})
test('agent cleanup timeout and caller cancellation do not yield retry signals', async () => {
  for (const mode of ['hang', 'abort']) {
    const { stream, ctrl } = hooks()
    async function* bad() { try { yield* stuck } finally {
      if (mode === 'hang') await new Promise(() => {})
      else ctrl.abort()
    } }
    await assert.rejects(Array.fromAsync(stream(bad())), mode === 'hang' ? /CLEANUP_TIMEOUT/ : { name:'AbortError' })
  }
})

test('a previous attempt cannot trigger retry once another request starts on the same turn signal', async () => {
  const { stream, decide } = hooks()
  async function* bad() { yield* stuck }
  const failure = (await Array.fromAsync(stream(bad()))).at(-1).reason.failure
  async function* good() { yield start; yield delta('{}') }
  await Array.fromAsync(stream(good()))
  assert.equal(decide(structuredClone(failure), 2), 'other')
})

test('an older stream settling late cannot displace the current retry', async () => {
  const { stream, decide } = hooks()
  async function* bad() { yield* stuck }
  const stale = stream(bad())
  const current = stream(bad())
  const failure = (await Array.fromAsync(current)).at(-1).reason.failure
  await assert.rejects(Array.fromAsync(stale), /STREAM_ATTEMPT_SUPERSEDED/)
  assert.equal(decide(structuredClone(failure))?.kind, 'retry')
})

test('agent loop rebuilds a fresh request and only dispatches the successful replacement', async () => {
  for (const persistent of [false, true]) {
    const { stream, decide } = hooks()
    const actions = []
    for (let attempt = 0; attempt < 3; attempt++) {
      const fail = attempt === 0 || persistent
      async function* model() {
        actions.push('prepare')
        try {
          if (fail) { yield* stuck; assert.fail('read beyond cutoff') }
          else { yield start; yield delta('{}') }
          yield { type: 'block-end', block: { type: 'tool-call' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } finally { actions.push('closed') }
      }
      const chunks = (await Array.fromAsync(stream(model()))).map(c => JSON.parse(JSON.stringify(c)))
      const finish = chunks.at(-1).reason
      if (finish.kind === 'error') {
        assert.equal(chunks.some(c => c.type === 'block-end'), false)
        if (decide(finish.failure)?.kind === 'retry') continue
      } else if (chunks.some(c => c.type === 'block-end')) actions.push('dispatch')
      break
    }
    assert.deepEqual(actions, ['prepare', 'closed', 'prepare', 'closed', ...(persistent ? [] : ['dispatch'])])
  }
})
