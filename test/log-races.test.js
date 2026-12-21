// test/log-races.test.js — race 分工：P3 Log 的真实多进程并发、重投幂等、中断恢复与封写竞态（T05/T09/T10）。
// 只用 os.tmpdir() 合成库；只经公开接口：MemoryStore / TaskLogStore.manage/resolve / TaskLogStore(memoryStore)。
// 子进程驱动见 test/log-worker.mjs。不读不写真实记忆库、不碰其他分工文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MemoryStore } from '../src/store.js'
import { TaskLogStore } from '../src/task-log.js'

const DEV_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER_PATH = path.join(DEV_ROOT, 'test', 'log-worker.mjs')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let fixtureSeq = 0
let jobSeq = 0

async function fixture(t, { workerCount = 1, targetsPerWorker = 2, ownerTargets = 0 } = {}) {
  // 真实路径做基名：主库锁、日志侧车与 store 的锁文件必须指向同一个规范路径。
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mnemos-lograce-')))
  const memoryFile = path.join(dir, 'memory.json')
  const tagBase = `r${process.pid}-${++fixtureSeq}`
  const owner = `race-owner-${tagBase}`
  const workers = Array.from({ length: workerCount }, (_, i) => `race-worker-${tagBase}-${i}`)
  const store = new MemoryStore(memoryFile, { lockRetries: 30, lockBackoffMs: [20, 30, 40, 50, 60, 80, 100] })
  const opened = await store.openTask({
    sessionId: owner, goal: 'P3 log race fixture',
    assignments: workers.map((_, i) => ({ id: `w${i}`, task: `race writer ${i}` })),
  })
  assert.equal(opened.ok, true, 'openTask: ' + JSON.stringify(opened))
  const { taskId, graphId } = opened
  for (let i = 0; i < workerCount; i++) {
    const bound = await store.updateTask({ taskId, assign: `w${i}`, status: 'pending', workerSessionId: workers[i], sessionId: owner })
    assert.equal(bound.ok, true, 'bind worker: ' + JSON.stringify(bound))
  }
  const targets = new Map()
  for (let i = 0; i < workerCount; i++) {
    const list = []
    for (let j = 0; j < targetsPerWorker; j++) {
      const rec = await store.remember({
        sessionId: workers[i], taskId, tags: [`task:${taskId}`, 'race-fixture'],
        summary: `race target ${i}/${j}`, content: `RACE-SECRET-${tagBase}-${i}-${j} body`,
      })
      assert.ok(rec && rec.id, 'remember target: ' + JSON.stringify(rec))
      list.push(rec.id)
    }
    targets.set(workers[i], list)
  }
  const ownerTargets_ = []
  for (let j = 0; j < ownerTargets; j++) {
    const rec = await store.remember({
      sessionId: owner, taskId, tags: [`task:${taskId}`, 'race-fixture'],
      summary: `race owner target ${j}`, content: `RACE-SECRET-${tagBase}-owner-${j} body`,
    })
    assert.ok(rec && rec.id, 'remember owner target: ' + JSON.stringify(rec))
    ownerTargets_.push(rec.id)
  }
  const fx = {
    dir, memoryFile, store, owner, workers, taskId, graphId, targets, ownerTargets: ownerTargets_,
    logId: `ptr:task/${taskId}/discussion`, busyMs: 8000, children: [], tagBase,
  }
  t.after(async () => {
    for (const w of fx.children) {
      try { if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL') } catch {}
    }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return fx
}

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
  const waitEvent = (pred, timeoutMs = 30000, label = 'event') => {
    const found = events.find(pred)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.timer === timer)
        if (i >= 0) waiters.splice(i, 1)
        reject(new Error(`worker timeout waiting ${label}; stderr=${stderr}; events=${JSON.stringify(events.slice(-6))}`))
      }, timeoutMs)
      waiters.push({ pred, resolve, timer })
    })
  }
  const api = {
    child, events, exited, waitEvent,
    stderrText: () => stderr,
    send: (line) => child.stdin.write(line + '\n'),
    kill: () => { try { child.kill('SIGKILL') } catch {} },
  }
  fx.children.push(api)
  return api
}

function waitExit(w, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    if (w.child.exitCode !== null || w.child.signalCode !== null) {
      resolve({ code: w.child.exitCode, signal: w.child.signalCode }); return
    }
    const timer = setTimeout(() => reject(new Error(`worker exit timeout; stderr=${w.stderrText()}; events=${JSON.stringify(w.events.slice(-6))}`)), timeoutMs)
    w.exited.then((r) => { clearTimeout(timer); resolve(r) })
  })
}

function assertFail(res, code, label = '') {
  assert.ok(res && typeof res === 'object', label + ' expected structured failure, got ' + JSON.stringify(res))
  assert.equal(res.ok, false, label + ' expected failure' + (code ? ' ' + code : '') + ', got ' + JSON.stringify(res))
  if (code) assert.equal(res.code, code, label + ' unexpected failure code: ' + JSON.stringify(res))
}

const inspectLog = (ts, logId, sessionId) => ts.manage({ id: logId, action: 'inspect' }, sessionId)

// 逐页读完并核对：续页只能沿首屏游标，pointerId/rev/throughSeq/closed 保持首屏冻结值（无并发写入时）。
async function readAll(ts, logId, sessionId, { limit = 30 } = {}) {
  let page = await ts.resolve(logId, sessionId, { limit })
  assert.equal(page?.ok, true, 'resolve first page: ' + JSON.stringify(page))
  const frozen = { pointerId: page.pointerId, rev: page.rev, throughSeq: page.throughSeq, closed: page.closed }
  const items = []
  let guard = 0
  for (;;) {
    assert.equal(page.kind, 'collection'); assert.equal(page.type, 'log')
    assert.ok(Array.isArray(page.items), 'items must be an array')
    assert.ok(page.items.length <= limit, 'page items exceed limit')
    items.push(...page.items)
    if (!page.hasMore) break
    assert.ok(page.nextCursor, 'hasMore without nextCursor: ' + JSON.stringify(page))
    assert.ok(++guard < 2000, 'pagination did not terminate')
    page = await ts.resolve(logId, sessionId, { cursor: page.nextCursor, limit })
    assert.equal(page.ok, true, 'continuation page: ' + JSON.stringify(page))
    assert.equal(page.kind, 'collection'); assert.equal(page.type, 'log')
    assert.equal(page.pointerId, frozen.pointerId, 'continuation pointerId drifted')
    assert.equal(page.rev, frozen.rev, 'continuation rev must stay at first-page snapshot')
    assert.equal(page.throughSeq, frozen.throughSeq, 'continuation throughSeq must stay frozen')
    assert.equal(page.closed, frozen.closed, 'continuation closed flag drifted')
  }
  return { items, frozen }
}

async function assertLogDbHasNoBodies(dir) {
  const names = (await fs.readdir(dir)).filter((n) => /\.task-logs\.sqlite(?:-journal|-wal|-shm)?$/.test(n))
  assert.ok(names.length >= 1, 'task-log sidecar missing: ' + (await fs.readdir(dir)).join(','))
  for (const name of names) {
    const buf = await fs.readFile(path.join(dir, name))
    for (const marker of ['RACE-SECRET', 'race target']) {
      assert.equal(buf.includes(Buffer.from(marker)), false, `${name} must not store target bodies/summaries (${marker})`)
    }
  }
}

async function readGraph(fx) {
  const fresh = new MemoryStore(fx.memoryFile)
  await fresh.ensureLoaded()
  const graph = fresh.memories.get(fx.graphId)
  assert.ok(graph, 'task graph missing after reload: ' + fx.graphId)
  return graph
}

function assertLogSidecarLocation(fx, entries) {
  const names = entries.filter((n) => n.endsWith('.task-logs.sqlite'))
  assert.equal(names.length, 1, 'exactly one task-log sidecar expected: ' + entries.join(','))
  assert.equal(names[0], path.basename(fx.memoryFile) + '.task-logs.sqlite', 'sidecar basename derives from canonical data file')
  assert.equal(entries.some((n) => n.endsWith('.pointers.sqlite')), false, 'TaskLogStore must not create the P1/P2 pointer DB')
}

// ───────────────────────── T05：8 写者 × 50 独立操作 ─────────────────────────
test('T05 8 进程各 50 次独立追加：400 条唯一无洞；同号重投原回执、同号异参 OP_REUSED、丢回执原号取回', { timeout: 300000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 8, targetsPerWorker: 2 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'create-log' }, fx.owner)
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.rev, 1); assert.equal(created.throughSeq, 0); assert.equal(created.closed, false)
  assert.match(created.pointerId, UUID_RE)
  const before = await fs.readFile(fx.memoryFile)
  const gateFile = path.join(fx.dir, '.gate-t05')
  const silentWriter = 7
  const countPerWriter = 50
  const writers = fx.workers.map((session, i) => startWorker(fx, {
    mode: 'hammer', memoryFile: fx.memoryFile, busyMs: 8000, actor: session, logId: fx.logId,
    prefix: `w${i}`, count: countPerWriter, targets: fx.targets.get(session),
    replyEvery: 10, replayEvery: 7, reuseProbeAt: 5, silentLast: i === silentWriter,
    busyRetries: 30, busyRetryDelayMs: 20, gateFile,
  }))
  await Promise.all(writers.map((w) => w.waitEvent((e) => e.event === 'ready', 30000, 'ready')))
  await fs.writeFile(gateFile, 'go')
  const exits = await Promise.all(writers.map((w) => waitExit(w, 200000)))
  exits.forEach((x, i) => assert.equal(x.code, 0, `writer ${i} exit ${x.code}/${x.signal}; stderr=${writers[i].stderrText()}; last=${JSON.stringify(writers[i].events.slice(-3))}`))

  const done = [], replays = [], reuses = [], silent = [], errors = []
  writers.forEach((w, writer) => {
    for (const ev of w.events) {
      if (ev.event === 'done') done.push({ ...ev, writer })
      else if (ev.event === 'replay') replays.push({ ...ev, writer })
      else if (ev.event === 'reuse') reuses.push({ ...ev, writer })
      else if (ev.event === 'silent') silent.push({ ...ev, writer })
      else if (ev.event === 'error') errors.push({ ...ev, writer })
    }
  })
  assert.deepEqual(errors, [], 'workers reported errors')
  assert.equal(silent.length, 1, 'exactly one lost receipt expected: ' + JSON.stringify(silent))
  assert.equal(silent[0].writer, silentWriter); assert.equal(silent[0].i, countPerWriter - 1)
  assert.equal(done.length, 8 * countPerWriter - 1, 'receipts excluding the deliberately lost one')

  const targetOf = (writer, i) => fx.targets.get(fx.workers[writer])[i % 2]
  const seqToOp = new Map()
  const opToDone = new Map()
  const perWriter = Array.from({ length: 8 }, () => [])
  for (const d of done) {
    assert.equal(d.opId, `w${d.writer}-${d.i}`)
    assert.equal(d.targetId, targetOf(d.writer, d.i), 'target echo mismatch for ' + d.opId)
    assert.ok(Number.isSafeInteger(d.seq) && d.seq >= 1, 'invalid seq: ' + JSON.stringify(d))
    assert.equal(d.rev, d.seq + 1, 'append rev must equal seq+1: ' + JSON.stringify(d))
    assert.equal(seqToOp.has(d.seq), false, `duplicate successful seq ${d.seq}`)
    seqToOp.set(d.seq, { writer: d.writer, i: d.i, targetId: d.targetId, rev: d.rev })
    opToDone.set(d.opId, d)
    perWriter[d.writer].push(d)
  }
  for (const arr of perWriter) {
    for (let k = 1; k < arr.length; k++) {
      assert.equal(arr[k].i, arr[k - 1].i + 1, 'receipts per writer must follow op order')
      assert.ok(arr[k].seq > arr[k - 1].seq, 'seq must increase within a writer')
    }
  }
  // 带 replyTo 的条目：只指向本日志既有正序号（自写者首条 seq）。
  for (const d of done) {
    if (d.i > 0 && d.i % 10 === 0) {
      assert.equal(d.replyTo, perWriter[d.writer][0].seq, `replyTo mismatch for ${d.opId}`)
    } else {
      assert.equal(Object.hasOwn(d, 'replyTo'), false, `unexpected replyTo on ${d.opId}`)
    }
  }
  assert.equal(replays.length, 7 * 7 + 6, 'replay probe count')
  for (const r of replays) {
    assert.equal(r.result?.ok, true, 'replay must return original receipt: ' + JSON.stringify(r))
    assert.equal(r.result.seq, r.firstSeq, 'replay must not allocate a new seq: ' + JSON.stringify(r))
    const original = opToDone.get(r.opId)
    assert.equal(r.result.rev, original.rev); assert.equal(r.result.targetId, original.targetId); assert.equal(r.result.opId, r.opId)
  }
  assert.equal(reuses.length, 8, 'one same-opId/different-payload probe per writer')
  for (const r of reuses) assertFail(r.result, 'OP_REUSED', 'opId reuse ' + r.opId)

  // 丢回执的那一条：用原 opId + 原 target 重投，应取回其唯一序号且不新增。
  const recoverReq = { id: fx.logId, action: 'append', target: targetOf(silentWriter, countPerWriter - 1), opId: `w${silentWriter}-${countPerWriter - 1}` }
  const rw = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor: fx.workers[silentWriter], request: recoverReq, busyRetries: 3, busyRetryDelayMs: 30 })
  const revEv = await rw.waitEvent((e) => e.event === 'result', 30000, 'silent recovery')
  const recRes = revEv.result
  assert.equal(recRes.ok, true, 'recovery resend failed: ' + JSON.stringify(recRes))
  assert.equal(recRes.opId, recoverReq.opId); assert.equal(recRes.targetId, recoverReq.target); assert.equal(recRes.rev, recRes.seq + 1)
  assert.equal(seqToOp.has(recRes.seq), false, 'resending the lost op must not append a duplicate')
  seqToOp.set(recRes.seq, { writer: silentWriter, i: countPerWriter - 1, targetId: recRes.targetId, rev: recRes.rev })
  opToDone.set(recoverReq.opId, recRes)
  assert.equal((await waitExit(rw, 30000)).code, 0, rw.stderrText())
  assert.equal(seqToOp.size, 400); for (let s = 1; s <= 400; s++) assert.ok(seqToOp.has(s), 'missing seq ' + s)
  t.diagnostic(`T05: 8 writers x 50 ops = 400 appends; silent-recovered seq=${recRes.seq}; replays=${replays.length}; OP_REUSED probes=${reuses.length}`)

  // 再重投一次：回执逐字段相同，throughSeq/rev 不动。
  const rw2 = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor: fx.workers[silentWriter], request: recoverReq })
  const again = (await rw2.waitEvent((e) => e.event === 'result', 30000, 'replay recovery')).result
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.seq, recRes.seq); assert.equal(again.rev, recRes.rev); assert.equal(again.targetId, recRes.targetId)
  assert.equal((await waitExit(rw2, 30000)).code, 0, rw2.stderrText())

  const inspected = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(inspected.ok, true, JSON.stringify(inspected))
  assert.equal(inspected.type, 'log'); assert.equal(inspected.pointerId, created.pointerId)
  assert.equal(inspected.throughSeq, 400); assert.equal(inspected.rev, 401); assert.equal(inspected.closed, false)

  const { items, frozen } = await readAll(ts, fx.logId, fx.workers[0], { limit: 30 })
  assert.equal(frozen.rev, 401); assert.equal(frozen.throughSeq, 400); assert.equal(frozen.closed, false); assert.equal(frozen.pointerId, created.pointerId)
  assert.equal(items.length, 400, 'directory must return every committed entry exactly once')
  items.forEach((it, idx) => {
    assert.equal(it.seq, idx + 1, 'directory must be in seq order with no gaps')
    const op = seqToOp.get(it.seq)
    assert.ok(op, 'unknown seq ' + it.seq)
    assert.equal(it.rev, op.rev, 'item rev mismatch at seq ' + it.seq)
    assert.equal(it.targetId, op.targetId, 'item targetId mismatch at seq ' + it.seq)
    assert.equal(it.actorSessionId, fx.workers[op.writer], 'item actor mismatch at seq ' + it.seq)
    assert.equal(it.summary, `race target ${op.writer}/${op.i % 2}`, 'item summary should project the live target at seq ' + it.seq)
    assert.equal(it.source, 'internal')
    assert.equal(typeof it.time, 'number')
    assert.equal(Object.hasOwn(it, 'opId'), false, 'directory must not expose opId')
    assert.equal(Object.hasOwn(it, 'detail'), false, 'directory must not expose target body')
    if (op.i > 0 && op.i % 10 === 0) assert.equal(it.replyTo, perWriter[op.writer][0].seq)
    else assert.equal(Object.hasOwn(it, 'replyTo'), false)
  })
  // 单条读：live #seq 的 rev 是该条追加修订，目标为原 UUID。
  const single = await ts.resolve(`${fx.logId}#201`, fx.workers[0])
  assert.equal(single.ok, true, JSON.stringify(single))
  assert.equal(single.pointerId, created.pointerId); assert.equal(single.seq, 201); assert.equal(single.mode, 'live')
  assert.equal(single.targetId, seqToOp.get(201).targetId); assert.equal(single.rev, seqToOp.get(201).rev)

  // 只增 SQLite：主记忆库字节不变；侧车与主库同目录且不存正文/摘要；不代建指针库。
  assert.deepEqual(await fs.readFile(fx.memoryFile), before, 'append/list must not rewrite memory.json')
  const entries = await fs.readdir(fx.dir)
  assertLogSidecarLocation(fx, entries)
  await assertLogDbHasNoBodies(fx.dir)
})

// ───────────────────────── T09：主锁忙必须 BUSY，不无锁降级 ─────────────────────────
test('T09 主锁被外部进程持有：create/append 有界异步 BUSY，不建库不耗序号；释放后同 opId 只提交一次', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const before = await fs.readFile(fx.memoryFile)
  const actor = fx.workers[0]
  const targets = fx.targets.get(actor)
  const hold = async () => {
    const h = startWorker(fx, { mode: 'hold-lock', memoryFile: fx.memoryFile, staleMs: 60000 })
    const ev = await h.waitEvent((e) => e.event === 'locked' || e.event === 'lock-failed', 30000, 'locked')
    assert.equal(ev.event, 'locked', 'failed to hold main lock: ' + JSON.stringify(ev))
    return h
  }
  const release = async (h) => {
    h.send('release')
    await h.waitEvent((e) => e.event === 'released', 20000, 'released')
    const x = await waitExit(h, 20000)
    assert.equal(x.code, 0, 'hold-lock exit: ' + h.stderrText())
  }

  // 1) 无侧车时 create 遇主锁被占：BUSY、不得初始化 SQLite（先主锁后 SQLite）。
  let holder = await hold()
  try {
    const cw = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 400, actor: fx.owner, request: { id: fx.logId, action: 'create', type: 'log', opId: 'create-under-lock' } })
    const ev = await cw.waitEvent((e) => e.event === 'result', 20000, 'create-busy')
    assert.equal((await waitExit(cw, 20000)).code, 0, cw.stderrText())
    assertFail(ev.result, 'BUSY', 'create under held main lock')
    assert.ok(ev.elapsedMs >= 100, 'BUSY must be a bounded async wait, not instant: ' + ev.elapsedMs)
    assert.ok(ev.elapsedMs < 15000, 'BUSY wait must be bounded: ' + ev.elapsedMs)
    const entries = await fs.readdir(fx.dir)
    assert.equal(entries.some((n) => n.includes('.task-logs.sqlite')), false, 'BUSY create must not create the sidecar DB: ' + entries.join(','))
  } finally { await release(holder) }

  // 释放后用同 opId 重试：只建一次。
  const c2 = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor: fx.owner, request: { id: fx.logId, action: 'create', type: 'log', opId: 'create-under-lock' } })
  const c2r = (await c2.waitEvent((e) => e.event === 'result', 30000, 'create after release')).result
  assert.equal((await waitExit(c2, 30000)).code, 0, c2.stderrText())
  assert.equal(c2r.ok, true, 'create after lock release failed: ' + JSON.stringify(c2r))
  assert.equal(c2r.rev, 1); assert.equal(c2r.throughSeq, 0); assert.match(c2r.pointerId, UUID_RE)
  assertLogSidecarLocation(fx, await fs.readdir(fx.dir))

  // 2) append 遇主锁被占：BUSY、未提交不耗 seq；释放后同 opId 得到 seq 1。
  holder = await hold()
  try {
    const aw = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 400, actor, request: { id: fx.logId, action: 'append', target: targets[0], opId: 'append-under-lock' } })
    const ev = await aw.waitEvent((e) => e.event === 'result', 20000, 'append-busy')
    assert.equal((await waitExit(aw, 20000)).code, 0, aw.stderrText())
    assertFail(ev.result, 'BUSY', 'append under held main lock')
    assert.ok(ev.elapsedMs >= 100, 'append BUSY must wait asynchronously: ' + ev.elapsedMs)
    assert.ok(ev.elapsedMs < 15000, 'append BUSY wait must be bounded: ' + ev.elapsedMs)
  } finally { await release(holder) }
  const during = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(during.ok, true, JSON.stringify(during))
  assert.equal(during.throughSeq, 0, 'BUSY append must not commit or consume a seq'); assert.equal(during.rev, 1); assert.equal(during.closed, false)
  const a2 = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor, request: { id: fx.logId, action: 'append', target: targets[0], opId: 'append-under-lock' } })
  const a2r = (await a2.waitEvent((e) => e.event === 'result', 30000, 'append after release')).result
  assert.equal((await waitExit(a2, 30000)).code, 0, a2.stderrText())
  assert.equal(a2r.ok, true, 'append after release failed: ' + JSON.stringify(a2r))
  assert.equal(a2r.seq, 1); assert.equal(a2r.rev, 2); assert.equal(a2r.targetId, targets[0]); assert.equal(a2r.pointerId, c2r.pointerId)
  const after = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(after.throughSeq, 1); assert.equal(after.rev, 2)
  assert.deepEqual(await fs.readFile(fx.memoryFile), before, 'TaskLogStore writes must not rewrite memory.json')
})

// ───────────────────────── T05/T09：SIGKILL 中断恢复 ─────────────────────────
test('T05/T09 SIGKILL 打断写入进程：已回执同号取回原 seq，未回执同号补交且全日志无重无漏', { timeout: 300000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'create-log' }, fx.owner)
  assert.equal(created.ok, true, JSON.stringify(created))
  const actor = fx.workers[0]
  const targets = fx.targets.get(actor)
  const rounds = 3, perRound = 30
  let roundBase = 0
  const seqToOp = new Map()
  let firstSeq = null
  for (let round = 0; round < rounds; round++) {
    const prefix = `kill${round}`
    const w = startWorker(fx, {
      mode: 'hammer', memoryFile: fx.memoryFile, busyMs: 8000, actor, logId: fx.logId,
      prefix, count: perRound, targets, busyRetries: 30, busyRetryDelayMs: 20,
    })
    // 等到至少 5 个已提交回执后，在子进程仍继续写时硬杀（覆盖持锁/事务内/提交后未回执三种断点）。
    await w.waitEvent((e) => e.event === 'done' && e.i >= 5, 40000, 'five receipts')
    w.kill()
    const killed = await waitExit(w, 20000)
    assert.ok(killed.code !== 0 || killed.signal !== null, 'SIGKILL must terminate the writer abnormally: ' + JSON.stringify(killed))
    const pre = w.events.filter((e) => e.event === 'done').map((e) => ({ i: e.i, seq: e.seq, rev: e.rev }))
    assert.ok(pre.length >= 5, 'need receipts before kill')
    // 取证：硬杀瞬间是否留下主锁文件 / SQLite rollback journal（命中持锁或事务内断点）。
    const lockLeft = fsSync.existsSync(fx.memoryFile + '.lock')
    const journalLeft = fsSync.existsSync(fx.memoryFile + '.task-logs.sqlite-journal')
    // 杀后先读一次（短 busyMs；可能因热日志/残锁失败，仅取证不强制断言）：
    // throughSeq 大于已收回执数即证明「已提交但回执丢失」真实发生，随后重投返回原 seq。
    let postKillThroughSeq = null
    try {
      const d = await inspectLog(new TaskLogStore(fx.store, { busyMs: 200 }), fx.logId, fx.owner)
      if (d.ok === true) postKillThroughSeq = d.throughSeq
    } catch {}
    t.diagnostic(`SIGKILL round ${round}: pre-kill receipts=${pre.length}, postKillThroughSeq=${postKillThroughSeq}, lockLeft=${lockLeft}, journalLeft=${journalLeft}`)
    for (const p of pre) {
      assert.equal(p.rev, p.seq + 1)
      assert.ok(p.seq > roundBase && p.seq <= roundBase + perRound, 'pre-kill seq outside round block')
      assert.equal(seqToOp.has(p.seq), false, 'duplicate pre-kill seq ' + p.seq)
      seqToOp.set(p.seq, { round, i: p.i, targetId: targets[p.i % targets.length], rev: p.rev })
    }
    if (round === 0) firstSeq = pre[0].seq
    // 已确认旧进程退出；等其可能的残留主锁超过恢复进程的短 stale 阈值后再重投同批 opId。
    await sleep(250)
    const rw = startWorker(fx, {
      mode: 'hammer', memoryFile: fx.memoryFile, busyMs: 8000, lockStaleMs: 150, actor, logId: fx.logId,
      prefix, count: perRound, targets, busyRetries: 40, busyRetryDelayMs: 20,
    })
    const rex = await waitExit(rw, 120000)
    assert.equal(rex.code, 0, `recovery round ${round} exit=${rex.code}/${rex.signal} stderr=${rw.stderrText()} last=${JSON.stringify(rw.events.slice(-3))}`)
    const recovered = rw.events.filter((e) => e.event === 'done')
    assert.equal(recovered.length, perRound, 'every op must return a receipt after recovery: ' + JSON.stringify(rw.events.filter((e) => e.event === 'error')))
    const seqByOp = new Map()
    for (const e of recovered) {
      assert.equal(e.opId, `${prefix}-${e.i}`)
      assert.equal(e.targetId, targets[e.i % targets.length])
      assert.equal(e.rev, e.seq + 1)
      assert.equal(seqByOp.has(e.i), false, 'duplicate recovery receipt for op ' + e.i)
      seqByOp.set(e.i, e.seq)
      assert.ok(e.seq > roundBase && e.seq <= roundBase + perRound, `seq ${e.seq} outside round block ${roundBase + 1}..${roundBase + perRound}`)
    }
    // 杀前已收到的回执：同号重投必须返回原 seq（不在已提交项后面重复追加）。
    for (const p of pre) assert.equal(seqByOp.get(p.i), p.seq, `op ${prefix}-${p.i} replay after SIGKILL changed seq`);
    const seqs = [...seqByOp.values()].sort((a, b) => a - b)
    assert.deepEqual(seqs, Array.from({ length: perRound }, (_, k) => roundBase + k + 1), `round ${round} seq block must be contiguous`)
    // 跨轮累计：最终目录核对需要每一轮 seq→op 的映射（同轮恢复项覆盖杀前占位，值相同）。
    for (const e of recovered) seqToOp.set(seqByOp.get(e.i), { round, i: e.i, targetId: e.targetId, rev: e.rev })
    t.diagnostic(`SIGKILL round ${round}: recovered=${recovered.length}, seq block=${roundBase + 1}..${roundBase + perRound}`)
    roundBase += perRound
  }
  const total = rounds * perRound
  const inspected = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(inspected.ok, true, JSON.stringify(inspected))
  assert.equal(inspected.throughSeq, total, 'kill recovery must not lose or duplicate appends')
  assert.equal(inspected.rev, total + 1); assert.equal(inspected.closed, false)

  // 对第一条 op 再重投：跨多轮/多次恢复后仍是原回执。
  const replay = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor, request: { id: fx.logId, action: 'append', target: targets[0], opId: 'kill0-0' } })
  const replayRes = (await replay.waitEvent((e) => e.event === 'result', 30000, 'replay kill0-0')).result
  assert.equal((await waitExit(replay, 30000)).code, 0, replay.stderrText())
  assert.equal(replayRes.ok, true, JSON.stringify(replayRes)); assert.equal(replayRes.seq, firstSeq)
  const afterReplay = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(afterReplay.throughSeq, total); assert.equal(afterReplay.rev, total + 1)

  const { items, frozen } = await readAll(ts, fx.logId, fx.owner, { limit: 30 })
  assert.equal(frozen.throughSeq, total); assert.equal(frozen.rev, total + 1); assert.equal(frozen.closed, false)
  assert.equal(items.length, total)
  items.forEach((it, idx) => {
    assert.equal(it.seq, idx + 1)
    const op = seqToOp.get(it.seq)
    assert.ok(op, 'unknown seq ' + it.seq)
    assert.equal(it.targetId, op.targetId, 'targetId mismatch after recovery at seq ' + it.seq)
    assert.equal(it.actorSessionId, actor); assert.equal(it.rev, op.rev)
  })
  await assertLogDbHasNoBodies(fx.dir)
})

// ───────────────────────── 显式封写 close ─────────────────────────
test('P3 显式封写 close：仅主会话、expectedRev 冲突、封后新写 CLOSED、旧操作重放原回执、成员仍可读', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2, ownerTargets: 1 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const before = await fs.readFile(fx.memoryFile)
  const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'start' }, fx.owner)
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.match(created.pointerId, UUID_RE); assert.equal(created.rev, 1); assert.equal(created.throughSeq, 0); assert.equal(created.closed, false)
  const createdAgain = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'start' }, fx.owner)
  assert.equal(createdAgain.ok, true, JSON.stringify(createdAgain))
  assert.equal(createdAgain.pointerId, created.pointerId); assert.equal(createdAgain.rev, 1); assert.equal(createdAgain.throughSeq, 0)
  assertFail(await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'start-2' }, fx.owner), 'CONFLICT', 'create with new opId on existing log')

  const w = fx.workers[0]
  const wt = fx.targets.get(w)
  const ot = fx.ownerTargets
  const a1 = await ts.manage({ id: fx.logId, action: 'append', target: wt[0], opId: 'w-0' }, w)
  assert.equal(a1.ok, true, JSON.stringify(a1))
  assert.equal(a1.seq, 1); assert.equal(a1.rev, 2); assert.equal(a1.targetId, wt[0]); assert.equal(a1.pointerId, created.pointerId); assert.equal(a1.opId, 'w-0')
  const a2 = await ts.manage({ id: fx.logId, action: 'append', target: ot[0], opId: 'o-0' }, fx.owner)
  assert.equal(a2.ok, true, JSON.stringify(a2))
  assert.equal(a2.seq, 2); assert.equal(a2.rev, 3); assert.equal(a2.targetId, ot[0])
  const a3 = await ts.manage({ id: fx.logId, action: 'append', target: wt[1], opId: 'w-1', replyTo: 1 }, w)
  assert.equal(a3.ok, true, JSON.stringify(a3))
  assert.equal(a3.seq, 3); assert.equal(a3.rev, 4); assert.equal(a3.targetId, wt[1]); assert.equal(a3.replyTo, 1)
  assertFail(await ts.manage({ id: fx.logId, action: 'append', target: wt[0], opId: 'w-bad-reply', replyTo: 0 }, w), 'INVALID_REPLY', 'replyTo 0')
  assertFail(await ts.manage({ id: fx.logId, action: 'append', target: wt[0], opId: 'w-bad-reply-2', replyTo: 99 }, w), 'INVALID_REPLY', 'replyTo future')

  // expectedRev 过期 → CONFLICT 带 currentRev，不封写。
  const stale = await ts.manage({ id: fx.logId, action: 'close', expectedRev: 3, opId: 'seal-stale' }, fx.owner)
  assertFail(stale, 'CONFLICT', 'close stale expectedRev'); assert.equal(stale.currentRev, 4)
  const stillOpen = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(stillOpen.ok, true, JSON.stringify(stillOpen))
  assert.equal(stillOpen.closed, false); assert.equal(stillOpen.throughSeq, 3); assert.equal(stillOpen.rev, 4)
  // 非主会话（即使绑定 pending worker）不得关闭。
  assertFail(await ts.manage({ id: fx.logId, action: 'close', expectedRev: 4, opId: 'w-close' }, w), 'UNAVAILABLE', 'worker close')
  assertFail(await ts.manage({ id: fx.logId, action: 'close', expectedRev: 4, opId: 'stranger-close' }, 'race-stranger-' + fx.tagBase), 'UNAVAILABLE', 'stranger close')

  const sealed = await ts.manage({ id: fx.logId, action: 'close', expectedRev: 4, opId: 'seal-1' }, fx.owner)
  assert.equal(sealed.ok, true, JSON.stringify(sealed))
  assert.equal(sealed.pointerId, created.pointerId); assert.equal(sealed.opId, 'seal-1')
  assert.equal(sealed.rev, 5); assert.equal(sealed.throughSeq, 3); assert.equal(sealed.closed, true)
  // 同 opId 同参 close 重放：原回执；新 opId 再 close：CLOSED。
  const sealedAgain = await ts.manage({ id: fx.logId, action: 'close', expectedRev: 4, opId: 'seal-1' }, fx.owner)
  assert.equal(sealedAgain.ok, true, JSON.stringify(sealedAgain)); assert.equal(sealedAgain.rev, 5); assert.equal(sealedAgain.throughSeq, 3); assert.equal(sealedAgain.closed, true)
  assertFail(await ts.manage({ id: fx.logId, action: 'close', expectedRev: 5, opId: 'seal-2' }, fx.owner), 'CLOSED', 'second close with new opId')
  // 封后新写一律 CLOSED。
  assertFail(await ts.manage({ id: fx.logId, action: 'append', target: wt[0], opId: 'w-2' }, w), 'CLOSED', 'worker append after explicit close')
  assertFail(await ts.manage({ id: fx.logId, action: 'append', target: ot[0], opId: 'o-1' }, fx.owner), 'CLOSED', 'owner append after explicit close')
  // 旧操作同参重放：原成功回执，不视为新写；异参：OP_REUSED。
  const replay = await ts.manage({ id: fx.logId, action: 'append', target: wt[1], opId: 'w-1', replyTo: 1 }, w)
  assert.equal(replay.ok, true, JSON.stringify(replay))
  assert.equal(replay.seq, 3); assert.equal(replay.rev, 4); assert.equal(replay.targetId, wt[1]); assert.equal(replay.replyTo, 1); assert.equal(replay.opId, 'w-1')
  assertFail(await ts.manage({ id: fx.logId, action: 'append', target: wt[0], opId: 'w-1' }, w), 'OP_REUSED', 'replay old opId with different target after close')
  assert.equal((await inspectLog(ts, fx.logId, fx.owner)).throughSeq, 3, 'replays must not append after close')

  // 封写后主会话与成员仍可读（分页/单条），冻结字段一致。
  for (const reader of [fx.owner, w]) {
    const { items, frozen } = await readAll(ts, fx.logId, reader, { limit: 2 })
    assert.deepEqual(frozen, { pointerId: created.pointerId, rev: 5, throughSeq: 3, closed: true })
    assert.deepEqual(items.map((it) => [it.seq, it.rev, it.actorSessionId, it.targetId, it.replyTo]), [
      [1, 2, w, wt[0], undefined],
      [2, 3, fx.owner, ot[0], undefined],
      [3, 4, w, wt[1], 1],
    ])
  }
  const single = await ts.resolve(`${fx.logId}#3`, w)
  assert.equal(single.ok, true, JSON.stringify(single))
  assert.equal(single.pointerId, created.pointerId); assert.equal(single.seq, 3); assert.equal(single.rev, 4); assert.equal(single.mode, 'live'); assert.equal(single.targetId, wt[1]); assert.equal(single.replyTo, 1)
  assert.deepEqual(await fs.readFile(fx.memoryFile), before, 'Log create/append/close must not rewrite memory.json')

  // 图随后正常收尾：已封的 Log 由 sealTaskLogs 幂等接上，字段一致；封后旧操作重放与读取仍可用。
  const archived = await fx.store.closeTask({ taskId: fx.taskId, conclusion: 'explicit seal then close', sessionId: fx.owner })
  assert.equal(archived.ok, true, JSON.stringify(archived))
  const graph = await readGraph(fx)
  assert.ok(graph.tags.includes('closed')); assert.equal(graph.tags.includes('open'), false)
  assert.ok(archived.discussion, 'close receipt must carry discussion entry: ' + JSON.stringify(archived))
  assert.deepEqual(archived.discussion, graph.task.discussion, 'receipt.discussion must equal graph.task.discussion')
  assert.deepEqual(graph.task.discussion, { id: fx.logId, pointerId: created.pointerId, rev: 5, throughSeq: 3, closed: true })
  assert.equal(JSON.stringify(graph.task.discussion).includes('race target'), false, 'discussion entry must not embed titles')
  const replayAfterGraphClose = await ts.manage({ id: fx.logId, action: 'append', target: wt[0], opId: 'w-0' }, w)
  assert.equal(replayAfterGraphClose.ok, true, JSON.stringify(replayAfterGraphClose))
  assert.equal(replayAfterGraphClose.seq, 1); assert.equal(replayAfterGraphClose.rev, 2); assert.equal(replayAfterGraphClose.targetId, wt[0])
  const afterGraphClose = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(afterGraphClose.throughSeq, 3); assert.equal(afterGraphClose.rev, 5); assert.equal(afterGraphClose.closed, true)
  assertFail(await ts.manage({ id: fx.logId, action: 'append', target: wt[0], opId: 'w-after-graph-close' }, w), 'CLOSED', 'append after graph close')
  const stillReadable = await readAll(ts, fx.logId, w, { limit: 10 })
  assert.equal(stillReadable.items.length, 3); assert.equal(stillReadable.frozen.closed, true)
  await assertLogDbHasNoBodies(fx.dir)
})

// ───────────────────────── T10：append 与 closeTask 并发 ─────────────────────────
test('T10 追加与 closeTask 并发：所有成功追加都落在封写 throughSeq 内，封后 create/append 一律 CLOSED，成员可读', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2, ownerTargets: 1 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'create-log' }, fx.owner)
  assert.equal(created.ok, true, JSON.stringify(created))
  const actor = fx.workers[0]
  const targets = fx.targets.get(actor)
  const ot = fx.ownerTargets
  const gateFile = path.join(fx.dir, '.gate-close-task')
  const racer = startWorker(fx, {
    mode: 'append-until-closed', memoryFile: fx.memoryFile, busyMs: 8000, actor, logId: fx.logId,
    prefix: 'cc', targets, maxOps: 5000, pauseMs: 0, busyRetries: 30, busyRetryDelayMs: 15, gateFile,
  })
  await racer.waitEvent((e) => e.event === 'ready', 20000, 'ready')
  await fs.writeFile(gateFile, 'go')
  await racer.waitEvent((e) => e.event === 'done' && racer.events.filter((x) => x.event === 'done').length >= 12, 30000, 'twelve appends')
  let archived = null, lastFail = null
  for (let attempt = 0; attempt < 12 && !archived; attempt++) {
    const r = await fx.store.closeTask({ taskId: fx.taskId, conclusion: 'race close', sessionId: fx.owner })
    if (r.ok) archived = r; else { lastFail = r; await sleep(30) }
  }
  assert.ok(archived, 'closeTask never succeeded: ' + JSON.stringify(lastFail))
  const stopEv = await racer.waitEvent((e) => ['closed', 'error', 'exhausted'].includes(e.event), 60000, 'racer stop')
  assert.equal(stopEv.event, 'closed', 'racing writer must observe CLOSED: ' + JSON.stringify(stopEv))
  const rex = await waitExit(racer, 30000)
  assert.equal(rex.code, 0, racer.stderrText() + ' last=' + JSON.stringify(racer.events.slice(-3)))

  const doneEvents = racer.events.filter((e) => e.event === 'done')
  assert.ok(doneEvents.length >= 3, 'pre-close appends must have succeeded')
  assert.equal(stopEv.successes, doneEvents.length, 'CLOSED event success count must match done receipts')
  const k = doneEvents.length
  const sorted = doneEvents.map((e) => e.seq).sort((a, b) => a - b)
  assert.equal(new Set(sorted).size, k, 'duplicate seq among racing success receipts')
  assert.deepEqual(sorted, Array.from({ length: k }, (_, i) => i + 1), 'successful appends must be contiguous 1..throughSeq')
  const seqToDone = new Map()
  for (const e of doneEvents) {
    assert.equal(e.opId, `cc-${e.i}`); assert.equal(e.targetId, targets[e.i % targets.length]); assert.equal(e.rev, e.seq + 1)
    seqToDone.set(e.seq, e)
  }
  const firstOp = doneEvents.find((e) => e.i === 0)
  assert.ok(firstOp && firstOp.seq === 1, 'op cc-0 must be seq 1')

  const graph = await readGraph(fx)
  assert.ok(graph.tags.includes('closed'), 'graph must be closed: ' + graph.tags.join(',')); assert.equal(graph.tags.includes('open'), false)
  assert.equal(typeof graph.task.closedAt, 'number', 'closed graph must record closedAt')
  assert.ok(archived.discussion, 'close receipt must carry discussion entry: ' + JSON.stringify(archived))
  assert.deepEqual(archived.discussion, graph.task.discussion, 'receipt.discussion must equal graph.task.discussion')
  assert.deepEqual(graph.task.discussion, { id: fx.logId, pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  assert.equal(JSON.stringify(graph.task.discussion).includes('race target'), false, 'discussion entry must not embed titles')
  t.diagnostic(`closeTask 并发: successes=${k}, seal=${JSON.stringify(graph.task.discussion)}`)

  // 新进程读取：封写状态、清单与图/回执一致；pending 绑定成员仍可读（含 #seq 单条）。
  const reader = new TaskLogStore(new MemoryStore(fx.memoryFile), { busyMs: 8000 })
  const inspected = await inspectLog(reader, fx.logId, fx.owner)
  assert.equal(inspected.ok, true, JSON.stringify(inspected))
  assert.deepEqual({ pointerId: inspected.pointerId, rev: inspected.rev, throughSeq: inspected.throughSeq, closed: inspected.closed },
    { pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  const { items, frozen } = await readAll(reader, fx.logId, actor, { limit: 15 })
  assert.equal(items.length, k, 'directory must list exactly the successfully appended entries')
  assert.deepEqual(frozen, { pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  items.forEach((it, idx) => {
    assert.equal(it.seq, idx + 1)
    const found = seqToDone.get(it.seq)
    assert.ok(found, 'directory contains seq without success receipt: ' + it.seq)
    assert.equal(it.rev, found.rev); assert.equal(it.targetId, found.targetId); assert.equal(it.actorSessionId, actor)
  })
  const single = await reader.resolve(`${fx.logId}#1`, fx.owner)
  assert.equal(single.ok, true, JSON.stringify(single)); assert.equal(single.seq, 1); assert.equal(single.targetId, firstOp.targetId); assert.equal(single.rev, 2); assert.equal(single.mode, 'live')

  // 旧写者绕过封写：新实例新 opId 的 create/append 都被已关闭图挡住；旧 op 同参重放仍是原回执。
  const bypass = new TaskLogStore(new MemoryStore(fx.memoryFile), { busyMs: 8000 })
  assertFail(await bypass.manage({ id: fx.logId, action: 'append', target: targets[k % targets.length], opId: 'cc-after-close' }, actor), 'CLOSED', 'bypassing-seal worker append')
  assertFail(await bypass.manage({ id: fx.logId, action: 'append', target: ot[0], opId: 'o-after-close' }, fx.owner), 'CLOSED', 'owner append after close')
  assertFail(await bypass.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'recreate-after-close' }, fx.owner), 'CLOSED', 'create after close')
  const replay = await bypass.manage({ id: fx.logId, action: 'append', target: firstOp.targetId, opId: `cc-${firstOp.i}` }, actor)
  assert.equal(replay.ok, true, JSON.stringify(replay))
  assert.equal(replay.seq, firstOp.seq); assert.equal(replay.rev, firstOp.rev); assert.equal(replay.targetId, firstOp.targetId); assert.equal(replay.pointerId, created.pointerId)
  const final = await inspectLog(reader, fx.logId, fx.owner)
  assert.equal(final.throughSeq, k); assert.equal(final.rev, k + 2); assert.equal(final.closed, true)
  const graphAgain = await readGraph(fx)
  assert.deepEqual(graphAgain.task.discussion, graph.task.discussion, 'post-seal attempts/replays must not change the seal entry')
  await assertLogDbHasNoBodies(fx.dir)
})

// ───────────────────────── T10：append 与 expireTask 并发 ─────────────────────────
test('T10 追加与 expireTask 并发：过期封写 throughSeq 覆盖全部成功追加，过期后 create/append 一律 CLOSED，成员可读', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2, ownerTargets: 1 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'create-log' }, fx.owner)
  assert.equal(created.ok, true, JSON.stringify(created))
  const actor = fx.workers[0]
  const targets = fx.targets.get(actor)
  const ot = fx.ownerTargets
  const gateFile = path.join(fx.dir, '.gate-expire-task')
  const racer = startWorker(fx, {
    mode: 'append-until-closed', memoryFile: fx.memoryFile, busyMs: 8000, actor, logId: fx.logId,
    prefix: 'ec', targets, maxOps: 5000, pauseMs: 0, busyRetries: 30, busyRetryDelayMs: 15, gateFile,
  })
  await racer.waitEvent((e) => e.event === 'ready', 20000, 'ready')
  await fs.writeFile(gateFile, 'go')
  await racer.waitEvent((e) => e.event === 'done' && racer.events.filter((x) => x.event === 'done').length >= 12, 30000, 'twelve appends')
  let expired = null, lastFail = null, usedNow = null
  for (let attempt = 0; attempt < 12 && !expired; attempt++) {
    const now = Date.now()
    const r = await fx.store.expireTask({ taskId: fx.taskId, now, maxOpenMs: 0 })
    if (r && r.ok) { expired = r; usedNow = now } else { lastFail = r; await sleep(30) }
  }
  assert.ok(expired, 'expireTask never succeeded: ' + JSON.stringify(lastFail))
  const stopEv = await racer.waitEvent((e) => ['closed', 'error', 'exhausted'].includes(e.event), 60000, 'racer stop')
  assert.equal(stopEv.event, 'closed', 'racing writer must observe CLOSED after expire: ' + JSON.stringify(stopEv))
  const rex = await waitExit(racer, 30000)
  assert.equal(rex.code, 0, racer.stderrText() + ' last=' + JSON.stringify(racer.events.slice(-3)))

  const doneEvents = racer.events.filter((e) => e.event === 'done')
  assert.ok(doneEvents.length >= 3, 'pre-expire appends must have succeeded')
  assert.equal(stopEv.successes, doneEvents.length, 'CLOSED event success count must match done receipts')
  const k = doneEvents.length
  const sorted = doneEvents.map((e) => e.seq).sort((a, b) => a - b)
  assert.equal(new Set(sorted).size, k, 'duplicate seq among racing success receipts')
  assert.deepEqual(sorted, Array.from({ length: k }, (_, i) => i + 1), 'successful appends must be contiguous 1..throughSeq')
  const seqToDone = new Map()
  for (const e of doneEvents) {
    assert.equal(e.opId, `ec-${e.i}`); assert.equal(e.targetId, targets[e.i % targets.length]); assert.equal(e.rev, e.seq + 1)
    seqToDone.set(e.seq, e)
  }
  const firstOp = doneEvents.find((e) => e.i === 0)
  assert.ok(firstOp && firstOp.seq === 1, 'op ec-0 must be seq 1')

  const graph = await readGraph(fx)
  assert.ok(graph.tags.includes('closed'), 'expired graph must carry closed tag: ' + graph.tags.join(','))
  assert.ok(graph.tags.includes('expired'), 'expired graph must carry expired tag: ' + graph.tags.join(','))
  assert.equal(graph.tags.includes('open'), false)
  assert.equal(graph.task.reclaimedAt, usedNow, 'graph must record reclaimedAt')
  assert.equal(expired.reclaimedAt, usedNow)
  assert.ok(expired.discussion, 'expire receipt must carry discussion entry: ' + JSON.stringify(expired))
  assert.deepEqual(expired.discussion, graph.task.discussion, 'receipt.discussion must equal graph.task.discussion')
  assert.deepEqual(graph.task.discussion, { id: fx.logId, pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  assert.equal(JSON.stringify(graph.task.discussion).includes('race target'), false, 'discussion entry must not embed titles')
  t.diagnostic(`expireTask 并发: successes=${k}, seal=${JSON.stringify(graph.task.discussion)}`)

  const reader = new TaskLogStore(new MemoryStore(fx.memoryFile), { busyMs: 8000 })
  const inspected = await inspectLog(reader, fx.logId, fx.owner)
  assert.equal(inspected.ok, true, JSON.stringify(inspected))
  assert.deepEqual({ pointerId: inspected.pointerId, rev: inspected.rev, throughSeq: inspected.throughSeq, closed: inspected.closed },
    { pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  const { items, frozen } = await readAll(reader, fx.logId, actor, { limit: 15 })
  assert.equal(items.length, k)
  assert.deepEqual(frozen, { pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  items.forEach((it, idx) => {
    assert.equal(it.seq, idx + 1)
    const found = seqToDone.get(it.seq)
    assert.ok(found, 'directory contains seq without success receipt: ' + it.seq)
    assert.equal(it.rev, found.rev); assert.equal(it.targetId, found.targetId); assert.equal(it.actorSessionId, actor)
  })
  const single = await reader.resolve(`${fx.logId}#1`, fx.owner)
  assert.equal(single.ok, true, JSON.stringify(single)); assert.equal(single.targetId, firstOp.targetId); assert.equal(single.rev, 2); assert.equal(single.mode, 'live')

  const bypass = new TaskLogStore(new MemoryStore(fx.memoryFile), { busyMs: 8000 })
  assertFail(await bypass.manage({ id: fx.logId, action: 'append', target: targets[k % targets.length], opId: 'ec-after-expire' }, actor), 'CLOSED', 'bypassing-seal worker append after expire')
  assertFail(await bypass.manage({ id: fx.logId, action: 'append', target: ot[0], opId: 'o-after-expire' }, fx.owner), 'CLOSED', 'owner append after expire')
  assertFail(await bypass.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'recreate-after-expire' }, fx.owner), 'CLOSED', 'create after expire')
  const replay = await bypass.manage({ id: fx.logId, action: 'append', target: firstOp.targetId, opId: `ec-${firstOp.i}` }, actor)
  assert.equal(replay.ok, true, JSON.stringify(replay))
  assert.equal(replay.seq, firstOp.seq); assert.equal(replay.rev, firstOp.rev); assert.equal(replay.targetId, firstOp.targetId); assert.equal(replay.pointerId, created.pointerId)
  const final = await inspectLog(reader, fx.logId, fx.owner)
  assert.equal(final.throughSeq, k); assert.equal(final.rev, k + 2); assert.equal(final.closed, true)
  await assertLogDbHasNoBodies(fx.dir)
})

// ───────────────────────── 首建竞态：双进程并发 create ─────────────────────────
test('P3 同一日志双进程并发 create：同 opId 同回执只建一次；异 opId 仅一胜 CONFLICT(currentRev 1)', { timeout: 120000 }, async (t) => {
  // A) 同 opId 同参：两边都得到同一 pointerId/rev1/throughSeq0。
  {
    const fx = await fixture(t, { workerCount: 0 })
    const gateFile = path.join(fx.dir, '.gate-create-same')
    const req = { id: fx.logId, action: 'create', type: 'log', opId: 'start-same' }
    const w1 = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor: fx.owner, request: req, gateFile })
    const w2 = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor: fx.owner, request: req, gateFile })
    await Promise.all([w1.waitEvent((e) => e.event === 'ready', 20000, 'ready1'), w2.waitEvent((e) => e.event === 'ready', 20000, 'ready2')])
    await fs.writeFile(gateFile, 'go')
    const [e1, e2] = await Promise.all([w1.waitEvent((e) => e.event === 'result', 30000, 'result1'), w2.waitEvent((e) => e.event === 'result', 30000, 'result2')])
    const [x1, x2] = await Promise.all([waitExit(w1, 30000), waitExit(w2, 30000)])
    assert.equal(x1.code, 0, w1.stderrText()); assert.equal(x2.code, 0, w2.stderrText())
    assert.equal(e1.result.ok, true, JSON.stringify(e1.result)); assert.equal(e2.result.ok, true, JSON.stringify(e2.result))
    assert.equal(e1.result.pointerId, e2.result.pointerId, 'same opId concurrent create must share one pointerId')
    assert.equal(e1.result.rev, 1); assert.equal(e2.result.rev, 1); assert.equal(e1.result.throughSeq, 0); assert.equal(e2.result.throughSeq, 0)
    assert.equal(e1.result.closed, false); assert.equal(e2.result.closed, false)
    const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
    const ins = await inspectLog(ts, fx.logId, fx.owner)
    assert.equal(ins.ok, true, JSON.stringify(ins)); assert.equal(ins.rev, 1); assert.equal(ins.throughSeq, 0); assert.equal(ins.closed, false); assert.equal(ins.pointerId, e1.result.pointerId)
    assertLogSidecarLocation(fx, await fs.readdir(fx.dir))
  }
  // B) 异 opId：只建一次，败方 CONFLICT(currentRev=1)；胜者与落盘 inspect 一致。
  {
    const fx = await fixture(t, { workerCount: 0 })
    const gateFile = path.join(fx.dir, '.gate-create-diff')
    const mk = (opId) => startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor: fx.owner, request: { id: fx.logId, action: 'create', type: 'log', opId }, gateFile })
    const w1 = mk('start-a'), w2 = mk('start-b')
    await Promise.all([w1.waitEvent((e) => e.event === 'ready', 20000, 'ready1'), w2.waitEvent((e) => e.event === 'ready', 20000, 'ready2')])
    await fs.writeFile(gateFile, 'go')
    const [e1, e2] = await Promise.all([w1.waitEvent((e) => e.event === 'result', 30000, 'result1'), w2.waitEvent((e) => e.event === 'result', 30000, 'result2')])
    const [x1, x2] = await Promise.all([waitExit(w1, 30000), waitExit(w2, 30000)])
    assert.equal(x1.code, 0, w1.stderrText()); assert.equal(x2.code, 0, w2.stderrText())
    const results = [e1.result, e2.result]
    const winners = results.filter((r) => r && r.ok === true)
    const losers = results.filter((r) => r && r.ok === false)
    assert.equal(winners.length, 1, 'exactly one create may win with distinct opIds: ' + JSON.stringify(results))
    assert.equal(losers.length, 1, JSON.stringify(results))
    assert.equal(winners[0].rev, 1); assert.equal(winners[0].throughSeq, 0); assert.match(winners[0].pointerId, UUID_RE)
    assertFail(losers[0], 'CONFLICT', 'losing distinct-opId create'); assert.equal(losers[0].currentRev, 1)
    const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
    const ins = await inspectLog(ts, fx.logId, fx.owner)
    assert.equal(ins.ok, true, JSON.stringify(ins)); assert.equal(ins.rev, 1); assert.equal(ins.throughSeq, 0); assert.equal(ins.pointerId, winners[0].pointerId)
  }
})

// ───────────────────────── 显式 close 与并发追加 ─────────────────────────
test('P3/T10 显式 close 与另一进程并发追加：成功追加全部 ≤ 封写 throughSeq，封后新写一律 CLOSED，成员仍可读', { timeout: 180000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2, ownerTargets: 1 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const before = await fs.readFile(fx.memoryFile)
  const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'create-log' }, fx.owner)
  assert.equal(created.ok, true, JSON.stringify(created))
  const actor = fx.workers[0]
  const targets = fx.targets.get(actor)
  const ot = fx.ownerTargets
  const gateFile = path.join(fx.dir, '.gate-close-log')
  const racer = startWorker(fx, {
    mode: 'append-until-closed', memoryFile: fx.memoryFile, busyMs: 8000, actor, logId: fx.logId,
    prefix: 'sc', targets, maxOps: 5000, pauseMs: 0, busyRetries: 30, busyRetryDelayMs: 15, gateFile,
  })
  await racer.waitEvent((e) => e.event === 'ready', 20000, 'ready')
  await fs.writeFile(gateFile, 'go')
  await racer.waitEvent((e) => e.event === 'done' && racer.events.filter((x) => x.event === 'done').length >= 12, 30000, 'twelve appends')
  // 显式 close 用 expectedRev 做乐观并发：追加持续改 rev，CONFLICT 后重读再封；只允许一个封写修订生效。
  let sealed = null, lastFail = null, closeAttempts = 0
  for (let attempt = 0; attempt < 120 && !sealed; attempt++) {
    closeAttempts++
    const ins = await inspectLog(ts, fx.logId, fx.owner)
    assert.equal(ins.ok, true, JSON.stringify(ins))
    if (ins.closed) { lastFail = ins; break }
    const r = await ts.manage({ id: fx.logId, action: 'close', expectedRev: ins.rev, opId: `sc-close-${attempt}` }, fx.owner)
    if (r.ok) sealed = r
    else if (r.code === 'CONFLICT') lastFail = r
    else assert.fail('unexpected explicit close result: ' + JSON.stringify(r))
  }
  assert.ok(sealed, 'explicit close never won the race: ' + JSON.stringify(lastFail))
  assert.equal(sealed.closed, true); assert.equal(sealed.pointerId, created.pointerId)
  const stopEv = await racer.waitEvent((e) => ['closed', 'error', 'exhausted'].includes(e.event), 60000, 'racer stop')
  assert.equal(stopEv.event, 'closed', 'racing writer must observe CLOSED: ' + JSON.stringify(stopEv))
  const rex = await waitExit(racer, 30000)
  assert.equal(rex.code, 0, racer.stderrText() + ' last=' + JSON.stringify(racer.events.slice(-3)))
  const doneEvents = racer.events.filter((e) => e.event === 'done')
  assert.ok(doneEvents.length >= 12, 'pre-close appends must have succeeded')
  assert.equal(stopEv.successes, doneEvents.length, 'CLOSED event success count must match done receipts')
  const k = doneEvents.length
  const sorted = doneEvents.map((e) => e.seq).sort((a, b) => a - b)
  assert.equal(new Set(sorted).size, k, 'duplicate seq among racing success receipts')
  assert.deepEqual(sorted, Array.from({ length: k }, (_, i) => i + 1), 'successful appends must be contiguous 1..throughSeq')
  const seqToDone = new Map()
  for (const e of doneEvents) {
    assert.equal(e.opId, `sc-${e.i}`); assert.equal(e.targetId, targets[e.i % targets.length]); assert.equal(e.rev, e.seq + 1)
    seqToDone.set(e.seq, e)
  }
  assert.equal(sealed.throughSeq, k); assert.equal(sealed.rev, k + 2, 'close receipt rev must be throughSeq+2')
  const firstOp = doneEvents.find((e) => e.i === 0)
  assert.ok(firstOp && firstOp.seq === 1, 'op sc-0 must be seq 1')
  t.diagnostic(`explicit close race: successes=${k}, closeAttempts=${closeAttempts}, seal rev=${sealed.rev}`)

  // 显式封写只封 Log，不改任务图（仍 open、无 discussion 字段、主库字节不变）。
  const graph = await readGraph(fx)
  assert.ok(graph.tags.includes('open')); assert.equal(graph.task.discussion, undefined)
  assert.deepEqual(await fs.readFile(fx.memoryFile), before, 'Log create/append/close must not rewrite memory.json')

  const reader = new TaskLogStore(new MemoryStore(fx.memoryFile), { busyMs: 8000 })
  const inspected = await inspectLog(reader, fx.logId, fx.owner)
  assert.equal(inspected.ok, true, JSON.stringify(inspected))
  assert.deepEqual({ pointerId: inspected.pointerId, rev: inspected.rev, throughSeq: inspected.throughSeq, closed: inspected.closed },
    { pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  const { items, frozen } = await readAll(reader, fx.logId, actor, { limit: 20 })
  assert.equal(items.length, k, 'directory must list exactly the successfully appended entries')
  assert.deepEqual(frozen, { pointerId: created.pointerId, rev: k + 2, throughSeq: k, closed: true })
  items.forEach((it, idx) => {
    assert.equal(it.seq, idx + 1)
    const found = seqToDone.get(it.seq)
    assert.ok(found, 'directory contains seq without success receipt: ' + it.seq)
    assert.equal(it.rev, found.rev); assert.equal(it.targetId, found.targetId); assert.equal(it.actorSessionId, actor)
  })
  // 封后新写一律 CLOSED；旧操作同参重放仍是原回执且不新增。
  const bypass = new TaskLogStore(new MemoryStore(fx.memoryFile), { busyMs: 8000 })
  assertFail(await bypass.manage({ id: fx.logId, action: 'append', target: targets[k % targets.length], opId: 'sc-after-close' }, actor), 'CLOSED', 'append after explicit close')
  assertFail(await bypass.manage({ id: fx.logId, action: 'append', target: ot[0], opId: 'o-after-close' }, fx.owner), 'CLOSED', 'owner append after explicit close')
  assertFail(await bypass.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'recreate-after-explicit-close' }, fx.owner), 'CLOSED', 'create after explicit close')
  const replay = await bypass.manage({ id: fx.logId, action: 'append', target: firstOp.targetId, opId: `sc-${firstOp.i}` }, actor)
  assert.equal(replay.ok, true, JSON.stringify(replay))
  assert.equal(replay.seq, firstOp.seq); assert.equal(replay.rev, firstOp.rev); assert.equal(replay.targetId, firstOp.targetId); assert.equal(replay.pointerId, created.pointerId)
  const final = await inspectLog(reader, fx.logId, fx.owner)
  assert.equal(final.throughSeq, k); assert.equal(final.rev, k + 2); assert.equal(final.closed, true)
  await assertLogDbHasNoBodies(fx.dir)
})

// ───────────────────────── 双进程并发同号投递 append ─────────────────────────
test('P3 双进程并发同号 append：同参只追加一次且同回执；同号异参恰一胜一 OP_REUSED', { timeout: 120000 }, async (t) => {
  // A) 同 session、同 opId、同 target 两进程并发投递：两边都成功且回执逐字段相同，日志只有一条。
  {
    const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2 })
    const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
    const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'start' }, fx.owner)
    assert.equal(created.ok, true, JSON.stringify(created))
    const actor = fx.workers[0]
    const target = fx.targets.get(actor)[0]
    const gateFile = path.join(fx.dir, '.gate-dupsame')
    const req = { id: fx.logId, action: 'append', target, opId: 'dup-same' }
    const mk = () => startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor, request: req, gateFile })
    const w1 = mk(), w2 = mk()
    await Promise.all([w1.waitEvent((e) => e.event === 'ready', 20000, 'ready1'), w2.waitEvent((e) => e.event === 'ready', 20000, 'ready2')])
    await fs.writeFile(gateFile, 'go')
    const [e1, e2] = await Promise.all([w1.waitEvent((e) => e.event === 'result', 30000, 'r1'), w2.waitEvent((e) => e.event === 'result', 30000, 'r2')])
    const [x1, x2] = await Promise.all([waitExit(w1, 30000), waitExit(w2, 30000)])
    assert.equal(x1.code, 0, w1.stderrText()); assert.equal(x2.code, 0, w2.stderrText())
    assert.equal(e1.result.ok, true, JSON.stringify(e1.result)); assert.equal(e2.result.ok, true, JSON.stringify(e2.result))
    assert.deepEqual(e1.result, e2.result, 'concurrent duplicate deliveries must get the same original receipt')
    assert.equal(e1.result.seq, 1); assert.equal(e1.result.rev, 2); assert.equal(e1.result.targetId, target)
    assert.equal(e1.result.pointerId, created.pointerId); assert.equal(e1.result.opId, 'dup-same')
    const ins = await inspectLog(ts, fx.logId, fx.owner)
    assert.equal(ins.throughSeq, 1, 'same opId must be appended only once'); assert.equal(ins.rev, 2)
    const { items } = await readAll(ts, fx.logId, fx.owner, { limit: 30 })
    assert.equal(items.length, 1); assert.equal(items[0].seq, 1); assert.equal(items[0].targetId, target); assert.equal(items[0].actorSessionId, actor)
  }
  // B) 同 session、同 opId、不同 target 两进程同时投递：先提交者胜，另一个必 OP_REUSED；日志只留胜者一条。
  {
    const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2 })
    const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
    const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'start' }, fx.owner)
    assert.equal(created.ok, true, JSON.stringify(created))
    const actor = fx.workers[0]
    const targets = fx.targets.get(actor)
    const gateFile = path.join(fx.dir, '.gate-dupdiff')
    const mk = (target) => startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor, request: { id: fx.logId, action: 'append', target, opId: 'dup-diff' }, gateFile })
    const w1 = mk(targets[0]), w2 = mk(targets[1])
    await Promise.all([w1.waitEvent((e) => e.event === 'ready', 20000, 'ready1'), w2.waitEvent((e) => e.event === 'ready', 20000, 'ready2')])
    await fs.writeFile(gateFile, 'go')
    const [e1, e2] = await Promise.all([w1.waitEvent((e) => e.event === 'result', 30000, 'r1'), w2.waitEvent((e) => e.event === 'result', 30000, 'r2')])
    const [x1, x2] = await Promise.all([waitExit(w1, 30000), waitExit(w2, 30000)])
    assert.equal(x1.code, 0, w1.stderrText()); assert.equal(x2.code, 0, w2.stderrText())
    const results = [e1.result, e2.result]
    const winners = results.filter((r) => r && r.ok === true)
    const losers = results.filter((r) => r && r.ok === false)
    assert.equal(winners.length, 1, 'exactly one payload may commit for an opId: ' + JSON.stringify(results))
    assert.equal(losers.length, 1, JSON.stringify(results))
    assert.equal(winners[0].seq, 1); assert.equal(winners[0].rev, 2); assert.equal(winners[0].pointerId, created.pointerId)
    assert.ok(targets.includes(winners[0].targetId))
    assertFail(losers[0], 'OP_REUSED', 'concurrent same opId with different target')
    const ins = await inspectLog(ts, fx.logId, fx.owner)
    assert.equal(ins.throughSeq, 1); assert.equal(ins.rev, 2)
    const { items } = await readAll(ts, fx.logId, fx.owner, { limit: 30 })
    assert.equal(items.length, 1); assert.equal(items[0].targetId, winners[0].targetId); assert.equal(items[0].rev, 2)
  }
})

// ───────────────────────── 崩溃遗留主锁：有界 BUSY → stale 回收 ─────────────────────────
test('T09 SIGKILL 持锁进程遗留主锁：默认 stale 期内一律 BUSY 不抢占；确认进程已死后按短 stale 阈值回收并以原 opId 提交一次', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t, { workerCount: 1, targetsPerWorker: 2 })
  const ts = new TaskLogStore(fx.store, { busyMs: 8000 })
  const created = await ts.manage({ id: fx.logId, action: 'create', type: 'log', opId: 'create-log' }, fx.owner)
  assert.equal(created.ok, true, JSON.stringify(created))
  const actor = fx.workers[0]
  const target = fx.targets.get(actor)[0]
  const lockPath = fx.memoryFile + '.lock'
  const holder = startWorker(fx, { mode: 'hold-lock', memoryFile: fx.memoryFile, staleMs: 60000 })
  const lockedEv = await holder.waitEvent((e) => e.event === 'locked' || e.event === 'lock-failed', 30000, 'locked')
  assert.equal(lockedEv.event, 'locked', JSON.stringify(lockedEv))
  assert.equal(fsSync.existsSync(lockPath), true, 'holder must have created the main lock file')
  holder.kill()
  const hx = await waitExit(holder, 20000)
  assert.ok(hx.code !== 0 || hx.signal !== null, 'holder must die abnormally: ' + JSON.stringify(hx))
  assert.equal(fsSync.existsSync(lockPath), true, 'SIGKILL while holding lock must leave a crash residual lock file')

  // 1) 进程刚死、锁文件看起来仍新鲜：默认 30s stale 窗口内 BUSY，不窃锁、不无锁写、不耗序号。
  const request = { id: fx.logId, action: 'append', target, opId: 'after-holder-killed' }
  const blocked = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 350, actor, request })
  const bev = await blocked.waitEvent((e) => e.event === 'result', 20000, 'blocked-by-crash-lock')
  assert.equal((await waitExit(blocked, 20000)).code, 0, blocked.stderrText())
  assertFail(bev.result, 'BUSY', 'append while crash lock is still fresh'); assert.ok(bev.elapsedMs >= 100, 'bounded async BUSY: ' + bev.elapsedMs)
  assert.equal(fsSync.existsSync(lockPath), true, 'fresh crash lock must not be stolen or removed early')
  const during = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(during.throughSeq, 0); assert.equal(during.rev, 1)

  // 2) 已确认持有进程死亡，等锁文件 mtime 超过短 stale 阈值后，新进程回收陈旧锁并提交。
  await sleep(250)
  const recover = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, lockStaleMs: 150, actor, request })
  const rev = await recover.waitEvent((e) => e.event === 'result', 30000, 'recover-after-crash-lock')
  assert.equal((await waitExit(recover, 30000)).code, 0, recover.stderrText())
  assert.equal(rev.result.ok, true, 'recovery after stale lock failed: ' + JSON.stringify(rev.result))
  assert.equal(rev.result.seq, 1); assert.equal(rev.result.rev, 2); assert.equal(rev.result.targetId, target); assert.equal(rev.result.pointerId, created.pointerId)
  const after = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(after.throughSeq, 1); assert.equal(after.rev, 2); assert.equal(after.closed, false)
  assert.equal(fsSync.existsSync(lockPath), false, 'recovered writer must release the stolen lock file')
  // 同号再重投仍是原回执；新号追加得到下一条序号，证明只提交一次。
  const replay = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor, request: { ...request, opId: 'after-holder-killed' } })
  const rp = (await replay.waitEvent((e) => e.event === 'result', 30000, 'replay')).result
  assert.equal((await waitExit(replay, 30000)).code, 0, replay.stderrText())
  assert.equal(rp.ok, true, JSON.stringify(rp)); assert.equal(rp.seq, 1); assert.equal(rp.rev, 2)
  const next = startWorker(fx, { mode: 'request', memoryFile: fx.memoryFile, busyMs: 8000, actor, request: { id: fx.logId, action: 'append', target: fx.targets.get(actor)[1], opId: 'after-holder-next' } })
  const nx = (await next.waitEvent((e) => e.event === 'result', 30000, 'next append')).result
  assert.equal((await waitExit(next, 30000)).code, 0, next.stderrText())
  assert.equal(nx.ok, true, JSON.stringify(nx)); assert.equal(nx.seq, 2); assert.equal(nx.rev, 3)
  const final = await inspectLog(ts, fx.logId, fx.owner)
  assert.equal(final.throughSeq, 2); assert.equal(final.rev, 3)
})



