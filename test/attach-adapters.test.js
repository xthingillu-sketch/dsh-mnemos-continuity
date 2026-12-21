import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryStore } from '../src/store.js'
import * as pointers from '../src/pointer-store.js'
import * as logs from '../src/task-log.js'
import { taskLogFileFor, taskLogMainLockFile } from '../src/task-log-db.js'
import { acquireLock, releaseLock } from '../src/store-lock.js'

const actor = Object.freeze({ sessionId: 'owner', maintainer: true })
const denied = Object.freeze({ sessionId: actor.sessionId, maintainer: false })
const err = code => ({ ok: false, code })

async function fixture(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'mnemos-attach-adapters-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const memory = join(dir, 'memory # 测试.json')
  const pointersStore = new pointers.PointerStore(memory, { busyMs: 100 })
  const records = new Map()
  const view = { records, lookup: id => records.get(id), check: () => {} }
  const add = (id = randomUUID()) => { records.set(id, { id, source: 'internal' }); return id }
  return { dir, memory, pointersStore, view, add }
}

test('Ref probe creates no file and does not look up an unsaved UUID; commit and plain API share one receipt', async t => {
  const { dir, memory, pointersStore, view, add } = await fixture(t)
  const id = 'ptr:global/za\u0301pis'
  const target = randomUUID()
  const req = { action: 'create', id, type: 'ref', target, opId: 'one' }
  // 全局入口只认有效 sessionId；旧 maintainer 布尔不再赋权也不再限制。
  assert.deepEqual(pointers.validateAttachmentAccess(req, denied, view), { ok: true })
  assert.deepEqual(pointers.validateAttachmentAccess(req, actor, view), { ok: true })
  assert.deepEqual(pointers.validateAttachmentAccess(req, { sessionId: '', maintainer: false }, view), err('UNAVAILABLE'))
  assert.deepEqual(await pointersStore.attach(req, actor, view, 'probe'), { ok: true, pointerId: null })
  assert.deepEqual(await pointersStore.attach(req, actor, view, 'probe', randomUUID()), err('CONFLICT'))
  assert.deepEqual(await fs.readdir(dir), [])
  assert.deepEqual(await pointersStore.attach(req, actor, view, 'commit', null), err('TARGET_MISSING'))
  assert.deepEqual(await fs.readdir(dir), [])
  add(target)
  const first = await pointersStore.attach(req, actor, view, 'commit', null)
  assert.deepEqual(first, { ok: true, rev: 1, pointerId: first.pointerId, opId: 'one', targetId: target })
  assert.equal(typeof first.pointerId, 'string')
  const file = pointers.pointerFileFor(memory)
  const close = await pointersStore.manage({ action: 'close', id: id.normalize('NFC'), expectedRev: 1, opId: 'close' }, actor, view.lookup)
  assert.equal(close.rev, 2)
  const before = await fs.readFile(file)
  const cold = new pointers.PointerStore(memory)
  assert.deepEqual(await cold.attach({ ...req, id: id.normalize('NFC') }, actor, view, 'probe', null),
    { ok: true, pointerId: first.pointerId, replay: first })
  assert.deepEqual(await cold.attach(req, actor, view, 'commit', null), first)
  assert.deepEqual(await cold.manage(req, actor, view.lookup), first)
  assert.deepEqual(await cold.attach({ ...req, target: randomUUID() }, actor, view, 'probe', null), err('OP_REUSED'))
  assert.deepEqual(await cold.attach(req, denied, view, 'probe', null),
    { ok: true, pointerId: first.pointerId, replay: first }, '同会话非维护者仍可重放原回执')
  assert.deepEqual(await cold.attach(req, actor, view, 'probe', randomUUID()), err('CONFLICT'))
  assert.deepEqual(await fs.readFile(file), before)
  view.records.delete(target)
  assert.deepEqual(await cold.attach(req, actor, view, 'commit', null), err('TARGET_MISSING'))
})

test('Ref set pins the object and revision; losing the view in the transaction does not publish', async t => {
  const { dir, memory, pointersStore, view, add } = await fixture(t)
  const id = 'ptr:session/window'
  const create = { action: 'create', id, type: 'ref', target: add(), opId: 'create' }
  const original = await pointersStore.manage(create, denied, view.lookup)
  const set = { action: 'set', id, expectedRev: 1, opId: 'set', target: randomUUID() }
  assert.deepEqual(await pointersStore.attach(set, denied, view, 'probe'), { ok: true, pointerId: original.pointerId })
  assert.equal((await pointersStore.attach(set, denied, view, 'probe', randomUUID())).code, 'CONFLICT')
  const file = pointers.pointerFileFor(memory)
  const before = await fs.readFile(file)
  add(set.target)
  const fenced = { ...view, lookup: () => { throw Object.assign(new Error('lost view'), { code: 'STORE_UNAVAILABLE' }) } }
  assert.deepEqual(await pointersStore.attach(set, denied, fenced, 'commit', original.pointerId), err('STORE_UNAVAILABLE'))
  let readTarget = false
  const lateFence = { ...view, lookup: id => { readTarget = true; return view.lookup(id) },
    check: () => { if (readTarget) throw new Error('lost view after the write began') } }
  assert.deepEqual(await pointersStore.attach(set, denied, lateFence, 'commit', original.pointerId), err('STORE_UNAVAILABLE'))
  assert.equal(readTarget, true)
  assert.deepEqual(await fs.readFile(file), before)
  assert.deepEqual(await fs.readdir(dir), [file.slice(dir.length + 1)])
  const intervening = await pointersStore.manage({ ...set, target: add(), opId: 'plain-set' }, denied, view.lookup)
  assert.equal(intervening.rev, 2)
  assert.equal((await pointersStore.attach(set, denied, view, 'commit', original.pointerId)).code, 'CONFLICT')
  const next = { ...set, expectedRev: 2 }
  const saved = await pointersStore.attach(next, denied, view, 'commit', original.pointerId)
  assert.equal(saved.rev, 3)
  assert.deepEqual(await pointersStore.manage(next, denied, view.lookup), saved)
})

test('Map put lets any same-library session write a normalized global key, keeps key CAS, including after name reuse', async t => {
  const { memory, pointersStore, view, add } = await fixture(t)
  const id = 'ptr:global/map'
  const key = 'ã'
  const editor = { ...denied, keyGrants: [{ id, key }] }
  const remote = Object.freeze({ sessionId: 'remote-writer', maintainer: false })
  const create = { action: 'create', type: 'map', id, opId: 'create' }
  const start = await pointersStore.manage(create, actor, view.lookup)
  const put = { action: 'put', id, key: 'a\u0303', target: randomUUID(), expectedKeyRev: 0, opId: 'unrestricted' }
  assert.deepEqual(pointers.validateAttachmentAccess(put, editor, view), { ok: true })
  assert.deepEqual(pointers.validateAttachmentAccess({ ...put, key: 'else' }, denied, view), { ok: true },
    '无 keyGrants 的同库会话也能写全局 Map 的任意键')
  assert.deepEqual(pointers.validateAttachmentAccess(put, { sessionId: '', maintainer: false, keyGrants: [{ id, key }] }, view), err('UNAVAILABLE'),
    '旧授权字段不能补上会话身份')
  assert.deepEqual(await pointersStore.attach(put, editor, view, 'probe'), { ok: true, pointerId: start.pointerId })
  const file = pointers.pointerFileFor(memory)
  const baseline = await fs.readFile(file)
  assert.deepEqual(await pointersStore.attach(put, editor, view, 'commit', start.pointerId), err('TARGET_MISSING'))
  assert.deepEqual(await fs.readFile(file), baseline)
  assert.equal((await pointersStore.manage({ ...put, target: add(), key: 'else', opId: 'other-key' }, actor, view.lookup)).rev, 2)
  add(put.target)
  const saved = await pointersStore.attach(put, editor, view, 'commit', start.pointerId)
  assert.deepEqual(saved, { ok: true, opId: put.opId, pointerId: start.pointerId, targetId: put.target, rev: 3, key, keyRev: 1 })
  assert.deepEqual(await pointersStore.attach(put, denied, view, 'probe', start.pointerId),
    { ok: true, pointerId: start.pointerId, replay: saved }, '去掉 keyGrants 不改变原号原参的成员重放')
  assert.deepEqual(await pointersStore.manage(put, editor, view.lookup), saved)
  assert.deepEqual(await pointersStore.attach({ ...put, expectedKeyRev: 1 }, editor, view, 'probe'), err('OP_REUSED'))
  assert.deepEqual(await pointersStore.attach({ ...put, opId: 'lost-key-cas' }, editor, view, 'probe', start.pointerId),
    { ok: false, code: 'CONFLICT', currentRev: 3, currentKeyRev: 1 })
  await fs.unlink(file)
  const replacement = await pointersStore.manage(create, actor, view.lookup)
  assert.notEqual(replacement.pointerId, start.pointerId)
  assert.deepEqual(await pointersStore.attach(put, editor, view, 'commit', start.pointerId), err('CONFLICT'))
  assert.deepEqual(await pointersStore.attach(put, editor, view, 'probe'), { ok: true, pointerId: replacement.pointerId })
  // 另一个会话不需要任何名单/键授权，也能在同一全局 Map 上写自己的键。
  const remotePut = { action: 'put', id, key: 'remote', target: add(), expectedKeyRev: 0, opId: 'remote-put' }
  assert.deepEqual(await pointersStore.attach(remotePut, remote, view, 'probe'), { ok: true, pointerId: replacement.pointerId })
  const remoteSaved = await pointersStore.attach(remotePut, remote, view, 'commit', replacement.pointerId)
  assert.deepEqual(remoteSaved, { ok: true, opId: 'remote-put', pointerId: replacement.pointerId, targetId: remotePut.target, rev: 2, key: 'remote', keyRev: 1 })
  assert.deepEqual(await pointersStore.manage({ action: 'inspect', id, key: 'remote' }, actor, view.lookup),
    { ok: true, pointerId: replacement.pointerId, rev: 2, key: 'remote', keyRev: 1, targetId: remotePut.target })
})

test('discussion append is read-only in probe, never reacquires the main lock, and replays across close', async t => {
  const { memory } = await fixture(t)
  const store = new MemoryStore(memory)
  const log = new logs.TaskLogStore(store)
  const { taskId } = await store.openTask({ goal: 'synthetic adapter discussion', sessionId: actor.sessionId,
    assignments: [{ id: 'verify', task: 'verification' }] })
  const id = `ptr:task/${taskId}/discussion`
  const worker = { sessionId: 'worker', maintainer: false }
  assert.equal((await store.updateTask({ taskId, assign: 'verify', sessionId: actor.sessionId, status: 'pending', workerSessionId: worker.sessionId })).ok, true)
  const file = taskLogFileFor(memory)
  const target = randomUUID()
  const req = { action: 'append', id, opId: 'attach', target }
  const lockFile = taskLogMainLockFile(memory)
  async function locked(fn) {
    const lock = await acquireLock(lockFile, { retries: 0 })
    assert.equal(lock.ok, true)
    try { return await fn(await store._readPointerView()) } finally { await releaseLock(lockFile, lock) }
  }
  assert.deepEqual(await locked(view => logs.attachTaskLog(store, req, worker, view, 'probe')), err('UNAVAILABLE'))
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  const created = await log.manage({ action: 'create', type: 'log', id, opId: 'create' }, actor.sessionId)
  assert.equal(created.ok, true)
  const before = await fs.readFile(file)
  await locked(async view => {
    assert.deepEqual(logs.validateLogAttachmentAccess(req, worker, view), { ok: true })
    assert.deepEqual(logs.validateLogAttachmentAccess(req, { ...actor, sessionId: 'outsider' }, view), err('UNAVAILABLE'))
    assert.deepEqual(await logs.attachTaskLog(store, req, worker, view, 'probe'), { ok: true, pointerId: created.pointerId })
    assert.deepEqual(await logs.attachTaskLog(store, { ...req, replyTo: 1 }, worker, view, 'probe'), err('INVALID_REPLY'))
    assert.deepEqual(await logs.attachTaskLog(store, req, worker, view, 'commit', created.pointerId), err('TARGET_MISSING'))
    assert.deepEqual(await logs.attachTaskLog(store, req, worker, view, 'probe', randomUUID()), err('CONFLICT'))
  })
  assert.deepEqual(await fs.readFile(file), before)
  const make = async sessionId => (await store.remember({ summary: 'discussion target', content: 'synthetic body',
    sessionId, taskId, tags: [`task:${taskId}`] })).id
  const root = await log.manage({ ...req, opId: 'root', target: await make(actor.sessionId) }, actor.sessionId)
  assert.equal(root.seq, 1)
  const reply = { ...req, target: await make(worker.sessionId), replyTo: root.seq }
  const saved = await locked(view => logs.attachTaskLog(store, reply, worker, view, 'commit', created.pointerId))
  assert.deepEqual(saved, { ok: true, rev: 3, seq: 2, pointerId: created.pointerId, opId: reply.opId, targetId: reply.target, replyTo: 1 })
  assert.deepEqual(await log.manage(reply, worker.sessionId), saved)
  assert.equal((await log.manage({ action: 'close', id, expectedRev: 3, opId: 'seal' }, actor.sessionId)).closed, true)
  await locked(async view => {
    assert.deepEqual(await logs.attachTaskLog(store, reply, worker, view, 'probe', created.pointerId),
      { ok: true, pointerId: created.pointerId, replay: saved })
    assert.deepEqual(await logs.attachTaskLog(store, { ...reply, replyTo: 2 }, worker, view, 'probe'), err('OP_REUSED'))
    assert.deepEqual(await logs.attachTaskLog(store, { ...reply, opId: 'new-op' }, worker, view, 'probe'), err('CLOSED'))
  })
  assert.equal((await store.updateTask({ taskId, assign: 'verify', sessionId: actor.sessionId, status: 'blocked' })).ok, true)
  assert.deepEqual(await locked(view => logs.attachTaskLog(store, reply, worker, view, 'probe')), err('UNAVAILABLE'))
  await fs.unlink(file)
  const replacement = await log.manage({ action: 'create', type: 'log', id, opId: 'replacement' }, actor.sessionId)
  assert.notEqual(replacement.pointerId, created.pointerId)
  assert.deepEqual(await locked(view => logs.attachTaskLog(store, { ...req, target: root.targetId }, actor, view, 'commit', created.pointerId)),
    err('CONFLICT'))
  assert.equal((await log.manage({ action: 'inspect', id }, actor.sessionId)).throughSeq, 0)
})

test('attachment rejects malformed inputs before creating an adapter store', async t => {
  const { dir, pointersStore, view } = await fixture(t)
  const req = { action: 'create', type: 'ref', id: 'ptr:global/a', target: randomUUID(), opId: 'op' }
  for (const bad of [null, [], { ...req, unknown: undefined }, { ...req, id: 'ptr:global/a@1' }, { ...req, id: 'ptr:global/a#key' },
    { ...req, type: 'map' }, { ...req, action: 'close', expectedRev: 1 }, { ...req, sessionId: actor.sessionId },
    { ...req, id: 'ptr:session-id/' + randomUUID() }]) {
    assert.equal(pointers.validateAttachmentAccess(bad, actor, view).ok, false)
    assert.equal((await pointersStore.attach(bad, actor, view, 'probe')).ok, false)
  }
  for (const badMode of [null, undefined, 'invalid']) assert.deepEqual(await pointersStore.attach(req, actor, view, badMode), err('INVALID_ARGS'))
  assert.deepEqual(await fs.readdir(dir), [])
})
