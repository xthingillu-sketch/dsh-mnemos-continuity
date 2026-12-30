import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { createFansearchDelivery } from '../src/fansearch-delivery.js'
import { FanSearchState, searchAssociative } from '../src/fansearch.js'
import { createEmbeddingClient } from '../src/embedding.js'

const exec = (sid = 's', extra = {}) => ({ name: 'run_code', agent: { session: { id: sid } }, ...extra })
const result = { content: [{ type: 'text', text: 'base' }] }
const accept = { kind: 'accept' }
const found = (mode, id = mode) => ({ mode, items: [{ id, source: 'test', kind: 'relevant', fragment: id }] })
const prime = (state, sid = 's', turn = 1) => {
  state.onTurn(sid, turn)
  for (let step = 1; step <= 3; step++) state.onAssistant(sid, turn, step, 'x'.repeat(160), true)
}

async function waitFor(predicate) {
  const end = Date.now() + 2000
  while (!predicate()) {
    assert.ok(Date.now() < end, 'background condition did not settle')
    await delay(5)
  }
}

test('an outer action title can trigger without assistant prose and code is excluded', async t => {
  const state = new FanSearchState()
  state.onTurn('s', 1)
  state.onUser('s', 'current user goal')
  for (let step = 1; step <= 3; step++) state.onAssistant('s', 1, step, '', true)
  const queries = []
  const delivery = createFansearchDelivery({ mode: 'mechanical', state, search: query => { queries.push(query); return found('mechanical') } })
  t.after(delivery.dispose)
  const args = JSON.stringify({ description: 'Compare archive reference coverage', code: 'raw code sentinel' })
  delivery.start(exec('s', { arguments: args, parent: {} }))
  await tick()
  assert.deepEqual(queries, [])
  delivery.start(exec('s', { arguments: args }))
  await waitFor(() => queries.length > 0)
  assert.deepEqual(queries, ['current user goal\nCompare archive reference coverage'])
  state.onAssistant('s', 1, 4, '', true)
  delivery.start(exec('s', { arguments: args }))
  await tick()
  assert.equal(queries.length, 1)
  state.onTurn('s', 2)
  state.onUser('s', 'new user goal')
  for (let step = 1; step <= 3; step++) state.onAssistant('s', 2, step, '', true)
  delivery.start(exec('s', { arguments: args }))
  await waitFor(() => queries.length === 2)
  assert.equal(queries[1], 'new user goal\nCompare archive reference coverage')
})

test('legacy strategy ignores titles and user intent but still searches public prose', async t => {
  const state = new FanSearchState()
  state.onTurn('s', 1)
  state.onUser('s', '任务图归档')
  for (let step = 1; step <= 3; step++) state.onAssistant('s', 1, step, '', true)
  const queries = []
  const delivery = createFansearchDelivery({ mode: 'mechanical', state, intentEnabled: false,
    search: (query, options) => { queries.push([query, options.userIntent]); return found('mechanical') } })
  t.after(delivery.dispose)
  const tool = exec('s', { arguments: { description: '核对任务图归档路径' } })
  delivery.start(tool)
  await tick()
  assert.deepEqual(queries, [])
  const prose = '核对归档结果。'.repeat(30)
  state.onAssistant('s', 1, 4, prose, true)
  delivery.start(tool)
  await waitFor(() => queries.length === 1)
  assert.deepEqual(queries, [[prose, '']])
})

test('synthetic replay isolates titles from generic prompts and tool arguments', async t => {
  const cases = [
    { title: '核对归档 Bearer ' + 'fixture'.repeat(4), expected: '核对归档 [已屏蔽:bearer-token]' },
    { title: '核对任务图归档路径', expected: '核对任务图归档路径' },
    { title: '运行代码' },
    { title: '' },
  ]
  for (const [index, { title, expected }] of cases.entries()) {
    const sid = `replay-${index}`
    const state = new FanSearchState()
    state.onTurn(sid, 1)
    state.onUser(sid, '续接任务图')
    for (let step = 1; step <= 3; step++) state.onAssistant(sid, 1, step, '', true)
    const queries = []
    const delivery = createFansearchDelivery({ mode: 'mechanical', state,
      search: query => { queries.push(query); return found('mechanical') } })
    t.after(delivery.dispose)
    delivery.start(exec(sid, { arguments: { description: title, code: 'unrelated fixture', path: 'not-a-query.txt' } }))
    await tick()
    assert.deepEqual(queries, expected ? [`续接任务图\n${expected}`] : [])
  }
})

test('association redacts credentials from user and assistant text before either search route', async t => {
  const state = new FanSearchState()
  const fixture = suffix => 'fixture'.repeat(4) + suffix
  state.onTurn('s', 1)
  state.onUser('s', `检查归档 Bearer ${fixture('user')}`)
  for (let step = 1; step <= 3; step++) {
    state.onAssistant('s', 1, step, `继续核对 Bearer ${fixture('assistant')}`, true)
  }
  const queries = []
  const delivery = createFansearchDelivery({ mode: 'shadow', state, embedder: {},
    search: (query, { mode }) => { queries.push(query); return found(mode) } })
  t.after(delivery.dispose)
  delivery.start(exec('s', { arguments: { description: '核对版本' } }))
  await waitFor(() => queries.length === 2)
  assert.deepEqual(queries, Array(2).fill('检查归档 [已屏蔽:bearer-token]\n核对版本\n继续核对 [已屏蔽:bearer-token]'))
})

test('association redacts credentials before truncating either text source', () => {
  const state = new FanSearchState()
  const credential = 'Bearer ' + 'fixture'.repeat(4)
  state.onUser('user', '字'.repeat(788) + credential)
  state.onAssistant('assistant', 1, 1, '字'.repeat(1188) + credential, true)
  for (const sid of ['user', 'assistant']) {
    assert.doesNotMatch(state.queryFor(sid), /Bearer|fixture/)
    assert.match(state.queryFor(sid), /已屏蔽/)
  }
})

test('user intent takes precedence over conflicting title matches', async () => {
  const userIntent = '任务图归档交接'
  const title = '视频配音剪辑镜头'
  const corpus = [
    { id: 'z-user', summary: userIntent, source: 'internal' },
    { id: 'a-title', summary: title, source: 'internal' },
  ]
  const result = await searchAssociative(corpus, `${title} ${userIntent}`, { userIntent, sideCount: 0 })
  assert.equal(result.items[0]?.id, 'z-user')
  assert.ok(result.items.some(item => item.id === 'a-title'))
})

test('indexed retrieval keeps intent matches rejected by the combined query vector', async () => {
  const userIntent = '任务图归档交接'
  const title = '视频配音剪辑镜头'
  const corpus = [{ id: 'user', summary: userIntent }, { id: 'title', summary: title }]
  const embedder = { corpusVectors: () => new Map([[userIntent, [0, 1]], [title, [1, 0]]]),
    embedQuery: async () => [1, 0] }
  const result = await searchAssociative(corpus, `${userIntent} ${title}`, { mode: 'embedding', embedder, userIntent, sideCount: 0 })
  assert.equal(result.mode, 'embedding')
  assert.deepEqual(result.items.map(item => item.id), ['user', 'title'])
})

test('paired replay compares prose-only, title-aware and argument-free routes', async () => {
  const rows = [
    ['任务图归档交接', '核对任务图归档交接', '视频配音剪辑镜头'],
    ['评审计划版本绑定', '视频配音剪辑镜头', '任务图归档交接'],
    ['向量索引覆盖率', '核对向量索引覆盖率', '评审计划版本绑定'],
  ]
  const corpus = rows.map(([summary], index) => ({ id: String(index), summary }))
  corpus.push({ id: 'noise', summary: '视频配音剪辑镜头' })
  const totals = { legacy: 0, noArguments: 0, noisyControl: 0 }
  for (const [index, [user, title, argument]] of rows.entries()) {
    const state = new FanSearchState()
    state.onTurn('s', 1)
    state.onUser('s', user)
    for (let step = 1; step <= 3; step++) state.onAssistant('s', 1, step, '', true)
    const rank = async (query, options) => (await searchAssociative(corpus, query, { ...options, sideCount: 0 })).items[0]?.id
    if (state.shouldScan('s') && await rank(state.queryFor('s')) === String(index)) totals.legacy++
    if (state.shouldScan('s', { title })) {
      const query = state.queryFor('s', title)
      if (await rank(query, { userIntent: user }) === String(index)) totals.noArguments++
      if (await rank(query + '\n' + argument, { userIntent: user }) === String(index)) totals.noisyControl++
    }
  }
  assert.deepEqual(totals, { legacy: 0, noArguments: rows.length, noisyControl: rows.length })
})

test('intent snippets are not crowded out by earlier title matches', async () => {
  const userIntent = '任务图归档交接'
  const title = '视频配音剪辑镜头'
  const corpus = [{ id: 'mixed', summary: `${title.repeat(5)}。${userIntent}。` }]
  const result = await searchAssociative(corpus, `${userIntent} ${title}`, { userIntent, sideCount: 0, maxSnippetChars: 16 })
  assert.match(result.items[0].fragment, /任务图归档交接/)
  assert.doesNotMatch(result.items[0].fragment, /视频配音/)
})


test('reset fences pending and queued hints in just the reset session', async t => {
  const state = new FanSearchState()
  const jobs = [], delivery = createFansearchDelivery({ mode: "mechanical", state,
    search: () => { const job = Promise.withResolvers(); jobs.push(job); return job.promise } })
  t.after(delivery.dispose)
  for (const sid of ["old", "ready", "unrelated"]) {
    prime(state, sid); state.onUser(sid,"old text"); delivery.start(exec(sid))
  }
  await tick(); assert.equal(jobs.length,3)
  jobs[1].resolve(found("mechanical","before")); jobs[2].resolve(found("mechanical","untouched"))
  await tick()
  delivery.reset("ready"); delivery.reset("old")
  assert.equal(state.userIntentFor("old"),"")
  assert.equal(delivery.attach(exec("ready"), result, accept),accept)
  assert.match(delivery.attach(exec("unrelated"), result, accept).content[1].text,/untouched/)
  prime(state,"old",2); delivery.start(exec("old")); await tick(); assert.equal(jobs.length,4)
  jobs[0].resolve(found("mechanical","outdated")); await tick()
  assert.equal(delivery.attach(exec("old"), result, accept),accept)
  prime(state,"old",3); delivery.start(exec("old")); await tick(); assert.equal(jobs.length,4)
  jobs[3].resolve(found("mechanical","current")); await tick()
  assert.match(delivery.attach(exec("old"), result, accept).content[1].text,/current/)
})
test('no waiting; a late hint rides a later tool result in the same session once', async t => {
  const state = new FanSearchState(); prime(state)
  const job = Promise.withResolvers(); let starts = 0
  const delivery = createFansearchDelivery({ mode: 'embedding', state, embedder: {},
    search: () => { starts++; return job.promise } })
  t.after(delivery.dispose)
  const outer = exec(), inner = exec('s', { name: 'read', parent: {} })
  delivery.start(inner); delivery.start(outer); delivery.start(outer)
  assert.equal(delivery.attach(outer, result, accept), accept)
  await tick(); assert.equal(starts, 1)
  state.onTurn('s', 2)
  job.resolve(found('embedding', 'late')); await tick()
  assert.equal(delivery.attach(exec('other'), result, accept), accept)
  assert.equal(delivery.attach(inner, result, accept), accept)
  assert.equal(delivery.attach(exec(), result, { kind: 'accept', value: 1 }).content, undefined)
  assert.equal(delivery.attach(outer, { ...result, isError: true }, accept), accept)
  const attached = delivery.attach(outer, result, accept)
  assert.match(attached.content[1].text, /late/)
  assert.equal(delivery.attach(outer, result, accept), accept)
  assert.equal(result.content.length, 1)
})

test('embedding runs alone, times out, uses parallel fallback until recovery', async t => {
  const state = new FanSearchState(), held = Promise.withResolvers()
  let network = 'hang', calls = [], signal
  const delivery = createFansearchDelivery({ mode: 'embedding', state, embedder: {}, timeoutMs: 40,
    search: (_query, opts) => {
      calls.push(opts.mode)
      if (opts.mode === 'mechanical') return found(opts.mode, `m${calls.length}`)
      signal = opts.signal
      return network === 'hang' ? held.promise : found(opts.mode, `e${calls.length}`)
    } })
  t.after(delivery.dispose)
  const tool = exec()
  prime(state); delivery.start(tool); await tick()
  assert.deepEqual(calls, ['embedding'])
  assert.equal(delivery.attach(tool, result, accept), accept)
  await waitFor(() => calls.length === 2); await tick()
  assert.ok(signal.aborted)
  assert.match(delivery.attach(tool, result, accept).content[1].text, /m2/)
  prime(state, 's', 2); delivery.start(tool); await tick()
  assert.deepEqual(calls.slice(2).sort(), ['embedding', 'mechanical'])
  await waitFor(() => signal.aborted); await tick()
  assert.match(delivery.attach(tool, result, accept).content[1].text, /m3/)
  network = 'ok'; prime(state, 's', 3); delivery.start(tool); await tick()
  assert.deepEqual(calls.slice(4).sort(), ['embedding', 'mechanical'])
  assert.match(delivery.attach(tool, result, accept).content[1].text, /e6/)
  prime(state, 's', 4); delivery.start(tool); await tick()
  assert.deepEqual(calls.slice(6), ['embedding'])
  assert.match(delivery.attach(tool, result, accept).content[1].text, /e7/)
  held.resolve(found('embedding', 'stale')); await tick()
  assert.equal(delivery.attach(tool, result, accept), accept)
})

test('shadow always runs both routes and never awaits shadow logging', async t => {
  const state = new FanSearchState(); prime(state)
  const firstMechanical = Promise.withResolvers(), log = Promise.withResolvers()
  const calls = [], rows = []
  const delivery = createFansearchDelivery({ mode: 'shadow', state, embedder: {},
    search: (_, opts) => { calls.push(opts.mode); return opts.mode === 'mechanical' && calls.length === 1
      ? firstMechanical.promise : found(opts.mode, `shadow-${calls.length}`) },
    onShadow: row => { rows.push(row); return log.promise } })
  t.after(delivery.dispose)
  delivery.start(exec()); await tick()
  assert.deepEqual(calls.sort(), ['embedding', 'mechanical'])
  assert.equal(rows.length, 0)
  assert.match(delivery.attach(exec(), result, accept).content[1].text, /shadow-2/)
  firstMechanical.resolve(found('mechanical')); await tick(); assert.equal(rows.length, 1)
  assert.equal(Object.hasOwn(rows[0], 'query'), false)
  assert.equal(Object.hasOwn(rows[0], 'sessionId'), false)
  prime(state, 's', 2); delivery.start(exec()); await tick()
  assert.equal(calls.length, 4); assert.equal(rows.length, 2)
  assert.match(delivery.attach(exec(), result, accept).content[1].text, /shadow-4/)
  log.resolve()
})

test('shadow fallback reuses the mechanical result and retains the failure reason', async t => {
  const state = new FanSearchState(); prime(state)
  const calls = [], rows = []
  const delivery = createFansearchDelivery({ mode: 'shadow', state, embedder: {},
    search: (_, opts) => {
      calls.push(opts.mode)
      if (opts.mode === 'embedding') throw new Error('offline fixture')
      return found('mechanical', 'fallback-hint')
    }, onShadow: row => { rows.push(row) } })
  t.after(delivery.dispose)
  delivery.start(exec()); await tick()
  assert.deepEqual(calls.sort(), ['embedding', 'mechanical'])
  assert.match(delivery.attach(exec(), result, accept).content[1].text, /fallback-hint/)
  assert.equal(rows[0].primary, rows[0].shadow)
  assert.equal(rows[0].embeddingError, 'offline fixture')
})

test('disposal aborts active retrieval and suppresses later delivery', async () => {
  const state = new FanSearchState(); prime(state)
  const job = Promise.withResolvers()
  let signal, calls = 0
  const delivery = createFansearchDelivery({ mode: 'embedding', state, embedder: {},
    search: (_, opts) => { calls++; signal = opts.signal; return job.promise } })
  delivery.start(exec()); await tick(); assert.equal(calls, 1)
  delivery.dispose(); assert.ok(signal.aborted)
  job.resolve(found('embedding')); await tick()
  assert.equal(calls, 1)
  assert.equal(delivery.attach(exec(), result, accept), accept)
})

test('embedding deadline aborts the in-flight HTTP request and starts no further batches', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original })
  const started = Promise.withResolvers()
  let requests = 0
  globalThis.fetch = async (_url, { signal }) => {
    requests++
    started.resolve(signal)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const embedder = createEmbeddingClient({ url: 'https://unused.invalid', model: 'test' })
  const controller = new AbortController()
  const embedding = embedder.embed(Array.from({ length: 128 }, (_, i) => `input-${i}`), { signal: controller.signal })
  const httpSignal = await started.promise
  controller.abort(new Error('deadline fixture'))
  await assert.rejects(embedding, /deadline fixture/)
  assert.ok(httpSignal.aborted)
  assert.equal(requests, 1)
})

test('interactive embedding failure does not retry or split the batch', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original })
  let requests = 0
  globalThis.fetch = async () => { requests++; throw new Error('offline fixture') }
  const embedder = createEmbeddingClient({ url: 'https://unused.invalid', model: 'test' })
  const signal = new AbortController().signal
  await assert.rejects(embedder.embed(['one', 'two', 'three'], { signal }), /offline fixture/)
  assert.equal(requests, 1)
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ data: [{ embedding: [1, 0] }] }) })
  await embedder.warm(['indexed sentence'], signal)
  globalThis.fetch = async () => { requests++; throw new Error('offline fixture') }
  await assert.rejects(searchAssociative([{ id: 'm', summary: 'indexed sentence' }], 'query', {
    mode: 'embedding', embedder, signal, fallback: false,
  }), /offline fixture/)
  assert.equal(requests, 2)
})

test('shadow diagnostics serialize only counts and stable error codes', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8')
  const start = source.indexOf('  async function appendShadowLog(')
  const end = source.indexOf('\n  // 范检索：旁路搭车', start)
  assert.ok(start >= 0 && end > start)
  const writes = []
  const append = Function('path', 'fsp', source.slice(start, end) + '; return appendShadowLog')(
    { dirname: () => '.', join: () => 'ignored' }, { appendFile: async (_, text) => writes.push(text) },
  )
  const cases = new Map([['embedding index warming', 'INDEX_WARMING'],
    ['embedding deadline exceeded', 'DEADLINE'], ['embedding corpus incompatible', 'CORPUS_INCOMPATIBLE'],
    ['adapter-private-sentinel', 'EMBEDDING_ERROR'], [null, null]])
  for (const [error, code] of cases) for (const direct of [true, false]) {
    await append({ dataFile: 'memory.json' }, { embeddingError: direct ? error : null,
      primary: { mode: 'mechanical', embeddingError: direct ? null : error,
        items: [{ fragment: 'matched-private-sentinel' }], vectorCoverage: { covered: 0, total: 1 } },
      query: 'query-private-sentinel', elapsedMs: 8 })
    const raw = writes.at(-1)
    assert.doesNotMatch(raw, /private-sentinel/)
    const row = JSON.parse(raw)
    assert.equal(row.embeddingError, code)
    assert.equal(row.retrievalMs, 8)
    assert.deepEqual(row.primary.vectorCoverage, { covered: 0, total: 1 })
    assert.equal(row.primary.itemCount, 1)
  }
  await append({ dataFile: 'memory.json' }, { elapsedMs: 'private-sentinel', primary: {
    mode: 'private-sentinel', relevantCount: 'private-sentinel',
    vectorCoverage: { covered: 'private-sentinel', total: 1, extra: 'private-sentinel' },
  } })
  assert.doesNotMatch(writes.at(-1), /private-sentinel/)
  const sanitized = JSON.parse(writes.at(-1))
  assert.deepEqual(sanitized.primary.vectorCoverage, { covered: 0, total: 1 })
  assert.equal(sanitized.retrievalMs, null)
})
