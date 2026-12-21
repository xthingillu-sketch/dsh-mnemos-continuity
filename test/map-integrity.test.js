import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkMemoryIntegrity, collectCollection } from '../scripts/memory-integrity-check.mjs'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const CLI = fileURLToPath(new URL('../scripts/memory-integrity-check.mjs', import.meta.url))
const uid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const OLD = uid(1)
const NEW = uid(2)
const HOOK = uid(3)
const OTHER = uid(4)
const PLAIN = uid(5)
const ARCHIVED = uid(6)
const DELETED = uid(7)
const KNOW = uid(8)
const REF = 'ptr:global/window/recent'
const KNOWLEDGE = 'ptr:global/knowledge/index'
const ADMIN = { sessionId: 'session-test-maintainer', maintainer: true }
const win = (id, createdAt, tags = ['rolling-window'], extra = {}) => ({
  id, createdAt, tags, source: 'autobiography', layer: 'permanent', category: 'experience',
  summary: `线程窗口卡 ${id.slice(-4)}：下一步与验收判据`, ...extra,
})
const hook = (address = REF) => ({
  id: HOOK, summary: `每轮开始先 open 最近窗口：open:${address}；收尾滚动。`,
  source: 'autobiography', layer: 'permanent', category: 'identity', tags: ['identity-pointer'],
})
const fails = report => report.fails.map(item => item.code)
const warns = report => report.warns.map(item => item.code)

async function fixture(t, records) {
  const dir = await mkdtemp(fileURLToPath(new URL('./.map-integrity-', import.meta.url)))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }))
  const memory = join(dir, 'memory.json')
  const state = { records: [...records] }
  const put = async next => { state.records = [...next]; await writeFile(memory, JSON.stringify(next)) }
  await put(records)
  const db = new PointerStore(memory)
  const lookup = id => state.records.find(record => record.id === id)
  let sequence = 0
  const manage = args => db.manage({ opId: `map-op-${++sequence}`, ...args }, ADMIN, lookup)
  const createMap = id => manage({ action: 'create', id, type: 'map' })
  const putKey = (id, key, target, expectedKeyRev = 0) => manage({ action: 'put', id, key, target, expectedKeyRev })
  const removeKey = (id, key, expectedKeyRev) => manage({ action: 'remove', id, key, expectedKeyRev })
  const inspect = id => db.manage({ action: 'inspect', id }, ADMIN, lookup)
  const audit = () => checkMemoryIntegrity(memory)
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', timeout: 15000 })
  return { dir, memory, db, put, manage, createMap, putKey, removeKey, inspect, audit, cli, lookup }
}

test('live global Map directory is a valid window hook; CLI is read-only', async t => {
  const records = [win(OLD, 10), win(NEW, 20, ['recent-window', 'rolling-window'])]
  const x = await fixture(t, [...records, hook()])
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'thread-b', OLD)).ok, true)
  assert.equal((await x.putKey(REF, 'thread-a', NEW)).ok, true)
  const report = await x.audit()
  assert.deepEqual(fails(report), [])
  assert.deepEqual(warns(report), [])
  assert.equal(report.pointerRefs, 1)
  const sidecar = pointerFileFor(x.memory)
  const before = await Promise.all([readFile(x.memory), readFile(sidecar), readdir(x.dir)])
  const result = x.cli(x.memory, '--json')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const parsed = JSON.parse(result.stdout)
  assert.deepEqual(fails(parsed), [])
  assert.deepEqual(warns(parsed), [])
  assert.equal(parsed.pointerRefs, 1)
  assert.deepEqual(await Promise.all([readFile(x.memory), readFile(sidecar), readdir(x.dir)]), before, 'Map audit must not modify or add files')
})

test('global Map#key is a single live target; pinned, missing and wrong-typed keys fail closed', async t => {
  const records = [win(OLD, 10), win(NEW, 20, ['recent-window']), hook(`${REF}#thread-a`)]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  const put = await x.putKey(REF, 'thread-a', NEW)
  assert.equal(put.ok, true)
  assert.deepEqual(fails(await x.audit()), [])
  // Pinning the object revision while selecting a live key is still pinned.
  await x.put([records[0], records[1], hook(`${REF}@${put.rev}#thread-a`)])
  assert.deepEqual(fails(await x.audit()), ['F-pinned'])
  // A never-present key must not fall through to an empty directory or F-none.
  await x.put([records[0], records[1], hook(`${REF}#never-there`)])
  const missing = await x.audit()
  assert.deepEqual(fails(missing), ['A-ref', 'F-ref'])
  assert.match(missing.fails[0].msg, /KEY_MISSING/)
  // An ordinary Ref with #key is rejected by the store, not silently accepted.
  const legacy = 'ptr:global/window/legacy'
  assert.equal((await x.manage({ action: 'create', id: legacy, type: 'ref', target: OLD })).ok, true)
  await x.put([records[0], records[1], hook(`${legacy}#thread-a`)])
  const wrongType = await x.audit()
  assert.deepEqual(fails(wrongType), ['A-ref', 'F-ref'])
  assert.match(wrongType.fails[0].msg, /INVALID_REF/)
})

test('global Map#key in detail and non-hook summaries is checked as a single target', async t => {
  const records = [
    win(NEW, 20, ['recent-window']),
    { id: KNOW, createdAt: 5, tags: [], summary: '知识条目', source: 'internal', layer: 'permanent', category: 'other' },
    { id: OTHER, createdAt: 6, tags: [], source: 'internal', layer: 'permanent', category: 'other',
      summary: `知识索引：open:${KNOWLEDGE}#topic`, detail: '备注' },
    hook(`${REF}#thread-a`),
  ]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'thread-a', NEW)).ok, true)
  assert.equal((await x.createMap(KNOWLEDGE)).ok, true)
  assert.equal((await x.putKey(KNOWLEDGE, 'topic', KNOW)).ok, true)
  const ok = await x.audit()
  assert.deepEqual(fails(ok), [])
  assert.equal(ok.pointerRefs, 2)
  await x.put(records.map(record => record.id === OTHER
    ? { ...record, detail: `子主题：open:${KNOWLEDGE}#absent。` } : record))
  const missing = await x.audit()
  assert.deepEqual(fails(missing), ['A-ref'])
  assert.match(missing.fails[0].msg, /KEY_MISSING/)
  await x.put(records.map(record => record.id === OTHER ? { ...record, detail: '' } :
    record.id === KNOW ? { ...record, source: 'deprecated', supersededBy: NEW } : record))
  const deprecated = await x.audit()
  assert.deepEqual(fails(deprecated), ['A-deprecated'])
})

test('empty live directory fails and CLI leaves every file untouched', async t => {
  const x = await fixture(t, [win(NEW, 20), hook()])
  assert.equal((await x.createMap(REF)).ok, true)
  const report = await x.audit()
  assert.deepEqual(fails(report), ['F-empty'])
  assert.deepEqual(warns(report), [])
  const sidecar = pointerFileFor(x.memory)
  const before = await Promise.all([readFile(x.memory), readFile(sidecar), readdir(x.dir)])
  const result = x.cli(x.memory, '--json')
  assert.equal(result.status, 1, result.stderr || result.stdout)
  assert.deepEqual(fails(JSON.parse(result.stdout)), ['F-empty'])
  assert.deepEqual(await Promise.all([readFile(x.memory), readFile(sidecar), readdir(x.dir)]), before)
})

test('pinned directory and closed live directory: history stays readable but only a live hook passes', async t => {
  const records = [win(OLD, 10), win(NEW, 20), hook()]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'thread-a', NEW)).ok, true)
  const inspect = await x.inspect(REF)
  assert.equal(inspect.ok, true)
  await x.put([records[0], records[1], hook(`${REF}@${inspect.rev}`)])
  assert.deepEqual(fails(await x.audit()), ['F-pinned'])
  const closed = await x.manage({ action: 'close', id: REF, expectedRev: inspect.rev })
  assert.equal(closed.ok, true)
  await x.put(records)
  const liveClosed = await x.audit()
  assert.deepEqual(fails(liveClosed), ['A-ref', 'F-ref'])
  assert.match(liveClosed.fails[0].msg, /CLOSED/)
  // The pinned snapshot predates close and remains readable, yet cannot be a live hook.
  await x.put([records[0], records[1], hook(`${REF}@${inspect.rev}`)])
  assert.deepEqual(fails(await x.audit()), ['F-pinned'])
})

test('directory must cover the latest live window; stale built from an older valid card fails', async t => {
  const records = [win(OLD, 10), win(NEW, 20), hook()]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'old-thread', OLD)).ok, true)
  assert.deepEqual(fails(await x.audit()), ['F-stale'])
  assert.equal((await x.putKey(REF, 'new-thread', NEW)).ok, true)
  const ok = await x.audit()
  assert.deepEqual(fails(ok), [])
  assert.deepEqual(warns(ok), [])
})

test('duplicate targets and non-card or archived targets are rejected', async t => {
  const archived = win(ARCHIVED, 30, ['rolling-window', 'window-archive'])
  const records = [win(OLD, 10), win(NEW, 20), archived,
    { id: PLAIN, createdAt: 25, tags: ['recent-window'], source: 'internal', layer: 'permanent', category: 'other', summary: '普通记录' },
    hook()]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'main', NEW)).ok, true)
  assert.equal((await x.putKey(REF, 'old', OLD)).ok, true)
  const accepted = await x.audit()
  assert.deepEqual(fails(accepted), [], 'extra older active thread cards are allowed')
  const duplicate = await x.putKey(REF, 'alias', NEW)
  assert.equal(duplicate.ok, true)
  const dupReport = await x.audit()
  assert.deepEqual(fails(dupReport), ['F-dup'])
  const removed = await x.removeKey(REF, 'alias', duplicate.keyRev)
  assert.equal(removed.ok, true)
  assert.deepEqual(fails(await x.audit()), [])
  assert.equal((await x.putKey(REF, 'archived', ARCHIVED)).ok, true)
  const archivedReport = await x.audit()
  assert.deepEqual(fails(archivedReport), ['F-card'])
  assert.match(archivedReport.fails[0].msg, /键 archived/)
})

test('a layer-damaged newest window is not a valid thread card', async t => {
  const records = [win(NEW, 20), win(OLD, 10), hook()]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'main', NEW)).ok, true)
  // Same active record later loses its permanent layer: newest itself is invalid and the entry is not a card.
  await x.put([{ ...records[0], layer: 'cold' }, records[1], hook()])
  const report = await x.audit()
  assert.ok(fails(report).includes('F-window-layer'))
  assert.ok(fails(report).includes('F-card'))
})

test('entries whose target is missing or deprecated are reported with existing missing/deprecated codes', async t => {
  const deleted = win(DELETED, 15)
  const base = [win(NEW, 20), deleted, hook()]
  const x = await fixture(t, base)
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'main', NEW)).ok, true)
  assert.equal((await x.putKey(REF, 'gone', DELETED)).ok, true)
  assert.deepEqual(fails(await x.audit()), [])
  await x.put(base.filter(record => record.id !== DELETED))
  const missing = await x.audit()
  assert.deepEqual(fails(missing), ['F-missing'])
  assert.match(missing.fails[0].msg, /键 gone.*TARGET_MISSING/)
  await x.put([...base.slice(0, 1), { ...deleted, source: 'deprecated' }, base[2]])
  const deprecated = await x.audit()
  assert.deepEqual(fails(deprecated), ['F-deprecated'])
  assert.match(deprecated.fails[0].msg, /键 gone.*TARGET_DEPRECATED/)
})

test('walks every page: newest window only on the last page is still found', async t => {
  const fillers = Array.from({ length: 12 }, (_, i) => win(uid(100 + i), i + 1))
  const x = await fixture(t, [win(NEW, 20, ['recent-window']), ...fillers, hook()])
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'new', NEW)).ok, true)
  for (let i = 0; i < fillers.length; i += 1) {
    assert.equal((await x.putKey(REF, `filler-${i}`, fillers[i].id)).ok, true)
  }
  // Prove the fixture really puts the newest window beyond page one of the default 10.
  const first = await x.db.resolve(REF, ADMIN, x.lookup)
  assert.equal(first.ok, true)
  assert.equal(first.kind, 'collection')
  assert.equal(first.hasMore, true)
  assert.equal(first.items.some(item => item.targetId === NEW), false)
  const report = await x.audit()
  assert.deepEqual(fails(report), [])
  assert.deepEqual(warns(report), [])
})

test('walks to the last page to catch a bad card that is not on page one', async t => {
  const fillers = Array.from({ length: 12 }, (_, i) => win(uid(200 + i), i + 1))
  const records = [win(NEW, 20), ...fillers,
    { id: PLAIN, createdAt: 3, tags: [], source: 'internal', layer: 'permanent', category: 'other', summary: '不是线程卡' },
    hook()]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  // Put the bad key first so update order places it on the last page.
  assert.equal((await x.putKey(REF, 'zz-bad', PLAIN)).ok, true)
  for (let i = 0; i < fillers.length; i += 1) {
    assert.equal((await x.putKey(REF, `filler-${i}`, fillers[i].id)).ok, true)
  }
  assert.equal((await x.putKey(REF, 'new', NEW)).ok, true)
  const first = await x.db.resolve(REF, ADMIN, x.lookup)
  assert.equal(first.ok, true)
  assert.equal(first.hasMore, true)
  assert.equal(first.items.some(item => item.key === 'zz-bad'), false)
  assert.equal(first.items.some(item => item.targetId === NEW), true)
  const report = await x.audit()
  assert.deepEqual(fails(report), ['F-card'])
  assert.match(report.fails[0].msg, /键 zz-bad/)
})

test('two live hooks routed to the same Map directory are still a duplicate entry', async t => {
  const records = [win(NEW, 20), hook()]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(REF)).ok, true)
  assert.equal((await x.putKey(REF, 'thread-a', NEW)).ok, true)
  const second = { ...hook(), id: OTHER, summary: `另一个最近窗口入口 open:${REF}。` }
  await x.put([...records, second])
  assert.deepEqual(fails(await x.audit()), ['F-multi'])
})

test('audit refuses session-owned Map directories and keys without using the owner session', async t => {
  const sessionRef = 'ptr:session/private/window'
  const records = [win(NEW, 20), hook(sessionRef)]
  const x = await fixture(t, records)
  assert.equal((await x.createMap(sessionRef)).ok, true)
  assert.equal((await x.putKey(sessionRef, 'thread', NEW)).ok, true)
  const byBase = await x.audit()
  assert.deepEqual(fails(byBase), ['A-ref', 'F-ref'])
  assert.match(byBase.fails[0].msg, /UNAVAILABLE/)
  await x.put([records[0], hook(`${sessionRef}#thread`)])
  const byKey = await x.audit()
  assert.deepEqual(fails(byKey), ['A-ref', 'F-ref'])
  assert.match(byKey.fails[0].msg, /UNAVAILABLE/)
})

const item = key => ({ key, keyRev: 1, rev: 2, targetId: NEW })
const page = (over = {}) => ({ ok: true, kind: 'collection', pointerId: 'pointer-1', rev: 4, mode: 'live', items: [], hasMore: false, ...over })
const fakeDb = pages => {
  const calls = []
  return {
    calls,
    resolve: async (...args) => { calls.push(args); return pages.shift() },
  }
}

test('collectCollection pins page header and cursor: missing, looping, mismatched or invalid pages fail', async () => {
  const lookup = () => undefined
  const first = page({ items: [item('a')], hasMore: true })
  const missingCursor = await collectCollection(REF, ADMIN, lookup, fakeDb([]), first)
  assert.equal(missingCursor.ok, false)
  assert.equal(missingCursor.code, 'INCOMPLETE_PAGE')
  assert.match(missingCursor.message, /nextCursor/)

  const loopDb = fakeDb([page({ items: [item('b')], hasMore: true, nextCursor: 'c1' })])
  const loop = await collectCollection(REF, ADMIN, lookup, loopDb, page({ items: [item('a')], hasMore: true, nextCursor: 'c1' }))
  assert.equal(loop.ok, false)
  assert.match(loop.message, /循环|重复/)

  for (const [label, next, pattern] of [
    ['rev', page({ items: [item('b')], rev: 5 }), /不一致/],
    ['pointerId', page({ items: [item('b')], pointerId: 'pointer-2' }), /不一致/],
    ['mode', page({ items: [item('b')], mode: 'pinned' }), /不一致/],
    ['kind', page({ items: [item('b')], kind: 'item' }), /页头/],
    ['failure', { ok: false, code: 'BUSY' }, /页头/],
    ['duplicate key', page({ items: [item('a')] }), /重复键/],
    ['bad item', page({ items: [{ key: 'b' }] }), /无效条目/],
  ]) {
    const db = fakeDb([next])
    const result = await collectCollection(REF, ADMIN, lookup, db, page({ items: [item('a')], hasMore: true, nextCursor: 'c1' }))
    assert.equal(result.ok, false, label)
    assert.equal(result.code, 'INCOMPLETE_PAGE', label)
    assert.match(result.message, pattern, label)
    assert.deepEqual(db.calls[0].slice(0, 1), [REF], label)
    assert.deepEqual(db.calls[0][3], { cursor: 'c1' }, label)
  }
})

test('collectCollection accepts a complete multi-page snapshot and ignores summary truncation', async () => {
  const lookup = () => undefined
  const db = fakeDb([page({ items: [item('b')], truncated: true })])
  const merged = await collectCollection(REF, ADMIN, lookup, db, page({ items: [item('a')], hasMore: true, nextCursor: 'c1' }))
  assert.equal(merged.ok, true)
  assert.equal(merged.kind, 'collection')
  assert.equal(merged.pages, 2)
  assert.equal(merged.truncated, true)
  assert.deepEqual(merged.items.map(entry => entry.key), ['a', 'b'])
  assert.deepEqual(db.calls[0][3], { cursor: 'c1' })
})

test('collectCollection bounds a directory that never stops claiming another page', async () => {
  let n = 0
  const db = { resolve: async () => {
    n += 1
    return page({ items: [item(`k${n}`)], hasMore: true, nextCursor: `cursor-${n}` })
  } }
  const result = await collectCollection(REF, ADMIN, () => undefined, db, page({ items: [item('k0')], hasMore: true, nextCursor: 'cursor-0' }))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'INCOMPLETE_PAGE')
  assert.match(result.message, /1000 页/)
  assert.ok(n <= 1000)
})
