// test/pointer-races.test.js — 分工 fault：并发、持久化与故障（T04 Ref 并发 / T09 失败恢复）
// 只经公开接口：PointerStore(memoryFile,{busyMs}) / manage / resolve / pointerFileFor。
// 所有夹具都在 os.tmpdir() 的合成目录里，不读不写真实记忆库。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { PointerStore, pointerFileFor } from '../src/pointer-store.js'

const DEV_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER_PATH = path.join(DEV_ROOT, 'test', 'pointer-worker.mjs')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const U = {
  A: '11111111-1111-4111-8111-111111111111',
  B: '22222222-2222-4222-8222-222222222222',
  C: '33333333-3333-4333-8333-333333333333',
  D: '44444444-4444-4444-8444-444444444444',
  E: '55555555-5555-4555-8555-555555555555',
  F: '66666666-6666-4666-8666-666666666666',
}
const MAINT = Object.freeze({ sessionId: 'fault-maint-session', maintainer: true })
const MAINT2 = Object.freeze({ sessionId: 'fault-maint-session-2', maintainer: true })
const READER = Object.freeze({ sessionId: 'fault-reader-session', maintainer: false })
const MARKERS = {}

function makeRecords() {
  const out = []
  for (const [key, id] of Object.entries(U)) {
    const marker = `FAULT-SECRET-BODY-${key}-7c1e9a`
    MARKERS[key] = marker
    out.push({ id, source: 'internal', summary: `fault fixture ${key}`, content: `${marker} body for ${key}`, tags: ['fault-fixture'], createdAt: 1700000000000, updatedAt: 1700000000000 })
  }
  return out
}

function storeOf(fx, busyMs = 1500) { return new PointerStore(fx.memoryFile, { busyMs }) }

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mnemos-fault-'))
  const memoryFile = path.join(dir, 'memory.json')
  const records = makeRecords()
  await fs.writeFile(memoryFile, JSON.stringify(records, null, 2) + '\n')
  const memoryBefore = await fs.readFile(memoryFile)
  const byId = new Map(records.map((r) => [r.id, r]))
  const fx = { dir, memoryFile, memoryBefore, records, byId, lookup: (id) => byId.get(id), pointerDb: pointerFileFor(memoryFile), workers: [] }
  t.after(async () => {
    // 断言失败提前退出时也要清掉仍存活/等 stdin 的子进程，避免测试运行器被管道挂住。
    for (const w of fx.workers) { try { if (w.child.exitCode === null) w.child.kill('SIGKILL') } catch {} }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
  })
  return fx
}

function assertFail(res, code) {
  assert.ok(res && typeof res === 'object', 'expected structured failure, got ' + JSON.stringify(res))
  assert.equal(res.ok, false, `expected failure${code ? ' ' + code : ''}, got ` + JSON.stringify(res))
  if (code) assert.equal(res.code, code, 'unexpected failure code: ' + JSON.stringify(res))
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
  const result = async (timeoutMs = 30000) => {
    const ev = await waitEvent((e) => e.event === 'result' || e.event === 'error', timeoutMs, 'result')
    if (ev.event === 'error') throw new Error('worker error: ' + (ev.error || JSON.stringify(ev)))
    return ev
  }
  const api = {
    child, events, exited, waitEvent, result,
    stderrText: () => stderr,
    send: (line) => child.stdin.write(line + '\n'),
    kill: () => { try { child.kill('SIGKILL') } catch {} },
  }
  if (Array.isArray(fx.workers)) fx.workers.push(api)
  return api
}

// ───────────────────────── 基础：无库只读不初始化 ─────────────────────────
test('无库只读不初始化：resolve/inspect 不建库且 UNAVAILABLE；create 才落盘，新实例冷启可读', { timeout: 60000 }, async (t) => {
  const fx = await fixture(t)
  assert.ok(path.basename(fx.pointerDb).endsWith('.pointers.sqlite'), 'pointerFileFor 文件名应以 .pointers.sqlite 结尾: ' + fx.pointerDb)
  const realDir = await fs.realpath(fx.dir)
  assert.equal(path.dirname(fx.pointerDb).toLowerCase(), realDir.toLowerCase(), '指针库应与规范记忆路径同目录')
  assert.equal(fsSync.existsSync(fx.pointerDb), false)
  const s = storeOf(fx, 800)
  assertFail(await s.resolve('ptr:global/fault/missing', READER, fx.lookup), 'UNAVAILABLE')
  assert.equal(fsSync.existsSync(fx.pointerDb), false, 'resolve 不得创建指针库')
  assertFail(await s.manage({ action: 'inspect', id: 'ptr:global/fault/missing' }, READER, fx.lookup), 'UNAVAILABLE')
  assert.equal(fsSync.existsSync(fx.pointerDb), false, 'inspect 不得创建指针库')
  assertFail(await s.manage({ action: 'history', id: 'ptr:global/fault/missing' }, READER, fx.lookup), 'UNAVAILABLE')
  assert.equal(fsSync.existsSync(fx.pointerDb), false, 'history 不得创建指针库')
  const created = await s.manage({ action: 'create', id: 'ptr:global/fault/alpha', type: 'ref', target: U.A, opId: 'init-alpha' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.rev, 1)
  assert.match(created.pointerId, UUID_RE, 'pointerId 应为内部不可复用 UUID: ' + created.pointerId)
  assert.equal(fsSync.existsSync(fx.pointerDb), true)
  const ok = await storeOf(fx, 800).resolve('ptr:global/fault/alpha', READER, fx.lookup)
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.rev, 1); assert.equal(ok.targetId, U.A); assert.equal(ok.mode, 'live'); assert.equal(ok.pointerId, created.pointerId)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '指针操作不得改动主记忆库')
})

// ───────────────────────── T04：双真实进程同版争写 ─────────────────────────
test('T04 双真实进程同版争写 Ref：仅一方成功，败方 CONFLICT/currentRev，历史无丢写无跳号', { timeout: 180000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/race'
  const s = storeOf(fx, 4000)
  const created = await s.manage({ action: 'create', id: name, type: 'ref', target: U.A, opId: 'race-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created))
  const pointerId = created.pointerId
  let rev = 1
  let current = U.A
  const targetAtRev = new Map([[1, U.A]])
  for (let round = 1; round <= 4; round++) {
    const candidates = [U.B, U.C, U.D, U.E].filter((x) => x !== current)
    const t1 = candidates[0], t2 = candidates[1]
    const gateFile = path.join(fx.dir, `.gate-race-${round}`)
    const req1 = { action: 'set', id: name, target: t1, expectedRev: rev, opId: `race-${round}-p1`, reason: '双进程争写' }
    const req2 = { action: 'set', id: name, target: t2, expectedRev: rev, opId: `race-${round}-p2`, reason: '双进程争写' }
    const w1 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT, gateFile, request: req1 })
    const w2 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT2, gateFile, request: req2 })
    await Promise.all([w1.waitEvent((e) => e.event === 'ready', 20000, 'ready1'), w2.waitEvent((e) => e.event === 'ready', 20000, 'ready2')])
    await fs.writeFile(gateFile, 'go')
    const [e1, e2] = await Promise.all([w1.result(30000), w2.result(30000)])
    const [x1, x2] = await Promise.all([w1.exited, w2.exited])
    assert.equal(x1.code, 0, `p1 退出码 ${x1.code}/${x1.signal} stderr=${w1.stderrText()}`)
    assert.equal(x2.code, 0, `p2 退出码 ${x2.code}/${x2.signal} stderr=${w2.stderrText()}`)
    assert.ok(!e1.result?.threw, 'p1 抛异常而非结构化返回: ' + e1.result?.threw)
    assert.ok(!e2.result?.threw, 'p2 抛异常而非结构化返回: ' + e2.result?.threw)
    const r1 = e1.result, r2 = e2.result
    const winners = [[r1, t1, 'p1', req1.opId], [r2, t2, 'p2', req2.opId]].filter(([r]) => r && r.ok === true)
    assert.equal(winners.length, 1, `第${round}轮应恰好一方成功: ${JSON.stringify({ r1, r2 })}`)
    const [winRes, winTarget, winLabel, winOpId] = winners[0]
    const loseRes = winLabel === 'p1' ? r2 : r1
    t.diagnostic(`round ${round}: winner=${winLabel} rev=${winRes.rev} loser=${loseRes.code}/currentRev=${loseRes.currentRev}`)
    assert.equal(winRes.rev, rev + 1, '胜者应得到下一个修订')
    assert.equal(winRes.targetId, winTarget)
    assert.equal(winRes.previousTarget, current)
    assert.equal(winRes.pointerId, pointerId)
    if (winRes.opId !== undefined) assert.equal(winRes.opId, winOpId)
    assertFail(loseRes, 'CONFLICT')
    assert.equal(loseRes.currentRev, rev + 1, 'CONFLICT 必须带最新 currentRev')
    rev += 1; current = winTarget; targetAtRev.set(rev, current)
    const fresh = storeOf(fx, 1500)
    const live = await fresh.resolve(name, READER, fx.lookup)
    assert.equal(live.ok, true, JSON.stringify(live))
    assert.equal(live.rev, rev); assert.equal(live.targetId, current); assert.equal(live.mode, 'live'); assert.equal(live.pointerId, pointerId)
    const hist = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.ok, true, JSON.stringify(hist))
    assert.ok(Array.isArray(hist.items))
    assert.equal(hist.items.length, rev, '每轮只允许新增一个修订')
    assert.deepEqual(hist.items.map((i) => i.rev), Array.from({ length: rev }, (_, k) => rev - k), 'history 应新→旧连续无重复')
    for (const it of hist.items) assert.equal(it.targetId, targetAtRev.get(it.rev), `rev ${it.rev} 的 targetId 对不上`)
  }
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── T04：侧车缺失时双进程并发 create ─────────────────────────
test('T04 侧车不存在时双进程并发 create：同名只建一次（败方 CONFLICT/currentRev=1），异名都建成且 pointerId 不同、无残留 staging', { timeout: 120000 }, async (t) => {
  // 子场景 A：同名、同为空库、各持不同 opId/target。
  {
    const fx = await fixture(t)
    const name = 'ptr:global/fault/create-race'
    assert.equal(fsSync.existsSync(fx.pointerDb), false, '前置：侧车不存在')
    const gateFile = path.join(fx.dir, '.gate-create-same')
    const w1 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT, gateFile, request: { action: 'create', id: name, type: 'ref', target: U.A, opId: 'cr-same-a' } })
    const w2 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT2, gateFile, request: { action: 'create', id: name, type: 'ref', target: U.B, opId: 'cr-same-b' } })
    await Promise.all([w1.waitEvent((e) => e.event === 'ready'), w2.waitEvent((e) => e.event === 'ready')])
    await fs.writeFile(gateFile, 'go')
    const [e1, e2] = await Promise.all([w1.result(), w2.result()])
    const [x1, x2] = await Promise.all([w1.exited, w2.exited])
    assert.equal(x1.code, 0, `w1 退出码 ${x1.code}/${x1.signal} ${w1.stderrText()}`)
    assert.equal(x2.code, 0, `w2 退出码 ${x2.code}/${x2.signal} ${w2.stderrText()}`)
    const r1 = e1.result, r2 = e2.result
    assert.ok(!r1?.threw && !r2?.threw, 'create 并发不得抛异常: ' + JSON.stringify({ r1, r2 }))
    const winners = [[r1, U.A, 'w1'], [r2, U.B, 'w2']].filter(([r]) => r && r.ok === true)
    assert.equal(winners.length, 1, '同名并发 create 只能有一个成功: ' + JSON.stringify({ r1, r2 }))
    const [win, winTarget] = winners[0]
    const lose = win === r1 ? r2 : r1
    assert.equal(win.rev, 1); assert.equal(win.targetId, winTarget); assert.match(win.pointerId, UUID_RE)
    assertFail(lose, 'CONFLICT'); assert.equal(lose.currentRev, 1, 'create 冲突败方应拿到胜者的 currentRev=1')
    const fresh = storeOf(fx, 1500)
    const live = await fresh.resolve(name, READER, fx.lookup)
    assert.equal(live.ok, true, JSON.stringify(live)); assert.equal(live.rev, 1); assert.equal(live.targetId, winTarget); assert.equal(live.pointerId, win.pointerId)
    const hist = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.ok, true); assert.equal(hist.items.length, 1); assert.equal(hist.items[0].action, 'create'); assert.equal(hist.items[0].rev, 1)
    const leftovers = (await fs.readdir(fx.dir)).filter((f) => f.startsWith('.mnemos-ref-') || f.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], '首次初始化后不得残留 staging 临时文件')
    assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
  }
  // 子场景 B：异名、同为空库并发 create，两者都须成功且各自独立 pointerId。
  {
    const fx = await fixture(t)
    const name1 = 'ptr:global/fault/create-b1', name2 = 'ptr:global/fault/create-b2'
    assert.equal(fsSync.existsSync(fx.pointerDb), false, '前置：侧车不存在')
    const gateFile = path.join(fx.dir, '.gate-create-diff')
    const w1 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT, gateFile, request: { action: 'create', id: name1, type: 'ref', target: U.C, opId: 'cr-diff-1' } })
    const w2 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT2, gateFile, request: { action: 'create', id: name2, type: 'ref', target: U.D, opId: 'cr-diff-2' } })
    await Promise.all([w1.waitEvent((e) => e.event === 'ready'), w2.waitEvent((e) => e.event === 'ready')])
    await fs.writeFile(gateFile, 'go')
    const [e1, e2] = await Promise.all([w1.result(), w2.result()])
    const [x1, x2] = await Promise.all([w1.exited, w2.exited])
    assert.equal(x1.code, 0, `w1 退出码 ${x1.code}/${x1.signal} ${w1.stderrText()}`)
    assert.equal(x2.code, 0, `w2 退出码 ${x2.code}/${x2.signal} ${w2.stderrText()}`)
    const r1 = e1.result, r2 = e2.result
    assert.ok(!r1?.threw && !r2?.threw, 'create 并发不得抛异常: ' + JSON.stringify({ r1, r2 }))
    assert.equal(r1?.ok, true, '异名 create 双方都应成功: ' + JSON.stringify({ r1, r2 }))
    assert.equal(r2?.ok, true, '异名 create 双方都应成功: ' + JSON.stringify({ r1, r2 }))
    assert.equal(r1.rev, 1); assert.equal(r2.rev, 1)
    assert.equal(r1.targetId, U.C); assert.equal(r2.targetId, U.D)
    assert.match(r1.pointerId, UUID_RE); assert.match(r2.pointerId, UUID_RE); assert.notEqual(r1.pointerId, r2.pointerId, '两个指针的 pointerId 必须不同')
    const fresh = storeOf(fx, 1500)
    const l1 = await fresh.resolve(name1, READER, fx.lookup); const l2 = await fresh.resolve(name2, READER, fx.lookup)
    assert.equal(l1.ok, true, JSON.stringify(l1)); assert.equal(l1.rev, 1); assert.equal(l1.targetId, U.C); assert.equal(l1.pointerId, r1.pointerId)
    assert.equal(l2.ok, true, JSON.stringify(l2)); assert.equal(l2.rev, 1); assert.equal(l2.targetId, U.D); assert.equal(l2.pointerId, r2.pointerId)
    for (const n of [name1, name2]) {
      const h = await fresh.manage({ action: 'history', id: n, limit: 30 }, MAINT, fx.lookup)
      assert.equal(h.ok, true); assert.equal(h.items.length, 1)
    }
    const leftovers = (await fs.readdir(fx.dir)).filter((f) => f.startsWith('.mnemos-ref-') || f.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], '并发初始化后不得残留 staging 临时文件')
    assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
  }
})

// ───────────────────────── opId 幂等 / OP_REUSED ─────────────────────────
test('opId 幂等：重放返回原回执不追加历史，同号换目标/版本/动作 OP_REUSED，丢回执跨进程可查回', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/replay'
  const s = storeOf(fx, 4000)
  const createReq = { action: 'create', id: name, type: 'ref', target: U.A, opId: 'rp-create' }
  const c1 = await s.manage(createReq, MAINT, fx.lookup)
  assert.equal(c1.ok, true, JSON.stringify(c1))
  const c1b = await s.manage(createReq, MAINT, fx.lookup)
  assert.equal(c1b.ok, true, JSON.stringify(c1b))
  assert.equal(c1b.rev, 1); assert.equal(c1b.pointerId, c1.pointerId)
  let hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true, JSON.stringify(hist)); assert.equal(hist.items.length, 1, 'create 重放不得追加历史')
  assertFail(await s.manage({ ...createReq, target: U.B }, MAINT, fx.lookup), 'OP_REUSED')
  hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.items.length, 1)
  let live = await s.resolve(name, READER, fx.lookup)
  assert.equal(live.ok, true); assert.equal(live.targetId, U.A); assert.equal(live.rev, 1)

  const setReq = { action: 'set', id: name, target: U.B, expectedRev: 1, opId: 'rp-set-1', reason: '首次换址' }
  const s1 = await s.manage(setReq, MAINT, fx.lookup)
  assert.equal(s1.ok, true, JSON.stringify(s1))
  assert.equal(s1.rev, 2); assert.equal(s1.targetId, U.B); assert.equal(s1.previousTarget, U.A); assert.equal(s1.pointerId, c1.pointerId)
  const s1b = await s.manage(setReq, MAINT, fx.lookup)
  assert.equal(s1b.ok, true, JSON.stringify(s1b))
  assert.equal(s1b.rev, 2); assert.equal(s1b.targetId, U.B); assert.equal(s1b.previousTarget, U.A); assert.equal(s1b.pointerId, c1.pointerId)
  live = await s.resolve(name, READER, fx.lookup)
  assert.equal(live.ok, true); assert.equal(live.rev, 2); assert.equal(live.targetId, U.B)
  hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true); assert.equal(hist.items.length, 2, 'set 重放不得追加历史')
  assert.deepEqual(hist.items.map((i) => i.rev), [2, 1])
  assert.equal(hist.items[0].action, 'set'); assert.equal(hist.items[1].action, 'create')
  assert.equal(hist.items[0].targetId, U.B); assert.equal(hist.items[1].targetId, U.A)

  // 同号变参：目标 / 预期版本 / 动作任一不同都必须 OP_REUSED 且不产生新版本。
  for (const [label, bad] of [
    ['换目标', { ...setReq, target: U.C }],
    ['换expectedRev', { ...setReq, expectedRev: 2 }],
    ['换动作close', { action: 'close', id: name, expectedRev: 2, opId: 'rp-set-1' }],
  ]) {
    const r = await s.manage(bad, MAINT, fx.lookup)
    assertFail(r, 'OP_REUSED')
    live = await s.resolve(name, READER, fx.lookup)
    assert.equal(live.ok, true, `${label}: 指针不应被关闭或破坏 ${JSON.stringify(live)}`)
    assert.equal(live.rev, 2, `${label}: 版本不得改变`); assert.equal(live.targetId, U.B, `${label}: 目标不得改变`)
    hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.items.length, 2, `${label}: 历史不得追加`)
  }

  // 新 opId + 过期版本 → CONFLICT；新 opId 缺失 expectedRev → 拒绝且不落盘。
  const stale = await s.manage({ action: 'set', id: name, target: U.C, expectedRev: 1, opId: 'rp-stale' }, MAINT, fx.lookup)
  assertFail(stale, 'CONFLICT'); assert.equal(stale.currentRev, 2)
  const noRev = await s.manage({ action: 'set', id: name, target: U.C, opId: 'rp-norev' }, MAINT, fx.lookup)
  assertFail(noRev, 'PRECONDITION_REQUIRED')
  live = await s.resolve(name, READER, fx.lookup)
  assert.equal(live.ok, true); assert.equal(live.rev, 2); assert.equal(live.targetId, U.B)

  // 另一真实进程提交成功但不回传回执（模拟回执丢失）；随后原 opId 重放应查回同一回执，不重复提交。
  const lostReq = { action: 'set', id: name, target: U.C, expectedRev: 2, opId: 'rp-lost-ack' }
  const wl = startWorker(fx, { mode: 'write-silent', memoryFile: fx.memoryFile, busyMs: 4000, actor: MAINT, request: lostReq })
  const xl = await wl.exited
  assert.equal(xl.code, 0, `丢回执写入进程应已成功提交: code=${xl.code} stderr=${wl.stderrText()}`)
  const recovered = await s.manage(lostReq, MAINT, fx.lookup)
  assert.equal(recovered.ok, true, JSON.stringify(recovered))
  assert.equal(recovered.rev, 3); assert.equal(recovered.targetId, U.C); assert.equal(recovered.previousTarget, U.B)
  const recoveredAgain = await s.manage(lostReq, MAINT, fx.lookup)
  assert.equal(recoveredAgain.ok, true, JSON.stringify(recoveredAgain))
  assert.equal(recoveredAgain.rev, 3); assert.equal(recoveredAgain.targetId, U.C)
  hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true); assert.equal(hist.items.length, 3, '丢回执后重放只允许已提交的那一版')
  assert.deepEqual(hist.items.map((i) => i.rev), [3, 2, 1])
  assert.deepEqual(hist.items.map((i) => i.targetId), [U.C, U.B, U.A])

  // 冷启新实例：现行读与旧修订固定读。
  const cold = storeOf(fx, 1500)
  live = await cold.resolve(name, READER, fx.lookup)
  assert.equal(live.ok, true); assert.equal(live.rev, 3); assert.equal(live.targetId, U.C); assert.equal(live.mode, 'live')
  const pinned1 = await cold.resolve(name + '@1', READER, fx.lookup)
  assert.equal(pinned1.ok, true, JSON.stringify(pinned1)); assert.equal(pinned1.rev, 1); assert.equal(pinned1.targetId, U.A); assert.equal(pinned1.mode, 'pinned')
  const pinned2 = await cold.resolve(name + '@2', READER, fx.lookup)
  assert.equal(pinned2.ok, true, JSON.stringify(pinned2)); assert.equal(pinned2.rev, 2); assert.equal(pinned2.targetId, U.B); assert.equal(pinned2.mode, 'pinned')
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── 同 opId 并发投递 ─────────────────────────
test('双进程同时投递同一 opId 同一载荷：双方拿到同一回执，只提交一次', { timeout: 90000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/dup-op'
  const s = storeOf(fx, 4000)
  const created = await s.manage({ action: 'create', id: name, type: 'ref', target: U.A, opId: 'dup-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created))
  const gateFile = path.join(fx.dir, '.gate-dup')
  const req = { action: 'set', id: name, target: U.B, expectedRev: 1, opId: 'dup-same-op' }
  const w1 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT, gateFile, request: req })
  const w2 = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT, gateFile, request: req })
  await Promise.all([w1.waitEvent((e) => e.event === 'ready'), w2.waitEvent((e) => e.event === 'ready')])
  await fs.writeFile(gateFile, 'go')
  const [e1, e2] = await Promise.all([w1.result(), w2.result()])
  await Promise.all([w1.exited, w2.exited])
  for (const [label, ev] of [['w1', e1], ['w2', e2]]) {
    assert.ok(!ev.result?.threw, `${label} 抛异常: ${ev.result?.threw}`)
    assert.equal(ev.result.ok, true, `${label} 应成功或幂等返回原回执: ${JSON.stringify(ev.result)}`)
    assert.equal(ev.result.rev, 2, `${label} 应返回同一修订`); assert.equal(ev.result.targetId, U.B); assert.equal(ev.result.previousTarget, U.A)
    assert.equal(ev.result.pointerId, created.pointerId)
  }
  const hist = await s.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true); assert.equal(hist.items.length, 2, '同一 opId 并发只允许一个修订')
  assert.deepEqual(hist.items.map((i) => i.rev), [2, 1])
  const live = await storeOf(fx, 1500).resolve(name, READER, fx.lookup)
  assert.equal(live.ok, true); assert.equal(live.rev, 2); assert.equal(live.targetId, U.B)
})

// ───────────────────────── T09：持锁 BUSY 与释放后重试 ─────────────────────────
test('T09 外力持锁：busyMs 预算内严格 BUSY 未提交；释放/持锁进程被杀后同 opId 重试只提交一次', { timeout: 120000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/busy'
  const s = storeOf(fx, 3000)
  const created = await s.manage({ action: 'create', id: name, type: 'ref', target: U.A, opId: 'busy-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created))

  // 另一进程用 node:sqlite BEGIN IMMEDIATE 持写锁（DELETE journal，RESERVED 锁）。
  const holder = startWorker(fx, { mode: 'hold-lock', pointerDb: fx.pointerDb })
  await holder.waitEvent((e) => e.event === 'locked', 20000, 'locked')
  const busyMs = 350
  const sb = storeOf(fx, busyMs)
  const req = { action: 'set', id: name, target: U.B, expectedRev: 1, opId: 'busy-set-1' }
  const t0 = performance.now()
  const busyRes = await sb.manage(req, MAINT, fx.lookup)
  const elapsed = performance.now() - t0
  assertFail(busyRes, 'BUSY')
  t.diagnostic(`held BEGIN IMMEDIATE: busyMs=${busyMs} elapsed=${elapsed.toFixed(1)}ms code=${busyRes.code}`)
  assert.ok(elapsed >= busyMs - 60, `BUSY 应在 busyMs=${busyMs} 预算附近返回，实测 ${elapsed.toFixed(1)}ms`)
  assert.ok(elapsed < busyMs + 700, `BUSY 应受 busyMs 严格预算约束（不是默认 1500ms），实测 ${elapsed.toFixed(1)}ms`)
  // 失败后不得发布任何状态；持锁期间读仍应看到旧版。
  const whileLocked = await sb.resolve(name, READER, fx.lookup)
  assert.equal(whileLocked.ok, true, JSON.stringify(whileLocked)); assert.equal(whileLocked.rev, 1); assert.equal(whileLocked.targetId, U.A)
  holder.send('release')
  await holder.waitEvent((e) => e.event === 'released', 10000, 'released')
  await holder.exited
  // 同 opId 同载荷重试 → 提交一次。
  const retried = await sb.manage(req, MAINT, fx.lookup)
  assert.equal(retried.ok, true, JSON.stringify(retried))
  assert.equal(retried.rev, 2); assert.equal(retried.targetId, U.B); assert.equal(retried.previousTarget, U.A)
  const retriedAgain = await sb.manage(req, MAINT, fx.lookup)
  assert.equal(retriedAgain.ok, true); assert.equal(retriedAgain.rev, 2); assert.equal(retriedAgain.targetId, U.B)
  let hist = await sb.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true); assert.equal(hist.items.length, 2, 'BUSY 的失败请求不得留下版本或重复提交')
  assert.deepEqual(hist.items.map((i) => i.rev), [2, 1])

  // 持锁进程被 SIGKILL：不得留下陈旧锁/半截事务；重启后同 opId 可继续提交。
  const holder2 = startWorker(fx, { mode: 'hold-lock', pointerDb: fx.pointerDb })
  await holder2.waitEvent((e) => e.event === 'locked', 20000, 'locked2')
  const req2 = { action: 'set', id: name, target: U.C, expectedRev: 2, opId: 'busy-set-2' }
  const sb2 = storeOf(fx, 250)
  assertFail(await sb2.manage(req2, MAINT, fx.lookup), 'BUSY')
  holder2.kill()
  const killed = await holder2.exited
  assert.notEqual(killed.code, 0, 'holder2 应被强制终止，而不是自然退出: ' + JSON.stringify(killed))
  const afterCrash = await storeOf(fx, 4000).manage(req2, MAINT, fx.lookup)
  assert.equal(afterCrash.ok, true, JSON.stringify(afterCrash))
  assert.equal(afterCrash.rev, 3); assert.equal(afterCrash.targetId, U.C); assert.equal(afterCrash.previousTarget, U.B)
  const live = await storeOf(fx, 1500).resolve(name, READER, fx.lookup)
  assert.equal(live.ok, true); assert.equal(live.rev, 3); assert.equal(live.targetId, U.C); assert.equal(live.mode, 'live')
  hist = await storeOf(fx, 1500).manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
  assert.equal(hist.ok, true); assert.deepEqual(hist.items.map((i) => i.rev), [3, 2, 1])
  assert.deepEqual(hist.items.map((i) => i.targetId), [U.C, U.B, U.A])
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── T09：损坏 / 空 / 截断 / 过新 ─────────────────────────
async function createdFixture(t, revs = 1) {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/damage'
  const s = storeOf(fx, 3000)
  const created = await s.manage({ action: 'create', id: name, type: 'ref', target: U.A, opId: 'dmg-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created))
  const cycle = [U.B, U.C, U.D, U.E, U.F]
  for (let i = 1; i < revs; i++) {
    const r = await s.manage({ action: 'set', id: name, target: cycle[(i - 1) % cycle.length], expectedRev: i, opId: `dmg-set-${i}` }, MAINT, fx.lookup)
    assert.equal(r.ok, true, JSON.stringify(r))
  }
  return { fx, name }
}

async function expectUnavailable(fx, name) {
  const s = storeOf(fx, 300)
  assertFail(await s.resolve(name, READER, fx.lookup), 'STORE_UNAVAILABLE')
  assertFail(await s.manage({ action: 'inspect', id: name }, MAINT, fx.lookup), 'STORE_UNAVAILABLE')
  assertFail(await s.manage({ action: 'history', id: name }, MAINT, fx.lookup), 'STORE_UNAVAILABLE')
  assertFail(await s.manage({ action: 'set', id: name, target: U.F, expectedRev: 1, opId: `dmg-write-${jobSeq}` }, MAINT, fx.lookup), 'STORE_UNAVAILABLE')
  assertFail(await s.manage({ action: 'create', id: 'ptr:global/fault/another', type: 'ref', target: U.F, opId: `dmg-create-${jobSeq}` }, MAINT, fx.lookup), 'STORE_UNAVAILABLE')
}

test('T09 指针库损坏（垃圾字节）：STORE_UNAVAILABLE 且禁止当空库重建/覆盖', { timeout: 60000 }, async (t) => {
  const { fx, name } = await createdFixture(t)
  const garbage = Buffer.alloc(8192, 0x41) // 'A'*8192，不是 SQLite 头
  await fs.writeFile(fx.pointerDb, garbage)
  await expectUnavailable(fx, name)
  assert.deepEqual(await fs.readFile(fx.pointerDb), garbage, '损坏库不得被覆盖或重建')
  await expectUnavailable(fx, name) // 再开新实例仍拒绝，不是偶发
  assert.deepEqual(await fs.readFile(fx.pointerDb), garbage)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不受损也不被改写')
  assert.equal(fx.lookup(U.A).id, U.A, '旧 UUID 查询来源原样可用（主库数据未变）')
})

test('T09 指针库为空文件（0 字节）：STORE_UNAVAILABLE，不初始化不覆盖', { timeout: 60000 }, async (t) => {
  const { fx, name } = await createdFixture(t)
  const empty = Buffer.alloc(0)
  await fs.writeFile(fx.pointerDb, empty)
  await expectUnavailable(fx, name)
  assert.equal((await fs.stat(fx.pointerDb)).size, 0, '空文件不得被当作新库初始化')
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
})

test('T09 指针库截断（半页/半文件）：STORE_UNAVAILABLE，不重建不回退为空库', { timeout: 60000 }, async (t) => {
  const { fx, name } = await createdFixture(t, 7)
  const full = await fs.readFile(fx.pointerDb)
  const cut = Math.max(100, Math.floor(full.length / 2))
  const truncated = full.subarray(0, cut)
  await fs.writeFile(fx.pointerDb, truncated)
  await expectUnavailable(fx, name)
  assert.deepEqual(await fs.readFile(fx.pointerDb), truncated, '截断库不得被重建或覆盖')
  await expectUnavailable(fx, name)
  assert.deepEqual(await fs.readFile(fx.pointerDb), truncated)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
})

test('T09 过新库（user_version>本版）：STORE_UNAVAILABLE，不降级不覆盖', { timeout: 60000 }, async (t) => {
  const { fx, name } = await createdFixture(t)
  const raw = new DatabaseSync(fx.pointerDb)
  const before = raw.prepare('PRAGMA user_version').get()
  assert.equal(before.user_version, 1, '纯 Ref 仍写入 v1')
  raw.exec('PRAGMA user_version = 4')
  raw.close()
  const newer = await fs.readFile(fx.pointerDb)
  await expectUnavailable(fx, name)
  assert.deepEqual(await fs.readFile(fx.pointerDb), newer, '过新库不得被降级/改写')
  const check = new DatabaseSync(fx.pointerDb, { readOnly: true })
  let uv; try { uv = check.prepare('PRAGMA user_version').get().user_version } finally { check.close() }
  assert.equal(uv, 4, 'user_version 必须保持为过新的 4')
  await expectUnavailable(fx, name)
  assert.deepEqual(await fs.readFile(fx.pointerDb), newer)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
})

// ───────────────────────── 冷启 / 跨进程无陈旧缓存 ─────────────────────────
test('跨进程无陈旧缓存：常驻进程先读 rev1，另一进程提交 rev2 后同实例复读必须见 rev2', { timeout: 60000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/cache'
  const s = storeOf(fx, 3000)
  const c = await s.manage({ action: 'create', id: name, type: 'ref', target: U.A, opId: 'cache-init' }, MAINT, fx.lookup)
  assert.equal(c.ok, true, JSON.stringify(c))
  const reader = startWorker(fx, { mode: 'stale-reader', memoryFile: fx.memoryFile, busyMs: 2000, actor: READER, pointerName: name })
  const r1 = await reader.waitEvent((e) => e.event === 'read1', 20000, 'read1')
  assert.equal(r1.result.ok, true, JSON.stringify(r1.result)); assert.equal(r1.result.rev, 1); assert.equal(r1.result.targetId, U.A)
  // 由另一真实进程换址
  const gateFile = path.join(fx.dir, '.gate-cache')
  const writer = startWorker(fx, { mode: 'request', op: 'manage', memoryFile: fx.memoryFile, busyMs: 4000, actor: MAINT, request: { action: 'set', id: name, target: U.B, expectedRev: 1, opId: 'cache-set-1' } })
  const we = await writer.result(); const wx = await writer.exited
  assert.equal(wx.code, 0, writer.stderrText()); assert.equal(we.result.ok, true, JSON.stringify(we.result)); assert.equal(we.result.rev, 2)
  reader.send('go')
  const r2 = await reader.waitEvent((e) => e.event === 'read2', 20000, 'read2')
  assert.equal(r2.result.ok, true, JSON.stringify(r2.result)); assert.equal(r2.result.rev, 2, '常驻进程不得返回陈旧缓存 rev1'); assert.equal(r2.result.targetId, U.B); assert.equal(r2.result.mode, 'live')
  await reader.exited
  // 父进程内同一实例也立即可见
  const live = await s.resolve(name, READER, fx.lookup)
  assert.equal(live.ok, true); assert.equal(live.rev, 2); assert.equal(live.targetId, U.B)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
})

function topRevisions(rev) {
  return Array.from({ length: Math.min(30, rev) }, (_, i) => rev - i)
}

test('T09 Ref 定点：历史截断前、恰满和超限都保留最新 30 条', async t => {
  const fx = await fixture(t)
  const id = 'ptr:global/fault/history-limit'
  const writer = storeOf(fx)
  for (let rev = 1; rev <= 31; rev++) {
    const action = rev === 1 ? { action: 'create', type: 'ref' } : { action: 'set', expectedRev: rev - 1 }
    const written = await writer.manage({ ...action, id, target: rev % 2 ? U.A : U.B, opId: `ref-${rev}` }, MAINT, fx.lookup)
    assert.equal(written.rev, rev, JSON.stringify(written))
    if (rev < 29) continue
    const hist = await storeOf(fx).manage({ action: 'history', id, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.ok, true, JSON.stringify(hist))
    assert.equal(hist.items.length, Math.min(30, rev))
    assert.deepEqual(hist.items.map(it => it.rev), topRevisions(rev))
    assert.equal(hist.items.at(-1).rev, rev === 31 ? 2 : 1)
  }
})

// ───────────────────────── T09：写循环中 SIGKILL 与恢复 ─────────────────────────
test('T09 进程中断：写循环中 SIGKILL，重启后修订连续、状态一致、已提交/未提交 opId 边界可复核并续写', { timeout: 240000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/crash'
  const s = storeOf(fx, 4000)
  const created = await s.manage({ action: 'create', id: name, type: 'ref', target: U.A, opId: 'crash-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created))
  const pointerId = created.pointerId
  const targets = [U.B, U.C, U.D]
  const targetForRev = (k) => (k === 1 ? U.A : targets[(k - 2) % targets.length])
  let rev = 1
  const ROUNDS = 5
  for (let round = 1; round <= ROUNDS; round++) {
    const startRev = rev
    const prefix = `crash${round}`
    const worker = startWorker(fx, { mode: 'hammer', memoryFile: fx.memoryFile, busyMs: 8000, actor: MAINT, pointerName: name, startRev, count: 5000, targets, opPrefix: prefix })
    // 等到至少观察到一条已提交结果，再多等几毫秒让写入落在不同事务阶段，然后强制终止。
    const first = await worker.waitEvent((e) => e.event === 'done' || e.event === 'error', 30000, `first-done-r${round}`)
    assert.equal(first.ok, true, 'hammer 首条应成功: ' + JSON.stringify(first))
    await new Promise((r) => setTimeout(r, [0, 2, 5, 9, 14][round - 1]))
    worker.kill()
    const exit = await worker.exited
    assert.ok(!worker.events.some((e) => e.event === 'finished'), '进程应在完成全部 5000 次写入前被终止（否则 kill 无效）')
    assert.ok(exit.code !== 0 || exit.signal, '被 SIGKILL 的进程不应正常退出: ' + JSON.stringify(exit))
    const observed = worker.events.filter((e) => e.event === 'done').map((e) => e.i)
    const observedMax = observed.length ? Math.max(...observed) : 0
    const fresh = storeOf(fx, 4000)
    // 0) OS kill 可能留下 SQLite 热日志；只读解析按契约不替写者恢复。先做一次合法写事务：
    //    重放最后一个已见回执的 opId（幂等），由 SQLite 在该 rw 事务里自行回滚恢复；不得要求 read 写恢复文件。
    const lastObserved = observedMax
    assert.ok(lastObserved >= 1, '父进程在 kill 前应至少观察到一条已提交回执')
    const probeRev = startRev + lastObserved
    const probeReq = { action: 'set', id: name, target: targetForRev(probeRev), expectedRev: probeRev - 1, opId: `${prefix}-${lastObserved}`, reason: 'fault hammer' }
    const probe = await fresh.manage(probeReq, MAINT, fx.lookup)
    assert.equal(probe.ok, true, `崩溃后重放已提交 opId ${prefix}-${lastObserved} 应返回原回执: ${JSON.stringify(probe)}`)
    assert.equal(probe.rev, probeRev); assert.equal(probe.targetId, targetForRev(probeRev)); assert.equal(probe.previousTarget, targetForRev(probeRev - 1))
    // 1) 修订连续、无重复、无半截历史。
    const hist = await fresh.manage({ action: 'history', id: name, limit: 30 }, MAINT, fx.lookup)
    assert.equal(hist.ok, true, JSON.stringify(hist))
    const live = await fresh.resolve(name, READER, fx.lookup)
    assert.equal(live.ok, true, JSON.stringify(live))
    rev = live.rev
    assert.equal(hist.items.length, Math.min(30, rev), 'history(limit=30) 条数应为 min(30, rev)')
    assert.ok(rev >= startRev + observedMax, `父进程已见到第 ${startRev + observedMax} 版，崩溃后不得回退/丢失: rev=${rev}`)
    assert.equal(live.pointerId, pointerId)
    assert.equal(live.targetId, targetForRev(rev), `rev ${rev} 的目标应是完整提交值`)
    assert.equal(live.mode, 'live')
    const expectedTop = topRevisions(rev)
    assert.deepEqual(hist.items.map((i) => i.rev), expectedTop, 'history(top30) 应为新→旧连续无重复')
    for (const it of hist.items) {
      assert.equal(it.targetId, targetForRev(it.rev), `rev ${it.rev} targetId 与提交序列不符`)
      assert.equal(it.action, it.rev === 1 ? 'create' : 'set')
    }
    // total count via history limit 30 max only; rev itself is monotonic from 1 → rev 即可证明连续（每步 expectedRev 递增）。
    // 2) 对每个观察到的（已提交）opId 重放：必须返回原回执，不得追加新版本。
    for (const i of observed) {
      const newRev = startRev + i
      const r = await fresh.manage({ action: 'set', id: name, target: targetForRev(newRev), expectedRev: newRev - 1, opId: `${prefix}-${i}`, reason: 'fault hammer' }, MAINT, fx.lookup)
      assert.equal(r.ok, true, `已提交 opId ${prefix}-${i} 重放应返回原回执: ${JSON.stringify(r)}`)
      assert.equal(r.rev, newRev, `重放 ${prefix}-${i} 应返回原修订 ${newRev}`)
      assert.equal(r.targetId, targetForRev(newRev))
      assert.equal(r.previousTarget, targetForRev(newRev - 1))
      assert.equal(r.pointerId, pointerId)
    }
    // 3) 重放全部已提交（含父进程未观察到但磁盘已提交的）opId。
    const committed = rev - startRev
    t.diagnostic(`round ${round}: observedDone=${observedMax} committedRevs=${committed} rev=${rev} recoveredByReplay=${JSON.stringify({ ok: probe.ok, rev: probe.rev })}`)
    for (let i = 1; i <= committed; i++) {
      const newRev = startRev + i
      const r = await fresh.manage({ action: 'set', id: name, target: targetForRev(newRev), expectedRev: newRev - 1, opId: `${prefix}-${i}`, reason: 'fault hammer' }, MAINT, fx.lookup)
      assert.equal(r.ok, true, `已提交 opId ${prefix}-${i} 重放应返回原回执: ${JSON.stringify(r)}`)
      assert.equal(r.rev, newRev, `重放 ${prefix}-${i} 应返回原修订 ${newRev}`)
      assert.equal(r.targetId, targetForRev(newRev))
      assert.equal(r.previousTarget, targetForRev(newRev - 1))
    }
    const afterReplay = await fresh.resolve(name, READER, fx.lookup)
    assert.equal(afterReplay.ok, true); assert.equal(afterReplay.rev, rev, '重放不得推进当前版本'); assert.equal(afterReplay.targetId, targetForRev(rev))
    if (round === ROUNDS) {
      // 4) 第一个未提交的 opId 按原参数提交：恰好推进一版；再次重放同回执。
      const nextI = committed + 1
      const nextRev = rev + 1
      const nextReq = { action: 'set', id: name, target: targetForRev(nextRev), expectedRev: rev, opId: `${prefix}-${nextI}`, reason: 'fault hammer' }
      const cont = await fresh.manage(nextReq, MAINT, fx.lookup)
      assert.equal(cont.ok, true, `未提交 opId 应可正常提交: ${JSON.stringify(cont)}`)
      assert.equal(cont.rev, nextRev); assert.equal(cont.targetId, targetForRev(nextRev)); assert.equal(cont.previousTarget, targetForRev(rev))
      const contReplay = await fresh.manage(nextReq, MAINT, fx.lookup)
      assert.equal(contReplay.ok, true); assert.equal(contReplay.rev, nextRev); assert.equal(contReplay.targetId, targetForRev(nextRev))
      rev = nextRev
    }
  }
  const finalLive = await storeOf(fx, 4000).resolve(name, READER, fx.lookup)
  assert.equal(finalLive.ok, true); assert.equal(finalLive.rev, rev); assert.equal(finalLive.targetId, targetForRev(rev))
  // 5) 不存正文：指针库原始字节不得含目标正文标记。
  const files = [fx.pointerDb, fx.pointerDb + '-wal', fx.pointerDb + '-shm', fx.pointerDb + '-journal']
  for (const f of files) {
    let buf; try { buf = await fs.readFile(f) } catch { continue }
    for (const key of Object.keys(U)) {
      assert.equal(buf.includes(Buffer.from(MARKERS[key])), false, `指针库 ${path.basename(f)} 不应存记忆正文标记 ${key}`)
    }
  }
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore, '主记忆库不得被指针写改动')
})

// ───────────────────────── 每次展开重验目标 ─────────────────────────
test('每次实际展开重验目标：目标消失/作废/被替代后解析失败，指针自身状态不被破坏', { timeout: 60000 }, async (t) => {
  const fx = await fixture(t)
  const name = 'ptr:global/fault/revalidate'
  const s = storeOf(fx, 3000)
  const created = await s.manage({ action: 'create', id: name, type: 'ref', target: U.F, opId: 'rv-init' }, MAINT, fx.lookup)
  assert.equal(created.ok, true, JSON.stringify(created))
  const ok = await s.resolve(name, READER, fx.lookup)
  assert.equal(ok.ok, true); assert.equal(ok.targetId, U.F); assert.equal(ok.rev, 1)
  const missing = await s.resolve(name, READER, () => undefined)
  assertFail(missing, 'TARGET_MISSING')
  const deprecated = await s.resolve(name, READER, (id) => (id === U.F ? { ...fx.lookup(U.F), source: 'deprecated' } : fx.lookup(id)))
  assertFail(deprecated, 'TARGET_DEPRECATED')
  const superseded = await s.resolve(name, READER, (id) => (id === U.F ? { ...fx.lookup(U.F), supersededBy: U.A } : fx.lookup(id)))
  assertFail(superseded, 'TARGET_DEPRECATED')
  // 拒绝创建指向不存在/作废目标的新指针。
  assert.equal((await s.manage({ action: 'create', id: 'ptr:global/fault/rv-missing', type: 'ref', target: U.F, opId: 'rv-missing' }, MAINT, () => undefined)).ok, false)
  assert.equal((await s.manage({ action: 'create', id: 'ptr:global/fault/rv-dep', type: 'ref', target: U.F, opId: 'rv-dep' }, MAINT, (id) => (id === U.F ? { ...fx.lookup(U.F), source: 'deprecated' } : fx.lookup(id)))).ok, false)
  // 指针记录仍在：用正常 lookup 再读仍为 rev1 目标 F（指针停用只在明确 close/cleanup 时发生）。
  const again = await s.resolve(name, READER, fx.lookup)
  assert.equal(again.ok, true, JSON.stringify(again)); assert.equal(again.rev, 1); assert.equal(again.targetId, U.F)
  assert.deepEqual(await fs.readFile(fx.memoryFile), fx.memoryBefore)
})
