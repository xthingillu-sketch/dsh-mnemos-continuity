import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, promises as fs, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const MAIN = Object.freeze({ sessionId: 'first', maintainer: true })
const READER = Object.freeze({ sessionId: 'first', maintainer: false })
const OTHER = Object.freeze({ sessionId: 'second', maintainer: true })
const GLOBAL = 'ptr:global/window/现行'
const LOCAL = 'ptr:session/window/现行'
const err = (code, currentRev) => currentRev === undefined ? { ok: false, code } : { ok: false, code, currentRev }
const create = (id = GLOBAL, target = A, opId = 'create-1') => ({ action: 'create', id, type: 'ref', target, opId })
const set = (id = GLOBAL, target = B, expectedRev = 1, opId = 'set-2') => ({ action: 'set', id, target, expectedRev, opId })
const read = (id, action = 'inspect') => ({ action, id })
const closed = (id = GLOBAL, expectedRev = 3, opId = 'close-4') => ({ action: 'close', id, expectedRev, opId })

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mnemos-pointer-store-'))
  t.after(() => fs.rm(dir, { recursive:true, force:true, maxRetries:8, retryDelay:100 }))
  const memory = join(dir, 'memory # 测试.json')
  const store = new PointerStore(memory, { busyMs: 100 })
  const records = new Map([[A, { id: A, source: 'internal', content: 'private-content-should-not-be-persisted' }],
    [B, { id: B, source: 'external' }], [C, { id: C, source: 'internal' }]])
  const lookups = []
  const lookup = (key) => { lookups.push(key); return records.get(key) }
  return { dir, memory, store, records, lookup, lookups }
}

test('Ref create, live and pinned reads, same-id CAS, rollback by new set, and cold startup', async (t) => {
  const { memory, store, lookup } = fixture(t)
  const r1 = await store.manage(create(), MAIN, lookup)
  assert.match(r1.pointerId, /^[0-9a-f-]{36}$/)
  const { pointerId } = r1
  assert.deepEqual(r1, { ok: true, pointerId, rev: 1, targetId: A, opId: 'create-1' })
  assert.deepEqual(await store.resolve(GLOBAL, READER, lookup), { ok: true, pointerId, rev: 1, mode: 'live', targetId: A })
  assert.deepEqual(await store.manage({ ...set(), reason: '换址' }, MAIN, lookup),
    { ok: true, pointerId, rev: 2, targetId: B, previousTarget: A, opId: 'set-2' })
  assert.deepEqual(await store.manage(set(GLOBAL, C, 1, 'stale'), MAIN, lookup), err('CONFLICT', 2))
  assert.deepEqual(await store.resolve(`${GLOBAL}@1`, READER, lookup), { ok: true, pointerId, rev: 1, mode: 'pinned', targetId: A })
  assert.deepEqual(await store.resolve(`${GLOBAL}@3`, READER, lookup), err('REV_UNAVAILABLE'))
  const cold = new PointerStore(memory)
  assert.deepEqual(await cold.manage(read(GLOBAL), OTHER, lookup), { ok: true, pointerId, rev: 2, targetId: B })
  assert.deepEqual(await cold.manage(set(GLOBAL, A, 2, 'rollback'), MAIN, lookup),
    { ok: true, pointerId, rev: 3, targetId: A, previousTarget: B, opId: 'rollback' })
  const hist = await store.manage(read(GLOBAL, 'history'), READER, lookup)
  assert.equal(hist.rev, 3)
  assert.deepEqual(hist.items.map(({ rev, action, targetId, reason }) => [rev, action, targetId, reason]),
    [[3, 'set', A, undefined], [2, 'set', B, '换址'], [1, 'create', A, undefined]])
  assert.equal(hist.items.every((item) => item.actorSessionId === 'first' && Number.isSafeInteger(item.time)), true)
  assert.equal(readFileSync(pointerFileFor(memory)).includes(Buffer.from('private-content-should-not-be-persisted')), false)
  assert.equal(existsSync(memory), false, 'pointer operations never create the main store')
})

test('opId replay survives later revisions and rejects altered requests in the same actor/scope', async (t) => {
  const { memory, store, lookup, lookups } = fixture(t)
  const id = 'ptr:global/cafe\u0301'
  const normalized = id.normalize('NFC')
  const first = await store.manage(create(id), MAIN, lookup)
  assert.equal(first.ok, true)
  assert.equal((await store.manage(set(normalized), MAIN, lookup)).ok, true)
  const cold = new PointerStore(memory)
  const n = lookups.length
  assert.deepEqual(await cold.manage(create(normalized), MAIN, lookup), first)
  assert.equal(lookups.length, n, 'receipt replay does not read the previous target')
  assert.deepEqual(await cold.manage(create(normalized), READER, lookup), first)
  assert.deepEqual(await cold.manage(create(normalized, B), MAIN, lookup), err('OP_REUSED'))
  assert.deepEqual(await cold.manage(create('ptr:global/other'), MAIN, lookup), err('OP_REUSED'))
  assert.deepEqual(await cold.manage({ ...set(normalized), reason: 'changed' }, MAIN, lookup), err('OP_REUSED'))
  assert.deepEqual(await cold.manage(set(normalized, B, 2), MAIN, lookup), err('OP_REUSED'))
  assert.equal((await cold.manage(create('ptr:global/other'), OTHER, lookup)).ok, true)
  assert.equal((await cold.manage(create(LOCAL), READER, lookup)).ok, true)
})

test('session change while waiting for a write lock denies an old receipt without blocking the event loop', async (t) => {
  const { memory, store, lookup } = fixture(t)
  const { DatabaseSync } = await import('node:sqlite')
  const request = create()
  const actor = { ...MAIN }
  assert.equal((await store.manage(request, actor, lookup)).ok, true)
  const holder = new DatabaseSync(pointerFileFor(memory))
  holder.exec('BEGIN IMMEDIATE')
  const waiting = new PointerStore(memory, { busyMs: 1000 }).manage(request, actor, lookup)
  try {
    await delay(35)
    actor.sessionId = OTHER.sessionId
  } finally { holder.close() }
  assert.deepEqual(await waiting, err('UNAVAILABLE'))
  assert.equal((await store.manage(read(GLOBAL, 'history'), READER, lookup)).items.length, 1)
})

test('namespace boundaries, forged authority, denied requests and no empty initialization', async (t) => {
  const { memory, dir, store, lookup, lookups } = fixture(t)
  for (const actor of [undefined, {}, { sessionId: null, maintainer: true }, { sessionId: '', maintainer: true },
    { sessionId: 'first', maintainer: 'true' }, Object.create(MAIN)]) {
    assert.deepEqual(await store.manage(create(), actor, lookup), err('UNAVAILABLE'))
    assert.deepEqual(await store.resolve(GLOBAL, actor, lookup), err('UNAVAILABLE'))
  }
  assert.deepEqual(await store.manage(create(), { sessionId: ' ', maintainer: false }, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage({ ...create(), actor: MAIN }, READER, lookup), err('INVALID_ARGS'))
  assert.deepEqual(await store.resolve(GLOBAL, READER, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage(read(GLOBAL), READER, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage(read(GLOBAL, 'history'), READER, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage(set(), MAIN, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage(closed(), MAIN, lookup), err('UNAVAILABLE'))
  assert.deepEqual(lookups, [])
  assert.deepEqual(await store.manage(create(GLOBAL, randomUUID()), MAIN, lookup), err('TARGET_MISSING'))
  assert.equal(existsSync(pointerFileFor(memory)), false)
  assert.deepEqual(readdirSync(dir), [])
  const owner = await store.manage(create(LOCAL), READER, lookup)
  assert.equal(owner.ok, true)
  assert.deepEqual(await store.resolve(LOCAL, OTHER, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage(read(LOCAL, 'history'), OTHER, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage(set(LOCAL), OTHER, lookup), err('UNAVAILABLE'))
  const independent = await store.manage(create(LOCAL, C), OTHER, lookup)
  assert.equal(independent.ok, true)
  assert.notEqual(independent.pointerId, owner.pointerId)
  assert.equal((await store.resolve(LOCAL, READER, lookup)).targetId, A)
  assert.equal((await store.resolve(LOCAL, OTHER, lookup)).targetId, C)
  const shared = 'ptr:session-id/' + owner.pointerId
  assert.equal((await store.resolve(shared, OTHER, lookup)).targetId, A)
  assert.deepEqual(await store.manage(set(shared), OTHER, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage(closed(shared, 1), READER, lookup), err('UNAVAILABLE'))
  assert.equal((await store.manage(set(LOCAL), READER, lookup)).rev, 2)
  assert.equal((await store.resolve(shared + '@1', OTHER, lookup)).targetId, A)
  assert.equal((await store.resolve(shared, OTHER, lookup)).targetId, B)
  assert.equal((await store.manage(read(shared, 'history'), OTHER, lookup)).items.length, 2)
})

test('only supported base operations and bounded parameters are accepted', async (t) => {
  const { memory, store, lookup, lookups } = fixture(t)
  for (const ref of ['memo-id', 'ptr:global/.', 'ptr:global/a#key', 'ptr:task/t1/a', 'ptr:global/a@1']) {
    assert.deepEqual(await store.manage(create(ref), MAIN, lookup), err('INVALID_REF'))
  }
  for (const ref of ['ptr:global/a#.', 'ptr:task/t1/a']) {
    assert.deepEqual(await store.resolve(ref, MAIN, lookup), err('INVALID_REF'))
  }
  assert.deepEqual(await store.resolve('ptr:global/a#key', MAIN, lookup), err('UNAVAILABLE'))
  assert.deepEqual(await store.manage({ ...create(), type: 'map' }, MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(await store.manage({ ...create(), type: 'other' }, MAIN, lookup), err('TYPE_MISMATCH'))
  assert.deepEqual(await store.manage({ ...create(), target: GLOBAL }, MAIN, lookup), err('INVALID_TARGET'))
  for (const opId of ['', 'a b', 'x\0y', 'a'.repeat(129)]) {
    assert.deepEqual(await store.manage({ ...create(), opId }, MAIN, lookup), err('INVALID_ARGS'))
  }
  assert.deepEqual(await store.manage({ ...create(), reason: 's'.repeat(513) }, MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(await store.manage({ ...create(), action: 'append' }, MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(await store.manage({ ...create(), attach: GLOBAL }, MAIN, lookup), err('INVALID_ARGS'))
  for (const expectedRev of [undefined, 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '1']) {
    assert.deepEqual(await store.manage({ ...set(), expectedRev }, MAIN, lookup), err('PRECONDITION_REQUIRED'))
  }
  assert.deepEqual(await store.manage({ ...read(GLOBAL, 'history'), limit: 31 }, MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(lookups, [])
  assert.equal(existsSync(pointerFileFor(memory)), false)
})

test('closed and deleted targets do not fall through, while pinned deprecations remain readable', async (t) => {
  const { memory, store, lookup, records, lookups } = fixture(t)
  const { pointerId } = await store.manage(create(), MAIN, lookup)
  records.set(A, { id: A, source: 'internal', supersededBy: B, content: 'deprecated target' })
  assert.deepEqual(await store.resolve(GLOBAL, READER, lookup), err('TARGET_DEPRECATED'))
  assert.equal(lookups.at(-1), A, 'never follow supersededBy')
  assert.deepEqual(await store.manage(create('ptr:global/other'), MAIN, lookup), err('OP_REUSED'))
  assert.equal((await store.resolve(`${GLOBAL}@1`, READER, lookup)).targetId, A)
  assert.deepEqual(await store.manage(set(GLOBAL, A), MAIN, lookup), err('TARGET_DEPRECATED'))
  const updated = await store.manage(set(), MAIN, lookup)
  assert.equal(updated.rev, 2, 'a failed write did not consume the opId or revision')
  records.delete(A)
  assert.deepEqual(await store.resolve(`${GLOBAL}@1`, READER, lookup), err('TARGET_MISSING'))
  const history = await store.manage(read(GLOBAL, 'history'), READER, lookup)
  assert.equal(history.items[1].code, 'TARGET_MISSING')
  assert.equal(Object.hasOwn(history.items[1], 'targetId'), false)
  const close = await store.manage(closed(GLOBAL, 2), MAIN, lookup)
  assert.deepEqual(close, { ok: true, pointerId, rev: 3, previousTarget: B, opId: 'close-4' })
  const cold = new PointerStore(memory)
  assert.deepEqual(await cold.manage(closed(GLOBAL, 2), MAIN, lookup), close)
  assert.deepEqual(await cold.resolve(GLOBAL, READER, lookup), err('CLOSED', 3))
  assert.deepEqual(await cold.resolve(`${GLOBAL}@3`, READER, lookup), err('REV_UNAVAILABLE'))
  assert.equal((await cold.resolve(`${GLOBAL}@2`, READER, lookup)).targetId, B)
  assert.deepEqual(await cold.manage(set(GLOBAL, C, 3, 'new-set'), MAIN, lookup), err('CLOSED', 3))
  assert.deepEqual(await cold.manage(create(GLOBAL, B, 'new-create'), MAIN, lookup), err('CLOSED', 3))
})

test('history limit applies exactly and is newest-first', async (t) => {
  const { store, lookup } = fixture(t)
  assert.equal((await store.manage(create(), MAIN, lookup)).ok, true)
  for (let rev = 1; rev <= 31; rev++) {
    assert.equal((await store.manage(set(GLOBAL, rev % 2 === 1 ? B : A, rev, `set-${rev + 1}`), MAIN, lookup)).rev, rev + 1)
  }
  for (const limit of [1, undefined, 30]) {
    const result = await store.manage({ ...read(GLOBAL, 'history'), ...(limit === undefined ? {} : { limit }) }, MAIN, lookup)
    assert.equal(result.items.length, limit ?? 10)
    assert.equal(result.items[0].rev, 32)
    assert.equal(result.items.at(-1).rev, 33 - (limit ?? 10))
  }
})

test('empty, truncated, foreign, and over-new databases cannot be reset or modified', async (t) => {
  const { dir, memory, store, lookup, lookups } = fixture(t)
  const { DatabaseSync } = await import('node:sqlite')
  const file = pointerFileFor(memory)
  const checkUnchanged = async () => {
    const bytes = readFileSync(file)
    const files = readdirSync(dir)
    assert.deepEqual(await store.resolve(GLOBAL, MAIN, lookup), err('STORE_UNAVAILABLE'))
    assert.deepEqual(await store.manage(create(), MAIN, lookup), err('STORE_UNAVAILABLE'))
    assert.deepEqual(await store.manage(set(), MAIN, lookup), err('STORE_UNAVAILABLE'))
    assert.deepEqual(readFileSync(file), bytes)
    assert.deepEqual(readdirSync(dir), files)
  }
  for (const bytes of [Buffer.alloc(0), Buffer.from('{ invalid')]) {
    writeFileSync(file, bytes)
    await checkUnchanged()
  }
  rmSync(file)
  let sqlite = new DatabaseSync(file)
  sqlite.exec('PRAGMA user_version=1; CREATE TABLE foreign_data(key TEXT);')
  sqlite.close()
  await checkUnchanged()
  assert.deepEqual(lookups, [])
  rmSync(file)
  assert.equal((await store.manage(create(), MAIN, lookup)).ok, true)
  sqlite = new DatabaseSync(file)
  sqlite.exec('PRAGMA user_version=2;')
  sqlite.close()
  await checkUnchanged() // A v2 header alone is not a v2 database.
  sqlite = new DatabaseSync(file)
  sqlite.exec('PRAGMA user_version=3;')
  sqlite.close()
  await checkUnchanged()
  sqlite = new DatabaseSync(file)
  sqlite.exec('PRAGMA foreign_keys=OFF; PRAGMA user_version=1; DROP TABLE events;')
  sqlite.close()
  await checkUnchanged()
})

test('credential-shaped input refuses writes without storing or returning the matched text', async (t) => {
  const { dir, memory, store, lookup, lookups } = fixture(t)
  const synthetic = 'sk-' + 'syntheticfixture'.repeat(2)
  assert.deepEqual(await store.manage(create(`ptr:global/test/${synthetic}`), MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(await store.manage(create(GLOBAL, A, synthetic), MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(await store.manage({ ...create(), reason: `accidental ${synthetic}` }, MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(lookups, [])
  assert.equal((await store.manage(create(), MAIN, lookup)).ok, true)
  const file = pointerFileFor(memory)
  const original = readFileSync(file)
  assert.deepEqual(await store.manage({ ...set(), reason: synthetic }, MAIN, lookup), err('INVALID_ARGS'))
  assert.deepEqual(readFileSync(file), original)
  assert.equal((await store.manage(set(), MAIN, lookup)).rev, 2)
})

test('canonical sidecar path coalesces relative and directory aliases', (t) => {
  const { dir, memory } = fixture(t)
  const expected = pointerFileFor(memory)
  assert.equal(expected, `${memory}.pointers.sqlite`)
  assert.equal(pointerFileFor(relative(process.cwd(), memory)), expected)
  const actual = join(dir, 'actual')
  const alias = join(dir, 'alias')
  mkdirSync(actual)
  symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(pointerFileFor(join(alias, 'absent.json')), pointerFileFor(join(actual, 'absent.json')))
  assert.equal(dirname(expected), dir)
})
