// test/scope-flow.test.js — black 分工：Mnemos 作用域改版黑盒回归
// 只用 mkdtemp 合成库；不读写真实记忆、真实指针库或宿主配置。
// 旧版夹具通过只读 import 旧源码的 PointerStore 在合成库中生成真实旧格式。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { checkToolOutput, withToolOutputGate } from '../src/tool-output.js'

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
const entry = process.env.MNEMOS_HOST_TEST_ENTRY
  ? pathToFileURL(path.resolve(process.env.MNEMOS_HOST_TEST_ENTRY)).href : '../src/index.js'
const { makeOpenTool, makePointerTool, makeRememberTool } = await import(entry).finally(() => hooks?.deregister())

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const caller = (sessionId) => ({ agent: { session: { id: sessionId } } })
const alice = caller('scope-alice')
const bob = caller('scope-bob')
const carol = caller('scope-carol')

// 旧源码只读夹具：优先用环境变量指定；默认是本次任务约定允许读取的旧版源码树。
const LEGACY_URL = process.env.MNEMOS_LEGACY_POINTER_STORE
  ? pathToFileURL(path.resolve(process.env.MNEMOS_LEGACY_POINTER_STORE)).href
  : new URL('../../mnemos-1.8.1-dev/src/pointer-store.js', import.meta.url).href
let LegacyPointerStore
let legacyMissing = null
async function legacyPointerStore() {
  if (!LegacyPointerStore) {
    try {
      const mod = await import(LEGACY_URL)
      assert.equal(typeof mod.PointerStore, 'function', '旧版源码应导出 PointerStore')
      LegacyPointerStore = mod.PointerStore
    } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND') {
        legacyMissing = `旧版只读源码夹具缺失（未读旧库，不是通过）：${LEGACY_URL}；可用 MNEMOS_LEGACY_POINTER_STORE 指定旧版 src/pointer-store.js`
        return null
      }
      throw error
    }
  }
  return LegacyPointerStore
}

async function fixture(t, prefix = 'mnemos-scope-flow-') {
  const root = await mkdtemp(path.join(tmpdir(), prefix))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const file = path.join(root, 'memory.json')
  const store = new MemoryStore(file)
  const pointers = new PointerStore(file)
  const a = await store.remember({ summary: '作用域甲摘要', content: '作用域甲合成正文。', tags: ['scope-fixture'] })
  const b = await store.remember({ summary: '作用域乙摘要', content: '作用域乙合成正文。', tags: ['scope-fixture'] })
  const c = await store.remember({ summary: '作用域丙摘要', content: '作用域丙合成正文。', tags: ['scope-fixture'] })
  const lookup = (id) => store.memories.get(id)
  return { root, file, store, pointers, a, b, c, lookup }
}

function exercise(tool) {
  const warnings = []
  const gated = withToolOutputGate(tool, { onWarn: (warning) => warnings.push(warning) })
  return async (args, exec) => {
    const value = await gated.execute(args, exec)
    assert.deepEqual(warnings, [])
    assert.deepEqual(checkToolOutput(gated.name, value), { ok: true, errors: [] })
    const blocks = gated.output.render(args, value)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    assert.equal(typeof blocks[0].text, 'string')
    return { value, text: blocks[0].text }
  }
}

function buildTools(store, pointers, { maintainers = [], grants = [] } = {}) {
  return {
    open: exercise(makeOpenTool(store, null, pointers, maintainers, grants)),
    pointer: exercise(makePointerTool(store, pointers, maintainers, grants)),
    remember: exercise(makeRememberTool(store, pointers, maintainers, grants)),
  }
}

async function snapshot(file) {
  const readIf = async (target) => {
    try { return await readFile(target) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  return { memory: await readIf(file), pointers: await readIf(pointerFileFor(file)) }
}

async function sidecarUserVersion(file) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(pointerFileFor(file), { readOnly: true })
  try { return db.prepare('PRAGMA user_version').get().user_version } finally { db.close() }
}

function assertOpenDenied(result, forbidden = []) {
  assert.equal(result.value.found, false)
  assert.ok(['UNAVAILABLE', 'INVALID_REF'].includes(result.value.code), `意外拒绝码：${result.value.code}`)
  for (const text of forbidden) assert.equal(result.text.includes(text), false, `拒绝回执泄露了 ${text}`)
}

test('同库不同会话可读写全局 Ref：旧维护者/键授权配置不再限制，含 close、CAS 冲突、opId 重放与历史', async (t) => {
  const f = await fixture(t, 'mnemos-scope-global-ref-')
  const legacyGrants = [{ sessionId: 'scope-granted', id: 'ptr:global/scope-flow/ref', key: 'ignored' }]
  const { pointer, open } = buildTools(f.store, f.pointers, { maintainers: ['scope-admin'], grants: legacyGrants })
  const ref = 'ptr:global/scope-flow/ref'
  const memoryBefore = await readFile(f.file)
  assert.equal((await pointer({ action: 'create', id: ref, type: 'ref', target: f.a.id, opId: 'no-session' }, undefined)).value.ok, false)
  assert.deepEqual((await pointer({ action: 'create', id: ref, type: 'ref', target: f.a.id, opId: 'no-session' }, undefined)).value, { ok: false, code: 'UNAVAILABLE' })
  for (const spoof of [{ maintainer: true }, { actor: { sessionId: 'scope-admin', maintainer: true } }, { sessionId: 'scope-admin' }, { keyGrants: legacyGrants }]) {
    assert.deepEqual((await pointer({ action: 'create', id: ref, type: 'ref', target: f.a.id, opId: 'spoof', ...spoof }, bob)).value, { ok: false, code: 'INVALID_ARGS' })
  }
  const create = { action: 'create', id: ref, type: 'ref', target: f.a.id, opId: 'create-ref', reason: '跨会话创建' }
  const created = (await pointer(create, bob)).value
  assert.equal(created.ok, true)
  assert.match(created.pointerId, UUID)
  assert.deepEqual(created, { ok: true, pointerId: created.pointerId, rev: 1, targetId: f.a.id, opId: 'create-ref' })
  assert.deepEqual((await pointer(create, bob)).value, created, '同会话同参数重放返回原回执')
  assert.deepEqual((await pointer({ ...create, target: f.c.id }, bob)).value, { ok: false, code: 'OP_REUSED' })
  const setByAlice = { action: 'set', id: ref, target: f.b.id, expectedRev: 1, opId: 'set-ref', reason: '换乙' }
  const aliceReceipt = (await pointer(setByAlice, alice)).value
  assert.deepEqual(aliceReceipt, { ok: true, pointerId: created.pointerId, rev: 2, targetId: f.b.id, previousTarget: f.a.id, opId: 'set-ref' })
  assert.deepEqual((await pointer({ action: 'set', id: ref, target: f.c.id, expectedRev: 1, opId: 'stale-bob' }, bob)).value, { ok: false, code: 'CONFLICT', currentRev: 2 })
  assert.deepEqual((await pointer({ action: 'inspect', id: ref }, bob)).value, { ok: true, pointerId: created.pointerId, rev: 2, targetId: f.b.id })
  const bobReceipt = (await pointer({ action: 'set', id: ref, target: f.c.id, expectedRev: 2, opId: 'set-ref-bob' }, bob)).value
  assert.deepEqual(bobReceipt, { ok: true, pointerId: created.pointerId, rev: 3, targetId: f.c.id, previousTarget: f.b.id, opId: 'set-ref-bob' })
  assert.deepEqual((await pointer(setByAlice, alice)).value, aliceReceipt, '后续修订不破坏原 opId 重放')
  assert.deepEqual((await pointer({ ...setByAlice, target: f.c.id }, alice)).value, { ok: false, code: 'OP_REUSED' })
  const sameOpIdOtherActor = { action: 'set', id: ref, target: f.a.id, expectedRev: 3, opId: 'set-ref' }
  const fromBob = (await pointer(sameOpIdOtherActor, bob)).value
  assert.deepEqual(fromBob, { ok: true, pointerId: created.pointerId, rev: 4, targetId: f.a.id, previousTarget: f.c.id, opId: 'set-ref' }, 'opId 历史按 actor 隔离')
  const history = (await pointer({ action: 'history', id: ref }, carol)).value
  assert.equal(history.ok, true)
  assert.deepEqual(history.items.map(({ rev, action, actorSessionId, targetId }) => [rev, action, actorSessionId, targetId]), [
    [4, 'set', 'scope-bob', f.a.id],
    [3, 'set', 'scope-bob', f.c.id],
    [2, 'set', 'scope-alice', f.b.id],
    [1, 'create', 'scope-bob', f.a.id],
  ])
  const closed = (await pointer({ action: 'close', id: ref, expectedRev: 4, opId: 'close-ref' }, alice)).value
  assert.deepEqual(closed, { ok: true, pointerId: created.pointerId, rev: 5, previousTarget: f.a.id, opId: 'close-ref' })
  assert.deepEqual((await pointer({ action: 'set', id: ref, target: f.b.id, expectedRev: 5, opId: 'after-close' }, bob)).value, { ok: false, code: 'CLOSED', currentRev: 5 })
  const liveAfterClose = await open({ id: ref }, carol)
  assert.equal(liveAfterClose.value.found, false)
  assert.equal(liveAfterClose.value.code, 'CLOSED')
  assert.equal(liveAfterClose.value.currentRev, 5)
  const pinned = (await open({ id: `${ref}@2` }, carol)).value
  assert.equal(pinned.found, true)
  assert.equal(pinned.id, f.b.id)
  assert.deepEqual(pinned.resolution, { pointerId: created.pointerId, rev: 2, mode: 'pinned', targetId: f.b.id })
  assert.deepEqual(await readFile(f.file), memoryBefore, '全局 Ref 读写不修改主记忆库')
  const cold = buildTools(new MemoryStore(f.file), new PointerStore(f.file))
  assert.equal((await cold.pointer({ action: 'inspect', id: ref }, carol)).value.code, 'CLOSED')
  assert.equal((await cold.open({ id: `${ref}@1` }, carol)).value.id, f.a.id)
})

test('同库不同会话可读写全局 Map：create/put/remove/close、键 CAS 冲突、历史与拒绝后无副作用', async (t) => {
  const f = await fixture(t, 'mnemos-scope-global-map-')
  const legacyGrants = [{ sessionId: 'scope-granted', id: 'ptr:global/scope-flow/map', key: 'ignored' }]
  const { pointer, open } = buildTools(f.store, f.pointers, { maintainers: ['scope-admin'], grants: legacyGrants })
  const mapRef = 'ptr:global/scope-flow/map'
  const memoryBefore = await readFile(f.file)
  const created = (await pointer({ action: 'create', id: mapRef, type: 'map', opId: 'create-map' }, bob)).value
  assert.equal(created.ok, true)
  assert.match(created.pointerId, UUID)
  assert.deepEqual(created, { ok: true, pointerId: created.pointerId, rev: 1, opId: 'create-map' })
  const putFirst = { action: 'put', id: mapRef, key: 'first', target: f.a.id, expectedKeyRev: 0, opId: 'put-first' }
  const first = (await pointer(putFirst, alice)).value
  assert.deepEqual(first, { ok: true, pointerId: created.pointerId, rev: 2, key: 'first', keyRev: 1, targetId: f.a.id, opId: 'put-first' })
  const second = (await pointer({ action: 'put', id: mapRef, key: 'second', target: f.b.id, expectedKeyRev: 0, opId: 'put-second' }, bob)).value
  assert.equal(second.ok, true)
  assert.equal(second.rev, 3)
  assert.equal(second.key, 'second')
  assert.equal(second.keyRev, 1)
  assert.deepEqual((await pointer({ ...putFirst, target: f.c.id, opId: 'stale-map-put' }, bob)).value, { ok: false, code: 'CONFLICT', currentRev: 3, currentKeyRev: 1 })
  const retarget = (await pointer({ action: 'put', id: mapRef, key: 'first', target: f.c.id, expectedKeyRev: 1, opId: 'retarget-first' }, bob)).value
  assert.deepEqual(retarget, { ok: true, pointerId: created.pointerId, rev: 4, key: 'first', keyRev: 2, targetId: f.c.id, previousTarget: f.a.id, opId: 'retarget-first' })
  const removed = (await pointer({ action: 'remove', id: mapRef, key: 'second', expectedKeyRev: 1, opId: 'remove-second' }, alice)).value
  assert.deepEqual(removed, { ok: true, pointerId: created.pointerId, rev: 5, key: 'second', keyRev: 2, previousTarget: f.b.id, opId: 'remove-second' })
  assert.deepEqual((await pointer({ action: 'inspect', id: mapRef, key: 'first' }, carol)).value, { ok: true, pointerId: created.pointerId, rev: 5, key: 'first', keyRev: 2, targetId: f.c.id })
  assert.deepEqual((await pointer({ action: 'inspect', id: mapRef, key: 'second' }, carol)).value, { ok: false, code: 'KEY_MISSING', currentRev: 5, currentKeyRev: 2 })
  const entry = (await open({ id: `${mapRef}#first` }, carol)).value
  assert.equal(entry.found, true)
  assert.equal(entry.id, f.c.id)
  assert.deepEqual(entry.resolution, { pointerId: created.pointerId, rev: 5, mode: 'live', targetId: f.c.id, key: 'first', keyRev: 2 })
  const history = (await pointer({ action: 'history', id: mapRef }, alice)).value
  assert.equal(history.ok, true)
  assert.deepEqual(history.items.map(({ rev, action, key, keyRev, actorSessionId }) => [rev, action, key, keyRev, actorSessionId]), [
    [5, 'remove', 'second', 2, 'scope-alice'],
    [4, 'put', 'first', 2, 'scope-bob'],
    [3, 'put', 'second', 1, 'scope-bob'],
    [2, 'put', 'first', 1, 'scope-alice'],
    [1, 'create', undefined, undefined, 'scope-bob'],
  ])
  const pinnedEntry = (await open({ id: `${mapRef}@3#first` }, carol)).value
  assert.equal(pinnedEntry.found, true)
  assert.equal(pinnedEntry.id, f.a.id)
  assert.deepEqual(pinnedEntry.resolution, { pointerId: created.pointerId, rev: 3, mode: 'pinned', targetId: f.a.id, key: 'first', keyRev: 1 })
  const closed = (await pointer({ action: 'close', id: mapRef, expectedRev: 5, opId: 'close-map' }, bob)).value
  assert.deepEqual(closed, { ok: true, pointerId: created.pointerId, rev: 6, opId: 'close-map' })
  assert.deepEqual((await pointer({ action: 'put', id: mapRef, key: 'later', target: f.a.id, expectedKeyRev: 0, opId: 'after-close-put' }, alice)).value, { ok: false, code: 'CLOSED', currentRev: 6 })
  const liveAfterClose = await open({ id: mapRef }, carol)
  assert.equal(liveAfterClose.value.found, false)
  assert.equal(liveAfterClose.value.code, 'CLOSED')
  const page = (await open({ id: `${mapRef}@4` }, carol)).value
  assert.equal(page.found, true)
  assert.equal(page.kind, 'collection')
  assert.equal(page.mode, 'pinned')
  assert.deepEqual(page.items.map(({ key, targetId }) => [key, targetId]), [['first', f.c.id], ['second', f.b.id]])
  assert.deepEqual(await readFile(f.file), memoryBefore, '全局 Map 读写不修改主记忆库')
})

test('同库普通会话可经 mnemos_remember 挂接全局 Ref/Map；冲突不落记忆、重放不重复写', async (t) => {
  const f = await fixture(t, 'mnemos-scope-attach-')
  const legacyGrants = [
    { sessionId: 'scope-granted', id: 'ptr:global/scope-flow/attach-ref', key: 'ignored' },
    { sessionId: 'scope-granted', id: 'ptr:global/scope-flow/attach-map', key: 'ignored' },
  ]
  const { pointer, open, remember } = buildTools(f.store, f.pointers, { maintainers: ['scope-admin'], grants: legacyGrants })
  const ref = 'ptr:global/scope-flow/attach-ref'
  const map = 'ptr:global/scope-flow/attach-map'
  assert.equal((await pointer({ action: 'create', id: map, type: 'map', opId: 'attach-map-create' }, alice)).value.ok, true)
  const initialCount = JSON.parse(await readFile(f.file, 'utf8')).length
  const record1 = { summary: '挂接创建摘要', content: '挂接创建合成正文。', tags: ['scope-attach'] }
  const attachCreate = { action: 'create', id: ref, type: 'ref', opId: 'attach-create', reason: '跨会话挂接' }
  assert.deepEqual((await remember({ ...record1, attach: attachCreate }, undefined)).value, { ok: false, code: 'UNAVAILABLE', attachmentPending: false })
  assert.deepEqual((await remember({ ...record1, attach: attachCreate, maintainer: true }, bob)).value, { ok: false, code: 'INVALID_ARGS', attachmentPending: false })
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).length, initialCount)
  const created = await remember({ ...record1, attach: attachCreate }, bob)
  assert.equal(created.value.ok, true)
  assert.equal(created.value.id, created.value.memoryId)
  assert.equal(created.value.attachmentPending, false)
  assert.equal(created.value.attachment.ok, true)
  assert.match(created.value.attachment.pointerId, UUID)
  assert.equal(created.value.attachment.rev, 1)
  assert.equal(created.value.attachment.targetId, created.value.memoryId)
  assert.equal(created.value.attachment.opId, 'attach-create')
  let disk = JSON.parse(await readFile(f.file, 'utf8'))
  assert.equal(disk.length, initialCount + 1)
  assert.equal(disk.find((record) => record.id === created.value.id).sessionId, 'scope-bob')
  const createdAgain = await remember({ ...record1, attach: attachCreate }, bob)
  assert.deepEqual(createdAgain.value, created.value, '挂接重放回执一致')
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).length, initialCount + 1, '挂接重放不重复落记忆')
  const record2 = { summary: '挂接改址摘要', content: '挂接改址合成正文。', tags: ['scope-attach'] }
  const changed = await remember({ ...record2, attach: { action: 'set', id: ref, expectedRev: 1, opId: 'attach-set', reason: '跨会话改址' } }, alice)
  assert.equal(changed.value.ok, true)
  assert.equal(changed.value.attachment.rev, 2)
  assert.equal(changed.value.attachment.previousTarget, created.value.id)
  assert.equal(changed.value.attachment.targetId, changed.value.memoryId)
  const liveRef = (await open({ id: ref }, bob)).value
  assert.equal(liveRef.found, true)
  assert.equal(liveRef.id, changed.value.id)
  assert.equal(liveRef.resolution.rev, 2)
  const pinnedRef = (await open({ id: `${ref}@1` }, alice)).value
  assert.equal(pinnedRef.found, true)
  assert.equal(pinnedRef.id, created.value.id)
  assert.equal(pinnedRef.resolution.mode, 'pinned')
  const beforeStaleRef = await snapshot(f.file)
  assert.deepEqual((await remember({ summary: '冲突不该写入', content: '此条不应落盘。', attach: { action: 'set', id: ref, expectedRev: 1, opId: 'attach-set-stale' } }, bob)).value, { ok: false, code: 'CONFLICT', attachmentPending: false })
  assert.deepEqual(await snapshot(f.file), beforeStaleRef, 'Ref 挂接冲突不写记忆与指针库')
  const record3 = { summary: '目录键挂接摘要', content: '目录键挂接合成正文。', tags: ['scope-attach'] }
  const firstPut = await remember({ ...record3, attach: { action: 'put', id: map, key: 'shared', expectedKeyRev: 0, opId: 'attach-put-1' } }, bob)
  assert.equal(firstPut.value.ok, true)
  assert.equal(firstPut.value.attachment.key, 'shared')
  assert.equal(firstPut.value.attachment.keyRev, 1)
  assert.equal(firstPut.value.attachment.rev, 2)
  assert.equal(firstPut.value.attachment.targetId, firstPut.value.memoryId)
  const record4 = { summary: '目录键改指摘要', content: '目录键改指合成正文。', tags: ['scope-attach'] }
  const secondPut = await remember({ ...record4, attach: { action: 'put', id: map, key: 'shared', expectedKeyRev: 1, opId: 'attach-put-2' } }, alice)
  assert.equal(secondPut.value.ok, true)
  assert.equal(secondPut.value.attachment.keyRev, 2)
  assert.equal(secondPut.value.attachment.previousTarget, firstPut.value.id)
  assert.equal(secondPut.value.attachment.targetId, secondPut.value.memoryId)
  const entry = (await open({ id: `${map}#shared` }, bob)).value
  assert.equal(entry.found, true)
  assert.equal(entry.id, secondPut.value.id)
  assert.equal(entry.resolution.key, 'shared')
  assert.equal(entry.resolution.keyRev, 2)
  const beforeStaleMap = await snapshot(f.file)
  assert.deepEqual((await remember({ summary: '目录冲突不该写入', content: '此条不应落盘。', attach: { action: 'put', id: map, key: 'shared', expectedKeyRev: 0, opId: 'attach-put-stale' } }, bob)).value, { ok: false, code: 'CONFLICT', attachmentPending: false })
  assert.deepEqual(await snapshot(f.file), beforeStaleMap, 'Map 挂接冲突不写记忆与指针库')
  const finalDisk = JSON.parse(await readFile(f.file, 'utf8'))
  assert.equal(finalDisk.length, initialCount + 4)
  assert.equal(finalDisk.find((record) => record.id === firstPut.value.id).sessionId, 'scope-bob')
  assert.equal(finalDisk.find((record) => record.id === secondPut.value.id).sessionId, 'scope-alice')
  const cold = buildTools(new MemoryStore(f.file), new PointerStore(f.file))
  assert.equal((await cold.open({ id: ref }, carol)).value.id, changed.value.id)
  assert.equal((await cold.open({ id: `${map}#shared` }, carol)).value.id, secondPut.value.id)
  const sessionRef = 'ptr:session/scope-flow/attach-shared'
  const sessionAttach = await remember({ summary: '会话挂接分享摘要', content: '会话挂接分享合成正文。', attach: { action: 'create', id: sessionRef, type: 'ref', opId: 'session-attach-create' } }, carol)
  assert.equal(sessionAttach.value.ok, true)
  assert.match(sessionAttach.value.attachment.pointerId, UUID)
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).length, initialCount + 5)
  const sessionShared = (await open({ id: `ptr:session-id/${sessionAttach.value.attachment.pointerId}` }, bob)).value
  assert.equal(sessionShared.found, true)
  assert.equal(sessionShared.id, sessionAttach.value.id)
  assert.equal((await open({ id: sessionRef }, carol)).value.id, sessionAttach.value.id)
  const coldShare = (await buildTools(new MemoryStore(f.file), new PointerStore(f.file)).open({ id: `ptr:session-id/${sessionAttach.value.attachment.pointerId}` }, bob)).value
  assert.equal(coldShare.found, true)
  assert.equal(coldShare.id, sessionAttach.value.id, '挂接新建的会话 Ref 也带分享标记并持久化')
})

test('新会话 Ref 可经 ptr:session-id/<pointerId> 供其他会话只读（@rev/inspect/history），短地址仍私有，分享地址写拒绝', async (t) => {
  const f = await fixture(t, 'mnemos-scope-share-ref-')
  const { pointer, open, remember } = buildTools(f.store, f.pointers)
  const short = 'ptr:session/scope-flow/share-ref'
  const created = (await pointer({ action: 'create', id: short, type: 'ref', target: f.a.id, opId: 'share-ref-create' }, alice)).value
  assert.equal(created.ok, true)
  assert.match(created.pointerId, UUID)
  const shared = `ptr:session-id/${created.pointerId}`
  const updated = (await pointer({ action: 'set', id: short, target: f.b.id, expectedRev: 1, opId: 'share-ref-set', reason: '换乙' }, alice)).value
  assert.deepEqual(updated, { ok: true, pointerId: created.pointerId, rev: 2, targetId: f.b.id, previousTarget: f.a.id, opId: 'share-ref-set' })
  assert.deepEqual((await open({ id: short }, carol)).value, { found: false, code: 'UNAVAILABLE' }, '未建同名短地址的他人读不到 alice 的私有指针')
  const bobOwn = (await pointer({ action: 'create', id: short, type: 'ref', target: f.a.id, opId: 'bob-own-create' }, bob)).value
  assert.equal(bobOwn.ok, true)
  assert.notEqual(bobOwn.pointerId, created.pointerId)
  const bobOwnRead = (await open({ id: short }, bob)).value
  assert.equal(bobOwnRead.found, true)
  assert.equal(bobOwnRead.id, f.a.id)
  assert.equal(bobOwnRead.resolution.pointerId, bobOwn.pointerId, '同名短地址仍是会话私有，只返回自己的指针')
  const live = (await open({ id: shared }, carol)).value
  assert.equal(live.found, true)
  assert.equal(live.id, f.b.id)
  assert.deepEqual(live.resolution, { pointerId: created.pointerId, rev: 2, mode: 'live', targetId: f.b.id })
  const pinned = (await open({ id: `${shared}@1` }, carol)).value
  assert.equal(pinned.found, true)
  assert.equal(pinned.id, f.a.id)
  assert.deepEqual(pinned.resolution, { pointerId: created.pointerId, rev: 1, mode: 'pinned', targetId: f.a.id })
  assert.deepEqual((await pointer({ action: 'inspect', id: shared }, bob)).value, { ok: true, pointerId: created.pointerId, rev: 2, targetId: f.b.id })
  const history = (await pointer({ action: 'history', id: shared }, carol)).value
  assert.equal(history.ok, true)
  assert.deepEqual(history.items.map(({ rev, action, actorSessionId }) => [rev, action, actorSessionId]), [[2, 'set', 'scope-alice'], [1, 'create', 'scope-alice']])
  const bobShared = (await open({ id: `ptr:session-id/${bobOwn.pointerId}` }, carol)).value
  assert.equal(bobShared.found, true)
  assert.equal(bobShared.id, f.a.id)
  assert.equal(bobShared.resolution.pointerId, bobOwn.pointerId, '同名短地址的两个会话各有独立 pointerId')
  const cold = buildTools(new MemoryStore(f.file), new PointerStore(f.file))
  const coldLive = (await cold.open({ id: shared }, carol)).value
  assert.equal(coldLive.found, true)
  assert.equal(coldLive.id, f.b.id)
  const beforeDenied = await snapshot(f.file)
  for (const [args, exec] of [
    [{ action: 'set', id: shared, target: f.c.id, expectedRev: 2, opId: 'share-ref-set-bob' }, bob],
    [{ action: 'close', id: shared, expectedRev: 2, opId: 'share-ref-close-bob' }, bob],
    [{ action: 'set', id: shared, target: f.c.id, expectedRev: 2, opId: 'share-ref-set-alice' }, alice],
    [{ action: 'create', id: shared, type: 'ref', target: f.c.id, opId: 'share-ref-create' }, bob],
  ]) assert.deepEqual((await pointer(args, exec)).value, { ok: false, code: 'UNAVAILABLE' }, `分享地址写必须拒绝：${args.action}`)
  const deniedAttach = await remember({ summary: '分享地址禁写', content: '此条不应落盘。', attach: { action: 'set', id: shared, expectedRev: 2, opId: 'share-attach-set' } }, bob)
  assert.equal(deniedAttach.value.ok, false)
  assert.equal(deniedAttach.value.code, 'UNAVAILABLE')
  assert.equal(deniedAttach.value.attachmentPending, false)
  assert.deepEqual(await snapshot(f.file), beforeDenied, '分享地址写拒绝无副作用')
  assert.deepEqual((await pointer({ action: 'set', id: short, target: f.c.id, expectedRev: 2, opId: 'carol-short-set' }, carol)).value, { ok: false, code: 'UNAVAILABLE' }, '未拥有该短地址的人仍不可写')
  const bobOwnSet = (await pointer({ action: 'set', id: short, target: f.b.id, expectedRev: 1, opId: 'bob-own-set' }, bob)).value
  assert.equal(bobOwnSet.ok, true)
  assert.equal(bobOwnSet.pointerId, bobOwn.pointerId)
  assert.equal(bobOwnSet.rev, 2, '同名短地址只写自己的指针')
  const ownerSet = (await pointer({ action: 'set', id: short, target: f.c.id, expectedRev: 2, opId: 'share-ref-set-2' }, alice)).value
  assert.equal(ownerSet.ok, true)
  assert.equal(ownerSet.rev, 3)
  const refreshed = (await open({ id: shared }, carol)).value
  assert.equal(refreshed.id, f.c.id)
  assert.equal(refreshed.resolution.rev, 3)
})

test('新会话 Map 可经 ptr:session-id/<pointerId> 只读（#key/@rev/list/history/inspect/open），分享地址任何写拒绝', async (t) => {
  const f = await fixture(t, 'mnemos-scope-share-map-')
  const { pointer, open, remember } = buildTools(f.store, f.pointers)
  const short = 'ptr:session/scope-flow/share-map'
  const created = (await pointer({ action: 'create', id: short, type: 'map', opId: 'share-map-create' }, alice)).value
  assert.equal(created.ok, true)
  assert.match(created.pointerId, UUID)
  const shared = `ptr:session-id/${created.pointerId}`
  assert.equal((await pointer({ action: 'put', id: short, key: 'one', target: f.a.id, expectedKeyRev: 0, opId: 'share-map-put1' }, alice)).value.rev, 2)
  assert.equal((await pointer({ action: 'put', id: short, key: 'two', target: f.b.id, expectedKeyRev: 0, opId: 'share-map-put2' }, alice)).value.rev, 3)
  const retarget = (await pointer({ action: 'put', id: short, key: 'one', target: f.c.id, expectedKeyRev: 1, opId: 'share-map-put3' }, alice)).value
  assert.equal(retarget.rev, 4)
  assert.equal(retarget.keyRev, 2)
  assert.equal(retarget.previousTarget, f.a.id)
  assert.deepEqual((await pointer({ action: 'inspect', id: shared }, bob)).value, { ok: true, pointerId: created.pointerId, rev: 4, type: 'map' })
  const keyInspect = (await pointer({ action: 'inspect', id: shared, key: 'one' }, carol)).value
  assert.equal(keyInspect.ok, true)
  assert.equal(keyInspect.pointerId, created.pointerId)
  assert.equal(keyInspect.rev, 4)
  assert.equal(keyInspect.key, 'one')
  assert.equal(keyInspect.keyRev, 2)
  assert.equal(keyInspect.targetId, f.c.id)
  const one = (await open({ id: `${shared}#one` }, bob)).value
  assert.equal(one.found, true)
  assert.equal(one.id, f.c.id)
  assert.deepEqual(one.resolution, { pointerId: created.pointerId, rev: 4, mode: 'live', targetId: f.c.id, key: 'one', keyRev: 2 })
  const oldOne = (await open({ id: `${shared}@2#one` }, carol)).value
  assert.equal(oldOne.found, true)
  assert.equal(oldOne.id, f.a.id)
  assert.deepEqual(oldOne.resolution, { pointerId: created.pointerId, rev: 2, mode: 'pinned', targetId: f.a.id, key: 'one', keyRev: 1 })
  const page = (await open({ id: shared }, bob)).value
  assert.equal(page.found, true)
  assert.equal(page.kind, 'collection')
  assert.equal(page.pointerId, created.pointerId)
  assert.equal(page.rev, 4)
  assert.equal(page.mode, 'live')
  assert.deepEqual(page.items.map(({ key, targetId }) => [key, targetId]), [['one', f.c.id], ['two', f.b.id]])
  const firstPage = (await pointer({ action: 'list', id: shared, limit: 1 }, carol)).value
  assert.equal(firstPage.ok, true)
  assert.equal(firstPage.kind, 'collection')
  assert.equal(firstPage.items.length, 1)
  assert.equal(firstPage.items[0].key, 'one')
  assert.equal(firstPage.hasMore, true)
  const secondPage = (await pointer({ action: 'list', id: shared, limit: 1, cursor: firstPage.nextCursor }, carol)).value
  assert.equal(secondPage.ok, true)
  assert.equal(secondPage.items[0].key, 'two')
  assert.equal(secondPage.hasMore, false)
  const pinnedList = (await pointer({ action: 'list', id: `${shared}@2` }, bob)).value
  assert.equal(pinnedList.ok, true)
  assert.equal(pinnedList.mode, 'pinned')
  assert.equal(pinnedList.rev, 2)
  assert.deepEqual(pinnedList.items.map(({ key, targetId }) => [key, targetId]), [['one', f.a.id]])
  const history = (await pointer({ action: 'history', id: shared }, bob)).value
  assert.equal(history.ok, true)
  assert.equal(history.rev, 4)
  assert.deepEqual(history.items.map(({ rev, action, key, keyRev }) => [rev, action, key, keyRev]), [
    [4, 'put', 'one', 2], [3, 'put', 'two', 1], [2, 'put', 'one', 1], [1, 'create', undefined, undefined],
  ])
  const cold = buildTools(new MemoryStore(f.file), new PointerStore(f.file))
  assert.equal((await cold.open({ id: `${shared}#one` }, carol)).value.id, f.c.id)
  const beforeDenied = await snapshot(f.file)
  for (const [args, exec] of [
    [{ action: 'put', id: shared, key: 'three', target: f.c.id, expectedKeyRev: 0, opId: 'share-map-put-denied' }, bob],
    [{ action: 'remove', id: shared, key: 'two', expectedKeyRev: 1, opId: 'share-map-remove-denied' }, bob],
    [{ action: 'close', id: shared, expectedRev: 4, opId: 'share-map-close-denied' }, alice],
    [{ action: 'create', id: shared, type: 'map', opId: 'share-map-create-denied' }, bob],
    [{ action: 'set', id: shared, target: f.a.id, expectedRev: 4, opId: 'share-map-set-denied' }, bob],
  ]) assert.deepEqual((await pointer(args, exec)).value, { ok: false, code: 'UNAVAILABLE' }, `分享地址写必须拒绝：${args.action}`)
  const deniedAttach = await remember({ summary: '目录分享禁写', content: '此条不应落盘。', attach: { action: 'put', id: shared, key: 'one', expectedKeyRev: 2, opId: 'share-map-attach' } }, bob)
  assert.equal(deniedAttach.value.ok, false)
  assert.equal(deniedAttach.value.code, 'UNAVAILABLE')
  assert.equal(deniedAttach.value.attachmentPending, false)
  assert.deepEqual(await snapshot(f.file), beforeDenied, 'Map 分享地址写拒绝无副作用')
  assert.deepEqual((await pointer({ action: 'put', id: short, key: 'x', target: f.a.id, expectedKeyRev: 0, opId: 'bob-short-put' }, bob)).value, { ok: false, code: 'UNAVAILABLE' }, '他人仍不可写短地址')
  const ownerPut = (await pointer({ action: 'put', id: short, key: 'three', target: f.a.id, expectedKeyRev: 0, opId: 'share-map-put4' }, alice)).value
  assert.equal(ownerPut.ok, true)
  assert.equal(ownerPut.rev, 5)
  const refreshed = (await open({ id: `${shared}#three` }, carol)).value
  assert.equal(refreshed.found, true)
  assert.equal(refreshed.id, f.a.id)
})

test('旧版 Ref-only 库：旧会话短地址仍可读、旧私有分享地址不公开，旧全局可写，新指针可分享且同名不串', async (t) => {
  const f = await fixture(t, 'mnemos-scope-legacy-ref-')
  const LegacyStore = await legacyPointerStore()
  if (!LegacyStore) return t.skip(legacyMissing)
  const legacy = new LegacyStore(f.file)
  const legacyOwner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const legacyShort = 'ptr:session/legacy/shared-name'
  const legacyGlobal = 'ptr:global/legacy/current'
  const oldRef = await legacy.manage({ action: 'create', id: legacyShort, type: 'ref', target: f.a.id, opId: 'legacy-ref-create' }, { sessionId: legacyOwner, maintainer: false }, f.lookup)
  assert.equal(oldRef.ok, true)
  const oldGlobal = await legacy.manage({ action: 'create', id: legacyGlobal, type: 'ref', target: f.a.id, opId: 'legacy-global-create' }, { sessionId: legacyOwner, maintainer: true }, f.lookup)
  assert.equal(oldGlobal.ok, true)
  assert.equal(await sidecarUserVersion(f.file), 1, '夹具必须是旧版 v1 Ref-only 库')
  const { pointer, open } = buildTools(f.store, f.pointers)
  const oldShare = `ptr:session-id/${oldRef.pointerId}`
  const ownerRead = (await open({ id: legacyShort }, caller(legacyOwner))).value
  assert.equal(ownerRead.found, true)
  assert.equal(ownerRead.id, f.a.id)
  assert.equal(ownerRead.resolution.pointerId, oldRef.pointerId)
  assert.deepEqual((await open({ id: legacyShort }, bob)).value, { found: false, code: 'UNAVAILABLE' }, '旧私有短地址对他人仍不可见')
  for (const exec of [bob, carol]) {
    assertOpenDenied(await open({ id: oldShare }, exec), [f.a.id, f.a.summary, f.a.detail])
    assertOpenDenied(await open({ id: `${oldShare}@1` }, exec), [f.a.id, f.a.summary, f.a.detail])
  }
  assertOpenDenied(await open({ id: oldShare }, caller(legacyOwner)), [f.a.id, f.a.summary, f.a.detail])
  for (const action of [{ action: 'inspect', id: oldShare }, { action: 'history', id: oldShare }]) {
    assert.equal((await pointer(action, bob)).value.ok, false)
  }
  assert.deepEqual((await pointer({ action: 'set', id: oldShare, target: f.b.id, expectedRev: 1, opId: 'legacy-share-write' }, bob)).value, { ok: false, code: 'UNAVAILABLE' })
  const oldGlobalSet = (await pointer({ action: 'set', id: legacyGlobal, target: f.b.id, expectedRev: 1, opId: 'legacy-global-set' }, bob)).value
  assert.deepEqual(oldGlobalSet, { ok: true, pointerId: oldGlobal.pointerId, rev: 2, targetId: f.b.id, previousTarget: f.a.id, opId: 'legacy-global-set' }, '旧全局指针对同库普通会话默认可写')
  const modernShort = (await pointer({ action: 'create', id: legacyShort, type: 'ref', target: f.b.id, opId: 'modern-ref-create' }, bob)).value
  assert.equal(modernShort.ok, true)
  assert.match(modernShort.pointerId, UUID)
  assert.notEqual(modernShort.pointerId, oldRef.pointerId)
  const modernShare = `ptr:session-id/${modernShort.pointerId}`
  const sharedRead = (await open({ id: modernShare }, carol)).value
  assert.equal(sharedRead.found, true)
  assert.equal(sharedRead.id, f.b.id)
  assert.deepEqual(sharedRead.resolution, { pointerId: modernShort.pointerId, rev: 1, mode: 'live', targetId: f.b.id })
  assertOpenDenied(await open({ id: oldShare }, carol), [f.a.id, f.a.summary, f.a.detail])
  const ownerStill = (await open({ id: legacyShort }, caller(legacyOwner))).value
  assert.equal(ownerStill.found, true)
  assert.equal(ownerStill.id, f.a.id)
  assert.equal(ownerStill.resolution.pointerId, oldRef.pointerId)
})

test('旧版 Map 库：旧目录 owner 短地址可读、分享地址不公开，旧库中新会话 Map 可分享且同名不串', async (t) => {
  const f = await fixture(t, 'mnemos-scope-legacy-map-')
  const LegacyStore = await legacyPointerStore()
  if (!LegacyStore) return t.skip(legacyMissing)
  const legacy = new LegacyStore(f.file)
  const legacyOwner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const legacyShort = 'ptr:session/legacy/map'
  const oldMap = await legacy.manage({ action: 'create', id: legacyShort, type: 'map', opId: 'legacy-map-create' }, { sessionId: legacyOwner, maintainer: false }, f.lookup)
  assert.equal(oldMap.ok, true)
  const oldPut = await legacy.manage({ action: 'put', id: legacyShort, key: 'secret', target: f.a.id, expectedKeyRev: 0, opId: 'legacy-map-put' }, { sessionId: legacyOwner, maintainer: false }, f.lookup)
  assert.equal(oldPut.ok, true)
  assert.equal(await sidecarUserVersion(f.file), 2, '夹具必须是旧版 v2 Map 库')
  const { pointer, open } = buildTools(f.store, f.pointers)
  const oldShare = `ptr:session-id/${oldMap.pointerId}`
  const ownerPage = (await open({ id: legacyShort }, caller(legacyOwner))).value
  assert.equal(ownerPage.found, true)
  assert.equal(ownerPage.kind, 'collection')
  assert.equal(ownerPage.pointerId, oldMap.pointerId)
  const ownerKey = (await open({ id: `${legacyShort}#secret` }, caller(legacyOwner))).value
  assert.equal(ownerKey.found, true)
  assert.equal(ownerKey.id, f.a.id)
  assert.equal((await open({ id: legacyShort }, bob)).value.found, false, '旧私有目录短地址对他人不可见')
  assert.equal((await open({ id: `${legacyShort}#secret` }, bob)).value.found, false)
  for (const id of [oldShare, `${oldShare}#secret`, `${oldShare}@2`, `${oldShare}@2#secret`]) {
    assertOpenDenied(await open({ id }, carol), [f.a.id, f.a.summary, f.a.detail])
  }
  for (const action of ['inspect', 'list', 'history']) {
    assert.equal((await pointer({ action, id: oldShare }, bob)).value.ok, false, `旧目录分享地址不可 ${action}`)
  }
  for (const args of [
    { action: 'put', id: oldShare, key: 'leak', target: f.b.id, expectedKeyRev: 0, opId: 'legacy-map-share-put' },
    { action: 'remove', id: oldShare, key: 'secret', expectedKeyRev: 1, opId: 'legacy-map-share-remove' },
    { action: 'close', id: oldShare, expectedRev: 2, opId: 'legacy-map-share-close' },
    { action: 'create', id: oldShare, type: 'map', opId: 'legacy-map-share-create' },
  ]) assert.deepEqual((await pointer(args, bob)).value, { ok: false, code: 'UNAVAILABLE' }, `旧目录分享地址写必须拒绝：${args.action}`)
  const modernMap = (await pointer({ action: 'create', id: legacyShort, type: 'map', opId: 'modern-map-create' }, bob)).value
  assert.equal(modernMap.ok, true)
  assert.match(modernMap.pointerId, UUID)
  assert.notEqual(modernMap.pointerId, oldMap.pointerId)
  const modernShare = `ptr:session-id/${modernMap.pointerId}`
  const modernPut = (await pointer({ action: 'put', id: legacyShort, key: 'open', target: f.b.id, expectedKeyRev: 0, opId: 'modern-map-put' }, bob)).value
  assert.equal(modernPut.ok, true)
  assert.equal(modernPut.rev, 2)
  const modernKey = (await open({ id: `${modernShare}#open` }, carol)).value
  assert.equal(modernKey.found, true)
  assert.equal(modernKey.id, f.b.id)
  assert.equal(modernKey.resolution.pointerId, modernMap.pointerId)
  const modernPage = (await open({ id: modernShare }, carol)).value
  assert.equal(modernPage.found, true)
  assert.equal(modernPage.kind, 'collection')
  assert.equal(modernPage.pointerId, modernMap.pointerId)
  assert.deepEqual(modernPage.items.map(({ key, targetId }) => [key, targetId]), [['open', f.b.id]])
  assertOpenDenied(await open({ id: `${oldShare}#secret` }, carol), [f.a.id, f.a.summary, f.a.detail])
  const ownerStill = (await open({ id: `${legacyShort}#secret` }, caller(legacyOwner))).value
  assert.equal(ownerStill.found, true)
  assert.equal(ownerStill.id, f.a.id)
})

test('upgrading between memory save and session Ref publication keeps the old operation private', async t => {
  if (!await legacyPointerStore()) return t.skip(legacyMissing)
  const old = await import(new URL('./attachment.js', LEGACY_URL))
  const { MemoryStore: OldStore } = await import(new URL('./store.js', LEGACY_URL))
  const { AttachmentStore } = await import('../src/attachment.js')
  const { file } = await fixture(t, 'mnemos-scope-resume-')
  const actor = {sessionId:'existing-writer', maintainer:false}
  const request = {summary:'private during upgrade',content:'old synthetic data',
    attach:{action:'create',type:'ref',id:'ptr:session/recovery',opId:'recover-session'}}
  class StopBeforeCommit extends LegacyPointerStore {
    async attach(...args) {
      if (args[3] === 'commit') return {ok:false,code:'BUSY'}
      return super.attach(...args)
    }
  }
  const partial = await new old.AttachmentStore(new OldStore(file), new StopBeforeCommit(file)).remember(request,actor)
  assert.equal(partial.code,'BUSY')
  assert.equal(partial.memorySaved,true)
  assert.equal(partial.attachmentPending,true)
  const replay = () => new AttachmentStore(new MemoryStore(file)).remember(request,actor)
  const saved = await replay()
  assert.equal(saved.ok,true,JSON.stringify(saved))
  assert.equal(saved.id,partial.memoryId)
  const pointers = new PointerStore(file)
  const lookup = (await new MemoryStore(file).readPointerView()).lookup
  assert.equal((await pointers.resolve(request.attach.id,actor,lookup)).targetId,saved.id)
  const alias = 'ptr:session-id/'+saved.attachment.pointerId
  assert.equal((await pointers.resolve(alias,{sessionId:'reader',maintainer:false},lookup)).code,'UNAVAILABLE')
  assert.deepEqual(await replay(),saved)
  const fresh = await new AttachmentStore(new MemoryStore(file)).remember({...request,attach:{...request.attach,id:'ptr:session/fresh',opId:'fresh'}},actor)
  assert.equal(fresh.ok,true)
  assert.equal((await pointers.resolve(alias,actor,lookup)).code,'UNAVAILABLE')
})
