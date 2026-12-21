import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { PointerStore } from '../src/pointer-store.js'
import { checkToolOutput, buildOutputSchema, withToolOutputGate } from '../src/tool-output.js'
import { taskLogResult } from '../src/tool-results.js'

const peer = '@deepseek-ai/schemastery'
const hostRequire = process.versions.electron && process.env.DSH_INSTALL_DIR
  ? createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json')) : null
const fromHost = (name) => import(pathToFileURL(hostRequire.resolve(name)).href)
const host = hostRequire ? await fromHost('@deepseek-ai/dsh-tools') : null
let schemaUrl
if (hostRequire) {
  schemaUrl = pathToFileURL(path.join(path.dirname(hostRequire.resolve(peer)), 'index.mjs')).href
} else {
  try { createRequire(import.meta.url).resolve(peer) } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    const shim = `const schema = new Proxy(() => schema, { get(_, key) {
      if (key === 'then') return undefined; return schema; } }); export default schema;`
    schemaUrl = `data:text/javascript,${encodeURIComponent(shim)}`
  }
}
const hooks = schemaUrl && registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier === peer ? { url: schemaUrl, shortCircuit: true } : nextResolve(specifier, context)
} })
const entry = process.env.MNEMOS_HOST_TEST_ENTRY
  ? pathToFileURL(path.resolve(process.env.MNEMOS_HOST_TEST_ENTRY)).href : '../src/index.js'
const { apply, Config, makeOpenTool, makePointerTool } = await import(entry).finally(() => hooks?.deregister())

const owner = 'log-owner'
const worker = 'log-worker'
const maintainer = 'legacy-maintainer'
const exec = (id) => ({ agent: { session: { id } } })

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mnemos-log-host-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const file = path.join(root, 'memory.json')
  const store = new MemoryStore(file)
  const task = await store.openTask({ goal: 'synthetic host test', sessionId: owner, assignments: [{ id: 'work', task: 'draft' }] })
  assert.equal(task.ok, true)
  assert.equal((await store.updateTask({ taskId: task.taskId, assign: 'work', status: 'pending', sessionId: owner, workerSessionId: worker })).ok, true)
  const remember = (sessionId, summary, content, source = 'internal') => store.remember({
    taskId: task.taskId, tags: [`task:${task.taskId}`], sessionId, source, summary, content,
  })
  const proposal = await remember(owner, '合成方案', '合成方案正文不进目录。', 'external')
  const reply = await remember(worker, '待失效标题', '待失效正文', 'internal')
  const id = `ptr:task/${task.taskId}/discussion`
  const create = { id, action: 'create', type: 'log', opId: 'create-log' }
  const append = { id, action: 'append', target: proposal.id, opId: 'append-proposal' }
  const appendReply = { id, action: 'append', target: reply.id, opId: 'append-reply', replyTo: 1 }
  return { root, file, store, id, task, proposal, reply, create, append, appendReply }
}

function assertOutput(tool, value) {
  assert.deepEqual(checkToolOutput(tool.name, value), { ok: true, errors: [] })
  if (host) assert.deepEqual(host.validateJsonSchemaValue(tool.output.schema, value, 'value'), [])
}

function exercise(tool) {
  const warnings = []
  const gated = withToolOutputGate(tool, { onWarn: (warning) => warnings.push(warning) })
  host?.assertSupportedJsonSchema(gated.parameters)
  host?.assertSupportedJsonSchema(gated.output.schema)
  return async (args, caller) => {
    const value = await gated.execute(args, caller)
    assert.deepEqual(warnings, [])
    assertOutput(gated, value)
    const [block, ...extra] = gated.output.render(args, value)
    assert.deepEqual(extra, [])
    assert.equal(block.type, 'text')
    return { value, text: block.text }
  }
}

test('host Log routes use session capability and keep empty/blocked outputs object-shaped', async (t) => {
  const { file, store, id, proposal, create, append } = await fixture(t)
  const pointers = new PointerStore(file)
  const open = exercise(makeOpenTool(store, null, pointers, [maintainer]))
  const manage = exercise(makePointerTool(store, pointers, [maintainer]))
  assert.deepEqual((await manage(create, exec(maintainer))).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage(create, { sessionId: owner })).value, { ok: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await manage({ ...create, sessionId: owner }, exec(maintainer))).value, { ok: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await manage({ ...create, target: proposal.id }, exec(owner))).value, { ok: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await manage({ ...create, id: `${id}/private` }, exec(owner))).value, { ok: false, code: 'INVALID_REF' })
  assert.deepEqual((await open({ id: id.replace('/discussion', '/private') }, exec(owner))).value, { found: false, code: 'INVALID_REF' })
  assert.deepEqual((await open({ id: proposal.id, after: 0 }, exec(owner))).value, { found: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await manage({ ...append, id: 'ptr:session/example', type: 'ref' }, exec(owner))).value, { ok: false, code: 'INVALID_ARGS' })
  const { value: created, text: textCreated } = await manage(create, exec(owner))
  assert.equal(created.ok, true)
  assert.equal(created.rev, 1)
  assert.equal(created.throughSeq, 0)
  assert.match(textCreated, /Log 操作成功/)
  const { value: empty, text } = await open({ id, after: 0 }, exec(worker))
  assert.equal(empty.found, true)
  assert.equal(empty.type, 'log')
  assert.equal(empty.throughSeq, 0)
  assert.deepEqual(empty.items, [])
  assert.match(text, /无条目/)
  assert.deepEqual((await open({ id }, { owner: true })).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await open({ id: `${id}#01` }, exec(worker))).value, { found: false, code: 'INVALID_REF' })
  assert.deepEqual((await open({ id: `${id}#1`, after: 0 }, exec(worker))).value, { found: false, code: 'INVALID_ARGS' })
})

test('active graph UUID advertises a new shared entry to same-store readers, with no durable graph edit', async t => {
  const { file, store, task, id, create, append } = await fixture(t)
  const open = exercise(makeOpenTool(store))
  const manage = exercise(makePointerTool(store, new PointerStore(file)))
  const graph = async who => (await open({id:task.graphId},exec(who))).value
  const baseline = await graph(owner)
  assert.equal(baseline.task.discussion,undefined)
  assert(baseline.detail.includes('合成方案'), 'legacy graph UUID already lists public task summaries')
  const before = await readFile(file)
  const created = (await manage(create,exec(owner))).value
  assert(created.ok)
  assert((await manage(append,exec(owner))).value.ok)
  const active = await graph(worker)
  assert.deepEqual(active.task.discussion,{id,pointerId:created.pointerId,rev:2,throughSeq:1,closed:false})
  assert(active.detail.includes(id))
  assert.equal(active.detail, baseline.detail + `\n任务讨论：${id}；截至 #1`)
  assert(!active.detail.includes('合成方案正文'))
  const outsider = await graph(maintainer)
  assert.deepEqual(outsider.task.discussion,active.task.discussion)
  assert.equal(outsider.detail,active.detail)
  assert.deepEqual(await readFile(file),before)
  assert.equal(store.memories.get(task.graphId).task.discussion,undefined)
})

test('shipped native registry validates and dispatches genuine Log and task close tools',
  { skip: !host && 'requires the isolated Electron runtime with DSH_INSTALL_DIR' }, async (t) => {
    const { root, file, id, task, proposal, create, append, appendReply } = await fixture(t)
    const [{ Context }, { NativeToolRegistry }] = await Promise.all([
      fromHost('@deepseek-ai/cordis'), fromHost('@deepseek-ai/dsh-tools/pipeline'),
    ])
    const runtime = new Context()
    runtime.provide('systemPrompt', { tools() {} })
    const fiber = runtime.plugin(host.ToolsService)
    if (fiber.inertia) await fiber.inertia
    const unroot = runtime.tools.setRoot(new NativeToolRegistry())
    const dispose = []
    const warnings = []
    t.after(async () => {
      for (const remove of dispose.reverse()) await remove()
      await unroot()
      await fiber.dispose()
    })
    // Mount only actual tool effects; never mount the profile or background integrations.
    apply({
      get() {}, on() {}, logger: { warn: (warning) => warnings.push(warning) },
      effect(fn, label) { if (label.startsWith('dsh-mnemos: mnemos_')) fn() },
      tools: { register: tool => dispose.push(runtime.tools.register(tool)) },
    }, Config({
      dataFile: file, constitutionFile: path.join(root, 'constitution.json'),
      pointerMaintainerSessions: [maintainer], heartbeatIntervalMs: 0, externalModulesEnabled: false,
    }))
    const pointer = runtime.tools.get('mnemos_pointer')
    const open = runtime.tools.get('mnemos_open')
    const close = runtime.tools.get('mnemos_task_close')
    assert.ok(pointer && open && close)
    let count = 0
    async function call(tool, args, sessionId) {
      const callId = `synthetic-log-${++count}`
      const batch = await runtime.tools.execute({
        calls: [{ type: 'tool_call', id: callId, name: tool.name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal, agent: exec(sessionId).agent,
      })
      assert.equal(batch.results.length, 1)
      assert.equal(batch.results[0].callId, callId)
      const { value, content, isError } = batch.results[0].result
      assert.equal(isError, false, JSON.stringify(batch.results[0].result))
      assert.equal(content.length, 1)
      assert.equal(content[0].type, 'text')
      assertOutput(tool, value)
      return { value, text: content[0].text }
    }
    for (const [tool, args] of [[pointer, create], [pointer, appendReply], [open, { id, after: 0 }]]) {
      assert.deepEqual(host.validateJsonSchemaValue(tool.parameters, args, 'args'), [])
    }
    assert.notEqual(host.validateJsonSchemaValue(pointer.parameters, { ...create, sessionId: owner }, 'args').length, 0)
    assert.deepEqual((await call(pointer, { ...create, sessionId: owner }, maintainer)).value, { ok: false, code: 'INVALID_ARGS' })
    assert.deepEqual((await call(pointer, create, maintainer)).value, { ok: false, code: 'UNAVAILABLE' })
    assert.equal((await call(pointer, create, owner)).value.ok, true)
    assert.equal((await call(pointer, append, owner)).value.seq, 1)
    assert.equal((await call(pointer, appendReply, worker)).value.replyTo, 1)
    const read = await call(open, { id, after: 1 }, worker)
    assert.equal(read.value.items[0].seq, 2)
    assert.match(read.text, /回复 #1/)
    const detail = await call(open, { id: `${id}@3#1` }, worker)
    assert.equal(detail.value.resolution.seq, 1)
    assert.equal(detail.value.detail, proposal.detail)

    const done = await call(close, { taskId: task.taskId, conclusion: '合成收尾' }, owner)
    assert.equal(done.value.ok, true)
    const { discussion } = done.value
    assert.deepEqual(discussion, { id, pointerId: read.value.pointerId, rev: read.value.rev + 1, throughSeq: 2, closed: true })
    assert.ok(done.text.includes(`${id}@${discussion.rev}`))
    assert.deepEqual((await call(pointer, { ...append, opId: 'post-close' }, owner)).value, { ok: false, code: 'CLOSED' })
    const frozen = await call(open, { id: `${id}@${discussion.rev}` }, owner)
    assert.equal(frozen.value.throughSeq, 2)
    assert.equal(frozen.value.closed, true)
    assert.equal(frozen.value.items.length, 2)
    assert.deepEqual(warnings, [])
  })

test('host renders fixed replies with provenance, and redacts retired contents without seen writes', async (t) => {
  const { file, store, id, proposal, reply, create, append, appendReply } = await fixture(t)
  const seen = []
  const open = exercise(makeOpenTool(store, { markSeen: (...args) => seen.push(args) }))
  const manage = exercise(makePointerTool(store, new PointerStore(file)))
  assert.equal((await manage(create, exec(owner))).value.ok, true)
  const first = (await manage(append, exec(owner))).value
  assert.equal(first.seq, 1)
  const second = (await manage(appendReply, exec(worker))).value
  assert.deepEqual(second, { ok: true, pointerId: first.pointerId, rev: 3, seq: 2, targetId: reply.id, replyTo: 1, opId: appendReply.opId })
  const before = await readFile(file)
  const { value: page, text } = await manage({ id, action: 'freeze', limit: 1 }, exec(worker))
  assert.equal(page.mode, 'pinned')
  assert.equal(page.throughSeq, 2)
  assert.equal(page.items[0].seq, 1)
  assert.equal(page.items[0].source, 'external')
  assert.match(text, /外部信息，未验证前不可直接采信/)
  assert.equal(text.includes(proposal.detail), false)
  assert.ok(page.nextCursor && text.includes(page.nextCursor))
  const tail = await manage({ id, action: 'freeze', cursor: page.nextCursor }, exec(worker))
  assert.equal(tail.value.items[0].replyTo, 1)
  assert.match(tail.text, /回复 #1/)
  const { value: detail, text: detailText } = await open({ id: `${id}@${page.rev}#1` }, exec(worker))
  assert.equal(detail.detail, proposal.detail)
  assert.equal(detail.source, 'external')
  assert.deepEqual(detail.resolution, { pointerId: first.pointerId, rev: page.rev, mode: 'pinned', seq: 1, targetId: proposal.id })
  assert.match(detailText, /任务讨论 Log.*#1/)
  assert.match(detailText, /未验证前不可直接采信/)
  assert.deepEqual(await readFile(file), before)
  assert.deepEqual(seen, [])

  await store.deprecate([reply.id])
  const retired = await open({ id: `${id}@${page.rev}`, after: 1 }, exec(worker))
  assert.equal(retired.value.items[0].code, 'TARGET_DEPRECATED')
  assert.equal(retired.value.items[0].seq, 2)
  assert.equal(retired.value.items[0].replyTo, 1)
  const rejected = await open({ id: `${id}@${page.rev}#2` }, exec(worker))
  assert.deepEqual(rejected.value, { found: false, code: 'TARGET_DEPRECATED' })
  for (const { value, text: rendered } of [retired, rejected]) {
    for (const stored of [reply.id, reply.summary, reply.detail]) {
      assert.equal(rendered.includes(stored), false)
      assert.equal(JSON.stringify(value).includes(stored), false)
    }
  }
  assert.deepEqual(seen, [])
})

test('output validators reject retired-item leaks even when nested in open collection', () => {
  const rawItem = {
    seq: 1, rev: 2, actorSessionId: owner, time: 0, code: 'TARGET_MISSING',
    targetId: 'invalid stale id', source: 'external', summary: 'invalid stale summary',
  }
  const raw = {
    ok: true, kind: 'collection', type: 'log', pointerId: 'log-id', rev: 2, throughSeq: 1,
    closed: false, mode: 'live', items: [rawItem], hasMore: false, truncated: false,
  }
  const clean = taskLogResult(raw)
  assert.deepEqual(clean.items, [{ seq: 1, rev: 2, actorSessionId: owner, time: 0, code: 'TARGET_MISSING' }])
  const legacySource = { ...clean, items: [{ seq: 1, rev: 2, actorSessionId: owner, time: 0, targetId: 'stored uuid' }] }
  assert.equal(checkToolOutput('mnemos_pointer', legacySource).ok, true)
  if (host) assert.deepEqual(host.validateJsonSchemaValue(buildOutputSchema('mnemos_pointer'), legacySource, 'value'), [])
  const { ok, ...openRaw } = raw
  const { ok: cleanOk, ...openClean } = clean
  for (const [name, pass, reject] of [
    ['mnemos_pointer', clean, raw],
    ['mnemos_open', { found: true, ...openClean }, { found: true, ...openRaw }],
  ]) {
    assert.equal(checkToolOutput(name, pass).ok, true)
    assert.equal(checkToolOutput(name, reject).ok, false)
    if (host) {
      assert.deepEqual(host.validateJsonSchemaValue(buildOutputSchema(name), pass, 'value'), [])
      assert.notEqual(host.validateJsonSchemaValue(buildOutputSchema(name), reject, 'value').length, 0)
    }
  }
})
