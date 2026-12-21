import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { TaskLogStore } from '../src/task-log.js'
import { taskLogFileFor } from '../src/task-log-db.js'

// During release checks, load the actual P2 writer only from the independently verified candidate.
async function previous(t) {
  const root = process.env.MNEMOS_P2_ROOT
  if (!root) {
    t.diagnostic('current writer; no external baseline supplied')
    return { MemoryStore, PointerStore }
  }
  const source = join(root, 'src')
  const packageHash = createHash('sha256').update(await readFile(join(root, 'package.json'))).digest('hex')
  assert.equal(packageHash, 'b96ca6828421fba636ade7504d7d53cc4d6b7d21d68d03ce03debfe9f7d4d13f')
  const sha = createHash('sha256')
  const files = (await readdir(source, {recursive:true})).filter(f => f.endsWith('.js'))
    .map(f => f.replaceAll('\\','/')).sort()
  for (const file of files) sha.update(file).update(await readFile(join(source,file)))
  assert.equal(sha.digest('hex'), 'eb3503ab53f691d18b92d967014f450cba249e0457a466ce5d78489ab789fd69')
  const load = file => import(pathToFileURL(join(source,file)).href)
  t.diagnostic('verified P2 module tree; actual Map writer and pre-Log graph close')
  return { MemoryStore:(await load('store.js')).MemoryStore, PointerStore:(await load('pointer-store.js')).PointerStore }
}

test('independent log storage does not upgrade Map; even a pre-Log graph close fences subsequent posts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mnemos-p3-interoperability-'))
  t.after(() => rm(root, {recursive:true,force:true,maxRetries:8,retryDelay:100}))
  const file = join(root, 'memory.json')
  const prior = await previous(t)
  const writer = new prior.MemoryStore(file)
  const sessionId = 'local-owner'
  const actor = {sessionId,maintainer:true}
  const {taskId,graphId} = await writer.openTask({sessionId,goal:'synthetic interoperability'})
  const card = await writer.remember({sessionId,taskId,summary:'P2 card',content:'kept text'})
  const previousMap = new prior.PointerStore(file)
  const id = 'ptr:global/interoperability'
  const writeMap = async args => previousMap.manage({id,...args},actor,(await writer.readPointerView()).lookup)
  assert.equal((await writeMap({action:'create',type:'map',opId:'map'})).rev,1)
  const put = {action:'put',opId:'put',key:'original',expectedKeyRev:0,target:card.id}
  assert.equal((await writeMap(put)).keyRev,1)
  const v2 = await readFile(pointerFileFor(file))
  const store = new MemoryStore(file)
  await store.ensureLoaded()
  const logs = new TaskLogStore(store)
  const address = `ptr:task/${taskId}/discussion`
  const act = args => logs.manage({id:address,...args},sessionId)
  assert.equal((await act({action:'create',type:'log',opId:'thread'})).rev,1)
  assert.equal((await act({action:'append',target:card.id,opId:'post'})).seq,1)
  assert.deepEqual(await readFile(pointerFileFor(file)),v2)
  assert.equal((await writeMap({...put,opId:'second',expectedKeyRev:1})).keyRev,2)
  const saved = await readFile(pointerFileFor(file))
  const closed = await writer.closeTask({sessionId,taskId,conclusion:'pre-Log close'})
  assert.equal(closed.ok,true,JSON.stringify(closed))
  if (prior.MemoryStore !== MemoryStore) assert(!Object.hasOwn(closed,'discussion'))
  const denied = await act({action:'append',target:card.id,replyTo:1,opId:'late'})
  assert.equal(denied.code,'CLOSED',JSON.stringify(denied))
  const cold = new MemoryStore(file)
  await cold.ensureLoaded()
  const page = await new TaskLogStore(cold).resolve(address,sessionId)
  assert.equal(page.throughSeq,1,JSON.stringify(page))
  assert.equal(page.closed,true)
  assert.equal((await cold.open(graphId)).task.id,taskId)
  const link = await new PointerStore(file).resolve(id+'@2#original',actor,(await cold.readPointerView()).lookup)
  assert.equal(link.targetId,card.id)
  assert.equal(link.keyRev,1)
  assert.deepEqual(await readFile(pointerFileFor(file)),saved)
})

test('legacy private Log and new shared Log coexist; failed create publishes neither its row nor visibility', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mnemos-log-sharing-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const memory = join(root, 'memory.json')
  const sidecar = taskLogFileFor(memory)
  const owner = 'owner', reader = 'outsider', worker = 'worker'
  const legacyRoot = process.env.MNEMOS_P4_ROOT
  const legacyLoad = file => import(pathToFileURL(join(legacyRoot, 'src', file)).href)
  const PriorStore = legacyRoot ? (await legacyLoad('store.js')).MemoryStore : MemoryStore
  const PriorLog = legacyRoot ? (await legacyLoad('task-log.js')).TaskLogStore : TaskLogStore
  const priorStore = new PriorStore(memory)
  const priorLog = new PriorLog(priorStore)
  const discussion = taskId => `ptr:task/${taskId}/discussion`
  const create = id => ({ action: 'create', id, type: 'log', opId: 'create' })
  const writeCard = (store, taskId) => store.remember({ sessionId: owner, taskId, tags: [`task:${taskId}`],
    summary: 'synthetic discussion text', content: 'synthetic discussion detail' })
  const append = (id, target, opId = 'post') => ({ action: 'append', id, target, opId })
  const denied = { ok: false, code: 'UNAVAILABLE' }
  const oldTask = await priorStore.openTask({ sessionId: owner, goal: 'legacy discussion', assignments: [{ id: 'w', task: 'worker' }] })
  assert.equal((await priorStore.updateTask({ taskId: oldTask.taskId, assign: 'w', status: 'pending', sessionId: owner, workerSessionId: worker })).ok, true)
  const oldId = discussion(oldTask.taskId)
  const oldCard = await writeCard(priorStore, oldTask.taskId)
  const oldHead = await priorLog.manage(create(oldId), owner)
  assert.equal(oldHead.ok, true)
  assert.equal((await priorLog.manage(append(oldId, oldCard.id), owner)).seq, 1)
  const { DatabaseSync } = await import('node:sqlite')
  if (!legacyRoot) {
    // Exact v1 schema and rows: the two established tables unchanged, no marker table.
    const db = new DatabaseSync(sidecar)
    try { db.exec('BEGIN; DROP TABLE log_sharing; PRAGMA user_version=1; COMMIT;') } finally { db.close() }
  } else {
    assert.deepEqual(await priorLog.resolve(oldId, reader), denied)
    t.diagnostic('isolated P4 writer generated the temporary v1 sidecar')
  }
  const format = () => {
    const db = new DatabaseSync(sidecar, { readOnly: true })
    try { return db.prepare('PRAGMA user_version').get().user_version } finally { db.close() }
  }
  assert.equal(format(), 1)
  const store = new MemoryStore(memory)
  const logs = new TaskLogStore(store)
  assert.equal((await logs.resolveRecord(oldId + '#1', worker)).record.detail, oldCard.detail)
  const oldExtra = await logs.manage(append(oldId, oldCard.id, 'legacy-extra'), owner)
  assert.equal(oldExtra.seq, 2)
  assert.equal(format(), 1, 'legacy append does not upgrade')
  const oldPage = await logs.resolve(oldId, worker, { limit: 1 })
  assert.equal(oldPage.hasMore, true)
  assert.deepEqual(await logs.resolve(oldId, reader, { cursor: oldPage.nextCursor }), denied)
  assert.deepEqual(await logs.manage(create(oldId), owner), oldHead)
  assert.equal(format(), 1, 'legacy create replay does not upgrade')

  const newTask = await store.openTask({ sessionId: owner, goal: 'new same-store discussion' })
  const newId = discussion(newTask.taskId)
  const req = create(newId)
  const initial = await readFile(sidecar)
  const original = store._readPointerView
  let failedAfterStaging = false
  store._readPointerView = async () => {
    const view = await original.call(store)
    let checked = 0
    return { ...view, check() {
      view.check()
      if (++checked === 3) {
        failedAfterStaging = true
        throw new Error('synthetic failure after staging creation and visibility')
      }
    } }
  }
  try { assert.deepEqual(await logs.manage(req, owner), { ok: false, code: 'STORE_UNAVAILABLE' }) }
  finally { store._readPointerView = original }
  assert.equal(failedAfterStaging, true)
  assert.equal(format(), 1)
  assert.deepEqual(await readFile(sidecar), initial)
  assert.deepEqual(await logs.resolve(newId, reader), denied)
  assert.deepEqual(await logs.manage(req, reader), denied)
  assert.equal(format(), 1, 'outsider create does not upgrade')

  const newHead = await logs.manage(req, owner)
  assert.equal(newHead.ok, true)
  assert.equal(format(), 2)
  const card = await writeCard(store, newTask.taskId)
  assert.deepEqual(await logs.manage(append(newId, card.id), reader), denied)
  assert.equal((await logs.manage(append(newId, card.id), owner)).seq, 1)
  const cold = new TaskLogStore(new MemoryStore(memory))
  assert.deepEqual(await cold.manage(req, owner), newHead)
  assert.equal((await cold.resolveRecord(newId + '@2#1', reader)).record.detail, card.detail)
  assert.deepEqual(await cold.resolveRecord(newId + '#1', undefined), denied)
  assert.deepEqual(await cold.resolve(oldId, reader), denied)
  assert.deepEqual(await cold.resolveRecord(oldId + '@2#1', reader), denied)
  assert.deepEqual(await cold.resolve(oldId, reader, { cursor: oldPage.nextCursor }), denied)
  assert.equal((await cold.resolve(oldId, worker, { cursor: oldPage.nextCursor })).items[0].targetId, oldCard.id)
  assert.equal((await cold.manage({ action: 'close', id: oldId, expectedRev: 3, opId: 'seal' }, owner)).closed, true)
  assert.equal((await cold.resolve(oldId, worker)).closed, true)
  assert.deepEqual(await cold.resolve(oldId, reader), denied)
  assert.equal((await cold.manage({ action: 'close', id: newId, expectedRev: 2, opId: 'seal' }, owner)).closed, true)
  assert.equal((await cold.resolve(newId, reader)).closed, true)
  assert.deepEqual(await cold.manage(append(newId, card.id, 'after-seal'), reader), denied)
  if (legacyRoot) assert.deepEqual(await priorLog.resolve(oldId, owner), { ok: false, code: 'STORE_UNAVAILABLE' })
})
