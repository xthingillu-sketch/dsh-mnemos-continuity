import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { MemoryStore } from '../src/store.js'
import { TaskLogStore, sealTaskLogs } from '../src/task-log.js'
import { taskLogFileFor } from '../src/task-log-db.js'
import { acquireLock, releaseLock } from '../src/store-lock.js'

const owner = 'owner', worker = 'worker', reviewer = 'reviewer', outsider = 'outsider'
const err = code => ({ ok: false, code })
const absent = async path => assert.rejects(fs.stat(path), { code: 'ENOENT' })
const bytes = file => fs.readFile(file)

async function setup(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'mnemos-log-store-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const memory = join(dir, 'memory # 测试.json')
  const store = new MemoryStore(memory)
  const graph = await store.openTask({ goal: '讨论事务', sessionId: owner, assignments: [{ id: 'w', task: '验证' }, { id: 'r', task: '评审' }],
    reviewGates: [{ id: 'g', stage: 'final', criteria: '复核' }] })
  assert.equal(graph.ok, true)
  const { taskId, graphId } = graph
  for (const [assign, workerSessionId] of [['w', worker], ['r', reviewer]]) {
    assert.equal((await store.updateTask({ taskId, assign, sessionId: owner, status: 'pending', workerSessionId })).ok, true)
  }
  assert.equal((await store.taskGate({ taskId, action: 'assign-reviewer', sessionId: owner, reviewerSessionId: reviewer })).ok, true)
  const id = `ptr:task/${taskId}/discussion`
  const log = new TaskLogStore(store)
  const file = taskLogFileFor(memory)
  const create = (opId = 'create') => ({ action: 'create', id, type: 'log', opId })
  const add = (opId, target, replyTo) => ({ action: 'append', id, target, opId, ...(replyTo === undefined ? {} : { replyTo }) })
  const close = (opId, expectedRev) => ({ action: 'close', id, expectedRev, opId })
  const remember = (sessionId, fields = {}) => store.remember({ sessionId, taskId, tags: [`task:${taskId}`],
    summary: 'title-not-in-log-db', content: 'body-not-in-log-db', ...fields })
  return { dir, memory, store, taskId, graphId, id, log, file, create, add, close, remember }
}

test('creation, append, replies and permanent explicit close replay their durable receipts', async t => {
  const { log, file, memory, id, create, add, close, remember } = await setup(t)
  for (const actor of [worker, reviewer, outsider, { sessionId: owner }]) assert.deepEqual(await log.manage(create(), actor), err('UNAVAILABLE'))
  await absent(file)
  const start = await log.manage(create(), owner)
  assert.match(start.pointerId, /^[a-f0-9-]{36}$/u)
  assert.deepEqual(start, { ok: true, pointerId: start.pointerId, rev: 1, opId: 'create', throughSeq: 0, closed: false })
  assert.deepEqual(await log.manage(create('different'), owner), { ok: false, code: 'CONFLICT', currentRev: 1 })
  const a = await remember(owner)
  const b = await remember(worker, { source: 'external' })
  assert.deepEqual(await log.manage(add('same', b.id), reviewer), err('UNAVAILABLE'))
  assert.deepEqual(await log.manage(add('same', a.id, 1), owner), err('INVALID_REPLY'))
  const first = await log.manage(add('same', a.id), owner)
  const second = await log.manage(add('same', b.id, 1), worker)
  assert.deepEqual(first, { ok: true, pointerId: start.pointerId, rev: 2, seq: 1, opId: 'same', targetId: a.id })
  assert.deepEqual(second, { ok: true, pointerId: start.pointerId, rev: 3, seq: 2, opId: 'same', targetId: b.id, replyTo: 1 })
  assert.deepEqual(await log.manage(add('same', b.id), worker), err('OP_REUSED'))
  assert.deepEqual(await log.manage(add('create', a.id), owner), err('OP_REUSED'))
  assert.deepEqual(await log.manage(close('finish', 2), owner), { ok: false, code: 'CONFLICT', currentRev: 3 })
  assert.deepEqual(await log.manage(close('finish', 3), worker), err('UNAVAILABLE'))
  const ended = await log.manage(close('finish', 3), owner)
  assert.deepEqual(ended, { ok: true, pointerId: start.pointerId, rev: 4, throughSeq: 2, closed: true, opId: 'finish' })
  const cold = new TaskLogStore(new MemoryStore(memory))
  assert.deepEqual(await cold.manage(close('finish', 3), owner), ended)
  assert.deepEqual(await cold.manage(close('finish', 2), owner), err('OP_REUSED'))
  assert.deepEqual(await cold.manage(create(), owner), start)
  assert.deepEqual(await cold.manage(add('same', b.id, 1), worker), second)
  for (const req of [create('again'), add('again', a.id), close('again', 4)]) assert.deepEqual(await cold.manage(req, owner), err('CLOSED'))
  assert.deepEqual(await cold.manage({ action: 'inspect', id }, reviewer), { ok: true, type: 'log', pointerId: start.pointerId, rev: 4, throughSeq: 2, closed: true })
  const raw = await bytes(file)
  for (const privateText of [a.summary, a.detail]) assert.equal(raw.includes(Buffer.from(privateText)), false)
})

test('pagination fixes an exclusive lower and inclusive upper bound, including across closure', async t => {
  const { log, id, create, add, close, remember, store } = await setup(t)
  assert.equal((await log.manage(create(), owner)).ok, true)
  const target = await remember(owner, { summary: '\"'.repeat(159) + '😀may-not-split' })
  for (let i = 1; i <= 5; i++) assert.equal((await log.manage(add(`a${i}`, target.id), owner)).seq, i)
  const freeze = { action: 'freeze', id, limit: 1, after: 1 }
  const f1 = await log.manage(freeze, reviewer)
  const p1 = await log.resolve(id, worker, { after: 1, limit: 1 })
  assert.equal(f1.mode, 'pinned')
  assert.equal(p1.mode, 'live')
  assert.equal(p1.items[0].summary.isWellFormed(), true)
  assert.equal(p1.items[0].summary.length, 159)
  assert.equal(p1.truncated, true)
  assert.deepEqual([p1.rev, p1.throughSeq, p1.items[0].seq, p1.closed, p1.hasMore], [6, 5, 2, false, true])
  assert.equal((await log.manage(add('a6', target.id), owner)).seq, 6)
  assert.equal((await log.manage(close('close', 7), owner)).closed, true)
  assert.deepEqual(await log.resolve(id, worker, { after: 2, cursor: p1.nextCursor }), err('INVALID_CURSOR'))
  assert.deepEqual(await log.resolve(id, worker, { cursor: `${p1.nextCursor}x` }), err('INVALID_CURSOR'))
  assert.deepEqual(await log.resolve(id, worker, { cursor: f1.nextCursor }), err('INVALID_CURSOR'))
  const follow = await log.resolve(id, worker, { cursor: p1.nextCursor, limit: 30 })
  assert.deepEqual(await log.resolve(id, outsider, { cursor: p1.nextCursor, limit: 30 }), follow)
  const f2 = await log.manage({ action: 'freeze', id, cursor: f1.nextCursor }, reviewer)
  assert.deepEqual([follow.rev, follow.throughSeq, follow.closed, follow.hasMore, follow.items.map(i => i.seq)], [6, 5, false, false, [3, 4, 5]])
  assert.deepEqual(f2.items, follow.items)
  const live = await log.resolve(id, worker, { after: follow.throughSeq })
  assert.deepEqual([live.rev, live.throughSeq, live.closed, live.items.map(i => i.seq)], [8, 6, true, [6]])
  const historical = await log.resolve(`${id}@6`, worker, { after: 3 })
  assert.deepEqual([historical.mode, historical.closed, historical.items.map(i => i.seq)], ['pinned', false, [4, 5]])
  assert.deepEqual(await log.resolve(`${id}@6`, outsider, { after: 3 }), historical)
  assert.deepEqual(await log.resolve(`${id}@6#6`, worker), err('REV_UNAVAILABLE'))
  assert.deepEqual(await log.resolve(`${id}@99`, worker), err('REV_UNAVAILABLE'))
  const other = await store.openTask({ goal: '另一个图', sessionId: owner })
  const otherId = `ptr:task/${other.taskId}/discussion`
  assert.equal((await log.manage({ action: 'create', id: otherId, type: 'log', opId: 'create' }, owner)).ok, true)
  assert.deepEqual(await log.resolve(otherId, owner, { cursor: p1.nextCursor }), err('INVALID_CURSOR'))
})

test('views do not mark seen; both retired and deleted targets lose ID and summary, even pinned', async t => {
  const { log, id, create, add, remember, store, memory } = await setup(t)
  const a = await remember(owner, { source: 'external' })
  const b = await remember(worker)
  assert.equal((await log.manage(create(), owner)).ok, true)
  assert.equal((await log.manage(add('a', a.id), owner)).seq, 1)
  assert.equal((await log.manage(add('b', b.id, 1), worker)).seq, 2)
  const baseline = await bytes(memory)
  const record = await log.resolveRecord(`${id}@3#1`, reviewer)
  assert.equal(record.record.detail, a.detail)
  assert.equal(record.source, 'external')
  assert.equal((await log.resolve(`${id}#2`, reviewer)).record, undefined)
  assert.deepEqual(await bytes(memory), baseline)
  await store.deprecate([a.id])
  await store.delete(b.id)
  for (const ref of [id, `${id}@3`]) {
    const { items } = await log.resolve(ref, reviewer)
    assert.deepEqual(items.map(i => i.code), ['TARGET_DEPRECATED', 'TARGET_MISSING'])
    assert.deepEqual(items.map(i => i.seq), [1, 2])
    assert.ok(items.every(i => !('targetId' in i) && !('source' in i) && !('summary' in i)))
    assert.deepEqual(await log.resolveRecord(`${ref}#1`, reviewer), err('TARGET_DEPRECATED'))
    assert.deepEqual(await log.resolveRecord(`${ref}#2`, reviewer), err('TARGET_MISSING'))
  }
})

test('main lock BUSY cannot build a sidecar; queued writer rechecks revocation under that lock', async t => {
  const { log, id, create, add, file, memory, store, graphId, remember } = await setup(t)
  const fast = new TaskLogStore(store, { busyMs: 0 })
  assert.equal((await acquireLock(memory)).ok, true)
  try {
    assert.deepEqual(await fast.manage(create(), owner), err('BUSY'))
    await absent(file)
  } finally { await releaseLock(memory) }
  assert.equal((await log.manage(create(), owner)).ok, true)
  const target = await remember(worker)
  assert.equal((await log.manage(add('a', target.id), worker)).seq, 1)
  assert.equal((await acquireLock(memory)).ok, true)
  let unblock
  const preflight = new Promise(resolve => { unblock = resolve })
  const strict = store._readPointerView.bind(store)
  store._readPointerView = async () => { const view = await strict(); unblock(); return view }
  const pending = log.manage(add('a', target.id), worker)
  try {
    await preflight
    const contents = JSON.parse(await fs.readFile(memory, 'utf8'))
    contents.find(record => record.id === graphId).task.assignments.find(slot => slot.id === 'w').workerSessionId = 'other-worker'
    await fs.writeFile(memory, JSON.stringify(contents))
  } finally { await releaseLock(memory) }
  assert.deepEqual(await pending, err('UNAVAILABLE'))
  const retained = await log.resolve(id, owner)
  assert.equal(retained.throughSeq, 1)
  assert.deepEqual(await log.resolve(id, worker), retained)
})

test('SQLite lock contention is bounded and does not consume a sequence', async t => {
  const { log, create, add, file, store, remember } = await setup(t)
  assert.equal((await log.manage(create(), owner)).ok, true)
  const target = await remember(owner)
  const { DatabaseSync } = await import('node:sqlite')
  const holder = new DatabaseSync(file)
  holder.exec('BEGIN IMMEDIATE')
  const fast = new TaskLogStore(store, { busyMs: 30 })
  try {
    const [result, tick] = await Promise.all([fast.manage(add('a', target.id), owner), delay(5, true)])
    assert.equal(tick, true)
    assert.deepEqual(result, err('BUSY'))
  } finally { holder.close() }
  assert.equal((await log.manage(add('a', target.id), owner)).seq, 1)
})

test('wrong app, corrupt sidecar, and future-schema sidecar never change on write or seal', async t => {
  const { log, create, file, id, memory, store, graphId } = await setup(t)
  const { DatabaseSync } = await import('node:sqlite')
  async function check() {
    const original = await bytes(file)
    assert.deepEqual(await log.manage(create(), owner), err('STORE_UNAVAILABLE'))
    assert.deepEqual(await log.resolve(id, reviewer), err('STORE_UNAVAILABLE'))
    assert.deepEqual(await log.resolve(id, outsider), err('UNAVAILABLE'), 'nonmember must not infer private or corrupt sidecar status')
    assert.equal((await acquireLock(memory)).ok, true)
    try { assert.deepEqual(await sealTaskLogs(store, store.memories.get(graphId)), err('STORE_UNAVAILABLE')) }
    finally { await releaseLock(memory) }
    assert.deepEqual(await bytes(file), original)
  }
  const wrong = new DatabaseSync(file)
  wrong.exec('CREATE TABLE unrelated (k TEXT); PRAGMA application_id=42; PRAGMA user_version=1;')
  wrong.close()
  await check()
  await fs.writeFile(file, 'not a SQLite database')
  await check()
  await fs.unlink(file)
  assert.equal((await log.manage(create(), owner)).ok, true)
  const valid = await bytes(file)
  const foreignMarker = new DatabaseSync(file)
  foreignMarker.exec("PRAGMA foreign_keys=OFF; INSERT INTO log_sharing VALUES ('t-no-such-log');")
  foreignMarker.close()
  await check()
  await fs.writeFile(file, valid)
  const wrongSchema = new DatabaseSync(file)
  wrongSchema.exec('DROP TABLE log_sharing')
  wrongSchema.close()
  await check()
  await fs.writeFile(file, valid)
  const future = new DatabaseSync(file)
  future.exec('PRAGMA user_version=3')
  future.close()
  await check()
})

test('namespace, cursor, membership, target shape and closed-without-sidecar fail closed', async t => {
  const { log, id, create, add, remember, store, file, graphId, memory } = await setup(t)
  assert.deepEqual(await log.resolve(id, reviewer), err('UNAVAILABLE'))
  for (const ref of [`${id}#0`, `${id}#01`, `${id}#a`, `${id}#9007199254740992`, `${id}/private`, 'ptr:global/discussion']) {
    assert.deepEqual(await log.resolve(ref, owner), err('INVALID_REF'))
  }
  for (const opts of [{ after: -1 }, { limit: 31 }, { limit: '2' }, { actor: owner }, { freeze: true }]) {
    assert.deepEqual(await log.resolve(id, owner, opts), err('INVALID_ARGS'))
  }
  assert.deepEqual(await log.resolve(id, owner, { cursor: 'a'.repeat(180) }), err('INVALID_CURSOR'))
  assert.deepEqual(await log.manage({ ...create(), type: 'map' }, owner), err('TYPE_MISMATCH'))
  const prior = await bytes(memory)
  const records = JSON.parse(prior)
  const graph = records.find(entry => entry.id === graphId)
  graph.tags = graph.tags.filter(tag => tag !== 'open').concat('closed', 'expired')
  await fs.writeFile(memory, JSON.stringify(records))
  assert.deepEqual(await log.manage(create(), owner), err('CLOSED'))
  assert.deepEqual(await log.manage(add('append', randomUUID()), worker), err('CLOSED'))
  await absent(file)
  await fs.writeFile(memory, prior)
  assert.equal((await log.manage(create(), owner)).ok, true)
  const noTag = await remember(worker, { tags: [] })
  const otherTask = await remember(worker, { taskId: 'other-task' })
  const otherActor = await remember(owner)
  for (const target of [id, graphId, noTag.id, otherTask.id, otherActor.id]) {
    assert.deepEqual(await log.manage(add('append', target), worker), err('INVALID_TARGET'))
  }
  assert.deepEqual(await log.manage(add('append', randomUUID()), worker), err('TARGET_MISSING'))
})

test('a structural sequence hole fails closed even when SQLite header and schema match', async t => {
  const { log, create, add, file, id, remember } = await setup(t)
  assert.equal((await log.manage(create(), owner)).ok, true)
  const target = await remember(owner)
  for (const op of ['a', 'b', 'c']) assert.equal((await log.manage(add(op, target.id), owner)).ok, true)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file)
  db.exec('DELETE FROM log_ops WHERE seq=2')
  db.close()
  const original = await bytes(file)
  assert.deepEqual(await log.resolve(id, owner, { after: 2 }), err('STORE_UNAVAILABLE'))
  assert.deepEqual(await log.manage(add('would-skip-hole', target.id), owner), err('STORE_UNAVAILABLE'))
  assert.deepEqual(await bytes(file), original)
})

test('lifecycle seal does not create a sidecar or consume a second revision after retry', async t => {
  const { memory, log, store, graphId, create, add, remember, file } = await setup(t)
  const current = store.memories.get(graphId)
  async function seal() {
    assert.equal((await acquireLock(memory)).ok, true)
    try { return await sealTaskLogs(store, current) } finally { await releaseLock(memory) }
  }
  assert.deepEqual(await seal(), { ok: true })
  await absent(file)
  const { pointerId } = await log.manage(create(), owner)
  assert.equal(typeof pointerId, 'string')
  const target = await remember(worker)
  const append = add('a', target.id)
  const receipt = await log.manage(append, worker)
  assert.equal(receipt.seq, 1)
  const expected = { ok: true, log: { pointerId, rev: 3, throughSeq: 1, closed: true } }
  assert.deepEqual(await seal(), expected)
  assert.deepEqual(await seal(), expected)
  assert.deepEqual(await log.manage(append, worker), receipt)
  assert.deepEqual(await log.manage(add('b', target.id), worker), err('CLOSED'))
})
