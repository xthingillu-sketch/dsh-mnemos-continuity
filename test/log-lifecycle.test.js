import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryStore } from '../src/store.js'
import { TaskLogStore } from '../src/task-log.js'
import { taskLogFileFor } from '../src/task-log-db.js'
import { acquireLock, releaseLock } from '../src/store-lock.js'

const sessionId = 'lifecycle-owner'
const rmOpts = { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }
const ok = result => (assert.equal(result.ok, true, JSON.stringify(result)), result)
const rejected = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result))
  if (code) assert.equal(result.code, code, JSON.stringify(result))
  return result
}

async function fixture(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mnemos-log-lifecycle-'))
  t.after(() => rm(dir, rmOpts))
  const file = join(dir, 'memory.json')
  const store = new MemoryStore(file, { lockRetries: 0 })
  const open = ok(await store.openTask({ sessionId, goal: 'lifecycle fixture', ...opts }))
  const { taskId, graphId } = open
  const id = `ptr:task/${taskId}/discussion`
  const logs = new TaskLogStore(store)
  const manage = (args, from = sessionId) => logs.manage({ ...args, id }, from)
  const create = () => manage({ action: 'create', type: 'log', opId: 'make-log' })
  const append = (target, opId) => manage({ action: 'append', target, opId })
  const rec = (summary, tags = [], extra = {}) => store.remember({
    sessionId, taskId, tags, summary, content: `private body: ${summary}`, ...extra,
  })
  const close = (extra = {}) => store.closeTask({ taskId, sessionId, conclusion: 'checked', ...extra })
  const expire = (extra = {}) => store.expireTask({ taskId, ...extra })
  const cite = ids => store.citeTaskMemories({ taskId, sessionId, ids, why: 'analysis evidence' })
  const done = memoryId => store.appendTaskDone({ taskId, sessionId, memoryId, text: 'a milestone' })
  const diskGraph = async () => (await new MemoryStore(file).readPointerView()).lookup(graphId)
  return { store, file, logs, id, taskId, graphId, rec, create, close, expire, cite, done, manage, append, diskGraph }
}

test('no Log: close and expiry leave no discussion metadata and do not create SQLite', async t => {
  for (const mode of ['close', 'expire']) {
    const f = await fixture(t)
    assert.equal(Object.hasOwn(ok(await f[mode]()), 'discussion'), false)
    assert.equal(Object.hasOwn((await f.diskGraph()).task, 'discussion'), false)
    await assert.rejects(readFile(taskLogFileFor(f.file)), { code: 'ENOENT' })
  }
})

test('without a passed required gate or the main lock, normal close leaves Log writable', async t => {
  const f = await fixture(t, { reviewGates: [{ id: 'R1', stage: 'final', criteria: 'independent pass' }] })
  const evidence = await f.rec('signed approval is separate')
  ok(await f.create())
  assert.equal((await f.close()).reviewPlanStatus, 'proposed')
  const act = (action, as, extra = {}) => f.store.taskGate({ taskId: f.taskId, action, sessionId: as, ...extra })
  ok(await act('assign-reviewer', sessionId, { reviewerSessionId: 'reviewer' }))
  const planVersion = f.store.findOpenTask(f.taskId).task.review.planVersion
  ok(await act('approve-plan', 'reviewer', { planVersion }))
  ok(await act('submit', sessionId, { gateId: 'R1', claims: 'candidate' }))
  assert.equal((await f.close()).blockedGates[0].id, 'R1')
  ok(await f.append(evidence.id, 'still-writable'))
  const submissionId = f.store.findOpenTask(f.taskId).task.review.gates[0].submissionId
  ok(await act('verdict', 'reviewer', { gateId: 'R1', verdict: 'pass', submissionId }))
  assert.equal((await acquireLock(f.file, { retries: 0 })).ok, true)
  try { rejected(await f.close()) } finally { await releaseLock(f.file) }
  assert.equal((await f.diskGraph()).task.closedAt, undefined)
  assert.equal(ok(await f.manage({ action: 'inspect' })).closed, false)
  assert.equal(ok(await f.close()).discussion.throughSeq, 1)
})

test('stale close and expiry fail the graph CAS before sealing', async t => {
  for (const mode of ['close', 'expire']) {
    const f = await fixture(t)
    const target = await f.rec('concurrent graph version')
    ok(await f.create())
    const other = new MemoryStore(f.file)
    const save = f.store.save.bind(f.store)
    f.store.save = async commit => {
      if (commit?.sealDiscussion) {
        ok(await other.appendTaskDone({ taskId: f.taskId, sessionId, text: 'won the graph CAS' }))
      }
      return save(commit)
    }
    rejected(await f[mode]())
    assert.equal((await f.diskGraph()).task.done.length, 1)
    assert.equal(ok(await f.manage({ action: 'inspect' })).closed, false)
    assert.equal(ok(await f.append(target.id, 'after-conflict')).seq, 1)
  }
})

test('close revalidates a pass revoked after planning, before any Log seal', async t => {
  const f = await fixture(t, { reviewGates: [{ id: 'R1', stage: 'final', criteria: 'independent pass' }] })
  const target = await f.rec('review pass can be revoked')
  ok(await f.create())
  const act = (action, as, extra = {}) => f.store.taskGate({ taskId: f.taskId, action, sessionId: as, ...extra })
  ok(await act('assign-reviewer', sessionId, { reviewerSessionId: 'reviewer' }))
  const planVersion = f.store.findOpenTask(f.taskId).task.review.planVersion
  ok(await act('approve-plan', 'reviewer', { planVersion }))
  ok(await act('submit', sessionId, { gateId: 'R1', claims: 'candidate' }))
  const submissionId = f.store.findOpenTask(f.taskId).task.review.gates[0].submissionId
  ok(await act('verdict', 'reviewer', { gateId: 'R1', verdict: 'pass', submissionId }))
  const other = new MemoryStore(f.file)
  await other.ensureLoaded()
  const pass = [...other.memories.values()].find(r => r.reviewEvent?.submissionId === submissionId)
  assert.ok(pass)
  const save = f.store.save.bind(f.store)
  f.store.save = async commit => {
    if (commit?.sealDiscussion) await other.deprecate([pass.id])
    return save(commit)
  }
  rejected(await f.close())
  assert.equal((await f.diskGraph()).task.closedAt, undefined)
  assert.equal(ok(await f.manage({ action: 'inspect' })).closed, false)
  assert.equal(ok(await f.append(target.id, 'after-revocation')).seq, 1)
})

test('expiry enforces cutoff; both routes persist a frozen entry point with no copied body', async t => {
  for (const mode of ['close', 'expire']) {
    const f = await fixture(t)
    const entry = await f.rec('not copied into archive')
    const made = ok(await f.create())
    const appended = ok(await f.append(entry.id, 'before-archive'))
    const now = (await f.diskGraph()).task.lastActivityAt + 1000
    if (mode === 'expire') {
      rejected(await f.expire({ now, maxOpenMs: 1001 }))
      assert.equal(ok(await f.manage({ action: 'inspect' })).closed, false)
    }
    const result = ok(await (mode === 'expire' ? f.expire({ now, maxOpenMs: 1000 }) : f.close()))
    const graph = await f.diskGraph()
    assert.deepEqual(result.discussion, graph.task.discussion)
    assert.deepEqual(result.discussion, { id: f.id, pointerId: made.pointerId,
      rev: result.discussion.rev, throughSeq: appended.seq, closed: true })
    assert.equal(graph.tags.includes('open'), false)
    assert.equal(graph.tags.includes('closed'), true)
    if (mode === 'expire') {
      assert.equal(graph.tags.includes('expired'), true)
      assert.equal(graph.task.reclaimedAt, now)
    } else assert.ok(Number.isSafeInteger(graph.task.closedAt))
    const persisted = new TaskLogStore(new MemoryStore(f.file))
    const fixed = ok(await persisted.resolve(`${f.id}@${result.discussion.rev}`, sessionId))
    assert.equal(fixed.closed, true)
    assert.equal(fixed.throughSeq, 1)
    assert.equal(fixed.items[0].targetId, entry.id)
    assert.equal(JSON.stringify(graph.task).includes(entry.summary), false)
    const reader = new MemoryStore(f.file)
    await reader.ensureLoaded()
    assert.match((await reader.open(graph.id)).detail, /讨论已封写/)
    rejected(await f.append(entry.id, 'after-archive'), 'CLOSED')
  }
})

test('bad sidecar blocks both lifecycle transitions without touching committed graph', async t => {
  for (const mode of ['close', 'expire']) {
    const f = await fixture(t)
    const before = await readFile(f.file, 'utf8')
    const sidecar = taskLogFileFor(f.file)
    await writeFile(sidecar, 'not a task log database')
    const result = rejected(await f[mode]())
    assert.equal(result.code, 'STORE_UNAVAILABLE')
    assert.ok(result.reason.includes(result.code))
    assert.equal(await readFile(f.file, 'utf8'), before)
    assert.equal(await readFile(sidecar, 'utf8'), 'not a task log database')
    assert.ok(f.store.findOpenTask(f.taskId))
  }
})

test('failed memory write keeps Log sealed; closing again recovers the identical fence', async t => {
  const f = await fixture(t)
  const entry = await f.rec('target before failure')
  ok(await f.create())
  ok(await f.append(entry.id, 'before-failure'))
  const before = await readFile(f.file, 'utf8')
  // Fail only after the Log commit, during the private graph stage.
  const write = fsp.writeFile
  const stage = t.mock.method(fsp, 'writeFile', function(path, ...args) {
    if (String(path).startsWith(f.file+'.') && String(path).endsWith('.tmp')) throw Error('synthetic stage failure')
    return write.call(this,path,...args)
  })
  try { rejected(await f.close(), 'STORE_UNAVAILABLE') } finally { stage.mock.restore() }
  assert.equal(await readFile(f.file, 'utf8'), before)
  assert.ok(f.store.findOpenTask(f.taskId))
  const sealed = ok(await f.manage({ action: 'inspect' }))
  assert.equal(sealed.closed, true)
  rejected(await f.append(entry.id, 'cannot-reopen'), 'CLOSED')
  assert.deepEqual(ok(await f.close()).discussion, { id: f.id, pointerId: sealed.pointerId,
    rev: sealed.rev, throughSeq: sealed.throughSeq, closed: true })
})

test('sequence evidence pins metadata and protects only cited scratch from automatic cleanup', async t => {
  const f = await fixture(t)
  const target = await f.rec('external original summary', ['scratch'], { source: 'external' })
  const dropped = await f.rec('not cited', ['scratch'])
  ok(await f.create())
  const first = ok(await f.append(target.id, 'first'))
  const second = ok(await f.append(dropped.id, 'second'))
  const before = await readFile(f.file, 'utf8')
  for (const [addr, expected] of [[f.id, 'TYPE_MISMATCH'], [`${f.id}@1`, 'TYPE_MISMATCH'],
    [`${f.id}#01`, 'INVALID_REF'], [`${f.id}#x`, 'INVALID_REF'], [`${f.id}#9007199254740992`, 'INVALID_REF'],
    ['ptr:task/t-other/discussion#1', 'UNAVAILABLE'], [`${f.id}@1#1`, 'REV_UNAVAILABLE']]) {
    for (const r of [await f.cite([`${f.id}#1`, addr]), await f.done(addr)]) {
      assert.ok(rejected(r).reason.includes(expected), r.reason)
    }
  }
  assert.equal(await readFile(f.file, 'utf8'), before)
  ok(await f.done(`${f.id}#${first.seq}`))
  ok(await f.cite([`${f.id}@${second.rev}#${first.seq}`]))
  assert.equal(ok(await f.cite([`${f.id}@${second.rev}#${first.seq}`])).skipped, 1)
  const graph = await f.diskGraph()
  const evidence = graph.task.done[0].evidence
  assert.deepEqual(evidence, { pointerId: first.pointerId, rev: first.rev, seq: first.seq,
    targetId: target.id, targetVersion: target.version, digest: evidence.digest })
  assert.match(evidence.digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(graph.task.uses[0].evidence, { ...evidence, rev: second.rev })
  assert.equal(graph.task.done[0].evidenceSource, 'external')
  assert.equal(graph.task.uses[0].kind, 'memory:external')
  assert.equal(JSON.stringify(graph.task).includes(target.summary), false)
  assert.deepEqual(ok(await f.close()).discarded.items.map(r => r.id), [dropped.id])
  const reopened = new MemoryStore(f.file)
  await reopened.ensureLoaded()
  assert.ok((await reopened.readPointerView()).lookup(target.id))
  assert.equal((await reopened.readPointerView()).lookup(dropped.id), undefined)
  await reopened.delete(target.id)
  const fixed = ok(await new TaskLogStore(reopened).resolve(f.id, sessionId))
  for (const item of fixed.items) {
    assert.equal(Object.hasOwn(item, 'summary'), false)
    assert.equal(Object.hasOwn(item, 'targetId'), false)
  }
  assert.match((await reopened.open(f.graphId)).detail, /TARGET_MISSING/)
})
