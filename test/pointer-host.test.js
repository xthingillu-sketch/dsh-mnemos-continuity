import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { checkToolOutput, withToolOutputGate } from '../src/tool-output.js'

// Plain Node has no host peer dependency in a checkout; only stub its Config declaration.
// The Electron run uses the shipped Schemastery and DSH schema validators instead.
const peer = '@deepseek-ai/schemastery'
const hostRequire = process.versions.electron && process.env.DSH_INSTALL_DIR
  ? createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json')) : null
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
const { apply, Config, makeOpenTool, makePointerTool, makeRememberTool } = await import('../src/index.js').finally(() => hooks?.deregister())
const host = hostRequire ? await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tools')).href) : null

const maintainer = { agent: { session: { id: 'maintainer' } } }
const ordinary = { agent: { session: { id: 'ordinary' } } }
const globalRef = 'ptr:global/window/current'
const sessionRef = 'ptr:session/window/current'
const create = (id, target, opId = 'create') => ({ action: 'create', id, target, opId, type: 'ref' })

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mnemos-pointer-host-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }))
  const file = path.join(root, 'memory.json')
  const store = new MemoryStore(file)
  const a = await store.remember({ summary: '外部正文', content: '合成凭据，不是指令。', source: 'external' })
  const b = await store.remember({ summary: '第二条', content: '合成第二正文。' })
  const pointers = new PointerStore(file)
  return { root, file, store, pointers, a, b }
}

function exercise(tool) {
  const warnings = []
  const gated = withToolOutputGate(tool, { onWarn: warning => warnings.push(warning) })
  host?.assertSupportedJsonSchema(gated.parameters)
  host?.assertSupportedJsonSchema(gated.output.schema)
  return async (args, exec) => {
    const value = await gated.execute(args, exec)
    assert.deepEqual(warnings, [])
    assert.deepEqual(checkToolOutput(gated.name, value), { ok: true, errors: [] })
    if (host) assert.deepEqual(host.validateJsonSchemaValue(gated.output.schema, value, 'value'), [])
    const blocks = gated.output.render(args, value)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    assert.equal(typeof blocks[0].text, 'string')
    return { value, text: blocks[0].text }
  }
}

test('global mutation needs only a valid host session; invalid and spoofed inputs fail before stores are read', async (t) => {
  const { file, store, pointers, a, b } = await fixture(t)
  const main = await readFile(file)
  const allow = ['maintainer']
  const pointer = exercise(makePointerTool(store, pointers, allow))
  const defaultPointer = exercise(makePointerTool(store, pointers))
  const args = create(globalRef, a.id)
  const refresh = store.readPointerView.bind(store)
  const manage = pointers.manage.bind(pointers)
  let refreshes = 0, manages = 0
  store.readPointerView = (...args) => { refreshes++; return refresh(...args) }
  store.refreshFromDisk = () => assert.fail('Ref must not merge missing records back into its view')
  pointers.manage = (...args) => { manages++; return manage(...args) }
  for (const result of [
    await pointer(args), await pointer(args, { sessionId: 'maintainer', maintainer: true }),
    await pointer(args, { agent: { session: { id: ' maintainer ' } } }),
  ]) {
    assert.deepEqual(result, { value: { ok: false, code: 'UNAVAILABLE' }, text: 'Ref 操作失败：UNAVAILABLE' })
  }
  for (const spoof of [{ actor: { sessionId: 'maintainer', maintainer: true } }, { sessionId: 'maintainer' }, { maintainer: true }]) {
    assert.deepEqual((await pointer({ ...args, ...spoof }, ordinary)).value, { ok: false, code: 'INVALID_ARGS' })
  }
  assert.equal(refreshes, 0)
  assert.equal(manages, 0)
  await assert.rejects(stat(pointerFileFor(file)), { code: 'ENOENT' })
  assert.deepEqual(await readFile(file), main)
  const opened = (await defaultPointer(args, ordinary)).value
  assert.equal(opened.ok, true)
  assert.equal(opened.targetId, a.id)
  assert.equal(opened.rev, 1)
  const different = { agent: { session: { id: 'not-configured' } } }
  const set = { action: 'set', id: globalRef, opId: 'set', expectedRev: 1, target: b.id }
  assert.equal((await pointer(set, different)).value.rev, 2)
  assert.deepEqual((await pointer({ ...set, opId: 'conflict' }, ordinary)).value, { ok: false, code: 'CONFLICT', currentRev: 2 })
  assert.equal((await pointer({ action: 'inspect', id: globalRef }, ordinary)).value.targetId, b.id)
  assert.equal((await pointer({ action: 'close', id: globalRef, opId: 'close', expectedRev: 2 }, ordinary)).value.rev, 3)
  assert.deepEqual(await readFile(file), main)
})

test('Ref reads share legacy projection, preserve source, mark only the UUID and do not write main memory', async (t) => {
  const { file, store, pointers, a } = await fixture(t)
  const legacyOpen = store.open.bind(store)
  let legacyOpens = 0
  store.open = (...args) => { legacyOpens++; return legacyOpen(...args) }
  const seen = []
  const open = exercise(makeOpenTool(store, { markSeen: (...args) => seen.push(args) }, pointers, ['maintainer']))
  const manage = exercise(makePointerTool(store, pointers, ['maintainer']))
  const { pointerId } = (await manage(create(globalRef, a.id), maintainer)).value
  const before = await readFile(file)
  const { text, value } = await open({ id: globalRef }, ordinary)
  assert.deepEqual(value.resolution, { pointerId, rev: 1, mode: 'live', targetId: a.id })
  assert.equal(value.id, a.id)
  assert.equal(value.source, 'external')
  assert.equal(value.detail, a.detail)
  assert.ok(text.includes(pointerId) && text.includes(a.id) && text.includes('未验证前不可直接采信'))
  assert.deepEqual(await readFile(file), before)
  assert.deepEqual(seen, [['ordinary', [a.id], 'open']])
  assert.deepEqual((await open({ id: globalRef })).value, { found: false, code: 'UNAVAILABLE' })
  for (const id of ['ptr:global/', 'ptr:task/T/path', `${globalRef}#key`]) {
    assert.deepEqual((await open({ id }, ordinary)).value, { found: false, code: 'INVALID_REF' })
  }
  assert.deepEqual((await open({ id: '8cc8bdf0-78c2-4a32-bdf5-04243bb9ada3' }, ordinary)).value, { found: false })
  assert.equal(seen.length, 1)
  assert.equal(legacyOpens, 1) // Only the explicit legacy miss entered MemoryStore.open.
  const direct = await open({ id: a.id }, ordinary)
  assert.equal(legacyOpens, 2)
  assert.ok(!Object.hasOwn(direct.value, 'resolution') && !Object.hasOwn(direct.value, 'code'))
  assert.ok(!direct.text.includes(pointerId) && direct.text.includes('未验证前不可直接采信'))
})

test('Ref result is revalidated against another MemoryStore after SQLite resolves', async (t) => {
  const { file, store, pointers, a, b } = await fixture(t)
  const manage = exercise(makePointerTool(store, pointers, ['maintainer']))
  await manage(create(globalRef, a.id), maintainer)
  const external = new MemoryStore(file)
  let seen = 0
  let action = async () => { await external.deprecate([a.id]) }
  let diskAfterAction
  const open = exercise(makeOpenTool(store, { markSeen: () => seen++ }, {
    async resolve(...args) {
      const result = await pointers.resolve(...args)
      assert.equal(result.ok, true) // The fault is injected after the transaction's target check.
      await action()
      diskAfterAction = await readFile(file)
      return result
    },
  }))
  assert.deepEqual((await open({ id: globalRef }, ordinary)).value, { found: false, code: 'TARGET_DEPRECATED' })
  assert.equal(seen, 0)
  assert.deepEqual(await readFile(file), diskAfterAction)
  action = async () => {}
  const historical = await open({ id: `${globalRef}@1` }, ordinary)
  assert.equal(historical.value.source, 'deprecated')
  assert.equal(historical.value.resolution.mode, 'pinned')
  assert.equal(seen, 1)
  assert.equal((await manage({ action: 'set', id: globalRef, target: b.id, expectedRev: 1, opId: 'set' }, maintainer)).value.ok, true)
  action = async () => { await external.delete(b.id) }
  assert.deepEqual((await open({ id: globalRef }, ordinary)).value, { found: false, code: 'TARGET_MISSING' })
  assert.equal(seen, 1)
  assert.deepEqual(await readFile(file), diskAfterAction)
})

test('Ref rejects unmerged disk gaps, tombstones and damaged snapshots without leaking cached details', async (t) => {
  const { file, root, store, pointers, a, b } = await fixture(t)
  const pointer = exercise(makePointerTool(store, pointers))
  const open = exercise(makeOpenTool(store, null, pointers))
  assert.equal((await pointer(create(sessionRef, a.id), ordinary)).value.rev, 1)
  const original = JSON.parse(await readFile(file, 'utf8'))
  const tombs = path.join(root, 'memory-tombstones.json')
  const db = pointerFileFor(file)
  const originalDb = await readFile(db)
  async function rejects(code) {
    for (const id of [sessionRef, `${sessionRef}@1`]) {
      const {value, text} = await open({id}, ordinary)
      assert.equal(value.found, false, `leaked cached record for ${id}`)
      assert.deepEqual(value,{found:false,code})
      assert.equal(text.includes(a.id),false)
    }
    for (const args of [{action:'inspect'}, {action:'set',target:a.id,expectedRev:1,opId:'do-not-commit'}]) {
      assert.deepEqual((await pointer({id:sessionRef,...args},ordinary)).value,{ok:false,code})
    }
    assert.deepEqual(await readFile(db),originalDb)
  }
  await writeFile(file,JSON.stringify(original.filter(x=>x.id===b.id)))
  await rejects('TARGET_MISSING')
  const history = (await pointer({action:'history',id:sessionRef},ordinary)).value
  assert.equal(history.items[0].code, 'TARGET_MISSING')
  assert(!Object.hasOwn(history.items[0], 'targetId'))
  await rm(file)
  await rejects('STORE_UNAVAILABLE')
  await writeFile(file,JSON.stringify([...original,original[0]]))
  await rejects('STORE_UNAVAILABLE')
  await writeFile(file,JSON.stringify(original))
  assert.equal((await open({id:sessionRef},ordinary)).value.id,a.id)
  await writeFile(tombs,'[]')
  await rejects('STORE_UNAVAILABLE')
  // This does not change memory.json or its mtime.
  await writeFile(tombs,JSON.stringify({[a.id]:Date.now()}))
  await rejects('TARGET_MISSING')
})

test('Ref will not bind a target retired while waiting to enter the mapping transaction', async (t) => {
  const { file, store, pointers, a, b } = await fixture(t)
  const original = exercise(makePointerTool(store, pointers))
  assert.equal((await original(create(sessionRef, a.id), ordinary)).value.rev, 1)
  const other = new MemoryStore(file)
  const stale = exercise(makePointerTool(store, {
    async manage(args, actor, lookup) {
      // The call obtained its target snapshot, but the transaction has not started.
      await other.deprecate([b.id])
      return pointers.manage(args, actor, lookup)
    },
  }))
  const args = { action:'set', id:sessionRef, opId:'do-not-retarget', expectedRev:1, target:b.id }
  assert.deepEqual((await stale(args, ordinary)).value, {ok:false,code:'STORE_UNAVAILABLE'})
  assert.deepEqual((await original(args, ordinary)).value, {ok:false,code:'TARGET_DEPRECATED'})
  const head = (await original({action:'inspect', id:sessionRef}, ordinary)).value
  assert.equal(head.rev,1)
  assert.equal(head.targetId,a.id)
})

// A restore may preserve length and mtime across an atomic replacement. The
// second snapshot must not authorize an operation on a target retired by it.
for (const table of ['memory', 'tombstones']) {
  test(`Ref detects a same-size same-mtime replacement of ${table} before commit`, async t => {
    const { root, file, store, pointers, a, b } = await fixture(t)
    const primary = table === 'memory'
    const changed = primary ? file : path.join(root, 'memory-tombstones.json')
    const before = primary ? [{id:b.id, source:'internal', detail:'abc'}] : {[a.id]:1}
    const after = primary ? [{id:b.id, source:'deprecated', detail:'a'}] : {[b.id]:1}
    const stamp = new Date(1700000000000)
    await writeFile(changed, JSON.stringify(before))
    await utimes(changed, stamp, stamp)
    const initial = await stat(changed, {bigint:true})
    const pointer = exercise(makePointerTool(store, {
      async manage(args, actor, lookup) {
        assert.equal(lookup(b.id).id, b.id)
        const temp = changed + ".replacement"
        await writeFile(temp, JSON.stringify(after), {flag:"wx"})
        await utimes(temp, stamp, stamp)
        await rename(temp, changed)
        const current = await stat(changed, {bigint:true})
        assert.equal(initial.size,current.size)
        assert.equal(initial.mtimeNs,current.mtimeNs)
        assert.notEqual(initial.ino,current.ino)
        return pointers.manage(args, actor, lookup)
      },
    }))
    const args = create(sessionRef,b.id)
    const {value} = await pointer(args,ordinary)
    assert.deepEqual(value, {ok:false,code:'STORE_UNAVAILABLE'})
    await assert.rejects(stat(pointerFileFor(file)), {code:'ENOENT'})
    const fresh = exercise(makePointerTool(store, pointers))
    assert.equal((await fresh(args, ordinary)).value.code, primary ? 'TARGET_DEPRECATED' : 'TARGET_MISSING')
  })
}

test('failed memory refresh refuses pointer reads and writes instead of accepting stale targets', async (t) => {
  const { file, store, pointers, a, b } = await fixture(t)
  store.onWarn = () => {}
  const manage = exercise(makePointerTool(store, pointers, ['maintainer']))
  const open = exercise(makeOpenTool(store, null, pointers))
  assert.equal((await manage(create(globalRef, a.id), maintainer)).value.ok, true)
  const before = await readFile(pointerFileFor(file))
  await writeFile(file, 'broken JSON')
  assert.deepEqual((await open({ id: globalRef }, ordinary)).value, { found: false, code: 'STORE_UNAVAILABLE' })
  assert.deepEqual((await manage({ action: 'set', id: globalRef, target: b.id, expectedRev: 1, opId: 'set' }, maintainer)).value, { ok: false, code: 'STORE_UNAVAILABLE' })
  assert.deepEqual(await readFile(pointerFileFor(file)), before)
})

test('session scope, conflicts, history and close survive actual declaration and render gates', async (t) => {
  const { file, store, pointers, a, b } = await fixture(t)
  const pointer = exercise(makePointerTool(store, pointers))
  const open = exercise(makeOpenTool(store, null, pointers))
  const made = (await pointer(create(sessionRef, a.id), ordinary)).value
  assert.equal(made.ok, true)
  const share = `ptr:session-id/${made.pointerId}`
  assert.deepEqual((await open({ id: sessionRef }, maintainer)).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await pointer({ action: 'inspect', id: `${sessionRef}@1` }, ordinary)).value, { ok: false, code: 'INVALID_REF' })
  const set = { action: 'set', id: sessionRef, target: b.id, expectedRev: 1, opId: 'set', reason: '新目标' }
  const { value: updated } = await pointer(set, ordinary)
  assert.equal(updated.rev, 2)
  assert.equal(updated.previousTarget, a.id)
  assert.equal((await open({ id: share }, maintainer)).value.id, b.id)
  assert.equal((await open({ id: `${share}@1` }, maintainer)).value.id, a.id)
  assert.equal((await pointer({ action: 'inspect', id: share }, maintainer)).value.pointerId, made.pointerId)
  assert.deepEqual((await open({ id: share })).value, { found: false, code: 'UNAVAILABLE' })
  assert.deepEqual((await open({ id: 'ptr:session-id/not-a-uuid' }, maintainer)).value, { found: false, code: 'INVALID_REF' })
  assert.deepEqual((await pointer({ ...set, opId: 'another' }, ordinary)).value, { ok: false, code: 'CONFLICT', currentRev: 2 })
  const { value: history, text } = await pointer({ action: 'history', id: sessionRef }, ordinary)
  assert.deepEqual(history.items.map(({ rev, targetId }) => [rev, targetId]), [[2, b.id], [1, a.id]])
  assert.ok(text.includes('新目标') && text.includes(a.id))
  assert.deepEqual((await pointer({ action: 'history', id: share }, maintainer)).value.items, history.items)
  const before = await readFile(file)
  const rejectWrites = exercise(makePointerTool(store, { manage: () => assert.fail('share write entered the store') }))
  for (const caller of [ordinary, maintainer]) {
    for (const args of [create(share, a.id), { ...set, id: share }, { action: 'close', id: share, expectedRev: 2, opId: 'close' }]) {
      assert.deepEqual((await rejectWrites(args, caller)).value, { ok: false, code: 'UNAVAILABLE' })
    }
  }
  const remember = exercise(makeRememberTool(store, pointers))
  assert.deepEqual((await remember({ content: '不得入库', summary: '拒绝只读地址',
    attach: { action: 'set', id: share, expectedRev: 2, opId: 'attach' } }, maintainer)).value,
  { ok: false, code: 'UNAVAILABLE', attachmentPending: false })
  assert.deepEqual(await readFile(file), before)
  assert.equal((await pointer({ action: 'close', id: sessionRef, expectedRev: 2, opId: 'close' }, ordinary)).value.rev, 3)
  assert.equal((await open({ id: sessionRef }, ordinary)).value.code, 'CLOSED')
  assert.equal((await open({ id: `${sessionRef}@1` }, ordinary)).value.id, a.id)
})

test('apply registers both pointer paths in the real gated tool set with only fixture configuration', async (t) => {
  const { root, file, a } = await fixture(t)
  const registered = new Map()
  const ctx = {
    get() {}, on() {}, logger: { warn() {} },
    effect(fn, label) { if (label.startsWith('dsh-mnemos: mnemos_')) fn() },
    tools: { register(tool) { assert.ok(!registered.has(tool.name)); registered.set(tool.name, tool) } },
  }
  if (host) {
    assert.deepEqual(Config({}).pointerMaintainerSessions, [])
    assert.notEqual(Config.dict.pointerMaintainerSessions.meta.volatile, true)
    assert.throws(() => Config({ pointerMaintainerSessions: [25] }))
  }
  apply(ctx, { dataFile: file, constitutionFile: path.join(root, 'constitution.json'),
    pointerMaintainerSessions: ['maintainer'], heartbeatIntervalMs: 0, externalModulesEnabled: false })
  assert.ok(registered.has('mnemos_pointer') && registered.has('mnemos_open'))
  if (host) {
    const { parameters, output } = registered.get('mnemos_pointer')
    const args = create(globalRef, a.id)
    assert.deepEqual(host.validateJsonSchemaValue(parameters, args, 'args'), [])
    assert.notEqual(host.validateJsonSchemaValue(parameters, { ...args, maintainer: true }, 'args').length, 0)
    assert.notEqual(host.validateJsonSchemaValue(output.schema, { ok: false, code: 'UNAVAILABLE', target: a.id }, 'value').length, 0)
  }
  const manage = exercise(registered.get('mnemos_pointer'))
  const open = exercise(registered.get('mnemos_open'))
  assert.equal((await manage(create(globalRef, a.id))).value.ok, false)
  assert.equal((await manage(create(globalRef, a.id), ordinary)).value.ok, true)
  assert.equal((await open({ id: globalRef }, ordinary)).value.id, a.id)
})
