// test/attach-races.test.js — race 分工（P4 多进程竞争）定向测试。
// 只经公开接口：AttachmentStore(memoryStore,pointerStore).remember(args,actor)、
// MemoryStore/PointerStore/TaskLogStore 的普通公开方法与 AttachmentJournal.get。
// 全部使用 os.tmpdir() 下独立合成库；每个夹具独立 mkdtemp 并异步清理。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../src/store.js'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'
import { TaskLogStore } from '../src/task-log.js'
import { AttachmentStore } from '../src/attachment.js'
import { AttachmentJournal, attachmentFileFor } from '../src/attachment-journal.js'
import { taskLogFileFor } from '../src/task-log-db.js'

const DEV_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER_PATH = path.join(DEV_ROOT, 'test', 'attach-worker.mjs')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const U = {
  A: '11111111-1111-4111-8111-111111111111',
  B: '22222222-2222-4222-8222-222222222222',
  C: '33333333-3333-4333-8333-333333333333',
  D: '44444444-4444-4444-8444-444444444444',
}
const MAINT = Object.freeze({ sessionId: 'race-maint-session', maintainer: true })
// 旧布尔只作兼容形状，主链不再用它赋权；写手 B 故意用非维护者会话覆盖同库跨会话竞争。
const MAINT2 = Object.freeze({ sessionId: 'race-maint-session-2', maintainer: false })
const READER = Object.freeze({ sessionId: 'race-reader-session', maintainer: false })
const OWNER = 'race-owner-session'
const WORKER = 'race-worker-session'
const OWNER_ACTOR = Object.freeze({ sessionId: OWNER, maintainer: true })
const WORKER_ACTOR = Object.freeze({ sessionId: WORKER, maintainer: false })

function baseRecords() {
  return Object.entries(U).map(([key, id]) => ({
    id, source: 'internal', summary: `race fixture ${key}`, content: `race fixture body ${key}`,
    tags: ['race-fixture'], createdAt: 1700000000000, updatedAt: 1700000000000,
  }))
}

async function fixture(t, records = baseRecords()) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mnemos-attach-races-')))
  const memoryFile = path.join(dir, 'memory.json')
  await fs.writeFile(memoryFile, JSON.stringify(records, null, 2) + '\n')
  const fx = { dir, memoryFile, workers: [] }
  t.after(async () => {
    for (const w of fx.workers) { try { if (w.child.exitCode === null) w.child.kill('SIGKILL') } catch {} }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return fx
}

function readRecordsSync(fx) { return JSON.parse(fsSync.readFileSync(fx.memoryFile, 'utf8')) }

function diskLookup(fx) {
  const byId = new Map(readRecordsSync(fx).map((r) => [r.id, r]))
  return (id) => byId.get(id)
}

async function managePointer(fx, request, actor = MAINT) {
  const store = new PointerStore(fx.memoryFile, { busyMs: 3000 })
  return store.manage(request, actor, diskLookup(fx))
}

async function resolvePointer(fx, id, actor = READER) {
  const store = new PointerStore(fx.memoryFile, { busyMs: 3000 })
  return store.resolve(id, actor, diskLookup(fx))
}

function pointerEventCount(fx) {
  const db = new DatabaseSync(pointerFileFor(fx.memoryFile), { readOnly: true })
  try { return db.prepare('SELECT count(*) AS n FROM events').get().n } finally { db.close() }
}

function logOpCount(fx, taskId) {
  const db = new DatabaseSync(taskLogFileFor(fx.memoryFile), { readOnly: true })
  try { return db.prepare('SELECT count(*) AS n FROM log_ops WHERE task_id=?').get(taskId).n } finally { db.close() }
}

async function readLog(fx, id, sessionId = OWNER, options = {}) {
  const store = new MemoryStore(fx.memoryFile)
  const logs = new TaskLogStore(store)
  return logs.resolve(id, sessionId, options)
}

async function journalRow(fx, { scope = 'global', sessionId, opId }) {
  const journal = new AttachmentJournal(fx.memoryFile)
  return journal.get({ scope, sessionId, opId }, () => {})
}

function serviceOf(fx, storeOpts = {}, pointerOpts = {}) {
  const store = new MemoryStore(fx.memoryFile, storeOpts)
  const pointers = new PointerStore(fx.memoryFile, { busyMs: pointerOpts.busyMs ?? 3000 })
  return new AttachmentStore(store, pointers)
}

let jobSeq = 0
function startWorker(fx, job) {
  const jobFile = path.join(fx.dir, `.job-${process.pid}-${++jobSeq}.json`)
  fsSync.writeFileSync(jobFile, JSON.stringify(job))
  const child = spawn(process.execPath, [WORKER_PATH, jobFile], { cwd: DEV_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const events = []
  const waiters = []
  let stderr = ''
  let rest = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    rest += chunk
    let nl
    while ((nl = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, nl); rest = rest.slice(nl + 1)
      if (!line.startsWith('EVENT ')) continue
      let ev; try { ev = JSON.parse(line.slice(6)) } catch { continue }
      events.push(ev)
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(ev) }
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => { stderr += d })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  const waitEvent = (pred, timeoutMs = 20000, label = 'event') => {
    const found = events.find(pred)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.timer === timer)
        if (i >= 0) waiters.splice(i, 1)
        reject(new Error(`worker timeout waiting ${label}; stderr=${stderr}; events=${JSON.stringify(events)}`))
      }, timeoutMs)
      waiters.push({ pred, resolve, timer })
    })
  }
  const api = {
    child, events, exited, waitEvent,
    stderrText: () => stderr,
    send: (line) => child.stdin.write(line + '\n'),
    kill: () => { try { child.kill('SIGKILL') } catch {} },
    result: async (timeoutMs = 30000, label = 'worker') => {
      const ev = await waitEvent((e) => e.event === 'result' || e.event === 'threw', timeoutMs, 'result')
      const exit = await exited
      if (ev.event === 'threw') throw new Error(`${label} threw: ${ev.error}; stderr=${stderr}`)
      assert.equal(exit.code, 0, `${label} exit=${exit.code} signal=${exit.signal} stderr=${stderr}`)
      return ev.result
    },
  }
  fx.workers.push(api)
  return api
}

let gateSeq = 0
async function runPair(fx, jobA, jobB) {
  const gateFile = path.join(fx.dir, `.gate-${process.pid}-${++gateSeq}`)
  const wA = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, gateFile, ...jobA })
  const wB = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, gateFile, ...jobB })
  await Promise.all([wA.waitEvent((e) => e.event === 'ready', 20000, 'readyA'), wB.waitEvent((e) => e.event === 'ready', 20000, 'readyB')])
  await fs.writeFile(gateFile, 'go')
  const [rA, rB] = await Promise.all([wA.result(30000, 'workerA'), wB.result(30000, 'workerB')])
  return [rA, rB]
}

async function childPointerReads(fx, requests, { actor = READER, logActor = OWNER } = {}) {
  const w = startWorker(fx, { mode: 'read-pointer', memoryFile: fx.memoryFile, actor, logActor, requests })
  return w.result(20000, 'fresh reader')
}

function assertPendingFailure(res, code) {
  assert.equal(res?.ok, false, 'expected failure, got ' + JSON.stringify(res))
  assert.equal(res.code, code, 'unexpected code: ' + JSON.stringify(res))
  assert.equal(res.attachmentPending, false, 'initial rejection must be attachmentPending:false: ' + JSON.stringify(res))
  assert.equal(Object.hasOwn(res, 'memoryId'), false, 'initial rejection must not disclose/reserve memoryId: ' + JSON.stringify(res))
}

// ───────────────────────── 1. 同号同参：双真实进程同 create Ref ─────────────────────────
test('race-1 同号同参并发 create Ref：只落一条记忆、一个指针事件，两进程同回执，重放不新增', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/attach-race/same'
  const args = { summary: 'race same-op summary', content: 'race same-op body 9f1e', tags: ['race-fixture'],
    attach: { action: 'create', id: name, type: 'ref', opId: 'same-op-1', reason: '并发同号同参' } }
  const [r1, r2] = await runPair(fx, { args, actor: MAINT }, { args, actor: MAINT })
  for (const r of [r1, r2]) {
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.id, r.memoryId)
    assert.equal(r.summary, args.summary)
    assert.equal(r.attachmentPending, false)
    assert.match(r.id, UUID_RE)
    assert.equal(r.attachment.ok, true)
    assert.equal(r.attachment.opId, 'same-op-1')
    assert.equal(r.attachment.rev, 1)
    assert.equal(r.attachment.targetId, r.id)
    assert.match(r.attachment.pointerId, UUID_RE)
  }
  assert.equal(r1.id, r2.id, '同号同参两进程必须拿同一 memoryId')
  assert.deepEqual(r1.attachment, r2.attachment)
  const recs = readRecordsSync(fx)
  assert.equal(recs.length, baseRecords().length + 1, '只能新增一条记忆')
  const stored = recs.filter((r) => r.id === r1.id)
  assert.equal(stored.length, 1)
  assert.equal(stored[0].summary, args.summary)
  assert.equal(stored[0].detail, args.content)
  assert.equal(stored[0].source, 'internal')
  assert.equal(stored[0].taskId ?? null, null)
  assert.ok(Array.isArray(stored[0].tags) && stored[0].tags.includes('race-fixture'))
  assert.equal(pointerEventCount(fx), 1, '主库指针事件表只能有一条 create')
  const history = await managePointer(fx, { action: 'history', id: name, limit: 10 }, READER)
  assert.equal(history.ok, true, JSON.stringify(history))
  assert.equal(history.items.length, 1)
  assert.equal(history.items[0].opId, 'same-op-1')
  assert.equal(history.items[0].targetId, r1.id)
  const live = await resolvePointer(fx, name)
  assert.equal(live.ok, true, JSON.stringify(live))
  assert.equal(live.pointerId, r1.attachment.pointerId)
  assert.equal(live.rev, 1)
  assert.equal(live.targetId, r1.id)
  const fresh = await childPointerReads(fx, [{ kind: 'pointer', id: name }])
  assert.deepEqual(fresh[0], live, '独立子进程读者与刚写入后的解析一致')
  const row = await journalRow(fx, { sessionId: MAINT.sessionId, opId: 'same-op-1' })
  assert.ok(row, 'journal 应有一条作业记录')
  assert.equal(row.stage, 'done')
  assert.equal(row.memoryId, r1.id)
  assert.ok(row.pointerId === null || row.pointerId === r1.attachment.pointerId, '首次建 Ref 的 journal pointerId 为预留值或实际 pointerId')
  assert.deepEqual(row.receipt, r1.attachment)
  const again = await serviceOf(fx).remember(args, MAINT)
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.id, r1.id)
  assert.equal(again.memoryId, r1.id)
  assert.deepEqual(again.attachment, r1.attachment)
  assert.equal(readRecordsSync(fx).length, baseRecords().length + 1, '已提交重放不得再写记忆')
  assert.equal(pointerEventCount(fx), 1, '已提交重放不得再写指针事件')
})

// ───────────────────────── 2. 同号异参：恰一胜，败方 OP_REUSED ─────────────────────────
test('race-2 同号异参并发：恰一提交，败方 OP_REUSED/attachmentPending:false 无新记忆，重试仍 OP_REUSED', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/attach-race/reuse'
  const attach = { action: 'create', id: name, type: 'ref', opId: 'reuse-op-1' }
  const argsA = { summary: 'reuse payload alpha', content: 'reuse body alpha 31a', tags: ['race-fixture'], attach }
  const argsB = { summary: 'reuse payload beta', content: 'reuse body beta 77c', tags: ['race-fixture'], attach }
  const [r1, r2] = await runPair(fx, { args: argsA, actor: MAINT }, { args: argsB, actor: MAINT })
  const winner = [ [r1, argsA], [r2, argsB] ].filter(([r]) => r.ok === true)
  const losers = [ [r1, argsA], [r2, argsB] ].filter(([r]) => r.ok === false)
  assert.equal(winner.length, 1, `应恰一胜: ${JSON.stringify({ r1, r2 })}`)
  assert.equal(losers.length, 1)
  const [win, winArgs] = winner[0]
  const [lose, loseArgs] = losers[0]
  assert.equal(win.id, win.memoryId)
  assert.equal(win.attachment.rev, 1)
  assert.equal(win.attachment.targetId, win.id)
  assertPendingFailure(lose, 'OP_REUSED')
  const recs = readRecordsSync(fx)
  assert.equal(recs.length, baseRecords().length + 1, '败方不得留下记忆')
  assert.equal(recs.find((r) => r.id === win.id).summary, winArgs.summary)
  assert.equal(recs.some((r) => r.summary === loseArgs.summary), false, '败方载荷不得落盘')
  assert.equal(pointerEventCount(fx), 1)
  const live = await resolvePointer(fx, name)
  assert.equal(live.ok, true, JSON.stringify(live))
  assert.equal(live.targetId, win.id)
  assert.equal(live.rev, 1)
  const svc = serviceOf(fx)
  const replayWin = await svc.remember(winArgs, MAINT)
  assert.equal(replayWin.ok, true, JSON.stringify(replayWin))
  assert.equal(replayWin.id, win.id)
  assert.deepEqual(replayWin.attachment, win.attachment)
  const retryLose = await svc.remember(loseArgs, MAINT)
  assertPendingFailure(retryLose, 'OP_REUSED')
  assert.equal(readRecordsSync(fx).length, baseRecords().length + 1, '重试不得改变主库')
  assert.equal(pointerEventCount(fx), 1)
  const row = await journalRow(fx, { sessionId: MAINT.sessionId, opId: 'reuse-op-1' })
  assert.equal(row.stage, 'done')
  assert.equal(row.memoryId, win.id)
})

// ───────────────────────── 3. attach set 争用同一 Ref 版本 ─────────────────────────
test('race-3 双进程 attach set 同 expectedRev 异 opId：恰一胜，败方先拒不留记忆，指针/历史唯一', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/attach-race/cas'
  const init = await managePointer(fx, { action: 'create', id: name, type: 'ref', target: U.A, opId: 'cas-init' }, MAINT)
  assert.equal(init.ok, true, JSON.stringify(init))
  const argsA = { summary: 'cas contender A', content: 'cas body A', tags: ['race-fixture'],
    attach: { action: 'set', id: name, expectedRev: 1, opId: 'cas-op-a', reason: 'CAS 甲方' } }
  const argsB = { summary: 'cas contender B', content: 'cas body B', tags: ['race-fixture'],
    attach: { action: 'set', id: name, expectedRev: 1, opId: 'cas-op-b', reason: 'CAS 乙方' } }
  const [rA, rB] = await runPair(fx, { args: argsA, actor: MAINT }, { args: argsB, actor: MAINT2 })
  const okList = [ [rA, argsA, MAINT], [rB, argsB, MAINT2] ].filter(([r]) => r.ok === true)
  const failList = [ [rA, argsA, MAINT], [rB, argsB, MAINT2] ].filter(([r]) => r.ok === false)
  assert.equal(okList.length, 1, `应恰一胜: ${JSON.stringify({ rA, rB })}`)
  assert.equal(failList.length, 1)
  const [win, winArgs, winActor] = okList[0]
  const [lose, loseArgs, loseActor] = failList[0]
  assert.equal(win.id, win.memoryId)
  assert.equal(win.attachment.ok, true)
  assert.equal(win.attachment.rev, 2)
  assert.equal(win.attachment.opId, winArgs.attach.opId)
  assert.equal(win.attachment.targetId, win.id)
  assert.equal(win.attachment.previousTarget, U.A)
  assert.equal(win.attachment.pointerId, init.pointerId)
  assertPendingFailure(lose, 'CONFLICT')
  const recs = readRecordsSync(fx)
  assert.equal(recs.length, baseRecords().length + 1, '败方在预留前被拒，不得留记忆')
  assert.equal(recs.some((r) => r.summary === loseArgs.summary), false)
  assert.equal(recs.find((r) => r.id === win.id).summary, winArgs.summary)
  const live = await resolvePointer(fx, name)
  assert.equal(live.ok, true, JSON.stringify(live))
  assert.equal(live.pointerId, init.pointerId)
  assert.equal(live.rev, 2)
  assert.equal(live.targetId, win.id)
  const history = await managePointer(fx, { action: 'history', id: name, limit: 10 }, READER)
  assert.equal(history.items.length, 2)
  assert.equal(history.items[0].rev, 2)
  assert.equal(history.items[0].opId, winArgs.attach.opId)
  assert.equal(history.items[0].targetId, win.id)
  assert.equal(history.items[1].action, 'create')
  assert.equal(pointerEventCount(fx), 2)
  const winRow = await journalRow(fx, { sessionId: winActor.sessionId, opId: winArgs.attach.opId })
  assert.equal(winRow.stage, 'done')
  assert.equal(winRow.memoryId, win.id)
  assert.equal(await journalRow(fx, { sessionId: loseActor.sessionId, opId: loseArgs.attach.opId }), null, '败方未预留不得有日志行')
  const fresh = await childPointerReads(fx, [{ kind: 'pointer', id: name }])
  assert.deepEqual(fresh[0], live)
})

// ───────────────────────── 4. 普通指针写插入已预留的 attach：待处理失败 ─────────────────────────
test('race-4 普通 set 在 attach 预留并保存后抢先提交：CONFLICT+memoryId+attachmentPending:true+memorySaved:true，不覆盖不删孤儿，重试不重复', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/attach-race/direct'
  const init = await managePointer(fx, { action: 'create', id: name, type: 'ref', target: U.A, opId: 'direct-init' }, MAINT)
  assert.equal(init.ok, true, JSON.stringify(init))
  const args = { summary: 'direct orphan marker', content: 'direct orphan body 5ad', tags: ['race-orphan'],
    attach: { action: 'set', id: name, expectedRev: 1, opId: 'attach-direct-op', reason: '将被普通写抢前' } }
  const pauseGate = path.join(fx.dir, '.release-direct-pause')
  const w = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, args, actor: MAINT2, pauseBeforePointerCommit: pauseGate })
  await w.waitEvent((e) => e.event === 'paused', 20000, 'paused before pointer commit')
  const plain = await managePointer(fx, { action: 'set', id: name, expectedRev: 1, target: U.B, opId: 'plain-direct-op' }, MAINT)
  assert.equal(plain.ok, true, JSON.stringify(plain))
  assert.equal(plain.rev, 2)
  assert.equal(plain.targetId, U.B)
  assert.equal(plain.previousTarget, U.A)
  await fs.writeFile(pauseGate, 'go')
  const res = await w.result(30000, 'paused attach')
  assert.equal(res.ok, false, JSON.stringify(res))
  assert.equal(res.code, 'CONFLICT')
  assert.equal(res.attachmentPending, true)
  assert.equal(res.memorySaved, true)
  assert.match(res.memoryId, UUID_RE)
  const recs = readRecordsSync(fx)
  assert.equal(recs.length, baseRecords().length + 1, '已保存的孤儿记忆必须保留，不得自动删除')
  const orphan = recs.find((r) => r.id === res.memoryId)
  assert.ok(orphan, 'memoryId 指向必须真实存在于磁盘')
  assert.equal(orphan.summary, args.summary)
  assert.equal(orphan.detail, args.content)
  assert.ok(orphan.tags.includes('race-orphan'))
  const live = await resolvePointer(fx, name)
  assert.equal(live.ok, true, JSON.stringify(live))
  assert.equal(live.rev, 2, '输掉挂接不得再推进指针版本')
  assert.equal(live.targetId, U.B, '主入口保持普通写赢家，不自动改指新卡')
  const history = await managePointer(fx, { action: 'history', id: name, limit: 10 }, READER)
  assert.equal(history.items.length, 2)
  assert.equal(history.items[0].opId, 'plain-direct-op')
  assert.equal(history.items[0].targetId, U.B)
  assert.equal(history.items.some((i) => i.opId === 'attach-direct-op'), false)
  assert.equal(pointerEventCount(fx), 2)
  const row = await journalRow(fx, { sessionId: MAINT2.sessionId, opId: 'attach-direct-op' })
  assert.ok(row, '已预留作业必须有 journal 行')
  assert.equal(row.memoryId, res.memoryId)
  assert.notEqual(row.stage, 'done')
  assert.equal(row.receipt, null)
  const fresh = await childPointerReads(fx, [{ kind: 'pointer', id: name }])
  assert.deepEqual(fresh[0], live)
  const svc = serviceOf(fx)
  const retry = await svc.remember(args, MAINT2)
  assert.equal(retry.ok, false, JSON.stringify(retry))
  assert.equal(retry.code, 'CONFLICT')
  assert.equal(retry.attachmentPending, true)
  assert.equal(retry.memorySaved, true)
  assert.equal(retry.memoryId, res.memoryId, '原号原参重试必须沿用原 UUID')
  assert.equal(readRecordsSync(fx).length, baseRecords().length + 1, '重试不得写第二条记忆')
  assert.equal(pointerEventCount(fx), 2, '重试不得写指针事件')
  const after = await resolvePointer(fx, name)
  assert.equal(after.targetId, U.B)
  assert.equal(after.rev, 2)
})

// ───────────────────────── 5. attach set 与普通指针直接写真并发 ─────────────────────────
test('race-5 attach set 与普通 manage set 并发多轮（奇数轮同时放行，偶数轮普通写迟到 150ms 覆盖 attach 胜出分支）：每轮恰一胜，磁盘/冷读者/回执与孤儿记录一致', { timeout: 180000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/attach-race/mix'
  const init = await managePointer(fx, { action: 'create', id: name, type: 'ref', target: U.A, opId: 'mix-init' }, MAINT)
  assert.equal(init.ok, true, JSON.stringify(init))
  let currentRev = 1
  let currentTarget = U.A
  const attachIds = []
  const orphanIds = []
  const plainTargets = [U.B, U.C, U.D]
  for (let round = 1; round <= 4; round++) {
    let plainTarget = plainTargets[(round - 1) % plainTargets.length]
    if (plainTarget === currentTarget) plainTarget = plainTargets[round % plainTargets.length]
    assert.notEqual(plainTarget, currentTarget)
    const args = { summary: `mix attach ${round}`, content: `mix body ${round}`, tags: ['race-fixture'],
      attach: { action: 'set', id: name, expectedRev: currentRev, opId: `mix-attach-${round}`, reason: '与普通写并发' } }
    const gateFile = path.join(fx.dir, `.gate-mix-${round}`)
    const w = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, gateFile, args, actor: MAINT })
    await w.waitEvent((e) => e.event === 'ready', 20000, 'ready')
    await fs.writeFile(gateFile, 'go')
    if (round % 2 === 0) await new Promise((resolve) => setTimeout(resolve, 150))
    const plainP = managePointer(fx, { action: 'set', id: name, expectedRev: currentRev, target: plainTarget, opId: `mix-plain-${round}` }, MAINT2)
    const [attachRes, plainRes] = await Promise.all([w.result(30000, 'mix attach'), plainP])
    if (attachRes.ok === true) {
      assert.equal(plainRes.ok, false, `round ${round} attach 胜则普通写必须败: ${JSON.stringify(plainRes)}`)
      assert.equal(plainRes.code, 'CONFLICT')
      assert.equal(attachRes.id, attachRes.memoryId)
      assert.equal(attachRes.attachmentPending, false)
      assert.equal(attachRes.attachment.rev, currentRev + 1)
      assert.equal(attachRes.attachment.targetId, attachRes.id)
      assert.equal(attachRes.attachment.previousTarget, currentTarget)
      attachIds.push(attachRes.id)
      currentTarget = attachRes.id
    } else {
      assert.equal(attachRes.code, 'CONFLICT', `round ${round}: ${JSON.stringify(attachRes)}`)
      assert.equal(plainRes.ok, true, `round ${round} attach 败则普通写必须胜: ${JSON.stringify(plainRes)}`)
      assert.equal(plainRes.rev, currentRev + 1)
      assert.equal(plainRes.targetId, plainTarget)
      assert.equal(plainRes.previousTarget, currentTarget)
      if (attachRes.attachmentPending === true) {
        assert.equal(attachRes.memorySaved, true)
        assert.match(attachRes.memoryId, UUID_RE)
        orphanIds.push(attachRes.memoryId)
      } else {
        assert.equal(attachRes.attachmentPending, false)
        assert.equal(Object.hasOwn(attachRes, 'memoryId'), false, '未预留失败不得披露 memoryId')
      }
      currentTarget = plainTarget
    }
    currentRev += 1
    t.diagnostic(`mix round ${round}: ${attachRes.ok ? 'attach win' : 'attach lose pending=' + attachRes.attachmentPending}`)
    const recs = readRecordsSync(fx)
    const attachWinCount = attachIds.length
    assert.equal(recs.length, baseRecords().length + attachWinCount + orphanIds.length,
      `round ${round} 主库记录数=${recs.length} 应与已保存挂接=${attachWinCount}+已保存孤儿=${orphanIds.length} 对齐`)
    const live = await resolvePointer(fx, name)
    assert.equal(live.ok, true, JSON.stringify(live))
    assert.equal(live.rev, currentRev, `round ${round} 每轮恰推进一个版本`)
    assert.equal(live.targetId, currentTarget)
    assert.equal(pointerEventCount(fx), currentRev)
  }
  const recs = readRecordsSync(fx)
  for (const id of [...attachIds, ...orphanIds]) assert.ok(recs.some((r) => r.id === id), `已保存记忆 ${id} 不得丢失`)
  for (const id of orphanIds) assert.notEqual(currentTarget, id, '孤儿不得被自动挂到主入口')
  const fresh = await childPointerReads(fx, [{ kind: 'pointer', id: name }])
  assert.equal(fresh[0].ok, true, JSON.stringify(fresh[0]))
  assert.equal(fresh[0].rev, currentRev)
  assert.equal(fresh[0].targetId, currentTarget)
  const history = await managePointer(fx, { action: 'history', id: name, limit: 30 }, READER)
  assert.equal(history.items.length, currentRev)
  assert.equal(pointerEventCount(fx), currentRev)
})

// ───────────────────────── 6. Map 同键：attach 争用与普通 put 插入 ─────────────────────────
test('race-6 Map 同键并发：attach 同键恰一胜；普通 put 插入后 attach 保留孤儿 memoryId 且不覆盖键', { timeout: 150000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/attach-race/map'
  const init = await managePointer(fx, { action: 'create', id: name, type: 'map', opId: 'map-init' }, MAINT)
  assert.equal(init.ok, true, JSON.stringify(init))
  assert.equal(init.rev, 1)
  assert.match(init.pointerId, UUID_RE)
  const argsA = { summary: 'map thread alpha', content: 'map alpha body', tags: ['race-fixture'],
    attach: { action: 'put', id: name, key: 'thread', expectedKeyRev: 0, opId: 'map-put-a', reason: '同键甲方' } }
  const argsB = { summary: 'map thread beta', content: 'map beta body', tags: ['race-fixture'],
    attach: { action: 'put', id: name, key: 'thread', expectedKeyRev: 0, opId: 'map-put-b', reason: '同键乙方' } }
  const [rA, rB] = await runPair(fx, { args: argsA, actor: MAINT }, { args: argsB, actor: MAINT2 })
  const winners = [ [rA, argsA, MAINT], [rB, argsB, MAINT2] ].filter(([r]) => r.ok === true)
  const losers = [ [rA, argsA, MAINT], [rB, argsB, MAINT2] ].filter(([r]) => r.ok === false)
  assert.equal(winners.length, 1, `应恰一胜: ${JSON.stringify({ rA, rB })}`)
  assert.equal(losers.length, 1)
  const [win, winArgs, winActor] = winners[0]
  const [lose, loseArgs, loseActor] = losers[0]
  assert.equal(win.attachment.ok, true)
  assert.equal(win.attachment.key, 'thread')
  assert.equal(win.attachment.keyRev, 1)
  assert.equal(win.attachment.rev, 2)
  assert.equal(win.attachment.pointerId, init.pointerId)
  assert.equal(win.attachment.targetId, win.id)
  assert.equal(win.attachment.opId, winArgs.attach.opId)
  assertPendingFailure(lose, 'CONFLICT')
  assert.equal(readRecordsSync(fx).length, baseRecords().length + 1, '同键败方在预留前被拒，不得留记忆')
  const keyRead = await resolvePointer(fx, `${name}#thread`)
  assert.equal(keyRead.ok, true, JSON.stringify(keyRead))
  assert.equal(keyRead.pointerId, init.pointerId)
  assert.equal(keyRead.key, 'thread')
  assert.equal(keyRead.keyRev, 1)
  assert.equal(keyRead.targetId, win.id)
  assert.equal(keyRead.rev, 2)
  const inspect1 = await managePointer(fx, { action: 'inspect', id: name }, READER)
  assert.equal(inspect1.ok, true, JSON.stringify(inspect1))
  assert.equal(inspect1.rev, 2)
  const winRow = await journalRow(fx, { sessionId: winActor.sessionId, opId: winArgs.attach.opId })
  assert.equal(winRow.stage, 'done')
  assert.equal(winRow.memoryId, win.id)
  assert.deepEqual(winRow.receipt, win.attachment)
  assert.equal(await journalRow(fx, { sessionId: loseActor.sessionId, opId: loseArgs.attach.opId }), null)

  // 普通 put 在 attach 已保存记忆、尚未提交指针前插入同键
  const orphanArgs = { summary: 'map orphan marker', content: 'map orphan body 6c2', tags: ['race-orphan'],
    attach: { action: 'put', id: name, key: 'stolen', expectedKeyRev: 0, opId: 'map-orphan-op', reason: '被普通 put 抢前' } }
  const pauseGate = path.join(fx.dir, '.release-map-pause')
  const w = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, args: orphanArgs, actor: MAINT2, pauseBeforePointerCommit: pauseGate })
  await w.waitEvent((e) => e.event === 'paused', 20000, 'paused before map put commit')
  const plain = await managePointer(fx, { action: 'put', id: name, key: 'stolen', target: U.B, expectedKeyRev: 0, opId: 'map-plain-stolen' }, MAINT)
  assert.equal(plain.ok, true, JSON.stringify(plain))
  assert.equal(plain.rev, 3)
  assert.equal(plain.key, 'stolen')
  assert.equal(plain.keyRev, 1)
  assert.equal(plain.targetId, U.B)
  await fs.writeFile(pauseGate, 'go')
  const res = await w.result(30000, 'paused map attach')
  assert.equal(res.ok, false, JSON.stringify(res))
  assert.equal(res.code, 'CONFLICT')
  assert.equal(res.attachmentPending, true)
  assert.equal(res.memorySaved, true)
  assert.match(res.memoryId, UUID_RE)
  const recs = readRecordsSync(fx)
  assert.equal(recs.length, baseRecords().length + 2, '同键胜者一条 + 被抢前孤儿一条')
  const orphan = recs.find((r) => r.id === res.memoryId)
  assert.ok(orphan, '已保存孤儿必须保留')
  assert.equal(orphan.summary, orphanArgs.summary)
  assert.equal(orphan.detail, orphanArgs.content)
  const stolen = await resolvePointer(fx, `${name}#stolen`)
  assert.equal(stolen.ok, true, JSON.stringify(stolen))
  assert.equal(stolen.key, 'stolen')
  assert.equal(stolen.keyRev, 1)
  assert.equal(stolen.targetId, U.B, '键必须保持普通 put 赢家，不自动改指新卡')
  assert.equal(stolen.rev, 3, '输掉挂接不得推进 Map 修订')
  const inspect2 = await managePointer(fx, { action: 'inspect', id: name }, READER)
  assert.equal(inspect2.rev, 3)
  const row = await journalRow(fx, { sessionId: MAINT2.sessionId, opId: 'map-orphan-op' })
  assert.ok(row)
  assert.equal(row.memoryId, res.memoryId)
  assert.equal(row.stage, 'saved')
  assert.equal(row.receipt, null)
  const fresh = await childPointerReads(fx, [{ kind: 'pointer', id: `${name}#stolen` }, { kind: 'pointer', id: `${name}#thread` }])
  assert.equal(fresh[0].targetId, U.B)
  assert.equal(fresh[1].targetId, win.id)
  const svc = serviceOf(fx)
  const retry = await svc.remember(orphanArgs, MAINT2)
  assert.equal(retry.ok, false, JSON.stringify(retry))
  assert.equal(retry.code, 'CONFLICT')
  assert.equal(retry.attachmentPending, true)
  assert.equal(retry.memorySaved, true)
  assert.equal(retry.memoryId, res.memoryId)
  assert.equal(readRecordsSync(fx).length, baseRecords().length + 2, '重试不得新增记忆')
  const after = await managePointer(fx, { action: 'inspect', id: name }, READER)
  assert.equal(after.rev, 3, '重试不得新增 Map 修订')
  assert.equal((await resolvePointer(fx, `${name}#stolen`)).targetId, U.B)
})

// ───────────────────────── 7. Map 异键并发 + 同号异键 ─────────────────────────
test('race-7 Map 异键并发：两进程不同键都成功、各 keyRev=1、冷读者两键可见；同号异键恰一胜 OP_REUSED', { timeout: 150000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/attach-race/multi'
  const init = await managePointer(fx, { action: 'create', id: name, type: 'map', opId: 'multi-init' }, MAINT)
  assert.equal(init.ok, true, JSON.stringify(init))
  const argsA = { summary: 'multi key alpha', content: 'alpha body', tags: ['race-fixture'],
    attach: { action: 'put', id: name, key: 'alpha', expectedKeyRev: 0, opId: 'multi-alpha', reason: '异键甲' } }
  const argsB = { summary: 'multi key beta', content: 'beta body', tags: ['race-fixture'],
    attach: { action: 'put', id: name, key: 'beta', expectedKeyRev: 0, opId: 'multi-beta', reason: '异键乙' } }
  const [rA, rB] = await runPair(fx, { args: argsA, actor: MAINT }, { args: argsB, actor: MAINT2 })
  for (const [r, args, key] of [[rA, argsA, 'alpha'], [rB, argsB, 'beta']]) {
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.id, r.memoryId)
    assert.equal(r.attachmentPending, false)
    assert.equal(r.attachment.ok, true)
    assert.equal(r.attachment.pointerId, init.pointerId)
    assert.equal(r.attachment.key, key)
    assert.equal(r.attachment.keyRev, 1)
    assert.equal(r.attachment.targetId, r.id)
    assert.equal(r.attachment.opId, args.attach.opId)
  }
  assert.deepEqual([rA.attachment.rev, rB.attachment.rev].sort((a, b) => a - b), [2, 3], '异键 put 各占一个 Map 修订')
  assert.notEqual(rA.id, rB.id)
  const recs = readRecordsSync(fx)
  assert.equal(recs.length, baseRecords().length + 2, '两键各自的新记忆都必须落盘')
  assert.ok(recs.some((r) => r.id === rA.id))
  assert.ok(recs.some((r) => r.id === rB.id))
  for (const [key, target] of [['alpha', rA.id], ['beta', rB.id]]) {
    const res = await resolvePointer(fx, `${name}#${key}`)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.key, key)
    assert.equal(res.keyRev, 1)
    assert.equal(res.targetId, target)
  }
  const inspect1 = await managePointer(fx, { action: 'inspect', id: name }, READER)
  assert.equal(inspect1.rev, 3)
  const fresh = await childPointerReads(fx, [{ kind: 'pointer', id: `${name}#alpha` }, { kind: 'pointer', id: `${name}#beta` }])
  assert.equal(fresh[0].targetId, rA.id)
  assert.equal(fresh[1].targetId, rB.id)
  assert.equal(pointerEventCount(fx), 0, 'Map 库不应有 Ref events 行')

  // 同号（scope+session+opId）异键：作业同一性按 scope+sessionId+opId，不按键拆分
  const sameAttach = { action: 'put', id: name, expectedKeyRev: 0, opId: 'multi-same-op' }
  const argsC = { summary: 'same-op key gamma', content: 'gamma body', tags: ['race-fixture'], attach: { ...sameAttach, key: 'gamma' } }
  const argsD2 = { summary: 'same-op key other', content: 'other body', tags: ['race-fixture'], attach: { ...sameAttach, key: 'delta' } }
  const [rC, rD] = await runPair(fx, { args: argsC, actor: MAINT2 }, { args: argsD2, actor: MAINT2 })
  const ok = [[rC, argsC], [rD, argsD2]].filter(([r]) => r.ok === true)
  const bad = [[rC, argsC], [rD, argsD2]].filter(([r]) => r.ok === false)
  assert.equal(ok.length, 1, `同号异键恰一胜: ${JSON.stringify({ rC, rD })}`)
  assert.equal(bad.length, 1)
  const [win, winArgs] = ok[0]
  const [lose, loseArgs] = bad[0]
  assert.equal(win.attachment.keyRev, 1)
  assert.equal(win.attachment.key, winArgs.attach.key)
  assert.equal(win.attachment.targetId, win.id)
  assertPendingFailure(lose, 'OP_REUSED')
  assert.equal(readRecordsSync(fx).length, baseRecords().length + 3, '同号异键败方不得留记忆')
  const otherKey = winArgs.attach.key === 'gamma' ? 'delta' : 'gamma'
  const other = await resolvePointer(fx, `${name}#${otherKey}`)
  assert.equal(other.ok, false, JSON.stringify(other))
  assert.equal(other.code, 'KEY_MISSING', '败方键不得写入')
  const inspect2 = await managePointer(fx, { action: 'inspect', id: name }, READER)
  assert.equal(inspect2.rev, 4)
  const row = await journalRow(fx, { sessionId: MAINT2.sessionId, opId: 'multi-same-op' })
  assert.equal(row.stage, 'done')
  assert.equal(row.memoryId, win.id)
})

// ───────────────────────── 8. 任务讨论并发追加/同号重放 ─────────────────────────
async function openDiscussion(store, logs, tag, t) {
  const opened = await store.openTask({ goal: `attach race task ${tag}`, assignments: [{ id: 'verify', task: 'verify appends' }], sessionId: OWNER })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const { taskId } = opened
  const logId = `ptr:task/${taskId}/discussion`
  const created = await logs.manage({ action: 'create', type: 'log', id: logId, opId: `log-create-${tag}` }, OWNER)
  assert.equal(created.ok, true, JSON.stringify(created))
  return { taskId, logId, pointerId: created.pointerId }
}

test('race-8 任务讨论并发追加：两进程异 opId 都成功 seq 不重不漏；同号同参重放只占一条', { timeout: 180000 }, async (t) => {
  const fx = await fixture(t, [])
  const store = new MemoryStore(fx.memoryFile, { lockStaleMs: 5000, lockRetries: 24, lockBackoffMs: [10, 20, 30, 40, 50] })
  const logs = new TaskLogStore(store, { busyMs: 6000 })
  const { taskId, logId, pointerId } = await openDiscussion(store, logs, 'appends', t)
  const upd = await store.updateTask({ taskId, assign: 'verify', sessionId: OWNER, status: 'pending', workerSessionId: WORKER })
  assert.equal(upd.ok, true, JSON.stringify(upd))
  const baseCount = readRecordsSync(fx).length
  assert.equal(baseCount, 1, '任务夹具初始应只有一张任务图记录')
  const makeArgs = (name, opId) => ({ summary: `worker append ${name}`, content: `worker append body ${name}`,
    taskId, tags: [`task:${taskId}`], attach: { action: 'append', id: logId, opId } })
  const argsA = makeArgs('alpha', 'append-alpha')
  const argsB = makeArgs('beta', 'append-beta')
  const [rA, rB] = await runPair(fx, { args: argsA, actor: WORKER_ACTOR }, { args: argsB, actor: WORKER_ACTOR })
  for (const [r, args] of [[rA, argsA], [rB, argsB]]) {
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.id, r.memoryId)
    assert.equal(r.attachmentPending, false)
    assert.equal(r.attachment.ok, true)
    assert.equal(r.attachment.pointerId, pointerId)
    assert.equal(r.attachment.opId, args.attach.opId)
    assert.equal(r.attachment.targetId, r.id)
    assert.equal(r.attachment.rev, r.attachment.seq + 1)
  }
  assert.deepEqual([rA.attachment.seq, rB.attachment.seq].sort((a, b) => a - b), [1, 2], '两并发追加应得到连续唯一 seq 1/2')
  assert.notEqual(rA.id, rB.id)
  assert.deepEqual([rA.attachment.rev, rB.attachment.rev].sort((a, b) => a - b), [2, 3])
  const recs1 = readRecordsSync(fx)
  for (const [r, args] of [[rA, argsA], [rB, argsB]]) {
    const rec = recs1.find((x) => x.id === r.id)
    assert.ok(rec, `记忆 ${r.id} 必须落盘`)
    assert.equal(rec.summary, args.summary)
    assert.equal(rec.detail, args.content)
    assert.equal(rec.taskId, taskId)
    assert.equal(rec.sessionId, WORKER)
    assert.ok(rec.tags.includes(`task:${taskId}`), '显式 task:T 标签应保留')
  }
  const bySeq = new Map([[rA.attachment.seq, rA], [rB.attachment.seq, rB]])
  let fresh = await readLog(fx, logId, OWNER, { after: 0, limit: 10 })
  assert.equal(fresh.ok, true, JSON.stringify(fresh))
  assert.equal(fresh.throughSeq, 2)
  assert.equal(fresh.items.length, 2)
  assert.deepEqual(fresh.items.map((i) => i.seq), [1, 2])
  assert.equal(fresh.items[0].targetId, bySeq.get(1).id)
  assert.equal(fresh.items[1].targetId, bySeq.get(2).id)
  assert.equal(logOpCount(fx, taskId), 3, 'create + 两条 append')

  // 同号同参并发 append：只占一条序、一份记忆
  const argsSame = makeArgs('same', 'append-same')
  const [s1, s2] = await runPair(fx, { args: argsSame, actor: WORKER_ACTOR }, { args: argsSame, actor: WORKER_ACTOR })
  for (const r of [s1, s2]) {
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.id, r.memoryId)
    assert.equal(r.attachment.seq, 3)
    assert.equal(r.attachment.rev, 4)
    assert.equal(r.attachment.targetId, r.id)
  }
  assert.equal(s1.id, s2.id, '同号同参并发 append 必须复用同一记忆与 seq')
  assert.deepEqual(s1.attachment, s2.attachment)
  const recs2 = readRecordsSync(fx)
  assert.equal(recs2.length, baseCount + 3, '任务图记录 + 两异号 + 一个同号 = 三条新记忆')
  assert.equal(recs2.filter((r) => r.summary === argsSame.summary).length, 1)
  fresh = await readLog(fx, logId, OWNER, { after: 0, limit: 10 })
  assert.equal(fresh.throughSeq, 3)
  assert.equal(fresh.items.length, 3)
  assert.equal(fresh.items[2].seq, 3)
  assert.equal(fresh.items[2].targetId, s1.id)
  assert.equal(logOpCount(fx, taskId), 4, '同号重放不得多写 log_ops')
  const rowSame = await journalRow(fx, { scope: `task:${taskId}`, sessionId: WORKER, opId: 'append-same' })
  assert.equal(rowSame.stage, 'done')
  assert.equal(rowSame.memoryId, s1.id)
  assert.deepEqual(rowSame.receipt, s1.attachment)
  const child = await childPointerReads(fx, [{ kind: 'log', id: logId, options: { after: 0, limit: 10 } }], { logActor: OWNER })
  assert.equal(child[0].ok, true, JSON.stringify(child[0]))
  assert.equal(child[0].throughSeq, 3)
  assert.equal(child[0].items.length, 3)
  assert.equal(child[0].items[2].targetId, s1.id)
})

// ───────────────────────── 9. 任务追加与关图并发 ─────────────────────────
test('race-9 任务 append 与 close 真并发：关图后绝无成功追加；胜方与磁盘一致；封写后原号重放仍给原回执、新号 CLOSED', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t, [])
  const store = new MemoryStore(fx.memoryFile, { lockStaleMs: 5000, lockRetries: 24, lockBackoffMs: [10, 20, 30, 40, 50] })
  const logs = new TaskLogStore(store, { busyMs: 8000 })
  let pureCloseWins = 0, pureAppendWins = 0
  for (let round = 1; round <= 4; round++) {
    const { taskId, logId } = await openDiscussion(store, logs, `close-r${round}`, t)
    const args = { summary: `append vs close r${round}`, content: `close race body r${round}`,
      taskId, tags: [`task:${taskId}`], attach: { action: 'append', id: logId, opId: `app-r${round}` } }
    const gateFile = path.join(fx.dir, `.gate-close-${round}`)
    const w = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, gateFile, args, actor: OWNER_ACTOR })
    await w.waitEvent((e) => e.event === 'ready', 20000, 'ready')
    await fs.writeFile(gateFile, 'go')
    const closeP = logs.manage({ action: 'close', id: logId, expectedRev: 1, opId: `seal-r${round}` }, OWNER)
    const [appRes, closeRes] = await Promise.all([w.result(30000, 'append'), closeP])
    if (closeRes.ok === true) {
      pureCloseWins++
      assert.equal(closeRes.closed, true)
      assertPendingFailure(appRes, 'CLOSED')
      assert.equal(readRecordsSync(fx).some((r) => r.summary === args.summary), false, `round ${round}: close 胜不得留下 attach 记忆`)
      const fresh = await readLog(fx, logId, OWNER, { after: 0, limit: 10 })
      assert.equal(fresh.closed, true)
      assert.equal(fresh.throughSeq, 0)
      assert.equal(fresh.items.length, 0)
      assert.equal(logOpCount(fx, taskId), 2, 'create + close')
      assert.equal(await journalRow(fx, { scope: `task:${taskId}`, sessionId: OWNER, opId: `app-r${round}` }), null)
    } else {
      pureAppendWins++
      assert.equal(closeRes.code, 'CONFLICT', JSON.stringify(closeRes))
      assert.equal(closeRes.currentRev, 2, 'append 先提交后 close 的 expectedRev 过期')
      assert.equal(appRes.ok, true, JSON.stringify(appRes))
      assert.equal(appRes.id, appRes.memoryId)
      assert.equal(appRes.attachmentPending, false)
      assert.equal(appRes.attachment.seq, 1)
      assert.equal(appRes.attachment.rev, 2)
      assert.equal(appRes.attachment.targetId, appRes.id)
      const fresh = await readLog(fx, logId, OWNER, { after: 0, limit: 10 })
      assert.equal(fresh.closed, false)
      assert.equal(fresh.throughSeq, 1)
      assert.equal(fresh.items.length, 1)
      assert.equal(fresh.items[0].targetId, appRes.id)
      assert.ok(readRecordsSync(fx).some((r) => r.id === appRes.id), 'append 胜者记忆必须落盘')
      assert.equal(logOpCount(fx, taskId), 3, 'create + append + 失败的 close 不落行')
      const row = await journalRow(fx, { scope: `task:${taskId}`, sessionId: OWNER, opId: `app-r${round}` })
      assert.equal(row.stage, 'done')
      assert.equal(row.memoryId, appRes.id)
    }
  }
  t.diagnostic(`pure append-vs-close rounds: closeWins=${pureCloseWins} appendWins=${pureAppendWins}`)

  // 确定性 close 先胜：worker 延迟发起，close 先完成
  {
    const { taskId, logId } = await openDiscussion(store, logs, 'close-first', t)
    const args = { summary: 'append delayed close-first', content: 'delayed body', taskId, tags: [`task:${taskId}`],
      attach: { action: 'append', id: logId, opId: 'app-close-first' } }
    const gateFile = path.join(fx.dir, '.gate-close-first')
    const w = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, gateFile, args, actor: OWNER_ACTOR, delayMs: 250 })
    await w.waitEvent((e) => e.event === 'ready', 20000, 'ready')
    await fs.writeFile(gateFile, 'go')
    const closeRes = await logs.manage({ action: 'close', id: logId, expectedRev: 1, opId: 'seal-close-first' }, OWNER)
    assert.equal(closeRes.ok, true, JSON.stringify(closeRes))
    assert.equal(closeRes.closed, true)
    const appRes = await w.result(30000, 'delayed append')
    assertPendingFailure(appRes, 'CLOSED')
    const recs = readRecordsSync(fx)
    assert.equal(recs.some((r) => r.summary === args.summary), false, 'close 先完成不得落 append 记忆')
    const fresh = await readLog(fx, logId, OWNER, { after: 0, limit: 10 })
    assert.equal(fresh.closed, true)
    assert.equal(fresh.throughSeq, 0)
    assert.equal(await journalRow(fx, { scope: `task:${taskId}`, sessionId: OWNER, opId: 'app-close-first' }), null)
  }

  // 确定性 append 先成功 → 过期 close 冲突 → 新版本 close 成功 → 封写后原号重放仍给原回执；新号 CLOSED
  {
    const { taskId, logId } = await openDiscussion(store, logs, 'append-first', t)
    const args = { summary: 'append-first committed', content: 'append first body', taskId, tags: [`task:${taskId}`],
      attach: { action: 'append', id: logId, opId: 'app-append-first' } }
    const w = startWorker(fx, { mode: 'remember', memoryFile: fx.memoryFile, args, actor: OWNER_ACTOR })
    const appRes = await w.result(30000, 'append first')
    assert.equal(appRes.ok, true, JSON.stringify(appRes))
    assert.equal(appRes.attachment.seq, 1)
    assert.equal(appRes.attachment.rev, 2)
    const staleClose = await logs.manage({ action: 'close', id: logId, expectedRev: 1, opId: 'seal-append-first-stale' }, OWNER)
    assert.equal(staleClose.ok, false, JSON.stringify(staleClose))
    assert.equal(staleClose.code, 'CONFLICT')
    assert.equal(staleClose.currentRev, 2)
    const close = await logs.manage({ action: 'close', id: logId, expectedRev: 2, opId: 'seal-append-first' }, OWNER)
    assert.equal(close.ok, true, JSON.stringify(close))
    assert.equal(close.closed, true)
    assert.equal(close.rev, 3)
    const countBefore = readRecordsSync(fx).length
    const replay = await serviceOf(fx).remember(args, OWNER_ACTOR)
    assert.equal(replay.ok, true, JSON.stringify(replay), '已封写但原号原参且仍有权/目标有效，应返回原成功回执')
    assert.equal(replay.id, appRes.id)
    assert.equal(replay.memoryId, appRes.id)
    assert.deepEqual(replay.attachment, appRes.attachment)
    assert.equal(readRecordsSync(fx).length, countBefore, '封写后原号重放不得新增记忆')
    const freshLog = await readLog(fx, logId, OWNER, { after: 0, limit: 10 })
    assert.equal(freshLog.closed, true)
    assert.equal(freshLog.throughSeq, 1)
    assert.equal(freshLog.items.length, 1)
    assert.equal(freshLog.items[0].targetId, appRes.id)
    assert.equal(logOpCount(fx, taskId), 3, 'create + append + close')
    const newArgs = { summary: 'after close rejected', content: 'after close body', taskId, tags: [`task:${taskId}`],
      attach: { action: 'append', id: logId, opId: 'app-after-close' } }
    const blocked = await serviceOf(fx).remember(newArgs, OWNER_ACTOR)
    assertPendingFailure(blocked, 'CLOSED')
    assert.equal(readRecordsSync(fx).length, countBefore, '关图后新号追加不得写记忆')
    assert.equal(await journalRow(fx, { scope: `task:${taskId}`, sessionId: OWNER, opId: 'app-after-close' }), null)
    const freshLog2 = await readLog(fx, logId, OWNER, { after: 0, limit: 10 })
    assert.equal(freshLog2.closed, true)
    assert.equal(freshLog2.throughSeq, 1)
    assert.equal(logOpCount(fx, taskId), 3)
  }
})

// ───────────────────────── 10. 主锁忙/超时与恢复 ─────────────────────────
test('race-10 主锁被外部进程持有：attach 返回 BUSY 且零落盘；释放后同号重试成功；持锁进程被杀后陈旧锁可恢复', { timeout: 150000 }, async (t) => {
  const fx = await fixture(t)
  const holder = startWorker(fx, { mode: 'hold-lock', memoryFile: fx.memoryFile, lockStaleMs: 30000 })
  const lockedEv = await holder.waitEvent((e) => e.event === 'locked', 20000, 'holder locked')
  assert.equal(fsSync.existsSync(lockedEv.lockPath), true)
  const args = { summary: 'busy attach subject', content: 'busy attach body', tags: ['race-fixture'],
    attach: { action: 'create', id: 'ptr:global/attach-race/busy', type: 'ref', opId: 'busy-op', reason: '锁超时应恢复' } }
  const shortSvc = serviceOf(fx, { lockRetries: 0, lockBackoffMs: [1], lockStaleMs: 30000 }, { busyMs: 150 })
  const busyRes = await shortSvc.remember(args, MAINT)
  assert.equal(busyRes?.ok, false, '锁被持有时绝不能成功: ' + JSON.stringify(busyRes))
  assert.equal(busyRes.code, 'BUSY', JSON.stringify(busyRes))
  assert.equal(busyRes.attachmentPending, false)
  assert.equal(Object.hasOwn(busyRes, 'memoryId'), false)
  assert.equal(readRecordsSync(fx).length, baseRecords().length, 'BUSY 不得写主记忆库')
  assert.equal(fsSync.existsSync(pointerFileFor(fx.memoryFile)), false, 'BUSY 不得建指针库')
  assert.equal(fsSync.existsSync(attachmentFileFor(fx.memoryFile)), false, 'BUSY 不得建附件日志库')
  assert.equal(fsSync.existsSync(lockedEv.lockPath), true, 'BUSY 不得抢占活跃持有者的锁')
  assert.equal(await journalRow(fx, { sessionId: MAINT.sessionId, opId: 'busy-op' }), null)
  holder.send('release')
  await holder.waitEvent((e) => e.event === 'released', 20000, 'holder released')
  const holderExit = await holder.exited
  assert.equal(holderExit.code, 0, `holder exit=${holderExit.code}/${holderExit.signal} stderr=${holder.stderrText()}`)
  assert.equal(fsSync.existsSync(lockedEv.lockPath), false, '正常释放后锁文件应消失')
  const retry = await serviceOf(fx).remember(args, MAINT)
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(retry.id, retry.memoryId)
  assert.equal(retry.attachment.rev, 1)
  assert.equal(retry.attachment.targetId, retry.id)
  assert.equal(retry.attachmentPending, false)
  const recs = readRecordsSync(fx)
  assert.equal(recs.length, baseRecords().length + 1)
  assert.ok(recs.some((r) => r.id === retry.id))
  const live = await resolvePointer(fx, 'ptr:global/attach-race/busy')
  assert.equal(live.ok, true, JSON.stringify(live))
  assert.equal(live.targetId, retry.id)
  assert.equal(live.rev, 1)
  const row = await journalRow(fx, { sessionId: MAINT.sessionId, opId: 'busy-op' })
  assert.equal(row.stage, 'done')
  assert.equal(row.memoryId, retry.id)

  // 持锁进程被 SIGKILL：锁文件残留；超龄后下一次 attach 应接管死锁并完成，无需人工删锁
  const holder2 = startWorker(fx, { mode: 'hold-lock', memoryFile: fx.memoryFile, lockStaleMs: 30000 })
  const locked2 = await holder2.waitEvent((e) => e.event === 'locked', 20000, 'holder2 locked')
  holder2.kill()
  await holder2.exited
  assert.equal(fsSync.existsSync(locked2.lockPath), true, '被强杀的持锁进程应残留锁文件（测试前提）')
  await new Promise((resolve) => setTimeout(resolve, 260))
  const staleStore = new MemoryStore(fx.memoryFile, { lockStaleMs: 80, lockRetries: 24, lockBackoffMs: [30, 60, 100, 150, 200] })
  const staleSvc = new AttachmentStore(staleStore, new PointerStore(fx.memoryFile, { busyMs: 1500 }))
  const staleArgs = { summary: 'stale lock recovery', content: 'stale recovery body', tags: ['race-fixture'],
    attach: { action: 'create', id: 'ptr:global/attach-race/stale', type: 'ref', opId: 'stale-op' } }
  const staleRes = await staleSvc.remember(staleArgs, MAINT)
  assert.equal(staleRes.ok, true, '死进程陈旧锁超过 staleMs 后应可恢复: ' + JSON.stringify(staleRes))
  assert.equal(staleRes.id, staleRes.memoryId)
  assert.equal(staleRes.attachment.rev, 1)
  assert.equal(staleRes.attachment.targetId, staleRes.id)
  assert.equal(staleRes.attachmentPending, false)
  assert.equal(fsSync.existsSync(locked2.lockPath), false, '恢复后锁应被正常释放')
  assert.equal(readRecordsSync(fx).length, baseRecords().length + 2)
  const staleLive = await resolvePointer(fx, 'ptr:global/attach-race/stale')
  assert.equal(staleLive.ok, true, JSON.stringify(staleLive))
  assert.equal(staleLive.targetId, staleRes.id)
  assert.equal(staleLive.rev, 1)
})
