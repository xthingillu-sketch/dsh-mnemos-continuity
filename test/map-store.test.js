import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const MAP = 'ptr:global/work/items'
const REF = 'ptr:global/work/single'
const ADMIN = { sessionId: 'maintainer', maintainer: true }
const READ = { sessionId: 'reader', maintainer: false }
const err = (code, extra) => ({ ok: false, code, ...extra })

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mnemos-map-store-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const memory = join(dir, 'memory.json')
  const file = pointerFileFor(memory)
  const store = new PointerStore(memory)
  const records = new Map([[A, { id: A, source: 'external', summary: 'source text', content: 'not-on-sidecar' }],
    [B, { id: B, source: 'internal', summary: 'second' }], [C, { id: C, source: 'validation', summary: 'third' }]])
  const lookups = []
  const lookup = (id) => { lookups.push(id); return records.get(id) }
  const manage = (action, fields, actor = ADMIN, id = MAP) => store.manage({ action, id, ...fields }, actor, lookup)
  const create = (id = MAP, opId = 'map-create') => manage('create', { type: 'map', opId }, ADMIN, id)
  const put = (key, expectedKeyRev, opId, target = A, actor = ADMIN, id = MAP) => manage('put', { key, target, expectedKeyRev, opId }, actor, id)
  const resolve = (id = MAP, options, actor = READ) => store.resolve(id, actor, lookup, options)
  return { memory, file, store, records, lookups, lookup, manage, create, put, resolve }
}

test('P2 upgrades v1 only for a successful Map create, preserving Ref revisions and opIds', async (t) => {
  const { file, create, put, manage, resolve } = fixture(t)
  assert.deepEqual(await manage('create', { type: 'map', target: A, opId: 'wrong' }), err('INVALID_ARGS'))
  assert.equal(existsSync(file), false)
  const refRequest = { type: 'ref', target: A, opId: 'ref-create' }
  const original = await manage('create', refRequest, ADMIN, REF)
  assert.equal(original.ok, true)
  assert.equal((await manage('set', { target: B, expectedRev: 1, opId: 'ref-set' }, ADMIN, REF)).rev, 2)
  const v1 = readFileSync(file)
  assert.equal(v1.readUInt32BE(60), 1)
  assert.deepEqual(await create(REF, 'conflict'), err('CONFLICT', { currentRev: 2 }))
  assert.deepEqual(await create(MAP, 'ref-create'), err('OP_REUSED'))
  assert.deepEqual(await put('k', 0, 'put-too-soon'), err('UNAVAILABLE'))
  assert.deepEqual(await resolve(`${REF}#k`), err('INVALID_REF'))
  assert.deepEqual(await resolve(`${REF}-missing#k`), err('UNAVAILABLE'))
  assert.deepEqual(readFileSync(file), v1)
  const map = await create()
  assert.deepEqual(map, { ok: true, pointerId: map.pointerId, rev: 1, opId: 'map-create' })
  assert.notEqual(map.pointerId, original.pointerId)
  assert.equal(readFileSync(file).readUInt32BE(60), 2)
  assert.deepEqual(await manage('create', refRequest, ADMIN, REF), original)
  assert.deepEqual(await manage('create', { ...refRequest, opId: map.opId }, ADMIN, REF), err('OP_REUSED'))
  assert.deepEqual(await manage('create', { ...refRequest, opId: 'other' }), err('CONFLICT', { currentRev: 1 }))
  assert.equal((await resolve(`${REF}@1`)).targetId, A)
  assert.equal((await resolve(REF)).targetId, B)
  assert.equal((await manage('set', { target: C, expectedRev: 2, opId: 'after-upgrade' }, ADMIN, REF)).rev, 3)
  assert.equal((await put('k', 0, 'map-first')).ok, true)
  assert.equal(readFileSync(file).includes(Buffer.from('not-on-sidecar')), false)
})

test('NFC key CAS, replay, deletion, re-creation, fixed revisions, and close', async (t) => {
  const { create, put, manage, resolve } = fixture(t)
  const { pointerId } = await create()
  const absent = (currentRev, currentKeyRev) => err('KEY_MISSING', { currentRev, currentKeyRev })
  const conflict = (currentRev, currentKeyRev) => err('CONFLICT', { currentRev, currentKeyRev })
  assert.deepEqual(await manage('inspect', {}, READ), { ok: true, pointerId, rev: 1, type: 'map' })
  assert.deepEqual(await manage('inspect', { key: 'café' }, READ), absent(1, 0))
  assert.deepEqual(await manage('remove', { key: 'café', expectedKeyRev: 0, opId: 'absent' }), absent(1, 0))
  const first = await put('café', 0, 'first')
  assert.deepEqual(first, { ok: true, pointerId, rev: 2, key: 'café', keyRev: 1, targetId: A, opId: 'first' })
  assert.equal((await put('independent', 0, 'side', C)).rev, 3)
  const remove = { key: 'café', expectedKeyRev: 1, opId: 'remove', reason: 'replace' }
  const del = await manage('remove', remove)
  assert.deepEqual(del, { ok: true, pointerId, rev: 4, key: 'café', keyRev: 2, previousTarget: A, opId: 'remove' })
  assert.deepEqual(await resolve(`${MAP}#café`), absent(4, 2))
  assert.deepEqual(await resolve(`${MAP}@3#café`), { ok: true, pointerId, rev: 3, mode: 'pinned', key: 'café', keyRev: 1, targetId: A })
  assert.deepEqual(await resolve(`${MAP}@4#café`), absent(4, 2))
  assert.deepEqual(await put('café', 0, 'new'), conflict(4, 2))
  assert.deepEqual(await put('café', 1, 'new'), conflict(4, 2))
  assert.equal((await put('café', 2, 'new', B)).keyRev, 3)
  assert.deepEqual(await manage('remove', { ...remove, key: 'café' }), del)
  assert.deepEqual(await manage('remove', { ...remove, reason: 'altered' }), err('OP_REUSED'))
  assert.deepEqual(await put('café', 0, 'first'), first)
  assert.deepEqual(await manage('inspect', { key: 'café' }, READ), { ok: true, pointerId, rev: 5, key: 'café', keyRev: 3, targetId: B })
  assert.deepEqual(await manage('close', { expectedRev: 4, opId: 'closed' }), err('CONFLICT', { currentRev: 5 }))
  assert.equal((await manage('close', { expectedRev: 5, opId: 'closed' })).rev, 6)
  assert.deepEqual(await resolve(`${MAP}#café`), err('CLOSED', { currentRev: 6 }))
  assert.deepEqual(await resolve(`${MAP}@6#café`), err('REV_UNAVAILABLE'))
  assert.equal((await resolve(`${MAP}@5#café`)).targetId, B)
  const history = await manage('history', { limit: 4 }, READ)
  assert.deepEqual(history.items.map(({ rev, action, key, keyRev, targetId }) => [rev, action, key, keyRev, targetId]), [
    [6, 'close', undefined, undefined, undefined], [5, 'put', 'café', 3, B], [4, 'remove', 'café', 2, undefined], [3, 'put', 'independent', 1, C],
  ])
})

test('paginated snapshot and request address survive updates, closure and a cold store', async (t) => {
  const { create, put, manage, resolve, memory, lookup } = fixture(t)
  await create()
  for (const key of ['a', 'b', 'c', 'd']) assert.equal((await put(key, 0, `create-${key}`)).ok, true)
  const first = await resolve(MAP, { limit: 2 })
  assert.deepEqual(first.items.map(({ key, rev }) => [key, rev]), [['d', 5], ['c', 4]])
  assert.equal(first.hasMore, true)
  assert.equal(first.truncated, false)
  assert.equal(first.mode, 'live')
  assert.deepEqual(await resolve(`${MAP}@5`, { cursor: first.nextCursor }), err('INVALID_CURSOR'))
  const other = `${MAP}-other`
  await create(other, 'other-create')
  assert.deepEqual(await resolve(other, { cursor: first.nextCursor }), err('INVALID_CURSOR'))
  const bad = (first.nextCursor[0] === 'a' ? 'b' : 'a') + first.nextCursor.slice(1)
  assert.deepEqual(await resolve(MAP, { cursor: bad }), err('INVALID_CURSOR'))
  // A plausible length without a literal separator is a parameter error, not a database outage.
  for (const cursor of ['bad', 'a'.repeat(60), first.nextCursor.replace('.', '_')]) {
    assert.deepEqual(await resolve(MAP, { cursor }), err('INVALID_CURSOR'))
    assert.deepEqual(await manage('list', { cursor }), err('INVALID_CURSOR'))
  }
  assert.equal((await put('a', 1, 'update-a', B)).rev, 6)
  assert.equal((await manage('remove', { key: 'b', expectedKeyRev: 1, opId: 'remove-b' })).rev, 7)
  assert.equal((await put('e', 0, 'add-e', B)).rev, 8)
  assert.equal((await manage('close', { expectedRev: 8, opId: 'close-map' })).rev, 9)
  assert.deepEqual(await resolve(MAP), err('CLOSED', { currentRev: 9 }))
  const cold = new PointerStore(memory)
  const second = await cold.manage({ action: 'list', id: MAP, limit: 1, cursor: first.nextCursor }, READ, lookup)
  const third = await cold.resolve(MAP, READ, lookup, { cursor: second.nextCursor })
  assert.deepEqual([second, third].map((p) => [p.rev, p.mode, p.hasMore, p.items.map(({ key, targetId }) => [key, targetId])]), [
    [5, 'live', true, [['b', A]]], [5, 'live', false, [['a', A]]],
  ])
  assert.equal(Object.hasOwn(third, 'nextCursor'), false)
  const pinned = await cold.manage({ action: 'list', id: `${MAP}@5`, limit: 1 }, READ, lookup)
  assert.equal(pinned.mode, 'pinned')
  assert.equal((await cold.resolve(`${MAP}@5`, READ, lookup, { cursor: pinned.nextCursor })).ok, true)
  assert.deepEqual(await cold.resolve(MAP, READ, lookup, { cursor: pinned.nextCursor }), err('INVALID_CURSOR'))
})

test('collection target status and independent UTF-16/JSON budgets fail closed', async (t) => {
  const { create, put, manage, resolve, records } = fixture(t)
  await create()
  assert.equal((await put('removed', 0, 'add-removed')).ok, true)
  assert.equal((await manage('remove', { key: 'removed', expectedKeyRev: 1, opId: 'removed' })).ok, true)
  for (const [key, target] of [['long', A], ['deprecated', B], ['missing', C]]) assert.equal((await put(key, 0, key, target)).ok, true)
  records.set(A, { id: A, source: 'external', summary: 'x'.repeat(159) + '💡z' })
  records.set(B, { id: B, source: 'internal', supersededBy: A, summary: 'hidden-deprecated' })
  records.delete(C)
  const page = await resolve()
  assert.deepEqual(page.items, [
    { key: 'missing', keyRev: 1, rev: 6, code: 'TARGET_MISSING' },
    { key: 'deprecated', keyRev: 1, rev: 5, code: 'TARGET_DEPRECATED' },
    { key: 'long', keyRev: 1, rev: 4, targetId: A, source: 'external', summary: 'x'.repeat(159) },
  ])
  assert.equal(page.hasMore, false)
  assert.equal(page.truncated, true)
  assert.deepEqual(await resolve(`${MAP}#deprecated`), err('TARGET_DEPRECATED'))
  assert.equal((await resolve(`${MAP}@5#deprecated`)).targetId, B)
  const synthetic = 'sk-' + 'syntheticfixture'.repeat(2)
  records.set(A, { id: A, source: 'external', summary: 'x'.repeat(150) + ' ' + synthetic })
  assert.equal(Object.hasOwn((await resolve()).items[2], 'summary'), false)
  records.set(A, { id: A, source: 'external', summary: '\u0001'.repeat(160) })
  for (let n = 0; n < 23; n++) assert.equal((await put(`budget-${n}`, 0, `op-${n}`)).ok, true)
  const budget = await resolve(MAP, { limit: 30 })
  assert.equal(budget.truncated, true)
  assert.equal(budget.hasMore, true)
  assert.ok(budget.items.length < 23)
  assert.ok(JSON.stringify(budget.items).length <= 10_000)
  const expected = Array.from({ length: 23 }, (_, n) => `budget-${n}`).reverse().concat('missing', 'deprecated', 'long')
  const seen = budget.items.map(({ key }) => key)
  let next = budget.nextCursor
  while (next) {
    const more = await resolve(MAP, { limit: 30, cursor: next })
    assert.equal(more.rev, budget.rev)
    assert.ok(more.items.length > 0)
    assert.ok(JSON.stringify(more.items).length <= 10_000)
    seen.push(...more.items.map(({ key }) => key))
    assert.ok(seen.length <= expected.length)
    assert.equal(more.hasMore, Boolean(more.nextCursor))
    next = more.nextCursor
  }
  assert.deepEqual(seen, expected)
})

test('global writes ignore obsolete grants, recheck the session under lock and never grant session alias writes', async (t) => {
  const { put, manage, file, resolve } = fixture(t)
  const { DatabaseSync } = await import('node:sqlite')
  const actor = { ...READ, keyGrants: [{ id: MAP, key: 'café' }] }
  assert.equal((await manage('create', { type: 'map', opId: 'new-map' }, actor)).ok, true)
  const first = await put('café', 0, 'allowed', A, actor)
  assert.equal(first.ok, true)
  assert.deepEqual(await put('different', 0, 'allowed', B, actor), err('OP_REUSED'))
  assert.deepEqual(await put('café', 0, 'allowed', A, actor, `${MAP}-other`), err('OP_REUSED'))
  assert.equal((await put('different', 0, 'other-key', B, actor)).ok, true)
  assert.deepEqual(await manage('put', { key: 'café', target: C, expectedKeyRev: 1, opId: 'forged', keyGrants: actor.keyGrants }, READ), err('INVALID_ARGS'))
  const holder = new DatabaseSync(file)
  holder.exec('BEGIN IMMEDIATE')
  const pending = put('café', 0, 'allowed', A, actor)
  try { await delay(40); actor.sessionId = 'another' } finally { holder.close() }
  assert.deepEqual(await pending, err('UNAVAILABLE'))
  assert.deepEqual(await put('café', 0, 'allowed', A, READ), first)
  assert.equal((await resolve()).rev, 3)
  assert.equal((await manage('close', { expectedRev: 3, opId: 'close' }, READ)).ok, true)
  const local = 'ptr:session/private'
  const created = await manage('create', { type: 'map', opId: 'local' }, READ, local)
  assert.equal(created.ok, true)
  assert.equal((await put('k', 0, 'private', A, READ, local)).ok, true)
  assert.deepEqual(await resolve(`${local}#k`, undefined, ADMIN), err('UNAVAILABLE'))
  assert.equal((await resolve(`${local}#k`)).targetId, A)
  const shared = 'ptr:session-id/' + created.pointerId
  assert.equal((await resolve(shared + '@2#k', undefined, ADMIN)).targetId, A)
  assert.equal((await resolve(shared, { limit: 1 }, ADMIN)).items[0].targetId, A)
  assert.deepEqual(await put('k', 1, 'cross', B, ADMIN, shared), err('UNAVAILABLE'))
  assert.equal((await resolve(`${local}#k`)).targetId, A)
})

test('invalid combination, missing preconditions, and unsafe metadata never modify the sidecar', async (t) => {
  const { create, manage, put, file, lookups } = fixture(t)
  await create()
  const original = readFileSync(file)
  for (const key of ['', '/', '.', '..', ' ', 'a#b', 'a@2', '😀'.repeat(65), 'x\u0000']) {
    assert.deepEqual(await put(key, 0, 'bad-key'), err('INVALID_REF'))
  }
  const long = 'ptr:global/' + ['a'.repeat(122), 'b'.repeat(122), 'c'.repeat(122), 'd'.repeat(122)].join('/')
  assert.deepEqual(await create(long, 'too-long-address'), err('INVALID_REF'))
  for (const rev of [undefined, -1, 1.5, NaN, Infinity, '0', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(await put('valid', rev, 'bad-rev'), err('PRECONDITION_REQUIRED'))
  }
  const synthetic = 'sk-' + 'syntheticfixture'.repeat(2)
  assert.deepEqual(await put(synthetic, 0, 'bad-key'), err('INVALID_ARGS'))
  assert.deepEqual(await put('valid', 0, synthetic), err('INVALID_ARGS'))
  assert.deepEqual(await put('valid', 0, 'wrong-target', `${MAP}#elsewhere`), err('INVALID_TARGET'))
  assert.deepEqual(await manage('put', { key: 'valid', target: A, expectedKeyRev: 0, opId: 'bad-reason', reason: synthetic }), err('INVALID_ARGS'))
  assert.deepEqual(lookups, [])
  assert.deepEqual(readFileSync(file), original)
  assert.equal((await put('valid', 0, 'bad-key')).rev, 2, 'failure does not reserve opId')
})

test('damaged Map history cannot resurrect a mapping or commit another write', async (t) => {
  const { create, put, manage, resolve, file } = fixture(t)
  const { DatabaseSync } = await import('node:sqlite')
  await create()
  assert.equal((await put('retired', 0, 'before')).rev, 2)
  assert.equal((await manage('remove', { key: 'retired', expectedKeyRev: 1, opId: 'remove' })).rev, 3)
  assert.equal((await put('other', 0, 'other')).rev, 4)
  const db = new DatabaseSync(file)
  try { db.exec('DELETE FROM map_events WHERE rev=3') } finally { db.close() }
  const damaged = readFileSync(file)
  assert.deepEqual(await resolve(), err('STORE_UNAVAILABLE'))
  assert.deepEqual(await resolve(`${MAP}#retired`), err('STORE_UNAVAILABLE'))
  assert.deepEqual(await put('retired', 1, 'unexpected'), err('STORE_UNAVAILABLE'))
  assert.deepEqual(readFileSync(file), damaged)
})

test('v1 upgrade rejects a structurally exact but orphaned Ref database', async (t) => {
  const { create, manage, file } = fixture(t)
  const { DatabaseSync } = await import('node:sqlite')
  assert.equal((await manage('create', { type: 'ref', target: A, opId: 'legacy' }, ADMIN, REF)).ok, true)
  const db = new DatabaseSync(file)
  try { db.exec('PRAGMA foreign_keys=OFF; DELETE FROM events') } finally { db.close() }
  const damaged = readFileSync(file)
  assert.equal(damaged.readUInt32BE(60), 1)
  assert.deepEqual(await create(), err('STORE_UNAVAILABLE'))
  assert.deepEqual(readFileSync(file), damaged)
})
