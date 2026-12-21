import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { checkToolOutput, withToolOutputGate } from '../src/tool-output.js'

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
// The mainline can rerun the same host probe against the isolated unpacked package.
const entry = process.env.MNEMOS_HOST_TEST_ENTRY
  ? pathToFileURL(path.resolve(process.env.MNEMOS_HOST_TEST_ENTRY)).href : '../src/index.js'
const { apply, Config, makeOpenTool, makePointerTool } = await import(entry).finally(() => hooks?.deregister())

const global = 'ptr:global/map/home'
const privateMap = 'ptr:session/map/home'
const maintainers = ['map-admin']
const exec = (id) => ({ agent: { session: { id } } })
const admin = exec(maintainers[0])
const permitted = exec('map-editor')
const other = exec('map-reader')
const create = (id = global, opId = 'create-map') => ({ action: 'create', id, type: 'map', opId })
const put = (target, key, expectedKeyRev = 0, opId = `put-${key}`, id = global) =>
  ({ action: 'put', id, key, target, expectedKeyRev, opId })

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mnemos-map-host-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }))
  const file = path.join(root, 'memory.json')
  const store = new MemoryStore(file)
  const a = await store.remember({ summary: '外部合成', content: '外部正文不进目录。', source: 'external' })
  const b = await store.remember({ summary: '乙'.repeat(159) + '🧾' + '尾', content: '正文不进目录。' })
  const c = await store.remember({ summary: '普通合成', content: '第三条正文不进目录。' })
  return { root, file, store, a, b, c, pointers: new PointerStore(file) }
}

function exercise(tool) {
  const warnings = []
  const guarded = withToolOutputGate(tool, { onWarn: (warning) => warnings.push(warning) })
  host?.assertSupportedJsonSchema(guarded.parameters)
  host?.assertSupportedJsonSchema(guarded.output.schema)
  return async (args, actor) => {
    const value = await guarded.execute(args, actor)
    assert.deepEqual(warnings, [])
    assert.deepEqual(checkToolOutput(guarded.name, value), { ok: true, errors: [] })
    if (host) assert.deepEqual(host.validateJsonSchemaValue(guarded.output.schema, value, 'value'), [])
    const blocks = guarded.output.render(args, value)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    return { value, text: blocks[0].text }
  }
}

test('global Map writes no longer depend on legacy key grants but reject missing or spoofed identity', async (t) => {
  const { file, store, a, pointers } = await fixture(t)
  const grants = [{ sessionId: 'map-editor', id: global, key: 'legacy-grant' }]
  const manage = exercise(makePointerTool(store, pointers, maintainers, grants))
  const base = await readFile(file)
  const read = store.readPointerView.bind(store)
  let reads = 0
  store.readPointerView = (...args) => { reads++; return read(...args) }
  const denied = { ok: false, code: 'UNAVAILABLE' }
  for (const [args, actor] of [
    [create(), undefined],
    [put(a.id, 'café'), { sessionId: 'map-editor' }],
    [{ action: 'close', id: global, expectedRev: 1, opId: 'closing' }, exec('')],
  ]) assert.deepEqual((await manage(args, actor)).value, denied)
  const spoof = await manage({ ...put(a.id, 'café'), keyGrants: [{ id: global, key: 'café' }] }, other)
  assert.deepEqual(spoof.value, { ok: false, code: 'INVALID_ARGS' })
  assert.equal(reads, 0)
  await assert.rejects(stat(pointerFileFor(file)), { code: 'ENOENT' })
  assert.equal((await manage(create(), permitted)).value.rev, 1)
  const write = put(a.id, 'cafe\u0301', 0, 'nfc-put')
  const first = (await manage(write, other)).value
  assert.equal(first.key, 'café')
  assert.equal(first.keyRev, 1)
  assert.deepEqual((await manage(write, other)).value, first)
  assert.deepEqual((await manage({ ...write, opId: 'conflict' }, permitted)).value, {
    ok: false, code: 'CONFLICT', currentRev: 2, currentKeyRev: 1,
  })
  const rm = { action: 'remove', id: global, key: 'café', expectedKeyRev: 1, opId: 'delete-key' }
  assert.equal((await manage(rm, permitted)).value.keyRev, 2)
  const unknown = (await manage({ action: 'inspect', id: global, key: 'new' }, other)).value
  assert.deepEqual(unknown, { ok: false, code: 'KEY_MISSING', currentRev: 3, currentKeyRev: 0 })
  const deleted = (await manage({ action: 'inspect', id: global, key: 'café' }, other)).value
  assert.deepEqual(deleted, { ok: false, code: 'KEY_MISSING', currentRev: 3, currentKeyRev: 2 })
  assert.equal((await manage({ action: 'inspect', id: global }, other)).value.type, 'map')
  const { value: history } = await manage({ action: 'history', id: global }, other)
  assert.deepEqual(history.items.map(({ action, keyRev }) => [action, keyRev]), [['remove', 2], ['put', 1], ['create', undefined]])
  assert.equal((await manage({ action: 'close', id: global, expectedRev: 3, opId: 'close-map' }, other)).value.rev, 4)
  assert.deepEqual(await readFile(file), base)
})

test('open and list share a bounded page; only a single key marks its UUID read', async (t) => {
  const { file, store, pointers, a, b, c } = await fixture(t)
  const seen = []
  const open = exercise(makeOpenTool(store, { markSeen: (...args) => seen.push(args) }, pointers, maintainers))
  const manage = exercise(makePointerTool(store, pointers, maintainers))
  await manage(create(), admin)
  await manage(put(b.id, 'beta'), admin)
  await manage(put(a.id, 'alpha'), admin)
  const prior = await readFile(file)
  const db = await readFile(pointerFileFor(file))
  const { value: p1, text } = await open({ id: global, limit: 1 }, other)
  const { value: m1 } = await manage({ action: 'list', id: global, limit: 1 }, other)
  const { found, ...page } = p1
  assert.equal(found, true)
  assert.deepEqual(m1, { ok: true, ...page })
  assert.equal(page.kind, 'collection')
  assert.equal(page.hasMore, true)
  assert.equal(page.truncated, false)
  assert.deepEqual(p1.items, [{ key: 'alpha', keyRev: 1, rev: 3, targetId: a.id, source: 'external', summary: a.summary }])
  assert.ok(text.includes(p1.nextCursor))
  assert.match(text, /外部信息，未验证前不可直接采信/)
  for (const field of ['detail', 'id', 'resolution', 'ok']) assert.equal(Object.hasOwn(p1, field), false)
  assert.equal(text.includes(a.detail), false)
  assert.deepEqual(seen, [])
  assert.deepEqual(await readFile(file), prior)
  assert.deepEqual(await readFile(pointerFileFor(file)), db)
  assert.equal((await manage(put(c.id, 'beta', 1, 'retarget'), admin)).value.rev, 4)
  const { value: p2 } = await open({ id: global, cursor: p1.nextCursor }, other)
  assert.equal(p2.rev, p1.rev)
  assert.equal(p2.mode, 'live')
  assert.equal(p2.hasMore, false)
  assert.equal(p2.truncated, true)
  assert.equal(Object.hasOwn(p2, 'nextCursor'), false)
  assert.deepEqual(p2.items, [{ key: 'beta', keyRev: 1, rev: 2, targetId: b.id, source: 'internal', summary: '乙'.repeat(159) }])
  const pinned = (await manage({ action: 'list', id: `${global}@3` }, other)).value
  assert.equal(pinned.mode, 'pinned')
  assert.equal(pinned.items.at(-1).targetId, b.id)
  assert.deepEqual((await open({ id: `${global}@3`, cursor: p1.nextCursor }, other)).value, {
    found: false, code: 'INVALID_CURSOR',
  })
  assert.deepEqual(seen, [])
  const detail = (await open({ id: `${global}@3#beta` }, other)).value
  assert.equal(detail.detail, b.detail)
  assert.deepEqual(detail.resolution, { pointerId: p1.pointerId, rev: 3, mode: 'pinned', key: 'beta', keyRev: 1, targetId: b.id })
  assert.deepEqual(seen, [['map-reader', [b.id], 'open']])
  assert.deepEqual(await readFile(file), prior)
})

test('collections recheck retired targets after the DB call and do not leak stale pointers', async (t) => {
  const { file, store, pointers, a, b } = await fixture(t)
  const manage = exercise(makePointerTool(store, pointers, maintainers))
  await manage(create(), admin)
  await manage(put(a.id, 'deprecated'), admin)
  await manage(put(b.id, 'deleted'), admin)
  const writer = new MemoryStore(file)
  const read = exercise(makeOpenTool(store, { markSeen: () => assert.fail('directory marked a read') }, {
    async resolve(...args) {
      const before = await pointers.resolve(...args)
      assert.deepEqual(before.items.map(item => item.targetId), [b.id, a.id])
      await writer.deprecate([a.id])
      await writer.delete(b.id)
      return before
    },
  }))
  const { value, text } = await read({ id: global }, other)
  assert.deepEqual(value.items, [
    { key: 'deleted', keyRev: 1, rev: 3, code: 'TARGET_MISSING' },
    { key: 'deprecated', keyRev: 1, rev: 2, code: 'TARGET_DEPRECATED' },
  ])
  for (const memory of [a, b]) {
    assert.equal(text.includes(memory.id), false)
    assert.equal(text.includes(memory.summary), false)
  }
  assert.deepEqual((await manage({ action: 'list', id: global }, other)).value.items, value.items)
})

test('empty directory and private namespace never masquerade as UUID content', async (t) => {
  const { file, store, pointers, a } = await fixture(t)
  const manage = exercise(makePointerTool(store, pointers))
  const seen = []
  const open = exercise(makeOpenTool(store, { markSeen: (...args) => seen.push(args) }, pointers))
  const made = (await manage(create(privateMap), permitted)).value
  const share = `ptr:session-id/${made.pointerId}`
  const before = await readFile(file)
  const { value, text } = await open({ id: privateMap }, permitted)
  assert.deepEqual(value, { found: true, kind: 'collection', pointerId: value.pointerId, rev: 1,
    mode: 'live', items: [], hasMore: false, truncated: false })
  assert.match(text, /空目录/)
  assert.deepEqual((await open({ id: privateMap }, other)).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await open({ id: a.id, cursor: 'not-a-cursor' }, permitted)).value, { found: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await open({ id: `${privateMap}#key`, limit: 2 }, permitted)).value, { found: false, code: 'INVALID_ARGS' })
  assert.deepEqual((await manage({ action: 'put', id: `${privateMap}#key` }, permitted)).value, { ok: false, code: 'INVALID_REF' })
  assert.equal((await manage(put(a.id, 'key', 0, 'private-key', privateMap), permitted)).value.keyRev, 1)
  assert.deepEqual(seen, [])
  assert.equal((await open({ id: `${share}@2#key` }, other)).value.id, a.id)
  assert.deepEqual(seen, [['map-reader', [a.id], 'open']])
  const listed = (await manage({ action: 'list', id: `${share}@2` }, other)).value
  assert.equal(listed.mode, 'pinned')
  assert.equal(listed.items[0].targetId, a.id)
  assert.equal((await manage({ action: 'inspect', id: share, key: 'key' }, other)).value.targetId, a.id)
  assert.deepEqual((await manage({ action: 'history', id: share }, other)).value.items.map(({ action }) => action), ['put', 'create'])
  for (const caller of [other, permitted]) {
    assert.deepEqual((await manage(put(a.id, 'new', 0, 'share-put', share), caller)).value, { ok: false, code: 'UNAVAILABLE' })
    assert.deepEqual((await manage({ action: 'remove', id: share, key: 'key', expectedKeyRev: 1, opId: 'share-remove' }, caller)).value,
      { ok: false, code: 'UNAVAILABLE' })
  }
  assert.deepEqual(await readFile(file), before)
})

test('missing main memory fails closed and UUID handoff kinds keep the legacy shape', async (t) => {
  const { root, store, pointers, a } = await fixture(t)
  const vanished = path.join(root, 'never-created.json')
  const missing = exercise(makePointerTool(new MemoryStore(vanished), new PointerStore(vanished), maintainers))
  assert.deepEqual((await missing(create(), admin)).value, { ok: false, code: 'STORE_UNAVAILABLE' })
  await assert.rejects(stat(pointerFileFor(vanished)), { code: 'ENOENT' })
  const task = await store.openTask({ goal: 'legacy shape', assignments: [{ id: 'x', task: 'confirm' }], sessionId: 'map-admin' })
  assert.equal(task.ok, true)
  assert.equal((await store.updateTask({ taskId: task.taskId, assign: 'x', status: 'pending',
    sessionId: 'map-admin', workerSessionId: 'map-editor' })).ok, true)
  const handoff = await store.submitHandoff({ taskId: task.taskId, assign: 'x', sessionId: 'map-editor',
    summary: 'legacy signed record', content: 'legacy signed content' })
  assert.equal(handoff.ok, true)
  const open = exercise(makeOpenTool(store, null, pointers))
  const { value, text } = await open({ id: handoff.handoffId }, admin)
  assert.equal(value.kind, 'task-handoff')
  assert.equal(value.id, handoff.handoffId)
  assert.match(text, /legacy signed content/)
  assert.equal((await open({ id: a.id }, admin)).value.id, a.id)
})

test('shipped native registry dispatches apply registrations, validates Map outputs and takes identity from execution',
  { skip: !host && 'requires the isolated Electron runtime with DSH_INSTALL_DIR' }, async (t) => {
    const { root, file, a, b } = await fixture(t)
    // Use real Cordis/tools/root dispatch, while mounting only apply's tool effects.
    // No profile settings, account, external integrations or background hooks.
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
    const grants = [{ sessionId: 'map-editor', id: global, key: 'only' }]
    assert.deepEqual(Config({}).pointerKeyGrants, [])
    assert.notEqual(Config.dict.pointerKeyGrants.meta.volatile, true)
    assert.throws(() => Config({ pointerKeyGrants: [{ id: global }] }))
    const config = Config({
      dataFile: file, constitutionFile: path.join(root, 'constitution.json'),
      pointerMaintainerSessions: maintainers, pointerKeyGrants: grants,
      heartbeatIntervalMs: 0, externalModulesEnabled: false,
    })
    apply({
      get() {}, on() {}, logger: { warn: (warning) => warnings.push(warning) },
      effect(fn, label) { if (label.startsWith('dsh-mnemos: mnemos_')) fn() },
      tools: { register: tool => dispose.push(runtime.tools.register(tool)) },
    }, config)
   const pointer = runtime.tools.get('mnemos_pointer')
   const open = runtime.tools.get('mnemos_open')
    const remember = runtime.tools.get('mnemos_remember')
    assert.ok(pointer && open && remember)
    const signal = new AbortController().signal
    let callId = 0
    async function call(tool, args, caller, raw = false) {
      const id = `synthetic-${++callId}`
      const sent = raw ? args : JSON.stringify(args)
      const batch = await runtime.tools.execute({
        calls: [{ type: 'tool_call', id, name: tool.name, arguments: sent }], signal, agent: caller?.agent,
      })
      assert.equal(batch.results.length, 1)
      assert.equal(batch.results[0].callId, id)
      const result = batch.results[0].result
      assert.equal(result.isError, false, JSON.stringify(result))
      assert.equal(result.content.length, 1)
      assert.equal(result.content[0].type, 'text')
      return { value: result.value, text: result.content[0].text }
    }
    assert.deepEqual(host.validateJsonSchemaValue(pointer.parameters, put(a.id, 'only'), 'args'), [])
    assert.notEqual(host.validateJsonSchemaValue(pointer.parameters, { ...create(), keyGrants: grants }, 'args').length, 0)
    assert.deepEqual((await call(pointer, 'null', permitted, true)).value, { ok: false, code: 'INVALID_ARGS' })
    assert.deepEqual((await call(pointer, { ...create(), maintainer: true }, other)).value, { ok: false, code: 'INVALID_ARGS' })
    assert.deepEqual((await call(pointer, create())).value, { ok: false, code: 'UNAVAILABLE' })
    assert.equal((await call(pointer, create(), permitted)).value.rev, 1)
    assert.equal((await call(pointer, put(a.id, 'only'), other)).value.keyRev, 1)
    assert.equal((await call(pointer, put(a.id, 'ungranted'), permitted)).value.keyRev, 1)
    assert.equal((await call(pointer, put(b.id, 'next'), admin)).value.keyRev, 1)
    const listed = await call(pointer, { action: 'list', id: global, limit: 1 }, other)
    assert.equal(listed.value.kind, 'collection')
    assert.equal(listed.value.truncated, true)
    assert.equal(listed.value.hasMore, true)
    assert.ok(listed.text.includes(listed.value.nextCursor))
    const opened = await call(open, { id: global, cursor: listed.value.nextCursor }, other)
    assert.equal(opened.value.kind, 'collection')
    assert.equal(opened.value.items[0].targetId, a.id)
    assert.match(opened.text, /外部信息，未验证前不可直接采信/)
    const history = await call(pointer, { action: 'history', id: global }, other)
    assert.deepEqual(history.value.items.map(({ action }) => action), ['put', 'put', 'put', 'create'])
    const made = (await call(pointer, create(privateMap, 'native-session-map'), permitted)).value
    assert.equal(made.rev, 1)
    assert.equal((await call(pointer, put(a.id, 'native', 0, 'native-entry', privateMap), permitted)).value.keyRev, 1)
    const share = `ptr:session-id/${made.pointerId}`
    assert.equal((await call(open, { id: `${share}@2#native` }, other)).value.id, a.id)
    assert.deepEqual((await call(open, { id: `${share}@2#native` })).value, { found: false, code: 'UNAVAILABLE' })
    assert.deepEqual((await call(pointer, put(a.id, 'native', 1, 'native-denied', share), other)).value, { ok: false, code: 'UNAVAILABLE' })
    const attach = (await call(remember, { content: 'native attached content', summary: 'native attached summary',
      attach: { action: 'put', id: global, key: 'attached', expectedKeyRev: 0, opId: 'native-global-attach' } }, other)).value
    assert.equal(attach.ok, true)
    assert.equal((await call(open, { id: `${global}#attached` }, permitted)).value.id, attach.id)
    assert.deepEqual((await call(remember, { content: 'do not attach', summary: 'read-only test',
      attach: { action: 'put', id: share, key: 'denied', expectedKeyRev: 0, opId: 'native-share-attach' } }, permitted)).value,
    { ok: false, code: 'UNAVAILABLE', attachmentPending: false })
    for (const malformed of [
      { ...listed.value, items: [{ ...listed.value.items[0], action: 'put' }] },
      { ...listed.value, items: [{ ...listed.value.items[0], keyRev: undefined }] },
    ]) {
      assert.equal(checkToolOutput(pointer.name, malformed).ok, false)
      assert.ok(host.validateJsonSchemaValue(pointer.output.schema, malformed, 'value').length)
    }
    assert.deepEqual(warnings, [])
  })
