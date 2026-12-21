import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PointerStore } from '../src/pointer-store.js'
import { MemoryStore } from '../src/store.js'

const sessionId = 'evidence-owner'
const actor = { sessionId, maintainer: true }
const base = 'ptr:global/evidence/catalog'
const ref = 'ptr:global/evidence/ref'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-map-evidence-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }))
  const file = join(dir, 'memory.json')
  const store = new MemoryStore(file, { lockRetries: 0 })
  const pointers = new PointerStore(file)
  const { taskId, graphId } = await store.openTask({ sessionId, goal: 'check evidence' })
  const owner = { sessionId, taskId }
  const rec = (detail, other = {}) => store.remember({ ...owner, summary: `title ${detail}`, content: detail, ...other })
  const manage = async (args, as = actor) => {
    const result = await pointers.manage(args, as, (await store.readPointerView()).lookup)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
  }
  const map = () => manage({ id: base, action: 'create', type: 'map', opId: 'create-map' })
  const put = (key, target, expectedKeyRev = 0) => manage({ id: base, action: 'put', key, target, expectedKeyRev, opId: `put-${key}-${expectedKeyRev}` })
  const createRef = target => manage({ id: ref, action: 'create', type: 'ref', target, opId: 'create-ref' })
  const done = (memoryId, extra) => store.appendTaskDone({ ...owner, memoryId, text: 'milestone', ...extra })
  const cite = (ids, extra) => store.citeTaskMemories({ ...owner, ids, why: 'dependency', ...extra })
  return { file, store, pointers, taskId, graphId, owner, rec, manage, map, put, createRef, done, cite }
}

const evidenceLines = detail => detail.split('\n').filter(line => line.includes('固定证据'))
const ok = receipt => assert.equal(receipt.ok, true, JSON.stringify(receipt))

test('Map and Ref pin original IDs/versions without ever re-resolving or copying body', async t => {
  const f = await fixture(t)
  const b = await f.rec('original distinct evidence body', { source: 'external' })
  const c = await f.rec('replacement distinct evidence body')
  const other = await f.rec('outside the cited task', { taskId: null })
  const map = await f.map()
  const r = await f.createRef(b.id)
  const k = await f.put('primary', b.id)
  await f.put('secondary', other.id) // #primary is resolved at the whole directory snapshot, not rev k.rev.
  ok(await f.done(`${base}#primary`))
  ok(await f.cite([`${ref}@1`, `${base}@${k.rev}#primary`]))
  const captured = (await f.store.open(f.graphId)).task
  const e = captured.done[0].evidence
  assert.deepEqual(e, { pointerId: map.pointerId, rev: k.rev + 1, key: 'primary', keyRev: 1,
    targetId: b.id, targetVersion: b.version, digest: e.digest })
  assert.match(e.digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(captured.uses[0].evidence, { pointerId: r.pointerId, rev: 1, targetId: b.id, targetVersion: b.version, digest: e.digest })
  assert.deepEqual(captured.uses[1].evidence, { ...e, rev: k.rev })
  assert.ok([...captured.done, ...captured.uses].every(entry => entry.id === b.id))
  assert.equal(JSON.stringify(captured).includes(b.detail), false)
  assert.equal((await f.cite([`${base}@${k.rev}#primary`, `${base}@${k.rev + 1}#primary`])).added, 1)
  assert.equal((await f.cite([`${base}@${k.rev}#primary`, `${base}@${k.rev + 1}#primary`])).skipped, 2)
  await f.put('primary', c.id, 1)
  await f.manage({ id: ref, action: 'set', target: c.id, expectedRev: 1, opId: 'retarget-ref' })

  // Reopened graph must work with no pointer DB lookup whatsoever.
  let read = await new MemoryStore(f.file).readPointerView()
  let graph = read.project(read.lookup(f.graphId))
  const check = (status, value = graph) => {
    assert.equal(value.task.done[0].evidence.targetId, b.id)
    for (const line of evidenceLines(value.detail)) {
      assert.ok(line.includes(status), line)
      assert.ok(line.includes(b.id), line)
      assert.ok(line.includes('［外部］'), line)
      assert.equal(line.includes(c.id), false)
    }
    assert.ok(evidenceLines(value.detail).length >= 3)
    assert.equal(JSON.stringify(value).includes(b.detail), false)
  }
  check('TARGET_OK')
  const external = new MemoryStore(f.file)
  await external.ensureLoaded()
  const target = external.memories.get(b.id)
  target.layer = 'cold'
  target.recency += 50
  target.version += 1
  await external.save()
  check('TARGET_OK', await f.store.open(f.graphId))
  target.detail = 'edited body, never copied'
  await external.save() // Simulate an edit that forgot to increment version.
  check('TARGET_CHANGED', await f.store.open(f.graphId))
  target.supersededBy = c.id
  target.source = 'deprecated'
  await external.save()
  check('TARGET_DEPRECATED', await f.store.open(f.graphId))
  const before = await readFile(f.file, 'utf8')
  await writeFile(external.tombstonePath, JSON.stringify({ [b.id]: Date.now() }))
  check('TARGET_MISSING', await f.store.open(f.graphId)) // Only the tombstone file changes.
  assert.equal(await readFile(f.file, 'utf8'), before)
  await external.delete(b.id)
  check('TARGET_MISSING', await f.store.open(f.graphId))
})

test('invalid, private, forged, unauthorized and mixed evidence batches leave graph and disk alone', async t => {
  const f = await fixture(t)
  const b = await f.rec('legitimate body')
  const other = await f.rec('another task', { taskId: null })
  await f.map()
  await f.put('primary', b.id)
  await f.put('outside', other.id)
  await f.put('graph', f.graphId)
  await f.createRef(b.id)
  const privateId = 'ptr:session/private-sensitive-name'
  await f.manage({ id: privateId, action: 'create', type: 'ref', target: b.id, opId: 'create-private' })
  const before = await readFile(f.file, 'utf8')
  const local = structuredClone(f.store.findOpenTask(f.taskId))
  for (const [call, code] of [
    [() => f.done(`${privateId}@1`), 'UNAVAILABLE'],
    [() => f.done('ptr:task/t/shadow@1'), 'UNAVAILABLE'],
    [() => f.done(`${base}#..`), 'INVALID_REF'],
    [() => f.done(`${base}@2`), 'TYPE_MISMATCH'],
    [() => f.done(`${base}#outside`), '不属于'],
    [() => f.done(ref), 'PRECONDITION_REQUIRED'],
    [() => f.done(`${base}#primary`, { evidence: { targetId: b.id } }), 'INVALID_ARGS'],
    [() => f.done(`${base}#primary`, { sessionId: 'non-owner' }), '单写者'],
    [() => f.cite([b.id, `${base}#primary`, `${privateId}@1`]), 'UNAVAILABLE'],
    [() => f.cite(['skill:ordinary', `${base}#primary`, `${base}#graph`]), 'links'],
    [() => f.cite([b.id, { evidence: {} }]), 'INVALID_ARGS'],
  ]) {
    const response = await call()
    assert.equal(response.ok, false, JSON.stringify(response))
    assert.ok(response.reason.includes(code), response.reason)
    assert.equal(response.reason.includes('private-sensitive-name'), false)
    assert.equal(await readFile(f.file, 'utf8'), before)
    assert.deepEqual(f.store.findOpenTask(f.taskId), local)
  }
  ok(await f.cite([b.id, `${base}#primary`, 'skill:ordinary']))
  assert.equal((await f.cite([b.id, `${base}#primary`, 'skill:ordinary'])).skipped, 3)
})

test('stale readers and failed graph CAS do not overwrite newly pinned history', async t => {
  const f = await fixture(t)
  const b = await f.rec('target')
  await f.map()
  await f.put('primary', b.id)
  const stale = new MemoryStore(f.file)
  await stale.ensureLoaded()
  ok(await f.done(`${base}#primary`))
  const before = await readFile(f.file, 'utf8')
  assert.equal((await stale.open(f.graphId)).task.done[0].evidence.targetId, b.id)
  assert.equal(await readFile(f.file, 'utf8'), before)
  const snapshot = structuredClone(stale.findOpenTask(f.taskId))
  assert.equal((await stale.citeTaskMemories({ ...f.owner, ids: [`${base}#primary`, 'skill:old-writer'] })).ok, false)
  assert.deepEqual(stale.findOpenTask(f.taskId), snapshot)
  assert.equal(await readFile(f.file, 'utf8'), before)
  const uncommittedGraph = { ...snapshot, id: 'local-only-graph' }
  stale.memories.set(uncommittedGraph.id, uncommittedGraph)
  assert.equal(await stale.open(uncommittedGraph.id), null)
  assert.equal(await readFile(f.file, 'utf8'), before)
})

test('locked or failed graph writes do not publish staged evidence; close preserves only cited scratch', async t => {
  const f = await fixture(t)
  const b = await f.rec('keep me', { tags: ['scratch'] })
  const trash = await f.rec('discard me', { tags: ['scratch'] })
  await f.map()
  await f.put('primary', b.id)
  const before = await readFile(f.file, 'utf8')
  const local = structuredClone(f.store.findOpenTask(f.taskId))
  await writeFile(f.store.lockPath, '{}')
  try { assert.equal((await f.done(`${base}#primary`)).ok, false) } finally { await rm(f.store.lockPath) }
  await mkdir(`${f.file}.tmp`) // The atomic writer cannot open a directory as a file.
  try { assert.equal((await f.done(`${base}#primary`)).ok, false) } finally { await rm(`${f.file}.tmp`, { recursive: true, maxRetries: 5, retryDelay: 30 }) }
  assert.equal(await readFile(f.file, 'utf8'), before)
  assert.deepEqual(f.store.findOpenTask(f.taskId), local)
  ok(await f.done(`${base}#primary`))
  const close = await f.store.closeTask({ ...f.owner, conclusion: 'done' })
  ok(close)
  assert.equal(close.keptScratch, 1)
  assert.deepEqual(close.discarded.items.map(x => x.id), [trash.id])
  const cold = new MemoryStore(f.file)
  await cold.ensureLoaded()
  const graph = await cold.open(f.graphId)
  assert.match(graph.detail, /TARGET_OK/)
  assert.equal(graph.task.done[0].evidence.targetId, b.id)
  assert.ok(cold.memories.has(b.id))
  assert.equal(cold.memories.has(trash.id), false)
  assert.equal((await cold.appendTaskDone({ ...f.owner, memoryId: `${base}#primary`, text: 'after close' })).ok, false)
})

test('a second graph can fix scratch between the first graph planning and committing close', async t => {
  const f = await fixture(t)
  const keep = await f.rec('shared scratch', { tags: ['scratch'] })
  const trash = await f.rec('unreferenced scratch', { tags: ['scratch'] })
  await f.createRef(keep.id)
  const b = new MemoryStore(f.file)
  const second = { sessionId: 'second-owner', goal: 'cite shared scratch' }
  const other = await b.openTask(second)
  await f.store.refreshFromDisk()
  const save = f.store.save.bind(f.store)
  let raced = false
  f.store.save = async patch => {
    if (!raced && patch?.graph?.id === f.graphId) {
      raced = true
      ok(await b.citeTaskMemories({ ...second, taskId: other.taskId, ids: [`${ref}@1`] }))
    }
    return save(patch)
  }
  const closed = await f.store.closeTask({ ...f.owner, conclusion: 'finished' })
  ok(closed)
  assert.ok(raced)
  assert.equal(closed.keptScratch, 1)
  assert.deepEqual(closed.discarded.items.map(x => x.id), [trash.id])
  const cold = new MemoryStore(f.file)
  await cold.ensureLoaded()
  assert.ok(cold.memories.has(keep.id))
  assert.ok(!cold.memories.has(trash.id))
  const otherGraph = await cold.open(other.graphId)
  assert.equal(otherGraph.task.uses[0].evidence.targetId, keep.id)
  assert.match(otherGraph.detail, /TARGET_OK/)
  await cold.delete(keep.id) // Explicit hard delete, not automatic cleanup.
  assert.match((await b.open(other.graphId)).detail, /TARGET_MISSING/)
})

test('validation pruning preserves newly fixed evidence and checks the current disk set', async t => {
  const f = await fixture(t)
  const cited = await f.rec('fixed validation', { source: 'validation' })
  const trash = await f.rec('ordinary expired validation', { source: 'validation' })
  await f.createRef(cited.id)
  const stale = new MemoryStore(f.file)
  await stale.ensureLoaded()
  ok(await f.cite([`${ref}@1`]))
  const result = await stale.pruneValidation({ keepRecent: 0, keepMs: 0, now: Date.now() + 1000, audit: false })
  assert.deepEqual(result, { scanned: 2, deleted: 1, kept: 1, auditFile: null })
  assert.ok(stale.memories.has(cited.id))
  assert.ok(!stale.memories.has(trash.id))
  assert.match((await f.store.open(f.graphId)).detail, /TARGET_OK/)
})

test('automatic cleanup wins before pending evidence commit and leaves no accepted stale edge', async t => {
  const f = await fixture(t)
  const record = await f.rec('expired before citation commit', { source: 'validation' })
  await f.createRef(record.id)
  const before = structuredClone(f.store.findOpenTask(f.taskId))
  const save = f.store.save.bind(f.store)
  let pruned = false
  f.store.save = async patch => {
    if (patch?.taskEvidence?.length && !pruned) {
      const cleanup = await new MemoryStore(f.file).pruneValidation({ keepRecent: 0, keepMs: 0, audit: false })
      assert.equal(cleanup.deleted, 1)
      pruned = true
    }
    return save(patch)
  }
  assert.equal((await f.cite([`${ref}@1`, 'skill:must-not-persist'])).ok, false)
  assert.ok(pruned)
  assert.deepEqual(f.store.findOpenTask(f.taskId), before)
  assert.deepEqual((await f.store.open(f.graphId)).task.uses, [])
})

for (const which of ['memory', 'tombstones']) {
  test(`failed ${which} write does not claim or expose an automatic deletion`, async t => {
    const f = await fixture(t)
    const target = await f.rec('ordinary validation', { source: 'validation' })
    const before = await readFile(f.file, 'utf8')
    const broken = `${which === 'memory' ? f.file : f.store.tombstonePath}.tmp`
    await mkdir(broken)
    const result = await f.store.pruneValidation({ keepRecent: 0, keepMs: 0, audit: false })
    assert.deepEqual(result, { scanned: 1, deleted: 0, kept: 1, auditFile: null })
    assert.equal(await readFile(f.file, 'utf8'), before)
    assert.ok((await f.store.readPointerView()).lookup(target.id))
    assert.ok(f.store.memories.has(target.id))
  })
}

test('stale expiration cannot overwrite committed evidence and clean expiration preserves it', async t => {
  const f = await fixture(t)
  const record = await f.rec('scratch through timeout', { tags: ['scratch'] })
  await f.createRef(record.id)
  const stale = new MemoryStore(f.file)
  await stale.ensureLoaded()
  ok(await f.done(`${ref}@1`))
  assert.equal((await stale.expireTask({ taskId: f.taskId })).ok, false)
  ok(await f.store.expireTask({ taskId: f.taskId }))
  const read = await stale.open(f.graphId)
  assert.match(read.detail, /未收尾（已归档）/)
  assert.match(read.detail, /TARGET_OK/)
  assert.equal(read.task.done[0].evidence.targetId, record.id)
})
